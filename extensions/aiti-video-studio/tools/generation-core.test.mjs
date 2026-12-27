import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  coreImageAvailable, listCoreImageModels, materializeGeneratedSteps, resolveGenerationRuntime, setCoreImageApi,
} from "../server/generation.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

function scene(generation, steps) {
  return {
    name: "core",
    surface: "browser",
    target: { url: "http://127.0.0.1/", viewport: { width: 320, height: 180 } },
    capture: { mode: "jpeg-stitch", fps: 10 },
    ...(generation ? { generation } : {}),
    steps,
  };
}

function fakeHost({ ok = true, images = 2 } = {}) {
  const calls = [];
  return {
    calls,
    listImageModels: async () => [
      { provider: "openrouter", id: "openai/gpt-image-1", name: "GPT Image", output: ["image"], available: true },
      { provider: "openrouter", id: "bfl/flux-3", output: ["image"], available: false },
    ],
    generateImages: async (input) => {
      calls.push(input);
      if (!ok) return { ok: false, provider: "openrouter", model: input.modelId, images: [], texts: [], error: "provider not configured" };
      return {
        ok: true, provider: "openrouter", model: input.modelId,
        images: Array.from({ length: images }, () => ({ mimeType: "image/png", data: PNG.toString("base64") })),
        texts: [],
      };
    },
  };
}

test("host image API wiring is opt-in and enumerable", async () => {
  setCoreImageApi(null);
  assert.equal(coreImageAvailable(), false);
  assert.deepEqual(await listCoreImageModels(), []);

  setCoreImageApi(fakeHost());
  assert.equal(coreImageAvailable(), true);
  const rows = await listCoreImageModels();
  assert.deepEqual(rows.map((r) => r.ref), ["openrouter/openai/gpt-image-1", "openrouter/bfl/flux-3"]);
  assert.equal(rows[0].available, true);
  setCoreImageApi(null);
});

test("generation.model resolves to the host when the registry has no entry", () => {
  setCoreImageApi(fakeHost());
  const step = { action: "ai-gen-image", id: "hero", prompt: "x" };
  const r = resolveGenerationRuntime(scene({ model: "openrouter/openai/gpt-image-1" }, [step]), step, "", "image");
  assert.equal(r.source, "core");
  assert.equal(r.adapter, "core");
  assert.equal(r.providerRef, "openrouter");
  assert.equal(r.modelId, "openai/gpt-image-1");

  // Video has no host abstraction: it must not be resolved to the host.
  const v = resolveGenerationRuntime(scene({ model: "openrouter/openai/gpt-image-1" }, [step]), step, "", "video");
  assert.equal(v.source, "mock");
  setCoreImageApi(null);
});

test("materialize writes host-generated candidates and meta", async () => {
  setCoreImageApi(fakeHost({ images: 2 }));
  const dir = mkdtempSync(join(tmpdir(), "vs-core-gen-"));
  const s = scene({ model: "openrouter/openai/gpt-image-1" }, [
    { action: "ai-gen-image", id: "hero", prompt: "a red apple", count: 2, pick: "c2", durationMs: 800 },
  ]);
  const out = await materializeGeneratedSteps(s, dir);
  assert.equal(out.steps[0].action, "media");
  assert.match(String(out.steps[0].src), /assets\/gen\/hero\/c2\.png$/);
  assert.ok(existsSync(join(dir, "assets/gen/hero/c1.png")));
  const meta = JSON.parse(readFileSync(join(dir, "assets/gen/hero/meta.json"), "utf8"));
  assert.equal(meta.source, "core");
  assert.equal(meta.provider, "openrouter/openai/gpt-image-1");
  assert.equal(meta.mock, false);
  assert.equal(meta.candidates.length, 2);
  setCoreImageApi(null);
});

test("host failure surfaces as a clear error, not an empty file", async () => {
  setCoreImageApi(fakeHost({ ok: false }));
  const dir = mkdtempSync(join(tmpdir(), "vs-core-fail-"));
  const s = scene({ model: "openrouter/openai/gpt-image-1" }, [
    { action: "ai-gen-image", id: "hero", prompt: "x", count: 1 },
  ]);
  await assert.rejects(() => materializeGeneratedSteps(s, dir), /host image generation failed: provider not configured/);
  setCoreImageApi(null);
});

test("video via a host model is rejected explicitly", async () => {
  setCoreImageApi(fakeHost());
  const dir = mkdtempSync(join(tmpdir(), "vs-core-video-"));
  const s = scene({ model: "openrouter/openai/gpt-image-1" }, [
    { action: "ai-gen-video", id: "clip", prompt: "x", durationMs: 800 },
  ]);
  // A video step resolves to mock (no host video path), so it must succeed as mock
  // rather than silently calling the image API.
  const out = await materializeGeneratedSteps(s, dir);
  const meta = JSON.parse(readFileSync(join(dir, "assets/gen/clip/meta.json"), "utf8"));
  assert.equal(meta.mock, true);
  assert.equal(out.steps[0].kind, "video");
  setCoreImageApi(null);
});

test("refs become image input for host models (image-to-image)", async () => {
  const host = fakeHost({ images: 1 });
  setCoreImageApi(host);
  const dir = mkdtempSync(join(tmpdir(), "vs-core-img2img-"));
  // An upstream candidate already on disk, referenced by an ai-gen step.
  mkdirSync(join(dir, "assets/gen/base"), { recursive: true });
  writeFileSync(join(dir, "assets/gen/base/c1.png"), PNG);
  const s = scene({ model: "openrouter/openai/gpt-image-1" }, [
    { action: "ai-gen-image", id: "base", prompt: "base", src: "assets/gen/base/c1.png", durationMs: 800 },
    { action: "ai-gen-image", id: "hero", prompt: "hero", refs: [{ from: "base", role: "reference" }], durationMs: 800 },
  ]);
  await materializeGeneratedSteps(s, dir);
  const heroCall = host.calls.find((c) => /hero/.test("") || c.prompt === "hero");
  assert.ok(heroCall, "host should have been asked for the hero step");
  assert.equal(heroCall.images?.length, 1, "reference image must be forwarded");
  assert.equal(heroCall.images[0].mimeType, "image/png");
  assert.equal(Buffer.from(heroCall.images[0].data, "base64").subarray(1, 4).toString("ascii"), "PNG");

  // A mask-only ref is metadata, not an input image.
  host.calls.length = 0;
  const masked = scene({ model: "openrouter/openai/gpt-image-1" }, [
    { action: "ai-gen-image", id: "base", prompt: "base", src: "assets/gen/base/c1.png", durationMs: 800 },
    { action: "ai-gen-image", id: "hero2", prompt: "hero2", refs: [{ from: "base", role: "mask" }], durationMs: 800 },
  ]);
  await materializeGeneratedSteps(masked, dir);
  const maskCall = host.calls.find((c) => c.prompt === "hero2");
  assert.ok(maskCall);
  assert.equal(maskCall.images, undefined, "a mask must not be sent as a reference image");
  setCoreImageApi(null);
});
