import { describe, expect, it } from "vitest";
import { LedgerEntryLike, mergeImportedLedgerEntries } from "../src/lib/ledger";

function makeEntry(overrides: Partial<LedgerEntryLike> = {}): LedgerEntryLike {
  return {
    id: `id-${Math.random().toString(36).slice(2, 8)}`,
    invoiceNo: "INV-001",
    network: "devnet",
    tokenSymbol: "SOL",
    reference: "RefKey111",
    status: "UNPAID",
    txSignature: null,
    ...overrides,
  };
}

describe("Local Ledger Safe Merge, Global Signature Deduplication & Capacity Preservation (B-02)", () => {
  it("deduplicates identical (network, txSignature) even when invoiceNo is identical, and downgrades imported VERIFIED_PAID", () => {
    const existing = [
      makeEntry({
        id: "exist-1",
        invoiceNo: "INV-101",
        reference: "RefA",
        status: "VERIFIED_PAID",
        txSignature: "SigShared111",
      }),
    ];

    const imported = [
      // Same invoiceNo + same txSignature -> MUST be skipped!
      makeEntry({
        id: "imp-dup-same-inv",
        invoiceNo: "INV-101",
        reference: "RefB",
        status: "VERIFIED_PAID",
        txSignature: "SigShared111",
      }),
      // Different invoiceNo + same txSignature -> MUST be skipped!
      makeEntry({
        id: "imp-dup-diff-inv",
        invoiceNo: "INV-102",
        reference: "RefC",
        status: "VERIFIED_PAID",
        txSignature: "SigShared111",
      }),
      // Duplicate invoice snapshot (same invoiceNo + reference, no txSignature) -> skipped
      makeEntry({
        id: "imp-dup-ref",
        invoiceNo: "INV-101",
        reference: "RefA",
        status: "UNPAID",
        txSignature: null,
      }),
      // Genuine new entry claiming VERIFIED_PAID -> accepted but downgraded to UNPAID
      makeEntry({
        id: "imp-fresh-1",
        invoiceNo: "INV-103",
        reference: "RefD",
        status: "VERIFIED_PAID",
        txSignature: "SigFresh222",
      }),
    ];

    const res = mergeImportedLedgerEntries(existing, imported, 100);
    expect(res.addedCount).toBe(1);
    expect(res.skippedDuplicateSigCount).toBe(2);
    expect(res.skippedDuplicateInvoiceCount).toBe(1);
    expect(res.downgradedVerifiedCount).toBe(1);
    expect(res.merged).toHaveLength(2);
    expect(res.merged[0]!.id).toBe("imp-fresh-1");
    expect(res.merged[0]!.status).toBe("UNPAID");
    // Existing record preserved untouched
    expect(res.merged[1]!.id).toBe("exist-1");
    expect(res.merged[1]!.status).toBe("VERIFIED_PAID");
  });

  it("never silently evicts existing local records when import exceeds capacity ceiling", () => {
    const existing = Array.from({ length: 98 }, (_, i) =>
      makeEntry({
        id: `local-${i}`,
        invoiceNo: `INV-LOCAL-${i}`,
        reference: `RefLocal-${i}`,
      })
    );
    const imported = Array.from({ length: 5 }, (_, i) =>
      makeEntry({
        id: `import-${i}`,
        invoiceNo: `INV-IMP-${i}`,
        reference: `RefImp-${i}`,
      })
    );

    const res = mergeImportedLedgerEntries(existing, imported, 100);
    expect(res.addedCount).toBe(2);
    expect(res.droppedByCapacityCount).toBe(3);
    expect(res.merged).toHaveLength(100);
    // All 98 existing local entries remain present
    const mergedIds = new Set(res.merged.map((e) => e.id));
    for (const ex of existing) {
      expect(mergedIds.has(ex.id)).toBe(true);
    }
  });
});
