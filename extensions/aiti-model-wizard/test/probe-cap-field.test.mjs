// Output-cap probing must use the same request field pi uses, and backfilled caps whose value is only
// an advertisement must stay inside what the provider already serves. Measured 2026-12 on the QwenAI
// Token Plan endpoint: `max_completion_tokens` above 393216 returns
// 400 "Range of max_completion_tokens should be [1, 393216]" while `max_tokens` accepts 900000, so a
// probe sending max_tokens reports a false "accepted" and the model then fails on its first prompt.
import { createRequire } from "module";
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

finish("wizard probe-cap field");