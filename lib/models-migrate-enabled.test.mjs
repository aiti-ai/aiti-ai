// One-time migration: pi `enabledModels` whitelist -> models.json `disabledModels` denylist.
import { after, test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SettingsManager } from "@earendil-works/pi-coding-agent";

const agentDir = mkdtempSync(join(tmpdir(), "migrate-agent-"));
const cwd = mkdtempSync(join(tmpdir(), "migrate-cwd-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: {} }, null, 2));
writeFileSync(join(agentDir, "settings.json"), JSON.stringify({ enabledModels: ["pa/*"] }, null, 2));

const mod = await import("./models-migrate-enabled.ts");

after(() => {
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(cwd, { recursive: true, force: true });
});

const models = [
  { provider: "pa", id: "ma" },
  { provider: "pa", id: "mb" },
  { provider: "pb", id: "mc" },
];

test("plan: no configured allowlist -> no-op", async () => {
  const plan = await mod.planEnabledMigration({ globalPatterns: undefined, projectPatterns: undefined, models });
  assert.equal(plan.skipped, "no-global-patterns");
  assert.deepEqual(plan.refs, []);
});

test("plan: project scope is reported and left alone", async () => {
  const plan = await mod.planEnabledMigration({ globalPatterns: ["pa/*"], projectPatterns: ["pa/ma"], models });
  assert.equal(plan.skipped, "project-patterns");
  assert.deepEqual(plan.refs, []);
});

test("plan: excluded models become explicit disabled refs", async () => {
  const plan = await mod.planEnabledMigration({ globalPatterns: ["pa/*"], projectPatterns: undefined, models });
  assert.equal(plan.skipped, null);
  assert.deepEqual(plan.refs, ["pb/mc"]);
  assert.equal(plan.matched, 2);
  assert.equal(plan.total, 3);
});

test("plan: thinking-level pins are reported", async () => {
  const plan = await mod.planEnabledMigration({ globalPatterns: ["pa/*:high"], projectPatterns: undefined, models });
  assert.deepEqual(plan.pins, [
    { ref: "pa/ma", level: "high" },
    { ref: "pa/mb", level: "high" },
  ]);
});

test("plan: an allowlist that matches nothing clears instead of disabling everything", async () => {
  const plan = await mod.planEnabledMigration({ globalPatterns: ["nope/*"], projectPatterns: undefined, models });
  assert.equal(plan.skipped, "no-matches");
  assert.deepEqual(plan.refs, []);
  assert.deepEqual(plan.stalePatterns, ["nope/*"]);
});

test("migrate: writes disabledModels, backs up settings, removes enabledModels, idempotent", async () => {
  const settings = SettingsManager.create(cwd, agentDir);
  const report = await mod.migrateEnabledModelsOnce({ settings, models, agentDir });
  assert.equal(report.skipped, null);
  assert.deepEqual(report.refs, ["pb/mc"]);
  assert.ok(report.backup && existsSync(report.backup), "settings backup exists");

  const settingsOnDisk = JSON.parse(readFileSync(join(agentDir, "settings.json"), "utf8"));
  assert.equal(settingsOnDisk.enabledModels, undefined, "allowlist removed");
  const modelsOnDisk = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8"));
  assert.deepEqual(modelsOnDisk.disabledModels, ["pb/mc"], "denylist written");

  const reports = JSON.parse(readFileSync(join(agentDir, mod.MIGRATION_REPORT_FILE), "utf8"));
  assert.deepEqual(reports.reports[0].refs, ["pb/mc"]);
  assert.equal(reports.reports[0].backup, report.backup);

  // Idempotent: a fresh settings manager has no enabledModels, so nothing runs again.
  const again = SettingsManager.create(cwd, agentDir);
  assert.equal(await mod.migrateEnabledModelsOnce({ settings: again, models, agentDir }), null);
});

test("migrate: no allowlist -> null and no files touched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "migrate-empty-"));
  writeFileSync(join(dir, "settings.json"), JSON.stringify({}, null, 2));
  const settings = SettingsManager.create(cwd, dir);
  assert.equal(await mod.migrateEnabledModelsOnce({ settings, models, agentDir: dir }), null);
  assert.equal(existsSync(join(dir, "enabled-models-migration.json")), false);
  rmSync(dir, { recursive: true, force: true });
});
