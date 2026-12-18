/**
 * pi-web-prefs — /web remembered choices: roundtrip, corrupt file, field
 * whitelist, recent-base folding, defaults and reset.
 *
 * Run: node --test extensions/aiti-attach-agent/pi-tui/pi-web-prefs.test.mjs
 */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const {
  emptyPrefs, prefsPath, readPrefs, writePrefs, sanitizePrefs,
  mergedRunPrefs, rememberRun, saveDefaults, resetPrefs,
} = await import("./pi-web-prefs.ts");

function tempDir(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-prefs-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("missing file reads as empty preferences", (t) => {
  const dir = tempDir(t);
  assert.deepEqual(readPrefs(dir), emptyPrefs());
});

test("write then read roundtrips the sanitized document", (t) => {
  const dir = tempDir(t);
  const prefs = {
    version: 1,
    defaults: { mode: "attach", open: false },
    last: { mode: "takeover", address: "http://127.0.0.1:3000", port: "30142", domain: "pi.example.com", scheme: "https", url: "http://127.0.0.1:3000/?session=x" },
    recentBases: ["http://127.0.0.1:3000"],
  };
  assert.equal(writePrefs(dir, prefs), true);
  assert.deepEqual(readPrefs(dir), prefs);
});

test("a corrupt JSON file reads as empty preferences", (t) => {
  const dir = tempDir(t);
  writeFileSync(prefsPath(dir), "{not json");
  assert.deepEqual(readPrefs(dir), emptyPrefs());
});

test("sanitize drops unknown fields and mistyped values", () => {
  const out = sanitizePrefs({
    version: 9,
    defaults: { mode: "bogus", target: "reuse", open: "yes", extra: 42, evil: "x", scheme: "ftp" },
    last: { address: "  http://a  ", url: 5, port: " 3000 ", domain: "pi.example.com", scheme: "https" },
    recentBases: ["http://a", 7, "", "http://a", "http://b"],
  });
  assert.equal(out.version, 1);
  assert.deepEqual(out.defaults, { target: "reuse" });
  assert.deepEqual(out.last, { address: "http://a", port: "3000", domain: "pi.example.com", scheme: "https" });
  assert.deepEqual(out.recentBases, ["http://a", "http://b"]);
});

test("recentBases is capped and de-duplicated", () => {
  const bases = Array.from({ length: 9 }, (_, i) => `http://h${i}`);
  const out = sanitizePrefs({ recentBases: bases });
  assert.equal(out.recentBases.length, 5);
  assert.deepEqual(out.recentBases, bases.slice(0, 5));
});

test("rememberRun stores the last run and folds its address into recent bases", (t) => {
  const dir = tempDir(t);
  rememberRun(dir, { mode: "attach", address: "http://one", url: "http://one/?session=1" });
  const next = rememberRun(dir, { mode: "takeover", address: "http://two" });
  assert.equal(next.last.mode, "takeover");
  assert.deepEqual(next.recentBases, ["http://two", "http://one"]);
  assert.deepEqual(readPrefs(dir).recentBases, ["http://two", "http://one"]);
});

test("saveDefaults persists and resetPrefs clears everything", (t) => {
  const dir = tempDir(t);
  rememberRun(dir, { address: "http://one" });
  saveDefaults(dir, { mode: "attach", target: "spawn", open: true });
  assert.equal(readPrefs(dir).defaults.target, "spawn");
  assert.deepEqual(resetPrefs(dir), emptyPrefs());
  assert.deepEqual(readPrefs(dir), emptyPrefs());
});

test("mergedRunPrefs: the last run wins over saved defaults", () => {
  const merged = mergedRunPrefs({
    version: 1,
    defaults: { mode: "attach", address: "http://default", open: true },
    last: { mode: "takeover" },
    recentBases: [],
  });
  assert.deepEqual(merged, { mode: "takeover", address: "http://default", open: true });
});
