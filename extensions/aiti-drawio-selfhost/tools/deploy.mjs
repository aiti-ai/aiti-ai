#!/usr/bin/env node
/**
 * aiti-drawio-selfhost · deploy the extension into the pi-web dev/prod extension trees.
 *
 * Steps:
 *   0) materialize vendor/drawio/ if missing (pinned draw.io static runtime subset)
 *   1) build the client provider bundle (dist/aiti-drawio-selfhost-client.mjs)
 *   2) copy server files + web/preview.html + dist/ + vendor/drawio/ into the trees
 *   3) commit the deployed state in the extension git repo (skipped when unchanged)
 *   4) notify shared-dep reconcile + hot-reload the running instances (never fatal)
 *
 * Usage: node tools/deploy.mjs [--dev|--prod]
 */
import { copyFileSync, cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";
import { deployTrees, prodExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";

const root = resolve(import.meta.dirname, "..");
const targets = deployTrees("aiti-drawio-selfhost").map((t) => t.dir);
const extRepo = prodExtensionsRepo();

// Client source residue check (a .ts/.tsx file leaking into the deployed client
// directory is valid JS syntax but crashes at runtime).
{
  const { checkClientDir } = await import("@aiti-ai/ext-shared/check-client");
  checkClientDir(fileURLToPath(new URL("../client", import.meta.url)), { log: (m) => console.log("[deploy] " + m) });
}

// 0) Materialize the pinned draw.io runtime subset when it is not present yet.
if (!existsSync(resolve(root, "vendor", "drawio", "js", "app.min.js"))) {
  console.log("[deploy] vendor/drawio missing - materializing pinned draw.io runtime...");
  const r = spawnSync(process.execPath, [resolve(root, "tools", "vendor-drawio.mjs")], { cwd: root, stdio: "inherit" });
  if (r.status !== 0) {
    console.error("[deploy] vendor-drawio failed (exit " + r.status + ")");
    process.exit(r.status ?? 1);
  }
}

// 1) Build the client bundle.
console.log("[deploy] building client bundle...");
const build = spawnSync(process.execPath, [resolve(root, "tools", "build-client.mjs")], { cwd: root, stdio: "inherit" });
if (build.status !== 0) {
  console.error("[deploy] client build failed, aborting");
  process.exit(build.status ?? 1);
}

// 2) Copy runtime files into each deployment tree.
for (const extDir of targets) {
  mkdirSync(extDir, { recursive: true });
  for (const f of ["package.json", "index.ts", "icon.svg", "LICENSE", "README.md", "README.zh-CN.md", "AGENTS.md"]) {
    const src = resolve(root, f);
    if (existsSync(src)) copyFileSync(src, resolve(extDir, f));
  }
  for (const dir of ["server", "web"]) {
    const src = resolve(root, dir);
    const dest = resolve(extDir, dir);
    rmSync(dest, { recursive: true, force: true });
    cpSync(src, dest, { recursive: true });
  }
  const clientDir = resolve(extDir, "dist");
  rmSync(clientDir, { recursive: true, force: true });
  cpSync(resolve(root, "dist"), clientDir, { recursive: true });
  const vendorDir = resolve(extDir, "vendor");
  mkdirSync(vendorDir, { recursive: true });
  rmSync(resolve(vendorDir, "drawio"), { recursive: true, force: true });
  cpSync(resolve(root, "vendor", "drawio"), resolve(vendorDir, "drawio"), { recursive: true });
  copyFileSync(resolve(root, "vendor", "drawio.lock.json"), resolve(vendorDir, "drawio.lock.json"));
  console.log("[deploy] source + dist + vendor/drawio -> " + extDir);
}

// 3) Shared dependency reconcile notification (best effort).
try {
  const { notifyReconcile } = await import("@aiti-ai/ext-shared/reconcile-deps");
  await notifyReconcile();
} catch (e) {
  console.log("[deploy] reconcile notify skipped: " + String((e && e.message) || e));
}

// 4) Commit deployed state (skipped when unchanged) + hot reload.
try {
  deployCommit({ repo: extRepo, name: "aiti-drawio-selfhost", paths: ["aiti-drawio-selfhost"], log: (m) => console.log("[deploy] " + m) });
} catch (e) {
  console.log("[deploy] deployCommit skipped: " + String((e && e.message) || e));
}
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
console.log("[deploy] done. Effective after POST /api/extensions/reload; client on page refresh");
