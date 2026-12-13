import { NextRequest, NextResponse } from "next/server";
import { RUNTIME_ALLOW_TTL_MS, isValidFrameAncestorSource, registerFrameAncestor } from "@/lib/frame-ancestors";
import { persistFrameAncestor } from "@/lib/frame-ancestors-store";
import { externalOrigin } from "@/lib/request-origin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// POST /api/frame-ancestors/allow  { origin, remember?: boolean }
//
// Called ONLY by the confirmation page (app/allow). Deliberately a POST behind three gates:
//   1. authentication — proxy.ts does not exempt this path (a cross-site page cannot reach it);
//   2. same-origin source — Origin/Referer must equal this instance, and Sec-Fetch-Site must be
//      same-origin, so a third-party page cannot submit on the user's behalf (no silent allow);
//   3. explicit user click on the confirmation page (the page never auto-submits).
//
// The allowance is time-boxed (RUNTIME_ALLOW_TTL_MS, renewed by vhost traffic). It is written to
// frame-ancestors.json only when the user ticked "remember", so the default leaves no trace.
export async function POST(req: NextRequest): Promise<Response> {
  const self = externalOrigin(req.headers, req.nextUrl.origin);
  const site = req.headers.get("sec-fetch-site");
  const origin = req.headers.get("origin");
  const referer = req.headers.get("referer");
  let sameOrigin = false;
  if (site === "same-origin" && origin) sameOrigin = origin === self;
  else if (origin) sameOrigin = origin === self;
  else if (referer) {
    try {
      sameOrigin = new URL(referer).origin === self;
    } catch {
      sameOrigin = false;
    }
  }
  if (!sameOrigin) {
    return NextResponse.json({ ok: false, error: "cross-origin request refused", self, site, origin, referer }, { status: 403 });
  }

  const body = (await req.json().catch(() => null)) as { origin?: string; remember?: boolean } | null;
  const target = String(body?.origin ?? "").trim().replace(/\/+$/, "");
  if (!isValidFrameAncestorSource(target)) {
    return NextResponse.json({ ok: false, error: "invalid origin" }, { status: 400 });
  }

  const stored = registerFrameAncestor(target, RUNTIME_ALLOW_TTL_MS);
  if (!stored) {
    return NextResponse.json({ ok: false, error: "allow-list full" }, { status: 429 });
  }
  const remembered = body?.remember === true ? persistFrameAncestor(target) !== null : false;
  return NextResponse.json(
    {
      ok: true,
      origin: stored,
      ttlMs: RUNTIME_ALLOW_TTL_MS,
      persisted: remembered,
      expiresAt: remembered ? null : Date.now() + RUNTIME_ALLOW_TTL_MS,
    },
    { headers: { "cache-control": "no-store" } },
  );
}
