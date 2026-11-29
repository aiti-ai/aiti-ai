/**
 * Gateway configuration file: `<configDir>/gateway.json`.
 *
 * The file is optional. When present it can
 *   - pin model aliases (external agents often hardcode gpt-4o/claude-* names),
 *   - force token authentication even before the first token exists,
 *   - cap concurrent upstream requests.
 *
 * Writes are atomic (tmp + rename) so a crash never leaves a half-written config.
 */

import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";

export interface GatewayConfig {
  version: 1;
  /** Force Bearer token auth. Unset: tokens exist → required; no token at all → open (local convenience). */
  requireToken?: boolean;
  /** External model name → `provider/modelId`; also applied to model ids that already look ref-like. */
  aliases?: Record<string, string>;
  /** Concurrency cap for upstream calls (default 8). */
  maxConcurrency?: number;
  /** Per-request upstream timeout in ms (default 300000). */
  timeoutMs?: number;
  /**
   * Model used when the requested name is unknown (foreign CLI names such as
   * "claude-sonnet-4-5" or "gpt-5"). Absent = strict 404 (previous behavior).
   * Set this to make every external CLI work regardless of the model name it sends.
   */
  fallbackModel?: string;
}

const EMPTY: GatewayConfig = { version: 1 };

export function gatewayConfigPath(configDir: string): string {
  return join(configDir, "gateway.json");
}

export function readGatewayConfig(configDir: string): GatewayConfig {
  if (!configDir) return { ...EMPTY };
  const file = gatewayConfigPath(configDir);
  if (!existsSync(file)) return { ...EMPTY };
  try {
    const raw = JSON.parse(readFileSync(file, "utf8")) as Partial<GatewayConfig>;
    return {
      version: 1,
      ...(raw.requireToken === true ? { requireToken: true } : {}),
      ...(raw.aliases && typeof raw.aliases === "object"
        ? {
            aliases: Object.fromEntries(
              Object.entries(raw.aliases)
                .filter(([k, v]) => Boolean(k) && typeof v === "string" && v.length > 0)
                .map(([k, v]) => [k, String(v)]),
            ),
          }
        : {}),
      ...(Number.isFinite(raw.maxConcurrency) && Number(raw.maxConcurrency) > 0
        ? { maxConcurrency: Math.min(64, Math.floor(Number(raw.maxConcurrency))) }
        : {}),
      ...(Number.isFinite(raw.timeoutMs) && Number(raw.timeoutMs) > 0
        ? { timeoutMs: Math.min(3_600_000, Math.floor(Number(raw.timeoutMs))) }
        : {}),
      ...(typeof raw.fallbackModel === "string" && raw.fallbackModel.trim()
        ? { fallbackModel: raw.fallbackModel.trim() }
        : {}),
    };
  } catch {
    return { ...EMPTY };
  }
}

export function writeGatewayConfig(configDir: string, cfg: GatewayConfig): void {
  mkdirSync(configDir, { recursive: true });
  const file = gatewayConfigPath(configDir);
  const tmp = `${file}.${randomBytes(4).toString("hex")}.tmp`;
  writeFileSync(tmp, JSON.stringify({ ...cfg, version: 1 }, null, 2) + "\n", "utf8");
  renameSync(tmp, file);
}

/** Resolve an environment-provided override without leaking it into logs. */
export function envNumber(name: string): number | undefined {
  const raw = process.env[name];
  if (!raw) return undefined;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : undefined;
}
