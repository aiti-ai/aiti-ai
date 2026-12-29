#!/usr/bin/env node
/**
 * aiti-mcp-install-source · deploy to ~/.pi/web{,-dev}/extensions/ (server-only, no client bundle).
 *
 * Quick deploy: node tools/deploy.mjs
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";
import { prodExtensionsRepo, devExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";

const root = resolve(import.meta.dirname, "..");
const files = ["package.json", "index.ts", "install-source.ts", "README.md", "README.zh-CN.md", "LICENSE"];
const targets = [
  resolve(prodExtensionsRepo(), "aiti-mcp-install-source"),
  resolve(devExtensionsRepo(), "aiti-mcp-install-source"),
];
for (const dir of targets) {
  mkdirSync(dir, { recursive: true });
  for (const file of files) {
    copyFileSync(resolve(root, file), resolve(dir, file));
  }
  console.log(`[deploy] → ${dir}`);
}

deployCommit({
  repo: prodExtensionsRepo(),
  name: "aiti-mcp-install-source",
  paths: ["aiti-mcp-install-source"],
  log: (message) => console.log(`[deploy] ${message}`),
});

try {
  const { reloadInstances } = await import("@aiti-ai/ext-shared/reload-instances");
  await reloadInstances();
} catch (error) {
  console.log(`[deploy] reload not run (${error instanceof Error ? error.message : String(error)}) — POST /api/extensions/reload manually`);
}
