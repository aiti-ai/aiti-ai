import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const BASE = process.env.AITI_VIDEO_STUDIO_API || "http://127.0.0.1:30142/dev/api/extensions/aiti-video-studio";

async function reachable() {
  try { const r = await fetch(`${BASE}/ai/providers`, { signal: AbortSignal.timeout(10000) }); return r.ok; } catch { return false; }
}
async function json(path, init) {
  const r = await fetch(`${BASE}${path}`, init);
  const d = await r.json().catch(() => ({}));
  assert.ok(r.ok && d.ok !== false, `${path}: HTTP ${r.status} ${d.error || ""}`);
  return d;
}

test("registry API round-trips a provider set and lists models", { skip: !(await reachable()) ? `pi-web API not reachable: ${BASE}` : false, timeout: 90_000 }, async () => {
  const before = await json("/ai/providers");
  const original = before.registry?.providers || {};
  const probe = {
    ...original,
    regress_api_probe: {
      baseUrl: "https://example.test/v1",
      apiKeyVault: "vault:probe-key",
      timeoutMs: 45000,
      models: [
        { id: "probe-image", kind: "image", adapter: "mock" },
        { id: "probe-video", kind: "video", adapter: "mock" },
        { id: "ignored", kind: "nope" },
      ],
    },
  };
  try {
    const saved = await json("/ai/providers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providers: probe }),
    });
    // "vault:" prefix is stripped and the bad-kind model is dropped on write.
    assert.equal(saved.registry.providers.regress_api_probe.apiKeyVault, "probe-key");
    assert.equal(saved.registry.providers.regress_api_probe.models.length, 2);

    const models = await json("/ai/models?kind=image");
    const refs = models.models.map((m) => m.ref);
    assert.ok(refs.includes("regress_api_probe/probe-image"), refs.join(","));
    assert.ok(!refs.includes("regress_api_probe/probe-video"), "kind filter must exclude video");

    // A provider whose id is not an adapter and whose models omit `adapter`
    // cannot run: status must say so instead of silently hiding the entry.
    const withUnusable = { ...saved.registry.providers, unusable: { baseUrl: "https://x.test/v1", models: [{ id: "m1", kind: "image" }] } };
    const warned = await json("/ai/providers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providers: withUnusable }),
    });
    const skippedRefs = warned.status.skipped.map((x) => x.ref);
    assert.ok(skippedRefs.includes("unusable/m1"), skippedRefs.join(","));
    assert.match(warned.status.skipped.find((x) => x.ref === "unusable/m1").reason, /unknown adapter/);

    const all = await json("/ai/models");
    const video = all.models.find((m) => m.ref === "regress_api_probe/probe-video");
    assert.equal(video.kind, "video");
    assert.equal(video.adapter, "mock");

    // The file on disk is the same registry the API reports.
    const onDisk = JSON.parse(readFileSync(saved.status.path, "utf8"));
    assert.ok(onDisk.providers.regress_api_probe);
  } finally {
    await fetch(`${BASE}/ai/providers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providers: original }),
    }).catch(() => {});
  }
});

test("registry API rejects a payload without providers", { skip: !(await reachable()) ? `pi-web API not reachable: ${BASE}` : false, timeout: 30_000 }, async () => {
  const r = await fetch(`${BASE}/ai/providers`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ nope: true }),
  });
  assert.equal(r.status, 400);
  const d = await r.json();
  assert.equal(d.ok, false);
  assert.match(String(d.error), /providers/);
});

test("registry credential check returns booleans only", { skip: !(await reachable()) ? `pi-web API not reachable: ${BASE}` : false, timeout: 60_000 }, async () => {
  const before = await json("/ai/providers");
  const original = before.registry?.providers || {};
  try {
    await json("/ai/providers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providers: {
          ...original,
          anonymous_probe: { baseUrl: "https://example.test/prompt", models: [{ id: "img", kind: "image", adapter: "pollinations" }] },
          vault_probe: { baseUrl: "https://example.test/v1", apiKeyVault: "definitely-not-in-the-vault", models: [{ id: "img", kind: "image", adapter: "mock" }] },
        },
      }),
    });
    const d = await json("/ai/providers/check");
    const byProvider = new Map(d.credentials.map((r) => [r.provider, r]));

    // Anonymous providers are ready without a credential.
    assert.equal(byProvider.get("anonymous_probe").ready, true);
    assert.equal(byProvider.get("anonymous_probe").source, "none");

    // A dangling vault alias is reported, not silently accepted.
    const vaultProbe = byProvider.get("vault_probe");
    assert.equal(vaultProbe.source, "vault");
    assert.equal(vaultProbe.vaultAlias, "definitely-not-in-the-vault");
    assert.equal(vaultProbe.vaultPresent, false);
    assert.equal(vaultProbe.ready, false);
    assert.match(vaultProbe.notes.join(" "), /\/vault add definitely-not-in-the-vault/);

    // No row may carry a value-like field.
    for (const r of d.credentials) {
      assert.ok(!("value" in r) && !("apiKey" in r) && !("secret" in r), JSON.stringify(r).slice(0, 120));
    }
    assert.equal(typeof d.ready, "boolean");
  } finally {
    await fetch(`${BASE}/ai/providers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providers: original }),
    }).catch(() => {});
  }
});

test("host image models are listed alongside registry entries", { skip: !(await reachable()) ? `pi-web API not reachable: ${BASE}` : false, timeout: 60_000 }, async () => {
  const all = await json("/ai/models?kind=image");
  if (all.hostImage !== true) {
    // Host did not expose ctx.core.generateImages (older build): registry only.
    assert.ok(Array.isArray(all.models));
    return;
  }
  const core = all.models.filter((m) => m.source === "core");
  assert.ok(core.length > 0, "expected host (pi built-in) image models");
  for (const m of core) {
    assert.equal(m.adapter, "core");
    assert.match(m.ref, /^[^/]+\/.+/, m.ref);
    assert.equal(typeof m.available, "boolean");
  }
  // A registry entry with the same ref must win instead of being duplicated.
  const refs = all.models.map((m) => m.ref);
  assert.equal(refs.length, new Set(refs).size, "duplicate refs in /ai/models");
  // Video listings never include host models (no host video abstraction).
  const video = await json("/ai/models?kind=video");
  assert.equal(video.models.filter((m) => m.source === "core").length, 0);
});

test("vault alias suggestions are names only and never values", { skip: !(await reachable()) ? `pi-web API not reachable: ${BASE}` : false, timeout: 30_000 }, async () => {
  const r = await fetch(`${BASE}/ai/vault-aliases`);
  assert.ok(r.ok, `HTTP ${r.status}`);
  const d = await r.json();
  assert.equal(d.ok, true);
  assert.ok(Array.isArray(d.aliases));
  for (const a of d.aliases) {
    assert.equal(typeof a.alias, "string");
    assert.ok(!("value" in a) && !("secret" in a), JSON.stringify(a));
  }
});

test("saving a dangling vault alias returns a readiness warning", { skip: !(await reachable()) ? `pi-web API not reachable: ${BASE}` : false, timeout: 60_000 }, async () => {
  const before = await json("/ai/providers");
  const original = before.registry?.providers || {};
  try {
    const saved = await json("/ai/providers", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        providers: {
          ...original,
          dangling_probe: { baseUrl: "https://example.test/v1", apiKeyVault: "no-such-alias-xyz", models: [{ id: "m", kind: "image", adapter: "mock" }] },
        },
      }),
    });
    assert.ok(Array.isArray(saved.warnings), "expected warnings array");
    const warned = saved.warnings.find((w) => w.startsWith("dangling_probe:"));
    assert.ok(warned, saved.warnings.join(" | "));
    assert.match(warned, /vault add no-such-alias-xyz|\/vault add/);
  } finally {
    await fetch(`${BASE}/ai/providers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ providers: original }),
    }).catch(() => {});
  }
});
