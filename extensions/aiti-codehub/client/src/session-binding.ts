/**
 * Session work-item binding client (plan §9.1): thin REST wrappers over
 * aiti-codehub's session-workitems / commit-policy endpoints, plus the
 * current-session lookup (pi-web.session service → sessionId + cwd).
 * The binding snapshot is the offline source of truth for commits (§4.2).
 */
import { apiUrl, currentCwd, extSvc } from "./host-shim";
import { notifyBindingChanged } from "./binding-events";
import type { PickResult } from "./workitem-picker";

export interface BoundItem {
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

export interface SessionBinding {
  sessionId: string;
  cwd: string;
  items: BoundItem[];
  repos?: string[];
  updatedAt?: number;
}

export interface CurrentSession {
  sessionId: string;
  cwd: string;
}

/** The active session (empty sessionId when no session / old host).
 *  cwd goes through currentCwd(): with no open session it still resolves the
 *  staged new-session workspace (pi-web.newSession) or the page cwd, so the
 *  commit-rule panel never posts an empty scope. */
export function currentSession(): CurrentSession {
  try {
    const snap = extSvc<{ get?(): { sessionId?: string | null; session?: { cwd?: string } | null } }>("pi-web.session")?.get?.();
    return {
      sessionId: snap?.sessionId ? String(snap.sessionId) : "",
      cwd: currentCwd(),
    };
  } catch {
    return { sessionId: "", cwd: "" };
  }
}

async function post(path: string, body: Record<string, unknown>): Promise<any> {
  const r = await fetch(apiUrl(`/api/extensions/aiti-codehub/${path}`), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json().catch(() => null);
}

export async function getBinding(sessionId: string): Promise<SessionBinding | null> {
  if (!sessionId) return null;
  try {
    const r = await fetch(apiUrl(`/api/extensions/aiti-codehub/session-workitems?sessionId=${encodeURIComponent(sessionId)}`));
    const d = await r.json();
    return (d?.binding as SessionBinding) || null;
  } catch {
    return null;
  }
}

export async function bindItems(sessionId: string, cwd: string, add: Record<string, unknown>[]): Promise<SessionBinding | null> {
  const d = await post("session-workitems", { sessionId, cwd, add });
  if (d && d.ok === false) throw new Error(String(d.error || "bind failed"));
  return d?.binding || null;
}

/** Map a picker result onto the server's binding snapshot shape. */
export function pickToSnapshot(picked: PickResult): Record<string, unknown> {
  const item = picked.item as unknown as Record<string, unknown>;
  return {
    key: String(item.key ?? item.id ?? ""),
    number: typeof item.number === "number" ? item.number : undefined,
    title: item.title,
    type: item.type,
    status: item.status,
    provider: picked.provider,
    url: item.webUrl,
    scope: item.scope,
  };
}

/** Bind every picked item at once (1 to many) and broadcast the change to the
 * other binding surfaces (composer button / session-info / binding panel). */
export async function bindPicked(sessionId: string, cwd: string, picked: PickResult[]): Promise<SessionBinding | null> {
  const binding = await bindItems(sessionId, cwd, picked.map(pickToSnapshot));
  notifyBindingChanged();
  return binding;
}

export async function unbindItems(sessionId: string, refs: string[]): Promise<SessionBinding | null> {
  const d = await post("session-workitems", { sessionId, remove: refs });
  if (d?.binding) notifyBindingChanged();
  return d?.binding || null;
}

export async function reorderItems(sessionId: string, refs: string[]): Promise<SessionBinding | null> {
  const d = await post("session-workitems", { sessionId, order: refs });
  return d?.binding || null;
}

/** Notify the store that this session committed in a repo (managed gate, §6.1). */
export async function touchRepo(sessionId: string, repoKey: string): Promise<void> {
  if (!sessionId || !repoKey) return;
  void post("session-workitems", { sessionId, touchRepo: repoKey }).catch(() => {});
}

/* ── commit rule (project property, §9.2) ── */

export interface CommitRule {
  enabled: boolean;
  mode: "off" | "warn" | "require";
  template: string;
  layout: string;
  pattern: string;
  skipSources: string[];
  allowPrefixes?: string[];
  allowAutoCommits?: boolean;
  requireNeedsSession: boolean;
  trailerKey?: string;
  reinsert?: boolean;
}

export interface ResolvedRuleInfo {
  repoKey?: string;
  resolvedFrom: string;
  chain: string[];
  kind: string;
  rule: CommitRule;
  items: BoundItem[];
  hasSession: boolean;
}

export async function resolveRule(cwd: string, sessionId: string): Promise<ResolvedRuleInfo | null> {
  const d = await post("commit-policy", { action: "resolve", cwd, sessionId });
  return d?.resolved || null;
}

export async function getRule(scope: string): Promise<CommitRule | null> {
  try {
    const r = await fetch(apiUrl(`/api/extensions/aiti-codehub/commit-rule?scope=${encodeURIComponent(scope)}`));
    const d = await r.json();
    return d?.rule?.rule || null;
  } catch {
    return null;
  }
}

export async function saveRule(scope: string, kind: "repo" | "meta" | "workspace", rule: Partial<CommitRule>): Promise<{ ok: boolean; error?: string }> {
  const d = await post("commit-rule", { scope, kind, rule });
  return d?.ok ? { ok: true } : { ok: false, error: String(d?.error || "save failed") };
}

/** Preview with the current binding (§9.2 real-time preview). */
export async function previewCommit(cwd: string, sessionId: string, message: string): Promise<any> {
  const d = await post("commit-preview", { cwd, sessionId, message });
  return d?.result || null;
}

/* ── project settings aggregation (§9.4) ── */

export interface ProjectSettings {
  cwd: string;
  repoKey?: string;
  watch: { available: boolean; reason?: string; repos: Array<{ path: string; repoRoot: string | null; origin?: string }> };
  hooks: Array<{ path: string; repoRoot: string | null; status: any; trackedOnly: boolean }>;
  rule: { resolvedFrom: string; chain: string[]; kind: string; rule: CommitRule };
  pending: Array<{ repo: string; at: number }>;
  session: { sessionId: string; items: BoundItem[]; repos: string[] } | null;
  hasSession: boolean;
}

export async function loadProjectSettings(cwd: string, sessionId: string): Promise<ProjectSettings | null> {
  // POST: local paths travel in the body, never the URL (url-filepath gate).
  const d = await post("project-settings", { cwd, sessionId });
  return d?.ok ? (d as ProjectSettings) : null;
}

/** Hook ops go through git-ops (the installer lives there, §7.3). */
async function gitOps(path: string, body: Record<string, unknown>): Promise<any> {
  const r = await fetch(apiUrl(`/api/extensions/aiti-git-ops/git/${path}`), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return r.json().catch(() => null);
}

export async function hookInstall(cwd: string, opts: { order?: "pre" | "post"; forceHooksPath?: boolean } = {}): Promise<any> {
  return gitOps("hook-install", { cwd, ...opts });
}

export async function hookUninstall(cwd: string, opts: { force?: boolean } = {}): Promise<any> {
  return gitOps("hook-uninstall", { cwd, ...opts });
}

export async function hookInstallMany(paths: string[], opts: { order?: "pre" | "post" } = {}): Promise<any> {
  return gitOps("hook-install-many", { paths, ...opts });
}

export async function hookUninstallMany(paths: string[], opts: { force?: boolean } = {}): Promise<any> {
  return gitOps("hook-uninstall-many", { paths, ...opts });
}
