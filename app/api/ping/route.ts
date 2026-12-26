import { NextResponse } from "next/server";

export const dynamic = "force-dynamic";

// Reachability probe for lib/network-status.ts. Must stay dependency-free: it runs while
// other routes are suspected of being unreachable, so it must not touch sessions, wrappers
// or the file system.
export async function GET() {
  return NextResponse.json({ ok: true }, {
    headers: { "cache-control": "no-store" },
  });
}
