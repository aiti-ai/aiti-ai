/**
 * prompt-history — the data side of the Prompt history range.
 *
 * Two sources, one shape:
 *   - the current session, read live through the host's `core.readSession`
 *     (full history, no tail cap);
 *   - every other session, read from the session-manager FTS index in place
 *     (read-only SQLite, never written or locked by us).
 *
 * Pure helpers are exported for `node --test`; the index is opened lazily so a
 * missing or unreadable database only disables the all/archived scopes.
 */
import { existsSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";

export interface PromptItem {
  sessionId: string;
  entryId: string;
  text: string;
  ts: string | number | null;
  sessionTitle?: string;
  cwd?: string;
  modified?: string;
  archived?: boolean;
}

export interface SessionContextLike {
  messages?: Array<{ role?: string; content?: unknown; timestamp?: unknown }>;
  entryIds?: string[];
}

export interface IndexHandle {
  db: InstanceType<typeof DatabaseSync>;
  path: string;
}

const MAX_LIMIT = 500;

export function clampLimit(value: unknown): number {
  const n = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(n) || n <= 0) return 50;
  return Math.min(MAX_LIMIT, Math.floor(n));
}

/** Text of one message: a plain string, or the text blocks of a content array. */
export function textOfMessage(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type?: unknown; text?: unknown } => Boolean(block) && typeof block === "object")
    .filter((block) => block.type === "text" && typeof block.text === "string")
    .map((block) => block.text as string)
    .join("\n");
}

/**
 * User messages of one session context, newest first. `entryIds` aligns with
 * `messages` by index (the host's file-form contract), so a hit carries the
 * exact entry to reveal.
 */
export function userPromptsFromSession(sessionId: string, context: SessionContextLike | null | undefined, query = "", limit = MAX_LIMIT): PromptItem[] {
  if (!context || !Array.isArray(context.messages)) return [];
  const needle = query.trim().toLowerCase();
  const out: PromptItem[] = [];
  for (let i = context.messages.length - 1; i >= 0; i -= 1) {
    const message = context.messages[i];
    if (!message || message.role !== "user") continue;
    const text = textOfMessage(message.content).trim();
    if (!text) continue;
    if (needle && !text.toLowerCase().includes(needle)) continue;
    const entryId = context.entryIds?.[i];
    out.push({
      sessionId,
      entryId: typeof entryId === "string" ? entryId : "",
      text,
      ts: typeof message.timestamp === "string" || typeof message.timestamp === "number" ? message.timestamp : null,
    });
    if (out.length >= limit) break;
  }
  return out;
}

const REQUIRED_TABLES = ["sessions", "messages"] as const;

/** Opens the first candidate that exists and looks like a session index. */
export function openIndexDb(candidates: readonly string[]): IndexHandle | null {
  for (const path of candidates) {
    if (!existsSync(path)) continue;
    let db: InstanceType<typeof DatabaseSync> | null = null;
    try {
      db = new DatabaseSync(path, { readOnly: true });
      db.exec("PRAGMA busy_timeout = 2000");
      const tables = new Set(
        (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((row) => row.name),
      );
      if (!REQUIRED_TABLES.every((table) => tables.has(table))) {
        db.close();
        continue;
      }
      return { db, path };
    } catch {
      try { db?.close(); } catch { /* already closed */ }
    }
  }
  return null;
}

interface Row {
  session_id: string;
  entry_id: string | null;
  text: string;
  ts: string | null;
  name: string | null;
  cwd: string | null;
  modified: string | null;
  archived: number | null;
}

function toItem(row: Row): PromptItem {
  return {
    sessionId: row.session_id,
    entryId: row.entry_id ?? "",
    text: row.text,
    ts: row.ts,
    sessionTitle: row.name ?? "",
    cwd: row.cwd ?? "",
    modified: row.modified ?? "",
    archived: row.archived === 1,
  };
}

/** Every whitespace-separated term as a quoted FTS phrase, AND-joined. */
export function ftsQuery(query: string): string {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  return terms.map((term) => `"${term.replace(/"/g, '""')}"`).join(" AND ");
}

function likePattern(query: string): string {
  return `%${query.trim().replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/**
 * Searches indexed prompts of one archive bucket. Long-enough terms use the
 * trigram FTS; shorter ones fall back to a LIKE scan. The FTS table stores no
 * entry id, so a hit is anchored back to its message row by (session, text).
 */
export function searchIndexPrompts(handle: IndexHandle, query: string, opts: { archived: boolean; limit?: number }): PromptItem[] {
  const limit = clampLimit(opts.limit);
  const archived = opts.archived ? 1 : 0;
  const q = query.trim();
  if (!q) return recentIndexPrompts(handle, opts);
  const { db } = handle;
  const terms = q.split(/\s+/).filter(Boolean);
  if (terms.every((term) => term.length >= 3)) {
    try {
      const rows = db.prepare(
        `SELECT f.session_id, f.text, s.name, s.cwd, s.modified, s.archived
         FROM fts f JOIN sessions s ON s.id = f.session_id
         WHERE f.fts MATCH ? AND f.role = 'user' AND s.archived = ?
         ORDER BY bm25(f.fts) LIMIT ?`,
      ).all(ftsQuery(q), archived, limit) as Array<Omit<Row, "entry_id" | "ts">>;
      const anchor = db.prepare("SELECT entry_id, ts FROM messages WHERE session_id = ? AND text = ? AND role = 'user' ORDER BY rowid LIMIT 1");
      const out: PromptItem[] = [];
      const seen = new Set<string>();
      for (const row of rows) {
        const meta = anchor.get(row.session_id, row.text) as { entry_id: string; ts: string | null } | undefined;
        const key = `${row.session_id}:${meta?.entry_id ?? row.text}`;
        if (seen.has(key)) continue;
        seen.add(key);
        out.push(toItem({ ...row, entry_id: meta?.entry_id ?? null, ts: meta?.ts ?? null }));
      }
      return out;
    } catch {
      // Older schema without fts / a broken tokenizer: the LIKE path below.
    }
  }
  const rows = db.prepare(
    `SELECT m.session_id, m.entry_id, m.text, m.ts, s.name, s.cwd, s.modified, s.archived
     FROM messages m JOIN sessions s ON s.id = m.session_id
     WHERE m.role = 'user' AND s.archived = ? AND m.text LIKE ? ESCAPE '\\'
     ORDER BY s.modified DESC, m.rowid DESC LIMIT ?`,
  ).all(archived, likePattern(q), limit) as unknown as Row[];
  return rows.map(toItem);
}

/**
 * Empty query: the newest prompts of the newest sessions in the bucket. One
 * small query per session keeps it off the 420k-row messages scan.
 */
export function recentIndexPrompts(handle: IndexHandle, opts: { archived: boolean; limit?: number }): PromptItem[] {
  const limit = clampLimit(opts.limit);
  const archived = opts.archived ? 1 : 0;
  const { db } = handle;
  const sessions = db.prepare(
    "SELECT id, name, cwd, modified, archived FROM sessions WHERE archived = ? ORDER BY modified DESC LIMIT 20",
  ).all(archived) as Array<{ id: string; name: string | null; cwd: string | null; modified: string | null; archived: number | null }>;
  const latest = db.prepare(
    "SELECT session_id, entry_id, text, ts FROM messages WHERE session_id = ? AND role = 'user' ORDER BY rowid DESC LIMIT 3",
  );
  const out: PromptItem[] = [];
  for (const session of sessions) {
    const rows = latest.all(session.id) as Array<{ session_id: string; entry_id: string; text: string; ts: string | null }>;
    for (const row of rows) {
      out.push(toItem({
        ...row,
        name: session.name,
        cwd: session.cwd,
        modified: session.modified,
        archived: session.archived,
      }));
      if (out.length >= limit) return out;
    }
  }
  return out;
}
