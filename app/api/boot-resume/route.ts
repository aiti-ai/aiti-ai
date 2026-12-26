import { NextResponse } from "next/server";
import {
  readBootResumeSnapshot,
  setBootResumeGlobal,
  setBootResumeSession,
  validBootResumeSessionId,
} from "@/lib/boot-resume";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { errorMessage } from "@/lib/errors";

export const dynamic = "force-dynamic";

/**
 * GET  /api/boot-resume[?sessionId=<id>] → { globalEnabled, sessionEnabled? }
 * PUT  /api/boot-resume { enabled, sessionId? } → the same snapshot
 *
 * The global switch is the "resume interrupted tasks on startup" master;
 * with a session id the request reads/writes that session's own mark. Both
 * live in `pi-web-boot-resume.json` (lib/boot-resume.ts); the startup runner
 * reads the same file.
 */

function badRequest(error: string) {
  return NextResponse.json({ error }, { status: 400 });
}

export async function GET(req: Request) {
  try {
    const sessionId = new URL(req.url).searchParams.get("sessionId") ?? undefined;
    if (sessionId !== undefined && !validBootResumeSessionId(sessionId)) return badRequest("Invalid sessionId");
    return NextResponse.json(readBootResumeSnapshot(sessionId), { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function PUT(req: Request) {
  if (!isApiRequestAllowed(req)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }
  if (!hasJsonContentType(req)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  let body: unknown;
  try {
    body = await req.json();
  } catch {
    return badRequest("Invalid JSON body");
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return badRequest("Expected a JSON object");
  const { enabled, sessionId } = body as { enabled?: unknown; sessionId?: unknown };
  if (typeof enabled !== "boolean") return badRequest("enabled must be a boolean");
  if (sessionId !== undefined && !validBootResumeSessionId(sessionId)) return badRequest("Invalid sessionId");
  try {
    const snapshot = sessionId === undefined
      ? await setBootResumeGlobal(enabled)
      : await setBootResumeSession(sessionId, enabled);
    return NextResponse.json(snapshot, { headers: { "Cache-Control": "no-store" } });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}
