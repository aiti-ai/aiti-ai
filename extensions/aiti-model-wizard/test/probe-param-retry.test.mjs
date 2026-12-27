// Probe sampling-param retry: a model that rejects temperature must not fail the key test.
// Measured 2026-12 on the QwenAI Token Plan "auto" router: HTTP 400 "auto does not support
// parameter(s): temperature; please remove them from your request".
import { createRequire } from "module";
import { makeUpstream, Tester } from "../../../pi-plugins/pi-models-combo/test/util.mjs";

const require = createRequire(import.meta.url);
const wz = require("../core.cjs");
const { ok, finish } = Tester();

const okBody = (res) => {
  res.writeHead(200, { "content-type": "application/json" });
  res.end(JSON.stringify({ choices: [{ message: { content: "ok" } }] }));
};

// Fake upstream: rejects any body carrying a temperature, accepts the same request without it.
const mkStrictUpstream = () => {
  const bodies = [];
  const serverP = makeUpstream((req, res) => {
    const body = JSON.parse(String(req.rawBody || "{}"));
    bodies.push(body);
    if ("temperature" in body) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: { message: `${body.model} does not support parameter(s): temperature; please remove them from your request` } }));
      return;
    }
    okBody(res);
  });
  return { bodies, serverP };
};

// ── ① testConnection: 400 naming temperature → retry without it → pass ──
{
  const up = mkStrictUpstream();
  const server = await up.serverP;
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await wz.testConnection({ baseUrl: base, api: "openai-completions", apiKey: "sk-sp-x", model: "auto" }, { timeoutMs: 8000 });
  ok("① retry without temperature passes", r.pass === true && r.status === 200, `status=${r.status} pass=${r.pass} detail=${r.detail}`);
  ok("① upstream saw 2 requests (with, then without temperature)", up.bodies.length === 2 && "temperature" in up.bodies[0] && !("temperature" in up.bodies[1]), `n=${up.bodies.length}`);
  ok("① retry keeps model + max_tokens", up.bodies[1].model === "auto" && !!up.bodies[1].max_tokens);
  server.close();
}

// ── ② probeModelCap: same strict model must confirm the cap, not report a refusal ──
{
  const up = mkStrictUpstream();
  const server = await up.serverP;
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await wz.probeModelCap({ provider: "ali-token-plan", baseUrl: base, api: "openai-completions", apiKey: "sk-sp-x", model: "auto", maxTokens: 65536 }, { timeoutMs: 8000 });
  ok("② cap probe passes after dropping temperature", r.ok === true && r.confirmedMaxTokens === 65536, `ok=${r.ok} detail=${r.detail}`);
  server.close();
}

// ── ③ unrelated 400 (not a parameter complaint) → single request, untouched ──
{
  let n = 0;
  const server = await makeUpstream((req, res) => {
    n++;
    res.writeHead(400, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: { message: "invalid model id" } }));
  });
  const base = `http://127.0.0.1:${server.address().port}`;
  const r = await wz.testConnection({ baseUrl: base, api: "openai-completions", apiKey: "sk-x", model: "auto" }, { timeoutMs: 8000 });
  ok("③ plain 400 stays one request", n === 1 && r.pass === false && String(r.detail).includes("invalid model id"), `n=${n} detail=${r.detail}`);
  server.close();
}

finish("wizard probe-param retry");