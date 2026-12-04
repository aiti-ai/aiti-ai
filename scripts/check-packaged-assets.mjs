#!/usr/bin/env node
// check-packaged-assets — publish-time guard for files that ship inside extensions
// but are NOT produced by a client bundle, so a missing one is invisible until an
// installed user hits a 404 (or the extension falls back to a degraded UI).
//
// Checks (per extension directory):
//  1) every `client: "dist/…"` declaration in index.ts has that file on disk
//     (catches "build:client missing → build step skipped → client 404");
//  2) aiti-editor ships its Monaco AMD tree (`monaco/vs/loader.js`) — it is served
//     verbatim by the host asset route and is materialized by
//     extensions/aiti-editor/tools/materialize-monaco.mjs, which the npm publish
//     workflow runs before packing.
//
// Usage: node scripts/check-packaged-assets.mjs [--root <aiti-ai checkout>]

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const argv = process.argv.slice(2);
const rootIdx = argv.indexOf("--root");
const ROOT = resolve(rootIdx >= 0 && argv[rootIdx + 1]
  ? argv[rootIdx + 1]
  : join(dirname(fileURLToPath(import.meta.url)), ".."));
const EXT_ROOT = join(ROOT, "extensions");

// Non-extension directories (same set as the extension gates) + build artefacts.
const EXCLUDED = new Set(["_shared", "templates", "sm-demo-source", "demo", "node_modules"]);

// Files whose presence is part of the published contract, keyed by extension id.
const REQUIRED_ASSETS = {
  "aiti-editor": ["monaco/vs/loader.js"],
};

function extensionDirs() {
  let entries;
  try { entries = readdirSync(EXT_ROOT, { withFileTypes: true }); } catch { return []; }
  return entries
    .filter((e) => e.isDirectory() && !e.name.startsWith(".") && !EXCLUDED.has(e.name))
    .map((e) => e.name)
    .sort();
}

function declaredClientFiles(extDir) {
  const entry = join(extDir, "index.ts");
  if (!existsSync(entry)) return [];
  const src = readFileSync(entry, "utf8");
  const out = [];
  // Same pattern as scripts/build-bundled-package.mjs: client: "dist/<bundle>"
  for (const m of src.matchAll(/(?<![\w$])client\s*:\s*"([^"]+)"/g)) {
    if (m[1].startsWith("dist/")) out.push(m[1]);
  }
  return out;
}

let failed = 0;
const checked = [];
for (const id of extensionDirs()) {
  const extDir = join(EXT_ROOT, id);
  if (!statSync(extDir, { throwIfNoEntry: false })?.isDirectory()) continue;
  if (!existsSync(join(extDir, "package.json"))) continue;
  checked.push(id);

  for (const rel of declaredClientFiles(extDir)) {
    if (!existsSync(join(extDir, rel))) {
      console.error(`[pack-assets] ✗ ${id}: client bundle declared but missing: ${rel} (run the extension's build:client)`);
      failed++;
    }
  }
  for (const rel of REQUIRED_ASSETS[id] ?? []) {
    if (!existsSync(join(extDir, rel))) {
      console.error(`[pack-assets] ✗ ${id}: required asset missing: ${rel}`);
      failed++;
    }
  }
}

if (failed > 0) {
  console.error(`[pack-assets] ${failed} problem(s) across ${checked.length} extensions — refusing to publish a broken tree`);
  process.exit(1);
}
console.log(`[pack-assets] ✓ ${checked.length} extensions: client declarations + required assets present`);
