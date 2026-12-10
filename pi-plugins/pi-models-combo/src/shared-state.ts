/**
 * pi-models-combo — cross-process shared decision state (single-stream IPC).
 *
 * The usage log is the only shared stream between pi CLI and pi-web processes:
 * every proxied request appends one JSONL line under <agentDir>/model-usage/.
 * Decision rows carry optional fields (coolSlot/coolUntil/..., penalty,
 * penaltyClear); this module replays the tail at startup and tails subsequent
 * appends with fs.watch (event-driven, no polling) into a small overlay.
 *
 * The overlay is consulted by ProxyServer health checks, so a 429 observed by
 * one process cools the same slot down in every process. The cache lives on
 * globalThis because pi-web loads one module copy per session.
 *
 * Degradation:
 *  - PMC_SHARED_STATE=0 or PMC_USAGE_LOG=0 -> disabled (local behavior only)
 *  - unreadable file / watch error -> degraded once, never throws into proxying
 *  - no timers: expiry is evaluated lazily on read
 */

import fs from "node:fs";
import path from "node:path";

import {
  usageLogCurrentFile,
  usageLogEnabled,
} from "./usage-log.ts";

/** Remote timeout weight factor (same value as ProxyServer's TIMEOUT_WEIGHT_FACTOR). */
export const REMOTE_PENALTY_FACTOR = 0.5;

export interface CoolInfo {
  until: number;
  ts: number;
  reason?: "ratelimit" | "error";
  upstreamSec?: number;
  capped?: boolean;
}

interface SharedState {
  version: 1;
  enabled: boolean;
  file: string;
  dir: string;
  offset: number;
  partial: string;
  cool: Map<string, CoolInfo>;
  penalized: Map<string, number>;
  watcher: fs.FSWatcher | null;
  degraded: string;
  lastDrainAt: number;
}

export interface SharedStateHealth {
  enabled: boolean;
  file: string;
  offset: number;
  coolEntries: number;
  penalties: number;
  lastDrainAt: number;
  degraded?: string;
}

const GLOBAL_KEY = "__piModelsComboSharedState";
const DEFAULT_TAIL_BYTES = 4 * 1024 * 1024;
const MIN_TAIL_BYTES = 64 * 1024;
const MAX_TAIL_BYTES = 64 * 1024 * 1024;
const DEFAULT_PENALTY_TTL_MS = 6 * 60 * 60 * 1000;
const COOL_KEY_SEP = "\u0000";

function envInt(name: string, fallback: number): number {
  const n = Number(process.env[name]);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : fallback;
}

function sharedEnabled(): boolean {
  return process.env.PMC_SHARED_STATE !== "0" && usageLogEnabled();
}

function tailBytes(): number {
  return Math.max(MIN_TAIL_BYTES, Math.min(MAX_TAIL_BYTES, envInt("PMC_SHARED_TAIL_BYTES", DEFAULT_TAIL_BYTES)));
}

function penaltyTtlMs(): number {
  return envInt("PMC_PENALTY_TTL_MS", DEFAULT_PENALTY_TTL_MS);
}

function fresh(file: string): SharedState {
  return {
    version: 1,
    enabled: true,
    file,
    dir: path.dirname(file),
    offset: 0,
    partial: "",
    cool: new Map(),
    penalized: new Map(),
    watcher: null,
    degraded: "",
    lastDrainAt: 0,
  };
}

function state(): SharedState | null {
  const g = globalThis as any;
  const st = g[GLOBAL_KEY] as SharedState | undefined;
  return st && st.version === 1 ? st : null;
}

function put(st: SharedState): SharedState {
  (globalThis as any)[GLOBAL_KEY] = st;
  return st;
}

function coolKey(provider: string, slot: string): string {
  return `${provider}${COOL_KEY_SEP}${slot}`;
}

function applyLine(st: SharedState, line: string): void {
  if (!line) return;
  let rec: any;
  try { rec = JSON.parse(line); } catch { return; }
  if (!rec || typeof rec !== "object") return;
  if (rec.type === "client" || rec.type === "session" || rec.type === "decision") return;
  const provider = typeof rec.provider === "string" ? rec.provider : "";
  const ts = Number(rec.ts) || 0;

  if (typeof rec.coolSlot === "string" && rec.coolSlot) {
    const until = Number(rec.coolUntil);
    if (Number.isFinite(until) && until > 0) {
      const key = coolKey(provider, rec.coolSlot);
      const prev = st.cool.get(key);
      if (!prev || until >= prev.until) {
        st.cool.set(key, {
          until,
          ts,
          ...(rec.coolReason === "ratelimit" || rec.coolReason === "error" ? { reason: rec.coolReason } : {}),
          ...(Number.isFinite(Number(rec.coolUpstreamSec)) && Number(rec.coolUpstreamSec) > 0
            ? { upstreamSec: Number(rec.coolUpstreamSec) }
            : {}),
          ...(rec.coolCapped === true ? { capped: true } : {}),
        });
      }
    }
  }

  if (typeof rec.penalty === "string" && rec.penalty) {
    const key = coolKey(provider, rec.penalty);
    const prev = st.penalized.get(key);
    if (prev == null || ts >= prev) st.penalized.set(key, ts);
  }
  if (typeof rec.penaltyClear === "string" && rec.penaltyClear) {
    st.penalized.delete(coolKey(provider, rec.penaltyClear));
  }
}

function readRange(file: string, start: number): { text: string; size: number } | null {
  let stat: fs.Stats;
  try { stat = fs.statSync(file); } catch { return null; }
  if (!stat.isFile()) return null;
  if (stat.size <= start) return { text: "", size: stat.size };
  const fd = fs.openSync(file, "r");
  try {
    const len = stat.size - start;
    const buf = Buffer.allocUnsafe(len);
    const n = fs.readSync(fd, buf, 0, len, start);
    return { text: buf.subarray(0, n).toString("utf8"), size: stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

function degrade(st: SharedState, err: any): void {
  const msg = String(err?.message ?? err);
  if (st.degraded === msg) return;
  st.degraded = msg;
  console.error(`[pi-proxy] shared-state degraded: ${msg}`);
}

function replayTail(st: SharedState): void {
  let stat: fs.Stats;
  try { stat = fs.statSync(st.file); } catch {
    st.offset = 0;
    st.partial = "";
    return;
  }
  if (!stat.isFile()) {
    st.offset = 0;
    st.partial = "";
    return;
  }
  const start = Math.max(0, stat.size - tailBytes());
  const range = readRange(st.file, start);
  if (!range) return;
  let text = range.text;
  if (start > 0) {
    // Drop the first (possibly partial) line of the tail window.
    const nl = text.indexOf("\n");
    text = nl >= 0 ? text.slice(nl + 1) : "";
  }
  for (const line of text.split("\n")) applyLine(st, line);
  st.offset = range.size;
  st.partial = "";
}

function startWatch(st: SharedState): void {
  if (st.watcher) return;
  try {
    fs.mkdirSync(st.dir, { recursive: true });
  } catch { /* writer will create it on first append */ }
  try {
    const current = path.basename(st.file);
    const w = fs.watch(st.dir, (_event, name) => {
      const n = name == null ? "" : String(name);
      if (!n || n === current || /^key-requests-\d{4}-\d{2}\.jsonl$/.test(n)) drain(st);
    });
    w.on("error", (err: any) => {
      degrade(st, err);
      try { w.close(); } catch { /* ignore */ }
      if (st.watcher === w) st.watcher = null;
    });
    w.unref?.();
    st.watcher = w;
  } catch (err: any) {
    degrade(st, err);
  }
}

function drain(st: SharedState): void {
  if (!st.enabled) return;
  try {
    const current = usageLogCurrentFile();
    if (current !== st.file) {
      // Month rollover: switch to the new file without clearing in-memory
      // state (old cooldowns expire by time; penalties carry their TTL).
      st.file = current;
      st.dir = path.dirname(current);
      st.offset = 0;
      st.partial = "";
    }
    let stat: fs.Stats;
    try { stat = fs.statSync(st.file); } catch { return; }
    if (!stat.isFile()) return;
    if (stat.size < st.offset) {
      // Truncated/replaced: rebuild from scratch.
      st.cool.clear();
      st.penalized.clear();
      st.offset = 0;
      st.partial = "";
    }
    if (stat.size === st.offset) return;
    const got = readRange(st.file, st.offset);
    if (!got) return;
    const text = st.partial + got.text;
    const nl = text.lastIndexOf("\n");
    if (nl < 0) {
      st.partial = text;
    } else {
      const complete = text.slice(0, nl);
      st.partial = text.slice(nl + 1);
      for (const line of complete.split("\n")) applyLine(st, line);
    }
    st.offset = got.size;
    st.lastDrainAt = Date.now();
  } catch (err: any) {
    degrade(st, err);
  }
}

/** Idempotent: replay the tail, then watch the usage-log directory. */
export function initSharedState(): void {
  if (!sharedEnabled()) {
    put({ ...fresh(""), enabled: false });
    return;
  }
  const file = usageLogCurrentFile();
  const cur = state();
  if (cur && cur.enabled && cur.file === file) return;
  if (cur?.watcher) {
    try { cur.watcher.close(); } catch { /* ignore */ }
  }
  const st = put(fresh(file));
  try {
    replayTail(st);
  } catch (err: any) {
    degrade(st, err);
  }
  startWatch(st);
}

function ensure(): SharedState {
  const cur = state();
  if (cur && (cur.enabled || !sharedEnabled())) return cur;
  initSharedState();
  return state() || put({ ...fresh(""), enabled: false });
}

/** Cooldown info contributed by other processes (expired entries are pruned). */
export function remoteCoolInfo(provider: string, slot: string): CoolInfo | undefined {
  const st = ensure();
  if (!st.enabled) return undefined;
  const key = coolKey(provider, slot);
  const e = st.cool.get(key);
  if (!e) return undefined;
  if (e.until <= Date.now()) {
    st.cool.delete(key);
    return undefined;
  }
  return e;
}

export function remoteCoolUntil(provider: string, slot: string): number | undefined {
  return remoteCoolInfo(provider, slot)?.until;
}

/** All live remote cooldowns of one provider (expired entries pruned).
 *  Panel use: a combo that this process cannot build still shows per-member
 *  cooldowns observed by other processes. Slot is the engine cool key
 *  (`key|member|model` for combo slots, `key` otherwise). */
export function remoteCoolsOf(provider: string): Array<{ slot: string } & CoolInfo> {
  const st = ensure();
  if (!st.enabled) return [];
  const now = Date.now();
  const prefix = `${provider}${COOL_KEY_SEP}`;
  const out: Array<{ slot: string } & CoolInfo> = [];
  for (const [k, e] of st.cool) {
    if (!k.startsWith(prefix)) continue;
    if (e.until <= now) { st.cool.delete(k); continue; }
    out.push({ slot: k.slice(prefix.length), ...e });
  }
  return out;
}

/** Remote timeout penalty (TTL-bounded; cleared by a success row). */
export function isRemotePenalized(provider: string, member: string): boolean {
  const st = ensure();
  if (!st.enabled) return false;
  const key = coolKey(provider, member);
  const ts = st.penalized.get(key);
  if (ts == null) return false;
  if (Date.now() - ts > penaltyTtlMs()) {
    st.penalized.delete(key);
    return false;
  }
  return true;
}

export function remotePenaltyFactor(provider: string, member: string): number {
  return isRemotePenalized(provider, member) ? REMOTE_PENALTY_FACTOR : 1;
}

/** Local success: clear the overlay immediately (the success row also notifies peers). */
export function notePenaltyClear(provider: string, member: string): void {
  const st = ensure();
  if (st.enabled) st.penalized.delete(coolKey(provider, member));
}

export function sharedStateHealth(): SharedStateHealth {
  const st = ensure();
  if (st.enabled) {
    const now = Date.now();
    for (const [key, info] of st.cool) {
      if (info.until <= now) st.cool.delete(key);
    }
  }
  return {
    enabled: st.enabled,
    // Browser-facing diagnostics: expose the file name, not the user's absolute agent path.
    file: st.file ? path.basename(st.file) : "",
    offset: st.offset,
    coolEntries: st.cool.size,
    penalties: st.penalized.size,
    lastDrainAt: st.lastDrainAt,
    ...(st.degraded ? { degraded: st.degraded } : {}),
  };
}

/** Test/ops helper: force a drain without waiting for the watcher. */
export function refreshSharedStateNow(): void {
  const st = ensure();
  drain(st);
}

/** Test helper: stop the watcher and drop the global cache. */
export function resetSharedStateForTests(): void {
  const st = state();
  if (st?.watcher) {
    try { st.watcher.close(); } catch { /* ignore */ }
  }
  delete (globalThis as any)[GLOBAL_KEY];
}
