# Security & Data Privacy Policy (`SECURITY.md`)

## 1. Non-Custodial Scope
PayABN is an **MIT-licensed, 100% non-custodial** invoicing draft and Solana payment verification toolkit.
- PayABN **never** generates, stores, transmits, or requests user private keys or seed phrases.
- All Solana Pay transfers execute peer-to-peer directly from the payer's wallet to the merchant's wallet.
- Keyless Devnet demo addresses and core Solana program IDs are blocked from Mainnet QR generation and verification (`P0-01`).

## 2. Data Flow & Browser Storage Boundary
| Data Category | Storage / Processing Location | Server Persistence | Notes |
| :--- | :--- | :---: | :--- |
| Invoice drafts & saved ledger history | User's browser `localStorage` only | **None** | Cleared if browser cache is wiped; avoid shared/public PCs; export JSON/CSV backups regularly (Australian business records generally require 5-year retention). |
| ABN lookup query (`/api/abn-lookup`) | Proxied server-side to `abr.business.gov.au` only when `ABR_GUID` is configured; otherwise local Mod-89 format check | **None** | No ABN query logs or customer records are persisted server-side. |
| Payment verification (`/api/verify-tx`) | Proxied server-side to configured Solana RPC (`SOLANA_MAINNET_RPC` / `SOLANA_DEVNET_RPC` or public Solana RPC) | **None** | Redacts RPC URLs and API keys from HTTP 502 error responses. |
| On-chain SPL Memo (`PAYABN:v1:<invoiceNo>:<sha256_16>`) | Public Solana blockchain (permanent) | **Immutable on-chain** | `<invoiceNo>` is public plaintext; use opaque IDs (never customer names or emails). |

## 3. Repository & Configuration Hygiene
- `.npmrc` contains only non-secret install preferences (`legacy-peer-deps=true`, `fund=false`, `audit=false`) and **zero** registry authentication tokens.
- `.env.example` contains empty placeholders only; `.env*`, `*.key`, `*.pem`, and `*-keypair.json` are git-ignored.

## 4. Transitive Dependency Audit Disclosure (`npm audit --omit=dev`, Checked 2026-12-29)
Running `npm audit --omit=dev` against `package-lock.json` reports **0 critical** runtime vulnerabilities and **10 transitive advisories (5 high, 5 moderate)** originating exclusively from upstream Solana & Next.js packages:
1. **`bigint-buffer` (high)** via `@solana/pay` -> `@solana/spl-token` -> `@solana/buffer-layout-utils` (`GHSA-3gc7-fjrx-p6mg`): C++ native addon buffer overflow. On Node.js v26+, native bindings fail to load and automatically fall back to pure-JS implementation; upstream migration to `@solana/kit` is tracked for Tranche 1.
2. **`postcss` (high)** bundled inside `next@15.5.31`: build-time CSS compilation only; PayABN does not accept or compile untrusted user CSS at runtime.
3. **`stream-json` & `uuid` (moderate)** via `@solana/web3.js` -> `jayson`: addressed via `npm audit fix` / upstream SDK upgrade in Tranche 1 CI hardening.

## 5. Reporting a Vulnerability
Please open a GitHub Security Advisory or contact the maintainers via the repository's security tab before public disclosure. Do not submit live Mainnet private keys or sensitive customer PII in issue reports.
