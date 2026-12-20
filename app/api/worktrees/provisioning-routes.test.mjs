import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

delete process.env.PI_WEB_WORKTREE_BASE_SUFFIX;

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-provisioning-routes-")));
process.env.PI_WEB_FILE_SANDBOX = "1";
process.env.PI_WEB_DATA_DIR = path.join(base, "data");
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRootsCache = globalThis.__piAllowedRootsCache;
const previousAdditionalRoots = globalThis.__piAdditionalAllowedRoots;
delete globalThis.__piAllowedRootsCache;
delete globalThis.__piAdditionalAllowedRoots;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRootsCache;
  globalThis.__piAdditionalAllowedRoots = previousAdditionalRoots;
  delete process.env.PI_WEB_DATA_DIR;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET: listWorktrees, POST: mutateWorktree, DELETE: deleteWorktree } = await jiti.import("./route.ts");
const { POST: readHooks } = await jiti.import("./hooks/route.ts");
const { GET: getProvisioning, POST: actOnProvisioning } = await jiti.import("./provisioning/[id]/route.ts");
const { GET: streamProvisioning } = await jiti.import("./provisioning/[id]/events/route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/file-access.ts");
const { hashWorktreeHookScript } = await jiti.import("../../../lib/worktree-hooks.ts");
const { waitForProvisioning } = await jiti.import("../../../lib/worktree-provisioning.ts");

function git(cwd, ...args) {
  return execFileSync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args], {
    encoding: "utf8",
    stdio: "pipe",
  });
}

async function call(handler, body, params) {
  const request = new Request("http://localhost/api/worktrees", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const response = await handler(request, params ? { params: Promise.resolve(params) } : undefined);
  const text = await response.text();
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = text;
  }
  return { status: response.status, body: parsed };
}

async function makeRepo(name, withConfig = true) {
  const repo = path.join(base, name);
  fs.mkdirSync(repo);
  git(repo, "init", "--quiet", "-b", "main");
  fs.writeFileSync(path.join(repo, ".gitignore"), "node_modules/\n.env\n");
  fs.writeFileSync(path.join(repo, "README.md"), "x\n");
  git(repo, "add", ".gitignore", "README.md");
  git(repo, "commit", "--quiet", "-m", "init");
  fs.mkdirSync(path.join(repo, "node_modules", "pkg"), { recursive: true });
  fs.writeFileSync(path.join(repo, "node_modules", "pkg", "index.js"), "module\n");
  fs.writeFileSync(path.join(repo, ".env"), "SECRET=1\n");
  if (withConfig) {
    fs.writeFileSync(path.join(repo, "aiti.yaml"), [
      "worktree:",
      "  sharedDirectories: [node_modules]",
      "scripts:",
      "  setup: |",
      "    echo setup-ok > setup.txt",
      "  archive: |",
      "    node -e \"require('node:fs').writeFileSync(require('node:path').join(process.env.AITI_ROOT_PATH, 'archive-marker.txt'), 'archived')\"",
      "",
    ].join("\n"));
    fs.writeFileSync(path.join(repo, ".worktreeinclude"), ".env\n");
  }
  allowFileRoot(repo);
  return repo;
}

async function readSse(response) {
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const deadline = Date.now() + 8000;
  while (Date.now() < deadline) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
    if (text.includes("event: done")) break;
  }
  await reader.cancel().catch(() => undefined);
  return text;
}

test("hooks reads aiti.yaml and .worktreeinclude from the primary checkout", async () => {
  const repo = await makeRepo("hooks");
  const result = await call(readHooks, { cwd: repo });
  assert.equal(result.status, 200);
  assert.equal(result.body.projectRoot, repo);
  assert.equal(result.body.config.setup.script, "echo setup-ok > setup.txt");
  assert.equal(result.body.config.setup.hash, hashWorktreeHookScript("echo setup-ok > setup.txt"));
  assert.deepEqual(result.body.config.sharedDirectories, ["node_modules"]);
  assert.deepEqual(result.body.config.includePaths, [".env"]);
  assert.equal(result.body.approved.setup, false);
  assert.ok(result.body.config.archive);

  const revoked = await call(readHooks, { cwd: repo, revoke: "all" });
  assert.equal(revoked.status, 200);
  assert.equal((await call(readHooks, { cwd: path.join(base, "outside") })).status, 403);
});

test("create refuses an unapproved setup, rejects a stale hash, then provisions", async () => {
  const repo = await makeRepo("create");
  const hooks = (await call(readHooks, { cwd: repo })).body;
  const required = await call(mutateWorktree, { cwd: repo, branch: "feat/a", setup: "inherit" });
  assert.equal(required.status, 409);
  assert.equal(required.body.code, "setup_approval_required");
  assert.equal(required.body.setup.hash, hooks.config.setup.hash);

  const stale = await call(mutateWorktree, {
    cwd: repo,
    branch: "feat/a",
    setup: "inherit",
    approvedSetupHash: "0".repeat(64),
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.code, "setup_approval_mismatch");

  const created = await call(mutateWorktree, {
    cwd: repo,
    branch: "feat/a",
    setup: "inherit",
    approvedSetupHash: hooks.config.setup.hash,
  });
  assert.equal(created.status, 200);
  assert.ok(created.body.path);
  assert.ok(created.body.provisioning?.id);
  const done = await waitForProvisioning(created.body.provisioning.id);
  assert.equal(done.state, "ready");
  assert.equal(fs.readFileSync(path.join(created.body.path, "setup.txt"), "utf8").trim(), "setup-ok");
  assert.equal(fs.readFileSync(path.join(created.body.path, ".env"), "utf8"), "SECRET=1\n");
  assert.equal(fs.readFileSync(path.join(created.body.path, "node_modules", "pkg", "index.js"), "utf8"), "module\n");
});

test("a remembered setup approval runs without re-asking; skip still links and copies", async () => {
  const repo = await makeRepo("remember");
  const hooks = (await call(readHooks, { cwd: repo })).body;
  const first = await call(mutateWorktree, {
    cwd: repo,
    branch: "feat/first",
    setup: "inherit",
    approvedSetupHash: hooks.config.setup.hash,
  });
  assert.equal(first.status, 200);
  await waitForProvisioning(first.body.provisioning.id);

  const second = await call(mutateWorktree, { cwd: repo, branch: "feat/second", setup: "inherit" });
  assert.equal(second.status, 200);
  assert.ok(second.body.provisioning);
  assert.equal((await waitForProvisioning(second.body.provisioning.id)).state, "ready");
  assert.ok(fs.existsSync(path.join(second.body.path, "setup.txt")));

  const third = await call(mutateWorktree, { cwd: repo, branch: "feat/third", setup: "skip" });
  assert.equal(third.status, 200);
  assert.equal((await waitForProvisioning(third.body.provisioning.id)).state, "ready");
  assert.equal(fs.existsSync(path.join(third.body.path, "setup.txt")), false);
  assert.equal(fs.readFileSync(path.join(third.body.path, ".env"), "utf8"), "SECRET=1\n");
});

test("a repository without configuration keeps the old response shape", async () => {
  const repo = await makeRepo("plain", false);
  const created = await call(mutateWorktree, { cwd: repo, branch: "feat/plain" });
  assert.equal(created.status, 200);
  assert.deepEqual(Object.keys(created.body).sort(), ["branch", "path"]);
});

test("delete requires archive approval, keeps the worktree on failure, and honors force", async () => {
  const repo = await makeRepo("remove");
  const hooks = (await call(readHooks, { cwd: repo })).body;
  const created = await call(mutateWorktree, { cwd: repo, branch: "feat/remove", setup: "skip" });
  await waitForProvisioning(created.body.provisioning.id);
  const worktreePath = created.body.path;

  const unapproved = await call(deleteWorktree, { cwd: repo, path: worktreePath, runArchiveHook: true });
  assert.equal(unapproved.status, 409);
  assert.equal(unapproved.body.dirty, true);

  const unapprovedArchive = await call(deleteWorktree, {
    cwd: repo,
    path: worktreePath,
    runArchiveHook: true,
    force: true,
  });
  assert.equal(unapprovedArchive.status, 409);
  assert.equal(unapprovedArchive.body.code, "archive_approval_required");

  const dirty = await call(deleteWorktree, {
    cwd: repo,
    path: worktreePath,
    runArchiveHook: true,
    approvedArchiveHash: hooks.config.archive.hash,
  });
  assert.equal(dirty.status, 409);
  assert.equal(dirty.body.dirty, true);
  assert.equal(fs.existsSync(path.join(repo, "archive-marker.txt")), false);

  const removed = await call(deleteWorktree, {
    cwd: repo,
    path: worktreePath,
    runArchiveHook: true,
    approvedArchiveHash: hooks.config.archive.hash,
    force: true,
  });
  assert.equal(removed.status, 200, JSON.stringify(removed.body));
  assert.equal(fs.existsSync(worktreePath), false);
  assert.equal(fs.readFileSync(path.join(repo, "archive-marker.txt"), "utf8"), "archived");
});

test("a failing archive blocks deletion unless forced", async () => {
  const repo = await makeRepo("remove-fail");
  fs.writeFileSync(path.join(repo, "aiti.yaml"), "scripts:\n  archive: exit 5\n");
  const hooks = (await call(readHooks, { cwd: repo })).body;
  const worktreePath = path.join(base, "remove-fail-worktrees", "wt");
  fs.mkdirSync(path.dirname(worktreePath), { recursive: true });
  git(repo, "worktree", "add", "--quiet", "-b", "wt", worktreePath);
  allowFileRoot(worktreePath);

  const failed = await call(deleteWorktree, {
    cwd: repo,
    path: worktreePath,
    runArchiveHook: true,
    approvedArchiveHash: hooks.config.archive.hash,
  });
  assert.equal(failed.status, 409);
  assert.equal(failed.body.code, "archive_hook_failed");
  assert.equal(fs.existsSync(worktreePath), true);

  const forced = await call(deleteWorktree, { cwd: repo, path: worktreePath, force: true });
  assert.equal(forced.status, 200);
  assert.equal(fs.existsSync(worktreePath), false);
});

test("provisioning routes expose the snapshot, the SSE stream, cancel and retry", async () => {
  const repo = await makeRepo("routes");
  const created = await call(mutateWorktree, { cwd: repo, branch: "feat/routes", setup: "skip" });
  const id = created.body.provisioning.id;
  await waitForProvisioning(id);

  const snapshot = await call(getProvisioning, undefined, { id });
  assert.equal(snapshot.status, 200);
  assert.equal(snapshot.body.state, "ready");

  const stream = await streamProvisioning(
    new Request("http://localhost/api/worktrees/provisioning/events"),
    { params: Promise.resolve({ id }) },
  );
  assert.equal(stream.status, 200);
  const text = await readSse(stream);
  assert.match(text, /event: snapshot/);
  assert.match(text, /event: done/);

  const missing = await call(getProvisioning, undefined, { id: "prov_missing" });
  assert.equal(missing.status, 404);

  const failedRepo = await makeRepo("routes-retry");
  fs.writeFileSync(path.join(failedRepo, "aiti.yaml"), "scripts:\n  setup: exit 2\n");
  const failedCreate = await call(mutateWorktree, {
    cwd: failedRepo,
    branch: "feat/retry",
    setup: "inherit",
    approvedSetupHash: hashWorktreeHookScript("exit 2"),
  });
  const failed = await waitForProvisioning(failedCreate.body.provisioning.id);
  assert.equal(failed.state, "failed");
  const retried = await call(actOnProvisioning, { action: "retry" }, { id: failed.id });
  assert.equal(retried.status, 200);
  assert.notEqual(retried.body.id, failed.id);
  assert.equal((await waitForProvisioning(retried.body.id)).state, "failed");
});
