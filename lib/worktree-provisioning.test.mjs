import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createJiti } from "jiti";

const execFileAsync = promisify(execFile);
const isWindows = process.platform === "win32";
const shell = isWindows ? "powershell" : "bash";

const dataDir = await mkdtemp(path.join(os.tmpdir(), "pi-web-provisioning-data-"));
process.env.PI_WEB_DATA_DIR = dataDir;
test.after(() => rm(dataDir, { recursive: true, force: true }));

const subject = await createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
}).import("./worktree-provisioning.ts");

async function tempDir(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(), "pi-web-provisioning-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function git(cwd, ...args) {
  await execFileAsync("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@t", ...args]);
}

async function makeRepoWithWorktree(t) {
  const root = await tempDir(t);
  const repo = path.join(root, "repo");
  const worktree = path.join(root, "wt");
  await mkdir(repo);
  await execFileAsync("git", ["init", repo]);
  await git(repo, "config", "user.name", "t");
  await git(repo, "config", "user.email", "t@t");
  await writeFile(path.join(repo, "README.md"), "x\n");
  await writeFile(path.join(repo, ".gitignore"), "node_modules/\n.env\n");
  await git(repo, "add", ".gitignore", "README.md");
  await git(repo, "commit", "-m", "init");
  await mkdir(path.join(repo, "node_modules", "pkg"), { recursive: true });
  await writeFile(path.join(repo, "node_modules", "pkg", "index.js"), "module\n");
  await writeFile(path.join(repo, ".env"), "SECRET=1\n");
  await git(repo, "worktree", "add", "-b", "feature/wt", worktree);
  return { root, repo, worktree };
}

function hook(script) {
  return { script, hash: "test-hash", shell };
}

const writeSetup = isWindows
  ? "Write-Output setting-up\nSet-Content -Path setup.txt -Value setup-ok"
  : "echo setting-up\necho setup-ok > setup.txt";
const failSetup = "exit 3";
const sleepSetup = 'echo started\nnode -e "setTimeout(()=>{},30000)"';

test("a job links shared directories, copies includes and runs setup", async (t) => {
  const { repo, worktree } = await makeRepoWithWorktree(t);
  const events = [];
  const started = subject.startProvisioning({
    repoRoot: repo,
    worktreePath: worktree,
    branch: "feature/wt",
    setup: hook(writeSetup),
    sharedDirectories: ["node_modules"],
    includePaths: [".env"],
  });
  subject.subscribeProvisioning(started.id, (event) => events.push(event));
  const done = await subject.waitForProvisioning(started.id);

  assert.equal(done.state, "ready");
  assert.equal(done.exitCode, 0);
  assert.equal((await readFile(path.join(worktree, "setup.txt"), "utf8")).trim(), "setup-ok");
  assert.equal(await readFile(path.join(worktree, ".env"), "utf8"), "SECRET=1\n");
  assert.equal(await readFile(path.join(worktree, "node_modules", "pkg", "index.js"), "utf8"), "module\n");
  assert.ok(events.some((event) => event.type === "state" && event.state === "linking"));
  assert.ok(events.some((event) => event.type === "state" && event.state === "copying"));
  assert.ok(events.some((event) => event.type === "state" && event.state === "setup"));
  assert.ok(events.some((event) => event.type === "done" && event.state === "ready"));

  const persisted = await subject.getProvisioningSnapshot(started.id);
  assert.equal(persisted.state, "ready");
  assert.ok(persisted.logTail.length > 0);
});

test("a failed setup keeps the worktree and reports the exit code", async (t) => {
  const { repo, worktree } = await makeRepoWithWorktree(t);
  const started = subject.startProvisioning({
    repoRoot: repo,
    worktreePath: worktree,
    branch: "feature/wt",
    setup: hook(failSetup),
    sharedDirectories: [],
    includePaths: [],
  });
  const done = await subject.waitForProvisioning(started.id);
  assert.equal(done.state, "failed");
  assert.equal(done.exitCode, 3);
  assert.match(done.error, /code 3/);
  assert.equal(await readFile(path.join(worktree, "README.md"), "utf8"), "x\n");
});

test("cancel stops a running setup and ends in cancelled", async (t) => {
  const { repo, worktree } = await makeRepoWithWorktree(t);
  const started = subject.startProvisioning({
    repoRoot: repo,
    worktreePath: worktree,
    branch: "feature/wt",
    setup: hook(sleepSetup),
    sharedDirectories: [],
    includePaths: [],
  });
  await new Promise((resolve) => {
    let timer;
    const unsubscribe = subject.subscribeProvisioning(started.id, (event) => {
      if (event.type === "output" && event.text.includes("started")) {
        clearTimeout(timer);
        unsubscribe();
        resolve();
      }
    });
    timer = setTimeout(() => {
      unsubscribe();
      resolve();
    }, 2000);
  });
  assert.equal(subject.cancelProvisioning(started.id), true);
  const done = await subject.waitForProvisioning(started.id);
  assert.equal(done.state, "cancelled");
  assert.equal(subject.cancelProvisioning(started.id), false);
});

test("a setup timeout fails the job", async (t) => {
  const { repo, worktree } = await makeRepoWithWorktree(t);
  const previous = process.env.PI_WEB_WORKTREE_SETUP_TIMEOUT_MS;
  process.env.PI_WEB_WORKTREE_SETUP_TIMEOUT_MS = "500";
  t.after(() => {
    if (previous === undefined) delete process.env.PI_WEB_WORKTREE_SETUP_TIMEOUT_MS;
    else process.env.PI_WEB_WORKTREE_SETUP_TIMEOUT_MS = previous;
  });
  const started = subject.startProvisioning({
    repoRoot: repo,
    worktreePath: worktree,
    branch: "feature/wt",
    setup: hook('node -e "setTimeout(()=>{},30000)"'),
    sharedDirectories: [],
    includePaths: [],
  });
  const done = await subject.waitForProvisioning(started.id);
  assert.equal(done.state, "failed");
  assert.match(done.error, /timed out/);
});

test("a retry starts a new job for a failed one", async (t) => {
  const { repo, worktree } = await makeRepoWithWorktree(t);
  const started = subject.startProvisioning({
    repoRoot: repo,
    worktreePath: worktree,
    branch: "feature/wt",
    setup: hook(failSetup),
    sharedDirectories: [],
    includePaths: [],
  });
  const failed = await subject.waitForProvisioning(started.id);
  assert.equal(failed.state, "failed");
  const retried = subject.retryProvisioning(started.id);
  assert.ok(retried);
  assert.notEqual(retried.id, started.id);
  const second = await subject.waitForProvisioning(retried.id);
  assert.equal(second.state, "failed");
});

test("archive hook runs before removal and reports failures", async (t) => {
  const { repo, worktree } = await makeRepoWithWorktree(t);
  const marker = path.join(worktree, "archive.txt");
  const ok = await subject.runArchiveHook({
    repoRoot: repo,
    worktreePath: worktree,
    script: hook(isWindows ? "Set-Content -Path archive.txt -Value archived" : "echo archived > archive.txt"),
  });
  assert.equal(ok.ok, true);
  assert.equal((await readFile(marker, "utf8")).trim(), "archived");

  const bad = await subject.runArchiveHook({
    repoRoot: repo,
    worktreePath: worktree,
    script: hook("exit 4"),
  });
  assert.equal(bad.ok, false);
  assert.equal(bad.exitCode, 4);
});

test("a persisted non-terminal job reads as interrupted after a restart", async (t) => {
  const { repo, worktree } = await makeRepoWithWorktree(t);
  const started = subject.startProvisioning({
    repoRoot: repo,
    worktreePath: worktree,
    branch: "feature/wt",
    setup: null,
    sharedDirectories: [],
    includePaths: [],
  });
  const done = await subject.waitForProvisioning(started.id);
  assert.equal(done.state, "ready");

  const stateFile = path.join(dataDir, "worktree-provisioning", started.id, "state.json");
  const persisted = JSON.parse(await readFile(stateFile, "utf8"));
  persisted.state = "setup";
  await writeFile(stateFile, JSON.stringify(persisted));

  subject.resetWorktreeProvisioningForTests();
  const reread = await subject.getProvisioningSnapshot(started.id);
  assert.equal(reread.state, "interrupted");
});

test("an unknown job id has no snapshot", async () => {
  subject.resetWorktreeProvisioningForTests();
  assert.equal(await subject.getProvisioningSnapshot("prov_missing"), null);
});
