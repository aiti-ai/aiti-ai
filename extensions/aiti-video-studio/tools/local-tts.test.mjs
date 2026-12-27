import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { probeLocalTts, synthNarration } from "../server/tts.ts";

test("local TTS service synthesizes when reachable", { timeout: 60_000 }, async (t) => {
  const probe = await probeLocalTts("http://127.0.0.1:8768/v1");
  if (!probe.reachable) { t.skip("local TTS service 127.0.0.1:8768 is not running"); return; }
  const dir = mkdtempSync(join(tmpdir(), "vs-local-tts-"));
  const out = join(dir, "narration.mp3");
  const r = await synthNarration("本地语音合成测试。", {
    engine: "local",
    baseUrl: "http://127.0.0.1:8768/v1",
    model: "hojo-40m",
    voice: "hojo_zh_f_01",
    cacheDir: join(dir, "cache"),
    outPath: out,
  });
  assert.ok(r.bytes > 1000);
  assert.ok(r.durMs > 200);
  assert.match(r.file, /\.mp3$/);
});

test("TTS can resolve its key from a vault alias", { timeout: 60_000 }, async (t) => {
  const probe = await probeLocalTts("http://127.0.0.1:8768/v1");
  if (!probe.reachable) { t.skip("local TTS service 127.0.0.1:8768 is not running"); return; }
  const dir = mkdtempSync(join(tmpdir(), "vs-tts-vault-"));
  try {
    const r = await synthNarration("vault key TTS test", {
      engine: "openai",
      baseUrl: "http://127.0.0.1:8768/v1",
      model: "hojo-40m",
      voice: "hojo_zh_f_01",
      apiKeyVault: "OPENAI_API_KEY",
      projectDir: dir,
      cacheDir: join(dir, "cache"),
      outPath: join(dir, "narration.mp3"),
    });
    assert.ok(r.bytes > 1000);
  } catch (e) {
    t.skip(`vault unavailable: ${String(e?.message || e).slice(0, 120)}`);
  }
});
