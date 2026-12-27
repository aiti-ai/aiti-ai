/**
 * Commit-policy services (plan §7.2 runtime row) — the in-process face shared
 * with REST:
 *
 *   aiti-codehub.commitPolicy       prepare / preview / validate / getRule / setRule / resolve
 *   aiti-codehub.sessionWorkitems   get / bind / unbind / reorder / touchRepo
 *   aiti-codehub.projectSettings    aggregate (watch list + hook states + rule + pending)
 *
 * prepare (mutating prefill) and validate (read-only, final check before the
 * commit button fires) are deliberately separate (rev 5.5 #3): validate must
 * never re-inject a ref the user deliberately deleted. Hook states are read
 * through the aiti-git-ops.api service (soft dependency; cross-extension calls
 * go through ctx.services only).
 */
import {
  applyCommitPolicy,
  DEFAULT_COMMIT_RULE,
  isSatisfied,
  type CommitRule,
  type PolicyItem,
} from "@aiti-ai/ext-shared/commit-policy";
import { readSession, readPendingRepos, clearPendingRepos, touchSessionRepo, isManagedRepo } from "./commit-policy-store.ts";
import { effectiveRule, repoRootOf, ruleKeyOf } from "./rule-scope.ts";
import { watchList, watchAdd } from "./watch-repos.ts";
import * as workitems from "./session-workitems.ts";
import { getRule, saveRule } from "./commit-rule.ts";
import { getServices } from "./runtime.ts";

interface GitOpsApi {
  hookStatus?: (cwd: string) => Promise<unknown>;
}

function gitOpsApi(): GitOpsApi | null {
  const svc = getServices()?.get?.("aiti-git-ops.api") as GitOpsApi | undefined;
  return svc && typeof svc === "object" ? svc : null;
}

export function provideCommitPolicyServices(services: { provide?: (key: string, impl: unknown) => (() => void) | void } | null | undefined): void {
  if (!services?.provide) return;
  try { services.provide("aiti-codehub.commitPolicy", createCommitPolicyApi()); } catch { /* services absent */ }
  try { services.provide("aiti-codehub.sessionWorkitems", createSessionWorkitemsApi()); } catch { /* services absent */ }
  try { services.provide("aiti-codehub.projectSettings", createProjectSettingsApi()); } catch { /* services absent */ }
}

/** Session-workitems service face. */
export function createSessionWorkitemsApi() {
  return {
    get: (sessionId: string) => workitems.getBinding(sessionId),
    bind: (sessionId: string, cwd: string, snapshots: Record<string, unknown>[]) => workitems.bindItems(sessionId, cwd, snapshots),
    unbind: (sessionId: string, refs: string[]) => workitems.unbindItem(sessionId, Array.isArray(refs) ? refs : [String(refs)]),
    reorder: (sessionId: string, refs: string[]) => workitems.reorderItems(sessionId, refs),
    touchRepo: (sessionId: string, repoKey: string) => workitems.touchRepo(sessionId, repoKey),
    maxItems: workitems.MAX_SESSION_ITEMS,
  };
}

/** commitPolicy service face (also consumed directly by REST). */
export function createCommitPolicyApi() {
  const resolveFor = async (input: { cwd?: string; sessionId?: string }) => {
    const repoKey = input.cwd ? await ruleKeyOf(input.cwd) : null;
    const binding = input.sessionId ? readSession(input.sessionId) : null;
    const resolved = await effectiveRule({ repoKey, sessionCwd: binding?.cwd || "", sessionId: input.sessionId });
    return { repoKey, binding, resolved };
  };

  const policyInput = async (input: { cwd?: string; sessionId?: string; message?: string; source?: string }) => {
    const { repoKey, binding, resolved } = await resolveFor(input);
    const items = (binding?.items as PolicyItem[]) || [];
    const rule = resolved.rule ?? DEFAULT_COMMIT_RULE;
    const result = applyCommitPolicy({
      message: String(input.message ?? ""),
      rule,
      items,
      source: input.source,
      hasSession: Boolean(input.sessionId),
    });
    return { repoKey, binding, resolved, items, rule, result };
  };

  return {
    /** Prefill: inject refs into the message (mutating, idempotent, C3). */
    prepare: async (input: { cwd?: string; sessionId?: string; message?: string; source?: string }) => {
      // App-in commits always satisfy the managed gate (R30): record the repo BEFORE
      // resolving, so the very first app-in commit in a repo already passes the gate.
      const repoKey = input.cwd ? await ruleKeyOf(input.cwd) : null;
      if (input.sessionId && repoKey) touchSessionRepo(input.sessionId, repoKey);
      const { binding, result, rule, items, resolved } = await policyInput(input);
      // Best effort: also carry the repo into the trace watch list (origin=session).
      if (input.sessionId && repoKey) {
        const root = await repoRootOf(String(input.cwd || ""));
        if (root) void watchAdd(binding?.cwd || String(input.cwd || ""), root);
      }
      return { ...result, rule, items, resolvedFrom: resolved.resolvedFrom, chain: resolved.chain, repoKey };
    },
    /** Read-only evaluation of a final message (never re-injects). */
    validate: async (input: { cwd?: string; sessionId?: string; message?: string; source?: string }) => {
      const { resolved, items, rule } = await policyInput(input);
      const message = String(input.message ?? "");
      if (!rule.enabled || rule.mode === "off") {
        return { ok: true, blocked: false, reason: undefined, rule, resolvedFrom: resolved.resolvedFrom, items };
      }
      const satisfied = isSatisfied(message, rule, items);
      if (satisfied) return { ok: true, blocked: false, reason: undefined, rule, resolvedFrom: resolved.resolvedFrom, items };
      const enforced = rule.mode === "require" && (Boolean(input.sessionId) || rule.requireNeedsSession === false);
      const reason = items.length
        ? "commit rule: first line does not satisfy the configured pattern"
        : "commit rule: no work item bound to this session";
      return { ok: !enforced, blocked: enforced, reason, rule, resolvedFrom: resolved.resolvedFrom, items };
    },
    /** Preview: same injection math as prepare, without the bookkeeping. */
    preview: async (input: { cwd?: string; sessionId?: string; message?: string; source?: string }) => {
      const { result, rule, items, resolved } = await policyInput(input);
      return { ...result, rule, items, resolvedFrom: resolved.resolvedFrom };
    },
    resolve: async (input: { cwd?: string; sessionId?: string }) => {
      const { resolved, repoKey, binding } = await resolveFor(input);
      return {
        repoKey,
        resolvedFrom: resolved.resolvedFrom,
        chain: resolved.chain,
        kind: resolved.kind,
        rule: resolved.rule ?? DEFAULT_COMMIT_RULE,
        items: (binding?.items as PolicyItem[]) || [],
        hasSession: Boolean(input.sessionId),
      };
    },
    getRule: async (input: { scope?: string }) => (input.scope ? getRule(String(input.scope)) : null),
    setRule: async (input: { scope?: string; kind?: "repo" | "meta" | "workspace"; rule?: Partial<CommitRule> }) => {
      const saved = saveRule(String(input.scope || ""), (input.kind || "repo") as "repo" | "meta" | "workspace", input.rule || {});
      return { ok: true, saved };
    },
  };
}

/** projectSettings service face (also consumed directly by REST). */
export function createProjectSettingsApi() {
  return {
    aggregate: (input: { cwd?: string; sessionId?: string }) => aggregateProjectSettings(input),
    confirmPending: (repoKeys: string[]) => {
      clearPendingRepos(repoKeys);
      return { ok: true };
    },
    pending: () => readPendingRepos(),
  };
}

/** Project-settings aggregation (§9.4): one payload for the settings dialog. */
async function aggregateProjectSettings(input: { cwd?: string; sessionId?: string }) {
  const cwd = String(input.cwd || "");
  const sessionId = input.sessionId || "";
  const repoKey = cwd ? await ruleKeyOf(cwd) : null;
  const binding = sessionId ? readSession(sessionId) : null;
  const resolved = await effectiveRule({ repoKey, sessionCwd: binding?.cwd || "", sessionId });
  const watch = watchList(binding?.cwd || cwd);
  const gitOps = gitOpsApi();
  const hooks: Array<{ path: string; repoRoot: string | null; status: unknown; trackedOnly: boolean }> = [];
  for (const repo of watch.repos.slice(0, 30)) {
    const target = repo.repoRoot || repo.path;
    let status: unknown = null;
    if (gitOps?.hookStatus) {
      try { status = await gitOps.hookStatus(target); } catch { status = null; }
    }
    hooks.push({ path: repo.path, repoRoot: repo.repoRoot, status, trackedOnly: !repo.repoRoot });
  }
  return {
    cwd,
    repoKey,
    watch: { available: watch.available, reason: watch.reason, repos: watch.repos },
    hooks,
    rule: {
      resolvedFrom: resolved.resolvedFrom,
      chain: resolved.chain,
      kind: resolved.kind,
      rule: resolved.rule ?? DEFAULT_COMMIT_RULE,
    },
    pending: readPendingRepos().filter((p) => !isManagedRepo(p.repo, binding?.cwd || cwd, sessionId)),
    session: sessionId
      ? { sessionId, items: (binding?.items as PolicyItem[]) || [], repos: binding?.repos || [] }
      : null,
    hasSession: Boolean(sessionId),
  };
}
