/**
 * session-owner.pure unit tests (node --test): TUI-bridge ownership detection.
 *
 * Field report regression: a spawn-hosted session (backendSource aiti-pi-agent/spawn)
 * answered `bridged: true` and the row menu refused auto-name with the TUI toast.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { isTuiOwnedState, isTuiOwnedAutoNameError, TUI_ATTACH_BACKEND } from "../src/session-owner.pure.ts";

test("spawn wrapper (bridged: true) is NOT TUI-owned", () => {
  assert.equal(isTuiOwnedState({ bridged: true, backendSource: "aiti-pi-agent/spawn" }), false);
  assert.equal(isTuiOwnedState({ bridged: true, state: { backendSource: "aiti-pi-agent/spawn" } }), false);
});

test("TUI attach backend is TUI-owned", () => {
  assert.equal(isTuiOwnedState({ bridged: true, backendSource: TUI_ATTACH_BACKEND }), true);
  assert.equal(isTuiOwnedState({ bridged: true, state: { backendSource: TUI_ATTACH_BACKEND } }), true);
});

test("bridged with unknown backend stays conservative; bridge-unreachable code counts", () => {
  assert.equal(isTuiOwnedState({ bridged: true }), true);
  assert.equal(isTuiOwnedState({ code: "session_bridged_unreachable" }), true);
});

test("idle / empty probes are not TUI-owned", () => {
  assert.equal(isTuiOwnedState({ bridged: false }), false);
  assert.equal(isTuiOwnedState({ running: true, state: { backendSource: "aiti-pi-agent/spawn" } }), false);
  assert.equal(isTuiOwnedState(null), false);
});

test("auto-name 409 detection: new code, legacy text, real failures", () => {
  assert.equal(isTuiOwnedAutoNameError(false, { code: "session_bridged", error: "x" }), true);
  assert.equal(isTuiOwnedAutoNameError(false, { error: "session bridged; auto-name skipped" }), true);
  assert.equal(isTuiOwnedAutoNameError(false, { error: "model not found" }), false);
  assert.equal(isTuiOwnedAutoNameError(true, { title: "ok" }), false);
});
