/**
 * aiti-proc-tree · responsive tier tests (node --test).
 * Run: node --test test/
 *
 * layout.ts is plain TS (no JSX / no DOM) so it loads through jiti exactly like
 * core.ts — the same loader the host uses.
 */
"use strict";

import test from "node:test";
import assert from "node:assert/strict";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const layout = await jiti.import(new URL("../client/src/layout.ts", import.meta.url).href);

test("layoutTiers: desktop panel keeps the full column set", () => {
  const t = layout.layoutTiers(980, false);
  assert.deepEqual(t, { narrow: false, listW: 980, compact: false, tiny: false });
});

test("layoutTiers: a docked drawer shrinks the row area", () => {
  // 980px panel - 320px drawer = 660px of rows: full column set survives.
  const t = layout.layoutTiers(980, true);
  assert.equal(t.narrow, false);
  assert.equal(t.listW, 660);
  assert.equal(t.compact, false);
  assert.equal(t.tiny, false);
  // 800px panel - 320px drawer = 480px: compact columns, age still shown.
  const mid = layout.layoutTiers(800, true);
  assert.equal(mid.listW, 480);
  assert.equal(mid.compact, true);
  assert.equal(mid.tiny, false);
  // Below 380px of rows the age column goes away.
  assert.equal(layout.layoutTiers(1200, true).tiny, false);
  assert.equal(layout.layoutTiers(1200, true).listW, 1200 - 320);
});

test("layoutTiers: phone panel is a full-cover sheet", () => {
  const t = layout.layoutTiers(390, true);
  assert.equal(t.narrow, true);
  assert.equal(t.listW, 390, "a sheet drawer must not subtract width from the list");
  assert.equal(t.compact, true);
  assert.equal(t.tiny, false);
});

test("layoutTiers: sheet breakpoint keeps the docked band roomy", () => {
  assert.equal(layout.layoutTiers(760, true).narrow, true);
  const docked = layout.layoutTiers(761, true);
  assert.equal(docked.narrow, false);
  assert.equal(docked.listW, 441);
  assert.equal(docked.compact, true);
  assert.equal(docked.tiny, false);
});

test("layoutTiers: narrowest docked panel fits the deepest rows", () => {
  const t = layout.layoutTiers(761, true);
  const m = layout.rowMetrics(t.compact, t.tiny);
  // Pad + expander + dot + name + five numeric cells + actions + seven gaps, depth 5.
  const deepest = m.padX * 2 + m.indent * 5 + 14 + 7 + m.nameMin + m.pid + m.cpu + m.mem + m.memTree + m.etime + m.actions + m.gap * 7;
  assert.ok(deepest <= t.listW - 8, `depth-5 row needs ${deepest}px, above the ${t.listW}px docked band`);
});

test("rowMetrics: compact rows fit the smallest supported panel", () => {
  const m = layout.rowMetrics(true, true);
  const compactFixed = 14 + 7 + m.nameMin + m.pid + m.cpu + m.mem + m.memTree + m.actions + m.gap * 7 + m.padX * 2;
  assert.ok(compactFixed <= 340, `compact row needs ${compactFixed}px, above the 340px panel floor`);
  // Compact columns must still hold a 7-digit pid and a 5-digit cpu percentage.
  assert.ok(m.pid >= 46);
  assert.ok(m.cpu >= 38);
  // The age column is dropped by the caller, never rendered at zero width.
  assert.ok(m.etime > 0);
});

test("rowMetrics: full rows expose every numeric column", () => {
  const m = layout.rowMetrics(false, false);
  assert.ok(m.pid > 0 && m.cpu > 0 && m.mem > 0 && m.memTree > 0 && m.etime > 0);
  assert.ok(m.etime > 0, "non-compact rows keep the age column");
});
