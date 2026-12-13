// Server-side "can this machine reach the internet" monitor.
//
// The browser-side states in lib/network-status.ts all describe the browser ->
// pi-web leg. They cannot see the case that matters for a LAN/remote deploy:
// the browser reaches pi-web fine while the server itself has lost its uplink,
// so every provider request fails with a network error and nothing says why.
// This module judges the server -> internet leg instead, from the server's own
// point of view, and broadcasts the result to open pages over the existing
// page-wide SSE (/api/agent/running/events, lib/agent-page-events.ts).
//
// Design notes for this module:
//   - Probe targets are 204-style connectivity endpoints (the same pattern the
//     OSes use: gstatic / miui / msftconnecttest / captive.apple.com). Any HTTP
//     response, 4xx included, proves the request crossed the network; only a
//     transport failure (DNS, connect, TLS, timeout) counts as a failure.
//   - Healthy cadence is one round per minute; after a failed round the retry
//     backoff is 3s -> 5s -> 8s -> 15s, so a real outage is confirmed by the
//     second round within seconds instead of a full minute.
//   - Two consecutive failed rounds are required before broadcasting "down"
//     (a single round can lose a race with a flaky link), and one successful
//     round recovers immediately.
//   - The probe rides the global fetch, i.e. the dispatcher installed by
//     lib/http-dispatcher.ts, so a configured httpProxy applies: "the proxy is
//     down" and "there is no internet" are the same failure from a provider's
//     point of view.
//   - Failure-driven trigger: when a provider run fails with a network-layer
//     error (looksLikeProviderNetworkError), probe once immediately and let the
//     probe arbitrate — internet up means the provider itself is unreachable
//     (not our signal to report), internet down means the server lost its link.
//
// The monitor is a process singleton parked on a globalThis slot (Next dev HMR
// reloads modules; a module-level variable would leak a second timer).

import { join } from "node:path";
import { publishPageEventToBus } from "./agent-page-events.ts";
import { readRegularFileText } from "./regular-file.ts";
import { defaultAgentDir } from "./pi-agent-dir.ts";

export type ServerInternetState = "online" | "down";

/** 204-style connectivity checks: international + mainland-China reachable. */
export const DEFAULT_PROBE_URLS = [
  "https://connectivitycheck.gstatic.com/generate_204",
  "https://connect.rom.miui.com/generate_204",
] as const;

export const PROBE_URL_ENV = "PIWEB_NETWORK_PROBE_URL";
export const PROBE_TIMEOUT_MS = 4_000;
export const FAILURES_TO_BROADCAST = 2;
export const HEALTHY_PROBE_INTERVAL_MS = 60_000;
export const PROBE_RETRY_DELAYS_MS = [3_000, 5_000, 8_000, 15_000] as const;

/** Accept only absolute http(s) URLs; anything else falls back to the defaults. */
export function parseProbeUrl(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  try {
    const url = new URL(trimmed);
    return url.protocol === "http:" || url.protocol === "https:" ? trimmed : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Provider failures arrive as the assistant message's errorMessage, which
 * pi-ai builds from the deepest `cause` ("fetch failed: getaddrinfo ENOTFOUND
 * api.anthropic.com", "Connection error.: connect ECONNREFUSED …"). Match the
 * transport signatures; the probe then decides whether the machine is offline
 * or just that provider.
 */
const PROVIDER_NETWORK_ERROR_PATTERN =
  /fetch failed|network error|connection error|getaddrinfo|econnrefused|econnreset|enotfound|eai_again|etimedout|ehostunreach|enetunreach|und_err_|socket hang up|certificate|tls handshake|self-signed/i;

export function looksLikeProviderNetworkError(message: string | undefined): boolean {
  return typeof message === "string" && PROVIDER_NETWORK_ERROR_PATTERN.test(message);
}

type StateListener = (state: ServerInternetState) => void;

interface Monitor {
  status: ServerInternetState;
  failures: number;
  timer: ReturnType<typeof setTimeout> | null;
  inFlight: Promise<ServerInternetState> | null;
  listeners: Set<StateListener>;
  started: boolean;
}

const monitorGlobal = globalThis as typeof globalThis & {
  __piWebServerInternet?: Monitor;
};

function monitor(): Monitor {
  if (!monitorGlobal.__piWebServerInternet) {
    monitorGlobal.__piWebServerInternet = {
      status: "online",
      failures: 0,
      timer: null,
      inFlight: null,
      listeners: new Set(),
      started: false,
    };
  }
  return monitorGlobal.__piWebServerInternet;
}

/** The saved Settings › General override; a malformed/missing file means "use defaults". */
export function readConfiguredProbeUrl(agentDir: string = defaultAgentDir()): string | undefined {
  try {
    const text = readRegularFileText(join(agentDir, "settings.json"));
    if (!text) return undefined;
    const settings: unknown = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    if (!settings || typeof settings !== "object") return undefined;
    return parseProbeUrl((settings as Record<string, unknown>).networkProbeUrl);
  } catch {
    return undefined;
  }
}

/** Effective probe list: env override > settings override > built-in defaults. */
export function resolveProbeUrls(): string[] {
  const envUrl = parseProbeUrl(process.env[PROBE_URL_ENV]);
  if (envUrl) return [envUrl];
  const savedUrl = readConfiguredProbeUrl();
  if (savedUrl) return [savedUrl];
  return [...DEFAULT_PROBE_URLS];
}

async function probeTarget(url: string): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "GET",
      cache: "no-store",
      redirect: "follow",
      signal: controller.signal,
    });
    // Any HTTP status means a round trip happened. Release the body (204
    // endpoints have none) so the connection closes instead of piling up.
    try {
      await response.body?.cancel();
    } catch {
      // a consumed/cancelled body is fine
    }
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function probeRound(): Promise<boolean> {
  const results = await Promise.all(resolveProbeUrls().map(probeTarget));
  return results.some(Boolean);
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
  (timer as unknown as { unref?: () => void }).unref?.();
}

function scheduleNext(delayMs: number): void {
  const current = monitor();
  if (current.timer) clearTimeout(current.timer);
  current.timer = setTimeout(() => {
    current.timer = null;
    void probeServerInternetNow();
  }, delayMs);
  unrefTimer(current.timer);
}

function setStatus(state: ServerInternetState): void {
  const current = monitor();
  if (current.status === state) return;
  current.status = state;
  current.listeners.forEach((listener) => {
    try {
      listener(state);
    } catch {
      // subscriber exceptions must not break the broadcaster
    }
  });
}

async function runRound(): Promise<ServerInternetState> {
  const current = monitor();
  if (current.timer) {
    clearTimeout(current.timer);
    current.timer = null;
  }
  const reachable = await probeRound();
  if (reachable) {
    current.failures = 0;
    setStatus("online");
    scheduleNext(HEALTHY_PROBE_INTERVAL_MS);
  } else {
    current.failures += 1;
    if (current.failures >= FAILURES_TO_BROADCAST) setStatus("down");
    const index = Math.min(current.failures - 1, PROBE_RETRY_DELAYS_MS.length - 1);
    scheduleNext(PROBE_RETRY_DELAYS_MS[index]);
  }
  return current.status;
}

/** Probe now (coalesced: a call during an in-flight round returns that round's result). */
export function probeServerInternetNow(): Promise<ServerInternetState> {
  const current = monitor();
  if (!current.inFlight) {
    current.inFlight = runRound().finally(() => {
      current.inFlight = null;
    });
  }
  return current.inFlight;
}

/** Start the heartbeat once (first page/SSE connection, or the first provider failure). */
export function startServerInternetMonitor(): void {
  const current = monitor();
  if (current.started) return;
  current.started = true;
  void probeServerInternetNow();
}

export function getServerInternetState(): ServerInternetState {
  return monitor().status;
}

const WIRED_SLOT = "__piWebServerInternetBroadcastWired";

/**
 * Process-wide wiring: one publisher feeds the direct SSE sinks and the event
 * bus. Called from the instrumentation startup (after the bus takeover, so
 * pages connected through the bus see the frames) and from
 * /api/agent/running as a fallback — same two entry points as
 * lib/running-broadcast.ts. The globalThis flag keeps it idempotent across
 * module-graph realms.
 */
export function ensureServerInternetBroadcast(): void {
  const g = globalThis as Record<string, unknown>;
  if (g[WIRED_SLOT]) {
    startServerInternetMonitor();
    return;
  }
  g[WIRED_SLOT] = true;
  onServerInternetChange((state) => publishPageEventToBus("server-internet", { state }));
  startServerInternetMonitor();
}

export function onServerInternetChange(listener: StateListener): () => void {
  const current = monitor();
  current.listeners.add(listener);
  return () => current.listeners.delete(listener);
}

/**
 * A provider run failed; if the message carries transport-error signatures,
 * confirm against the outside world before anyone claims the server is
 * offline. A reachable probe leaves the state alone (provider-side problem).
 */
export function noteProviderNetworkFailure(errorMessage: string | undefined): void {
  if (!looksLikeProviderNetworkError(errorMessage)) return;
  startServerInternetMonitor();
  void probeServerInternetNow();
}

/** Test-only: drop timers/state so each test starts clean (module cache is shared). */
export function resetServerInternetForTests(): void {
  const current = monitorGlobal.__piWebServerInternet;
  if (!current) return;
  if (current.timer) clearTimeout(current.timer);
  current.timer = null;
  current.inFlight = null;
  current.failures = 0;
  current.status = "online";
  current.started = false;
  current.listeners.clear();
}
