import { describe, expect, it } from "vitest";
import {
  PUBLIC_SAMPLE_ABNS,
  formatAbn,
  lookupAbnWithFallback,
  normalizeAbn,
  parseAbrJsonpResponse,
  validateAbn,
} from "../src/lib/abn";

describe("ABN Modulus-89 Format Check & Hardened ABR Adapter", () => {
  it("validates official Australian 11-digit ABNs with spaces, hyphens, or raw digits", () => {
    expect(validateAbn("51 824 753 556").valid).toBe(true); // ATO
    expect(validateAbn("59-116-151-136").valid).toBe(true); // AUDC Pty Ltd
    expect(validateAbn("48123123124").valid).toBe(true); // CBA
    expect(validateAbn("33 051 775 556").valid).toBe(true); // Telstra

    for (const sample of PUBLIC_SAMPLE_ABNS) {
      const check = validateAbn(sample.abn);
      expect(check.valid).toBe(true);
      expect(check.formatted).toBe(sample.formattedAbn);
    }
  });

  it("rejects single-digit typos that fail Modulus-89 checksum", () => {
    const res = validateAbn("51 824 753 557");
    expect(res.valid).toBe(false);
    expect(res.checksumRemainder).not.toBe(0);
    expect(res.reason).toContain("Modulus-89");
  });

  it("rejects wrong digit lengths, leading zeroes, empty strings, and non-numeric inputs", () => {
    expect(validateAbn("").valid).toBe(false);
    expect(validateAbn("5182475355").valid).toBe(false);
    expect(validateAbn("518247535560").valid).toBe(false);
    expect(validateAbn("01824753556").valid).toBe(false);
    expect(validateAbn("5182475355A").valid).toBe(false);
  });

  it("normalizes and formats ABNs into XX XXX XXX XXX", () => {
    expect(normalizeAbn(" 59 116-151 136 ")).toBe("59116151136");
    expect(formatAbn("59116151136")).toBe("59 116 151 136");
    expect(formatAbn("12345")).toBe("12345");
  });

  it("degrades to LOCAL_MOD89_FALLBACK with explicit Format Check Only notice when ABR_GUID is absent", async () => {
    const res = await lookupAbnWithFallback("59 116 151 136", undefined);
    expect(res.validChecksum).toBe(true);
    expect(res.source).toBe("LOCAL_MOD89_FALLBACK");
    expect(res.message).toContain("Format Check Only (Mod-89)");
  });

  it("parses live ABR JSONP payloads and extracts GST registration status", async () => {
    const rawJsonp =
      'payabnCallback({"Abn":"59116151136","AbnStatus":"Active","EntityName":"AUDC PTY LTD","Gst":"2022-07-01","AddressState":"VIC","AddressPostcode":"3000","Message":""})';
    const parsed = parseAbrJsonpResponse(rawJsonp);
    expect(parsed.EntityName).toBe("AUDC PTY LTD");

    const mockFetch = (async () =>
      new Response(rawJsonp, { status: 200 })) as unknown as typeof fetch;

    const liveRes = await lookupAbnWithFallback(
      "59116151136",
      "test-guid-123",
      mockFetch
    );
    expect(liveRes.source).toBe("ABR_LIVE_API");
    expect(liveRes.gstRegistered).toBe(true);
    expect(liveRes.abnStatus).toBe("Active");
    expect(liveRes.entityName).toBe("AUDC PTY LTD");
  });

  it("P0-07: rejects live ABR response when returned ABN mismatches requested ABN", async () => {
    const mismatchedJsonp =
      'payabnCallback({"Abn":"51824753556","AbnStatus":"Active","EntityName":"WRONG ENTITY","Gst":"2010-07-01","Message":""})';
    const mockFetch = (async () =>
      new Response(mismatchedJsonp, { status: 200 })) as unknown as typeof fetch;

    const res = await lookupAbnWithFallback(
      "59 116 151 136",
      "test-guid-123",
      mockFetch
    );
    expect(res.source).toBe("LOCAL_MOD89_FALLBACK");
    expect(res.entityName).toBeUndefined();
    expect(res.message).toContain("did not match requested ABN");
  });

  it("P0-07: reports 'Unknown' instead of fabricating 'Active' when AbnStatus is missing in ABR payload", async () => {
    const missingStatusJsonp =
      'payabnCallback({"Abn":"59116151136","AbnStatus":"","EntityName":"AUDC PTY LTD","Gst":"","Message":""})';
    const mockFetch = (async () =>
      new Response(missingStatusJsonp, { status: 200 })) as unknown as typeof fetch;

    const res = await lookupAbnWithFallback(
      "59116151136",
      "test-guid-123",
      mockFetch
    );
    expect(res.source).toBe("ABR_LIVE_API");
    expect(res.abnStatus).toBe("Unknown");
    expect(res.gstRegistered).toBe(false);
  });
});
