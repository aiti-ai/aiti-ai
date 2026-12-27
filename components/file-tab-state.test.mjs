import assert from "node:assert/strict";
import test from "node:test";

import {
  MAX_KEPT_FILE_TABS,
  dropDeletedFileTabs,
  openFileTab,
  // fork: folder tabs（文件树的目录页签）。
  openFolderTab,
  retargetFileTabId,
  retargetFileTabs,
  saveFileViewerState,
  saveParkedFileViewerState,
  switchFileWorkspace,
  // 上游 0.21.0：MRU 页签上限。
  updateKeptFileTabIds,
} from "./file-tab-state.ts";

const tabA = {
  id: "file:/repo/a.ts",
  label: "a.ts",
  filePath: "/repo/a.ts",
  viewerRevision: 0,
  viewerState: {
    displayMode: "source",
    wrapLines: true,
    scrollTop: 240,
    scrollLeft: 16,
  },
};

const tabB = {
  id: "file:/repo/b.ts",
  label: "b.ts",
  filePath: "/repo/b.ts",
  viewerRevision: 0,
};

const openA = {
  fileName: "a.ts",
  filePath: "/repo/a.ts",
  tabId: "file:/repo/a.ts",
};

test("file tabs are parked and restored per workspace", () => {
  const states = new Map();
  const projectA = { tabs: [tabA], activeTabId: tabA.id, open: true };
  const projectB = switchFileWorkspace(states, "project-a", "project-b", projectA, 0);

  assert.deepEqual(projectB, { tabs: [], activeTabId: null, open: false });
  // The viewer of A's active tab reports as it unmounts, under A's generation.
  const previewState = { ...tabA.viewerState, displayMode: "preview" };
  saveParkedFileViewerState(states, 0, tabA.id, 0, previewState);
  const restored = switchFileWorkspace(states, "project-b", "project-a", {
    tabs: [tabB],
    activeTabId: tabB.id,
    open: false,
  }, 1);
  assert.deepEqual(restored.tabs[0].viewerState, previewState);
  assert.equal(restored.activeTabId, tabA.id);
  assert.equal(restored.open, true);
  assert.deepEqual(states.get("project-b")?.tabs, [tabB]);
  assert.equal(states.has("project-a"), false);
});

test("a viewer's report reaches only the workspace it rendered in", () => {
  const states = new Map();
  // Both projects have the same file open (a path outside either project).
  const sourceA = { ...tabA, viewerState: { ...tabA.viewerState, displayMode: "preview" } };
  switchFileWorkspace(states, "project-a", "project-b", { tabs: [sourceA], activeTabId: sourceA.id, open: true }, 0);
  const sourceB = { ...tabA, viewerState: { ...tabA.viewerState, scrollTop: 0 } };
  switchFileWorkspace(states, "project-b", "project-c", { tabs: [sourceB], activeTabId: sourceB.id, open: true }, 1);

  const scrolledB = { ...sourceB.viewerState, scrollTop: 900 };
  saveParkedFileViewerState(states, 1, tabA.id, 0, scrolledB);
  assert.deepEqual(states.get("project-a").tabs[0].viewerState, sourceA.viewerState);
  assert.deepEqual(states.get("project-b").tabs[0].viewerState, scrolledB);

  // A report from a generation that is no longer parked is dropped.
  saveParkedFileViewerState(states, 7, tabA.id, 0, tabA.viewerState);
  assert.deepEqual(states.get("project-b").tabs[0].viewerState, scrolledB);
});

test("saving viewer state updates only the matching revision", () => {
  const tabs = [tabA, tabB];
  const nextState = { ...tabA.viewerState, scrollTop: 480 };
  const saved = saveFileViewerState(tabs, tabA.id, 0, nextState);

  assert.notStrictEqual(saved, tabs);
  assert.deepEqual(saved[0].viewerState, nextState);
  assert.strictEqual(saved[1], tabB);

  const stale = saveFileViewerState(saved, tabA.id, 9, tabA.viewerState);
  assert.strictEqual(stale, saved);
});

test("opening an existing tab normally preserves its state and revision", () => {
  const tabs = [tabA, tabB];
  assert.strictEqual(openFileTab(tabs, openA), tabs);
});

test("changing the source session remounts the viewer without losing its state", () => {
  const [next] = openFileTab([tabA], { ...openA, sourceSessionId: "session-2" });
  assert.equal(next.sourceSessionId, "session-2");
  assert.equal(next.viewerRevision, 1);
  assert.strictEqual(next.viewerState, tabA.viewerState);
});

test("opening from the same source session preserves the viewer revision", () => {
  const tab = { ...tabA, sourceSessionId: "session-1" };
  const tabs = [tab];
  assert.strictEqual(
    openFileTab(tabs, { ...openA, sourceSessionId: "session-1" }),
    tabs,
  );
});

test("changing source while forcing diff increments the revision once", () => {
  const [next] = openFileTab([tabA], {
    ...openA,
    sourceSessionId: "session-2",
    modeHint: "diff",
  });
  assert.equal(next.sourceSessionId, "session-2");
  assert.equal(next.viewerRevision, 1);
  assert.equal(next.viewerState.displayMode, "diff");
});

test("every explicit diff activation resets the mode and increments the revision", () => {
  const first = openFileTab([tabA, tabB], { ...openA, modeHint: "diff" });
  assert.equal(first[0].viewerRevision, 1);
  assert.deepEqual(first[0].viewerState, {
    displayMode: "diff",
    wrapLines: true,
    scrollTop: 0,
    scrollLeft: 0,
  });

  const returnedToSource = saveFileViewerState(first, tabA.id, 1, tabA.viewerState);
  const second = openFileTab(returnedToSource, { ...openA, modeHint: "diff" });
  assert.equal(second[0].viewerRevision, 2);
  assert.equal(second[0].viewerState.displayMode, "diff");
});

test("a remounted viewer ignores the previous revision's late cleanup", () => {
  const reopened = openFileTab([tabA], { ...openA, modeHint: "diff" });
  const stale = saveFileViewerState(reopened, tabA.id, 0, tabA.viewerState);
  assert.strictEqual(stale, reopened);
  assert.equal(stale[0].viewerState.displayMode, "diff");
});

const openFolderA = {
  folderName: "src",
  folderPath: "/repo/src",
  tabId: "folder:/repo/src",
};

test("opening a folder tab adds a folder-kind tab", () => {
  const tabs = openFolderTab([tabA], openFolderA);
  assert.equal(tabs.length, 2);
  assert.equal(tabs[1].id, "folder:/repo/src");
  assert.equal(tabs[1].kind, "folder");
  assert.equal(tabs[1].label, "src");
  assert.equal(tabs[1].filePath, "/repo/src");
});

test("reopening an already-open folder is a no-op (caller reselects)", () => {
  const first = openFolderTab([tabA], openFolderA);
  const second = openFolderTab(first, openFolderA);
  assert.strictEqual(second, first);
});

// ── findDormantFileFacePath (guards the file-editor extension's lazy-materialization window) ──
import { findDormantFileFacePath } from "./file-tab-state.ts";

// Minimal localStorage stub (the node:test environment has no window)
function withFakeLocalStorage(entries, run) {
  const store = new Map(Object.entries(entries));
  const fake = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => { store.set(k, String(v)); },
    removeItem: (k) => { store.delete(k); },
    clear: () => { store.clear(); },
  };
  const g = globalThis;
  const had = "localStorage" in g;
  const prev = had ? g.localStorage : undefined;
  Object.defineProperty(g, "localStorage", { value: fake, configurable: true });
  try { run(); } finally {
    if (had) Object.defineProperty(g, "localStorage", { value: prev, configurable: true });
    else delete g.localStorage;
  }
}

test("findDormantFileFacePath returns the stored instance path on exact match", () => {
  withFakeLocalStorage({ "pi:sidebar-dock:files": JSON.stringify(["/repo/docs/plan.md"]) }, () => {
    assert.equal(findDormantFileFacePath("/repo/docs/plan.md"), "/repo/docs/plan.md");
  });
});

test("findDormantFileFacePath matches ignoring trailing slashes and backslash form", () => {
  withFakeLocalStorage({ "pi:sidebar-dock:files": JSON.stringify(["C:/repo/docs/plan.md"]) }, () => {
    assert.equal(findDormantFileFacePath("C:\\repo\\docs\\plan.md\\"), "C:/repo/docs/plan.md");
  });
});

test("findDormantFileFacePath returns null when the list is empty or malformed", () => {
  withFakeLocalStorage({ "pi:sidebar-dock:files": "not-json" }, () => {
    assert.equal(findDormantFileFacePath("/repo/docs/plan.md"), null);
  });
  withFakeLocalStorage({}, () => {
    assert.equal(findDormantFileFacePath("/repo/docs/plan.md"), null);
  });
  withFakeLocalStorage({ "pi:sidebar-dock:files": JSON.stringify(["/repo/other.md"]) }, () => {
    assert.equal(findDormantFileFacePath("/repo/docs/plan.md"), null);
  });
});

test("a PDF page link remounts the viewer so the document jumps", () => {
  const [next] = openFileTab([tabA], { ...openA, page: 12 });
  assert.equal(next.page, 12);
  assert.equal(next.viewerRevision, 1);
  assert.strictEqual(next.viewerState, tabA.viewerState);
});

test("reopening the same PDF page keeps the viewer mounted", () => {
  const tabs = [{ ...tabA, page: 12 }];
  assert.strictEqual(openFileTab(tabs, { ...openA, page: 12 }), tabs);
});

test("opening another page of the same PDF increments the revision", () => {
  const [next] = openFileTab([{ ...tabA, page: 12 }], { ...openA, page: 13 });
  assert.equal(next.page, 13);
  assert.equal(next.viewerRevision, 1);
});

test("opening a PDF without a page fragment clears a previous jump", () => {
  const [next] = openFileTab([{ ...tabA, page: 12 }], openA);
  assert.equal(next.page, undefined);
  assert.equal(next.viewerRevision, 1);
});

test("a line link opens a new tab in the source at its lines", () => {
  const [tab] = openFileTab([], { ...openA, lines: { start: 42, end: 42 } });
  assert.deepEqual(tab.lines, { start: 42, end: 42 });
  assert.deepEqual(tab.viewerState, { displayMode: "source", wrapLines: undefined, scrollTop: 0, scrollLeft: 0 });
});

test("a line link turns an open tab to its source and remounts it, even for the same lines", () => {
  const inDiff = { ...tabA, initialDisplayMode: "diff", viewerState: { ...tabA.viewerState, displayMode: "diff" } };
  const [next] = openFileTab([inDiff], { ...openA, lines: { start: 10, end: 20 } });
  assert.deepEqual(next.lines, { start: 10, end: 20 });
  assert.equal(next.viewerRevision, 1);
  // The reader's wrap choice stays; the old scroll gives way to the lines.
  assert.deepEqual(next.viewerState, { displayMode: "source", wrapLines: true, scrollTop: 0, scrollLeft: 0 });
  // A takeover viewer reads initialDisplayMode rather than viewerState: it must not stay on diff.
  assert.equal(next.initialDisplayMode, undefined);

  const [again] = openFileTab([next], { ...openA, lines: { start: 10, end: 20 } });
  assert.equal(again.viewerRevision, 2);
});

test("the viewer's report drops the link's lines, so a remount restores its own scroll", () => {
  const opened = openFileTab([tabA], { ...openA, lines: { start: 42, end: 42 } });
  const reported = { ...opened[0].viewerState, scrollTop: 800 };
  const [saved] = saveFileViewerState(opened, tabA.id, 1, reported);
  assert.equal("lines" in saved, false);
  assert.deepEqual(saved.viewerState, reported);
});

test("tabs follow a moved file or folder and close when it is deleted", () => {
  const tabs = [
    { id: "file:/p/src/a.ts", label: "a.ts", filePath: "/p/src/a.ts", viewerState: { displayMode: "source", scrollTop: 40, scrollLeft: 0 } },
    { id: "file:/p/src-old/b.ts", label: "b.ts", filePath: "/p/src-old/b.ts" },
    { id: "term:1", label: "p", filePath: "/p/src", kind: "terminal" },
  ];
  const moved = retargetFileTabs(tabs, "/p/src", "/p/lib/src");
  assert.equal(moved[0].id, "file:/p/lib/src/a.ts");
  assert.equal(moved[0].viewerState.scrollTop, 40);
  assert.equal(moved[1], tabs[1], "a sibling sharing the name prefix stays");
  assert.equal(moved[2], tabs[2], "terminals stay");
  assert.equal(retargetFileTabs(tabs, "/p/src/a.ts", "/p/src/c.ts")[0].label, "c.ts");
  assert.equal(retargetFileTabId("file:/p/src/a.ts", "/p/src", "/p/x"), "file:/p/x/a.ts");
  assert.equal(retargetFileTabs(tabs, "/q", "/r"), tabs);

  assert.deepEqual(dropDeletedFileTabs(tabs, "/p/src").map((tab) => tab.id), ["file:/p/src-old/b.ts", "term:1"]);
  assert.equal(dropDeletedFileTabs(tabs, "/q"), tabs);
});

// 两侧新增并集：上游的 MRU 页签上限测试 + fork 的 revision 页签测试。
test("updateKeptFileTabIds keeps at most MAX_KEPT_FILE_TABS in MRU order and drops closed tabs", () => {
  assert.equal(MAX_KEPT_FILE_TABS, 3);
  const tabC = { id: "file:/repo/c.ts", label: "c.ts", filePath: "/repo/c.ts", viewerRevision: 0 };
  const tabD = { id: "file:/repo/d.ts", label: "d.ts", filePath: "/repo/d.ts", viewerRevision: 0 };
  const all = [tabA, tabB, tabC, tabD];

  let kept = [];
  kept = updateKeptFileTabIds(kept, [tabA], tabA.id);
  assert.deepEqual(kept, [tabA.id]);

  kept = updateKeptFileTabIds(kept, [tabA, tabB], tabB.id);
  assert.deepEqual(kept, [tabB.id, tabA.id]);

  kept = updateKeptFileTabIds(kept, [tabA, tabB, tabC], tabC.id);
  assert.deepEqual(kept, [tabC.id, tabB.id, tabA.id]);

  // Re-activating A moves it to the front without evicting C or B.
  kept = updateKeptFileTabIds(kept, [tabA, tabB, tabC], tabA.id);
  assert.deepEqual(kept, [tabA.id, tabC.id, tabB.id]);

  // Activating a 4th tab D evicts the least-recently-used tab (B).
  kept = updateKeptFileTabIds(kept, all, tabD.id);
  assert.deepEqual(kept, [tabD.id, tabA.id, tabC.id]);

  // Switching to a non-file tab (terminal / agent) preserves kept file tabs and returns same reference.
  const sameRef = updateKeptFileTabIds(kept, all, "term:1");
  assert.strictEqual(sameRef, kept);

  // Closing A removes it immediately from the kept list.
  kept = updateKeptFileTabIds(kept, [tabB, tabC, tabD], tabD.id);
  assert.deepEqual(kept, [tabD.id, tabC.id]);

  // Switching workspaces (different open tab list) drops previous workspace tabs.
  const otherWorkspaceTab = { id: "file:/other/x.ts", label: "x.ts", filePath: "/other/x.ts", viewerRevision: 0 };
  kept = updateKeptFileTabIds(kept, [otherWorkspaceTab], otherWorkspaceTab.id);
  assert.deepEqual(kept, [otherWorkspaceTab.id]);
});

test("revision tabs carry atRevision and are distinct per ref", () => {
  const rev1 = { ref: "aaaaaaaaaaaaaaaaaaaa", gitDir: "/repo/.aiti-trace" };
  const rev2 = { ref: "bbbbbbbbbbbbbbbbbbbb", gitDir: "/repo/.aiti-trace" };
  const open1 = { ...openA, atRevision: rev1, tabId: "file:/repo/a.ts@aaaaaaaaaaaa" };
  const open2 = { ...openA, atRevision: rev2, tabId: "file:/repo/a.ts@bbbbbbbbbbbb" };
  const [t1] = openFileTab([], open1);
  assert.deepEqual(t1.atRevision, rev1);
  const two = openFileTab([t1], open2);
  assert.equal(two.length, 2, "different refs → distinct tabs");
  // Reopening the same revision is idempotent (no duplicate, no revision bump).
  const again = openFileTab(two, open1);
  assert.equal(again.length, 2);
  assert.equal(again.find((tab) => tab.id === open1.tabId).viewerRevision ?? 0, 0);
});
