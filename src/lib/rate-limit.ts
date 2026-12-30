import { NextRequest } from "next/server";

export interface RateLimitResult {
  allowed: boolean;
  remaining: number;
  limit: number;
  retryAfterSec: number;
}

interface BucketEntry {
  timestamps: number[];
}

const buckets = new Map<string, BucketEntry>();
const MAX_BUCKETS = 2000;

export function resetRateLimitStore(): void {
  buckets.clear();
}

/**
 * Extracts client IP gated strictly by deployment-platform trust flags so self-hosted
 * instances cannot be bypassed by spoofed `cf-connecting-ip` / `x-real-ip` / `x-forwarded-for` headers:
 * - On Vercel (`VERCEL=1`): trusts platform-injected `x-vercel-forwarded-for` (rightmost entry).
 * - Behind Cloudflare (`TRUST_CF_HEADERS=1`): trusts `cf-connecting-ip`.
 * - Behind a trusted reverse proxy (`TRUST_PROXY_HEADERS=1`): trusts `x-real-ip` or rightmost `x-forwarded-for`.
 * - Otherwise (unconfigured self-host): groups under a single shared bucket (`untrusted-proxy-client`)
 *   so rotating spoofed headers never creates fresh rate-limit buckets.
 */
export function extractClientIp(req: NextRequest): string {
  if (process.env.VERCEL === "1") {
    const vercelFwd = req.headers.get("x-vercel-forwarded-for")?.trim();
    if (vercelFwd) {
      const parts = vercelFwd.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1]!;
    }
  }

  if (process.env.TRUST_CF_HEADERS === "1") {
    const cfIp = req.headers.get("cf-connecting-ip")?.trim();
    if (cfIp) return cfIp;
  }

  if (process.env.TRUST_PROXY_HEADERS === "1") {
    const realIp = req.headers.get("x-real-ip")?.trim();
    if (realIp) return realIp;

    const forwarded = req.headers.get("x-forwarded-for");
    if (forwarded) {
      const parts = forwarded.split(",").map((s) => s.trim()).filter(Boolean);
      if (parts.length > 0) return parts[parts.length - 1]!;
    }
  }

  return "untrusted-proxy-client";
}

export class PayloadTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Request payload exceeds ${limitBytes} byte limit.`);
    this.name = "PayloadTooLargeError";
  }
}

/**
 * Streams request body chunks and aborts immediately once `maxBytes` is exceeded,
 * preventing oversized payloads from being fully buffered into application memory.
 * Never falls back to unbounded `req.text()`.
 */
export async function readBodyWithByteLimit(
  req: NextRequest,
  maxBytes: number
): Promise<string> {
  const declaredLen = req.headers.get("content-length");
  if (declaredLen !== null) {
    const parsedLen = Number(declaredLen);
    if (Number.isFinite(parsedLen) && parsedLen > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  if (!req.body) {
    return "";
  }

  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw new PayloadTooLargeError(maxBytes);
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
  return new TextDecoder("utf-8", { fatal: false }).decode(merged);
}

/**
 * Best-effort per-instance in-memory sliding-window rate limiter.
 * In multi-instance serverless environments (e.g. Vercel), limits apply per warm instance rather than globally.
 */
export function checkRateLimit(
  scope: string,
  clientKey: string,
  limit = 30,
  windowMs = 60_000,
  nowMs = Date.now()
): RateLimitResult {
  const key = `${scope}:${clientKey}`;
  const cutoff = nowMs - windowMs;

  if (buckets.size > MAX_BUCKETS && !buckets.has(key)) {
    for (const [k, entry] of buckets.entries()) {
      const active = entry.timestamps.filter((t) => t > cutoff);
      if (active.length === 0) {
        buckets.delete(k);
      } else {
        entry.timestamps = active;
      }
      if (buckets.size <= MAX_BUCKETS / 2) break;
    }
    if (buckets.size > MAX_BUCKETS) {
      const oldestKey = buckets.keys().next().value;
      if (oldestKey) buckets.delete(oldestKey);
    }
  }

  const entry = buckets.get(key) ?? { timestamps: [] };
  const recent = entry.timestamps.filter((t) => t > cutoff);

  if (recent.length >= limit) {
    const oldest = recent[0] ?? nowMs;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
    entry.timestamps = recent;
    buckets.set(key, entry);
    return {
      allowed: false,
      remaining: 0,
      limit,
      retryAfterSec,
    };
  }

  recent.push(nowMs);
  entry.timestamps = recent;
  buckets.set(key, entry);
  return {
    allowed: true,
    remaining: Math.max(0, limit - recent.length),
    limit,
    retryAfterSec: 0,
  };
}
