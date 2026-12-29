#!/usr/bin/env node
/**
 * aiti-ppt · deploy the extension into the pi-web dev/prod extension trees.
 *
 * Steps:
 *   0) build the JSX client bundle (client/src/*.tsx -> dist/aiti-ppt.mjs) + vendor GrapesJS
 *   1) copy server source (index.ts, deck-index.ts, deck-pages.ts, edit-history.ts, package.json, icon.svg)
 *   2) copy the client bundle, web-editor/ static page, tools/patch-slide.mjs and skills/
 *   3) commit the deployed state in the extension git repo (skipped when unchanged)
 *   4) hot-reload the running instances (never fatal)
 *
 * The PPT conversion toolkit itself is NOT copied: it lives at
 * <repo>/skills/ppt-deck and is resolved there by the server (or via
 * AITI_PPT_SKILL_DIR / ~/.pi/agent/skills/ppt-deck).
 *
 * Usage: node tools/deploy.mjs [--dev|--prod]
 */
import { copyFileSync, cpSync, existsSync, mkdirSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { execSync } from "node:child_process";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";
import { deployTrees, prodExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";

const root = resolve(import.meta.dirname, "..");
const targets = deployTrees("aiti-ppt").map((t) => t.dir);
const extRepo = prodExtensionsRepo();

// Client source residue check (a .ts/.tsx file leaking into the deployed client
// directory is valid JS syntax but crashes at runtime).
{
  const { checkClientDir } = await import("@aiti-ai/ext-shared/check-client");
  checkClientDir(fileURLToPath(new URL("../client", import.meta.url)), { log: (m) => console.log("[deploy] " + m) });
}

console.log("[deploy] building JSX client bundle...");
try {
  execSync("node tools/build-client.mjs", { cwd: root, stdio: "inherit" });
} catch (e) {
  console.error("[deploy] build failed, aborting:", e.message);
  process.exit(1);
}
console.log("[deploy] vendoring GrapesJS assets...");
try {
  execSync("node tools/vendor-grapesjs.mjs", { cwd: root, stdio: "inherit" });
} catch (e) {
  console.error("[deploy] vendor failed, aborting:", e.message);
  process.exit(1);
}

for (const extDir of targets) {
  mkdirSync(extDir, { recursive: true });
  for (const f of ["package.json", "index.ts", "deck-index.ts", "deck-pages.ts", "edit-history.ts", "icon.svg"]) {
    if (!existsSync(resolve(root, f))) continue;
    copyFileSync(resolve(root, f), resolve(extDir, f));
    console.log("[deploy] source -> " + resolve(extDir, f));
  }
  const clientDir = resolve(extDir, "dist");
  mkdirSync(clientDir, { recursive: true });
  copyFileSync(resolve(root, "dist/aiti-ppt.mjs"), resolve(clientDir, "aiti-ppt.mjs"));
  console.log("[deploy] client -> " + resolve(clientDir, "aiti-ppt.mjs"));
  const webEditorSrc = resolve(root, "web-editor");
  if (existsSync(webEditorSrc)) {
    const webEditorDest = resolve(extDir, "web-editor");
    cpSync(webEditorSrc, webEditorDest, { recursive: true });
    console.log("[deploy] web-editor -> " + webEditorDest);
  }
  const patchTool = resolve(root, "tools", "patch-slide.mjs");
  if (existsSync(patchTool)) {
    const toolsDest = resolve(extDir, "tools");
    mkdirSync(toolsDest, { recursive: true });
    copyFileSync(patchTool, resolve(toolsDest, "patch-slide.mjs"));
    // patch-slide.mjs imports ../deck-index.ts, so the runtime copy needs deck-index.ts next to index.ts (copied above).
    console.log("[deploy] tool -> " + resolve(toolsDest, "patch-slide.mjs"));
  }
  const skillSrc = resolve(root, "skills");
  if (existsSync(skillSrc)) {
    const skillDest = resolve(extDir, "skills");
    mkdirSync(skillDest, { recursive: true });
    cpSync(skillSrc, skillDest, { recursive: true });
    console.log("[deploy] skills -> " + skillDest);
  }
}

try {
  const { syncExtIconsForEntry } = await import("@aiti-ai/ext-shared/sync-ext-icons");
  syncExtIconsForEntry(import.meta.url, { log: (m) => console.log("[deploy] " + m) });
} catch (e) {
  console.log("[deploy] icon sync skipped: " + (e && e.message ? e.message : String(e)));
}

deployCommit({ repo: extRepo, name: "aiti-ppt", paths: ["aiti-ppt"], ident: true, log: (m) => console.log("[deploy] " + m) });

console.log("[deploy] done. Effective after POST /api/extensions/reload; client on page refresh");

try {
  const { reloadInstances } = await import("@aiti-ai/ext-shared/reload-instances");
  await reloadInstances();
} catch (e) {
  console.log("[deploy] auto reload skipped (" + String((e && e.message) || e) + ") - POST /api/extensions/reload manually");
}

try {
  const { packDevPack } = await import("@aiti-ai/ext-shared/dev-pack");
  packDevPack({ extRoot: resolve(import.meta.dirname, ".."), log: (m) => console.log("[deploy] " + m) });
} catch (e) {
  console.log("[deploy] dev-pack skipped (" + String((e && e.message) || e) + ")");
}
