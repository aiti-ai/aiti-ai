#!/usr/bin/env node
/**
 * Local patch for @univerjs/ui (idempotent, version tolerant): drop the
 * `window.addEventListener("unload", ...)` inside DesktopBeforeCloseService.
 *
 * Why: Chrome 153 denies unload handlers via the default permissions policy,
 * so the registration throws a visible "Permissions policy violation" console
 * error. The service is the Electron desktop close hook — dead code on the
 * web, so dropping the listener costs nothing.
 *
 * Wired before vite build via build:client (same recipe as aiti-editor's
 * patch-markdown-docx.mjs). npm install / reconcile restores the pristine
 * file; the next build re-applies the patch.
 */
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(fileURLToPath(new URL("..", import.meta.url)));
const UNLOAD_LINE = 'window.addEventListener("unload", this._unloadHandler);';
const NOTE = "// Chrome 153 denies unload handlers (permissions policy); the desktop close hook is Electron-only and dead on the web";

function patchFile(path) {
  if (!existsSync(path)) return "missing";
  let src = readFileSync(path, "utf8");
  if (src.includes(NOTE)) return "already";
  if (!src.includes(UNLOAD_LINE)) return "no-match";
  // lib/es/index.js is a minified single line — do NOT anchor to a newline.
  const next = src.replace(UNLOAD_LINE, NOTE);
  if (next === src || next.includes(UNLOAD_LINE)) return "no-match";
  writeFileSync(path, next);
  return next.includes(UNLOAD_LINE) ? "no-match" : "patched";
}

let touched = 0;
const uiDir = join(root, "node_modules", "@univerjs", "ui", "lib");
const files = [];
for (const sub of ["es", "cjs"]) {
  const p = join(uiDir, sub, "index.js");
  if (existsSync(p)) files.push(p);
}
const rootIndex = join(uiDir, "index.js");
if (existsSync(rootIndex)) files.push(rootIndex);
for (const file of files) {
  const result = patchFile(file);
  if (result === "patched") touched += 1;
  console.log(`[aiti-sheet-univer] patch @univerjs/ui ${result}: ${file.slice(root.length + 1)}`);
}
if (touched === 0) console.log("[aiti-sheet-univer] markdown: nothing to patch (absent, already patched, or version drifted)");
