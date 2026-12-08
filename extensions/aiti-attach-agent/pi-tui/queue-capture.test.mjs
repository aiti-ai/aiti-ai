/**
 * The queue capture wraps pi's own InteractiveMode methods. That is the one place this
 * extension touches another program's internals, so the safety contract is pinned here:
 * the wrapped method must behave EXACTLY like the original (return value, thrown error,
 * receiver, arguments), and nothing the capture does may escape into pi's repaint.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-attach-agent/pi-tui/queue-capture.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const src = readFileSync(new URL("./pi-web-bridge.ts", import.meta.url), "utf8");
const start = src.indexOf("export function patchQueueCaptureMethods(");
assert.ok(start >= 0, "patchQueueCaptureMethods must exist in the bridge source");
const end = src.indexOf("\nfunction installQueueCapture(", start);
assert.ok(end > start, "patchQueueCaptureMethods must be complete");
const js = stripTypeScriptTypes(src.slice(start, end).replace(/^export /, ""), { mode: "strip" });
const patchQueueCaptureMethods = new Function(`${js}; return patchQueueCaptureMethods;`)();

// The degraded report is a pure formatter; the writer around it is best effort.
const repStart = src.indexOf("export function degradedReportText(");
const repEnd = src.indexOf("\nfunction degradedReportPath(", repStart);
assert.ok(repStart >= 0 && repEnd > repStart, "degradedReportText must exist in the bridge source");
const repJs = stripTypeScriptTypes(src.slice(repStart, repEnd).replace(/^export /, ""), { mode: "strip" });
const degradedReportText = new Function(`${repJs}; return degradedReportText;`)();

// The writer: path resolution (PI_CODING_AGENT_DIR / explicit override) and the size cap.
const wStart = src.indexOf("export function writeDegradedReport(");
const wEnd = src.indexOf("\n/**\n * Capture the live pi", wStart);
assert.ok(wStart >= 0 && wEnd > wStart, "writeDegradedReport must exist in the bridge source");
const pathStart = src.indexOf("function degradedReportPath(");
const pathEnd = src.indexOf("\n}", src.indexOf("join(agentDir(),", pathStart)) + 2;
const writerJs = stripTypeScriptTypes(
  src.slice(pathStart, pathEnd).replace(/^function degradedReportPath/, "function degradedReportPath")
  + "\nconst DEGRADED_REPORT_CAP = 256 * 1024;\n"
  + src.slice(wStart, wEnd).replace(/^export /, ""),
  { mode: "strip" },
);
const makeWriter = (deps) => new Function(
  "appendFileSync", "mkdirSync", "statSync", "writeFileSync", "agentDir", "join", "dirname", "console",
  `${writerJs}; return writeDegradedReport;`,
)(deps.appendFileSync, deps.mkdirSync, deps.statSync, deps.writeFileSync, deps.agentDir, deps.join, deps.dirname, { log() {} });

/** pi's shape: a class whose repaint methods read/mutate `this.session`. */
function fakeProto() {
  const proto = {
    rows: [],
    getAllQueuedMessages() {
      return { steering: [...this.rows], followUp: [] };
    },
    updatePendingMessagesDisplay(extra) {
      this.rows = ["painted", extra];
      return "painted:" + extra;
    },
  };
  return proto;
}

test("wrapped methods keep the original return value, receiver and arguments", () => {
  const proto = fakeProto();
  patchQueueCaptureMethods(proto, { onInstance() {}, onState() {} });
  const instance = Object.create(proto);
  instance.session = { getSteeringMessages: () => [], clearQueue: () => ({ steering: [], followUp: [] }) };
  assert.deepEqual(instance.getAllQueuedMessages(), { steering: [], followUp: [] });
  assert.equal(instance.updatePendingMessagesDisplay("x"), "painted:x");
  assert.deepEqual(instance.rows, ["painted", "x"], "the original body still ran on the real receiver");
});

test("a throwing original still throws the same error (we never swallow pi's behaviour)", () => {
  const proto = fakeProto();
  proto.updatePendingMessagesDisplay = function () { throw new Error("pi's own failure"); };
  patchQueueCaptureMethods(proto, { onInstance() {}, onState() {} });
  const instance = Object.create(proto);
  instance.session = { getSteeringMessages: () => [], clearQueue: () => ({ steering: [], followUp: [] }) };
  assert.throws(() => instance.updatePendingMessagesDisplay("x"), /pi's own failure/);
});

test("a failure in the capture itself never reaches pi", () => {
  const proto = fakeProto();
  patchQueueCaptureMethods(proto, {
    onInstance() { throw new Error("capture exploded"); },
    onState() { throw new Error("state exploded"); },
  });
  const instance = Object.create(proto);
  instance.session = { getSteeringMessages: () => [], clearQueue: () => ({ steering: [], followUp: [] }) };
  assert.doesNotThrow(() => instance.updatePendingMessagesDisplay("y"));
  assert.equal(instance.updatePendingMessagesDisplay("y"), "painted:y");
});

test("an instance without a session is passed through untouched", () => {
  const proto = fakeProto();
  const seen = [];
  patchQueueCaptureMethods(proto, { onInstance: (i) => seen.push(i), onState() {} });
  const instance = Object.create(proto);
  instance.updatePendingMessagesDisplay("z");
  assert.deepEqual(seen, [], "no session yet → nothing captured");
});

test("swapping the session on the same instance is reported (new / resume)", () => {
  const proto = fakeProto();
  const seen = [];
  patchQueueCaptureMethods(proto, { onInstance: (i) => seen.push(i.session.id), onState() {} });
  const instance = Object.create(proto);
  instance.session = { id: "a" };
  instance.updatePendingMessagesDisplay("1");
  instance.session = { id: "b" };
  instance.updatePendingMessagesDisplay("2");
  assert.deepEqual(seen, ["a", "b"], "the current session is read on every call, never pinned");
});

test("non-writable methods and already-wrapped prototypes are left alone", () => {
  const frozen = fakeProto();
  Object.defineProperty(frozen, "updatePendingMessagesDisplay", { writable: false, value: frozen.updatePendingMessagesDisplay });
  const r1 = patchQueueCaptureMethods(frozen, { onInstance() {}, onState() {} });
  assert.deepEqual(r1.skipped, ["updatePendingMessagesDisplay"]);
  assert.equal(frozen.__aitiQueueCapture, true, "the wrappable one is still installed");

  const again = patchQueueCaptureMethods(frozen, { onInstance() {}, onState() {} });
  assert.deepEqual(again.patched, [], "second load must not double-wrap");
});

test("a failing capture latches once instead of running on every repaint", () => {
  const proto = fakeProto();
  let attempts = 0;
  let states = [];
  patchQueueCaptureMethods(proto, {
    onInstance() { attempts += 1; throw new Error("boom"); },
    onState(s) { states.push(s); },
  });
  const instance = Object.create(proto);
  instance.session = { id: "x" };
  for (let i = 0; i < 5; i += 1) instance.updatePendingMessagesDisplay(String(i));
  assert.equal(attempts, 1, "the capture is attempted once, then latched off");
  assert.deepEqual(states, ["capture-error"]);
  assert.deepEqual(instance.rows, ["painted", "4"], "pi's own method kept running");
});

test("the degraded report names the state, the checks and the assumptions", () => {
  const text = degradedReportText({
    at: "2026-12-09T00:00:00.000Z",
    state: "no-mode",
    piVersion: "1.8.0",
    checks: { "package import (aliased)": "failed: boom", "bundle dir": "/x/dist/bundle", "patched methods": "none" },
    error: "InteractiveMode missing",
  });
  assert.match(text, /## 2026-12-09T00:00:00.000Z — queue capture no-mode/);
  assert.match(text, /- pi: 1\.8\.0/);
  assert.match(text, /- package import \(aliased\): failed: boom/);
  assert.match(text, /Assumptions this capture makes/);
  assert.match(text, /`InteractiveMode` is exported/);
  assert.match(text, /Error: InteractiveMode missing/);
  assert.match(text, /list-only while this lasts; pi itself is unaffected/);
});

test("the report lands in PI_CODING_AGENT_DIR, honours the explicit override, and restarts past the cap", () => {
  const files = new Map();
  const calls = { append: 0, truncate: 0 };
  const writer = makeWriter({
    appendFileSync: (path, text) => { calls.append += 1; files.set(path, (files.get(path) ?? "") + text); },
    mkdirSync: () => {},
    statSync: (path) => ({ size: (files.get(path) ?? "").length }),
    writeFileSync: (path, text) => { calls.truncate += 1; files.set(path, text); },
    agentDir: () => "/agent",
    join: (...parts) => parts.join("/"),
    dirname: (p) => p.replace(/\/[^/]*$/, ""),
  });

  writer("first entry\n");
  assert.equal(files.get("/agent/pi-web-bridge-degraded.md"), "first entry\n", "default location");

  process.env.PI_WEB_BRIDGE_DEGRADED_REPORT = "/tmp/explicit-report.md";
  try {
    writer("explicit\n");
    assert.ok(files.get("/tmp/explicit-report.md")?.includes("explicit"));
  } finally {
    delete process.env.PI_WEB_BRIDGE_DEGRADED_REPORT;
  }

  files.set("/agent/pi-web-bridge-degraded.md", "x".repeat(256 * 1024 + 1));
  writer("after cap\n");
  const rewritten = files.get("/agent/pi-web-bridge-degraded.md");
  assert.match(rewritten, /older entries dropped/, "past the cap the file restarts instead of growing forever");
  assert.match(rewritten, /after cap/);
  assert.ok(calls.truncate >= 1);
});
