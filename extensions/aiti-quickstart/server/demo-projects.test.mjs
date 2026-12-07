/**
 * aiti-quickstart · demo-projects pure logic + offline find-first release.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-quickstart/server/demo-projects.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

// node_modules symlink fallback so "@aiti-ai/ext-shared/*" resolves in a repo checkout.
{
  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
  const nmTarget = join(repoRoot, "node_modules", "@aiti-ai");
  const nmLink = join(nmTarget, "ext-shared");
  if (!existsSync(nmLink)) {
    try {
      const { mkdirSync: mk, symlinkSync } = await import("node:fs");
      mk(nmTarget, { recursive: true });
      const installed = join(process.env.HOME ?? "", ".pi", "web-dev", "node_modules", "@aiti-ai", "ext-shared");
      symlinkSync(existsSync(installed) ? installed : join(repoRoot, "extensions", "_shared"), nmLink, "dir");
    } catch { /* rely on the existing resolution path */ }
  }
}

const mod = await import(pathToFileURL(join(dirname(fileURLToPath(import.meta.url)), "demo-projects.ts")).href);

test("documentsDir：darwin / win32 / linux XDG / 覆盖变量", () => {
  assert.equal(mod.documentsDir({ platform: "darwin", home: "/Users/u" }), "/Users/u/Documents");

  const winNoOneDrive = mod.documentsDir({ platform: "win32", home: "C:\\Users\\u", env: {}, exists: () => false });
  assert.equal(winNoOneDrive, join("C:\\Users\\u", "Documents"));

  const winOneDrive = mod.documentsDir({
    platform: "win32",
    home: "C:\\Users\\u",
    env: { OneDrive: "C:\\Users\\u\\OneDrive" },
    exists: (p) => p.toLowerCase().includes("onedrive"),
  });
  assert.ok(/OneDrive[\\/]Documents$/.test(winOneDrive), winOneDrive);

  const xdg = mod.documentsDir({
    platform: "linux",
    home: "/home/u",
    env: {},
    readText: (p) => (p.endsWith("user-dirs.dirs") ? 'XDG_DOCUMENTS_DIR="$HOME/文档"\n' : null),
  });
  assert.equal(xdg, "/home/u/文档");

  const plain = mod.documentsDir({ platform: "linux", home: "/home/u", env: {}, readText: () => null });
  assert.equal(plain, "/home/u/Documents");

  const override = mod.documentsDir({ platform: "linux", home: "/home/u", env: { AITI_DEMO_ROOT: "/tmp/custom" } });
  assert.equal(override, "/tmp/custom");
});

test("demoRoot：默认 Documents/aiti-projects，AITI_DEMO_ROOT 直接作为最终根", () => {
  assert.equal(mod.demoRoot({ platform: "darwin", home: "/Users/u", env: {} }), "/Users/u/Documents/aiti-projects");
  assert.equal(mod.demoRoot({ platform: "darwin", home: "/Users/u", env: { AITI_DEMO_ROOT: "/tmp/x" } }), "/tmp/x");
});

test("sanitizeZipPath：拒绝绝对路径 / 盘符 / ..，正常路径分段", () => {
  assert.deepEqual(mod.sanitizeZipPath("vue-demo/src/App.vue"), ["vue-demo", "src", "App.vue"]);
  assert.deepEqual(mod.sanitizeZipPath("demo\\README.md"), ["demo", "README.md"]);
  assert.equal(mod.sanitizeZipPath("/etc/passwd"), null);
  assert.equal(mod.sanitizeZipPath("C:\\Windows\\x"), null);
  assert.equal(mod.sanitizeZipPath("../outside"), null);
  assert.equal(mod.sanitizeZipPath("a/../../b"), null);
  assert.equal(mod.sanitizeZipPath(""), null);
});

test("releaseDemos：两个目录都在时走离线 fast-path（不联网、不覆盖）", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "qs-demos-"));
  const saved = process.env.AITI_DEMO_ROOT;
  try {
    const root = join(tmp, "aiti-projects");
    mkdirSync(join(root, "gomoku-vue-demo"), { recursive: true });
    mkdirSync(join(root, "aiti-extension-demo"), { recursive: true });
    process.env.AITI_DEMO_ROOT = root;
    process.env.AITI_DEMOS_BASE = "http://127.0.0.1:9/should-not-be-fetched";

    const result = await mod.releaseDemos({ configDir: join(tmp, "data"), cacheDir: join(tmp, "cache") });
    assert.equal(result.ok, true);
    assert.equal(result.root, root);
    assert.equal(result.items.length, 2);
    assert.ok(result.items.every((item) => item.state === "existing"));
    assert.ok(existsSync(join(root, "README.md")));
    assert.match(readFileSync(join(root, "README.md"), "utf8"), /gomoku-vue-demo/);
  } finally {
    if (saved === undefined) delete process.env.AITI_DEMO_ROOT;
    else process.env.AITI_DEMO_ROOT = saved;
    delete process.env.AITI_DEMOS_BASE;
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("writeRootReadmes：英文 + 中文两个文件、缺失即写、我们自己的旧版会刷新", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "qs-readme-"));
  try {
    const root = join(tmp, "aiti-projects");
    mkdirSync(join(root, "gomoku-vue-demo"), { recursive: true });
    mkdirSync(join(root, "aiti-extension-demo"), { recursive: true });
    const saved = process.env.AITI_DEMO_ROOT;
    process.env.AITI_DEMO_ROOT = root;
    // Offline: both folders exist and no manifest is reachable.
    process.env.AITI_DEMOS_BASE = "http://127.0.0.1:9/offline";

    await mod.releaseDemos({ configDir: join(tmp, "data"), cacheDir: join(tmp, "cache") });
    const en = readFileSync(join(root, "README.md"), "utf8");
    const zh = readFileSync(join(root, "README.zh-CN.md"), "utf8");
    assert.match(en, /^<!-- aiti-projects-readme:\d+ -->/);
    assert.match(zh, /^<!-- aiti-projects-readme:\d+ -->/);
    assert.match(en, /built-in demo projects/);
    assert.match(zh, /内置 demo 项目/);
    assert.ok(en.includes("README.zh-CN.md") && zh.includes("README.md"), "cross links");

    // Outdated generated file (older marker) is refreshed; a user-owned file is left alone.
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(root, "README.md"), "<!-- aiti-projects-readme:1 -->\n# old\n");
    writeFileSync(join(root, "README.zh-CN.md"), "# 我的笔记\n");
    await mod.releaseDemos({ configDir: join(tmp, "data"), cacheDir: join(tmp, "cache") });
    assert.match(readFileSync(join(root, "README.md"), "utf8"), new RegExp(`aiti-projects-readme:${mod.README_VERSION}`));
    assert.equal(readFileSync(join(root, "README.zh-CN.md"), "utf8"), "# 我的笔记\n", "user file untouched");

    if (saved === undefined) delete process.env.AITI_DEMO_ROOT;
    else process.env.AITI_DEMO_ROOT = saved;
    delete process.env.AITI_DEMOS_BASE;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
});

test("writeRootReadmes：上一版无标记的自动生成 README 会被英文版替换", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "qs-readme-legacy-"));
  const saved = process.env.AITI_DEMO_ROOT;
  const savedBase = process.env.AITI_DEMOS_BASE;
  try {
    const root = join(tmp, "aiti-projects");
    mkdirSync(join(root, "gomoku-vue-demo"), { recursive: true });
    mkdirSync(join(root, "aiti-extension-demo"), { recursive: true });
    const { writeFileSync } = await import("node:fs");
    writeFileSync(join(root, "README.md"), "# aiti-projects · 内置 demo 项目\n\n这个目录由 aiti-agent 的「快速上手」释放，包含两套 demo。\n");
    process.env.AITI_DEMO_ROOT = root;
    process.env.AITI_DEMOS_BASE = "http://127.0.0.1:9/offline";
    await mod.releaseDemos({ configDir: join(tmp, "data"), cacheDir: join(tmp, "cache") });
    const en = readFileSync(join(root, "README.md"), "utf8");
    assert.match(en, new RegExp(`aiti-projects-readme:${mod.README_VERSION}`));
    assert.match(en, /built-in demo projects/);
    assert.match(readFileSync(join(root, "README.zh-CN.md"), "utf8"), /内置 demo 项目/);
  } finally {
    if (saved === undefined) delete process.env.AITI_DEMO_ROOT;
    else process.env.AITI_DEMO_ROOT = saved;
    if (savedBase === undefined) delete process.env.AITI_DEMOS_BASE;
    else process.env.AITI_DEMOS_BASE = savedBase;
    rmSync(tmp, { recursive: true, force: true });
  }
});

/** Build a tiny manifest + zips on a local HTTP server so the release flow can be exercised. */
async function withLocalDemos(fn) {
  const { createServer } = await import("node:http");
  const crypto = await import("node:crypto");
  const makeZip = (name, files) => {
    // Minimal store-only zip writer (one file per entry, no compression).
    const chunks = [];
    const central = [];
    let offset = 0;
    for (const [path, content] of Object.entries(files)) {
      const data = Buffer.from(content, "utf8");
      const nameBuf = Buffer.from(path, "utf8");
      const crc = (() => {
        let c, crcTable = [];
        for (let n = 0; n < 256; n++) { c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; crcTable[n] = c >>> 0; }
        let v = 0xffffffff;
        for (const b of data) v = crcTable[(v ^ b) & 0xff] ^ (v >>> 8);
        return (v ^ 0xffffffff) >>> 0;
      })();
      const local = Buffer.alloc(30);
      local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0, 6);
      local.writeUInt16LE(0, 8); local.writeUInt32LE(crc, 14); local.writeUInt32LE(data.length, 18);
      local.writeUInt32LE(data.length, 22); local.writeUInt16LE(nameBuf.length, 26); local.writeUInt16LE(0, 28);
      chunks.push(local, nameBuf, data);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(0, 8); cd.writeUInt16LE(0, 10); cd.writeUInt32LE(crc, 16);
      cd.writeUInt32LE(data.length, 20); cd.writeUInt32LE(data.length, 24);
      cd.writeUInt16LE(nameBuf.length, 28); cd.writeUInt32LE(0, 42 - 4);
      const cdBuf = Buffer.concat([cd, nameBuf]);
      cdBuf.writeUInt32LE(offset, 42);
      central.push(cdBuf);
      offset += local.length + nameBuf.length + data.length;
    }
    const centralBuf = Buffer.concat(central);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(central.length, 8); end.writeUInt16LE(central.length, 10);
    end.writeUInt32LE(centralBuf.length, 12); end.writeUInt32LE(offset, 16);
    return Buffer.concat([...chunks, centralBuf, end]);
  };

  const demos = {
    "gomoku-vue-demo": makeZip("gomoku-vue-demo", { "gomoku-vue-demo/README.md": "v1\n", "gomoku-vue-demo/src/game.js": "// game\n" }),
  };
  const sha = (buf) => crypto.createHash("sha256").update(buf).digest("hex");
  const manifest = {
    schema: 1,
    generatedAt: new Date().toISOString(),
    demos: [{ id: "gomoku-vue-demo", name: "Gomoku", file: "gomoku-vue-demo.zip", sha256: sha(demos["gomoku-vue-demo"]), version: "1.0.0" }],
  };
  const server = createServer((req, res) => {
    if (req.url?.startsWith("/manifest.json")) { res.setHeader("content-type", "application/json"); res.end(JSON.stringify(manifest)); return; }
    if (req.url?.startsWith("/gomoku-vue-demo.zip")) { res.setHeader("content-type", "application/zip"); res.end(demos["gomoku-vue-demo"]); return; }
    res.statusCode = 404; res.end("nope");
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${server.address().port}`;
  const tmp = mkdtempSync(join(tmpdir(), "qs-release-"));
  const savedRoot = process.env.AITI_DEMO_ROOT;
  const savedBase = process.env.AITI_DEMOS_BASE;
  process.env.AITI_DEMO_ROOT = join(tmp, "aiti-projects");
  process.env.AITI_DEMOS_BASE = base;
  try {
    return await fn({ root: process.env.AITI_DEMO_ROOT, tmp, base, makeZip, sha, bump: (files, version) => {
      const zip = makeZip("gomoku-vue-demo", files);
      demos["gomoku-vue-demo"] = zip;
      manifest.demos = [{ id: "gomoku-vue-demo", name: "Gomoku", file: "gomoku-vue-demo.zip", sha256: sha(zip), version }];
    } });
  } finally {
    await new Promise((done) => server.close(done));
    if (savedRoot === undefined) delete process.env.AITI_DEMO_ROOT; else process.env.AITI_DEMO_ROOT = savedRoot;
    if (savedBase === undefined) delete process.env.AITI_DEMOS_BASE; else process.env.AITI_DEMOS_BASE = savedBase;
    rmSync(tmp, { recursive: true, force: true });
  }
}

test("release：本地改过的目录 → blocked（不替换、给出可用版本），force 后替换并保留 .prev", async () => {
  const { writeFileSync } = await import("node:fs");
  await withLocalDemos(async ({ root, tmp, bump, makeZip }) => {
    const ctx = { configDir: join(tmp, "data"), cacheDir: join(tmp, "cache") };
    const first = await mod.releaseDemos(ctx);
    assert.equal(first.items[0].state, "created");
    const dir = join(root, "gomoku-vue-demo");

    // A newer release ships v2, but the user edited the folder.
    writeFileSync(join(dir, "README.md"), "local notes\n");
    bump({ "gomoku-vue-demo/README.md": "v2\n" }, "2.0.0");
    const second = await mod.releaseDemos(ctx);
    assert.equal(second.items[0].state, "blocked");
    assert.equal(second.items[0].blockedReason, "modified");
    assert.equal(second.items[0].availableVersion, "2.0.0");
    assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "local notes\n", "not replaced");

    // Force replaces it and keeps the previous copy.
    const forced = await mod.releaseDemos(ctx, { force: ["gomoku-vue-demo"] });
    assert.equal(forced.items[0].state, "updated");
    assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "v2\n");
    assert.equal(readFileSync(join(root, ".prev-gomoku-vue-demo", "README.md"), "utf8"), "local notes\n");

    // Untouched folder with a newer release updates without force.
    bump({ "gomoku-vue-demo/README.md": "v3\n" }, "3.0.0");
    const third = await mod.releaseDemos(ctx);
    assert.equal(third.items[0].state, "updated");
    assert.equal(readFileSync(join(dir, "README.md"), "utf8"), "v3\n");
  });
});
