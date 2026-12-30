import { VerificationStatus } from "./solana-verifier";
import { SolanaNetwork, TokenSymbol } from "./tokens";

export interface LedgerEntryLike {
  id: string;
  invoiceNo: string;
  network: SolanaNetwork;
  tokenSymbol: TokenSymbol;
  reference: string;
  status: VerificationStatus;
  txSignature: string | null;
}

export interface LedgerMergeResult<T extends LedgerEntryLike> {
  merged: T[];
  addedCount: number;
  downgradedVerifiedCount: number;
  skippedDuplicateSigCount: number;
  skippedDuplicateInvoiceCount: number;
  droppedByCapacityCount: number;
}

/**
 * Safely merges imported ledger snapshots into existing local browser entries:
 * 1. Existing local entries are ALWAYS preserved first (imports never silently evict existing records).
 * 2. Enforces global uniqueness of non-null `(network, txSignature)` across ALL entries (even for the same invoiceNo).
 * 3. Deduplicates identical `(network, invoiceNo, reference)` or `id` snapshots.
 * 4. Downgrades imported `VERIFIED_PAID` entries to `UNPAID` until re-verified live on-chain.
 * 5. Any imported items exceeding `maxEntries` are explicitly reported in `droppedByCapacityCount`.
 */
export function mergeImportedLedgerEntries<T extends LedgerEntryLike>(
  existing: readonly T[],
  imported: readonly T[],
  maxEntries = 100
): LedgerMergeResult<T> {
  const seenSigKeys = new Set<string>();
  const seenInvoiceRefKeys = new Set<string>();
  const seenIds = new Set<string>();

  for (const item of existing) {
    seenIds.add(item.id);
    seenInvoiceRefKeys.add(`${item.network}:${item.invoiceNo}:${item.reference}`);
    if (item.txSignature) {
      seenSigKeys.add(`${item.network}:${item.txSignature}`);
    }
  }

  const remainingCapacity = Math.max(0, maxEntries - existing.length);
  const accepted: T[] = [];
  let downgradedVerifiedCount = 0;
  let skippedDuplicateSigCount = 0;
  let skippedDuplicateInvoiceCount = 0;
  let droppedByCapacityCount = 0;

  for (const entry of imported) {
    if (entry.txSignature) {
      const sigKey = `${entry.network}:${entry.txSignature}`;
      if (seenSigKeys.has(sigKey)) {
        skippedDuplicateSigCount += 1;
        continue;
      }
    }

    const invRefKey = `${entry.network}:${entry.invoiceNo}:${entry.reference}`;
    if (seenIds.has(entry.id) || seenInvoiceRefKeys.has(invRefKey)) {
      skippedDuplicateInvoiceCount += 1;
      continue;
    }

    if (accepted.length >= remainingCapacity) {
      droppedByCapacityCount += 1;
      continue;
    }

    if (entry.txSignature) {
      seenSigKeys.add(`${entry.network}:${entry.txSignature}`);
    }
    seenIds.add(entry.id);
    seenInvoiceRefKeys.add(invRefKey);

    const wasVerified = entry.status === "VERIFIED_PAID";
    if (wasVerified) {
      downgradedVerifiedCount += 1;
    }

    accepted.push({
      ...entry,
      status: wasVerified ? "UNPAID" : entry.status,
    });
  }

  // Keep existing records intact and prepend only newly accepted entries within remaining capacity
  return {
    merged: [...accepted, ...existing],
    addedCount: accepted.length,
    downgradedVerifiedCount,
    skippedDuplicateSigCount,
    skippedDuplicateInvoiceCount,
    droppedByCapacityCount,
  };
}
