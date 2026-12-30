"use client";

import { useState, useCallback, useRef, useEffect, useLayoutEffect, useMemo, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { useRouter, useSearchParams } from "next/navigation";
import { apiUrl, inAppPathname, withBasePath } from "@/lib/base-path";
import { isTuiOwnedAutoNameError, isTuiOwnedState } from "@/lib/session-owner";
import { sliceText } from "@/lib/text-cut.ts";
import { fetchSessionsList } from "@/lib/sessions-client";
import { COLD_DIRECT_PREF_EVENT, getColdDirectPref, setColdDirectPref } from "@/lib/cold-start-pref";
import { openViewerWindowHost } from "@/lib/open-viewer-window-host";
import { ModalKeyboardNav } from "./ModalKeyboardNav.tsx";
import { fmtMoney, fmtMoneySmall, fxNote, useMoneySynced } from "@/lib/money";
import { homeDirService, expandHomePath, ensureHomeDir, getHomeDir } from "@/lib/home-dir";
import { initWidgetTray } from "@/lib/widget-tray";
import { initDesktopHost } from "@/lib/desktop-host";

import { useGlobalKeyboardShortcuts } from "@/hooks/useKeyboardShortcuts";
import { PiWebTitle } from "./PiWebTitle.tsx";
import { ChatWindow, type CompactControls } from "./ChatWindow.tsx";
import { sessionRowTitle } from "./SessionTree.tsx";
import { contextUrgency, CTX_BREATHE_CSS } from "@/lib/context-urgency";
import { showsProjectPlaceholder } from "@/lib/model-onboarding";
import type { ChatScrollPosition } from "@/lib/chat-scroll-position";
import type { SidebarMenuItem } from "./SidebarMenu.tsx";
import { TabBar, DockPosIcon, filePosMenuItems, type Tab } from "./TabBar.tsx";
import { useContextMenu } from "./ContextMenu.tsx";
import { renderExtItemIcon as renderExtItemIconShared } from "./ExtItemIcon.tsx";
import { TabBody, type TabBodyCtx } from "./TabBody.tsx";
import { DetachedTabWindow } from "./DetachedTabWindow.tsx";
import { movePanelTab, orderPanelTabs, panelTabAfterClosing } from "@/lib/panel-tab-order";
import { openFileTab, openFolderTab, saveFileViewerState, findDormantFileFacePath, saveParkedFileViewerState, switchFileWorkspace, dropDeletedFileTabs, movedFilePath, retargetFileTabId, retargetFileTabs, type ParkedFileWorkspace } from "./file-tab-state.ts";
import { SettingsSectionIcon } from "./SettingsSectionIcon.tsx";
import { BootResumeControls } from "./BootResumeControls.tsx";
import dynamic from "next/dynamic";
import { ExtSlotsProvider, ExtSlot, TakeoverSlot, useExtSlotItems, useExtMetas, dispatchChatSend, ExtItemBoundary, registerExtClientService, getExtClientService, ensureExtMaterialized, translateExtItemText, useChatHooks } from "./ExtSlots.tsx";
import { FilePanelMoreMenu, RecentList, RecentDropdown, type CloseAction } from "./FilePanelMoreMenu.tsx";
import { FILE_RECENTS_EVENT, clearRecents, fetchRecents, forgetRecent, recordRecent } from "@/lib/file-recents-client";
import type { RecentEntry, RecentKind } from "@/lib/file-recents-shared";
import type { BackendUsageSnapshot } from "@/lib/ext/types";
import { decorateTitle, openFullHistory } from "@/lib/demo-seam";
/** Lazy-loaded SessionSidebar (unified dock plan §7-2): in takeover mode (sidebarContent
 *  has a taker) this component is not rendered at all and the chunk never loads, keeping
 *  the main bundle slim; in fallback mode it is fetched on first render (local chunk,
 *  millisecond-scale load window). ssr:false: the component depends on localStorage
 *  two-phase restore, so server rendering adds nothing. */
const SessionSidebarLazy = dynamic(
  () => import("./SessionSidebar.tsx").then((m) => ({ default: m.SessionSidebar })),
  { ssr: false, loading: () => null },
);

/** Settings panel + debug panel are lazy (first-load chunk governance): both render
 *  only behind a user-opened gate (`settingsSection` / `activeTopPanel === "debug"`),
 *  so their module family (~115KB gz: Models/Mcp/Skills/Agents/Plugins configs,
 *  mcp-import, debug state, frontmatter's js-yaml via FileViewer/Skills) never
 *  belongs in the boot bundle. The chunks load on first open and stay cached.
 *  ssr:false: dialogs depend on browser state only. */
const SettingsPanelLazy = dynamic(
  () => import("./SettingsPanel.tsx").then((m) => ({ default: m.SettingsPanel })),
  { ssr: false, loading: () => null },
);
const DebugPanelLazy = dynamic(
  () => import("./DebugPanel.tsx").then((m) => ({ default: m.DebugPanel })),
  { ssr: false, loading: () => null },
);

/** Waiting-window skeleton for the sidebarContent takeover (slow-flash fix):
 *  block-shape placeholder mirroring the taker's layout (header + project rows
 *  + folder block), shown instead of the native sidebar while the taker bundle
 *  is still loading on a slow network. */
function SidebarTakeoverSkeleton() {
  return (
    <div className="takeover-skeleton" aria-hidden="true">
      <div className="takeover-skeleton-row takeover-skeleton-header" />
      <div className="takeover-skeleton-block">
        <div className="takeover-skeleton-row takeover-skeleton-head" />
        <div className="takeover-skeleton-row takeover-skeleton-line" />
        <div className="takeover-skeleton-row takeover-skeleton-line" />
        <div className="takeover-skeleton-row takeover-skeleton-line" />
        <div className="takeover-skeleton-row takeover-skeleton-line" />
      </div>
      <div className="takeover-skeleton-block">
        <div className="takeover-skeleton-row takeover-skeleton-head" />
        <div className="takeover-skeleton-row takeover-skeleton-line" />
        <div className="takeover-skeleton-row takeover-skeleton-line" />
        <div className="takeover-skeleton-row takeover-skeleton-line" />
      </div>
    </div>
  );
}
import { hasExtRender } from "@/lib/ext-ui-store";
import type { ExtRenderProps, ExtUiItemRegistered } from "@/lib/ext-ui-store";

/**
 * A router.replace to the same URL triggers an App Router RSC refetch (observed in
 * practice: opening a page adds 3 extra requests: /?_rsc=… + manifest.webmanifest +
 * icons/icon-192.png — a soft-navigation metadata re-render). Skip entirely when the
 * target location matches the current address (the URL is already in the target state,
 * replace gains nothing). Query-string comparison is kept: real changes such as
 * "clear ?session= and go home" still replace as usual.
 */
/** Trailing-slash-insensitive comparison for filesystem paths (cwd equality). */
function normPath(p: string): string {
  return p.replace(/[\\/]+$/, "");
}

/** Opaque random id for browsers without crypto.randomUUID (insecure contexts):
 *  draft/session keys must stay unpredictable, so derive the id from
 *  crypto.getRandomValues instead of falling back to Math.random
 *  (CodeQL js/insecure-randomness). */
function fallbackRandomId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function replaceLocationIfChanged(
  router: ReturnType<typeof useRouter>,
  href: string,
  options?: { scroll?: boolean },
): void {
  if (typeof window !== "undefined") {
    const queryOnly = href.startsWith("?");
    const [rawPath, targetQuery = ""] = href.split("?");
    const normalize = (p: string) => p.replace(/\/+$/, "") || "/";
    // router.replace's href is app-relative (Next adds basePath itself) — restore it
    // to the actual browser address before comparing ("/" vs current "/dev/" under a
    // /dev deployment should compare equal).
    const targetPath = queryOnly ? window.location.pathname : withBasePath(rawPath);
    const samePath = normalize(window.location.pathname) === normalize(targetPath);
    // Target href without a query string = intentionally clearing params (e.g. "clear
    // ?session= and go home"): skip only if the current address truly has no query
    // string. This used to read `!targetQuery ||` (always true) — every param-clearing
    // replace was silently swallowed, the address bar kept the stale ?session=, and a
    // refresh always restored that old session.
    const sameQuery = targetQuery
      ? `?${targetQuery}` === window.location.search
      : !window.location.search;
    if (samePath && sameQuery) return;
  }
  router.replace(href, options);
}
import { registerHostApi } from "@/lib/ext/host-api";
import { HOST_COMPOSER_SERVICE, HOST_CONTEXT_MENU_SERVICE, HOST_UI_SERVICE } from "@/lib/ext/host-ui-contract";
import { setContextValue } from "@/lib/ext/contexts";
import { openImageInEditorViewer } from "./editor-image-preview.ts";
import type { ProjectTrustFailure } from "./ProjectTrustDialog.tsx";
import { ConnectionBanner } from "./ConnectionBanner.tsx";
// 上游 SessionSidebarControl/SelectSessionOptions 仅类型引用：组件本体走下方
// SessionSidebarLazy 动态加载（接管态不进主包），type-only import 运行时擦除、无打包代价。
import type { SelectSessionOptions, SessionSidebarControl } from "./SessionSidebar.tsx";
import { BranchNavigator, hasSessionBranches } from "./BranchNavigator.tsx";
import { AgentSessionPanel, sessionTitle } from "./AgentSessionPanel.tsx";
import { DebugPanelBoundary } from "./DebugPanelBoundary.tsx";

import { SessionChatPanel } from "./SessionChatPanel.tsx";
import { TerminalPanelBridge } from "./TerminalPanelBridge.tsx";
import { newTerminalTab, nextTerminalNumber, restoreTerminalTabs, terminalTabLabel, TERMINAL_TABS_KEY, type TerminalTab } from "./terminal-tab-state.ts";
import { appendSideTab, restoreSideTabs, sideTabsKey } from "./side-tab-state.ts";
// [上游 v0.21.0 融合] web cards 长驻 UI（extension: tab）+ 主聊天工具栏 feed（ADR 0008）。
import { LongLivedUiTab } from "./LongLivedUiTab.tsx";
import { LONG_LIVED_UI_TAB_PREFIX, type LongLivedUiFeed, type LongLivedUiTab as LongLivedUiTabInfo } from "@/lib/long-lived-ui-feed";
import { EMPTY_CHAT_TOOLBAR_STATE, type ChatToolbarFeed } from "@/lib/chat-toolbar-feed";
import { dropFileDrafts, endFileDraft, hasUnsavedFileDraft, moveFileDrafts } from "@/lib/file-drafts";

import { useTheme } from "@/hooks/useTheme";
import { usePanelScale } from "@/hooks/usePanelScale";
import { useFontPreferences } from "@/hooks/useFontPreferences";
import { THEME_OPTIONS } from "@/lib/theme";
import { ThemeIcon } from "./ThemeIcon.tsx";
import { useI18n } from "@/hooks/useI18n";
import { useBackToClose } from "@/hooks/useBackToClose.ts";
import { isMobileViewport, useIsCompact, useIsMobile } from "@/hooks/useIsMobile.ts";
import { useSessionSwipe } from "@/hooks/useSessionSwipe.ts";
import type { MessageKey } from "@/lib/i18n/types.ts";
import { useViewportHeight } from "@/hooks/useViewportHeight";
import { useOverlayBack } from "@/hooks/useOverlayBack";
import { acquireOverlayBack } from "@/lib/overlay-back";
import { useResizablePanel } from "@/hooks/useResizablePanel";
/** Top-bar button id (local type, formerly lib/topbar-order.ts — retired with the
 *  customize/order machinery 2026-12-03): a built-in id ("theme"…"debug") or an
 *  extension composite id ("extId:itemId"). */
type TopbarItemId = string;
import { onExtClientServiceChange } from "./ExtSlots.tsx";
import { isExtBootSettled, onExtBootSettled, isExtIdleSettled, onExtIdleSettled, isExtIdleStarted, onExtIdleStarted } from "@/lib/ext-boot-signal";
import { useAudio } from "@/hooks/useAudio";
import { SELECT_WAIT_MS, noteSessionNavigation, prefetchSessionView, selectWhenSessionViewReady, whenSessionViewReady } from "@/lib/session-view-prefetch";
import { copyText } from "@/lib/clipboard";
import { getDraftApi } from "@/lib/composer/draft-api";
import { newSessionDraftKeyFor, parkedNewSessionDraftKey } from "@/lib/draft-store";
import { getChatOptions, setChatOptions } from "@/lib/chat-options-store";
import { setNewSessionWorkspaceOptions } from "@/lib/new-session-workspace-store";
import {
  readNewSessionDetachPreference,
  resolveNewSessionDraftOptions,
  type NewSessionDraftOptionsHostProps,
  type NewSessionWorkspaceSelectHostProps,
} from "@aiti-ai/ext-shared/new-session-draft-options";
import { NewSessionDraftOptions, NewSessionWorkspaceSelect } from "./NewSessionOptionControls.tsx";
import { fetchHostingInfo } from "@/lib/hosting-info";
import {
  getNewSessionDraft,
  newSessionDraftService,
  publishParkedNewSessionDraft,
  publishRestoredNewSessionDraft,
  resolveNewSessionDetach,
  setNewSessionDraftDelegates,
  writeNewSessionDraft,
  type NewSessionDraftChoices,
} from "@/lib/new-session-draft";
import { runComposerGate, runComposerSubmit } from "@/lib/composer/bus";
import { applyChatHooksToText } from "@/lib/composer/chat-hooks";
import { buildNewSessionRequest } from "@/lib/new-session-request";
import { isThinkingLevel } from "@/lib/thinking-levels";
import { buildDelayedSendPlanPayload, type DelayedSendValue } from "@/lib/delayed-send";
import { DelayedSendControl } from "./DelayedSendControl.tsx";
import { runNewSessionPreparers, type NewSessionPreparer } from "@/hooks/new-session-preparers";
import { isToolPreset, type ToolPreset } from "@/lib/tool-presets";
import { sendAgentCommand } from "@/lib/agent-client";
import { getFileName, normalizeFilePathSlashes } from "@/lib/file-paths";
import { DESKTOP_OPEN_FILE_EVENT, DESKTOP_OPEN_FILE_PENDING_KEY, parseDesktopOpenFileDetail } from "@/lib/desktop-open-file";
import { handlePwaLaunchFiles, installPwaLaunchQueue, type PwaOpenNotice } from "@/lib/pwa-open-file";
import { buildAtMentionsText, buildAtMentionText, buildFileLineMentionText } from "@/lib/file-fuzzy";
import {
  claimExtensionAttentionNotification,
  shouldShowBrowserNotification,
  showBrowserNotification,
} from "@/lib/browser-notifications";
import { removePushSubscription, setupPushSubscription } from "@/lib/push-client";
import { notificationAllowed, type NotificationKind } from "@/lib/notification-preferences";
import { sessionNotificationTitle } from "@/lib/session-fork-name";
import { getNotificationPreferences, useNotificationPreferences } from "@/hooks/useNotificationPreferences";
import { startPageVisibilityTracking } from "@/lib/page-debug";
import type { DebugClientSession } from "@/lib/debug-types";
import { runOutcomeNotifies, truncateRunError } from "@/lib/run-outcome";
import { getInitialNavigation, linkedSessionId, withTabOpen, type InitialNavigation } from "@/lib/initial-navigation";
import { SIDEBAR_SETTLE_MS, sidebarOpenAtBreakpoint, sidebarSearchQuery, toggleSidebarOpen } from "@/lib/sidebar-open";
import { forgetRequestedCwd } from "@/lib/forget-requested-cwd";
import { clearTabOpenSession, getTabOpen, setTabOpenNewSession, setTabOpenSession } from "@/lib/tab-session";
import { mergeCatalogRow } from "./session-catalog-helpers.ts";
import type { NewSessionOptions } from "@/lib/new-session-context";
import {
  clearLastOpen,
  clearLastOpenSessionById,
  getLastOpenSession,
  setLastOpenSession,
  workspaceKeyOf,
} from "@/lib/workspace-memory";
import { clearCachedModels, readMostRecentCachedCwd } from "@/lib/models-client-cache";
import { prefetchModels } from "@/hooks/useAgentSession";
import {
  piWebSessionService,
  publishSessionState,
  setBackendUsageRefresher,
  setSessionOpener,
  type PiWebSessionSource,
} from "@/lib/pi-web-session-store";
import { piWebToastService } from "@/lib/pi-web-toast-store";
import { HostToastHost } from "./HostToastHost.tsx";
import { HostConfirmDialog } from "./HostConfirmDialog.tsx";
import { hostConfirm } from "@/lib/host-confirm";
import {
  getDefaultRightPanelWidth,
  getRightPanelMaxWidth,
  getSidebarMaxWidth,
  RIGHT_PANEL_FALLBACK_WIDTH,
  RIGHT_PANEL_MAX_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  SIDEBAR_DEFAULT_WIDTH,
  SIDEBAR_MAX_WIDTH,
  SIDEBAR_MIN_WIDTH,
  SPLIT_PANEL_MIN_WIDTH,
} from "@/lib/panel-layout";
import type { BlockingExtensionUiRequest, SessionInfo } from "@/lib/types";
import type { McpErrorResponse, ProjectTrustStatus } from "@/lib/api-types";
import type { ChatInputHandle, AttachedImage } from "./ChatInput.tsx";
import type { AgentEndInfo, NewSessionChoices } from "@/hooks/useAgentSession";
import type { QueueEntry } from "@/lib/queue-store";
import { ExportDialog } from "./ExportDialog.tsx";
import { SessionNameDialog } from "./SessionNameDialog.tsx";
import type { FileExplorerHandle } from "./FileExplorer.tsx";
import type { FileViewerState } from "@/lib/file-viewer-state";
import type { FileLineRange, FileLinkTarget } from "@/lib/file-links";
import type { RevisionRef } from "@/lib/file-revision";
import { PRESET_READ_ONLY } from "@/lib/tool-presets";
import { createSideChat, deleteFamilyMember } from "@/lib/side-chat-client";
import { getAgentsBadge, getSessionFamily, isHiddenRelation, sideChatTitle } from "@/lib/session-family";
import { sideChatHit } from "@/lib/session-search-hit";
import { getRecentProjects } from "@/lib/project-groups";
import { skillExpansionToCommand } from "@/lib/slash-display";
import { getLastSettingsSection, settingsSectionRequiresProject, type SettingsSection } from "@/lib/settings-navigation";
import { parseSessionOpenDetail } from "@/lib/session-open-channel";
import { focusIfLost } from "@/lib/stacked-dialog";
import { closesOnOutsidePress, createTopPanelEscapeListener, isPressOutside, type TopPanel } from "@/lib/top-panel-dismiss";
import { claimDoneChime } from "@/lib/done-chime";

import { loadPagePart } from "@/lib/page-part";
import { errorMessage } from "@/lib/errors";
import { missingCwdFromBody } from "@/lib/missing-cwd";

// Lazy-load default-closed heavy panels (xterm, FileViewer, Settings, Debug, etc.)
// so the initial `/` route avoids parsing and shipping their bundles until opened.
const FileViewer = dynamic(() => loadPagePart(() => import("./FileViewer.tsx").then((mod) => mod.FileViewer)), { ssr: false }); // eslint-disable-line @typescript-eslint/no-unused-vars -- pinned lazy-panel contract (AppShell.lazy-panels.test.mjs)
const SettingsPanel = dynamic(() => loadPagePart(() => import("./SettingsPanel.tsx").then((mod) => mod.SettingsPanel)), { ssr: false }); // eslint-disable-line @typescript-eslint/no-unused-vars -- pinned lazy-panel contract (AppShell.lazy-panels.test.mjs)
const ProjectTrustDialog = dynamic(() => loadPagePart(() => import("./ProjectTrustDialog.tsx").then((mod) => mod.ProjectTrustDialog)), { ssr: false });
const SystemPromptPanel = dynamic(() => loadPagePart(() => import("./SystemPromptPanel.tsx").then((mod) => mod.SystemPromptPanel)), { ssr: false });
const ToolDefinitionsPanel = dynamic(() => loadPagePart(() => import("./ToolDefinitionsPanel.tsx").then((mod) => mod.ToolDefinitionsPanel)), { ssr: false });
const DebugPanel = dynamic(() => loadPagePart(() => import("./DebugPanel.tsx").then((mod) => mod.DebugPanel)), { ssr: false }); // eslint-disable-line @typescript-eslint/no-unused-vars -- pinned lazy-panel contract (AppShell.lazy-panels.test.mjs)
const TerminalPanel = dynamic(() => loadPagePart(() => import("./TerminalPanel.tsx").then((mod) => mod.TerminalPanel)), { ssr: false }); // eslint-disable-line @typescript-eslint/no-unused-vars -- pinned lazy-panel contract (AppShell.lazy-panels.test.mjs)

type SessionCopyField = "file" | "id" | "projectDir" | "gitBranch" | "gitWorktree";
type AutoNameStatus =
  | { kind: "idle" }
  | { kind: "naming" }
  | { kind: "success" }
  | { kind: "error"; message: string };

declare global {
  interface Window {
    /**
     * Close/switch confirmation interface injected by the file-editor extension
     * (fileViewer takeover). Optional — absent when the extension has not taken over
     * or is not loaded; the core always allows the action then. The core only
     * consumes confirmClose; _restoreSession is a private extension method (restores
     * the editing session when the panel reopens) — a fragile coupling the extension
     * should turn into a public API soon.
     */
    __aitiEditor?: {
      confirmClose?: (p: string, opts?: { isSwitch?: boolean }) => boolean | Promise<boolean>;
      _restoreSession?: () => void;
      /** File dock face (file-editor extension file-dock, 2026-09-16): optional —
       *  absent when the extension is not deployed, and host guards/menu items
       *  degrade gracefully. See the file-dock-face plan doc for semantics. */
      hasFileFace?: (p: string) => boolean;
      /** lines = a search hit / line link to mark when the face is already showing that path. */
      openFileFace?: (p: string, opts?: { auto?: boolean; lines?: FileLineRange }) => void;
      dockFile?: (p: string, zone: "sidebar" | "right-panel") => void;
    };
  }
}

// app/globals.css: 36px, 44px on a phone or touch screen.
const TOP_BAR_ICON_BUTTON_SIZE = "var(--top-bar-icon-size)";
const AGENT_PANEL_WIDTH = 420;
// pi's built-in tools that never change a file; any other tool may (#1144).
const READ_ONLY_TOOL_NAMES = new Set(PRESET_READ_ONLY);
const TOOL_END_REFRESH_MS = 1000;
const SELECTION_MENU_WIDTH = 176;
/** Right-panel tab keep-alive pool cap (see the right-dock keep-alive plan doc);
 *  a localStorage override of 0 = evict everything (back to pure tombstone semantics). */
const RIGHT_PANEL_ALIVE_MAX = 5;
const RIGHT_PANEL_ALIVE_KEY = "pi-web:right-panel:alive-max";

/** Notification text: truncate overlong summaries. */
function truncateText(text: string, max: number): string {
  const trimmed = text.trim();
  return trimmed.length > max ? `${sliceText(trimmed, 0, max)}…` : trimmed;
}

/** Session title for task-completion notifications: prefer the session name, fall back
 *  to a summary of the first message when unnamed (avoids a generic "task finished"). */
function notificationSessionTitle(session: SessionInfo | null, fallback: string): string {
  const name = session?.name?.trim();
  if (name) return name;
  const first = session?.firstMessage?.trim();
  if (first) return truncateText(first, 42);
  return fallback;
}

/** Project context label in notifications: <project root name>(<branch>), omitted when unknown. */
function notificationProjectLabel(session: SessionInfo | null): string {
  const root = session?.projectRoot || session?.cwd;
  const base = root ? root.split(/[\\/]/).filter(Boolean).pop() : null;
  const parts: string[] = [];
  if (base) parts.push(base);
  if (session?.branch) parts.push(`(${session.branch})`);
  return parts.join(" ");
}

/** Declarative extension item icon (meta.icon, ExtUiItemIcon) → standard grayscale line
 *  rendering (16px, color follows currentColor). Three forms: { svg } inline markup
 *  (24×24 viewBox, lucide line style) / emoji / an in-extension .svg file (CSS-mask).
 *  Shared by the "⋯" menu icon slot and declarative toolbar buttons (ExtToolbarIconButton). */
function renderExtItemIcon(icon: NonNullable<ExtUiItemRegistered["meta"]>["icon"], extId?: string): React.ReactNode {
  return renderExtItemIconShared(icon, extId);
}

/** Declarative toolbar button (extension registerItems supplies meta.icon +
 *  meta.onClick with no render): the host renders a standard 36×36 grayscale icon
 *  button (right divider + hover tint), identical to each extension's own buttons —
 *  the look belongs to the host, preventing per-extension style-constant drift
 *  (2026-08 contract; see the docs extension-points reference). */
function ExtToolbarIconButton({ item }: { item: ExtUiItemRegistered }) {
  const icon = item.meta?.icon;
  // label/title support "i18n:<key>" (translateExtItemText; manifest ui.i18n cascade) —
  // extensions may ship either raw text or i18n keys on both static and registered items.
  const title = translateExtItemText(item.extId, item.meta?.title) || translateExtItemText(item.extId, item.meta?.label) || item.id;
  // [lazy-load v2] While a static item's click-triggered materialization is in
  // flight: semi-transparent + click-guarded; static declarations without an icon
  // render the label's first character as a placeholder (icons are required by the
  // SOP; the placeholder is a fallback only).
  const pending = item.pending === true;
  return (
    <button
      type="button"
      title={pending ? `${title} …` : title}
      disabled={pending}
      onClick={(e) => { if (!pending) { const cb = item.meta?.onClick; if (typeof cb === "function") cb(e); } }}
      onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted)"; }}
      style={{
        display: "flex", alignItems: "center", justifyContent: "center",
        width: TOP_BAR_ICON_BUTTON_SIZE, height: "100%", padding: 0,
        background: "none", borderTop: "none", borderBottom: "none", borderLeft: "none",
        borderRight: "1px solid var(--border)",
        color: "var(--text-muted)", cursor: "pointer", flexShrink: 0, fontSize: 16, lineHeight: 1,
        transition: "color 0.12s",
        opacity: pending ? 0.45 : 1,
      }}
    >
      {icon != null
        ? renderExtItemIcon(icon, item.extId)
        : <span style={{ fontSize: 13, fontWeight: 600, lineHeight: 1 }}>{(translateExtItemText(item.extId, item.meta?.label) || item.id).slice(0, 1)}</span>}
    </button>
  );
}

// Unified session-state service (P3 plan §4.3): registered at module top level —
// module evaluation happens before the effect phase, so the service is already
// available whenever any extension client materializes (consumers should still
// null-check and degrade for older hosts).
// Snapshot publication is driven by the session-state effect inside AppShell.
registerExtClientService("pi-web", "pi-web.session", {
  ...piWebSessionService,
  // Rows (the session-manager extension's, and any other) warm the chat's view
  // cache on hover/press: the pick then paints without a loading frame.
  prefetch: (id: string) => prefetchSessionView(id),
});
// Shared home-directory singleton (dedupes the /api/home call on page open):
// extensions consume ensure() via ctx.getExtService("pi-web.home") instead of
// each fetching on their own.
registerExtClientService("pi-web", "pi-web.home", homeDirService);
// Top-bar built-in buttons as app-center cards (2026-12-03, ⋯→app-center plan): the
// app-center extension consumes this service to render host-built-in launcher cards
// (theme/language/history/export/title/branch/system/tools/debug — pinnable, searchable,
// info page). Reference bridge: AppShell's render keeps the ref fresh (labels follow the
// live locale; run closures follow the latest handlers); the service reads through it
// at call time.
type BuiltinAppItem = { id: string; label: string; icon?: { svg: string }; kind?: "action" | "panel"; run: () => void };
const builtinAppsBridge: { getItems: (() => BuiltinAppItem[]) | null } = { getItems: null };
registerExtClientService("pi-web", "pi-web.builtinApps", {
  getItems: () => builtinAppsBridge.getItems?.() ?? [],
});
// Unified toast service (2026-09-13): the host owns the top-right queue; extensions
// consume it via ctx.getExtService("pi-web.toast").show — replacing per-extension
// toasts (component state + setTimeout); rendering belongs to HostToastHost (mounted by AppShell).
registerExtClientService("pi-web", "pi-web.toast", piWebToastService);
// Small-screen "system back" overlay-close service (2026-09-14): the history back
// stack has a single in-process writer; extensions must not listen to popstate on
// their own. Floating dialogs from the floating-dialog extension join via
// ctx.getExtService("pi-web.overlayBack").acquire(close); whether to enable on
// small screens only is decided by the consumer (host built-in overlays use
// useOverlayBack(isMobile && open, close)).
registerExtClientService("pi-web", "pi-web.overlayBack", {
  /** Register a layer that closes on system back; returns { release }. The caller
   *  is responsible for small-screen gating. */
  acquire: (close: () => void) => acquireOverlayBack(close),
});

/** [新会话上下文栏 × 本地 draft-keeper 契约] 上游 #1047/#1107 的草稿驻留/搬回原实现是
 *  lib/draft-store 直用；本地草稿存储已整体由 draft-keeper 扩展接管（composer 契约：
 *  core 只声明意图），故物理搬移/探测统一走 DraftApi —— keeper 缺省时优雅降级为
 *  no-op（搬运的是空草稿，无损失；bar 的 live 文本由 carryComposer 的 ChatInput
 *  值通道携带，不依赖此处）。 */
function apiRekeyDraft(previousKey: string, nextKey: string): void {
  getDraftApi()?.rekeyDraft?.(previousKey, nextKey);
}
function apiHasDraft(key: string): boolean {
  return Boolean(getDraftApi()?.getDraft(key));
}

/** Park a fresh composer's draft and publish it to the draft pad (one entry point for
 *  the four parking sites; the pad's snapshot is derived from the slot, never copied). */
function parkNewSessionDraft(
  previousKey: string | null,
  cwd: string,
  choices?: NewSessionDraftChoices | null,
  options?: { backend?: string | null; toolPreset?: string | null; permissionMode?: string | null; detach?: boolean | null },
): void {
  if (!previousKey) return;
  apiRekeyDraft(previousKey, parkedNewSessionDraftKey(cwd));
  publishParkedNewSessionDraft(cwd, {
    choices: choices ?? null,
    backend: options?.backend ?? null,
    toolPreset: options?.toolPreset ?? null,
    permissionMode: options?.permissionMode ?? null,
    detach: options?.detach ?? null,
  });
}

/** Bring the parked draft of `cwd` back into a fresh composer and hide the pad. */
function restoreNewSessionDraft(cwd: string, draftKey: string): void {
  apiRekeyDraft(parkedNewSessionDraftKey(cwd), draftKey);
  publishRestoredNewSessionDraft();
}

/** Panel tab id of the last sub-agent tab, or null when there is none. */
function lastAgentTabId(tabs: readonly { sessionId: string }[]): string | null {
  const last = tabs.at(-1);
  return last ? `agent:${last.sessionId}` : null;
}
const NO_LONG_LIVED_UI_TABS: readonly LongLivedUiTabInfo[] = [];
const noLongLivedUiTabs = () => NO_LONG_LIVED_UI_TABS;
const subscribeNowhere = () => () => {};

/** E5.3: System/Tools panels are runtime-only — show a dormant-state placeholder. */
function ColdPanelPlaceholder({ title, starting, onStart, onClose }: {
  title: string; starting: boolean; onStart: () => void; onClose: () => void;
}) {
  return (
    <div style={{ padding: "16px", display: "flex", flexDirection: "column", gap: 10 }}>
      <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center" }}>
        <strong style={{ fontSize: 12 }}>{title}</strong>
        <button type="button" onClick={onClose} aria-label="Close" style={{ background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)" }}>✕</button>
      </div>
      <span style={{ fontSize: 12, color: "var(--text-dim)" }}>Available after the session starts. History stays readable while dormant.</span>
      <button type="button" disabled={starting} onClick={onStart} style={{
        alignSelf: "flex-start", fontSize: 12, padding: "5px 12px", borderRadius: 7, cursor: starting ? "wait" : "pointer",
        background: "var(--accent)", color: "var(--bg)", border: "1px solid var(--border)",
      }}>{starting ? "Starting…" : "Start session"}</button>
    </div>
  );
}

/** An extension's menu entry (the pi-web.contextmenu service shape; no ReactNode icons). */
type ExtMenuEntry =
  | { type?: "item"; id: string; label: string; danger?: boolean; disabled?: boolean; disabledReason?: string; shortcut?: string; onSelect: () => void }
  | { type: "separator"; id: string }
  | { type: "header"; id: string; label: string };

/** Extension entries as the host menu's items (components/SidebarMenu.tsx). */
function extMenuEntriesToHost(entries: ExtMenuEntry[]): SidebarMenuItem[] {
  return entries.map((entry): SidebarMenuItem => {
    if (entry.type === "separator") return { type: "separator", id: entry.id };
    if (entry.type === "header") return { type: "header", id: entry.id, label: entry.label };
    return {
      type: "item",
      id: entry.id,
      label: entry.label,
      danger: entry.danger,
      disabled: entry.disabled,
      disabledReason: entry.disabledReason,
      shortcut: entry.shortcut,
      onSelect: () => entry.onSelect(),
    };
  });
}

export function AppShell({ extSlotDeclarations }: { extSlotDeclarations?: Record<string, string[]> | null } = {}) {
  // Hydration-complete signal: extensions (e.g. the draft-keeper extension) must
  // apply their startup restore only after hydration, otherwise a dev-mode
  // hydration-mismatch re-render would wipe the restored text using the server
  // HTML (an empty box).
  useEffect(() => {
    (window as unknown as { __piWebHydrated?: boolean }).__piWebHydrated = true;
    window.dispatchEvent(new Event("pi-web:hydrated"));
  }, []);
  // Desktop-shell tray (aiti-desktop-widget loopback pages only; strict no-op in
  // ordinary browsers). Idempotent, never throws into React.
  useEffect(() => {
    void initWidgetTray();
    void initDesktopHost();
  }, []);
  const router = useRouter();
  const searchParams = useSearchParams();
  // useSearchParams returns an empty instance on the server render, and in
  // dev without a Suspense boundary it stays empty after hydration — so the
  // ?session=/?cwd= restore would never fire. Read the query string straight
  // from the location on mount; a re-render after that is harmless.
  const [initialNavigation, setInitialNavigation] = useState<InitialNavigation>(() => getInitialNavigation(searchParams));
  useEffect(() => {
    if (typeof window !== "undefined") {
      const nav = getInitialNavigation(new URLSearchParams(window.location.search));
      setInitialNavigation(nav);
      // Post-hydration the location is authoritative. A ?session= param means the
      // URL restore is still pending: initialSessionRestored started true (SSR
      // searchParams are empty), so reset it here or a refresh would render the
      // placeholder/new-session page before jumping to the target conversation.
      setInitialSessionRestored(!nav.sessionId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- setInitialSessionRestored is declared further down (TDZ) and is a stable useCallback; this effect is mount-only on purpose
  }, []);
  const { preference, setThemePreference } = useTheme();
  const themeLabelKey = `theme.${preference}` as MessageKey;
  const { locale, setLocale, t: translate, supportedLocales } = useI18n();
  // Restore fonts even when Settings and the chat composer have not been opened.
  useFontPreferences();
  // Restore the panel UI scale (--pi-panel-zoom) the same way.
  usePanelScale();
  const isMobile = useIsMobile();
  const isCompact = useIsCompact();
  // Icon buttons are uniformly 36px wide (matching extension buttons); icon size is
  // also fixed at 16px (iconDim inside renderTopbarItem)
  useViewportHeight();

  // Once the user has granted notification permission, register a Web Push
  // subscription so the server can notify backgrounded PWAs (notably iOS,
  // which suspends page JS and never receives the SSE completion event). The
  // notification switches (Settings › General, any tab) re-send it with the
  // kinds they want, and the master switch off removes it (#2165).
  const notificationPreferences = useNotificationPreferences();
  useEffect(() => {
    if (typeof window === "undefined" || !("Notification" in window)) return;
    // The stored switches, not the render's: after server rendering the first
    // render has all of them on, and a page with the master off must not
    // subscribe for that moment.
    const preferences = getNotificationPreferences();
    if (!preferences.enabled) {
      void removePushSubscription();
      return;
    }
    if (Notification.permission !== "granted") return;
    void setupPushSubscription(locale, preferences);
  }, [locale, notificationPreferences]);
  // Audio ownership lives here (not in ChatWindow) so the completion tone can
  // also fire for tasks finishing in a non-active workspace whose ChatWindow
  // is not mounted. ChatWindow receives the audio callbacks as props.
  const { soundEnabled, onSoundToggle, playDoneSound, unlockAudio, holdAudio, soundEnabledRef } = useAudio();
  const notifiedAttentionRequestIdsRef = useRef(new Set<string>());
  // Sessions that finished while the tab was out of sight (#1484): the browser
  // Notification fires for the selected session, which the sidebar's unread
  // markers exclude ("already looking" — false while hidden). The favicon keeps
  // their badge until the tab is opened again; never persisted, never dotted.
  const [, setHiddenFinishedSessionIds] = useState<Set<string>>(new Set());
  // The page showing that session, or another page's sidebar, may have chimed
  // for the same completion already (#1688).
  const handleBackgroundTaskDone = useCallback((sessionIds: string[], since: number) => {
    if (soundEnabledRef.current && claimDoneChime(sessionIds, since)) playDoneSound();
  }, [playDoneSound, soundEnabledRef]);
  const [selectedSession, setSelectedSession] = useState<SessionInfo | null>(null);
  // Latest selection readable from async callbacks whose captured state is
  // stale (e.g. a delete that completes after the user navigated away).
  const selectedSessionRef = useRef(selectedSession);
  selectedSessionRef.current = selectedSession;
  const [sessionCatalog, setSessionCatalog] = useState<SessionInfo[]>([]);
  // For callbacks the sidebar holds: a new list must not hand it new callbacks (it is memo()).
  const sessionCatalogRef = useRef(sessionCatalog);
  sessionCatalogRef.current = sessionCatalog;
  const [catalogLoaded, setCatalogLoaded] = useState(false);
  const handleSessionsChange = useCallback((sessions: SessionInfo[]) => {
    setSessionCatalog(sessions);
    setCatalogLoaded(true);
    // The sidebar hydrates metadata after the selected session has already
    // mounted. Merge that update into the active session without changing the
    // ChatWindow key or restarting its history load.
    setSelectedSession((current) => {
      if (!current) return current;
      const refreshed = sessions.find((session) => session.id === current.id);
      return refreshed ? mergeCatalogRow(current, refreshed) : current;
    });
  }, []);
  const sessionsWithSelection = useMemo(() => {
    // Usually the list's own row: the list itself then, whose families are known (listSessionFamilies()).
    if (!selectedSession || sessionCatalog.includes(selectedSession)) return sessionCatalog;
    return [
      ...sessionCatalog.filter((session) => session.id !== selectedSession.id),
      selectedSession,
    ];
  }, [selectedSession, sessionCatalog]);
  const activeSessionFamily = useMemo(
    () => getSessionFamily(sessionsWithSelection, selectedSession?.id),
    [selectedSession?.id, sessionsWithSelection],
  );
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  const handleRunningSessionIdsChange = useCallback((ids: Set<string>) => {
    setRunningSessionIds((previous) => {
      if (previous.size === ids.size && [...ids].every((id) => previous.has(id))) return previous;
      return ids;
    });
  }, []);
  const agentsBadge = activeSessionFamily ? getAgentsBadge(activeSessionFamily.subagents, runningSessionIds) : null;
const renderAgentsBadge = (badge: { count: number; running: boolean }, mobile: boolean) => (
    <span
      aria-hidden="true"
      style={{
        position: "relative",
        minWidth: 15, height: 15, padding: "0 4px", display: "grid", placeItems: "center",
        borderRadius: 7,
        background: badge.running ? "color-mix(in srgb, var(--accent) 22%, var(--bg-panel))" : "var(--bg-selected)",
        color: "var(--accent)",
        fontSize: 10, lineHeight: 1, fontVariantNumeric: "tabular-nums",
        fontWeight: badge.running ? 600 : undefined,
        ...(mobile ? { position: "absolute", top: 3, right: 3, minWidth: 13, height: 13, padding: "0 3px", fontSize: 9 } : {}),
      }}
    >
      {badge.running && (
        <svg
          className="animate-spin motion-reduce:animate-none"
          viewBox="0 0 24 24" fill="none" aria-hidden="true"
          style={{ position: "absolute", top: -3, left: -3, width: "calc(100% + 6px)", height: "calc(100% + 6px)", pointerEvents: "none" }}
        >
          <circle cx="12" cy="12" r="11" stroke="currentColor" strokeWidth="2" opacity="0.2" />
          <path d="M23 12a11 11 0 0 0-11-11" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
        </svg>
      )}
      {badge.count}
    </span>
  );

  const agentsButtonLabel = agentsBadge?.running
    ? translate("agentSwitcher.titleRunning", { count: agentsBadge.count })
    : translate("agentSwitcher.title");
  // A subagent or side chat in the main chat gets the Agents strip under the toolbar (#1658).
  // It shows whenever the full switcher is closed, so the Agents button swaps the two there.
  // On the main agent only while this browser has it locked (the strip's own padlock);
  // otherwise the button opens and closes the switcher there as before.
  // The Agents button on screen (one of its places at a time): focus goes back to it when the
  // switcher closes on a pick or the strip leaves under the keyboard.
  const agentsButtonRef = useRef<HTMLButtonElement | null>(null);
  // The temporary id distinguishes consecutive fresh composers in one cwd.
  const [newSessionCwd, setNewSessionCwd] = useState<string | null>(null);
  // Target cwd chosen on the new-session page's "workspace" selector (null = current
  // workspace): the switch does not happen immediately on selection — only when the
  // session is actually created (handleSessionCreated).
  const [newSessionWorkspace, setNewSessionWorkspace] = useState<string | null>(null);
  const [newSessionDraftId, setNewSessionDraftId] = useState("initial");
  const activeNewSessionDraftKeyRef = useRef<string | null>(null);
  // The composer's model and reasoning picks, as it last reported them, go
  // along with the draft to the composer that replaces it, which takes them once.
  const sidebarControlRef = useRef<SessionSidebarControl | null>(null);
  const newSessionChoicesRef = useRef<NewSessionChoices | null>(null);
  const [carriedNewSessionChoices, setCarriedNewSessionChoices] = useState<NewSessionChoices | null>(null);
  const handleNewSessionChoicesChange = useCallback((choices: NewSessionChoices) => {
    newSessionChoicesRef.current = choices;
    setCarriedNewSessionChoices(null);
  }, []);
  // Backend / tool preset of the fresh composer, mirrored for the parked-draft snapshot
  // and carried back by a draft-pad handoff (same once-only pattern as the model picks).
  const [carriedNewSessionBackend, setCarriedNewSessionBackend] = useState<string | null>(null);
  const [carriedNewSessionToolPreset, setCarriedNewSessionToolPreset] = useState<ToolPreset | null>(null);
  const [carriedNewSessionDetach, setCarriedNewSessionDetach] = useState<boolean | null>(null);
  const newSessionOptionsRef = useRef<{ backend: string | null; toolPreset: ToolPreset; permissionMode: string | null; detach: boolean }>({
    backend: null,
    toolPreset: "configured",
    permissionMode: null,
    detach: readNewSessionDetachPreference(),
  });
  const handleNewSessionOptionsChange = useCallback((options: { backend: string | null; toolPreset: ToolPreset; permissionMode: string | null; detach: boolean }) => {
    newSessionOptionsRef.current = options;
    setCarriedNewSessionBackend(null);
    setCarriedNewSessionToolPreset(null);
    setCarriedNewSessionDetach(null);
  }, []);
  // Fresh-prompt pipeline (the draft pad's background send): the same preparer list and
  // chat hooks the ChatWindow collects, so the background request matches a normal one.
  const chatHooks = useChatHooks();
  const chatHooksRef = useRef(chatHooks);
  chatHooksRef.current = chatHooks;
  const newSessionPreparers: NewSessionPreparer[] = useExtSlotItems("newSessionPreparers")
    .filter((item) => typeof item.meta?.prepare === "function")
    .map((item) => ({ id: item.id, prepare: item.meta!.prepare as NewSessionPreparer["prepare"] }));
  const newSessionPreparersRef = useRef(newSessionPreparers);
  newSessionPreparersRef.current = newSessionPreparers;
  // A prompt handed to the fresh composer by "Create & switch": consumed once by ChatWindow.
  const [pendingNewSessionPrompt, setPendingNewSessionPrompt] = useState<{ text: string; images?: Array<{ data: string; mimeType: string }> } | null>(null);
  const [initialCwdStatus, setInitialCwdStatus] = useState<"idle" | "validating" | "ready" | "error">(
    () => initialNavigation.requestedCwd ? "validating" : "idle",
  );
  const [initialCwdError, setInitialCwdError] = useState<string | null>(null);
  const [refreshKey, setRefreshKey] = useState(0);
  const [sessionKey, setSessionKey] = useState(0);
  const sessionScrollPositionsRef = useRef(new Map<string, ChatScrollPosition>());
  const handleSessionScrollPositionChange = useCallback((sessionId: string, position: ChatScrollPosition) => {
    sessionScrollPositionsRef.current.set(sessionId, position);
  }, []);
  const [searchTarget, setSearchTarget] = useState<{ sessionId: string; entryId: string; blockIndex?: number } | null>(null);
  const handleSearchTargetHandled = useCallback((target: { sessionId: string; entryId: string }) => {
    setSearchTarget((current) => current === target ? null : current);
  }, []);
  const [explorerRefreshKey, setExplorerRefreshKey] = useState(0);
  const fileExplorerRef = useRef<FileExplorerHandle>(null);
  // The host's one context menu (components/ContextMenu.tsx) for surfaces inside
  // AppShell and for extensions through the pi-web.contextmenu service below.
  const appContextMenu = useContextMenu();
  const [settingsSection, setSettingsSection] = useState<SettingsSection | null>(null);
  // The plain Settings button opens a phone's Settings on its list of sections; shortcuts open theirs.
  const [settingsOpenAtHome, setSettingsOpenAtHome] = useState(false);
  const [modelsRefreshKey, setModelsRefreshKey] = useState(0);
  const [projectTrust, setProjectTrust] = useState<ProjectTrustStatus | null>(null);
  const [projectTrustDialogOpen, setProjectTrustDialogOpen] = useState(false);
  const [exportDialogOpen, setExportDialogOpen] = useState(false);
  const [moreOpen, setMoreOpen] = useState(false);
  const [appCenterFocusSeq, setAppCenterFocusSeq] = useState(0);
  const exportQueueDataRef = useRef<(() => Promise<{ live: QueueEntry[]; recovery: QueueEntry[] } | null>) | null>(null);
  const [projectTrustBusy, setProjectTrustBusy] = useState(false);
  const [projectTrustError, setProjectTrustError] = useState<ProjectTrustFailure | null>(null);
  // "Directory does not exist" notice bar (made visible on trust-check 400
  // "Directory does not exist", replacing a silent console error)
  const [cwdMissingNotice, setCwdMissingNotice] = useState<string | null>(null);
  // Right from the first render, which is the browser's own (the page waits for
  // its language, app/page.tsx), so the width is known: a phone's drawer starts
  // closed. An effect that closed it would come late: what a mount effect sets
  // has React's idle priority here, and the chat can show first.
  const [sidebarOpen, setSidebarOpen] = useState(() => sidebarOpenAtBreakpoint(isMobile, !initialNavigation.sidebarCollapsed));
  const desktopSidebarOpenRef = useRef(!initialNavigation.sidebarCollapsed);
  // True once a closing sidebar has finished its slide: CSS stops rendering the
  // panel's contents from then on (`sidebar-settled`), which takes the tree, the
  // file explorer and the toolbar out of style, layout and paint. It is state, so
  // it must be cleared before the panel is drawn again — in the same commit, or
  // the reopening frame shows an empty panel.
  const [sidebarSettled, setSidebarSettled] = useState(false);
  const [rightPanelOpen, setRightPanelOpen] = useState(false);
  // On a phone the minimap opens a full-screen list, next to the file panel toggle.
  const [mobileMinimapOpen, setMobileMinimapOpen] = useState(false);
  // Right-panel layout size mode (tri-state expand button): "dock" (three-column
  // default) → "wide" (sidebar collapsed, the right panel absorbs its width, chat
  // width unchanged) → "full" (full-width overlay) → back to "dock". Plan:
  // right-panel tri-state expand design.
  const [rightPanelSizeMode, setRightPanelSizeMode] = useState<"dock" | "wide" | "full">("dock");
  // Server-owned MRU list for the right dock's recent files/folders. No polling:
  // one GET on mount, then every mutation's response replaces the state.
  const [fileRecents, setFileRecents] = useState<RecentEntry[]>([]);
  const [panelMoreOpen, setPanelMoreOpen] = useState(false);
  const [emptyRecentKind, setEmptyRecentKind] = useState<RecentKind | null>(null);
  const panelHeaderRef = useRef<HTMLDivElement | null>(null);
  const closePanelMore = useCallback(() => setPanelMoreOpen(false), []);
  useEffect(() => {
    if (!emptyRecentKind) return;
    const onPointer = (event: PointerEvent) => {
      if (!(event.target as Element | null)?.closest?.("[data-empty-recent]")) setEmptyRecentKind(null);
    };
    const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") setEmptyRecentKind(null); };
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [emptyRecentKind]);
  useEffect(() => {
    void fetchRecents().then((entries) => { if (entries) setFileRecents(entries); });
    const onChanged = (event: Event) => {
      const entries = (event as CustomEvent<{ entries?: RecentEntry[] }>).detail?.entries;
      if (Array.isArray(entries)) setFileRecents(entries);
    };
    const onAdd = (event: Event) => {
      const detail = (event as CustomEvent<{ path?: string; kind?: RecentKind }>).detail;
      if (typeof detail?.path === "string" && (detail.kind === "file" || detail.kind === "folder")) {
        void recordRecent(detail.path, detail.kind).then((entries) => { if (entries) setFileRecents(entries); });
      }
    };
    window.addEventListener(FILE_RECENTS_EVENT, onChanged);
    window.addEventListener("pi-web:file-recents-add", onAdd);
    return () => {
      window.removeEventListener(FILE_RECENTS_EVENT, onChanged);
      window.removeEventListener("pi-web:file-recents-add", onAdd);
    };
  }, []);
  const rightPanelFullWidth = rightPanelOpen && rightPanelSizeMode === "full" && !isMobile;
  // Snapshot taken when entering "wide"; restored when leaving it (sidebar open
  // state + the user's right-panel width) so the wide layout never persists.
  const wideSnapshotRef = useRef<{ sidebarOpen: boolean; rightWidth: number } | null>(null);
  // Two-step wide entry: the target width is applied in an effect after the
  // sidebarOpen=false commit so the resizer's max clamp already sees the sidebar
  // as closed — same-batch it would clamp against the stale open-sidebar max and
  // shrink the target width, which would change the chat width.
  const widePendingWidthRef = useRef<number | null>(null);
  const sidebarWidthRef = useRef(SIDEBAR_DEFAULT_WIDTH);
  const rightPanelWidthRef = useRef(RIGHT_PANEL_FALLBACK_WIDTH);
  const getResponsiveRightPanelWidth = useCallback(
    () => typeof window === "undefined"
      ? RIGHT_PANEL_FALLBACK_WIDTH
      : getDefaultRightPanelWidth(window.innerWidth),
    [],
  );
  const getResponsiveSidebarMaxWidth = useCallback(
    () => typeof window === "undefined"
      ? SIDEBAR_MAX_WIDTH
      : getSidebarMaxWidth({
        viewportWidth: window.innerWidth,
        rightPanelOpen,
        rightPanelWidth: rightPanelWidthRef.current,
      }),
    [rightPanelOpen],
  );
  const getResponsiveRightPanelMaxWidth = useCallback(
    () => typeof window === "undefined"
      ? RIGHT_PANEL_MAX_WIDTH
      : getRightPanelMaxWidth({
        viewportWidth: window.innerWidth,
        sidebarOpen,
        sidebarWidth: sidebarWidthRef.current,
      }),
    [sidebarOpen],
  );
  const sidebarResizer = useResizablePanel({
    ariaLabel: translate("layout.resizeSidebar"),
    cssVariable: "--sidebar-width",
    defaultWidth: SIDEBAR_DEFAULT_WIDTH,
    getMaxWidth: getResponsiveSidebarMaxWidth,
    growthDirection: "right",
    maxWidth: SIDEBAR_MAX_WIDTH,
    minWidth: SIDEBAR_MIN_WIDTH,
    storageKey: "pi-sidebar-width",
    widthRef: sidebarWidthRef,
  });
  const rightPanelResizer = useResizablePanel({
    ariaLabel: translate("layout.resizeFilePanel"),
    cssVariable: "--right-panel-width",
    defaultWidth: RIGHT_PANEL_FALLBACK_WIDTH,
    getDefaultWidth: getResponsiveRightPanelWidth,
    getMaxWidth: getResponsiveRightPanelMaxWidth,
    growthDirection: "left",
    maxWidth: RIGHT_PANEL_MAX_WIDTH,
    minWidth: RIGHT_PANEL_MIN_WIDTH,
    storageKey: "pi-right-panel-width",
    widthRef: rightPanelWidthRef,
  });
  const reclampSidebarWidth = sidebarResizer.reclampWidth;
  const reclampRightPanelWidth = rightPanelResizer.reclampWidth;
  // Crossing the breakpoint: on mobile the sidebar is an overlay drawer, closed
  // so the chat is visible; a desktop gets its own choice back. Mobile drawer
  // actions must not change that remembered desktop preference.
  useEffect(() => {
    setSidebarOpen(sidebarOpenAtBreakpoint(isMobile, desktopSidebarOpenRef.current));
  }, [isMobile]);
  // A closing sidebar keeps drawing until its slide is over (200 ms on a desktop,
  // 250 ms on a phone), then CSS stops rendering its contents — the tree, the file
  // explorer and the toolbar leave style, layout and paint until it is opened
  // again, while their state and scroll positions stay. Cleared in a layout effect
  // so the reopening commit already paints the panel.
  useLayoutEffect(() => {
    if (sidebarOpen) setSidebarSettled(false);
  }, [sidebarOpen]);
  useEffect(() => {
    if (sidebarOpen) return;
    const timer = setTimeout(() => setSidebarSettled(true), SIDEBAR_SETTLE_MS);
    return () => clearTimeout(timer);
  }, [sidebarOpen]);
  // The address carries this tab's choice (`?sidebar=collapsed`), which is what a
  // reload reads (`getInitialNavigation()`): one tab's toggle never reaches
  // another's, and nothing has to be restored after the first paint. Keyed on the
  // query too — a session pick rebuilds it and would otherwise drop the parameter —
  // and the desktop only: a phone's drawer closes on every pick, and that is not a
  // choice to write into its address.
  useEffect(() => {
    if (isMobile) return;
    const query = sidebarSearchQuery(searchParams.toString(), sidebarOpen);
    if (query === null) return;
    // app-relative: router.replace re-prepends the configured basePath itself
    // (a raw window.location.pathname would double it under /dev)
    const pathname = inAppPathname();
    replaceLocationIfChanged(router, query ? `${pathname}?${query}` : pathname, { scroll: false });
  }, [isMobile, router, searchParams, sidebarOpen]);
  useEffect(() => {
    if (!rightPanelOpen) return;
    reclampSidebarWidth();
    reclampRightPanelWidth();
  }, [reclampRightPanelWidth, reclampSidebarWidth, rightPanelOpen]);
  // ── Tri-state right-panel expand (dock → wide → full → dock) ──
  // Leaves the wide layout: restores the snapshot (the user's right-panel width,
  // and the sidebar when it was open before entering). forcePersist writes the
  // user's size back over any wide width a drag or window resize stored meanwhile.
  const exitRightPanelWide = useCallback((restoreSidebar: boolean) => {
    const snapshot = wideSnapshotRef.current;
    wideSnapshotRef.current = null;
    widePendingWidthRef.current = null;
    if (snapshot) {
      rightPanelResizer.setWidth(snapshot.rightWidth, { persist: true, forcePersist: true });
      if (restoreSidebar && snapshot.sidebarOpen && !isMobileViewport()) setSidebarOpen(true);
    }
    setRightPanelSizeMode("dock");
  }, [rightPanelResizer]);
  // Wide entry step two: apply the pending width now that sidebarOpen=false has
  // committed (see widePendingWidthRef for why this must not be same-batch).
  useEffect(() => {
    if (rightPanelSizeMode !== "wide" || widePendingWidthRef.current === null) return;
    const target = widePendingWidthRef.current;
    widePendingWidthRef.current = null;
    rightPanelResizer.setWidth(target);
  }, [rightPanelSizeMode, rightPanelResizer]);
  // Panel closed or the mobile band while wide/full: restore the snapshot and
  // fall back to dock — those layouts only exist for an open panel on desktop.
  useEffect(() => {
    if (rightPanelOpen && !isMobile) return;
    exitRightPanelWide(true);
  }, [exitRightPanelWide, isMobile, rightPanelOpen]);
  // The user re-opens the sidebar while wide: they want the three columns back.
  // Drops the wide width (the sidebar stays as the user just set it).
  useEffect(() => {
    if (rightPanelSizeMode !== "wide" || !sidebarOpen) return;
    exitRightPanelWide(false);
  }, [exitRightPanelWide, rightPanelSizeMode, sidebarOpen]);
  // Shrinking below the split-layout band while wide: the right panel becomes an
  // overlay there — restore the snapshot immediately. Uses the window resize
  // event (the path the panel resizer itself proves reliable here) rather than a
  // matchMedia change listener; exit is idempotent, so repeated resize events
  // below the band are harmless.
  useEffect(() => {
    const onResize = () => {
      if (window.innerWidth < SPLIT_PANEL_MIN_WIDTH) exitRightPanelWide(true);
    };
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, [exitRightPanelWide]);
  // Panel expansion immediately restores the files/folders the last session had open (aiti-editor session
  // tombstone restore; the extension-side _sessionRestored one-shot guard prevents repeats and
  // openFileTab/openFolderTab are idempotent). This logic was once inlined in the file-panel toggle button's
  // onClick and got dropped by the upstream handleRightPanelToggle refactor → expanding the panel no longer
  // loaded history. Converged into an effect: every expansion path (toggle/open file/open folder/extension
  // openFile) triggers it. See AppShell.file-history-restore.test.mjs.
  // [lazy-materialization window, aiti-editor clientImmediately:false] After a refresh the extension
  // client is not mounted until some open action materializes it — the probe below would silently no-op
  // and the one-shot restore would never happen (the effect deps stay unchanged, so a later
  // materialization does not re-run it). Refresh → expand panel (no file opened yet) was exactly that
  // dead window: the panel came up empty even though tombstones existed. When the probe misses,
  // materialize the extension deterministically first, then restore (extension-side one-shot guard keeps
  // it idempotent); materialization failure (extension removed/disabled) degrades to the old silent no-op.
  useEffect(() => {
    if (!rightPanelOpen) return;
    const restore = window.__aitiEditor?._restoreSession;
    if (typeof restore === "function") {
      setTimeout(() => restore(), 0);
      return;
    }
    let cancelled = false;
    void ensureExtMaterialized("aiti-editor").then((ok) => {
      if (cancelled || !ok) return;
      const api = window.__aitiEditor;
      if (api && typeof api._restoreSession === "function") api._restoreSession();
    }).catch(() => { /* extension absent — stay silent, same as the probe path */ });
    return () => { cancelled = true; };
  }, [rightPanelOpen]);
  const chatInputRef = useRef<ChatInputHandle | null>(null);
  // `/side <prompt>`: the text that seeds the side chat's composer, until its panel consumes it.
  const [sideChatPrompts, setSideChatPrompts] = useState<Record<string, string>>({});
  /** Quote-popover "Ask in new chat": the fork_branch's id → the composer prompt it replays (fork feature). */
  const [pendingQuotePrompt, setPendingQuotePrompt] = useState<{ sessionId: string; text: string; images?: AttachedImage[] } | null>(null);
  const topBarRef = useRef<HTMLDivElement>(null);
  const themeBtnRef = useRef<HTMLButtonElement>(null);
  const languageBtnRef = useRef<HTMLButtonElement>(null);
  const selectionMenuRef = useRef<HTMLDivElement>(null);
  // The main chat's side of the toolbar (lib/chat-toolbar-feed.ts): branches, system prompt and
  // tools, session stats and context usage, and the chat's actions. Read only while it belongs
  // to the chat now shown: a session switch (a new sessionKey) shows an empty toolbar in the same
  // render, before the old chat's unmount withdraws its feed and the new one hands in its own.
  const [toolbarFeedEntry, setToolbarFeedEntry] = useState<{ sessionKey: number; feed: ChatToolbarFeed } | null>(null);
  const sessionKeyRef = useRef(sessionKey);
  sessionKeyRef.current = sessionKey;
  const handleToolbarFeed = useCallback((feed: ChatToolbarFeed | null) => {
    setToolbarFeedEntry(feed ? { sessionKey: sessionKeyRef.current, feed } : null);
  }, []);
  const toolbarFeed = toolbarFeedEntry?.sessionKey === sessionKey ? toolbarFeedEntry.feed : null;
  const toolbarFeedRef = useRef(toolbarFeed);
  toolbarFeedRef.current = toolbarFeed;
  const {
    branchTree, branchActiveLeafId, branchLabels, branchSwitchLocked,
    systemPrompt, systemTools, systemInfoLoading,
    sessionStats, contextUsage, hasTurns,
  } = useSyncExternalStore(
    toolbarFeed?.subscribe ?? subscribeNowhere,
    () => toolbarFeed?.getState() ?? EMPTY_CHAT_TOOLBAR_STATE,
    () => EMPTY_CHAT_TOOLBAR_STATE,
  );
  const sessionHasBranches = hasSessionBranches(branchTree);

  const handleBranchLeafChange = useCallback((leafId: string | null) => {
    toolbarFeedRef.current?.changeLeaf(leafId);
  }, []);
  // The debug panel's reader of the chat's own state, read only by the open panel (DebugPanel),
  // never on AppShell's renders.
  const debugSnapshotReaderRef = useMemo<RefObject<(() => DebugClientSession) | null>>(() => ({
    get current() { return toolbarFeedRef.current?.debugSnapshotReader ?? null; },
  }), []);
  // The panel reports the page's visibility history from the first mount on, opened or not.
  useEffect(() => {
    startPageVisibilityTracking();
  }, []);

  // Top-bar money display: subscribe to FX rates only when there is a real cost
  // (otherwise the page open does not fetch /api/fx; once cost arrives the flag
  // flips true and the ¥ part is filled in on the next render after rates load).
  // [上游 v0.21.0 融合] sessionStats 由 toolbar feed 提供（useSyncExternalStore 订阅）。
  useMoneySynced((sessionStats?.cost ?? 0) > 0);
  const [autoNameStatus, setAutoNameStatus] = useState<AutoNameStatus>({ kind: "idle" });
  const autoNameTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Manual naming dialog for bridge-occupied sessions (fallback path when auto-name
   *  cannot start a local runtime) */
  const [bridgedNameDialog, setBridgedNameDialog] = useState<{ sessionId: string; defaultName: string } | null>(null);
  /** "Fetch latest session stats" callback registered by ChatWindow (includes
   *  contextUsage for idle sessions) */
  const [sessionStatsRefresh, setSessionStatsRefresh] = useState<(() => void) | null>(null);
  /** Compact-control tri-state registered by ChatWindow (compact/abort/cancelQueue +
   *  isCompacting/compactQueued) — data source for the session-info panel's compact button */
  const [compactControls, setCompactControls] = useState<CompactControls | null>(null);
  const activeSessionIdRef = useRef<string | null>(selectedSession?.id ?? null);
  activeSessionIdRef.current = selectedSession?.id ?? null;
  const [copiedSessionField, setCopiedSessionField] = useState<SessionCopyField | null>(null);
  const sessionCopyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleCopySessionField = useCallback((field: SessionCopyField, value: string) => {
    // A refused copy is silent: no "Copied", and the rejection is handled
    // so it never surfaces as an unhandled one (lib/clipboard.ts).
    void copyText(value).then(() => {
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
      setCopiedSessionField(field);
      sessionCopyTimerRef.current = setTimeout(() => setCopiedSessionField(null), 1400);
    }, () => {});
  }, []);

  useEffect(() => {
    return () => {
      if (sessionCopyTimerRef.current) clearTimeout(sessionCopyTimerRef.current);
      if (autoNameTimerRef.current) clearTimeout(autoNameTimerRef.current);
    };
  }, []);

  // Model list warm-up: before the real cwd (session restore / default project pick)
  // is ready, fire one /api/models request with the most recently used cwd (hits an
  // in-flight/shared request; on success writes the client cache) — this moves the
  // network round-trip ahead of mount so model names are already there when
  // ChatWindow replays the cache. Runs once on mount only; loading and refreshing
  // for the real cwd remain the responsibility of useAgentSession.
  useEffect(() => {
    const recentCwd = readMostRecentCachedCwd();
    if (recentCwd) prefetchModels(recentCwd);
  }, []);

  // Model-config change broadcast: the model-wizard extension (aggregation/multi-key
  // save) dispatches `pi-web:models-changed` → refresh the model list (useAgentSession
  // re-fetches /api/models) without waiting for the 60s server cache or a manual refresh.
  // Also clear the client cache: the next loadModels replay must reflect the new config.
  useEffect(() => {
    const onModelsChanged = () => {
      clearCachedModels();
      setModelsRefreshKey((key) => key + 1);
    };
    window.addEventListener("pi-web:models-changed", onModelsChanged);
    return () => window.removeEventListener("pi-web:models-changed", onModelsChanged);
  }, []);

  // Current display model — fed by ChatWindow, consumed by the session-info
  // "remaining quota" block to pin the current provider on top.
  const [currentModelInfo, setCurrentModelInfo] = useState<{ provider: string; modelId: string } | null>(null);

  // Backend (external agent) usage — fed by ChatWindow's get_usage seam; consumed by the
  // stats-row quota chip (sessionStatsInline) and the session-info account-quota details
  // (sessionInfoPanel). Scoped by session id so a switch never shows the previous
  // session's snapshot.
  const [backendUsageInfo, setBackendUsageInfo] = useState<{ sessionId: string; usage: BackendUsageSnapshot; backendSource?: string } | null>(null);
  const handleBackendUsageChange = useCallback((info: { sessionId: string; usage: BackendUsageSnapshot; backendSource?: string } | null) => {
    setBackendUsageInfo(info);
  }, []);
  const activeBackendUsage = selectedSession && backendUsageInfo?.sessionId === selectedSession.id ? backendUsageInfo : null;

  // E5.2/E5.3: the chat reports whether the selected session is behind the cold veil.
  const [coldExternalSession, setColdExternalSession] = useState(false);
  const [coldStarting, setColdStarting] = useState(false);
  const [coldDirect, setColdDirect] = useState(() => getColdDirectPref());
  const handleColdSessionChange = useCallback((cold: boolean) => setColdExternalSession(cold), []);
  useEffect(() => { setColdExternalSession(false); }, [selectedSession?.id]);
  const startColdFromPanel = useCallback(async () => {
    const sid = selectedSession?.id;
    if (!sid || coldStarting) return;
    setColdStarting(true);
    try {
      const response = await fetch(apiUrl(`/api/agent/${encodeURIComponent(sid)}`), {
        method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ type: "start" }),
      });
      if (response.ok) setActiveTopPanel(null);
    } catch { /* the veil shows the start failure; the panel just stays open */ }
    finally { setColdStarting(false); }
  }, [selectedSession?.id, coldStarting]);
  const toggleColdDirect = useCallback((direct: boolean) => {
    setColdDirectPref(direct);
    setColdDirect(direct);
  }, []);
  useEffect(() => {
    const sync = (e: Event) => {
      const direct = (e as CustomEvent<{ direct?: boolean }>).detail?.direct;
      setColdDirect(typeof direct === "boolean" ? direct : getColdDirectPref());
    };
    globalThis.addEventListener?.(COLD_DIRECT_PREF_EVENT, sync);
    return () => globalThis.removeEventListener?.(COLD_DIRECT_PREF_EVENT, sync);
  }, []);

  // Single active panel — only one dropdown open at a time
  const [activeTopPanel, setActiveTopPanel] = useState<"agents" | "branches" | "system" | "tools" | "session" | "language" | "theme" | "debug" | null>(null);
  const [topPanelPos, setTopPanelPos] = useState<{ top: number; left: number; width: number } | null>(null);

  useEffect(() => {
    if (!sessionHasBranches) {
      setActiveTopPanel((panel) => panel === "branches" ? null : panel);
    }
  }, [sessionHasBranches]);

  useEffect(() => {
    if (!activeSessionFamily) {
      setActiveTopPanel((panel) => panel === "agents" ? null : panel);
    }
  }, [activeSessionFamily]);

  useEffect(() => {
    if (rightPanelFullWidth) setActiveTopPanel(null);
  }, [rightPanelFullWidth]);

  const toggleTopPanel = useCallback((
    panel: "agents" | "branches" | "system" | "tools" | "session" | "language" | "theme" | "debug",
  ) => {
    if (isMobile) setSidebarOpen(false);
    setActiveTopPanel((cur) => cur === panel ? null : panel);
  }, [isMobile]);

  // The open panel closes on a press outside the top bar (Debug excepted) and on an Escape nothing
  // nearer took, never another panel that took its place. The Escape listener is on `document`, so it
  // runs after whatever is nearer and before the window's Stop shortcut, which a handled Escape skips.
  // Focus inside the panel leaves the page with it: once the panel is gone (the next frame), its
  // button gets it back, unless the user moved it meanwhile (focusIfLost).
  // The ⋯ menu closes alongside: it never stays open under a top-bar panel (fork's
  // app-center panel keeps the old mutual exclusion).
  useEffect(() => {
    if (!activeTopPanel) return;
    const close = () => {
      setMoreOpen(false);
      setActiveTopPanel((panel) => panel === activeTopPanel ? null : panel);
    };
    const handleKeyDown = createTopPanelEscapeListener(document, () => topBarRef.current, (restoreFocus) => {
      close();
      if (!restoreFocus) return;
      requestAnimationFrame(() => focusIfLost(
        document,
        topBarRef.current?.querySelector<HTMLElement>(`[data-top-panel-button="${activeTopPanel}"]`) ?? null,
      ));
    });
    const handlePointerDown = (event: PointerEvent) => {
      if (isPressOutside(event, topBarRef.current)) close();
    };
    const outsidePress = closesOnOutsidePress(activeTopPanel);
    document.addEventListener("keydown", handleKeyDown);
    if (outsidePress) document.addEventListener("pointerdown", handlePointerDown, true);
    return () => {
      document.removeEventListener("keydown", handleKeyDown);
      if (outsidePress) document.removeEventListener("pointerdown", handlePointerDown, true);
    };
  }, [activeTopPanel]);

  const handleSystemInfoToggle = useCallback((
    panel: "system" | "tools",
  ) => {
    const opening = activeTopPanel !== panel;
    toggleTopPanel(panel);
    // [上游 v0.21.0 融合] 加载走 toolbar feed 的 loadSystemInfo 动作（feed 内部自带
    // systemInfoLoading/防并发）；值的订阅在上方 useSyncExternalStore 解构。
    if (!opening) return;
    toolbarFeedRef.current?.loadSystemInfo();
  }, [activeTopPanel, toggleTopPanel]);

  const openSessionStatsPanel = useCallback(() => {
    if (isMobile) setSidebarOpen(false);
    // Idle sessions have no live state to read (the wrapper was idle-GC'd), so fetch
    // get_session_stats once when the panel opens to make sure the context % row has
    // a value (on mobile this is the only place to see it).
    sessionStatsRefresh?.();
    setActiveTopPanel("session");
  }, [isMobile, sessionStatsRefresh]);

  /** Collapse all top-bar dropdown panels (pi-web.ui service member closeTopPanels) —
   *  extension items inside a top-bar panel call this before opening another
   *  full-screen surface (e.g. the AI-usage report dock): a panel left open would
   *  cover the new surface on small screens (observed: only the tab header remained
   *  visible). Same semantics as the panel ✕ button (setActiveTopPanel(null)). */
  const closeTopPanels = useCallback(() => setActiveTopPanel(null), []);

  /** Registration channel for ChatWindow's "fetch latest session stats" callback
   *  (onSessionStatsRefresherRegister).
   *  ⚠️ Do NOT pass setSessionStatsRefresh directly as the registration function:
   *  ChatWindow registers a function, and React treats a function argument as a
   *  functional update handed straight to basicStateReducer and executes it
   *  immediately — opening a session would unexpectedly issue get_session_stats
   *  (and without a wrapper even cold-start the whole runtime; observed in prod:
   *  that is exactly how an idle wrapper was born), and the callback itself would
   *  never be stored in state (its return value undefined is what gets stored).
   *  Here an updater returns the callback itself, storing the "function" as a value. */
  const handleSessionStatsRefresherRegister = useCallback((refresher: (() => void) | null) => {
    if (!refresher) {
      setSessionStatsRefresh(null);
      return;
    }
    setSessionStatsRefresh(() => refresher);
  }, []);

  // Backend-usage refresher (§4-A7): forwarded into the pi-web-session-store slot
  // (the pi-web.session service's refreshBackendUsage reads it; no React state —
  // the slot is plain module scope, immune to stale closures).
  const handleBackendUsageRefresherRegister = useCallback((fn: (() => void) | null) => {
    setBackendUsageRefresher(fn);
  }, []);

  // The composer opens Settings too: a bare /mcp opens Settings › MCP (useAgentSession).
  const openSettingsSection = useCallback((section: SettingsSection) => {
    setSettingsOpenAtHome(false);
    setSettingsSection(section);
  }, []);

  const handleSidebarToggle = useCallback(() => {
    if (isMobile) {
      setActiveTopPanel(null);
    }
    setSidebarOpen((open) => {
      const next = toggleSidebarOpen({ open, desktopOpen: desktopSidebarOpenRef.current }, isMobile);
      desktopSidebarOpenRef.current = next.desktopOpen;
      return next.open;
    });
  }, [isMobile]);

  // On a phone the drawer and the right panel cover the page. Settings, over
  // them, has its own Back.
  const closeSidebar = useCallback(() => setSidebarOpen(false), []);
  const closeRightPanel = useCallback(() => setRightPanelOpen(false), []);
  useBackToClose(isMobile && sidebarOpen && !settingsSection, closeSidebar);
  useBackToClose(isMobile && rightPanelOpen && !settingsSection, closeRightPanel);

  const handleRightPanelToggle = useCallback(() => {
    if (isMobile) {
      setSidebarOpen(false);
      setActiveTopPanel(null);
    }
    setRightPanelOpen((open) => !open);
  }, [isMobile]);

  // Tri-state expand button: dock → wide (collapse sidebar, right panel absorbs
  // its width, chat width unchanged) → full → dock (restore the snapshot).
  // Outside the split band, or with the sidebar already closed, dock jumps
  // straight to full (the legacy two-state loop).
  const handleRightPanelExpandToggle = useCallback(() => {
    setActiveTopPanel(null);
    if (rightPanelSizeMode === "wide") {
      setRightPanelSizeMode("full");
      return;
    }
    if (rightPanelSizeMode === "full") {
      exitRightPanelWide(true);
      return;
    }
    const splitBand = typeof window !== "undefined" && window.innerWidth >= SPLIT_PANEL_MIN_WIDTH;
    if (splitBand && sidebarOpen) {
      wideSnapshotRef.current = { sidebarOpen: true, rightWidth: rightPanelWidthRef.current };
      widePendingWidthRef.current = sidebarWidthRef.current + rightPanelWidthRef.current;
      setSidebarOpen(false);
      setRightPanelSizeMode("wide");
      return;
    }
    setRightPanelSizeMode("full");
  }, [exitRightPanelWide, rightPanelSizeMode, sidebarOpen]);


  useEffect(() => {
    if (!activeTopPanel || !topBarRef.current) return;
    const el = topBarRef.current;
    const update = () => {
      const topBarRect = el.getBoundingClientRect();
      if ((activeTopPanel === "language" || activeTopPanel === "theme") && !isMobile) {
        // The language/theme button may have been folded into the "⋯" overflow
        // (no inline copy, ref is null) → anchor to the "⋯" button instead
        const anchor = activeTopPanel === "theme"
          ? (themeBtnRef.current ?? moreBtnRef.current)
          : (languageBtnRef.current ?? moreBtnRef.current);
        if (anchor) {
          const buttonRect = anchor.getBoundingClientRect();
          const width = Math.min(
            SELECTION_MENU_WIDTH,
            topBarRect.width,
          );
          const left = Math.min(
            buttonRect.left - 1,
            Math.max(topBarRect.left, topBarRect.right - width),
          );
          setTopPanelPos({ top: topBarRect.bottom, left, width });
          return;
        }
      }
      if (activeTopPanel === "agents") {
        setTopPanelPos({
          top: topBarRect.bottom,
          left: topBarRect.left,
          width: Math.min(AGENT_PANEL_WIDTH, topBarRect.width),
        });
        return;
      }
      setTopPanelPos({ top: topBarRect.bottom, left: topBarRect.left, width: topBarRect.width });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(el);
    if (languageBtnRef.current) ro.observe(languageBtnRef.current);
    if (moreBtnRef.current) ro.observe(moreBtnRef.current);
    if (themeBtnRef.current) ro.observe(themeBtnRef.current);
    return () => {
      ro.disconnect();
    };
  }, [activeTopPanel, isMobile]);

  // Keep up to MAX_KEPT_FILE_TABS file viewers mounted (hidden when inactive)
  // for instant switching; an evicted tab remounts from its viewerState.
  // Audio and video unmount when left, as before: a hidden player would keep
  // playing with no control in sight.
  const [fileTabs, setFileTabs] = useState<Tab[]>([]);

  // Subagent work tabs are session-scoped and transient: no persistence, and
  // they are dropped when the project changes (they belong to its sessions).
  // [上游 #1107 file workspace parking + #1129 subagent tab 融合] 驻留态与 agent 标签
  // 与本地 detached/keep-alive 体系并存：agent 项进 panelTabs，不进 detached 语义。
  // （上游 v0.21.0 的 keptFileTabIds 多挂载不采纳：fork 右栏 keep-alive 池
  //  panelKeepAlive/TabBody 已承载同一能力，见下方 FIFO 池与 C28 渲染区。）
  const [agentTabs, setAgentTabs] = useState<{ sessionId: string; label: string; side?: boolean }[]>([]);
  // Upstream side-tab persistence refs (#1469): side tabs follow their main session.
  const sideTabOwnerRef = useRef<string | null>(null);
  const sideTabsReadyRef = useRef(false);
  const sideTabsSavedOnWorkspaceSwitchRef = useRef(false);
  const [panelTabOrder, setPanelTabOrder] = useState<string[]>([]);
  // The main chat's long-lived extension UIs, one tab each while they are open (LongLivedUiTab).
  // [上游 v0.21.0 融合] web cards 长驻 UI 的宿主侧：feed 由 ChatWindow 交付，标签进
  // panelTabs（kind "extension"），开/关联动见下方 seenLongLivedTabsRef effect。
  const [longLivedUiFeed, setLongLivedUiFeed] = useState<LongLivedUiFeed | null>(null);
  const longLivedTabs = useSyncExternalStore(
    longLivedUiFeed?.subscribe ?? subscribeNowhere,
    longLivedUiFeed?.getTabs ?? noLongLivedUiTabs,
    noLongLivedUiTabs,
  );
  const [activeFileTabId, setActiveFileTabId] = useState<string | null>(null);
  // Tab-bar auto-reveal token (TabBar revealToken): incremented only on
  // "user-initiated open/activate" paths — opening a file/folder (select:true),
  // clicking a tab, opening a terminal, foregrounding a dock panel, re-docking a
  // detached tab. History restore (session tombstones opened silently in bulk with
  // select:false), its fallback activation, and close/detach fallback never increment —
  // background-opened tabs must not steal focus or move the tab-bar scroll position.
  const [fileTabRevealToken, setFileTabRevealToken] = useState(0);
  const revealFileTabOnOpen = useCallback(() => setFileTabRevealToken((n) => n + 1), []);

  // ═══ [floating-dialog extension tab-detach v0.6.0] tabHost two-state machine (plan §3/§5.1) ═══
  // detachedTabIds only records the "window" state (default is panel); not persisted —
  // after a refresh everything returns to panel (tabs are transient work objects, and
  // returning to the regular layout on refresh is a clean default; float-window
  // position memory is keyed by tabId and naturally expires when keys mismatch after
  // refresh). Single-instance invariant: a detached tab stays out of panelTabs, out of
  // the right panel's always-mounted list, and out of the content area — the window
  // list = existing tabs ∩ detached, structurally preventing double rendering.
  const [detachedTabIds, setDetachedTabIds] = useState<Set<string>>(new Set());
  // Right-panel content-area size at the instant of detach (initial geometry the
  // window grows out of in place; falls back to 720×480 if measurement fails).
  const rightPanelContentRef = useRef<HTMLDivElement | null>(null);
  const [detachInitGeom, setDetachInitGeom] = useState({ w: 720, h: 480 });
  // ═══ [tab-detach state end] ═══
  // Restore companion: the extension's _restoreSession opens historical files in the
  // background (select:false, leaving focus to the file the user just explicitly
  // opened — see the extension's registry.ts comment). When only panel expansion
  // triggered the restore there is no "just-opened file", which would leave the
  // "tabs exist but none active" empty state. This state-driven fallback: panel open,
  // tabs exist, none active → activate the last current tab (in the restore flow that
  // is the first restored historical file; when later files open, activeId is already
  // non-null and the guard guarantees no re-swap, so there is no timing race). The
  // single-remaining-tab activation is already handled by performCloseFileTab; this
  // state is unreachable outside the restore scenario and cannot steal user focus.
  // E2E-verified: expand → content renders, no empty-state hint.
  // This activation is a background fallback (not user-initiated) → fileTabRevealToken
  // is not incremented: the tab bar does not scroll, and a position the user manually
  // scrolled away from is not yanked back by history restore.
  useEffect(() => {
    // tab-detach: auto-activation only picks from tabs visible inside the panel (detached tabs take no right-panel activation slot)
    const visibleTabs = fileTabs.filter((t) => !detachedTabIds.has(t.id));
    if (!rightPanelOpen || visibleTabs.length === 0 || activeFileTabId !== null) return;
    setActiveFileTabId(visibleTabs[visibleTabs.length - 1].id);
  }, [activeFileTabId, fileTabs, detachedTabIds, rightPanelOpen]);
  // [extension] T2 takeover: workspace terminal tabs are kept (sessionStorage session-memory
  // semantics unchanged); tab content is decided by a three-layer TerminalPanelBridge
  // arbitration: the command-terminal extension's terminalDock takes priority; if the
  // manifest is ready and nobody claims takeover → fall back to the native PTY panel
  // (lib/terminal-manager + /api/terminal, see docs/terminal.md).
  const [terminalTabs, setTerminalTabs] = useState<TerminalTab[]>([]);
  const [terminalsRestored, setTerminalsRestored] = useState(false);

  // ═══ [floating-dialog extension dock v0.5.0 batch A, 2026-09-08 re-added] right-panel dock tabs ═══
  // ⚠ This block (dockPanelStates mirror / panelTabs dock derivation / present-change
  // open coupling / activation fallback) was once lost entirely in a historical
  // upstream merge (the handleCloseFileTab consumer and content dispatch survived but
  // were unreachable). When re-adding, keep the whole block together; do not split it
  // when editing AppShell — see the float-dock plan doc §4.3/§11.
  // Data flow: the floating-dialog extension's dock.ts (or the _shared/ext-float-dock.ts
  // fallback store when float is not installed) emits `piwe-float-present-change` →
  // the host mirrors the shape → the derived surface renders only items in state
  // docked:right-panel as tabs (id "dock:<extId>:<itemId>"); the host imports zero
  // extension code (the decoupling channel = the same-named event + the
  // `piwe-float-present-command` command event; see the dock branch of handleCloseFileTab).
  const rightDockItems = useExtSlotItems("rightFileDock").filter(hasExtRender);
  // Extension-level metadata (manifest name/icon) — used to label the extension in panels
  // and as the dock-tab icon fallback (entry meta.icon absent → manifest icon).
  const extMetas = useExtMetas();
  const [dockPanelStates, setDockPanelStates] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    const onPresent = (e: Event) => {
      const detail = (e as CustomEvent<{ key: string; state: string; auto?: boolean }>).detail;
      if (!detail?.key) return;
      setDockPanelStates((prev) => {
        const next = new Map(prev);
        if (detail.state === "closed") {
          // ✕ (after TabBar ✕ converts to a command event the state machine echoes
          // closed): activation rests on the closed dock tab → fall back to other
          // dock:right-panel tabs / the most recent file/terminal tab (same fallback
          // semantics as performCloseFileTab). No visible tab left in the right panel
          // → collapse the panel (closing the last tab auto-collapses, no "no open
          // files" empty state is left behind).
          const wasRightPanelTab = prev.get(detail.key) === "docked:right-panel";
          next.delete(detail.key);
          const remainingDockIds = [...next.entries()]
            .filter(([, state]) => state === "docked:right-panel")
            .map(([key]) => `dock:${key}`);
          setActiveFileTabId((cur) => {
            if (cur !== `dock:${detail.key}`) return cur;
            return remainingDockIds.at(-1) ?? fileTabs.at(-1)?.id ?? terminalTabs.at(-1)?.id ?? lastAgentTabId(agentTabs) ?? null;
          });
          if (wasRightPanelTab && remainingDockIds.length === 0 && fileTabs.length === 0 && terminalTabs.length === 0 && agentTabs.length === 0) {
            setRightPanelOpen(false);
          }
        } else {
          next.set(detail.key, detail.state);
        }
        return next;
      });
      // Open coupling (triggered only by explicit dock commands; same-state idempotent
      // dispatches emit no event → repeated open/floating after manually collapsing the
      // right panel will not wrongly re-expand it): auto-expand the right panel and
      // activate the corresponding dock tab.
      if (detail.state === "docked:right-panel") {
        // auto = restorative re-dock (persisted file/folder instances replayed against
        // their dockpref after refresh, or the editor's session-files tombstone restore
        // opening history in the background with select:false). Two things a restorative
        // presentation must NOT do:
        //
        // 1) steal the active tab. The restore replays every historical file/folder a few
        //    hundred ms AFTER the user's own open (chat file link / tree / tab click), so
        //    unconditionally activating the restored dock tab yanked focus off the file the
        //    user just opened ("opened my file but the panel shows an old doc"). Only fill
        //    an empty slot — a cold tab with no active tab at all still comes up with a
        //    restored panel; the previously active dock tab survives a refresh on its own
        //    via the sessionStorage tab-session restore.
        // 2) pull the panel up. The right panel's open state is itself persisted per tab
        //    (TERMINAL_TABS_KEY: saved.open, restored above with the terminal tabs), so a
        //    user who collapsed the right panel keeps it collapsed across refresh — a
        //    restorative dock must not pop it back open (same ruling as the small-screen
        //    overlay gating this branch used to do).
        if (detail.auto) {
          setActiveFileTabId((cur) => cur ?? `dock:${detail.key}`);
          return;
        }
        setRightPanelOpen(true);
        revealFileTabOnOpen(); // dock panel opened from the toolbar/extension → bring the target tab into view
        setActiveFileTabId(`dock:${detail.key}`);
      }
      // Left-panel dock coupling (right-panel semantics mirrored for the left): when a
      // panel docks into a left-panel block (docked:sidebar:*), expand the sidebar
      // proactively — on small screens the sidebar is hidden as an overlay drawer by
      // default (collapsed on mobile load), and without expanding it the user cannot
      // see a panel docked there via plan/task buttons at all; on desktop the sidebar
      // is always open and setSidebarOpen(true) is idempotent with no side effects.
      // The legacy sidebar-explorer value is handled as well.
      // auto flag = non-user-initiated restorative stacking (autoDock persistent
      // blocks restored after refresh) → do not expand (otherwise the drawer would be
      // wrongly pulled up by restorative stacking after load, breaking the "collapsed
      // on mobile load" design).
      if (!detail.auto && (detail.state === "docked:sidebar-explorer" || detail.state.startsWith("docked:sidebar:"))) {
        setSidebarOpen(true);
        // Docking into a COLLAPSED block keeps the panel invisible even with the
        // sidebar open — expand the target block on first dock (same contract as the
        // activate branch below; block key = the present key for docked:sidebar:<key>).
        if (detail.state.startsWith("docked:sidebar:")) {
          const blockKey = detail.state.slice("docked:sidebar:".length);
          if (blockKey) {
            try {
              localStorage.setItem(`pi:sidebar-dock:collapsed:${blockKey}`, "0");
              window.dispatchEvent(new CustomEvent("pi:sidebar-dock:collapsed-changed", { detail: { key: blockKey, collapsed: false } }));
            } catch { /* ignore */ }
          }
        }
      }
    };
    window.addEventListener("piwe-float-present-change", onPresent);
    // v3.1 activation coupling: re-open/dock of an already-docked panel into the same
    // zone (no state transition, no change event) → the state machine emits activate —
    // expand the right panel and bring the corresponding tab to front (fixes "toolbar
    // re-open of a background dock does not bring it forward").
    // Only fires in docked state; floating is idempotent and emits no event, so
    // "re-opening a float after manually collapsing the right panel does not wrongly
    // expand it" is preserved.
    const onActivate = (e: Event) => {
      const detail = (e as CustomEvent<{ key: string; state: string; auto?: boolean }>).detail;
      if (!detail?.key || !detail.state?.startsWith("docked:")) return;
      // Restorative activation (auto: autoDock/project coupling replay after refresh)
      // expands no panel: small-screen right-panel/sidebar overlays are not pulled up
      // by the load process (same semantics as the auto gating in onPresent above).
      if (detail.auto) return;
      // Left-panel dock same-state re-activation (panel already docked in the sidebar,
      // repeated open/switch back): expand the sidebar to pull up the small-screen
      // overlay drawer — same semantics as the right-panel activation coupling below
      // (the sidebar has no tab slot; expanding is all that is needed).
      if (detail.state === "docked:sidebar-explorer" || detail.state.startsWith("docked:sidebar:")) {
        setSidebarOpen(true);
        // The sidebar has no per-panel tab: activation must also EXPAND the target
        // dock block, or a collapsed block (e.g. the fleet's) swallows the re-open
        // silently — the panel is "present" but nothing becomes visible. Block
        // collapse lives in the dock stack's localStorage contract
        // (pi:sidebar-dock:collapsed:<blockKey> + collapsed-changed event; the block
        // key equals the present key for docked:sidebar:<key> panels).
        if (detail.state.startsWith("docked:sidebar:")) {
          const blockKey = detail.state.slice("docked:sidebar:".length);
          if (blockKey) {
            try {
              localStorage.setItem(`pi:sidebar-dock:collapsed:${blockKey}`, "0");
              window.dispatchEvent(new CustomEvent("pi:sidebar-dock:collapsed-changed", { detail: { key: blockKey, collapsed: false } }));
            } catch { /* ignore */ }
          }
        }
        return;
      }
      if (!detail.state.startsWith("docked:right-panel")) return;
      setRightPanelOpen(true);
      revealFileTabOnOpen(); // re-opening an already-docked panel brings it to front (user action) → bring the target tab into view
      setActiveFileTabId(`dock:${detail.key}`);
    };
    window.addEventListener("piwe-float-present-activate", onActivate);
    return () => {
      window.removeEventListener("piwe-float-present-change", onPresent);
      window.removeEventListener("piwe-float-present-activate", onActivate);
    };
  }, [fileTabs, terminalTabs, agentTabs, isMobile, revealFileTabOnOpen]);
  // ═══ [floating-dialog extension dock batch A re-add end] ═══

  const panelTabs: Tab[] = orderPanelTabs([
    // detached tabs stay out of the right-panel render surface (rendered only once in
    // the detached window — single-instance invariant §3)
    ...fileTabs.filter((t) => !detachedTabIds.has(t.id)),
    ...terminalTabs.filter((t) => !detachedTabIds.has(t.id)).map((tab) => ({
      id: tab.id,
      label: terminalTabLabel(tab, getFileName(tab.cwd) || tab.cwd),
      filePath: tab.cwd,
      kind: "terminal" as const,
      closing: Boolean(tab.closing),
    // dock tabs (batch A): only items in docked:right-panel state render as tabs —
    // ✕ close → the state machine echoes closed → mirror delete → the tab disappears;
    // floating/closed/sidebar-docked occupy no tab slot. Activation reuses
    // activeFileTabId (terminal tab precedent) and stays out of fileTabs/terminalTabs
    // state (zero dedicated state).
    })),
    ...rightDockItems
      .filter((it) => dockPanelStates.get(it.id) === "docked:right-panel")
      .map((it) => ({ id: `dock:${it.id}`, label: translateExtItemText(it.extId, it.meta?.title) || translateExtItemText(it.extId, it.meta?.label) || it.extId || it.id, filePath: "", kind: "dock" as const,
        // Tab icon: the registering entry's meta.icon ({svg} / ".svg" path / emoji) when
        // declared; otherwise falls back to the extension's manifest icon (every extension
        // ships one, typically "icon.svg" — CSS-mask render, follows currentColor) so each
        // docked panel shows its own extension identity instead of the generic grid glyph.
        // Extensions still override per-panel via meta.icon.
        icon: it.meta?.icon ?? extMetas[it.extId ?? ""]?.icon ?? undefined, extId: it.extId })),
    // [上游 #1129/#1469] 子代理工作 tab + side chat tab：panel 承载与 handleOpenSubagentTab 挂载同源
    ...agentTabs.map((tab) => {
      const session = tab.side ? sessionCatalog.find((item) => item.id === tab.sessionId) : undefined;
      const label = session ? sideChatTitle(session, translate("agentSwitcher.sideChat"), activeSessionFamily?.subagents ?? []) : tab.label;
      return {
        id: `agent:${tab.sessionId}`,
        label,
        filePath: label,
        kind: (tab.side ? "side" : "agent") as "agent" | "side",
      };
    }),
    ...longLivedTabs.map((tab) => ({
      id: tab.id,
      label: tab.label || translate("chat.extensionPanel"),
      filePath: tab.label || translate("chat.extensionPanel"),
      kind: "extension" as const,
    })),
  ], panelTabOrder);
  // A closed tab leaves the saved order, so reopening it appends it like any new tab.
  // A key that changes only with the ids, in JSON: a file tab's id holds its path, and a
  // path may hold any character a separator could be.
  const panelTabIdsKey = JSON.stringify(panelTabs.map((tab) => tab.id));
  // The strip's tabs in the order it shows them: a closed shown tab gives way to the last one left.
  const panelStripIds = useMemo(() => JSON.parse(panelTabIdsKey) as string[], [panelTabIdsKey]);
  useEffect(() => {
    const open = new Set(panelStripIds);
    setPanelTabOrder((order) => order.every((id) => open.has(id)) ? order : order.filter((id) => open.has(id)));
  }, [panelStripIds]);
  // Detached-window list = existing tabs ∩ detached (file/folder/terminal; dock tab
  // detaching goes through the state machine's present float, not this list). Removing
  // a tab removes its window (performCloseFileTab need not know about detached).
  const fileWorkspaceStatesRef = useRef(new Map<string, ParkedFileWorkspace>());
  // Bumped on every workspace switch. The active viewer reports its state as
  // it unmounts, tagged with the generation it rendered in, so the report of a
  // tab just parked goes to its workspace, not to a same-path tab restored.
  const [fileWorkspaceGeneration, setFileWorkspaceGeneration] = useState(0);
  const fileWorkspaceGenerationRef = useRef(0);

  const detachedWindows: Tab[] = [
    ...fileTabs,
    ...terminalTabs.map((tab) => ({
      id: tab.id,
      label: getFileName(tab.cwd) || tab.cwd,
      filePath: tab.cwd,
      kind: "terminal" as const,
      closing: tab.closing,
      restored: tab.restored,
    })),
  ].filter((t) => detachedTabIds.has(t.id));

  // ── [right-panel tab keep-alive pool] FIFO keep-alive for file/folder/dock tabs
  //   (see the right-dock keep-alive plan doc). The tombstone approach exists because
  //   the right-panel content area mounts only the active tab's TabBody (switching
  //   fully unloads/remounts Monaco). Pool semantics: the most recently activated
  //   non-terminal tabs stay mounted (hidden for inactive ones), oldest evicted FIFO
  //   past the cap; an evicted tab falls back to reload semantics the next time it is
  //   switched to (EditorApp unmount cleanup still writes cache + dispose). Default
  //   cap 5, overridable via localStorage.
  const [panelKeepAlive, setPanelKeepAlive] = useState<string[]>([]);
  // Freshest panelTabs snapshot (synced each render; the keep-alive effect reads the
  // latest id set through it instead of listing panelTabs — a new reference every
  // frame — in deps; reading a ref does not trip exhaustive-deps, standard React pattern)
  const panelTabsRef = useRef(panelTabs);
  panelTabsRef.current = panelTabs;
  useEffect(() => {
    if (!activeFileTabId) return;
    if (terminalTabs.some((t) => t.id === activeFileTabId)) return; // terminal has its own always-mounted container; not pooled
    if (activeFileTabId.startsWith(LONG_LIVED_UI_TAB_PREFIX)) return; // extension: tabs mount via LongLivedUiTab，不进池（上游 v0.21.0 融合）
    setPanelKeepAlive((prev) => {
      // Drop the current active first (it is re-appended below) + drop stale ids of
      // closed/detached tabs (not in panelTabs; the render layer already filters them,
      // this keeps dead ids from occupying the pool. When a non-active tab closes the
      // active id is unchanged and this effect does not re-run, so a dead id lingers
      // until the next activation switch cleans it up — no visible impact).
      const ids = new Set(panelTabsRef.current.map((t) => t.id));
      const next = prev.filter((id) => id !== activeFileTabId && ids.has(id));
      next.push(activeFileTabId); // append = most recently used
      let max = RIGHT_PANEL_ALIVE_MAX;
      try {
        const n = parseInt(localStorage.getItem(RIGHT_PANEL_ALIVE_KEY) ?? "", 10);
        if (Number.isFinite(n) && n >= 0) max = n;
      } catch { /* ignore */ }
      while (next.length > max) {
        const oldest = next.shift();
        if (oldest === activeFileTabId) break; // never evict the current active tab
      }
      return next;
    });
  }, [activeFileTabId, terminalTabs]);

  // Before the first paint: a plain effect's update has React's idle priority
  // on load, and the panel came after the chat. Not the states' own start: the
  // sidebar's width is restored first, with the panel closed, or it would be cut
  // to what a panel of the default width leaves, and saved so.
  useLayoutEffect(() => {
    try {
      const saved = restoreTerminalTabs(window.sessionStorage.getItem(TERMINAL_TABS_KEY));
      setTerminalTabs(saved.tabs);
      if (saved.activeId) {
        setActiveFileTabId(saved.activeId);
        // Small screens: the right panel is a full-screen overlay drawer — remembered
        // open state must not pull it up on load (isMobile is still the desktop
        // hydration snapshot here, hence the imperative query).
        setRightPanelOpen(saved.open && !isMobileViewport());
      }
    } catch { /* storage is optional */ }
    setTerminalsRestored(true);
  }, []);

  useEffect(() => {
    if (!terminalsRestored) return;
    try {
      const payload = JSON.stringify({
        tabs: terminalTabs.map(({ id, cwd, n }) => ({ id, cwd, n })),
        activeId: activeFileTabId,
        open: rightPanelOpen,
      });
      window.sessionStorage.setItem(TERMINAL_TABS_KEY, payload);
    } catch { /* storage is optional */ }
  }, [terminalTabs, activeFileTabId, rightPanelOpen, terminalsRestored]);

  const rememberSideTabs = useCallback((key: string) => {
    try {
      const tabs = agentTabs.filter((tab) => tab.side);
      // A session without side tabs keeps no entry: one per visited session otherwise.
      if (!tabs.length) {
        window.sessionStorage.removeItem(sideTabsKey(key));
        return;
      }
      window.sessionStorage.setItem(sideTabsKey(key), JSON.stringify({
        tabs,
        activeId: tabs.some((tab) => `agent:${tab.sessionId}` === activeFileTabId) ? activeFileTabId : null,
        open: rightPanelOpen,
      }));
    } catch { /* storage is optional */ }
  }, [agentTabs, activeFileTabId, rightPanelOpen]);

  const handleFileViewerStateChange = useCallback((
    generation: number,
    tabId: string,
    viewerRevision: number,
    viewerState: FileViewerState,
  ) => {
    if (generation !== fileWorkspaceGenerationRef.current) {
      saveParkedFileViewerState(fileWorkspaceStatesRef.current, generation, tabId, viewerRevision, viewerState);
      return;
    }
    setFileTabs((prev) => saveFileViewerState(prev, tabId, viewerRevision, viewerState));
  }, []);

  const changeFileWorkspace = useCallback((currentKey: string | null, nextKey: string) => {
    if (currentKey === nextKey) return;
    const activeFileId = activeFileTabId?.startsWith("file:") ? activeFileTabId : null;
    const next = switchFileWorkspace(fileWorkspaceStatesRef.current, currentKey, nextKey, {
      tabs: fileTabs,
      activeTabId: activeFileId,
      open: rightPanelOpen && Boolean(activeFileId),
    }, fileWorkspaceGenerationRef.current);
    fileWorkspaceGenerationRef.current += 1;
    setFileWorkspaceGeneration(fileWorkspaceGenerationRef.current);
    setFileTabs(next.tabs);
    // Subagent tabs are project-scoped; side tabs are saved under their main session.
    setAgentTabs((tabs) => tabs.filter((tab) => tab.side));
    if (sideTabsReadyRef.current && sideTabOwnerRef.current) {
      rememberSideTabs(sideTabOwnerRef.current);
      sideTabsSavedOnWorkspaceSwitchRef.current = true;
    }
    // Terminal tabs span workspaces and keep control of the panel while active.
    if (!activeFileTabId || activeFileId || activeFileTabId.startsWith("agent:")) {
      setActiveFileTabId(next.activeTabId);
      // The page's first project parks nothing: a panel opened before it was known stays open.
      if (currentKey) setRightPanelOpen(next.open);
    }
  }, [activeFileTabId, fileTabs, rememberSideTabs, rightPanelOpen]);

  // Same path format as the chat input's @ autocomplete.
  const handleAtMention = useCallback((relativePath: string, isDir: boolean) => {
    chatInputRef.current?.insertText(buildAtMentionText(relativePath, isDir));
    if (isMobile) { setRightPanelOpen(false); setSidebarOpen(false); }
  }, [isMobile]);


  const handleAtMentions = useCallback((entries: Array<{ path: string; isDir: boolean }>) => {
    const mentions = buildAtMentionsText(entries);
    if (mentions) chatInputRef.current?.insertText(mentions);
    if (isMobile) { setRightPanelOpen(false); setSidebarOpen(false); }
  }, [isMobile]);

  const handleFileLineMention = useCallback((relativePath: string, startLine: number, endLine: number) => {
    chatInputRef.current?.insertText(buildFileLineMentionText(relativePath, startLine, endLine));
    if (isMobile) { setRightPanelOpen(false); setSidebarOpen(false); }
  }, [isMobile]);

  // Reveal a directory in the sidebar file tree (from an @ mention popover).
  const handleRevealDir = useCallback((absPath: string) => {
    fileExplorerRef.current?.revealPath(absPath);
    setSidebarOpen(true);
  }, []);

  // Reveal a file in the sidebar file tree (message / file-chip context menu).
  const handleRevealFile = useCallback((absPath: string) => {
    fileExplorerRef.current?.revealPath(absPath);
    if (isMobile) setRightPanelOpen(false);
    setSidebarOpen(true);
  }, [isMobile]);

  const initialSessionId = initialNavigation.sessionId;
  const [activeCwd, setActiveCwd] = useState<string | null>(null);
  // Unified session-state service (P3): source marker of the most recent session-state
  // change (for diagnostics/extension decisions, e.g. url-failed = the URL ?session=
  // was invalid).
  const sessionSourceRef = useRef<PiWebSessionSource>(initialNavigation.sessionId ? "url" : "initial");
  const activeProjectKeyRef = useRef<string | null>(null);
  const initialLinkedSessionId = linkedSessionId(initialNavigation);
  // True once the initial ?session= URL param has been resolved (or confirmed absent)
  const [initialSessionRestored, setInitialSessionRestoredState] = useState<boolean>(() => !initialSessionId);
  // Mirror ref written in the same task as the setter: the takeover-mode sidebar
  // (session-manager SidebarContentDock) invokes onCwdChange synchronously right after
  // onInitialRestoreDone() — before React re-renders — with its onCwdChangeRef still
  // holding the previous commit's handleCwdChange closure. Guards must therefore read
  // this ref (logical state), not the closure value (render state), or the failed
  // ?session= restore leaves the shell stuck on the quickstart placeholder forever.
  const initialSessionRestoredRef = useRef(initialSessionRestored);
  const setInitialSessionRestored = useCallback((v: boolean | ((prev: boolean) => boolean)) => {
    initialSessionRestoredRef.current = typeof v === "function" ? v(initialSessionRestoredRef.current) : v;
    setInitialSessionRestoredState(v);
  }, []);
  // [restore watchdog] The ?session= restore normally settles in well under a second.
  // If it is still pending after the grace period (an extension hot-reload window can
  // stall the sidebar lists / by-id fetches), surface a retry affordance under the
  // placeholder instead of an endless spinner. The placeholder clears by itself if
  // the restore lands late, so this is purely additive UI.
  const [restoreStalled, setRestoreStalled] = useState(false);
  useEffect(() => {
    if (initialSessionRestored || !initialSessionId) {
      setRestoreStalled(false);
      return;
    }
    const t = setTimeout(() => setRestoreStalled(true), 15000);
    return () => clearTimeout(t);
  }, [initialSessionRestored, initialSessionId]);
  const sideTabOwner = activeSessionFamily?.root.id ?? null;
  useEffect(() => {
    if (!catalogLoaded || !initialSessionRestored) return;
    // [terminal-restore race] 同一 mount 批次内 effect 共享同一渲染快照：终端恢复 effect
    // （TERMINAL_TABS_KEY）先排队 setState，本 effect 后跑时读到的 activeFileTabId 仍是初始
    // null —— 若此时执行覆盖分支，会用 null/false 覆盖掉已排队的终端 tab 激活与右栏打开，
    // 导致恢复的终端 tab 永远不 active（materialize 不触发 → 空壳），且持久化 effect 随后
    // 把污染状态写回 storage，每次刷新复发。等 terminalsRestored（下一轮快照已含终端恢复值）
    // 再跑，让位但不丢语义；依赖数组同步补 terminalsRestored。
    if (!terminalsRestored) return;
    const previous = sideTabOwnerRef.current;
    if (!sideTabsReadyRef.current || previous !== sideTabOwner) {
      if (sideTabsReadyRef.current && previous && !sideTabsSavedOnWorkspaceSwitchRef.current) rememberSideTabs(previous);
      sideTabsSavedOnWorkspaceSwitchRef.current = false;
      sideTabsReadyRef.current = true;
      sideTabOwnerRef.current = sideTabOwner;
      let restored = { tabs: [] as { sessionId: string; label: string; side: true }[], activeId: null as string | null, open: false };
      if (sideTabOwner) {
        try { restored = restoreSideTabs(window.sessionStorage.getItem(sideTabsKey(sideTabOwner)), sideTabOwner, sessionCatalog); }
        catch { /* storage is optional */ }
      }
      setAgentTabs((tabs) => [...tabs.filter((tab) => !tab.side), ...restored.tabs]);
      const nextId = restored.activeId === `agent:${selectedSession?.id}` ? null : restored.activeId;
      if (nextId || activeFileTabId?.startsWith("agent:") || !activeFileTabId) {
        // With no session before (the page's load, a new chat) an empty panel lost no tab.
        const staysOpen = !previous && !activeFileTabId && rightPanelOpen;
        setActiveFileTabId(nextId ?? fileTabs.at(-1)?.id ?? terminalTabs.at(-1)?.id ?? null);
        setRightPanelOpen(staysOpen || (nextId ? restored.open : Boolean(fileTabs.length || terminalTabs.length) && rightPanelOpen));
      }
      return;
    }
    if (sideTabOwner) rememberSideTabs(sideTabOwner);
    sideTabsSavedOnWorkspaceSwitchRef.current = false;
  }, [activeFileTabId, catalogLoaded, fileTabs, initialSessionRestored, rememberSideTabs, rightPanelOpen, selectedSession?.id, sessionCatalog, sideTabOwner, terminalTabs, terminalsRestored]);
  // sessionStorage is empty during SSR. Applying the tab's remembered session
  // in the useState initializer made the first client tree differ from the
  // server HTML (sidebar "select project" vs ""). Restore after mount instead.
  useLayoutEffect(() => {
    const next = withTabOpen(initialNavigation, getTabOpen());
    if (next === initialNavigation) return;
    setInitialNavigation(next);
    if (next.sessionId) setInitialSessionRestored(false);
  }, [initialNavigation, setInitialSessionRestored]);
  // Suppresses sessionKey bump in handleCwdChange during the initial URL restore
  const suppressCwdBumpRef = useRef(false);
  // The session restored from ?session= is the authoritative pick for this page
  // load: the last-open memory (shared localStorage, possibly rewritten by
  // another window) must not yank it afterwards. The fallback sidebar → dock
  // takeover handoff re-notifies the same cwd, and an identity mismatch in
  // handleCwdChange misreads that as a project switch, firing
  // restoreWorkspaceContext — on refresh this surfaced as "every session URL
  // lands on the same fixed session". Cleared by a real user session pick or a
  // genuine cross-project switch (different cwd).
  const urlRestoredSessionRef = useRef<{ id: string; cwd: string | null } | null>(
    initialSessionId ? { id: initialSessionId, cwd: null } : null,
  );
  // [上游 v0.21.0 融合 #1879] One-shot: after a missing folder is forgotten (the
  // "start a new session" button on the error screen) the sidebar's next cwd adoption
  // must not restore that project's remembered session on top of the fresh composer.
  const skipWorkspaceRestoreRef = useRef(false);
  // Guards the async workspace restore so a slow response from an earlier
  // switch cannot resurrect a session into a project the user already left.
  const workspaceRestoreTokenRef = useRef(0);
  // Latest pending ?session= id for the 404 cleanup inside handleOpenSession:
  // some restore callers race past the initialRestore flag, so the failed id
  // matching the URL param is the reliable signal.
  const initialSessionIdRef = useRef<string | null>(initialSessionId);
  initialSessionIdRef.current = initialSessionId;

  const invalidateWorkspaceRestore = useCallback(() => {
    workspaceRestoreTokenRef.current += 1;
  }, []);

  // Unified session-state service (P3): derive a snapshot and publish it on real
  // changes (publish internally dedupes on the phase/requestedId/sessionId/session
  // summary, so repeated renders have no side effects).
  useEffect(() => {
    const phase = selectedSession
      ? "active"
      : (initialSessionId && !initialSessionRestored)
        ? "resolving"
        : "none";
    publishSessionState({
      phase,
      requestedId: initialSessionId ?? null,
      sessionId: selectedSession?.id ?? null,
      session: selectedSession
        ? {
            id: selectedSession.id,
            cwd: selectedSession.cwd,
            name: selectedSession.name,
            firstMessage: selectedSession.firstMessage,
          }
        : null,
      // source normalization: while a URL ?session= exists but has not yet been
      // attributed by any handler, the resolving phase records "url" (initial only
      // applies to the first frame without a URL session).
      source: sessionSourceRef.current === "initial" && initialSessionId
        ? "url"
        : sessionSourceRef.current,
    });
  }, [selectedSession, initialSessionId, initialSessionRestored]);

  // Persist every active-session transition, including new and forked sessions
  // that bypass the sidebar selection handler. Transient sessions do not yet
  // carry projectKey, so use the active project identity until hydration.
  // The workspace memory is shared by every tab; the tab memory keeps this
  // tab's own session so a reload does not follow another tab's last pick.
  // New session is a selection too: remember the composer cwd so reload stays
  // on that UI instead of resurrecting the previous chat.
  useEffect(() => {
    if (selectedSession) {
      const projectKey = selectedSession.projectKey
        ?? activeProjectKeyRef.current
        ?? workspaceKeyOf(selectedSession);
      setLastOpenSession(projectKey, selectedSession.id);
      setTabOpenSession(selectedSession.id);
      return;
    }
    if (newSessionCwd) setTabOpenNewSession(newSessionCwd);
  }, [newSessionCwd, selectedSession]);

  // Expose the current session cwd for the global emergency indicator
  // (ExtErrorIndicator 🚑 → /api/emergency); null when there is no session
  // (emergency entries are user-filled or go through global-error)
  useEffect(() => {
    (window as unknown as { __piWebCwd?: string | null }).__piWebCwd = selectedSession?.cwd ?? null;
  }, [selectedSession]);

  useEffect(() => {
    const requestedCwd = initialNavigation.requestedCwd;
    if (!requestedCwd) return;

    const controller = new AbortController();
    setInitialCwdStatus("validating");
    setInitialCwdError(null);

    // Only a definite "does not exist" forgets the folder: a server that is
    // restarting or a folder it could not read keeps it for the next reload.
    let missing = false;
    void fetch(apiUrl("/api/cwd/validate"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: requestedCwd }),
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json().catch(() => ({})) as { cwd?: string; error?: string };
        if (!response.ok || !data.cwd) {
          missing = missingCwdFromBody(data) !== null;
          throw new Error(data.error ?? `HTTP ${response.status}`);
        }

        // The sidebar will notify us when it adopts this cwd. Avoid remounting
        // the just-created empty chat during that initial synchronization.
        suppressCwdBumpRef.current = true;
        // If a live fresh composer already exists for the same cwd (handleCwdChange
        // already generated the uuid), do not overwrite it: avoids draftId jitter
        // scattering one input across multiple new: slots (draft scatter).
        const draftId = activeNewSessionDraftKeyRef.current
          && activeNewSessionDraftKeyRef.current.startsWith(`new:`)
          && activeNewSessionDraftKeyRef.current.endsWith(`:${data.cwd}`)
          ? activeNewSessionDraftKeyRef.current.slice(4, activeNewSessionDraftKeyRef.current.length - data.cwd.length - 1)
          : `initial-${requestedCwd}`;
        const draftKey = newSessionDraftKeyFor(draftId, data.cwd);
        // The draft this cwd's fresh composer had before a reload comes back.
        restoreNewSessionDraft(data.cwd, draftKey);
        setNewSessionDraftId(draftId);
        activeNewSessionDraftKeyRef.current = draftKey;
        setNewSessionCwd(data.cwd);
        setInitialCwdStatus("ready");
        // [URL 规范] cwd 不进 URL（本地路径不入地址栏）：刷新恢复由 tab-session
        // （pi-web:tab-open-session kind:"new"）承载，无需把工作区路径写回 query。
      })
      .catch((error: unknown) => {
        if (controller.signal.aborted) return;
        // The folder is gone: name it once, and forget it.
        if (missing) forgetRequestedCwd(requestedCwd, router);
        setInitialCwdError(errorMessage(error));
        setInitialCwdStatus("error");
      });

    return () => controller.abort();
  }, [initialNavigation, router]);

  // Restore the workspace's last open session after switching to it. Called
  // from handleCwdChange once the outgoing context has been reset. The session
  // is looked up against the live list so a deleted or drifted session falls
  // back to the default welcome page instead of erroring.
  const restoreWorkspaceContext = useCallback((projectKey: string, cwd: string) => {
    // While a ?session= restore is authoritative for this page load, the
    // last-open memory must not override it: that memory is shared across
    // windows and usually points at whichever session another window has
    // open — overriding it is exactly the "refresh ignores my session URL"
    // bug. A genuine user switch clears the guard first (see handleCwdChange).
    if (urlRestoredSessionRef.current) return;
    const token = ++workspaceRestoreTokenRef.current;
    const lastOpenSessionId = getLastOpenSession(projectKey);
    if (!lastOpenSessionId) return;
    const adopt = (d: { sessions: SessionInfo[] } | null) => {
      if (token !== workspaceRestoreTokenRef.current) return; // stale switch
      const s = d?.sessions.find((x) => x.id === lastOpenSessionId);
      if (!s) {
        // The list loaded but the remembered session is gone — forget it.
        // When the list itself failed (d === null) keep the memory so a
        // later switch retries the restore.
        if (d) clearLastOpen(projectKey);
        return;
      }
      if (workspaceKeyOf(s) !== projectKey) {
        // Defensive: the remembered session drifted out of this workspace.
        clearLastOpen(projectKey);
        return;
      }
      // Keep the temporary composer's draft in its cwd, even when the
      // remembered session belongs to another worktree of this project
      // (upstream #1107; via the keeper's rekey).
      const activeDraftKey = activeNewSessionDraftKeyRef.current;
      parkNewSessionDraft(activeDraftKey, cwd, newSessionChoicesRef.current, newSessionOptionsRef.current);
      activeNewSessionDraftKeyRef.current = null;
      sessionSourceRef.current = "restore";
      // Selecting the session must remount the chat with the session
      // present: useAgentSession loads content in a mount-only effect, so
      // the null-session welcome mount from the switch would never load
      // the restored session's messages.
      setSelectedSession(s);
      setSessionKey((k) => k + 1);
      if (new URLSearchParams(window.location.search).get("session") !== s.id) {
        replaceLocationIfChanged(router, `?session=${encodeURIComponent(s.id)}`, { scroll: false });
      }
    };
    // Fast path: the sidebar already delivered the catalogue — restore
    // without waiting on a fresh /api/sessions round trip.
    if (sessionCatalogRef.current.length > 0) {
      adopt({ sessions: sessionCatalogRef.current });
      return;
    }
    // Shared list network layer (coalescing + 3s TTL + ETag/304): this fallback
    // used to fire its own bare full-list fetch alongside the sidebar's.
    void fetchSessionsList("/api/sessions")
      .then(adopt)
      .catch(() => {
        // Network hiccup: keep the remembered session for a later retry.
      });
  }, [router]);

  /** The last user pick: its project key and cwd. The sidebar's cwd notification for
   *  that pick must not be read as a user project switch (that path tears the just
   *  selected session down and clears ?session=). One-shot: the first notification
   *  consumes it, and it only suppresses when it actually matches the pick — a later
   *  genuine switch arrives with another project/cwd and runs normally. */
  const pickedSessionSyncRef = useRef<{ project: string; cwd: string | null } | null>(null);

  const handleCwdChange = useCallback((
    cwd: string | null,
    projectRoot?: string | null,
    projectKey?: string | null,
  ) => {
    invalidateWorkspaceRestore();
    // URL 恢复挂起中：任何 cwd 通知都不得推进右侧 UI。handleCwdChange 开头的
    // setActiveCwd 会让 effectiveNewSessionCwd 成立 → selectedSession 仍为 null 时
    // 先渲染新会话 composer（「正在打开会话 → 新会话 → 会话」闪现的元凶之一：
    // session-manager 默认项目自动选 / cwd 镜像在恢复期间都可能送达 cwd）。恢复
    // 完成后由 handleSelectSession 权威决定 cwd，此间 cwd 一律忽略。
    // Read via refs: the takeover sidebar's post-await notification can arrive with a
    // stale closure (see initialSessionRestoredRef above).
    if (initialSessionIdRef.current && !initialSessionRestoredRef.current) return;
    const currentFreshCwd = newSessionCwd ?? activeCwd;
    setActiveCwd(cwd);
    // Skip if cwd is null (initial mount).
    if (!cwd) return;
    const newProject = projectKey ?? projectRoot ?? cwd;
    const currentProject = activeProjectKeyRef.current
      ?? (selectedSession ? workspaceKeyOf(selectedSession) : null);
    activeProjectKeyRef.current = newProject;

    // Keep the project identity in sync during the initial URL restore without
    // remounting the just-created or restored chat.
    if (suppressCwdBumpRef.current) {
      suppressCwdBumpRef.current = false;
      return;
    }
    // The cwd notification that follows a user session pick belongs to that pick:
    // the selection and the ?session= URL are already authoritative, so never run
    // the cross-project teardown below (it sets selectedSession to null and clears
    // the query). Judging this from `selectedSession` instead is a stale-closure
    // race: the notification can arrive with the pre-pick render's value.
    const picked = pickedSessionSyncRef.current;
    if (picked !== null) {
      pickedSessionSyncRef.current = null;
      const sameCwd = Boolean(picked.cwd) && normPath(picked.cwd as string) === normPath(cwd);
      if (newProject === picked.project || sameCwd) return;
    }
    // The server may hydrate a normalized key after a custom cwd is already
    // active. Updating identity for the exact same cwd is not a user switch.
    if (currentFreshCwd === cwd && currentProject !== newProject) return;
    // Existing sessions stay open when the worktree selector moves within the
    // same project. A fresh composer must remount when its effective cwd moves,
    // otherwise its already-created runtime would keep sending to the old cwd.
    if (
      currentProject === newProject
      && (selectedSession !== null || currentFreshCwd === cwd)
    ) {
      return;
    }
    // Cross-project switch. Cold start (currentProject === null) is the
    // sidebar's first identity sync, not a user switch: restoring the
    // remembered session here would yank a fresh composer (and its just
    // recovered draft) away to a historical session on every reload, so the
    // restore only fires when the user actually moves between projects.
    setNewSessionWorkspace(null); // real workspace switch (not a same-cwd identity hydration) → drop the staged target
    const isUserProjectSwitch = currentProject !== null && currentProject !== newProject;
    // Close any session that belongs to a different project — it no longer
    // matches the selected project directory.
    // Park the outgoing fresh composer's draft in its cwd, then bring back the
    // one parked for the workspace we are entering (upstream #1107; via the
    // keeper's rekey so the on-disk flush/restore cycle stays single-owner).
    const previousDraftKey = activeNewSessionDraftKeyRef.current;
    if (currentFreshCwd) parkNewSessionDraft(previousDraftKey, currentFreshCwd, newSessionChoicesRef.current, newSessionOptionsRef.current);
    const draftId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : fallbackRandomId();
    const draftKey = newSessionDraftKeyFor(draftId, cwd);
    restoreNewSessionDraft(cwd, draftKey);
    setNewSessionDraftId(draftId);
    activeNewSessionDraftKeyRef.current = draftKey;
    // source attribution only on a genuine user project switch (the cold-start
    // first sync must not overwrite — otherwise it would overwrite the url-failed
    // marker left by a failed URL restore with cwd-switch, and extensions could
    // no longer tell the two apart).
    if (isUserProjectSwitch) sessionSourceRef.current = "cwd-switch";
    setSelectedSession(null);
    setNewSessionCwd((prev) => {
      if (prev && prev !== cwd) return null;
      return prev;
    });
    setSessionKey((k) => k + 1);
    // The debug panel stays open across the switch: it follows whichever session is shown.
    setActiveTopPanel((panel) => panel === "debug" ? panel : null);
    if (isUserProjectSwitch) {
      // Keep #281's project isolation, but park each workspace's file tabs
      // instead of discarding them so they return when the user switches back.
      // [上游 #1107 融合] 丢弃改驻留：切回原工作区时文件标签原样恢复。
      changeFileWorkspace(currentProject, newProject);
      // A genuinely different cwd is a real user project move: from here on
      // the last-open restore of the new workspace applies again.
      if (urlRestoredSessionRef.current?.cwd && cwd !== urlRestoredSessionRef.current.cwd) {
        urlRestoredSessionRef.current = null;
      }
      // Restore the workspace we switched to: its last open session, or keep
      // the default welcome page when none is remembered. A pending skip (the
      // missing-folder "start a new session" button) yields once.
      if (skipWorkspaceRestoreRef.current) skipWorkspaceRestoreRef.current = false;
      else restoreWorkspaceContext(newProject, cwd);
    }
    if (initialSessionRestoredRef.current || !initialSessionIdRef.current) {
      const urlSession = new URLSearchParams(window.location.search).get("session");
      if (!urlSession || urlSession !== selectedSession?.id) {
        replaceLocationIfChanged(router, inAppPathname("/"), { scroll: false });
      }
    }
  }, [activeCwd, changeFileWorkspace, invalidateWorkspaceRestore, newSessionCwd, router, selectedSession, restoreWorkspaceContext]);

  // A genuine user session pick (handleSelectSession with isRestore=false) — once
  // set, the still-in-flight ?session= restore must yield: restoring afterwards
  // would yank the user off the session they just opened and rewrite ?session=
  // back (observed as "clicked a sidelist row, the URL flashed the new id then
  // snapped back to the URL session" while the sessions list was still loading).
  const userPickedSessionRef = useRef(false);
  /** Address the app wants after a view switch (app-relative href) and a tick that
   *  triggers the writer effect below. Writes go through here instead of router.replace
   *  because a router navigation started around a click is dropped on phones (the same
   *  event commits state — the drawer closes — and Next then rewrites the bar from its
   *  stale canonical URL). */
  const pendingUrlRef = useRef<string | null>(null);
  const [urlWriteTick, setUrlWriteTick] = useState(0);
  const queueUrlWrite = useCallback((href: string) => {
    pendingUrlRef.current = href;
    setUrlWriteTick((t) => t + 1);
  }, []);
  // Post-commit address write. Timing is the whole point: the switch's own commits
  // (chat remount, phone drawer/panel close) keep landing for a few hundred ms and each
  // of them has Next rewrite the bar from its still-stale canonical URL — measured:
  // writes inside ~400ms are undone, a write at 600ms holds. So write at 300ms and
  // re-check at 600/900ms, touching the URL only while it has drifted. Nothing is
  // written eagerly, which is what keeps the bar from flashing.
  useEffect(() => {
    const href = pendingUrlRef.current;
    if (!href) return;
    const absolute = href.startsWith("?") ? `${window.location.pathname}${href}` : withBasePath(href);
    const writeIfDrifted = () => {
      if (`${window.location.pathname}${window.location.search}` === absolute) return;
      window.history.replaceState(null, "", absolute);
    };
    const timers = [300, 600, 900].map((delay) => window.setTimeout(writeIfDrifted, delay));
    return () => timers.forEach((slot) => window.clearTimeout(slot));
  }, [urlWriteTick]);
  const handleSelectSession = useCallback((session: SessionInfo, isRestore = false, entryId?: string, blockIndex?: number, options?: SelectSessionOptions) => {
    // A sidebar pick still waiting for its view yields to this one (上游 v0.21.0 融合)。
    noteSessionNavigation();
    // Leaving a fresh composer drops a not-yet-consumed "create & switch" prompt: the draft
    // itself is parked below, so nothing is lost and it must not fire on a later visit.
    setPendingNewSessionPrompt(null);
    if (!isRestore) {
      userPickedSessionRef.current = true;
      // Armed BEFORE the sidebar cwd-sync effect can fire (same tick as the pick).
      pickedSessionSyncRef.current = { project: workspaceKeyOf(session), cwd: session.cwd ?? null };
    }
    setSearchTarget(entryId ? { sessionId: session.id, entryId, blockIndex } : null);
    // Advance the project identity to the selected session's project BEFORE the
    // sidebar cwd-sync effect fires. Otherwise handleCwdChange sees a project
    // change (e.g. picking a session from another project in the all-sessions
    // panel / kanban) and tears the just-selected session down — the first click
    // would always fail and only a second click (same project) would stick.
    activeProjectKeyRef.current = workspaceKeyOf(session);
    invalidateWorkspaceRestore();
    setNewSessionWorkspace(null); // explicit session pick clears the staged target workspace
    // Leaving a fresh composer for a session parks its draft in that cwd (restored
    // by "New" there later) — upstream #1107 semantics, via the keeper's rekey.
    const activeDraftKey = activeNewSessionDraftKeyRef.current;
    const activeDraftCwd = newSessionCwd ?? (selectedSession === null ? activeCwd : null);
    if (activeDraftCwd) parkNewSessionDraft(activeDraftKey, activeDraftCwd, newSessionChoicesRef.current, newSessionOptionsRef.current);
    activeNewSessionDraftKeyRef.current = null;
    // Adopt an explicitly selected session before the sidebar reports its cwd.
    const projectKey = workspaceKeyOf(session);
    if (activeProjectKeyRef.current !== projectKey) {
      changeFileWorkspace(activeProjectKeyRef.current, projectKey);
      setActiveTopPanel((panel) => panel === "debug" ? panel : null);
    }
    activeProjectKeyRef.current = projectKey;
    // Re-clicking the already-open session must not remount the chat and
    // re-run the full load/positioning cycle. Only skip when the effective
    // cwd context already matches — otherwise a pending cwd move still needs
    // the full re-select flow.
    if (!isRestore && selectedSession) {
      const sameProject =
        workspaceKeyOf(selectedSession) === workspaceKeyOf(session);
      if (selectedSession.id === session.id && sameProject) {
        // 重开「当前已打开的会话」不重建聊天，但仍要纠正地址栏。外链 agent 会话
        // （qodercn/cursor…）在接管/创建时会把临时占位 id `<agent>:new-<uuid>` 写进
        // ?session=，其后的 canonicalization 只在「URL 仍等于该占位 id」时才改写为真
        // 实 id——一旦中途切过会话，URL 就滞留在这个刷新后无法复原的占位/旧 id 上，
        // 用户点当前会话行命中本早退分支、永不自愈 → 刷新打开旧会话。这里补一次纠偏：
        // 仅写真实（非 :new- 占位）id，占位 id 不可恢复故不回写。
        const urlSession = new URLSearchParams(window.location.search).get("session");
        if (urlSession !== session.id && !session.id.includes(":new-")) {
          queueUrlWrite(`?session=${encodeURIComponent(session.id)}`);
        }
        if (isMobile) setSidebarOpen(false);
        return;
      }
    }
    setNewSessionCwd(null);
    setSelectedSession(session);
    setSessionKey((k) => k + 1);
    setInitialSessionRestored(true);
    // On mobile, collapse the overlay drawer so the chat is revealed after pick
    // (unless the sidebar still has something to show: a fork's row and toast).
    if (isMobile && !isRestore && !options?.keepSidebarOpen) setSidebarOpen(false);
    if (isRestore) {
      // Suppress the redundant sessionKey bump that would come from the
      // onCwdChange effect firing after setSelectedCwd in the sidebar
      suppressCwdBumpRef.current = true;
    }
    // Skip router.replace when the URL already has this session — calling
    // replace in production Next.js triggers a Suspense remount loop.
    // Tab-memory restore lands on `/` and must write `?session=` so reload
    // and copy-link keep this session.
    if (!isRestore) {
      // Queued: a router navigation started here is dropped on phones (see queueUrlWrite).
      queueUrlWrite(`?session=${encodeURIComponent(session.id)}`);
    } else if (new URLSearchParams(window.location.search).get("session") !== session.id) {
      replaceLocationIfChanged(router, `?session=${encodeURIComponent(session.id)}`, { scroll: false });
    }
  }, [activeCwd, changeFileWorkspace, invalidateWorkspaceRestore, router, isMobile, newSessionCwd, selectedSession, queueUrlWrite, setInitialSessionRestored]);

  // [extension] Extension-client open-session channel: pi-web:open-session { id } → resolve
  // by id and reuse handleSelectSession (in-SPA switch, no full page navigation).
  // Lets extension panels (e.g. the subagent fleet) open parent/child session message
  // windows while keeping their own dialogs up.
  const handleSelectSessionRef = useRef(handleSelectSession);
  handleSelectSessionRef.current = handleSelectSession;
  useEffect(() => {
    const handler = (e: Event) => {
      const detail = parseSessionOpenDetail((e as CustomEvent).detail);
      if (!detail) return;
      const { id, entryId, blockIndex } = detail;
      // P0-A: a single request uses the lightweight meta endpoint (~1KB); on 404 fall
      // back to the single /api/sessions/<id> (info shape, no full list pull and no
      // forced rescan) — no longer falling back to a full refresh=1.
      const selectById = (s: SessionInfo) => handleSelectSessionRef.current(s, false, entryId, blockIndex);
      void fetch(apiUrl(`/api/sessions/${encodeURIComponent(id)}/meta`))
        .then((r) => (r.status === 404 ? fetch(apiUrl(`/api/sessions/${encodeURIComponent(id)}`)) : r))
        .then((r) => (r.ok ? (r.json() as Promise<{ session?: SessionInfo; info?: SessionInfo; sessions?: SessionInfo[] }>) : null))
        .then((d) => {
          const s = d?.session ?? d?.info ?? d?.sessions?.find((x) => x.id === id);
          if (s) selectById(s);
        })
        .catch(() => { /* ignore */ });
    };
    window.addEventListener("pi-web:open-session", handler);
    return () => window.removeEventListener("pi-web:open-session", handler);
  }, []);

  // [extension] Service-worker notification click → open the session inside the SPA: sw.js
  // no longer client.navigate's an already-open window (that equals a full reload via
  // the address bar); it postMessages the page instead, and this forwards to the
  // pi-web:open-session channel above (fetch meta → selectById, zero reload).
  // Only service-worker sources are handled (event.source is a ServiceWorker object);
  // regular window postMessage (e.g. the viewer-extension composer protocol) goes
  // through a separate listener, so the two never interfere.
  useEffect(() => {
    if (typeof window === "undefined" || !("serviceWorker" in navigator)) return;
    const onSwMessage = (event: MessageEvent) => {
      if (!(event.source instanceof ServiceWorker)) return;
      const d = event.data as { type?: string; url?: string; sessionId?: string } | null;
      if (!d || d.type !== "pi-web:open-session") return;
      const id = d.sessionId
        ?? (d.url ? new URL(d.url, window.location.origin).searchParams.get("session") : null);
      if (id) {
        window.dispatchEvent(new CustomEvent("pi-web:open-session", { detail: { id } }));
      } else {
        window.focus();
      }
    };
    navigator.serviceWorker.addEventListener("message", onSwMessage);
    return () => navigator.serviceWorker.removeEventListener("message", onSwMessage);
  }, []);

  const handleNewSession = useCallback((sessionId: string, cwd: string, projectKey?: string | null, options?: NewSessionOptions) => {
    noteSessionNavigation();
    invalidateWorkspaceRestore();
    sessionSourceRef.current = "cwd-switch";
    setNewSessionWorkspace(null); // explicit new session → return to the current workspace, do not inherit a stale staged target
    const draftKey = newSessionDraftKeyFor(sessionId, cwd);
    // Leaving a fresh composer for another cwd parks its draft there, as a
    // workspace switch does; New in the same cwd still starts empty. The bar
    // above the composer moves the composer instead: its draft (the live
    // text, as promoteNewSession takes it) and its model picks go along.
    // [本地融合] 物理草稿搬移走 draft-keeper 契约（DraftApi.rekeyDraft，可缺省）。
    const activeDraftKey = activeNewSessionDraftKeyRef.current;
    const activeDraftCwd = newSessionCwd ?? (selectedSession === null ? activeCwd : null);
    if (options?.carryComposer && selectedSession === null && activeDraftKey) {
      // A mounted composer moves its own live text (what promoteNewSession uses
      // too); no composer mounted ( SSR / test) falls back to the stored slot.
      const input = chatInputRef.current;
      if (input) input.rekeyDraft(activeDraftKey, draftKey);
      else apiRekeyDraft(activeDraftKey, draftKey);
      setCarriedNewSessionChoices(newSessionChoicesRef.current);
    } else if (activeDraftKey && activeDraftCwd && activeDraftCwd !== cwd) {
      parkNewSessionDraft(activeDraftKey, activeDraftCwd, newSessionChoicesRef.current, newSessionOptionsRef.current);
    }
    // Adopt the target project before the sidebar reports its cwd, as an
    // explicit session pick does. Without a key (Ctrl+Alt+N) the current cwd
    // keeps its project.
    const targetProject = projectKey ?? (cwd === activeCwd ? activeProjectKeyRef.current : null) ?? cwd;
    if (activeProjectKeyRef.current !== targetProject) {
      changeFileWorkspace(activeProjectKeyRef.current, targetProject);
    }
    activeProjectKeyRef.current = targetProject;
    // A draft parked in this cwd comes back, unless one was carried here: it
    // stays parked for the next time, never merged into what was carried.
    if (!apiHasDraft(draftKey)) restoreNewSessionDraft(cwd, draftKey);
    // We are on a fresh composer now: the pad (if it was showing another cwd's draft) yields.
    else publishRestoredNewSessionDraft();
    activeNewSessionDraftKeyRef.current = draftKey;
    setNewSessionDraftId(sessionId);
    setSelectedSession(null);
    setNewSessionCwd(cwd);
    setSessionKey((k) => k + 1);
    setActiveTopPanel((panel) => panel === "debug" ? panel : null);
    if (isMobile) setSidebarOpen(false);
    // [URL 规范] 新会话页 URL 只留裸应用路径：清掉残留 ?session=（否则重载会
    // 压过 tab-session 的 kind:"new" 记忆回开旧会话）；cwd 由 tab-session 承载。
    // Queued for the same reason as the pick write: on phones router.replace here is
    // dropped by the switch's own commits and the param survived.
    queueUrlWrite(inAppPathname("/"));
    // The fresh composer takes the caret once it renders (#1313), unless a
    // phone would raise the keyboard for it. A dialog still open over the
    // page (Ctrl+Alt+N under Settings) keeps it.
    if (!isMobile) {
      requestAnimationFrame(() => {
        if (document.activeElement?.closest("[aria-modal='true']")) return;
        chatInputRef.current?.focus();
      });
    }
  }, [activeCwd, changeFileWorkspace, invalidateWorkspaceRestore, isMobile, newSessionCwd, selectedSession, queueUrlWrite]);

  // Global keyboard shortcuts (handles Esc, Ctrl+Alt+N etc.)
  // Ctrl+Alt+N is the sidebar's "+": it starts where that button would, the
  // project's root in place of a removed worktree's folder (#1875).
  // A project is open: bindings may use it as their `when` (the sidebar's "+"
  // and `core.session.new` need one).
  useEffect(() => {
    setContextValue("sidebarReady", Boolean(activeCwd));
  }, [activeCwd]);

  // Late-bound host actions: their handlers are declared further down this
  // component (source order), while the shortcut registry reads them at
  // keypress time through this ref.
  const kbHostRef = useRef<{
    openTerminal?: () => boolean;
    openSettings?: () => boolean;
    openAppCenter?: () => boolean;
  }>({});

  useGlobalKeyboardShortcuts({
    onNewSession: (cwd: string) => {
      // Ctrl+Alt+N follows the toolbar New button: the draft pad is the default
      // surface when installed (soft dependency, absent = the original page).
      const pad = getExtClientService<{ openFor?: (cwd: string) => boolean }>("aiti-session-draft.pad");
      if (pad?.openFor?.(cwd)) return;
      if (!sidebarControlRef.current?.startNewSession()) handleNewSession(`kb-${Date.now()}`, cwd);
    },
    activeCwd,
    // Host capabilities the registry's own actions call (the shortcut for
    // `composer.openModelSelector` is declared by an extension, the action is ours).
    openModelSelector: () => {
      const composer = getExtClientService<{ get?: (name: string) => unknown }>(HOST_COMPOSER_SERVICE.name);
      const open = composer?.get?.("openModelSelector");
      if (typeof open !== "function") return false;
      (open as () => void)();
      return true;
    },
    focusComposer: () => {
      const input = chatInputRef.current;
      if (!input) return false;
      input.focus();
      return true;
    },
    compactSession: () => {
      const ui = getExtClientService<{ get?: (name: string) => unknown }>(HOST_UI_SERVICE.name);
      const compact = ui?.get?.("compactSession");
      if (typeof compact !== "function") return false;
      (compact as () => void)();
      return true;
    },
    toggleSidebar: () => { handleSidebarToggle(); return true; },
    toggleRightPanel: () => { handleRightPanelToggle(); return true; },
    openTerminal: () => kbHostRef.current.openTerminal?.() ?? false,
    openSettings: () => kbHostRef.current.openSettings?.() ?? false,
    openAppCenter: () => kbHostRef.current.openAppCenter?.() ?? false,
    ensureExtension: (id: string) => ensureExtMaterialized(id),
  });

  // [extension] Extension-client new-session channel: pi-web:new-session { cwd } → switch
  // to the new-session page (no server session is created; the first message is sent
  // by the user on the welcome page). Serves "@ to a new session"-style features:
  // the extension first writes window.__piWebPendingComposer with the prefill text
  // (consumed once ChatInput mounts), then dispatches this event.
  useEffect(() => {
    const handler = (e: Event) => {
      const cwd = (e as CustomEvent).detail?.cwd;
      if (typeof cwd !== "string" || !cwd) return;
      // On mobile collapse the sidebar/right panel (file tabs live in the right
      // panel; leaving it open would cover the target composer — same as @ insertion)
      setRightPanelOpen(false);
      handleNewSession(`ext-${Date.now()}`, cwd);
    };
    window.addEventListener("pi-web:new-session", handler);
    return () => window.removeEventListener("pi-web:new-session", handler);
  }, [handleNewSession]);

  // [extension] Standalone viewer child-window composer request (viewer-extension protocol
  // reuse): the child window has no chat surface, so the extension's @ mentions /
  // @ to a new session / selection AI postMessage back to the opener to execute.
  // Message shape: see forwardComposerToOpener in app/viewer/page.tsx; origin check
  // plus source/type gating.
  useEffect(() => {
    const handler = (ev: MessageEvent) => {
      if (ev.origin !== window.location.origin) return;
      const d = ev.data as { source?: string; type?: string; action?: string; text?: unknown; cwd?: unknown; images?: unknown } | null;
      if (!d || d.source !== "aiti-viewer" || d.type !== "composer") return;
      if (d.action === "images") {
        // Image attachments from the standalone viewer's image preview: rebuild the
        // files in this window (it owns the one live composer) and attach them.
        const images = Array.isArray(d.images)
          ? (d.images as Array<{ data?: unknown; mimeType?: unknown; name?: unknown }>)
          : [];
        const files = images.flatMap((img) => {
          if (!img || typeof img.data !== "string" || typeof img.mimeType !== "string" || !img.data) return [];
          try {
            const binary = atob(img.data);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            const name = typeof img.name === "string" && img.name ? img.name : "image.png";
            return [new File([bytes], name, { type: img.mimeType })];
          } catch { return []; }
        });
        const c = chatInputRef.current;
        if (c && files.length > 0) {
          c.addImages(files);
          c.focus();
        }
        return;
      }
      const text = typeof d.text === "string" ? d.text : "";
      if (!text) return;
      if (d.action === "append") {
        chatInputRef.current?.appendText(text);
      } else if (d.action === "newSession") {
        (window as unknown as { __piWebPendingComposer?: { text: string; at: number } }).__piWebPendingComposer = { text, at: Date.now() };
        const cwd = typeof d.cwd === "string" && d.cwd ? d.cwd : activeCwd;
        if (!cwd) return;
        setRightPanelOpen(false);
        handleNewSession(`ext-${Date.now()}`, cwd);
      } else if (d.action === "steer") {
        dispatchChatSend(text, "steer");
      }
    };
    window.addEventListener("message", handler);
    return () => window.removeEventListener("message", handler);
  }, [handleNewSession, activeCwd]);

  const handleOpenSession = useCallback(async (sessionId: string, options?: { initialRestore?: boolean }) => {
    // [restore resilience] A by-id request landing inside an extension hot-reload window
    // can fail transiently (extension routes flap while the layer restarts). Retry
    // non-404 failures a couple of times so a server hiccup does not drop the initial
    // ?session= restore onto the default project with a misleading "not found" toast.
    // 404 is authoritative (session really gone) and never retried.
    const maxAttempts = options?.initialRestore ? 3 : 1;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        // The by-id restore is part of the initial ?session= restore. If the user
        // picked another session while this fetch was in flight (slow sessions
        // list / slow backend), yield to that pick: selecting the restored id here
        // would yank the user back and the 404 branch below would wipe their URL.
        if (options?.initialRestore && userPickedSessionRef.current) return false;
        // P1: handleOpenSession only consumes `info`, so read the lightweight meta
        // endpoint first (one JSONL header/incremental scan instead of a full read)
        // and fall back to the full detail payload on 404 (bridge/handle-only rows).
        const signal = typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(12000) : undefined;
        const metaResponse = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/meta`), { cache: "no-store", signal });
        const response = metaResponse.status === 404
          ? await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}`), { cache: "no-store", signal })
          : metaResponse;
        const data = await response.json() as {
          info?: SessionInfo;
          session?: SessionInfo;
          sessions?: SessionInfo[];
          error?: string;
        };
        const info = data.info ?? data.session ?? data.sessions?.find((s) => s.id === sessionId);
        // Re-check after the await: the pick typically happens while this fetch is
        // in flight (the restore only reaches this by-id path when the list does
        // not contain the id, and the fetch is what the user races against).
        if (options?.initialRestore && userPickedSessionRef.current) return false;
        if (!response.ok || !info) {
          // The initial ?session= restore pointed at a deleted session (404): clear the
          // stale last-open record + clear the URL immediately. On the normal path the
          // URL is cleaned by the "default project pick → handleCwdChange → replace"
          // chain; this is the failure-path fallback (does not wait for the next list
          // refresh). The check is "requested id === URL id being restored" rather than
          // just the initialRestore flag — some restore callers drop the flag, and the
          // cost of clearing the wrong thing (wiping someone else's URL session param)
          // far outweighs missing a clear.
          if (response.status === 404 && (options?.initialRestore || sessionId === initialSessionIdRef.current)) {
            clearLastOpenSessionById(sessionId);
            // Restore failed: release the authority guard so the normal
            // last-open behavior applies for the rest of this page load.
            urlRestoredSessionRef.current = null;
            replaceLocationIfChanged(router, inAppPathname("/"), { scroll: false });
          }
          const err = new Error(data.error ?? `HTTP ${response.status}`) as Error & { status?: number };
          err.status = response.status;
          throw err;
        }
        handleSelectSession(info);
        // The by-id fallback of the initial ?session= restore (id not in the
        // sidebar list) is part of the URL restore: anchor the guard AFTER
        // handleSelectSession — it selects with isRestore=false and would
        // otherwise clear the anchor set here.
        if (options?.initialRestore) {
          urlRestoredSessionRef.current = { id: info.id, cwd: info.cwd };
        }
        return true;
      } catch (err) {
        const status = (err as { status?: number }).status;
        const yielded = options?.initialRestore && userPickedSessionRef.current;
        if (attempt < maxAttempts && status !== 404 && !yielded) {
          await new Promise((resolve) => setTimeout(resolve, 3000));
          continue;
        }
        // Next.js dev surfaces console.error as an error overlay, but a failed open is a
        // normal, recoverable condition (e.g. ?session= pointing at an archived/deleted
        // session after a reload) — a toast is enough, no error-level noise.
        piWebToastService.show(translate("sidebar.sessionNotFound"), { tone: "error" });
        return false;
      }
    }
    return false;
  }, [handleSelectSession, router, translate]);

  // pi-web.session.open(id) delegation backfill (same pattern as hostUiRef: refresh
  // each render to avoid a stale closure). Extensions (e.g. welcome-page widgets)
  // consume it via the ctx service; host built-ins call openSessionById directly.
  setSessionOpener(handleOpenSession);
  useEffect(() => () => setSessionOpener(null), []);

  // Canonicalization of external-session placeholder/alias ids (the server resolves
  // zcode:new-* / aliases into real composite ids): migrate the selected id and URL
  // in place without bumping sessionKey — the mounted chat/SSE keeps using the old
  // registration (server-side double registration guarantees hits), and the next
  // entry fully uses the canonical id. Sidebar row identities unify accordingly, so
  // the same backend session no longer shows two rows (transient row + list row).
  const handleSessionIdCanonicalized = useCallback((previousId: string, canonicalId: string) => {
    sessionSourceRef.current = "canonicalized";
    setSelectedSession((s) => (s && s.id === previousId ? { ...s, id: canonicalId } : s));
    // A fork handoff waiting on this session must follow the id, or initialPrompt's
    // strict match drops the draft the handoff consumed (external backends canonicalize
    // their provisional row id before the copy finishes loading).
    setPendingQuotePrompt((prev) => (prev && prev.sessionId === previousId ? { ...prev, sessionId: canonicalId } : prev));
    if (new URLSearchParams(window.location.search).get("session") === previousId) {
      replaceLocationIfChanged(router, `?session=${encodeURIComponent(canonicalId)}`, { scroll: false });
    }
    // Notify the session-manager dock: the old id's unflushed draft row has been
    // superseded by the canonical row (same session) and can be removed
    try {
      window.dispatchEvent(new CustomEvent("pi-web:session-id-canonicalized", { detail: { previousId, canonicalId } }));
    } catch { /* ignore outside browser environments */ }
  }, [router]);

  // Called by ChatWindow when a new session gets its real id from pi
  const handleSessionCreated = useCallback((session: SessionInfo, sourceDraftKey: string) => {
    sessionSourceRef.current = "created";
    setRefreshKey((k) => k + 1);
    if (activeNewSessionDraftKeyRef.current !== sourceDraftKey) return;
    invalidateWorkspaceRestore();
    activeNewSessionDraftKeyRef.current = null;
    setNewSessionCwd(null);
    setNewSessionWorkspace(null);
    // "Workspace" selection on the new-session page: only after the session is
    // successfully created in the chosen workspace does the app context (sidebar /
    // file area / URL) formally switch to it. This must rewrite the project identity
    // BEFORE the sidebar's selectedCwd (=session.cwd) sync fires, otherwise
    // handleCwdChange would read it as a cross-project switch and tear down the
    // session just created.
    if (session.cwd && session.cwd !== activeCwd) {
      setActiveCwd(session.cwd);
      activeProjectKeyRef.current = workspaceKeyOf(session);
      setFileTabs([]);
      if (!activeFileTabId || activeFileTabId.startsWith("file:")) {
        setActiveFileTabId(null);
        setRightPanelOpen(false);
      }
    }
    setSelectedSession(session);
    replaceLocationIfChanged(router, `?session=${encodeURIComponent(session.id)}`, { scroll: false });
  }, [activeCwd, activeFileTabId, invalidateWorkspaceRestore, router]);

  const deliverSessionNotification = useCallback(({
    kind,
    targetSession,
    title,
    body,
    tag,
  }: {
    kind: NotificationKind;
    targetSession: SessionInfo | null;
    title: string;
    body: string;
    tag?: string;
  }) => {
    if (!("Notification" in window)) return;
    // Switched off: no notification, and no permission prompt for one.
    if (!notificationAllowed(notificationPreferences, kind)) return;

    const fire = () => {
      const sessionUrl = targetSession ? withBasePath(`/?session=${encodeURIComponent(targetSession.id)}`) : withBasePath("/");
      void showBrowserNotification({
        title,
        body,
        sessionUrl,
        tag,
        onClick: () => {
          window.focus();
          if (targetSession) handleSelectSession(targetSession);
        },
      });
    };

    if (Notification.permission === "granted") {
      fire();
      void setupPushSubscription(locale, notificationPreferences);
    } else if (Notification.permission === "default") {
      void Notification.requestPermission().then((p) => {
        if (p === "granted") {
          fire();
          void setupPushSubscription(locale, notificationPreferences);
        }
      });
    }
  }, [handleSelectSession, locale, notificationPreferences]);

  const handleAgentEnd = useCallback((end: AgentEndInfo) => {
    setRefreshKey((k) => k + 1);
    setExplorerRefreshKey((k) => k + 1);

    if (end.aborted || end.subagentsActive || isHiddenRelation(selectedSession?.relation)) return;
    if (!shouldShowBrowserNotification()) return;
    const targetSession = selectedSession;
    if (targetSession) {
      setHiddenFinishedSessionIds((prev) => {
        if (prev.has(targetSession.id)) return prev;
        const next = new Set(prev);
        next.add(targetSession.id);
        return next;
      });
    }
    // Include session context: title = task name (name/first-message summary), body =
    // project(+branch) + status text, so the notification shows at a glance "which task
    // in which project" and its result.
    const projectLabel = notificationProjectLabel(targetSession);
    const title = (targetSession && sessionNotificationTitle(targetSession)) || translate("i18n.sessionComplete");
    const deliverCompleted = () => deliverSessionNotification({
      kind: "turnComplete",
      targetSession,
      title,
      body: projectLabel
        ? translate("i18n.taskFinishedWithContext", { project: projectLabel })
        : translate("i18n.taskFinished"),
      tag: targetSession ? `pi-session-complete:${targetSession.id}` : "pi-session-complete",
    });
    const deliverFailed = (error?: string) => deliverSessionNotification({
      kind: "turnComplete",
      targetSession,
      title: (targetSession && sessionNotificationTitle(targetSession)) || translate("i18n.sessionFailed"),
      body: projectLabel
        ? (error
          ? translate("i18n.taskFailedWithContextAndError", { project: projectLabel, error })
          : translate("i18n.taskFailedWithContext", { project: projectLabel }))
        : (error
          ? translate("i18n.taskFailedWithError", { error })
          : translate("i18n.taskFailed")),
      tag: targetSession ? `pi-session-complete:${targetSession.id}` : "pi-session-complete",
    });
    // The wrapper marks a run that ended on an error (`agent_settled`/`prompt_done` failed):
    // announce it as failed at once, without waiting on the /meta read below.
    if (end.failed) {
      deliverFailed();
      return;
    }

    // Outcome triage (2026-09-15): the run's final status is derived from the session
    // file (lightweight single /meta fetch) — failed → "task failed: <error summary>";
    // user-stopped (aborted) / interrupted → no notification; success/unknown → keep
    // the original "task finished". When the final status cannot be read (bridge /
    // external session / request failure), conservatively notify as finished so the
    // notification does not disappear entirely.
    if (!targetSession) {
      if (shouldShowBrowserNotification()) deliverCompleted();
      return;
    }
    void fetch(apiUrl(`/api/sessions/${encodeURIComponent(targetSession.id)}/meta`), { cache: "no-store" })
      .then((r) => (r.ok ? (r.json() as Promise<{ session?: SessionInfo }>) : null))
      .then((d) => {
        if (!shouldShowBrowserNotification()) return;
        const lastRun = d?.session?.lastRun;
        if (lastRun && !runOutcomeNotifies(lastRun.status)) return;
        if (lastRun?.status === "failed") {
          deliverFailed(truncateRunError(lastRun.error, 120));
          return;
        }
        deliverCompleted();
      })
      .catch(() => {
        // Failed to read the final status: keep the old behavior (completion notification)
        if (shouldShowBrowserNotification()) deliverCompleted();
      });
  }, [deliverSessionNotification, selectedSession, translate]);

  // The badge is for an unseen tab: opening it puts the finished chat on screen.
  useEffect(() => {
    const clearIfSeen = () => {
      if (document.visibilityState !== "visible" || !document.hasFocus()) return;
      setHiddenFinishedSessionIds((prev) => (prev.size === 0 ? prev : new Set()));
    };
    clearIfSeen();
    document.addEventListener("visibilitychange", clearIfSeen);
    window.addEventListener("focus", clearIfSeen);
    return () => {
      document.removeEventListener("visibilitychange", clearIfSeen);
      window.removeEventListener("focus", clearIfSeen);
    };
  }, []);

  const handleAttentionNeeded = useCallback((request: BlockingExtensionUiRequest) => {
    if (isHiddenRelation(selectedSession?.relation)) return;
    if (!shouldShowBrowserNotification()) return;
    if (!claimExtensionAttentionNotification(request, notifiedAttentionRequestIdsRef.current)) return;

    deliverSessionNotification({
      kind: "needsInput",
      targetSession: selectedSession,
      title: translate("i18n.attentionNeeded"),
      body: request.method === "custom"
        ? translate("i18n.extensionInputNeeded")
        : request.title,
      tag: `pi-extension-ui:${request.id}`,
    });
  }, [deliverSessionNotification, selectedSession, translate]);

  const handleAutoName = useCallback(async () => {
    const sessionId = selectedSession?.id;
    if (!sessionId || autoNameStatus.kind === "naming") return;

    /** Degrade path: the TUI bridge owns the session file (the single-writer gate owns
     *  every write), so the name has to be entered by hand. */
    const showBridgedNameDialog = () => {
      const displayFirst = skillExpansionToCommand(selectedSession?.firstMessage ?? "")
        ?? selectedSession?.firstMessage ?? "";
      setBridgedNameDialog({
        sessionId,
        defaultName: selectedSession?.name || displayFirst.trim().slice(0, 50) || sessionId.slice(0, 12),
      });
      // Toast explaining the degrade reason (the dialog itself also explains — double
      // hint so users mid-switch don't miss it); routed through the host pi-web.toast
      // service (rendered by HostToastHost)
      piWebToastService.show(translate("title.bridgedToast"));
      setActiveTopPanel(null);
    };

    // Probe for TUI ownership up front: a session claimed by the TUI bridge cannot start
    // a local runtime for the naming turn (it would double-write the jsonl, and the master
    // gate raises BridgeOccupiedError → 409). Provider-owned wrappers ALSO answer
    // `bridged: true` but are named fine without a runtime — lib/session-owner.ts draws the
    // line by backendSource (field report: spawn sessions were told to rename by hand).
    try {
      const probeRes = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/state`));
      const probeBody = (await probeRes.json().catch(() => ({}))) as Parameters<typeof isTuiOwnedState>[0];
      if (isTuiOwnedState(probeBody)) {
        showBridgedNameDialog();
        return;
      }
    } catch {
      // Probe failure does not block: continue the normal flow (the server's 409 below
      // still degrades to the manual dialog)
    }

    if (autoNameTimerRef.current) clearTimeout(autoNameTimerRef.current);
    setActiveTopPanel(null);
    setAutoNameStatus({ kind: "naming" });

    try {
      const response = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/auto-name`), {
        method: "POST",
      });
      const body = (await response.json().catch(() => ({}))) as { title?: string; error?: string; code?: string };
      if (isTuiOwnedAutoNameError(response.ok, body)) {
        setAutoNameStatus({ kind: "idle" });
        showBridgedNameDialog();
        return;
      }
      if (!response.ok || !body.title) {
        throw new Error(body.error || `HTTP ${response.status}`);
      }

      const title = body.title.trim();
      setRefreshKey((key) => key + 1);
      if (activeSessionIdRef.current !== sessionId) return;
      setSelectedSession((current) => current?.id === sessionId ? { ...current, name: title } : current);
      toolbarFeedRef.current?.renameSession(sessionId, title);
      setAutoNameStatus({ kind: "success" });
      autoNameTimerRef.current = setTimeout(() => setAutoNameStatus({ kind: "idle" }), 1800);
    } catch (error) {
      if (activeSessionIdRef.current !== sessionId) return;
      const message = errorMessage(error);
      setAutoNameStatus({ kind: "error", message });
      autoNameTimerRef.current = setTimeout(() => setAutoNameStatus({ kind: "idle" }), 5000);
    }
  }, [autoNameStatus.kind, selectedSession, translate]);

  /** After a bridge-occupied session is named manually: refresh the list + sync the
   *  top-bar title/stats (same as the auto-name success path). */
  const handleBridgedNameSaved = useCallback((sessionId: string, title: string) => {
    setRefreshKey((key) => key + 1);
    if (activeSessionIdRef.current !== sessionId) return;
    setSelectedSession((current) => current?.id === sessionId ? { ...current, name: title } : current);
    toolbarFeedRef.current?.renameSession(sessionId, title);
    setAutoNameStatus({ kind: "success" });
    autoNameTimerRef.current = setTimeout(() => setAutoNameStatus({ kind: "idle" }), 1800);
  }, []);

  /** A fork's first message named it in the background (auto-name latest-input):
   *  refresh the list and the open chat's title, without the manual button's status. */
  const handleForkInputNamed = useCallback((sessionId: string, title: string) => {
    setRefreshKey((key) => key + 1);
    toolbarFeedRef.current?.renameSession(sessionId, title);
    if (activeSessionIdRef.current !== sessionId) return;
    setSelectedSession((current) => current?.id === sessionId ? { ...current, name: title } : current);
  }, []);

  useEffect(() => {
    if (autoNameTimerRef.current) clearTimeout(autoNameTimerRef.current);
    setAutoNameStatus({ kind: "idle" });
  }, [selectedSession?.id]);

  const handleExplorerRefresh = useCallback(() => {
    setExplorerRefreshKey((k) => k + 1);
  }, []);

  // A run's writes show in the file tree as they happen, not only when it ends
  // (#1144): at most one refresh a second, after any tool but the read-only ones.
  const toolEndRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const handleToolEnd = useCallback((toolName: string) => {
    if (READ_ONLY_TOOL_NAMES.has(toolName) || toolEndRefreshTimerRef.current) return;
    toolEndRefreshTimerRef.current = setTimeout(() => {
      toolEndRefreshTimerRef.current = null;
      setExplorerRefreshKey((k) => k + 1);
    }, TOOL_END_REFRESH_MS);
  }, []);
  useEffect(() => () => {
    if (toolEndRefreshTimerRef.current) clearTimeout(toolEndRefreshTimerRef.current);
  }, []);

  const handleSessionForked = useCallback((newSessionId: string, session?: SessionInfo) => {
    if (session) {
      // A fork into another folder is another project's session: opened as a
      // pick from the list, so the shell adopts its project before the sidebar
      // reports the new cwd (which would otherwise close it as stale).
      setRefreshKey((k) => k + 1);
      handleSelectSession(session);
      return;
    }
    invalidateWorkspaceRestore();
    sessionSourceRef.current = "fork";
    activeNewSessionDraftKeyRef.current = null;
    setRefreshKey((k) => k + 1);
    setSessionKey((k) => k + 1);
    setNewSessionCwd(null);
    setNewSessionWorkspace(null);
    setSelectedSession((prev) => ({
      ...(prev ?? { path: "", cwd: "", created: "", modified: "", messageCount: 0, firstMessage: "" }),
      id: newSessionId,
      transient: false,
    }));
    replaceLocationIfChanged(router, `?session=${encodeURIComponent(newSessionId)}`, { scroll: false });
  }, [handleSelectSession, invalidateWorkspaceRestore, router]);

  // A session change that must land with its first message: "edit from here" on
  // rebind-fork backends (pi spawn) and the composer's Fork. The shell switches to the
  // target and the new session's own send path runs the message once it has loaded
  // (pendingQuotePrompt → initialPrompt; a rejected send restores the draft there).
  const handoffToSession = useCallback((h: { sessionId: string; message: string; images?: AttachedImage[]; session?: SessionInfo }) => {
    setPendingQuotePrompt({ sessionId: h.sessionId, text: h.message, images: h.images });
    handleSessionForked(h.sessionId, h.session);
  }, [handleSessionForked]);

  // The sidebar calls this when the initial session is not in its list.
  const handleAskInNewChat = useCallback(async (
    prompt: string,
    sourceSessionId: string,
    sourceEntryId: string,
  ) => {
    const result = await sendAgentCommand<{ newSessionId?: string }>(sourceSessionId, {
      type: "fork_branch",
      entryId: sourceEntryId,
    });
    if (!result?.newSessionId) throw new Error(translate("chat.quoteForkFailed"));
    setPendingQuotePrompt({ sessionId: result.newSessionId, text: prompt });
    handleSessionForked(result.newSessionId);
  }, [handleSessionForked, translate]);

  const handleInitialRestoreDone = useCallback(() => {
    // Called only on the failed ?session= URL-restore path (success goes through
    // handleSelectSession("url")).
    if (initialNavigation.sessionId) sessionSourceRef.current = "url-failed";
    setInitialSessionRestored(true);
    // [上游 v0.21.0 融合] The sidebar adopts the URL session's project next; its
    // last-open memory must not yank the fresh composer it lands on.
    if (initialLinkedSessionId) skipWorkspaceRestoreRef.current = true;
  }, [initialNavigation.sessionId, initialLinkedSessionId, setInitialSessionRestored]);

  const handleSessionDeleted = useCallback((sessionId: string) => {
    // Wipe any persisted drafts (all tabs' slots) for the deleted session.
    getDraftApi()?.clearAllDrafts(sessionId);
    invalidateWorkspaceRestore();
    setRefreshKey((k) => k + 1);
    // The DELETE can outlive a session switch: this callback's captured
    // selectedSession is from the delete click. Read the latest selection
    // and only fall back to the empty composer when the user is still on
    // the deleted session at the moment removal completes.
    const active = selectedSessionRef.current;
    if (active?.id === sessionId) {
      sessionSourceRef.current = "deleted";
      clearTabOpenSession(sessionId);
      const cwd = active.cwd;
      const draftId = typeof crypto.randomUUID === "function"
        ? crypto.randomUUID()
        : fallbackRandomId();
      const draftKey = cwd ? newSessionDraftKeyFor(draftId, cwd) : null;
      // What was left unsent in this cwd, as for New.
      if (cwd && draftKey) restoreNewSessionDraft(cwd, draftKey);
      setNewSessionDraftId(draftId);
      activeNewSessionDraftKeyRef.current = draftKey;
      setSelectedSession(null);
      setNewSessionCwd(cwd ?? null);
      setNewSessionWorkspace(null);
      setSessionKey((k) => k + 1);
      setActiveTopPanel((panel) => panel === "debug" ? panel : null);
      // [URL 规范] cwd 不进 URL：落裸应用路径，cwd 由 tab-session 承载（下方 setNewSessionCwd）。
      replaceLocationIfChanged(router, inAppPathname("/"), { scroll: false });
    }
  }, [invalidateWorkspaceRestore, router]);

  const openHostFileTab = useCallback((
    filePath: string,
    fileName: string,
    options?: { sourceSessionId?: string | null; modeHint?: "diff"; select?: boolean; page?: number; atRevision?: RevisionRef; target?: FileLinkTarget; lines?: FileLineRange },
  ) => {
    const sourceSessionId = options?.sourceSessionId;
    const modeHint = options?.modeHint;
    const select = options?.select !== false; // default true
    const page = options?.page ?? options?.target?.page;
    const lines = options?.lines ?? options?.target?.lines;
    const atRevision = options?.atRevision;
    // Revision views are their own tab identity (same path, different blob); the
    // ref suffix keeps a revision tab from colliding with the working-tree tab.
    const tabId = atRevision ? `file:${filePath}@${atRevision.ref.slice(0, 12)}` : `file:${filePath}`;
    const label = atRevision ? `${fileName}@${atRevision.ref.slice(0, 7)}` : fileName;
    setFileTabs((prev) => openFileTab(prev, {
      fileName: label,
      filePath,
      modeHint,
      page,
      lines,
      sourceSessionId,
      atRevision,
      tabId,
    }));
    if (select) {
      setActiveFileTabId(tabId);
      revealFileTabOnOpen(); // user opened a new tab → the tab bar follows it into view
      setRightPanelOpen(true);
      // On mobile the file panel is full-screen; close the drawer so it shows.
      if (isMobile) setSidebarOpen(false);
    }
  }, [isMobile, revealFileTabOnOpen]);


  const handleOpenFile = useCallback((
    openedPath: string,
    fileName: string,
    options?: { sourceSessionId?: string | null; modeHint?: "diff"; select?: boolean; page?: number; atRevision?: RevisionRef; target?: FileLinkTarget; lines?: FileLineRange },
  ) => {
    // One form per file, so every list opens the same tab and a tree move or
    // delete finds it: a Windows path with `/`, as the tree and chat links write
    // it. The changed files carry the server's `C:\p\a.ts` (path.join).
    // [上游 v0.21.0 融合] 统一反斜杠 → `/`，宿主 tab、dock face、树重定向共用同一形态。
    const filePath = normalizeFilePathSlashes(openedPath);
    const targetLines = options?.lines ?? options?.target?.lines;
    // User-initiated opens feed the server-side MRU; restorative opens and
    // revision views are deliberately excluded.
    if (options?.select !== false && !options?.atRevision) {
      void recordRecent(filePath, "file").then((entries) => { if (entries) setFileRecents(entries); });
    }
    // Revision views are host tabs only: the file-editor dock face guards below match by
    // path alone and would hijack a historical blob into a working-tree editor face.
    if (options?.atRevision) {
      openHostFileTab(filePath, fileName, options);
      return;
    }
    // File dock face guard (file-editor extension file-dock, 2026-09-16): the path is
    // alive as a dock face (float window / left-panel block / right-panel dock tab) →
    // bring it to the front (present open uses dockpref placement / same-state
    // activation) instead of creating a host tab. auto = restorative open
    // (select:false) must not pull up the small-screen drawer. When the extension is
    // absent, hasFileFace is absent → a normal host tab is created.
    const ed = window.__aitiEditor;
    if (typeof ed?.hasFileFace === "function" && typeof ed.openFileFace === "function" && ed.hasFileFace(filePath)) {
      ed.openFileFace(filePath, { auto: options?.select === false, lines: targetLines });
      return;
    }
    // [lazy-materialization window guard, 2026-09-19] lazy loading of the file-editor
    // extension (clientImmediately:false): after a refresh the face API is not yet
    // mounted while the instance list (persistent localStorage) still exists. Falling
    // straight through to a host tab here means the editor later materializes and
    // auto-presents a float in front → the same file opens twice (host tab + float
    // stacked over the message area; on mobile it looks like "opened but didn't
    // switch / mixed content"). Dormant face hit → materialize the extension first,
    // then openFileFace; on materialization failure (extension deleted/disabled) fall
    // back to a host tab.
    if (typeof ed?.hasFileFace !== "function" || typeof ed?.openFileFace !== "function") {
      const facePath = findDormantFileFacePath(filePath);
      if (facePath) {
        void ensureExtMaterialized("aiti-editor").then((ok) => {
          const api = window.__aitiEditor;
          if (ok && typeof api?.hasFileFace === "function" && typeof api?.openFileFace === "function" && api.hasFileFace(facePath)) {
            api.openFileFace(facePath, { auto: options?.select === false, lines: targetLines });
          } else {
            openHostFileTab(facePath, fileName, options);
          }
        }).catch(() => { openHostFileTab(filePath, fileName, options); });
        return;
      }
    }
    openHostFileTab(filePath, fileName, options);
  }, [openHostFileTab]);

  // Desktop shell open-file channel: `pi-web:open-file` { path, requestId } →
  // reuse handleOpenFile (file tab + extension viewers). A slow-hydration
  // fallback pending entry is written by the shell's dispatcher into
  // sessionStorage on this origin; consume and clear it on mount.
  const handleOpenFileRef = useRef(handleOpenFile);
  handleOpenFileRef.current = handleOpenFile;
  const handledOpenFileRequestsRef = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (typeof window === "undefined") return;
    const handle = (value: unknown) => {
      const detail = parseDesktopOpenFileDetail(value);
      if (!detail) return;
      if (detail.requestId) {
        const seen = handledOpenFileRequestsRef.current;
        if (seen.has(detail.requestId)) return;
        seen.add(detail.requestId);
        if (seen.size > 64) {
          const oldest = seen.values().next().value;
          if (oldest !== undefined) seen.delete(oldest);
        }
      }
      try { window.sessionStorage.removeItem(DESKTOP_OPEN_FILE_PENDING_KEY); } catch { /* storage unavailable */ }
      handleOpenFileRef.current(detail.path, getFileName(detail.path));
    };
    const onOpenFile = (event: Event) => handle(event);
    window.addEventListener(DESKTOP_OPEN_FILE_EVENT, onOpenFile);
    try {
      const raw = window.sessionStorage.getItem(DESKTOP_OPEN_FILE_PENDING_KEY);
      if (raw) handle(JSON.parse(raw));
    } catch { /* ignore malformed pending entries / storage failures */ }
    return () => window.removeEventListener(DESKTOP_OPEN_FILE_EVENT, onOpenFile);
  }, []);

  // PWA File Handling API (installed Chromium desktop app): manifest
  // `file_handlers` can only offer .html/.json candidates, so the real filter is
  // *.ppt.html / scene.json here. Received File objects are uploaded into the
  // active workspace's hidden .pi-attachments inbox and opened via the server
  // path (handleOpenFile) — a PWA receives bytes, never a local path.
  const activeCwdRef = useRef<string | null>(activeCwd);
  activeCwdRef.current = activeCwd;
  const translateRef = useRef(translate);
  translateRef.current = translate;
  useEffect(() => {
    if (typeof window === "undefined") return;
    const resolvePwaCwd = async (): Promise<string | null> => {
      if (activeCwdRef.current) return activeCwdRef.current;
      try {
        const res = await fetch(apiUrl("/api/default-cwd"), { method: "POST" });
        if (!res.ok) return null;
        const data = await res.json() as { cwd?: unknown };
        return typeof data?.cwd === "string" && data.cwd ? data.cwd : null;
      } catch {
        return null;
      }
    };
    const notifyPwa = (notice: PwaOpenNotice) => {
      const tr = translateRef.current;
      if (notice.key === "pwaFile.unsupported") {
        piWebToastService.show(tr("pwaFile.unsupported", { name: notice.params.name }), { tone: "error" });
      } else if (notice.key === "pwaFile.noWorkspace") {
        piWebToastService.show(tr("pwaFile.noWorkspace"), { tone: "error" });
      } else if (notice.key === "pwaFile.uploadFailed") {
        piWebToastService.show(tr("pwaFile.uploadFailed", { name: notice.params.name, error: notice.params.error }), { tone: "error" });
      } else {
        piWebToastService.show(tr("pwaFile.sceneNote"), { tone: "info" });
      }
    };
    installPwaLaunchQueue((files) => handlePwaLaunchFiles(files, {
      getCwd: resolvePwaCwd,
      uploadFile: async (file, directory, uploadPath) => {
        try {
          const form = new FormData();
          form.append("directory", directory);
          form.append("files", file, file.name);
          form.append("paths", uploadPath);
          const res = await fetch(apiUrl("/api/files/upload?conflict=overwrite&ensure=1"), { method: "POST", body: form });
          if (!res.ok) {
            const body = await res.json().catch(() => null) as { error?: unknown } | null;
            return { ok: false, error: typeof body?.error === "string" ? body.error : `HTTP ${res.status}` };
          }
          return { ok: true };
        } catch (error) {
          return { ok: false, error: String((error as Error)?.message || error) };
        }
      },
      openServerFile: (serverPath, fileName) => handleOpenFileRef.current(serverPath, fileName),
      notify: notifyPwa,
    }));
  }, []);

  // The explorer moved, renamed or deleted an entry: open tabs of it (or of
  // anything below a folder) follow it or close, parked workspaces included.
  // [上游 v0.21.0 融合] keptFileTabIds 一行不采纳（fork 用 panelKeepAlive 池，
  // 池按 id 自动清理，无需重定向）；file-drafts 跟随（原生 FileTextEditor 草稿）。
  const handleFileEntryMoved = useCallback((from: string, to: string) => {
    moveFileDrafts((filePath) => movedFilePath(filePath, from, to));
    setFileTabs((prev) => retargetFileTabs(prev, from, to));
    setActiveFileTabId((id) => (id ? retargetFileTabId(id, from, to) : id));
    setPanelTabOrder((order) => order.map((id) => retargetFileTabId(id, from, to)));
    for (const [key, workspace] of fileWorkspaceStatesRef.current) {
      fileWorkspaceStatesRef.current.set(key, {
        ...workspace,
        tabs: retargetFileTabs(workspace.tabs, from, to),
        activeTabId: workspace.activeTabId ? retargetFileTabId(workspace.activeTabId, from, to) : null,
      });
    }
  }, []);

  const handleFileEntryDeleted = useCallback((deleted: string) => {
    dropFileDrafts((filePath) => movedFilePath(filePath, deleted, deleted) !== null);
    const remaining = dropDeletedFileTabs(fileTabs, deleted);
    if (remaining !== fileTabs) {
      const closing = fileTabs.filter((tab) => !remaining.includes(tab)).map((tab) => tab.id);
      const next = panelTabAfterClosing(panelStripIds, closing);
      setFileTabs(remaining);
      setActiveFileTabId((id) => (id && closing.includes(id) ? next : id));
      if (!next) setRightPanelOpen(false);
    }
    for (const [key, workspace] of fileWorkspaceStatesRef.current) {
      const tabs = dropDeletedFileTabs(workspace.tabs, deleted);
      if (tabs === workspace.tabs) continue;
      const activeTabId = tabs.some((tab) => tab.id === workspace.activeTabId) ? workspace.activeTabId : tabs.at(-1)?.id ?? null;
      fileWorkspaceStatesRef.current.set(key, { ...workspace, tabs, activeTabId, open: workspace.open && activeTabId !== null });
    }
  }, [fileTabs, panelStripIds]);

  const handleOpenLinkedFile = useCallback((filePath: string, target?: FileLinkTarget) => {
    handleOpenFile(filePath, getFileName(filePath), { sourceSessionId: selectedSession?.id ?? null, target });
  }, [handleOpenFile, selectedSession?.id]);

  // "Open in file panel" for message images: the image tab mechanism was removed
  // (image previews are now handled by the file-editor extension's unified viewer
  // float; entry point in components/editor-image-preview.ts; falls back to the
  // upstream lightbox when the extension is absent).

  // File-editor extension session-files endpoint (folder tabs reuse the same tombstone
  // record/restore pipeline as files — kind distinguishes them). Centralized
  // here so only a real tab close removes (switch/refresh keep the tombstone).
  const recordFolder = useCallback((
    folderPath: string,
    action: "add" | "remove",
  ) => {
    const sid = (window as unknown as { __aitiEditor?: { _sessionId?: string } }).__aitiEditor?._sessionId;
    if (!sid || !folderPath) return;
    void fetch(apiUrl("/api/extensions/aiti-editor/session-files"), {
      method: "POST", cache: "no-store",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: sid, filePath: folderPath, kind: "folder", action }),
    }).catch(() => {});
  }, []);

  const handleOpenFolder = useCallback((
    folderPath: string,
    folderName: string,
    options?: { select?: boolean },
  ) => {
    if (options?.select !== false) {
      void recordRecent(folderPath, "folder").then((entries) => { if (entries) setFileRecents(entries); });
    }
    // Folder dock face first (folders uniformly go through the dock state machine —
    // the right-panel dock tab carries the full ⇱ position menu / ✕ / double-click
    // detach; the legacy folder tab has none of these controls). Falls back to the
    // legacy tab when the extension is not deployed/mounted. openFolderDocked
    // internally presents dock:right-panel → the host auto-expands the right panel and
    // activates the tab via piwe-float-present-change (including idempotent activate).
    // select:false = restorative background open (the editor's tombstone restore) →
    // forwarded as the state machine's auto marker, so it neither pulls up the
    // small-screen panel nor steals the active tab (mirrors the legacy branch below).
    const dockApi = (window as unknown as {
      __aitiFolder?: { openFolderDocked?: (p: string, z: string, opts?: { auto?: boolean }) => void };
    }).__aitiFolder;
    if (dockApi && typeof dockApi.openFolderDocked === "function") {
      dockApi.openFolderDocked(folderPath, "right-panel", { auto: options?.select === false });
      recordFolder(folderPath, "add");
      return;
    }
    const select = options?.select !== false; // default true
    const tabId = `folder:${folderPath}`;
    setFileTabs((prev) => openFolderTab(prev, { folderName, folderPath, tabId }));
    if (select) {
      setActiveFileTabId(tabId);
      revealFileTabOnOpen(); // user opened a folder → the tab bar follows it into view
      setRightPanelOpen(true);
      // Session restore (tombstone reopen) is owned by the rightPanelOpen effect above.
      if (isMobile) setSidebarOpen(false);
    }
    recordFolder(folderPath, "add");
  }, [isMobile, recordFolder, revealFileTabOnOpen]);

  // Right-panel empty state "open current working directory": open the CWD directly
  // when activeCwd exists; otherwise fetch the default working directory
  // (~/pi-cwd-YYYYMMDD, same semantics as the sidebar's "use default directory") and
  // open that — no directory picker is shown.
  const handleOpenCurrentWorkspace = useCallback(() => {
    if (activeCwd) {
      handleOpenFolder(activeCwd, getFileName(activeCwd));
      return;
    }
    void fetch(apiUrl("/api/default-cwd"), { method: "POST" })
      .then((res) => res.json())
      .then((data: { cwd?: string; error?: string }) => {
        if (data.cwd) {
          handleCwdChange(data.cwd, null, null);
          handleOpenFolder(data.cwd, getFileName(data.cwd));
        }
      })
      .catch(() => {});
  }, [activeCwd, handleCwdChange, handleOpenFolder]);

  // The right-panel header's "open folder" button was folded into its ⋯ menu:
  // prefer the folder extension's directory-picker service; without it the row
  // keeps the old fallback semantics (open the current working directory).
  const handlePickFolder = useCallback(() => {
    const pick = getExtClientService<{ directory: (p?: { initialPath?: string }) => Promise<string | null> }>("aiti-folder.pick");
    if (!pick) { handleOpenCurrentWorkspace(); return; }
    void pick.directory({ initialPath: activeCwd ?? undefined }).then((picked) => {
      if (picked) handleOpenFolder(picked, getFileName(picked));
    }).catch(() => {});
  }, [activeCwd, handleOpenCurrentWorkspace, handleOpenFolder]);

  // ── Generic primitives (policy-free): low-level tab count/pin/bulk-close
  //    capabilities for extensions ──
  // getFileTabs: return the list of currently open tabs (array order = open order).
  const handleGetFileTabs = useCallback(() =>
    // fileTabs excludes terminal tabs (terminals are stored separately in
    // terminalTabs); kind is narrowed to the two states declared by the host API.
    fileTabs.map((t) => ({ id: t.id, filePath: t.filePath, kind: (t.kind === "terminal" || t.kind === "side" ? (t.kind === "side" ? "agent" : "file") : t.kind) ?? "file", pinned: t.pinned })),
  [fileTabs]);
  // closeFileTabs: remove from state only + re-seat activation; policies such as
  // dirty confirmation / pin protection are the caller's (extension's) responsibility.
  const handleCloseFileTabs = useCallback((ids: string[]) => {
    const idSet = new Set(ids);
    if (idSet.size === 0) return;
    setFileTabs((prev) => {
      const next = prev.filter((t) => !idSet.has(t.id));
      if (next.length === 0) setRightPanelOpen(false);
      return next;
    });
    setActiveFileTabId((cur) => {
      if (cur && idSet.has(cur)) {
        const remaining = fileTabs.filter((t) => !idSet.has(t.id));
        return remaining.length > 0 ? remaining[remaining.length - 1].id : null;
      }
      return cur;
    });
  }, [fileTabs]);

  // Extension host common API registration (capabilities as-is, no interpretation;
  // AppShell stays message-free and enumeration-free)
  registerHostApi({
    openFile: handleOpenFile,
    openFolder: handleOpenFolder,
    revealDir: handleRevealDir,
    getFileTabs: handleGetFileTabs,
    closeFileTabs: handleCloseFileTabs,
    appendText: (text) => chatInputRef.current?.appendText(text),
    addImages: (files) => {
      const c = chatInputRef.current;
      if (!c) return false;
      c.addImages(files);
      c.focus();
      return true;
    },
    writeComposerValue: (text) => {
      const c = chatInputRef.current;
      if (!c) return false;
      c.setValueTracked(text);
      return true;
    },
    restoreComposerDraft: (draft) => {
      const c = chatInputRef.current;
      if (!c) return false; // composer not mounted: the caller must not consume the draft
      c.restoreDraft(draft);
      return true;
    },
  });

  // File open requested by the devtools extension (in-browser view — file tab):
  // "frontend open" clicked in a debug-target candidate detail
  useEffect(() => {
    const onAitiOpenFile = (e: MessageEvent) => {
      const m = e.data;
      if (m && m.__dbg === 1 && m.type === "aiti_open_file" && typeof m.payload?.filePath === "string") {
        handleOpenFile(m.payload.filePath, getFileName(m.payload.filePath), { sourceSessionId: selectedSession?.id ?? null });
      }
    };
    window.addEventListener("message", onAitiOpenFile);
    return () => window.removeEventListener("message", onAitiOpenFile);
  }, [handleOpenFile, selectedSession?.id]);

  /**
   * Async confirmation before closing/switching a file: the decision is handed to the
   * current viewer (the file-editor extension or another takeover owner). The core is
   * unaware of details like dirty state — it only calls the editor's
   * confirmClose(path) → Promise<boolean>; true = allow, false = block. Without a
   * confirmation capability (no takeover) the action is always allowed.
   */
  const askEditorClose = useCallback(async (filePath: string, isSwitch = false): Promise<boolean> => {
    try {
      const q = window.__aitiEditor?.confirmClose;
      if (typeof q !== "function") return true;
      return (await q(filePath, { isSwitch })) !== false;
    } catch {
      return true; // a confirmation error must not block closing
    }
  }, []);

  const guardedSelectFileTab = useCallback(async (tabId: string): Promise<boolean> => {
    if (tabId === activeFileTabId) return true;
    const prevId = activeFileTabId;
    const cur = fileTabs.find((t) => t.id === prevId);
    // Ask first, switch later: only switch when the editor allows; if blocked, stay
    // on the original tab (avoids optimistic switching that unloads the viewer before
    // a rejection, losing content). Without a confirmation capability (no takeover)
    // the switch is allowed; folder tabs have no editing state (FolderViewer is not
    // owned by the file-editor extension) and switch directly.
    if (cur?.filePath && cur.kind !== "folder") {
      const ok = await askEditorClose(cur.filePath, true);
      if (!ok) return false;
    }
    // User click/keyboard switch: bump the token so the tab bar scrolls the target
    // into view (a clicked target is usually already visible → no-op; only keyboard
    // Home/End jumps to an overflow tab actually scroll).
    revealFileTabOnOpen();
    // active may have been changed by another interaction while awaiting — switch
    // only if still resting on the original tab
    setActiveFileTabId((active) => (active === prevId ? tabId : active));
    return true;
  }, [activeFileTabId, fileTabs, askEditorClose, revealFileTabOnOpen]);

  // One menu for both entries: a tab's right-click selects it (the ⋯ menu's
  // position and close rows read the active tab) and opens that same menu,
  // instead of a second hand-built item list that drifts from it.
  const handleTabContextMenu = useCallback((tab: Tab) => {
    void guardedSelectFileTab(tab.id).then((selected) => {
      if (selected) setPanelMoreOpen(true);
    });
  }, [guardedSelectFileTab]);

  // [extension] T2 takeover: the sidebar "terminal" button → create a terminal tab (bridge
  // takeover prefers the command-terminal extension's shell, falling back to the
  // native PTY panel when absent — see TerminalPanelBridge); no longer connects to
  // the legacy command global directly (single entry point prevents double opens).
  const handleOpenTerminal = useCallback((cwd: string, forceNew?: boolean) => {
    const open = (target: string) => {
      const existing = forceNew ? undefined : terminalTabs.find((tab) => tab.cwd === target);
      const tab = existing ?? newTerminalTab(target);
      if (!existing) setTerminalTabs((tabs) => [...tabs, tab]);
      setActiveFileTabId(tab.id);
      revealFileTabOnOpen(); // user opened a terminal tab → the tab bar follows it into view
      setRightPanelOpen(true);
      if (isMobile) setSidebarOpen(false);
    };
    // Chat links hand over home-relative paths (`~/x`): a terminal tab needs the absolute working
    // directory (the shell backend expands it too, but the tab identity and label use this path).
    const wantsHome = cwd === "~" || cwd.startsWith("~/") || cwd.startsWith("~\\");
    const home = getHomeDir();
    if (wantsHome && !home) {
      // Home directory not fetched yet: resolve it once, then open with the expanded path.
      void ensureHomeDir().then((dir) => open(expandHomePath(cwd, dir)));
      return;
    }
    open(expandHomePath(cwd, home));
  }, [terminalTabs, isMobile, revealFileTabOnOpen]);

  // `core.terminal.open`: the same tab the sidebar's terminal button would open.
  useEffect(() => {
    kbHostRef.current.openTerminal = () => {
      if (!activeCwd) return false;
      handleOpenTerminal(activeCwd);
      return true;
    };
  }, [activeCwd, handleOpenTerminal]);

  // closing finalization (upstream #695 semantics + local removal in takeover mode):
  // restart swaps in a new id in place once termination completes (wait for the old
  // process to die before creating the new one — docs/terminal.md Lifecycle); in
  // takeover mode there is no restart, so closing is always "close" (local removal
  // suffices; shell lifecycle belongs to the command-terminal extension).

  // A terminal's + button: another shell in the same folder, in a tab of its own.
  const handleNewTerminal = useCallback((cwd: string) => {
    const tab = newTerminalTab(cwd);
    // Numbered from the tabs as the update finds them, so two quick clicks get different numbers.
    setTerminalTabs((tabs) => [...tabs, { ...tab, n: nextTerminalNumber(tabs, cwd) }]);
    setActiveFileTabId(tab.id);
  }, []);

  // The switcher and strip make the same main-chat pick as a sidebar row.
  const handleSelectAgent = (session: SessionInfo) => {
    const select = () => handleSelectSession(session);
    if (session.id === selectedSession?.id) select();
    else selectWhenSessionViewReady(session.id, select, SELECT_WAIT_MS, Date.parse(session.modified));
  };

  // Subagent work opens in a right-panel tab instead of hijacking the main chat.
  const handleOpenSubagentTab = useCallback((sessionId: string, label: string, side?: boolean) => {
    setAgentTabs((prev) => prev.some((tab) => tab.sessionId === sessionId)
      ? prev
      : [...prev, { sessionId, label, ...(side ? { side: true } : {}) }]);
    setActiveFileTabId(`agent:${sessionId}`);
    setRightPanelOpen(true);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);

  // The agent switcher's side-panel button: opens a subagent's tab, or closes
  // it when the open panel already has it (the panel closes with its last tab).
  // The switcher stays open beside the panel, except on phones, where the
  // panel covers the chat.
  const openSubagentTabIds = useMemo(
    () => new Set(rightPanelOpen ? agentTabs.map((tab) => tab.sessionId) : []),
    [agentTabs, rightPanelOpen],
  );
  const handleToggleSubagentTab = (sessionId: string, label: string, side?: boolean) => {
    if (openSubagentTabIds.has(sessionId)) {
      handleCloseFileTab(`agent:${sessionId}`);
      return;
    }
    if (isMobile) setActiveTopPanel(null);
    if (side) handleOpenSubagentTab(sessionId, label, true);
    else handleViewSubagent(sessionId, label);
  };

  // Leave the current panel in place during the read. A newer pick, closing
  // the panel or leaving the family must not let a late read reopen it.
  const pendingAgentTab = useRef<(() => void) | null>(null);
  useLayoutEffect(() => () => { pendingAgentTab.current = null; }, [activeFileTabId, rightPanelOpen, sideTabOwner, fileWorkspaceGeneration]);
  const panelRef = rightPanelResizer.panelRef;
  const agentButton = useRef<{ button: HTMLButtonElement; top: number } | null>(null);
  const handleViewSubagent = useCallback((sessionId: string, label: string, button?: HTMLButtonElement) => {
    const open = () => {
      if (pendingAgentTab.current !== open) return;
      pendingAgentTab.current = null;
      if (sessionId === selectedSessionRef.current?.id) return;
      if (button?.isConnected && panelRef.current?.classList.contains("right-panel-closed")) {
        agentButton.current = { button, top: button.getBoundingClientRect().top };
      }
      handleOpenSubagentTab(sessionId, label);
    };
    pendingAgentTab.current = open;
    whenSessionViewReady(sessionId, open);
  }, [handleOpenSubagentTab, panelRef]);

  // The split panel narrows the chat as it opens. Keep the pressed card in
  // place as text above it wraps, unless the reader has scrolled meanwhile.
  useLayoutEffect(() => {
    const anchor = agentButton.current;
    agentButton.current = null;
    const panel = panelRef.current;
    const chat = anchor?.button.closest<HTMLElement>("[data-chat-scroll]");
    if (!anchor || !panel || !chat) return;
    let scrollTop = chat.scrollTop;
    const hold = () => {
      if (!anchor.button.isConnected || chat.scrollTop !== scrollTop) return;
      chat.scrollTop += anchor.button.getBoundingClientRect().top - anchor.top;
      scrollTop = chat.scrollTop;
    };
    hold();
    const transitions = panel.getAnimations();
    if (!transitions.length || typeof ResizeObserver === "undefined") return;
    // Chromium's own scroll anchoring moves the chat too, which hold() would take for the reader.
    chat.style.overflowAnchor = "none";
    const observer = new ResizeObserver(hold);
    observer.observe(chat);
    const stop = () => {
      observer.disconnect();
      chat.style.overflowAnchor = "";
    };
    void Promise.allSettled(transitions.map((t) => t.finished)).then(stop);
    return stop;
  }, [panelRef, rightPanelOpen]);

  // A side chat's tab belongs to its parent's panel: opened here while the main
  // chat shows that family, else saved with the parent, where the restore effect
  // above finds it as the parent arrives. False when it waits there.
  const openSideChatTab = useCallback((session: SessionInfo, label: string) => {
    const parentId = session.relation?.kind === "side" ? session.relation.parentSessionId : null;
    if (!parentId || parentId === sideTabOwnerRef.current) {
      handleOpenSubagentTab(session.id, label, true);
      return true;
    }
    try {
      const key = sideTabsKey(parentId);
      window.sessionStorage.setItem(key, appendSideTab(window.sessionStorage.getItem(key), session.id, label));
    } catch { /* storage is optional */ }
    return false;
  }, [handleOpenSubagentTab]);

  // A search hit in a side chat never picks it as the main chat (ADR 0007): its
  // parent opens with the side chat's tab, as the Agents switcher's tab button
  // shows it.
  const handleSelectSideChat = useCallback((session: SessionInfo) => {
    const sessionCatalog = sessionCatalogRef.current;
    const target = sideChatHit(session, sessionCatalog, translate("agentSwitcher.sideChat"));
    const parent = target ? sessionCatalog.find((item) => item.id === target.parentSessionId) : undefined;
    // The search can read a list newer than this page's, which the running poll
    // brings up to date: until then a parent it lacks cannot be opened.
    if (!target || !parent) return;
    // The side chat is listed at once: a tab restore keeps only listed sessions.
    setSessionCatalog((prev) => (prev.some((item) => item.id === session.id) ? prev : [session, ...prev]));
    if (!openSideChatTab(session, target.label)) handleSelectSession(parent);
  }, [handleSelectSession, openSideChatTab, translate]);

  // `/side` landed (hooks/useAgentSession): open the forked chat's tab, seed
  // its composer when the command carried a prompt, and refresh the list so
  // the family's badge folds the new member in. A fork that landed after the
  // main chat moved on leaves its tab with its own session.
  const handleSideSession = useCallback((session: SessionInfo, prompt: string | null) => {
    if (prompt) setSideChatPrompts((prev) => ({ ...prev, [session.id]: prompt }));
    setSessionCatalog((prev) => [session, ...prev.filter((item) => item.id !== session.id)]);
    openSideChatTab(session, translate("agentSwitcher.sideChat"));
    setRefreshKey((key) => key + 1);
  }, [openSideChatTab, translate]);

  // The switcher's New side chat, on the main agent's row, whichever family member the main chat shows.
  const handleNewSideChat = useCallback(async (rootSessionId: string) => {
    const result = await createSideChat(rootSessionId, translate);
    if ("error" in result) return result.error;
    if (isMobile) setActiveTopPanel(null);
    handleSideSession(result.session, null);
    return null;
  }, [handleSideSession, isMobile, translate]);

  // A side chat's first prompt names it: read the name when a run in an open tab starts or ends.
  const runningSideTabs = agentTabs.filter((tab) => tab.side && runningSessionIds.has(tab.sessionId)).map((tab) => tab.sessionId).join();
  useEffect(() => {
    if (runningSideTabs) setRefreshKey((key) => key + 1);
  }, [runningSideTabs]);

  const handleTerminalClosed = (tab: TerminalTab) => {
    const replacement = tab.closing === "restart" ? newTerminalTab(tab.cwd, tab.n) : null;
    const next = panelTabAfterClosing(panelStripIds, [tab.id], replacement?.id);
    setTerminalTabs((tabs) => tabs.flatMap((item) => item.id !== tab.id ? [item] : replacement ? [replacement] : []));
    // Detached-window continuity: after a restart swaps the id, the window follows
    // the new id (otherwise the terminal would drop back into the right panel).
    if (replacement && detachedTabIds.has(tab.id)) {
      setDetachedTabIds((prev) => {
        const nextIds = new Set(prev);
        nextIds.delete(tab.id);
        nextIds.add(replacement.id);
        return nextIds;
      });
    }
    // [上游 v0.21.0 融合] 激活回退取 panelTabAfterClosing（strip 顺序最后一个存活
    // tab，涵盖 dock/extension tab，比旧链路 file→terminal→agent 更全）。
    setActiveFileTabId((current) => current !== tab.id ? current : next);
    if (!next) setRightPanelOpen(false);
  };

  // Native fallback layer: restart = finalize close with a restart marker
  // (TerminalPanel calls back above once termination completes); on close failure
  // (DELETE network failure etc.) clear the marker and keep the tab retryable.
  const handleTerminalRestart = (tabId: string) => {
    setTerminalTabs((tabs) => tabs.map((tab) => tab.id === tabId && !tab.closing ? { ...tab, closing: "restart" } : tab));
  };
  const handleTerminalCloseError = (tabId: string) => {
    setTerminalTabs((tabs) => tabs.map((tab) => tab.id === tabId && tab.closing ? { ...tab, closing: undefined } : tab));
  };

  // A long-lived UI opening shows its tab at once, as pi's TUI shows the component (a phone
  // swaps the chat for the panel, as opening a file does). One the page saw before, replayed
  // when the chat comes back to its session, only returns as a tab. A closed one's tab goes,
  // and the panel closes with its last tab.
  const seenLongLivedTabsRef = useRef(new Set<string>());
  const longLivedTabIds = longLivedTabs.map((tab) => tab.id).join("\n");
  const previousLongLivedTabIdsRef = useRef<readonly string[]>([]);
  useEffect(() => {
    const ids = longLivedTabIds ? longLivedTabIds.split("\n") : [];
    const previous = previousLongLivedTabIdsRef.current;
    previousLongLivedTabIdsRef.current = ids;
    const opened = ids.filter((id) => !seenLongLivedTabsRef.current.has(id));
    for (const id of opened) seenLongLivedTabsRef.current.add(id);
    const newest = opened.at(-1);
    if (newest) {
      setActiveFileTabId(newest);
      setRightPanelOpen(true);
      revealFileTabOnOpen(); // web card opening is user-initiated → bring the tab into view (fork reveal contract)
      if (isMobile) {
        setSidebarOpen(false);
        setActiveTopPanel(null);
      }
      return;
    }
    const closed = previous.filter((id) => !ids.includes(id));
    if (closed.length === 0) return;
    // The strip no longer has the closed UIs' tabs.
    const next = panelTabAfterClosing(panelStripIds, closed);
    setActiveFileTabId((current) => current && closed.includes(current) ? next : current);
    if (!next) setRightPanelOpen(false);
  }, [longLivedTabIds, isMobile, panelStripIds, revealFileTabOnOpen]);

  const performCloseFileTab = useCallback(async (tabId: string): Promise<boolean> => {
    // Agent tabs are view-only entries: closing the tab unmounts the viewer, the
    // subagent session itself keeps running.
    const remainingAgentTabs = agentTabs.filter((tab) => `agent:${tab.sessionId}` !== tabId);
    const finishClose = () => {
      setFileTabs((prev) => {
        const next = prev.filter((t) => t.id !== tabId);
        // Only collapse the panel when nothing else is left in it: closing the last
        // file while a docked extension panel or long-lived UI still occupies a tab
        // must not hide that tab.
        if (next.length === 0 && terminalTabs.length === 0 && remainingAgentTabs.length === 0
          && panelTabs.every((t) => t.id === tabId)) setRightPanelOpen(false);
        return next;
      });
      if (remainingAgentTabs.length !== agentTabs.length) {
        setAgentTabs((prev) => prev.filter((tab) => `agent:${tab.sessionId}` !== tabId));
      }
      setActiveFileTabId((cur) => {
        if (cur !== tabId) return cur;
        const remaining = fileTabs.filter((t) => t.id !== tabId);
        return remaining.at(-1)?.id ?? terminalTabs.at(-1)?.id ?? lastAgentTabId(remainingAgentTabs);
      });
    };
    const closing = fileTabs.find((t) => t.id === tabId);
    if (closing?.kind === "folder" && closing.filePath) {
      recordFolder(closing.filePath, "remove");
    }
    // A file with unsaved edits asks first; closing its tab ends the edit.
    const fileTab = tabId.startsWith("file:") ? fileTabs.find((tab) => tab.id === tabId) : undefined;
    const draftPath = fileTab?.filePath;
    if (draftPath) {
      if (hasUnsavedFileDraft(draftPath)) {
        const ok = await hostConfirm({
          message: translate("files.discardEdit", { file: fileTab.label }),
          confirmText: translate("common.discard"),
          danger: true,
        });
        if (!ok) return false;
      }
      endFileDraft(draftPath);
    }
    finishClose();
    return true;
  }, [fileTabs, terminalTabs, recordFolder, agentTabs, translate, panelTabs]);

  // Close one right-dock tab through its kind-specific path. Resolves true once the
  // close request went through, false when a confirmation was cancelled; batch
  // actions await it one tab at a time so dialogs never stack.
  const closePanelTab = useCallback(async (tabId: string): Promise<boolean> => {
    // [上游 v0.21.0 融合] A long-lived UI closes itself: its card is cancelled, or its
    // TUI gets Esc, and its tab goes once the UI is gone.
    if (tabId.startsWith(LONG_LIVED_UI_TAB_PREFIX)) {
      longLivedUiFeed?.close(tabId.slice(LONG_LIVED_UI_TAB_PREFIX.length));
      return true;
    }
    // dock tab (floating-dialog extension dock v0.5.0): ✕ = state-machine close
    // (command event, zero host state cleanup — dock tabs never enter
    // fileTabs/terminalTabs state; activation fallback is handled by the
    // present-change closed branch)
    if (tabId.startsWith("dock:")) {
      const key = tabId.slice(5);
      // File dock face (file-editor extension file-dock, 2026-09-16): ✕ = close file —
      // run the editor's dirty confirmation first (confirmClose true-close semantics;
      // dirty files get a custom dialog), and only send the close command once
      // allowed; instance removal / dockPref cleanup is finalized by the extension's
      // closed listener. Other dock tabs are sent straight through as before.
      if (key.startsWith("aiti-editor:file:")) {
        const facePath = key.slice("aiti-editor:file:".length);
        if (!(await askEditorClose(facePath))) return false;
      }
      try { window.dispatchEvent(new CustomEvent("piwe-float-present-command", { detail: { key, mode: "close" } })); } catch { /* ignore */ }
      return true;
    }
    // terminal tabs go through closing finalization (bridge-local removal, see
    // handleTerminalClosed)
    if (terminalTabs.some((tab) => tab.id === tabId)) {
      setTerminalTabs((tabs) => tabs.map((tab) => tab.id === tabId && !tab.closing ? { ...tab, closing: "close" } : tab));
      return true;
    }
    // file-editor close guard: asynchronously ask the file viewer whether closing is
    // allowed (folder tabs have no editing state and close directly)
    const closing = fileTabs.find((t) => t.id === tabId);
    if (closing?.kind !== "folder" && closing?.filePath) {
      if (!(await askEditorClose(closing.filePath))) return false;
    }
    return performCloseFileTab(tabId);
  }, [fileTabs, terminalTabs, askEditorClose, performCloseFileTab, longLivedUiFeed]);

  const handleCloseFileTab = useCallback((tabId: string) => { void closePanelTab(tabId); }, [closePanelTab]);

  // Menu row 2: the close family addresses the whole right-dock tab strip (files,
  // folders, terminals, docked extension panels, agent tabs, long-lived UIs) in the
  // strip's own order. Batch actions skip pinned tabs and close one tab at a time so
  // a dirty-file confirmation is never stacked under another.
  const handlePanelMoreClose = useCallback((action: CloseAction) => {
    if (action === "self") {
      if (!activeFileTabId) { setRightPanelOpen(false); return; }
      void closePanelTab(activeFileTabId);
      return;
    }
    const items = panelTabs.filter((item) => !item.closing);
    const idx = items.findIndex((item) => item.id === activeFileTabId);
    if (action !== "all" && idx < 0) return;
    const targets = (action === "all"
      ? items
      : action === "left" ? items.slice(0, idx) : items.slice(idx + 1)
    ).filter((item) => !item.pinned);
    if (targets.length === 0) {
      // An empty strip has nothing to address; pinned-only strips must stay open.
      if (action === "all" && items.length === 0) setRightPanelOpen(false);
      return;
    }
    // "all" also targets the active tab: move activation to the rightmost survivor
    // first, so the per-tab fallback never points at a tab closed earlier in the run.
    let survivor: string | null = null;
    if (action === "all") {
      const targetIds = new Set(targets.map((item) => item.id));
      survivor = items.filter((item) => !targetIds.has(item.id)).at(-1)?.id ?? null;
      setActiveFileTabId((cur) => (cur && targetIds.has(cur) ? survivor : cur));
    }
    void (async () => {
      for (const item of targets) {
        if (!(await closePanelTab(item.id))) {
          // Cancelled: the tab stays open. An "all" run already moved activation
          // to a survivor, so put it back on the tab that asked for a decision.
          if (action === "all") setActiveFileTabId(item.id);
          return;
        }
      }
      // Every closable tab is gone and no pinned survivor keeps the strip alive.
      if (action === "all" && !survivor) setRightPanelOpen(false);
    })();
  }, [panelTabs, activeFileTabId, closePanelTab]);

  // ═══ [floating-dialog extension tab-detach v0.6.0] detach / re-dock (plan §5.1) ═══
  const detachTab = useCallback((tabId: string) => {
    // Initial geometry = the right-panel content area's size at the detach instant
    // (the window grows in place); measured via ref before mount and stored in state.
    const rect = rightPanelContentRef.current?.getBoundingClientRect();
    setDetachInitGeom({ w: Math.round(rect?.width || 720), h: Math.round(rect?.height || 480) });
    setDetachedTabIds((prev) => prev.has(tabId) ? prev : new Set(prev).add(tabId));
    // Activation fallback: same algorithm as performCloseFileTab (remaining.at(-1)
    // within the panel, across file/terminal).
    setActiveFileTabId((cur) => {
      if (cur !== tabId) return cur;
      const remainingFiles = fileTabs.filter((t) => t.id !== tabId);
      const remainingTerms = terminalTabs.filter((t) => t.id !== tabId);
      return remainingFiles.at(-1)?.id ?? remainingTerms.at(-1)?.id ?? null;
    });
    // panelTabs fully empty → collapse the right panel (same semantics as "collapse
    // when the last tab closes"; the detached window persists, independent of the
    // right panel's open state).
    const remainingPanel = fileTabs.filter((t) => t.id !== tabId).length + terminalTabs.filter((t) => t.id !== tabId).length;
    if (remainingPanel === 0) setRightPanelOpen(false);
  }, [fileTabs, terminalTabs]);

  const dockBackTab = useCallback((tabId: string) => {
    setDetachedTabIds((prev) => {
      const next = new Set(prev);
      next.delete(tabId);
      return next;
    });
    // Activate on return so the user sees it immediately (re-open the right panel +
    // activate the tab + scroll it into view).
    setActiveFileTabId(tabId);
    revealFileTabOnOpen();
    setRightPanelOpen(true);
  }, [revealFileTabOnOpen]);

  // TabBar double click: detaching a dock tab = the state machine's existing
  // present(k,"float") transition (zero new mechanisms, plan §5.8; the command-event
  // channel matches the handleCloseFileTab dock branch, the host imports no extension
  // code); file/folder/terminal = tabHost detach. The mobile right panel is an
  // overlay drawer where detach semantics tangle → disabled.
  const handleTabDoubleClick = useCallback((tab: Tab) => {
    if (tab.kind === "dock") {
      try { window.dispatchEvent(new CustomEvent("piwe-float-present-command", { detail: { key: tab.id.slice(5), mode: "float" } })); } catch { /* ignore */ }
      return;
    }
    if (isMobile || tab.closing) return;
    detachTab(tab.id);
  }, [detachTab, isMobile]);

  // File tab ⇱ "left panel · block / right panel · panel" (file dock face,
  // 2026-09-16): explicit docking — handed to the extension's dockFile (add instance →
  // close the host tab → present dock:zone). When the extension is absent the TabBar
  // does not render these two entries (the prop is always passed; absence = no-op).
  const handleDockFileTab = useCallback((tab: Tab, zone: "sidebar" | "right-panel") => {
    const dock = window.__aitiEditor?.dockFile;
    if (typeof dock !== "function" || !tab.filePath) return;
    dock(tab.filePath, zone);
  }, []);
  // Panel menu row 1: dock-position buttons for the active panel tab. Dock tabs go
  // through the floating-dock service (present / windowOpenerOf); file tabs reuse the
  // host ⇱ model (TabBar.filePosMenuItems).
  const panelDockPositions = useMemo(() => {
    const tab = panelTabs.find((item) => item.id === activeFileTabId);
    if (!tab) return [];
    if (tab.kind === "dock") {
      const key = tab.id.slice(5);
      const g = (window as unknown as { __piweFloat?: { present?: (k: string, m: string) => void; presented?: (k: string) => string; windowOpenerOf?: (k: string) => (() => void) | null; zonesOf?: (k: string) => string[] } }).__piweFloat;
      if (!g || typeof g.present !== "function") return [];
      const cur = typeof g.presented === "function" ? String(g.presented(key) ?? "") : "";
      const opener = typeof g.windowOpenerOf === "function" ? g.windowOpenerOf(key) : null;
      const zones = typeof g.zonesOf === "function" ? (g.zonesOf(key) ?? []) : [];
      const sidebarZone = zones.find((z) => z.startsWith("sidebar"));
      const out: Array<{ key: string; label: string; icon: ReactNode; active?: boolean; run: () => void }> = [];
      if (opener) out.push({ key: "new-window", label: translate("files.posNewWindow"), icon: <DockPosIcon name="new-window" />, run: () => opener() });
      out.push({ key: "float", label: translate("files.posDetach"), icon: <DockPosIcon name="float" />, active: cur === "floating", run: () => g.present!(key, "float") });
      if (sidebarZone) out.push({ key: "sidebar-explorer", label: translate("files.posSidebar"), icon: <DockPosIcon name="panel-left" />, active: cur === `docked:${sidebarZone}`, run: () => g.present!(key, `docked:${sidebarZone}`) });
      out.push({ key: "right-panel", label: translate("files.posPanel"), icon: <DockPosIcon name="panel-right" />, active: cur === "docked:right-panel", run: () => g.present!(key, "docked:right-panel") });
      return out;
    }
    if ((tab.kind ?? "file") === "file") {
      return filePosMenuItems(tab, translate, { onDetachTab: handleTabDoubleClick, onOpenViewerWindow: (t2) => openViewerWindowHost(t2.filePath, activeCwd), onDockFileTab: handleDockFileTab })
        .map((p2) => ({ key: p2.key, label: p2.label, icon: <DockPosIcon name={p2.icon} />, run: p2.run }));
    }
    return [];
  }, [panelTabs, activeFileTabId, translate, handleTabDoubleClick, activeCwd, handleDockFileTab]);
  // ═══ [tab-detach handling end] ═══

  // TabBody host context (shared by the right panel and detached windows; handlers
  // are passed through unchanged, no policy differences).
  const tabBodyCtx: TabBodyCtx = {
    cwd: activeCwd ?? null,
    gitRefreshKey: explorerRefreshKey,
    panelOpen: rightPanelOpen,
    selectedSessionId: selectedSession?.id ?? null,
    // [上游 #1107 融合适配] TabBody 按三参调用；generation 取 ref 当前值（分离窗口
    // 可能持有旧 ctx，读 ref 保证驻留判定不落到陈旧闭包）。
    onStateChange: (tabId, viewerRevision, viewerState) =>
      handleFileViewerStateChange(fileWorkspaceGenerationRef.current, tabId, viewerRevision, viewerState),
    onLineMention: handleFileLineMention,
    onAtMention: handleAtMention,
    openFile: handleOpenFile,
    openFolder: handleOpenFolder,
    onTerminalClosed: handleTerminalClosed,
    onTerminalRestart: handleTerminalRestart,
    onTerminalCloseError: handleTerminalCloseError,
    onOpenShellTab: (openCwd) => handleOpenTerminal(openCwd, true),
  };
  // Content dispatch target: looked up directly in the panelTabs derived surface
  // (detached excluded, dock tabs included — dock is not in fileTabs). Null when a
  // terminal is active (its always-mounted container handles it; see the hidden
  // container list below).
  const activeTabForBody: Tab | null = panelTabs.find((t) => t.id === activeFileTabId) ?? null;

  // An extension's ctx.shutdown() ended the session's runtime, as pi quits: leave it the
  // way a deleted session is left (the refreshed list shows whether its file remains).
  const handleSessionEnded = useCallback((sessionId: string) => {
    const shown = selectedSessionRef.current?.id === sessionId;
    handleSessionDeleted(sessionId);
    // Ended or deleted elsewhere: what was typed there goes to the fresh composer in its place.
    const draftKey = activeNewSessionDraftKeyRef.current;
    if (shown && draftKey) {
      const input = chatInputRef.current;
      if (input) input.rekeyDraft(sessionId, draftKey);
      else apiRekeyDraft(sessionId, draftKey);
    }
    handleCloseFileTab(`agent:${sessionId}`);
  }, [handleSessionDeleted, handleCloseFileTab]);

  // The Agents switcher's Delete on a side chat or a settled subagent: its tab
  // goes with it, and the main chat showing it goes back to the parent, as the
  // Main agent row does (`handleSessionDeleted` would leave the family for a
  // fresh composer).
  const handleDeleteFamilyMember = useCallback(async (sessionId: string, root: SessionInfo): Promise<string | null> => {
    const result = await deleteFamilyMember(sessionId);
    if (result) return result.error;
    getDraftApi()?.clearAllDrafts(sessionId);
    handleCloseFileTab(`agent:${sessionId}`);
    if (selectedSessionRef.current?.id === sessionId) {
      handleSelectSession(root);
      setRefreshKey((key) => key + 1);
    } else {
      handleSessionDeleted(sessionId);
    }
    return null;
  }, [handleCloseFileTab, handleSelectSession, handleSessionDeleted]);

  // One session, one chat: opening a subagent or side chat in the main chat closes its tab.
  const selectedSessionId = selectedSession?.id;
  useEffect(() => {
    if (agentTabs.some((tab) => tab.sessionId === selectedSessionId)) handleCloseFileTab(`agent:${selectedSessionId}`);
  }, [agentTabs, handleCloseFileTab, selectedSessionId]);

  const handleViewFullHistory = useCallback(() => {
    if (!selectedSession) return;
    openFullHistory(
      selectedSession.id,
      apiUrl(`/api/sessions/${encodeURIComponent(selectedSession.id)}/export?inline=1`),
    );
  }, [selectedSession]);

  const handleExportPrompts = useCallback(() => {
    if (!selectedSession) return;
    setExportDialogOpen(true);
  }, [selectedSession]);

  // Show chat area if a session is selected, or if we have a cwd to start a new session in
  const effectiveNewSessionCwd = newSessionCwd ?? (selectedSession === null && activeCwd ? activeCwd : null);
  // Target workspace chosen on the new-session page (unselected = current). Used only
  // as the target for session creation / models / trust checks; it does not
  // participate in the sidebar's selectedCwd sync — so the app workspace does not
  // switch immediately after choosing.
  const targetNewSessionCwd = newSessionWorkspace ?? effectiveNewSessionCwd;
  // Workspace dropdown candidates: recent projects (by activity) + the current cwd
  // (always present); add the staged target when it is missing from the list.
  const newSessionWorkspaceOptions = useMemo(() => {
    const options = getRecentProjects(sessionCatalog).map((p) => ({ key: p.key, root: p.root }));
    if (effectiveNewSessionCwd && !options.some((p) => p.root === effectiveNewSessionCwd)) {
      options.unshift({ key: effectiveNewSessionCwd, root: effectiveNewSessionCwd });
    }
    if (newSessionWorkspace && !options.some((p) => p.root === newSessionWorkspace)) {
      options.push({ key: newSessionWorkspace, root: newSessionWorkspace });
    }
    return options;
  }, [sessionCatalog, effectiveNewSessionCwd, newSessionWorkspace]);
  // The draft pad's top workspace dropdown reads the same candidates through
  // the `pi-web.newSessionDraft` service.
  useEffect(() => {
    setNewSessionWorkspaceOptions(newSessionWorkspaceOptions);
  }, [newSessionWorkspaceOptions]);
  // Switch the target workspace: remount the composer (sessionKey) — if the old cwd's
  // runtime was already ensured (e.g. the system-prompt panel or slash-command list
  // was opened), it must not catch messages meant for the new workspace; drafts are
  // restored across mounts by the draft-keeper extension (on mount with the same
  // draftKey the keeper runs keyChange(first) + scan backfill).
  const handleNewSessionWorkspaceChange = useCallback((cwd: string | null) => {
    const next = cwd && cwd !== (newSessionCwd ?? activeCwd) ? cwd : null;
    if (next === newSessionWorkspace) return;
    setNewSessionWorkspace(next);
    setSessionKey((k) => k + 1);
  }, [activeCwd, newSessionCwd, newSessionWorkspace]);
  const newSessionDraftKey = selectedSession === null && effectiveNewSessionCwd
    ? newSessionDraftKeyFor(newSessionDraftId, effectiveNewSessionCwd)
    : null;
  // A "Create & switch" prompt rides the fresh composer once (see the send delegate).
  const freshSessionPrompt = selectedSession === null && newSessionCwd ? pendingNewSessionPrompt : null;
  useLayoutEffect(() => {
    activeNewSessionDraftKeyRef.current = newSessionDraftKey;
  }, [newSessionDraftKey]);

  // ── "pi-web.newSession" host service (slot-extra red line: data only in extra, callbacks live here):
  //    extensions move the fresh composer to a cwd (session-manager's upload-workspace button
  //    in the welcome page's workspace picker). Goes through handleNewSession directly — the same
  //    final action as the sidebar's startNewSessionIn (draft parking/restore + composer remount),
  //    without depending on sidebarControlRef (null while an extension takes over sidebarContent).
  //    Getter delegates to the latest closure (same ref pattern as hostUiRef); registers once on
  //    mount; absent on older hosts.
  // no-op defaults document the service shape; the real implementations are assigned below
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  const newSessionSvcRef = useRef({ setCwd: (_path: string) => {}, setTarget: (_path: string | null) => {}, getCwd: (): string | null => null });
  newSessionSvcRef.current.setCwd = (path: string) => {
    if (typeof path !== "string" || !path) return;
    const tempId = typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : fallbackRandomId();
    handleNewSession(tempId, path, null, { carryComposer: true });
  };
  // Staging (the welcome page selector's semantics): record the target only; the app workspace
  // switches when the session is created (handleSessionCreated). The same path the native <select>
  // takes (handleNewSessionWorkspaceChange), so an extension takeover keeps its behavior.
  newSessionSvcRef.current.setTarget = (path: string | null) => {
    handleNewSessionWorkspaceChange(typeof path === "string" && path ? path : null);
  };
  // Current staged/active cwd for extensions that target "the session the user is looking at":
  // the welcome page's staged workspace wins, then the open session, then null.
  newSessionSvcRef.current.getCwd = () => effectiveNewSessionCwd ?? selectedSession?.cwd ?? null;
  useEffect(() => {
    return registerExtClientService("pi-web", "pi-web.newSession", {
      get setCwd() { return newSessionSvcRef.current.setCwd; },
      get setTarget() { return newSessionSvcRef.current.setTarget; },
      get getCwd() { return newSessionSvcRef.current.getCwd; },
    });
  }, []);
  // ── "pi-web.newSessionDraft" host service (the draft-pad extension): the parked
  //    fresh-composer draft as one object (text/images/choices), editable from another
  //    surface while the user reads an old session. Slot I/O stays in lib/new-session-draft;
  //    this only supplies the page-level actions.
  const carryDraftOptions = (draft: NonNullable<ReturnType<typeof getNewSessionDraft>>) => {
    // The full new-session page opens on what the pad showed (explicit draft picks,
    // else the live chat / saved preference resolved by the shared helper).
    const resolved = resolveNewSessionDraftOptions(draft, getChatOptions(), readNewSessionDetachPreference());
    setCarriedNewSessionChoices({
      model: resolved.model,
      thinkingLevel: isThinkingLevel(resolved.thinkingLevel) ? resolved.thinkingLevel : null,
    });
    setCarriedNewSessionBackend(resolved.backend);
    setCarriedNewSessionToolPreset(isToolPreset(resolved.toolPreset) ? resolved.toolPreset : null);
    setCarriedNewSessionDetach(resolved.detach);
  };
  const newSessionDraftSvcRef = useRef<{
    openFullPage: () => void;
    sendAndSwitch: () => void;
    sendInBackground: (options?: { delayed?: DelayedSendValue | null }) => Promise<{ ok: boolean; sessionId?: string; scheduledAt?: number; error?: string }>;
  }>({
    openFullPage: () => {},
    sendAndSwitch: () => {},
    sendInBackground: async () => ({ ok: false, error: "unsupported" }),
  });
  const tempNewSessionId = () => typeof crypto.randomUUID === "function" ? crypto.randomUUID() : fallbackRandomId();
  newSessionDraftSvcRef.current.openFullPage = () => {
    const draft = getNewSessionDraft();
    if (!draft) return;
    carryDraftOptions(draft);
    handleNewSession(tempNewSessionId(), draft.cwd);
  };
  // "Create & switch": run the composer's pre-send chain here (the fresh page's auto-submit
  // starts at useAgentSession.handleSend, so ChatInput's gate/hooks would otherwise be
  // skipped), write the final text back to the draft, then open the page and let its
  // initialPrompt submit it. The box and the prompt hold the same text, so a failed send
  // restores without duplicating.
  newSessionDraftSvcRef.current.sendAndSwitch = () => {
    const draft = getNewSessionDraft();
    if (!draft) return;
    void (async () => {
      const gate = await runComposerGate(draft.text, draft.images.length);
      if (gate.cancel) return;
      // The gate can wait on a dialog: never overwrite edits made meanwhile.
      const latest = getNewSessionDraft();
      if (!latest || latest.rev !== draft.rev) return;
      const submitted = runComposerSubmit(gate.text, draft.images.length);
      const finalText = applyChatHooksToText(chatHooksRef.current, submitted);
      if (!finalText.trim() && draft.images.length === 0) return;
      writeNewSessionDraft({ text: finalText, images: draft.images });
      carryDraftOptions(draft);
      setPendingNewSessionPrompt({ text: finalText, ...(draft.images.length ? { images: draft.images } : {}) });
      handleNewSession(tempNewSessionId(), draft.cwd);
    })();
  };
  // "Create & stay": no ChatWindow; AppShell runs the same preparer pipeline, the same
  // composer pre-send chain and the same request builder as the fresh composer, then one
  // POST that creates and prompts. A slash/bang draft belongs to the real composer.
  newSessionDraftSvcRef.current.sendInBackground = async (options) => {
    const draft = getNewSessionDraft();
    if (!draft) return { ok: false, error: "empty draft" };
    if (/^\s*[/!]/.test(draft.text)) return { ok: false, error: "command draft: use the full page" };
    const delayed = options?.delayed ?? null;
    if (delayed && delayed.at <= Date.now()) return { ok: false, error: translate("chat.delayedSendExpired") };
    try {
      // Same order as the live composer: pre-send gate and hooks first, preparers after
      // (a cancelled gate must not leave a worktree or checkout behind).
      const gate = await runComposerGate(draft.text, draft.images.length);
      if (gate.cancel) return { ok: false };
      const submitted = runComposerSubmit(gate.text, draft.images.length);
      const finalText = applyChatHooksToText(chatHooksRef.current, submitted);
      const latest = getNewSessionDraft();
      if (!latest || latest.rev !== draft.rev) return { ok: false, error: "draft changed" };
      const prepared = await runNewSessionPreparers(newSessionPreparersRef.current, draft.cwd);
      const afterPrepare = getNewSessionDraft();
      if (!afterPrepare || afterPrepare.rev !== draft.rev) return { ok: false, error: "draft changed" };
      const images = draft.images.map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType }));
      // The pad's options line already prefers the live chat over the parked draft;
      // creation uses the same values, or the new session silently opens with another
      // backend than the one displayed (a web session while the pad says spawn).
      const resolved = resolveNewSessionDraftOptions(draft, getChatOptions(), readNewSessionDetachPreference());
      const backend = resolved.backend;
      const model = resolved.model;
      // "auto" is the display default, not a level the request accepts.
      const thinkingLevel = isThinkingLevel(resolved.thinkingLevel) ? resolved.thinkingLevel : null;
      const toolPreset = resolved.toolPreset;
      let detach = resolved.detach;
      // Inherit the hosting of the session the pad was opened over (one read of the
      // hosting route, no polling): a new session started while reading a detached
      // one stays detached instead of silently downgrading to in-process.
      if (!detach && selectedSession?.id) {
        detach = resolveNewSessionDetach(detach, (await fetchHostingInfo(selectedSession.id))?.mode);
      }
      // Delayed send: same plan payload the fresh composer's DelayedSendControl builds,
      // posted to the scheduler instead of creating the session now.
      if (delayed) {
        const snippet = finalText.replace(/\s+/g, " ").slice(0, 48);
        const payload = buildDelayedSendPlanPayload({
          name: translate("chat.delayedSendPlanName", { text: snippet }),
          message: finalText,
          at: delayed.at,
          repeat: delayed.repeat,
          cwd: prepared.cwd,
          model: model ? `${model.provider}/${model.modelId}` : null,
          backend,
          detach,
          images: draft.images.map(({ data, mimeType }) => ({ data, mimeType })),
        });
        const scheduled = await fetch(apiUrl("/api/extensions/aiti-ai-schedule/plans"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(payload),
        });
        const scheduleResult = await scheduled.json().catch(() => null) as { ok?: boolean; error?: string } | null;
        if (!scheduled.ok || !scheduleResult?.ok) return { ok: false, error: scheduleResult?.error ?? `HTTP ${scheduled.status}` };
        if (getNewSessionDraft()?.rev === draft.rev) writeNewSessionDraft({ text: "", images: [] });
        return { ok: true, scheduledAt: delayed.at };
      }
      const request = buildNewSessionRequest({
        cwd: prepared.cwd,
        request: prepared.request,
        toolPreset: isToolPreset(toolPreset) ? toolPreset : "configured",
        backend,
        detach,
        model,
        thinkingLevel,
      });
      // Non-local backends only provision in /api/agent/new (its provider path
      // ignores the prompt); create the session there, then send the prompt through
      // /api/agent/[id], matching the live composer and the schedule runner.
      const externalBackend = typeof backend === "string" && backend.trim() !== "" && backend !== "local";
      let sessionId: string | undefined;
      if (externalBackend) {
        const response = await fetch(apiUrl("/api/agent/new"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ type: "ensure_session", ...request }),
        });
        const data = await response.json().catch(() => null) as { sessionId?: string; error?: string } | null;
        if (!response.ok) return { ok: false, error: data?.error ?? `HTTP ${response.status}` };
        sessionId = data?.sessionId;
        if (!sessionId) return { ok: false, error: "Session creation returned no sessionId" };
        try {
          await sendAgentCommand(sessionId, {
            type: "prompt",
            message: finalText,
            ...(images.length ? { images } : {}),
          });
        } catch (error) {
          return {
            ok: false,
            error: error instanceof Error ? error.message : String(error),
            sessionId,
          };
        }
      } else {
        const response = await fetch(apiUrl("/api/agent/new"), {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            type: "prompt",
            message: finalText,
            ...(images.length ? { images } : {}),
            ...request,
          }),
        });
        const data = await response.json().catch(() => null) as { sessionId?: string; error?: string } | null;
        if (!response.ok) return { ok: false, error: data?.error ?? `HTTP ${response.status}` };
        sessionId = data?.sessionId;
      }
      setRefreshKey((key) => key + 1);
      // Keep the pad open and empty (user decision: send again right away); the sent
      // row with its session link lives in the extension. Edits made while the request
      // was in flight are newer than what was sent: never wipe them.
      if (getNewSessionDraft()?.rev === draft.rev) writeNewSessionDraft({ text: "", images: [] });
      return { ok: true, sessionId };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  };
  useEffect(() => {
    setNewSessionDraftDelegates({
      openFullPage: () => newSessionDraftSvcRef.current.openFullPage(),
      sendAndSwitch: () => newSessionDraftSvcRef.current.sendAndSwitch(),
      sendInBackground: (options) => newSessionDraftSvcRef.current.sendInBackground(options),
    });
    const dispose = registerExtClientService("pi-web", "pi-web.newSessionDraft", newSessionDraftService);
    return () => {
      dispose();
      setNewSessionDraftDelegates({ openFullPage: undefined, sendAndSwitch: undefined, sendInBackground: undefined });
    };
  }, []);
  // Refresh recovery: the host snapshot is in memory only. The first time a session
  // becomes the open one, republish its parked draft (the draft keeper is registered by
  // then), so the pad comes back without any interaction. Later switches are covered by
  // the park event itself.
  const hydratedParkedDraftRef = useRef(false);
  useEffect(() => {
    if (hydratedParkedDraftRef.current) return;
    const cwd = selectedSession?.cwd;
    if (!cwd) return;
    hydratedParkedDraftRef.current = true;
    if (!getNewSessionDraft()) publishParkedNewSessionDraft(cwd);
  }, [selectedSession?.cwd]);

  // The tool preset is remembered per project (upstream #2204): the fresh composer's key is
  // the staged workspace's catalog key (its root until the catalog lists it), an open session's
  // is its own (resolved in useAgentSession via workspaceKeyOf).
  const freshWorkspaceRoot = selectedSession === null ? (newSessionWorkspace ?? effectiveNewSessionCwd) : null;
  const freshWorkspaceKey = freshWorkspaceRoot
    ? (newSessionWorkspaceOptions.find((option) => option.root === freshWorkspaceRoot)?.key ?? freshWorkspaceRoot)
    : null;
  const showChat = selectedSession !== null || effectiveNewSessionCwd !== null;
  // Read where the chat mounts: positions saved while it scrolls must not re-render it (memo()).
  const initialScrollPosition = useMemo(
    () => (selectedSessionId ? sessionScrollPositionsRef.current.get(selectedSessionId) ?? null : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps -- sessionKey: a remount reads it again
    [selectedSessionId, sessionKey],
  );
  const sessionSwipe = useSessionSwipe(
    isMobile && !sidebarOpen && !rightPanelOpen && !activeTopPanel && !moreOpen && !panelMoreOpen && !mobileMinimapOpen && !settingsSection,
    () => {
      sidebarControlRef.current?.showSessions();
      setSidebarOpen(true);
    },
  );
  const projectTrustCwd = selectedSession?.cwd ?? targetNewSessionCwd;

  // `core.settings.open`: same destination as the top bar's gear.
  useEffect(() => {
    kbHostRef.current.openSettings = () => {
      setSettingsSection(getLastSettingsSection(projectTrustCwd));
      return true;
    };
  }, [projectTrustCwd]);
  const hasRecentProjects = useMemo(
    () => sessionCatalog.some((session) => Boolean(session.projectRoot ?? session.cwd)),
    [sessionCatalog],
  );
  // While restoring initial session or waiting for the first session list to pick a project,
  // hold off on the no-project onboarding cards so returning users do not see them flash.
  const showPlaceholder = showsProjectPlaceholder({
    initialSessionRestored,
    showChat,
    catalogLoaded,
    activeCwd,
    requestedCwd: initialNavigation.requestedCwd,
    hasRecentProjects,
  });

  // The Debug button shows with a chat only: without one, its panel would have nothing to close it.
  useEffect(() => {
    if (!showChat) setActiveTopPanel((panel) => panel === "debug" ? null : panel);
  }, [showChat]);

  useEffect(() => {
    setProjectTrust(null);
    setProjectTrustDialogOpen(false);
    setProjectTrustError(null);
    if (!projectTrustCwd) return;

    const controller = new AbortController();
    fetch(apiUrl("/api/project-trust/status"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: projectTrustCwd }),
      signal: controller.signal,
    })
      .then(async (response) => {
        const data = await response.json() as ProjectTrustStatus & { error?: string };
        if (!response.ok || data.error) throw new Error(data.error ?? `HTTP ${response.status}`);
        setCwdMissingNotice(null);
        setProjectTrust(data);
      })
      .catch((error) => {
        if (error instanceof DOMException && error.name === "AbortError") return;
        // Directory does not exist (a session directory that was moved/deleted):
        // surface a visible notice bar instead of only a console error
        const missing = /Directory does not exist/i.test(error instanceof Error ? error.message : String(error));
        if (missing) {
          setCwdMissingNotice(projectTrustCwd);
          return;
        }
        console.error("Failed to load project trust:", error);
      });
    return () => controller.abort();
  }, [projectTrustCwd]);

  const handleTrustProject = useCallback(async () => {
    if (!projectTrustCwd || projectTrustBusy) return;
    setProjectTrustBusy(true);
    setProjectTrustError(null);
    try {
      const response = await fetch(apiUrl("/api/project-trust"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: projectTrustCwd }),
      });
      const data = await response.json() as ProjectTrustStatus & Partial<McpErrorResponse>;
      if (!response.ok || data.error) {
        // The dialog translates the reason; the English error is only its diagnostic.
        setProjectTrustError({ error: data.error ?? `HTTP ${response.status}`, ...(data.reason ? { reason: data.reason } : {}) });
        return;
      }
      setProjectTrust(data);
      setProjectTrustDialogOpen(false);
      setModelsRefreshKey((key) => key + 1);
      setSessionKey((key) => key + 1);
    } catch (error) {
      setProjectTrustError({ error: errorMessage(error) });
    } finally {
      setProjectTrustBusy(false);
    }
  }, [projectTrustBusy, projectTrustCwd]);

  // The restricted-mode banner and Settings › MCP's trust notice open the same dialog.
  const openProjectTrustDialog = useCallback(() => {
    setProjectTrustError(null);
    setProjectTrustDialogOpen(true);
  }, []);

  // Settings › MCP added a project server: `.pi/mcp.json` alone makes a folder require trust, and a
  // fresh folder was trusted in the same step. Every mounted section reloads in place on the new
  // status (projectTrustReloadKey); nothing was rebuilt, so the chat needs no new session key.
  const handleProjectTrustChanged = useCallback((cwd: string, status: ProjectTrustStatus) => {
    if (cwd === projectTrustCwd) setProjectTrust(status);
  }, [projectTrustCwd]);

  // Subagent work tabs: like files, only the active one is mounted.
  const activeAgentTab = agentTabs.find((tab) => `agent:${tab.sessionId}` === activeFileTabId) ?? null;
  const activeLongLivedTab = longLivedTabs.find((tab) => tab.id === activeFileTabId) ?? null;
  const activeCwdName = activeCwd ? getFileName(activeCwd) || activeCwd : null;
  // decorateTitle is an identity function in production; the static demo uses it
  // to append its "aiti-ai demo (mock)" suffix without patching the host.
  const windowTitle = decorateTitle(activeCwdName ? `${activeCwdName} - Pi Web` : "Pi Web");

  useEffect(() => {
    const syncWindowTitle = () => {
      if (document.title !== windowTitle) document.title = windowTitle;
    };

    syncWindowTitle();
    const observer = new MutationObserver(syncWindowTitle);
    observer.observe(document.head, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [windowTitle]);

  // -------------------------------------------------------------------------
  //  Top-bar tool buttons: pinned-first + default-order dual track (2026-12-03,
  //  ⋯→app-center plan). The row = [pinned segment (pinned order)] + [default order
  //  segment (today's default order minus pinned-rendered ids)]; the width cutoff
  //  clips the tail and clipped entries stay reachable via the ⋯ app-center panel
  //  (or its fallback overflow menu). Pinned ids are app-center card ids
  //  ("pi:app-center:pinned:v1"), resolved to host bar ids through the
  //  aiti-app-center.api service (resolveBarItems).
  // -------------------------------------------------------------------------
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const itemsRowRef = useRef<HTMLDivElement>(null);
  const measureStripRef = useRef<HTMLDivElement>(null);
  const [moreRect, setMoreRect] = useState<{ top: number; right: number; topbarBottom: number; maxHeight: number; vw: number } | null>(null);

  // Container-width compact tier for the session-stats button (2026-11-21, user
  // request): the viewport breakpoints (isCompact = 641–959px) miss the case where
  // a WIDE window has a NARROW chat column — sidebar/dock/panels squeeze the chat
  // column and its top bar runs out of room.
  //
  // Decision is driven by the CHAT COLUMN width only (topBar.clientWidth), never by
  // how many extension buttons happen to be on the bar. Rationale (user report):
  // an icon-count-driven budget made a long, icon-packed toolbar collapse the stats
  // row (screen showed 20+ icons and a lone "19%"), i.e. the least important
  // elements won the space. Correct priority: the full session row (tokens · cost ·
  // context · CPU/MEM chips) is kept as long as the chat column has room for it;
  // surplus toolbar buttons overflow into the ⋯ menu (the pre-existing mechanism);
  // the stats row itself only collapses to the single context percentage once the
  // column is genuinely too narrow for both.
  //
  // Budget: FIXED_CHROME (sidebar toggle 36 + ⋯ 36 + file-panel toggle padding 52)
  // + FULL_STATS (~515px measured for the full row incl. extension chips) +
  // MIN_TOOLBAR (room the toolbar keeps for its own buttons before overflowing).
  // Hysteresis keeps the tier stable while dragging the sidebar divider. A
  // ResizeObserver on the top bar is event-driven — zero polling.
  const [statsRowCompact, setStatsRowCompact] = useState(false);
  // Stats compression on narrow bars is CSS-native (2026-12-04 rev 2): the button is
  // flexShrink:1 with a 24px floor and its content ordered [percentage][dome icon] —
  // under pressure the overflow clips the icon first and the bare percentage survives.
  // A JS tier state was tried first and oscillated: the tier flips the
  // stats width, which resizes the items row, which re-fires the cutoff measure, which
  // flips the tier again — a per-frame loop the phone showed as flicker and the page
  // showed as a busy main thread. No state, no loop.
  const statsBtnRef = useRef<HTMLButtonElement>(null);

  // Pinned/hidden stores (app-center localStorage convention, cross-bundle client
  // keys — the same source of truth the app center edits): mount-read (SSR-safe) +
  // same-tab store event + cross-tab storage event. Pinned resolution needs the
  // aiti-app-center.api service (card ids → bar ids), so its up/down transitions also
  // re-render (svcTick). Pinned ∩ hidden: hidden cards never render on the bar.
  // Extension boot settle (session-manager-takeover style for the toolbar row, 2026-12-04):
  // toolbar entries morph up to three times while clients load (static manifest button →
  // thin-shell render → heavy-chunk re-registration), which reads as three different
  // styles flashing through. Builtins render their final form immediately, so only
  // EXTENSION entries render as a skeleton until the boot batch settles (or the
  // watchdog fires — never hold the bar hostage), then swap once to their final form.
  // The watchdog is the same anti-deadlock ceiling as the phone "+" row (20s): the bar
  // must not morph piecemeal while the batch is still registering (measured: a 3s
  // ceiling swapped 21→22 items and then 22→16→15 as the overflow measurement chased
  // every late item). A settled boot paints immediately, so the ceiling only matters
  // right after a page load.
  const [extBootSettled, setExtBootSettled] = useState(() => isExtBootSettled());
  // The idle prefetch batch registers after boot too; once it has started, hold the
  // skeleton through it. If it never starts (no interaction yet), a short grace lets
  // the bar paint instead of waiting for the 30s no-interaction arm.
  const [extIdleSettled, setExtIdleSettled] = useState(() => isExtIdleSettled());
  const [extIdleStarted, setExtIdleStarted] = useState(() => isExtIdleStarted());
  const [extIdleGraceElapsed, setExtIdleGraceElapsed] = useState(false);
  useEffect(() => {
    const offBoot = onExtBootSettled(() => setExtBootSettled(true));
    const offIdle = onExtIdleSettled(() => setExtIdleSettled(true));
    const offIdleStart = onExtIdleStarted(() => setExtIdleStarted(true));
    const t = window.setTimeout(() => { setExtBootSettled(true); setExtIdleGraceElapsed(true); }, 20000);
    return () => { offBoot(); offIdle(); offIdleStart(); window.clearTimeout(t); };
  }, []);
  useEffect(() => {
    if (!extBootSettled || extIdleSettled || extIdleStarted || extIdleGraceElapsed) return;
    const t = window.setTimeout(() => setExtIdleGraceElapsed(true), 2000);
    return () => window.clearTimeout(t);
  }, [extBootSettled, extIdleSettled, extIdleStarted, extIdleGraceElapsed]);
  const extRowSettled = extBootSettled && (extIdleSettled || (!extIdleStarted && extIdleGraceElapsed));
  const [pinnedIds, setPinnedIds] = useState<string[] | null>(null);
  const [hiddenIds, setHiddenIds] = useState<string[]>([]);
  const [, setSvcTick] = useState(0);
  useEffect(() => {
    const readStores = () => {
      const readList = (key: string): string[] => {
        try {
          const raw = localStorage.getItem(key);
          const parsed = raw ? JSON.parse(raw) : null;
          return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
        } catch { return []; }
      };
      setPinnedIds(readList("pi:app-center:pinned:v1"));
      setHiddenIds(readList("pi:app-center:hidden:v1"));
    };
    readStores();
    window.addEventListener("pi:app-center:store", readStores);
    window.addEventListener("storage", readStores);
    const offSvc = onExtClientServiceChange((key) => {
      if (key === "aiti-app-center.api") setSvcTick((v) => v + 1);
    });
    return () => {
      window.removeEventListener("pi:app-center:store", readStores);
      window.removeEventListener("storage", readStores);
      offSvc();
    };
  }, []);

  // Host context-menu service (pi-web.contextmenu): an extension opens the host's
  // menu renderer instead of drawing its own. Only reference-stable members.
  const { open: openHostMenu, openAt: openHostMenuAt, close: closeHostMenu } = appContextMenu;
  useEffect(() => registerExtClientService(HOST_CONTEXT_MENU_SERVICE.provider, HOST_CONTEXT_MENU_SERVICE.name, {
    open: (request: { x: number; y: number; items: ExtMenuEntry[]; ariaLabel: string }) => {
      openHostMenu({ clientX: request.x, clientY: request.y }, extMenuEntriesToHost(request.items), { ariaLabel: request.ariaLabel, surface: "extension" });
    },
    openAtElement: (element: Element, request: { items: ExtMenuEntry[]; ariaLabel: string }) => {
      const rect = element.getBoundingClientRect();
      openHostMenuAt(
        { kind: "rect", rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }, align: "start" },
        extMenuEntriesToHost(request.items),
        { ariaLabel: request.ariaLabel, surface: "extension", element, returnFocusTo: element instanceof HTMLElement ? element : null },
      );
    },
    close: closeHostMenu,
  }), [openHostMenu, openHostMenuAt, closeHostMenu]);

  // Extension slot items (flattened into the top-bar item list; ids reuse the
  // ext-ui-store extId:itemId convention)
  const toolbarExtItems = useExtSlotItems("toolbar");

  useEffect(() => {
    const topBar = topBarRef.current;
    if (!topBar || typeof ResizeObserver === "undefined") return;
    const FIXED_CHROME = 124;   // sidebar toggle 36 + ⋯ 36 + file-panel toggle padding 52
    const FULL_STATS = 515;     // full stats row incl. extension chips (measured live)
    const MIN_TOOLBAR = 240;    // width the toolbar keeps before buttons overflow into ⋯
    const ENTER_AT = FULL_STATS + MIN_TOOLBAR;  // 755: below this the column can't hold both
    const EXIT_AT = ENTER_AT + 140;             // 895: headroom before expanding again
    const compute = () => {
      const chatColumn = topBar.clientWidth - FIXED_CHROME;
      setStatsRowCompact((prev) => (prev ? chatColumn < EXIT_AT : chatColumn < ENTER_AT));
    };
    compute();
    const ro = new ResizeObserver(compute);
    ro.observe(topBar);
    // The mini tier reads the items ROW's width: mobile-leading buttons (new session /
    // running sessions) mount after this effect and squeeze the row without resizing the
    // top bar itself — observing only the topBar would miss that and leave the tier stale.
    if (itemsRowRef.current) ro.observe(itemsRowRef.current);
    return () => ro.disconnect();
    // Re-arm on: the stats button mounting or updating (showChat/sessionStats/
    // contextUsage flip — sessionStats/context arrive after the session opens and
    // stream width-changing updates). Toolbar icon count deliberately does NOT
    // feed the decision: icon overflow is the ⋯ menu's job, not the stats row's.
  }, [showChat, sessionStats, contextUsage]);
  const noWorkspaceGuideItems = useExtSlotItems("noWorkspaceGuide").filter(hasExtRender);
  const sessionTopbarExtItems = useExtSlotItems("sessionTopbar");
  // Inline stat items (sessionStatsInline): rendered inside the stats button, and
  // their meta.tooltip contributors are appended to that button's own tooltip —
  // the row shows `… C8% M88%` and its hover text carries the full CPU/memory
  // detail from the owning extension instead of only from each chip's title.
  const sessionStatsInlineItems = useExtSlotItems("sessionStatsInline");
  // Declarative static entries (no render) that lazy extensions place in
  // sidebarFooter: the host renders a standard bottom button; clicks go through
  // meta.onClick (staticClickForwarder → materialize → forward to the registered
  // item's behavior). Same rules as toolbar declarative items; after materialization
  // the registered item overrides the same id and the static entry retires naturally.
  const sidebarFooterStaticItems = useExtSlotItems("sidebarFooter").filter((it) => it.static && !hasExtRender(it)
    && (it.meta as { hidden?: boolean } | undefined)?.hidden !== true // hidden：仅收编/转发，不渲染按钮（快速上手闪现修复）
    && !((it.meta as { hideOnMobile?: boolean } | undefined)?.hideOnMobile === true && isMobile)); // hideOnMobile：移动端视口不渲染（如手机访问扫码入口在手机上无意义）

  const topbarBuiltinIds = useMemo<TopbarItemId[]>(() => {
    // "services" was extracted into an extension along with the tunnel panels
    // (extension items enter the top bar via toolbarExtItems)
    const ids: TopbarItemId[] = ["theme", "language"];
    if (showChat) ids.push("history", "export", "title", "branch", "system", "tools");
    // debug joins the unified topbar-order system (was a hardcoded right-cluster
    // button re-homed from upstream v0.13.0, f19b7398 — unmanaged by design no more)
    ids.push("debug");
    // agents joins too (2026-12-04): the upstream narrow-tier Agents button was
    // hardcoded OUTSIDE the managed set — on a 375px phone it held 45px of the top
    // bar while pinned cards missed the cutoff by 11px. Same treatment as debug:
    // sortable / hideable / pinnable / clip-able like every builtin.
    ids.push("agents");
    // The phone minimap toggle is a managed item too (app center card included).
    if (isMobile) ids.push("minimap");
    return ids;
  }, [isMobile, showChat]);
  // Nothing extension-owned enters the row before the batch settles (the
  // sidebar-takeover shape): the bar keeps its builtin set, then swaps to the final
  // set once. Reserving skeletons instead still morphed (placeholder set → clipped
  // set → real widths), and every morph re-wraps the bar on a phone.
  const topbarToolbarExtIds = useMemo(
    () => (extRowSettled ? toolbarExtItems.map((it) => it.id) : []),
    [toolbarExtItems, extRowSettled],
  );
  const topbarSessionExtIds = useMemo(
    () => (extRowSettled ? sessionTopbarExtItems.map((it) => it.id) : []),
    [sessionTopbarExtItems, extRowSettled],
  );
  const topbarExtIds = useMemo<TopbarItemId[]>(() => {
    const seen = new Set<string>();
    const out: TopbarItemId[] = [];
    for (const id of [...topbarToolbarExtIds, ...topbarSessionExtIds]) {
      if (seen.has(id)) continue; // dedupe same id across slots (keep first occurrence)
      seen.add(id);
      out.push(id as TopbarItemId);
    }
    return out;
  }, [topbarToolbarExtIds, topbarSessionExtIds]);
  const availableIds = useMemo(
    // lookup set (gating: showChat built-ins + live extension items)
    () => new Set<TopbarItemId>([...topbarBuiltinIds, ...topbarExtIds]),
    [topbarBuiltinIds, topbarExtIds],
  );
  const topbarDefaultOrder = useMemo<TopbarItemId[]>(
    () => [
      "theme", "language",
      // Session-level widgets (sessionTopbar: tags ★/chips/+) stay on the top-bar row
      // by design — "the chat top-bar tag area stays visible" (widgets are always-inline
      // under the dual-track model; the app center renders them as widget rows)
      ...topbarSessionExtIds,
      ...topbarToolbarExtIds,
      "history", "export", "title", "branch", "system", "tools", "agents", "debug",
    ],
    [topbarToolbarExtIds, topbarSessionExtIds],
  );

  // ⋯ app-center service: the ⋯ panel content (renderAppCenter) + pinned-id resolution
  // (resolveBarItems). Service up/down re-renders via svcTick (see the store effect),
  // and this resolves on every render so a re-registered service is picked up.
  const appCenterApi = getExtClientService<{
    renderAppCenter: (opts?: {
      header?: unknown; emptyFallback?: unknown; onItemRun?: () => void;
      autoFocus?: boolean; focusNonce?: number; onRequestClose?: () => void;
    }) => React.ReactNode;
    resolveBarItems: (pinnedIds: string[]) => Array<string | null>;
  }>("aiti-app-center.api") ?? null;
  // Pinned segment (pinned order; availability-gated + hidden-filtered). Dangling pins
  // (disabled extension / stale catalog) resolve to null → the item keeps its
  // default-order slot instead (no pin effect, no dead interaction).
  const pinnedBarIds = useMemo<TopbarItemId[]>(() => {
    if (!pinnedIds || !appCenterApi?.resolveBarItems) return [];
    const hiddenSet = new Set(hiddenIds);
    return appCenterApi.resolveBarItems(pinnedIds.filter((id) => !hiddenSet.has(id)))
      .filter((barId): barId is TopbarItemId => typeof barId === "string" && barId !== "" && availableIds.has(barId));
  }, [pinnedIds, hiddenIds, appCenterApi, availableIds]);

  // Hidden cards map to bar ids as well: hiding an entry removes it from BOTH the app
  // center catalog and the toolbar (including the default-order segment), which is the
  // capability the retired per-button customize-hide used to provide. Hidden cards are
  // recoverable in the app center's edit mode (the "hidden" restore strip), and the
  // store events above bring the button straight back.
  const hiddenBarIds = useMemo<Set<TopbarItemId>>(() => {
    if (hiddenIds.length === 0 || !appCenterApi?.resolveBarItems) return new Set();
    return new Set(appCenterApi.resolveBarItems(hiddenIds).filter((barId): barId is TopbarItemId => typeof barId === "string" && barId !== ""));
  }, [hiddenIds, appCenterApi]);

  // Dual-track row items: [pinned segment (pinned order, deduped)] + [default order
  // segment minus pinned-rendered and hidden ids] — no pinned = exactly today's default
  // row, no hidden = exactly today's default row.
  const rowItems = useMemo<TopbarItemId[]>(() => {
    const seen = new Set<string>();
    const out: TopbarItemId[] = [];
    for (const id of pinnedBarIds) {
      if (seen.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    for (const id of topbarDefaultOrder) {
      if (seen.has(id) || !availableIds.has(id) || hiddenBarIds.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }, [pinnedBarIds, topbarDefaultOrder, availableIds, hiddenBarIds]);

  // Cutoff measurement: the measure strip renders all row items offscreen (same
  // layout, real widths); the row renders only [0..cutoffIndex]. useLayoutEffect
  // completes before paint, so there is no first-frame flicker. Under the dual-track
  // model the cutoff only CLIPS (no overflow-menu consumer): clipped entries stay
  // reachable via the ⋯ app-center panel (or its fallback overflow menu).
  const rowKey = rowItems.join("|");
  const [cutoffIndex, setCutoffIndex] = useState<number>(
    () => Math.max(0, rowItems.length - 1),
  );
  useLayoutEffect(() => {
    const row = itemsRowRef.current;
    const strip = measureStripRef.current;
    if (!row || !strip) return;
    const measure = () => {
      const cutoff = row.clientWidth - 4; // 4px tolerance
      const children = Array.from(strip.children) as HTMLElement[];
      let last = -1;
      for (let i = 0; i < children.length; i++) {
        const el = children[i];
        if (el.offsetLeft + el.offsetWidth <= cutoff) last = i;
        else break;
      }
      // Hysteresis: extension entries wobble by a pixel or two while their data
      // settles (a badge count, a measure copy without the divider). Flipping the
      // cutoff for that swaps entries in and out of the row; only a real change
      // (>= 2 entries) moves it. A 1-entry overflow is harmless (the row clips).
      setCutoffIndex((cur) => (cur === last || Math.abs(cur - last) <= 1 ? cur : last));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(row);
    return () => ro.disconnect();
    // The settle flip swaps skeletons for real buttons (same ids, different widths):
    // the row's own width doesn't change so its ResizeObserver won't fire — re-measure
    // explicitly when the tier flips.
  }, [rowKey, extRowSettled]);

  const branchIndex = rowItems.indexOf("branch");
  const branchOverflowed = branchIndex >= 0 && branchIndex > cutoffIndex;
  // Fallback ⋯ menu source (service absent): the clipped tail, same semantics as the
  // pre-2026-12 ⋯ overflow list (renders in menu form via renderTopbarItem).
  const overflowItems = rowItems.slice(cutoffIndex + 1);

  // "⋯" popup positioning (anchored to the ⋯ button, expanding to the bottom-right)
  useEffect(() => {
    if (!moreOpen) return;
    const btn = moreBtnRef.current;
    if (!btn) return;
    const update = () => {
      const r = btn.getBoundingClientRect();
      const vw = window.innerWidth;
      // Right-anchored: panel right edge hugs the button's right edge; clamped on
      // small screens so the left edge stays on-screen
      // (panel max width 300 + 8px margin → right cap vw-8-300)
      const right = Math.max(4, Math.min(vw - r.right + 4, vw - 8 - 300));
      const topbarBottom = topBarRef.current?.getBoundingClientRect().bottom ?? r.bottom;
      const top = r.bottom + 4;
      // Anchor-bound height: the panel is fixed to `top`, so its height budget is the
      // viewport left BELOW that anchor — a plain 100dvh cap overflows the bottom on
      // phones (last rows, e.g. the customize entry, end up off-screen and unreachable).
      // 8px bottom margin; 200px floor so a keyboard-shrunk viewport keeps scrolling
      // inside the panel instead of collapsing it.
      const viewportH = window.visualViewport?.height ?? window.innerHeight;
      const maxHeight = Math.max(200, Math.round(viewportH - top - 8));
      setMoreRect({ top, right, topbarBottom, maxHeight, vw });
    };
    update();
    const ro = new ResizeObserver(update);
    ro.observe(btn);
    window.addEventListener("resize", update);
    // Mobile URL-bar/keyboard changes shrink the visual viewport without always
    // firing window#resize — re-measure so the panel bottom stays reachable.
    window.visualViewport?.addEventListener("resize", update);
    return () => {
      ro.disconnect();
      window.removeEventListener("resize", update);
      window.visualViewport?.removeEventListener("resize", update);
    };
  }, [moreOpen]);

  // Top-bar clicks close the popup first (except the ⋯ button, which toggles it): the
  // overlay starts below the top bar so top-bar buttons (session stats included) stay
  // clickable — a click closes the ⋯ panel before running its own action.
  // ⚠ React 19: setState during the capture phase of a discrete event flushes
  // SYNCHRONOUSLY — closing the menu directly would unmount the menu DOM before the
  // click's target/bubble dispatch, killing the button's onClick (the click would do
  // nothing). Deferred with setTimeout 0 until the current click finishes, so the
  // button's own onClick runs first.
  useEffect(() => {
    const el = topBarRef.current;
    if (!el) return;
    const onCapture = (e: MouseEvent) => {
      if (moreBtnRef.current?.contains(e.target as Node)) return;
      if (moreOpen) {
        setTimeout(() => {
          setMoreOpen(false);
        }, 0);
      }
    };
    el.addEventListener("click", onCapture, true);
    return () => el.removeEventListener("click", onCapture, true);
  }, [moreOpen]);

  // The ⋯ menu alone: Escape closes it on the capture phase, before the global Esc
  // stop-agent shortcut sees it. With a top-bar panel open, the shared dismiss rules
  // (toggleTopPanel's effect, lib/top-panel-dismiss) own the Escape instead.
  useEffect(() => {
    if (!moreOpen || activeTopPanel) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      e.preventDefault();
      setMoreOpen(false);
    };
    document.addEventListener("keydown", onKeyDown, true);
    return () => document.removeEventListener("keydown", onKeyDown, true);
  }, [moreOpen, activeTopPanel]);

  // ---- ⋯ toggle ----
  const handleMoreToggle = useCallback(() => {
    setActiveTopPanel(null);
    setMoreOpen((v) => !v);
    if (!moreOpen) setAppCenterFocusSeq((v) => v + 1);
    // First open without the service: materialize the app center (lazy extension,
    // clientLazyVia:"service" consumer-deterministic trigger). Arrival re-renders
    // via onExtClientServiceChange → svcTick; disabled/failed → the fallback
    // overflow menu stays.
    if (!moreOpen && !getExtClientService("aiti-app-center.api")) {
      void ensureExtMaterialized("aiti-app-center").catch(() => { /* ignore */ });
    }
  }, [moreOpen]);

  // `core.appCenter.open`: the open half of the ⋯ toggle (no close when it is
  // already open).
  useEffect(() => {
    kbHostRef.current.openAppCenter = () => {
      setActiveTopPanel(null);
      setMoreOpen(true);
      setAppCenterFocusSeq((v) => v + 1);
      if (!getExtClientService("aiti-app-center.api")) {
        void ensureExtMaterialized("aiti-app-center").catch(() => { /* ignore */ });
      }
      return true;
    };
  }, []);

  // Top-bar built-ins → app-center cards (pi-web.builtinApps bridge): labels resolve
  // live (locale) and run closures bind the latest handlers; availability/state gating
  // stays with the inline renderer (renderTopbarItem) — cards run through the same
  // handlers, and no-session actions no-op (guards live in the handlers themselves).
  builtinAppsBridge.getItems = () => [
    { id: "theme", label: translate("topbar.theme"), icon: { svg: '<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>' }, kind: "panel", run: () => toggleTopPanel("theme") },
    { id: "language", label: translate("common.language"), icon: { svg: '<path d="m5 8 6 6"/><path d="m4 14 6-6 2-3"/><path d="M2 5h12"/><path d="M7 2h1"/><path d="m22 22-5-10-5 10"/><path d="M14 18h6"/>' }, kind: "panel", run: () => toggleTopPanel("language") },
    { id: "history", label: translate("history.label"), icon: { svg: '<path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 7v5l3 2"/>' }, kind: "action", run: () => handleViewFullHistory() },
    { id: "export", label: translate("history.exportPrompts"), icon: { svg: '<path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/>' }, kind: "action", run: () => handleExportPrompts() },
    { id: "title", label: translate("title.generate"), icon: { svg: '<path d="m15 4 5 5L7 22l-5-5Z"/><path d="m14 5 5 5"/><path d="M6 4V2M5 3H3M19 19v3M17.5 20.5h3"/>' }, kind: "action", run: () => { void handleAutoName(); } },
    { id: "branch", label: translate("i18n.branches"), icon: { svg: '<line x1="6" y1="3" x2="6" y2="15"/><circle cx="18" cy="6" r="3"/><circle cx="6" cy="18" r="3"/><path d="M18 9a9 9 0 0 1-9 9"/>' }, kind: "panel", run: () => toggleTopPanel("branches") },
    { id: "system", label: translate("system.label"), icon: { svg: '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="8" y1="13" x2="16" y2="13"/><line x1="8" y1="17" x2="13" y2="17"/>' }, kind: "panel", run: () => handleSystemInfoToggle("system") },
    { id: "tools", label: translate("tools.label"), icon: { svg: '<path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z"/>' }, kind: "panel", run: () => handleSystemInfoToggle("tools") },
    { id: "agents", label: agentsButtonLabel, icon: { svg: '<rect x="5" y="7" width="14" height="11" rx="2"/><path d="M9 11h.01M15 11h.01M9 15h6M12 7V4M10 4h4"/>' }, kind: "panel", run: () => toggleTopPanel("agents") },
    { id: "debug", label: translate("debug.title"), icon: { svg: '<path d="M8 2l1.9 1.9M16 2l-1.9 1.9M9 7.1v-1a3 3 0 0 1 6 0v1"/><path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6zM12 20v-9"/><path d="M6.5 9C4.6 8.8 3 7.1 3 5M6 13H2M3 21c0-2.1 1.7-3.9 3.8-4M21 5c0 2.1-1.6 3.8-3.5 4M22 13h-4M17.2 17c2.1.1 3.8 1.9 3.8 4"/>' }, kind: "panel", run: () => toggleTopPanel("debug") },
    ...(isMobile ? [{ id: "minimap", label: translate("chatMinimap.open"), icon: { svg: '<circle cx="4" cy="7" r="1" fill="currentColor" stroke="none"/><circle cx="4" cy="12" r="1" fill="currentColor" stroke="none"/><circle cx="4" cy="17" r="1" fill="currentColor" stroke="none"/><path d="M8 7h12M8 12h12M8 17h12"/>' }, kind: "action" as const, run: () => handleMinimapToggle() }] : []),
  ];

  // ---- Top-bar button rendering (two shells: inline / ⋯ menu) ----
  const topbarMenuRowStyle: React.CSSProperties = {
    display: "flex", alignItems: "center", gap: 8,
    width: "100%", height: 36, padding: "0 14px",
    background: "none",
    // longhands throughout: mixing with the inline buttons' borderRight/borderTop
    // longhands would otherwise trigger React's "removing shorthand (border) when
    // conflicting (borderRight)" warning
    borderLeft: "none", borderRight: "none", borderTop: "none", borderBottom: "none",
    color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: 13,
  };
  // ⋯ menu icon slot: built-in item icons are wrapped in a 36px slot (right divider),
  // layout-identical to extension buttons (ExtComponent 36px + borderRight)
  const topbarMenuIconSlotStyle: React.CSSProperties = {
    display: "flex", alignItems: "center", justifyContent: "center",
    width: 36, height: "100%", flexShrink: 0,
    borderRight: "1px solid var(--border)",
  };
  const topbarRowBtnStyle = (): React.CSSProperties => ({
    display: "flex", alignItems: "center", justifyContent: "center",
    height: "100%", padding: 0,
    background: "none", borderLeft: "none", borderTop: "none", borderBottom: "none",
    borderRight: "1px solid var(--border)",
    color: "var(--text-muted)", cursor: "pointer", flexShrink: 0, transition: "color 0.12s",
  });
  const menuEnter = (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = "var(--bg-hover)"; };
  const menuLeave = (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.background = "transparent"; };
  const rowEnter = (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.color = "var(--text)"; };
  const rowLeave = (e: React.MouseEvent<HTMLElement>) => { e.currentTarget.style.color = "var(--text-muted)"; };
  const act = (fn: () => void) => (menu: boolean) => () => {
    if (menu) setMoreOpen(false); // clicking inside ⋯ closes ⋯ first, then runs
    fn();
  };

  const renderTopbarItem = (id: string, inRow: boolean, forMeasure = false, forPreview = false): React.ReactNode => {
    const menu = !inRow;
    // Icons uniformly 16px: matches extension buttons (topbarBtnStyle fixed 16px), no
    // longer shrinks with isMobile
    const iconDim = 16;
    if (id === "theme") {
      const active = activeTopPanel === "theme";
      return (
        <button
          ref={!menu && !forMeasure ? themeBtnRef : undefined}
          type="button"
          data-top-panel-button="theme"
          onClick={act(() => toggleTopPanel("theme"))(menu)}
          title={translate(themeLabelKey)}
          aria-label={translate(themeLabelKey)}
          aria-haspopup="menu"
          aria-expanded={active}
          aria-pressed={active}
          style={menu
            ? { ...topbarMenuRowStyle, ...(active ? { background: "var(--bg-selected)", color: "var(--text)" } : {}) }
            : {
              ...topbarRowBtnStyle(),
              width: TOP_BAR_ICON_BUTTON_SIZE,
              background: active ? "var(--bg-selected)" : "none",
              color: active ? "var(--text)" : "var(--text-muted)",
            }}
          onMouseEnter={menu ? menuEnter : rowEnter}
          onMouseLeave={menu ? menuLeave : rowLeave}
        >
          <span style={menu ? topbarMenuIconSlotStyle : { display: "contents" }}>
            <ThemeIcon preference={preference} size={iconDim} />
          </span>
        </button>
      );
    }
    if (id === "language") {
      const active = activeTopPanel === "language";
      return (
        <button
          ref={!menu && !forMeasure ? languageBtnRef : undefined}
          type="button"
          data-top-panel-button="language"
          onClick={act(() => toggleTopPanel("language"))(menu)}
          title={translate("common.language")}
          aria-label={translate("common.language")}
          aria-haspopup="menu"
          aria-expanded={active}
          aria-pressed={active}
          style={menu
            ? { ...topbarMenuRowStyle, ...(active ? { background: "var(--bg-selected)", color: "var(--text)" } : {}) }
            : {
              ...topbarRowBtnStyle(),
              width: TOP_BAR_ICON_BUTTON_SIZE,
              background: active ? "var(--bg-selected)" : "none",
              color: active ? "var(--text)" : "var(--text-muted)",
            }}
          onMouseEnter={menu ? menuEnter : rowEnter}
          onMouseLeave={menu ? menuLeave : rowLeave}
        >
          <span style={menu ? topbarMenuIconSlotStyle : { display: "contents" }}>
          <svg width={iconDim} height={iconDim} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m5 8 6 6" />
            <path d="m4 14 6-6 2-3" />
            <path d="M2 5h12" />
            <path d="M7 2h1" />
            <path d="m22 22-5-10-5 10" />
            <path d="M14 18h6" />
          </svg>
          </span>
        </button>
      );
    }
    if (id === "services") {
      return null; // the services button moved out with the tunnel panels extension (rendered via toolbarExtItems)
    }
    if (id === "history") {
      const disabled = !selectedSession;
      const labelBtn = menu ? { ...topbarMenuRowStyle, justifyContent: "flex-start" } : {
        display: "flex", alignItems: "center", gap: 6,
        height: "100%", padding: isMobile ? "0 8px" : "0 12px",
        background: "none", borderLeft: "none", borderTop: "none", borderBottom: "none",
        borderRight: "1px solid var(--border)",
        color: disabled ? "var(--text-dim)" : "var(--text-muted)",
        cursor: disabled ? "not-allowed" : "pointer",
        opacity: disabled ? 0.45 : 1, flexShrink: 0, fontSize: 11, whiteSpace: "nowrap",
        transition: "color 0.1s, background 0.1s, opacity 0.1s",
      };
      return (
        <button
          type="button"
          onClick={act(() => handleViewFullHistory())(menu)}
          disabled={disabled}
          title={selectedSession ? translate("history.full") : translate("history.unsaved")}
          aria-label={translate("history.full")}
          style={labelBtn}
          onMouseEnter={(e) => {
            if (disabled) return;
            e.currentTarget.style.color = "var(--text)";
            e.currentTarget.style.background = "var(--bg-hover)";
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.color = disabled ? "var(--text-dim)" : "var(--text-muted)";
            e.currentTarget.style.background = "none";
          }}
        >
          <span style={menu ? topbarMenuIconSlotStyle : { display: "contents" }}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ color: disabled ? "var(--text-dim)" : "var(--text-muted)", flexShrink: 0 }}>
            <path d="M3 12a9 9 0 1 0 3-6.7L3 8" />
            <path d="M3 3v5h5" />
            <path d="M12 7v5l3 2" />
          </svg>
          </span>
          {!forPreview && <span>{translate("history.label")}</span>}
        </button>
      );
    }
    if (id === "export") {
      const disabled = !selectedSession;
      return (
        <button
          type="button"
          onClick={act(() => handleExportPrompts())(menu)}
          disabled={disabled}
          title={selectedSession ? translate("history.exportPrompts") : translate("history.unsaved")}
          aria-label={translate("history.exportPrompts")}
          style={menu ? { ...topbarMenuRowStyle, justifyContent: "flex-start" } : {
            display: "flex", alignItems: "center", gap: 6,
            height: "100%", padding: "0 12px",
            background: "none", borderLeft: "none", borderTop: "none", borderBottom: "none",
            borderRight: "1px solid var(--border)",
            color: disabled ? "var(--text-dim)" : "var(--text-muted)",
            cursor: disabled ? "not-allowed" : "pointer",
            opacity: disabled ? 0.45 : 1, flexShrink: 0, fontSize: 11, whiteSpace: "nowrap",
            transition: "color 0.1s, background 0.1s, opacity 0.1s",
          }}
          onMouseEnter={(e) => {
            if (disabled) return;
            e.currentTarget.style.color = "var(--text)";
            e.currentTarget.style.background = "var(--bg-hover)";
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.color = disabled ? "var(--text-dim)" : "var(--text-muted)";
            e.currentTarget.style.background = "none";
          }}
        >
          <span style={menu ? topbarMenuIconSlotStyle : { display: "contents" }}>
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
            <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
            <polyline points="7 10 12 15 17 10" />
            <line x1="12" y1="15" x2="12" y2="3" />
          </svg>
          </span>
          {!forPreview && <span>{translate("history.exportPrompts")}</span>}
        </button>
      );
    }
    if (id === "title") {
      const hasMessages = Boolean(
        selectedSession
        && ((sessionStats?.userMessages ?? 0) > 0 || selectedSession.messageCount > 0),
      );
      const disabled = !selectedSession || selectedSession.transient || !hasMessages || autoNameStatus.kind === "naming";
      const isSuccess = autoNameStatus.kind === "success";
      const isError = autoNameStatus.kind === "error";
      const label = autoNameStatus.kind === "naming"
        ? translate("title.generating")
        : isSuccess
          ? translate("title.updated")
          : isError
            ? translate("title.failed")
            : translate("title.generate");
      const title = !selectedSession
        ? translate("title.unsaved")
        : !hasMessages
          ? translate("title.noMessages")
          : isError
            ? autoNameStatus.message
            : translate("title.generateSession");
      return (
        <button
          type="button"
          onClick={act(() => void handleAutoName())(menu)}
          disabled={disabled}
          title={title}
          aria-label={label}
          style={menu ? { ...topbarMenuRowStyle, justifyContent: "flex-start" } : {
            display: "flex", alignItems: "center", gap: 6,
            height: "100%", padding: "0 12px",
            background: "none", borderLeft: "none", borderTop: "none", borderBottom: "none",
            borderRight: "1px solid var(--border)",
            color: isError ? "var(--danger)" : isSuccess ? "var(--accent)" : disabled ? "var(--text-dim)" : "var(--text-muted)",
            cursor: disabled ? "not-allowed" : "pointer",
            opacity: disabled && autoNameStatus.kind !== "naming" ? 0.45 : 1,
            flexShrink: 0, fontSize: 11, whiteSpace: "nowrap",
            transition: "color 0.1s, background 0.1s, opacity 0.1s",
          }}
          onMouseEnter={(e) => {
            if (disabled) return;
            e.currentTarget.style.color = isError ? "var(--danger)" : "var(--text)";
            e.currentTarget.style.background = "var(--bg-hover)";
          }}
          onMouseLeave={(e) => {
            e.currentTarget.style.color = isError ? "var(--danger)" : isSuccess ? "var(--accent)" : disabled ? "var(--text-dim)" : "var(--text-muted)";
            e.currentTarget.style.background = "none";
          }}
        >
          <span style={menu ? topbarMenuIconSlotStyle : { display: "contents" }}>
          {autoNameStatus.kind === "naming" ? (
            <svg className="animate-spin motion-reduce:animate-none" width="16" height="16" viewBox="0 0 24 24" fill="none" aria-hidden="true">
              <circle cx="12" cy="12" r="9" stroke="currentColor" strokeWidth="2" opacity="0.25" />
              <path d="M21 12a9 9 0 0 0-9-9" stroke="currentColor" strokeWidth="2" strokeLinecap="round" />
            </svg>
          ) : isSuccess ? (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="20 6 9 17 4 12" />
            </svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="m15 4 5 5L7 22l-5-5Z" />
              <path d="m14 5 5 5" />
              <path d="M6 4V2M5 3H3M19 19v3M17.5 20.5h3" />
            </svg>
          )}
          </span>
          {!forPreview && <span>{label}</span>}
        </button>
      );
    }
    if (id === "system") {
      const active = activeTopPanel === "system";
      return (
        <button
          type="button"
          data-top-panel-button="system"
          onClick={act(() => toggleTopPanel("system"))(menu)}
          title={translate("system.prompt")}
          aria-label={translate("system.prompt")}
          aria-pressed={active}
          style={menu ? { ...topbarMenuRowStyle, ...(active ? { background: "var(--bg-selected)", color: "var(--text)" } : {}) } : {
            display: "flex", alignItems: "center", gap: 6,
            height: "100%", padding: "0 12px",
            background: active ? "var(--bg-selected)" : "none",
            borderLeft: "none",
            borderBottom: "none",
            borderTop: "none",
            borderRight: "1px solid var(--border)",
            cursor: "pointer",
            color: active ? "var(--text)" : "var(--text-muted)",
            fontSize: 11, whiteSpace: "nowrap", transition: "color 0.1s, background 0.1s",
          }}
          onMouseEnter={menu ? menuEnter : rowEnter}
          onMouseLeave={menu ? menuLeave : rowLeave}
        >
          <span style={menu ? topbarMenuIconSlotStyle : { display: "contents" }}>
            <span style={{ color: systemPrompt ? "var(--accent)" : "var(--text-dim)", flexShrink: 0 }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" />
                <polyline points="14 2 14 8 20 8" />
                <line x1="8" y1="13" x2="16" y2="13" />
                <line x1="8" y1="17" x2="13" y2="17" />
              </svg>
            </span>
          </span>
          {!forPreview && <span>{translate("system.label")}</span>}
        </button>
      );
    }
    if (id === "agents") {
      const active = activeTopPanel === "agents";
      if (menu) {
        // ⋯ menu / fallback form: declarative icon slot + the live badge label
        return (
          <button
            type="button"
            onClick={act(() => toggleTopPanel("agents"))(menu)}
            disabled={!activeSessionFamily}
            title={agentsButtonLabel}
            aria-label={agentsButtonLabel}
            aria-haspopup="menu"
            aria-pressed={active}
            style={{ ...topbarMenuRowStyle, ...(active ? { background: "var(--bg-selected)", color: "var(--text)" } : {}), opacity: activeSessionFamily ? 1 : 0.45 }}
            onMouseEnter={menuEnter}
            onMouseLeave={menuLeave}
          >
            <span style={topbarMenuIconSlotStyle}>
              <svg width={iconDim} height={iconDim} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="5" y="7" width="14" height="11" rx="2" /><path d="M9 11h.01M15 11h.01M9 15h6M12 7V4M10 4h4" />
              </svg>
            </span>
            {!forPreview && <span>{agentsButtonLabel}</span>}
          </button>
        );
      }
      // Inline: the existing button (mobile form — 44px icon button + running badge)
      return renderAgentsButton(true, forMeasure);
    }
    if (id === "debug") {
      const active = activeTopPanel === "debug";
      return (
        <button
          type="button"
          data-top-panel-button="debug"
          onClick={act(() => toggleTopPanel("debug"))(menu)}
          title={translate("debug.title")}
          aria-label={translate("debug.title")}
          aria-pressed={active}
          style={menu ? { ...topbarMenuRowStyle, ...(active ? { background: "var(--bg-selected)", color: "var(--text)" } : {}) } : {
            ...topbarRowBtnStyle(),
            width: TOP_BAR_ICON_BUTTON_SIZE,
            background: active ? "var(--bg-selected)" : "none",
            color: active ? "var(--text)" : "var(--text-muted)",
          }}
          onMouseEnter={menu ? menuEnter : rowEnter}
          onMouseLeave={menu ? menuLeave : rowLeave}
        >
          <span style={menu ? topbarMenuIconSlotStyle : { display: "contents" }}>
            <svg width={iconDim} height={iconDim} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <path d="M8 2l1.9 1.9M16 2l-1.9 1.9M9 7.1v-1a3 3 0 0 1 6 0v1" />
              <path d="M12 20c-3.3 0-6-2.7-6-6v-3a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v3c0 3.3-2.7 6-6 6zM12 20v-9" />
              <path d="M6.5 9C4.6 8.8 3 7.1 3 5M6 13H2M3 21c0-2.1 1.7-3.9 3.8-4M21 5c0 2.1-1.6 3.8-3.5 4M22 13h-4M17.2 17c2.1.1 3.8 1.9 3.8 4" />
            </svg>
          </span>
          {menu && <span>{translate("debug.title")}</span>}
        </button>
      );
    }
    if (id === "minimap") {
      const unavailable = !showChat || !hasTurns;
      const active = mobileMinimapOpen;
      return (
        <button
          type="button"
          onClick={act(handleMinimapToggle)(menu)}
          disabled={unavailable}
          aria-controls="chat-minimap-panel"
          aria-expanded={active}
          aria-pressed={active}
          title={translate("chatMinimap.open")}
          aria-label={translate("chatMinimap.open")}
          data-mobile-toolbar-minimap="true"
          style={menu
            ? { ...topbarMenuRowStyle, opacity: unavailable ? 0.45 : 1, cursor: unavailable ? "not-allowed" : "pointer", ...(active ? { background: "var(--bg-selected)", color: "var(--text)" } : {}) }
            : {
              ...topbarRowBtnStyle(),
              width: TOP_BAR_ICON_BUTTON_SIZE,
              background: active ? "var(--bg-selected)" : "none",
              borderLeft: "none",
              color: unavailable ? "var(--text-dim)" : active ? "var(--text)" : "var(--text-muted)",
              opacity: unavailable ? 0.45 : 1,
              cursor: unavailable ? "not-allowed" : "pointer",
            }}
          onMouseEnter={menu ? menuEnter : rowEnter}
          onMouseLeave={menu ? menuLeave : rowLeave}
        >
          <span style={menu ? topbarMenuIconSlotStyle : { display: "contents" }}>
            <svg width={iconDim} height={iconDim} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <circle cx="4" cy="7" r="1" fill="currentColor" stroke="none" />
              <circle cx="4" cy="12" r="1" fill="currentColor" stroke="none" />
              <circle cx="4" cy="17" r="1" fill="currentColor" stroke="none" />
              <path d="M8 7h12M8 12h12M8 17h12" />
            </svg>
          </span>
          {menu && <span>{translate("chatMinimap.open")}</span>}
        </button>
      );
    }
    if (id === "tools") {
      const active = activeTopPanel === "tools";
      return (
        <button
          type="button"
          data-top-panel-button="tools"
          onClick={act(() => handleSystemInfoToggle("tools"))(menu)}
          title={translate("tools.title")}
          aria-label={translate("tools.title")}
          aria-pressed={active}
          style={menu ? { ...topbarMenuRowStyle, ...(active ? { background: "var(--bg-selected)", color: "var(--text)" } : {}) } : {
            display: "flex", alignItems: "center", gap: 6,
            height: "100%", padding: "0 12px",
            background: active ? "var(--bg-selected)" : "none",
            borderLeft: "none",
            borderBottom: "none",
            borderTop: "none",
            borderRight: "1px solid var(--border)",
            cursor: "pointer",
            color: active ? "var(--text)" : "var(--text-muted)",
            fontSize: 11, whiteSpace: "nowrap", transition: "color 0.1s, background 0.1s",
          }}
          onMouseEnter={menu ? menuEnter : rowEnter}
          onMouseLeave={menu ? menuLeave : rowLeave}
        >
          <span style={menu ? topbarMenuIconSlotStyle : { display: "contents" }}>
            <span style={{ color: systemTools?.some((tool) => tool.active) ? "var(--accent)" : "var(--text-dim)", flexShrink: 0 }}>
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.8-3.8a6 6 0 0 1-7.9 7.9l-6.9 6.9a2.1 2.1 0 0 1-3-3l6.9-6.9a6 6 0 0 1 7.9-7.9z" />
              </svg>
            </span>
          </span>
          {!forPreview && <span>{translate("tools.label")}</span>}
        </button>
      );
    }
    if (id === "branch") {
      if (menu) {
        return (
          <button
            type="button"
            onClick={act(() => toggleTopPanel("branches"))(menu)}
            aria-pressed={activeTopPanel === "branches"}
            title={translate("i18n.branches")}
            style={topbarMenuRowStyle}
            onMouseEnter={menuEnter}
            onMouseLeave={menuLeave}
          >
            <span style={menu ? topbarMenuIconSlotStyle : { display: "contents" }}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
            </span>
            <span>{translate("i18n.branches")}</span>
          </button>
        );
      }
      if (forPreview) {
        // Panel preview: render only the branch icon (BranchNavigator is a full
        // component; embedding it in a small preview is not appropriate)
        return (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "center", height: "100%", padding: "0 12px" }}>
            <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ color: "var(--text-dim)" }} aria-hidden="true">
              <line x1="6" y1="3" x2="6" y2="15" />
              <circle cx="18" cy="6" r="3" />
              <circle cx="6" cy="18" r="3" />
              <path d="M18 9a9 9 0 0 1-9 9" />
            </svg>
          </div>
        );
      }
      return (
        <BranchNavigator
          tree={branchTree}
          activeLeafId={branchActiveLeafId}
          onLeafChange={handleBranchLeafChange}
          inline
          compact={isMobile}
          containerRef={topBarRef}
          open={activeTopPanel === "branches"}
          onToggle={() => toggleTopPanel("branches")}
          hasSession
        />
      );
    }
    // Extension items: rendered as React elements (same as ExtSlot), otherwise the
    // hooks inside extension components (ctx.useState etc.) would be injected into
    // AppShell's hook sequence → runtime error
    const toolbarItem = toolbarExtItems.find((it) => it.id === id);
    const sessionItem = sessionTopbarExtItems.find((it) => it.id === id);
    const extItem = toolbarItem ?? sessionItem;
    if (!extItem) return null;
    const ExtComponent = extItem.render as React.ComponentType<ExtRenderProps>;
    // toolbar, like sessionTopbar, passes down newSessionCwd (extensions such as the
    // plan-first extension need a cwd during the new-session phase: pick a plan/doc
    // first, auto-bound once the session is created); extensions that don't consume
    // it just receive one extra prop, no impact.
    const extProps = { currentSession: selectedSession, newSessionCwd: effectiveNewSessionCwd };
    // ⚠ Extension render components must be mounted exactly once, only where actually used:
    //   forMeasure (offscreen measure strip) / forPreview (customize-panel preview) never
    //   mount them; placeholders are rendered instead.
    //   (Otherwise 2-3 instances of an extension component mount at once and every
    //     effect runs multiple times — the read-along "auto read" effect of the voice
    //     extension once double-started with two instances and played double audio;
    //     singleton guards like barSlotTaken only mitigate, they are not the root fix.)
    if (forMeasure) {
      // Offscreen measurement: fixed 36px placeholder (= standard extension button
      // width TOP_BAR_ICON_BUTTON_SIZE). Portal-style components (e.g. a voice
      // playback bar) take no inline width anyway; an error of ≤36px only slightly
      // affects overflow clipping.
      return (
        <div aria-hidden style={{
          width: TOP_BAR_ICON_BUTTON_SIZE, height: "100%",
          display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0,
        }} />
      );
    }
    if (forPreview) {
      // Customize panel 30px icon preview: meta icon (same as the ⋯ menu icon slot) or
      // a neutral placeholder; the component is not mounted.
      const pIcon = extItem.meta?.icon;
      return (
        <div aria-hidden style={{ display: "flex", alignItems: "center", justifyContent: "center", width: 16 }}>
          {pIcon != null
            ? <>{renderExtItemIcon(pIcon, extItem.extId)}</>
            : <span style={{ width: 10, height: 10, border: "2px solid var(--text-dim, #999)", borderRadius: 3, opacity: 0.7 }} />}
        </div>
      );
    }
    if (menu) {
      // Two forms for extension items in the ⋯ dropdown:
      //  a) Declarative icon form: meta.icon + meta.onClick (2026-08 contract, no
      //     render), or a render item that also carries meta.onClick (clicks go to
      //     meta.onClick, the render is not mounted) — the icon slot is rendered by
      //     the host (topbarMenuIconSlotStyle, same as built-in items).
      //     Only "has meta.onClick or has no render" takes this form: self-drawn items
      //     with a render but no meta.onClick (e.g. session-manager
      //     sessions/kanban/search) that also draw only an icon would leave the menu
      //     row without any clickable target (metaOnClick missing, delegateClick finds
      //     no inner button) → clicks do nothing (fixed 2026-09).
      //  b) Self-drawn component (legacy contract / interactive widget): embedded
      //     as-is (menu=true) with meta.label text added, aligned with built-in items;
      //     clicks delegate to the inner button (delegateClick)
      const extItem2 = toolbarItem ?? sessionItem;
      const metaIcon = extItem2?.meta?.icon;
      const metaOnClick = extItem2?.meta?.onClick;
      const declarativeIcon = metaIcon != null
        && (typeof metaOnClick === "function" || typeof ExtComponent !== "function");
      // noMenuLabel: the extension already provides full content in the ⋯ menu (e.g.
      // a search input + button); the host adds no text label
      const label = extItem2 && !extItem2.meta?.noMenuLabel
        ? (translateExtItemText(extItem2.extId, extItem2.meta?.label) || translateExtItemText(extItem2.extId, extItem2.meta?.title) || id)
        : null;
      // Whole row clickable: the extension's inner button carries the action; clicks
      // on text/blank areas delegate to it (same as built-in items' full-row button).
      // Layout unified with built-in items: topbarMenuRowStyle (height 36 +
      // padding 0 14px + gap 8), no divider in the middle
      const delegateClick = (e: React.MouseEvent<HTMLDivElement>) => {
        // input/textarea (e.g. a search box inside ⋯) handle their own clicks: no
        // delegation, no menu close
        if ((e.target as HTMLElement).closest("button, [role='button'], input, textarea")) return;
        const inner = e.currentTarget.querySelector<HTMLElement>("button, [role='button']");
        if (inner) inner.click();
      };
      return (
        <div
          role="menuitem"
          onClick={(e) => {
            if (typeof metaOnClick === "function") { metaOnClick(e); return; }
            delegateClick(e);
          }}
          onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.background = "transparent"; }}
          style={{ ...topbarMenuRowStyle, justifyContent: "flex-start" }}
        >
          {declarativeIcon ? (
            <span style={{ ...topbarMenuIconSlotStyle, color: "var(--text-muted)" }} aria-hidden>
              {renderExtItemIcon(metaIcon, extItem2?.extId)}
            </span>
          ) : typeof ExtComponent === "function" ? (
            <div style={{ display: "flex", alignItems: "center", flexShrink: 0 }}>
              {/* menu flag: extensions can switch rendering in the menu context
                  (e.g. session-manager's search box → icon + text only in the menu) */}
              <ExtItemBoundary extId={extItem.extId} slot={toolbarItem ? "toolbar" : "sessionTopbar"} itemId={`${id}/menu`}>
                <ExtComponent {...extProps} menu />
              </ExtItemBoundary>
            </div>
          ) : (
            /* [lazy-load v2] Fallback for declarative static items (no render) without
               an icon: label's first character as placeholder (ExtComponent is not
               mounted — undefined would blow up the React element tree; icons are
               required by the SOP, the placeholder is a fallback only) */
            <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 16, height: 16, flexShrink: 0, fontSize: 12, fontWeight: 600, color: "var(--text-muted)" }} aria-hidden>
              {(translateExtItemText(extItem2?.extId, extItem2?.meta?.label) || translateExtItemText(extItem2?.extId, extItem2?.meta?.title) || "?").slice(0, 1)}
            </span>
          )}
          {label && (
            <span style={{ fontSize: 13, color: "var(--text)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {label}
            </span>
          )}
        </div>
      );
    }
    // Declarative toolbar item (meta.icon + meta.onClick, no render): the host renders
    // a standard 36×36 grayscale button; only the toolbar slot takes this path —
    // sessionTopbar widgets must provide a render
    if (toolbarItem && !toolbarItem.render) {
      return <ExtToolbarIconButton item={toolbarItem} />;
    }
    if (!extItem.render) return null;
    // Self-drawn shell (2026-12-04): center instead of stretch — a fixed-height button
    // (36px) inside a stretch shell top-aligns and reads as "misrendered" (observed:
    // speek's follow toggle); height:100% components are unaffected by center. The row
    // divider moves HERE so it no longer depends on every extension drawing its own
    // (the thin shell's non-menu form had border:none and Heavy none either — the
    // divider after a self-drawn button was missing on phones). In-row only: menu rows,
    // the measure strip (placeholder path) and the app-center tiles draw no divider.
    return (
      <div
        style={{
          display: "flex", alignItems: "center", justifyContent: "center", height: "100%",
          borderRight: inRow && !forMeasure ? "1px solid var(--border)" : undefined,
        }}
      >
        <ExtItemBoundary extId={extItem.extId} slot={toolbarItem ? "toolbar" : "sessionTopbar"} itemId={id}>
          <ExtComponent {...extProps} menu={false} />
        </ExtItemBoundary>
      </div>
    );
  };

  const entryNode = (item: TopbarItemId): React.ReactNode => (
    <div
      key={item}
      data-topbar-id={item}
      data-ctx-surface="topbar-item"
      onContextMenu={(event) => {
        event.preventDefault();
        event.stopPropagation();
        const pinned = pinnedBarIds.includes(item);
        const cardId = pinnedIds?.find((card) => appCenterApi?.resolveBarItems([card])[0] === item) ?? null;
        const request = (action: "pin" | "unpin" | "hide") => window.dispatchEvent(new CustomEvent("pi-web:app-center:request", { detail: { action, cardId, barId: item } }));
        const needsCenter = translate("ctx.topbar.needsAppCenter");
        const items: SidebarMenuItem[] = [
          {
            type: "item",
            id: "pin",
            label: pinned ? translate("ctx.topbar.unpin") : translate("ctx.topbar.pin"),
            disabled: !appCenterApi,
            disabledReason: appCenterApi ? undefined : needsCenter,
            onSelect: () => request(pinned ? "unpin" : "pin"),
          },
          {
            type: "item",
            id: "hide",
            label: translate("ctx.topbar.hide"),
            disabled: !appCenterApi,
            disabledReason: appCenterApi ? undefined : needsCenter,
            onSelect: () => request("hide"),
          },
          { type: "item", id: "open-center", label: translate("ctx.topbar.openCenter"), onSelect: () => setMoreOpen(true) },
        ];
        appContextMenu.open({ clientX: event.clientX, clientY: event.clientY }, items, { ariaLabel: translate("ctx.aria.topbar"), surface: "topbar-item", element: event.currentTarget });
      }}
      style={{ display: "flex", alignItems: "stretch", flexShrink: 0, height: "100%" }}
    >
      {renderTopbarItem(item, true)}
    </div>
  );
  // Extension entries render as a fixed 36px skeleton until the boot batch settles
  // (builtins keep their immediate final form). data-topbar-id stays for tests/selectors.
  const skeletonEntry = (item: TopbarItemId): React.ReactNode => (
    <div key={item} data-topbar-id={item} style={{ display: "flex", alignItems: "stretch", flexShrink: 0, height: "100%" }}>
      <div aria-hidden style={{ width: TOP_BAR_ICON_BUTTON_SIZE, height: "100%", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
        <div style={{ width: 16, height: 16, borderRadius: 4, background: "var(--bg-hover)", opacity: 0.7 }} />
      </div>
    </div>
  );
  const entryOrSkeleton = (item: TopbarItemId): React.ReactNode =>
    !extRowSettled && item.includes(":") ? skeletonEntry(item) : entryNode(item);
  // Nothing in the managed middle of the bar morphs before the extension batch
  // settles: the bar keeps its two stable anchors and then the full row paints
  // once (the cutoff was measured on the final set in the same commit).
  const visibleRowItems = extRowSettled
    ? rowItems.slice(0, cutoffIndex + 1)
    : rowItems.filter((id) => id === "theme" || id === "language");
  const rowEntryNodes = visibleRowItems.map(entryOrSkeleton);
  const stripEntryNodes = rowItems.map((item, idx) => (
    <div key={idx} style={{ display: "flex", alignItems: "stretch", flexShrink: 0 }}>
      {/* Before the row settles, extension entries measure as their fixed skeleton
          width: the real buttons register with different widths (a 37px badge, a
          57px tag chip), and measuring them while the row paints skeletons made the
          cutoff chase every registration (row shrank 22→17→16→15). */}
      {!extRowSettled && item.includes(":")
        ? <div aria-hidden style={{ width: TOP_BAR_ICON_BUTTON_SIZE, height: "100%" }} />
        : renderTopbarItem(item, true, true)}
    </div>
  ));
  // Fallback ⋯ menu (service absent/disabled): the clipped tail in menu form — same
  // semantics as the pre-2026-12 ⋯ overflow list, so every clipped entry stays
  // reachable even without the app center. Session widgets are interactive components
  // whose internal dialogs depend on the component staying alive → the click must not
  // close ⋯ (the menu unmounts with it). Other rows close ⋯ first; React 19 sync-flush
  // note: setMoreOpen directly in the capture phase unmounts the row before the click
  // dispatch (button onClick lost) — deferred until after the event handler.
  const appCenterFallbackMenu = overflowItems.length > 0 ? (
    <>
      {overflowItems.map((item) => (
        <div
          key={item}
          onClickCapture={sessionTopbarExtItems.some((it) => it.id === item)
            ? undefined
            : (e) => { if ((e.target as HTMLElement).closest("input, textarea")) return; setTimeout(() => setMoreOpen(false), 0); }}
        >
          {renderTopbarItem(item, false)}
        </div>
      ))}
    </>
  ) : null;

  // ── Left-panel bottom row (models/skills/settings + sidebarFooter extension point):
  //    fallback state renders directly; takeover state goes through the
  //    renderSidebarFooter factory (unified dock plan §3.4 component-factory contract) ──
  const sidebarFooterRow = (
    <div style={{ padding: "8px", flexShrink: 0, display: "flex", justifyContent: "space-between", gap: 4 }}>
      {([
        ["models", translate("common.models")],
        ["skills", translate("common.skills")],
      ] as const).map(([section, label]) => {
        const disabled = settingsSectionRequiresProject(section) && !projectTrustCwd;
        return (
          <button
            key={section}
            type="button"
            onClick={() => setSettingsSection(section)}
            disabled={disabled}
            title={disabled ? translate("settings.projectRequired") : label}
            aria-label={label}
            style={{
              flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
              height: 32, padding: 0, background: "none", border: "none",
              borderRadius: 9, color: "var(--text-muted)", cursor: disabled ? "default" : "pointer",
              fontSize: 12, opacity: disabled ? 0.35 : 1,
              transition: "background 0.12s, color 0.12s",
            }}
            onMouseEnter={(event) => { if (!disabled) { event.currentTarget.style.background = "var(--bg-hover)"; event.currentTarget.style.color = "var(--text)"; } }}
            onMouseLeave={(event) => { event.currentTarget.style.background = "none"; event.currentTarget.style.color = "var(--text-muted)"; }}
          >
            <SettingsSectionIcon section={section} size={14} strokeWidth={2} />
            <span>{label}</span>
          </button>
        );
      })}
      <button
        type="button"
        onClick={() => setSettingsSection(getLastSettingsSection(projectTrustCwd))}
        title={translate("common.settings")}
        aria-label={translate("common.settings")}
        style={{
          flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
          height: 32, padding: 0, background: "none", border: "none",
          borderRadius: 9, color: "var(--text-muted)", cursor: "pointer",
          fontSize: 12, transition: "background 0.12s, color 0.12s",
        }}
        onMouseEnter={(event) => { event.currentTarget.style.background = "var(--bg-hover)"; event.currentTarget.style.color = "var(--text)"; }}
        onMouseLeave={(event) => { event.currentTarget.style.background = "none"; event.currentTarget.style.color = "var(--text-muted)"; }}
      >
        <SettingsSectionIcon section="general" size={14} strokeWidth={2} />
        <span>{translate("common.settings")}</span>
      </button>
      {/* Lazy-extension declarative entries (static items with no render) — same row
          and same style as the built-in buttons; clicking brings up the extension via
          meta.onClick and runs its original behavior (e.g. the extension manager
          opening its management panel). */}
      {sidebarFooterStaticItems.map((it) => {
        // label/title support an "i18n:<key>" prefix resolved against the declaring
        // extension's manifest i18n table (translateExtItemText); plain text passes through.
        const label = translateExtItemText(it.extId, it.meta?.label) || translateExtItemText(it.extId, it.meta?.title) || it.extId || "?";
        return (
          <button
            key={it.id}
            type="button"
            onClick={(event) => it.meta?.onClick?.(event)}
            disabled={it.pending === true}
            title={translateExtItemText(it.extId, it.meta?.title) || label}
            aria-label={label}
            style={{
              flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
              height: 32, padding: 0, background: "none", border: "none",
              borderRadius: 9, color: "var(--text-muted)", cursor: it.pending ? "default" : "pointer",
              fontSize: 12, opacity: it.pending ? 0.5 : 1, transition: "background 0.12s, color 0.12s",
            }}
            onMouseEnter={(event) => { event.currentTarget.style.background = "var(--bg-hover)"; event.currentTarget.style.color = "var(--text)"; }}
            onMouseLeave={(event) => { event.currentTarget.style.background = "none"; event.currentTarget.style.color = "var(--text-muted)"; }}
          >
            {renderExtItemIcon(it.meta?.icon, it.extId) ?? (
              <span aria-hidden style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 14, height: 14, fontSize: 12, fontWeight: 600 }}>
                {label.slice(0, 1)}
              </span>
            )}
            <span>{label}</span>
          </button>
        );
      })}
      {/* Extension point: sidebar footer quick-action row (same row as the built-in
          models/skills/settings; the extension-manager extension provides its management
          entry here) */}
      <ExtSlot name="sidebarFooter" />
    </div>
  );

  // ── Whole-left-panel takeover contract (sidebar unified dock plan §3.4): extra is
  //    passed through TakeoverSlot to the sidebarContent taker (the sessions extension's
  //    SidebarContentDock) — the component factory emits host elements directly (with a
  //    single render instance, element.type being a host component reference is
  //    naturally legal), with data/callbacks passed through in full; in takeover state
  //    the host SessionSidebar is not rendered. Fallback state = fallback (original
  //    sidebar). ──
  const sidebarContentExtra: Record<string, unknown> = {
    // Component factories
    renderTitle: () => <PiWebTitle />,
    renderSidebarFooter: () => sidebarFooterRow,
    // Session data
    selectedSession,
    selectedSessionId: selectedSession?.id ?? null,
    selectedCwd: selectedSession?.cwd ?? newSessionCwd ?? null,
    newSessionCwd: effectiveNewSessionCwd,
    refreshKey,
    explorerRefreshKey,
    sessionListVersion: null,
    // Initial restore (URL ?session= / default project auto-pick)
    initialSessionId,
    skipInitialProjectSelection: initialNavigation.requestedCwd !== null,
    // Navigation callbacks
    onSelectSession: handleSelectSession,
    onNewSession: handleNewSession,
    onOpenById: handleOpenSession,
    onSessionDeleted: handleSessionDeleted,
    onCwdChange: handleCwdChange,
    onOpenFile: handleOpenFile,
    onOpenFolder: handleOpenFolder,
    onFileEntryMoved: handleFileEntryMoved,
    onFileEntryDeleted: handleFileEntryDeleted,
    onOpenTerminal: handleOpenTerminal,
    onAtMention: handleAtMention,
    onAtMentions: handleAtMentions,
    onExplorerRefresh: handleExplorerRefresh,
    onInitialRestoreDone: handleInitialRestoreDone,
    onBackgroundTaskDone: handleBackgroundTaskDone,
    onRunningSessionIdsChange: handleRunningSessionIdsChange,
    onSessionsChange: handleSessionsChange,
    // State/tools
    translate,
    settingsSection,
    setSettingsSection,
    isMobile,
    // Collapse callback for the small-screen full-screen drawer (used by the taker's
    // header collapse button; desktop has no drawer and ignores it)
    onCloseSidebar: () => setSidebarOpen(false),
  };

  // ── §7-4 host component-factory registry (as a ctx service): the same contract as
  //    the sidebarContent extra, exposed to all extensions through the "pi-web.ui"
  //    service — consumers call getExtService("pi-web.ui") and fetch a factory by name.
  //    The impl delegates to the latest render closure via a ref (AppShell refreshes
  //    the ref on every render; the service registers only once on mount), avoiding
  //    a stale closure registration; unregistered on unmount. ──
  const hostUiRef = useRef<Record<string, unknown>>({});
  hostUiRef.current = {
    ...sidebarContentExtra,
    sidebarFooterRow,
    onLineMention: handleFileLineMention,
    closeTopPanels,
    openImageInEditorViewer,
    // Compact the current session on behalf of an extension command (e.g. the composer command
    // hints: type "compress" → run "compact context"). Same source and same guard as the
    // session-info panel's tri-state button: no session / unsupported backend → no-op, and an
    // in-flight or queued compaction is never restarted from a command click.
    compactSession: () => {
      const c = compactControls;
      if (!c?.compact || c.isCompacting || c.compactQueued) return;
      void c.compact();
    },
    // The real delayed-send control for extension surfaces (the draft pad): the pad
    // embeds the host element through the single React renderer instead of building
    // a second, poorer picker of its own.
    renderDelayedSend: (props: { value: DelayedSendValue | null; onChange: (value: DelayedSendValue | null) => void }) =>
      <DelayedSendControl value={props.value} onChange={props.onChange} />,
    // Draft-pad option controls: the same host components the welcome page uses
    // (workspace dropdown, model/reasoning, backend, detach), rendered inside the
    // extension's tree through the single React renderer.
    renderNewSessionWorkspaceSelect: (props: NewSessionWorkspaceSelectHostProps) =>
      <NewSessionWorkspaceSelect {...props} />,
    renderNewSessionDraftOptions: (props: NewSessionDraftOptionsHostProps) =>
      <NewSessionDraftOptions {...props} />,
  };
  useEffect(() => {
    return registerExtClientService(HOST_UI_SERVICE.provider, HOST_UI_SERVICE.name, {
      /** Fetch a host factory by name (renderTitle/renderSidebarFooter/callbacks …
       *  — the same set as the sidebarContent extra). */
      get: (name: string) => hostUiRef.current[name],
      /** List of factory names. */
      names: () => Object.keys(hostUiRef.current),
    });
  }, []);

  const sidebarContent = (
    <TakeoverSlot
      name="sidebarContent"
      legacyKey="pi-web:sessions-takeover"
      fallback={
        <>
          <SessionSidebarLazy
            selectedSessionId={selectedSession?.id ?? null}
            onSelectSession={handleSelectSession}
            onSelectSideChat={handleSelectSideChat}
            onNewSession={handleNewSession}
            controlRef={sidebarControlRef}
            initialSessionId={initialSessionId}
            skipInitialProjectSelection={initialNavigation.requestedCwd !== null}
            onInitialRestoreDone={handleInitialRestoreDone}
            onOpenById={handleOpenSession}
            refreshKey={refreshKey}
            onSessionDeleted={handleSessionDeleted}
            selectedCwd={selectedSession?.cwd ?? newSessionCwd ?? null}
            onCwdChange={handleCwdChange}
            onOpenFile={handleOpenFile}
            onOpenFolder={handleOpenFolder}
            onFileEntryMoved={handleFileEntryMoved}
            onFileEntryDeleted={handleFileEntryDeleted}
            onOpenTerminal={handleOpenTerminal}
            explorerRefreshKey={explorerRefreshKey}
            onExplorerRefresh={handleExplorerRefresh}
            onAtMention={handleAtMention}
            onAtMentions={handleAtMentions}
            fileExplorerRef={fileExplorerRef}
            onBackgroundTaskDone={handleBackgroundTaskDone}
            onRunningSessionIdsChange={handleRunningSessionIdsChange}
            onSessionsChange={handleSessionsChange}
            visible={sidebarOpen}
          />
          {sidebarFooterRow}
        </>
      }
      placeholder={<SidebarTakeoverSkeleton />}
      extra={sidebarContentExtra}
    />
  );


  // The Agents switcher's button. A narrow phone shows it left of the More button instead of
  // folding it into that menu: the bar has the room, and the badge stays in sight.
  // Function declaration (not a const arrow): renderTopbarItem's agents case is invoked
  // while building rowEntryNodes/stripEntryNodes earlier in the render body — a const
  // arrow would TDZ-crash (Cannot access before initialization, seen live on dev).
  function renderAgentsButton(mobile: boolean, forMeasure = false) { return (
    <button
      ref={forMeasure ? undefined : agentsButtonRef}
      data-top-panel-button="agents"
      type="button"
      // On a narrow phone it sits outside the More menu, so it leaves that menu as it is.
      onClick={() => toggleTopPanel("agents")}
      disabled={!activeSessionFamily}
      title={agentsButtonLabel}
      aria-label={agentsButtonLabel}
      aria-pressed={activeTopPanel === "agents"}
      style={{
        position: "relative",
        display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
        width: mobile ? TOP_BAR_ICON_BUTTON_SIZE : undefined,
        height: "100%", padding: mobile ? 0 : "0 12px",
        background: activeTopPanel === "agents" ? "var(--bg-selected)" : "none",
        // longhands only: mixing a border shorthand with borderTop/borderRight trips
        // React's conflicting-properties warning (the dev-overlay issue counter).
        borderTop: activeTopPanel === "agents" ? "2px solid var(--accent)" : "2px solid transparent",
        borderRight: "1px solid var(--border)",
        borderBottom: "none",
        borderLeft: "none",
        color: activeTopPanel === "agents" ? "var(--text)" : activeSessionFamily ? "var(--text-muted)" : "var(--text-dim)",
        cursor: activeSessionFamily ? "pointer" : "not-allowed", opacity: activeSessionFamily ? 1 : 0.45,
        flexShrink: 0, fontSize: 11, whiteSpace: "nowrap",
      }}
      data-mobile-toolbar-action={mobile ? "agents" : undefined}
    >
      <svg width={mobile ? 16 : 13} height={mobile ? 16 : 13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect x="5" y="7" width="14" height="11" rx="2" /><path d="M9 11h.01M15 11h.01M9 15h6M12 7V4M10 4h4" />
      </svg>
      {!mobile && <span className="top-bar-label">{translate("agentSwitcher.title")}</span>}
      {agentsBadge && agentsBadge.count > 0 && renderAgentsBadge(agentsBadge, mobile)}
    </button>
  );
  }

  const renderTopBarSessionTitle = () => {
    if (isMobile || sidebarOpen || !selectedSession) return null;
    const title = sessionRowTitle(selectedSession);
    return (
      <span style={{ flex: 1, minWidth: 0, alignSelf: "stretch", display: "flex", alignItems: "center", overflow: "hidden" }}>
        <span
          className="top-bar-session-title"
          title={title}
          style={{
            minWidth: 0,
            padding: "0 12px",
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            fontSize: 12,
            fontWeight: 500,
            color: "var(--text)",
          }}
        >
          {title}
        </span>
      </span>
    );
  };

  const renderMainFileToggle = (mobile: boolean) => {
    return (
      <button
        type="button"
        onClick={handleRightPanelToggle}
        aria-controls="file-panel"
        aria-expanded={rightPanelOpen}
        title={rightPanelOpen ? translate("files.hidePanel") : translate("files.showPanel")}
        aria-label={rightPanelOpen ? translate("files.hidePanel") : translate("files.showPanel")}
        data-mobile-toolbar-file={mobile ? "true" : undefined}
        style={{
          marginLeft: !mobile && !sessionStats && !contextUsage ? "auto" : 0,
          // The top-bar container reserves 44px at the top-right corner (file-toggle
          // placeholder + safe area); this button is the owner of that corner — a
          // negative right margin cancels the reserved padding so the button hugs the
          // container's right end (top-right). Desktop/mobile share the same container
          // and the same reservation, keeping the accounting consistent.
          marginRight: "calc(-44px - min(env(safe-area-inset-right), 8px))",
          display: "flex", alignItems: "center", justifyContent: "center",
          width: TOP_BAR_ICON_BUTTON_SIZE, height: TOP_BAR_ICON_BUTTON_SIZE, padding: 0,
          background: rightPanelOpen ? "var(--bg-selected)" : "none",
          border: "none", borderLeft: "1px solid var(--border)",
          color: rightPanelOpen ? "var(--text)" : "var(--text-muted)",
          cursor: "pointer", flexShrink: 0,
        }}
        onMouseEnter={(event) => { event.currentTarget.style.color = "var(--text)"; }}
        onMouseLeave={(event) => { event.currentTarget.style.color = rightPanelOpen ? "var(--text)" : "var(--text-muted)"; }}
      >
        <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="15" y1="3" x2="15" y2="21" />
        </svg>
      </button>
    );
  };

  const closeMobileMinimap = useCallback(() => {
    setMobileMinimapOpen(false);
  }, []);
  const handleMinimapToggle = useCallback(() => {
    setMobileMinimapOpen((open) => !open);
    setActiveTopPanel(null);
    if (isMobile) setSidebarOpen(false);
  }, [isMobile]);
  useEffect(() => {
    setMobileMinimapOpen(false);
  }, [isMobile, selectedSession?.id, newSessionDraftId]);
  // ── Small-screen system back = close the topmost overlay (does not leave the site /
  //    exit the PWA directly) ────────────────────────────────────────────────────────
  // lib/overlay-back.ts is the single writer of the history back stack (same source as
  // the pi-web.overlayBack service); each open state registers one back layer and close
  // is the original close action. Desktop (≥641px) does not participate: the browser
  // back semantics stay untouched. Declaration order equals effect order within the
  // same commit, so both close-old-then-open-new orders are safe (see plan §3.1).
  // States already wired through useBackToClose (sidebar, right panel, Settings,
  // project trust) register only there: the two hooks join one stack
  // (lib/overlay-back.ts → lib/back-entries.ts) and a second registration would
  // close the whole overlay instead of following its own Back step.
  useOverlayBack(isMobile && exportDialogOpen, () => setExportDialogOpen(false));
  useOverlayBack(isMobile && moreOpen, () => {
    setMoreOpen(false);
  });
  useOverlayBack(isMobile && activeTopPanel !== null, () => setActiveTopPanel(null));
  useOverlayBack(isMobile && bridgedNameDialog !== null, () => setBridgedNameDialog(null));

  return (
    <ExtSlotsProvider serverSlotDeclarations={extSlotDeclarations}>
    <>
    {cwdMissingNotice && (
      <div
        role="alert"
        style={{
          position: "fixed", top: 12, left: "50%", transform: "translateX(-50%)", zIndex: 300,
          display: "flex", alignItems: "center", gap: 10,
          maxWidth: "min(640px, 92vw)", padding: "10px 14px",
          background: "var(--bg-panel)", border: "1px solid #f59e0b88", borderRadius: 12,
          boxShadow: "0 8px 32px rgba(0,0,0,0.35)", fontSize: 12.5, color: "var(--text)",
        }}
      >
        <span style={{ fontSize: 14 }}>📂</span>
        <span style={{ minWidth: 0, wordBreak: "break-all" }}>
          <strong>{translate("chat.cwdMissingTitle")}</strong>{cwdMissingNotice}
          <span style={{ color: "var(--text-muted)" }}>{translate("chat.cwdMissingBody")}</span>
        </span>
        <button
          type="button"
          onClick={() => setCwdMissingNotice(null)}
          title={translate("common.close")}
          style={{ flexShrink: 0, background: "none", border: "none", color: "var(--text-muted)", cursor: "pointer", fontSize: 14, lineHeight: 1, padding: "0 2px" }}
        >
          ×
        </button>
      </div>
    )}
    <style>{`
      @keyframes session-info-pop {
        0% {
          opacity: 0;
          transform: translateY(-24px);
          filter: blur(6px);
          box-shadow: 0 2px 8px rgba(0,0,0,0);
        }
        55% {
          opacity: 1;
          transform: translateY(0);
          filter: blur(0);
          background: color-mix(in srgb, var(--accent) 8%, var(--bg-panel));
          box-shadow: 0 18px 44px rgba(37,99,235,0.16);
        }
        100% {
          opacity: 1;
          transform: translateY(0);
          filter: blur(0);
          background: var(--bg-panel);
          box-shadow: 0 10px 28px rgba(0,0,0,0.10);
        }
      }
      @keyframes session-info-light-wash {
        0% {
          opacity: 0;
          transform: translateX(-110%) skewX(-16deg);
        }
        24% {
          opacity: 0.42;
        }
        100% {
          opacity: 0;
          transform: translateX(115%) skewX(-16deg);
        }
      }
      .session-info-popover {
        position: relative;
        overflow: hidden;
        overflow: clip; /* clip creates no scroll container: the inner sticky top bar's relative scroll container is the outer dropdown (sticky never moves while hidden) */
        transform-origin: top right;
        animation: session-info-pop 360ms ease-out both;
        will-change: transform, opacity, filter, background, box-shadow;
      }
      .session-info-popover::after {
        content: "";
        position: absolute;
        top: 0;
        bottom: 0;
        left: 0;
        width: 44%;
        pointer-events: none;
        background: linear-gradient(90deg, transparent, color-mix(in srgb, var(--accent) 24%, transparent), transparent);
        animation: session-info-light-wash 620ms ease-out both;
      }
      @media (prefers-reduced-motion: reduce) {
        .session-info-popover,
        .session-info-popover::after {
          animation: none;
        }
      }
    `}</style>
    <div
      className="app-shell-row"
      style={{
      display: "flex",
      width: "100%",
      height: "var(--app-viewport-height, 100dvh)",
      /* The safe-area padding layer is managed by .app-shell-row (globals.css) instead:
         <641 keeps env(safe-area-inset-*) for the single-column mobile layout, ≥641
         multi-column layout zeroes it — on pads the system-reported 38px right gesture
         area would pad out the whole three-column layout, exposing a blank background
         strip on the right (measured on a portrait pad at 777px: pad=[0,38], the main
         column was squeezed 38px, "missing a chunk"; the insets differ between
         orientation switches). In multi-column the content has its own margins (the
         chat column centers itself with max-w + the right panel applies its own
         right:env()), so no container-level padding layer is needed. */
      overflow: "hidden",
      background: "var(--bg)",
    }}>
      {/* Mobile overlay backdrop */}
      <div
        className="sidebar-overlay-backdrop"
        onClick={closeSidebar}
        style={{
          position: "fixed",
          inset: 0,
          zIndex: 199,
          background: "rgba(0,0,0,0.4)",
          opacity: sidebarOpen ? 1 : 0,
          pointerEvents: sidebarOpen ? "auto" : "none",
          transition: "opacity 0.25s ease",
        }}
      />

      {/* Left sidebar */}
      <div
        ref={sidebarResizer.panelRef}
        id="session-sidebar"
        inert={rightPanelFullWidth}
        className={`sidebar-container${sidebarOpen ? " sidebar-open" : " sidebar-closed"}${sidebarSettled && !sidebarOpen ? " sidebar-settled" : ""}${sidebarResizer.isResizing ? " sidebar-resizing" : ""}`}
        style={{
          "--sidebar-width": `${sidebarResizer.width}px`,
          background: "var(--bg-panel)",
          borderRight: "1px solid var(--border)",
          display: "flex",
          flexDirection: "column",
          flexShrink: 0,
          zoom: "var(--pi-panel-zoom, 1)",
          paddingTop: "env(safe-area-inset-top)",
          paddingBottom: "env(safe-area-inset-bottom)",
          zIndex: 200,
        } as React.CSSProperties}
      >
        {sidebarContent}
      </div>
      {sidebarOpen && (
        <div
          {...sidebarResizer.separatorProps}
          inert={rightPanelFullWidth}
          aria-controls="session-sidebar"
          className={`panel-resize-handle sidebar-resize-handle${sidebarResizer.isResizing ? " is-resizing" : ""}`}
          data-resize-handle="sidebar"
          title={`${translate("layout.resizeSidebar")}: ${translate("layout.resizeHint")}`}
        />
      )}

      {/* Center: chat */}
      <div inert={rightPanelFullWidth} style={{ flex: 1, display: "flex", flexDirection: "column", overflow: "hidden", minWidth: 0 }}>
        {/* Top bar with sidebar toggle */}
        <div
          ref={topBarRef}
          style={{
            display: "flex", alignItems: "center", flexShrink: 0, position: "relative",
            // The divider is drawn with an inset box-shadow (takes no layout space):
            // with global box-sizing: border-box, a 1px border would eat 1px of the
            // content area → the container had to be 37px; with the inset shadow the
            // container height returns to the 36px baseline and the content area is
            // exactly 36px, isomorphic with buttons/icon slots/extensions.
            borderBottom: "none",
            boxShadow: "inset 0 -1px 0 var(--border)",
            // Upstream's --top-bar-height (36px desktop / 44px phone, 57078bb5):
            // the fork buttons already size to it via TOP_BAR_ICON_BUTTON_SIZE,
            // so the container tracks the same variable — a phone gets the full
            // 44px touch height instead of square buttons clipped to 36px.
            height: "calc(var(--top-bar-height) + env(safe-area-inset-top))",
            paddingTop: "env(safe-area-inset-top)",
            background: "var(--bg-panel)",
            overflowX: "hidden",
            overflowY: "hidden",
            // The top-right fixed file-panel toggle (36px + gap) would cover the right
            // end; reserved padding prevents that. Plus the safe area (measured 38px on
            // pads): after the button's margin-right avoids the gesture area it
            // actually occupies safe-area+36+gap, so padding counts only 36+8 — avoids
            // the chat column's right side being clipped another 38px on pads (the
            // last source of "a big blank on the right").
            paddingRight: "calc(44px + min(env(safe-area-inset-right), 8px))",
          }}
        >
          <button
            onClick={handleSidebarToggle}
             title={sidebarOpen ? translate("sidebar.hide") : translate("sidebar.show")}
             aria-label={sidebarOpen ? translate("sidebar.hide") : translate("sidebar.show")}
            style={{
              display: "flex", alignItems: "center", justifyContent: "center",
              width: TOP_BAR_ICON_BUTTON_SIZE, height: "100%", padding: 0,
              background: "none", borderLeft: "none", borderTop: "none", borderBottom: "none",
              borderRight: "1px solid var(--border)",
              color: "var(--text-muted)", cursor: "pointer", flexShrink: 0, transition: "color 0.12s",
            }}
            onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
            onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted)"; }}
          >
            {sidebarOpen ? (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="9" y1="3" x2="9" y2="21" />
              </svg>
            ) : (
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round">
                <line x1="3" y1="6" x2="21" y2="6" /><line x1="3" y1="12" x2="21" y2="12" /><line x1="3" y1="18" x2="21" y2="18" />
              </svg>
            )}
          </button>
          {/* Small-screen leading actions (topbarMobileLeading): the actions a phone needs
              even while the sidebar drawer is closed, at the top bar's start — right beside
              the sidebar toggle, before the sortable/overflowing tool row (that row is
              width-measured into ⋯, so an entry there could not stay visible). The host
              knows nothing about what the actions do: extra carries data only (`cwd`), the
              extension acts through client services (session-manager: pi-web.newSession).
              Mobile-gated: desktop keeps the sidebar's own header buttons, so no action is
              ever duplicated. */}
          {isMobile && (
            <ExtSlot name="topbarMobileLeading" extra={{ cwd: selectedSession?.cwd ?? effectiveNewSessionCwd ?? null }} />
          )}
          {/* Sortable/hideable/separable tool button row: the row renders only what
              fits; the offscreen strip is used for measurement */}
          <div
            ref={itemsRowRef}
            style={{ flex: 1, minWidth: 0, display: "flex", alignItems: "stretch", height: "100%", overflowX: "hidden", position: "relative" }}
          >
            {rowEntryNodes}
            <div
              ref={measureStripRef}
              aria-hidden="true"
              style={{ position: "absolute", left: -100000, top: 0, display: "flex", alignItems: "stretch", pointerEvents: "none", visibility: "hidden" }}
            >
              {stripEntryNodes}
            </div>
          </div>
          {showChat && projectTrust?.requiresTrust && !projectTrust.trusted && (
            <button
              type="button"
              onClick={openProjectTrustDialog}
              title={translate("trust.resourcesNotLoaded")}
              aria-label={translate("trust.resourcesNotLoaded")}
              style={{
                display: "flex",
                alignItems: "center",
                gap: 6,
                height: "100%",
                padding: isMobile ? "0 10px" : "0 12px",
                background: "none",
                borderLeft: "none", borderTop: "none", borderBottom: "none",
                borderRight: "1px solid var(--border)",
                color: "var(--warning)",
                cursor: "pointer",
                flexShrink: 0,
                fontSize: 11,
                whiteSpace: "nowrap",
              }}
            >
              <svg
                width="13"
                height="13"
                viewBox="0 0 24 24"
                fill="none"
                stroke="currentColor"
                strokeWidth="2"
                strokeLinecap="round"
                strokeLinejoin="round"
                aria-hidden="true"
              >
                <path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10Z" />
                <path d="M12 8v4" />
                <path d="M12 16h.01" />
              </svg>
              {!isMobile && <span>{translate("trust.resourcesNotLoaded")}</span>}
            </button>
          )}
          {/* The upstream narrow-tier Agents button was integrated into the managed
              topbar set (builtin id "agents", 2026-12-04): it used to be hardcoded in
              its own tier container here, holding 45px of a 375px phone bar while
              pinned cards missed the cutoff by 11px. Now it renders through
              renderTopbarItem like every builtin — sortable, pinnable, and subject to
              the width cutoff (on narrow bars it yields first; pin it or use its
              app-center card). Don't reintroduce the tier on merge. */}
          {renderTopBarSessionTitle()}
          {/* Session stats — right-aligned in top bar */}
          {showChat && (sessionStats || contextUsage || activeBackendUsage) && (() => {
             const tokens = sessionStats?.tokens;
            const c = sessionStats?.cost ?? 0;
            // Container-width compact tier (statsRowCompact, see the ResizeObserver
            // above) merges with the viewport compact tier: a narrow TOP BAR (wide
            // window, squeezed chat column) compresses the row the same way the
            // 641–959px viewport tier does — context % only, extension chips hidden.
            const rowCompact = isCompact || statsRowCompact;
            const fmt = (n: number) => n >= 10_000_000 ? `${Math.round(n / 1_000_000)}M` : n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 100_000 ? `${Math.round(n / 1000)}k` : n >= 1000 ? `${(n / 1000).toFixed(0)}k` : String(n);
            const costStr = c > 0 ? (c >= 0.01 ? fmtMoney(c, 2) : fmtMoneySmall()) : null;

            // Single source of truth for the urgency color scale: lib/context-urgency.ts
            // (the top bar is the scale baseline; the critical tier gets the breathe animation)
            // percent alone is displayable: external backends can report the ratio without
            // publishing the window size (qoder's context_usage_ratio).
            const ctxUrg = contextUrgency(contextUsage?.percent ?? null);
            const ctxColor = ctxUrg.color;
            const ctxBreathe = ctxUrg.level === "critical" ? CTX_BREATHE_CSS : undefined;
            // Displayed form is the bare percentage (the window size lives in the
            // tooltip); the raw `X% / window` form was retired with the density tier.
            let ctxStr: string | null = null;
            if (contextUsage && contextUsage.percent !== null) {
              ctxStr = `${contextUsage.percent.toFixed(0)}%`;
            } else if (contextUsage?.contextWindow) {
              ctxStr = "?%";
            }

            // Tooltip layout: one line per topic (browsers render \n in title as
            // multiple lines). Previously everything was packed onto a single
            // `  |  `-separated string, which was unreadable at this density.
            // Zero-valued cache entries are dropped instead of padded with "0".
            const tokenParts: string[] = [];
            if (tokens) {
              if (sessionStats?.tokensUnreported) {
                tokenParts.push(translate("session.notReported"));
              } else {
                tokenParts.push(`in ${tokens.input.toLocaleString(locale)}`);
                tokenParts.push(`out ${tokens.output.toLocaleString(locale)}`);
                if (tokens.cacheRead > 0) tokenParts.push(`cache-read ${tokens.cacheRead.toLocaleString(locale)}`);
                if (tokens.cacheWrite > 0) tokenParts.push(`cache-write ${tokens.cacheWrite.toLocaleString(locale)}`);
              }
            }
            const tooltipLines: string[] = [];
            if (tokenParts.length) tooltipLines.push(`tokens: ${tokenParts.join(" · ")}`);
            if (c > 0) tooltipLines.push(`cost: ${fmtMoney(c, 4)}${fxNote() ? ` · ${fxNote()}` : ""}`);
            if (contextUsage?.contextWindow) {
              const pct = contextUsage.percent;
              tooltipLines.push(`context: ${pct !== null ? pct.toFixed(1) + "%" : "unknown"} of ${contextUsage.contextWindow.toLocaleString()} tokens`);
            } else if (contextUsage && contextUsage.percent !== null) {
              tooltipLines.push(`context: ${contextUsage.percent.toFixed(1)}%`);
            }
            const baseTooltip = tooltipLines.join("\n");
            // Inline-slot contributors (e.g. the sysmon chips' CPU/memory line). Read
            // on hover so the latest sample is shown; failures never break the title.
            const inlineTooltipLines = (): string[] => sessionStatsInlineItems
              .map((it) => {
                try { return (it.meta as { tooltip?: () => string | null | undefined } | undefined)?.tooltip?.(); }
                catch { return null; }
              })
              .filter((s): s is string => typeof s === "string" && s.trim().length > 0);
            const tooltip = [baseTooltip, ...inlineTooltipLines()].filter(Boolean).join("\n");

            // Whether any stat is displayable (in/out/cache/cost/context) — when all are
            // empty the button falls back to a clock icon, avoiding a blank 24px.
            const hasAnyStatValue = Boolean(
              (tokens && (tokens.input > 0 || tokens.output > 0 || tokens.cacheRead > 0 || tokens.cacheWrite > 0))
              || costStr
              || ctxStr
              || activeBackendUsage?.usage.credits
              || activeBackendUsage?.usage.quotaExceeded
            );

            return (
              <button
                type="button"
                ref={statsBtnRef}
                data-top-panel-button="session"
                onClick={() => {
                  // Fetch fresh stats once when opening (idle sessions have no live
                  // state; contextUsage would be missing)
                  if (activeTopPanel !== "session") sessionStatsRefresh?.();
                  toggleTopPanel("session");
                }}
               title={tooltip || translate("session.title")}
                 aria-label={translate("session.title")}
                aria-pressed={activeTopPanel === "session"}
                style={{
                  marginLeft: "auto",
                  // Mobile: the button participates in the flex negotiation instead of
                  // being untouchable (rev 2, 2026-12-04) — under pressure it shrinks and
                  // its overflow clips the dome icon first (content is ordered
                  // [percentage][icon]), leaving the bare percentage while the row keeps
                  // its cards. Desktop keeps flexShrink:0 (the full stats row is the
                  // point there).
                  flexShrink: isMobile ? 1 : 0,
                  minWidth: isMobile ? 24 : undefined,
                  display: "flex", alignItems: "center", gap: isMobile ? 7 : 7,
                  paddingLeft: isMobile ? 4 : 8,
                  // the ⋯ button occupies the right end after it; stats no longer need
                  // a large margin reserved for the file-panel toggle
                  paddingRight: isMobile ? 4 : 8,
                  height: "100%",
                  background: activeTopPanel === "session" ? "var(--bg-selected)" : "none",
                  borderLeft: "none", borderRight: "none", borderBottom: "none",
                  borderTop: "none",
                  fontSize: 11, color: "var(--text-muted)",
                  whiteSpace: "nowrap", cursor: "pointer",
                  overflow: "hidden", // defensive: clip itself on extremely narrow screens, never overflow onto the adjacent ⋯ button
                  fontVariantNumeric: "tabular-nums",
                  transition: "color 0.1s, background 0.1s",
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.color = "var(--text)";
                  // Refresh the title so inline contributors (CPU/memory) reflect the
                  // sample taken after this row's last render.
                  const live = inlineTooltipLines();
                  if (live.length) e.currentTarget.title = [baseTooltip, ...live].filter(Boolean).join("\n");
                }}
                onMouseLeave={(e) => { e.currentTarget.style.color = activeTopPanel === "session" ? "var(--text)" : "var(--text-muted)"; }}
              >
                {/* Empty-state fallback: when all stats (in/out/cache/cost/context) are empty, show a clock icon
                    as the "session info" entry; otherwise the button is just a blank 24px area. Also shown on
                    the compact tier / mobile when there is no context percentage. */}
                {((rowCompact && !ctxStr) || (isMobile && contextUsage?.percent == null) || !hasAnyStatValue) ? (
                  <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <circle cx="12" cy="12" r="10" /><line x1="12" y1="16" x2="12" y2="12" /><line x1="12" y1="8" x2="12.01" y2="8" />
                  </svg>
                ) : null}
                {/* Mobile tier: battery-percentage-style context indicator (dome icon +
                    color-graded percentage, >70% yellow / >90% red). Only this one
                    compact indicator is shown; full stats (in/out/cost/cache…) are not
                    crammed inline — open the dialog to see them. */}
                {/* Mobile battery-style indicator: the bare colored percentage only
                    (2026-12-04 rev 3). The dome icon under flex pressure got clipped
                    MID-GLYPH (a stray vertical sliver after the number — a discrete
                    show/hide can't be expressed in a continuous clip), and the icon is
                    pure decoration: the percentage itself carries the urgency color
                    (green/amber/red). Desktop keeps icon+percentage. */}
                {isMobile && contextUsage?.percent != null && (
                  <span style={{ display: "flex", alignItems: "center", flexShrink: 0, color: ctxColor, animation: ctxBreathe, fontWeight: 700, fontSize: 11.5 }}>
                    {contextUsage.percent.toFixed(0)}%
                  </span>
                )}
                {/* Desktop compact tier (viewport 641–959px or a squeezed chat column):
                    the context percentage is the only survivor (same as the mobile dome
                    block, minus the icon) — the full groups flow below is desktop-nonCompact
                    only. Without this the button renders BLANK on the compact tier: the
                    clock fallback is gated on !ctxStr, which is exactly the case here. */}
                {!isMobile && rowCompact && ctxStr && (
                  <span style={{ display: "flex", alignItems: "center", flexShrink: 0, color: ctxColor, animation: ctxBreathe, fontWeight: 700, fontSize: 11.5 }}>
                    {ctxStr}
                  </span>
                )}
                {/* Density tier (stats-row density plan §2, option E):
                    the whole row is ONE nowrap text flow instead of one flex item per stat. The
                    5 flex gaps (10px each) were 50 of the row's 311px; joining the parts into a
                    single inline flow reclaims them. in/out share one ⇅ glyph with an `a/b` pair
                    (input/output, the conventional order — full names stay in the tooltip), and
                    separator dots keep the groups scannable without costing a gap each.
                    Values keep their own colour spans (context urgency + cost emphasis), so the
                    compression costs nothing in signalling. */}
                {!isMobile && !rowCompact && (() => {
                  // Groups are collected first and the separator is emitted BETWEEN
                  // rendered groups only — a plain "always prefix ·" would leave a
                  // dangling leading dot on backends that report cache without in/out.
                  const groups: { key: string; node: React.ReactNode }[] = [];
                  if (tokens && (tokens.input > 0 || tokens.output > 0)) {
                    groups.push({
                      key: "tok",
                      node: (
                        <span style={{ display: "inline-flex", alignItems: "center" }}>
                          <svg width="11" height="11" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, marginRight: 3 }} aria-hidden="true">
                            <line x1="3.2" y1="8" x2="3.2" y2="2" /><polyline points="1.4 3.8 3.2 2 5 3.8" />
                            <line x1="6.8" y1="2" x2="6.8" y2="8" /><polyline points="5 6.2 6.8 8 8.6 6.2" />
                          </svg>
                          {fmt(tokens.input)}/{fmt(tokens.output)}
                        </span>
                      ),
                    });
                  }
                  if (tokens && tokens.cacheRead > 0) {
                    groups.push({ key: "cache", node: <span>{fmt(tokens.cacheRead)}</span> });
                  }
                  if (costStr) {
                    groups.push({ key: "cost", node: <span style={{ color: "var(--text)", fontWeight: 500 }}>{costStr}</span> });
                  }
                  if (ctxStr) {
                    groups.push({ key: "ctx", node: <span style={{ color: ctxColor, animation: ctxBreathe }}>{ctxStr}</span> });
                  }
                  return (
                    <span style={{ display: "inline-flex", alignItems: "center", whiteSpace: "nowrap" }}>
                      {groups.map((g, i) => (
                        <span key={g.key} style={{ display: "inline-flex", alignItems: "center" }}>
                          {i > 0 && <span aria-hidden="true" style={{ opacity: 0.45, margin: "0 3px" }}>·</span>}
                          {g.node}
                        </span>
                      ))}
                    </span>
                  );
                })()}
                {/* sessionStatsInline extension point: inline trailing indicators at the tail of
                    the stats row (e.g. the sysmon extension's CPU/memory chips, the
                    provider-usage extension's quota chip). Items must render inline
                    content only — no block elements or nested interactive elements (this is
                    a <button>; clicks bubble and open the session panel, which is expected).
                    extra carries tier flags + the active session's backend usage *data*
                    (display decisions stay in the extension); narrow tiers return null so
                    the row width stays with the context percentage. Zero items → zero render. */}
                <ExtSlot name="sessionStatsInline" extra={{ isMobile, isCompact: rowCompact, backendUsage: activeBackendUsage?.usage ?? null, backendSource: activeBackendUsage?.backendSource }} />
              </button>
            );
          })()}
          {/* "⋯" app-center entry (always rendered, one entry at every size) — after the
              session stats, at the far right; opens the app-center panel (fallback:
              overflow list) */}
          <div style={{ position: "relative", display: "flex", alignItems: "center", flexShrink: 0, height: "100%" }}>
            <button
              ref={moreBtnRef}
              type="button"
              onClick={handleMoreToggle}
              title={translate("topbar.appCenter")}
              aria-label={translate("topbar.appCenter")}
              aria-haspopup="menu"
              aria-expanded={moreOpen}
              style={{
                display: "flex", alignItems: "center", justifyContent: "center",
                height: "100%", padding: "0 10px",
                background: moreOpen ? "var(--bg-selected)" : "none",
                borderLeft: "none", borderBottom: "none",
                borderTop: "none",
                borderRight: "1px solid var(--border)",
                color: "var(--text-muted)", cursor: "pointer", flexShrink: 0,
              }}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect width="7" height="7" x="3" y="3" rx="1" />
                <rect width="7" height="7" x="14" y="3" rx="1" />
                <rect width="7" height="7" x="14" y="14" rx="1" />
                <rect width="7" height="7" x="3" y="14" rx="1" />
              </svg>
            </button>
          </div>
          {/* The Debug panel entry moved into the unified topbar-order system
              (builtin id "debug", renderTopbarItem case) — sortable / hideable /
              overflowable via the ⋯ menu like every other top-bar item. */}          {/* File-panel toggle pinned at the far right of the top bar (top-right
              corner); the upstream mobile toolbar originally called
              renderMainFileToggle(true), which was lost in the custom-order refactor */}
          {renderMainFileToggle(isMobile)}
          {isMobile && sessionHasBranches && (
            <BranchNavigator
              tree={branchTree}
              activeLeafId={branchActiveLeafId}
              labels={branchLabels}
              onLeafChange={handleBranchLeafChange}
              locked={branchSwitchLocked}
              inline
              compact
              buttonHidden
              containerRef={topBarRef}
              // Panel open/close is controlled by the top-bar button (the branches item
              // inside the ⋯ More toolbar); a merge conflict once turned this into a
              // bare `open` (always true), leaving the panel permanently expanded
              open={activeTopPanel === "branches"}
              onToggle={() => toggleTopPanel("branches")}
              hasSession={showChat}
            />
          )}
          {/* Desktop branch-overflow fallback: when the branch item is squeezed out of
              the top-bar row (into ⋯) there is no inline BranchNavigator; the ⋯ menu's
              Branches item only toggles activeTopPanel — a hidden inline button copy
              carries the rendering (anchored to topBarRef full-width, geometry matching
              the shared dropdown; shows a No branches hint when the tree is empty) */}
          {!isMobile && branchOverflowed && (
            <BranchNavigator
              tree={branchTree}
              activeLeafId={branchActiveLeafId}
              onLeafChange={handleBranchLeafChange}
              inline
              compact
              buttonHidden
              containerRef={topBarRef}
              open={activeTopPanel === "branches"}
              hasSession={showChat}
            />
          )}
          {/* Top panel dropdown — shared, only one active at a time */}
          {activeTopPanel && topPanelPos && (
            <div key={activeTopPanel} className="motion-open-down"
              data-topbar-dropdown
              style={{
                position: "fixed",
                top: topPanelPos.top,
                left: topPanelPos.left,
                width: topPanelPos.width,
                maxHeight: `calc(100dvh - ${topPanelPos.top}px)`,
                overflowY: "auto",
                zIndex: 500,
              }}
            >
              {activeTopPanel === "language" && (
                <div
                  ref={selectionMenuRef}
                  role="menu"
                  aria-label={translate("common.language")}
                  style={{
                    background: "var(--bg-panel)",
                    borderLeft: "1px solid var(--border)",
                    borderRight: "1px solid var(--border)",
                    borderBottom: "1px solid var(--border)",
                    overflow: "hidden",
                    padding: 4,
                  }}
                >
                  {supportedLocales.map((plugin) => (
                    <button
                      key={plugin.id}
                      type="button"
                      onClick={() => {
                        setLocale(plugin.id as typeof locale);
                        languageBtnRef.current?.focus();
                        setActiveTopPanel(null);
                      }}
                      role="menuitemradio"
                      aria-checked={locale === plugin.id}
                      style={{
                        display: "flex", alignItems: "center",
                        width: "100%", height: 34, padding: "0 10px",
                        border: "none", borderRadius: 4,
                        background: locale === plugin.id ? "var(--bg-selected)" : "transparent",
                        color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: 12,
                        transition: "background 0.1s",
                      }}
                      onMouseEnter={(e) => {
                        if (locale !== plugin.id) e.currentTarget.style.background = "var(--bg-hover)";
                      }}
                      onMouseLeave={(e) => {
                        if (locale !== plugin.id) e.currentTarget.style.background = "transparent";
                      }}
                    >
                      <span>{plugin.label}</span>
                    </button>
                  ))}
                </div>
              )}
              {activeTopPanel === "theme" && (
                <div
                  ref={selectionMenuRef}
                  role="menu"
                  aria-label={translate("settings.appearance")}
                  style={{
                    background: "var(--bg-panel)",
                    borderLeft: "1px solid var(--border)",
                    borderRight: "1px solid var(--border)",
                    borderBottom: "1px solid var(--border)",
                    overflow: "hidden",
                    padding: 4,
                  }}
                >
                  {THEME_OPTIONS.map((option) => (
                    <button
                      key={option.id}
                      type="button"
                      onClick={() => {
                        setThemePreference(option.id);
                        themeBtnRef.current?.focus();
                        setActiveTopPanel(null);
                      }}
                      role="menuitemradio"
                      aria-checked={preference === option.id}
                      style={{
                        display: "flex", alignItems: "center", gap: 8,
                        width: "100%", minHeight: 34, padding: "0 10px",
                        border: "none", borderRadius: 4,
                        background: preference === option.id ? "var(--bg-selected)" : "transparent",
                        color: "var(--text)", cursor: "pointer", textAlign: "left", fontSize: 12,
                        transition: "background 0.1s",
                      }}
                      onMouseEnter={(event) => {
                        if (preference !== option.id) event.currentTarget.style.background = "var(--bg-hover)";
                      }}
                      onMouseLeave={(event) => {
                        if (preference !== option.id) event.currentTarget.style.background = "transparent";
                      }}
                    >
                      <ThemeIcon preference={option.id} size={16} />
                      <span>{translate(option.label)}</span>
                    </button>
                  ))}
                </div>
              )}
              {activeTopPanel === "agents" && !(activeSessionFamily && selectedSession) && (
                // Empty state (2026-12-04): the agents card/toggle used to flip into
                // nothing without a session family — tap and nothing happens. Guide
                // instead: what this panel is and how sessions get into it.
                <div style={{ position: "relative", background: "var(--bg-panel)", borderLeft: "1px solid var(--border)", borderRight: "1px solid var(--border)", borderBottom: "1px solid var(--border)", padding: "26px 18px", display: "flex", flexDirection: "column", alignItems: "center", gap: 10, textAlign: "center" }}>
                  <button type="button" aria-label={translate("common.close")} onClick={() => setActiveTopPanel(null)} style={{ position: "absolute", top: 6, right: 8, background: "none", border: "none", color: "var(--text-muted)", cursor: "pointer", fontSize: 15, lineHeight: 1 }}>✕</button>
                  <svg width={30} height={30} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: "var(--text-muted)", flexShrink: 0 }}>
                    <rect x="5" y="7" width="14" height="11" rx="2" /><path d="M9 11h.01M15 11h.01M9 15h6M12 7V4M10 4h4" />
                  </svg>
                  <div style={{ fontSize: 12.5, fontWeight: 700, color: "var(--text)" }}>{translate("agentSwitcher.emptyTitle")}</div>
                  <div style={{ fontSize: 11.5, lineHeight: 1.6, color: "var(--text-muted)", maxWidth: 330 }}>
                    {translate("agentSwitcher.emptyBody")}
                  </div>
                </div>
              )}
              {activeTopPanel === "agents" && activeSessionFamily && selectedSession && (
                <AgentSessionPanel
                  rootSession={activeSessionFamily.root}
                  subagents={activeSessionFamily.subagents}
                  selectedSessionId={selectedSession.id}
                  runningSessionIds={runningSessionIds}
                  // [fork] A pick switches sessions but keeps the Agents panel open — the fork's
                  // switcher is for hopping between agents without losing the list.
                  onSelectSession={handleSelectSession}
                  openSubagentTabIds={openSubagentTabIds}
                  onToggleSubagentTab={handleToggleSubagentTab}
                  onNewSideChat={() => handleNewSideChat(activeSessionFamily.root.id)}
                  onDeleteSession={(sessionId) => handleDeleteFamilyMember(sessionId, activeSessionFamily.root)}
                />
              )}
              {activeTopPanel === "system" && coldExternalSession && (
                <ColdPanelPlaceholder title="System prompt" starting={coldStarting} onStart={() => void startColdFromPanel()} onClose={() => setActiveTopPanel(null)} />
              )}
              {activeTopPanel === "system" && !coldExternalSession && (
                <SystemPromptPanel
                  cwd={selectedSession?.cwd ?? effectiveNewSessionCwd}
                  loading={systemInfoLoading}
                  prompt={systemPrompt}
                  translate={translate}
                  onClose={() => setActiveTopPanel(null)}
                />
              )}
              {activeTopPanel === "tools" && coldExternalSession && (
                <ColdPanelPlaceholder title="Tools" starting={coldStarting} onStart={() => void startColdFromPanel()} onClose={() => setActiveTopPanel(null)} />
              )}
              {activeTopPanel === "tools" && !coldExternalSession && (
                <ToolDefinitionsPanel
                  loading={systemInfoLoading}
                  tools={systemTools}
                  translate={translate}
                  onClose={() => setActiveTopPanel(null)}
                />
              )}
              {activeTopPanel === "session" && (
                <div className="session-info-popover" style={{
                  background: "var(--bg-panel)",
                  borderBottom: "1px solid var(--border)",
                  boxShadow: "0 10px 28px rgba(0,0,0,0.10)",
                  padding: "12px 16px",
                  display: "flex",
                  flexDirection: "column",
                  gap: 10,
                }}>
                  {coldExternalSession && (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8, padding: "8px 10px", background: "var(--bg-hover)", borderRadius: 8, fontSize: 12 }}>
                      <span style={{ color: "var(--text-dim)" }}>Tokens, cost and context usage are available after the session starts.</span>
                      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
                        <button type="button" disabled={coldStarting} onClick={() => void startColdFromPanel()} style={{
                          fontSize: 12, padding: "4px 10px", borderRadius: 7, cursor: coldStarting ? "wait" : "pointer",
                          background: "var(--accent)", color: "var(--bg)", border: "1px solid var(--border)",
                        }}>{coldStarting ? "Starting…" : "Start session"}</button>
                        <label style={{ display: "inline-flex", alignItems: "center", gap: 5, color: "var(--text-dim)" }}>
                          <input type="checkbox" checked={!coldDirect} onChange={(e) => toggleColdDirect(!e.target.checked)} />
                          Show start veil on cold sessions
                        </label>
                      </div>
                    </div>
                  )}
                  {/* Top bar: title + close at the top-right (sticky + panel
                      overflow:clip — the outer dropdown is the actual scroll container,
                      so this row stays visible and clickable while content scrolls;
                      closing equals clicking the session-info button again) */}
                  <div style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    position: "sticky",
                    top: 0,
                    zIndex: 3,
                    margin: "-12px -16px 0",
                    padding: "8px 16px 7px",
                    background: "var(--bg-panel)",
                    borderBottom: "1px solid var(--border)",
                  }}>
                    <span style={{ fontSize: 11, fontWeight: 700, color: "var(--text)" }}>{translate("session.infoSection")}</span>
                    <button
                      type="button"
                      title={translate("i18n.close")}
                      aria-label={translate("i18n.close")}
                      onClick={() => setActiveTopPanel(null)}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        justifyContent: "center",
                        width: 22,
                        height: 22,
                        padding: 0,
                        color: "var(--text-muted)",
                        background: "var(--bg-panel)",
                        border: "1px solid var(--border)",
                        borderRadius: 4,
                        cursor: "pointer",
                        flex: "0 0 auto",
                        transition: "color 0.12s, border-color 0.12s",
                      }}
                      onMouseEnter={(e) => {
                        e.currentTarget.style.color = "var(--accent)";
                        e.currentTarget.style.borderColor = "var(--accent)";
                      }}
                      onMouseLeave={(e) => {
                        e.currentTarget.style.color = "var(--text-muted)";
                        e.currentTarget.style.borderColor = "var(--border)";
                      }}
                    >
                      <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                        <line x1="18" y1="6" x2="6" y2="18" />
                        <line x1="6" y1="6" x2="18" y2="18" />
                      </svg>
                    </button>
                  </div>
                  {sessionStats ? (() => {
                    const formatDuration = (ms: number) => {
                      if (ms <= 0) return "0s";
                      const totalSec = Math.floor(ms / 1000);
                      const h = Math.floor(totalSec / 3600);
                      const m = Math.floor((totalSec % 3600) / 60);
                      const s = totalSec % 60;
                      if (h > 0) return `${h}h ${m}m`;
                      if (m > 0) return `${m}m ${s}s`;
                      return `${s}s`;
                    };
                    const totalActiveMs = sessionStats.totalActiveMs ?? 0;
                    const ws = selectedSession;
                    // A fork links back to its origin while that session still exists.
                    const forkOriginId = ws?.relation?.kind === "fork" ? ws.relation.originSessionId : undefined;
                    const forkParent = forkOriginId ? sessionCatalog.find((s) => s.id === forkOriginId) : undefined;
                    const sessionRows: { label: string; value: string; copyField: SessionCopyField | null; onOpen?: () => void }[] = [
                       ...(sessionStats.sessionName ? [{ label: translate("session.name"), value: sessionStats.sessionName, copyField: null }] : []),
                       { label: translate("session.file"), value: sessionStats.sessionFile ?? translate("session.inMemory"), copyField: "file" as const },
                       { label: translate("session.id"), value: sessionStats.sessionId, copyField: "id" as const },
                       ...(totalActiveMs > 0 ? [{ label: translate("session.totalActive"), value: formatDuration(totalActiveMs), copyField: null }] : []),
                       ...(forkParent ? [{ label: translate("session.forkedFrom"), value: sessionTitle(forkParent), copyField: null, onOpen: () => handleSelectSession(forkParent) }] : []),
                    ];
                    const projectRows = [
                      ...(ws ? [{ label: translate("session.projectDir"), value: ws.projectRoot ?? ws.cwd, copyField: "projectDir" as const }] : []),
                      ...(ws?.branch ? [{ label: translate("session.gitBranch"), value: ws.branch, copyField: "gitBranch" as const }] : []),
                      ...(ws?.isWorktree ? [{ label: translate("session.gitWorktree"), value: ws.cwd, copyField: "gitWorktree" as const }] : []),
                    ];
                    const messageRows = [
                       [translate("session.user"), sessionStats.userMessages.toLocaleString(locale)],
                       [translate("session.assistant"), sessionStats.assistantMessages.toLocaleString(locale)],
                       [translate("session.toolCalls"), sessionStats.toolCalls.toLocaleString(locale)],
                       [translate("session.toolResults"), sessionStats.toolResults.toLocaleString(locale)],
                       [translate("session.total"), sessionStats.totalMessages.toLocaleString(locale)],
                    ];
                    // A credits-billed backend (qoder) reports no token counts at all:
                    // rendering its zeros as real numbers would be a lie.
                    const tokenRows = sessionStats.tokensUnreported ? [
                       [translate("session.input"), translate("session.notReported")],
                       [translate("session.output"), translate("session.notReported")],
                       [translate("session.total"), translate("session.notReported")],
                    ] : [
                       [translate("session.input"), sessionStats.tokens.input.toLocaleString(locale)],
                       [translate("session.output"), sessionStats.tokens.output.toLocaleString(locale)],
                       ...(sessionStats.tokens.cacheRead > 0 ? [[translate("session.cacheRead"), sessionStats.tokens.cacheRead.toLocaleString(locale)]] : []),
                       ...(sessionStats.tokens.cacheWrite > 0 ? [[translate("session.cacheWrite"), sessionStats.tokens.cacheWrite.toLocaleString(locale)]] : []),
                       [translate("session.total"), sessionStats.tokens.total.toLocaleString(locale)],
                    ];
                    const ctx = contextUsage ?? sessionStats.contextUsage;
                    const formatCompact = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${(n / 1000).toFixed(0)}k` : String(n);
                    // Context row: percent colored by urgency, with the compact control in a
                    // separate action column on the right — the button keeps its original 22px
                    // square (same look/alignment as before, matching the copy buttons) and the
                    // label sits AFTER it, so the numeric column stays right-aligned across all
                    // rows. Same tri-state matrix as the composer/dialog buttons (i18n reuse,
                    // zero new strings).
                    const ctxUrg = contextUrgency(ctx?.percent ?? null);
                    const compactBusyColor = compactControls?.isCompacting ? "#ef4444" : compactControls?.compactQueued ? "#d97706" : ctxUrg.color;
                    const compactTitle = compactControls?.isCompacting
                      ? translate("chat.stopCompaction")
                      : compactControls?.compactQueued
                        ? translate("chat.cancelCompactQueue")
                        : translate("chat.compactContext");
                    const compactLabel = compactControls?.isCompacting
                      ? translate("chat.compacting")
                      : compactControls?.compactQueued
                        ? translate("chat.compactQueued")
                        : translate("chat.compact");
                    const compactBusyBg = compactControls?.isCompacting ? "rgba(239,68,68,0.08)" : compactControls?.compactQueued ? "rgba(217,119,6,0.1)" : "transparent";
                    const compactBtn = (compactControls?.compact && ctx?.contextWindow) ? (
                      <button
                        type="button"
                        title={compactTitle}
                        aria-label={compactTitle}
                        onClick={() => {
                          if (compactControls!.isCompacting) compactControls!.abort?.();
                          else if (compactControls!.compactQueued) compactControls!.cancelQueue?.();
                          else void compactControls!.compact?.();
                        }}
                        style={{
                          display: "inline-flex",
                          alignItems: "center",
                          gap: 6,
                          height: 22,
                          padding: 0,
                          background: "transparent",
                          border: "none",
                          color: compactBusyColor,
                          cursor: "pointer",
                          flex: "0 0 auto",
                          fontSize: 11,
                          fontWeight: 600,
                          lineHeight: 1,
                          whiteSpace: "nowrap",
                        }}
                        onMouseEnter={(e) => { e.currentTarget.style.color = compactControls?.isCompacting ? "var(--danger)" : compactControls?.compactQueued ? "var(--warning)" : "var(--text)"; }}
                        onMouseLeave={(e) => { e.currentTarget.style.color = compactBusyColor; }}
                      >
                        <span style={{
                          display: "inline-flex",
                          alignItems: "center",
                          justifyContent: "center",
                          width: 22,
                          height: 22,
                          color: "inherit",
                          background: compactBusyBg,
                          border: `1px solid ${compactControls?.isCompacting ? "rgba(239,68,68,0.35)" : compactControls?.compactQueued ? "rgba(217,119,6,0.4)" : "var(--border)"}`,
                          borderRadius: 4,
                          flex: "0 0 auto",
                          animation: !compactControls?.isCompacting && !compactControls?.compactQueued && ctxUrg.level === "critical" ? CTX_BREATHE_CSS : undefined,
                          transition: "color 0.12s, border-color 0.12s, background 0.12s",
                        }}>
                          {compactControls?.isCompacting ? (
                            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" aria-hidden="true"><rect x="2" y="2" width="6" height="6" rx="1" fill="currentColor" /></svg>
                          ) : compactControls?.compactQueued ? (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></svg>
                          ) : (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"><polyline points="4 14 10 14 10 20" /><polyline points="20 10 14 10 14 4" /><line x1="10" y1="14" x2="3" y2="21" /><line x1="21" y1="3" x2="14" y2="10" /></svg>
                          )}
                        </span>
                        <span>{compactLabel}</span>
                      </button>
                    ) : null;
                    const extraTokenRows = [
                       ...(sessionStats.cost > 0 ? [[translate("session.cost"), `$${sessionStats.cost.toFixed(4)}`]] : []),
                       // Credits consumed (backends billed in credits, e.g. qoder): a real,
                       // per-turn figure even when the backend reports no token counts.
                       ...(typeof sessionStats.credits === "number" && sessionStats.credits > 0
                         ? [[translate("session.credits"), sessionStats.credits.toFixed(2)]]
                         : []),
                       ...(ctx && (ctx.percent !== null || ctx.contextWindow > 0) ? [[translate("session.context"), (
                         <span key="session-context" style={{ display: "inline-flex", alignItems: "center", gap: 6, justifyContent: "flex-end" }}>
                           <span style={{
                             color: ctxUrg.color,
                             fontVariantNumeric: "tabular-nums",
                             animation: ctxUrg.level === "critical" ? CTX_BREATHE_CSS : undefined,
                           }}>{ctx.percent !== null ? `${ctx.percent.toFixed(1)}%` : "?"}</span>
                           {ctx.contextWindow > 0 && <span>/ {formatCompact(ctx.contextWindow)}</span>}
                         </span>
                       ), ctx.contextWindow > 0 ? compactBtn : null]] : []),
                       // Cache hit rate = cache reads / (input + cache writes + cache reads) — the denominator covers all input-class tokens.
                       ...(sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite > 0 && sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite + sessionStats.tokens.input > 0
                         ? [[translate("session.cacheHitRate"), `${(sessionStats.tokens.cacheRead / (sessionStats.tokens.cacheRead + sessionStats.tokens.cacheWrite + sessionStats.tokens.input) * 100).toFixed(1)}%`]]
                         : []),
                    ];
                    // AI-usage rows moved to extensions: auxiliary AI usage (autocomplete/
                    // voice correction etc.) is self-rendered in the AI-input extension's
                    // sessionStats slot item; the overall report entry lives in the
                    // AI-usage extension's item in the same slot.
                    // Optional third column = row action (e.g. the compact button). It owns its own
                    // column so the value column stays right-aligned no matter how wide the action is.
                    const section = (
                      title: string,
                      sectionRows: ReactNode[][],
                      valueAlign: "left" | "right" = "left",
                      compact = false,
                    ) => {
                      const hasAction = sectionRows.some((row) => row[2] != null);
                      return (
                        <div style={{ minWidth: 0 }}>
                          <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)", marginBottom: 6 }}>{title}</div>
                          <div style={{
                            display: "grid",
                            gridTemplateColumns: compact
                              ? hasAction ? "max-content max-content max-content" : "max-content max-content"
                              : hasAction ? "auto minmax(0, 1fr) max-content" : "auto minmax(0, 1fr)",
                            columnGap: compact ? 14 : 12,
                            rowGap: 4,
                            justifyContent: compact ? "start" : undefined,
                            alignItems: hasAction ? "center" : undefined,
                          }}>
                            {sectionRows.map(([label, value, action]) => (
                              <div key={`${title}:${label}`} style={{ display: "contents" }}>
                                <div style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>{label}</div>
                                <div style={{
                                  color: "var(--text-muted)",
                                  minWidth: 0,
                                  overflowWrap: compact ? "normal" : "anywhere",
                                  textAlign: valueAlign,
                                  whiteSpace: valueAlign === "right" ? "nowrap" : "normal",
                                }}>{value}</div>
                                {hasAction ? (
                                  <div style={{ display: "flex", alignItems: "center", justifyContent: "flex-start", minWidth: 0 }}>{action ?? null}</div>
                                ) : null}
                              </div>
                            ))}
                          </div>
                        </div>
                      );
                    };
                    const copyTitleKey: Record<SessionCopyField, MessageKey> = {
                      file: "session.copyFile",
                      id: "session.copyId",
                      projectDir: "session.copyProjectDir",
                      gitBranch: "session.copyGitBranch",
                      gitWorktree: "session.copyGitWorktree",
                    };
                    // [融合重建] git 行级对齐丢掉了 copyButton 函数壳（fork 与上游两侧
                    // 完全同形），按 fork 原文补回；下方 JSX 为其 return 体。
                    const copyButton = (field: SessionCopyField, value: string) => {
                      const copied = copiedSessionField === field;
                      return (
                        <button
                          type="button"
                          title={copied ? translate("session.copied") : translate(copyTitleKey[field])}
                          onClick={() => handleCopySessionField(field, value)}
                          style={{
                            alignSelf: "start",
                            display: "inline-flex",
                            alignItems: "center",
                            justifyContent: "center",
                            width: 22,
                            height: 22,
                            marginTop: -2,
                            color: copied ? "var(--accent)" : "var(--text-dim)",
                            background: "transparent",
                            border: "1px solid var(--border)",
                            borderRadius: 4,
                            cursor: "pointer",
                            flex: "0 0 auto",
                          }}
                          onMouseEnter={(e) => {
                            e.currentTarget.style.color = "var(--accent)";
                            e.currentTarget.style.borderColor = "var(--accent)";
                            e.currentTarget.style.background = "var(--bg-hover)";
                          }}
                          onMouseLeave={(e) => {
                            e.currentTarget.style.color = copied ? "var(--accent)" : "var(--text-dim)";
                            e.currentTarget.style.borderColor = "var(--border)";
                            e.currentTarget.style.background = "transparent";
                          }}
                        >
                          {copied ? (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <polyline points="20 6 9 17 4 12" />
                            </svg>
                          ) : (
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              <rect x="9" y="9" width="13" height="13" rx="2" ry="2" />
                              <path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1" />
                            </svg>
                          )}
                        </button>
                      );
                    };
                    const sessionInfoSection = (
                      <div style={{ minWidth: 0 }}>
                        <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr) auto", columnGap: 12, rowGap: 8, alignItems: "start" }}>
                          {sessionRows.map((row) => (
                            <div key={`session-info:${row.label}`} style={{ display: "contents" }}>
                              <div style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>{row.label}</div>
                              {row.onOpen ? (
                                <button type="button" className="session-info-link" onClick={row.onOpen}>
                                  {row.value}
                                </button>
                              ) : (
                                <div style={{
                                  color: "var(--text-muted)",
                                  minWidth: 0,
                                  overflowWrap: "anywhere",
                                  wordBreak: "break-word",
                                  whiteSpace: "normal",
                                }}>{row.value}</div>
                              )}
                              <div>{row.copyField ? copyButton(row.copyField, row.value) : null}</div>
                            </div>
                          ))}
                        </div>
                      </div>
                    );
                    const projectInfoSection = projectRows.length > 0 ? (
                      <div style={{ minWidth: 0 }}>
                        <div style={{ fontSize: 11, fontWeight: 700, color: "var(--text)", marginBottom: 6 }}>{translate("session.projectSection")}</div>
                        <div style={{ display: "grid", gridTemplateColumns: "auto minmax(0, 1fr) auto", columnGap: 12, rowGap: 8, alignItems: "start" }}>
                          {projectRows.map((row) => (
                            <div key={`project-info:${row.label}`} style={{ display: "contents" }}>
                              <div style={{ color: "var(--text-dim)", whiteSpace: "nowrap" }}>{row.label}</div>
                              <div style={{
                                color: "var(--text-muted)",
                                minWidth: 0,
                                overflowWrap: "anywhere",
                                wordBreak: "break-word",
                                whiteSpace: "normal",
                              }}>{row.value}</div>
                              <div>{row.copyField ? copyButton(row.copyField, row.value) : null}</div>
                            </div>
                          ))}
                        </div>
                      </div>
                    ) : null;

                    return (
                      <div style={{
                        display: "grid",
                        gridTemplateColumns: isMobile
                          ? "1fr"
                          : "minmax(360px, 1.7fr) minmax(140px, 0.55fr) minmax(190px, 0.75fr)",
                        gap: isMobile ? 16 : 24,
                        fontSize: 12,
                        lineHeight: 1.5,
                        fontFamily: "var(--font-mono)",
                      }}>
                        <div style={{ display: "flex", flexDirection: "column", gap: isMobile ? 16 : 20 }}>
                          {sessionInfoSection}
                          {projectInfoSection}
                        </div>
                         {section(translate("session.messages"), messageRows)}
                         {section(translate("session.tokens"), [...tokenRows, ...extraTokenRows], "right", true)}
                      </div>
                    );
                  })() : (
                    <div style={{ fontSize: 12, color: "var(--text-muted)", fontStyle: "italic" }}>
                       {translate("session.load")}
                    </div>
                  )}
                  {/* sessionStats extension point: the host only opens the slot; all
                      items are rendered by extensions themselves — the AI-usage
                      extension (report entry button) / the AI-input extension (other
                      auxiliary AI usage stat rows) */}
                  <BootResumeControls sessionId={selectedSession?.id ?? null} />
                  {/* sessionInfoPanel extension point: the session-info popover's account
                      quota block (aiti-provider-usage). Items are extensions' own panels;
                      extra carries the active backend usage snapshot + current provider. */}
                  <ExtSlot name="sessionInfoPanel" extra={{ currentProviderId: currentModelInfo?.provider ?? null, currentModelId: currentModelInfo?.modelId ?? null, agent: selectedSession?.agent ?? null, backendUsage: activeBackendUsage?.usage ?? null, backendSource: activeBackendUsage?.backendSource, sessionId: selectedSession?.id ?? null }} />
                  <ExtSlot name="sessionStats" extra={{ locale, sessionId: selectedSession?.id ?? null }} />
                </div>
              )}
              {activeTopPanel === "debug" && (
                <DebugPanelBoundary fallback={translate("debug.failed")}>
                  <DebugPanelLazy
                    readerRef={debugSnapshotReaderRef}
                    onCloseRequest={() => setActiveTopPanel((panel) => panel === "debug" ? null : panel)}
                    selectedSessionId={selectedSession?.id ?? null}
                    sessions={sessionsWithSelection}
                  />
                </DebugPanelBoundary>
              )}
            </div>
          )}
        </div>

        {/* "⋯" app-center panel: inline app center (search + category grid + pinned) in
            a wide anchored popover; without the service (disabled / not yet materialized)
            the clipped-tail fallback menu keeps every entry reachable. */}
        {moreOpen && moreRect && (
          <>
            <div style={{ position: "fixed", top: moreRect.topbarBottom, left: 0, right: 0, bottom: 0, zIndex: 120 }} onClick={() => setMoreOpen(false)} />
            {appCenterApi ? (
              <div
                data-topbar-dropdown
                data-topbar-app-center
                style={
                  // Small screens: full-bleed sheet under the top bar (fills to the viewport
                  // bottom, no floating margins) — a 480×560 popover felt arbitrary there:
                  // it floats mid-screen with chat content peeking out below. Desktop keeps
                  // the anchored popover (clamped so its left edge stays on-screen).
                  (isMobile || moreRect.vw <= 640)
                    ? {
                        position: "fixed", top: moreRect.topbarBottom, left: 0, right: 0, bottom: 0, zIndex: 121,
                        display: "flex", flexDirection: "column", overflow: "hidden",
                        background: "var(--bg-panel)", borderTop: "1px solid var(--border)",
                      }
                    : {
                        position: "fixed", top: moreRect.top,
                        // The app-center panel is wider than the fallback menu (480px), so its
                        // right anchor needs its own clamp: right edge hugs the ⋯ button's right
                        // edge, but never so far right that the panel's left edge leaves the
                        // viewport (a 300px-panel clamp pushed a 480px panel 28px off-screen on
                        // narrow viewports).
                        right: Math.max(8, Math.min(moreRect.right, moreRect.vw - 8 - Math.min(480, moreRect.vw - 16))),
                        zIndex: 121,
                        width: "min(480px, calc(100vw - 16px))",
                        height: `min(${Math.min(moreRect.maxHeight, 560)}px, calc(100dvh - ${moreRect.top}px - 8px))`,
                        display: "flex", flexDirection: "column", overflow: "hidden",
                        background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 8,
                        boxShadow: "0 6px 20px rgba(0,0,0,0.12)",
                      }
                }
              >
                {appCenterApi.renderAppCenter({
                  emptyFallback: appCenterFallbackMenu,
                  onItemRun: () => setMoreOpen(false),
                  autoFocus: true,
                  focusNonce: appCenterFocusSeq,
                  onRequestClose: () => setMoreOpen(false),
                })}
              </div>
            ) : (
              <div
                data-topbar-dropdown
                style={{ position: "fixed", top: moreRect.top, right: moreRect.right, zIndex: 121, minWidth: 196, maxWidth: "min(300px, calc(100vw - 16px))", maxHeight: moreRect.maxHeight, overflowY: "auto", overscrollBehavior: "contain", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 8, boxShadow: "0 6px 20px rgba(0,0,0,0.12)", padding: 4 }}
              >
                {appCenterFallbackMenu ?? (
                  <div style={{ padding: "10px 14px", fontSize: 12, color: "var(--text-dim)" }}>{translate("topbar.appCenter")}</div>
                )}
              </div>
            )}
          </>
        )}

        {/* The self-exposure no-auth warning moved out with the tunnel-panels
            extension (rendered via <ExtSlot name="banners" />) */}
        <ExtSlot name="banners" />

        {/* Chat content */}
        <div {...sessionSwipe} style={{ flex: 1, overflow: "hidden", position: "relative" }}>
          <ExtSlot name="pages" extra={{ activeCwd, onSelectSession: handleSelectSession, sessionId: selectedSession?.id ?? null, sessionName: selectedSession?.name ?? null, sessionCwd: selectedSession?.cwd ?? null }} />
          {showChat ? (
            <ChatWindow
              key={sessionKey}
              session={selectedSession}
              searchTarget={searchTarget?.sessionId === selectedSession?.id ? searchTarget : null}
              onSearchTargetHandled={handleSearchTargetHandled}
              initialScrollPosition={initialScrollPosition}
              onScrollPositionChange={handleSessionScrollPositionChange}
              sessionRunning={Boolean(selectedSession && runningSessionIds.has(selectedSession.id))}
              newSessionCwd={targetNewSessionCwd}
              projectKey={freshWorkspaceKey}
              newSessionWorkspace={newSessionWorkspace}
              workspaceOptions={newSessionWorkspaceOptions}
              onNewSessionWorkspaceChange={handleNewSessionWorkspaceChange}
              newSessionDraftKey={newSessionDraftKey}
              initialNewSessionChoices={selectedSession === null ? carriedNewSessionChoices : null}
              onNewSessionChoicesChange={handleNewSessionChoicesChange}
              initialNewSessionBackend={selectedSession === null ? carriedNewSessionBackend : null}
              initialNewSessionToolPreset={selectedSession === null ? carriedNewSessionToolPreset : null}
              initialNewSessionDetach={selectedSession === null ? carriedNewSessionDetach : null}
              onNewSessionOptionsChange={handleNewSessionOptionsChange}
              onChatOptionsChange={setChatOptions}
              onAgentEnd={handleAgentEnd}
              onSessionEnded={handleSessionEnded}
              onToolEnd={handleToolEnd}
              onAttentionNeeded={handleAttentionNeeded}
              onSessionCreated={handleSessionCreated}
              onSessionForked={handleSessionForked}
              onForkInputNamed={handleForkInputNamed}
              onEditFromHereHandoff={handoffToSession}
              onForkHandoff={handoffToSession}
              onSessionIdCanonicalized={handleSessionIdCanonicalized}
              onInitialPromptConsumed={() => {
                if (freshSessionPrompt) setPendingNewSessionPrompt(null);
                setPendingQuotePrompt((prev) => (prev && prev.sessionId === selectedSession?.id ? null : prev));
              }}
              onSideSession={handleSideSession}
              mobileMinimapOpen={mobileMinimapOpen}
              onMobileMinimapClose={closeMobileMinimap}
              onAskInNewChat={handleAskInNewChat}
              initialPrompt={freshSessionPrompt?.text ?? (pendingQuotePrompt?.sessionId === selectedSession?.id ? pendingQuotePrompt?.text : undefined)}
              initialPromptImages={freshSessionPrompt?.images?.length
                ? freshSessionPrompt.images.map((image) => ({ ...image, previewUrl: `data:${image.mimeType};base64,${image.data}` }))
                : (pendingQuotePrompt?.sessionId === selectedSession?.id ? pendingQuotePrompt?.images : undefined)}
              modelsRefreshKey={modelsRefreshKey}
              chatInputRef={chatInputRef}
              onToolbarFeed={handleToolbarFeed}
              onLongLivedUiFeed={setLongLivedUiFeed}
              onColdSessionChange={handleColdSessionChange}
              onSessionStatsPanelOpen={openSessionStatsPanel}
              onOpenSettings={openSettingsSection}
              onSessionStatsRefresherRegister={handleSessionStatsRefresherRegister}
              onBackendUsageRefresherRegister={handleBackendUsageRefresherRegister}
              onCompactControlsRegister={setCompactControls}
              onBackendUsageChange={handleBackendUsageChange}
              onDisplayModelChange={setCurrentModelInfo}
              onExportQueue={(resolver) => { exportQueueDataRef.current = resolver; }}
              onOpenFile={handleOpenLinkedFile}
              onRevealFile={handleRevealFile}
              onFilesUploaded={handleExplorerRefresh}
              onOpenSubagent={handleViewSubagent}
              soundEnabled={soundEnabled}
              onSoundToggle={onSoundToggle}
              playDoneSound={playDoneSound}
              unlockAudio={unlockAudio}
            />
          ) : initialCwdStatus === "validating" ? (
            <div
              role="status"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
               <div style={{ fontSize: 14, color: "var(--text)" }}>{translate("workspace.opening")}</div>
              <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
                {initialNavigation.requestedCwd}
              </div>
            </div>
          ) : initialCwdStatus === "error" ? (
            <div
              role="alert"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
               <div style={{ fontSize: 14, color: "var(--danger)" }}>{translate("workspace.unable")}</div>
              <div style={{ maxWidth: "min(720px, 100%)", overflowWrap: "anywhere", fontFamily: "var(--font-mono)", fontSize: 12 }}>
                {initialNavigation.requestedCwd}
              </div>
              <div style={{ maxWidth: 720, fontSize: 12 }}>{initialCwdError}</div>
              {/* A way out without the sidebar (closed at phone width): as
                  for a linked session that is gone, the project the sidebar
                  adopts next opens a fresh composer (#1879). */}
              <button
                type="button"
                onClick={() => {
                  if (initialNavigation.requestedCwd) forgetRequestedCwd(initialNavigation.requestedCwd, router);
                  skipWorkspaceRestoreRef.current = true;
                  setInitialNavigation((navigation) => ({ ...navigation, requestedCwd: null }));
                  setInitialCwdError(null);
                  setInitialCwdStatus("idle");
                }}
                style={{
                  marginTop: 4,
                  padding: "6px 12px",
                  border: "1px solid var(--border)",
                  borderRadius: 6,
                  background: "transparent",
                  color: "var(--text)",
                  fontSize: 12,
                  cursor: "pointer",
                }}
              >
                {translate("workspace.startNewSession")}
              </button>
            </div>
          ) : !initialSessionRestored && initialSessionId ? (
            <div
              role="status"
              style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", gap: 8, padding: 24, color: "var(--text-muted)", textAlign: "center" }}
            >
              <div style={{ fontSize: 14, color: "var(--text)" }}>{translate("workspace.openingSession")}</div>
              {restoreStalled && (
                <>
                  <div style={{ maxWidth: 460, fontSize: 12 }}>{translate("workspace.openingSessionStalled")}</div>
                  <button
                    type="button"
                    onClick={() => window.location.reload()}
                    style={{ padding: "6px 18px", borderRadius: 8, border: "1px solid var(--border)", background: "transparent", color: "var(--text)", fontSize: 13, cursor: "pointer" }}
                  >
                    {translate("workspace.openingSessionRetry")}
                  </button>
                </>
              )}
            </div>
          ) : showPlaceholder ? (
            activeCwd ? (
              <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", color: "var(--text-muted)", fontSize: 15 }}>
                 {translate("workspace.selectSession")}
              </div>
            ) : noWorkspaceGuideItems.length > 0 ? (
              // [extension] no-workspace guide takes over the fresh first screen entirely (quickstart plan):
              // items render centered; the built-in decoration only shows when no renderable item exists.
              <div style={{ height: "100%", width: "100%", display: "flex", alignItems: "center", justifyContent: "center", padding: 24, overflowY: "auto" }}>
                <div style={{ width: "min(620px, 100%)" }}>
                  <ExtSlot name="noWorkspaceGuide" extra={{ isMobile }} />
                </div>
              </div>
            ) : (
              <div style={{ position: "absolute", top: 12, left: 12, display: "flex", alignItems: "flex-start", gap: 8, userSelect: "none", pointerEvents: "none" }}>
                <svg width="44" height="44" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" style={{ opacity: 0.7, flexShrink: 0 }}>
                  <line x1="20" y1="12" x2="4" y2="12" /><polyline points="10 6 4 12 10 18" />
                </svg>
                <div>
                   <div style={{ fontSize: 18, fontWeight: 600, color: "var(--text)", marginBottom: 8 }}>{translate("workspace.getStarted")}</div>
                  <div style={{ fontSize: 12, color: "var(--text-muted)", lineHeight: 1.8 }}>
                     <span style={{ color: "var(--text-dim)", marginRight: 6 }}>1.</span>{translate("workspace.selectProject")}<br />
                     <span style={{ color: "var(--text-dim)", marginRight: 6 }}>2.</span>{translate("workspace.addModels")}
                  </div>
                </div>
              </div>
            )
          ) : null}
        </div>
      </div>

      <div
        aria-hidden="true"
        className={`right-panel-overlay-backdrop${rightPanelOpen ? " is-open" : ""}`}
        onClick={closeRightPanel}
      />
      {rightPanelOpen && (
        <div
          {...rightPanelResizer.separatorProps}
          inert={rightPanelFullWidth}
          aria-controls="file-panel"
          className={`panel-resize-handle right-panel-resize-handle${rightPanelResizer.isResizing ? " is-resizing" : ""}`}
          data-resize-handle="right-panel"
          title={`${translate("layout.resizeFilePanel")}: ${translate("layout.resizeHint")}`}
        />
      )}

      {/* Right panel: file viewer — always mounted, width animated via CSS */}
      <div
        ref={rightPanelResizer.panelRef}
        id="file-panel"
        data-ext-float-dock-zone="right-panel"
        className={`right-panel-container${rightPanelOpen ? " right-panel-open" : " right-panel-closed"}${rightPanelFullWidth ? " right-panel-full-width" : ""}${rightPanelResizer.isResizing ? " right-panel-resizing" : ""}`}
        style={{
          "--right-panel-width": `${rightPanelResizer.width}px`,
          display: "flex",
          flexDirection: "column",
          borderLeft: "1px solid var(--border)",
          background: "var(--bg)",
        } as React.CSSProperties}
      >
        {/* Right panel tab bar — same structure as the main top bar: 36px container
            (divider drawn with inset box-shadow, no content-area cost) */}
        <div ref={panelHeaderRef} style={{
          display: "flex",
          alignItems: "center",
          flexShrink: 0,
          gap: 2,
          paddingLeft: isMobile ? 4 : 0,
          paddingRight: isMobile ? 4 : 0,
          height: "calc(var(--top-bar-height) + env(safe-area-inset-top))",
          paddingTop: "env(safe-area-inset-top)",
          background: "var(--bg-panel)",
          borderBottom: "none",
          boxShadow: "inset 0 -1px 0 var(--border)",
        }}>
          <div style={{ flex: 1, overflow: "hidden", minWidth: 0 }}>
            <TabBar
              tabs={panelTabs}
              activeTabId={activeFileTabId ?? ""}
              revealToken={fileTabRevealToken}
              onSelectTab={guardedSelectFileTab}
              onCloseTab={handleCloseFileTab}
              onDetachTab={handleTabDoubleClick}
              onOpenViewerWindow={(tab) => { openViewerWindowHost(tab.filePath, activeCwd); }}
              onDockFileTab={handleDockFileTab}
              onReorderTab={(source, target, after) => setPanelTabOrder(movePanelTab(panelTabs.map((tab) => tab.id), source, target, after))}
              onTabContextMenu={handleTabContextMenu}
            />
          </div>
          <button
            type="button"
            className="right-panel-header-button file-panel-expand-button"
            onClick={handleRightPanelExpandToggle}
            aria-controls="file-panel"
            aria-pressed={rightPanelSizeMode !== "dock"}
            title={translate(rightPanelSizeMode === "wide"
              ? "files.expandPanel"
              : rightPanelSizeMode === "full"
                ? "files.restorePanelWidth"
                : "files.expandPanelWide")}
            aria-label={translate(rightPanelSizeMode === "wide"
              ? "files.expandPanel"
              : rightPanelSizeMode === "full"
                ? "files.restorePanelWidth"
                : "files.expandPanelWide")}
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              {/* One icon for both growing steps: dock → wide → full reads as a single
                continuous enlargement; only the restore action gets the collapse icon. */}
              <path d={rightPanelSizeMode === "full"
                ? "M9 3v6H3m12-6v6h6M9 21v-6H3m12 6v-6h6M3 3l6 6m12-6-6 6M3 21l6-6m12 6-6-6"
                : "M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M3 3l6 6m12-6-6 6M3 21l6-6m12 6-6-6"} />
            </svg>
          </button>
          <div style={{ position: "relative", flexShrink: 0 }}>
            <button
              type="button"
              data-panel-more-button="1"
              data-panel-more-vertical="1"
              aria-haspopup="menu"
              aria-expanded={panelMoreOpen}
              aria-controls="file-panel"
              onClick={() => setPanelMoreOpen((open) => !open)}
              title={translate("files.panelMore")}
              aria-label={translate("files.panelMore")}
              className="file-panel-more-button"
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor" aria-hidden="true">
                <circle cx="12" cy="5" r="1.8" /><circle cx="12" cy="12" r="1.8" /><circle cx="12" cy="19" r="1.8" />
              </svg>
            </button>
            {panelMoreOpen ? (
              <FilePanelMoreMenu
                entries={fileRecents}
                t={translate}
                onClose={closePanelMore}
                onOpenFile={(path) => { setPanelMoreOpen(false); handleOpenFile(path, getFileName(path)); }}
                onOpenFolder={(path) => { setPanelMoreOpen(false); handleOpenFolder(path, getFileName(path)); }}
                onOpenCwd={handleOpenCurrentWorkspace}
                onPickFolder={handlePickFolder}
                onForget={(path, kind) => { void forgetRecent(path, kind).then((entries) => { if (entries) setFileRecents(entries); }); }}
                onClear={() => { void clearRecents().then((entries) => { if (entries) setFileRecents(entries); }); }}
                close={{ onAction: handlePanelMoreClose }}
                dockPositions={panelDockPositions}
              />
            ) : null}
          </div>
          {/* Phone-only collapse: the full-screen sheet covers the top-bar toggle
              and the backdrop is hidden there, so the header keeps the same exit
              the top bar has, at the right end like the original panel chrome.
              Desktop keeps the single top-bar Hide/Show toggle. */}
          {isMobile ? (
            <button
              type="button"
              data-mobile-panel-hide="1"
              className="right-panel-header-button"
              onClick={() => setRightPanelOpen(false)}
              aria-controls="file-panel"
              aria-expanded={rightPanelOpen}
              title={translate("files.hidePanel")}
              aria-label={translate("files.hidePanel")}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <rect x="3" y="3" width="18" height="18" rx="2" /><line x1="15" y1="3" x2="15" y2="21" />
              </svg>
            </button>
          ) : null}
        </div>

        {/* [right-panel keep-alive pool] the most recent N non-terminal tabs
            (file/folder/dock) stay mounted, hidden for inactive ones — switching
            rebuilds nothing; after FIFO eviction tabs fall back to reload semantics
            (see the right-dock keep-alive plan doc). Terminals use the always-mounted
            container below. */}
        <div ref={rightPanelContentRef} style={{ flex: 1, minHeight: 0, overflow: "hidden", paddingBottom: "env(safe-area-inset-bottom)" }}>
          {/* [tab-detach v0.6.0] content dispatch extracted into TabBody (three branches: file/folder/dock),
              structurally identical to the detached window — behavior-equivalent refactor; before changing
              render semantics, use this comment as the regression baseline */}
          {/* [Upstream #1107/#1129 fusion] agent tabs go through the SubagentViewer's dedicated mount (below), excluded from TabBody;
              wrapper key includes fileWorkspaceGeneration: remount the content area on workspace switch, parked state (viewerState) is regained via mount initialState. */}
          {panelTabs
            // Merge note (#1469 side chats): "side" tabs mount via the SessionChatPanel
            // branch below, never through TabBody's file pipeline.
            // [上游 v0.21.0 融合] "extension" tabs (web cards 长驻 UI) 同理：专用
            // LongLivedUiTab 分支挂载（TabBody 无 extension 分派，filePath 是 label）。
            .filter((t) => t.kind !== "terminal" && t.kind !== "agent" && t.kind !== "side" && t.kind !== "extension")
            .filter((t) => t.id === activeFileTabId || panelKeepAlive.includes(t.id))
            .map((tab) => (
              <div key={`${fileWorkspaceGeneration}:${tab.id}`} hidden={tab.id !== activeFileTabId} style={{ width: "100%", height: "100%", zoom: "var(--pi-panel-zoom, 1)" }}>
                <TabBody tab={tab} host="panel" ctx={tabBodyCtx} />
              </div>
            ))}
          {!activeTabForBody && !terminalTabs.some((tab) => tab.id === activeFileTabId) && !activeAgentTab && !activeLongLivedTab ? (
            <div style={{ height: "100%", display: "flex", alignItems: "center", justifyContent: "center", padding: "24px 16px", color: "var(--text-dim)", fontSize: 12 }}>
              {fileTabs.length > 0
                ? <span style={{ textAlign: "center" }}>{translate("files.clickTabToOpen")}</span>
                : <div style={{ width: "100%", maxWidth: 320, display: "flex", flexDirection: "column", gap: 16 }}>
                    <div style={{ display: "flex", flexDirection: "column", alignItems: "center", gap: 6, textAlign: "center" }}>
                      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: "var(--text-muted)" }}>
                        <path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" /><path d="M14 3v5h5" />
                      </svg>
                      <span style={{ fontSize: 13, fontWeight: 500, color: "var(--text)" }}>{translate("files.noneOpen")}</span>
                      {activeCwd ? (
                        <span title={activeCwd} style={{ maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace", fontSize: 11, color: "var(--text-dim)" }}>{activeCwd}</span>
                      ) : null}
                    </div>
                    <div style={{ display: "flex", flexDirection: "column", border: "1px solid var(--border)", borderRadius: 10, background: "var(--bg-panel)" }}>
                      <button
                        type="button"
                        className="file-panel-empty-row"
                        onClick={handleOpenCurrentWorkspace}
                        title={translate("files.openCwd")}
                        style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", minHeight: 44, padding: "0 12px", background: "transparent", border: "none", borderRadius: "9px 9px 0 0", color: "var(--accent)", cursor: "pointer", fontSize: 12, fontWeight: 500, textAlign: "left" }}
                      >
                        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                          <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.93a2 2 0 0 1-1.66-.9l-.82-1.2A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
                        </svg>
                        <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{translate("files.openCwd")}</span>
                      </button>
                      {(["file", "folder"] as const).map((kind) => (
                        <div key={kind} data-empty-recent="1" style={{ position: "relative", borderTop: "1px solid var(--border)" }}>
                          <button
                            type="button"
                            className="file-panel-empty-row"
                            aria-expanded={emptyRecentKind === kind}
                            onClick={() => setEmptyRecentKind((current) => current === kind ? null : kind)}
                            title={translate(kind === "file" ? "files.recentFiles" : "files.recentFolders")}
                            style={{ display: "flex", alignItems: "center", gap: 10, width: "100%", minHeight: 44, padding: "0 12px", background: "transparent", border: "none", borderRadius: kind === "folder" ? "0 0 9px 9px" : 0, color: "var(--text)", cursor: "pointer", fontSize: 12, fontWeight: 500, textAlign: "left" }}
                          >
                            <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                              {kind === "file"
                                ? <><path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8Z" /><path d="M14 3v5h5" /></>
                                : <path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2Z" />}
                            </svg>
                            <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{translate(kind === "file" ? "files.recentFiles" : "files.recentFolders")}</span>
                            <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: "var(--text-dim)", transform: emptyRecentKind === kind ? "rotate(180deg)" : "none", transition: "transform 0.15s ease" }}>
                              <path d="m6 9 6 6 6-6" />
                            </svg>
                          </button>
                          {emptyRecentKind === kind ? (
                            <RecentDropdown>
                              <RecentList
                                entries={fileRecents}
                                kind={kind}
                                t={translate}
                                limit={10}
                                onOpen={(path) => {
                                  setEmptyRecentKind(null);
                                  if (kind === "file") handleOpenFile(path, getFileName(path));
                                  else handleOpenFolder(path, getFileName(path));
                                }}
                                onForget={(path, entryKind) => {
                                  void forgetRecent(path, entryKind).then((entries) => { if (entries) setFileRecents(entries); });
                                }}
                              />
                            </RecentDropdown>
                          ) : null}
                        </div>
                      ))}
                    </div>
                  </div>}
            </div>
          ) : null}
          {/* Terminal always-mounted hidden container: detached tabs are removed here —
              they render only once in the detached window, preventing double xterm
              instances with double SSE connections (tab-detach §5.3/§5.7) */}
          {terminalTabs.filter((tab) => !detachedTabIds.has(tab.id)).map((tab) => (
            <div key={tab.id} hidden={tab.id !== activeFileTabId} style={{ width: "100%", height: "100%" }}>
              <TerminalPanelBridge
                tab={tab}
                active={rightPanelOpen && tab.id === activeFileTabId}
                onNew={() => handleNewTerminal(tab.cwd)}
                onClosed={() => handleTerminalClosed(tab)}
                onRestart={() => handleTerminalRestart(tab.id)}
                onCloseError={() => handleTerminalCloseError(tab.id)}
                onOpenShellTab={(openCwd) => handleOpenTerminal(openCwd, true)}
              />
            </div>
          ))}
          {activeLongLivedTab && longLivedUiFeed && (
            <LongLivedUiTab key={activeLongLivedTab.id} feed={longLivedUiFeed} requestId={activeLongLivedTab.requestId} />
          )}
          {activeAgentTab && (
            <SessionChatPanel
              key={activeAgentTab.sessionId}
              sessionId={activeAgentTab.sessionId}
              subagentSessions={activeAgentTab.side ? undefined : sessionCatalog}
              onSessionEnded={handleSessionEnded}
              running={runningSessionIds.has(activeAgentTab.sessionId)}
              initialPrompt={sideChatPrompts[activeAgentTab.sessionId]}
              onInitialPromptConsumed={() => setSideChatPrompts((prev) => {
                if (!(activeAgentTab.sessionId in prev)) return prev;
                const next = { ...prev };
                delete next[activeAgentTab.sessionId];
                return next;
              })}
              modelsRefreshKey={modelsRefreshKey}
              onOpenFile={handleOpenLinkedFile}
              onRevealFile={handleRevealFile}
              onOpenSubagent={handleViewSubagent}
              onSessionForked={(newSessionId, session) => {
                if (isMobile) setRightPanelOpen(false);
                handleSessionForked(newSessionId, session);
              }}
              onEditFromHereHandoff={(h) => {
                if (isMobile) setRightPanelOpen(false);
                handoffToSession(h);
              }}
              onForkHandoff={(h) => {
                if (isMobile) setRightPanelOpen(false);
                handoffToSession(h);
              }}
              onOpenSettings={openSettingsSection}
              onToolEnd={handleToolEnd}
              onFilesUploaded={handleExplorerRefresh}
              soundEnabled={soundEnabled}
              onSoundToggle={onSoundToggle}
              playDoneSound={playDoneSound}
              unlockAudio={unlockAudio}
              holdAudio={holdAudio}
            />
          )}
        </div>
      </div>
    </div>
    {/* [floating-dialog extension tab-detach v0.6.0] Detached windows: persistent at
        the React top level (independent of right-panel open state / isMobile — the
        core value of detaching is that the editor is no longer imprisoned by the
        right panel's width). The shell sets the data-ext-float attribute family → the
        floating-dialog extension's scan() takes over drag/resize/maximize/bring-to-
        front/persistence; ✕ goes through the existing handleCloseFileTab guard chain
        (file-editor dirty check); ⇲ = dockBackTab returns it to the right panel and
        activates it. */}
    {detachedWindows.map((w) => (
      <DetachedTabWindow
        key={w.id}
        tab={w}
        initW={detachInitGeom.w}
        initH={detachInitGeom.h}
        dockBackLabel={translate("files.dockBack")}
        closeLabel={translate("i18n.close")}
        onDockBack={() => dockBackTab(w.id)}
        onClose={() => handleCloseFileTab(w.id)}
      >
        <TabBody tab={w} host="window" ctx={tabBodyCtx} />
      </DetachedTabWindow>
    ))}
    {settingsSection && (
      <SettingsPanelLazy
        cwd={projectTrustCwd}
        sessionId={selectedSession?.id ?? null}
        initialSection={settingsSection}
        openAtHome={settingsOpenAtHome}
        onClose={() => {
          setSettingsSection(null);
          setModelsRefreshKey((key) => key + 1);
        }}
        onSessionReloaded={() => setSessionKey((key) => key + 1)}
        projectTrust={projectTrust}
        onOpenTrustDialog={openProjectTrustDialog}
        onProjectTrustChanged={handleProjectTrustChanged}
      />
    )}
    {/* After Settings, so it opens above it (z-index 1100 over 1000) when Settings › MCP asks for it. */}
    {projectTrustDialogOpen && projectTrustCwd && (
      <ProjectTrustDialog
        cwd={projectTrustCwd}
        busy={projectTrustBusy}
        error={projectTrustError}
        onCancel={() => {
          if (!projectTrustBusy) setProjectTrustDialogOpen(false);
        }}
        onConfirm={() => void handleTrustProject()}
        onStatus={setProjectTrust}
      />
    )}
    {/* The tunnel-ports dialog moved out with the tunnel-panels extension (rendered
        via <ExtSlot name="dialogs" />) */}
    {/* Restart recovery UI is owned by the aiti-recovery extension via the dialogs
        slot (defork B3, sole-owner); the scanning/orchestration machinery
        (running-journal / queue-store) stays in core. */}
    {/* Connection banner: device offline > server unreachable > backend restarting
        (SSE broker liveness; renders null when everything is reachable) */}
    <ConnectionBanner />
    <ExtSlot name="dialogs" extra={{ onSelectSession: handleSelectSession, newSessionCwd: effectiveNewSessionCwd }}
      currentSession={selectedSession ? { id: selectedSession.id, cwd: selectedSession.cwd, name: selectedSession.name, firstMessage: selectedSession.firstMessage } : null} />
    {exportDialogOpen && selectedSession && (
      <ExportDialog
        sessionId={selectedSession.id}
        onExportQueue={async () => (exportQueueDataRef.current ? exportQueueDataRef.current() : null)}
        onClose={() => setExportDialogOpen(false)}
      />
    )}
    {bridgedNameDialog && (
      <SessionNameDialog
        sessionId={bridgedNameDialog.sessionId}
        defaultName={bridgedNameDialog.defaultName}
        onClose={() => setBridgedNameDialog(null)}
        onSaved={(name) => handleBridgedNameSaved(bridgedNameDialog.sessionId, name)}
      />
    )}
    {/* The host context menu (surfaces inside AppShell and the pi-web.contextmenu service) */}
    {appContextMenu.element}
    {/* Host-unified toast rendering (pi-web.toast service queue; top-right,
        auto-dismisses) */}
    <HostToastHost />
    {/* In-page confirmation for host actions (never window.confirm) */}
    <HostConfirmDialog />
    {/* Page-wide keyboard focus navigation for modal dialogs (host + extensions) */}
    <ModalKeyboardNav />
    </>
    </ExtSlotsProvider>
  );
}
