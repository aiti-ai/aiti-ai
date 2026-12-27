import assert from "node:assert/strict";
import test from "node:test";
import {
  DEFAULT_PACING, PACING_PRESETS, normalizePacingPreset, pacingForPreset, pacingPresetOf, pacingValues,
} from "../shared/pacing.ts";
import { defaultScene } from "../server/scene.ts";
import { sceneForTemplate } from "../server/templates.ts";

test("natural is the default and has unhurried action-only pacing", () => {
  assert.deepEqual(DEFAULT_PACING, PACING_PRESETS.natural);
  assert.ok(DEFAULT_PACING.preStepMs >= 200);
  assert.ok(DEFAULT_PACING.settleMs >= 200);
  assert.ok(DEFAULT_PACING.minStepMs >= 1500);
  assert.ok(DEFAULT_PACING.postStepMs >= 300);
  assert.ok(DEFAULT_PACING.holdScale > 1);
});

test("defaultScene writes the natural preset and validates", () => {
  const scene = defaultScene("demo");
  assert.deepEqual(scene.pacing, PACING_PRESETS.natural);
  assert.equal(scene.steps.at(-2).action, "wait");
});

test("sceneForTemplate honours a requested pacing preset", () => {
  assert.deepEqual(sceneForTemplate("t", "blank", undefined, "compact").pacing, PACING_PRESETS.compact);
  assert.deepEqual(sceneForTemplate("t", "tour", undefined, "relaxed").pacing, PACING_PRESETS.relaxed);
  assert.deepEqual(sceneForTemplate("t", "landing").pacing, PACING_PRESETS.natural);
});

test("preset detection handles defaults, presets and manual tweaks", () => {
  assert.equal(pacingPresetOf(undefined), "natural");
  assert.equal(pacingPresetOf(pacingForPreset("relaxed")), "relaxed");
  assert.equal(pacingPresetOf({ ...PACING_PRESETS.natural, minStepMs: 1234 }), "custom");
  assert.equal(pacingPresetOf(pacingValues({ minStepMs: 1600 })), "natural");
});

test("legacy UI aliases normalize", () => {
  assert.equal(normalizePacingPreset("normal"), "natural");
  assert.equal(normalizePacingPreset("tight"), "compact");
  assert.equal(normalizePacingPreset("nope"), "natural");
});
