/**
 * commit-repo-list.test.mjs — pure list building for the commit dialog's repository switcher
 * (tests commit-repo-list.ts directly).
 * Run: node --experimental-strip-types --test extensions/aiti-folder/client/src/commit-repo-list.test.mjs
 *
 * Covers: section priority order (sub → sibling → cwd), current repo never listed,
 * cross-section de-duplication (first hit wins), empty-section dropping, Windows separator /
 * letter-case folding, cwdLabel scoping, siblingScanDirs (parent + session cwd, root and
 * duplicate skipping) and the filter helper.
 */
import { test } from "node:test";
import assert from "node:assert/strict";

const { buildCommitRepoList, filterRepoList, repoKey, siblingScanDirs } = await import("./commit-repo-list.ts");

test("sections come in priority order sub → sibling → cwd; the current repo is never listed", () => {
  const s = buildCommitRepoList({
    current: "/ws/app", isWin: false,
    subRepos: ["/ws/app/backend", "/ws/app/web"],
    siblingRepos: ["/ws/libs", "/ws/tools"],
    cwds: ["/ws/other", "/home/me/proj"],
  });
  assert.deepEqual(s.map((x) => x.key), ["sub", "sibling", "cwd"]);
  assert.deepEqual(s[0].items.map((i) => i.label), ["backend", "web"]);
  assert.deepEqual(s[1].items.map((i) => i.path), ["/ws/libs", "/ws/tools"]);
  assert.deepEqual(s[2].items.map((i) => i.path), ["/ws/other", "/home/me/proj"]);
  assert.ok(!s.some((x) => x.items.some((i) => i.path === "/ws/app")));
});

test("a repo reached by several scans is listed once, in its highest-priority section", () => {
  const s = buildCommitRepoList({
    current: "/ws/app", isWin: false,
    subRepos: ["/ws/app/backend"],
    siblingRepos: ["/ws/app/backend", "/ws/libs"],
    cwds: ["/ws/libs", "/ws/app/backend", "/elsewhere"],
  });
  assert.deepEqual(s[0].items.map((i) => i.path), ["/ws/app/backend"]);
  assert.deepEqual(s[1].items.map((i) => i.path), ["/ws/libs"]);
  assert.deepEqual(s[2].items.map((i) => i.path), ["/elsewhere"]);
});

test("the current repo is excluded even through another separator / trailing slash", () => {
  const s = buildCommitRepoList({ current: "/ws/app/", isWin: false, subRepos: ["/ws/app"], siblingRepos: [], cwds: ["/ws/app"] });
  assert.deepEqual(s, []);
});

test("empty sections are dropped; no input → no sections", () => {
  assert.deepEqual(buildCommitRepoList({ current: "/ws/app", isWin: false }), []);
  const s = buildCommitRepoList({ current: "/ws/app", isWin: false, cwds: ["/x"] });
  assert.deepEqual(s.map((x) => x.key), ["cwd"]);
});

test("sub / sibling rows are alphabetical; working directories keep recency order", () => {
  const s = buildCommitRepoList({
    current: "/ws/app", isWin: false,
    subRepos: ["/ws/app/web", "/ws/app/backend"],
    siblingRepos: ["/ws/zeta", "/ws/Alpha"],
    cwds: ["/z-last", "/a-first"],
  });
  assert.deepEqual(s[0].items.map((i) => i.label), ["backend", "web"]);
  assert.deepEqual(s[1].items.map((i) => i.label), ["Alpha", "zeta"]);
  assert.deepEqual(s[2].items.map((i) => i.path), ["/z-last", "/a-first"]);
});

test("Windows: separators and drive-letter case fold to one key", () => {
  assert.equal(repoKey("D:\\Workspace\\App\\", true), repoKey("d:/workspace/app", true));
  assert.notEqual(repoKey("D:\\Workspace\\App", false), repoKey("d:/workspace/app", false), "posix keys stay case-sensitive");
  const s = buildCommitRepoList({
    current: "D:\\workspace\\app", isWin: true,
    subRepos: ["D:\\workspace\\app\\backend"],
    siblingRepos: ["d:/workspace/app/backend", "D:/workspace/libs"],
  });
  assert.deepEqual(s[0].items.map((i) => i.path), ["D:\\workspace\\app\\backend"]);
  assert.deepEqual(s[1].items.map((i) => i.path), ["D:/workspace/libs"]);
  assert.equal(s[0].items[0].label, "backend");
});

test("cwdLabel applies to the working-directory section only", () => {
  const s = buildCommitRepoList({
    current: "/ws/app", isWin: false,
    subRepos: ["/ws/app/backend"], cwds: ["/home/me/proj"],
    cwdLabel: (p) => p.replace(/^\/home\/me/, "~"),
  });
  assert.equal(s[0].items[0].label, "backend");
  assert.equal(s[1].items[0].label, "~/proj");
  assert.equal(s[1].items[0].path, "/home/me/proj");
});

test("siblingScanDirs: parent + session cwd, skipping the current repo, roots and duplicates", () => {
  assert.deepEqual(siblingScanDirs("/ws/app", undefined, false), ["/ws"]);
  assert.deepEqual(siblingScanDirs("/ws/app", "/ws", false), ["/ws"], "cwd equal to the parent is a duplicate");
  assert.deepEqual(siblingScanDirs("/ws/app", "/other/proj", false), ["/ws", "/other/proj"]);
  assert.deepEqual(siblingScanDirs("/ws/app", "/ws/app", false), ["/ws"], "cwd inside the current repo is not a scan dir");
  assert.deepEqual(siblingScanDirs("/home", undefined, false), [], "filesystem root is never scanned");
  assert.deepEqual(siblingScanDirs("D:\\workspace", undefined, true), [], "bare drive letter is not an absolute path");
  assert.deepEqual(siblingScanDirs("d:/ws/app", undefined, true), ["d:/ws"]);
});

test("filterRepoList: case-insensitive over label and path, empty sections dropped, empty query is a no-op", () => {
  const s = buildCommitRepoList({
    current: "/ws/app", isWin: false,
    subRepos: ["/ws/app/backend"], siblingRepos: ["/ws/Web"], cwds: ["/home/me/docs"],
  });
  assert.equal(filterRepoList(s, ""), s);
  assert.deepEqual(filterRepoList(s, "web").map((x) => [x.key, x.items.map((i) => i.label)]), [["sibling", ["Web"]]]);
  assert.deepEqual(filterRepoList(s, "APP").map((x) => x.key), ["sub"], "path match, case-insensitive");
  assert.deepEqual(filterRepoList(s, "zzz"), []);
});
