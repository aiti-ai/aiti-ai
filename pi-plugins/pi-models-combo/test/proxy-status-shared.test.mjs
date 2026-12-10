// proxyStatus() merge: usage-log stats + pinned + statusMeta (shared-state wiring).
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL, fileURLToPath } from "node:url";

import { Tester } from "./util.mjs";

const SDK = process.env.PMC_SDK_DIST || "/home/pi/workspace/pi-prod/node_modules/@earendil-works/pi-coding-agent/dist/index.js";
const req = createRequire(SDK);
const JITI_MJS = process.env.PMC_JITI || (() => { try { return req.resolve("jiti/lib/jiti.mjs"); } catch { return ""; } })();
if (!fs.existsSync(SDK) || !JITI_MJS) {
  console.log(`[skip] needs pi SDK + jiti (PMC_SDK_DIST / PMC_JITI): SDK=${fs.existsSync(SDK)} jiti=${JITI_MJS || "unresolved"}`);
  process.exit(0);
}
const { createJiti } = await import(pathToFileURL(JITI_MJS).href);
const ENTRY = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.ts");

const { ok, finish } = Tester();
const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmc-status-shared-"));
process.env.PI_CODING_AGENT_DIR = dir;
delete process.env.PMC_USAGE_FILE;
delete process.env.PMC_SHARED_STATE;
delete process.env.PMC_USAGE_LOG;

const now = Date.now();
const month = `${new Date(now).getFullYear()}-${String(new Date(now).getMonth() + 1).padStart(2, "0")}`;
const usageDir = path.join(dir, "model-usage");
fs.mkdirSync(usageDir, { recursive: true });
const logFile = path.join(usageDir, `key-requests-${month}.jsonl`);
const row = (o) => JSON.stringify(o) + "\n";
const until = now + 60_000;
fs.writeFileSync(logFile, [
  row({ ts: now, provider: "dual", key: "k1", status: 200, client: "cliA", input: 10, output: 2 }),
  row({ ts: now + 1, provider: "dual", key: "k1", status: 429, client: "cliB", coolSlot: "k1", coolUntil: until, coolReason: "ratelimit" }),
  row({ ts: now + 2, provider: "组合组", key: "k1", combo: "srcA/ma", model: "fast", status: 200, client: "cliC" }),
  // Rows of a combo this process cannot build (member provider missing here).
  row({ ts: now + 3, provider: "ghost-combo", key: "missing/primary", combo: "missing/mx", model: "mx", status: 200, client: "cliD", input: 5, output: 1 }),
  row({ ts: now + 4, provider: "ghost-combo", key: "missing/primary", status: 429, client: "cliE" }),
].join(""));

const base = {
  dual: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "sk-REAL-1",
          apiKeys: [{ name: "k1", key: "sk-A" }, { name: "k2", key: "sk-B" }], models: [{ id: "m1" }] },
  single: { baseUrl: "http://127.0.0.1:9/v1", apiKey: "sk-one", models: [{ id: "s1" }] },
  srcA: { baseUrl: "http://127.0.0.1:9/v1", api: "openai-completions", apiKey: "sk-MEM-A", models: [{ id: "ma" }] },
  组合组: { name: "组合", combo: true, baseUrl: "http://combo.pmc.invalid/", api: "openai-completions",
          models: [{ id: "fast", combo: { members: [{ provider: "srcA", model: "ma" }, { provider: "dual", model: "m1" }] } }] },
  // Member provider is intentionally absent: this process can never build the combo, so the
  // panel must fall back to the shared usage log (cross-process view).
  "ghost-combo": { name: "幽灵组合", combo: true, baseUrl: "http://combo.pmc.invalid/", api: "openai-completions",
          models: [{ id: "g", combo: { members: [{ provider: "missing", model: "mx" }] } }] },
};
fs.writeFileSync(path.join(dir, "models.json"), JSON.stringify({ providers: base }, null, 2));
fs.writeFileSync(path.join(dir, "settings.json"), "{}");

const jiti = createJiti(import.meta.url, { moduleCache: false, alias: { "@earendil-works/pi-coding-agent": SDK } });
const ns = await jiti.import(ENTRY + "?t=status-shared-" + Date.now());
await ns.default({ registerProvider: () => {}, on: () => {} });
await new Promise((r) => setTimeout(r, 300));
// Combo proxies are lazy: build the combo group explicitly before asserting its slots.
ns.refreshProviderProxies("组合组");
await new Promise((r) => setTimeout(r, 300));

let arr = ns.proxyStatus();
const byPid = Object.fromEntries(arr.map((s) => [s.provider, s]));
ok("dual proxy built", byPid.dual?.built === true, JSON.stringify(arr.map((s) => s.provider)));

const g = globalThis;
ok("statusReady mounted", typeof g.__piModelsCombo?.statusReady === "function");
if (typeof g.__piModelsCombo?.statusReady === "function") await g.__piModelsCombo.statusReady();
arr = ns.proxyStatus();
const dual = Object.fromEntries(arr.map((s) => [s.provider, s])).dual;
const k1 = dual?.entries?.find((e) => e.name === "k1");
ok("usage-log stats merged", k1?.stats?.ok === 1 && k1?.stats?.err429 === 1 && k1?.stats?.tin === 10 && k1?.stats?.tout === 2, JSON.stringify(k1?.stats));
ok("statsSource=usage-log", k1?.statsSource === "usage-log");
ok("cross-process pinned counts distinct clients", k1?.pinned === 2 && k1?.pinnedLocal === 0, JSON.stringify({ pinned: k1?.pinned, local: k1?.pinnedLocal }));
ok("remote cooldown surfaced with shared flag", k1?.cooldown?.kind === "ratelimit" && k1?.cooldown?.shared === true && k1?.cooldown?.secondsLeft > 0, JSON.stringify(k1?.cooldown));

const combo = Object.fromEntries(arr.map((s) => [s.provider, s]))["组合组"];
const member = combo?.entries?.find((e) => e.member === "srcA/ma");
ok("combo member stats from log", member?.stats?.ok === 1 && member?.statsSource === "usage-log", JSON.stringify(member?.stats));

const meta = typeof g.__piModelsCombo?.statusMeta === "function" ? g.__piModelsCombo.statusMeta() : null;
ok("statusMeta reports shared state", meta?.shared?.enabled === true && meta?.shared?.coolEntries >= 1, JSON.stringify(meta?.shared));
ok("statusMeta reports usage files", Array.isArray(meta?.usage?.files) && meta.usage.files.some((f) => f.endsWith(".jsonl")), JSON.stringify(meta?.usage));

// Fallback: a slot with no log rows keeps in-memory stats.
const k2 = Object.fromEntries(ns.proxyStatus().map((s) => [s.provider, s])).dual?.entries?.find((e) => e.name === "k2");
ok("no log rows -> in-memory fallback", k2?.statsSource === "in-memory" && k2?.stats?.ok === 0, JSON.stringify({ source: k2?.statsSource, stats: k2?.stats }));

// Unbuilt combo: slots synthesized from the shared usage log (cross-process view).
const ghost = Object.fromEntries(ns.proxyStatus().map((s) => [s.provider, s]))["ghost-combo"];
const ghostMember = ghost?.entries?.find((e) => e.member === "missing/mx");
ok("unbuilt combo reported with configError", ghost?.built === false && typeof ghost?.configError === "string", JSON.stringify({ built: ghost?.built, err: ghost?.configError }));
ok("unbuilt combo flags cross-process slots", ghost?.crossProcess === true, JSON.stringify({ cross: ghost?.crossProcess, entries: ghost?.entries?.length }));
ok("unbuilt combo keeps per-member stats", ghostMember?.stats?.ok === 1 && ghostMember?.stats?.tin === 5 && ghostMember?.statsSource === "usage-log", JSON.stringify(ghostMember?.stats));
ok("unbuilt combo keeps key-only failure rows", (ghost?.entries ?? []).some((e) => !e.member && e.stats?.err429 === 1), JSON.stringify((ghost?.entries ?? []).map((e) => e.name)));

ns.stopAllRespect();
finish("proxy-status-shared");
