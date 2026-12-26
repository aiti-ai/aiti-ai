import { NextRequest, NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import {
  allowFileRoot,
  getAllowedFileRoots,
  isExistingFilePathAllowed,
  isFilePathAllowed,
  isWindowsAbsolutePath,
  normalizeSlashes,
} from "@/lib/file-access";
import { checkLinkedDirectoryApproval, withOutsideLinkTargets } from "@/lib/linked-directory";
import {
  DOCX_PREVIEW_MAX_BYTES,
  IMAGE_PREVIEW_MAX_BYTES,
  documentPreviewKind,
  getAudioMime,
  getDocumentMime,
  getFileExt,
  getImageMime,
  getVideoMime,
} from "@/lib/file-types";
import { resolveDirentIsDirectory } from "@/lib/file-dirent";
import { attachEntryMeta } from "@/lib/file-entry-meta";
import { getFileTreeHiddenReasons, isAlwaysHiddenEntry } from "@/lib/file-tree-visibility";
import { isFilePathReferencedBySession } from "@/lib/session-file-references";
import { hasJsonContentType, isApiRequestAllowed } from "@/lib/request-security";
import { getParentDirectory } from "@/lib/directory-browser";
import {
  inspectUploadTargets,
  parseUploadConflictStrategy,
  prepareUploadDestination,
  replaceFileContents,
  validateUploadPaths,
} from "@/lib/file-upload";
import { createDirectory, deleteEntry, FileManageError, moveEntry, refuseGitPath } from "@/lib/file-manage";
import { parseFormDataWithinLimit, readBodyWithinLimit, RequestBodyTooLargeError } from "@/lib/bounded-form-data";
import { hasWindowsStreamSegment } from "@/lib/path-security";
import { filePathFromApiSegments, samePath } from "@/lib/paths";
import { issueFileTicket, redeemFileTicket } from "@/lib/file-ticket";
import { readTextPreviewChunk } from "@/lib/text-preview";
import {
  REVISION_DOWNLOAD_MAX_BYTES,
  REVISION_IMAGE_MAX_BYTES,
  REVISION_TEXT_READ_MAX_BYTES,
  isRevisionRef,
  resolveRevisionGitDir,
  revisionBlobContent,
  revisionBlobSize,
  revisionRelPath,
  revisionTextChunk,
} from "@/lib/file-revision";
import { registerFileWatch, startFileWatch, stopFileWatch } from "@/lib/file-watch-registry";
import { isIgnored } from "@/lib/file-ignore";
import { FILE_WATCH_HEARTBEAT_MS } from "@/lib/file-version";
import { pageStreamLabel, registerPageStream } from "@/lib/page-stream-registry";
import { frameAncestorsDirective } from "@/lib/frame-ancestors";
import { contentDisposition } from "@/lib/content-disposition";
import { grantHtmlPreview, htmlPreviewRoot, htmlPreviewUrl } from "@/lib/html-preview";
import { languageOfFile } from "@/lib/file-languages";
import { errorMessage } from "@/lib/errors";
import { MAX_TEXT_EDIT_REQUEST_BYTES, TextEditError } from "@/lib/text-edit";
import { resolveEditableFile, writeEditedTextFile } from "@/lib/text-edit-write";
import { compareFileNames } from "@/lib/search-tree";

// 忽略规则已改为纯文件驱动（.gitignore + .aitignore，见 lib/file-ignore.ts）——
// 不再有硬编码忽略集合；无 ignore 文件时全部显示（所见即磁盘）。

const FILE_REQUEST_TYPES = ["list", "read", "download", "meta", "preview", "watch", "html-preview"] as const;
type FileRequestType = typeof FILE_REQUEST_TYPES[number];
const FILE_REQUEST_TYPE_SET = new Set<string>(FILE_REQUEST_TYPES);
// One limit for a request's files together; a single file may use all of it.
const MAX_UPLOAD_FILE_BYTES = 25 * 1024 * 1024;
const MAX_UPLOAD_TOTAL_BYTES = 100 * 1024 * 1024;
// Multipart boundaries and headers are not file bytes, but must be bounded too.
const MAX_UPLOAD_REQUEST_BYTES = MAX_UPLOAD_TOTAL_BYTES + 1024 * 1024;

function parseFileRequestType(value: string): FileRequestType | null {
  return FILE_REQUEST_TYPE_SET.has(value) ? (value as FileRequestType) : null;
}

/** Normalize a path from the POST body: expand a leading ~ to home, and assert it is absolute. */
function resolveBodyPath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const homeDir = process.env.HOME || process.env.USERPROFILE;
  const p = raw === "~" || raw.startsWith("~/")
    ? (homeDir ? normalizeSlashes(path.join(homeDir, raw === "~" ? "" : raw.slice(2))) : raw)
    : raw;
  if (!p || (!p.startsWith("/") && !isWindowsAbsolutePath(p))) return null;
  return p;
}

/** Parse and validate the upload directory from the POST body (JSON field or FormData field; includes symlink-escape protection). */
async function resolveUploadDirectory(raw: unknown, ensure = false): Promise<
  { directory: string } | { response: NextResponse }
> {
  const directory = resolveBodyPath(raw);
  if (!directory) return { response: NextResponse.json({ error: "path must be absolute" }, { status: 400 }) };

  return validateUploadDirectory(directory, ensure);
}

/**
 * Best-effort: keep an auto-created attachments directory invisible to git.
 * An untracked `.gitignore` containing `*` also matches itself, so the whole
 * directory (files included) stays out of `git status` without touching the
 * repo's .gitignore or info/exclude. Cosmetic only — never blocks the upload.
 */
function hideFromGit(directory: string): void {
  try {
    fs.writeFileSync(path.join(directory, ".gitignore"), "*\n", { flag: "wx" });
  } catch {
    // Already there, or a read-only location — either is fine.
  }
}

async function validateUploadDirectory(directory: string, ensure = false): Promise<
  { directory: string } | { response: NextResponse }
> {
  const allowedRoots = await getAllowedFileRoots();
  if (!isFilePathAllowed(directory, allowedRoots)) {
    return { response: NextResponse.json({ error: "Access denied" }, { status: 403 }) };
  }
  try {
    refuseGitPath(path.resolve(directory), allowedRoots);
  } catch (error) {
    if (error instanceof FileManageError) {
      return { response: NextResponse.json({ error: error.message }, { status: error.status }) };
    }
    throw error;
  }
  if (hasWindowsStreamSegment(directory)) {
    return { response: NextResponse.json({ error: "Access denied" }, { status: 403 }) };
  }

  // ensure=1 (📎 attachments): create the directory on demand. Only after the
  // lexical root check above — nothing touches the disk outside allowed roots.
  if (ensure) {
    try {
      fs.mkdirSync(directory, { recursive: true });
    } catch (error) {
      return { response: NextResponse.json({ error: `Cannot create directory: ${error instanceof Error ? error.message : String(error)}` }, { status: 500 }) };
    }
  }

  let stat: fs.Stats;
  try {
    stat = fs.statSync(directory);
  } catch {
    return { response: NextResponse.json({ error: "Upload directory not found" }, { status: 404 }) };
  }
  if (!stat.isDirectory()) {
    return { response: NextResponse.json({ error: "Upload target is not a directory" }, { status: 400 }) };
  }

  // A browsable directory can be a symlink. Resolve both sides before writes
  // so a symlink inside an allowed root cannot redirect uploads outside it.
  const realDirectory = fs.realpathSync(directory);
  const realRoots = new Set<string>();
  for (const root of allowedRoots) {
    try {
      realRoots.add(fs.realpathSync(root));
    } catch {
      // Ignore stale session roots that no longer exist.
    }
  }
  if (!isFilePathAllowed(realDirectory, realRoots)) {
    return { response: NextResponse.json({ error: "Access denied" }, { status: 403 }) };
  }

  // Only after the symlink-safe realpath check: the .gitignore must never land
  // outside the allowed roots via a symlinked directory.
  if (ensure) hideFromGit(realDirectory);

  return { directory: realDirectory };
}

// A directory link whose target is outside the allowed roots is listed but not
// browsable. Allowing it is the operator's explicit choice, the same one as
// selecting that directory as a workspace, and lasts until the server restarts.
/** Body: { linkPath, target }. `linkPath` is an absolute filesystem path, so it must travel
 *  in the body: a catch-all path segment would put it into every access log that sees the
 *  request. `segments` (the legacy /api/files/<path>?type=allow-link form) carries it for
 *  clients on the old bundle. */
async function allowLinkedDirectory(
  request: NextRequest,
  segments: string[] | null,
): Promise<NextResponse> {
  if (!hasJsonContentType(request)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  const body = await request.json().catch(() => null) as { target?: unknown; linkPath?: unknown } | null;
  if (typeof body?.target !== "string" || !body.target) {
    return NextResponse.json({ error: "target must be the link target shown in the listing" }, { status: 400 });
  }
  const linkPath = segments
    ? filePathFromApiSegments(segments)
    : typeof body.linkPath === "string" ? body.linkPath : "";
  if (!linkPath) {
    return NextResponse.json({ error: "linkPath must be the absolute path of the link" }, { status: 400 });
  }
  const approval = checkLinkedDirectoryApproval(
    linkPath,
    body.target,
    await getAllowedFileRoots(),
  );
  if (!approval.ok) {
    return NextResponse.json({ error: approval.error }, { status: approval.status });
  }
  if (!approval.alreadyAllowed) allowFileRoot(approval.target);
  return NextResponse.json({ path: approval.target });
}

function parseUploadPaths(value: unknown): string[] | null {
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) return null;
  return value;
}

const MANAGE_TYPES = new Set(["mkdir", "move", "delete"]);

/**
 * POST /api/files/manage — the explorer's writes, path in the body like every
 * other POST channel (a catch-all path segment would put an absolute
 * filesystem path into every access log).
 *   mkdir:  { type: "mkdir", path: <parent folder>, name }
 *   move:   { type: "move", path: <entry>, destination: <folder>, name? } (a rename keeps its folder)
 *   delete: { type: "delete", path: <entry>, isDir } (what the user was asked about)
 */
async function manageEntry(request: NextRequest): Promise<NextResponse> {
  if (!hasJsonContentType(request)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  const body = await request.json().catch(() => null) as { path?: unknown; type?: unknown; name?: unknown; destination?: unknown; isDir?: unknown } | null;
  const type = typeof body?.type === "string" ? body.type : "";
  if (!MANAGE_TYPES.has(type)) {
    return NextResponse.json({ error: "Invalid manage type" }, { status: 400 });
  }
  const target = resolveBodyPath(body?.path);
  if (!target) {
    return NextResponse.json({ error: "path must be absolute" }, { status: 400 });
  }
  const roots = await getAllowedFileRoots();
  try {
    if (type === "mkdir") {
      return NextResponse.json({ path: await createDirectory(target, body?.name, roots) });
    }
    if (type === "move") {
      if (typeof body?.destination !== "string" || !body.destination) {
        return NextResponse.json({ error: "destination must be a folder path" }, { status: 400 });
      }
      return NextResponse.json({ path: await moveEntry(target, body.destination, body.name, roots) });
    }
    await deleteEntry(target, roots, body?.isDir === false);
    return NextResponse.json({ ok: true });
  } catch (error) {
    if (error instanceof FileManageError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

// The file viewer's save (ADR 0009): the body { path, text, base } carries the existing
// file's path (like every other POST channel — never in a URL), its new text and the hash
// of the bytes the editor started from.
async function writeTextFile(request: NextRequest): Promise<NextResponse> {
  if (!hasJsonContentType(request)) {
    return NextResponse.json({ error: "Content-Type must be application/json" }, { status: 415 });
  }
  let body: { path?: unknown; text?: unknown; base?: unknown } | null;
  try {
    const bytes = await readBodyWithinLimit(request, MAX_TEXT_EDIT_REQUEST_BYTES);
    body = JSON.parse(new TextDecoder().decode(bytes)) as { path?: unknown; text?: unknown; base?: unknown } | null;
  } catch (error) {
    if (error instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: "File too large to edit here" }, { status: 413 });
    }
    return NextResponse.json({ error: "Invalid JSON" }, { status: 400 });
  }
  const target = resolveBodyPath(body?.path);
  if (!target) return NextResponse.json({ error: "path must be absolute" }, { status: 400 });
  try {
    const result = await writeEditedTextFile(
      target,
      body?.text,
      body?.base,
      await getAllowedFileRoots(),
    );
    return NextResponse.json(result);
  } catch (error) {
    if (error instanceof FileManageError || error instanceof TextEditError) {
      return NextResponse.json({ error: error.message }, { status: error.status });
    }
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  if (!isApiRequestAllowed(request)) {
    return NextResponse.json({ error: "Untrusted API request" }, { status: 403 });
  }

  try {
    let { path: segments } = await params;
    // allow-link (granting a symlinked directory outside the roots): the reserved `link`
    // segment carries the link's absolute path in the JSON body, so no filesystem path
    // reaches a URL/access log. The legacy /api/files/<path>?type=allow-link form below is
    // kept for clients still running the old bundle.
    if (segments[0] === "link") {
      return await allowLinkedDirectory(request, null);
    }
    // allow-link（上游符号链目录授权）：type=allow-link + 段路径 → 授权后才能浏览根外目标
    if (request.nextUrl.searchParams.get("type") === "allow-link") {
      return await allowLinkedDirectory(request, segments);
    }
    // The file viewer's save (ADR 0009, upstream 0.21.0), through the fork's body channel:
    // POST /write { path, text, base }. Upstream puts the path in the URL; the fork's design
    // contract keeps every file path out of URLs, so the client (saveTextFile in
    // lib/file-manage-client.ts) posts this shape instead. Containment is enforced inside
    // writeEditedTextFile against the allowed roots, like every channel.
    if (segments[0] === "write") {
      return await writeTextFile(request);
    }

    // Explorer writes (mkdir/move/delete): the path travels in the body, like
    // every other POST channel — never in the URL.
    if (segments[0] === "manage") {
      return await manageEntry(request);
    }

    // Upstream wire form (lib/file-upload-client uploadFiles / upload-check): the
    // directory rides in the URL path with a `type` query param selecting the
    // channel (/api/files/<dir>?type=upload-check|upload&conflict=...). Normalize
    // it to the local path form below (directory then comes from urlDir) so both
    // clients work against one handler.
    let urlDir: string | undefined;
    {
      const uploadType = request.nextUrl.searchParams.get("type");
      if ((uploadType === "upload-check" || uploadType === "upload") && segments.length > 0) {
        // Must rebuild through filePathFromApiSegments: Next.js catch-all segments
        // arrive without the leading slash, so a plain join() turns Unix absolute
        // paths relative ("home/x" → "path must be absolute" 400). Windows drive
        // paths ("D:/x") survive by accident — that is why this only broke on
        // Unix instances (48/mac).
        urlDir = filePathFromApiSegments(segments);
        segments = [uploadType, ...segments];
      }
    }

    // POST /api/files/ticket → two modes:
    //   { ticket } → redeem: return the ticket payload (for the /viewer handshake; not consumed, reusable within TTL)
    //   { path, type?, kind?, cwd? } → issue a short-lived ticket (5-minute TTL, random and irreversible).
    //     type defaults to "download"; read/watch/preview/list/meta also work — for consumers that can only use
    //     GET URLs such as <img>/<video> src or EventSource: exchange for a ticket first, then GET
    //     /api/files/_t/<ticket>; the path never enters a URL.
    //     (An older design used steady-state _e tokens, but a permanently valid token leaks forever once it
    //     lands in an access log, hence the switch to short tickets.)
    if (segments[0] === "ticket") {
      const body = await request.json().catch(() => null) as { path?: unknown; type?: unknown; kind?: unknown; cwd?: unknown; ticket?: unknown; wantWatch?: unknown; ref?: unknown; gitDir?: unknown } | null;
      if (typeof body?.ticket === "string" && body.ticket) {
        const t = redeemFileTicket(body.ticket);
        if (!t) {
          return NextResponse.json({ error: "Ticket invalid or expired" }, { status: 403 });
        }
        return NextResponse.json({ ok: true, path: t.path, type: t.type, kind: t.kind ?? null, cwd: t.cwd ?? null });
      }
      const p = resolveBodyPath(body?.path);
      if (!p) return NextResponse.json({ error: "path must be absolute" }, { status: 400 });
      const allowedRoots = await getAllowedFileRoots();
      if (!isFilePathAllowed(p, allowedRoots)) {
        return NextResponse.json({ error: "Access denied" }, { status: 403 });
      }
      // type validation: only file request types allowed; watch/list may target something that doesn't exist yet (watch listens for creation, list the parent directory)
      const rawType = typeof body?.type === "string" ? body.type : "download";
      const type = parseFileRequestType(rawType);
      if (!type) {
        return NextResponse.json({ error: "Invalid file request type" }, { status: 400 });
      }
      if (type !== "watch" && type !== "list") {
        // Revision tickets (OpenFileOptions.atRevision): the target is often a deleted file —
        // validate the revision tuple (hex sha + allowlisted gitDir + contained relpath) instead
        // of requiring the file on disk; the GET handler re-validates before serving the blob.
        const revRef = typeof body?.ref === "string" ? body.ref : "";
        const revGitDir = typeof body?.gitDir === "string" ? body.gitDir : "";
        if (revRef || revGitDir) {
          if (!revRef || !revGitDir || !isRevisionRef(revRef)) {
            return NextResponse.json({ error: "Invalid revision ticket request" }, { status: 400 });
          }
          const gitDirReal = resolveRevisionGitDir(revGitDir, allowedRoots);
          if (!gitDirReal || !revisionRelPath(p, gitDirReal)) {
            return NextResponse.json({ error: "Access denied" }, { status: 403 });
          }
          const kind = body?.kind === "folder" || body?.kind === "file" ? body.kind : undefined;
          const cwd = typeof body?.cwd === "string" && body.cwd ? body.cwd : undefined;
          const revTicket = issueFileTicket(p, type, { kind, cwd, ref: revRef, gitDir: revGitDir });
          return NextResponse.json({ ...revTicket });
        }
        // read/download/meta/preview require the target to be a file (read's image/audio/document streaming and text content all need a file)
        let st: fs.Stats;
        try { st = fs.statSync(p); } catch {
          return NextResponse.json({ error: "Not found" }, { status: 404 });
        }
        if (!st.isFile()) {
          return NextResponse.json({ error: "Not a file" }, { status: 400 });
        }
        if (!isExistingFilePathAllowed(p, allowedRoots)) {
          return NextResponse.json({ error: "Access denied" }, { status: 403 });
        }
      }
      const kind = body?.kind === "folder" || body?.kind === "file" ? body.kind : undefined;
      const cwd = typeof body?.cwd === "string" && body.cwd ? body.cwd : undefined;
      const ticket = issueFileTicket(p, type, { kind, cwd });
      // Bus watch registration (lib/file-watch-registry): type=watch + wantWatch → the ticket response
      // inlines a watchId (the server starts fs.watch right away; changes are dispatched as bus "file-watch"
      // frames; stopped explicitly via /api/files/watch-stop or automatically after 30min idle). Bus
      // subscribers only; fallback clients still use the original watch SSE (buildTicketUrl → _t/<ticket>).
      let watchId: string | undefined;
      if (type === "watch" && body?.wantWatch === true) {
        watchId = `fw-${ticket.ticket}`;
        startFileWatch(watchId, p);
      }
      return NextResponse.json({ ...ticket, ...(watchId ? { watchId } : {}) });
    }

    // POST /api/files/watch-stop { watchId } — stop a bus watch (explicit unsubscribe; 30min-idle fallback)
    if (segments[0] === "watch-stop") {
      const body = await request.json().catch(() => null) as { watchId?: unknown } | null;
      if (typeof body?.watchId === "string" && body.watchId) stopFileWatch(body.watchId);
      return NextResponse.json({ ok: true });
    }

    // Paths always travel in the body, never in the URL. The POST channels come in four kinds:
    //   /get         → the main file-request pipeline (list/read/meta/preview/download); body { path, type?, sessionId?, probe? }
    //   /token       → issue a steady-state path token (for consumers limited to GET URLs like <img>/<video>/EventSource); body { path } → { token }
    //   /upload-check→ upload conflict check; body { directory, fileNames }
    //   /upload      → upload; multipart FormData(files..., directory); the conflict query param stays (not a path)
    if (segments[0] === "get") {
      const body = await request.json().catch(() => null) as { path?: unknown; type?: unknown; sessionId?: unknown; probe?: unknown; ref?: unknown; gitDir?: unknown } | null;
      const p = resolveBodyPath(body?.path);
      if (!p) return NextResponse.json({ error: "path must be absolute" }, { status: 400 });
      const rawType = typeof body?.type === "string" ? body.type : "read";
      const type = parseFileRequestType(rawType);
      // Revision tuple rides the body (same channel as path): both values must be strings
      // or the branch is skipped (regular working-tree read).
      const revRef = typeof body?.ref === "string" && body.ref ? body.ref : null;
      const revGitDir = typeof body?.gitDir === "string" && body.gitDir ? body.gitDir : null;
      const revision = revRef && revGitDir ? { ref: revRef, gitDir: revGitDir } : null;
      // watch is SSE/EventSource and must be GET → exchange via /token and use the _e channel; POST not accepted
      if (!type || type === "watch") {
        return NextResponse.json({ error: "Invalid file request type" }, { status: 400 });
      }
      const sessionId = typeof body?.sessionId === "string" && body.sessionId ? body.sessionId : null;
      // probe=true: existence probing — a miss returns 200 { exists:false } instead of 404,
      // for consumers that "probe whether a path exists" such as message file recognition (removes
      // the browser's console noise over 4xx). Permission checks still apply (probing must not
      // enable unauthorized enumeration).
      const probe = body?.probe === true;
      return await handleFileRequest(request, p, type, sessionId, probe, revision);
    }

    if (segments[0] === "upload-check") {
      const body = await request.json().catch(() => null) as { directory?: unknown; paths?: unknown; fileNames?: unknown } | null;
      const vd = await resolveUploadDirectory(body?.directory ?? urlDir);
      if ("response" in vd) return vd.response;
      // Each path is relative to the upload folder: its name, or `folder/sub/name`
      // for a file of an uploaded folder. `fileNames` is the older flat form.
      const uploadPaths = parseUploadPaths(body?.paths) ?? parseUploadPaths(body?.fileNames);
      if (!uploadPaths) {
        return NextResponse.json({ error: "paths must be an array of strings" }, { status: 400 });
      }
      const validationError = validateUploadPaths(uploadPaths);
      if (validationError) {
        return NextResponse.json({ error: validationError }, { status: 400 });
      }
      return NextResponse.json(inspectUploadTargets(vd.directory, uploadPaths));
    }

    if (segments[0] === "upload") {
      const strategy = parseUploadConflictStrategy(request.nextUrl.searchParams.get("conflict"));
      // ensure=1: create the target directory on demand (📎 attachments land in
      // <cwd>/.pi-attachments, which does not exist until first use).
      const ensureDir = request.nextUrl.searchParams.get("ensure") === "1";
      if (!strategy) {
        return NextResponse.json({ error: "Invalid conflict strategy" }, { status: 400 });
      }
      let formData: FormData;
      try {
        formData = await parseFormDataWithinLimit(request, MAX_UPLOAD_REQUEST_BYTES);
      } catch (error) {
        if (error instanceof RequestBodyTooLargeError) {
          return NextResponse.json({ error: "Uploads must total 100MB or less" }, { status: 413 });
        }
        throw error;
      }
      const vd = await resolveUploadDirectory(formData.get("directory") ?? urlDir, ensureDir);
      if ("response" in vd) return vd.response;
      const { directory } = vd;
      const files = formData.getAll("files").filter((entry): entry is File => typeof entry !== "string");
      if (files.some((file) => file.size > MAX_UPLOAD_FILE_BYTES)) {
        return NextResponse.json({ error: "Each upload must be 25MB or smaller" }, { status: 413 });
      }
      if (files.reduce((total, file) => total + file.size, 0) > MAX_UPLOAD_TOTAL_BYTES) {
        return NextResponse.json({ error: "Uploads must total 100MB or less" }, { status: 413 });
      }
      // A `paths` entry beside each file; without them, each file's own name.
      const pathEntries = formData.getAll("paths");
      if (pathEntries.length > 0 && (pathEntries.length !== files.length || pathEntries.some((entry) => typeof entry !== "string"))) {
        return NextResponse.json({ error: "paths must name each file" }, { status: 400 });
      }
      const uploadPaths = pathEntries.length > 0 ? pathEntries as string[] : files.map((file) => file.name);
      const validationError = validateUploadPaths(uploadPaths);
      if (validationError) {
        return NextResponse.json({ error: validationError }, { status: 400 });
      }

      const inspection = inspectUploadTargets(directory, uploadPaths);
      if (strategy === "error" && inspection.conflicts.length > 0) {
        return NextResponse.json({
          error: "One or more files already exist",
          conflicts: inspection.conflicts,
          nonReplaceable: inspection.nonReplaceable,
        }, { status: 409 });
      }

      const conflictSet = new Set(inspection.conflicts);
      const nonReplaceableSet = new Set(inspection.nonReplaceable);
      const uploaded: string[] = [];
      const skipped: string[] = [];
      const errors: Array<{ name: string; error: string }> = [];
      // Upstream 0.21.0 — files this upload wrote, by device and inode: on a
      // case-insensitive disk `a.txt` and `A.txt` are one file, and the second
      // never replaces the first.
      const written = new Set<string>();
      // A name gone since the check has no key: it is written again, as before.
      const fileKey = (target: string): string | undefined => {
        try {
          const stat = fs.lstatSync(target);
          return `${stat.dev}:${stat.ino}`;
        } catch {
          return undefined;
        }
      };

      for (const [index, file] of files.entries()) {
        const uploadPath = uploadPaths[index];
        if (conflictSet.has(uploadPath) && strategy === "skip") {
          skipped.push(uploadPath);
          continue;
        }
        if (conflictSet.has(uploadPath) && nonReplaceableSet.has(uploadPath)) {
          errors.push({ name: uploadPath, error: "Cannot replace a directory or symbolic link" });
          continue;
        }

        let bytes: Buffer;
        try {
          bytes = Buffer.from(await file.arrayBuffer());
        } catch (error) {
          errors.push({ name: uploadPath, error: errorMessage(error) });
          continue;
        }

        // Upstream fix (#1039): conflict replacement goes through the lib's replace
        // (temp file + rename — replaceUploadFile, renamed replaceFileContents by
        // 0.21.0's ADR 0009 commit), so a failed write no longer deletes the original
        // first. Upstream 0.17: writes are async — a 100MB synchronous write would
        // stall every stream and request this process serves until the disk catches up.
        try {
          // A folder's path is created on the way; a link or a file on it fails this
          // file alone ("linked is not a folder"), never the rest of the upload.
          const destination = prepareUploadDestination(directory, uploadPath);
          if (conflictSet.has(uploadPath)) {
            // Upstream 0.21.0: the same file twice in one upload (`a.txt` then
            // `A.txt`) — the second is an EEXIST, never a silent replace.
            const key = fileKey(destination);
            if (key && written.has(key)) {
              throw Object.assign(new Error("Already exists"), { code: "EEXIST" });
            }
            await replaceFileContents(destination, bytes);
          } else {
            await fs.promises.writeFile(destination, bytes, { flag: "wx" });
          }
          const key = fileKey(destination);
          if (key) written.add(key);
          uploaded.push(uploadPath);
        } catch (error) {
          // Something took the name since the check, or another file of this
          // upload did on a case-insensitive disk (`A/x` and `a/x`): said
          // without the errno text, which carries the server's absolute path.
          const exists = (error as NodeJS.ErrnoException).code === "EEXIST";
          errors.push({ name: uploadPath, error: exists ? "Already exists" : errorMessage(error) });
        }
      }

      return NextResponse.json(
        { uploaded, skipped, errors },
        { status: errors.length > 0 ? 207 : 200 },
      );
    }

    return NextResponse.json({ error: "Not found" }, { status: 404 });
  } catch (error) {
    return NextResponse.json({ error: errorMessage(error) }, { status: 500 });
  }
}

function createFileBodyStream(filePath: string, range?: { start: number; end: number }): ReadableStream<Uint8Array> {
  const fileStream = fs.createReadStream(filePath, range);
  let closed = false;

  return new ReadableStream<Uint8Array>({
    start(controller) {
      fileStream.on("data", (chunk: Buffer) => {
        if (closed) return;
        try {
          controller.enqueue(new Uint8Array(chunk));
          // A client slower than the disk must not make the whole file pile up in memory.
          if ((controller.desiredSize ?? 1) <= 0) fileStream.pause();
        } catch {
          closed = true;
          fileStream.destroy();
        }
      });
      fileStream.once("end", () => {
        if (closed) return;
        closed = true;
        try {
          controller.close();
        } catch {
          // The browser may cancel media probes before the file stream ends.
        }
      });
      fileStream.once("error", (error) => {
        if (closed) return;
        closed = true;
        try {
          controller.error(error);
        } catch {
          // The response was already abandoned by the client.
        }
      });
    },
    pull() {
      if (!closed) fileStream.resume();
    },
    cancel() {
      closed = true;
      fileStream.destroy();
    },
  });
}

/** Blob response for revision reads/downloads — same header policy as streamFile (incl. the SVG CSP). */
function revisionBlobResponse(filePath: string, blob: Buffer, contentType: string, asDownload = false): Response {
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    "Cache-Control": "no-cache",
    "Content-Disposition": contentDisposition(asDownload ? "attachment" : "inline", path.basename(filePath), "download"),
    "X-Content-Type-Options": "nosniff",
  };
  // Same document-rendering hardening as streamFile: a repo-controlled SVG opened
  // directly must not run script in the Pi Web origin (<img> embedding ignores these).
  if (contentType === "image/svg+xml") {
    headers["Content-Security-Policy"] =
      `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; ${frameAncestorsDirective()}`;
    headers["Referrer-Policy"] = "no-referrer";
  }
  return new Response(new Uint8Array(blob), { headers: { ...headers, "Content-Length": String(blob.length) } });
}

/**
 * Revision branch of the file pipeline (query params ref + gitDir): serve a git
 * blob (cat-file, pure object-store read, no work-tree access) instead of the
 * working-tree file. read = image bytes or a text-preview-shaped JSON chunk;
 * download = raw bytes. Other types are rejected — watch/preview/meta have no
 * meaning for a historical blob (v1 scope, see the file-open
 * revision plan §2.6).
 */
async function handleRevisionRequest(
  request: NextRequest,
  filePath: string,
  type: FileRequestType,
  allowedRoots: Set<string>,
  ref: string | null,
  gitDir: string | null,
): Promise<Response> {
  if (!ref || !gitDir) {
    return NextResponse.json({ error: "Revision read requires both ref and gitDir" }, { status: 400 });
  }
  if (type !== "read" && type !== "download") {
    return NextResponse.json({ error: `Revision access not available for type "${type}"` }, { status: 400 });
  }
  if (!isRevisionRef(ref)) {
    return NextResponse.json({ error: "Invalid revision ref" }, { status: 400 });
  }
  // The file path itself must still be lexically inside an allowed root (no stat
  // possible for deleted files — the allowlist check is the same one the regular
  // branch applies before its stat gate).
  if (!isFilePathAllowed(filePath, allowedRoots)) {
    return NextResponse.json({ error: "Access denied" }, { status: 403 });
  }
  const gitDirReal = resolveRevisionGitDir(gitDir, allowedRoots);
  if (!gitDirReal) {
    return NextResponse.json({ error: "Access denied" }, { status: 403 });
  }
  const relPath = revisionRelPath(filePath, gitDirReal);
  if (!relPath) {
    return NextResponse.json({ error: "Access denied" }, { status: 403 });
  }

  let size: number;
  try {
    size = await revisionBlobSize(gitDirReal, ref, relPath);
  } catch {
    return NextResponse.json({ error: "Revision not found" }, { status: 404 });
  }

  try {
    if (type === "download") {
      if (size > REVISION_DOWNLOAD_MAX_BYTES) {
        return NextResponse.json({ error: "Revision too large for download (>25MB)" }, { status: 413 });
      }
      const blob = await revisionBlobContent(gitDirReal, ref, relPath);
      const mime = getImageMime(filePath) || "application/octet-stream";
      return revisionBlobResponse(filePath, blob, mime, true);
    }

    const imageMime = getImageMime(filePath);
    if (imageMime) {
      if (size > REVISION_IMAGE_MAX_BYTES) {
        return NextResponse.json({ error: "Image too large (>10MB)" }, { status: 413 });
      }
      const blob = await revisionBlobContent(gitDirReal, ref, relPath);
      return revisionBlobResponse(filePath, blob, imageMime);
    }

    if (size > REVISION_TEXT_READ_MAX_BYTES) {
      return NextResponse.json({ error: "Revision too large for text preview (>5MB)" }, { status: 413 });
    }
    const blob = await revisionBlobContent(gitDirReal, ref, relPath);
    // Same offset validation as the regular branch's text chunker.
    const rawOffset = request.nextUrl.searchParams.get("offset");
    if (rawOffset !== null && !/^\d+$/.test(rawOffset)) {
      return NextResponse.json({ error: "Invalid text preview offset" }, { status: 400 });
    }
    const offset = Number(rawOffset ?? 0);
    if (!Number.isSafeInteger(offset) || offset > size) {
      return NextResponse.json({ error: "Invalid text preview offset" }, { status: 400 });
    }
    const chunk = revisionTextChunk(blob, size, offset);
    return NextResponse.json({ ...chunk, language: languageOfFile(filePath), size });
  } catch {
    return NextResponse.json({ error: "Revision read failed" }, { status: 500 });
  }
}

/** A file changed this recently may change again within the file system's clock tick, unseen by its times. */
const ETAG_MIN_AGE_MS = 2_000;

/** A strong validator of a file's bytes, or null while they may still be changing. */
function fileETag(stat: fs.Stats): string | null {
  if (Date.now() - Math.max(stat.mtimeMs, stat.ctimeMs) < ETAG_MIN_AGE_MS) return null;
  return `"${[stat.ino, stat.size, stat.mtimeMs, stat.ctimeMs].join("-")}"`;
}

/** Whether an `If-None-Match` list names `etag`, by the weak comparison the header asks for. */
function namesETag(ifNoneMatch: string | null, etag: string): boolean {
  return ifNoneMatch?.split(",").some((item) => item.trim().replace(/^W\//, "") === etag) ?? false;
}

function streamFile(filePath: string, stat: fs.Stats, contentType: string, requestHeaders: Headers, asDownload = false): Response {
  const headers: Record<string, string> = {
    "Content-Type": contentType,
    // no-transform: Next gzips compressible route responses (SVG among them), a 206 included,
    // which turns a byte range into the range of a different body; file bytes go out as stored.
    "Cache-Control": "no-cache, no-transform",
    "Accept-Ranges": "bytes",
    "Content-Disposition": contentDisposition(asDownload ? "attachment" : "inline", path.basename(filePath), "download"),
    "X-Content-Type-Options": "nosniff",
  };
  // SVG is the only preview type a browser executes as a document. A
  // repo-controlled SVG navigated to directly (for example through a link in
  // a transcript) would otherwise run script in the Pi Web origin, where it
  // can call any /api route. These headers only affect document rendering;
  // <img> preview embedding ignores them.
  if (contentType === "image/svg+xml") {
    headers["Content-Security-Policy"] =
      `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; ${frameAncestorsDirective()}`;
    headers["Referrer-Policy"] = "no-referrer";
  }

  const etag = headers["Cache-Control"].includes("no-store") ? null : fileETag(stat);
  if (etag) {
    headers.ETag = etag;
    if (namesETag(requestHeaders.get("if-none-match"), etag)) return new Response(null, { status: 304, headers });
  }

  // A range that continues a copy of other bytes (`If-Range`) gets the whole file.
  const ifRange = requestHeaders.get("if-range");
  const rangeHeader = ifRange === null || ifRange === etag ? requestHeaders.get("range") : null;
  if (!rangeHeader) {
    return new Response(createFileBodyStream(filePath), {
      headers: {
        ...headers,
        "Content-Length": String(stat.size),
      },
    });
  }

  const match = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader);
  if (!match || (!match[1] && !match[2])) {
    return new Response(null, {
      status: 416,
      headers: {
        ...headers,
        "Content-Range": `bytes */${stat.size}`,
      },
    });
  }

  let start = match[1] ? Number(match[1]) : 0;
  let end = match[2] ? Number(match[2]) : stat.size - 1;
  if (!match[1] && match[2]) {
    const suffixLength = Number(match[2]);
    start = Math.max(stat.size - suffixLength, 0);
    end = stat.size - 1;
  }

  if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start || start >= stat.size) {
    return new Response(null, {
      status: 416,
      headers: {
        ...headers,
        "Content-Range": `bytes */${stat.size}`,
      },
    });
  }

  end = Math.min(end, stat.size - 1);
  const chunkSize = end - start + 1;
  return new Response(createFileBodyStream(filePath, { start, end }), {
    status: 206,
    headers: {
      ...headers,
      "Content-Length": String(chunkSize),
      "Content-Range": `bytes ${start}-${end}/${stat.size}`,
    },
  });
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function wrapDocxPreviewHtml(bodyHtml: string, fileName: string): string {
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  :root { color-scheme: light; }
  html, body { margin: 0; min-height: 100%; background: #eef1f5; color: #171717; }
  body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; padding: 28px; }
  main {
    box-sizing: border-box;
    max-width: 840px;
    min-height: calc(100vh - 56px);
    margin: 0 auto;
    padding: 56px 64px;
    background: #fff;
    box-shadow: 0 8px 28px rgba(15, 23, 42, 0.14);
  }
  .file-title {
    margin: 0 0 28px;
    padding-bottom: 10px;
    border-bottom: 1px solid #e5e7eb;
    color: #6b7280;
    font: 12px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
    word-break: break-word;
  }
  h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.1em 0 0.45em; color: #111827; }
  p { margin: 0.65em 0; line-height: 1.7; }
  table { border-collapse: collapse; max-width: 100%; margin: 1em 0; }
  th, td { border: 1px solid #d1d5db; padding: 6px 9px; vertical-align: top; }
  img { max-width: 100%; height: auto; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  a { color: #2563eb; }
  @media (max-width: 720px) {
    body { padding: 0; background: #fff; }
    main { min-height: 100vh; padding: 28px 22px; box-shadow: none; }
  }
</style>
</head>
<body>
<main>
<div class="file-title">${escapeHtml(fileName)}</div>
${bodyHtml}
</main>
</body>
</html>`;
}

function isEditableFile(filePath: string, allowedRoots: Set<string>): boolean {
  try {
    resolveEditableFile(filePath, allowedRoots);
    return true;
  } catch {
    return false;
  }
}

export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ path: string[] }> }
) {
  try {
    const { path: segments } = await params;
    // Ticket channel: GET /api/files/_t/<ticket> — the path never enters a URL (keeps it out of tunnel/proxy access logs).
    // Exchange POST /api/files/ticket { path } for a ticket first (5-minute TTL, reusable); see lib/file-ticket.ts.
    let filePath: string;
    let rawType: string;
    let ticketRevision: { ref: string; gitDir: string } | null = null;
    if (segments[0] === "_t" && segments.length === 2) {
      const t = redeemFileTicket(segments[1]);
      if (!t) {
        return NextResponse.json({ error: "Ticket invalid or expired" }, { status: 403 });
      }
      filePath = t.path;
      rawType = t.type;
      // Revision tickets carry the tuple in the payload (same channel as path — never in a URL).
      if (t.ref && t.gitDir) ticketRevision = { ref: t.ref, gitDir: t.gitDir };
    } else {
      // Design contract: file paths never enter URLs. GET keeps only the ticket (_t) opaque channel;
      // all other reads/writes go through POST /api/files/get (path in the body). Bare path-segment access is rejected outright.
      return NextResponse.json(
        { error: "Path in URL is not allowed; use POST /api/files/get or POST /api/files/ticket" },
        { status: 404 },
      );
    }
    const type = parseFileRequestType(rawType);
    if (!type) {
      return NextResponse.json({ error: "Invalid file request type" }, { status: 400 });
    }
    // Revision tickets carry the tuple in the payload (same channel as path — never in a URL).
    return await handleFileRequest(request, filePath, type, request.nextUrl.searchParams.get("sessionId"), false, ticketRevision);
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}

/** The main file-request pipeline, shared by GET (ticket _t / steady-state token _e) and POST /api/files/get. */
async function handleFileRequest(
  request: NextRequest,
  filePath: string,
  type: FileRequestType,
  sessionId: string | null,
  probe = false,
  revision?: { ref: string; gitDir: string } | null,
): Promise<Response> {
  try {
    const allowedRoots = await getAllowedFileRoots();
    const allowedByRoot = isFilePathAllowed(filePath, allowedRoots);
    const allowedBySessionReference =
      !allowedByRoot &&
      type !== "list" &&
      await isFilePathReferencedBySession(filePath, sessionId);
    if (!allowedByRoot && !allowedBySessionReference) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }
    if (allowedByRoot) {
      // Symlink-escape protection (same containment the upload channel enforces):
      // `root/link/../beside` is lexically inside the root, but the OS walks the
      // link before resolving `..`, landing outside it. Authorize the real path
      // against the real roots — what we authorize must be what we serve.
      let realPath: string;
      try {
        realPath = fs.realpathSync(filePath);
      } catch {
        realPath = filePath;
      }
      if (realPath !== filePath) {
        const realRoots = new Set([...allowedRoots].map((root) => {
          try { return fs.realpathSync(root); } catch { return root; }
        }));
        if (!isFilePathAllowed(realPath, realRoots)) {
          return NextResponse.json({ error: "Access denied" }, { status: 403 });
        }
      }
    }

    // Revision branch (OpenFileOptions.atRevision): serve a git blob instead of the
    // working-tree file. The path is often a deleted file (stat impossible), so this
    // must run before the fs.stat gate. Only read/download are served here; other
    // types (watch/preview/meta) make no sense for a historical blob.
    // ref/gitDir arrive inside the POST body or the ticket payload (same channel as
    // path — they are local filesystem paths and must never land in a URL/access log).
    if (revision) {
      return await handleRevisionRequest(request, filePath, type, allowedRoots, revision.ref, revision.gitDir);
    }

    let stat: fs.Stats | undefined;
    try {
      stat = fs.statSync(filePath);
    } catch {
      if (probe) {
        return NextResponse.json({ exists: false, path: filePath });
      }
      if (type !== "watch") {
        return NextResponse.json({ error: "Not found" }, { status: 404 });
      }
    }

    if (probe && stat) {
      return NextResponse.json({
        exists: true,
        isDir: stat.isDirectory(),
        path: filePath,
      });
    }

    const existingAuthorizationPath = stat ? filePath : path.dirname(filePath);
    if (
      !allowedBySessionReference
      && !isExistingFilePathAllowed(existingAuthorizationPath, allowedRoots)
    ) {
      return NextResponse.json({ error: "Access denied" }, { status: 403 });
    }

    if (type === "html-preview") {
      // A grant reads the file's folder tree, so a file reachable only because
      // a session named it gets none: the viewer previews it on its own.
      if (allowedBySessionReference) {
        return NextResponse.json({ error: "Access denied" }, { status: 403 });
      }
      if (!stat?.isFile() || languageOfFile(filePath) !== "html") {
        return NextResponse.json({ error: "Not an HTML file" }, { status: 400 });
      }
      const realFile = fs.realpathSync(filePath);
      const root = htmlPreviewRoot(realFile, allowedRoots);
      if (!root) return NextResponse.json({ error: "Access denied" }, { status: 403 });
      const token = grantHtmlPreview(root, path.dirname(realFile));
      return NextResponse.json(
        { url: htmlPreviewUrl(token, root, realFile) },
        { headers: { "Cache-Control": "no-store" } },
      );
    }

    if (type === "read") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const imageMime = getImageMime(filePath);
      if (imageMime) {
        if (stat.size > IMAGE_PREVIEW_MAX_BYTES) {
          return NextResponse.json({ error: "Image too large (>10MB)" }, { status: 413 });
        }
        return streamFile(filePath, stat, imageMime, request.headers);
      }
      const audioMime = getAudioMime(filePath);
      if (audioMime) {
        return streamFile(filePath, stat, audioMime, request.headers);
      }
      const videoMime = getVideoMime(filePath);
      if (videoMime) {
        return streamFile(filePath, stat, videoMime, request.headers);
      }
      const documentMime = getDocumentMime(filePath);
      if (documentMime) {
        return streamFile(filePath, stat, documentMime, request.headers);
      }
      const rawOffset = request.nextUrl.searchParams.get("offset");
      if (rawOffset !== null && !/^\d+$/.test(rawOffset)) {
        return NextResponse.json({ error: "Invalid text preview offset" }, { status: 400 });
      }
      const offset = Number(rawOffset ?? 0);
      if (!Number.isSafeInteger(offset) || offset > stat.size) {
        return NextResponse.json({ error: "Invalid text preview offset" }, { status: 400 });
      }
      const chunk = readTextPreviewChunk(filePath, stat.size, offset);
      const language = languageOfFile(filePath);
      // Editing goes through the explorer's write checks: a file only a
      // session referenced, a link, or one inside .git is shown but not edited.
      if (chunk.edit?.editable && !isEditableFile(filePath, allowedRoots)) {
        chunk.edit = { editable: false, reason: "access" };
      }
      return NextResponse.json({ ...chunk, language, size: stat.size, mtime: stat.mtime.toISOString() });
    }

    if (type === "download") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const mime = getImageMime(filePath) || getAudioMime(filePath) || getVideoMime(filePath) || getDocumentMime(filePath) || "application/octet-stream";
      return streamFile(filePath, stat, mime, request.headers, true);
    }

    if (type === "meta") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      const imageMime = getImageMime(filePath);
      const audioMime = getAudioMime(filePath);
      const videoMime = getVideoMime(filePath);
      const documentMime = getDocumentMime(filePath);
      return NextResponse.json({
        size: stat.size,
        // The watch's `change` events carry the same pair (lib/file-version.ts).
        mtime: stat.mtime.toISOString(),
        language: languageOfFile(filePath),
        mime: imageMime || audioMime || videoMime || documentMime || "text/plain",
        previewKind: documentPreviewKind(filePath),
      });
    }

    if (type === "preview") {
      if (!stat?.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      if (getFileExt(filePath) !== "docx") {
        return NextResponse.json({ error: "Preview not available for this file type" }, { status: 400 });
      }
      if (stat.size > DOCX_PREVIEW_MAX_BYTES) {
        return NextResponse.json({ error: "DOCX too large for preview (>10MB)" }, { status: 413 });
      }

      const mammoth = await import("mammoth");
      const result = await mammoth.convertToHtml(
        { path: filePath },
        {
          externalFileAccess: false,
          convertImage: mammoth.images.dataUri,
        }
      );
      const html = wrapDocxPreviewHtml(result.value, path.basename(filePath));
      return new Response(html, {
        headers: {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-cache",
          "Content-Security-Policy": `default-src 'none'; img-src data:; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; ${frameAncestorsDirective()}`,
          "Referrer-Policy": "no-referrer",
          "X-Content-Type-Options": "nosniff",
        },
      });
    }

    if (type === "watch") {
      if (stat && !stat.isFile()) {
        return NextResponse.json({ error: "Not a file" }, { status: 400 });
      }
      let watcher: fs.FSWatcher | null = null;
      // The debug panel's count of open watches; released when the watcher fails or the client cancels.
      let releaseWatch: (() => void) | null = null;
      let lastMtimeMs = stat?.mtimeMs ?? 0;
      let lastCtimeMs = stat?.ctimeMs ?? 0;
      let lastIno = stat?.ino ?? 0;
      let lastSize = stat?.size ?? 0;
      let lastExists = stat !== undefined;
      let heartbeat: ReturnType<typeof setInterval> | undefined;
      const stream = new ReadableStream({
        start(controller) {
          const send = (eventName: string, data: Record<string, unknown>) => {
            const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
            try {
              controller.enqueue(new TextEncoder().encode(payload));
            } catch {
              // client disconnected
              clearInterval(heartbeat);
            }
          };
          try {
            const watchedDirectory = path.dirname(filePath);
            watcher = fs.watch(watchedDirectory, (_eventType, changedName) => {
              if (
                changedName != null
                && !samePath(path.join(watchedDirectory, changedName.toString()), filePath)
              ) return;
              try {
                const s = fs.statSync(filePath);
                // Some platforms emit watch events for file reads/attribute
                // access. Ignore those or the client's refresh read loops.
                if (
                  lastExists
                  && s.mtimeMs === lastMtimeMs
                  && s.ctimeMs === lastCtimeMs
                  && s.ino === lastIno
                  && s.size === lastSize
                ) return;
                lastExists = true;
                lastMtimeMs = s.mtimeMs;
                lastCtimeMs = s.ctimeMs;
                lastIno = s.ino;
                lastSize = s.size;
                send("change", { mtime: s.mtime.toISOString(), size: s.size });
              } catch {
                if (!lastExists) return;
                lastExists = false;
                send("change", { mtime: new Date().toISOString(), size: 0 });
              }
            });
            watcher.on("error", () => {
              clearInterval(heartbeat);
              try { watcher?.close(); } catch { /* ignore */ }
              watcher = null;
              releaseWatch?.();
              try { controller.close(); } catch { /* ignore */ }
            });
            // Counted, and listed under the page that opened it (`?holder=`).
            const releaseCount = registerFileWatch();
            const releasePage = registerPageStream(pageStreamLabel("file-watch", request));
            releaseWatch = () => {
              releaseCount();
              releasePage();
            };
            // A client gone without a cancel (a phone off the network) would keep
            // the watcher, and its place in the debug panel's count, forever.
            const onAbort = () => {
              clearInterval(heartbeat);
              try { watcher?.close(); } catch { /* ignore */ }
              watcher = null;
              releaseWatch?.();
              try { controller.close(); } catch { /* ignore */ }
            };
            if (request.signal.aborted) {
              onAbort();
              return;
            }
            request.signal.addEventListener("abort", onAbort, { once: true });
            // The client snapshots only after this event, so emit it after the
            // watcher exists to avoid dropping changes between those steps.
            send("connected", { filePath });
            heartbeat = setInterval(() => send("ping", {}), FILE_WATCH_HEARTBEAT_MS);
          } catch {
            send("error", { message: "Failed to watch file" });
            controller.close();
          }
        },
        cancel() {
          clearInterval(heartbeat);
          try { watcher?.close(); } catch { /* ignore */ }
          releaseWatch?.();
        },
      });
      return new Response(stream, {
        headers: {
          "Content-Type": "text/event-stream",
          "Cache-Control": "no-cache, no-transform",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no",
        },
      });
    }

    // type === "list"
    if (!stat?.isDirectory()) {
      return NextResponse.json({ error: "Not a directory" }, { status: 400 });
    }

    // `hidden=1`（探索器“显示隐藏项”开关，上游引入；本地客户端同参数）：返回被忽略/排除项并带原因标记。
    // 本地策略：.git 不再无条件 always，改随 hidden 开关显隐（默认隐藏≠禁止查看）；.DS_Store 等仍始终隐藏。
    const showHidden = request.nextUrl.searchParams.get("hidden") === "1";
    // Opt-in metadata (`meta=1`): the folder browser needs size/mtime for its rows.
    // Other callers keep the stat-free listing (placeholders only).
    const withMeta = request.nextUrl.searchParams.get("meta") === "1";
    // Avoid per-entry stat calls for normal files and directories. Symlinks and
    // filesystems without directory type information use the stat fallback.
    const dirents = fs.readdirSync(filePath, { withFileTypes: true });
    const hiddenReason = await getFileTreeHiddenReasons(filePath, dirents.map((d) => d.name));
    // The directory itself may sit inside an ignored tree (an artifacts/ folder opened
    // directly): its entries then inherit that state instead of each being dropped, so a
    // folder the user explicitly opened never looks empty. `.git`/`.DS_Store` stay out
    // unless hidden=1, as everywhere.
    const directoryHidden = isIgnored(path.dirname(filePath), path.basename(filePath), true);
    const entries = dirents
      .flatMap((d) => {
        const isDir = resolveDirentIsDirectory(d, path.join(filePath, d.name));
        if (isDir === null) return [];
        // 本地引擎（.git 特判 + .aitignore + 非 git 目录 .gitignore）优先，上游 git/name-list 判定兑底；
        // 本地引擎命中时统一归入 ignored 原因（.git 由此获得随开关显隐能力）
        const hidden = isIgnored(filePath, d.name, isDir) ? "ignored" : hiddenReason(d.name);
        const inherited = directoryHidden && !isAlwaysHiddenEntry(d.name);
        if (hidden === "always" || (hidden && !showHidden && !inherited)) return [];
        const entry = { name: d.name, isDir, size: 0, modified: "" };
        return [hidden ? { ...entry, hidden } : entry];
      })
      .sort((a, b) => {
        // Dirs first, then files, both by name
        if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
        return compareFileNames(a.name, b.name);
      });

    // The ascendable parent directory (present only within allowed file roots, otherwise null) — the boundary
    // reference for the folder browser's "parent directory" button (本地): when the parent itself is outside the
    // allowed set (e.g. above the project root into workspace/home), treat it as non-ascendable.
    const parentPath = (() => {
      const parent = getParentDirectory(filePath);
      return parent && isFilePathAllowed(parent, allowedRoots) ? parent : null;
    })();

    const listed = withMeta ? await attachEntryMeta(filePath, entries) : entries;
    return NextResponse.json({
      entries: withOutsideLinkTargets(filePath, listed, dirents, allowedRoots),
      path: filePath,
      parentPath,
    });
  } catch (error) {
    return NextResponse.json({ error: String(error) }, { status: 500 });
  }
}
