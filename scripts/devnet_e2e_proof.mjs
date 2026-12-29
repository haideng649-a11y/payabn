#!/usr/bin/env node
/**
 * PayABN Real Solana Devnet End-to-End On-Chain Proof Generator & Verifier
 *
 * 1. Generates ephemeral in-memory Devnet wallets (ZERO secret keys persisted or logged).
 * 2. Logs ONLY the RPC hostname (`new URL(DEVNET_RPC_URL).hostname`) so query API keys can never leak in logs (P0-07.2).
 * 3. Acquires Devnet test SOL via custom RPC `requestAirdrop` or Solana Cookbook's Agent Faucet.
 * 4. Broadcasts & confirms 3 REAL Solana Devnet transactions via pure HTTP JSON-RPC:
 *    - Tx 1: VERIFIED_PAID (Exact 0.011 SOL + valid merchant + bound reference + matching SHA-256 memo)
 *    - Tx 2: UNDERPAID (-20% shortfall = 0.0088 SOL caught by BigInt balance-delta engine)
 *    - Tx 3: WRONG_RECIPIENT (Sent to wrong recipient wallet despite bound reference & memo)
 * 5. Runs production `src/lib/solana-verifier.ts` engine and writes public fixtures + `DEMO_ONLY_DEVNET_RECIPIENTS`.
 */

import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  Connection,
  Keypair,
  LAMPORTS_PER_SOL,
  PublicKey,
  SystemProgram,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import { createServer } from "vite";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const projectRoot = path.resolve(__dirname, "..");

const DEVNET_RPC_URL =
  process.env.SOLANA_DEVNET_RPC?.trim() || "https://api.devnet.solana.com";
const AGENT_DRIP_URL = "https://0tx.io/drip/v1/sol";
const MEMO_V2_PROGRAM_ID = new PublicKey(
  "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr"
);
const MIN_REQUIRED_LAMPORTS = 35_000_000;

function getRedactedRpcHostname(rawUrl) {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return "configured-rpc-host";
  }
}

export function redactLogMessage(raw) {
  const str =
    raw instanceof Error
      ? raw.message
      : typeof raw === "string"
        ? raw
        : "Execution error";
  return str
    .replace(/https?:\/\/[^\s"'<>]+/gi, (matched) => {
      try {
        return `[REDACTED_URL:${new URL(matched).hostname}]`;
      } catch {
        return "[REDACTED_URL]";
      }
    })
    .replace(
      /([?&;\s]|^)((?:x-)?(?:api[-_]?key|apikey|key|token|auth|secret|guid|password|pwd)\s*=\s*)([^\s&"'<>]+)/gi,
      "$1$2[REDACTED]"
    )
    .replace(/Bearer\s+\S+/gi, "Bearer [REDACTED]");
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForBalance(connection, pubkey, minLamports, maxPolls = 20) {
  for (let i = 0; i < maxPolls; i++) {
    const bal = await connection.getBalance(pubkey, "confirmed");
    if (bal >= minLamports) {
      return bal;
    }
    await sleep(2000);
  }
  return connection.getBalance(pubkey, "confirmed");
}

async function requestDevnetFunding(connection, payerPubkey) {
  if (
    process.env.SOLANA_DEVNET_RPC &&
    !process.env.SOLANA_DEVNET_RPC.includes("api.devnet.solana.com")
  ) {
    try {
      console.log(
        `[Funding] Trying custom provider requestAirdrop (0.1 SOL) for ${payerPubkey.toBase58()}...`
      );
      const sig = await connection.requestAirdrop(
        payerPubkey,
        Math.round(0.1 * LAMPORTS_PER_SOL)
      );
      console.log(`[Funding] Custom RPC airdrop tx submitted: ${sig}`);
      const bal = await waitForBalance(
        connection,
        payerPubkey,
        MIN_REQUIRED_LAMPORTS
      );
      if (bal >= MIN_REQUIRED_LAMPORTS) {
        return bal;
      }
    } catch {
      console.warn(
        "[Funding] Custom RPC requestAirdrop unavailable, falling back to Agent Faucet..."
      );
    }
  }

  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      console.log(
        `[Funding] Requesting 0.1 Devnet SOL from Solana Agent Faucet (0tx.io) for ${payerPubkey.toBase58()}...`
      );
      const res = await fetch(AGENT_DRIP_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
        },
        body: JSON.stringify({ devnet_address: payerPubkey.toBase58() }),
        signal: AbortSignal.timeout(15_000),
      });

      const bodyText = await res.text();
      console.log(
        `[Funding] Agent Faucet HTTP ${res.status}: ${bodyText.slice(0, 240)}`
      );

      if (res.ok) {
        const bal = await waitForBalance(
          connection,
          payerPubkey,
          MIN_REQUIRED_LAMPORTS,
          20
        );
        if (bal >= MIN_REQUIRED_LAMPORTS) {
          console.log(
            `[Funding] Confirmed Devnet balance: ${(
              bal / LAMPORTS_PER_SOL
            ).toFixed(4)} SOL`
          );
          return bal;
        }
      } else if (res.status === 429 || res.status === 403) {
        throw new Error(`Agent faucet rate-limited (HTTP ${res.status})`);
      }
    } catch (err) {
      const waitMs = 3000 * Math.pow(2, attempt);
      console.warn(
        `[Funding] Attempt ${attempt + 1} warning: ${redactLogMessage(err)}`
      );
      if (attempt < 2) {
        await sleep(waitMs);
      }
    }
  }

  throw new Error(
    "Unable to acquire Devnet SOL automatically. Configure SOLANA_DEVNET_RPC with airdrop support or retry after faucet cooldown."
  );
}

async function sendAndConfirmViaHttpRpc(connection, transaction, signers) {
  const latest = await connection.getLatestBlockhash("confirmed");
  transaction.recentBlockhash = latest.blockhash;
  transaction.feePayer = signers[0].publicKey;
  transaction.sign(...signers);

  const rawBytes = transaction.serialize();
  const signature = await connection.sendRawTransaction(rawBytes, {
    skipPreflight: false,
    preflightCommitment: "confirmed",
    maxRetries: 5,
  });

  for (let poll = 0; poll < 25; poll++) {
    await sleep(1500);
    const statuses = await connection.getSignatureStatuses([signature], {
      searchTransactionHistory: true,
    });
    const st = statuses?.value?.[0];
    if (st) {
      if (st.err) {
        throw new Error(
          `Transaction ${signature} failed on-chain: ${JSON.stringify(st.err)}`
        );
      }
      if (
        st.confirmationStatus === "confirmed" ||
        st.confirmationStatus === "finalized"
      ) {
        return signature;
      }
    }
    if (poll % 3 === 2) {
      try {
        await connection.sendRawTransaction(rawBytes, {
          skipPreflight: true,
          maxRetries: 2,
        });
      } catch {
        // Ignore duplicate tx errors
      }
    }
  }

  throw new Error(`Timed out waiting for confirmation of ${signature}`);
}

async function fetchTransactionWithRetry(connection, signature) {
  for (let i = 0; i < 10; i++) {
    const [parsedTx, rawTx, sigStatuses] = await Promise.all([
      connection.getParsedTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      }),
      connection.getTransaction(signature, {
        commitment: "confirmed",
        maxSupportedTransactionVersion: 0,
      }),
      connection.getSignatureStatuses([signature], {
        searchTransactionHistory: true,
      }),
    ]);

    if (parsedTx && rawTx) {
      const confirmationStatus =
        sigStatuses?.value?.[0]?.confirmationStatus ?? null;
      return { parsedTx, rawTx, confirmationStatus };
    }
    await sleep(1500);
  }
  throw new Error(`Timed out fetching confirmed Devnet transaction ${signature}`);
}

async function main() {
  const vite = await createServer({
    root: projectRoot,
    server: { middlewareMode: true },
    appType: "custom",
    logLevel: "error",
  });

  try {
    const { evaluateAtoInvoice } = await vite.ssrLoadModule(
      "/src/lib/ato-rules.ts"
    );
    const { buildInvoiceMemo } = await vite.ssrLoadModule("/src/lib/memo.ts");
    const { verifySolanaPayment, extractRawInstructionAccounts } =
      await vite.ssrLoadModule("/src/lib/solana-verifier.ts");
    const { getExplorerTxUrl, getSolscanTxUrl } = await vite.ssrLoadModule(
      "/src/lib/tokens.ts"
    );

    // P0-07.2: Log hostname ONLY (never full URL path or API key query parameters)
    console.log(
      `[PayABN E2E] Connecting to Solana Devnet RPC host: ${getRedactedRpcHostname(
        DEVNET_RPC_URL
      )}`
    );
    const connection = new Connection(DEVNET_RPC_URL, "confirmed");

    const payer = Keypair.generate();
    const merchant = Keypair.generate();
    const wrongRecipient = Keypair.generate();

    console.log(
      `[PayABN E2E] Ephemeral Merchant Pubkey: ${merchant.publicKey.toBase58()}`
    );
    console.log(
      `[PayABN E2E] Ephemeral Decoy Wrong Pubkey: ${wrongRecipient.publicKey.toBase58()}`
    );

    await requestDevnetFunding(connection, payer.publicKey);

    const baseSupplierAbn = "59116151136";
    const supplierName = "Sydney Solana Studio Pty Ltd (Demo)";
    const buyerName = "Melbourne Coffee Roasters Pty Ltd (Demo)";

    const scenarios = [
      {
        id: "verified_paid",
        badge: "VERIFIED_PAID",
        title: "Verified Paid (Exact + SHA-256 Memo)",
        subtitle: "Exact 0.011 SOL + bound reference + invoice commitment hash",
        expectedStatus: "VERIFIED_PAID",
        invoiceNo: "INV-AU-DEV-101",
        description: "Solana Pay POS Integration Sprint",
        totalAudCents: 11000,
        audToTokenRate: "0.0001",
        actualLamportsMultiplier: 1.0,
        sendToWrongRecipient: false,
      },
      {
        id: "underpaid",
        badge: "UNDERPAID",
        title: "Underpaid Anomaly (-20% Shortfall)",
        subtitle: "Sent 0.0088 SOL instead of 0.011 SOL — caught by BigInt check",
        expectedStatus: "UNDERPAID",
        invoiceNo: "INV-AU-DEV-102",
        description: "Xero BAS Reconciliation Setup",
        totalAudCents: 11000,
        audToTokenRate: "0.0001",
        actualLamportsMultiplier: 0.8,
        sendToWrongRecipient: false,
      },
      {
        id: "wrong_recipient",
        badge: "WRONG_RECIPIENT",
        title: "Wrong Recipient Spoof Attempt",
        subtitle: "Valid reference & memo attached, but diverted to wrong wallet",
        expectedStatus: "WRONG_RECIPIENT",
        invoiceNo: "INV-AU-DEV-103",
        description: "Token-2022 Checkout Audit",
        totalAudCents: 11000,
        audToTokenRate: "0.0001",
        actualLamportsMultiplier: 1.0,
        sendToWrongRecipient: true,
      },
    ];

    const generatedFixtures = [];

    for (const sc of scenarios) {
      const nowMs = Date.now();
      const referencePubkey = Keypair.generate().publicKey;

      const atoEval = evaluateAtoInvoice({
        invoiceNo: sc.invoiceNo,
        supplierName,
        supplierAbn: baseSupplierAbn,
        gstRegistered: true,
        buyerName,
        description: sc.description,
        totalAudCents: sc.totalAudCents,
        network: "devnet",
        tokenSymbol: "SOL",
        audToTokenRate: sc.audToTokenRate,
        rateSource: "MANUAL_OVERRIDE",
        nowMs,
      });

      if (!atoEval.canIssue) {
        throw new Error(
          `Invoice draft check blocked ${sc.invoiceNo}: ${JSON.stringify(
            atoEval.blockers
          )}`
        );
      }

      const expectedMemo = buildInvoiceMemo({
        abn: atoEval.normalizedSupplierAbn,
        invoiceNo: sc.invoiceNo,
        totalAudCents: atoEval.totalAudCents,
        gstCents: atoEval.gstCents,
        tokenSymbol: "SOL",
        expectedBaseUnits: atoEval.expectedBaseUnits,
        issuedAtIso: atoEval.quotedAt,
      });

      const actualLamports = BigInt(
        Math.round(
          Number(atoEval.expectedBaseUnits) * sc.actualLamportsMultiplier
        )
      );
      const actualDestPubkey = sc.sendToWrongRecipient
        ? wrongRecipient.publicKey
        : merchant.publicKey;

      const transferIx = SystemProgram.transfer({
        fromPubkey: payer.publicKey,
        toPubkey: actualDestPubkey,
        lamports: Number(actualLamports),
      });
      transferIx.keys.push({
        pubkey: referencePubkey,
        isSigner: false,
        isWritable: false,
      });

      const memoIx = new TransactionInstruction({
        programId: MEMO_V2_PROGRAM_ID,
        keys: [{ pubkey: payer.publicKey, isSigner: true, isWritable: false }],
        data: Buffer.from(expectedMemo, "utf8"),
      });

      const tx = new Transaction().add(transferIx, memoIx);
      console.log(
        `\n[Broadcast] Sending ${sc.invoiceNo} (${sc.id}) -> dest=${actualDestPubkey.toBase58()}, lamports=${actualLamports.toString()}, ref=${referencePubkey.toBase58()}...`
      );
      const signature = await sendAndConfirmViaHttpRpc(connection, tx, [payer]);
      console.log(`[Confirmed] ${sc.invoiceNo} signature: ${signature}`);

      const { parsedTx, rawTx, confirmationStatus } =
        await fetchTransactionWithRetry(connection, signature);
      const rawInstructionAccounts = extractRawInstructionAccounts(rawTx);

      const report = verifySolanaPayment({
        expectation: {
          network: "devnet",
          recipient: merchant.publicKey.toBase58(),
          tokenSymbol: "SOL",
          expectedBaseUnits: atoEval.expectedBaseUnits,
          reference: referencePubkey.toBase58(),
          expectedMemo,
          issuedAt: atoEval.quotedAt,
          expiresAt: atoEval.expiresAt,
          requiredCommitment: "confirmed",
        },
        tx: parsedTx,
        signature,
        confirmationStatus,
        rawInstructionAccounts,
        requireRawInstructionAccounts: true,
      });

      console.log(
        `[Engine Check] Expected=${sc.expectedStatus} | Observed=${report.status} | Summary: ${report.summary}`
      );

      if (report.status !== sc.expectedStatus) {
        throw new Error(
          `E2E Verification mismatch on ${sc.invoiceNo}: expected ${sc.expectedStatus}, got ${report.status}`
        );
      }

      generatedFixtures.push({
        id: sc.id,
        badge: sc.badge,
        title: sc.title,
        subtitle: sc.subtitle,
        expectedStatus: sc.expectedStatus,
        network: "devnet",
        signature,
        explorerUrl: getExplorerTxUrl(signature, "devnet"),
        solscanUrl: getSolscanTxUrl(signature, "devnet"),
        invoiceNo: sc.invoiceNo,
        supplierName,
        supplierAbn: atoEval.formattedSupplierAbn,
        gstRegistered: true,
        buyerName,
        description: sc.description,
        totalAudCents: atoEval.totalAudCents,
        gstCents: atoEval.gstCents,
        subtotalExclGstCents: atoEval.subtotalExclGstCents,
        tokenSymbol: "SOL",
        audToTokenRate: atoEval.audToTokenRate,
        expectedBaseUnits: atoEval.expectedBaseUnits.toString(),
        actualBaseUnitsSent: actualLamports.toString(),
        recipient: merchant.publicKey.toBase58(),
        actualDestination: actualDestPubkey.toBase58(),
        reference: referencePubkey.toBase58(),
        expectedMemo,
        issuedAtIso: atoEval.quotedAt,
        expiresAtIso: atoEval.expiresAt,
      });
    }

    const fixturesFileContent = `import { VerificationStatus } from "./solana-verifier";
import { SolanaNetwork, TokenSymbol } from "./tokens";

export interface DevnetProofFixture {
  id: "verified_paid" | "underpaid" | "wrong_recipient";
  badge: string;
  title: string;
  subtitle: string;
  expectedStatus: VerificationStatus;
  network: SolanaNetwork;
  signature: string;
  explorerUrl: string;
  solscanUrl: string;
  invoiceNo: string;
  supplierName: string;
  supplierAbn: string;
  gstRegistered: boolean;
  buyerName: string;
  description: string;
  totalAudCents: number;
  gstCents: number;
  subtotalExclGstCents: number;
  tokenSymbol: TokenSymbol;
  audToTokenRate: string;
  expectedBaseUnits: string;
  actualBaseUnitsSent: string;
  recipient: string;
  actualDestination: string;
  reference: string;
  expectedMemo: string;
  issuedAtIso: string;
  expiresAtIso: string;
}

/**
 * Generated from LIVE Solana Devnet transactions by \`scripts/devnet_e2e_proof.mjs\`.
 * Contains ONLY public read-only blockchain identifiers — zero secret keys.
 */
export const DEVNET_PROOF_FIXTURES: readonly DevnetProofFixture[] = ${JSON.stringify(
      generatedFixtures,
      null,
      2
    )};

/**
 * Set of keyless ephemeral Devnet demonstration addresses.
 * Strictly blocked from ever being used as a Mainnet payment recipient (P0-01).
 */
export const DEMO_ONLY_DEVNET_RECIPIENTS: ReadonlySet<string> = new Set([
  "${merchant.publicKey.toBase58()}",
  "${wrongRecipient.publicKey.toBase58()}",
  ...DEVNET_PROOF_FIXTURES.flatMap((fx) => [
    fx.recipient,
    fx.actualDestination,
    fx.reference,
  ]),
]);
`;

    const targetPath = path.join(projectRoot, "src/lib/demo-fixtures.ts");
    await fs.writeFile(targetPath, fixturesFileContent, "utf8");
    console.log(
      `\n[PayABN E2E] All 3 real Solana Devnet transactions verified and written to src/lib/demo-fixtures.ts!`
    );
  } finally {
    await vite.close();
  }
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === __filename;

if (isDirectRun) {
  main().catch((err) => {
    console.error("\n[PayABN E2E FAILED]", redactLogMessage(err));
    process.exit(1);
  });
}
