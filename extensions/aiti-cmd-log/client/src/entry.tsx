/**
 * aiti-cmd-log · client entry (JSX + TS, vite lib build).
 *
 * register(ctx) wiring:
 *   - sidebar dock face (item id "panel") on the ext-float-dock system: unified
 *     DockBody chrome, user-movable between the left sidebar / right panel /
 *     float (⇱/⋮ zone menus), maximize + small-screen fullscreen on the follow
 *     window via data-ext-float (aiti-float injects them);
 *   - auto-dock once the aiti-float present state machine is live (collapsed by
 *     default; a user ⋮-close is respected after refresh — re-open via the
 *     dock menu); ui.clientImmediately=true keeps this bundle eager for that;
 *   - dialogs slot hosts the per-command full-log follow window, opened through
 *     the aiti-cmd-log.openFullLog client service (aiti-cmd's running rows
 *     carry the open button only while the service is present).
 *
 * Build: node tools/build-client.mjs   Deploy: node tools/deploy.mjs
 */
import { __setCtx } from "./host-shim";
import {
  declareDockZones, isSidebarDockState, seedDockDefault, sidebarZoneOf,
  present, presentState, writeBlockCollapsed,
} from "@aiti-ai/ext-shared/ext-float-dock";
import { CmdLogDockFace, FullLogWindowSlot, winOpen, CL_KEY, CL_ZONE, tr } from "./cmdlog-app";

const FULLLOG_SERVICE = "aiti-cmd-log.openFullLog";

export default function register(ctx: Record<string, any>) {
  // Must run before any JSX component renders (host-shim holds ctx module-level).
  __setCtx(ctx);

  // Dock identity: zones + default dock position only. The panel NEVER shows by
  // itself — the user opens it via the app center card, the composer entry or
  // the toolbar toggle (all funnel into openDock()/toggleDock() below).
  declareDockZones(CL_KEY, [CL_ZONE, "right-panel"], CL_ZONE);
  seedDockDefault(CL_KEY, CL_ZONE);

  /** Explicit open: docks the panel expanded (clears collapse/dismissed records). */
  function openDock(): void {
    try {
      writeBlockCollapsed(CL_KEY, false);
      present(CL_KEY, `dock:${CL_ZONE}`);
    } catch { /* ignore */ }
  }
  /** Toggle: docked/float → close; closed → open expanded. */
  function toggleDock(): void {
    try {
      const st = presentState(CL_KEY);
      if (isSidebarDockState(st) || st.startsWith("float")) present(CL_KEY, "close");
      else openDock();
    } catch { /* ignore */ }
  }

  // Dock face takes over the manifest static slot (same item id "panel").
  ctx.registerItems?.("sidebarExplorerDock", [{
    id: "panel",
    render: CmdLogDockFace,
    meta: { title: tr("cl.dock.title", "Command log"), icon: "icons/log.svg", priority: 6 },
  }]);

  // Toolbar TOGGLE: docked/float → close (visible feedback either way); closed →
  // dock (explicit present clears the dismissed record). Also makes the extension
  // a bar-capable app-center entry.
  ctx.registerItems?.("toolbar", [{
    id: "aiti-cmd-log-open",
    meta: {
      label: tr("cl.toolbar.label", "Command log"),
      title: tr("cl.toolbar.title", "Command log"),
      // ExtItemIcon contract: {svg} / emoji / ".svg" asset path — {url} is NOT
      // supported by the toolbar button renderer (silent no-icon/no-render).
      icon: "icons/log.svg",
      onClick: toggleDock,
      // Pin into the always-visible cluster: without an order the button sorts by
      // manifest (alphabetical) order and lands deep in the ⋯ More overflow.
      order: 1,
    },
  }]);

  // Follow window lives here; aiti-cmd's running rows open it through this
  // service (their button does not exist without it).
  ctx.registerItems?.("dialogs", [{ id: "aiti-cmd-log-fulllog", render: FullLogWindowSlot }]);
  const unregisterSvc = ctx.registerExtService?.(FULLLOG_SERVICE, { open: winOpen });

  // Composer tools row (desktop icon row under the input; mobile ＋ sheet) — the
  // chat-composer entry point alongside the toolbar toggle and the app center card.
  ctx.registerItems?.("composerTools", [{
    id: "aiti-cmd-log-entry",
    render: ComposerEntry,
    meta: { label: tr("cl.toolbar.label", "Command log"), title: tr("cl.toolbar.title", "Command log") },
  }]);

  return () => { try { unregisterSvc?.(); } catch { /* ignore */ } };
}
