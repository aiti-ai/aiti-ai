#!/usr/bin/env node
/**
 * aiti-git-review · 部署到 ~/.pi/web/extensions/ 与 ~/.pi/web-dev/extensions/（pi-web 双实例）
 *
 * 步骤：
 *   0) 构建 JSX client bundle（client/src/*.tsx → client/aiti-git-review-client.mjs）
 *   1) 拷贝服务端源码 index.ts → 两个扩展目录
 *   2) 拷贝 client 产物 → 两个扩展目录 client/
 *   3) 提交部署状态到扩展 git 仓库（~/.pi/web/extensions/）（失败不影响部署）
 *
 * 用法：node tools/deploy.mjs
 * 生效：POST /api/extensions/reload（或重启 pi-web）；client no-store 刷新页面即新
 */
import { copyFileSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";
import { notifyReconcile } from "@aiti-ai/ext-shared/reconcile-deps";

import { deployTrees, prodExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";

// client TS 残留检查（.mjs 里是合法 JS 语法检查不报、运行时必炸；FAIL 即部署失败）
{
  const { checkClientDir } = await import("@aiti-ai/ext-shared/check-client");
  checkClientDir(fileURLToPath(new URL("../client", import.meta.url)), { log: (m) => console.log("[deploy] " + m) });
}

const root = resolve(import.meta.dirname, ".."); // pi-web-ext/aiti-git-review
const targets = [
  ...deployTrees("aiti-git-review").map((t) => t.dir),
];
const extRepo = prodExtensionsRepo();

// 0) 客户端 bundle 构建（client/src/*.tsx → client/aiti-git-review-client.mjs）
console.log("[deploy] 构建 JSX client bundle…");
try {
  execSync("node tools/build-client.mjs", { cwd: root, stdio: "inherit" });
} catch (e) {
  console.error("[deploy] 构建失败，中止部署：", e.message);
  process.exit(1);
}

for (const extDir of targets) {
  mkdirSync(extDir, { recursive: true });
  for (const f of ["package.json", "index.ts", "icon.svg"]) {
    copyFileSync(resolve(root, f), resolve(extDir, f));
  }
  // lib/ 模块（git-args / trace-ledger 等，server 端 import）
  const libDir = resolve(extDir, "lib");
  mkdirSync(libDir, { recursive: true });
  for (const f of readdirSync(resolve(root, "lib"))) {
    copyFileSync(resolve(root, "lib", f), resolve(libDir, f));
    console.log("[deploy] 源码 → " + resolve(extDir, f));
  }
  // skills/: one directory per help point (SKILL.md + optional SKILL.en.md); plain files such as
  // index.json are copied as-is
  const skillsDir = resolve(root, "skills");
  mkdirSync(resolve(extDir, "skills"), { recursive: true });
  for (const name of readdirSync(skillsDir)) {
    const src = resolve(skillsDir, name);
    const dst = resolve(extDir, "skills", name);
    if (!statSync(src).isDirectory()) { copyFileSync(src, dst); continue; }
    mkdirSync(dst, { recursive: true });
    for (const f of readdirSync(src)) {
      copyFileSync(resolve(src, f), resolve(dst, f));
    }
  }
  // client
  const clientDir = resolve(extDir, "dist");
  mkdirSync(clientDir, { recursive: true });
  try {
    copyFileSync(resolve(root, "dist/aiti-git-review-client.mjs"), resolve(clientDir, "aiti-git-review-client.mjs"));
    console.log("[deploy] client → " + resolve(clientDir, "aiti-git-review-client.mjs"));
  } catch (e) { console.warn("[deploy] client 缺失（M1 后端先行，M2 补）"); }
}
console.log("[deploy] 完成。生效：POST /api/extensions/reload（或重启 pi-web）；client 刷新页面即新");

// 提交部署状态到扩展 git 仓库（生产目录是 git 仓库）

// Icons: sync every icons/<name>.svg the manifest or the client bundle references
// (this step used to be an empty placeholder here; deploy-all also does it centrally).
try {
  const { syncExtIconsForEntry } = await import("@aiti-ai/ext-shared/sync-ext-icons");
  syncExtIconsForEntry(import.meta.url, { log: (m) => console.log("[deploy] " + m) });
} catch (e) {
  console.log("[deploy] icon sync skipped: " + (e && e.message ? e.message : String(e)));
}

deployCommit({ repo: extRepo, name: "aiti-git-review", paths: ["aiti-git-review"], log: (m) => console.log("[deploy] " + m) });

// ── 共享依赖 reconcile 通知（依赖进 <webRoot>/node_modules；允许失败，永不 throw）──
await notifyReconcile();

// ── 双实例热重载（basePath 双 env 按机器设值）——允许失败：服务未启动/共享模块缺失仅提示，不影响 deploy 退出码 ──
try {
  const { reloadInstances } = await import("@aiti-ai/ext-shared/reload-instances");
  await reloadInstances();
} catch (e) {
  console.log("[deploy] 自动 reload 未执行（" + String((e && e.message) || e) + "）— 需手动 POST /api/extensions/reload");
}

// ── dev-pack（方案 §3.2：源码+构建工具+AGENTS.md 直达部署目录，AI 可现场直改）——允许失败，不影响 deploy 退出码 ──
try {
  const { packDevPack } = await import("@aiti-ai/ext-shared/dev-pack");
  packDevPack({ extRoot: resolve(import.meta.dirname, ".."), log: (m) => console.log("[deploy] " + m) });
} catch (e) {
  console.log("[deploy] dev-pack 未执行（" + String((e && e.message) || e) + "）");
}
