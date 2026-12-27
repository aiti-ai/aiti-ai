/**
 * persistUnwrittenSession: an empty session pi has not written yet is written
 * (header + setup entries, once) and reloaded into the manager, so pi appends to
 * the same file afterwards instead of creating it again with "wx" at the first
 * message. pi-web finds the session by that file, so /web on an empty session
 * opens only once it is on disk.
 *
 * The bridge source is TypeScript and its relative imports cannot be resolved by
 * plain node ESM, so the helper is extracted from the source, type-stripped and
 * evaluated with node's fs functions injected — same pattern as
 * pi-web-defaults.test.mjs.
 *
 * Run: node --test extensions/aiti-attach-agent/pi-tui/pi-web-persist.test.mjs
 */
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const src = readFileSync(new URL("./pi-web-bridge.ts", import.meta.url), "utf8");
const start = src.indexOf("export function persistUnwrittenSession(");
assert.ok(start >= 0, "persistUnwrittenSession helper must exist in the TUI bridge source");
const end = src.indexOf("\n/**\n * Plumb the URL-prefix config", start);
assert.ok(end > start, "persistUnwrittenSession helper block must end before applyBridgeDomainEnv");
const js = stripTypeScriptTypes(src.slice(start, end), { mode: "strip" }).replace(/export function/g, "function");
const { persistUnwrittenSession } = new Function(
  "existsSync",
  "mkdirSync",
  "dirname",
  "writeFileSync",
  `${js}; return { persistUnwrittenSession };`,
)(existsSync, mkdirSync, dirname, writeFileSync);

function fakeManager(file, { header = { type: "session", version: 3, id: "abc", cwd: "/w" }, entries = [], canReload = true } = {}) {
  const reloaded = [];
  return {
    reloaded,
    getSessionFile: () => file,
    getHeader: () => header,
    getEntries: () => entries,
    ...(canReload ? { setSessionFile: (f) => reloaded.push(f) } : {}),
  };
}

test("writes header + entries once (creating the folder) and reloads the manager", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-persist-"));
  const file = join(dir, "not-yet", "2026-01-01T00-00-00-000Z_abc.jsonl");
  const header = { type: "session", version: 3, id: "abc", cwd: "/w" };
  const entries = [{ type: "model_change", id: "e1" }, { type: "thinking_level_change", id: "e2" }];
  const manager = fakeManager(file, { header, entries });

  assert.equal(persistUnwrittenSession(manager), file);
  const lines = readFileSync(file, "utf8").trim().split("\n").map((line) => JSON.parse(line));
  assert.deepEqual(lines, [header, ...entries]);
  assert.deepEqual(manager.reloaded, [file], "manager must reload so pi appends instead of re-creating with wx");

  // A second call is a no-op: the file exists now.
  assert.equal(persistUnwrittenSession(manager), file);
  assert.deepEqual(manager.reloaded, [file]);
});

test("an existing file is left alone", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-persist-"));
  const file = join(dir, "s.jsonl");
  writeFileSync(file, '{"type":"session"}\n');
  const manager = fakeManager(file);
  assert.equal(persistUnwrittenSession(manager), file);
  assert.deepEqual(manager.reloaded, []);
  assert.equal(readFileSync(file, "utf8"), '{"type":"session"}\n');
});

test("no header or no reload support writes nothing", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-persist-"));
  const noHeader = fakeManager(join(dir, "a.jsonl"), { header: null });
  assert.equal(persistUnwrittenSession(noHeader), undefined);
  assert.equal(existsSync(join(dir, "a.jsonl")), false);

  const noReload = fakeManager(join(dir, "b.jsonl"), { canReload: false });
  assert.equal(persistUnwrittenSession(noReload), undefined);
  assert.equal(existsSync(join(dir, "b.jsonl")), false);
});
