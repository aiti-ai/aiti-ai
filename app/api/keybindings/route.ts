import { NextRequest, NextResponse } from "next/server";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { KEYBINDINGS_MAX_BYTES, validateKeybindingsDocument } from "@/lib/keybindings-shared";
import { readKeybindings, writeKeybindings } from "@/lib/keybindings-store";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * The user layer of the shortcut registry (`~/.pi/agent/pi-web-bindings.json`).
 *
 * GET returns the document as stored; the browser resolves the effective table
 * from the core defaults, the extension manifests and this layer. PUT replaces
 * the whole document: the manager panel owns it, and a partial merge on the
 * server would make "remove a binding" indistinguishable from "not sent".
 * Validation is strict and all-or-nothing — a bad entry never half-applies.
 */

const NO_STORE = { "Cache-Control": "no-store" };

function refusal(status: number, error: string, extra?: Record<string, unknown>): NextResponse {
  return NextResponse.json({ error, ...(extra ?? {}) }, { status, headers: NO_STORE });
}

export async function GET(req: NextRequest): Promise<NextResponse> {
  if (!isApiRequestAllowed(req)) return refusal(403, "forbidden");
  const doc = readKeybindings();
  return NextResponse.json(doc, { headers: NO_STORE });
}

export async function PUT(req: NextRequest): Promise<NextResponse> {
  if (!isApiRequestAllowed(req)) return refusal(403, "forbidden");
  if (!hasJsonContentType(req)) return refusal(415, "expected application/json");

  const text = await req.text();
  if (text.length > KEYBINDINGS_MAX_BYTES) {
    return refusal(413, `body too large (${text.length} > ${KEYBINDINGS_MAX_BYTES})`);
  }
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return refusal(400, "body is not JSON");
  }

  const validated = validateKeybindingsDocument(body);
  if (validated.errors.length) {
    return refusal(400, "invalid keybindings", { errors: validated.errors });
  }
  try {
    const saved = await writeKeybindings(validated.doc);
    return NextResponse.json(saved, { headers: NO_STORE });
  } catch (error) {
    console.warn("[pi-web] could not save keybindings:", error);
    return refusal(500, "could not write the keybindings file");
  }
}

/** Only used to keep the parser honest in tests: an unreadable stored file reads as empty. */
export function readStoredDocument(raw: string): { doc: ReturnType<typeof parseKeybindingsDocument>["doc"]; corrupt: boolean } {
  return parseKeybindingsDocument(raw);
}