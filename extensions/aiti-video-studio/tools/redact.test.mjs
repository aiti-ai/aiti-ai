import assert from "node:assert/strict";
import test from "node:test";
import { buildRedactPlan, redactRulesForStep, isStepAlreadyExecuted } from "../runner/runner.mjs";
import { defaultScene, validateScene } from "../server/scene.ts";

test("redact rules validate selector/mode/limits", () => {
  const scene = defaultScene("x");
  scene.redact = [{ selector: "img.avatar", mode: "mosaic", blocks: 12 }, { selector: "video", mode: "cover" }];
  assert.deepEqual(validateScene(scene).errors, []);
  scene.redact = [{ selector: "", mode: "mosaic" }];
  assert.ok(validateScene(scene).errors.some((e) => e.includes("selector")));
  scene.redact = [{ selector: "img", mode: "nope" }];
  assert.ok(validateScene(scene).errors.some((e) => e.includes("mode")));
});

test("redact plan builds CSS fallback and canvas rules", () => {
  const plan = buildRedactPlan([
    { selector: "img.avatar", mode: "mosaic", blocks: 12, color: "#112233" },
    { selector: "video", mode: "blur", blur: 18 },
    { selector: "div.secret", mode: "cover" },
    { selector: "bad{selector}", mode: "mosaic" },
  ]);
  assert.match(plan.css, /img\.avatar\{filter:blur/);
  assert.match(plan.css, /video\{filter:blur\(18px\)/);
  assert.match(plan.css, /div\.secret\{filter:blur/);
  assert.equal(plan.canvas.length, 1);
  assert.equal(plan.canvas[0].selector, "img.avatar");
  assert.equal(plan.canvas[0].blocks, 12);
});

test("redact region is relative to the element and bounded", () => {
  const scene = defaultScene("region");
  scene.redact = [{ selector: "img.avatar", mode: "mosaic", region: { x: 0.1, y: 0.1, width: 0.4, height: 0.4, padding: 4 } }];
  assert.deepEqual(validateScene(scene).errors, []);
  scene.redact = [{ selector: "img.avatar", mode: "mosaic", region: { x: 0.8, y: 0, width: 0.4, height: 1 } }];
  assert.ok(validateScene(scene).errors.some((e) => e.includes("x+width")));
});

test("redact plan keeps partial regions separate from full-element CSS", () => {
  const plan = buildRedactPlan([
    { selector: "video#selfie", mode: "mosaic", blocks: 16, region: { x: 0.2, y: 0.2, width: 0.5, height: 0.5 } },
    { selector: "img.avatar", mode: "mosaic", blocks: 12 },
    { selector: ".name", mode: "blur", blur: 20, region: { x: 0, y: 0, width: 0.8, height: 0.2 } },
  ]);
  assert.equal(plan.canvas.length, 2);
  assert.equal(plan.overlay.length, 2); // region mosaic + region blur
  assert.match(plan.css, /img\.avatar\{filter:blur/);
  assert.match(plan.css, /:is\(video#selfie\)\{filter:blur/);
  assert.match(plan.css, /:is\(video#selfie\)\[data-vs-redact-ready\]\{filter:none/);
  assert.match(plan.css, /:is\(\.name\)\{filter:blur/);
});

test("step-scoped redaction: global + name filter + step.redact", () => {
  const scene = {
    redact: [
      { selector: "img.always", mode: "blur" },
      { selector: "img.checkout", mode: "mosaic", steps: ["Checkout"] },
      { selector: "img.payment", mode: "cover", steps: ["payment-step"] },
    ],
    steps: [],
  };
  const checkout = { action: "click", name: "Checkout", redact: [{ selector: "img.own", mode: "mosaic" }] };
  const other = { action: "wait", name: "Other" };
  assert.deepEqual(redactRulesForStep(scene, checkout).map((r) => r.selector), ["img.always", "img.checkout", "img.own"]);
  assert.deepEqual(redactRulesForStep(scene, other).map((r) => r.selector), ["img.always"]);
  assert.deepEqual(redactRulesForStep(scene, null).map((r) => r.selector), ["img.always"]);
});

test("scene/step redaction schema validates filters and step rules", () => {
  const scene = defaultScene("redact-scopes");
  scene.redact = [{ selector: "img", steps: ["Checkout"] }, { selector: "video", steps: [] }];
  const bad = validateScene(scene);
  assert.ok(bad.errors.some((e) => e.includes("steps: non-empty")));
  scene.redact = [{ selector: "img", steps: ["Checkout"] }];
  scene.steps[0].name = "Checkout";
  scene.steps[0].redact = [{ selector: "img.avatar", mode: "mosaic", region: { x: 0.1, y: 0.1, width: 0.4, height: 0.4 } }];
  const ok = validateScene(scene);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.scene.steps[0].redact.length, 1);
  scene.steps[0].redact = [{ selector: "" }];
  assert.ok(validateScene(scene).errors.some((e) => e.includes("steps[0].redact[0].selector")));
});

test("dynamic eager marker skips replay and validates", () => {
  assert.equal(isStepAlreadyExecuted({ executedDuringDemo: true, replay: "skip" }), true);
  assert.equal(isStepAlreadyExecuted({ replay: "skip" }), true);
  assert.equal(isStepAlreadyExecuted({ action: "wait" }), false);
  const scene = defaultScene("dynamic-marker");
  scene.steps[0] = { ...scene.steps[0], origin: "dynamic", executedDuringDemo: true, replay: "skip" };
  assert.deepEqual(validateScene(scene).errors, []);
  scene.steps[0].replay = "again";
  assert.ok(validateScene(scene).errors.some((e) => e.includes("replay")));
});
