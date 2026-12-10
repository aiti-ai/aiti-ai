/**
 * Model disable list (`models.json` top-level `disabledModels`) — "off only when asked".
 *
 * Why not `enabledModels`: that setting is an allowlist of pi `--models` patterns. Turning one
 * model off spells out every model that stays on, so a model added later (a newly installed
 * plugin) is absent from the list and starts out hidden. This module is the opposite: every
 * model is enabled by default, and only entries explicitly listed here are disabled.
 *
 * Storage (inside models.json, no extra file):
 *   { "providers": { ... }, "disabledModels": ["freeflow/big-pickle", "bansos/hy4-flash-free"] }
 *
 * Entries are explicit `provider/modelId` references — no globs, no `*`. A provider-wide toggle
 * expands to one entry per model at write time. pi ignores unknown top-level keys (its schema
 * allows additional properties), so this survives every pi-side load and panel save.
 *
 * Semantics: disabled models leave the selector and the session model list; they are NOT
 * deleted and combo member resolution still sees them (a combo may reference a disabled model).
 */
import { readModelsConfig, writeModelsConfig } from "./models-config-store.ts";

/** Normalize arbitrary JSON into a clean list of explicit `provider/modelId` references. */
export function normalizeDisabledModels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  for (const entry of raw) {
    if (typeof entry !== "string") continue;
    const ref = entry.trim();
    if (!ref || ref.includes("*")) continue;            // globs are not part of the format
    const slash = ref.indexOf("/");
    if (slash <= 0 || slash >= ref.length - 1) continue; // must be provider/modelId
    seen.add(ref);
  }
  return [...seen].sort();
}

/** One reference vs one model. Exact `provider/modelId` only — no globs by design. */
export function matchesDisabledPattern(
  pattern: string,
  provider: string,
  modelId: string,
): boolean {
  if (!pattern || !provider || !modelId) return false;
  return pattern === `${provider}/${modelId}`;
}

/** Is one model disabled by the configured patterns? */
export function isModelDisabled(
  patterns: readonly string[] | null | undefined,
  provider: string,
  modelId: string,
): boolean {
  if (!patterns || patterns.length === 0) return false;
  return patterns.some((pattern) => matchesDisabledPattern(pattern, provider, modelId));
}

/** Drop disabled models from a list (pure; returns a new array). */
export function applyDisabledModels<T extends { provider: string; id: string }>(
  models: readonly T[],
  patterns: readonly string[] | null | undefined,
): T[] {
  if (!patterns || patterns.length === 0) return models.slice();
  return models.filter((model) => !isModelDisabled(patterns, model.provider, model.id));
}

/** Patterns that currently match no model (kept on disk for models that are temporarily absent). */
export function staleDisabledPatterns(
  patterns: readonly string[],
  models: readonly { provider: string; id: string }[],
): string[] {
  return patterns.filter((pattern) => !models.some((model) => matchesDisabledPattern(pattern, model.provider, model.id)));
}

/** Read the disable list from models.json (missing/corrupt file → empty). */
export function readDisabledModels(): string[] {
  try {
    const data = readModelsConfig() as Record<string, unknown>;
    return normalizeDisabledModels(data.disabledModels);
  } catch {
    return [];
  }
}

/** Replace the disable list inside models.json (read-modify-write; keeps every other key). */
export function writeDisabledModels(
  patterns: readonly string[],
): { ok: true; patterns: string[] } | { ok: false; error: string } {
  try {
    const data = readModelsConfig() as Record<string, unknown>;
    const normalized = normalizeDisabledModels([...patterns]);
    const next: Record<string, unknown> = { ...data };
    if (normalized.length > 0) next.disabledModels = normalized;
    else delete next.disabledModels;
    writeModelsConfig(next);
    return { ok: true, patterns: normalized };
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) };
  }
}

/** Add/remove one pattern, or replace the whole list, inside one read-modify-write. */
export function mutateDisabledModels(edit: {
  patterns?: readonly string[];
  add?: readonly string[];
  remove?: readonly string[];
}): { ok: true; patterns: string[] } | { ok: false; error: string } {
  try {
    const current = readModelsConfig() as Record<string, unknown>;
    const base = edit.patterns ? normalizeDisabledModels([...edit.patterns]) : normalizeDisabledModels(current.disabledModels);
    const next = new Set(base);
    for (const pattern of edit.add ?? []) next.add(pattern.trim());
    for (const pattern of edit.remove ?? []) next.delete(pattern.trim());
    const normalized = normalizeDisabledModels([...next]);
    const data: Record<string, unknown> = { ...current };
    if (normalized.length > 0) data.disabledModels = normalized;
    else delete data.disabledModels;
    writeModelsConfig(data);
    return { ok: true, patterns: normalized };
  } catch (error) {
    return { ok: false, error: String((error as Error)?.message ?? error) };
  }
}
