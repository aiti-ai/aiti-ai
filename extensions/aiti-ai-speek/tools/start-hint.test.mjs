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

const { hintBelongsToSession } = await import("../client/src/speaker.js");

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
