#!/usr/bin/env node
/**
 * aiti-agent-badge build + deploy.
 *
 * Usage: node tools/deploy.mjs [--dev|--prod]
 * Copies index.ts + package.json + dist bundle + icon into the selected web
 * roots (default: both), then reloads the dev/prod instances (best effort).
 */
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { execSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";

import { devExtensionsRepo, prodExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";

{
  const { checkClientDir } = await import("@aiti-ai/ext-shared/check-client");
  checkClientDir(fileURLToPath(new URL("../client", import.meta.url)), { log: (m) => console.log("[deploy] " + m) });
}

const root = resolve(import.meta.dirname, "..");
const prodOnly = process.argv.includes("--prod");
const devOnly = process.argv.includes("--dev");

console.log("[deploy] building client bundle...");
try {
  execSync("node tools/build-client.mjs", { cwd: root, stdio: "inherit" });
} catch (error) {
  console.error("[deploy] build failed; aborting:", error.message);
  process.exit(1);
}

const bundle = resolve(root, "dist/aiti-agent-badge.mjs");
if (!existsSync(bundle)) {
  console.error("[deploy] client bundle missing:", bundle);
  process.exit(1);
}

const targets = [
  ...(prodOnly ? [] : [resolve(devExtensionsRepo(), "aiti-agent-badge")]),
  ...(devOnly ? [] : [resolve(prodExtensionsRepo(), "aiti-agent-badge")]),
];
for (const dir of targets) {
  mkdirSync(resolve(dir, "dist"), { recursive: true });
  cpSync(resolve(root, "index.ts"), resolve(dir, "index.ts"));
  cpSync(resolve(root, "package.json"), resolve(dir, "package.json"));
  cpSync(bundle, resolve(dir, "dist/aiti-agent-badge.mjs"));
  if (existsSync(resolve(root, "icon.svg"))) cpSync(resolve(root, "icon.svg"), resolve(dir, "icon.svg"));
  console.log(`[deploy] -> ${dir}`);
}

const extRepo = devOnly ? devExtensionsRepo() : prodExtensionsRepo();
deployCommit({ repo: extRepo, name: "aiti-agent-badge", paths: ["aiti-agent-badge"], log: (m) => console.log("[deploy] " + m) });

console.log("[deploy] done. Effective after POST /api/extensions/reload");

try {
  const { reloadInstances } = await import("@aiti-ai/ext-shared/reload-instances");
  await reloadInstances();
} catch (error) {
  console.log("[deploy] automatic reload skipped (" + String((error && error.message) || error) + ") - POST /api/extensions/reload manually");
}

try {
  const { packDevPack } = await import("@aiti-ai/ext-shared/dev-pack");
  packDevPack({ extRoot: resolve(import.meta.dirname, ".."), log: (m) => console.log("[deploy] " + m) });
} catch (error) {
  console.log("[deploy] dev-pack skipped (" + String((error && error.message) || error) + ")");
}
