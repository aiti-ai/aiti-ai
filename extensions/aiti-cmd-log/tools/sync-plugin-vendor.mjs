#!/usr/bin/env node
/**
 * sync-plugin-vendor — refresh the vendored pi-cmd-log copy inside aiti-cmd-log.
 *
 * Source of truth: pi-plugins/pi-cmd-log (repo checkout). The vendor copy ships
 * inside the aiti-cmd-log npm package and is materialized into
 * <agentDir>/extensions/pi-cmd-log by the extension's server startup (plugin
 * auto-register). Also refreshes vendor/unbash (the flat unbash package the
 * provisioner places at <materialized>/node_modules/unbash — the repo's
 * .gitignore excludes every node_modules dir under extensions, so the
 * committed vendor tree stays free of node_modules paths).
 *
 * Usage: node tools/sync-plugin-vendor.mjs [repoRoot]
 *   repoRoot defaults to the checkout containing this extension (cwd/.. walk).
 */
import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const extDir = resolve(here, "..");
const root = resolve(process.argv[2] || join(extDir, "..", ".."));

const pluginSrc = join(root, "pi-plugins", "pi-cmd-log");
const vendorPlugin = join(extDir, "vendor", "pi-cmd-log");
const vendorUnbash = join(extDir, "vendor", "unbash");

if (!existsSync(join(pluginSrc, "package.json"))) {
  console.error(`[sync-plugin-vendor] plugin source not found: ${pluginSrc}`);
  process.exit(1);
}

// 1) plugin tree (no node_modules / lockfile — the vendor copy is source-only)
rmSync(vendorPlugin, { recursive: true, force: true });
mkdirSync(dirname(vendorPlugin), { recursive: true });
cpSync(pluginSrc, vendorPlugin, {
  recursive: true,
  filter: (src) => !src.includes("node_modules") && !src.endsWith("package-lock.json") && !src.includes("/test"),
});

// 2) flat unbash package (resolution: repo root node_modules first, then the
// plugin's own install — whichever checkout has it)
const unbashCandidates = [
  join(root, "node_modules", "unbash"),
  join(pluginSrc, "node_modules", "unbash"),
];
const unbashSrc = unbashCandidates.find((p) => existsSync(join(p, "package.json")));
if (!unbashSrc) {
  console.error("[sync-plugin-vendor] unbash not found (run npm install in the plugin dir first)");
  process.exit(1);
}
rmSync(vendorUnbash, { recursive: true, force: true });
mkdirSync(vendorUnbash, { recursive: true });
for (const entry of ["package.json", "dist", "LICENSE", "README.md"]) {
  const src = join(unbashSrc, entry);
  if (existsSync(src)) cpSync(src, join(vendorUnbash, entry), { recursive: true });
}

console.log(`[sync-plugin-vendor] vendor refreshed:\n  ${vendorPlugin}\n  ${vendorUnbash}  (from ${unbashSrc})`);
