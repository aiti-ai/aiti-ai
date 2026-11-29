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
  // 682px panel - 320px drawer = 362px of rows → compact + no age column.
  const t = layout.layoutTiers(682, true);
  assert.equal(t.narrow, false);
  assert.equal(t.listW, 362);
  assert.equal(t.compact, true);
  assert.equal(t.tiny, true);
  // Wide enough after the drawer is subtracted: compact columns, age still shown.
  const wide = layout.layoutTiers(900, true);
  assert.equal(wide.listW, 580);
  assert.equal(wide.compact, false);
});

test("layoutTiers: phone panel is a full-cover sheet", () => {
  const t = layout.layoutTiers(390, true);
  assert.equal(t.narrow, true);
  assert.equal(t.listW, 390, "a sheet drawer must not subtract width from the list");
  assert.equal(t.compact, true);
  assert.equal(t.tiny, false);
});

test("layoutTiers: sheet breakpoint matches the float full-screen breakpoint", () => {
  assert.equal(layout.layoutTiers(640, true).narrow, true);
  assert.equal(layout.layoutTiers(641, true).narrow, false);
});

test("rowMetrics: compact rows fit the smallest supported panel", () => {
  const m = layout.rowMetrics(true, true);
  const compactFixed = 14 + 7 + m.nameMin + m.pid + m.cpu + m.mem + m.actions + m.gap * 6 + m.padX * 2;
  assert.ok(compactFixed <= 340, `compact row needs ${compactFixed}px, above the 340px panel floor`);
  // Compact columns must still hold a 7-digit pid and a 5-digit cpu percentage.
  assert.ok(m.pid >= 46);
  assert.ok(m.cpu >= 38);
});

test("rowMetrics: full rows expose every numeric column", () => {
  const m = layout.rowMetrics(false, false);
  assert.ok(m.pid > 0 && m.cpu > 0 && m.mem > 0 && m.etime > 0);
  assert.ok(m.etime > 0, "non-compact rows keep the age column");
});
