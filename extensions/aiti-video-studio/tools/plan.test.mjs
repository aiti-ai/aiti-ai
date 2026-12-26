import test from "node:test";
import assert from "node:assert/strict";
import { applyResolvedToScene } from "../server/plan.ts";
import { defaultScene, validateScene } from "../server/scene.ts";

test("resolved plan replaces dynamic steps and strips runtime markers", () => {
  const scene = defaultScene();
  scene.name = "Plan";
  scene.steps = [
    { action: "dynamic", module: "scripts/gen.mjs" },
    { action: "wait", ms: 100 },
  ];
  const next = applyResolvedToScene(scene, {
    resolvers: [{ index: 0, steps: [{ action: "wait", ms: 50, narration: "planned", origin: "dynamic", replay: "skip" }] }],
  });
  assert.deepEqual(next.steps.map((s) => s.action), ["wait", "wait"]);
  assert.equal(next.steps[0].narration, "planned");
  assert.equal(next.steps[0].origin, undefined);
  assert.equal(next.steps[0].replay, undefined);
  assert.deepEqual(validateScene(next).errors, []);
});

test("resolved plan rejects stale indexes", () => {
  const scene = defaultScene();
  scene.name = "Plan";
  scene.steps = [{ action: "wait", ms: 100 }];
  assert.throws(() => applyResolvedToScene(scene, { resolvers: [{ index: 0, steps: [{ action: "wait", ms: 50 }] }] }), /no longer dynamic/);
});

test("resolved plan freezes eager ctx.step steps before generated steps", () => {
  const scene = defaultScene();
  scene.name = "Plan Eager";
  scene.steps = [{ action: "dynamic", module: "scripts/gen.mjs" }];
  const next = applyResolvedToScene(scene, {
    resolvers: [{ index: 0, steps: [{ action: "wait", ms: 10 }] }],
    eager: [
      { resolverIndex: 0, step: { action: "goto", url: "http://example.com", origin: "dynamic", replay: "skip" } },
      { resolverIndex: 0, step: { action: "wait", ms: 5 } },
    ],
  });
  assert.deepEqual(next.steps.map((s) => s.action), ["goto", "wait", "wait"]);
  assert.equal(next.steps[0].replay, undefined);
  assert.deepEqual(validateScene(next).errors, []);
});
