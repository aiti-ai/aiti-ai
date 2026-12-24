/**
 * ext-float-dock-core tests — the sidebar dock block stack's pure state layer
 * (order/collapse/legacy key migration).
 *
 * Run: node --experimental-strip-types --test pi-web-ext/_shared/ext-float-dock-core.test.mjs
 *
 * Coverage (logic that produced tie-break bugs during implementation of the sidebar
 * unified dock plan §3.1/§3.6/§3.8):
 * effectiveBlockOrder (user order ∩ present keys + stable priority tail) / moveBlockKey
 * (neighbor swap and boundary no-ops) / moveBlockTo (drag landing before/after
 * insertion) / collapse and order persistence events / the four legacy collapse key
 * migrations (incl. file-explorer semantic inversion, legacy keys kept, no overwrite of
 * existing new keys).
 *
 * Stubs: window (records dispatchEvent/addEventListener) + localStorage (in-memory Map) —
 * core's top level has zero side effects and only touches globals inside function
 * bodies, so stubs just need to be in place before import.
 */
import assert from "node:assert/strict";
import test from "node:test";

const store = new Map();
const dispatched = [];
globalThis.localStorage = {
  getItem: (k) => (store.has(k) ? store.get(k) : null),
  setItem: (k, v) => store.set(k, String(v)),
  removeItem: (k) => store.delete(k),
};
const sessionStore = new Map();
globalThis.sessionStorage = {
  getItem: (k) => (sessionStore.has(k) ? sessionStore.get(k) : null),
  setItem: (k, v) => sessionStore.set(k, String(v)),
  removeItem: (k) => sessionStore.delete(k),
};
const collapseListeners = new Map();
let collapseFetchCalls = [];
let collapseFetchResponder = () => ({ ok: true, json: async () => ({ state: {} }) });
globalThis.window = {
  dispatchEvent: (e) => {
    dispatched.push(e);
    for (const fn of collapseListeners.get(e.type) ?? []) {
      try { fn(e); } catch { /* listener errors stay local */ }
    }
    return true;
  },
  addEventListener: (type, fn) => {
    if (!collapseListeners.has(type)) collapseListeners.set(type, []);
    collapseListeners.get(type).push(fn);
  },
  removeEventListener: (type, fn) => {
    const arr = collapseListeners.get(type) ?? [];
    const index = arr.indexOf(fn);
    if (index >= 0) arr.splice(index, 1);
  },
};
globalThis.fetch = (...args) => {
  collapseFetchCalls.push(args);
  return Promise.resolve(collapseFetchResponder(...args));
};

const {
  DOCK_PANE_MIN_HEIGHT_PX,
  SIDEBAR_ACTIVE_EVENT,
  SIDEBAR_ACTIVE_KEY,
  SIDEBAR_COLLAPSE_EVENT,
  SIDEBAR_COLLAPSE_PREFIX,
  SIDEBAR_ORDER_EVENT,
  SIDEBAR_WEIGHTS_EVENT,
  SIDEBAR_WEIGHTS_KEY,
  SNAP_COLLAPSE_BELOW_PX,
  SNAP_REVEAL_AT_PX,
  applyServerCollapseStates,
  collapseTargetsOnExpand,
  dockWord,
  effectiveBlockOrder,
  equalizeDockWeights,
  flushCollapsePush,
  initDockCollapseSync,
  isSidebarDockState,
  migrateLegacyCollapseKeys,
  moveBlockKey,
  moveBlockTo,
  normalizeDockWeight,
  pullDockCollapseState,
  readBlockCollapsed,
  readDockActive,
  readDockOrder,
  readDockWeights,
  resetDockCollapseSyncForTests,
  resolveSashDrag,
  seedBlockCollapsedDefault,
  sidebarZoneOf,
  writeBlockCollapsed,
  writeDockActive,
  writeDockOrder,
  writeDockWeights,
} = await import("./ext-float-dock-core.ts");

test("effectiveBlockOrder: stable priority sort with an empty user order (projects0 → tasks1 → files2 → docks3+)", () => {
  const entries = [
    { key: "asr", priority: 3 },
    { key: "fleet", priority: 1 },
    { key: "folder:b", priority: 2 },
    { key: "projects", priority: 0 },
    { key: "prompts", priority: 3 },
    { key: "folder:a", priority: 2 },
  ];
  assert.deepEqual(
    effectiveBlockOrder(entries, []).map((e) => e.key),
    ["projects", "fleet", "folder:b", "folder:a", "asr", "prompts"],
  );
});

test("effectiveBlockOrder: user order first (∩ present keys), the rest appended by priority", () => {
  const entries = [
    { key: "projects", priority: 0 },
    { key: "fleet", priority: 1 },
    { key: "folder:a", priority: 2 },
    { key: "prompts", priority: 3 },
  ];
  assert.deepEqual(
    effectiveBlockOrder(entries, ["prompts", "projects", "missing-key"]).map((e) => e.key),
    ["prompts", "projects", "fleet", "folder:a"],
  );
});

test("isSidebarDockState: canonical sidebar:* and legacy sidebar-explorer both hit; right-panel/float don't", () => {
  assert.equal(isSidebarDockState("docked:sidebar:aiti-prompts:panel"), true);
  assert.equal(isSidebarDockState("docked:sidebar-explorer"), true);
  assert.equal(isSidebarDockState("docked:right-panel"), false);
  assert.equal(isSidebarDockState("floating"), false);
  assert.equal(isSidebarDockState("closed"), false);
});

test("sidebarZoneOf: blockKey is the itemKey", () => {
  assert.equal(sidebarZoneOf("aiti-prompts:panel"), "sidebar:aiti-prompts:panel");
});

test("writeBlockCollapsed/readBlockCollapsed round-trip + event broadcast", () => {
  dispatched.length = 0;
  assert.equal(readBlockCollapsed("x"), false);
  writeBlockCollapsed("x", true);
  assert.equal(readBlockCollapsed("x"), true);
  assert.equal(dispatched.filter((e) => e.type === SIDEBAR_COLLAPSE_EVENT).length, 1);
});

test("seedBlockCollapsedDefault: seeds only without a record, never overwrites after user action", () => {
  // no record → write the default collapsed state
  seedBlockCollapsedDefault("seed-proj", false);
  assert.equal(readBlockCollapsed("seed-proj"), false);
  seedBlockCollapsedDefault("seed-folder", true);
  assert.equal(readBlockCollapsed("seed-folder"), true);
  // existing record (user manual) → no overwrite
  writeBlockCollapsed("seed-folder", false);
  seedBlockCollapsedDefault("seed-folder", true);
  assert.equal(readBlockCollapsed("seed-folder"), false);
});

test("writeDockOrder/readDockOrder round-trip + event broadcast", () => {
  dispatched.length = 0;
  writeDockOrder(["b", "a"]);
  assert.deepEqual(readDockOrder(), ["b", "a"]);
  assert.equal(dispatched.filter((e) => e.type === SIDEBAR_ORDER_EVENT).length, 1);
});

test("moveBlockKey: neighbor swap + boundary no-ops + unknown-key no-op", () => {
  const keys = ["a", "b", "c"];
  store.delete("pi:sidebar-dock:order");
  moveBlockKey("b", -1, keys);
  assert.deepEqual(readDockOrder(), ["b", "a", "c"]);
  moveBlockKey("b", -1, keys); // already first → no-op
  assert.deepEqual(readDockOrder(), ["b", "a", "c"]);
  moveBlockKey("c", 1, keys); // already last → no-op
  assert.deepEqual(readDockOrder(), ["b", "a", "c"]);
  moveBlockKey("missing", 1, keys);
  assert.deepEqual(readDockOrder(), ["b", "a", "c"]);
});

test("moveBlockTo: respects the existing user order (real effective-order input)", () => {
  store.set("pi:sidebar-dock:order", JSON.stringify(["b", "a", "c"]));
  moveBlockTo("a", "b", ["b", "a", "c"], true); // move a before b
  assert.deepEqual(readDockOrder(), ["a", "b", "c"]);
});

test("moveBlockTo: key===target no-op", () => {
  store.set("pi:sidebar-dock:order", JSON.stringify(["a", "b"]));
  moveBlockTo("a", "a", ["a", "b"], true);
  assert.deepEqual(readDockOrder(), ["a", "b"]);
});

test("migrateLegacyCollapseKeys: migrates the four legacy keys (incl. file-explorer inversion) and keeps the legacy keys", () => {
  store.set("pi-web:sidebar-projects-collapsed", "1");            // sm encoding: collapsed
  store.set("pi-sidebar-tasks-collapsed", "false");               // host encoding: expanded
  store.set("pi-web:sidebar-explorer-dock-collapsed", "true");    // collapsed
  store.set("pi-web:file-explorer:open", "false");                // expanded → inverted to collapsed
  migrateLegacyCollapseKeys();
  assert.equal(readBlockCollapsed("projects"), true);
  assert.equal(readBlockCollapsed("tasks"), false);
  assert.equal(readBlockCollapsed("docks"), true);
  assert.equal(readBlockCollapsed("files"), true);
  // legacy keys kept (a rolled-back old host can still read them)
  assert.equal(store.get("pi-web:sidebar-projects-collapsed"), "1");
  assert.equal(store.get("pi-web:file-explorer:open"), "false");
});

test("migrateLegacyCollapseKeys: no overwrite when the new key already exists", () => {
  writeBlockCollapsed("projects", false);
  migrateLegacyCollapseKeys(); // once guard in place — just assert no overwrite
  assert.equal(readBlockCollapsed("projects"), false);
});

/* ── v4 alignment grouping: splitBlockAlign (top/bottom aligned) ── */

const { splitBlockAlign } = await import("./ext-float-dock-core.ts");

test("splitBlockAlign: without a declared align everything joins the default group (top)", () => {
  const entries = [{ key: "a" }, { key: "b" }];
  const { top, bottom } = splitBlockAlign(entries);
  assert.deepEqual(top.map((e) => e.key), ["a", "b"]);
  assert.deepEqual(bottom, []);
});

test("splitBlockAlign: mixed grouping keeps the effective order's within-group relative order (projects/scheduled tasks pinned top, folders/docks pinned bottom)", () => {
  // simulate DockStack construction output: blocks default top, dockable items default bottom
  const entries = [
    { key: "projects", align: "top" },
    { key: "aiti-ai-schedule:panel", align: "top" },
    { key: "folder:/a", align: "bottom" },
    { key: "aiti-prompts:panel", align: "bottom" },
    { key: "aiti-ai-input:asr", align: "bottom" },
  ];
  const { top, bottom } = splitBlockAlign(entries, "top");
  assert.deepEqual(top.map((e) => e.key), ["projects", "aiti-ai-schedule:panel"]);
  assert.deepEqual(bottom.map((e) => e.key), ["folder:/a", "aiti-prompts:panel", "aiti-ai-input:asr"]);
});

test("splitBlockAlign: defaultAlign=bottom (dockable default bottom-align semantics)", () => {
  const entries = [{ key: "x" }, { key: "y", align: "top" }];
  const { top, bottom } = splitBlockAlign(entries, "bottom");
  assert.deepEqual(top.map((e) => e.key), ["y"]);
  assert.deepEqual(bottom.map((e) => e.key), ["x"]);
});

test("splitBlockAlign: within-group order follows a user reorder (cross-group moves are clamped by the container; only the grouping pure function is verified here)", () => {
  // user moves scheduled tasks before projects (legal within the same group): effective order [sched, projects] → top group same order
  const entries = [
    { key: "aiti-ai-schedule:panel", align: "top" },
    { key: "projects", align: "top" },
    { key: "folder:/a", align: "bottom" },
  ];
  const { top, bottom } = splitBlockAlign(entries, "top");
  assert.deepEqual(top.map((e) => e.key), ["aiti-ai-schedule:panel", "projects"]);
  assert.deepEqual(bottom.map((e) => e.key), ["folder:/a"]);
});

/* ── v3 dock header toolbar store: actions/commands/state/menuItems/pending ── */

const { createDockHeaderStore, DOCK_HEADER_PENDING_TTL } = await import("./ext-float-dock-core.ts");

function freshStore() {
  const s = createDockHeaderStore();
  const notes = new Map(); // key -> count
  let sub = null;
  return {
    s,
    notes,
    watch(key) { notes.set(key, 0); sub = s.subscribe(key, () => notes.set(key, (notes.get(key) || 0) + 1)); },
    unwatch() { sub && sub(); sub = null; },
  };
}

test("headerStore: register partial-field merge + reads", () => {
  const { s } = freshStore();
  const un = s.register("k", { actions: [{ id: "a", title: "A", onClick: () => {} }], state: { open: true } });
  assert.equal(s.actionsOf("k")?.length, 1);
  assert.deepEqual(s.stateOf("k"), { open: true });
  assert.equal(s.commandsOf("k"), null);
  assert.equal(s.menuItemsOf("k"), null);
  // register commands/menuItems again (merge)
  s.register("k", { commands: { go: () => {} }, menuItems: [{ kind: "item", label: "X", run: () => {} }] });
  assert.equal(typeof s.commandsOf("k")?.go, "function");
  assert.equal(s.menuItemsOf("k")?.length, 1);
  assert.equal(s.actionsOf("k")?.length, 1); // not overwritten
  un(); // disposer clears this round's actions/state
  assert.equal(s.actionsOf("k"), null);
  assert.deepEqual(s.stateOf("k"), {});
  assert.equal(s.menuItemsOf("k")?.length, 1); // fields not registered this time are kept
});

test("headerStore: state signature dedupe (same value no notify, change notifies)", () => {
  const { s, notes, watch } = freshStore();
  watch("k");
  s.register("k", { state: { a: 1 } });
  assert.equal(notes.get("k"), 1);
  s.register("k", { state: { a: 1 } }); // same value (new reference) → no notify
  assert.equal(notes.get("k"), 1);
  s.register("k", { state: { a: 2 } });
  assert.equal(notes.get("k"), 2);
});

test("headerStore: actions signature change notifies (onClick change doesn't, visual field change does)", () => {
  const { s, notes, watch } = freshStore();
  watch("k");
  const mk = (active) => [{ id: "a", title: "A", active, onClick: () => {} }];
  s.register("k", { actions: mk(false) });
  assert.equal(notes.get("k"), 1);
  s.register("k", { actions: mk(false) }); // only a new onClick reference → no notify
  assert.equal(notes.get("k"), 1);
  s.register("k", { actions: mk(true) });
  assert.equal(notes.get("k"), 2);
});

test("headerStore: request hits a command (payload passed through)", () => {
  const { s } = freshStore();
  const seen = [];
  s.register("k", { commands: { go: (p) => seen.push(p) } });
  assert.equal(s.request("k", "go", { x: 1 }), true);
  assert.deepEqual(seen, [{ x: 1 }]);
});

test("headerStore: request miss → expand + pending; runs once when the command registers (payload kept)", () => {
  const { s } = freshStore();
  const key = "aiti-demo:panel";
  writeBlockCollapsed(key, true);
  const seen = [];
  assert.equal(s.request(key, "search", { anchor: { top: 10 } }), false);
  assert.equal(readBlockCollapsed(key), false); // auto-expanded
  s.register(key, { commands: { search: (p) => seen.push(p) } });
  assert.deepEqual(seen, [{ anchor: { top: 10 } }]); // back-run
  s.register(key, { commands: { search: (p) => seen.push(p) } }); // pending already cleared, no repeat
  assert.equal(seen.length, 1);
});

test("headerStore: pending TTL expiry does not run", () => {
  const { s } = freshStore();
  const key = "aiti-demo:ttl";
  const realNow = Date.now;
  let now = 1_000_000;
  Date.now = () => now;
  try {
    s.request(key, "x");
    now += DOCK_HEADER_PENDING_TTL + 1;
    const seen = [];
    s.register(key, { commands: { x: () => seen.push(1) } });
    assert.equal(seen.length, 0);
  } finally {
    Date.now = realNow;
  }
});

test("headerStore: multi-key isolation", () => {
  const { s } = freshStore();
  s.register("k1", { state: { v: 1 } });
  s.register("k2", { state: { v: 2 } });
  assert.deepEqual(s.stateOf("k1"), { v: 1 });
  assert.deepEqual(s.stateOf("k2"), { v: 2 });
  s.request("k2", "only2");
  const seen = [];
  s.register("k1", { commands: { only2: () => seen.push("k1") } });
  assert.equal(seen.length, 0); // k1 doesn't consume k2's pending
  s.register("k2", { commands: { only2: () => seen.push("k2") } });
  assert.deepEqual(seen, ["k2"]);
});

test("positionMenuItems/positionMenuModel (v5 icon row): icon/isDefault/active and the float item", async () => {
  const { positionMenuItems, positionMenuModel } = await import("./ext-float-dock-core.ts");
  // two zones (sidebar family + right panel), sidebar default; current state = docked right
  const items = positionMenuItems("x:p", ["sidebar:x:p", "right-panel"], "sidebar:x:p", "docked:right-panel");
  assert.deepEqual(items.map((i) => i.key), ["sidebar-explorer", "right-panel"], "sidebar family collapses into one item");
  assert.deepEqual(items.map((i) => i.icon), ["panel-left", "panel-right"], "zone icon names");
  assert.deepEqual(items.map((i) => i.isDefault), [true, false], "default-position verdict");
  assert.deepEqual(items.map((i) => i.active), [false, true], "active-state verdict (family compat)");
  // the model has the float item first; active while floating
  const model = positionMenuModel("x:p", ["sidebar:x:p", "right-panel"], "right-panel", "floating");
  assert.deepEqual(model.map((i) => i.key), ["float", "sidebar-explorer", "right-panel"], "float → each dock position");
  assert.equal(model[0].icon, "float");
  assert.equal(model[0].active, true, "floating state highlighted");
  assert.equal(model[2].isDefault, true, "right panel is the default");
  // The newWindow item (its zh-CN word-table label; 2026-09-15 ruling): sorts first when onNewWindow is
  // provided (glyph B); absent + unregistered = not shown ("some unsupported for now"
  // decided by capability registration)
  const withWin = positionMenuModel("x:p", ["sidebar:x:p", "right-panel"], "right-panel", "floating", { onNewWindow: () => {} });
  assert.deepEqual(withWin.map((i) => i.key), ["new-window", "float", "sidebar-explorer", "right-panel"], "new window → float → each dock position");
  assert.equal(withWin[0].icon, "new-window");
  assert.equal(withWin[0].active, undefined, "new-window item is not a position state (role=menuitem)");
});

test("resolveDropZone/SIDEBAR_DROP_ZONE (drag-drop-unify §3.1): wildcard sidebar drop resolution", async () => {
  const { resolveDropZone, SIDEBAR_DROP_ZONE } = await import("./ext-float-dock-core.ts");
  assert.equal(SIDEBAR_DROP_ZONE, "sidebar");
  // exact hit: a marker inside the panel's declared zones returns as-is (existing right-panel behavior unchanged)
  assert.equal(resolveDropZone("right-panel", ["sidebar:x:p", "right-panel"]), "right-panel");
  // wildcard: the public marker "sidebar" → the panel's first declared sidebar:* zone
  assert.equal(resolveDropZone("sidebar", ["right-panel", "sidebar:x:p"]), "sidebar:x:p");
  // legacy sidebar-explorer accepted too
  assert.equal(resolveDropZone("sidebar", ["sidebar-explorer"]), "sidebar-explorer");
  // panel declares no sidebar family → no landing
  assert.equal(resolveDropZone("sidebar", ["right-panel"]), null);
  // marker outside the declared set and not the wildcard → no landing
  assert.equal(resolveDropZone("right-panel", ["sidebar:x:p"]), null);
  assert.equal(resolveDropZone("", ["right-panel"]), null);
});

/* ── Server-side collapse sync (init / pull applies / push batches, no echo) ── */

const COLLAPSE_SYNC_LEADER = Symbol.for("pi-web:sidebar-collapse-sync-leader");

function resetCollapseSyncFixtures() {
  store.clear();
  sessionStore.clear();
  collapseListeners.clear();
  collapseFetchCalls = [];
  resetDockCollapseSyncForTests();
  delete globalThis.window[COLLAPSE_SYNC_LEADER];
}

test("collapse sync: the tab's first init leads — pulls once and applies server states (server wins at load)", async () => {
  resetCollapseSyncFixtures();
  collapseFetchResponder = () => ({
    ok: true,
    json: async () => ({ state: { collapsedBlocks: { "folder:a": true, "folder:b": false } } }),
  });
  store.set(SIDEBAR_COLLAPSE_PREFIX + "folder:b", "1"); // differs → flips to 0
  store.set(SIDEBAR_COLLAPSE_PREFIX + "folder:c", "0"); // not on the server → untouched
  store.set(SIDEBAR_COLLAPSE_PREFIX + "projects", "1"); // volatile key: a stale record from the last page life

  initDockCollapseSync((p) => `/base${p}`);
  await new Promise((resolve) => setTimeout(resolve, 0)); // let the fire-and-forget pull land

  assert.equal(collapseFetchCalls.length, 1, "exactly one pull");
  assert.equal(collapseFetchCalls[0][0], "/base/api/sessions/ui-state");
  assert.equal(readBlockCollapsed("folder:a"), true);
  assert.equal(readBlockCollapsed("folder:b"), false);
  assert.equal(readBlockCollapsed("folder:c"), false);
  assert.equal(readBlockCollapsed("projects"), false, "volatile key: the page always opens expanded");
  const serverEvents = dispatched.filter((e) => e.type === SIDEBAR_COLLAPSE_EVENT && e.detail?.fromServer === true);
  assert.deepEqual(serverEvents.map((e) => e.detail.key).sort(), ["folder:a", "folder:b", "projects"], "changed keys + the volatile page-load reset broadcast");

  // A second copy (same or another bundle) claims nothing and fetches nothing:
  // the window-level leader marker is still set.
  const callsBefore = collapseFetchCalls.length;
  initDockCollapseSync((p) => p);
  assert.equal(collapseFetchCalls.length, callsBefore);
  assert.equal(readBlockCollapsed("folder:a"), true);

  // A reload is a new page life: the marker dies with the old page, the next
  // init re-elects a leader and pulls again.
  delete globalThis.window[COLLAPSE_SYNC_LEADER];
  resetDockCollapseSyncForTests();
  initDockCollapseSync((p) => p);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(collapseFetchCalls.length, callsBefore + 1, "reload → re-elected leader pulls again");
});

test("collapse sync: user toggles push batched + debounced; fromServer events never echo", async () => {
  resetCollapseSyncFixtures();
  collapseFetchResponder = () => ({ ok: true, json: async () => ({ state: {} }) });
  initDockCollapseSync((p) => p);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(collapseFetchCalls.length, 1, "pull only so far");

  writeBlockCollapsed("folder:c", true); // leader's own bundle: via the window event
  writeBlockCollapsed("folder:c", false); // same debounce window → collapses to the last value
  writeBlockCollapsed("projects", true); // volatile key: in-page accordion still works...
  assert.equal(readBlockCollapsed("projects"), true);
  writeBlockCollapsed("folder:a", true);
  applyServerCollapseStates({ "folder:b": true }); // a pull's echo path must not re-POST
  await new Promise((resolve) => setTimeout(resolve, 450)); // past the debounce window

  assert.equal(collapseFetchCalls.length, 2, "one pull + one batched push");
  assert.deepEqual(JSON.parse(collapseFetchCalls[1][1].body), {
    action: "set-collapsed-blocks",
    entries: [{ key: "folder:c", collapsed: false }, { key: "folder:a", collapsed: true }], // volatile "projects" never rides the push
  });

  // flushCollapsePush sends what queued since and clears the timer's batch.
  writeBlockCollapsed("folder:a", false);
  await flushCollapsePush();
  assert.equal(collapseFetchCalls.length, 3);
  assert.deepEqual(JSON.parse(collapseFetchCalls[2][1].body), {
    action: "set-collapsed-blocks",
    entries: [{ key: "folder:a", collapsed: false }],
  });
});

test("collapse sync: a failed pull leaves the local state to the seeds; a failed push requeues and stays unsynced", async () => {
  resetCollapseSyncFixtures();
  collapseFetchResponder = () => ({ ok: false, json: async () => ({}) });
  store.set(SIDEBAR_COLLAPSE_PREFIX + "folder:a", "1");
  initDockCollapseSync((p) => p);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(readBlockCollapsed("folder:a"), true, "pull refused → seeds/records stand");

  writeBlockCollapsed("folder:a", false);
  collapseFetchResponder = () => { throw new Error("offline"); };
  await flushCollapsePush(); // fails: entries go back to the queue, keys stay unsynced
  assert.equal(readBlockCollapsed("folder:a"), false);
  assert.equal(collapseFetchCalls.length, 2); // pull + failed push

  // While unsynced, a pull must not revert the local toggle to the server's older value.
  applyServerCollapseStates({ "folder:a": true });
  assert.equal(readBlockCollapsed("folder:a"), false, "unsynced local toggle wins over the server's older value");

  // After a successful push the mark clears and the pull applies again.
  collapseFetchResponder = () => ({ ok: true, json: async () => ({ state: {} }) });
  await flushCollapsePush(); // the requeued entry goes out; the unsynced mark clears
  applyServerCollapseStates({ "folder:a": true });
  assert.equal(readBlockCollapsed("folder:a"), true, "synced again → the server value applies");
});

test("collapse sync: flush on page hide keeps the toggle alive across an immediate reload", async () => {
  resetCollapseSyncFixtures();
  collapseFetchResponder = () => ({ ok: true, json: async () => ({ state: {} }) });
  initDockCollapseSync((p) => p);
  await new Promise((resolve) => setTimeout(resolve, 0));
  writeBlockCollapsed("folder:a", true);
  window.dispatchEvent({ type: "pagehide" }); // the page goes away within the debounce window
  assert.equal(collapseFetchCalls.length, 2, "pull + the pagehide flush");
  assert.deepEqual(JSON.parse(collapseFetchCalls[1][1].body), {
    action: "set-collapsed-blocks",
    entries: [{ key: "folder:a", collapsed: true }],
  });
  assert.equal(collapseFetchCalls[1][1].keepalive, true, "the flush survives the unload");
});

test("collapse sync: volatile keys (projects) start expanded every page life and never sync", async () => {
  resetCollapseSyncFixtures();
  collapseFetchResponder = () => ({
    ok: true,
    json: async () => ({ state: { collapsedBlocks: { projects: true } } }),
  });
  store.set(SIDEBAR_COLLAPSE_PREFIX + "projects", "1"); // last page collapsed it (manual toggle or the accordion)

  initDockCollapseSync((p) => p);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(readBlockCollapsed("projects"), false, "page load → expanded; the stale record is wiped");
  assert.equal(readBlockCollapsed("projects"), false, "and the server's collapsed:true never applies (pull skips volatile keys)");

  // In-page collapses still work for the life of the page (manual toggle or the
  // DockStack single-expand accordion)...
  writeBlockCollapsed("projects", true);
  assert.equal(readBlockCollapsed("projects"), true);
  // ...but never ride the server push.
  writeBlockCollapsed("folder:a", true);
  await new Promise((resolve) => setTimeout(resolve, 450)); // past the debounce window
  const pushes = collapseFetchCalls.filter(([, init]) => init?.method === "POST");
  assert.equal(pushes.length, 1, "volatile keys are excluded from the batched push");
  assert.deepEqual(JSON.parse(pushes[0][1].body), {
    action: "set-collapsed-blocks",
    entries: [{ key: "folder:a", collapsed: true }],
  });

  // A new page life (the leader marker dies with the page) expands it again:
  // the collapsed state was never recorded anywhere.
  delete globalThis.window[COLLAPSE_SYNC_LEADER];
  resetDockCollapseSyncForTests();
  initDockCollapseSync((p) => p);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(readBlockCollapsed("projects"), false, "next page life → expanded again");
});

/* ── pane weights / active keys / group accordion / sash snap ── */

test("dock weights: read/write roundtrip, invalid/out-of-range values normalize to 0.5, event fires", () => {
  try { localStorage.removeItem(SIDEBAR_WEIGHTS_KEY); } catch { /* ignore */ }
  assert.deepEqual(readDockWeights(), {});
  assert.equal(normalizeDockWeight(undefined), 0.5);
  assert.equal(normalizeDockWeight("0.75"), 0.75);
  assert.equal(normalizeDockWeight(1), 1);
  assert.equal(normalizeDockWeight(1.5), 0.5);
  assert.equal(normalizeDockWeight(303.25), 0.5);
  assert.equal(normalizeDockWeight(0), 0.5);
  assert.equal(normalizeDockWeight(-3), 0.5);
  assert.equal(normalizeDockWeight("nope"), 0.5);
  dispatched.length = 0;
  writeDockWeights({ projects: 0.75, "folder:a": "0.25", bad: -1, zero: 0, huge: 200 });
  assert.deepEqual(readDockWeights(), { projects: 0.75, "folder:a": 0.25, bad: 0.5, zero: 0.5, huge: 0.5 });
  assert.ok(dispatched.some((e) => e.type === SIDEBAR_WEIGHTS_EVENT), "weights event broadcast");
  store.set(SIDEBAR_WEIGHTS_KEY, "not-json");
  assert.deepEqual(readDockWeights(), {});
  store.set(SIDEBAR_WEIGHTS_KEY, JSON.stringify({ __proto__: 5, ok: 0.4 }));
  assert.deepEqual(readDockWeights(), { ok: 0.4 });
});

test("dock active map: per-group last active block persists and validates", () => {
  try { localStorage.removeItem(SIDEBAR_ACTIVE_KEY); } catch { /* ignore */ }
  assert.deepEqual(readDockActive(), {});
  dispatched.length = 0;
  writeDockActive({ top: "tasks", bottom: "folder:a", extra: "x" });
  assert.deepEqual(readDockActive(), { top: "tasks", bottom: "folder:a" });
  assert.ok(dispatched.some((e) => e.type === SIDEBAR_ACTIVE_EVENT), "active event broadcast");
  store.set(SIDEBAR_ACTIVE_KEY, JSON.stringify({ top: 42, bottom: "folder:b" }));
  assert.deepEqual(readDockActive(), { bottom: "folder:b" });
  store.set(SIDEBAR_ACTIVE_KEY, "broken");
  assert.deepEqual(readDockActive(), {});
});

test("collapseTargetsOnExpand: group-scoped accordion (top Tasks/Projects; bottom folders/other docks)", () => {
  const entries = [
    { key: "projects", align: "top" },
    { key: "tasks", align: "top" },
    { key: "folder:a", align: "bottom" },
    { key: "folder:b", align: "bottom" },
    { key: "sysmon", align: "bottom" },
  ];
  const expanded = new Set(["projects", "folder:b"]);
  const isCollapsed = (k) => !expanded.has(k);
  assert.deepEqual(collapseTargetsOnExpand(entries, "tasks", isCollapsed), ["projects"], "top expansion collapses only top");
  assert.deepEqual(collapseTargetsOnExpand(entries, "folder:a", isCollapsed), ["folder:b"], "bottom expansion collapses only bottom");
  assert.deepEqual(collapseTargetsOnExpand(entries, "folder:b", isCollapsed), [], "expanding the already-expanded bottom block targets nothing");
  assert.deepEqual(collapseTargetsOnExpand(entries, "missing", isCollapsed), []);
  const noAlign = [{ key: "a" }, { key: "b" }];
  assert.deepEqual(collapseTargetsOnExpand(noAlign, "b", () => false), ["a"], "default align = top");
});

test("resolveSashDrag: snap collapse below 149px, 24px hysteresis, re-expand at >=173px, weights only when both on", () => {
  assert.equal(DOCK_PANE_MIN_HEIGHT_PX, 149);
  assert.equal(SNAP_COLLAPSE_BELOW_PX, 149);
  assert.equal(SNAP_REVEAL_AT_PX, 173);
  const both = { topKey: "projects", bottomKey: "folder:a", topOn: true, bottomOn: true, startTopPx: 278, startBottomPx: 278 };

  // Small drag: both stay on and normalized weights follow the desired pixel shares (sum 1).
  let r = resolveSashDrag(both, 50);
  assert.equal(r.topOn, true);
  assert.equal(r.bottomOn, true);
  assert.equal(r.weights.topKey, "projects");
  assert.equal(r.weights.bottomKey, "folder:a");
  assert.ok(Math.abs(r.weights.topWeight - 328 / 556) < 1e-9);
  assert.ok(Math.abs(r.weights.bottomWeight - 228 / 556) < 1e-9);
  assert.ok(Math.abs(r.weights.topWeight + r.weights.bottomWeight - 1) < 1e-9);

  // Dragging the bottom below 149px collapses it (single-accordion result) and drops weights.
  r = resolveSashDrag(both, 150);
  assert.equal(r.topOn, true);
  assert.equal(r.bottomOn, false);
  assert.equal(r.desiredBottomPx, 128);
  assert.equal(r.weights, undefined);

  // From the collapsed single-top state: 29px collapsed header counts in the geometry.
  const singleTop = { topKey: "projects", bottomKey: "folder:a", topOn: true, bottomOn: false, startTopPx: 527, startBottomPx: 29 };
  // 100px drag up → desiredBottom = 129 (below 149, inside dead band) → stays collapsed.
  r = resolveSashDrag(singleTop, -100);
  assert.equal(r.bottomOn, false);
  assert.equal(r.topOn, true);
  // 140px drag up → desiredBottom = 169 (< 173 hysteresis) → still collapsed.
  r = resolveSashDrag(singleTop, -140);
  assert.equal(r.bottomOn, false);
  // 150px drag up → desiredBottom = 179 >= 173 → re-expands with normalized weights.
  r = resolveSashDrag(singleTop, -150);
  assert.equal(r.bottomOn, true);
  assert.equal(r.topOn, true);
  assert.ok(Math.abs(r.weights.topWeight - 377 / 556) < 1e-9);
  assert.ok(Math.abs(r.weights.bottomWeight - 179 / 556) < 1e-9);

  // One continuous drag: top collapses when dragged up far enough, leaving only bottom on.
  r = resolveSashDrag(both, -400);
  assert.equal(r.topOn, false);
  assert.equal(r.bottomOn, true);
  assert.equal(r.weights, undefined);

  // Never leave both sides collapsed from dragging.
  r = resolveSashDrag({ ...both, startTopPx: 100, startBottomPx: 100 }, 0);
  assert.equal(r.topOn || r.bottomOn, true);
});

test("equalizeDockWeights + dockWord resize words", () => {
  const close = (a, b) => Math.abs(a - b) < 1e-9;
  assert.deepEqual(equalizeDockWeights(0.7, 0.3), [0.5, 0.5]);
  const e1 = equalizeDockWeights(0.8, 0.4);
  assert.ok(close(e1[0], 0.6) && close(e1[1], 0.6));
  const e2 = equalizeDockWeights(undefined, 0.8);
  assert.ok(close(e2[0], 0.65) && close(e2[1], 0.65));
  assert.ok(dockWord("resizeSections").length > 0);
  assert.ok(dockWord("resizeHint").length > 0);
});
