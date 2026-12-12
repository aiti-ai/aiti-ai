/**
 * Commit-policy storage (plan §4/§5.1, rev 9). Store root = this extension's dirs:
 *   config: <configDir>/commit-policy/rules/<scope>.json   (backup scope)
 *   state:  <stateDir>/commit-policy/{sessions,projects,pending.jsonl,hooks.json}
 * All writes are atomic with a content-hash short circuit; no cross-repo fan-out
 * (option A: the hook reads this store live, so a save takes effect on the next commit).
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, renameSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { extDir } from "@aiti-ai/ext-shared/paths";
import {
  encodeSessionId,
  scopeFileCandidates,
  encodeScopePath,
  type CommitRule,
} from "@aiti-ai/ext-shared/commit-policy";

export interface PolicyDirs {
  configDir: string;
  stateDir: string;
  rulesDir: string;
  sessionsDir: string;
  projectsDir: string;
  pendingFile: string;
  hooksFile: string;
}

/**
 * The dirs live on the extension-private globalThis slot, NOT a module variable:
 * under the host's jiti loader the same file can be instantiated more than once
 * (two import chains → two module records), and a module-level singleton then
 * splits — one instance writes with the initialized dirs while another reads
 * with the env fallback. One realm-wide slot makes every instance agree.
 * (Extension-private: no cross-extension traffic, so the DI global rule —
 * which bans `globalThis.__<extId>*` as a cross-extension channel — is intact.)
 */
const GLOBALS = globalThis as { __aitiCodehubCommitPolicyDirs?: PolicyDirs };

export function initCommitPolicyDirs(configDir: string, stateDir: string): PolicyDirs {
  const d: PolicyDirs = {
    configDir,
    stateDir,
    rulesDir: join(configDir, "commit-policy", "rules"),
    sessionsDir: join(stateDir, "commit-policy", "sessions"),
    projectsDir: join(stateDir, "commit-policy", "projects"),
    pendingFile: join(stateDir, "commit-policy", "pending.jsonl"),
    hooksFile: join(stateDir, "commit-policy", "hooks.json"),
  };
  GLOBALS.__aitiCodehubCommitPolicyDirs = d;
  return d;
}

export function policyDirs(): PolicyDirs {
  return GLOBALS.__aitiCodehubCommitPolicyDirs
    ?? initCommitPolicyDirs(extDir("aiti-codehub").config, extDir("aiti-codehub").state);
}

/* ───────────────────────── atomic write + hash short circuit ───────────────────────── */

function contentHash(text: string): string {
  return createHash("sha1").update(text).digest("hex");
}

export function atomicWriteWithHash(file: string, text: string): "written" | "unchanged" {
  mkdirSync(join(file, ".."), { recursive: true });
  if (existsSync(file)) {
    try {
      if (contentHash(readFileSync(file, "utf8")) === contentHash(text)) return "unchanged";
    } catch { /* unreadable → rewrite */ }
  }
  const tmp = `${file}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  writeFileSync(tmp, text);
  try {
    renameSync(tmp, file);
  } catch {
    rmSync(tmp, { force: true });
    throw new Error(`cannot write ${file}`);
  }
  return "written";
}

function readJson<T>(file: string): T | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as T;
  } catch {
    return null;
  }
}

/* ───────────────────────── rules (one file per scope, §4.1) ───────────────────────── */

export interface RuleFile {
  version: 1;
  scope: string;
  kind: "repo" | "meta" | "workspace";
  ruleKey: string;
  rule: CommitRule;
  updatedAt: number;
}

export function readRule(scope: string): RuleFile | null {
  for (const name of scopeFileCandidates(scope)) {
    const data = readJson<RuleFile>(join(policyDirs().rulesDir, name));
    if (data && data.scope === scope && data.rule && typeof data.rule === "object") return data;
  }
  return null;
}

export function ruleExists(scope: string): boolean {
  return readRule(scope) !== null;
}

export function writeRule(scope: string, kind: RuleFile["kind"], rule: CommitRule): RuleFile {
  // Prefer the plain name; keep the suffixed alias when the plain slot is taken by another scope.
  const base = encodeScopePath(scope);
  let name = `${base}.json`;
  const existing = readJson<RuleFile>(join(policyDirs().rulesDir, name));
  if (existing && existing.scope !== scope) name = `${base}-${createHash("sha1").update(scope).digest("hex").slice(0, 8)}.json`;
  // Business-level short circuit: identical rule content → keep the file (and its
  // updatedAt) untouched. A naive write would defeat the hash short circuit because
  // updatedAt changes on every save.
  const current = readJson<RuleFile>(join(policyDirs().rulesDir, name));
  if (current && current.scope === scope && current.kind === kind && JSON.stringify(current.rule) === JSON.stringify(rule)) {
    return current;
  }
  const clean: RuleFile = {
    version: 1,
    scope,
    kind,
    ruleKey: scope,
    rule,
    updatedAt: Date.now(),
  };
  atomicWriteWithHash(join(policyDirs().rulesDir, name), JSON.stringify(clean, null, 2) + "\n");
  return clean;
}

export function deleteRule(scope: string): boolean {
  let removed = false;
  for (const name of scopeFileCandidates(scope)) {
    const file = join(policyDirs().rulesDir, name);
    if (existsSync(file)) {
      const data = readJson<RuleFile>(file);
      if (!data || data.scope === scope) {
        rmSync(file, { force: true });
        removed = true;
      }
    }
  }
  return removed;
}

export function listRules(): RuleFile[] {
  const dir = policyDirs().rulesDir;
  if (!existsSync(dir)) return [];
  const out: RuleFile[] = [];
  for (const name of readdirSync(dir)) {
    if (!name.endsWith(".json")) continue;
    const data = readJson<RuleFile>(join(dir, name));
    if (data && data.scope && data.rule) out.push(data);
  }
  return out.sort((a, b) => (a.scope < b.scope ? -1 : 1));
}

/* ───────────────────────── session bindings (one file per session, C5) ───────────────────────── */

export interface SessionBinding {
  version: 1;
  sessionId: string;
  cwd: string;
  items: Array<Record<string, unknown> & { ref: string }>;
  /** Repos this session has committed in through the app (managed-gate fallback, §6.1). */
  repos?: string[];
  updatedAt: number;
}

export function sessionFile(sessionId: string): string {
  return join(policyDirs().sessionsDir, `${encodeSessionId(sessionId)}.json`);
}

export function readSession(sessionId: string): SessionBinding | null {
  const data = readJson<SessionBinding>(sessionFile(sessionId));
  if (!data || data.sessionId !== sessionId || !Array.isArray(data.items)) return null;
  return data;
}

export function writeSession(binding: Omit<SessionBinding, "version" | "updatedAt">): SessionBinding | null {
  // Empty binding = no file at all (C5: only real associations persist).
  if (!binding.items.length) {
    deleteSession(binding.sessionId);
    return null;
  }
  const clean: SessionBinding = {
    version: 1,
    sessionId: binding.sessionId,
    cwd: binding.cwd,
    items: binding.items,
    ...(Array.isArray(binding.repos) && binding.repos.length ? { repos: binding.repos } : {}),
    updatedAt: Date.now(),
  };
  atomicWriteWithHash(sessionFile(binding.sessionId), JSON.stringify(clean, null, 2) + "\n");
  return clean;
}

export function deleteSession(sessionId: string): boolean {
  const file = sessionFile(sessionId);
  if (existsSync(file)) {
    rmSync(file, { force: true });
    return true;
  }
  return false;
}

/** Append a repo to the session's committed-repo list (dedup, used by the managed gate). */
export function touchSessionRepo(sessionId: string, repoKey: string): void {
  const data = readSession(sessionId);
  if (!data) return;
  const repos = new Set(data.repos || []);
  if (repos.has(repoKey)) return;
  repos.add(repoKey);
  const next = writeSession({ ...data, repos: [...repos] });
  void next;
}

/* ───────────────────────── managed projects (watch mirror, §6.1 ②) ───────────────────────── */

export interface ProjectFile {
  version: 1;
  meta: string;
  repos: string[];
  updatedAt: number;
}

function projectFile(metaRoot: string): string {
  const base = encodeScopePath(metaRoot);
  let name = `${base}.json`;
  const existing = readJson<ProjectFile>(join(policyDirs().projectsDir, name));
  if (existing && existing.meta !== metaRoot) {
    name = `${base}-${createHash("sha1").update(metaRoot).digest("hex").slice(0, 8)}.json`;
  }
  return join(policyDirs().projectsDir, name);
}

export function readProject(metaRoot: string): ProjectFile | null {
  for (const name of scopeFileCandidates(metaRoot)) {
    const data = readJson<ProjectFile>(join(policyDirs().projectsDir, name));
    if (data && data.meta === metaRoot) return data;
  }
  return null;
}

export function writeProject(metaRoot: string, repos: string[]): ProjectFile {
  const clean: ProjectFile = { version: 1, meta: metaRoot, repos: [...new Set(repos)], updatedAt: Date.now() };
  atomicWriteWithHash(projectFile(metaRoot), JSON.stringify(clean, null, 2) + "\n");
  return clean;
}

/** Managed gate probe: watch mirror ∪ the session's committed repos (§6.1 ②). */
export function isManagedRepo(repoKey: string, metaRoot: string, sessionId?: string): boolean {
  const key = String(repoKey || "");
  if (sessionId) {
    const sess = readSession(sessionId);
    if (sess && (sess.repos || []).some((r) => String(r) === key)) return true;
  }
  const project = metaRoot ? readProject(metaRoot) : null;
  if (project && project.repos.some((r) => String(r) === key)) return true;
  return false;
}

/* ───────────────────────── pending repos (append-only jsonl, rev 9) ───────────────────────── */

export function appendPendingRepos(repoKeys: string[]): void {
  if (!repoKeys.length) return;
  const file = policyDirs().pendingFile;
  mkdirSync(join(file, ".."), { recursive: true });
  const lines = repoKeys
    .map((r) => String(r || "").trim())
    .filter(Boolean)
    .map((r) => JSON.stringify({ repo: r, at: Date.now() }));
  if (!lines.length) return;
  try {
    // append-only: concurrent hook writers never truncate each other (rev 9 §5)
    writeFileSync(file, lines.join("\n") + "\n", { flag: "a" });
  } catch { /* unwritable store: the UI will simply not see the suggestion */ }
}

export function readPendingRepos(): { repo: string; at: number }[] {
  const file = policyDirs().pendingFile;
  let raw = "";
  try {
    raw = readFileSync(file, "utf8");
  } catch {
    return [];
  }
  const seen = new Map<string, number>();
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      const o = JSON.parse(t) as { repo?: string; at?: number };
      if (o.repo) seen.set(o.repo, Number(o.at) || 0);
    } catch { /* skip broken line */ }
  }
  return [...seen.entries()]
    .map(([repo, at]) => ({ repo, at }))
    .sort((a, b) => b.at - a.at)
    .slice(0, 50); // UI truncation after dedupe
}

export function clearPendingRepos(repoKeys: string[]): void {
  const drop = new Set(repoKeys.map(String));
  const rest = readPendingRepos().filter((p) => !drop.has(p.repo));
  const file = policyDirs().pendingFile;
  if (!rest.length) {
    rmSync(file, { force: true });
    return;
  }
  atomicWriteWithHash(file, rest.map((p) => JSON.stringify({ repo: p.repo, at: p.at })).join("\n") + "\n");
}
