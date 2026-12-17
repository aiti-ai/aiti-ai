#!/usr/bin/env node
/**
 * aiti-commit-workitem-hook runner — GENERATED FILE, DO NOT EDIT.
 * Source: extensions/_shared/commit-policy.ts + tools/build-runner.mjs glue.
 * Marker version: v2. Install path: <git-common-dir>/aiti/commit-msg.mjs.
 *
 * Protocol: node commit-msg.mjs v2 <messageFile> [source] [sha]
 *           node commit-msg.mjs check v2 <messageFile> [source] [sha]
 * Store: embedded below (@@AITI_COMMIT_STORE@@ substituted at install time),
 *        overridable at runtime with AITI_COMMIT_STORE.
 * Session: AITI_SESSION_ID (empty → never inject, never block — C4).
 * Fail-open: every unexpected error exits 0; exit 1 means "require blocked".
 */
import { readFileSync as fsRead, writeFileSync as fsWrite, existsSync as fsExists } from "node:fs";
import { execFileSync as execSyncFile } from "node:child_process";
import { pathToFileURL as pathToUrl } from "node:url";
import { resolve as pathResolve } from "node:path";
const DEFAULT_STORE = "@@AITI_COMMIT_STORE@@"; // rules (config layer)
const DEFAULT_STORE_STATE = "@@AITI_COMMIT_STORE_STATE@@"; // sessions/projects/pending (state layer; sibling of config in the host layout)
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

                                                    
                                                                            

                             
                   
                   
                                                                          
                   
                       
                                                                       
                  
                                                                                      
                        
                                                                         
                                                                                    
                           
                                                                                         
                             
                                                                           
                               
                                                               
                      
                                                                                      
                     
 

/** Offline work-item snapshot stored per session (bindings survive restarts). */
                             
                                                                
              
               
                  
                 
                
                  
                    
                    
               
                                                      
                   
 

                             
                  
                          
                      
                                                                                
                  
                                                                             
                      
                                                                               
                        
 

                              
                  
                   
                                                                        
                   
                                                                         
                  
                                                                     
                
                                                                 
                        
 

export const DEFAULT_COMMIT_PATTERN = "(^|\\s)(#[0-9]+|[A-Z][A-Z0-9]+-[0-9]+)(\\s|$)";

export const DEFAULT_COMMIT_RULE             = {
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

const COMMIT_TEMPLATE_VARS = ["ref", "key", "id", "number", "title", "type", "status", "provider", "url"]         ;

/* ───────────────────────────── refs & templates ───────────────────────────── */

const isNumeric = (s        )          => /^[0-9]+$/.test(s);

/**
 * Platform-native reference (§3.1): numeric keys (GitHub/Gitee/GitLab/CODING/...)
 * render `#123`; non-numeric keys (Jira/Linear/Azure/TAPD/...) render `PROJ-123`.
 * `refStyle` ("hash" | "key") overrides the derivation per provider.
 */
export function refFor(item            , refStyle         )         {
  const key = String(item.key || "").trim() || String((item                   ).id || "").trim();
  const style = refStyle === "hash" || refStyle === "key" ? refStyle : isNumeric(key) ? "hash" : "key";
  if (!key) return String(item.ref || "").trim();
  return style === "hash" ? `#${key}` : key;
}

/** Single-line, control-free, backtick-free, 80-char title (R6: injection safety). */
export function sanitizeTitle(value                           )         {
  return String(value || "")
    .replace(/[\u0000-\u001f\u007f]/g, " ")
    .replace(/`/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 80)
    .trim();
}

/** Variable whitelist available inside `rule.template` (server templates are richer; the hook only knows these). */
export function commitTemplateVars(item            , refStyle         )                         {
  const vars                         = {};
  const put = (k        , v         )       => {
    vars[k] = sanitizeTitle(v === undefined || v === null ? "" : String(v));
  };
  const key = String(item.key || "").trim() || String((item                   ).id || "").trim();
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
export function expandCommitTemplate(template        , vars                        )         {
  return String(template || "").replace(/\{(\w+)\}/g, (_m, key        ) => vars[key] ?? "");
}

/* ───────────────────────────── satisfaction (C3) ───────────────────────────── */

function escapeRegExp(s        )         {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function compilePattern(pattern        )                {
  const p = String(pattern || "").trim() || DEFAULT_COMMIT_PATTERN;
  try {
    return new RegExp(p); // fresh per call: no lastIndex state even for /g patterns
  } catch {
    return null;
  }
}

/** First line that has non-whitespace content. */
export function firstSubjectLine(message        )         {
  for (const line of String(message || "").split("\n")) {
    if (line.trim()) return line;
  }
  return "";
}

/** `ref` surrounded by whitespace / line boundaries (never inside a word). */
export function lineHasRef(line        , ref        )          {
  const r = String(ref || "").trim();
  if (!r) return false;
  return new RegExp(`(?:^|\\s)${escapeRegExp(r)}(?:$|\\s)`).test(line);
}

/** Whether the trailing trailer block contains a line `<key>: … <ref> …`. */
export function trailerHasRef(message        , trailerKey        , refs          )          {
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
export function isSatisfied(message        , rule            , items              )          {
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

export function resolveLayout(layout                                   , itemCount        )                                          {
  if (layout === "inline" || layout === "lines" || layout === "refs" || layout === "trailer") return layout;
  return itemCount > 1 ? "lines" : "inline"; // auto (default)
}

/** Bare refs (no template) — the `refs` layout and the trailer line use these. */
export function bareRefs(items              , refStyle         )           {
  return items.map((i) => refFor(i, refStyle)).filter(Boolean);
}

/**
 * Minimal rule shape the message renderers read. Drafts from the editor may
 * still carry a raw layout string, so `resolveLayout` accepts both.
 */
                          
                   
                                 
                      
  

/**
 * Per-item rendered lines for the `lines` layout: each item on its own line,
 * template decides what a line contains.
 */
export function renderLines(items              , rule            , refStyle         )           {
  return items
    .map((item) => expandCommitTemplate(rule.template, commitTemplateVars(item, refStyle)).trim())
    .filter(Boolean);
}

/** The leading block for inline/lines/refs layouts ("" for trailer). */
export function renderHeader(items              , rule            , refStyle         )         {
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
export function renderTrailerLine(items              , rule            , refStyle         )         {
  const key = (rule.trailerKey || "Refs").trim();
  return `${key}: ${bareRefs(items, refStyle).join(" ")}`.trimEnd();
}

/** Placeholder item for the rule editor's examples when nothing is bound. */
export const SAMPLE_POLICY_ITEM             = {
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
export function exampleLines(rule            , items              , refStyle         )           {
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
export function exampleCommitMessage(rule            , items              , subject = "fix: sample subject", refStyle         )         {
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
export function mergeTrailer(message        , trailerKey        , refs          )         {
  const key = (trailerKey || "Refs").trim();
  const cleanRefs           = [];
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
  const looksTrailer = (l        )          => {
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
  const existing           = [];
  if (keyIdx >= 0) {
    const m = block[keyIdx].trim().match(keyRe) ;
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
function firstLineOf(message        )         {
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
export function isExempted(message        , rule            )          {
  const first = firstLineOf(message);
  if (!first) return false;
  if (rule.allowAutoCommits !== false && /^(Merge |Revert )/.test(first)) return true;
  for (const prefix of rule.allowPrefixes || []) {
    const p = String(prefix || "").trim();
    if (p && first.startsWith(p)) return true;
  }
  return false;
}

export function applyCommitPolicy(input            )              {
  const { message, items, source, hasSession } = input;
  const rule = input.rule && typeof input.rule === "object" ? input.rule : null;
  const resolvedFrom = input.resolvedFrom;
  const base              = { message, changed: false, blocked: false, ...(resolvedFrom ? { resolvedFrom } : {}) };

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

                                 
              
                   
 

const MODES               = ["off", "warn", "require"];
const LAYOUTS                 = ["auto", "inline", "lines", "refs", "trailer"];

export function validateRule(rule                                        )                 {
  const errors           = [];
  if (!rule || typeof rule !== "object") return { ok: false, errors: ["rule is required"] };
  if (rule.mode !== undefined && !MODES.includes(rule.mode)) errors.push(`mode must be one of ${MODES.join("/")}`);
  if (rule.layout !== undefined && !LAYOUTS.includes(rule.layout)) errors.push(`layout must be one of ${LAYOUTS.join("/")}`);
  const template = String(rule.template ?? DEFAULT_COMMIT_RULE.template);
  if (template.length > 200) errors.push("template is too long (max 200)");
  for (const m of String(template).matchAll(/\{(\w+)\}/g)) {
    if (!(COMMIT_TEMPLATE_VARS                     ).includes(m[1])) errors.push(`unknown template variable {${m[1]}}`);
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

                             
                                                                                         
                  
                                                                                      
                      
                                                             
                                      
     
                                                                              
                                                                          
                                                                       
     
                                           
 

/**
 * Ordered scope list: ① target repo → ② session meta project (gated) →
 * ③ nearest registered ancestor (deepest root wins; session chain first, then
 * the repo chain) → caller falls back to the built-in default when empty.
 */
export function buildRuleChain(input            )           {
  const chain           = [];
  const push = (scope                    )       => {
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

function normalizeScope(p        )         {
  let s = String(p || "").trim();
  if (!s) return "";
  // Linear trim of trailing separators (an anchored /[\\/]+$/ backtracks quadratically).
  let end = s.length;
  while (end > 0 && (s[end - 1] === "/" || s[end - 1] === "\\")) end -= 1;
  s = s.slice(0, end);
  try {
    // Path normalization without importing node:path (keeps the runner standalone-friendly).
    const parts = s.split(/[\\/]/);
    const out           = [];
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

function parentScope(p        )         {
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
export function encodeScopePath(scope        )         {
  return String(scope || "")
    .replace(/[/\\:]/g, "-")
    .replace(/[^A-Za-z0-9._\-]/g, "-");
}

/** Stable 8-hex suffix used when two scopes encode to the same filename. */
export function scopeSuffix(scope        )         {
  return createHash("sha1").update(String(scope || "")).digest("hex").slice(0, 8);
}

/** File-name candidates for a scope: plain first, then the disambiguated form. */
export function scopeFileCandidates(scope        )           {
  const base = encodeScopePath(scope);
  return [`${base}.json`, `${base}-${scopeSuffix(scope)}.json`];
}

/** Session id → filename (ids are already safe; still sanitize defensively). */
export function encodeSessionId(sessionId        )         {
  return String(sessionId || "").replace(/[^A-Za-z0-9._-]/g, "-");
}
/* ───────────────────────── runner glue (hand-written; generated file) ───────────────────────── */

const POLICY_VERSION = "v2";
const RUNNER_MARKER = "aiti-commit-workitem-hook";

function runnerReadJson(file) {
  try {
    return JSON.parse(fsRead(file, "utf8"));
  } catch {
    return null;
  }
}

/** Rule lookup by scope file candidates (plain name, then the sha1-suffixed form). */
function runnerReadRuleAt(store, scope) {
  for (const name of scopeFileCandidates(scope)) {
    const data = runnerReadJson(store + "/commit-policy/rules/" + name);
    if (data && data.scope === scope && data.rule && typeof data.rule === "object") {
      return { rule: data.rule, scope };
    }
  }
  return null;
}

function runnerScopeExistsAt(store, scope) {
  for (const name of scopeFileCandidates(scope)) {
    if (fsExists(store + "/commit-policy/rules/" + name)) return true;
  }
  return false;
}

function runnerStateStore(store) {
  return process.env.AITI_COMMIT_STORE_STATE || DEFAULT_STORE_STATE || (store + "/state");
}

function runnerReadSessionBinding(store, sessionId) {
  if (!sessionId) return null;
  const data = runnerReadJson(runnerStateStore(store) + "/commit-policy/sessions/" + encodeSessionId(sessionId) + ".json");
  if (!data || !Array.isArray(data.items)) return null;
  return {
    cwd: typeof data.cwd === "string" ? data.cwd : "",
    items: data.items.filter((i) => i && typeof i.ref === "string" && i.ref),
    repos: Array.isArray(data.repos) ? data.repos : [],
  };
}

/** Managed-repo gate data (§6.1 ②): project watch mirror ∪ this session's repos. */
function runnerIsManaged(store, repoKey, metaRoot, sessionRepos) {
  const key = String(repoKey || "");
  if (Array.isArray(sessionRepos) && sessionRepos.some((r) => String(r) === key)) return true;
  if (!metaRoot) return false;
  const stateStore = runnerStateStore(store);
  for (const name of scopeFileCandidates(metaRoot)) {
    const project = runnerReadJson(stateStore + "/commit-policy/projects/" + name);
    if (project && project.meta === metaRoot && Array.isArray(project.repos)) {
      if (project.repos.some((r) => String(r) === key)) return true;
    }
  }
  return false;
}

function runnerGitCommonDir() {
  try {
    const raw = String(execSyncFile("git", ["rev-parse", "--git-common-dir"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }) || "").trim();
    if (!raw) return "";
    // resolve relative results (", .git") against the hook's cwd (repo root)
    return pathResolve(process.cwd(), raw);
  } catch {
    return "";
  }
}

function runnerDirname(p) {
  const s = String(p || "");
  const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\"));
  if (idx <= 0) return s.startsWith("/") ? "/" : s;
  return s.slice(0, idx);
}

/** Resolve the rule chain for one commit; returns the first matching rule scope. */
function runnerResolveRule(store, sessionBinding) {
  const common = runnerGitCommonDir();
  const repoKey = common ? runnerDirname(common) : "";
  if (!repoKey) return null;
  const sessionCwd = sessionBinding?.cwd || "";
  const chain = buildRuleChain({
    repoKey,
    sessionCwd,
    hasRule: (scope) => runnerScopeExistsAt(store, scope),
    isManaged: (target) => runnerIsManaged(store, target, sessionCwd, sessionBinding?.repos || []),
  });
  for (const scope of chain) {
    const hit = runnerReadRuleAt(store, scope);
    if (hit) return hit;
  }
  return null;
}

function runnerStderr(msg) {
  try {
    process.stderr.write(msg + "\n");
  } catch { /* closing stderr must never break a commit */ }
}

/**
 * Entry. argv = [node, runner, "v2", messageFile, source?, sha?]
 *      or  argv = [node, runner, "check", "v2", messageFile, source?, sha?]
 * ("check" = post-order re-check: evaluate only; writes back only when rule.reinsert).
 * Exit codes: 0 pass, 1 require-block; any unexpected error fails OPEN.
 */
export function runnerMain(argv) {
  const mode = argv[2] === "check" ? "check" : "enforce";
  const base = mode === "check" ? 3 : 2;
  const ver = argv[base];
  const messageFile = argv[base + 1];
  const source = argv[base + 2] || "message";
  if (ver && ver !== POLICY_VERSION) return 0;
  const store = process.env.AITI_COMMIT_STORE || DEFAULT_STORE;
  if (!store || !fsExists(store + "/commit-policy")) return 0;
  if (!messageFile) return 0;

  let message;
  try {
    message = fsRead(messageFile, "utf8");
  } catch {
    return 0;
  }
  const sessionId = process.env.AITI_SESSION_ID || "";
  const binding = runnerReadSessionBinding(store, sessionId);
  const hit = runnerResolveRule(store, binding);
  if (!hit) return 0;

  const rule = { ...DEFAULT_COMMIT_RULE, ...hit.rule };
  const items = Array.isArray(binding?.items) ? binding.items : [];

  if (mode === "check") {
    // Post-order re-check: evaluate the FINAL message only. Inject nothing unless
    // rule.reinsert asks for the refs to be put back after a chained rewrite.
    const satisfied = isSatisfied(message, rule, items);
    if (!satisfied && rule.reinsert === true) {
      const re = applyCommitPolicy({ message, rule: { ...rule, mode: "warn" }, items, source, hasSession: Boolean(sessionId) });
      if (re.changed) {
        try {
          fsWrite(messageFile, re.message.endsWith("\n") ? re.message : re.message + "\n");
        } catch { /* read-only fs: the commit itself will surface it */ }
      }
    }
    const enforce = rule.mode === "require" && (Boolean(sessionId) || rule.requireNeedsSession === false);
    if (!satisfied && enforce) {
      runnerStderr("[aiti-commit-rule] chained hook removed the work item refs — blocked by commit rule (require)");
      return 1;
    }
    return 0;
  }

  const result = applyCommitPolicy({ message, rule, items, source, hasSession: Boolean(sessionId) });

  if (result.changed) {
    try {
      fsWrite(messageFile, result.message.endsWith("\n") ? result.message : result.message + "\n");
    } catch {
      return 0; // fail-open: an unwritable message file must not break the commit
    }
  }

  if (result.blocked) {
    runnerStderr("[aiti-commit-rule] " + (result.reason || "blocked by commit rule (require)"));
    return 1;
  }
  if (process.env.AITI_COMMIT_VERBOSE === "1" && (result.changed || result.note || result.reason)) {
    const parts = [];
    if (result.changed) parts.push("injected work item refs (rule from " + hit.scope + ")");
    if (result.note) parts.push(result.note);
    if (result.reason) parts.push(result.reason);
    runnerStderr("[aiti-commit-rule] " + parts.join("; "));
  }
  return 0;
}

const isMain = process.argv[1] && import.meta.url === pathToUrl(process.argv[1]).href;
if (isMain) {
  let code = 0;
  try {
    code = runnerMain(process.argv);
  } catch (e) {
    // Any unexpected runner error must fail OPEN (R4): log and pass.
    try {
      process.stderr.write("[aiti-commit-rule] runner error (pass): " + (e?.message || e) + "\n");
    } catch { /* ignore */ }
    code = 0;
  }
  process.exit(code);
}

/* ───────────────────── consistency-test exports (same vectors as _shared) ───────────────────── */

const applyPolicy = applyCommitPolicy;
export { applyPolicy, POLICY_VERSION, RUNNER_MARKER };
