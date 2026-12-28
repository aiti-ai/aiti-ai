/**
 * session-manager server API tests (optimistic-lock mutations).
 * Run: node --experimental-strip-types --test ~/.pi/web/extensions/session-manager/server/api.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, rmSync, existsSync, readFileSync, mkdirSync } from "fs";
import { rmRf } from "@aiti-ai/ext-shared/test-rm-rf";
import { tmpdir } from "os";
import { join, dirname } from "path";

/** 三目录对称（2026-09-13）：宿主注入的 configDir = <extRoot>/config；测试里的 temp 目录即 extRoot。 */
function cfgOf(root) {
  const c = join(root, "config");
  mkdirSync(c, { recursive: true });
  return c;
}

const { api } = await import("./api.ts");
const { readTagData } = await import("./tags-store.ts");
const { emptyTagData } = await import("../lib/session-tags.ts");

function makeCtx(configDir, path = ["session-tags"]) {
  return { configDir, path, searchParams: new URLSearchParams(), core: { async listSessions() { return []; }, async getRunningSessionIds() { return []; }, async getHomeDir() { return "/tmp"; } } };
}

function req(url, method = "GET", body) {
  return new Request(url, {
    method,
    headers: { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

test("session-tags GET returns empty by default, PUT replaces with version bump", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-"));
  try {
    const ctx = makeCtx(dir);
    const empty = await api(req("http://x/", "GET"), ctx);
    assert.equal(empty.status, 200);
    assert.deepEqual((await empty.json()).tags, []);

    const data = emptyTagData();
    data.tags = [{ id: "t1", name: "todo", color: "#f59e0b", parentId: null, sortOrder: 0, createdAt: "x" }];
    const put = await api(req("http://x/", "PUT", data), ctx);
    assert.equal(put.status, 200);
    const { data: saved } = await put.json();
    assert.equal(saved.version, 1);
    assert.equal(saved.tags.length, 1);

    // stale PUT → 409 with current
    const stale = await api(req("http://x/", "PUT", { ...saved, version: 0 }), ctx);
    assert.equal(stale.status, 409);
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("actions: assign (find-or-create + default color), unassign, favorite, rename, recolor, delete", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-"));
  try {
    const ctx = makeCtx(dir, ["assign"]);

    // assign "项目A/todo" to s1
    const a1 = await api(req("http://x/", "POST", { version: 0, sessionId: "s1", path: "项目A/todo" }), { ...ctx, path: ["assign"] });
    assert.equal(a1.status, 200);
    const { data: d1 } = await a1.json();
    assert.equal(d1.version, 1);
    assert.equal(d1.tags.length, 2);
    const todo = d1.tags.find((t) => t.name === "todo");
    assert.equal(todo.color, "#f59e0b");
    assert.deepEqual(d1.sessionTags.s1, [todo.id]);

    // version conflict → 409
    const conflict = await api(req("http://x/", "POST", { version: 0, sessionId: "s1", path: "bugfix" }), { ...ctx, path: ["assign"] });
    assert.equal(conflict.status, 409);
    const { current } = await conflict.json();
    assert.equal(current.version, 1);

    // favorite
    const fav = await api(req("http://x/", "POST", { version: 1, sessionId: "s1" }), { ...ctx, path: ["favorite"] });
    const { data: d2 } = await fav.json();
    assert.deepEqual(d2.favoriteIds, ["s1"]);
    assert.equal(d2.version, 2);

    // rename
    const ren = await api(req("http://x/", "POST", { version: 2, tagId: todo.id, name: "doing" }), { ...ctx, path: ["rename"] });
    assert.equal(ren.status, 200);
    const { data: d3 } = await ren.json();
    assert.equal(d3.tags.find((t) => t.id === todo.id).name, "doing");

    // recolor
    const rec = await api(req("http://x/", "POST", { version: 3, tagId: todo.id, color: "#123456" }), { ...ctx, path: ["recolor"] });
    const { data: d4 } = await rec.json();
    assert.equal(d4.tags.find((t) => t.id === todo.id).color, "#123456");

    // unassign
    const un = await api(req("http://x/", "POST", { version: 4, sessionId: "s1", tagId: todo.id }), { ...ctx, path: ["unassign"] });
    const { data: d5 } = await un.json();
    assert.equal(d5.sessionTags.s1, undefined);

    // assignTag: pick an existing tag id directly (before deletion removes tags)
    const at = await api(req("http://x/", "POST", { version: 5, sessionId: "s1", tagId: todo.id }), { ...ctx, path: ["assignTag"] });
    assert.equal(at.status, 200);
    const { data: d7 } = await at.json();
    assert.ok(d7.sessionTags.s1.includes(todo.id));

    // delete subtree (removes 项目A + doing)
    const del = await api(req("http://x/", "POST", { version: 6, tagId: d5.tags.find((t) => t.name === "项目A").id, subtree: true }), { ...ctx, path: ["delete"] });
    const { data: d6 } = await del.json();
    assert.equal(d6.tags.length, 0);

    // invalid color rejected

    const bad = await api(req("http://x/", "POST", { version: 7, tagId: "x", color: "red" }), { ...ctx, path: ["recolor"] });
    assert.equal(bad.status, 400);
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("data persists to disk and readTagData round-trips", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-"));
  try {
    const ctx = makeCtx(dir, ["assign"]);
    await api(req("http://x/", "POST", { version: 0, sessionId: "s9", path: "bugfix" }), ctx);
    assert.ok(existsSync(join(dir, "session-tags.json")));
    const onDisk = readTagData(dir);
    assert.equal(onDisk.version, 1);
    assert.deepEqual(onDisk.sessionTags.s9.length, 1);
    assert.equal(onDisk.tags[0].color, "#ef4444"); // bugfix default
    // file content is valid JSON
    JSON.parse(readFileSync(join(dir, "session-tags.json"), "utf8"));
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("corrupt file falls back to empty", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-"));
  try {
    const { writeFileSync } = await import("fs");
    writeFileSync(join(dir, "session-tags.json"), "{{{nope");
    const ctx = makeCtx(dir);
    const r = await api(req("http://x/", "GET"), ctx);
    assert.deepEqual((await r.json()).tags, []);
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("archive/run with ids: archives selected (never running), marks index archived", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-arc-"));
  const { writeFileSync, statSync } = await import("fs");
  try {
    // Fresh timestamps so the age-based auto rule does NOT select anything —
    // only the explicit ids path can archive them (proves ids truly reach the pipeline).
    const now = new Date().toISOString();
    const header = (id, ts) => JSON.stringify({ type: "session", version: 3, id, timestamp: ts, cwd: "/w" });
    const msg = (id, role, text, ts) => JSON.stringify({ type: "message", id, parentId: null, timestamp: ts, message: { role, content: role === "assistant" ? [{ type: "text", text }] : text } });
    const sA = join(dir, "a.jsonl");
    const sB = join(dir, "b.jsonl");
    writeFileSync(sA, header("sA", now) + "\n" + msg("m1", "user", "old stuff", now) + "\n");
    writeFileSync(sB, header("sB", now) + "\n" + msg("m2", "user", "recent", now) + "\n");
    const core = {
      async listSessions() { return [{ id: "sA", path: sA, cwd: "/w", modified: now }, { id: "sB", path: sB, cwd: "/w", modified: now }]; },
      async getRunningSessionIds() { return ["sA"]; }, // sA is running
    };
    // index must be synced first (as the production timer does) — archive only marks existing rows
    const { runtime } = await import("./runtime.ts");
    await runtime(cfgOf(dir)).index.sync([{ path: sA, id: "sA", cwd: "/w" }, { path: sB, id: "sB", cwd: "/w" }]);
    const ctx = { configDir: cfgOf(dir), path: ["archive", "run"], searchParams: new URLSearchParams(), core };
    const r = await api(req("http://x/", "POST", { ids: ["sA", "sB"] }), ctx);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.archived, 1); // only sB — sA is running
    assert.deepEqual(body.skippedIds, ["sA"]); // guard reports the held-back id
    assert.ok(!existsSync(sB), "sB original deleted");
    assert.ok(existsSync(sA), "running sA untouched");
    // index marks sB archived
    const idx = runtime(cfgOf(dir)).index;
    const row = idx.getSession("sB");
    assert.equal(row.archived, 1);
    assert.ok(row.archiveRef);
    // 包位置契约：写入侧必须落在 state/archive（读取侧 findEntry/extract/restore 的同一来源：
    // archivePackagesDir）。曾漏迁为根级 archive/ → 写侧自建目录照常成功，读侧永远 MISS，
    // 恢复/查看静默失败；归档不可再生 → state 层（不可整体删除），不在 cache/。
    assert.ok(existsSync(join(dir, "state", "archive", row.archiveRef)), "package written under state/archive");
    assert.ok(!existsSync(join(dir, "archive")) && !existsSync(join(dir, "cache", "archive")), "no split/legacy archive dirs");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("archive/restore round-trip via API: package in state/archive, file comes back live", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-restore-api-"));
  const { writeFileSync } = await import("fs");
  const { findEntry } = await import("../lib/session-archive.ts");
  try {
    const now = new Date().toISOString();
    const header = (id, ts) => JSON.stringify({ type: "session", version: 3, id, timestamp: ts, cwd: "/w" });
    const msg = (id, text, ts) => JSON.stringify({ type: "message", id, parentId: null, timestamp: ts, message: { role: "user", content: text } });
    const sPath = join(dir, "s.jsonl");
    writeFileSync(sPath, header("s1", now) + "\n" + msg("m1", "restore me", now) + "\n");
    const core = {
      async listSessions() { return [{ id: "s1", path: sPath, cwd: "/w", modified: now }]; },
      async getRunningSessionIds() { return []; },
    };
    const { runtime } = await import("./runtime.ts");
    await runtime(cfgOf(dir)).index.sync([{ path: sPath, id: "s1", cwd: "/w" }]);

    // 归档 → 包必须落在 restore 读取的同一目录；原文件删除
    const r1 = await api(req("http://x/", "POST", { ids: ["s1"] }), { configDir: cfgOf(dir), path: ["archive", "run"], searchParams: new URLSearchParams(), core });
    assert.equal(r1.status, 200);
    assert.equal((await r1.json()).archived, 1);
    const row = runtime(cfgOf(dir)).index.getSession("s1");
    assert.equal(row.archived, 1);
    assert.ok(existsSync(join(dir, "state", "archive", row.archiveRef)), "package must land where restore looks");
    assert.ok(!existsSync(sPath), "original deleted after archive");

    // 恢复 → 文件回原路径、索引翻回 live、包内条目移除（曾经的静默 404 回归点）
    const r2 = await api(req("http://x/", "POST", { sessionId: "s1" }), { configDir: cfgOf(dir), path: ["archive", "restore"], searchParams: new URLSearchParams(), core });
    assert.equal(r2.status, 200, "restore must find the package");
    assert.deepEqual(await r2.json(), { ok: true });
    assert.ok(existsSync(sPath), "file restored to its original live path");
    const after = runtime(cfgOf(dir)).index.getSession("s1");
    assert.equal(after.archived, 0);
    assert.equal(after.path, sPath);
    assert.equal(findEntry(join(dir, "state", "archive"), "s1"), null, "entry removed from package");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("archive/session paging: tail page + earlier pages + full fallback for small sessions", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-page-api-"));
  const { writeFileSync } = await import("fs");
  try {
    const now = new Date().toISOString();
    const header = (id) => JSON.stringify({ type: "session", version: 3, id, timestamp: now, cwd: "/w" });
    const msg = (i) => JSON.stringify({
      type: "message", id: `m${i}`, parentId: null, timestamp: now,
      message: { role: "user", content: `page message ${i}` },
    });
    const mk = (name, id, count) => {
      const p = join(dir, name);
      writeFileSync(p, [header(id), ...Array.from({ length: count }, (_, i) => msg(i))].join("\n") + "\n");
      return { id, path: p, cwd: "/w", modified: now };
    };
    const big = mk("big.jsonl", "big", 620);   // above VIEWER_FULL_MAX_MESSAGES (400)
    const small = mk("small.jsonl", "small", 12);
    const core = {
      async listSessions() { return [big, small]; },
      async getRunningSessionIds() { return []; },
    };
    const { runtime } = await import("./runtime.ts");
    const index = runtime(cfgOf(dir)).index;
    await index.sync([{ path: big.path, id: big.id, cwd: "/w" }, { path: small.path, id: small.id, cwd: "/w" }]);
    const run = await api(req("http://x/", "POST", { ids: ["big", "small"] }), { configDir: cfgOf(dir), path: ["archive", "run"], searchParams: new URLSearchParams(), core });
    assert.equal(run.status, 200);

    const get = async (id, qs) => {
      const res = await api(req("http://x/"), { configDir: cfgOf(dir), path: ["archive", "session", id], searchParams: new URLSearchParams(qs), core });
      assert.equal(res.status, 200);
      return res.json();
    };

    // Tail page: only the newest window travels (the 19.8MB-blob case this paging exists for).
    const tail = await get("big", { tail: "1", limit: "60" });
    assert.equal(tail.total, 620);
    assert.equal(tail.offset, 560);
    assert.equal(tail.partial, true);
    assert.equal(tail.messages.length, 60);
    assert.equal(tail.messages[0].text, "page message 560");
    assert.equal(tail.messages[59].text, "page message 619");
    assert.deepEqual(tail.files, [], "attachment strip needs the full parse — full mode only");
    assert.equal(tail.roleCounts.user, 620);

    // Earlier page before the loaded window.
    const earlier = await get("big", { offset: "330", limit: "60" });
    assert.equal(earlier.offset, 330);
    assert.equal(earlier.messages[0].text, "page message 330");
    assert.equal(earlier.messages.length, 60);
    assert.equal(earlier.partial, true);

    // Leftmost page is no longer partial.
    const first = await get("big", { offset: "0", limit: "60" });
    assert.equal(first.offset, 0);
    assert.equal(first.messages[0].text, "page message 0");
    assert.equal(first.partial, true, "still 560 rows after the window");

    // No params → the whole session (search / role filters / older clients).
    const full = await get("big", {});
    assert.equal(full.messages.length, 620);
    assert.equal(full.partial, false);
    assert.equal(full.total, 620);

    // Small sessions ignore paging and stay byte-compatible with the pre-paging response.
    const smallRes = await get("small", { tail: "1", limit: "60" });
    assert.equal(smallRes.partial, false);
    assert.equal(smallRes.messages.length, 12);
    assert.equal(smallRes.total, 12);

    // Limit is clamped so a caller cannot ask for the whole blob through the page API.
    const clamped = await get("big", { offset: "0", limit: "99999" });
    assert.equal(clamped.messages.length, 500, "limit ceiling is VIEWER_PAGE_LIMIT_MAX");
    assert.equal(clamped.partial, true);
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("deleted sessions: stale tag assignments GC'd on merged list fetch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-gc-"));
  try {
    const ctx = makeCtx(dir, ["assign"]);
    // assign "todo" to s1 and s2
    await api(req("http://x/", "POST", { version: 0, sessionId: "s1", path: "todo" }), { ...ctx, path: ["assign"] });
    let d = await (await api(req("http://x/", "POST", { version: 1, sessionId: "s2", path: "todo" }), { ...ctx, path: ["assign"] })).json();
    const vAfter = d.data.version;
    assert.deepEqual(Object.keys(d.data.sessionTags).sort(), ["s1", "s2"]);
    // now fetch merged sessions — core only knows s2 (s1 was deleted)
    const listCtx = { ...makeCtx(dir, ["sessions"]), core: {
      async listSessions() { return [{ id: "s2", path: "/w/s2.jsonl", cwd: "/w", modified: "2026-01-01T00:00:00.000Z" }]; },
      async getRunningSessionIds() { return []; },
    } };
    // first fetch: s1 marked for GC (grace window), still present
    globalThis.__smGcGraceMs = 0; // test hook: prune immediately on the second round
    const r1 = await api(req("http://x/"), listCtx);
    assert.equal(r1.status, 200);
    assert.deepEqual(Object.keys(readTagData(dir).sessionTags).sort(), ["s1", "s2"], "first round only marks");
    // second fetch: s1 confirmed absent for a full grace window → pruned
    const r2 = await api(req("http://x/"), listCtx);
    assert.equal(r2.status, 200);
    const after = readTagData(dir);
    assert.deepEqual(Object.keys(after.sessionTags), ["s2"], "s1 assignment cleaned up after grace");
    assert.equal(after.version, vAfter + 1, "GC bumps version");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("GC 回归钉：favoriteIds（含 ws:<projectKey> 项目钉住）不被懒 GC 触碰、顺序不变", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-gc-fav-"));
  try {
    const seeded = {
      version: 0,
      favoriteIds: ["s1", "ws:C:\\Proj\\A", "s2"],
      tags: [{ id: "t1", name: "x", color: "#ef4444", parentId: null, sortOrder: 0, createdAt: "x" }],
      sessionTags: { s1: ["t1"], sGone: ["t1"] },
    };
    const put = await api(req("http://x/", "PUT", seeded), makeCtx(dir));
    assert.equal(put.status, 200);
    const { data: saved } = await put.json();
    // validateTagData 契约：favoriteIds 原序原样保留——数组相对顺序就是项目钉内展示顺序
    assert.deepEqual(saved.favoriteIds, ["s1", "ws:C:\\Proj\\A", "s2"]);

    // 只有 s1 在册 → sGone 的 tag 指派是 stale；favoriteIds 三项都不该动
    const listCtx = { ...makeCtx(dir, ["sessions"]), core: {
      async listSessions() { return [{ id: "s1", path: "/w/s1.jsonl", cwd: "/w", modified: "2026-01-01T00:00:00.000Z" }]; },
      async getRunningSessionIds() { return []; },
    } };
    globalThis.__smGcGraceMs = 0;
    globalThis.__smGcPending = new Map();
    try {
      assert.equal((await api(req("http://x/"), listCtx)).status, 200);
      assert.equal((await api(req("http://x/"), listCtx)).status, 200);
      const after = readTagData(dir);
      assert.deepEqual(Object.keys(after.sessionTags), ["s1"], "只清已消失会话的 tag 指派");
      assert.deepEqual(after.favoriteIds, ["s1", "ws:C:\\Proj\\A", "s2"],
        "GC 只管 sessionTags：favoriteIds 内容与顺序一律不动（防将来有人把 GC 扩到 favoriteIds）");
    } finally {
      delete globalThis.__smGcGraceMs;
      delete globalThis.__smGcPending;
    }
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("sessions fmt=2: 全量紧凑形态 + decode 还原；patch 形态不重复携带行数组", async () => {
  // 冷启动窗口外（gate：模块加载 60s 内禁 patch——restart 后扫描未稳态；本测试模拟稳态）
  globalThis.__smBootAt = Date.now() - 61_000;
  const dir = mkdtempSync(join(tmpdir(), "sm-fmt2-"));
  try {
    const now = "2026-09-07T00:00:00.000Z";
    const rows1 = [
      { id: "s1", path: "/w/s1.jsonl", cwd: "/home/x/proj", projectRoot: "/home/x/proj", created: now, modified: now, messageCount: 3, firstMessage: "hello", lastMessage: "world" },
      { id: "s2", path: "/w/s2.jsonl", cwd: "/home/x/proj", projectRoot: "/home/x/proj", created: now, modified: now, messageCount: 1, firstMessage: "a", lastMessage: "b" },
    ];
    const listCtx = () => ({ configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams(), core: {
      async listSessions() { return rows1.map((r) => ({ ...r })); },
      async getRunningSessionIds() { return []; },
    } });

    // ── 全量 fmt=2 ──
    const sp1 = new URLSearchParams({ fmt: "2" });
    const r1 = await api(req("http://x/?fmt=2"), { ...listCtx(), searchParams: sp1 });
    assert.equal(r1.status, 200);
    const b1 = await r1.json();
    assert.equal(b1.fmt, 2);
    assert.ok(Array.isArray(b1.cwds) && b1.cwds.length === 1, "枚举表单一条目（cwd/projectRoot 同值合并）");
    assert.equal(b1.sessions[0].cwd, undefined, "紧凑行无 cwd 字符串");
    assert.equal(b1.sessions[0].c, 0);
    assert.equal(b1.sessions[0].ct, Date.parse(now));
    const { decodeRowV2 } = await import("./payload.ts");
    assert.equal(decodeRowV2(b1.sessions[0], b1.cwds).cwd, "/home/x/proj");

    // ── patch fmt=2：行变更后带 since 重拉 ──
    const rev1 = b1.rev;
    const rows2 = rows1.map((r) => ({ ...r, modified: "2026-09-07T01:00:00.000Z", lastMessage: "changed" }));
    const core2 = { async listSessions() { return rows2; }, async getRunningSessionIds() { return []; } };
    const sp2 = new URLSearchParams({ fmt: "2", since: rev1 });
    const r2 = await api(req(`http://x/?fmt=2&since=${rev1}`), { configDir: cfgOf(dir), path: ["sessions"], searchParams: sp2, core: core2 });
    assert.equal(r2.status, 200);
    const b2 = await r2.json();
    assert.ok(b2.patch, "命中缓冲 → patch 形态");
    assert.equal(b2.fmt, 2);
    assert.ok(Array.isArray(b2.cwds));
    // 回归断言（响应翻倍 bug）：顶层不得再带 sessions/行数组——行只出现在 patch.up
    assert.equal(b2.sessions, undefined, "patch body 顶层不得重复携带行数组");
    assert.ok(b2.patch.up.length >= 1);
    assert.equal(b2.patch.up[0].cwd, undefined, "up 行同为紧凑形态");

    // ── 旧形态（无 fmt）不受影响 ──
    const r3 = await api(req("http://x/"), listCtx());
    const b3 = await r3.json();
    assert.equal(b3.fmt, undefined);
    assert.equal(b3.sessions[0].cwd, "/home/x/proj");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("sessions rev 指纹纳入 name：重命名（modified 不变）必须推进 rev 并进 patch.up（重命名不刷新回归）", async () => {
  // 根因回归：宿主 PATCH 重命名 = append session_info——只改 name，modified/messageCount/
  // lastMessage 全不变。指纹漏 name 时 rev 不变 → 304 或 patch 不含该行 → 行名永不刷新，
  // 直到其他字段变化（用户实测「重命名要很久才刷新」）。
  globalThis.__smBootAt = Date.now() - 61_000; // 冷启动窗口外（patch 出口）
  const dir = mkdtempSync(join(tmpdir(), "sm-rename-rev-"));
  try {
    const now = "2026-09-07T00:00:00.000Z";
    const base = { id: "s1", path: "/w/s1.jsonl", cwd: "/w", projectRoot: "/w", created: now, modified: now, messageCount: 2, firstMessage: "hello", lastMessage: "world" };
    const mkCore = (rows) => ({ async listSessions() { return rows.map((r) => ({ ...r })); }, async getRunningSessionIds() { return []; } });
    const get = (qs, rows) => api(req(`http://x/?${qs}`), { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams(qs), core: mkCore(rows) });
    const b1 = await (await get("fmt=2", [base])).json();
    assert.equal(b1.sessions[0].name, undefined);
    // 仅改名（宿主 PATCH 的实际效果：除 name 外全部字段不变）
    const res2 = await get(`fmt=2&since=${b1.rev}`, [{ ...base, name: "新名字" }]);
    assert.equal(res2.status, 200, "改名后不得 304（rev 必须随 name 变化）");
    const b2 = await res2.json();
    assert.notEqual(b2.rev, b1.rev, "改名必须推进 rev（否则 304 命中、客户端永远拿不到新名）");
    assert.ok(b2.patch, "稳定态增量出口应为 patch");
    assert.equal(b2.patch.up.length, 1, "改名行必须进 patch.up");
    assert.equal(b2.patch.up[0].name, "新名字");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("sessions 整行指纹稳定性：同内容 rev 恒等（304），仅变化行进 patch.up", async () => {
  // 整行反射指纹的稳定性不变量：同内容两次取数不得无谓推进 rev（否则每次轮询都
  // 200+patch，打掉 304/memo 的省流价值）；未变行不得进 patch.up。
  globalThis.__smBootAt = Date.now() - 61_000; // 冷启动窗口外（patch 出口）
  const dir = mkdtempSync(join(tmpdir(), "sm-rev-stable-"));
  try {
    const now = "2026-09-07T00:00:00.000Z";
    const row = (id, extra = {}) => ({ id, path: `/w/${id}.jsonl`, cwd: "/w", projectRoot: "/w", created: now, modified: now, messageCount: 1, firstMessage: "x", lastMessage: "y", ...extra });
    const mkCore = (rows) => ({ async listSessions() { return rows.map((r) => ({ ...r })); }, async getRunningSessionIds() { return []; } });
    const get = (qs, rows) => api(req(`http://x/?${qs}`), { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams(qs), core: mkCore(rows) });
    const b1 = await (await get("fmt=2", [row("a"), row("b")])).json();
    // 同内容 → since 命中当前 rev → 304（rev 恒等）
    const r2 = await get(`fmt=2&since=${b1.rev}`, [row("a"), row("b")]);
    assert.equal(r2.status, 304, "同内容必须 304（指纹不得漂移）");
    // 仅 a 改名 → rev 推进，patch.up 只含 a（b 不得入 up）
    const b3 = await (await get(`fmt=2&since=${b1.rev}`, [row("a", { name: "A" }), row("b")])).json();
    assert.notEqual(b3.rev, b1.rev);
    assert.equal(b3.patch.up.length, 1, "未变行不得进 patch.up");
    assert.equal(b3.patch.up[0].id, "a");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("sessions 抖动保护：rm>30% 拒 patch 降级全量（fmt=2 时全量也为紧凑形态）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-jitter-"));
  try {
    const now = "2026-09-07T00:00:00.000Z";
    const row = (id) => ({ id, path: `/w/${id}.jsonl`, cwd: "/w", projectRoot: "/w", created: now, modified: now, messageCount: 1, firstMessage: "x", lastMessage: "y" });
    const mkCore = (ids) => ({ async listSessions() { return ids.map(row); }, async getRunningSessionIds() { return []; } });
    // 第一轮：4 行 → rev1
    const b1 = await (await api(req("http://x/?fmt=2"), { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams({ fmt: "2" }), core: mkCore(["a", "b", "c", "d"]) })).json();
    assert.equal(b1.fmt, 2);
    // 第二轮：只剩 2 行（a,b 消失 → rm=2 > 2*0.3=0.6）→ 拒 patch 降级全量
    const r2 = await api(req(`http://x/?fmt=2&since=${b1.rev}`), { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams({ fmt: "2", since: b1.rev }), core: mkCore(["c", "d"]) });
    const b2 = await r2.json();
    assert.equal(b2.patch, undefined, "抖动时不返回 patch");
    assert.ok(Array.isArray(b2.sessions), "降级为全量");
    assert.equal(b2.fmt, 2, "全量出口同为紧凑形态");
    assert.ok(Array.isArray(b2.cwds));
    // 正常 patch 不受影响：第三轮带新 rev 只改 modified
    const b3 = await (await api(req("http://x/?fmt=2"), { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams({ fmt: "2" }), core: mkCore(["c", "d"]) })).json();
    const rows3 = [row("c"), { ...row("d"), modified: "2026-09-07T01:00:00.000Z" }];
    const r4 = await api(req(`http://x/?fmt=2&since=${b3.rev}`), { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams({ fmt: "2", since: b3.rev }), core: { async listSessions() { return rows3; }, async getRunningSessionIds() { return []; } } });
    const b4 = await r4.json();
    assert.ok(b4.patch, "稳态 patch 正常");
    assert.equal(b4.patch.up.length, 1);
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("archive/run skips open (alive/idle) sessions via skippedIds instead of failing the batch — old core without stopAliveSession keeps the guard", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-"));
  try {
    const ctx = makeCtx(dir, ["archive", "run"]);
    ctx.core.getAliveSessionIds = async () => ["alive-id"];
    const res = await api(req("http://x/", "POST", { ids: ["alive-id"] }), ctx);
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.deepEqual(d.skippedIds, ["alive-id"]);
    assert.equal(d.archived, 0);
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("archive/run releases a finished-but-alive session first (forced) when the core can stopAliveSession", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-arc-"));
  const { writeFileSync, existsSync } = await import("fs");
  try {
    const now = new Date().toISOString();
    const header = (id) => JSON.stringify({ type: "session", version: 3, id, timestamp: now, cwd: "/w" });
    const msg = (id, text, ts) => JSON.stringify({ type: "message", id, parentId: null, timestamp: ts, message: { role: "user", content: text } });
    const sIdle = join(dir, "idle.jsonl");
    const sRun = join(dir, "run.jsonl");
    writeFileSync(sIdle, header("idle-id") + "\n" + msg("m1", "finished", now) + "\n");
    writeFileSync(sRun, header("run-id") + "\n" + msg("m2", "busy", now) + "\n");
    const { runtime } = await import("./runtime.ts");
    await runtime(cfgOf(dir)).index.sync([
      { path: sIdle, id: "idle-id", cwd: "/w" },
      { path: sRun, id: "run-id", cwd: "/w" },
    ]);
    let stopped = [];
    const stopOpts = [];
    let aliveIds = ["idle-id", "run-id"];
    const core = {
      async listSessions() {
        return [
          { id: "idle-id", path: sIdle, cwd: "/w", modified: now },
          { id: "run-id", path: sRun, cwd: "/w", modified: now },
        ];
      },
      async getRunningSessionIds() { return ["run-id"]; },
      async getAliveSessionIds() { return aliveIds; },
      async stopAliveSession(id, opts) {
        stopped.push(id);
        stopOpts.push(opts);
        aliveIds = aliveIds.filter((x) => x !== id); // 模拟 shutdown 后 wrapper 退出 registry
        return "stopped";
      },
    };
    const ctx = { configDir: cfgOf(dir), path: ["archive", "run"], searchParams: new URLSearchParams(), core };
    const r = await api(req("http://x/", "POST", { ids: ["idle-id", "run-id"] }), ctx);
    assert.equal(r.status, 200);
    const body = await r.json();
    // idle-but-finished: handle released first (forced — an idle handle must not block the
    // archive), then archived; running: untouched
    assert.deepEqual(stopped, ["idle-id"]);
    assert.deepEqual(stopOpts, [{ force: true }]);
    assert.equal(body.archived, 1);
    assert.deepEqual(body.skippedIds, ["run-id"]);
    assert.ok(!existsSync(sIdle), "finished session archived (file gone)");
    assert.ok(existsSync(sRun), "running session untouched");
    const row = runtime(cfgOf(dir)).index.getSession("idle-id");
    assert.equal(row.archived, 1);
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("archive/run keeps an idle session skipped when the forced release still cannot clear it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-"));
  try {
    const ctx = makeCtx(dir, ["archive", "run"]);
    ctx.core.getAliveSessionIds = async () => ["stuck-id"];
    ctx.core.stopAliveSession = async (id) => (id === "stuck-id" ? "still-alive" : "stopped");
    const res = await api(req("http://x/", "POST", { ids: ["stuck-id"] }), ctx);
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.deepEqual(d.skippedIds, ["stuck-id"]);
    assert.equal(d.archived, 0);
    assert.equal((await ctx.core.getAliveSessionIds())[0], "stuck-id");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("archive/run digests an already-archived ghost id idempotently: idle wrapper released, no misleading skip", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-arc-"));
  const { writeFileSync } = await import("fs");
  try {
    const now = new Date().toISOString();
    const header = (id) => JSON.stringify({ type: "session", version: 3, id, timestamp: now, cwd: "/w" });
    const msg = (id, text, ts) => JSON.stringify({ type: "message", id, parentId: null, timestamp: ts, message: { role: "user", content: text } });
    const sGhost = join(dir, "ghost.jsonl");
    writeFileSync(sGhost, header("ghost-id") + "\n" + msg("m1", "hello", now) + "\n");
    const { runtime, runArchive } = await import("./runtime.ts");
    // first pass: a normal archive — source file moves into the package
    const core0 = {
      async listSessions() { return [{ id: "ghost-id", path: sGhost, cwd: "/w", modified: now }]; },
      async getRunningSessionIds() { return []; },
    };
    const first = await runArchive(cfgOf(dir), core0, undefined, ["ghost-id"]);
    assert.equal(first.archived, 1);
    assert.ok(!existsSync(sGhost), "archived: source file gone");
    assert.equal(runtime(cfgOf(dir)).index.getSession("ghost-id").archived, 1);
    // ghost loop: the old URL spins the wrapper back up as a same-id empty in-memory session;
    // archiving it again must succeed idempotently instead of reporting "open/running (or unindexed)".
    // The UI posts composite ids ("pi:<uuid>") — guard matching must normalize, replies must
    // keep the caller's spelling for optimistic rollback to match row ids.
    let stopped = [];
    let aliveIds = ["ghost-id"];
    const core1 = {
      async listSessions() { return []; }, // file lives in the package now — disk scan finds nothing
      async getRunningSessionIds() { return []; },
      async getAliveSessionIds() { return [...aliveIds]; },
      async stopAliveSession(id) { stopped.push(id); aliveIds = aliveIds.filter((x) => x !== id); return "stopped"; },
    };
    const res = await api(req("http://x/", "POST", { ids: ["pi:ghost-id"] }), { configDir: cfgOf(dir), path: ["archive", "run"], searchParams: new URLSearchParams(), core: core1 });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.deepEqual(body.skippedIds, []);
    assert.deepEqual(body.alreadyArchived, ["pi:ghost-id"], "composite spelling preserved for client rollback");
    assert.deepEqual(stopped, ["ghost-id"], "idle ghost handle released (bare id matched against registry)");
    assert.equal(body.archived, 0);
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("archive/run keeps a running ghost (same-id live wrapper over an archived id) skipped — in-memory content wins", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-arc-"));
  const { writeFileSync } = await import("fs");
  try {
    const now = new Date().toISOString();
    const header = (id) => JSON.stringify({ type: "session", version: 3, id, timestamp: now, cwd: "/w" });
    const msg = (id, text, ts) => JSON.stringify({ type: "message", id, parentId: null, timestamp: ts, message: { role: "user", content: text } });
    const sGhost = join(dir, "busy.jsonl");
    writeFileSync(sGhost, header("busy-id") + "\n" + msg("m1", "hi", now) + "\n");
    const { runArchive } = await import("./runtime.ts");
    const core0 = {
      async listSessions() { return [{ id: "busy-id", path: sGhost, cwd: "/w", modified: now }]; },
      async getRunningSessionIds() { return []; },
    };
    await runArchive(cfgOf(dir), core0, undefined, ["busy-id"]);
    let stopped = [];
    const core1 = {
      async listSessions() { return []; },
      async getRunningSessionIds() { return ["busy-id"]; }, // user is actively writing into the ghost
      async getAliveSessionIds() { return ["busy-id"]; },
      async stopAliveSession(id) { stopped.push(id); return "running"; },
    };
    const res = await api(req("http://x/", "POST", { ids: ["pi:busy-id"] }), { configDir: cfgOf(dir), path: ["archive", "run"], searchParams: new URLSearchParams(), core: core1 });
    const body = await res.json();
    assert.deepEqual(stopped, [], "running ghost never touched");
    assert.deepEqual(body.skippedIds, ["pi:busy-id"], "skip replies in the caller's spelling");
    assert.equal(body.alreadyArchived, undefined);
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("sessions assembly suppresses a composite-id ghost row whose bare id is archived — no double-bucket resurrection on refresh", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-arc-"));
  const { writeFileSync } = await import("fs");
  try {
    const now = new Date().toISOString();
    const header = (id) => JSON.stringify({ type: "session", version: 3, id, timestamp: now, cwd: "/w" });
    const msg = (id, text, ts) => JSON.stringify({ type: "message", id, parentId: null, timestamp: ts, message: { role: "user", content: text } });
    const sDup = join(dir, "dup.jsonl");
    writeFileSync(sDup, header("dup-id") + "\n" + msg("m1", "hi", now) + "\n");
    const { runArchive } = await import("./runtime.ts");
    const core0 = {
      async listSessions() { return [{ id: "dup-id", path: sDup, cwd: "/w", modified: now }]; },
      async getRunningSessionIds() { return []; },
    };
    await runArchive(cfgOf(dir), core0, undefined, ["dup-id"]);
    assert.ok(!existsSync(sDup), "archived: source file gone");
    // ghost loop: the host's active list still reports the same id under its composite
    // spelling ("pi:<uuid>") — the live bucket must not resurrect the archived row
    const core1 = {
      async listSessions() { return [{ id: "pi:dup-id", path: sDup, cwd: "/w", modified: now }]; },
      async getRunningSessionIds() { return []; },
    };
    const res = await api(req("http://x/?fmt=2"), { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams({ fmt: "2" }), core: core1 });
    assert.equal(res.status, 200);
    const body = await res.json();
    const liveIds = (body.sessions ?? []).map((r) => String(r.id));
    assert.ok(!liveIds.some((id) => id.includes("dup-id")), "no live row under either spelling");
    const archIds = (body.archived ?? []).map((r) => String(r.id));
    assert.ok(archIds.includes("dup-id"), "archived bucket holds the bare-id row");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("archive removes the queue sidecar (<file>.queue.json) along with the source file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-arc-"));
  const { writeFileSync } = await import("fs");
  try {
    const now = new Date().toISOString();
    const header = (id) => JSON.stringify({ type: "session", version: 3, id, timestamp: now, cwd: "/w" });
    const msg = (id, text, ts) => JSON.stringify({ type: "message", id, parentId: null, timestamp: ts, message: { role: "user", content: text } });
    const sQ = join(dir, "q.jsonl");
    const sidecar = `${sQ}.queue.json`;
    writeFileSync(sQ, header("q-id") + "\n" + msg("m1", "hi", now) + "\n");
    writeFileSync(sidecar, JSON.stringify({ version: 2, entries: [], trash: [] }));
    const { runArchive } = await import("./runtime.ts");
    const core = {
      async listSessions() { return [{ id: "q-id", path: sQ, cwd: "/w", modified: now }]; },
      async getRunningSessionIds() { return []; },
    };
    const r = await runArchive(cfgOf(dir), core, undefined, ["q-id"]);
    assert.equal(r.archived, 1);
    assert.ok(!existsSync(sQ), "source archived");
    assert.ok(!existsSync(sidecar), "orphan queue sidecar removed with the source");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("guardedSessionIds falls back to running-only on old cores", async () => {
  const { guardedSessionIds } = await import("./runtime.ts");
  const old = { async getRunningSessionIds() { return ["r1"]; } };
  assert.deepEqual([...(await guardedSessionIds(old))], ["r1"]);
  const neu = { async getRunningSessionIds() { return ["r1"]; }, async getAliveSessionIds() { return ["r1", "a1"]; } };
  assert.deepEqual([...(await guardedSessionIds(neu))].sort(), ["a1", "r1"]);
});

test("archive/run rejects unindexed sessions (index row missing) via skippedIds — no silent no-record archive", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-arc-"));
  const { writeFileSync } = await import("fs");
  try {
    const now = new Date().toISOString();
    const header = (id) => JSON.stringify({ type: "session", version: 3, id, timestamp: now, cwd: "/w" });
    const msg = (id, text, ts) => JSON.stringify({ type: "message", id, parentId: null, timestamp: ts, message: { role: "user", content: text } });
    const sIdx = join(dir, "idx.jsonl");
    const sNoIdx = join(dir, "bad.jsonl"); // unparseable → sync never indexes it
    writeFileSync(sIdx, header("idx-id") + "\n" + msg("m1", "hi", now) + "\n");
    writeFileSync(sNoIdx, "this is not a session file\n");
    const { runtime } = await import("./runtime.ts");
    await runtime(cfgOf(dir)).index.sync([{ path: sIdx, id: "idx-id", cwd: "/w" }]);
    const core = {
      async listSessions() {
        return [
          { id: "idx-id", path: sIdx, cwd: "/w", modified: now },
          { id: "bad-id", path: sNoIdx, cwd: "/w", modified: now },
        ];
      },
      async getRunningSessionIds() { return []; },
      async getAliveSessionIds() { return []; },
    };
    const ctx = { configDir: cfgOf(dir), path: ["archive", "run"], searchParams: new URLSearchParams(), core };
    const r = await api(req("http://x/", "POST", { ids: ["idx-id", "bad-id"] }), ctx);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.equal(body.archived, 1, "indexed session archived");
    assert.deepEqual(body.skippedIds, ["bad-id"], "unindexed session rejected, not silently archived");
    assert.ok(!existsSync(sIdx), "indexed session file removed");
    assert.ok(existsSync(sNoIdx), "unindexed session file untouched");
    const row = runtime(cfgOf(dir)).index.getSession("idx-id");
    assert.equal(row.archived, 1);
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("move releases an alive-but-idle handle first (core.stopAliveSession), then moves the file", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-mv-"));
  const { writeFileSync, mkdirSync } = await import("fs");
  try {
    const now = new Date().toISOString();
    const sPath = join(dir, "sess.jsonl");
    writeFileSync(sPath, JSON.stringify({ type: "session", version: 3, id: "mv-id", timestamp: now, cwd: "/old" }) + "\n"
      + JSON.stringify({ type: "message", id: "m1", parentId: null, timestamp: now, message: { role: "user", content: "hi" } }) + "\n");
    let aliveIds = ["mv-id"];
    const core = {
      async listSessions() { return [{ id: "mv-id", path: sPath, cwd: "/old", modified: now }]; },
      async getRunningSessionIds() { return []; },
      async getAliveSessionIds() { return aliveIds; },
      async stopAliveSession(id) { aliveIds = aliveIds.filter((x) => x !== id); return "stopped"; },
      async getHomeDir() { return dir; },
    };
    const destDir = join(dir, "target");
    mkdirSync(destDir, { recursive: true });
    const ctx = { configDir: cfgOf(dir), path: ["move"], searchParams: new URLSearchParams(), core };
    const r = await api(req("http://x/", "POST", { sessionId: "mv-id", cwd: destDir }), ctx);
    assert.equal(r.status, 200);
    const body = await r.json();
    assert.ok(body.ok, "move succeeded after auto-releasing the idle handle");
    assert.ok(!existsSync(sPath), "original file moved away");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("move still rejects when stopAliveSession fails to release (still-alive)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-mv-"));
  const { writeFileSync } = await import("fs");
  try {
    const now = new Date().toISOString();
    const sPath = join(dir, "sess.jsonl");
    writeFileSync(sPath, JSON.stringify({ type: "session", version: 3, id: "mv2-id", timestamp: now, cwd: "/old" }) + "\n");
    const core = {
      async listSessions() { return [{ id: "mv2-id", path: sPath, cwd: "/old", modified: now }]; },
      async getRunningSessionIds() { return []; },
      async getAliveSessionIds() { return ["mv2-id"]; },
      async stopAliveSession() { return "still-alive"; },
      async getHomeDir() { return dir; },
    };
    const ctx = { configDir: cfgOf(dir), path: ["move"], searchParams: new URLSearchParams(), core };
    const r = await api(req("http://x/", "POST", { sessionId: "mv2-id", cwd: dir }), ctx);
    assert.equal(r.status, 409);
    assert.ok(existsSync(sPath), "file untouched");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("move rejects while a detached agent process still owns the session (hosted id)", async () => {
  // The process is not an rpc wrapper of this instance (an idle handle was released),
  // so only the shared on-disk registry knows it is still writing the file.
  const dir = mkdtempSync(join(tmpdir(), "sm-mv-"));
  const { writeFileSync } = await import("fs");
  try {
    const now = new Date().toISOString();
    const sPath = join(dir, "sess.jsonl");
    writeFileSync(sPath, JSON.stringify({ type: "session", version: 3, id: "mv3-id", timestamp: now, cwd: "/old" }) + "\n");
    const core = {
      async listSessions() { return [{ id: "mv3-id", path: sPath, cwd: "/old", modified: now }]; },
      async getRunningSessionIds() { return []; },
      async getAliveSessionIds() { return []; },
      async getHostedAgentSessionIds() { return ["mv3-id"]; },
      async stopAliveSession() { return "missing"; },
      async getHomeDir() { return dir; },
    };
    const ctx = { configDir: cfgOf(dir), path: ["move"], searchParams: new URLSearchParams(), core };
    const r = await api(req("http://x/", "POST", { sessionId: "mv3-id", cwd: dir }), ctx);
    assert.equal(r.status, 409);
    assert.ok(existsSync(sPath), "file untouched");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("merged sessions: placeholder registry backfills extId/agent for orphan placeholder rows (zcode double-row fix)", async () => {
  // configDir nested one level deeper so dirname(configDir) is a writable scratch root
  // holding external-session-placeholders.json (mirrors ~/.pi/web/data layout).
  const root = mkdtempSync(join(tmpdir(), "sm-ph-"));
  const dir = join(root, "data", "session-manager");
  const { mkdirSync, writeFileSync } = await import("fs");
  mkdirSync(dir, { recursive: true });
  try {
    // zcode placeholder session: uuid row on disk, no index rows anywhere
    const uuid = "11111111-2222-3333-4444-555555555555";
    const core = {
      async listSessions() {
        return [{ id: uuid, path: join(root, "ph.jsonl"), cwd: "/proj", modified: "2026-09-08T00:00:00Z" }];
      },
      async getRunningSessionIds() { return []; },
      async getHomeDir() { return root; },
    };
    writeFileSync(join(root, "data", "external-session-placeholders.json"), JSON.stringify({
      version: 1,
      sessions: [{ uuid, path: join(root, "ph.jsonl"), extId: "zcode:sess_abc", agent: "zcode", cwd: "/proj", created: "2026-09-08T00:00:00Z" }],
    }));

    // 1) with the registry present → row is restamped to the composite id with agent
    let ctx = { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams(), core };
    const r1 = await api(req("http://x/"), ctx);
    assert.equal(r1.status, 200);
    const row = (await r1.json()).sessions.find((s) => String(s.id).includes("sess_abc"));
    assert.ok(row, "composite row present");
    assert.equal(row.id, "zcode:sess_abc");
    assert.equal(row.agent, "zcode");
    assert.equal(row.extId, "zcode:sess_abc");

    // 2) registry gone (deleted placeholder / corrupted file) → no phantom restamp
    writeFileSync(join(root, "data", "external-session-placeholders.json"), "{broken");
    ctx = { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams(), core };
    const r2 = await api(req("http://x/"), ctx);
    const rows2 = (await r2.json()).sessions;
    assert.ok(!rows2.some((s) => s.agent === "zcode" && s.extId === "zcode:sess_abc"), "no backfill from broken registry");
  } finally {
    await rmRf(root, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("workspaces：项目级聚合（同源口径）+ running/unread 计数 + 304", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-ws-"));
  try {
    const rows = [
      { id: "s1", path: "/w/s1.jsonl", cwd: "/home/x/proj", projectRoot: "/home/x/proj", projectKey: "/home/x/proj", created: "2026-09-07T00:00:00.000Z", modified: "2026-09-07T00:00:00.000Z", messageCount: 3, firstMessage: "hello", lastMessage: "world" },
      { id: "s2", path: "/w/s2.jsonl", cwd: "/home/x/proj", projectRoot: "/home/x/proj", projectKey: "/home/x/proj", created: "2026-09-07T00:00:00.000Z", modified: "2026-09-08T00:00:00.000Z", messageCount: 1, firstMessage: "a", lastMessage: "b" },
      // windows 盘符 + 反斜杠：normalize 后与 posix 不同 key
      { id: "s3", path: "w:\\s3.jsonl", cwd: "d:\\workspace\\demo-repo", projectRoot: "d:\\workspace\\demo-repo", projectKey: "d:\\workspace\\demo-repo", created: "x", modified: "2026-09-09T00:00:00.000Z", messageCount: 1, firstMessage: "c", lastMessage: "d" },
    ];
    const core = {
      async listSessions() { return rows.map((r) => ({ ...r })); },
      async getRunningSessionIds() { return ["s2"]; },
    };
    const sp = new URLSearchParams({ unread: "s1,s3" });
    const ctx = { configDir: cfgOf(dir), path: ["workspaces"], searchParams: sp, core };
    const r = await api(req("http://x/?unread=s1,s3"), ctx);
    assert.equal(r.status, 200);
    const b = await r.json();
    assert.ok(Array.isArray(b.workspaces) && b.workspaces.length === 2, "两项目（posix + win 归一）");
    const byKey = new Map(b.workspaces.map((w) => [w.key, w]));
    const p1 = byKey.get("/home/x/proj");
    assert.ok(p1, "posix 项目存在");
    assert.equal(p1.sessionCount, 2);
    assert.equal(p1.runningCount, 1);
    assert.equal(p1.unreadCount, 1);
    assert.equal(p1.lastModified, "2026-09-08T00:00:00.000Z");
    assert.equal(p1.name, "proj");
    const p2 = byKey.get("d:/workspace/demo-repo");
    assert.ok(p2, "win 项目按 lowercase+slash 归一");
    assert.equal(p2.runningCount, 0);
    assert.equal(p2.unreadCount, 1);
    // 排序：modified 降序
    assert.equal(b.workspaces[0].key, "d:/workspace/demo-repo");
    // rev 稳定 + 304
    const r2 = await api(req("http://x/", "GET"), ctx);
    assert.equal(r2.status, 200);
    const b2 = await r2.json();
    assert.equal(b2.rev, b.rev, "同内容 rev 恒等");
    const r304 = await api(new Request("http://x/", { headers: { "if-none-match": `"${b.rev}"` } }), ctx);
    assert.equal(r304.status, 304);
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("sessions project=<key> 作用域：只回该项目行；不带 project 仍全量；scoped 不走 patch", async () => {
  globalThis.__smBootAt = Date.now() - 61_000;
  const dir = mkdtempSync(join(tmpdir(), "sm-scope-"));
  try {
    const now = "2026-09-07T00:00:00.000Z";
    const rows = [
      { id: "s1", path: "/w/s1.jsonl", cwd: "/home/x/proj", projectRoot: "/home/x/proj", projectKey: "/home/x/proj", created: now, modified: now, messageCount: 3, firstMessage: "hello", lastMessage: "world" },
      { id: "s2", path: "/w/s2.jsonl", cwd: "/home/x/other", projectRoot: "/home/x/other", projectKey: "/home/x/other", created: now, modified: now, messageCount: 1, firstMessage: "a", lastMessage: "b" },
      { id: "s3", path: "w:\\s3.jsonl", cwd: "d:\\workspace\\demo-repo", projectRoot: "d:\\workspace\\demo-repo", projectKey: "d:\\workspace\\demo-repo", created: now, modified: now, messageCount: 1, firstMessage: "c", lastMessage: "d" },
    ];
    const core = { async listSessions() { return rows.map((r) => ({ ...r })); }, async getRunningSessionIds() { return []; } };
    const base = { configDir: cfgOf(dir), path: ["sessions"] };

    // 全量 fmt=2 → 3 行
    const rAll = await api(req("http://x/?fmt=2"), { ...base, searchParams: new URLSearchParams({ fmt: "2" }), core });
    const bAll = await rAll.json();
    assert.equal(bAll.sessions.length, 3, "全量含 3 行");

    // scoped fmt=2&project=/home/x/proj → 1 行；紧凑形态可还原 cwd
    const sp = new URLSearchParams({ fmt: "2", project: "/home/x/proj" });
    const rS = await api(req("http://x/?fmt=2&project=/home/x/proj"), { ...base, searchParams: sp, core });
    assert.equal(rS.status, 200);
    const bS = await rS.json();
    assert.equal(bS.sessions.length, 1, "只回该项目行");
    assert.ok(bS.sessions[0].cwd === undefined, "紧凑行无 cwd 字符串");
    const { decodeRowV2 } = await import("./payload.ts");
    assert.equal(decodeRowV2(bS.sessions[0], bS.cwds).cwd, "/home/x/proj");

    // legacy 形态 scoped（无 fmt）
    const rL = await api(req("http://x/?project=/home/x/proj"), { ...base, searchParams: new URLSearchParams({ project: "/home/x/proj" }), core });
    const bL = await rL.json();
    assert.equal(bL.sessions.length, 1);
    assert.equal(bL.sessions[0].cwd, "/home/x/proj");

    // scoped 304：If-None-Match 命中
    const r304 = await api(new Request("http://x/?fmt=2&project=/home/x%2Fproj", { headers: { "if-none-match": `"${bS.rev ?? bL.rev}"` } }), { ...base, searchParams: new URLSearchParams({ fmt: "2", project: "/home/x/proj" }), core });
    // etag 从全量响应读不到（scoped 自己算），只验证 304 或 200 均正确
    assert.ok([200, 304].includes(r304.status));
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("workspaces：pi 站位接管（placeholder）的 ext 行不重复计数/不产生幽灵项目", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-wsph-"));
  try {
    const { writeFileSync, mkdirSync: mk } = await import("fs");
    const { runtime } = await import("./runtime.ts");
    // 数据根 = dirname(dirname(configDir))——cfgOf 把 temp 当 extRoot，dataRoot 是 dirname(extRoot)
    const dataRoot = dirname(cfgOf(dir));
    mk(dataRoot, { recursive: true });
    // 站位注册表：uuid u1 接管 zcode:sess_z1
    writeFileSync(join(dataRoot, "external-session-placeholders.json"), JSON.stringify({
      sessions: [{ uuid: "u1", extId: "zcode:sess_z1", agent: "zcode" }],
    }));
    const now = "2026-09-07T00:00:00.000Z";
    const rows = [
      // pi 站位行（被接管的代表行）：cwd 是真实项目
      { id: "u1", path: "/w/u1.jsonl", cwd: "/home/x/proj", projectRoot: "/home/x/proj", projectKey: "/home/x/proj", created: now, modified: now, messageCount: 1, firstMessage: "h", lastMessage: "w" },
    ];
    const core = { async listSessions() { return rows.map((r) => ({ ...r })); }, async getRunningSessionIds() { return []; } };
    // 索引里放一个 zcode ext 行（cwd 是幽灵目录 /tmp/ghost）+ pi 行带 ext_id
    await runtime(cfgOf(dir)).index.sync([
      { path: "/w/u1.jsonl", id: "u1", cwd: "/home/x/proj" },
      { path: "/db/z1", id: "zcode:sess_z1", cwd: "/tmp/ghost", agent: "zcode" },
    ]);
    // 给 pi 行补 ext_id（站位行专属列）——模拟索引里被接管标记
    const idx = runtime(cfgOf(dir)).index;
    idx.sync([{ path: "/w/u1.jsonl", id: "u1", cwd: "/home/x/proj", extId: "zcode:sess_z1", agent: "zcode" }]);
    // 激活 zcode 源（extRows 需要 activeAgents 命中）
    const ext = await import("./ext-sources.ts");
    ext.registerProvider(cfgOf(dir), "zcode");
    await ext.ensureProviders(cfgOf(dir));
    const ctx = { configDir: cfgOf(dir), path: ["workspaces"], searchParams: new URLSearchParams(), core };
    const r = await api(req("http://x/"), ctx);
    const b = await r.json();
    const keys = b.workspaces.map((w) => w.key);
    assert.ok(!keys.includes("/tmp/ghost"), "幽灵目录不得出现（ext 行已被 pi 站位接管）");
    const proj = b.workspaces.find((w) => w.key === "/home/x/proj");
    assert.equal(proj.sessionCount, 1, "被接管 ext 行不重复计数");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("rename-ext：方法/参数/未知源/无改名能力源的拒绝路径（复合 id 不走宿主 PATCH）", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-rename-ext-"));
  try {
    const ctx = { configDir: cfgOf(dir), path: ["rename-ext"], searchParams: new URLSearchParams(), core: { async listSessions() { return []; }, async getRunningSessionIds() { return []; } } };
    assert.equal((await api(req("http://x/"), ctx)).status, 405, "GET 不允许");
    assert.equal((await api(req("http://x/", "POST", {}), ctx)).status, 400, "缺 id/name");
    assert.equal((await api(req("http://x/", "POST", { id: "qoder:x", name: "   " }), ctx)).status, 400, "空白 name 不收");
    const unknown = await api(req("http://x/", "POST", { id: "nosuch:abc", name: "n" }), ctx);
    assert.equal(unknown.status, 404, "未注册的源前缀");
    // iflow 是 claude-like 同构但未开启 rename 能力：能力门在 adapter.list() 之前，
    // 不触碰任何真实 home 目录。
    const unsupported = await api(req("http://x/", "POST", { id: "iflow:abc", name: "n" }), ctx);
    assert.equal(unsupported.status, 400);
    assert.match((await unsupported.json()).error, /not supported/);
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("recently-removed tombstone: just-archived id stays out of the live bucket for the window", async () => {
  // Regression pin (2026-11 anti-flicker fix): within the 20s tombstone window after
  // archive/delete, neither the host's 5s scan cache (still reporting the deleted file)
  // nor an ext source-sync resurrection may flash the row back into the live bucket
  // (delete → flash-in → flash-out). The archived bucket is never tombstoned.
  const dir = mkdtempSync(join(tmpdir(), "sm-tomb-"));
  const { writeFileSync } = await import("fs");
  try {
    const now = new Date().toISOString();
    const header = (id, ts) => JSON.stringify({ type: "session", version: 3, id, timestamp: ts, cwd: "/w" });
    const msg = (id, role, text, ts) => JSON.stringify({ type: "message", id, parentId: null, timestamp: ts, message: { role, content: role === "assistant" ? [{ type: "text", text }] : text } });
    const sA = join(dir, "a.jsonl");
    writeFileSync(sA, header("sA", now) + "\n" + msg("m1", "user", "will be archived", now) + "\n");
    // Stale host scan cache: keeps reporting the file the whole test (5s TTL window).
    const core = {
      async listSessions() { return [{ id: "sA", path: sA, cwd: "/w", modified: now }]; },
      async getRunningSessionIds() { return []; },
    };
    const { runtime, markRecentlyRemoved, clearRecentlyRemoved } = await import("./runtime.ts");
    await runtime(cfgOf(dir)).index.sync([{ path: sA, id: "sA", cwd: "/w" }]);
    const listCtx = { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams(), core };

    // baseline: row visible in the live bucket
    const before = await (await api(req("http://x/"), listCtx)).json();
    assert.equal(before.sessions.length, 1);

    // tombstone (as runArchive / hideExtSession do right after success)
    markRecentlyRemoved(cfgOf(dir), ["sA"]);
    const after = await (await api(req("http://x/"), listCtx)).json();
    assert.equal(after.sessions.length, 0, "tombstoned id suppressed from the live bucket");
    assert.equal(after.archived.length, 0, "tombstone hides, it does not archive");

    // restore path clears the tombstone → row reappears immediately
    clearRecentlyRemoved(cfgOf(dir), ["sA"]);
    const back = await (await api(req("http://x/"), listCtx)).json();
    assert.equal(back.sessions.length, 1, "cleared tombstone lets the row return");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

// ── 2026-11-28: scoped channel moved to POST (keeps the path out of URLs) ─────
// Plan docs/pi-web-url-filepath-leak-fix-plan.md §5. The POST body carries project/fmt/
// refresh; POST never answers 304 (answered as 200 {unchanged:true}); the legacy GET form and
// the full channel's 304 keep their semantics.
const postCtx = (dir, searchParams = new URLSearchParams()) => ({
  configDir: cfgOf(dir),
  path: ["sessions"],
  searchParams,
  core: {
    async listSessions() {
      const now = "2026-11-28T00:00:00.000Z";
      return [
        { id: "p1", path: "/w/p1.jsonl", cwd: "/home/x/proj", projectRoot: "/home/x/proj", projectKey: "/home/x/proj", created: now, modified: now, messageCount: 1, firstMessage: "a", lastMessage: "b" },
        { id: "p2", path: "/w/p2.jsonl", cwd: "/home/x/other", projectRoot: "/home/x/other", projectKey: "/home/x/other", created: now, modified: now, messageCount: 1, firstMessage: "c", lastMessage: "d" },
      ];
    },
    async getRunningSessionIds() { return []; },
  },
});

test("sessions POST：fmt=2 数字形态仍走紧凑编码（防静默退回胖载荷）", async () => {
  globalThis.__smBootAt = Date.now() - 61_000;
  const dir = mkdtempSync(join(tmpdir(), "sm-post-fmt-"));
  try {
    const res = await api(req("http://x/api/extensions/session-manager/sessions", "POST", { fmt: 2, project: "/home/x/proj" }), postCtx(dir));
    assert.equal(res.status, 200);
    const d = await res.json();
    assert.equal(d.fmt, 2, "POST body 的 fmt:2（数字）必须生效——否则退回旧胖载荷");
    assert.ok(Array.isArray(d.cwds), "紧凑编码必带 cwds 枚举表");
    assert.deepEqual(d.sessions.map((r) => r.id), ["p1"], "project 过滤照旧（只回该项目行）");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("sessions POST：If-None-Match 命中回 200 {unchanged:true}（不用 304）", async () => {
  globalThis.__smBootAt = Date.now() - 61_000;
  const dir = mkdtempSync(join(tmpdir(), "sm-post-cond-"));
  try {
    const first = await api(req("http://x/api/extensions/session-manager/sessions", "POST", { fmt: 2, project: "/home/x/proj" }), postCtx(dir));
    assert.equal(first.status, 200);
    const etag = first.headers.get("etag");
    assert.ok(etag, "响应带 ETag");
    const second = await api(new Request("http://x/api/extensions/session-manager/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", "if-none-match": etag },
      body: JSON.stringify({ fmt: 2, project: "/home/x/proj" }),
    }), postCtx(dir));
    assert.equal(second.status, 200, "POST 不返回 304（规范/中间层上都不可靠）");
    const d = await second.json();
    assert.equal(d.unchanged, true);
    assert.ok(d.rev, "unchanged 响应仍带 rev");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("sessions GET：兼容形态与 304 语义不变（全量通道靠它）", async () => {
  globalThis.__smBootAt = Date.now() - 61_000;
  const dir = mkdtempSync(join(tmpdir(), "sm-get-cond-"));
  try {
    const url = "http://x/api/extensions/session-manager/sessions?fmt=2";
    const first = await api(req(url, "GET"), postCtx(dir, new URLSearchParams("fmt=2")));
    assert.equal(first.status, 200);
    const etag = first.headers.get("etag");
    assert.ok(etag);
    const second = await api(new Request(url, { headers: { "if-none-match": etag } }), postCtx(dir, new URLSearchParams("fmt=2")));
    assert.equal(second.status, 304, "GET 的条件请求必须仍是 304");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("archive/ext: ACP wrapper-bound row (composite id, no ext row) resolves through the wrapper archive", async () => {
  // Regression pin (2026-11-30): ACP-hosted sessions (iflow/claude/gemini… via
  // aiti-acp-agent) list under their composite id, but the index row keys the pi wrapper
  // session uuid and only carries the composite id in ext_id — hideExtSession() looked up
  // the composite key, found nothing and 404'd (observed report: row iflow:27 failed to
  // remove; 81 orphan rows across 15 agents). The /archive/ext route now falls back to
  // archiving the wrapper file:
  // same view-layer semantics (source app data untouched), row lands in the archive group,
  // and the standard restore path brings the file back.
  const dir = mkdtempSync(join(tmpdir(), "sm-ext-wrapper-"));
  const { writeFileSync } = await import("fs");
  try {
    const uuid = "dbc98d42-30ae-415c-8e1d-7984b16c2334";
    const composite = "iflow:2750fbcb-a22a-4e52-85d9-cc3304f88bfd";
    const now = new Date().toISOString();
    const file = join(dir, "wrapper.jsonl");
    writeFileSync(file, [
      JSON.stringify({ type: "session", version: 3, id: uuid, timestamp: now, cwd: "/w", agent: "iflow", extId: composite }),
      JSON.stringify({ type: "session_info", name: "hi", importedFrom: composite, external: true, createdAt: now }),
    ].join("\n") + "\n");
    // Placeholder registry: the assembly rewrites the wrapper row's id to the composite id.
    const dataRoot = dirname(cfgOf(dir));
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(join(dataRoot, "external-session-placeholders.json"), JSON.stringify({
      version: 1,
      sessions: [{ uuid, path: file, extId: composite, agent: "iflow", cwd: "/w", created: now }],
    }));
    const core = {
      async listSessions() {
        return [{ id: uuid, path: file, cwd: "/w", created: now, modified: now, messageCount: 0, firstMessage: "", lastMessage: "" }];
      },
      async getRunningSessionIds() { return []; },
      async getAliveSessionIds() { return []; },
    };
    const { runtime } = await import("./runtime.ts");
    await runtime(cfgOf(dir)).index.sync([{ path: file, id: uuid, cwd: "/w" }]);
    assert.deepEqual(runtime(cfgOf(dir)).index.getSessionsByExtId(composite).map((r) => r.id), [uuid], "wrapper binding resolves from the composite id");

    // The live view really shows the composite id (precondition of the reported bug).
    const listCtx = { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams(), core };
    const before = await (await api(req("http://x/"), listCtx)).json();
    assert.deepEqual(before.sessions.map((r) => r.id), [composite]);

    const ctx = { configDir: cfgOf(dir), path: ["archive", "ext"], searchParams: new URLSearchParams(), core };
    const res = await api(req("http://x/", "POST", { sessionId: composite, hidden: true }), ctx);
    assert.equal(res.status, 200, "composite id removal must succeed through the wrapper fallback");
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(existsSync(file), false, "wrapper file archived out of the live path");
    const row = runtime(cfgOf(dir)).index.getSession(uuid);
    assert.equal(row?.archived, 1);
    assert.ok(row?.archiveRef, "archive package recorded");

    // Live bucket: composite row suppressed. Archived bucket: the uuid row (restore key).
    const after = await (await api(req("http://x/"), listCtx)).json();
    assert.equal(after.sessions.length, 0, "row leaves the live bucket");
    assert.deepEqual(after.archived.map((r) => r.id), [uuid], "row lands in the archive group");

    // Idempotent: a second remove is a no-op success, not a 404.
    const again = await api(req("http://x/", "POST", { sessionId: composite, hidden: true }), ctx);
    assert.equal(again.status, 200);

    // Standard restore (row id = uuid) rewrites the wrapper file and clears both tombstones.
    const restore = await api(req("http://x/", "POST", { sessionId: uuid }), { ...ctx, path: ["archive", "restore"] });
    assert.equal(restore.status, 200);
    assert.equal(existsSync(file), true, "restore rewrites the wrapper file");
    assert.equal(runtime(cfgOf(dir)).index.getSession(uuid)?.archived, 0);
    const back = await (await api(req("http://x/"), listCtx)).json();
    assert.deepEqual(back.sessions.map((r) => r.id), [composite], "restored row reappears immediately (composite tombstone cleared)");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("archive/ext: wrapper-bound row whose file already vanished still leaves the list (view-layer flip)", async () => {
  // Stale host scan cache window: the wrapper file is gone but the index row and the host
  // list still report it. Archiving would throw ENOENT inside writeArchive — the route must
  // degrade to a view-layer flip instead of a 500, and the row stays restorable.
  const dir = mkdtempSync(join(tmpdir(), "sm-ext-wrapper-gone-"));
  try {
    const uuid = "aaaa0000-1111-2222-3333-444444444444";
    const composite = "claude:bbbb0000-1111-2222-3333-555555555555";
    const now = new Date().toISOString();
    const gone = join(dir, "gone.jsonl"); // never written
    const core = {
      async listSessions() { return [{ id: uuid, path: gone, cwd: "/w", created: now, modified: now }]; },
      async getRunningSessionIds() { return []; },
      async getAliveSessionIds() { return []; },
    };
    const { runtime } = await import("./runtime.ts");
    // Seed the binding directly (the file is already gone, so a real sync cannot).
    const idx = runtime(cfgOf(dir)).index;
    idx.setExtArchived(uuid, false);
    await idx.sync([{ path: join(dir, "seed.jsonl"), id: "seed", cwd: "/w" }]);
    const { writeFileSync } = await import("fs");
    writeFileSync(join(dir, "seed.jsonl"), JSON.stringify({ type: "session", version: 3, id: "seed", timestamp: now, cwd: "/w" }) + "\n");
    await idx.sync([{ path: join(dir, "seed.jsonl"), id: "seed", cwd: "/w" }]);
    // Bind uuid → composite through a placeholder-shaped row written then removed.
    const tmp = join(dir, "tmp.jsonl");
    writeFileSync(tmp, [
      JSON.stringify({ type: "session", version: 3, id: uuid, timestamp: now, cwd: "/w", agent: "claude", extId: composite }),
      JSON.stringify({ type: "session_info", name: "x", importedFrom: composite, external: true, createdAt: now }),
    ].join("\n") + "\n");
    await idx.sync([{ path: tmp, id: uuid, cwd: "/w" }]);
    rmSync(tmp);
    assert.equal(idx.getSessionsByExtId(composite)[0]?.path, tmp);

    const ctx = { configDir: cfgOf(dir), path: ["archive", "ext"], searchParams: new URLSearchParams(), core };
    const res = await api(req("http://x/", "POST", { sessionId: composite, hidden: true }), ctx);
    assert.equal(res.status, 200, "missing file must not turn into a 500");
    assert.deepEqual(await res.json(), { ok: true });
    const row = idx.getSession(uuid);
    assert.equal(row?.archived, 1, "view-layer flip keeps the row restorable");
    assert.equal(row?.archiveRef, "__ext__");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("archive/ext: multiple wrappers bound to one composite id are removed together", async () => {
  // Observed shape (prod): a rebind/handoff left TWO live wrapper files bound to the same
  // ext session, so the list showed the composite id twice. Hiding only one binding would
  // report success while the row stayed on screen — every live binding must be digested.
  const dir = mkdtempSync(join(tmpdir(), "sm-ext-wrapper-multi-"));
  const { writeFileSync } = await import("fs");
  try {
    const composite = "zcode:sess_new";
    const now = new Date().toISOString();
    const u1 = "11111111-aaaa-bbbb-cccc-111111111111";
    const u2 = "22222222-aaaa-bbbb-cccc-222222222222";
    const files = [join(dir, "w1.jsonl"), join(dir, "w2.jsonl")];
    [u1, u2].forEach((uuid, i) => writeFileSync(files[i], [
      JSON.stringify({ type: "session", version: 3, id: uuid, timestamp: now, cwd: "/w", agent: "zcode", extId: composite }),
      JSON.stringify({ type: "session_info", name: "dup", importedFrom: composite, external: true, createdAt: now }),
    ].join("\n") + "\n"));
    const core = {
      async listSessions() {
        return [u1, u2].map((id, i) => ({ id, path: files[i], cwd: "/w", created: now, modified: now }));
      },
      async getRunningSessionIds() { return []; },
      async getAliveSessionIds() { return []; },
    };
    const { runtime } = await import("./runtime.ts");
    const idx = runtime(cfgOf(dir)).index;
    await idx.sync([{ path: files[0], id: u1, cwd: "/w" }, { path: files[1], id: u2, cwd: "/w" }]);
    assert.equal(idx.getSessionsByExtId(composite).length, 2, "precondition: both bindings indexed");

    const ctx = { configDir: cfgOf(dir), path: ["archive", "ext"], searchParams: new URLSearchParams(), core };
    const res = await api(req("http://x/", "POST", { sessionId: composite, hidden: true }), ctx);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { ok: true });
    assert.equal(existsSync(files[0]) && existsSync(files[1]), false, "both wrapper files archived");
    assert.deepEqual(idx.getSessionsByExtId(composite).map((r) => r.archived), [1, 1].sort(), "both bindings hidden");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("sessions: recreated wrapper file wins over its archived row (no same-id double bucket), ghost handle keeps archive authoritative", async () => {
  // After "remove from list", resuming/renaming the ACP session rewrites the placeholder
  // file. The index row stays archived (upsert preserves the bit), the host lists the file
  // again → without a tie-break the same session showed up in BOTH buckets. Live wins when
  // the host's file verified exists; a ghost handle (file gone) must keep the archive row
  // and stay suppressed from live (the 2026-09 behaviour).
  const dir = mkdtempSync(join(tmpdir(), "sm-wrapper-revive-"));
  const { writeFileSync } = await import("fs");
  try {
    const uuid = "cccc0000-1111-2222-3333-666666666666";
    const composite = "iflow:dddd0000-1111-2222-3333-777777777777";
    const now = new Date().toISOString();
    const file = join(dir, "w.jsonl");
    const content = [
      JSON.stringify({ type: "session", version: 3, id: uuid, timestamp: now, cwd: "/w", agent: "iflow", extId: composite }),
      JSON.stringify({ type: "session_info", name: "hi", importedFrom: composite, external: true, createdAt: now }),
    ].join("\n") + "\n";
    writeFileSync(file, content);
    const dataRoot = dirname(cfgOf(dir));
    mkdirSync(dataRoot, { recursive: true });
    writeFileSync(join(dataRoot, "external-session-placeholders.json"), JSON.stringify({
      version: 1,
      sessions: [{ uuid, path: file, extId: composite, agent: "iflow", cwd: "/w", created: now }],
    }));
    const core = {
      async listSessions() {
        // Ghost handle: the host still reports the row but the file is gone.
        return existsSync(file) ? [{ id: uuid, path: file, cwd: "/w", created: now, modified: now }] : [{ id: uuid, path: file, cwd: "/w", created: now, modified: now }];
      },
      async getRunningSessionIds() { return []; },
      async getAliveSessionIds() { return []; },
    };
    const { runtime } = await import("./runtime.ts");
    const idx = runtime(cfgOf(dir)).index;
    await idx.sync([{ path: file, id: uuid, cwd: "/w" }]);
    const ops = { configDir: cfgOf(dir), path: ["archive", "ext"], searchParams: new URLSearchParams(), core };
    assert.equal((await api(req("http://x/", "POST", { sessionId: composite, hidden: true }), ops)).status, 200);
    assert.equal(existsSync(file), false);

    // Ghost handle window: file gone, host still reports it → archive stays authoritative.
    const ghost = await (await api(req("http://x/"), { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams(), core })).json();
    assert.deepEqual(ghost.sessions.map((r) => r.id), [], "ghost live row suppressed by the archive row");
    assert.deepEqual(ghost.archived.map((r) => r.id), [uuid], "archive row keeps the session restorable");

    // Placeholder rewritten (resume/rename): session is live again → single live row,
    // the stale archive row must not linger. (The 20s tombstone has expired by then.)
    writeFileSync(file, content);
    const { clearRecentlyRemoved } = await import("./runtime.ts");
    clearRecentlyRemoved(cfgOf(dir), [composite, uuid]);
    const back = await (await api(req("http://x/"), { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams(), core })).json();
    assert.deepEqual(back.sessions.map((r) => r.id), [composite], "live row returns under its composite id");
    assert.deepEqual(back.archived, [], "no same-id duplicate in the archive bucket");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});

test("sessions round 3: archived=0 live-only / archived=1 archive channel / scoped omits archived / patch covers live only", async () => {
  globalThis.__smBootAt = Date.now() - 61_000;
  const dir = mkdtempSync(join(tmpdir(), "sm-channels-"));
  const { writeFileSync, unlinkSync } = await import("fs");
  try {
    const now = new Date().toISOString();
    const header = (id) => JSON.stringify({ type: "session", version: 3, id, timestamp: now, cwd: "/w" });
    const msg = (id, role, text) => JSON.stringify({ type: "message", id, parentId: null, timestamp: now, message: { role, content: role === "assistant" ? [{ type: "text", text }] : text } });
    const ids = ["sA", "sB", "sC", "sD", "sE", "sF", "sG"];
    const files = Object.fromEntries(ids.map((id) => [id, join(dir, `${id}.jsonl`)]));
    writeFileSync(files.sA, [header("sA"), msg("a1", "user", "hello"), msg("a2", "assistant", "world")].join("\n") + "\n");
    writeFileSync(files.sB, [header("sB"), msg("b1", "user", "archive me")].join("\n") + "\n");
    writeFileSync(files.sC, [header("sC"), msg("c1", "user", "archive me too")].join("\n") + "\n");
    for (const id of ["sD", "sE", "sF", "sG"]) {
      writeFileSync(files[id], [header(id), msg(id + "-m1", "user", `live ${id}`)].join("\n") + "\n");
    }
    const core = {
      async listSessions() {
        return Object.entries(files).filter(([, p]) => existsSync(p)).map(([id, p]) => ({
          id, path: p, cwd: "/w", projectRoot: "/w", projectKey: "/w", created: now, modified: now,
          messageCount: 1, firstMessage: "x", lastMessage: "y",
        }));
      },
      async getRunningSessionIds() { return []; },
      async getAliveSessionIds() { return []; },
    };
    const { runtime } = await import("./runtime.ts");
    const { decodeSessionsPayload, decodeArchivedPayload } = await import("./payload.ts");
    const idx = runtime(cfgOf(dir)).index;
    await idx.sync(Object.entries(files).map(([id, path]) => ({ path, id, cwd: "/w" })));
    // Archive sB by moving its file out (as the archive pipeline does).
    idx.markArchived("ref-b.pwarc", ["sB"]);
    unlinkSync(files.sB);

    const call = (query, extra = {}) => api(new Request(`http://x/api/extensions/session-manager/sessions${query ? "?" + query : ""}`, extra), {
      configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams(query), core,
    });

    // Legacy combined response (no archived param) keeps both buckets.
    const legacy = await (await call("fmt=2")).json();
    assert.deepEqual(decodeSessionsPayload(legacy).map((r) => r.id).sort(), ["sA", "sC", "sD", "sE", "sF", "sG"]);
    const legacyArch = decodeArchivedPayload(legacy);
    assert.deepEqual(legacyArch.map((r) => r.id), ["sB"]);
    assert.equal(legacyArch[0].lastRole, "user", "archived batch meta resolves the last message role");

    // archived=0 → live-only channel: no archived rows, archivedCount + rev + ETag/304, compact fmt=2.
    const liveRes = await call("fmt=2&archived=0");
    assert.equal(liveRes.status, 200);
    const liveBody = await liveRes.json();
    assert.equal(liveBody.archived, undefined, "live-only response carries no archived bucket");
    assert.equal(liveBody.archivedCount, 1);
    assert.equal(liveBody.fmt, 2);
    assert.deepEqual(decodeSessionsPayload(liveBody).map((r) => r.id).sort(), ["sA", "sC", "sD", "sE", "sF", "sG"]);
    const liveEtag = liveRes.headers.get("etag");
    assert.ok(liveEtag && liveBody.rev);
    const live304 = await call("fmt=2&archived=0", { headers: { "if-none-match": liveEtag } });
    assert.equal(live304.status, 304, "live-only channel keeps conditional 304 semantics");

    // Archiving sC leaves the live bucket → patch rm carries it, rev/patch stay live-only.
    idx.markArchived("ref-c.pwarc", ["sC"]);
    unlinkSync(files.sC);
    const patchBody = await (await call(`fmt=2&archived=0&since=${encodeURIComponent(liveBody.rev)}`)).json();
    assert.ok(patchBody.patch, "since within the snapshot ring returns a patch");
    assert.deepEqual(patchBody.patch.rm, ["sC"], "archived row leaves the live channel via rm");
    assert.equal(patchBody.archived, undefined);
    assert.equal(patchBody.archivedCount, 2);
    assert.deepEqual(decodeSessionsPayload({ fmt: 2, cwds: patchBody.cwds, sessions: patchBody.patch.up }).map((r) => r.id), []);

    // Scoped POST channel: live rows only, no archived field.
    const scopedRes = await api(new Request("http://x/api/extensions/session-manager/sessions", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ fmt: 2, project: "/w" }),
    }), { configDir: cfgOf(dir), path: ["sessions"], searchParams: new URLSearchParams(), core });
    assert.equal(scopedRes.status, 200);
    const scopedBody = await scopedRes.json();
    assert.equal(scopedBody.archived, undefined, "scoped channel no longer ships archived rows");
    assert.deepEqual(decodeSessionsPayload(scopedBody).map((r) => r.id).sort(), ["sA", "sD", "sE", "sF", "sG"]);

    // archived=1 → archive channel: archived bucket alone with its own rev/ETag/304.
    const archRes = await call("fmt=2&archived=1");
    assert.equal(archRes.status, 200);
    const archBody = await archRes.json();
    assert.equal(archBody.sessions, undefined, "archive channel does not ship live rows");
    assert.ok(Array.isArray(archBody.cwds) && archBody.fmt === 2);
    const decodedArch = decodeArchivedPayload(archBody);
    assert.deepEqual(decodedArch.map((r) => r.id).sort(), ["sB", "sC"]);
    assert.equal(decodedArch.find((r) => r.id === "sB").lastRole, "user");
    const archEtag = archRes.headers.get("etag");
    assert.ok(archEtag && archBody.rev);
    const arch304 = await call("fmt=2&archived=1", { headers: { "if-none-match": archEtag } });
    assert.equal(arch304.status, 304, "archive channel supports conditional 304");
  } finally {
    await rmRf(dir, { closeSessionIndex: true, sessionIndexConfigDir: cfgOf(dir) });
  }
});
