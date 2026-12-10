/**
 * composerArchiveAction / composerArchiveFace tests (composer toolbar archive button).
 *
 * Run: node --experimental-strip-types --test client/src/composer-archive.pure.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { composerArchiveAction, composerArchiveFace } = await import("./composer-archive.pure.ts");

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
