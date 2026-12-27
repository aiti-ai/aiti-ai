// Unit tests for the page-wide network status monitor (lib/network-status.ts).
//
// Contract:
//   - window "offline" → "offline" immediately, no probing;
//   - window "online" → probe; only a successful probe returns to "online";
//   - "unreachable" requires FAILURES_TO_BROADCAST consecutive failed probes; one success recovers;
//   - any response < 500 proves reachability (4xx included); >= 500 and rejected fetches are failures;
//   - conn-guard's failure report triggers a probe (throttled), the probe's own URL is ignored;
//   - returning to the foreground while not online probes immediately;
//   - transitions are broadcast on the module channel and as window "piwe-network-status".
//
// Isolation: module state is a singleton; each case gets a fresh jiti instance
// (moduleCache: false), like lib/agent-running-events.backend-conn.test.mjs.
import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { moduleCache: false });

const originalDescriptors = {
  window: Object.getOwnPropertyDescriptor(globalThis, "window"),
  document: Object.getOwnPropertyDescriptor(globalThis, "document"),
  navigator: Object.getOwnPropertyDescriptor(globalThis, "navigator"),
  fetch: Object.getOwnPropertyDescriptor(globalThis, "fetch"),
};

function restore(name) {
  const descriptor = originalDescriptors[name];
  if (descriptor) Object.defineProperty(globalThis, name, descriptor);
  else delete globalThis[name];
}

function makeEnv({ online = true, fetchImpl } = {}) {
  const handlers = new Map();
  const windowEvents = [];
  const timers = new Set();

  const window = {
    addEventListener: (type, fn) => {
      if (!handlers.has(type)) handlers.set(type, new Set());
      handlers.get(type).add(fn);
    },
    removeEventListener: (type, fn) => { handlers.get(type)?.delete(fn); },
    dispatchEvent: (ev) => { windowEvents.push(ev); return true; },
  };
  const document = {
    visibilityState: "visible",
    addEventListener: (type, fn) => {
      if (!handlers.has(`doc:${type}`)) handlers.set(`doc:${type}`, new Set());
      handlers.get(`doc:${type}`).add(fn);
    },
    removeEventListener: (type, fn) => { handlers.get(`doc:${type}`)?.delete(fn); },
  };

  Object.defineProperty(globalThis, "window", { value: window, configurable: true, writable: true });
  Object.defineProperty(globalThis, "document", { value: document, configurable: true, writable: true });
  Object.defineProperty(globalThis, "navigator", { value: { onLine: online }, configurable: true, writable: true });

  let fetchCalls = 0;
  Object.defineProperty(globalThis, "fetch", {
    value: (...args) => {
      fetchCalls += 1;
      return fetchImpl ? fetchImpl(...args) : Promise.resolve({ status: 200 });
    },
    configurable: true,
    writable: true,
  });

  const realSetTimeout = globalThis.setTimeout;
  // Track retry timers so cleanup can clear them (the module uses global setTimeout).
  globalThis.setTimeout = (fn, ms) => {
    const id = realSetTimeout(() => { timers.delete(id); fn(); }, ms);
    timers.add(id);
    return id;
  };

  return {
    window,
    document,
    fetchCalls: () => fetchCalls,
    fireWindow: (type) => { for (const fn of handlers.get(type) ?? []) fn(); },
    fireDocument: (type) => { for (const fn of handlers.get(`doc:${type}`) ?? []) fn(); },
    windowStates: () => windowEvents.map((e) => e.detail?.status),
    cleanup(lib) {
      lib?.resetNetworkStatusForTests?.();
      for (const id of timers) clearTimeout(id);
      timers.clear();
      globalThis.setTimeout = realSetTimeout;
      restore("window");
      restore("document");
      restore("navigator");
      restore("fetch");
    },
  };
}

async function freshLib() {
  return jiti.import("./network-status.ts");
}

test("offline event immediately goes offline without probing; online + successful probe recovers", async () => {
  const env = makeEnv({ online: true, fetchImpl: () => Promise.resolve({ status: 200 }) });
  const lib = await freshLib();
  try {
    lib.installNetworkStatusMonitor();
    const states = [];
    lib.onNetworkStatusChange((s) => states.push(s));
    assert.equal(lib.getNetworkStatus(), "online");

    Object.defineProperty(globalThis.navigator, "onLine", { value: false, configurable: true });
    env.fireWindow("offline");
    assert.equal(lib.getNetworkStatus(), "offline");
    assert.deepEqual(states, ["offline"]);
    assert.equal(env.fetchCalls(), 0, "no probe while the browser reports offline");

    Object.defineProperty(globalThis.navigator, "onLine", { value: true, configurable: true });
    env.fireWindow("online");
    await lib.probeNow(); // the online handler started this same probe; awaiting is idempotent
    assert.equal(lib.getNetworkStatus(), "online");
    assert.deepEqual(states, ["offline", "online"]);
    assert.equal(env.fetchCalls(), 1);
    assert.deepEqual(env.windowStates(), ["offline", "online"]);
  } finally {
    env.cleanup(lib);
  }
});

test("unreachable needs two consecutive failed probes; one success recovers", async () => {
  let ok = false;
  const env = makeEnv({ fetchImpl: () => (ok ? Promise.resolve({ status: 200 }) : Promise.reject(new TypeError("Failed to fetch"))) });
  const lib = await freshLib();
  try {
    lib.installNetworkStatusMonitor();
    const states = [];
    lib.onNetworkStatusChange((s) => states.push(s));

    await lib.probeNow();
    assert.equal(lib.getNetworkStatus(), "online", "a single failure must not raise the banner");
    await lib.probeNow();
    assert.equal(lib.getNetworkStatus(), "unreachable");
    assert.deepEqual(states, ["unreachable"]);

    ok = true;
    await lib.probeNow();
    assert.equal(lib.getNetworkStatus(), "online");
    assert.deepEqual(states, ["unreachable", "online"]);
  } finally {
    env.cleanup(lib);
  }
});

test("HTTP 4xx counts as reachable, 5xx as failure", async () => {
  let statusCode = 404;
  const env = makeEnv({ fetchImpl: () => Promise.resolve({ status: statusCode }) });
  const lib = await freshLib();
  try {
    lib.installNetworkStatusMonitor();
    await lib.probeNow();
    assert.equal(lib.getNetworkStatus(), "online");

    statusCode = 503;
    await lib.probeNow();
    assert.equal(lib.getNetworkStatus(), "online", "first 5xx is below the threshold");
    await lib.probeNow();
    assert.equal(lib.getNetworkStatus(), "unreachable");
  } finally {
    env.cleanup(lib);
  }
});

test("conn-guard failure report probes once per gap; the probe URL itself is ignored", async () => {
  const env = makeEnv({ fetchImpl: () => Promise.reject(new TypeError("Failed to fetch")) });
  const lib = await freshLib();
  try {
    lib.installNetworkStatusMonitor();

    lib.noteSameOriginFetchFailure("/api/sessions");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(env.fetchCalls(), 1);

    lib.noteSameOriginFetchFailure("/api/agent/x"); // within FAILURE_PROBE_GAP_MS → coalesced
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(env.fetchCalls(), 1);

    lib.noteSameOriginFetchFailure("/api/ping"); // the probe's own failure must not recurse
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(env.fetchCalls(), 1);
  } finally {
    env.cleanup(lib);
  }
});

test("a successful same-origin fetch re-confirms a non-online state", async () => {
  let ok = false;
  const env = makeEnv({ fetchImpl: () => (ok ? Promise.resolve({ status: 200 }) : Promise.reject(new TypeError("Failed to fetch"))) });
  const lib = await freshLib();
  try {
    lib.installNetworkStatusMonitor();
    await lib.probeNow();
    await lib.probeNow();
    assert.equal(lib.getNetworkStatus(), "unreachable");

    ok = true;
    lib.noteSameOriginFetchSuccess("/api/sessions");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(lib.getNetworkStatus(), "online");
  } finally {
    env.cleanup(lib);
  }
});

test("returning to the foreground while unreachable probes immediately", async () => {
  let ok = false;
  const env = makeEnv({ fetchImpl: () => (ok ? Promise.resolve({ status: 200 }) : Promise.reject(new TypeError("Failed to fetch"))) });
  const lib = await freshLib();
  try {
    lib.installNetworkStatusMonitor();
    await lib.probeNow();
    await lib.probeNow();
    assert.equal(lib.getNetworkStatus(), "unreachable");

    const before = env.fetchCalls();
    ok = true;
    env.fireDocument("visibilitychange");
    await new Promise((r) => setTimeout(r, 0));
    assert.equal(env.fetchCalls(), before + 1);
    assert.equal(lib.getNetworkStatus(), "online");
  } finally {
    env.cleanup(lib);
  }
});

test("a page that loads offline starts offline", async () => {
  const env = makeEnv({ online: false });
  const lib = await freshLib();
  try {
    lib.installNetworkStatusMonitor();
    assert.equal(lib.getNetworkStatus(), "offline");
    assert.equal(env.fetchCalls(), 0);
  } finally {
    env.cleanup(lib);
  }
});
