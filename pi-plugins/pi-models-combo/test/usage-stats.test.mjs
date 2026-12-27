// usage-stats: cross-process aggregation of the shared key-requests log.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  readUsageStats,
  recentClientCount,
  refreshUsageStats,
  resetUsageStatsForTests,
  usageStatsMeta,
} from "../src/usage-stats.ts";
import { Tester } from "./util.mjs";

const { ok, finish } = Tester();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmc-ustats-"));
const logFile = path.join(tmp, "key-requests.jsonl");

process.env.PMC_USAGE_FILE = logFile;
delete process.env.PMC_USAGE_LOG;

const row = (o) => JSON.stringify(o) + "\n";
const write = (lines) => fs.writeFileSync(logFile, lines.join(""));

const slotOf = (m, provider, slot) => m.get(`${provider}\u0000${slot}`);

// ---------- aggregate + skip non-request rows + token mapping ----------
{
  resetUsageStatsForTests();
  write([
    row({ ts: 1000, provider: "p", key: "k1", combo: "m1", status: 200, client: "c1", input: 10, output: 5, cacheRead: 2, cacheWrite: 1 }),
    row({ ts: 2000, provider: "p", key: "k1", combo: "m1", status: 429, client: "c2" }),
    row({ ts: 1500, provider: "p2", key: "k1", status: 200, client: "c3" }),
    row({ ts: 2500, type: "client", client: "c1", pid: 1 }),
    row({ ts: 2600, type: "session", client: "c1", sessionId: "s1" }),
    row({ ts: 2700, provider: "p", key: "", status: 200, switch: { from: "a", to: "b", reason: "ttl" } }),
    "not json\n",
    "\n",
  ]);
  await refreshUsageStats();
  const m = readUsageStats();
  const u = slotOf(m, "p", "m1");
  ok("combo slot aggregated (combo wins over key)", !!u, JSON.stringify([...m.keys()]));
  ok("ok/429 buckets", u && u.stats.ok === 1 && u.stats.err429 === 1, JSON.stringify(u?.stats));
  ok("token mapping", u && u.stats.tin === 10 && u.stats.tout === 5 && u.stats.tcr === 2 && u.stats.tcw === 1, JSON.stringify(u?.stats));
  ok("lastUsedAt/lastStatus follow newest ts", u && u.stats.lastUsedAt === 2000 && u.stats.lastStatus === 429, JSON.stringify(u?.stats));
  ok("clients tracked", u && u.clients.get("c1") === 1000 && u.clients.get("c2") === 2000, JSON.stringify([...(u?.clients ?? [])]));
  ok("same key name in another provider is isolated", slotOf(m, "p2", "k1")?.stats.ok === 1 && !slotOf(m, "p", "k1"));
  ok("recentClientCount honours TTL", recentClientCount(u.clients, 1, 2001) === 1);
}

// ---------- incremental refresh does not double count ----------
{
  fs.appendFileSync(logFile, row({ ts: 3000, provider: "p", key: "k1", combo: "m1", status: 200, client: "c1" }));
  await refreshUsageStats();
  const u = slotOf(readUsageStats(), "p", "m1");
  ok("incremental append counted once", u && u.stats.ok === 2, JSON.stringify(u?.stats));
}

// ---------- lastStatus follows the newest ts even if the line arrives late ----------
{
  fs.appendFileSync(logFile, row({ ts: 500, provider: "p", key: "k1", combo: "m1", status: 502, client: "c1" }));
  await refreshUsageStats();
  const u = slotOf(readUsageStats(), "p", "m1");
  ok("late older row does not overwrite lastStatus", u && u.stats.lastStatus === 200 && u.stats.err5xx === 1, JSON.stringify(u?.stats));
}

// ---------- truncate/rebuild ----------
{
  write([row({ ts: 9000, provider: "p", key: "k1", combo: "m1", status: 504, client: "c9" })]);
  await refreshUsageStats();
  const u = slotOf(readUsageStats(), "p", "m1");
  ok("truncate rebuilds from scratch", u && u.stats.ok === 0 && u.stats.timeout === 1 && u.stats.lastUsedAt === 9000, JSON.stringify(u?.stats));
  ok("old clients dropped after rebuild", u && u.clients.size === 1 && u.clients.has("c9"));
}

// ---------- legacy + current month merge ----------
{
  resetUsageStatsForTests();
  delete process.env.PMC_USAGE_FILE;
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pmc-ustats2-"));
  process.env.PI_CODING_AGENT_DIR = dir;
  const usageDir = path.join(dir, "model-usage");
  fs.mkdirSync(usageDir, { recursive: true });
  const d = new Date();
  const month = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}`;
  fs.writeFileSync(path.join(usageDir, "key-requests.jsonl"), row({ ts: 100, provider: "p", key: "k", status: 200 }));
  fs.writeFileSync(path.join(usageDir, `key-requests-${month}.jsonl`), row({ ts: 200, provider: "p", key: "k", status: 429 }));
  await refreshUsageStats();
  const u = slotOf(readUsageStats(), "p", "k");
  ok("legacy + current month merged", u && u.stats.ok === 1 && u.stats.err429 === 1, JSON.stringify(u?.stats));
}

// ---------- disabled ----------
{
  resetUsageStatsForTests();
  process.env.PMC_USAGE_LOG = "0";
  await refreshUsageStats();
  ok("PMC_USAGE_LOG=0 -> empty snapshot", readUsageStats().size === 0);
  delete process.env.PMC_USAGE_LOG;
}

// ---------- browser-facing metadata carries file names, not absolute paths ----------
{
  resetUsageStatsForTests();
  delete process.env.PMC_USAGE_LOG;
  await refreshUsageStats();
  const meta = usageStatsMeta();
  ok("meta files are basenames only", meta.files.length > 0 && meta.files.every((f) => !f.includes("/") && !f.includes("\\")), JSON.stringify(meta.files));
}

delete process.env.PMC_USAGE_FILE;
delete process.env.PI_CODING_AGENT_DIR;
fs.rmSync(tmp, { recursive: true, force: true });

finish("usage-stats");
