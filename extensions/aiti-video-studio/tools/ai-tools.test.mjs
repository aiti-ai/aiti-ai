import test from "node:test";
import assert from "node:assert/strict";
import {
  aiToolAllowed, aiToolCatalog, cdpMethodError, toolNumber, toolString, truncateResult,
} from "../runner/ai-tools.mjs";

test("read-only tools are always allowed; mutating tools follow the gate", () => {
  for (const n of ["page.snapshot", "page.info", "page.screenshot", "cdp.snapshot"]) {
    assert.equal(aiToolAllowed(n, { mutations: false }), true, n);
    assert.equal(aiToolAllowed(n, { mutations: true }), true, n);
  }
  for (const n of ["page.click", "page.type", "page.press", "page.waitFor"]) {
    assert.equal(aiToolAllowed(n, { mutations: false }), false, n);
    assert.equal(aiToolAllowed(n, { mutations: true }), true, n);
  }
  assert.equal(aiToolAllowed("cdp.send", { mutations: false }), true);
  assert.equal(aiToolAllowed("shell.exec", { mutations: true }), false);
  assert.equal(aiToolAllowed("fs.read", { mutations: true }), false);
  assert.equal(aiToolAllowed("page.evaluate", { mutations: true }), false);
});

test("desktop surface exposes desktop tools only", () => {
  assert.equal(aiToolAllowed("desktop.screenshot", { surface: "desktop" }), true);
  assert.equal(aiToolAllowed("desktop.click", { surface: "desktop", mutations: false }), false);
  assert.equal(aiToolAllowed("desktop.click", { surface: "desktop", mutations: true }), true);
  assert.equal(aiToolAllowed("page.snapshot", { surface: "desktop" }), false);
  assert.equal(aiToolAllowed("cdp.send", { surface: "desktop" }), false);
});

test("catalog reflects the mutation gate", () => {
  const ro = aiToolCatalog({ mutations: false }).map((t) => t.name);
  const rw = aiToolCatalog({ mutations: true }).map((t) => t.name);
  assert.ok(ro.includes("page.snapshot"));
  assert.ok(!ro.includes("page.click"));
  assert.ok(rw.includes("page.click"));
  const desk = aiToolCatalog({ surface: "desktop", mutations: true }).map((t) => t.name);
  assert.ok(desk.includes("desktop.click"));
  assert.ok(!desk.includes("page.click"));
});

test("CDP allowlist blocks dangerous domains and methods", () => {
  assert.equal(cdpMethodError("DOM.getDocument"), null);
  assert.equal(cdpMethodError("Page.getLayoutMetrics"), null);
  assert.equal(cdpMethodError("Page.captureScreenshot"), null);
  assert.match(cdpMethodError("Runtime.evaluate") || "", /not allowed/);
  assert.match(cdpMethodError("Page.navigate") || "", /not allowed/);
  assert.match(cdpMethodError("Browser.close") || "", /domain not allowed/);
  assert.match(cdpMethodError("Network.enable") || "", /domain not allowed/);
  assert.match(cdpMethodError("Target.createTarget") || "", /domain not allowed/);
  assert.match(cdpMethodError("DOM.somethingNew") || "", /not in allowlist/);
  assert.equal(cdpMethodError("DOM.somethingNew", { allowAny: true }), null);
  assert.match(cdpMethodError("") || "", /required/);
});

test("parameter clamps keep tool args inside the documented ranges", () => {
  assert.equal(toolNumber(undefined, 300, 0, 1000), 300);
  assert.equal(toolNumber("12", 0, 0, 10), 10);
  assert.equal(toolNumber(-5, 0, 0, 10), 0);
  assert.equal(toolNumber("abc", 7, 0, 10), 7);
  assert.equal(toolString("abcdef", 3), "abc");
  assert.equal(toolString(null, 10), "");
  assert.equal(toolString(12345, 3), "123");
});

test("truncateResult reports the truncation flag", () => {
  const small = truncateResult({ a: 1 }, 100);
  assert.equal(small.truncated, false);
  const big = truncateResult({ a: "x".repeat(500) }, 50);
  assert.equal(big.truncated, true);
  assert.equal(typeof big.value, "string");
});
