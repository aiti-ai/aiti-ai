/**
 * blacklist unit tests (node --test): persistence, dedupe, coverage semantics
 * (the dir itself and its ancestors, not subdirectories).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import * as path from "node:path";
import {
  addBlacklistEntry,
  blacklistCovers,
  blacklistFileFor,
  readBlacklist,
  writeBlacklist,
} from "../src/blacklist.ts";

const DATA = mkdtempSync(path.join(tmpdir(), "aiti-blacklist-"));
test.after(() => rmSync(DATA, { recursive: true, force: true }));

test("blacklist: empty/corrupt file degrades to empty; written entries read back", () => {
  assert.deepEqual(readBlacklist(DATA), []);
  const entries = addBlacklistEntry(DATA, path.join(DATA, "big"), { reason: "git-timeout", ms: 5100, cmd: "ls-files" });
  assert.equal(entries.length, 1);
  const back = readBlacklist(DATA);
  assert.equal(back.length, 1);
  assert.equal(back[0].path, path.join(DATA, "big"));
  assert.equal(back[0].reason, "git-timeout");
  assert.equal(back[0].ms, 5100);
  writeBlacklist(DATA, []);
  assert.deepEqual(readBlacklist(DATA), []);
});

test("blacklist: same path is deduped (newest entry kept)", () => {
  writeBlacklist(DATA, []);
  addBlacklistEntry(DATA, path.join(DATA, "r"), { reason: "git-timeout", ms: 5001 });
  addBlacklistEntry(DATA, path.join(DATA, "r"), { reason: "git-timeout", ms: 9000 });
  const list = readBlacklist(DATA);
  assert.equal(list.length, 1);
  assert.equal(list[0].ms, 9000);
});

test("blacklist: covers the dir and every ancestor; subdirs/siblings are not covered", () => {
  writeBlacklist(DATA, []);
  const big = path.join(DATA, "a", "b", "big");
  const list = addBlacklistEntry(DATA, big, { reason: "git-timeout", ms: 6000 });
  assert.equal(blacklistCovers(big, list), true);
  assert.equal(blacklistCovers(path.join(DATA, "a", "b"), list), true); // parent
  assert.equal(blacklistCovers(path.join(DATA, "a"), list), true);
  assert.equal(blacklistCovers(path.parse(big).root, list), true);
  assert.equal(blacklistCovers(path.join(big, "sub"), list), false); // subdir allowed
  assert.equal(blacklistCovers(path.join(DATA, "a", "other"), list), false); // sibling allowed
  assert.ok(blacklistFileFor(DATA).endsWith(path.join("aiti-git-trace", "state", "blacklist.json")));
});
