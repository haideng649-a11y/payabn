import { validateAbn } from "./abn";
import {
  SolanaNetwork,
  TokenSymbol,
  computeExpectedBaseUnits,
  formatBaseUnits,
  getTokenConfig,
  parseDecimalRate,
} from "./tokens";

export const ATO_TAX_INVOICE_THRESHOLD_CENTS = 8250; // A$82.50 incl. GST
export const ATO_NO_ABN_WITHHOLDING_THRESHOLD_CENTS = 7500; // A$75.00 excl. GST
export const ATO_BUYER_IDENTITY_THRESHOLD_CENTS = 100000; // A$1,000.00 incl. GST
export const ATO_NO_ABN_WITHHOLDING_RATE_PERCENT = 47;
export const MAX_INVOICE_AUD_CENTS = 100_000_000_000; // A$1,000,000,000.00 safe integer ceiling
export const DEFAULT_QUOTE_TTL_MS = 15 * 60 * 1000; // 15 minutes

export type InvoiceDocumentTitle =
  | "TAX INVOICE"
  | "GST RECEIPT (<= A$82.50)"
  | "INVOICE (No GST Charged)";

export type XeroTaxType = "GST on Income" | "BAS Excluded";

export type QuoteRateSource = "REFERENCE_SNAPSHOT" | "MANUAL_OVERRIDE";

export type AtoWarningCode =
  | "NO_ABN_WITHHOLDING_WARNING"
  | "NON_GST_TITLE_DOWNGRADED"
  | "LOW_VALUE_TAX_INVOICE_OPTIONAL";

export type AtoBlockerCode =
  | "INVALID_AMOUNT"
  | "MISSING_INVOICE_IDENTITY"
  | "INVALID_SUPPLIER_ABN"
  | "SUPPLIER_ABN_REQUIRED_FOR_TAX_INVOICE"
  | "INVALID_BUYER_ABN"
  | "BUYER_IDENTITY_REQUIRED_OVER_1000"
  | "INVALID_RATE"
  | "EXCEEDS_U64_LIMIT";

export interface AtoRuleMessage<TCode extends string> {
  code: TCode;
  message: string;
}

export interface AtoInvoiceInput {
  invoiceNo: string;
  supplierName: string;
  supplierAbn?: string;
  gstRegistered: boolean;
  buyerName?: string;
  buyerAbn?: string;
  description: string;
  totalAudCents: number;
  network: SolanaNetwork;
  tokenSymbol: TokenSymbol;
  audToTokenRate?: string;
  rateSource?: QuoteRateSource;
  nowMs?: number;
  quoteTtlMs?: number;
}

export interface AtoInvoiceEvaluation {
  canIssue: boolean;
  documentTitle: InvoiceDocumentTitle;
  taxInvoiceRequired: boolean;
  buyerIdentityRequired: boolean;
  gstRegistered: boolean;
  supplierAbnValid: boolean;
  normalizedSupplierAbn: string;
  formattedSupplierAbn: string;
  buyerAbnValid: boolean;
  normalizedBuyerAbn: string;
  formattedBuyerAbn: string;
  totalAudCents: number;
  gstCents: number;
  subtotalExclGstCents: number;
  withholdingWarningTriggered: boolean;
  estimatedWithholdingCents: number;
  xeroTaxType: XeroTaxType;
  network: SolanaNetwork;
  tokenSymbol: TokenSymbol;
  tokenDecimals: number;
  audToTokenRate: string;
  rateSource: QuoteRateSource;
  expectedBaseUnits: bigint;
  expectedTokenAmountFormatted: string;
  quotedAt: string;
  expiresAt: string;
  warnings: AtoRuleMessage<AtoWarningCode>[];
  warningCodes: AtoWarningCode[];
  blockers: AtoRuleMessage<AtoBlockerCode>[];
  blockerCodes: AtoBlockerCode[];
}

/**
 * Parses a human AUD string (e.g. "110", "110.00", "A$1,200.50", "0.05") into exact integer cents.
 * Strictly rejects malformed comma groupings (such as "1,2,3"), negative numbers, >2 decimal places,
 * and amounts exceeding MAX_INVOICE_AUD_CENTS.
 */
export function parseAudToCents(audInput: string): number {
  const trimmed = audInput.trim();
  const withoutCurrency = trimmed.replace(/^(?:A?\$)\s*/i, "").trim();

  const isPlainDigits = /^\d+(?:\.\d{1,2})?$/.test(withoutCurrency);
  const isProperlyGrouped = /^\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?$/.test(
    withoutCurrency
  );

  if (!isPlainDigits && !isProperlyGrouped) {
    throw new Error(`Invalid AUD currency format: "${audInput}"`);
  }

  const normalized = withoutCurrency.replace(/,/g, "");
  const [dollarsStr, centsStr = ""] = normalized.split(".");
  if (dollarsStr.length > 10) {
    throw new Error("AUD amount exceeds supported safe integer ceiling.");
  }

  const dollars = Number(dollarsStr);
  const cents = Number(centsStr.padEnd(2, "0"));
  const totalCents = dollars * 100 + cents;

  if (
    !Number.isSafeInteger(totalCents) ||
    totalCents <= 0 ||
    totalCents > MAX_INVOICE_AUD_CENTS
  ) {
    throw new Error(
      `AUD amount must be between A$0.01 and ${formatCentsToAud(MAX_INVOICE_AUD_CENTS, true)}.`
    );
  }
  return totalCents;
}

/**
 * Formats integer AUD cents into exact "1234.56" string (never uses floating-point division).
 */
export function formatCentsToAud(cents: number, withSymbol = false): string {
  if (!Number.isSafeInteger(cents)) {
    throw new Error("Amount in cents must be a safe integer.");
  }
  const sign = cents < 0 ? "-" : "";
  const abs = Math.abs(cents);
  const whole = Math.floor(abs / 100);
  const rem = String(abs % 100).padStart(2, "0");
  const formattedWhole = withSymbol
    ? whole.toLocaleString("en-AU")
    : String(whole);
  return `${sign}${withSymbol ? "A$" : ""}${formattedWhole}.${rem}`;
}

/**
 * Evaluates an invoice draft against built-in checklist rules based on cited ATO tax invoice guidance
 * (https://www.ato.gov.au/businesses-and-organisations/gst-excise-and-indirect-taxes/gst/tax-invoices).
 * Note: This MVP models single-line wholly taxable (10% GST) or non-GST invoices only and is not ATO-endorsed advice.
 */
export function evaluateAtoInvoice(
  input: AtoInvoiceInput
): AtoInvoiceEvaluation {
  const warnings: AtoRuleMessage<AtoWarningCode>[] = [];
  const blockers: AtoRuleMessage<AtoBlockerCode>[] = [];

  const amountIsValid =
    Number.isSafeInteger(input.totalAudCents) &&
    input.totalAudCents > 0 &&
    input.totalAudCents <= MAX_INVOICE_AUD_CENTS;

  if (!amountIsValid) {
    blockers.push({
      code: "INVALID_AMOUNT",
      message: `Invoice total must be a safe positive integer between 1 and ${MAX_INVOICE_AUD_CENTS} AUD cents.`,
    });
  }

  const trimmedInvoiceNo = (input.invoiceNo ?? "").trim();
  const trimmedSupplierName = (input.supplierName ?? "").trim();
  const trimmedDescription = (input.description ?? "").trim();
  if (
    trimmedInvoiceNo.length === 0 ||
    trimmedInvoiceNo.length > 64 ||
    trimmedSupplierName.length === 0 ||
    trimmedSupplierName.length > 160 ||
    trimmedDescription.length === 0 ||
    trimmedDescription.length > 240
  ) {
    blockers.push({
      code: "MISSING_INVOICE_IDENTITY",
      message:
        "Invoice number (1-64 chars), supplier name (1-160 chars), and supply description (1-240 chars) are required.",
    });
  }

  const safeTotalCents = amountIsValid ? input.totalAudCents : 0;

  // Supplier ABN format check
  const rawSupplierAbn = (input.supplierAbn ?? "").trim();
  const supplierCheck = validateAbn(rawSupplierAbn);
  const supplierAbnProvided = supplierCheck.normalized.length > 0;
  if (supplierAbnProvided && !supplierCheck.valid) {
    blockers.push({
      code: "INVALID_SUPPLIER_ABN",
      message: `Supplier ABN format check failed: ${supplierCheck.reason}`,
    });
  }

  // Buyer ABN format check
  const rawBuyerAbn = (input.buyerAbn ?? "").trim();
  const buyerCheck = validateAbn(rawBuyerAbn);
  const buyerAbnProvided = buyerCheck.normalized.length > 0;
  if (buyerAbnProvided && !buyerCheck.valid) {
    blockers.push({
      code: "INVALID_BUYER_ABN",
      message: `Buyer ABN format check failed: ${buyerCheck.reason}`,
    });
  }

  // Checklist Rule 1 & Rule 2: 1/11 GST split (for wholly taxable supplies) vs non-GST header downgrade
  let gstCents = 0;
  let subtotalExclGstCents = safeTotalCents;
  let documentTitle: InvoiceDocumentTitle;
  let taxInvoiceRequired = false;

  if (!input.gstRegistered) {
    documentTitle = "INVOICE (No GST Charged)";
    gstCents = 0;
    subtotalExclGstCents = safeTotalCents;
    warnings.push({
      code: "NON_GST_TITLE_DOWNGRADED",
      message:
        "Supplier marked as not GST-registered: header set to 'INVOICE (No GST Charged)' with A$0.00 GST based on ATO invoicing guidance.",
    });
  } else {
    gstCents = Math.round(safeTotalCents / 11);
    subtotalExclGstCents = safeTotalCents - gstCents;
    if (safeTotalCents > ATO_TAX_INVOICE_THRESHOLD_CENTS) {
      documentTitle = "TAX INVOICE";
      taxInvoiceRequired = true;
    } else {
      documentTitle = "GST RECEIPT (<= A$82.50)";
      taxInvoiceRequired = false;
      warnings.push({
        code: "LOW_VALUE_TAX_INVOICE_OPTIONAL",
        message:
          "Taxable supply is A$82.50 or less (incl. GST): under ATO guidance a full tax invoice is generally not required unless requested.",
      });
    }
  }

  // Tax invoices above A$82.50 (incl. GST) require displaying the supplier's 11-digit ABN
  if (taxInvoiceRequired && !supplierCheck.valid) {
    blockers.push({
      code: "SUPPLIER_ABN_REQUIRED_FOR_TAX_INVOICE",
      message:
        "Tax invoices above A$82.50 (incl. GST) require a valid 11-digit Supplier ABN.",
    });
  }

  // Checklist Rule 3: Potential No-ABN 47% Withholding Risk (> A$75.00 excl. GST without valid Supplier ABN)
  let withholdingWarningTriggered = false;
  let estimatedWithholdingCents = 0;
  if (
    !supplierCheck.valid &&
    subtotalExclGstCents > ATO_NO_ABN_WITHHOLDING_THRESHOLD_CENTS
  ) {
    withholdingWarningTriggered = true;
    estimatedWithholdingCents = Math.round(
      (safeTotalCents * ATO_NO_ABN_WITHHOLDING_RATE_PERCENT) / 100
    );
    warnings.push({
      code: "NO_ABN_WITHHOLDING_WARNING",
      message: `Potential No-ABN withholding risk (> A$75.00 excl. GST): without a valid Supplier ABN, business payers may need to withhold 47% (${formatCentsToAud(
        estimatedWithholdingCents,
        true
      )}) unless an exemption applies — verify exemptions under ATO guidance.`,
    });
  }

  // Checklist Rule 4: >= A$1,000.00 (incl. GST) tax invoice buyer identity / ABN prompt
  const buyerIdentityRequired =
    input.gstRegistered && safeTotalCents >= ATO_BUYER_IDENTITY_THRESHOLD_CENTS;
  const hasBuyerName = (input.buyerName ?? "").trim().length >= 2;
  if (buyerIdentityRequired && !hasBuyerName && !buyerCheck.valid) {
    blockers.push({
      code: "BUYER_IDENTITY_REQUIRED_OVER_1000",
      message:
        "Tax invoices of A$1,000.00 or more (incl. GST) require the buyer's identity or valid 11-digit Buyer ABN before generating a payment QR.",
    });
  }

  // Token conversion & 15-minute quote lock
  const tokenConfig = getTokenConfig(input.network, input.tokenSymbol);
  const rawRate = input.audToTokenRate ?? tokenConfig.defaultAudToTokenRate;
  let normalizedRate = tokenConfig.defaultAudToTokenRate;
  let expectedBaseUnits = 0n;

  const U64_MAX = 18_446_744_073_709_551_615n;
  try {
    if (rawRate.trim().length > 24) {
      throw new Error("Exchange rate string exceeds 24 characters.");
    }
    normalizedRate = parseDecimalRate(rawRate).normalized;
    if (safeTotalCents > 0) {
      expectedBaseUnits = computeExpectedBaseUnits(
        safeTotalCents,
        normalizedRate,
        tokenConfig.decimals
      );
      if (expectedBaseUnits > U64_MAX) {
        expectedBaseUnits = 0n;
        blockers.push({
          code: "EXCEEDS_U64_LIMIT",
          message:
            "Quoted token amount exceeds Solana u64 maximum (18446744073709551615 base units).",
        });
      }
    }
  } catch (err) {
    blockers.push({
      code: "INVALID_RATE",
      message:
        err instanceof Error ? err.message : "Invalid AUD-to-token quote rate.",
    });
  }

  const nowMs = input.nowMs ?? Date.now();
  const ttlMs = input.quoteTtlMs ?? DEFAULT_QUOTE_TTL_MS;
  const quotedAt = new Date(nowMs).toISOString();
  const expiresAt = new Date(nowMs + ttlMs).toISOString();

  // Non-GST-registered suppliers map to 'BAS Excluded' in Xero AU (distinct from GST-registered 'GST Free Income')
  const xeroTaxType: XeroTaxType = input.gstRegistered
    ? "GST on Income"
    : "BAS Excluded";

  return {
    canIssue: blockers.length === 0,
    documentTitle,
    taxInvoiceRequired,
    buyerIdentityRequired,
    gstRegistered: input.gstRegistered,
    supplierAbnValid: supplierCheck.valid,
    normalizedSupplierAbn: supplierCheck.valid ? supplierCheck.normalized : "",
    formattedSupplierAbn: supplierCheck.valid ? supplierCheck.formatted : "",
    buyerAbnValid: buyerCheck.valid,
    normalizedBuyerAbn: buyerCheck.valid ? buyerCheck.normalized : "",
    formattedBuyerAbn: buyerCheck.valid ? buyerCheck.formatted : "",
    totalAudCents: safeTotalCents,
    gstCents,
    subtotalExclGstCents,
    withholdingWarningTriggered,
    estimatedWithholdingCents,
    xeroTaxType,
    network: input.network,
    tokenSymbol: input.tokenSymbol,
    tokenDecimals: tokenConfig.decimals,
    audToTokenRate: normalizedRate,
    rateSource: input.rateSource ?? "REFERENCE_SNAPSHOT",
    expectedBaseUnits,
    expectedTokenAmountFormatted:
      expectedBaseUnits > 0n
        ? formatBaseUnits(
            expectedBaseUnits,
            tokenConfig.decimals,
            tokenConfig.decimals === 6 ? 2 : 4
          )
        : "0",
    quotedAt,
    expiresAt,
    warnings,
    warningCodes: warnings.map((w) => w.code),
    blockers,
    blockerCodes: blockers.map((b) => b.code),
  };
}
