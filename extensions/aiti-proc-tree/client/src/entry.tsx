/**
 * aiti-proc-tree · client entry (JSX + TypeScript, vite lib build).
 *
 * register(ctx) wiring:
 *   - sidebar dock face (item id "panel"), auto-docked like the Tasks block;
 *   - toolbar button (re-open after a user close);
 *   - pages slot floating panel (data-ext-float contract).
 *
 * Build: node tools/build-client.mjs   Deploy: node tools/deploy.mjs
 */
import { __setCtx, useEffect, useState, t } from "./host-shim";
import {
  present, presentState, onPresentChange, sidebarZoneOf, seedDockDefault, seedBlockCollapsedDefault,
  declareDockZones, readBlockDismissed, FLOAT_INSTALLED_EVENT,
  usePresent, useBlockCollapsed, DockBody, isSidebarDockState, useDockHeaderStateOf, type DockHeaderAction,
} from "@aiti-ai/ext-shared/ext-float-dock";
import { PT_KEY, ptIconUrl } from "./proc-tree-shared";
import { PID_FILTER_EVENT, type OpenPidService } from "./proc-focus";

/** Sidebar dock face: thin DockBody shell; the tree implementation (heavy app chunk)
 *  loads on demand only while the block is expanded, so the collapsed default costs
 *  nothing beyond this wrapper. */
function ProcTreeDockFace() {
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
      <LazyDockSummary enabled={!collapsed} onOpenFloat={() => { try { present(PT_KEY, "float"); } catch { /* ignore */ } }} />
    </DockBody>
  );
}

function LazyDockSummary(props: { enabled: boolean; onOpenFloat: () => void }) {
  const [Comp, setComp] = useState<null | ((p: { enabled: boolean; onOpenFloat: () => void }) => any)>(null);
  useEffect(() => {
    if (!props.enabled || Comp) return;
    let alive = true;
    import("./app").then((m) => { if (alive) setComp(() => m.DockSummary); }).catch(() => { /* chunk load failed */ });
    return () => { alive = false; };
  }, [props.enabled, Comp]);
  if (!props.enabled || !Comp) return null;
  return <Comp {...props} />;
}

function OpenFloatIcon() {
  return (
    <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M15 3h6v6" /><path d="M10 14 21 3" /><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6" />
    </svg>
  );
}

/** Floating panel shell: data-ext-float contract stays in the eager entry so aiti-float
 *  sees the element immediately on present(); the heavy body loads on demand. */
function ProcTreePage() {
  const st = usePresent(PT_KEY);
  const [Comp, setComp] = useState<null | (() => any)>(null);
  useEffect(() => {
    if (st !== "floating" || Comp) return;
    let alive = true;
    import("./app").then((m) => { if (alive) setComp(() => m.ProcTreePageInner); }).catch(() => { /* chunk load failed */ });
    return () => { alive = false; };
  }, [st, Comp]);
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
      {Comp ? <Comp /> : null}
    </div>
  );
}

const DOCK_STACK_SERVICE = "aiti-float.dockstack";

function initDock() {
  const zone = sidebarZoneOf(PT_KEY);
  declareDockZones(PT_KEY, [zone], zone);
  seedDockDefault(PT_KEY, zone);
  seedBlockCollapsedDefault(PT_KEY, true);
}

export default function register(ctx: Record<string, any>) {
  __setCtx(ctx);
  initDock();

  // Restore-default-presence dock: once per mount, after the aiti-float state
  // machine is live. A user ⋮-close is remembered (dismissed) and respected.
  let docked = false;
  const dockNow = () => {
    if (docked || readBlockDismissed(PT_KEY)) return;
    docked = true;
    try { present(PT_KEY, `dock:${sidebarZoneOf(PT_KEY)}`, { auto: true }); } catch { /* ignore */ }
  };
  if (ctx.getExtService?.(DOCK_STACK_SERVICE)) dockNow();
  else {
    window.addEventListener(FLOAT_INSTALLED_EVENT, dockNow, { once: true });
    if (typeof ctx.onExtServiceChange === "function") {
      ctx.onExtServiceChange((key: string, phase: string) => {
        if (key === DOCK_STACK_SERVICE && phase === "up") dockNow();
      });
    }
  }

  // Real face takes over the manifest static slot (same item id "panel").
  ctx.registerItems?.("sidebarExplorerDock", [{
    id: "panel",
    render: ProcTreeDockFace,
    meta: { title: "i18n:pt.panel.label", icon: { url: ptIconUrl() }, priority: 5 },
  }]);

  // Floating panel (990x640, draggable/resizable by aiti-float; fullscreen on small screens).
  ctx.registerItems?.("pages", [{
    id: "aiti-proc-tree-page",
    render: ProcTreePage,
    meta: { label: "i18n:pt.panel.label" },
  }]);

  // Toolbar entry: explicit open (also clears the dismissed record).
  const openPanel = () => {
    try { present(PT_KEY, "float"); } catch { /* ignore */ }
  };
  ctx.registerItems?.("toolbar", [{
    id: "aiti-proc-tree-open",
    meta: {
      label: "i18n:pt.toolbar.label",
      title: "i18n:pt.toolbar.title",
      // ExtItemIcon contract: asset path string (no {url} for toolbar buttons).
      icon: "icons/process-tree.svg",
      onClick: openPanel,
      order: 2,
    },
  }]);

  // Kept for programmatic open (app center / other extensions may call it).
  if (typeof ctx.registerExtService === "function") {
    try { ctx.registerExtService("aiti-proc-tree.open", openPanel); } catch { /* old host */ }
    // Open + filter one pid (agent badge's PID row): the pid rides on the
    // service impl object (registry singleton — a panel mounting later reads
    // it) and on a window event for an already-mounted panel.
    try {
      const openPid = ((pid: number) => {
        const value = Number(pid);
        if (!Number.isFinite(value) || value <= 0) return;
        (openPid as OpenPidService).lastPid = value;
        try { present(PT_KEY, "float"); } catch { /* ignore */ }
        window.dispatchEvent(new CustomEvent(PID_FILTER_EVENT, { detail: value }));
      }) as OpenPidService;
      ctx.registerExtService("aiti-proc-tree.openPid", openPid);
    } catch { /* old host */ }
  }

  // Float roundtrip: the dock face's header button hands the block to the floating
  // panel; when that float is closed (✕) the docked block must come back — a
  // dock-resident block should not vanish because its expanded float was closed.
  // The last docked zone is remembered (init + every docked transition); only the
  // floating→closed path restores. Closing the dock block itself (⋮ close, prev
  // state docked) keeps the platform's dismiss semantics.
  // Subscription caveat: the present machine lives in aiti-float (window.__piweFloat);
  // it may install AFTER this register — a watcher subscribed before that lands in
  // the fallback store and never sees real transitions. Re-read + re-subscribe on
  // FLOAT_INSTALLED_EVENT (same rebind pattern as the header-store hooks).
  let prevPresent: string = "closed";
  let returnDock: string | null = null;
  let unsubPresent: (() => void) | null = null;
  const presentRoundtrip = (d: { key: string; state: string }) => {
    if (d.key !== PT_KEY) return;
    const prev = prevPresent;
    prevPresent = d.state;
    if (d.state.startsWith("docked:")) { returnDock = d.state.slice("docked:".length); return; }
    if (d.state === "closed" && prev === "floating" && returnDock) {
      const zone = returnDock;
      returnDock = null;
      try { present(PT_KEY, `dock:${zone}`); } catch { /* ignore */ }
      return;
    }
    if (d.state !== "floating") returnDock = null;
  };
  const rebindPresentWatcher = () => {
    try { if (unsubPresent) unsubPresent(); } catch { /* ignore */ }
    try { prevPresent = String(presentState(PT_KEY)); } catch { /* ignore */ }
    if (prevPresent.startsWith("docked:")) returnDock = prevPresent.slice("docked:".length);
    unsubPresent = onPresentChange(presentRoundtrip);
  };
  rebindPresentWatcher();
  window.addEventListener(FLOAT_INSTALLED_EVENT, rebindPresentWatcher);

  try { console.log("[aiti-proc-tree] client mounted (dock + floating panel)"); } catch { /* noop */ }
}
