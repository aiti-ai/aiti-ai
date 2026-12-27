/**
 * aiti-editor · server-side image fetch for the Word export (CORS fallback).
 *
 * The browser can only read remote images whose server allows CORS. When the
 * client's direct fetch fails it calls this route, which fetches the image from
 * the pi-web host instead. That makes this a small SSRF surface, so:
 *
 *   - only http(s), ports 80/443, no credentials in the URL;
 *   - the hostname is resolved once and every answer must be a public address
 *     (loopback / private / link-local / CGNAT / multicast / reserved are rejected);
 *   - the connect is pinned to the vetted address via the `lookup` option, closing
 *     the DNS-rebinding window between check and connect;
 *   - redirects (max 3) restart the whole validation;
 *   - response must be 200, image/* (or octet-stream, sniffed client-side),
 *     capped at 20 MB with a 15 s timeout.
 */
import { isIP } from "node:net";
import { lookup } from "node:dns/promises";
import { request as httpRequest, type IncomingMessage } from "node:http";
import { request as httpsRequest } from "node:https";

const MAX_BYTES = 20 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const MAX_REDIRECTS = 3;

/** Expand an IPv6 literal to eight 16-bit words (embedded IPv4 included); null when malformed. */
function ipv6Words(ip: string): number[] | null {
  let s = String(ip || "").toLowerCase().split("%")[0];
  const v4 = s.match(/(\d+\.\d+\.\d+\.\d+)$/);
  if (v4) {
    const p = v4[1].split(".").map(Number);
    if (p.length !== 4 || p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
    s = s.slice(0, -v4[1].length) + ((p[0] << 8) | p[1]).toString(16) + ":" + ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = s.split("::");
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(":") : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(":") : []) : [];
  const words = (arr: string[]) => arr.map((x) => parseInt(x, 16));
  if (halves.length === 1) {
    const all = words(head);
    return all.length === 8 && all.every((n) => Number.isInteger(n) && n >= 0 && n <= 0xffff) ? all : null;
  }
  const fill = 8 - head.length - tail.length;
  if (fill < 1) return null;
  return [...words(head), ...Array(fill).fill(0), ...words(tail)];
}

/** Loopback / private / link-local / CGNAT / multicast / reserved ranges (v4 + v6). */
export function isPrivateAddress(ip: string): boolean {
  const version = isIP(ip);
  if (version === 4) {
    const p = ip.split(".").map(Number);
    if (p.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return true;
    if (p[0] === 0 || p[0] === 10 || p[0] === 127) return true;
    if (p[0] === 169 && p[1] === 254) return true;
    if (p[0] === 172 && p[1] >= 16 && p[1] <= 31) return true;
    if (p[0] === 192 && p[1] === 168) return true;
    if (p[0] === 100 && p[1] >= 64 && p[1] <= 127) return true; // CGNAT
    if (p[0] === 192 && p[1] === 0 && (p[2] === 0 || p[2] === 2)) return true;
    if (p[0] === 198 && (p[1] === 18 || p[1] === 19 || p[1] === 51)) return true;
    if (p[0] === 203 && p[1] === 0 && p[2] === 113) return true;
    if (p[0] >= 224) return true; // multicast + reserved + broadcast
    return false;
  }
  if (version === 6) {
    const w = ipv6Words(ip);
    if (!w) return true; // malformed literal: refuse rather than guess
    const v4Of = (a: number, b: number) => [a >> 8, a & 255, b >> 8, b & 255].join(".");
    if (w.every((x) => x === 0)) return true; // ::
    if (w.slice(0, 7).every((x) => x === 0) && w[7] === 1) return true; // ::1
    if ((w[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
    if ((w[0] & 0xffc0) === 0xfe80) return true; // link-local fe80::/10
    if ((w[0] & 0xff00) === 0xff00) return true; // multicast
    // Embedded IPv4 in any of its forms: mapped (::ffff:), compatible (::),
    // NAT64 (64:ff9b::/96) and 6to4 (2002::/16).
    if (w.slice(0, 5).every((x) => x === 0) && (w[5] === 0xffff || w[5] === 0)) return isPrivateAddress(v4Of(w[6], w[7]));
    if (w[0] === 0x64 && w[1] === 0xff9b && w.slice(2, 6).every((x) => x === 0)) return isPrivateAddress(v4Of(w[6], w[7]));
    if (w[0] === 0x2002) return isPrivateAddress(v4Of(w[1], w[2]));
    return false;
  }
  return true; // not an IP literal: callers must resolve first
}

export type RemoteImage =
  | { ok: true; contentType: string; data: Uint8Array }
  | { ok: false; error: string; status: number };

interface RawResponse {
  status: number;
  headers: IncomingMessage["headers"];
  body: Buffer;
}

async function resolvePublic(hostname: string): Promise<{ address: string; family: number } | null> {
  if (isIP(hostname)) return isPrivateAddress(hostname) ? null : { address: hostname, family: isIP(hostname) };
  const all = await lookup(hostname, { all: true, verbatim: true });
  if (!all.length || all.some((a) => isPrivateAddress(a.address))) return null;
  return { address: all[0].address, family: all[0].family };
}

function getOnce(url: URL, address: string, family: number): Promise<RawResponse> {
  return new Promise((resolve, reject) => {
    const mod = url.protocol === "https:" ? httpsRequest : httpRequest;
    const opts = {
      method: "GET",
      headers: { "user-agent": "pi-web-editor-image-fetch/1.0", accept: "image/*,*/*;q=0.8" },
      // Pin the TCP target to the vetted DNS answer (re-binding cannot swap it afterwards).
      // Node's Happy Eyeballs path calls lookup with {all:true} and expects an array.
      lookup: ((_host: string, lookupOpts: { all?: boolean }, cb: (...a: unknown[]) => void) => {
        if (lookupOpts && lookupOpts.all) cb(null, [{ address, family }]);
        else cb(null, address, family);
      }) as never,
      servername: url.hostname,
      timeout: TIMEOUT_MS,
    } as never;
    const req = mod(url, opts, (res) => {
      const status = res.statusCode || 0;
      const isRedirect = status >= 300 && status < 400 && !!res.headers.location;
      if (isRedirect || status !== 200) {
        res.resume();
        resolve({ status, headers: res.headers, body: Buffer.alloc(0) });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > MAX_BYTES) {
          res.destroy(new Error("image exceeds " + MAX_BYTES + " bytes"));
          return;
        }
        chunks.push(c);
      });
      res.on("end", () => resolve({ status, headers: res.headers, body: Buffer.concat(chunks) }));
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("fetch timeout")));
    req.on("error", reject);
    req.end();
  });
}

/** Fetch an image from a public http(s) URL; every error is reported, never thrown. */
export async function fetchRemoteImage(rawUrl: string): Promise<RemoteImage> {
  let current: URL;
  try {
    current = new URL(String(rawUrl || ""));
  } catch {
    return { ok: false, error: "invalid URL", status: 400 };
  }
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (current.protocol !== "http:" && current.protocol !== "https:") return { ok: false, error: "only http(s) is allowed", status: 400 };
    if (current.username || current.password) return { ok: false, error: "credentials in URL are not allowed", status: 400 };
    if (current.port && current.port !== "80" && current.port !== "443") return { ok: false, error: "port is not allowed", status: 400 };
    let target: { address: string; family: number } | null;
    try {
      target = await resolvePublic(current.hostname);
    } catch {
      target = null;
    }
    if (!target) return { ok: false, error: "host is not allowed (private or unresolvable)", status: 403 };
    let res: RawResponse;
    try {
      res = await getOnce(current, target.address, target.family);
    } catch (e) {
      return { ok: false, error: "fetch failed: " + (e instanceof Error ? e.message : String(e)), status: 502 };
    }
    if (res.status >= 300 && res.status < 400 && res.headers.location) {
      try {
        current = new URL(String(res.headers.location), current);
      } catch {
        return { ok: false, error: "invalid redirect", status: 502 };
      }
      continue;
    }
    if (res.status !== 200) return { ok: false, error: "upstream HTTP " + res.status, status: 502 };
    const contentType = String(res.headers["content-type"] || "").split(";")[0].trim().toLowerCase();
    if (contentType && !contentType.startsWith("image/") && contentType !== "application/octet-stream") {
      return { ok: false, error: "not an image (" + contentType + ")", status: 415 };
    }
    return { ok: true, contentType: contentType || "application/octet-stream", data: new Uint8Array(res.body) };
  }
  return { ok: false, error: "too many redirects", status: 502 };
}
