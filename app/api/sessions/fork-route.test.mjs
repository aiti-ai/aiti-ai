import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, readFileSync, rmSync, unlinkSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

const routeSource = await readFile(new URL("./[id]/fork/route.ts", import.meta.url), "utf8");
const jiti = createJiti(import.meta.url, {
  alias: { "@": process.cwd() },
  interopDefault: true,
  moduleCache: false,
});
const { POST: forkSession } = await jiti.import("./[id]/fork/route.ts");
const { GET: getSessionList } = await jiti.import("./route.ts");
const {
  getSessionListVersion,
  invalidateSessionListCache,
  invalidateSessionPathCache,
  listAllSessions,
  readSessionHeader,
} = await jiti.import("../../../lib/session-reader.ts");
const { buildSessionTree } = await jiti.import("../../../lib/session-tree.ts");
const { ensurePlaceholder, placeholderByUuid, resetPlaceholderCacheForTest } = await jiti.import("../../../lib/session/placeholder.ts");
const { SessionManager } = await jiti.import("@earendil-works/pi-coding-agent");

/** A scratch agent dir with one branched session: u1 → a1, then u1 → a2 (the file's leaf). */
async function scratchSession(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-fork-route-"));
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  const previousHome = process.env.HOME;
  const previousUserProfile = process.env.USERPROFILE;
  const previousRegistry = globalThis.__piSessions;
  process.env.PI_CODING_AGENT_DIR = dir;
  process.env.HOME = join(dir, "home");
  process.env.USERPROFILE = join(dir, "home");
  invalidateSessionListCache();
  const manager = SessionManager.create(join(dir, "project"), join(dir, "sessions", "project"));
  const u1 = manager.appendMessage({ role: "user", content: "Fork me", timestamp: Date.now() });
  const a1 = manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "first" }], timestamp: Date.now() });
  manager.branch(u1);
  const a2 = manager.appendMessage({ role: "assistant", content: [{ type: "text", text: "second" }], timestamp: Date.now() });
  const id = manager.getSessionId();
  const forked = [];
  t.after(async () => {
    globalThis.__piSessions = previousRegistry;
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
    if (previousUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousUserProfile;
    for (const sessionId of [id, ...forked]) invalidateSessionPathCache(sessionId);
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, manager, id, path: manager.getSessionFile(), a1, a2, forked };
}

const JSON_HEADERS = { host: "localhost", "Content-Type": "application/json" };

function post(id, headers = JSON_HEADERS, body = {}) {
  return forkSession(
    new Request(`http://localhost/api/sessions/${id}/fork`, { method: "POST", headers, body: JSON.stringify(body) }),
    { params: Promise.resolve({ id }) },
  );
}

function assistantTexts(path) {
  return readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line))
    .filter((entry) => entry.type === "message" && entry.message.role === "assistant")
    .map((entry) => entry.message.content[0].text);
}

/** An open wrapper as the route sees it: alive, its file, its in-memory leaf. */
function fakeWrapper({ sessionFile, leafId, running, knownIds }) {
  return {
    isAlive: () => true,
    isRunning: () => running,
    sessionFile,
    inner: { sessionManager: { getLeafId: () => leafId, getEntry: (entryId) => (knownIds.includes(entryId) ? { id: entryId } : undefined) } },
  };
}

test("forks an idle session on disk without starting it, and the copy is a row of its own", async (t) => {
  const source = await scratchSession(t);
  const versionBefore = getSessionListVersion();
  const response = await post(source.id);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  source.forked.push(body.sessionId);
  assert.notEqual(body.sessionId, source.id);
  assert.equal(body.session.id, body.sessionId);
  assert.deepEqual(body.session.relation, { kind: "fork", originSessionId: source.id });
  assert.equal(body.session.parentSessionId, source.id);
  assert.equal(body.session.cwd, join(source.dir, "project"));
  assert.equal(typeof body.session.projectKey, "string", "grouped like any listed session");
  assert.equal(body.session.firstMessage, "Fork me");
  // Named after the source's title plus a short random suffix, already in the row.
  assert.match(body.session.name, /^Fork me · [0-9a-f]{4}$/);
  assert.equal(SessionManager.open(source.path).getSessionName(), undefined, "the source keeps no name");
  assert.ok(getSessionListVersion() > versionBefore, "other windows hear of the copy");
  // The file's leaf branch, and no AgentSession was started for it.
  assert.deepEqual(assistantTexts(body.session.path), ["second"]);
  assert.equal(globalThis.__piSessions?.has(source.id) ?? false, false);

  const list = await (await getSessionList(new Request("http://localhost/api/sessions"))).json();
  const listed = list.sessions.find((session) => session.id === body.sessionId);
  assert.ok(listed, "the list has the copy");
  assert.equal(listed.modified, body.session.modified, "the row does not move when the list replaces it");
  assert.equal(listed.projectKey, body.session.projectKey);
  assert.equal(listed.name, body.session.name);
  assert.deepEqual(listed.relation, { kind: "fork", originSessionId: source.id });
  const { rows } = buildSessionTree({
    sessions: list.sessions,
    uiState: { version: 1, revision: 0, sessions: {}, projects: {} },
    runningIds: new Set(),
    unreadIds: new Set(),
    selectedSessionId: body.sessionId,
    currentProject: { key: body.session.projectKey, root: body.session.projectRoot },
    groupExpansion: {},
    moreShown: {},
    pinnedCollapsed: false,
  });
  assert.deepEqual(
    rows.filter((row) => row.kind === "session").map((row) => row.key).sort(),
    [`session:group:${body.sessionId}`, `session:group:${source.id}`].sort(),
  );
});

test("an open wrapper's leaf is the branch forked, unless the file moved past an idle wrapper", async (t) => {
  const source = await scratchSession(t);
  const knownIds = source.manager.getEntries().map((entry) => entry.id);
  globalThis.__piSessions = new Map([[source.id, fakeWrapper({ sessionFile: source.path, leafId: source.a1, running: true, knownIds })]]);
  const live = await (await post(source.id)).json();
  source.forked.push(live.sessionId);
  assert.deepEqual(assistantTexts(live.session.path), ["first"], "the branch the open session shows, also while it runs");

  // Another pi process appended to the file: an idle wrapper is behind it,
  // so the file's leaf is forked, as a page load would show it.
  appendFileSync(source.path, `${JSON.stringify({ type: "session_info", id: "ext00001", parentId: source.a2, timestamp: new Date().toISOString(), name: "Renamed in the CLI" })}\n`);
  globalThis.__piSessions = new Map([[source.id, fakeWrapper({ sessionFile: source.path, leafId: source.a1, running: false, knownIds })]]);
  const behind = await (await post(source.id)).json();
  source.forked.push(behind.sessionId);
  assert.deepEqual(assistantTexts(behind.session.path), ["second"]);
  assert.match(behind.session.name, /^Renamed in the CLI · [0-9a-f]{4}$/);
  assert.match(live.session.name, /^Fork me · [0-9a-f]{4}$/);
});

test("refusals: unknown session, unsaved wrapper, no JSON content type", async (t) => {
  const source = await scratchSession(t);
  const versionBefore = getSessionListVersion();
  const missing = await post("no-such-session");
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).code, "not_found");
  assert.ok(getSessionListVersion() > versionBefore, "a stale row is dropped on the next load");

  globalThis.__piSessions = new Map([["transient", fakeWrapper({ sessionFile: join(source.dir, "sessions", "project", "unwritten.jsonl"), leafId: "u1", running: true, knownIds: [] })]]);
  const unsaved = await post("transient");
  assert.equal(unsaved.status, 409);
  assert.equal((await unsaved.json()).code, "unsaved");

  const plain = await post(source.id, { host: "localhost", "Content-Type": "text/plain" });
  assert.equal(plain.status, 415);
  assert.equal((await plain.json()).code, "request-denied");
});

test("a source deleted behind its cached path is not found, forgotten and dropped from the list", async (t) => {
  const source = await scratchSession(t);
  // The sidebar's list has cached every path; the pi CLI then deletes the file.
  assert.ok((await listAllSessions()).some((session) => session.id === source.id));
  assert.equal(globalThis.__piSessionPathCache?.has(source.id), true);
  unlinkSync(source.path);
  const versionBefore = getSessionListVersion();
  const response = await post(source.id);
  assert.equal(response.status, 404);
  assert.equal((await response.json()).code, "not_found");
  assert.equal(globalThis.__piSessionPathCache.has(source.id), false, "the dead path is not served again");
  assert.ok(getSessionListVersion() > versionBefore, "the next list load drops its row");
});

test("{ cwd } forks a session whose folder is gone into that folder, as pi 1.5.2's Fork does", async (t) => {
  const source = await scratchSession(t);
  // The fixture's project folder was never made: it is the folder that is gone.
  const moved = join(source.dir, "moved");
  mkdirSync(moved);
  const versionBefore = getSessionListVersion();

  const response = await post(source.id, JSON_HEADERS, { cwd: moved });
  assert.equal(response.status, 200);
  const body = await response.json();
  source.forked.push(body.sessionId);
  assert.notEqual(body.sessionId, source.id);
  assert.equal(body.session.cwd, moved);
  assert.deepEqual(body.session.relation, { kind: "fork", originSessionId: source.id });
  // The whole session, every branch, with no name of its own: it keeps the source's title.
  assert.deepEqual(assistantTexts(body.session.path), ["first", "second"]);
  assert.equal(body.session.name, undefined);
  assert.equal(body.session.firstMessage, "Fork me");
  assert.ok(getSessionListVersion() > versionBefore);
  assert.equal(globalThis.__piSessions?.has(source.id) ?? false, false, "no AgentSession was started");
  const list = await (await getSessionList(new Request("http://localhost/api/sessions"))).json();
  assert.ok(list.sessions.some((session) => session.id === body.sessionId && session.cwd === body.session.cwd));
});

test("{ cwd } refusals: a relative or missing folder, a source whose folder still exists", async (t) => {
  const source = await scratchSession(t);
  const target = join(source.dir, "target");
  mkdirSync(target);
  mkdirSync(join(source.dir, "project"));
  const exists = await post(source.id, JSON_HEADERS, { cwd: target });
  assert.equal(exists.status, 409);
  assert.equal((await exists.json()).code, "cwd-exists");

  rmSync(join(source.dir, "project"), { recursive: true, force: true });
  for (const cwd of ["", "relative/folder", null, 42]) {
    const invalid = await post(source.id, JSON_HEADERS, { cwd });
    assert.equal(invalid.status, 400);
    assert.equal((await invalid.json()).code, "cwd-invalid");
  }
  const missing = await post(source.id, JSON_HEADERS, { cwd: join(target, "nowhere") });
  assert.equal(missing.status, 400);
  const refusal = await missing.json();
  assert.equal(refusal.code, "cwd-invalid");
  assert.match(refusal.error, /Directory does not exist: .*nowhere/);
  const side = await post(source.id, JSON_HEADERS, { cwd: target, side: true });
  assert.equal(side.status, 400);
});

test("the route never starts, prompts or forks an AgentSession on the pi-file path", () => {
  assert.doesNotMatch(routeSource, /startRpcSession|shutdown\(|\.prompt\(/);
  assert.match(routeSource, /if \(!isApiRequestAllowed\(req\)\) return refusal\(403, "request-denied"/);
  assert.match(routeSource, /if \(!hasJsonContentType\(req\)\) return refusal\(415, "request-denied"/);
  // The only backend command is the external whole-session fork; pi sessions stay file-level.
  const external = routeSource.slice(
    routeSource.indexOf("async function forkExternalSession"),
    routeSource.indexOf("pi's Fork into another folder"),
  );
  assert.match(external, /wrapped\.send\(\{ type: "fork_branch" \}\)/);
  assert.doesNotMatch(external, /startRpcSession|\.fork\(|\.prompt\(|shutdown\(/);
  // 合并注（#1469 side chats）：同一 handler 按 side 分派 createSideSession / forkSessionBranch。
  assert.match(routeSource, /const fork = side \? createSideSession\(sourcePath, liveLeafId, sideName\) : forkSessionBranch\(sourcePath, liveLeafId, sourceTitle\);\s*cacheSessionPath\(fork\.sessionId, fork\.path\);\s*invalidateSessionListCache\(\);/);
  // The source's title is the one await before the copy; the leaf is read after it.
  // 合并注（#1469）：side 分派需要先探测打开的 wrapper（side 命名），因此首个
  // getRpcSession 在 title 之前——顺序断言以「叶子读取」（第二个 wrapper）为锚。
  const title = routeSource.indexOf("await readForkSourceTitle(sourcePath);"); // 合并适配：side 分派使 title 条件化
  const leaf = routeSource.lastIndexOf("const wrapper = getRpcSession(id);");
  assert.ok(title >= 0 && title < leaf, "the title is read before the leaf");
  assert.doesNotMatch(routeSource.slice(leaf, routeSource.indexOf("const fork = ")), /await /);
  // The row is read once the name is written.
  assert.ok(routeSource.indexOf("await readSessionInfo(fork.path)") > routeSource.indexOf("const fork = "));
});

// ── External backend sessions (placeholder rows) ──────────────────────────────
// The sidebar's identity for an external agent session is the placeholder uuid;
// its backend store is not a pi file. When the live handle declares forkSession,
// the route drives the backend and records the child as a new placeholder row.

const QODER_SRC_SID = "sess-src-1";
const QODER_CHILD_SID = "sess-child-1";

function fakeExternalHandle({ cwd, caps = { forkSession: true } } = {}) {
  const listeners = new Set();
  return {
    id: `qodercn:${QODER_SRC_SID}`,
    source: "aiti-qoder-agent/qoder-cn",
    cwd,
    capabilities: { steer: false, ...caps },
    prompt: async () => {},
    abort: async () => {},
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    dispose: async () => {},
    alive: () => true,
    isRunning: () => false,
    getModel: () => ({ id: "auto", provider: "qoder" }),
    ...(caps.forkSession === false ? {} : {
      forkSession: async () => ({ sessionId: `qodercn:${QODER_CHILD_SID}` }),
    }),
  };
}

/** A sandboxed external session: placeholder row + a live handle registered at its uuid. */
async function scratchExternal(t, { live = true, caps } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-fork-ext-"));
  const previous = {
    agentDir: process.env.PI_CODING_AGENT_DIR,
    dataDir: process.env.PI_WEB_DATA_DIR,
    home: process.env.HOME,
    profile: process.env.USERPROFILE,
    handles: globalThis.__sessionHandles,
    sessions: globalThis.__piSessions,
  };
  process.env.PI_CODING_AGENT_DIR = join(dir, "agent");
  process.env.PI_WEB_DATA_DIR = join(dir, "web-data");
  process.env.HOME = join(dir, "home");
  process.env.USERPROFILE = join(dir, "home");
  resetPlaceholderCacheForTest();
  invalidateSessionListCache();
  const placeholder = ensurePlaceholder({
    extId: `qodercn:${QODER_SRC_SID}`,
    agent: "qodercn",
    cwd: join(dir, "project"),
    name: "[qodercn] 源会话",
  });
  assert.ok(placeholder);
  globalThis.__sessionHandles = new Map(live ? [[placeholder.uuid, fakeExternalHandle({ cwd: join(dir, "project"), caps })]] : []);
  globalThis.__piSessions = new Map();
  t.after(async () => {
    globalThis.__sessionHandles = previous.handles;
    globalThis.__piSessions = previous.sessions;
    for (const [key, value] of [["PI_CODING_AGENT_DIR", previous.agentDir], ["PI_WEB_DATA_DIR", previous.dataDir], ["HOME", previous.home], ["USERPROFILE", previous.profile]]) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    resetPlaceholderCacheForTest();
    invalidateSessionPathCache(placeholder.uuid);
    invalidateSessionListCache();
    await rm(dir, { recursive: true, force: true });
  });
  return { dir, placeholder };
}

test("forks an external session on its live backend and records the child as a placeholder row", async (t) => {
  const { dir, placeholder } = await scratchExternal(t);
  const versionBefore = getSessionListVersion();

  const response = await post(placeholder.uuid);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  const body = await response.json();
  assert.equal(body.session.id, body.sessionId);
  assert.notEqual(body.sessionId, placeholder.uuid);
  assert.equal(body.session.agent, "qodercn");
  assert.equal(body.session.cwd, join(dir, "project"));
  assert.equal(body.session.parentSessionId, placeholder.uuid);
  assert.deepEqual(body.session.relation, { kind: "fork", originSessionId: placeholder.uuid });
  assert.match(body.session.name, /^\[qodercn\] 源会话 · [0-9a-f]{4}$/);
  assert.ok(getSessionListVersion() > versionBefore, "other windows hear of the child");
  // The child's row identity is a fresh placeholder uuid; its backend id is the composite extId.
  const child = placeholderByUuid(body.sessionId);
  assert.equal(child?.extId, `qodercn:${QODER_CHILD_SID}`);
  assert.equal(child?.cwd, join(dir, "project"));
  // The fork relation lives in the child's header: the list scans it, so the row
  // nests under its source and the sidebar draws the branch marker.
  assert.equal(child?.parentSessionFile, placeholder.path);
  assert.equal(readSessionHeader(child.path)?.parentSession, placeholder.path);
  const list = await (await getSessionList(new Request("http://localhost/api/sessions"))).json();
  const listed = list.sessions.find((session) => session.id === body.sessionId);
  assert.ok(listed, "the list has the child");
  assert.equal(listed.parentSessionId, placeholder.uuid);
  assert.deepEqual(listed.relation, { kind: "fork", originSessionId: placeholder.uuid });
  assert.equal(globalThis.__piSessions.has(body.sessionId), false, "no AgentSession was started");
});

test("a fork addressed by the composite id still links the child to the source's row", async (t) => {
  const { placeholder } = await scratchExternal(t);
  // A page canonicalized the source's id to its composite form before forking, so
  // resolveSessionPath() (pi files only) found no path for it.
  const response = await post(`qodercn:${QODER_SRC_SID}`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.session.parentSessionId, placeholder.uuid);
  assert.deepEqual(body.session.relation, { kind: "fork", originSessionId: placeholder.uuid });
  assert.match(body.session.name, /^\[qodercn\] 源会话 · [0-9a-f]{4}$/);
  const child = placeholderByUuid(body.sessionId);
  assert.equal(child?.parentSessionFile, placeholder.path);
  assert.equal(readSessionHeader(child.path)?.parentSession, placeholder.path);
});

test("external fork refuses a dormant backend (nothing to ask)", async (t) => {
  const { placeholder } = await scratchExternal(t, { live: false });
  const response = await post(placeholder.uuid);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "not-running");
});

test("external fork refuses a side chat", async (t) => {
  const { placeholder } = await scratchExternal(t);
  const response = await post(placeholder.uuid, JSON_HEADERS, { side: true });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "side");
});

test("external fork refuses a backend without forkSession", async (t) => {
  const { placeholder } = await scratchExternal(t, { caps: { forkSession: false } });
  const response = await post(placeholder.uuid);
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "unsupported");
});

test("external fork refuses a pi-style fork into another folder", async (t) => {
  const { dir, placeholder } = await scratchExternal(t);
  const moved = join(dir, "moved");
  mkdirSync(moved);
  const response = await post(placeholder.uuid, JSON_HEADERS, { cwd: moved });
  assert.equal(response.status, 409);
  assert.equal((await response.json()).code, "cwd");
});
