/**
 * Whether the composer's Fork button applies to a session.
 *
 * Fork runs on the host, on the session FILE (`POST /api/sessions/[id]/fork`,
 * lib/session-fork.ts): a branch copy to a new file that never starts, attaches
 * or wakes a runtime of the source. It therefore depends on the session being a
 * pi file, not on what the backend can execute — the previous rule read a
 * non-empty `capabilities` object as "external backend" and hid the button on
 * every pi subprocess (spawn) session, whose handle declares capabilities
 * (forkFileBranch), while an idle spawn session (no live handle, no
 * capabilities) was the only one that kept it.
 *
 * Hosting does not matter: in-process pi, spawn/subprocess-detached pi and the
 * TUI bridge all read and write the same pi session file, and the copy only
 * reads the entries already on disk. External agents (ACP/CLI backends) keep
 * their own session stores, so the file-level fork is not theirs — unless the
 * live backend declares `forkSession` (its own whole-session copy; see
 * `backendFork`), in which case the route drives the backend and creates the
 * child's host-side row.
 */

export interface ComposerForkSubject {
  /** The new-session composer: nothing has been written yet, there is no branch to copy. */
  isNew: boolean;
  /** Working folder gone: the missing-folder banner's own Fork (fork into another cwd) is the path. */
  missingCwd: boolean;
  /** Family relation of the session (`SessionInfo.relation`), if any. */
  relationKind?: "fork" | "subagent" | "side";
  /** `SessionInfo.agent`: undefined = host-native pi, "pi" = spawn, "tui-bridge" = attach. */
  agent?: string;
  /** `SessionInfo.id`; composite external ids ("qodercn:<sid>") have no pi file to copy. */
  sessionId?: string;
  /**
   * The session's live backend declares `forkSession` (an external backend's
   * whole-session copy). When true, the route forks on that backend instead of
   * copying a pi file; the agent label and composite-id checks below do not apply.
   */
  backendFork?: boolean;
}

/**
 * pi-family agent labels whose session lives in a pi session file.
 *
 * `SessionInfo.agent` is a display tag with more than one spelling for the same
 * hosting: the session list and the detail route label a wrapper-backed pi spawn
 * session `"pi"` (handleAgentLabel) or `"spawn"` (the provider segment of the
 * handle source, `<extId>/spawn`), and an attached TUI session `"tui-bridge"`.
 * All of them point at a pi file, so all of them may use the file-level fork.
 */
const PI_FILE_AGENTS = new Set(["pi", "spawn", "tui-bridge"]);

/** `<provider>:<sid>` — an external backend's composite id (resolveSessionPath() has no file). */
const COMPOSITE_ID = /^[a-z][\w-]*:/;

export function canForkSessionInComposer(subject: ComposerForkSubject): boolean {
  const { isNew, missingCwd, relationKind, agent, sessionId, backendFork } = subject;
  if (isNew || missingCwd) return false;
  // A subagent run is a nested worker, a side chat is the parent's scratchpad:
  // lib/session-fork.ts refuses both (ADR 0007 — promote is a side chat's path).
  if (relationKind === "subagent" || relationKind === "side") return false;
  if (!sessionId) return false;
  // A backend-declared fork copies its own store, so the pi-file shape checks
  // (composite id, agent label) do not describe it.
  if (backendFork === true) return true;
  if (COMPOSITE_ID.test(sessionId)) return false;
  // Absent = the host's own pi sessions (the sidebar only tags non-local rows).
  if (agent !== undefined && !PI_FILE_AGENTS.has(agent)) return false;
  return true;
}

/** The bits of a session the first-input naming decision reads (SessionInfo). */
export interface ForkInputNameSubject {
  /** Set on a fork, and on a subagent or side chat's parent link. */
  parentSessionId?: string;
  relationKind?: "fork" | "subagent" | "side";
}

/**
 * Whether the message about to be sent may name its fork (POST auto-name
 * `latest-input`): the session is a fork, and the text is something a title can
 * describe (not empty, not a `/` command or `!` shell line). Whether the name is
 * still a placeholder is the server's call (forkPlaceholder(): a fork's name,
 * inherited or suffixed, vs the user's own rename), so a renamed fork just gets
 * one no-op request. The caller remembers the attempt per session per page.
 */
export function shouldNameForkFromInput(subject: ForkInputNameSubject | null | undefined, text: string): boolean {
  if (!subject?.parentSessionId) return false;
  if (subject.relationKind === "subagent" || subject.relationKind === "side") return false;
  const trimmed = text.trim();
  return !!trimmed && !trimmed.startsWith("/") && !trimmed.startsWith("!");
}
