import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-space-routes-")));
process.env.PI_WEB_FILE_SANDBOX = "1";
process.env.PI_WEB_DATA_DIR = path.join(base, "data");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRootsCache = globalThis.__piAllowedRootsCache;
delete globalThis.__piAllowedRootsCache;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRootsCache;
  delete process.env.PI_WEB_DATA_DIR;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST: scanSpace } = await jiti.import("./space/route.ts");
const { POST: previewCleanup } = await jiti.import("./cleanup/preview/route.ts");
const { POST: applyCleanup } = await jiti.import("./cleanup/apply/route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
const { cleanupPlanPath } = await jiti.import("../../../lib/worktree-cleanup.ts");

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    encoding: "utf8",
    stdio: "pipe",
  }).trim();
}

async function call(handler, body) {
  const response = await handler(new Request("http://localhost/api/worktrees", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() };
}

function makeRepo(name) {
  const root = path.join(base, name);
  const repo = path.join(root, "repo");
  const clean = path.join(root, "wt-clean");
  const dirty = path.join(root, "wt-dirty");
  fs.mkdirSync(repo, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", repo]);
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  git(repo, "add", "README.md");
  git(repo, "commit", "-qm", "init");
  git(repo, "worktree", "add", "-q", "-b", "feature/clean", clean);
  git(repo, "worktree", "add", "-q", "-b", "feature/dirty", dirty);
  fs.writeFileSync(path.join(dirty, "untracked.txt"), "dirty\n");
  allowFileRoot(repo);
  return { repo, clean, dirty };
}

test("space returns sizes and state for every worktree", async () => {
  const { repo, clean, dirty } = makeRepo("space");
  const result = await call(scanSpace, { cwd: repo });
  assert.equal(result.status, 200);
  assert.equal(result.body.worktreeCount, 3);
  assert.ok(result.body.totalBytes > 0);
  const byPath = new Map(result.body.worktrees.map((entry) => [entry.path, entry]));
  assert.equal(byPath.get(repo).isMain, true);
  assert.equal(byPath.get(clean).dirty, false);
  assert.equal(byPath.get(dirty).dirty, true);
  assert.equal(byPath.get(clean).merged, true);
});

test("preview and apply remove only the clean merged worktree", async () => {
  const { repo, clean, dirty } = makeRepo("cleanup");
  const preview = await call(previewCleanup, { cwd: repo, rules: { minAgeDays: 0 } });
  assert.equal(preview.status, 200);
  assert.equal(preview.body.eligibleCount, 1);
  assert.ok(fs.existsSync(cleanupPlanPath(preview.body.id)));

  const applied = await call(applyCleanup, { cwd: repo, planId: preview.body.id, planHash: preview.body.planHash });
  assert.equal(applied.status, 200);
  assert.deepEqual(applied.body.removed.map((entry) => entry.path), [clean]);
  assert.equal(fs.existsSync(clean), false);
  assert.equal(fs.existsSync(dirty), true);
  assert.ok(git(repo, "branch", "--list", "feature/clean").includes("feature/clean"));
});

test("apply refuses a mismatched hash, an expired plan and an unknown plan", async () => {
  const { repo, clean } = makeRepo("refusals");
  const preview = await call(previewCleanup, { cwd: repo, rules: { minAgeDays: 0 } });

  const mismatch = await call(applyCleanup, { cwd: repo, planId: preview.body.id, planHash: "0".repeat(64) });
  assert.equal(mismatch.status, 409);
  assert.equal(mismatch.body.code, "hash_mismatch");

  const file = cleanupPlanPath(preview.body.id);
  const stored = JSON.parse(fs.readFileSync(file, "utf8"));
  stored.expiresAt = new Date(Date.now() - 1000).toISOString();
  fs.writeFileSync(file, JSON.stringify(stored));
  const expired = await call(applyCleanup, { cwd: repo, planId: preview.body.id, planHash: preview.body.planHash });
  assert.equal(expired.status, 409);
  assert.equal(expired.body.code, "expired");

  const missing = await call(applyCleanup, { cwd: repo, planId: "plan_missing", planHash: preview.body.planHash });
  assert.equal(missing.status, 404);
  assert.equal(fs.existsSync(clean), true);
});

test("bad input and disallowed cwd are refused", async () => {
  const { repo } = makeRepo("guards");
  assert.equal((await call(scanSpace, {})).status, 400);
  assert.equal((await call(previewCleanup, { cwd: repo, rules: "nope" })).status, 400);
  assert.equal((await call(applyCleanup, { cwd: repo, planId: "x" })).status, 400);
  assert.equal((await call(scanSpace, { cwd: path.join(base, "outside") })).status, 403);
});
