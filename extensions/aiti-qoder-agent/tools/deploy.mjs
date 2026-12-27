#!/usr/bin/env node
/** 部署 aiti-qoder-agent 到 ~/.pi/web{,-dev}/extensions/（默认双写；--prod 仅 prod、--dev 仅 dev；文件集须与部署树一致，含 WASM assets）。 */
import { cpSync, mkdirSync, existsSync, readdirSync } from "node:fs";
import { execSync } from "node:child_process";
import { join, dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { notifyReconcile } from "@aiti-ai/ext-shared/reconcile-deps";

import { devExtensionsRepo, prodExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
// 目标：默认双写 web + web-dev；--prod 仅 prod、--dev 仅 dev（向后兼容旧单边用法）
// dist/ is a build output: build it first, then deploy everything it holds.
// The declared client is only one of these files, and a copy that picks names
// by hand drifts the moment the extension adds another one.
console.log("[deploy] aiti-qoder-agent build:client …");
try {
  execSync("npm run build:client", { cwd: root, stdio: "inherit" });
} catch {
  console.error("[deploy] build:client failed; aborting the deploy");
  process.exit(1);
}
const distSrc = join(root, "dist");
const distFiles = existsSync(distSrc)
  ? readdirSync(distSrc).filter((f) => f.endsWith(".mjs") || f.endsWith(".js"))
  : [];
if (!distFiles.length) throw new Error("[deploy] aiti-qoder-agent dist/ is empty after build:client");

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
  const destDist = join(dest, "dist");
  mkdirSync(destDist, { recursive: true });
  for (const f of distFiles) cpSync(join(distSrc, f), join(destDist, f));
  // Verify the deployed tree the way the host reads it (package.json entry +
  // declared client path), so a "deployed" that the UI cannot load fails here.
  const { checkExtensionDir } = await import("@aiti-ai/ext-shared/check-client-bundle");
  const check = checkExtensionDir(dest);
  if (check.missing.length) {
    throw new Error(`[deploy] aiti-qoder-agent client bundle missing in ${dest}: ${check.missing.map((m) => m.path).join(", ")}`);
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
