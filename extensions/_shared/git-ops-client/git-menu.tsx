/**
 * git-ops-client · unified vertical git menu (menu-unify plan M1).
 *
 * One component for every git entry point: folder's root GitBar and nested NestedGitBar mount
 * the same menu; host-specific actions (Git Review / Git History / open-as-folder-tab /
 * terminal / new window) come in through `extraItems` — the shared layer carries no folder
 * vocabulary. Horizontal hover strips are gone: the "…" trigger is always visible and every
 * action is one click away in this vertical menu.
 *
 * Positioning: right-aligned under the trigger anchor, clamped to the viewport via the shared
 * popup-anchor helpers (fixedOrigin / zoomFactorOf — physically correct under page zoom).
 * `data-git-menu` is left on the root so consumers can resolve the menu rect for anchored
 * popovers (BranchPanel opens from the same spot, keeping the pre-unify behavior).
 *
 * Theme: host CSS vars only (hard rule); row hover is local state (inline styles cannot :hover).
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { clampToViewport, fixedOrigin, zoomFactorOf } from "../popup-anchor";
import { buildGitMenuGroups } from "./git-menu-core.mjs";
import { handleVerticalMenuKey } from "./menu-nav";
import { makeT } from "./i18n.mjs";

export interface GitMenuExtraItem {
  key: string;
  label: string;
  active?: boolean;
  /** Accent-colored row (review/history family — the "look at code" group). */
  accent?: boolean;
  onSelect: () => void;
}

export interface GitMenuProps {
  open: boolean;
  onClose: () => void;
  /** Trigger rect (getBoundingClientRect) — the menu right-aligns under it. */
  anchor: { left: number; top: number; right: number; bottom: number } | null;
  /** Engine availability: false hides the engine-dependent groups (refresh stays only with engine). */
  engine: boolean;
  changesOpen?: boolean;
  onGraph?: () => void;
  onBranchPanel: () => void;
  onPlan?: () => void;
  onChanges?: () => void;
  onCommit?: () => void;
  onRemotes?: () => void;
  onRefresh?: () => void;
  extraItems?: GitMenuExtraItem[];
  locale?: string;
  /** Fixed z-index (default 400 — same layer as the pre-unify nested menu). */
  zIndex?: number;
}

const MENU_W = 230;

export function GitMenu(p: GitMenuProps) {
  const t = makeT(p.locale);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!p.open || !p.anchor) return;
    const el = boxRef.current;
    const width = Math.min(MENU_W, window.innerWidth - 16);
    let left = p.anchor.right - width;
    let top = (p.anchor.bottom ?? 0) + 6;
    const maxH = window.innerHeight - top - 8;
    if (el) {
      const c = clampToViewport(left, top, width, Math.min(el.offsetHeight, Math.max(maxH, 120)), 8);
      left = c.left; top = c.top;
    }
    const o = fixedOrigin(el);
    const z = zoomFactorOf(el);
    setPos((cur) => (cur && cur.left === (left - o.x) / z && cur.top === (top - o.y) / z ? cur : { left: (left - o.x) / z, top: (top - o.y) / z }));
  });

  // Outside click (the trigger keeps its own toggle) + wheel (fixed menus do not follow scroll) + Escape.
  useEffect(() => {
    if (!p.open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (boxRef.current?.contains(target)) return;
      p.onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") p.onClose(); };
    const onWheel = () => p.onClose();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    document.addEventListener("wheel", onWheel, { passive: true } as AddEventListenerOptions);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      document.removeEventListener("wheel", onWheel);
    };
  }, [p.open, p.onClose]);

  useEffect(() => {
    if (!p.open) return;
    boxRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
  }, [p.open]);

  if (!p.open) return null;

  const groups = buildGitMenuGroups({ engine: p.engine, changesOpen: p.changesOpen, remotes: !!p.onRemotes, extraItems: p.extraItems ?? [] });

  const runAction = (action: string) => {
    p.onClose();
    if (action === "graph") p.onGraph?.();
    else if (action === "branchPanel") p.onBranchPanel();
    else if (action === "plan") p.onPlan?.();
    else if (action === "changes") p.onChanges?.();
    else if (action === "commit") p.onCommit?.();
    else if (action === "remotes") p.onRemotes?.();
    else if (action === "refresh") p.onRefresh?.();
  };

  return (
    <div ref={boxRef} data-git-menu="1" role="menu"
      onKeyDown={handleVerticalMenuKey}
      style={{ position: "fixed", left: pos ? pos.left : -99999, top: pos ? pos.top : -99999, zIndex: p.zIndex ?? 400,
        minWidth: MENU_W, padding: 6, background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 10,
        boxShadow: "0 4px 12px color-mix(in srgb, var(--text) 16%, transparent)", fontSize: 12,
        display: "flex", flexDirection: "column", gap: 2 }}
      onClick={(e) => e.stopPropagation()}>
      {groups.map((g, gi) => (
        <div key={g.key} style={gi > 0 ? { borderTop: "1px solid var(--border)", paddingTop: 4, marginTop: 2 } : undefined}>
          {g.items.map((it: any) => {
            const isExtra = !("action" in it);
            const key = isExtra ? "x:" + it.key : it.key;
            const label = isExtra ? it.label : t(it.labelKey);
            const active = !!(it as any).active;
            const accent = isExtra ? !!(it as any).accent : false;
            const hov = hovered === key;
            return (
              <button key={key} type="button" role="menuitem"
                onMouseEnter={() => setHovered(key)} onMouseLeave={() => setHovered(null)}
                onClick={(e) => { e.stopPropagation(); if (isExtra) { p.onClose(); (it as any).onSelect(); } else runAction(it.action); }}
                style={{
                  display: "flex", alignItems: "center", gap: 7, width: "100%", padding: "5px 10px",
                  border: "none", borderRadius: 6, background: hov ? "var(--bg-hover)" : "transparent",
                  color: accent || (active && !isExtra) ? "var(--accent)" : "var(--text)",
                  cursor: "pointer", textAlign: "left", fontSize: 12, whiteSpace: "nowrap" as const,
                }}>
                {active && !isExtra ? <span style={{ width: 12, flexShrink: 0, color: "var(--accent)" }}>✓</span> : <span style={{ width: 12, flexShrink: 0 }} />}
                <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{label}</span>
                {isExtra && accent ? <span style={{ marginLeft: "auto", flexShrink: 0, color: "var(--accent)", fontSize: 10 }}>↗</span> : null}
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );
}
