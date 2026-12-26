/**
 * pi-models-combo — cross-process usage aggregation.
 *
 * The proxy appends one JSONL line per upstream attempt to the shared usage log
 * (<agentDir>/model-usage/key-requests-<YYYY-MM>.jsonl). Every process (pi CLI,
 * pi-web prod/dev) writes the same file, so aggregating it gives a true
 * cross-process picture for the model-wizard status panel.
 *
 * Design notes:
 *  - The cache lives on globalThis: pi-web loads one module copy per session,
 *    and every copy must reuse the same incremental parse state.
 *  - The panel opens on demand, so refreshUsageStats() is async and yields to
 *    the event loop every chunk; proxyStatus() only reads the last completed
 *    snapshot (no I/O in the status path).
 *  - Only the legacy fixed file + the current month file are aggregated.
 *    Gzip-compressed historical months are intentionally excluded (the panel
 *    labels the numbers as "current log period").
 *  - No polling: refresh is triggered by the manual panel open / refresh.
 */

import fs from "node:fs";
import path from "node:path";

import { usageLogEnabled, usageLogFiles } from "./usage-log.ts";

/** Mirror of ProxyServer.SlotStat (kept local to avoid a runtime import cycle). */
export interface UsageSlotStat {
  ok: number;
  err429: number;
  err4xx: number;
  err5xx: number;
  timeout: number;
  other: number;
  tin: number;
  tout: number;
  tcr: number;
  tcw: number;
  lastUsedAt: number;
  lastStatus: number;
}

export interface SlotUsage {
  stats: UsageSlotStat;
  /** client (truncated dummy token) -> last request ts (pinned / attribution). */
  clients: Map<string, number>;
  /** Latest row ts seen for this slot (lastStatus must follow it, not line order). */
  lastTs: number;
}

export interface UsageStatsMeta {
  enabled: boolean;
  files: string[];
  bytes: number;
  lines: number;
  slots: number;
  updatedAt: number;
  degraded?: string;
}

interface FileState {
  path: string;
  offset: number;
  partial: string;
  size: number;
  lines: number;
  agg: Map<string, SlotUsage>;
}

interface StatsState {
  version: 1;
  files: Map<string, FileState>;
  snapshot: Map<string, SlotUsage>;
  meta: UsageStatsMeta;
  inflight: Promise<void> | null;
  degraded: string;
}

const GLOBAL_KEY = "__piModelsComboUsageStats";
const MAX_FILE_BYTES = 128 * 1024 * 1024;
const READ_CHUNK = 2 * 1024 * 1024;

export const zeroUsageSlotStat = (): UsageSlotStat => ({
  ok: 0, err429: 0, err4xx: 0, err5xx: 0, timeout: 0, other: 0,
  tin: 0, tout: 0, tcr: 0, tcw: 0, lastUsedAt: 0, lastStatus: 0,
});

function freshMeta(): UsageStatsMeta {
  return { enabled: usageLogEnabled(), files: [], bytes: 0, lines: 0, slots: 0, updatedAt: 0 };
}

function state(): StatsState {
  const g = globalThis as any;
  let st = g[GLOBAL_KEY] as StatsState | undefined;
  if (!st || st.version !== 1) {
    st = {
      version: 1,
      files: new Map(),
      snapshot: new Map(),
      meta: freshMeta(),
      inflight: null,
      degraded: "",
    } as StatsState;
    g[GLOBAL_KEY] = st;
  }
  return st!;
}

/** Latest completed aggregation snapshot (empty until refreshUsageStats resolves). */
export function readUsageStats(): Map<string, SlotUsage> {
  return state().snapshot;
}

export function usageStatsMeta(): UsageStatsMeta {
  const st = state();
  return { ...st.meta, enabled: usageLogEnabled(), files: st.meta.files.map((f) => path.basename(f)), ...(st.degraded ? { degraded: st.degraded } : {}) };
}

/** Test helper: drop the global cache and any in-flight refresh. */
export function resetUsageStatsForTests(): void {
  const g = globalThis as any;
  const st = g[GLOBAL_KEY] as StatsState | undefined;
  if (st) st.inflight = null;
  delete g[GLOBAL_KEY];
}

function addStat(dst: UsageSlotStat, src: UsageSlotStat): void {
  dst.ok += src.ok;
  dst.err429 += src.err429;
  dst.err4xx += src.err4xx;
  dst.err5xx += src.err5xx;
  dst.timeout += src.timeout;
  dst.other += src.other;
  dst.tin += src.tin;
  dst.tout += src.tout;
  dst.tcr += src.tcr;
  dst.tcw += src.tcw;
  if (src.lastUsedAt >= dst.lastUsedAt) {
    dst.lastUsedAt = src.lastUsedAt;
    dst.lastStatus = src.lastStatus;
  }
}

function ingestLine(agg: Map<string, SlotUsage>, line: string): void {
  if (!line) return;
  let rec: any;
  try { rec = JSON.parse(line); } catch { return; }
  if (!rec || typeof rec !== "object") return;
  // Registration/session/switch rows are not request attempts.
  if (rec.type === "client" || rec.type === "session" || rec.type === "decision") return;
  if (rec.switch) return;
  const key = typeof rec.key === "string" ? rec.key : "";
  const combo = typeof rec.combo === "string" ? rec.combo : "";
  if (!key && !combo) return;
  const status = Number(rec.status);
  if (!Number.isFinite(status) || status <= 0) return;
  const provider = String(rec.provider ?? "?");
  const slot = `${provider}\u0000${combo || key}`;
  let u = agg.get(slot);
  if (!u) {
    u = { stats: zeroUsageSlotStat(), clients: new Map(), lastTs: 0 };
    agg.set(slot, u);
  }
  const s = u.stats;
  if (status >= 200 && status < 300) s.ok++;
  else if (status === 429) s.err429++;
  else if (status === 504) s.timeout++;
  else if (status >= 400 && status < 500) s.err4xx++;
  else if (status >= 500) s.err5xx++;
  else s.other++;

  const ts = Number(rec.ts) || 0;
  if (ts > s.lastUsedAt) s.lastUsedAt = ts;
  if (ts >= u.lastTs) {
    u.lastTs = ts;
    s.lastStatus = status;
  }
  const client = typeof rec.client === "string" && rec.client ? rec.client : "";
  if (client) {
    const prev = u.clients.get(client) ?? 0;
    if (ts >= prev) u.clients.set(client, ts);
  }
  const add = (field: string, prop: "tin" | "tout" | "tcr" | "tcw") => {
    const n = Number(rec[field]);
    if (Number.isFinite(n) && n > 0) s[prop] += n;
  };
  add("input", "tin");
  add("output", "tout");
  add("cacheRead", "tcr");
  add("cacheWrite", "tcw");
}

async function refreshFile(st: StatsState, file: string): Promise<void> {
  let stat: fs.Stats;
  try { stat = await fs.promises.stat(file); } catch { st.files.delete(file); return; }
  if (!stat.isFile()) { st.files.delete(file); return; }
  if (stat.size > MAX_FILE_BYTES) {
    st.degraded = `usage log too large: ${path.basename(file)}`;
    return;
  }
  let cur = st.files.get(file);
  if (!cur) {
    cur = { path: file, offset: 0, partial: "", size: 0, lines: 0, agg: new Map() };
    st.files.set(file, cur);
  }
  if (stat.size < cur.offset) {
    // Truncated or replaced: rebuild this file from scratch.
    cur.offset = 0;
    cur.partial = "";
    cur.lines = 0;
    cur.agg.clear();
  }
  if (stat.size === cur.offset) {
    cur.size = stat.size;
    return;
  }

  const fh = await fs.promises.open(file, "r");
  try {
    let pos = cur.offset;
    while (pos < stat.size) {
      const len = Math.min(READ_CHUNK, stat.size - pos);
      const buf = Buffer.allocUnsafe(len);
      const { bytesRead } = await fh.read(buf, 0, len, pos);
      if (bytesRead <= 0) break;
      pos += bytesRead;
      const text = cur.partial + buf.subarray(0, bytesRead).toString("utf8");
      const nl = text.lastIndexOf("\n");
      if (nl < 0) {
        cur.partial = text;
      } else {
        const complete = text.slice(0, nl);
        cur.partial = text.slice(nl + 1);
        for (const line of complete.split("\n")) {
          ingestLine(cur.agg, line);
          if (line) cur.lines++;
        }
      }
      // Yield between chunks: the first full parse can be tens of MB.
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
    cur.offset = pos;
    cur.size = stat.size;
  } finally {
    await fh.close();
  }
}

function rebuildSnapshot(st: StatsState): void {
  const snap = new Map<string, SlotUsage>();
  let bytes = 0;
  let lines = 0;
  for (const cur of st.files.values()) {
    bytes += cur.size;
    lines += cur.lines;
    for (const [slot, u] of cur.agg) {
      let out = snap.get(slot);
      if (!out) {
        out = { stats: zeroUsageSlotStat(), clients: new Map(), lastTs: 0 };
        snap.set(slot, out);
      }
      addStat(out.stats, u.stats);
      if (u.lastTs > out.lastTs) out.lastTs = u.lastTs;
      for (const [client, ts] of u.clients) {
        if (ts >= (out.clients.get(client) ?? 0)) out.clients.set(client, ts);
      }
    }
  }
  st.snapshot = snap;
  st.meta = {
    enabled: usageLogEnabled(),
    files: [...st.files.keys()],
    bytes,
    lines,
    slots: snap.size,
    updatedAt: Date.now(),
    ...(st.degraded ? { degraded: st.degraded } : {}),
  };
}

/**
 * Incremental refresh. Concurrent callers share one in-flight promise.
 * Never throws: a failure degrades to the last snapshot.
 */
export function refreshUsageStats(): Promise<void> {
  const st = state();
  if (!usageLogEnabled()) {
    st.snapshot = new Map();
    st.meta = freshMeta();
    return Promise.resolve();
  }
  if (st.inflight) return st.inflight;
  st.inflight = (async () => {
    try {
      // Clear at the start: a degradation discovered during this pass must
      // survive until the next successful pass reports healthy again.
      st.degraded = "";
      const files = usageLogFiles();
      for (const file of [...st.files.keys()]) {
        if (!files.includes(file)) st.files.delete(file);
      }
      for (const file of files) await refreshFile(st, file);
      rebuildSnapshot(st);
    } catch (err: any) {
      st.degraded = String(err?.message ?? err);
      console.error(`[pi-proxy] usage stats refresh failed: ${st.degraded}`);
    } finally {
      st.inflight = null;
    }
  })();
  return st.inflight;
}

/** Fire-and-forget refresh for sync callers (proxyStatus). */
export function kickUsageStatsRefresh(): void {
  void refreshUsageStats().catch(() => {});
}

/** Distinct clients seen within `ttlMs` (cross-process pinned approximation). */
export function recentClientCount(clients: Map<string, number>, ttlMs: number, now = Date.now()): number {
  if (!clients || clients.size === 0) return 0;
  const floor = now - Math.max(0, ttlMs);
  let n = 0;
  for (const ts of clients.values()) if (ts >= floor) n++;
  return n;
}
