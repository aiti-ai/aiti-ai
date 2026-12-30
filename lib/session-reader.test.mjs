import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, utimesSync, writeFileSync, appendFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { sessionPathKey } = await jiti.import("./session-path.ts");
const {
  listAllSessions,
  listSessionSummaries,
  mergeSessionLists,
  buildSessionContext,
  openSessionManager,
  invalidateSessionManagerCache,
  SM_CACHE_LIMITS,
  cacheSessionPath,
  invalidateSessionListCache,
  getSessionListVersion,
  invalidateSessionPathCache,
  readSessionHeader,
  resolveSessionIdByPath,
  __stubSessionScanForTests,
  resolveSessionPath,
  catalogFirstMessage,
  takeSessionManager,
} = await jiti.import("./session-reader.ts");
const scanner = await jiti.import("./session-list-scanner.ts");
// Jiti caches imported bindings, so keep one dispatch function for the stubs.
let listSessions = scanner.listSessionsIncremental;
scanner.listSessionsIncremental = (...args) => listSessions(...args);


// Our architecture: the directory catalogue is driven by an incremental disk scan (not SessionManager.listAll).
// Tests supply catalogue data via __stubSessionScanForTests; the scans counter aligns with the upstream test semantics.
function stubCatalogue(t, rows) {
  let scans = 0;
  const restore = __stubSessionScanForTests(async () => {
    scans += 1;
    return rows;
  });
  t.after(() => restore());
  return { get scans() { return scans; } };
}

function resetSessionListState() {
  globalThis.__piSessionListCache = undefined;
  globalThis.__piSessionListPromise = undefined;
  globalThis.__piSessionListPromiseGeneration = undefined;
  globalThis.__piSessionListGeneration = 0;
}

function resetSessionPathState() {
  globalThis.__piSessionPathCache = undefined;
  globalThis.__piPathToSessionIdCache = undefined;
}

function setTestAgentDir(t, agentDir) {
  const previousAgentDir = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = agentDir;
  resetSessionListState();
  resetSessionPathState();
  t.after(() => {
    if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
    resetSessionListState();
    resetSessionPathState();
    rmSync(agentDir, { recursive: true, force: true });
  });
}

function userEntry(id, parentId, content, timestamp = "2026-01-01T00:00:00.000Z") {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "user",
      content,
    },
  };
}

function assistantEntry(id, parentId, text, timestamp = "2026-01-01T00:00:00.000Z") {
  return {
    type: "message",
    id,
    parentId,
    timestamp,
    message: {
      role: "assistant",
      provider: "test",
      model: "test-model",
      content: [{ type: "text", text }],
    },
  };
}

test("reuses unchanged session managers and invalidates after external appends", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-session-manager-cache-"));
  const filePath = join(dir, "session.jsonl");
  const header = {
    type: "session",
    version: 3,
    id: "cached-session",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: dir,
  };
  writeFileSync(filePath, `${JSON.stringify(header)}\n${JSON.stringify(userEntry("u1", null, "first"))}\n`);
  globalThis.__piSmCache = undefined;
  t.after(() => {
    invalidateSessionManagerCache();
    rmSync(dir, { recursive: true, force: true });
  });

  const first = openSessionManager(filePath);
  const second = openSessionManager(filePath);
  assert.strictEqual(second, first);
  assert.equal(first.getEntries().length, 1);

  appendFileSync(filePath, `${JSON.stringify(assistantEntry("a1", "u1", "reply"))}\n`);
  const third = openSessionManager(filePath);
  assert.notStrictEqual(third, first);
  assert.equal(third.getEntries().length, 2);
});

// Parsed entries retain roughly the session file's own size in heap (an 82MB
// session measured ~94MB), so a count-only cap would let a dozen large
// sessions pin over a gigabyte. These cover the byte budget that prevents it.

function sessionDir(t, prefix) {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  globalThis.__piSmCache = undefined;
  const limits = { ...SM_CACHE_LIMITS };
  t.after(() => {
    Object.assign(SM_CACHE_LIMITS, limits);
    invalidateSessionManagerCache();
    rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

/** A session file padded to at least `bytes` with an ignorable trailing field. */
function writeSessionOfSize(dir, name, bytes) {
  const filePath = join(dir, name);
  const header = { type: "session", version: 3, id: name, timestamp: "2026-01-01T00:00:00.000Z", cwd: dir };
  const entry = { ...userEntry("u1", null, "first"), pad: "" };
  let text = `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`;
  if (text.length < bytes) {
    entry.pad = "x".repeat(bytes - text.length);
    text = `${JSON.stringify(header)}\n${JSON.stringify(entry)}\n`;
  }
  writeFileSync(filePath, text);
  return filePath;
}

test("a cached session nobody reads is dropped after a while, one still read stays", (t) => {
  const dir = sessionDir(t, "pi-web-sm-cache-idle-");
  invalidateSessionManagerCache();
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
  t.after(() => { globalThis.__piSmCacheTimer = undefined; });
  globalThis.__piSmCacheTimer = undefined;
  const left = writeSessionOfSize(dir, "left.jsonl", 0);
  const read = writeSessionOfSize(dir, "read.jsonl", 0);
  openSessionManager(left);
  const kept = openSessionManager(read);
  t.mock.timers.tick(SM_CACHE_LIMITS.idleMs - 1000);
  assert.strictEqual(openSessionManager(read), kept);
  t.mock.timers.tick(1000);
  assert.equal(globalThis.__piSmCache.size, 1, "the one left is gone");
  assert.strictEqual(openSessionManager(read), kept);
  t.mock.timers.tick(SM_CACHE_LIMITS.idleMs);
  assert.equal(globalThis.__piSmCache.size, 0);
  assert.equal(globalThis.__piSmCacheTimer, undefined, "nothing held, nothing scheduled");
});

test("a session larger than the per-file cap is served fresh instead of cached", (t) => {
  const dir = sessionDir(t, "pi-web-sm-cache-oversize-");
  SM_CACHE_LIMITS.maxFileBytes = 4096;

  const small = writeSessionOfSize(dir, "small.jsonl", 0);
  assert.strictEqual(openSessionManager(small), openSessionManager(small), "small session should be cached");

  const huge = writeSessionOfSize(dir, "huge.jsonl", 8192);
  const first = openSessionManager(huge);
  const second = openSessionManager(huge);
  assert.notStrictEqual(second, first, "oversize session must not be cached");
  // ...and it must not have evicted the small one that was already held.
  assert.strictEqual(openSessionManager(small), openSessionManager(small));
  assert.equal(globalThis.__piSmCache.size, 1);
});

test("the byte budget evicts least-recently-used sessions", (t) => {
  const dir = sessionDir(t, "pi-web-sm-cache-budget-");
  SM_CACHE_LIMITS.maxFileBytes = 8192;
  SM_CACHE_LIMITS.maxTotalBytes = 5000;   // holds two 2KB sessions, not three

  const a = writeSessionOfSize(dir, "a.jsonl", 2000);
  const b = writeSessionOfSize(dir, "b.jsonl", 2000);
  const cachedA = openSessionManager(a);
  const cachedB = openSessionManager(b);
  assert.equal(globalThis.__piSmCache.size, 2);

  // Touch `a` so `b` becomes the least-recently-used entry.
  assert.strictEqual(openSessionManager(a), cachedA);

  const c = writeSessionOfSize(dir, "c.jsonl", 2000);
  openSessionManager(c);
  assert.equal(globalThis.__piSmCache.size, 2, "adding a third session must evict one");
  assert.strictEqual(openSessionManager(a), cachedA, "recently used session survives");
  assert.notStrictEqual(openSessionManager(b), cachedB, "the least-recently-used session was evicted");
});

test("the entry-count cap still applies to small sessions", (t) => {
  const dir = sessionDir(t, "pi-web-sm-cache-count-");
  SM_CACHE_LIMITS.maxEntries = 3;

  const held = [];
  for (let i = 0; i < 5; i++) held.push(writeSessionOfSize(dir, `s${i}.jsonl`, 0));
  for (const filePath of held) openSessionManager(filePath);
  assert.equal(globalThis.__piSmCache.size, 3);
});

test("a session's start takes the manager a read parsed while the file is unchanged, never a stale one", (t) => {
  const dir = sessionDir(t, "pi-web-sm-take-");
  const filePath = writeSessionOfSize(dir, "s.jsonl", 0);

  const read = openSessionManager(filePath);
  assert.strictEqual(takeSessionManager(filePath), read, "the start writes through the read's parse");
  assert.equal(takeSessionManager(filePath), undefined, "handed over once");
  assert.notStrictEqual(openSessionManager(filePath), read, "the cache gave it up: later reads never see the wrapper's appends");

  // The file moved on after the read: the start must parse it again.
  openSessionManager(filePath);
  appendFileSync(filePath, `${JSON.stringify(assistantEntry("a1", "u1", "from the CLI"))}\n`);
  assert.equal(takeSessionManager(filePath), undefined);
  assert.equal(globalThis.__piSmCache.size, 0, "a stale manager leaves the cache too");
});

test("an oversize read hands its manager to the start through a one-slot handoff", (t) => {
  const dir = sessionDir(t, "pi-web-sm-take-oversize-");
  SM_CACHE_LIMITS.maxFileBytes = 4096;
  const a = writeSessionOfSize(dir, "a.jsonl", 8192);
  const b = writeSessionOfSize(dir, "b.jsonl", 8192);

  const readA = openSessionManager(a);
  assert.equal(globalThis.__piSmCache.size, 0, "still never cached for reads");
  assert.strictEqual(takeSessionManager(a), readA);
  assert.equal(takeSessionManager(a), undefined);

  // One slot: a later oversize read replaces it, and invalidation empties it.
  openSessionManager(a);
  const readB = openSessionManager(b);
  assert.equal(takeSessionManager(a), undefined);
  assert.strictEqual(takeSessionManager(b), readB);
  openSessionManager(b);
  invalidateSessionManagerCache(b);
  assert.equal(takeSessionManager(b), undefined);
});

test("renders history and compaction in chronological order with aligned entry IDs", () => {
  const entries = [
    userEntry("u1", null, "old user request"),
    assistantEntry("a1", "u1", "old assistant answer"),
    userEntry("u2", "a1", "kept user request"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "old exchange summary",
      firstKeptEntryId: "u2",
      tokensBefore: 123,
    },
    userEntry("u3", "cmp", "after compaction"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["u1", "a1", "u2", "cmp", "u3"]);
  assert.deepEqual(
    context.messages.map((message) => [message.role, message.customType, message.content]),
    [
      ["user", undefined, "old user request"],
      ["assistant", undefined, [{ type: "text", text: "old assistant answer" }]],
      ["user", undefined, "kept user request"],
      ["custom", "compaction", "old exchange summary"],
      ["user", undefined, "after compaction"],
    ],
  );
});

// Semantic divergence (local behavior kept): upstream semantics = an explicit model_change always wins over the assistant stamp;
// the local fork (see the getSessionSettings comment) applies branch correction when "the stamp is newer + a user message
// sits in between + the model differs", preferring to show the model the engine actually ran (4 more semantic pin tests exist locally).
// This case's shape clashes head-on with the local correction, so it is skipped to keep the local decision; the upstream assertion text is not rewritten.
test("uses the latest explicit model change instead of assistant response metadata", { skip: "upstream semantics diverge from the local branch-correction semantics (see above); the local implementation is kept" }, () => {
  const entries = [
    {
      type: "model_change", id: "model", parentId: null,
      provider: "gateway", modelId: "claude-sonnet-5", timestamp: "2026-01-01T00:00:00.000Z",
    },
    userEntry("user", "model", "hello"),
    {
      ...assistantEntry("assistant", "user", "hello"),
      message: {
        role: "assistant", provider: "gateway", model: "anthropic/claude-sonnet-5",
        content: [{ type: "text", text: "hello" }],
      },
    },
  ];

  assert.deepEqual(buildSessionContext(entries).model, {
    provider: "gateway",
    modelId: "claude-sonnet-5",
  });
});

test("preserves earlier history and every compaction on the active path", () => {
  const entries = [
    userEntry("u1", null, "old request"),
    assistantEntry("a1", "u1", "old answer"),
    userEntry("u2", "a1", "first kept request"),
    {
      type: "compaction",
      id: "cmp1",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "first summary",
      firstKeptEntryId: "u2",
      tokensBefore: 100,
    },
    assistantEntry("a2", "cmp1", "second kept answer"),
    userEntry("u3", "a2", "second kept request"),
    {
      type: "compaction",
      id: "cmp2",
      parentId: "u3",
      timestamp: "2026-01-01T00:00:06.000Z",
      summary: "latest summary",
      firstKeptEntryId: "a2",
      tokensBefore: 200,
    },
    assistantEntry("a3", "cmp2", "latest answer"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["u1", "a1", "u2", "cmp1", "a2", "u3", "cmp2", "a3"]);
  assert.deepEqual(context.messages.filter((message) => message.role === "custom").map((message) => message.content), ["first summary", "latest summary"]);
  assert.equal(context.messages.length, context.entryIds.length);
});

test("uses the selected leaf's path before a later compaction", () => {
  const entries = [
    userEntry("u1", null, "root request"),
    assistantEntry("a1", "u1", "root answer"),
    userEntry("u2", "a1", "main branch"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:03.000Z",
      summary: "main branch summary",
      firstKeptEntryId: "u2",
      tokensBefore: 100,
    },
    userEntry("alt", "a1", "alternate branch"),
  ];

  for (const options of [{}, { tail: 50 }]) {
    const context = buildSessionContext(entries, "alt", options);
    assert.deepEqual(context.entryIds, ["u1", "a1", "alt"]);
    assert.equal(context.messages.some((message) => message.role === "custom"), false);
  }
});

test("returns an empty context for a null leaf", () => {
  for (const options of [{}, { tail: 50 }]) {
    const context = buildSessionContext([
      userEntry("u1", null, "not active"),
    ], null, options);

    assert.deepEqual(context.messages, []);
    assert.deepEqual(context.entryIds, []);
    assert.equal(context.oldestEntryId, null);
    assert.equal(context.hasMore, false);
  }
});

test("defers historical thinking without changing live-session content", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "thinking", thinking: "large reasoning\nFull reasoning remains deferred." },
          { type: "text", text: "answer" },
        ],
      },
    },
  ];

  const deferred = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.deepEqual(deferred.messages[1].content[0], {
    type: "thinking",
    thinking: "large reasoning",
    deferred: true,
  });

  const full = buildSessionContext(entries);
  assert.equal(full.messages[1].content[0].thinking, "large reasoning\nFull reasoning remains deferred.");
});

test("does not defer empty historical thinking blocks", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      ...assistantEntry("a1", "u1", "answer"),
      message: {
        role: "assistant",
        provider: "test",
        model: "test-model",
        content: [
          { type: "thinking", thinking: "" },
          { type: "text", text: "answer" },
        ],
      },
    },
  ];

  const context = buildSessionContext(entries, undefined, { deferThinking: true });
  assert.deepEqual(context.messages[1].content[0], { type: "thinking", thinking: "" });
});

test("context.model prefers the last model_change over a later in-flight assistant stamp (mid-run switch + abort)", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "message",
      id: "a1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: { role: "assistant", provider: "old-provider", model: "old-model", content: [{ type: "text", text: "run 1 answer" }] },
    },
    userEntry("u2", "a1", "second prompt"),
    {
      type: "model_change",
      id: "mc",
      parentId: "u2",
      timestamp: "2026-01-01T00:00:02.000Z",
      provider: "new-provider",
      modelId: "new-model",
    },
    {
      type: "message",
      id: "a2",
      parentId: "mc",
      timestamp: "2026-01-01T00:00:03.000Z",
      message: { role: "assistant", provider: "old-provider", model: "old-model", content: [{ type: "text", text: "aborted partial stamped with the old in-flight model" }] },
    },
  ];

  const context = buildSessionContext(entries);

  // The session's current model = the last model_change (the new model), not the old-model stamp of the aborted round.
  assert.deepEqual(context.model, { provider: "new-provider", modelId: "new-model" });
});

test("context.model falls back to the last assistant stamp when no model_change exists", () => {
  const entries = [
    userEntry("u1", null, "start"),
    assistantEntry("a1", "u1", "answer"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.model, { provider: "test", modelId: "test-model" });
});

test("context.model reflects the newest model_change even after assistant stamps in between", () => {
  const entries = [
    {
      type: "model_change",
      id: "mc0",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      provider: "p1",
      modelId: "m1",
    },
    userEntry("u1", "mc0", "start"),
    assistantEntry("a1", "u1", "answer"),
    {
      type: "model_change",
      id: "mc1",
      parentId: "a1",
      timestamp: "2026-01-01T00:00:02.000Z",
      provider: "p2",
      modelId: "m2",
    },
    {
      type: "message",
      id: "a2",
      parentId: "mc1",
      timestamp: "2026-01-01T00:00:03.000Z",
      message: { role: "assistant", provider: "p1", model: "m1", content: [{ type: "text", text: "in-flight continuation with old model" }] },
    },
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.model, { provider: "p2", modelId: "m2" });
});

test("context.model corrects to the branch stamp after edit-from-here (model_change left on the abandoned branch)", () => {
  // Real incident shape: the model-switch model_change hangs at the tail of the old chain; after "edit from here"
  // branches back to an earlier assistant node, the new chain only carries execution stamps of the new model (a
  // freshly sent user message sits in between). The engine's in-memory branch state does not reset → the new chain
  // actually runs the new model, so the display should follow the new chain's stamp.
  const entries = [
    { type: "model_change", id: "mc0", parentId: null, timestamp: "2026-01-01T00:00:00.000Z", provider: "freeds4", modelId: "deepseek" },
    userEntry("u1", "mc0", "early prompt"),
    { type: "message", id: "a1", parentId: "u1", timestamp: "2026-01-01T00:00:01.000Z", message: { role: "assistant", provider: "freeds4", model: "deepseek", content: [{ type: "text", text: "branch point reply" }] } },
    userEntry("u2", "a1", "old-branch prompt"),
    { type: "message", id: "a2", parentId: "u2", timestamp: "2026-01-01T00:00:02.000Z", message: { role: "assistant", provider: "freeds4", model: "deepseek", content: [{ type: "text", text: "old branch tail" }] } },
    { type: "model_change", id: "mc1", parentId: "a2", timestamp: "2026-01-01T00:00:03.000Z", provider: "zai", modelId: "glm" },
    // The new chain created after branching back to a1 (leaf = a1):
    userEntry("u3", "a1", "new-branch prompt after edit-from-here"),
    { type: "message", id: "a3", parentId: "u3", timestamp: "2026-01-01T00:00:04.000Z", message: { role: "assistant", provider: "zai", model: "glm", content: [{ type: "text", text: "new branch actually ran glm" }] } },
    userEntry("u4", "a3", "another new-branch prompt"),
    { type: "message", id: "a4", parentId: "u4", timestamp: "2026-01-01T00:00:05.000Z", message: { role: "assistant", provider: "zai", model: "glm", content: [{ type: "text", text: "leaf" }] } },
  ];

  const context = buildSessionContext(entries);
  assert.deepEqual(context.model, { provider: "zai", modelId: "glm" });
});

test("defers only base64 images from historical tool results", () => {
  const userImage = {
    type: "image",
    source: { type: "base64", media_type: "image/png", data: "QUJDRA==" },
  };
  const toolImage = {
    type: "image",
    source: { type: "base64", media_type: "image/jpeg", data: "QUJDRA==" },
  };
  const toolUrlImage = {
    type: "image",
    source: { type: "url", url: "https://example.com/result.png" },
  };
  const flatToolImage = {
    type: "image",
    data: "QUJDRA==",
    mimeType: "image/png",
  };
  const unsupportedToolImage = {
    type: "image",
    data: "QQ==",
    mimeType: "image/tiff",
  };
  const entries = [
    userEntry("u1", null, [{ type: "text", text: "inspect this" }, userImage]),
    assistantEntry("a1", "u1", "reading"),
    {
      type: "message",
      id: "tr1",
      parentId: "a1",
      timestamp: "2026-01-01T00:00:01.000Z",
      message: {
        role: "toolResult",
        toolCallId: "call1",
        content: [
          { type: "text", text: "Read image file" },
          toolImage,
          flatToolImage,
          toolUrlImage,
          unsupportedToolImage,
        ],
      },
    },
  ];

  const deferred = buildSessionContext(entries, undefined, {
    deferToolResultImages: true,
    sessionId: "session-1",
  });
  assert.deepEqual(deferred.messages[0].content[1], userImage);
  assert.deepEqual(deferred.messages[2].content[0], { type: "text", text: "Read image file" });
  assert.deepEqual(deferred.messages[2].content[1], {
    type: "image",
    source: {
      type: "url",
      media_type: "image/jpeg",
      url: "/api/sessions/session-1/entries/tr1/tool-result-image?blockIndex=1",
    },
  });
  assert.deepEqual(deferred.messages[2].content[2], {
    type: "image",
    source: {
      type: "url",
      media_type: "image/png",
      url: "/api/sessions/session-1/entries/tr1/tool-result-image?blockIndex=2",
    },
  });
  assert.deepEqual(deferred.messages[2].content[3], toolUrlImage);
  assert.match(deferred.messages[2].content[4].text, /1 tool result image omitted.*image\/tiff.*~1 bytes/);

  const boundedFallback = buildSessionContext(entries, undefined, { deferToolResultImages: true });
  assert.deepEqual(boundedFallback.messages[2].content[1], toolUrlImage);
  assert.match(boundedFallback.messages[2].content[2].text, /3 tool result images omitted.*image\/jpeg, image\/png, image\/tiff.*~9 bytes/);

  const full = buildSessionContext(entries);
  assert.deepEqual(full.messages[2].content[1], toolImage);
  assert.deepEqual(full.messages[2].content[2], flatToolImage);
  assert.deepEqual(full.messages[2].content[3], toolUrlImage);
  assert.deepEqual(full.messages[2].content[4], unsupportedToolImage);

  // A sub-path deployment serves the deferred image route below the base path (the bare
  // /api/... URL 404s there); root deployments stay byte-identical (asserted above).
  const previousBase = process.env.NEXT_PUBLIC_BASE_PATH;
  process.env.NEXT_PUBLIC_BASE_PATH = "/dev";
  try {
    const prefixed = buildSessionContext(entries, undefined, { deferToolResultImages: true, sessionId: "session-1" });
    assert.equal(prefixed.messages[2].content[1].source.url, "/dev/api/sessions/session-1/entries/tr1/tool-result-image?blockIndex=1");
  } finally {
    if (previousBase === undefined) delete process.env.NEXT_PUBLIC_BASE_PATH;
    else process.env.NEXT_PUBLIC_BASE_PATH = previousBase;
  }
});

test("keeps hidden custom messages in the history; the chat skips them at render", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "custom_message",
      id: "c1",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      customType: "extension_debug",
      content: "hidden extension payload",
      display: false,
      details: { source: "test" },
    },
    assistantEntry("a1", "c1", "done"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["u1", "c1", "a1"]);
  assert.equal(context.messages[1].role, "custom");
  assert.equal(context.messages[1].customType, "extension_debug");
  assert.equal(context.messages[1].display, false);
  assert.equal(context.messages[1].content, "hidden extension payload");
});

test("preserves valid epoch timestamps on synthetic UI messages", () => {
  const entries = [
    userEntry("u1", null, "start"),
    {
      type: "compaction",
      id: "cmp",
      parentId: "u1",
      timestamp: "1970-01-01T00:00:00.000Z",
      summary: "epoch summary",
      firstKeptEntryId: "u1",
      tokensBefore: 10,
    },
  ];

  const context = buildSessionContext(entries);

  assert.equal(context.messages[1].role, "custom");
  assert.equal(context.messages[1].customType, "compaction");
  assert.equal(context.messages[1].timestamp, 0);
});

test("reads only a bounded session header, including headers larger than 4 KiB", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-header-"));
  const filePath = join(dir, "session.jsonl");
  const parentSession = `/tmp/${"p".repeat(5_000)}.jsonl`;
  writeFileSync(filePath, `${JSON.stringify({
    type: "session",
    version: 3,
    id: "session",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: dir,
    parentSession,
  })}\n${JSON.stringify(userEntry("u1", null, "message"))}\n`);

  try {
    assert.equal(readSessionHeader(filePath)?.parentSession, parentSession);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("returns null for malformed or unbounded session headers", () => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-header-invalid-"));
  const malformedPath = join(dir, "malformed.jsonl");
  const oversizedPath = join(dir, "oversized.jsonl");
  writeFileSync(malformedPath, "{not-json}\n");
  writeFileSync(oversizedPath, "x".repeat(64 * 1024));

  try {
    assert.equal(readSessionHeader(malformedPath), null);
    assert.equal(readSessionHeader(oversizedPath), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session listing reads subagent relations and terminal status without reopening full session files", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-relation-prefix-"));
  const filePath = join(dir, "child.jsonl");
  const childId = "bounded-relation-child";
  const parentPath = join(dir, "parent.jsonl");
  writeFileSync(filePath, [
    JSON.stringify({
      type: "session",
      version: 3,
      id: childId,
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: dir,
      parentSession: parentPath,
    }),
    JSON.stringify({
      type: "custom",
      customType: "pi-web:subagent",
      id: "meta",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      data: {
        version: 1,
        parentSessionId: "parent-id",
        parentSessionPath: parentPath,
        profile: "Explore",
        description: "Inspect parser",
      },
    }),
    "x".repeat(512 * 1024),
    JSON.stringify({
      type: "custom",
      customType: "pi-web:subagent-result",
      id: "result",
      parentId: "meta",
      timestamp: "2026-01-01T00:00:01.000Z",
      data: {
        version: 1,
        status: "completed",
        completedAt: "2026-01-01T00:00:01.000Z",
        result: "Parser inspected.",
      },
      // Spaced as Python's json module writes it: a file another tool rewrote.
    }, null, 1).replace(/\n */g, " "),
  ].join("\n"));

  const originalOpen = SessionManager.open;
  let fullOpens = 0;
  stubCatalogue(t, [{
    path: filePath,
    id: childId,
    cwd: dir,
    created: new Date("2026-01-01T00:00:00.000Z"),
    modified: new Date("2026-01-01T00:00:01.000Z"),
    messageCount: 0,
    firstMessage: "(no messages)",
    parentSessionPath: parentPath,
  }]);
  SessionManager.open = () => {
    fullOpens += 1;
    throw new Error("full session open is not allowed while listing");
  };
  resetSessionListState();
  t.after(() => {
    SessionManager.open = originalOpen;
    invalidateSessionPathCache(childId);
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });

  const sessions = await listAllSessions({ force: true });

  assert.equal(fullOpens, 0);
  assert.deepEqual(sessions[0].relation, {
    kind: "subagent",
    parentSessionId: "parent-id",
    profile: "Explore",
    description: "Inspect parser",
    status: "completed",
  });
});

test("session summaries read a subagent file again only when its scanned row changes", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-relation-cache-"));
  const filePath = join(dir, "child.jsonl");
  const parentPath = join(dir, "parent.jsonl");
  const childId = "cached-relation-child";
  const writeChild = (status) => writeFileSync(filePath, [
    { type: "session", version: 3, id: childId, timestamp: "2026-01-01T00:00:00.000Z", cwd: dir, parentSession: parentPath },
    {
      type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
      data: { version: 1, parentSessionId: "parent-id", parentSessionPath: parentPath, profile: "Explore", description: "Inspect" },
    },
    {
      type: "custom", customType: "pi-web:subagent-result", id: "result", parentId: "meta", timestamp: "2026-01-01T00:00:01.000Z",
      data: { version: 1, status, completedAt: "2026-01-01T00:00:01.000Z", result: "done" },
    },
  ].map((entry) => JSON.stringify(entry)).join("\n"));
  const scannedRow = () => ({
    path: filePath,
    id: childId,
    cwd: dir,
    created: new Date("2026-01-01T00:00:00.000Z"),
    modified: new Date("2026-01-01T00:00:01.000Z"),
    messageCount: 0,
    firstMessage: "(no messages)",
    parentSessionPath: parentPath,
  });
  writeChild("completed");

  const originalListSessions = listSessions;
  let row = scannedRow();
  listSessions = async () => [row];
  resetSessionListState();
  t.after(() => {
    listSessions = originalListSessions;
    invalidateSessionPathCache(childId);
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.equal((await listSessionSummaries())[0].relation.status, "completed");
  // The scanner keeps handing back the same row while the file's fingerprint
  // holds, so a rebuild does not read the file again.
  writeChild("failed");
  assert.equal((await listSessionSummaries())[0].relation.status, "completed");
  // A changed file comes back as a new row, which is read.
  row = scannedRow();
  assert.equal((await listSessionSummaries())[0].relation.status, "failed");
});

test("a new row over an unchanged subagent file reuses its relation, by path, size and mtime", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-relation-path-cache-"));
  const filePath = join(dir, "child.jsonl");
  const parentPath = join(dir, "parent.jsonl");
  const childId = "path-cached-relation-child";
  // Both results write files of one size, so only the mtime tells them apart.
  const writeChild = (status, result) => writeFileSync(filePath, [
    { type: "session", version: 3, id: childId, timestamp: "2026-01-01T00:00:00.000Z", cwd: dir, parentSession: parentPath },
    {
      type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
      data: { version: 1, parentSessionId: "parent-id", parentSessionPath: parentPath, profile: "Explore", description: "Inspect" },
    },
    {
      type: "custom", customType: "pi-web:subagent-result", id: "result", parentId: "meta", timestamp: "2026-01-01T00:00:01.000Z",
      data: { version: 1, status, completedAt: "2026-01-01T00:00:01.000Z", result },
    },
  ].map((entry) => JSON.stringify(entry)).join("\n"));
  const scannedRow = () => ({
    path: filePath,
    id: childId,
    cwd: dir,
    created: new Date("2026-01-01T00:00:00.000Z"),
    modified: new Date("2026-01-01T00:00:01.000Z"),
    messageCount: 0,
    firstMessage: "(no messages)",
    parentSessionPath: parentPath,
  });
  writeChild("completed", "done");
  const mtime = new Date("2026-01-02T00:00:00.000Z");
  utimesSync(filePath, mtime, mtime);

  const originalListSessions = listSessions;
  listSessions = async () => [scannedRow()];
  resetSessionListState();
  t.after(() => {
    listSessions = originalListSessions;
    invalidateSessionPathCache(childId);
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });

  assert.equal((await listSessionSummaries())[0].relation.status, "completed");
  writeChild("failed", "done!!!");
  utimesSync(filePath, mtime, mtime);
  assert.equal((await listSessionSummaries())[0].relation.status, "completed");
  utimesSync(filePath, mtime, new Date(mtime.getTime() + 1000));
  assert.equal((await listSessionSummaries())[0].relation.status, "failed");
});

test("a subagent's tail is parsed only on its lifecycle lines", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-web-relation-tail-"));
  const filePath = join(dir, "child.jsonl");
  const parentPath = join(dir, "parent.jsonl");
  const childId = "tail-relation-child";
  const message = (i) => ({
    type: "message", id: `m${i}`, parentId: i ? `m${i - 1}` : "meta", timestamp: "2026-01-01T00:00:00.500Z",
    message: { role: "assistant", content: [{ type: "text", text: `step ${i}` }] },
  });
  writeFileSync(filePath, [
    { type: "session", version: 3, id: childId, timestamp: "2026-01-01T00:00:00.000Z", cwd: dir, parentSession: parentPath },
    {
      type: "custom", customType: "pi-web:subagent", id: "meta", parentId: null, timestamp: "2026-01-01T00:00:00.000Z",
      data: { version: 1, parentSessionId: "parent-id", parentSessionPath: parentPath, profile: "Explore", description: "Inspect" },
    },
    { type: "custom", customType: "pi-web:subagent-status", id: "status", parentId: "meta", timestamp: "2026-01-01T00:00:00.100Z", data: { version: 1, status: "running" } },
    ...Array.from({ length: 500 }, (_, i) => message(i)),
    {
      type: "custom", customType: "pi-web:subagent-result", id: "result", parentId: "m499", timestamp: "2026-01-01T00:00:01.000Z",
      data: { version: 1, status: "aborted", completedAt: "2026-01-01T00:00:01.000Z" },
    },
    message(500),
  ].map((entry) => JSON.stringify(entry)).join("\n"));

  const originalParse = JSON.parse;
  let parsedMessages = 0;
  stubCatalogue(t, [{
    path: filePath,
    id: childId,
    cwd: dir,
    created: new Date("2026-01-01T00:00:00.000Z"),
    modified: new Date("2026-01-01T00:00:01.000Z"),
    messageCount: 0,
    firstMessage: "(no messages)",
    parentSessionPath: parentPath,
  }]);
  JSON.parse = (text, ...rest) => {
    if (typeof text === "string" && text.startsWith('{"type":"message"')) parsedMessages += 1;
    return originalParse(text, ...rest);
  };
  resetSessionListState();
  t.after(() => {
    JSON.parse = originalParse;
    invalidateSessionPathCache(childId);
    resetSessionListState();
    rmSync(dir, { recursive: true, force: true });
  });

  const [session] = await listAllSessions({ force: true });
  JSON.parse = originalParse;
  assert.equal(session.relation.status, "aborted");
  assert.equal(parsedMessages, 0);
});

test("keeps forward and reverse session path caches in sync", async () => {
  const sessionId = "cache-test-session";
  const filePath = join(tmpdir(), "pi-web-cache-test", "..", "cache-test", "session.jsonl");

  cacheSessionPath(sessionId, filePath);
  try {
    assert.equal(
      await resolveSessionIdByPath(filePath),
      sessionId,
    );
  } finally {
    invalidateSessionPathCache(sessionId);
  }

  assert.equal(globalThis.__piSessionPathCache?.has(sessionId), false);
  assert.equal(globalThis.__piPathToSessionIdCache?.has(sessionPathKey(filePath)), false);
});

test("re-resolves when the cached path no longer exists", async (t) => {
  // 2026-11-29: a migration moved the session file while the process kept the old path.
  // Returning the stale string made the next resume recreate the session there, headerless,
  // next to the real history.
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-stale-cache-"));
  const sessionId = "stale-cache-session";
  const projectDir = join(agentDir, "sessions", "project");
  const stalePath = join(projectDir, `old_${sessionId}.jsonl`);
  const movedPath = join(agentDir, "sessions", "--tmp-project--", `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
  mkdirSync(projectDir, { recursive: true });
  mkdirSync(dirname(movedPath), { recursive: true });
  writeFileSync(movedPath, `${JSON.stringify({
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: "/tmp/project",
  })}\n${JSON.stringify(userEntry("u1", null, "moved"))}\n`);

  const catalogue = stubCatalogue(t, []);
  setTestAgentDir(t, agentDir);

  cacheSessionPath(sessionId, stalePath);
  assert.equal(await resolveSessionPath(sessionId), movedPath);
  assert.equal(catalogue.scans, 0, "a header hit must not need the catalogue");
  assert.equal(globalThis.__piSessionPathCache?.get(sessionId), movedPath);
  assert.equal(globalThis.__piPathToSessionIdCache?.get(sessionPathKey(stalePath)), undefined);
});

test("resolves a matching session header without a catalogue scan", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-session-"));
  const sessionId = "target-session";
  const projectDir = join(agentDir, "sessions", "project");
  const filePath = join(projectDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`);
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(filePath, `${JSON.stringify({
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: "/tmp/project",
  })}\n${JSON.stringify(userEntry("u1", null, "not scanned"))}\n`);

  const catalogue = stubCatalogue(t, []);
  const getScans = () => catalogue.scans;

  setTestAgentDir(t, agentDir);

  assert.equal(await resolveSessionPath(sessionId), filePath);
  assert.equal(getScans(), 0);
  assert.equal(globalThis.__piPathToSessionIdCache?.get(sessionPathKey(filePath)), sessionId);

  resetSessionPathState();
  assert.equal(await resolveSessionIdByPath(filePath), sessionId);
  assert.equal(getScans(), 0);
  assert.equal(globalThis.__piSessionPathCache?.get(sessionId), filePath);
});

test("does not resolve a parent path outside the default session storage", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-outside-"));
  const externalDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-external-"));
  const externalPath = join(externalDir, "outside.jsonl");
  writeFileSync(externalPath, `${JSON.stringify({
    type: "session",
    version: 3,
    id: "outside-session",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: "/tmp/project",
  })}\n`);

  const catalogue = stubCatalogue(t, []);
  const getScans = () => catalogue.scans;

  setTestAgentDir(t, agentDir);
  t.after(() => {
    rmSync(externalDir, { recursive: true, force: true });
  });

  assert.equal(await resolveSessionIdByPath(externalPath), undefined);
  assert.equal(getScans(), 1);
});

test(
  "preserves project symlinks exposed by the session catalogue",
  { skip: process.platform === "win32" },
  async (t) => {
    const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-symlink-"));
    const externalDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-symlink-external-"));
    const sessionId = "symlink-session";
    const sessionFile = `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`;
    const externalPath = join(externalDir, sessionFile);
    const linkedPath = join(agentDir, "sessions", "linked-project", sessionFile);
    writeFileSync(externalPath, `${JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/tmp/project",
    })}\n`);
    mkdirSync(join(agentDir, "sessions"), { recursive: true });
    symlinkSync(externalDir, join(agentDir, "sessions", "linked-project"), "dir");

    const catalogue = stubCatalogue(t, [
      {
        path: linkedPath,
        id: sessionId,
        cwd: "/tmp/project",
        created: new Date("2026-01-01T00:00:00.000Z"),
        modified: new Date("2026-01-01T00:00:00.000Z"),
        messageCount: 0,
        firstMessage: "(no messages)",
      },
    ]);
    const getScans = () => catalogue.scans;
    setTestAgentDir(t, agentDir);
    t.after(() => {
      rmSync(externalDir, { recursive: true, force: true });
    });

    const listed = await listAllSessions({ force: true });
    assert.equal(listed[0]?.path, linkedPath);
    assert.equal(getScans(), 1);

    resetSessionListState();
    resetSessionPathState();
    const baseline = getScans();
    assert.equal(await resolveSessionPath(sessionId), linkedPath);
    assert.equal(getScans(), baseline);

    resetSessionPathState();
    assert.equal(await resolveSessionIdByPath(linkedPath), sessionId);
    assert.equal(getScans(), baseline);
  },
);

test("falls back to the catalogue when a targeted candidate header is invalid", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-fallback-"));
  const sessionId = "target-session";
  const projectDir = join(agentDir, "sessions", "project");
  mkdirSync(projectDir, { recursive: true });
  writeFileSync(join(projectDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`), `${JSON.stringify({
    type: "session",
    version: 3,
    id: "different-session",
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: "/tmp/project",
  })}\n`);

  const catalogue = stubCatalogue(t, []);
  const getScans = () => catalogue.scans;

  setTestAgentDir(t, agentDir);

  assert.equal(await resolveSessionPath(sessionId), null);
  assert.equal(getScans(), 1);
});

test("falls back to the catalogue when a targeted lookup finds duplicate IDs", async (t) => {
  const agentDir = mkdtempSync(join(tmpdir(), "pi-web-targeted-duplicate-"));
  const sessionId = "target-session";
  for (const projectName of ["project-a", "project-b"]) {
    const projectDir = join(agentDir, "sessions", projectName);
    mkdirSync(projectDir, { recursive: true });
    writeFileSync(join(projectDir, `2026-01-01T00-00-00-000Z_${sessionId}.jsonl`), `${JSON.stringify({
      type: "session",
      version: 3,
      id: sessionId,
      timestamp: "2026-01-01T00:00:00.000Z",
      cwd: "/tmp/project",
    })}\n`);
  }

  const fallbackDir = join(agentDir, "sessions", "catalogue");
  const fallbackPath = join(fallbackDir, "fallback.jsonl");
  mkdirSync(fallbackDir, { recursive: true });
  writeFileSync(fallbackPath, `${JSON.stringify({
    type: "session",
    version: 3,
    id: sessionId,
    timestamp: "2026-01-01T00:00:00.000Z",
    cwd: "/tmp/project",
  })}\n`);
  const catalogue = stubCatalogue(t, [{
    path: fallbackPath,
    id: sessionId,
    cwd: "",
    created: new Date("2026-01-01T00:00:00.000Z"),
    modified: new Date("2026-01-01T00:00:00.000Z"),
    messageCount: 0,
    firstMessage: "(no messages)",
  }]);
  const getScans = () => catalogue.scans;
  setTestAgentDir(t, agentDir);

  assert.equal(await resolveSessionPath(sessionId), fallbackPath);
  assert.equal(getScans(), 1);
});

test("forced session listing bypasses the fresh server cache", async (t) => {
  let scans = 0;
  const restoreScan = __stubSessionScanForTests(async () => {
    scans += 1;
    return [];
  });
  resetSessionListState();
  t.after(() => {
    restoreScan();
    resetSessionListState();
  });

  await listAllSessions({ force: true });
  const version = getSessionListVersion();
  await listAllSessions();
  assert.equal(scans, 1);
  assert.equal(getSessionListVersion(), version, "cached sync reads must not notify other windows again");

  await listAllSessions({ force: true });
  assert.equal(scans, 2);
  assert.ok(getSessionListVersion() > version);
  const refreshedVersion = getSessionListVersion();
  invalidateSessionListCache();
  assert.ok(getSessionListVersion() > refreshedVersion);
});

test("a scan invalidated in flight retries before returning to its caller", async (t) => {
  let scans = 0;
  let releaseFirstScan;
  let markFirstScanStarted;
  const firstScanStarted = new Promise((resolve) => {
    markFirstScanStarted = resolve;
  });
  const firstScanGate = new Promise((resolve) => {
    releaseFirstScan = resolve;
  });
  const restoreScan = __stubSessionScanForTests(async () => {
    scans += 1;
    if (scans === 1) {
      markFirstScanStarted();
      await firstScanGate;
    }
    return [];
  });
  resetSessionListState();
  t.after(() => {
    restoreScan();
    resetSessionListState();
  });

  const listing = listAllSessions({ force: true });
  await firstScanStarted;
  invalidateSessionListCache();
  releaseFirstScan();
  await listing;

  assert.equal(scans, 2);
});

test("allowStale serves the previous scan and refreshes in the background", async (t) => {
  let scans = 0;
  let backgroundScanFinished = false;
  let releaseBackgroundScan;
  const backgroundScanGate = new Promise((resolve) => {
    releaseBackgroundScan = resolve;
  });
  const restoreScan = __stubSessionScanForTests(async () => {
    scans += 1;
    if (scans === 2) {
      await backgroundScanGate;
      backgroundScanFinished = true;
    }
    return [];
  });
  resetSessionListState();
  t.after(() => {
    releaseBackgroundScan();
    restoreScan();
    resetSessionListState();
  });

  await listAllSessions();
  assert.equal(scans, 1);

  // Ordinary agent activity invalidates the catalogue without the caller doing
  // anything, so a search must not pay for a rebuild every time.
  invalidateSessionListCache();
  await listAllSessions({ allowStale: true });
  assert.equal(scans, 2, "a stale read must schedule the rebuild");
  assert.equal(backgroundScanFinished, false, "a stale read must not wait for the rebuild");

  releaseBackgroundScan();
  for (let i = 0; i < 40 && !backgroundScanFinished; i += 1) await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(backgroundScanFinished, true, "the background rebuild must still finish");
});

test("allowStale still rebuilds when there is no previous scan to serve", async (t) => {
  let scans = 0;
  const restoreScan = __stubSessionScanForTests(async () => {
    scans += 1;
    return [];
  });
  resetSessionListState();
  t.after(() => {
    restoreScan();
    resetSessionListState();
  });

  // Nothing cached: the first read has to scan, stale or not.
  await listAllSessions({ allowStale: true });
  assert.equal(scans, 1);
});

test("an invalidated catalogue still rebuilds for callers that need fresh data", async (t) => {
  let scans = 0;
  const restoreScan = __stubSessionScanForTests(async () => {
    scans += 1;
    return [];
  });
  resetSessionListState();
  t.after(() => {
    restoreScan();
    resetSessionListState();
  });

  await listAllSessions();
  invalidateSessionListCache();
  await listAllSessions();
  assert.equal(scans, 2, "the sidebar must not be served an invalidated catalogue");
});

test("allowStale reuses a fresh catalogue without scanning", async (t) => {
  let scans = 0;
  const restoreScan = __stubSessionScanForTests(async () => {
    scans += 1;
    return [];
  });
  resetSessionListState();
  t.after(() => {
    restoreScan();
    resetSessionListState();
  });

  await listAllSessions();
  await listAllSessions({ allowStale: true });
  await listAllSessions({ allowStale: true });
  assert.equal(scans, 1);
});

test("disk sessions replace runtime snapshots with the same id", () => {
  const base = {
    path: "/tmp/session.jsonl",
    id: "same-id",
    cwd: "/tmp",
    created: "2026-01-01T00:00:00.000Z",
    modified: "2026-01-01T00:00:01.000Z",
    messageCount: 2,
    firstMessage: "persisted",
  };
  const persisted = { ...base };
  const runtime = {
    ...base,
    path: "/tmp/not-written-yet.jsonl",
    modified: "2026-01-01T00:00:02.000Z",
    firstMessage: "runtime",
    transient: true,
  };
  const runtimeOnly = {
    ...runtime,
    id: "runtime-only",
    modified: "2026-01-01T00:00:03.000Z",
  };

  const merged = mergeSessionLists([persisted], [runtime, runtimeOnly]);

  assert.deepEqual(merged.map((session) => session.id), ["runtime-only", "same-id"]);
  assert.equal(merged[1], persisted);
  assert.equal(merged[1].transient, undefined);
});

test("hides transcript system messages and metadata entries while keeping entry ids aligned", () => {
  // Pi >= 0.86 stores the prompt and tool loadout as system messages, bills
  // cache warming as usage entries, and edits model context with context_edit.
  const entries = [
    {
      type: "message",
      id: "sys",
      parentId: null,
      timestamp: "2026-01-01T00:00:00.000Z",
      message: {
        role: "system",
        content: "",
        sections: { preamble: "You are an expert coding assistant.", tools: "- read: Read a file" },
        toolsAdded: [{ name: "read", description: "Read a file", parameters: {} }],
        timestamp: 1,
      },
    },
    userEntry("u1", "sys", "hello"),
    {
      type: "usage",
      id: "warm",
      parentId: "u1",
      timestamp: "2026-01-01T00:00:01.000Z",
      kind: "cache_warm",
      provider: "test",
      model: "test-model",
      usage: { input: 0, output: 1, cacheRead: 100, cacheWrite: 0, totalTokens: 101, cost: { input: 0, output: 0, cacheRead: 0.01, cacheWrite: 0, total: 0.01 } },
    },
    assistantEntry("a1", "warm", "hi"),
    {
      type: "message",
      id: "sys2",
      parentId: "a1",
      timestamp: "2026-01-01T00:00:02.000Z",
      message: { role: "system", content: "", sections: { tools: null }, toolsRemoved: [{ name: "read" }], timestamp: 2 },
    },
    { type: "context_edit", id: "edit", parentId: "sys2", timestamp: "2026-01-01T00:00:03.000Z", targetId: "a1", replacement: null },
    userEntry("u2", "edit", "again"),
  ];

  const context = buildSessionContext(entries);

  assert.deepEqual(context.entryIds, ["u1", "a1", "u2"]);
  assert.deepEqual(context.messages.map((message) => message.role), ["user", "assistant", "user"]);
  assert.equal(JSON.stringify(context).includes("expert coding assistant"), false);

  // System messages never consume the visible tail budget either.
  const tail = buildSessionContext(entries, undefined, { tail: 2 });
  assert.deepEqual(tail.entryIds, ["a1", "u2"]);
});

test("catalogFirstMessage keeps the row title, not the whole first prompt", () => {
  assert.equal(catalogFirstMessage("short request"), "short request");
  const skill = '<skill name="pdf" location="/s/pdf/SKILL.md">\nReferences are relative to /s/pdf.\n\n'
    + "x".repeat(20_000) + "\n</skill>\n\nmerge these";
  assert.equal(catalogFirstMessage(skill), "/skill:pdf merge these");
  // A quoted session is its #title, not its transcript (which the cut would leave unclosed).
  const quoted = "see this\n\n<session-reference title=\"old chat\" id=\"01a1d03f-83b1-7311-b88e-4fa7a73ace2f\" path=\"/s/a.jsonl\" messages=\"2\">\n"
    + "Quoted from an earlier conversation.\n\nUser: " + "y".repeat(2_000) + "\n</session-reference>";
  assert.equal(catalogFirstMessage(quoted), "see this\n\n#old chat");
  assert.equal(catalogFirstMessage("a".repeat(10_000)), "a".repeat(500));
  // A pair straddling the cut is dropped whole rather than left half.
  const straddled = catalogFirstMessage("a".repeat(499) + "😀" + "b");
  assert.equal(straddled, "a".repeat(499));
});
