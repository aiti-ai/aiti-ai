/**
 * git-ops-client · vertical "…" menu for a branch/tag row (branch-row-menu plan §3.2).
 *
 * Menu body comes from the pure builder row-menu-core.mjs (gating flags computed by the panel);
 * labelKey maps through the git-ops dict, action is forwarded to the panel's row-action handler.
 *
 * Positioning: right-aligned under the "…" trigger, clamped to the viewport via the shared
 * popup-anchor helpers (fixedOrigin / zoomFactorOf) — the GitMenu pattern. When the consumer
 * injects `createPortal` (host-shim — client bundles must NOT import react-dom directly: some
 * consumer vite builds leave raw process.env refs in react-dom, hard-failing at import), the
 * menu portals to document.body so the panel's overflow:hidden cannot clip it; zIndex 1100
 * (panel paints at 1000). Without the injection it renders in-tree as position:fixed (escape
 * hatch for hosts without a portal capability). The root carries data-branch-row-menu so the
 * panel's outside-click closer ignores presses inside the menu.
 *
 * Theme: host CSS vars only (hard rule); row hover is local state (inline styles cannot :hover).
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { clampToViewport, fixedOrigin, zoomFactorOf } from "../popup-anchor";
import { buildBranchRowMenu } from "./row-menu-core.mjs";
import { makeT } from "./i18n.mjs";

export interface BranchRowMenuProps {
  open: boolean;
  onClose: () => void;
  /** Trigger rect (the "…" button's getBoundingClientRect) — the menu right-aligns under it. */
  anchor: { left: number; top: number; right: number; bottom: number } | null;
  kind: "branch" | "remote" | "tag";
  isCurrent?: boolean;
  hasWt?: boolean;
  hasExtSvc?: boolean;
  canReview?: boolean;
  onAction: (action: string) => void;
  locale?: string;
  /** Host-injected portal (host-shim createPortal). Client bundles must not import react-dom directly. */
  createPortal?: (children: any, container: Element | DocumentFragment) => any;
}

const MENU_W = 210;

export function BranchRowMenu(p: BranchRowMenuProps) {
  const t = makeT(p.locale);
  const boxRef = useRef<HTMLDivElement | null>(null);
  const [hovered, setHovered] = useState<string | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  useLayoutEffect(() => {
    if (!p.open || !p.anchor) return;
    const el = boxRef.current;
    const width = Math.min(MENU_W, window.innerWidth - 16);
    let left = p.anchor.right - width;
    let top = (p.anchor.bottom ?? 0) + 4;
    const maxH = window.innerHeight - top - 8;
    if (el) {
      const c = clampToViewport(left, top, width, Math.min(el.offsetHeight, Math.max(maxH, 120)), 8);
      left = c.left; top = c.top;
    }
    const o = fixedOrigin(el);
    const z = zoomFactorOf(el);
    setPos((cur) => (cur && cur.left === (left - o.x) / z && cur.top === (top - o.y) / z ? cur : { left: (left - o.x) / z, top: (top - o.y) / z }));
  });

  // Outside click + wheel (fixed menu does not follow scroll) + Escape (capture phase — closes
  // this menu only; the panel's own Escape listener is bubble-phase and stays silent for this press).
  useEffect(() => {
    if (!p.open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (boxRef.current?.contains(target)) return;
      p.onClose();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopImmediatePropagation();
      p.onClose();
    };
    const onWheel = () => p.onClose();
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    document.addEventListener("wheel", onWheel, { passive: true } as AddEventListenerOptions);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
      document.removeEventListener("wheel", onWheel);
    };
  }, [p.open, p.onClose]);

  if (!p.open) return null;

  const groups = buildBranchRowMenu({ kind: p.kind, isCurrent: p.isCurrent, hasWt: p.hasWt, hasExtSvc: p.hasExtSvc, canReview: p.canReview });

  const body = (
    <div ref={boxRef} data-branch-row-menu="1" role="menu"
      style={{ position: "fixed", left: pos ? pos.left : -99999, top: pos ? pos.top : -99999, zIndex: 1100,
        minWidth: MENU_W, padding: 6, background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 10,
        boxShadow: "0 4px 12px color-mix(in srgb, var(--text) 16%, transparent)", fontSize: 12,
        display: "flex", flexDirection: "column", gap: 2 }}>
      {groups.map((g, gi) => (
        <div key={g.key} style={gi > 0 ? { borderTop: "1px solid var(--border)", paddingTop: 4, marginTop: 2 } : undefined}>
          {g.items.map((it: any) => {
            const hov = hovered === it.key;
            return (
              <button key={it.key} type="button" role="menuitem"
                onMouseEnter={() => setHovered(it.key)} onMouseLeave={() => setHovered(null)}
                onClick={(e) => { e.stopPropagation(); p.onAction(it.action); }}
                style={{
                  display: "flex", alignItems: "center", gap: 7, width: "100%", padding: "5px 10px",
                  border: "none", borderRadius: 6, background: hov ? "var(--bg-hover)" : "transparent",
                  color: it.danger ? "var(--danger, var(--text-muted))" : "var(--text)",
                  cursor: "pointer", textAlign: "left", fontSize: 12, whiteSpace: "nowrap" as const,
                }}>
                <span style={{ width: 12, flexShrink: 0 }}>{it.danger ? "✕" : ""}</span>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{t(it.labelKey)}</span>
              </button>
            );
          })}
        </div>
      ))}
    </div>
  );

  return p.createPortal ? p.createPortal(body, document.body) : body;
}
