import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createJiti } from "jiti";

const execFileAsync = promisify(execFile);

const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-base-ref-route-")));
process.env.PI_WEB_FILE_SANDBOX = "1";
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
const previousRootsCache = globalThis.__piAllowedRootsCache;
delete globalThis.__piAllowedRootsCache;
process.env.PI_CODING_AGENT_DIR = path.join(base, "agent");
fs.mkdirSync(process.env.PI_CODING_AGENT_DIR);
test.after(() => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  globalThis.__piAllowedRootsCache = previousRootsCache;
  fs.rmSync(base, { recursive: true, force: true });
});

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST } = await jiti.import("./route.ts");
const { allowFileRoot } = await jiti.import("../../../../lib/file-access.ts");

function git(cwd, ...args) {
  return execFileAsync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args]).then(
    (result) => result.stdout.trim(),
  );
}

async function call(body) {
  const response = await POST(new Request("http://localhost/api/worktrees/base-ref", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }));
  return { status: response.status, body: await response.json() };
}

async function makeRepo() {
  const root = fs.mkdtempSync(path.join(base, "case-"));
  const origin = path.join(root, "origin.git");
  const repo = path.join(root, "repo");
  await execFileAsync("git", ["init", "--bare", "-b", "main", origin]);
  await execFileAsync("git", ["init", "-b", "main", repo]);
  await git(repo, "config", "user.name", "t");
  await git(repo, "config", "user.email", "t@t");
  fs.writeFileSync(path.join(repo, "a.txt"), "1\n");
  await git(repo, "add", "a.txt");
  await git(repo, "commit", "-m", "one");
  const c1 = await git(repo, "rev-parse", "HEAD");
  fs.writeFileSync(path.join(repo, "b.txt"), "2\n");
  await git(repo, "add", "b.txt");
  await git(repo, "commit", "-m", "two");
  const c2 = await git(repo, "rev-parse", "HEAD");
  await git(repo, "remote", "add", "origin", origin);
  await git(repo, "push", "-u", "origin", "main");
  await git(repo, "branch", "topic", c2);
  await git(repo, "push", "-u", "origin", "topic");
  await git(repo, "branch", "-f", "topic", c1);
  allowFileRoot(repo);
  return { repo, c1, c2 };
}

test("inspect, sync and undo through the route", async () => {
  const { repo, c1, c2 } = await makeRepo();
  const inspected = await call({ cwd: repo, branch: "topic", action: "inspect" });
  assert.equal(inspected.status, 200);
  assert.equal(inspected.body.behind, 1);
  assert.equal(inspected.body.eligible, true);

  const synced = await call({
    cwd: repo,
    branch: "topic",
    action: "sync",
    expectedLocalOid: c1,
    expectedRemoteOid: c2,
  });
  assert.equal(synced.status, 200);
  assert.equal(synced.body.status, "synced");

  const undone = await call({
    cwd: repo,
    branch: "topic",
    action: "undo",
    backupBranch: synced.body.backupBranch,
    expectedLocalOid: c2,
  });
  assert.equal(undone.status, 200);
  assert.equal(undone.body.status, "restored");
  assert.equal(await git(repo, "rev-parse", "topic"), c1);
});

test("stale expectations answer 409 without moving refs", async () => {
  const { repo, c1, c2 } = await makeRepo();
  const moved = await git(repo, "commit-tree", await git(repo, "rev-parse", `${c1}^{tree}`), "-p", c1, "-m", "moved");
  await git(repo, "branch", "-f", "topic", moved);
  const stale = await call({
    cwd: repo,
    branch: "topic",
    action: "sync",
    expectedLocalOid: c1,
    expectedRemoteOid: c2,
  });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.reason, "changed");
  assert.equal(await git(repo, "rev-parse", "topic"), moved);
});

test("bad input and disallowed cwd are refused", async () => {
  const { repo } = await makeRepo();
  assert.equal((await call({ cwd: repo, branch: "main" })).status, 400);
  assert.equal((await call({ branch: "main", action: "inspect" })).status, 400);
  assert.equal((await call({ cwd: repo, branch: "main", action: "nope" })).status, 400);
  assert.equal((await call({ cwd: repo, branch: "main", action: "sync" })).status, 400);
  assert.equal((await call({ cwd: path.join(base, "outside"), branch: "main", action: "inspect" })).status, 403);
});
