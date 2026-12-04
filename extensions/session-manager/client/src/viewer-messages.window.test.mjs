/**
 * viewer-messages.window.test.mjs — the archived / external viewer must render a windowed slice.
 *
 * Regression guard for the field report "opening a 2000-message archived session froze the
 * browser": the list used to mount every filtered row at once. The rendering shape now mirrors
 * the main chat window (one page mounted, sentinel grows it), so a source-level check keeps a
 * future edit from silently going back to a full mount.
 *
 * Run: node --experimental-strip-types --test client/src/viewer-messages.window.test.mjs
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const source = await readFile(new URL("./viewer-messages.tsx", import.meta.url), "utf8");

test("the message list renders the windowed slice from viewer-window.ts", () => {
  assert.match(source, /viewerWindow\(filtered\.length, visibleCount, searchMode\)/);
  assert.match(source, /win\.start \+ k/);
  assert.doesNotMatch(source, /filtered\.map\(/, "mounting every filtered row at once is the bug");
});

test("the window grows from a sentinel, mirroring the chat window", () => {
  assert.match(source, /new IntersectionObserver/, "no sentinel observer → older rows never load");
  assert.match(source, /setSentinelEl/, "the sentinel element must be tracked to observe it");
  assert.match(source, /nextVisibleCount/, "growth must widen the window by one page");
});

test("growing backwards keeps the reading position", () => {
  assert.match(source, /tailDistance\(el\.scrollHeight, el\.scrollTop\)/);
  assert.match(source, /restoreFromTail\(el\.scrollHeight, dist\)/);
});
