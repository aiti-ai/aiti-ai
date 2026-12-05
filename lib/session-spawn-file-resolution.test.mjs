import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

// Spawn-time path resolution: a caller that only knows the session id must get the
// file located by id (project-bucket names are an encoding detail), and providers
// that own their storage must not be handed pi files at all.

const SID = "11111111-2222-4333-8444-555555555555";
const OTHER = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

async function sandbox(t) {
  const agentDir = await mkdtemp(join(tmpdir(), "pi-web-spawn-file-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(agentDir, { recursive: true, force: true });
  });
  const sessions = join(agentDir, "sessions");
  // Legacy (home-stripped) bucket name: nothing in the id says where it lives.
  const legacy = join(sessions, "-workspace-aiti-dev");
  await mkdir(legacy, { recursive: true });
  const file = join(legacy, `2026-11-29T00-00-00-000Z_${SID}.jsonl`);
  await writeFile(file, `${JSON.stringify({ type: "session", id: SID, cwd: "/home/pi/workspace/aiti-dev" })}\n`);
  return { sessions, legacy, file };
}

test("findSessionPathById: finds the file in a legacy bucket and verifies the header", async (t) => {
  const { sessions, file } = await sandbox(t);
  const { findSessionPathById } = await import("./session-reader.ts");
  assert.equal(await findSessionPathById(SID), file);
  assert.equal(await findSessionPathById(OTHER), null);
  // A file whose header disagrees with its name is not a match.
  const liar = join(sessions, "-workspace-other", `x_${OTHER}.jsonl`);
  await mkdir(join(sessions, "-workspace-other"), { recursive: true });
  await writeFile(liar, `${JSON.stringify({ type: "session", id: SID })}\n`);
  assert.equal(await findSessionPathById(OTHER), null, "header id is authoritative");
});

test("findSessionPathById: duplicate ids stay ambiguous (null) so callers fall back", async (t) => {
  const { sessions, legacy, file } = await sandbox(t);
  const twin = join(sessions, "-workspace-other", `y_${SID}.jsonl`);
  await mkdir(join(sessions, "-workspace-other"), { recursive: true });
  await writeFile(twin, `${JSON.stringify({ type: "session", id: SID })}\n`);
  const { findSessionPathById } = await import("./session-reader.ts");
  assert.equal(await findSessionPathById(SID), null);
  assert.equal(await findSessionPathById(SID), null, "stable across calls");
  assert.ok(file.startsWith(legacy));
});

test("resumesPiSessionFiles: only pi-family providers get a pi file", async () => {
  const jiti = (await import("jiti")).createJiti(import.meta.url, { interopDefault: true });
  const { resumesPiSessionFiles } = await jiti.import("./session/index.ts");
  assert.equal(resumesPiSessionFiles("local"), true);
  assert.equal(resumesPiSessionFiles("spawn"), true);
  assert.equal(resumesPiSessionFiles("spawn", "spawn"), true);
  assert.equal(resumesPiSessionFiles("acp", "acp"), false);
  assert.equal(resumesPiSessionFiles("claude-code", "claude-code"), false);
});

test("createSessionHandle: pi providers receive the located file, other backends do not", async (t) => {
  const { file } = await sandbox(t);
  const jiti = (await import("jiti")).createJiti(import.meta.url, { interopDefault: true });
  const session = await jiti.import("./session/index.ts");
  const providers = await jiti.import("./session/providers.ts");

  const seen = [];
  const fakeHandle = (id) => ({
    id, source: "test/spawn", capabilities: {}, cwd: "/tmp",
    prompt: async () => {}, abort: async () => {}, subscribe: () => () => {},
    dispose: async () => {}, alive: () => true, isAlive: () => true, isRunning: () => false,
    getMessages: async () => [], getModel: () => undefined,
  });
  providers.registerProvider({
    type: "spawn", label: "Fake spawn", maxCapabilities: {},
    createSession: async (options) => { seen.push({ type: "spawn", ...options }); return fakeHandle(options.sessionId); },
  });
  providers.registerProvider({
    type: "acp-test", label: "Fake ACP", maxCapabilities: {},
    createSession: async (options) => { seen.push({ type: "acp-test", ...options }); return fakeHandle(options.sessionId); },
  });

  const handle = await session.createSessionHandle({ sessionId: SID, providerType: "spawn" });
  assert.equal(handle.id, SID);
  assert.equal(seen.find((o) => o.type === "spawn").sessionFile, file, "pi provider gets the located path");

  await session.createSessionHandle({ sessionId: OTHER, providerType: "acp-test" });
  assert.equal(seen.find((o) => o.type === "acp-test").sessionFile, undefined, "foreign backend owns its storage");
});
