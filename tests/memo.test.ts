import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  InvoiceSnapshotFingerprintInput,
  buildCanonicalMemoPayload,
  buildInvoiceMemo,
  computeInvoiceFingerprint,
  sha256Hex,
  verifyMemoMatch,
} from "../src/lib/memo";

describe("SHA-256 On-Chain Integrity Memo & Invoice Snapshot Fingerprint", () => {
  it("matches Node native crypto SHA-256 bit-for-bit across varied inputs", () => {
    const samples = [
      "",
      "abc",
      "PAYABN:v1:INV-2026-001",
      "59116151136|INV-001|11000|1000|AUDD|110000000|2026-12-29T09:00:00.000Z",
      "Long multi-block string ".repeat(20),
    ];

    for (const s of samples) {
      const expected = createHash("sha256").update(s, "utf8").digest("hex");
      expect(sha256Hex(s)).toBe(expected);
    }
  });

  it("produces deterministic PAYABN:v1:<invoiceNo>:<sha256_16> commitments and rejects tampering", () => {
    const baseInput = {
      abn: "59 116 151 136",
      invoiceNo: "INV-2026-042",
      totalAudCents: 11000,
      gstCents: 1000,
      tokenSymbol: "AUDD" as const,
      expectedBaseUnits: 110_000_000n,
      issuedAtIso: "2026-12-29T09:00:00.000Z",
    };

    const memo1 = buildInvoiceMemo(baseInput);
    const memo2 = buildInvoiceMemo({ ...baseInput, abn: "59116151136" });
    expect(memo1).toBe(memo2);
    expect(memo1).toMatch(/^PAYABN:v1:INV-2026-042:[0-9a-f]{16}$/);
    expect(verifyMemoMatch(memo1, memo1)).toBe(true);
    expect(verifyMemoMatch(`[38] ${memo1}`, memo1)).toBe(true);

    const tamperedMemo = buildInvoiceMemo({
      ...baseInput,
      totalAudCents: 11001,
    });
    expect(verifyMemoMatch(tamperedMemo, memo1)).toBe(false);
  });

  it("excludes descriptions and sanitizes invoiceNo characters before building memo", () => {
    const payload = buildCanonicalMemoPayload({
      abn: "59 116 151 136",
      invoiceNo: "INV#009",
      totalAudCents: 50000,
      gstCents: 0,
      tokenSymbol: "USDC",
      expectedBaseUnits: 325_000_000n,
      issuedAtIso: "2026-12-29T09:00:00.000Z",
    });
    const memo = buildInvoiceMemo({
      abn: "59 116 151 136",
      invoiceNo: "INV#009",
      totalAudCents: 50000,
      gstCents: 0,
      tokenSymbol: "USDC",
      expectedBaseUnits: 325_000_000n,
      issuedAtIso: "2026-12-29T09:00:00.000Z",
    });

    expect(payload).not.toContain("@");
    expect(memo).toMatch(/^PAYABN:v1:INV-009:[0-9a-f]{16}$/);
    expect(memo).not.toContain("59116151136");
  });

  it("P0-06: invalidates invoice snapshot fingerprint across ALL 17 payment and export-visible fields", () => {
    const baseSnap: InvoiceSnapshotFingerprintInput = {
      network: "devnet",
      invoiceNo: "INV-001",
      recipient: "G4u5Wz3LZANJaA3WcaWYTDTQAJbNf6FfHNLhkPxxQLpo",
      tokenSymbol: "SOL",
      expectedBaseUnits: "11000000",
      reference: "GdEi5q8NxjVubqDF4e6tBXQ2DLGYmVAiEaeX9wA7cdmY",
      expectedMemo: "PAYABN:v1:INV-001:a04ad0b2585f74a6",
      totalAudCents: 11000,
      gstCents: 1000,
      supplierName: "Sydney Solana Studio Pty Ltd",
      supplierAbn: "59 116 151 136",
      gstRegistered: true,
      buyerName: "Melbourne Roasters Pty Ltd",
      buyerAbn: "48 123 123 124",
      description: "Solana Pay Integration Sprint",
      audToTokenRate: "0.0001",
      issuedDateIso: "2026-12-29T09:00:00.000Z",
    };
    const fp1 = computeInvoiceFingerprint(baseSnap);
    expect(computeInvoiceFingerprint({ ...baseSnap })).toBe(fp1);

    const mutations: Array<[string, Partial<typeof baseSnap>]> = [
      ["network", { network: "mainnet" }],
      ["invoiceNo", { invoiceNo: "INV-002" }],
      ["recipient", { recipient: "252qqoWdJk6uBQJaaV19eajvw12U9FbN96LvbVWbBB3L" }],
      ["tokenSymbol", { tokenSymbol: "USDC" }],
      ["expectedBaseUnits", { expectedBaseUnits: "11000001" }],
      ["reference", { reference: "AnjwmN2qFZwgWsY7q4SMKfpi2Tqi4rT4o2J1zT1LoNk4" }],
      ["expectedMemo", { expectedMemo: "PAYABN:v1:INV-001:0000000000000000" }],
      ["totalAudCents", { totalAudCents: 11001 }],
      ["gstCents", { gstCents: 1001 }],
      ["supplierName", { supplierName: "Other Studio Pty Ltd" }],
      ["supplierAbn", { supplierAbn: "48 123 123 124" }],
      ["gstRegistered", { gstRegistered: false }],
      ["buyerName", { buyerName: "Different Buyer Pty Ltd" }],
      ["buyerAbn", { buyerAbn: "59 116 151 136" }],
      ["description", { description: "Modified Service Scope" }],
      ["audToTokenRate", { audToTokenRate: "0.0002" }],
      ["issuedDateIso", { issuedDateIso: "2026-12-30T09:00:00.000Z" }],
    ];
    expect(mutations).toHaveLength(17);
    for (const [, patch] of mutations) {
      expect(computeInvoiceFingerprint({ ...baseSnap, ...patch })).not.toBe(fp1);
    }

    // Delimiter-shift collision defense: pipes inside free-text fields must NOT collide across boundaries
    const pipeA = computeInvoiceFingerprint({
      ...baseSnap,
      supplierName: "Acme|Pty",
      description: "Services",
    });
    const pipeB = computeInvoiceFingerprint({
      ...baseSnap,
      supplierName: "Acme",
      description: "Pty|Services",
    });
    expect(pipeA).not.toBe(pipeB);
  });
});
