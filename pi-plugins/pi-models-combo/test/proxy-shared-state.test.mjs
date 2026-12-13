// proxy <-> shared-state integration: request rows carry decisions; remote
// cooldowns/penalties participate in slot selection; success clears penalties.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { ProxyServer } from "../src/proxy.ts";
import { setUsageLogFile } from "../src/usage-log.ts";
import {
  isRemotePenalized,
  refreshSharedStateNow,
  resetSharedStateForTests,
} from "../src/shared-state.ts";
import { freeP, makeUpstream, Tester } from "./util.mjs";

const { ok, finish } = Tester();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmc-pshared-"));
const logFile = path.join(tmp, "key-requests.jsonl");
process.env.PMC_USAGE_FILE = logFile;
delete process.env.PMC_SHARED_STATE;
setUsageLogFile(logFile);

const row = (o) => JSON.stringify(o) + "\n";
const clearLog = () => fs.writeFileSync(logFile, "");
const readRows = () => {
  try {
    return fs.readFileSync(logFile, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch { return []; }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- 429 row carries the shared cooldown fields ----------
{
  resetSharedStateForTests();
  clearLog();
  const up = await makeUpstream((_req, res) => {
    res.writeHead(429, { "retry-after": "20", "content-type": "application/json" });
    res.end('{"error":"rl"}');
  });
  const p = new ProxyServer({
    provider: "p429",
    upstream: `http://127.0.0.1:${up.address().port}`,
    apiKeys: [{ name: "k-a", key: "sk-a" }, { name: "k-b", key: "sk-b" }],
    port: await freeP(),
    authToken: "pmc-test-token",
    max429Retries: 0,
  });
  await p.start();
  await fetch(`http://127.0.0.1:${p.port}/x`, {
    method: "POST",
    body: "{}",
    headers: { authorization: "Bearer pmc-test-token" },
  }).then((r) => r.text());
  await sleep(30);
  p.stop(); up.close();
  const rl = readRows().filter((r) => r.status === 429);
  ok("429 row logged", rl.length >= 1, JSON.stringify(rl[0]));
  ok("429 row carries coolSlot/coolUntil/coolReason",
    rl.every((r) => typeof r.coolSlot === "string" && r.coolSlot.length > 0 &&
      Number.isFinite(r.coolUntil) && r.coolUntil > Date.now() - 1000 && r.coolReason === "ratelimit"),
    JSON.stringify(rl[0]));
}

// ---------- remote cooldown is skipped by slot selection ----------
{
  resetSharedStateForTests();
  clearLog();
  const until = Date.now() + 60_000;
  fs.writeFileSync(logFile, row({ ts: Date.now(), provider: "rem", key: "k-a", status: 429, coolSlot: "k-a", coolUntil: until, coolReason: "ratelimit" }));
  refreshSharedStateNow();
  const up = await makeUpstream((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ auth: req.headers.authorization || "" }));
  });
  const p = new ProxyServer({
    provider: "rem",
    upstream: `http://127.0.0.1:${up.address().port}`,
    apiKeys: [{ name: "k-a", key: "sk-a" }, { name: "k-b", key: "sk-b" }],
    port: await freeP(),
    authToken: "pmc-test-token",
    stickyKeys: false,
  });
  await p.start();
  const body = await fetch(`http://127.0.0.1:${p.port}/x`, {
    method: "POST",
    body: "{}",
    headers: { authorization: "Bearer pmc-test-token" },
  }).then((r) => r.json());
  ok("cooled slot is skipped", String(body.auth).includes("sk-b") && !String(body.auth).includes("sk-a"), JSON.stringify(body));
  const st = p.status();
  const a = st.entries.find((e) => e.name === "k-a");
  ok("remote cooldown shown in status", a?.cooldown && a.cooldown.shared === true && a.cooldown.secondsLeft > 0, JSON.stringify(a?.cooldown));
  p.stop(); up.close();
}

// ---------- remote timeout penalty affects effective weight ----------
{
  resetSharedStateForTests();
  clearLog();
  fs.writeFileSync(logFile, row({ ts: Date.now(), provider: "rp", key: "k1", combo: "m1", status: 504, penalty: "m1" }));
  refreshSharedStateNow();
  const p = new ProxyServer({
    provider: "rp",
    upstream: "http://127.0.0.1:9/v1",
    apiKeys: [
      { name: "k1", key: "sk-a", model: "m1", member: "m1", group: "g", weight: 10 },
      { name: "k2", key: "sk-b", model: "m2", member: "m2", group: "g", weight: 10 },
    ],
    port: await freeP(),
    authToken: "pmc-test-token",
  });
  const st = p.status();
  const m1 = st.entries.find((e) => e.member === "m1");
  const m2 = st.entries.find((e) => e.member === "m2");
  ok("remote penalty halves effective weight", m1?.effectiveWeight === 5 && m1?.timeoutPenalized === true, JSON.stringify(m1));
  ok("unpenalized member keeps weight", m2?.effectiveWeight === 10 && !m2?.timeoutPenalized, JSON.stringify(m2));
  p.stop();
}

// ---------- success clears a remote penalty and logs penaltyClear ----------
{
  resetSharedStateForTests();
  clearLog();
  fs.writeFileSync(logFile, row({ ts: Date.now(), provider: "rs", key: "k1", combo: "m1", status: 504, penalty: "m1" }));
  refreshSharedStateNow();
  const up = await makeUpstream((_req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } }));
  });
  const p = new ProxyServer({
    provider: "rs",
    upstream: `http://127.0.0.1:${up.address().port}`,
    apiKeys: [{ name: "k1", key: "sk-a", model: "m1", member: "m1", group: "g", weight: 10 }],
    port: await freeP(),
    authToken: "pmc-test-token",
  });
  await p.start();
  await fetch(`http://127.0.0.1:${p.port}/x`, {
    method: "POST",
    body: JSON.stringify({ model: "g", messages: [] }),
    headers: { authorization: "Bearer pmc-test-token", "content-type": "application/json" },
  }).then((r) => r.text());
  await sleep(60);
  p.stop(); up.close();
  const okRow = readRows().find((r) => r.status === 200 && r.penaltyClear);
  ok("success row carries penaltyClear", okRow?.penaltyClear === "m1", JSON.stringify(okRow));
  ok("remote penalty cleared locally", !isRemotePenalized("rs", "m1"));
}

// ---------- disabled: remote state ignored ----------
{
  process.env.PMC_SHARED_STATE = "0";
  resetSharedStateForTests();
  clearLog();
  fs.writeFileSync(logFile, row({ ts: Date.now(), provider: "rd", key: "k-a", status: 429, coolSlot: "k-a", coolUntil: Date.now() + 60_000 }));
  refreshSharedStateNow();
  const up = await makeUpstream((req, res) => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ auth: req.headers.authorization || "" }));
  });
  const p = new ProxyServer({
    provider: "rd",
    upstream: `http://127.0.0.1:${up.address().port}`,
    apiKeys: [{ name: "k-a", key: "sk-a" }, { name: "k-b", key: "sk-b" }],
    port: await freeP(),
    authToken: "pmc-test-token",
    stickyKeys: false,
  });
  await p.start();
  const body = await fetch(`http://127.0.0.1:${p.port}/x`, {
    method: "POST",
    body: "{}",
    headers: { authorization: "Bearer pmc-test-token" },
  }).then((r) => r.json());
  ok("PMC_SHARED_STATE=0 -> first slot selected", String(body.auth).includes("sk-a"), JSON.stringify(body));
  p.stop(); up.close();
  delete process.env.PMC_SHARED_STATE;
}

delete process.env.PMC_USAGE_FILE;
fs.rmSync(tmp, { recursive: true, force: true });

finish("proxy-shared-state");
