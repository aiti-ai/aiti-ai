/**
 * aiti-float · DockStack — the sidebar dock block stack container (sidebar unified dock plan §3.8;
 * v6 PaneView-style layout: docs/session-manager-sidebar-dock-paneview-plan.md).
 *
 * The left sidebar (sidebarContent takeover) renders blocks top-to-bottom:
 *   resident blocks (props.blocks: projects / folders)
 *   + dockable blocks (slot items read via props.dockSlot: tasks / dock panels;
 *     included after the gate when presentState is in the docked:sidebar:* family).
 *
 * Container responsibilities:
 *   · effective order = user order (pi:sidebar-dock:order) ∩ present keys → stable priority tail
 *   · collapse state = pi:sidebar-dock:collapsed:<blockKey> (same source as DockBody header)
 *   · group-scoped accordion: align=top (Tasks/Projects) and align=bottom (folders/System Status/
 *     other docks) each keep at most ONE expanded block; the two groups can coexist (max 2 panes)
 *   · panes expand IN PLACE in effective order (no reordering; same as before)
 *   · expanded panes have a minimum height of DOCK_PANE_MIN_HEIGHT_PX (149px = 29 header + 120 body);
 *     the stack scrolls vertically when the total minimum exceeds its height (SplitView overflow)
 *   · a draggable boundary sash between the top and bottom groups resizes the two expanded panes;
 *     snap-to-collapse: dragging a side below 149px collapses it (single-accordion state) and
 *     dragging back to >= 173px re-expands it (24px hysteresis); weights + last active keys live in
 *     localStorage (pi:sidebar-dock:weights / pi:sidebar-dock:active)
 *   · move up/down (v1) / drag reorder (v2): SIDEBAR_MOVE_EVENT / SIDEBAR_DROP_EVENT
 *
 * React contract: the aiti-float artifact references zero react — render primitive (h) and hooks
 * (useState/useEffect/useRef) are injected through ctx; state read/write/migration lives in the
 * zero-react _shared/ext-float-dock-core.ts. Delivered via ctx.registerExtService("aiti-float.dockstack").
 */
import {
  DOCK_DEFAULT_WEIGHT,
  DOCK_PANE_MIN_HEIGHT_PX,
  SIDEBAR_ACTIVE_EVENT,
  SIDEBAR_COLLAPSE_EVENT,
  SIDEBAR_DROP_EVENT,
  SIDEBAR_MOVE_EVENT,
  SIDEBAR_ORDER_EVENT,
  SIDEBAR_WEIGHTS_EVENT,
  SNAP_REVEAL_AT_PX,
  collapseTargetsOnExpand,
  dockWord,
  effectiveBlockOrder,
  equalizeDockWeights,
  isSidebarDockState,
  migrateLegacyCollapseKeys,
  moveBlockKey,
  moveBlockTo,
  normalizeDockWeight,
  readBlockCollapsed,
  readBlockDismissed,
  readDockActive,
  readDockOrder,
  readDockWeights,
  resolveSashDrag,
  sidebarZoneOf,
  splitBlockAlign,
  writeBlockCollapsed,
  writeDockActive,
  writeDockWeights,
  type BlockAlign,
  type DockActiveMap,
} from "@aiti-ai/ext-shared/ext-float-dock-core";
import { dockPref, presented, present, CHANGE_EVENT } from "./dock";

/** Block descriptor (resident blocks constructed by the orchestrator). */
export interface DockBlockDef {
  /** Stable block key (collapse/order memory key): projects / folder:<cwd> etc. */
  key: string;
  title: string;
  /** Default order (before user reorder): projects 0 → tasks 1 → files 2 → docks 3+. */
  priority?: number;
  /** Align group (v4): top = core blocks pinned to the top (projects/tasks), bottom = secondary
   *  pinned to the bottom (folders/dock panels/messages). props.blocks default top; dockable items
   *  default bottom at construction. Each group keeps at most one expanded block (v6). */
  align?: BlockAlign;
  /** @deprecated v5+ (grow on expand / min-height panes); kept for the orchestrator fallback branch. */
  fill?: boolean;
  /** @deprecated v5+ retired. */
  maxHeightPct?: number;
  /** Count badge. */
  count?: number;
  /** Multi-instance block "remove this instance". */
  onRemove?: () => void;
  /** Content factory (returns a host React element). */
  render: () => unknown;
}

/** dockable block (slot item form): content = renderSlot(only) guarded by the host error boundary.
 *  __staticItem: lazy extension manifest static entry (no bundle yet) — rendered as a static shell
 *  that materializes on expand, see StaticDockFace. */
interface DockItemDef extends DockBlockDef {
  __dockItemId: string;
  __staticItem?: unknown;
}

/** Default priority for slot items entering the stack (projects 0 → tasks 1 → files 2 → docks 3+). */
const DOCK_DEFAULT_PRIORITY = 3;

const SASH_STYLE_ID = "aiti-float-dock-sash-style";

/** Inject the boundary-sash CSS once per page (1px line + ±5px hit area, no layout cost). */
function ensureSashStyle(): void {
  try {
    if (document.getElementById(SASH_STYLE_ID)) return;
    const st = document.createElement("style");
    st.id = SASH_STYLE_ID;
    st.textContent = [
      "[data-ext-dock-sash]{position:relative;flex:0 0 1px;height:1px;width:100%;background:var(--border,#333);z-index:5;align-self:stretch}",
      "[data-ext-dock-sash][data-active='1']{cursor:row-resize;touch-action:none}",
      "[data-ext-dock-sash][data-active='1']::before{content:'';position:absolute;left:0;right:0;top:-5px;bottom:-5px;cursor:row-resize;touch-action:none}",
      "[data-ext-dock-sash][data-active='1']::after{content:'';position:absolute;left:0;right:0;top:-1px;height:3px;background:transparent;border-radius:2px;transition:background .1s}",
      "[data-ext-dock-sash][data-active='1']:hover::after,[data-ext-dock-sash][data-active='1']:focus-visible::after,[data-ext-dock-sash][data-dragging='1']::after{background:var(--accent,#2563eb)}",
      "[data-ext-dock-sash][data-active='1']:focus-visible{outline:2px solid color-mix(in srgb,var(--accent,#2563eb) 35%,transparent);outline-offset:0;border-radius:4px}",
      "body[data-ext-dock-sashing='1']{user-select:none;cursor:row-resize}",
      "[data-ext-float-dock-stack]{scrollbar-width:thin}",
    ].join("\n");
    document.head.appendChild(st);
  } catch { /* ignore */ }
}

export function createDockStackApi(ctx: Record<string, any>) {
  const h = ctx.h as (...a: unknown[]) => unknown;
  // generic signature so useState<T>(...) call sites keep their type argument
  const useState = ctx.useState as <T>(initial: T | (() => T)) => [T, (v: T | ((prev: T) => T)) => void];
  const useEffect = ctx.useEffect as (fn: () => unknown, deps?: unknown[]) => unknown;
  const useRef = ctx.useRef as <T>(initial: T) => { current: T };

  /** Collapse state (ctx hooks binding): localStorage single source + change-event/storage subscription. */
  function useBlockCollapsedCtx(blockKey: string): [boolean, (next: boolean) => void] {
    const [collapsed, setCollapsed] = useState<boolean>(() => readBlockCollapsed(blockKey));
    useEffect(() => {
      const sync = () => setCollapsed(readBlockCollapsed(blockKey));
      sync();
      window.addEventListener(SIDEBAR_COLLAPSE_EVENT, sync);
      window.addEventListener("storage", sync);
      return () => { window.removeEventListener(SIDEBAR_COLLAPSE_EVENT, sync); window.removeEventListener("storage", sync); };
    }, [blockKey]);
    return [collapsed, () => { /* the write is owned by DockBody's header (same source + event broadcast) */ }];
  }

  /** Order persistence: readDockOrder + change-event/cross-tab subscription. */
  function useDockOrderCtx(): string[] {
    const [order, setOrder] = useState<string[]>(() => readDockOrder());
    useEffect(() => {
      const sync = () => setOrder(readDockOrder());
      sync();
      window.addEventListener(SIDEBAR_ORDER_EVENT, sync);
      window.addEventListener("storage", sync);
      return () => { window.removeEventListener(SIDEBAR_ORDER_EVENT, sync); window.removeEventListener("storage", sync); };
    }, []);
    return order;
  }

  /** Pane weight persistence: readDockWeights + change-event/cross-tab subscription. */
  function useDockWeightsCtx(): Record<string, number> {
    const [weights, setWeights] = useState<Record<string, number>>(() => readDockWeights());
    useEffect(() => {
      const sync = () => setWeights(readDockWeights());
      sync();
      window.addEventListener(SIDEBAR_WEIGHTS_EVENT, sync);
      window.addEventListener("storage", sync);
      return () => { window.removeEventListener(SIDEBAR_WEIGHTS_EVENT, sync); window.removeEventListener("storage", sync); };
    }, []);
    return weights;
  }

  /** Last-active block per align group (used when a drag/double-click reveals a collapsed side). */
  function useDockActiveCtx(): DockActiveMap {
    const [active, setActive] = useState<DockActiveMap>(() => readDockActive());
    useEffect(() => {
      const sync = () => setActive(readDockActive());
      sync();
      window.addEventListener(SIDEBAR_ACTIVE_EVENT, sync);
      window.addEventListener("storage", sync);
      return () => { window.removeEventListener(SIDEBAR_ACTIVE_EVENT, sync); window.removeEventListener("storage", sync); };
    }, []);
    return active;
  }

  /** [lazy loading plan §1 F4] Static-entry block shell: a lazy extension's sidebarExplorerDock
   *  declaration (manifest static entry, no bundle) renders as a placeholder first; expanding or
   *  clicking triggers ensureMaterialized → the registered item replaces the static one with the same
   *  key → the real face (with its DockBody header) takes over. Keeps first-page load free of
   *  materializing aiti-subagents / aiti-ai-schedule (~200KB decode). */
  function StaticDockFace(props: { item: Record<string, any>; shell?: any }) {
    const item = props.item;
    const blockKey = String(item.id);
    // "i18n:<key>" static titles resolve against the declaring extension's manifest table.
    const rawTitle = String(item.meta?.title ?? item.meta?.label ?? item.extId ?? item.id);
    const title = typeof (ctx as any).translateItemText === "function"
      ? (ctx as any).translateItemText(item.extId, rawTitle) || rawTitle
      : rawTitle;
    const collapsed = useBlockCollapsedCtx(blockKey)[0];
    const [phase, setPhase] = useState<string>("idle");
    const load = () => {
      if (!ctx.ensureMaterialized) return;
      setPhase((p: string) => (p === "idle" ? "loading" : p));
      Promise.resolve(ctx.ensureMaterialized(item.extId)).catch(() => {}).then(() => setPhase("done"));
    };
    useEffect(() => { if (!collapsed) load(); }, [collapsed]);
    if (props.shell) {
      const zones = [sidebarZoneOf(blockKey)];
      return h(props.shell, {
        itemKey: blockKey,
        blockKey,
        title,
        icon: item.meta?.iconUrl ? { url: item.meta.iconUrl } : (item.meta?.icon ?? item.icon),
        chrome: "section",
        kind: "dockable",
        zones,
        defaultZone: sidebarZoneOf(blockKey),
        children: h("div", { style: { padding: "10px 12px", fontSize: 12, color: "var(--text-dim, #888)" } },
          phase === "loading" ? "Loading extension…" : ""),
      });
    }
    return h("div",
      { "data-ext-dock-static": blockKey, style: { display: "flex", flexDirection: "column", minHeight: 0 } },
      h("div",
        {
          onClick: () => writeBlockCollapsed(blockKey, !collapsed),
          style: { display: "flex", alignItems: "center", gap: 6, padding: "8px 10px", cursor: "pointer", userSelect: "none", fontSize: 12, color: "var(--text-muted)" },
        },
        h("span", { style: { transform: collapsed ? "rotate(-90deg)" : "none", transition: "transform 0.12s", fontSize: 10 } }, "▼"),
        h("span", { style: { flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, title),
        h("span", { style: { opacity: 0.75, fontSize: 11, textTransform: "none", letterSpacing: 0 } }, collapsed ? "" : (phase === "loading" ? "Loading…" : "")),
      ),
      collapsed ? null : h("div", { style: { padding: "2px 12px 10px", fontSize: 12, color: "var(--text-dim, #888)", textTransform: "none" } }, phase === "loading" ? "Loading extension…" : ""),
    );
  }

  /** One stack cell: collapse state decides the flex + content. A dockable item renders its own
   *  DockBody header (shared across all docking positions); a reserved block renders its own
   *  content (the orchestrator's DockBody chrome="section" kind="reserved"). */
  function StackCell(props: {
    block: DockBlockDef;
    dockItemId?: string;
    slotName?: string;
    slotExtra?: Record<string, unknown>;
    staticItem?: any;
    staticShell?: any;
    flexWeight?: number;
    cellRef?: (el: unknown) => void;
  }) {
    const { block } = props;
    const collapsed = useBlockCollapsedCtx(block.key)[0];
    const expanded = !collapsed;
    const weight = typeof props.flexWeight === "number" && Number.isFinite(props.flexWeight) && props.flexWeight > 0 ? props.flexWeight : 1;
    // v6 pane layout (VS Code PaneView/SplitView):
    //   collapsed → header only (0 0 auto);
    //   expanded  → flex: <weight> 1 0, minimum box height 149px (29px header + 120px body min);
    //               when the sum of minimums exceeds the stack height, the stack scrolls.
    // The cell keeps its DOM position (in-place expand; no reordering).
    const style: Record<string, unknown> = {
      display: "flex", flexDirection: "column",
      flex: expanded ? `${weight} 1 0` : "0 0 auto",
      minHeight: expanded ? DOCK_PANE_MIN_HEIGHT_PX : 0,
      overflow: "hidden",
    };
    return h("div", { "data-ext-dock-cell": block.key, ref: props.cellRef, style },
      props.dockItemId
        ? // dockable: the item brings its own header (DockBody section); host ExtSlot guards the error boundary.
          // Static entry (lazy extension, no render) → static shell; the real face takes over on materialize.
          h("div", { style: { display: "flex", flexDirection: "column", flex: 1, minHeight: 0, overflow: "hidden" } },
            props.staticItem
              ? h(StaticDockFace, { item: props.staticItem, shell: props.staticShell })
              : (ctx.renderSlot as (n: string, p?: any) => unknown)(props.slotName ?? "sidebarExplorerDock", { only: props.dockItemId, extra: props.slotExtra }))
        : block.render(),
    );
  }

  /** Auto-dock once per mount: a panel whose dockPref is already in the sidebar family and has never
   *  been opened (closed) is auto-presented after registration (plan §3.1 "resident blocks exist by
   *  default" — tasks etc. land once the lazy provider materializes; a user close is not resurrected
   *  within the same session, refresh/restart restores the default). Seen guard lives in a DockStack
   *  instance ref (resets on remount = once per takeover lifetime). */
  function autoDockSidebarOnce(items: any[], seen: Set<string>): void {
    for (const it of items) {
      const key = String(it.id);
      if (seen.has(key)) continue;
      seen.add(key);
      if (readBlockDismissed(key)) continue; // dismissed: user ⋮-close on record → no refresh resurrection
      const pref = dockPref(key);
      if (pref && isSidebarDockState(`docked:${pref}`) && presented(key) === "closed") {
        present(key, "open", { auto: true });
      }
    }
  }

  /** DockStack container (consumed by session-manager SidebarContentDock).
   *  props: { blocks: DockBlockDef[]; dockSlot?: string; slotExtra?: Record<string,unknown>;
   *          autoDock?: boolean; filler?: () => unknown }
   *  filler (app-center): fills the blank area when all blocks are collapsed; zero-render when any
   *  block is expanded or the filler is absent. */
  function DockStack(props: { blocks?: DockBlockDef[]; dockSlot?: string; slotExtra?: Record<string, unknown>; autoDock?: boolean; staticShell?: any; filler?: () => unknown; itemMetaOverrides?: Record<string, { priority?: number; align?: BlockAlign }> }) {
    const autoDockedRef = useRef(new Set<string>());
    const cellElsRef = useRef<Record<string, HTMLElement | null>>({});
    const dragRef = useRef<any>(null);
    const [dragging, setDragging] = useState<boolean>(false);
    const blocks = props.blocks ?? [];
    const dockSlot = props.dockSlot ?? "sidebarExplorerDock";
    useEffect(() => { ensureSashStyle(); }, []);
    useEffect(() => { migrateLegacyCollapseKeys(); }, []);
    // dockable blocks = slot items (render-less static entries kept; meta.priority feeds the order).
    // Only items currently docked in the sidebar family are included (gate semantics): closed/floating/
    // right-panel panels leave no 0-height holes and don't pollute neighbor ordering.
    const rawItems = (ctx.useSlotItems as (slot: string) => any[])?.(dockSlot) ?? [];
    const items = rawItems.filter((it: any) => typeof it?.render === "function" || it?.static === true);
    const [, bumpPresent] = useState(0);
    useEffect(() => {
      const onPresent = (e: Event) => {
        const key = (e as CustomEvent<{ key?: string }>).detail?.key;
        if (!key || isSidebarDockState(presented(key)) || presented(key) === "closed") bumpPresent((v) => v + 1);
      };
      window.addEventListener(CHANGE_EVENT, onPresent);
      return () => window.removeEventListener(CHANGE_EVENT, onPresent);
    }, []);
    const dockedItems = items.filter((it: any) => isSidebarDockState(presented(String(it.id))));
    useEffect(() => {
      if (props.autoDock) autoDockSidebarOnce(items, autoDockedRef.current);
    }, [props.autoDock, items, autoDockedRef]);
    const order = useDockOrderCtx();
    const weights = useDockWeightsCtx();
    const active = useDockActiveCtx();
    // Manifest static entries (lazy extensions before materialization) lose dock metadata: the
    // host's static-item whitelist keeps label/title/icon only (no align/priority). The
    // orchestrator can pin them through itemMetaOverrides (e.g. Tasks must stay top-aligned
    // before its lazy bundle materializes so it shares the top group with Projects from frame 1).
    const overrideOf = (it: any): { priority?: number; align?: BlockAlign } => props.itemMetaOverrides?.[String(it.id)] ?? {};
    const metaPriority = (it: any): number => {
      const ov = overrideOf(it);
      if (typeof ov.priority === "number") return ov.priority;
      return typeof it.meta?.priority === "number" ? it.meta.priority : DOCK_DEFAULT_PRIORITY;
    };
    const metaAlign = (it: any): BlockAlign => {
      const ov = overrideOf(it);
      if (ov.align === "top" || ov.align === "bottom") return ov.align;
      return it.meta?.align === "top" ? "top" : "bottom";
    };

    // Move up/down + drag landing: the full stack key set = resident keys + docked composite ids.
    useEffect(() => {
      // Real effective order (with priority) + align tags: moves only act inside the same align group
      // (group boundary = hard sort border; cross-group moves are no-ops).
      const stackEntries = () => {
        const entries: Array<{ key: string; priority?: number; align?: BlockAlign }> = [
          ...blocks.map((b) => ({ key: b.key, priority: b.priority, align: (b.align ?? "top") as BlockAlign })),
          ...dockedItems.map((it: any) => ({ key: String(it.id), priority: metaPriority(it), align: metaAlign(it) })),
        ];
        return effectiveBlockOrder(entries, readDockOrder());
      };
      const alignOf = (list: Array<{ key: string; align?: BlockAlign }>, key: string) => list.find((e2) => e2.key === key)?.align ?? "top";
      const onMove = (e: Event) => {
        const d = (e as CustomEvent<{ key: string; delta: number }>).detail;
        if (!d || typeof d.key !== "string" || !d.delta) return;
        const list = stackEntries();
        const idx = list.findIndex((e2) => e2.key === d.key);
        const neighbor = idx >= 0 ? list[idx + d.delta] : undefined;
        if (!neighbor) return;
        if (alignOf(list, d.key) !== (neighbor.align ?? "top")) return; // group boundary clamp
        moveBlockKey(d.key, d.delta, list.map((e2) => e2.key));
      };
      const onDrop = (e: Event) => {
        const d = (e as CustomEvent<{ key: string; target: string; before: boolean }>).detail;
        if (!d || typeof d.key !== "string" || typeof d.target !== "string") return;
        const list = stackEntries();
        if (alignOf(list, d.key) !== alignOf(list, d.target)) return; // group boundary clamp
        moveBlockTo(d.key, d.target, list.map((e2) => e2.key), d.before !== false);
      };
      window.addEventListener(SIDEBAR_MOVE_EVENT, onMove);
      window.addEventListener(SIDEBAR_DROP_EVENT, onDrop);
      return () => {
        window.removeEventListener(SIDEBAR_MOVE_EVENT, onMove);
        window.removeEventListener(SIDEBAR_DROP_EVENT, onDrop);
      };
    }, [blocks, dockedItems, order]);
    const entries: DockBlockDef[] = [
      ...blocks.map((b) => ({ ...b, align: (b.align ?? "top") as BlockAlign })),
      ...dockedItems.map((it: any): DockItemDef => ({
        key: String(it.id),
        title: ((typeof (ctx as any).translateItemText === "function" && /^i18n:/.test(String(it.meta?.title ?? "")))
          ? (ctx as any).translateItemText(it.extId, String(it.meta?.title))
          : (it.meta?.title as string)) ?? String(it.id),
        priority: metaPriority(it),
        // Align group (v4): dockable default bottom; meta.align="top" marks a core block.
        align: metaAlign(it),
        fill: false,
        maxHeightPct: typeof it.meta?.maxHeightPct === "number" ? it.meta.maxHeightPct : 45,
        render: () => null, // rendering goes through StackCell's dockItem branch (placeholder)
        __dockItemId: String(it.id),
        ...(it.static === true ? { __staticItem: it } : {}),
      })),
    ];
    const ordered = effectiveBlockOrder(entries, order);
    // Align grouping (v4): within-group effective order; group boundary = hard sort border.
    // v6 layout: all blocks expand in place; top group and bottom group each keep at most one
    // expanded pane and can coexist; spacer only while everything is collapsed.
    const { top, bottom } = splitBlockAlign(ordered, "top");
    // Collapse state awareness: collapse events / cross-tab sync trigger a re-render.
    const [, bumpCollapsed] = useState(0);
    useEffect(() => {
      const sync = () => bumpCollapsed((v) => v + 1);
      window.addEventListener(SIDEBAR_COLLAPSE_EVENT, sync);
      window.addEventListener("storage", sync);
      return () => { window.removeEventListener(SIDEBAR_COLLAPSE_EVENT, sync); window.removeEventListener("storage", sync); };
    }, []);
    // Group-scoped accordion (2026-12-25 ruling): expanding a block collapses the other expanded
    // blocks in the SAME align group (top Tasks ↔ Projects; bottom folders / other docks), never the
    // other group; the expanded key is remembered as that group's last active block.
    useEffect(() => {
      const onCollapse = (e: Event) => {
        const d = (e as CustomEvent<{ key?: string; collapsed?: boolean }>).detail;
        if (!d || typeof d.key !== "string" || d.collapsed) return;
        const target = ordered.find((b) => b.key === d.key);
        if (!target) return;
        const targets = collapseTargetsOnExpand(ordered, d.key, readBlockCollapsed);
        for (const k of targets) writeBlockCollapsed(k, true);
        const group: "top" | "bottom" = (target.align ?? "top") === "bottom" ? "bottom" : "top";
        const cur = readDockActive();
        if (cur[group] !== d.key) writeDockActive({ ...cur, [group]: d.key });
      };
      window.addEventListener(SIDEBAR_COLLAPSE_EVENT, onCollapse);
      return () => window.removeEventListener(SIDEBAR_COLLAPSE_EVENT, onCollapse);
    }, [ordered]);
    // Group invariant enforcement: at most one expanded block per align group, run after every
    // render so docked-set changes or cross-tab collapse records cannot leave two expanded blocks
    // in one group. Top group keeps projects when it is expanded (projects starts expanded on every
    // page load); otherwise the last-active block or the first in effective order wins. Bottom
    // group prefers the last-active block, then the first in effective order. When a group ends up
    // with a single expanded block it is recorded as that group's active key.
    useEffect(() => {
      for (const group of ["top", "bottom"] as const) {
        const list = group === "top" ? top : bottom;
        if (!list.length) continue;
        const expandedList = list.filter((b) => !readBlockCollapsed(b.key));
        if (!expandedList.length) continue;
        const activeMap = readDockActive();
        if (expandedList.length > 1) {
          let keep: DockBlockDef | undefined;
          if (group === "top") keep = expandedList.find((b) => b.key === "projects");
          if (!keep && activeMap[group]) keep = expandedList.find((b) => b.key === activeMap[group]);
          if (!keep) keep = expandedList[0];
          for (const b of expandedList) if (b.key !== keep.key) writeBlockCollapsed(b.key, true);
          if (activeMap[group] !== keep.key) writeDockActive({ ...activeMap, [group]: keep.key });
        } else if (activeMap[group] !== expandedList[0].key) {
          writeDockActive({ ...activeMap, [group]: expandedList[0].key });
        }
      }
    }, [ordered]);

    const weightOf = (key: string): number => normalizeDockWeight(weights[key]);
    const pickPreferred = (list: DockBlockDef[], activeKey?: string): string => {
      if (activeKey && list.some((b) => b.key === activeKey)) return activeKey;
      return list.length ? list[0].key : "";
    };

    const topExpanded = top.find((b) => !readBlockCollapsed(b.key)) || null;
    const bottomExpanded = bottom.find((b) => !readBlockCollapsed(b.key)) || null;
    const anyExpanded = !!(topExpanded || bottomExpanded);
    // CSS flex-grow sums below 1 only consume that fraction of the free space — so normalize the
    // weights across the currently expanded panes before handing them to flex (single pane = 1,
    // filling the whole remaining stack; the bottom headers stay stacked at the bottom edge).
    const expandedBlocks = ordered.filter((b) => !readBlockCollapsed(b.key));
    const expandedWeightSum = expandedBlocks.reduce((sum, b) => sum + weightOf(b.key), 0);
    const growOf = (key: string): number => {
      const w = weightOf(key);
      return expandedWeightSum > 0 ? w / expandedWeightSum : 1;
    };

    /* ── boundary sash (top group ↔ bottom group) ── */
    const endSashDrag = () => {
      const drag = dragRef.current;
      if (!drag) return;
      dragRef.current = null;
      try { drag.cleanup?.(); } catch { /* ignore */ }
      try { if (drag.sashEl?.releasePointerCapture && drag.pointerId !== undefined) drag.sashEl.releasePointerCapture(drag.pointerId); } catch { /* ignore */ }
      try { document.body.removeAttribute("data-ext-dock-sashing"); } catch { /* ignore */ }
      setDragging(false);
    };

    const onSashPointerDown = (e: any) => {
      if (!e || (typeof e.button === "number" && e.button !== 0)) return;
      const topExp = top.find((b) => !readBlockCollapsed(b.key));
      const bottomExp = bottom.find((b) => !readBlockCollapsed(b.key));
      if (!topExp && !bottomExp) return;
      const activeMap = readDockActive();
      const topKey = topExp ? topExp.key : pickPreferred(top, activeMap.top);
      const bottomKey = bottomExp ? bottomExp.key : pickPreferred(bottom, activeMap.bottom);
      if (!topKey || !bottomKey) return;
      const topEl = cellElsRef.current[topKey];
      const bottomEl = cellElsRef.current[bottomKey];
      // A collapsed side still occupies its header box (~29px); include it so the two box heights
      // sum to the same total before/after the side expands (desired px == resulting px).
      const topH = topEl ? topEl.getBoundingClientRect().height : (topExp ? DOCK_PANE_MIN_HEIGHT_PX : DOCK_PANE_MIN_HEIGHT_PX - 120);
      const bottomH = bottomEl ? bottomEl.getBoundingClientRect().height : (bottomExp ? DOCK_PANE_MIN_HEIGHT_PX : DOCK_PANE_MIN_HEIGHT_PX - 120);
      if (!(topH + bottomH > 0)) return;
      try { e.preventDefault?.(); } catch { /* ignore */ }
      const sashEl = e.currentTarget;
      try { sashEl?.setPointerCapture?.(e.pointerId); } catch { /* ignore */ }
      const drag = {
        pointerId: e.pointerId,
        startY: typeof e.clientY === "number" ? e.clientY : 0,
        topKey, bottomKey,
        topOn: !!topExp, bottomOn: !!bottomExp,
        startTopPx: topH, startBottomPx: bottomH,
        sashEl,
        cleanup: null as null | (() => void),
      };
      const apply = (ev: any) => {
        const cur = dragRef.current;
        if (!cur || cur.pointerId !== drag.pointerId) return;
        const y = typeof ev.clientY === "number" ? ev.clientY : cur.startY;
        const dy = y - cur.startY;
        const prevTopOn = cur.topOn;
        const prevBottomOn = cur.bottomOn;
        const res = resolveSashDrag({
          topKey: cur.topKey, bottomKey: cur.bottomKey,
          topOn: cur.topOn, bottomOn: cur.bottomOn,
          startTopPx: cur.startTopPx, startBottomPx: cur.startBottomPx,
        }, dy);
        cur.topOn = res.topOn;
        cur.bottomOn = res.bottomOn;
        // Expand/collapse through the shared source (collapse records + events).
        if (res.topOn !== prevTopOn) {
          writeBlockCollapsed(cur.topKey, !res.topOn);
          if (res.topOn) {
            const a = readDockActive();
            if (a.top !== cur.topKey) writeDockActive({ ...a, top: cur.topKey });
          }
        }
        if (res.bottomOn !== prevBottomOn) {
          writeBlockCollapsed(cur.bottomKey, !res.bottomOn);
          if (res.bottomOn) {
            const a = readDockActive();
            if (a.bottom !== cur.bottomKey) writeDockActive({ ...a, bottom: cur.bottomKey });
          }
        }
        if (res.weights) {
          const w = readDockWeights();
          w[res.weights.topKey] = res.weights.topWeight;
          w[res.weights.bottomKey] = res.weights.bottomWeight;
          writeDockWeights(w);
        }
      };
      const onMove = (ev: any) => { if (ev && ev.pointerId === drag.pointerId) apply(ev); };
      const onUp = (ev: any) => { if (!ev || ev.pointerId === undefined || ev.pointerId === drag.pointerId) endSashDrag(); };
      window.addEventListener("pointermove", onMove);
      window.addEventListener("pointerup", onUp);
      window.addEventListener("pointercancel", onUp);
      drag.cleanup = () => {
        window.removeEventListener("pointermove", onMove);
        window.removeEventListener("pointerup", onUp);
        window.removeEventListener("pointercancel", onUp);
      };
      dragRef.current = drag;
      try { document.body.setAttribute("data-ext-dock-sashing", "1"); } catch { /* ignore */ }
      setDragging(true);
    };

    const onSashDoubleClick = (e: any) => {
      try { e?.preventDefault?.(); } catch { /* ignore */ }
      const topExp = top.find((b) => !readBlockCollapsed(b.key));
      const bottomExp = bottom.find((b) => !readBlockCollapsed(b.key));
      if (!topExp && !bottomExp) return;
      const activeMap = readDockActive();
      const topKey = topExp ? topExp.key : pickPreferred(top, activeMap.top);
      const bottomKey = bottomExp ? bottomExp.key : pickPreferred(bottom, activeMap.bottom);
      if (!topKey || !bottomKey) return;
      const w = readDockWeights();
      if (topExp && bottomExp) {
        // Reset: the two expanded panes share their combined height equally.
        const [a, b] = equalizeDockWeights(weightOf(topKey), weightOf(bottomKey));
        w[topKey] = a; w[bottomKey] = b;
        writeDockWeights(w);
      } else {
        // Single-accordion state: reveal the other side with equal weights (0.5 / 0.5).
        w[topKey] = DOCK_DEFAULT_WEIGHT; w[bottomKey] = DOCK_DEFAULT_WEIGHT;
        writeDockWeights(w);
        if (!topExp) {
          writeBlockCollapsed(topKey, false);
          writeDockActive({ ...activeMap, top: topKey });
        } else {
          writeBlockCollapsed(bottomKey, false);
          writeDockActive({ ...activeMap, bottom: bottomKey });
        }
      }
    };

    const onSashKeyDown = (e: any) => {
      if (!e) return;
      const key = e.key;
      const topExp = top.find((b) => !readBlockCollapsed(b.key));
      const bottomExp = bottom.find((b) => !readBlockCollapsed(b.key));
      if (!topExp && !bottomExp) return;
      if (key === "Enter") { try { e.preventDefault?.(); } catch { /* ignore */ } onSashDoubleClick(e); return; }
      const isUp = key === "ArrowUp";
      const isDown = key === "ArrowDown";
      if (!isUp && !isDown && key !== "Home" && key !== "End") return;
      try { e.preventDefault?.(); } catch { /* ignore */ }
      const activeMap = readDockActive();
      const topKey = topExp ? topExp.key : pickPreferred(top, activeMap.top);
      const bottomKey = bottomExp ? bottomExp.key : pickPreferred(bottom, activeMap.bottom);
      if (!topKey || !bottomKey) return;
      if (topExp && bottomExp) {
        const topEl = cellElsRef.current[topExp.key];
        const bottomEl = cellElsRef.current[bottomExp.key];
        const hTop = topEl ? topEl.getBoundingClientRect().height : weightOf(topExp.key);
        const hBottom = bottomEl ? bottomEl.getBoundingClientRect().height : weightOf(bottomExp.key);
        const freePx = hTop + hBottom;
        const minPx = DOCK_PANE_MIN_HEIGHT_PX;
        if (!(freePx >= minPx * 2)) return;
        let nextTop: number;
        if (key === "Home") nextTop = minPx;
        else if (key === "End") nextTop = freePx - minPx;
        else nextTop = hTop + (isDown ? 20 : -20);
        nextTop = Math.max(minPx, Math.min(freePx - minPx, nextTop));
        const w = readDockWeights();
        w[topExp.key] = nextTop / freePx;
        w[bottomExp.key] = 1 - nextTop / freePx;
        writeDockWeights(w);
        return;
      }
      // Single-accordion state: Arrow toward revealing the collapsed side (Up reveals bottom while
      // top is open; Down reveals top while bottom is open), landing at ~SNAP_REVEAL_AT_PX.
      if (topExp && isUp) {
        const topEl = cellElsRef.current[topExp.key];
        const hTop = topEl ? topEl.getBoundingClientRect().height : 0;
        if (!(hTop >= DOCK_PANE_MIN_HEIGHT_PX * 2)) return;
        const bottomH = Math.max(DOCK_PANE_MIN_HEIGHT_PX, Math.min(SNAP_REVEAL_AT_PX, hTop - DOCK_PANE_MIN_HEIGHT_PX));
        const w = readDockWeights();
        w[topExp.key] = (hTop - bottomH) / hTop;
        w[bottomKey] = bottomH / hTop;
        writeDockWeights(w);
        writeBlockCollapsed(bottomKey, false);
        writeDockActive({ ...activeMap, bottom: bottomKey });
      } else if (bottomExp && isDown) {
        const bottomEl = cellElsRef.current[bottomExp.key];
        const hBottom = bottomEl ? bottomEl.getBoundingClientRect().height : 0;
        if (!(hBottom >= DOCK_PANE_MIN_HEIGHT_PX * 2)) return;
        const topH = Math.max(DOCK_PANE_MIN_HEIGHT_PX, Math.min(SNAP_REVEAL_AT_PX, hBottom - DOCK_PANE_MIN_HEIGHT_PX));
        const w = readDockWeights();
        w[topKey] = topH / hBottom;
        w[bottomExp.key] = (hBottom - topH) / hBottom;
        writeDockWeights(w);
        writeBlockCollapsed(topKey, false);
        writeDockActive({ ...activeMap, top: topKey });
      }
    };

    const ratioPct = topExpanded && bottomExpanded
      ? Math.round((weightOf(topExpanded.key) / (weightOf(topExpanded.key) + weightOf(bottomExpanded.key))) * 100)
      : (topExpanded ? 100 : 0);

    const cellFor = (b: DockBlockDef) => h(StackCell, {
      key: b.key,
      block: b,
      dockItemId: (b as DockItemDef).__dockItemId,
      staticItem: (b as DockItemDef).__staticItem,
      staticShell: props.staticShell,
      slotName: dockSlot,
      slotExtra: props.slotExtra,
      flexWeight: growOf(b.key),
      cellRef: (el: unknown) => {
        if (el) cellElsRef.current[b.key] = el as HTMLElement;
        else delete cellElsRef.current[b.key];
      },
    });

    const children: unknown[] = [];
    top.forEach((b) => children.push(cellFor(b)));
    if (!anyExpanded) {
      // Blank area (alignment semantics): only when everything is collapsed; filler (app-center)
      // renders inside on demand.
      children.push(h("div",
        {
          key: "dock-spacer",
          "data-ext-float-dock-stack-spacer": "1",
          style: { flex: "1 1 0", minHeight: 0, display: "flex", flexDirection: "column", overflow: "hidden" },
        },
        typeof props.filler === "function" ? props.filler() : null));
    } else if (top.length && bottom.length) {
      // Boundary sash between the top and bottom groups; draggable whenever at least one side is
      // expanded (snap-to-collapse keeps it available in the single-accordion state).
      children.push(h("div", {
        key: "dock-boundary-sash",
        "data-ext-dock-sash": "1",
        "data-active": "1",
        "data-dragging": dragging ? "1" : undefined,
        role: "separator",
        "aria-orientation": "horizontal",
        "aria-label": dockWord("resizeSections"),
        "aria-valuemin": 0,
        "aria-valuemax": 100,
        "aria-valuenow": ratioPct,
        tabIndex: 0,
        title: dockWord("resizeHint"),
        style: { flex: "0 0 1px", height: 1, width: "100%", background: "var(--border, #333)", position: "relative", zIndex: 5, touchAction: "none" },
        onPointerDown: onSashPointerDown,
        onDoubleClick: onSashDoubleClick,
        onKeyDown: onSashKeyDown,
      }));
    }
    bottom.forEach((b) => children.push(cellFor(b)));

    return h("div",
      {
        "data-ext-float-dock-stack": "1",
        // Drag-in drop marker (drag-drop-unify §3.2): wildcard for aiti-float's snap resolution.
        "data-ext-float-dock-zone": "sidebar",
        style: { display: "flex", flexDirection: "column", flex: "1 1 auto", minHeight: 0, overflowY: "auto", overflowX: "hidden", overscrollBehavior: "contain" },
      },
      ...children);
  }

  return {
    /** Container component (used inside the ctx.h element tree: h(api.DockStack, { blocks, dockSlot })). */
    DockStack,
    /** Version (consumer downgrade check): 3 = group-scoped accordion + in-place panes + min-height/
     *  overflow scroll + boundary sash with snap-to-collapse (2 = filler prop). */
    version: 3,
  };
}
