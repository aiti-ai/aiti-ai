/**
 * aiti-editor · preview resource namespace (pure helpers).
 *
 * One resolution rule for every preview surface:
 *   - `a.png`, `./a.png`, `sub/a.png` and `/a.png` all resolve against the
 *     previewed document's own directory;
 *   - `../a.png` may walk up to the namespace root (the project cwd) but never past it;
 *   - `http(s):`, `data:`, `blob:`, `#anchor`, `//cdn` are left untouched.
 *
 * The filesystem path never enters a URL: the URL is
 * `<editorBase>/preview/<ticket>/<path relative to the namespace root>` and the
 * server redeems the ticket to recover the entry file.
 *
 * Kept free of DOM/window imports so `node --test` can import it directly; the
 * markdown iframe carries its own copy of the tiny resolver (generated script),
 * and the parity table in `preview-resource.test.mjs` keeps the two in sync.
 */

import { MEDIA_TAGS, isBlockableMediaUrl, mediaPlaceholder } from "../../shared/preview-media.ts";

export interface PreviewNamespace {
  /** Namespace base URL (absolute or root-relative), ending with "/". */
  base: string;
  /** Document directory relative to the namespace root (POSIX, "" = root). */
  docDir: string;
}

/** Normalize separators (Windows paths arrive with backslashes) and collapse runs. */
export function slashes(p: string): string {
  return String(p == null ? "" : p).replace(/\\/g, "/").replace(/\/{2,}/g, "/");
}

function trimmed(p: string): string {
  return slashes(p).replace(/\/+$/, "");
}

/** True when both strings name the same path (case-insensitive, as on Windows). */
export function samePath(a: string, b: string): boolean {
  const x = trimmed(a), y = trimmed(b);
  return !!x && x.toLowerCase() === y.toLowerCase();
}

/** Path relative to root (POSIX form), or "" when filePath is not inside root. */
export function relWithin(filePath: string, root: string): string {
  const f = trimmed(filePath), r = trimmed(root);
  if (!f || !r) return "";
  if (f.toLowerCase() === r.toLowerCase()) return "";
  if (!f.toLowerCase().startsWith(r.toLowerCase() + "/")) return "";
  return f.slice(r.length + 1);
}

/** The namespace root for a document: cwd when it contains the file, else "". */
export function namespaceRootOf(filePath: string, cwd: string): string {
  const root = trimmed(cwd);
  if (!root) return "";
  return relWithin(filePath, root) || samePath(filePath, root) ? root : "";
}

/** Directory of the document relative to the namespace root ("" = root). */
export function docDirRel(filePath: string, root: string): string {
  const rel = relWithin(filePath, root);
  if (!rel) return "";
  const i = rel.lastIndexOf("/");
  return i < 0 ? "" : rel.slice(0, i);
}

/** The document itself relative to the namespace root ("" when not inside). */
export function entryRel(filePath: string, root: string): string {
  return relWithin(filePath, root);
}

/** Encode a POSIX relative path segment-by-segment (decode first when possible). */
export function encodeRelPath(rel: string): string {
  return String(rel || "").split("/").filter(Boolean).map((seg) => {
    let raw = seg;
    try { raw = decodeURIComponent(seg); } catch { /* keep the literal segment */ }
    return encodeURIComponent(raw);
  }).join("/");
}

/** `/api/extensions/aiti-editor/preview/<ticket>/` ("" when no ticket). */
export function previewBasePath(editorBase: string, ticket: string): string {
  const base = String(editorBase || "").replace(/\/+$/, "");
  if (!base || !ticket) return "";
  return base + "/preview/" + encodeURIComponent(ticket) + "/";
}

/** Base URL of the document directory inside the namespace (ends with "/"). */
export function previewDocBase(base: string, docDir: string): string {
  const b = String(base || "");
  if (!b) return "";
  const withSlash = b.endsWith("/") ? b : b + "/";
  const dir = encodeRelPath(docDir);
  return withSlash + (dir ? dir + "/" : "");
}

/** Root-relative base → absolute URL (srcdoc's own URL is about:srcdoc). */
export function absPreviewBase(base: string, from: string): string {
  const src = String(base || "");
  if (!src) return "";
  try { return new URL(src).href; } catch { /* relative form needs a base */ }
  try { return new URL(src, from).href; } catch { return ""; }
}

/**
 * Normalize a relative reference against the namespace root.
 * Returns null when `..` would escape the root.
 */
export function normalizeRel(rel: string): string | null {
  const out: string[] = [];
  for (const seg of slashes(String(rel || "")).split("/")) {
    if (!seg || seg === ".") continue;
    if (seg.indexOf("\0") >= 0) return null;
    if (seg === "..") {
      if (!out.length) return null;
      out.pop();
      continue;
    }
    out.push(seg);
  }
  return out.join("/");
}

/** App-internal absolute paths that must keep pointing at pi-web, not the previewed project. */
function isAppPath(path: string): boolean {
  return /^\/(?:api|_next)(?:\/|$)/.test(path);
}

/**
 * Rewrite one URL reference into the preview namespace.
 * "" means "leave it unchanged" (external scheme, anchor, query-only, escaping the root).
 */
export function resolvePreviewRef(ref: string, ns: PreviewNamespace): string {
  const raw = String(ref == null ? "" : ref).trim();
  if (!raw || raw.charAt(0) === "#") return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || raw.startsWith("//")) return "";
  const m = /^([^?#]*)([\s\S]*)$/.exec(raw);
  const path = m ? m[1] : "";
  const suffix = m ? m[2] || "" : "";
  if (!path) return "";
  if (isAppPath(path)) return "";
  const body = path.charAt(0) === "/" ? path.slice(1) : path;
  const norm = normalizeRel((ns.docDir ? ns.docDir + "/" : "") + body);
  if (norm == null) return "";
  return ns.base + encodeRelPath(norm) + suffix;
}

/** Absolute filesystem target for a reference (link rerouting), or "". */
export function resolvePreviewPath(ref: string, ns: PreviewNamespace, root: string): string {
  const rawRoot = String(root || "").replace(/[\\/]+$/, "");
  const base = trimmed(root);
  if (!base) return "";
  const raw = String(ref == null ? "" : ref).trim();
  if (!raw || raw.charAt(0) === "#") return "";
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(raw) || raw.startsWith("//")) return "";
  const m = /^([^?#]*)([\s\S]*)$/.exec(raw);
  const path = m ? m[1] : "";
  if (!path || isAppPath(path)) return "";
  const body = path.charAt(0) === "/" ? path.slice(1) : path;
  const norm = normalizeRel((ns.docDir ? ns.docDir + "/" : "") + body);
  if (norm == null) return "";
  const sep = rawRoot.indexOf("\\") >= 0 && rawRoot.indexOf("/") < 0 ? "\\" : "/";
  return rawRoot + sep + norm.split("/").join(sep);
}

/** Rewrite a srcset attribute ("url descriptor, url descriptor"). */
export function rewriteSrcset(value: string, ns: PreviewNamespace): string {
  const src = String(value == null ? "" : value);
  if (!src || src.indexOf("data:") >= 0) return src;
  return src.split(",").map((part) => {
    const m = /^(\s*)(\S+)([\s\S]*)$/.exec(part);
    if (!m) return part;
    return m[1] + (resolvePreviewRef(m[2], ns) || m[2]) + m[3];
  }).join(",");
}

/** Rewrite `url(...)` references inside a CSS fragment. */
export function rewriteCssUrls(css: string, ns: PreviewNamespace): string {
  return String(css == null ? "" : css).replace(/url\(\s*(['"]?)([^'")]+)\1\s*\)/gi, (all, _q, u) => {
    const next = resolvePreviewRef(u, ns);
    return next ? "url(" + next + ")" : all;
  });
}

/** Minimal element surface shared by the real DOM and the test stub. */
export interface UrlElementLike {
  tagName?: string;
  textContent?: string | null;
  getAttribute?: (name: string) => string | null;
  setAttribute?: (name: string, value: string) => void;
  children?: ArrayLike<UrlElementLike>;
}

const URL_ATTRS: Record<string, string[]> = {
  IMG: ["src"], SOURCE: ["src"], VIDEO: ["src", "poster"], AUDIO: ["src"],
  TRACK: ["src"], INPUT: ["src"], EMBED: ["src"], OBJECT: ["data"],
  IFRAME: ["src"], LINK: ["href"], SCRIPT: ["src"], A: ["href"],
};

/**
 * Rewrite URL-bearing attributes (and CSS url()/srcset) on an element subtree.
 * Used by the HTML fast preview in the parent page; markdown does the same
 * inside its generated iframe script.
 */
export function rewriteElementUrls(el: UrlElementLike, ns: PreviewNamespace): void {
  if (!el || typeof el !== "object") return;
  const tag = String(el.tagName || "").toUpperCase();
  const attrs = URL_ATTRS[tag];
  if (attrs && el.getAttribute && el.setAttribute) {
    for (const attr of attrs) {
      const value = el.getAttribute(attr);
      if (!value) continue;
      const next = resolvePreviewRef(value, ns);
      if (!next) continue;
      if (tag === "A") el.setAttribute("data-aiti-ref", value);
      el.setAttribute(attr, next);
    }
  }
  if (el.getAttribute && el.setAttribute) {
    const srcset = el.getAttribute("srcset");
    if (srcset) el.setAttribute("srcset", rewriteSrcset(srcset, ns));
    const style = el.getAttribute("style");
    if (style) el.setAttribute("style", rewriteCssUrls(style, ns));
  }
  if (tag === "STYLE" && typeof el.textContent === "string") {
    el.textContent = rewriteCssUrls(el.textContent, ns);
  }
  const kids = el.children;
  if (kids && typeof (kids as ArrayLike<UrlElementLike>).length === "number") {
    for (let i = 0; i < (kids as ArrayLike<UrlElementLike>).length; i++) {
      rewriteElementUrls((kids as ArrayLike<UrlElementLike>)[i], ns);
    }
  }
}

/**
 * Replace media URLs in an element subtree with a "blocked" placeholder.
 * Untrusted HTML previews call this after URL rewriting; the original value is
 * kept in a data attribute so a trust action can rebuild the document.
 */
export function blockMediaUrls(el: UrlElementLike): void {
  if (!el || typeof el !== "object") return;
  const tag = String(el.tagName || "").toUpperCase();
  if (MEDIA_TAGS.has(tag) && el.getAttribute && el.setAttribute) {
    for (const attr of ["src", "poster"]) {
      const value = el.getAttribute(attr);
      if (!value || !isBlockableMediaUrl(value)) continue;
      el.setAttribute("data-aiti-blocked-" + attr, value);
      el.setAttribute("data-aiti-blocked", "1");
      el.setAttribute(attr, mediaPlaceholder(value));
    }
    const srcset = el.getAttribute("srcset");
    if (srcset) {
      const first = String(srcset).split(",")[0].trim().split(/\s+/)[0];
      if (isBlockableMediaUrl(first)) {
        el.setAttribute("data-aiti-blocked-srcset", srcset);
        el.setAttribute("data-aiti-blocked", "1");
        el.setAttribute("srcset", mediaPlaceholder(first));
      }
    }
  }
  const kids = el.children;
  if (kids && typeof (kids as ArrayLike<UrlElementLike>).length === "number") {
    for (let i = 0; i < (kids as ArrayLike<UrlElementLike>).length; i++) {
      blockMediaUrls((kids as ArrayLike<UrlElementLike>)[i]);
    }
  }
}
