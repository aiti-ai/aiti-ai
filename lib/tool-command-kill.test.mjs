import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { parseCimDate, pickToolShell, toolStartedSince } = await jiti.import("./tool-command-kill.ts");

const child = (overrides) => { const pid = overrides.pid ?? 100; return { pid, ppid: 1, pgid: pid, startedAt: 1_000, command: "bash -lc sleep 700", ...overrides }; };

test("the tool's group-leading shell is picked by command", () => {
  const rows = [
    child({ pid: 100, pgid: 100, command: "/bin/bash -lc sleep 700; echo done" }),
    child({ pid: 200, pgid: 1, startedAt: 900, command: "/usr/bin/git status" }),
  ];
  assert.equal(pickToolShell(rows, { command: "sleep 700; echo done" })?.pid, 100);
});

test("a parallel call is disambiguated by the command and refuses when it cannot", () => {
  const rows = [
    child({ pid: 100, command: "bash -lc npm test" }),
    child({ pid: 200, command: "bash -lc npm run build" }),
  ];
  assert.equal(pickToolShell(rows, { command: "npm run build" })?.pid, 200);
  assert.equal(pickToolShell(rows, { command: "something else" }), null, "two candidates and no match: refuse");
});

test("the same command twice picks the newest, and the call's start excludes older ones", () => {
  const rows = [
    child({ pid: 100, startedAt: 1_000, command: "bash -lc sleep 700" }),
    child({ pid: 200, startedAt: 5_000, command: "bash -lc sleep 700" }),
  ];
  assert.equal(pickToolShell(rows, { command: "sleep 700" })?.pid, 200);
  assert.equal(pickToolShell(rows, { command: "sleep 700", startedSince: 4_000 })?.pid, 200);
  assert.equal(pickToolShell(rows, { command: "sleep 700", startedSince: 6_000 }), null);
});

test("a lone non-group-leader is still accepted, but a group leader wins", () => {
  assert.equal(pickToolShell([child({ pid: 300, pgid: 1, command: "bash -lc sleep 1" })], {})?.pid, 300);
  const rows = [
    child({ pid: 300, pgid: 1, startedAt: 5_000, command: "node server.js" }),
    child({ pid: 400, pgid: 400, startedAt: 1_000, command: "bash -lc sleep 700" }),
  ];
  assert.equal(pickToolShell(rows, {})?.pid, 400);
});

test("the call's start time converts to the process filter", () => {
  assert.equal(toolStartedSince(undefined, 10_000), 0);
  assert.equal(toolStartedSince(60_000, 10_000), 10_000 - 60_000 - 3_000);
  assert.equal(toolStartedSince(-1, 10_000), 0);
});

test("WMI creation dates parse with their UTC offset", () => {
  const expected = Date.UTC(2026, 11, 10, 8, 6, 10) - 480 * 60_000;
  assert.equal(parseCimDate("20261210080610.500000+480"), expected);
  assert.equal(parseCimDate("not a date"), null);
  assert.equal(parseCimDate(undefined), null);
});