/**
 * aiti-extman shared-deps 区间合并单测。
 *
 * 钉死的 bug：共享根只有一份物理拷贝，同名依赖的多条区间旧实现直接 `a || b` 拼接——
 * npm 见「已装的 0.1.4 满足 `^0.1.3 || ^0.1.4 || ^0.1.5`」就不动手，于是声明 `^0.1.5`
 * 的扩展永远装不上它要的新 API（实测把 aiti-qoder-agent v0.4.0 卡在门外，reconcile 每轮
 * 报 ✓ 却把 node_modules 钉回旧版）。同族区间必须取交集（下界最高那条）。
 *
 * shared-deps.ts 走 `./installer.js` 兄弟引用（jiti 才做 .js→.ts 映射），且 installer 还拉
 * 部署态才有的 check-client.mjs → 照仓库范式 esbuild 打包，把 installer 这条边外部化 +
 * 桩替（本文件只用 mergeSpecs/collectDeps 两个纯函数，不碰 npm 调用）。
 *
 * Run: node scripts/test-web-ext.mjs --only aiti-extman
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runEsbuild } from "@aiti-ai/ext-shared/esbuild-bin";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = join(here, "..", "..");

const dir = mkdtempSync(join(tmpdir(), "extman-shared-deps-"));
const bundle = join(dir, "shared-deps.mjs");
writeFileSync(join(dir, "package.json"), '{"type":"module"}\n'); // else the stub reads as CJS in ESM
writeFileSync(join(dir, "installer.js"), [
  "let handler = async () => { throw new Error('not used in tests'); };",
  "export function setNpmHandler(fn) { handler = fn; }",
  "export const runNpm = (...args) => handler(...args);",
  "",
].join("\n"));
await runEsbuild(join(repoRoot, "node_modules", "esbuild", "bin", "esbuild"), [
  join(here, "shared-deps.ts"), "--bundle", "--format=esm", "--platform=node",
  "--external:./installer.js", `--outfile=${bundle}`, "--log-level=error",
]);
const { mergeSpecs, collectDeps, pruneShadowedSharedPackage, reconcile } = await import(pathToFileURL(bundle).href);
const npmStub = await import(pathToFileURL(join(dir, "installer.js")).href);

test.after(() => { rmSync(dir, { recursive: true, force: true }); });

test("mergeSpecs: 同族 caret 取交集（最高下界），不再拼 ||", () => {
  assert.equal(mergeSpecs(["^0.1.3", "^0.1.5", "^0.1.0"]), "^0.1.5");
});

test("mergeSpecs: 单条声明原样返回（幂等，不制造无谓的根 package.json 重写）", () => {
  assert.equal(mergeSpecs(["^0.1.5"]), "^0.1.5");
  assert.equal(mergeSpecs(["18.3.1"]), "18.3.1");
  assert.equal(mergeSpecs(["^3.4.0 || ^2.10.0"]), "^3.4.0 || ^2.10.0", "扩展自带的复杂 spec 不被改写");
});

test("mergeSpecs: 跨 major 互斥时退回 ||（单拷贝没有交集，交回 npm 自选）", () => {
  assert.equal(mergeSpecs(["^1.0.0", "^2.0.0"]), "^1.0.0 || ^2.0.0");
});

test("mergeSpecs: 0.x 的 caret 上界按 npm 语义判（^0.1 锁 minor / ^0.0 锁 patch）", () => {
  assert.equal(mergeSpecs(["^0.1.3", "^0.2.0"]), "^0.1.3 || ^0.2.0", "^0.1.x 装不下 0.2.0");
  assert.equal(mergeSpecs(["~1.2.3", "1.2.9"]), "1.2.9", "~ 锁 major.minor，1.2.9 同时在两区间内");
  assert.equal(mergeSpecs(["^1.2.3", "~1.9.0"]), "~1.9.0", "高下界 ~1.9.0 落在 ^1.2.3 窗口内");
  assert.equal(mergeSpecs(["^0.0.3", "^0.0.5"]), "^0.0.3 || ^0.0.5", "^0.0.x 精确锁 patch");
});

test("mergeSpecs: 精确版本与更高区间冲突时退回 ||", () => {
  assert.equal(mergeSpecs(["1.0.0", "^2.0.0"]), "1.0.0 || ^2.0.0");
});

test("collectDeps: 多扩展冲突声明合并成一条能升级的区间（真实根形态）", () => {
  // 测试环境可能带着全局 PI_WEB_PKG_DIR（宿主/server 会话）——必须钉死为无，
  // 否则真实捆绑根的声明会汇入这个假根的 union
  const prevPkg = process.env.PI_WEB_PKG_DIR;
  delete process.env.PI_WEB_PKG_DIR;
  try {
    const root = join(dir, "extensions");
    for (const [ext, deps] of [
      ["aiti-old", { "@aiti-ai/ext-shared": "^0.1.3", react: "18.3.1" }],
      ["aiti-mid", { "@aiti-ai/ext-shared": "^0.1.4" }],
      ["aiti-new", { "@aiti-ai/ext-shared": "^0.1.5", "some-pkg": ">=2.0.0" }],
    ]) {
      const one = join(root, ext);
      mkdirSync(one, { recursive: true });
      writeFileSync(join(one, "package.json"), JSON.stringify({ name: ext, dependencies: deps }));
    }
    const { deps } = collectDeps(root);
    assert.equal(deps["@aiti-ai/ext-shared"], "^0.1.5", "取交集 → npm 必须升到 0.1.5+");
    assert.equal(deps.react, "18.3.1");
    assert.equal(deps["some-pkg"], ">=2.0.0", "复杂 spec 原样保留");
  } finally {
    if (prevPkg !== undefined) process.env.PI_WEB_PKG_DIR = prevPkg;
  }
});

test("pruneShadowedSharedPackage: 删掉每扩展自带的 @aiti-ai/ext-shared 影子副本，其他本地依赖不动", () => {
  const exts = mkdtempSync(join(tmpdir(), "extman-shadow-"));
  const prev = process.env.PI_WEB_EXTENSIONS_DIR;
  process.env.PI_WEB_EXTENSIONS_DIR = exts;
  try {
    const withCopy = join(exts, "ext-a", "node_modules", "@aiti-ai", "ext-shared");
    mkdirSync(withCopy, { recursive: true });
    writeFileSync(join(withCopy, "package.json"), '{"version":"0.1.13"}');
    // Another local dep in the same tree must survive.
    const keep = join(exts, "ext-a", "node_modules", "left-pad");
    mkdirSync(keep, { recursive: true });
    writeFileSync(join(keep, "package.json"), '{"version":"1.0.0"}');
    // A second extension with its own stale copy.
    mkdirSync(join(exts, "ext-b", "node_modules", "@aiti-ai", "ext-shared"), { recursive: true });
    // An extension without any node_modules.
    mkdirSync(join(exts, "ext-c"), { recursive: true });

    const pruned = pruneShadowedSharedPackage();
    assert.deepEqual(pruned.sort(), ["ext-a", "ext-b"]);
    assert.equal(existsSync(join(withCopy, "package.json")), false, "影子副本已删");
    assert.equal(existsSync(join(keep, "package.json")), true, "同层其他依赖不动");
    assert.deepEqual(pruneShadowedSharedPackage(), [], "幂等：第二轮无事可做");
  } finally {
    if (prev === undefined) delete process.env.PI_WEB_EXTENSIONS_DIR; else process.env.PI_WEB_EXTENSIONS_DIR = prev;
    rmSync(exts, { recursive: true, force: true });
  }
});

test("collectDeps: 捆绑根（PI_WEB_PKG_DIR/extensions）并入 union，不被 npm 当 extraneous 剪掉", () => {
  const userRoot = mkdtempSync(join(tmpdir(), "extman-user-"));
  const bundledPkg = mkdtempSync(join(tmpdir(), "extman-pkg-"));
  const bundledRoot = join(bundledPkg, "extensions");
  // 用户根：一个部署副本扩展，只声明自己的依赖
  mkdirSync(join(userRoot, "aiti-msg-share"), { recursive: true });
  writeFileSync(join(userRoot, "aiti-msg-share", "package.json"), JSON.stringify({
    name: "aiti-msg-share", version: "0.1.0", dependencies: { "some-lib": "^1.0.0" },
  }));
  // 捆绑根：service-tunnels 扩展声明 service-tunnels 库（消失事件里的被剪包）
  mkdirSync(join(bundledRoot, "service-tunnels"), { recursive: true });
  writeFileSync(join(bundledRoot, "service-tunnels", "package.json"), JSON.stringify({
    name: "service-tunnels", version: "0.1.0", dependencies: { "service-tunnels": "^0.3.84", "@aiti-ai/ext-shared": "^0.1.22" },
  }));

  const prev = process.env.PI_WEB_PKG_DIR;
  process.env.PI_WEB_PKG_DIR = bundledPkg;
  try {
    const { deps } = collectDeps(userRoot);
    assert.equal(deps["some-lib"], "^1.0.0", "用户根依赖保留");
    assert.equal(deps["service-tunnels"], "^0.3.84", "捆绑根的声明进 union——否则 npm install 会剪掉它");
    assert.equal(deps["@aiti-ai/ext-shared"], "^0.1.22");
    // 未设 env（旧宿主）→ 行为不变，只扫用户根
    delete process.env.PI_WEB_PKG_DIR;
    const { deps: onlyUser } = collectDeps(userRoot);
    assert.equal(onlyUser["service-tunnels"], undefined, "无捆绑根信息时保持旧行为");
  } finally {
    if (prev === undefined) delete process.env.PI_WEB_PKG_DIR; else process.env.PI_WEB_PKG_DIR = prev;
    rmSync(userRoot, { recursive: true, force: true });
    rmSync(bundledPkg, { recursive: true, force: true });
  }
});

// ── reconcile: protected-deps list + failure rollback ──

/** Build an isolated shared root (<root>/extensions/<ext>) and run fn with env pinned to it. */
async function withSharedRoot(depSets, fn) {
  const prevExt = process.env.PI_WEB_EXTENSIONS_DIR;
  const prevPkg = process.env.PI_WEB_PKG_DIR;
  const root = mkdtempSync(join(tmpdir(), "extman-reconcile-"));
  const exts = join(root, "extensions");
  delete process.env.PI_WEB_PKG_DIR; // never let the bundled root leak into this fake union
  Object.entries(depSets).forEach(([name, deps]) => {
    mkdirSync(join(exts, name), { recursive: true });
    writeFileSync(join(exts, name, "package.json"), JSON.stringify({ name, version: "0.1.0", dependencies: deps }));
  });
  process.env.PI_WEB_EXTENSIONS_DIR = exts;
  try {
    return await fn(root);
  } finally {
    if (prevExt === undefined) delete process.env.PI_WEB_EXTENSIONS_DIR; else process.env.PI_WEB_EXTENSIONS_DIR = prevExt;
    if (prevPkg === undefined) delete process.env.PI_WEB_PKG_DIR; else process.env.PI_WEB_PKG_DIR = prevPkg;
    rmSync(root, { recursive: true, force: true });
  }
}

const readRootDeps = (root) => JSON.parse(readFileSync(join(root, "package.json"), "utf8")).dependencies;

const notarget = (name, spec) => {
  const e = new Error("npm install failed");
  e.stderr = `npm error notarget No matching version found for ${name}@${spec}.\nnpm error A complete log of this run can be found in: /tmp/npm.log`;
  return e;
};

test("reconcile: 保护名单内 @aiti-ai/ext-shared 不可解析时保留 spec、本轮失败、不写坏 package.json", async () => {
  await withSharedRoot({ "ext-a": { "@aiti-ai/ext-shared": "^9.9.9" } }, async (root) => {
    let calls = 0;
    npmStub.setNpmHandler(async () => { calls++; throw notarget("@aiti-ai/ext-shared", "^9.9.9"); });
    const res = await reconcile("test-protected");
    assert.equal(res.ok, false);
    assert.equal(res.protectedFailure, "@aiti-ai/ext-shared");
    assert.equal(calls, 1, "不再为剥离保护包多跑一轮");
    assert.equal(readRootDeps(root)["@aiti-ai/ext-shared"], "^9.9.9", "声明留在 package.json——npm 下轮才能装回");
    assert.equal(res.deps["@aiti-ai/ext-shared"], "^9.9.9", "result.deps 反映完整并集，而非剥离版");
  });
});

test("reconcile: 普通依赖不可解析仍走剥离保底（保护名单只收核心包）", async () => {
  await withSharedRoot({
    "ext-a": { "some-lib": "^9.9.9", "@aiti-ai/ext-shared": "^0.1.41" },
  }, async (root) => {
    let calls = 0;
    npmStub.setNpmHandler(async () => {
      calls++;
      if (calls === 1) throw notarget("some-lib", "^9.9.9");
      return { stdout: "added 1 package", stderr: "" };
    });
    const res = await reconcile("test-peel");
    assert.equal(res.ok, true);
    assert.deepEqual(Object.keys(res.skipped ?? {}), ["some-lib"]);
    assert.equal(readRootDeps(root)["some-lib"], undefined, "普通包按旧逻辑剥离");
    assert.equal(readRootDeps(root)["@aiti-ai/ext-shared"], "^0.1.41", "核心包不受影响");
    assert.equal(calls, 2, "剥离后重跑一轮 install");
  });
});

test("reconcile: 整轮失败时回滚完整并集（不留剥离版 package.json）", async () => {
  await withSharedRoot({
    "ext-a": { "some-lib": "^9.9.9", "@aiti-ai/ext-shared": "^0.1.41" },
  }, async (root) => {
    let calls = 0;
    npmStub.setNpmHandler(async () => {
      calls++;
      if (calls === 1) throw notarget("some-lib", "^9.9.9");
      const e = new Error("network down");
      e.stderr = "npm error code ECONNRESET";
      throw e;
    });
    const res = await reconcile("test-rollback");
    assert.equal(res.ok, false);
    assert.equal(res.protectedFailure, undefined, "不是保护包触发的失败");
    const deps = readRootDeps(root);
    assert.equal(deps["some-lib"], "^9.9.9", "失败后完整并集仍在——剥离版会让 npm 永久剪掉它");
    assert.equal(deps["@aiti-ai/ext-shared"], "^0.1.41");
    assert.equal(res.deps["some-lib"], "^9.9.9");
  });
});
