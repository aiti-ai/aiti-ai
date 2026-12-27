import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseSilenceSegments, splitScript, transcribeAudio } from "../server/asr.ts";

test("parseSilenceSegments splits speech around silences", () => {
  const segs = parseSilenceSegments("[x] silence_start: 0\n[x] silence_end: 0.4 | silence_duration: 0.4\n[x] silence_start: 1.6\n[x] silence_end: 2.2 | silence_duration: 0.6", 3.0);
  assert.deepEqual(segs, [
    { startMs: 400, endMs: 1600 },
    { startMs: 2200, endMs: 3000 },
  ]);
});

test("parseSilenceSegments returns one full segment when no silence", () => {
  assert.deepEqual(parseSilenceSegments("", 1.5), [{ startMs: 0, endMs: 1500 }]);
});

test("splitScript breaks on punctuation and pipes", () => {
  assert.deepEqual(splitScript("第一句。第二句|第三句"), ["第一句", "第二句", "第三句"]);
  assert.deepEqual(splitScript(""), []);
  assert.deepEqual(splitScript(undefined), []);
});

test("mock ASR uses ffmpeg duration + prompt, marked mock", async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-asr-mock-"));
  const wav = join(dir, "speech.wav");
  // 2.4s of tone + 0.6s silence + 1.2s of tone
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=2.4", "-f", "lavfi", "-i", "anullsrc=r=16000:cl=mono:d=0.6", "-f", "lavfi", "-i", "sine=frequency=660:duration=1.2", "-filter_complex", "[0:a][1:a][2:a]concat=n=3:v=0:a=1[out]", "-map", "[out]", "-ac", "1", "-ar", "16000", wav]);
  const r = await transcribeAudio({ audioFile: wav, prompt: "第一句。第二句" });
  assert.equal(r.mock, true);
  assert.equal(r.engine, "mock");
  assert.ok(r.durationMs >= 4000, `duration ${r.durationMs}`);
  assert.ok(r.segments.length >= 2, `segments ${r.segments.length}`);
  for (const s of r.segments) assert.equal(s.source, "mock");
  // prompt sentences feed the first segments
  assert.equal(r.segments[0].text, "第一句");
});

/** Real-speech fixture for venv tests: edge-tts synthesizes the expected sentence
 *  (SenseVoice needs actual speech; tone fixtures transcribe to empty text). Skips
 *  the test when edge-tts or synthesis is unavailable. */
function makeRealSpeechFixture(t, text = "本地语音合成测试") {
  let bin = "";
  try {
    bin = execFileSync("sh", ["-c", `command -v edge-tts || [ -x "${process.env.HOME || ""}/.local/bin/edge-tts" ] && { command -v edge-tts || echo "${process.env.HOME || ""}/.local/bin/edge-tts"; }`], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).split("\n")[0].trim();
  } catch { /* not found */ }
  if (!bin) { t.skip("edge-tts not available for the real-speech fixture"); return null; }
  const dir = mkdtempSync(join(tmpdir(), "vs-asr-fixture-"));
  const mp3 = join(dir, "speech.mp3");
  const wav = join(dir, "speech.wav");
  try {
    execFileSync(bin, ["--text", text, "--voice", "zh-CN-XiaoxiaoNeural", "--write-media", mp3], { timeout: 60_000, stdio: "ignore" });
  } catch (e) { t.skip(`edge-tts synthesis failed: ${String(e && e.message || e).slice(0, 120)}`); return null; }
  execFileSync("ffmpeg", ["-y", "-v", "error", "-i", mp3, "-ac", "1", "-ar", "16000", wav]);
  return wav;
}

test("local ASR transcribes with fsmn-vad timestamps", { timeout: 120_000 }, async (t) => {
  const home = process.env.HOME || "";
  const py = process.env.AITI_ASR_PYTHON || join(home, ".pi", "web", "data", "aiti-ai-input", "asr-venv", "bin", "python");
  if (!execFileSync("sh", ["-c", `[ -x "${py}" ] && echo yes`], { stdio: ["ignore", "pipe", "ignore"] }).toString().trim()) {
    t.skip(`local ASR venv not ready: ${py}`);
    return;
  }
  const wav = makeRealSpeechFixture(t);
  if (!wav) return;
  const r = await transcribeAudio({ audioFile: wav, mode: "local", prompt: "本地语音合成测试" });
  assert.equal(r.mock, false);
  assert.equal(r.engine, "sensevoice+fsmn-vad");
  assert.ok(r.segments.length >= 1);
  assert.match(r.segments[0].text, /本地语音合成测试/);
  assert.ok(r.segments[0].startMs >= 0 && r.segments[0].endMs > r.segments[0].startMs);
});

test("local ASR prefers the host asr service facade", { timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "vs-asr-svc-"));
  const wav = join(dir, "speech.wav");
  execFileSync("ffmpeg", ["-y", "-v", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=1.2", "-ac", "1", "-ar", "16000", wav]);
  let calls = 0;
  const service = {
    provider: () => ({ id: "xfyun", label: "test", ready: true }),
    transcribe: async ({ audio }) => { calls++; return { ok: true, text: "from service", provider: "xfyun" }; },
  };
  const r = await transcribeAudio({ audioFile: wav, mode: "local", service });
  assert.equal(r.mock, false);
  assert.equal(r.engine, "service:xfyun");
  assert.ok(calls >= 1);
  assert.ok(r.segments.every((x) => x.text === "from service" && x.source === "asr"));
});

test("local ASR falls back to the venv when the service fails", { timeout: 120_000 }, async (t) => {
  const home = process.env.HOME || "";
  const py = process.env.AITI_ASR_PYTHON || join(home, ".pi", "web", "data", "aiti-ai-input", "asr-venv", "bin", "python");
  try { execFileSync("sh", ["-c", `[ -x "${py}" ]`], { stdio: "ignore" }); } catch { t.skip(`local ASR venv not ready: ${py}`); return; }
  const wav = makeRealSpeechFixture(t);
  if (!wav) return;
  const service = { provider: () => ({ id: "broken", label: "broken", ready: true }), transcribe: async () => ({ ok: false, error: "boom" }) };
  const r = await transcribeAudio({ audioFile: wav, mode: "local", service, prompt: "本地语音合成测试" });
  assert.equal(r.engine, "sensevoice+fsmn-vad");
  assert.match(r.segments[0].text, /本地语音合成测试/);
});
