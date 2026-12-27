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
}).import("./worktree-hooks.ts");

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-web-worktree-hooks-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function git(cwd, ...args) {
  await execFileAsync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
}

async function makeRepo(root, t) {
  const repo = path.join(root, "repo");
  await mkdir(repo);
  await execFileAsync("git", ["init", repo]);
  await git(repo, "config", "user.name", "t");
  await git(repo, "config", "user.email", "t@t");
  await writeFile(path.join(repo, ".gitignore"), "node_modules/\n.cache/\n.env\nescape\n");
  await writeFile(path.join(repo, "tracked.txt"), "tracked\n");
  await git(repo, "add", ".gitignore", "tracked.txt");
  await git(repo, "commit", "-m", "init");
  await mkdir(path.join(repo, "node_modules"));
  await mkdir(path.join(repo, ".cache"));
  await writeFile(path.join(repo, ".env"), "SECRET=1\n");
  return repo;
}

test("normalizeRepoRelativePath accepts safe paths and rejects escapes", () => {
  assert.equal(subject.normalizeRepoRelativePath("node_modules"), "node_modules");
  assert.equal(subject.normalizeRepoRelativePath("./a\\b/"), "a/b");
  for (const bad of ["", " ", "/abs", "C:/x", "../x", "a/../b", "a/./b", "a//b", ".git/config", "a/.git/b"]) {
    assert.equal(subject.normalizeRepoRelativePath(bad), null, bad);
  }
});

test("parseWorktreeYaml reads every supported field", () => {
  const parsed = subject.parseWorktreeYaml(`
worktree:
  sharedDirectories: [node_modules, ./.cache/, node_modules]
  setupAgentStartupPolicy: start-immediately
scripts:
  shell: bash
  setup: |
    npm install
  archive: echo bye
`);
  assert.deepEqual(parsed.sharedDirectories, ["node_modules", ".cache"]);
  assert.equal(parsed.startupPolicy, "start-immediately");
  assert.equal(parsed.setup.script, "npm install");
  assert.equal(parsed.setup.shell, "bash");
  assert.equal(parsed.archive.script, "echo bye");
  assert.deepEqual(parsed.warnings, []);
});

test("parseWorktreeYaml defaults to wait-for-setup only when setup exists", () => {
  assert.equal(subject.parseWorktreeYaml("scripts:\n  setup: echo hi\n").startupPolicy, "wait-for-setup");
  assert.equal(subject.parseWorktreeYaml("worktree:\n  sharedDirectories: [a]\n").startupPolicy, "start-immediately");
});

test("parseWorktreeYaml rejects the whole file on syntax errors and duplicate keys", () => {
  const syntax = subject.parseWorktreeYaml("scripts: [\n");
  assert.equal(syntax.setup, undefined);
  assert.ok(syntax.warnings.some((w) => w.includes("aiti.yaml")));

  const duplicate = subject.parseWorktreeYaml("scripts:\n  setup: a\n  setup: b\n");
  assert.equal(duplicate.setup, undefined);
  assert.ok(duplicate.warnings.some((w) => /unique|duplicate/i.test(w)));
});

test("parseWorktreeYaml rejects excessive alias expansion", () => {
  const aliases = Array.from({ length: 120 }, () => "*x").join(", ");
  const doc = `x: &x [1, 2, 3]\nscripts:\n  setup: [${aliases}]\n`;
  const parsed = subject.parseWorktreeYaml(doc);
  assert.equal(parsed.setup, undefined);
  assert.ok(parsed.warnings.some((w) => /alias|exhaust/i.test(w)));
});

test("parseWorktreeYaml drops oversized fields but keeps siblings", () => {
  const big = "x".repeat(subject.WORKTREE_HOOKS_LIMITS.fieldBytes + 10);
  const parsed = subject.parseWorktreeYaml(`scripts:\n  setup: |\n    ${big}\n  archive: echo ok\n`);
  assert.equal(parsed.setup, undefined);
  assert.equal(parsed.archive.script, "echo ok");
  assert.ok(parsed.warnings.some((w) => w.includes("scripts.setup")));
});

test("parseWorktreeYaml warns on bad types and falls back on bad enums", () => {
  const parsed = subject.parseWorktreeYaml(`
worktree:
  sharedDirectories: not-a-list
  setupAgentStartupPolicy: sometimes
scripts:
  shell: fish
  setup: echo hi
`);
  assert.deepEqual(parsed.sharedDirectories, []);
  assert.equal(parsed.startupPolicy, "wait-for-setup");
  assert.equal(parsed.setup.shell, process.platform === "win32" ? "powershell" : "bash");
  assert.equal(parsed.warnings.length, 3);
});

test("parseWorktreeInclude keeps literal paths, skips globs and negation, caps entries", () => {
  const parsed = subject.parseWorktreeInclude("# c\n\n.env\n./a/b/\n.env\n!keep\n*.log\n");
  assert.deepEqual(parsed.paths, [".env", "a/b"]);
  assert.equal(parsed.warnings.length, 2);

  const many = Array.from({ length: subject.WORKTREE_HOOKS_LIMITS.includeEntries + 5 }, (_, i) => `f${i}`).join("\n");
  const capped = subject.parseWorktreeInclude(many);
  assert.equal(capped.paths.length, subject.WORKTREE_HOOKS_LIMITS.includeEntries);
  assert.ok(capped.warnings.some((w) => w.includes("first")));
});

test("readWorktreeHooks validates existence, type, gitignore and containment", async (t) => {
  const root = await tempDir(t);
  const repo = await makeRepo(root, t);
  const outside = path.join(root, "outside");
  await mkdir(outside);
  if (process.platform !== "win32") {
    await symlink(outside, path.join(repo, "escape"));
  }
  await writeFile(path.join(repo, "aiti.yaml"), `
worktree:
  sharedDirectories: [node_modules, .cache, missing, tracked.txt]
scripts:
  setup: npm install
`);
  await writeFile(path.join(repo, ".worktreeinclude"), ".env\ntracked.txt\nmissing\nescape\n");

  const hooks = await subject.readWorktreeHooks(repo);
  assert.deepEqual(hooks.sharedDirectories, ["node_modules", ".cache"]);
  assert.deepEqual(hooks.includePaths, [".env"]);
  assert.equal(hooks.setup.hash, subject.hashWorktreeHookScript("npm install"));
  assert.ok(hooks.warnings.some((w) => w.includes("missing")));
  assert.ok(hooks.warnings.some((w) => w.includes("not gitignored")));
  if (process.platform !== "win32") {
    assert.ok(hooks.warnings.some((w) => w.includes("outside the repository")));
  }
});

test("readWorktreeHooks returns an empty config for a repository without files", async (t) => {
  const root = await tempDir(t);
  const repo = await makeRepo(root, t);
  const hooks = await subject.readWorktreeHooks(repo);
  assert.equal(hooks.setup, null);
  assert.equal(hooks.archive, null);
  assert.deepEqual(hooks.sharedDirectories, []);
  assert.deepEqual(hooks.includePaths, []);
  assert.equal(hooks.startupPolicy, "start-immediately");
});

test("approvals remember by repo and hash, revoke by kind, and cap the list", async (t) => {
  const root = await tempDir(t);
  const repo = await makeRepo(root, t);
  const previous = process.env.PI_WEB_DATA_DIR;
  process.env.PI_WEB_DATA_DIR = path.join(root, "data");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_DATA_DIR;
    else process.env.PI_WEB_DATA_DIR = previous;
    subject.resetWorktreeHookApprovalQueueForTests();
  });

  assert.equal(await subject.isWorktreeHookApproved(repo, "setup", "h1"), false);
  await subject.rememberWorktreeHookApproval(repo, "setup", "h1");
  await subject.rememberWorktreeHookApproval(repo, "archive", "h2");
  assert.equal(await subject.isWorktreeHookApproved(repo, "setup", "h1"), true);
  assert.equal(await subject.isWorktreeHookApproved(repo, "setup", "h2"), false);
  assert.equal(await subject.isWorktreeHookApproved(repo, "archive", "h2"), true);

  await subject.revokeWorktreeHookApprovals(repo, "setup");
  assert.equal(await subject.isWorktreeHookApproved(repo, "setup", "h1"), false);
  assert.equal(await subject.isWorktreeHookApproved(repo, "archive", "h2"), true);

  const limit = subject.WORKTREE_HOOKS_LIMITS.approvalsPerKind;
  await Promise.all(
    Array.from({ length: limit + 5 }, (_, i) => subject.rememberWorktreeHookApproval(repo, "setup", `cap-${i}`)),
  );
  assert.equal(await subject.isWorktreeHookApproved(repo, "setup", "cap-0"), false);
  assert.equal(await subject.isWorktreeHookApproved(repo, "setup", `cap-${limit + 4}`), true);
});

test("a corrupt approval file reads as empty instead of throwing", async (t) => {
  const root = await tempDir(t);
  const previous = process.env.PI_WEB_DATA_DIR;
  process.env.PI_WEB_DATA_DIR = path.join(root, "data");
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_DATA_DIR;
    else process.env.PI_WEB_DATA_DIR = previous;
  });
  await mkdir(path.join(root, "data"), { recursive: true });
  await writeFile(subject.worktreeHookApprovalsPath(), "{not json");
  assert.equal(await subject.isWorktreeHookApproved(path.join(root, "repo"), "setup", "h"), false);
});
