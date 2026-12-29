"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { FileTypeIcon } from "@aiti-ai/ext-shared/file-type-icons";
// The shared module is JSX-free (createElement-based, returns unknown for host
// framework neutrality); adapt it once for host JSX typing.
const FileTypeIconEl = FileTypeIcon as unknown as React.FC<{ name: string; size?: number; dir?: boolean; tint?: boolean }>;
import type { RecentEntry, RecentKind } from "@/lib/file-recents-shared";

/**
 * Shared UI for the right dock's recent documents:
 *  - FilePanelMoreMenu: the panel header's vertical "..." dropdown;
 *  - RecentList: the same list reused by the blank-screen popovers.
 * The host owns the entries and all open/delete handlers; this module only
 * renders and dispatches.
 */

import { useI18n } from "@/hooks/useI18n";
import type { MessageKey } from "@/lib/i18n/types";

export type Translate = ReturnType<typeof useI18n>["t"];
export type CloseAction = "left" | "self" | "right" | "all";

/** Dock-position entry for the menu's first row (label + icon + run, optional active mark). */
export interface PanelDockPosition {
  key: string;
  label: string;
  icon: ReactNode;
  active?: boolean;
  run: () => void;
}

const MENU_SECTION_LIMIT = 5;
const FULL_LIMIT = 30;

const muted: React.CSSProperties = { color: "var(--text-dim, #888)", fontSize: 11 };

function Icon({ name, size = 14 }: { name: "file" | "folder" | "home" | "plus" | "trash" | "left" | "self" | "right" | "all"; size?: number }) {
  const paths: Record<typeof name, ReactNode> = {
    file: <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" /><path d="M14 3v5h5" /></>,
    folder: <><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" /></>,
    home: <><path d="m3 11 9-8 9 8" /><path d="M5 10v10h14V10" /></>,
    plus: <><path d="M12 5v14M5 12h14" /></>,
    trash: <><path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13" /></>,
    left: <><line x1="3" y1="4" x2="3" y2="20" /><path d="m12 7-5 5 5 5M17 12H7" /></>,
    self: <><path d="M6 6l12 12M18 6 6 18" /></>,
    right: <><line x1="21" y1="4" x2="21" y2="20" /><path d="m12 7 5 5-5 5M7 12h10" /></>,
    all: <><circle cx="12" cy="12" r="9" /><path d="m9 9 6 6M15 9l-6 6" /></>,
  };
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
      strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      {paths[name]}
    </svg>
  );
}

/** One menu row: flat hover feedback, no layout shift, menuitem semantics. */
function MenuButton({ children, style, compact, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { compact?: boolean }) {
  const [hover, setHover] = useState(false);
  return (
    <button
      type="button"
      role="menuitem"
      onMouseEnter={() => setHover(true)}
      onMouseLeave={() => setHover(false)}
      {...rest}
      style={{
        display: "flex", alignItems: "center", gap: compact ? 4 : 8, width: compact ? "auto" : "100%",
        minHeight: compact ? 24 : 28, padding: compact ? "3px 6px" : "6px 10px",
        background: hover ? "var(--bg-hover, #f3f4f6)" : "transparent",
        border: "none", borderRadius: 6, color: "var(--text)", cursor: "pointer",
        fontSize: 12, textAlign: "left", transition: "background 0.12s",
        ...style,
      }}
    >{children}</button>
  );
}

export interface RecentListProps {
  entries: readonly RecentEntry[];
  kind: RecentKind;
  t: Translate;
  onOpen: (path: string) => void;
  onForget?: (path: string, kind: RecentKind) => void;
  limit?: number;
  emptyText?: string;
}

/**
 * Anchored dropdown for the blank-screen "Recent files/folders" popovers.
 * Renders below its trigger wrapper (the positioned parent) and, once mounted,
 * re-clamps into the viewport: plain `right: 0` anchoring pushed the panel past
 * the left edge on narrow (mobile) screens, clipping the rows. Position switches
 * to fixed inside a layout effect, so the re-clamp lands before first paint.
 */
export function RecentDropdown({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [clamped, setClamped] = useState<React.CSSProperties | null>(null);
  useLayoutEffect(() => {
    const el = ref.current;
    const trigger = el?.parentElement;
    if (!el || !trigger) return;
    const apply = () => {
      const rect = trigger.getBoundingClientRect();
      // Trigger not laid out yet (panel mid-open / keep-alive restore reports a
      // zero rect): bail and let the caller retry on a later frame; until then
      // the legacy anchored placement stays.
      if (!rect.width && !rect.height) return false;
      const vw = window.innerWidth;
      const vh = window.innerHeight;
      const width = el.offsetWidth;
      const left = Math.max(8, Math.min(rect.right - width, vw - width - 8));
      const maxHeight = Math.max(160, Math.min(vh * 0.5, vh - rect.bottom - 12));
      setClamped({ position: "fixed", top: rect.bottom + 6, left, right: "auto", maxHeight });
      return true;
    };
    if (apply()) return;
    let raf = 0;
    let tries = 0;
    const tick = () => { if (apply() || ++tries > 20) return; raf = requestAnimationFrame(tick); };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, []);
  return (
    <div
      ref={ref}
      style={{
        position: "absolute", top: "100%", right: 0, zIndex: 300,
        minWidth: 280, maxWidth: "min(340px, 90vw)", maxHeight: "50vh", overflowY: "auto",
        padding: 6, background: "var(--bg, #fff)", border: "1px solid var(--border, #ddd)",
        borderRadius: 10, boxShadow: "0 8px 24px rgba(0,0,0,0.18)",
        ...(clamped ?? {}),
      }}
    >{children}</div>
  );
}

/** One kind's MRU rows, shared by the header menu and the empty-state popovers. */
export function RecentList({ entries, kind, t, onOpen, onForget, limit, emptyText }: RecentListProps) {
  const rows = entries.filter((entry) => entry.kind === kind).slice(0, limit ?? FULL_LIMIT);
  if (rows.length === 0) {
    return <div style={{ ...muted, padding: "6px 10px" }}>{emptyText ?? t("files.noRecentEntries")}</div>;
  }
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      {rows.map((entry) => {
        const name = entry.path.split(/[\\/]/).filter(Boolean).at(-1) || entry.path;
        return (
          <div key={`${entry.kind}:${entry.path}`} style={{ display: "flex", alignItems: "center", gap: 2, minWidth: 0 }}>
            {/* minWidth: 0 — without it the button's automatic minimum (min-width: auto)
                grows with the nowrap text and pushes the ✕ out of the row on long names. */}
            <MenuButton title={entry.path} onClick={() => onOpen(entry.path)} style={{ minWidth: 0 }}>
              {entry.kind === "file"
                ? <FileTypeIconEl name={name} size={15} />
                : <Icon name={entry.kind} size={15} />}
              <span style={{ display: "flex", flexDirection: "column", minWidth: 0, flex: 1, overflow: "hidden" }}>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", lineHeight: "16px" }}>{name}</span>
                <span style={{ ...muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", lineHeight: "14px" }}>{entry.path}</span>
              </span>
            </MenuButton>
            {onForget ? (
              <MenuButton compact title={t("files.removeRecent")} aria-label={t("files.removeRecent")}
                onClick={() => onForget(entry.path, entry.kind)}
                style={{ width: 24, flexShrink: 0, justifyContent: "center", color: "var(--text-muted, #888)" }}>
                <Icon name="self" size={12} />
              </MenuButton>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export interface FilePanelMoreMenuProps {
  entries: readonly RecentEntry[];
  t: Translate;
  onClose: () => void;
  onOpenFile: (path: string) => void;
  onOpenFolder: (path: string) => void;
  onOpenCwd: () => void;
  onPickFolder?: () => void;
  onForget: (path: string, kind: RecentKind) => void;
  onClear: () => void;
  close?: { onAction: (action: CloseAction) => void };
  /** Menu row 1 (fusion contract): dock-position icon buttons for the active panel tab. */
  dockPositions?: PanelDockPosition[];
}

const closeIconRow = (t: Translate, close: FilePanelMoreMenuProps["close"], onClose: () => void) => {
  if (!close) return null;
  // The row addresses right-dock tabs, not only files (the dock also holds folders,
  // terminals, extension panels and agent tabs), so the wording comes from the
  // tab-family keys.
  const items: Array<[CloseAction, MessageKey, "left" | "self" | "right" | "all"]> = [
    ["left", "tabbar.closeLeft", "left"],
    ["self", "tabbar.close", "self"],
    ["right", "tabbar.closeRight", "right"],
    ["all", "tabbar.closeAll", "all"],
  ];
  return (
    <div data-ext-panel-close-row="1" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "5px 10px" }}>
      <span style={{ fontSize: 12, color: "var(--text-dim, #888)", userSelect: "none" }}>{t("files.closeGroup")}</span>
      <div style={{ display: "flex", gap: 6, marginLeft: "auto" }}>
        {items.map(([action, key, icon]) => (
          <MenuButton key={action} compact title={t(key)} aria-label={t(key)}
            onClick={() => { close.onAction(action); onClose(); }}
            style={{ width: 26, height: 26, justifyContent: "center", color: "var(--text-muted, #888)" }}>
            <Icon name={icon} size={14} />
          </MenuButton>
        ))}
      </div>
    </div>
  );
};

function handlePanelMenuKey(event: React.KeyboardEvent<HTMLDivElement>): void {
  if (event.ctrlKey || event.metaKey || event.altKey) return;
  const key = event.key;
  if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(key)) return;
  const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not([disabled]), button:not([disabled])'))
    .filter((el) => !el.hidden && !el.closest('[hidden], [aria-hidden="true"]'));
  if (items.length === 0) return;
  const target = event.target as Element | null;
  const activeEl = target?.closest?.('[role="menuitem"], button') as HTMLElement | null;
  const current = activeEl ? items.indexOf(activeEl as HTMLButtonElement) : -1;
  let next = 0;
  if (key === "Home") next = 0;
  else if (key === "End") next = items.length - 1;
  else if (key === "ArrowDown") next = current >= 0 ? (current + 1) % items.length : 0;
  else next = current >= 0 ? (current - 1 + items.length) % items.length : items.length - 1;
  event.preventDefault();
  event.stopPropagation();
  items[next].focus();
}

/** The header vertical-dots menu. Rendered inside the panel header (no portal needed). */
export function FilePanelMoreMenu(props: FilePanelMoreMenuProps) {
  const { entries, t, onClose, onOpenFile, onOpenFolder, onOpenCwd, onPickFolder, onForget, onClear, close, dockPositions } = props;
  const ref = useRef<HTMLDivElement | null>(null);
  // Each section expands on its own; one button must not expand both lists.
  const [expanded, setExpanded] = useState<RecentKind | null>(null);
  const [confirmClear, setConfirmClear] = useState(false);

  useEffect(() => {
    const onPointer = (event: PointerEvent) => {
      const target = event.target as Element | null;
      // The toggle button handles its own click; closing here would immediately
      // reopen the menu after the button's toggle.
      if (target?.closest?.("[data-panel-more-button]")) return;
      if (!ref.current?.contains(target as Node)) onClose();
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    ref.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled]), button:not([disabled])')?.focus();
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [onClose]);

  const divider = <div role="separator" style={{ height: 1, background: "var(--border, #eee)", margin: "4px 6px" }} />;
  const section = (kind: RecentKind, title: string, onOpen: (path: string) => void) => {
    // "View all" only means something when the section is actually truncated.
    const count = entries.filter((entry) => entry.kind === kind).length;
    return (
      <>
        <div style={{ display: "flex", alignItems: "center", padding: "3px 10px 2px", color: "var(--text-dim, #888)", fontSize: 11 }}>
          <Icon name={kind === "file" ? "file" : "folder"} size={12} />
          <span style={{ marginLeft: 6, flex: 1, fontWeight: 600 }}>{title}</span>
          {count > MENU_SECTION_LIMIT ? (
            <MenuButton compact style={{ ...muted, padding: "2px 4px" }}
              onClick={() => setExpanded((current) => current === kind ? null : kind)}>
              {expanded === kind ? t("files.showLess") : t("files.viewAll")}
            </MenuButton>
          ) : null}
        </div>
        <RecentList entries={entries} kind={kind} t={t} onOpen={onOpen} onForget={onForget}
          limit={expanded === kind ? FULL_LIMIT : MENU_SECTION_LIMIT} />
      </>
    );
  };

  return (
    <div ref={ref} role="menu" aria-label={t("files.panelMore")} onKeyDown={handlePanelMenuKey} style={{
      position: "absolute", top: "100%", right: 0, zIndex: 420,
      display: "flex", flexDirection: "column", gap: 1, padding: 6,
      minWidth: 280, maxWidth: "min(330px, 92vw)", maxHeight: "70vh", overflowY: "auto", overflowX: "hidden",
      background: "var(--bg, #fff)", border: "1px solid var(--border, #ddd)", borderRadius: 10,
      boxShadow: "0 8px 24px rgba(0,0,0,0.18)", fontSize: 12,
    }}>
      {/* Fusion contract (same as the dock header): dock position first, close family
          second, content sections after. */}
      {dockPositions?.length ? (
        <>
          <div data-ext-panel-dock-row="1" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, padding: "5px 10px" }}>
            <span style={{ fontSize: 12, color: "var(--text-dim, #888)", userSelect: "none" }}>{t("files.dockZones")}</span>
            <div style={{ display: "flex", gap: 6, marginLeft: "auto" }}>
              {dockPositions.map((p) => (
                <MenuButton key={p.key} compact title={p.label} aria-label={p.label} aria-pressed={p.active ? "true" : undefined}
                  onClick={() => { p.run(); onClose(); }}
                  style={{ width: 26, height: 26, justifyContent: "center", color: p.active ? "var(--accent, #4f8ef7)" : "var(--text-muted, #888)" }}>
                  {p.icon}
                </MenuButton>
              ))}
            </div>
          </div>
          {divider}
        </>
      ) : null}
      {close ? <>{closeIconRow(t, close, onClose)}</> : null}
      {dockPositions?.length || close ? divider : null}
      {section("file", t("files.recentFiles"), onOpenFile)}
      {section("folder", t("files.recentFolders"), onOpenFolder)}
      {divider}
      <MenuButton onClick={() => { onOpenCwd(); onClose(); }}>
        <Icon name="home" /> <span style={{ flex: 1 }}>{t("files.openCwd")}</span>
      </MenuButton>
      {onPickFolder ? (
        <MenuButton onClick={() => { onPickFolder(); onClose(); }}>
          <Icon name="plus" /> <span style={{ flex: 1 }}>{t("files.openFolder")}</span>
        </MenuButton>
      ) : null}
      {divider}
      {confirmClear ? (
        <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "4px 10px" }}>
          <span style={{ ...muted, flex: 1 }}>{t("files.clearRecentsConfirm")}</span>
          <MenuButton compact onClick={() => { onClear(); setConfirmClear(false); }} style={{ color: "var(--danger, #e5484d)" }}>
            {t("files.clearYes")}
          </MenuButton>
          <MenuButton compact onClick={() => setConfirmClear(false)}>{t("i18n.cancel")}</MenuButton>
        </div>
      ) : (
        <MenuButton onClick={() => setConfirmClear(true)} style={{ color: "var(--text-muted, #888)" }}>
          <Icon name="trash" /> <span style={{ flex: 1 }}>{t("files.clearRecents")}</span>
        </MenuButton>
      )}
    </div>
  );
}
