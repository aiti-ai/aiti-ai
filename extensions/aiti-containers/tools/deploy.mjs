#!/usr/bin/env node
/**
 * Deploy aiti-containers to both pi-web extension roots (dev + prod directories).
 *
 * Steps: build client -> copy source/server/skills -> deploy commit per tree -> reload instances.
 *
 * Usage: node tools/deploy.mjs [--no-reload] [--dev-only]
 *   --dev-only   write/commit the dev tree only (prod rollout not approved yet)
 */
import { copyFileSync, cpSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const name = "aiti-containers";
const devOnly = process.argv.includes("--dev-only");
// Canonical dual-tree rollout (same as every other extension). --dev-only keeps the
// original first-rollout behaviour available when prod approval is missing.
const targets = (devOnly ? ["web-dev"] : ["web", "web-dev"]).map((tree) =>
  resolve(homedir(), ".pi", tree, "extensions", name),
);

console.log("[deploy] build client…");
try {
  execFileSync(process.execPath, [resolve(root, "tools/build.mjs")], { cwd: root, stdio: "inherit" });
} catch (e) {
  console.error("[deploy] build failed:", e && e.message ? e.message : e);
  process.exit(1);
}

for (const extDir of targets) {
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
  for (const extDir of targets) {
    const extRepo = resolve(extDir, "..");
    deployCommit({ repo: extRepo, name, paths: [name], ident: true, log: (m) => console.log("[deploy] " + m) });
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
