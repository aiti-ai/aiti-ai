import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { mock, test } from "node:test";
import { Script } from "node:vm";
import ts from "typescript";
import { jiti, refusal, renderHook, renderSession, settle } from "./__fixtures__/agent-session-harness.mjs";

// useSessionModels loads the folder's model list on mount, and again for each
// modelsRefreshKey, retrying a failed load after 2, 5 and 10 seconds. The hook is
// rendered on the hook shim against a stub `fetch`, with mocked timers for the waits.

const { useSessionModels } = await jiti.import("../useSessionModels.ts");
// [fork] the sandbox section below feeds the merged hook's own missingCwdFromBody to the extracted loadModels.
const { missingCwdFromBody } = await jiti.import("@/lib/missing-cwd");

// useSessionModels' MODELS_RETRY_DELAYS_MS.
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

let setupCount = 0;
async function setup(t, fetchImpl, { initialChoices = null, sessionId = null } = {}) {
  const savedFetch = globalThis.fetch;
  mock.timers.enable({ apis: ["setTimeout"] });
  let attempts = 0;
  globalThis.fetch = async (url, init) => { attempts++; return fetchImpl(url, init); };
  let props = {
    isNew: true,
    session: null,
    newSessionCwd: `/project-${++setupCount}`,
    context: undefined,
    initialChoices,
    modelsRefreshKey: 0,
    onNewSessionChoicesChange: undefined,
    addNotice() {},
    sessionIdRef: { current: sessionId },
    ensuringNewSessionRef: { current: null },
    agentRunningRef: { current: false },
    bashRunningRef: { current: false },
    sessionHookMountedRef: { current: true },
    loadSessionRef: { current: async () => null },
  };
  const hook = renderHook(useSessionModels, props);
  let tornDown = false;
  const teardown = async () => {
    if (tornDown) return;
    tornDown = true;
    hook.unmount();
    mock.timers.reset();
    await settle();
    globalThis.fetch = savedFetch;
  };
  t.after(teardown);
  const step = async () => { await settle(); hook.flush(); };
  const tick = async (ms) => { mock.timers.tick(ms); await step(); };
  // A new modelsRefreshKey: the load under way is cancelled and another starts.
  const refresh = () => { props = { ...props, modelsRefreshKey: props.modelsRefreshKey + 1 }; hook.rerender(props); };
  await step();
  return { hook, step, tick, refresh, teardown, attempts: () => attempts, result: () => hook.result };
}

/** Waits out each retry delay: no attempt a moment before it ends, the next one once it has. */
async function retries(state, delays, check) {
  for (const ms of delays) {
    const before = state.attempts();
    await state.tick(ms - 1);
    assert.equal(state.attempts(), before, `nothing before ${ms} ms`);
    await state.tick(1);
    assert.equal(state.attempts(), before + 1, `the next attempt after ${ms} ms`);
    check?.(state.attempts());
  }
}

/** A load that never answers: it ends once its request is cancelled. */
const unanswered = (_url, { signal }) => new Promise((_resolve, reject) => {
  signal.addEventListener("abort", () => reject(signal.reason), { once: true });
});

test("model-load failures stay visible through bounded retries and clear on recovery", async (t) => {
  for (const [fetchImpl, expected] of [
    [async () => { throw new TypeError("Failed to fetch"); }, "Failed to fetch"],
    [async () => Response.json({ error: "Access denied" }, { status: 403 }), "Access denied"],
    [async () => new Response("Unavailable", { status: 503 }), "Failed to load models (HTTP 503)"],
    [async () => ({ ok: true, json: async () => { throw new SyntaxError("Invalid JSON"); } }), "Invalid JSON"],
  ]) {
    const state = await setup(t, fetchImpl);
    const shown = () => {
      assert.equal(state.result().modelError, expected);
      assert.equal(state.result().modelsMissingCwd, null);
    };
    assert.equal(state.attempts(), 1);
    shown();
    await retries(state, RETRY_DELAYS_MS, shown);
    await state.tick(60_000);
    assert.equal(state.attempts(), 4, "three retries, then no more");
    await state.teardown();
  }

  let attempts = 0;
  const recovered = await setup(t, async () => {
    if (++attempts === 1) throw new TypeError("Failed to fetch");
    return Response.json({
      models: { "custom:test": "Test" },
      modelList: [{ provider: "custom", id: "test", name: "Test" }],
      defaultModel: { provider: "custom", modelId: "test" },
      thinkingLevelPins: { "custom/test": "high" },
    });
  });
  assert.equal(recovered.result().modelError, "Failed to fetch");
  await retries(recovered, [2_000]);
  await recovered.tick(60_000);
  assert.equal(attempts, 2);
  assert.equal(recovered.result().modelError, null);
  assert.equal(recovered.result().modelList[0].id, "test");
  assert.equal(recovered.result().newSessionDefaultModel.modelId, "test");
  assert.equal(recovered.result().displayThinkingLevel, "high");
});

test("a folder that no longer exists is reported as such, not as a model error (#1422)", async (t) => {
  let attempts = 0;
  const state = await setup(t, async () => {
    if (++attempts <= 2) {
      return Response.json({ error: "Directory does not exist: /old/app", reason: "cwd-missing", cwd: "/old/app" }, { status: 400 });
    }
    return Response.json({ models: {}, modelList: [] });
  });
  const shown = () => [state.result().modelsMissingCwd, state.result().modelError];
  assert.deepEqual(shown(), ["/old/app", null]);
  await retries(state, [2_000]);
  assert.deepEqual(shown(), ["/old/app", null]);
  await retries(state, [5_000]);
  assert.equal(attempts, 3);
  assert.deepEqual(shown(), [null, null]);
});

test("a model load that succeeds never clears the folder a refused prompt reported (#1422)", async (t) => {
  t.mock.method(console, "error", () => {});
  // A load answered from a removed worktree's main repo succeeds while the folder
  // is still gone: the composer keeps naming it.
  const session = await renderSession(t, {
    server: {
      commands: {
        prompt: () => refusal("Directory does not exist: /old/app", 409, { reason: "cwd-missing", cwd: "/old/app", code: "prompt_rejected", accepted: false }),
      },
    },
  });
  await session.hook.result.handleSend("hello");
  await session.step();
  assert.equal(session.hook.result.missingCwd, "/old/app");
  const loads = () => session.requests.filter((request) => request.url.startsWith("/api/models")).length;
  const before = loads();
  session.rerender({ modelsRefreshKey: 1 });
  await session.step();
  // [fork] the refresh reruns loadModels, but the fork coalesces model loads through
  // fetchModelsShared's load window (modelsShared TTL) — a rerender this soon shares the
  // recent POST instead of issuing a second one. The pinned behavior is unchanged: the
  // rerun clears modelError and never touches the prompt-refused missingCwd.
  assert.equal(loads(), before, "the refresh coalesces into the load window (no duplicate POST)");
  assert.equal(session.hook.result.modelError, null);
  assert.equal(session.hook.result.missingCwd, "/old/app");
});

test("cancelling model loads prevents state writes and further retries", async (t) => {
  // The shared request does not forward the caller's signal (a caller that unmounts
  // first must not tear down another caller's request); an aborted caller drops the
  // answer after it returns. The fork's sandbox variant below pins the same contract.
  const reading = Promise.withResolvers();
  const release = Promise.withResolvers();
  const state = await setup(t, async () => ({
    ok: true,
    json: async () => {
      reading.resolve();
      await release.promise;
      return { models: { "custom:test": "Test" }, modelList: [{ provider: "custom", id: "test", name: "Test" }] };
    },
  }));
  await reading.promise; // request is in flight
  state.hook.unmount();
  release.resolve(); // release the shared request
  await settle();
  assert.deepEqual(state.result().modelList, []);
  assert.deepEqual(state.result().modelNames, {});
  await state.teardown();

  // A retry waiting out its delay when the load is cancelled.
  const waiting = await setup(t, async () => { throw new TypeError("Failed to fetch"); });
  assert.equal(waiting.attempts(), 1);
  waiting.hook.unmount();
  await waiting.tick(60_000);
  assert.equal(waiting.attempts(), 1);
});

test("a picked model the folder offers keeps its pinned reasoning level; one it does not list goes back to automatic", async (t) => {
  const catalog = {
    models: { "custom:test": "Test", "custom:fast": "Fast" },
    modelList: [{ provider: "custom", id: "test", name: "Test" }, { provider: "custom", id: "fast", name: "Fast" }],
    defaultModel: { provider: "custom", modelId: "test" },
    thinkingLevelPins: { "custom/test": "high", "custom/fast": "low" },
  };
  // Carried over from the composer this one replaced, and offered here.
  const fast = { provider: "custom", modelId: "fast" };
  const offered = await setup(t, async () => Response.json(catalog), { initialChoices: { model: fast, thinkingLevel: null } });
  assert.equal(offered.result().newSessionModelOverrideRef.current, fast);
  assert.equal(offered.result().newSessionModel, fast);
  assert.equal(offered.result().displayThinkingLevel, "low");
  await offered.teardown();

  // A model another project scoped in that this one does not list.
  const missing = await setup(t, async () => Response.json(catalog), { initialChoices: { model: { provider: "other", modelId: "gone" }, thinkingLevel: null } });
  assert.equal(missing.result().newSessionModelOverrideRef.current, null);
  assert.equal(missing.result().newSessionModel, null);
  assert.equal(missing.result().displayThinkingLevel, "high");
  await missing.teardown();

  // A failed load answers 200 with no models (withSafeModelLoadFailure): nothing to compare with, the pick stays.
  const failed = await setup(t, async () => Response.json({ models: {}, modelList: [], defaultModel: null, modelError: "Models could not be loaded" }), { initialChoices: { model: fast, thinkingLevel: null } });
  assert.equal(failed.result().newSessionModelOverrideRef.current, fast);
  assert.equal(failed.result().newSessionModel, fast);
  await failed.teardown();

  // Once the session exists it keeps whatever it was started with.
  const started = await setup(t, async () => Response.json(catalog), { initialChoices: { model: { provider: "other", modelId: "gone" }, thinkingLevel: null }, sessionId: "live" });
  assert.deepEqual(started.result().newSessionModelOverrideRef.current, { provider: "other", modelId: "gone" });
});

// ── Fork sandbox layer (aiti fork union) ──
// The half above renders the hook as a component; the sandbox below drives its internals
// directly: it extracts loadModels / applyModelsResponse / the bounded-retry effect from
// hooks/useSessionModels.ts and evaluates them on a stubbed scope (node:vm `with` context),
// as the fork's pre-harness suite did.

const source = ts.createSourceFile(
  "useSessionModels.ts",
  await readFile(new URL("./useSessionModels.ts", import.meta.url), "utf8"),
  ts.ScriptTarget.Latest,
  true,
);
const nodes = [];
function visit(node) {
  nodes.push(node);
  ts.forEachChild(node, visit);
}
visit(source);
const loader = nodes.find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === "loadModels");
// loadModels now delegates the "response -> state" mapping to applyModelsResponse (shared by
// cache replay and network results); the sandbox likewise extracts its function body and
// evaluates it on the same context as loadModels (free variables = setters/refs).
const applyDecl = nodes.find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === "applyModelsResponse");
const schedule = nodes.find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === "MODELS_RETRY_DELAYS_MS");
// loadModels now issues requests via the module-level fetchModelsShared (load-window
// coalescing) -- the sandbox must inject it together with its dependencies (the shared
// Map / TTL); each setup gets a fresh Map so tests stay isolated.
const sharedFn = nodes.find((node) => ts.isFunctionDeclaration(node) && node.name?.getText(source) === "fetchModelsShared");
const sharedMapDecl = nodes.find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === "modelsShared");
const sharedTtlDecl = nodes.find((node) => ts.isVariableDeclaration(node) && node.name.getText(source) === "MODELS_SHARED_TTL_MS");
const effect = nodes.find((node) => ts.isCallExpression(node)
  && node.expression.getText(source) === "useEffect"
  && node.arguments[1]?.getText(source) === "[loadModels, modelsRefreshKey]");
const retry = effect.arguments[0].body.statements.find(ts.isExpressionStatement).expression;
function script(text) {
  return new Script(ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ESNext } }).outputText);
}
const loadScript = script(`(${loader.initializer.arguments[0].getText(source)})`);
const applyScript = applyDecl ? script(`(${applyDecl.initializer.arguments[0].getText(source)})`) : null;
const retryScript = script(retry.getText(source));

function sandboxSetup(fetchImpl, opts = {}) {
  const writes = [];
  const delays = [];
  const context = {
    Error, DOMException,
    controller: new AbortController(),
    newSessionCwd: opts.newSessionCwd ?? "/project", session: opts.session ?? null, isNew: opts.isNew ?? true, newSessionBackend: opts.newSessionBackend ?? null,
    modelsRefreshKey: 0,
    sessionIdRef: { current: opts.sessionId ?? null }, thinkingLevelOverrideRef: { current: null }, newSessionModelOverrideRef: { current: null },
    // The fork wraps API addresses for sub-path deployments (/dev prefix) with apiUrl(); inside the sandbox it passes through.
    apiUrl: (path) => path,
    thinkingLevelPinsRef: { current: {} }, defaultThinkingLevelRef: { current: null }, allModelsLoadRef: { current: null },
    asConcreteThinkingLevel: (value) => (!value || value === "auto" ? null : value),
    fetch: fetchImpl,
    missingCwdFromBody,
    // Backend sessions call this for the list_models capability; individual tests inject
    // their own probe (the pi-family gate must never reach it).
    sendAgentCommand: opts.sendAgentCommand ?? (async () => { throw new Error("backend catalog not available in this test"); }),
    delay: async (ms) => { delays.push(ms); },
  };
  // These snippets must be evaluated on the **same context object**: free variables of the
  // function closures resolve against the context they were created in -- evaluating them
  // on a fresh empty context fails with "modelsShared is not defined".
  context.MODELS_RETRY_DELAYS_MS = script(schedule.initializer.getText(source)).runInNewContext(context);
  context.modelsShared = script(`(${sharedMapDecl.initializer.getText(source)})`).runInNewContext(context);
  context.MODELS_SHARED_TTL_MS = script(`(${sharedTtlDecl.initializer.getText(source)})`).runInNewContext(context);
  context.fetchModelsShared = script(`(${sharedFn.getText(source)})`).runInNewContext(context);
  for (const name of ["ModelError", "ModelsMissingCwd", "ModelNames", "ModelScopeWarnings", "IsModelScopeActive", "AllModelList", "ModelThinkingLevels", "ModelThinkingLevelMaps", "ModelList", "ModelsListed", "NewSessionDefaultModel", "NewSessionDefaultThinkingLevel", "SavedDefaultThinkingLevel", "NewSessionModel", "ModelsRefreshable"]) {
    context[`set${name}`] = (value) => writes.push([name, value]);
  }
  // `setDefaultThinkingLevel` (upstream #1986) also keeps the value in a ref; the sandbox
  // records it as the same write the plain setter made.
  context.newSessionDefaultThinkingLevelRef = { current: null };
  context.setDefaultThinkingLevel = (value) => {
    context.newSessionDefaultThinkingLevelRef.current = value;
    writes.push(["NewSessionDefaultThinkingLevel", value]);
  };
  // Client-side cache layer: by default no cache hits / no writes (existing tests unaffected);
  // tests can inject hit/write probes.
  context.readCachedModels = opts.readCachedModels ?? (() => null);
  context.writeCachedModels = opts.writeCachedModels ?? (() => {});
  // Backend catalog cache layer (new-session page with a selected backend): same defaults.
  context.readBackendModels = opts.readBackendModels ?? (() => []);
  context.writeBackendModels = opts.writeBackendModels ?? (() => {});
  if (applyScript) context.applyModelsResponse = applyScript.runInNewContext(context);
  context.loadModels = loadScript.runInNewContext(context);
  return { context, writes, delays, run: () => retryScript.runInNewContext(context) };
}

test("cached models render before the network response arrives", async () => {
  const cached = {
    models: { "custom:cached": "Cached" },
    modelList: [{ id: "cached", name: "Cached", provider: "custom" }],
    defaultModel: { provider: "custom", modelId: "cached" },
  };
  const cachedWrites = [];
  const reads = [];
  const state = sandboxSetup(async () => Response.json({
    models: { "custom:net": "Net" },
    modelList: [{ id: "net", name: "Net", provider: "custom" }],
  }), {
    readCachedModels: (cwd) => { reads.push(cwd); return cached; },
    writeCachedModels: (cwd, data) => { cachedWrites.push({ cwd, data }); },
  });
  await state.run();
  // Same cwd: cache is replayed first, then overwritten once the network result arrives
  const listWrites = state.writes.filter(([name]) => name === "ModelList").map(([, value]) => value[0]?.name);
  assert.deepEqual(listWrites, ["Cached", "Net"]);
  assert.deepEqual(reads, ["/project"]);
  assert.equal(cachedWrites.length, 1);
  assert.equal(cachedWrites[0].cwd, "/project");
  assert.equal(cachedWrites[0].data.modelList[0].name, "Net");
  // The cached default model also takes effect before the network response arrives
  assert.ok(state.writes.some(([name, value]) => name === "NewSessionDefaultModel" && value?.modelId === "cached"));
});

test("cached models stay visible when every refresh attempt fails", async () => {
  const cached = { models: { "custom:cached": "Cached" }, modelList: [{ id: "cached", name: "Cached", provider: "custom" }] };
  const state = sandboxSetup(async () => { throw new TypeError("Failed to fetch"); }, {
    readCachedModels: () => cached,
  });
  await state.run();
  assert.ok(state.writes.some(([name, value]) => name === "ModelList" && value[0]?.name === "Cached"));
  // Cache replay writes ModelError=null once first (nothing to show yet), then each failure records the error
  const errors = state.writes.filter(([name]) => name === "ModelError").map(([, value]) => value).filter(Boolean);
  assert.deepEqual(errors, ["Failed to fetch", "Failed to fetch", "Failed to fetch", "Failed to fetch"]);
});

// The inline hook's own cancellation semantics (the upstream variant above covers its
// extracted hook; this one pins the fork's live implementation).
test("cancelling model loads prevents state writes and further retries", async () => {
  // The shared request no longer forwards the caller's signal (otherwise a caller that
  // unmounts first would tear down the shared request of other callers); caller abort
  // semantics are guaranteed by loadModels calling throwIfAborted after the result
  // returns -- so here the shared request returns normally and we assert zero writes/zero retries.
  for (const status of [200, 403]) {
    const reading = Promise.withResolvers();
    const release = Promise.withResolvers();
    const state = sandboxSetup(async () => ({
      ok: status === 200, status,
      json: async () => { reading.resolve(); await release.promise; return { models: {}, modelList: [] }; },
    }));
    const completed = state.run();
    await reading.promise; // request is in flight
    state.context.controller.abort();
    release.resolve(); // release the shared request
    await completed;
    assert.deepEqual(state.writes, []);
    assert.deepEqual(state.delays, []);
  }

  const late = sandboxSetup(async () => ({
    ok: true,
    json: async () => {
      late.context.controller.abort();
      return { models: {}, modelList: [] };
    },
  }));
  await late.run();
  assert.deepEqual(late.writes, []);

  let attempts = 0;
  const waiting = sandboxSetup(async () => { attempts++; throw new TypeError("Failed to fetch"); });
  waiting.context.delay = async () => waiting.context.controller.abort();
  await waiting.run();
  assert.equal(attempts, 1);
});

test("pi-family sessions never ask the backend for list_models (opening must not spawn)", async () => {
  for (const agent of ["pi", undefined]) {
    const commands = [];
    const requests = [];
    const state = sandboxSetup(async (url, init) => {
      requests.push({ url, method: init?.method, body: init?.body });
      return Response.json({ models: { "custom:test": "Test" }, modelList: [{ provider: "custom", id: "test", name: "Test" }] });
    }, {
      isNew: false,
      sessionId: "7f267d0b-1111-2222-3333-444455556666",
      session: { id: "7f267d0b-1111-2222-3333-444455556666", ...(agent ? { agent } : {}), cwd: "/project" },
      sendAgentCommand: async (id, cmd) => {
        commands.push({ id, cmd });
        return { models: [] };
      },
    });
    await state.run();
    assert.deepEqual(commands, [], `agent=${agent}: list_models must not be sent (a cold spawn session would start an agent process)`);
    assert.ok(requests.some((r) => r.url === "/api/models" && r.method === "POST"), `agent=${agent}: the host catalog is the pi-family source`);
    assert.ok(state.writes.some(([name, value]) => name === "ModelList" && value[0]?.id === "test"));
  }
});

test("external backend sessions still use the list_models catalog", async () => {
  const requests = [];
  const calls = [];
  const state = sandboxSetup(async (url) => {
    requests.push(url);
    throw new Error("local catalog must not be requested for backend sessions");
  }, {
    isNew: false,
    sessionId: "zcode:sess_1",
    session: { id: "zcode:sess_1", agent: "zcode", cwd: "/project" },
    sendAgentCommand: async (id, cmd) => {
      calls.push({ id, type: cmd.type });
      return { models: [{ id: "m1", provider: "zcode", label: "M1" }] };
    },
  });
  await state.run();
  assert.deepEqual(calls, [{ id: "zcode:sess_1", type: "list_models" }]);
  assert.deepEqual(requests, []);
  assert.ok(state.writes.some(([name, value]) => name === "ModelList" && value[0]?.id === "m1"));
});

test("tui-bridge sessions keep the backend catalog (socket attach, no spawn)", async () => {
  const calls = [];
  const state = sandboxSetup(async () => { throw new Error("the bridge session has its own catalog"); }, {
    isNew: false,
    sessionId: "9a9a9a9a-1111-2222-3333-444455556666",
    session: { id: "9a9a9a9a-1111-2222-3333-444455556666", agent: "tui-bridge", cwd: "/project" },
    sendAgentCommand: async (id, cmd) => {
      calls.push(cmd.type);
      return { models: [{ id: "bridge-model", provider: "pi", label: "Bridge Model" }] };
    },
  });
  await state.run();
  assert.deepEqual(calls, ["list_models"]);
  assert.ok(state.writes.some(([name, value]) => name === "ModelList" && value[0]?.id === "bridge-model"));
});

test("new-session backend catalog: cached list replays first, network result overwrites and rewrites the cache", async () => {
  const reads = [];
  const cacheWrites = [];
  const state = sandboxSetup(async (url) => {
    assert.equal(url, "/api/session-backends?provider=aiti-acp-agent%2Fclaude-code");
    return Response.json({
      models: [
        { id: "net-model", provider: "claude-code", label: "Net Model" },
        { id: "net-model-2", provider: "claude-code", label: "Net Model 2", hint: "hint" },
      ],
      refreshable: true,
    });
  }, {
    newSessionBackend: "aiti-acp-agent/claude-code",
    readBackendModels: (p) => { reads.push(p); return [{ id: "cached-model", provider: "claude-code", label: "Cached Model" }]; },
    writeBackendModels: (p, models) => { cacheWrites.push({ p, models }); },
  });
  await state.run();
  assert.deepEqual(reads, ["aiti-acp-agent/claude-code"]);
  // Show-first: the replay renders before the network result arrives
  const listWrites = state.writes.filter(([name]) => name === "ModelList").map(([, value]) => value[0]?.name);
  assert.deepEqual(listWrites, ["Cached Model", "Net Model"]);
  // Non-empty answer rewrites the cache with the network rows (extras included)
  assert.equal(cacheWrites.length, 1);
  assert.equal(cacheWrites[0].p, "aiti-acp-agent/claude-code");
  assert.equal(cacheWrites[0].models[0].id, "net-model");
  assert.equal(cacheWrites[0].models[1].hint, "hint");
  assert.ok(state.writes.some(([name, value]) => name === "ModelsRefreshable" && value === true));
  assert.ok(state.writes.some(([name, value]) => name === "NewSessionDefaultModel" && value?.modelId === "net-model"));
});

test("new-session backend catalog: an empty server answer keeps the replayed cache (background probe not landed yet)", async () => {
  const state = sandboxSetup(async () => Response.json({ models: [], refreshable: true }), {
    newSessionBackend: "aiti-acp-agent/claude-code",
    readBackendModels: () => [{ id: "cached-model", provider: "claude-code", label: "Cached Model" }],
    writeBackendModels: () => { throw new Error("an empty answer must not rewrite the cache"); },
  });
  await state.run();
  const listWrites = state.writes.filter(([name]) => name === "ModelList").map(([, value]) => value[0]?.name);
  assert.deepEqual(listWrites, ["Cached Model"]);
  assert.ok(!state.writes.some(([name, value]) => name === "ModelError" && value));
  assert.ok(!state.writes.some(([name, value]) => name === "NewSessionDefaultModel" && value === null));
});

test("new-session backend catalog: an empty answer with no cache still surfaces the empty state", async () => {
  const state = sandboxSetup(async () => Response.json({ models: [] }), {
    newSessionBackend: "aiti-acp-agent/claude-code",
  });
  await state.run();
  assert.ok(state.writes.some(([name, value]) => name === "ModelList" && Array.isArray(value) && value.length === 0));
  assert.ok(state.writes.some(([name, value]) => name === "ModelError" && /No models available/.test(String(value))));
  assert.ok(state.writes.some(([name, value]) => name === "NewSessionDefaultModel" && value === null));
});

test("new-session backend catalog: a network failure keeps the replayed cache (no local-list fallback)", async () => {
  const requests = [];
  const state = sandboxSetup(async (url) => { requests.push(url); throw new TypeError("Failed to fetch"); }, {
    newSessionBackend: "aiti-acp-agent/claude-code",
    readBackendModels: () => [{ id: "cached-model", provider: "claude-code", label: "Cached Model" }],
  });
  await state.run();
  assert.ok(state.writes.some(([name, value]) => name === "ModelList" && value[0]?.name === "Cached Model"));
  // No error surfaced and no retry: the cache stays visible, a later mount revalidates
  assert.ok(!state.writes.some(([name, value]) => name === "ModelError" && value));
  assert.deepEqual(state.delays, []);
  assert.ok(requests.every((url) => url.startsWith("/api/session-backends?provider=")));
});

// ── A model switch behind a fresh composer (#1986, useSessionModels) ────
// Once the composer's session has started (a `/` menu opened one), switching
// the model re-sends the level that start would have used, and a switch back
// to automatic sends the level the composer now shows.
const hookSource = await readFile(new URL("./useSessionModels.ts", import.meta.url), "utf8");
const hookFile = ts.createSourceFile("useSessionModels.ts", hookSource, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
let handleModelChangeDecl;
(function visit(node) {
  if (ts.isVariableDeclaration(node) && node.name.getText(hookFile) === "handleModelChange") {
    handleModelChangeDecl = node;
    return;
  }
  ts.forEachChild(node, visit);
})(hookFile);
const handleModelChangeScript = new Script(ts.transpileModule(
  `(${handleModelChangeDecl.initializer.arguments[0].getText(hookFile)})`,
  { compilerOptions: { target: ts.ScriptTarget.ES2020 } },
).outputText);

function modelSwitchSetup({ pick = null, pins = {}, defaultLevel = "medium", statusLevel = "low" } = {}) {
  const commands = [];
  const defaults = [];
  const context = {
    isNew: true,
    newSessionModelOverrideRef: { current: null },
    thinkingLevelOverrideRef: { current: pick },
    thinkingLevelPinsRef: { current: pins },
    defaultThinkingLevelRef: { current: defaultLevel },
    sessionIdRef: { current: "sid" },
    ensuringNewSessionRef: { current: Promise.resolve("sid") },
    sessionHookMountedRef: { current: true },
    setNewSessionModel() {},
    setPendingModel() {},
    setDefaultThinkingLevel(value) { defaults.push(value); },
    sendAgentCommand: async (sid, command) => { commands.push(command); return null; },
    // The live hook holds preferences on a dormant session; this sandbox has no
    // liveness state, so it always sends (the deferral itself is covered in
    // useAgentSession.test.mjs).
    deferControlCommand: () => false,
    agentStatusUrl: (sid) => `/api/agent/${sid}?systemPrompt=0`,
    fetch: async () => ({ ok: true, json: async () => ({ state: { thinkingLevel: statusLevel } }) }),
    asConcreteThinkingLevel: (value) => (value ? value : null),
    console,
    // The non-isNew branch below never runs with isNew = true; the identifiers only
    // need to exist for the closure to compile.
    currentModelOverride: null, modelSwitchPendingRef: { current: false }, setCurrentModelOverride() {},
    agentRunningRef: { current: false }, bashRunningRef: { current: false }, agentRunModelRef: { current: null },
    setLiveModel() {}, setModelSwitchPending() {}, setModelSwitching() {}, loadSession: async () => {},
    syncLiveModel() {}, addNotice() {},
  };
  return { context, commands, defaults, run: () => handleModelChangeScript.runInNewContext(context) };
}

test("a started session's model switch re-sends the picked level (#1986)", async () => {
  const state = modelSwitchSetup({ pick: "low" });
  await state.run()("p", "m");
  assert.deepEqual(state.commands.map((c) => c.type), ["set_model", "set_thinking_level"]);
  assert.equal(state.commands[1].level, "low");
});

test("without a pick, the new model's pinned level is sent, else the level pi took is shown (#1986)", async () => {
  const pinned = modelSwitchSetup({ pins: { "p/m": "high" } });
  await pinned.run()("p", "m");
  assert.deepEqual(pinned.commands.map((c) => c.type), ["set_model", "set_thinking_level"]);
  assert.equal(pinned.commands[1].level, "high");

  const bare = modelSwitchSetup({ statusLevel: "minimal" });
  await bare.run()("p", "m");
  assert.deepEqual(bare.commands.map((c) => c.type), ["set_model"]);
  assert.equal(bare.defaults.at(-1), "minimal");
});

test("an all-models load that races a scoped reload is asked again, not dropped", async (t) => {
  const scoped = {
    models: { "e2e:model-0": "Model 0" },
    modelList: [{ provider: "e2e", id: "model-0", name: "Model 0" }],
    defaultModel: { provider: "e2e", modelId: "model-0" },
    isScoped: true,
  };
  const all = {
    models: {},
    modelList: [{ provider: "other", id: "x-1", name: "Other X" }],
  };
  const pending = [];
  const state = await setup(t, (_url, init) => {
    const body = init?.body ? JSON.parse(String(init.body)) : null;
    if (body?.scope === "all") {
      return new Promise((resolve) => pending.push(() => resolve(Response.json(all))));
    }
    return Response.json(scoped);
  });
  state.result().loadAllModels();
  assert.equal(pending.length, 1);
  // A scoped reload lands while the all list is in flight: it replaces the maps the
  // all load merges into, so that answer is stale.
  state.refresh();
  await state.step();
  pending[0]();
  await state.step();
  assert.equal(pending.length, 2, "the racing load is asked again");
  pending[1]();
  await state.step();
  assert.deepEqual(state.result().allModelList?.map((model) => model.id), ["x-1"]);
});
