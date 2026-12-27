/**
 * Shared: "@ to new session" prefill + navigation (always uses the current CWD).
 *
 * User decision (2026-12-27): an "@ to new session" action never resolves or switches the
 * directory on its own — the new session starts in the current CWD (the active session's
 * workspace or the workspace staged on the fresh-session page). The user can change the
 * workspace on the new-session page when they want another folder.
 * Only when no current CWD is known does it fall back to the target directory so the action
 * still has a folder to open in.
 *
 * Pure functions (no DOM/fs dependencies): server side (jiti) and client side (vite bundle,
 * via a relative import) can import the same source on both ends.
 *
 * Capability funnel: the session-manager client registers the `session-manager.mention`
 * service (buildAtText + openNewSession); consumers call the service first
 * (`openNewSessionWithExtSvc`), falling back to this file's same-source implementation
 * when the service is absent (identical behavior).
 */

/** Trailing-slash trim without `/\/+$/` — the regex's end-anchor rescan is quadratic on "///…/x". */
function trimTrailingSlashes(path: string): string {
  let end = path.length;
  while (end > 0 && path.charAt(end - 1) === "/") end--;
  return path.slice(0, end);
}

/** Path normalization: Windows backslashes → slashes, trailing slashes removed. */
function normDir(p: string): string {
  return trimTrailingSlashes(String(p || "").replace(/\\/g, "/"));
}

/**
 * @-mention text: same format as the host's `pi-web/lib/file-fuzzy.ts` `buildAtMentionText` (quotes around spaces, trailing slash for directories).
 * Pass the path as it should finally display (the caller decides relative/absolute); this function only handles the `@` and quoting.
 */
export function buildAtText(path: string, isDir?: boolean): string {
  const p = isDir ? trimTrailingSlashes(path.replace(/\\/g, "/")) + "/" : path;
  return p.includes(" ") ? `@"${p}" ` : `@${p} `;
}

/**
 * Full @-to-new-session action (client only): writes the pending composer prefill → dispatches
 * `pi-web:new-session` with the current CWD. Pairs with the host ChatInput consumer (15s validity).
 * No directory resolution requests are made; targetDir/targetPath are only a fallback when the
 * caller has no current CWD.
 * @param windowRef test injection (node has no window; defaults to global window)
 */
export async function openNewSession(opts: {
  text: string;
  targetDir: string;
  targetPath?: string | null;
  currentCwd?: string | null;
  apiUrl?: (path: string) => string;
  fetchFn?: typeof fetch;
  dispatch?: (evt: Event) => void; // test injection (defaults to window.dispatchEvent)
  windowRef?: { __piWebPendingComposer?: unknown } | null;
}): Promise<void> {
  const win = opts.windowRef !== undefined ? opts.windowRef : ((typeof window !== "undefined" ? window : null) as { __piWebPendingComposer?: unknown } | null);
  if (win) win.__piWebPendingComposer = { text: opts.text, at: Date.now() };
  const finalCwd = normDir(opts.currentCwd || "")
    || normDir(opts.targetDir || "")
    || normDir(opts.targetPath || "");
  const dispatch = opts.dispatch ?? ((evt: Event) => (typeof window !== "undefined" ? window : null)?.dispatchEvent?.(evt));
  dispatch(new CustomEvent("pi-web:new-session", { detail: { cwd: finalCwd } }));
}

/** Ask the host for its current CWD (`pi-web.newSession` service) when a caller has none. */
function hostCurrentCwd(extSvc: unknown): string {
  try {
    const lookup = extSvc as ((key: string) => unknown) | undefined;
    if (typeof lookup !== "function") return "";
    const svc = lookup("pi-web.newSession") as { getCwd?: () => string | null } | undefined;
    const v = svc?.getCwd?.();
    return typeof v === "string" ? v : "";
  } catch { /* service absent / old host */ return ""; }
}

/**
 * Unified consumer entry: prefers session-manager's `session-manager.mention` client service (capability funnel);
 * when the service is absent (session-manager disabled/not ready) → falls back to this file's same-source implementation (identical behavior).
 * @param extSvc the consumer host-shim's extSvc (wrapping `getExtService`; falls back directly when not provided)
 */
export async function openNewSessionWithExtSvc(opts: {
  text: string;
  targetDir: string;
  targetPath?: string | null;
  currentCwd?: string | null;
  apiUrl: (path: string) => string;
  extSvc?: <T>(key: string) => T | undefined;
  fetchFn?: typeof fetch;
  dispatch?: (evt: Event) => void;
  windowRef?: { __piWebPendingComposer?: unknown } | null;
}): Promise<void> {
  // Always prefer the current CWD; ask the host service when the caller's prop is empty,
  // and only let openNewSession() fall back to targetDir when even that is unavailable.
  const givenCwd = typeof opts.currentCwd === "string" && normDir(opts.currentCwd) ? opts.currentCwd : "";
  const currentCwd = givenCwd || hostCurrentCwd(opts.extSvc);
  const svc = opts.extSvc?.("session-manager.mention") as
    | { openNewSession: (t: string, o: { targetDir: string; targetPath?: string | null; currentCwd?: string | null }) => Promise<void> }
    | undefined;
  if (svc?.openNewSession) {
    await svc.openNewSession(opts.text, { targetDir: opts.targetDir, targetPath: opts.targetPath, currentCwd });
    return;
  }
  await openNewSession({
    text: opts.text, targetDir: opts.targetDir, targetPath: opts.targetPath, currentCwd, apiUrl: opts.apiUrl,
    fetchFn: opts.fetchFn, dispatch: opts.dispatch, windowRef: opts.windowRef,
  });
}
