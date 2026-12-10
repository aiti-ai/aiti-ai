#!/usr/bin/env node
/**
 * aiti-toolbox build + deploy.
 *
 *   1. build the client bundle (tools/build-client.mjs)
 *   2. copy index.ts / package.json / dist / icons into the dev and prod
 *      extension roots (~/.pi/web-dev/extensions, ~/.pi/web/extensions)
 *   3. icons: the manifest points at the shared line-icon library
 *      (extensions/_shared/icons), copied next to index.ts
 *   4. reload both instances (best effort — a stopped instance only logs)
 *
 * Usage: node tools/deploy.mjs [--dev|--prod]
 */
import { cpSync, existsSync, mkdirSync, readdirSync, unlinkSync, copyFileSync, readFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { devExtensionsRepo, prodExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const devOnly = process.argv.includes("--dev");
const prodOnly = process.argv.includes("--prod");

// Client sources must not leave compiled-looking leftovers at client/ root: a
// stray .ts there builds fine and then fails at runtime. client/src/ is the
// TypeScript source tree and is expected to hold .ts/.tsx.
function checkClientDir(dir) {
  if (!existsSync(dir)) return;
  const stray = readdirSync(dir, { withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|tsx)$/.test(entry.name))
    .map((entry) => resolve(dir, entry.name));
  for (const file of stray) console.warn(`[deploy] stray TypeScript in client dir: ${file}`);
  return stray;
}

console.log("[deploy] building client bundle…");
const build = spawnSync(process.execPath, [resolve(root, "tools", "build-client.mjs")], { cwd: root, stdio: "inherit" });
if (build.status !== 0) {
  console.error("[deploy] build failed; aborting");
  process.exit(build.status ?? 1);
}
checkClientDir(resolve(root, "client"));

const bundle = resolve(root, "dist", "aiti-toolbox.mjs");
if (!existsSync(bundle)) {
  console.error("[deploy] client bundle missing:", bundle);
  process.exit(1);
}

const targets = [
  ...(prodOnly ? [] : [resolve(devExtensionsRepo(), "aiti-toolbox")]),
  ...(devOnly ? [] : [resolve(prodExtensionsRepo(), "aiti-toolbox")]),
];

for (const target of targets) {
  mkdirSync(resolve(target, "dist"), { recursive: true });
  cpSync(resolve(root, "index.ts"), resolve(target, "index.ts"));
  cpSync(resolve(root, "package.json"), resolve(target, "package.json"));
  cpSync(bundle, resolve(target, "dist", "aiti-toolbox.mjs"));
  // Drop stale bundles from earlier builds (the file name is fixed, but a renamed
  // bundle would otherwise linger and be loaded instead).
  for (const file of readdirSync(resolve(target, "dist"))) {
    if (file.endsWith(".mjs") && !existsSync(resolve(root, "dist", file))) {
      try { unlinkSync(resolve(target, "dist", file)); } catch { /* ignore */ }
    }
  }
  // Icons from the shared library (icon: "icons/<name>.svg" in index.ts).
  const iconDir = resolve(target, "icons");
  mkdirSync(iconDir, { recursive: true });
  const sharedIcons = resolve(root, "..", "_shared", "icons");
  let manifestIcon = "";
  try {
    manifestIcon = String(JSON.parse(readFileSync(resolve(root, "package.json"), "utf8"))?.icon ?? "");
  } catch { /* index.ts holds the icon declaration */ }
  const iconName = "wrench.svg";
  const source = resolve(sharedIcons, iconName);
  if (existsSync(source)) {
    copyFileSync(source, resolve(iconDir, iconName));
    console.log(`[deploy] icon → ${resolve(iconDir, iconName)}${manifestIcon ? ` (manifest: ${manifestIcon})` : ""}`);
  } else {
    console.warn(`[deploy] shared icon missing: ${source}`);
  }
  console.log(`[deploy] → ${target}`);
}

// Reload both instances through the shared helper: ports/base paths come from
// AITI_DEV_PORT / AITI_PROD_PORT / AITI_*_BASE_PATH, so no machine-specific
// value lives in this file. A stopped instance only logs.
try {
  const { reloadInstances } = await import("@aiti-ai/ext-shared/reload-instances");
  await reloadInstances();
} catch (error) {
  console.log(`[deploy] automatic reload skipped (${(error && error.message) || error}) — POST /api/extensions/reload manually`);
}

console.log("[deploy] done — refresh the page to pick up the new client bundle");
