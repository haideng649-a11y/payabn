# Security & Data Privacy Policy (`SECURITY.md`)

## 1. Non-Custodial Scope & Key Distinction
PayABN is an **MIT-licensed, 100% non-custodial** invoicing draft and Solana payment verification toolkit (`v0.5.2`).
- **Web Application & API Routes (`src/`)**: The PayABN web app and server API routes **never** generate, store, transmit, or request user private keys or seed phrases. All Solana Pay transfers execute peer-to-peer directly between the payer's wallet and the merchant's wallet.
- **Developer Devnet E2E Script (`scripts/devnet_e2e_proof.mjs`)**: Run strictly offline/locally by developers to generate public Devnet proof fixtures. It generates ephemeral in-memory Solana **Devnet** test keypairs during execution only, never writes private keys to disk, never touches Mainnet funds, and redacts all RPC URLs, query credentials, and Bearer tokens from error logs.
- **Mainnet Safety Gates**: Keyless Devnet demo addresses and core Solana program IDs are blocked from Mainnet QR generation and verification (`P0-01`). Mainnet calls to `/api/verify-tx` strictly enforce `finalized` commitment and reject caller attempts to downgrade to `confirmed` (`HTTP 400`).

## 2. Data Flow, API Abuse Protection & Browser Storage Boundary
| Data Category | Storage / Processing Location | Server Persistence | Protections & Honest Boundaries |
| :--- | :--- | :---: | :--- |
| Invoice drafts & saved ledger history | User's browser `localStorage` only | **None** | Cleared if browser cache is wiped; avoid shared/public PCs; export JSON/CSV backups regularly (Australian business records generally require 5-year retention). |
| ABN lookup query (`/api/abn-lookup`) | Proxied server-side to `abr.business.gov.au` only when `ABR_GUID` is configured; otherwise local Mod-89 format check | **None** | Workbench UI sends `POST /api/abn-lookup` (keeps ABN out of query-string logs); streaming 4 KB body cap (`HTTP 413`, no unbounded `req.text()` fallback); platform-gated IP rate limiter (`VERCEL=1` / `TRUST_CF_HEADERS=1` / `TRUST_PROXY_HEADERS=1`, else shared bucket); 8s upstream timeout & 64 KB upstream response cap. |
| Payment verification (`/api/verify-tx`) | Proxied server-side to configured Solana RPC (`SOLANA_MAINNET_RPC` / `SOLANA_DEVNET_RPC` or public Solana RPC) | **None** | Streaming 8 KB body cap (`HTTP 413`, aborts read before full buffering); platform-gated per-instance 30 req/min/IP sliding-window limiter (`HTTP 429` + `Retry-After`); 10s upstream timeout; redacts RPC URLs and API keys from HTTP 502 responses. |
| On-chain SPL Memo (`PAYABN:v1:<invoiceNo>:<sha256_16>`) | Public Solana blockchain (permanent) | **Immutable on-chain** | `<invoiceNo>` is public plaintext; use opaque IDs (never customer names or emails). |

> **Serverless Rate-Limit Scope Notice**: The built-in rate limiter (`src/lib/rate-limit.ts`) stores buckets in per-instance memory. Across horizontally scaled serverless instances (e.g., Vercel), it provides **best-effort per-warm-instance throttling** rather than a globally synchronized distributed quota. Hard billing protection on the public Devnet demo comes from deploying on Vercel Hobby (`$0` hard cap) with zero paid RPC keys or secret `ABR_GUID` injected.

## 3. Repository Hygiene, Deployment Controls & Runtime Node Pinning
- **Target Public Repository**: `https://github.com/haideng649-a11y/payabn` (owner: `haideng649-a11y`, branch `main`). GitHub repository security checklist (to be enabled before making the repository public): Secret Scanning & Push Protection, Dependabot security alerts, and Private Vulnerability Reporting.
- **Public Demo Hosting (Vercel Hobby / Free Tier)**: Deployed under the maintainer's personal Vercel account with **zero paid RPC keys or secret `ABR_GUID` injected** on the public Devnet demo (uses free public Devnet RPC + local Mod-89 check).
- **HTTP Security Headers (`next.config.mjs`)**: Sets `X-Content-Type-Options: nosniff`, `X-Frame-Options: DENY`, `Referrer-Policy: no-referrer`, `Permissions-Policy: camera=(), microphone=(), geolocation=()`, and `Content-Security-Policy: frame-ancestors 'none'`.
- **Node.js `22.x` Pinning**: `.nvmrc` pins `22` and `package.json` pins `"engines": { "node": "22.x" }` (note: local verification ran on Node.js `v26.13.1`, emitting `npm warn EBADENGINE`; Vercel respects `"engines": { "node": "22.x" }`). Deployed Node `22.x` `bigint-buffer` runtime fallback behavior will be verified directly in Vercel deployment logs immediately upon deployment and recorded in Tranche 1 CI.
- **Config Files**: `.npmrc` contains only non-secret install preferences (`legacy-peer-deps=true`, `fund=false`, `audit=false`) and **zero** auth tokens; `.env.example` contains empty placeholders only.

## 4. Complete Transitive Runtime Dependency Audit (`npm audit --omit=dev`, Checked 2026-12-30)
All non-breaking fixable advisories (`@solana/web3.js`, `jayson`, `stream-json`, `uuid`) have been **resolved via `npm audit fix` + `package.json` `overrides` (`stream-json: ^3.9.1`, `uuid: ^11.1.1`)**. Running `npm audit --omit=dev` now reports **0 critical**, **5 high**, and **1 moderate** (total **6** entries — 0 non-breaking fixes remaining):

| # | Package | Severity | Direct? | Dependency Chain / Root Advisory | Runtime Exposure & Tranche 1 Remediation Plan |
| :-: | :--- | :---: | :---: | :--- | :--- |
| 1 | `bigint-buffer` | **high** | No | Root: `GHSA-3gc7-fjrx-p6mg` (`toBigIntLE()` C++ addon buffer overflow) | Used transitively by `@solana/spl-token` (`getAssociatedTokenAddressSync`); pure-JS fallback when native bindings are absent (verified on Vercel Node `22.x` upon deployment). Planned removal via pure-JS PDA derivation / `@solana/kit` in Tranche 1. |
| 2 | `@solana/buffer-layout-utils` | **high** | No | Wrapper via `bigint-buffer` | Transitive wrapper only; closed when `bigint-buffer` chain is replaced. |
| 3 | `@solana/spl-token` | **high** | Yes | Wrapper via `@solana/buffer-layout-utils` | Only `getAssociatedTokenAddressSync` is called (`src/lib/solana-verifier.ts`); replaceable with pure-JS PDA derivation in Tranche 1. |
| 4 | `@solana/pay` | **high** | Yes | Wrapper via `@solana/spl-token` | Only `encodeURL` is called (`src/lib/solana-pay.ts`); replaceable with spec-compliant URI builder in Tranche 1 to drop `bigint-buffer`. |
| 5 | `postcss` | **high** | No (runtime) / Yes (`devDependencies`) | Root: `GHSA-qx2v-qp2m-jg93`, `GHSA-6g55-p6wh-862q`, `GHSA-fxqj-rqcc-2cmp`, `GHSA-r28c-9q8g-f849` | Appears both as a `devDependency` for Tailwind CSS compilation (`postcss.config.mjs`) and bundled inside `next@15.5.31` for build-time CSS bundling only; zero runtime API or page code invokes PostCSS on user input. |
| 6 | `next` | **moderate** | Yes | Wrapper via bundled `postcss` | Upgrade path to patched Next.js `16.x` tracked in Tranche 1 CI hardening. |

## 5. Reporting a Vulnerability
Please report security issues privately via **GitHub Security Advisories** (once Private Vulnerability Reporting is enabled on `haideng649-a11y/payabn`) or email the maintainer directly at **`haideng649@gmail.com`** (target initial acknowledgment within **72 hours**). Do not submit Mainnet private keys or customer PII in reports.
