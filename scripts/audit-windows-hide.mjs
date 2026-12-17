#!/usr/bin/env node
/**
 * Guard: find child_process spawn/exec calls whose options object lacks
 * `windowsHide`. Comment- and string-aware: only real call sites count.
 * Console-less parents (GUI launcher, service, scheduled task) otherwise pop
 * a visible console window per child on Windows.
 *
 * CLI: `node scripts/audit-windows-hide.mjs` (exit 1 on gaps).
 * Library: `scanWindowsHideGaps(rootDir)` for the regression test.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

const ROOTS = ["lib", "app", "bin", "components", "hooks", "extensions", "packages", "scripts", "pi-plugins"];
const SKIP_DIRS = new Set([
  "node_modules", "vendor", ".next", ".git", "dist", "build",
  ".pipeline-dist", ".local-pkgs", ".build-root", "coverage",
]);
const SKIP_FILE = /(^|[/\\])(\.test\.|__fixtures__)|\.test\.[mc]?[jt]s$|[/\\]tools[/\\]/;
const CALL = /\b(?:spawn|spawnSync|execFile|execFileAsync|execSync)\s*\(/;
const ALLOW = [
  // node-pty's spawn is ConPTY: no console window is created.
  "lib/terminal-manager.ts",
  // Comments only, no real child_process calls.
  "extensions/aiti-custom-agent/core.cjs",
  // Test fixture processes run inside the test runner's console.
  "lib/__fixtures__/mcp-env-server.mjs",
  // Forwards to starter.spawn(); direct/wrapper starters hardcode windowsHide.
  "lib/session/index.ts",
];

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const e of entries) {
    if (e.isDirectory()) {
      if (SKIP_DIRS.has(e.name) || e.name.startsWith("node_modules.")) continue;
      walk(join(dir, e.name), out);
    } else if (/\.(ts|tsx|js|mjs|cjs)$/.test(e.name) && !SKIP_FILE.test(`${dir}/${e.name}`)) {
      out.push(join(dir, e.name));
    }
  }
}

/** Strip comments and string/template literals, preserving newlines. */
function mask(code) {
  let out = "";
  let i = 0;
  let mode = null; // "'", '"', "`", "line", "block"
  while (i < code.length) {
    const c = code[i];
    const n = code[i + 1];
    if (mode === null) {
      if (c === "/" && n === "/") { mode = "line"; out += "  "; i += 2; continue; }
      if (c === "/" && n === "*") { mode = "block"; out += "  "; i += 2; continue; }
      if (c === '"' || c === "'" || c === "`") { mode = c; out += " "; i++; continue; }
      out += c; i++; continue;
    }
    if (mode === "line") {
      if (c === "\n") { mode = null; out += "\n"; } else out += " ";
      i++; continue;
    }
    if (mode === "block") {
      if (c === "*" && n === "/") { mode = null; out += "  "; i += 2; continue; }
      out += c === "\n" ? "\n" : " ";
      i++; continue;
    }
    // string/template
    if (c === "\\") { out += "  "; i += 2; continue; }
    if (c === mode) { mode = null; out += " "; i++; continue; }
    if (mode === "`" && c === "$" && n === "{") {
      // Template expression: scan to matching brace, masking nested strings.
      let d = 1; out += "  "; i += 2;
      while (i < code.length && d > 0) {
        const cc = code[i];
        if (cc === "{" ) d++;
        else if (cc === "}") d--;
        else if (cc === '"' || cc === "'" || cc === "`") {
          const q = cc; i++;
          while (i < code.length) {
            if (code[i] === "\\") { i += 2; continue; }
            if (code[i] === q) break;
            if (code[i] === "\n") out += "\n"; else out += " ";
            i++;
          }
        }
        out += cc === "\n" ? "\n" : " ";
        i++;
      }
      continue;
    }
    out += c === "\n" ? "\n" : " ";
    i++;
  }
  return out;
}

/** Last top-level `{...}` object literal inside [p+1, end); returns [start, end] or null. */
function lastObject(code, from, to) {
  let start = -1, d = 0;
  for (let j = from; j < to; j++) {
    const c = code[j];
    if (c === "{") { if (d === 0) start = j; d++; }
    else if (c === "}") { d--; if (d === 0) return [start, j]; }
  }
  return null;
}

/** Scan the repo tree; returns { gaps, noOpts } with "file:line" strings. */
export function scanWindowsHideGaps(rootDir = process.cwd()) {
  const files = [];
  for (const r of ROOTS) {
    const abs = join(rootDir, r);
    try { statSync(abs); walk(abs, files); } catch { /* missing root */ }
  }

  const gaps = [];
  const noOpts = [];
  for (const file of files) {
    let rel = file.replace(/\\/g, "/");
    const rootNorm = rootDir.replace(/\\/g, "/").replace(/\/+$/, "");
    if (rel.startsWith(rootNorm + "/")) rel = rel.slice(rootNorm.length + 1);
    if (ALLOW.includes(rel)) continue;
    let src;
    try { src = readFileSync(file, "utf8"); } catch { continue; }
    const masked = mask(src);
    // Find caller matches in masked code, then inspect real source slices.
    const re = new RegExp(CALL.source, "g");
    let m;
    while ((m = re.exec(masked))) {
      const start = m.index;
      const p = masked.indexOf("(", start);
      let d = 0, i = p, topColon = false;
      for (; i < masked.length; i++) {
        if (masked[i] === "(") d++;
        else if (masked[i] === ")") { d--; if (d === 0) break; }
        else if (masked[i] === ":" && d === 1) topColon = true; // TS signature, not a call
      }
      if (topColon) { re.lastIndex = i + 1; continue; }
      const obj = lastObject(masked, p + 1, i);
      const name = masked.slice(start, p).trim();
      if (obj) {
        const text = masked.slice(obj[0], obj[1] + 1);
        if (!/windowsHide/.test(text)) {
          const line = masked.slice(0, start).split("\n").length;
          gaps.push(`${rel}:${line} ${name}(...)`);
        }
      } else {
        const args = masked.slice(p + 1, i);
        if (/\bopts\b|\boptions\b|\bspec\b/.test(args)) {
          const line = masked.slice(0, start).split("\n").length;
          noOpts.push(`${rel}:${line} ${name}(... variable options)`);
        }
      }
      re.lastIndex = i + 1;
    }
  }
  return { gaps, noOpts };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const { gaps, noOpts } = scanWindowsHideGaps();
  if (gaps.length) {
    console.log(`GAPS (${gaps.length}):`);
    for (const g of gaps) console.log("  " + g);
  }
  if (noOpts.length) {
    console.log(`VARIABLE OPTIONS to review (warning only, ${noOpts.length}):`);
    for (const g of noOpts) console.log("  " + g);
  }
  if (!gaps.length) console.log("CLEAN");
  process.exit(gaps.length ? 1 : 0);
}
