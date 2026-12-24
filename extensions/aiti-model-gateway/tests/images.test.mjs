import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateImages, isSafeImageName } from "../server/images.ts";

test("image URLs carry no credentials in the query string", async () => {
  const dir = mkdtempSync(join(tmpdir(), "aiti-gateway-images-"));
  try {
    const payload = await generateImages({
      core: {
        generateImages: async () => ({
          ok: true,
          model: "test/image",
          images: [{ mimeType: "image/png", data: Buffer.from("png").toString("base64") }],
        }),
      },
      body: { prompt: "cat", response_format: "url" },
      stateDir: dir,
      publicBase: "http://127.0.0.1:30141/api/extensions/aiti-model-gateway",
      listModels: async () => [],
    });
    const url = String(payload.data[0].url);
    assert.ok(!url.includes("?"));
    assert.match(url, /\/files\/images\/[A-Za-z0-9_-]{32,}\.png$/);
    assert.equal(isSafeImageName("short.png"), false);
    assert.equal(isSafeImageName("..\/secret.png"), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
