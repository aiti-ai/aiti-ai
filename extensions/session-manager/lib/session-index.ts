/**
 * session-manager — message index (SQLite FTS5, trigram tokenizer).
 *
 * Incremental: a `files` table stores (mtime_ms, size) per indexed session
 * file; only changed files are re-parsed. Archived sessions keep their rows
 * (archived=1 + archive_ref) even after the live file is gone, so search and
 * browsing still work after archiving ("归档前有索引").
 *
 * Built with node:sqlite (Node ≥22, no native deps). FTS5 trigram tokenizer
 * matches Chinese for ≥3-char queries; 2-char queries fall back to LIKE.
 */
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { readFileSync, statSync, existsSync, openSync, readSync, closeSync } from "node:fs";
import { parseSessionFile, type IndexedMessage, type SessionFileMeta, type ParsedSessionFile } from "./session-file.ts";
import type { ExtSessionRef } from "./agents/types.ts";
import { computeStatsCached } from "./session-stats.ts";

/**
 * 虚拟会话路径判定（memory://…、provider:ext#agent:sid 等）。
 * ⚠ Windows 修复（2026-09-19）：单字母盘符 `C:\`/`C:/` 会被 `/^[a-z][a-z0-9+.-]*:/i`
 * 误判成 scheme "c:"——后果：syncExt 的 rev 水位分支被跳过（db 型源全量重解析）+
 * GC 判活恒真（文件删了行清不掉）。真 URI scheme 按 RFC ≥2 字符，盘符单字母显式排除。
 */
const URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*:/i;
const DRIVE_PATH_RE = /^[a-z]:[\\/]/i;
const isVirtualPath = (p: string): boolean => URI_SCHEME_RE.test(p) && !DRIVE_PATH_RE.test(p);

export interface SessionIndex {
  ensure(): void;
  /** Sync the index with the current live session files (stat-compare).
   *  async：每会话独立事务 + 批间让步事件循环（原单一大事务可达数十秒，阻塞探活）。 */
  sync(sessions: Array<{ path: string; id: string; cwd: string }>): Promise<{ indexed: number; removed: number }>;
  /** M1: incremental sync of one external agent source (scoped, no cross-agent GC).
   *  ref.rev（可选，2026-09-12）：per-session 版本水位（db 型源 zcode/opencode 用
   *  session.time_updated）——带 rev 的 ref 比对 files.mtime_ms === rev，不再 statSync
   *  物理文件（db 型源物理文件恒变，stat 水位恒判变 → 全量重解析事故）。 */
  syncExt(agent: string, refs: ExtSessionRef[], parse: (ref: ExtSessionRef) => ParsedSessionFile | null | Promise<ParsedSessionFile | null>, opts?: { reparseAll?: boolean }): Promise<{ indexed: number; removed: number }> | { indexed: number; removed: number };
  /** 按需单会话 upsert（enrichExtPlaceholders 用）：只写 sessions/messages/fts，
   *  不动 files 水位、不做 GC——判活与重写交给下一次全量 syncExt（源判变后必重
   *  parse，不存在水位缺写导致永久跳过）。 */
  upsertExtParsed(agent: string, sid: string, refPath: string, parsed: ParsedSessionFile): void;
  /** 列表层时间戳刷新（listFresh 通道，2026-09-10）：只前进 ext 行 modified
   *  （顺带补 name），不碰 messages/fts/message_count——内容仍由全量 syncExt
   *  收敛。仅当源时间比索引新才写（防回退 + 防无谓 rowRev 抖动）。返回变更行数。 */
  refreshExtTimestamps(agent: string, fresh: Array<{ sid: string; timeUpdatedMs?: number; title?: string }>): number;
  /** M1: rows of activated external sources (merged-list tail). */
  extRows(agents?: string[]): Array<IndexedSessionRow & { agent: string }>;
  /** Lightweight projection of extRows (no preview text columns): fingerprint + id/cwd checks. */
  extRowsLite(agents?: string[]): Array<{ id: string; modified: string; parentSid: string | null; name: string | null; cwd: string }>;
  /** Mark sessions archived (called by the archive pipeline before deletion). */
  markArchived(packageRef: string, sessionIds: string[]): { changed: number };
  /** Import one archived session (parsed from its .pwarc block) into the index as archived=1.
   *  Used when a peer instance archived the file and this index never had a row for it
   *  (shared data dir, separate per-instance index DBs): without this the archived view
   *  and search silently miss the session. */
  upsertArchivedParsed(parsed: ParsedSessionFile, packageRef: string): void;
  /** ext 源行视图层归档翻转（hide/unhide）。与 markArchived 不同：path 保留——
   *  ext 同步 GC 靠 path 判活，置 NULL 会让 archived 行被 GC 误删、随后源同步复活。 */
  setExtArchived(id: string, archived: boolean): number;
  /** Rename one indexed ext row in place (name only — messages/FTS untouched).
   *  Used after writing the source app's own rename record, so the list reflects
   *  the new name before the next full sync. Returns the row count changed. */
  setExtName(agent: string, sid: string, name: string): number;
  search(q: string, limit: number, filters?: SearchFilters): SearchHit[];
  /** session-search tools (docs/pi-session-search-tools-plan.md): scoped full-text search.
   *  Read-only; queries fts/messages directly, never writes. */
  searchSessions(q: string, opts?: SessionSearchOpts): SessionSearchHit[];
  /** Resolve user-provided session refs (exact id / uuid prefix / jsonl path) to exact ids. */
  resolveSessionRefs(refs: string[]): { ids: string[]; unresolved: string[] };
  /** Read a session's indexed messages (session_read tool). Returns null when the ref matches nothing or is ambiguous. */
  sessionMessages(ref: string, opts?: SessionMessagesOpts): { row: IndexedSessionRow & { agent: string | null }; messages: SessionMessageRow[]; total: number } | null;
  /** Archive viewer paging: untruncated slice + total/role counts (rowid = file order). */
  sessionPage(sessionId: string, opts: { offset: number; limit: number }): SessionPage | null;
  /** §14.3: aggregated stats (totals / model distribution / heatmap). */
  stats(runningSessionIds: string[], days?: number): import("./session-stats.ts").SessionStats;
  /** §14.4: last message's role + model for row badges/filters. */
  lastMeta(sessionId: string): { model: string | null; role: string } | undefined;
  /** 批量 lastMeta（merged 列表用，一条 SQL）。 */
  lastMetaBatch(sessionIds: string[]): Map<string, { model: string | null; role: string }>;
  /** §14.4: fallback for rows indexed before the last_message migration. */
  lastMessageText(sessionId: string): string;
  /** 批量 lastMessageText 兜底（merged 列表用，一条 SQL）。 */
  lastMessageTextBatch(sessionIds: string[]): Map<string, string>;
  /** Last user message text: seeds the run-activity input line when a subscription attaches mid-run. */
  lastUserMessageText(sessionId: string): string;
  getSession(id: string): IndexedSessionRow | undefined;
  /** Composite ext id → every wrapper row bound to it (ACP takeover sessions: the index
   *  rows key the pi wrapper session uuid and only carry the composite id in ext_id —
   *  no ext row exists under the composite key itself). Plural on purpose: a rebind or a
   *  repeated placeholder handoff can leave more than one wrapper bound to the same ext
   *  session (observed: two live rows under one composite id), and "remove from list"
   *  must digest all of them or the row survives the removal. Live rows first. */
  getSessionsByExtId(extId: string): Array<IndexedSessionRow & { agent: string }>;
  /** 批量 getSession（merged 列表用，一条 SQL）。 */
  getSessionBatch(sessionIds: string[]): Map<string, IndexedSessionRow>;
  /** Archived sessions for the merged list (live list comes from core). */
  archivedRows(): Array<{ id: string; path: string | null; cwd: string; name?: string; created: string; modified: string; messageCount: number; firstMessage: string; lastMessage: string; projectRoot?: string; worktreeBranch?: string; archived: boolean; archiveRef: string | null; agent?: string | null }>;
  /** Cheap archived-id list: live-bucket dedupe / counts without loading archived rows. */
  archivedIds(): string[];
  /** Cheap (id|modified) fingerprint of the archived bucket (memo key for the archive channel). */
  archivedVersion(): string;
  /** Restore an archived row back to live WITHOUT touching its messages/FTS rows
   *  (the restored file is byte-identical — sha256 verified — so the index stays valid). */
  restoreToLive(id: string, path: string): void;
  removeSession(id: string): void;
  /** M1: drop every row owned by one external agent source. */
  removeAgentRows(agent: string): void;
  close(): void;
  /** One-time FTS re-key (schema v2): fts.rowid mirrors messages.rowid, which turns a
   *  session wipe into per-row rowid seeks instead of a full scan of the whole FTS
   *  index (2026-11-29 outage: `DELETE ... WHERE session_id` on the UNINDEXED column
   *  scanned 3.4G of postings per session and froze the host event loop for minutes).
   *  Chunked + resumable. Never call this on the main thread — run it in the worker. */
  migrateFtsRowids(opts?: { chunkRows?: number; maxMs?: number }): Promise<{ done: boolean; moved: number }>;
  /** One-time FTS backfill for rows that carry thinking: the FTS text is body + thinking,
   *  and rows indexed before the thinking column existed never saw the reasoning part.
   *  Chunked + resumable; requires the rowid re-key above (no-op until it is done). */
  backfillFtsThinking(opts?: { chunkRows?: number; maxMs?: number }): Promise<{ done: boolean; moved: number }>;
}

/** ext 源行「从列表移除」的 archive_ref 标记（视图层归档，无 .pwarc 包）。 */
export const EXT_ARCHIVE_REF = "__ext__";

export interface SearchFilters {
  model?: string;
  role?: string;
  archived?: boolean;
}

export interface IndexedSessionRow {
  id: string;
  path: string | null;
  cwd: string;
  name: string | null;
  created: string;
  modified: string;
  messageCount: number;
  firstMessage: string;
  lastMessage: string;
  archived: number;
  archiveRef: string | null;
  /** 站位行专属：外部复合 id（"cursor:<chatId>"）；普通 pi/ext 行为 NULL。 */
  extId?: string | null;
  /** 站位行专属：外部 agent 键（header.agent）；普通 pi 行为 'pi'（SELECT 需显式带出）。 */
  agent?: string | null;
  /** ext 行专属：源内父会话原生 sid（zcode subagent_child 等）；pi 行为 NULL。 */
  parentSid?: string | null;
}

export interface SearchHit {
  sessionId: string;
  title: string;
  cwd: string;
  modified: string;
  archived: boolean;
  /** Source agent ("pi" for core sessions). The panel keeps archived external sessions
   *  listed (sidebar removal is view-layer only), so every hit needs the family. */
  agent: string | null;
  /** View-layer removal (`__ext__`) keeps an external row in the archive bucket while the
   *  sidebar drops it — All Sessions still lists it, so the panel needs the ref. */
  archiveRef: string | null;
  /** Total message count from the sessions row. Search hits used to leave this out, so the
   *  panel's search view rendered every row as "0 msgs" (2026-12-04). */
  messageCount: number;
  text: string;
  role: string;
}

/** session_search tool options (docs/pi-session-search-tools-plan.md §3). */
export interface SessionSearchOpts {
  /** Agent family filter ("pi"/"claude"/…); sessions.agent values. */
  agents?: string[];
  /** Exact session-id set (already resolved); narrows the search to these sessions. */
  sessionIds?: string[];
  /** Message role filter ("user"/"assistant"). */
  role?: string;
  /** Project directory prefix filter — applied IN the SQL so LIMIT counts only
   *  matching sessions (post-filtering after LIMIT would silently drop hits). */
  cwdPrefix?: string;
  /** Max hits (one per session). Default 8. */
  limit?: number;
}

/** Sanitize a numeric tool parameter: non-finite input (NaN from bad LLM JSON)
 *  falls back to the default instead of poisoning LIMIT/OFFSET arithmetic. */
function num(v: unknown, def: number, min: number, max: number): number {
  const n = typeof v === "number" && Number.isFinite(v) ? Math.floor(v) : def;
  return Math.max(min, Math.min(max, n));
}

export interface SessionSearchHit {
  sessionId: string;
  agent: string | null;
  title: string;
  cwd: string;
  modified: string;
  archived: boolean;
  /** Total messages in the session (the hit itself is one message row). */
  messageCount: number;
  entryId: string;
  role: string;
  ts: string | null;
  text: string;
}

export interface SessionMessagesOpts {
  role?: string;
  limit?: number;
  offset?: number;
  maxChars?: number;
  entryId?: string;
}

export interface SessionMessageRow {
  entryId: string;
  role: string;
  ts: string | null;
  model: string | null;
  provider: string | null;
  toolName: string | null;
  text: string;
  /** Reasoning body attached to this row (assistant side); null when the source has none. */
  thinking: string | null;
  truncated: boolean;
}

/** Paged read for the archive viewer: no truncation, plus the counts the toolbar shows. */
export interface SessionPage {
  /** Rows of the requested slice, in file (rowid) order. */
  messages: SessionMessageRow[];
  /** Matching rows in the whole session. */
  total: number;
  /** Message count per role bucket (user / assistant / toolResult / …). */
  roleCounts: Record<string, number>;
}

/** FTS text: the body plus its thinking, so cross-session search matches reasoning too. */
const ftsTextOf = (m: { text: string; thinking?: string | null }): string =>
  m.thinking ? `${m.text}\n${m.thinking}` : m.text;

/** 只读文件头部 n 字节（自愈嗅探用，避免大文件全量读取）。 */
function readHead(path: string, n: number): string {
  let fd: number | null = null;
  try {
    const buf = Buffer.alloc(n);
    fd = openSync(path, "r");
    const got = readSync(fd, buf, 0, n, 0);
    return buf.toString("utf8", 0, got);
  } catch {
    return "";
  } finally {
    if (fd !== null) try { closeSync(fd); } catch { /* already closed */ }
  }
}

export function openSessionIndex(dbPath: string): SessionIndex {
  try {
    return openSessionIndexInner(dbPath);
  } catch (e) {
    // Diagnostic wrap: with dev/prod sharing one dataDir the raw failure is a bare
    // "database is locked" — always include which library file failed to open.
    throw new Error(
      `open index failed (${dbPath}): ${e instanceof Error ? e.message : e}`,
      { cause: e },
    );
  }
}

function openSessionIndexInner(dbPath: string): SessionIndex {
  // The constructor itself can transiently fail with SQLITE_BUSY before any
  // connection-scoped busy_timeout exists: the peer instance (dev/prod share one
  // dataDir) may hold an exclusive WAL checkpoint / recovery / write-storm window
  // right at open time. Short synchronous backoff — first attempt is free in the
  // normal path, worst case ~1.5s, far below the >5s storms the async facade
  // already documented (2026-11-15 "startup: database is locked" incident).
  let db: DatabaseSync | null = null;
  let lastErr: unknown;
  for (let attempt = 0; attempt < 7; attempt++) {
    try { db = new DatabaseSync(dbPath); break; }
    catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      lastErr = e;
      if (!/locked|busy/i.test(msg)) throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 250);
    }
  }
  if (db === null) throw lastErr;
  // dev/prod 双实例共享同一 dataDir（PI_WEB_DATA_DIR）时两进程并发写本库：
  // 无 busy_timeout 时并发写立即 SQLITE_BUSY → sync 事务回滚 → 行间歇性丢失（实测
  // 站位行时有时无）。15s 重试窗口：实测对端全量 sync 写风暴可持锁 >5s（2026-11-15
  // startup 事故 + 2026-11-19 workspaces API 瞬时 500），5s 档不够。
  try { db.exec("PRAGMA busy_timeout = 15000"); } catch { /* old node without pragma support */ }
  // WAL：写不阻塞读、COMMIT 免全量 journal 同步——3G 级索引库大事务 COMMIT 从秒级降到
  // 毫秒级（journal_mode 持久化进库文件，设一次永久生效；synchronous=NORMAL 为 WAL 推荐档）。
  try { db.exec("PRAGMA journal_mode = WAL"); db.exec("PRAGMA synchronous = NORMAL"); } catch { /* old node */ }
  // wal 收敛上限：长跑防积压（实测 wal 滚到 17M——auto-checkpoint 被推迟时同步
  // fsync 会造成秒级事件循环卡顿，即探活单次失败的毛刺源之一）
  try { db.exec("PRAGMA journal_size_limit = 8388608"); } catch { /* old node */ }

  // FTS re-key state (v2): the schema version lives in PRAGMA user_version, the chunk
  // cursor in index_meta — an interrupted migration resumes instead of restarting.
  const FTS_ROWID_VERSION = 2;
  let ftsRowidReady = false;
  const schemaVersion = (): number => {
    const row = db!.prepare("PRAGMA user_version").get() as { user_version?: number } | undefined;
    return Number(row?.user_version ?? 0);
  };
  const metaGet = (key: string): string | undefined =>
    (db!.prepare("SELECT value FROM index_meta WHERE key = ?").get(key) as { value?: string } | undefined)?.value;
  const metaSet = (key: string, value: string): void => {
    db!.prepare("INSERT OR REPLACE INTO index_meta (key, value) VALUES (?, ?)").run(key, value);
  };

  const impl: SessionIndex = {
    ensure() {
      db.exec(`
        CREATE TABLE IF NOT EXISTS files (
          path TEXT PRIMARY KEY,
          mtime_ms INTEGER NOT NULL,
          size INTEGER NOT NULL,
          indexed_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
          id TEXT PRIMARY KEY,
          path TEXT,
          cwd TEXT NOT NULL,
          name TEXT,
          created TEXT NOT NULL,
          modified TEXT NOT NULL,
          message_count INTEGER NOT NULL DEFAULT 0,
          first_message TEXT NOT NULL DEFAULT '',
          last_message TEXT NOT NULL DEFAULT '',
          archived INTEGER NOT NULL DEFAULT 0,
          archive_ref TEXT
        );
        CREATE TABLE IF NOT EXISTS messages (
          session_id TEXT NOT NULL,
          entry_id TEXT NOT NULL,
          role TEXT NOT NULL,
          ts TEXT,
          model TEXT,
          provider TEXT,
          tool_name TEXT,
          text TEXT NOT NULL,
          thinking TEXT,
          PRIMARY KEY (session_id, entry_id)
        );
        CREATE VIRTUAL TABLE IF NOT EXISTS fts USING fts5(
          session_id UNINDEXED,
          role UNINDEXED,
          text,
          tokenize='trigram'
        );
        CREATE INDEX IF NOT EXISTS idx_sessions_modified ON sessions(modified);
        CREATE INDEX IF NOT EXISTS idx_messages_session ON messages(session_id);
        CREATE INDEX IF NOT EXISTS idx_messages_ts ON messages(ts);
        CREATE TABLE IF NOT EXISTS index_meta (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL
        );
      `);
      // Thinking column: IndexedMessage.thinking must survive in the index (the
      // session_read tool and FTS search read it back from here; archived sessions
      // whose source cannot be re-parsed rely on the copy).
      const msgCols = db.prepare("PRAGMA table_info(messages)").all() as Array<{ name: string }>;
      if (!msgCols.some((c) => c.name === "thinking")) {
        db.exec("ALTER TABLE messages ADD COLUMN thinking TEXT");
      }
      // §14.4 migration: add last_message to existing DBs (ensure() is a no-op on old schemas).
      const cols = db.prepare("PRAGMA table_info(sessions)").all() as Array<{ name: string }>;
      if (!cols.some((c) => c.name === "last_message")) {
        db.exec("ALTER TABLE sessions ADD COLUMN last_message TEXT NOT NULL DEFAULT ''");
      }
      // M1 multi-agent: composite ids ("claude:<uuid>") + agent column ("pi" default).
      if (!cols.some((c) => c.name === "agent")) {
        db.exec("ALTER TABLE sessions ADD COLUMN agent TEXT NOT NULL DEFAULT 'pi'");
        db.exec("CREATE INDEX IF NOT EXISTS idx_sessions_agent ON sessions(agent)");
      }
      // 站位文件：pi 会话（uuid） → 外部复合 id 的反向指针（仅站位行非 NULL）。
      if (!cols.some((c) => c.name === "ext_id")) {
        db.exec("ALTER TABLE sessions ADD COLUMN ext_id TEXT");
      }
      // ext 行源内父子链（2026-09-13）：zcode session.parent_id（subagent_child）等，
      // 存源内原生 sid（非复合 id）——API 层按 agent 组合。pi 行恒 NULL。
      if (!cols.some((c) => c.name === "parent_sid")) {
        db.exec("ALTER TABLE sessions ADD COLUMN parent_sid TEXT");
        // 一次性回填：syncExt 按 rev（session.time_updated）水位跳过未变会话，存量行
        // 永远等不到 parent_sid——清 zcode 源水位，下一轮 syncExt 全量重 parse（直读，
        // 每会话毫秒级）自然落库。AITI_ZCODE_HOME 重定向的实例不在匹配范围（非默认布局）。
        db.prepare("DELETE FROM files WHERE path LIKE '%.zcode/cli/db/db.sqlite#session:%'").run();
      }
      // 2026-09-12 一次性清理：zcode/opencode 旧 copyDb 副本的水位行。副本路径已随
      // 直读改造废弃（refs path 改指源库），残留行永不匹配、纯垃圾。每次 ensure 跑
      // 一条 PK 索引 DELETE，清理完成后为 no-op，成本可忽略。
      db.prepare("DELETE FROM files WHERE path LIKE '/tmp/sm-zcode-cache%' OR path LIKE '/tmp/sm-opencode-cache%'").run();
      // Fresh index (no messages yet): there is nothing to re-key, so stamp the schema
      // version right away and skip the worker migration entirely.
      if (schemaVersion() < FTS_ROWID_VERSION && !db.prepare("SELECT 1 FROM messages LIMIT 1").get()) {
        db.exec(`PRAGMA user_version = ${FTS_ROWID_VERSION}`);
        ftsRowidReady = true;
      }
    },

    async sync(sessions) {
      let indexed = 0;
      const now = new Date().toISOString();
      const livePaths = new Set<string>();
      const unchangedPaths = new Set<string>();
      const upsertSession = db.prepare(`
        INSERT INTO sessions (id, path, cwd, name, created, modified, message_count, first_message, last_message, agent, ext_id, archived, archive_ref)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, NULL)
        ON CONFLICT(id) DO UPDATE SET
          path=excluded.path, cwd=excluded.cwd, name=excluded.name, created=excluded.created,
          modified=excluded.modified, message_count=excluded.message_count, first_message=excluded.first_message, last_message=excluded.last_message,
          agent=excluded.agent, ext_id=excluded.ext_id, archived=0, archive_ref=NULL;
      `);
      const upsertFile = db.prepare("INSERT OR REPLACE INTO files (path, mtime_ms, size, indexed_at) VALUES (?, ?, ?, ?)");
      const insertMessage = db.prepare("INSERT OR REPLACE INTO messages (session_id, entry_id, role, ts, model, provider, tool_name, text, thinking) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const getFile = db.prepare("SELECT mtime_ms, size FROM files WHERE path = ?");
      const rowExists = db.prepare("SELECT 1 FROM sessions WHERE id = ?");
      const delFile = db.prepare("DELETE FROM files WHERE path = ?");

      const tx = (fn: () => void) => { db.exec("BEGIN"); try { fn(); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; } };

      // 让步原语：批间把事件循环还给探活/请求（guard curl -m 3 不再撞上长阻塞）。
      const yieldToLoop = () => new Promise<void>((r) => setImmediate(r));
      // 活跃会话静默期：mtime 距今 < QUIET_MS 的文件本轮跳过——AI 追加消息会高频触发
      // 全量重索引（DELETE 全部消息+FTS → 逐条重插），是 2026-09-10 阻塞事件循环 →
      // guard 探活超时 → 重启风暴的元凶；静默后才收敛，搜索滞后 ≤1min 可接受。
      // livePaths 照记：GC 判活不受静默跳过影响。
      const QUIET_MS = 60_000;
      const nowMs = Date.now();
      const jobs: Array<{ st: ReturnType<typeof statSync>; parsed: ParsedSessionFile }> = [];
      let sinceYield = 0;
      for (const s of sessions) {
        if (!existsSync(s.path)) continue;
        livePaths.add(s.path);
        const st = statSync(s.path);
        const row = getFile.get(s.path) as { mtime_ms: number; size: number } | undefined;
        const missingRow = row ? !rowExists.get(s.id) : false;
        if (row && row.mtime_ms === st.mtimeMs && row.size === st.size) {
          // Self-heal guard (2026-11-30 incident): a watermark hit does NOT mean the
          // sessions row exists. Path migration/rename cycles rewrote sessions.path to a
          // path that later vanished -> the GC pass below dropped the row while stale
          // watermarks stayed behind on the live path (mtime/size intact) -> this fast
          // path skipped the file forever (1617 sessions deadlocked: the unindexed guard
          // refused archiving, search missed them). Row missing -> fall through and
          // re-parse + upsert to rebuild it, watermark match notwithstanding.
          if (!missingRow) { unchangedPaths.add(s.path); continue; }
        } // unchanged
        // 静默期只挡「已索引过但又变了」的复索引（高频全量重索引正是这个场景）；
        // 首次见到的文件（无水位行）立即索引，新会话不受 60s 延迟。
        // The quiet window only throttles re-indexing of already-indexed files that
        // changed (the high-frequency full re-index case). A missing row is data loss:
        // rebuild immediately even for a freshly written file.
        if (row && !missingRow && nowMs - st.mtimeMs < QUIET_MS) continue; // active writes: skip this round, converge once quiet
        const raw = readFileSync(s.path, "utf8");
        const parsed = parseSessionFile(s.path, raw);
        if (!parsed) continue;
        jobs.push({ st, parsed });
        if (++sinceYield >= 5) { sinceYield = 0; await yieldToLoop(); } // 解析在事务外，批间让步
      }

      // 每会话独立事务 + 会话间让步：单次连续阻塞从「全会话单大事务」（大会话可达数十秒）
      // 压到单会话事务以内，事件循环始终可响应。
      for (const { st, parsed } of jobs) {
        const m = parsed.meta;
        tx(() => {
          upsertSession.run(m.id, m.path, m.cwd, m.name ?? null, m.created, m.modified, m.messageCount, m.firstMessage, m.lastMessage, m.agent ?? "pi", m.extId ?? null);
          dropSessionRows(m.id);
          for (const msg of parsed.messages) {
            const ins = insertMessage.run(m.id, msg.entryId, msg.role, msg.ts, msg.model ?? null, msg.provider ?? null, msg.toolName ?? null, msg.text, msg.thinking ?? null);
            stmt.insFts.run(Number(ins.lastInsertRowid), m.id, msg.role, ftsTextOf(msg));
          }
          upsertFile.run(m.path, st.mtimeMs, st.size, now);
        });
        indexed++;
        await yieldToLoop();
      }

      tx(() => {

        // 自愈重建（2026-09-08）：站位行曾被误删而 files 水印仍在 → unchanged 快捷
        // 路径会永久跳过它（实测：zcode 站位行丢失后不再重建）。只对 unchanged 跳过
        // 的文件做头部嗅探（前 512B 含 "extId" 即站位 header——站位文件总共两行），
        // 命中才全量 parse+upsert；非站位大文件零额外读取。
        const orphanCheck = db.prepare("SELECT 1 FROM sessions WHERE id = ?");
        for (const p of unchangedPaths) {
          const head = readHead(p, 512);
          if (!head.includes('"extId"')) continue; // 普通会话：不读全文
          const parsed = parseSessionFile(p, readFileSync(p, "utf8"));
          if (!parsed?.meta.extId) continue;
          if (orphanCheck.get(parsed.meta.id)) continue;
          const st = statSync(p);
          const m = parsed.meta;
          upsertSession.run(m.id, m.path, m.cwd, m.name ?? null, m.created, m.modified, m.messageCount, m.firstMessage, m.lastMessage, m.agent ?? "pi", m.extId ?? null);
          indexed++;
        }

        // Remove index rows whose live file vanished AND are not archived.
        // External-agent rows (composite ids with an agent prefix, no ext_id) are
        // owned by their own source sync and must never be GC'd from here.
        // 站位行（ext_id 非空）是 pi 文件的身份，文件没了 = 用户已删 → 一并 GC。
        // 误删防护（2026-09-08）：livePaths 缺席 ≠ 文件没了——本轮 list 可能偶发
        // 遗漏（缓存/扫描竞态，实测导致站性行被误删且永不重建）。删前确认文件真不在。
        const all = db.prepare("SELECT id, path, archived FROM sessions WHERE agent = 'pi' OR ext_id IS NOT NULL").all() as Array<{ id: string; path: string | null; archived: number }>;
        for (const row of all) {
          if (row.archived) continue;
          if (!row.path || (!livePaths.has(row.path) && !existsSync(row.path))) {
            impl.removeSession(row.id);
            // Drop the watermark with the row: a files row left behind after the sessions
            // row is gone is exactly what wedges the unchanged fast path above (path
            // unchanged on disk + row gone = permanent skip). Same lifetime for both.
            if (row.path) try { delFile.run(row.path); } catch { /* best effort */ }
          }
        }
      });
      try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch { /* 忙时跳过，下轮再试 */ }
      return { indexed, removed: 0 };
    },

    upsertArchivedParsed(parsed, packageRef) {
      const m = parsed.meta;
      const upsert = db.prepare(`
        INSERT INTO sessions (id, path, cwd, name, created, modified, message_count, first_message, last_message, agent, ext_id, archived, archive_ref)
        VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
        ON CONFLICT(id) DO UPDATE SET
          path=NULL, cwd=excluded.cwd, name=excluded.name, created=excluded.created,
          modified=excluded.modified, message_count=excluded.message_count,
          first_message=excluded.first_message, last_message=excluded.last_message,
          agent=excluded.agent, ext_id=excluded.ext_id, archived=1, archive_ref=excluded.archive_ref;
      `);
      const insMsg = db.prepare("INSERT OR REPLACE INTO messages (session_id, entry_id, role, ts, model, provider, tool_name, text, thinking) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
      db.exec("BEGIN");
      try {
        upsert.run(m.id, m.cwd ?? "", m.name ?? null, m.created, m.modified, m.messageCount, m.firstMessage, m.lastMessage, m.agent ?? "pi", m.extId ?? null, packageRef);
        dropSessionRows(m.id);
        for (const msg of parsed.messages) {
          const ins = insMsg.run(m.id, msg.entryId, msg.role, msg.ts, msg.model ?? null, msg.provider ?? null, msg.toolName ?? null, msg.text, msg.thinking ?? null);
          stmt.insFts.run(Number(ins.lastInsertRowid), m.id, msg.role, ftsTextOf(msg));
        }
        db.exec("COMMIT");
      } catch (e) {
        try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
        throw e;
      }
    },

    /** M1: incremental sync of one external agent source (scoped, no cross-agent GC). */
    async syncExt(agent: string, refs: ExtSessionRef[], parse: (ref: ExtSessionRef) => ParsedSessionFile | null | Promise<ParsedSessionFile | null>, opts?: { reparseAll?: boolean }): Promise<{ indexed: number; removed: number }> {
      let indexed = 0;
      const reparseAll = opts?.reparseAll === true;
      const now = new Date().toISOString();
      const livePaths = new Set<string>();
      const upsertSession = db.prepare(`
        INSERT INTO sessions (id, path, cwd, name, created, modified, message_count, first_message, last_message, agent, parent_sid)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          path=excluded.path, cwd=excluded.cwd, name=excluded.name, created=excluded.created,
          modified=excluded.modified, message_count=excluded.message_count,
          first_message=excluded.first_message, last_message=excluded.last_message,
          parent_sid=excluded.parent_sid;
      `);
      const upsertFile = db.prepare("INSERT OR REPLACE INTO files (path, mtime_ms, size, indexed_at) VALUES (?, ?, ?, ?)");
      const insertMessage = db.prepare("INSERT OR REPLACE INTO messages (session_id, entry_id, role, ts, model, provider, tool_name, text, thinking) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
      const getFile = db.prepare("SELECT mtime_ms, size FROM files WHERE path = ?");

      const tx = (fn: () => void) => { db.exec("BEGIN"); try { fn(); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; } };

      // Phase 1 (sync): stat-compare to find changed refs — no parsing yet.
      const changed: Array<{ ref: ExtSessionRef; mtimeMs: number; size: number }> = [];
      const virtualSids = new Set<string>();
      // 已索引过的热文件静默期（与 sync() 同款纪律）：运行中会话持续追加时每轮
      // 重解析（DELETE 全部消息+FTS → 逐条重插）会白烧 worker；静置后才收敛。
      // 首次见到（无水位行，或行被误删待自愈）的文件立即索引——新会话不受延迟。
      // 计数补同步（ext-sources.isStale）因此可以无视热写入随时触发，只付 stat 成本。
      const QUIET_MS = 60_000;
      const nowMs = Date.now();
      // 自愈（2026-09-08）：行曾被误删而 files 水印仍在时，unchanged 快捷路径会永久
      // 跳过重建（与 sync() 站位行同款问题）。水印命中但行缺席 → 强制 re-parse。
      const rowExists = db.prepare("SELECT 1 FROM sessions WHERE id = ?");
      for (const ref of refs) {
        const realPath = ref.path.split("#")[0];
        // per-session 版本水位（2026-09-12）：db 型源（zcode/opencode）物理文件每次
        // 同步都在变（写入/WAL），按文件 stat 恒判变 → 全量重解析（61GB/轮拷贝风暴
        // 事故根因）。rev = 源库 session.time_updated——会话没变就零 IO 跳过。
        // livePaths 照记：GC 判活不因水位跳过而误杀（同 stat 路径语义）。
        if (typeof ref.rev === "number" && Number.isFinite(ref.rev) && !isVirtualPath(ref.path)) {
          livePaths.add(realPath);
          const row = getFile.get(ref.path) as { mtime_ms: number; size: number } | undefined;
          if (!reparseAll && row && row.mtime_ms === ref.rev && rowExists.get(`${agent}:${ref.sid}`)) continue; // rev 未变 & 行在
          changed.push({ ref, mtimeMs: ref.rev, size: 0 });
          continue;
        }
        // fully-virtual artifacts ("memory://…", "provider:ext#agent:sid") have no
        // file to stat — always re-parse (providers control their own cost) and
        // keep them GC-alive by sid.
        if (!existsSync(realPath)) {
          if (isVirtualPath(ref.path)) { virtualSids.add(`${agent}:${ref.sid}`); changed.push({ ref, mtimeMs: 0, size: 0 }); continue; }
          continue;
        }
        livePaths.add(realPath);
        const st = statSync(realPath);
        const row = getFile.get(ref.path) as { mtime_ms: number; size: number } | undefined;
        const alive = !!rowExists.get(`${agent}:${ref.sid}`);
        if (!reparseAll && row && row.mtime_ms === st.mtimeMs && row.size === st.size && alive) continue; // unchanged & alive
        if (!reparseAll && row && alive && nowMs - st.mtimeMs < QUIET_MS) continue; // 热文件：本轮跳过，静置后收敛
        changed.push({ ref, mtimeMs: st.mtimeMs, size: st.size });
      }

      // Phase 2 (async-capable): parse outside the transaction (proxy adapters may await).
      type Parsed = NonNullable<Awaited<ReturnType<typeof parse>>>;
      const parsedList: Array<{ ref: ExtSessionRef; mtimeMs: number; size: number; parsed: Parsed }> = [];
      for (const c of changed) {
        let parsed: Parsed;
        try { parsed = (await parse(c.ref)) as Parsed; } catch { continue; }
        if (!parsed) continue;
        parsedList.push({ ref: c.ref, mtimeMs: c.mtimeMs, size: c.size, parsed });
      }

      // Phase 3: per-session transactions + yields（原单一大事务写全部 → 每会话独立
      // 事务、会话间让步事件循环；scoped GC 独立小事务）。

      let sinceYield = 0;
      for (const { ref, mtimeMs, size, parsed } of parsedList) {
        const m = parsed.meta;
        const id = `${agent}:${m.id}`;
        tx(() => {
          upsertSession.run(id, ref.path, m.cwd ?? "", m.name ?? null, m.created, m.modified, m.messageCount, m.firstMessage, m.lastMessage, agent, m.parentSid ?? null);
          dropSessionRows(id);
          for (const msg of parsed.messages) {
            const ins = insertMessage.run(id, msg.entryId, msg.role, msg.ts, msg.model ?? null, msg.provider ?? null, msg.toolName ?? null, msg.text, msg.thinking ?? null);
            stmt.insFts.run(Number(ins.lastInsertRowid), id, msg.role, ftsTextOf(msg));
          }
          upsertFile.run(ref.path, mtimeMs, size, now);
        });
        indexed++;
        if (++sinceYield >= 5) { sinceYield = 0; await new Promise<void>((r) => setImmediate(r)); }
      }

      // Scoped GC: drop this agent's rows whose artifact vanished. Virtual paths
      // share the same real file — presence of the real file keeps them all alive;
      // fully-virtual refs stay alive by id while the provider keeps listing them.
      // Archived rows are never GC'd here (same stance as the sync() GC): a
      // real-archived session (A03) has its artifact gone by design — the row is
      // the only pointer to its .pwarc entry. Dropping it would wipe the archive
      // view entry, and a source list that momentarily still lists the session
      // would re-insert it as a live row (flash-in) until the next sync removes
      // it again (flash-out).
      tx(() => {
        const mine = db.prepare("SELECT id, path, archived FROM sessions WHERE agent = ?").all(agent) as Array<{ id: string; path: string | null; archived: number }>;
        for (const r of mine) {
          if (r.archived) continue;
          const rp = r.path?.split("#")[0] ?? null;
          const aliveByFile = rp !== null && livePaths.has(rp);
          const aliveByVirtual = virtualSids.has(r.id);
          if (!aliveByFile && !aliveByVirtual) impl.removeSession(r.id);
        }
      });
      void now;
      return { indexed, removed: 0 };
    },

    upsertExtParsed(agent, sid, refPath, parsed) {
      const m = parsed.meta;
      const id = `${agent}:${sid}`;
      db.exec("BEGIN");
      try {
        db.prepare(`
          INSERT INTO sessions (id, path, cwd, name, created, modified, message_count, first_message, last_message, agent, parent_sid)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(id) DO UPDATE SET
            path=excluded.path, cwd=excluded.cwd, name=excluded.name, created=excluded.created,
            modified=excluded.modified, message_count=excluded.message_count,
            first_message=excluded.first_message, last_message=excluded.last_message,
            parent_sid=excluded.parent_sid;
        `).run(id, refPath, m.cwd ?? "", m.name ?? null, m.created, m.modified, m.messageCount, m.firstMessage, m.lastMessage, agent, m.parentSid ?? null);
        const insertMessage = db.prepare("INSERT OR REPLACE INTO messages (session_id, entry_id, role, ts, model, provider, tool_name, text, thinking) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
        dropSessionRows(id);
        for (const msg of parsed.messages) {
          const ins = insertMessage.run(id, msg.entryId, msg.role, msg.ts, msg.model ?? null, msg.provider ?? null, msg.toolName ?? null, msg.text, msg.thinking ?? null);
          stmt.insFts.run(Number(ins.lastInsertRowid), id, msg.role, ftsTextOf(msg));
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
    },

    /** 运行中 ext 会话时间戳-only 刷新：sessions.modified 前进（name 顺带），
     *  messages/fts/message_count 不动。只对「源 time 严格 > 索引现有」的行写——
     *  避免时钟回拨/无变化时制造 rowRev 抖动（patch 风暴）。
     *  fresh 由 adapter.listFresh() 供（零 parse 轻量快照），未入索引的行跳过
     *  （站位未落/未 sync 的会话由全量 syncExt 补全）。 */
    refreshExtTimestamps(agent, fresh) {
      let changed = 0;
      const getRow = db.prepare("SELECT modified, name FROM sessions WHERE id = ? AND agent = ?");
      const updMod = db.prepare("UPDATE sessions SET modified = ? WHERE id = ?");
      const updName = db.prepare("UPDATE sessions SET name = ? WHERE id = ?");
      db.exec("BEGIN");
      try {
        for (const f of fresh) {
          if (typeof f.timeUpdatedMs !== "number" || !Number.isFinite(f.timeUpdatedMs) || f.timeUpdatedMs <= 0) {
            continue;
          }
          const id = `${agent}:${f.sid}`;
          const cur = getRow.get(id, agent) as { modified: string; name: string | null } | undefined;
          if (!cur) continue; // 未入索引 → 全量 sync 兜底
          const curMs = Date.parse(cur.modified);
          if (!Number.isFinite(curMs) || f.timeUpdatedMs <= curMs) continue; // 未前进 → 不写
          updMod.run(new Date(f.timeUpdatedMs).toISOString(), id);
          const title = typeof f.title === "string" ? f.title.trim() : "";
          if (title) updName.run(title, id);
          changed++;
        }
        db.exec("COMMIT");
      } catch (e) {
        db.exec("ROLLBACK");
        throw e;
      }
      return changed;
    },

    /** M1: rows of activated external sources (merged-list tail). ext_id 非空的是
     *  站位 pi 文件行（agent 已随 header 写入），不属于外部源同步管辖，排除。 */
    extRows(agents?: string[]): Array<IndexedSessionRow & { agent: string }> {
      // archived=0：ext 行「从列表移除」后留在归档分组（archivedRows 出），live 尾不再重复
      const where = agents && agents.length ? `WHERE agent IN (${agents.map(() => "?").join(",")}) AND ext_id IS NULL AND archived = 0` : "WHERE agent != 'pi' AND ext_id IS NULL AND archived = 0";
      const params = agents && agents.length ? agents : [];
      return db.prepare(
        `SELECT id, path, cwd, name, created, modified, message_count as messageCount, first_message as firstMessage, last_message as lastMessage, archived, archive_ref as archiveRef, agent, ext_id as extId, parent_sid as parentSid FROM sessions ${where} ORDER BY modified DESC`,
      ).all(...params) as unknown as Array<IndexedSessionRow & { agent: string }>;
    },

    /** Projection of extRows for memo keys / live-id sets: skips the preview text
     *  columns (the full row query reads ~4000 text blobs and measured 19-24ms per
     *  request even when the assembly memo then hits). */
    extRowsLite(agents?: string[]): Array<{ id: string; modified: string; parentSid: string | null; name: string | null; cwd: string }> {
      const where = agents && agents.length ? `WHERE agent IN (${agents.map(() => "?").join(",")}) AND ext_id IS NULL AND archived = 0` : "WHERE agent != 'pi' AND ext_id IS NULL AND archived = 0";
      const params = agents && agents.length ? agents : [];
      return db.prepare(
        `SELECT id, modified, parent_sid as parentSid, name, cwd FROM sessions ${where}`,
      ).all(...params) as unknown as Array<{ id: string; modified: string; parentSid: string | null; name: string | null; cwd: string }>;
    },

    /** Mark sessions archived (called by the archive pipeline before deletion).
     *  Returns the number of rows actually flipped — an unindexed session id (no
     *  row) updates 0 rows and must be treated as an integrity failure by the
     *  caller (archive without a record = unrecoverable from the UI). */
    markArchived(packageRef, sessionIds) {
      const stmt = db.prepare("UPDATE sessions SET archived = 1, archive_ref = ?, path = NULL WHERE id = ?");
      let changed = 0;
      const tx = () => { db.exec("BEGIN"); try { for (const id of sessionIds) changed += Number(stmt.run(packageRef, id).changes); db.exec("COMMIT"); } catch (e) { db.exec("ROLLBACK"); throw e; } };
      tx();
      // keep messages + fts so search still works
      return { changed };
    },

    search(q, limit, filters) {
      const ql = q.trim();
      if (!ql) return [];
      const like = `%${ql}%`;
      let rows: Array<{ session_id: string; text: string; role: string }>;
      if (ql.length >= 3) {
        const safe = ql.replace(/"/g, '""');
        try {
          if (filters?.model) {
            // ORDER BY bm25: FTS5's default is rowid (insertion) order, which buries
            // hot-term hits from recently indexed sessions beyond LIMIT.
            rows = db.prepare("SELECT f.session_id, f.text, f.role FROM fts f JOIN messages m ON m.session_id=f.session_id AND m.entry_id=f.entry_id WHERE f.fts MATCH ? AND f.role LIKE ? AND m.model = ? ORDER BY bm25(fts) LIMIT ?")
              .all(`"${safe}"`, filters.role ?? "%", filters.model, limit) as typeof rows;
          } else {
            rows = db.prepare("SELECT session_id, text, role FROM fts WHERE fts MATCH ? AND role LIKE ? ORDER BY bm25(fts) LIMIT ?")
              .all(`"${safe}"`, filters?.role ?? "%", limit) as typeof rows;
          }
        } catch {
          rows = [];
        }
      } else {
        // 2-char fallback: LIKE on messages. One row per session (MAX rowid of
        // the matching rows) so LIMIT counts sessions, not message rows — an
        // unsorted row-level LIMIT can surface as few as 4 of 105 matching sessions.
        const sub = "SELECT session_id, MAX(rowid) AS mid FROM messages WHERE text LIKE ?"
          + (filters?.role ? " AND role = ?" : "") + (filters?.model ? " AND model = ?" : "")
          + " GROUP BY session_id";
        const base = `SELECT m.session_id, m.text, m.role FROM messages m JOIN (${sub}) g ON m.session_id = g.session_id AND m.rowid = g.mid JOIN sessions s ON s.id = m.session_id ORDER BY s.modified DESC LIMIT ?`;
        const params: Array<string | number> = [like];
        if (filters?.role) params.push(filters.role);
        if (filters?.model) params.push(filters.model);
        params.push(limit);
        rows = db.prepare(base).all(...params) as typeof rows;
      }
      const out: SearchHit[] = [];
      const seen = new Set<string>();
      for (const r of rows) {
        if (seen.has(r.session_id)) continue; // one hit per session
        seen.add(r.session_id);
        const s = db.prepare("SELECT id, cwd, name, modified, archived, archive_ref, agent, message_count FROM sessions WHERE id = ?").get(r.session_id) as
          { id: string; cwd: string; name: string | null; modified: string; archived: number; archive_ref: string | null; agent: string | null; message_count: number | null } | undefined;
        if (!s) continue;
        if (filters?.archived !== undefined && (s.archived === 1) !== filters.archived) continue;
        // snippet around the match
        const idx = r.text.toLowerCase().indexOf(ql.toLowerCase());
        const start = Math.max(0, idx - 40);
        const snippet = (start > 0 ? "…" : "") + r.text.slice(start, start + 120) + (start + 120 < r.text.length ? "…" : "");
        out.push({
          sessionId: s.id,
          title: s.name ?? "",
          cwd: s.cwd,
          modified: s.modified,
          archived: s.archived === 1,
          agent: s.agent,
          archiveRef: s.archive_ref,
          messageCount: s.message_count ?? 0,
          text: snippet,
          role: r.role,
        });
      }
      return out;
    },

    /** session_search tool: scoped FTS/LIKE search, one hit per session, read-only.
     *  Mirrors search()'s SQL shape plus agents/sessionIds narrowing; ≥3 chars → FTS
    *  MATCH (trigram), shorter → LIKE fallback (same threshold as search()). */
    searchSessions(q, opts) {
      const ql = (q ?? "").trim();
      if (!ql) return [];
      const limit = num(opts?.limit, 8, 1, 50);
      const ids = (opts?.sessionIds ?? []).filter((s) => typeof s === "string" && s.length > 0);
      const agents = (opts?.agents ?? []).filter((s) => typeof s === "string" && s.length > 0);
      const roleFilter = typeof opts?.role === "string" && opts.role ? opts.role : null;
      const cwdFilter = typeof opts?.cwdPrefix === "string" && opts.cwdPrefix ? opts.cwdPrefix : null;

      const conds: string[] = [];
      const params: Array<string | number> = [];
      if (ids.length) {
        conds.push(`f.session_id IN (${ids.map(() => "?").join(",")})`);
        params.push(...ids);
      }
      if (agents.length) {
        conds.push(`s.agent IN (${agents.map(() => "?").join(",")})`);
        params.push(...agents);
      }
      if (roleFilter) {
        conds.push("f.role = ?");
        params.push(roleFilter);
      }
      if (cwdFilter) {
        conds.push("s.cwd LIKE ? ESCAPE '\\'");
        params.push(cwdFilter.replace(/[\\%_]/g, (c) => "\\" + c) + "%");
      }
      const where = conds.length ? "AND " + conds.join(" AND ") : "";

      let rows: Array<{ session_id: string; text: string; role: string; entry_id: string | null; ts: string | null }>;
      if (ql.length >= 3) {
        const safe = ql.replace(/"/g, '""');
        try {
          // fts 表只有 session_id/role/text 三列（无 entry_id/ts——存量 model 分支的
          // f.entry_id JOIN 因此一直静默空结果，见方案遗留节）；entry_id/ts 从 messages
          // 回查（text 精确匹配取首条，锚定 read 语义足够）。
          rows = db.prepare(
            `SELECT f.session_id, f.text, f.role FROM fts f
             JOIN sessions s ON s.id = f.session_id
             WHERE f.fts MATCH ? ${where}
             ORDER BY bm25(fts) LIMIT ?`,
          ).all(`"${safe}"`, ...params, limit) as typeof rows;
          const anchor = db.prepare("SELECT entry_id, ts FROM messages WHERE session_id = ? AND text = ? ORDER BY rowid LIMIT 1");
          for (const r of rows) {
            const m = anchor.get(r.session_id, r.text) as { entry_id: string; ts: string | null } | undefined;
            r.entry_id = m?.entry_id ?? null;
            r.ts = m?.ts ?? null;
          }
        } catch {
          rows = [];
        }
      } else {
        // short-query fallback: LIKE on messages, one row per session (same shape as search())
        const likeConds = ["m.text LIKE ?"];
        const likeParams: Array<string | number> = [`%${ql}%`];
        if (ids.length) {
          likeConds.push(`m.session_id IN (${ids.map(() => "?").join(",")})`);
          likeParams.push(...ids);
        }
        if (roleFilter) {
          likeConds.push("m.role = ?");
          likeParams.push(roleFilter);
        }
        if (cwdFilter) {
          likeConds.push("s.cwd LIKE ? ESCAPE '\\'");
          likeParams.push(cwdFilter.replace(/[\\%_]/g, (c) => "\\" + c) + "%");
        }
        const agentJoin = agents.length ? `AND s.agent IN (${agents.map(() => "?").join(",")})` : "";
        if (agents.length) likeParams.push(...agents);
        rows = db.prepare(
          `SELECT m.session_id, m.entry_id, m.text, m.role, m.ts AS ts
           FROM messages m JOIN sessions s ON s.id = m.session_id
           WHERE ${likeConds.join(" AND ")} ${agentJoin}
           GROUP BY m.session_id
           ORDER BY s.modified DESC LIMIT ?`,
        ).all(...likeParams, limit) as typeof rows;
      }

      const out: SessionSearchHit[] = [];
      const seen = new Set<string>();
      const getRow = db.prepare("SELECT id, agent, cwd, name, modified, archived, message_count FROM sessions WHERE id = ?");
      for (const r of rows) {
        if (seen.has(r.session_id)) continue;
        const s = getRow.get(r.session_id) as { id: string; agent: string | null; cwd: string; name: string | null; modified: string; archived: number; message_count: number | null } | undefined;
        if (!s) continue;
        seen.add(r.session_id);
        const idx = r.text.toLowerCase().indexOf(ql.toLowerCase());
        const start = Math.max(0, idx - 40);
        const snippet = (start > 0 ? "…" : "") + r.text.slice(start, start + 120) + (start + 120 < r.text.length ? "…" : "");
        out.push({
          sessionId: s.id,
          agent: s.agent ?? null,
          title: s.name ?? "",
          cwd: s.cwd,
          modified: s.modified,
          archived: s.archived === 1,
          messageCount: s.message_count ?? 0,
          entryId: r.entry_id ?? "",
          role: r.role,
          ts: r.ts,
          text: snippet,
        });
      }
      return out;
    },

    /** Resolve refs (exact id / uuid prefix / jsonl path) to exact session ids.
    *  Ambiguous prefixes count as unresolved (caller reports them back). */
    resolveSessionRefs(refs) {
      const ids = new Set<string>();
      const unresolved: string[] = [];
      const byId = db.prepare("SELECT id FROM sessions WHERE id = ?");
      const byPath = db.prepare("SELECT id FROM sessions WHERE path = ?");
      const byPrefix = db.prepare("SELECT id FROM sessions WHERE id LIKE ? ESCAPE '\\' LIMIT 2");
      for (const raw of refs) {
        const ref = String(raw ?? "").trim();
        if (!ref) continue;
        if (byId.get(ref)) { ids.add(ref); continue; }
        if (byPath.get(ref)) { ids.add((byPath.get(ref) as { id: string }).id); continue; }
        const esc = ref.replace(/[\\%_]/g, (c) => "\\" + c);
        const hits = byPrefix.all(`${esc}%`) as Array<{ id: string }>;
        if (hits.length === 1) ids.add(hits[0].id);
        else unresolved.push(ref);
      }
      return { ids: [...ids], unresolved };
    },

    /** session_read tool: read a session's indexed messages (single session), read-only.
    *  Ordering = rowid (insertion order ≈ chronological). entryId anchors one row
    *  (offset ignored); maxChars truncates long texts with a truncated flag. */
    sessionMessages(ref, opts) {
      const resolved = this.resolveSessionRefs([ref ?? ""]);
      if (resolved.ids.length !== 1) return null;
      const id = resolved.ids[0];
      const row = db.prepare("SELECT * FROM sessions WHERE id = ?").get(id) as unknown as
        (IndexedSessionRow & { agent: string | null }) | undefined;
      if (!row) return null;

      const limit = num(opts?.limit, 20, 1, 200);
      const offset = num(opts?.offset, 0, 0, Number.MAX_SAFE_INTEGER);
      const maxChars = num(opts?.maxChars, 4000, 200, 20000);
      const roleFilter = typeof opts?.role === "string" && opts.role && opts.role !== "all" ? opts.role : null;

      const where: string[] = ["session_id = ?"];
      const params: Array<string | number> = [id];
      if (roleFilter) { where.push("role = ?"); params.push(roleFilter); }
      if (opts?.entryId) { where.push("entry_id = ?"); params.push(opts.entryId); }
      const whereSql = "WHERE " + where.join(" AND ");

      const total = (db.prepare(`SELECT COUNT(*) AS n FROM messages ${whereSql}`).get(...params) as { n: number }).n;
      const rows = db.prepare(
        `SELECT entry_id, role, ts, model, provider, tool_name, text, thinking FROM messages ${whereSql}
         ORDER BY rowid LIMIT ? OFFSET ?`,
      ).all(...params, opts?.entryId ? 1 : limit, opts?.entryId ? 0 : offset) as
        Array<{ entry_id: string; role: string; ts: string | null; model: string | null; provider: string | null; tool_name: string | null; text: string; thinking: string | null }>;

      const messages: SessionMessageRow[] = rows.map((r) => {
        const truncated = r.text.length > maxChars || (r.thinking?.length ?? 0) > maxChars;
        return {
          entryId: r.entry_id,
          role: r.role,
          ts: r.ts,
          model: r.model,
          provider: r.provider,
          toolName: r.tool_name,
          text: truncated && r.text.length > maxChars ? r.text.slice(0, maxChars) + "…[truncated]" : r.text,
          thinking: r.thinking ? (r.thinking.length > maxChars ? r.thinking.slice(0, maxChars) + "…[truncated]" : r.thinking) : null,
          truncated,
        };
      });
      return { row, messages, total };
    },

    sessionPage(sessionId, opts) {
      const row = db.prepare("SELECT id FROM sessions WHERE id = ?").get(sessionId);
      if (!row) return null;
      const limit = num(opts?.limit, 60, 1, 5000);
      const total = (db.prepare("SELECT COUNT(*) AS n FROM messages WHERE session_id = ?").get(sessionId) as { n: number }).n;
      const offset = Math.max(0, Math.min(num(opts?.offset, 0, 0, Number.MAX_SAFE_INTEGER), Math.max(0, total - 1)));
      const rows = db.prepare(
        `SELECT entry_id, role, ts, model, provider, tool_name, text, thinking FROM messages
         WHERE session_id = ? ORDER BY rowid LIMIT ? OFFSET ?`,
      ).all(sessionId, limit, offset) as Array<{
        entry_id: string; role: string; ts: string | null; model: string | null; provider: string | null;
        tool_name: string | null; text: string; thinking: string | null;
      }>;
      const counts = db.prepare("SELECT role, COUNT(*) AS n FROM messages WHERE session_id = ? GROUP BY role")
        .all(sessionId) as Array<{ role: string; n: number }>;
      const roleCounts: Record<string, number> = {};
      for (const c of counts) roleCounts[c.role] = c.n;
      return {
        total,
        roleCounts,
        messages: rows.map((r) => ({
          entryId: r.entry_id,
          role: r.role,
          ts: r.ts,
          model: r.model,
          provider: r.provider,
          toolName: r.tool_name,
          text: r.text,
          thinking: r.thinking,
          truncated: false,
        })),
      };
    },

    stats(runningSessionIds, days) {
      return computeStatsCached(db, dbPath, runningSessionIds, days);
    },

    /** §14.4: last message's role + model for row badges/filters. */
    lastMeta(sessionId) {
      return db.prepare("SELECT model, role FROM messages WHERE session_id = ? ORDER BY rowid DESC LIMIT 1").get(sessionId) as { model: string | null; role: string } | undefined;
    },

    /** Batched lastMeta: correlated subqueries pick the last message per id (idx_messages_session
     *  is ordered by (session_id, rowid), so ORDER BY rowid DESC LIMIT 1 is one index seek).
     *  Measured on 3968 archived ids: old JOIN+MAX(rowid) 140ms -> 32ms, identical results
     *  (sessions without messages stay out of the Map). */
    lastMetaBatch(sessionIds) {
      if (sessionIds.length === 0) return new Map();
      const map = new Map<string, { model: string | null; role: string }>();
      const CHUNK = 500; // keep the VALUES list / bound-variable count modest
      for (let i = 0; i < sessionIds.length; i += CHUNK) {
        const chunk = sessionIds.slice(i, i + CHUNK);
        const values = chunk.map(() => "(?)").join(",");
        const rows = db.prepare(
          `WITH ids(id) AS (VALUES ${values})
           SELECT ids.id AS session_id,
             (SELECT role FROM messages m WHERE m.session_id = ids.id ORDER BY m.rowid DESC LIMIT 1) AS role,
             (SELECT model FROM messages m WHERE m.session_id = ids.id ORDER BY m.rowid DESC LIMIT 1) AS model
           FROM ids`,
        ).all(...chunk) as Array<{ session_id: string; role: string | null; model: string | null }>;
        for (const r of rows) if (r.role != null) map.set(r.session_id, { model: r.model, role: r.role });
      }
      return map;
    },

    /** §14.4: fallback for rows indexed before the last_message migration. */
    lastMessageText(sessionId) {
      const r = db.prepare("SELECT text FROM messages WHERE session_id = ? AND role IN ('user','assistant') ORDER BY rowid DESC LIMIT 1").get(sessionId) as { text: string } | undefined;
      return r?.text ?? "";
    },

    /** Last user message text (role='user', file order). Empty when the session has none. */
    lastUserMessageText(sessionId) {
      const r = db.prepare("SELECT text FROM messages WHERE session_id = ? AND role = 'user' ORDER BY rowid DESC LIMIT 1").get(sessionId) as { text: string } | undefined;
      return r?.text ?? "";
    },

    /** 批量 lastMessageText 兜底：仅对索引行缺 last_message 的会话（旧索引迁移前），
     *  一条 SQL 取全部。返回 Map<sessionId, text>。 */
    lastMessageTextBatch(sessionIds) {
      if (sessionIds.length === 0) return new Map();
      const placeholders = sessionIds.map(() => "?").join(",");
      const rows = db.prepare(
        `SELECT m.session_id, m.text FROM messages m
         JOIN (SELECT session_id, MAX(rowid) AS max_rowid FROM messages
               WHERE session_id IN (${placeholders}) AND role IN ('user','assistant')
               GROUP BY session_id) latest
           ON m.session_id = latest.session_id AND m.rowid = latest.max_rowid`,
      ).all(...sessionIds) as Array<{ session_id: string; text: string }>;
      const map = new Map<string, string>();
      for (const r of rows) map.set(r.session_id, r.text ?? "");
      return map;
    },

    getSession(id) {
      return db.prepare("SELECT id, path, cwd, name, created, modified, message_count as messageCount, first_message as firstMessage, last_message as lastMessage, archived, archive_ref as archiveRef, ext_id as extId, agent, parent_sid as parentSid FROM sessions WHERE id = ?").get(id) as unknown as IndexedSessionRow | undefined;
    },

    getSessionsByExtId(extId) {
      return db.prepare(
        "SELECT id, path, cwd, name, created, modified, message_count as messageCount, first_message as firstMessage, last_message as lastMessage, archived, archive_ref as archiveRef, ext_id as extId, agent, parent_sid as parentSid FROM sessions WHERE ext_id = ? ORDER BY archived ASC, modified DESC",
      ).all(extId) as unknown as Array<IndexedSessionRow & { agent: string }>;
    },

    /** 批量 getSession：一条 SQL 取全部（merged 列表用，避免 491 条逐会话查询）。 */
    getSessionBatch(sessionIds) {
      if (sessionIds.length === 0) return new Map();
      const placeholders = sessionIds.map(() => "?").join(",");
      const rows = db.prepare(
        `SELECT id, path, cwd, name, created, modified, message_count as messageCount, first_message as firstMessage, last_message as lastMessage, archived, archive_ref as archiveRef, ext_id as extId, agent, parent_sid as parentSid FROM sessions WHERE id IN (${placeholders})`,
      ).all(...sessionIds) as unknown as IndexedSessionRow[];
      return new Map(rows.map((r) => [r.id, r]));
    },

    archivedIds() {
      return (db.prepare("SELECT id FROM sessions WHERE archived = 1").all() as Array<{ id: string }>).map((r) => String(r.id));
    },

    archivedVersion() {
      const rows = db.prepare("SELECT id, modified FROM sessions WHERE archived = 1").all() as Array<{ id: string; modified: string }>;
      return createHash("sha1").update(rows.map((r) => `${r.id}|${r.modified}`).join(";")).digest("hex").slice(0, 16);
    },

    archivedRows() {
      return (db.prepare("SELECT id, path, cwd, name, created, modified, message_count as messageCount, first_message as firstMessage, last_message as lastMessage, archived, archive_ref as archiveRef, agent FROM sessions WHERE archived = 1 ORDER BY modified DESC").all() as unknown as IndexedSessionRow[]).map((r) => ({
        id: r.id,
        path: r.path,
        cwd: r.cwd,
        name: r.name ?? undefined,
        created: r.created,
        modified: r.modified,
        messageCount: r.messageCount,
        firstMessage: r.firstMessage,
        lastMessage: r.lastMessage,
        archived: true,
        archiveRef: r.archiveRef,
        agent: r.agent,
      }));
    },

    setExtArchived(id, archived) {
      return Number(db.prepare("UPDATE sessions SET archived = ?, archive_ref = ? WHERE id = ?")
        .run(archived ? 1 : 0, archived ? EXT_ARCHIVE_REF : null, id).changes);
    },

    setExtName(agent, sid, name) {
      return Number(db.prepare("UPDATE sessions SET name = ? WHERE id = ?").run(name, `${agent}:${sid}`).changes);
    },

    restoreToLive(id, path) {
      db.prepare("UPDATE sessions SET archived = 0, archive_ref = NULL, path = ? WHERE id = ?").run(path, id);
      // messages + fts stay — the restored file is byte-identical (sha256-verified on extract),
      // so search/lastMeta/stats are immediately correct; the next sync re-parses harmlessly.
    },

    removeSession(id) {
      dropSessionRows(id);
      db.prepare("DELETE FROM sessions WHERE id = ?").run(id);
    },

    removeAgentRows(agent) {
      const rows = db.prepare("SELECT id FROM sessions WHERE agent = ?").all(agent) as Array<{ id: string }>;
      for (const r of rows) impl.removeSession(r.id);
    },

    /**
     * One-time FTS re-key (schema v2). Legacy `fts` rows carry auto-assigned rowids that
     * can never be matched against messages.rowid, so the only correct re-key is a
     * rebuild from `messages` (it already holds every indexed text). Chunked: one
     * transaction per chunk, so readers keep working and an interrupted run resumes
     * from the cursor.
     */
    async migrateFtsRowids(opts: { chunkRows?: number; maxMs?: number } = {}) {
      if (schemaVersion() >= FTS_ROWID_VERSION) { ftsRowidReady = true; return { done: true, moved: 0 }; }
      const chunkRows = Math.max(200, Math.min(20_000, Math.floor(opts.chunkRows ?? 4000)));
      const maxMs = Number.isFinite(opts.maxMs) ? Number(opts.maxMs) : 30 * 60_000;
      const t0 = Date.now();
      let moved = 0;
      if (!metaGet("fts_rebuild_started")) {
        db.exec("BEGIN IMMEDIATE");
        try {
          // DROP + recreate resets the shadow tables in one step; the freed pages are
          // reused by the reinsert below, so the file itself does not grow.
          db.exec("DROP TABLE IF EXISTS fts");
          db.exec("CREATE VIRTUAL TABLE fts USING fts5(session_id UNINDEXED, role UNINDEXED, text, tokenize='trigram')");
          metaSet("fts_rebuild_started", "1");
          metaSet("fts_rebuild_cursor", "0");
          db.exec("COMMIT");
        } catch (e) {
          try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
          throw e;
        }
        await new Promise<void>((r) => setImmediate(r));
      }
      const pick = db.prepare("SELECT rowid AS rid, session_id AS sid, role, text, thinking FROM messages WHERE rowid > ? ORDER BY rowid LIMIT ?");
      for (;;) {
        if (Date.now() - t0 > maxMs) return { done: false, moved };
        const cursor = Number(metaGet("fts_rebuild_cursor") ?? "0");
        db.exec("BEGIN IMMEDIATE");
        let rows: Array<{ rid: number; sid: string; role: string; text: string; thinking: string | null }>;
        try {
          rows = pick.all(cursor, chunkRows) as Array<{ rid: number; sid: string; role: string; text: string; thinking: string | null }>;
          for (const row of rows) stmt.insFts.run(row.rid, row.sid, row.role, ftsTextOf(row));
          if (rows.length === 0) {
            db.exec(`PRAGMA user_version = ${FTS_ROWID_VERSION}`);
            db.prepare("DELETE FROM index_meta WHERE key LIKE 'fts_rebuild_%'").run();
            db.exec("COMMIT");
            ftsRowidReady = true;
            try { db.exec("PRAGMA wal_checkpoint(PASSIVE)"); } catch { /* busy: next open checkpoints */ }
            return { done: true, moved };
          }
          metaSet("fts_rebuild_cursor", String(rows[rows.length - 1].rid));
          db.exec("COMMIT");
        } catch (e) {
          try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
          throw e;
        }
        moved += rows.length;
        await new Promise<void>((r) => setImmediate(r));
      }
    },

    /**
     * One-time FTS backfill for thinking rows: an FTS row holds body + thinking, and
     * rows indexed before the thinking column existed carry the body only — without
     * this pass, cross-session search would keep missing reasoning in old sessions.
     * Chunked by rowid with a resumable cursor; skipped until the rowid re-key is done
     * (writing by rowid before that would not line up with messages.rowid).
     */
    async backfillFtsThinking(opts = {}) {
      if (!ftsRowidReady && schemaVersion() >= FTS_ROWID_VERSION) ftsRowidReady = true;
      if (!ftsRowidReady) return { done: false, moved: 0 };
      if (metaGet("fts_thinking_version") === "1") return { done: true, moved: 0 };
      const chunkRows = Math.max(100, Math.min(20_000, Math.floor(opts.chunkRows ?? 2000)));
      const maxMs = Number.isFinite(opts.maxMs) ? Number(opts.maxMs) : 5 * 60_000;
      const t0 = Date.now();
      let moved = 0;
      const pick = db.prepare("SELECT rowid AS rid, session_id AS sid, role, text, thinking FROM messages WHERE thinking IS NOT NULL AND rowid > ? ORDER BY rowid LIMIT ?");
      for (;;) {
        if (Date.now() - t0 > maxMs) return { done: false, moved };
        const cursor = Number(metaGet("fts_thinking_cursor") ?? "0");
        let rows: Array<{ rid: number; sid: string; role: string; text: string; thinking: string | null }>;
        db.exec("BEGIN IMMEDIATE");
        try {
          rows = pick.all(cursor, chunkRows) as typeof rows;
          for (const row of rows) stmt.insFts.run(row.rid, row.sid, row.role, ftsTextOf(row));
          if (rows.length === 0) {
            metaSet("fts_thinking_version", "1");
            db.prepare("DELETE FROM index_meta WHERE key = 'fts_thinking_cursor'").run();
            db.exec("COMMIT");
            return { done: true, moved };
          }
          metaSet("fts_thinking_cursor", String(rows[rows.length - 1].rid));
          db.exec("COMMIT");
        } catch (e) {
          try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
          throw e;
        }
        moved += rows.length;
        await new Promise<void>((r) => setImmediate(r));
      }
    },

    close() {
      try { db.close(); } catch { /* already closed */ }
    },
  };

  impl.ensure(); // schema must exist before the shared statements below are prepared

  // Session row wipe: FTS first (its rowids mirror messages.rowid once v2 is applied),
  // then messages. Legacy (pre-v2) DBs keep the session_id scan until the worker
  // finishes the re-key — still correct, just slow, and only for one upgrade window.
  const stmt = {
    delFtsLegacy: db.prepare("DELETE FROM fts WHERE session_id = ?"),
    delFtsByRowid: db.prepare("DELETE FROM fts WHERE rowid IN (SELECT rowid FROM messages WHERE session_id = ?)"),
    delMessages: db.prepare("DELETE FROM messages WHERE session_id = ?"),
    insFts: db.prepare("INSERT OR REPLACE INTO fts (rowid, session_id, role, text) VALUES (?, ?, ?, ?)"),
  };
  const dropSessionRows = (sid: string): void => {
    if (!ftsRowidReady && schemaVersion() >= FTS_ROWID_VERSION) ftsRowidReady = true;
    if (ftsRowidReady) stmt.delFtsByRowid.run(sid); else stmt.delFtsLegacy.run(sid);
    stmt.delMessages.run(sid);
  };

  /**
   * One-time FTS backfill for thinking rows. An FTS row holds body + thinking, and
   * rows indexed before the thinking column existed carry the body only — without
   * this pass, cross-session search would keep missing reasoning in old sessions.
   * Chunked by rowid with a resumable cursor; skipped until the rowid re-key is done
   * (writing by rowid before that would not line up with messages.rowid).
   */
  impl.backfillFtsThinking = async function backfillFtsThinking(opts = {}) {
    if (!ftsRowidReady && schemaVersion() >= FTS_ROWID_VERSION) ftsRowidReady = true;
    if (!ftsRowidReady) return { done: false, moved: 0 };
    if (metaGet("fts_thinking_version") === "1") return { done: true, moved: 0 };
    const chunkRows = Math.max(100, Math.min(20_000, Math.floor(opts.chunkRows ?? 2000)));
    const maxMs = Number.isFinite(opts.maxMs) ? Number(opts.maxMs) : 5 * 60_000;
    const t0 = Date.now();
    let moved = 0;
    const pick = db.prepare("SELECT rowid AS rid, session_id AS sid, role, text, thinking FROM messages WHERE thinking IS NOT NULL AND rowid > ? ORDER BY rowid LIMIT ?");
    for (;;) {
      if (Date.now() - t0 > maxMs) return { done: false, moved };
      const cursor = Number(metaGet("fts_thinking_cursor") ?? "0");
      let rows: Array<{ rid: number; sid: string; role: string; text: string; thinking: string | null }>;
      db.exec("BEGIN IMMEDIATE");
      try {
        rows = pick.all(cursor, chunkRows) as typeof rows;
        for (const row of rows) stmt.insFts.run(row.rid, row.sid, row.role, ftsTextOf(row));
        if (rows.length === 0) {
          metaSet("fts_thinking_version", "1");
          db.prepare("DELETE FROM index_meta WHERE key = 'fts_thinking_cursor'").run();
          db.exec("COMMIT");
          return { done: true, moved };
        }
        metaSet("fts_thinking_cursor", String(rows[rows.length - 1].rid));
        db.exec("COMMIT");
      } catch (e) {
        try { db.exec("ROLLBACK"); } catch { /* already rolled back */ }
        throw e;
      }
      moved += rows.length;
      await new Promise<void>((r) => setImmediate(r));
    }
  } as SessionIndex["backfillFtsThinking"];

  ftsRowidReady = schemaVersion() >= FTS_ROWID_VERSION;
  return impl;
}

/** Reusable helpers for the archive pipeline. */
export function sessionMessages(db: DatabaseSync, sessionId: string): Array<IndexedMessage & { session_id: string }> {
  // thinking rides along: the archive export is a portable copy, and a source that is
  // gone afterwards cannot be re-parsed to recover the reasoning.
  return db.prepare("SELECT session_id, entry_id as entryId, role, ts, model, provider, tool_name as toolName, text, thinking FROM messages WHERE session_id = ? ORDER BY rowid").all(sessionId) as never;
}
