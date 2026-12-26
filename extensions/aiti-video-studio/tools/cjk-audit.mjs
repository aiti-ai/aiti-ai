#!/usr/bin/env node
/**
 * cjk-audit — source-level CJK leak scan for client UI text.
 *
 * It checks JSX text nodes and title/placeholder/aria-label attributes: every Chinese
 * literal must be mapped by translateUiText() or explicitly marked with `cjk-ok`.
 * Dynamic expressions/template strings and scene/block user data are skipped.
 *
 * Usage: node tools/cjk-audit.mjs [--strict]
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { translateUiText } from "../client/src/ui-i18n.ts";

const root = new URL("../client/src", import.meta.url).pathname;
const strict = process.argv.includes("--strict");
const SKIP = /(ui-i18n|scene-ops|assets-panel|global-interaction|templates|scene-template)/;
const DYNAMIC = /\{|\}|`/;
const USER_DATA = /^(中文|English|日本語|한국어|Español|Français|Deutsch|Português|argo-|mosaic|pixel|TODO)/i;
const rows = [];

function walk(dir) {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) { walk(p); continue; }
    if (!/\.(ts|tsx)$/.test(name) || SKIP.test(p)) continue;
    const src = readFileSync(p, "utf8");
    const rel = relative(root, p);
    for (const m of src.matchAll(/>([^<>{}\n]*[\u4e00-\u9fff][^<>{}\n]*)</g)) {
      const text = m[1].trim();
      if (text && !DYNAMIC.test(text) && !USER_DATA.test(text)) rows.push({ rel, text, line: src.slice(0, m.index).split("\n").length });
    }
    for (const m of src.matchAll(/(?:title|placeholder|aria-label)=["']([^"']*[\u4e00-\u9fff][^"']*)["']/g)) {
      const text = m[1].trim();
      if (text && !DYNAMIC.test(text) && !USER_DATA.test(text)) rows.push({ rel, text, line: src.slice(0, m.index).split("\n").length });
    }
  }
}
walk(root);
const missing = [];
for (const r of rows) {
  if (translateUiText(r.text) !== r.text) continue;
  const line = readFileSync(join(root, r.rel), "utf8").split("\n")[r.line - 1] || "";
  if (line.includes("cjk-ok")) continue;
  missing.push(r);
}
if (!missing.length) { console.log("CJK audit: no untranslated static UI text"); process.exit(0); }
for (const r of missing.slice(0, 80)) console.log(`${r.rel}:${r.line}: ${r.text}`);
console.log(`CJK audit: ${missing.length} candidate(s)${strict ? "" : " (report only)"}`);
if (strict) process.exit(1);
