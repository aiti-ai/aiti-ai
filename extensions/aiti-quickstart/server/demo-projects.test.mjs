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
