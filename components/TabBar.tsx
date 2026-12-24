"use client";

import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { getFileIcon, FolderIcon } from "./FileIcons.tsx";
import { middleEllipsisName, TAIL_KEEP_INNER_STYLE, TAIL_KEEP_STYLE } from "@aiti-ai/ext-shared/file-name";
import { renderExtItemIcon } from "./ExtItemIcon.tsx";
import type { ExtUiItemIcon } from "@/lib/ext/types";
import { useI18n } from "@/hooks/useI18n";
import { useContextMenu } from "./ContextMenu.tsx";
import { CloseIcon, OpenInNewTabIcon, CheckIcon } from "./SidebarIcons.tsx";
import type { SidebarMenuItem } from "./SidebarMenu.tsx";
import type { Translate } from "@/lib/i18n/types";
import type { FileLineRange } from "@/lib/file-links";
import type { FileViewerDisplayMode, FileViewerState } from "@/lib/file-viewer-state";
import type { RevisionRef } from "@/lib/file-revision";

/** Scroll step in px when the left/right scroll buttons are clicked. */
const SCROLL_STEP = 240;

/**
 * Computes the scrollLeft needed to bring the target tab into view; returns
 * null when already fully visible (never fights the user's manual scrolling).
 * Inputs are all viewport-coordinate rects (getBoundingClientRect) — only
 * difference math, no offsetParent dependency.
 */
export function computeTabRevealScrollLeft(metrics: {
  containerLeft: number;
  containerRight: number;
  scrollLeft: number;
  itemLeft: number;
  itemRight: number;
}): number | null {
  const { containerLeft, containerRight, scrollLeft, itemLeft, itemRight } = metrics;
  if (itemLeft < containerLeft) return Math.max(0, scrollLeft - (containerLeft - itemLeft));
  if (itemRight > containerRight) return scrollLeft + (itemRight - containerRight);
  return null;
}

/* ── File tab ⇱ position menu "dock placement" icon row (host side, 2026-09-17)────────────────
 * Matches the dock position menu (the floating-dock extension's shared icon row and dock icon
 * data): same shapes / same style / same order — new window → floating window → left panel →
 * right panel (labels collapse into tooltips).
 * No cross-repo dependency: the same lucide line-art paths are inlined here (kept in sync by
 * hand — when changing an icon, change both sides together). */
export type FilePosIconName = "new-window" | "float" | "panel-left" | "panel-right";

/** Placement icon (viewBox 24 / stroke 2 / round caps; same data as the host's dock icons). */
export function DockPosIcon({ name, size = 16 }: { name: FilePosIconName; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {name === "new-window" ? (
        <>
          {/* square-arrow-out-up-right (open in new window) */}
          <path d="M21 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6" />
          <path d="m21 3-9 9" />
          <path d="M15 3h6v6" />
        </>
      ) : name === "float" ? (
        <>
          {/* app-window (floating window; finalized by the user on 2026-09-15) */}
          <rect x="2" y="4" width="20" height="16" rx="2" />
          <path d="M10 4v4" />
          <path d="M2 8h20" />
          <path d="M6 4v4" />
        </>
      ) : name === "panel-left" ? (
        <>
          {/* panel-left (left panel) */}
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <path d="M9 3v18" />
        </>
      ) : (
        <>
          {/* panel-right (right panel) */}
          <rect x="3" y="3" width="18" height="18" rx="2" />
          <path d="M15 3v18" />
        </>
      )}
    </svg>
  );
}

/** Close-family glyphs for the tab context menu: the same 24 grid and stroke as
 *  the position icons, at the menu's 14px icon slot. */
function TabCloseIcon({ kind, size = 14 }: { kind: "left" | "right" | "others" | "all"; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {kind === "left" ? (<><line x1="3" y1="4" x2="3" y2="20" /><path d="m12 7-5 5 5 5" /><path d="M17 12H7" /></>) :
        kind === "right" ? (<><line x1="21" y1="4" x2="21" y2="20" /><path d="m12 7 5 5-5 5" /><path d="M7 12h10" /></>) :
        kind === "others" ? (<><rect x="8" y="8" width="12" height="12" rx="2" /><path d="m12 12 4 4M16 12l-4 4" /><path d="M4 15V5a1 1 0 0 1 1-1h10" /></>) :
        (<><rect x="3" y="3" width="18" height="18" rx="2" /><path d="m9 9 6 6M15 9l-6 6" /></>)}
    </svg>
  );
}

/** File tab ⇱ position menu items (pure data model; shared by rendering and test assertions —
 *  the order contract is pinned here).
 *  Keys match the floating-dock extension's `data-ext-dock-icon` contract values (the sidebar
 *  family folds into sidebar-explorer). */
export interface FilePosMenuItem {
  key: "new-window" | "float" | "sidebar-explorer" | "right-panel";
  icon: FilePosIconName;
  label: string;
  run: () => void;
}

/** Builds the file tab position menu items in the same order as the dock position menu
 *  (new window → floating window → left panel → right panel); items whose capability callback
 *  is missing, and tabs without filePath, are automatically omitted (extension-absent
 *  degradation semantics unchanged). */
export function filePosMenuItems(
  tab: Tab,
  t: Translate,
  handlers: {
    onDetachTab?: (tab: Tab) => void;
    onOpenViewerWindow?: (tab: Tab) => void;
    onDockFileTab?: (tab: Tab, zone: "sidebar" | "right-panel") => void;
  },
): FilePosMenuItem[] {
  const items: FilePosMenuItem[] = [];
  // Revision views have no standalone-/viewer form: the child window exchange carries the
  // path only and would lose the ref → the window would read the (often deleted) work-tree file.
  if (handlers.onOpenViewerWindow && !tab.atRevision) {
    const fn = handlers.onOpenViewerWindow;
    items.push({ key: "new-window", icon: "new-window", label: t("files.posNewWindow"), run: () => fn(tab) });
  }
  if (handlers.onDetachTab) {
    const fn = handlers.onDetachTab;
    items.push({ key: "float", icon: "float", label: t("files.posDetach"), run: () => fn(tab) });
  }
  if (handlers.onDockFileTab && tab.filePath) {
    const fn = handlers.onDockFileTab;
    items.push({ key: "sidebar-explorer", icon: "panel-left", label: t("files.posSidebar"), run: () => fn(tab, "sidebar") });
    items.push({ key: "right-panel", icon: "panel-right", label: t("files.posPanel"), run: () => fn(tab, "right-panel") });
  }
  return items;
}

/** Icon button (same spec as the floating-dock icon row: 28×28 / 6px radius / brighten on hover / tooltip=label). */
function PosIconButton({ item, onPick }: { item: FilePosMenuItem; onPick: () => void }) {
  return (
    <button
      type="button"
      role="menuitem"
      title={item.label}
      aria-label={item.label}
      data-ext-dock-icon={item.key}
      style={{
        position: "relative", width: 28, height: 28, display: "inline-flex", alignItems: "center", justifyContent: "center",
        border: "none", borderRadius: 6, padding: 0, background: "none",
        color: "var(--text-muted)", cursor: "pointer", fontFamily: "inherit",
      }}
      onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = "none"; e.currentTarget.style.color = "var(--text-muted)"; }}
      onClick={onPick}
    >
      <DockPosIcon name={item.icon} />
    </button>
  );
}

/** Tab label display: file/folder/dock tabs (name-like labels) abbreviate with the
 *  shared head+…+tail cut that keeps the extension visible; other kinds render as-is.
 *  Full name stays in the title tooltip (tab.filePath / entry title). */
export function tabDisplayLabel(tab: Tab): string {
  const kind = tab.kind ?? "file";
  return kind === "file" || kind === "folder" || kind === "dock"
    ? middleEllipsisName(tab.label, 24)
    : tab.label;
}

/** A tab's leading icon (file type, folder, terminal, dock, agent, side, extension).
 *  Shared by the tab row and the overflow tab list so both read the same. */
function TabIcon({ tab, size = 13, active = false }: { tab: Tab; size?: number; active?: boolean }) {
  return tab.kind === "folder" ? <FolderIcon size={size} open={active} /> : tab.kind === "terminal" ? (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <polyline points="4 17 10 11 4 5" /><line x1="12" y1="19" x2="20" y2="19" />
    </svg>
  ) : tab.kind === "dock" ? (
    // Docked tab (floating-dock extension v0.5.0): the registering entry's
    // meta.icon (semantic icon: folder/clock/bot/…) when declared; the
    // four-cell grid glyph stays as the generic fallback.
    (renderExtItemIcon(tab.icon, tab.extId, size) ?? (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="3" y="3" width="8" height="8" rx="1" /><rect x="13" y="3" width="8" height="8" rx="1" />
      <rect x="3" y="13" width="8" height="8" rx="1" /><rect x="13" y="13" width="8" height="8" rx="1" />
    </svg>
    ))
  ) : tab.kind === "agent" ? (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <rect x="5" y="7" width="14" height="11" rx="2" /><path d="M9 11h.01M15 11h.01M9 15h6M12 7V4M10 4h4" />
    </svg>
  ) : tab.kind === "side" ? (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M21 12a8 8 0 0 1-8 8H5.5a2 2 0 0 1-1.4-3.4A8 8 0 1 1 21 12z" />
    </svg>
  ) : tab.kind === "extension" ? (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M10 3h4v3a2 2 0 1 0 4 0V3h3v7h-3a2 2 0 1 0 0 4h3v7h-7v-3a2 2 0 1 0-4 0v3H3v-7h3a2 2 0 1 0 0-4H3V3h7z" />
    </svg>
  ) : getFileIcon(tab.label, size);
}

export interface Tab {
  id: string;
  label: string;
  filePath: string;
  /** "file" (default) or "folder"/"terminal"/"dock"/"agent"/"side"/"extension" — folder tabs render a FolderViewer,
   *  terminal tabs render TerminalPanelBridge (T2 takeover: workspace terminals are hosted by
   *  the command extension),
   *  dock tabs render a docked extension panel (floating-dock extension v0.5.0: id "dock:<extId>:<itemId>"),
   *  agent tabs render the read-only subagent transcript viewer (right-panel tab),
   *  side tabs render the upstream side-chat panel (SessionChatPanel, #1469),
   *  extension tabs render a long-lived extension UI (LongLivedUiTab) */
  kind?: "file" | "folder" | "terminal" | "dock" | "agent" | "side" | "extension";
  /** dock tabs only: declarative icon from the registering entry's meta.icon
   *  ({svg} markup / ".svg" asset path / emoji-text; ExtUiItemIcon contract, rendered
   *  by renderExtItemIcon). Absent → the generic four-cell grid glyph. Lets a docked
   *  block show its semantic icon on the tab (folder/clock/bot/…) — the sidebar
   *  collapsed header already shows icons via its own title renderer. */
  icon?: ExtUiItemIcon;
  /** dock tabs only: registering extension id (resolves meta.icon ".svg" asset paths). */
  extId?: string;
  /** Pinned marker (maintained by the extension; core only passes it through — no eviction/close policy in core) */
  pinned?: boolean;
  /** Close/restart in progress (terminal tab: the raw "close"/"restart" value is passed through
   *  to the detached window's TerminalPanelBridge — the native fallback layer's restart semantics
   *  depend on it; rendering always normalizes to Boolean) */
  closing?: boolean | "close" | "restart";
  /** terminal tab (native fallback layer): restored-tab marker — passed through to detached
   *  windows; a restored tab must not silently start a shell */
  restored?: boolean;
  sourceSessionId?: string | null;
  /** Revision view (OpenFileOptions.atRevision): the tab shows a historical blob, not the working-tree file. */
  atRevision?: RevisionRef;
  initialDisplayMode?: FileViewerDisplayMode;
  /** PDF page requested by the link that opened this tab (`#page=N`). */
  page?: number;
  /** Lines requested by the link that opened this tab (`:42`, `:10-20`); dropped once its viewer reports. */
  lines?: FileLineRange;
  viewerState?: FileViewerState;
  viewerRevision?: number;
}

interface Props {
  tabs: Tab[];
  activeTabId: string;
  onSelectTab: (id: string) => void;
  onCloseTab: (id: string) => void;
  /** Double-click/right-click a tab to detach it into a window (floating-dialog extension
   *  tab-detach v0.6.0/0.6.2; when omitted, double-click is a no-op and there is no context
   *  menu — zero impact on other consumers. Whether mobile passes it is up to the caller). */
  onDetachTab?: (tab: Tab) => void;
  /** File tab ⇱ "New window (standalone viewer)": ticket swap + viewer-extension handshake to
   *  open /viewer.
   *  When omitted, the ⇱ menu only contains "Floating window" (and if onDetachTab is also
   *  omitted, the whole ⇱ button does not render). */
  onOpenViewerWindow?: (tab: Tab) => void;
  /** File tab ⇱ "Left panel · block / Right panel · panel" (file dock face, 2026-09-16):
   *  explicit docking — converts the host tab into a dock face (file-editor extension dockFile:
   *  close the host tab + present dock:zone).
   *  When absent (extension missing) these two items do not render and the ⇱ menu falls back
   *  to floating window / new window. */
  onDockFileTab?: (tab: Tab, zone: "sidebar" | "right-panel") => void;
  /** Auto-reveal token: the host only increments it on user-initiated open/switch paths — the
   *  active tab is scrolled into view only when the token changes. History restore (bulk
   *  select:false silent background reopening of session tombstones) and its fallback activation
   *  do not increment it → they never steal the tab bar's current scroll position. Defaults to
   *  undefined, keeping the old behavior (scroll on any activeTabId / tabsKey change, for
   *  callers that do not use the token). */
  revealToken?: number;
  /** Drag-reorder tabs (upstream #1511): source/target ids + whether the drop landed after the target. */
  onReorderTab?: (source: string, target: string, after: boolean) => void;
  /** Replaces the built-in tab context menu (right panel: the host opens the same ⋯
   *  menu there, so one menu serves both entries). Omitted → the built-in menu
   *  below (viewer page). */
  onTabContextMenu?: (tab: Tab) => void;
}

/** Context menu items (tab-detach v0.6.2): file/folder/terminal → detach into a window;
 *  dock tab → detach into a floating window (present float, plan §5.8). "Move back to the right
 *  panel" is not in this menu — after detaching, the tab is no longer in the TabBar, and moving
 *  back goes through the window title bar ⇲ (the single semantic entry point). */

export function TabBar({ tabs, activeTabId, onSelectTab, onCloseTab, onDetachTab, onOpenViewerWindow, onDockFileTab, revealToken, onReorderTab, onTabContextMenu }: Props) {
  const { t } = useI18n();
  const tabMenu = useContextMenu();
  const [hoveredClose, setHoveredClose] = useState<string | null>(null);
  const draggedId = useRef<string | null>(null);
  const [dropTarget, setDropTarget] = useState<{ id: string; after: boolean } | null>(null);
  /** File tab ⇱ position menu (2026-09-16): a dock tab's ⇱ goes through the floating-dock
   *  extension; a file tab is not a dock face and has no swappable dock position — the menu
   *  only lists actually available forms: floating window (= the existing detach path)
   *  + new window (standalone /viewer). */
  const [posMenu, setPosMenu] = useState<{ tab: Tab; x: number; y: number } | null>(null);
  /** All-open-tabs list (the strip's ⋯): a vertical switcher, right-aligned under its button. */
  const [overflowMenu, setOverflowMenu] = useState<{ top: number; right: number } | null>(null);
  const overflowRef = useRef<HTMLDivElement | null>(null);

  // File tab ⇱ position menu closing: same as the context menu (outside click / Escape / resize)
  useEffect(() => {
    if (!posMenu) return;
    const close = () => setPosMenu(null);
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPosMenu(null); };
    window.addEventListener("click", close);
    window.addEventListener("resize", close);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("click", close);
      window.removeEventListener("resize", close);
      window.removeEventListener("keydown", onKey);
    };
  }, [posMenu]);

  // All-open-tabs list: same closing rules as the position menu, plus focus (the
  // active row, so Enter immediately returns to the tab the user is on).
  useEffect(() => {
    if (!overflowMenu) return;
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Element | null;
      if (target?.closest?.("[data-tab-overflow-button]")) return;
      if (overflowRef.current?.contains(target as Node)) return;
      setOverflowMenu(null);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setOverflowMenu(null); };
    const onResize = () => setOverflowMenu(null);
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    window.addEventListener("resize", onResize);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", onResize);
    };
  }, [overflowMenu]);
  useEffect(() => {
    if (!overflowMenu) return;
    const rows = overflowRef.current?.querySelectorAll<HTMLButtonElement>("[data-tab-overflow-row]");
    const active = overflowRef.current?.querySelector<HTMLButtonElement>("[data-tab-overflow-row][data-active=\"true\"]");
    (active ?? rows?.[0])?.focus();
  }, [overflowMenu]);

  // Horizontal scrolling: when tabs overflow, show left/right scroll buttons at both ends.
  const scrollRef = useRef<HTMLDivElement | null>(null);
  // Outer tablist shell (upstream #1225 structure): carries the fixed 36px bar;
  // all scrolling logic below stays on the inner scrollRef (fork's button/reveal system).
  const listRef = useRef<HTMLDivElement>(null);
  const [canScrollLeft, setCanScrollLeft] = useState(false);
  const [canScrollRight, setCanScrollRight] = useState(false);

  const updateScrollButtons = useCallback(() => {
    const el = scrollRef.current;
    if (!el) return;
    setCanScrollLeft(el.scrollLeft > 1);
    setCanScrollRight(el.scrollLeft + el.clientWidth < el.scrollWidth - 1);
  }, []);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    updateScrollButtons();
    el.addEventListener("scroll", updateScrollButtons, { passive: true });
    const ro = new ResizeObserver(updateScrollButtons);
    ro.observe(el);
    window.addEventListener("resize", updateScrollButtons);
    return () => {
      el.removeEventListener("scroll", updateScrollButtons);
      ro.disconnect();
      window.removeEventListener("resize", updateScrollButtons);
    };
  }, [updateScrollButtons, tabs]);

  const scrollTabs = useCallback((dir: "left" | "right") => {
    scrollRef.current?.scrollBy({
      left: dir === "left" ? -SCROLL_STEP : SCROLL_STEP,
      behavior: "smooth",
    });
  }, []);

  // Scroll the active tab into view: auto-follow on new tab open (default-active) / switch /
  // restore; do nothing when already visible (never fights the user's manual scrolling). The
  // body only reads refs → stable reference, so the rAF correction can schedule itself directly.
  const activeTabIdRef = useRef(activeTabId);
  // When the container is invisible (mobile ≤640px panel display:none) it measures 0 width,
  // making measurement meaningless — skip and set a flag; the RO re-reveals once display
  // is restored.
  const needsRevealRef = useRef(false);
  const correctionFrameRef = useRef<number | null>(null);
  /** Writing scrollLeft toggles the left/right arrows' visibility, but the arrow placeholder
   *  only changes at the next React render; after a write, re-measure unconditionally for
   *  correctFrames consecutive frames — once layout settles, each frame is naturally a no-op
   *  (bounded frames, no infinite loop). User manual scrolling never enters this loop, so a
   *  scrolled-away position is never pulled back. */
  const revealActiveTab = useCallback((correctFrames = 0) => {
    const container = scrollRef.current;
    const targetId = activeTabIdRef.current;
    if (!container || !targetId) return;
    if (container.clientWidth <= 0) {
      needsRevealRef.current = true;
      return;
    }
    needsRevealRef.current = false;
    for (const child of Array.from(container.children)) {
      const el = child as HTMLElement;
      if (el.dataset.tabId !== targetId) continue;
      const containerRect = container.getBoundingClientRect();
      const itemRect = el.getBoundingClientRect();
      const next = computeTabRevealScrollLeft({
        containerLeft: containerRect.left,
        containerRight: containerRect.right,
        scrollLeft: container.scrollLeft,
        itemLeft: itemRect.left,
        itemRight: itemRect.right,
      });
      if (next !== null) container.scrollLeft = next;
      break;
    }
    // Scheduling is decoupled from whether a write happened: on frame 1 the arrows may not
    // have rendered yet (they look visible under the old layout); continuing frames only on
    // writes would terminate early — unconditional continuation lets the frame after the
    // layout update correct once more.
    if (correctFrames > 0 && correctionFrameRef.current == null) {
      correctionFrameRef.current = requestAnimationFrame(() => {
        correctionFrameRef.current = null;
        revealActiveTab(correctFrames - 1);
      });
    }
  }, []);
  useEffect(() => () => {
    if (correctionFrameRef.current != null) {
      cancelAnimationFrame(correctionFrameRef.current);
      correctionFrameRef.current = null;
    }
  }, []);

  // Use a stable signature instead of the tabs array reference: AppShell's panelTabs is built
  // inline and gets a new reference on every render, so depending on it directly would fire on
  // every parent render and yank the manually scrolled-away active tab back.
  const tabsKey = tabs.map((tab) => `${tab.id}\u0000${tab.label}`).join("\n");

  // Scroll trigger gating (revealToken): the host incrementing the token = user-initiated
  // open/switch → scroll; while the token is unchanged, activeTabId / tabsKey changes never
  // scroll — tabs appended by history restore (select:false silent background reopening) and
  // their fallback activation only update the active position, never stealing the user's
  // current scroll position (nor focus).
  // Defaults to undefined, keeping the old behavior (scroll on any activeTabId / tabsKey change).
  const prevRevealTokenRef = useRef(revealToken);
  useEffect(() => {
    activeTabIdRef.current = activeTabId;
    if (revealToken !== undefined) {
      if (revealToken === prevRevealTokenRef.current) return;
      prevRevealTokenRef.current = revealToken;
    }
    revealActiveTab(4);
  }, [activeTabId, revealActiveTab, tabsKey, revealToken]);

  // The RO only covers one self-caused case: reveal skipped due to 0 width (mobile panel
  // display:none) → re-reveal once display is restored.
  // User manual scrolling / arrow visibility never set the flag, so scrolled-away positions
  // are never pulled back.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => {
      if (needsRevealRef.current) revealActiveTab(2);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [revealActiveTab]);

  // Mouse wheel: convert vertical scrolling to horizontal (take over only when tabs overflow;
  // let the page scroll otherwise).
  // React onWheel cannot be used — it registers as passive on the root, so preventDefault has no effect.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (el.scrollWidth <= el.clientWidth) return;
      let delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (delta === 0) return;
      if (e.deltaMode === 1) delta *= 16; // lines → px (Firefox default)
      else if (e.deltaMode === 2) delta *= el.clientWidth; // pages → px
      e.preventDefault();
      el.scrollLeft += delta;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, []);

  const arrowButtonStyle: React.CSSProperties = {
    display: "flex", alignItems: "center", justifyContent: "center",
    alignSelf: "center",
    flexShrink: 0,
    width: 20, height: 24,
    padding: 0,
    border: "none",
    borderRadius: 4,
    background: "transparent",
    color: "var(--text-muted)",
    cursor: "pointer",
  };
  /** One size for a tab's action icons (⇱ position menu and ✕ close): 20×20, 4px
   *  radius, hover surface. Keeping them identical makes the cluster read as one
   *  control group instead of two differently sized glyphs. */
  const tabActionButtonStyle = (isActive: boolean): React.CSSProperties => ({
    display: "flex", alignItems: "center", justifyContent: "center",
    width: 20, height: 20,
    padding: 0,
    border: "none",
    borderRadius: 4,
    background: "transparent",
    color: isActive ? "var(--text-muted)" : "var(--text-dim)",
    cursor: "pointer",
    flexShrink: 0,
  });
  const tabActionHover = (on: boolean, isActive: boolean) => (e: React.MouseEvent<HTMLButtonElement>) => {
    e.currentTarget.style.background = on ? "var(--bg-hover)" : "transparent";
    e.currentTarget.style.color = on ? "var(--text)" : isActive ? "var(--text-muted)" : "var(--text-dim)";
  };
  // The all-tabs switcher only earns its slot when the strip actually overflows.
  const showTabList = tabs.length > 1 && (canScrollLeft || canScrollRight);

  // Close family at the top of the all-tabs menu (close left / current / right / all), anchored
  // to the active tab — same relative math as the tab context menu. Buttons whose target set is
  // empty render disabled so the row stays stable instead of appearing/disappearing.
  const closableTabs = tabs.filter((item) => !item.closing);
  const overflowActiveIdx = closableTabs.findIndex((item) => item.id === activeTabId);
  const overflowLeftIds = overflowActiveIdx > 0 ? closableTabs.slice(0, overflowActiveIdx) : [];
  const overflowRightIds = overflowActiveIdx >= 0 ? closableTabs.slice(overflowActiveIdx + 1) : [];
  const overflowCloseBtn = (label: string, icon: ReactNode, disabled: boolean, run: () => void) => (
    <button
      type="button"
      role="menuitem"
      title={label}
      aria-label={label}
      aria-disabled={disabled || undefined}
      data-tab-overflow-close="1"
      onClick={() => { if (disabled) return; setOverflowMenu(null); run(); }}
      onMouseEnter={(e) => { if (disabled) return; e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.background = "none"; e.currentTarget.style.color = "var(--text-muted)"; }}
      style={{
        width: 28, height: 28, display: "inline-flex", alignItems: "center", justifyContent: "center",
        border: "none", borderRadius: 6, padding: 0, background: "none", flexShrink: 0,
        color: "var(--text-muted)", cursor: disabled ? "default" : "pointer",
        fontFamily: "inherit", opacity: disabled ? 0.4 : 1,
      }}
    >
      {icon}
    </button>
  );

  return (
    <div
      ref={listRef}
      role="tablist"
      className="tabbar-scroll"
      style={{
        // The scrollbar is hidden (globals.css): it would take its height out
        // of the bar (--top-bar-height), squeezing the tabs or clipping their tops (#1225).
        display: "flex",
        alignItems: "stretch",
        background: "var(--bg-panel)",
        overflowX: "auto",
        overflowY: "hidden",
        flexShrink: 0,
        height: "var(--top-bar-height)",
      }}
    >
      {canScrollLeft && (
        <button
          type="button"
          onClick={() => scrollTabs("left")}
          title={t("files.scrollLeft")}
          aria-label={t("files.scrollLeft")}
          style={arrowButtonStyle}
          onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted)"; }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="15 18 9 12 15 6" />
          </svg>
        </button>
      )}
      <div
        ref={scrollRef}
        className="tabbar-scroll"
        style={{
          display: "flex",
          alignItems: "stretch",
          overflowX: "auto",
          overflowY: "hidden",
          flex: 1,
          /* Scrollbar styling lives in globals.css .tabbar-scroll (ultra-thin, light); do not
             set scrollbarWidth here — on Chrome 121+ setting scrollbar-width disables the
             ::-webkit-scrollbar customization and reverts to the native thick scrollbar */
        }}
      >
      {tabs.map((tab) => {
        const isActive = tab.id === activeTabId;
        return (
          <div
            key={tab.id}
            data-tab-id={tab.id}
            role="tab"
            aria-label={tab.kind === "terminal" ? t("terminal.tabLabel", { name: tab.label }) : tab.kind === "agent" ? t("subagent.tabLabel", { name: tab.label }) : tab.kind === "side" ? t("sideChat.tabLabel") : tab.label}
            aria-selected={isActive}
            draggable={Boolean(onReorderTab)}
            onDragStart={(event) => {
              if (!onReorderTab) return;
              draggedId.current = tab.id;
              event.dataTransfer.effectAllowed = "move";
              event.dataTransfer.setData("text/plain", tab.id);
            }}
            onDragOver={(event) => {
              if (!draggedId.current || draggedId.current === tab.id) return;
              event.preventDefault();
              event.dataTransfer.dropEffect = "move";
              const rect = event.currentTarget.getBoundingClientRect();
              const after = event.clientX >= rect.left + rect.width / 2;
              setDropTarget((prev) => prev?.id === tab.id && prev.after === after ? prev : { id: tab.id, after });
            }}
            onDrop={(event) => {
              if (!draggedId.current || draggedId.current === tab.id) return;
              event.preventDefault();
              event.stopPropagation();
              const rect = event.currentTarget.getBoundingClientRect();
              onReorderTab?.(draggedId.current, tab.id, event.clientX >= rect.left + rect.width / 2);
              draggedId.current = null;
              setDropTarget(null);
            }}
            onDragLeave={(event) => {
              if (event.currentTarget.contains(event.relatedTarget as Node | null)) return;
              setDropTarget((prev) => prev?.id === tab.id ? null : prev);
            }}
            onDragEnd={() => { draggedId.current = null; setDropTarget(null); }}
            tabIndex={isActive || (!activeTabId && tabs[0].id === tab.id) ? 0 : -1}
            onKeyDown={(event) => {
              if (event.target !== event.currentTarget) return;
              if (event.key === "Enter" || event.key === " ") {
                event.preventDefault();
                onSelectTab(tab.id);
              } else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
                event.preventDefault();
                const index = tabs.findIndex((item) => item.id === tab.id);
                const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
                  : (index + (event.key === "ArrowRight" ? 1 : -1) + tabs.length) % tabs.length;
                onSelectTab(tabs[next].id);
                (event.currentTarget.parentElement?.children[next] as HTMLElement)?.focus();
              }
            }}
            onClick={() => onSelectTab(tab.id)}
            onDoubleClick={onDetachTab ? () => onDetachTab(tab) : undefined}
            onContextMenu={onTabContextMenu || onDetachTab || onCloseTab ? (e) => {
              e.preventDefault();
              e.stopPropagation();
              if (onTabContextMenu) { onTabContextMenu(tab); return; }
              // Complete tab menu (fusion contract, same as the dock header): placement
              // first, the close family second, detach last. Dock tabs re-position through
              // the floating-dock extension's own position menu (dispatched at the
              // pointer); file tabs reuse the host ⇱ model as plain items.
              const items: SidebarMenuItem[] = [];
              let placed = 0;
              if (tab.kind === "dock") {
                items.push({
                  type: "item",
                  id: "reposition",
                  label: t("tabbar.reposition"),
                  icon: <DockPosIcon name="panel-right" size={14} />,
                  onSelect: () => {
                    try {
                      window.dispatchEvent(new CustomEvent("piwe-float-dock-menu", {
                        detail: { key: tab.id.slice(5), rect: { left: e.clientX, bottom: e.clientY } },
                      }));
                    } catch { /* ignore */ }
                  },
                });
                placed += 1;
              } else if ((tab.kind ?? "file") === "file" && (onDetachTab || onOpenViewerWindow || onDockFileTab)) {
                for (const pos of filePosMenuItems(tab, t, { onDetachTab, onOpenViewerWindow, onDockFileTab })) {
                  items.push({ type: "item", id: `pos-${pos.key}`, label: pos.label, icon: <DockPosIcon name={pos.icon} size={14} />, onSelect: pos.run });
                  placed += 1;
                }
              }
              if (placed) items.push({ type: "separator", id: "sep-pos" });
              // Close family: the tabs array order is the visual order; skip closing tabs.
              const closable = tabs.filter((item) => !item.closing);
              const idx = closable.findIndex((item) => item.id === tab.id);
              const leftIds = idx > 0 ? closable.slice(0, idx) : [];
              const rightIds = idx >= 0 ? closable.slice(idx + 1) : [];
              const others = closable.filter((item) => item.id !== tab.id);
              items.push({ type: "item", id: "close", label: t("tabbar.close"), icon: <CloseIcon size={14} />, onSelect: () => onCloseTab(tab.id) });
              if (leftIds.length) items.push({ type: "item", id: "close-left", label: t("tabbar.closeLeft"), icon: <TabCloseIcon kind="left" />, onSelect: () => leftIds.forEach((item) => onCloseTab(item.id)) });
              if (rightIds.length) items.push({ type: "item", id: "close-right", label: t("tabbar.closeRight"), icon: <TabCloseIcon kind="right" />, onSelect: () => rightIds.forEach((item) => onCloseTab(item.id)) });
              if (others.length) items.push({ type: "item", id: "close-others", label: t("tabbar.closeOthers"), icon: <TabCloseIcon kind="others" />, onSelect: () => others.forEach((item) => onCloseTab(item.id)) });
              if (closable.length > 1) items.push({ type: "item", id: "close-all", label: t("tabbar.closeAll"), icon: <TabCloseIcon kind="all" />, onSelect: () => closable.forEach((item) => onCloseTab(item.id)) });
              if (onDetachTab) {
                items.push({ type: "separator", id: "sep-detach" });
                items.push({ type: "item", id: "detach", label: tab.kind === "dock" ? t("files.ctxFloat") : t("files.ctxDetach"), icon: <OpenInNewTabIcon size={14} />, onSelect: () => onDetachTab(tab) });
              }
              tabMenu.open({ clientX: e.clientX, clientY: e.clientY }, items, { ariaLabel: t("ctx.aria.tab"), surface: "tab", element: e.currentTarget });
            } : undefined}
            title={onDetachTab ? t("files.detachHint") : undefined}
            onMouseDown={(e) => {
              if (e.button === 1) e.preventDefault();
            }}
            onAuxClick={(e) => {
              if (e.button !== 1) return;
              e.preventDefault();
              e.stopPropagation();
              if (!tab.closing) onCloseTab(tab.id);
            }}
            style={{
              display: "flex",
              alignItems: "center",
              gap: 6,
              paddingLeft: 12,
              paddingRight: 4,
              borderRight: "1px solid var(--border)",
              background: isActive ? "var(--bg)" : "var(--bg-panel)",
              cursor: "pointer",
              fontSize: 12,
              color: isActive ? "var(--text)" : "var(--text-muted)",
              whiteSpace: "nowrap",
              maxWidth: 180,
              minWidth: 80,
              flexShrink: 0,
              userSelect: "none",
              boxShadow: dropTarget?.id === tab.id ? `inset ${dropTarget.after ? "-2px" : "2px"} 0 var(--accent)` : undefined,
            }}
          >
            <span style={{ flexShrink: 0, opacity: isActive ? 1 : 0.7, display: "flex", alignItems: "center" }}>
              <TabIcon tab={tab} active={isActive} />
            </span>
            <span
              dir="auto"
              style={{
                overflow: "hidden",
                textOverflow: "ellipsis",
                flex: 1,
                fontWeight: isActive ? 500 : 400,
                // Narrow tabs (mobile): clip the LEFT side so tail+extension survive.
                ...TAIL_KEEP_STYLE,
              }}
              title={tab.filePath}
            >
              <span style={TAIL_KEEP_INNER_STYLE}>{tabDisplayLabel(tab)}</span>
            </span>
            <span style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
            {tab.kind === "dock" && (
              /* v3.1 position picker: dock tab ⇱ → piwe-float-dock-menu event (menu rendered by
                 the floating-dock extension / fallback layer: floating window / left panel /
                 right panel + current-position checkmark + default marker). The unified
                 reposition entry point for the docked state — the content area no longer
                 renders the DockBody header row (eliminating three stacked toolbars). */
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  try {
                    const r = e.currentTarget.getBoundingClientRect();
                    window.dispatchEvent(new CustomEvent("piwe-float-dock-menu", {
                      detail: { key: tab.id.slice(5), rect: { left: r.left, bottom: r.bottom } },
                    }));
                  } catch { /* ignore */ }
                }}
                onMouseEnter={tabActionHover(true, isActive)}
                onMouseLeave={tabActionHover(false, isActive)}
                style={tabActionButtonStyle(isActive)}
                title={t("tabbar.posDock")}
                aria-label={`${t("files.posTitle")} ${tab.label}`}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6" />
                  <path d="m21 3-9 9" />
                  <path d="M15 3h6v6" />
                </svg>
              </button>
            )}
            {(tab.kind ?? "file") === "file" && (onDetachTab || onOpenViewerWindow || onDockFileTab) && (
              /* File tab ⇱ (2026-09-16): not a dock face; the menu is rendered by the host
                 itself — floating window (detach) / new window (/viewer) / left-panel block,
                 right-panel panel (dock-face conversion); same anchor and appearance as the
                 dock tab's ⇱ for consistent interaction expectations. ⚠ A missing kind means
                 file (openFileTab doesn't set kind), so the comparison must be normalized —
                 a strict === "file" would keep the plain file tab's ⇱ from ever rendering
                 (pitfall confirmed in §7 testing). */
              <button
                onClick={(e) => {
                  e.stopPropagation();
                  const r = e.currentTarget.getBoundingClientRect();
                  setPosMenu({ tab, x: Math.min(r.left, window.innerWidth - 180), y: r.bottom + 4 });
                }}
                onMouseEnter={tabActionHover(true, isActive)}
                onMouseLeave={tabActionHover(false, isActive)}
                style={tabActionButtonStyle(isActive)}
                title={t("files.posTitle")}
                aria-label={`${t("files.posTitle")} ${tab.label}`}
              >
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M21 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h6" />
                  <path d="m21 3-9 9" />
                  <path d="M15 3h6v6" />
                </svg>
              </button>
            )}
            <button
              draggable={false}
              onDragStart={(event) => event.stopPropagation()}
              disabled={Boolean(tab.closing)}
              onClick={(e) => { e.stopPropagation(); onCloseTab(tab.id); }}
              onMouseEnter={() => setHoveredClose(tab.id)}
              onMouseLeave={() => setHoveredClose(null)}
              style={{
                ...tabActionButtonStyle(isActive),
                background: hoveredClose === tab.id ? "var(--bg-hover)" : "transparent",
                color: hoveredClose === tab.id ? "var(--text)" : isActive ? "var(--text-muted)" : "var(--text-dim)",
                cursor: tab.closing ? "default" : "pointer",
              }}
               title={t(tab.kind === "terminal" ? "terminal.close" : "i18n.close")}
               aria-label={`${t(tab.kind === "terminal" ? "terminal.close" : "i18n.close")} ${tab.label}`}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" aria-hidden="true">
                <line x1="2" y1="2" x2="8" y2="8" />
                <line x1="8" y1="2" x2="2" y2="8" />
              </svg>
            </button>
            </span>
          </div>
        );
      })}
      </div>
      {canScrollRight && (
        <button
          type="button"
          onClick={() => scrollTabs("right")}
          title={t("files.scrollRight")}
          aria-label={t("files.scrollRight")}
          style={arrowButtonStyle}
          onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted)"; }}
        >
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <polyline points="9 18 15 12 9 6" />
          </svg>
        </button>
      )}
      {showTabList && (
        <button
          type="button"
          data-tab-overflow-button="1"
          aria-haspopup="menu"
          aria-expanded={overflowMenu !== null}
          onClick={(e) => {
            if (overflowMenu) { setOverflowMenu(null); return; }
            const r = e.currentTarget.getBoundingClientRect();
            setOverflowMenu({ top: r.bottom + 4, right: Math.max(8, window.innerWidth - r.right) });
          }}
          title={t("files.openTabs")}
          aria-label={t("files.openTabs")}
          style={{ ...arrowButtonStyle, background: overflowMenu ? "var(--bg-hover)" : "transparent" }}
          onMouseEnter={(e) => { e.currentTarget.style.color = "var(--accent)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted)"; }}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
            <circle cx="5" cy="12" r="1.6" /><circle cx="12" cy="12" r="1.6" /><circle cx="19" cy="12" r="1.6" />
          </svg>
        </button>
      )}
      {/* File tab ⇱ position menu (rendered by the host; a dock tab's ⇱ goes through the
          floating-dock extension and never reaches here).
          Same style and order as the dock position menu (the floating-dock "placement" icon
          row): new window → floating window → left panel → right panel; labels collapse into
          tooltips (cross-repo icon data synced by hand, see filePosMenuItems above).
          Portal mounts on body: in right-panel overlay mode the container has a transform,
          so an in-place fixed element would be offset by its containing block. */}
      {posMenu && createPortal(
        <div
          role="menu"
          style={{
            position: "fixed",
            left: posMenu.x,
            top: posMenu.y,
            zIndex: 3200,
            minWidth: 190,
            background: "var(--bg-panel)",
            border: "1px solid var(--border)",
            borderRadius: 8,
            boxShadow: "0 8px 24px rgba(0,0,0,.28)",
            padding: 4,
            fontSize: 12,
          }}
          onClick={(e) => e.stopPropagation()}
        >
          <div
            data-ext-dock-icon-row="1"
            role="group"
            style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, padding: "5px 10px" }}
          >
            <span
              data-ext-dock-icon-row-label="1"
              style={{ fontSize: 12, color: "var(--text-dim)", flexShrink: 0, userSelect: "none", whiteSpace: "nowrap" }}
            >
              {t("files.posDockRow")}
            </span>
            <div data-ext-dock-icon-group="1" style={{ display: "flex", gap: 6, marginLeft: "auto", flexShrink: 0 }}>
              {filePosMenuItems(posMenu.tab, t, { onDetachTab, onOpenViewerWindow, onDockFileTab }).map((item) => (
                <PosIconButton
                  key={item.key}
                  item={item}
                  onPick={() => { setPosMenu(null); item.run(); }}
                />
              ))}
            </div>
          </div>
        </div>,
        document.body,
      )}
      {/* All-open-tabs switcher: the strip's ⋯ as a vertical list (portal so the tab
          strip's overflow never clips it). */}
      {overflowMenu && createPortal(
        <div
          ref={overflowRef}
          role="menu"
          aria-label={t("files.openTabs")}
          onKeyDown={(e) => {
            if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
            e.preventDefault();
            const rows = Array.from(overflowRef.current?.querySelectorAll<HTMLButtonElement>("[data-tab-overflow-row]:not(:disabled)") ?? []);
            if (!rows.length) return;
            const idx = rows.indexOf(document.activeElement as HTMLButtonElement);
            const next = e.key === "Home" ? 0 : e.key === "End" ? rows.length - 1
              : (idx + (e.key === "ArrowDown" ? 1 : -1) + rows.length) % rows.length;
            rows[next]?.focus();
          }}
          style={{
            position: "fixed", top: overflowMenu.top, right: overflowMenu.right, zIndex: 3200,
            minWidth: 220, maxWidth: "min(320px, 92vw)", maxHeight: "min(60vh, 420px)", overflowY: "auto",
            background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 8,
            boxShadow: "0 8px 24px rgba(0,0,0,.28)", padding: 4, fontSize: 12,
          }}
        >
          {/* Close family first (the same group as the tab context menu): left / current /
              right / all relative to the active tab; disabled when there is nothing to close. */}
          <div
            role="group"
            aria-label={t("files.closeGroup")}
            style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, padding: "5px 8px" }}
          >
            <span style={{ fontSize: 12, color: "var(--text-dim)", flexShrink: 0, userSelect: "none", whiteSpace: "nowrap" }}>
              {t("files.closeGroup")}
            </span>
            <div style={{ display: "flex", gap: 6, marginLeft: "auto", flexShrink: 0 }}>
              {overflowCloseBtn(t("tabbar.closeLeft"), <TabCloseIcon kind="left" size={16} />, overflowLeftIds.length === 0, () => overflowLeftIds.forEach((item) => onCloseTab(item.id)))}
              {overflowCloseBtn(t("tabbar.close"), <CloseIcon size={16} />, !closableTabs.some((item) => item.id === activeTabId), () => onCloseTab(activeTabId))}
              {overflowCloseBtn(t("tabbar.closeRight"), <TabCloseIcon kind="right" size={16} />, overflowRightIds.length === 0, () => overflowRightIds.forEach((item) => onCloseTab(item.id)))}
              {overflowCloseBtn(t("tabbar.closeAll"), <TabCloseIcon kind="all" size={16} />, closableTabs.length === 0, () => closableTabs.forEach((item) => onCloseTab(item.id)))}
            </div>
          </div>
          <div role="separator" style={{ height: 1, background: "var(--border)", margin: "2px 4px" }} />
          <div role="presentation" style={{ padding: "4px 8px 6px", color: "var(--text-dim)", fontSize: 11 }}>
            {t("files.openTabs")} · {tabs.length}
          </div>
          {tabs.map((tab) => {
            const isActive = tab.id === activeTabId;
            return (
              <button
                key={tab.id}
                type="button"
                role="menuitem"
                data-tab-overflow-row="1"
                data-active={isActive ? "true" : undefined}
                disabled={Boolean(tab.closing)}
                title={tab.filePath}
                onClick={() => { onSelectTab(tab.id); setOverflowMenu(null); }}
                style={{
                  display: "flex", alignItems: "center", gap: 8, width: "100%", minHeight: 28,
                  padding: "4px 8px", border: "none", borderRadius: 6, textAlign: "left",
                  background: isActive ? "var(--bg-selected)" : "transparent",
                  color: isActive ? "var(--text)" : "var(--text-muted)",
                  cursor: tab.closing ? "default" : "pointer", fontSize: 12,
                  outlineColor: "var(--accent)", outlineOffset: -2,
                }}
                onMouseEnter={(e) => { if (!isActive) e.currentTarget.style.background = "var(--bg-hover)"; }}
                onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.background = "transparent"; }}
              >
                <span style={{ display: "flex", flexShrink: 0, opacity: isActive ? 1 : 0.75 }}>
                  <TabIcon tab={tab} size={14} active={isActive} />
                </span>
                <span dir="auto" style={{ flex: 1, minWidth: 0, overflow: "hidden", whiteSpace: "nowrap", ...TAIL_KEEP_STYLE }}>
                  <span style={TAIL_KEEP_INNER_STYLE}>{tabDisplayLabel(tab)}</span>
                </span>
                {isActive ? <span style={{ display: "flex", color: "var(--accent)" }}><CheckIcon size={12} /></span> : null}
              </button>
            );
          })}
        </div>,
        document.body,
      )}
      {/* Right-click menu for tabs: the same sidebar menu at a point anchor (keyboard,
          focus return and outside-close come from it). */}
      {tabMenu.element}
    </div>
  );
}
