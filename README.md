# PayABN

**PayABN — Open-source, non-custodial Solana Pay invoicing draft & payment verification toolkit for Australian merchants (Devnet SOL live-verified; SPL/Token-2022 verifier unit-tested; Xero-format CSV export)**

PayABN is an **MIT-licensed, 100% non-custodial** open-source toolkit designed to help Australian merchants prepare GST-aware invoice drafts (*not endorsed, certified, or approved by the Australian Taxation Office*), run fail-closed on-chain **Solana Pay** verification, and export **Xero-format invoice CSVs**.

> **Current Verification Scope (Honest MVP v0.5.2 Boundary)**:
> - **Live On-Chain Proof**: 3 real transactions verified end-to-end on **Solana Devnet (Native SOL)** via `scripts/devnet_e2e_proof.mjs`.
> - **SPL (`AUDD` / `USDC`) & Token-2022 (`USDG`) Verification**: Covered by deterministic unit and adversarial test suites (**9 test files, 61/61 passing tests** including `transferCheckedWithFee`, ATA owner hijack, pre-existing ATA `createIdempotent` rejection, Mainnet `finalized`-only lock, streaming payload & ABR 64 KB caps, platform-gated IP rate limiting, ABR Cancelled guards, safe ledger merge deduplication, and fee-shortfall detection). Live **Mainnet** micro-settlement verification across `AUDD`, `USDG (Token-2022)`, and `USDC` is scheduled for **Grant Tranche 1**.
> - **Xero CSV Export**: Formatted to Xero AU invoice CSV column conventions (`Tax Inclusive` AUD `UnitAmount`); live sandbox import testing into a real Xero AU organisation is scheduled for **Grant Tranche 2**.

## Architecture Overview

```mermaid
flowchart LR
    A["1. GST-Aware Draft & ABN Mod-89 / Optional ABR Check"] --> B["2. Ephemeral Reference Key + SHA-256 Integrity SPL Memo"]
    B --> C["3. Non-Custodial Solana Pay QR (Mainnet Key-Control Gate + 15m Lock)"]
    C --> D["4. Hardened Server RPC Proxy (/api/verify-tx) with Redacted 502s"]
    D --> E["5. Fail-Closed 12-State Top-Level & Unique Account Net Balance Verifier"]
    E --> F["6. Printable A4 Draft / Verified Record + Xero-Format Invoice CSV"]
```

## Built-In Checklist Rules Based on Cited ATO Guidance

PayABN provides **built-in draft checklist rules based on cited ATO guidance** (reviewed **2026-12-29**). All AUD totals, `1/11` GST splits, and token quotes use integer-cent and `BigInt` arithmetic.

| Checklist Rule in `src/lib/ato-rules.ts` | Official Reference (Checked 2026-12-29) | Scope Assumptions & Statutory Exceptions Not Automated by This MVP |
| :--- | :--- | :--- |
| **1. Tax Invoice Threshold & Draft Check (`> A$82.50` incl. GST)** — Applies `TAX INVOICE` header and `total / 11` GST split when `gstRegistered === true` and a Mod-89 checksum-valid 11-digit Supplier ABN is entered (uses `GST RECEIPT (<= A$82.50)` at or below `A$82.50`; prompts for supplier identity, date, description, and GST amount). | [ATO — Tax invoices](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/tax-invoices) | Being registered for GST does **not** make every supply taxable (GST-free, input-taxed, and mixed supplies exist). This MVP models single-line **wholly taxable (10% GST)** or **non-GST-registered supplier** drafts only. |
| **2. Non-GST-Registered Supplier Downgrade** — Locks header to `INVOICE (No GST Charged)`, sets GST to `A$0.00`, and maps Xero `TaxType` to **`BAS Excluded`** (distinct from GST-registered `GST Free Income`) whenever `gstRegistered === false`. | [ATO — Registering for GST](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/registering-for-gst) · [ATO — Tax invoices](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/tax-invoices) | Does not evaluate whether a supplier has exceeded mandatory GST turnover thresholds (`A$75,000`, or `A$150,000` for non-profits) or ride-sourcing/taxi exceptions. |
| **3. Potential No-ABN 47% Withholding Risk (`> A$75.00` excl. GST)** — Flags `NO_ABN_WITHHOLDING_WARNING` when no Mod-89 checksum-valid 11-digit Supplier ABN is provided above `A$75.00` (excl. GST). | [ATO — Withholding if ABN not provided](https://www.ato.gov.au/businesses-and-organisations/hiring-and-paying-your-workers/payg-withholding/payments-you-need-to-withhold-from/withholding-from-suppliers/withholding-if-abn-not-provided) | Flags *potential* risk only. Statutory exemptions exist (e.g., private/domestic payers, valid *Statement by a supplier*, wholly input-taxed supplies, or certain non-resident supplies). |
| **4. High-Value Buyer Identity Prompt (`>= A$1,000.00` incl. GST)** — Requires Buyer name or Mod-89 checksum-valid 11-digit Buyer ABN before generating a Solana Pay QR on tax invoices `>= A$1,000.00`. | [ATO — Tax invoices (sales of $1,000 or more)](https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/tax-invoices) | Does not verify buyer GST input tax credit eligibility or automate Recipient Created Tax Invoice (RCTI) agreements. |

### ABN Modulus-89 Format Check vs. Live ABR Registry Lookup (`src/lib/abn.ts`)
- Local validation verifies the 11-digit Modulus-89 checksum only (`weights = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19]`). A passing checksum does **not** prove an ABN exists, is active, or is GST-registered.
- When `ABR_GUID` is unset, both `/api/abn-lookup` and the UI display an explicit amber warning: **`Format Check Only (Mod-89) — Not verified against live ABR for Active/GST status`**.
- When a free GUID from [ABR Web Services](https://abr.business.gov.au/Tools/WebServices) is configured in `ABR_GUID`, `/api/abn-lookup` queries live registry status, rejects mismatched ABNs, and reports `"Unknown"` if entity status is omitted.

## Hardened Payment Verification & Trust Model

### 1. Verification Trust Model (Stateless Non-Custodial Boundary)
Because PayABN runs with **no centralized backend database**:
- `/api/verify-tx` supports two clear usage modes:
  - **PayABN Workbench Invoice Mode** (`src/app/page.tsx`): always submits the full invoice commitment tuple (`network`, `recipient`, `tokenSymbol`, `expectedBaseUnits`, unique `reference`, `expectedMemo`, `issuedAt`, `expiresAt`).
  - **Stateless Direct Transaction Check Mode** (direct API callers): `expectedMemo`, `issuedAt`, and `expiresAt` are optional parameters; when omitted, `/api/verify-tx` explicitly reports `"Memo verification not requested"` and `"No time window constraint"` rather than claiming memo or quote-window validation occurred.
- **Mainnet Finality Lock**: On `mainnet`, `/api/verify-tx` strictly enforces `finalized` commitment and rejects caller attempts to downgrade to `confirmed` (`HTTP 400`).
- **Merchant Integrity Controls**: Merchants must treat the original invoice draft (unique ephemeral `reference` + deterministic `expectedMemo` + locked quote) as their source of truth. In the workbench UI:
  1. `computeInvoiceFingerprint` hashes all 17 editable payment and export-visible draft fields (`network`, `invoiceNo`, `recipient`, `tokenSymbol`, `expectedBaseUnits`, `reference`, `expectedMemo`, `totalAudCents`, `gstCents`, `supplierName`, `supplierAbn`, `gstRegistered`, `buyerName`, `buyerAbn`, `description`, `audToTokenRate`, `issuedDateIso`). Derived fields (`mint` from `network + tokenSymbol`, `expiresAt` from `issuedDateIso + 15m`, `requiredCommitment` from `network`) are deterministically fixed by those 17 inputs and cannot be edited independently in the UI. Editing any field unconditionally aborts in-flight RPC requests and clears prior verification state (verified across all 17 field mutations in `tests/memo.test.ts`).
  2. **Hard Duplicate-Settlement Block**: Recording the same `(network, txSignature)` against a second distinct `invoiceNo` in the local ledger is explicitly blocked (`handleSaveToLedger`).
  3. **FX Valuation Reference**: In v0.5.2, `audToTokenRate` is a user-editable reference snapshot locked for 15 minutes (`REFERENCE_SNAPSHOT` / `MANUAL_OVERRIDE`); automated read-only market FX feed integration is scheduled for Grant Tranche 1.

### 2. Mainnet Funds-Safety Gates
- Merchant recipient defaults to empty (`""`) and resets on every network switch.
- Keyless Devnet demo addresses and core Solana program addresses (`11111111111111111111111111111111`, SPL Token, Token-2022, Memo) are blocked on Mainnet across UI, `buildSolanaPayUrl`, and `/api/verify-tx`.
- Generating a Mainnet QR requires explicitly ticking *`I confirm I control the private keys for this Mainnet recipient wallet`*.
- Clicking any scenario in the top **Read-Only Devnet Proof Sandbox** opens an isolated drawer without touching the merchant invoice form.

### 3. Fail-Closed 12-State Payment Verification Engine (`src/lib/solana-verifier.ts`)
Enumerated states (12 total): `VERIFIED_PAID`, `FAILED_TX`, `NOT_FINALIZED`, `INSUFFICIENT_EVIDENCE`, `REFERENCE_UNBOUND`, `WRONG_RECIPIENT`, `WRONG_MINT`, `UNDERPAID`, `OVERPAID`, `MEMO_MISMATCH`, `EXPIRED`, `UNPAID`.
- **Top-Level Transfer Binding Only**: Rejects CPI inner transfers (`meta.innerInstructions`) from inheriting parent wrapper references (`REFERENCE_UNBOUND`).
- **Default Strict Raw Instruction Accounts**: `requireRawInstructionAccounts` defaults to `true`. Missing raw compiled instruction accounts or unresolved v0 Address Lookup Tables fail closed (`REFERENCE_UNBOUND`). `reference` must be a trailing extra account distinct from `source`, `destination`, `mint`, and `authority`.
- **Account-Level Unique Net Balance Aggregation**: Net increase (`post - pre`) is credited at most once per unique `(programId, mint, destinationAccount)`. Self-transfers (`source === destination`), negative/zero net balance deltas, missing `pre/post` balance metadata, or missing `preTokenBalances` without **both** a top-level ATA/account creation instruction **and** physical zero-lamport prior state (`preBalances[destIdx] === 0 && postBalances[destIdx] > 0`) all fail closed as `INSUFFICIENT_EVIDENCE`.
- **Token-2022 & Transfer-Fee Awareness**: Supports Native SOL, Classic SPL Token (`Tokenkeg...`), and **Token-2022 (`TokenzQd...`)** (`transfer`, `transferChecked`, `transferCheckedWithFee`). Any transfer fee that lowers net merchant receipt below `expectedBaseUnits` returns `UNDERPAID`.
- **Strict Canonical ATA & Owner Check**: Requires both `destinationAccount === canonicalAta` **and** `postTokenBalances.owner === expectedRecipient` (reassigned owner returns `WRONG_RECIPIENT`).
- **Finality & Time Window**: Mainnet enforces `finalized` (API rejects downgrade to `confirmed` with `HTTP 400`); missing RPC status is never fabricated; when `issuedAt` / `expiresAt` are provided, `blockTime === null` fails closed (`INSUFFICIENT_EVIDENCE`), transactions predating `issuedAt` are rejected, and post-expiry settlements return `EXPIRED`.

### 4. On-Chain Memo Structure & Privacy / Entropy Disclosure (`src/lib/memo.ts`)
- Format: `PAYABN:v1:<invoiceNo>:<sha256_first16_hex>`
- Preimage: `abn|invoiceNo|totalAudCents|gstCents|tokenSymbol|expectedBaseUnits|issuedAtIso`
- **Privacy & Entropy Warning**: Customer names, emails, and descriptions are excluded from the preimage, **but `<invoiceNo>` is permanently public plaintext on-chain** — always use opaque invoice numbers (never embed customer PII). Because the 64-bit truncated hash is unsalted, it serves as an integrity commitment rather than zero-knowledge privacy; an observer knowing candidate parameters can test guesses against the digest.

### 5. Local Storage, Backup & Export Warnings (`src/lib/export.ts`)
- **Browser `localStorage` Warning**: Saved invoice history lives solely in the local browser (`localStorage`, capped at 100 entries, JSON import validated against schema and `<= 512 KB`). Clearing browser data deletes local history, and shared/public computers may expose saved records to other users. Export JSON backups and verified CSV/PDF records regularly — Australian business tax records generally require **5-year retention**.
- **Draft vs. Verified Exports**: Unpaid/anomalous invoices export with explicit `DRAFT / UNPAID` markings (never `"Settled"`). Devnet exports are watermarked `DEVNET TEST RECORD — NOT FOR TAX FILING`. Xero CSV `UnitAmount` is exported in AUD **Tax Inclusive** format with strict `YYYY-MM-DD` date validation and spreadsheet formula-injection neutralization (`=`, `+`, `-`, `@`, `TAB`, `CR`).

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

## Live Solana Devnet On-Chain Proof Transactions (Native SOL)

Broadcast and confirmed on **Solana Devnet** by `scripts/devnet_e2e_proof.mjs` (ephemeral in-memory Devnet test keys generated locally during script run only — zero private keys persisted; RPC URLs, query credentials, and Bearer tokens redacted from error logs):

| Scenario & Invoice | Expected / Observed Status | Real Devnet Tx Signature & Explorer Links | Ephemeral Reference Pubkey | Integrity SPL Memo (SHA-256) |
| :--- | :--- | :--- | :--- | :--- |
| **INV-AU-DEV-101** (Verified Paid) | `VERIFIED_PAID` / `VERIFIED_PAID` | [`3R9S3JDhq1...ZWVKNgVC`](https://explorer.solana.com/tx/3R9S3JDhq1MYQtZktWQYdEkQ8wLCbaBQ14m26i5gcbNmt7zQyRvJakbf4YnhufaJAbpgNaxkVDwM5LPbZWVKNgVC?cluster=devnet) ([Solscan](https://solscan.io/tx/3R9S3JDhq1MYQtZktWQYdEkQ8wLCbaBQ14m26i5gcbNmt7zQyRvJakbf4YnhufaJAbpgNaxkVDwM5LPbZWVKNgVC?cluster=devnet)) | `GdEi5q8NxjVubqDF4e6tBXQ2DLGYmVAiEaeX9wA7cdmY` | `PAYABN:v1:INV-AU-DEV-101:a04ad0b2585f74a6` |
| **INV-AU-DEV-102** (Underpaid -20%) | `UNDERPAID` / `UNDERPAID` | [`4NPEgbVbHx...EEzHBpLv`](https://explorer.solana.com/tx/4NPEgbVbHxh6Z8DjBcsUniBxP5N9Pow8yCcjBHqV2d26NAB6rjQzfBehxVPQmQMuzpa5LkQ8zC1J3xzyEEzHBpLv?cluster=devnet) ([Solscan](https://solscan.io/tx/4NPEgbVbHxh6Z8DjBcsUniBxP5N9Pow8yCcjBHqV2d26NAB6rjQzfBehxVPQmQMuzpa5LkQ8zC1J3xzyEEzHBpLv?cluster=devnet)) | `AnjwmN2qFZwgWsY7q4SMKfpi2Tqi4rT4o2J1zT1LoNk4` | `PAYABN:v1:INV-AU-DEV-102:51f19a52e3986654` |
| **INV-AU-DEV-103** (Wrong Recipient) | `WRONG_RECIPIENT` / `WRONG_RECIPIENT` | [`4MHGyG939U...k9K6abcV`](https://explorer.solana.com/tx/4MHGyG939UuRGiAwsAnw7fK19B2Xr65Ko18esgj3rDh7WA8GKqyuvRAiKfejJR6fEtE5cs3MepYrxocCk9K6abcV?cluster=devnet) ([Solscan](https://solscan.io/tx/4MHGyG939UuRGiAwsAnw7fK19B2Xr65Ko18esgj3rDh7WA8GKqyuvRAiKfejJR6fEtE5cs3MepYrxocCk9K6abcV?cluster=devnet)) | `E5Kqv22hgBeCVaTUYrWubfG5wok1bJETx33aYGZLWn9` | `PAYABN:v1:INV-AU-DEV-103:dd877d87aac6add5` |

## Quickstart, Security & Verification Commands

```bash
cp .env.example .env.local   # Optional: configure ABR_GUID / server-side RPC endpoints
npm ci                       # Reproducible install from package-lock.json (.npmrc sets legacy-peer-deps=true for @solana/pay peer compatibility with Next 15/React 19)
npx tsc --noEmit --incremental false
npm test
npm run build
npm start
```

See [SECURITY.md](./SECURITY.md) for data-flow privacy disclosures, `.npmrc` hygiene, and our transparent `npm audit --omit=dev` transitive dependency report.

## Non-Custodial & Regulatory Boundary Disclaimer

PayABN is an **open-source, 100% non-custodial developer toolkit** designed to help prepare GST-aware invoice records. **PayABN is not endorsed, certified, or approved by the Australian Taxation Office (ATO).** Software outputs are drafts and checklists for general information only and do **not** constitute registered **Tax Practitioners Board (TPB)** tax/BAS agent advice, legal advice, or financial product advice under an **Australian Financial Services Licence (AFSL)**. Stablecoins (`AUDD`, `USDG`, `USDC`) carry issuer, redemption, de-peg, and FX valuation risks that remain solely with the user. Verify all tax and BAS obligations with a qualified Australian accountant.

## License

Released under the [MIT License](./LICENSE).
