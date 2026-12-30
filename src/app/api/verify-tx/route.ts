import { NextRequest, NextResponse } from "next/server";
import { Connection, PublicKey } from "@solana/web3.js";
import {
  PayloadTooLargeError,
  checkRateLimit,
  extractClientIp,
  readBodyWithByteLimit,
} from "@/lib/rate-limit";
import {
  isValidSolanaAddress,
  validateRecipientForNetwork,
} from "@/lib/solana-pay";
import {
  CommitmentLevel,
  PaymentVerificationExpectation,
  PaymentVerificationReport,
  extractRawInstructionAccounts,
  parseStrictIsoTimestampMs,
  verifySolanaPayment,
} from "@/lib/solana-verifier";
import {
  SolanaNetwork,
  TOKEN_REGISTRY,
  TokenSymbol,
} from "@/lib/tokens";

export const runtime = "nodejs";

const RPC_TIMEOUT_MS = 10_000;
const REFERENCE_SCAN_LIMIT = 20;
const U64_MAX = 18446744073709551615n;
const BASE58_SIG_REGEX = /^[1-9A-HJ-NP-Za-km-z]{64,96}$/;
const POSITIVE_U64_DIGITS_REGEX = /^[1-9]\d{0,19}$/;

/**
 * Resolves trusted server-side Solana RPC endpoints only (prevents SSRF via arbitrary user-supplied URLs).
 */
function getRpcEndpoints(network: SolanaNetwork): string[] {
  if (network === "mainnet") {
    return [
      process.env.SOLANA_MAINNET_RPC?.trim(),
      "https://api.mainnet-beta.solana.com",
    ].filter((u): u is string => Boolean(u && u.startsWith("https://")));
  }
  return [
    process.env.SOLANA_DEVNET_RPC?.trim(),
    "https://api.devnet.solana.com",
  ].filter((u): u is string => Boolean(u && u.startsWith("https://")));
}

function createTimedConnection(endpoint: string): Connection {
  const timedFetch: typeof fetch = async (input, init) => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), RPC_TIMEOUT_MS);
    try {
      return await fetch(input, {
        ...init,
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timer);
    }
  };

  return new Connection(endpoint, {
    commitment: "confirmed",
    fetch: timedFetch,
  });
}

async function withRpcFailover<T>(
  network: SolanaNetwork,
  operation: (conn: Connection) => Promise<T>
): Promise<T> {
  const endpoints = getRpcEndpoints(network);
  let lastError: unknown = null;

  for (const endpoint of endpoints) {
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const conn = createTimedConnection(endpoint);
        return await operation(conn);
      } catch (err) {
        lastError = err;
        if (attempt === 0) {
          await new Promise((r) => setTimeout(r, 350));
        }
      }
    }
  }

  throw lastError instanceof Error
    ? lastError
    : new Error("Upstream Solana RPC unavailable.");
}

async function inspectSingleSignature(
  conn: Connection,
  signature: string,
  expectation: PaymentVerificationExpectation
): Promise<PaymentVerificationReport> {
  // Always fetch tx data at 'confirmed' so Mainnet transactions that are confirmed-but-not-yet-finalized
  // are accurately classified as NOT_FINALIZED instead of falsely returning UNPAID.
  const [parsedTx, rawTx, statuses] = await Promise.all([
    conn.getParsedTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    }),
    conn.getTransaction(signature, {
      commitment: "confirmed",
      maxSupportedTransactionVersion: 0,
    }),
    conn.getSignatureStatuses([signature], {
      searchTransactionHistory: true,
    }),
  ]);

  const statusEntry = statuses?.value?.[0] ?? null;
  // P0-05.1: Never fabricate 'confirmed' if getSignatureStatuses returned null/undefined
  const confirmationStatus: CommitmentLevel | null =
    statusEntry?.confirmationStatus === "processed" ||
    statusEntry?.confirmationStatus === "confirmed" ||
    statusEntry?.confirmationStatus === "finalized"
      ? statusEntry.confirmationStatus
      : null;

  const rawInstructionAccounts = extractRawInstructionAccounts(rawTx);

  return verifySolanaPayment({
    expectation,
    tx: parsedTx,
    signature,
    confirmationStatus,
    rawInstructionAccounts,
    requireRawInstructionAccounts: true,
  });
}

const MAX_BODY_BYTES = 8192;

export async function POST(req: NextRequest) {
  const rl = checkRateLimit("verify-tx", extractClientIp(req), 30, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      { ok: false, error: "Too many verification requests. Please retry shortly." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
    );
  }

  let rawText: string;
  try {
    rawText = await readBodyWithByteLimit(req, MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof PayloadTooLargeError) {
      return NextResponse.json(
        { ok: false, error: "Request payload exceeds 8 KB limit." },
        { status: 413 }
      );
    }
    return NextResponse.json(
      { ok: false, error: "Unable to read request body." },
      { status: 400 }
    );
  }

  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(rawText);
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid JSON payload." },
      { status: 400 }
    );
  }

  // P0-05.4: Reject null, primitives, and arrays
  if (
    !parsedBody ||
    typeof parsedBody !== "object" ||
    Array.isArray(parsedBody)
  ) {
    return NextResponse.json(
      { ok: false, error: "Request body must be a non-null JSON object." },
      { status: 400 }
    );
  }

  const rawBody = parsedBody as Record<string, unknown>;

  const network = rawBody.network;
  if (network !== "devnet" && network !== "mainnet") {
    return NextResponse.json(
      { ok: false, error: "network must be 'devnet' or 'mainnet'." },
      { status: 400 }
    );
  }

  const tokenSymbol = rawBody.tokenSymbol;
  if (
    tokenSymbol !== "AUDD" &&
    tokenSymbol !== "USDG" &&
    tokenSymbol !== "USDC" &&
    tokenSymbol !== "SOL"
  ) {
    return NextResponse.json(
      { ok: false, error: "Unsupported tokenSymbol." },
      { status: 400 }
    );
  }

  if (!TOKEN_REGISTRY[network][tokenSymbol as TokenSymbol]) {
    return NextResponse.json(
      {
        ok: false,
        error: `Token ${tokenSymbol} is not available on ${network}.`,
      },
      { status: 400 }
    );
  }

  if (typeof rawBody.recipient !== "string") {
    return NextResponse.json(
      { ok: false, error: "recipient must be a string Solana address." },
      { status: 400 }
    );
  }

  const recipientValidation = validateRecipientForNetwork(
    rawBody.recipient,
    network
  );
  if (!recipientValidation.valid) {
    return NextResponse.json(
      {
        ok: false,
        error: recipientValidation.reason ?? "Invalid recipient Solana address.",
      },
      { status: 400 }
    );
  }

  if (
    typeof rawBody.reference !== "string" ||
    !isValidSolanaAddress(rawBody.reference)
  ) {
    return NextResponse.json(
      { ok: false, error: "Invalid invoice reference public key." },
      { status: 400 }
    );
  }

  if (rawBody.reference.trim() === recipientValidation.normalized) {
    return NextResponse.json(
      {
        ok: false,
        error: "Invoice reference key cannot equal recipient address.",
      },
      { status: 400 }
    );
  }

  // P0-05.4: Strict positive integer within u64 bounds (1 .. 18446744073709551615)
  const rawUnits = rawBody.expectedBaseUnits;
  if (typeof rawUnits !== "string" && typeof rawUnits !== "number") {
    return NextResponse.json(
      {
        ok: false,
        error: "expectedBaseUnits must be a positive integer string within u64 bounds.",
      },
      { status: 400 }
    );
  }
  if (
    typeof rawUnits === "number" &&
    (!Number.isSafeInteger(rawUnits) || rawUnits <= 0)
  ) {
    return NextResponse.json(
      {
        ok: false,
        error: "Numeric expectedBaseUnits must be a safe positive integer.",
      },
      { status: 400 }
    );
  }

  const unitsStr = String(rawUnits).trim();
  if (!POSITIVE_U64_DIGITS_REGEX.test(unitsStr)) {
    return NextResponse.json(
      {
        ok: false,
        error: "expectedBaseUnits must be a positive integer within u64 bounds.",
      },
      { status: 400 }
    );
  }

  const parsedUnits = BigInt(unitsStr);
  if (parsedUnits <= 0n || parsedUnits > U64_MAX) {
    return NextResponse.json(
      {
        ok: false,
        error: "expectedBaseUnits exceeds Solana u64 maximum (18446744073709551615).",
      },
      { status: 400 }
    );
  }

  // P0-05.1: Mainnet enforces 'finalized' (cannot be downgraded to 'confirmed'); Devnet defaults to 'confirmed'
  let requiredCommitment: "confirmed" | "finalized" =
    network === "mainnet" ? "finalized" : "confirmed";
  if (rawBody.requiredCommitment !== undefined) {
    if (
      rawBody.requiredCommitment !== "confirmed" &&
      rawBody.requiredCommitment !== "finalized"
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: "requiredCommitment must be 'confirmed' or 'finalized'.",
        },
        { status: 400 }
      );
    }
    if (network === "mainnet" && rawBody.requiredCommitment !== "finalized") {
      return NextResponse.json(
        {
          ok: false,
          error:
            "Mainnet verification requires 'finalized' commitment and cannot be downgraded to 'confirmed'.",
        },
        { status: 400 }
      );
    }
    requiredCommitment = rawBody.requiredCommitment;
  }

  // P0-05.2: Strict ISO-8601 validation for expiresAt and issuedAt
  let validatedExpiresAt: string | undefined;
  if (rawBody.expiresAt !== undefined && rawBody.expiresAt !== null && rawBody.expiresAt !== "") {
    if (
      typeof rawBody.expiresAt !== "string" ||
      parseStrictIsoTimestampMs(rawBody.expiresAt) === null
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: "expiresAt must be a valid ISO-8601 UTC/offset timestamp.",
        },
        { status: 400 }
      );
    }
    validatedExpiresAt = rawBody.expiresAt.trim();
  }

  let validatedIssuedAt: string | undefined;
  if (rawBody.issuedAt !== undefined && rawBody.issuedAt !== null && rawBody.issuedAt !== "") {
    if (
      typeof rawBody.issuedAt !== "string" ||
      parseStrictIsoTimestampMs(rawBody.issuedAt) === null
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: "issuedAt must be a valid ISO-8601 UTC/offset timestamp.",
        },
        { status: 400 }
      );
    }
    validatedIssuedAt = rawBody.issuedAt.trim();
  }

  let validatedMemo: string | undefined;
  if (rawBody.expectedMemo !== undefined && rawBody.expectedMemo !== null && rawBody.expectedMemo !== "") {
    if (
      typeof rawBody.expectedMemo !== "string" ||
      rawBody.expectedMemo.trim().length > 160
    ) {
      return NextResponse.json(
        {
          ok: false,
          error: "expectedMemo must be a string up to 160 characters.",
        },
        { status: 400 }
      );
    }
    validatedMemo = rawBody.expectedMemo.trim();
  }

  const signature =
    typeof rawBody.signature === "string" && rawBody.signature.trim().length > 0
      ? rawBody.signature.trim()
      : null;

  if (
    rawBody.signature !== undefined &&
    rawBody.signature !== null &&
    rawBody.signature !== "" &&
    typeof rawBody.signature !== "string"
  ) {
    return NextResponse.json(
      { ok: false, error: "signature must be a Base58 string." },
      { status: 400 }
    );
  }

  if (signature && !BASE58_SIG_REGEX.test(signature)) {
    return NextResponse.json(
      { ok: false, error: "Invalid Base58 Solana transaction signature." },
      { status: 400 }
    );
  }

  const expectation: PaymentVerificationExpectation = {
    network,
    recipient: recipientValidation.normalized,
    tokenSymbol: tokenSymbol as TokenSymbol,
    expectedBaseUnits: parsedUnits,
    reference: rawBody.reference.trim(),
    expectedMemo: validatedMemo,
    issuedAt: validatedIssuedAt,
    expiresAt: validatedExpiresAt,
    requiredCommitment,
  };

  try {
    const outcome = await withRpcFailover(network, async (conn) => {
      // Mode 1: Direct signature verification
      if (signature) {
        const report = await inspectSingleSignature(
          conn,
          signature,
          expectation
        );
        return {
          report,
          scannedCount: 1,
          scanIncomplete: false,
          scanNotice: undefined as string | undefined,
        };
      }

      // Mode 2: Automatic lookup by ephemeral reference public key (up to 20 newest candidates, P0-05.5)
      const sigInfos = await conn.getSignaturesForAddress(
        new PublicKey(expectation.reference),
        { limit: REFERENCE_SCAN_LIMIT },
        "confirmed"
      );

      if (!sigInfos || sigInfos.length === 0) {
        return {
          report: verifySolanaPayment({
            expectation,
            tx: null,
            requireRawInstructionAccounts: true,
          }),
          scannedCount: 0,
          scanIncomplete: false,
          scanNotice: undefined as string | undefined,
        };
      }

      let latestReport: PaymentVerificationReport | null = null;
      for (const info of sigInfos) {
        const candidateReport = await inspectSingleSignature(
          conn,
          info.signature,
          expectation
        );
        if (candidateReport.status === "VERIFIED_PAID") {
          return {
            report: candidateReport,
            scannedCount: sigInfos.length,
            scanIncomplete: false,
            scanNotice: undefined as string | undefined,
          };
        }
        if (!latestReport) {
          latestReport = candidateReport;
        }
      }

      const scanIncomplete = sigInfos.length >= REFERENCE_SCAN_LIMIT;
      return {
        report:
          latestReport ??
          verifySolanaPayment({
            expectation,
            tx: null,
            requireRawInstructionAccounts: true,
          }),
        scannedCount: sigInfos.length,
        scanIncomplete,
        scanNotice: scanIncomplete
          ? `Scanned the latest ${REFERENCE_SCAN_LIMIT} transactions referencing this key without finding a verified payment. Paste a specific transaction signature to audit older history.`
          : undefined,
      };
    });

    return NextResponse.json({
      ok: true,
      mode: signature ? "signature" : "reference_discovery",
      scannedCount: outcome.scannedCount,
      scanIncomplete: outcome.scanIncomplete,
      scanNotice: outcome.scanNotice,
      report: outcome.report,
    });
  } catch {
    // P0-05.4: Redact all upstream error details so private RPC URLs or query API keys never leak to clients
    return NextResponse.json(
      {
        ok: false,
        error:
          "Upstream Solana RPC request failed or timed out. Verify network connectivity or retry with a specific transaction signature.",
      },
      { status: 502 }
    );
  }
}
