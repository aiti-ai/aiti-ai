/**
 * Tailscale permission-fix helpers (pure, no React/host imports): pull the runnable
 * `tailscale …` suggestions out of a CLI failure message, pick the best one, and
 * open external links in a new window even inside embedding webviews.
 */

/** Allowlist mirroring the server's `tailscale-fix` validation (server/api/vpn.ts FIX_COMMAND_RE). */
const RUNNABLE_FIX_RE = /^(?:sudo\s+)?tailscale\s+(?:up(?:\s+--timeout=\d+s)?|set\s+--operator=(?:\$USER|[A-Za-z0-9._-]{1,64}))$/;

/** Extract quoted runnable `tailscale …` / `sudo tailscale …` commands from a CLI failure message. */
export function fixCommandsFromText(text: string): string[] {
  const out: string[] = [];
  const re = /'((?:sudo\s+)?tailscale\s+[^']+)'/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(String(text ?? "")))) {
    const cmd = m[1].trim();
    if (cmd && RUNNABLE_FIX_RE.test(cmd) && !out.includes(cmd)) out.push(cmd);
  }
  return out;
}

/** Preferred fix: the one-time operator grant (unlocks serve/funnel too); else the first suggestion. */
export function pickFixCommand(commands: string[]): string | null {
  if (!Array.isArray(commands) || commands.length === 0) return null;
  return commands.find((c) => typeof c === "string" && c.includes("--operator")) ?? commands[0] ?? null;
}

export interface LinkClickEvent {
  preventDefault?: () => void;
  button?: number;
  metaKey?: boolean;
  ctrlKey?: boolean;
  shiftKey?: boolean;
  altKey?: boolean;
}

/**
 * Open an external URL in a new window/tab. `target="_blank"` alone is not enough in
 * some embedding webviews (they navigate the current page away), so open explicitly.
 * Modified clicks / non-primary buttons stay native; if `open` throws, leave the
 * anchor's own `target="_blank"` as the fallback (no preventDefault).
 */
export function openExternalUrl(
  event: LinkClickEvent | null | undefined,
  url: string | null | undefined,
  open: (url: string, target: string, features: string) => unknown = (u, t, f) => (typeof window !== "undefined" ? window.open(u, t, f) : null),
): void {
  if (!url) return;
  const modified = event && ((typeof event.button === "number" && event.button !== 0) || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey);
  if (modified) return;
  try {
    open(url, "_blank", "noopener,noreferrer");
  } catch {
    return;
  }
  try { event?.preventDefault?.(); } catch { /* noop */ }
}
