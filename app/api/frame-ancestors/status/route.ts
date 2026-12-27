import { NextRequest, NextResponse } from "next/server";
import { originMayFrame } from "@/lib/frame-ancestors";
import { externalOrigin } from "@/lib/request-origin";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

// GET /api/frame-ancestors/status?origin=<scheme://host[:port]>
//
// Polled by the /frame-check page while it waits for the user to confirm in another window.
// Answers only "may this origin frame us now" — the allow-list itself is not exposed. Public and
// side-effect free: a cross-site iframe may not carry the session cookie, and this page must still
// be able to explain itself. Same-origin is always allowed (CSP 'self'), which keeps this endpoint
// consistent with proxy.ts.
export async function GET(req: NextRequest): Promise<Response> {
  const origin = (req.nextUrl.searchParams.get("origin") || "").trim();
  const allowed = origin ? originMayFrame(origin, externalOrigin(req.headers, req.nextUrl.origin)) : false;
  return NextResponse.json({ allowed }, { headers: { "cache-control": "no-store" } });
}
