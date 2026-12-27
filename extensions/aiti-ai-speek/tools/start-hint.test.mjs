/**
 * aiti-ai-speek · start-hint ownership guard tests.
 *
 * Regression: on a session switch the transcript DOM can still be showing the previous session
 * while the new session's list is already loaded. A visible-start hint taken from those stale rows
 * points at a foreign entry id; playAtSourceId cannot find it in the new list and falls back to the
 * list tail — follow-read starts at the wrong message / wrong paragraph.
 *
 * Run: node --test tools/start-hint.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

// Minimal browser stubs: speaker.js registers window/document listeners at module top level.
globalThis.window = globalThis.window || {
  addEventListener() {}, removeEventListener() {}, dispatchEvent() {},
};
globalThis.document = globalThis.document || { addEventListener() {}, removeEventListener() {} };
globalThis.CustomEvent = globalThis.CustomEvent || class { constructor(type, opts) { this.type = type; this.detail = opts && opts.detail; } };

const { hintBelongsToSession, bestTextMatch } = await import("../client/src/speaker.js");

const list = [{ id: "entry-a" }, { id: "entry-b" }];

test("hint from the current session's list is accepted", () => {
  assert.equal(hintBelongsToSession({ sourceId: "entry-b", startTexts: ["x"] }, list), true);
});

test("hint from the previous session's DOM is rejected", () => {
  assert.equal(hintBelongsToSession({ sourceId: "foreign-entry", startTexts: ["x"] }, list), false);
});

test("missing / empty inputs are rejected (no throw)", () => {
  assert.equal(hintBelongsToSession(null, list), false);
  assert.equal(hintBelongsToSession({ sourceId: null }, list), false);
  assert.equal(hintBelongsToSession({ sourceId: "entry-a" }, null), false);
  assert.equal(hintBelongsToSession({ sourceId: "entry-a" }, []), false);
  assert.equal(hintBelongsToSession({ sourceId: "entry-a" }, [null, { id: "entry-a" }]), true);
});

// ── bestTextMatch: map the visible hint text onto the read list when the id spaces differ ──

const entries = [
  { id: "entry-a", text: "先给结论：这次改动一共修了三处缓存问题。" },
  { id: "entry-b", text: "第二条消息讲的是滚动跟随，用户向上滚动后 8 秒内不抢屏。" },
  { id: "entry-c", text: "第三条消息是收尾，没有更多内容了。" },
];

test("bestTextMatch: exact containment picks the owning message", () => {
  assert.deepEqual(bestTextMatch(["滚动跟随，用户向上滚动"], entries), { id: "entry-b", score: 1 });
});

test("bestTextMatch: whitespace/markdown noise does not break the match", () => {
  assert.equal(bestTextMatch(["**先给结论：** 这次改动"], entries).id, "entry-a");
});

test("bestTextMatch: a partial fragment falls back to prefix scoring", () => {
  assert.equal(bestTextMatch(["第二条消息讲的是滚动跟"], entries).id, "entry-b");
});

test("bestTextMatch: unrelated text returns null (never starts at a random message)", () => {
  assert.equal(bestTextMatch(["完全无关的一段话，和三条消息都没有交集"], entries), null);
  assert.equal(bestTextMatch([], entries), null);
  assert.equal(bestTextMatch(["任意"], []), null);
});
