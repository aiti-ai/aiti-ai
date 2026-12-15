/**
 * aiti-proc-tree · client panel (dock tree + floating tree + detail drawer).
 *
 * Lifecycle discipline (same as aiti-sysmon): sampling runs only while the panel
 * is visible — the dock block collapsed or the browser tab hidden stops the loop.
 * The server holds no timers; the client cadence is the only sampling driver.
 */
import { useEffect, useMemo, useState, useRef, apiUrl, t, extFeatures, onFeatureChange, getExtService, ensureMaterialized } from "./host-shim";
import { usePresent, useBlockCollapsed, DockBody, isSidebarDockState, sidebarZoneOf, declareDockZones, seedDockDefault, seedBlockCollapsedDefault, present, useDockHeaderState, useDockHeaderStateOf, type DockHeaderAction } from "@aiti-ai/ext-shared/ext-float-dock";
import { uiAlert, uiConfirm } from "@aiti-ai/ext-shared/ui-dialogs";
import { dismissOnBack } from "@aiti-ai/ext-shared/overlay-back-client";
import { fmtBytes, fmtCpu, fmtDuration } from "../../core.ts";
import { DRAWER_W, layoutTiers, rowMetrics } from "./layout.ts";
import { listenPidFilter, PID_FILTER_EVENT, type OpenPidService } from "./proc-focus";
import { useSearchHistory } from "@aiti-ai/ext-shared/use-search-history";
import { SEARCH_HISTORY_CATEGORIES } from "@aiti-ai/ext-shared/search-history-categories";
import { SearchHistoryField, defaultSearchHistoryLabels } from "@aiti-ai/ext-shared/search-history-ui";

export const PT_KEY = "aiti-proc-tree:panel";

export function ptIconUrl(): string {
  return apiUrl("/api/extensions/aiti-proc-tree/assets/icons/process-tree.svg");
}

// ---------------------------------------------------------------- types

interface ProcNode {
  pid: number;
  ppid: number;
  parentPid: number;
  kind: string;
  owner: string;
  label: string;
  sessionId?: string;
  cwd?: string;
  user?: string;
  state?: string;
  cpu: number | null;
  mem: number | null;
  subtreeMem: number | null;
  etimeMs: number | null;
  cmd?: string;
  canKill: boolean;
  protectedReason?: string;
  instance: string;
  source: string;
  transport?: string;
  url?: string;
  socket?: string;
  attached?: boolean;
  hasChildren?: boolean;
}

interface TreeData {
  ts: number;
  instance: { selfPid: number; cliPid: number; port: number | null; mode: string };
  sampling: { firstTick: boolean; scanned: number; visible: number; approxCpu: boolean; truncated: boolean; limit: number };
  stats: { total: number; cpu: number; mem: number; killable: number };
  nodes: ProcNode[];
}

function num(v: unknown, fallback: number, min: number, max: number): number {
  const n = parseInt(String(v ?? ""), 10);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
}

// ---------------------------------------------------------------- polling

function useSnapshot(enabled: boolean, intervalSec: number, limit: number) {
  const [data, setData] = useState<TreeData | null>(null);
  const dataRef = useRef<TreeData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [hidden, setHidden] = useState<boolean>(() => typeof document !== "undefined" && document.hidden);

  useEffect(() => {
    if (typeof document === "undefined") return;
    const onVis = () => setHidden(document.hidden);
    document.addEventListener("visibilitychange", onVis);
    return () => document.removeEventListener("visibilitychange", onVis);
  }, []);

  useEffect(() => {
    if (!enabled || hidden) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const tick = async () => {
      try {
        const q = new URLSearchParams();
        q.set("limit", String(limit));
        const r = await fetch(apiUrl("/api/extensions/aiti-proc-tree/tree?" + q.toString()), { cache: "no-store" });
        if (!r.ok) throw new Error("HTTP " + r.status);
        const j = (await r.json()) as TreeData;
        if (!stopped) {
          // Display continuity: a null CPU (first tick / pid churn / cold server
          // ticks) inherits the previous snapshot's value instead of flashing an
          // em dash, then converges on the next tick.
          const prev = dataRef.current;
          if (prev) {
            const prevCpu = new Map(prev.nodes.map((n) => [n.pid, n.cpu]));
            for (const n of j.nodes) if (n.cpu == null && prevCpu.has(n.pid)) n.cpu = prevCpu.get(n.pid)!;
          }
          dataRef.current = j;
          setData(j);
          setError(null);
        }
      } catch (e: any) {
        if (!stopped) setError(String(e?.message || e));
      }
      if (!stopped) timer = setTimeout(tick, Math.max(1, intervalSec) * 1000);
    };
    void tick();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [enabled, hidden, intervalSec, limit]);

  return { data, error };
}

// ---------------------------------------------------------------- tree helpers

interface Group { key: string; label: string; roots: ProcNode[] }

function groupOf(node: ProcNode): { key: string; label: string } {
  if (node.kind === "host") return { key: "host", label: "宿主" };
  if (node.kind === "terminal") return { key: "terminal", label: "终端" };
  if (node.kind === "agent") return { key: "agent", label: "外部 Agent" };
  if (node.kind === "subagent") return { key: "subagent", label: "子代理" };
  if (node.kind === "tunnel") return { key: "tunnel", label: "隧道" };
  // Helper rows stay with their owner: aiti-cmd pty-host wrappers are terminals,
  // service-tunnels helpers are tunnels, agent-starter wrappers host external agents.
  if (node.kind === "helper") {
    if (node.owner === "service-tunnels") return { key: "tunnel", label: "隧道" };
    if (node.owner === "aiti-cmd") return { key: "terminal", label: "终端" };
    return { key: "agent", label: "外部 Agent" };
  }
  return { key: "other", label: "其它" };
}

type SortKey = "name" | "pid" | "cpu" | "mem" | "memTree" | "etime";

/** Windows Task Manager semantics: click a header to sort, click again to flip;
 *  name/pid start ascending, numeric columns start descending. */
function sortNodes(list: ProcNode[], key: SortKey, dir: 1 | -1): ProcNode[] {
  const val = (n: ProcNode): number => {
    if (key === "cpu") return n.cpu == null ? -1 : n.cpu;
    if (key === "mem") return n.mem == null ? -1 : n.mem;
    if (key === "memTree") return n.subtreeMem == null ? -1 : n.subtreeMem;
    if (key === "etime") return n.etimeMs == null ? -1 : n.etimeMs;
    return n.pid;
  };
  return list.slice().sort((a, b) => {
    if (key === "name") {
      const r = a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: "base" });
      return (r * dir) || a.pid - b.pid;
    }
    return (val(a) - val(b)) * dir || a.pid - b.pid;
  });
}

function SortArrow(props: { active: boolean; dir: 1 | -1 }) {
  // Only the active column renders an arrow (others keep the width so headers
  // do not shift when the sort column changes).
  if (!props.active) return <span style={{ display: "inline-block", width: 8 }} />;
  return (
    <span style={{ display: "inline-block", width: 8, fontSize: 8, lineHeight: 1 }}>
      {props.dir === 1 ? "▲" : "▼"}
    </span>
  );
}

function buildIndex(nodes: ProcNode[]) {
  const byPid = new Map<number, ProcNode>();
  for (const n of nodes) byPid.set(n.pid, n);
  const children = new Map<number, ProcNode[]>();
  const roots: ProcNode[] = [];
  for (const n of nodes) {
    const parent = n.parentPid && byPid.has(n.parentPid) ? n.parentPid : 0;
    if (parent) {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent)!.push(n);
    } else {
      roots.push(n);
    }
  }
  return { byPid, children, roots };
}

function matchNode(n: ProcNode, q: string): boolean {
  const needle = q.toLowerCase();
  return String(n.pid) === needle
    || n.label.toLowerCase().includes(needle)
    || (n.sessionId || "").toLowerCase().includes(needle)
    || (n.owner || "").toLowerCase().includes(needle)
    || (n.url || "").toLowerCase().includes(needle);
}

/** Keep matches + their ancestor chain; roots stay in original order. */
function filterVisible(nodes: ProcNode[], q: string): ProcNode[] {
  if (!q.trim()) return nodes;
  const byPid = new Map(nodes.map((n) => [n.pid, n]));
  const keep = new Set<number>();
  for (const n of nodes) {
    if (!matchNode(n, q.trim())) continue;
    keep.add(n.pid);
    let p = n.parentPid;
    let guard = 0;
    while (p && byPid.has(p) && guard++ < 64) {
      keep.add(p);
      p = byPid.get(p)!.parentPid;
    }
  }
  return nodes.filter((n) => keep.has(n.pid));
}

// ---------------------------------------------------------------- colors / atoms

function kindColor(kind: string): string {
  if (kind === "host") return "var(--accent,#4c8bf5)";
  if (kind === "terminal") return "#3fb950";
  if (kind === "agent") return "#a371f7";
  if (kind === "subagent") return "#d29922";
  if (kind === "tunnel" || kind === "helper") return "#39c5cf";
  return "var(--text-dim,#9aa0a6)";
}

function Dot(props: { color: string; title?: string }) {
  return <span title={props.title} style={{ display: "inline-block", width: 7, height: 7, borderRadius: 999, background: props.color, flexShrink: 0 }} />;
}

function Triangle(props: { open: boolean; onClick: (e: any) => void }) {
  return (
    <span onClick={props.onClick} style={{ width: 14, display: "inline-flex", alignItems: "center", justifyContent: "center", cursor: "pointer", flexShrink: 0, color: "var(--text-dim,#888)" }}>
      <svg width={9} height={9} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" style={{ transform: props.open ? "rotate(90deg)" : "none", transition: "transform 0.12s" }}>
        <path d="M9 6l6 6-6 6" />
      </svg>
    </span>
  );
}

// ---------------------------------------------------------------- row

/** Height of the panel title bar; the docked detail drawer starts below it. */
const HEADER_H = 36;

// Width tiers and row metrics live in ./layout.ts (pure, unit-tested).

/** Measure the panel element (ResizeObserver) — ResizeObserver is event-driven, no polling. */
function useContainerWidth(): [any, number] {
  const ref = useRef<any>(null);
  const [width, setWidth] = useState<number>(() => (typeof window !== "undefined" ? window.innerWidth : 1024));
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const read = () => setWidth(Math.round(el.getBoundingClientRect().width) || window.innerWidth);
    read();
    if (typeof ResizeObserver === "undefined") {
      window.addEventListener("resize", read);
      return () => window.removeEventListener("resize", read);
    }
    const ro = new ResizeObserver(read);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  return [ref, width];
}

function ProcRow(props: {
  node: ProcNode;
  depth: number;
  expanded: Set<number>;
  toggle: (pid: number) => void;
  onSelect: (pid: number) => void;
  onKill: (node: ProcNode, mode: "single" | "subtree") => void;
  onTerminal: (node: ProcNode) => void;
  hasChildren: boolean;
  selected: number | null;
  compact: boolean;
  tiny: boolean;
}) {
  const { node, depth, expanded, toggle, onSelect, onKill, onTerminal, hasChildren, selected, compact, tiny } = props;
  const [hover, setHover] = useState(false);
  const open = expanded.has(node.pid);
  const dim = node.state === "Z" || node.state === "zombie";
  const m = rowMetrics(compact, tiny);
  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={() => { if (node.pid > 0) onSelect(node.pid); }}
      onDoubleClick={() => { if (node.kind === "terminal" && node.sessionId) onTerminal(node); }}
      style={{
        display: "flex", alignItems: "center", gap: m.gap, padding: "3px " + m.padX + "px 3px " + (m.padX + depth * m.indent) + "px",
        borderBottom: "1px solid color-mix(in srgb, var(--border,#333) 45%, transparent)",
        background: selected === node.pid ? "color-mix(in srgb, var(--accent,#4c8bf5) 14%, transparent)" : hover ? "var(--bg-hover,rgba(255,255,255,0.04))" : "transparent",
        cursor: "pointer", fontSize: 12, minHeight: compact ? 30 : 26,
      }}
    >
      {hasChildren ? <Triangle open={open} onClick={(e: any) => { e.stopPropagation(); toggle(node.pid); }} /> : <span style={{ width: 14, flexShrink: 0 }} />}
      <Dot color={kindColor(node.kind)} title={node.kind} />
      <span style={{ flex: "1 1 auto", minWidth: m.nameMin, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", opacity: dim ? 0.55 : 1 }}>
        {node.label}
        {node.instance === "detached" ? <span style={{ marginLeft: 5, fontSize: 9, color: "var(--text-dim,#888)" }}>detached</span> : null}
        {node.attached ? <span style={{ marginLeft: 5, fontSize: 9, color: "var(--text-dim,#888)" }}>attached</span> : null}
        {node.instance === "external" ? <span style={{ marginLeft: 5, fontSize: 9, color: "var(--text-dim,#888)" }}>ext</span> : null}
      </span>
      <span style={{ width: m.pid, flexShrink: 0, textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums", color: "var(--text-dim,#9aa0a6)" }}>{node.pid}</span>
      <span style={{ width: m.cpu, flexShrink: 0, textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums", color: (node.cpu || 0) >= 70 ? "#d4574e" : "var(--text)" }}>{fmtCpu(node.cpu)}</span>
      <span style={{ width: m.mem, flexShrink: 0, textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums", color: "var(--text-dim,#9aa0a6)" }}>{compact ? fmtBytes(node.mem, 0) : fmtBytes(node.mem)}</span>
      <span title={t("子树内存提示")} style={{ width: m.memTree, flexShrink: 0, textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums", color: "var(--text-dim,#9aa0a6)" }}>{compact ? fmtBytes(node.subtreeMem, 0) : fmtBytes(node.subtreeMem)}</span>
      {tiny ? null : (
        <span style={{ width: m.etime, flexShrink: 0, textAlign: "right", whiteSpace: "nowrap", fontVariantNumeric: "tabular-nums", color: "var(--text-dim,#9aa0a6)" }}>{compact ? fmtDuration(node.etimeMs).replace(/ \d+s$/, "") : fmtDuration(node.etimeMs)}</span>
      )}
      <span style={{ width: m.actions, display: "flex", justifyContent: "flex-end", gap: 2, flexShrink: 0 }}>
        {/* Touch: always-visible (hover is unreliable); desktop: hover-only to keep rows calm.
            Compact drops the ⋯ (tapping the row already opens the drawer) so the kill button
            fits the narrow action cell instead of overflowing it. */}
        {node.canKill ? (
          <button type="button" title={t("结束进程")} aria-label={t("结束进程")} onClick={(e: any) => { e.stopPropagation(); onKill(node, "single"); }}
            style={{ display: compact || hover ? "inline-block" : "none", width: 20, height: 20, padding: 0, border: "none", borderRadius: 4, background: "none", color: "#d4574e", cursor: "pointer", fontSize: 12 }}>✕</button>
        ) : null}
        {compact ? null : (
          <button type="button" title={t("查看详情")} onClick={(e: any) => { e.stopPropagation(); onSelect(node.pid); }}
            style={{ display: hover ? "inline-block" : "none", width: 20, height: 20, padding: 0, border: "none", borderRadius: 4, background: "none", color: "var(--text-dim,#888)", cursor: "pointer", fontSize: 12 }}>⋯</button>
        )}
      </span>
    </div>
  );
}

// ---------------------------------------------------------------- detail drawer

function DetailDrawer(props: { pid: number; narrow: boolean; onClose: () => void; onTerminal: (node: ProcNode) => void; onOpenSession: (node: ProcNode) => void; onKill: (node: ProcNode, mode: "single" | "subtree") => void; onNotify: (msg: string) => void }) {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const dataRef = useRef<any>(null);
  // Phone / narrow panel: the drawer is a full-cover sheet, so the system back
  // gesture must peel it off first (close the drawer, not the whole panel).
  // Desktop and wide panels stay inert inside dismissOnBack.
  useEffect(() => dismissOnBack(() => getExtService<any>("pi-web.overlayBack"), props.onClose), []);
  useEffect(() => {
    let stopped = false;
    setError(null);
    // Stale-while-revalidate: switching rows keeps the previous drawer content
    // (dimmed via the key below) until the new node arrives — no Loading flash.
    fetch(apiUrl("/api/extensions/aiti-proc-tree/node/" + props.pid), { cache: "no-store" })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
      .then((j) => { if (!stopped) { dataRef.current = j; setData(j); } })
      .catch((e) => { if (!stopped) setError(String(e?.message || e)); });
    return () => { stopped = true; };
  }, [props.pid]);
  const stale = data && data.pid !== props.pid;

  // Listening ports are fetched separately, on demand (one request per drawer
  // row — zero cost in the sampling loop). Hard client-side timeout so a hung
  // backend tool can never leave the drawer waiting forever. Each port may
  // carry an identity tag from service-tunnels (protocol probe + tunnel info).
  const [listen, setListen] = useState<{ ports: ListenPort[]; note?: string } | null>(null);
  useEffect(() => {
    // Virtual nodes (negative pids, e.g. attached subagents) have no process —
    // skip the request entirely instead of surfacing an HTTP 400 note.
    if (!(props.pid > 0)) { setListen(null); return; }
    let stopped = false;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    setListen(null);
    fetch(apiUrl("/api/extensions/aiti-proc-tree/listen/" + props.pid), { signal: ctrl.signal })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
      .then((j) => { if (!stopped) setListen({ ports: Array.isArray(j.ports) ? j.ports : [], note: j.note }); })
      .catch((e) => { if (!stopped) setListen({ ports: [], note: String(e?.message || e) }); });
    return () => { stopped = true; ctrl.abort(); clearTimeout(timer); };
  }, [props.pid]);

  const node: ProcNode | undefined = data?.node;
  const env: Record<string, string> = data?.detail?.env || {};
  // Narrow sheet: it has the full panel width, so the label gutter can breathe
  // ("Working directory" fits) instead of wrapping into two lines.
  const fw = props.narrow ? 92 : 78;
  return (
    <div style={{ position: "absolute", top: props.narrow ? 0 : HEADER_H, right: 0, bottom: 0, left: props.narrow ? 0 : undefined, width: props.narrow ? "auto" : DRAWER_W, borderLeft: props.narrow ? "none" : "1px solid var(--border,#333)", background: "var(--bg-panel,var(--bg,elevated))", display: "flex", flexDirection: "column", zIndex: 2, fontSize: 11, opacity: stale ? 0.55 : 1, transition: "opacity 0.15s" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "8px 10px", borderBottom: "1px solid var(--border,#333)" }}>
        {props.narrow ? (
          <button type="button" aria-label={t("返回")} title={t("返回")} onClick={props.onClose}
            style={{ width: 26, height: 26, padding: 0, marginLeft: -4, border: "none", borderRadius: 6, background: "none", color: "var(--text)", cursor: "pointer", fontSize: 15, flexShrink: 0 }}>←</button>
        ) : (
          <Dot color={kindColor(node?.kind || "unknown")} />
        )}
        <strong style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{node ? node.label : t("详情")}</strong>
        {node && node.kind === "terminal" && node.sessionId ? (
          <ActionChip label={t("打开终端")} icon="terminal" onClick={() => props.onTerminal(node)} />
        ) : null}
        {node && (node.kind === "agent" || node.kind === "helper") && node.sessionId && node.owner === "agent-starter" ? (
          <ActionChip label={data.sessionName || t("打开会话")} icon="chat" title={t("打开对应会话") + (data.sessionName ? " · " + data.sessionName : "")} onClick={() => props.onOpenSession(node)} truncate />
        ) : null}
        <button type="button" onClick={props.onClose} aria-label={t("关闭")} title={t("关闭")} style={{ display: props.narrow ? "none" : "inline-block", fontSize: 12, padding: "0 4px", background: "none", border: "none", cursor: "pointer", color: "var(--text-dim,#888)" }}>✕</button>
      </div>
      <div style={{ flex: 1, overflow: "auto", padding: props.narrow ? "8px" : "8px 10px" }}>
        {error ? <div style={{ color: "#d4574e" }}>{error}</div> : null}
        {!data && !error ? <div style={{ color: "var(--text-dim,#888)" }}>{t("加载中")}</div> : null}
        {data ? (
          <>
            <Field k={t("PID")} v={String(data.pid)} lw={fw} extra={
              node && node.canKill ? (
                <span style={{ display: "inline-flex", gap: 4, marginLeft: 6 }}>
                  <button type="button" title={t("确认结束") + " · " + t("TERM→KILL")} onClick={() => props.onKill(node!, "single")}
                    style={{ fontSize: 9, padding: "1px 6px", borderRadius: 3, border: "1px solid #d4574e", color: "#d4574e", background: "none", cursor: "pointer" }}>
                    {t("结束进程")}
                  </button>
                  <button type="button" title={t("确认结束") + " · " + t("TERM→KILL")} onClick={() => props.onKill(node!, "subtree")}
                    style={{ fontSize: 9, padding: "1px 6px", borderRadius: 3, border: "1px solid #d4574e", color: "#fff", background: "#d4574e", cursor: "pointer" }}>
                    {t("结束子树")}
                  </button>
                </span>
              ) : node ? (
                <span style={{ fontSize: 9, color: "var(--text-dim,#888)" }} title={node.protectedReason}>
                  {node.protectedReason === "host" ? t("宿主进程默认禁止结束") : t("不可结束") + (node.protectedReason ? " · " + node.protectedReason : "")}
                </span>
              ) : null
            } />
            <Field k={t("状态")} v={(data.detail?.state || node?.state || "") + (node?.owner ? " · " + node.owner : "")} lw={fw} />
            <Field k={t("用户")} v={data.detail?.user || node?.user || ""} lw={fw} />
            <Field k={t("工作目录")} v={data.detail?.cwd || node?.cwd || ""} lw={fw} />
            <Field k={t("来源")} v={(node?.source || "") + (node?.transport ? " · " + node.transport : "")} lw={fw} />
            <Field k={t("内存")} v={fmtBytes(node?.mem)} lw={fw} />
            <Field k={t("子树内存")} v={fmtBytes(node?.subtreeMem)} lw={fw} />
            {data.sessionName ? <Field k={t("会话")} v={data.sessionName} lw={fw} /> : null}
            {node?.url ? <Field k="URL" v={node.url} lw={fw} /> : null}
            {node?.socket ? <Field k={t("套接字 / Unit")} v={node.socket} lw={fw} /> : null}
            {listen && listen.ports.length ? (
              <div style={{ display: "flex", gap: 8, padding: "2px 0", alignItems: "baseline" }}>
                <span style={{ color: "var(--text-dim,#888)", width: fw, flexShrink: 0 }}>{t("监听端口")}</span>
                <div style={{ display: "flex", flexDirection: "column", gap: 1, minWidth: 0 }}>
                  {listen.ports.map((p) => (
                    <div key={p.addr} style={{ fontSize: 10, lineHeight: 1.6, wordBreak: "break-all" }}>
                      <span style={{ fontVariantNumeric: "tabular-nums" }}>{p.addr}</span>
                      {p.protocol ? <ProtoTag proto={p.protocol} /> : null}
                      {p.tunnel ? <span style={{ color: "#39c5cf" }}> · {p.tunnel}{p.tunnelType ? " · " + p.tunnelType : ""}</span> : null}
                      {p.title ? <span style={{ color: "var(--text-dim,#888)" }}> · {p.title}</span> : null}
                    </div>
                  ))}
                </div>
              </div>
            ) : null}
            {listen && !listen.ports.length && listen.note ? (
              <div style={{ display: "flex", gap: 8, padding: "2px 0", alignItems: "baseline", flexWrap: "wrap" }}>
                <span style={{ color: "var(--text-dim,#888)", width: fw, flexShrink: 0 }}>{t("监听端口")}</span>
                <span style={{ wordBreak: "break-all", color: "var(--text-dim,#888)", fontSize: 10 }}>{t("端口扫描不可用")} · {listen.note}</span>
              </div>
            ) : null}
            {data.selfMemory ? (
              <>
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginTop: 8 }}>
                  <span style={{ color: "var(--text-dim,#888)" }}>{t("运行时内存")}</span>
                  <span style={{ fontSize: 9, color: "var(--text-dim,#888)" }}>
                    {data.selfMemory.runtime === "bun"
                      ? "bun " + data.selfMemory.runtimeVersion + (data.selfMemory.nodeCompatVersion ? " · node-compat " + data.selfMemory.nodeCompatVersion : "")
                      : "node " + data.selfMemory.nodeVersion}
                    {" · "}{t("已运行")} {fmtDuration((data.selfMemory.uptimeSec || 0) * 1000)}
                  </span>
                  <CleanMemoryChip onDone={props.onNotify} />
                </div>
                <MemBar self={data.selfMemory} />
                <div style={{ margin: "4px 0 8px" }}>
                  <Field k="heap used" v={fmtBytes(data.selfMemory.heapUsed) + " / " + fmtBytes(data.selfMemory.heapTotal)} />
                  <Field k="external" v={fmtBytes(data.selfMemory.external)} />
                  {data.selfMemory.arrayBuffers != null ? <Field k="arrayBuffers" v={fmtBytes(data.selfMemory.arrayBuffers)} /> : null}
                  <Field k="RSS" v={fmtBytes(data.selfMemory.rss)} />
                  {data.selfMemory.heapSizeLimit != null ? <Field k="heap limit" v={fmtBytes(data.selfMemory.heapSizeLimit)} /> : null}
                </div>
              </>
            ) : null}
            <div style={{ marginTop: 8, color: "var(--text-dim,#888)" }}>{t("命令行")}</div>
            <pre style={{ whiteSpace: "pre-wrap", wordBreak: "break-all", margin: "3px 0 8px", fontSize: 10, lineHeight: 1.35 }}>{data.detail?.cmd || "—"}</pre>
            <div style={{ color: "var(--text-dim,#888)" }}>{t("环境变量")}（{t("白名单")}）</div>
            <div style={{ margin: "3px 0 8px" }}>
              {Object.keys(env).length === 0 ? <span style={{ color: "var(--text-dim,#888)" }}>—</span> : null}
              {Object.entries(env).map(([k, v]) => (
                <div key={k} style={{ display: "flex", gap: 6, padding: "1px 0" }}>
                  <span style={{ color: "var(--text-dim,#888)", flexShrink: 0 }}>{k}</span>
                  <span style={{ wordBreak: "break-all", opacity: 0.9 }}>{v}</span>
                </div>
              ))}
            </div>
            {data.parent ? <Field k={t("父进程")} v={data.parent.label + " (" + data.parent.pid + ")"} lw={fw} /> : null}
            <div style={{ color: "var(--text-dim,#888)", marginTop: 4 }}>{t("子进程")}（{Array.isArray(data.children) ? data.children.length : 0}）</div>
            {(data.children || []).map((c: any) => (
              <div key={c.pid} style={{ padding: "1px 0", opacity: 0.9 }}>{c.label} <span style={{ color: "var(--text-dim,#888)" }}>({c.pid})</span></div>
            ))}
          </>
        ) : null}
      </div>
    </div>
  );
}

/** Inline action-chip icons (stroke style, currentColor) — keeps the bundle icon-free. */
const CHIP_ICONS: Record<string, any> = {
  // terminal prompt: >_ in a rounded box
  terminal: (
    <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <polyline points="4 17 10 11 4 5" />
      <line x1="12" y1="19" x2="20" y2="19" />
    </svg>
  ),
  // chat bubble
  chat: (
    <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
    </svg>
  ),
};

/** Accent-tinted action pill used in the detail drawer title bar: icon + label,
 *  obvious affordance (border + tint + hover lift) unlike a bare text button. */
function ActionChip(props: { label: string; icon: string; title?: string; onClick: () => void; truncate?: boolean }) {
  const [hov, setHov] = useState(false);
  return (
    <button
      type="button"
      title={props.title || props.label}
      onClick={(e: any) => { e.stopPropagation(); props.onClick(); }}
      onMouseEnter={() => setHov(true)}
      onMouseLeave={() => setHov(false)}
      style={{
        display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0,
        fontSize: 10, fontWeight: 600, lineHeight: 1,
        padding: "4px 8px", borderRadius: 999,
        border: "1px solid " + (hov ? "var(--accent,#4c8bf5)" : "color-mix(in srgb, var(--accent,#4c8bf5) 45%, transparent)"),
        background: hov ? "color-mix(in srgb, var(--accent,#4c8bf5) 22%, transparent)" : "color-mix(in srgb, var(--accent,#4c8bf5) 12%, transparent)",
        color: "var(--accent,#4c8bf5)",
        cursor: "pointer", transition: "background 0.12s, border-color 0.12s",
      }}
    >
      {CHIP_ICONS[props.icon]}
      <span style={{ whiteSpace: "nowrap", maxWidth: props.truncate ? 180 : undefined, overflow: "hidden", textOverflow: "ellipsis" }}>{props.label}</span>
      <svg width={9} height={9} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={3} strokeLinecap="round" strokeLinejoin="round" aria-hidden style={{ opacity: 0.7 }}>
        <path d="M7 17L17 7" /><path d="M8 7h9v9" />
      </svg>
    </button>
  );
}

/** "Clean memory" action for the hosting pi-web process (self): runs a V8 GC
 *  pass via POST /clean and reports the freed heap. Host rows show this chip
 *  instead of kill buttons — you can tidy the palace, not demolish it. */
function CleanMemoryChip(props: { onDone: (msg: string) => void }) {
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (busy) return;
    setBusy(true);
    try {
      const r = await fetch(apiUrl("/api/extensions/aiti-proc-tree/clean"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ confirm: true }),
      });
      const j = await r.json();
      if (!r.ok || !j.ok) {
        props.onDone(String(j.error || "clean failed"));
        return;
      }
      props.onDone(t("已清理") + " " + fmtBytes(j.freedBytes) + " · GC " + j.gcMs + "ms");
    } catch (e: any) {
      props.onDone(String(e?.message || e));
    } finally {
      setBusy(false);
    }
  };
  return (
    <button
      type="button"
      onClick={run}
      disabled={busy}
      title={t("清理内存提示")}
      style={{
        display: "inline-flex", alignItems: "center", gap: 4,
        fontSize: 10, fontWeight: 600, padding: "3px 8px", borderRadius: 999,
        border: "1px solid " + (busy ? "var(--border,#555)" : "color-mix(in srgb, #39c5cf 45%, transparent)"),
        background: busy ? "none" : "color-mix(in srgb, #39c5cf 12%, transparent)",
        color: "#39c5cf", cursor: busy ? "wait" : "pointer",
      }}
    >
      {busy ? t("清理中") : t("清理内存")}
    </button>
  );
}

/** Open the pi session this agent node belongs to (host pi-web.session service). */
function openAgentSession(node: ProcNode): void {
  if (!node.sessionId) return;
  const svc = getExtService<any>("pi-web.session");
  if (svc && typeof svc.open === "function") { svc.open(node.sessionId); return; }
  try { console.warn("[aiti-proc-tree] pi-web.session.open unavailable; cannot open session " + node.sessionId); } catch { /* noop */ }
}

/** Heap usage bar for the self process: heapUsed against the heap capacity.
 *  Bun's raw heapTotal can lag behind heapUsed, so the denominator never goes
 *  below the numerator (no bogus 100% red bar). Cyan to match the Clean chip. */
function MemBar(props: { self: any }) {
  const used = Number(props.self.heapUsed) || 0;
  const total = Math.max(Number(props.self.heapTotal) || 0, used) || 1;
  const pct = Math.min(100, Math.round((used / total) * 100));
  const color = pct >= 85 ? "#d4574e" : pct >= 65 ? "#c9a227" : "#39c5cf";
  return (
    <div style={{ margin: "5px 0 2px" }}>
      <div style={{ height: 8, borderRadius: 4, background: "color-mix(in srgb, currentColor 10%, transparent)", overflow: "hidden" }}>
        <div style={{ width: Math.max(2, pct) + "%", height: "100%", borderRadius: 4, background: color, transition: "width 0.3s" }} />
      </div>
      <div style={{ display: "flex", justifyContent: "space-between", fontSize: 9, color: "var(--text-dim,#888)", marginTop: 2 }}>
        <span>{pct}% {t("已用")}</span>
        <span>{fmtBytes(used)} / {fmtBytes(total)}</span>
      </div>
    </div>
  );
}

/** Protocol pill for a listen port: http green / https blue / tcp dim. */
function ProtoTag(props: { proto: string }) {
  const color = props.proto === "http" ? "#3fb950" : props.proto === "https" ? "#4c8bf5" : "var(--text-dim,#888)";
  return (
    <span style={{ marginLeft: 5, fontSize: 9, padding: "0 4px", borderRadius: 3, border: "1px solid " + color, color, fontVariantNumeric: "tabular-nums" }}>{props.proto}</span>
  );
}

interface ListenPort {
  addr: string;
  port: number;
  protocol?: string;
  title?: string;
  tunnel?: string;
  tunnelType?: string;
  tunnelProtocol?: string;
  tunnelUrl?: string;
}

function Field(props: { k: string; v: string; lw?: number; extra?: any }) {
  return (
    <div style={{ display: "flex", gap: 8, padding: "2px 0", alignItems: "baseline", flexWrap: "wrap" }}>
      <span style={{ color: "var(--text-dim,#888)", width: props.lw ?? 78, flexShrink: 0 }}>{props.k}</span>
      <span style={{ wordBreak: "break-all" }}>{props.v || "—"}</span>
      {props.extra || null}
    </div>
  );
}

// ---------------------------------------------------------------- main app

function ProcTreeApp() {
  const [rootRef, panelW] = useContainerWidth();
  const features = extFeatures();
  const [intervalSec, setIntervalSec] = useState<number>(() => num(features.interval, 2, 1, 30));
  const [limit, setLimit] = useState<number>(() => num(features.limit, 200, 0, 2000));
  const [paused, setPaused] = useState(false);
  const [search, setSearch] = useState<string>("");
  const { history: searchHistory, remember: rememberSearch, remove: removeSearchHistory, clear: clearSearchHistory } = useSearchHistory({
    apiUrl,
    storageKey: "aiti-proc-tree:search-history",
    category: SEARCH_HISTORY_CATEGORIES.procTree,
    active: true,
  });
  const [sortKey, setSortKey] = useState<SortKey>("cpu");
  const [sortDir, setSortDir] = useState<1 | -1>(-1);
  const applySort = (key: SortKey) => {
    if (key === sortKey) { setSortDir((d) => (d === 1 ? -1 : 1)); return; }
    setSortKey(key);
    setSortDir(key === "name" || key === "pid" ? 1 : -1);
  };
  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [expandedOnce, setExpandedOnce] = useState(false);
  const [selected, setSelected] = useState<number | null>(null);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState<string | null>(null);
  // NOTE: the programmatic-focus effects live right after useSnapshot() below —
  // they read `data`, and a dependency array referencing it before its
  // declaration crashes with a TDZ ReferenceError during render.

  // Narrow panel (phone sheet or a float dragged thin): the drawer covers the
  // list instead of squeezing it into a sliver. Tiers follow the width the rows
  // actually get (a docked drawer steals 320px from them).
  const { narrow, compact, tiny } = layoutTiers(panelW, selected != null);
  const m = rowMetrics(compact, tiny);
  // Header cells and row cells must agree on widths/order (age drops together).
  const columns: Array<[SortKey, string, number, boolean]> = [
    ["pid", "PID", m.pid, false],
    ["cpu", "CPU", m.cpu, false],
    ["mem", t("内存"), m.mem, true],
    ["memTree", t("子树内存"), m.memTree, true],
  ];
  if (!tiny) columns.push(["etime", t("时长"), m.etime, true]);

  useEffect(() => {
    const off = onFeatureChange(() => {
      const f = extFeatures();
      setIntervalSec(num(f.interval, 2, 1, 30));
      setLimit(num(f.limit, 200, 0, 2000));
    });
    return off;
  }, []);

  const enabled = !paused;
  const { data, error } = useSnapshot(enabled, intervalSec, limit);

  // Programmatic filter (aiti-proc-tree.openPid, agent badge's PID row): the
  // pid lands in the search box so the tree shows the process plus its
  // ancestor chain (filterVisible). Two channels cover both orderings — the
  // service impl's lastPid for a panel that mounts after the request, and the
  // window event for a panel that is already open.
  useEffect(() => {
    const apply = (pid: number) => setSearch(String(pid));
    const svc = getExtService<OpenPidService>("aiti-proc-tree.openPid");
    if (svc?.lastPid != null) apply(svc.lastPid);
    return listenPidFilter(apply);
  }, []);

  // First data arrival: expand depth 0 and 1 once so the tree is not a flat list.
  useEffect(() => {
    if (!data || expandedOnce) return;
    const byPid = new Map(data.nodes.map((n) => [n.pid, n]));
    const roots = data.nodes.filter((n) => !n.parentPid || !byPid.has(n.parentPid));
    const next = new Set<number>();
    for (const root of roots) {
      if (root.hasChildren) next.add(root.pid);
      for (const child of data.nodes) {
        if (child.parentPid === root.pid && child.hasChildren) next.add(child.pid);
      }
    }
    setExpanded(next);
    setExpandedOnce(true);
  }, [data, expandedOnce]);

  const filtered = useMemo(() => (data ? filterVisible(data.nodes, search) : []), [data, search]);
  const index = useMemo(() => buildIndex(filtered), [filtered]);
  const groups = useMemo<Group[]>(() => {
    const map = new Map<string, Group>();
    const roots = sortNodes(index.roots, sortKey, sortDir);
    for (const root of roots) {
      const g = groupOf(root);
      if (!map.has(g.key)) map.set(g.key, { key: g.key, label: g.label, roots: [] });
      map.get(g.key)!.roots.push(root);
    }
    const order = ["host", "terminal", "agent", "subagent", "tunnel", "other"];
    return order.map((k) => map.get(k)).filter(Boolean) as Group[];
  }, [index, sortKey, sortDir]);

  const toggle = (pid: number) => {
    const next = new Set(expanded);
    if (next.has(pid)) next.delete(pid); else next.add(pid);
    setExpanded(next);
  };
  const toggleGroup = (key: string) => {
    const next = new Set(collapsedGroups);
    if (next.has(key)) next.delete(key); else next.add(key);
    setCollapsedGroups(next);
  };

  const openTerminal = (node: ProcNode) => {
    if (!node.sessionId) return;
    ensureMaterialized("aiti-cmd");
    const svc = getExtService<(sid: string, label?: string) => void>("aiti-cmd.open-session");
    if (typeof svc === "function") { svc(node.sessionId, node.label); return; }
    const legacy = (window as any).__aitiCmd;
    if (legacy && typeof legacy.openSession === "function") legacy.openSession(node.sessionId, node.label);
    else setToast(t("打开终端") + " · aiti-cmd");
  };

  const openServices = () => {
    ensureMaterialized("service-tunnels");
    const svc = getExtService<(tab?: string, opts?: any) => void>("service-tunnels.open-dialog");
    if (typeof svc === "function") svc("ports");
    else setToast(t("打开服务面板") + " · service-tunnels");
  };

  const doKill = async (node: ProcNode, mode: "single" | "subtree") => {
    const target = node.label + " · PID " + node.pid;
    const ok = await uiConfirm({
      title: mode === "subtree" ? t("结束子树") : t("结束进程"),
      message: t("将结束 {n} 个进程（含 {m} 个子进程）", { n: 1, m: mode === "subtree" ? "…" : 0 }) + "  " + target,
      detail: node.cmd || node.cwd || "",
      danger: true,
      confirmText: t("确认结束"),
      cancelText: t("取消"),
    });
    if (!ok) return;
    try {
      const r = await fetch(apiUrl("/api/extensions/aiti-proc-tree/kill"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ pids: [node.pid], mode, confirm: true, allowHost: false }),
      });
      const j = await r.json();
      if (!r.ok) { await uiAlert({ message: String(j.error || r.status), kind: "error" }); return; }
      const denied = Array.isArray(j.denied) ? j.denied : [];
      const results = Array.isArray(j.results) ? j.results : [];
      const failed = results.filter((x: any) => !x.ok);
      if (denied.length) {
        const reason = denied[0].reason;
        await uiAlert({
          message: reason === "host" ? t("宿主进程默认禁止结束") : t("不可结束") + " · " + reason,
          kind: reason === "host" ? "warn" : "error",
        });
        return;
      }
      if (failed.length) { await uiAlert({ message: t("部分失败") + " · " + failed.map((x: any) => x.pid).join(", "), kind: "error" }); }
      setToast(t("已结束") + " · " + node.label);
      window.setTimeout(() => setToast(null), 2500);
    } catch (e: any) {
      await uiAlert({ message: String(e?.message || e), kind: "error" });
    }
  };

  const renderChildren = (parent: ProcNode, depth: number): any[] => {
    const kids = sortNodes(index.children.get(parent.pid) || [], sortKey, sortDir);
    const out: any[] = [];
    for (const kid of kids) {
      out.push(
        <ProcRow
          key={kid.pid}
          node={kid}
          depth={depth}
          expanded={expanded}
          toggle={toggle}
          onSelect={setSelected}
          onKill={doKill}
          onTerminal={openTerminal}
          hasChildren={Boolean(index.children.get(kid.pid)?.length)}
          selected={selected}
          compact={compact}
          tiny={tiny}
        />,
      );
      if (expanded.has(kid.pid)) out.push(...renderChildren(kid, depth + 1));
    }
    return out;
  };

  const body = (
    <div ref={rootRef} style={{ position: "relative", display: "flex", flexDirection: "column", height: "100%", minHeight: 0, minWidth: 0 }}>
      <div
        data-ext-float-drag="1"
          style={{
            display: "flex", alignItems: "center", gap: 8, flexShrink: 0,
            height: HEADER_H, padding: "0 8px 0 12px",
            borderBottom: "1px solid var(--border,#333)", cursor: "move", userSelect: "none",
          }}
        >
          <Dot color={kindColor("host")} />
          <span style={{ fontWeight: 600, fontSize: 12, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{t("子进程管理")}</span>
          <span style={{ color: "var(--text-dim,#888)", fontSize: 10, flexShrink: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{data ? data.stats.total + " " + t("个进程") : ""}</span>
          {/* Spacer keeps the injected chrome (⇱/⛶ from aiti-float, 🔧/🤖 from helpers)
              flush against our close button: schedule's header contract. */}
          <span style={{ flex: 1 }} />
          <button
            type="button"
            aria-label={t("关闭")}
            title={t("关闭")}
            onClick={() => { try { present(PT_KEY, "close"); } catch { /* ignore */ } }}
            style={{ width: 26, height: 26, padding: 0, border: "none", borderRadius: 6, background: "none", color: "var(--text-muted,var(--text-dim,#888))", cursor: "pointer", fontSize: 13, flexShrink: 0 }}
          >✕</button>
      </div>
      {/* Docked drawer (wide panel): reserve its width so the table reflows instead
          of sitting hidden underneath. Narrow panels use a full-cover sheet. */}
      <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, paddingRight: selected != null && !narrow ? DRAWER_W : 0, transition: "padding-right 0.15s" }}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "6px 8px", borderBottom: "1px solid var(--border,#333)", flexWrap: "wrap" }}>
        <SearchHistoryField
          value={search}
          onChange={setSearch}
          history={searchHistory}
          onRemember={rememberSearch}
          onRemove={removeSearchHistory}
          onClear={clearSearchHistory}
          labels={defaultSearchHistoryLabels()}
          placeholder={t("搜索 PID / 命令 / 名称")}
          ariaLabel={t("搜索 PID / 命令 / 名称")}
          wrapperStyle={{ flex: "1 1 120px", minWidth: 90 }}
          inputStyle={{ fontSize: 11, padding: "3px 24px 3px 6px", borderRadius: 5, border: "1px solid var(--border,#333)", background: "var(--bg,input)", color: "inherit" }}
          listMode="popup"
          dataAttr="data-search-history"
        />
        <select value={String(intervalSec)} onChange={(e: any) => setIntervalSec(num(e.target.value, 2, 1, 30))}
          title={t("刷新间隔")} style={{ fontSize: 11, padding: "2px 4px", borderRadius: 5 }}>
          {[1, 2, 3, 5, 10].map((s) => <option key={s} value={String(s)}>{s}s</option>)}
        </select>
        <button type="button" onClick={() => setPaused((p) => !p)} style={{ fontSize: 11, padding: "2px 6px", borderRadius: 5 }}>
          {paused ? t("恢复") : t("暂停")}
        </button>
      </div>

      <div style={{ flex: 1, overflow: "auto", minHeight: 0 }}>
        {error ? <div style={{ padding: 8, color: "#d4574e", fontSize: 11 }}>{t("错误")} · {error}</div> : null}
        {!data && !error ? <div style={{ padding: 10, color: "var(--text-dim,#888)", fontSize: 11 }}>{t("加载中")}</div> : null}
        {data && data.nodes.length === 0 ? <div style={{ padding: 10, color: "var(--text-dim,#888)", fontSize: 11 }}>{t("空")}</div> : null}
        {data && data.nodes.length > 0 ? (
          <>
            <div style={{ display: "flex", alignItems: "center", gap: m.gap, padding: "3px " + m.padX + "px", fontSize: 10, color: "var(--text-dim,#888)", borderBottom: "1px solid var(--border,#333)", position: "sticky", top: 0, background: "var(--bg,elevated)", zIndex: 1 }}>
              <span style={{ width: 14, flexShrink: 0 }} />
              <span
                onClick={() => applySort("name")}
                title={t("按名称排序")}
                style={{ flex: "1 1 auto", minWidth: m.nameMin, cursor: "pointer", userSelect: "none", display: "inline-flex", alignItems: "center", gap: 2 }}
              >{t("名称")}<SortArrow active={sortKey === "name"} dir={sortDir} /></span>
              {columns.map(([key, label, width, right]) => (
                <span
                  key={key}
                  onClick={() => applySort(key)}
                  title={key === "memTree" ? t("子树内存提示") + " · " + t("点击排序（再次点击切换升/降序）") : right ? t("点击排序（再次点击切换升/降序）") : t("点击排序")}
                  style={{ width, flexShrink: 0, textAlign: "right", whiteSpace: "nowrap", cursor: "pointer", userSelect: "none", display: "inline-flex", alignItems: "center", justifyContent: "flex-end", gap: 2 }}
                >{label}<SortArrow active={sortKey === key} dir={sortDir} /></span>
              ))}
              <span style={{ width: m.actions, flexShrink: 0 }} />
            </div>
            {groups.map((g) => {
              const gcollapsed = collapsedGroups.has(g.key);
              return (
                <div key={g.key}>
                  <div onClick={() => toggleGroup(g.key)} style={{ display: "flex", alignItems: "center", gap: 5, padding: "3px 8px", fontSize: 10, color: "var(--text-dim,#888)", background: "color-mix(in srgb, currentColor 4%, transparent)", cursor: "pointer", userSelect: "none" }}>
                    <Triangle open={!gcollapsed} onClick={(e: any) => { e.stopPropagation(); toggleGroup(g.key); }} />
                    <strong>{t(g.label)}</strong>
                    <span>· {g.roots.length}</span>
                  </div>
                  {gcollapsed ? null : g.roots.map((root) => (
                    <div key={root.pid}>
                      <ProcRow node={root} depth={0} expanded={expanded} toggle={toggle} onSelect={setSelected} onKill={doKill} onTerminal={openTerminal} hasChildren={Boolean(index.children.get(root.pid)?.length)} selected={selected} compact={compact} tiny={tiny} />
                      {expanded.has(root.pid) ? renderChildren(root, 1) : null}
                    </div>
                  ))}
                </div>
              );
            })}
          </>
        ) : null}
      </div>

      {data ? (
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 8px", borderTop: "1px solid var(--border,#333)", fontSize: 10, color: "var(--text-dim,#888)", flexWrap: "wrap" }}>
          <span>{data.stats.total} {t("个进程")}</span>
          <span>CPU {fmtCpu(data.stats.cpu)}</span>
          <span>{t("内存")} {fmtBytes(data.stats.mem)}</span>
          {data.sampling.approxCpu ? <span title="ps pcpu is a lifetime average">≈</span> : null}
          {data.sampling.firstTick ? <span>{t("首轮采样中，CPU 将在下一轮显示")}</span> : null}
          {data.sampling.truncated ? <span>{t("已截断", { n: data.sampling.limit })}</span> : null}
          {paused ? <span>{t("已暂停")}</span> : null}
          <span style={{ marginLeft: "auto" }}>{data.instance.mode} · {data.instance.selfPid}</span>
        </div>
      ) : null}
      </div>{/* end of the drawer-aware reflow wrapper */}

      {toast ? <div style={{ position: "absolute", left: 10, bottom: 28, padding: "4px 8px", borderRadius: 6, background: "color-mix(in srgb, var(--accent,#4c8bf5) 20%, transparent)", fontSize: 10 }}>{toast}</div> : null}

      {selected != null ? (
        <DetailDrawer
          pid={selected}
          narrow={narrow}
          onClose={() => setSelected(null)}
          onTerminal={(node) => { openTerminal(node); }}
          onOpenSession={openAgentSession}
          onKill={doKill}
          onNotify={(msg) => { setToast(msg); window.setTimeout(() => setToast(null), 3500); }}
        />
      ) : null}
    </div>
  );

  return body;
}

// ---------------------------------------------------------------- dock face

/** External-link glyph for the dock header "open floating panel" action. */
function OpenFloatIcon() {
  return (
    <svg width={12} height={12} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
      <polyline points="15 3 21 3 21 9" />
      <line x1="10" y1="14" x2="21" y2="3" />
    </svg>
  );
}

/** Compact dock row: indent + expander + kind dot + label + CPU. Read-only —
 *  the detail drawer and kill actions live in the floating panel; clicking a
 *  row opens it (nothing destructive sits behind a dock glance). */
function DockRow(props: { node: ProcNode; depth: number; expanded: Set<number>; toggle: (pid: number) => void; hasChildren: boolean; onOpen: () => void }) {
  const { node, depth, expanded, toggle, hasChildren, onOpen } = props;
  const [hover, setHover] = useState(false);
  const open = expanded.has(node.pid);
  const dim = node.state === "Z" || node.state === "zombie";
  return (
    <div
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      onClick={onOpen}
      title={node.label + " · PID " + node.pid}
      style={{
        display: "flex", alignItems: "center", gap: 5, padding: "2px 8px 2px " + (4 + depth * 12) + "px",
        background: hover ? "var(--bg-hover,rgba(127,127,127,0.08))" : "transparent",
        cursor: "pointer", fontSize: 11, minHeight: 22,
      }}
    >
      {hasChildren ? <Triangle open={open} onClick={(e: any) => { e.stopPropagation(); toggle(node.pid); }} /> : <span style={{ width: 14, flexShrink: 0 }} />}
      <Dot color={kindColor(node.kind)} title={node.kind} />
      <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", opacity: dim ? 0.55 : 1 }}>
        {node.label}
        {node.instance === "detached" ? <span style={{ marginLeft: 4, fontSize: 9, color: "var(--text-dim,#888)" }}>detached</span> : null}
        {node.attached ? <span style={{ marginLeft: 4, fontSize: 9, color: "var(--text-dim,#888)" }}>attached</span> : null}
        {node.instance === "external" ? <span style={{ marginLeft: 4, fontSize: 9, color: "var(--text-dim,#888)" }}>ext</span> : null}
      </span>
      <span style={{ width: 40, textAlign: "right", flexShrink: 0, fontVariantNumeric: "tabular-nums", color: (node.cpu || 0) >= 70 ? "#d4574e" : "var(--text-dim,#9aa0a6)" }}>{fmtCpu(node.cpu)}</span>
    </div>
  );
}

/** Dock face content: stats line + the full tree in compact form (grouped,
 *  indented, scrollable — the same tree the floating panel shows, minus the
 *  toolbar and per-row actions). Reports the process total to the dock header
 *  (count badge). Sampling runs only while mounted, so collapsing the block
 *  stops the loop (no commands registered → collapse unmounts the content). */
function DockSummary(props: { enabled: boolean; onOpenFloat: () => void }) {
  const features = extFeatures();
  const intervalSec = num(features.interval, 2, 1, 30);
  const limit = num(features.limit, 200, 0, 2000);
  const { data, error } = useSnapshot(props.enabled, intervalSec, limit);

  const [expanded, setExpanded] = useState<Set<number>>(new Set());
  const [expandedOnce, setExpandedOnce] = useState(false);
  const [collapsedGroups, setCollapsedGroups] = useState<Set<string>>(new Set());

  // First data arrival: expand depth 0 and 1 once (same defaults as the float face).
  useEffect(() => {
    if (!data || expandedOnce) return;
    const byPid = new Map(data.nodes.map((n) => [n.pid, n]));
    const roots = data.nodes.filter((n) => !n.parentPid || !byPid.has(n.parentPid));
    const next = new Set<number>();
    for (const root of roots) {
      if (root.hasChildren) next.add(root.pid);
      for (const child of data.nodes) {
        if (child.parentPid === root.pid && child.hasChildren) next.add(child.pid);
      }
    }
    setExpanded(next);
    setExpandedOnce(true);
  }, [data, expandedOnce]);

  // Header count badge (the face reads this state via useDockHeaderStateOf).
  useDockHeaderState(PT_KEY, data ? { total: data.stats.total } : null);

  const index = useMemo(() => buildIndex(data ? data.nodes : []), [data]);
  const groups = useMemo<Group[]>(() => {
    const map = new Map<string, Group>();
    for (const root of sortNodes(index.roots, "name", 1)) {
      const g = groupOf(root);
      if (!map.has(g.key)) map.set(g.key, { key: g.key, label: g.label, roots: [] });
      map.get(g.key)!.roots.push(root);
    }
    const order = ["host", "terminal", "agent", "subagent", "tunnel", "other"];
    return order.map((k) => map.get(k)).filter(Boolean) as Group[];
  }, [index]);

  const toggle = (pid: number) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(pid)) next.delete(pid); else next.add(pid);
      return next;
    });
  };
  const toggleGroup = (key: string) => {
    setCollapsedGroups((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const renderChildren = (parent: ProcNode, depth: number): any[] => {
    const kids = sortNodes(index.children.get(parent.pid) || [], "name", 1);
    const out: any[] = [];
    for (const kid of kids) {
      out.push(<DockRow key={kid.pid} node={kid} depth={depth} expanded={expanded} toggle={toggle} hasChildren={Boolean(index.children.get(kid.pid)?.length)} onOpen={props.onOpenFloat} />);
      if (expanded.has(kid.pid)) out.push(...renderChildren(kid, depth + 1));
    }
    return out;
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", height: "100%", minHeight: 0, fontSize: 11 }}>
      {error ? <div style={{ padding: "4px 8px", color: "#d4574e", fontSize: 10 }}>{t("错误")} · {error}</div> : null}
      {data ? (
        <div style={{ display: "flex", alignItems: "baseline", gap: 8, padding: "5px 8px 6px", color: "var(--text-dim,#888)", flexWrap: "wrap" }}>
          <span>{data.stats.total} {t("个进程")}</span>
          <span>CPU {fmtCpu(data.stats.cpu)}</span>
          <span>{t("内存")} {fmtBytes(data.stats.mem)}</span>
          {data.sampling.approxCpu ? <span title="ps pcpu is a lifetime average">≈</span> : null}
          {data.sampling.firstTick ? <span>{t("首轮采样中，CPU 将在下一轮显示")}</span> : null}
          {data.sampling.truncated ? <span title={String(data.sampling.limit)}>{t("已截断", { n: data.sampling.limit })}</span> : null}
          {props.enabled ? null : <span>{t("已暂停")}</span>}
        </div>
      ) : !error ? (
        <div style={{ padding: "5px 8px 6px", color: "var(--text-dim,#888)" }}>{t("加载中")}</div>
      ) : null}
      <div style={{ flex: 1, minHeight: 0, overflow: "auto" }}>
        {data && data.nodes.length === 0 ? <div style={{ padding: "4px 8px", color: "var(--text-dim,#888)" }}>{t("空")}</div> : null}
        {data && data.nodes.length > 0 ? groups.map((g) => {
          const gcollapsed = collapsedGroups.has(g.key);
          return (
            <div key={g.key}>
              <div onClick={() => toggleGroup(g.key)} style={{ display: "flex", alignItems: "center", gap: 5, padding: "2px 8px", fontSize: 10, color: "var(--text-dim,#888)", background: "color-mix(in srgb, currentColor 4%, transparent)", cursor: "pointer", userSelect: "none" }}>
                <Triangle open={!gcollapsed} onClick={(e: any) => { e.stopPropagation(); toggleGroup(g.key); }} />
                <strong>{t(g.label)}</strong>
                <span>· {g.roots.length}</span>
              </div>
              {gcollapsed ? null : g.roots.map((root) => (
                <div key={root.pid}>
                  <DockRow node={root} depth={0} expanded={expanded} toggle={toggle} hasChildren={Boolean(index.children.get(root.pid)?.length)} onOpen={props.onOpenFloat} />
                  {expanded.has(root.pid) ? renderChildren(root, 1) : null}
                </div>
              ))}
            </div>
          );
        }) : null}
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- slot faces

/** Sidebar dock face (static item id "panel"); auto-docked like the Tasks block.
 *  Header keeps the unified chrome (title + count badge + ⋮ menu); the "open
 *  floating panel" action is a declarative header button. Content = compact
 *  full tree (DockSummary) — no duplicate in-body title row. */
export function ProcTreeDockFace() {
  const st = usePresent(PT_KEY);
  const open = isSidebarDockState(st);
  const collapsed = useBlockCollapsed(PT_KEY)[0];
  const headerState = useDockHeaderStateOf(PT_KEY);
  const total = typeof headerState.total === "number" ? headerState.total : undefined;
  const actions: DockHeaderAction[] = [
    { id: "open-float", title: t("打开完整面板"), icon: <OpenFloatIcon />, visibility: "always", onClick: () => { try { present(PT_KEY, "float"); } catch { /* ignore */ } } },
  ];
  if (!open) return null;
  return (
    <DockBody itemKey={PT_KEY} title={t("子进程管理")} icon={{ url: ptIconUrl() }} chrome="section" kind="dockable"
      count={total}
      zones={[sidebarZoneOf(PT_KEY)]} defaultZone={sidebarZoneOf(PT_KEY)}
      headerActions={actions}>
      <DockSummary enabled={!collapsed} onOpenFloat={() => { try { present(PT_KEY, "float"); } catch { /* ignore */ } } } />
    </DockBody>
  );
}

/** Floating panel (pages slot, data-ext-float contract). No inline min-width: a
 *  fixed 420px floor used to override the float's full-screen width:100%
 *  !important on a 390px phone, clipping the close button and action column off
 *  the right edge. The resize floor lives in data-ext-float-min-w instead. */
export function ProcTreePage() {
  const st = usePresent(PT_KEY);
  if (st !== "floating") return null;
  return (
    <div
      data-ext-float="1"
      data-ext-float-key={PT_KEY}
      data-ext-float-w={980}
      data-ext-float-h={640}
      data-ext-float-min-w={340}
      data-ext-float-min-h={300}
      data-ext-float-full="1"
      data-ext-float-dock={`${sidebarZoneOf(PT_KEY)} right-panel`}
      data-ext-float-dock-default={sidebarZoneOf(PT_KEY)}
      style={{ display: "flex", flexDirection: "column", width: "100%", height: "100%", minWidth: 0, background: "var(--bg,elevated)", border: "1px solid var(--border,#333)", borderRadius: 10, overflow: "hidden", boxShadow: "0 18px 50px rgba(0,0,0,0.45)" }}
    >
      <ProcTreeApp />
    </div>
  );
}

/** Register dock zones/defaults + auto-dock once (entry calls this). */
export function initProcTreeDock(): void {
  const zone = sidebarZoneOf(PT_KEY);
  declareDockZones(PT_KEY, [zone], zone);
  seedDockDefault(PT_KEY, zone);
  seedBlockCollapsedDefault(PT_KEY, true);
}
