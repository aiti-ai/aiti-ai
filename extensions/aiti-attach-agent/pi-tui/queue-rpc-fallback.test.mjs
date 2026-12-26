/**
 * RPC-session fallback for the queue capture's session getter.
 *
 * Headless workers run `pi --mode rpc`: no InteractiveMode is ever built, so the
 * prototype repaint capture can never bind a live session and the queue panel
 * would stay list-only forever ("capture patched"). The getter must fall back to
 * the ui layer's bindExtensions capture (capturedSession()), which holds the very
 * same AgentSession class with the same queue surface. The TUI capture keeps
 * priority: an attached interactive session must never be shadowed by a stale rpc
 * reference.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-attach-agent/pi-tui/queue-rpc-fallback.test.mjs
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";

const src = readFileSync(new URL("./pi-web-bridge.ts", import.meta.url), "utf8");
const start = src.indexOf("function installQueueCapture(");
assert.ok(start >= 0, "installQueueCapture must exist in the bridge source");
const end = src.indexOf("\nexport default function (", start);
assert.ok(end > start, "installQueueCapture must be complete");
const js = stripTypeScriptTypes(src.slice(start, end), { mode: "strip" });

function loadInstallQueueCapture({ capturedSession }) {
  // External symbols the slice references. The node builtins and the degraded
  // report are inert stubs — the tests only exercise the getter, and every state
  // the ensure() probe can reach here must stay side-effect free.
  const sandbox = {
    capturedSession,
    patchQueueCaptureMethods: () => ({ patched: [], skipped: [] }),
    dirname: () => "/x",
    realpathSync: (p) => p,
    existsSync: () => false,
    join: (...p) => p.join("/"),
    readFile: async () => "",
    readFileSync: () => "",
    readdirSync: () => [],
    pathToFileURL: (p) => ({ href: `file://${p}` }),
    logDebug: () => {},
    degradedReportText: () => "",
    writeDegradedReport: () => {},
    process,
  };
  return new Function(...Object.keys(sandbox), `${js}; return installQueueCapture;`)(...Object.values(sandbox));
}

/** Mock provider, same surface TuiQueueProvider offers the bridge. */
function mockProvider() {
  const provider = {
    sessionGet: null,
    states: [],
    setSessionGetter(fn) { provider.sessionGet = fn; },
    setCaptureState(state) { provider.states.push(state); },
  };
  return provider;
}

const fakeSession = {
  getSteeringMessages: () => [],
  getFollowUpMessages: () => [],
  clearQueue: () => ({ steering: [], followUp: [] }),
};

test("with no InteractiveMode instance captured, the getter falls back to the rpc session", () => {
  const provider = mockProvider();
  loadInstallQueueCapture({ capturedSession: () => fakeSession })(provider);
  assert.equal(provider.sessionGet(), fakeSession);
});

test("the TUI capture keeps priority over the rpc fallback (structural guard)", () => {
  const provider = mockProvider();
  loadInstallQueueCapture({ capturedSession: () => fakeSession })(provider);
  // The instance box is still empty here, so the rpc fallback answered above; the
  // priority itself lives in the `if (inst?.session)` guard — pin it structurally
  // so a reorder cannot silently shadow an attached interactive session.
  assert.match(js, /if \(inst\?\.session\) return inst\.session/, "TUI capture must keep priority over the rpc fallback");
  // `as LiveSessionQueue | null` is stripped by the type stripper — match the bare call.
  assert.match(js, /const rpc = capturedSession\(\)/);
});

test("a null rpc reference yields null (queue stays list-only, no crash)", () => {
  const provider = mockProvider();
  loadInstallQueueCapture({ capturedSession: () => null })(provider);
  assert.equal(provider.sessionGet(), null);
});
