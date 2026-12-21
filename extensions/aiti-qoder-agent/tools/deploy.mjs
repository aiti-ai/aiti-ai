#!/usr/bin/env node
/** 部署 aiti-qoder-agent 到 ~/.pi/web{,-dev}/extensions/（默认双写；--prod 仅 prod、--dev 仅 dev；文件集须与部署树一致，含 WASM assets）。 */
import { cpSync, mkdirSync, existsSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { notifyReconcile } from "@aiti-ai/ext-shared/reconcile-deps";

import { devExtensionsRepo, prodExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// 目标：默认双写 web + web-dev；--prod 仅 prod、--dev 仅 dev（向后兼容旧单边用法）
const prod = process.argv.includes("--prod");
const devOnly = process.argv.includes("--dev");
const bases = [
  ...(prod ? [] : [devExtensionsRepo()]),
  ...(devOnly ? [] : [prodExtensionsRepo()]),
];
for (const base of bases) {
  const dest = join(base, "aiti-qoder-agent");
  mkdirSync(dest, { recursive: true });
  for (const f of ["index.ts","package.json","qoder-core.mjs","qoder-acp.ts","qoder-ide-source.ts","login-driver.ts","variants.ts","steer-gate.ts","compact-gate.ts","probe-book.ts","native-transcript.ts", "gateway-model-group.ts", "qoder-settings.ts"]) {
    if (!existsSync(join(root, f))) throw new Error(`[deploy] aiti-qoder-agent 缺文件 ${f}（文件集须与部署树一致）`);
    cpSync(join(root, f), join(dest, f));
  }
  const clientFiles = ["qoder-context-window-client.mjs"];
  mkdirSync(join(dest, "dist"), { recursive: true });
  for (const f of clientFiles) {
    const src = join(root, "client", "src", f);
    if (!existsSync(src)) throw new Error(`[deploy] aiti-qoder-agent 缺客户端文件 ${f}（先跑 npm run build:client）`);
    cpSync(src, join(dest, "dist", f));
  }
  if (existsSync(join(root, "assets"))) cpSync(join(root, "assets"), join(dest, "assets"), { recursive: true });
  // 登录 UI 已统一到 aiti-agent-manager（2026-09-13）：受控登录 client/弹窗不再部署
  //（服务端 /login/* 与 .agent 描述符保留，manager 代理消费）。
  console.log(`[deploy] aiti-qoder-agent → ${dest}`);
}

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
