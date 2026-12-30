# Security & Data Privacy Policy (`SECURITY.md`)

## 1. Non-Custodial Scope & Key Distinction
PayABN is an **MIT-licensed, 100% non-custodial** invoicing draft and Solana payment verification toolkit (`v0.5.2`).
- **Web Application & API Routes (`src/`)**: The PayABN web app and server API routes **never** generate, store, transmit, or request user private keys or seed phrases. All Solana Pay transfers execute peer-to-peer directly between the payer's wallet and the merchant's wallet.
- **Developer Devnet E2E Script (`scripts/devnet_e2e_proof.mjs`)**: Run strictly offline/locally by developers to generate public Devnet proof fixtures. It generates ephemeral in-memory Solana **Devnet** test keypairs during execution only, never writes private keys to disk, never touches Mainnet funds, and redacts all RPC URLs, query credentials, and Bearer tokens from error logs.
- **Mainnet Safety Gates**: Keyless Devnet demo addresses and core Solana program IDs are blocked from Mainnet QR generation and verification (`P0-01`).

## 2. Data Flow, API Abuse Protection & Browser Storage Boundary
| Data Category | Storage / Processing Location | Server Persistence | Protections & Retention Notes |
| :--- | :--- | :---: | :--- |
| Invoice drafts & saved ledger history | User's browser `localStorage` only | **None** | Cleared if browser cache is wiped; avoid shared/public PCs; export JSON/CSV backups regularly (Australian business records generally require 5-year retention). |
| ABN lookup query (`/api/abn-lookup`) | Proxied server-side to `abr.business.gov.au` only when `ABR_GUID` is configured; otherwise local Mod-89 format check | **None** | Protected by 30 req/min/IP sliding-window rate limiter (`HTTP 429` + `Retry-After`) & 4 KB body cap (`HTTP 413`); 8s upstream timeout; no ABN query logs persisted. |
| Payment verification (`/api/verify-tx`) | Proxied server-side to configured Solana RPC (`SOLANA_MAINNET_RPC` / `SOLANA_DEVNET_RPC` or public Solana RPC) | **None** | Protected by 30 req/min/IP sliding-window rate limiter (`HTTP 429` + `Retry-After`) & 8 KB body cap (`HTTP 413`); 10s upstream timeout; redacts RPC URLs and API keys from HTTP 502 responses. |
| On-chain SPL Memo (`PAYABN:v1:<invoiceNo>:<sha256_16>`) | Public Solana blockchain (permanent) | **Immutable on-chain** | `<invoiceNo>` is public plaintext; use opaque IDs (never customer names or emails). |

## 3. Repository Hygiene, Deployment Controls & Runtime Node Pinning
- **Target Public Repository**: `https://github.com/haideng649-a11y/payabn` (owner: `haideng649-a11y`, branch `main`). Security settings checklist prior to public release: enable GitHub Secret Scanning & Push Protection, Dependabot security alerts, and Private Vulnerability Reporting.
- **Public Demo Hosting (Vercel Hobby / Free Tier)**: Deployed under the maintainer's personal Vercel account with **zero paid RPC keys or secret `ABR_GUID` injected** on the public Devnet demo (falls back cleanly to public Solana Devnet RPC + local Mod-89 check, preventing quota billing exposure); protected by the in-app rate limiter and Vercel Hobby hard spend cap (`$0`).
- **Node.js Pinning**: `.nvmrc` pins `22` and `package.json` pins `"engines": { "node": "22.x" }`. Production Vercel deployments lock to Node.js `22.x`; runtime `bigint-buffer` fallback behavior is verified directly in deployed Vercel logs during Tranche 1 CI hardening.
- **Config Files**: `.npmrc` contains only non-secret install preferences (`legacy-peer-deps=true`, `fund=false`, `audit=false`) and **zero** auth tokens; `.env.example` contains empty placeholders only.

## 4. Complete Transitive Runtime Dependency Audit (`npm audit --omit=dev`, Post `npm audit fix`, Checked 2026-12-30)
Running `npm audit fix` resolved the `@solana/web3.js` advisory; `npm audit --omit=dev` against `package-lock.json` now reports **0 critical**, **5 high**, and **4 moderate** (total **9** entries across 4 root upstream advisories and 5 parent dependency wrappers):

| # | Package | Severity | Direct? | Dependency Chain / Root Advisory | Runtime Exposure & Tranche 1 Remediation Plan |
| :-: | :--- | :---: | :---: | :--- | :--- |
| 1 | `bigint-buffer` | **high** | No | Root: `GHSA-3gc7-fjrx-p6mg` (`toBigIntLE()` C++ addon buffer overflow) | Used transitively by `@solana/spl-token` (`getAssociatedTokenAddressSync`); pure-JS fallback when native bindings are absent (verified on Vercel Node 22.x in Tranche 1). Planned removal via pure-JS PDA derivation / `@solana/kit` evaluation in Tranche 1. |
| 2 | `@solana/buffer-layout-utils` | **high** | No | Wrapper via `bigint-buffer` | Transitive wrapper only; closed when `bigint-buffer` chain is replaced. |
| 3 | `@solana/spl-token` | **high** | Yes | Wrapper via `@solana/buffer-layout-utils` | Only `getAssociatedTokenAddressSync` is called (`src/lib/solana-verifier.ts`); replaceable with pure-JS PDA derivation in Tranche 1. |
| 4 | `@solana/pay` | **high** | Yes | Wrapper via `@solana/spl-token` | Only `encodeURL` is called (`src/lib/solana-pay.ts`); replaceable with spec-compliant URI builder in Tranche 1 to drop `bigint-buffer`. |
| 5 | `postcss` | **high** | No | Root: `GHSA-qx2v-qp2m-jg93`, `GHSA-6g55-p6wh-862q`, `GHSA-fxqj-rqcc-2cmp`, `GHSA-r28c-9q8g-f849` | Bundled inside `next@15.5.31` for build-time Tailwind CSS compilation only (`postcss.config.mjs`); zero runtime invocation on user input. |
| 6 | `next` | **moderate** | Yes | Wrapper via bundled `postcss` | Upgrade path to patched Next.js `16.x` tracked in Tranche 1 CI hardening. |
| 7 | `stream-json` | **moderate** | No | Root: `GHSA-528h-pc64-c93x`, `GHSA-hqr4-qq8f-hg3x`, `GHSA-mjw6-4jj6-33hc` | Transitive under `jayson@4.3.2` (pinned by upstream `jayson`); mitigated by 8 KB API body cap & server-controlled RPC URLs; tracked for `@solana/kit` migration in Tranche 1. |
| 8 | `uuid` | **moderate** | No | Root: `GHSA-w5hq-g745-h8pq` (v3/v5/v6 buffer bounds check) | Transitive under `jayson@4.3.2`; tracked alongside `jayson` removal in Tranche 1. |
| 9 | `jayson` | **moderate** | No | Wrapper via `stream-json`, `uuid` | Transitive JSON-RPC helper; removed if migrating to `@solana/kit` or patched upstream `jayson`. |

## 5. Reporting a Vulnerability
Please report security issues privately via **GitHub Security Advisories** (once Private Vulnerability Reporting is enabled on `haideng649-a11y/payabn`) or email the maintainer directly at **`haideng649@gmail.com`** (target initial acknowledgment within **72 hours**). Do not submit Mainnet private keys or customer PII in reports.
