/**
 * One-time migration from pi's `enabledModels` allowlist to `disabledModels`.
 *
 * Why: `enabledModels` is a whitelist. Once a user has one in settings.json, every model
 * missing from it is hidden — including models added later by a newly installed plugin. The
 * panel's default is the opposite (everything on, only explicit disables listed), so the
 * whitelist and the denylist would fight forever unless bridged.
 *
 * The bridge is a single migration, run only when the setting actually exists:
 *   1. resolve the allowlist against the full current model list,
 *   2. write the models it excluded into models.json `disabledModels` (explicit refs),
 *   3. back up settings.json, then remove `enabledModels`,
 *   4. write a report next to settings.json (backup path, added refs, stale patterns).
 *
 * No setting → nothing happens (the denylist is never created proactively). Project-scope
 * `enabledModels` is reported and left untouched (it shadows the global file; the panel only
 * writes the global settings).
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  getAgentDir,
  resolveModelScopeWithDiagnostics,
  type ModelRuntime,
  type SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { mutateDisabledModels } from "./models-disabled.ts";

export interface EnabledMigrationPlan {
  skipped: "no-global-patterns" | "project-patterns" | "no-matches" | null;
  patterns: string[];
  /** Explicit `provider/modelId` refs the allowlist excluded (to be added to disabledModels). */
  refs: string[];
  /** Patterns that matched no current model. */
  stalePatterns: string[];
  /** Thinking-level pins carried by `:level` suffixes (kept in the report only). */
  pins: { ref: string; level: string }[];
  matched: number;
  total: number;
}

export interface EnabledMigrationReport {
  at: string;
  backup: string | null;
  patterns: string[];
  refs: string[];
  stalePatterns: string[];
  pins: { ref: string; level: string }[];
  skipped: EnabledMigrationPlan["skipped"];
  error?: string;
}

export const MIGRATION_REPORT_FILE = "enabled-models-migration.json";

function dedupeModels(models: readonly { provider: string; id: string }[]): { provider: string; id: string }[] {
  const seen = new Set<string>();
  const out: { provider: string; id: string }[] = [];
  for (const model of models) {
    if (!model?.provider || !model?.id) continue;
    const key = `${model.provider}/${model.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ provider: model.provider, id: model.id });
  }
  return out;
}

/**
 * Pure planning step: what would the migration disable?
 * Uses pi's own resolver, so the allowlist semantics match the CLI/TUI exactly.
 */
export async function planEnabledMigration(input: {
  globalPatterns: readonly string[] | undefined | null;
  projectPatterns: readonly string[] | undefined | null;
  models: readonly { provider: string; id: string }[];
}): Promise<EnabledMigrationPlan> {
  const models = dedupeModels(input.models);
  const base = {
    patterns: [...(input.globalPatterns ?? [])],
    refs: [] as string[],
    stalePatterns: [] as string[],
    pins: [] as { ref: string; level: string }[],
    matched: 0,
    total: models.length,
  };
  if (input.projectPatterns?.length) {
    return { ...base, skipped: "project-patterns" };
  }
  if (!input.globalPatterns?.length) {
    return { ...base, skipped: "no-global-patterns" };
  }

  const snapshotRuntime = { getAvailable: async () => models } as unknown as ModelRuntime;
  const { scopedModels, diagnostics } = await resolveModelScopeWithDiagnostics(base.patterns, snapshotRuntime);
  if (scopedModels.length === 0) {
    // A stale allowlist matched nothing: the panel already falls back to showing everything,
    // so clearing the setting keeps that behavior instead of disabling every model.
    return {
      ...base,
      skipped: "no-matches",
      stalePatterns: diagnostics.filter((diagnostic) => diagnostic.code === "no-match").map((diagnostic) => diagnostic.pattern ?? "").filter(Boolean),
    };
  }

  const matched = new Set(scopedModels.map((scoped) => `${scoped.model.provider}/${scoped.model.id}`));
  const refs = models.filter((model) => !matched.has(`${model.provider}/${model.id}`)).map((model) => `${model.provider}/${model.id}`);
  const pins = scopedModels
    .filter((scoped) => scoped.thinkingLevel)
    .map((scoped) => ({ ref: `${scoped.model.provider}/${scoped.model.id}`, level: String(scoped.thinkingLevel) }));
  const stalePatterns = diagnostics
    .filter((diagnostic) => diagnostic.code === "no-match")
    .map((diagnostic) => diagnostic.pattern ?? "")
    .filter(Boolean);
  return { ...base, skipped: null, refs, stalePatterns, pins, matched: matched.size };
}

function readReports(path: string): EnabledMigrationReport[] {
  try {
    const parsed = JSON.parse(readFileSync(path, "utf8")) as { reports?: unknown };
    return Array.isArray(parsed.reports) ? (parsed.reports as EnabledMigrationReport[]) : [];
  } catch {
    return [];
  }
}

function writeReports(path: string, reports: EnabledMigrationReport[]): void {
  try {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.tmp-${process.pid}`;
    writeFileSync(tmp, `${JSON.stringify({ version: 1, reports: reports.slice(0, 20) }, null, 2)}\n`, "utf8");
    renameSync(tmp, path);
  } catch {
    /* A report is best-effort: a failed write never blocks the migration itself. */
  }
}

/** Most recent migration report (for diagnostics/UIs); null when nothing was migrated. */
export function readLastMigrationReport(agentDir = getAgentDir()): EnabledMigrationReport | null {
  const reports = readReports(join(agentDir, MIGRATION_REPORT_FILE));
  return reports[0] ?? null;
}

let inFlight: Promise<EnabledMigrationReport | null> | null = null;

/**
 * Run the migration once per process (idempotent across processes: after a successful run the
 * global `enabledModels` is gone, so the next call returns null).
 *
 * @param models Full current model list (runtime + combo virtual models), used to resolve the allowlist.
 */
export async function migrateEnabledModelsOnce(input: {
  settings: SettingsManager;
  models: readonly { provider: string; id: string }[];
  agentDir?: string;
}): Promise<EnabledMigrationReport | null> {
  if (inFlight) return inFlight;
  const run = (async (): Promise<EnabledMigrationReport | null> => {
    const agentDir = input.agentDir ?? getAgentDir();
    const settings = input.settings;
    const globalPatterns = settings.getGlobalSettings().enabledModels;
    const projectPatterns = settings.getProjectSettings().enabledModels;
    // Nothing to do unless the user actually has the whitelist configured.
    if (!globalPatterns?.length && !projectPatterns?.length) return null;

    const plan = await planEnabledMigration({ globalPatterns, projectPatterns, models: input.models });
    const report: EnabledMigrationReport = {
      at: new Date().toISOString(),
      backup: null,
      patterns: plan.patterns,
      refs: plan.refs,
      stalePatterns: plan.stalePatterns,
      pins: plan.pins,
      skipped: plan.skipped,
    };
    // Project settings shadow the global file and pi-web only edits global: report and stop.
    if (plan.skipped === "project-patterns") {
      writeReports(join(agentDir, MIGRATION_REPORT_FILE), [report, ...readReports(join(agentDir, MIGRATION_REPORT_FILE))]);
      return report;
    }

    // Back up the settings file before touching it (ENOENT = in-memory settings in tests).
    const settingsPath = join(agentDir, "settings.json");
    try {
      if (existsSync(settingsPath)) {
        const stamp = new Date().toISOString().replace(/[-:.TZ]/g, "").slice(0, 14);
        const backup = `${settingsPath}.bak-enabledmodels-${stamp}`;
        copyFileSync(settingsPath, backup);
        report.backup = backup;
      }
    } catch (error) {
      report.error = `backup failed: ${String((error as Error)?.message ?? error)}`;
      writeReports(join(agentDir, MIGRATION_REPORT_FILE), [report, ...readReports(join(agentDir, MIGRATION_REPORT_FILE))]);
      return report;
    }

    // Denylist first, then drop the allowlist: on failure the user keeps the working whitelist.
    if (plan.refs.length > 0) {
      const written = mutateDisabledModels({ add: plan.refs });
      if (!written.ok) {
        report.error = `disabledModels write failed: ${written.error}`;
        writeReports(join(agentDir, MIGRATION_REPORT_FILE), [report, ...readReports(join(agentDir, MIGRATION_REPORT_FILE))]);
        return report;
      }
    }
    try {
      // `setEnabledModels(undefined)` removes the key on the next flush (JSON.stringify drops it).
      (settings as unknown as { setEnabledModels: (patterns: string[] | undefined) => void }).setEnabledModels(undefined);
      await settings.flush();
      // setEnabledModels only rewrites globalSettings; reload re-reads the file so
      // getEnabledModels() in this same request already sees the removed key.
      await settings.reload();
    } catch (error) {
      report.error = `settings write failed: ${String((error as Error)?.message ?? error)}`;
    }
    writeReports(join(agentDir, MIGRATION_REPORT_FILE), [report, ...readReports(join(agentDir, MIGRATION_REPORT_FILE))]);
    return report;
  })();
  inFlight = run.finally(() => {
    inFlight = null;
  });
  return inFlight;
}
