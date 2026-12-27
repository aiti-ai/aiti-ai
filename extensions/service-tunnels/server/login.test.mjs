/**
 * server/login.test.mjs — generic CLI login domain endpoints
 * (login-status / login-start / login-cancel / login-logout / login-events)
 * driven by a mock library `login` surface + `target` parameter.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { handleApi } from "./api.ts";

function mockLibrary(overrides = {}) {
  const listeners = new Set();
  const states = new Map();
  const loggedIn = new Map();
  const targets = [
    { id: "acme", tool: "acmetool", loginArgs: ["auth", "login"], variants: ["default", "sso"], defaultVariant: "default" },
    { id: "devtunnel", tool: "devtunnel", loginArgs: ["user", "login", "-d", "-g"], variants: ["github", "microsoft"], defaultVariant: "github" },
  ];
  const state = (target) => states.get(target) ?? { status: "idle", running: false, target, output: "" };
  const emit = (target, type) => {
    for (const cb of [...listeners]) cb({ type, target, state: state(target) });
  };
  const login = {
    targets: () => targets,
    status: async (target) => ({
      installed: true,
      loggedIn: Boolean(loggedIn.get(target)),
      detail: loggedIn.get(target) ? "Signed in — Acme · alice" : "Not logged in",
    }),
    state,
    start: async (target, opts = {}) => {
      const spec = targets.find((t) => t.id === target);
      const variant = opts.variant && spec?.variants.includes(opts.variant) ? opts.variant : spec?.defaultVariant;
      const next = {
        status: "waiting",
        running: true,
        target,
        ...(variant ? { variant } : {}),
        command: `${spec?.tool ?? target} auth login`,
        output: "Visit https://login.example.test/device and enter code: WXYZ-7890",
        verificationUrl: "https://login.example.test/device",
        deviceCode: "WXYZ-7890",
      };
      states.set(target, next);
      emit(target, "state");
      return next;
    },
    cancel: async (target) => {
      const next = { ...state(target), status: "cancelled", running: false };
      states.set(target, next);
      emit(target, "done");
      return next;
    },
    logout: async (target) => {
      loggedIn.set(target, false);
      states.set(target, { status: "idle", running: false, target, output: "" });
      return { ok: true, output: "Signed out." };
    },
    subscribe: (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    ...overrides,
  };
  return {
    login,
    tools: { allowDownload: () => true, list: () => [] },
    __setLoggedIn: (target, v) => loggedIn.set(target, v),
  };
}

function setSt(st) {
  globalThis.__piServiceTunnels = st;
}

const ctx = {
  configDir: "/tmp/st-test-data",
  core: { fileAccess: { allowRoot: () => {} } },
};

function call(method, path, { query, body, init = {} } = {}) {
  const qs = query ? `?${new URLSearchParams(query).toString()}` : "";
  const req = new Request(`http://x/api/extensions/service-tunnels/${path}${qs}`, {
    method,
    ...(body !== undefined ? { headers: { "content-type": "application/json" }, body: JSON.stringify(body) } : {}),
    ...init,
  });
  return handleApi(req, { ...ctx, method, path: [path], searchParams: new URLSearchParams(qs) });
}

async function readUntil(reader, predicate, timeoutMs = 3_000) {
  const decoder = new TextDecoder();
  const deadline = Date.now() + timeoutMs;
  let buffered = "";
  for (;;) {
    const remaining = deadline - Date.now();
    if (remaining <= 0) throw new Error(`timeout waiting for SSE frame (got: ${buffered})`);
    let timer;
    const result = await Promise.race([
      reader.read(),
      new Promise((resolve) => { timer = setTimeout(() => resolve({ timeout: true }), remaining); }),
    ]).finally(() => clearTimeout(timer));
    if (result.timeout) throw new Error(`timeout waiting for SSE frame (got: ${buffered})`);
    if (result.done) throw new Error(`SSE stream closed early (got: ${buffered})`);
    buffered += decoder.decode(result.value, { stream: true });
    const frames = buffered.split("\n\n").filter(Boolean);
    for (const frame of frames) {
      if (frame.startsWith("data: ")) {
        const ev = JSON.parse(frame.slice(6));
        if (predicate(ev)) return ev;
      }
    }
  }
}

test("login-status: target status + current login state (generic target)", async () => {
  const st = mockLibrary();
  setSt(st);
  const res = await call("GET", "login-status", { query: { target: "acme" } });
  assert.equal(res.status, 200);
  const d = await res.json();
  assert.equal(d.installed, true);
  assert.equal(d.loggedIn, false);
  assert.equal(d.allowDownload, true);
  assert.equal(d.target, "acme");
  assert.equal(d.login.status, "idle");

  st.__setLoggedIn("acme", true);
  const res2 = await call("GET", "login-status", { query: { target: "acme" } });
  const d2 = await res2.json();
  assert.equal(d2.loggedIn, true);
  assert.match(d2.detail, /alice/);
});

test("login-status: unknown/missing target → 400", async () => {
  setSt(mockLibrary());
  const missing = await call("GET", "login-status");
  assert.equal(missing.status, 400);
  const unknown = await call("GET", "login-status", { query: { target: "nope" } });
  assert.equal(unknown.status, 400);
  assert.match((await unknown.json()).error, /unknown login target/);
});

test("login events SSE: start (variant) → state events → cancel → logout", async () => {
  const st = mockLibrary();
  setSt(st);
  const ac = new AbortController();
  const eventsRes = await call("GET", "login-events", { query: { target: "acme" }, init: { signal: ac.signal } });
  assert.equal(eventsRes.status, 200);
  assert.match(eventsRes.headers.get("content-type"), /text\/event-stream/);
  const reader = eventsRes.body.getReader();

  const initial = await readUntil(reader, (ev) => ev.type === "state");
  assert.equal(initial.target, "acme");
  assert.equal(initial.state.status, "idle");

  const startRes = await call("POST", "login-start", { body: { target: "acme", variant: "sso" } });
  assert.equal(startRes.status, 200);
  const started = await startRes.json();
  assert.equal(started.running, true);
  assert.equal(started.variant, "sso");
  assert.equal(started.target, "acme");

  const waiting = await readUntil(reader, (ev) => ev.type === "state" && ev.state.running);
  assert.equal(waiting.state.deviceCode, "WXYZ-7890");
  assert.equal(waiting.state.verificationUrl, "https://login.example.test/device");

  const cancelRes = await call("POST", "login-cancel", { body: { target: "acme" } });
  const cancelled = await cancelRes.json();
  assert.equal(cancelled.status, "cancelled");
  assert.equal(cancelled.running, false);
  const cancelledEv = await readUntil(reader, (ev) => ev.type === "done");
  assert.equal(cancelledEv.state.status, "cancelled");

  await reader.cancel();
  ac.abort();

  const logoutRes = await call("POST", "login-logout", { body: { target: "acme" } });
  assert.equal(logoutRes.status, 200);
  const out = await logoutRes.json();
  assert.equal(out.ok, true);
  assert.equal(out.status.loggedIn, false);
});

test("login-events: only forwards events for the requested target", async () => {
  const st = mockLibrary();
  setSt(st);
  const ac = new AbortController();
  const eventsRes = await call("GET", "login-events", { query: { target: "devtunnel" }, init: { signal: ac.signal } });
  const reader = eventsRes.body.getReader();
  await readUntil(reader, (ev) => ev.type === "state" && ev.target === "devtunnel");
  // Start a different target first: its event must NOT appear on the devtunnel stream.
  await call("POST", "login-start", { body: { target: "acme" } });
  // Starting devtunnel afterwards: the first event on this stream is devtunnel's own.
  await call("POST", "login-start", { body: { target: "devtunnel" } });
  const ev = await readUntil(reader, (e) => e.type === "state" && e.state.running);
  assert.equal(ev.target, "devtunnel");
  assert.equal(ev.state.command, "devtunnel auth login");
  await reader.cancel();
  ac.abort();
});

test("login endpoints: old library without login surface returns 501", async () => {
  setSt({ tools: { allowDownload: () => true, list: () => [] } });
  const res = await call("GET", "login-status", { query: { target: "devtunnel" } });
  assert.equal(res.status, 501);
  const d = await res.json();
  assert.match(d.error, /no CLI login support/);
});
