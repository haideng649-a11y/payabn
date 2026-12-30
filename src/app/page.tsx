"use client";

import React, {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  AbrLookupResult,
  PUBLIC_SAMPLE_ABNS,
  formatAbn,
  validateAbn,
} from "@/lib/abn";
import {
  evaluateAtoInvoice,
  formatCentsToAud,
  parseAudToCents,
} from "@/lib/ato-rules";
import {
  DEMO_ONLY_DEVNET_RECIPIENTS,
  DEVNET_PROOF_FIXTURES,
  DevnetProofFixture,
} from "@/lib/demo-fixtures";
import {
  DEVNET_WATERMARK_TEXT,
  ExportableInvoiceRecord,
  generateXeroAuCsv,
} from "@/lib/export";
import { buildInvoiceMemo, computeInvoiceFingerprint } from "@/lib/memo";
import {
  buildSolanaPayUrl,
  generateInvoiceReference,
  generateSolanaPayQrDataUrl,
  isValidSolanaAddress,
  validateRecipientForNetwork,
} from "@/lib/solana-pay";
import {
  PaymentVerificationReport,
  VerificationStatus,
} from "@/lib/solana-verifier";
import {
  SolanaNetwork,
  TokenSymbol,
  getExplorerTxUrl,
  getSolscanTxUrl,
  getTokenConfig,
  getTokensForNetwork,
} from "@/lib/tokens";

const LOCAL_STORAGE_KEY = "payabn_local_ledger_v2";
const MAX_LEDGER_IMPORT_BYTES = 512 * 1024; // 512 KB limit (P0-06.5)

const VALID_STATUSES: ReadonlySet<string> = new Set([
  "VERIFIED_PAID",
  "FAILED_TX",
  "NOT_FINALIZED",
  "INSUFFICIENT_EVIDENCE",
  "REFERENCE_UNBOUND",
  "WRONG_RECIPIENT",
  "WRONG_MINT",
  "UNDERPAID",
  "OVERPAID",
  "MEMO_MISMATCH",
  "EXPIRED",
  "UNPAID",
]);

interface StoredLedgerItem {
  id: string;
  savedAtIso: string;
  invoiceNo: string;
  documentTitle: string;
  supplierName: string;
  supplierAbn: string;
  gstRegistered: boolean;
  buyerName: string;
  buyerAbn: string;
  description: string;
  totalAudCents: number;
  gstCents: number;
  subtotalExclGstCents: number;
  network: SolanaNetwork;
  tokenSymbol: TokenSymbol;
  audToTokenRate: string;
  expectedBaseUnits: string;
  expectedTokenFormatted: string;
  recipient: string;
  reference: string;
  memo: string;
  quotedAt: string;
  expiresAt: string;
  status: VerificationStatus;
  txSignature: string | null;
}

interface BoundVerificationState {
  fingerprint: string;
  report: PaymentVerificationReport;
  scanIncomplete: boolean;
  scanNotice?: string;
}

function validateLedgerImportSchema(raw: unknown): StoredLedgerItem[] {
  if (!Array.isArray(raw) || raw.length > 500) {
    throw new Error(
      "Ledger backup must be a JSON array containing at most 500 records."
    );
  }

  return raw.map((entry, idx) => {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) {
      throw new Error(`Invalid object at ledger index ${idx}.`);
    }
    const obj = entry as Record<string, unknown>;
    const reqStr = (key: string, maxLen = 256): string => {
      const v = obj[key];
      if (typeof v !== "string" || v.length > maxLen) {
        throw new Error(`Invalid string field '${key}' at index ${idx}.`);
      }
      return v;
    };
    const reqInt = (key: string): number => {
      const v = obj[key];
      if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) {
        throw new Error(`Invalid integer field '${key}' at index ${idx}.`);
      }
      return v;
    };

    const network = obj.network;
    if (network !== "devnet" && network !== "mainnet") {
      throw new Error(`Invalid network at index ${idx}.`);
    }
    const tokenSymbol = obj.tokenSymbol;
    if (
      tokenSymbol !== "AUDD" &&
      tokenSymbol !== "USDG" &&
      tokenSymbol !== "USDC" &&
      tokenSymbol !== "SOL"
    ) {
      throw new Error(`Invalid tokenSymbol at index ${idx}.`);
    }
    const status = obj.status;
    if (typeof status !== "string" || !VALID_STATUSES.has(status)) {
      throw new Error(`Invalid verification status at index ${idx}.`);
    }
    if (typeof obj.gstRegistered !== "boolean") {
      throw new Error(`Invalid gstRegistered flag at index ${idx}.`);
    }
    const txSig = obj.txSignature;
    if (
      txSig !== null &&
      (typeof txSig !== "string" || txSig.length > 128)
    ) {
      throw new Error(`Invalid txSignature at index ${idx}.`);
    }

    return {
      id: reqStr("id", 128),
      savedAtIso: reqStr("savedAtIso", 64),
      invoiceNo: reqStr("invoiceNo", 64),
      documentTitle: reqStr("documentTitle", 64),
      supplierName: reqStr("supplierName", 160),
      supplierAbn: reqStr("supplierAbn", 32),
      gstRegistered: obj.gstRegistered,
      buyerName: reqStr("buyerName", 160),
      buyerAbn: reqStr("buyerAbn", 32),
      description: reqStr("description", 300),
      totalAudCents: reqInt("totalAudCents"),
      gstCents: reqInt("gstCents"),
      subtotalExclGstCents: reqInt("subtotalExclGstCents"),
      network,
      tokenSymbol,
      audToTokenRate: reqStr("audToTokenRate", 32),
      expectedBaseUnits: reqStr("expectedBaseUnits", 32),
      expectedTokenFormatted: reqStr("expectedTokenFormatted", 64),
      recipient: reqStr("recipient", 64),
      reference: reqStr("reference", 64),
      memo: reqStr("memo", 180),
      quotedAt: reqStr("quotedAt", 64),
      expiresAt: reqStr("expiresAt", 64),
      status: status as VerificationStatus,
      txSignature: txSig,
    };
  });
}

function statusBadgeStyle(status: VerificationStatus): {
  bg: string;
  border: string;
  text: string;
  dot: string;
} {
  switch (status) {
    case "VERIFIED_PAID":
      return {
        bg: "bg-emerald-50",
        border: "border-emerald-300",
        text: "text-emerald-900",
        dot: "bg-emerald-500",
      };
    case "UNDERPAID":
    case "OVERPAID":
    case "EXPIRED":
    case "NOT_FINALIZED":
    case "INSUFFICIENT_EVIDENCE":
      return {
        bg: "bg-amber-50",
        border: "border-amber-300",
        text: "text-amber-900",
        dot: "bg-amber-500",
      };
    case "UNPAID":
      return {
        bg: "bg-slate-100",
        border: "border-slate-300",
        text: "text-slate-700",
        dot: "bg-slate-400",
      };
    default:
      return {
        bg: "bg-rose-50",
        border: "border-rose-300",
        text: "text-rose-900",
        dot: "bg-rose-500",
      };
  }
}

function triggerBrowserDownload(
  filename: string,
  content: string,
  mimeType: string
) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

export default function PayAbnWorkbenchPage() {
  // ==================== 1. READ-ONLY DEVNET DEMO DRAWER STATE (Isolated from Form, P0-01.5) ====================
  const [demoSelectedFixture, setDemoSelectedFixture] =
    useState<DevnetProofFixture | null>(null);
  const [demoVerifying, setDemoVerifying] = useState<boolean>(false);
  const [demoError, setDemoError] = useState<string | null>(null);
  const [demoReport, setDemoReport] =
    useState<PaymentVerificationReport | null>(null);

  // ==================== 2. USER INVOICE BUILDER STATE (Never Overwritten by Demo Bar) ====================
  const [network, setNetwork] = useState<SolanaNetwork>("devnet");
  const [invoiceNo, setInvoiceNo] = useState<string>("INV-2026-0001");
  const [supplierName, setSupplierName] = useState<string>(
    "Example Australian Studio Pty Ltd"
  );
  const [supplierAbn, setSupplierAbn] = useState<string>("59 116 151 136");
  const [gstRegistered, setGstRegistered] = useState<boolean>(true);
  const [buyerName, setBuyerName] = useState<string>(
    "Example Counterparty Pty Ltd"
  );
  const [buyerAbn, setBuyerAbn] = useState<string>("");
  const [description, setDescription] = useState<string>(
    "Software Integration Services"
  );
  const [amountAudInput, setAmountAudInput] = useState<string>("110.00");
  const [tokenSymbol, setTokenSymbol] = useState<TokenSymbol>("USDC");
  const [audToTokenRate, setAudToTokenRate] = useState<string>("0.65");
  const [rateSource, setRateSource] = useState<
    "REFERENCE_SNAPSHOT" | "MANUAL_OVERRIDE"
  >("REFERENCE_SNAPSHOT");

  // P0-01: Default recipientWallet is ALWAYS "" (empty string) — never pre-filled with keyless demo address!
  const [recipientWallet, setRecipientWallet] = useState<string>("");
  const [mainnetKeyControlConfirmed, setMainnetKeyControlConfirmed] =
    useState<boolean>(false);

  // Quote clock & ephemeral reference
  const [quoteTimestampMs, setQuoteTimestampMs] = useState<number>(() =>
    Date.parse("2026-12-29T09:00:00.000Z")
  );
  const [referencePubkey, setReferencePubkey] = useState<string>("");
  const [countdownSec, setCountdownSec] = useState<number>(900);
  const [qrDataUrl, setQrDataUrl] = useState<string>("");
  const [noticeBanner, setNoticeBanner] = useState<string | null>(null);

  // ABR Lookup State
  const [abrLoading, setAbrLoading] = useState<boolean>(false);
  const [abrResult, setAbrResult] = useState<AbrLookupResult | null>(null);

  // Snapshot-Bound On-Chain Verification State + Async Race Guards (P0-06.1 & P0-06.2)
  const [manualSignature, setManualSignature] = useState<string>("");
  const [verifying, setVerifying] = useState<boolean>(false);
  const [verifyError, setVerifyError] = useState<string | null>(null);
  const [boundVerification, setBoundVerification] =
    useState<BoundVerificationState | null>(null);
  const [autoPollReference, setAutoPollReference] = useState<boolean>(false);
  const verifyReqIdRef = useRef<number>(0);
  const verifyAbortRef = useRef<AbortController | null>(null);

  // Print Modal & Local Ledger State
  const [showPrintModal, setShowPrintModal] = useState<boolean>(false);
  const [ledger, setLedger] = useState<StoredLedgerItem[]>([]);
  const [ledgerAlert, setLedgerAlert] = useState<string | null>(null);

  useEffect(() => {
    setQuoteTimestampMs(Date.now());
    setReferencePubkey(generateInvoiceReference());

    try {
      const saved = window.localStorage.getItem(LOCAL_STORAGE_KEY);
      if (saved) {
        const parsed = validateLedgerImportSchema(JSON.parse(saved));
        setLedger(parsed);
      }
    } catch {
      // Ignore invalid stored payload
    }
  }, []);

  const persistLedger = useCallback((nextItems: StoredLedgerItem[]) => {
    setLedger(nextItems);
    try {
      window.localStorage.setItem(LOCAL_STORAGE_KEY, JSON.stringify(nextItems));
    } catch {
      setLedgerAlert("Browser localStorage quota exceeded; export JSON backup.");
    }
  }, []);

  const abrReqIdRef = useRef<number>(0);
  const abrAbortRef = useRef<AbortController | null>(null);

  const cancelPendingAbrLookup = useCallback(() => {
    abrReqIdRef.current += 1;
    abrAbortRef.current?.abort();
    abrAbortRef.current = null;
    setAbrLoading(false);
  }, []);

  // Clear stale live ABR state and abort any in-flight lookup whenever supplierAbn changes (including presets)
  const prevSupplierAbnRef = useRef<string>(supplierAbn);
  useEffect(() => {
    if (prevSupplierAbnRef.current !== supplierAbn) {
      prevSupplierAbnRef.current = supplierAbn;
      cancelPendingAbrLookup();
      setAbrResult(null);
    }
  }, [supplierAbn, cancelPendingAbrLookup]);

  const cancelPendingVerification = useCallback(() => {
    verifyReqIdRef.current += 1;
    verifyAbortRef.current?.abort();
    verifyAbortRef.current = null;
    setVerifying(false);
  }, []);

  // P0-01.2: Network switch forcibly clears recipient (especially demo addresses), QR, old reference, and verification state
  const handleNetworkSwitch = (nextNet: SolanaNetwork) => {
    cancelPendingVerification();
    setNetwork(nextNet);
    setRecipientWallet("");
    setMainnetKeyControlConfirmed(false);
    setQrDataUrl("");
    setReferencePubkey(generateInvoiceReference());
    setQuoteTimestampMs(Date.now());
    setBoundVerification(null);
    setVerifyError(null);
    setManualSignature("");

    if (nextNet === "devnet" && tokenSymbol === "AUDD") {
      setTokenSymbol("USDC");
      setAudToTokenRate(getTokenConfig("devnet", "USDC").defaultAudToTokenRate);
      setNoticeBanner(
        "Switched to Devnet: recipient cleared and asset set to Devnet USDC (AUDD is Mainnet-only)."
      );
    } else if (nextNet === "mainnet") {
      setNoticeBanner(
        "Switched to Mainnet: enter your own self-custodied Solana recipient wallet and confirm private-key control before generating a payment QR."
      );
    } else {
      setNoticeBanner(null);
    }
  };

  const handleTokenChange = (nextSymbol: TokenSymbol) => {
    cancelPendingVerification();
    setTokenSymbol(nextSymbol);
    const cfg = getTokenConfig(network, nextSymbol);
    setAudToTokenRate(cfg.defaultAudToTokenRate);
    setRateSource("REFERENCE_SNAPSHOT");
    setQuoteTimestampMs(Date.now());
    setReferencePubkey(generateInvoiceReference());
    setBoundVerification(null);
  };

  const refreshQuoteAndReference = useCallback(() => {
    cancelPendingVerification();
    setQuoteTimestampMs(Date.now());
    setReferencePubkey(generateInvoiceReference());
    setBoundVerification(null);
    setVerifyError(null);
  }, [cancelPendingVerification]);

  const availableTokens = useMemo(
    () => getTokensForNetwork(network),
    [network]
  );

  const parsedAmount = useMemo(() => {
    try {
      return { cents: parseAudToCents(amountAudInput), error: null };
    } catch (err) {
      return {
        cents: 0,
        error: err instanceof Error ? err.message : "Invalid AUD amount",
      };
    }
  }, [amountAudInput]);

  const atoEval = useMemo(() => {
    return evaluateAtoInvoice({
      invoiceNo: invoiceNo || "INV-DRAFT",
      supplierName: supplierName || "Merchant",
      supplierAbn,
      gstRegistered,
      buyerName,
      buyerAbn,
      description: description || "Goods / Services",
      totalAudCents: parsedAmount.cents > 0 ? parsedAmount.cents : 0,
      network,
      tokenSymbol,
      audToTokenRate,
      rateSource,
      nowMs: quoteTimestampMs,
    });
  }, [
    invoiceNo,
    supplierName,
    supplierAbn,
    gstRegistered,
    buyerName,
    buyerAbn,
    description,
    parsedAmount.cents,
    network,
    tokenSymbol,
    audToTokenRate,
    rateSource,
    quoteTimestampMs,
  ]);

  const expectedMemo = useMemo(() => {
    if (atoEval.totalAudCents <= 0 || atoEval.expectedBaseUnits <= 0n) {
      return "";
    }
    try {
      return buildInvoiceMemo({
        abn: atoEval.normalizedSupplierAbn,
        invoiceNo: invoiceNo || "INV-DRAFT",
        totalAudCents: atoEval.totalAudCents,
        gstCents: atoEval.gstCents,
        tokenSymbol: atoEval.tokenSymbol,
        expectedBaseUnits: atoEval.expectedBaseUnits,
        issuedAtIso: atoEval.quotedAt,
      });
    } catch {
      return "";
    }
  }, [atoEval, invoiceNo]);

  // P0-01: Network-aware recipient safety validation
  const recipientCheck = useMemo(
    () => validateRecipientForNetwork(recipientWallet, network),
    [recipientWallet, network]
  );

  const mainnetKeyGatePassed =
    network !== "mainnet" || mainnetKeyControlConfirmed;

  // P0-06.1: Deterministic invoice snapshot fingerprint covering all payment & export-visible identity fields
  const currentInvoiceFingerprint = useMemo(
    () =>
      computeInvoiceFingerprint({
        network,
        invoiceNo,
        recipient: recipientWallet,
        tokenSymbol,
        expectedBaseUnits: atoEval.expectedBaseUnits.toString(),
        reference: referencePubkey,
        expectedMemo,
        totalAudCents: atoEval.totalAudCents,
        gstCents: atoEval.gstCents,
        supplierName,
        supplierAbn,
        gstRegistered,
        buyerName,
        buyerAbn,
        description,
        audToTokenRate: atoEval.audToTokenRate,
        issuedDateIso: atoEval.quotedAt,
      }),
    [
      network,
      invoiceNo,
      recipientWallet,
      tokenSymbol,
      atoEval.expectedBaseUnits,
      atoEval.totalAudCents,
      atoEval.gstCents,
      atoEval.audToTokenRate,
      atoEval.quotedAt,
      referencePubkey,
      expectedMemo,
      supplierName,
      supplierAbn,
      gstRegistered,
      buyerName,
      buyerAbn,
      description,
    ]
  );

  // P0-06.2: Unconditionally cancel any pending verification request and clear boundVerification on EVERY fingerprint change
  const prevFingerprintRef = useRef<string>(currentInvoiceFingerprint);
  useEffect(() => {
    if (prevFingerprintRef.current !== currentInvoiceFingerprint) {
      prevFingerprintRef.current = currentInvoiceFingerprint;
      cancelPendingVerification();
      setBoundVerification(null);
      setVerifyError(null);
    }
  }, [currentInvoiceFingerprint, cancelPendingVerification]);

  const activeVerificationReport: PaymentVerificationReport | null =
    boundVerification?.fingerprint === currentInvoiceFingerprint
      ? boundVerification.report
      : null;

  const isQuoteExpired = countdownSec <= 0;

  // Build Solana Pay URL ONLY when all checklist rules, recipient safety, Mainnet key confirmation, and 15m quote window pass
  const solanaPayUrl = useMemo(() => {
    if (
      !atoEval.canIssue ||
      !recipientCheck.valid ||
      !mainnetKeyGatePassed ||
      isQuoteExpired ||
      !isValidSolanaAddress(referencePubkey) ||
      atoEval.expectedBaseUnits <= 0n
    ) {
      return "";
    }
    try {
      return buildSolanaPayUrl({
        network,
        recipient: recipientCheck.normalized,
        tokenSymbol,
        expectedBaseUnits: atoEval.expectedBaseUnits,
        reference: referencePubkey,
        label: supplierName.trim() || "PayABN Merchant",
        message: `${atoEval.documentTitle} ${invoiceNo.trim()} (${formatCentsToAud(
          atoEval.totalAudCents,
          true
        )})`,
        memo: expectedMemo,
      });
    } catch {
      return "";
    }
  }, [
    atoEval,
    recipientCheck,
    mainnetKeyGatePassed,
    isQuoteExpired,
    referencePubkey,
    network,
    tokenSymbol,
    supplierName,
    invoiceNo,
    expectedMemo,
  ]);

  useEffect(() => {
    let cancelled = false;
    if (!solanaPayUrl) {
      setQrDataUrl("");
      return;
    }
    generateSolanaPayQrDataUrl(solanaPayUrl)
      .then((url) => {
        if (!cancelled) {
          setQrDataUrl(url);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setQrDataUrl("");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [solanaPayUrl]);

  // 15-minute live countdown timer
  useEffect(() => {
    const updateTimer = () => {
      const rem = Math.max(
        0,
        Math.floor((Date.parse(atoEval.expiresAt) - Date.now()) / 1000)
      );
      setCountdownSec(rem);
    };
    updateTimer();
    const id = window.setInterval(updateTimer, 1000);
    return () => window.clearInterval(id);
  }, [atoEval.expiresAt]);

  // Apply Left-Column Checklist Presets (NEVER injects keyless demo address on Mainnet, P0-01)
  const applyInvoicePreset = (
    preset: "gst_audd" | "nogst_usdc" | "high_value_lock" | "no_abn_withholding"
  ) => {
    cancelPendingVerification();
    setBoundVerification(null);
    setVerifyError(null);
    setQuoteTimestampMs(Date.now());
    setReferencePubkey(generateInvoiceReference());
    setMainnetKeyControlConfirmed(false);
    setQrDataUrl("");

    if (preset === "gst_audd") {
      setNetwork("mainnet");
      setRecipientWallet(""); // P0-01: Force empty recipient on Mainnet preset!
      setTokenSymbol("AUDD");
      setAudToTokenRate("1.00");
      setRateSource("REFERENCE_SNAPSHOT");
      setInvoiceNo("INV-AUDD-110");
      setSupplierName("AUDC Ecosystem Merchant Pty Ltd (Sample)");
      setSupplierAbn("59 116 151 136");
      setGstRegistered(true);
      setBuyerName("Sydney Retail Partners Pty Ltd");
      setBuyerAbn("");
      setDescription("SOLAUDD Merchant POS Integration");
      setAmountAudInput("110.00");
      setNoticeBanner(
        "Mainnet AUDD preset loaded (1/11 GST = A$10.00). Enter your own Mainnet recipient wallet and tick the key-control confirmation box to generate a QR."
      );
    } else if (preset === "nogst_usdc") {
      setNetwork("devnet");
      if (DEMO_ONLY_DEVNET_RECIPIENTS.has(recipientWallet.trim())) {
        setRecipientWallet("");
      }
      setTokenSymbol("USDC");
      setAudToTokenRate("0.65");
      setRateSource("REFERENCE_SNAPSHOT");
      setInvoiceNo("INV-NOGST-500");
      setSupplierName("Sole Trader UX Designer");
      setSupplierAbn("48 123 123 124");
      setGstRegistered(false);
      setBuyerName("Operations Guild Pty Ltd");
      setBuyerAbn("");
      setDescription("UI Design Deliverables (Non-GST Registered)");
      setAmountAudInput("500.00");
      setNoticeBanner(
        "Non-GST supplier preset loaded: header set to 'INVOICE (No GST Charged)' and Xero 'BAS Excluded'."
      );
    } else if (preset === "high_value_lock") {
      setNetwork("devnet");
      setTokenSymbol("USDG");
      setAudToTokenRate("0.65");
      setRateSource("REFERENCE_SNAPSHOT");
      setInvoiceNo("INV-HIGH-1200");
      setSupplierName("Example Studio Pty Ltd");
      setSupplierAbn("59 116 151 136");
      setGstRegistered(true);
      setBuyerName("");
      setBuyerAbn("");
      setDescription("Token-2022 Treasury Setup (>= A$1,000 Gate)");
      setAmountAudInput("1200.00");
      setNoticeBanner(
        ">= A$1,000.00 tax invoice checklist rule active: QR generation blocked until Buyer Name or valid Buyer ABN is entered."
      );
    } else if (preset === "no_abn_withholding") {
      setNetwork("devnet");
      setTokenSymbol("SOL");
      setAudToTokenRate("0.0045");
      setRateSource("REFERENCE_SNAPSHOT");
      setInvoiceNo("INV-NOABN-200");
      setSupplierName("Unregistered Casual Contributor");
      setSupplierAbn("");
      setGstRegistered(false);
      setBuyerName("Australian Business Payer Pty Ltd");
      setBuyerAbn("");
      setDescription("Technical Documentation (> A$75 Excl. GST)");
      setAmountAudInput("200.00");
      setNoticeBanner(
        "Missing Supplier ABN above A$75.00 triggers the 47% potential No-ABN withholding risk indicator (verify exemptions under ATO guidance)."
      );
    }
  };

  // Live ABR Lookup Handler (uses POST to keep ABN out of URL logs; guards against race conditions & cancelled ABNs)
  const handleAbrLookup = async () => {
    cancelPendingAbrLookup();
    const reqId = ++abrReqIdRef.current;
    const controller = new AbortController();
    abrAbortRef.current = controller;
    setAbrLoading(true);
    setAbrResult(null);

    const queriedAbn = supplierAbn;
    try {
      const res = await fetch("/api/abn-lookup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ abn: queriedAbn }),
        signal: controller.signal,
      });
      const data = (await res.json()) as {
        ok: boolean;
        result?: AbrLookupResult;
      };
      if (reqId !== abrReqIdRef.current) {
        return;
      }
      if (data.ok && data.result) {
        setAbrResult(data.result);
        const isActive =
          data.result.abnStatus?.toLowerCase() === "active";
        if (
          data.result.source === "ABR_LIVE_API" &&
          isActive &&
          data.result.entityName
        ) {
          setSupplierName(data.result.entityName);
          if (typeof data.result.gstRegistered === "boolean") {
            setGstRegistered(data.result.gstRegistered);
          }
        }
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      // Fallback badge remains visible
    } finally {
      if (reqId === abrReqIdRef.current) {
        setAbrLoading(false);
      }
    }
  };

  // Isolated Read-Only Hero Bar Devnet Proof Runner (NEVER touches user form state, P0-01.5)
  const handleInspectDevnetFixture = async (fixture: DevnetProofFixture) => {
    setDemoSelectedFixture(fixture);
    setDemoVerifying(true);
    setDemoError(null);
    setDemoReport(null);

    try {
      const res = await fetch("/api/verify-tx", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          network: fixture.network,
          recipient: fixture.recipient,
          tokenSymbol: fixture.tokenSymbol,
          expectedBaseUnits: fixture.expectedBaseUnits,
          reference: fixture.reference,
          expectedMemo: fixture.expectedMemo,
          issuedAt: fixture.issuedAtIso,
          expiresAt: fixture.expiresAtIso,
          signature: fixture.signature,
        }),
      });
      const payload = (await res.json()) as {
        ok: boolean;
        report?: PaymentVerificationReport;
        error?: string;
      };
      if (!res.ok || !payload.ok || !payload.report) {
        setDemoError(payload.error ?? `HTTP ${res.status}`);
        return;
      }
      setDemoReport(payload.report);
    } catch (err) {
      setDemoError(
        err instanceof Error ? err.message : "Failed to query Devnet proof."
      );
    } finally {
      setDemoVerifying(false);
    }
  };

  // Active User Form RPC Verification (Snapshot-Bound + AbortController Race Guard, P0-06.1 & P0-06.2)
  const runActiveInvoiceVerification = useCallback(
    async (explicitSignature?: string) => {
      if (!recipientCheck.valid || atoEval.expectedBaseUnits <= 0n) {
        return;
      }

      verifyAbortRef.current?.abort();
      const controller = new AbortController();
      verifyAbortRef.current = controller;
      const reqId = ++verifyReqIdRef.current;
      const snapshotFingerprint = currentInvoiceFingerprint;

      setVerifying(true);
      setVerifyError(null);

      try {
        const res = await fetch("/api/verify-tx", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: controller.signal,
          body: JSON.stringify({
            network,
            recipient: recipientCheck.normalized,
            tokenSymbol,
            expectedBaseUnits: atoEval.expectedBaseUnits.toString(),
            reference: referencePubkey,
            expectedMemo: expectedMemo || undefined,
            issuedAt: atoEval.quotedAt,
            expiresAt: atoEval.expiresAt,
            signature: explicitSignature,
          }),
        });

        if (reqId !== verifyReqIdRef.current) {
          return;
        }

        const payload = (await res.json()) as {
          ok: boolean;
          report?: PaymentVerificationReport;
          scanIncomplete?: boolean;
          scanNotice?: string;
          error?: string;
        };

        if (reqId !== verifyReqIdRef.current) {
          return;
        }

        if (!res.ok || !payload.ok || !payload.report) {
          setVerifyError(
            payload.error ?? `Verification API returned HTTP ${res.status}`
          );
          return;
        }

        setBoundVerification({
          fingerprint: snapshotFingerprint,
          report: payload.report,
          scanIncomplete: Boolean(payload.scanIncomplete),
          scanNotice: payload.scanNotice,
        });
      } catch (err) {
        if (err instanceof DOMException && err.name === "AbortError") {
          return;
        }
        if (reqId === verifyReqIdRef.current) {
          setVerifyError(
            err instanceof Error
              ? err.message
              : "Network error calling /api/verify-tx"
          );
        }
      } finally {
        if (reqId === verifyReqIdRef.current) {
          setVerifying(false);
        }
      }
    },
    [
      recipientCheck,
      atoEval.expectedBaseUnits,
      atoEval.quotedAt,
      atoEval.expiresAt,
      currentInvoiceFingerprint,
      network,
      tokenSymbol,
      referencePubkey,
      expectedMemo,
    ]
  );

  // Optional 6s Reference Auto-Polling
  useEffect(() => {
    if (
      !autoPollReference ||
      !atoEval.canIssue ||
      !recipientCheck.valid ||
      isQuoteExpired
    ) {
      return;
    }
    const timer = window.setInterval(() => {
      void runActiveInvoiceVerification();
    }, 6000);
    return () => window.clearInterval(timer);
  }, [
    autoPollReference,
    atoEval.canIssue,
    recipientCheck.valid,
    isQuoteExpired,
    runActiveInvoiceVerification,
  ]);

  // P0-06.4: Strict Verified vs Draft/Unpaid Export Record Builder
  const isCurrentInvoiceVerifiedPaid =
    activeVerificationReport?.status === "VERIFIED_PAID" &&
    Boolean(activeVerificationReport.signature);

  const buildCurrentExportRecord = useCallback((): ExportableInvoiceRecord => {
    return {
      invoiceNo: invoiceNo.trim() || "INV-DRAFT",
      documentTitle: atoEval.documentTitle,
      supplierName: supplierName.trim() || "Australian Merchant",
      supplierAbnFormatted: atoEval.formattedSupplierAbn,
      gstRegistered: atoEval.gstRegistered,
      buyerName: buyerName.trim() || undefined,
      buyerAbnFormatted: atoEval.formattedBuyerAbn || undefined,
      description: description.trim() || "Services",
      issuedDateIso: atoEval.quotedAt,
      dueDateIso: atoEval.quotedAt,
      totalAudCents: atoEval.totalAudCents,
      gstCents: atoEval.gstCents,
      subtotalExclGstCents: atoEval.subtotalExclGstCents,
      xeroTaxType: atoEval.xeroTaxType,
      network,
      tokenSymbol,
      quotedTokenAmountFormatted: atoEval.expectedTokenAmountFormatted,
      audToTokenRate: atoEval.audToTokenRate,
      memoCommitment: expectedMemo,
      recipientWallet: recipientWallet.trim() || "UNSET",
      isVerifiedPaid: isCurrentInvoiceVerifiedPaid,
      verifiedTxSignature: isCurrentInvoiceVerifiedPaid
        ? activeVerificationReport?.signature
        : null,
    };
  }, [
    invoiceNo,
    atoEval,
    supplierName,
    buyerName,
    description,
    network,
    tokenSymbol,
    expectedMemo,
    recipientWallet,
    isCurrentInvoiceVerifiedPaid,
    activeVerificationReport?.signature,
  ]);

  const handleDownloadXeroCsv = () => {
    try {
      const rec = buildCurrentExportRecord();
      const csv = generateXeroAuCsv([rec]);
      const prefix = rec.isVerifiedPaid ? "Verified" : "DRAFT_UNPAID";
      const netTag = rec.network === "devnet" ? "DEVNET_TEST_" : "";
      triggerBrowserDownload(
        `PayABN_Xero_${netTag}${prefix}_${rec.invoiceNo}.csv`,
        csv,
        "text/csv;charset=utf-8;"
      );
    } catch (err) {
      setVerifyError(
        err instanceof Error ? err.message : "Failed to generate CSV."
      );
    }
  };

  // P0-05.6: Duplicate txSignature anti-double-booking guard in local ledger
  const handleSaveToLedger = () => {
    setLedgerAlert(null);
    const sig = activeVerificationReport?.signature ?? null;
    const cleanInvoiceNo = invoiceNo.trim() || "INV-DRAFT";

    if (sig) {
      const existingConflict = ledger.find(
        (entry) =>
          entry.txSignature === sig &&
          entry.network === network &&
          entry.invoiceNo !== cleanInvoiceNo
      );
      if (existingConflict) {
        setLedgerAlert(
          `Duplicate Settlement Blocked: Transaction signature ${sig.slice(
            0,
            10
          )}... is already recorded against invoice '${existingConflict.invoiceNo}' on ${network}.`
        );
        return;
      }
    }

    const item: StoredLedgerItem = {
      id: `${cleanInvoiceNo}-${Date.now()}`,
      savedAtIso: new Date().toISOString(),
      invoiceNo: cleanInvoiceNo,
      documentTitle: atoEval.documentTitle,
      supplierName,
      supplierAbn: atoEval.formattedSupplierAbn,
      gstRegistered,
      buyerName,
      buyerAbn: atoEval.formattedBuyerAbn,
      description,
      totalAudCents: atoEval.totalAudCents,
      gstCents: atoEval.gstCents,
      subtotalExclGstCents: atoEval.subtotalExclGstCents,
      network,
      tokenSymbol,
      audToTokenRate: atoEval.audToTokenRate,
      expectedBaseUnits: atoEval.expectedBaseUnits.toString(),
      expectedTokenFormatted: atoEval.expectedTokenAmountFormatted,
      recipient: recipientWallet.trim(),
      reference: referencePubkey,
      memo: expectedMemo,
      quotedAt: atoEval.quotedAt,
      expiresAt: atoEval.expiresAt,
      status: activeVerificationReport?.status ?? "UNPAID",
      txSignature: sig,
    };
    persistLedger([item, ...ledger.slice(0, 99)]);
  };

  const handleExportLedgerJson = () => {
    triggerBrowserDownload(
      `PayABN_Ledger_Backup_${new Date().toISOString().slice(0, 10)}.json`,
      JSON.stringify(ledger, null, 2),
      "application/json;charset=utf-8;"
    );
  };

  // P0-06.5: Strict 512 KB size limit + schema validation on imported JSON
  const handleImportLedgerJson = (e: React.ChangeEvent<HTMLInputElement>) => {
    setLedgerAlert(null);
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > MAX_LEDGER_IMPORT_BYTES) {
      setLedgerAlert(
        "Import rejected: JSON backup exceeds maximum allowed size (512 KB)."
      );
      e.target.value = "";
      return;
    }

    const reader = new FileReader();
    reader.onload = () => {
      try {
        const raw = JSON.parse(String(reader.result));
        const validated = validateLedgerImportSchema(raw);
        // Never trust imported VERIFIED_PAID claims without live on-chain re-verification,
        // and merge with existing ledger while blocking duplicate (network, txSignature) across different invoices.
        const existingSigMap = new Map<string, string>();
        for (const item of ledger) {
          if (item.txSignature) {
            existingSigMap.set(`${item.network}:${item.txSignature}`, item.invoiceNo);
          }
        }
        const sanitizedImported: StoredLedgerItem[] = [];
        let skippedConflicts = 0;
        let downgradedVerified = 0;

        for (const entry of validated) {
          if (entry.txSignature) {
            const sigKey = `${entry.network}:${entry.txSignature}`;
            const conflictInv = existingSigMap.get(sigKey);
            if (conflictInv && conflictInv !== entry.invoiceNo) {
              skippedConflicts += 1;
              continue;
            }
            existingSigMap.set(sigKey, entry.invoiceNo);
          }
          if (entry.status === "VERIFIED_PAID") {
            downgradedVerified += 1;
          }
          sanitizedImported.push({
            ...entry,
            status: entry.status === "VERIFIED_PAID" ? "UNPAID" : entry.status,
          });
        }

        const merged = [...sanitizedImported, ...ledger].slice(0, 100);
        persistLedger(merged);
        const notes = [`Merged ${sanitizedImported.length} snapshot(s) into local ledger.`];
        if (downgradedVerified > 0) {
          notes.push(
            `${downgradedVerified} imported VERIFIED_PAID entry/entries downgraded to UNPAID pending live on-chain re-verification.`
          );
        }
        if (skippedConflicts > 0) {
          notes.push(`Skipped ${skippedConflicts} duplicate txSignature conflict(s).`);
        }
        setLedgerAlert(notes.join(" "));
      } catch (err) {
        setLedgerAlert(
          err instanceof Error
            ? `Import rejected: ${err.message}`
            : "Invalid JSON ledger backup file."
        );
      }
    };
    reader.readAsText(file);
    e.target.value = "";
  };

  const supplierAbnCheck = useMemo(
    () => validateAbn(supplierAbn),
    [supplierAbn]
  );
  const isLiveAbrVerified = abrResult?.source === "ABR_LIVE_API";
  const activeTokenCfg = useMemo(
    () => getTokenConfig(network, tokenSymbol),
    [network, tokenSymbol]
  );
  const countdownMin = String(Math.floor(countdownSec / 60)).padStart(2, "0");
  const countdownRemSec = String(countdownSec % 60).padStart(2, "0");

  return (
    <div className="min-h-screen flex flex-col">
      {/* ==================== INTERACTIVE WORKBENCH (Hidden When Printing) ==================== */}
      <div className="no-print flex-1 flex flex-col">
        {/* Top Institutional Status Bar */}
        <header className="bg-indigoInk text-white border-b border-indigo-900">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 py-3.5 flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="h-9 w-9 rounded-lg bg-emerald-400/15 border border-emerald-400/40 flex items-center justify-center font-mono font-bold text-solanaMint text-sm">
                AU
              </div>
              <div>
                <div className="flex flex-wrap items-center gap-2">
                  <h1 className="text-lg font-bold tracking-tight">PayABN</h1>
                  <span className="text-[11px] font-mono uppercase tracking-wider px-2 py-0.5 rounded bg-emerald-400/15 text-emerald-300 border border-emerald-400/30">
                    100% Non-Custodial
                  </span>
                  <span className="hidden sm:inline-block text-[11px] font-mono uppercase tracking-wider px-2 py-0.5 rounded bg-indigo-900/90 text-indigo-200 border border-indigo-700">
                    SPL + Token-2022 (USDG)
                  </span>
                </div>
                <p className="text-xs text-indigo-200/85">
                  Open-source Solana Pay invoicing &amp; payment verification
                  toolkit for Australian merchants (GST-aware draft preparation,
                  not endorsed or approved by the ATO)
                </p>
              </div>
            </div>

            {/* Network Switcher */}
            <div className="flex items-center gap-2">
              <div className="inline-flex rounded-lg bg-indigo-950/90 p-1 border border-indigo-800">
                <button
                  type="button"
                  onClick={() => handleNetworkSwitch("devnet")}
                  className={`px-3 py-1.5 rounded-md text-xs font-mono font-semibold transition flex items-center gap-1.5 ${
                    network === "devnet"
                      ? "bg-emerald-500 text-indigo-950 shadow-sm"
                      : "text-indigo-200 hover:text-white"
                  }`}
                >
                  <span
                    className={`h-2 w-2 rounded-full ${
                      network === "devnet"
                        ? "bg-indigo-950 animate-pulse"
                        : "bg-emerald-400"
                    }`}
                  />
                  DEVNET SANDBOX
                </button>
                <button
                  type="button"
                  onClick={() => handleNetworkSwitch("mainnet")}
                  className={`px-3 py-1.5 rounded-md text-xs font-mono font-semibold transition ${
                    network === "mainnet"
                      ? "bg-white text-indigo-950 shadow-sm"
                      : "text-indigo-200 hover:text-white"
                  }`}
                >
                  MAINNET
                </button>
              </div>
            </div>
          </div>
        </header>

        {/* Hero Bar: Isolated Read-Only 3-Second Devnet Verification Strip (P0-01.5) */}
        <section className="bg-white border-b border-slate-200 shadow-xs">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-3">
              <div className="flex items-center gap-2">
                <span className="inline-flex items-center px-2 py-0.5 rounded text-[11px] font-mono font-semibold bg-emerald-100 text-emerald-900 border border-emerald-300">
                  READ-ONLY DEVNET PROOF SANDBOX
                </span>
                <h2 className="text-sm font-semibold text-slate-900">
                  3-Second Live Solana Devnet Verification (Does Not Alter Your
                  Invoice Form Below)
                </h2>
              </div>
              <span className="text-xs text-slate-500">
                Queries live Devnet RPC via{" "}
                <code className="font-mono text-indigo-900 bg-slate-100 px-1 py-0.5 rounded">
                  /api/verify-tx
                </code>
              </span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {DEVNET_PROOF_FIXTURES.map((fx) => {
                const isSelected = demoSelectedFixture?.id === fx.id;
                const icon =
                  fx.id === "verified_paid"
                    ? "✅"
                    : fx.id === "underpaid"
                      ? "⚠️"
                      : "❌";
                return (
                  <button
                    key={fx.id}
                    type="button"
                    disabled={demoVerifying}
                    onClick={() => void handleInspectDevnetFixture(fx)}
                    className={`text-left rounded-xl border p-3.5 transition group ${
                      isSelected
                        ? "border-indigo-700 bg-indigo-50/60 ring-2 ring-indigo-700/20"
                        : "border-slate-200 bg-slate-50/60 hover:bg-white hover:border-indigo-400"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2 mb-1">
                      <span className="text-xs font-semibold text-slate-900 flex items-center gap-1.5">
                        <span>{icon}</span>
                        <span>{fx.title}</span>
                      </span>
                      <span className="text-[10px] font-mono font-semibold px-1.5 py-0.5 rounded bg-white border border-slate-200 text-slate-700">
                        {fx.expectedStatus}
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 mb-2">{fx.subtitle}</p>
                    <div className="flex items-center justify-between text-[11px] font-mono text-indigo-800">
                      <span>
                        Tx: {fx.signature.slice(0, 8)}...
                        {fx.signature.slice(-6)}
                      </span>
                      <span className="font-semibold group-hover:underline">
                        Inspect Read-Only →
                      </span>
                    </div>
                  </button>
                );
              })}
            </div>

            {/* Isolated Read-Only Demo Inspection Drawer */}
            {demoSelectedFixture && (
              <div className="mt-3 rounded-xl border border-indigo-200 bg-slate-50 p-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-[11px] font-mono font-bold px-2 py-0.5 rounded bg-amber-100 text-amber-900 border border-amber-300">
                      {DEVNET_WATERMARK_TEXT}
                    </span>
                    <span className="text-xs font-bold text-slate-900 font-mono">
                      {demoSelectedFixture.invoiceNo} (Read-Only Devnet Proof)
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      setDemoSelectedFixture(null);
                      setDemoReport(null);
                      setDemoError(null);
                    }}
                    className="text-xs font-semibold text-slate-600 hover:text-slate-900"
                  >
                    Close Demo Inspector ✕
                  </button>
                </div>

                {demoVerifying && (
                  <p className="text-xs font-mono text-indigo-800">
                    Querying live Solana Devnet RPC for{" "}
                    {demoSelectedFixture.signature.slice(0, 14)}...
                  </p>
                )}

                {demoError && (
                  <p className="text-xs text-rose-700 font-medium">
                    {demoError}
                  </p>
                )}

                {demoReport && (
                  <div className="grid grid-cols-1 lg:grid-cols-12 gap-3 items-start">
                    <div className="lg:col-span-5 space-y-2">
                      {(() => {
                        const st = statusBadgeStyle(demoReport.status);
                        return (
                          <div
                            className={`rounded-lg border p-3 ${st.bg} ${st.border} ${st.text}`}
                          >
                            <div className="font-mono text-xs font-bold flex items-center justify-between">
                              <span>{demoReport.status}</span>
                              <span>
                                Commitment:{" "}
                                {demoReport.confirmationStatus ?? "unknown"}
                              </span>
                            </div>
                            <p className="text-xs mt-1">{demoReport.summary}</p>
                            <div className="mt-2 pt-2 border-t border-black/10 flex flex-wrap gap-3 text-[11px] font-mono font-semibold">
                              <a
                                href={demoSelectedFixture.explorerUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="underline"
                              >
                                Solana Explorer (Devnet) ↗
                              </a>
                              <a
                                href={demoSelectedFixture.solscanUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="underline"
                              >
                                Solscan (Devnet) ↗
                              </a>
                            </div>
                          </div>
                        );
                      })()}
                    </div>
                    <div className="lg:col-span-7 grid grid-cols-1 sm:grid-cols-3 gap-1.5">
                      {demoReport.checks.map((chk) => (
                        <div
                          key={chk.id}
                          className="rounded border border-slate-200 bg-white px-2.5 py-1.5 text-[11px]"
                        >
                          <div className="font-semibold text-slate-800 flex items-center justify-between">
                            <span className="truncate">{chk.label}</span>
                            <span
                              className={
                                chk.passed
                                  ? "text-emerald-700 font-mono"
                                  : "text-rose-700 font-mono"
                              }
                            >
                              {chk.passed ? "PASS" : "FAIL"}
                            </span>
                          </div>
                          <div
                            className="text-[10px] text-slate-500 truncate"
                            title={chk.detail}
                          >
                            {chk.detail}
                          </div>
                        </div>
                      ))}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </section>

        {/* Contextual Banner */}
        {noticeBanner && (
          <div className="max-w-7xl mx-auto w-full px-4 sm:px-6 pt-4">
            <div className="rounded-lg bg-indigo-50 border border-indigo-200 px-4 py-2.5 text-xs text-indigo-950 flex items-center justify-between gap-3">
              <span>{noticeBanner}</span>
              <button
                type="button"
                onClick={() => setNoticeBanner(null)}
                className="text-indigo-700 hover:text-indigo-950 font-semibold"
              >
                Dismiss
              </button>
            </div>
          </div>
        )}

        {/* Main Two-Column Workbench */}
        <main className="max-w-7xl mx-auto w-full px-4 sm:px-6 py-6 grid grid-cols-1 lg:grid-cols-12 gap-6 flex-1">
          {/* LEFT COLUMN (7 cols): GST-Aware Invoice Draft Builder + Solana Pay QR */}
          <section className="lg:col-span-7 space-y-5">
            <div className="bg-white rounded-xl border border-slate-200 shadow-xs p-5">
              <div className="flex flex-wrap items-center justify-between gap-2 pb-4 mb-4 border-b border-slate-100">
                <div>
                  <h2 className="text-base font-bold text-slate-900">
                    1. GST-Aware Invoice Draft &amp; Quote Builder
                  </h2>
                  <p className="text-xs text-slate-500">
                    Built-in checklist rules based on cited ATO guidance
                    (single-line wholly taxable 10% GST or non-GST supplies)
                  </p>
                </div>
                <span
                  className={`text-xs font-mono font-bold px-2.5 py-1 rounded-md border ${
                    atoEval.documentTitle === "TAX INVOICE"
                      ? "bg-indigo-50 text-indigo-950 border-indigo-300"
                      : atoEval.documentTitle.startsWith("INVOICE")
                        ? "bg-amber-50 text-amber-900 border-amber-300"
                        : "bg-slate-100 text-slate-800 border-slate-300"
                  }`}
                >
                  {atoEval.documentTitle}
                </span>
              </div>

              {/* 4 Checklist Presets */}
              <div className="mb-5">
                <div className="text-[11px] font-semibold uppercase tracking-wider text-slate-500 mb-2">
                  Checklist Rule Presets
                </div>
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <button
                    type="button"
                    onClick={() => applyInvoicePreset("gst_audd")}
                    className="px-2.5 py-2 rounded-lg border border-slate-200 bg-slate-50 hover:bg-indigo-50 hover:border-indigo-300 text-left transition"
                  >
                    <div className="text-xs font-semibold text-slate-900">
                      GST A$110 AUDD
                    </div>
                    <div className="text-[11px] text-slate-500">
                      1/11 GST + Mainnet
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => applyInvoicePreset("nogst_usdc")}
                    className="px-2.5 py-2 rounded-lg border border-slate-200 bg-slate-50 hover:bg-indigo-50 hover:border-indigo-300 text-left transition"
                  >
                    <div className="text-xs font-semibold text-slate-900">
                      No-GST A$500 USDC
                    </div>
                    <div className="text-[11px] text-slate-500">
                      Auto Title Downgrade
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => applyInvoicePreset("high_value_lock")}
                    className="px-2.5 py-2 rounded-lg border border-slate-200 bg-slate-50 hover:bg-indigo-50 hover:border-indigo-300 text-left transition"
                  >
                    <div className="text-xs font-semibold text-slate-900">
                      A$1,200 Buyer Gate
                    </div>
                    <div className="text-[11px] text-slate-500">
                      USDG Token-2022
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => applyInvoicePreset("no_abn_withholding")}
                    className="px-2.5 py-2 rounded-lg border border-slate-200 bg-slate-50 hover:bg-amber-50 hover:border-amber-300 text-left transition"
                  >
                    <div className="text-xs font-semibold text-slate-900">
                      No-ABN 47% Risk
                    </div>
                    <div className="text-[11px] text-slate-500">
                      &gt; A$75 Check
                    </div>
                  </button>
                </div>
              </div>

              {/* Form Fields */}
              <div className="space-y-4">
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Opaque Invoice Number
                    </label>
                    <input
                      type="text"
                      value={invoiceNo}
                      onChange={(e) => setInvoiceNo(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-600"
                    />
                  </div>
                  <div className="sm:col-span-2">
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Supply Description (Omitted from On-Chain Memo)
                    </label>
                    <input
                      type="text"
                      value={description}
                      onChange={(e) => setDescription(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-600"
                    />
                  </div>
                </div>

                {/* P0-07.1: Explicit Memo Plaintext & Entropy Notice */}
                <p className="text-[11px] text-slate-500 bg-slate-50 border border-slate-200 rounded-md px-3 py-1.5">
                  <strong>On-Chain Memo Privacy Notice:</strong>{" "}
                  <code className="font-mono">invoiceNo</code> appears in
                  plaintext on-chain inside{" "}
                  <code className="font-mono">
                    PAYABN:v1:&lt;invoiceNo&gt;:&lt;sha256_16&gt;
                  </code>{" "}
                  — use opaque IDs (never embed customer names or emails). The
                  64-bit hash binds ABN, amounts, asset, and timestamp for
                  tamper-detection; low-entropy fields can be checked by known
                  counterparties.
                </p>

                {/* Supplier Block */}
                <div className="p-3.5 rounded-lg bg-slate-50 border border-slate-200 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-slate-800">
                      Supplier Details (Australian Merchant / Contractor)
                    </span>
                    <label className="inline-flex items-center gap-2 text-xs font-medium text-slate-800 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={gstRegistered}
                        onChange={(e) => setGstRegistered(e.target.checked)}
                        className="rounded border-slate-300 text-indigo-700 focus:ring-indigo-600"
                      />
                      GST-Registered Supply (10% Wholly Taxable)
                    </label>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-600 mb-1">
                        Supplier Legal / Trading Name
                      </label>
                      <input
                        type="text"
                        value={supplierName}
                        onChange={(e) => setSupplierName(e.target.value)}
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-600"
                      />
                    </div>
                    <div>
                      <div className="flex items-center justify-between mb-1">
                        <label className="text-xs font-medium text-slate-600">
                          11-Digit Supplier ABN
                        </label>
                        {!supplierAbnCheck.valid && (
                          <span className="text-[11px] font-mono font-semibold text-rose-700">
                            {supplierAbn.trim().length === 0
                              ? "Empty (No-ABN)"
                              : "Invalid Mod-89"}
                          </span>
                        )}
                      </div>
                      <div className="flex gap-1.5">
                        <input
                          type="text"
                          value={supplierAbn}
                          onChange={(e) => {
                            setSupplierAbn(e.target.value);
                            setAbrResult(null);
                          }}
                          onBlur={() => {
                            if (supplierAbnCheck.valid) {
                              setSupplierAbn(formatAbn(supplierAbn));
                            }
                          }}
                          placeholder="59 116 151 136"
                          className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-600"
                        />
                        <button
                          type="button"
                          disabled={!supplierAbnCheck.valid || abrLoading}
                          onClick={() => void handleAbrLookup()}
                          className="shrink-0 px-2.5 py-2 rounded-lg text-xs font-semibold bg-indigo-950 text-white hover:bg-indigo-800 disabled:opacity-40 transition"
                        >
                          {abrLoading ? "..." : "ABR Check"}
                        </button>
                      </div>
                    </div>
                  </div>

                  {/* P0-07.1: Prominent Amber Badge whenever ABN is only format-checked locally */}
                  {supplierAbnCheck.valid && !isLiveAbrVerified && (
                    <div className="rounded-md bg-amber-50 border border-amber-300 px-3 py-1.5 text-[11px] font-medium text-amber-950 flex items-center gap-2">
                      <span className="font-mono font-bold px-1.5 py-0.5 rounded bg-amber-200/70 text-amber-950">
                        FORMAT CHECK ONLY
                      </span>
                      <span>
                        Format Check Only (Mod-89) — Not verified against live
                        ABR for Active/GST status.
                      </span>
                    </div>
                  )}

                  {isLiveAbrVerified && abrResult && (
                    <div className="rounded-md bg-emerald-50 border border-emerald-300 px-3 py-1.5 text-xs text-emerald-950">
                      <span className="font-mono font-semibold mr-1.5">
                        [ABR_LIVE_API]
                      </span>
                      {abrResult.message}
                    </div>
                  )}

                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500">
                    <span>Public Sample ABNs:</span>
                    {PUBLIC_SAMPLE_ABNS.map((s) => (
                      <button
                        key={s.abn}
                        type="button"
                        onClick={() => {
                          setSupplierAbn(s.formattedAbn);
                          setAbrResult(null);
                        }}
                        className="px-2 py-0.5 rounded bg-white border border-slate-200 hover:border-indigo-400 font-mono text-slate-700"
                        title={s.disclaimer}
                      >
                        {s.formattedAbn}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Buyer Block */}
                <div
                  className={`p-3.5 rounded-lg border space-y-2.5 ${
                    atoEval.buyerIdentityRequired &&
                    atoEval.blockerCodes.includes(
                      "BUYER_IDENTITY_REQUIRED_OVER_1000"
                    )
                      ? "bg-rose-50/70 border-rose-300"
                      : "bg-slate-50 border-slate-200"
                  }`}
                >
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-slate-800">
                      Buyer Identity (Required on Tax Invoices &ge; A$1,000.00)
                    </span>
                    {atoEval.buyerIdentityRequired && (
                      <span className="text-[11px] font-mono font-semibold px-2 py-0.5 rounded bg-indigo-100 text-indigo-900">
                        &ge; A$1,000 Rule Active
                      </span>
                    )}
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-medium text-slate-600 mb-1">
                        Buyer Legal / Business Name
                      </label>
                      <input
                        type="text"
                        value={buyerName}
                        onChange={(e) => setBuyerName(e.target.value)}
                        placeholder={
                          atoEval.buyerIdentityRequired
                            ? "Required (>= A$1,000)"
                            : "Optional under A$1,000"
                        }
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-600"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-medium text-slate-600 mb-1">
                        Buyer 11-Digit ABN (Optional / Alternative)
                      </label>
                      <input
                        type="text"
                        value={buyerAbn}
                        onChange={(e) => setBuyerAbn(e.target.value)}
                        placeholder="48 123 123 124"
                        className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono focus:outline-none focus:ring-2 focus:ring-indigo-600"
                      />
                    </div>
                  </div>
                </div>

                {/* Amount, Token & Rate */}
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Total Amount (AUD, Tax Inclusive)
                    </label>
                    <input
                      type="text"
                      value={amountAudInput}
                      onChange={(e) => setAmountAudInput(e.target.value)}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono font-semibold tabular-nums focus:outline-none focus:ring-2 focus:ring-indigo-600"
                    />
                    {parsedAmount.error && (
                      <p className="text-[11px] text-rose-600 mt-1">
                        {parsedAmount.error}
                      </p>
                    )}
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Settlement Asset ({network.toUpperCase()})
                    </label>
                    <select
                      value={tokenSymbol}
                      onChange={(e) =>
                        handleTokenChange(e.target.value as TokenSymbol)
                      }
                      className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-sm font-mono font-semibold focus:outline-none focus:ring-2 focus:ring-indigo-600"
                    >
                      {availableTokens.map((t) => (
                        <option key={t.symbol} value={t.symbol}>
                          {t.symbol} (
                          {t.standard === "spl-token-2022"
                            ? "Token-2022"
                            : t.standard === "spl-token"
                              ? "SPL"
                              : "Native"}
                          )
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-medium text-slate-700 mb-1">
                      Locked FX Rate (1 AUD → {tokenSymbol})
                    </label>
                    <input
                      type="text"
                      value={audToTokenRate}
                      onChange={(e) => {
                        setAudToTokenRate(e.target.value);
                        setRateSource("MANUAL_OVERRIDE");
                      }}
                      className="w-full rounded-lg border border-slate-300 px-3 py-2 text-sm font-mono tabular-nums focus:outline-none focus:ring-2 focus:ring-indigo-600"
                    />
                  </div>
                </div>

                {/* Verified Contract Metadata Pill */}
                <div className="rounded-lg bg-slate-100/80 border border-slate-200 px-3 py-2 text-[11px] font-mono text-slate-700 flex flex-wrap items-center justify-between gap-2">
                  <span>
                    Mint:{" "}
                    <strong className="text-slate-900">
                      {activeTokenCfg.mint}
                    </strong>
                  </span>
                  <span>
                    Program:{" "}
                    <strong className="text-indigo-950">
                      {activeTokenCfg.programId.slice(0, 8)}... (
                      {activeTokenCfg.standard})
                    </strong>
                  </span>
                </div>

                {/* P0-01: Hardened Non-Custodial Recipient Wallet & Mainnet Key-Control Confirmation */}
                <div className="p-3.5 rounded-lg border border-slate-200 bg-slate-50 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <label className="text-xs font-semibold text-slate-800">
                      Merchant Direct Recipient Wallet ({network.toUpperCase()}{" "}
                      · Non-Custodial)
                    </label>
                    <span
                      className={`text-[11px] font-mono font-semibold ${
                        recipientCheck.valid
                          ? "text-emerald-700"
                          : "text-rose-700"
                      }`}
                    >
                      {recipientCheck.valid
                        ? "Valid Recipient Pubkey"
                        : recipientCheck.reason}
                    </span>
                  </div>

                  <input
                    type="text"
                    value={recipientWallet}
                    onChange={(e) => {
                      setRecipientWallet(e.target.value);
                      setMainnetKeyControlConfirmed(false);
                    }}
                    placeholder={
                      network === "mainnet"
                        ? "Paste YOUR self-custodied Mainnet Solana wallet address (required)..."
                        : "Paste a Devnet Solana recipient wallet address..."
                    }
                    className="w-full rounded-lg border border-slate-300 bg-white px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-indigo-600"
                  />

                  {network === "devnet" && !recipientWallet.trim() && (
                    <div className="flex items-center justify-between text-[11px] text-slate-600">
                      <span>
                        Need a throwaway address strictly for Devnet QR layout
                        testing?
                      </span>
                      <button
                        type="button"
                        onClick={() =>
                          setRecipientWallet(
                            DEVNET_PROOF_FIXTURES[0]?.recipient ?? ""
                          )
                        }
                        className="font-mono font-semibold text-indigo-800 hover:underline"
                      >
                        Fill Devnet-Only Demo Pubkey
                      </button>
                    </div>
                  )}

                  {network === "mainnet" && (
                    <label className="flex items-start gap-2.5 p-2.5 rounded-lg bg-amber-50 border border-amber-300 text-xs text-amber-950 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={mainnetKeyControlConfirmed}
                        disabled={!recipientCheck.valid}
                        onChange={(e) =>
                          setMainnetKeyControlConfirmed(e.target.checked)
                        }
                        className="mt-0.5 rounded border-amber-400 text-indigo-900 focus:ring-indigo-700"
                      />
                      <span className="font-medium">
                        I confirm I control the private keys for this Mainnet
                        recipient wallet (PayABN is non-custodial and cannot
                        recover funds sent to an incorrect address).
                      </span>
                    </label>
                  )}
                </div>
              </div>

              {/* Checklist Warnings & Blockers */}
              {(atoEval.warnings.length > 0 || atoEval.blockers.length > 0) && (
                <div className="mt-4 space-y-2">
                  {atoEval.blockers.map((b) => (
                    <div
                      key={b.code}
                      className="rounded-lg bg-rose-50 border border-rose-300 px-3.5 py-2.5 text-xs text-rose-950"
                    >
                      <span className="font-mono font-bold mr-1.5">
                        [BLOCKED: {b.code}]
                      </span>
                      {b.message}
                    </div>
                  ))}
                  {atoEval.warnings.map((w) => (
                    <div
                      key={w.code}
                      className={`rounded-lg border px-3.5 py-2.5 text-xs ${
                        w.code === "NO_ABN_WITHHOLDING_WARNING"
                          ? "bg-amber-50 border-amber-400 text-amber-950 font-medium"
                          : "bg-slate-50 border-slate-200 text-slate-700"
                      }`}
                    >
                      <span className="font-mono font-bold mr-1.5">
                        [{w.code}]
                      </span>
                      {w.message}
                    </div>
                  ))}
                </div>
              )}

              {/* GST Breakdown & Solana Pay QR Checkout */}
              <div className="mt-5 pt-5 border-t border-slate-200 grid grid-cols-1 md:grid-cols-12 gap-5 items-center">
                <div className="md:col-span-7 space-y-2.5">
                  <div className="flex justify-between text-xs text-slate-600">
                    <span>Subtotal (Excl. GST):</span>
                    <span className="font-mono font-semibold tabular-nums text-slate-900">
                      {formatCentsToAud(atoEval.subtotalExclGstCents, true)}
                    </span>
                  </div>
                  <div className="flex justify-between text-xs text-slate-600">
                    <span>
                      GST Component ({atoEval.gstRegistered ? "1/11 Incl." : "0%"}
                      ):
                    </span>
                    <span className="font-mono font-semibold tabular-nums text-slate-900">
                      {formatCentsToAud(atoEval.gstCents, true)}
                    </span>
                  </div>
                  <div className="flex justify-between text-sm font-bold text-slate-900 pt-1.5 border-t border-slate-200">
                    <span>Total Invoice Amount (Tax Incl.):</span>
                    <span className="font-mono tabular-nums">
                      {formatCentsToAud(atoEval.totalAudCents, true)}
                    </span>
                  </div>
                  <div className="flex justify-between text-sm font-bold text-emerald-800 bg-emerald-50 border border-emerald-200 rounded-lg px-3 py-2">
                    <span>Locked Token Quote:</span>
                    <span className="font-mono tabular-nums">
                      {atoEval.expectedTokenAmountFormatted} {tokenSymbol}
                    </span>
                  </div>
                  <div className="text-[11px] font-mono text-slate-500 space-y-1 pt-1">
                    <div className="truncate" title={expectedMemo}>
                      SPL Memo:{" "}
                      <span className="text-indigo-950 font-semibold">
                        {expectedMemo || "—"}
                      </span>
                    </div>
                    <div className="truncate" title={referencePubkey}>
                      Reference:{" "}
                      <span className="text-slate-800">{referencePubkey}</span>
                    </div>
                    <div className="flex items-center justify-between pt-1">
                      <span>
                        15m Quote Window:{" "}
                        <strong
                          className={
                            isQuoteExpired
                              ? "text-rose-600"
                              : "text-emerald-700"
                          }
                        >
                          {isQuoteExpired
                            ? "EXPIRED (00:00)"
                            : `${countdownMin}:${countdownRemSec}`}
                        </strong>
                      </span>
                      <button
                        type="button"
                        onClick={refreshQuoteAndReference}
                        className="text-indigo-800 hover:underline font-semibold"
                      >
                        ↻ Refresh Quote &amp; Regenerate Reference
                      </button>
                    </div>
                  </div>
                </div>

                {/* Solana Pay QR Panel (Masked when Expired or Mainnet Unconfirmed, P0-01.4 & P0-06.3) */}
                <div className="md:col-span-5 flex flex-col items-center justify-center p-3 rounded-xl border border-slate-200 bg-slate-50">
                  {isQuoteExpired ? (
                    <div className="h-44 flex flex-col items-center justify-center text-center px-3 space-y-2">
                      <span className="text-xs font-bold text-rose-800">
                        15-Minute Quote Expired
                      </span>
                      <span className="text-[11px] text-slate-600">
                        QR and payment link are disabled to prevent stale FX
                        settlement.
                      </span>
                      <button
                        type="button"
                        onClick={refreshQuoteAndReference}
                        className="px-3 py-1.5 rounded-lg bg-indigoInk text-white text-xs font-semibold hover:bg-indigo-900"
                      >
                        Refresh Quote &amp; Regenerate Reference
                      </button>
                    </div>
                  ) : atoEval.canIssue &&
                    recipientCheck.valid &&
                    mainnetKeyGatePassed &&
                    qrDataUrl ? (
                    <>
                      {/* eslint-disable-next-line @next/next/no-img-element */}
                      <img
                        src={qrDataUrl}
                        alt="Solana Pay Transfer Request QR"
                        className="w-44 h-44 rounded-lg border border-slate-200 bg-white p-1.5"
                      />
                      <span className="mt-2 text-[11px] font-mono font-semibold text-indigo-950">
                        Scan with Phantom / Solflare
                      </span>
                      <button
                        type="button"
                        disabled={!solanaPayUrl || isQuoteExpired}
                        onClick={() => {
                          void navigator.clipboard?.writeText(solanaPayUrl);
                          setNoticeBanner("Copied Solana Pay URI to clipboard.");
                        }}
                        className="mt-1 text-[11px] text-indigo-700 hover:underline font-mono disabled:opacity-40"
                      >
                        Copy solana: URI
                      </button>
                    </>
                  ) : (
                    <div className="h-44 flex flex-col items-center justify-center text-center px-3">
                      <span className="text-xs font-semibold text-rose-800 mb-1">
                        QR Issuance Locked
                      </span>
                      <span className="text-[11px] text-slate-500">
                        {!recipientCheck.valid
                          ? recipientCheck.reason
                          : !mainnetKeyGatePassed
                            ? "Confirm Mainnet private-key control checkbox to unlock QR."
                            : "Resolve checklist blocker(s) above to generate Solana Pay QR."}
                      </span>
                    </div>
                  )}
                </div>
              </div>
            </div>
          </section>

          {/* RIGHT COLUMN (5 cols): Snapshot-Bound Verifier, Draft/Verified Exports & Local Ledger */}
          <section className="lg:col-span-5 space-y-5">
            <div className="bg-white rounded-xl border border-slate-200 shadow-xs p-5 space-y-4">
              <div className="flex items-center justify-between gap-2 pb-3 border-b border-slate-100">
                <div>
                  <h2 className="text-base font-bold text-slate-900">
                    2. On-Chain Payment Diagnostic Engine
                  </h2>
                  <p className="text-xs text-slate-500">
                    Top-level instruction &amp; unique net balance-delta audit
                    (bound to current form snapshot)
                  </p>
                </div>
                <label className="inline-flex items-center gap-1.5 text-xs font-mono text-slate-700 cursor-pointer">
                  <input
                    type="checkbox"
                    checked={autoPollReference}
                    onChange={(e) => setAutoPollReference(e.target.checked)}
                    className="rounded border-slate-300 text-emerald-600"
                  />
                  Auto-Poll (6s)
                </label>
              </div>

              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={
                    verifying ||
                    !atoEval.canIssue ||
                    !recipientCheck.valid ||
                    isQuoteExpired
                  }
                  onClick={() => void runActiveInvoiceVerification()}
                  className="flex-1 px-3.5 py-2.5 rounded-lg bg-indigoInk text-white text-xs font-semibold hover:bg-indigo-900 disabled:opacity-40 transition"
                >
                  {verifying
                    ? "Querying Solana RPC..."
                    : "Poll Live Chain by Invoice Reference"}
                </button>
              </div>

              <div>
                <label className="block text-xs font-medium text-slate-700 mb-1">
                  Or Verify Specific Transaction Signature ({network.toUpperCase()})
                </label>
                <div className="flex gap-2">
                  <input
                    type="text"
                    value={manualSignature}
                    onChange={(e) => setManualSignature(e.target.value)}
                    placeholder="Paste Base58 Solana Tx Signature..."
                    className="w-full rounded-lg border border-slate-300 px-3 py-2 text-xs font-mono focus:outline-none focus:ring-2 focus:ring-indigo-600"
                  />
                  <button
                    type="button"
                    disabled={
                      verifying ||
                      manualSignature.trim().length < 64 ||
                      !recipientCheck.valid ||
                      atoEval.expectedBaseUnits <= 0n
                    }
                    onClick={() =>
                      void runActiveInvoiceVerification(manualSignature.trim())
                    }
                    className="shrink-0 px-3.5 py-2 rounded-lg bg-emerald-600 text-white text-xs font-semibold hover:bg-emerald-700 disabled:opacity-40 transition"
                  >
                    Verify Tx
                  </button>
                </div>
              </div>

              {verifyError && (
                <div className="rounded-lg bg-rose-50 border border-rose-300 px-3 py-2.5 text-xs text-rose-900">
                  {verifyError}
                </div>
              )}

              {boundVerification?.scanIncomplete &&
                boundVerification.fingerprint === currentInvoiceFingerprint && (
                  <div className="rounded-lg bg-amber-50 border border-amber-300 px-3 py-2 text-xs text-amber-950">
                    {boundVerification.scanNotice}
                  </div>
                )}

              {activeVerificationReport ? (
                <div className="space-y-3 pt-1">
                  {(() => {
                    const st = statusBadgeStyle(activeVerificationReport.status);
                    const sig = activeVerificationReport.signature;
                    return (
                      <div
                        className={`rounded-xl border p-3.5 ${st.bg} ${st.border} ${st.text}`}
                      >
                        <div className="flex items-center justify-between gap-2 mb-1">
                          <span className="inline-flex items-center gap-2 font-mono text-sm font-bold">
                            <span
                              className={`h-2.5 w-2.5 rounded-full ${st.dot}`}
                            />
                            {activeVerificationReport.status}
                          </span>
                          <span className="text-[11px] font-mono px-2 py-0.5 rounded bg-white/80 border border-black/10">
                            {activeVerificationReport.tokenStandard}
                          </span>
                        </div>
                        <p className="text-xs leading-relaxed">
                          {activeVerificationReport.summary}
                        </p>

                        {sig && (
                          <div className="mt-2.5 pt-2 border-t border-black/10 flex flex-wrap items-center gap-3 text-[11px] font-mono font-semibold">
                            <a
                              href={getExplorerTxUrl(
                                sig,
                                activeVerificationReport.network
                              )}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="underline hover:opacity-80"
                            >
                              Solana Explorer ↗
                            </a>
                            <a
                              href={getSolscanTxUrl(
                                sig,
                                activeVerificationReport.network
                              )}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="underline hover:opacity-80"
                            >
                              Solscan ↗
                            </a>
                            <span>
                              Delta: {activeVerificationReport.deltaFormatted}
                            </span>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                  <div className="rounded-lg border border-slate-200 divide-y divide-slate-100 max-h-72 overflow-y-auto">
                    {activeVerificationReport.checks.map((chk) => (
                      <div key={chk.id} className="p-2.5 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-semibold text-slate-800 flex items-center gap-1.5">
                            <span>
                              {chk.passed
                                ? "✓"
                                : chk.severity === "warn"
                                  ? "!"
                                  : "✕"}
                            </span>
                            <span>{chk.label}</span>
                          </span>
                          <span
                            className={`text-[10px] font-mono font-bold px-1.5 py-0.5 rounded ${
                              chk.passed
                                ? "bg-emerald-50 text-emerald-800"
                                : chk.severity === "warn"
                                  ? "bg-amber-50 text-amber-800"
                                  : "bg-rose-50 text-rose-800"
                            }`}
                          >
                            {chk.passed ? "PASS" : chk.severity.toUpperCase()}
                          </span>
                        </div>
                        <p className="text-[11px] text-slate-600 mt-0.5">
                          {chk.detail}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="rounded-lg border border-dashed border-slate-300 p-4 text-center text-xs text-slate-500">
                  No verified payment bound to the current invoice snapshot
                  (fingerprint{" "}
                  <code className="font-mono">
                    {currentInvoiceFingerprint.slice(0, 10)}
                  </code>
                  ). Exports will clearly stamp{" "}
                  <strong>DRAFT / UNPAID</strong> until verified on-chain.
                </div>
              )}

              {/* Export & Invoice Record Actions */}
              <div className="pt-3 border-t border-slate-100 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-[11px] font-semibold uppercase tracking-wider text-slate-500">
                    3. Accounting &amp; Printable Draft / Record Export
                  </span>
                  <span
                    className={`text-[10px] font-mono font-bold px-2 py-0.5 rounded ${
                      isCurrentInvoiceVerifiedPaid
                        ? "bg-emerald-100 text-emerald-900"
                        : "bg-slate-200 text-slate-800"
                    }`}
                  >
                    {isCurrentInvoiceVerifiedPaid
                      ? "MODE: VERIFIED ON-CHAIN"
                      : "MODE: DRAFT / UNPAID"}
                  </span>
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={!atoEval.canIssue}
                    onClick={handleDownloadXeroCsv}
                    className="px-3 py-2.5 rounded-lg border border-indigo-300 bg-indigo-50 text-indigo-950 text-xs font-semibold hover:bg-indigo-100 disabled:opacity-40 transition"
                  >
                    ⬇ Xero CSV ({isCurrentInvoiceVerifiedPaid ? "Verified" : "Draft"})
                  </button>
                  <button
                    type="button"
                    disabled={!atoEval.canIssue}
                    onClick={() => setShowPrintModal(true)}
                    className="px-3 py-2.5 rounded-lg border border-emerald-400 bg-emerald-50 text-emerald-950 text-xs font-semibold hover:bg-emerald-100 disabled:opacity-40 transition"
                  >
                    🖨 Print A4 ({isCurrentInvoiceVerifiedPaid ? "Verified" : "Draft"})
                  </button>
                </div>
                <p className="text-[11px] text-slate-500">
                  Xero CSV exports <code className="font-mono">UnitAmount</code>{" "}
                  in AUD on a <strong>Tax Inclusive</strong> basis.
                </p>
                <button
                  type="button"
                  onClick={handleSaveToLedger}
                  className="w-full px-3 py-2 rounded-lg border border-slate-200 bg-slate-50 hover:bg-slate-100 text-xs font-medium text-slate-700 transition"
                >
                  + Save Snapshot to Local Browser Ledger
                </button>
              </div>
            </div>

            {/* Browser-Only Local Invoice History */}
            <div className="bg-white rounded-xl border border-slate-200 shadow-xs p-5 space-y-3">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h3 className="text-sm font-bold text-slate-900">
                    Local Browser Ledger ({ledger.length})
                  </h3>
                  <p className="text-[11px] text-slate-500">
                    Client-only localStorage (&le; 512 KB validated JSON import)
                  </p>
                </div>
                <div className="flex items-center gap-2 text-xs">
                  <button
                    type="button"
                    disabled={ledger.length === 0}
                    onClick={handleExportLedgerJson}
                    className="px-2 py-1 rounded border border-slate-200 hover:bg-slate-50 font-mono text-[11px] disabled:opacity-40"
                  >
                    Export JSON
                  </button>
                  <label className="px-2 py-1 rounded border border-slate-200 hover:bg-slate-50 font-mono text-[11px] cursor-pointer">
                    Import JSON
                    <input
                      type="file"
                      accept="application/json"
                      onChange={handleImportLedgerJson}
                      className="hidden"
                    />
                  </label>
                </div>
              </div>

              {/* P0-06.5: Explicit Browser Cache, Shared Machine & 5-Year Retention Notice */}
              <div className="rounded-md bg-amber-50/80 border border-amber-200 px-3 py-2 text-[11px] text-amber-950 leading-relaxed">
                <strong>Storage &amp; 5-Year Retention Notice:</strong> Ledger
                snapshots exist only in this browser&apos;s{" "}
                <code className="font-mono">localStorage</code>. Clearing site
                data erases them, and shared/public computers retain them until
                cleared. Australian business tax records generally require{" "}
                <strong>5-year retention</strong> under ATO guidance — export
                external JSON/CSV backups regularly.
              </div>

              {ledgerAlert && (
                <div className="rounded-md bg-rose-50 border border-rose-300 px-3 py-2 text-xs text-rose-900">
                  {ledgerAlert}
                </div>
              )}

              {ledger.length === 0 ? (
                <p className="text-xs text-slate-500 py-1">
                  No snapshots saved in this browser yet.
                </p>
              ) : (
                <div className="divide-y divide-slate-100 max-h-48 overflow-y-auto">
                  {ledger.map((item) => (
                    <div
                      key={item.id}
                      className="py-2 flex items-center justify-between gap-2 text-xs"
                    >
                      <div>
                        <div className="font-mono font-semibold text-slate-900">
                          {item.invoiceNo} ·{" "}
                          {formatCentsToAud(item.totalAudCents, true)}
                        </div>
                        <div className="text-[11px] text-slate-500">
                          {item.expectedTokenFormatted} {item.tokenSymbol} (
                          {item.network})
                        </div>
                      </div>
                      <span className="font-mono text-[10px] font-bold px-2 py-0.5 rounded bg-slate-100 text-slate-800">
                        {item.status}
                      </span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </section>
        </main>

        {/* Non-Custodial & Non-TPB / Non-AFSL Regulatory Footer */}
        <footer className="bg-white border-t border-slate-200 mt-8">
          <div className="max-w-7xl mx-auto px-4 sm:px-6 py-4 text-[11px] text-slate-500 leading-relaxed flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div>
              <strong className="text-slate-700">
                Disclaimer &amp; Regulatory Boundary:
              </strong>{" "}
              PayABN is an{" "}
              <strong>open-source, 100% non-custodial developer toolkit</strong>{" "}
              designed to help prepare GST-aware invoice drafts (not endorsed or
              approved by the Australian Taxation Office). Payments move
              peer-to-peer between wallets; PayABN never holds, escrows, or
              controls funds. Nothing in this software constitutes tax/BAS
              service advice from a registered Tax Practitioners Board (TPB)
              practitioner or financial product advice under an Australian
              Financial Services Licence (AFSL).
            </div>
            <div className="shrink-0 font-mono text-slate-400">
              PayABN v0.5.2 · MIT License
            </div>
          </div>
        </footer>

        {/* On-Screen Preview Modal for Printable A4 Invoice Draft / Verified Record */}
        {showPrintModal && (
          <div className="fixed inset-0 z-50 bg-slate-900/60 flex items-center justify-center p-4 overflow-y-auto">
            <div className="bg-white rounded-xl max-w-2xl w-full shadow-xl border border-slate-200 overflow-hidden">
              <div className="bg-slate-50 px-5 py-3 border-b border-slate-200 flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-800">
                  Printable A4 Document Preview (
                  {isCurrentInvoiceVerifiedPaid
                    ? "Verified On-Chain"
                    : "DRAFT / UNPAID"}
                  )
                </span>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => window.print()}
                    className="px-3 py-1.5 rounded-lg bg-indigoInk text-white text-xs font-semibold hover:bg-indigo-900"
                  >
                    Print / Save PDF
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowPrintModal(false)}
                    className="px-2.5 py-1.5 rounded-lg border border-slate-300 text-xs font-medium text-slate-700 hover:bg-slate-100"
                  >
                    Close
                  </button>
                </div>
              </div>
              <div className="p-6">
                <PrintableInvoiceDocument
                  documentTitle={atoEval.documentTitle}
                  invoiceNo={invoiceNo}
                  issuedAtIso={atoEval.quotedAt}
                  supplierName={supplierName}
                  supplierAbn={atoEval.formattedSupplierAbn}
                  isLiveAbrVerified={isLiveAbrVerified}
                  gstRegistered={atoEval.gstRegistered}
                  buyerName={buyerName}
                  buyerAbn={atoEval.formattedBuyerAbn}
                  description={description}
                  subtotalExclGstCents={atoEval.subtotalExclGstCents}
                  gstCents={atoEval.gstCents}
                  totalAudCents={atoEval.totalAudCents}
                  tokenSymbol={tokenSymbol}
                  tokenStandard={activeTokenCfg.standard}
                  tokenAmountFormatted={atoEval.expectedTokenAmountFormatted}
                  audToTokenRate={atoEval.audToTokenRate}
                  network={network}
                  recipientWallet={recipientWallet}
                  referencePubkey={referencePubkey}
                  memoCommitment={expectedMemo}
                  isVerifiedPaid={isCurrentInvoiceVerifiedPaid}
                  verifiedReport={activeVerificationReport}
                />
              </div>
            </div>
          </div>
        )}
      </div>

      {/* ==================== DEDICATED A4 PRINT SHEET (`@media print`) ==================== */}
      <div className="hidden print-only p-4">
        <PrintableInvoiceDocument
          documentTitle={atoEval.documentTitle}
          invoiceNo={invoiceNo}
          issuedAtIso={atoEval.quotedAt}
          supplierName={supplierName}
          supplierAbn={atoEval.formattedSupplierAbn}
          isLiveAbrVerified={isLiveAbrVerified}
          gstRegistered={atoEval.gstRegistered}
          buyerName={buyerName}
          buyerAbn={atoEval.formattedBuyerAbn}
          description={description}
          subtotalExclGstCents={atoEval.subtotalExclGstCents}
          gstCents={atoEval.gstCents}
          totalAudCents={atoEval.totalAudCents}
          tokenSymbol={tokenSymbol}
          tokenStandard={activeTokenCfg.standard}
          tokenAmountFormatted={atoEval.expectedTokenAmountFormatted}
          audToTokenRate={atoEval.audToTokenRate}
          network={network}
          recipientWallet={recipientWallet}
          referencePubkey={referencePubkey}
          memoCommitment={expectedMemo}
          isVerifiedPaid={isCurrentInvoiceVerifiedPaid}
          verifiedReport={activeVerificationReport}
        />
      </div>
    </div>
  );
}

interface PrintableInvoiceDocumentProps {
  documentTitle: string;
  invoiceNo: string;
  issuedAtIso: string;
  supplierName: string;
  supplierAbn: string;
  isLiveAbrVerified: boolean;
  gstRegistered: boolean;
  buyerName: string;
  buyerAbn: string;
  description: string;
  subtotalExclGstCents: number;
  gstCents: number;
  totalAudCents: number;
  tokenSymbol: TokenSymbol;
  tokenStandard: string;
  tokenAmountFormatted: string;
  audToTokenRate: string;
  network: SolanaNetwork;
  recipientWallet: string;
  referencePubkey: string;
  memoCommitment: string;
  isVerifiedPaid: boolean;
  verifiedReport: PaymentVerificationReport | null;
}

function PrintableInvoiceDocument(props: PrintableInvoiceDocumentProps) {
  const verifiedSig =
    props.isVerifiedPaid && props.verifiedReport?.signature
      ? props.verifiedReport.signature
      : null;

  return (
    <div className="text-slate-900 space-y-4 text-xs">
      {/* P0-06.4: Prominent Devnet Watermark Banner */}
      {props.network === "devnet" && (
        <div className="rounded-md border-2 border-amber-600 bg-amber-50 px-4 py-2 text-center font-mono font-bold text-xs uppercase tracking-wider text-amber-950">
          {DEVNET_WATERMARK_TEXT}
        </div>
      )}

      {/* P0-06.4: Prominent DRAFT / UNPAID Banner whenever not VERIFIED_PAID */}
      {!props.isVerifiedPaid && (
        <div className="rounded-md border-2 border-rose-600 bg-rose-50 px-4 py-2 text-center font-mono font-bold text-xs uppercase tracking-wider text-rose-950">
          DRAFT / UNPAID — ON-CHAIN PAYMENT NOT VERIFIED
        </div>
      )}

      <div className="flex items-start justify-between border-b-2 border-slate-900 pb-4">
        <div>
          <h1 className="text-xl font-bold tracking-tight uppercase">
            {props.isVerifiedPaid
              ? props.documentTitle
              : `DRAFT / UNPAID — ${props.documentTitle}`}
          </h1>
          <p className="text-xs text-slate-600 mt-0.5">
            {props.isVerifiedPaid
              ? `Verified On-Chain Payment (${props.network.toUpperCase()})`
              : `Unpaid Payment Quote (${props.network.toUpperCase()})`}
          </p>
        </div>
        <div className="text-right font-mono">
          <div className="font-bold text-sm">{props.invoiceNo}</div>
          <div className="text-slate-600">
            Date: {props.issuedAtIso.slice(0, 10)}
          </div>
          <div className="mt-1 inline-block px-2 py-0.5 rounded border border-slate-400 font-bold text-[10px]">
            {props.isVerifiedPaid ? "VERIFIED_PAID" : "DRAFT / UNPAID"}
          </div>
        </div>
      </div>

      <div className="grid grid-cols-2 gap-6">
        <div>
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1">
            Supplier (Issuer)
          </div>
          <div className="font-bold text-sm">{props.supplierName}</div>
          <div className="font-mono mt-0.5">
            ABN:{" "}
            {props.supplierAbn ||
              "Not Provided (Potential 47% No-ABN Withholding Risk)"}
          </div>
          {props.supplierAbn && !props.isLiveAbrVerified && (
            <div className="text-[10px] text-amber-800 mt-0.5">
              ABN Format Check Only (Mod-89) — Live ABR status not verified
            </div>
          )}
          <div className="text-slate-600 mt-0.5">
            GST Basis:{" "}
            {props.gstRegistered
              ? "GST-Registered (10% Taxable Supply)"
              : "Not Registered for GST (No GST Charged)"}
          </div>
        </div>
        <div>
          <div className="text-[10px] font-bold uppercase tracking-wider text-slate-500 mb-1">
            Recipient (Buyer)
          </div>
          <div className="font-bold text-sm">
            {props.buyerName.trim() || "Counterparty"}
          </div>
          {props.buyerAbn && (
            <div className="font-mono mt-0.5">Buyer ABN: {props.buyerAbn}</div>
          )}
        </div>
      </div>

      <table className="w-full border-collapse border border-slate-300 text-xs">
        <thead>
          <tr className="bg-slate-100 text-left">
            <th className="border border-slate-300 px-3 py-2">Description</th>
            <th className="border border-slate-300 px-3 py-2 text-right">
              Qty
            </th>
            <th className="border border-slate-300 px-3 py-2 text-right">
              Excl. GST (AUD)
            </th>
            <th className="border border-slate-300 px-3 py-2 text-right">
              GST (AUD)
            </th>
            <th className="border border-slate-300 px-3 py-2 text-right">
              Total Incl. GST (AUD)
            </th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td className="border border-slate-300 px-3 py-2.5">
              {props.description}
            </td>
            <td className="border border-slate-300 px-3 py-2.5 text-right font-mono">
              1
            </td>
            <td className="border border-slate-300 px-3 py-2.5 text-right font-mono">
              {formatCentsToAud(props.subtotalExclGstCents, true)}
            </td>
            <td className="border border-slate-300 px-3 py-2.5 text-right font-mono">
              {formatCentsToAud(props.gstCents, true)}
            </td>
            <td className="border border-slate-300 px-3 py-2.5 text-right font-mono font-bold">
              {formatCentsToAud(props.totalAudCents, true)}
            </td>
          </tr>
        </tbody>
      </table>

      <div className="rounded-lg border border-slate-300 p-3.5 bg-slate-50 font-mono text-[11px] space-y-1">
        <div className="font-sans font-bold text-xs text-slate-900 mb-1">
          {props.isVerifiedPaid
            ? "Verified On-Chain Payment & Integrity Trail"
            : "Unpaid Quote Parameters (Payment Not Yet Verified)"}
        </div>
        <div>
          Quoted Asset: {props.tokenAmountFormatted} {props.tokenSymbol} (
          {props.tokenStandard}) @ 1 AUD = {props.audToTokenRate}{" "}
          {props.tokenSymbol}
        </div>
        <div className="break-all">
          Merchant Wallet: {props.recipientWallet || "Not Set"}
        </div>
        <div className="break-all">
          Invoice Reference Key: {props.referencePubkey}
        </div>
        <div className="break-all">
          SHA-256 SPL Memo Digest: {props.memoCommitment}
        </div>
        {verifiedSig ? (
          <>
            <div className="break-all">
              Verified Solana Tx Signature: {verifiedSig}
            </div>
            <div className="break-all">
              Solscan Verification: {getSolscanTxUrl(verifiedSig, props.network)}
            </div>
          </>
        ) : (
          <div className="text-rose-800 font-bold">
            Payment Status: DRAFT / UNPAID (No verified on-chain settlement
            bound to this invoice snapshot)
          </div>
        )}
      </div>

      <p className="text-[10px] text-slate-500 border-t border-slate-200 pt-2">
        Prepared using PayABN (open-source, non-custodial developer toolkit; not
        endorsed or approved by the ATO). Does not constitute TPB tax agent or
        AFSL financial advice. Australian business records generally require
        5-year retention under ATO guidance.
      </p>
    </div>
  );
}
