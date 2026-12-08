#!/usr/bin/env node
/**
 * Documentation guards for CI.
 *
 * Checks, in this order:
 *   1. relative markdown links resolve (fenced code blocks are skipped; http(s)/mailto/anchors ignored)
 *   2. repository paths written in backticks resolve (a small allowlist covers illustrative paths)
 *   3. private-surface patterns: RFC1918 addresses, host home directories, `~/.aiti`, the phrase
 *      "private source workspace", plus extra terms from AITI_DOC_BANNED or ~/.aiti/docs-banned.json
 *   4. the `<!-- bundled-extensions: N -->` marker matches the packages actually shipped
 *      (extensions/* with a piWeb manifest, minus package.json `files` exclusions)
 *   5. English/Chinese heading counts stay aligned for paired documents (warning only)
 *
 * Usage:
 *   node scripts/check-docs.mjs [--root <dir>] [--json] [--quiet]
 *
 * Exit codes: 0 clean (warnings allowed), 1 at least one error.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const ROOT_ARG = process.argv.indexOf("--root");
const DEFAULT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = ROOT_ARG >= 0 && process.argv[ROOT_ARG + 1] ? resolve(process.argv[ROOT_ARG + 1]) : DEFAULT_ROOT;
const JSON_OUT = process.argv.includes("--json");
const QUIET = process.argv.includes("--quiet");

const SKIP_DIRS = /(^|\/)(node_modules|\.next[^/]*|\.docker-build-context|dist|tmp|test-results|vendor|target|\.git)(\/|$)/;

/** Tracked markdown files, relative to root. Falls back to a filesystem walk outside git checkouts. */
export function listMarkdown(root, git = true) {
  if (git) {
    try {
      const out = execFileSync("git", ["-C", root, "ls-files", "-z", "*.md"], { encoding: "utf8" });
      return out
        .split("\0")
        .filter(Boolean)
        .filter((p) => !SKIP_DIRS.test(p) && existsSync(join(root, p)))
        .sort();
    } catch {
      /* fall through to the walk */
    }
  }
  const found = [];
  const walk = (dir, rel) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const relPath = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (SKIP_DIRS.test(`/${relPath}/`)) continue;
        walk(join(dir, entry.name), relPath);
      } else if (entry.name.endsWith(".md")) {
        found.push(relPath);
      }
    }
  };
  walk(root, "");
  return found.sort();
}

/** Remove fenced code blocks so examples never fail the link and path checks. */
export function stripFences(markdown) {
  return markdown.replace(/^```[\s\S]*?^```/gm, "");
}

/** Resolve a markdown link target to a repo path, or null when it is not a local link. */
export function localLinkTarget(raw) {
  let target = String(raw || "").trim();
  if (!target || target.startsWith("#")) return null;
  if (/^(https?:|mailto:|tel:|data:|javascript:)/i.test(target)) return null;
  target = target.split(/\s+/)[0];
  if (target.startsWith("<") && target.endsWith(">")) target = target.slice(1, -1);
  const hash = target.indexOf("#");
  if (hash >= 0) target = target.slice(0, hash);
  if (!target || target.startsWith("/")) return null;
  try {
    target = decodeURIComponent(target);
  } catch {
    /* keep the raw target */
  }
  return target;
}

export function brokenRelativeLinks(root, files) {
  const errors = [];
  for (const file of files) {
    const text = stripFences(readFileSync(join(root, file), "utf8"));
    const re = /\[[^\]]*\]\(([^)]+)\)/g;
    for (const match of text.matchAll(re)) {
      const target = localLinkTarget(match[1]);
      if (!target) continue;
      const abs = resolve(dirname(join(root, file)), target);
      if (!existsSync(abs)) errors.push({ file, message: `broken relative link: ${target}` });
    }
  }
  return errors;
}

/** Paths that are illustrative rather than real files in this repository. */
const PATH_ALLOWLIST = new Set([
  "extensions/skills/prompts/themes", // pi package resource field list, not a path
  "extensions/mcp/cli.js", // path inside the pi SDK, not this repo
  "lib/i18n/messages/ja.ts", // hypothetical locale example
]);

const REPO_PATH_PREFIX = /^(app|lib|components|hooks|bin|scripts|extensions|packages|pi-plugins|integrations|docker|e2e|docs|public|releases)\//;

export function deadRepoPaths(root, files) {
  const errors = [];
  for (const file of files) {
    const text = stripFences(readFileSync(join(root, file), "utf8"));
    if (!isCoreDoc(file)) continue;
    for (const match of text.matchAll(/`([^`\n]+)`/g)) {
      let candidate = match[1].trim().replace(/[.,;:]+$/, "");
      if (!REPO_PATH_PREFIX.test(candidate)) continue;
      if (/[*<>{}$…→\s]/.test(candidate) || candidate.endsWith("/") || !/\.[a-z0-9]{1,8}$/i.test(candidate)) continue;
      if (PATH_ALLOWLIST.has(candidate)) continue;
      const fromRoot = existsSync(join(root, candidate));
      const fromFile = existsSync(resolve(dirname(join(root, file)), candidate));
      if (!fromRoot && !fromFile) errors.push({ file, message: `dead repository path: ${candidate}` });
    }
  }
  return errors;
}

const PRIVATE_PATTERNS = [
  { name: "RFC1918 address", re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3})\b/g },
];

/** Internal-context patterns checked only in the project-level documents, not in package docs. */
const CORE_PRIVATE_PATTERNS = [
  { name: "~/.aiti path", re: /~\/\.aiti\b/g },
  { name: "private source workspace", re: /private[- ]source[- ]workspace/gi },
];

/** Root documents, docs/, and the docker manual: the pages a contributor lands on. */
export function isCoreDoc(file) {
  return /^[^/]+\.md$/.test(file) || /^docs\//.test(file) || /^docker\/README[^/]*\.md$/.test(file);
}

const ALLOWED_HOME_USERS = new Set(["node", "aiti", "alice", "bob", "pi", "user", "example", "runner", "ubuntu", "me", "you", "w"]);
const HOME_PATH = /\/home\/([A-Za-z0-9._-]+)\//g;
const WIN_HOME_PATH = /C:\\+Users\\+([A-Za-z0-9._-]+)\\+/g;

/** Extra banned terms stay out of the repository: AITI_DOC_BANNED=a,b or ~/.aiti/docs-banned.json. */
function extraBannedTerms() {
  const terms = [];
  const env = process.env.AITI_DOC_BANNED;
  if (env) terms.push(...env.split(",").map((s) => s.trim()).filter(Boolean));
  const file = process.env.AITI_DOC_BANNED_FILE || join(process.env.HOME || "", ".aiti", "docs-banned.json");
  if (existsSync(file)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8"));
      if (Array.isArray(parsed.terms)) terms.push(...parsed.terms.filter((s) => typeof s === "string" && s));
    } catch {
      /* an unreadable local list is not a failure */
    }
  }
  return [...new Set(terms)];
}

export function privateSurfaceHits(root, files, terms = extraBannedTerms()) {
  const errors = [];
  for (const file of files) {
    const text = stripFences(readFileSync(join(root, file), "utf8"));
    const push = (message) => errors.push({ file, message });
    for (const { name, re } of PRIVATE_PATTERNS) {
      for (const match of text.matchAll(re)) push(`${name}: ${match[0]}`);
    }
    if (isCoreDoc(file)) {
      for (const { name, re } of CORE_PRIVATE_PATTERNS) {
        for (const match of text.matchAll(re)) push(`${name}: ${match[0]}`);
      }
    }
    for (const match of text.matchAll(HOME_PATH)) {
      if (!ALLOWED_HOME_USERS.has(match[1])) push(`host home directory: /home/${match[1]}/`);
    }
    for (const match of text.matchAll(WIN_HOME_PATH)) {
      if (!ALLOWED_HOME_USERS.has(match[1])) push(`host home directory: C:\\Users\\${match[1]}\\`);
    }
    for (const term of terms) {
      if (text.toLowerCase().includes(term.toLowerCase())) push(`banned term: ${term}`);
    }
  }
  return errors;
}

/** Bundled extension count: extensions/* with a piWeb manifest, minus package.json `files` exclusions. */
export function bundledExtensionCount(root) {
  const pkg = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const excluded = new Set(
    (pkg.files || [])
      .filter((entry) => typeof entry === "string" && entry.startsWith("!extensions/"))
      .map((entry) => entry.slice("!extensions/".length).split("/")[0])
      .filter((name) => name && name !== "*"),
  );
  const dir = join(root, "extensions");
  if (!existsSync(dir)) return 0;
  let count = 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory() || excluded.has(entry.name)) continue;
    const manifest = join(dir, entry.name, "package.json");
    if (!existsSync(manifest)) continue;
    try {
      if (JSON.parse(readFileSync(manifest, "utf8")).piWeb) count += 1;
    } catch {
      /* an unreadable manifest cannot ship */
    }
  }
  return count;
}

export function markerMismatches(root, files, actual) {
  const errors = [];
  const marker = /<!--\s*bundled-extensions:\s*(\d+)\s*-->/;
  for (const file of files) {
    const text = readFileSync(join(root, file), "utf8");
    for (const match of text.matchAll(new RegExp(marker.source, "g"))) {
      if (Number(match[1]) !== actual) {
        errors.push({ file, message: `extension count marker says ${match[1]}, shipped packages are ${actual}` });
      }
    }
  }
  return errors;
}

export const DOC_PAIRS = [
  ["README.md", "docs/README.zh-CN.md"],
  ["ARCHITECTURE.md", "ARCHITECTURE.zh-CN.md"],
  ["docs/index.md", "docs/index.zh-CN.md"],
  ["docs/extensions.md", "docs/extensions.zh-CN.md"],
  ["docs/fork-divergences.md", "docs/fork-divergences.zh-CN.md"],
  ["docs/release.md", "docs/release.zh-CN.md"],
];

export function structureWarnings(root, pairs = DOC_PAIRS) {
  const warnings = [];
  for (const [en, zh] of pairs) {
    if (!existsSync(join(root, en)) || !existsSync(join(root, zh))) continue;
    const headings = (file) => (readFileSync(join(root, file), "utf8").match(/^#{2,3} /gm) || []).length;
    const a = headings(en);
    const b = headings(zh);
    if (a !== b) warnings.push({ file: zh, message: `heading count ${b} differs from ${en} (${a})` });
  }
  return warnings;
}

export function runChecks({ root = ROOT, files } = {}) {
  const docs = files || listMarkdown(root);
  const count = bundledExtensionCount(root);
  const errors = [
    ...brokenRelativeLinks(root, docs),
    ...deadRepoPaths(root, docs),
    ...privateSurfaceHits(root, docs),
    ...markerMismatches(root, docs, count),
  ];
  return { files: docs.length, count, errors, warnings: structureWarnings(root) };
}

function main() {
  const result = runChecks({ root: ROOT });
  if (JSON_OUT) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    if (!QUIET) {
      console.log(`docs: ${result.files} markdown files, ${result.count} bundled extensions`);
    }
    for (const warning of result.warnings) console.warn(`warn  ${warning.file}: ${warning.message}`);
    for (const error of result.errors) console.error(`error ${error.file}: ${error.message}`);
    if (!QUIET) {
      console.log(result.errors.length ? `${result.errors.length} error(s)` : "documentation checks passed");
    }
  }
  process.exit(result.errors.length ? 1 : 0);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
