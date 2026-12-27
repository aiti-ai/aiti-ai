#!/usr/bin/env node
/**
 * aiti-codehub-joplin · deploy to ~/.pi/web{,-dev}/extensions/ (no client bundle, server-only).
 *
 * Activation: POST /api/extensions/reload (automatic).
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";

import { prodExtensionsRepo, devExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";

const root = resolve(import.meta.dirname, "..");
const files = [
  "package.json",
  "index.ts",
  "icon.svg",
  "provider/api.ts",
  "provider/http.ts",
  "provider/index.ts",
  "provider/types.ts",
  "README.md",
  "README.zh-CN.md",
];

const targets = [
  resolve(prodExtensionsRepo(), "aiti-codehub-joplin"),
  resolve(devExtensionsRepo(), "aiti-codehub-joplin"),
];
for (const dir of targets) {
  mkdirSync(dir, { recursive: true });
  // mkdir each file's parent too: a fresh/emptied target tree (e.g. after a manual
  // reset) has no subdirectories, and copyfile fails ENOENT on the missing parent.
  for (const f of files) {
    const dest = resolve(dir, f);
    mkdirSync(dirname(dest), { recursive: true });
    copyFileSync(resolve(root, f), dest);
  }
  console.log(`[deploy] -> ${dir}`);
}

const extRepo = prodExtensionsRepo();
deployCommit({ repo: extRepo, name: "aiti-codehub-joplin", paths: ["aiti-codehub-joplin"], log: (m) => console.log("[deploy] " + m) });

console.log("[deploy] done. Activation: POST /api/extensions/reload");

// Shared-dependency reconcile (package.json dependencies -> <webRoot>/node_modules) - failure is fine, next install aligns.
try {
  const { notifyReconcile } = await import("@aiti-ai/ext-shared/reconcile-deps");
  await notifyReconcile();
} catch (e) {
  console.log("[deploy] reconcile notify skipped (" + String((e && e.message) || e) + ")");
}

// Dual-instance hot reload - failure is fine, does not affect the exit code.
try {
  const { reloadInstances } = await import("@aiti-ai/ext-shared/reload-instances");
  await reloadInstances();
} catch (e) {
  console.log("[deploy] auto reload skipped (" + String((e && e.message) || e) + ") - POST /api/extensions/reload manually");
}

// Dev-pack - failure is fine.
try {
  const { packDevPack } = await import("@aiti-ai/ext-shared/dev-pack");
  packDevPack({ extRoot: root, log: (m) => console.log("[deploy] " + m) });
} catch (e) {
  console.log("[deploy] dev-pack skipped (" + String((e && e.message) || e) + ")");
}
