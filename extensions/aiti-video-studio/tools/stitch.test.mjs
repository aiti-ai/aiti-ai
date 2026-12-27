/**
 * stitch.test — concat-demuxer line building for jpeg-stitch frames.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildConcatLines, concatTotalSeconds } from "../server/stitch.ts";

const frame = (file, tsSec) => ({ file, tsSec });

test("concat lines: per-frame paint deltas + repeated last file", () => {
  const lines = buildConcatLines([frame("a.jpg", 10.0), frame("b.jpg", 10.1), frame("c.jpg", 10.4)], 30);
  assert.deepEqual(lines, [
    "file 'a.jpg'", "duration 0.100000",
    "file 'b.jpg'", "duration 0.300000",
    "file 'c.jpg'", "duration 0.200000", // average of the two deltas
    "file 'c.jpg'",
  ]);
});

test("concat lines: tail padding extends the final frame to cover the timeline", () => {
  // paint span 400ms + 2600ms extra hold → final frame duration 2.6s, total 3.0s
  const lines = buildConcatLines([frame("a.jpg", 5.0), frame("b.jpg", 5.4)], 30, 2600);
  const durations = lines.filter((l) => l.startsWith("duration ")).map((l) => Number(l.slice(9)));
  assert.equal(durations[1], 2.6);
  assert.equal(concatTotalSeconds([frame("a.jpg", 5.0), frame("b.jpg", 5.4)], 30, 2600), 0.4 + 2.6);
});

test("concat lines: single frame uses fps fallback and honours tail", () => {
  const lines = buildConcatLines([frame("only.jpg", 1)], 25, 4000);
  assert.deepEqual(lines, ["file 'only.jpg'", "duration 4.000000", "file 'only.jpg'"]);
});

test("concat lines: degenerate timestamps are clamped, never negative/NaN", () => {
  const lines = buildConcatLines([frame("a.jpg", 10), frame("b.jpg", 9), frame("c.jpg", 9)], 30);
  const durations = lines.filter((l) => l.startsWith("duration "));
  assert.equal(durations.length, 3);
  for (const d of durations) assert.ok(Number(d.slice(9)) > 0, d);
  assert.deepEqual(buildConcatLines([], 30), []);
});
