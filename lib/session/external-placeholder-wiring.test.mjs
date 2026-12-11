/**
 * External-session placeholder wiring: the anchor must follow the handle onto the
 * backend's real composite id (session_backend_ready), or the persisted row and the
 * live transient row both list one session ("a session showed twice", 2026-12-10).
 * Hermetic: HOME-adjacent dirs (agent dir, web data dir) point at temp directories.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createJiti } from "jiti";

const webDataDir = mkdtempSync(join(tmpdir(), "ph-wire-data-"));
const agentDir = mkdtempSync(join(tmpdir(), "ph-wire-agent-"));
const trashDir = mkdtempSync(join(tmpdir(), "ph-wire-trash-"));
process.env.PI_WEB_DATA_DIR = webDataDir;
process.env.PI_CODING_AGENT_DIR = agentDir;
process.env.PI_WEB_TRASH_DIR = trashDir;
process.env.PI_AGENT_STARTER_DIR = mkdtempSync(join(tmpdir(), "ph-wire-starter-"));
process.env.PI_AGENT_STARTER_RUNNER = "plain";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const sessionIndex = await jiti.import("./index.ts");
const { registerProvider, removeProvider } = await jiti.import("./providers.ts");
const { ensurePlaceholder, getPlaceholder, hasPlaceholder, placeholderByUuid } = await jiti.import("./placeholder.ts");

const { createSessionHandle, getHandleSessionInfos, removeHandle } = sessionIndex;
const PROVIDER = "ph-wire-fake";
const AGENT = "ph-wire-agent";

/** Minimal SessionHandle with a controllable id + event channel (the wiring only stores and subscribes). */
function fakeHandle(id, cwd) {
  const listeners = new Set();
  const h = {
    id,
    cwd,
    source: `test/${AGENT}`,
    capabilities: {},
    alive: () => true,
    isAlive: () => true,
    isRunning: () => false,
    getModel: () => undefined,
    getMessages: async () => h.messages ?? [],
    messages: [],
    subscribe(fn) {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    emit(event) {
      for (const fn of [...listeners]) fn(event);
    },
    dispose: async () => {},
  };
  return h;
}

let handleForProvider;
registerProvider({
  type: PROVIDER,
  label: "placeholder wiring fake",
  agentKey: AGENT,
  async createSession(options) {
    const handle = fakeHandle(handleForProvider.id, options.cwd);
    handleForProvider = handle;
    return handle;
  },
});

async function waitFor(predicate, label) {
  const deadline = Date.now() + 2000;
  while (Date.now() < deadline) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`timed out waiting for ${label}`);
}

function headerOf(path) {
  return JSON.parse(readFileSync(path, "utf8").split("\n")[0]);
}

function sessionInfoOf(path) {
  return JSON.parse(readFileSync(path, "utf8").split("\n")[1]);
}

/** Rows this test's handle could produce (filter by its own cwd; other handles may linger). */
const rowsFor = (cwd) => getHandleSessionInfos().filter((row) => row.cwd === cwd);

test("fresh session: the anchor follows the backend rebind onto the real composite id", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ph-wire-cwd-"));
  const provisional = `${AGENT}:new-6f1c0e0e-1111-4aaa-8bbb-000000000001`;
  handleForProvider = { id: provisional };
  const handle = await createSessionHandle({ providerType: PROVIDER, cwd });
  try {
    assert.equal(handle.id, provisional);
    assert.equal(hasPlaceholder(provisional), false, "no anchor before the backend reports its id");

    const real = `${AGENT}:01a2512b-f77e-737f-9c90-3ed463ad2cdd`;
    handle.id = real;
    handle.emit({ type: "session_backend_ready", oldId: provisional, id: real });

    await waitFor(() => getPlaceholder(real), "placeholder under the real id");
    const rec = getPlaceholder(real);
    assert.equal(headerOf(rec.path).extId, real);
    // The pre-rebind URL keeps resolving (alias), but no second anchor is written.
    assert.equal(getPlaceholder(provisional)?.uuid, rec.uuid);
    assert.equal(rowsFor(cwd).length, 0, "the persisted anchor owns the sidebar row (no transient duplicate)");
  } finally {
    removeHandle(provisional);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("fresh session: the first user message names the anchor after the turn settles", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ph-wire-cwd-"));
  const provisional = `${AGENT}:new-6f1c0e0e-1111-4aaa-8bbb-000000000002`;
  const real = `${AGENT}:01a2512b-f77e-737f-9c90-3ed463ad2dce`;
  handleForProvider = { id: provisional };
  const handle = await createSessionHandle({ providerType: PROVIDER, cwd });
  try {
    handle.id = real;
    handle.emit({ type: "session_backend_ready", oldId: provisional, id: real });
    await waitFor(() => getPlaceholder(real), "placeholder under the real id");

    handle.messages = [{ role: "user", content: "运行" }];
    handle.emit({ type: "agent_settled" });
    await waitFor(() => getPlaceholder(real)?.name === "运行", "first message becomes the title");
    assert.equal(sessionInfoOf(getPlaceholder(real).path).name, "运行");

    // A rename written to the file afterwards must survive later settles.
    const rec = getPlaceholder(real);
    const lines = readFileSync(rec.path, "utf8").split("\n").filter(Boolean);
    const info = JSON.parse(lines[1]);
    info.name = "自定义名";
    writeFileSync(rec.path, lines[0] + "\n" + JSON.stringify(info) + "\n");
    handle.emit({ type: "agent_settled" });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(sessionInfoOf(rec.path).name, "自定义名", "auto-naming never overwrites a rename");
  } finally {
    removeHandle(provisional);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("stale anchor: a provisional-keyed record is migrated when the live handle carries the real id", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ph-wire-cwd-"));
  const provisional = `${AGENT}:new-6f1c0e0e-1111-4aaa-8bbb-000000000003`;
  const real = `${AGENT}:01a2512b-f77e-737f-9c90-3ed463ad2dcf`;
  handleForProvider = { id: provisional };
  const handle = await createSessionHandle({ providerType: PROVIDER, cwd });
  try {
    // State written by the old wiring: the anchor landed under the pre-rebind key.
    const old = ensurePlaceholder({ extId: provisional, agent: AGENT, cwd });
    assert.ok(old);
    assert.equal(hasPlaceholder(real), false, "the anchor sits under the stale key");

    handle.id = real; // what the backend does at session_backend_ready, without an event here
    assert.equal(rowsFor(cwd).length, 0, "the list pass migrates the record and drops the transient row");
    assert.equal(getPlaceholder(real)?.uuid, old.uuid);
    assert.equal(headerOf(old.path).extId, real);
    assert.equal(getPlaceholder(provisional)?.uuid, old.uuid, "old ?session= links stay resolvable");
  } finally {
    removeHandle(provisional);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("both anchors: the rebind keeps the real-keyed record and trashes the stale file", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ph-wire-cwd-"));
  const provisional = `${AGENT}:new-6f1c0e0e-1111-4aaa-8bbb-000000000004`;
  const real = `${AGENT}:01a2512b-f77e-737f-9c90-3ed463ad2dd0`;
  handleForProvider = { id: provisional };
  const handle = await createSessionHandle({ providerType: PROVIDER, cwd });
  try {
    // The duplicate-row state: an older build wrote the provisional anchor while a
    // resume wrote the real one (with the session's title).
    const stale = ensurePlaceholder({ extId: provisional, agent: AGENT, cwd });
    const keep = ensurePlaceholder({ extId: real, agent: AGENT, cwd, name: "真实标题" });
    assert.notEqual(stale.path, keep.path);

    handle.id = real;
    handle.emit({ type: "session_backend_ready", oldId: provisional, id: real });

    await waitFor(
      () => getPlaceholder(provisional)?.uuid === keep.uuid,
      "the stale key aliases the surviving anchor",
    );
    assert.equal(getPlaceholder(real)?.uuid, keep.uuid);
    assert.equal(placeholderByUuid(stale.uuid), undefined, "the stale record is gone from the registry");
    assert.equal(existsSync(stale.path), false, "the stale anchor file went to the trash");
    assert.equal(sessionInfoOf(keep.path).name, "真实标题", "the title on the surviving anchor is untouched");
    assert.equal(rowsFor(cwd).length, 0, "one session, one row");
  } finally {
    removeHandle(provisional);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("both anchors: the list pass merge adopts a title only the stale record had", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ph-wire-cwd-"));
  const provisional = `${AGENT}:new-6f1c0e0e-1111-4aaa-8bbb-000000000005`;
  const real = `${AGENT}:01a2512b-f77e-737f-9c90-3ed463ad2dd1`;
  handleForProvider = { id: provisional };
  const handle = await createSessionHandle({ providerType: PROVIDER, cwd });
  try {
    const stale = ensurePlaceholder({ extId: provisional, agent: AGENT, cwd, name: "运行" });
    const keep = ensurePlaceholder({ extId: real, agent: AGENT, cwd }); // generated title

    handle.id = real; // no event: the heal pass has to reconcile on its own
    assert.equal(rowsFor(cwd).length, 0, "one session, one row");
    assert.equal(getPlaceholder(provisional)?.uuid, keep.uuid, "the stale key aliases the surviving anchor");
    assert.equal(existsSync(stale.path), false, "the stale anchor file went to the trash");
    assert.equal(sessionInfoOf(keep.path).name, "运行", "the surviving anchor inherits the stale title");
  } finally {
    removeHandle(provisional);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test("anchor already under the real id: the pre-rebind key still resolves", async () => {
  const cwd = mkdtempSync(join(tmpdir(), "ph-wire-cwd-"));
  const provisional = `${AGENT}:new-6f1c0e0e-1111-4aaa-8bbb-000000000006`;
  const real = `${AGENT}:01a2512b-f77e-737f-9c90-3ed463ad2dd2`;
  handleForProvider = { id: provisional };
  const handle = await createSessionHandle({ providerType: PROVIDER, cwd });
  try {
    const rec = ensurePlaceholder({ extId: real, agent: AGENT, cwd }); // written by the resume path

    handle.id = real;
    handle.emit({ type: "session_backend_ready", oldId: provisional, id: real });

    await waitFor(
      () => getPlaceholder(provisional)?.uuid === rec.uuid,
      "the never-anchored provisional key became an alias",
    );
    assert.equal(rowsFor(cwd).length, 0, "one session, one row");
  } finally {
    removeHandle(provisional);
    rmSync(cwd, { recursive: true, force: true });
  }
});

test.after(() => {
  removeProvider(PROVIDER);
  rmSync(webDataDir, { recursive: true, force: true });
  rmSync(agentDir, { recursive: true, force: true });
  rmSync(trashDir, { recursive: true, force: true });
});
