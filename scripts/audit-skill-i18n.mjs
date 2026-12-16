#!/usr/bin/env node
/**
 * audit-skill-i18n — check the bilingual skill-manual convention of AI help points.
 *
 * Every extension can ship help points as `skills/<name>/SKILL.md` (frontmatter + a manual body the
 * agent reads). The base manual is Chinese; an English UI is served the body-only translation
 * `SKILL.en.md` beside it (see aiti-helper prompt-i18n / prompt-build). This script audits pairs:
 *
 *   1. missing SKILL.en.md
 *   2. CJK characters left in the English prose (code spans and fences are exempt: a manual may have to
 *      quote a literal the extension really emits, e.g. a Chinese confirm token)
 *   3. unbalanced ``` fences
 *   4. backticked identifiers (tool names, API paths, placeholders, file paths) dropped in translation
 *   5. implausible size ratio (translation may be shorter/longer, not 3x)
 *
 * Usage:
 *   node scripts/audit-skill-i18n.mjs [--root <aiti-ai checkout>] [--strict] [--only <substring>]
 *   --strict  exit 1 on any finding (default: print the report, exit 0)
 */
import { readFileSync, existsSync, readdirSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";

const args = process.argv.slice(2);
const getArg = (name, fallback = null) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] && !args[i + 1].startsWith("--") ? args[i + 1] : fallback;
};
const root = resolve(getArg("--root", resolve(import.meta.dirname, "..")));
const strict = args.includes("--strict");
const only = getArg("--only", null);

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/;
const IDENT = /^(?:aiti_|session_|mcp__|ai\.|skills\/|extensions\/)|[/_.]\w|\{.*\}/;

/** Collect every `skills/<name>/SKILL.md` under the given bases. */
function* skillFiles(bases) {
  for (const base of bases) {
    const dir = join(root, base);
    if (!existsSync(dir)) continue;
    for (const ext of readdirSync(dir)) {
      const skills = join(dir, ext, "skills");
      if (!existsSync(skills) || !statSync(skills).isDirectory()) continue;
      for (const name of readdirSync(skills)) {
        const file = join(skills, name, "SKILL.md");
        if (existsSync(file)) yield file;
      }
    }
  }
}

/** Backticked tokens worth carrying into the translation (drops Chinese labels). */
function identifiers(markdown) {
  const out = new Set();
  for (const m of markdown.matchAll(/`([^`\n]{1,120})`/g)) {
    const token = m[1].trim();
    if (!token || CJK.test(token)) continue;
    if (!IDENT.test(token) && !/^[A-Za-z][\w.-]*$/.test(token)) continue;
    if (token.length < 3) continue;
    out.add(token);
  }
  return out;
}

const fences = (text) => (text.match(/^```/gm) || []).length;
const headings = (text) => (text.match(/^#{1,4} /gm) || []).length;

let checked = 0;
const problems = [];
for (const base of ["extensions", "pi-plugins", "integrations"]) {
  for (const zhPath of skillFiles([base])) {
    if (only && !zhPath.includes(only)) continue;
    const dir = dirname(zhPath);
    const rel = dir.slice(root.length + 1);
    const enPath = join(dir, "SKILL.en.md");
    checked++;
    if (!existsSync(enPath)) {
      problems.push({ rel, kind: "missing", detail: "no SKILL.en.md" });
      continue;
    }
    const zh = readFileSync(zhPath, "utf8");
    const en = readFileSync(enPath, "utf8");
    // Code is exempt: literals the extension actually emits (confirm tokens, markers, error strings) may be
    // Chinese and must be quoted verbatim. Only prose is held to the English-only rule.
    const prose = en.replace(/```[\s\S]*?```/g, "").replace(/`[^`\n]*`/g, "");
    const cjkLines = prose.split("\n").map((l, i) => [i + 1, l]).filter(([, l]) => CJK.test(l));
    if (cjkLines.length) {
      problems.push({ rel, kind: "cjk", detail: cjkLines.slice(0, 3).map(([n, l]) => `${n}: ${l.trim().slice(0, 60)}`).join(" | ") });
    }
    if (fences(en) % 2 !== 0) problems.push({ rel, kind: "fence", detail: "unbalanced code fences" });
    if (fences(en) !== fences(zh)) problems.push({ rel, kind: "fence", detail: `fence count ${fences(en)} vs source ${fences(zh)}` });
    if (headings(en) !== headings(zh)) problems.push({ rel, kind: "heading", detail: `heading count ${headings(en)} vs source ${headings(zh)}` });
    const missing = [...identifiers(zh)].filter((t) => !en.includes(t));
    if (missing.length) problems.push({ rel, kind: "ident", detail: missing.slice(0, 5).join(" ") });
    // Compare bytes: Chinese characters cost 3 bytes each, so a fair "did it grow/shrink" signal needs bytes.
    const ratio = Buffer.byteLength(en) / Math.max(1, Buffer.byteLength(zh));
    if (ratio < 0.45 || ratio > 2.2) problems.push({ rel, kind: "size", detail: `ratio ${ratio.toFixed(2)}` });
  }
}

const label = { missing: "MISSING", cjk: "CJK", fence: "FENCE", heading: "HEADING", ident: "IDENT", size: "SIZE" };
for (const p of problems) console.log(`${label[p.kind].padEnd(7)} ${p.rel}  ${p.detail}`);
const byKind = problems.reduce((acc, p) => ((acc[p.kind] = (acc[p.kind] || 0) + 1), acc), {});
console.log(`\n[skill-i18n] ${checked} skill(s) checked · ${problems.length} finding(s)` +
  (problems.length ? " · " + Object.entries(byKind).map(([k, n]) => `${k}=${n}`).join(" ") : " · all clean"));
if (strict && problems.length) process.exit(1);