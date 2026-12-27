/**
 * session-manager Phase 2 tests: file parser, FTS5 index, .pwarc archive.
 * Run: node --experimental-strip-types --test ~/.pi/web/extensions/session-manager/lib/phase2.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtempSync, mkdirSync, writeFileSync, appendFileSync, rmSync, existsSync, readFileSync, statSync, unlinkSync, utimesSync, renameSync } from "fs";
import { tmpdir } from "os";
import { join, basename } from "path";

/** 三目录对称（2026-09-13）：宿主注入的 configDir = <extRoot>/config；测试里的 temp 目录即 extRoot。 */
function cfgOf(root) {
  const c = join(root, "config");
  mkdirSync(c, { recursive: true });
  return c;
}

const { parseSessionFile } = await import("./session-file.ts");
const { openSessionIndex } = await import("./session-index.ts");
const {
  collectCandidates, writeArchive, readArchiveManifest, findEntry, extractToCache,
  clearCache, deleteOriginals, packageNameFor, removeFromArchive, restoreFromArchive,
  cachedExtractPath, extractToCacheAsync,
} = await import("./session-archive.ts");

function makeSessionRaw(id, cwd, ts, messages) {
  const lines = [JSON.stringify({ type: "session", version: 3, id, timestamp: ts, cwd })];
  for (const m of messages) lines.push(JSON.stringify(m));
  return lines.join("\n") + "\n";
}

function userMsg(id, ts, text) { return { type: "message", id, parentId: null, timestamp: ts, message: { role: "user", content: text } }; }
function asstMsg(id, ts, text, model = "m1") { return { type: "message", id, parentId: null, timestamp: ts, message: { role: "assistant", content: [{ type: "text", text }], model, provider: "p1" } }; }
function toolMsg(id, ts, text) { return { type: "message", id, parentId: null, timestamp: ts, message: { role: "toolResult", toolCallId: "tc", content: [{ type: "text", text }] } }; }

test("parseSessionFile: meta + messages mirror SDK semantics", () => {
  const raw = makeSessionRaw("s1", "/work", "2026-01-01T00:00:00.000Z", [
    userMsg("m1", "2026-01-01T00:00:01.000Z", "hello 中文"),
    asstMsg("m2", "2026-01-01T00:00:02.000Z", "hi back"),
    toolMsg("m3", "2026-01-01T00:00:03.000Z", "tool output"),
    { type: "session_info", id: "e", parentId: null, timestamp: "2026-01-01T00:00:04.000Z", name: "  我的会话  " },
  ]);
  const parsed = parseSessionFile("/tmp/f.jsonl", raw);
  assert.ok(parsed);
  assert.equal(parsed.meta.id, "s1");
  assert.equal(parsed.meta.name, "我的会话"); // trimmed
  assert.equal(parsed.meta.messageCount, 3); // all message entries
  assert.equal(parsed.meta.firstMessage, "hello 中文");
  assert.equal(parsed.meta.modified, "2026-01-01T00:00:02.000Z"); // assistant activity, toolResult excluded
  assert.equal(parsed.messages.length, 3);
  assert.equal(parsed.messages[1].model, "m1");
  assert.equal(parsed.messages[2].role, "toolResult");

  assert.equal(parseSessionFile("/x", "not json\n"), null);
});

test("parseSessionFile: toolCall-only assistant turns get a searchable fallback text", () => {
  const raw = makeSessionRaw("s1", "/work", "2026-01-01T00:00:00.000Z", [
    userMsg("m1", "2026-01-01T00:00:01.000Z", "do it"),
    { type: "message", id: "m2", parentId: null, timestamp: "2026-01-01T00:00:02.000Z", message: {
      role: "assistant", model: "m1",
      content: [
        { type: "toolCall", id: "c1", name: "bash", arguments: { command: "ls -la" } },
      ],
    } },
  ]);
  const parsed = parseSessionFile("/tmp/f.jsonl", raw);
  assert.ok(parsed);
  // toolCall-only assistant message is no longer dropped
  assert.equal(parsed.messages.length, 2);
  assert.match(parsed.messages[1].text, /bash/);
  assert.match(parsed.messages[1].text, /ls -la/);
  // messageCount matches what's actually indexed
  assert.equal(parsed.meta.messageCount, parsed.messages.length);
});

test("parseSessionFile: headerless (truncated) session still parses via filename fallback", () => {
  // first line is a message, no session header — pi crashed mid-write
  const raw = [
    JSON.stringify(userMsg("m1", "2026-01-01T00:00:01.000Z", "orphan message")),
  ].join("\n") + "\n";
  const p = parseSessionFile(
    "/home/pi/.pi/agent/sessions/--home-wind-workspace-demo-repo--/2026-01-01T00-00-00-000Z_019fc755-5be7-7dff-9652-3437fce129bb.jsonl",
    raw,
  );
  assert.ok(p, "headerless file should still parse");
  assert.equal(p.meta.id, "019fc755-5be7-7dff-9652-3437fce129bb");
  assert.equal(p.messages.length, 1);
  assert.equal(p.meta.messageCount, 1);
});

test("session-index: incremental sync + FTS5 search (live)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-idx-"));
  try {
    const dbPath = join(dir, "index.sqlite");
    const index = openSessionIndex(dbPath);
    const f1 = join(dir, "a.jsonl");
    writeFileSync(f1, makeSessionRaw("s1", "/work", "2026-01-01T00:00:00.000Z", [
      userMsg("m1", "2026-01-01T00:00:01.000Z", "修复了登录页面的崩溃问题"),
      asstMsg("m2", "2026-01-01T00:00:02.000Z", "done"),
    ]));
    const f2 = join(dir, "b.jsonl");
    writeFileSync(f2, makeSessionRaw("s2", "/work", "2026-01-02T00:00:00.000Z", [
      userMsg("m1", "2026-01-02T00:00:01.000Z", "database connection test"),
    ]));

    const r1 = await index.sync([{ path: f1, id: "s1", cwd: "/work" }, { path: f2, id: "s2", cwd: "/work" }]);
    assert.equal(r1.indexed, 2);

    // FTS5 Chinese (≥3 chars)
    const zh = index.search("登录页面", 10);
    assert.equal(zh.length, 1);
    assert.equal(zh[0].sessionId, "s1");
    assert.ok(zh[0].text.includes("登录页面"));
    // hit carries the session's message count (panel search view "N msgs")
    assert.equal(zh[0].messageCount, 2);

    // English
    const en = index.search("database", 10);
    assert.equal(en.length, 1);
    assert.equal(en[0].sessionId, "s2");

    // 2-char LIKE fallback
    const two = index.search("修复", 10);
    assert.equal(two.length, 1);

    // second sync is a no-op (unchanged)
    const r2 = await index.sync([{ path: f1, id: "s1", cwd: "/work" }, { path: f2, id: "s2", cwd: "/work" }]);
    assert.equal(r2.indexed, 0);

    // changed file re-indexed（mtime 拨老过静默窗：活跃写入期 sync 会跳过，
    // 静默后才收敛——生产防高频全量重索引阻塞事件循环）
    appendFileSync(f1, JSON.stringify(userMsg("m3", "2026-01-01T00:00:09.000Z", "新增的消息内容 abc")) + "\n");
    utimesSync(f1, new Date(Date.now() - 61_000), new Date(Date.now() - 61_000));
    const r3 = await index.sync([{ path: f1, id: "s1", cwd: "/work" }, { path: f2, id: "s2", cwd: "/work" }]);
    assert.equal(r3.indexed, 1);
    assert.equal(index.search("abc", 10).length, 1);
    assert.equal(index.search("abc", 10)[0].messageCount, 3, "count tracks the re-indexed file");

    index.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session-index: watermark self-heal — path migration cycle drops the row, stale watermark must not skip reindex", async () => {
  // 2026-11-30 incident replay (1617 sessions deadlocked, archive refused with
  // "unindexed"): file migrates old-path -> new-path -> back; each hop re-syncs,
  // sessions.path ends pointing at the vanished path while the watermark on the
  // live path still matches mtime/size -> GC drops the row -> the unchanged fast
  // path skips the file forever. The guard re-parses when the row is missing.
  const dir = mkdtempSync(join(tmpdir(), "sm-heal-"));
  try {
    const index = openSessionIndex(join(dir, "index.sqlite"));
    const oldDir = join(dir, "old"); const newDir = join(dir, "new");
    mkdirSync(oldDir); mkdirSync(newDir);
    const fOld = join(oldDir, "a.jsonl"); const fNew = join(newDir, "a.jsonl");
    const raw = makeSessionRaw("s1", "/work", "2026-01-01T00:00:00.000Z", [
      userMsg("m1", "2026-01-01T00:00:01.000Z", "迁移自愈验证 hello"),
      asstMsg("m2", "2026-01-01T00:00:02.000Z", "done"),
    ]);
    writeFileSync(fOld, raw);
    // round 1: indexed at the old path (mtime pinned old — never hits the quiet window)
    utimesSync(fOld, new Date(Date.now() - 61_000), new Date(Date.now() - 61_000));
    await index.sync([{ path: fOld, id: "s1", cwd: "/work" }]);
    assert.ok(index.getSession("s1"));
    // round 2 (migration window): file lives at the new path now — sessions.path flips
    // to it, the old-path watermark stays behind (stale but harmless so far)
    renameSync(fOld, fNew);
    await index.sync([{ path: fNew, id: "s1", cwd: "/work" }]);
    assert.ok(index.getSession("s1"));
    // round 3 (migrated back): file at the old path again, content unchanged ->
    // old watermark matches -> unchanged skip; GC sees sessions.path (new) gone ->
    // drops the row (and, with the fix, its watermark too). Pre-fix this is the
    // deadlock: row gone, old-path watermark intact and matching forever.
    renameSync(fNew, fOld);
    await index.sync([{ path: fOld, id: "s1", cwd: "/work" }]);
    assert.equal(index.getSession("s1"), undefined, "GC dropped the row (deadlock state)");
    // round 4: same input again — the self-heal guard must NOT take the unchanged
    // fast path (watermark matches but the row is gone) and must rebuild it.
    const r4 = await index.sync([{ path: fOld, id: "s1", cwd: "/work" }]);
    assert.equal(r4.indexed, 1, "row missing -> re-parsed despite matching watermark");
    const row = index.getSession("s1");
    assert.ok(row, "row rebuilt");
    assert.equal(row.path, fOld);
    assert.ok(index.search("迁移自愈", 10).some((h) => h.sessionId === "s1"), "FTS rebuilt");
    // round 5: steady state — back to a no-op
    const r5 = await index.sync([{ path: fOld, id: "s1", cwd: "/work" }]);
    assert.equal(r5.indexed, 0);
    index.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session-index: refreshExtTimestamps 只前进 modified/name，不动消息内容", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-idx-"));
  try {
    const index = openSessionIndex(join(dir, "index.sqlite"));
    const agent = "zcode";
    const sid = "sess_x";
    const id = `${agent}:${sid}`;
    index.upsertExtParsed(agent, sid, "/tmp/x.db#session:sess_x", {
      meta: {
        path: "/tmp/x.db#session:sess_x", id: sid, cwd: "/work", name: "旧标题",
        created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:00.000Z",
        messageCount: 1, firstMessage: "hi", lastMessage: "hi",
      },
      messages: [{ entryId: "1", role: "user", ts: null, model: undefined, provider: undefined, toolName: undefined, text: "hi" }],
    });
    // 未前进（time < 现有 modified）→ 不写
    assert.equal(index.refreshExtTimestamps(agent, [{ sid, timeUpdatedMs: Date.parse("2026-01-01T00:00:00.000Z") - 1000 }]), 0);
    // 前进 → 只改 modified/name，消息内容保持
    const newer = Date.parse("2026-01-02T00:00:00.000Z");
    assert.equal(index.refreshExtTimestamps(agent, [{ sid, timeUpdatedMs: newer, title: "新标题" }]), 1);
    const row = index.getSession(id);
    assert.equal(row.modified, "2026-01-02T00:00:00.000Z");
    assert.equal(row.name, "新标题");
    assert.equal(row.messageCount, 1, "message_count 不被 touch");
    assert.equal(row.lastMessage, "hi", "last_message 不被 touch");
    // 未入索引的行 → 跳过
    assert.equal(index.refreshExtTimestamps(agent, [{ sid: "sess_noexist", timeUpdatedMs: newer }]), 0);
    index.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session-index: lastUserMessageText 取最后一条用户消息", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-idx-lastuser-"));
  try {
    const index = openSessionIndex(join(dir, "index.sqlite"));
    index.upsertExtParsed("zcode", "sess_u", "/tmp/x.db#session:sess_u", {
      meta: {
        path: "/tmp/x.db#session:sess_u", id: "sess_u", cwd: "/work",
        created: "2026-01-01T00:00:00.000Z", modified: "2026-01-01T00:00:04.000Z",
        messageCount: 4, firstMessage: "first question", lastMessage: "final answer",
      },
      messages: [
        { entryId: "1", role: "user", ts: null, model: undefined, provider: undefined, toolName: undefined, text: "first question" },
        { entryId: "2", role: "assistant", ts: null, model: "m1", provider: "p1", toolName: undefined, text: "final answer" },
        { entryId: "3", role: "user", ts: null, model: undefined, provider: undefined, toolName: undefined, text: "newer question" },
        { entryId: "4", role: "assistant", ts: null, model: "m1", provider: "p1", toolName: undefined, text: "final answer" },
      ],
    });
    assert.equal(index.lastUserMessageText("zcode:sess_u"), "newer question");
    assert.equal(index.lastUserMessageText("unknown"), "");
    index.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session-index: archived sessions survive live-file removal", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-idx-"));
  try {
    const index = openSessionIndex(join(dir, "index.sqlite"));
    const f = join(dir, "a.jsonl");
    writeFileSync(f, makeSessionRaw("s1", "/work", "2026-01-01T00:00:00.000Z", [
      userMsg("m1", "2026-01-01T00:00:01.000Z", "archived content word"),
    ]));
    await index.sync([{ path: f, id: "s1", cwd: "/work" }]);
    index.markArchived("pkg.pwarc", ["s1"]);
    rmSync(f); // original deleted by the archive pipeline

    // sync with the file gone — archived row must survive
    await index.sync([]);
    const row = index.getSession("s1");
    assert.ok(row);
    assert.equal(row.archived, 1);
    assert.equal(row.archiveRef, "pkg.pwarc");
    assert.equal(index.search("archived", 10).length, 1); // still searchable

    // non-archived removal drops the row
    const f2 = join(dir, "b.jsonl");
    writeFileSync(f2, makeSessionRaw("s2", "/work", "2026-01-02T00:00:00.000Z", [userMsg("m1", "2026-01-02T00:00:01.000Z", "temp")]));
    await index.sync([{ path: f2, id: "s2", cwd: "/work" }]);
    rmSync(f2);
    await index.sync([]);
    assert.equal(index.getSession("s2"), undefined);

    index.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session-index: stale watermark with a missing sessions row self-heals on the next sync", async () => {
  // The 2026-11-30 incident: path migration left a files watermark on a live file
  // whose sessions row had been GC'd. mtime/size still matched, so the unchanged
  // fast path skipped the file forever (1617 sessions unsearchable / unarchivable).
  const dir = mkdtempSync(join(tmpdir(), "sm-idx-heal-"));
  try {
    const index = openSessionIndex(join(dir, "index.sqlite"));
    const f = join(dir, "a.jsonl");
    writeFileSync(f, makeSessionRaw("s1", "/work", "2026-01-01T00:00:00.000Z", [
      userMsg("m1", "2026-01-01T00:00:01.000Z", "watermark selfheal keyword"),
    ]));
    await index.sync([{ path: f, id: "s1", cwd: "/work" }]);
    assert.ok(index.getSession("s1"));

    // Exact failure state: remove the sessions row, keep the watermark and the file bytes.
    index.removeSession("s1");
    assert.equal(index.getSession("s1"), undefined);
    assert.equal(index.search("selfheal", 10).length, 0);
    const st = statSync(f);

    // Same mtime/size, no writes in between: the row-missing guard must fall through.
    await index.sync([{ path: f, id: "s1", cwd: "/work" }]);
    const st2 = statSync(f);
    assert.equal(st2.mtimeMs, st.mtimeMs, "fixture: watermark still matches");
    assert.equal(st2.size, st.size, "fixture: watermark still matches");
    assert.ok(index.getSession("s1"), "sessions row rebuilt despite the watermark hit");
    assert.equal(index.search("selfheal", 10).length, 1, "messages/FTS rebuilt as well");
    index.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("session-index: GC drops the files watermark together with the vanished row", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-idx-gcwmark-"));
  try {
    const dbPath = join(dir, "index.sqlite");
    const index = openSessionIndex(dbPath);
    const f = join(dir, "gone.jsonl");
    writeFileSync(f, makeSessionRaw("s1", "/work", "2026-01-01T00:00:00.000Z", [
      userMsg("m1", "2026-01-01T00:00:01.000Z", "gc watermark"),
    ]));
    await index.sync([{ path: f, id: "s1", cwd: "/work" }]);
    rmSync(f);
    await index.sync([]); // GC the row
    assert.equal(index.getSession("s1"), undefined);

    // Raw check: no stale watermark left behind for the removed path.
    const { DatabaseSync } = await import("node:sqlite");
    const raw = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const rows = raw.prepare("SELECT path FROM files WHERE path = ?").all(f);
      assert.equal(rows.length, 0, "files watermark must not outlive the sessions row");
    } finally {
      raw.close();
    }
    index.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restoreToLive: archived row flips back live WITHOUT dropping messages/FTS (search works instantly)", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-rst-"));
  try {
    const index = openSessionIndex(join(dir, "index.sqlite"));
    const f = join(dir, "a.jsonl");
    writeFileSync(f, makeSessionRaw("s1", "/work", "2026-01-01T00:00:00.000Z", [
      userMsg("m1", "2026-01-01T00:00:01.000Z", "restored content keyword"),
    ]));
    await index.sync([{ path: f, id: "s1", cwd: "/work" }]);
    index.markArchived("pkg.pwarc", ["s1"]);
    rmSync(f);

    // archive round-trip: file written back byte-identical → flip to live
    writeFileSync(f, makeSessionRaw("s1", "/work", "2026-01-01T00:00:00.000Z", [
      userMsg("m1", "2026-01-01T00:00:01.000Z", "restored content keyword"),
    ]));
    index.restoreToLive("s1", f);
    const row = index.getSession("s1");
    assert.equal(row.archived, 0);
    assert.equal(row.path, f);
    assert.equal(row.archiveRef, null);
    // messages + FTS survive — search must hit immediately (no sync needed)
    assert.equal(index.search("restored", 10).length, 1);
    const meta = index.lastMeta("s1");
    assert.equal(meta.role, "user");
    assert.equal(meta.model, null);

    index.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test(".pwarc: write → random-access extract → sha256 verify → originals deleted", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-arc-"));
  try {
    const src = join(dir, "src");
    mkdirSync(src);
    const f1 = join(src, "a.jsonl");
    const raw1 = makeSessionRaw("s1", "/work", "2026-01-01T00:00:00.000Z", [userMsg("m1", "2026-01-01T00:00:01.000Z", "alpha")]);
    writeFileSync(f1, raw1);
    const f2 = join(src, "b.jsonl");
    const raw2 = makeSessionRaw("s2", "/work", "2026-01-02T00:00:00.000Z", [userMsg("m1", "2026-01-02T00:00:01.000Z", "beta")]);
    writeFileSync(f2, raw2);

    const pkg = join(dir, "state", "archive", "out.pwarc");
    const { entries } = writeArchive(pkg, [
      { path: f1, sessionId: "s1", cwd: "/work", modified: "2026-01-01T00:00:00.000Z", sizeBytes: raw1.length, ageDays: 300 },
      { path: f2, sessionId: "s2", cwd: "/work", modified: "2026-01-02T00:00:00.000Z", sizeBytes: raw2.length, ageDays: 200 },
    ]);
    assert.equal(entries.length, 2);
    assert.ok(existsSync(pkg));

    // manifest round-trip
    const m = readArchiveManifest(pkg);
    assert.equal(m.files.length, 2);

    // findEntry scans the packages dir for a session
    const found = findEntry(join(dir, "state", "archive"), "s1");
    assert.equal(found.entry.sessionId, "s1");
    assert.equal(found.entry.sha256.length, 64);

    // extract to cache + integrity
    const cacheFile = extractToCache(cfgOf(dir), "s1");
    assert.ok(cacheFile);
    assert.equal(readFileSync(cacheFile, "utf8"), raw1);

    // compressed size < raw (brotli works)
    assert.ok(entries[0].brotliSize < entries[0].size);

    // clear cache
    assert.equal(clearCache(cfgOf(dir)) >= 1, true);

    // delete originals
    assert.equal(deleteOriginals([f1, f2]), 2);
    assert.equal(existsSync(f1), false);

    // package naming
    const name = packageNameFor([{ path: f1, sessionId: "s1", cwd: "/work/x", modified: "2026-03-15T00:00:00.000Z", sizeBytes: 1, ageDays: 1 }]);
    assert.match(name, /^work-x-2026-03-[0-9a-f]{8}\.pwarc$/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("extract cache: content-addressed, reused without re-decoding, rebuilt when truncated", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-arc-cache-"));
  try {
    const src = join(dir, "src");
    mkdirSync(src);
    const f1 = join(src, "a.jsonl");
    const raw1 = makeSessionRaw("s1", "/work", "2026-01-01T00:00:00.000Z", [userMsg("m1", "2026-01-01T00:00:01.000Z", "cache me")]);
    writeFileSync(f1, raw1);
    const pkg = join(dir, "state", "archive", "out.pwarc");
    const { entries } = writeArchive(pkg, [
      { path: f1, sessionId: "s1", cwd: "/work", modified: "2026-01-01T00:00:00.000Z", sizeBytes: raw1.length, ageDays: 300 },
    ]);

    // Cache name carries the manifest sha prefix — a hit needs no decode to validate content.
    const first = extractToCache(cfgOf(dir), "s1");
    assert.ok(first);
    assert.ok(basename(first).startsWith(`s1.${entries[0].sha256.slice(0, 16)}`), "cache file is content-addressed");
    assert.equal(readFileSync(first, "utf8"), raw1);
    assert.equal(cachedExtractPath(cfgOf(dir), "s1"), first, "warm cache is found without extracting");

    // Second sync + async extraction reuse the same file (an LRU touch, not a rewrite).
    assert.equal(extractToCache(cfgOf(dir), "s1"), first);
    assert.equal(await extractToCacheAsync(cfgOf(dir), "s1"), first);

    // A truncated cache entry fails the size gate and is rebuilt from the package.
    writeFileSync(first, raw1.slice(0, 10));
    assert.equal(cachedExtractPath(cfgOf(dir), "s1"), null, "size mismatch must not count as a hit");
    const rebuilt = await extractToCacheAsync(cfgOf(dir), "s1");
    assert.equal(rebuilt, first);
    assert.equal(readFileSync(rebuilt, "utf8"), raw1);

    // Unknown session: both paths report a miss instead of throwing.
    assert.equal(cachedExtractPath(cfgOf(dir), "nope"), null);
    assert.equal(await extractToCacheAsync(cfgOf(dir), "nope"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("removeFromArchive: rewrite keeps survivors verbatim, emptied package removed", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-rm-"));
  try {
    const src = join(dir, "src");
    mkdirSync(src);
    const mk = (n, sid, text) => {
      const p = join(src, n);
      const raw = makeSessionRaw(sid, "/work", "2026-01-01T00:00:00.000Z", [userMsg("m1", "2026-01-01T00:00:01.000Z", text)]);
      writeFileSync(p, raw);
      return { path: p, sessionId: sid, cwd: "/work", modified: "2026-01-01T00:00:00.000Z", sizeBytes: raw.length, ageDays: 300 };
    };
    const pkg = join(dir, "state", "archive", "out.pwarc");
    const c1 = mk("a.jsonl", "s1", "keep me");
    const c2 = mk("b.jsonl", "s2", "remove me");
    const c3 = mk("c.jsonl", "s3", "also keep");
    writeArchive(pkg, [c1, c2, c3]);

    // remove the middle entry
    assert.equal(removeFromArchive(cfgOf(dir), "s2"), true);
    // gone from the manifest, survivors intact and byte-identical after extraction
    assert.equal(findEntry(join(dir, "state", "archive"), "s2"), null);
    for (const [sid, raw] of [["s1", readFileSync(c1.path, "utf8")], ["s3", readFileSync(c3.path, "utf8")]]) {
      const hit = findEntry(join(dir, "state", "archive"), sid);
      assert.ok(hit, `${sid} survives`);
      const cache = extractToCache(cfgOf(dir), sid);
      assert.ok(cache);
      assert.equal(readFileSync(cache, "utf8"), raw);
    }
    // unknown id → false
    assert.equal(removeFromArchive(cfgOf(dir), "nope"), false);

    // removing the last two entries empties + deletes the package
    assert.equal(removeFromArchive(cfgOf(dir), "s1"), true);
    assert.equal(removeFromArchive(cfgOf(dir), "s3"), true);
    assert.equal(existsSync(pkg), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("restoreFromArchive: archived file returns to live path, package entry gone", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-restore-"));
  try {
    const src = join(dir, "src");
    mkdirSync(src);
    const f1 = join(src, "a.jsonl");
    const raw1 = makeSessionRaw("s1", "/work", "2026-01-01T00:00:00.000Z", [userMsg("m1", "2026-01-01T00:00:01.000Z", "restore me")]);
    writeFileSync(f1, raw1);
    const f2 = join(src, "b.jsonl");
    const raw2 = makeSessionRaw("s2", "/work", "2026-01-02T00:00:00.000Z", [userMsg("m1", "2026-01-02T00:00:01.000Z", "stays archived")]);
    writeFileSync(f2, raw2);
    const pkg = join(dir, "state", "archive", "out.pwarc");
    writeArchive(pkg, [
      { path: f1, sessionId: "s1", cwd: "/work", modified: "2026-01-01T00:00:00.000Z", sizeBytes: raw1.length, ageDays: 300 },
      { path: f2, sessionId: "s2", cwd: "/work", modified: "2026-01-02T00:00:00.000Z", sizeBytes: raw2.length, ageDays: 300 },
    ]);
    unlinkSync(f1); unlinkSync(f2); // archived = originals deleted

    // restore s1: file reappears byte-identical, s2 stays archived
    const restored = restoreFromArchive(cfgOf(dir), "s1");
    assert.equal(restored, f1);
    assert.ok(existsSync(f1));
    assert.equal(readFileSync(f1, "utf8"), raw1);
    assert.equal(existsSync(f2), false);
    assert.equal(findEntry(join(dir, "state", "archive"), "s1"), null);
    const kept = findEntry(join(dir, "state", "archive"), "s2");
    assert.ok(kept);
    // unknown id → null
    assert.equal(restoreFromArchive(cfgOf(dir), "nope"), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("collectCandidates: requires running-guard + BOTH time and size gates", () => {
  const dir = mkdtempSync(join(tmpdir(), "sm-can-"));
  try {
    const now = new Date();
    const oldTs = new Date(now.getTime() - 200 * 86400000).toISOString();
    const freshTs = now.toISOString();
    const pad = "x".repeat(4096); // > maxLiveSizeMb (0.001 MB ≈ 1 KB)
    const mk = (name, id, ts, text) => {
      const p = join(dir, name);
      writeFileSync(p, makeSessionRaw(id, "/w", ts, [userMsg("m1", ts, text)]));
      return p;
    };
    const fOld = mk("old.jsonl", "old", oldTs, "old big " + pad);
    const fOldSmall = mk("old-small.jsonl", "oldSmall", oldTs, "old small");
    const fRun = mk("run.jsonl", "running", oldTs, "old big run " + pad);
    const fFresh = mk("fresh.jsonl", "fresh", freshTs, "fresh big " + pad);
    const sessions = [
      { id: "old", cwd: "/w", modified: oldTs, path: fOld },
      { id: "oldSmall", cwd: "/w", modified: oldTs, path: fOldSmall },
      { id: "running", cwd: "/w", modified: oldTs, path: fRun },
      { id: "fresh", cwd: "/w", modified: freshTs, path: fFresh },
    ];
    const out = collectCandidates(sessions, new Set(["running"]), { ageDays: 90, maxLiveSizeMb: 0.001 });
    // old+big qualifies; running excluded; fresh-big excluded (time gate); old-small excluded (size gate)
    assert.deepEqual(out.map((c) => c.sessionId), ["old"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("parseSessionFile: assistant thinking 块挂到该条消息（不混正文、不单独成条）", () => {
  const raw = makeSessionRaw("s-think", "/work", "2026-01-01T00:00:00.000Z", [
    userMsg("m1", "2026-01-01T00:00:01.000Z", "查一下 hook"),
    {
      type: "message", id: "m2", parentId: "m1", timestamp: "2026-01-01T00:00:02.000Z",
      message: {
        role: "assistant", model: "m1", provider: "p1",
        content: [
          { type: "thinking", thinking: "先看 hook 文档" },
          { type: "thinking", thinking: "再搜代码" },
          { type: "text", text: "有，大致这样" },
        ],
      },
    },
  ]);
  const parsed = parseSessionFile("/tmp/t.jsonl", raw);
  assert.ok(parsed);
  assert.equal(parsed.messages.length, 2, "thinking 不单独成条");
  assert.equal(parsed.messages[1].text, "有，大致这样", "thinking 不混进正文");
  assert.equal(parsed.messages[1].thinking, "先看 hook 文档\n\n再搜代码", "多条思考按出现顺序合并");
  assert.equal(parsed.messages[0].thinking, undefined, "user 行无思考字段");
});
