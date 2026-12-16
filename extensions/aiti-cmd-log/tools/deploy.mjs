#!/usr/bin/env node
/**
 * aiti-cmd-log · deploy to ~/.pi/web/extensions/ and ~/.pi/web-dev/extensions/ (pi-web dual instances)
 *
 * Steps:
 *   0) build the JSX client bundle (client/src/*.tsx → dist/aiti-cmd-log-client.mjs)
 *   1) copy server source (index.ts + package.json) + icon.svg + icons/ into both ext dirs
 *   2) copy the client bundle into dist/
 *   3) copy vendor/ (the vendored pi-cmd-log plugin — the settings-declaration pin source)
 *   4) commit deploy state in the extensions git repo (failure tolerated)
 *
 * Usage: node tools/deploy.mjs
 * Activate: POST /api/extensions/reload (or restart pi-web); client refreshes on page reload.
 */
import { copyFileSync, cpSync, mkdirSync, existsSync } from "node:fs";
import { resolve } from "node:path";
import { execSync } from "node:child_process";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";

import { deployTrees, prodExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";

const root = resolve(import.meta.dirname, "..");
const targets = [
  ...deployTrees("aiti-cmd-log").map((t) => t.dir),
];
const extRepo = prodExtensionsRepo();

// 0) client bundle
console.log("[deploy] building JSX client bundle…");
try {
  execSync("node tools/build-client.mjs", { cwd: root, stdio: "inherit" });
} catch (e) {
  console.error("[deploy] build failed, aborting deploy:", e.message);
  process.exit(1);
}

for (const extDir of targets) {
  mkdirSync(extDir, { recursive: true });
  for (const f of ["package.json", "index.ts", "lookup.ts", "follow.ts", "timing.ts", "icon.svg"]) {
    copyFileSync(resolve(root, f), resolve(extDir, f));
    console.log("[deploy] file → " + resolve(extDir, f));
  }
  const iconsSrc = resolve(root, "icons");
  if (existsSync(iconsSrc)) {
    const iconsDest = resolve(extDir, "icons");
    mkdirSync(iconsDest, { recursive: true });
    cpSync(iconsSrc, iconsDest, { recursive: true });
    console.log("[deploy] icons → " + iconsDest);
  }
  const clientDir = resolve(extDir, "dist");
  mkdirSync(clientDir, { recursive: true });
  copyFileSync(resolve(root, "dist/aiti-cmd-log-client.mjs"), resolve(clientDir, "aiti-cmd-log-client.mjs"));
  console.log("[deploy] client → " + resolve(clientDir, "aiti-cmd-log-client.mjs"));
  // vendor/ = the pi-cmd-log pin source (package.json read for the settings declaration)
  const vendorSrc = resolve(root, "vendor");
  if (existsSync(vendorSrc)) {
    const vendorDest = resolve(extDir, "vendor");
    cpSync(vendorSrc, vendorDest, { recursive: true });
    console.log("[deploy] vendor → " + vendorDest);
  }
}
console.log("[deploy] done. Activate: POST /api/extensions/reload (or restart pi-web); client refreshes on page reload");

deployCommit({ repo: extRepo, name: "aiti-cmd-log", paths: ["aiti-cmd-log"], ident: true, log: (m) => console.log("[deploy] " + m) });

// Shared-deps reconcile notice (no runtime deps declared yet — cheap no-op today).
try {
  const { notifyReconcile } = await import("@aiti-ai/ext-shared/reconcile-deps");
  await notifyReconcile();
} catch (e) {
  console.log("[deploy] reconcile notice skipped (" + String((e && e.message) || e) + ")");
}

// ── dual-instance hot reload (basePath env per machine) — allowed to fail ──
try {
  const { reloadInstances } = await import("@aiti-ai/ext-shared/reload-instances");
  await reloadInstances();
} catch (e) {
  console.log("[deploy] auto reload skipped (" + String((e && e.message) || e) + ") — POST /api/extensions/reload manually");
}
