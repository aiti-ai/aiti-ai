#!/usr/bin/env node
/**
 * Deploy aiti-search-everywhere to ~/.pi/web{,-dev}/extensions/.
 *
 * The extension is index.ts (manifest + prompt-history server), the client
 * bundle, its server helpers and the icon. Defaults to both trees; `--prod`
 * writes the production tree only, `--dev` the development tree only
 * (deploy-all.mjs forwards them).
 */
import { cpSync, existsSync, mkdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { notifyReconcile } from "@aiti-ai/ext-shared/reconcile-deps";
import { devExtensionsRepo, prodExtensionsRepo } from "@aiti-ai/ext-shared/deploy-target";
import { deployCommit } from "@aiti-ai/ext-shared/deploy-commit";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const wantClient = existsSync(join(root, "client", "src", "entry.tsx"));
const prodOnly = process.argv.includes("--prod");
const devOnly = process.argv.includes("--dev");
const files = ["index.ts", "package.json", "icons/search.svg", "server"];

const bases = [
  ...(prodOnly ? [] : [devExtensionsRepo()]),
  ...(devOnly ? [] : [prodExtensionsRepo()]),
];
// The client bundle is built from source when present (the manager panel).
if (wantClient) {
  const { spawnSync } = await import("node:child_process");
  const build = spawnSync(process.execPath, ["tools/build-client.mjs"], { cwd: root, stdio: "inherit", shell: false });
  if (build.status !== 0) {
    console.error("[deploy] client build failed; aborting deploy");
    process.exit(build.status ?? 1);
  }
}

for (const base of bases) {
  const dest = join(base, "aiti-search-everywhere");
  mkdirSync(dest, { recursive: true });
  for (const file of files) {
    if (!existsSync(join(root, file))) continue;
    mkdirSync(dirname(join(dest, file)), { recursive: true });
    cpSync(join(root, file), join(dest, file), { recursive: true });
  }
  if (wantClient && existsSync(join(root, "dist", "aiti-search-everywhere.mjs"))) {
    mkdirSync(join(dest, "dist"), { recursive: true });
    cpSync(join(root, "dist", "aiti-search-everywhere.mjs"), join(dest, "dist", "aiti-search-everywhere.mjs"));
  }
  console.log(`[deploy] aiti-search-everywhere → ${dest}`);
}

// The production extensions tree is a git repository; a failed commit never
// fails the deploy.
try {
  deployCommit({
    repo: prodExtensionsRepo(),
    name: "aiti-search-everywhere",
    paths: ["aiti-search-everywhere"],
    log: (message) => console.log(`[deploy] ${message}`),
  });
} catch (error) {
  console.log(`[deploy] deploy commit skipped (${String(error && error.message || error)})`);
}

// Shared dependencies (allowed to fail: nothing to install for this pack).
await notifyReconcile().catch(() => undefined);

// Hot reload both instances (basePath env per machine); a stopped instance
// only prints a hint and never fails the deploy.
try {
  const { reloadInstances } = await import("@aiti-ai/ext-shared/reload-instances");
  await reloadInstances();
} catch (error) {
  console.log("[deploy] automatic reload skipped (" + String((error && error.message) || error) + ") — POST /api/extensions/reload manually");
}

// dev-pack: sources and build tooling straight into the deployed directory, so
// an AI window can edit in place. Failures never affect the deploy exit code.
try {
  const { packDevPack } = await import("@aiti-ai/ext-shared/dev-pack");
  packDevPack({ extRoot: resolve(import.meta.dirname, ".."), log: (message) => console.log("[deploy] " + message) });
} catch (error) {
  console.log("[deploy] dev-pack skipped (" + String((error && error.message) || error) + ")");
}