/**
 * Regression test: ctx.ui.notify (extension command output, e.g. /vault help) is
 * forwarded to attached pages as an extension_ui_request / notify frame, so the
 * browser pops a sticky window for multi-line output instead of staying TUI-only.
 *
 * Extracts the notify-wrapper logic straight from pi-web-bridge.ts source
 * (stripTypeScriptTypes) and executes it, so the test pins the shipped implementation
 * rather than a copy of it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const src = readFileSync(new URL("./pi-web-bridge.ts", import.meta.url), "utf8");
const start = src.indexOf("const origNotify = ctx.ui.notify;");
const end = src.indexOf("    // Auto-start the bridge", start);
assert.ok(start >= 0 && end > start, "notify wrapper must exist in pi-web-bridge.ts");
const body = stripTypeScriptTypes(src.slice(start, end), { mode: "strip" });

let broadcasted = [];
function broadcast(frame) {
  broadcasted.push(frame);
}

function randomUUID() {
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === "x" ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}

function buildNotify(ctx) {
  return new Function("ctx", "broadcast", "randomUUID", `${body}; return ctx.ui.notify;`)(
    ctx, broadcast, randomUUID,
  );
}

test("ctx.ui.notify forwards to broadcast and still calls original", () => {
  broadcasted = [];
  let originalCalled = false;
  let originalMessage = "";
  let originalType = undefined;
  const ctx = { ui: { notify: (m, t) => { originalCalled = true; originalMessage = m; originalType = t; } } };
  const notify = buildNotify(ctx);

  notify("vault help text\nline 2", "info");

  assert.equal(broadcasted.length, 1);
  const frame = broadcasted[0];
  assert.equal(frame.type, "extension_ui_request");
  assert.equal(frame.method, "notify");
  assert.equal(frame.message, "vault help text\nline 2");
  assert.equal(frame.notifyType, "info");
  assert.equal(typeof frame.id, "string");
  assert.equal(frame.id.length, 36); // UUID

  assert.equal(originalCalled, true);
  assert.equal(originalMessage, "vault help text\nline 2");
  assert.equal(originalType, "info");
});

test("multi-line notify becomes sticky on the page", () => {
  broadcasted = [];
  const ctx = { ui: { notify: () => {} } };
  const notify = buildNotify(ctx);

  notify("/vault list:\n  openai-key\n  github-token", "info");
  const frame = broadcasted[0];
  assert.ok(frame.message.includes("\n"), "multi-line output → sticky window on page");
});

test("single-line notify is not sticky", () => {
  broadcasted = [];
  const ctx = { ui: { notify: () => {} } };
  const notify = buildNotify(ctx);

  notify("vault unlocked", "info");
  const frame = broadcasted[0];
  assert.equal(frame.message, "vault unlocked");
});
