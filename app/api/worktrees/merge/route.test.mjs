import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-merge-routes-")));
process.env.PI_WEB_FILE_SANDBOX = "1";
process.env.PI_WEB_DATA_DIR = path.join(base, "data");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRootsCache = globalThis.__piAllowedRootsCache;
delete globalThis.__piAllowedRootsCache;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);
// The route's git inherits this process env: pin the config lookup to the
// sandbox so the test neither reads the machine's global identity nor passes
// only where one happens to exist (CI runners have none).
const previousGitConfigGlobal = process.env.GIT_CONFIG_GLOBAL;
const previousGitConfigNosystem = process.env.GIT_CONFIG_NOSYSTEM;
process.env.GIT_CONFIG_GLOBAL = path.join(base, "empty-gitconfig");
fs.writeFileSync(process.env.GIT_CONFIG_GLOBAL, "");
process.env.GIT_CONFIG_NOSYSTEM = "1";
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  if (previousGitConfigGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL;
  else process.env.GIT_CONFIG_GLOBAL = previousGitConfigGlobal;
  if (previousGitConfigNosystem === undefined) delete process.env.GIT_CONFIG_NOSYSTEM;
  else process.env.GIT_CONFIG_NOSYSTEM = previousGitConfigNosystem;
  globalThis.__piAllowedRootsCache = previousRootsCache;
  delete process.env.PI_WEB_DATA_DIR;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST: mergeRoute } = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("../../../../lib/file-access.ts");

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

async function call(body) {
  const response = await mergeRoute(new Request("http://localhost/api/worktrees/merge", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() };
}

function makeRepo(name, { conflict = false } = {}) {
  const root = path.join(base, name);
  const repo = path.join(root, "repo");
  const feature = path.join(root, "feature");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  // Repo-local identity: the route's git runs without `-c` overrides and must
  // be able to create commits (a clean no-ff merge) on runners with no global
  // gitconfig identity. Linked worktrees share this config.
  git(repo, "config", "user.name", "t");
  git(repo, "config", "user.email", "t@t");
  git(repo, "config", "commit.gpgsign", "false");
  fs.writeFileSync(path.join(repo, "README.md"), "base\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-qm", "init");
  git(repo, "worktree", "add", "-q", "-b", "feature", feature);
  if (conflict) {
    fs.writeFileSync(path.join(feature, "README.md"), "feature\n");
    git(feature, "commit", "-qam", "feature edit");
    fs.writeFileSync(path.join(repo, "README.md"), "main\n");
    git(repo, "commit", "-qam", "main edit");
  } else {
    fs.writeFileSync(path.join(feature, "a.txt"), "a\n");
    git(feature, "add", "a.txt");
    git(feature, "commit", "-qm", "feature work");
  }
  allowFileRoot(repo);
  return { repo, feature };
}

test("preview reports fast_forward without writing", async () => {
  const { repo, feature } = makeRepo("preview");
  const before = git(repo, "rev-parse", "HEAD");
  const result = await call({ cwd: repo, worktreePath: feature, action: "preview" });
  assert.equal(result.status, 200);
  assert.equal(result.body.state, "fast_forward");
  assert.equal(git(repo, "rev-parse", "HEAD"), before);
});

test("merge validates its parameters", async () => {
  const { repo, feature } = makeRepo("params");
  const result = await call({ cwd: repo, worktreePath: feature, action: "merge" });
  assert.equal(result.status, 400);
  assert.match(result.body.error, /strategy/);
});

test("merge with cleanup removes the worktree and branch", async () => {
  const { repo, feature } = makeRepo("cleanup");
  const head = git(repo, "rev-parse", "HEAD");
  const result = await call({
    cwd: repo, worktreePath: feature, action: "merge",
    strategy: "ff", expectedTargetHead: head, cleanup: true,
  });
  assert.equal(result.status, 200);
  assert.equal(result.body.merged, true);
  assert.equal(result.body.cleanup.removed, true);
  assert.equal(result.body.cleanup.branchDeleted, true);
  assert.equal(fs.existsSync(feature), false);
});

test("a conflicting merge answers 409 and abort restores the target", async () => {
  const { repo, feature } = makeRepo("conflict", { conflict: true });
  const head = git(repo, "rev-parse", "HEAD");
  const merge = await call({
    cwd: repo, worktreePath: feature, action: "merge",
    strategy: "no-ff", expectedTargetHead: head,
  });
  assert.equal(merge.status, 409);
  assert.equal(merge.body.code, "conflict");
  assert.deepEqual(merge.body.conflicts, ["README.md"]);

  const abort = await call({ cwd: repo, worktreePath: feature, action: "abort", expectedTargetHead: head });
  assert.equal(abort.status, 200);
  assert.equal(abort.body.ok, true);
  assert.throws(() => git(repo, "rev-parse", "-q", "--verify", "MERGE_HEAD"));
});

test("unknown action is rejected", async () => {
  const { repo, feature } = makeRepo("unknown");
  const result = await call({ cwd: repo, worktreePath: feature, action: "bogus" });
  assert.equal(result.status, 400);
});
