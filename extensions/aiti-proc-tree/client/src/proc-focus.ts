/**
 * aiti-proc-tree · pid-filter transport (openPid service ↔ panel).
 *
 * The panel consumes the filter through two channels so the ordering never
 * matters (panel closed or already open):
 *   1. `service.lastPid` — the openPid service impl object carries the last
 *      requested pid; the registry holds that object as a page-wide singleton,
 *      so a freshly mounted panel reads it regardless of bundle instance.
 *   2. the `aiti-proc-tree:pid` window event — same-document poke for an
 *      already-mounted panel (same pattern as ext-shared FLOAT_INSTALLED_EVENT).
 *
 * Intra-extension transport only; not a cross-extension global.
 */
export const PID_FILTER_EVENT = "aiti-proc-tree:pid";

export type OpenPidService = {
  (pid: number): void;
  /** Last requested pid (read by the panel on mount). */
  lastPid?: number;
};

export function listenPidFilter(handler: (pid: number) => void): () => void {
  const listener = (event: Event) => {
    const pid = (event as CustomEvent<number>).detail;
    if (typeof pid === "number" && pid > 0) handler(pid);
  };
  window.addEventListener(PID_FILTER_EVENT, listener);
  return () => { window.removeEventListener(PID_FILTER_EVENT, listener); };
}
