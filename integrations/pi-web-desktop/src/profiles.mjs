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

/** Wait until the target answers, probing serially with an injected sleep so tests
 * can run timelessly. This is the startup readiness wait approved as the polling
 * exception in the plan (bounded by --wait, 0 disables). */
export async function waitUntilReachable(
  candidates,
  { waitMs, intervalMs = 400, sleep: sleepFn = sleep, log } = {},
) {
  const deadline = Date.now() + waitMs;
  for (;;) {
    for (const candidate of candidates) {
      if (await probePort(candidate.url)) return candidate;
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
