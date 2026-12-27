// Ollama adaptation: the OpenAI-compatible /models list carries ids only, so context length and
// capability flags must come from the native /api/version + /api/show. Enrichment is best effort,
// never overrides explicit fields, and never invents an output cap (Ollama has none).
import { createRequire } from "module";
import fs from "node:fs"; import path from "node:path"; import os from "node:os";
import { makeUpstream, Tester } from "../../../pi-plugins/pi-models-combo/test/util.mjs";

const require = createRequire(import.meta.url);
const wz = require("../core.cjs");
const { ok, finish } = Tester();

const SHOWS = {
  "minicpm-v4.6:1b": { model_info: { "qwen35.context_length": 262144 }, capabilities: ["tools", "thinking", "completion", "vision"] },
  "qwen2.5-coder:3b": { model_info: { "qwen2.context_length": 32768 }, capabilities: ["completion", "tools", "insert"] },
};
const mkOllama = (opts = {}) => {
  const hits = [];
  const p = makeUpstream((req, res) => {
    const url = String(req.url || "");
    hits.push(url);
    const json = (o) => { res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify(o)); };
    if (url === "/api/version") { if (opts.noVersion) { res.writeHead(404); return res.end("{}"); } return json({ version: "0.9.0" }); }
    if (url === "/v1/models" || url === "/models") return json({ object: "list", data: [{ id: "minicpm-v4.6:1b" }, { id: "qwen2.5-coder:3b" }] });
    if (url === "/api/show") {
      const body = JSON.parse(String(req.rawBody || "{}"));
      const m = SHOWS[body.model];
      if (!m) { res.writeHead(404); return res.end("{}"); }
      return json(m);
    }
    res.writeHead(404, { "content-type": "application/json" }); res.end("{}");
  });
  return { hits, p };
};

// ① discovery enriches an ids-only /models list with GGUF context length + capabilities
{
  const up = mkOllama();
  const server = await up.p;
  const base = `http://127.0.0.1:${server.address().port}`;
  const d = await wz.discoverModels({ baseUrl: base + "/v1", api: "openai-completions" });
  const byId = Object.fromEntries((d.models || []).map((m) => [m.id, m]));
  ok("① discover ok", d.ok === true && d.count === 2);
  ok("① minicpm ctx from GGUF metadata", byId["minicpm-v4.6:1b"].contextWindow === 262144, JSON.stringify(byId["minicpm-v4.6:1b"]));
  ok("① minicpm thinking+vision", byId["minicpm-v4.6:1b"].reasoning === true && byId["minicpm-v4.6:1b"].input.join(",") === "text,image");
  ok("① qwen ctx 32768, text-only, no reasoning", byId["qwen2.5-coder:3b"].contextWindow === 32768 && byId["qwen2.5-coder:3b"].reasoning === false && byId["qwen2.5-coder:3b"].input.join(",") === "text");
  ok("① no maxTokens invented", byId["minicpm-v4.6:1b"].maxTokens === undefined && byId["qwen2.5-coder:3b"].maxTokens === undefined);
  ok("① /api/show called once per model", up.hits.filter((h) => h === "/api/show").length === 2);
  server.close();
}

// ② non-Ollama endpoint: /api/version 404 → list unchanged, no /api/show, no error
{
  const up = mkOllama({ noVersion: true });
  const server = await up.p;
  const base = `http://127.0.0.1:${server.address().port}`;
  const d = await wz.discoverModels({ baseUrl: base + "/v1", api: "openai-completions" });
  ok("② still ok without the native API", d.ok === true && d.models.length === 2);
  ok("② no metadata invented", d.models.every((m) => m.contextWindow === undefined && m.reasoning === undefined && m.input === undefined));
  ok("② /api/show never called", !up.hits.includes("/api/show"));
  server.close();
}

// ③ upsertProvider enriches bare entries before the metadata chain, but explicit values win
{
  const up = mkOllama();
  const server = await up.p;
  const base = `http://127.0.0.1:${server.address().port}`;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wizard-ollama-"));
  const cfg = { modelsPath: path.join(dir, "models.json"), catalog: { autoRefresh: false }, ollama: { timeoutMs: 2000 } };
  const saved = await wz.upsertProvider(dir, cfg, { provider: "local", baseUrl: base + "/v1", api: "openai-completions", models: [{ id: "minicpm-v4.6:1b" }, { id: "qwen2.5-coder:3b", contextWindow: 4096 }] });
  const list = JSON.parse(fs.readFileSync(cfg.modelsPath, "utf8")).providers.local.models;
  const byId = Object.fromEntries(list.map((m) => [m.id, m]));
  ok("③ save ok", saved.ok === true, JSON.stringify(saved));
  ok("③ bare entry filled", byId["minicpm-v4.6:1b"].contextWindow === 262144 && byId["minicpm-v4.6:1b"].reasoning === true && byId["minicpm-v4.6:1b"].input.includes("image"), JSON.stringify(byId["minicpm-v4.6:1b"]));
  ok("③ explicit contextWindow wins", byId["qwen2.5-coder:3b"].contextWindow === 4096, JSON.stringify(byId["qwen2.5-coder:3b"]));
  ok("③ capabilities still merged", byId["qwen2.5-coder:3b"].reasoning === false && byId["qwen2.5-coder:3b"].input.join(",") === "text");
  server.close();
}

finish("ollama-meta");
