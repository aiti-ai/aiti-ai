/**
 * aiti-drawio-selfhost · static runtime route handler.
 *
 * Serves the pinned draw.io static web app (vendor/drawio/) and the read-only
 * preview page (web/preview.html) through the extension API catch-all:
 *
 *   GET /api/extensions/aiti-drawio-selfhost/drawio/status        -> JSON status
 *   GET /api/extensions/aiti-drawio-selfhost/drawio/preview.html  -> read-only viewer page
 *   GET /api/extensions/aiti-drawio-selfhost/drawio/index.html    -> draw.io embed editor
 *   GET /api/extensions/aiti-drawio-selfhost/drawio/<rel>         -> static runtime file
 *
 * The handler is a pure async function over Request/Response so it can be unit
 * tested without the extension host. Security: only files under vendorDir are
 * readable (decoded path traversal rejected), unknown methods get 405, frames
 * are restricted to same-origin, and PreConfig/PostConfig get per-request
 * self-hosted URL injection so no link points at app.diagrams.net.
 */
import { existsSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { extname, resolve, sep } from "node:path";

export const EXT_ID = "aiti-drawio-selfhost";
export const DRAWIO_ROUTE = "drawio";

export interface DrawioStaticOptions {
  /** Absolute path to vendor/drawio (the materialized draw.io static runtime). */
  vendorDir: string;
  /** Absolute path to web/preview.html (read-only viewer page). */
  previewFile: string;
  /** draw.io runtime version reported by /status (from vendor/drawio.lock.json). */
  version: string;
  /** Extension id path segment (defaults to EXT_ID). */
  extId?: string;
}

export type DrawioRoute =
  | { kind: "status" }
  | { kind: "preview" }
  | { kind: "file"; rel: string }
  | { kind: "invalid" };

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".svg": "image/svg+xml; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".bmp": "image/bmp",
  ".ico": "image/x-icon",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".eot": "application/vnd.ms-fontobject",
  ".txt": "text/plain; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".pdf": "application/pdf",
  ".csv": "text/csv; charset=utf-8",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
};

const VENDOR_REQUIRED = [
  "index.html",
  "js/app.min.js",
  "js/stencils.min.js",
  "js/viewer-static.min.js",
  "styles/grapheditor.css",
  "resources/dia.txt",
];

const STATIC_HEADERS: Record<string, string> = {
  "x-content-type-options": "nosniff",
  "referrer-policy": "no-referrer",
  "content-security-policy": "frame-ancestors 'self'",
};

function json(body: unknown, status: number, extraHeaders: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...extraHeaders },
  });
}

function contentTypeOf(rel: string): string {
  return CONTENT_TYPES[extname(rel).toLowerCase()] || "application/octet-stream";
}

/** True when rel is a clean relative POSIX path inside the vendor root (no traversal). */
export function isSafeRelativePath(rel: string): boolean {
  if (!rel || rel.includes("\0") || rel.includes("\\")) return false;
  if (/^[a-zA-Z]:/.test(rel)) return false;
  const parts = rel.split("/");
  for (const part of parts) {
    if (!part || part === "." || part === "..") return false;
  }
  return true;
}

/**
 * Parse the extension API pathname into a drawio route, or null when the request
 * does not target this extension's drawio namespace. Handles arbitrary basePath
 * prefixes (/dev/api/extensions/... etc.) by locating the extension id segment.
 */
export function parseDrawioRoute(pathname: string, extId: string = EXT_ID): DrawioRoute | null {
  const segs = String(pathname || "").split("/").filter(Boolean);
  let idx = -1;
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === extId && segs[i + 1] === DRAWIO_ROUTE) {
      idx = i;
      break;
    }
  }
  if (idx < 0) return null;
  let decoded: string[];
  try {
    decoded = segs.slice(idx + 2).map((s) => decodeURIComponent(s));
  } catch {
    return { kind: "invalid" };
  }
  const rel = decoded.join("/");
  if (rel === "" || rel === ".") return { kind: "file", rel: "index.html" };
  if (rel === "status") return { kind: "status" };
  if (rel === "preview.html") return { kind: "preview" };
  if (!isSafeRelativePath(rel)) return { kind: "invalid" };
  return { kind: "file", rel };
}

/** Public URL base (origin + basePath + /api/extensions/<id>/drawio) for this request. */
export function drawioPublicBase(req: Request, url: URL, extId: string = EXT_ID): string {
  const segs = url.pathname.split("/").filter(Boolean);
  let idx = -1;
  for (let i = 0; i < segs.length - 1; i++) {
    if (segs[i] === extId && segs[i + 1] === DRAWIO_ROUTE) {
      idx = i;
      break;
    }
  }
  if (idx < 0) return "";
  const prefix = "/" + segs.slice(0, idx + 2).join("/");
  const first = (value: string | null): string => (value || "").split(",")[0].trim();
  const xfProto = first(req.headers.get("x-forwarded-proto"));
  const xfHost = first(req.headers.get("x-forwarded-host"));
  const proto = xfProto || url.protocol.replace(/:$/, "") || "http";
  const host = xfHost || req.headers.get("host") || url.host;
  return `${proto}://${host}${prefix}`;
}

/** Extra JS appended to js/PreConfig.js: point draw.io at our self-hosted base and keep cloud off. */
export function buildPreConfigSuffix(baseUrl: string): string {
  return [
    "",
    ";(function () {",
    `  var base = ${JSON.stringify(baseUrl)};`,
    "  if (base) {",
    "    window.DRAWIO_BASE_URL = base;",
    "    window.DRAWIO_VIEWER_URL = base + '/js/viewer-static.min.js';",
    "    window.DRAWIO_LIGHTBOX_URL = base;",
    "    window.DRAWIO_SERVER_URL = base + '/';",
    "  }",
    "  if (typeof urlParams !== 'undefined' && urlParams) {",
    "    var keys = ['db', 'tr', 'gh', 'gapi', 'od', 'ms365', 'gl'];",
    "    for (var i = 0; i < keys.length; i++) {",
    "      if (!urlParams[keys[i]]) urlParams[keys[i]] = '0';",
    "    }",
    "  }",
    "})();",
    "",
  ].join("\n");
}

/** Extra JS appended to js/PostConfig.js: keep every outbound fallback disabled. */
export const POST_CONFIG_SUFFIX = [
  "",
  ";(function () {",
  "  window.VSS_CONVERT_URL = null;",
  "  window.ICONSEARCH_PATH = null;",
  "  window.ICON_SERVICE_PATH = null;",
  "})();",
  "",
].join("\n");

function vendorReady(vendorDir: string): boolean {
  return VENDOR_REQUIRED.every((rel) => existsSync(resolve(vendorDir, rel)));
}

function resolveSafeFile(vendorDir: string, rel: string): string | null {
  if (!isSafeRelativePath(rel)) return null;
  const root = resolve(vendorDir);
  const full = resolve(root, rel);
  if (full !== root && !full.startsWith(root + sep)) return null;
  return full;
}

async function serveFile(req: Request, filePath: string, rel: string, extra?: { transform?: (text: string) => string }): Promise<Response> {
  const info = await stat(filePath).catch(() => null);
  if (!info || !info.isFile()) return json({ ok: false, error: "not found" }, 404);
  const etag = `W/"${info.size.toString(36)}-${Math.round(info.mtimeMs).toString(36)}"`;
  const cacheHeaders = {
    ...STATIC_HEADERS,
    "content-type": contentTypeOf(rel),
    etag,
    "cache-control": "public, max-age=0, must-revalidate",
  };
  if (req.headers.get("if-none-match") === etag) {
    return new Response(null, { status: 304, headers: cacheHeaders });
  }
  let body: Buffer | string = await readFile(filePath);
  if (extra?.transform) body = extra.transform(body.toString("utf8"));
  const bytes = typeof body === "string" ? Buffer.from(body, "utf8") : body;
  const headers: Record<string, string> = { ...cacheHeaders, "content-length": String(bytes.byteLength) };
  return new Response(req.method.toUpperCase() === "HEAD" ? null : new Uint8Array(bytes), { status: 200, headers });
}

/**
 * Handle a request if it targets the drawio static namespace; return null otherwise
 * so the caller can answer its own 404. Pure Request/Response (unit-testable).
 */
export async function handleDrawioRequest(req: Request, opts: DrawioStaticOptions): Promise<Response | null> {
  const extId = opts.extId || EXT_ID;
  const url = new URL(req.url);
  const route = parseDrawioRoute(url.pathname, extId);
  if (!route) return null;
  const method = req.method.toUpperCase();
  if (method !== "GET" && method !== "HEAD") {
    return json({ ok: false, error: "method not allowed" }, 405, { allow: "GET, HEAD" });
  }
  if (route.kind === "invalid") {
    return json({ ok: false, error: "invalid path" }, 400);
  }
  if (route.kind === "status") {
    if (!vendorReady(opts.vendorDir)) {
      return json(
        {
          ok: false,
          error: "draw.io runtime assets are missing",
          version: opts.version,
          hint: "Run 'node tools/vendor-drawio.mjs' in the extension source and redeploy, or reinstall the npm package (vendor/drawio is shipped in the tarball).",
        },
        503,
      );
    }
    return json({ ok: true, version: opts.version, license: "Apache-2.0" }, 200);
  }
  if (route.kind === "preview") {
    return serveFile(req, opts.previewFile, "preview.html");
  }

  if (!vendorReady(opts.vendorDir)) {
    return json(
      {
        ok: false,
        error: "draw.io runtime assets are missing",
        version: opts.version,
        hint: "Run 'node tools/vendor-drawio.mjs' in the extension source and redeploy, or reinstall the npm package (vendor/drawio is shipped in the tarball).",
      },
      503,
    );
  }
  const filePath = resolveSafeFile(opts.vendorDir, route.rel);
  if (!filePath) return json({ ok: false, error: "invalid path" }, 400);
  if (route.rel === "js/PreConfig.js") {
    const suffix = buildPreConfigSuffix(drawioPublicBase(req, url, extId));
    return serveFile(req, filePath, route.rel, { transform: (text) => text + suffix });
  }
  if (route.rel === "js/PostConfig.js") {
    return serveFile(req, filePath, route.rel, { transform: (text) => text + POST_CONFIG_SUFFIX });
  }
  return serveFile(req, filePath, route.rel);
}
