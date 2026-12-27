/**
 * URL target helpers for the URL expose dialog (pure, DOM-free).
 *
 * Owned by service-tunnels after the expose feature moved out of aiti-msg-smart:
 *   - parse a clicked http(s) link into port/protocol/path context
 *   - mask credentials for display
 *   - infer the service Base Path prefix
 *   - compose an exposed base URL with the original link path/query/hash
 */

export interface TargetUrlInfo {
  url: URL;
  href: string;
  host: string;
  port: number;
  protocol: "http" | "https";
  pathname: string;
  search: string;
  hash: string;
}

/** Parse an http/https URL; null for other schemes or malformed input. */
export function parseTargetUrl(raw: string): TargetUrlInfo | null {
  let u: URL;
  try { u = new URL(String(raw)); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const protocol: "http" | "https" = u.protocol === "https:" ? "https" : "http";
  return {
    url: u,
    href: u.href,
    host: u.hostname,
    port: u.port ? Number(u.port) : (protocol === "https" ? 443 : 80),
    protocol,
    pathname: u.pathname,
    search: u.search,
    hash: u.hash,
  };
}

/** Mask the password only: `user:secret@host` -> `user:***@host`. */
export function maskTargetUrl(raw: string): string {
  try {
    const u = new URL(String(raw));
    if (!u.username && !u.password) return String(raw);
    const auth = u.username + (u.password ? ":***" : "") + "@";
    return `${u.protocol}//${auth}${u.host}${u.pathname}${u.search}${u.hash}`;
  } catch {
    return String(raw);
  }
}

export function normalizeBasePath(value: unknown): string {
  return String(value || "").trim().replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * Prefill Base Path: the pi-web deployment prefix when the URL targets this instance's own
 * port, else the page's first path segment when the URL shares it (both are conservative
 * signals). Empty means "root".
 */
export function suggestBasePath(
  info: { port?: number; url?: { pathname?: string } } | null | undefined,
  selfPort?: number | string | null,
  selfBasePath?: string | null,
  pagePathname?: string | null,
): string {
  if (!info) return "";
  const bp = normalizeBasePath(selfBasePath);
  if (bp && selfPort && Number(info.port) === Number(selfPort)) return bp;
  const seg = String(pagePathname || "").split("/").filter(Boolean)[0] || "";
  if (!seg || seg === "api" || seg === "extensions") return "";
  const path = String((info.url && info.url.pathname) || "").replace(/^\/+/, "");
  if (path === seg || path.startsWith(seg + "/")) return seg;
  return "";
}

/**
 * Put the exposed base URL and the original URL back together:
 *   base    https://x.example.com/dev            (may carry ?tk=)
 *   original http://127.0.0.1:30146/dev/chat?q=1#h
 *   basePath "dev"
 *   -> https://x.example.com/dev/chat?tk=...&q=1#h
 * The Base Path prefix is removed from the original path first so it is not written twice
 * (the proxy already re-adds it).
 */
export function composeExposedUrl(base: string, original: string, basePath?: string | null): string {
  let b: URL;
  try { b = new URL(String(base)); } catch { return String(base || ""); }
  let o: URL;
  try { o = new URL(String(original)); } catch { return b.href; }
  const bp = normalizeBasePath(basePath);
  let path = o.pathname || "/";
  if (bp) {
    const prefix = "/" + bp;
    const basePathname = (b.pathname || "/").replace(/\/+$/, "");
    // The base already carries the prefix (proxy mode) -> strip it from the original path.
    // A root base keeps it: the service still expects /dev.
    const baseHasPrefix = basePathname === prefix || basePathname.endsWith(prefix);
    if (baseHasPrefix) {
      if (path === prefix) path = "/";
      else if (path.startsWith(prefix + "/")) path = path.slice(prefix.length);
    }
  }
  if (!path.startsWith("/")) path = "/" + path;
  let basePathname = b.pathname || "/";
  if (basePathname.endsWith("/")) basePathname = basePathname.slice(0, -1);
  b.pathname = (basePathname + path).replace(/\/{2,}/g, "/") || "/";
  const baseQuery = b.search ? b.search.slice(1) : "";
  const origQuery = o.search ? o.search.slice(1) : "";
  const merged = [baseQuery, origQuery].filter(Boolean).join("&");
  b.search = merged ? "?" + merged : "";
  b.hash = o.hash || "";
  return b.href;
}
