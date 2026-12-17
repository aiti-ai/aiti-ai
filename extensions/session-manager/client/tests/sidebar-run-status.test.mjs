/**
 * Sidebar run-status wiring pins: per-row activity subscription, stage chip /
 * origin badge / third run line, variable row height and windowed rendering.
 *
 * Run: node --experimental-strip-types --test client/tests/sidebar-run-status.test.mjs
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const row = await readFile(new URL("../src/sidebar/session-row.tsx", import.meta.url), "utf8");
const parts = await readFile(new URL("../src/sidebar/parts.tsx", import.meta.url), "utf8");
const store = await readFile(new URL("../src/store.ts", import.meta.url), "utf8");
const pure = await readFile(new URL("../src/running-activity.pure.ts", import.meta.url), "utf8");
const dock = await readFile(new URL("../src/sidebar-dock.tsx", import.meta.url), "utf8");
const sidebarPure = await import("../src/sidebar/pure.ts");

test("store: per-row run view subscribes to the activity channel with a signature snapshot", () => {
  assert.match(store, /export function useSessionRunView\(id: string\)/);
  assert.match(store, /useSyncExternalStore\(subscribeActivity, \(\) => sessionRunSnapshot\(key\)\)/);
  assert.match(store, /export function sessionRunSnapshot\(id: string\): string/);
  // The row hook must not route activity through the global emit.
  const body = store.match(/export function useSessionRunView[\s\S]*?\n}/)?.[0] ?? "";
  assert.ok(body.length > 0);
  assert.doesNotMatch(body, /\bemit\(\)/);
});

test("store: dock run-line hook keeps a compact signature", () => {
  assert.match(store, /export function useSessionRunLines\(ids: Iterable<string>\)/);
  const body = store.match(/export function useSessionRunLines[\s\S]*?\n}/)?.[0] ?? "";
  assert.ok(body.length > 0);
  assert.match(body, /runExtraLine\(store\.runActivity\.get\(id\)\)/);
  assert.doesNotMatch(body, /\bemit\(\)/);
});

test("pure: chip visibility / row attention / signature / extra line helpers exist", () => {
  for (const name of ["stageChipVisible", "rowNeedsAttention", "runViewSignature", "runExtraLine"]) {
    assert.match(pure, new RegExp(`export function ${name}\\(`), name);
  }
});

test("parts: stage chip and origin badge are exported", () => {
  assert.match(parts, /export function RunStageChip\(/);
  assert.match(parts, /export function RunOriginBadge\(/);
  assert.match(parts, /data-sm-run-stage-chip=\{stage\}/);
  assert.match(parts, /color: ensureReadability\(tone\.color\)/);
  assert.match(parts, /data-sm-run-origin=\{origin\.key\}/);
  assert.match(parts, /className="sm-breathe"/);
});

test("row: uses the per-row view, renders chip/origin/third line, height follows the line", () => {
  assert.match(row, /useSessionRunView\(session\.id\)/);
  assert.match(row, /<RunStageChip stage=\{stage\} tool=\{activity\?\.tool\} command=\{activity\?\.toolCommand\} attention=\{attention\} \/>/);
  assert.match(row, /<RunOriginBadge origin=\{origin\} \/>/);
  assert.match(row, /data-sm-row-line/);
  assert.match(row, /height: sessionRowHeight\(Boolean\(runLine\)\)/);
});

test("row: queued count chip matches the running-sessions dropdown", () => {
  assert.match(row, /queuedCount\(activity\)/);
  assert.match(row, /data-sm-row-queued=\{queued\}/);
  assert.match(row, /t\("sm\.queued"\)\.replace\("\{n\}", String\(queued\)\)/);
  assert.match(row, /\+\{queued\}<\/span>/);
});

test("dock: run lines drive per-row heights and prefix-sum windowing", () => {
  assert.match(dock, /const runLines = useSessionRunLines\(runningSessionIds\)/);
  assert.match(dock, /runLine=\{runLines\.get\(String\(row\.node\.session\.id\)\)\}/);
  assert.match(dock, /sessionRowHeight\(runLines\.has\(String\(row\.node\.session\.id\)\)\)/);
  assert.match(dock, /getVariableListIndices\(/);
  assert.match(dock, /top: offsets\[index\]/);
});

test("row: no polling was introduced", () => {
  assert.doesNotMatch(row, /setInterval\(/);
  assert.doesNotMatch(row, /refreshRunActivity\(/);
});

test("pure windowing: variable heights keep the scrolled row mounted", () => {
  assert.equal(sidebarPure.sessionRowHeight(false), 54);
  assert.equal(sidebarPure.sessionRowHeight(true), 72);
  const heights = Array.from({ length: 30 }, (_, i) => sidebarPure.sessionRowHeight(i % 7 === 0));
  const indices = sidebarPure.getVariableListIndices(heights, 10 * 54, 100);
  assert.ok(indices.includes(10), "row at the scroll offset must be rendered");
  assert.ok(!indices.includes(0), "far rows stay unmounted");
  assert.equal(new Set(indices).size, indices.length);
  const focused = sidebarPure.getVariableListIndices(heights, 10 * 54, 100, 0);
  assert.ok(focused.includes(0), "focused row is force-mounted");
});
