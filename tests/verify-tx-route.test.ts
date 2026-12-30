import { NextRequest } from "next/server";
import { Keypair } from "@solana/web3.js";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { POST } from "../src/app/api/verify-tx/route";
import { DEMO_ONLY_DEVNET_RECIPIENTS } from "../src/lib/demo-fixtures";
import { resetRateLimitStore } from "../src/lib/rate-limit";

function buildJsonRequest(rawBody: string): NextRequest {
  return new NextRequest("https://payabn.example/api/verify-tx", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: rawBody,
  });
}

describe("POST /api/verify-tx Hardened Route Validation & Error Redaction (P0-05)", () => {
  const validRecipient = Keypair.generate().publicKey.toBase58();
  const validReference = Keypair.generate().publicKey.toBase58();
  const originalEnv = process.env.SOLANA_DEVNET_RPC;
  const originalTrustProxy = process.env.TRUST_PROXY_HEADERS;

  beforeEach(() => {
    resetRateLimitStore();
    delete process.env.TRUST_PROXY_HEADERS;
  });

  afterEach(() => {
    resetRateLimitStore();
    process.env.SOLANA_DEVNET_RPC = originalEnv;
    if (originalTrustProxy === undefined) {
      delete process.env.TRUST_PROXY_HEADERS;
    } else {
      process.env.TRUST_PROXY_HEADERS = originalTrustProxy;
    }
    vi.restoreAllMocks();
  });

  it("rejects null JSON body, arrays, and malformed JSON with HTTP 400", async () => {
    const nullRes = await POST(buildJsonRequest("null"));
    expect(nullRes.status).toBe(400);

    const arrRes = await POST(buildJsonRequest("[]"));
    expect(arrRes.status).toBe(400);

    const badJsonRes = await POST(buildJsonRequest("{bad-json"));
    expect(badJsonRes.status).toBe(400);
  });

  it("rejects invalid requiredCommitment values instead of silently downgrading", async () => {
    const res = await POST(
      buildJsonRequest(
        JSON.stringify({
          network: "mainnet",
          recipient: validRecipient,
          tokenSymbol: "USDC",
          expectedBaseUnits: "1000000",
          reference: validReference,
          requiredCommitment: "processed",
        })
      )
    );
    expect(res.status).toBe(400);
    const body = await res.json();
    expect(body.error).toContain("requiredCommitment");
  });

  it("rejects malformed expiresAt and issuedAt ISO timestamps with HTTP 400", async () => {
    const badExpiry = await POST(
      buildJsonRequest(
        JSON.stringify({
          network: "devnet",
          recipient: validRecipient,
          tokenSymbol: "SOL",
          expectedBaseUnits: "11000000",
          reference: validReference,
          expiresAt: "2026-02-30T12:00:00Z",
        })
      )
    );
    expect(badExpiry.status).toBe(400);

    const badIssued = await POST(
      buildJsonRequest(
        JSON.stringify({
          network: "devnet",
          recipient: validRecipient,
          tokenSymbol: "SOL",
          expectedBaseUnits: "11000000",
          reference: validReference,
          issuedAt: "not-an-iso-timestamp",
        })
      )
    );
    expect(badIssued.status).toBe(400);
  });

  it("rejects expectedBaseUnits exceeding u64 max (18446744073709551615) or <= 0 with HTTP 400", async () => {
    const overU64 = await POST(
      buildJsonRequest(
        JSON.stringify({
          network: "devnet",
          recipient: validRecipient,
          tokenSymbol: "SOL",
          expectedBaseUnits: "18446744073709551616", // u64 max + 1
          reference: validReference,
        })
      )
    );
    expect(overU64.status).toBe(400);

    const zeroAmt = await POST(
      buildJsonRequest(
        JSON.stringify({
          network: "devnet",
          recipient: validRecipient,
          tokenSymbol: "SOL",
          expectedBaseUnits: "0",
          reference: validReference,
        })
      )
    );
    expect(zeroAmt.status).toBe(400);
  });

  it("P0-01: rejects keyless demo Devnet wallet on Mainnet at the API layer with HTTP 400", async () => {
    const demoWallet = Array.from(DEMO_ONLY_DEVNET_RECIPIENTS)[0]!;
    const res = await POST(
      buildJsonRequest(
        JSON.stringify({
          network: "mainnet",
          recipient: demoWallet,
          tokenSymbol: "AUDD",
          expectedBaseUnits: "110000000",
          reference: validReference,
        })
      )
    );
    expect(res.status).toBe(400);
  });

  it("redacts sensitive RPC URLs and API keys from HTTP 502 error responses", async () => {
    const secretUrl =
      "https://private-solana-node.internal.example/v2/?api-key=SUPER_SECRET_RPC_KEY_98765";
    process.env.SOLANA_DEVNET_RPC = secretUrl;

    vi.spyOn(globalThis, "fetch").mockRejectedValue(
      new Error(`Fetch failed against ${secretUrl}: 401 Unauthorized`)
    );

    const res = await POST(
      buildJsonRequest(
        JSON.stringify({
          network: "devnet",
          recipient: validRecipient,
          tokenSymbol: "SOL",
          expectedBaseUnits: "11000000",
          reference: validReference,
        })
      )
    );

    expect(res.status).toBe(502);
    const rawText = await res.text();
    expect(rawText).not.toContain("SUPER_SECRET_RPC_KEY_98765");
    expect(rawText).not.toContain("private-solana-node.internal.example");
  });

  it("P0-07: redacts simulated RPC credentials, base64 Bearer tokens (+/=), and standalone ?key= params in E2E script error logger", async () => {
    const { redactLogMessage } = await import("../scripts/devnet_e2e_proof.mjs");
    const leaked = new Error(
      "RPC failed at https://rpc.helius.example/v0/?api-key=SECRET_KEY_12345 with Authorization: Bearer abc+/TEST== and query ?key=STANDALONE_KEY_999"
    );
    const sanitized = redactLogMessage(leaked);
    expect(sanitized).toContain("[REDACTED_URL:rpc.helius.example]");
    expect(sanitized).not.toContain("SECRET_KEY_12345");
    expect(sanitized).not.toContain("abc+/TEST==");
    expect(sanitized).not.toContain("STANDALONE_KEY_999");
    expect(sanitized).toContain("Bearer [REDACTED]");
    expect(sanitized).toContain("?key=[REDACTED]");
  });

  it("enforces 8 KB request body cap (HTTP 413) and sliding-window rate limit (HTTP 429)", async () => {
    const oversized = JSON.stringify({ pad: "x".repeat(9000) });
    const tooBigRes = await POST(buildJsonRequest(oversized));
    expect(tooBigRes.status).toBe(413);

    resetRateLimitStore();
    process.env.TRUST_PROXY_HEADERS = "1";
    // 30 requests within window pass rate limiter (return 400 on invalid JSON), 31st returns 429 with Retry-After
    for (let i = 0; i < 30; i++) {
      const r = await POST(
        new NextRequest("https://payabn.example/api/verify-tx", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "x-forwarded-for": "203.0.113.42",
          },
          body: "null",
        })
      );
      expect(r.status).toBe(400);
    }

    const limitedRes = await POST(
      new NextRequest("https://payabn.example/api/verify-tx", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "203.0.113.42",
        },
        body: "null",
      })
    );
    expect(limitedRes.status).toBe(429);
    expect(Number(limitedRes.headers.get("Retry-After"))).toBeGreaterThan(0);

    // Spoofing the leftmost x-forwarded-for entry does NOT bypass rate limit when rightmost proxy IP is unchanged
    const spoofedLeftRes = await POST(
      new NextRequest("https://payabn.example/api/verify-tx", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-forwarded-for": "198.51.100.99, 203.0.113.42",
        },
        body: "null",
      })
    );
    expect(spoofedLeftRes.status).toBe(429);

    // Mainnet cannot be downgraded to 'confirmed'
    resetRateLimitStore();
    const downgradeRes = await POST(
      buildJsonRequest(
        JSON.stringify({
          network: "mainnet",
          recipient: validRecipient,
          tokenSymbol: "USDC",
          expectedBaseUnits: "1000000",
          reference: validReference,
          requiredCommitment: "confirmed",
        })
      )
    );
    expect(downgradeRes.status).toBe(400);
    const downgradeBody = await downgradeRes.json();
    expect(downgradeBody.error).toContain("finalized");
  });
});
