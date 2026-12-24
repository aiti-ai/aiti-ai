#!/usr/bin/env node
/**
 * aiti-word-docx-preview · 部署到 ~/.pi/web{,-dev}/extensions/（aiti-sheet-univer 同款四步）。
 *
 * 1) 拷贝 index.ts + icon.svg
 * 2) 构建 + 拷贝 client/aiti-word-docx-preview-client.mjs
 * 3) 拷贝 vendor/（jszip + docx-preview UMD）
 * 4) deploy commit（~/.pi/web/extensions 扩展仓库）
 */
import { copyFileSync, existsSync, mkdirSync, cpSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";

import { deployTrees, prodExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";

const root = resolve(import.meta.dirname, "..");

// client TS 残留检查
{
  const { checkClientDir } = await import("@aiti-ai/ext-shared/check-client");
  checkClientDir(fileURLToPath(new URL("../client", import.meta.url)), { log: (m) => console.log("[deploy] " + m) });
}

// 0) 构建 client bundle（先同步清旧 chunk：hash 名会变，残留永不引用）
console.log("[deploy] 构建 client bundle…");
{
  const dir = resolve(root, "dist");
  for (const f of existsSync(dir) ? readdirSync(dir) : []) {
    if (/^aiti-word-docx-preview-(chunk|client)/.test(f)) { try { unlinkSync(resolve(dir, f)); } catch { /* 忽略 */ } }
  }
}
// Run vite's JS entry directly (the real target of the .bin shim) instead of `npx` via a shell;
// createRequire resolves vite from the nearest node_modules like npx's local resolution.
const viteJs = resolve(root, "node_modules", "vite", "bin", "vite.js");
const viteBin = existsSync(viteJs) ? viteJs : resolve(createRequire(import.meta.url).resolve("vite/package.json"), "..", "bin", "vite.js");
execFileSync(process.execPath, [viteBin, "build", "--config", resolve(root, "vite.config.ts")], { cwd: root, stdio: "inherit" });

const targets = [
  ...deployTrees("aiti-word-docx-preview").map((t) => t.dir),
];
const extRepo = prodExtensionsRepo();

for (const dest of targets) {
  mkdirSync(resolve(dest, "dist"), { recursive: true });
  mkdirSync(resolve(dest, "vendor"), { recursive: true });
  copyFileSync(resolve(root, "index.ts"), resolve(dest, "index.ts"));
  copyFileSync(resolve(root, "package.json"), resolve(dest, "package.json"));
  copyFileSync(resolve(root, "icon.svg"), resolve(dest, "icon.svg"));
  if (existsSync(resolve(root, "NOTICE"))) copyFileSync(resolve(root, "NOTICE"), resolve(dest, "NOTICE"));
  // client 目录全量拷贝（entry 产物；跳过 src 源码目录）
  {
    const srcDir = resolve(root, "dist");
    mkdirSync(resolve(dest, "dist"), { recursive: true });
    let _n = 0;
    for (const f of readdirSync(srcDir)) {
      const fp = resolve(srcDir, f);
      try { if (statSync(fp).isFile()) { copyFileSync(fp, resolve(dest, "dist", f)); _n++; } } catch (e) { console.log("[deploy][warn] " + f + ": " + e.message); }
    }
    console.log("[deploy] client " + _n + " 个文件 → " + dest);
  }
  cpSync(resolve(root, "vendor"), resolve(dest, "vendor"), { recursive: true });
  console.log("[deploy] 源码 → " + dest);
}

// reload 双实例（dev 实例 basePath=/dev；prod 无前缀）
for (const [name, url] of [["dev", "http://127.0.0.1:3001/dev/api/extensions/reload"], ["prod", "http://127.0.0.1:3002/api/extensions/reload"]]) {
  try {
    const r = await fetch(url, { method: "POST" });
    console.log("[deploy] reload " + name + " → HTTP " + r.status + (r.ok ? " ✓" : " ⚠"));
  } catch {
    console.log("[deploy] reload " + name + " 不可达（跳过）");
  }
}

deployCommit({ repo: extRepo, name: "aiti-word-docx-preview", paths: ["aiti-word-docx-preview"] });
console.log("[deploy] 完成。client 刷新页面即新");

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
