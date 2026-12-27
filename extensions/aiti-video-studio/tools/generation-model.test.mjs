import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateImagesAsData, materializeGeneratedSteps, resolveGenerationRuntime } from "../server/generation.ts";
import { writeRegistry } from "../server/generation-registry.ts";

function scene(generation, steps) {
  return {
    name: "registry",
    surface: "browser",
    target: { url: "http://127.0.0.1/", viewport: { width: 320, height: 180 } },
    capture: { mode: "jpeg-stitch", fps: 10 },
    ...(generation ? { generation } : {}),
    steps,
  };
}

function withRegistry() {
  const root = mkdtempSync(join(tmpdir(), "vs-genmodel-"));
  const configDir = join(root, "config");
  const projectDir = join(root, "project");
  mkdirSync(projectDir, { recursive: true });
  writeRegistry(configDir, {
    version: 1,
    providers: {
      mock: { models: [{ id: "card", kind: "image", adapter: "mock" }] },
      pollinations: { baseUrl: "https://image.pollinations.ai/prompt", models: [{ id: "flux", kind: "image" }] },
      zhipu: {
        baseUrl: "https://open.bigmodel.cn/api/paas/v4",
        apiKeyEnv: "AITI_VS_TEST_KEY",
        models: [
          { id: "cogview-3-flash", kind: "image" },
          { id: "cogvideox-flash", kind: "video" },
        ],
      },
    },
  });
  return { root, configDir, projectDir };
}

test("generation.model resolves through the registry", () => {
  const { configDir } = withRegistry();
  const step = { action: "ai-gen-image", id: "hero", prompt: "x" };
  const r = resolveGenerationRuntime(scene({ model: "mock/card" }, [step]), step, configDir, "image");
  assert.equal(r.source, "registry");
  assert.equal(r.adapter, "mock");
  assert.equal(r.modelId, "card");
  const z = resolveGenerationRuntime(scene({ model: "zhipu/cogview-3-flash" }, [step]), step, configDir, "image");
  assert.equal(z.adapter, "zhipu");
  assert.equal(z.baseUrl, "https://open.bigmodel.cn/api/paas/v4");
  assert.equal(z.apiKeyEnv, "AITI_VS_TEST_KEY");
  // Kind mismatch refuses to resolve through the registry.
  const wrongKind = resolveGenerationRuntime(scene({ model: "zhipu/cogview-3-flash" }, [step]), step, configDir, "video");
  assert.equal(wrongKind.source, "mock");
  assert.match(wrongKind.warnings.join(" "), /not in the generation registry/);
});

test("generation.model overrides the legacy provider block", () => {
  const { configDir } = withRegistry();
  const step = { action: "ai-gen-image", id: "hero", prompt: "x" };
  const s = scene({ model: "mock/card", provider: "zhipu", baseUrl: "https://stale.example/v1", apiKeyEnv: "STALE" }, [step]);
  const r = resolveGenerationRuntime(s, step, configDir, "image");
  assert.equal(r.source, "registry");
  assert.equal(r.adapter, "mock");
  // The registry wins; the stale baseUrl must not leak into the run.
  assert.notEqual(r.baseUrl, "https://stale.example/v1");
});

test("unresolvable generation.model degrades to mock with a warning", () => {
  const { configDir } = withRegistry();
  const step = { action: "ai-gen-image", id: "hero", prompt: "x" };
  const r = resolveGenerationRuntime(scene({ model: "nope/missing" }, [step]), step, configDir, "image");
  assert.equal(r.source, "mock");
  assert.equal(r.adapter, "mock");
  assert.match(r.warnings.join(" "), /nope\/missing/);
});

test("legacy model id (no registry entry) keeps working as a passthrough", () => {
  const { configDir } = withRegistry();
  const step = { action: "ai-gen-image", id: "hero", prompt: "x" };
  const r = resolveGenerationRuntime(
    scene({ provider: "openai", baseUrl: "http://127.0.0.1:1/v1", model: "gpt-image-1", apiKeyEnv: "X" }, [step]),
    step, configDir, "image",
  );
  assert.equal(r.source, "scene");
  assert.equal(r.adapter, "openai");
  assert.equal(r.model, "gpt-image-1");
});

test("registry-driven materialization writes candidates and meta", async () => {
  const { configDir, projectDir } = withRegistry();
  const s = scene({ model: "mock/card" }, [{ action: "ai-gen-image", id: "hero", prompt: "blue", durationMs: 900, count: 2 }]);
  const out = await materializeGeneratedSteps(s, projectDir, { configDir });
  assert.equal(out.steps[0].action, "media");
  assert.match(String(out.steps[0].src), /assets\/gen\/hero\/c\d\.png$/);
  const meta = JSON.parse(readFileSync(join(projectDir, "assets/gen/hero/meta.json"), "utf8"));
  assert.equal(meta.mock, true);
  assert.equal(meta.candidates.length, 2);
});

test("generateImagesAsData returns every candidate as base64", async () => {
  const { configDir } = withRegistry();
  const s = scene({ model: "mock/card" }, []);
  const r = await generateImagesAsData({
    scene: s,
    step: { action: "ai-gen-image", id: "api", prompt: "two cards", count: 2 },
    projectDir: configDir,
    configDir,
  });
  assert.equal(r.ok, true, r.error);
  assert.equal(r.images.length, 2);
  for (const img of r.images) {
    assert.match(img.mimeType, /^image\//);
    assert.ok(img.data.length > 100);
    assert.equal(Buffer.from(img.data, "base64").subarray(1, 4).toString("ascii"), "PNG");
  }
});

test("generateImagesAsData reports failures without throwing", async () => {
  const { configDir } = withRegistry();
  const s = scene({ model: "zhipu/cogview-3-flash" }, []);
  const r = await generateImagesAsData({
    scene: s,
    step: { action: "ai-gen-image", id: "api", prompt: "x", count: 1 },
    projectDir: configDir,
    configDir,
  });
  assert.equal(r.ok, false);
  assert.match(String(r.error), /AITI_VS_TEST_KEY|vault|zhipu/i);
});

test("registry-driven video submit uses the registry adapter and credential alias", async () => {
  let seenAuth = "";
  let submitBody = null;
  const server = createServer((req, res) => {
    seenAuth = String(req.headers.authorization || "");
    let body = "";
    req.on("data", (d) => { body += d; });
    req.on("end", () => {
      submitBody = JSON.parse(body || "{}");
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "task-registry", task_status: "PROCESSING" }));
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const root = mkdtempSync(join(tmpdir(), "vs-genmodel-video-"));
  const configDir = join(root, "config");
  const projectDir = join(root, "project");
  mkdirSync(projectDir, { recursive: true });
  process.env.AITI_VS_TEST_KEY = "registry-key";
  writeRegistry(configDir, {
    version: 1,
    providers: {
      zhipu: {
        baseUrl: `http://127.0.0.1:${server.address().port}/api/paas/v4`,
        apiKeyEnv: "AITI_VS_TEST_KEY",
        models: [{ id: "cogvideox-flash", kind: "video" }],
      },
    },
  });
  try {
    const { submitZhipuVideo } = await import("../server/generation.ts");
    const s = scene({ model: "zhipu/cogvideox-flash" }, []);
    const step = { action: "ai-gen-video", id: "clip", prompt: "a cat" };
    const meta = await submitZhipuVideo(s, step, projectDir, { configDir });
    assert.equal(meta.taskId, "task-registry");
    assert.equal(meta.status, "PROCESSING");
    assert.equal(seenAuth, "Bearer registry-key");
    assert.equal(submitBody.model, "cogvideox-flash");
    const written = JSON.parse(readFileSync(join(projectDir, "assets/gen/clip/meta.json"), "utf8"));
    assert.equal(written.taskId, "task-registry");
  } finally {
    delete process.env.AITI_VS_TEST_KEY;
    server.close();
  }
});
