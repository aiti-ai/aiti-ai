/**
 * Builds the extension-command text the composer sends for a human-launched
 * subagent. Pure and JSON-encoded: task text (newlines, quotes, backslashes,
 * CJK) can never be parsed as command flags.
 */
export function buildLaunchCommand({ agent, task, context }) {
  return `/subagent-launch ${JSON.stringify({ agent, task, context })}`;
}
