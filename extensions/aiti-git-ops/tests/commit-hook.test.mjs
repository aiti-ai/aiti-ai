/**
 * commit-hook lifecycle (plan §5.2 / §10.1): install, idempotent reinstall,
 * status, uninstall, non-default hooksPath refusal, hooks registry, batch ops,
 * worktree coverage. Uses isolated temp repos + an isolated PI_WEB_DATA_DIR.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, readFileSync, rmSync, chmodSync, symlinkSync, readlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { after } from "node:test";

// Isolate the codehub store BEFORE importing commit-hook (extDir reads process.env).
const dataDir = mkdtempSync(join(tmpdir(), "cw-hook-data-"));
process.env.PI_WEB_DATA_DIR = dataDir;

const { hookInstall, hookUninstall, hookStatus, hookInstallMany, hookUninstallMany, hookRegistryList, detectCommitlint } = await import("../commit-hook.ts");

const base = mkdtempSync(join(tmpdir(), "cw-hook-repos-"));
const git = (cwd, args, opts = {}) => execFileSync("git", args, { cwd, encoding: "utf8", ...opts });
const initRepo = (name) => {
  const repo = join(base, name);
  mkdirSync(repo, { recursive: true });
  git(repo, ["init"]);
  git(repo, ["config", "user.email", "t@example.test"]);
  git(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "f.txt"), "x\n");
  git(repo, ["add", "."]);
  git(repo, ["commit", "-m", "init", "--no-verify"]);
  return repo;
};

const hookScript = (repo) => {
  const hooks = git(repo, ["rev-parse", "--git-path", "hooks"]).trim();
  return join(repo, hooks, "prepare-commit-msg");
};
const commonDir = (repo) => join(repo, git(repo, ["rev-parse", "--git-common-dir"]).trim());

test("install → status → uninstall round trip", async () => {
  const repo = initRepo("basic");
  const r = await hookInstall(repo);
  assert.ok(r.ok, r.reason);
  assert.equal(r.chained, null);
  assert.ok(existsSync(hookScript(repo)));
  assert.ok(existsSync(join(commonDir(repo), "aiti", "commit-msg.mjs")));

  const st = await hookStatus(repo);
  assert.equal(st.repo, true);
  assert.equal(st.installed, true);
  assert.equal(st.ours, true);
  assert.equal(st.defaultHooksPath, true);
  assert.equal(st.runnerVersion, "v2");

  const u = await hookUninstall(repo);
  assert.ok(u.ok, u.reason);
  assert.ok(!existsSync(hookScript(repo)));
  assert.ok(!existsSync(join(commonDir(repo), "aiti")));
  const st2 = await hookStatus(repo);
  assert.equal(st2.installed, false);
});

test("install is idempotent (no duplicate chain, refreshed script)", async () => {
  const repo = initRepo("idem");
  assert.ok((await hookInstall(repo, { order: "pre" })).ok);
  assert.ok((await hookInstall(repo, { order: "post" })).ok);
  const st = await hookStatus(repo);
  assert.equal(st.installed, true);
  assert.equal(st.chained, null); // never chained to itself
  assert.equal(st.chainOrder, "post"); // re-rendered with the new order
  assert.ok(!existsSync(join(git(repo, ["rev-parse", "--git-path", "hooks"]).trim(), "prepare-commit-msg-post-aiti")));
});

test("foreign hook is renamed and chained (pre default), uninstall restores bytes", async () => {
  const repo = initRepo("foreign");
  const foreign = "#!/bin/sh\necho foreign-ran >> " + JSON.stringify(join(base, "foreign.log")) + "\nexit 0\n";
  writeFileSync(hookScript(repo), foreign);
  chmodSync(hookScript(repo), 0o755);
  const foreignShaBefore = sha(hookScript(repo));

  const r = await hookInstall(repo);
  assert.ok(r.ok, r.reason);
  assert.equal(r.chained, "prepare-commit-msg-post-aiti");
  assert.ok(!existsSync(hookScript(repo).replace("prepare-commit-msg", "prepare-commit-msg-post-aiti-post-aiti")));
  const chainedFile = hookScript(repo).replace("prepare-commit-msg", "prepare-commit-msg-post-aiti");
  assert.ok(existsSync(chainedFile));
  assert.equal(sha(chainedFile), foreignShaBefore, "rename preserves bytes");

  const u = await hookUninstall(repo);
  assert.ok(u.ok, u.reason);
  assert.ok(!existsSync(chainedFile));
  assert.equal(sha(hookScript(repo)), foreignShaBefore, "restored hook keeps its original bytes");
});

test("uninstall refuses a modified hook unless forced (R35)", async () => {
  const repo = initRepo("modified");
  assert.ok((await hookInstall(repo)).ok);
  // simulate a user edit
  const s = hookScript(repo);
  writeFileSync(s, readFileSync(s, "utf8") + "\n# user tweak\n");
  const u = await hookUninstall(repo);
  assert.equal(u.ok, false);
  assert.equal(u.code, "modified");
  assert.ok(existsSync(s));
  const u2 = await hookUninstall(repo, { force: true });
  assert.ok(u2.ok, u2.reason);
  assert.ok(!existsSync(s));
});

test("uninstall refuses a foreign hook (marker missing)", async () => {
  const repo = initRepo("notours");
  writeFileSync(hookScript(repo), "#!/bin/sh\nexit 0\n");
  const u = await hookUninstall(repo);
  assert.equal(u.ok, false);
  assert.equal(u.code, "foreign");
  assert.ok(existsSync(hookScript(repo)));
});

test("-post-aiti without a chain record refuses install (anti-swallow)", async () => {
  const repo = initRepo("orphan");
  writeFileSync(hookScript(repo).replace("prepare-commit-msg", "prepare-commit-msg-post-aiti"), "#!/bin/sh\nexit 0\n");
  writeFileSync(hookScript(repo), "#!/bin/sh\nexit 0\n");
  const r = await hookInstall(repo);
  assert.equal(r.ok, false);
  assert.equal(r.code, "chainConflict");
  assert.ok(r.hashes);
});

test("non-default hooksPath refused by default, installs with forceHooksPath", async () => {
  const repo = initRepo("husky");
  const altHooks = join(base, "husky-hooks");
  mkdirSync(altHooks, { recursive: true });
  git(repo, ["config", "core.hooksPath", altHooks]);
  const r = await hookInstall(repo);
  assert.equal(r.ok, false);
  assert.equal(r.code, "hooksPath");
  const r2 = await hookInstall(repo, { forceHooksPath: true });
  assert.ok(r2.ok, r2.reason);
  assert.ok(existsSync(join(altHooks, "prepare-commit-msg")));
  const st = await hookStatus(repo);
  assert.equal(st.defaultHooksPath, false);
  assert.equal(st.installed, true);
  git(repo, ["config", "--unset", "core.hooksPath"]);
});

test("hooks registry records the install and batch ops report per-repo results", async () => {
  const repoA = initRepo("batch-a");
  const repoB = initRepo("batch-b");
  const broken = join(base, "not-a-repo");
  mkdirSync(broken, { recursive: true });
  const res = await hookInstallMany([repoA, repoB, broken]);
  assert.deepEqual(res.installed.sort(), [repoA, repoB].sort());
  assert.equal(res.skipped.length, 1);
  assert.equal(res.skipped[0].code, "notRepo");
  const reg = hookRegistryList();
  const keys = new Set(reg.map((r) => r.ruleKey));
  assert.equal(keys.has(repoA), true);
  assert.equal(keys.has(repoB), true);

  const rm = await hookUninstallMany([repoA, broken]);
  assert.deepEqual(rm.removed, [repoA]);
  assert.equal(rm.skipped[0].code, "notRepo");
  assert.equal(hookRegistryList().some((r) => r.ruleKey === repoA), false);
});

test("worktree: hook installed once in the main repo is visible from a linked worktree", async () => {
  const repo = initRepo("wt-main");
  assert.ok((await hookInstall(repo)).ok);
  const wt = join(base, "wt-linked");
  git(repo, ["worktree", "add", wt, "-b", "wt-branch"]);
  const st = await hookStatus(wt);
  assert.equal(st.repo, true);
  assert.equal(st.installed, true, "linked worktree sees the common hook");
  assert.equal(st.ruleKey, repo, "worktree rule key folds into the main repo");
  const u = await hookUninstall(wt);
  assert.ok(u.ok, u.reason);
  assert.ok(!existsSync(hookScript(repo)), "uninstall from the worktree restores the main repo");
});

test("the committed runner keeps the neutral store placeholder; only the installed copy is substituted (no machine path ever enters git)", async () => {
  const repo = initRepo("placeholder");
  const storePath = join(dataDir, "aiti-codehub", "config");
  assert.ok((await hookInstall(repo, { store: storePath })).ok);
  // source file (committed to git / deployed) untouched
  const src = readFileSync(new URL("../hook/commit-msg.mjs", import.meta.url), "utf8");
  assert.ok(src.includes("@@AITI_COMMIT_STORE@@"), "source runner must keep the placeholder");
  assert.ok(!src.includes(storePath), "source runner must not embed a machine path");
  // installed copy in the USER's .git carries the substituted store
  const installed = readFileSync(join(commonDir(repo), "aiti", "commit-msg.mjs"), "utf8");
  assert.ok(installed.includes(storePath), "installed runner embeds the store");
  assert.ok(!installed.includes("@@AITI_COMMIT_STORE@@"), "installed runner must not keep the placeholder");
  await hookUninstall(repo);
});

test("commitlint detection", async () => {
  const repo = initRepo("commitlint");
  assert.equal(detectCommitlint(repo, null), false);
  writeFileSync(join(repo, ".commitlintrc.json"), "{}\n");
  assert.equal(detectCommitlint(repo, null), true);
  rmSync(join(repo, ".commitlintrc.json"));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ commitlint: { extends: ["@commitlint/config-conventional"] } }));
  assert.equal(detectCommitlint(repo, null), true);
  rmSync(join(repo, "package.json"));
  writeFileSync(join(repo, "package.json"), JSON.stringify({ devDependencies: { commitlint: "^18" } }));
  assert.equal(detectCommitlint(repo, null), true);
});

test("symlinked foreign hook keeps the link through install/uninstall", async () => {
  const repo = initRepo("symlink");
  const target = join(base, "real-hook.sh");
  writeFileSync(target, "#!/bin/sh\nexit 0\n");
  chmodSync(target, 0o755);
  symlinkSync(target, hookScript(repo));
  const r = await hookInstall(repo);
  assert.ok(r.ok, r.reason);
  assert.equal(r.chained, "prepare-commit-msg-post-aiti");
  const chained = hookScript(repo).replace("prepare-commit-msg", "prepare-commit-msg-post-aiti");
  let isLink = false;
  try { isLink = !!readlinkSafe(chained); } catch { /* not a link */ }
  assert.ok(isLink, "chained file stays a symlink");
  const u = await hookUninstall(repo);
  assert.ok(u.ok, u.reason);
  assert.ok(readlinkSafe(hookScript(repo)), "restored file is the original symlink");
  assert.equal(readlinkSafe(hookScript(repo)), target);
});

test("non-repo cwd is rejected", async () => {
  const r = await hookInstall(join(base, "nope-missing"));
  assert.equal(r.ok, false);
  assert.equal(r.code, "notRepo");
});

function sha(file) {
  return createHash("sha256").update(readFileSync(file)).digest("hex");
}
function readlinkSafe(p) {
  try { return readlinkSync(p); } catch { return undefined; }
}

after(async () => {
  try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
  try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
});
