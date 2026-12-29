import {
  InvoiceDocumentTitle,
  XeroTaxType,
  formatCentsToAud,
} from "./ato-rules";
import { parseStrictIsoTimestampMs } from "./solana-verifier";
import { SolanaNetwork, TokenSymbol } from "./tokens";

export const XERO_AU_CSV_HEADERS = [
  "ContactName",
  "InvoiceNumber",
  "InvoiceDate",
  "DueDate",
  "Description",
  "Quantity",
  "UnitAmount",
  "AccountCode",
  "TaxType",
  "Currency",
  "Reference",
] as const;

export const DEVNET_WATERMARK_TEXT =
  "DEVNET TEST RECORD — NOT FOR TAX FILING" as const;

export interface ExportableInvoiceRecord {
  invoiceNo: string;
  documentTitle: InvoiceDocumentTitle;
  supplierName: string;
  supplierAbnFormatted: string;
  gstRegistered: boolean;
  buyerName?: string;
  buyerAbnFormatted?: string;
  description: string;
  issuedDateIso: string; // Strict YYYY-MM-DD or valid ISO-8601 datetime
  dueDateIso?: string;
  totalAudCents: number;
  gstCents: number;
  subtotalExclGstCents: number;
  xeroTaxType: XeroTaxType;
  accountCode?: string; // defaults to "200" (Xero AU standard Sales account)
  network: SolanaNetwork;
  tokenSymbol: TokenSymbol;
  quotedTokenAmountFormatted: string;
  audToTokenRate: string;
  memoCommitment: string;
  recipientWallet: string;
  /**
   * P0-06.4: Must ONLY be true when a VERIFIED_PAID report matches the exact current `invoiceFingerprint`.
   * When false, exported CSV and printable views explicitly mark the record as `DRAFT / UNPAID`
   * and never emit the word "Settled".
   */
  isVerifiedPaid: boolean;
  verifiedTxSignature?: string | null;
}

/**
 * Neutralizes CSV / spreadsheet formula injection (OWASP CSV Injection defense).
 * Prefixes a literal single quote `'` whenever a cell begins with `=`, `+`, `-`, `@`, `\t`, or `\r`
 * (including after leading spaces or tabs).
 */
export function neutralizeFormulaInjection(value: string): string {
  if (/^[\t\r]|^\s*[=+\-@]/.test(value)) {
    return `'${value}`;
  }
  return value;
}

/**
 * Escapes a single CSV cell per RFC 4180 while applying formula-injection neutralization on text cells.
 */
export function escapeCsvCell(
  rawValue: string,
  allowValidatedSafeLiteral = false
): string {
  const safeValue = allowValidatedSafeLiteral
    ? rawValue
    : neutralizeFormulaInjection(rawValue);
  if (/[",\r\n\t]/.test(safeValue)) {
    return `"${safeValue.replace(/"/g, '""')}"`;
  }
  return safeValue;
}

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function daysInMonth(year: number, month: number): number {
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
 * Strictly validates `YYYY-MM-DD` or ISO-8601 datetime strings and outputs canonical `YYYY-MM-DD`.
 * Throws an Error on malformed dates (e.g. `2026-02-30`, `=CMD()`, `2026-13-01`), eliminating
 * date-column formula injection and invalid Xero import dates (P0-06.4).
 */
export function parseStrictInvoiceDate(isoOrDate: string): string {
  const trimmed = isoOrDate.trim();
  const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (dateOnlyMatch) {
    const year = Number(dateOnlyMatch[1]);
    const month = Number(dateOnlyMatch[2]);
    const day = Number(dateOnlyMatch[3]);
    if (
      year < 1970 ||
      year > 2100 ||
      month < 1 ||
      month > 12 ||
      day < 1 ||
      day > daysInMonth(year, month)
    ) {
      throw new Error(`Invalid calendar date: "${isoOrDate}"`);
    }
    return trimmed;
  }

  const parsedMs = parseStrictIsoTimestampMs(trimmed);
  if (parsedMs === null) {
    throw new Error(
      `Invalid invoice date format (expected YYYY-MM-DD or strict ISO-8601): "${isoOrDate}"`
    );
  }
  return new Date(parsedMs).toISOString().slice(0, 10);
}

/**
 * Exports invoice records into a Xero AU compatible Sales Invoice CSV.
 * Note: `UnitAmount` is exported in AUD on a **Tax Inclusive** basis (select "Tax Inclusive" when importing into Xero).
 */
export function generateXeroAuCsv(
  records: readonly ExportableInvoiceRecord[]
): string {
  const headerLine = XERO_AU_CSV_HEADERS.join(",");
  const rows = records.map((rec) => {
    const contactName =
      rec.buyerName && rec.buyerName.trim().length > 0
        ? rec.buyerName.trim()
        : rec.buyerAbnFormatted && rec.buyerAbnFormatted.trim().length > 0
          ? `ABN ${rec.buyerAbnFormatted.trim()}`
          : "Walk-in / Counterparty";

    const invoiceDate = parseStrictInvoiceDate(rec.issuedDateIso);
    const dueDate = parseStrictInvoiceDate(rec.dueDateIso ?? rec.issuedDateIso);

    const verifiedSig =
      rec.isVerifiedPaid &&
      rec.verifiedTxSignature &&
      rec.verifiedTxSignature.trim().length > 0
        ? rec.verifiedTxSignature.trim()
        : null;

    const devnetPrefix =
      rec.network === "devnet" ? `[${DEVNET_WATERMARK_TEXT}] ` : "";

    const statusTag = verifiedSig
      ? `[Verified On-Chain: ${rec.quotedTokenAmountFormatted} ${rec.tokenSymbol} @ 1 AUD = ${rec.audToTokenRate} ${rec.tokenSymbol} (Tax Inclusive AUD) | Tx: ${verifiedSig} | ${rec.memoCommitment}]`
      : `[DRAFT / UNPAID — Quoted ${rec.quotedTokenAmountFormatted} ${rec.tokenSymbol} @ 1 AUD = ${rec.audToTokenRate} ${rec.tokenSymbol} (Tax Inclusive AUD) | ${rec.memoCommitment}]`;

    const enrichedDescription = `${devnetPrefix}${rec.description.trim()} ${statusTag}`;
    const unitAmountAud = formatCentsToAud(rec.totalAudCents, false);
    const accountCode = (rec.accountCode ?? "200").trim() || "200";

    const reference = verifiedSig
      ? `${rec.network === "devnet" ? "DEVNET-TEST:" : ""}SOLANA:${rec.network.toUpperCase()}:${verifiedSig}`
      : `${rec.network === "devnet" ? "DEVNET-TEST:" : ""}DRAFT-UNPAID:${rec.invoiceNo.trim()}`;

    const cells = [
      escapeCsvCell(contactName),
      escapeCsvCell(rec.invoiceNo.trim()),
      escapeCsvCell(invoiceDate, true),
      escapeCsvCell(dueDate, true),
      escapeCsvCell(enrichedDescription),
      escapeCsvCell("1", true),
      escapeCsvCell(unitAmountAud, true),
      escapeCsvCell(accountCode),
      escapeCsvCell(rec.xeroTaxType),
      escapeCsvCell("AUD"),
      escapeCsvCell(reference),
    ];

    return cells.join(",");
  });

  return [headerLine, ...rows].join("\r\n");
}
