#!/usr/bin/env node
// draft-release-notes.mjs — draft a release notes skeleton for the next release
//
// Usage:
//   node scripts/draft-release-notes.mjs                          # package.json version → releases/v<version>.md
//   node scripts/draft-release-notes.mjs --tag v0.16.0-aiti.1     # explicit tag (file name only)
//   node scripts/draft-release-notes.mjs --out path/to.md         # custom output path
//   node scripts/draft-release-notes.mjs --dry-run                # print to stdout, write nothing
//   node scripts/draft-release-notes.mjs --force                  # overwrite an existing draft
//
// Commit range: previous tag (git describe --tags --abbrev=0 HEAD) .. HEAD.
// Grouping by conventional prefix:
//   feat → Features · fix → Bug Fixes · perf → Performance
//   everything else (sync/chore/docs/test/refactor/build/ci/no prefix) → Internal
// The "(sync <hash>)" trailer is stripped — internal bookkeeping, and
// those hashes have no target on GitHub.
//
// The draft carries only the human-written part (Highlights + grouped changes).
// Install/assets/compare sections are appended by release.yml at publish time.

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { join, dirname } from "node:path";
import { pathToFileURL } from "node:url";

const REPO = process.cwd();

function git(args) {
  return execFileSync("git", args, { cwd: REPO, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 }).trim();
}

// ---- pure helpers (fixture-testable) ----

export function stripMirrorTrailer(subject) {
  return String(subject || "").replace(/\s*\(mirror [^)]*\)\s*$/i, "").trim();
}

const GROUPS = [
  { type: "feat", title: "Features" },
  { type: "fix", title: "Bug Fixes" },
  { type: "perf", title: "Performance" },
];

const UPSTREAM_TITLE = "Upstream";

// Upstream PR squash commits land here via fork merges; our own commits never
// carry a trailing "(#N)" (we push directly, no PRs). Grouping them separately
// keeps fork-side changes readable, in rewritten/merge-heavy cycles especially.
export function isUpstreamCommit(subject) {
  return /\(#\d+\)\s*$/.test(stripMirrorTrailer(String(subject || "")));
}

// Public-safety filter: release notes are a public surface, so commit wording about
// security incidents never reaches them — leaked internal hosts, redaction events,
// history rewrites, withdrawn/unpublished builds, vulnerability details. Legit product
// features that merely perform redaction (secret-mask) do not match these patterns.
const SENSITIVE_SUBJECT = new RegExp([
  String.raw`fix\(security\)`,
  String.raw`security\s+(?:fix|redact|incident|advisory|release|audit)`,
  String.raw`redact(?:ion)?\s+(?:scan|gate)`,
  String.raw`pre-?redact`,
  String.raw`history\s+rewrit`,
  String.raw`sanitiz(?:ed|e)\s+tree`,
  String.raw`\bwithdrawn?\b`,
  String.raw`\bunpublish`,
  String.raw`internal\s+(?:LAN\s+)?hosts?`,
  String.raw`internal\s+values?`,
  String.raw`RFC\s?1918`,
  String.raw`private\s+(?:IP|LAN)`,
  String.raw`\b(?:10\.\d{1,3}|192\.168|172\.(?:1[6-9]|2\d|3[01]))\.\d{1,3}\.\d{1,3}\b`,
  String.raw`CVE-\d{4}-\d+`,
  String.raw`\bvulnerab`,
  String.raw`\bexploit(?:ed|s)?\b`,
  String.raw`auth(?:entication)?\s+bypass`,
  String.raw`\bbypass(?:es|ed)?\b`,
  String.raw`credential\s+leak`,
].join("|"), "i");

export function isSensitiveSubject(subject) {
  return SENSITIVE_SUBJECT.test(stripMirrorTrailer(String(subject || "")));
}

export function parseCommitType(subject) {
  const m = /^(feat|fix|perf|sync|chore|docs|test|refactor|build|ci)(?:\([^)]*\))?:\s+/.exec(String(subject || ""));
  return m ? m[1] : null;
}

export function groupCommits(commits) {
  const out = { groups: [], internal: [], omitted: 0 };
  const byTitle = new Map();
  for (const g of GROUPS) {
    const list = [];
    byTitle.set(g.title, list);
    out.groups.push({ title: g.title, commits: list });
  }
  const upstream = [];
  byTitle.set(UPSTREAM_TITLE, upstream);
  out.groups.push({ title: UPSTREAM_TITLE, commits: upstream });
  for (const c of commits) {
    if (isSensitiveSubject(c.subject)) { out.omitted++; continue; }
    if (isUpstreamCommit(c.subject)) {
      upstream.push(`- ${stripMirrorTrailer(c.subject)} (${c.hash})`);
      continue;
    }
    const type = parseCommitType(c.subject);
    const line = `- ${stripMirrorTrailer(c.subject)} (${c.hash})`;
    if (!type) { out.internal.push(line); continue; }
    const g = GROUPS.find((x) => x.type === type);
    if (g) byTitle.get(g.title).push(line);
    else out.internal.push(line);
  }
  return out;
}

// Rewritten-history guard: filter-repo events strand old tags on history the
// current branch no longer descends from, so `prev..HEAD` spans a distant
// merge-base and lists thousands of commits. The draft then switches to
// patch-id dedup (git cherry semantics), caps the listing and flags itself so
// assemble-release-notes can annotate the compare line.
const DRAFT_MAX_COMMITS = 200;
const DRAFT_DEDUP_SOFT_CAP = 300;

export function renderDraft({ tag, range, commits, rewritten = false, truncated = 0, prev = "" }) {
  const { groups, internal } = groupCommits(commits);
  const lines = [];
  if (rewritten) {
    lines.push(`<!-- draft-meta: dedup-range prev=${prev || "unknown"} -->`);
  }
  lines.push(`## Highlights`);
  lines.push("");
  lines.push(`<!-- 先写中文摘要，再写英文摘要；写完后把草案给用户确认，确认后才加确认标记并打 tag（见 docs/release.md）。 -->`);
  lines.push("");
  lines.push(`### 中文`);
  lines.push("");
  lines.push(`- TODO: 1-5 条用户可感知的功能 / 修复摘要`);
  lines.push("");
  lines.push(`### English`);
  lines.push("");
  lines.push(`- TODO: 1-5 user-facing highlights`);
  lines.push("");
  lines.push(`## Changes`);
  for (const g of groups) {
    if (!g.commits.length) continue;
    lines.push("");
    lines.push(`### ${g.title}`);
    lines.push("");
    lines.push(...g.commits);
  }
  if (truncated > 0) {
    lines.push("");
    lines.push(`- …and ${truncated} more hidden by the draft cutoff — curate this section manually`);
  }
  if (internal.length) {
    lines.push("");
    lines.push(`## Internal`);
    lines.push("");
    lines.push(...internal);
  }
  return lines.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n";
}

// ---- main ----

async function main() {
  const args = process.argv.slice(2);
  const dryRun = args.includes("--dry-run");
  const force = args.includes("--force");
  const tagArg = (args.find((a) => a.startsWith("--tag=")) || (args.includes("--tag") ? args[args.indexOf("--tag") + 1] : "")) || "";
  const outArg = (args.find((a) => a.startsWith("--out=")) || (args.includes("--out") ? args[args.indexOf("--out") + 1] : "")) || "";
  const prevArg = (args.find((a) => a.startsWith("--prev=")) || (args.includes("--prev") ? args[args.indexOf("--prev") + 1] : "")) || "";

  const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
  const tag = tagArg || `v${pkg.version}`;
  const outPath = outArg || join(REPO, "releases", `${tag}.md`);

  // previous tag relative to HEAD (not to --tag) — the draft always covers
  // what is on HEAD but not yet released
  let prev;
  try {
    prev = prevArg || git(["describe", "--tags", "--abbrev=0", "HEAD"]);
  } catch {
    console.error("[draft-notes] ✗ no reachable tag on HEAD — history was likely rewritten without following tags");
    console.error("[draft-notes]   fix: anchor-tag the previous release first (filter-repo commit-map), or pass --prev <tag>");
    process.exit(1);
  }

  const parseLog = (raw) => raw.split("\n").filter(Boolean).map((l) => {
    const [hash, ...rest] = l.split("\x00");
    return { hash, subject: rest.join("\x00") };
  });

  let commits;
  let rewritten = false;
  let truncated = 0;
  try {
    git(["merge-base", "--is-ancestor", prev, "HEAD"]);
    commits = parseLog(git(["log", "--format=%h%x00%s", `${prev}..HEAD`]));
  } catch {
    // prev is not an ancestor of HEAD — rewritten history. Dedup by patch-id so
    // rewritten copies of the same changes are listed once, then cap the listing.
    rewritten = true;
    commits = parseLog(git(["log", "--format=%h%x00%s", "--cherry-pick", "--right-only", `${prev}...HEAD`]));
    if (commits.length > DRAFT_DEDUP_SOFT_CAP) {
      truncated = commits.length - DRAFT_MAX_COMMITS;
      commits = commits.slice(0, DRAFT_MAX_COMMITS);
    }
    console.error(`[draft-notes] ⚠ ${prev} is not an ancestor of HEAD (history rewritten) — patch-id dedup on, listing capped at ${DRAFT_MAX_COMMITS}`);
  }

  if (!commits.length) {
    console.error(`[draft-notes] ✗ no commits between ${prev} and HEAD — nothing to draft`);
    process.exit(1);
  }

  const body = renderDraft({ tag, range: `${prev}..HEAD`, commits, rewritten, truncated, prev });

  const omitted = commits.filter((c) => isSensitiveSubject(c.subject)).length;
  if (omitted) {
    console.error(`[draft-notes] ⚠ omitted ${omitted} commit(s) with security/incident wording — keep such text out of public release notes`);
  }
  console.log(`[draft-notes] ${prev}..HEAD → ${commits.length} commit(s)${truncated ? ` (+${truncated} truncated)` : ""}${rewritten ? " [dedup-range]" : ""}`);
  const counts = {};
  for (const c of commits) {
    const t = parseCommitType(c.subject) || "(none)";
    counts[t] = (counts[t] || 0) + 1;
  }
  console.log(`[draft-notes] grouping: ${Object.entries(counts).map(([k, v]) => `${k}=${v}`).join(" ")}`);

  if (dryRun) {
    console.log("[draft-notes] --dry-run: draft below (not written)\n");
    console.log(body);
    return;
  }

  if (existsSync(outPath) && !force) {
    console.error(`[draft-notes] ✗ ${outPath} already exists — pass --force to overwrite (human edits are not clobbered silently)`);
    process.exit(1);
  }

  const { mkdirSync } = await import("node:fs");
  mkdirSync(dirname(outPath), { recursive: true });
  writeFileSync(outPath, body);
  console.log(`[draft-notes] ✓ written ${outPath}`);
  console.log(`[draft-notes] next: rewrite the bilingual Highlights, show the draft to the user, and only after confirmation add the marker and run scripts/release-tag.mjs`);
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  main().catch((e) => {
    console.error(`[draft-notes] ✗ ${e.message}`);
    process.exit(1);
  });
}
