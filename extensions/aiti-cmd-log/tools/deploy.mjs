#!/usr/bin/env node
/**
 * aiti-cmd-log · 部署到 ~/.pi/web/extensions/ 与 ~/.pi/web-dev/extensions/（pi-web 双实例）
 *
 * 拷贝内容：package.json（协议/reconcile）+ index.ts（server：full-log API + 插件自动注册）
 *   + dist/ client bundle（先构建）+ client/src（源码形态）+ vendor/（pi-cmd-log 插件副本
 *   + unbash 平铺包——startup 物化进 agent extensions 用，缺失则自动注册失效）+ tools/。
 *
 * 用法：node tools/deploy.mjs [--prod|--dev]（默认双写）
 */
import { copyFileSync, cpSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { execFileSync } from "node:child_process";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";
import { deployTrees } from "@aiti-ai/ext-shared/deploy-target";

const root = resolve(import.meta.dirname, "..");
const targets = deployTrees("aiti-cmd-log").map((t) => t.dir);

// 1) 构建 client bundle（纯拷贝 client/src → dist）
console.log("[deploy] 构建 client bundle…");
execFileSync(process.execPath, ["-e", `
const { copyFileSync, mkdirSync } = require("node:fs");
mkdirSync(${JSON.stringify(resolve(root, "dist"))}, { recursive: true });
copyFileSync(${JSON.stringify(resolve(root, "client/src/aiti-cmd-log-client.mjs"))}, ${JSON.stringify(resolve(root, "dist/aiti-cmd-log-client.mjs"))});
`], { cwd: root, stdio: "inherit" });

for (const extDir of targets) {
  mkdirSync(extDir, { recursive: true });
  copyFileSync(resolve(root, "package.json"), resolve(extDir, "package.json"));
  copyFileSync(resolve(root, "index.ts"), resolve(extDir, "index.ts"));
  const clientDir = resolve(extDir, "dist");
  mkdirSync(clientDir, { recursive: true });
  copyFileSync(resolve(root, "dist/aiti-cmd-log-client.mjs"), resolve(clientDir, "aiti-cmd-log-client.mjs"));
  // vendor/ = pi-cmd-log 插件副本 + unbash 平铺包：index.ts startup 自动注册的数据源，
  // 缺失 = 自动注册静默失效（仅日志），故必须随包部署
  cpSync(resolve(root, "vendor"), resolve(extDir, "vendor"), { recursive: true });
  cpSync(resolve(root, "tools"), resolve(extDir, "tools"), { recursive: true });
  cpSync(resolve(root, "client"), resolve(extDir, "client"), { recursive: true });
  console.log("[deploy] aiti-cmd-log → " + extDir);
}

deployCommit({ repo: resolve(targets[0], ".."), name: "aiti-cmd-log", paths: ["aiti-cmd-log"], ident: true, log: (m) => console.log("[deploy] " + m) });
console.log("[deploy] done（reload 由 deploy-all 统一触发）");
