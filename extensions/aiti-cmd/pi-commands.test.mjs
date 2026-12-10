import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { createPiCommands } = await jiti.import("./pi-commands.ts");

/** One attached session whose event listener the test drives. */
function harness() {
  const frames = [];
  const commands = createPiCommands((type, data) => frames.push({ type, data }));
  let listener = null;
  commands.attach({
    sessionId: "s1",
    cwd: "/tmp",
    subscribeEvent: (fn) => { listener = fn; return () => { listener = null; }; },
    abortBash: () => {},
  });
  return { commands, frames, emit: (event) => listener?.(event) };
}

const bashStart = { type: "tool_execution_start", toolCallId: "call-1", toolName: "bash", args: { command: "npm run build" } };
const bashOutput = (text) => ({
  type: "tool_execution_update",
  toolCallId: "call-1",
  toolName: "bash",
  partialResult: { content: [{ type: "text", text }] },
});

test("the running list carries when each command last printed", async () => {
  const { commands, emit } = harness();
  emit(bashStart);
  const started = commands.list().find((entry) => entry.id === "call-1");
  assert.equal(typeof started?.lastOutputTs, "number");

  await new Promise((resolve) => setTimeout(resolve, 5));
  emit(bashOutput("building..."));
  const printing = commands.list().find((entry) => entry.id === "call-1");
  assert.ok(printing.lastOutputTs > started.lastOutputTs, "output moves the quiet clock");
  assert.equal(printing.bytes, "building...".length);

  // The same rolling text again is not output: the clock must not move.
  const beforeRepeat = printing.lastOutputTs;
  await new Promise((resolve) => setTimeout(resolve, 5));
  emit(bashOutput("building..."));
  assert.equal(commands.list().find((entry) => entry.id === "call-1").lastOutputTs, beforeRepeat);
});

test("the snapshot reader returns lastOutputTs too", () => {
  const { commands, emit } = harness();
  emit(bashStart);
  emit(bashOutput("x"));
  const snapshot = commands.get("call-1", true);
  assert.equal(typeof snapshot.lastOutputTs, "number");
});

test("list snapshots on output stay throttled (the client ticks its own clock)", async () => {
  const { commands, frames, emit } = harness();
  emit(bashStart);
  const listFrames = () => frames.filter((frame) => frame.type === "cmd-pilist").length;
  const afterStart = listFrames();
  emit(bashOutput("a"));
  emit(bashOutput("ab"));
  emit(bashOutput("abc"));
  assert.equal(listFrames(), afterStart, "three updates within one throttle window add no frames");

  await new Promise((resolve) => setTimeout(resolve, 2100));
  emit(bashOutput("abcd"));
  assert.equal(listFrames(), afterStart + 1, "the next window republishes once");
});

test("a late-join entry still has a quiet clock", () => {
  const { commands, emit } = harness();
  emit({ type: "tool_execution_update", toolCallId: "call-late", toolName: "bash", partialResult: { content: [{ type: "text", text: "late" }] } });
  const entry = commands.list().find((item) => item.id === "call-late");
  assert.equal(typeof entry?.lastOutputTs, "number");
  assert.equal(entry.lateJoin, true);
});
test("an older host without info.abort still stops the turn through the wrapper registry", async (t) => {
  const commands = createPiCommands(() => {});
  const sent = [];
  const fakeWrapper = { send: (cmd) => { sent.push(cmd); return Promise.resolve(); } };
  const previous = globalThis.__piSessions;
  globalThis.__piSessions = new Map([["old-host", fakeWrapper]]);
  t.after(() => {
    if (previous === undefined) delete globalThis.__piSessions;
    else globalThis.__piSessions = previous;
    commands.dispose();
  });

  let abortBashCalled = false;
  commands.attach({
    sessionId: "old-host",
    subscribeEvent: () => () => {},
    abortBash: () => { abortBashCalled = true; },
  });
  commands.handleEvent("old-host", { type: "tool_execution_start", toolCallId: "old-call", toolName: "bash", args: { command: "sleep 60" } });
  const result = commands.kill("old-call");
  const body = await result.json();
  assert.equal(body.ok, true);
  assert.deepEqual(sent, [{ type: "abort" }], "wrapper send(abort) beats abortBash");
  assert.equal(abortBashCalled, false);
});
