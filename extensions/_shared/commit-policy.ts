/**
 * Commit work-item policy — the single-source pure core shared by:
 *
 *   - extensions/aiti-codehub (server rule resolution + UI preview),
 *   - extensions/aiti-git-ops (the generated git-hook runner, hook/commit-msg.mjs),
 *   - tests asserting both sides behave identically.
 *
 * No DOM, no network, no fs: the only import is node:crypto (for the scope-name
 * suffix). The git-ops runner is GENERATED from this file (tools/build-runner.mjs
 * strips types), so every semantic change here automatically reaches the hook —
 * the consistency test only guards the generator, not duplicated logic.
 *
 * Semantics follow docs/aiti-codehub-commit-workitem-rule-plan.md (revision 9):
 *   - D2: every work item on its own line, all at the very front;
 *   - D3: off / warn / require (default warn);
 *   - C3: already-satisfied messages are never touched (idempotent);
 *   - C4: `require` never blocks without session context unless
 *     `requireNeedsSession` is explicitly false;
 *   - trailer layout merges `Refs:` lines (R34: never writes a second one).
 */
import { createHash } from "node:crypto";

/* ───────────────────────────── types ───────────────────────────── */

export type CommitMode = "off" | "warn" | "require";
export type CommitLayout = "auto" | "inline" | "lines" | "refs" | "trailer";

export interface CommitRule {
  enabled: boolean;
  mode: CommitMode;
  /** Per-item line template; variables come from commitTemplateVars(). */
  template: string;
  layout: CommitLayout;
  /** First-line satisfaction regex; empty = DEFAULT_COMMIT_PATTERN. */
  pattern: string;
  /** prepare-commit-msg sources that must not be touched ("merge", "squash", ...). */
  skipSources: string[];
  /** First line starting with any of these prefixes is exempt (release-,
   *  chore(release) — pipeline-generated commits). Empty = no prefix exemptions. */
  allowPrefixes?: string[];
  /** Exempt `Merge `/`Revert ` first lines from enforcement/injection (default true). */
  allowAutoCommits?: boolean;
  /** true (default): `require` only enforces with session context (C4). */
  requireNeedsSession: boolean;
  /** Trailer key for the `trailer` layout (default "Refs"). */
  trailerKey?: string;
  /** post-order chained hook rewrote the refs away: put them back (default false). */
  reinsert?: boolean;
}

/** Offline work-item snapshot stored per session (bindings survive restarts). */
export interface PolicyItem {
  /** Platform-native reference: "#123" or "PROJ-123" (§3.1). */
  ref: string;
  key?: string;
  number?: number;
  title?: string;
  type?: string;
  status?: string;
  provider?: string;
  instance?: string;
  url?: string;
  scope?: { kind: string; id: string; label: string };
  boundAt?: number;
}

export interface ApplyInput {
  message: string;
  rule: CommitRule | null;
  items: PolicyItem[];
  /** prepare-commit-msg source arg ("message", "merge", "squash", "commit"). */
  source?: string;
  /** Session context exists (app-in passed sessionId or AITI_SESSION_ID). */
  hasSession: boolean;
  /** Echoed back on the result (UI: "rule from 〈X〉"); purely informational. */
  resolvedFrom?: string;
}

export interface ApplyResult {
  message: string;
  changed: boolean;
  /** require-level violation: the caller (hook / dialog) must block. */
  blocked: boolean;
  /** Human-readable violation reason (also set for warn-level notes). */
  reason?: string;
  /** Non-blocking note (skipped source, no-session degrade, ...). */
  note?: string;
  /** Rule scope the decision came from (UI: "rule from 〈X〉"). */
  resolvedFrom?: string;
}

export const DEFAULT_COMMIT_PATTERN = "(^|\\s)(#[0-9]+|[A-Z][A-Z0-9]+-[0-9]+)(\\s|$)";

export const DEFAULT_COMMIT_RULE: CommitRule = {
  enabled: false,
  mode: "warn",
  template: "{ref}",
  layout: "auto",
  pattern: DEFAULT_COMMIT_PATTERN,
  skipSources: ["merge", "squash"],
  allowPrefixes: [],
  allowAutoCommits: true,
  requireNeedsSession: true,
  trailerKey: "Refs",
  reinsert: false,
};

const COMMIT_TEMPLATE_VARS = ["ref", "key", "id", "number", "title", "type", "status", "provider", "url"] as const;

/* ───────────────────────────── refs & templates ───────────────────────────── */

const isNumeric = (s: string): boolean => /^[0-9]+$/.test(s);

/**
 * Platform-native reference (§3.1): numeric keys (GitHub/Gitee/GitLab/CODING/...)
 * render `#123`; non-numeric keys (Jira/Linear/Azure/TAPD/...) render `PROJ-123`.
 * `refStyle` ("hash" | "key") overrides the derivation per provider.
 */
export function refFor(item: PolicyItem, refStyle?: string): string {
  const key = String(item.key || "").trim() || String((item as { id?: string }).id || "").trim();
  const style = refStyle === "hash" || refStyle === "key" ? refStyle : isNumeric(key) ? "hash" : "key";
  if (!key) return String(item.ref || "").trim();
  return style === "hash" ? `#${key}` : key;
}

/** Single-line, control-free, backtick-free, 80-char title (R6: injection safety). */
export function sanitizeTitle(value: string | undefined | null): string {
  return String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/`/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim();
}

/** Variable whitelist available inside `rule.template` (server templates are richer; the hook only knows these). */
export function commitTemplateVars(item: PolicyItem, refStyle?: string): Record<string, string> {
  const vars: Record<string, string> = {};
  const put = (k: string, v: unknown): void => {
    vars[k] = sanitizeTitle(v === undefined || v === null ? "" : String(v));
  };
  const key = String(item.key || "").trim() || String((item as { id?: string }).id || "").trim();
  put("ref", refFor(item, refStyle));
  put("key", key);
  put("id", key);
  put("number", item.number !== undefined ? String(item.number) : key);
  put("title", item.title || "");
  put("type", item.type || "");
  put("status", item.status || "");
  put("provider", item.provider || "");
  put("url", item.url || "");
  return vars;
}

/** Expand `{var}` with the whitelist; unknown vars become "" (validated at rule-save time). */
export function expandCommitTemplate(template: string, vars: Record<string, string>): string {
  return String(template || "").replace(/\{(\w+)\}/g, (_m, key: string) => vars[key] ?? "");
}

/* ───────────────────────────── satisfaction (C3) ───────────────────────────── */

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compilePattern(pattern: string): RegExp | null {
  const p = String(pattern || "").trim() || DEFAULT_COMMIT_PATTERN;
  try {
    return new RegExp(p); // fresh per call: no lastIndex state even for /g patterns
  } catch {
    return null;
  }
}

/** First line that has non-whitespace content. */
export function firstSubjectLine(message: string): string {
  for (const line of String(message || "").split("\n")) {
    if (line.trim()) return line;
  }
  return "";
}

/** `ref` surrounded by whitespace / line boundaries (never inside a word). */
export function lineHasRef(line: string, ref: string): boolean {
  const r = String(ref || "").trim();
  if (!r) return false;
  return new RegExp(`(?:^|\\s)${escapeRegExp(r)}(?:$|\\s)`).test(line);
}

/** Whether the trailing trailer block contains a line `<key>: … <ref> …`. */
export function trailerHasRef(message: string, trailerKey: string, refs: string[]): boolean {
  const key = (trailerKey || "Refs").trim();
  const lines = String(message || "").replace(/\r\n/g, "\n").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    const m = line.match(new RegExp(`^${escapeRegExp(key)}:(.*)$`, "i"));
    if (m) return refs.some((r) => lineHasRef(m[1] || "", r));
    // Any other non-continuation trailer line above the key line ends the block.
    if (!line.startsWith(" ") && /\S/.test(line)) break;
  }
  return false;
}

/**
 * Satisfaction check per layout (§5.3): inline/lines/refs look at the first
 * non-empty line; trailer looks at the trailing `Refs:` line. Either the rule
 * pattern hits, or one of this session's refs appears verbatim.
 */
export function isSatisfied(message: string, rule: CommitRule, items: PolicyItem[]): boolean {
  const layout = resolveLayout(rule.layout, items.length);
  const refs = items.map((i) => i.ref).filter(Boolean);
  const first = firstSubjectLine(message);
  if (layout === "trailer") {
    if (trailerHasRef(message, rule.trailerKey || "Refs", refs)) return true;
  } else if (refs.some((r) => lineHasRef(first, r))) {
    return true;
  }
  const re = compilePattern(rule.pattern);
  return re ? re.test(first) : false;
}

/* ───────────────────────────── header rendering (D2) ───────────────────────────── */

export function resolveLayout(layout: CommitLayout | string | undefined, itemCount: number): "inline" | "lines" | "refs" | "trailer" {
  if (layout === "inline" || layout === "lines" || layout === "refs" || layout === "trailer") return layout;
  return itemCount > 1 ? "lines" : "inline"; // auto (default)
}

/** Bare refs (no template) — the `refs` layout and the trailer line use these. */
export function bareRefs(items: PolicyItem[], refStyle?: string): string[] {
  return items.map((i) => refFor(i, refStyle)).filter(Boolean);
}

/**
 * Minimal rule shape the message renderers read. Drafts from the editor may
 * still carry a raw layout string, so `resolveLayout` accepts both.
 */
export type RenderRule = {
  template: string;
  layout?: CommitLayout | string;
  trailerKey?: string;
};

/**
 * Per-item rendered lines for the `lines` layout: each item on its own line,
 * template decides what a line contains.
 */
export function renderLines(items: PolicyItem[], rule: RenderRule, refStyle?: string): string[] {
  return items
    .map((item) => expandCommitTemplate(rule.template, commitTemplateVars(item, refStyle)).trim())
    .filter(Boolean);
}

/** The leading block for inline/lines/refs layouts ("" for trailer). */
export function renderHeader(items: PolicyItem[], rule: RenderRule, refStyle?: string): string {
  const layout = resolveLayout(rule.layout, items.length);
  if (layout === "trailer" || items.length === 0) return "";
  if (layout === "inline") {
    return renderLines(items, rule, refStyle).join(" ");
  }
  if (layout === "refs") {
    return bareRefs(items, refStyle).join("\n");
  }
  return renderLines(items, rule, refStyle).join("\n");
}

/** The trailer line (`Refs: #123 #456`) without merging — used for previews. */
export function renderTrailerLine(items: PolicyItem[], rule: RenderRule, refStyle?: string): string {
  const key = (rule.trailerKey || "Refs").trim();
  return `${key}: ${bareRefs(items, refStyle).join(" ")}`.trimEnd();
}

/** Placeholder item for the rule editor's examples when nothing is bound. */
export const SAMPLE_POLICY_ITEM: PolicyItem = {
  ref: "#123",
  key: "123",
  number: 123,
  title: "Sample title",
  type: "Bug",
  status: "Open",
  provider: "sample",
};

/**
 * Example lines for the rule editor: one per item (template expanded), the bare
 * refs for the `refs` layout, or the trailer line for `trailer`. Empty when no
 * item is given (the caller supplies the placeholder).
 */
export function exampleLines(rule: RenderRule, items: PolicyItem[], refStyle?: string): string[] {
  const clean = (items || []).filter((i) => i && String(i.ref || "").trim());
  if (!clean.length) return [];
  const layout = resolveLayout(rule.layout, clean.length);
  if (layout === "trailer") return [renderTrailerLine(clean, rule, refStyle)];
  if (layout === "refs") return bareRefs(clean, refStyle);
  return renderLines(clean, rule, refStyle);
}

/**
 * Full sample commit message for the rule editor: exactly what the rule would
 * inject for a `fix: sample subject` commit, given the real bound items (or the
 * placeholder). Trailer layout puts the refs at the bottom, other layouts at
 * the front. Used by the "generate example" button so the sample follows both
 * the edited rule and the session's work items.
 */
export function exampleCommitMessage(rule: RenderRule, items: PolicyItem[], subject = "fix: sample subject", refStyle?: string): string {
  const clean = (items || []).filter((i) => i && String(i.ref || "").trim());
  const layout = resolveLayout(rule.layout, clean.length);
  const subj = firstSubjectLine(subject) || "fix: sample subject";
  if (layout === "trailer") {
    const trailer = clean.length ? renderTrailerLine(clean, rule, refStyle) : "";
    return trailer ? `${subj}\n\n${trailer}` : subj;
  }
  const header = renderHeader(clean, rule, refStyle);
  if (!header) return subj;
  return layout === "inline" ? `${header} ${subj}` : `${header}\n\n${subj}`;
}

/* ───────────────────────────── trailer merge (R34) ───────────────────────────── */

/**
 * Merge refs into the trailing trailer block: existing refs stay (order kept),
 * new ones are appended, and the result is written back as ONE `<key>: a b c`
 * line. A missing block is appended after exactly one blank line.
 */
export function mergeTrailer(message: string, trailerKey: string, refs: string[]): string {
  const key = (trailerKey || "Refs").trim();
  const cleanRefs: string[] = [];
  for (const r of refs) {
    const v = String(r || "").trim();
    if (v && !cleanRefs.includes(v)) cleanRefs.push(v);
  }
  if (!cleanRefs.length) return String(message || "");
  const src = String(message || "").replace(/\r\n/g, "\n");
  const lines = src.split("\n");

  // Walk backwards over the trailing trailer block: consecutive `<Word>: …` or
  // continuation (leading-space) lines, stopping at the first blank or non-trailer line.
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end--;
  const looksTrailer = (l: string): boolean => {
    const t = l.trim();
    if (!t) return false;
    return /^[A-Za-z][\w-]*:(\s|$)/.test(t) || (t.startsWith(" ") && Boolean(t.slice(1).trim()));
  };
  let blockStart = end;
  while (blockStart > 0 && looksTrailer(lines[blockStart - 1])) blockStart--;
  const isTrailerBlock = blockStart < end;

  if (!isTrailerBlock) {
    // No trailer block: append a fresh one.
    const head = lines.slice(0, end).join("\n").replace(/\n+$/g, "");
    const sep = head.trim() ? "\n\n" : "";
    return (head + sep + `${key}: ${cleanRefs.join(" ")}`).trimEnd();
  }

  const block = lines.slice(blockStart, end);
  const keyRe = new RegExp(`^(${escapeRegExp(key)}):(.*)$`, "i");
  const keyIdx = block.findIndex((l) => keyRe.test(l.trim()));
  const existing: string[] = [];
  if (keyIdx >= 0) {
    const m = block[keyIdx].trim().match(keyRe)!;
    for (const tok of (m[2] || "").trim().split(/\s+/)) {
      if (tok && !existing.includes(tok)) existing.push(tok);
    }
  }
  const merged = [...existing];
  for (const r of cleanRefs) if (!merged.includes(r)) merged.push(r);
  const line = `${key}: ${merged.join(" ")}`;
  if (keyIdx >= 0) block[keyIdx] = line;
  else block.push(line);
  const head = lines.slice(0, blockStart).join("\n").replace(/\n+$/g, "");
  const sep = head.trim() ? "\n\n" : "";
  return (head + sep + block.join("\n")).trimEnd();
}

/* ───────────────────────────── apply (the single decision point) ───────────────────────────── */

/** First line of the message (trimmed); empty string when the message is blank. */
function firstLineOf(message: string): string {
  const s = String(message || "");
  const nl = s.indexOf("\n");
  return (nl >= 0 ? s.slice(0, nl) : s).trim();
}

/**
 * Content exemptions (yunxiao enforcement alignment, plan §2.3):
 * `Merge `/`Revert ` auto commits (allowAutoCommits, default true) and any
 * `allowPrefixes` hit on the first line. Exempted commits pass through:
 * no injection, no blocking — the commit message is considered fine as-is.
 */
export function isExempted(message: string, rule: CommitRule): boolean {
  const first = firstLineOf(message);
  if (!first) return false;
  if (rule.allowAutoCommits !== false && /^(Merge |Revert )/.test(first)) return true;
  for (const prefix of rule.allowPrefixes || []) {
    const p = String(prefix || "").trim();
    if (p && first.startsWith(p)) return true;
  }
  return false;
}

export function applyCommitPolicy(input: ApplyInput): ApplyResult {
  const { message, items, source, hasSession } = input;
  const rule = input.rule && typeof input.rule === "object" ? input.rule : null;
  const resolvedFrom = input.resolvedFrom;
  const base: ApplyResult = { message, changed: false, blocked: false, ...(resolvedFrom ? { resolvedFrom } : {}) };

  if (!rule || !rule.enabled || rule.mode === "off") return base;

  const skip = (rule.skipSources || []).map((s) => String(s).toLowerCase());
  if (source && skip.includes(String(source).toLowerCase())) {
    return { ...base, note: `skipped source:${source}` };
  }
  // Content exemptions (auto commits / allowPrefixes): the message is already fine as-is.
  if (isExempted(message, rule)) {
    return { ...base, note: "exempt commit (auto/prefix) — left untouched" };
  }

  const enforceWithoutSession = rule.mode === "require" && rule.requireNeedsSession === false;
  const enforced = rule.mode === "require" && (hasSession || enforceWithoutSession);
  if (rule.mode === "require" && !hasSession && rule.requireNeedsSession !== false) {
    // C4: a plain terminal commit must never be blocked. One quiet line at most.
    return { ...base, note: "commit rule (require) has no session context — not enforced" };
  }

  if (isSatisfied(message, rule, items)) return base;

  const layout = resolveLayout(rule.layout, items.length);
  let next = message;
  const refs = bareRefs(items);
  if (layout === "trailer") {
    if (!refs.length) {
      if (enforced) {
        return { ...base, blocked: true, reason: "commit rule (require): no work item bound to this session" };
      }
      return { ...base, reason: "commit rule: no work item bound to this session" };
    }
    next = mergeTrailer(message, rule.trailerKey || "Refs", refs);
  } else {
    const header = renderHeader(items, rule);
    if (!header) {
      // Nothing to inject (e.g. no items): compliance depends on the message alone.
      if (enforced) {
        return { ...base, blocked: true, reason: "commit rule (require): no work item bound to this session" };
      }
      return { ...base, reason: "commit rule: no work item bound to this session" };
    }
    const trimmed = String(message || "").replace(/^\n+/, "");
    if (layout === "inline") {
      const firstBreak = trimmed.indexOf("\n");
      const subject = firstBreak >= 0 ? trimmed.slice(0, firstBreak) : trimmed;
      const rest = firstBreak >= 0 ? trimmed.slice(firstBreak) : "";
      next = `${header} ${subject}${rest}`.trimEnd();
    } else {
      next = `${header}\n\n${trimmed}`;
    }
  }

  if (isSatisfied(next, rule, items)) {
    return { ...base, message: next, changed: next !== message, reason: undefined };
  }
  if (enforced) {
    return { ...base, message: next, changed: next !== message, blocked: true, reason: "commit rule (require): first line does not satisfy the configured pattern" };
  }
  return { ...base, message: next, changed: next !== message, reason: "commit rule (warn): first line does not satisfy the configured pattern" };
}

/* ───────────────────────────── rule validation ───────────────────────────── */

export interface RuleValidation {
  ok: boolean;
  errors: string[];
}

const MODES: CommitMode[] = ["off", "warn", "require"];
const LAYOUTS: CommitLayout[] = ["auto", "inline", "lines", "refs", "trailer"];

export function validateRule(rule: Partial<CommitRule> | null | undefined): RuleValidation {
  const errors: string[] = [];
  if (!rule || typeof rule !== "object") return { ok: false, errors: ["rule is required"] };
  if (rule.mode !== undefined && !MODES.includes(rule.mode)) errors.push(`mode must be one of ${MODES.join("/")}`);
  if (rule.layout !== undefined && !LAYOUTS.includes(rule.layout)) errors.push(`layout must be one of ${LAYOUTS.join("/")}`);
  const template = String(rule.template ?? DEFAULT_COMMIT_RULE.template);
  if (template.length > 200) errors.push("template is too long (max 200)");
  for (const m of String(template).matchAll(/\{(\w+)\}/g)) {
    if (!(COMMIT_TEMPLATE_VARS as readonly string[]).includes(m[1])) errors.push(`unknown template variable {${m[1]}}`);
  }
  const pattern = String(rule.pattern ?? "");
  if (pattern.length > 200) errors.push("pattern is too long (max 200)");
  if (pattern) {
    try {
      const re = new RegExp(pattern);
      // Catastrophic-backtrap shape hint (nested quantifiers), not a hard error.
      if (/\((?:[^()]+)[+*]\)[+*]/.test(pattern) || /(\.\*){2,}/.test(pattern)) {
        errors.push("pattern looks prone to catastrophic backtracking (nested quantifiers)");
      }
      void re;
    } catch (e) {
      errors.push(`pattern is not a valid regex: ${e instanceof Error ? e.message : String(e)}`);
    }
  }
  if (rule.skipSources !== undefined) {
    if (!Array.isArray(rule.skipSources) || rule.skipSources.some((s) => typeof s !== "string")) {
      errors.push("skipSources must be an array of strings");
    }
  }
  if (rule.allowPrefixes !== undefined) {
    if (!Array.isArray(rule.allowPrefixes) || rule.allowPrefixes.some((s) => typeof s !== "string")) {
      errors.push("allowPrefixes must be an array of strings");
    } else if (rule.allowPrefixes.some((s) => String(s).length > 80)) {
      errors.push("allowPrefixes entries are too long (max 80 each)");
    }
  }
  if (rule.allowAutoCommits !== undefined && typeof rule.allowAutoCommits !== "boolean") {
    errors.push("allowAutoCommits must be a boolean");
  }
  return { ok: errors.length === 0, errors };
}

/* ───────────────────────────── rule chain (§6.1) ───────────────────────────── */

export interface ChainInput {
  /** Target repo rule key (git-common-dir parent; worktrees fold into the main repo). */
  repoKey: string;
  /** Session cwd = the meta project root the session works in (may equal repoKey). */
  sessionCwd?: string;
  /** Scope existence probe (rules/<encode>.json present). */
  hasRule: (scope: string) => boolean;
  /**
   * Managed-repo gate for the meta tier (§6.1 ②): only repos on the project's
   * watch list ∪ the session's committed repos may inherit the meta rule.
   * Absent → gate open (degraded: session repos unknown to the probe).
   */
  isManaged?: (repoKey: string) => boolean;
}

/**
 * Ordered scope list: ① target repo → ② session meta project (gated) →
 * ③ nearest registered ancestor (deepest root wins; session chain first, then
 * the repo chain) → caller falls back to the built-in default when empty.
 */
export function buildRuleChain(input: ChainInput): string[] {
  const chain: string[] = [];
  const push = (scope: string | undefined): void => {
    if (!scope) return;
    const s = String(scope);
    if (!s || chain.includes(s)) return;
    if (!input.hasRule(s)) return;
    chain.push(s);
  };

  push(input.repoKey);

  const meta = input.sessionCwd ? normalizeScope(input.sessionCwd) : "";
  if (meta && meta !== normalizeScope(input.repoKey)) {
    if (!input.isManaged || input.isManaged(input.repoKey)) push(meta);
  }

  // ③ ancestor fallback: walk up from the session cwd, then from the repo key.
  for (const start of [meta, normalizeScope(input.repoKey)]) {
    if (!start) continue;
    let cur = parentScope(start);
    while (cur) {
      push(cur);
      const parent = parentScope(cur);
      if (!parent || parent === cur || parent.length >= cur.length) break;
      cur = parent;
    }
  }
  return chain;
}

function normalizeScope(p: string): string {
  let s = String(p || "").trim();
  if (!s) return "";
  // Linear trim of trailing separators (an anchored /[\\/]+$/ backtracks quadratically).
  let end = s.length;
  while (end > 0 && (s[end - 1] === "/" || s[end - 1] === "\\")) end -= 1;
  s = s.slice(0, end);
  try {
    // Path normalization without importing node:path (keeps the runner standalone-friendly).
    const parts = s.split(/[\\/]/);
    const out: string[] = [];
    for (const part of parts) {
      if (part === "" || part === ".") continue;
      if (part === "..") out.pop();
      else out.push(part);
    }
    const prefix = /^[A-Za-z]:$/.test(parts[0] || "") || s.startsWith("/") ? (s.startsWith("/") ? "/" : parts[0]) : "";
    return prefix ? prefix + (prefix.endsWith("/") || prefix.endsWith(":") ? "" : "/") + out.filter((x) => x !== prefix).join("/") : out.join("/");
  } catch {
    return s;
  }
}

function parentScope(p: string): string {
  const s = normalizeScope(p);
  if (!s) return "";
  const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  if (idx <= 0) {
    // "/repo" → "/" ; "C:" → "" ; "repo" → ""
    if (s.startsWith("/")) return "/";
    return "";
  }
  return s.slice(0, idx);
}

/* ───────────────────────────── scope file naming (§4.1) ───────────────────────────── */

/** Path → filename: `/`, `\`, `:` → `-` (pi session-dir style). */
export function encodeScopePath(scope: string): string {
  return String(scope || "")
    .replace(/[/\\:]/g, "-")
    .replace(/[^A-Za-z0-9._\-]/g, "-");
}

/** Stable 8-hex suffix used when two scopes encode to the same filename. */
export function scopeSuffix(scope: string): string {
  return createHash("sha1").update(String(scope || "")).digest("hex").slice(0, 8);
}

/** File-name candidates for a scope: plain first, then the disambiguated form. */
export function scopeFileCandidates(scope: string): string[] {
  const base = encodeScopePath(scope);
  return [`${base}.json`, `${base}-${scopeSuffix(scope)}.json`];
}

/** Session id → filename (ids are already safe; still sanitize defensively). */
export function encodeSessionId(sessionId: string): string {
  return String(sessionId || "").replace(/[^A-Za-z0-9._-]/g, "-");
}
