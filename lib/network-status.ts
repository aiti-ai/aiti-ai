// Page-wide network status (device offline / server unreachable)
//
// Background: when the machine loses its network (Wi-Fi or cellular disconnect, no
// internet) AI requests fail with opaque "Failed to fetch" errors, while the only existing
// banner (BackendConnBanner) derives from the running/events SSE broker and therefore says
// "the backend may be restarting" — it cannot tell "your device is offline" apart from
// "the server is unreachable".
//
// This module is the page's single source of truth for that distinction. Signals are
// event-driven; there is deliberately no steady-state heartbeat:
//   - window "offline" → immediately "offline" (browsers are reliable about definite loss);
//     no probing until the "online" event, which recovers the state.
//   - window "online"  → probe; only a successful probe returns to "online" (mobile fires
//     "online" before connectivity actually works).
//   - same-origin fetch outcomes reported by conn-guard (which already wraps window.fetch)
//     → a failure triggers a probe at once, so a failed AI request surfaces the banner
//     without waiting for another user action.
//   - visibilitychange → visible while not "online" → probe immediately (mobile background
//     freezing delays timers).
//   - probe = GET /api/ping with a 4s timeout. Any response < 500 proves the server is
//     reachable (4xx = auth/route, still a network path); >= 500 or a rejected fetch means
//     unreachable.
//
// Anti-noise: "offline" follows the browser event directly; "unreachable" requires TWO
// consecutive failed probes (a single blip must not show a banner); one successful probe
// recovers immediately.
//
// Cross-bundle consumers (extension clients) receive the same transitions through the
// window CustomEvent "piwe-network-status" (same precedent as "piwe-backend-conn" and
// "piwe-conn-starve").
import { apiUrl } from "./base-path.ts";

export type NetworkStatus = "online" | "offline" | "unreachable";

export const PROBE_PATH = "/api/ping";
export const PROBE_TIMEOUT_MS = 4_000;
/** Consecutive failed probes before broadcasting "unreachable" (filters one-off blips). */
export const FAILURES_TO_BROADCAST = 2;
/** Recovery-probe backoff while unreachable; the last value repeats. */
export const PROBE_RETRY_DELAYS_MS = [3_000, 5_000, 8_000, 15_000] as const;
/** At most one failure-triggered probe per gap; bursts of failing requests coalesce into
 *  the retry loop instead of a probe storm. */
export const FAILURE_PROBE_GAP_MS = 1_500;

type Listener = (status: NetworkStatus) => void;

const listeners = new Set<Listener>();
let status: NetworkStatus = "online";
let failureCount = 0;
let retryIndex = 0;
let retryTimer: ReturnType<typeof setTimeout> | null = null;
let probeInFlight: Promise<NetworkStatus> | null = null;
let lastProbeFinishedAt = 0;
let installed = false;
let visibilityHandler: (() => void) | null = null;

export function getNetworkStatus(): NetworkStatus {
  return status;
}

/** Subscribe to status transitions (returns an unsubscribe function). */
export function onNetworkStatusChange(listener: Listener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

function setStatus(next: NetworkStatus): void {
  if (status === next) return;
  status = next;
  if (next === "online") {
    failureCount = 0;
    retryIndex = 0;
    cancelRetry();
  }
  listeners.forEach((f) => { try { f(next); } catch { /* subscriber errors must not propagate */ } });
  try {
    window.dispatchEvent(new CustomEvent("piwe-network-status", { detail: { status: next } }));
  } catch { /* non-browser */ }
}

function cancelRetry(): void {
  if (retryTimer) {
    clearTimeout(retryTimer);
    retryTimer = null;
  }
}

function pageVisible(): boolean {
  return typeof document === "undefined" || document.visibilityState !== "hidden";
}

function browserOffline(): boolean {
  return typeof navigator !== "undefined" && navigator.onLine === false;
}

function scheduleRetry(): void {
  if (retryTimer || !pageVisible()) return; // hidden: the visibilitychange probe covers it
  if (browserOffline()) return;             // wait for the "online" event instead
  const delay = PROBE_RETRY_DELAYS_MS[Math.min(retryIndex, PROBE_RETRY_DELAYS_MS.length - 1)];
  retryIndex += 1;
  retryTimer = setTimeout(() => {
    retryTimer = null;
    void probeNow();
  }, delay);
}

async function probeOnce(): Promise<boolean> {
  const signal = typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
    ? AbortSignal.timeout(PROBE_TIMEOUT_MS)
    : undefined;
  const res = await fetch(apiUrl(PROBE_PATH), {
    method: "GET",
    cache: "no-store",
    credentials: "same-origin",
    signal,
  });
  return res.status < 500;
}

/** Probe the server now (one in-flight probe at a time). Also used by tests and future manual retries. */
export function probeNow(): Promise<NetworkStatus> {
  if (typeof window === "undefined") return Promise.resolve(status);
  if (browserOffline()) {
    failureCount = 0;
    cancelRetry();
    setStatus("offline");
    return Promise.resolve(status);
  }
  if (probeInFlight) return probeInFlight;

  const run = (async () => {
    let ok = false;
    try {
      ok = await probeOnce();
    } catch {
      ok = false;
    }
    lastProbeFinishedAt = Date.now();
    if (ok) {
      setStatus("online");
    } else {
      failureCount += 1;
      if (failureCount >= FAILURES_TO_BROADCAST) setStatus("unreachable");
      scheduleRetry();
    }
    return status;
  })();
  probeInFlight = run.finally(() => { probeInFlight = null; });
  return probeInFlight;
}

function isProbeUrl(url: string): boolean {
  return url.endsWith(PROBE_PATH) || url.includes(`${PROBE_PATH}?`);
}

/** conn-guard reports a same-origin fetch that rejected at the network layer (not `AbortError`). */
export function noteSameOriginFetchFailure(url: string): void {
  if (typeof window === "undefined" || status === "offline" || isProbeUrl(url)) return;
  if (Date.now() - lastProbeFinishedAt < FAILURE_PROBE_GAP_MS) return;
  void probeNow();
}

/** conn-guard reports a same-origin fetch that settled. Only re-confirms a non-online state. */
export function noteSameOriginFetchSuccess(url: string): void {
  if (typeof window === "undefined" || status === "online" || isProbeUrl(url)) return;
  void probeNow();
}

function handleBrowserOffline(): void {
  failureCount = 0;
  cancelRetry();
  setStatus("offline");
}

function handleBrowserOnline(): void {
  if (status !== "online") void probeNow();
}

/** Idempotently install the browser listeners (client only). */
export function installNetworkStatusMonitor(): void {
  if (installed || typeof window === "undefined") return;
  installed = true;
  window.addEventListener("offline", handleBrowserOffline);
  window.addEventListener("online", handleBrowserOnline);
  if (typeof document !== "undefined") {
    visibilityHandler = () => {
      if (typeof document === "undefined" || document.visibilityState !== "visible") return;
      if (status !== "online") void probeNow();
    };
    document.addEventListener("visibilitychange", visibilityHandler);
  }
  // A page that loads while already offline starts in the right state (no probe needed).
  if (browserOffline()) handleBrowserOffline();
}

/** Test-only: detach listeners and clear the retry timer so module-level state stops affecting the environment. */
export function resetNetworkStatusForTests(): void {
  if (typeof window !== "undefined") {
    window.removeEventListener("offline", handleBrowserOffline);
    window.removeEventListener("online", handleBrowserOnline);
    if (typeof document !== "undefined" && visibilityHandler) {
      document.removeEventListener("visibilitychange", visibilityHandler);
    }
  }
  visibilityHandler = null;
  installed = false;
  cancelRetry();
  probeInFlight = null;
  failureCount = 0;
  retryIndex = 0;
  lastProbeFinishedAt = 0;
  status = "online";
  listeners.clear();
}
