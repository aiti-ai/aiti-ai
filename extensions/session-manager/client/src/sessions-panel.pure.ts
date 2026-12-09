/**
 * All Sessions visibility rule (pure copy of the sessions-panel filter, unit-testable).
 *
 * pi sessions archived through the 📦 pipeline are hidden by default (the archived chip
 * opts in); favourites stay visible. External sessions removed from the sidebar are only
 * view-layer removals — All Sessions and its search must keep listing them (2026-12-09).
 */
export function keepInAllSessions(
  sess: { archived?: boolean; agent?: string | null },
  opts: { archivedOnly: boolean; favourite?: boolean },
): boolean {
  if (opts.archivedOnly) return !!sess.archived;
  if (!sess.archived) return true;
  if ((sess.agent ?? "pi") !== "pi") return true;
  return !!opts.favourite;
}
