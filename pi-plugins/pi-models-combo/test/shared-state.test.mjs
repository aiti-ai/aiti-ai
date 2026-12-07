// shared-state: single-stream decision overlay (tail replay + fs.watch).
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import {
  initSharedState,
  isRemotePenalized,
  refreshSharedStateNow,
  remoteCoolUntil,
  remoteCoolsOf,
  remotePenaltyFactor,
  resetSharedStateForTests,
  sharedStateHealth,
} from "../src/shared-state.ts";
import { Tester } from "./util.mjs";

const { ok, finish } = Tester();
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "pmc-sstate-"));
const logFile = path.join(tmp, "key-requests.jsonl");

process.env.PMC_USAGE_FILE = logFile;
delete process.env.PMC_USAGE_LOG;
delete process.env.PMC_SHARED_STATE;

const row = (o) => JSON.stringify(o) + "\n";
const write = (lines) => fs.writeFileSync(logFile, lines.join(""));
const now = () => Date.now();

// ---------- tail replay: cooldown + penalty + clear ----------
{
  resetSharedStateForTests();
  const until = now() + 60_000;
  write([
    row({ ts: 1000, provider: "p", key: "k", status: 429, coolSlot: "k", coolUntil: until, coolReason: "ratelimit", coolUpstreamSec: 90, coolCapped: true }),
    row({ ts: 1100, provider: "p", key: "k", status: 504, combo: "m", penalty: "m" }),
    row({ ts: 1200, provider: "p", key: "k", status: 200, penaltyClear: "m" }),
  ]);
  initSharedState();
  ok("cooldown replayed from tail", remoteCoolUntil("p", "k") === until);
  ok("cleared penalty not applied", !isRemotePenalized("p", "m"));
  ok("health reports the file (basename only, no absolute path)",
    sharedStateHealth().enabled && sharedStateHealth().file === path.basename(logFile) &&
    !String(sharedStateHealth().file).includes(tmp),
    String(sharedStateHealth().file));
}

// ---------- expired cooldown is pruned lazily ----------
{
  resetSharedStateForTests();
  write([row({ ts: 1000, provider: "p", key: "k", status: 429, coolSlot: "k", coolUntil: now() - 1000 })]);
  initSharedState();
  ok("expired cooldown -> undefined", remoteCoolUntil("p", "k") === undefined);
}

// ---------- incremental append / penalty TTL / clear ----------
{
  resetSharedStateForTests();
  write([]);
  initSharedState();
  const until = now() + 60_000;
  fs.appendFileSync(logFile, row({ ts: now(), provider: "p", key: "k", status: 429, coolSlot: "slot", coolUntil: until, coolReason: "error" }));
  fs.appendFileSync(logFile, row({ ts: now(), provider: "p", key: "k", status: 504, combo: "m", penalty: "m" }));
  refreshSharedStateNow();
  ok("incremental cooldown", remoteCoolUntil("p", "slot") === until);
  ok("incremental penalty", isRemotePenalized("p", "m") && remotePenaltyFactor("p", "m") === 0.5);

  fs.appendFileSync(logFile, row({ ts: now(), provider: "p", key: "k", status: 200, penaltyClear: "m" }));
  refreshSharedStateNow();
  ok("penaltyClear removes penalty", !isRemotePenalized("p", "m") && remotePenaltyFactor("p", "m") === 1);
}

// ---------- penalty TTL ----------
{
  resetSharedStateForTests();
  process.env.PMC_PENALTY_TTL_MS = "1";
  write([row({ ts: 1000, provider: "p", key: "k", status: 504, combo: "m", penalty: "m" })]);
  initSharedState();
  await new Promise((r) => setTimeout(r, 5));
  ok("penalty expires after TTL", !isRemotePenalized("p", "m"));
  delete process.env.PMC_PENALTY_TTL_MS;
}

// ---------- truncate rebuild ----------
{
  resetSharedStateForTests();
  write([row({ ts: now(), provider: "p", key: "k", status: 429, coolSlot: "k", coolUntil: now() + 60_000 })]);
  initSharedState();
  ok("cooldown present before truncate", remoteCoolUntil("p", "k") !== undefined);
  write([]);
  refreshSharedStateNow();
  ok("truncate clears overlay", remoteCoolUntil("p", "k") === undefined);
}

// ---------- partial line ----------
{
  resetSharedStateForTests();
  write([]);
  initSharedState();
  const until = now() + 60_000;
  const line = row({ ts: now(), provider: "p", key: "k", status: 429, coolSlot: "k", coolUntil: until });
  const cut = Math.floor(line.length / 2);
  fs.appendFileSync(logFile, line.slice(0, cut));
  refreshSharedStateNow();
  ok("partial line ignored", remoteCoolUntil("p", "k") === undefined);
  fs.appendFileSync(logFile, line.slice(cut));
  refreshSharedStateNow();
  ok("completed line applied", remoteCoolUntil("p", "k") === until);
}

// ---------- cross-process writer ----------
{
  resetSharedStateForTests();
  write([]);
  initSharedState();
  const until = now() + 60_000;
  const payload = row({ ts: now(), provider: "p", key: "k", status: 429, coolSlot: "child", coolUntil: until });
  const script = `require("node:fs").appendFileSync(${JSON.stringify(logFile)}, ${JSON.stringify(payload)});`;
  const r = spawnSync(process.execPath, ["-e", script], { stdio: "ignore" });
  ok("child process wrote the row", r.status === 0);
  refreshSharedStateNow();
  ok("row written by another process is visible", remoteCoolUntil("p", "child") === until);
}

// ---------- remoteCoolsOf: per-provider listing (panel view for unbuilt combos) ----------
{
  resetSharedStateForTests();
  const until = now() + 60_000;
  const expired = now() - 1000;
  write([
    row({ ts: 2000, provider: "p", key: "k1", status: 429, coolSlot: "k1|memA|mA", coolUntil: until, coolReason: "ratelimit" }),
    row({ ts: 2001, provider: "p", key: "k1", status: 502, coolSlot: "k1|memB|mB", coolUntil: until, coolReason: "error" }),
    row({ ts: 2002, provider: "p", key: "k1", status: 429, coolSlot: "k1|memC|mC", coolUntil: expired }),
    row({ ts: 2003, provider: "other", key: "k1", status: 429, coolSlot: "k1", coolUntil: until }),
  ]);
  initSharedState();
  const list = remoteCoolsOf("p");
  ok("remoteCoolsOf lists only this provider", list.length === 2 && list.every((c) => !c.slot.startsWith("k1") || c.slot.includes("|")), JSON.stringify(list));
  ok("remoteCoolsOf keeps cool key + reason", list.some((c) => c.slot === "k1|memA|mA" && c.reason === "ratelimit") && list.some((c) => c.slot === "k1|memB|mB" && c.reason === "error"), JSON.stringify(list));
  ok("remoteCoolsOf prunes expired entries", !list.some((c) => c.slot.includes("memC")));
  ok("remoteCoolsOf empty for unknown provider", remoteCoolsOf("nobody").length === 0);
}

// ---------- disabled ----------
{
  resetSharedStateForTests();
  process.env.PMC_SHARED_STATE = "0";
  write([row({ ts: now(), provider: "p", key: "k", status: 429, coolSlot: "k", coolUntil: now() + 60_000 })]);
  initSharedState();
  ok("PMC_SHARED_STATE=0 disables overlay", !sharedStateHealth().enabled && remoteCoolUntil("p", "k") === undefined);
  delete process.env.PMC_SHARED_STATE;
}

delete process.env.PMC_USAGE_FILE;
fs.rmSync(tmp, { recursive: true, force: true });

finish("shared-state");
