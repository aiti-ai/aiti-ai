/**
 * pending-archive state machine tests (composer "archive when this run finishes" feature).
 *
 * Run: node --experimental-strip-types --test server/pending-archive.test.mjs
 *
 * Everything is injected: clock, timers, archive pipeline and session lookup — no real file
 * mtime jumps and no real waits (deterministic).
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const mod = await import("./pending-archive.ts");
const { createPendingArchive, verdictForRun, canonicalSessionId } = mod;

const flush = async () => {
  for (let i = 0; i < 4; i += 1) await new Promise((r) => setImmediate(r));
};

function clock(start = 1_700_000_000_000) {
  let now = start;
  let seq = 0;
  const tasks = new Map();
  return {
    now: () => now,
    setTimer: (fn, ms) => {
      const id = ++seq;
      tasks.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimer: (id) => { tasks.delete(id); },
    pending: () => [...tasks.values()].map((t) => t.at - now).sort((a, b) => a - b),
    async advance(ms) {
      now += ms;
      for (const [id, task] of [...tasks]) {
        if (task.at <= now) { tasks.delete(id); task.fn(); }
      }
      await flush();
    },
  };
}

function setup(over = {}) {
  const root = mkdtempSync(join(tmpdir(), "sm-pending-"));
  mkdirSync(join(root, "state"), { recursive: true });
  const filePath = join(root, "state", "pending-archive.json");
  const c = clock();
  const calls = { archive: [], published: [], row: null, running: new Set(), };
  const rows = new Map();
  const instance = createPendingArchive({
    filePath,
    graceMs: 180_000,
    ...over,
    now: c.now,
    setTimer: c.setTimer,
    clearTimer: c.clearTimer,
    archive: async (rowId, sessionId, childIds) => {
      calls.archive.push({ rowId, sessionId, ...(childIds?.length ? { childIds } : {}) });
      const outcome = over.archive ? over.archive(rowId, sessionId, childIds) : { archivedIds: [sessionId] };
      return typeof outcome === "function" ? outcome() : outcome;
    },
    lookup: async (sessionId) => (rows.has(sessionId) ? rows.get(sessionId) : null),
    isRunning: async (sessionId) => calls.running.has(sessionId),
    publish: (snapshot, event) => { calls.published.push({ snapshot, event }); },
    log: () => {},
  });
  instance.init();
  return {
    root, filePath, clock: c, calls, rows, instance,
    cleanup() { instance.dispose(); rmSync(root, { recursive: true, force: true }); },
    /** Register a session row whose file-derived outcome is `status` at the current fake time. */
    row(sessionId, status = "completed", extra = {}) {
      rows.set(sessionId, { name: "demo", cwd: "/w", lastRun: { status, at: new Date(c.now()).toISOString() }, ...extra });
    },
    readState() {
      return JSON.parse(readFileSync(filePath, "utf8"));
    },
  };
}

test("verdictForRun mirrors the host decision table", () => {
  assert.equal(verdictForRun(true, "stop"), "aborted");
  assert.equal(verdictForRun(false, "stop"), "completed");
  assert.equal(verdictForRun(false, "length"), "completed");
  assert.equal(verdictForRun(false, "error"), "failed");
  assert.equal(verdictForRun(false, "aborted"), "aborted");
  assert.equal(verdictForRun(false, "toolUse"), "interrupted");
  assert.equal(verdictForRun(false, undefined), "interrupted");
});

test("canonicalSessionId strips the legacy pi: prefix", () => {
  assert.equal(canonicalSessionId("pi:abc"), "abc");
  assert.equal(canonicalSessionId("abc"), "abc");
  assert.equal(canonicalSessionId("  abc  "), "abc");
});

test("arm on a running session creates a waiting entry and persists it", async () => {
  const t = setup();
  try {
    t.calls.running.add("s1");
    const r = await t.instance.arm({ sessionId: "s1", cwd: "/w", title: "demo" });
    assert.equal(r.mode, "pending");
    assert.equal(r.item.state, "waiting");
    const disk = t.readState();
    assert.equal(disk.items.length, 1);
    assert.equal(disk.items[0].sessionId, "s1");
    assert.equal(disk.items[0].rowId, "s1");
    // Idempotent: a second arm keeps the same entry.
    const again = await t.instance.arm({ sessionId: "s1" });
    assert.equal(again.mode, "pending");
    assert.equal(t.readState().items.length, 1);
  } finally { t.cleanup(); }
});

test("arm never archives silently: an already-finished run becomes a countdown", async () => {
  const t = setup();
  try {
    // The client thought the session was running; the run had already finished normally.
    t.row("s2", "completed");
    const r = await t.instance.arm({ sessionId: "s2" });
    assert.equal(r.mode, "pending");
    const item = t.instance.snapshot().items[0];
    assert.equal(item.state, "countdown");
    assert.equal(item.deadline, t.clock.now() + 180_000);
    assert.deepEqual(t.calls.archive, [], "arm must not archive");
    await t.clock.advance(180_000);
    assert.deepEqual(t.calls.archive, [{ rowId: "s2", sessionId: "s2" }]);
  } finally { t.cleanup(); }
});

test("arm after a failed run still pends; the deadline refuses to archive it", async () => {
  const t = setup();
  try {
    t.row("s2b", "failed");
    const r = await t.instance.arm({ sessionId: "s2b" });
    assert.equal(r.mode, "pending", "the click already means archive — arm must not judge the run");
    assert.equal(t.instance.snapshot().items[0].state, "countdown");
    await t.clock.advance(180_000);
    assert.deepEqual(t.calls.archive, [], "a failed run is never archived");
    const event = t.calls.published.map((p) => p.event).filter(Boolean).pop();
    assert.equal(event.kind, "cancelled");
    assert.equal(event.reason, "failed");
    assert.equal(t.instance.snapshot().items.length, 0);
  } finally { t.cleanup(); }
});

test("arm with no indexed row pends, then the deadline skips it as unindexed", async () => {
  const t = setup();
  try {
    const r = await t.instance.arm({ sessionId: "s2c" });
    assert.equal(r.mode, "pending");
    await t.clock.advance(180_000);
    assert.deepEqual(t.calls.archive, []);
    const event = t.calls.published.map((p) => p.event).filter(Boolean).pop();
    assert.equal(event.kind, "cancelled");
    assert.equal(event.reason, "unindexed");
  } finally { t.cleanup(); }
});

test("normal run end starts the countdown, then archives through the pipeline", async () => {
  const t = setup();
  try {
    t.calls.running.add("s3");
    await t.instance.arm({ sessionId: "s3", title: "demo" });
    t.calls.running.delete("s3");
    t.row("s3", "completed");
    t.instance.onRunEnd("s3", "completed");
    const item = t.instance.snapshot().items[0];
    assert.equal(item.state, "countdown");
    assert.equal(item.deadline, t.clock.now() + 180_000);
    assert.deepEqual(t.clock.pending(), [180_000]);

    await t.clock.advance(180_000);
    assert.deepEqual(t.calls.archive, [{ rowId: "s3", sessionId: "s3" }]);
    assert.equal(t.instance.snapshot().items.length, 0);
    const archived = t.calls.published.map((p) => p.event).filter(Boolean).find((e) => e.kind === "archived");
    assert.ok(archived, "archived event published");
    assert.equal(archived.title, "demo");
    assert.equal(t.readState().items.length, 0);
  } finally { t.cleanup(); }
});

test("a failed/aborted run end counts down; the deadline refuses and cancels loudly", async () => {
  for (const verdict of ["failed", "aborted"]) {
    const t = setup();
    try {
      t.calls.running.add(`s-${verdict}`);
      t.row(`s-${verdict}`, "completed");
      await t.instance.arm({ sessionId: `s-${verdict}` });
      t.row(`s-${verdict}`, verdict);
      t.instance.onRunEnd(`s-${verdict}`, verdict);
      const item = t.instance.snapshot().items.find((x) => x.sessionId === `s-${verdict}`);
      assert.equal(item?.state, "countdown", `${verdict}: the grace window starts anyway`);
      await t.clock.advance(180_000);
      assert.deepEqual(t.calls.archive, [], `${verdict}: never archived`);
      const event = t.calls.published.map((p) => p.event).filter(Boolean).pop();
      assert.equal(event.kind, "cancelled");
      assert.equal(event.reason, verdict);
      assert.equal(t.instance.snapshot().items.length, 0, `${verdict}: entry removed at the deadline`);
    } finally { t.cleanup(); }
  }
});

test("an interrupted run end keeps waiting: the deadline returns the entry to waiting, the next normal settle archives", async () => {
  const t = setup();
  try {
    t.calls.running.add("s-int");
    t.row("s-int", "completed");
    await t.instance.arm({ sessionId: "s-int" });
    t.row("s-int", "interrupted");
    t.instance.onRunEnd("s-int", "interrupted");
    await t.clock.advance(180_000);
    assert.deepEqual(t.calls.archive, [], "interrupted: never archived");
    let item = t.instance.snapshot().items.find((x) => x.sessionId === "s-int");
    assert.equal(item?.state, "waiting", "interrupted: back to waiting, not cancelled");
    assert.equal(t.calls.published.map((p) => p.event).filter(Boolean).some((e) => e.kind === "cancelled"), false, "no loud cancel for an environmental cut");
    // The next normal settle re-arms the countdown and archives at its deadline.
    t.row("s-int", "completed");
    t.instance.onRunEnd("s-int", "completed");
    item = t.instance.snapshot().items.find((x) => x.sessionId === "s-int");
    assert.equal(item?.state, "countdown", "the next normal run restarts the countdown");
    await t.clock.advance(180_000);
    assert.deepEqual(t.calls.archive.map((a) => a.sessionId), ["s-int"], "archived after the eventually-normal finish");
  } finally { t.cleanup(); }
});

test("the grace value is re-read per countdown (extman edit applies without a reload)", async () => {
  let grace = 180_000;
  const t = setup({ graceMs: () => grace });
  try {
    t.calls.running.add("sg");
    t.row("sg", "completed");
    await t.instance.arm({ sessionId: "sg" });
    t.instance.onRunEnd("sg", "completed");
    assert.equal(t.clock.pending()[0], 180_000);
    // extman edit → the hook restarts the running countdown with the new window
    grace = 10_000;
    t.instance.rescheduleCountdowns();
    assert.equal(t.clock.pending()[0], 10_000);
    await t.clock.advance(10_000);
    assert.deepEqual(t.calls.archive, [{ rowId: "sg", sessionId: "sg" }]);
    // the next arm uses the new value too
    t.calls.archive.length = 0;
    t.calls.running.add("sh");
    await t.instance.arm({ sessionId: "sh" });
    t.instance.onRunEnd("sh", "completed");
    assert.equal(t.clock.pending()[0], 10_000);
  } finally { t.cleanup(); }
});

test("manual cancel removes the entry and reports it", async () => {
  const t = setup();
  try {
    t.calls.running.add("s4");
    await t.instance.arm({ sessionId: "s4" });
    assert.deepEqual(t.instance.cancel("s4"), { cancelled: true });
    assert.deepEqual(t.instance.cancel("s4"), { cancelled: false });
    assert.equal(t.instance.snapshot().items.length, 0);
    const event = t.calls.published.map((p) => p.event).filter(Boolean).pop();
    assert.equal(event.kind, "cancelled");
    assert.equal(event.reason, "user");
  } finally { t.cleanup(); }
});

test("deadline verification refuses a session whose file says failed", async () => {
  const t = setup();
  try {
    t.calls.running.add("s5");
    await t.instance.arm({ sessionId: "s5" });
    t.row("s5", "failed");
    t.instance.onRunEnd("s5", "completed"); // optimistic event...
    await t.clock.advance(180_000);
    // ...but the file-derived outcome is authoritative before archiving.
    assert.deepEqual(t.calls.archive, []);
    assert.equal(t.instance.snapshot().items.length, 0);
    const event = t.calls.published.map((p) => p.event).filter(Boolean).pop();
    assert.equal(event.kind, "cancelled");
    assert.equal(event.reason, "failed");
  } finally { t.cleanup(); }
});

test("a watched run whose file did not catch up goes back to waiting (not trusted at the deadline)", async () => {
  const t = setup();
  try {
    t.calls.running.add("s5b");
    await t.instance.arm({ sessionId: "s5b" });
    // File still shows an older completed run (terminal time far before the settle we watched).
    t.rows.set("s5b", { name: "demo", cwd: "/w", lastRun: { status: "completed", at: new Date(t.clock.now() - 600_000).toISOString() } });
    t.instance.onRunEnd("s5b", "completed");
    await t.clock.advance(180_000);
    assert.deepEqual(t.calls.archive, []);
    assert.equal(t.instance.snapshot().items.find((x) => x.sessionId === "s5b")?.state, "waiting", "a lagging file is environmental: keep waiting");
    assert.equal(t.calls.published.map((p) => p.event).filter(Boolean).some((e) => e.kind === "cancelled"), false);
  } finally { t.cleanup(); }
});

test("a still-running session at the deadline goes back to waiting (never archived)", async () => {
  const t = setup({
    archive: () => ({ skippedIds: ["s6"] }),
  });
  try {
    t.calls.running.add("s6");
    await t.instance.arm({ sessionId: "s6" });
    t.row("s6", "completed");
    t.instance.onRunEnd("s6", "completed");
    await t.clock.advance(180_000);
    const item = t.instance.snapshot().items[0];
    assert.equal(item.state, "waiting");
    assert.equal(item.deadline, undefined);
    assert.equal(t.calls.archive.length, 1);
    // Back to waiting with a probe armed (the run keeps going: the probe re-checks later).
    assert.deepEqual(t.clock.pending(), [60_000]);
  } finally { t.cleanup(); }
});

test("a run that ends in another process (no terminal event) is still archived via the probe", async () => {
  const t = setup();
  try {
    t.calls.running.add("sp");
    t.row("sp", "completed");
    await t.instance.arm({ sessionId: "sp" });
    assert.equal(t.instance.snapshot().items[0].state, "waiting");
    // The run ends elsewhere: no agent_settled reaches this process, only the file changes.
    t.calls.running.delete("sp");
    t.row("sp", "completed");
    await t.clock.advance(60_000); // first probe
    assert.equal(t.instance.snapshot().items[0].state, "countdown");
    await t.clock.advance(180_000);
    assert.deepEqual(t.calls.archive, [{ rowId: "sp", sessionId: "sp" }]);
  } finally { t.cleanup(); }
});

test("the probe backs off while the session is still running", async () => {
  const t = setup();
  try {
    t.calls.running.add("sq");
    t.row("sq", "completed");
    await t.instance.arm({ sessionId: "sq" });
    await t.clock.advance(60_000);
    assert.deepEqual(t.calls.archive, []);
    assert.deepEqual(t.clock.pending(), [120_000], "next probe doubled");
    await t.clock.advance(120_000);
    assert.deepEqual(t.clock.pending(), [240_000], "capped growth continues");
    // The run ends: the next probe starts the countdown.
    t.calls.running.delete("sq");
    await t.clock.advance(240_000);
    assert.equal(t.instance.snapshot().items[0].state, "countdown");
    await t.clock.advance(180_000);
    assert.deepEqual(t.calls.archive, [{ rowId: "sq", sessionId: "sq" }]);
  } finally { t.cleanup(); }
});

test("archive failures retry a bounded number of times, then give up with a reason", async () => {
  const t = setup({ archive: () => { throw new Error("disk full"); } });
  try {
    t.calls.running.add("sf");
    t.row("sf", "completed");
    await t.instance.arm({ sessionId: "sf" });
    t.instance.onRunEnd("sf", "completed");
    t.calls.running.delete("sf"); // the run is over: probes must not back off
    // attempt 1 → back to waiting (probe re-arms), attempt 2 → waiting, attempt 3 → cancelled
    for (let i = 0; i < 3; i += 1) {
      await t.clock.advance(180_000);   // deadline
      const item = t.instance.snapshot().items[0];
      if (!item) break;
      assert.equal(item.state, "waiting", `attempt ${i + 1} returns to waiting`);
      await t.clock.advance(60_000);    // probe → countdown again
    }
    assert.equal(t.instance.snapshot().items.length, 0, "gives up after the cap");
    const event = t.calls.published.map((p) => p.event).filter(Boolean).pop();
    assert.equal(event.kind, "cancelled");
    assert.equal(event.reason, "archive-failed");
  } finally { t.cleanup(); }
});

test("a reload re-arms a probe for waiting entries (no stranded pending)", async () => {
  const t = setup();
  try {
    t.calls.running.add("sr");
    t.row("sr", "completed");
    await t.instance.arm({ sessionId: "sr" });
    t.instance.dispose();
    const again = createPendingArchive({
      filePath: t.filePath,
      graceMs: 180_000,
      now: t.clock.now,
      setTimer: t.clock.setTimer,
      clearTimer: t.clock.clearTimer,
      archive: async (rowId, sessionId) => { t.calls.archive.push({ rowId, sessionId }); return { archivedIds: [sessionId] }; },
      lookup: async (sessionId) => (t.rows.has(sessionId) ? t.rows.get(sessionId) : null),
      isRunning: async (sessionId) => t.calls.running.has(sessionId),
      publish: (snapshot, event) => { t.calls.published.push({ snapshot, event }); },
      log: () => {},
    });
    again.init();
    try {
      assert.deepEqual(t.clock.pending(), [60_000], "probe re-armed after restart");
      t.calls.running.delete("sr");
      await t.clock.advance(60_000);
      assert.equal(again.snapshot().items[0].state, "countdown");
      await t.clock.advance(180_000);
      assert.deepEqual(t.calls.archive, [{ rowId: "sr", sessionId: "sr" }]);
    } finally { again.dispose(); }
  } finally { t.cleanup(); }
});

test("a new normal run end restarts the countdown (pending is session-level)", async () => {
  const t = setup();
  try {
    t.calls.running.add("s7");
    await t.instance.arm({ sessionId: "s7" });
    t.row("s7", "completed");
    t.instance.onRunEnd("s7", "completed");
    await t.clock.advance(60_000);
    t.instance.onRunEnd("s7", "completed"); // a follow-up run finished normally
    assert.deepEqual(t.clock.pending(), [180_000]);
    await t.clock.advance(180_000);
    assert.equal(t.calls.archive.length, 1);
  } finally { t.cleanup(); }
});

test("manual archive clearFor() removes the entry silently", async () => {
  const t = setup();
  try {
    t.calls.running.add("s8");
    await t.instance.arm({ sessionId: "s8" });
    t.instance.clearFor(["pi:s8"]);
    assert.equal(t.instance.snapshot().items.length, 0);
    const events = t.calls.published.map((p) => p.event).filter(Boolean);
    assert.equal(events.length, 0, "no notification for a manual archive");
  } finally { t.cleanup(); }
});

test("restart adopts a live countdown and sweeps stale waiting entries", async () => {
  const t = setup();
  try {
    // Countdown entry persisted by a previous process incarnation.
    const future = t.clock.now() + 120_000;
    writeFileSync(t.filePath, JSON.stringify({
      version: 1, seq: 2,
      items: [
        { sessionId: "s9", rowId: "s9", armedAt: t.clock.now() - 60_000, state: "countdown", deadline: future },
        { sessionId: "s10", rowId: "s10", armedAt: t.clock.now() - 7 * 3600_000, state: "waiting" },
      ],
      events: [],
    }, null, 2), "utf8");
    t.row("s9", "completed");
    t.instance.init();
    const items = t.instance.snapshot().items;
    assert.deepEqual(items.map((i) => i.sessionId), ["s9"], "stale waiting entry swept");
    assert.deepEqual(t.clock.pending(), [120_000]);
    await t.clock.advance(120_000);
    assert.deepEqual(t.calls.archive, [{ rowId: "s9", sessionId: "s9" }]);
  } finally { t.cleanup(); }
});

test("deadline lock contention leaves the action to the other process", async () => {
  const t = setup();
  try {
    t.calls.running.add("s11");
    await t.instance.arm({ sessionId: "s11" });
    t.row("s11", "completed");
    t.instance.onRunEnd("s11", "completed");
    mkdirSync(join(t.root, "state", "pending-archive.lock")); // another instance holds the lock
    await t.clock.advance(180_000);
    assert.deepEqual(t.calls.archive, [], "lock holder wins");
    assert.equal(t.instance.snapshot().items[0]?.state, "countdown", "entry stays for the owner's frame");
  } finally { t.cleanup(); }
});

/* ── children: the pending entry may carry a fork/subagent subtree ── */

test("arm with childIds persists them and the deadline archives the whole subtree", async () => {
  const t = setup();
  try {
    t.calls.running.add("sp1");
    const r = await t.instance.arm({
      sessionId: "sp1", rowId: "pi:sp1", childIds: ["pi:c1", "c2", "sp1", "c1"],
    });
    assert.equal(r.mode, "pending");
    assert.deepEqual(r.item.childIds, ["pi:c1", "c2"], "deduped, main excluded, spelling kept");
    assert.deepEqual(t.readState().items[0].childIds, ["pi:c1", "c2"]);
    t.row("sp1", "completed");
    t.instance.onRunEnd("sp1", "completed");
    await t.clock.advance(180_000);
    assert.deepEqual(t.calls.archive, [{ rowId: "pi:sp1", sessionId: "sp1", childIds: ["pi:c1", "c2"] }]);
    assert.equal(t.instance.snapshot().items.length, 0);
  } finally { t.cleanup(); }
});

test("arm merges childIds into an existing entry", async () => {
  const t = setup();
  try {
    t.calls.running.add("sp2");
    await t.instance.arm({ sessionId: "sp2", childIds: ["c1"] });
    await t.instance.arm({ sessionId: "sp2", childIds: ["c1", "c2"] });
    assert.deepEqual(t.instance.snapshot().items[0].childIds, ["c1", "c2"]);
    assert.equal(t.readState().items.length, 1);
  } finally { t.cleanup(); }
});

test("children skipped at the deadline are counted on the archived event", async () => {
  const t = setup({ archive: () => ({ archivedIds: ["sp3"], skippedIds: ["c1", "c2"] }) });
  try {
    t.calls.running.add("sp3");
    await t.instance.arm({ sessionId: "sp3", childIds: ["c1", "c2"] });
    t.row("sp3", "completed");
    t.instance.onRunEnd("sp3", "completed");
    await t.clock.advance(180_000);
    const event = t.calls.published.map((p) => p.event).filter(Boolean).find((e) => e.kind === "archived");
    assert.ok(event, "archived event published");
    assert.equal(event.skipped, 2);
    assert.equal(t.instance.snapshot().items.length, 0);
  } finally { t.cleanup(); }
});

test("main skipped at the deadline returns to waiting even when a child was archived", async () => {
  const t = setup({ archive: () => ({ archivedIds: ["c1"], skippedIds: ["sp4"] }) });
  try {
    t.calls.running.add("sp4");
    await t.instance.arm({ sessionId: "sp4", childIds: ["c1"] });
    t.row("sp4", "completed");
    t.instance.onRunEnd("sp4", "completed");
    await t.clock.advance(180_000);
    const item = t.instance.snapshot().items[0];
    assert.equal(item.state, "waiting");
    assert.equal(item.deadline, undefined);
    const events = t.calls.published.map((p) => p.event).filter(Boolean);
    assert.equal(events.filter((e) => e.kind === "archived").length, 0);
  } finally { t.cleanup(); }
});

test("clearFor prunes a child from a surviving entry", async () => {
  const t = setup();
  try {
    t.calls.running.add("sp5");
    await t.instance.arm({ sessionId: "sp5", childIds: ["pi:c1", "c2"] });
    t.instance.clearFor(["pi:c1"]);
    assert.deepEqual(t.instance.snapshot().items[0].childIds, ["c2"]);
    t.instance.clearFor(["c2"]);
    assert.equal(t.instance.snapshot().items[0].childIds, undefined);
  } finally { t.cleanup(); }
});

test("an explicit empty childIds clears them; omitting the field keeps them", async () => {
  const t = setup();
  try {
    t.calls.running.add("sp6");
    await t.instance.arm({ sessionId: "sp6", childIds: ["c1", "c2"] });
    assert.deepEqual(t.instance.snapshot().items[0].childIds, ["c1", "c2"]);
    await t.instance.arm({ sessionId: "sp6", childIds: [] });
    assert.equal(t.instance.snapshot().items[0].childIds, undefined, "explicit empty clears");
    assert.equal(t.readState().items[0].childIds, undefined, "cleared on disk too");
    await t.instance.arm({ sessionId: "sp6", childIds: ["c3"] });
    await t.instance.arm({ sessionId: "sp6" });
    assert.deepEqual(t.instance.snapshot().items[0].childIds, ["c3"], "absent field keeps them");
  } finally { t.cleanup(); }
});

test("the deadline settles a child's own pending entry", async () => {
  const t = setup({ archive: (_rowId, sessionId, childIds) => ({ archivedIds: [sessionId, ...(childIds ?? [])] }) });
  try {
    t.calls.running.add("sp7");
    t.calls.running.add("c7");
    await t.instance.arm({ sessionId: "c7" });
    await t.instance.arm({ sessionId: "sp7", childIds: ["c7"] });
    t.row("sp7", "completed");
    t.instance.onRunEnd("sp7", "completed");
    await t.clock.advance(180_000);
    assert.equal(t.instance.snapshot().items.length, 0, "parent and child entries are both settled");
  } finally { t.cleanup(); }
});
