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

export function extractClientIp(req: NextRequest): string {
  const forwarded = req.headers.get("x-forwarded-for");
  if (forwarded) {
    const first = forwarded.split(",")[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get("x-real-ip")?.trim();
  if (realIp) return realIp;
  return "unknown-client";
}

/**
 * Lightweight in-memory sliding-window rate limiter to protect unauthenticated RPC/ABR proxy routes
 * from casual abuse on public deployments.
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

  // Bounded eviction to prevent unbounded memory growth under IP-spray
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
