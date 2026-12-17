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
    const s = ip.toLowerCase().split("%")[0];
    if (s === "::" || s === "::1") return true;
    if (s.startsWith("fe80") || s.startsWith("fc") || s.startsWith("fd")) return true;
    if (s.startsWith("ff")) return true; // multicast
    if (s.startsWith("2002:")) {
      // 6to4 embeds an IPv4 address in the next 32 bits.
      const hex = s.split(":")[1] + s.split(":")[2];
      const v4 = [0, 2, 4, 6].map((i) => parseInt(hex.slice(i, i + 2), 16)).join(".");
      return isPrivateAddress(v4);
    }
    const mapped = s.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped) return isPrivateAddress(mapped[1]);
    const mappedHex = s.match(/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPrivateAddress([hi >> 8, hi & 255, lo >> 8, lo & 255].join("."));
    }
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
