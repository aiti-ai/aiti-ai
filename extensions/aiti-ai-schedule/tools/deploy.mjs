#!/usr/bin/env node
/**
 * aiti-ai-schedule · 部署到 ~/.pi/web/extensions/ 与 ~/.pi/web-dev/extensions/（pi-web 双实例）
 *
 * 拷贝：index.ts + icon.svg + sched/*.ts（内核）+ client/*.mjs（管理页，零构建）
 * 用法：node tools/deploy.mjs
 * 生效：POST /api/extensions/reload（或重启 pi-web）
 */
import { copyFileSync, mkdirSync, readdirSync, existsSync } from "node:fs";
import { resolve, join, extname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";

import { deployTrees, prodExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";

// client TS 残留检查（.mjs 里是合法 JS 语法检查不报、运行时必炸；FAIL 即部署失败）
{
  const { checkClientDir } = await import("@aiti-ai/ext-shared/check-client");
  checkClientDir(fileURLToPath(new URL("../client", import.meta.url)), { log: (m) => console.log("[deploy] " + m) });
}

const root = resolve(import.meta.dirname, ".."); // pi-web-ext/aiti-ai-schedule
const trees = deployTrees("aiti-ai-schedule");
const targets = trees.map((t) => t.dir);
const extRepo = trees[0]?.repo || prodExtensionsRepo(); // commit the tree we actually deployed to (--dev/--prod aware)

// client bundle 构建（每次 deploy 都构建——源码有变更即出新产物）
console.log("[deploy] 构建 client bundle…");
// Run vite's JS entry directly (the real target of the .bin shim) instead of `npx` via a shell;
// createRequire resolves vite from the nearest node_modules like npx's local resolution.
const viteJs = resolve(root, "node_modules", "vite", "bin", "vite.js");
const viteBin = existsSync(viteJs) ? viteJs : resolve(createRequire(import.meta.url).resolve("vite/package.json"), "..", "bin", "vite.js");
execFileSync(process.execPath, [viteBin, "build", "--config", resolve(root, "vite.config.ts")], { cwd: root, stdio: "inherit" });

const COPY_EXTS = [".mjs", ".js", ".ts", ".md", ".json"]; // client 产物 / sched 内核 / skills
function copyDir(srcDir, dstDir) {
  mkdirSync(dstDir, { recursive: true });
  for (const f of readdirSync(srcDir, { withFileTypes: true })) {
    const src = join(srcDir, f.name);
    if (f.isDirectory()) copyDir(src, join(dstDir, f.name));
    else if (COPY_EXTS.includes(extname(f.name))) copyFileSync(src, join(dstDir, f.name));
  }
}

for (const extDir of targets) {
  mkdirSync(extDir, { recursive: true });
  copyFileSync(resolve(root, "index.ts"), resolve(extDir, "index.ts"));
  copyFileSync(resolve(root, "package.json"), resolve(extDir, "package.json"));
  copyFileSync(resolve(root, "icon.svg"), resolve(extDir, "icon.svg"));
  // 调度内核（sched/*.ts）
  copyDir(resolve(root, "sched"), resolve(extDir, "sched"));
  // 管理页 client bundle（vite 构建产物 .mjs；src 源码不部署）
  copyDir(resolve(root, "dist"), resolve(extDir, "dist"));
  // AI 技能（M3 机制：ai-helper 聚合）
  if (existsSync(resolve(root, "skills"))) copyDir(resolve(root, "skills"), resolve(extDir, "skills"));
  // Self-management CLI referenced by the run prompt (only this tool, not the build/test scripts)
  if (existsSync(resolve(root, "tools", "task-self.mjs"))) {
    mkdirSync(resolve(extDir, "tools"), { recursive: true });
    copyFileSync(resolve(root, "tools", "task-self.mjs"), resolve(extDir, "tools", "task-self.mjs"));
  }
  console.log("[deploy] 源码 → " + extDir);
}
console.log("[deploy] 完成。生效：POST /api/extensions/reload（或重启 pi-web）");

// 提交部署状态到扩展 git 仓库（生产目录是 git 仓库）

// Icons: sync every icons/<name>.svg the manifest or the client bundle references
// (this step used to be an empty placeholder here; deploy-all also does it centrally).
try {
  const { syncExtIconsForEntry } = await import("@aiti-ai/ext-shared/sync-ext-icons");
  syncExtIconsForEntry(import.meta.url, { log: (m) => console.log("[deploy] " + m) });
} catch (e) {
  console.log("[deploy] icon sync skipped: " + (e && e.message ? e.message : String(e)));
}

deployCommit({ repo: extRepo, name: "aiti-ai-schedule", paths: ["aiti-ai-schedule"], log: (m) => console.log("[deploy] " + m) });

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
