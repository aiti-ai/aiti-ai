import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { NextRequest } from "next/server.js";
import { createJiti } from "jiti";

const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-files-route-")));
fs.writeFileSync(path.join(root, "gitconfig"), "");
process.env.PI_CODING_AGENT_DIR = path.join(root, "agent");
process.env.GIT_CONFIG_NOSYSTEM = "1";
process.env.GIT_CONFIG_GLOBAL = path.join(root, "gitconfig");
process.env.XDG_CONFIG_HOME = path.join(root, "xdg");
process.env.GIT_CEILING_DIRECTORIES = root;
process.env.PI_WEB_FILE_SANDBOX = "1"; // 合并：上游安全测试假设文件沙箱强制执行（本地默认关，测试内显式开）
test.after(() => fs.rmSync(root, { recursive: true, force: true }));

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { GET, POST } = await jiti.import("./[...path]/route.ts");
const { allowFileRoot } = await jiti.import("../../../lib/allowed-roots.ts");
allowFileRoot(root);

function write(filePath, content = "") {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
}

function request(filePath, type, query = "") {
  // 合并契约：路径不进 URL，读走 POST /api/files/get（body 带 path+type；hidden 等开关仍走 query）
  return POST(
    new NextRequest(`http://localhost/api/files/get${query}`, {
      method: "POST", headers: { host: "localhost", "Content-Type": "application/json" },
      body: JSON.stringify({ path: filePath, type: type.split("&")[0] }),
    }),
    { params: Promise.resolve({ path: ["get"] }) },
  );
}

async function listNames(dir) {
  const response = await request(dir, "list");
  assert.equal(response.status, 200);
  const { entries } = await response.json();
  return entries.map((entry) => entry.name);
}

test("lists a tracked build/ in a Git work tree and hides what it ignores", async () => {
  const repo = path.join(root, "repo");
  write(path.join(repo, ".gitignore"), "dist/\n");
  write(path.join(repo, "build/index.js"));
  write(path.join(repo, "dist/bundle.js"), "bundle");
  write(path.join(repo, "src/main.ts"));
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "add", ".gitignore", "build", "src"]);

  assert.deepEqual(await listNames(repo), ["build", "src", ".gitignore"]);

  // Visibility only: an ignored file is still readable by its path.
  const read = await request(path.join(repo, "dist/bundle.js"), "read");
  assert.equal(read.status, 200);
  assert.equal((await read.json()).content, "bundle");
});

test("a directory opened inside an ignored tree still lists its entries", async () => {
  const repo = path.join(root, "repo-open-ignored");
  write(path.join(repo, ".gitignore"), "artifacts/\n");
  write(path.join(repo, "artifacts/videos/run.mp4"), "v");
  write(path.join(repo, "artifacts/report.json"), "{}");
  write(path.join(repo, "src/main.ts"));
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "add", ".gitignore", "src"]);

  // From the repository root the ignored folder itself stays hidden.
  assert.deepEqual(await listNames(repo), ["src", ".gitignore"]);

  // Opened directly it is not a dead end: entries inherit the reason (dimmed in the UI).
  const response = await request(path.join(repo, "artifacts"), "list");
  assert.equal(response.status, 200);
  const { entries } = await response.json();
  assert.deepEqual(
    entries.map(({ name, hidden }) => ({ name, hidden })),
    [
      { name: "videos", hidden: "ignored" },
      { name: "report.json", hidden: "ignored" },
    ],
  );

  // And the nested folder opens in turn.
  const nested = await request(path.join(repo, "artifacts/videos"), "list");
  assert.equal(nested.status, 200);
  assert.deepEqual((await nested.json()).entries.map((e) => e.name), ["run.mp4"]);
});

test("keeps the name list for a directory outside Git", async () => {
  const plain = path.join(root, "plain");
  write(path.join(plain, "build/index.js"));
  write(path.join(plain, "node_modules/pkg/index.js"));
  write(path.join(plain, "src/main.ts"));

  assert.deepEqual(await listNames(plain), ["src"]);
});

test("hidden=1 also lists ignored and name-list entries with their reason, never .git", async () => {
  const repo = path.join(root, "repo-hidden");
  write(path.join(repo, ".gitignore"), "dist/\n");
  write(path.join(repo, "dist/bundle.js"));
  write(path.join(repo, "src/main.ts"));
  execFileSync("git", ["-C", repo, "init", "-q"]);
  execFileSync("git", ["-C", repo, "add", ".gitignore", "src"]);

  const response = await request(repo, "list", "?hidden=1");
  assert.equal(response.status, 200);
  const { entries } = await response.json();
  // 合并契约（本地特性）：.git 归入 ignored 原因，随 hidden 开关显隐（上游是永不列出）
  assert.deepEqual(
    entries.map(({ name, hidden }) => ({ name, hidden })),
    [
      { name: ".git", hidden: "ignored" },
      { name: "dist", hidden: "ignored" },
      { name: "src", hidden: undefined },
      { name: ".gitignore", hidden: undefined },
    ],
  );
  // 上游意图保留：不开 hidden=1 时 .git 与 ignored 一律不出现
  const noHidden = await request(repo, "list");
  assert.equal(noHidden.status, 200);
  assert.deepEqual((await noHidden.json()).entries.map((e) => e.name), ["src", ".gitignore"]);

  const plain = path.join(root, "plain-hidden");
  write(path.join(plain, "node_modules/pkg/index.js"));
  write(path.join(plain, "src/main.ts"));
  const plainResponse = await request(plain, "list", "?hidden=1");
  const plainEntries = (await plainResponse.json()).entries;
  assert.deepEqual(
    plainEntries.map(({ name, hidden }) => ({ name, hidden })),
    [{ name: "node_modules", hidden: "excluded" }, { name: "src", hidden: undefined }],
  );
});
