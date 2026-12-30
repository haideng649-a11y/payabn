import { describe, expect, it } from "vitest";
import {
  MAX_INVOICE_AUD_CENTS,
  evaluateAtoInvoice,
  formatCentsToAud,
  parseAudToCents,
} from "../src/lib/ato-rules";

describe("GST-Aware Invoice Checklist Rules & Exact Cent Arithmetic", () => {
  const fixedNow = Date.parse("2026-12-29T09:00:00.000Z");

  it("parses valid AUD strings in integer cents without float drift and rejects malformed formats", () => {
    expect(parseAudToCents("19.99")).toBe(1999);
    expect(parseAudToCents("A$1,200.50")).toBe(120050);
    expect(parseAudToCents("82.5")).toBe(8250);
    expect(formatCentsToAud(8250, true)).toBe("A$82.50");
    expect(formatCentsToAud(120050, false)).toBe("1200.50");

    // Malformed comma placements & invalid numbers must throw
    expect(() => parseAudToCents("1,2,3")).toThrow();
    expect(() => parseAudToCents("12,34.50")).toThrow();
    expect(() => parseAudToCents("0.00")).toThrow();
    expect(() => parseAudToCents("-10.00")).toThrow();
    expect(() => parseAudToCents("10.999")).toThrow();
    expect(() => parseAudToCents("999999999999.00")).toThrow();
  });

  it("accurately rounds 1/11 GST at sub-dollar boundaries A$0.05 (0c) vs A$0.06 (1c) and guards safe integer ceiling", () => {
    const fiveCents = evaluateAtoInvoice({
      invoiceNo: "INV-005",
      supplierName: "Studio",
      supplierAbn: "59 116 151 136",
      gstRegistered: true,
      description: "Micro",
      totalAudCents: 5, // A$0.05 -> 5/11 = 0.4545 -> 0c GST
      network: "mainnet",
      tokenSymbol: "AUDD",
      nowMs: fixedNow,
    });
    expect(fiveCents.canIssue).toBe(true);
    expect(fiveCents.gstCents).toBe(0);
    expect(fiveCents.subtotalExclGstCents).toBe(5);

    const sixCents = evaluateAtoInvoice({
      invoiceNo: "INV-006",
      supplierName: "Studio",
      supplierAbn: "59 116 151 136",
      gstRegistered: true,
      description: "Micro",
      totalAudCents: 6, // A$0.06 -> 6/11 = 0.5454 -> 1c GST
      network: "mainnet",
      tokenSymbol: "AUDD",
      nowMs: fixedNow,
    });
    expect(sixCents.canIssue).toBe(true);
    expect(sixCents.gstCents).toBe(1);
    expect(sixCents.subtotalExclGstCents).toBe(5);

    const overflowEval = evaluateAtoInvoice({
      invoiceNo: "INV-OVERFLOW",
      supplierName: "Studio",
      supplierAbn: "59 116 151 136",
      gstRegistered: true,
      description: "Too large",
      totalAudCents: MAX_INVOICE_AUD_CENTS + 1,
      network: "mainnet",
      tokenSymbol: "AUDD",
      nowMs: fixedNow,
    });
    expect(overflowEval.canIssue).toBe(false);
    expect(overflowEval.blockerCodes).toContain("INVALID_AMOUNT");
  });

  it("Rule 1: enforces A$82.50 Tax Invoice threshold and exact 1/11 GST cent split", () => {
    const atBoundary = evaluateAtoInvoice({
      invoiceNo: "INV-08250",
      supplierName: "Sydney Web3 Studio",
      supplierAbn: "59 116 151 136",
      gstRegistered: true,
      description: "Micro audit",
      totalAudCents: 8250,
      network: "mainnet",
      tokenSymbol: "AUDD",
      nowMs: fixedNow,
    });
    expect(atBoundary.canIssue).toBe(true);
    expect(atBoundary.taxInvoiceRequired).toBe(false);
    expect(atBoundary.documentTitle).toBe("GST RECEIPT (<= A$82.50)");
    expect(atBoundary.gstCents).toBe(750);
    expect(atBoundary.subtotalExclGstCents).toBe(7500);

    const aboveBoundary = evaluateAtoInvoice({
      invoiceNo: "INV-08251",
      supplierName: "Sydney Web3 Studio",
      supplierAbn: "59 116 151 136",
      gstRegistered: true,
      description: "Consulting",
      totalAudCents: 8251,
      network: "mainnet",
      tokenSymbol: "AUDD",
      nowMs: fixedNow,
    });
    expect(aboveBoundary.canIssue).toBe(true);
    expect(aboveBoundary.taxInvoiceRequired).toBe(true);
    expect(aboveBoundary.documentTitle).toBe("TAX INVOICE");
    expect(aboveBoundary.gstCents + aboveBoundary.subtotalExclGstCents).toBe(
      8251
    );
    expect(aboveBoundary.xeroTaxType).toBe("GST on Income");

    const hundredAud = evaluateAtoInvoice({
      invoiceNo: "INV-100",
      supplierName: "Sydney Web3 Studio",
      supplierAbn: "59 116 151 136",
      gstRegistered: true,
      description: "Retainer",
      totalAudCents: 10000,
      network: "mainnet",
      tokenSymbol: "AUDD",
      nowMs: fixedNow,
    });
    expect(hundredAud.gstCents).toBe(909);
    expect(hundredAud.subtotalExclGstCents).toBe(9091);
    expect(hundredAud.expectedBaseUnits).toBe(100_000_000n);
  });

  it("Rule 2: downgrades title to 'INVOICE (No GST Charged)' with 0 GST when supplier is not GST-registered", () => {
    const nonGst = evaluateAtoInvoice({
      invoiceNo: "INV-NOGST",
      supplierName: "Indie Builder",
      supplierAbn: "48 123 123 124",
      gstRegistered: false,
      description: "Frontend sprint",
      totalAudCents: 50000,
      network: "devnet",
      tokenSymbol: "USDC",
      audToTokenRate: "0.65",
      nowMs: fixedNow,
    });
    expect(nonGst.canIssue).toBe(true);
    expect(nonGst.documentTitle).toBe("INVOICE (No GST Charged)");
    expect(nonGst.documentTitle).not.toBe("TAX INVOICE");
    expect(nonGst.gstCents).toBe(0);
    expect(nonGst.subtotalExclGstCents).toBe(50000);
    expect(nonGst.xeroTaxType).toBe("BAS Excluded");
    expect(nonGst.expectedBaseUnits).toBe(325_000_000n);
  });

  it("Rule 3: flags potential 47% No-ABN withholding risk above A$75.00 excl. GST with exemption nuance", () => {
    const at75 = evaluateAtoInvoice({
      invoiceNo: "INV-7500",
      supplierName: "Casual Contractor",
      supplierAbn: "",
      gstRegistered: false,
      description: "Small task",
      totalAudCents: 7500,
      network: "devnet",
      tokenSymbol: "SOL",
      nowMs: fixedNow,
    });
    expect(at75.withholdingWarningTriggered).toBe(false);

    const above75 = evaluateAtoInvoice({
      invoiceNo: "INV-7501",
      supplierName: "Casual Contractor",
      supplierAbn: "",
      gstRegistered: false,
      description: "Design work",
      totalAudCents: 20000,
      network: "devnet",
      tokenSymbol: "SOL",
      nowMs: fixedNow,
    });
    expect(above75.withholdingWarningTriggered).toBe(true);
    expect(above75.warningCodes).toContain("NO_ABN_WITHHOLDING_WARNING");
    expect(above75.estimatedWithholdingCents).toBe(9400);
    const withholdingWarn = above75.warnings.find(
      (w) => w.code === "NO_ABN_WITHHOLDING_WARNING"
    );
    expect(withholdingWarn?.message).toContain(
      "Potential No-ABN withholding risk"
    );
    for (const w of above75.warnings) {
      expect(w.message).not.toContain("must legally withhold 47%");
    }
  });

  it("Rule 4: blocks >= A$1,000.00 Tax Invoices unless Buyer Name or valid Buyer ABN is provided", () => {
    const under1000 = evaluateAtoInvoice({
      invoiceNo: "INV-99999",
      supplierName: "Sydney Web3 Studio",
      supplierAbn: "59 116 151 136",
      gstRegistered: true,
      description: "Advisory",
      totalAudCents: 99999,
      network: "mainnet",
      tokenSymbol: "USDG",
      nowMs: fixedNow,
    });
    expect(under1000.canIssue).toBe(true);
    expect(under1000.buyerIdentityRequired).toBe(false);

    const blocked1000 = evaluateAtoInvoice({
      invoiceNo: "INV-1000",
      supplierName: "Sydney Web3 Studio",
      supplierAbn: "59 116 151 136",
      gstRegistered: true,
      buyerName: "",
      buyerAbn: "",
      description: "Protocol integration",
      totalAudCents: 100000,
      network: "mainnet",
      tokenSymbol: "USDG",
      nowMs: fixedNow,
    });
    expect(blocked1000.canIssue).toBe(false);
    expect(blocked1000.buyerIdentityRequired).toBe(true);
    expect(blocked1000.blockerCodes).toContain(
      "BUYER_IDENTITY_REQUIRED_OVER_1000"
    );

    const unblockedWithAbn = evaluateAtoInvoice({
      invoiceNo: "INV-1000-OK",
      supplierName: "Sydney Web3 Studio",
      supplierAbn: "59 116 151 136",
      gstRegistered: true,
      buyerName: "",
      buyerAbn: "48 123 123 124",
      description: "Protocol integration",
      totalAudCents: 120000,
      network: "mainnet",
      tokenSymbol: "USDG",
      nowMs: fixedNow,
    });
    expect(unblockedWithAbn.canIssue).toBe(true);
    expect(Date.parse(unblockedWithAbn.expiresAt) - fixedNow).toBe(
      15 * 60 * 1000
    );
  });

  it("blocks missing invoice identity fields and rates overflowing Solana u64 base units", () => {
    const emptyIdentity = evaluateAtoInvoice({
      invoiceNo: "   ",
      supplierName: "",
      supplierAbn: "59 116 151 136",
      gstRegistered: true,
      description: "",
      totalAudCents: 11000,
      network: "devnet",
      tokenSymbol: "SOL",
      nowMs: fixedNow,
    });
    expect(emptyIdentity.canIssue).toBe(false);
    expect(emptyIdentity.blockerCodes).toContain("MISSING_INVOICE_IDENTITY");

    const hugeRate = evaluateAtoInvoice({
      invoiceNo: "INV-HUGE",
      supplierName: "Sydney Studio",
      supplierAbn: "59 116 151 136",
      gstRegistered: true,
      description: "Overflow test",
      totalAudCents: 100_000_000_000, // A$1B
      network: "devnet",
      tokenSymbol: "SOL", // 9 decimals
      audToTokenRate: "999999999999",
      nowMs: fixedNow,
    });
    expect(hugeRate.canIssue).toBe(false);
    expect(hugeRate.blockerCodes).toContain("EXCEEDS_U64_LIMIT");
    expect(hugeRate.expectedBaseUnits).toBe(0n);
  });
});
