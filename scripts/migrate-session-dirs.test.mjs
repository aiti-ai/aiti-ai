import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { promisify } from "node:util";

import { encodeSessionDir } from "./migrate-session-dirs.mjs";

const run = promisify(execFile);
const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "migrate-session-dirs.mjs");

function header(id, cwd) {
  return JSON.stringify({ type: "session", version: 3, id, timestamp: "2026-11-29T02:00:00.000Z", cwd }) + "\n";
}

function writeSession(file, id, cwd, lines) {
  mkdirSync(dirname(file), { recursive: true });
  const body = Array.from({ length: lines }, (_, i) => JSON.stringify({ type: "message", i }) + "\n").join("");
  writeFileSync(file, header(id, cwd) + body);
}

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "migrate-session-dirs-"));
  const agentDir = join(root, "agent");
  const sessions = join(agentDir, "sessions");
  const cwd = join(root, "proj");
  mkdirSync(sessions, { recursive: true });
  // Legacy (home-stripped) bucket name; the exact shape does not matter, only that
  // it differs from the directory pi computes from the header cwd.
  const legacy = join(sessions, "-proj");
  const canonical = join(sessions, encodeSessionDir(cwd));
  return { root, agentDir, sessions, cwd, legacy, canonical };
}

test("encodeSessionDir matches pi's encoding (posix + windows)", () => {
  assert.equal(encodeSessionDir("/home/wind/workspace/pi-work"), "--home-wind-workspace-pi-work--");
  assert.equal(encodeSessionDir("/tmp/proj-x"), "--tmp-proj-x--");
  assert.equal(encodeSessionDir("C:\\Users\\user"), "--C--Users-user--");
});

test("moves real history into the computed dir and quarantines the shell", async () => {
  const f = fixture();
  const idReal = "11111111-1111-4111-8111-111111111111";
  const idLegacyOnly = "22222222-2222-4222-8222-222222222222";
  const idAmbiguous = "33333333-3333-4333-8333-333333333333";
  const realName = "2026-11-29T02-00-00-000Z_" + idReal + ".jsonl";
  const shellName = "2026-11-29T02-30-00-000Z_" + idReal + ".jsonl";
  const legacyOnlyName = "2026-11-29T01-00-00-000Z_" + idLegacyOnly + ".jsonl";
  const ambA = "2026-11-29T03-00-00-000Z_" + idAmbiguous + ".jsonl";
  const ambB = "2026-11-29T03-30-00-000Z_" + idAmbiguous + ".jsonl";

  writeSession(join(f.legacy, realName), idReal, f.cwd, 40);
  writeSession(join(f.canonical, shellName), idReal, f.cwd, 3);
  writeSession(join(f.legacy, legacyOnlyName), idLegacyOnly, f.cwd, 10);
  writeSession(join(f.canonical, ambA), idAmbiguous, f.cwd, 20);
  writeSession(join(f.legacy, ambB), idAmbiguous, f.cwd, 18);
  writeFileSync(join(f.legacy, "broken.jsonl"), "not-json\n");

  const { stdout } = await run(process.execPath, [SCRIPT, "--agent-dir", f.agentDir, "--apply", "--json"]);
  const report = JSON.parse(stdout);

  // Real history now lives in the computed directory, same basename, byte-identical.
  const moved = join(f.canonical, realName);
  assert.ok(existsSync(moved), "real history moved into the canonical dir");
  assert.equal(readFileSync(moved, "utf8").split("\n").length, 42);
  // The shell was quarantined, not deleted.
  assert.ok(!existsSync(join(f.canonical, shellName)), "shell left the live bucket");
  assert.ok(existsSync(join(report.backupRoot, "quarantine", shellName)), "shell kept in quarantine");
  // Legacy-only session migrated too.
  assert.ok(existsSync(join(f.canonical, legacyOnlyName)));
  assert.ok(!existsSync(join(f.legacy, legacyOnlyName)));
  // Ambiguous duplicate is left alone with a warning.
  assert.ok(existsSync(join(f.canonical, ambA)));
  assert.ok(existsSync(join(f.legacy, ambB)));
  assert.ok(report.warnings.some((w) => w.includes(idAmbiguous)));
  // One file per resolved id inside the sessions tree.
  const all = readdirSync(f.sessions, { recursive: true }).filter((p) => String(p).endsWith(".jsonl"));
  const count = (id) => all.filter((p) => String(p).includes(id)).length;
  assert.equal(count(idReal), 1);
  assert.equal(count(idLegacyOnly), 1);
  assert.equal(count(idAmbiguous), 2);
  // Manifest records the backup of every applied operation.
  const manifest = JSON.parse(readFileSync(join(report.backupRoot, "MANIFEST.json"), "utf8"));
  assert.equal(manifest.manifest.length, report.applied.length);
  assert.ok(manifest.manifest.every((m) => m.sha256.length === 64));
});

test("dry run moves nothing", async () => {
  const f = fixture();
  const id = "44444444-4444-4444-8444-444444444444";
  const name = "2026-11-29T04-00-00-000Z_" + id + ".jsonl";
  writeSession(join(f.legacy, name), id, f.cwd, 12);

  const { stdout } = await run(process.execPath, [SCRIPT, "--agent-dir", f.agentDir, "--json"]);
  const report = JSON.parse(stdout);
  assert.equal(report.plan.length, 1);
  assert.equal(report.plan[0].kind, "move");
  assert.ok(existsSync(join(f.legacy, name)), "dry run must not move the file");
  assert.ok(!existsSync(join(f.canonical, name)));
});

test("--cwd and --id narrow the selection", async () => {
  const f = fixture();
  const other = join(f.root, "other");
  const idA = "55555555-5555-4555-8555-555555555555";
  const idB = "66666666-6666-4666-8666-666666666666";
  writeSession(join(f.legacy, "a_" + idA + ".jsonl"), idA, f.cwd, 5);
  writeSession(join(f.legacy, "b_" + idB + ".jsonl"), idB, other, 5);

  const a = JSON.parse((await run(process.execPath, [SCRIPT, "--agent-dir", f.agentDir, "--cwd", f.cwd, "--json"])).stdout);
  assert.deepEqual(a.plan.map((p) => p.id), [idA]);

  const b = JSON.parse((await run(process.execPath, [SCRIPT, "--agent-dir", f.agentDir, "--id", idB, "--json"])).stdout);
  assert.deepEqual(b.plan.map((p) => p.id), [idB]);
});

test("nested subagent artifacts are not session files (never moved into project buckets)", async () => {
  const f = fixture();
  const id = "44444444-4444-4444-8444-444444444444";
  const artifact = join(f.legacy, "2026-11-29T02-00-00-000Z_" + id, "55555555-5555-4555-8555-555555555555", "run-0", "session.jsonl");
  writeSession(artifact, "66666666-6666-4666-8666-666666666666", f.cwd, 5);

  const { stdout } = await run(process.execPath, [SCRIPT, "--agent-dir", f.agentDir, "--apply", "--json"]);
  const report = JSON.parse(stdout);

  assert.ok(existsSync(artifact), "artifact stays in its run directory");
  assert.ok(!existsSync(join(f.canonical, "session.jsonl")), "no session.jsonl hoisted into the bucket");
  assert.equal(report.applied.length, 0);
});
