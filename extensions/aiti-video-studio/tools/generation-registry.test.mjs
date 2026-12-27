import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  REGISTRY_FILE, findRegistryModel, listRegistryModels, readRegistry, registryPath, registryStatus, writeRegistry,
} from "../server/generation-registry.ts";

const dir = () => mkdtempSync(join(tmpdir(), "vs-gen-reg-"));

const sample = {
  version: 1,
  providers: {
    zhipu: {
      baseUrl: "https://open.bigmodel.cn/api/paas/v4",
      apiKeyVault: "zhipu-key",
      timeoutMs: 120000,
      models: [
        { id: "cogview-3-flash", kind: "image", name: "CogView 3 Flash" },
        { id: "cogvideox-flash", kind: "video", adapter: "zhipu" },
      ],
    },
    pollinations: {
      baseUrl: "https://image.pollinations.ai/prompt",
      models: [{ id: "flux", kind: "image" }],
    },
    bad: { models: [{ id: "no-kind" }, { id: "unknown-adapter", kind: "image", adapter: "nope" }] },
  },
};

test("registry: missing file reads as empty", () => {
  const d = dir();
  assert.deepEqual(readRegistry(d), { version: 1, providers: {} });
  assert.equal(registryStatus(d).exists, false);
});

test("registry: write then read round-trips and normalizes", () => {
  const d = dir();
  writeRegistry(d, sample);
  assert.ok(existsSync(registryPath(d)));
  assert.match(registryPath(d), new RegExp(`${REGISTRY_FILE}$`));
  const reg = readRegistry(d);
  assert.deepEqual(Object.keys(reg.providers).sort(), ["bad", "pollinations", "zhipu"]);
  assert.equal(reg.providers.zhipu.models.length, 2);
  assert.equal(reg.providers.zhipu.apiKeyVault, "zhipu-key");
  // Entries without a kind and unknown adapters are dropped, not carried through.
  assert.equal(reg.providers.bad.models.length, 0);
});

test("registry: findRegistryModel resolves provider/model with adapter default", () => {
  const d = dir();
  writeRegistry(d, sample);
  const img = findRegistryModel(d, "zhipu/cogview-3-flash", "image");
  assert.equal(img?.adapter, "zhipu");
  assert.equal(img?.kind, "image");
  assert.equal(img?.baseUrl, "https://open.bigmodel.cn/api/paas/v4");
  assert.equal(img?.apiKeyVault, "zhipu-key");
  assert.equal(img?.source, "registry");

  const vid = findRegistryModel(d, "zhipu/cogvideox-flash", "video");
  assert.equal(vid?.kind, "video");

  // Kind mismatch and unknown refs do not resolve.
  assert.equal(findRegistryModel(d, "zhipu/cogview-3-flash", "video"), null);
  assert.equal(findRegistryModel(d, "nope/model"), null);
  assert.equal(findRegistryModel(d, "no-slash"), null);
});

test("registry: listRegistryModels filters by kind", () => {
  const d = dir();
  writeRegistry(d, sample);
  const all = listRegistryModels(d);
  assert.deepEqual(all.map((r) => r.ref).sort(), [
    "pollinations/flux", "zhipu/cogvideox-flash", "zhipu/cogview-3-flash",
  ]);
  const vids = listRegistryModels(d, "video");
  assert.deepEqual(vids.map((r) => r.ref), ["zhipu/cogvideox-flash"]);
});

test("registry: mtime cache invalidates on external edit", async () => {
  const d = dir();
  writeRegistry(d, sample);
  assert.equal(listRegistryModels(d, "image").length, 2);
  const file = registryPath(d);
  const next = JSON.parse(readFileSync(file, "utf8"));
  next.providers.pollinations.models.push({ id: "flux-2", kind: "image" });
  // Bump mtime deterministically (same-ms writes would otherwise hit the cache key).
  writeFileSync(file, JSON.stringify(next, null, 2));
  const later = new Date(Date.now() + 2000);
  const fs = await import("node:fs");
  fs.utimesSync(file, later, later);
  assert.equal(listRegistryModels(d, "image").length, 3);
});

test("registry: malformed file reads as empty instead of throwing", () => {
  const d = dir();
  writeFileSync(registryPath(d), "{ not json");
  assert.deepEqual(readRegistry(d), { version: 1, providers: {} });
});
