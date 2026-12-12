/**
 * Usage accounting for gateway traffic.
 *
 * Primary path: the aiti-ai-usage extension's ingest service
 * (`ctx.services` key "aiti-ai-usage.ingest") — rows land in its SQLite with
 * dedup semantics per the token subject:
 *   - subject "external" → ext_usage (agent='gateway', counted into the totals) + gateway_usage;
 *   - subject "agent"    → gateway_usage only (the client's own JSONL stats already cover it).
 *
 * Fallback: service unavailable (extension missing / mid-reload) → append to
 * `<stateDir>/usage.jsonl` so accounting is never silently lost. The old
 * globalThis-ledger direct write was removed (duplicate source, see usage-ingest plan §D4).
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

export interface GatewayUsageRow {
  token: string;
  subject: "agent" | "external";
  ts: number;
  provider: string;
  model: string;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  totalTokens: number;
  costTotal: number;
}

type IngestService = { ingestGateway(rows: GatewayUsageRow[]): unknown };
let servicesLookup: ((key: string) => any) | null = null;

/** Called from startup with ctx.services (lazy lookup each call — reload-safe). */
export function setIngestSource(services: unknown): void {
  servicesLookup = typeof (services as any)?.get === "function" ? (services as any).get.bind(services) : null;
}

function ingestService(): IngestService | null {
  try {
    const svc = servicesLookup?.("aiti-ai-usage.ingest") as IngestService | undefined;
    return svc && typeof svc.ingestGateway === "function" ? svc : null;
  } catch {
    return null;
  }
}

const MAX_JSONL = 5000;

export function recordGatewayUsage(rows: GatewayUsageRow[]): "aiti-ai-usage" | "jsonl" {
  if (rows.length === 0) return "aiti-ai-usage";
  const svc = ingestService();
  if (svc) {
    try {
      svc.ingestGateway(rows);
      return "aiti-ai-usage";
    } catch (e) {
      console.warn("[aiti-model-gateway] ingest service failed, falling back to jsonl:", e instanceof Error ? e.message : e);
    }
  }
  try {
    if (!stateDirRef) return "jsonl";
    mkdirSync(stateDirRef, { recursive: true });
    const file = join(stateDirRef, "usage.jsonl");
    let text = "";
    for (const row of rows) text += JSON.stringify(row) + "\n";
    appendFileSync(file, text, "utf8");
    // soft cap: rewrite the tail when the file grows past the cap (accounting data, keep it readable)
    try {
      if (existsSync(file) && readFileSync(file, "utf8").split("\n").length > MAX_JSONL) {
        const lines = readFileSync(file, "utf8").trim().split("\n");
        writeTail(file, lines.slice(-Math.floor(MAX_JSONL / 2)).join("\n") + "\n");
      }
    } catch { /* cap is best-effort */ }
    return "jsonl";
  } catch {
    return "jsonl";
  }
}

let stateDirRef = "";
export function setUsageStateDir(dir: string): void { stateDirRef = dir; }

function writeTail(file: string, content: string): void {
  writeFileSync(file, content, "utf8");
}

/** Tail of the JSONL fallback (diagnostics when the service is unavailable). */
export function readUsageTail(stateDir: string, limit = 200): GatewayUsageRow[] {
  try {
    const file = join(stateDir, "usage.jsonl");
    if (!existsSync(file)) return [];
    const lines = readFileSync(file, "utf8").trim().split("\n");
    return lines.slice(-limit).flatMap((line) => {
      try { return [JSON.parse(line) as GatewayUsageRow]; } catch { return []; }
    });
  } catch {
    return [];
  }
}
