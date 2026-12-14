/**
 * Sidebar run-status wiring pins: per-row activity subscription, stage chip /
 * origin badge / pending hint in the row, and the fixed row height.
 *
 * Run: node --test client/tests/sidebar-run-status.test.mjs
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const row = await readFile(new URL("../src/sidebar/session-row.tsx", import.meta.url), "utf8");
const parts = await readFile(new URL("../src/sidebar/parts.tsx", import.meta.url), "utf8");
const store = await readFile(new URL("../src/store.ts", import.meta.url), "utf8");
const pure = await readFile(new URL("../src/running-activity.pure.ts", import.meta.url), "utf8");

test("store: per-row run view subscribes to the activity channel with a signature snapshot", () => {
  assert.match(store, /export function useSessionRunView\(id: string\)/);
  assert.match(store, /useSyncExternalStore\(subscribeActivity, \(\) => sessionRunSnapshot\(key\)\)/);
  assert.match(store, /export function sessionRunSnapshot\(id: string\): string/);
  // The row hook must not route activity through the global emit.
  const body = store.match(/export function useSessionRunView[\s\S]*?\n}/)?.[0] ?? "";
  assert.ok(body.length > 0);
  assert.doesNotMatch(body, /\bemit\(\)/);
});

test("pure: chip visibility / row attention / signature helpers exist", () => {
  assert.match(pure, /export function stageChipVisible\(/);
  assert.match(pure, /export function rowNeedsAttention\(/);
  assert.match(pure, /export function runViewSignature\(/);
});

test("parts: stage chip and origin badge are exported", () => {
  assert.match(parts, /export function RunStageChip\(/);
  assert.match(parts, /export function RunOriginBadge\(/);
  assert.match(parts, /data-sm-run-stage-chip=\{stage\}/);
  assert.match(parts, /data-sm-run-origin=\{origin\.key\}/);
  assert.match(parts, /className="sm-breathe"/);
});

test("row: uses the per-row view, renders chip/origin/pending, keeps the fixed height", () => {
  assert.match(row, /useSessionRunView\(session\.id\)/);
  assert.match(row, /<RunStageChip stage=\{stage\} tool=\{activity\?\.tool\} attention=\{attention\} \/>/);
  assert.match(row, /<RunOriginBadge origin=\{origin\} \/>/);
  assert.match(row, /data-sm-row-pending/);
  assert.match(row, /pendingHint\(activity\)/);
  assert.match(row, /queuedCount\(activity\)/);
  assert.match(row, /height: SESSION_LIST_ITEM_HEIGHT/);
});

test("row: no polling was introduced", () => {
  assert.doesNotMatch(row, /setInterval\(/);
  assert.doesNotMatch(row, /refreshRunActivity\(/);
});
