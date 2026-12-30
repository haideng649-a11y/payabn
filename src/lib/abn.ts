/**
 * 11-digit Australian Business Number (ABN) Modulus-89 Checksum & ABR Lookup Adapter.
 * Format calculation reference: https://abr.business.gov.au/Help/AbnFormat
 */

export const ABN_WEIGHTS = [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19] as const;

export interface AbnValidationResult {
  valid: boolean;
  normalized: string;
  formatted: string;
  checksumSum?: number;
  checksumRemainder?: number;
  reason?: string;
}

export interface PublicSampleAbn {
  label: string;
  abn: string;
  formattedAbn: string;
  entityName: string;
  gstRegistered: boolean;
  disclaimer: string;
}

/**
 * Publicly listed Australian institution ABNs provided strictly as read-only format/lookup demo samples.
 */
export const PUBLIC_SAMPLE_ABNS: readonly PublicSampleAbn[] = [
  {
    label: "AUDC Pty Ltd (Public Registry Sample)",
    abn: "59116151136",
    formattedAbn: "59 116 151 136",
    entityName: "AUDC PTY LTD (Public Demo Sample)",
    gstRegistered: true,
    disclaimer: "Publicly listed ABR record used solely for format demonstration.",
  },
  {
    label: "Australian Taxation Office (Public Registry Sample)",
    abn: "51824753556",
    formattedAbn: "51 824 753 556",
    entityName: "AUSTRALIAN TAXATION OFFICE (Public Demo Sample)",
    gstRegistered: true,
    disclaimer: "Publicly listed ABR record used solely for format demonstration.",
  },
  {
    label: "Commonwealth Bank of Australia (Public Registry Sample)",
    abn: "48123123124",
    formattedAbn: "48 123 123 124",
    entityName: "COMMONWEALTH BANK OF AUSTRALIA (Public Demo Sample)",
    gstRegistered: true,
    disclaimer: "Publicly listed ABR record used solely for format demonstration.",
  },
] as const;

/**
 * Strips spaces, hyphens, and separators to normalize an ABN input string.
 */
export function normalizeAbn(input: string): string {
  return input.replace(/[\s-]+/g, "").trim();
}

/**
 * Formats an 11-digit ABN into standard Australian display grouping: XX XXX XXX XXX.
 */
export function formatAbn(input: string): string {
  const clean = normalizeAbn(input);
  if (!/^\d{11}$/.test(clean)) {
    return clean;
  }
  return `${clean.slice(0, 2)} ${clean.slice(2, 5)} ${clean.slice(5, 8)} ${clean.slice(8, 11)}`;
}

/**
 * Validates an 11-digit Australian Business Number using the Modulus-89 checksum formula:
 * 1. Must be exactly 11 numeric digits and must not start with '0'.
 * 2. Subtract 1 from the first digit.
 * 3. Multiply each digit by [10, 1, 3, 5, 7, 9, 11, 13, 15, 17, 19].
 * 4. Sum of weighted products must be divisible by 89 (sum % 89 === 0).
 *
 * Note: Passing Modulus-89 confirms mathematical format validity only; it does NOT prove
 * that the ABN is currently Active or GST-registered on the Australian Business Register.
 */
export function validateAbn(input: string): AbnValidationResult {
  const normalized = normalizeAbn(input);

  if (normalized.length === 0) {
    return {
      valid: false,
      normalized: "",
      formatted: "",
      reason: "ABN is empty.",
    };
  }

  if (!/^\d+$/.test(normalized)) {
    return {
      valid: false,
      normalized,
      formatted: normalized,
      reason: "ABN must contain numeric digits only.",
    };
  }

  if (normalized.length !== 11) {
    return {
      valid: false,
      normalized,
      formatted: normalized,
      reason: `ABN must be exactly 11 digits (received ${normalized.length}).`,
    };
  }

  if (normalized.startsWith("0")) {
    return {
      valid: false,
      normalized,
      formatted: formatAbn(normalized),
      reason: "11-digit ABNs cannot start with zero.",
    };
  }

  const digits = normalized.split("").map((ch) => Number(ch));
  digits[0] -= 1;

  let sum = 0;
  for (let i = 0; i < 11; i++) {
    sum += digits[i] * ABN_WEIGHTS[i];
  }

  const remainder = sum % 89;
  if (remainder !== 0) {
    return {
      valid: false,
      normalized,
      formatted: formatAbn(normalized),
      checksumSum: sum,
      checksumRemainder: remainder,
      reason: `Failed Modulus-89 format check (remainder ${remainder} !== 0).`,
    };
  }

  return {
    valid: true,
    normalized,
    formatted: formatAbn(normalized),
    checksumSum: sum,
    checksumRemainder: 0,
  };
}

export type AbrLookupSource =
  | "ABR_LIVE_API"
  | "LOCAL_MOD89_FALLBACK"
  | "INVALID_CHECKSUM";

export interface AbrLookupResult {
  validChecksum: boolean;
  abn: string;
  formattedAbn: string;
  source: AbrLookupSource;
  entityName?: string;
  abnStatus?: string;
  gstRegistered?: boolean;
  gstEffectiveFrom?: string | null;
  state?: string;
  postcode?: string;
  message: string;
}

interface RawAbrJsonPayload {
  Abn?: string;
  AbnStatus?: string;
  EntityName?: string;
  Gst?: string | null;
  AddressState?: string;
  AddressPostcode?: string;
  Message?: string;
}

/**
 * Strips JSONP wrapper e.g. `callback({...})` returned by abr.business.gov.au/json/AbnDetails.aspx
 */
export function parseAbrJsonpResponse(rawText: string): RawAbrJsonPayload {
  const trimmed = rawText.trim();
  const match = trimmed.match(/^[a-zA-Z0-9_$]+\(([\s\S]*)\)\s*;?$/);
  const jsonText = match ? match[1] : trimmed;
  return JSON.parse(jsonText) as RawAbrJsonPayload;
}

/**
 * Server-side ABR live lookup adapter with explicit fallback to local Modulus-89 format check
 * whenever ABR_GUID is not configured or the upstream ABR endpoint is unavailable.
 * Validates that the returned ABR record's ABN matches the requested ABN and never fabricates 'Active' status.
 */
export async function lookupAbnWithFallback(
  abnInput: string,
  abrGuid?: string,
  fetchImpl: typeof fetch = fetch
): Promise<AbrLookupResult> {
  const localCheck = validateAbn(abnInput);
  if (!localCheck.valid) {
    return {
      validChecksum: false,
      abn: localCheck.normalized,
      formattedAbn: localCheck.formatted,
      source: "INVALID_CHECKSUM",
      message: localCheck.reason ?? "Invalid ABN format checksum.",
    };
  }

  const trimmedGuid = abrGuid?.trim() ?? "";
  if (!trimmedGuid) {
    return {
      validChecksum: true,
      abn: localCheck.normalized,
      formattedAbn: localCheck.formatted,
      source: "LOCAL_MOD89_FALLBACK",
      message:
        "Format Check Only (Mod-89) — Not verified against live ABR for Active/GST status (set ABR_GUID to query abr.business.gov.au).",
    };
  }

  const endpoint = new URL("https://abr.business.gov.au/json/AbnDetails.aspx");
  endpoint.searchParams.set("abn", localCheck.normalized);
  endpoint.searchParams.set("guid", trimmedGuid);
  endpoint.searchParams.set("callback", "payabnCallback");

  try {
    const response = await fetchImpl(endpoint.toString(), {
      method: "GET",
      headers: { Accept: "application/javascript, application/json" },
      signal: AbortSignal.timeout(8000),
      redirect: "manual",
    });

    if (!response.ok) {
      return {
        validChecksum: true,
        abn: localCheck.normalized,
        formattedAbn: localCheck.formatted,
        source: "LOCAL_MOD89_FALLBACK",
        message: `Format Check Only (Mod-89) — ABR live endpoint returned HTTP ${response.status}; Active/GST status not verified.`,
      };
    }

    const MAX_ABR_RESPONSE_BYTES = 65_536;
    const declaredAbrLen = response.headers?.get?.("content-length");
    if (
      declaredAbrLen &&
      Number.isFinite(Number(declaredAbrLen)) &&
      Number(declaredAbrLen) > MAX_ABR_RESPONSE_BYTES
    ) {
      return {
        validChecksum: true,
        abn: localCheck.normalized,
        formattedAbn: localCheck.formatted,
        source: "LOCAL_MOD89_FALLBACK",
        message:
          "Format Check Only (Mod-89) — ABR live response exceeded size ceiling; Active/GST status not verified.",
      };
    }

    // Stream upstream response body and cancel immediately if it exceeds 64 KB (even without Content-Length)
    let bodyText = "";
    if (response.body) {
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          totalBytes += value.byteLength;
          if (totalBytes > MAX_ABR_RESPONSE_BYTES) {
            await reader.cancel().catch(() => undefined);
            return {
              validChecksum: true,
              abn: localCheck.normalized,
              formattedAbn: localCheck.formatted,
              source: "LOCAL_MOD89_FALLBACK",
              message:
                "Format Check Only (Mod-89) — ABR live response exceeded 64 KB streaming ceiling; Active/GST status not verified.",
            };
          }
          chunks.push(value);
        }
      } finally {
        reader.releaseLock();
      }
      const merged = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        merged.set(chunk, offset);
        offset += chunk.byteLength;
      }
      bodyText = new TextDecoder("utf-8", { fatal: false }).decode(merged);
    } else {
      return {
        validChecksum: true,
        abn: localCheck.normalized,
        formattedAbn: localCheck.formatted,
        source: "LOCAL_MOD89_FALLBACK",
        message:
          "Format Check Only (Mod-89) — ABR live response body was empty; Active/GST status not verified.",
      };
    }
    const parsed = parseAbrJsonpResponse(bodyText);

    if (parsed.Message && parsed.Message.trim().length > 0 && !parsed.Abn) {
      return {
        validChecksum: true,
        abn: localCheck.normalized,
        formattedAbn: localCheck.formatted,
        source: "LOCAL_MOD89_FALLBACK",
        message:
          "Format Check Only (Mod-89) — ABR live registry returned an error/notice for this query; Active/GST status not verified.",
      };
    }

    const returnedAbn = normalizeAbn(parsed.Abn ?? "");
    if (returnedAbn !== localCheck.normalized) {
      return {
        validChecksum: true,
        abn: localCheck.normalized,
        formattedAbn: localCheck.formatted,
        source: "LOCAL_MOD89_FALLBACK",
        message:
          "Format Check Only (Mod-89) — Rejected live ABR payload because returned ABN did not match requested ABN.",
      };
    }

    const abnStatus =
      typeof parsed.AbnStatus === "string" && parsed.AbnStatus.trim().length > 0
        ? parsed.AbnStatus.trim()
        : "Unknown";
    const isActiveAbn = abnStatus.toLowerCase() === "active";

    const gstDate =
      typeof parsed.Gst === "string" && parsed.Gst.trim().length > 0
        ? parsed.Gst.trim()
        : null;

    // Only treat GST as active when ABN itself is Active
    const effectiveGstRegistered = isActiveAbn && Boolean(gstDate);

    return {
      validChecksum: true,
      abn: localCheck.normalized,
      formattedAbn: localCheck.formatted,
      source: "ABR_LIVE_API",
      entityName:
        typeof parsed.EntityName === "string" &&
        parsed.EntityName.trim().length > 0
          ? parsed.EntityName.trim()
          : undefined,
      abnStatus,
      gstRegistered: effectiveGstRegistered,
      gstEffectiveFrom: effectiveGstRegistered ? gstDate : null,
      state: parsed.AddressState || undefined,
      postcode: parsed.AddressPostcode || undefined,
      message: !isActiveAbn
        ? `Live ABR record: ${parsed.EntityName ?? localCheck.formatted} (Status: ${abnStatus} — NOT Active; do not rely on as active ABN/GST registration).`
        : gstDate
          ? `Live ABR record: ${parsed.EntityName ?? localCheck.formatted} (Status: ${abnStatus}, GST registered from ${gstDate}).`
          : `Live ABR record: ${parsed.EntityName ?? localCheck.formatted} (Status: ${abnStatus}, NOT registered for GST).`,
    };
  } catch {
    return {
      validChecksum: true,
      abn: localCheck.normalized,
      formattedAbn: localCheck.formatted,
      source: "LOCAL_MOD89_FALLBACK",
      message:
        "Format Check Only (Mod-89) — ABR live endpoint unreachable or timed out; Active/GST status not verified.",
    };
  }
}
