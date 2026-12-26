// Shared TTS cache tests: video-studio reads/writes the speek cache dir with speek's own
// key formula (post-rewrite text), so one audio file serves both extensions and rule
// changes only re-synthesize the affected sentences.
import assert from "node:assert/strict";
import test from "node:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { rateToMult, speekEdgeKey } from "../server/tts.ts";

const here = dirname(fileURLToPath(import.meta.url));

test("rateToMult: percent strings map to speek playback multipliers (clamped 0.5..2)", () => {
  assert.equal(rateToMult("+0%"), 1);
  assert.equal(rateToMult("+25%"), 1.25);
  assert.equal(rateToMult("-5%"), 0.95);
  assert.equal(rateToMult("garbage"), 1);
  assert.equal(rateToMult("+900%"), 2); // clamp high
  assert.equal(rateToMult("-900%"), 0.5); // clamp low
});

test("speekEdgeKey matches the aiti-ai-speek synthEdge formula exactly", () => {
  // reference implementation copied from extensions/aiti-ai-speek/index.ts synthEdge
  const ref = (text, voice, rate) =>
    createHash("sha256").update(`edge|${voice}|${rate}|${String(text).trim()}`).digest("hex");
  const samples = [
    ["一行代码快速演示", "zh-CN-XiaoxiaoNeural", 1],
    ["山山系统一航代码", "zh-CN-YunxiNeural", 1.25],
    ["  padded text  ", "en-US-AriaNeural", 0.95], // trim applies
  ];
  for (const [text, voice, mult] of samples) {
    assert.equal(speekEdgeKey(text, voice, mult), ref(text, voice, mult), `${text}/${voice}/${mult}`);
  }
  // the key must be text-sensitive: post-rewrite text yields a different file
  assert.notEqual(speekEdgeKey("一行代码", "v", 1), speekEdgeKey("一航代码", "v", 1));
});

test("jobs wiring: edge/local/kokoro syntheses receive speekCacheDir", () => {
  const jobs = readFileSync(join(here, "..", "server", "jobs.ts"), "utf8");
  assert.ok(jobs.includes("speekCacheDir: CFG?.speekCacheDir,"), "ttsOptsFor passes speekCacheDir");
});
