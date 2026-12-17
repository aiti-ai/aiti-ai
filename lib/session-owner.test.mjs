import assert from "node:assert/strict";
import test from "node:test";
import { isTuiOwnedState, isTuiOwnedAutoNameError, TUI_ATTACH_BACKEND } from "./session-owner.ts";

test("spawn wrapper (bridged: true) is NOT TUI-owned — auto-name stays available", () => {
  // Field report: core-hosted spawn sessions answered the TUI toast and lost auto-name.
  assert.equal(isTuiOwnedState({ bridged: true, backendSource: "aiti-pi-agent/spawn" }), false);
  assert.equal(
    isTuiOwnedState({ bridged: true, state: { backendSource: "aiti-pi-agent/spawn" } }),
    false,
  );
});

test("TUI attach backend is TUI-owned", () => {
  assert.equal(isTuiOwnedState({ bridged: true, backendSource: TUI_ATTACH_BACKEND }), true);
  assert.equal(isTuiOwnedState({ bridged: true, state: { backendSource: TUI_ATTACH_BACKEND } }), true);
});

test("bridged with an unknown backend keeps the conservative answer", () => {
  // Older host without backendSource: the auto-name route 409s, so degrade.
  assert.equal(isTuiOwnedState({ bridged: true }), true);
});

test("not bridged / no body / 409 bridge-unreachable code", () => {
  assert.equal(isTuiOwnedState({ bridged: false }), false);
  assert.equal(isTuiOwnedState({}), false);
  assert.equal(isTuiOwnedState(null), false);
  assert.equal(isTuiOwnedState({ code: "session_bridged_unreachable" }), true);
});

test("auto-name 409 detection: new code, legacy text, and non-errors", () => {
  assert.equal(
    isTuiOwnedAutoNameError(false, { error: "x", code: "session_bridged" }),
    true,
  );
  assert.equal(isTuiOwnedAutoNameError(false, { error: "session bridged; auto-name skipped" }), true);
  assert.equal(isTuiOwnedAutoNameError(false, { error: "model not found" }), false);
  assert.equal(isTuiOwnedAutoNameError(true, { title: "ok" }), false);
  assert.equal(isTuiOwnedAutoNameError(false, null), false);
});
