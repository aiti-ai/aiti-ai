/**
 * Builds the extension-command text the composer sends for a human-launched
 * subagent. Pure and JSON-encoded: task text (newlines, quotes, backslashes,
 * CJK) can never be parsed as command flags.
 */
export function buildLaunchCommand({ agent, task, context }) {
  return `/subagent-launch ${JSON.stringify({ agent, task, context })}`;
}

/** The launch command runs inside pi-subagents, so only pi-backed sessions may offer it. */
export function canLaunchSubagent(session) {
  const agent = session?.agent;
  return agent === undefined || agent === null || agent === "pi";
}
