import { describe, expect, it } from "vitest";
import {
  DEVNET_WATERMARK_TEXT,
  XERO_AU_CSV_HEADERS,
  escapeCsvCell,
  generateXeroAuCsv,
  neutralizeFormulaInjection,
  parseStrictInvoiceDate,
} from "../src/lib/export";

describe("Xero AU CSV Export, Draft/Devnet Watermarking & Formula Injection Hardening", () => {
  it("neutralizes spreadsheet formula triggers (=, +, -, @, TAB, CR, leading spaces + trigger)", () => {
    expect(neutralizeFormulaInjection("=CMD('calc')")).toBe("'=CMD('calc')");
    expect(neutralizeFormulaInjection("+SUM(A1:A5)")).toBe("'+SUM(A1:A5)");
    expect(neutralizeFormulaInjection("-10+20")).toBe("'-10+20");
    expect(neutralizeFormulaInjection("@IMPORTXML()")).toBe("'@IMPORTXML()");
    expect(neutralizeFormulaInjection("   =HYPERLINK()")).toBe(
      "'   =HYPERLINK()"
    );
    expect(neutralizeFormulaInjection("\t=1+1")).toBe("'\t=1+1");
    expect(neutralizeFormulaInjection("\r@SUM(A1)")).toBe("'\r@SUM(A1)");
    expect(escapeCsvCell('=CMD("x"),y')).toBe(`"'=CMD(""x""),y"`);
  });

  it("P0-06: strictly validates YYYY-MM-DD and ISO dates and throws on impossible or injected dates", () => {
    expect(parseStrictInvoiceDate("2026-12-29")).toBe("2026-12-29");
    expect(parseStrictInvoiceDate("2026-12-29T11:48:39.166Z")).toBe(
      "2026-12-29"
    );

    expect(() => parseStrictInvoiceDate("2026-02-30")).toThrow();
    expect(() => parseStrictInvoiceDate("2026-13-01")).toThrow();
    expect(() => parseStrictInvoiceDate("=CMD('calc')")).toThrow();
    expect(() => parseStrictInvoiceDate("29/12/2026")).toThrow();
    expect(() => parseStrictInvoiceDate("")).toThrow();
  });

  it("P0-06: exports Verified Mainnet records vs Unpaid Devnet drafts (zero 'Settled' on unpaid + Devnet watermark)", () => {
    const csv = generateXeroAuCsv([
      {
        invoiceNo: "INV-2026-001",
        documentTitle: "TAX INVOICE",
        supplierName: "Sydney Builders Pty Ltd",
        supplierAbnFormatted: "59 116 151 136",
        gstRegistered: true,
        buyerName: 'Acme "ANZ", Pty Ltd',
        description: "Solana Pay integration, Milestone 1",
        issuedDateIso: "2026-12-29T09:00:00.000Z",
        totalAudCents: 11000,
        gstCents: 1000,
        subtotalExclGstCents: 10000,
        xeroTaxType: "GST on Income",
        network: "mainnet",
        tokenSymbol: "AUDD",
        quotedTokenAmountFormatted: "110.00",
        audToTokenRate: "1",
        memoCommitment: "PAYABN:v1:INV-2026-001:abcdef0123456789",
        recipientWallet: "MerchantWallet111",
        isVerifiedPaid: true,
        verifiedTxSignature: "5RealMainnetSigExample111",
      },
      {
        invoiceNo: "INV-2026-002",
        documentTitle: "INVOICE (No GST Charged)",
        supplierName: "Indie Sole Trader",
        supplierAbnFormatted: "48 123 123 124",
        gstRegistered: false,
        buyerName: "=CMD('inject')",
        description: "UI audit",
        issuedDateIso: "2026-12-29",
        totalAudCents: 50000,
        gstCents: 0,
        subtotalExclGstCents: 50000,
        xeroTaxType: "GST Free Income",
        network: "devnet",
        tokenSymbol: "USDC",
        quotedTokenAmountFormatted: "325.00",
        audToTokenRate: "0.65",
        memoCommitment: "PAYABN:v1:INV-2026-002:1234567890abcdef",
        recipientWallet: "MerchantWallet111",
        isVerifiedPaid: false,
        verifiedTxSignature: null,
      },
    ]);

    const lines = csv.split("\r\n");
    expect(lines).toHaveLength(3);
    expect(lines[0]).toBe(XERO_AU_CSV_HEADERS.join(","));

    // Row 1: Verified Paid on Mainnet
    expect(lines[1]).toContain('"Acme ""ANZ"", Pty Ltd"');
    expect(lines[1]).toContain("[Verified On-Chain: 110.00 AUDD");
    expect(lines[1]).not.toContain(DEVNET_WATERMARK_TEXT);
    expect(lines[1]).toContain(
      ",110.00,200,GST on Income,AUD,SOLANA:MAINNET:5RealMainnetSigExample111"
    );

    // Row 2: Unpaid Draft on Devnet -> MUST carry Devnet watermark & DRAFT / UNPAID, and MUST NOT contain "Settled"
    expect(lines[2]).toContain("'=CMD('inject')");
    expect(lines[2]).toContain(DEVNET_WATERMARK_TEXT);
    expect(lines[2]).toContain("DRAFT / UNPAID");
    expect(lines[2]).not.toContain("Settled");
    expect(lines[2]).toContain(
      ",500.00,200,GST Free Income,AUD,DEVNET-TEST:DRAFT-UNPAID:INV-2026-002"
    );
  });
});
