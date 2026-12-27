import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { synthNarration, setTtsServiceRegistry, probeLocalTts } from "../server/tts.ts";

const hasFfmpeg = (() => { try { execFileSync("ffmpeg", ["-version"], { stdio: "ignore" }); return true; } catch { return false; } })();

test("local TTS prefers the aiti-ai-speek backend service", { skip: !hasFfmpeg ? "needs ffmpeg" : false }, async () => {
  const root = mkdtempSync(join(tmpdir(), "vs-tts-service-"));
  try {
    const mp3 = join(root, "tone.mp3");
    execFileSync("ffmpeg", ["-y", "-loglevel", "error", "-f", "lavfi", "-i", "sine=frequency=440:duration=0.6", "-c:a", "libmp3lame", mp3], { stdio: "ignore" });
    const bytes = readFileSync(mp3);
    let synthesizeCalls = 0;
    const key = "a".repeat(64);
    setTtsServiceRegistry({
      get: (name) => name === "aiti-ai-speek.tts" ? {
        ensure: async () => ({ running: true }),
        synthesize: async () => { synthesizeCalls++; return { ok: true, items: [{ key, cached: true, ext: ".mp3", speakable: true }] }; },
        readCached: async (k) => k === key ? { buffer: bytes, ext: ".mp3", contentType: "audio/mpeg" } : null,
        voices: async () => ({ voices: [{ id: "hojo_zh_f_01", label: "Hojo F01" }] }),
        status: async () => ({ running: true, provider: "hojo-40m", baseUrl: "http://127.0.0.1:8768" }),
      } : undefined,
    });
    const out = join(root, "out.mp3");
    const r = await synthNarration("服务集成测试", {
      engine: "local", voice: "hojo_zh_f_01", cacheDir: join(root, "cache"), outPath: out,
    });
    assert.equal(r.engine, "local");
    assert.equal(r.cached, false);
    assert.ok(r.durMs > 0);
    assert.equal(synthesizeCalls, 1);
    assert.ok(existsSync(out) && readFileSync(out).length > 0);
    const probe = await probeLocalTts();
    assert.equal(probe.reachable, true);
    assert.equal(probe.voices?.[0]?.name, "hojo_zh_f_01");
  } finally {
    setTtsServiceRegistry(null);
    rmSync(root, { recursive: true, force: true });
  }
});
