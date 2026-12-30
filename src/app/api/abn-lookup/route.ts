import { NextRequest, NextResponse } from "next/server";
import { lookupAbnWithFallback } from "@/lib/abn";
import { checkRateLimit, extractClientIp } from "@/lib/rate-limit";

export const runtime = "nodejs";
const MAX_BODY_BYTES = 4096;

function validateRawAbnParam(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0 || trimmed.length > 32) {
    return null;
  }
  if (!/^[0-9\s-]+$/.test(trimmed)) {
    return null;
  }
  return trimmed;
}

export async function GET(req: NextRequest) {
  const rl = checkRateLimit("abn-lookup", extractClientIp(req), 30, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      { ok: false, error: "Too many ABN lookup requests. Please retry shortly." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
    );
  }

  const rawAbn = req.nextUrl.searchParams.get("abn");
  const safeAbn = validateRawAbnParam(rawAbn);
  if (!safeAbn) {
    return NextResponse.json(
      {
        ok: false,
        error: "Provide a valid numeric 11-digit ABN parameter.",
      },
      { status: 400 }
    );
  }

  const result = await lookupAbnWithFallback(safeAbn, process.env.ABR_GUID);
  return NextResponse.json({ ok: true, result });
}

export async function POST(req: NextRequest) {
  const rl = checkRateLimit("abn-lookup", extractClientIp(req), 30, 60_000);
  if (!rl.allowed) {
    return NextResponse.json(
      { ok: false, error: "Too many ABN lookup requests. Please retry shortly." },
      { status: 429, headers: { "Retry-After": String(rl.retryAfterSec) } }
    );
  }

  let rawText: string;
  try {
    rawText = await req.text();
  } catch {
    return NextResponse.json(
      { ok: false, error: "Unable to read request body." },
      { status: 400 }
    );
  }

  if (Buffer.byteLength(rawText, "utf8") > MAX_BODY_BYTES) {
    return NextResponse.json(
      { ok: false, error: "Request payload exceeds 4 KB limit." },
      { status: 413 }
    );
  }

  let body: unknown;
  try {
    body = JSON.parse(rawText);
  } catch {
    return NextResponse.json(
      { ok: false, error: "Invalid JSON request body." },
      { status: 400 }
    );
  }

  const rawAbn =
    body && typeof body === "object" && "abn" in body
      ? (body as { abn?: unknown }).abn
      : undefined;
  const safeAbn = validateRawAbnParam(rawAbn);
  if (!safeAbn) {
    return NextResponse.json(
      {
        ok: false,
        error: "Provide a valid numeric 11-digit ABN in request body.",
      },
      { status: 400 }
    );
  }

  const result = await lookupAbnWithFallback(safeAbn, process.env.ABR_GUID);
  return NextResponse.json({ ok: true, result });
}
