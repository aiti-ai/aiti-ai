import { NextResponse } from "next/server";
import {
  getAllowedFileRoots,
  isFilePathAllowed,
  isWindowsAbsolutePath,
} from "@/lib/file-access";
import {
  FILE_RECENTS_MAX_PATH,
  applyRecent,
  forgetRecent,
  isRecentKind,
  isValidRecentInput,
  type RecentEntry,
} from "@/lib/file-recents-shared";
import { readFileRecents, updateFileRecents } from "@/lib/file-recents-store";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";

export const dynamic = "force-dynamic";

/**
 * MRU list of documents opened in the right dock. The path never travels in
 * the URL: every entry goes through this route's JSON body.
 */

const NO_STORE = { "Cache-Control": "no-store" };
// A path alone needs well under 1KB; anything larger is an aborted request,
// not a legitimate record (the proxy allows up to 128MB globally).
const MAX_BODY_BYTES = 16 * 1024;

function refusal(status: number, error: string) {
  return NextResponse.json({ error }, { status, headers: NO_STORE });
}

function isAbsoluteDocumentPath(path: string): boolean {
  return path.startsWith("/") || path.startsWith("\\\\") || isWindowsAbsolutePath(path);
}

async function allowedPath(path: string): Promise<boolean> {
  if (!isAbsoluteDocumentPath(path)) return false;
  return isFilePathAllowed(path, await getAllowedFileRoots());
}

function ok(entries: RecentEntry[]) {
  return NextResponse.json({ entries }, { headers: NO_STORE });
}

async function readSmallJsonBody(request: Request): Promise<{ ok: true; body: unknown } | { ok: false; response: Response }> {
  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return { ok: false, response: refusal(413, "Request body too large") };
  }
  const raw = await request.text().catch(() => "");
  if (raw.length > MAX_BODY_BYTES) {
    return { ok: false, response: refusal(413, "Request body too large") };
  }
  try {
    return { ok: true, body: JSON.parse(raw) };
  } catch {
    return { ok: false, response: refusal(400, "Invalid JSON body") };
  }
}

// GET /api/file-recents
export async function GET(request: Request) {
  if (!isApiRequestAllowed(request)) return refusal(403, "Untrusted API request");
  return ok(readFileRecents());
}

// POST /api/file-recents { path, kind, cwd? } - MRU upsert, returns the new list.
export async function POST(request: Request) {
  if (!isApiRequestAllowed(request)) return refusal(403, "Untrusted API request");
  if (!hasJsonContentType(request)) return refusal(415, "Content-Type must be application/json");

  const parsedBody = await readSmallJsonBody(request);
  if (!parsedBody.ok) return parsedBody.response;
  const body: unknown = parsedBody.body;
  if (!isValidRecentInput(body)) {
    return refusal(400, `Expected a path (max ${FILE_RECENTS_MAX_PATH} chars) and kind=file|folder`);
  }
  const input = body as { path: string; kind: "file" | "folder"; cwd?: string };
  if (!isAbsoluteDocumentPath(input.path)) return refusal(400, "Expected an absolute path");
  if (!(await allowedPath(input.path))) return refusal(403, "Access denied");

  try {
    const entries = await updateFileRecents((current) =>
      applyRecent(current, { path: input.path, kind: input.kind }));
    return ok(entries);
  } catch (error) {
    return refusal(500, `Failed to record recent file: ${String(error)}`);
  }
}

// DELETE /api/file-recents [{ path, kind? }] - one entry, or the whole list when no path.
export async function DELETE(request: Request) {
  if (!isApiRequestAllowed(request)) return refusal(403, "Untrusted API request");

  const declared = Number(request.headers.get("content-length") ?? 0);
  if (Number.isFinite(declared) && declared > MAX_BODY_BYTES) {
    return refusal(413, "Request body too large");
  }
  const raw = await request.text().catch(() => "");
  if (raw.length > MAX_BODY_BYTES) return refusal(413, "Request body too large");
  let body: unknown = undefined;
  if (raw) {
    if (!hasJsonContentType(request)) return refusal(415, "Content-Type must be application/json");
    try {
      body = JSON.parse(raw);
    } catch {
      return refusal(400, "Invalid JSON body");
    }
  }

  let path: string | undefined;
  let kind: "file" | "folder" | undefined;
  if (body !== undefined && body !== null) {
    if (typeof body !== "object" || Array.isArray(body)) return refusal(400, "Expected a JSON object");
    const item = body as Record<string, unknown>;
    if (item.path !== undefined) {
      if (typeof item.path !== "string" || item.path.length > FILE_RECENTS_MAX_PATH || !isAbsoluteDocumentPath(item.path)) {
        return refusal(400, "Invalid path");
      }
      path = item.path;
    }
    if (item.kind !== undefined) {
      if (!isRecentKind(item.kind)) return refusal(400, "Invalid kind");
      kind = item.kind;
    }
    if (path && !(await allowedPath(path))) return refusal(403, "Access denied");
  }

  try {
    const entries = await updateFileRecents((current) =>
      path ? forgetRecent(current, path, kind) : []);
    return ok(entries);
  } catch (error) {
    return refusal(500, `Failed to clear recent files: ${String(error)}`);
  }
}
