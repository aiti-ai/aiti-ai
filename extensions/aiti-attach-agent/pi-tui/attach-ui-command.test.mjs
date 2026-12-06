/**
 * Regression tests for the attach socket's web-card frame answers:
 *   custom_ui_result / custom_ui_message / extension_ui_input / ui_rpc_request
 *
 * Extracts the exported `answerUiCommand` helper straight from the TUI bridge source
 * (stripTypeScriptTypes), so the test pins the shipped implementation rather than a
 * copy of it.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const src = readFileSync(new URL("./pi-web-bridge.ts", import.meta.url), "utf8");
const start = src.indexOf("export async function answerUiCommand(");
const end = src.indexOf("\n\n  const handleCommand = async (socket", start);
assert.ok(start >= 0 && end > start, "answerUiCommand must be exported from pi-web-bridge.ts");
const body = stripTypeScriptTypes(src.slice(start, end).replace("export ", ""), { mode: "strip" });
const answerUiCommand = new Function(`${body}; return answerUiCommand;`)();

globalThis.getArgumentCompletions = async () => null;

test("custom_ui_result → RES_CHANNEL result, ok", async () => {
  const emitted = [];
  const r = await answerUiCommand(
    { type: "custom_ui_result", requestId: "rr1", value: { ok: true } },
    (p) => emitted.push(p),
  );
  assert.equal(r.ok, true);
  assert.deepEqual(emitted, [{ id: "rr1", kind: "result", value: { ok: true } }]);
});

test("custom_ui_message → RES_CHANNEL message", async () => {
  const emitted = [];
  await answerUiCommand({ type: "custom_ui_message", id: "rr2", message: "hi" }, (p) => emitted.push(p));
  assert.deepEqual(emitted, [{ id: "rr2", kind: "message", message: "hi" }]);
});

test("extension_ui_input → RES_CHANNEL input with string data", async () => {
  const emitted = [];
  await answerUiCommand({ type: "extension_ui_input", id: "rr3", data: 42 }, (p) => emitted.push(p));
  assert.deepEqual(emitted, [{ id: "rr3", kind: "input", data: "42" }]);
});

test("ui_rpc_request get_argument_completions → reply data", async () => {
  const calls = [];
  globalThis.getArgumentCompletions = async (name, prefix) => {
    calls.push([name, prefix]);
    return ["vault", "vault list"];
  };
  const r = await answerUiCommand(
    { type: "ui_rpc_request", method: "get_argument_completions", name: "vault", prefix: "li" },
    () => {},
  );
  assert.equal(r.ok, true);
  assert.deepEqual(r.data, ["vault", "vault list"]);
  assert.deepEqual(calls, [["vault", "li"]]);
});

test("ui_rpc_request get_argument_completions null completer → reply null", async () => {
  globalThis.getArgumentCompletions = async () => null;
  const r = await answerUiCommand(
    { type: "ui_rpc_request", method: "get_argument_completions", name: "x", prefix: "" },
    () => {},
  );
  assert.equal(r.ok, true);
  assert.equal(r.data, null);
});

test("unsupported ui_rpc_request method → error", async () => {
  const r = await answerUiCommand({ type: "ui_rpc_request", method: "nope" }, () => {});
  assert.equal(r.ok, false);
  assert.match(String(r.error), /unsupported ui_rpc_request: nope/);
});

test("unknown socket command → error", async () => {
  const r = await answerUiCommand({ type: "bogus" }, () => {});
  assert.equal(r.ok, false);
  assert.match(String(r.error), /unsupported command: bogus/);
});
