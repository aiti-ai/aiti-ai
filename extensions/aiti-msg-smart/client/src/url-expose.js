/**
 * URL confirmation + local expose helpers (pure, DOM-free).
 *
 * The popover only renders; every decision that can be unit-tested lives here:
 *   - local host classification (loopback / private / link-local / mDNS name)
 *   - credential masking for display
 *   - Base Path inference and exposed-URL composition
 *   - service-tunnels /status normalization, ParamSpec defaults, expose body
 *   - expose preset config round-trip, shared with the service-tunnels Ports page
 *
 * service-tunnels owns the expose engine; this module only shapes its public API.
 */

// IPv4 ranges that mean "this machine or this LAN". Ordered: more specific first is
// irrelevant because the ranges do not overlap.
const V4_RANGES = [
  { base: [127, 0, 0, 0], bits: 8, kind: "loopback" },
  { base: [0, 0, 0, 0], bits: 8, kind: "loopback" }, // 0.0.0.0 = this host
  { base: [10, 0, 0, 0], bits: 8, kind: "private" },
  { base: [172, 16, 0, 0], bits: 12, kind: "private" },
  { base: [192, 168, 0, 0], bits: 16, kind: "private" },
  { base: [169, 254, 0, 0], bits: 16, kind: "link-local" },
  { base: [100, 64, 0, 0], bits: 10, kind: "private" }, // CGNAT
];

function ipv4ToInt(host) {
  const parts = String(host).split(".");
  if (parts.length !== 4) return null;
  let ip = 0;
  for (const p of parts) {
    if (!/^\d{1,3}$/.test(p)) return null;
    const n = Number(p);
    if (n > 255) return null;
    ip = ((ip << 8) | n) >>> 0;
  }
  return ip;
}

function ipv4Kind(host) {
  const ip = ipv4ToInt(host);
  if (ip === null) return null;
  for (const r of V4_RANGES) {
    const base = ipv4ToInt(r.base.join("."));
    const mask = r.bits === 0 ? 0 : (0xffffffff << (32 - r.bits)) >>> 0;
    if (((ip & mask) >>> 0) === ((base & mask) >>> 0)) return r.kind;
  }
  return null;
}

function ipv6Kind(host) {
  const s = String(host).toLowerCase();
  if (!s.includes(":")) return null;
  const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
  if (mapped) return ipv4Kind(mapped[1]);
  if (s === "::1" || s === "::" || s === "0:0:0:0:0:0:0:1" || s === "0:0:0:0:0:0:0:0") return "loopback";
  const first = s.split(":")[0];
  const hextet = parseInt(first || "0", 16);
  if (!Number.isNaN(hextet)) {
    if ((hextet & 0xfe00) === 0xfc00) return "private"; // fc00::/7 unique-local
    if ((hextet & 0xffc0) === 0xfe80) return "link-local"; // fe80::/10
  }
  return null;
}

/**
 * Classify a URL hostname. Returns "loopback" | "private" | "link-local" |
 * "local-name" | null (public). Zone ids and brackets are stripped; a trailing
 * dot (FQDN form) is ignored.
 */
export function localHostKind(hostname) {
  let h = String(hostname || "").trim().toLowerCase();
  if (!h) return null;
  h = h.replace(/^\[/, "").replace(/\]$/, "").replace(/\.$/, "");
  h = h.replace(/%.*$/, ""); // IPv6 zone id
  if (!h) return null;
  if (h === "localhost" || h.endsWith(".localhost")) return "loopback";
  const v4 = ipv4Kind(h);
  if (v4) return v4;
  const v6 = ipv6Kind(h);
  if (v6) return v6;
  if (h.endsWith(".local") || h.endsWith(".lan") || h.endsWith(".home") || h.endsWith(".internal")) return "local-name";
  if (!h.includes(".") && !h.includes(":")) return "local-name"; // single-label intranet name
  return null;
}

/**
 * Analyze an http/https URL. Returns null for other schemes or malformed input.
 * `port` falls back to the scheme default so an expose request always has one.
 */
export function analyzeUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return null; }
  if (u.protocol !== "http:" && u.protocol !== "https:") return null;
  const kind = localHostKind(u.hostname);
  return {
    url: u,
    href: u.href,
    host: u.hostname,
    port: u.port ? Number(u.port) : (u.protocol === "https:" ? 443 : 80),
    explicitPort: Boolean(u.port),
    kind,
    local: kind != null,
  };
}

/** Mask the password only: `user:secret@host` -> `user:***@host`. */
export function maskUrl(raw) {
  try {
    const u = new URL(String(raw));
    if (!u.username && !u.password) return String(raw);
    const auth = u.username + (u.password ? ":***" : "") + "@";
    return `${u.protocol}//${auth}${u.host}${u.pathname}${u.search}${u.hash}`;
  } catch {
    return String(raw);
  }
}

export function normalizeBasePath(value) {
  return String(value || "").trim().replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * Default protocol for the compact expose form.
 *
 * The service-tunnels /status?detect=<port> probe falls back to "tcp" when
 * nothing is listening (connection refused) or the socket is not HTTP(S). A URL
 * the user explicitly wrote as http(s):// must not land in the tcp-only path
 * (no auth providers, forced risk acknowledgement, ngrok TCP needs a paid
 * account) just because the local service is down. Trust the probe only when it
 * actually observed HTTP(S); otherwise follow the URL scheme.
 */
export function defaultExposeProtocol(analysis, detected) {
  const d = String(detected || "").toLowerCase();
  if (d === "http" || d === "https") return d;
  let scheme = "";
  try { scheme = String((analysis && analysis.url && analysis.url.protocol) || "").toLowerCase(); } catch {}
  return scheme === "https:" ? "https" : "http";
}

/**
 * Prefill Base Path: the pi-web deployment prefix when the URL targets this
 * instance's own port, else the page's first path segment when the URL shares
 * it (both are conservative signals). Empty means "root".
 */
export function suggestBasePath(info, selfPort, selfBasePath, pagePathname) {
  if (!info) return "";
  const bp = normalizeBasePath(selfBasePath);
  if (bp && selfPort && Number(info.port) === Number(selfPort)) return bp;
  const seg = String(pagePathname || "").split("/").filter(Boolean)[0] || "";
  if (!seg || seg === "api" || seg === "extensions") return "";
  const path = String(info.url.pathname || "").replace(/^\/+/, "");
  if (path === seg || path.startsWith(seg + "/")) return seg;
  return "";
}

/**
 * Put the exposed base URL and the original URL back together:
 *   base    https://x.example.com/dev            (may carry ?tk=)
 *   original http://127.0.0.1:30146/dev/chat?q=1#h
 *   basePath "dev"
 *   -> https://x.example.com/dev/chat?tk=...&q=1#h
 * The Base Path prefix is removed from the original path first so it is not
 * written twice (the proxy already re-adds it).
 */
export function composeExposedUrl(base, original, basePath) {
  let b;
  try { b = new URL(String(base)); } catch { return String(base || ""); }
  let o;
  try { o = new URL(String(original)); } catch { return b.href; }
  const bp = normalizeBasePath(basePath);
  let path = o.pathname || "/";
  if (bp) {
    const prefix = "/" + bp;
    const basePathname = (b.pathname || "/").replace(/\/+$/, "");
    // The base already carries the prefix (proxy mode) → strip it from the
    // original path. A root base keeps it: the service still expects /dev.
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

/** Normalize an exposePresets payload (status and preset-save / preset-delete replies). */
export function normalizeExposePresets(data) {
  const d = data && typeof data === "object" ? data : {};
  return {
    presets: Array.isArray(d.presets)
      ? d.presets
          .filter((p) => p && typeof p.id === "string" && typeof p.name === "string")
          .map((p) => ({ id: p.id, name: p.name, updatedAt: typeof p.updatedAt === "number" ? p.updatedAt : 0 }))
      : [],
    lastUsedAt: typeof d.lastUsedAt === "number" ? d.lastUsedAt : null,
  };
}

/** Normalize a service-tunnels /status payload; every field has a safe fallback. */
export function normalizeStatus(data) {
  const d = data && typeof data === "object" ? data : {};
  const providers = Array.isArray(d.providers) ? d.providers.filter((p) => typeof p === "string") : [];
  if (!providers.includes("none")) providers.unshift("none");
  const tunnelSchemas = d.tunnelSchemas && typeof d.tunnelSchemas === "object" ? d.tunnelSchemas : {};
  const tunnelMetas = d.tunnelMetas && typeof d.tunnelMetas === "object" ? d.tunnelMetas : {};
  const caps = d.capabilities && typeof d.capabilities === "object" ? d.capabilities : {};
  return {
    providers,
    providerOrder: Array.isArray(d.providerOrder) ? d.providerOrder : providers,
    defaultProvider: typeof d.defaultProvider === "string" && d.defaultProvider ? d.defaultProvider : "none",
    tunnelSchemas,
    tunnelMetas,
    authProviderSchemas: d.authProviderSchemas && typeof d.authProviderSchemas === "object" ? d.authProviderSchemas : {},
    sites: Array.isArray(d.sites)
      ? d.sites.map((s) => (typeof s === "string" ? s : (s && typeof s.name === "string" ? s.name : ""))).filter(Boolean)
      : [],
    userManagers: Array.isArray(d.userManagers) ? d.userManagers : [],
    exposeModes: Array.isArray(caps.exposeModes) ? caps.exposeModes : [],
    exposes: Array.isArray(d.exposes) ? d.exposes : [],
    self: d.self && typeof d.self === "object" ? d.self : {},
    tunnelTcpSupport: Array.isArray(d.tunnelTcpSupport) ? d.tunnelTcpSupport : [],
    exposePresets: normalizeExposePresets(d.exposePresets),
  };
}

/**
 * Apply a stored expose preset to the popover form (same fields as the service-tunnels
 * Ports page applyPresetConfig). Popover-only fields survive: the port always comes from
 * the clicked URL, and risk/host confirmations are never restored from a preset.
 */
export function applyPresetConfig(form, cfg) {
  const f = form || {};
  const c = cfg && typeof cfg === "object" ? cfg : {};
  const protocol = c.protocol === "https" || c.protocol === "tcp" ? c.protocol : "http";
  const mode = protocol === "tcp"
    ? "tunnel"
    : (["tunnel", "proxy", "both", "portmap", "ipv6"].includes(c.mode) ? c.mode : "tunnel");
  const out = {
    ...f,
    provider: typeof c.provider === "string" && c.provider ? c.provider : "none",
    tunnel: typeof c.tunnel === "string" && c.tunnel ? c.tunnel : "cloudflared",
    protocol,
    mode,
    site: typeof c.site === "string" ? c.site : "",
    tunnelParams: { ...(c.tunnelParams && typeof c.tunnelParams === "object" ? c.tunnelParams : {}) },
    providerParams: { ...(c.providerParams && typeof c.providerParams === "object" ? c.providerParams : {}) },
    portmap: { method: "auto", gateway: "", externalPort: "", leaseSeconds: "" },
    ipv6: "auto",
    ipv6Manual: "",
  };
  if (typeof c.serviceBasePath === "string") out.basePath = normalizeBasePath(c.serviceBasePath);
  return out;
}

/** Serialize the popover expose form into a service-tunnels preset config. */
export function presetConfigFromForm(form) {
  const f = form || {};
  const protocol = f.protocol === "https" || f.protocol === "tcp" ? f.protocol : "http";
  const mode = protocol === "tcp"
    ? "tunnel"
    : (["tunnel", "proxy", "both", "portmap", "ipv6"].includes(f.mode) ? f.mode : "tunnel");
  return {
    provider: protocol === "tcp" ? null : (typeof f.provider === "string" && f.provider ? f.provider : "none"),
    tunnel: typeof f.tunnel === "string" && f.tunnel ? f.tunnel : "cloudflared",
    protocol,
    mode,
    site: typeof f.site === "string" ? f.site : "",
    serviceBasePath: normalizeBasePath(f.basePath),
    tunnelParams: { ...(f.tunnelParams && typeof f.tunnelParams === "object" ? f.tunnelParams : {}) },
    providerParams: { ...(f.providerParams && typeof f.providerParams === "object" ? f.providerParams : {}) },
  };
}

/** Default preset name: mode+auth@site (tcp has no auth segment; empty site = default). */
export function suggestPresetName(form) {
  const f = form || {};
  const protocol = f.protocol === "https" || f.protocol === "tcp" ? f.protocol : "http";
  const mode = protocol === "tcp"
    ? "tunnel"
    : (["tunnel", "proxy", "both", "portmap", "ipv6"].includes(f.mode) ? f.mode : "tunnel");
  const auth = protocol === "tcp" || !f.provider || f.provider === "none" ? "none" : f.provider;
  const site = f.site || "default";
  return `${mode}+${auth}@${site}`;
}

/** Tunnel picker entries: dangerous/command types stay hidden, favorites first. */
export function tunnelChoices(status, protocol) {
  const s = normalizeStatus(status);
  return Object.entries(s.tunnelSchemas)
    .filter(([id]) => id !== "command" && !s.tunnelMetas[id]?.dangerous)
    .filter(([id]) => protocol !== "tcp" || !s.tunnelTcpSupport.length || s.tunnelTcpSupport.includes(id))
    .map(([id, specs]) => ({
      id,
      favorite: Boolean(s.tunnelMetas[id]?.favorite),
      params: Array.isArray(specs) ? specs : [],
    }))
    .sort((a, b) => (Number(b.favorite) - Number(a.favorite)) || (a.params.length - b.params.length));
}

/** ParamSpec defaults (fixed specs contribute their current value).
 *  Values are strings, matching service-tunnels' own form state: booleans are
 *  "true"/"false" so a false value is sent explicitly instead of dropped. */
export function paramDefaults(specs) {
  const out = {};
  for (const s of Array.isArray(specs) ? specs : []) {
    if (!s || typeof s.key !== "string") continue;
    if (s.fixed) {
      if (s.value !== undefined && s.value !== null) out[s.key] = String(s.value);
      continue;
    }
    if (s.default !== undefined && s.default !== null) out[s.key] = String(s.default);
  }
  return out;
}

/** Drop empty values so optional params are not sent as empty strings. */
export function cleanParams(params) {
  const out = {};
  for (const [k, v] of Object.entries(params || {})) {
    if (v === undefined || v === null || v === "") continue;
    out[k] = v;
  }
  return out;
}

/**
 * Build the POST body for service-tunnels expose from the compact form state.
 * Mirrors the upgrade assistant's rules: tcp forces tunnel mode and no gateway
 * auth; portmap/ipv6 params only travel in their own mode.
 */
export function buildExposeBody(form) {
  const f = form || {};
  const port = Number(f.port);
  const protocol = f.protocol === "https" || f.protocol === "tcp" ? f.protocol : "http";
  const mode = protocol === "tcp"
    ? "tunnel"
    : (["tunnel", "proxy", "both", "portmap", "ipv6"].includes(f.mode) ? f.mode : "tunnel");
  const provider = protocol === "tcp" ? null : (f.provider || "none");
  const body = {
    action: "expose",
    port,
    auth: provider !== "none" && protocol !== "tcp",
    provider,
    tunnel: f.tunnel || "cloudflared",
    protocol,
    mode,
    tunnelParams: cleanParams(f.tunnelParams),
    providerParams: cleanParams(f.providerParams),
  };
  if (f.site) body.site = f.site;
  if (mode === "portmap") {
    const src = f.portmap || {};
    const pm = {};
    if (src.method && src.method !== "auto") pm.method = src.method;
    if (src.gateway && String(src.gateway).trim()) pm.gateway = String(src.gateway).trim();
    if (src.externalPort && String(src.externalPort).trim()) pm.externalPort = Number(src.externalPort);
    if (src.leaseSeconds && String(src.leaseSeconds).trim()) pm.leaseSeconds = Number(src.leaseSeconds);
    if (Object.keys(pm).length) body.portmap = pm;
  }
  if (mode === "ipv6") {
    const addr = f.ipv6 === "__manual"
      ? String(f.ipv6Manual || "").trim()
      : (f.ipv6 && f.ipv6 !== "auto" ? String(f.ipv6) : "");
    if (addr) body.ipv6 = { address: addr };
  }
  const bp = normalizeBasePath(f.basePath);
  if (bp) body.serviceBasePath = bp;
  if (f.allowToolDownload) body.allowToolDownload = true;
  return body;
}

/**
 * Result URLs from an expose response, de-duplicated by address without query
 * (the same URL appears with and without ?tk=); the token-carrying variant wins.
 */
export function pickResultUrls(result) {
  const r = result || {};
  const all = [r.url, r.localUrl, r.baseUrl, r.domainUrl, r.loginUrl, ...(Array.isArray(r.altUrls) ? r.altUrls : [])]
    .filter((u) => typeof u === "string" && u);
  const byBase = new Map();
  for (const u of all) {
    const key = u.split("?")[0];
    const prev = byBase.get(key);
    if (!prev || (!/[?&]tk=/.test(prev) && /[?&]tk=/.test(u))) byBase.set(key, u);
  }
  return [...byBase.values()];
}

/** Browser-openable URLs only (tcp exposes are copy-only). */
export function isOpenableUrl(u) {
  return /^https?:\/\//i.test(String(u || ""));
}

/**
 * Result URLs for display, already carrying the original path/query/hash.
 * loginUrl is an auth entry page, not a base for the service, so it is shown
 * verbatim; every other result URL is a base and gets composed.
 */
export function composeResultUrls(result, original, basePath) {
  const r = result || {};
  const raw = [];
  for (const u of [r.url, r.localUrl, r.baseUrl, r.domainUrl, ...(Array.isArray(r.altUrls) ? r.altUrls : [])]) {
    if (typeof u === "string" && u) raw.push(composeExposedUrl(u, original, basePath));
  }
  if (typeof r.loginUrl === "string" && r.loginUrl) raw.push(r.loginUrl);
  const byBase = new Map();
  for (const u of raw) {
    const key = u.split("?")[0];
    const prev = byBase.get(key);
    if (!prev || (!/[?&]tk=/.test(prev) && /[?&]tk=/.test(u))) byBase.set(key, u);
  }
  return [...byBase.values()];
}
