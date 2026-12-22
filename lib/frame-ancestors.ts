// Which pages may put Pi Web's own pages (`/`, `/login`) in a frame. The app
// drives an agent that runs commands, and with no password set it needs no
// cookie, so a site that frames it gets a working UI it can lay its own
// content over and steer clicks and drops into. Only Pi Web's own origin may
// frame it unless PI_WEB_FRAME_ANCESTORS names more: a launcher or portal
// that embeds Pi Web in an iframe from another origin.

// One CSP source expression: a scheme (`https:`), `*`, or a host with an
// optional scheme, wildcard subdomain and port, e.g. `https://portal.example`,
// `http://localhost:*`, `*.example.com`. Nothing that could end the directive
// (`;`, `,`, whitespace) or add a keyword.
const SOURCE_EXPRESSION = /^(?:\*|[a-z][a-z0-9+.-]*:|(?:[a-z][a-z0-9+.-]*:\/\/)?(?:\*|(?:\*\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:.]+\])(?::(?:\d{1,5}|\*))?\/?)$/i;

let warnedValue: string | undefined;

// Service virtual hosts (`<port>.<domain>`, `<port>-<label>.<domain>`) are served
// under PI_WEB_BASE_DOMAIN, and the pages there embed Pi Web's AI window in an
// iframe. Their origins are ancestors by construction, so every https subdomain
// of a deployment domain is allowed without listing each port/label in
// PI_WEB_FRAME_ANCESTORS. An explicit scheme in the entry wins; a bare
// `host[:port]` (the usual form) is treated as https, which is what nginx serves.
function baseDomainSources(value = process.env.PI_WEB_BASE_DOMAIN): string[] {
  const out: string[] = [];
  for (const entry of (value ?? "").split(",").map((part) => part.trim()).filter(Boolean)) {
    const scheme = entry.match(/^([a-z][a-z0-9+.-]*):\/\//i)?.[1]?.toLowerCase() ?? "https";
    const bare = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/+$/, "");
    // Nothing that could end the directive, and IP literals have no subdomains.
    if (!bare || /[*\s;,]/.test(bare)) continue;
    const host = bare.replace(/:\d+$/, "");
    if (/^\[[0-9a-f:.]+\]$/i.test(host) || /^\d+(?:\.\d+){3}$/.test(host)) continue;
    const source = `${scheme}://*.${bare}`;
    if (SOURCE_EXPRESSION.test(source)) out.push(source);
  }
  return out;
}

export function frameAncestorSources(value = process.env.PI_WEB_FRAME_ANCESTORS): string[] {
  const entries = (value ?? "").split(",").map((entry) => entry.trim()).filter(Boolean);
  const valid = entries.filter((entry) => SOURCE_EXPRESSION.test(entry));
  if (valid.length !== entries.length && warnedValue !== value) {
    warnedValue = value;
    const invalid = entries.filter((entry) => !valid.includes(entry));
    console.warn(`[pi-web] PI_WEB_FRAME_ANCESTORS: ignoring ${invalid.map((entry) => JSON.stringify(entry)).join(", ")}`);
  }
  return [...new Set([...valid, ...baseDomainSources(), ...runtimeFrameAncestors()])];
}

// ----------------------------------------------------------------------------
// Runtime allow-list — an embedder can ask for its own origin while the server
// runs instead of editing an env var and restarting. Two callers:
//   · the confirmation page (POST /api/frame-ancestors/allow) — user-initiated, 1h by default
//   · a service-tunnels vhost (extensions/service-tunnels) registering the page origin it serves,
//     so "expose a local page" also permits that page to frame Pi Web (renewed per request).
// Kept on globalThis: the middleware graph and route-handler graph are separate module instances,
// and both must read the same map.
const RUNTIME_KEY = "__piWebFrameAncestorSources";
/** How long a runtime allowance lives. vhosts renew it on every request; the confirmation page
 *  states it. Entries restored from the persisted file (the "remember" checkbox) never expire. */
export const RUNTIME_ALLOW_TTL_MS = 60 * 60 * 1000;
/** Hard cap so a misbehaving caller cannot grow the set without bound. */
const MAX_RUNTIME_SOURCES = 50;

type RuntimeEntry = { expiresAt: number | null };

function runtimeMap(): Map<string, RuntimeEntry> {
  const g = globalThis as unknown as Record<string, unknown>;
  const current = g[RUNTIME_KEY];
  if (current instanceof Map) return current as Map<string, RuntimeEntry>;
  // Migration: a middleware hot reload can run the new code against the Set a previous version
  // stored on the same global. Convert it instead of destructuring strings (which yields the first
  // character of each source).
  const map = new Map<string, RuntimeEntry>();
  if (current instanceof Set) {
    for (const source of current as Set<string>) map.set(String(source), { expiresAt: null });
  }
  g[RUNTIME_KEY] = map;
  return map;
}

/**
 * Add one origin/pattern to the runtime allow-list.
 * ttlMs = null → never expires (entries restored from the persisted file);
 * ttlMs = number → sliding window (renewing never shortens an entry, and a persistent entry
 * stays persistent). Returns the stored source or null when invalid / over the cap.
 */
export function registerFrameAncestor(source: string, ttlMs: number | null = null): string | null {
  const s = String(source ?? "").trim();
  if (!s || !SOURCE_EXPRESSION.test(s)) return null;
  const map = runtimeMap();
  const prev = map.get(s);
  if (prev && prev.expiresAt === null) return s; // already persistent
  const expiresAt = ttlMs === null ? null : Date.now() + Math.max(1000, ttlMs);
  if (prev && expiresAt !== null && prev.expiresAt !== null && prev.expiresAt > expiresAt) return s; // never shorten
  if (!prev && map.size >= MAX_RUNTIME_SOURCES) return null;
  map.set(s, { expiresAt });
  return s;
}

/** Live runtime sources (expired entries are dropped on read). */
export function runtimeFrameAncestors(): string[] {
  const map = runtimeMap();
  const now = Date.now();
  const out: string[] = [];
  for (const [source, entry] of map) {
    if (entry.expiresAt !== null && entry.expiresAt <= now) {
      map.delete(source);
      continue;
    }
    out.push(source);
  }
  return out;
}

/** Does one CSP source expression cover this origin? Used by /frame-check to decide when to stop
 *  waiting and navigate into the real page (and by the status endpoint). Mirrors the browser's
 *  frame-ancestors matching for the forms this app emits: *, scheme:, host, *.host, optional port
 *  wildcard. */
export function sourceAllowsOrigin(source: string, origin: string): boolean {
  const src = String(source || "").trim();
  if (!src || !SOURCE_EXPRESSION.test(src)) return false;
  if (src === "*") return true;
  let target: URL;
  try { target = new URL(origin); } catch { return false; }
  const targetPort = target.port || (target.protocol === "https:" ? "443" : "80");
  // Scheme-only source: `https:` allows every https origin.
  if (/^[a-z][a-z0-9+.-]*:$/i.test(src)) return src.toLowerCase() === target.protocol.toLowerCase();
  const schemeMatch = src.match(/^([a-z][a-z0-9+.-]*):\/\//i);
  const scheme = schemeMatch ? schemeMatch[1].toLowerCase() : "https"; // bare host[:port] = https (nginx)
  const rest = src.replace(/^[a-z][a-z0-9+.-]*:\/\//i, "").replace(/\/+$/, "");
  if (scheme !== target.protocol.replace(":", "").toLowerCase()) return false;
  const portMatch = rest.match(/:([^:\/]+)$/);
  const wantPort = portMatch ? portMatch[1] : "";
  const hostPart = (portMatch ? rest.slice(0, -(portMatch[0].length)) : rest).toLowerCase();
  if (wantPort && wantPort !== "*" && wantPort !== targetPort) return false;
  if (!wantPort && targetPort !== (scheme === "https" ? "443" : "80")) return false;
  const host = target.hostname.toLowerCase();
  if (hostPart.startsWith("*.")) {
    const suffix = hostPart.slice(1); // ".example.com"
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === hostPart;
}

/** Valid CSP source expression (the same grammar the allow endpoint accepts). */
export function isValidFrameAncestorSource(source: string): boolean {
  const s = String(source ?? "").trim();
  return !!s && SOURCE_EXPRESSION.test(s);
}

/** Is this origin allowed to frame Pi Web right now (env + deployment domains + runtime list)?
 *  selfOrigin short-circuits the 'self' keyword: CSP always allows the page's own origin, and the
 *  status endpoint must agree with proxy.ts — otherwise a page embedded by the same instance but a
 *  different origin (127.0.0.1:30142 vs pi.example.com:57442) polls forever. */
export function originMayFrame(origin: string, selfOrigin?: string): boolean {
  if (selfOrigin && origin === selfOrigin) return true;
  return frameAncestorSources().some((source) => sourceAllowsOrigin(source, origin));
}

// Documents Pi Web serves for its own frames (the DOCX preview, an SVG
// opened as a document) name the same ancestors: frame-ancestors checks every ancestor up to the top page, so
// 'self' alone blanks them once a launcher embeds Pi Web.
export function frameAncestorsDirective(value = process.env.PI_WEB_FRAME_ANCESTORS): string {
  return ["frame-ancestors", "'self'", ...frameAncestorSources(value)].join(" ");
}

export function pageFramingHeaders(value = process.env.PI_WEB_FRAME_ANCESTORS): [string, string][] {
  const sources = frameAncestorSources(value);
  const headers: [string, string][] = [
    ["Content-Security-Policy", frameAncestorsDirective(value)],
  ];
  // X-Frame-Options cannot name another origin. Browsers that know
  // frame-ancestors ignore it, so it only guards older ones, and only when
  // there is no other origin to let through.
  if (sources.length === 0) headers.push(["X-Frame-Options", "SAMEORIGIN"]);
  return headers;
}
