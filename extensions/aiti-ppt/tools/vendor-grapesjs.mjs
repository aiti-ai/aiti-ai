#!/usr/bin/env node
/**
 * vendor-grapesjs.mjs — materialize the self-hosted GrapesJS assets used by the
 * web-editor page into web-editor/vendor/.
 *
 * The editor iframe loads these files through the host extension asset route
 * (GET /api/extensions/aiti-ppt/assets/web-editor/vendor/...), so the runtime
 * never hits a CDN. The assets are regenerable build products and gitignored:
 *   - bundled npm package / release archives exclude node_modules
 *   - deploy.mjs and package `prepack` call this script so every distribution
 *     channel carries the files.
 *
 * Source resolution (first hit wins):
 *   1. <extDir>/node_modules/grapesjs            (local dev install)
 *   2. node_modules/grapesjs walking up from <extDir> (hoisted install)
 *   3. npm pack grapesjs@<devDependencies.grapesjs> -> temp dir (bare CI tree)
 *
 * Output:
 *   web-editor/vendor/grapes.min.js
 *   web-editor/vendor/grapes.min.css
 *   web-editor/vendor/zh-locale.js     (window.__GJS_LOCALE_ZH = {...})
 *   web-editor/vendor/LICENSE
 *   web-editor/vendor/.version         (pin + fingerprint; skip when unchanged)
 *
 * Usage: node tools/vendor-grapesjs.mjs [extDir]
 */
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const extSrc = path.resolve(scriptDir, "..");
const extDir = path.resolve(process.argv[2] || extSrc);
const pkgJson = JSON.parse(readFileSync(path.join(extDir, "package.json"), "utf8"));
const spec = pkgJson.devDependencies?.grapesjs || pkgJson.dependencies?.grapesjs || "0.23.9";
const outDir = path.join(extDir, "web-editor", "vendor");

function findLocalPkg(startDir) {
  let cur = startDir;
  for (;;) {
    const cand = path.join(cur, "node_modules", "grapesjs", "dist", "grapes.min.js");
    if (existsSync(cand)) return path.join(cur, "node_modules", "grapesjs");
    const parent = path.dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function pkgFromNpmPack() {
  const tmp = mkdtempSync(path.join(tmpdir(), "aiti-grapesjs-"));
  const cleanup = () => { try { rmSync(tmp, { recursive: true, force: true }); } catch { /* ignore */ } };
  const env = { ...process.env };
  delete env.npm_config_dry_run;
  delete env.npm_config_json;
  const npmBin = process.platform === "win32" ? "npm.cmd" : "npm";
  const pack = spawnSync(npmBin, ["pack", `grapesjs@${spec}`, "--pack-destination", tmp, "--no-dry-run", "--loglevel=error", "--registry=https://registry.npmjs.org"], { encoding: "utf8", env });
  if (pack.status !== 0) { cleanup(); throw new Error(`npm pack grapesjs@${spec} failed: ${(pack.stderr || pack.stdout || "").slice(-400)}`); }
  const tgz = (pack.stdout || "").trim().split(/\r?\n/).pop() || "";
  if (!tgz) { cleanup(); throw new Error("npm pack produced no tarball name"); }
  const untar = spawnSync("tar", ["-xzf", path.join(tmp, tgz), "-C", tmp], { encoding: "utf8" });
  if (untar.status !== 0) { cleanup(); throw new Error(`tar extract failed: ${(untar.stderr || "").slice(-300)}`); }
  const dir = path.join(tmp, "package");
  if (!existsSync(path.join(dir, "dist", "grapes.min.js"))) { cleanup(); throw new Error("packed grapesjs has no dist/grapes.min.js"); }
  return { dir, cleanup };
}

/** Convert the CJS locale file (`exports.default = {...}`) into a browser global assignment. */
function localeToGlobal(localeFile) {
  const code = readFileSync(localeFile, "utf8");
  const exportsObj = {};
  // The locale file is a self-contained object literal with no requires.
  new Function("exports", code)(exportsObj);
  const dict = exportsObj.default || exportsObj;
  return "window.__GJS_LOCALE_ZH = " + JSON.stringify(dict) + ";\n";
}

function fingerprint(jsBuf) {
  return createHash("sha256").update(jsBuf).digest("hex").slice(0, 16);
}

function main() {
  const versionFile = path.join(outDir, ".version");
  const localPkg = findLocalPkg(extDir);
  const packed = localPkg ? null : pkgFromNpmPack();
  const pkgDir = localPkg || packed.dir;
  try {
    const jsFile = path.join(pkgDir, "dist", "grapes.min.js");
    const cssFile = path.join(pkgDir, "dist", "css", "grapes.min.css");
    const licenseFile = path.join(pkgDir, "LICENSE");
    const localeFile = path.join(pkgDir, "locale", "zh.js");
    const jsBuf = readFileSync(jsFile);
    const stamp = `${spec} ${fingerprint(jsBuf)}`;

    const targets = ["grapes.min.js", "grapes.min.css", "zh-locale.js", "LICENSE"];
    const complete = targets.every((f) => existsSync(path.join(outDir, f)));
    if (complete && existsSync(versionFile) && readFileSync(versionFile, "utf8").trim() === stamp) {
      console.log(`[vendor-grapesjs] up to date (${stamp})`);
      return;
    }
    mkdirSync(outDir, { recursive: true });
    copyFileSync(jsFile, path.join(outDir, "grapes.min.js"));
    copyFileSync(cssFile, path.join(outDir, "grapes.min.css"));
    if (existsSync(licenseFile)) copyFileSync(licenseFile, path.join(outDir, "LICENSE"));
    if (existsSync(localeFile)) writeFileSync(path.join(outDir, "zh-locale.js"), localeToGlobal(localeFile), "utf8");
    else writeFileSync(path.join(outDir, "zh-locale.js"), "window.__GJS_LOCALE_ZH = {};\n", "utf8");
    writeFileSync(versionFile, stamp + "\n", "utf8");
    console.log(`[vendor-grapesjs] wrote ${targets.join(", ")} -> web-editor/vendor (${stamp})`);
  } finally {
    if (packed) packed.cleanup();
  }
}

try {
  main();
} catch (e) {
  console.error("[vendor-grapesjs] " + ((e && e.message) || e));
  process.exit(1);
}
