/**
 * commit-policy E2E (plan §10.1): a REAL `git commit` on a temp repo with the
 * hook installed. POSIX only (the hook runs through sh; Git-for-Windows is
 * covered by the real-machine acceptance §10.3-20).
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { after } from "node:test";

if (process.platform === "win32") {
  test("skipped on Windows (hook runs through sh; covered by real-machine acceptance)", () => { assert.ok(true); });
} else {
  await runE2e();
}

async function runE2e() {
  const dataDir = mkdtempSync(join(tmpdir(), "cw-e2e-data-"));
  process.env.PI_WEB_DATA_DIR = dataDir;
  const { hookInstall, hookUninstall } = await import("../commit-hook.ts");

  const base = mkdtempSync(join(tmpdir(), "cw-e2e-"));
  const repo = join(base, "repo");
  mkdirSync(repo, { recursive: true });
  const git = (args, opts = {}) => execFileSync("git", args, { cwd: repo, encoding: "utf8", ...opts });
  git(["init"]);
  git(["config", "user.email", "t@example.test"]);
  git(["config", "user.name", "t"]);
  git(["config", "commit.gpgsign", "false"]);
  writeFileSync(join(repo, "a.txt"), "a\n");
  git(["add", "."]);
  git(["commit", "-m", "init", "--no-verify"]);

  const { codehubStore } = await import("../commit-hook.ts");
  const storeDirs = codehubStore();
  const store = storeDirs.config;
  const stateStore = storeDirs.state;
  const seed = ({ rule, sid = "s-e2e", cwd = repo, items }) => {
    mkdirSync(join(store, "commit-policy/rules"), { recursive: true });
    mkdirSync(join(stateStore, "commit-policy/sessions"), { recursive: true });
    writeFileSync(join(store, "commit-policy/rules", repo.replace(/[/\\:]/g, "-") + ".json"),
      JSON.stringify({ version: 1, scope: repo, kind: "meta", rule }));
    writeFileSync(join(stateStore, "commit-policy/sessions", sid + ".json"),
      JSON.stringify({ version: 1, sessionId: sid, cwd, items, repos: [] }));
  };
  const baseRule = { enabled: true, mode: "warn", template: "{ref}", layout: "auto", pattern: "", skipSources: ["merge", "squash"], requireNeedsSession: true };

  await hookInstall(repo);
  seed({ rule: baseRule, items: [{ ref: "#100", key: "100", title: "t" }] });

  after(async () => {
    try { rmSync(base, { recursive: true, force: true }); } catch { /* ignore */ }
    try { rmSync(dataDir, { recursive: true, force: true }); } catch { /* ignore */ }
  });

  test("commit -m gets the refs injected; --amend does not duplicate", () => {
    writeFileSync(join(repo, "a.txt"), "b\n");
    git(["add", "."]);
    const env = { ...process.env, AITI_SESSION_ID: "s-e2e" };
    git(["commit", "-m", "fix login"], { env });
    assert.equal(git(["log", "-1", "--format=%s"]).trim(), "#100 fix login");
    writeFileSync(join(repo, "a.txt"), "c\n");
    git(["add", "."]);
    git(["commit", "--amend", "--no-edit"], { env });
    assert.equal(git(["log", "-1", "--format=%s"]).trim(), "#100 fix login");
  });

  test("require + session blocks a non-compliant commit (exit != 0, HEAD unchanged)", () => {
    seed({ rule: { ...baseRule, mode: "require" }, sid: "s-req", items: [] });
    writeFileSync(join(repo, "a.txt"), "d\n");
    git(["add", "."]);
    let failed = false;
    try {
      git(["commit", "-m", "no refs here"], { env: { ...process.env, AITI_SESSION_ID: "s-req" } });
    } catch (e) {
      failed = true;
      assert.match(String(e.stderr), /no work item bound|require/, "block reason on stderr");
    }
    assert.ok(failed, "require must block");
    assert.equal(git(["log", "-1", "--format=%s"]).trim(), "#100 fix login", "HEAD unchanged after the block");
    seed({ rule: baseRule, sid: "s-e2e", items: [{ ref: "#100", key: "100", title: "t" }] });
    git(["commit", "-m", "fix more"], { env: { ...process.env, AITI_SESSION_ID: "s-e2e" } });
    assert.equal(git(["log", "-1", "--format=%s"]).trim(), "#100 fix more");
  });

  test("require without session env passes (C4)", () => {
    seed({ rule: { ...baseRule, mode: "require" }, sid: "s-req2", items: [] });
    writeFileSync(join(repo, "a.txt"), "e\n");
    git(["add", "."]);
    git(["commit", "-m", "plain terminal commit"]); // no AITI_SESSION_ID
    assert.equal(git(["log", "-1", "--format=%s"]).trim(), "plain terminal commit");
  });

  test("merge commits are skipped", () => {
    seed({ rule: baseRule, sid: "s-mg2", items: [{ ref: "#7", key: "7", title: "t" }] });
    git(["checkout", "-b", "side"]);
    writeFileSync(join(repo, "side.txt"), "s\n");
    git(["add", "."]);
    git(["commit", "-m", "side work"], { env: { ...process.env, AITI_SESSION_ID: "s-e2e" } });
    git(["checkout", "master"]);
    git(["merge", "--no-ff", "side", "-m", "Merge branch 'side'"], { env: { ...process.env, AITI_SESSION_ID: "s-mg2" } });
    const s = git(["log", "-1", "--format=%s"]).trim();
    assert.ok(s.startsWith("Merge branch"), "merge message untouched: " + s);
    assert.ok(!s.includes("#7"));
  });

  test("--no-verify still runs prepare-commit-msg (git semantics: it bypasses pre-commit/commit-msg only)", () => {
    seed({ rule: baseRule, sid: "s-nv", items: [{ ref: "#9", key: "9", title: "t" }] });
    writeFileSync(join(repo, "a.txt"), "f\n");
    git(["add", "."]);
    git(["commit", "-m", "no verify commit", "--no-verify"], { env: { ...process.env, AITI_SESSION_ID: "s-nv" } });
    assert.equal(git(["log", "-1", "--format=%s"]).trim(), "#9 no verify commit");
  });

  test("uninstall leaves the repo clean", async () => {
    const u = await hookUninstall(repo);
    assert.ok(u.ok, u.reason);
    const hooksRel = git(["rev-parse", "--git-path", "hooks"]).trim();
    assert.ok(!existsSync(join(repo, hooksRel, "prepare-commit-msg")));
    const common = git(["rev-parse", "--git-common-dir"]).trim();
    assert.ok(!existsSync(join(repo, common, "aiti")));
    writeFileSync(join(repo, "a.txt"), "g\n");
    git(["add", "."]);
    git(["commit", "-m", "after uninstall"], { env: { ...process.env, AITI_SESSION_ID: "s-e2e" } });
    assert.equal(git(["log", "-1", "--format=%s"]).trim(), "after uninstall");
  });
}
