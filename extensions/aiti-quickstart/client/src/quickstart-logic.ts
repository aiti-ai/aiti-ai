/**
 * aiti-quickstart · quickstart-logic — pure logic layer (no JSX, no ctx; unit-testable).
 *
 * Contents:
 *   - widget metadata constants (shared by the manifest's static entries and the client's
 *     registered entries, so the two cannot drift);
 *   - v2 workspace acquisition: git URL parsing (arg-array safe) / never-overwrite directory
 *     naming / first-run state machine / acquisition history + directory-scan merge.
 *
 * 2026-12-07: the sidebar/app-center filler (service key / footer entry / dismissed
 * localStorage / reopen-cwd resolver) was removed — the welcome page and the demo
 * dialog are the only quickstart surfaces left.
 */

export const EXT_ID = "aiti-quickstart";
/** i18n title key per widget (qs.guideTitle / qs.shortcutsTitle / qs.rt.title / qs.examplesTitle). */
export const WIDGET_TITLE_KEYS: Record<string, string> = {
  guide: "qs.guideTitle",
  shortcuts: "qs.shortcutsTitle",
  streaming: "qs.rt.title",
  examples: "qs.examplesTitle",
};

export interface QuickstartWidgetMeta {
  id: string;
  areas: Array<"top" | "bottom">;
  defaultArea: "top" | "bottom";
  /** 1..8 (8 columns on desktop, 4 on mobile; the host clamps). */
  w: number;
  /** 1..3 (the host clamps). */
  h: number;
  /** Minimum cell height in px: reserves the final card height before the lazy client
   *  materializes / async chips load, so the welcome page does not shift (CLS). */
  minH?: number;
  priority: number;
}

/**
 * Widget metadata (shared by ui.newSessionWidgets in the manifest and the client's
 * registered entries). Layout semantics live in the host's lib/new-session-widgets.ts
 * (normalizeWidgetItem clamps out-of-range values; ⚙ customization prefs).
 */
export const WIDGET_METAS: QuickstartWidgetMeta[] = [
  // guide priority -1 (not 0): since 2026-11-07 guide takes row 1 for itself (the host's
  // builtin:recent is p0 too and registers first; on 2026-11-15 recent's defaultArea moved
  // to top, so top order = guide → recent → shortcuts → streaming, priorities unchanged).
  // Since 2026-11-15 the host's top region is flex-adaptive (it eats all the empty space
  // above the composer; cards keep their natural height at the top and the whitespace stays
  // below), so there is no fixed cap any more.
  // h=1: the host grid uses gridAutoRows: minmax(58px,auto) — rows grow with their content.
  // areas open in both regions (user asked "can these move?", 2026-11-07): the ⚙ panel can
  // move a card across top/bottom; defaultArea keeps each card's semantic default (the pref
  // persists once a card is moved).
  { id: "guide", areas: ["top", "bottom"], defaultArea: "top", w: 8, h: 1, minH: 168, priority: -1 },
  // shortcuts w8 (user call, 2026-11-07: same full width as quickstart); 4 kbd columns (3 rows with the registry rows).
  { id: "shortcuts", areas: ["top", "bottom"], defaultArea: "top", w: 8, h: 1, minH: 98, priority: 10 },
  // streaming p15 (between shortcuts 10 and examples 20): the "while it runs" concept card —
  // icons/colors mirror the host ChatInput streaming button row (fork / side chat / steer /
  // follow-up / continue); the card doubles as the button legend.
  { id: "streaming", areas: ["top", "bottom"], defaultArea: "top", w: 8, h: 1, minH: 120, priority: 15 },
  { id: "examples", areas: ["top", "bottom"], defaultArea: "bottom", w: 8, h: 1, minH: 104, priority: 20 },
];

/** Rows of the "while it runs" card (descKey is the matching description key; icons and
 *  colors live in the component layer, aligned with the host's streaming buttons).
 *  Row order = the streaming buttons' appearance order (fork → side chat → steer → follow-up)
 *  + continue. */
export const RUNTIME_ROWS: Array<{ key: string; descKey: string }> = [
  { key: "qs.rt.fork", descKey: "qs.rt.forkDesc" },
  { key: "qs.rt.sideChat", descKey: "qs.rt.sideChatDesc" },
  { key: "qs.rt.steer", descKey: "qs.rt.steerDesc" },
  { key: "qs.rt.followUp", descKey: "qs.rt.followUpDesc" },
  { key: "qs.rt.continue", descKey: "qs.rt.continueDesc" },
];

/* ── v2: git URL parsing (clone) ── */

export interface ParsedGitUrl {
  /** The URL/path actually passed to git clone. */
  ref: string;
  /** Branch given as the #fragment (https form). */
  branch?: string;
  /** Directory name derived from the URL's last segment (sanitized to [A-Za-z0-9._-]). */
  name: string;
  /** Local-path form (not a remote). */
  local: boolean;
}

function nameFromGitUrl(url: string): string {
  const clean = url.replace(/[\\/]+$/, "").replace(/\.git$/, "");
  const tail = clean.split(/[\\/]/).pop() ?? clean;
  return tail.replace(/[^A-Za-z0-9._-]/g, "-").replace(/^-+/, "") || "workspace";
}

/** Reject leading control characters/quotes before git clone (the URL always goes through
 *  an arg array, but a leading "-" is still an option-injection surface). */
function isUnsafeGitArg(s: string): boolean {
  return /^-/.test(s) || /[\u0000-\u001f\u007f]/.test(s);
}

/**
 * Parse a git source (mirrors the git branch of aiti-extman parseInstallSource, plus a
 * relaxed local-path form):
 *   - `https://host/…/repo.git[#branch]` (github/gitlab also match without .git)
 *   - `git@host:path(/repo.git)`
 *   - `git:<url>[#branch]`
 *   - local absolute path (`/…`, `~/…`, drive letters) — LAN/test friendly
 * Returns null when unrecognized (the caller answers 400). URL and branch both go through
 * isUnsafeGitArg (no option injection).
 */
export function parseGitUrl(source: string): ParsedGitUrl | null {
  const s = (source ?? "").trim();
  if (!s) return null;

  const gitPrefix = s.match(/^git:(.+?)(?:#([^#]+))?$/);
  if (gitPrefix) {
    const ref = gitPrefix[1];
    const branch = gitPrefix[2];
    if (isUnsafeGitArg(ref) || (branch && isUnsafeGitArg(branch))) return null;
    return { ref, branch: branch || undefined, name: nameFromGitUrl(ref), local: !/^[a-z]+:\/\//i.test(ref) };
  }

  if (/^git@[\w.-]+:/.test(s)) {
    if (isUnsafeGitArg(s)) return null;
    return { ref: s, name: nameFromGitUrl(s), local: false };
  }

  if (/^https?:\/\//i.test(s) && (/\.git(?:#|$|\/)/.test(s) || /github\.com\//i.test(s) || /gitlab\.com\//i.test(s))) {
    const hash = s.indexOf("#");
    const url = hash > 0 ? s.slice(0, hash) : s;
    const branch = hash > 0 ? s.slice(hash + 1) : undefined;
    if (isUnsafeGitArg(url) || (branch && isUnsafeGitArg(branch))) return null;
    return { ref: url, branch: branch || undefined, name: nameFromGitUrl(url), local: false };
  }

  // Local path (absolute / ~ expansion / drive letter) — existence is reported by git itself
  if (/^\//.test(s) || /^~[\\/]/.test(s) || /^[A-Za-z]:[\\/]/.test(s)) {
    if (isUnsafeGitArg(s)) return null;
    return { ref: s, name: nameFromGitUrl(s), local: true };
  }

  return null;
}

/* ── v2: never-overwrite directory naming (same semantics as upload pickFinalName) ── */

/** Conflict suffixing: name → name-2 → name-3… (never overwrites; exists is injected for unit tests). */
export function pickFinalName(base: string, exists: (name: string) => boolean): string {
  if (!exists(base)) return base;
  for (let i = 2; i < 10_000; i++) {
    const candidate = `${base}-${i}`;
    if (!exists(candidate)) return candidate;
  }
  return `${base}-${Date.now()}`;
}

/* ── v2: first-run state machine ── */

export type OnboardingState = "fresh" | "hasWorkspace" | "full";

export interface OnboardingInput {
  /** cwd of the welcome page right now (from the host slot extra; null = no workspace picked). */
  cwd: string | null;
  /** Number of recent project roots (derived from /api/sessions; 0 = no history at all). */
  recentRootCount: number;
  /** Usable model count (modelList.length of POST /api/models). */
  modelCount: number;
}

/**
 * First-run tri-state:
 *   - fresh: no cwd and no history (a true first visit) → big-button flow (get a workspace / configure models);
 *   - hasWorkspace: a cwd or some history, but no model configured → last workspace + configure-model guidance;
 *   - full: workspace and model both ready → the v1 four-step card.
 */
export function deriveOnboardingState(input: OnboardingInput): OnboardingState {
  const hasWorkspace = Boolean(input.cwd && input.cwd.trim()) || input.recentRootCount > 0;
  const hasModel = input.modelCount > 0;
  if (!hasWorkspace) return "fresh";
  return hasModel ? "full" : "hasWorkspace";
}

/* ── v2: acquisition history + directory-scan merge ── */

export type WorkspaceSource = "clone" | "upload" | "local" | "new" | "scan";

export interface WorkspaceRecord {
  id: string;
  source: WorkspaceSource;
  root: string;
  name: string;
  /** epoch ms。 */
  time: number;
  /** clone source URL (clone only). */
  url?: string;
}

/**
 * History + directory-scan merge: dedupe by root (records win over scans — they carry source
 * semantics); records first, scans follow sorted by time desc; both capped at topLimit.
 */
export function mergeWorkspaceHistory(
  recorded: WorkspaceRecord[],
  scanned: Array<{ root: string; time: number }>,
  topLimit = 8,
): WorkspaceRecord[] {
  const seen = new Set<string>();
  const out: WorkspaceRecord[] = [];
  for (const r of Array.isArray(recorded) ? recorded : []) {
    const root = String(r?.root ?? "").trim();
    if (!root || seen.has(root)) continue;
    seen.add(root);
    const name = String(r?.name ?? "").trim() || (root.split(/[\\/]/).filter(Boolean).pop() ?? root);
    out.push({ ...r, root, name });
  }
  const scannedSorted = [...(Array.isArray(scanned) ? scanned : [])]
    .filter((s) => s?.root && !seen.has(s.root))
    .sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
  for (const s of scannedSorted) {
    if (seen.has(s.root)) continue;
    seen.add(s.root);
    out.push({
      id: `scan:${s.root}`,
      source: "scan",
      root: s.root,
      name: s.root.split(/[\\/]/).filter(Boolean).pop() ?? s.root,
      time: s.time ?? 0,
    });
  }
  return out.slice(0, Math.max(1, topLimit));
}

/** Split a shortcut hint: "Ctrl+Alt+N New session" → { kbd: "Ctrl+Alt+N", desc: "New session" };
 *  no space (a single symbol already carries its meaning, e.g. "@") → { kbd: s, desc: "" }.
 *  Used by the shortcuts card's row layout (kbd pill + description, matching the guide rows). */
export function splitKbdHint(hint: string): { kbd: string; desc: string } {
  const str = (hint ?? "").trim();
  // A gesture whose key name contains a space: keep the whole name in the pill.
  if (str.startsWith("Shift Shift ")) return { kbd: "Shift Shift", desc: str.slice("Shift Shift ".length).trim() };
  const i = str.indexOf(" ");
  if (i <= 0) return { kbd: str, desc: "" };
  return { kbd: str.slice(0, i), desc: str.slice(i + 1).trim() };
}

/** Composite-id test (host slot ids look like "extId:itemId"). */
export function isQuickstartWidgetId(compositeId: string): boolean {
  return typeof compositeId === "string" && compositeId.startsWith(`${EXT_ID}:`);
}

/* ── "Try asking" dynamic assembly (plan docs/aiti-quickstart-examples-dynamic-prompts-plan.md §3.3) ── */

export type ExamplesMode = "auto" | "prompts" | "builtin";

export interface ExamplesConfig {
  mode: ExamplesMode;
  maxChips: number;
}

export const EXAMPLES_CONFIG_DEFAULT: ExamplesConfig = { mode: "auto", maxChips: 4 };
const EXAMPLES_MODES: ExamplesMode[] = ["auto", "prompts", "builtin"];

/** Favourite quality floor: a text shorter than 8 characters after trim is too short to
 *  guide anyone and is not shown. */
export const EXAMPLES_MIN_TEXT = 8;

export function normalizeExamplesConfig(raw: unknown): ExamplesConfig {
  const r = (raw ?? {}) as Partial<ExamplesConfig>;
  const n = typeof r.maxChips === "number"
    ? r.maxChips
    : parseInt(String(r.maxChips ?? ""), 10);
  const max = Number.isFinite(n) ? Math.max(2, Math.min(8, Math.round(n))) : EXAMPLES_CONFIG_DEFAULT.maxChips;
  return {
    mode: EXAMPLES_MODES.includes(r.mode as ExamplesMode) ? (r.mode as ExamplesMode) : EXAMPLES_CONFIG_DEFAULT.mode,
    maxChips: max,
  };
}

export interface ExamplePromptItem {
  id: string;
  name?: string;
  text: string;
}

export interface ExampleChip {
  /** Text written into the composer (favourite = full prompt text; built-in = i18n copy). */
  text: string;
  /** Chip label (favourite = prompt name; built-in = the copy itself). */
  label: string;
  /** aiti-prompts favourite id (null for built-in pool entries; when set, a click POSTs touch). */
  promptId: string | null;
}

/** Fisher-Yates shuffle (rand is injectable for unit tests). */
export function shuffle<T>(list: T[], rand: () => number = Math.random): T[] {
  const out = [...list];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

/** Composer write policy for example prompts and references: append, never replace a draft.
 *  Empty (or whitespace-only) prev → text as-is; otherwise newline-joined at the end,
 *  matching session-manager insertSessionReference and git-ops branch-panel "@ to chat". */
export function appendToComposer(prev: string | null | undefined, text: string): string {
  const base = typeof prev === "string" ? prev : "";
  return base.trim() ? `${base.trimEnd()}\n${text}` : text;
}

/** Display assembly: the three modes + favourite quality filtering + built-in pool top-up. */
export function assembleExampleChips(params: {
  mode: ExamplesMode;
  maxChips: number;
  prompts: ExamplePromptItem[];
  /** Built-in pool (already t()-ed strings, order = qs.ex.1..8; drawn at random for display). */
  pool: string[];
  rand?: () => number;
}): ExampleChip[] {
  const max = Math.max(1, Math.min(8, Math.round(params.maxChips) || EXAMPLES_CONFIG_DEFAULT.maxChips));
  const poolShuffled = shuffle(params.pool, params.rand);
  const builtinChip = (text: string): ExampleChip => ({ text, label: text, promptId: null });
  if (params.mode === "builtin") return poolShuffled.slice(0, max).map(builtinChip);
  const usable = (params.prompts ?? [])
    .filter((p) => typeof p?.text === "string" && p.text.trim().length >= EXAMPLES_MIN_TEXT)
    .slice(0, max)
    .map((p) => ({ text: p.text, label: (p.name || "").trim() || p.text, promptId: p.id || null }));
  if (params.mode === "prompts") return usable;
  // auto: favourites first; the built-in pool fills up to maxChips at random
  const fill = poolShuffled.slice(0, Math.max(0, max - usable.length)).map(builtinChip);
  return [...usable, ...fill];
}

/** One row of the welcome page's shortcuts card: a key pill and its words. */
export interface ShortcutRow {
  key: string;
  /** The pill text ("Ctrl+Shift+M", "Enter", "…"). */
  kbd: string;
  desc: string;
  /** Present on rows that are buttons: the action id the click runs. */
  runs?: string;
}

/**
 * The card's rows in display order. The two registry-driven rows are appended
 * only when they can actually work: the model row needs a live chord (no
 * binding → the card does not promise a key), the "more" row needs the manager
 * action to exist (the shortcut extension may be disabled).
 */
export function buildShortcutRows(input: {
  base: ShortcutRow[];
  /** Live label of `composer.openModelSelector`, or null when unbound. */
  modelLabel?: string | null;
  modelDesc: string;
  /** Live label of the manager action's own… none: the pill is "…". */
  moreDesc?: string;
  moreRuns?: string;
  canManage?: boolean;
}): ShortcutRow[] {
  const rows = [...input.base];
  if (input.modelLabel) {
    rows.push({ key: "qs.sc.model", kbd: input.modelLabel, desc: input.modelDesc });
  }
  if (input.canManage && input.moreDesc && input.moreRuns) {
    rows.push({ key: "qs.sc.more", kbd: "…", desc: input.moreDesc, runs: input.moreRuns });
  }
  return rows;
}
