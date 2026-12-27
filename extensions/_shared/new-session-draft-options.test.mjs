import assert from "node:assert/strict";
import test from "node:test";
import {
  NEW_SESSION_DETACH_KEY,
  applyNewSessionDraftOptionDelta,
  readNewSessionDetachPreference,
  resolveNewSessionDraftOptions,
  writeNewSessionDetachPreference,
} from "./new-session-draft-options.ts";

const LIVE = {
  model: { provider: "live", modelId: "m1", label: "Live" },
  thinkingLevel: "high",
  backend: "live-backend",
  toolPreset: "full",
  permissionMode: "auto",
};

test("unexplored draft inherits the live chat and the saved detach preference", () => {
  const resolved = resolveNewSessionDraftOptions(null, LIVE, true);
  assert.deepEqual(resolved.model, { provider: "live", modelId: "m1" });
  assert.equal(resolved.thinkingLevel, "high");
  assert.equal(resolved.backend, "live-backend");
  assert.equal(resolved.toolPreset, "full");
  assert.equal(resolved.permissionMode, "auto");
  assert.equal(resolved.detach, true);
});

test("explicit draft options win, including explicit auto/local/null values", () => {
  const draft = {
    optionsExplicit: true,
    choices: { model: null, thinkingLevel: null },
    backend: null,
    toolPreset: null,
    permissionMode: null,
    detach: false,
  };
  const resolved = resolveNewSessionDraftOptions(draft, LIVE, true);
  assert.equal(resolved.model, null);
  assert.equal(resolved.thinkingLevel, null);
  assert.equal(resolved.backend, null);
  assert.equal(resolved.toolPreset, null);
  assert.equal(resolved.permissionMode, null);
  assert.equal(resolved.detach, false);
});

test("the first edit materializes every effective value", () => {
  const patch = applyNewSessionDraftOptionDelta(null, LIVE, true, {
    model: { provider: "picked", modelId: "p2" },
  });
  assert.equal(patch.optionsExplicit, true);
  assert.deepEqual(patch.choices, {
    model: { provider: "picked", modelId: "p2" },
    thinkingLevel: "high",
  });
  assert.equal(patch.backend, "live-backend");
  assert.equal(patch.toolPreset, "full");
  assert.equal(patch.permissionMode, "auto");
  assert.equal(patch.detach, true);
});

test("later edits keep earlier explicit values and normalize auto", () => {
  const draft = {
    optionsExplicit: true,
    choices: { model: { provider: "picked", modelId: "p2" }, thinkingLevel: "high" },
    backend: "b1",
    toolPreset: "configured",
    permissionMode: null,
    detach: false,
  };
  const patch = applyNewSessionDraftOptionDelta(draft, LIVE, true, { thinkingLevel: "auto" });
  assert.deepEqual(patch.choices, {
    model: { provider: "picked", modelId: "p2" },
    thinkingLevel: null,
  });
  assert.equal(patch.backend, "b1");
  assert.equal(patch.detach, false);
});

test("detach preference round-trips and defaults on", () => {
  const store = new Map();
  const storage = {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => { store.set(key, value); },
  };
  assert.equal(readNewSessionDetachPreference(storage), true);
  writeNewSessionDetachPreference(false, storage);
  assert.equal(store.get(NEW_SESSION_DETACH_KEY), "0");
  assert.equal(readNewSessionDetachPreference(storage), false);
  writeNewSessionDetachPreference(true, storage);
  assert.equal(readNewSessionDetachPreference(storage), true);
});
