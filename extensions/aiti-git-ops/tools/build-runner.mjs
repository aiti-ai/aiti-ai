#!/usr/bin/env node
/**
 * build-runner.mjs — generate extensions/aiti-git-ops/hook/commit-msg.mjs from
 * extensions/_shared/commit-policy.ts.
 *
 * The git hook must run on a bare `node <file>` with zero package imports, so it
 * cannot import the TS shared module directly. Instead the runner is GENERATED:
 * the shared pure core is type-stripped (node:module stripTypeScriptTypes) and
 * inlined ahead of the runner glue. Semantics can therefore never drift —
 * tests/commit-policy-consistency.test.mjs runs the same vectors through both
 * modules and asserts identical results.
 *
 * The generated file is committed to git (deploy copies it alongside the rest of
 * the extension). Re-run after touching _shared/commit-policy.ts:
 *
 *   node extensions/aiti-git-ops/tools/build-runner.mjs
 *
 * The default store is substituted by commit-hook.ts at install time (the file on
 * disk in the repo carries a neutral placeholder so no machine path leaks).
 */
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { stripTypeScriptTypes } from "node:module";

const repo = resolve(import.meta.dirname, "..", "..");
const shared = join(repo, "_shared", "commit-policy.ts");
const out = join(repo, "aiti-git-ops", "hook", "commit-msg.mjs");
export const STORE_PLACEHOLDER = "@@AITI_COMMIT_STORE@@";
export const STORE_STATE_PLACEHOLDER = "@@AITI_COMMIT_STORE_STATE@@";
export const NODE_FALLBACK_PLACEHOLDER = "@@AITI_NODE_FALLBACK@@";

const sharedTs = readFileSync(shared, "utf8");
let core;
try {
  core = stripTypeScriptTypes(sharedTs, { mode: "strip" });
} catch (e) {
  console.error(`[build-runner] type stripping failed: ${e?.message || e}`);
  process.exit(1);
}
if (!core.includes('from "node:crypto"')) {
  console.error("[build-runner] shared source no longer imports node:crypto — update the generator");
  process.exit(1);
}

const glue = `/* ───────────────────────── runner glue (hand-written; generated file) ───────────────────────── */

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
  const idx = Math.max(s.lastIndexOf("/"), s.lastIndexOf("\\\\"));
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
    process.stderr.write(msg + "\\n");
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
          fsWrite(messageFile, re.message.endsWith("\\n") ? re.message : re.message + "\\n");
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
      fsWrite(messageFile, result.message.endsWith("\\n") ? result.message : result.message + "\\n");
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
      process.stderr.write("[aiti-commit-rule] runner error (pass): " + (e?.message || e) + "\\n");
    } catch { /* ignore */ }
    code = 0;
  }
  process.exit(code);
}

/* ───────────────────── consistency-test exports (same vectors as _shared) ───────────────────── */

const applyPolicy = applyCommitPolicy;
export { applyPolicy, POLICY_VERSION, RUNNER_MARKER };
`;

const preamble = `#!/usr/bin/env node
/**
 * aiti-commit-workitem-hook runner — GENERATED FILE, DO NOT EDIT.
 * Source: extensions/_shared/commit-policy.ts + tools/build-runner.mjs glue.
 * Marker version: v2. Install path: <git-common-dir>/aiti/commit-msg.mjs.
 *
 * Protocol: node commit-msg.mjs v2 <messageFile> [source] [sha]
 *           node commit-msg.mjs check v2 <messageFile> [source] [sha]
 * Store: embedded below (${STORE_PLACEHOLDER} substituted at install time),
 *        overridable at runtime with AITI_COMMIT_STORE.
 * Session: AITI_SESSION_ID (empty → never inject, never block — C4).
 * Fail-open: every unexpected error exits 0; exit 1 means "require blocked".
 */
import { readFileSync as fsRead, writeFileSync as fsWrite, existsSync as fsExists } from "node:fs";
import { execFileSync as execSyncFile } from "node:child_process";
import { pathToFileURL as pathToUrl } from "node:url";
import { resolve as pathResolve } from "node:path";
const DEFAULT_STORE = "${STORE_PLACEHOLDER}"; // rules (config layer)
const DEFAULT_STORE_STATE = "${STORE_STATE_PLACEHOLDER}"; // sessions/projects/pending (state layer; sibling of config in the host layout)
`;

const full = preamble + core + glue;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, full.replace(/\n{4,}/g, "\n\n\n"));
console.log(`[build-runner] wrote ${out} (${full.length} bytes)`);
