#!/usr/bin/env node
/**
 * Build-time dependency guard for extension client builds.
 *
 * `npm run build:client` is often invoked directly (not through
 * `npm run local`), on a fresh clone or a machine where only the shared
 * runtime root was reconciled. Client builds resolve vite, markdown-docx and
 * friends from the extension's own node_modules, so a missing devDependency
 * used to surface as a cryptic "Cannot find module .../vite".
 *
 * This script checks every declared dependency the way Node resolves them
 * from the extension directory and runs one `npm install` when something is
 * missing. Install failures only warn: the build that follows reports the
 * real error.
 */
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const root = process.cwd();
const pkgPath = join(root, "package.json");
if (!existsSync(pkgPath)) process.exit(0);
const pkg = JSON.parse(readFileSync(pkgPath, "utf8"));
const declared = new Set([
  ...Object.keys(pkg.dependencies ?? {}),
  ...Object.keys(pkg.devDependencies ?? {}),
]);
const req = createRequire(pkgPath);
const missing = [];
for (const name of declared) {
  try {
    req.resolve(name);
    continue;
  } catch {
    /* fall through to the package.json probe */
  }
  try {
    req.resolve(`${name}/package.json`);
    continue;
  } catch {
    /* fall through to the directory check */
  }
  if (!existsSync(join(root, "node_modules", ...name.split("/")))) missing.push(name);
}
if (missing.length === 0) process.exit(0);

const shown = missing.slice(0, 5).join(", ") + (missing.length > 5 ? ` +${missing.length - 5}` : "");
console.log(`[ext-deps] ${pkg.name ?? root}: installing missing local deps (${shown})`);
const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const r = spawnSync(`${npm} install --no-audit --no-fund --no-package-lock`, {
  cwd: root,
  stdio: "inherit",
  shell: true,
});
if (r.status !== 0) {
  console.warn(`[ext-deps] npm install failed (exit ${r.status}) — the build below reports what is actually missing`);
}
process.exit(0);
