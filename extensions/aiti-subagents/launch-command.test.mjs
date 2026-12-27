import { test } from "node:test";
import assert from "node:assert/strict";
import { buildLaunchCommand, canLaunchSubagent } from "./client/src/launch-command.mjs";

test("launch command: JSON payload round-trips plain fields", () => {
  const cmd = buildLaunchCommand({ agent: "scout", task: "look around", context: "fork" });
  assert.match(cmd, /^\/subagent-launch /);
  assert.deepEqual(JSON.parse(cmd.slice("/subagent-launch ".length)), { agent: "scout", task: "look around", context: "fork" });
});

test("launch command: task text cannot break out into flags", () => {
  const task = "line1\nline2 --bg --fork \"quoted\" C:\\tmp\\x 中文";
  const cmd = buildLaunchCommand({ agent: "worker", task, context: "fresh" });
  const payload = JSON.parse(cmd.slice("/subagent-launch ".length));
  assert.equal(payload.task, task);
  assert.equal(payload.context, "fresh");
  assert.equal(cmd.includes("\n"), false); // JSON escapes the task's newlines: the command stays one line
});

test("launch command: only pi-backed sessions offer it", () => {
  assert.equal(canLaunchSubagent({ id: "a" }), true);
  assert.equal(canLaunchSubagent({ id: "a", agent: "pi" }), true);
  assert.equal(canLaunchSubagent({ id: "a", agent: "zcode" }), false);
  assert.equal(canLaunchSubagent({ id: "a", agent: "claude-code" }), false);
  assert.equal(canLaunchSubagent(null), true);
});

test("launch command: empty task still produces a parseable payload", () => {
  const cmd = buildLaunchCommand({ agent: "scout", task: "", context: "fork" });
  assert.deepEqual(JSON.parse(cmd.slice("/subagent-launch ".length)), { agent: "scout", task: "", context: "fork" });
});
