// Target profile resolution for pi-web-desktop.
//
// Three ways to name the pi-web instance the desktop window should load:
//   --url <u>            any http(s) URL (loopback or remote)
//   --profile dev        local dev instance  (default http://127.0.0.1:30142/dev/)
//   --profile prod       local prod instance (default http://127.0.0.1:20341/)
//   --profile auto       probe dev then prod, first reachable wins (default)
//
// The dev instance serves under a basePath (/dev), the prod instance does not —
// both defaults are baked in here so the caller never has to think about it.

import http from "node:http";
import https from "node:https";
import net from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

export const DEFAULT_DEV_URL = "http://127.0.0.1:30142/dev/";
export const DEFAULT_PROD_URL = "http://127.0.0.1:20341/";

/** Hosts the widget shell treats as loopback (core capabilities granted). */
export function isLoopbackUrl(url) {
  try {
    const host = new URL(url).hostname;
    return host === "127.0.0.1" || host === "localhost" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

/** Resolve CLI options into the concrete target the widget should load.
 * Returns { url, profile, allowRemote }. Throws on unknown/contradictory input. */
export function resolveTarget(options = {}) {
  const profile = options.profile ?? "auto";
  if (options.url && profile !== "auto") {
    throw new Error("--url and --profile are mutually exclusive");
  }
  if (options.url) {
    const allowRemote = !isLoopbackUrl(options.url);
    return { url: options.url, profile: "url", allowRemote };
  }
  if (profile === "dev") {
    const url = options.devUrl ?? DEFAULT_DEV_URL;
    return { url, profile: "dev", allowRemote: !isLoopbackUrl(url) };
  }
  if (profile === "prod") {
    const url = options.prodUrl ?? DEFAULT_PROD_URL;
    return { url, profile: "prod", allowRemote: !isLoopbackUrl(url) };
  }
  if (profile === "auto") return { profile: "auto", allowRemote: false };
  throw new Error(`unknown --profile ${profile} (expected dev, prod or auto)`);
}

/** TCP-level reachability: a listening port means the instance is up, even while
 * a cold next-dev compile is still building the first page (that request hangs
 * but the port accepts connections — the webview will simply wait it out). */
export function probePort(url, timeoutMs = 1500) {
  return new Promise((resolve) => {
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(ok);
    };
    let host;
    let port;
    try {
      const parsed = new URL(url);
      host = parsed.hostname;
      port = Number(parsed.port) || (parsed.protocol === "https:" ? 443 : 80);
    } catch {
      resolve(false);
      return;
    }
    const socket = net.createConnection({ host, port });
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => done(true));
    socket.once("timeout", () => done(false));
    socket.once("error", () => done(false));
  });
}

/** One HTTP GET with `agent: false` so no keep-alive socket outlives the probe. */
function requestOnce(target, timeoutMs) {
  return new Promise((resolve) => {
    const mod = target.protocol === "https:" ? https : http;
    const req = mod.request(target, { method: "GET", agent: false, headers: { accept: "application/json" }, timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => {
        body += chunk;
        if (body.length > 4096) req.destroy();
      });
      res.on("end", () => resolve({ status: res.statusCode, body }));
      res.on("error", () => resolve({ status: res.statusCode, body }));
    });
    const timedOut = Object.assign(new Error("probe timeout"), { name: "TimeoutError" });
    req.on("timeout", () => req.destroy(timedOut));
    req.on("error", (error) => resolve({ error }));
    req.end();
  });
}

/** Identity of whatever answers on `url`:
 *   "pi-web"  — answers the dependency-free `api/ping` probe with `{ ok: true }`
 *   "foreign" — a listener that answers something else (another service on the port)
 *   "unknown" — TCP connects but HTTP gives no verdict: a cold next-dev compile,
 *               a busy event loop, TLS trouble or password auth
 *   "down"    — nothing accepts on the port
 * Attach decisions use it so the shell never hands its loopback capabilities to
 * an unrelated process that squats on a port. The startup wait stays TCP-level
 * because a cold dev server accepts connections long before its first response. */
export async function probePiWeb(url, { timeoutMs = 1500, tcp = probePort, request = requestOnce } = {}) {
  if (!(await tcp(url))) return "down";
  let ping;
  try {
    ping = new URL("api/ping", new URL(url));
  } catch {
    return "unknown";
  }
  const result = await request(ping, timeoutMs);
  if (result.error) return "unknown";
  if (!result.status || result.status >= 500) return "unknown";
  // A redirect or an auth challenge is how a pi-web behind a proxy answers;
  // it is no verdict either way.
  if (result.status >= 300 && result.status !== 404) return "unknown";
  if (result.status === 404) return "foreign";
  try {
    const body = JSON.parse(result.body);
    return body && body.ok === true ? "pi-web" : "foreign";
  } catch {
    return "foreign";
  }
}

/** Wait until the target answers, probing serially with an injected sleep so tests
 * can run timelessly. `probe` defaults to TCP reachability (a listening port means
 * the instance is up, even while a cold next-dev compile is still building the
 * first page); attach waits pass an identity-aware probe instead so a foreign
 * listener never counts. This is the startup readiness wait approved as the polling
 * exception in the plan (bounded by --wait, 0 disables). */
export async function waitUntilReachable(
  candidates,
  { waitMs, intervalMs = 400, sleep: sleepFn = sleep, log, probe = probePort } = {},
) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    for (const candidate of candidates) {
      if (await probe(candidate.url)) return candidate;
    }
    if (Date.now() >= deadline) {
      const names = candidates.map((c) => c.profile).join(", ");
      throw new Error(
        `no reachable instance (${names}); start pi-web first or raise --wait (0 = probe once)`,
      );
    }
    if (log) log(`waiting for ${names(candidates)}…`);
    await sleepFn(intervalMs);
  }
}

function names(candidates) {
  return candidates.map((c) => `${c.profile}=${c.url}`).join(" ");
}
