/**
 * Tailscale permission-fix helpers (pure, no React/host imports): pull the runnable
 * `tailscale …` suggestions out of a CLI failure message and pick the best one.
 */

/** Extract quoted `tailscale …` / `sudo tailscale …` commands from a CLI failure message. */
export function fixCommandsFromText(text: string): string[] {
  const out: string[] = [];
  const re = /'((?:sudo\s+)?tailscale\s+[^']+)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(text ?? "")))) {
    const cmd = m[1].trim();
    if (cmd && !out.includes(cmd)) out.push(cmd);
  }
  return out;
}

/** Preferred fix: the one-time operator grant (unlocks serve/funnel too); else the first suggestion. */
export function pickFixCommand(commands: string[]): string | null {
  if (!Array.isArray(commands) || commands.length === 0) return null;
  return commands.find((c) => typeof c === "string" && c.includes("--operator")) ?? commands[0] ?? null;
}
