/**
 * session-manager · 查看器消息区（归档 ArchivedViewer / 外部 ExtViewer 共用）——聊天式布局。
 *
 * 用户消息右侧气泡、助手左侧气泡（配色沿用主聊天窗 --user-bg/--assistant-bg/--tool-bg），
 * 工具结果折叠为紧凑卡；时间角标 + 跨天日期分隔；模型徽标；图片缩略图；单条复制；
 * 超长折叠；🧑/🤖/🛠 角色过滤；搜索高亮；⤒/⤓ 顶底跳转。
 * 规则细节见 docs/session-manager-viewer-chat-plan.md §3。
 *
 * 输入形状 = 服务端归一化 IndexedMessage（lib/session-file.ts）：归档 pi jsonl 与各外部
 * adapter 同一形状，本组件不区分来源。
 *
 * Rows mount per page (viewer-window.ts): archived sessions carry 2k-13k rows, mounting them all
 * at once blocks the main thread for seconds.
 */
import { useState, useEffect, useRef, useLayoutEffect, useMemo, useCallback, memo } from "react";
import { t, apiUrl } from "./host-shim";
import { useSearchHistory } from "@aiti-ai/ext-shared/use-search-history";
import { SEARCH_HISTORY_CATEGORIES } from "@aiti-ai/ext-shared/search-history-categories";
import { SearchHistoryField } from "@aiti-ai/ext-shared/search-history-ui";
import { highlight, ensureReadability, inputStyle, AGENT_META } from "./helpers";
import {
  type ViewerRole as Role, TOOL_MAX_LINES, TOOL_PREVIEW_CHARS,
  roleOf, isToolCard, bucketOf, dayKey, fmtTime, shortModel, countLines, firstLine,
  isLong, clampText, splitToolLines, toolCardText, searchHaystack,
} from "./viewer-text";
import {
  VIEWER_PAGE_SIZE, nextVisibleCount, restoreFromTail, tailDistance, viewerWindow,
} from "./viewer-window";

export interface ViewerMsg {
  entryId?: string;
  role: string;
  ts?: string | null;
  model?: string;
  provider?: string;
  toolName?: string;
  text?: string;
  thinking?: string;
  images?: Array<{ mime: string; filename?: string; dataUrl: string }>;
  tool?: { callID?: string; name: string; input: Record<string, unknown> | null; output?: string; isError?: boolean };
}

const AVATAR = 22;
const AVATAR_GAP = 6;

function fallbackCopy(text: string): boolean {
  try {
    const ta = document.createElement("textarea");
    ta.value = text;
    ta.style.position = "fixed";
    ta.style.opacity = "0";
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand("copy");
    document.body.removeChild(ta);
    return ok;
  } catch { return false; }
}

/* ── 样式 ── */

const proseStyle = { fontSize: 12, lineHeight: 1.55, color: "var(--text)", whiteSpace: "pre-wrap", wordBreak: "break-word" } as any;
const toolLineStyle = {
  fontFamily: "var(--font-mono)", fontSize: 10.5, lineHeight: 1.5, color: "var(--text-muted)",
  whiteSpace: "pre-wrap", wordBreak: "break-all", background: "var(--bg-subtle)",
  borderRadius: 6, padding: "3px 7px", margin: "4px 0",
} as any;
const monoBody = {
  fontFamily: "var(--font-mono)", fontSize: 11, lineHeight: 1.5, color: "var(--text)",
  whiteSpace: "pre-wrap", wordBreak: "break-word", margin: 0,
} as any;
const linkBtn = {
  background: "none", border: "none", cursor: "pointer", padding: "2px 0", marginTop: 2,
  fontSize: 11, color: "var(--accent)", display: "block",
} as any;
const metaRow = { display: "flex", alignItems: "center", gap: 6, marginTop: 4, fontSize: 10, color: "var(--text-dim)", lineHeight: 1.2 } as any;
const chipBtn = (on: boolean, color: string) => ({
  fontSize: 11, lineHeight: "18px", padding: "0 7px", borderRadius: 999, cursor: "pointer", flexShrink: 0,
  background: on ? color + "22" : "transparent",
  border: `1px solid ${on ? ensureReadability(color) + "88" : "var(--border)"}`,
  color: on ? ensureReadability(color) : "var(--text-dim)",
  opacity: on ? 1 : 0.7,
}) as any;
const loadMoreBtn = {
  width: "100%", padding: "5px 0", fontSize: 11, cursor: "pointer",
  background: "var(--bg-subtle)", border: "1px dashed var(--border)", borderRadius: 8,
  color: "var(--text-muted)",
} as any;
const fabBtn = {
  width: 26, height: 26, borderRadius: "50%", cursor: "pointer", fontSize: 13, lineHeight: "24px", textAlign: "center",
  background: "var(--bg-panel)", border: "1px solid var(--border)", color: "var(--text-muted)",
  boxShadow: "0 2px 8px rgba(0,0,0,0.18)", padding: 0,
} as any;

/* ── 子组件 ── */

function useCopy(): [boolean, (text: string) => void] {
  const [copied, setCopied] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (timer.current) clearTimeout(timer.current); }, []);
  const copy = (text: string) => {
    const done = () => {
      setCopied(true);
      if (timer.current) clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 1500);
    };
    try {
      if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
        navigator.clipboard.writeText(text).then(done, () => { if (fallbackCopy(text)) done(); });
      } else if (fallbackCopy(text)) done();
    } catch { /* 剪贴板不可用：静默 */ }
  };
  return [copied, copy];
}

function CopyBtn(props: { text: string; visible: boolean }) {
  const [copied, copy] = useCopy();
  return (
    <button
      onClick={(e) => { e.stopPropagation(); copy(props.text); }}
      title={copied ? t("sm.viewer.copied") : t("sm.viewer.copy")}
      aria-label={t("sm.viewer.copy")}
      style={{
        background: "none", border: "none", cursor: "pointer", padding: "0 2px", lineHeight: 1, fontSize: 11,
        color: copied ? ensureReadability("var(--ok, #22c55e)") : "var(--text-dim)",
        opacity: props.visible || copied ? 1 : 0, transition: "opacity .12s",
      } as any}
    >{copied ? "✓" : "⧉"}</button>
  );
}

function Avatar(props: { agent?: string }) {
  const meta = props.agent && props.agent !== "pi" ? (AGENT_META[props.agent] ?? AGENT_META.default) : null;
  return (
    <div
      title={props.agent && props.agent !== "pi" ? props.agent : t("sm.viewer.assistant")}
      style={{
        width: AVATAR, height: AVATAR, borderRadius: "50%", flexShrink: 0, marginTop: 2,
        display: "flex", alignItems: "center", justifyContent: "center",
        fontSize: meta ? 9 : 13, fontWeight: 700, letterSpacing: meta ? "0.04em" : undefined,
        background: meta ? meta.color + "22" : "var(--bg-hover)",
        border: `1px solid ${meta ? ensureReadability(meta.color) + "66" : "var(--border)"}`,
        color: meta ? ensureReadability(meta.color) : "var(--text-muted)",
      } as any}
    >{meta ? meta.short : "🤖"}</div>
  );
}

function Images(props: { images?: ViewerMsg["images"] }) {
  const imgs = props.images;
  if (!imgs || !imgs.length) return null;
  return (
    <div style={{ display: "flex", flexWrap: "wrap", gap: 6, marginBottom: 6 }}>
      {imgs.map((img, i) => (
        <img
          key={i}
          src={img.dataUrl}
          alt={img.filename ?? ""}
          title={`${img.filename ?? img.mime}（${t("sm.viewer.openImage")}）`}
          onClick={() => { try { window.open(img.dataUrl, "_blank"); } catch { /* 弹窗拦截：忽略 */ } }}
          style={{ maxWidth: 200, maxHeight: 160, borderRadius: 6, objectFit: "contain", display: "block", cursor: "zoom-in", border: "1px solid var(--border)", background: "var(--bg)" } as any}
        />
      ))}
    </div>
  );
}

/** 正文渲染：🛠 调用行（等宽小字）与普通段落分开；搜索命中高亮；超长折叠（搜索态强制全文） */
function MsgText(props: { text: string; q: string }) {
  const [expanded, setExpanded] = useState(false);
  const text = props.text;
  const long = isLong(text);
  const forceFull = !!props.q;
  const showFull = expanded || forceFull || !long;
  const segs = splitToolLines(showFull ? text : clampText(text));
  return (
    <>
      {segs.map((s, i) => (
        <div key={i} style={s.tool ? toolLineStyle : proseStyle} dangerouslySetInnerHTML={{ __html: highlight(s.text, props.q) }} />
      ))}
      {long && !forceFull && (
        <button onClick={(e) => { e.stopPropagation(); setExpanded((v) => !v); }} style={linkBtn}>
          {expanded ? t("sm.viewer.collapse") : t("sm.viewer.expandAll", { n: text.length })}
        </button>
      )}
    </>
  );
}

/** Thinking block: collapsed by default (one-line summary), auto-expanded while searching — same behavior as the tool card. */
function ThinkingBlock(props: { text: string; q: string }) {
  if (!props.text.trim()) return null;
  return (
    <details open={props.q ? true : undefined} style={{
      background: "var(--bg-subtle)", border: "1px solid var(--border)", borderRadius: 6,
      padding: "3px 8px", maxWidth: 520, marginBottom: 4,
    } as any}>
      <summary style={{ cursor: "pointer", fontSize: 10.5, color: "var(--text-dim)", userSelect: "none" } as any}>
        {t("sm.viewer.thinking")}
      </summary>
      <div
        style={{ ...proseStyle, color: "var(--text-muted)", marginTop: 4 }}
        dangerouslySetInnerHTML={{ __html: highlight(props.text, props.q) }}
      />
    </details>
  );
}

/** 工具卡：默认折叠（工具名 · N 行 · 首行预览），点头部展开；搜索态自动展开 */
function ToolCard(props: { m: ViewerMsg; q: string }) {
  const [open, setOpen] = useState(false);
  const [hover, setHover] = useState(false);
  const m = props.m;
  const name = m.tool?.name ?? m.toolName ?? "";
  const { inText, outText, full } = toolCardText(m);
  const lines = countLines(full);
  const preview = firstLine(outText || inText || String(m.text ?? "")).slice(0, TOOL_PREVIEW_CHARS);
  const isErr = !!m.tool?.isError;
  const isOpen = open || !!props.q;
  const errColor = ensureReadability("var(--danger, #f87171)");

  const renderBody = (label: string | null, body: string) => {
    if (!body) return null;
    const ls = body.split("\n");
    const truncated = ls.length > TOOL_MAX_LINES;
    const shown = truncated ? ls.slice(0, TOOL_MAX_LINES).join("\n") : body;
    return (
      <div style={{ marginTop: 6 }}>
        {label && <div style={{ fontSize: 10, color: "var(--text-dim)", marginBottom: 2 }}>{label}</div>}
        <pre style={monoBody} dangerouslySetInnerHTML={{ __html: highlight(shown, props.q) }} />
        {truncated && <div style={{ fontSize: 10, color: "var(--text-dim)", marginTop: 4 }}>{t("sm.viewer.truncated", { n: ls.length - TOOL_MAX_LINES })}</div>}
      </div>
    );
  };

  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      style={{
        maxWidth: "88%", minWidth: 0, background: "var(--tool-bg)",
        border: `1px dashed ${isErr ? errColor + "88" : "var(--border)"}`, borderRadius: 8, padding: "5px 9px",
      } as any}
    >
      <div
        onClick={() => setOpen((v) => !v)}
        role="button"
        aria-expanded={isOpen}
        style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", minWidth: 0, fontSize: 11, color: isErr ? errColor : "var(--text-muted)" } as any}
      >
        <span style={{ flexShrink: 0 }}>{isOpen ? "▾" : "▸"}</span>
        <span style={{ flexShrink: 0, fontWeight: 600 }}>{`${name || t("sm.viewer.toolResult")}`}</span>
        <span style={{ flexShrink: 0, color: "var(--text-dim)" }}>{`· ${t("sm.viewer.lines", { n: lines })}`}</span>
        {!isOpen && preview && (
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-dim)", fontFamily: "var(--font-mono)", fontSize: 10.5 } as any}>{preview}</span>
        )}
        <span style={{ marginLeft: "auto", flexShrink: 0, display: "flex", alignItems: "center", gap: 6 }}>
          {fmtTime(m.ts) && <span style={{ fontSize: 10, color: "var(--text-dim)" }} title={m.ts ?? ""}>{fmtTime(m.ts)}</span>}
          <CopyBtn text={full} visible={hover} />
        </span>
      </div>
      {isOpen && (m.tool
        ? <>{renderBody(t("sm.viewer.input"), inText)}{renderBody(t("sm.viewer.output"), outText)}</>
        : renderBody(null, outText))}
    </div>
  );
}

function DayDivider(props: { day: string }) {
  return (
    <div style={{ display: "flex", alignItems: "center", gap: 10, margin: "6px 0 12px", color: "var(--text-dim)", fontSize: 10 }}>
      <span style={{ flex: 1, height: 1, background: "var(--border)" }} />
      <span style={{ flexShrink: 0 }}>{props.day}</span>
      <span style={{ flex: 1, height: 1, background: "var(--border)" }} />
    </div>
  );
}

// Memoized: the window only ever grows, so every page load re-renders the already mounted rows.
// Rows keep stable identities (messages array + query + agent are all stable across a growth),
// so memo turns a N-row re-render into a page-sized one — the difference is ~0.7s vs ~50ms per
// page once a long history is on screen.
const MsgRow = memo(function MsgRow(props: { m: ViewerMsg; q: string; agent?: string }) {
  const [hover, setHover] = useState(false);
  const m = props.m;
  const role = roleOf(m);
  const time = fmtTime(m.ts);
  const rowStyle = { marginBottom: 10, contentVisibility: "auto", containIntrinsicSize: "0 64px" } as any;

  if (isToolCard(m)) {
    return (
      <div style={{ ...rowStyle, display: "flex", justifyContent: "flex-start", paddingLeft: AVATAR + AVATAR_GAP }}>
        <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 4, minWidth: 0, maxWidth: "88%" }}>
          <ThinkingBlock text={String(m.thinking ?? "")} q={props.q} />
          <ToolCard m={m} q={props.q} />
        </div>
      </div>
    );
  }

  const text = String(m.text ?? "");
  if (role === "user") {
    return (
      <div style={{ ...rowStyle, display: "flex", justifyContent: "flex-end" }} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
        <div style={{
          maxWidth: "82%", minWidth: 0, background: "var(--user-bg)", border: "1px solid rgba(59,130,246,0.2)",
          borderRadius: "12px 12px 4px 12px", padding: "7px 11px",
        } as any}>
          <Images images={m.images} />
          <MsgText text={text} q={props.q} />
          <div style={{ ...metaRow, justifyContent: "flex-end" }}>
            {time && <span title={m.ts ?? ""}>{time}</span>}
            <CopyBtn text={text} visible={hover} />
          </div>
        </div>
      </div>
    );
  }

  const model = shortModel(m.model);
  return (
    <div style={{ ...rowStyle, display: "flex", justifyContent: "flex-start", alignItems: "flex-start", gap: AVATAR_GAP }} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
      <Avatar agent={props.agent} />
      <div style={{
        maxWidth: "88%", minWidth: 0, background: "var(--assistant-bg)", border: "1px solid var(--border)",
        borderRadius: "12px 12px 12px 4px", padding: "7px 11px",
      } as any}>
        <ThinkingBlock text={String(m.thinking ?? "")} q={props.q} />
        <Images images={m.images} />
        <MsgText text={text} q={props.q} />
        <div style={metaRow}>
          {model && (
            <span title={m.model} style={{ padding: "0 5px", borderRadius: 5, background: "var(--bg-subtle)", border: "1px solid var(--border)", color: "var(--text-muted)", lineHeight: "14px", maxWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } as any}>{model}</span>
          )}
          {time && <span title={m.ts ?? ""}>{time}</span>}
          <CopyBtn text={text} visible={hover} />
        </div>
      </div>
    </div>
  );
});

/* ── 主组件 ── */

export interface ViewerMessagesProps {
  /** Loaded messages. In paged mode this is the window the server has handed over so far. */
  messages: ViewerMsg[];
  agent?: string;
  /** Total messages in the session (paged mode); absent = `messages` is the whole session. */
  total?: number | null;
  /** True while the server still holds messages before the loaded window. */
  partial?: boolean;
  /** Server-side per-role counts for the toolbar chips (paged mode has no full array). */
  roleCounts?: Record<string, number> | null;
  loadingEarlier?: boolean;
  /** True while the parent pulls the whole session (search / role filters need every row). */
  loadingAll?: boolean;
  /** Paged mode: fetch the page before the loaded window. */
  onLoadEarlier?: () => void;
  /** Paged mode: load the whole session (search / filters would otherwise see a partial set). */
  onNeedAll?: () => void;
}

export function ViewerMessages(props: ViewerMessagesProps) {
  const [q, setQ] = useState("");
  const { history: searchHistory, remember: rememberSearch, remove: removeSearchHistory, clear: clearSearchHistory } = useSearchHistory({
    apiUrl,
    storageKey: "session-manager:viewer-search-history",
    category: SEARCH_HISTORY_CATEGORIES.sessionViewer,
    active: true,
  });
  const [roles, setRoles] = useState<Record<Role, boolean>>({ user: true, assistant: true, toolResult: true });
  // Mounted window (see ./viewer-window.ts): a 2k+ message archive used to mount every row at
  // once and blocked the main thread for seconds on open, so the list now renders one page and
  // grows it on demand — the same shape as the main chat window.
  const [visibleCount, setVisibleCount] = useState(VIEWER_PAGE_SIZE);
  const [sentinelEl, setSentinelEl] = useState<HTMLDivElement | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Bottom distance captured before prepending earlier rows (scroll anchoring).
  const pendingTailDistance = useRef<number | null>(null);
  // "Jump to top" intent: while set, growth keeps the viewport pinned to the top so the newly
  // loaded earlier rows are the ones on screen (anchoring would silently pull the reader back),
  // and the sentinel stops auto-loading so one press cannot cascade through the whole session.
  // Cleared when the reader scrolls down again or starts a search.
  const pinTopRef = useRef(false);
  const query = q.trim();
  const lower = query.toLowerCase();
  const all = props.messages ?? [];
  // Search results read top-down (first hit first); browsing reads newest-first (tail window).
  const searchMode = !!lower;
  // Server paging: the loaded array is a window on a larger session, so the sentinel must ask
  // the server for the next page instead of widening a local slice.
  const partial = !!props.partial;
  const totalCount = typeof props.total === "number" && Number.isFinite(props.total) ? props.total : null;
  const filtering = searchMode || !(roles.user && roles.assistant && roles.toolResult);

  const totals = useMemo(() => {
    // Partial sessions only hold a window; the counts chip must show session-wide numbers.
    if (partial && props.roleCounts) {
      const rc = props.roleCounts;
      const tool = (rc.toolResult ?? 0) + (rc.tool ?? 0);
      return { user: rc.user ?? 0, assistant: rc.assistant ?? 0, toolResult: tool };
    }
    const c = { user: 0, assistant: 0, toolResult: 0 };
    for (const m of all) c[bucketOf(m)]++;
    return c;
  }, [all, partial, props.roleCounts]);

  const filtered = useMemo(() => all.filter((m) => {
    if (!roles[bucketOf(m)]) return false;
    return !lower || searchHaystack(m).toLowerCase().includes(lower);
  }), [all, roles, lower]);

  // Paged mode mounts every loaded row (the parent bounds it by how many pages were fetched);
  // full mode keeps the local page window.
  const win = viewerWindow(filtered.length, partial ? filtered.length : visibleCount, searchMode);
  // Server-side "earlier" side: the local window has nothing hidden, but the session does.
  // Have the server side still hold rows before what we loaded?
  const serverEarlier = partial && (totalCount == null || totalCount > all.length);
  const earlierCount = partial
    ? (totalCount != null ? Math.max(0, totalCount - all.length) : null)
    : win.hiddenEarlier;

  // A new result set (typing / role filter) starts from one fresh page.
  useEffect(() => {
    setVisibleCount(VIEWER_PAGE_SIZE);
    pendingTailDistance.current = null;
  }, [lower, roles.user, roles.assistant, roles.toolResult]);

  // Filtering or searching a partially loaded session would silently miss rows: pull the whole
  // session once (the toolbar shows a loading hint meanwhile).
  useEffect(() => {
    if (!partial || !filtering) return;
    props.onNeedAll?.();
  }, [partial, filtering, lower, roles.user, roles.assistant, roles.toolResult]);

  // Open at the newest message (same as the main chat window); a search starts at the first hit
  // and clearing it returns to the newest message.
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    // A new query/result set drops a pending "jump to top" pin (search reads from the first hit).
    // `partial` is in the deps on purpose: when the parent swaps a paged window for the whole
    // session (search / role filter), the list content is replaced and must re-anchor to match.
    pinTopRef.current = false;
    el.scrollTop = searchMode ? 0 : el.scrollHeight;
  }, [searchMode, lower, partial]);

  const grow = useCallback(() => {
    const el = scrollRef.current;
    // Growing backwards must not move the reading position: remember the distance to the bottom
    // and restore it once the earlier rows are mounted (a "jump to top" pins instead).
    if (el && !searchMode && !pinTopRef.current) pendingTailDistance.current = tailDistance(el.scrollHeight, el.scrollTop);
    setVisibleCount((c) => nextVisibleCount(c));
  }, [searchMode]);

  // One "load earlier" entry point: paged sessions ask the server, full sessions widen locally.
  // The bottom distance is captured before the request too, so a server page prepended into the
  // list cannot yank the reader (same anchoring as the local window, minus the loop).
  const loadEarlier = useCallback(() => {
    if (partial) {
      if (props.loadingEarlier) return;
      const el = scrollRef.current;
      if (el && !pinTopRef.current) pendingTailDistance.current = tailDistance(el.scrollHeight, el.scrollTop);
      props.onLoadEarlier?.();
      return;
    }
    grow();
  }, [partial, props.loadingEarlier, props.onLoadEarlier, grow]);


  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    if (pinTopRef.current) { el.scrollTop = 0; return; }
    const dist = pendingTailDistance.current;
    if (dist == null) return;
    pendingTailDistance.current = null;
    el.scrollTop = restoreFromTail(el.scrollHeight, dist);
  }, [visibleCount]);

  // Server page prepended (paged mode): restore the captured reading position in the same commit
  // the parent's data lands, so the sentinel scrolls out of view and one page loads per gesture.
  useLayoutEffect(() => {
    if (!partial) return;
    const el = scrollRef.current;
    if (!el) return;
    if (pinTopRef.current) { el.scrollTop = 0; return; }
    const dist = pendingTailDistance.current;
    if (dist == null) return;
    pendingTailDistance.current = null;
    el.scrollTop = restoreFromTail(el.scrollHeight, dist);
  }, [partial, all.length]);

  // Sentinel auto-grow: reaching the hidden side loads the next page. Re-armed after every
  // growth so a sentinel still in view (short viewport, small page) keeps loading. A pinned
  // "jump to top" never auto-loads: the window would cascade through the whole session (the
  // freeze this window exists to avoid), so the sentinel button / repeated jump loads one page
  // per explicit action instead.
  useEffect(() => {
    if (!sentinelEl || typeof IntersectionObserver === "undefined") return;
    if (partial && props.loadingEarlier) return; // one server page in flight at a time
    const io = new IntersectionObserver((entries) => {
      if (pinTopRef.current) return;
      if (entries.some((e) => e.isIntersecting)) loadEarlier();
    }, { root: scrollRef.current, rootMargin: "0px 0px 240px 0px" });
    io.observe(sentinelEl);
    return () => io.disconnect();
  }, [sentinelEl, loadEarlier, partial, props.loadingEarlier, win.start, win.end]);

  // Jump targets the mounted window only: earlier rows load page by page from the nearest
  // sentinel (mounting the whole session to reach its first message is what this window avoids).
  // Jump-to-top pins the viewport to the earliest loaded row; pressing it again walks up one
  // page, and the sentinel stays available for the same. Anchoring is off while pinned so the
  // freshly loaded older rows stay on screen.
  const jump = (toBottom: boolean) => {
    const el = scrollRef.current;
    if (!el) return;
    pendingTailDistance.current = null;
    if (!toBottom && !searchMode && pinTopRef.current) { loadEarlier(); return; }
    pinTopRef.current = !toBottom && !searchMode;
    try { el.scrollTo({ top: toBottom ? el.scrollHeight : 0, behavior: toBottom ? "smooth" : "auto" }); }
    catch { el.scrollTop = toBottom ? el.scrollHeight : 0; }
  };
  const onScroll = (e: { currentTarget: HTMLDivElement }) => {
    if (pinTopRef.current && e.currentTarget.scrollTop > 8) pinTopRef.current = false;
  };
  const toggleRole = (r: Role) => setRoles((prev) => ({ ...prev, [r]: !prev[r] }));

  const statsText = t("sm.viewer.stats", { total: filtered.length, user: totals.user, assistant: totals.assistant, tool: totals.toolResult });

  return (
    <>
      <div style={{ display: "flex", gap: 6, alignItems: "center", padding: "6px 12px", borderBottom: "1px solid var(--border)", flexWrap: "wrap" }}>
        <SearchHistoryField
          value={q}
          onChange={setQ}
          history={searchHistory}
          onRemember={rememberSearch}
          onRemove={removeSearchHistory}
          onClear={clearSearchHistory}
          labels={{ title: t("sidebar.sessionSearchHistory"), empty: t("sidebar.sessionSearchHistoryEmpty"), clear: t("sidebar.sessionSearchHistoryClear"), remove: t("sidebar.sessionSearchHistoryRemove") }}
          onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); setQ(""); } }}
          placeholder={t("sm.viewerSearch")}
          ariaLabel={t("sm.viewerSearch")}
          wrapperStyle={{ flex: "0 1 auto", minWidth: 120 }}
          inputStyle={{ ...(inputStyle as any), fontSize: 12, padding: "4px 26px 4px 9px", minWidth: 120 }}
          listMode="popup"
          dataAttr="data-sm-search-history"
        />
        {query && (
          <span style={{ fontSize: 10, color: "var(--text-muted)", flexShrink: 0, whiteSpace: "nowrap" }}>
            {`${filtered.length}/${all.length}`}
          </span>
        )}
        <span style={{ display: "flex", gap: 4, flexShrink: 0 }}>
          <button onClick={() => toggleRole("user")} title={t("sm.viewer.filterUser")} aria-pressed={roles.user} style={chipBtn(roles.user, "#3b82f6")}>{`${totals.user}`}</button>
          <button onClick={() => toggleRole("assistant")} title={t("sm.viewer.filterAssistant")} aria-pressed={roles.assistant} style={chipBtn(roles.assistant, "var(--ok, #22c55e)")}>{`${totals.assistant}`}</button>
          <button onClick={() => toggleRole("toolResult")} title={t("sm.viewer.filterTool")} aria-pressed={roles.toolResult} style={chipBtn(roles.toolResult, "var(--warn, #f59e0b)")}>{`${totals.toolResult}`}</button>
        </span>
        {props.loadingAll && (
          <span style={{ fontSize: 10, color: "var(--text-muted)", whiteSpace: "nowrap", flexShrink: 0 }}>
            {t("sm.viewer.loadingAll")}
          </span>
        )}
        <span style={{ marginLeft: "auto", fontSize: 10, color: "var(--text-dim)", whiteSpace: "nowrap", flexShrink: 0 }} title={statsText}>
          {t("sm.msgCount", { count: totalCount ?? all.length })}
        </span>
      </div>
      <div style={{ position: "relative", flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
        <div ref={scrollRef} onScroll={onScroll} style={{ flex: 1, overflowY: "auto", padding: "10px 14px 14px" }}>
          {filtered.length === 0
            ? <div style={{ padding: 20, color: "var(--text-muted)", fontSize: 12, textAlign: "center" }}>{t("sm.viewerNoMatch")}</div>
            : <>
              {(win.hiddenEarlier > 0 || serverEarlier) && (
                <div ref={setSentinelEl} style={{ padding: "2px 0 10px" }}>
                  <button
                    onClick={loadEarlier}
                    disabled={partial && !!props.loadingEarlier}
                    style={{ ...loadMoreBtn, opacity: partial && props.loadingEarlier ? 0.6 : 1 } as any}
                  >
                    {earlierCount != null
                      ? t("sm.viewer.loadEarlier", { n: earlierCount })
                      : t("sm.viewer.loadEarlierGeneric")}
                  </button>
                </div>
              )}
              {Array.from({ length: win.end - win.start }, (_, k) => {
                const i = win.start + k;
                const m = filtered[i];
                const day = dayKey(m.ts);
                // Compare against the absolute previous row so a window starting mid-day keeps
                // its single divider (the day boundary belongs to the session, not to the page).
                const prevDay = i > 0 ? dayKey(filtered[i - 1].ts) : "";
                const showDay = !!day && day !== prevDay;
                // entryId is generated per message count by some adapters and may repeat — the
                // index keeps the key unique.
                return (
                  <div key={`${m.entryId ?? ""}:${i}`}>
                    {showDay && <DayDivider day={day} />}
                    <MsgRow m={m} q={query} agent={props.agent} />
                  </div>
                );
              })}
              {win.hiddenLater > 0 && (
                <div ref={setSentinelEl} style={{ padding: "10px 0 2px" }}>
                  <button onClick={grow} style={loadMoreBtn}>{t("sm.viewer.loadMore", { n: win.hiddenLater })}</button>
                </div>
              )}
            </>}
        </div>
        {filtered.length > 8 && (
          <div style={{ position: "absolute", right: 14, bottom: 10, display: "flex", flexDirection: "column", gap: 6, zIndex: 1 }}>
            <button onClick={() => jump(false)} title={t("sm.viewer.toTop")} aria-label={t("sm.viewer.toTop")} style={fabBtn}>⤒</button>
            <button onClick={() => jump(true)} title={t("sm.viewer.toBottom")} aria-label={t("sm.viewer.toBottom")} style={fabBtn}>⤓</button>
          </div>
        )}
      </div>
    </>
  );
}
