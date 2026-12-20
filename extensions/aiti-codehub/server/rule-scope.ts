/**
 * Rule scope resolution (plan §6.1, rev 5.5): repo root / rule key (worktrees
 * fold into the main repo) and the four-tier chain
 * ① target repo → ② session meta project (managed gate) → ③ deepest registered
 * ancestor → ④ built-in default. The chain is computed live from the rule store
 * — never pre-stored (A store, §5.8).
 */
import { execFile } from "node:child_process";
import { isAbsolute, resolve } from "node:path";
import {
  buildRuleChain,
  DEFAULT_COMMIT_RULE,
  type CommitRule,
} from "@aiti-ai/ext-shared/commit-policy";
import { readRule, ruleExists, isManagedRepo } from "./commit-policy-store.ts";

function git(cwd: string, args: string[]): Promise<string | null> {
  return new Promise((resolveP) => {
    execFile("git", args, { cwd, timeout: 5000, encoding: "utf8" }, (err, stdout) => {
      resolveP(err ? null : String(stdout || "").trim() || null);
    });
  });
}

export async function repoRootOf(cwd: string): Promise<string | null> {
  if (!cwd) return null;
  return (await git(cwd, ["rev-parse", "--show-toplevel"])) || null;
}

/** Rule key: git-common-dir parent (worktree ≡ main repo), falling back to the root. */
export async function ruleKeyOf(cwd: string): Promise<string | null> {
  if (!cwd) return null;
  const common = await git(cwd, ["rev-parse", "--git-common-dir"]);
  if (common) {
    const abs = isAbsolute(common) ? common : resolve(cwd, common);
    const cut = Math.max(abs.lastIndexOf("/"), abs.lastIndexOf("\\"));
    const parent = cut > 0 ? abs.slice(0, cut) : abs.startsWith("/") ? "/" : "";
    if (parent && parent !== abs) return parent;
  }
  return repoRootOf(cwd);
}

export interface ResolvedScope {
  /** First matching scope in the chain (empty → built-in default). */
  scope: string | null;
  /** Ordered scopes carrying a rule (already filtered by existence). */
  chain: string[];
  rule: CommitRule | null;
  resolvedFrom: string;
  kind: "repo" | "meta" | "workspace" | "default";
}

export interface ResolveScopeInput {
  /** Target repo rule key (ruleKeyOf). */
  repoKey: string | null;
  /** Session cwd (the meta project the session works in). */
  sessionCwd?: string;
  /** Session id (managed-gate fallback list + probe source). */
  sessionId?: string;
}

export async function resolveScope(input: ResolveScopeInput): Promise<ResolvedScope> {
  const repoKey = input.repoKey || "";
  const sessionCwd = input.sessionCwd || "";
  const chain = buildRuleChain({
    repoKey,
    sessionCwd,
    hasRule: (s) => ruleExists(s),
    isManaged: (target) => isManagedRepo(target, sessionCwd, input.sessionId),
  });
  for (const scope of chain) {
    const file = readRule(scope);
    if (file) {
      return {
        scope,
        chain,
        rule: file.rule,
        resolvedFrom: scope,
        kind: file.kind === "workspace" ? "workspace" : file.kind,
      };
    }
  }
  return { scope: null, chain, rule: null, resolvedFrom: "default", kind: "default" };
}

/** The rule that actually governs a commit (resolved or built-in default). */
export async function effectiveRule(input: ResolveScopeInput): Promise<ResolvedScope> {
  const r = await resolveScope(input);
  return { ...r, rule: r.rule ?? DEFAULT_COMMIT_RULE };
}
