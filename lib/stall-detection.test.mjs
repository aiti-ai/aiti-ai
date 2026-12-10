import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const {
  STALL_MIN_RUN_MS,
  STALL_QUIET_MS,
  STALL_SNOOZE_MS,
  assessStall,
  formatStallDuration,
  runningToolCommand,
} = await jiti.import("./stall-detection.ts");

const MIN = 60_000;
const start = 1_000_000;

test("the hint needs both a long run and a long silence", () => {
  const quiet = assessStall({ now: start + 5 * MIN, running: true, runStartedAt: start, lastActivityAt: start });
  assert.equal(quiet.suspected, true);
  assert.equal(quiet.runMs, 5 * MIN);
  assert.equal(quiet.quietMs, 5 * MIN);

  const tooYoung = assessStall({ now: start + 5 * MIN - 1, running: true, runStartedAt: start, lastActivityAt: start });
  assert.equal(tooYoung.suspected, false, "one millisecond short of the run threshold");

  const recentlyActive = assessStall({ now: start + 6 * MIN, running: true, runStartedAt: start, lastActivityAt: start + 5 * MIN });
  assert.equal(recentlyActive.suspected, false, "output a minute ago means it is working");
});

test("activity from before the run does not keep a resumed run fresh", () => {
  const verdict = assessStall({ now: start + 5 * MIN, running: true, runStartedAt: start, lastActivityAt: start - 30 * MIN });
  assert.equal(verdict.suspected, true);
  assert.equal(verdict.quietMs, 5 * MIN);
});

test("an idle page and a very young run never hint", () => {
  assert.equal(assessStall({ now: start + 10 * MIN, running: false, runStartedAt: start, lastActivityAt: start }).suspected, false);
  assert.equal(assessStall({ now: start + 10 * MIN, running: true, runStartedAt: null, lastActivityAt: 0 }).suspected, false);
});

test("keep-waiting silences the hint until its window ends", () => {
  const snoozedUntil = start + 6 * MIN + STALL_SNOOZE_MS;
  const during = assessStall({ now: start + 8 * MIN, running: true, runStartedAt: start, lastActivityAt: start, snoozedUntil });
  assert.equal(during.suspected, false, "still snoozed");
  const after = assessStall({
    now: snoozedUntil + 1,
    running: true,
    runStartedAt: start,
    lastActivityAt: start,
    snoozedUntil,
  });
  assert.equal(after.suspected, true, "quiet again after the snooze expires");
});

test("waiting on a person is not a stall", () => {
  const verdict = assessStall({
    now: start + 10 * MIN,
    running: true,
    runStartedAt: start,
    lastActivityAt: start,
    awaitingUser: true,
  });
  assert.equal(verdict.suspected, false, "an approval card or a dialog holds the run");
});

test("thresholds stay what the feature asks for", () => {
  assert.equal(STALL_MIN_RUN_MS, 5 * MIN);
  assert.equal(STALL_QUIET_MS, 5 * MIN);
  assert.equal(STALL_SNOOZE_MS, 10 * MIN);
});

test("durations read as 42s, 5m, 1h 3m", () => {
  assert.equal(formatStallDuration(42_000), "42s");
  assert.equal(formatStallDuration(5 * MIN), "5m");
  assert.equal(formatStallDuration(63 * MIN), "1h 3m");
  assert.equal(formatStallDuration(-1), "0s");
});

test("the newest running tool's command comes from the transcript", () => {
  const phase = { kind: "running_tools", tools: [{ id: "call-2", name: "bash" }] };
  const messages = [
    { role: "assistant", content: [{ type: "toolCall", toolCallId: "call-2", toolName: "bash", input: { command: "npm run build" } }] },
  ];
  assert.deepEqual(runningToolCommand(phase, messages), { toolCallId: "call-2", toolName: "bash", command: "npm run build" });
});

test("a running tool whose call is not loaded still names itself", () => {
  const phase = { kind: "running_tools", tools: [{ id: "call-9", name: "chrome_devtools_click" }] };
  assert.deepEqual(runningToolCommand(phase, []), { toolCallId: "call-9", toolName: "chrome_devtools_click", command: null });
  assert.equal(runningToolCommand({ kind: "waiting_model" }, []), null);
  assert.equal(runningToolCommand(null, []), null);
});