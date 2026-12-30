import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const agentDir = await mkdtemp(join(tmpdir(), "pi-web-autoname-agent-"));
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
process.env.PI_CODING_AGENT_DIR = agentDir;

const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { autoNameProviderOwned, autoNameForkFromInput, buildForkInputTranscript, findSessionFileOwner, planTitleModelAttempts, orderTitleModelAttempts, generateTitleForLiveSession } =
  await jiti.import("./session-auto-name.ts");
const { cacheSessionPath, invalidateSessionPathCache } = await jiti.import("./session-reader.ts");
const { putHandle, removeHandle } = await jiti.import("./session/handle-store.ts");
const { registerProvider } = await jiti.import("./session/providers.ts");

test.after(async () => {
  if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
  else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  await rm(agentDir, { recursive: true, force: true });
});

const fileEntries = async (path) =>
  (await readFile(path, "utf8")).trim().split("\n").map((line) => JSON.parse(line));

/** A session file with one user turn, cached in the path cache (route-level setup). */
function sessionOnDisk(t) {
  const manager = SessionManager.create(agentDir);
  manager.appendMessage({ role: "user", content: "帮我修登录页的 bug", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "已修复并验证。" }], timestamp: Date.now() });
  const id = manager.getSessionId();
  const path = manager.getSessionFile();
  cacheSessionPath(id, path);
  t.after(() => {
    invalidateSessionPathCache(id);
    removeHandle(id);
  });
  return { id, path };
}

function fakeHandle(id, { entries, model } = {}) {
  const sent = [];
  const handle = {
    id,
    source: "test/spawn",
    capabilities: { getMessages: true, renameSession: true },
    cwd: agentDir,
    prompt: async () => {},
    abort: async () => {},
    subscribe: () => () => {},
    dispose: async () => {},
    alive: () => true,
    isAlive: () => true,
    isRunning: () => false,
    getModel: () => model,
    getMessages: async () => entries,
    setSessionName: async (name) => { sent.push({ type: "set_session_name", name }); },
  };
  return { handle, sent };
}

test("provider-owned and live title calls leave maxTokens to the model (#2455)", async () => {
  const source = await readFile(new URL("./session-auto-name.ts", import.meta.url), "utf8");
  assert.doesNotMatch(source, /maxTokens/, "the fork auto-name path must not cap title requests either");
});

test("findSessionFileOwner returns the provider that claims the file", async (t) => {
  const previous = globalThis.__sessionProviders;
  globalThis.__sessionProviders = new Map();
  registerProvider({
    type: "owner",
    label: "Owner",
    maxCapabilities: {},
    ownsFile: (file) => file === "/claimed/file",
  });
  t.after(() => { globalThis.__sessionProviders = previous; });

  assert.equal((await findSessionFileOwner("/claimed/file"))?.type, "owner");
  assert.equal(await findSessionFileOwner("/other/file"), undefined);
});

test("autoNameProviderOwned cold file: transcript from disk, appends session_info, last-writer-wins", async (t) => {
  const { id, path } = sessionOnDisk(t);
  let seen;
  const result = await autoNameProviderOwned(id, path, async (system, userText) => {
    seen = { system, userText };
    return { text: '"登录页修复"', usage: { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, total: 12 } };
  });
  assert.equal(result.title, "登录页修复");
  assert.deepEqual(result.usage, { input: 10, output: 2, cacheRead: 0, cacheWrite: 0, total: 12 });
  assert.match(seen.system, /name/i);
  assert.match(seen.userText, /修登录页的 bug/);

  const infos = (await fileEntries(path)).filter((e) => e.type === "session_info");
  assert.equal(infos.length, 1);
  assert.equal(infos[0].name, "登录页修复");
});

test("autoNameProviderOwned live handle: get_messages for the transcript, set_session_name RPC for the write, file untouched", async (t) => {
  const { id, path } = sessionOnDisk(t);
  const { handle, sent } = fakeHandle(id, {
    entries: [{ type: "message", message: { role: "user", content: "live session prompt", timestamp: 1 } }],
    model: { provider: "test", id: "test-model" },
  });
  putHandle(handle);

  const result = await autoNameProviderOwned(id, path, async (system, userText) => {
    assert.match(userText, /live session prompt/);
    return { text: "Live naming" };
  });
  assert.equal(result.title, "Live naming");
  assert.equal(result.usage, undefined);
  assert.deepEqual(sent, [{ type: "set_session_name", name: "Live naming" }]);

  const infos = (await fileEntries(path)).filter((e) => e.type === "session_info");
  assert.equal(infos.length, 0, "a live backend must be renamed through its RPC, never on disk");
});

test("autoNameProviderOwned without a live handle and without invocable text rejects before invoking", async (t) => {
  const manager = SessionManager.create(agentDir);
  // No messages: only the session header exists.
  const id = manager.getSessionId();
  const path = manager.getSessionFile();
  cacheSessionPath(id, path);
  t.after(() => invalidateSessionPathCache(id));

  let called = false;
  await assert.rejects(
    () => autoNameProviderOwned(id, path, async () => { called = true; return { text: "x" }; }),
    /usable text/,
  );
  assert.equal(called, false);
});

test("generateTitleForLiveSession: live transcript through our own invocator, no runtime write", async () => {
  const source = {
    agent: {
      state: {
        messages: [
          { role: "user", content: "running session prompt", timestamp: 1 },
          { role: "assistant", content: [{ type: "text", text: "working on it" }], timestamp: 2 },
        ],
        model: { provider: "session-prov", id: "session-model" },
      },
    },
  };
  let seen;
  const result = await generateTitleForLiveSession("live-id", source, async (system, userText) => {
    seen = { system, userText };
    return { text: "Running title" };
  });
  assert.equal(result.title, "Running title");
  assert.match(seen.system, /name/i);
  assert.match(seen.userText, /running session prompt/);
  assert.match(seen.userText, /working on it/);
});

test("autoNameProviderOwned requireLiveWrite: no live handle refuses with 409 and writes nothing", async (t) => {
  const { id, path } = sessionOnDisk(t);
  let called = false;
  await assert.rejects(
    () => autoNameProviderOwned(id, path, async () => { called = true; return { text: "Should not happen" }; }, { requireLiveWrite: true }),
    (e) => e.status === 409,
  );
  assert.equal(called, false, "the refusal happens before the model call");
  const infos = (await fileEntries(path)).filter((e) => e.type === "session_info");
  assert.equal(infos.length, 0, "never append on disk behind a live owner's back");
});

test("planTitleModelAttempts: session model first, combo session model skipped, duplicates collapse", () => {
  const candidates = [
    { provider: "cheap", modelId: "small" },
    { provider: "other", modelId: "mid" },
  ];
  assert.deepEqual(
    planTitleModelAttempts({ provider: "session-prov", id: "m1" }, candidates).map((a) => a.provider),
    ["session-prov", "cheap", "other"],
  );
  // Combo providers have no core-side endpoint: never spend an attempt on them.
  assert.deepEqual(
    planTitleModelAttempts({ provider: "combo", id: "m1" }, candidates, new Set(["combo"])).map((a) => a.provider),
    ["cheap", "other"],
  );
  // The same model as the session's own is not retried twice.
  assert.deepEqual(
    planTitleModelAttempts({ provider: "cheap", id: "small" }, candidates).map((a) => `${a.provider}/${a.modelId}`),
    ["cheap/small", "other/mid"],
  );
  // An empty plan still tries invokeAI's default.
  assert.deepEqual(planTitleModelAttempts(undefined, []), [{}]);
});

test("orderTitleModelAttempts: recent winners first, fresh failures skipped, stale ones retried", () => {
  const plan = [
    { provider: "a", modelId: "1" },
    { provider: "b", modelId: "2" },
    { provider: "c", modelId: "3" },
  ];
  const now = 1_000_000;
  const memo = { failed: new Map([["a/1", now + 1000]]), good: ["c/3"] };
  assert.deepEqual(
    orderTitleModelAttempts(plan, memo, now).map((a) => a.provider),
    ["c", "b"],
  );
  // Expired failure: comes back in its planned slot.
  assert.deepEqual(
    orderTitleModelAttempts(plan, memo, now + 2000).map((a) => a.provider),
    ["c", "a", "b"],
  );
  // Everything failed → retry all (the environment may have been fixed).
  const allFailed = { failed: new Map(plan.map((a) => [`${a.provider}/${a.modelId}`, now + 1000])), good: [] };
  assert.equal(orderTitleModelAttempts(plan, allFailed, now).length, 3);
});

/** A fork file: header parentSession + the inherited branch + the fork placeholder name. */
function forkOnDisk(t, { name = "Source title · 3f9a" } = {}) {
  const manager = SessionManager.create(agentDir, undefined, { parentSession: "/tmp/source.jsonl" });
  manager.appendMessage({ role: "user", content: "旧的上下文", timestamp: Date.now() });
  manager.appendMessage({ role: "assistant", content: "旧回复", timestamp: Date.now() });
  if (name) manager.appendSessionInfo(name);
  // The first new input is already persisted when the route runs.
  manager.appendMessage({ role: "user", content: "把登录页改成暗色主题", timestamp: Date.now() });
  const id = manager.getSessionId();
  const path = manager.getSessionFile();
  cacheSessionPath(id, path);
  t.after(() => invalidateSessionPathCache(id));
  return { id, path };
}

test("buildForkInputTranscript: source title + inherited tail + the new input, marked as the direction", () => {
  const transcript = buildForkInputTranscript({
    text: "把登录页改成暗色主题",
    sourceTitle: "Source title",
    inherited: [
      { role: "user", content: "旧的上下文", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "旧回复" }], timestamp: 2 },
    ],
  });
  assert.match(transcript, /forked from: Source title/);
  assert.match(transcript, /旧的上下文/);
  assert.match(transcript, /旧回复/);
  assert.match(transcript, /first message after the fork[\s\S]*把登录页改成暗色主题/);
});

test("autoNameForkFromInput: names from the first new input, with a little inherited context", async (t) => {
  const { id, path } = forkOnDisk(t);
  const calls = [];
  const result = await autoNameForkFromInput(id, path, "把登录页改成暗色主题", async (system, userText) => {
    calls.push({ system, userText });
    return { text: "登录页暗色主题" };
  });
  assert.equal(result.title, "登录页暗色主题");
  assert.equal(calls.length, 1);
  assert.match(calls[0].userText, /Source title/);
  assert.match(calls[0].userText, /旧回复/);
  assert.match(calls[0].userText, /把登录页改成暗色主题/);
  // The just-sent input is not repeated as inherited context.
  assert.equal(calls[0].userText.split("把登录页改成暗色主题").length - 1, 1);
  assert.equal(SessionManager.open(path).getSessionName(), "登录页暗色主题");
});

test("autoNameForkFromInput: a renamed fork is never overwritten", async (t) => {
  const { id, path } = forkOnDisk(t, { name: "我自己起的名字" });
  let invoked = false;
  await assert.rejects(
    autoNameForkFromInput(id, path, "新输入", async () => { invoked = true; return { text: "不该出现" }; }),
    (e) => e.status === 409,
  );
  assert.equal(invoked, false);
  assert.equal(SessionManager.open(path).getSessionName(), "我自己起的名字");
});

test("autoNameForkFromInput: a branch fork that inherited the source's name is still named", async (t) => {
  const source = SessionManager.create(agentDir);
  source.appendMessage({ role: "user", content: "源会话的输入", timestamp: Date.now() });
  source.appendSessionInfo("源会话名字");
  // The inherited entry must be older than the fork header (same-millisecond is
  // treated as a rename on purpose).
  await new Promise((r) => setTimeout(r, 2));
  const opened = SessionManager.open(source.getSessionFile());
  const forkedPath = opened.createBranchedSession(opened.getLeafId());
  const forkId = opened.getSessionId();
  cacheSessionPath(forkId, forkedPath);
  t.after(() => invalidateSessionPathCache(forkId));
  // A branch fork copies the name entry; it is older than the fork header.
  assert.equal(SessionManager.open(forkedPath).getSessionName(), "源会话名字");
  const result = await autoNameForkFromInput(forkId, forkedPath, "新的方向", async () => ({ text: "新方向标题" }));
  assert.equal(result.title, "新方向标题");
});

test("autoNameForkFromInput: a live backend is renamed through its RPC, never on disk", async (t) => {
  const { id, path } = forkOnDisk(t);
  const { handle, sent } = fakeHandle(id, {
    entries: [
      { type: "message", message: { role: "user", content: "旧输入", timestamp: 1 } },
      { type: "message", message: { role: "assistant", content: "旧回复", timestamp: 2 } },
      { type: "message", message: { role: "user", content: "新的输入", timestamp: 3 } },
    ],
    model: { provider: "test", id: "test-model" },
  });
  putHandle(handle);
  t.after(() => removeHandle(id));
  const result = await autoNameForkFromInput(id, path, "新的输入", async (system, userText) => {
    assert.match(userText, /旧回复/);
    assert.doesNotMatch(userText, /新的输入[\s\S]*新的输入/, "the new input is not repeated as inherited context");
    return { text: "实时命名" };
  });
  assert.equal(result.title, "实时命名");
  assert.deepEqual(sent, [{ type: "set_session_name", name: "实时命名" }]);
  assert.equal((await fileEntries(path)).filter((e) => e.type === "session_info").length, 1, "only the fork placeholder is on disk");
});

test("autoNameForkFromInput requireLiveWrite: no live handle refuses and writes nothing", async (t) => {
  const { id, path } = forkOnDisk(t);
  await assert.rejects(
    autoNameForkFromInput(id, path, "新的输入", async () => ({ text: "不应写入" }), { requireLiveWrite: true }),
    (e) => e.status === 409,
  );
  assert.equal(SessionManager.open(path).getSessionName(), "Source title · 3f9a");
});

test("autoNameForkFromInput: refuses non-forks and command input", async (t) => {
  const manager = SessionManager.create(agentDir);
  manager.appendSessionInfo("普通会话");
  const id = manager.getSessionId();
  const path = manager.getSessionFile();
  cacheSessionPath(id, path);
  t.after(() => invalidateSessionPathCache(id));
  await assert.rejects(autoNameForkFromInput(id, path, "hi", async () => ({ text: "x" })), (e) => e.status === 409);
  const fork = forkOnDisk(t);
  await assert.rejects(autoNameForkFromInput(fork.id, fork.path, "/model", async () => ({ text: "x" })), (e) => e.status === 409);
});
