import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runUpdater, updateCliGroup } from "./update.ts";

const home = mkdtempSync(join(tmpdir(), "agent-cli-update-"));
test.after(() => rmSync(home, { recursive: true, force: true }));

const script = (name, body) => {
  const file = join(home, name);
  writeFileSync(file, body);
  return file;
};

const group = (over = {}) => ({
  key: "/x/cli",
  program: process.execPath,
  programArgs: [],
  versionArgs: [],
  managed: false,
  providerTypes: ["a/one"],
  update: { kind: "self", args: [] },
  ...over,
});

const check = (over = {}) => ({ id: "/x/cli", program: "/x/cli", providerTypes: ["a/one"], managed: false, state: "update-available", installedVersion: "1.2.3", latestVersion: "1.2.4", ...over });

function deps(over = {}) {
  const attempts = [];
  const base = {
    tools: {},
    inUseProviderTypes: new Set(),
    now: () => 1_000_000,
    acquireLock: async () => async () => {},
    readAttempts: async () => ({}),
    recordAttempt: async (attempt) => { attempts.push(attempt); },
    probe: async () => ({ version: "1.2.4", output: "", exitCode: 0, timedOut: false }),
    forgetVersion: () => {},
    runUpdater: async () => ({ ok: true, exitCode: 0, output: "updated" }),
    ...over,
  };
  return { deps: base, attempts };
}

test("a successful update is verified against the target version", async () => {
  const { deps: d, attempts } = deps();
  const answer = await updateCliGroup(group(), check(), d);
  assert.equal(answer.ok, true);
  assert.equal(answer.status, 200);
  assert.equal(answer.verified, true);
  assert.equal(answer.installedAfter, "1.2.4");
  assert.deepEqual(attempts.map((a) => a.outcome), ["pending", "succeeded"]);
});

test("a busy CLI is refused before any lock or process", async () => {
  let locked = 0;
  const { deps: d } = deps({ inUseProviderTypes: new Set(["a/one"]), acquireLock: async () => { locked++; return async () => {}; } });
  const answer = await updateCliGroup(group(), check(), d);
  assert.equal(answer.status, 409);
  assert.equal(answer.reason, "busy");
  assert.equal(locked, 0);
});

test("a held lock is refused and the lock is released afterwards", async () => {
  let released = 0;
  const { deps: d } = deps({ acquireLock: async () => { released++; return null; } });
  const answer = await updateCliGroup(group(), check(), d);
  assert.equal(answer.status, 409);
  assert.equal(answer.reason, "locked");
  assert.equal(released, 1);

  let unlock = 0;
  const { deps: d2 } = deps({ acquireLock: async () => async () => { unlock++; } });
  await updateCliGroup(group(), check(), d2);
  assert.equal(unlock, 1);
});

test("manual-only and missing plans answer 423 with the command", async () => {
  const manual = await updateCliGroup(group({ update: { kind: "manual", command: "brew upgrade x" } }), check(), deps().deps);
  assert.equal(manual.status, 423);
  assert.equal(manual.command, "brew upgrade x");
  const none = await updateCliGroup(group({ update: undefined }), check(), deps().deps);
  assert.equal(none.status, 423);
  assert.equal(none.reason, "no-plan");
});

test("auto updates respect the failure cooldown; manual ones do not", async () => {
  const previous = { "claude::1.2.4": { cliId: "claude", targetVersion: "1.2.4", outcome: "failed", attemptedAt: 999_999 } };
  const readAttempts = async () => previous;
  const auto = await updateCliGroup(group(), check({ id: "claude" }), deps({ readAttempts, auto: true }).deps);
  assert.equal(auto.reason, "cooldown");
  const manual = await updateCliGroup(group(), check({ id: "claude" }), deps({ readAttempts, auto: false }).deps);
  assert.equal(manual.ok, true);
});

test("a failed installer records a failed attempt", async () => {
  const { deps: d, attempts } = deps({ runUpdater: async () => ({ ok: false, exitCode: 3, output: "boom" }) });
  const answer = await updateCliGroup(group(), check(), d);
  assert.equal(answer.ok, false);
  assert.equal(answer.status, 500);
  assert.deepEqual(attempts.map((a) => a.outcome), ["pending", "failed"]);
});

test("the real updater stops a hanging installer at the idle limit", async () => {
  const hang = script("hang.mjs", "setTimeout(() => {}, 5000)");
  const started = Date.now();
  const result = await runUpdater({ argv: [process.execPath, hang], idleMs: 300, maxMs: 5000, cwd: home });
  assert.equal(result.ok, false);
  assert.match(result.stoppedBecause, /no output/);
  assert.ok(Date.now() - started < 4000);
});

test("the real updater keeps the output tail and the exit code", async () => {
  const noisy = script("noisy.mjs", "console.log('x'.repeat(500)); console.error('tail-marker'); process.exit(2)");
  const result = await runUpdater({ argv: [process.execPath, noisy], maxOutputBytes: 100, cwd: home });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 2);
  assert.ok(result.output.length <= 100);
  assert.match(result.output, /tail-marker/);
});

test("the updater runs an argv without a shell", async () => {
  const marker = join(home, "marker");
  const writer = script("writer.mjs", `import { writeFileSync } from "node:fs"; writeFileSync(${JSON.stringify(marker)}, "yes")`);
  const result = await runUpdater({ argv: [process.execPath, writer], cwd: home });
  assert.equal(result.ok, true);
  assert.equal(readFileSync(marker, "utf8"), "yes");
});
