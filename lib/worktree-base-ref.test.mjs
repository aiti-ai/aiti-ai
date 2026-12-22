import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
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
}).import("./worktree-base-ref.ts");

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-web-base-ref-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd, ...args) {
  return execFileAsync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).then(
    (result) => result.stdout.trim(),
  );
}

async function commitFile(repo, name, content, message) {
  await writeFile(path.join(repo, name), content);
  await git(repo, "add", name);
  await git(repo, "commit", "-m", message);
  return git(repo, "rev-parse", "HEAD");
}

/** A repository whose `main` is checked out and whose `topic` is one commit behind origin/topic. */
async function makeFixture(t) {
  const root = await tempDir(t);
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  await execFileAsync("git", ["init", "--bare", "-b", "main", origin]);
  await execFileAsync("git", ["init", "-b", "main", repo]);
  await git(repo, "config", "user.name", "t");
  await git(repo, "config", "user.email", "t@t");
  const c1 = await commitFile(repo, "a.txt", "1\n", "one");
  const c2 = await commitFile(repo, "b.txt", "2\n", "two");
  await git(repo, "remote", "add", "origin", origin);
  await git(repo, "push", "-u", "origin", "main");
  await git(repo, "branch", "topic", c2);
  await git(repo, "push", "-u", "origin", "topic");
  await git(repo, "branch", "-f", "topic", c1);
  return { root, origin, repo, c1, c2 };
}

test("branch validation mirrors git's obvious rules", () => {
  for (const good of ["main", "feat/x", "backup/main-20261219-120000"]) {
    assert.equal(subject.isValidBranchName(good), true, good);
  }
  for (const bad of ["", "-x", "/x", "x/", "a..b", "a//b", "a b", "a~b", "a^b", "a:b", "a?b", "a*b", "a[b", "a\\b", "a@{b", "x.lock"]) {
    assert.equal(subject.isValidBranchName(bad), false, bad);
  }
});

test("inspect reports ahead/behind for a branch behind its upstream", async (t) => {
  const { repo, c1, c2 } = await makeFixture(t);
  const status = await subject.inspectBaseRef(repo, "topic");
  assert.equal(status.eligible, true);
  assert.equal(status.localOid, c1);
  assert.equal(status.remoteOid, c2);
  assert.equal(status.remoteShort, "origin/topic");
  assert.equal(status.ahead, 0);
  assert.equal(status.behind, 1);
});

test("inspect refuses a checked-out branch and names its worktree", async (t) => {
  const { repo } = await makeFixture(t);
  const status = await subject.inspectBaseRef(repo, "main");
  assert.equal(status.eligible, false);
  assert.equal(status.reason, "checked_out");
  assert.equal(status.checkedOutPath, repo);
});

test("inspect reports missing upstream, invalid names and in-progress operations", async (t) => {
  const { repo } = await makeFixture(t);
  await git(repo, "branch", "lonely");
  assert.equal((await subject.inspectBaseRef(repo, "lonely")).reason, "no_upstream");
  assert.equal((await subject.inspectBaseRef(repo, "bad..name")).reason, "not_a_branch");

  const marker = await git(repo, "rev-parse", "--git-path", "rebase-merge");
  await mkdir(path.resolve(repo, marker), { recursive: true });
  assert.equal((await subject.inspectBaseRef(repo, "topic")).reason, "operation_in_progress");
  await rm(path.resolve(repo, marker), { recursive: true, force: true });
});

test("inspect refuses a shallow clone", async (t) => {
  const { origin, root } = await makeFixture(t);
  const shallow = path.join(root, "shallow");
  await execFileAsync("git", ["clone", "--depth", "1", `file://${origin}`, shallow]);
  await git(shallow, "config", "user.name", "t");
  await git(shallow, "config", "user.email", "t@t");
  await git(shallow, "branch", "--track", "topic", "origin/main");
  const status = await subject.inspectBaseRef(shallow, "topic");
  assert.equal(status.reason, "shallow");
});

test("sync moves the branch and keeps the old tip; undo restores it", async (t) => {
  const { repo, c1, c2 } = await makeFixture(t);
  const synced = await subject.syncBaseRef(repo, {
    branch: "topic",
    expectedLocalOid: c1,
    expectedRemoteOid: c2,
  });
  assert.equal(synced.status, "synced", JSON.stringify(synced));
  assert.equal(await git(repo, "rev-parse", "topic"), c2);
  assert.equal(await git(repo, "rev-parse", synced.backupBranch), c1);

  const undone = await subject.undoBaseRefSync(repo, {
    branch: "topic",
    backupBranch: synced.backupBranch,
    expectedLocalOid: c2,
  });
  assert.equal(undone.status, "restored");
  assert.equal(await git(repo, "rev-parse", "topic"), c1);
  // The backup branch is intentionally kept.
  assert.equal(await git(repo, "rev-parse", synced.backupBranch), c1);
});

test("a diverged branch needs explicit confirmation before sync", async (t) => {
  const { repo, c1, c2 } = await makeFixture(t);
  // A commit on c1 (not on c2) makes the branch diverge: ahead 1, behind 1.
  const tree = await git(repo, "rev-parse", `${c1}^{tree}`);
  const c3 = await git(repo, "commit-tree", tree, "-p", c1, "-m", "three");
  await git(repo, "branch", "-f", "topic", c3);

  const refused = await subject.syncBaseRef(repo, {
    branch: "topic",
    expectedLocalOid: c3,
    expectedRemoteOid: c2,
  });
  assert.equal(refused.status, "failed");
  assert.equal(refused.reason, "not_eligible");
  assert.equal(await git(repo, "rev-parse", "topic"), c3);

  const synced = await subject.syncBaseRef(repo, {
    branch: "topic",
    expectedLocalOid: c3,
    expectedRemoteOid: c2,
    acceptLocalOnly: true,
  });
  assert.equal(synced.status, "synced", JSON.stringify(synced));
  assert.equal(await git(repo, "rev-parse", "topic"), c2);
  assert.equal(await git(repo, "rev-parse", synced.backupBranch), c3);
  assert.notEqual(c1, c3);
});

test("stale expectations fail without touching refs", async (t) => {
  const { repo, c1, c2 } = await makeFixture(t);
  const c4 = await commitFile(repo, "d.txt", "4\n", "four");
  await git(repo, "branch", "-f", "topic", c4);
  const result = await subject.syncBaseRef(repo, {
    branch: "topic",
    expectedLocalOid: c1,
    expectedRemoteOid: c2,
  });
  assert.equal(result.status, "failed");
  assert.equal(result.reason, "changed");
  assert.equal(await git(repo, "rev-parse", "topic"), c4);
});

test("undo refuses when the branch moved since the sync", async (t) => {
  const { repo, c1, c2 } = await makeFixture(t);
  const synced = await subject.syncBaseRef(repo, { branch: "topic", expectedLocalOid: c1, expectedRemoteOid: c2 });
  const moved = await commitFile(repo, "e.txt", "5\n", "five");
  await git(repo, "branch", "-f", "topic", moved);
  const undone = await subject.undoBaseRefSync(repo, {
    branch: "topic",
    backupBranch: synced.backupBranch,
    expectedLocalOid: c2,
  });
  assert.equal(undone.status, "failed");
  assert.equal(undone.reason, "changed");
  assert.equal(await git(repo, "rev-parse", "topic"), moved);
});
