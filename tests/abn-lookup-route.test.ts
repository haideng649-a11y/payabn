import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET, POST } from "../src/app/api/abn-lookup/route";
import { lookupAbnWithFallback } from "../src/lib/abn";
import { extractClientIp, resetRateLimitStore } from "../src/lib/rate-limit";

describe("GET/POST /api/abn-lookup Route & ABR Cancelled/Size Guards", () => {
  const origEnv = { ...process.env };

  beforeEach(() => {
    resetRateLimitStore();
    delete process.env.ABR_GUID;
    delete process.env.VERCEL;
    delete process.env.TRUST_CF_HEADERS;
    delete process.env.TRUST_PROXY_HEADERS;
  });

  afterEach(() => {
    resetRateLimitStore();
    process.env = { ...origEnv };
    vi.restoreAllMocks();
  });

  it("handles valid GET and POST ABN lookups with LOCAL_MOD89_FALLBACK and rejects oversized POST body (HTTP 413)", async () => {
    const getRes = await GET(
      new NextRequest("https://payabn.example/api/abn-lookup?abn=59116151136")
    );
    expect(getRes.status).toBe(200);
    const getBody = await getRes.json();
    expect(getBody.ok).toBe(true);
    expect(getBody.result.source).toBe("LOCAL_MOD89_FALLBACK");
    expect(getBody.result.validChecksum).toBe(true);

    const postRes = await POST(
      new NextRequest("https://payabn.example/api/abn-lookup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ abn: "59 116 151 136" }),
      })
    );
    expect(postRes.status).toBe(200);
    const postBody = await postRes.json();
    expect(postBody.result.source).toBe("LOCAL_MOD89_FALLBACK");

    const bigRes = await POST(
      new NextRequest("https://payabn.example/api/abn-lookup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ abn: "59116151136", pad: "a".repeat(5000) }),
      })
    );
    expect(bigRes.status).toBe(413);
  });

  it("treats Cancelled ABR records as non-GST-active and redacts raw ABR error messages", async () => {
    const cancelledFetch = (async () =>
      new Response(
        `payabnCallback(${JSON.stringify({
          Abn: "59116151136",
          AbnStatus: "Cancelled",
          EntityName: "Old Closed Pty Ltd",
          Gst: "2010-07-01",
        })})`,
        { status: 200 }
      )) as unknown as typeof fetch;

    const cancelledRes = await lookupAbnWithFallback(
      "59116151136",
      "test-guid-1234",
      cancelledFetch
    );
    expect(cancelledRes.source).toBe("ABR_LIVE_API");
    expect(cancelledRes.abnStatus).toBe("Cancelled");
    expect(cancelledRes.gstRegistered).toBe(false);
    expect(cancelledRes.message).toContain("NOT Active");

    const errMsgFetch = (async () =>
      new Response(
        `payabnCallback(${JSON.stringify({
          Message: "Internal GUID=SECRET_UPSTREAM_MSG",
        })})`,
        { status: 200 }
      )) as unknown as typeof fetch;

    const errRes = await lookupAbnWithFallback(
      "59116151136",
      "test-guid-1234",
      errMsgFetch
    );
    expect(errRes.source).toBe("LOCAL_MOD89_FALLBACK");
    expect(errRes.message).not.toContain("SECRET_UPSTREAM_MSG");

    // B-01: Streaming 64 KB cap aborts oversized upstream body before remaining chunks are pulled
    let canceled = false;
    let chunksPulled = 0;
    const hugeStream = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        controller.enqueue(new Uint8Array(40_000).fill(65));
        if (chunksPulled >= 5) {
          controller.close();
        }
      },
      cancel() {
        canceled = true;
      },
    });
    const hugeFetch = (async () =>
      new Response(hugeStream, { status: 200 })) as unknown as typeof fetch;

    const hugeRes = await lookupAbnWithFallback(
      "59116151136",
      "test-guid-1234",
      hugeFetch
    );
    expect(hugeRes.source).toBe("LOCAL_MOD89_FALLBACK");
    expect(hugeRes.message).toContain("64 KB streaming ceiling");
    expect(canceled).toBe(true);
    expect(chunksPulled).toBeLessThan(5);
  });

  it("gates proxy IP header trust strictly by platform env flags (VERCEL=1 / TRUST_PROXY_HEADERS=1)", () => {
    const spoofedReq = new NextRequest("https://payabn.example/api/verify-tx", {
      headers: {
        "cf-connecting-ip": "198.51.100.1",
        "x-real-ip": "198.51.100.2",
        "x-forwarded-for": "198.51.100.3, 203.0.113.10",
        "x-vercel-forwarded-for": "203.0.113.99",
      },
    });
    // Without platform flags, spoofed headers are ignored (shared bucket)
    expect(extractClientIp(spoofedReq)).toBe("untrusted-proxy-client");

    process.env.VERCEL = "1";
    expect(extractClientIp(spoofedReq)).toBe("203.0.113.99");

    delete process.env.VERCEL;
    process.env.TRUST_PROXY_HEADERS = "1";
    expect(extractClientIp(spoofedReq)).toBe("198.51.100.2");
  });
});
