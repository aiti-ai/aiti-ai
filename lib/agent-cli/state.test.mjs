import assert from "node:assert/strict";
import test from "node:test";
import { evaluateCliState } from "./state.ts";

const base = { managed: false, realPath: "/usr/bin/x", installedVersion: "1.2.2", latestVersion: "1.2.3" };

test("managed wins over everything else", () => {
  assert.deepEqual(evaluateCliState({ ...base, managed: true }), { state: "managed", behind: false });
});

test("missing executable, unreadable version and unknown release are distinct", () => {
  assert.deepEqual(evaluateCliState({ ...base, realPath: null }), { state: "not-installed", behind: false });
  assert.deepEqual(evaluateCliState({ ...base, installedVersion: null }), { state: "unreadable", behind: false });
  assert.deepEqual(evaluateCliState({ ...base, latestVersion: null }), { state: "unknown", behind: false });
});

test("behind is reported only when both versions compare", () => {
  assert.deepEqual(evaluateCliState(base), { state: "update-available", behind: true });
  assert.deepEqual(evaluateCliState({ ...base, installedVersion: "1.2.3" }), { state: "current", behind: false });
  assert.deepEqual(evaluateCliState({ ...base, installedVersion: "1.2.4" }), { state: "current", behind: false });
  assert.deepEqual(evaluateCliState({ ...base, installedVersion: "garbage" }), { state: "unreadable", behind: false });
  assert.deepEqual(evaluateCliState({ ...base, latestVersion: "garbage" }), { state: "unknown", behind: false });
});
