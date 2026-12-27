/**
 * compose.test — SRT building + timestamp formatting.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { buildSrt, cleanSubtitleText, srtTime } from "../server/compose.ts";

test("srtTime formats ms → HH:MM:SS,mmm", () => {
  assert.equal(srtTime(0), "00:00:00,000");
  assert.equal(srtTime(350), "00:00:00,350");
  assert.equal(srtTime(61234), "00:01:01,234");
  assert.equal(srtTime(3600000 + 61000), "01:01:01,000");
  assert.equal(srtTime(-5), "00:00:00,000");
});

test("buildSrt emits numbered narration blocks only", () => {
  const rows = [
    { index: 0, action: "goto", tStart: 350, tEnd: 2100, narration: "欢迎", narrationDur: 1750 },
    { index: 1, action: "click", tStart: 2100, tEnd: 2600 }, // no narration → skipped
    { index: 2, action: "highlight", tStart: 2600, tEnd: 5000, narration: "注意\n这个面板", narrationDur: 1200 },
  ];
  const srt = buildSrt(rows);
  const blocks = srt.trim().split("\n\n");
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0], "1\n00:00:00,350 --> 00:00:02,100\n欢迎");
  assert.equal(blocks[1], "2\n00:00:02,600 --> 00:00:03,800\n注意 这个面板"); // newlines flattened
});

test("buildSrt drops zero/negative durations", () => {
  const srt = buildSrt([{ index: 0, action: "wait", tStart: 100, tEnd: 100, narration: "x", narrationDur: 0 }]);
  assert.equal(srt, "");
});

test("buildSrt stripTrailingPeriod: cue-final full stop is dropped, inner text kept", () => {
  const rows = [
    { index: 0, action: "goto", tStart: 0, tEnd: 1000, narration: "先打开 阿替 工作台。", narrationDur: 900 },
    { index: 1, action: "wait", tStart: 1000, tEnd: 2200, narration: "装好即用。免费模型较慢。", narrationDur: 1000 },
  ];
  const srt = buildSrt(rows, true);
  assert.ok(srt.includes("先打开 阿替 工作台\n"));
  assert.ok(srt.includes("装好即用。免费模型较慢\n"));
  assert.ok(!srt.includes("工作台。"));
  // default keeps the period
  assert.ok(buildSrt(rows).includes("先打开 阿替 工作台。"));
  // English: a lone final period goes, an ellipsis stays
  assert.equal(cleanSubtitleText("Open the page.", true), "Open the page");
  assert.equal(cleanSubtitleText("Wait...", true), "Wait...");
  assert.equal(cleanSubtitleText("Done!", true), "Done!");
  assert.equal(cleanSubtitleText("Open the page."), "Open the page.");
});

test("buildSrt empty input → empty string", () => {
  assert.equal(buildSrt([]), "");
});
