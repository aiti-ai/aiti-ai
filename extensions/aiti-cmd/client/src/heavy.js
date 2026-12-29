/**
 * aiti-cmd client · heavy UI chunk (three dialog apps + terminal views + xterm).
 *
 * Loaded on demand by the thin entry (index.js) on first real interaction:
 * opening a dialog app, expanding a command detail card, or showing a workspace
 * terminal tab. Keeps xterm.js and the app surfaces out of the initial page bundle.
 */
import { createUseStore } from "./state.js";
import { createWindow } from "./window.js";
import { createTerminalView } from "./views/terminal-view.js";
import { createPiCommandView } from "./views/pi-command-view.js";
import { createSessionInfoView } from "./views/session-info.js";
import { createCommandDetail } from "./views/command-detail.js";
import { createTabs } from "./views/workspace-terminal.js";
import { createFavoritesApp } from "./apps/favorites.js";
import { createRunningApp } from "./apps/running.js";
import { createTerminalApp } from "./apps/terminal.js";

export function createHeavy(kit, store) {
  const useStore = createUseStore(kit, store);
  const { CmdWindow } = createWindow(kit, store);

  const TerminalView = createTerminalView(kit);
  const PiCommandView = createPiCommandView(kit);
  const SessionInfoView = createSessionInfoView(kit);
  const tabs = createTabs(kit, store, { TerminalView });
  const CommandDetailPanel = createCommandDetail(kit, store, { useStore });

  const FavoritesApp = createFavoritesApp(kit, store, { CmdWindow, useStore, SANDBOX: kit.SANDBOX });
  const RunningApp = createRunningApp(kit, store, { CmdWindow, PiCommandView, SessionInfoView, tabs, useStore, SOURCE_LABEL: kit.SOURCE_LABEL });
  const TerminalApp = createTerminalApp(kit, store, { CmdWindow, TerminalView, tabs, useStore });

  return {
    FavoritesApp,
    RunningApp,
    TerminalApp,
    CommandDetailPanel,
    WorkspaceTerminalHost: tabs.WorkspaceTerminalHost,
  };
}
