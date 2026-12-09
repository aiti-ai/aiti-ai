/**
 * keepInAllSessions tests — 外部会话从 sidebar 移除后必须仍在 All Sessions / 搜索里可见。 // cjk-ok
 *
 * Run: node --experimental-strip-types --test client/src/sessions-panel.pure.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const { keepInAllSessions } = await import("./sessions-panel.pure.ts");

const visible = (sess, opts = { archivedOnly: false }) => keepInAllSessions(sess, opts);

test("live rows are always listed", () => {
  assert.equal(visible({ archived: false, agent: "pi" }), true);
  assert.equal(visible({ archived: false, agent: "qodercn" }), true);
});

test("archived pi sessions stay hidden by default (📦 chip opts in)", () => {
  assert.equal(visible({ archived: true, agent: "pi" }), false);
  assert.equal(visible({ archived: true, agent: null }), false, "legacy rows without agent count as pi");
  assert.equal(visible({ archived: true, agent: "pi" }, { archivedOnly: true }), true);
});

test("favourited archived sessions stay in the default view", () => {
  assert.equal(visible({ archived: true, agent: "pi" }, { archivedOnly: false, favourite: true }), true);
});

test("external sessions removed from the sidebar stay listed (view-layer removal)", () => {
  assert.equal(visible({ archived: true, agent: "qodercn" }), true);
  assert.equal(visible({ archived: true, agent: "iflow" }), true, "ACP wrapper rows archived via the pipeline");
  assert.equal(visible({ archived: true, agent: "qodercn" }, { archivedOnly: true }), true);
});

test("archived-only view keeps listing both families", () => {
  assert.equal(visible({ archived: false, agent: "qodercn" }, { archivedOnly: true }), false);
  assert.equal(visible({ archived: true, agent: "qodercn" }, { archivedOnly: true }), true);
});
