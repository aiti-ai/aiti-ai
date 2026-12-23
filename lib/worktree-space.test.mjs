import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createJiti } from "jiti";

const execFileAsync = promisify(execFile);

const subject = await createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
}).import("./worktree-space.ts");

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-web-space-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  return execFileAsync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).then(
    (result) => result.stdout.trim(),
  );
}

async function makeRepoWithWorktree(t) {
  const root = await tempDir(t);
  const repo = path.join(root, "repo");
  const worktree = path.join(root, "wt");
  await mkdir(repo);
  await execFileAsync("git", ["init", "-b", "main", repo]);
  await git(repo, "config", "user.name", "t");
  await git(repo, "config", "user.email", "t@t");
  await writeFile(path.join(repo, "README.md"), "x\n");
  await git(repo, "add", "README.md");
  await git(repo, "commit", "-m", "init");
  await git(repo, "worktree", "add", "-b", "feature/wt", worktree);
  return { root, repo, worktree };
}

test("analysis reports sizes, top-level buckets and worktree state", async (t) => {
  const { root, repo, worktree } = await makeRepoWithWorktree(t);
  await writeFile(path.join(worktree, "big.bin"), Buffer.alloc(10_000, 1));
  await mkdir(path.join(worktree, "sub"));
  await writeFile(path.join(worktree, "sub", "child.txt"), Buffer.alloc(500, 2));
  await writeFile(path.join(worktree, "untracked.txt"), "dirty\n");
  const outside = path.join(root, "outside.bin");
  await writeFile(outside, Buffer.alloc(100_000, 3));
  if (process.platform !== "win32") {
    await symlink(outside, path.join(worktree, "link-to-outside"));
  }

  const sessionsRoot = path.join(root, "sessions");
  const sessionDir = path.join(sessionsRoot, subject.encodeSessionDir(worktree));
  await mkdir(sessionDir, { recursive: true });
  await writeFile(path.join(sessionDir, "a.jsonl"), "{}\n");
  await writeFile(path.join(sessionDir, "b.jsonl"), "{}\n");

  const analysis = await subject.analyzeWorktreeSpace(repo, {
    currentCwd: path.join(worktree, "sub"),
    activeSessionCwds: [path.join(worktree, "sub")],
    provisioningActive: (candidate) => candidate === worktree,
    sessionsRoot,
  });

  assert.equal(analysis.worktreeCount, 2);
  assert.equal(analysis.truncated, false);
  const main = analysis.worktrees.find((entry) => entry.isMain);
  const linked = analysis.worktrees.find((entry) => entry.path === worktree);
  assert.ok(main);
  assert.ok(linked);
  assert.equal(main.isCurrent, false);
  assert.equal(linked.isCurrent, true);
  assert.equal(linked.branch, "feature/wt");
  assert.equal(linked.dirty, true);
  assert.equal(linked.merged, true);
  assert.equal(linked.savedSessions, 2);
  assert.equal(linked.activeSessions, 1);
  assert.equal(linked.provisioning, true);
  assert.ok(linked.bytes >= 10_500, String(linked.bytes));
  if (process.platform !== "win32") {
    assert.ok(linked.bytes < 100_000, `symlink target must not be counted: ${linked.bytes}`);
  }
  const names = linked.topLevel.map((item) => item.name);
  assert.ok(names.includes("big.bin"));
  assert.ok(names.includes("sub"));
  assert.equal(analysis.totalBytes, main.bytes + linked.bytes);
});

test("the entry budget marks the analysis truncated instead of lying", async (t) => {
  const { repo } = await makeRepoWithWorktree(t);
  const previous = process.env.PI_WEB_WORKTREE_SPACE_MAX_ENTRIES;
  process.env.PI_WEB_WORKTREE_SPACE_MAX_ENTRIES = "1";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_WORKTREE_SPACE_MAX_ENTRIES;
    else process.env.PI_WEB_WORKTREE_SPACE_MAX_ENTRIES = previous;
  });
  const analysis = await subject.analyzeWorktreeSpace(repo);
  assert.equal(analysis.truncated, true);
  assert.ok(analysis.worktrees.some((entry) => entry.truncated));
});

test("path containment handles siblings and nested paths", () => {
  assert.equal(subject.isPathInside("/a/b", "/a/b"), true);
  assert.equal(subject.isPathInside("/a/b", "/a/b/c"), true);
  assert.equal(subject.isPathInside("/a/b", "/a/bc"), false);
  assert.equal(subject.isPathInside("/a/b", "/a"), false);
});
