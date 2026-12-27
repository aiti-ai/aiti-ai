#!/usr/bin/env node
/**
 * Deploy aiti-containers into the pi-web extension trees.
 *
 * Steps: build client -> copy source/server/skills -> deploy commit per tree -> reload instances.
 *
 * Usage: node tools/deploy.mjs [--prod | --dev] [--no-reload]
 *   (no flag) dev + prod trees;  --prod  prod only;  --dev  dev only
 */
import { copyFileSync, cpSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
// Relative import: deploy tools run from the repo checkout (the installed
// @aiti-ai/ext-shared copy may lag behind the workspace source).
import { deployTrees } from "../../_shared/deploy-target.mjs";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const name = "aiti-containers";
// Canonical target contract shared with deploy-all: default both trees, --prod prod only,
// --dev dev only (deploy-all forwards the flag it was called with).
let targets;
try {
  targets = deployTrees(name);
} catch (e) {
  console.error("[deploy] " + String((e && e.message) || e));
  process.exit(2);
}

console.log("[deploy] build client…");
try {
  execFileSync(process.execPath, [resolve(root, "tools/build.mjs")], { cwd: root, stdio: "inherit" });
} catch (e) {
  console.error("[deploy] build failed:", e && e.message ? e.message : e);
  process.exit(1);
}

for (const { dir: extDir } of targets) {
  mkdirSync(extDir, { recursive: true });
  for (const f of ["index.ts", "package.json", "icon.svg", "DESC.md", "DESC.en.md", "README.md", "AGENTS.md"]) {
    try {
      copyFileSync(resolve(root, f), resolve(extDir, f));
    } catch {
      /* optional file */
    }
  }
  // server modules are part of the runtime entry (imported by index.ts)
  cpSync(resolve(root, "server"), resolve(extDir, "server"), { recursive: true });
  cpSync(resolve(root, "skills"), resolve(extDir, "skills"), { recursive: true });
  mkdirSync(resolve(extDir, "dist"), { recursive: true });
  copyFileSync(resolve(root, "dist/aiti-containers-client.mjs"), resolve(extDir, "dist/aiti-containers-client.mjs"));
  console.log("[deploy] ->", extDir);
}

try {
  const { deployCommit } = await import("@aiti-ai/ext-shared/deploy-commit");
  // One deploy-state commit per tree repo (dev and prod are separate git repos).
  for (const tree of targets) {
    deployCommit({ repo: tree.repo, name, paths: [name], ident: true, log: (m) => console.log(`[deploy] ${tree.name} ` + m) });
  }
} catch (e) {
  console.log("[deploy] deploy commit skipped:", String((e && e.message) || e));
}

if (!process.argv.includes("--no-reload")) {
  try {
    const { reloadInstances } = await import("@aiti-ai/ext-shared/reload-instances");
    await reloadInstances();
  } catch (e) {
    console.log("[deploy] auto reload skipped (" + String((e && e.message) || e) + ") — POST /api/extensions/reload manually");
  }
}

console.log("[deploy] done.");
