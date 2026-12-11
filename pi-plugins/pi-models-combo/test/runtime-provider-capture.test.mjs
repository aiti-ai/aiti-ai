// Runtime provider capture regression test (cross-extension / session-less host).
//
// When a combo member's provider is registered at runtime by ANOTHER extension (npm free-model
// packages such as pi-bansos / pi-freeflow), the combo must resolve that member and lazily build
// its proxy. There used to be only two sources: this module's own pi.registerProvider hook (which
// only ever saw the combos it registers itself) and the modelRegistry captured on session_start.
// A host process that never starts a session (pi-web's server, where the model panel reads status)
// therefore always reported "member provider does not exist".
//
// This test reproduces that shape: (1) register an external provider on a real ModelRuntime (the
// same prototype path the SDK uses to flush pending extension registrations); (2) never fire a
// session event; (3) assert the combo resolves, builds lazily and forwards to the member upstream.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";

import { makeUpstream, Tester } from "./util.mjs";

const SDK = process.env.PMC_SDK_DIST || "/home/pi/workspace/pi-prod/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
const req = createRequire(SDK);
const JITI_MJS = process.env.PMC_JITI || (() => { try { return req.resolve("jiti/lib/jiti.mjs"); } catch { return ""; } })();
if (!fs.existsSync(SDK) || !JITI_MJS) {
  console.log(`[skip] needs the pi SDK + jiti (override with PMC_SDK_DIST / PMC_JITI): SDK=${fs.existsSync(SDK)} jiti=${JITI_MJS || "unresolved"}`);
  process.exit(0);
}
const { createJiti } = await import(pathToFileURL(JITI_MJS).href);
const { ModelRuntime } = await import(pathToFileURL(SDK).href);
const ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.ts");

const { ok, finish } = Tester();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmc-runtime-capture-"));
process.env.PI_CODING_AGENT_DIR = dir;
fs.writeFileSync(path.join(dir, "auth.json"), "{}");
fs.writeFileSync(path.join(dir, "settings.json"), "{}");
fs.writeFileSync(path.join(dir, "models-store.json"), "{}");

// Upstream of the external provider (stands in for bansos' own loopback proxy / gateway).
let hits = [];
const upstream = await makeUpstream((req2, res) => {
  hits.push({ auth: (req2.headers.authorization || "").replace(/^Bearer /, ""), model: (() => { try { return JSON.parse(req2.rawBody.toString()).model; } catch { return null; } })() });
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ id: "x", choices: [{ message: { role: "assistant", content: "pong" } }] }));
});
const upPort = upstream.address().port;

// models.json: one combo whose members all come from the runtime-registered provider (bansos shape).
const COMBO = "free-group";
const modelsPath = path.join(dir, "models.json");
fs.writeFileSync(modelsPath, JSON.stringify({
  providers: {
    [COMBO]: {
      name: COMBO, combo: true, baseUrl: "http://combo.pmc.invalid/", api: "openai-completions",
      models: [{ id: "agg", combo: { members: [{ provider: "bansos", model: "mimo-v2.6-flash", weight: 10 }] } }],
    },
  },
}, null, 2));

// Load the engine (its factory installs the ModelRuntime proto hook; no session events here).
const jiti = createJiti(import.meta.url, { moduleCache: false, alias: { "@earendil-works/pi-coding-agent": SDK } });
const ns = await jiti.import(ENTRY + `?t=rpc${Date.now()}`);
const mod = ns.default;
const fakePi = { modelRegistry: {}, registerProvider: () => {}, on: () => undefined, registerCommand: () => undefined };
await mod(fakePi);
await new Promise((r) => setTimeout(r, 200));

const state = globalThis.__piModelsCombo;
ok("precondition: state object mounted", !!state && typeof state.status === "function");

// Another extension registers a provider: real ModelRuntime instance -> prototype method (the SDK flush path).
const runtime = await ModelRuntime.create({
  authPath: path.join(dir, "auth.json"),
  modelsPath,
  modelsStorePath: path.join(dir, "models-store.json"),
});
runtime.registerProvider("bansos", {
  baseUrl: `http://127.0.0.1:${upPort}/v1`,
  apiKey: "placeholder",
  api: "openai-completions",
  models: [{ id: "mimo-v2.6-flash", name: "bansos mimo", api: "openai-completions", input: ["text"] }],
});
await new Promise((r) => setTimeout(r, 200));

const captured = void 0;
ok("1) external provider registration is captured (visible to getRuntimeProviders)", (() => {
  const map = globalThis.__piModelsComboRuntimeProviders;
  return map instanceof Map && map.has("bansos");
})(), `keys=${[...(globalThis.__piModelsComboRuntimeProviders?.keys?.() || [])].join(",")}`);

ok("2) status(): combo no longer reports a missing member provider", (() => {
  const row = (state.status() || []).find((r) => r.provider === COMBO);
  return !!row && !row.configError;
})(), JSON.stringify((state.status() || []).find((r) => r.provider === COMBO)?.configError ?? null));

// 3) refresh must build the combo proxy from runtime members (it used to read only its own map).
const refreshed = state.refresh(COMBO);
const e = state.proxies.get(COMBO);
ok("3) refresh builds the combo proxy", Array.isArray(refreshed) && refreshed.includes(COMBO) && !!e, `refreshed=${JSON.stringify(refreshed)}`);
if (e) {
  await e.started.catch(() => {});
  e.proxy.registerToken("tok-test");
  hits = [];
  const res = await fetch(`http://127.0.0.1:${e.proxy.port}/v1/chat/completions`, {
    method: "POST",
    headers: { authorization: "Bearer tok-test", "content-type": "application/json" },
    body: JSON.stringify({ model: "agg", messages: [] }),
  }).then((r) => r.text()).catch(() => null);
  ok("4) combo proxy forwards to the runtime member upstream", hits.length === 1 && hits[0].model === "mimo-v2.6-flash", JSON.stringify(hits));
  ok("5) upstream receives the member provider key", hits.length === 1 && hits[0].auth === "placeholder", JSON.stringify(hits));
} else {
  ok("4) combo proxy forwards to the runtime member upstream", false, "no proxy");
}

// 6) unregisterProvider removes the captured record (no dead config left behind).
runtime.unregisterProvider?.("bansos");
await new Promise((r) => setTimeout(r, 100));
ok("6) captured record removed after unregisterProvider", !(globalThis.__piModelsComboRuntimeProviders?.has?.("bansos") === true));

void captured;
upstream.close();
finish("runtime provider capture: cross-extension / session-less host");
