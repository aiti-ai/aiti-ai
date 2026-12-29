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
import { declareDockZones, seedDockDefault, sidebarZoneOf } from "@aiti-ai/ext-shared/ext-float-dock";
import { CmdLogDockFace, ComposerEntry, FullLogDockFace, FullLogWindowSlot, BashLogActions, TimingWindowSlot, timingOpen, winOpen, toggleDock, CL_KEY, CL_ZONE, FL_KEY, FL_ZONE, tr } from "./cmdlog-app";

const FULLLOG_SERVICE = "aiti-cmd-log.openFullLog";
const TIMING_SERVICE = "aiti-cmd-log.openTiming";

export default function register(ctx: Record<string, any>) {
  // Must run before any JSX component renders (host-shim holds ctx module-level).
  __setCtx(ctx);

  // Dock identity: zones + default dock position only. The panel NEVER shows by
  // itself — the user opens it via the app center card, the composer entry or
  // the toolbar toggle (all funnel into openDock()/toggleDock() below).
  declareDockZones(CL_KEY, [CL_ZONE, "right-panel"], CL_ZONE);
  seedDockDefault(CL_KEY, CL_ZONE);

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
      onClick: () => toggleDock(),
      // Pin into the always-visible cluster: without an order the button sorts by
      // manifest (alphabetical) order and lands deep in the ⋯ More overflow.
      order: 1,
    },
  }]);

  // Follow window lives here; aiti-cmd's running rows open it through this
  // service (their button does not exist without it). Two faces: the floating
  // window (dialogs) and, once docked with its ⇱ button, a right-panel tab.
  ctx.registerItems?.("dialogs", [
    { id: "aiti-cmd-log-fulllog", render: FullLogWindowSlot },
    { id: "aiti-cmd-log-timing", render: TimingWindowSlot },
  ]);
  declareDockZones(FL_KEY, [FL_ZONE], FL_ZONE);
  seedDockDefault(FL_KEY, FL_ZONE);
  ctx.registerItems?.("rightFileDock", [{ id: "fulllog", render: FullLogDockFace, meta: { title: tr("cl.win.title", "Full log") } }]);
  ctx.registerItems?.("composerTools", [{ id: "aiti-cmd-log-entry", render: ComposerEntry, meta: { label: tr("cl.toolbar.label", "Command log"), title: tr("cl.toolbar.title", "Command log"), onClick: () => toggleDock() } }]);
  // Chat tool-call action row: Log / download / estimate (this extension's own
  // client renders them; the host only opens the generic slot).
  ctx.registerItems?.("toolCallActions", [{ id: "bash-log-actions", render: BashLogActions }]);
  const unregisterSvc = ctx.registerExtService?.(FULLLOG_SERVICE, { open: winOpen });
  const unregisterTiming = ctx.registerExtService?.(TIMING_SERVICE, { open: timingOpen });

  return () => {
    try { unregisterSvc?.(); } catch { /* ignore */ }
    try { unregisterTiming?.(); } catch { /* ignore */ }
  };
}
