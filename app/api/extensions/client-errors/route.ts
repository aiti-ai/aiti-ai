import { NextRequest, NextResponse } from "next/server";
import { isApiRequestAllowed } from "@/lib/request-security";
import { sliceText } from "@/lib/text-cut.ts";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/extensions/client-errors — mirror client-side extension errors into
// the server log. The browser already surfaces these to the user (bottom-left ⚠
// panel: message/stack/copy/retry/emergency-AI), but installed-base breakage
// (e.g. cold-start render crashes on npm/archive installs) was invisible to the
// operator without browser devtools. The client posts fire-and-forget on every
// registerExtSlotError (render boundary / load failures / uncaught handlers);
// this endpoint writes one structured console.warn per entry.
// Caps: 10 entries/request, truncated fields, so a broken extension cannot spam
// the log unbounded (the client dedupes per error id as well).

const MAX_ENTRIES = 10;
const MAX_MESSAGE = 2000;
const MAX_STACK = 4000;
const MAX_FIELD = 200;

function clean(v: unknown, cap = MAX_FIELD): string {
  const s = typeof v === "string" ? v : v == null ? "" : String(v);
  return s.length > cap ? sliceText(s, 0, cap) + "…" : s;
}

export async function POST(req: NextRequest): Promise<Response> {
  if (!isApiRequestAllowed(req)) return NextResponse.json({ error: "forbidden" }, { status: 403 });
  try {
    const body = await req.json().catch(() => null);
    const raw = Array.isArray((body as { entries?: unknown[] })?.entries) ? (body as { entries: unknown[] }).entries : [];
    const entries = raw.slice(0, MAX_ENTRIES);
    for (const e of entries) {
      const rec = (e ?? {}) as Record<string, unknown>;
      const line = [
        `[ext][client] kind=${clean(rec.kind, 20) || "unknown"}`,
        `ext=${clean(rec.extId, 100) || "?"}`,
        `slot=${clean(rec.slot, 60) || "-"}`,
        `item=${clean(rec.itemId, 120) || "-"}`,
        `message=${clean(rec.message, MAX_MESSAGE) || "unknown error"}`,
      ].join(" ");
      console.warn(line);
      if (rec.stack) console.warn(clean(rec.stack, MAX_STACK));
    }
    return NextResponse.json({ ok: true, accepted: entries.length });
  } catch {
    return NextResponse.json({ ok: false }, { status: 400 });
  }
}
