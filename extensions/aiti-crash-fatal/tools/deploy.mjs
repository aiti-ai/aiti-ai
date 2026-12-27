#!/usr/bin/env node
/**
 * aiti-crash-fatal · 部署只到 ~/.pi/web-dev/extensions/（dev 专用测试工具，不进 prod）
 *
 * 这个测试工具会「有目的地破坏 app/page.tsx 触发 global-error 急救页」——破坏的是
 * pi-web 核心路由文件，**绝不能进 prod**。故 deploy 只打 dev 实例 ~/.pi/web-dev/extensions/。
 * index.ts 里 NODE_ENV !== development 直接拒（双保险），server 仅 dev 可用。
 *
 * 步骤：
 *   1) 拷贝服务端源码 index.ts → dev 扩展目录
 *   2) 拷贝 client bundle → dev 扩展目录 client/
 *   3) 提交部署状态到扩展 git 仓库（~/.pi/web/extensions/）（失败不影响部署）
 *
 * 用法：node tools/deploy.mjs
 * 生效：POST /api/extensions/reload（或重启 pi-web）；client 刷新页面即新
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { devExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";
import { fileURLToPath } from "node:url";

// client TS 残留检查（.mjs 里是合法 JS 语法检查不报、运行时必炸；FAIL 即部署失败）
{
  const { checkClientDir } = await import("@aiti-ai/ext-shared/check-client");
  checkClientDir(fileURLToPath(new URL("../client", import.meta.url)), { log: (m) => console.log("[deploy] " + m) });
}

const root = resolve(import.meta.dirname, ".."); // pi-web-ext/aiti-crash-fatal
const targets = [
  resolve(devExtensionsRepo(), "aiti-crash-fatal"), // dev only on purpose: never touch the prod tree
];

for (const extDir of targets) {
  mkdirSync(extDir, { recursive: true });
  copyFileSync(resolve(root, "index.ts"), resolve(extDir, "index.ts"));
  copyFileSync(resolve(root, "package.json"), resolve(extDir, "package.json"));
  copyFileSync(resolve(root, "icon.svg"), resolve(extDir, "icon.svg"));
  console.log("[deploy] 源码 → " + resolve(extDir, "index.ts"));

  const clientDir = resolve(extDir, "dist");
  mkdirSync(clientDir, { recursive: true });
  copyFileSync(resolve(root, "client/src/crash-fatal-client.mjs"), resolve(clientDir, "crash-fatal-client.mjs"));
  console.log("[deploy] client → " + resolve(clientDir, "crash-fatal-client.mjs"));
}
console.log("[deploy] 完成（仅 dev）。生效：POST /api/extensions/reload；client 刷新页面即新");
// 注：dev-only 测试工具，不进 prod 扩展 git 仓，故不调 deployCommit（prod 无此路径）。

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
