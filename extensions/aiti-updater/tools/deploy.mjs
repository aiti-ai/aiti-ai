#!/usr/bin/env node
/**
 * aiti-updater · deploy to ~/.pi/web/extensions/ and ~/.pi/web-dev/extensions/ (pi-web dual instance)
 *
 *   0) build the JSX client bundle (client/src/*.tsx → dist/aiti-updater-client-v2.mjs)
 *   1) copy package.json / index.ts → both extension dirs
 *   2) copy the client bundle → both dirs dist/
 *   3) sync toolbar icons + deploy-commit + shared-dep reconcile notice
 *   4) dual-instance hot reload + dev-pack (failures allowed)
 *
 * Usage: node tools/deploy.mjs
 */
import { copyFileSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { execSync } from "node:child_process";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";
import { notifyReconcile } from "@aiti-ai/ext-shared/reconcile-deps";

// Client TS-residue tripwire (.mjs passing a syntax check still explodes at runtime; FAIL blocks the deploy)
{
  const { checkClientDir } = await import("@aiti-ai/ext-shared/check-client");
  checkClientDir(fileURLToPath(new URL("../client", import.meta.url)), { log: (m) => console.log("[deploy] " + m) });
}

const root = resolve(import.meta.dirname, "..");
const EXT_ID = "aiti-updater";
const targets = [
  resolve(homedir(), ".pi", "web", "extensions", EXT_ID),
  resolve(homedir(), ".pi", "web-dev", "extensions", EXT_ID),
];

// 0) client bundle build (client/src/*.tsx → dist/aiti-updater-client-v2.mjs)
console.log("[deploy] building JSX client bundle…");
try {
  execSync("npm run build:client", { cwd: root, stdio: "inherit" });
} catch (e) {
  console.error("[deploy] build failed, aborting:", e.message);
  process.exit(1);
}

for (const extDir of targets) {
  mkdirSync(extDir, { recursive: true });
  for (const f of ["package.json", "index.ts", "README.md", "README.zh-CN.md"]) {
    copyFileSync(resolve(root, f), resolve(extDir, f));
  }
  const distDir = resolve(extDir, "dist");
  mkdirSync(distDir, { recursive: true });
  copyFileSync(resolve(root, "dist/aiti-updater-client-v2.mjs"), resolve(distDir, "aiti-updater-client-v2.mjs"));
  console.log("[deploy] → " + extDir);
}

// Icons: sync every icons/<name>.svg the manifest or the client bundle references
try {
  const { syncExtIconsForEntry } = await import("@aiti-ai/ext-shared/sync-ext-icons");
  syncExtIconsForEntry(import.meta.url, { log: (m) => console.log("[deploy] " + m) });
} catch (e) {
  console.log("[deploy] icon sync skipped: " + (e && e.message ? e.message : String(e)));
}

// Deploy state commit (the production extensions root is a git repo; failure is non-fatal)
deployCommit({
  repo: resolve(homedir(), ".pi", "web", "extensions"),
  name: EXT_ID,
  paths: [EXT_ID],
  log: (m) => console.log("[deploy] " + m),
});

// Shared-dep reconcile notice (deps land in <webRoot>/node_modules; failures allowed)
await notifyReconcile();

// Dual-instance hot reload — failures allowed: deploy exit code unaffected
try {
  const { reloadInstances } = await import("@aiti-ai/ext-shared/reload-instances");
  await reloadInstances();
} catch (e) {
  console.log("[deploy] auto reload skipped (" + String((e && e.message) || e) + ") — POST /api/extensions/reload manually");
}

// dev-pack (source + tools shipped into the deploy dir) — failures allowed
try {
  const { packDevPack } = await import("@aiti-ai/ext-shared/dev-pack");
  packDevPack({ extRoot: root, log: (m) => console.log("[deploy] " + m) });
} catch (e) {
  console.log("[deploy] dev-pack skipped (" + String((e && e.message) || e) + ")");
}
