/**
 * aiti-updater · launch progress store (client-local, cross-face pub/sub).
 *
 * The launch flow lives in entry.tsx (plain fetch, two-phase); the progress UI
 * lives in the service-tunnels LaunchCard (React). This module is the contract
 * between them: a tiny snapshot store with subscribe — no host services, no
 * globals, no polling (consumers re-render on set only; the elapsed counter is a
 * display timer inside the subscriber). The card reads it through the
 * aiti-updater.launch-state client service.
 */

export type LaunchPhase =
  | "idle"           // nothing in flight
  | "starting"       // POST phase "start" in flight (spawn + watcher, ~2-5s)
  | "waiting"        // spawned; POST phase "wait" in flight (server-side ready wait)
  | "ready"          // assistant answered: URLs below
  | "still-starting" // server gave up waiting; the assistant may still come up
  | "failed";        // hard failure (spawn refused / network / not configured)

export interface LaunchCandidate { url?: string; reachable?: boolean; source?: string }

export interface LaunchState {
  phase: LaunchPhase;
  /** click time — drives the elapsed display */
  startedAt: number;
  launchUrl: string;
  zh: boolean;
  /** two-phase session id (server-side launchSessions entry) */
  launchId?: string;
  /** aiti-cmd terminal session tailing the boot log ("view details" target) */
  cmdSessionId?: string;
  runner?: string;
  cmdError?: string;
  error?: string;
  hint?: string;
  port?: number;
  recommended?: string;
  urls?: LaunchCandidate[];
  allUnreachable?: boolean;
  /** assistant plan from the launch response (upgrade / restart-service / ...) */
  plan?: string;
}

type Listener = () => void;
const listeners = new Set<Listener>();
let state: LaunchState | null = null;

export function getLaunchState(): LaunchState | null {
  return state;
}

export function setLaunchState(patch: Partial<LaunchState> | null): void {
  state = patch === null
    ? null
    : { ...(state ?? { phase: "idle" as LaunchPhase, startedAt: Date.now(), launchUrl: "", zh: false }), ...patch };
  for (const fn of [...listeners]) {
    try { fn(); } catch { /* subscriber gone */ }
  }
}

export function subscribeLaunch(fn: Listener): () => void {
  listeners.add(fn);
  return () => { listeners.delete(fn); };
}
