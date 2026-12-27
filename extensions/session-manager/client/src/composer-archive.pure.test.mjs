/**
 * composerArchiveAction / composerArchiveFace tests (composer toolbar archive button).
 *
 * Run: node --experimental-strip-types --test client/src/composer-archive.pure.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { composerArchiveAction, composerArchiveFace, isRunningId, sameBareSessionId } = await import("./composer-archive.pure.ts");

test("pending wins: a second click always cancels", () => {
  assert.equal(composerArchiveAction({ pending: true, running: true, kind: "pi" }), "cancel");
  assert.equal(composerArchiveAction({ pending: true, running: false, kind: "pi" }), "cancel");
  assert.equal(composerArchiveAction({ pending: true, running: false, kind: "ext" }), "cancel");
});

test("external-source rows open the sidebar archive menu", () => {
  assert.equal(composerArchiveAction({ pending: false, running: false, kind: "ext" }), "menu");
  assert.equal(composerArchiveAction({ pending: false, running: true, kind: "ext" }), "menu");
});

test("pi session: running arms, idle archives", () => {
  assert.equal(composerArchiveAction({ pending: false, running: true, kind: "pi" }), "arm");
  assert.equal(composerArchiveAction({ pending: false, running: false, kind: "pi" }), "archive");
});

test("face mirrors the pending state", () => {
  assert.equal(composerArchiveFace({ pending: false }), "idle");
  assert.equal(composerArchiveFace({ pending: true }), "pending");
});

test("sameBareSessionId: pi-prefix spellings of one uuid match", () => {
  assert.equal(sameBareSessionId("pi:abc-1", "abc-1"), true);
  assert.equal(sameBareSessionId("abc-1", "pi:abc-1"), true);
  assert.equal(sameBareSessionId("pi:abc-1", "pi:abc-1"), true);
  assert.equal(sameBareSessionId("abc-1", "abc-1"), true);
});

test("sameBareSessionId: different sessions and empty values never match", () => {
  assert.equal(sameBareSessionId("abc-1", "def-2"), false);
  assert.equal(sameBareSessionId("", "abc-1"), false);
  assert.equal(sameBareSessionId(undefined, "abc-1"), false);
  assert.equal(sameBareSessionId("", ""), true);
});

test("isRunningId matches every id spelling in play", () => {
  const running = new Set(["bare-uuid", "pi:prefixed", "zcode:sid"]);
  assert.equal(isRunningId(running, "bare-uuid"), true);
  assert.equal(isRunningId(running, "pi:bare-uuid"), true, "row spelling of a bare running id");
  assert.equal(isRunningId(running, "prefixed"), true, "bare spelling of a pi:-prefixed running id");
  assert.equal(isRunningId(running, "pi:prefixed"), true);
  assert.equal(isRunningId(running, "zcode:sid"), true, "composite external id");
  assert.equal(isRunningId(running, "other"), false);
  assert.equal(isRunningId(running, ""), false);
  assert.equal(isRunningId(running, null), false);
});
