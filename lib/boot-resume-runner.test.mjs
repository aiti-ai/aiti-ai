import assert from "node:assert/strict";
import test from "node:test";

const { selectBootResumeCandidates, autoResumeInterruptedSessions } = await import("./boot-resume-runner.ts");

function item(overrides = {}) {
  return {
    sessionId: "s1",
    sessionFile: "/x/s1.jsonl",
    cwd: "/x",
    kind: "local",
    interruptedAt: 1,
    state: "pending",
    title: "",
    lastPrompt: "",
    lastAssistant: "",
    queueCount: 0,
    turnInterrupted: true,
    resumable: true,
    ...overrides,
  };
}

function settings(globalEnabled = true, ids = ["s1"]) {
  return { globalEnabled, isSessionEnabled: (id) => ids.includes(id) };
}

test("global off selects nothing", () => {
  assert.deepEqual(selectBootResumeCandidates([item()], settings(false), () => true), []);
});

test("the gate matrix: mark, resumable, pending, unfinished and not stopped by the user", () => {
  const items = [
    item({ sessionId: "ok" }),
    item({ sessionId: "unmarked" }),
    item({ sessionId: "finished", turnInterrupted: false }),
    item({ sessionId: "aborted", lastStopReason: "aborted" }),
    item({ sessionId: "notResumable", resumable: false }),
    item({ sessionId: "dismissed", state: "dismissed" }),
    item({ sessionId: "external", kind: "external" }),
  ];
  const selected = selectBootResumeCandidates(
    items,
    settings(true, ["ok", "finished", "aborted", "notResumable", "dismissed", "external"]),
    () => true,
  );
  assert.deepEqual(selected.map((i) => i.sessionId), ["ok"]);
});

test("a non-pi session file is never resumed", () => {
  assert.deepEqual(selectBootResumeCandidates([item()], settings(), () => false), []);
});

test("resumes sequentially with Continue and never touches the queue", async () => {
  const calls = [];
  const report = await autoResumeInterruptedSessions({
    settings: () => settings(true, ["s1", "s2"]),
    scan: async () => ({ items: [item({ sessionId: "s1" }), item({ sessionId: "s2", turnInterrupted: false })] }),
    resolve: async (options) => { calls.push(options); return { ok: true }; },
    isPiSession: () => true,
    isAliveHere: async () => false,
    log: () => {},
  });
  assert.deepEqual(report, { candidates: 1, resumed: 1, failed: 0, skipped: 1 });
  assert.deepEqual(calls, [{ sessionId: "s1", sessionFile: "/x/s1.jsonl", continueRun: true, continueText: "Continue" }]);
  assert.equal("keep" in calls[0], false, "queued messages stay in the sidecar for the manual dialog");
  assert.equal("discard" in calls[0], false);
});

test("a session already open in this instance is skipped", async () => {
  let resolved = 0;
  const report = await autoResumeInterruptedSessions({
    settings: () => settings(),
    scan: async () => ({ items: [item()] }),
    resolve: async () => { resolved++; return { ok: true }; },
    isPiSession: () => true,
    isAliveHere: async () => true,
    log: () => {},
  });
  assert.equal(resolved, 0);
  assert.equal(report.skipped, 1);
});

test("one failure does not stop the rest, and the rest still run", async () => {
  const seen = [];
  const report = await autoResumeInterruptedSessions({
    settings: () => settings(true, ["s1", "s2", "s3"]),
    scan: async () => ({ items: [item({ sessionId: "s1" }), item({ sessionId: "s2" }), item({ sessionId: "s3" })] }),
    resolve: async ({ sessionId }) => {
      seen.push(sessionId);
      if (sessionId === "s2") throw new Error("boom");
      if (sessionId === "s3") return { ok: false, error: "refused" };
      return { ok: true };
    },
    isPiSession: () => true,
    isAliveHere: async () => false,
    log: () => {},
  });
  assert.deepEqual(seen, ["s1", "s2", "s3"]);
  assert.deepEqual(report, { candidates: 3, resumed: 1, failed: 2, skipped: 0 });
});

test("global off does not even scan", async () => {
  let scanned = false;
  const report = await autoResumeInterruptedSessions({
    settings: () => settings(false),
    scan: async () => { scanned = true; return { items: [] }; },
    resolve: async () => ({ ok: true }),
    isPiSession: () => true,
    isAliveHere: async () => false,
  });
  assert.equal(scanned, false);
  assert.deepEqual(report, { candidates: 0, resumed: 0, failed: 0, skipped: 0 });
});

test("a scan failure is reported, never thrown", async () => {
  const report = await autoResumeInterruptedSessions({
    settings: () => settings(),
    scan: async () => { throw new Error("journal gone"); },
    resolve: async () => ({ ok: true }),
    isPiSession: () => true,
    isAliveHere: async () => false,
    log: () => {},
  });
  assert.deepEqual(report, { candidates: 0, resumed: 0, failed: 0, skipped: 0 });
});
