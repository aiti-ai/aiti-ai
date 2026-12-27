import test from "node:test";
import assert from "node:assert/strict";
import { dropNearBlackFrames } from "../server/stitch.ts";

const f = (file, bytes) => ({ file, tsSec: 0, bytes });

test("near-black frames are dropped, first/last and real frames kept", () => {
  const frames = [f("a.jpg", 2000), f("b.jpg", 900), f("c.jpg", 40000), f("d.jpg", 1200), f("e.jpg", 3000)];
  assert.deepEqual(dropNearBlackFrames(frames).map((x) => x.file), ["a.jpg", "c.jpg", "e.jpg"]);
});

test("frames without a byte size are kept; short runs are untouched", () => {
  const frames = [{ file: "x.jpg", tsSec: 0 }, f("y.jpg", 100)];
  assert.deepEqual(dropNearBlackFrames(frames).map((x) => x.file), ["x.jpg", "y.jpg"]);
  assert.equal(dropNearBlackFrames([f("a.jpg", 1), f("b.jpg", 1)]).length, 2);
});
