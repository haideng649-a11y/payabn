# PayABN

**PayABN — Open-source, non-custodial Solana Pay invoicing & payment verification toolkit for Australian merchants (GST-aware draft preparation, Token-2022/SPL verification & Xero-compatible CSV export)**

PayABN is an **MIT-licensed, 100% non-custodial** developer and merchant toolkit designed to help prepare GST-aware invoice records (*not endorsed or approved by the Australian Taxation Office*), verify peer-to-peer **Solana Pay** settlements across **AUDD**, **USDG (Token-2022)**, **USDC**, and **SOL**, and export **Xero-compatible** Business Activity Statement (BAS) reconciliation CSVs.

## Architecture Overview

```mermaid
flowchart LR
    A["1. GST-Aware Draft & ABN Check (Integer Cents + Mod-89 / ABR)"] --> B["2. Ephemeral Reference Key + SHA-256 Integrity SPL Memo"]
    B --> C["3. Non-Custodial Solana Pay QR (Mainnet Key-Control Gate + 15m Lock)"]
    C --> D["4. Hardened Server RPC Proxy (/api/verify-tx) with Redacted 502s"]
    D --> E["5. Top-Level Instruction & Unique Account Net Balance Verifier"]
    E --> F["6. Printable A4 Draft / Verified Record + Hardened Xero CSV"]
```

## Built-In Checklist Rules Based on Cited ATO Guidance

PayABN implements **built-in checklist rules based on cited ATO guidance** (reviewed against official Australian Taxation Office and Australian Business Register documentation on **2026-12-29**). All AUD totals, `1/11` GST splits, and token base-unit quotes use integer-cent and `BigInt` arithmetic.

| Checklist Rule in `src/lib/ato-rules.ts` | Official Reference (Checked 2026-12-29) | Scope Assumptions & Statutory Exceptions Not Automated by This MVP |
| :--- | :--- | :--- |
| **1. Tax Invoice Format Threshold (`> A$82.50` incl. GST)** — Applies `TAX INVOICE` header and `total / 11` GST split when `gstRegistered === true` and a valid 11-digit Supplier ABN is supplied (uses `GST RECEIPT (<= A$82.50)` at or below `A$82.50`). | [ATO — Tax invoices](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/tax-invoices) | Being registered for GST does **not** make every supply taxable (GST-free, input-taxed, and mixed taxable/non-taxable supplies exist). This MVP models single-line **wholly taxable (10% GST)** or **non-GST** invoices only. |
| **2. Non-GST Supplier Header Downgrade** — Locks header to `INVOICE (No GST Charged)` with `A$0.00` GST and Xero `GST Free Income` whenever `gstRegistered === false`. | [ATO — Tax invoices](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/tax-invoices) | Does not evaluate whether a business has crossed the mandatory GST registration turnover threshold (`A$75,000`, or `A$150,000` for non-profits) or industry-specific rules (such as taxi/ride-sourcing). |
| **3. Potential No-ABN 47% Withholding Risk (`> A$75.00` excl. GST)** — Flags `NO_ABN_WITHHOLDING_WARNING` when no valid 11-digit Supplier ABN is quoted on supplies above `A$75.00` (excl. GST). | [ATO — Tax invoices](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/tax-invoices) · [ABR Lookup](https://abr.business.gov.au/) | Flags *potential* withholding risk only. Statutory exemptions exist under ATO rules (e.g., payments made by private consumers in a domestic capacity, supplies accompanied by a valid *Statement by a supplier*, wholly input-taxed supplies, or certain non-resident supplies). |
| **4. High-Value Buyer Identity Prompt (`>= A$1,000.00` incl. GST)** — Requires recording Buyer legal/business name or a valid 11-digit Buyer ABN before generating a Solana Pay QR on tax invoices of `A$1,000.00` or more. | [ATO — Tax invoices](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/tax-invoices) | Does not verify whether the buyer is entitled to claim GST input tax credits or automate Recipient Created Tax Invoice (RCTI) agreements. |

### ABN Modulus-89 Format Check vs. Live ABR Registry Lookup (`src/lib/abn.ts`)
- Local validation checks the 11-digit Modulus-89 mathematical formula (`weights = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19]`). When `ABR_GUID` is not configured, the UI displays an explicit amber badge: **`Format Check Only (Mod-89) — Not verified against live ABR for Active/GST status`**.
- When a free GUID from [ABR Web Services](https://abr.business.gov.au/Tools/WebServices) is configured in `ABR_GUID`, `/api/abn-lookup` queries live registry status, verifies that the returned ABN matches the requested ABN, and reports `"Unknown"` rather than fabricating `"Active"` if entity status is omitted.

## Hardened Payment Verification & Security Architecture

### 1. Mainnet Funds-Safety Gates (`P0-01`)
- The merchant recipient field defaults to empty (`""`) and is cleared automatically on every network switch.
- Keyless Devnet demo addresses (`DEMO_ONLY_DEVNET_RECIPIENTS`) and core Solana program addresses (`11111111111111111111111111111111`, SPL Token, Token-2022, Memo) are blocked on Mainnet at the UI, `buildSolanaPayUrl`, and `/api/verify-tx` layers.
- Generating a Mainnet Solana Pay QR requires ticking an explicit confirmation checkbox: *`I confirm I control the private keys for this Mainnet recipient wallet`*.
- Clicking any scenario in the top **Read-Only Devnet Proof Sandbox** inspects live Devnet RPC data in an isolated drawer without altering the user's invoice form below.

### 2. Fail-Closed 12-State Payment Verification Engine (`src/lib/solana-verifier.ts`)
- **Top-Level Transfer Binding Only**: **MVP enforces top-level transfer instruction binding to prevent CPI spoofing.** Transfers appearing solely inside `meta.innerInstructions` cannot inherit a parent wrapper's `reference` key and are rejected as `REFERENCE_UNBOUND`.
- **Fail-Closed Instruction Account Metadata**: Transaction-wide `message.accountKeys` fallback is disabled. If raw compiled instruction account indices are unavailable (or a v0 Address Lookup Table cannot be resolved), verification fails closed (`REFERENCE_UNBOUND`). The `reference` key must appear as a distinct trailing read-only account and cannot collide with mandatory business accounts (`source`, `destination`, `mint`, or `authority`).
- **Account-Level Unique Net Balance Aggregation**: Net balance increase (`post - pre`) is counted **at most once per unique `(programId, mint, destinationAccount)`** across the transaction, defeating multi-instruction shared-delta inflation, self-transfers (`source === destination`), negative net balance movements (`post < pre`), and missing `pre/post` balance metadata (`INSUFFICIENT_EVIDENCE`).
- **Token-2022 & Transfer-Fee Awareness**: Supports Native SOL, Classic SPL Token (`Tokenkeg...`), and **Token-2022 (`TokenzQd...`)** (`transfer`, `transferChecked`, and `transferCheckedWithFee`). Any Token-2022 transfer fee reducing the merchant's net `postTokenBalances - preTokenBalances` below `expectedBaseUnits` is caught as `UNDERPAID`.
- **Strict Canonical ATA & Owner Check**: For SPL and Token-2022 transfers, `destinationAccount` must match the merchant's canonical Associated Token Account **and** `postTokenBalances.owner` must equal `expectedRecipient` (reassigned ATA ownership is rejected as `WRONG_RECIPIENT`).
- **Finality & Time-Window Enforcement**: Mainnet requests default to `finalized` commitment (Devnet defaults to `confirmed`) without fabricating missing RPC signature statuses. When `expiresAt` or `issuedAt` is supplied, `tx.blockTime === null` fails closed (`INSUFFICIENT_EVIDENCE`), historical transactions predating `issuedAt` are rejected, and late payments after the 15-minute quote lock return `EXPIRED`.

### 3. On-Chain Memo Structure & Privacy / Entropy Disclosure (`src/lib/memo.ts`)
- Memo format: `PAYABN:v1:<invoiceNo>:<sha256_first16_hex>`
- Canonical SHA-256 preimage:
  `abn|invoiceNo|totalAudCents|gstCents|tokenSymbol|expectedBaseUnits|issuedAtIso`
- **Important Privacy & Entropy Notice**:
  1. Customer names, emails, street addresses, and supply descriptions are excluded from the preimage, **but `<invoiceNo>` is published in plaintext on-chain** inside the SPL Memo. Always use opaque invoice numbers (never embed customer names or email handles in `invoiceNo`).
  2. The 64-bit truncated SHA-256 hash is an **integrity / tamper-detection commitment**, not a zero-knowledge hiding scheme: because invoice fields (known ABN, standard pricing, and timestamp) have bounded entropy without a secret salt, a counterparty or observer who knows candidate parameters can test guesses against the digest.

### 4. Snapshot-Bound Draft vs. Verified Exports (`src/lib/export.ts`)
- Every form state computes a deterministic `invoiceFingerprint`. Editing any field immediately invalidates prior verification results and cancels stale in-flight RPC requests.
- **Two Export Modes**:
  - **Verified Mode**: Unlocked only when a `VERIFIED_PAID` report matches the active `invoiceFingerprint`. Marks `[Verified On-Chain: ...]` with the confirmed transaction signature.
  - **Draft / Unpaid Mode**: Unpaid, expired, or anomalous invoices are stamped `DRAFT / UNPAID` in both CSV and printable A4 views (never emitting `"Settled"`).
  - **Devnet Watermark**: All `devnet` exports prepend `DEVNET TEST RECORD — NOT FOR TAX FILING`.
- Xero CSV `UnitAmount` values are exported in **AUD on a Tax Inclusive basis** (select *Tax Inclusive* during Xero invoice CSV import), with strict `YYYY-MM-DD` calendar validation and spreadsheet formula-injection neutralization (`=`, `+`, `-`, `@`, `TAB`, `CR`).

## On-Chain Verified Official Token Registry (`src/lib/tokens.ts`)

| Network | Asset | Mint Address | Token Program ID | Decimals | Standard |
| :--- | :--- | :--- | :--- | :---: | :--- |
| Mainnet | **AUDD** | `AUDDttiEpCydTm7joUMbYddm72jAWXZnCpPZtDoxqBSw` | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` | 6 | Classic SPL Token ([AUDC Transparency](https://www.audd.digital/transparency/)) |
| Mainnet | **USDG** | `2u1tszSeqZ3qBWF3uNGPFc8TzMk2tdiwknnRMWGWjGWH` | `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb` | 6 | **Token-2022** ([Paxos USDG Docs](https://docs.paxos.com/guides/stablecoin/usdg/mainnet)) |
| Mainnet | **USDC** | `EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v` | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` | 6 | Classic SPL Token (Circle) |
| Mainnet | **SOL** | `native` | `11111111111111111111111111111111` | 9 | System Program Native SOL |
| Devnet | **USDG** | `4F6PM96JJxngmHnZLBh9n58RH4aTVNWvDs2nuwrT5BP7` | `TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb` | 6 | **Token-2022** (Paxos Official Devnet USDG) |
| Devnet | **USDC** | `4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU` | `TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA` | 6 | Classic SPL Token (Circle Official Devnet USDC) |
| Devnet | **SOL** | `native` | `11111111111111111111111111111111` | 9 | System Program Native Devnet SOL |

## Current Testing Scope & Live Solana Devnet Proof Transactions

**Honest Verification Scope Boundary**:
- **Live On-Chain E2E Proof**: The 3 real blockchain transactions below execute end-to-end on **Solana Devnet using Native SOL** (`scripts/devnet_e2e_proof.mjs`).
- **SPL & Token-2022 Coverage**: Mainnet `AUDD` (Classic SPL) and `USDG` (**Token-2022**, including `transferCheckedWithFee`, ATA ownership hijacking, and fee-shortfall detection) are verified through deterministic unit and adversarial test suites (`tests/solana-verifier.test.ts`). Live Mainnet micro-settlement E2E runs across `AUDD` and `USDG` are scheduled as the first engineering milestone of Grant Tranche 1 ([Solana Foundation Australia Grants](https://superteam.fun/earn/grants/australia-grants)).

| Scenario & Invoice | Expected / Observed Status | Real Devnet Tx Signature & Explorer Links | Ephemeral Reference Pubkey | Integrity SPL Memo (SHA-256) |
| :--- | :--- | :--- | :--- | :--- |
| **INV-AU-DEV-101** (Verified Paid (Exact + SHA-256 Memo)) | `VERIFIED_PAID` / `VERIFIED_PAID` | [`3R9S3JDhq1...ZWVKNgVC`](https://explorer.solana.com/tx/3R9S3JDhq1MYQtZktWQYdEkQ8wLCbaBQ14m26i5gcbNmt7zQyRvJakbf4YnhufaJAbpgNaxkVDwM5LPbZWVKNgVC?cluster=devnet) ([Solscan](https://solscan.io/tx/3R9S3JDhq1MYQtZktWQYdEkQ8wLCbaBQ14m26i5gcbNmt7zQyRvJakbf4YnhufaJAbpgNaxkVDwM5LPbZWVKNgVC?cluster=devnet)) | `GdEi5q8NxjVubqDF4e6tBXQ2DLGYmVAiEaeX9wA7cdmY` | `PAYABN:v1:INV-AU-DEV-101:a04ad0b2585f74a6` |
| **INV-AU-DEV-102** (Underpaid Anomaly (-20% Shortfall)) | `UNDERPAID` / `UNDERPAID` | [`4NPEgbVbHx...EEzHBpLv`](https://explorer.solana.com/tx/4NPEgbVbHxh6Z8DjBcsUniBxP5N9Pow8yCcjBHqV2d26NAB6rjQzfBehxVPQmQMuzpa5LkQ8zC1J3xzyEEzHBpLv?cluster=devnet) ([Solscan](https://solscan.io/tx/4NPEgbVbHxh6Z8DjBcsUniBxP5N9Pow8yCcjBHqV2d26NAB6rjQzfBehxVPQmQMuzpa5LkQ8zC1J3xzyEEzHBpLv?cluster=devnet)) | `AnjwmN2qFZwgWsY7q4SMKfpi2Tqi4rT4o2J1zT1LoNk4` | `PAYABN:v1:INV-AU-DEV-102:51f19a52e3986654` |
| **INV-AU-DEV-103** (Wrong Recipient Spoof Attempt) | `WRONG_RECIPIENT` / `WRONG_RECIPIENT` | [`4MHGyG939U...k9K6abcV`](https://explorer.solana.com/tx/4MHGyG939UuRGiAwsAnw7fK19B2Xr65Ko18esgj3rDh7WA8GKqyuvRAiKfejJR6fEtE5cs3MepYrxocCk9K6abcV?cluster=devnet) ([Solscan](https://solscan.io/tx/4MHGyG939UuRGiAwsAnw7fK19B2Xr65Ko18esgj3rDh7WA8GKqyuvRAiKfejJR6fEtE5cs3MepYrxocCk9K6abcV?cluster=devnet)) | `E5Kqv22hgBeCVaTUYrWubfG5wok1bJETx33aYGZLWn9` | `PAYABN:v1:INV-AU-DEV-103:dd877d87aac6add5` |

Full signatures for direct CLI / RPC inspection:
- **INV-AU-DEV-101 (`VERIFIED_PAID`)**: `3R9S3JDhq1MYQtZktWQYdEkQ8wLCbaBQ14m26i5gcbNmt7zQyRvJakbf4YnhufaJAbpgNaxkVDwM5LPbZWVKNgVC`
- **INV-AU-DEV-102 (`UNDERPAID`)**: `4NPEgbVbHxh6Z8DjBcsUniBxP5N9Pow8yCcjBHqV2d26NAB6rjQzfBehxVPQmQMuzpa5LkQ8zC1J3xzyEEzHBpLv`
- **INV-AU-DEV-103 (`WRONG_RECIPIENT`)**: `4MHGyG939UuRGiAwsAnw7fK19B2Xr65Ko18esgj3rDh7WA8GKqyuvRAiKfejJR6fEtE5cs3MepYrxocCk9K6abcV`

## Quickstart & Verification Commands

```bash
cp .env.example .env.local   # Optional: configure ABR_GUID / private RPC endpoints
npm install
npx tsc --noEmit
npm test
npm run build
npm start
```

To broadcast a fresh set of 3 live Solana Devnet proof transactions (logs redact RPC paths/keys and print hostname only):
```bash
node scripts/devnet_e2e_proof.mjs
```

## Non-Custodial & Regulatory Boundary Disclaimer

PayABN is an **open-source, 100% non-custodial developer toolkit** designed to help prepare GST-aware invoice records. **PayABN is not endorsed, certified, or approved by the Australian Taxation Office (ATO).** All Solana Pay transfers settle peer-to-peer directly between payer and merchant wallets; PayABN never holds, escrows, routes, or controls user funds or private keys.

Nothing in this repository or user interface constitutes tax or BAS agent services under the **Tax Practitioners Board (TPB)** framework, legal advice, or financial product advice under an **Australian Financial Services Licence (AFSL)**. Australian business tax records generally require 5-year retention — verify your invoicing, GST, and PAYG withholding obligations with a qualified Australian accountant.

## License

Released under the [MIT License](./LICENSE).
