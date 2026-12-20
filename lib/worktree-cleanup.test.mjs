import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createJiti } from "jiti";

const execFileAsync = promisify(execFile);

const dataDir = await mkdtemp(path.join(os.tmpdir(), "pi-web-cleanup-data-"));
process.env.PI_WEB_DATA_DIR = dataDir;
test.after(() => {
  delete process.env.PI_WEB_DATA_DIR;
  return rm(dataDir, { recursive: true, force: true });
});

const subject = await createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
}).import("./worktree-cleanup.ts");

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-web-cleanup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  return execFileAsync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).then(
    (result) => result.stdout.trim(),
  );
}

async function makeFixture(t) {
  const root = await tempDir(t);
  const repo = path.join(root, "repo");
  const clean = path.join(root, "wt-clean");
  const dirty = path.join(root, "wt-dirty");
  await mkdir(repo);
  await execFileAsync("git", ["init", "-b", "main", repo]);
  await git(repo, "config", "user.name", "t");
  await git(repo, "config", "user.email", "t@t");
  await writeFile(path.join(repo, "README.md"), "x\n");
  await git(repo, "add", "README.md");
  await git(repo, "commit", "-m", "init");
  await git(repo, "worktree", "add", "-b", "feature/clean", clean);
  await git(repo, "worktree", "add", "-b", "feature/dirty", dirty);
  await writeFile(path.join(dirty, "untracked.txt"), "dirty\n");
  return { root, repo, clean, dirty };
}

test("preview holds main and dirty worktrees; apply removes only the clean one", async (t) => {
  const { repo, clean, dirty } = await makeFixture(t);
  const plan = await subject.previewWorktreeCleanup({ repoPath: repo, rules: { minAgeDays: 0 } });
  assert.equal(plan.expiresAt > plan.createdAt, true);
  assert.equal(plan.planHash.length, 64);
  assert.equal(plan.eligibleCount, 1);
  assert.equal(plan.reclaimableBytes > 0, true);
  const byPath = new Map(plan.candidates.map((candidate) => [candidate.path, candidate]));
  assert.equal(byPath.get(repo).eligible, false);
  assert.deepEqual(byPath.get(repo).holds, [{ code: "main_worktree" }]);
  assert.equal(byPath.get(clean).eligible, true);
  assert.equal(byPath.get(dirty).eligible, false);
  assert.ok(byPath.get(dirty).holds.some((hold) => hold.code === "dirty"));

  const stored = JSON.parse(await readFile(subject.cleanupPlanPath(plan.id), "utf8"));
  assert.equal(stored.planHash, plan.planHash);

  const result = await subject.applyWorktreeCleanup({ repoPath: repo, planId: plan.id, planHash: plan.planHash });
  assert.deepEqual(result.removed.map((entry) => entry.path), [clean]);
  assert.equal(result.failed.length, 0);
  assert.ok(result.reclaimedBytes > 0);
  const worktrees = await git(repo, "worktree", "list", "--porcelain");
  assert.equal(worktrees.includes(clean), false);
  assert.equal(worktrees.includes(dirty), true);
  // The branch survives the worktree removal.
  assert.ok((await git(repo, "branch", "--list", "feature/clean")).includes("feature/clean"));
});

test("holds re-check at apply time and keep a newly dirty worktree", async (t) => {
  const { repo, clean } = await makeFixture(t);
  const plan = await subject.previewWorktreeCleanup({ repoPath: repo, rules: { minAgeDays: 0 } });
  await writeFile(path.join(clean, "appeared-later.txt"), "x\n");
  const result = await subject.applyWorktreeCleanup({ repoPath: repo, planId: plan.id, planHash: plan.planHash });
  assert.equal(result.removed.length, 0);
  assert.ok(result.kept.some((entry) => entry.path === clean && entry.holds.some((hold) => hold.code === "dirty")));
});

test("saved sessions, active sessions and provisioning hold by default", async (t) => {
  const { root, repo, clean } = await makeFixture(t);
  const sessionsRoot = path.join(root, "sessions");
  const dir = path.join(sessionsRoot, "--" + clean.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-") + "--");
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "s.jsonl"), "{}\n");

  const held = await subject.previewWorktreeCleanup({
    repoPath: repo,
    rules: { minAgeDays: 0 },
    sessionsRoot,
    activeSessionCwds: [path.join(clean, "sub")],
    provisioningActive: (candidate) => candidate === clean,
  });
  const entry = held.candidates.find((candidate) => candidate.path === clean);
  assert.equal(entry.eligible, false);
  assert.ok(entry.holds.some((hold) => hold.code === "saved_session" && hold.count === 1));
  assert.ok(entry.holds.some((hold) => hold.code === "active_session" && hold.count === 1));
  assert.ok(entry.holds.some((hold) => hold.code === "provisioning"));

  const allowed = await subject.previewWorktreeCleanup({
    repoPath: repo,
    rules: { minAgeDays: 0, includeSavedSessions: true },
    sessionsRoot,
    activeSessionCwds: [],
  });
  assert.equal(allowed.candidates.find((candidate) => candidate.path === clean).eligible, true);
});

test("age, merge state and current cwd hold", async (t) => {
  const { repo, clean } = await makeFixture(t);
  const young = await subject.previewWorktreeCleanup({ repoPath: repo });
  const entry = young.candidates.find((candidate) => candidate.path === clean);
  assert.equal(entry.eligible, false);
  assert.ok(entry.holds.some((hold) => hold.code === "younger_than" && hold.days === 30));

  const current = await subject.previewWorktreeCleanup({
    repoPath: repo,
    rules: { minAgeDays: 0 },
    currentCwd: path.join(clean, "somewhere"),
  });
  assert.ok(current.candidates.find((candidate) => candidate.path === clean).holds.some((hold) => hold.code === "current_worktree"));
});

test("expired and mismatched plans are refused", async (t) => {
  const { repo } = await makeFixture(t);
  const plan = await subject.previewWorktreeCleanup({ repoPath: repo, rules: { minAgeDays: 0 } });

  await assert.rejects(
    subject.applyWorktreeCleanup({ repoPath: repo, planId: plan.id, planHash: "0".repeat(64) }),
    (error) => error.code === "hash_mismatch",
  );

  const file = subject.cleanupPlanPath(plan.id);
  const stored = JSON.parse(await readFile(file, "utf8"));
  stored.expiresAt = new Date(Date.now() - 1000).toISOString();
  await writeFile(file, JSON.stringify(stored));
  await assert.rejects(
    subject.applyWorktreeCleanup({ repoPath: repo, planId: plan.id, planHash: plan.planHash }),
    (error) => error.code === "expired",
  );

  assert.equal(subject.cleanupPlanPath("../escape"), null);
  await assert.rejects(
    subject.applyWorktreeCleanup({ repoPath: repo, planId: "../escape", planHash: plan.planHash }),
    (error) => error.code === "not_found",
  );
});

test("rule normalization clamps bad input to safe defaults", () => {
  assert.deepEqual(subject.normalizeCleanupRules(null), subject.DEFAULT_CLEANUP_RULES);
  assert.deepEqual(subject.normalizeCleanupRules({ minAgeDays: -1 }), subject.DEFAULT_CLEANUP_RULES);
  assert.equal(subject.normalizeCleanupRules({ requireMerged: false }).requireMerged, false);
  assert.equal(subject.normalizeCleanupRules({ requireClean: false }).requireClean, false);
  assert.equal(subject.normalizeCleanupRules({ includeSavedSessions: true }).includeSavedSessions, true);
});
