/**
 * session-manager — Claude-Code-family JSONL adapter (Claude Code + Qoder).
 *
 * Both tools store one .jsonl per session under `<root>/<cwd-encoded>/`:
 *   ~/.claude/projects/-home-wind-workspace-x/<uuid>.jsonl
 *   ~/.qoder/projects/-home-wind-workspace-x/<uuid>.jsonl
 *
 * Line shape (verified 2026-08 against real files of both tools):
 *   {type:"user"|"assistant"|"queue-operation"|..., message:{role,content},
 *    timestamp, cwd, sessionId, uuid, isSidechain?, isMeta?}
 * Content: string OR array of blocks ({type:"text",text}|{type:"tool_use",
 *   name,input}|{type:"tool_result",content}|{type:"thinking",...}|{type:"image"}).
 *
 * Tolerance rule (plan §7): unknown line types are skipped; a dirty line never
 * drops the whole session. Sidechain (subagent) lines are filtered from the
 * main timeline; isMeta injected caveats are skipped too.
 */
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";
import type { AgentAdapter, ExtSessionRef, ExtSourceProbe } from "./types.ts";
import { statFreshList } from "./fresh.ts";
import type { IndexedMessage } from "../session-file.ts";

const SID_RE = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/i;

interface ParsedLine {
  type?: string;
  timestamp?: string;
  cwd?: string;
  sessionId?: string;
  isSidechain?: boolean;
  isMeta?: boolean;
  /** User rename in the CLI's own UI, persisted as a standalone line (Qoder; Claude Code alike). */
  customTitle?: string;
  message?: { role?: string; content?: unknown; model?: unknown };
}

/** 工具结果进回放的上限（接管时整段历史一次性进 handle 内存，单条巨型输出会撑爆负载）。 */
const TOOL_RESULT_MAX = 4000;

/** Append one JSONL record without fusing it to a trailing partial line: a CLI
 *  killed mid-write can leave the file without its final newline, and a bare append
 *  would then corrupt that last record (the reader loses both lines). */
function appendJsonLine(path: string, line: string): void {
  let needsBreak = false;
  try {
    const size = statSync(path).size;
    if (size > 0) {
      const fd = openSync(path, "r");
      try {
        const b = Buffer.alloc(1);
        readSync(fd, b, 0, 1, size - 1);
        needsBreak = b[0] !== 0x0a;
      } finally { closeSync(fd); }
    }
  } catch { /* size/last byte unreadable → plain append is the best effort */ }
  appendFileSync(path, (needsBreak ? "\n" : "") + line + "\n");
}

/** tool_result.content：字符串或 text 块数组两种形态 → 纯文本。 */
function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const b of content) {
    if (b && typeof b === "object" && (b as { type?: string }).type === "text"
      && typeof (b as { text?: unknown }).text === "string") parts.push((b as { text: string }).text);
  }
  return parts.join("\n");
}

/** tool_use.input：对象直取；JSON 字符串解析；其余 → null（结构化让位给 🛠 文本行）。 */
function toolInput(input: unknown): Record<string, unknown> | null {
  if (input && typeof input === "object" && !Array.isArray(input)) return input as Record<string, unknown>;
  if (typeof input === "string" && input.trim()) {
    try {
      const parsed = JSON.parse(input) as unknown;
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed as Record<string, unknown>;
    } catch { /* 非 JSON 入参 */ }
  }
  return null;
}

function blockText(content: unknown): { text: string; thinking?: string; toolName?: string; tool?: IndexedMessage["tool"] } {
  if (typeof content === "string") return { text: content };
  if (!Array.isArray(content)) return { text: "" };
  const parts: string[] = [];
  const thoughts: string[] = [];
  let toolName: string | undefined;
  let tool: IndexedMessage["tool"] | undefined;
  let toolCount = 0;
  let hasText = false;
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    const blk = b as Record<string, unknown>;
    if (blk.type === "text" && typeof blk.text === "string") {
      parts.push(blk.text);
      hasText = true;
    } else if (blk.type === "thinking" && typeof blk.thinking === "string" && blk.thinking.trim()) {
      thoughts.push(blk.thinking);
    } else if (blk.type === "tool_use" && typeof blk.name === "string") {
      toolCount++;
      toolName ??= blk.name;
      const args = typeof blk.input === "string" ? blk.input : blk.input ? JSON.stringify(blk.input) : "";
      parts.push(`🛠 ${blk.name}${args ? ` ${args.slice(0, 400)}` : ""}`);
      tool ??= {
        ...(typeof blk.id === "string" && blk.id ? { callID: blk.id } : {}),
        name: blk.name,
        input: toolInput(blk.input) ?? {},
      };
    }
    // tool_result/image blocks are handled by the caller (tool pairing / imageAttachments).
  }
  // 单工具且该行无正文才带 tool：消费方（seedHistory）命中 tool 就跳过 text，混排行带上
  // 会把正文丢掉。CC 族实测从不混排（2026-09-21 抽样 40 个会话 2596 条工具行 0 例）。
  return {
    text: parts.join("\n"),
    ...(thoughts.length ? { thinking: thoughts.join("\n\n") } : {}),
    ...(toolName ? { toolName } : {}),
    ...(toolCount === 1 && !hasText ? { tool } : {}),
  };
}

/** Per-row inline image cap: the parsed rows land in the index/cache, and one full-page
 *  screenshot is easily tens of megabytes of base64. Oversized inline images are dropped
 *  (a remote URL stays a URL, so it costs nothing here). */
const INLINE_IMAGE_MAX_CHARS = 8 * 1024 * 1024;

function imageMimeFromUrl(url: string): string {
  const m = /\.(png|jpe?g|gif|webp|bmp|svg)(?:[?#]|$)/i.exec(url);
  const ext = (m?.[1] ?? "").toLowerCase();
  if (!ext) return "image/png";
  if (ext === "jpg" || ext === "jpeg") return "image/jpeg";
  if (ext === "svg") return "image/svg+xml";
  return `image/${ext}`;
}

/**
 * Image blocks on a conversation row → IndexedMessage.images.
 *
 * Two shapes occur in this family: the API form (`{type:"image",source:{type:"base64",
 * media_type,data}}`) and the URL form the CLIs produce after uploading a pasted
 * screenshot to their own object storage (Qoder → signed, time-limited OSS URLs).
 * `dataUrl` therefore holds a real `data:` URL when the bytes are inline, else the
 * remote URL — consumers pick the matching pi image source.
 */
function imageAttachments(content: unknown): IndexedMessage["images"] {
  if (!Array.isArray(content)) return undefined;
  const out: NonNullable<IndexedMessage["images"]> = [];
  for (const b of content) {
    if (!b || typeof b !== "object") continue;
    const blk = b as Record<string, unknown>;
    if (blk.type !== "image") continue;
    const rawSource = blk.source;
    const source = rawSource && typeof rawSource === "object" && !Array.isArray(rawSource)
      ? rawSource as Record<string, unknown>
      : null;
    let dataUrl = "";
    let mime = "";
    if (source?.type === "base64" && typeof source.data === "string" && source.data) {
      if (source.data.length > INLINE_IMAGE_MAX_CHARS) continue;
      mime = typeof source.media_type === "string" ? source.media_type : "image/png";
      dataUrl = `data:${mime};base64,${source.data}`;
    } else if (source?.type === "url" && typeof source.url === "string" && source.url) {
      mime = typeof source.media_type === "string" ? source.media_type : imageMimeFromUrl(source.url);
      dataUrl = source.url;
    } else if (typeof blk.data === "string" && blk.data) {
      // pi-ai's flat on-disk form ({data, mimeType}) — same bytes, different keys.
      if (blk.data.length > INLINE_IMAGE_MAX_CHARS) continue;
      mime = typeof blk.mimeType === "string" ? blk.mimeType : "image/png";
      dataUrl = `data:${mime};base64,${blk.data}`;
    }
    if (!dataUrl) continue;
    out.push({ mime: mime || "image/png", dataUrl });
  }
  return out.length ? out : undefined;
}

export function createClaudeLikeAdapter(
  id: string,
  label: string,
  homeSubpath: string,
  projectsDir: string,
  opts?: { rename?: boolean },
): AgentAdapter {
  const root = () => join(homedir(), homeSubpath, projectsDir);
  const renameable = opts?.rename === true;
  return {
    id,
    label,
    // Parser revision 1: custom-title → meta.name. Index rows written before this
    // hold no name and their files never change again, so the source manager forces
    // one full re-parse per source whose stored epoch is behind (ext-sources).
    parseEpoch: 1,
    roots() {
      const r = root();
      return existsSync(r) ? [r] : [];
    },

    probe(): ExtSourceProbe {
      const r = root();
      if (!existsSync(r)) return { ok: false, count: 0, watermarkMs: 0 };
      let count = 0;
      let watermarkMs = 0;
      try {
        for (const dir of readdirSync(r)) {
          const d = join(r, dir);
          let st;
          try { st = statSync(d); } catch { continue; }
          if (!st.isDirectory()) continue;
          watermarkMs = Math.max(watermarkMs, st.mtimeMs);
          try {
            for (const f of readdirSync(d)) {
              if (!f.endsWith(".jsonl")) continue;
              count++;
              try { watermarkMs = Math.max(watermarkMs, statSync(join(d, f)).mtimeMs); } catch { /* raced */ }
            }
          } catch { /* unreadable project dir */ }
        }
      } catch { /* unreadable root */ }
      return { ok: true, count, watermarkMs };
    },

    listFresh() { return statFreshList(this.list()); },

    // ── A03 真归档原语（文件型 artifact 粒度）：快照原始字节 → unlink → 原路径写回。
    //  核查点（§4 表）：claude-like 家族无 __store.db 类 sidecar 索引——删文件即从源消失。──
    capabilities: {
      remove: true, putBack: true, granularity: "artifact",
      ...(renameable ? { rename: true } : {}),
    },
    snapshot(ref) {
      try { return { bytes: readFileSync(ref.path), layout: ref.path }; } catch { return null; }
    },
    removeSession(ref) {
      rmSync(ref.path, { force: true }); // 幂等：不存在=成功
    },
    putBack(_sid, snap) {
      mkdirSync(dirname(snap.layout), { recursive: true });
      writeFileSync(snap.layout, snap.bytes);
    },
    // CLI /rename 的持久化形态：向 JSONL 追加一行 custom-title（last write wins，
    // parse() 已在读取侧收口）。不重写整文件——外部 CLI 可能正持有该文件顺序追加，
    // 整文件替换会丢它未落盘的尾行；append 与 CLI 自身的 rename 写路径同形。
    ...(renameable ? {
      renameSession(ref: ExtSessionRef, name: string) {
        appendJsonLine(ref.path, JSON.stringify({ type: "custom-title", sessionId: ref.sid, customTitle: name }));
      },
    } : {}),
    list(): ExtSessionRef[] {
      const out: ExtSessionRef[] = [];
      const r = root();
      if (!existsSync(r)) return out;
      for (const dir of readdirSync(r)) {
        const d = join(r, dir);
        try {
          if (!statSync(d).isDirectory()) continue;
        } catch { continue; }
        for (const f of readdirSync(d)) {
          const m = SID_RE.exec(f);
          if (m) out.push({ sid: m[1], path: join(d, f) });
        }
      }
      return out;
    },

    parse(ref): ReturnType<AgentAdapter["parse"]> {
      let raw: string;
      try { raw = readFileSync(ref.path, "utf8"); } catch { return null; }
      if (!raw) return null;
      let created = "";
      let modified = "";
      let cwd = decodeCwdFromPath(ref.path);
      // jsonl 行内 cwd 是权威（目录名含 - 时路径解码有损：dl-carbon-expert-all →
      // dl/carbon/expert/all，2026-09-16 实测咬人——冷恢复/resume 工作区对齐用它）。
      let recordCwd = "";
      let firstMessage = "";
      let lastMessage = "";
      let model = "";
      let customTitle = "";
      let messageCount = 0;
      const messages: IndexedMessage[] = [];
      // callID → 已发出的结构化工具行（tool_result 落在其后的 user 行，回填 output/isError）。
      const openTools = new Map<string, IndexedMessage["tool"]>();
      // A thinking row carries no body text: attach it to the next assistant row that has
      // content (a tool row counts — the thought precedes that call/answer). A row of its own
      // would render an empty bubble in the viewer and inflate messageCount.
      let pendingThinking: string[] = [];

      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        let e: ParsedLine;
        try { e = JSON.parse(line) as ParsedLine; } catch { continue; }
        // A rename in the CLI's own session list is persisted as a standalone line
        // {"type":"custom-title","customTitle":"…"} (Qoder writes it; Claude Code uses the
        // same shape) — it carries the session's real display name. Without this branch the
        // name never reaches meta.name and the index falls back to the first message.
        if (e.type === "custom-title") {
          const title = typeof e.customTitle === "string" ? e.customTitle.trim() : "";
          if (title) customTitle = title; // last write wins (renames append)
          continue;
        }
        // Only user/assistant conversation lines carry a message payload.
        if ((e.type !== "user" && e.type !== "assistant") || !e.message || typeof e.message.role !== "string") continue;
        if (e.isSidechain) continue; // subagent side-chain — not the main timeline
        if (e.timestamp) {
          if (!created) created = e.timestamp;
          if (e.timestamp > modified) modified = e.timestamp;
        }
        if (e.cwd && !recordCwd) recordCwd = e.cwd;

        // 工具结果先配对再走正文（这类 user 行正文为空，下面会被跳过）。
        if (Array.isArray(e.message.content)) {
          for (const b of e.message.content as Array<Record<string, unknown>>) {
            if (!b || b.type !== "tool_result") continue;
            const open = openTools.get(String(b.tool_use_id ?? ""));
            if (!open) continue;
            openTools.delete(String(b.tool_use_id ?? ""));
            const out = toolResultText(b.content).trim();
            if (!out) continue;
            open.output = out.slice(0, TOOL_RESULT_MAX);
            if (b.is_error === true) open.isError = true;
          }
        }

        if (e.isMeta) continue; // injected caveats/command echoes — noise in the viewer
        const role = e.message.role === "assistant" ? "assistant" : "user";
        // 会话真实模型：最近一条 assistant 行的 message.model（CC jsonl 实测带，如 "glm-5.2"）
        if (role === "assistant" && typeof e.message.model === "string" && e.message.model) model = e.message.model;
        const { text, thinking, toolName, tool } = blockText(e.message.content);
        if (thinking) {
          if (role === "assistant") pendingThinking.push(thinking);
        }
        // An image-only prompt (pasted screenshot, no caption) is a real row: dropping it on
        // "no text" took the user's message out of the transcript entirely.
        const images = imageAttachments(e.message.content);
        if (!text.trim() && !images?.length) continue;
        // A user row does not consume pending thoughts (they belong to the assistant side);
        // an assistant row without any thinking of its own inherits what came before it.
        const attached = role === "assistant" && pendingThinking.length ? pendingThinking.join("\n\n") : "";
        if (attached) pendingThinking = [];
        messageCount++;
        if (!firstMessage && role === "user") firstMessage = (text || "[image]").slice(0, 500);
        if (text) lastMessage = text;
        messages.push({
          entryId: `${messageCount}`,
          role,
          ts: e.timestamp ?? null,
          text,
          ...(attached ? { thinking: attached } : {}),
          ...(images ? { images } : {}),
          ...(toolName ? { toolName } : {}),
          ...(tool ? { tool } : {}),
        });
        if (tool?.callID) openTools.set(tool.callID, tool);
      }

      if (!messages.length) return null;
      const nowIso = new Date().toISOString();
      return {
        meta: {
          path: ref.path,
          id: ref.sid,
          cwd: recordCwd || cwd || "",
          created: created || nowIso,
          modified: modified || created || nowIso,
          messageCount,
          firstMessage: firstMessage || "(no messages)",
          lastMessage,
          ...(model ? { model } : {}),
          ...(customTitle ? { name: customTitle } : {}),
        },
        messages,
      };
    },
  };
}

/** `-home-wind-workspace-x` → `/home/pi/workspace/x` (best effort). */
function decodeCwdFromPath(path: string): string {
  const m = path.match(/projects[/\\](-[^/\\]+)[/\\]/);
  if (!m) return "";
  return "/" + m[1].replace(/^-/, "").replace(/-/g, "/");
}
