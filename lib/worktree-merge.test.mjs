import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";

const execFileAsync = promisify(execFile);

async function loadSubject() {
  const { createJiti } = await import("jiti");
  return createJiti(import.meta.url).import("./worktree-merge.ts");
}

async function git(cwd, args) {
  const { stdout } = await execFileAsync("git", ["-C", cwd, ...args]);
  return stdout.trim();
}

async function makeRepo(t, { linked = true } = {}) {
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), "pi-web-merge-"));
  t.after(() => rm(tempRoot, { recursive: true, force: true }));
  const repo = path.join(tempRoot, "repo");
  const worktree = path.join(tempRoot, "feature");
  await execFileAsync("git", ["init", "-b", "main", repo]);
  await git(repo, ["config", "user.name", "Pi Web Test"]);
  await git(repo, ["config", "user.email", "pi-web-test@example.invalid"]);
  await git(repo, ["config", "commit.gpgsign", "false"]);
  await writeFile(path.join(repo, "README.md"), "# test\n");
  await git(repo, ["add", "README.md"]);
  await git(repo, ["commit", "-m", "initial"]);
  if (linked) await git(repo, ["worktree", "add", "-b", "feature", worktree]);
  return { tempRoot, repo, worktree };
}

async function commit(cwd, file, content, message) {
  await writeFile(path.join(cwd, file), content);
  await git(cwd, ["add", file]);
  await git(cwd, ["commit", "-m", message]);
  return git(cwd, ["rev-parse", "HEAD"]);
}

test("preview reports up_to_date for an already merged branch", async (t) => {
  const { repo, worktree } = await makeRepo(t);
  await commit(worktree, "a.txt", "a\n", "feature work");
  await git(repo, ["merge", "--ff-only", "feature"]);

  const { previewWorktreeMerge } = await loadSubject();
  const preview = await previewWorktreeMerge({ repoPath: repo, worktreePath: worktree });
  assert.equal(preview.state, "up_to_date");
  assert.equal(preview.sourceBranch, "feature");
  assert.equal(preview.targetBranch, "main");
  assert.deepEqual(preview.blockers, []);
});

test("preview reports fast_forward for a linear branch", async (t) => {
  const { repo, worktree } = await makeRepo(t);
  await commit(worktree, "a.txt", "a\n", "feature work");

  const { previewWorktreeMerge } = await loadSubject();
  const preview = await previewWorktreeMerge({ repoPath: repo, worktreePath: worktree });
  assert.equal(preview.state, "fast_forward");
  assert.equal(preview.ahead, 0);
  assert.equal(preview.behind, 1);
});

test("preview reports clean when both sides advanced without conflicts", async (t) => {
  const { repo, worktree } = await makeRepo(t);
  await commit(worktree, "a.txt", "a\n", "feature work");
  await commit(repo, "b.txt", "b\n", "main work");

  const { previewWorktreeMerge } = await loadSubject();
  const preview = await previewWorktreeMerge({ repoPath: repo, worktreePath: worktree });
  assert.equal(preview.state, "clean");
  assert.deepEqual(preview.conflicts, []);
});

test("preview lists conflicted files", async (t) => {
  const { repo, worktree } = await makeRepo(t);
  await commit(worktree, "README.md", "feature side\n", "feature edit");
  await commit(repo, "README.md", "main side\n", "main edit");

  const { previewWorktreeMerge } = await loadSubject();
  const preview = await previewWorktreeMerge({ repoPath: repo, worktreePath: worktree });
  assert.equal(preview.state, "conflict");
  assert.deepEqual(preview.conflicts, ["README.md"]);
});

test("preview blocks a dirty target", async (t) => {
  const { repo, worktree } = await makeRepo(t);
  await commit(worktree, "a.txt", "a\n", "feature work");
  await writeFile(path.join(repo, "README.md"), "dirty\n");

  const { previewWorktreeMerge } = await loadSubject();
  const preview = await previewWorktreeMerge({ repoPath: repo, worktreePath: worktree });
  assert.equal(preview.state, "blocked");
  assert.ok(preview.blockers.some((blocker) => blocker.code === "target_dirty"));
  assert.ok(preview.targetDirtyFiles.some((file) => file.path === "README.md" && file.xy.includes("M")));
});

test("fast-forward merge then cleanup removes the worktree and its branch", async (t) => {
  const { repo, worktree } = await makeRepo(t);
  const featureHead = await commit(worktree, "a.txt", "a\n", "feature work");
  const targetHead = await git(repo, ["rev-parse", "HEAD"]);

  const { mergeWorktree } = await loadSubject();
  const result = await mergeWorktree({
    repoPath: repo, worktreePath: worktree, strategy: "ff",
    expectedTargetHead: targetHead, cleanup: true,
  });
  assert.equal(result.merged, true);
  assert.equal(result.strategy, "fast-forward");
  assert.equal(result.commit, featureHead);
  assert.equal(result.cleanup.removed, true);
  assert.equal(result.cleanup.branchDeleted, true);
  assert.equal(await git(repo, ["rev-parse", "HEAD"]), featureHead);
  const branches = await git(repo, ["branch", "--format=%(refname:short)"]);
  assert.ok(!branches.split("\n").includes("feature"));
});

test("no-ff merge creates a merge commit and keeps the branch when cleanup is off", async (t) => {
  const { repo, worktree } = await makeRepo(t);
  await commit(worktree, "a.txt", "a\n", "feature work");
  await commit(repo, "b.txt", "b\n", "main work");
  const targetHead = await git(repo, ["rev-parse", "HEAD"]);

  const { mergeWorktree } = await loadSubject();
  const result = await mergeWorktree({
    repoPath: repo, worktreePath: worktree, strategy: "no-ff",
    expectedTargetHead: targetHead,
  });
  assert.equal(result.strategy, "merge");
  const parents = (await git(repo, ["rev-list", "--parents", "-n", "1", "HEAD"])).split(" ");
  assert.equal(parents.length, 3, "merge commit has two parents");
  const branches = await git(repo, ["branch", "--format=%(refname:short)"]);
  assert.ok(branches.split("\n").includes("feature"));
});

test("a conflicting merge is kept and can be aborted only from its start HEAD", async (t) => {
  const { repo, worktree } = await makeRepo(t);
  await commit(worktree, "README.md", "feature side\n", "feature edit");
  await commit(repo, "README.md", "main side\n", "main edit");
  const targetHead = await git(repo, ["rev-parse", "HEAD"]);

  const { mergeWorktree, abortWorktreeMerge, WorktreeMergeError } = await loadSubject();
  await assert.rejects(
    mergeWorktree({ repoPath: repo, worktreePath: worktree, strategy: "no-ff", expectedTargetHead: targetHead }),
    (error) => error instanceof WorktreeMergeError && error.code === "conflict" && error.conflicts.includes("README.md"),
  );
  assert.ok(await git(repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]));

  await assert.rejects(
    abortWorktreeMerge({ repoPath: repo, worktreePath: worktree, expectedTargetHead: "0".repeat(40) }),
    (error) => error instanceof WorktreeMergeError && error.code === "stale",
  );
  await abortWorktreeMerge({ repoPath: repo, worktreePath: worktree, expectedTargetHead: targetHead });
  await assert.rejects(git(repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]));
});

test("merge is refused when the target moved since the preview", async (t) => {
  const { repo, worktree } = await makeRepo(t);
  await commit(worktree, "a.txt", "a\n", "feature work");
  const targetHead = await git(repo, ["rev-parse", "HEAD"]);

  const { mergeWorktree, WorktreeMergeError } = await loadSubject();
  await commit(repo, "b.txt", "b\n", "main moved");
  await assert.rejects(
    mergeWorktree({ repoPath: repo, worktreePath: worktree, strategy: "no-ff", expectedTargetHead: targetHead }),
    (error) => error instanceof WorktreeMergeError && error.code === "stale",
  );
});

test("an explicit target branch merges in the worktree that has it checked out", async (t) => {
  const { tempRoot, repo, worktree } = await makeRepo(t);
  const release = path.join(tempRoot, "release");
  await git(repo, ["worktree", "add", "-b", "release", release]);
  await commit(worktree, "a.txt", "a\n", "feature work");
  const mainHead = await git(repo, ["rev-parse", "HEAD"]);
  const featureHead = await git(worktree, ["rev-parse", "HEAD"]);

  const { previewWorktreeMerge, mergeWorktree } = await loadSubject();
  const preview = await previewWorktreeMerge({ repoPath: repo, worktreePath: worktree, targetBranch: "release" });
  assert.equal(preview.targetPath, release);
  assert.equal(preview.state, "fast_forward");
  const result = await mergeWorktree({
    repoPath: repo, worktreePath: worktree, targetBranch: "release", strategy: "ff",
    expectedTargetHead: preview.targetHead,
  });
  assert.equal(result.merged, true);
  assert.equal(await git(release, ["rev-parse", "HEAD"]), featureHead);
  assert.equal(await git(repo, ["rev-parse", "HEAD"]), mainHead, "the main checkout stays untouched");
});

test("an explicit target branch that no worktree has checked out is blocked", async (t) => {
  const { repo, worktree } = await makeRepo(t);
  await git(repo, ["branch", "release"]);

  const { previewWorktreeMerge } = await loadSubject();
  const preview = await previewWorktreeMerge({ repoPath: repo, worktreePath: worktree, targetBranch: "release" });
  assert.equal(preview.state, "blocked");
  assert.ok(preview.blockers.some((blocker) => blocker.code === "target_branch_not_checked_out"));
});

test("abort refuses a merge that is not merging this worktree's branch", async (t) => {
  const { repo, worktree, tempRoot } = await makeRepo(t);
  const other = path.join(tempRoot, "other");
  await git(repo, ["worktree", "add", "-b", "other", other]);
  await commit(worktree, "README.md", "feature side\n", "feature edit");
  await commit(repo, "README.md", "main side\n", "main edit");
  const targetHead = await git(repo, ["rev-parse", "HEAD"]);

  const { mergeWorktree, abortWorktreeMerge, previewWorktreeMerge, WorktreeMergeError } = await loadSubject();
  await assert.rejects(
    mergeWorktree({ repoPath: repo, worktreePath: worktree, strategy: "no-ff", expectedTargetHead: targetHead }),
    (error) => error instanceof WorktreeMergeError && error.code === "conflict",
  );
  const fromSource = await previewWorktreeMerge({ repoPath: repo, worktreePath: worktree });
  const fromOther = await previewWorktreeMerge({ repoPath: repo, worktreePath: other });
  assert.equal(fromSource.mergeInProgressFromSource, true);
  assert.equal(fromOther.mergeInProgressFromSource, false);

  await assert.rejects(
    abortWorktreeMerge({ repoPath: repo, worktreePath: other, expectedTargetHead: targetHead }),
    (error) => error instanceof WorktreeMergeError && error.code === "blocked",
  );
  await abortWorktreeMerge({ repoPath: repo, worktreePath: worktree, expectedTargetHead: targetHead });
  await assert.rejects(git(repo, ["rev-parse", "-q", "--verify", "MERGE_HEAD"]));
});
