// draft-release-notes.test.mjs — public-safety filter for release-note wording
import assert from "node:assert/strict";
import test from "node:test";

const { groupCommits, isSensitiveSubject } = await import(
  // .href, not fileURLToPath: an absolute Windows path as an import specifier parses
  // the drive letter as a URL scheme (ERR_UNSUPPORTED_ESM_URL_SCHEME).
  new URL("./draft-release-notes.mjs", import.meta.url).href
);

test("isSensitiveSubject: incident wording is filtered out", () => {
  const hits = [
    "fix(security): rotate preview-mode secrets at startup",
    "ci: emergency unpublish workflow for the main package",
    "chore(release): sanitized tree after the history rewrite",
    "chore: bump versions past the withdrawn releases",
    "ci(publish): redact scan gate for the main package",
    "fix: keep internal hosts out of the example copy",
    "fix: close a DNS rebinding bypass",
    "fix: patch CVE-2026-1234",
  ];
  for (const subject of hits) assert.equal(isSensitiveSubject(subject), true, subject);
});

test("isSensitiveSubject: product features that redact secrets stay publishable", () => {
  const pass = [
    "feat(secret-mask): redact encoded forms of a mounted secret",
    "feat(secret-vault): pre-send credential gate in the composer",
    "fix(files): scrub the host environment from git children",
    "feat(release-notes): merge-range dedup + Upstream commit grouping",
  ];
  for (const subject of pass) assert.equal(isSensitiveSubject(subject), false, subject);
});

test("groupCommits: sensitive commits are omitted and counted", () => {
  const out = groupCommits([
    { hash: "aaaa1111", subject: "feat(ui): add a toolbar toggle" },
    { hash: "bbbb2222", subject: "fix(security): close a preview bypass" },
    { hash: "cccc3333", subject: "docs: note the withdrawn build" },
  ]);
  const lines = out.groups.flatMap((g) => g.commits).concat(out.internal);
  assert.equal(out.omitted, 2);
  assert.equal(lines.length, 1);
  assert.match(lines[0], /toolbar toggle/);
});
