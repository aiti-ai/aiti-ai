/**
 * Commit-rule CRUD + input normalization (plan §4.1 / §9.2). Default first-line
 * pattern derivation follows the bound items' ref shapes (§3.1).
 */
import {
  DEFAULT_COMMIT_RULE,
  validateRule,
  type CommitRule,
  type CommitMode,
  type CommitLayout,
} from "@aiti-ai/ext-shared/commit-policy";
import { deleteRule, listRules, readRule, writeRule } from "./commit-policy-store.ts";

const MODES: CommitMode[] = ["off", "warn", "require"];
const LAYOUTS: CommitLayout[] = ["auto", "inline", "lines", "refs", "trailer"];
const TEMPLATE_VARS = ["ref", "key", "id", "number", "title", "type", "status", "provider", "url"];

export class RuleValidationError extends Error {
  errors: string[];
  constructor(errors: string[]) {
    super("invalid commit rule: " + errors.join("; "));
    this.errors = errors;
  }
}

/** Merge a partial rule input over the defaults; throws RuleValidationError. */
export function normalizeRuleInput(input: Partial<CommitRule> | null | undefined): CommitRule {
  const raw = input && typeof input === "object" ? input : {};
  const merged: CommitRule = {
    enabled: raw.enabled === true,
    mode: MODES.includes(raw.mode as CommitMode) ? (raw.mode as CommitMode) : DEFAULT_COMMIT_RULE.mode,
    template: typeof raw.template === "string" && raw.template.trim() ? raw.template : DEFAULT_COMMIT_RULE.template,
    layout: LAYOUTS.includes(raw.layout as CommitLayout) ? (raw.layout as CommitLayout) : DEFAULT_COMMIT_RULE.layout,
    pattern: typeof raw.pattern === "string" && raw.pattern.trim() ? raw.pattern.trim() : DEFAULT_COMMIT_RULE.pattern,
    skipSources: Array.isArray(raw.skipSources) ? raw.skipSources.map(String) : [...DEFAULT_COMMIT_RULE.skipSources],
    allowPrefixes: Array.isArray(raw.allowPrefixes)
      ? raw.allowPrefixes.map((s) => String(s).trim()).filter(Boolean)
      : [],
    allowAutoCommits: raw.allowAutoCommits !== false,
    requireNeedsSession: raw.requireNeedsSession !== false,
    trailerKey: typeof raw.trailerKey === "string" && raw.trailerKey.trim() ? raw.trailerKey.trim() : DEFAULT_COMMIT_RULE.trailerKey,
    reinsert: raw.reinsert === true,
  };
  const v = validateRule(merged);
  if (!v.ok) throw new RuleValidationError(v.errors);
  return merged;
}

/** First-line pattern derived from the ref shapes of the bound items (§3.1). */
export function defaultPatternFor(refs: string[]): string {
  const hash = refs.some((r) => /^#[0-9]+$/.test(r));
  const key = refs.some((r) => /^[A-Za-z][A-Za-z0-9]*-[0-9]+$/.test(r));
  if (hash && key) return DEFAULT_COMMIT_RULE.pattern;
  if (hash) return "(^|\\s)#[0-9]+(\\s|$)";
  if (key) return "(^|\\s)[A-Za-z][A-Za-z0-9]*-[0-9]+(\\s|$)";
  return DEFAULT_COMMIT_RULE.pattern;
}

export function getRule(scope: string): { scope: string; kind: string; rule: CommitRule; updatedAt: number } | null {
  const f = readRule(scope);
  if (!f) return null;
  return { scope: f.scope, kind: f.kind, rule: f.rule, updatedAt: f.updatedAt };
}

export function saveRule(scope: string, kind: "repo" | "meta" | "workspace", rule: Partial<CommitRule>): CommitRule {
  if (!scope || typeof scope !== "string") throw new RuleValidationError(["scope is required"]);
  const clean = normalizeRuleInput(rule);
  writeRule(scope, kind, clean);
  return clean;
}

export function removeRule(scope: string): boolean {
  return deleteRule(scope);
}

export function allRules(): { scope: string; kind: string; rule: CommitRule; updatedAt: number }[] {
  return listRules().map((f) => ({ scope: f.scope, kind: f.kind, rule: f.rule, updatedAt: f.updatedAt }));
}
