/**
 * Link confirmation helpers (pure, DOM-free).
 *
 * The popover only renders; every decision that can be unit-tested lives here:
 *   - local host classification (loopback / private / link-local / mDNS name)
 *   - credential masking for display
 *   - generic URL metadata handed to `msg-url-action` topic providers
 *   - matching / ordering of those providers
 *
 * Expose is NOT implemented here: the local-service extension plugs into the
 * URL panel through the `msg-url-action` topic contract (see index.js header).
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
 * `port` falls back to the scheme default so every caller has one.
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

/** Plain link metadata passed as `info` to `msg-url-action` topic providers. */
export function describeUrl(raw) {
  const a = analyzeUrl(raw);
  if (!a) return null;
  const u = a.url;
  return {
    href: a.href,
    host: a.host,
    port: a.port,
    protocol: u.protocol.replace(/:$/, ""),
    pathname: u.pathname,
    search: u.search,
    hash: u.hash,
    local: a.local,
    kind: a.kind,
  };
}

/**
 * Filter + order `msg-url-action` topic items for one link.
 * Malformed items are skipped; a throwing `match` counts as no match; order is ascending
 * (default 50) and ties keep registration order.
 */
export function matchingUrlActions(items, url, info) {
  const out = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || typeof item.id !== "string" || typeof item.onClick !== "function") continue;
    let matched = false;
    try { matched = typeof item.match === "function" ? !!item.match(url, info) : true; } catch { matched = false; }
    if (matched) out.push(item);
  }
  return out
    .map((item, index) => ({ item, index, order: Number.isFinite(Number(item.order)) ? Number(item.order) : 50 }))
    .sort((a, b) => (a.order - b.order) || (a.index - b.index))
    .map((x) => x.item);
}

/** Browser-openable URLs only (other schemes are copy-only). */
export function isOpenableUrl(u) {
  return /^https?:\/\//i.test(String(u || ""));
}
