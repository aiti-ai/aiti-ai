#!/usr/bin/env node
/**
 * aiti-model-gateway · deploy to ~/.pi/web/extensions/ and ~/.pi/web-dev/extensions/ (pi-web dual instance)
 *
 * Zero-build client (client/src/*.mjs is copied verbatim into dist/) + server TS
 * sources deployed as-is (the host loads index.ts through jiti).
 *   0) client TS-residue tripwire (FAIL blocks the deploy)
 *   1) copy package.json / index.ts / icon.svg / README.md + server/ skills/ client/
 *   2) dist/<bundle> + icons/key-round.svg (from the _shared line-icon library)
 *   3) deploy-commit + dual-instance hot reload (failures allowed) + dev-pack
 *
 * Usage: node tools/deploy.mjs
 */
import { copyFileSync, cpSync, mkdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";
import { notifyReconcile } from "@aiti-ai/ext-shared/reconcile-deps";

const root = resolve(import.meta.dirname, "..");
const EXT_ID = "aiti-model-gateway";

// Client TS-residue tripwire (same gate the other extensions run; FAIL blocks the deploy)
{
  const { checkClientDir } = await import("@aiti-ai/ext-shared/check-client");
  checkClientDir(resolve(root, "client"), { log: (m) => console.log("[deploy] " + m) });
}

const targets = [
  resolve(homedir(), ".pi", "web", "extensions", EXT_ID),
  resolve(homedir(), ".pi", "web-dev", "extensions", EXT_ID),
];

for (const target of targets) {
  mkdirSync(target, { recursive: true });
  for (const file of ["package.json", "index.ts", "icon.svg", "README.md", "README.zh-CN.md"]) {
    copyFileSync(join(root, file), join(target, file));
  }
  for (const dir of ["server", "skills", "client"]) {
    rmSync(join(target, dir), { recursive: true, force: true });
    cpSync(join(root, dir), join(target, dir), { recursive: true });
  }
  // dist/<bundle> is served by the host: copy the zero-build client source into place
  const distDir = join(target, "dist");
  mkdirSync(distDir, { recursive: true });
  copyFileSync(join(root, "client/src/aiti-model-gateway-client.mjs"), join(distDir, "aiti-model-gateway-client.mjs"));
  console.log("[deploy] → " + target);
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

// Dual-instance hot reload (per-machine basePath env) — failures allowed: deploy exit code unaffected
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
