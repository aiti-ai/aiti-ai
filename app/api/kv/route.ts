import { NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import {
  KvConflictError,
  KvError,
  readKv,
  updateKv,
  type KvUpdateRequest,
} from "@/lib/kv-store";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// Generic key/value state for UI clients and extensions: one JSON document per
// category under `<dataRoot>/pi-web-core/kv/` (dev/prod instances are isolated by
// the data root). Values are small and non-secret; writes are optimistic (ifRev).

const NO_STORE = { "Cache-Control": "no-store" };
/** A request is a few small values; anything larger is refused before parsing. */
const MAX_REQUEST_BYTES = 1024 * 1024;

function failure(status: number, reason: string, error: string) {
  return NextResponse.json({ ok: false, reason, error } satisfies { ok: false; reason: string; error: string }, { status, headers: NO_STORE });
}

// GET /api/kv?category=<slug> — the category's revision and values.
export async function GET(req: Request) {
  if (!isApiRequestAllowed(req)) return failure(403, "request-denied", "Untrusted API request");
  const category = new URL(req.url).searchParams.get("category") ?? "";
  try {
    const snapshot = readKv(category);
    return NextResponse.json({ ok: true, category, ...snapshot }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof KvError) return failure(error.status, error.reason, error.message);
    return failure(500, "internal", errorMessage(error));
  }
}

// POST /api/kv { category, ifRev?, ops: [{op:"set"|"delete", key, value?}] } | { category, clear: true }
// Answers with the new revision and values; a stale ifRev answers 409 with the
// current snapshot so the client can merge and retry.
export async function POST(req: Request) {
  if (!isApiRequestAllowed(req)) return failure(403, "request-denied", "Untrusted API request");
  if (!hasJsonContentType(req)) return failure(415, "content-type", "Content-Type must be application/json");
  const declared = Number(req.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > MAX_REQUEST_BYTES) {
    return failure(413, "request-too-large", `Request body is larger than ${MAX_REQUEST_BYTES} bytes`);
  }

  let body: unknown;
  try {
    // Read as text first: Content-Length can be absent (chunked) or lie, and the body is a
    // handful of small values — refuse before JSON.parse buffers an oversized document.
    const text = await req.text();
    if (Buffer.byteLength(text, "utf8") > MAX_REQUEST_BYTES) {
      return failure(413, "request-too-large", `Request body is larger than ${MAX_REQUEST_BYTES} bytes`);
    }
    body = JSON.parse(text);
  } catch {
    return failure(400, "invalid-request", "Invalid JSON body");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) {
    return failure(400, "invalid-request", "Expected a JSON object");
  }
  const record = body as Record<string, unknown>;
  if (typeof record.category !== "string") return failure(400, "category", "category is required");

  const request: KvUpdateRequest = {};
  if (record.ifRev !== undefined) request.ifRev = record.ifRev as number;
  if (record.clear !== undefined) request.clear = record.clear === true;
  if (record.ops !== undefined) request.ops = record.ops as KvUpdateRequest["ops"];

  try {
    const snapshot = await updateKv(record.category, request);
    return NextResponse.json({ ok: true, category: record.category, ...snapshot }, { headers: NO_STORE });
  } catch (error) {
    if (error instanceof KvConflictError) {
      return NextResponse.json(
        { ok: false, reason: error.reason, error: error.message, category: record.category, ...error.snapshot },
        { status: error.status, headers: NO_STORE },
      );
    }
    if (error instanceof KvError) return failure(error.status, error.reason, error.message);
    return failure(500, "internal", errorMessage(error));
  }
}