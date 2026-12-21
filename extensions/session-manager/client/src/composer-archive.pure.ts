/**
 * Composer archive button — pure decision helpers (no DOM, no host access; unit tested).
 *
 * The button lives in the `composerTools` slot (desktop control row + mobile "+" panel) and
 * mirrors the session-manager sidebar archive semantics:
 *   - pending entry            -> click cancels it
 *   - external-source session  -> open the sidebar archive menu (no pending: the run happens
 *                                 outside this process, so there is no terminal event to watch)
 *   - pi session running       -> arm a pending archive (archive once it finishes normally)
 *   - pi session idle          -> archive now (same guard/pipeline as the sidebar)
 */

export type ComposerArchiveKind = "pi" | "ext";

export interface ComposerArchiveInput {
  /** The session currently has a pending-archive entry. */
  pending: boolean;
  /** The session is running (composer streaming state or the sidebar running set). */
  running: boolean;
  /** Session source: native pi (bare uuid) or an external agent row ("agent:sid"). */
  kind: ComposerArchiveKind;
}

export type ComposerArchiveAction = "cancel" | "arm" | "archive" | "menu";

/** Click semantics; `pending` wins over everything (a second click always cancels). */
export function composerArchiveAction(input: ComposerArchiveInput): ComposerArchiveAction {
  if (input.pending) return "cancel";
  if (input.kind === "ext") return "menu";
  if (input.running) return "arm";
  return "archive";
}

/** Visual face of the button (icon + accent) for the current state. */
export type ComposerArchiveFace = "idle" | "pending";

export function composerArchiveFace(input: Pick<ComposerArchiveInput, "pending">): ComposerArchiveFace {
  return input.pending ? "pending" : "idle";
}

/**
 * Whether two session-id spellings name the same session. Host rows may carry a "pi:"
 * prefix (or none) for the same uuid; the stale-binding check must not depend on which
 * spelling each side happened to use.
 */
export function sameBareSessionId(a: string | null | undefined, b: string | null | undefined): boolean {
  const bare = (v: string | null | undefined): string => (typeof v === "string" && v.startsWith("pi:") ? v.slice(3) : typeof v === "string" ? v : "");
  return bare(a) === bare(b);
}

/**
 * Running check tolerant of the id spellings in play: host running ids may be bare uuids,
 * "pi:<uuid>" (host row ids) or composite external ids ("agent:sid"). A fork/subagent child
 * must be recognized as running under every spelling before it is put on an archive batch.
 */
export function isRunningId(running: ReadonlySet<string> | null | undefined, id: string | null | undefined): boolean {
  if (!id || !running || typeof running.has !== "function") return false;
  const raw = String(id);
  const bare = raw.startsWith("pi:") ? raw.slice(3) : raw;
  return running.has(raw) || running.has(bare) || running.has(`pi:${bare}`);
}
