// Output-cap probing must use the same request field pi uses, and backfilled caps whose value is only
// an advertisement must stay inside what the provider already serves. Measured 2026-12 on the QwenAI
// Token Plan endpoint: `max_completion_tokens` above 393216 returns
// 400 "Range of max_completion_tokens should be [1, 393216]" while `max_tokens` accepts 900000, so a
// probe sending max_tokens reports a false "accepted" and the model then fails on its first prompt.
import { createRequire } from "module";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import { makeUpstream, Tester } from "../../../pi-plugins/pi-models-combo/test/util.mjs";

const require = createRequire(import.meta.url);
const wz = require("../core.cjs");
const { ok, finish } = Tester();

// Fake upstream mirroring the measured endpoint: validates max_completion_tokens only.
const mkCapUpstream = (cap) => {
  const bodies = [];
  const serverP = makeUpstream((req, res) => {
    const body = JSON.parse(String(req.rawBody || "{}"));
    bodies.push(body);
    if (Number(body.max_completion_tokens) > cap) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "invalid_parameter_error", message: `Range of max_completion_tokens should be [1, ${cap}]`, type: "invalid_request_error" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
  });
  return { bodies, serverP };
};

// -- (1) default field is max_completion_tokens, and the reject names the real cap --
{
  const up = mkCapUpstream(393216);
  const server = await up.serverP;
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await wz.probeModelCap({ provider: "ali-token-plan", baseUrl: base, api: "openai-completions", apiKey: "sk-x", model: "deepseek-v4.1-flash-1214", maxTokens: 524288 }, { timeoutMs: 8000 });
  ok("(1) probe sends max_completion_tokens", up.bodies.length > 0 && "max_completion_tokens" in up.bodies[0] && !("max_tokens" in up.bodies[0]), JSON.stringify(up.bodies[0]));
  ok("(1) rejection parsed down to 393216", r.ok === true && r.corrected === true && r.confirmedMaxTokens === 393216, `ok=${r.ok} corrected=${r.corrected} cap=${r.confirmedMaxTokens} detail=${r.detail}`);
  server.close();
}

// -- (2) compat.maxTokensField=max_tokens switches the probe to the field pi would send --
{
  const up = mkCapUpstream(393216);
  const server = await up.serverP;
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await wz.probeModelCap({ provider: "ali-token-plan", baseUrl: base, api: "openai-completions", apiKey: "sk-x", model: "deepseek-v4.1-flash", maxTokens: 524288, compat: { maxTokensField: "max_tokens" } }, { timeoutMs: 8000 });
  ok("(2) max_tokens field honored", up.bodies.length > 0 && "max_tokens" in up.bodies[0] && !("max_completion_tokens" in up.bodies[0]), JSON.stringify(up.bodies[0]));
  ok("(2) accepted there, no correction", r.ok === true && r.corrected === false && r.confirmedMaxTokens === 524288, `ok=${r.ok} corrected=${r.corrected}`);
  ok("(2) helper mirrors pi", wz.openAiMaxTokensField({ maxTokensField: "max_tokens" }) === "max_tokens" && wz.openAiMaxTokensField(undefined) === "max_completion_tokens");
  server.close();
}

// -- (3) an advertised cap above the provider's own ceiling is pulled down to that ceiling --
{
  const extra = { id: "deepseek-v4.1-flash-1214", meta: { contextWindow: 1048576, maxTokens: 943718, input: ["text", "image"], reasoning: true, cost: { input: 0.036, output: 0.5, cacheRead: 0.01, cacheWrite: 0 } }, source: "openrouter" };
  const data = { providers: { "ali-token-plan": { baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1", api: "openai-completions", models: [{ id: "deepseek-v4.1-flash", contextWindow: 1048576, maxTokens: 384000 }] } } };
  const r = wz.upsertProviderData(data, { provider: "ali-token-plan", baseUrl: "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1", api: "openai-completions", keepKey: true, models: [{ id: "deepseek-v4.1-flash-1214" }], extras: [extra] });
  const m = data.providers["ali-token-plan"].models.find((x) => x.id === "deepseek-v4.1-flash-1214");
  ok("(3) clamped to provider ceiling 384000", r.ok && m.maxTokens === 384000, JSON.stringify(m));
  ok("(3) flagged for live verification", Array.isArray(r.verifyCaps) && r.verifyCaps.includes("deepseek-v4.1-flash-1214"), JSON.stringify(r.verifyCaps));
}

// -- (4) with no comparable sibling the policy clamp still applies, and is still verified --
{
  const extra = { id: "deepseek-v4.1-flash-1214", meta: { contextWindow: 1048576, maxTokens: 943718, input: ["text", "image"], reasoning: true }, source: "openrouter" };
  const data = { providers: {} };
  const r = wz.upsertProviderData(data, { provider: "ali-token-plan", baseUrl: "https://example.test/v1", api: "openai-completions", models: [{ id: "deepseek-v4.1-flash-1214" }], extras: [extra] });
  const m = data.providers["ali-token-plan"].models[0];
  ok("(4) falls back to context/2 without siblings", r.ok && m.maxTokens === 524288, JSON.stringify(m));
  ok("(4) flagged for live verification", r.verifyCaps.includes("deepseek-v4.1-flash-1214"));
}

// -- (5) an authoritative catalog cap below context/2 is written as-is, nothing to verify --
{
  const store = { "ali-token-plan": { models: [{ id: "deepseek-v4.1-flash-1214", contextWindow: 1048576, maxTokens: 393216 }] } };
  const data = { providers: {} };
  const r = wz.upsertProviderData(data, { provider: "ali-token-plan", baseUrl: "https://example.test/v1", api: "openai-completions", models: [{ id: "deepseek-v4.1-flash-1214" }], store });
  const m = data.providers["ali-token-plan"].models[0];
  ok("(5) catalog cap kept", r.ok && m.maxTokens === 393216, JSON.stringify(m));
  ok("(5) no verification queued", Array.isArray(r.verifyCaps) && r.verifyCaps.length === 0, JSON.stringify(r.verifyCaps));
}

// -- (6) host detection: when compat is silent, pi-ai picks the field from the provider id / baseUrl; the probe must too --
// Fake Zhipu coding endpoint (measured 2026-12): validates max_tokens only and silently ignores max_completion_tokens,
// so a probe on the wrong field reports a false "accepted" while every real prompt fails with 400 code 1210.
{
  const bodies = [];
  const server = await makeUpstream((req, res) => {
    const body = JSON.parse(String(req.rawBody || "{}"));
    bodies.push(body);
    if (Number(body.max_tokens) > 131072) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { code: "1210", message: "max_tokens invalid: allowed range [1,131072]" } }));
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  // the entry the wizard writes for such a model: compat copied from a sibling, no maxTokensField
  const r = await wz.probeModelCap({ provider: "zai-coding-cn", baseUrl: base, api: "openai-completions", apiKey: "sk-x", model: "glm-5.4", maxTokens: 524288, compat: { requiresReasoningContentOnAssistantMessages: true } }, { timeoutMs: 8000 });
  ok("(6) probe sends max_tokens for a zai-coding-cn model without compat.maxTokensField", bodies.length > 0 && "max_tokens" in bodies[0] && !("max_completion_tokens" in bodies[0]), JSON.stringify(bodies[0]));
  ok("(6) rejection parsed down to 131072", r.ok === true && r.corrected === true && r.confirmedMaxTokens === 131072, `ok=${r.ok} corrected=${r.corrected} cap=${r.confirmedMaxTokens} detail=${r.detail}`);
  const r2 = await wz.probeModelCap({ provider: "zai-coding-cn", baseUrl: base, api: "openai-completions", apiKey: "sk-x", model: "glm-5.4", maxTokens: 131072 }, { timeoutMs: 8000 });
  ok("(6) the builtin cap 131072 is confirmed", r2.ok === true && r2.corrected === false && r2.confirmedMaxTokens === 131072, JSON.stringify(r2));
  ok("(6) neutral default without a ctx stays max_completion_tokens", wz.openAiMaxTokensField(undefined) === "max_completion_tokens");
  server.close();
}

// -- (7) the mirror agrees with pi-ai itself: completeSimple picks the same field for the same model, and the host --
//        table in pi-ai's own detectCompat() matches detectedMaxTokensField over a grid of provider ids × urls --
{
  const field = (provider, baseUrl) => wz.openAiMaxTokensField(undefined, { provider, baseUrl });
  let piAi = null;
  try { piAi = await import("@earendil-works/pi-ai/compat"); } catch { /* pi-ai is not resolvable from this install */ }
  if (piAi && typeof piAi.completeSimple === "function") {
    const mkModel = (provider, baseUrl) => ({ provider, id: "m", name: "m", api: "openai-completions", baseUrl, reasoning: false, input: ["text"], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 1000000, maxTokens: 524288 });
    for (const provider of ["zai-coding-cn", "deepseek", "ali-token-plan"]) {
      const bodies = [];
      const server = await makeUpstream((req, res) => {
        bodies.push(JSON.parse(String(req.rawBody || "{}")));
        res.writeHead(400, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: { message: "stop" } }));
      });
      const base = `http://127.0.0.1:${server.address().port}`;
      await piAi.completeSimple(mkModel(provider, base), { messages: [{ role: "user", content: "ping", timestamp: Date.now() }] }, { apiKey: "sk-x", maxTokens: 524288, maxRetries: 0, timeoutMs: 8000 }).catch(() => null);
      const sent = bodies.length ? Object.keys(bodies[0]).filter((k) => k === "max_tokens" || k === "max_completion_tokens") : [];
      ok(`(7) pi-ai sends ${field(provider, base)} for ${provider} — mirror agrees`, sent.length === 1 && sent[0] === field(provider, base), JSON.stringify(sent));
      server.close();
    }
  } else {
    console.log("  ⏭ (7) @earendil-works/pi-ai not resolvable here — behavioral cross-check skipped");
  }
  // Host table: evaluate pi-ai's own detectCompat() (pure function, no network) and compare.
  let detectCompat = null;
  try {
    const src = fs.readFileSync(fileURLToPath(import.meta.resolve("@earendil-works/pi-ai/api/openai-completions")), "utf8");
    const start = src.indexOf("function detectCompat(model) {");
    const end = src.indexOf("\nfunction getCompat(");
    if (start >= 0 && end > start) detectCompat = new Function(src.slice(start, end) + "\nreturn detectCompat;")();
  } catch { /* not installed */ }
  if (detectCompat) {
    const providers = ["zai", "zai-coding-cn", "together", "moonshotai", "moonshotai-cn", "deepseek", "cloudflare-ai-gateway", "nvidia", "ant-ling", "openai", "ali-token-plan", "custom-gw", ""];
    const urls = ["", "https://api.z.ai/api/paas/v4", "https://open.bigmodel.cn/api/coding/paas/v4", "https://OPEN.BIGMODEL.CN/api/coding/paas/v4", "https://API.Z.AI/api/paas/v4", "https://api.together.xyz/v1", "https://api.moonshot.cn/v1", "https://api.deepseek.com/v1", "https://gateway.ai.cloudflare.com/v1", "https://integrate.api.nvidia.com/v1", "https://api.ant-ling.com/v1", "https://chutes.ai/v1", "https://api.openai.com/v1", "https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1", "https://opencode.ai/zen/go/v1", "https://openrouter.ai/api/v1"];
    const mismatches = [];
    for (const provider of providers) for (const baseUrl of urls) {
      const expected = detectCompat({ provider, baseUrl }).maxTokensField;
      if (expected !== field(provider, baseUrl)) mismatches.push(`${provider}|${baseUrl}: pi=${expected} wizard=${field(provider, baseUrl)}`);
    }
    // an explicit compat.maxTokensField wins over detection, exactly like pi-ai's getCompat()
    if (detectCompat({ provider: "zai-coding-cn", baseUrl: "" }).maxTokensField === "max_tokens" && wz.openAiMaxTokensField({ maxTokensField: "max_completion_tokens" }, { provider: "zai-coding-cn", baseUrl: "" }) !== "max_completion_tokens") mismatches.push("explicit max_completion_tokens must beat detection");
    ok(`(7) detectedMaxTokensField matches pi-ai detectCompat over ${providers.length * urls.length} host combinations`, mismatches.length === 0, mismatches.join("; "));
  } else {
    console.log("  ⏭ (7) pi-ai detectCompat source not found — host-table cross-check skipped");
  }
}

// -- (8) probeTarget: the probe targets the endpoint pi uses for the entry (model-level override first) --
{
  const t1 = wz.probeTarget({ baseUrl: "https://p.example/v1/", api: "openai-completions" }, { baseUrl: "https://m.example/v1/", api: "anthropic-messages" });
  ok("(8) model-level baseUrl/api override wins, trailing slash stripped", JSON.stringify(t1) === JSON.stringify({ baseUrl: "https://m.example/v1", api: "anthropic-messages" }), JSON.stringify(t1));
  const t2 = wz.probeTarget({ baseUrl: "https://p.example/v1/", api: "" }, null);
  ok("(8) provider fallback + neutral api default", JSON.stringify(t2) === JSON.stringify({ baseUrl: "https://p.example/v1", api: "openai-completions" }), JSON.stringify(t2));
  const t3 = wz.probeTarget({}, {});
  ok("(8) nothing configured → empty baseUrl", JSON.stringify(t3) === JSON.stringify({ baseUrl: "", api: "openai-completions" }), JSON.stringify(t3));
}

finish("wizard probe-cap field");