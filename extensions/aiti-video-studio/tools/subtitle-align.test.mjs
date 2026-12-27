import test from "node:test";
import assert from "node:assert/strict";
import { alignSubtitlesWithAi, validateAlignedSegments } from "../server/subtitle-align.ts";

const ASR = [
  { id: "s1", startMs: 0, endMs: 1200, text: "轻轻的城市", source: "asr" },
  { id: "s2", startMs: 1500, endMs: 3000, text: "开始苏形", source: "asr" },
];

test("validateAlignedSegments accepts merged cues inside span", () => {
  const out = { segments: [{ from: ["s1", "s2"], text: "清晨的城市开始苏醒。", startMs: 0, endMs: 3000 }] };
  const v = validateAlignedSegments(out, ASR);
  assert.equal(v.ok, true);
  assert.equal(v.segments[0].text, "清晨的城市开始苏醒。");
});

test("validateAlignedSegments rejects times outside the span", () => {
  const out = { segments: [{ from: ["s1"], text: "x", startMs: 0, endMs: 5000 }] };
  assert.equal(validateAlignedSegments(out, ASR).ok, false);
});

test("validateAlignedSegments rejects unknown from ids and missing from", () => {
  assert.equal(validateAlignedSegments({ segments: [{ from: ["nope"], text: "x", startMs: 0, endMs: 500 }] }, ASR).ok, false);
  assert.equal(validateAlignedSegments({ segments: [{ text: "x", startMs: 0, endMs: 500 }] }, ASR).ok, false);
});

test("AI alignment applies a valid correction", async () => {
  const invoke = async ({ messages }) => {
    assert.match(messages[0].content, /Expected script/);
    return { text: JSON.stringify({ segments: [{ from: ["s1", "s2"], text: "清晨的城市开始苏醒。", startMs: 0, endMs: 3000 }], warnings: [] }) };
  };
  const r = await alignSubtitlesWithAi({ prompt: "city", expectedScript: ["清晨的城市开始苏醒。"], hotwords: ["城市"], asrSegments: ASR }, invoke);
  assert.equal(r.aligned, true);
  assert.equal(r.segments[0].text, "清晨的城市开始苏醒。");
});

test("AI alignment falls back to ASR on invalid output", async () => {
  const invoke = async () => ({ text: JSON.stringify({ segments: [{ from: ["s1"], text: "made up", startMs: 0, endMs: 99999 }] }) });
  const r = await alignSubtitlesWithAi({ prompt: "x", expectedScript: [], hotwords: [], asrSegments: ASR }, invoke);
  assert.equal(r.aligned, false);
  assert.deepEqual(r.segments, ASR);
  assert.ok(r.warnings.some((w) => /rejected/.test(w)));
});

test("AI alignment falls back when the model fails", async () => {
  const invoke = async () => { throw new Error("boom"); };
  const r = await alignSubtitlesWithAi({ prompt: "x", expectedScript: [], hotwords: [], asrSegments: ASR }, invoke);
  assert.equal(r.aligned, false);
  assert.deepEqual(r.segments, ASR);
});
