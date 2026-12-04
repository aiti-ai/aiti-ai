/**
 * Attach-flight timeout reporting (2026-11-29).
 *
 * The bound on attachIfBridged races the flight against a 15s/60s timer. The
 * timer used to stay armed after EVERY attach — success included — so a live
 * session got logged as "attach timeout ... serving the disk view" once per
 * view, minutes after the attach had already succeeded (prod: ~1.8k/24h, over
 * half its journal volume). The timer is now cleared the moment the race
 * settles; these tests pin both directions of that behavior.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const sessionIndex = await jiti.import("./index.ts");
const { registerProvider, removeProvider } = await jiti.import("./providers.ts");

const { attachIfBridged } = sessionIndex;

const FAKE_FILE = "/tmp/attach-timeout/session.jsonl";

function fakeHandle(id) {
  return {
    id,
    source: "attach-timeout-test",
    cwd: "",
    capabilities: {},
    alive: () => true,
    isAlive: () => true,
    isRunning: () => false,
    getModel: () => undefined,
    subscribe: () => () => {},
    dispose: async () => {},
  };
}

/** A provider that claims every file; createSession resolves fast. */
function registerFastFake(type) {
  registerProvider({
    type,
    label: `attach timeout fast ${type}`,
    attachOnly: true,
    ownsFile: () => true,
    async createSession() {
      return fakeHandle(`${type}-handle`);
    },
  });
  return type;
}

/** A provider whose createSession never settles — pins a genuinely pending flight. */
function registerHangingFake(type) {
  registerProvider({
    type,
    label: `attach timeout hang ${type}`,
    attachOnly: true,
    ownsFile: () => true,
    createSession() {
      return new Promise(() => {});
    },
  });
  return type;
}

test("a fast-settling attach never logs a timeout (the old timer fired after every attach)", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const error = t.mock.method(console, "error", () => {});
  const key = registerFastFake("attach-timeout-fast");
  try {
    const attached = await attachIfBridged(FAKE_FILE, { create: false });
    assert.ok(attached, "the fast flight settles through the claiming provider");
    // Past both timeout bounds (attach 15s / create 60s): the settled flight's
    // timer must have been cleared, not merely resolved past.
    t.mock.timers.tick(60_000);
    // Count only attach-timeout logs: the attach walk may emit unrelated
    // console.error lines in a bare environment (e.g. a provider probe that
    // cannot read its state), and those must not fail this assertion.
    const timeouts = () => error.mock.calls.filter((call) => /attach timeout/.test(String(call.arguments?.[0] ?? "")));
    assert.equal(
      timeouts().length,
      0,
      `a settled attach must not be reported as timed out: ${JSON.stringify(error.mock.calls.map((call) => String(call.arguments?.[0] ?? "").slice(0, 160)))}`,
    );
  } finally {
    removeProvider(key);
  }
});

test("a genuinely pending flight still times out to the disk view and logs exactly once", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const error = t.mock.method(console, "error", () => {});
  const key = registerHangingFake("attach-timeout-hang");
  try {
    const pending = attachIfBridged(FAKE_FILE, { create: false });
    t.mock.timers.tick(15_000);
    const attached = await pending;
    assert.equal(attached, undefined, "a timed-out attach degrades to the disk view");
    const timeoutCalls = error.mock.calls.filter((call) => /attach timeout/.test(String(call.arguments?.[0] ?? "")));
    assert.equal(timeoutCalls.length, 1, "exactly one timeout log per real timeout");
    assert.match(String(timeoutCalls[0].arguments[0]), /attach timeout/);
  } finally {
    removeProvider(key);
  }
});
