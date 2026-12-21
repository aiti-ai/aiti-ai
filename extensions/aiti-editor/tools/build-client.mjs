#!/usr/bin/env node
/**
 * 构建 aiti-editor JSX client bundle（Vite lib mode → client/aiti-editor-client.mjs）
 *
 * 源码：client/src/*.tsx；配置：vite.config.ts。
 * 用法：node tools/build-client.mjs   （或 npm run watch 自动重建）
 */
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { existsSync } from "node:fs";
import { applyMarkdownDocxPatch } from "./patch-markdown-docx.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));

// markdown-docx 列宽补丁（幂等）：必须在 vite 打包前应用，否则产物里的
// Word 导出仍是等宽表格列。详见 tools/patch-markdown-docx.mjs 头注。
if (!applyMarkdownDocxPatch()) {
  console.error("[aiti-editor] markdown-docx 补丁无法应用，构建中止（避免静默打包等宽表格列）");
  process.exit(1);
}

const viteJs = resolve(root, "node_modules", "vite", "bin", "vite.js");
const viteBin = existsSync(viteJs) ? viteJs : resolve(createRequire(import.meta.url).resolve("vite/package.json"), "..", "bin", "vite.js");

// 额外参数原样转发（如 --watch）。
const extraArgs = process.argv.slice(2);
const r = spawnSync(process.execPath, [viteBin, "build", "--config", resolve(root, "vite.config.ts"), ...extraArgs], {
  cwd: root,
  stdio: "inherit",
  shell: false,
});
if (r.status !== 0) {
  console.error("[aiti-editor] vite build 失败（exit " + r.status + "）。若提示找不到 vite：cd pi-web-ext/aiti-editor && npm install");
  process.exit(r.status ?? 1);
}
console.log("[aiti-editor] JSX client bundle → client/aiti-editor-client.mjs");
