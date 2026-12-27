/**
 * Per-model context-window preference for the Qoder CLI settings file.
 *
 * ACP has no context-window field (`session/set_model` carries only the model id), so the
 * only lever is the CLI's own `settings.json`: `model.preferences["qoder/<model key>"]
 * .contextWindow` (flat token count; the CLI normalizes it into
 * `context.contextWindow` when it hydrates its model-config store at process start).
 * The catalog's `context_config` lists the windows each model accepts (200K/400K/1M).
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { QoderVariant } from "./variants.ts";

export type ContextWindowSpec = "auto" | "max" | number;

export interface QoderSettingsLocation {
  home?: string;
  configDir?: string;
}

type JsonRecord = Record<string, unknown>;

function isRecord(v: unknown): v is JsonRecord {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function positiveInt(v: unknown): number | undefined {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : undefined;
}

export function qoderSettingsPath(variant: QoderVariant, location: QoderSettingsLocation = {}): string {
  const configDir = typeof location.configDir === "string" ? location.configDir.trim() : "";
  const dir = configDir || join(location.home ?? homedir(), variant === "cn" ? ".qoder-cn" : ".qoder");
  return join(dir, "settings.json");
}

export function contextWindowChoices(model: unknown): number[] {
  if (!isRecord(model)) return [];
  const out: number[] = [];
  const add = (v: unknown) => {
    const n = positiveInt(v);
    if (n !== undefined && !out.includes(n)) out.push(n);
  };
  const cfg = isRecord(model.context_config) ? model.context_config : null;
  if (cfg) {
    for (const entry of Object.values(cfg)) {
      if (isRecord(entry)) add(entry.token_count);
    }
  }
  const available = model.available_context_windows ?? model.availableContextWindows;
  if (Array.isArray(available)) for (const v of available) add(v);
  if (out.length === 0) add(model.max_input_tokens ?? model.maxInputTokens);
  return out.sort((a, b) => a - b);
}

export function defaultContextWindow(model: unknown): number | undefined {
  if (!isRecord(model)) return undefined;
  const cfg = isRecord(model.context_config) ? model.context_config : null;
  if (cfg) {
    for (const entry of Object.values(cfg)) {
      if (isRecord(entry) && entry.is_default === true) {
        const n = positiveInt(entry.token_count);
        if (n !== undefined) return n;
      }
    }
  }
  return contextWindowChoices(model)[0];
}

export function parseContextWindowSpec(raw: unknown): ContextWindowSpec | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase().replace(/\s+/g, "");
  if (!s || s === "auto" || s === "default") return "auto";
  if (s === "max") return "max";
  const m = /^(\d+(?:\.\d+)?)(k|m)?$/.exec(s);
  if (!m) return undefined;
  const unit = m[2] === "m" ? 1_000_000 : m[2] === "k" ? 1_000 : 1;
  return positiveInt(Math.round(Number(m[1]) * unit));
}

export function resolveContextWindowTokens(spec: ContextWindowSpec | undefined, model: unknown): number | undefined {
  if (!spec || spec === "auto") return undefined;
  const choices = contextWindowChoices(model);
  if (spec === "max") return choices[choices.length - 1];
  if (choices.length === 0) return spec;
  return choices.includes(spec) ? spec : undefined;
}

export function readConfiguredContextWindow(
  variant: QoderVariant,
  modelKey: string,
  location: QoderSettingsLocation = {},
): number | undefined {
  try {
    const file = qoderSettingsPath(variant, location);
    if (!existsSync(file)) return undefined;
    const settings = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
    if (!isRecord(settings) || !isRecord(settings.model) || !isRecord(settings.model.preferences)) return undefined;
    const entry = settings.model.preferences[`qoder/${modelKey}`];
    return isRecord(entry) ? positiveInt(entry.contextWindow) : undefined;
  } catch {
    return undefined;
  }
}

export function writeConfiguredContextWindow(
  variant: QoderVariant,
  modelKey: string,
  tokens: number | null,
  location: QoderSettingsLocation = {},
): { file: string; changed: boolean } {
  const file = qoderSettingsPath(variant, location);
  const exists = existsSync(file);
  if (tokens === null && !exists) return { file, changed: false };
  const raw = exists ? readFileSync(file, "utf8") : "";
  let settings: JsonRecord = {};
  if (raw.trim()) {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ""));
    if (!isRecord(parsed)) throw new Error(`Qoder settings is not a JSON object: ${file}`);
    settings = parsed;
  }
  if (settings.model !== undefined && !isRecord(settings.model)) {
    throw new Error(`Qoder settings model field is not an object: ${file}`);
  }
  const model: JsonRecord = isRecord(settings.model) ? settings.model : {};
  if (model.preferences !== undefined && !isRecord(model.preferences)) {
    throw new Error(`Qoder settings model.preferences is not an object: ${file}`);
  }
  const preferences: JsonRecord = isRecord(model.preferences) ? model.preferences : {};
  const key = `qoder/${modelKey}`;
  if (preferences[key] !== undefined && !isRecord(preferences[key])) {
    throw new Error(`Qoder settings preference ${key} is not an object: ${file}`);
  }
  if (tokens !== null) {
    const n = positiveInt(tokens);
    if (n === undefined) throw new Error(`Invalid context window: ${String(tokens)}`);
    preferences[key] = { ...(isRecord(preferences[key]) ? preferences[key] : {}), contextWindow: n };
  } else {
    if (!(key in preferences)) return { file, changed: false };
    const entry: JsonRecord = { ...(preferences[key] as JsonRecord) };
    delete entry.contextWindow;
    if (Object.keys(entry).length === 0) delete preferences[key];
    else preferences[key] = entry;
  }
  if (Object.keys(preferences).length === 0) delete model.preferences;
  else model.preferences = preferences;
  if (Object.keys(model).length === 0) delete settings.model;
  else settings.model = model;

  const next = JSON.stringify(settings, null, 2) + "\n";
  if (next === raw) return { file, changed: false };
  mkdirSync(dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  let mode = 0o600;
  try {
    mode = statSync(file).mode & 0o777;
  } catch {
    // new file: user-private default
  }
  try {
    writeFileSync(tmp, next, "utf8");
    chmodSync(tmp, mode);
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already renamed or never created */ }
    throw e;
  }
  return { file, changed: true };
}
