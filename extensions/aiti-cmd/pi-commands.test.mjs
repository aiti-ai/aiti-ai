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

// --- `!` / `!!` composer commands (bash_execution_* frames from the wrapper) ---

const shellStart = (over = {}) => ({ type: "bash_execution_start", id: "s1-bash-1", command: "git status", excludeFromContext: false, cwd: "/tmp/repo", ...over });
const shellEnd = (over = {}) => ({ type: "bash_execution_end", id: "s1-bash-1", command: "git status", excludeFromContext: false, exitCode: 0, cancelled: false, durationMs: 42, ...over });
const shellOut = (output, over = {}) => ({ type: "bash_output", id: "s1-bash-1", command: "git status", output, ...over });

test("a ! command joins the running list, with its output, and finishes", () => {
  const { commands, emit } = harness();
  emit(shellStart());
  const running = commands.list().find((entry) => entry.id === "s1-bash-1");
  assert.equal(running?.status, "running");
  assert.equal(running?.shell, "!");
  assert.equal(running?.cmd, "git status");
  assert.equal(running?.cwd, "/tmp/repo");

  emit(shellOut("On branch main"));
  assert.equal(commands.get("s1-bash-1").text, "On branch main");
  emit(shellOut("On branch main\nnothing to commit"));
  assert.equal(commands.get("s1-bash-1").text, "On branch main\nnothing to commit");

  emit(shellEnd());
  const done = commands.list().find((entry) => entry.id === "s1-bash-1");
  assert.equal(done?.status, "done");
  assert.equal(done?.isError, false);
});

test("!! is marked apart: its output never reached the model", () => {
  const { commands, emit } = harness();
  emit(shellStart({ excludeFromContext: true }));
  assert.equal(commands.list().find((entry) => entry.id === "s1-bash-1")?.shell, "!!");
  emit(shellEnd({ excludeFromContext: true }));
  assert.equal(commands.list().find((entry) => entry.id === "s1-bash-1")?.status, "done");
});

test("a non-zero exit is a failure, a deliberate stop is not", () => {
  const { commands, emit } = harness();
  emit(shellStart());
  emit(shellEnd({ exitCode: 2 }));
  assert.equal(commands.list().find((entry) => entry.id === "s1-bash-1")?.isError, true);

  emit(shellStart({ id: "s1-bash-2" }));
  emit(shellEnd({ id: "s1-bash-2", cancelled: true, exitCode: null }));
  assert.equal(commands.list().find((entry) => entry.id === "s1-bash-2")?.isError, false);
});

test("a listener that attaches mid-command learns the entry from the end frame", () => {
  const { commands, emit } = harness();
  // No start frame: the extension reloaded while the command ran.
  emit(shellEnd());
  const entry = commands.list().find((item) => item.id === "s1-bash-1");
  assert.equal(entry?.status, "done");
  assert.equal(entry?.cmd, "git status", "the end frame still names the command");
  assert.equal(entry?.shell, "!");
});

test("an id-less output frame (older wrapper) lands on the session's running ! command", () => {
  const { commands, emit } = harness();
  emit(shellStart());
  emit({ type: "bash_output", command: "git status", output: "tail" });
  assert.equal(commands.get("s1-bash-1").text, "tail");
});

test("killing a ! row stops just that command (abortBash), not the turn", async () => {
  const commands = createPiCommands(() => {});
  const calls = [];
  commands.attach({
    sessionId: "s1",
    subscribeEvent: () => () => {},
    abort: () => calls.push("abort"),
    abortBash: () => calls.push("abortBash"),
  });
  commands.handleEvent("s1", shellStart());
  const body = await commands.kill("s1-bash-1").json();
  assert.equal(body.ok, true);
  assert.deepEqual(calls, ["abortBash"]);
  commands.dispose();
});
