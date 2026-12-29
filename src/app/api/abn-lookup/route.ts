import { NextRequest, NextResponse } from "next/server";
import { lookupAbnWithFallback } from "@/lib/abn";

export const runtime = "nodejs";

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
  let body: unknown;
  try {
    body = await req.json();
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
