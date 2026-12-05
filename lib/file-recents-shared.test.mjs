import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const m = await createJiti(import.meta.url).import("./file-recents-shared.ts");
const {
  FILE_RECENTS_CAP,
  applyRecent,
  forgetRecent,
  isValidRecentInput,
  normalizeRecentPath,
  parseRecentDocument,
  recentKey,
  serializeRecents,
  trimRecentsToBytes,
} = m;

test("normalizeRecentPath collapses separators without eating a root", () => {
  assert.equal(normalizeRecentPath(" C:\\proj\\a.md "), "C:/proj/a.md");
  assert.equal(normalizeRecentPath("/tmp/a//b/"), "/tmp/a/b");
  assert.equal(normalizeRecentPath("/"), "/");
  assert.equal(recentKey("file", "/tmp/a.md"), recentKey("file", "\\tmp\\a.md"));
  assert.notEqual(recentKey("file", "/tmp/a"), recentKey("folder", "/tmp/a"));
});

test("applyRecent refreshes an existing entry in place and moves it to the head", () => {
  const start = [
    { path: "/tmp/a.md", kind: "file", at: 10 },
    { path: "/tmp/b.md", kind: "file", at: 20 },
  ];
  const next = applyRecent(start, { path: "\\tmp\\a.md", kind: "file" }, 30);
  assert.equal(next.length, 2);
  assert.equal(next[0].path, "/tmp/a.md");
  assert.equal(next[0].at, 30);
  assert.equal(next[1].path, "/tmp/b.md");
});

test("applyRecent respects the cap and keeps the newest entries", () => {
  let entries = [];
  for (let i = 0; i < FILE_RECENTS_CAP + 10; i += 1) {
    entries = applyRecent(entries, { path: `/tmp/${i}.md`, kind: "file" }, i);
  }
  assert.equal(entries.length, FILE_RECENTS_CAP);
  assert.equal(entries[0].path, `/tmp/${FILE_RECENTS_CAP + 9}.md`);
  assert.equal(entries.at(-1).path, "/tmp/10.md");
});

test("case folding applies to Windows paths but not POSIX paths", () => {
  assert.equal(recentKey("file", "/tmp/A.md"), recentKey("file", "/tmp/A.md"));
  assert.notEqual(recentKey("file", "/tmp/A.md"), recentKey("file", "/tmp/a.md"), "POSIX paths are case sensitive");
  assert.equal(recentKey("file", "C:\\Proj\\A.md"), recentKey("file", "c:/proj/a.md"));
  const both = [
    { path: "/tmp/A.md", kind: "file", at: 2 },
    { path: "/tmp/a.md", kind: "file", at: 1 },
  ];
  assert.equal(forgetRecent(both, "/tmp/A.md").length, 1);
  assert.equal(forgetRecent(both, "/tmp/a.md")[0].path, "/tmp/A.md");
});

test("forgetRecent removes one kind or both", () => {
  const entries = [
    { path: "/tmp/a", kind: "file", at: 3 },
    { path: "/tmp/a", kind: "folder", at: 2 },
    { path: "/tmp/b", kind: "file", at: 1 },
  ];
  assert.equal(forgetRecent(entries, "/tmp/a", "file").length, 2);
  assert.equal(forgetRecent(entries, "/tmp/a").length, 1);
  assert.equal(forgetRecent(entries, "/tmp/a")[0].path, "/tmp/b");
});

test("parseRecentDocument is tolerant of corrupt and duplicate entries", () => {
  assert.deepEqual(parseRecentDocument(undefined).entries, []);
  assert.deepEqual(parseRecentDocument("{").entries, []);
  const doc = JSON.stringify({
    entries: [
      { path: "/tmp/a", kind: "file", at: 5 },
      { path: "\\tmp\\a", kind: "file", at: 9 },
      { path: "/tmp/b", kind: "other", at: 8 },
      { path: "/tmp/c", kind: "folder", at: "bad" },
    ],
  });
  const parsed = parseRecentDocument(doc);
  assert.equal(parsed.entries.length, 1);
  assert.equal(parsed.entries[0].at, 9);
  assert.equal(parsed.version, 1);
});

test("isValidRecentInput bounds the path and the kind", () => {
  assert.equal(isValidRecentInput({ path: "/tmp/a", kind: "file" }), true);
  assert.equal(isValidRecentInput({ path: "relative", kind: "file" }), true);
  assert.equal(isValidRecentInput({ path: "x".repeat(4097), kind: "file" }), false);
  assert.equal(isValidRecentInput({ path: "/tmp/a", kind: "link" }), false);
});

test("trimRecentsToBytes drops the oldest entries until the document fits", () => {
  const entries = Array.from({ length: FILE_RECENTS_CAP }, (_, i) => ({
    path: `/tmp/${"x".repeat(7000)}/${i}`,
    kind: "file",
    at: i,
  }));
  const trimmed = trimRecentsToBytes(entries);
  assert.ok(trimmed.length < entries.length);
  assert.ok(Buffer.byteLength(serializeRecents(trimmed), "utf8") <= 256 * 1024);
  assert.equal(trimmed[0].at, FILE_RECENTS_CAP - 1);
});
