/**
 * scene-ask — the "@ AI" ask bar: quote the current scene context (project,
 * scene.json DISK path, step line range, playback position) plus a user note,
 * and send it to the PINNED chat session (2026-12-05 decision: never to the
 * "currently open" session — messages would land in a random conversation).
 *
 * First use pins one: pick an existing session or create a new one in the
 * current workspace (POST /api/agent/new carries the first message). The pin is
 * persisted server-side per project (configDir/session-pins.json) and survives
 * panel close / page reload / host restart. Targeted sends go through the
 * host's POST /api/agent/[id] (prompt family): a cold session is attached
 * automatically; while busy the message queues (streamingBehavior "followUp").
 * Scene edits made by the pinned agent flow back via the scene watch topic.
 */
import { useEffect, useRef, useState } from "react";
import { apiUrl, getHostCtx } from "./host-shim";
import { buildSceneAskText, type SceneAskContext } from "../../shared/scene-map.ts";
import { translateUiText } from "./ui-i18n";

const API = "/api/extensions/aiti-video-studio";

interface SessionRow {
  id: string;
  name?: string;
  title?: string;
  firstMessage?: string;
  cwd?: string;
  agent?: string;
  archived?: boolean;
  modified?: string | number;
  messageCount?: number;
  running?: boolean;
  /** Search-hit snippet (from /api/sessions/search results). */
  matchText?: string;
  session?: SessionRow;
  before?: string;
  match?: string;
  after?: string;
}

interface SceneMapData {
  scenePath: string | null;
  targetUrl: string | null;
  stepCount: number;
  parseError: boolean;
  steps: Array<{ index: number; action?: string; id?: string; narration?: string; lineStart: number; lineEnd: number }>;
  skills: Array<{ name: string; path: string; title?: string; titleEn?: string; summary?: string; summaryEn?: string }>;
}

interface PinState {
  sessionId: string;
  name?: string;
  cwd?: string;
  stale?: boolean;
  pinnedAt?: number;
}

interface PinSuggest {
  sessionId: string;
  name?: string;
  from: string;
  pinnedAt: number;
}

async function jfetch<T = any>(url: string, body?: unknown): Promise<{ status: number; data: T | null }> {
  const res = await fetch(url, body !== undefined
    ? { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) }
    : undefined);
  const data = await res.json().catch(() => null);
  return { status: res.status, data: data as T | null };
}

const smallBtn: Record<string, string | number> = {
  padding: "2px 7px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", cursor: "pointer", fontSize: 10.5, lineHeight: 1.35,
};
const primaryBtn: Record<string, string | number> = { ...smallBtn, border: "none", background: "var(--primary,#4f46e5)", color: "#fff" };
const chipStyle: Record<string, string | number> = {
  padding: "1px 7px", borderRadius: "99px", fontSize: 10, background: "rgba(99,102,241,.12)",
  color: "#6366f1", cursor: "pointer", border: "1px solid rgba(99,102,241,.3)", maxWidth: 220,
  overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const,
};

/** Recognizable label for a session row: name → first user message → short id. */
function sessionLabel(s: SessionRow): string {
  const label = s.name || s.title || (s.firstMessage || "").trim() || s.id.slice(0, 8);
  return label.length > 72 ? label.slice(0, 71) + "…" : label;
}

function relativeTime(v: string | number | undefined): string {
  if (v === undefined || v === null || v === "") return "";
  const t = typeof v === "number" ? v : Date.parse(v);
  if (!Number.isFinite(t)) return "";
  try {
    const diff = Date.now() - t;
    const min = Math.round(diff / 60000);
    if (min < 1) return "now";
    if (min < 60) return `${min}m`;
    const h = Math.round(min / 60);
    if (h < 24) return `${h}h`;
    const day = Math.round(h / 24);
    if (day < 30) return `${day}d`;
    return new Date(t).toLocaleDateString(undefined, { month: "numeric", day: "numeric" });
  } catch { return ""; }
}

function cwdLeaf(cwd: string | undefined): string {
  if (!cwd) return "";
  const parts = cwd.replace(/[\\/]+$/, "").split(/[\\/]/);
  return parts[parts.length - 1] || cwd;
}

function isPiRow(r: SessionRow): boolean {
  return !!r && !!r.id && !r.archived && (!r.agent || r.agent === "pi");
}

export function SceneAskBar(props: {
  projectId: string;
  projectName?: string;
  /** Scene-editor selected step index (null/undefined = file-level reference). */
  selectedStep?: number | null;
  /** Live playback context (runs panel); re-read at send time. */
  buildExtra?: () => Partial<SceneAskContext> | null;
  /** true = the send button fills the composer instead of sending (draft preference). */
  draftMode?: boolean;
  /** false = legacy behavior: send to the currently open session. */
  pinnedEnabled?: boolean;
  /** true = steer the pinned session's running turn instead of queueing. */
  steer?: boolean;
  /** Layer-3 editor selection context (display lines + excerpt). */
  selection?: { lineStart: number; lineEnd: number; excerpt?: string } | null;
  /** True when the editor has unsaved edits — selection lines are editor lines,
   *  so the message carries a match-by-content hint. */
  selectionDirty?: boolean;
  /** Composer fill fallback (host ctx.writeComposerValue). */
  draftFallback?: (text: string) => boolean;
}) {
  const { projectId, projectName, selectedStep = null, buildExtra, draftMode = false, pinnedEnabled = true, steer = false, selection = null, selectionDirty = false, draftFallback } = props;
  const [open, setOpen] = useState(false);
  const [note, setNote] = useState("");
  const [map, setMap] = useState<SceneMapData | null>(null);
  const [pin, setPin] = useState<PinState | null>(null);
  const [pickerOpen, setPickerOpen] = useState(false);
  const [sessions, setSessions] = useState<SessionRow[]>([]);
  const [suggest, setSuggest] = useState<PinSuggest | null>(null);
  const [busy, setBusy] = useState(false);
  const [query, setQuery] = useState("");
  const [searchHits, setSearchHits] = useState<SessionRow[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [status, setStatus] = useState<{ kind: "ok" | "error"; text: string } | null>(null);

  const selRef = useRef(selection); selRef.current = selection;
  const selDirtyRef = useRef(selectionDirty); selDirtyRef.current = selectionDirty;
  const noteRef = useRef(""); noteRef.current = note;
  const mapRef = useRef<SceneMapData | null>(null); mapRef.current = map;
  const pinRef = useRef<PinState | null>(null); pinRef.current = pin;
  const selectedRef = useRef<number | null>(null); selectedRef.current = selectedStep;
  const busyRef = useRef(false);
  const pendingTextRef = useRef<string | null>(null);

  // project switch: reset local state, load the pin (+ same-workspace suggestion)
  useEffect(() => {
    setPin(null); setMap(null); setStatus(null); setPickerOpen(false); setOpen(false); setNote(""); setSessions([]); setSuggest(null); setQuery(""); setSearchHits(null);
    if (!projectId) return;
    let cancelled = false;
    void jfetch<{ pin: PinState | null; suggest?: PinSuggest | null }>(apiUrl(`${API}/scene/session-pin?project=${encodeURIComponent(projectId)}`)) // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
      .then(({ data }) => { if (!cancelled) { if (data?.pin) setPin(data.pin); setSuggest(data?.suggest || null); } })
      .catch(() => { /* pin read failed: first-use flow still works */ });
    return () => { cancelled = true; };
  }, [projectId]);

  const loadMap = async (): Promise<SceneMapData | null> => {
    if (!projectId) return null;
    try {
      const { data } = await jfetch<any>(apiUrl(`${API}/scene/map?project=${encodeURIComponent(projectId)}`)); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
      if (!data?.ok) return mapRef.current;
      const next: SceneMapData = {
        scenePath: data.scenePath || null,
        targetUrl: data.targetUrl || null,
        stepCount: Number(data.stepCount) || 0,
        parseError: !!data.parseError,
        steps: Array.isArray(data.steps) ? data.steps : [],
        skills: Array.isArray(data.skills) ? data.skills : [],
      };
      setMap(next);
      return next;
    } catch { return mapRef.current; }
  };

  const openBar = () => { setOpen(true); setStatus(null); void loadMap(); };

  const loadSessions = async (): Promise<SessionRow[]> => {
    try {
      // full listing (NOT summary=1: summaries lack name/firstMessage — rows would
      // degrade to bare uuids); server sorts by modified desc before slicing
      const { data } = await jfetch<any>(apiUrl("/api/sessions?limit=40"));
      const rows: SessionRow[] = Array.isArray(data) ? data : Array.isArray(data?.sessions) ? data.sessions : [];
      const pi = rows.filter(isPiRow);
      setSessions(pi);
      return pi;
    } catch {
      setSessions([]);
      return [];
    }
  };

  // picker search: local substring filter first; when the query is >= 2 chars and
  // local hits are thin, fall back to the host's content search endpoint
  useEffect(() => {
    if (!pickerOpen) return;
    const q = query.trim();
    if (q.length < 2) { setSearchHits(null); setSearching(false); return; }
    let cancelled = false;
    setSearching(true);
    const timer = setTimeout(() => {
      void jfetch<any>(apiUrl(`/api/sessions/search?q=${encodeURIComponent(q)}`))
        .then(({ data }) => {
          if (cancelled) return;
          const results: SessionRow[] = Array.isArray(data?.results) ? data.results : [];
          const seen = new Set<string>();
          const rows: SessionRow[] = [];
          for (const r of results) {
            const s = r?.session || r;
            if (!isPiRow(s) || seen.has(s.id)) continue;
            seen.add(s.id);
            rows.push({ ...s, matchText: [r.before, r.match, r.after].filter(Boolean).join("⟶").replace(/\s+/g, " ").slice(0, 90) });
          }
          setSearchHits(rows);
          setSearching(false);
        })
        .catch(() => { if (!cancelled) { setSearchHits([]); setSearching(false); } });
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [query, pickerOpen]);

  const buildContext = (m: SceneMapData | null): SceneAskContext => {
    const stepIndex = selectedRef.current;
    const step = stepIndex !== null && stepIndex !== undefined && m?.steps?.[stepIndex] ? m.steps[stepIndex] : null;
    const extra = buildExtra?.() || null;
    return {
      projectName: projectName || projectId,
      scenePath: m?.scenePath || null,
      stepCount: m?.stepCount || 0,
      targetUrl: m?.targetUrl || null,
      stepIndex: step ? stepIndex : null,
      stepLabel: step ? [step.action, step.narration ? String(step.narration).slice(0, 40) : ""].filter(Boolean).join(" · ") : "",
      lineStart: step ? step.lineStart : null,
      lineEnd: step ? step.lineEnd : null,
      runId: extra?.runId || null,
      position: extra?.position || null,
      scenePos: extra?.scenePos || null,
      mode: extra?.mode || (selection && selDirtyRef.current ? "editor has unsaved edits — line numbers are editor lines; match the quoted excerpt by content" : null),
      selection: selRef.current ? { ...selRef.current } : null,
      skills: (m?.skills || []).map((sk) => ({
        path: sk.path,
        name: sk.name,
        summary: (String(navigator.language || "").toLowerCase().startsWith("zh") ? sk.summary : (sk.summaryEn || sk.summary)) || "",
      })),
    };
  };

  const fillComposer = (text: string): boolean => {
    const ctx = getHostCtx() as any;
    try {
      const r = ctx?.writeComposerValue?.(text);
      return r === true || (r && typeof r.then === "function");
    } catch { return false; }
  };

  const legacySend = (text: string): boolean => {
    const ctx = getHostCtx() as any;
    try {
      if (typeof ctx?.sendChatMessage === "function") { ctx.sendChatMessage(text, "steer"); return true; }
    } catch { /* fall through to composer fill */ }
    return false;
  };

  const setBusyBoth = (v: boolean) => { busyRef.current = v; setBusy(v); };

  const sendTo = async (sessionId: string, text: string, newPin?: { name?: string }): Promise<boolean> => {
    try {
      const { status: st, data } = await jfetch<any>(
        apiUrl(`/api/agent/${encodeURIComponent(sessionId)}`),
        { type: "prompt", message: text, streamingBehavior: steer ? "steer" : "followUp" },
      );
      if (st === 200 || st === 202) {
        if (newPin || pinRef.current?.sessionId !== sessionId) {
          await jfetch(apiUrl(`${API}/scene/session-pin`), { project: projectId, sessionId, ...(newPin?.name ? { name: newPin.name } : {}) });
        } else if (pinRef.current?.stale) {
          await jfetch(apiUrl(`${API}/scene/session-pin`), { project: projectId, sessionId, ...(pinRef.current.name ? { name: pinRef.current.name } : {}) });
        }
        const label = newPin?.name || (pinRef.current?.sessionId === sessionId ? pinRef.current?.name : null) || sessionId.slice(0, 8);
        setPin({ sessionId, ...(newPin?.name ? { name: newPin.name } : {}), ...(pinRef.current?.sessionId === sessionId && pinRef.current?.name ? { name: pinRef.current.name } : {}) });
        setNote("");
        setStatus({ kind: "ok", text: `已发送到 ${label}` });
        setPickerOpen(false);
        pendingTextRef.current = null;
        return true;
      }
      if (st === 404) {
        // pinned session deleted/unresolvable: mark stale, keep the record for display, re-pin
        if (pinRef.current) {
          void jfetch(apiUrl(`${API}/scene/session-pin`), { project: projectId, stale: true });
          setPin({ ...pinRef.current, stale: true });
        }
        setStatus({ kind: "error", text: "钉住的会话已不存在，请重新钉住" });
        pendingTextRef.current = text;
        setPickerOpen(true);
        void loadSessions();
        return false;
      }
      setStatus({ kind: "error", text: String(data?.error || `发送失败（HTTP ${st}）`) });
      return false;
    } catch (e) {
      setStatus({ kind: "error", text: `发送失败：${String((e as Error)?.message || e)}` });
      return false;
    }
  };

  const send = async () => {
    if (busyRef.current || !projectId) return;
    const m = mapRef.current || await loadMap();
    const text = buildSceneAskText(buildContext(m), noteRef.current);
    if (draftMode) {
      if (fillComposer(text)) { setNote(""); setStatus({ kind: "ok", text: "已填入消息框（未自动发送）" }); }
      else setStatus({ kind: "error", text: "宿主不支持填入消息框" });
      return;
    }
    if (!pinnedEnabled) {
      if (legacySend(text)) { setNote(""); setStatus({ kind: "ok", text: "已发送到当前会话" }); }
      else if (fillComposer(text)) setStatus({ kind: "ok", text: "已填入消息框（未自动发送）" });
      else setStatus({ kind: "error", text: "宿主不支持发送" });
      return;
    }
    const cur = pinRef.current;
    if (cur && !cur.stale) {
      setBusyBoth(true);
      await sendTo(cur.sessionId, text);
      setBusyBoth(false);
      return;
    }
    // first use / stale: pin first (picker), then send
    pendingTextRef.current = text;
    setStatus(null);
    setPickerOpen(true);
    void loadSessions();
  };

  const createAndSend = async () => {
    if (busyRef.current) return;
    const text = pendingTextRef.current ?? buildSceneAskText(buildContext(mapRef.current), noteRef.current);
    setBusyBoth(true);
    try {
      let cwd = (typeof window !== "undefined" ? (window as any).__piWebCwd : null) as string | null;
      if (!cwd) {
        // no session open in the host → use the most recent session's workspace
        // (the host has no global "current workspace" endpoint; /api/cwd only
        // has browse/validate subroutes)
        try {
          const { data } = await jfetch<any>(apiUrl("/api/sessions?summary=1&limit=10"));
          const rows: any[] = Array.isArray(data) ? data : Array.isArray(data?.sessions) ? data.sessions : [];
          cwd = rows.map((r) => r?.cwd).find((c) => typeof c === "string" && c.length > 0) || null;
        } catch { /* stay null */ }
      }
      if (!cwd) { setStatus({ kind: "error", text: "无法确定当前 workspace（cwd）" }); return; }
      const { status: st, data } = await jfetch<any>(apiUrl("/api/agent/new"), {
        cwd, type: "prompt", message: text, streamingBehavior: "followUp",
      });
      const sid: string | undefined = data?.sessionId || data?.data?.sessionId || data?.handle?.id;
      if ((st === 200 || st === 202) && sid) {
        await sendTo(sid, text, { name: "新建会话" });
        return;
      }
      setStatus({ kind: "error", text: String(data?.error || `新建会话失败（HTTP ${st}）`) });
    } catch (e) {
      setStatus({ kind: "error", text: `新建会话失败：${String((e as Error)?.message || e)}` });
    } finally {
      setBusyBoth(false);
      pendingTextRef.current = null;
    }
  };

  const pickAndSend = async (s: SessionRow) => {
    if (busyRef.current) return;
    const text = pendingTextRef.current ?? buildSceneAskText(buildContext(mapRef.current), noteRef.current);
    setBusyBoth(true);
    try {
      await jfetch(apiUrl(`${API}/scene/session-pin`), { project: projectId, sessionId: s.id, name: s.name || s.title || undefined, cwd: s.cwd || undefined });
      setPin({ sessionId: s.id, name: s.name || s.title || undefined, cwd: s.cwd || undefined, stale: false });
      await sendTo(s.id, text);
    } finally {
      setBusyBoth(false);
      pendingTextRef.current = null;
    }
  };

  /** P2-C: one-click reuse of a same-workspace pinned session (explicit, never silent). */
  const reuseSuggest = async () => {
    if (busyRef.current || !suggest) return;
    const text = pendingTextRef.current ?? buildSceneAskText(buildContext(mapRef.current), noteRef.current);
    setBusyBoth(true);
    try {
      await jfetch(apiUrl(`${API}/scene/session-pin`), { project: projectId, sessionId: suggest.sessionId, name: suggest.name || undefined });
      setPin({ sessionId: suggest.sessionId, name: suggest.name || undefined, stale: false });
      await sendTo(suggest.sessionId, text);
    } finally {
      setBusyBoth(false);
      pendingTextRef.current = null;
    }
  };

  const unpin = async () => {
    void jfetch(apiUrl(`${API}/scene/session-pin`), { project: projectId, unpin: true });
    setPin(null);
    setPickerOpen(false);
    setStatus({ kind: "ok", text: "已解钉" });
  };

  const openInHost = () => {
    if (!pinRef.current) return;
    try { window.dispatchEvent(new CustomEvent("pi-web:open-session", { detail: { id: pinRef.current.sessionId } })); } catch { /* non-DOM */ }
    setPickerOpen(false);
  };

  const pinLabel = pin ? (pin.name || pin.sessionId.slice(0, 8)) : "";
  const q = query.trim().toLowerCase();
  const visibleSessions = q.length > 0
    ? sessions.filter((s) => `${sessionLabel(s)} ${s.cwd || ""}`.toLowerCase().includes(q))
    : sessions;
  const hitRows = q.length >= 2 ? (searchHits || []).filter((h) => !visibleSessions.some((s) => s.id === h.id)) : [];

  const sessionRowNode = (s: SessionRow, key?: string) => (
    <button key={key || s.id} type="button" disabled={busy}
      title={`${sessionLabel(s)}\n${s.cwd || ""}${s.modified ? ` · ${relativeTime(s.modified)}` : ""}`}
      style={{
        display: "block", width: "100%", textAlign: "left", padding: "4px 6px", marginBottom: 2, borderRadius: 6,
        border: pin?.sessionId === s.id ? "1px solid rgba(99,102,241,.55)" : "1px solid transparent",
        background: pin?.sessionId === s.id ? "rgba(99,102,241,.10)" : "none",
        color: "var(--text)", cursor: "pointer", fontSize: 10.5,
      }}
      onClick={() => void pickAndSend(s)}>
      <span style={{ display: "block", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
        {s.running ? "▶ " : ""}{sessionLabel(s)}
      </span>
      <span style={{ display: "block", fontSize: 9.5, color: "var(--text-muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
        {s.matchText ? s.matchText : [relativeTime(s.modified), cwdLeaf(s.cwd), s.messageCount ? `${s.messageCount} msg` : ""].filter(Boolean).join(" · ")}
      </span>
    </button>
  );

  return (
    <span style={{ position: "relative", display: "inline-flex", alignItems: "center", gap: 4 }}>
      {!open && (
        <button type="button" style={smallBtn} title="@ AI：引用当前场景上下文，发送到钉住的会话让 AI 改场景" onClick={openBar}>@ AI</button>
      )}
      {pin && !pickerOpen && (
        <button type="button" style={chipStyle} title={pin.stale ? `钉住的会话已失效：${pin.sessionId}` : `已钉住：${pin.sessionId}\n点击换钉 / 解钉 / 在主界面打开`} onClick={() => { setPickerOpen(true); void loadSessions(); }}>
          {pin.stale ? "⚠ " : "📌 "}{pinLabel}
        </button>
      )}
      {open && (
        <span style={{ display: "inline-flex", flexDirection: "column", gap: 4, padding: 6, border: "1px solid var(--border)", borderRadius: 9, background: "var(--bg)", minWidth: 260, maxWidth: 460 }}>
          <textarea
            value={note}
            placeholder="说明要让 AI 做什么（连同当前场景上下文一起发送）"
            rows={2}
            style={{ resize: "vertical", minHeight: 42, padding: "5px 7px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)", color: "var(--text)", fontSize: 11.5, fontFamily: "inherit" }}
            onChange={(e: any) => setNote(e.target.value)}
            onKeyDown={(e: any) => {
              if (e.key === "Escape") { setOpen(false); setPickerOpen(false); }
              if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) { e.preventDefault(); void send(); }
            }}
          />
          <span style={{ display: "inline-flex", alignItems: "center", gap: 5, flexWrap: "wrap" }}>
            <button type="button" style={primaryBtn} disabled={busy} title={steer ? "连同场景上下文发送到钉住的会话；会话正在跑时立即打断注入（steer）" : "连同场景上下文发送到钉住的会话；会话忙时排队（Ctrl/Cmd+Enter）"} onClick={() => void send()}>{busy ? "发送中…" : "发送"}</button>
            <button type="button" style={smallBtn} title="不发送，把内容填入底部消息框" onClick={() => {
              const m = mapRef.current;
              const text = buildSceneAskText(buildContext(m), noteRef.current);
              if (draftFallback ? draftFallback(text) : fillComposer(text)) { setNote(""); setStatus({ kind: "ok", text: "已填入消息框（未自动发送）" }); }
              else setStatus({ kind: "error", text: "宿主不支持填入消息框" });
            }}>填入消息框</button>
            <span style={{ fontSize: 10, color: "var(--text-muted)" }}>Esc 收起 · Ctrl/Cmd+Enter 发送</span>
          </span>
          {status && <span style={{ fontSize: 10.5, color: status.kind === "error" ? "#dc2626" : "#16a34a" }}>{status.text}</span>}
        </span>
      )}
      {pickerOpen && (
        <span style={{
          position: "absolute", top: "100%", left: 0, marginTop: 4, zIndex: 60,
          display: "flex", flexDirection: "column", gap: 6, padding: 8, minWidth: 300, maxWidth: 420,
          background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 10,
          boxShadow: "0 12px 36px rgba(0,0,0,.25)", fontSize: 11,
        }}>
          <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
            <strong style={{ fontSize: 11 }}>钉住会话</strong>
            {pin && <span style={{ fontSize: 10, color: pin.stale ? "#dc2626" : "var(--text-muted)" }}>{pin.stale ? `⚠ ${translateUiText("已失效")} · ` : "📌 "}{pinLabel}</span>}
            <span style={{ flex: 1 }} />
            <button type="button" style={smallBtn} onClick={() => setPickerOpen(false)}>✕</button>
          </span>
          <span style={{ display: "inline-flex", gap: 5, flexWrap: "wrap" }}>
            <button type="button" style={primaryBtn} disabled={busy} title="在当前 workspace 新建会话，并发送待发内容" onClick={() => void createAndSend()}>➕ 新建会话并发送</button>
            {pin && (
              <button type="button" style={smallBtn} title="在宿主主界面打开钉住的会话" onClick={openInHost}>打开</button>
            )}
            {pin && (
              <button type="button" style={{ ...smallBtn, color: "#dc2626" }} onClick={() => void unpin()}>解钉</button>
            )}
          </span>
          {suggest && !pin && (
            <button type="button" style={{ ...smallBtn, borderColor: "rgba(99,102,241,.45)", color: "#6366f1", textAlign: "left" }} disabled={busy}
              title={translateUiText("沿用同 workspace 最近钉住的会话，并立即发送待发内容")}
              onClick={() => void reuseSuggest()}>
              📌 {translateUiText("沿用")} {suggest.name || suggest.sessionId.slice(0, 8)}（{translateUiText("来自")} {suggest.from}）
            </button>
          )}
          <input
            value={query}
            placeholder="搜索会话（名字 / 首条消息 / 内容）"
            style={{ padding: "4px 7px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)", color: "var(--text)", fontSize: 11 }}
            onChange={(e: any) => setQuery(e.target.value)}
          />
          <span style={{ display: "block", maxHeight: 220, overflowY: "auto" }}>
            {visibleSessions.length === 0 && hitRows && hitRows.length === 0 && (
              <span style={{ fontSize: 10.5, color: "var(--text-muted)", padding: "3px 0" }}>
                {q.length >= 2 ? (searching ? "搜索中…" : "没有匹配的会话；用「新建会话并发送」。") : "没有可用的 pi 会话；用「新建会话并发送」。"}
              </span>
            )}
            {visibleSessions.map((s) => sessionRowNode(s))}
            {hitRows && hitRows.length > 0 && (
              <span style={{ display: "block", fontSize: 9.5, color: "var(--text-muted)", padding: "3px 0 1px" }}>{translateUiText("内容命中（宿主全文搜索）")}</span>
            )}
            {(hitRows || []).slice(0, 12).map((s) => sessionRowNode(s, "hit-" + s.id))}
          </span>
        </span>
      )}
    </span>
  );
}
