/**
 * aiti-cmd · pi-commands —— pi-web agent 会话运行中命令的实时视图
 *
 * 数据源：agent 会话事件（tool_execution_start / update / end）进程内直连订阅。
 *   - `!` / `!!` commands run through the wrapper's bash command (executeBash) and produce
 *     no tool_execution_* events; the wrapper brackets them with
 *     bash_execution_start / bash_output / bash_execution_end, which this module takes too
 *     (`shell` marks the row, and kill calls abortBash instead of aborting the whole turn).
 *   - Subscription entry points, in order:
 *     1) official AgentSessionInfo.subscribeEvent / abort / abortBash (the pi-web "plan M"
 *        agent extension point: lib/ext/types.ts + rpc-manager dispatch)
 *     2) fallback globalThis.__piSessions (rpc-manager's wrapper registry, which survives hot
 *        reloads): wrapper.onEvent plus wrapper.send({type:"abort"}) — present on older builds
 *        that predate info.abort.
 *   - tool_execution_update 的 partialResult.content[].text 是「到目前为止的滚动输出」
 *     （pi-core bash 工具 100ms 节流）。agent events 的 SSE 出口过滤了该事件类型，
 *     浏览器看不到；本模块在进程内原样拿到，按 per-连接 diff 增量下发：
 *     {type:"data"} = 追加增量，{type:"replace"} = 全量重写（截断/最终结果改写时）。
 *   - kill: agent tool commands cannot be cancelled one by one — pi's abortBash only
 *     covers the `!` path (executeBash) — so kill aborts the turn (info.abort / wrapper
 *     send "abort"). The tool process dies, the run settles aborted, the session file and
 *     history stay. Parallel bash calls of one session stop together. A `!` row kills just
 *     that command through abortBash (the agent keeps going with the cancelled result).
 */
import { randomBytes } from "node:crypto";

const TEXT_MAX_BYTES = 512 * 1024;  // 单条命令输出保留上限（超出丢头部 + truncated 标记）
const DONE_TTL_MS = 5 * 60 * 1000;  // 已结束条目保留时长（供事后查看）
const DONE_KEEP_MAX = 50;           // 已结束条目数量上限（超出丢最旧）
const CMD_MAX_LEN = 20000;
/** How often output may refresh the list snapshot (the client's quiet clock reads lastOutputTs). */
const LIST_PUBLISH_MIN_MS = 2000;

export interface PiCmdEntry {
  id: string;                 // toolCallId / `!` command id
  sessionId: string;
  toolName: string;           // "bash"
  /** A `!` / `!!` composer command rather than a model tool call (`!!` keeps its output out of the model's context). */
  shell?: "!" | "!!";
  cmd: string;
  cwd?: string;
  startedTs: number;
  status: "running" | "done";
  isError?: boolean;
  endTs?: number;
  /** 订阅前已开始（错过 start 事件，命令原文未知，靠 update 兜底建条目） */
  lateJoin?: boolean;
  /**
   * When output last arrived, for the running list's quiet hint. The list snapshot is
   * published on start/end only, so setText republishes it (2s throttle) while a command
   * keeps printing — otherwise the client's clock would drift into a false alarm.
   */
  lastOutputTs: number;
  /** 当前已知全量输出（滚动窗；update 替换式更新） */
  text: string;
  truncated: boolean;
  /** 已发布到事件总线的全量基线（delta 衔接基准；快照 REST 返回它，配合 seq 无缝续流） */
  publishedText: string;
  /** 总线帧序号（每次发布 ++；客户端与快照去重用） */
  seq: number;
}

/** 从 partialResult / result 提取文本（content: [{type:"text",text}]） */
function extractText(payload: unknown): string {
  const content = (payload as { content?: unknown } | undefined | null)?.content;
  if (!Array.isArray(content)) return "";
  let out = "";
  for (const b of content) {
    if (b && typeof b === "object" && (b as { type?: string }).type === "text") {
      const t = (b as { text?: unknown }).text;
      if (typeof t === "string") out += t;
    }
  }
  return out;
}

// 帧主题：每个 agent 命令视图一个专属 type（cmd-<toolCallId>），列表快照固定 type。
// 初始全量 text（≤512KB 大消息）不走总线——快照走 REST /pi-commands/{id}；
// 总线只发实时增量（delta/replace 小帧）与状态。
const piTopic = (id: string) => "cmd-" + id;
const TOPIC_PILIST = "cmd-pilist";

export function createPiCommands(
  publish?: (type: string, data: Record<string, unknown>) => void,
  hooks?: {
    /** A new command entry exists (start of a bash tool call or `!` command). */
    onEntryStart?: (id: string) => void;
    onOutput?: (id: string) => void;
    onEntryEnd?: (id: string) => void;
  },
) {
  const sessions = new Map<string, { cwd?: string; unsubscribe?: () => void; abort?: () => void; abortBash?: () => void }>();
  const entries = new Map<string, PiCmdEntry>();
  let lastListPublishAt = 0;
  // aiti-event-bus 发布（缺席/异常静默；客户端降级旧 per-entry SSE）
  const pub = (type: string, data: Record<string, unknown>) => { try { publish?.(type, data); } catch {} };

  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" },
  });

  function summaryOf(e: PiCmdEntry) {
    return {
      id: e.id, sessionId: e.sessionId, toolName: e.toolName, cmd: e.cmd, cwd: e.cwd,
      shell: e.shell,
      status: e.status, startedTs: e.startedTs,
      lastOutputTs: e.lastOutputTs,
      durationMs: (e.status === "done" ? e.endTs ?? Date.now() : Date.now()) - e.startedTs,
      bytes: Buffer.byteLength(e.text, "utf8"), truncated: e.truncated,
      isError: e.isError, lateJoin: e.lateJoin || undefined,
    };
  }

  /** 列表快照（不 sweep，防 publishList→list→sweep→publishList 递归） */
  function snapshotList() {
    return [...entries.values()].sort((a, b) => b.startedTs - a.startedTs).map(summaryOf);
  }
  const publishList = () => {
    lastListPublishAt = Date.now();
    try { pub(TOPIC_PILIST, { evt: "pilist", commands: snapshotList() }); } catch {}
  };
  /** Output-driven list refresh, throttled: without it the client's lastOutputTs freezes at start/end. */
  const publishListThrottled = () => {
    if (Date.now() - lastListPublishAt < LIST_PUBLISH_MIN_MS) return;
    publishList();
  };

  /** 更新条目输出：总线按「已发布基线」发增量/全量（aiti-cmd 自管理发送 + 订阅保活停推） */
  function setText(e: PiCmdEntry, t: string) {
    const changed = t !== e.text;
    if (t.length > TEXT_MAX_BYTES) { t = t.slice(-TEXT_MAX_BYTES); e.truncated = true; }
    e.text = t;
    if (changed) { e.lastOutputTs = Date.now(); publishListThrottled(); }
    // 总线（aiti-cmd 自管理是否发送）：基线 = publishedText；delta 基于 publishedText
    // 单调推进，中途订阅者拿快照（publishedText@now + seq）后靠 seq 去重无缝衔接
    if (t.startsWith(e.publishedText)) {
      const delta = t.slice(e.publishedText.length);
      if (delta) { e.seq += 1; pub(piTopic(e.id), { evt: "data", seq: e.seq, data: delta }); e.publishedText = t; }
    } else {
      e.seq += 1; pub(piTopic(e.id), { evt: "replace", seq: e.seq, data: t }); e.publishedText = t;
    }
    // Follow hook: the full-log viewer pumps new tee bytes on the same topic,
    // driven by this already-throttled output event (no watcher, no new topic).
    try { hooks?.onOutput?.(e.id); } catch { /* follow must not break the stream */ }
  }

  function finishEntry(e: PiCmdEntry, isError: boolean) {
    if (e.status === "done") return;
    e.status = "done";
    e.endTs = Date.now();
    e.isError = isError;
    pub(piTopic(e.id), { evt: "exit", isError, durationMs: e.endTs - e.startedTs, truncated: e.truncated });
    try { hooks?.onEntryEnd?.(e.id); } catch { /* viewer teardown must not break the exit path */ }
    publishList();
  }

  function handleEvent(sessionId: string, ev: unknown) {
    const e = ev as {
      type?: string; toolCallId?: unknown; toolName?: unknown; args?: unknown; partialResult?: unknown; result?: unknown; isError?: unknown;
      // `!` / `!!` frames (bash_execution_* / bash_output), see PiWebAgentEvent.
      id?: unknown; command?: unknown; excludeFromContext?: unknown; cwd?: unknown; exitCode?: unknown; cancelled?: unknown; durationMs?: unknown; error?: unknown; output?: unknown;
    } | null | undefined;
    if (!e || typeof e.type !== "string") return;
    if (e.type === "bash_execution_start" || e.type === "bash_output" || e.type === "bash_execution_end") {
      handleShellEvent(sessionId, e);
      return;
    }
    const id = String(e.toolCallId ?? "");
    if (e.type === "tool_execution_start" && e.toolName === "bash") {
      if (!id || entries.has(id)) return;
      const cmd = String((e.args as { command?: unknown } | undefined)?.command ?? "");
      const entry: PiCmdEntry = {
        id, sessionId, toolName: "bash", cmd: cmd.slice(0, CMD_MAX_LEN),
        cwd: sessions.get(sessionId)?.cwd,
        startedTs: Date.now(), status: "running", text: "", truncated: false,
        publishedText: "", seq: 0, lastOutputTs: Date.now(),
      };
      entries.set(id, entry);
      publishList();
      try { hooks?.onEntryStart?.(id); } catch { /* follow must not break the stream */ }
    } else if (e.type === "tool_execution_update") {
      if (e.toolName !== "bash" || !id) return;
      // 订阅晚于 start（扩展 reload / lateCatchUp 前已在跑）→ 建兜底条目，命令原文未知
      const entry = entries.get(id) ?? ensureLateEntry(id, sessionId);
      if (entry.status !== "running") return;
      const text = extractText(e.partialResult);
      if (!text) return;
      setText(entry, text);
    } else if (e.type === "tool_execution_end") {
      if (e.toolName !== "bash" || !id) return;
      const entry = entries.get(id) ?? ensureLateEntry(id, sessionId);
      if (entry.status === "done") return;
      // 最终结果（截断后的规范输出）可能与滚动窗不同 → replace 语义下发
      const finalText = extractText(e.result);
      if (finalText) setText(entry, finalText);
      finishEntry(entry, !!e.isError);
    }
  }

  type ShellEvent = { type?: string; id?: unknown; command?: unknown; excludeFromContext?: unknown; cwd?: unknown; exitCode?: unknown; cancelled?: unknown; durationMs?: unknown; error?: unknown; output?: unknown };

  /** The one `!` / `!!` command a session may run at a time (the wrapper refuses a second). */
  function runningShellEntry(sessionId: string): PiCmdEntry | undefined {
    for (const entry of entries.values()) {
      if (entry.sessionId === sessionId && entry.status === "running" && entry.shell) return entry;
    }
    return undefined;
  }

  /**
   * `!` / `!!` commands: the wrapper brackets executeBash with bash_execution_start / _end and
   * streams the output tail as bash_output. pi itself emits neither (only the per-chunk
   * `bash_execution_update`, which never leaves the process).
   */
  function handleShellEvent(sessionId: string, e: ShellEvent) {
    const id = String(e.id ?? "");
    if (e.type === "bash_execution_start") {
      if (!id || entries.has(id)) return;
      const entry: PiCmdEntry = {
        id, sessionId, toolName: "bash", shell: e.excludeFromContext === true ? "!!" : "!",
        cmd: String(e.command ?? "").slice(0, CMD_MAX_LEN),
        cwd: typeof e.cwd === "string" ? e.cwd : sessions.get(sessionId)?.cwd,
        startedTs: Date.now(), status: "running", text: "", truncated: false,
        publishedText: "", seq: 0, lastOutputTs: Date.now(),
      };
      entries.set(id, entry);
      publishList();
      try { hooks?.onEntryStart?.(id); } catch { /* follow must not break the stream */ }
      return;
    }
    if (e.type === "bash_output") {
      // The tail so far, replaced as it grows (setText keeps a prefix as a delta). An id-less
      // frame comes from a wrapper older than this module; the entry then has to be found by
      // session, and one missing altogether is the subscription arriving mid-command.
      const output = typeof e.output === "string" ? e.output : "";
      const entry = (id ? entries.get(id) : undefined)
        ?? runningShellEntry(sessionId)
        ?? ensureLateEntry(id || `shell-${sessionId}-${Date.now()}`, sessionId, "!");
      if (entry.status === "running" && output) setText(entry, output);
      return;
    }
    // bash_execution_end: a subscription that started mid-command has no entry yet.
    const entry = (id ? entries.get(id) : undefined)
      ?? runningShellEntry(sessionId)
      ?? ensureLateEntry(id || `shell-${sessionId}-${Date.now()}`, sessionId);
    if (!entry || entry.status === "done") return;
    if (!entry.cmd && typeof e.command === "string") entry.cmd = e.command.slice(0, CMD_MAX_LEN);
    entry.shell ??= e.excludeFromContext === true ? "!!" : "!";
    const exitCode = typeof e.exitCode === "number" ? e.exitCode : null;
    // Stopping it on purpose is not a failure; a non-zero exit (or never starting) is.
    const isError = e.error !== undefined || (exitCode !== null && exitCode !== 0);
    finishEntry(entry, isError);
  }

  /** update/end 到达但没有对应条目（订阅晚于 start）→ 建兜底条目，命令原文未知 */
  function ensureLateEntry(id: string, sessionId: string, shell?: "!" | "!!"): PiCmdEntry {
    let entry = entries.get(id);
    if (!entry) {
      entry = {
        id, sessionId, toolName: "bash", shell, cmd: "", cwd: sessions.get(sessionId)?.cwd,
        startedTs: Date.now(), status: "running", text: "", truncated: false,
        publishedText: "", seq: 0, lastOutputTs: Date.now(),
        lateJoin: true,
      };
      entries.set(id, entry);
      publishList();
      try { hooks?.onEntryStart?.(id); } catch { /* follow must not break the stream */ }
    }
    return entry;
  }

  /**
   * Subscribe one agent session (onAgentSession callback / lateCatchUp sweep).
   * Preferred: official info.subscribeEvent plus info.abort. Older hosts have no
   * info.abort, so the wrapper registry's send("abort") is tried next — it exists on
   * every build. abortBash is the last resort only (`!` commands; a tool command's
   * process only dies with the turn).
   */
  function attach(info: { sessionId: string; cwd?: string; subscribeEvent?: (l: (e: unknown) => void) => () => void; abort?: () => void; abortBash?: () => void }) {
    const sid = String(info.sessionId || "");
    if (!sid || sessions.has(sid)) return;
    let unsubscribe: (() => void) | undefined;
    let abort: (() => void) | undefined;
    let abortBash: (() => void) | undefined;
    try {
      if (typeof info.subscribeEvent === "function") unsubscribe = info.subscribeEvent((ev) => handleEvent(sid, ev));
      if (typeof info.abort === "function") abort = () => { try { info.abort?.(); } catch {} };
      if (typeof info.abortBash === "function") abortBash = () => { try { info.abortBash?.(); } catch {} };
    } catch {}
    if (!unsubscribe || !abort) {
      try {
        const w = (globalThis as unknown as { __piSessions?: Map<string, { onEvent?: (l: (e: unknown) => void) => () => void; cwd?: unknown; send?: (cmd: unknown) => Promise<unknown> } | undefined> }).__piSessions?.get?.(sid);
        if (w) {
          if (!unsubscribe && typeof w.onEvent === "function") unsubscribe = w.onEvent((ev) => handleEvent(sid, ev));
          if (!abort && typeof w.send === "function") abort = () => { void w.send?.({ type: "abort" }).catch(() => {}); };
        }
      } catch {}
    }
    if (!abort && typeof info.abortBash === "function") abort = () => { try { info.abortBash?.(); } catch {} };
    sessions.set(sid, { cwd: info.cwd, unsubscribe, abort, abortBash });
  }

  /** 扩展加载/reload 晚于 wrapper 创建：扫描 registry 补订阅（幂等） */
  function lateCatchUp() {
    try {
      const reg = (globalThis as unknown as { __piSessions?: Map<string, unknown> }).__piSessions;
      if (!reg || typeof reg.forEach !== "function") return;
      reg.forEach((w: unknown, sid: string) => {
        if (sessions.has(sid)) return;
        attach({ sessionId: sid, cwd: typeof (w as { cwd?: unknown })?.cwd === "string" ? (w as { cwd?: string }).cwd : undefined });
      });
    } catch {}
  }

  /** 会话销毁：退订 + 在跑条目收尾（wrapper 空闲 10min 回收 / 手动 shutdown） */
  function detach(sessionId: string) {
    const s = sessions.get(sessionId);
    if (!s) return;
    try { s.unsubscribe?.(); } catch {}
    sessions.delete(sessionId);
    for (const e of entries.values()) {
      if (e.sessionId === sessionId && e.status === "running") finishEntry(e, true);
    }
  }

  /** 惰性清理：过期/超量 done 条目 */
  function sweep() {
    const now = Date.now();
    const done = [...entries.values()].filter((e) => e.status === "done").sort((a, b) => (a.endTs ?? 0) - (b.endTs ?? 0));
    let removed = 0;
    for (const e of done) {
      const age = now - (e.endTs ?? 0);
      if (age > DONE_TTL_MS) { entries.delete(e.id); removed++; }
    }
    while (done.length > DONE_KEEP_MAX) { const e = done.shift()!; entries.delete(e.id); removed++; }
    if (removed) publishList(); // 列表快照推送（snapshotList 不 sweep，无递归）
  }

  // 定时清理：不等 list() 被调（否则无人开面板时 done 条目会持续堆积）；
  // unref 防阻拦进程退出；dispose() 时停表（防 reload 后旧闭包泄漏）
  const sweepTimer = setInterval(() => { try { sweep(); } catch {} }, 60_000);
  (sweepTimer as unknown as { unref?: () => void }).unref?.();

  /** 扩展 shutdown：停定时器 + 全部退订收尾 */
  function dispose() {
    clearInterval(sweepTimer);
    for (const sid of [...sessions.keys()]) detach(sid);
  }

  function list() {
    sweep();
    return snapshotList();
  }

  /**
   * 初始快照（REST；大消息不走 event-bus，订阅方先订阅后拉这个）。
   * text 返回已发布基线 publishedText（而非 e.text）——与后续 delta 帧严格衔接，
   * 配合 seq 去重：客户端 reset 重写基线后，只收 seq 更大的帧。
   */
  function get(id: string, metaOnly = false) {
    lateCatchUp();
    const e = entries.get(id);
    if (!e) return null;
    // metaOnly：轻量摘要（无 text）——客户端状态定案用，死命令免拉全量文本
    return { ...summaryOf(e), seq: e.seq, ...(metaOnly ? {} : { text: e.publishedText }) };
  }

  function kill(id: string) {
    lateCatchUp();
    const e = entries.get(id);
    if (!e) return json({ ok: false, error: "unknown pi-command" }, 404);
    if (e.status !== "running") return json({ ok: false, error: "command already finished" }, 409);
    const s = sessions.get(e.sessionId);
    // A `!` row stops just that command (abortBash); a tool call has no per-call cancel, so its
    // process only dies with the turn.
    const stop = e.shell ? s?.abortBash : s?.abort;
    if (!stop) return json({ ok: false, error: e.shell ? "session unreachable (no abortBash)" : "session unreachable (no wrapper / official abort)" }, 409);
    try { stop(); } catch (err) {
      console.error("[aiti-cmd] pi-command abort failed:", err);
      return json({ ok: false, error: "abort failed (see server log)" });
    }
    // The exit arrives through bash_execution_end / tool_execution_end -> the exit frame.
    return json({ ok: true, aborting: true });
  }

  function diag() {
    return {
      attached: sessions.size,
      subscribed: [...sessions.values()].filter((s) => s.unsubscribe).length,
      running: [...entries.values()].filter((e) => e.status === "running").length,
      done: [...entries.values()].filter((e) => e.status === "done").length,
    };
  }

  return { attach, detach, lateCatchUp, handleEvent, ensureLateEntry, list, get, kill, diag, dispose };
}

export type PiCommands = ReturnType<typeof createPiCommands>;
