/**
 * aiti-cmd-log · client app (JSX + TS, vite lib build).
 *
 * Two faces on the ext-float-dock system:
 *   - dock face: sidebarBlockItem → DockBody section chrome (left sidebar /
 *     right panel / float, user-movable via the ⇱/⋮ zone menus), rendering the
 *     session → command list → full-output browser;
 *   - follow window: dialogs slot with a data-ext-float panel (aiti-float adds
 *     maximize + small-screen fullscreen; drag/resize/geometry persistence are
 *     host-side). Opened through the aiti-cmd-log.openFullLog client service —
 *     aiti-cmd's running rows carry the open button only when this service
 *     exists (no extension, no button). Never auto-opens.
 */
import { useState, useEffect, useRef, apiUrl, appendComposerText, getExtService, sessionSnapshot, subscribeSession, t as trRaw } from "./host-shim";
import {
  declareDockZones, isSidebarDockState, onPresentChange, present, presentState, readBlockDismissed,
  seedDockDefault, sidebarZoneOf, usePresent, writeBlockCollapsed,
} from "@aiti-ai/ext-shared/ext-float-dock";
import { buildLogAtText, fileLineOf, rowAtOffset, rowRange } from "./log-smart";
import { estimateActionVisible } from "./estimate-visible";

export const CL_KEY = "aiti-cmd-log:panel";
export const CL_ZONE = sidebarZoneOf(CL_KEY);
const DOCK_STACK_SERVICE = "aiti-float.dockstack";

export function tr(key: string, fallback?: string): string {
  const v = trRaw(key);
  return v && v !== key ? v : fallback || key;
}

// ---------- module-level window store (the follow window's open state) ----------
/** Follow view dock key: the same view as the floating window, docked in the right panel. */
export const FL_KEY = "aiti-cmd-log:fulllog";
export const FL_ZONE = "right-panel";

interface WinState { open: boolean; cmdId: string | null; title: string; sessionId: string | null; docked: boolean }
const winState: WinState = { open: false, cmdId: null, title: "", sessionId: null, docked: false };
const winListeners = new Set<() => void>();
function winNotify(): void {
  for (const fn of winListeners) { try { fn(); } catch { /* one bad listener must not break the rest */ } }
}
// The present-state machine (aiti-float) may load after this bundle: subscribe on
// the first follow-window use, never at register time, or the callback would be
// stranded on the fallback layer that the real API later replaces.
let presentSyncBound = false;
export function bindPresentSync(): void {
  if (presentSyncBound) return;
  presentSyncBound = true;
  try {
    onPresentChange((detail) => { if (detail.key === FL_KEY) winSyncDocked(String(detail.state)); });
  } catch { presentSyncBound = false; }
}

export function winOpen(payload: { cmdId?: unknown; title?: unknown; sessionId?: unknown }): void {
  bindPresentSync();
  // A docked follow whose tab was closed by the host: go back to the float
  // instead of opening into a tab that no longer exists.
  if (winState.docked) {
    let st = "closed";
    try { st = presentState(FL_KEY); } catch { /* ignore */ }
    if (st !== `docked:${FL_ZONE}`) winState.docked = false;
  }
  winState.open = true;
  winState.cmdId = payload?.cmdId ? String(payload.cmdId) : null;
  winState.title = payload?.title ? String(payload.title) : "";
  winState.sessionId = payload?.sessionId ? String(payload.sessionId) : null;
  winNotify();
}
function winClose(): void {
  if (!winState.open) return;
  winState.open = false;
  winState.docked = false;
  winNotify();
}
/** Dock the follow view into the right panel (float titlebar button). */
export function winDock(): void {
  bindPresentSync();
  try { present(FL_KEY, `dock:${FL_ZONE}`); } catch { /* ignore */ }
  winState.open = true;
  winState.docked = true;
  winNotify();
}
/** Bring the follow view back to a floating window (docked face button). */
export function winFloat(): void {
  try { present(FL_KEY, "float"); } catch { /* ignore */ }
  winState.docked = false;
  winNotify();
}

/** Present-state sync: the host moved or closed the docked follow tab. */
export function winSyncDocked(state: string): void {
  if (state === "closed") {
    if (!winState.open && !winState.docked) return;
    winState.open = false;
    winState.docked = false;
  } else if (state === "floating") {
    if (!winState.docked) return;
    winState.docked = false;
  } else if (state === `docked:${FL_ZONE}`) {
    return;
  } else {
    return;
  }
  winNotify();
}

// ---------- duration estimate window (opened via the openTiming service) ----------
/** One shot of the estimate window: the chat card's running long command. */
export interface TimingOpenPayload {
  cmdId?: unknown;
  command?: unknown;
  cwd?: unknown;
  /** Chat session owning the run (end detection watches its index line). */
  sessionId?: unknown;
  /** Wall-clock start of the run (the host converts its performance clock). */
  startedAt?: unknown;
  /** Final duration when the command already settled. */
  durationMs?: unknown;
  settled?: unknown;
}

const timingState = {
  open: false,
  cmdId: null as string | null,
  command: "",
  cwd: null as string | null,
  sessionId: null as string | null,
  startedAt: null as number | null,
  durationMs: null as number | null,
  settled: false,
};
const timingListeners = new Set<() => void>();
function timingNotify(): void {
  for (const fn of timingListeners) { try { fn(); } catch { /* one bad listener must not break the rest */ } }
}

export function timingOpen(payload: TimingOpenPayload): void {
  timingState.open = true;
  timingState.cmdId = payload?.cmdId ? String(payload.cmdId) : null;
  timingState.command = typeof payload?.command === "string" ? payload.command : "";
  timingState.cwd = typeof payload?.cwd === "string" && payload.cwd ? payload.cwd : null;
  timingState.sessionId = typeof payload?.sessionId === "string" && payload.sessionId ? payload.sessionId : null;
  timingState.startedAt = typeof payload?.startedAt === "number" && Number.isFinite(payload.startedAt) ? payload.startedAt : null;
  timingState.durationMs = typeof payload?.durationMs === "number" && Number.isFinite(payload.durationMs) ? payload.durationMs : null;
  timingState.settled = Boolean(payload?.settled);
  timingNotify();
}

export function timingClose(): void {
  if (!timingState.open) return;
  timingState.open = false;
  timingNotify();
}

// ---------- formatting helpers ----------
function fmtBytes(n: number): string {
  if (!Number.isFinite(n) || n < 0) return "";
  if (n >= 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  if (n >= 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${n} B`;
}
function fmtTime(ts?: string): string {
  if (!ts) return "";
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${d.getMonth() + 1}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

/** Compact duration: 45s · 2m 10s · 1h 5m. */
function fmtMs(ms: number): string {
  const total = Math.max(0, Math.round(ms / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h) return m ? `${h}h ${m}m` : `${h}h`;
  if (m) return s ? `${m}m ${s}s` : `${m}m`;
  return `${s}s`;
}

/** Local wall clock of an epoch timestamp. */
function fmtClock(epochMs: number): string {
  const d = new Date(epochMs);
  const pad = (x: number) => String(x).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

async function getJson(url: string): Promise<any> {
  const res = await fetch(apiUrl(url), { cache: "no-store" });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.ok === false) throw new Error((body && body.error) || `HTTP ${res.status}`);
  return body;
}

async function postJson(url: string, payload: unknown): Promise<any> {
  const res = await fetch(apiUrl(url), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload ?? {}),
  });
  const body = await res.json().catch(() => null);
  if (!res.ok || !body || body.ok === false) throw new Error((body && body.error) || `HTTP ${res.status}`);
  return body;
}

// ---------- aiti-msg-smart popover adapter (log lines / selections) ----------
// The log pre is an extension surface, not a chat message, so msg-smart's own
// delegation ignores it. We feed the same popover engine through its public
// client service instead (the aiti-editor preview does the same). Absent or
// disabled msg-smart → the service is undefined and the log stays plain text.
const MSG_SMART_POPOVER = "aiti-msg-smart.popover";
interface MsgSmartPopover { open(info: Record<string, unknown>): void; close(): void; toDom(node: unknown): Node | null }
function msgSmartPopover(): MsgSmartPopover | undefined {
  const svc = getExtService<MsgSmartPopover>(MSG_SMART_POPOVER);
  return svc && typeof svc.open === "function" ? svc : undefined;
}
function nonCollapsedSelection(): boolean {
  try {
    const sel = window.getSelection();
    return !!(sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.toString().trim());
  } catch { return false; }
}
/** Caret range under a point (Chrome's caretRangeFromPoint, Firefox's caretPositionFromPoint). */
function caretRangeAt(doc: Document, x: number, y: number): Range | null {
  try {
    const anyDoc = doc as any;
    if (typeof anyDoc.caretRangeFromPoint === "function") return anyDoc.caretRangeFromPoint(x, y);
    const pos = typeof anyDoc.caretPositionFromPoint === "function" ? anyDoc.caretPositionFromPoint(x, y) : null;
    if (!pos) return null;
    const r = doc.createRange();
    r.setStart(pos.offsetNode, pos.offset);
    r.collapse(true);
    return r;
  } catch { return null; }
}
function lineMetrics(el: HTMLElement): { lineH: number; padTop: number } {
  const cs = getComputedStyle(el);
  const fs = parseFloat(cs.fontSize) || 12;
  return { lineH: Math.max(1, parseFloat(cs.lineHeight) || Math.round(fs * 1.5)), padTop: parseFloat(cs.paddingTop) || 0 };
}
/**
 * Row and character offset under a point: caret-based, so wrapped lines keep
 * logical rows right; pixel row as a fallback when the caret API fails.
 */
function clickedLineInfo(pre: HTMLElement, clientX: number, clientY: number): { row: number; offset: number } {
  const range = caretRangeAt(document, clientX, clientY);
  if (range && range.startContainer) {
    const node = range.startContainer;
    if (node === pre || pre.contains(node)) {
      const offset = charOffsetWithin(pre, node, range.startOffset);
      if (offset >= 0) return { row: rowAtOffset(pre.textContent || "", offset), offset };
    }
  }
  const rect = pre.getBoundingClientRect();
  const { lineH, padTop } = lineMetrics(pre);
  return { row: Math.floor((clientY - rect.top - padTop) / lineH), offset: -1 };
}
/** Absolute character offset of (node, offset) inside root, across text nodes. */
function charOffsetWithin(root: Node, node: Node, offset: number): number {
  if (node === root) {
    let total = 0;
    const kids = root.childNodes;
    for (let i = 0; i < offset && i < kids.length; i++) total += (kids[i].textContent || "").length;
    return total;
  }
  if (node.nodeType !== 3) return -1;
  let total = 0;
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let n = walker.nextNode(); n; n = walker.nextNode()) {
    if (n === node) return total + offset;
    total += (n.textContent || "").length;
  }
  return -1;
}
/** Absolute character offset of a range boundary inside an element. */
function charOffsetInElement(el: HTMLElement, node: Node, offset: number): number {
  try {
    const r = document.createRange();
    r.setStart(el, 0);
    r.setEnd(node, offset);
    return r.toString().length;
  } catch { return -1; }
}
/** The selection's range when it lies inside the element (else null). */
function selectionInside(el: HTMLElement): Range | null {
  const sel = window.getSelection();
  if (!sel || sel.isCollapsed || sel.rangeCount === 0) return null;
  const range = sel.getRangeAt(0);
  const node = range.commonAncestorContainer;
  const root = node.nodeType === 3 ? node.parentElement : (node as Element);
  if (!root || !(root === el || el.contains(root))) return null;
  if (root.closest && root.closest("[data-msg-smart-card]")) return null;
  return range;
}

// ---------- scoped stylesheet (hover states inline styles can't express) ----------
const STYLE_ID = "aiti-cmd-log-css";
function ensureCss(): void {
  if (typeof document === "undefined" || document.getElementById(STYLE_ID)) return;
  const el = document.createElement("style");
  el.id = STYLE_ID;
  el.textContent = [
    ".cmdlog-row { transition: background 120ms ease, border-color 120ms ease; }",
    ".cmdlog-row:hover { background: var(--bg-hover, rgba(128,128,128,0.12)); }",
    ".cmdlog-row.cmdlog-open { border-color: var(--accent, #4c8dd8); }",
    ".cmdlog-btn { transition: border-color 120ms ease, color 120ms ease; }",
    ".cmdlog-btn:hover { border-color: var(--accent, #4c8dd8); color: var(--accent, #4c8dd8); }",
    ".cmdlog-select:focus { outline: none; border-color: var(--accent, #4c8dd8); }",
    ".cmdlog-clear:hover { color: var(--accent, #4c8dd8); }",
    ".cmdlog-dot { width: 7px; height: 7px; border-radius: 999px; flex-shrink: 0; }",
  ].join("\n");
  document.head.appendChild(el);
}

// ---------- shared style tokens ----------
const S: Record<string, any> = {
  row: { display: "flex", alignItems: "center", gap: 6, minHeight: 24 },
  headLabel: { fontSize: 11, fontWeight: 600, color: "var(--text-muted, inherit)", textTransform: "uppercase", letterSpacing: "0.4px", flexShrink: 0 },
  select: { flex: 1, minWidth: 0, background: "var(--bg-input, transparent)", color: "inherit", border: "1px solid var(--border, rgba(128,128,128,0.25))", borderRadius: 4, padding: "3px 6px", fontSize: 12, fontFamily: "var(--font-mono, monospace)" },
  list: { flex: 1, minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 4 },
  acWrap: { position: "relative", flex: 1, minWidth: 0 },
  acInput: { width: "100%", boxSizing: "border-box", background: "var(--bg-input, transparent)", color: "inherit", border: "1px solid var(--border, rgba(128,128,128,0.25))", borderRadius: 4, padding: "3px 6px", fontSize: 12, fontFamily: "var(--font-mono, monospace)" },
  acDrop: { position: "absolute", left: 0, right: 0, top: "calc(100% + 4px)", zIndex: 20, background: "var(--bg-panel, var(--bg, #fff))", border: "1px solid var(--border, rgba(128,128,128,0.3))", borderRadius: 8, boxShadow: "0 10px 28px rgba(0,0,0,0.25)", maxHeight: 264, overflowY: "auto", padding: 4 },
  acItem: (hl: boolean): Record<string, unknown> => ({ padding: "7px 9px", cursor: "pointer", borderRadius: 5, display: "flex", flexDirection: "column", gap: 2, background: hl ? "color-mix(in srgb, var(--accent, #4c8dd8) 14%, transparent)" : "transparent", borderLeft: "2px solid " + (hl ? "var(--accent, #4c8dd8)" : "transparent") }),
  acName: { fontSize: 12, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  acId: { fontSize: 10.5, opacity: 0.55, fontFamily: "var(--font-mono, monospace)" },
  acEmpty: { padding: "8px 10px", fontSize: 11, opacity: 0.6 },
  clear: { position: "absolute", right: 4, top: "50%", transform: "translateY(-50%)", background: "none", border: "none", color: "var(--text-muted, inherit)", cursor: "pointer", fontSize: 11, lineHeight: 1, padding: "0 3px" },
  item: (open: boolean): Record<string, unknown> => ({ display: "flex", flexDirection: "column", gap: 3, padding: "6px 8px", borderRadius: 6, cursor: "pointer", border: "1px solid " + (open ? "var(--accent, #4c8dd8)" : "var(--border, rgba(128,128,128,0.18))"), background: open ? "var(--bg-hover, rgba(128,128,128,0.10))" : "transparent" }),
  cmdRow: { display: "flex", alignItems: "center", gap: 6, minWidth: 0 },
  cmd: { fontFamily: "var(--font-mono, monospace)", fontSize: 12, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis", flex: 1, minWidth: 0 },
  meta: { display: "flex", gap: 6, alignItems: "center", opacity: 0.7, fontSize: 10.5, flexWrap: "wrap" },
  badge: { borderRadius: 3, padding: "0 4px", border: "1px solid currentColor", fontSize: 10 },
  ok: { color: "var(--green, #46a758)" } as Record<string, unknown>,
  err: { color: "var(--red, #e5484d)" } as Record<string, unknown>,
  dim: { opacity: 0.6, fontSize: 11 },
  pre: { margin: 0, fontFamily: "var(--font-mono, monospace)", fontSize: 11.5, whiteSpace: "pre-wrap", wordBreak: "break-all", maxHeight: 280, overflowY: "auto", background: "var(--bg-code, rgba(128,128,128,0.08))", padding: "6px 8px", borderRadius: 6, border: "1px solid var(--border, rgba(128,128,128,0.12))" },
  segWrap: { display: "flex", flexDirection: "column", gap: 6 },
  segHead: { display: "flex", alignItems: "center", gap: 6, fontSize: 10.5, opacity: 0.85, margin: "0 0 2px" },
  segPath: { fontFamily: "var(--font-mono, monospace)", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  tabs: { display: "flex", gap: 4, overflowX: "auto", paddingBottom: 2 },
  tab: { background: "none", color: "inherit", border: "1px solid var(--border, rgba(128,128,128,0.3))", borderRadius: 4, padding: "1px 7px", fontSize: 11, cursor: "pointer", fontFamily: "inherit", whiteSpace: "nowrap", maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis" },
  tabActive: { borderColor: "var(--accent, #4c8dd8)", color: "var(--accent, #4c8dd8)", fontWeight: 600 },
  btn: { background: "none", color: "inherit", border: "1px solid var(--border, rgba(128,128,128,0.3))", borderRadius: 4, padding: "1px 7px", fontSize: 11, cursor: "pointer", fontFamily: "inherit" },
  winMask: { position: "fixed", inset: 0, zIndex: 330, background: "rgba(0,0,0,0.4)", display: "flex", alignItems: "center", justifyContent: "center", padding: 20 },
  winPanel: { width: "860px", maxWidth: "96vw", height: "82vh", maxHeight: "88vh", display: "flex", flexDirection: "column", borderRadius: 12, background: "var(--bg-panel)", border: "1px solid var(--border)", color: "var(--text)", fontFamily: "inherit", boxShadow: "0 20px 60px rgba(0,0,0,0.35)", overflow: "hidden" },
  winTitlebar: { display: "flex", alignItems: "center", gap: 8, padding: "4px 10px", borderBottom: "1px solid var(--border)", flexShrink: 0, minHeight: 30 },
  winTitle: { fontSize: 13, fontWeight: 700, flexShrink: 0 },
  winSubtitle: { fontSize: 12, color: "var(--text-muted)", flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: "var(--font-mono, monospace)" },
  winBody: { flex: 1, minHeight: 0, display: "flex", flexDirection: "column", gap: 6, padding: "6px 10px 10px", overflow: "hidden" },
  winHeader: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", flexShrink: 0, fontSize: 12 },
  winPre: { flex: 1, minHeight: 0, margin: 0, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-all", background: "var(--bg-code, rgba(128,128,128,0.08))", padding: 8, borderRadius: 6, fontSize: 12, fontFamily: "var(--font-mono, monospace)" },
  jumpWrap: { position: "absolute", right: 10, bottom: 10, display: "flex", gap: 6, alignItems: "center" },
  jumpBtn: { background: "color-mix(in srgb, var(--bg-panel, #1e1e1e) 82%, transparent)", color: "inherit", border: "1px solid var(--border, rgba(128,128,128,0.3))", borderRadius: 999, padding: "3px 10px", fontSize: 11, cursor: "pointer", fontFamily: "inherit", backdropFilter: "blur(4px)", boxShadow: "0 2px 8px rgba(0,0,0,0.25)" },
  settingsCard: { border: "1px solid var(--border, rgba(128,128,128,0.25))", borderRadius: 8, padding: 8, display: "flex", flexDirection: "column", gap: 6, background: "var(--bg-hover, rgba(128,128,128,0.06))" },
  captureGroup: { fontSize: 10.5, fontWeight: 700, opacity: 0.7, marginTop: 2 },
  captureList: { display: "flex", flexWrap: "wrap", gap: 4 },
  captureItem: { display: "inline-flex", alignItems: "center", gap: 3, fontSize: 11, border: "1px solid var(--border, rgba(128,128,128,0.25))", borderRadius: 4, padding: "0 5px" },
  captureTag: { display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, border: "1px solid var(--accent, #4c8dd8)", color: "var(--accent, #4c8dd8)", borderRadius: 4, padding: "0 5px" },
  timingHero: { display: "flex", alignItems: "baseline", gap: 8, flexWrap: "wrap", fontSize: 12 },
  timingBig: { fontSize: 20, fontWeight: 800, fontVariantNumeric: "tabular-nums", lineHeight: 1.1 },
  timingGrid: { display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(120px, 1fr))", gap: 5 },
  statCell: { border: "1px solid var(--border, rgba(128,128,128,0.22))", borderRadius: 6, padding: "4px 7px", display: "flex", flexDirection: "column", gap: 1, background: "var(--bg-hover, rgba(128,128,128,0.06))", minWidth: 0 },
  statLabel: { fontSize: 10, opacity: 0.62, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  statValue: { fontSize: 13, fontWeight: 700, fontVariantNumeric: "tabular-nums" },
  recentRow: { display: "flex", gap: 8, alignItems: "center", fontSize: 11, padding: "2px 0", borderBottom: "1px solid var(--border, rgba(128,128,128,0.16))", minWidth: 0 },
};

/** Circular-arrow refresh icon (line style, matches the other inline icons). */
function RefreshIcon() {
  return (
    <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="23 4 23 10 17 10" />
      <polyline points="1 20 1 14 7 14" />
      <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
    </svg>
  );
}

// ---------- inline output (dock panel) ----------
/** Fold window segments into one entry per file, keeping first-appearance order. */
function groupSegments(segments: any[]) {
  const out: { path: string; bytes: number; content: string; start: number; source?: string }[] = [];
  for (const s of segments) {
    const found = out.find((f) => f.path === s.path);
    if (found) {
      found.content += String(s.content ?? "");
      found.bytes = typeof s.bytes === "number" ? s.bytes : found.bytes;
    } else {
      out.push({ path: String(s.path ?? ""), bytes: Number(s.bytes ?? 0), content: String(s.content ?? ""), start: Number(s.start ?? 0), source: typeof s.source === "string" ? s.source : undefined });
    }
  }
  return out;
}

function OutputView(props: { session: string; toolCallId: string; onClose: () => void }) {
  const [data, setData] = useState<any>(null);
  const [active, setActive] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const load = (offset: number) => {
    setBusy(true);
    getJson(`/api/extensions/aiti-cmd-log/output?session=${encodeURIComponent(props.session)}&toolCallId=${encodeURIComponent(props.toolCallId)}&offset=${offset || 0}`)
      .then((d) => setData((prev: any) => (prev && offset > 0
        ? { ...d, content: prev.content + d.content, segments: [...(prev.segments ?? []), ...(d.segments ?? [])] }
        : d)))
      .catch((e) => setError(String((e && e.message) || e)))
      .finally(() => setBusy(false));
  };

  useEffect(() => { setActive(0); load(0); }, [props.session, props.toolCallId]);

  const sourceLabel = data ? (data.source === "tee" ? tr("cl.full.sourceLive") : data.source === "redirect" ? "" : data.source === "preview" ? tr("cl.full.sourceMemory") : tr("cl.full.sourceIndex")) : "";
  const files = groupSegments(Array.isArray(data?.segments) ? data.segments : []);
  const current = files.length ? files[Math.min(active, files.length - 1)] : null;
  return (
    <div style={{ ...S.row, borderTop: "1px solid var(--border, rgba(128,128,128,0.2))", marginTop: 3, paddingTop: 4, flexDirection: "column", alignItems: "stretch", gap: 4, cursor: "default" }} onClick={(e: any) => e.stopPropagation()}>
      <div style={S.row}>
        <span style={{ fontWeight: 600, flex: 1, fontSize: 11 }}>{tr("cl.output", "Output")}</span>
        {data ? <span style={S.dim}>{`${sourceLabel} · ${fmtBytes(data.total)}`}</span> : null}
        <button className="cmdlog-btn" style={S.btn} onClick={() => load(0)} title={tr("cl.refresh", "Refresh")} aria-label={tr("cl.refresh", "Refresh")}>{busy ? "…" : <RefreshIcon />}</button>
        <a className="cmdlog-btn" href={apiUrl(`/api/extensions/aiti-cmd-log/download?session=${encodeURIComponent(props.session)}&toolCallId=${encodeURIComponent(props.toolCallId)}`)}
          download="" title={tr("cl.full.download", "Download")} style={{ ...S.btn, textDecoration: "none" }}>⤓</a>
        <button className="cmdlog-btn" style={S.btn} onClick={props.onClose}>✕</button>
      </div>
      {error ? <div style={S.err}>{error}</div> : null}
      {data ? (files.length
        ? <div style={S.segWrap}>
            {files.length > 1
              ? <div style={S.tabs}>
                  {files.map((f, i) => (
                    <button key={`${f.path}-${i}`} className="cmdlog-btn" title={f.path}
                      style={{ ...S.tab, ...(i === Math.min(active, files.length - 1) ? S.tabActive : {}) }}
                      onClick={() => setActive(i)}>{`#${i} ${(f.source || f.path).split(/[\\/]/).pop()}`}</button>
                  ))}
                </div>
              : null}
            {current
              ? <div>
                  <div style={S.segHead}>
                    <span style={S.badge}>#{Math.min(active, files.length - 1)}</span>
                    <span style={S.segPath} title={current.path}>{current.source || current.path}</span>
                    <span>{fmtBytes(current.bytes)}{current.start ? ` · from ${current.start}` : ""}</span>
                  </div>
                  <pre key={Math.min(active, files.length - 1)} style={S.pre}>{current.content || ""}</pre>
                </div>
              : null}
          </div>
        : <pre style={S.pre}>{data.content || ""}</pre>)
        : <div style={S.dim}>{tr("cl.loading", "Loading…")}</div>}
      {data && data.nextOffset != null
        ? <button className="cmdlog-btn" style={{ ...S.btn, alignSelf: "flex-start" }} disabled={busy} onClick={() => load(data.nextOffset)}>{busy ? "…" : tr("cl.loadMore", "Load more")}</button>
        : null}
    </div>
  );
}

// ---------- session picker (type-to-match autocomplete over name/id) ----------
function sessionLabel(s: { id: string; name?: string }): string {
  return s.name || s.id.slice(0, 8);
}
function SessionPicker(props: {
  sessions: { id: string; name?: string; commands: number; lastTs?: string }[];
  value: string;
  onPick: (id: string) => void;
  onRefresh: () => void;
  onSettings: () => void;
}) {
  const [query, setQuery] = useState("");
  const [open, setOpen] = useState(false);
  const [hl, setHl] = useState(0);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  const selected = props.sessions.find((s) => s.id === props.value);
  const q = query.trim().toLowerCase();
  const matches = q
    ? props.sessions.filter((s) => (s.name || "").toLowerCase().includes(q) || s.id.toLowerCase().includes(q))
    : props.sessions;
  const label = query || (selected ? sessionLabel(selected) : "");

  useEffect(() => {
    const onDoc = (e: MouseEvent) => {
      if (boxRef.current && !boxRef.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, []);

  const pick = (id: string) => {
    setQuery("");
    setOpen(false);
    props.onPick(id);
  };
  const commitHl = () => {
    const s = matches[hl];
    if (s) pick(s.id);
    else setOpen(false);
  };

  return (
    <div style={S.row}>
      <span style={S.headLabel}>{tr("cl.session", "Session")}</span>
      <div ref={boxRef} style={S.acWrap}>
        <input
          ref={inputRef}
          className="cmdlog-select"
          style={{ ...S.acInput, paddingRight: query ? 22 : 6 }}
          value={label}
          placeholder={tr("cl.sessionPlaceholder", "Search sessions (name / id)…")}
          onChange={(e: any) => { setQuery(e.target.value); setOpen(true); setHl(0); }}
          onFocus={() => { setQuery(""); setOpen(true); setHl(0); }}
          onKeyDown={(e: any) => {
            if (e.key === "Enter") { e.preventDefault(); commitHl(); }
            else if (e.key === "Escape") { setOpen(false); (e.target as HTMLInputElement).blur(); }
            else if (e.key === "ArrowDown") { e.preventDefault(); setHl((h: number) => Math.min(h + 1, matches.length - 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setHl((h: number) => Math.max(h - 1, 0)); }
          }}
        />
        <button
          className="cmdlog-clear"
          style={S.clear as any}
          title={tr("cl.sessionClear", "Clear")}
          aria-label={tr("cl.sessionClear", "Clear")}
          onClick={(e: any) => {
            e.preventDefault();
            setQuery("");
            setHl(0);
            setOpen(true);
            inputRef.current?.focus();
            }}
          >✕</button>
        {open ? (
          <div style={S.acDrop}>
            {matches.length === 0 ? <div style={S.acEmpty}>{tr("cl.sessionNoMatch", "No matching sessions")}</div> : matches.map((s, i) => (
              <div key={s.id} style={S.acItem(i === hl)} onMouseEnter={() => setHl(i)} onClick={() => pick(s.id)}>
                <div style={S.acName as any}>{sessionLabel(s)}</div>
                <div style={S.acId as any}>{`${s.id.slice(0, 8)} · ${s.commands} · ${fmtTime(s.lastTs)}`}</div>
              </div>
            ))}
          </div>
        ) : null}
      </div>
      <button className="cmdlog-btn" style={S.btn} onClick={props.onRefresh} title={tr("cl.refresh", "Refresh")} aria-label={tr("cl.refresh", "Refresh")}><RefreshIcon /></button>
      <button className="cmdlog-btn" style={S.btn} onClick={props.onSettings} title={tr("cl.captureSettings", "Capture settings")} aria-label={tr("cl.captureSettings", "Capture settings")}>⚙</button>
    </div>
  );
}

// ---------- capture-command settings ----------
const CAPTURE_API = "/api/extensions/aiti-cmd-log/capture-commands";
const TIMING_API = "/api/extensions/aiti-cmd-log/timing/config";
const COMMAND_RE = /^[A-Za-z0-9._+-]+$/;

/** Inline settings card: manage the pi-cmd-log capture whitelist. */
function CaptureSettings(props: { onClose: () => void }) {
  const [cfg, setCfg] = useState<any>(null);
  const [extra, setExtra] = useState<string[]>([]);
  const [disabled, setDisabled] = useState<string[]>([]);
  const [input, setInput] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [timingCfg, setTimingCfg] = useState<any>(null);
  const [longSec, setLongSec] = useState("");
  const [recentKeep, setRecentKeep] = useState("");
  const [timingSaved, setTimingSaved] = useState(false);

  useEffect(() => {
    getJson(CAPTURE_API)
      .then((d) => { setCfg(d); setExtra(d.extra || []); setDisabled(d.disabled || []); })
      .catch((e) => setError(String((e && e.message) || e)));
    getJson(TIMING_API)
      .then((d) => {
        setTimingCfg(d);
        setLongSec(String(Math.max(0, Math.round((Number(d.longMs) || 0) / 1000))));
        setRecentKeep(String(Math.max(0, Math.round(Number(d.recentLimit) || 0))));
      })
      .catch((e) => setError(String((e && e.message) || e)));
  }, []);

  const toggle = (name: string, on: boolean) =>
    setDisabled((prev) => (on ? prev.filter((x) => x !== name) : [...prev, name]));
  const add = () => {
    const name = input.trim();
    if (!name) return;
    if (!COMMAND_RE.test(name)) { setError(tr("cl.captureInvalid", "Invalid command name")); return; }
    setExtra((prev) => (prev.includes(name) ? prev : [...prev, name]));
    setDisabled((prev) => prev.filter((x) => x !== name));
    setInput("");
    setError(null);
  };
  const save = () => {
    setBusy(true);
    fetch(apiUrl(CAPTURE_API), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ extraCommands: extra, disabledCommands: disabled }),
    })
      .then(async (res) => {
        const body = await res.json().catch(() => null);
        if (!res.ok || !body || body.ok === false) throw new Error((body && body.error) || `HTTP ${res.status}`);
        props.onClose();
      })
      .catch((e) => setError(String((e && e.message) || e)))
      .finally(() => setBusy(false));
  };
  const saveTiming = () => {
    const sec = Number(longSec);
    const keep = Number(recentKeep);
    if (!Number.isFinite(sec) || sec < 0) { setError(tr("cl.timing.invalid", "Enter a non-negative number of seconds")); return; }
    if (!Number.isInteger(keep) || keep < 0 || keep > 100) { setError(tr("cl.timing.invalidRecent", "Enter 0-100 recent records")); return; }
    setTimingSaved(false);
    postJson(TIMING_API, { longMs: Math.round(sec * 1000), recentLimit: keep })
      .then((d) => {
        setTimingCfg(d);
        setTimingSaved(true);
        setError(null);
      })
      .catch((e) => setError(String((e && e.message) || e)));
  };

  const builtin: string[] = Array.isArray(cfg?.builtin) ? cfg.builtin : [];
  return (
    <div style={S.settingsCard} onClick={(e: any) => e.stopPropagation()}>
      <div style={S.row}>
        <span style={{ fontWeight: 700, fontSize: 11 }}>{tr("cl.captureSettings", "Capture settings")}</span>
        <div style={{ flex: 1 }} />
        <button className="cmdlog-btn" style={S.btn} onClick={props.onClose}>✕</button>
      </div>
      {cfg?.path ? <div style={S.dim as any} title={cfg.path}>{cfg.path}</div> : null}
      <div style={S.captureGroup}>{tr("cl.captureBuiltin", "Builtin filters")}</div>
      <div style={S.captureList}>
        {builtin.map((name) => (
          <label key={name} style={S.captureItem} title={name}>
            <input type="checkbox" checked={!disabled.includes(name)} onChange={(e: any) => toggle(name, e.target.checked)} />
            {name}
          </label>
        ))}
      </div>
      <div style={S.captureGroup}>{tr("cl.captureExtra", "Custom filters")}</div>
      <div style={S.captureList}>
        {extra.length === 0 ? <span style={S.dim}>—</span> : extra.map((name) => (
          <span key={name} style={S.captureTag}>
            {name}
            <button className="cmdlog-btn" style={{ border: "none", background: "none", color: "inherit", cursor: "pointer", padding: 0 }}
              onClick={() => setExtra((prev) => prev.filter((x) => x !== name))}>✕</button>
          </span>
        ))}
      </div>
      <div style={S.row}>
        <input value={input} placeholder={tr("cl.captureAddPlaceholder", "command name")}
          style={{ ...S.acInput, flex: 1 }} onChange={(e: any) => setInput(e.target.value)}
          onKeyDown={(e: any) => { if (e.key === "Enter") { e.preventDefault(); add(); } }} />
        <button className="cmdlog-btn" style={S.btn} onClick={add}>{tr("cl.captureAdd", "Add")}</button>
      </div>
      {error ? <div style={S.err}>{error}</div> : null}
      <div style={S.row}>
        <button className="cmdlog-btn" style={S.btn} disabled={busy} onClick={save}>{busy ? "…" : tr("cl.captureSave", "Save")}</button>
        <button className="cmdlog-btn" style={S.btn} onClick={props.onClose}>{tr("cl.captureCancel", "Cancel")}</button>
      </div>
      <div style={S.dim}>{tr("cl.captureHint", "New pi sessions pick this up; running sessions keep their set.")}</div>
      <div style={{ ...S.captureGroup, marginTop: 6 }}>{tr("cl.timing.settings", "Long-command timing")}</div>
      <div style={S.row}>
        <span style={S.dim}>{tr("cl.timing.thresholdShort", "Count runs ≥")}</span>
        <input type="number" min={0} max={86400} step={1} value={longSec}
          onChange={(e: any) => { setLongSec(e.target.value); setTimingSaved(false); }}
          onKeyDown={(e: any) => { if (e.key === "Enter") { e.preventDefault(); saveTiming(); } }}
          style={{ ...S.acInput, width: 90, flex: "0 0 auto" }} />
        <span style={S.dim}>{tr("cl.timing.seconds", "seconds")}</span>
      </div>
      <div style={S.row}>
        <span style={S.dim}>{tr("cl.timing.recentShort", "Keep recent")}</span>
        <input type="number" min={0} max={100} step={1} value={recentKeep}
          onChange={(e: any) => { setRecentKeep(e.target.value); setTimingSaved(false); }}
          onKeyDown={(e: any) => { if (e.key === "Enter") { e.preventDefault(); saveTiming(); } }}
          style={{ ...S.acInput, width: 90, flex: "0 0 auto" }} />
        <span style={S.dim}>{tr("cl.timing.records", "records")}</span>
        <button className="cmdlog-btn" style={S.btn} onClick={saveTiming}>{tr("cl.timing.save", "Save")}</button>
        {timingSaved ? <span style={S.ok}>{tr("cl.timing.saved", "Saved")}</span> : null}
      </div>
      {timingCfg?.source === "env" ? <div style={S.dim}>{tr("cl.timing.envOverride", "Overridden by AITI_CMD_LOG_LONG_MS")}</div> : null}
      {timingCfg?.recentLimitSource === "env" ? <div style={S.dim}>{tr("cl.timing.recentEnvOverride", "Overridden by AITI_CMD_LOG_RECENT_LIMIT")}</div> : null}
      <div style={S.dim}>{tr("cl.timing.recentHint", "FIFO: the oldest runs drop first once the cap is reached.")}</div>
      <div style={S.dim}>{tr("cl.timing.hint", "Only runs at or above the threshold are counted; failures are aggregated separately and never enter the average.")}</div>
    </div>
  );
}

// ---------- dock panel body ----------
function Panel(props: { visible?: boolean }) {
  ensureCss();
  const [sessions, setSessions] = useState<any[] | null>(null);
  const [session, setSession] = useState("");
  const [commands, setCommands] = useState<any[] | null>(null);
  const [openId, setOpenId] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // The panel follows the chat's CURRENT session: on mount, when the chat
  // actually switches, and when the dock re-expands. A manual pick in the
  // picker survives running-session snapshots: those fire constantly while the
  // chat streams and must never force the panel back to the chat session.
  const chatSessionRef = useRef<string | null>(sessionSnapshot()?.sessionId || null);
  const syncCurrent = (list: any[] | null) => {
    const cur = sessionSnapshot()?.sessionId || null;
    chatSessionRef.current = cur;
    if (!cur) return;
    if (list && list.some((s: any) => s.id === cur)) setSession(cur);
  };

  // follow=true (mount / chat switch / dock re-expand) moves to the chat's
  // session; otherwise the current selection is kept (the Refresh button must
  // not yank the panel away from what the user picked).
  const loadSessions = (follow = false) => {
    getJson("/api/extensions/aiti-cmd-log/sessions")
      .then((d) => {
        const list = d.sessions || [];
        setSessions(list);
        setSession((prev: string) => {
          if (follow) {
            const cur = sessionSnapshot()?.sessionId || null;
            if (cur && list.some((s: any) => s.id === cur)) return cur;
          }
          if (prev && list.some((s: any) => s.id === prev)) return prev; // keep a valid user pick
          return (list[0] && list[0].id) || "";
        });
      })
      .catch((e) => setError(String((e && e.message) || e)));
  };
  const loadCommands = (sid: string) => {
    if (!sid) return;
    setCommands(null);
    getJson(`/api/extensions/aiti-cmd-log/commands?session=${encodeURIComponent(sid)}`)
      .then((d) => setCommands(d.commands || []))
      .catch((e) => setError(String((e && e.message) || e)));
  };

  useEffect(() => { loadSessions(true); }, []);
  useEffect(() => { setOpenId(null); loadCommands(session); }, [session]);
  // Live follow: the chat switched sessions while the panel is open.
  useEffect(() => {
    const off = subscribeSession((snap: any) => {
      const cur = snap?.sessionId || null;
      // Same chat: a snapshot (streaming, status change) - never override a pick.
      if (!cur || cur === chatSessionRef.current) return;
      chatSessionRef.current = cur;
      if (sessions && sessions.some((s: any) => s.id === cur)) setSession(cur);
      else loadSessions(true); // switch to an unrecorded session → reload (it may appear once recorded)
    });
    return () => { try { off?.(); } catch { /* ignore */ } };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [session, sessions]);
  // Dock re-expand (visible flips): re-sync to the current session.
  useEffect(() => {
    if (props.visible) syncCurrent(sessions);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.visible]);

  // The picker stays pinned above the scroll area; only the command list scrolls.
  const picker = sessions && sessions.length
    ? <SessionPicker
        key="session"
        sessions={sessions}
        value={session}
        onPick={(id: string) => setSession(id)}
        onRefresh={() => { loadSessions(); loadCommands(session); }}
        onSettings={() => setSettingsOpen((v) => !v)}
      />
    : null;
  const rows: any[] = [];
  if (error) rows.push(<div key="err" style={S.err}>{error}</div>);
  if (commands === null && session) rows.push(<div key="loading" style={S.dim}>{tr("cl.loading", "Loading…")}</div>);
  if (commands && !commands.length) rows.push(<div key="empty" style={S.dim}>{tr("cl.empty", "No logged commands yet.")}</div>);
  for (const c of commands || []) {
    const open = openId === c.toolCallId;
    rows.push(
      <div key={c.toolCallId} className={"cmdlog-row" + (open ? " cmdlog-open" : "")} style={{ ...S.item(open), flexDirection: "column" }} onClick={() => setOpenId(open ? null : c.toolCallId)}>
        <div style={S.cmdRow}>
          <span className="cmdlog-dot" style={{ background: c.isError ? "var(--red, #e5484d)" : "var(--green, #46a758)" }} />
          <div style={S.cmd} title={c.command}>{c.command}</div>
        </div>
        <div style={S.meta as any}>
          <span style={c.isError ? S.err : S.ok}>{`exit ${c.exitCode ?? "?"}`}</span>
          {c.durationMs != null ? <span>{`${c.durationMs}ms`}</span> : null}
          {c.hasTee ? <span style={S.badge as any}>{`${tr("cl.tee", "tee")} ${fmtBytes(c.teeBytes)}`}</span> : null}
          {c.hasRedirect ? <span style={S.badge as any}>{`${tr("cl.redirect", "redirect")} ${fmtBytes(c.redirectBytes)}`}</span> : null}
          {c.truncated ? <span style={S.badge as any}>{tr("cl.truncated", "truncated")}</span> : null}
          <span>{fmtTime(c.ts)}</span>
        </div>
        {open ? <OutputView session={session} toolCallId={c.toolCallId} onClose={() => setOpenId(null)} /> : null}
      </div>,
    );
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6, height: "100%", minHeight: 0, padding: "4px 10px 8px" }}>
      {settingsOpen ? <CaptureSettings onClose={() => setSettingsOpen(false)} /> : null}
      {picker}
      <div style={{ ...S.list, gap: 4 }}>
        {rows.length ? rows : <div style={S.dim}>{tr("cl.empty", "No logged commands yet.")}</div>}
      </div>
    </div>
  );
}

/** Dock face — unified DockBody chrome; renders only while docked (left sidebar / right panel / float). */
export function CmdLogDockFace() {
  const st = usePresent(CL_KEY);
  const visible = isSidebarDockState(st);
  if (!visible) return null;
  return (
    <DockBodyHost>
      <Panel visible={visible} />
    </DockBodyHost>
  );
}

// DockBody needs the ext-float-dock import at module level; keep it here so the
// dock face only pays for it when docked (same split as sysmon's app file).
import { DockBody } from "@aiti-ai/ext-shared/ext-float-dock";
function DockBodyHost(props: { children?: unknown }) {
  return (
    <DockBody itemKey={CL_KEY} title={tr("cl.dock.title", "Command log")} icon={{ url: apiUrl("/api/extensions/aiti-cmd-log/assets/icon.svg") }}
      chrome="section" kind="dockable"
      zones={[CL_ZONE, "right-panel"]} defaultZone={CL_ZONE}>
      {props.children}
    </DockBody>
  );
}

// ---------- follow window (opened via the openFullLog service) ----------
function FullLogWindow(props: { cmdId: string; title: string; sessionId?: string | null }) {
  return (
    <div style={S.winMask}>
      <div data-ext-float="1" data-ext-float-w="860" data-ext-float-h="600" data-ext-float-full="1"
        style={S.winPanel} onClick={(e: any) => e.stopPropagation()}>
        <div style={S.winTitlebar}>
          <span style={{ width: 18, height: 18, borderRadius: 5, background: "var(--bg-hover, rgba(128,128,128,0.12))", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "var(--accent, #4c8dd8)" }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <rect x="3" y="4" width="18" height="16" rx="2" />
              <path d="M7 9l3 3-3 3" />
              <path d="M13 15h4" />
            </svg>
          </span>
          <span style={S.winTitle}>{tr("cl.win.title", "Full log")}</span>
          <span title={winState.title || winState.cmdId || ""} style={S.winSubtitle}>$ {winState.title || winState.cmdId}</span>
          <button className="cmdlog-btn" style={S.btn} onClick={winDock}
            title={tr("cl.win.dock", "Dock to the right panel")} aria-label={tr("cl.win.dock", "Dock to the right panel")}>⇱</button>
          <button className="cmdlog-btn" style={S.btn} onClick={winClose} aria-label="Close">✕</button>
        </div>
        <div style={S.winBody}>
          <FollowView cmdId={props.cmdId} sessionId={props.sessionId} command={props.title} />
        </div>
      </div>
    </div>
  );
}

/** Host-mounted dialogs slot: renders nothing until the service opens the window. */
export function FullLogWindowSlot() {
  const [, force] = useState(0);
  useEffect(() => {
    bindPresentSync();
    const fn = () => force((n: number) => n + 1);
    winListeners.add(fn);
    return () => { winListeners.delete(fn); };
  }, []);
  if (!winState.open || winState.docked || !winState.cmdId) return null;
  return <FullLogWindow key={winState.cmdId} cmdId={winState.cmdId} title={winState.title} sessionId={winState.sessionId} />;
}

/**
 * Right-panel face of the follow view (rightFileDock item "fulllog"): the same
 * FollowView the floating window shows, rendered only while the dock state is
 * docked:right-panel. The host TabBar tab owns close/move; the row's ↗ brings
 * the view back to a floating window.
 */
export function FullLogDockFace() {
  const st = usePresent(FL_KEY);
  const [, force] = useState(0);
  useEffect(() => {
    bindPresentSync();
    const fn = () => force((n: number) => n + 1);
    winListeners.add(fn);
    return () => { winListeners.delete(fn); };
  }, []);
  if (st !== `docked:${FL_ZONE}` || !winState.open || !winState.cmdId) return null;
  return (
    <DockBody itemKey={FL_KEY} zone={FL_ZONE} title={tr("cl.win.title", "Full log")} chrome="tab" zones={[FL_ZONE]} defaultZone={FL_ZONE}>
      <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, padding: "4px 8px 8px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6, paddingBottom: 4 }}>
          <span title={winState.title || winState.cmdId || ""} style={S.winSubtitle}>$ {winState.title || winState.cmdId}</span>
          <button className="cmdlog-btn" style={S.btn} onClick={winFloat}
            title={tr("cl.win.float", "Float as a window")} aria-label={tr("cl.win.float", "Float as a window")}>↗</button>
        </div>
        <FollowView key={winState.cmdId} cmdId={winState.cmdId} sessionId={winState.sessionId} command={winState.title} />
      </div>
    </DockBody>
  );
}

// ---------- duration estimate window (opened via the openTiming service) ----------
/** 1s tick of a running duration (a local clock, not server polling). */
function useElapsedMs(startedAt?: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (startedAt === undefined) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [startedAt]);
  return startedAt === undefined ? 0 : Math.max(0, now - startedAt);
}

/**
 * toolCallActions slot item for bash calls: Log (full-output follow window),
 * download, and the estimate action once the run has lasted 5 seconds.
 * The host only supplies the facts; every action and its gate lives here.
 */
export function BashLogActions(props: {
  toolCallId?: string; toolName?: string; input?: unknown; sessionId?: string; cwd?: string;
  running?: boolean; startedAt?: number; durationMs?: number; hasResult?: boolean; notRun?: boolean;
}) {
  const command = props.toolName === "bash" && props.input && typeof (props.input as { command?: unknown }).command === "string"
    ? (props.input as { command: string }).command
    : "";
  // Hooks must run unconditionally: the command text streams in after the first
  // render, so an early return before the tick hook would change the hook count.
  const startedAt = props.running ? props.startedAt : undefined;
  const elapsedMs = useElapsedMs(startedAt);
  if (!command || !props.toolCallId || props.notRun) return null;
  const showEstimate = estimateActionVisible({ running: Boolean(props.running), startedAt, elapsedMs });
  // Running: aiti-cmd's live log (what has been written so far, incomplete by
  // nature). Settled: this extension's archive of the final output.
  const liveQs = new URLSearchParams();
  if (props.sessionId) liveQs.set("session", props.sessionId);
  liveQs.set("cmd", command.slice(0, CMD_MATCH_CHARS));
  const downloadHref = props.running
    ? apiUrl(`/api/extensions/aiti-cmd/pi-commands/${encodeURIComponent(props.toolCallId)}/full-log/download?${liveQs.toString()}`)
    : props.sessionId
      ? apiUrl(`/api/extensions/aiti-cmd-log/download?session=${encodeURIComponent(props.sessionId)}&toolCallId=${encodeURIComponent(props.toolCallId)}&cmd=${encodeURIComponent(command.slice(0, CMD_MATCH_CHARS))}`)
      : null;
  const btnStyle = { ...S.btn, display: "inline-flex", alignItems: "center", gap: 4 };
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 4, flexShrink: 0, minWidth: 0 }}>
      <button type="button" className="cmdlog-btn" onClick={() => winOpen({ cmdId: props.toolCallId, title: command, sessionId: props.sessionId })}
        title={tr("cl.log.open", "Open the full output")} style={btnStyle}>
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><rect x="3" y="4" width="18" height="16" rx="2" /><path d="M7 9l3 3-3 3" /><path d="M13 15h4" /></svg>
        {tr("cl.log.button", "Log")}
      </button>
      {downloadHref ? (
        <a href={downloadHref} download="" title={tr("cl.full.download", "Download the full log")} style={{ ...btnStyle, textDecoration: "none" }}>⤓</a>
      ) : null}
      {showEstimate ? (
        <button type="button" className="cmdlog-btn"
          onClick={() => timingOpen({ cmdId: props.toolCallId, command, cwd: props.cwd, sessionId: props.sessionId, startedAt, settled: false })}
          title={tr("cl.timing.actionTip", "Run history and expected finish time")} style={btnStyle}>
          <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" /></svg>
          {tr("cl.timing.action", "Est")}
        </button>
      ) : null}
    </span>
  );
}

function StatCell(props: { label: string; value: string; tone?: "err" | "ok" }) {
  const tone = props.tone === "err" ? S.err : props.tone === "ok" ? S.ok : {};
  return (
    <div style={S.statCell}>
      <span style={S.statLabel}>{props.label}</span>
      <span style={{ ...S.statValue, ...tone }}>{props.value}</span>
    </div>
  );
}

/**
 * Long-command history for one chat command: runs at or above the threshold,
 * success/failure split, success-average + 20% estimate, expected finish.
 * Reads the stats once on open (local 1s clock afterwards, no server polling).
 */
function TimingWindow(props: { cmdId: string; command: string; cwd: string | null; sessionId: string | null; startedAt: number | null; durationMs: number | null; settled: boolean }) {
  const [data, setData] = useState<any>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  // The command's end, learned from the follow pump (fulllog-end) or from the
  // follow response when it already finished. Freezes the clock and re-reads stats.
  const [ended, setEnded] = useState(props.settled);
  const [endedAt, setEndedAt] = useState<number | null>(props.settled ? Date.now() : null);
  const endRef = useRef(false);

  const load = () => {
    if (!props.command) return;
    setLoading(true);
    postJson("/api/extensions/aiti-cmd-log/timing", { cmd: props.command, cwd: props.cwd ?? "", toolCallId: props.cmdId })
      .then((d) => { setData(d); setError(null); })
      .catch((e) => setError(String((e && e.message) || e)))
      .finally(() => setLoading(false));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(() => { load(); }, [props.command, props.cwd]);
  useEffect(() => {
    if (ended) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [ended]);
  // End detection is event-driven: the follow pump publishes fulllog-end on
  // cmd-<id> when the command's index line lands (no polling). The same pump
  // also tells us immediately when the command is already finished.
  useEffect(() => {
    if (props.settled) return;
    const markEnded = () => {
      if (endRef.current) return;
      endRef.current = true;
      setEnded(true);
      setEndedAt(Date.now());
      load();
    };
    let off: (() => void) | null = null;
    const sub = getExtService<(cb: (f: any) => void, topics: string[]) => { off?: () => void }>("aiti-event-bus.subscribe-topics");
    if (sub) {
      const s = sub((f: any) => { if (f?.evt === "fulllog-end") markEnded(); }, [`cmd-${props.cmdId}`]);
      off = () => { try { s?.off?.(); } catch { /* ignore */ } };
    }
    void fetch(apiUrl("/api/extensions/aiti-cmd-log/follow"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: props.sessionId || "", toolCallId: props.cmdId }),
    }).then((res) => res.json()).then((body) => {
      if (body?.finished) markEnded();
    }).catch(() => { /* no end event; the clock keeps running */ });
    return () => {
      off?.();
      // Release the one follow subscription we started (a finished follow is gone).
      void fetch(apiUrl("/api/extensions/aiti-cmd-log/unfollow"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ toolCallId: props.cmdId }),
      }).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.cmdId, props.sessionId, props.settled]);

  const exact = data?.exact ?? null;
  const global = data?.global ?? null;
  const stats = exact ?? global;
  const thresholdMs = typeof data?.longMs === "number" ? data.longMs : 20_000;
  const estimate = stats?.estimateMs ?? null;
  const clockNow = endedAt ?? now;
  // Once ended, prefer the run's exact indexed duration (the end event may
  // arrive after the fact, e.g. when the window opens past the command's end).
  const actualMs = ended ? (data?.current?.durationMs ?? props.durationMs ?? null) : null;
  const elapsed = ended
    ? (actualMs ?? (props.startedAt != null ? Math.max(0, clockNow - props.startedAt) : null))
    : props.startedAt != null ? Math.max(0, now - props.startedAt) : null;
  const expectedEnd = !ended && props.startedAt != null && estimate != null ? props.startedAt + estimate : null;
  const remaining = expectedEnd != null ? expectedEnd - now : null;

  return (
    <div style={S.winMask} onClick={timingClose}>
      <div data-ext-float="1" data-ext-float-w="640" data-ext-float-h="560" data-ext-float-full="1"
        style={{ ...S.winPanel, width: "640px", height: "auto", maxHeight: "86vh" }} onClick={(e: any) => e.stopPropagation()}>
        <div style={S.winTitlebar}>
          <span style={{ width: 18, height: 18, borderRadius: 5, background: "var(--bg-hover, rgba(128,128,128,0.12))", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0, color: "var(--accent, #4c8dd8)" }}>
            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
              <circle cx="12" cy="12" r="9" /><path d="M12 7v5l3 2" />
            </svg>
          </span>
          <span style={S.winTitle}>{tr("cl.timing.title", "Duration estimate")}</span>
          <span title={props.cmdId} style={S.winSubtitle}>{props.cmdId}</span>
          <button className="cmdlog-btn" style={S.btn} onClick={load} title={tr("cl.timing.refresh", "Refresh")} aria-label={tr("cl.timing.refresh", "Refresh")}>
            {loading ? "…" : (
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="23 4 23 10 17 10" /><polyline points="1 20 1 14 7 14" />
                <path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15" />
              </svg>
            )}
          </button>
          <button className="cmdlog-btn" style={S.btn} onClick={timingClose} aria-label="Close">✕</button>
        </div>
        <div style={{ ...S.winBody, overflowY: "auto" }}>
          <pre style={{ ...S.pre, maxHeight: 140 }}>{props.command}</pre>
          <div style={S.row}>
            <span style={S.dim}>{tr("cl.timing.cwd", "cwd")}</span>
            <span style={{ ...S.cmd, flex: 1 }} title={props.cwd ?? ""}>{props.cwd || "—"}</span>
          </div>
          {error ? <div style={S.err}>{error}</div> : null}
          {loading && !data ? <div style={S.dim}>{tr("cl.timing.loading", "Loading…")}</div> : null}
          {elapsed != null ? (
            <div style={S.timingHero}>
              <span style={S.dim}>{tr("cl.timing.elapsed", "Elapsed")}</span>
              <span style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtMs(elapsed)}</span>
              {!ended ? <span style={S.dim}>{tr("cl.timing.running", "running")}</span> : <span style={S.dim}>{tr("cl.timing.settled", "Finished")}</span>}
            </div>
          ) : null}
          {stats ? (
            <>
              <div style={S.timingHero}>
                <span style={S.dim}>{tr("cl.timing.estimate", "Estimated total")}</span>
                <span style={S.timingBig}>{estimate != null ? fmtMs(estimate) : "—"}</span>
                <span style={S.dim}>
                  {estimate != null
                    ? tr("cl.timing.avgPlus", "success average {avg} + 20%, capped at {max}")
                      .replace("{avg}", fmtMs(stats.success.avgMs))
                      .replace("{max}", fmtMs(stats.success.maxMs))
                    : tr("cl.timing.noSuccess", "No successful run yet")}
                </span>
              </div>
              {!ended && expectedEnd != null && remaining != null ? (
                <div style={S.timingHero}>
                  <span style={S.dim}>{tr("cl.timing.expectedEnd", "Expected finish")}</span>
                  <span style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtClock(expectedEnd)}</span>
                  <span style={remaining >= 0 ? S.ok : S.err}>
                    {remaining >= 0
                      ? tr("cl.timing.remaining", "remaining {time}").replace("{time}", fmtMs(remaining))
                      : tr("cl.timing.overdue", "over estimate by {time}").replace("{time}", fmtMs(-remaining))}
                  </span>
                </div>
              ) : null}
              {ended && elapsed == null && actualMs != null ? (
                <div style={S.timingHero}>
                  <span style={S.dim}>{tr("cl.timing.settled", "Finished")}</span>
                  <span style={{ fontWeight: 700, fontVariantNumeric: "tabular-nums" }}>{fmtMs(actualMs)}</span>
                </div>
              ) : null}
              <div style={S.dim}>
                {tr("cl.timing.scope", "Scope")}: {exact ? tr("cl.timing.scopeCwd", "this directory") : tr("cl.timing.scopeGlobal", "all directories (no run in this directory)")}
                {` · ≥ ${fmtMs(thresholdMs)}`}
              </div>
              <div style={S.timingGrid}>
                <StatCell label={tr("cl.timing.runs", "Runs")} value={String(stats.count)} />
                <StatCell label={`${tr("cl.timing.success", "Success")} · ${tr("cl.timing.average", "Average")}`} value={stats.success.count ? fmtMs(stats.success.avgMs) : "—"} tone="ok" />
                <StatCell label={`${tr("cl.timing.success", "Success")} · ${tr("cl.timing.shortest", "Shortest")}`} value={stats.success.count ? fmtMs(stats.success.minMs) : "—"} />
                <StatCell label={`${tr("cl.timing.success", "Success")} · ${tr("cl.timing.longest", "Longest")}`} value={stats.success.count ? fmtMs(stats.success.maxMs) : "—"} />
                <StatCell label={`${tr("cl.timing.success", "Success")} · ${tr("cl.timing.total", "Total")}`} value={stats.success.count ? fmtMs(stats.success.totalMs) : "—"} />
                <StatCell label={`${tr("cl.timing.failure", "Failure")} · ${tr("cl.timing.runs", "Runs")}`} value={String(stats.failure.count)} tone={stats.failure.count ? "err" : undefined} />
              </div>
              {stats.failure.count > 0 ? (
                <div style={{ ...S.dim, color: "var(--red, #e5484d)" }}>
                  {`${tr("cl.timing.failure", "Failure")}: ${stats.failure.count} · ${tr("cl.timing.shortest", "Shortest")} ${fmtMs(stats.failure.minMs)} · ${tr("cl.timing.longest", "Longest")} ${fmtMs(stats.failure.maxMs)} · ${tr("cl.timing.average", "Average")} ${fmtMs(stats.failure.avgMs)} · ${tr("cl.timing.total", "Total")} ${fmtMs(stats.failure.totalMs)}`}
                </div>
              ) : null}
              {exact && global && global.count !== exact.count ? (
                <div style={S.dim}>
                  {tr("cl.timing.globalRef", "All directories: {count} runs · success average {avg}")
                    .replace("{count}", String(global.count))
                    .replace("{avg}", global.success.count ? fmtMs(global.success.avgMs) : "—")}
                </div>
              ) : null}
              <div style={S.captureGroup}>{tr("cl.timing.recent", "Recent runs")}</div>
              <div>
                {stats.recent.map((r: any, i: number) => (
                  <div key={`${r.ts ?? ""}-${i}`} style={S.recentRow}>
                    <span style={{ width: 118, flexShrink: 0 }}>{fmtTime(r.ts)}</span>
                    <span style={{ fontVariantNumeric: "tabular-nums", fontWeight: 600, width: 70, flexShrink: 0 }}>{fmtMs(Number(r.durationMs) || 0)}</span>
                    <span style={r.failed ? S.err : S.ok}>{r.failed ? tr("cl.timing.failed", "failed") : `exit ${r.exitCode ?? 0}`}</span>
                    {r.cwd ? <span style={{ ...S.dim, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={r.cwd}>{r.cwd}</span> : null}
                  </div>
                ))}
              </div>
            </>
          ) : (!loading ? (
            <>
              <div style={S.dim}>{tr("cl.timing.empty", "No run at or above {sec}s recorded yet.").replace("{sec}", String(Math.round(thresholdMs / 1000)))}</div>
              <div style={S.dim}>{tr("cl.timing.emptyHint", "The threshold can be changed in the command log settings.")}</div>
            </>
          ) : null)}
          <div style={S.dim}>{tr("cl.timing.hint", "Only runs at or above the threshold are counted; failures are aggregated separately and never enter the average.")}</div>
        </div>
      </div>
    </div>
  );
}

/** Host-mounted dialogs slot: renders nothing until the service opens the window. */
export function TimingWindowSlot() {
  const [, force] = useState(0);
  useEffect(() => {
    const fn = () => force((n: number) => n + 1);
    timingListeners.add(fn);
    return () => { timingListeners.delete(fn); };
  }, []);
  if (!timingState.open || !timingState.cmdId) return null;
  return (
    <TimingWindow
      key={timingState.cmdId}
      cmdId={timingState.cmdId}
      command={timingState.command}
      cwd={timingState.cwd}
      sessionId={timingState.sessionId}
      startedAt={timingState.startedAt}
      durationMs={timingState.durationMs}
      settled={timingState.settled}
    />
  );
}

const FOLLOW_WINDOW_BYTES = 262144;
const BUFFER_CAP_CHARS = 8 * 1024 * 1024;
const byteLenOf = (s: string) => new TextEncoder().encode(s).length;
const baseNameOf = (p: string) => p.split(/[\\/]/).pop() || p;

interface LogFile {
  path: string;
  bytes: number;
  content: string;
  /** Original redirect target, when path is our persisted copy. */
  source?: string;
  /** Byte offset of content[0] in the file; line numbers are exact only at 0. */
  start: number;
}

/**
 * Unified command-matching rule (keep in sync with lookup.ts and aiti-cmd's
 * full-log.ts): the command is matched on its first CMD_MATCH_CHARS characters
 * and only that prefix is sent, so a multi-KB command stays under proxy limits.
 */
const CMD_MATCH_CHARS = 500;
function appendCmd(qs: URLSearchParams, command?: string | null): void {
  if (command) qs.set("cmd", command.slice(0, CMD_MATCH_CHARS));
}

function FollowView(props: { cmdId: string; sessionId?: string | null; command?: string | null }) {
  ensureCss();
  const [meta, setMeta] = useState<any>(null);
  const [ended, setEnded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [active, setActive] = useState(0);
  const [tabs, setTabs] = useState<{ path: string; bytes: number; source?: string }[]>([]);
  const [paused, setPaused] = useState(false);
  const preRef = useRef<HTMLPreElement | null>(null);
  const ref = useRef({ head: 0, total: 0, busy: false, source: "", seq: 0, mode: "live" as "archive" | "live" });
  const pausedRef = useRef(false); // jumped to the head window: live frames ignored until "last"
  const filesRef = useRef<LogFile[]>([]);
  const offsetsRef = useRef(new Map<string, number>());
  const activeRef = useRef(0);
  // msg-smart card layer + line cache (see the popover adapter above).
  const smartLayerRef = useRef<HTMLDivElement | null>(null);
  const lineCacheRef = useRef<{ text: string; lines: string[] }>({ text: "", lines: [] });
  const trimmedRef = useRef(false); // DOM buffer dropped leading text → rows no longer map to file lines
  const metaRef = useRef<any>(null);
  metaRef.current = meta;

  // ── msg-smart popover + @ mention (adapter helpers live above FollowView) ──
  const currentLogFile = () => filesRef.current[activeRef.current] ?? null;
  const currentLogPath = () => currentLogFile()?.path || "";
  const logCwd = () => {
    const c = metaRef.current?.entry?.cwd;
    if (typeof c === "string" && c) return c;
    return typeof window !== "undefined" ? (window as any).__piWebCwd || undefined : undefined;
  };
  const cachedLines = (pre: HTMLElement): string[] => {
    const text = pre.textContent || "";
    if (lineCacheRef.current.text === text) return lineCacheRef.current.lines;
    const lines = text.split("\n");
    lineCacheRef.current = { text, lines };
    return lines;
  };
  /** 1-based file line of row 0, only when the shown content starts at byte 0. */
  const shownLineBase = (): number | null => {
    const f = currentLogFile();
    return f && !trimmedRef.current ? fileLineOf(f.start, 0) : null;
  };
  const closeSmart = () => {
    const layer = smartLayerRef.current;
    if (layer) { layer.remove(); smartLayerRef.current = null; }
  };
  const smartSetInline = (node: unknown) => {
    let layer = smartLayerRef.current;
    if (!layer || !layer.isConnected) {
      layer = document.createElement("div");
      // Mount inside the follow window when it is one: aiti-float raises that panel
      // far above any fixed z-index a body-level card could use, so only a card in
      // its stacking context stays visible on top of it.
      (preRef.current?.closest("[data-ext-float]") || document.body).appendChild(layer);
      smartLayerRef.current = layer;
    }
    layer.innerHTML = "";
    const api = msgSmartPopover();
    const dom = api && typeof api.toDom === "function" ? api.toDom(node) : null;
    if (dom) layer.appendChild(dom);
  };
  const onPreClick = (e: any) => {
    const pre = preRef.current;
    if (!pre || nonCollapsedSelection()) return;
    const api = msgSmartPopover();
    if (!api) return;
    const { row, offset } = clickedLineInfo(pre, e.clientX, e.clientY);
    if (row < 0) return;
    const lineText = (cachedLines(pre)[row] || "").trim();
    if (!lineText) return;
    if (offset >= 0) (pre as any).__aitiClickedOffset = offset;
    else delete (pre as any).__aitiClickedOffset;
    api.open({
      text: lineText,
      cwd: logCwd(),
      element: pre,
      rowIndex: row,
      paragraphId: `cmdlog:${props.cmdId}:${currentLogPath()}:${row}`,
      float: true,
      click: { x: e.clientX, y: e.clientY },
      setInline: smartSetInline,
      close: closeSmart,
    });
  };
  const visibleRows = (): { start: number; end: number } | null => {
    const pre = preRef.current;
    if (!pre) return null;
    const rect = pre.getBoundingClientRect();
    if (!rect.height) return null;
    const top = clickedLineInfo(pre, rect.left + 4, rect.top + 4);
    const bottom = clickedLineInfo(pre, rect.left + 4, rect.bottom - 4);
    if (top.row < 0 || bottom.row < 0) return null;
    return rowRange(top.row, bottom.row);
  };
  /** Rows under the selection, else the visible window (for the @ mention's line range). */
  const rowsForMention = (): { start: number; end: number } | null => {
    const pre = preRef.current;
    const range = pre ? selectionInside(pre) : null;
    if (pre && range) {
      const text = pre.textContent || "";
      const a = charOffsetInElement(pre, range.startContainer, range.startOffset);
      const b = charOffsetInElement(pre, range.endContainer, range.endOffset);
      if (a >= 0 && b >= 0) return rowRange(rowAtOffset(text, a), rowAtOffset(text, b));
    }
    return visibleRows();
  };
  const mentionLog = () => {
    const path = currentLogPath();
    if (!path) return;
    const base = shownLineBase();
    const rows = base != null ? rowsForMention() : null;
    const text = buildLogAtText(
      path,
      rows && base != null ? base + rows.start : null,
      rows && base != null ? base + rows.end : null,
    );
    if (!text) return;
    if (appendComposerText(text)) return;
    // Old host without ctx.appendText: write through the composer service.
    const svc = getExtService<{ get?: (n: string) => unknown }>("pi-web.composer");
    const setInputValue = svc?.get?.("setInputValue") as ((value: string) => void) | undefined;
    if (typeof setInputValue !== "function") return;
    const ta = (svc?.get?.("textareaRef") as { current?: HTMLTextAreaElement | null } | undefined)?.current;
    const prev = ta ? ta.value : "";
    setInputValue(prev.trim() ? `${prev.trimEnd()}\n${text}` : text);
    const focus = svc?.get?.("focusComposer") as (() => void) | undefined;
    if (focus) focus();
  };

  function getJsonUrl(url: string): Promise<any> {
    return fetch(apiUrl(url), { cache: "no-store" }).then(async (res) => {
      const body = await res.json().catch(() => null);
      if (!res.ok || !body || body.ok === false) throw new Error((body && body.error) || `HTTP ${res.status}`);
      return body;
    });
  }
  // This extension's archive API: reads the cmd-logs index directly, so it
  // serves finished commands of ANY age (chat-footer use case).
  const getArchive = (offset: number, maxChars: number) => {
    const qs = new URLSearchParams({ session: props.sessionId || "", toolCallId: props.cmdId, offset: String(offset), maxChars: String(maxChars) });
    appendCmd(qs, props.command);
    return getJsonUrl(`/api/extensions/aiti-cmd-log/output?${qs.toString()}`);
  };
  // aiti-cmd's live/full-log API: running commands + memory fallback. Its
  // on-disk resolution is session-independent (live registry by toolCallId,
  // cross-session index scan), so this also serves commands that ran in a
  // subagent child pi under another session id.
  const getLive = (offset: number, maxChars: number) => {
    const qs = new URLSearchParams({ offset: String(offset), maxChars: String(maxChars) });
    if (props.sessionId) qs.set("session", props.sessionId);
    appendCmd(qs, props.command);
    return getJsonUrl(`/api/extensions/aiti-cmd/pi-commands/${encodeURIComponent(props.cmdId)}/full-log?${qs.toString()}`);
  };
  /** Download link of the current mode (same parameters as the window reads). */
  const downloadHref = (archive: boolean): string => {
    if (archive && props.sessionId) {
      const qs = new URLSearchParams({ session: props.sessionId, toolCallId: props.cmdId });
      appendCmd(qs, props.command);
      return `/api/extensions/aiti-cmd-log/download?${qs.toString()}`;
    }
    const qs = new URLSearchParams();
    if (props.sessionId) qs.set("session", props.sessionId);
    appendCmd(qs, props.command);
    const suffix = qs.toString();
    return `/api/extensions/aiti-cmd/pi-commands/${encodeURIComponent(props.cmdId)}/full-log/download${suffix ? `?${suffix}` : ""}`;
  };

  const appendText = (s: string) => {
    const pre = preRef.current;
    if (!pre || !s) return;
    const atBottom = pre.scrollHeight - pre.scrollTop - pre.clientHeight < 24;
    pre.appendChild(document.createTextNode(s));
    let overflow = pre.textContent.length - BUFFER_CAP_CHARS;
    if (overflow > 0) trimmedRef.current = true; // rows no longer start at the file's first line
    while (overflow > 0 && pre.firstChild) {
      const node = pre.firstChild;
      const len = node.textContent?.length ?? 0;
      if (len <= overflow) { pre.removeChild(node); overflow -= len; } else if (len > 0) { node.textContent = node.textContent!.slice(overflow); overflow = 0; }
    }
    if (atBottom) pre.scrollTop = pre.scrollHeight;
  };
  const prependText = (s: string) => {
    const pre = preRef.current;
    if (!pre || !s) return;
    const before = pre.scrollHeight - pre.scrollTop;
    pre.insertBefore(document.createTextNode(s), pre.firstChild);
    pre.scrollTop = pre.scrollHeight - before;
  };

  const syncTabs = () => setTabs(filesRef.current.map((f) => ({ path: f.path, bytes: f.bytes, source: f.source })));
  const renderActive = () => {
    const pre = preRef.current;
    if (pre) pre.textContent = filesRef.current[activeRef.current]?.content ?? "";
    trimmedRef.current = false;
    lineCacheRef.current = { text: "", lines: [] };
  };
  const pickTab = (i: number) => {
    activeRef.current = i;
    setActive(i);
    renderActive();
    try { msgSmartPopover()?.close(); } catch { /* ignore */ }
  };
  /** Replace the view with one window's per-file content (tail load / re-sync). */
  const initFrom = (d: any) => {
    const segs = Array.isArray(d.segments) && d.segments.length
      ? d.segments
      : [{ path: "", bytes: byteLenOf(d.content || ""), start: 0, content: d.content || "" }];
    filesRef.current = segs.map((s: any) => ({ path: String(s.path ?? ""), bytes: Number(s.bytes ?? 0), content: String(s.content ?? ""), source: typeof s.source === "string" ? s.source : undefined, start: Number(s.start ?? 0) }));
    offsetsRef.current = new Map(segs.map((s: any) => [String(s.path ?? ""), Number(s.start ?? 0) + byteLenOf(String(s.content ?? ""))] as [string, number]));
    activeRef.current = 0;
    setActive(0);
    syncTabs();
    renderActive();
  };

  const tailOf = (d: any) => {
    const st = ref.current;
    const seq = ++st.seq;
    st.busy = true;
    st.total = d.total || 0;
    st.source = d.source;
    setMeta(d);
    const start = Math.max(0, st.total - FOLLOW_WINDOW_BYTES);
    const next = d.mode === "archive"
      ? getArchive(start, FOLLOW_WINDOW_BYTES)
      : getLive(start, FOLLOW_WINDOW_BYTES);
    return next.then((d1) => {
      if (seq !== st.seq) return;
      st.head = start;
      initFrom(d1);
      setError(null);
      if (d.mode === "archive" || d.status === "done") setEnded(true);
    }).finally(() => { st.busy = false; });
  };

  const loadTail = () => {
    const st = ref.current;
    const seq = ++st.seq;
    st.busy = true;
    // A RUNNING command must follow its live source: archive-first would latch
    // onto an EARLIER run of the same command text (id recovery in resolveEntry)
    // and freeze the window on a finished log. Probe the live API first; a
    // finished command keeps archive-first (any age, complete).
    const live = (offset: number, maxChars: number) => getLive(offset, maxChars).then((d) => ({ ...d, mode: "live" as const }));
    const archive = (offset: number, maxChars: number) => getArchive(offset, maxChars).then((d) => ({ ...d, mode: "archive" as const }));
    const first = live(0, 2)
      .then((d) => (d.status === "running" ? d : props.sessionId ? archive(0, 2).catch(() => d) : d))
      .catch(() => (props.sessionId ? archive(0, 2) : Promise.reject(new Error("unknown pi-command"))));
    first.then((d) => { if (seq !== st.seq) return; st.mode = d.mode; tailOf(d); })
      .catch((e) => {
        if (seq !== st.seq) return;
        setError(/unknown pi-command|not found|entry not found/i.test(String((e && e.message) || e))
          ? tr("cl.full.apiMissing")
          : String((e && e.message) || e));
      })
      .finally(() => { st.busy = false; });
  };

  /** Jump to the very first bytes: show the head window and pause following. */
  const jumpFirst = () => {
    const st = ref.current;
    const pre = preRef.current;
    if (st.head <= 0) { if (pre) pre.scrollTop = 0; return; }
    if (st.busy) return;
    st.busy = true;
    const seq = ++st.seq;
    pausedRef.current = true;
    setPaused(true);
    const fetcher = st.mode === "archive" ? getArchive(0, FOLLOW_WINDOW_BYTES) : getLive(0, FOLLOW_WINDOW_BYTES);
    fetcher.then((d) => {
      if (seq !== st.seq) return;
      st.head = 0;
      initFrom(d);
      setError(null);
      const p = preRef.current;
      if (p) p.scrollTop = 0;
    })
      .catch((e) => {
        if (seq !== st.seq) return;
        // The jump failed: stay where we are and resume following.
        pausedRef.current = false;
        setPaused(false);
        setError(String((e && e.message) || e));
      })
      .finally(() => { st.busy = false; });
  };
  /** Jump to the newest bytes: reload the tail window and resume following. */
  const jumpLast = () => {
    pausedRef.current = false;
    setPaused(false);
    loadTail();
    const pre = preRef.current;
    if (pre) pre.scrollTop = pre.scrollHeight;
  };

  useEffect(() => {
    loadTail();
    // Ask this extension's own server to pump increments: it runs in the
    // instance serving this page, so following needs only the shared files
    // (detached agent sessions and cross-instance pages included).
    void fetch(apiUrl("/api/extensions/aiti-cmd-log/follow"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ session: props.sessionId || "", toolCallId: props.cmdId }),
    }).catch(() => {});
    const topic = `cmd-${props.cmdId}`;
    const sub = getExtService<(cb: (f: any) => void, topics: string[]) => { off?: () => void; ready?: Promise<void> }>("aiti-event-bus.subscribe-topics");
    let off: (() => void) | null = null;
    if (sub) {
      const s = sub((f: any) => {
        const st = ref.current;
        if (f.evt === "fulllog-end") {
          // The server saw the command finish: settle and switch to the archive.
          setEnded(true);
          if (!st.busy && !pausedRef.current) loadTail();
          return;
        }
        if (st.mode === "archive") return; // finished entry — static content
        if (pausedRef.current) return; // head window shown: live frames are ignored until "last" re-syncs
        if (f.evt === "fulllog") {
          const path = String(f.path ?? "");
          const offset = typeof f.offset === "number" ? f.offset : 0;
          const data = String(f.data ?? "");
          if (!data) return;
          // bytes = raw bytes the server read (exact even for invalid UTF-8);
          // older publishers only send data, so fall back to its encoded size.
          const dataBytes = typeof f.bytes === "number" ? f.bytes : byteLenOf(data);
          let file = filesRef.current.find((x) => x.path === path);
          if (!file) {
            // A file the initial window did not cover: start its cursor at the
            // frame's own offset so the first append is exact.
            file = { path, bytes: 0, content: "", start: offset };
            filesRef.current.push(file);
            offsetsRef.current.set(path, offset);
          }
          const shown = offsetsRef.current.get(path) ?? 0;
          if (offset > shown) { if (!st.busy) loadTail(); return; }
          if (offset + dataBytes <= shown) return;
          // Cursor and frame offsets are BYTES; skip the already-shown prefix in
          // byte space so multibyte output is not cut mid-character.
          const skip = Math.max(0, shown - offset);
          const piece = skip > 0 ? new TextDecoder().decode(new TextEncoder().encode(data).subarray(skip)) : data;
          if (!piece) return;
          file.content += piece;
          offsetsRef.current.set(path, offset + dataBytes);
          file.bytes = Math.max(file.bytes, offset + dataBytes);
          if (filesRef.current[activeRef.current] === file) appendText(piece);
          syncTabs();
        } else if (f.evt === "exit") {
          setEnded(true);
          if (!st.busy && !pausedRef.current) loadTail(); // switch to the archive copy after exit
        }
      }, [topic]);
      off = () => { try { s.off?.(); } catch { /* already gone */ } };
    }
    return () => {
      if (off) off();
      void fetch(apiUrl("/api/extensions/aiti-cmd-log/unfollow"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ toolCallId: props.cmdId }),
      }).catch(() => {});
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.cmdId]);

  // Selection inside the log → msg-smart's selection card (copy / quote / fill / new session).
  useEffect(() => {
    const onPointerUp = (e: PointerEvent) => {
      const pre = preRef.current;
      if (!pre) return;
      const range = selectionInside(pre);
      if (!range) return;
      const api = msgSmartPopover();
      if (!api) return;
      const text = (window.getSelection()?.toString() || "").replace(/\u00a0/g, " ").trim();
      if (!text) return;
      api.open({
        isSelection: true, text, range, element: pre, doc: document, win: window,
        cwd: logCwd(), layerHost: pre.closest("[data-ext-float]") || undefined,
        click: { x: e.clientX, y: e.clientY },
      });
    };
    document.addEventListener("pointerup", onPointerUp, true);
    return () => document.removeEventListener("pointerup", onPointerUp, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // Unmount: drop the card layer with the window.
  useEffect(() => () => {
    if (!smartLayerRef.current) return;
    try { msgSmartPopover()?.close(); } catch { /* ignore */ }
    closeSmart();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const st = ref.current;
  const activeTab = tabs[Math.min(active, Math.max(0, tabs.length - 1))];
  const sourceLabel = meta
    ? meta.source === "redirect" ? "" // the file path below says what it is
      : meta.source === "tee" || meta.source === "live" ? tr("cl.full.sourceLive")
        : meta.source === "pi-temp" || meta.source === "index" ? tr("cl.full.sourceIndex")
          : tr("cl.full.sourceMemory")
    : "";
  return (
    <>
      <div style={S.winHeader as any}>
        {meta && sourceLabel ? <span style={S.dim}>{sourceLabel}</span> : null}
        {meta ? <span style={S.dim}>{fmtBytes(meta.total || 0)}</span> : null}
        {ended
          ? <span style={{ color: "var(--text-muted)" }}>{tr("cl.full.ended")}</span>
          : paused
            ? <span style={{ color: "var(--text-muted)" }}>{tr("cl.full.paused")}</span>
            : meta?.source === "memory"
              ? <span style={{ color: "var(--text-muted)" }}>{tr("cl.full.noFollow", "no disk log to follow")}</span>
              : <span style={{ color: "var(--green, #46a758)" }}>{tr("cl.full.following")}</span>}
        <div style={{ flex: 1 }} />
        {st.head > 0
          ? <button className="cmdlog-btn" style={S.btn} onClick={() => {
              const s = ref.current;
              if (s.busy) return;
              s.busy = true;
              const seq = ++s.seq;
              const start = Math.max(0, s.head - FOLLOW_WINDOW_BYTES);
              const fetcher = s.mode === "archive" ? getArchive(start, s.head - start) : getLive(start, s.head - start);
              fetcher.then((d) => {
                if (seq !== s.seq) return;
                const segs = Array.isArray(d.segments) && d.segments.length
                  ? d.segments
                  : [{ path: "", bytes: 0, start: 0, content: d.content || "" }];
                const activePath = filesRef.current[activeRef.current]?.path;
                let activeAdded = "";
                const missing: LogFile[] = [];
                for (const seg of segs) {
                  const path = String(seg.path ?? "");
                  const content = String(seg.content ?? "");
                  const file = filesRef.current.find((f) => f.path === path);
                  if (file) { file.content = content + file.content; file.start = Number(seg.start ?? file.start); }
                  else missing.push({ path, bytes: Number(seg.bytes ?? 0), content, source: typeof seg.source === "string" ? seg.source : undefined, start: Number(seg.start ?? 0) });
                  if (path === activePath) activeAdded = content + activeAdded;
                }
                if (missing.length) {
                  filesRef.current = [...missing, ...filesRef.current];
                  activeRef.current += missing.length;
                  setActive(activeRef.current);
                }
                syncTabs();
                if (activeAdded) prependText(activeAdded);
                s.head = start;
              })
                .catch((e) => setError(String((e && e.message) || e)))
                .finally(() => { s.busy = false; });
            }}>{tr("cl.full.moreEarlier")}</button>
          : null}
        {activeTab?.path
          // Keep the log's text selection alive through the button press: the default
          // mousedown would collapse it before onClick reads the selected rows.
          ? <button className="cmdlog-btn" style={S.btn} onClick={mentionLog}
              onMouseDown={(e: any) => e.preventDefault()}
              title={tr("cl.full.atTip", "Mention the log file in the composer")}
              aria-label={tr("cl.full.at", "@ to session")}>@</button>
          : null}
        <a className="cmdlog-btn" download=""
          href={apiUrl(downloadHref(st.mode === "archive"))}
          title={tr("cl.full.download")} style={{ ...S.btn, textDecoration: "none" }}>⤓</a>
      </div>
      {error ? <div style={S.err}>{error}</div> : null}
      {tabs.length > 1
        ? <div style={S.tabs}>
            {tabs.map((t, i) => (
              <button key={`${t.path}-${i}`} className="cmdlog-btn" title={t.path}
                style={{ ...S.tab, ...(i === active ? S.tabActive : {}) }}
                onClick={() => pickTab(i)}>{`#${i} ${baseNameOf(t.path) || "output"}`}</button>
            ))}
          </div>
        : null}
      {activeTab?.path ? (
        <div style={S.segHead as any}>
          <span style={S.segPath} title={activeTab.path}>{activeTab.source || activeTab.path}</span>
          <span style={S.dim}>{fmtBytes(activeTab.bytes)}</span>
        </div>
      ) : null}
      <div style={{ position: "relative", flex: 1, minHeight: 0, display: "flex" }}>
        <pre ref={preRef} style={S.winPre} onClick={onPreClick} />
        <div style={S.jumpWrap}>
          <button className="cmdlog-btn" style={S.jumpBtn} onClick={jumpFirst}
            title={tr("cl.full.firstTip")}>{tr("cl.full.first")}</button>
          <button className="cmdlog-btn" style={S.jumpBtn} onClick={jumpLast}
            title={tr("cl.full.lastTip")}>{tr("cl.full.last")}</button>
        </div>
      </div>
    </>
  );
}

// ---------- open/toggle (shared by the toolbar button + composer entry) ----------

/** Explicit open: docks the panel expanded (clears collapse/dismissed records). */
export function openDock(): void {
  try {
    writeBlockCollapsed(CL_KEY, false);
    present(CL_KEY, `dock:${CL_ZONE}`);
  } catch { /* ignore */ }
}

/** Toggle: docked/float → close; closed → open expanded. Visible feedback always. */
export function toggleDock(): void {
  try {
    const st = presentState(CL_KEY);
    if (isSidebarDockState(st) || st.startsWith("float")) present(CL_KEY, "close");
    else openDock();
  } catch { /* ignore */ }
}

/** Composer tools row entry: small icon button toggling the dock panel. */
export function ComposerEntry() {
  ensureCss();
  const st = usePresent(CL_KEY);
  const active = st !== "closed";
  return (
    <button
      type="button"
      title={tr("cl.toolbar.title", "Command log")}
      aria-label={tr("cl.toolbar.label", "Command log")}
      onClick={toggleDock}
      style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 26, height: 26, borderRadius: 6, cursor: "pointer", border: "1px solid " + (active ? "var(--accent, #4c8dd8)" : "transparent"), background: active ? "color-mix(in srgb, var(--accent, #4c8dd8) 14%, transparent)" : "transparent", color: active ? "var(--accent, #4c8dd8)" : "var(--text-muted, inherit)" }}
    >
      <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
        <rect x="3" y="4" width="18" height="16" rx="2" />
        <path d="M7 9l3 3-3 3" />
        <path d="M13 15h4" />
      </svg>
    </button>
  );
}
