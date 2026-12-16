/**
 * aiti-codebuddy-agent — stream handle run-activity contract tests:
 * assistant tool_use → native toolCall card + tool_execution_start (args);
 * user tool_result → native toolResult card + tool_execution_end (id/name);
 * prompt() → user message_end echo so the host run-activity input line updates.
 *
 * Run: node --experimental-strip-types --test aiti-codebuddy-agent/codebuddy-handles.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodebuddyStreamHandle } from "./codebuddy-handles.ts";

const flush = () => new Promise((r) => setTimeout(r, 20));

function fakeChild() {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdin = new PassThrough();
  child.exitCode = null;
  child.signalCode = null;
  child.killed = false;
  child.kill = () => true;
  return child;
}

const runtime = {
  resolveCli: () => ({ cmd: process.execPath, baseArgs: [] }),
  effectiveCred: () => null,
  bridgeUrl: () => "",
  defaultModel: () => undefined,
  permissionMode: () => "default",
};

async function withSandbox(fn) {
  const home = mkdtempSync(join(tmpdir(), "cbc-handle-"));
  const prev = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return await fn(home);
  } finally {
    await flush();
    if (prev.HOME === undefined) delete process.env.HOME; else process.env.HOME = prev.HOME;
    if (prev.USERPROFILE === undefined) delete process.env.USERPROFILE; else process.env.USERPROFILE = prev.USERPROFILE;
    rmSync(home, { recursive: true, force: true });
  }
}

test("tool lifecycle: tool_use → start(args), tool_result → end + toolResult card (name backfilled)", () => withSandbox(async (home) => {
  const child = fakeChild();
  const h = await CodebuddyStreamHandle.adopt({ cwd: home, runtime }, child, "12345678-1234-1234-1234-123456789abc");
  const events = [];
  h.subscribe((e) => events.push(e));
  const write = (frame) => child.stdout.write(JSON.stringify(frame) + "\n");

  write({ type: "assistant", message: { model: "cbc-test", content: [
    { type: "tool_use", id: "tc_1", name: "Bash", input: { command: "pwd" } },
  ] } });
  write({ type: "user", message: { content: [
    { type: "tool_result", tool_use_id: "tc_1", content: [{ type: "text", text: "/tmp" }] },
  ] } });
  await flush();

  const start = events.find((e) => e.type === "tool_execution_start");
  assert.equal(start?.toolCallId, "tc_1");
  assert.equal(start?.toolName, "Bash");
  assert.deepEqual(start?.args, { command: "pwd" });

  const end = events.find((e) => e.type === "tool_execution_end");
  assert.equal(end?.toolCallId, "tc_1");
  assert.equal(end?.toolName, "Bash");

  const resultCard = events.find((e) => e.type === "message_end" && e.message?.role === "toolResult");
  assert.equal(resultCard?.message?.toolCallId, "tc_1");
  assert.equal(resultCard?.message?.toolName, "Bash");
  assert.equal(resultCard?.message?.content?.[0]?.text, "/tmp");
  await h.dispose();
}));

test("prompt emits user message_end echo (run-activity input source)", () => withSandbox(async (home) => {
  const child = fakeChild();
  const h = await CodebuddyStreamHandle.adopt({ cwd: home, runtime }, child, "12345678-1234-1234-1234-123456789abd");
  const events = [];
  h.subscribe((e) => events.push(e));

  await h.prompt("查一下状态");
  const echo = events.find((e) => e.type === "message_end" && e.message?.role === "user");
  assert.equal(echo?.message?.content?.[0]?.text, "查一下状态");
  assert.equal(typeof echo?.message?.timestamp, "number");

  child.stdout.write(JSON.stringify({ type: "result", subtype: "success", result: "ok", is_error: false }) + "\n");
  await flush();
  assert.ok(events.some((e) => e.type === "agent_settled"));
  await h.dispose();
}));
