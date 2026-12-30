# Security & Data Privacy Policy (`SECURITY.md`)

## 1. Non-Custodial Scope & Key Distinction
PayABN is an **MIT-licensed, 100% non-custodial** invoicing draft and Solana payment verification toolkit (`v0.5.2`).
- **Web Application & API Routes (`src/`)**: The PayABN web app and server API routes **never** generate, store, transmit, or request user private keys or seed phrases. All Solana Pay transfers execute peer-to-peer directly between the payer's wallet and the merchant's wallet.
- **Developer Devnet E2E Script (`scripts/devnet_e2e_proof.mjs`)**: Run strictly offline/locally by developers to generate public Devnet proof fixtures. It generates ephemeral in-memory Solana **Devnet** test keypairs during execution only, never writes private keys to disk, never touches Mainnet funds, and redacts all RPC URLs, query credentials, and Bearer tokens from error logs.
- **Mainnet Safety Gates**: Keyless Devnet demo addresses and core Solana program IDs are blocked from Mainnet QR generation and verification (`P0-01`).

## 2. Data Flow & Browser Storage Boundary
| Data Category | Storage / Processing Location | Server Persistence | Notes |
| :--- | :--- | :---: | :--- |
| Invoice drafts & saved ledger history | User's browser `localStorage` only | **None** | Cleared if browser cache is wiped; avoid shared/public PCs; export JSON/CSV backups regularly (Australian business records generally require 5-year retention). |
| ABN lookup query (`/api/abn-lookup`) | Proxied server-side to `abr.business.gov.au` only when `ABR_GUID` is configured; otherwise local Mod-89 format check | **None** | Protected by 30 req/min/IP rate limiter & 4 KB body cap; no ABN query logs persisted. |
| Payment verification (`/api/verify-tx`) | Proxied server-side to configured Solana RPC (`SOLANA_MAINNET_RPC` / `SOLANA_DEVNET_RPC` or public Solana RPC) | **None** | Protected by 30 req/min/IP rate limiter & 8 KB body cap; redacts RPC URLs and API keys from HTTP 502 responses. |
| On-chain SPL Memo (`PAYABN:v1:<invoiceNo>:<sha256_16>`) | Public Solana blockchain (permanent) | **Immutable on-chain** | `<invoiceNo>` is public plaintext; use opaque IDs (never customer names or emails). |

## 3. Repository Hygiene & Runtime Node Pinning
- `.npmrc` contains only non-secret install preferences (`legacy-peer-deps=true`, `fund=false`, `audit=false`) and **zero** registry authentication tokens.
- `.env.example` contains empty placeholders only; `.env*`, `*.key`, `*.pem`, and `*-keypair.json` are git-ignored.
- `package.json` pins `"engines": { "node": "22.x" }` and `.nvmrc` pins `22`. Production Vercel deployments lock to Node.js `22.x`; native C++ addon exposure for `bigint-buffer` is verified directly in the deployed Vercel runtime logs during Tranche 1 CI hardening rather than assumed from local macOS runs.

## 4. Complete Transitive Runtime Dependency Audit (`npm audit --omit=dev`, Checked 2026-12-29)
Running `npm audit --omit=dev` against `package-lock.json` reports **0 critical**, **5 high**, and **5 moderate** (total **10** entries across 4 root advisories and their 6 parent dependency wrappers):

| # | Package | Severity | Direct? | Dependency Chain / Root Advisory | Runtime Exposure & Tranche 1 Remediation Plan |
| :-: | :--- | :---: | :---: | :--- | :--- |
| 1 | `bigint-buffer` | **high** | No | Root: `GHSA-3gc7-fjrx-p6mg` (`toBigIntLE()` C++ addon buffer overflow) | Used by `@solana/spl-token` for ATA/layout helpers; pure-JS fallback when native bindings are absent (must be verified on target Vercel Node runtime). Planned migration to `@solana/kit` evaluated in Tranche 1. |
| 2 | `@solana/buffer-layout-utils` | **high** | No | Wrapper via `bigint-buffer` | Transitive wrapper only; closed when `bigint-buffer` chain is replaced. |
| 3 | `@solana/spl-token` | **high** | Yes | Wrapper via `@solana/buffer-layout-utils` | Only `getAssociatedTokenAddressSync` is called; evaluated for direct pure-JS PDA derivation in Tranche 1. |
| 4 | `@solana/pay` | **high** | Yes | Wrapper via `@solana/spl-token` | Used for `solana:` URI encoding (`encodeURL`); replaceable with spec-compliant URI builder in Tranche 1 to drop `bigint-buffer`. |
| 5 | `postcss` | **high** | No | Root: `GHSA-qx2v-qp2m-jg93`, `GHSA-6g55-p6wh-862q`, `GHSA-fxqj-rqcc-2cmp`, `GHSA-r28c-9q8g-f849` | Bundled inside `next@15.5.31` for build-time CSS compilation only; PayABN does not accept or compile untrusted user CSS at runtime. |
| 6 | `next` | **moderate** | Yes | Wrapper via bundled `postcss` | Upgrade path to patched Next.js (`16.x`) tracked in Tranche 1 CI hardening. |
| 7 | `stream-json` | **moderate** | No | Root: `GHSA-528h-pc64-c93x`, `GHSA-hqr4-qq8f-hg3x`, `GHSA-mjw6-4jj6-33hc` | Transitive under `jayson`; fixable via `npm audit fix` / `@solana/web3.js` upgrade in Tranche 1. |
| 8 | `uuid` | **moderate** | No | Root: `GHSA-w5hq-g745-h8pq` (buffer bounds check in v3/v5/v6) | Transitive under `jayson`; fixable via `npm audit fix` in Tranche 1. |
| 9 | `jayson` | **moderate** | No | Wrapper via `stream-json`, `uuid` | Server-side JSON-RPC client inside `@solana/web3.js`; closed alongside `stream-json` & `uuid`. |
| 10 | `@solana/web3.js` | **moderate** | Yes | Wrapper via `jayson` | Server-side RPC proxy only (`/api/verify-tx`); closed via `npm audit fix` / SDK upgrade in Tranche 1. |

## 5. Reporting a Vulnerability
Please open a GitHub Security Advisory or contact the maintainers via the repository's security tab before public disclosure. Do not submit live Mainnet private keys or sensitive customer PII in issue reports.
