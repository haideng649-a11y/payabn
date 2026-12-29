import {
  ParsedInstruction,
  ParsedTransactionWithMeta,
  PartiallyDecodedInstruction,
  PublicKey,
  VersionedTransactionResponse,
} from "@solana/web3.js";
import { getAssociatedTokenAddressSync } from "@solana/spl-token";
import bs58 from "bs58";
import { verifyMemoMatch } from "./memo";
import {
  MEMO_V1_PROGRAM_ID,
  MEMO_V2_PROGRAM_ID,
  SPL_TOKEN_PROGRAM_ID,
  SYSTEM_PROGRAM_ID,
  TOKEN_2022_PROGRAM_ID,
  SolanaNetwork,
  TokenStandard,
  TokenSymbol,
  formatBaseUnits,
  getTokenConfig,
} from "./tokens";

export type VerificationStatus =
  | "VERIFIED_PAID"
  | "FAILED_TX"
  | "NOT_FINALIZED"
  | "INSUFFICIENT_EVIDENCE"
  | "REFERENCE_UNBOUND"
  | "WRONG_RECIPIENT"
  | "WRONG_MINT"
  | "UNDERPAID"
  | "OVERPAID"
  | "MEMO_MISMATCH"
  | "EXPIRED"
  | "UNPAID";

export type CommitmentLevel = "processed" | "confirmed" | "finalized";

export interface DiagnosticCheck {
  id:
    | "tx_presence"
    | "tx_execution"
    | "finality"
    | "asset_mint"
    | "recipient_binding"
    | "reference_binding"
    | "exact_amount"
    | "memo_commitment"
    | "quote_expiry";
  label: string;
  passed: boolean;
  severity: "pass" | "warn" | "fail" | "info";
  expected?: string;
  actual?: string;
  detail: string;
}

export interface PaymentVerificationExpectation {
  network: SolanaNetwork;
  recipient: string;
  tokenSymbol: TokenSymbol;
  expectedBaseUnits: bigint;
  reference: string;
  expectedMemo?: string;
  issuedAt?: string;
  expiresAt?: string;
  requiredCommitment?: "confirmed" | "finalized";
}

export interface PaymentVerificationInput {
  expectation: PaymentVerificationExpectation;
  tx: ParsedTransactionWithMeta | null;
  signature?: string;
  confirmationStatus?: CommitmentLevel | null;
  /**
   * Per-instruction account public key lists extracted from raw `VersionedTransactionResponse`.
   * Required for strict fail-closed instruction-level reference binding on SystemProgram transfers
   * (where Solana's `jsonParsed` serializer omits trailing read-only reference keys).
   */
  rawInstructionAccounts?: string[][];
  /**
   * When true (used in live RPC routes), requires `rawInstructionAccounts` to be present for all standards.
   */
  requireRawInstructionAccounts?: boolean;
}

export interface PaymentVerificationReport {
  status: VerificationStatus;
  verified: boolean;
  signature: string | null;
  network: SolanaNetwork;
  tokenSymbol: TokenSymbol;
  tokenStandard: TokenStandard;
  expectedMint: string;
  observedMint: string | null;
  expectedRecipient: string;
  expectedDestinationAccount: string;
  observedRecipient: string | null;
  reference: string;
  referenceBoundToTransfer: boolean;
  expectedBaseUnits: string;
  actualBaseUnits: string;
  deltaBaseUnits: string;
  expectedFormatted: string;
  actualFormatted: string;
  deltaFormatted: string;
  expectedMemo: string | null;
  observedMemos: string[];
  memoMatched: boolean;
  confirmationStatus: CommitmentLevel | null;
  requiredCommitment: "confirmed" | "finalized";
  blockTimeIso: string | null;
  issuedAt: string | null;
  expiresAt: string | null;
  expired: boolean;
  summary: string;
  checks: DiagnosticCheck[];
}

interface ExtractedTransfer {
  instructionIndex: number;
  standard: TokenStandard;
  programId: string;
  mint: string;
  sourceAccount: string;
  destinationAccount: string;
  postBalanceOwner: string | null;
  preBalanceOwner: string | null;
  recipientStrictlyMatched: boolean;
  instructionAmount: bigint;
  isSelfTransfer: boolean;
  hasBalanceProof: boolean;
  unsafeNumericEvidence: boolean;
  accountNetBalanceDelta: bigint; // postBalance - preBalance for destinationAccount across the entire tx
  hasReferenceBound: boolean;
  referenceCollision: boolean;
  missingRawAccountMetadata: boolean;
}

const STRICT_ISO_DATETIME_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInCalendarMonth(year: number, month: number): number {
  const table = [
    31,
    isLeapYear(year) ? 29 : 28,
    31,
    30,
    31,
    30,
    31,
    31,
    30,
    31,
    30,
    31,
  ];
  return table[month - 1] ?? 0;
}

/**
 * Strictly validates an ISO-8601 datetime string (including calendar month/day bounds)
 * and returns epoch milliseconds, or `null` if malformed.
 */
export function parseStrictIsoTimestampMs(value: string): number | null {
  const trimmed = value.trim();
  const m = STRICT_ISO_DATETIME_REGEX.exec(trimmed);
  if (!m) {
    return null;
  }
  const year = Number(m[1]);
  const month = Number(m[2]);
  const day = Number(m[3]);
  const hour = Number(m[4]);
  const minute = Number(m[5]);
  const second = Number(m[6]);

  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInCalendarMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 60) return null;

  const ms = Date.parse(trimmed);
  return Number.isFinite(ms) ? ms : null;
}

function toPubkeyStr(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (
    value &&
    typeof value === "object" &&
    "toBase58" in value &&
    typeof (value as { toBase58: () => string }).toBase58 === "function"
  ) {
    return (value as { toBase58: () => string }).toBase58();
  }
  if (value && typeof value === "object" && "pubkey" in value) {
    return toPubkeyStr((value as { pubkey: unknown }).pubkey);
  }
  return "";
}

function commitmentRank(level: CommitmentLevel | null | undefined): number {
  switch (level) {
    case "processed":
      return 1;
    case "confirmed":
      return 2;
    case "finalized":
      return 3;
    default:
      return 0;
  }
}

function isParsedInstruction(
  ix: ParsedInstruction | PartiallyDecodedInstruction
): ix is ParsedInstruction {
  return "parsed" in ix;
}

/**
 * Extracts per-instruction account key arrays from a raw `VersionedTransactionResponse`.
 * Fail-closed (P0-04): returns `undefined` if ANY account key index cannot be resolved
 * (e.g. missing v0 Address Lookup Table metadata), preventing index-shift false positives.
 */
export function extractRawInstructionAccounts(
  rawTx: VersionedTransactionResponse | null | undefined
): string[][] | undefined {
  if (!rawTx) {
    return undefined;
  }
  try {
    const accountKeys = rawTx.transaction.message.getAccountKeys({
      accountKeysFromLookups: rawTx.meta?.loadedAddresses,
    });
    const result: string[][] = [];
    for (const cix of rawTx.transaction.message.compiledInstructions) {
      const keysForIx: string[] = [];
      for (const idx of cix.accountKeyIndexes) {
        const resolved = accountKeys.get(idx)?.toBase58();
        if (!resolved) {
          return undefined;
        }
        keysForIx.push(resolved);
      }
      result.push(keysForIx);
    }
    return result;
  } catch {
    return undefined;
  }
}

function computeExpectedDestination(
  recipient: string,
  mint: string,
  programId: string,
  standard: TokenStandard
): string {
  if (standard === "native" || mint === "native") {
    return recipient;
  }
  try {
    return getAssociatedTokenAddressSync(
      new PublicKey(mint),
      new PublicKey(recipient),
      true,
      new PublicKey(programId)
    ).toBase58();
  } catch {
    return "";
  }
}

function parseNonNegativeBigIntString(raw: unknown): bigint | null {
  if (typeof raw !== "string" || !/^\d+$/.test(raw)) {
    return null;
  }
  try {
    return BigInt(raw);
  } catch {
    return null;
  }
}

/**
 * Evaluates whether `expectedReference` is bound as an EXTRA read-only trailing account on the transfer
 * instruction (P0-04):
 * - Never falls back to transaction-wide `messageAccountKeys` (fail-closed);
 * - Rejects collisions where `expectedReference` equals any mandatory business role (`source`, `destination`, `mint`, `authority`).
 */
function evaluateExtraReferenceBinding(opts: {
  ix: ParsedInstruction;
  rawAccountsAtIndex: string[] | undefined;
  mandatoryAccountCount: number;
  businessRoleAccounts: ReadonlySet<string>;
  expectedReference: string;
  requireRawInstructionAccounts: boolean;
  allowParsedSignersFallback: boolean;
}): {
  bound: boolean;
  collision: boolean;
  missingMetadata: boolean;
} {
  const {
    ix,
    rawAccountsAtIndex,
    mandatoryAccountCount,
    businessRoleAccounts,
    expectedReference,
    requireRawInstructionAccounts,
    allowParsedSignersFallback,
  } = opts;

  if (businessRoleAccounts.has(expectedReference)) {
    return { bound: false, collision: true, missingMetadata: false };
  }

  // 1. Authoritative raw compiled instruction account list (required by default — fail-closed)
  if (Array.isArray(rawAccountsAtIndex)) {
    const trailingExtraAccounts = rawAccountsAtIndex.slice(
      mandatoryAccountCount
    );
    return {
      bound: trailingExtraAccounts.includes(expectedReference),
      collision: false,
      missingMetadata: false,
    };
  }

  if (requireRawInstructionAccounts) {
    return { bound: false, collision: false, missingMetadata: true };
  }

  // Only reachable when a caller explicitly opts out via `requireRawInstructionAccounts: false`
  const directAccounts = (ix as unknown as { accounts?: unknown[] }).accounts;
  if (Array.isArray(directAccounts)) {
    const normalized = directAccounts.map(toPubkeyStr);
    if (normalized.some((k) => !k)) {
      return { bound: false, collision: false, missingMetadata: true };
    }
    const trailingExtraAccounts = normalized.slice(mandatoryAccountCount);
    return {
      bound: trailingExtraAccounts.includes(expectedReference),
      collision: false,
      missingMetadata: false,
    };
  }

  // Fail-closed: never consult global message.accountKeys or parsed.info.signers fallback
  return { bound: false, collision: false, missingMetadata: true };
}

const ASSOCIATED_TOKEN_PROGRAM_ID =
  "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL";

/**
 * Verifies whether a top-level instruction explicitly created `destinationAccount` in the same transaction
 * AND the destination account had zero lamports prior to the transaction (`preBalances[destIdx] === 0 && postBalances[destIdx] > 0`).
 * Both conditions are required because `createIdempotent` succeeds even on pre-existing ATAs.
 */
function hasDestinationCreationProof(
  tx: ParsedTransactionWithMeta,
  destinationAccount: string,
  destIdx: number | undefined
): boolean {
  if (
    destIdx === undefined ||
    !Array.isArray(tx.meta?.preBalances) ||
    !Array.isArray(tx.meta?.postBalances)
  ) {
    return false;
  }
  const preLamports = tx.meta!.preBalances[destIdx];
  const postLamports = tx.meta!.postBalances[destIdx];
  if (
    !Number.isSafeInteger(preLamports) ||
    !Number.isSafeInteger(postLamports) ||
    preLamports !== 0 ||
    postLamports <= 0
  ) {
    return false;
  }

  for (const ix of tx.transaction.message.instructions) {
    if (!isParsedInstruction(ix) || !ix.parsed || typeof ix.parsed !== "object") {
      continue;
    }
    const programId = toPubkeyStr(ix.programId);
    const parsedObj = ix.parsed as {
      type?: string;
      info?: Record<string, unknown>;
    };
    const ixType = parsedObj.type ?? "";
    const info = parsedObj.info ?? {};

    if (
      (programId === ASSOCIATED_TOKEN_PROGRAM_ID ||
        ix.program === "spl-associated-token-account") &&
      (ixType === "create" || ixType === "createIdempotent") &&
      toPubkeyStr(info.account) === destinationAccount
    ) {
      return true;
    }

    if (
      (programId === SYSTEM_PROGRAM_ID || ix.program === "system") &&
      (ixType === "createAccount" || ixType === "createAccountWithSeed") &&
      toPubkeyStr(info.newAccount) === destinationAccount
    ) {
      return true;
    }
  }
  return false;
}

function hasCpiInnerTransfer(tx: ParsedTransactionWithMeta): boolean {
  for (const inner of tx.meta?.innerInstructions ?? []) {
    for (const ix of inner.instructions) {
      const programId = toPubkeyStr(ix.programId);
      if (
        (programId === SYSTEM_PROGRAM_ID ||
          programId === SPL_TOKEN_PROGRAM_ID ||
          programId === TOKEN_2022_PROGRAM_ID) &&
        isParsedInstruction(ix) &&
        ix.parsed &&
        typeof ix.parsed === "object"
      ) {
        const t = (ix.parsed as { type?: string }).type;
        if (
          t === "transfer" ||
          t === "transferWithSeed" ||
          t === "transferChecked" ||
          t === "transferCheckedWithFee"
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

function extractTopLevelMemos(tx: ParsedTransactionWithMeta): string[] {
  const memos: string[] = [];
  for (const ix of tx.transaction.message.instructions) {
    const programId = toPubkeyStr(ix.programId);
    const isMemoProgram =
      programId === MEMO_V1_PROGRAM_ID ||
      programId === MEMO_V2_PROGRAM_ID ||
      (isParsedInstruction(ix) && ix.program === "spl-memo");

    if (!isMemoProgram) {
      continue;
    }

    if (isParsedInstruction(ix)) {
      if (typeof ix.parsed === "string") {
        memos.push(ix.parsed);
      } else if (
        ix.parsed &&
        typeof ix.parsed === "object" &&
        "memo" in (ix.parsed as Record<string, unknown>) &&
        typeof (ix.parsed as { memo?: unknown }).memo === "string"
      ) {
        memos.push((ix.parsed as { memo: string }).memo);
      }
    } else if (typeof ix.data === "string" && ix.data.length > 0) {
      try {
        const bytes = bs58.decode(ix.data);
        memos.push(new TextDecoder().decode(bytes));
      } catch {
        // Ignore malformed base58 memo data
      }
    }
  }
  return memos;
}

/**
 * Hardened 12-state instruction & account-level balance-delta payment verification engine.
 * - Supports Native SOL, Classic SPL Token (`Tokenkeg...`), and Token-2022 (`TokenzQd...`, including `transferCheckedWithFee`);
 * - Enforces top-level transfer instruction binding only (prevents CPI reference-inheritance spoofing, P0-03);
 * - Fail-closed when raw instruction accounts or pre/post balance proofs are missing (P0-02, P0-04);
 * - Counts net balance delta ONCE per unique `(programId, mint, destinationAccount)` (P0-02).
 */
export function verifySolanaPayment(
  input: PaymentVerificationInput
): PaymentVerificationReport {
  const { expectation, tx, rawInstructionAccounts } = input;
  // P0-04: Default strict fail-closed — require authoritative raw compiled instruction accounts
  const requireRaw = input.requireRawInstructionAccounts ?? true;
  // P0-05.1: Mainnet defaults to 'finalized', Devnet defaults to 'confirmed'
  const requiredCommitment: "confirmed" | "finalized" =
    expectation.requiredCommitment ??
    (expectation.network === "mainnet" ? "finalized" : "confirmed");

  const tokenConfig = getTokenConfig(
    expectation.network,
    expectation.tokenSymbol
  );
  const expectedRecipient = expectation.recipient.trim();
  const expectedReference = expectation.reference.trim();
  const expectedDestinationAccount = computeExpectedDestination(
    expectedRecipient,
    tokenConfig.mint,
    tokenConfig.programId,
    tokenConfig.standard
  );
  const expectedFormatted = `${formatBaseUnits(
    expectation.expectedBaseUnits,
    tokenConfig.decimals
  )} ${tokenConfig.symbol}`;

  const signature =
    input.signature ?? tx?.transaction.signatures?.[0] ?? null;

  const checks: DiagnosticCheck[] = [];

  // 1. UNPAID check (no transaction found)
  if (!tx) {
    checks.push({
      id: "tx_presence",
      label: "On-Chain Transaction Discovery",
      passed: false,
      severity: "fail",
      expected: `Transaction referencing ${expectedReference.slice(0, 8)}...`,
      actual: "None found",
      detail:
        "No Solana transaction referencing this invoice has been observed on-chain yet.",
    });

    return {
      status: "UNPAID",
      verified: false,
      signature: null,
      network: expectation.network,
      tokenSymbol: tokenConfig.symbol,
      tokenStandard: tokenConfig.standard,
      expectedMint: tokenConfig.mint,
      observedMint: null,
      expectedRecipient,
      expectedDestinationAccount,
      observedRecipient: null,
      reference: expectedReference,
      referenceBoundToTransfer: false,
      expectedBaseUnits: expectation.expectedBaseUnits.toString(),
      actualBaseUnits: "0",
      deltaBaseUnits: (-expectation.expectedBaseUnits).toString(),
      expectedFormatted,
      actualFormatted: `0 ${tokenConfig.symbol}`,
      deltaFormatted: `-${expectedFormatted}`,
      expectedMemo: expectation.expectedMemo ?? null,
      observedMemos: [],
      memoMatched: !expectation.expectedMemo,
      confirmationStatus: null,
      requiredCommitment,
      blockTimeIso: null,
      issuedAt: expectation.issuedAt ?? null,
      expiresAt: expectation.expiresAt ?? null,
      expired: false,
      summary: "Awaiting payment: no matching transaction found on-chain.",
      checks,
    };
  }

  checks.push({
    id: "tx_presence",
    label: "On-Chain Transaction Discovery",
    passed: true,
    severity: "pass",
    expected: "Transaction located",
    actual: signature ? `${signature.slice(0, 12)}...` : "Located",
    detail: "Fetched parsed transaction and account balance metadata.",
  });

  // 2. Execution success check (`meta.err === null`)
  const executionFailed = tx.meta === null || tx.meta.err !== null;
  checks.push({
    id: "tx_execution",
    label: "VM Execution Status",
    passed: !executionFailed,
    severity: executionFailed ? "fail" : "pass",
    expected: "meta.err === null",
    actual: executionFailed
      ? JSON.stringify(tx.meta?.err ?? "missing meta")
      : "Success (err: null)",
    detail: executionFailed
      ? "Transaction reverted or failed during Solana runtime execution."
      : "Solana runtime executed all instructions without error.",
  });

  // 3. Finality / Commitment check (P0-05.1: NEVER fabricate 'confirmed' when confirmationStatus is null/undefined)
  const actualCommitment: CommitmentLevel | null =
    input.confirmationStatus ?? null;
  const finalityPassed =
    actualCommitment !== null &&
    commitmentRank(actualCommitment) >= commitmentRank(requiredCommitment);

  checks.push({
    id: "finality",
    label: "Consensus Commitment Level",
    passed: finalityPassed,
    severity: finalityPassed ? "pass" : "warn",
    expected: `>= ${requiredCommitment}`,
    actual: actualCommitment ?? "unknown (missing signature status)",
    detail: finalityPassed
      ? `Transaction reached '${actualCommitment}' commitment (required: '${requiredCommitment}').`
      : actualCommitment === null
        ? `RPC signature confirmation status is unavailable; refusing to assume '${requiredCommitment}' finality (fail-closed).`
        : `Transaction is only '${actualCommitment}', below required '${requiredCommitment}' commitment.`,
  });

  // Map message account keys to indices for balance lookups ONLY (never for reference fallback!)
  const messageAccountKeys = tx.transaction.message.accountKeys
    .map(toPubkeyStr)
    .filter(Boolean);
  const accountIndexByPubkey = new Map<string, number>();
  messageAccountKeys.forEach((key, idx) => {
    accountIndexByPubkey.set(key, idx);
  });

  // P0-03: Inspect TOP-LEVEL transfer instructions ONLY
  const transfers: ExtractedTransfer[] = [];

  tx.transaction.message.instructions.forEach((ix, topIndex) => {
    const programId = toPubkeyStr(ix.programId);
    if (
      !isParsedInstruction(ix) ||
      !ix.parsed ||
      typeof ix.parsed !== "object"
    ) {
      return;
    }

    const parsedObj = ix.parsed as {
      type?: string;
      info?: Record<string, unknown>;
    };
    const ixType = parsedObj.type ?? "";
    const info = parsedObj.info ?? {};

    // A. Native SOL SystemProgram transfer
    if (
      (programId === SYSTEM_PROGRAM_ID || ix.program === "system") &&
      (ixType === "transfer" || ixType === "transferWithSeed")
    ) {
      const source = toPubkeyStr(info.source);
      const destination = toPubkeyStr(info.destination);
      const baseAccount = toPubkeyStr(info.base);
      const lamportsRaw = info.lamports;

      let unsafeNumericEvidence = false;
      let instructionAmount = 0n;

      if (typeof lamportsRaw === "number") {
        if (!Number.isSafeInteger(lamportsRaw) || lamportsRaw < 0) {
          unsafeNumericEvidence = true;
        } else {
          instructionAmount = BigInt(lamportsRaw);
        }
      } else if (typeof lamportsRaw === "string" && /^\d+$/.test(lamportsRaw)) {
        instructionAmount = BigInt(lamportsRaw);
      } else if (typeof lamportsRaw === "bigint" && lamportsRaw >= 0n) {
        instructionAmount = lamportsRaw;
      } else {
        unsafeNumericEvidence = true;
      }

      const destIdx = accountIndexByPubkey.get(destination);
      const preBals = tx.meta?.preBalances;
      const postBals = tx.meta?.postBalances;

      let hasBalanceProof = false;
      let accountNetBalanceDelta = 0n;

      if (
        destIdx !== undefined &&
        Array.isArray(preBals) &&
        Array.isArray(postBals) &&
        preBals[destIdx] !== undefined &&
        postBals[destIdx] !== undefined
      ) {
        const preVal = preBals[destIdx];
        const postVal = postBals[destIdx];
        if (
          Number.isSafeInteger(preVal) &&
          Number.isSafeInteger(postVal) &&
          preVal >= 0 &&
          postVal >= 0
        ) {
          hasBalanceProof = true;
          accountNetBalanceDelta = BigInt(postVal) - BigInt(preVal);
        } else {
          unsafeNumericEvidence = true;
        }
      }

      const businessRoles = new Set(
        [source, destination, baseAccount, expectedRecipient].filter(Boolean)
      );
      const mandatoryCount = ixType === "transferWithSeed" ? 3 : 2;
      const refEval = evaluateExtraReferenceBinding({
        ix,
        rawAccountsAtIndex: rawInstructionAccounts?.[topIndex],
        mandatoryAccountCount: mandatoryCount,
        businessRoleAccounts: businessRoles,
        expectedReference,
        requireRawInstructionAccounts: requireRaw,
        allowParsedSignersFallback: false,
      });

      transfers.push({
        instructionIndex: topIndex,
        standard: "native",
        programId: SYSTEM_PROGRAM_ID,
        mint: "native",
        sourceAccount: source,
        destinationAccount: destination,
        postBalanceOwner: destination,
        preBalanceOwner: destination,
        recipientStrictlyMatched: destination === expectedRecipient,
        instructionAmount,
        isSelfTransfer: source === destination,
        hasBalanceProof,
        unsafeNumericEvidence,
        accountNetBalanceDelta,
        hasReferenceBound: refEval.bound,
        referenceCollision: refEval.collision,
        missingRawAccountMetadata: refEval.missingMetadata,
      });
      return;
    }

    // B. Classic SPL Token & Token-2022 transfer / transferChecked / transferCheckedWithFee
    const isClassicSpl =
      programId === SPL_TOKEN_PROGRAM_ID || ix.program === "spl-token";
    const isToken2022 =
      programId === TOKEN_2022_PROGRAM_ID || ix.program === "spl-token-2022";

    if (
      (isClassicSpl || isToken2022) &&
      (ixType === "transfer" ||
        ixType === "transferChecked" ||
        ixType === "transferCheckedWithFee")
    ) {
      const standard: TokenStandard =
        programId === TOKEN_2022_PROGRAM_ID || ix.program === "spl-token-2022"
          ? "spl-token-2022"
          : "spl-token";
      const normalizedProgramId =
        standard === "spl-token-2022"
          ? TOKEN_2022_PROGRAM_ID
          : SPL_TOKEN_PROGRAM_ID;

      const sourceAccount = toPubkeyStr(info.source);
      const destinationAccount = toPubkeyStr(info.destination);
      const authorityAccount = toPubkeyStr(info.authority);
      const multisigAuthorityAccount = toPubkeyStr(info.multisigAuthority);
      const tokenAmountObj = info.tokenAmount as
        | { amount?: string }
        | undefined;

      let unsafeNumericEvidence = false;
      let instructionAmount = 0n;

      if (typeof info.amount === "string") {
        const parsed = parseNonNegativeBigIntString(info.amount);
        if (parsed === null) unsafeNumericEvidence = true;
        else instructionAmount = parsed;
      } else if (typeof info.amount === "number") {
        if (!Number.isSafeInteger(info.amount) || info.amount < 0) {
          unsafeNumericEvidence = true;
        } else {
          instructionAmount = BigInt(info.amount);
        }
      } else if (tokenAmountObj?.amount !== undefined) {
        const parsed = parseNonNegativeBigIntString(tokenAmountObj.amount);
        if (parsed === null) unsafeNumericEvidence = true;
        else instructionAmount = parsed;
      } else {
        unsafeNumericEvidence = true;
      }

      const destIdx = accountIndexByPubkey.get(destinationAccount);
      const srcIdx = accountIndexByPubkey.get(sourceAccount);

      const hasTokenBalanceArrays =
        Array.isArray(tx.meta?.preTokenBalances) &&
        Array.isArray(tx.meta?.postTokenBalances);

      const postDestBal = hasTokenBalanceArrays
        ? tx.meta!.postTokenBalances!.find((b) => b.accountIndex === destIdx)
        : undefined;
      const preDestBal = hasTokenBalanceArrays
        ? tx.meta!.preTokenBalances!.find((b) => b.accountIndex === destIdx)
        : undefined;
      const postSrcBal = hasTokenBalanceArrays
        ? tx.meta!.postTokenBalances!.find((b) => b.accountIndex === srcIdx)
        : undefined;
      const preSrcBal = hasTokenBalanceArrays
        ? tx.meta!.preTokenBalances!.find((b) => b.accountIndex === srcIdx)
        : undefined;

      const resolvedMint =
        (typeof info.mint === "string" && info.mint) ||
        postDestBal?.mint ||
        preDestBal?.mint ||
        postSrcBal?.mint ||
        preSrcBal?.mint ||
        "unknown-spl-mint";

      const postOwner = postDestBal?.owner ?? null;
      const preOwner = preDestBal?.owner ?? null;

      // P0-02.5: Strict canonical ATA AND postTokenBalances.owner match (zero loose OR!)
      const canonicalAtaForMint = computeExpectedDestination(
        expectedRecipient,
        resolvedMint,
        normalizedProgramId,
        standard
      );
      const ataMatches =
        Boolean(canonicalAtaForMint) &&
        destinationAccount === canonicalAtaForMint;
      const ownerConflict =
        (postOwner !== null && postOwner !== expectedRecipient) ||
        (preOwner !== null && preOwner !== expectedRecipient);

      // If balance metadata is present, owner MUST explicitly equal expectedRecipient AND ATA must match;
      // if balance metadata is missing, `hasBalanceProof` will fail-closed to INSUFFICIENT_EVIDENCE while
      // non-canonical ATA still fails WRONG_RECIPIENT first.
      const recipientStrictlyMatched =
        ataMatches && !ownerConflict && (postOwner === null || postOwner === expectedRecipient);

      let hasBalanceProof = false;
      let accountNetBalanceDelta = 0n;

      if (hasTokenBalanceArrays && postDestBal) {
        const postParsed = parseNonNegativeBigIntString(
          postDestBal.uiTokenAmount?.amount
        );
        // P0-02: Missing preTokenBalances is only treated as 0n when this transaction proves
        // the destination ATA was newly created in this tx (creation instruction + preBalances === 0 -> postBalances > 0).
        const preParsed = preDestBal
          ? parseNonNegativeBigIntString(preDestBal.uiTokenAmount?.amount)
          : hasDestinationCreationProof(tx, destinationAccount, destIdx)
            ? 0n
            : null;

        if (
          postParsed !== null &&
          preParsed !== null &&
          postOwner === expectedRecipient &&
          postDestBal.mint === resolvedMint
        ) {
          hasBalanceProof = true;
          accountNetBalanceDelta = postParsed - preParsed;
        }
      }

      const businessRoles = new Set(
        [
          sourceAccount,
          destinationAccount,
          resolvedMint !== "unknown-spl-mint" ? resolvedMint : "",
          authorityAccount,
          multisigAuthorityAccount,
          expectedRecipient,
          expectedDestinationAccount,
        ].filter(Boolean)
      );
      const mandatoryCount = ixType === "transfer" ? 3 : 4;
      const refEval = evaluateExtraReferenceBinding({
        ix,
        rawAccountsAtIndex: rawInstructionAccounts?.[topIndex],
        mandatoryAccountCount: mandatoryCount,
        businessRoleAccounts: businessRoles,
        expectedReference,
        requireRawInstructionAccounts: requireRaw,
        allowParsedSignersFallback: true,
      });

      transfers.push({
        instructionIndex: topIndex,
        standard,
        programId: normalizedProgramId,
        mint: resolvedMint,
        sourceAccount,
        destinationAccount,
        postBalanceOwner: postOwner,
        preBalanceOwner: preOwner,
        recipientStrictlyMatched,
        instructionAmount,
        isSelfTransfer: sourceAccount === destinationAccount,
        hasBalanceProof,
        unsafeNumericEvidence,
        accountNetBalanceDelta,
        hasReferenceBound: refEval.bound,
        referenceCollision: refEval.collision,
        missingRawAccountMetadata: refEval.missingMetadata,
      });
    }
  });

  const cpiTransferDetected = hasCpiInnerTransfer(tx);

  // Asset / Mint + Program ID check
  const matchingMintTransfers = transfers.filter(
    (t) =>
      t.mint === tokenConfig.mint &&
      t.programId === tokenConfig.programId &&
      t.standard === tokenConfig.standard
  );

  const primaryObservedTransfer =
    transfers.find((t) => t.hasReferenceBound) ?? transfers[0] ?? null;
  const observedMint = primaryObservedTransfer?.mint ?? null;

  const mintPassed = matchingMintTransfers.length > 0;
  checks.push({
    id: "asset_mint",
    label: `Top-Level Asset & Token Program (${tokenConfig.standard})`,
    passed: mintPassed,
    severity: mintPassed ? "pass" : "fail",
    expected: `${tokenConfig.symbol} (${tokenConfig.mint} via ${tokenConfig.programId.slice(0, 8)}...)`,
    actual: primaryObservedTransfer
      ? `${primaryObservedTransfer.mint} via ${primaryObservedTransfer.programId.slice(0, 8)}...`
      : cpiTransferDetected
        ? "CPI inner transfer only (top-level required)"
        : "No top-level transfer instruction",
    detail: mintPassed
      ? `Verified top-level ${tokenConfig.symbol} transfer under ${tokenConfig.standard} (${tokenConfig.programId}).`
      : transfers.length === 0
        ? cpiTransferDetected
          ? "Observed CPI inner transfer(s) only; MVP enforces top-level transfer instruction binding to prevent CPI spoofing."
          : "Transaction contains zero top-level SOL or SPL/Token-2022 transfer instructions."
        : `Expected ${tokenConfig.symbol} (${tokenConfig.mint} / ${tokenConfig.standard}), but observed ${primaryObservedTransfer?.mint} (${primaryObservedTransfer?.standard}).`,
  });

  // Strict Recipient & Canonical ATA Ownership check (P0-02.5)
  const matchingRecipientTransfers = matchingMintTransfers.filter(
    (t) => t.recipientStrictlyMatched
  );

  const recipientCandidate =
    matchingMintTransfers.find((t) => t.hasReferenceBound) ??
    matchingMintTransfers[0] ??
    primaryObservedTransfer;
  const observedRecipient =
    recipientCandidate?.postBalanceOwner ??
    recipientCandidate?.destinationAccount ??
    null;

  const recipientPassed = matchingRecipientTransfers.length > 0;
  checks.push({
    id: "recipient_binding",
    label: "Merchant Recipient & Canonical ATA Ownership",
    passed: recipientPassed,
    severity: recipientPassed ? "pass" : "fail",
    expected:
      tokenConfig.standard === "native"
        ? expectedRecipient
        : `Canonical ATA ${expectedDestinationAccount} owned by ${expectedRecipient}`,
    actual: recipientCandidate
      ? tokenConfig.standard === "native"
        ? recipientCandidate.destinationAccount
        : `Dest ${recipientCandidate.destinationAccount} (owner: ${recipientCandidate.postBalanceOwner ?? "unverified"})`
      : "No recipient",
    detail: recipientPassed
      ? "Destination matches the merchant's canonical account and verified owner."
      : `Destination or token account owner (${observedRecipient ?? "none"}) conflicts with merchant ${expectedRecipient} / canonical ATA ${expectedDestinationAccount}.`,
  });

  // Instruction-Level Extra Read-Only Reference Binding check (P0-03 & P0-04)
  const validBoundTransfers = matchingRecipientTransfers.filter(
    (t) => t.hasReferenceBound
  );
  const anyMissingRawMeta = matchingRecipientTransfers.some(
    (t) => t.missingRawAccountMetadata
  );
  const anyRefCollision = matchingRecipientTransfers.some(
    (t) => t.referenceCollision
  );
  const referencePassed = validBoundTransfers.length > 0;

  checks.push({
    id: "reference_binding",
    label: "Top-Level Extra Read-Only Reference Binding",
    passed: referencePassed,
    severity: referencePassed ? "pass" : "fail",
    expected: `${expectedReference} as trailing read-only key on top-level transfer`,
    actual: referencePassed
      ? `Bound on top-level transfer instruction #${validBoundTransfers[0].instructionIndex}`
      : anyRefCollision
        ? "Rejected: reference collides with source/destination/mint/authority"
        : anyMissingRawMeta
          ? "Missing raw instruction account metadata (fail-closed)"
          : cpiTransferDetected && transfers.length === 0
            ? "Rejected: CPI inner transfer cannot inherit parent reference"
            : "Missing from top-level transfer instruction accounts",
    detail: referencePassed
      ? "Invoice reference public key is bound as a distinct trailing read-only account on the top-level transfer instruction."
      : anyRefCollision
        ? "Invoice reference key matches a mandatory transfer account (source/destination/mint/authority) and cannot serve as an independent invoice reference."
        : anyMissingRawMeta
          ? "Missing raw instruction account metadata (fail-closed): global accountKeys fallback is disabled."
          : "MVP enforces top-level transfer instruction binding to prevent CPI spoofing and unbound spam transactions.",
  });

  // Account-Level Unique Net Balance Delta & Safe Numeric Evidence check (P0-02)
  const anyUnsafeNumeric = validBoundTransfers.some(
    (t) => t.unsafeNumericEvidence
  );
  const allHaveBalanceProof =
    validBoundTransfers.length > 0 &&
    validBoundTransfers.every((t) => t.hasBalanceProof);
  const allSelfTransfers =
    validBoundTransfers.length > 0 &&
    validBoundTransfers.every((t) => t.isSelfTransfer);

  // Aggregate net received units ONCE per unique (programId, mint, destinationAccount)
  const groupedByDest = new Map<
    string,
    { nonSelfInstructionSum: bigint; accountNetDelta: bigint }
  >();

  for (const t of validBoundTransfers) {
    const key = `${t.programId}:${t.mint}:${t.destinationAccount}`;
    const existing = groupedByDest.get(key);
    const ixContribution = t.isSelfTransfer ? 0n : t.instructionAmount;
    if (!existing) {
      groupedByDest.set(key, {
        nonSelfInstructionSum: ixContribution,
        accountNetDelta: t.accountNetBalanceDelta,
      });
    } else {
      existing.nonSelfInstructionSum += ixContribution;
    }
  }

  let verifiedNetBaseUnits = 0n;
  let sawNonPositiveNetDelta = false;
  for (const group of groupedByDest.values()) {
    if (group.accountNetDelta <= 0n || group.nonSelfInstructionSum <= 0n) {
      sawNonPositiveNetDelta = true;
      continue;
    }
    const credited =
      group.accountNetDelta < group.nonSelfInstructionSum
        ? group.accountNetDelta
        : group.nonSelfInstructionSum;
    verifiedNetBaseUnits += credited;
  }

  const deltaBaseUnits = verifiedNetBaseUnits - expectation.expectedBaseUnits;
  const actualFormatted = `${formatBaseUnits(
    verifiedNetBaseUnits,
    tokenConfig.decimals
  )} ${tokenConfig.symbol}`;
  const deltaPrefix = deltaBaseUnits > 0n ? "+" : "";
  const deltaFormatted = `${deltaPrefix}${formatBaseUnits(
    deltaBaseUnits,
    tokenConfig.decimals
  )} ${tokenConfig.symbol}`;

  const balanceEvidenceValid =
    referencePassed && !anyUnsafeNumeric && allHaveBalanceProof;
  const amountExactPassed =
    balanceEvidenceValid &&
    !allSelfTransfers &&
    !sawNonPositiveNetDelta &&
    verifiedNetBaseUnits === expectation.expectedBaseUnits;
  const isOverpaid =
    balanceEvidenceValid &&
    !allSelfTransfers &&
    verifiedNetBaseUnits > expectation.expectedBaseUnits;

  checks.push({
    id: "exact_amount",
    label: "Net Credited Balance Delta (Post-Fee BigInt)",
    passed: amountExactPassed,
    severity: amountExactPassed ? "pass" : isOverpaid ? "warn" : "fail",
    expected: `${expectedFormatted} (${expectation.expectedBaseUnits.toString()} net base units)`,
    actual: !balanceEvidenceValid && referencePassed
      ? "Missing or unsafe pre/post balance proof (fail-closed)"
      : `${actualFormatted} (${verifiedNetBaseUnits.toString()} net base units)`,
    detail: !referencePassed
      ? "Cannot credit settlement amount without a valid reference-bound top-level transfer."
      : anyUnsafeNumeric
        ? "RPC returned non-safe integer lamports or malformed token amounts (fail-closed)."
        : !allHaveBalanceProof
          ? "Missing pre/post balance metadata on RPC response; refusing to trust raw instruction gross amount (fail-closed)."
          : allSelfTransfers
            ? "Rejected self-transfer (source === destination produces zero real payment inflow)."
            : sawNonPositiveNetDelta && verifiedNetBaseUnits === 0n
              ? "Merchant net account balance delta was zero or negative across this transaction."
              : amountExactPassed
                ? `Exact net balance increase confirmed: +${expectedFormatted}.`
                : verifiedNetBaseUnits < expectation.expectedBaseUnits
                  ? `Net received amount (${actualFormatted}) is below expected quote (${expectedFormatted}) by ${formatBaseUnits(
                      expectation.expectedBaseUnits - verifiedNetBaseUnits,
                      tokenConfig.decimals
                    )} ${tokenConfig.symbol} (accounts for Token-2022 transfer fees and shared balance deltas).`
                  : `Overpaid by ${formatBaseUnits(
                      verifiedNetBaseUnits - expectation.expectedBaseUnits,
                      tokenConfig.decimals
                    )} ${tokenConfig.symbol} (${(
                      verifiedNetBaseUnits - expectation.expectedBaseUnits
                    ).toString()} excess base units).`,
  });

  // SPL Memo (v1 & v2) check
  const observedMemos = extractTopLevelMemos(tx);
  const memoRequired = Boolean(
    expectation.expectedMemo && expectation.expectedMemo.trim().length > 0
  );
  const memoMatched = memoRequired
    ? observedMemos.some((m) =>
        verifyMemoMatch(m, expectation.expectedMemo ?? "")
      )
    : true;

  checks.push({
    id: "memo_commitment",
    label: "SHA-256 Invoice Integrity SPL Memo",
    passed: memoMatched,
    severity: memoMatched ? "pass" : "fail",
    expected: memoRequired
      ? expectation.expectedMemo
      : "Optional (memo verification not requested)",
    actual: observedMemos.length > 0 ? observedMemos.join(" | ") : "None",
    detail: memoMatched
      ? memoRequired
        ? "On-chain SPL Memo matches deterministic SHA-256 invoice commitment."
        : "Memo verification not requested for this check."
      : "On-chain SPL Memo is missing or does not match the expected invoice SHA-256 digest.",
  });

  // Quote Time Window Check (P0-05.2: strict ISO validation, blockTime == null fail-closed, and issuedAt replay check)
  const blockTimeIso =
    tx.blockTime != null ? new Date(tx.blockTime * 1000).toISOString() : null;

  const hasIssuedAt = Boolean(
    expectation.issuedAt && expectation.issuedAt.trim().length > 0
  );
  const hasExpiresAt = Boolean(
    expectation.expiresAt && expectation.expiresAt.trim().length > 0
  );
  const issuedMs = hasIssuedAt
    ? parseStrictIsoTimestampMs(expectation.issuedAt!)
    : null;
  const expiryMs = hasExpiresAt
    ? parseStrictIsoTimestampMs(expectation.expiresAt!)
    : null;

  const invalidTimeParam =
    (hasIssuedAt && issuedMs === null) || (hasExpiresAt && expiryMs === null);
  const missingBlockTimeForWindow =
    (hasIssuedAt || hasExpiresAt) && tx.blockTime == null;

  let expired = false;
  let beforeIssuance = false;

  if (!invalidTimeParam && tx.blockTime != null) {
    if (expiryMs !== null && tx.blockTime * 1000 > expiryMs) {
      expired = true;
    }
    // Compare whole seconds because Solana blockTime has 1-second integer granularity
    if (issuedMs !== null && tx.blockTime < Math.floor(issuedMs / 1000)) {
      beforeIssuance = true;
    }
  }

  const timeWindowPassed =
    !invalidTimeParam &&
    !missingBlockTimeForWindow &&
    !expired &&
    !beforeIssuance;

  checks.push({
    id: "quote_expiry",
    label: "Quote Validity & Issuance Time Window",
    passed: timeWindowPassed,
    severity: timeWindowPassed
      ? "pass"
      : expired
        ? "warn"
        : "fail",
    expected:
      hasIssuedAt || hasExpiresAt
        ? `${expectation.issuedAt ?? "any"} .. ${expectation.expiresAt ?? "any"}`
        : "No time window constraint",
    actual: invalidTimeParam
      ? "Invalid ISO timestamp configuration"
      : blockTimeIso ?? "blockTime unavailable (null)",
    detail: invalidTimeParam
      ? "Invalid ISO-8601 issuedAt/expiresAt timestamp supplied (fail-closed)."
      : missingBlockTimeForWindow
        ? "Transaction blockTime is null; refusing to pass quote expiry/issuance check without an on-chain timestamp (fail-closed)."
        : beforeIssuance
          ? `Transaction settled at ${blockTimeIso}, prior to invoice issuance (${expectation.issuedAt}); historical transaction replay rejected.`
          : expired
            ? `Settled at ${blockTimeIso}, after 15-minute quote expiry (${expectation.expiresAt}). Re-confirm AUD FX spot rate before accounting entry.`
            : "Transaction settled within the valid quote timestamp window.",
  });

  // Deterministic Status Classification Matrix (12 states, strict fail-closed)
  let status: VerificationStatus;
  let summary: string;

  if (executionFailed) {
    status = "FAILED_TX";
    summary =
      "Transaction failed on-chain (meta.err !== null). Do not mark invoice as paid.";
  } else if (!finalityPassed) {
    status = "NOT_FINALIZED";
    summary =
      actualCommitment === null
        ? `Confirmation status unavailable from RPC; '${requiredCommitment}' finality cannot be verified.`
        : `Transaction confirmation '${actualCommitment}' has not reached required '${requiredCommitment}' finality.`;
  } else if (transfers.length === 0) {
    status = "REFERENCE_UNBOUND";
    summary = cpiTransferDetected
      ? "Rejected CPI inner transfer: MVP enforces top-level transfer instruction binding to prevent CPI spoofing."
      : "Transaction contains no top-level SOL or SPL/Token-2022 transfer instruction.";
  } else if (!mintPassed) {
    status = "WRONG_MINT";
    summary = `Asset mismatch: expected ${tokenConfig.symbol} (${tokenConfig.standard}), observed ${observedMint ?? "unknown asset"}.`;
  } else if (!recipientPassed) {
    status = "WRONG_RECIPIENT";
    summary = `Wrong recipient or ATA owner: funds targeted ${observedRecipient ?? "an unverified account"} instead of merchant ${expectedRecipient}.`;
  } else if (!referencePassed) {
    status = "REFERENCE_UNBOUND";
    summary = anyRefCollision
      ? "Reference collision: invoice reference key cannot equal source, destination, mint, or authority."
      : anyMissingRawMeta
        ? "Missing raw instruction account metadata (fail-closed): cannot verify instruction-level reference binding."
        : "Reference public key is missing from the top-level transfer instruction's trailing accounts.";
  } else if (
    anyUnsafeNumeric ||
    !allHaveBalanceProof ||
    allSelfTransfers ||
    (sawNonPositiveNetDelta && verifiedNetBaseUnits === 0n)
  ) {
    status = "INSUFFICIENT_EVIDENCE";
    summary = allSelfTransfers
      ? "Insufficient payment evidence: self-transfer rejected (source and destination accounts are identical; 0 net payment inflow)."
      : sawNonPositiveNetDelta && verifiedNetBaseUnits === 0n
        ? "Insufficient payment evidence: merchant net account balance delta was zero or negative across this transaction."
        : "Insufficient on-chain balance evidence: pre/post balance metadata is missing, unverified for new ATA creation, or outside safe integer bounds (fail-closed).";
  } else if (verifiedNetBaseUnits < expectation.expectedBaseUnits) {
    status = "UNDERPAID";
    summary = `Underpaid: net credited balance is ${actualFormatted}, below expected ${expectedFormatted} (shortfall ${formatBaseUnits(
      expectation.expectedBaseUnits - verifiedNetBaseUnits,
      tokenConfig.decimals
    )} ${tokenConfig.symbol}).`;
  } else if (verifiedNetBaseUnits > expectation.expectedBaseUnits) {
    status = "OVERPAID";
    summary = `Overpaid: net credited balance is ${actualFormatted}, exceeding invoice quote ${expectedFormatted} by ${formatBaseUnits(
      verifiedNetBaseUnits - expectation.expectedBaseUnits,
      tokenConfig.decimals
    )} ${tokenConfig.symbol}.`;
  } else if (!memoMatched) {
    status = "MEMO_MISMATCH";
    summary =
      "SPL Memo mismatch: on-chain memo does not match the expected invoice SHA-256 digest.";
  } else if (invalidTimeParam || missingBlockTimeForWindow || beforeIssuance) {
    status = "INSUFFICIENT_EVIDENCE";
    summary = invalidTimeParam
      ? "Invalid ISO-8601 quote timestamp window supplied."
      : missingBlockTimeForWindow
        ? "Cannot verify quote expiry window because RPC returned blockTime = null (fail-closed)."
        : `Transaction timestamp (${blockTimeIso}) predates invoice issuance (${expectation.issuedAt}).`;
  } else if (expired) {
    status = "EXPIRED";
    summary = `Late payment: transaction landed at ${blockTimeIso}, after 15-minute FX quote lock (${expectation.expiresAt}).`;
  } else {
    status = "VERIFIED_PAID";
    // P0-05.3: Only claim memo match when memoRequired && memoMatched
    summary = memoRequired
      ? `Verified Paid: exact net ${expectedFormatted} confirmed on-chain with bound reference and matching SHA-256 invoice memo.`
      : `Verified Paid: exact net ${expectedFormatted} confirmed on-chain with bound reference (Memo verification not requested).`;
  }

  return {
    status,
    verified: status === "VERIFIED_PAID",
    signature,
    network: expectation.network,
    tokenSymbol: tokenConfig.symbol,
    tokenStandard: tokenConfig.standard,
    expectedMint: tokenConfig.mint,
    observedMint,
    expectedRecipient,
    expectedDestinationAccount,
    observedRecipient,
    reference: expectedReference,
    referenceBoundToTransfer: referencePassed,
    expectedBaseUnits: expectation.expectedBaseUnits.toString(),
    actualBaseUnits: verifiedNetBaseUnits.toString(),
    deltaBaseUnits: deltaBaseUnits.toString(),
    expectedFormatted,
    actualFormatted,
    deltaFormatted,
    expectedMemo: expectation.expectedMemo ?? null,
    observedMemos,
    memoMatched,
    confirmationStatus: actualCommitment,
    requiredCommitment,
    blockTimeIso,
    issuedAt: expectation.issuedAt ?? null,
    expiresAt: expectation.expiresAt ?? null,
    expired,
    summary,
    checks,
  };
}
