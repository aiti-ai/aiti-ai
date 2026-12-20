import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const {
  getBootResumePath,
  readBootResumeSnapshot,
  isBootResumeGlobalEnabled,
  isBootResumeSessionEnabled,
  setBootResumeGlobal,
  setBootResumeSession,
  validBootResumeSessionId,
  MAX_BOOT_RESUME_SESSIONS,
} = await import("./boot-resume.ts");

const dirs = [];
function newAgentDir() {
  const dir = mkdtempSync(join(tmpdir(), "piweb-boot-resume-"));
  dirs.push(dir);
  return dir;
}
test.after(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

test("defaults to everything off", () => {
  const dir = newAgentDir();
  assert.deepEqual(readBootResumeSnapshot(undefined, dir), { globalEnabled: false });
  assert.deepEqual(readBootResumeSnapshot("s1", dir), { globalEnabled: false, sessionEnabled: false });
});

test("global and session switches are independent", async () => {
  const dir = newAgentDir();
  await setBootResumeSession("s1", true, dir);
  assert.deepEqual(await setBootResumeGlobal(true, dir), { globalEnabled: true });
  assert.deepEqual(readBootResumeSnapshot("s1", dir), { globalEnabled: true, sessionEnabled: true });
  // Turning the master off keeps the marks: they just do not take effect.
  await setBootResumeGlobal(false, dir);
  assert.equal(isBootResumeGlobalEnabled(dir), false);
  assert.equal(isBootResumeSessionEnabled("s1", dir), true);
});

test("a corrupt file reads as off and is set aside on the next write", async () => {
  const dir = newAgentDir();
  writeFileSync(getBootResumePath(dir), "{not json");
  assert.deepEqual(readBootResumeSnapshot("s1", dir), { globalEnabled: false, sessionEnabled: false });
  await setBootResumeGlobal(true, dir);
  assert.equal(isBootResumeGlobalEnabled(dir), true);
});

test("hazardous and malformed entries are ignored", async () => {
  const dir = newAgentDir();
  writeFileSync(
    getBootResumePath(dir),
    '{"version":1,"sessions":{"__proto__":{"enabled":true},"ok":{"enabled":true},"bad":{"enabled":"yes"}}}',
  );
  assert.equal(isBootResumeSessionEnabled("ok", dir), true);
  assert.equal(readBootResumeSnapshot("bad", dir).sessionEnabled, false);
  assert.equal(validBootResumeSessionId("__proto__"), false);
  await assert.rejects(setBootResumeSession("__proto__", true, dir));
});

test("the session map is capped, newest kept", async () => {
  const dir = newAgentDir();
  const sessions = {};
  for (let i = 0; i < MAX_BOOT_RESUME_SESSIONS + 5; i++) sessions[`s${i}`] = { enabled: true, updatedAt: i };
  writeFileSync(getBootResumePath(dir), JSON.stringify({ version: 1, global: { enabled: false, updatedAt: 0 }, sessions }));
  await setBootResumeSession("fresh", true, dir);
  const raw = JSON.parse(readFileSync(getBootResumePath(dir), "utf8"));
  assert.equal(Object.keys(raw.sessions).length, MAX_BOOT_RESUME_SESSIONS);
  assert.equal(raw.sessions.fresh.enabled, true);
  assert.equal(raw.sessions.s0, undefined);
});
