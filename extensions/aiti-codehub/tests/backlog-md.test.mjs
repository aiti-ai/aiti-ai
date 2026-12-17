/**
 * Backlog.md provider: format compatibility, store resolution, locking, worktrees
 * and the codehub mapping. Fixtures are synthetic (no real project data).
 */
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, rmSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  findBacklogStore,
  listTaskFiles,
  allocateTaskId,
  resolveStoreForWorkspace,
  withStoreLock,
  readMilestones,
} from "../providers/backlog-md/store.ts";
import { parseTaskFile, renderTaskFile } from "../providers/backlog-md/task-file.ts";
import * as api from "../providers/backlog-md/api.ts";

const PARENT = `---
id: TASK-1
title: Parent task
status: To Do
assignee:
  - alice
created_date: '2026-12-16T14:24:20Z'
due_date: '2026-12-31'
labels:
  - ui
  - core
milestone: m-0
dependencies: []
priority: high
type: feature
ordinal: 1000
x_custom_field: hello
---

## Description

<!-- SECTION:DESCRIPTION:BEGIN -->
First line
Second line
<!-- SECTION:DESCRIPTION:END -->

## Acceptance Criteria
<!-- AC:BEGIN -->
- [ ] #1 Login succeeds
- [x] #2 Logout works
<!-- AC:END -->

## Definition of Done
<!-- DOD:BEGIN -->
- [ ] #1 Tests pass
<!-- DOD:END -->

## Implementation Notes

<!-- SECTION:NOTES:BEGIN -->
Some notes
<!-- SECTION:NOTES:END -->

## Comments

<!-- COMMENTS:BEGIN -->
created: 2026-12-16T14:27:40Z

---

First comment

---

created: 2026-12-16T14:50:08Z

---

Second comment

---
<!-- COMMENTS:END -->

## Final Summary

<!-- SECTION:FINAL_SUMMARY:BEGIN -->
Done summary
<!-- SECTION:FINAL_SUMMARY:END -->

## Custom Section

keep me
`;

const CHILD = `---
id: TASK-1.1
title: Child task
status: In Progress
assignee: []
created_date: '2026-12-16T14:24:20Z'
labels: []
dependencies:
  - TASK-1
parent_task_id: TASK-1
ordinal: 2000
---

## Implementation Plan

<!-- SECTION:PLAN:BEGIN -->
Step 1
<!-- SECTION:PLAN:END -->
`;

const CONFIG = `project_name: "Sample Project"
default_status: "To Do"
statuses: ["To Do", "In Progress", "Done"]
labels: []
date_format: "yyyy-mm-dd"
max_column_width: 20
auto_open_browser: false
default_port: 6420
browser_hostname: "127.0.0.1"
remote_operations: false
auto_commit: false
filesystem_only: true
bypass_git_hooks: false
check_active_branches: false
active_branch_days: 30
task_prefix: "task"
`;

const MILESTONE = `---
id: m-0
title: "v1.0"
---

## Description

Milestone: v1.0
`;

function makeProject() {
  const root = mkdtempSync(join(tmpdir(), "codehub-backlog-"));
  mkdirSync(join(root, "backlog", "tasks"), { recursive: true });
  mkdirSync(join(root, "backlog", "milestones"), { recursive: true });
  mkdirSync(join(root, "backlog", "drafts"), { recursive: true });
  mkdirSync(join(root, "backlog", "archive", "tasks"), { recursive: true });
  writeFileSync(join(root, "backlog", "config.yml"), CONFIG);
  writeFileSync(join(root, "backlog", "milestones", "m-0 - v1.0.md"), MILESTONE);
  writeFileSync(join(root, "backlog", "tasks", "task-1 - Parent-task.md"), PARENT);
  writeFileSync(join(root, "backlog", "tasks", "task-1.1 - Child-task.md"), CHILD);
  return root;
}

test("store: finds the project and reads milestones", () => {
  const root = makeProject();
  try {
    const store = findBacklogStore(root);
    assert.ok(store);
    assert.equal(store.config.projectName, "Sample Project");
    assert.deepEqual(store.config.statuses, ["To Do", "In Progress", "Done"]);
    assert.equal(readMilestones(store).get("m-0"), "v1.0");
    assert.deepEqual(listTaskFiles(store).map((ref) => ref.id), ["TASK-1", "TASK-1.1"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("format: parses frontmatter, checklist, comments and unknown content", () => {
  const root = makeProject();
  try {
    const store = findBacklogStore(root);
    const ref = listTaskFiles(store).find((row) => row.id === "TASK-1");
    const parsed = parseTaskFile(ref.path, { archived: false, draft: false });
    assert.equal(parsed.task.status, "To Do");
    assert.deepEqual(parsed.task.assignees, ["alice"]);
    assert.equal(parsed.task.milestone, "m-0");
    assert.deepEqual(parsed.task.acceptanceCriteria, [
      { text: "Login succeeds", done: false },
      { text: "Logout works", done: true },
    ]);
    assert.deepEqual(parsed.task.comments.map((c) => c.body), ["First comment", "Second comment"]);
    assert.equal(parsed.task.notes, "Some notes");
    assert.equal(parsed.task.finalSummary, "Done summary");
    assert.equal(parsed.task.description, "First line\nSecond line");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("format: a write keeps unknown fields and sections, and round-trips", () => {
  const root = makeProject();
  try {
    const store = findBacklogStore(root);
    const ref = listTaskFiles(store).find((row) => row.id === "TASK-1");
    const parsed = parseTaskFile(ref.path, { archived: false, draft: false });
    const text = renderTaskFile(parsed, {
      status: "In Progress",
      labels: ["ui", "core", "probe"],
      acceptanceCriteria: [
        { text: "Login succeeds", done: true },
        { text: "Logout works", done: true },
        { text: "New criterion", done: false },
      ],
      addComment: "written by codehub",
    });
    assert.match(text, /^x_custom_field: hello$/m);
    assert.match(text, /^## Custom Section$/m);
    assert.match(text, /keep me/);
    writeFileSync(ref.path, text);
    const again = parseTaskFile(ref.path, { archived: false, draft: false }).task;
    assert.equal(again.status, "In Progress");
    assert.deepEqual(again.labels, ["ui", "core", "probe"]);
    assert.deepEqual(again.acceptanceCriteria.map((row) => row.done), [true, true, false]);
    assert.deepEqual(again.comments.map((c) => c.body), ["First comment", "Second comment", "written by codehub"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("ids: next root and next child", () => {
  const root = makeProject();
  try {
    const store = findBacklogStore(root);
    const refs = listTaskFiles(store);
    assert.equal(allocateTaskId(store, refs), "TASK-2");
    assert.equal(allocateTaskId(store, refs, "TASK-1"), "TASK-1.2");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("lock: concurrent creates get unique ids and every file is written", async () => {
  const root = makeProject();
  try {
    const store = findBacklogStore(root);
    await Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        api.createWorkItem(
          { backlog: { storePath: root } },
          { kind: "project", id: root, label: "Sample" },
          { title: `Concurrent ${index}` }
        )
      )
    );
    const ids = listTaskFiles(store).map((ref) => ref.id);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(ids.filter((id) => /^TASK-\d+$/.test(id)).length, 9);
    assert.equal(existsSync(join(store.dir, ".codehub.lock")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("store: resolution is the configured root only, never cwd/git magic", () => {
  const main = makeProject();
  const other = makeProject();
  const empty = mkdtempSync(join(tmpdir(), "codehub-empty-"));
  try {
    assert.equal(resolveStoreForWorkspace(main).root, main);
    // An explicit store path wins, whatever directory is passed in.
    assert.equal(resolveStoreForWorkspace(other, { storePath: main }).root, main);
    assert.equal(resolveStoreForWorkspace(other).root, other);
    // No store under this directory: nothing is discovered elsewhere.
    assert.equal(resolveStoreForWorkspace(empty), null);
  } finally {
    rmSync(main, { recursive: true, force: true });
    rmSync(other, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  }
});

test("provider: lists scopes/items, filters, gets and reads comments", () => {
  const root = makeProject();
  try {
    const cfg = { backlog: { storePath: root } };
    const scopes = api.listScopes(cfg);
    assert.equal(scopes.items.length, 1);
    const scope = { kind: "project", id: root, label: scopes.items[0].name };
    const page = api.listWorkItems(cfg, scope);
    assert.equal(page.items.length, 2);
    assert.equal(page.items[0].key, "TASK-1");
    assert.equal(page.items[0].milestone, "v1.0");
    assert.equal(page.items[0].state, "open");
    assert.deepEqual(page.items[0].acceptanceCriteria.map((row) => row.text), ["Login succeeds", "Logout works"]);
    assert.equal(api.listWorkItems(cfg, scope, { keyword: "child" }).items.length, 1);
    assert.equal(api.listWorkItems(cfg, scope, { states: ["closed"] }).items.length, 0);
    const item = api.getWorkItem(cfg, scope, "TASK-1");
    assert.equal(item.title, "Parent task");
    assert.equal(api.listComments(cfg, item).length, 2);
    assert.deepEqual(api.listActivities(cfg, item).map((row) => row.action).filter((a) => a === "commented").length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("provider: create, update and comment write Backlog.md files", async () => {
  const root = makeProject();
  try {
    const cfg = { backlog: { storePath: root } };
    const store = findBacklogStore(root);
    const scope = { kind: "project", id: root, label: "Sample" };
    const created = await api.createWorkItem(cfg, scope, {
      title: "New from codehub",
      description: "Body",
      acceptanceCriteria: ["Works"],
      labels: ["from-codehub"],
      milestone: "v1.0",
      priority: "high",
    });
    assert.equal(created.key, "TASK-2");
    assert.equal(created.milestone, "v1.0");
    const updated = await api.updateWorkItem(cfg, created, { status: "Done", acceptanceCriteria: ["Works"] });
    assert.equal(updated.state, "closed");
    assert.equal(updated.acceptanceCriteria[0].done, false);
    const comment = await api.addComment(cfg, created, "hello from codehub");
    assert.equal(comment.body, "hello from codehub");
    const reread = api.getWorkItem(cfg, scope, "TASK-2");
    assert.equal(reread.status, "Done");
    assert.equal(api.listComments(cfg, reread).at(-1).body, "hello from codehub");
    await api.archiveWorkItem(cfg, reread);
    const archivedRef = listTaskFiles(store).find((ref) => ref.id === "TASK-2");
    assert.equal(archivedRef.archived, true);
    assert.equal(api.listWorkItems(cfg, scope).items.some((row) => row.key === "TASK-2"), false);
    assert.equal(api.getWorkItem(cfg, scope, "TASK-2").status, "Done");
    const dataHome = mkdtempSync(join(tmpdir(), "codehub-trash-"));
    const priorDataHome = process.env.XDG_DATA_HOME;
    process.env.XDG_DATA_HOME = dataHome;
    try {
      await api.deleteWorkItem(cfg, reread);
      assert.equal(listTaskFiles(store).some((ref) => ref.id === "TASK-2"), false);
      const trashed = readdirSync(join(dataHome, "Trash", "files"));
      assert.equal(trashed.length, 1);
      assert.ok(existsSync(join(dataHome, "Trash", "info", `${trashed[0]}.trashinfo`)));
    } finally {
      if (priorDataHome === undefined) delete process.env.XDG_DATA_HOME;
      else process.env.XDG_DATA_HOME = priorDataHome;
      rmSync(dataHome, { recursive: true, force: true });
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("provider: read-only config refuses writes", async () => {
  const root = makeProject();
  try {
    const cfg = { backlog: { storePath: root, readOnly: true } };
    const scope = { kind: "project", id: root, label: "Sample" };
    await assert.rejects(
      () => api.createWorkItem(cfg, scope, { title: "nope" }),
      /read-only/
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("lock: a stale lock from a dead process is taken over", async () => {
  const root = makeProject();
  try {
    const store = findBacklogStore(root);
    writeFileSync(
      join(store.dir, ".codehub.lock"),
      JSON.stringify({ pid: 999999, host: (await import("node:os")).hostname(), startedAt: "2000-01-01" })
    );
    const value = await withStoreLock(store.dir, () => 42);
    assert.equal(value, 42);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
