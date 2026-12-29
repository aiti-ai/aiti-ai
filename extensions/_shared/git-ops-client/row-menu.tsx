/**
 * git-ops-client · vertical "…" menu for a branch/tag row (branch-row-menu plan §3.2 + v2).
 *
 * Style aligned with the session-manager / aiti-folder row menus: every action is an icon (13px
 * currentColor inline SVG, lucide-style paths) + text row; well-known icon-speak actions ("@ to
 * chat", "copy name") collapse into a trailing single icon-only row (the `quick` group).
 * Menu body comes from the pure builder row-menu-core.mjs; labelKey maps through the git-ops
 * dict, action is forwarded to the panel's row-action handler.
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
import { handleVerticalMenuKey } from "./menu-nav";
import { makeT } from "./i18n.mjs";

export interface BranchRowMenuProps {
  open: boolean;
  onClose: () => void;
  /** Trigger rect (the "…" button's getBoundingClientRect) — the menu right-aligns under it. */
  anchor: { left: number; top: number; right: number; bottom: number } | null;
  kind: "branch" | "remote" | "tag";
  /** Target ref name — shown as the quick header row's left label (menu self-labeling). */
  name?: string;
  isCurrent?: boolean;
  hasWt?: boolean;
  hasExtSvc?: boolean;
  hasComposer?: boolean;
  canReview?: boolean;
  onAction: (action: string) => void;
  locale?: string;
  /** Host-injected portal (host-shim createPortal). Client bundles must not import react-dom directly. */
  createPortal?: (children: any, container: Element | DocumentFragment) => any;
}

const MENU_W = 216;

/** Inline SVG icon map (lucide-style 24×24 line paths; rendered 13px currentColor).
 *  Values are lazy factories, NOT pre-evaluated JSX: this module's top-level JSX would run
 *  through the consumer's host-shim jsx runtime (createElement = ctx.h) BEFORE the host
 *  injects _ctx, silently producing undefined elements (observed: empty 13x13 svgs in the
 *  aiti-folder mount while session-manager's build — real React — rendered fine). Calling
 *  the factory at render time is always after ctx injection. */
const ICONS: Record<string, () => React.ReactNode> = {
  // git-commit-horizontal
  commit: () => (<><circle cx="12" cy="12" r="3" /><line x1="3" x2="9" y1="12" y2="12" /><line x1="15" x2="21" y1="12" y2="12" /></>),
  // git-branch
  checkout: () => (<><line x1="6" x2="6" y1="3" y2="15" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M18 9a9 9 0 0 1-9 9" /></>),
  // folder + branch dot (worktree = a parallel checkout directory)
  worktree: () => (<><path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" /><circle cx="16.5" cy="16" r="2" /><path d="M9.5 16H14" /></>),
  // git-branch-plus
  branchPlus: () => (<><line x1="6" x2="6" y1="3" y2="15" /><circle cx="18" cy="6" r="3" /><circle cx="6" cy="18" r="3" /><path d="M18 9a9 9 0 0 1-9 9" /><line x1="15" x2="21" y1="19" y2="19" /><line x1="18" x2="18" y1="16" y2="22" /></>),
  // message-square-plus (new session)
  newSession: () => (<><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" /><line x1="12" x2="12" y1="8" y2="13" /><line x1="9.5" x2="14.5" y1="10.5" y2="10.5" /></>),
  // eye (git review)
  review: () => (<><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z" /><circle cx="12" cy="12" r="3" /></>),
  // arrow-up (push)
  push: () => (<><path d="m5 12 7-7 7 7" /><path d="M12 19V5" /></>),
  // pencil (rename)
  rename: () => (<path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z" />),
  // trash-2 (delete)
  delete: () => (<><path d="M3 6h18" /><path d="M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6" /><path d="M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2" /><line x1="10" x2="10" y1="11" y2="17" /><line x1="14" x2="14" y1="11" y2="17" /></>),
  // at-sign (@ to chat)
  chat: () => (<><circle cx="12" cy="12" r="4" /><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8" /></>),
  // copy
  copy: () => (<><rect width="14" height="14" x="8" y="8" rx="2" ry="2" /><path d="M4 16c-1.1 0-2-.9-2-2V4c0-1.1.9-2 2-2h10c1.1 0 2 .9 2 2" /></>),
};

function MenuIcon({ name }: { name: string }) {
  const factory = ICONS[name];
  return (
    <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.8}
      strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      {factory ? factory() : null}
    </svg>
  );
}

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

  useEffect(() => {
    if (!p.open) return;
    boxRef.current?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')?.focus();
  }, [p.open]);

  if (!p.open) return null;

  const groups = buildBranchRowMenu({ kind: p.kind, isCurrent: p.isCurrent, hasWt: p.hasWt, hasExtSvc: p.hasExtSvc, hasComposer: p.hasComposer, canReview: p.canReview });

  const body = (
    <div ref={boxRef} data-branch-row-menu="1" role="menu"
      onKeyDown={handleVerticalMenuKey}
      style={{ position: "fixed", left: pos ? pos.left : -99999, top: pos ? pos.top : -99999, zIndex: 1100,
        minWidth: MENU_W, padding: 6, background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 10,
        boxShadow: "0 4px 12px color-mix(in srgb, var(--text) 16%, transparent)", fontSize: 12,
        display: "flex", flexDirection: "column", gap: 2 }}>
      {groups.map((g: any, gi: number) => {
        if (g.kind === "quick") {
          // Header row: target ref name on the left, well-known icon-speak actions right-aligned
          // (title keeps the label; chat carries the longer descriptive titleKey).
          return (
            <div key={g.key} style={gi > 0 ? { borderTop: "1px solid var(--border)", paddingTop: 4, marginTop: 2 } : undefined}
              role="group">
              <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                <span title={p.name} style={{ fontFamily: "var(--font-mono)", fontSize: 11, fontWeight: 600, color: "var(--text)",
                  whiteSpace: "nowrap" as const, flex: 1, minWidth: 0 }}>
                  {t("quickHeader")}
                </span>
                {g.items.map((it: any) => {
                  const hov = hovered === it.key;
                  return (
                    <button key={it.key} type="button" role="menuitem" title={t(it.titleKey || it.labelKey)} aria-label={t(it.titleKey || it.labelKey)}
                      onMouseEnter={() => setHovered(it.key)} onMouseLeave={() => setHovered(null)}
                      onClick={(e) => { e.stopPropagation(); p.onAction(it.action); }}
                      style={{
                        display: "inline-flex", alignItems: "center", justifyContent: "center",
                        width: 28, height: 24, padding: 0,
                        border: "none", borderRadius: 6, background: hov ? "var(--bg-hover)" : "transparent",
                        color: "var(--text)", cursor: "pointer", lineHeight: 1,
                      }}>
                      <MenuIcon name={it.icon} />
                    </button>
                  );
                })}
              </div>
            </div>
          );
        }
        return (
          <div key={g.key} style={gi > 0 ? { borderTop: "1px solid var(--border)", paddingTop: 4, marginTop: 2 } : undefined}>
            {g.items.map((it: any) => {
              const hov = hovered === it.key;
              return (
                <button key={it.key} type="button" role="menuitem"
                  onMouseEnter={() => setHovered(it.key)} onMouseLeave={() => setHovered(null)}
                  onClick={(e) => { e.stopPropagation(); p.onAction(it.action); }}
                  style={{
                    display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "5px 10px",
                    border: "none", borderRadius: 6, background: hov ? "var(--bg-hover)" : "transparent",
                    color: it.danger ? "var(--danger, var(--text-muted))" : "var(--text)",
                    cursor: "pointer", textAlign: "left", fontSize: 12, whiteSpace: "nowrap" as const,
                  }}>
                  <span style={{ width: 14, display: "flex", justifyContent: "center", flexShrink: 0 }}>
                    <MenuIcon name={it.icon} />
                  </span>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{t(it.labelKey)}</span>
                </button>
              );
            })}
          </div>
        );
      })}
    </div>
  );

  return p.createPortal ? p.createPortal(body, document.body) : body;
}
