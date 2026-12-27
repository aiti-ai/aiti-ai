/**
 * runner-expr.test — runner.mjs is importable without side effects and its
 * expression helpers behave identically to server/scene.ts (they must stay in sync).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { interpolate, evalWhen, lookupPath } from "../runner/runner.mjs";
import { interpolate as serverInterp, evalWhen as serverEvalWhen } from "../server/scene.ts";

test("runner module import is side-effect free (no --job)", () => {
  // reaching this point means importing runner.mjs neither ran main() nor exited
  assert.ok(true);
});

test("runner helpers match server semantics", () => {
  const scope = { target: { url: "https://e.com/" }, vars: { a: "x" } };
  const cases = [
    ["{{target.url}}p", scope],
    ["a{{vars.a}}b", scope],
    ["{{vars.zzz}}", scope],
  ];
  for (const [tpl, s] of cases) {
    assert.deepEqual(interpolate(tpl, s), serverInterp(tpl, s));
  }
  const whens = [
    ["vars.a", { a: 1 }],
    ["!vars.a", { a: 1 }],
    ["vars.b", {}],
    ["", {}],
  ];
  for (const [expr, vars] of whens) {
    assert.equal(evalWhen(expr, vars), serverEvalWhen(expr, vars));
  }
  assert.equal(lookupPath("x.y", { x: { y: 3 } }), 3);
});

test("stepHoldMs: minimum step, narration scale, post hold, elapsed clamp", async () => {
  const { stepHoldMs } = await import("../runner/runner.mjs");
  assert.equal(stepHoldMs({ minStepMs: 800, elapsedMs: 300 }), 500);
  assert.equal(stepHoldMs({ narrationDurMs: 2000, holdScale: 1.2, postMs: 200, minStepMs: 800, elapsedMs: 0 }), 2600);
  assert.equal(stepHoldMs({ preMs: 300, narrationDurMs: 1000, holdScale: 1, postMs: 100, minStepMs: 800, elapsedMs: 500 }), 900);
  assert.equal(stepHoldMs({ minStepMs: 500, elapsedMs: 2000 }), 0);
  assert.equal(stepHoldMs({}), 0);
});
