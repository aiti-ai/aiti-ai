#!/usr/bin/env node
/**
 * Deploy aiti-codehub to the pi-web extension trees (default: dev + prod both,
 * same contract as every other extension).
 *
 * Usage: node tools/deploy.mjs [--dev|--prod] [--no-reload]
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deployTrees } from "@aiti-ai/ext-shared/deploy-target";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const name = "aiti-codehub";
const targets = deployTrees(name); // default: both trees; --dev / --prod select one

console.log("[deploy] build client…");
execFileSync(process.execPath, [resolve(root, "tools/build-client.mjs")], { cwd: root, stdio: "inherit" });

function copyTree(src, dest) {
  if (!existsSync(src)) return;
  mkdirSync(dest, { recursive: true });
  for (const entry of readdirSync(src)) {
    const s = join(src, entry);
    const d = join(dest, entry);
    if (statSync(s).isDirectory()) copyTree(s, d);
    else copyFileSync(s, d);
  }
}

for (const t of targets) {
  mkdirSync(t.dir, { recursive: true });
  for (const f of ["index.ts", "ui-i18n.ts", "package.json", "icon.svg", "README.md", "README.zh-CN.md", "DESC.md", "DESC.en.md", "AGENTS.md", "LICENSE"]) {
    try { copyFileSync(resolve(root, f), resolve(t.dir, f)); } catch { /* optional */ }
  }
  for (const d of ["server", "providers", "skills", "icons", "dist"]) copyTree(resolve(root, d), resolve(t.dir, d));
  // Client source is not needed at runtime, but the ext-shared reconcile reads package.json only.
  console.log(`[deploy] ${t.name} → ${t.dir}`);
}

// Hot reload the deployed instances (basePath env per machine); a stopped
// instance only prints a hint and never fails the deploy.
if (!process.argv.includes("--no-reload")) {
  try {
    const { reloadInstances } = await import("@aiti-ai/ext-shared/reload-instances");
    await reloadInstances();
  } catch (e) {
    console.log("[deploy] automatic reload skipped (" + String((e && e.message) || e) + ") — POST /api/extensions/reload manually");
  }
}
console.log("[deploy] done.");
