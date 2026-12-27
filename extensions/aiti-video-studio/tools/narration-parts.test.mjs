import test from "node:test";
import assert from "node:assert/strict";
import { splitNarrationParts } from "../server/jobs.ts";

test("splitNarrationParts breaks on punctuation and pipes", () => {
  assert.deepEqual(splitNarrationParts("第一句。第二句！第三句"), ["第一句", "第二句", "第三句"]);
  assert.deepEqual(splitNarrationParts("A|B"), ["A", "B"]);
  assert.deepEqual(splitNarrationParts("无标点单句"), ["无标点单句"]);
  assert.deepEqual(splitNarrationParts(""), []);
});
