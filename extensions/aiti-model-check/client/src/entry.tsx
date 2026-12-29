/**
 * aiti-model-check · client entry (thin eager shell).
 *
 * Eager responsibilities (small):
 *   - page-level recover notifications (mc:recover topic listener);
 *   - static toolbar / dock / dialog registration and the open entry points;
 *   - lazy React component facades exposed via window + ext service so the model
 *     wizard's embedded "check" tab can render the panel after ensureMaterialized.
 * Heavy panel UI lives in model-check-app.tsx and loads on demand (first open / embed).
 */
import { useEffect, useState } from "react";
import { __setCtx } from "./host-shim";
import { declareDockZones, sidebarZoneOf, usePresent, isSidebarDockState, openFloat } from "@aiti-ai/ext-shared/ext-float-dock";
import { dockIconDecl } from "@aiti-ai/ext-shared/dock-icons";
import { MC_KEY } from "./mc-shared";
import { initRecoverWatcher } from "./recover-watcher";

let ctxRef: Record<string, any> | null = null;
let heavyPromise: Promise<any> | null = null;

function loadHeavy(): Promise<any> {
  if (!heavyPromise) {
    heavyPromise = import("./model-check-app").then((m) => {
      try { if (ctxRef) m.setMcCtx(ctxRef); } catch { /* ignore */ }
      return m;
    });
  }
  return heavyPromise;
}

function openModelCheck() {
  try { openFloat(MC_KEY); } catch { /* ignore */ }
}

/** Lazy App facade: same props as the heavy App; loads the chunk on first render. */
function LazyCheckApp(props: Record<string, any>) {
  const [Comp, setComp] = useState<null | ((p: Record<string, any>) => any)>(null);
  useEffect(() => {
    let alive = true;
    loadHeavy().then((m) => { if (alive) setComp(() => m.App); }).catch(() => { /* chunk load failed */ });
    return () => { alive = false; };
  }, []);
  return Comp ? <Comp {...props} /> : null;
}

/** Floating pages dialog: load the chunk on first open, then keep it mounted so its
 *  global/service registrations stay alive after close. */
function LazyFloatDialog() {
  const st = usePresent(MC_KEY);
  const [Comp, setComp] = useState<null | (() => any)>(null);
  useEffect(() => {
    if (st === "closed" || Comp) return;
    let alive = true;
    loadHeavy().then((m) => { if (alive) setComp(() => m.ModelDialog); }).catch(() => { /* chunk load failed */ });
    return () => { alive = false; };
  }, [st, Comp]);
  return Comp ? <Comp /> : null;
}

function LazyDockFace() {
  const st = usePresent(MC_KEY);
  const open = isSidebarDockState(st);
  const [Comp, setComp] = useState<null | (() => any)>(null);
  useEffect(() => {
    if (!open || Comp) return;
    let alive = true;
    loadHeavy().then((m) => { if (alive) setComp(() => m.ModelCheckDockFace); }).catch(() => { /* chunk load failed */ });
    return () => { alive = false; };
  }, [open, Comp]);
  return Comp ? <Comp /> : null;
}

function LazyRightFace() {
  const st = usePresent(MC_KEY);
  const open = st === "docked:right-panel";
  const [Comp, setComp] = useState<null | (() => any)>(null);
  useEffect(() => {
    if (!open || Comp) return;
    let alive = true;
    loadHeavy().then((m) => { if (alive) setComp(() => m.ModelCheckDockRight); }).catch(() => { /* chunk load failed */ });
    return () => { alive = false; };
  }, [open, Comp]);
  return Comp ? <Comp /> : null;
}

export default function register(ctx: Record<string, any>) {
  __setCtx(ctx);
  ctxRef = ctx;

  // Global open hook (thin entry provides it before the heavy chunk loads).
  try { window.__aitiModelCheckOpen = () => openModelCheck(); } catch { /* ignore */ }

  ctx.registerItems?.("pages", [{
    id: "aiti-model-check-dialog",
    render: LazyFloatDialog,
    meta: { open: () => openModelCheck() },
  }]);
  // zones full set (v3.1): Dock tab menu reads this before faces mount.
  declareDockZones(MC_KEY, [sidebarZoneOf(MC_KEY), "right-panel"], sidebarZoneOf(MC_KEY));
  ctx.registerItems?.("rightFileDock", [{ id: "panel", render: LazyRightFace, meta: { title: "i18n:it.panel.title", icon: dockIconDecl("shield-check") } }]);
  ctx.registerItems?.("sidebarExplorerDock", [{ id: "panel", render: LazyDockFace, meta: { title: "i18n:it.model-check.title", priority: 3 } }]);
  // Toolbar button: declarative registration; host feature store gates visibility.
  ctx.registerItems?.("toolbar", [{
    id: "aiti-model-check-open",
    feature: "behavior.showToolbar",
    meta: {
      label: "i18n:it.model-check.label",
      title: "i18n:it.model-check.title",
      icon: "icons/radio.svg",
      onClick: () => openModelCheck(),
      open: () => openModelCheck(),
    },
  }]);

  // Page-level recover notifications must stay active on every page load.
  try { initRecoverWatcher(); } catch { /* noop */ }

  // Embedded App export for the model wizard's "check" tab (lazy facade).
  try { window.__aitiModelCheckApp = LazyCheckApp as any; } catch { /* ignore */ }
  try { ctx.registerExtService?.("aiti-model-check.app", LazyCheckApp); } catch { /* old host */ }
  try { console.log("[aiti-model-check] thin entry mounted (recover watcher eager; panel chunk lazy)"); } catch { /* ignore */ }
}
