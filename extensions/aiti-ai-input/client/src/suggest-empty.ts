/**
 * Empty-input prompt favorites for the suggest layer (pure logic, no host imports).
 *
 * When the composer is empty (or whitespace-only) the existing suggestion UI
 * (desktop popup / mobile pill bar) lists saved prompts from the aiti-prompts
 * provider plus one "Prompt app" entry that opens the favorites dialog.
 * These helpers only decide visibility, limits and candidate shapes; rendering
 * and keyboard handling stay in logic.ts (the existing display pipeline).
 */

export interface PromptRowLike {
  id?: unknown;
  name?: unknown;
  text?: unknown;
  providerLabel?: unknown;
  [key: string]: unknown;
}

/** How many favorites the empty state lists: 8 on desktop, 5 on phones. */
export function emptySuggestLimit(smallScreen: boolean): number {
  return smallScreen ? 5 : 8;
}

/** The empty state belongs to an empty, focused composer with no host menu open. */
export function emptySuggestVisible(value: unknown, menuOpen: unknown, enabled: unknown): boolean {
  if (enabled === false) return false;
  if (menuOpen) return false;
  return !String(value ?? "").trim();
}

/** First non-empty line, capped like a prompt title. */
function firstLine(text: string): string {
  const line = String(text || "").split(/\r?\n/).map((s) => s.trim()).find(Boolean) || "";
  return line.length > 40 ? line.slice(0, 40) + "…" : line;
}

/**
 * Provider rows -> SUG items for the empty state.
 * Without a session (the welcome page) only the app entry is shown, so this
 * returns no prompt rows there.
 */
export function emptyPromptCandidates(
  rows: unknown,
  opts: { hasSession: boolean; limit: number },
): Array<Record<string, unknown>> {
  if (!opts.hasSession || !Array.isArray(rows)) return [];
  const out: Array<Record<string, unknown>> = [];
  for (const row of rows) {
    if (!row || typeof row !== "object") continue;
    const r = row as PromptRowLike;
    const text = typeof r.text === "string" ? r.text : "";
    const name = typeof r.name === "string" && r.name ? r.name : firstLine(text);
    if (!text && !name) continue;
    if (r.quiet === true) continue; // quiet prompts stay out of the empty hint
    out.push({
      ...(row as Record<string, unknown>),
      kind: "prompt",
      name,
      text,
      display: typeof r.providerLabel === "string" ? r.providerLabel : "",
    });
    if (out.length >= Math.max(1, opts.limit)) break;
  }
  return out;
}

export interface PromptAppSpec {
  /** Visible label; doubles as the quick-input hint on both screens. */
  label: string;
  /** Secondary line on the desktop row. */
  hint: string;
  title: string;
  extId?: string;
  icon?: string;
  /** Materialize aiti-prompts (lazy) and open its favorites dialog. */
  open: () => void;
}

/** The "open the prompt app" candidate, shaped like the existing app rows. */
export function promptAppCandidate(spec: PromptAppSpec): Record<string, unknown> {
  return {
    kind: "app",
    name: spec.label,
    text: "",
    item: {
      kind: "prompt-app",
      label: spec.label,
      extName: spec.hint,
      extId: spec.extId || "aiti-prompts",
      icon: spec.icon || "icon.svg",
      title: spec.title,
      run: spec.open,
    },
  };
}
