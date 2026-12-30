"use client";
import { registerAbortHandler } from "@/hooks/useKeyboardShortcuts";
import { setContextValue } from "@/lib/ext/contexts";
import type { TranscriptScroll } from "@/hooks/useTranscriptScroll";
import { getSideChatHistoryState, isHiddenRelation, SIDE_BOUNDARY_MESSAGE_TYPE } from "@/lib/session-family";
import Image from "next/image";
import type { Translate } from "@/lib/i18n/types";
import type { SessionStatsInfo } from "@/lib/pi-types";
import { applyTerminalModifiers, terminalExtraKeySequence, type TerminalExtraKey } from "@/lib/terminal-extra-keys";
import { TerminalExtraKeys, useTerminalExtraKeysVisible, useTerminalModifiers } from "./TerminalExtraKeys.tsx";
import { TerminalFrame } from "./TerminalFrame.tsx";
import { useTerminalRows } from "@/hooks/useTerminalColumns.ts";
import { createLongLivedUiFeed, type LongLivedUiFeed } from "@/lib/long-lived-ui-feed";
import { createChatToolbarFeed, type ChatToolbarFeed } from "@/lib/chat-toolbar-feed";
import { PluginUiCard, showsPluginUiCard } from "./PluginUiCard.tsx";
import { Component, Fragment, startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type Dispatch, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject, type SetStateAction } from "react";
import { createPortal } from "react-dom";
import type { AgentMessage, AssistantContentBlock, AssistantMessage, BashExecutionMessage, BlockingExtensionUiRequest, ExtensionUiRequest, SessionInfo, SessionTreeNode, ToolResultMessage, UserMessage } from "@/lib/types";
import type { AttachedFile } from "@/hooks/useAgentSession";
import { normalizeCustomPanelLines, stripAnsi, TUI_CURSOR_MARKER_RE } from "@/lib/ansi";
import { splitNoticeLinks, splitNoticeText } from "@/lib/notice-text";
import { EXTENSION_DIALOG_BASE_WIDTH, fitExtensionDialogWidth } from "@/lib/extension-dialog-fit";
import { DIALOG_DISMISS_GRACE_MS } from "@/lib/dialog-dismiss-grace";
import { apiUrl, withBasePath } from "@/lib/base-path";
import { BackendSelector } from "./BackendSelector.tsx";
import { collectMessageImages, LOCATE_MESSAGE_EVENT, type GalleryImage, type LocateMessageDetail } from "@/lib/message-image-gallery";
import { ImageGalleryProvider } from "./ImageGalleryContext.tsx";
import { remapColdEntryId, type ColdMessageView } from "@/lib/cold-entry-remap";
import { COLD_DIRECT_PREF_EVENT, getColdDirectPref } from "@/lib/cold-start-pref";

type ColdAction = (id: string) => boolean | void | Promise<boolean | void>;

/** How long a transport-level session-read failure stays behind the loading line before the
 *  error page appears: a restarted backend or a momentary proxy stall heals within seconds. */
export const SESSION_LOAD_ERROR_GRACE_MS = 5_000;

/** Compact action button for the cold-start failure row (visually secondary). */
function coldRowBtn(primary = false, busy = false): React.CSSProperties {
  return {
    fontSize: 11, padding: "2px 8px", borderRadius: 6,
    cursor: busy ? "wait" : "pointer", whiteSpace: "nowrap",
    ...(primary
      ? { background: "var(--accent)", color: "var(--bg)", border: "1px solid var(--border)", fontWeight: 600 }
      : { background: "transparent", color: "var(--text-muted)", border: "1px solid var(--border)" }),
  };
}
import { useMoneySynced } from "@/lib/money";
import { isTransportLoadError } from "@/lib/agent-client";
import { collapsesProcessDetails, countToolCallBlocks, getDisplayableAssistantBlocks, getTurnAnchors, hasAssistantAnswer, hasTurnRef, isHiddenCustomMessage, isHiddenMessage, splitFinalAssistantBlocks, liveOutputPreview, LIVE_OUTPUT_PREVIEW_LINES, sumCost } from "@/lib/message-display";
import { labelsByMessage, type EntryLabels } from "@/lib/entry-labels";
import { EntryLabelMark } from "./EntryLabel.tsx";
import { TranscriptNoticeLines } from "./TranscriptNotices.tsx";
import { extractTurnWrittenFiles, type WrittenFile } from "@/lib/turn-written-files";
import { getFinalAnswerViews, keepWrittenFiles, type FinalAnswerViews } from "@/lib/turn-views";
import { formatTurnDuration, getTurnDurationMs } from "@/lib/turn-duration";
import { getTranscriptNotices, summarizeCacheMisses, type CacheMissSummary } from "@/lib/transcript-notices";
import { buildQuotedSelection } from "@/lib/quoted-selection";
import { collectDroppedItems, dropMentionText, fileUploadItems, MAX_UPLOAD_TOTAL_BYTES, splitDroppedItems, summarizeNames, uploadFiles, uploadTotalBytes, type DroppedItem } from "@/lib/file-upload-client";
import { formatImageBytes } from "@/lib/model-image-limits";
import { buildFileAtMentionsText } from "@/lib/file-fuzzy";
import type { FileLinkTarget } from "@/lib/file-links";
import { getWorkspaceBackend, setWorkspaceBackend } from "@/lib/new-session-backend-memory";
import { useNewSessionBackends } from "@/hooks/useNewSessionBackends.ts";
import { WorkspaceSelect, DetachedToggle } from "./NewSessionOptionControls.tsx";
import { readNewSessionDetachPreference } from "@aiti-ai/ext-shared/new-session-draft-options";

import { MessageView } from "./MessageView.tsx";
import { SessionStallDialog, SessionStallHint } from "./SessionStallHint.tsx";
import { runningToolCommand, STALL_SNOOZE_MS } from "@/lib/stall-detection";
import { killRunningToolCommand } from "@/lib/tool-command-kill-client";
import { copyText } from "@/lib/clipboard";
import { useContextMenu, useContextMenuTrigger, type ContextMenuTriggerTarget } from "./ContextMenu.tsx";
import type { SidebarMenuItem } from "./SidebarMenu.tsx";
import { UpdateStatusPill } from "./UpdateCenterDialog.tsx";
import { ensureExtMaterialized, getExtClientService } from "./ExtSlots.tsx";
import { SessionRequestCardHost } from "./SessionRequestSlot.tsx";
import { MarkdownBody } from "./MarkdownBody.tsx";
import { ChatInput, getUserMessageDraftImages, getUserMessageText, type AttachedImage, type ChatInputHandle } from "./ChatInput.tsx";
import { DirectoryPicker } from "./DirectoryPicker.tsx";
import { ChatMinimap, minimapHasRows, useMessageRefs } from "./ChatMinimap.tsx";
import { ContextWindowContext } from "./context-window";
import { MobileMinimap } from "./MobileMinimap.tsx";
import { ExtSlot, useExtSlotItems } from "./ExtSlots.tsx";
import { NewSessionWidgetZone, NewSessionWidgetsCustomize } from "./NewSessionWidgets.tsx";
import { DelayedSendControl } from "./DelayedSendControl.tsx";
import { formatLocalDateTime, type DelayedSendValue } from "@/lib/delayed-send";
import { hasExtRender } from "@/lib/ext-ui-store";
import type { NewSessionPreparer } from "@/hooks/new-session-preparers";
import type { PendingRecoveryItem, QueueEntry } from "@/lib/queue-store";
import { useRecoveryProviderItems, routeRecoveryResolve } from "@/lib/composer/recovery";
import { runSessionForkGates } from "@/lib/ext/fork-gates";
import { canForkSessionInComposer } from "@/lib/composer-fork-policy";
import { shouldDeliverInitialPrompt } from "@/lib/composer-handoff";
import { getDraftApi } from "@/lib/composer/draft-api";
import { setDraft } from "@/lib/draft-store";
import { ExtensionHeader, ExtensionStatusBar, ExtensionStatusToast } from "./ExtensionStatusBar.tsx";
import { useI18n } from "@/hooks/useI18n";
import { phaseLabel } from "@/lib/chat-phase-label";
import { useAgentSession, type AgentEndInfo, type NewSessionChoices, type NoticeItem } from "@/hooks/useAgentSession";
import { transcriptTailStart } from "@/lib/transcript-tail";
import { useDragDrop } from "@/hooks/useDragDrop";
import { useFoldInPlace } from "@/hooks/useFoldInPlace";
import { useIsMobile, useIsCompact } from "@/hooks/useIsMobile";
import { useScrollbarVisibility } from "@/hooks/useScrollbarVisibility";
import { useSkipOffscreenRows } from "@/hooks/useSkipOffscreenRows";
import type { DebugClientSession } from "@/lib/debug-types";
import type { ToolEntry, ToolPreset } from "@/lib/tool-presets";
import type { ChatOptionsSnapshot } from "@/lib/chat-options-store";
import type { SettingsSection } from "@/lib/settings-navigation";
import type { BackendUsageSnapshot } from "@/lib/ext/types";
import { findChatScrollAnchor, type ChatScrollPosition } from "@/lib/chat-scroll-position";
import { claimDoneChime, DONE_CHIME_SAME_EVENT_MS } from "@/lib/done-chime";
import {
  captureScrollAnchor,
  forgetRequestedCursor,
  getVisibleRenderWindow,
  isScrollAtTail,
  loadOlderHistoryPage,
  onHistorySentinel,
  restoreAnchorScrollTop,
  restoreScrollAnchor,
  STEP_FOLLOW_TOP_OFFSET,
  VISIBLE_PAGE_SIZE,
  transcriptEntryRow,
  transcriptScrollCandidates,
  type CapturedScrollAnchor,
  type ScrollAnchor,
} from "@/lib/chat-lazy-load";
import { errorMessage } from "@/lib/errors";
import { WebCardContext, type WebCardContextValue } from "@/components/web-card-context";
import { useWebCards } from "@/hooks/useWebCards";

// Initial render window: mount a full page at once. The mainstream approach is
// virtualization + overscan (2-3x the visible viewport); a narrow viewport fits
// roughly 6-10 messages, so 30 ≈ 3-4 screens with buffer (50 was too high, lowered).

interface Props {
  session: SessionInfo | null;
  searchTarget?: { sessionId: string; entryId: string; blockIndex?: number } | null;
  onSearchTargetHandled?: (target: { sessionId: string; entryId: string }) => void;
  initialScrollPosition?: ChatScrollPosition | null;
  onScrollPositionChange?: (sessionId: string, position: ChatScrollPosition) => void;
  sessionRunning?: boolean;
  newSessionCwd: string | null;
  /** New-session page workspace choice (the target cwd staged by AppShell; null = use
   *  the current workspace). Selecting does not switch the app workspace immediately —
   *  AppShell switches after the session is created (see handleSessionCreated). */
  newSessionWorkspace?: string | null;
  /** Workspace dropdown candidates for the new-session page (recent projects + current cwd; supplied by AppShell). */
  workspaceOptions?: Array<{ key: string; root: string }>;
  onNewSessionWorkspaceChange?: (cwd: string | null) => void;
  newSessionDraftKey: string | null;
  /** The chat's project key (`workspaceKeyOf` or the staged workspace's), which a tool preset pick is remembered for. */
  projectKey?: string | null;
  /** A fresh composer's model and reasoning picks, carried from the composer it replaces. */
  initialNewSessionChoices?: NewSessionChoices | null;
  onNewSessionChoicesChange?: (choices: NewSessionChoices) => void;
  /** A fresh composer's backend/tool preset/detach to start with (draft-pad handoff). */
  initialNewSessionBackend?: string | null;
  initialNewSessionToolPreset?: ToolPreset | null;
  initialNewSessionDetach?: boolean | null;
  /** A fresh composer reports the options that belong to its draft (draft-pad snapshot). */
  onNewSessionOptionsChange?: (options: { backend: string | null; toolPreset: ToolPreset; permissionMode: string | null; detach: boolean }) => void;
  /** The chat on screen reports its live options (model/reasoning/permission/agent/tools),
   *  inherited by the draft pad's options line. Main chat only. */
  onChatOptionsChange?: (options: ChatOptionsSnapshot) => void;
  onAgentEnd?: (end: AgentEndInfo) => void;
  onSessionEnded?: (sessionId: string) => void;
  onToolEnd?: (toolName: string) => void;
  onAttentionNeeded?: (request: BlockingExtensionUiRequest) => void;
  onSessionCreated?: (session: SessionInfo, sourceDraftKey: string) => void;
  onSessionForked?: (newSessionId: string, session?: SessionInfo) => void;
  /** A fork's first message named it in the background: refresh the list and the open chat's title. */
  onForkInputNamed?: (sessionId: string, title: string) => void;
  /** "Edit from here" on forkRebindHandoff backends (pi spawn): switch the shell to the branched child session and auto-send there. */
  onEditFromHereHandoff?: (handoff: { sessionId: string; message: string; images?: AttachedImage[] }) => void;
  /**
   * The composer's Fork: switch to the copy and send the draft there (same pipe as the
   * edit-from-here handoff — the new session loads, then its own send path runs).
   */
  onForkHandoff?: (handoff: { sessionId: string; message: string; images?: AttachedImage[]; session?: SessionInfo }) => void;
  /** External-session placeholder/alias ids resolved by the server into real composite ids (e.g. zcode:new-* → zcode:sess_*). */
  onSessionIdCanonicalized?: (previousId: string, canonicalId: string) => void;
  /** A subagent's or side chat's tab beside the main chat: the page's global shortcuts stay with the main chat. */
  panel?: boolean;
  /** The phone minimap is open from the top bar (MobileMinimap). */
  mobileMinimapOpen?: boolean;
  onMobileMinimapClose?: () => void;
  /** `/side`: a side chat was forked from this session; open its tab. */
  onSideSession?: (session: SessionInfo, prompt: string | null) => void;
  modelsRefreshKey?: number;
  chatInputRef?: React.RefObject<ChatInputHandle | null>;
  /** Reports whether this session is currently behind the cold-start veil (top-bar placeholders). */
  onColdSessionChange?: (cold: boolean) => void;
  onBranchDataChange?: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void, locked: boolean) => void;
  onSystemPromptChange?: (prompt: string | null) => void;
  onSystemToolsChange?: (tools: ToolEntry[] | null) => void;
  onSystemInfoLoaderChange?: (loader: (() => Promise<void>) | null) => void;
  /** Registers the debug panel's read-only reader of this chat's stream and lease. */
  onDebugSnapshotReaderChange?: (reader: (() => DebugClientSession) | null) => void;
  onSessionStatsChange?: (stats: SessionStatsInfo | null) => void;
  /**
   * The main chat's side of the page's toolbar (branches, system prompt and tools, session info
   * and usage, the debug panel's reader); null once this chat unmounts. Upstream AppShells read
   * the same reports through this feed; the fork's shell keeps the granular callbacks above.
   */
  onToolbarFeed?: (feed: ChatToolbarFeed | null) => void;
  /**
   * The main chat's long-lived custom UIs (a game a command opened), for the right panel's tabs;
   * null once this chat unmounts. A panel chat keeps its own in the floating extension panel.
   */
  onLongLivedUiFeed?: (feed: LongLivedUiFeed | null) => void;
  onSessionStatsPanelOpen?: () => void;
  /** Register the stats refresher so AppShell can pull fresh stats (incl.
   *  contextUsage for idle sessions) when the session panel opens. */
  onSessionStatsRefresherRegister?: (fn: (() => void) | null) => void;
  /** Backend-usage refresher registration (AppShell's pi-web.session client service, consumed by
   *  the provider-usage panel's refresh button — plan: pi-web-pi-session-provider-quota §4-A7). */
  onBackendUsageRefresherRegister?: (fn: (() => void) | null) => void;
  /** Compaction control registration (AppShell session-info panel's tri-state compact
   *  button): when compact is undefined (no session / sessionCap("compact") fails) the
   *  panel button hides — same rule as ChatInput. */
  onCompactControlsRegister?: (controls: CompactControls | null) => void;
  /** Opens Settings on a section: a bare `/mcp` that pi's built-in MCP extension owns opens Settings › MCP. */
  onOpenSettings?: (section: SettingsSection) => void;
  onContextUsageChange?: (usage: { percent: number | null; contextWindow: number; tokens: number | null } | null) => void;
  /** Latest-run backend usage of this session (external backends with the getUsage capability).
   *  AppShell feeds it to the stats-row quota chip and the session-info account-quota details. */
  onBackendUsageChange?: (info: { sessionId: string; usage: BackendUsageSnapshot; backendSource?: string } | null) => void;
  /** Current display model changed (AppShell's session-info "remaining quota" section pins the current provider by this). */
  onDisplayModelChange?: (model: { provider: string; modelId: string } | null) => void;
  onOpenFile?: (filePath: string, target?: FileLinkTarget) => void;
  /** Reveals a file in the sidebar file tree (message/file-chip context menu). */
  onRevealFile?: (filePath: string) => void;
  /** Files dropped onto the chat were written into the working directory. */
  onFilesUploaded?: () => void;
  onOpenSubagent?: (sessionId: string, label: string) => void;
  /** Expose the queue-export resolver to the parent (AppShell export dialog). */
  onExportQueue?: (resolver: () => Promise<{ live: QueueEntry[]; recovery: QueueEntry[] } | null>) => void;
  onOpenSession?: (sessionId: string) => void;
  onAskInNewChat?: (prompt: string, sourceSessionId: string, sourceEntryId: string) => Promise<void>;
  initialPrompt?: string;
  /** Images riding along with initialPrompt (edit-from-here rebind handoff: pi spawn has no
   *  in-place continuation, the edited message — possibly with images — is sent post-switch). */
  initialPromptImages?: AttachedImage[];
  onInitialPromptConsumed?: () => void;
  /** Completion sound state + controls, owned by AppShell so tasks finishing in
   *  a non-active workspace can still ring. */
  soundEnabled?: boolean;
  onSoundToggle?: () => void;
  playDoneSound?: () => void;
  unlockAudio?: () => void;
  /** Suspend in-panel audio (a tab that lost visibility to a video call, etc.). */
  holdAudio?: () => void;
}

/** Per-turn elapsed-time badge (mirrors zcode desktop's "working (xm ys)"): a purely
 *  local UI clock that refreshes every second, starting at this turn's agent_start
 *  (useAgentSession.runStartedAtRef); display logic only, no state polling/requests. */
function ElapsedBadge({ startedAt }: { startedAt: number }) {
  // Pure render: the ticking time lives in state, updated by the interval (react-hooks/purity —
  // Date.now() during render is impure; same visible behavior).
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const secs = Math.max(0, Math.round((now - startedAt) / 1000));
  const label = secs < 60 ? `${secs}s` : `${Math.floor(secs / 60)}m${String(secs % 60).padStart(2, "0")}s`;
  return <span style={{ fontVariantNumeric: "tabular-nums" }}>({label})</span>;
}

const CHAT_MINIMAP_WIDTH = 36;
const CHAT_COLUMN_PADDING = 16;
function hasFinalAssistantAnswer(message: AgentMessage): boolean {
  if (message.role !== "assistant") return false;
  return splitFinalAssistantBlocks(message as AssistantMessage).answerBlocks.some((block) => (
    block.type === "image" || (block.type === "text" && block.text.trim().length > 0)
  ));
}

function findFinalAssistantIndex(messages: AgentMessage[], userIdx: number, endIdx: number): number {
  for (let candidateIdx = endIdx - 1; candidateIdx > userIdx; candidateIdx--) {
    if (hasFinalAssistantAnswer(messages[candidateIdx])) return candidateIdx;
  }
  for (let candidateIdx = endIdx - 1; candidateIdx > userIdx; candidateIdx--) {
    if (messages[candidateIdx]?.role === "assistant") return candidateIdx;
  }
  return -1;
}

interface TurnScrollProps {
  scroll: Pick<TranscriptScroll, "scrollContainerRef" | "lastUserMsgRef" | "isReadingHistory" | "scrollToMessage">;
  live: boolean;
  streaming: boolean;
}

// The last turn's reply: the streamed one, or its row in the transcript. Its text blocks are
// matched from the end: thinking and earlier steps leave the front when the turn folds.
function answerText({ scroll, streaming }: TurnScrollProps) {
  const transcript = scroll.scrollContainerRef.current?.querySelector(".chat-transcript");
  const reply = streaming
    ? transcript?.querySelector(':scope > [data-message-role="assistant"]')
    : Array.from(transcript?.querySelectorAll('.transcript-rows [data-message-role="assistant"]') ?? [])
      .filter((row) => !row.closest("[data-process-details]")).at(-1);
  return Array.from(reply?.querySelectorAll<HTMLElement>("[data-message-text]") ?? []).reverse();
}

// The process details of the last turn that has them.
function lastProcessDetails({ scroll }: TurnScrollProps) {
  return Array.from(scroll.scrollContainerRef.current?.querySelectorAll<HTMLElement>(".transcript-rows > * > [data-process-details]") ?? []).at(-1);
}

interface TurnScrollSnapshot {
  /** Where each text block of the answer was in the view, null for one outside it. */
  offsets: (number | null)[];
  scrollTop: number;
  details: HTMLElement | undefined;
}

/** How many screens of the transcript's end the first paint of a chat holds. */
const TAIL_FIRST_SCREENS = 2;
/** A hidden page has no next frame. */
const NO_PAINT_MS = 250;

/** Runs `task` once what is rendered now has been painted. */
function afterNextPaint(task: () => void): () => void {
  let timer = setTimeout(run, NO_PAINT_MS);
  const frame = requestAnimationFrame(() => {
    clearTimeout(timer);
    timer = setTimeout(run, 0);
  });
  function run() {
    cancelAnimationFrame(frame);
    task();
  }
  return () => {
    clearTimeout(timer);
    cancelAnimationFrame(frame);
  };
}

interface RowsAboveProps {
  /** The first message with a row. */
  from: number;
  container: RefObject<HTMLDivElement | null>;
  rows: RefObject<HTMLElement | null>;
}

/** Keeps the reader's place as the rows above the chat's first paint land. A class: only one can look at the page just before the commit. */
class RowsAboveAnchor extends Component<RowsAboveProps> {
  getSnapshotBeforeUpdate(prev: RowsAboveProps): CapturedScrollAnchor | null {
    const { from, container, rows } = this.props;
    return from < prev.from && container.current && rows.current ? captureScrollAnchor(container.current, rows.current) : null;
  }

  componentDidUpdate(_: RowsAboveProps, _state: unknown, anchor: CapturedScrollAnchor | null) {
    const { container, rows } = this.props;
    if (anchor && container.current && rows.current) restoreScrollAnchor(container.current, rows.current, anchor);
  }

  render() {
    return null;
  }
}

// Keeps the line being read in place as a run ends and its steps fold away. A layout effect is
// too late to measure the steps React just removed, and the streamed reply can move into the rows
// one commit before the turn folds.
export class TurnScrollAnchor extends Component<TurnScrollProps> {
  getSnapshotBeforeUpdate(prev: TurnScrollProps) {
    const { scroll, live, streaming } = this.props;
    if (!(prev.live && !live) && !(prev.streaming && !streaming)) return null;
    if (!scroll.isReadingHistory()) return null;
    const container = scroll.scrollContainerRef.current;
    const prompt = scroll.lastUserMsgRef.current;
    if (!container) return null;
    const { top, bottom } = container.getBoundingClientRect();
    if (prompt && prompt.getBoundingClientRect().bottom > top) return null;
    const offsets = answerText(prev).map((block) => {
      const rect = block.getBoundingClientRect();
      return rect.top < bottom && rect.bottom > top ? rect.top - top : null;
    });
    return { offsets, scrollTop: container.scrollTop, details: lastProcessDetails(prev) };
  }

  componentDidUpdate(_: TurnScrollProps, _state: unknown, before: TurnScrollSnapshot | null) {
    const { scroll } = this.props;
    const container = scroll.scrollContainerRef.current;
    if (!before || !container) return;
    const { offsets } = before;
    const prompt = scroll.lastUserMsgRef.current;
    // The steps folded now. An earlier turn's were folded already: a notification, not a prompt, can
    // start a turn, and then the last prompt is an earlier turn's.
    const details = lastProcessDetails(this.props);
    const steps = details !== before.details && details?.querySelector(':scope > [data-process-header] [aria-expanded="false"]')
      ? details.parentElement : null;
    const start = steps && prompt?.nextElementSibling === steps ? prompt : steps;
    // The fold can bring the prompt back into view. Lay it out before measuring
    // the answer: an image may have loaded since its offscreen height was saved.
    start?.style.removeProperty("content-visibility");
    // All of it is below the top of what was read: an earlier reply, which stays where it is.
    if (start && start.getBoundingClientRect().top - container.getBoundingClientRect().top + container.scrollTop >= before.scrollTop) return;
    const blocks = answerText(this.props);
    for (let i = 0; i < blocks.length; i++) {
      const offset = offsets[i];
      if (offset != null) return scroll.scrollToMessage(blocks[i], offset);
    }
    // Only the steps were in view. Go to where they start, at the prompt when they follow one, as far up as the reply allows.
    if (start) scroll.scrollToMessage(start);
  }

  render() { return null; }
}

function getUserInputText(message: AgentMessage): string | null {
  if (message.role !== "user") return null;
  if (typeof message.content === "string") {
    const text = message.content.trim();
    return text.length > 0 ? text : null;
  }
  // Non-pi backends (e.g. echo agents) deliver {role, text, ts} frames with no
  // content blocks at all — treat missing content as empty input, never crash.
  if (!Array.isArray(message.content)) return null;
  const text = message.content
    .filter((block) => block.type === "text")
    .map((block) => block.text)
    .join("\n")
    .trim();
  return text.length > 0 ? text : null;
}

function ProcessDetailsGroup({ messageCount, toolCallCount, durationMs, cost, defaultExpanded = false, reveal = false, children, t }: { messageCount: number; toolCallCount: number; durationMs?: number; cost?: number; cacheMisses?: CacheMissSummary; defaultExpanded?: boolean; reveal?: boolean; children: ReactNode; t: Translate }) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  // Open, the header sticks to the top of the transcript, so a long turn folds from
  // wherever the reading is (#2113).
  const { ref: headerRef, holdPlace } = useFoldInPlace<HTMLDivElement>(expanded);
  useLayoutEffect(() => {
    if (reveal) setExpanded(true);
  }, [reveal]);
  // The chevron already says this folds; the words stay in the accessible name.
  const parts = [t("chat.processDetails"), `${messageCount} ${t(messageCount === 1 ? "chat.message" : "chat.messages")}`];
  if (toolCallCount > 0) parts.push(`${toolCallCount} ${t(toolCallCount === 1 ? "chat.toolCall" : "chat.toolCalls")}`);
  if (durationMs !== undefined) parts.push(t("chat.turnDuration", { time: formatTurnDuration(durationMs) }));
  // Folded, the cost of the steps inside is added up here (#1768); open, each shows under its step.
  if (cost !== undefined && !(expanded || reveal)) parts.push(`$${cost.toFixed(4)}`);
  // Folded, the cache misses inside are added up here (#1265); open, each shows under its step.

  return (
    <div data-process-details="" style={{ marginBottom: 14 }}>
      <div
        ref={headerRef}
        data-process-header=""
        // A sticky box stops at its scroller's padding edge: the negative top undoes the
        // transcript's `pt-4`, so no strip of the steps shows above the stuck header.
        style={expanded || reveal ? { position: "sticky", top: "calc(var(--spacing) * -4)", zIndex: 3, background: "var(--bg)" } : undefined}
      >
        <button
          type="button"
          aria-expanded={expanded || reveal}
          onClick={() => {
            if (expanded) holdPlace();
            setExpanded((v) => !v);
          }}
          style={{
            display: "flex",
            alignItems: "center",
            gap: 8,
            width: "auto",
            minHeight: 24,
            padding: "2px 0",
            border: "none",
            background: "transparent",
            color: "var(--text-muted)",
            cursor: "pointer",
            fontSize: 12,
            textAlign: "left",
          }}
          title={expanded ? t("chat.collapseProcess") : t("chat.expandProcess")}
        >
          <svg width="12" height="12" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, transform: expanded ? "rotate(90deg)" : "none", transition: "transform 0.15s" }}>
            <polyline points="4 2.5 7.5 6 4 9.5" />
          </svg>
          <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {/* Each part keeps its own direction: in Arabic a count would otherwise land beside the cost. */}
            {parts.map((part, index) => <Fragment key={index}>{index > 0 && " · "}<bdi>{part}</bdi></Fragment>)}
          </span>
        </button>
      </div>
      {(expanded || reveal) && (
        // A code fence's header, or an open card's, stops under this group's, 24px tall.
        <div style={{ marginTop: 8, "--stuck-top": "calc(24px - var(--spacing) * 4)", "--card-stuck-top": "calc(24px - var(--spacing) * 4)" } as CSSProperties}>
          {children}
        </div>
      )}
    </div>
  );
}

/** Whether this page has already put the caret in the main composer once (#1973). */
let composerFocusedOnPageLoad = false;
export interface CompactControls {
  compact?: (customInstructions?: string) => boolean | Promise<boolean>;
  abort?: () => void;
  cancelQueue?: () => void;
  isCompacting: boolean;
  compactQueued: boolean;
}

export function ChatWindow({ session, searchTarget, onSearchTargetHandled, initialScrollPosition, onScrollPositionChange, sessionRunning, newSessionCwd, projectKey, newSessionWorkspace = null, workspaceOptions = [], onNewSessionWorkspaceChange, newSessionDraftKey, initialNewSessionChoices, onNewSessionChoicesChange, initialNewSessionBackend, initialNewSessionToolPreset, initialNewSessionDetach, onNewSessionOptionsChange, onChatOptionsChange, onAgentEnd, onToolEnd, onAttentionNeeded, onSessionCreated, onSessionForked, onForkInputNamed, onEditFromHereHandoff, onForkHandoff, panel = false, mobileMinimapOpen = false, onMobileMinimapClose, onSideSession, onSessionIdCanonicalized, modelsRefreshKey, chatInputRef, onToolbarFeed, onLongLivedUiFeed, onColdSessionChange, onBranchDataChange, onSystemPromptChange, onSystemToolsChange, onSystemInfoLoaderChange, onDebugSnapshotReaderChange, onSessionStatsChange, onSessionStatsPanelOpen, onSessionStatsRefresherRegister, onBackendUsageRefresherRegister, onCompactControlsRegister, onOpenSettings, onContextUsageChange, onBackendUsageChange, onDisplayModelChange, onOpenFile, onRevealFile, onFilesUploaded, onOpenSubagent, onExportQueue, onOpenSession, onAskInNewChat, initialPrompt, initialPromptImages, onInitialPromptConsumed, soundEnabled = true, onSoundToggle, playDoneSound = () => {}, unlockAudio, holdAudio }: Props) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const isCompact = useIsCompact();

  // ── Session backend selection (multi-agent frontend) ─────────────────────────
  // Shown only on the isNew welcome page; options come from /api/session-backends
  // (extension-registered backends appear automatically).
  // null = local pi (the default; absent from the list and needs no request).
  // The backend last used in a workspace is kept per workspace (localStorage) and
  // preselected when the welcome page opens for that workspace again.
  // Detach preference for NEW sessions: host the backend's agent process in a
  // wrapper that outlives pi-web (turn survives restarts / extension reloads).
  // Only offered for providers that opted in (`detachable`) on a host whose
  // agent-starter has a runner; default on (the point of the feature).
  const [detachNewSession, setDetachNewSession] = useState<boolean>(() =>
    initialNewSessionDetach ?? readNewSessionDetachPreference());
  // New-session delayed send: when set, submitting the first message creates an
  // aiti-ai-schedule task (single or recurring) instead of sending right away.
  const [delayedSend, setDelayedSend] = useState<DelayedSendValue | null>(null);
  // Open the schedule extension's Tasks page from the delayed-send hint. Its client is
  // lazy: materialize it first (the click is an interaction moment), then use the
  // service it registers. A dead click would be worse than the hint without a button.
  const openTasksPage = useCallback(() => {
    const open = () => getExtClientService<() => void>("aiti-ai-schedule.open")?.();
    if (getExtClientService("aiti-ai-schedule.open")) { open(); return; }
    void ensureExtMaterialized("aiti-ai-schedule").then(open, () => {});
  }, []);
  // Confirmation of a created delayed-send task: rendered beside the composer (not the
  // top-right notice shelf) with the send time and the Tasks page as the place to manage it.
  const [delayedSendScheduled, setDelayedSendScheduled] = useState<{ at: number; recurring: boolean } | null>(null);
  // Extension entries inside the new-session Backend dropdown (newSessionBackendOptions),
  // e.g. an ACP agent management entry. Declarative static items get meta.onClick wired
  // by the host forwarder after materialization; entries without onClick don't render
  // (nothing clickable in the dropdown).
  const backendExtraOptions = useExtSlotItems("newSessionBackendOptions")
    .filter((it) => typeof it.meta?.onClick === "function");
  // New-session welcome-page extension pickers (newSessionSelectors, rendered between
  // Workspace×Backend) and the pre-creation preparer pipeline (newSessionPreparers,
  // awaited in order inside ensureNewSession when the first message is sent — worktree
  // creation/checkout and every other write happens at that moment; the selection phase
  // has zero side effects).
  const hasNewSessionSelectors = useExtSlotItems("newSessionSelectors").some(hasExtRender);
  // Workspace selector takeover (newSessionWorkspacePicker): once an extension renders one, it
  // replaces the native <select> (which stays the fallback: unregistered/older hosts are
  // unchanged). The list itself, the hidden-workspace filter and the footer actions then live
  // in the extension (session-manager shares the sidebar's projects menu); the target is
  // staged through the "pi-web.newSession" service, exactly like the native selector.
  const hasNewSessionWorkspacePicker = useExtSlotItems("newSessionWorkspacePicker").some(hasExtRender);
  const newSessionPreparers: NewSessionPreparer[] = useExtSlotItems("newSessionPreparers")
    .filter((it) => typeof it.meta?.prepare === "function")
    .map((it) => ({ id: it.id, prepare: it.meta!.prepare as NewSessionPreparer["prepare"] }));
  // New-session welcome-page widget zones (newSessionWidgets, top/bottom render points)
  // + the customize-panel toggle. The Zone consumes slots and preferences itself
  // (lib/new-session-widgets.ts); this only holds panel visibility.
  const [nswCustomizeOpen, setNswCustomizeOpen] = useState(false);
  const backendWorkspace = newSessionWorkspace ?? newSessionCwd ?? null;
  const [sessionBackend, setSessionBackend] = useState<string | null>(() =>
    initialNewSessionBackend !== undefined && initialNewSessionBackend !== null
      ? initialNewSessionBackend
      : getWorkspaceBackend(backendWorkspace),
  );
  // The workspace can also move without remounting this window (the sidebar syncs
  // the active project in place): follow it with that workspace's own memory
  // instead of carrying the previous workspace's pick over.
  const backendWorkspaceRef = useRef(backendWorkspace);
  useEffect(() => {
    if (backendWorkspaceRef.current === backendWorkspace) return;
    backendWorkspaceRef.current = backendWorkspace;
    setSessionBackend(getWorkspaceBackend(backendWorkspace));
  }, [backendWorkspace]);
  // New-session backend catalog + detach support (shared with the draft-pad options bar).
  // Fall back to local pi when the remembered backend no longer exists or is unavailable
  // (extension uninstalled/renamed, or its CLI is missing — creating would fail at send time).
  const handleBackendProvidersLoaded = useCallback((providers: Array<{ type: string; available?: boolean }>) => {
    setSessionBackend((cur) => (cur && providers.some((p) => p.type === cur && p.available !== false) ? cur : null));
  }, []);
  const {
    backendOptions,
    detachSupport,
    backendRescanable,
    backendsRescanning,
    backendRescanNote,
    backendCliChecks,
    rescanBackends,
    checkBackendClis,
    openAgentManager,
  } = useNewSessionBackends({ enabled: session === null && newSessionCwd != null, onProvidersLoaded: handleBackendProvidersLoaded });
  const completionNotificationsEnabled = !isHiddenRelation(session?.relation);

  // A page load puts the caret in the main composer once it renders, as pi's TUI editor has
  // the keys from the start (#1973). Once per page: a session opened later from the sidebar
  // leaves focus where it was, and a new session focuses its own composer (#1313). Not on a
  // phone or tablet, whose keyboard would cover the page, nor over focus already moved.
  useEffect(() => {
    if (panel || composerFocusedOnPageLoad || !chatInputRef?.current) return;
    composerFocusedOnPageLoad = true;
    if (isMobile || window.matchMedia?.("(pointer: coarse)").matches) return;
    requestAnimationFrame(() => {
      const active = document.activeElement;
      if (active && active !== document.body) return;
      chatInputRef.current?.focus();
    });
  });

  // Wrap onAgentEnd to play the completion sound. This is more reliable than
  // wrapping handleAgentEventRef because useAgentSession overwrites that ref
  // on every render (it syncs the latest callback), which would blow away an
  // externally-installed wrapper after the first re-render.
  const playDoneSoundRef = useRef(playDoneSound);
  playDoneSoundRef.current = playDoneSound;
  const soundEnabledRef = useRef(soundEnabled);
  soundEnabledRef.current = soundEnabled;
  const extensionDialogShownRef = useRef(false);
  const wrappedOnAgentEnd = useCallback((end: AgentEndInfo) => {
    // A run someone stopped did not finish anything, and one whose subagents still work did not finish the task.
    if (completionNotificationsEnabled && soundEnabledRef.current && !end.aborted && !end.subagentsActive) {
      // Another page showing this session got the same agent_end (#1688).
      const sid = sessionIdRef.current ?? session?.id;
      if (!sid || claimDoneChime([sid], Date.now() - DONE_CHIME_SAME_EVENT_MS)) playDoneSoundRef.current();
    }
    onAgentEnd?.(end);
  // sessionIdRef is useAgentSession's ref, declared below: a dependency would read it before then.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [completionNotificationsEnabled, onAgentEnd, session?.id]);

  // Stabilize the onEditContent reference so React.memo keeps history messages from re-rendering
  const handleEditContent = useCallback((message: UserMessage) => {
    chatInputRef?.current?.replaceMessage(message);
  }, [chatInputRef]);

  // "问 AI" on an error/warning notice: prefill the composer with a prompt that
  // quotes the notice verbatim — these UI-only notices never reach the model
  // (extension_ui_request notify goes to the page, not the conversation), so the
  // quoted text is the AI's only window into what the user is asking about.
  // Prefill only, never auto-send; a non-empty composer gets the prompt appended
  // so an in-progress draft survives.
  const askAiAboutNotice = useCallback((message: string) => {
    const prefill = t("chat.noticeAskAiPrompt", { message });
    const input = chatInputRef?.current;
    if (!input) return;
    if (input.hasInput()) {
      input.appendText(prefill);
    } else {
      input.setText(prefill);
    }
    input.focus();
  }, [chatInputRef, t]);

  // Spacer heights measured/derived below (bottom composer + prompt anchor).
  // Reflected up-front so they can be passed into useAgentSession for
  // step-follow geometry.
  const [bottomComposerHeight, setBottomComposerHeight] = useState(0);
  const bottomComposerHeightRef = useRef(0);
  const promptAnchorSpacerHeightRef = useRef(0); // Always 0: step-follow is fully owned by smartFollowStep
  // Bottom "step eye-room" bottomEyeRoom: derived during render (see the scrollViewportH declaration), no longer effect+state.
  const initialScrollPositionRef = useRef(searchTarget ? null : initialScrollPosition ?? null);
  const [pendingScrollRestore, setPendingScrollRestore] = useState<Extract<ChatScrollPosition, { atBottom: false }> | null>(() => {
    const position = initialScrollPositionRef.current;
    return position && !position.atBottom ? position : null;
  });
  const [restoreAnchorReady, setRestoreAnchorReady] = useState(false);
  // The page's toolbar reads this chat through one feed (lib/chat-toolbar-feed.ts): the session
  // hook's reports go into it, and AppShell subscribes to it. The fork's shell keeps the granular
  // callbacks, so each shim fills the feed AND forwards through granularRef (always the latest
  // props — the shim identity itself is stable).
  const [toolbarFeed] = useState(createChatToolbarFeed);
  const granularReportsRef = useRef({
    onBranchDataChange: undefined as Props["onBranchDataChange"],
    onSystemPromptChange: undefined as Props["onSystemPromptChange"],
    onSystemToolsChange: undefined as Props["onSystemToolsChange"],
    onSystemInfoLoaderChange: undefined as Props["onSystemInfoLoaderChange"],
    onDebugSnapshotReaderChange: undefined as Props["onDebugSnapshotReaderChange"],
  });
  granularReportsRef.current = { onBranchDataChange, onSystemPromptChange, onSystemToolsChange, onSystemInfoLoaderChange, onDebugSnapshotReaderChange };
  const [toolbarReports] = useState(() => ({
    onBranchDataChange: (tree: SessionTreeNode[], activeLeafId: string | null, onLeafChange: (leafId: string | null) => void, locked: boolean, labels: EntryLabels | undefined) => {
      toolbarFeed.setActions({ changeLeaf: onLeafChange });
      toolbarFeed.set({ branchTree: tree, branchActiveLeafId: activeLeafId, branchSwitchLocked: locked, branchLabels: labels });
      granularReportsRef.current.onBranchDataChange?.(tree, activeLeafId, onLeafChange, locked);
    },
    onSystemPromptChange: (prompt: string | null) => {
      toolbarFeed.set({ systemPrompt: prompt });
      granularReportsRef.current.onSystemPromptChange?.(prompt);
    },
    onSystemToolsChange: (tools: ToolEntry[] | null) => {
      toolbarFeed.set({ systemTools: tools });
      granularReportsRef.current.onSystemToolsChange?.(tools);
    },
    onSystemInfoLoaderChange: (loader: (() => Promise<void>) | null) => {
      toolbarFeed.setActions({ loadSystemInfo: loader ?? undefined });
      granularReportsRef.current.onSystemInfoLoaderChange?.(loader);
    },
    onDebugSnapshotReaderChange: (reader: (() => DebugClientSession) | null) => {
      toolbarFeed.setActions({ readDebugSnapshot: reader ?? undefined });
      granularReportsRef.current.onDebugSnapshotReaderChange?.(reader);
    },
  }));
  useEffect(() => {
    if (!onToolbarFeed) return;
    onToolbarFeed(toolbarFeed);
    return () => onToolbarFeed(null);
  }, [toolbarFeed, onToolbarFeed]);

  const {
    data: sessionData,
    loading, error, messages, activeToolResults, toolClocks, entryIds, messageKeys, liveUserEntryIds, historyCursor, hasEarlierMessages, earlierTurnCount, streamState,
    agentRunning, settling, bashRunning, pendingBash, aborting, modelNames, modelList, modelsListed, modelError, missingCwd, canForkMissingCwd, showReconnectNotice, modelScopeWarnings, isModelScopeActive, allModelList, modelThinkingLevels, modelThinkingLevelMaps, toolPreset, thinkingLevel,
    modelsRefreshing, modelsRefreshable, refreshModels,
    followPaused,
    retryInfo, contextUsage, forkingEntryId,
    isCompacting, compactError, compactResult, compactQueued, cancelCompactQueue, modelSwitchPending, displayModel: displayModelValue, sessionStats, modelSwitching,
    slashCommands, slashCommandsLoading, queuedMessages, sessionTasks,
    pendingRecovery, recoveryIsImport, resolveRecovery, exportQueueData, importQueueData, stageImport, moveQueuedMessage, convertQueuedMessage, recallQueuedMessage, requeueAt, removeQueuedMessage, queueTrash, restoreQueueItem, purgeQueueTrash, trashComposerInput, restoreComposerTrash,
    notices, extensionDialog, waitingExtensionDialogCount, waitingCustomUis, longLivedCustomUis, extensionStatuses, extensionWidgets, extensionFooter, extensionHeader, respondToExtensionUi, sendExtensionCustomInput, resizeExtensionCustomUi, resizeExtensionFooter, setNoticePaused, dismissNotice, awaitsAnswer,
    interactionRequest, providerHeadersRequest,
    webCardWaits, webCardSources, webCardFallbacks, webCardsRevision, answerWebCard, messageWebCard, fallBackWebCard, commandSessionId,
    sessionAlive,
    switchPermissionMode, permissionMode, permissionModes, sessionCapabilities, backendSource, backendUsage, refreshBackendUsage,
    sessionRequest, respondToSessionRequest, awaitingUserInput,
    isAutoModelSelection,
    isAutoThinkingSelection,
    defaultModel,
    savedDefaultThinkingLevel,
    agentPhase,
    runStartedAtRef,
    lastAgentActivityRef,
    isNew,
    sessionIdRef, messagesEndRef, scrollContainerRef, userScrolledAwayRef,
    lastUserMsgRef,
    editEntryId, cancelEdit,
    showScrollToBottom,
    handleSend, handleRetry, handleAbort, handleRestartStuckSession, startSideChat, handleFork, forkSessionCopy, forkIntoCwd, handleNavigate: handleNavigateLive, handleEditFromStartSend, handleModelChange,
    handleCompact, handleSteer, handleFollowUp, handlePromptWithStreamingBehavior, handleAbortCompaction,
    dismissCompactError,
    refreshSessionStats,
    handleSetDefaultModel, handleSetDefaultThinkingLevel,
    handleRecallQueue, handleContinueQueue,
    handleBuiltinSlashCommand,
    handleToolPresetChange, handleThinkingLevelChange, loadSlashCommands, requestArgumentCompletions, loadAllModels, loadModels, scrollToBottom,
    loadContext, activeLeafId, scrollToMessage, reloadCurrentSession, retrySessionLoad, addNotice, setUserScrolledAway,
  } = useAgentSession({
    session, sessionRunning, newSessionCwd, projectKey, newSessionBackend: sessionBackend,
    newSessionDetach: detachNewSession, newSessionDelayedSend: delayedSend, onNewSessionDelayedConsumed: () => setDelayedSend(null), onNewSessionDelayedScheduled: (info) => setDelayedSendScheduled(info), newSessionPreparers, newSessionDraftKey, initialNewSessionChoices, onNewSessionChoicesChange, initialToolPreset: initialNewSessionToolPreset, onAgentEnd: wrappedOnAgentEnd, onToolEnd, onAttentionNeeded, onSessionCreated, onSessionForked, onForkInputNamed, onEditFromHereHandoff, onSessionIdCanonicalized, onSideSession,
    modelsRefreshKey, chatInputRef, onSessionStatsPanelOpen,
    onOpenSettings, t,
    // The five granular reports ride through toolbarReports: each shim fills the
    // upstream toolbar feed AND forwards to the fork prop (fresh via granularRef).
    ...toolbarReports,
    deferInitialScroll: Boolean(pendingScrollRestore),
    promptAnchorSpacerHeightRef,
    bottomComposerHeightRef,
  });
  const turnScroll = useMemo<Pick<TranscriptScroll, "scrollContainerRef" | "lastUserMsgRef" | "isReadingHistory" | "scrollToMessage">>(() => ({
    scrollContainerRef,
    lastUserMsgRef,
    isReadingHistory: () => Boolean(userScrolledAwayRef.current),
    scrollToMessage,
  }), [scrollContainerRef, lastUserMsgRef, userScrolledAwayRef, scrollToMessage]);
  /**
   * A jump the reader asked for (the minimap's): the live follow lets go of the tail as it
   * starts. Left to the scroll events, the first frame of a smooth scroll moves less than the
   * tail tolerance, and the next streamed output would pull the view back to the end.
   */
  const jumpTo = useCallback((top: number, behavior: ScrollBehavior) => {
    const container = scrollContainerRef.current;
    if (!container) return;
    setUserScrolledAway(!isScrollAtTail(top, container.clientHeight, container.scrollHeight));
    container.scrollTo({ top: Math.max(0, top), behavior });
  }, [scrollContainerRef, setUserScrolledAway]);
  // The draft pad snapshots these with the parked draft; report only on the fresh composer.
  useEffect(() => {
    if (!isNew) return;
    onNewSessionOptionsChange?.({ backend: sessionBackend, toolPreset, permissionMode: permissionMode ?? null, detach: detachNewSession });
  }, [isNew, sessionBackend, toolPreset, permissionMode, detachNewSession, onNewSessionOptionsChange]);
  // The pad's options line follows whatever chat is on screen: report the live values
  // (primitives in the deps; the snapshot object is rebuilt every render).
  // Backend: an existing session reports the backend it actually runs on
  // (backendSource, e.g. "aiti-pi-agent/spawn"), so the draft pad inherits it;
  // sessionBackend is the fresh composer's remembered pick and only describes
  // the *next* new session, never the one being read.
  const chatModelProvider = displayModelValue?.provider ?? null;
  const chatModelId = displayModelValue?.modelId ?? null;
  const chatOptionsReportRef = useRef(onChatOptionsChange);
  chatOptionsReportRef.current = onChatOptionsChange;
  const liveBackend = isNew ? sessionBackend : (backendSource ?? null);
  useEffect(() => {
    const report = chatOptionsReportRef.current;
    if (!report) return;
    report({
      model: chatModelProvider && chatModelId
        ? { provider: chatModelProvider, modelId: chatModelId, label: modelNames[`${chatModelProvider}/${chatModelId}`] ?? chatModelId }
        : null,
      thinkingLevel: thinkingLevel ?? null,
      permissionMode: permissionMode ?? null,
      backend: liveBackend,
      agentLabel: liveBackend,
      toolPreset,
    });
  }, [chatModelProvider, chatModelId, modelNames, thinkingLevel, permissionMode, liveBackend, toolPreset]);
  const reloadModels = useCallback(() => { void loadModels(); }, [loadModels]);
  // Message-image gallery: flatten the loaded transcript once per messages/entryIds change.
  // The getter stays referentially stable, so streaming transcript updates never re-render
  // image buttons just to hand them the latest list (it is read on click, not on render).
  const galleryList = useMemo<readonly GalleryImage[]>(() => collectMessageImages(messages, entryIds), [messages, entryIds]);
  const galleryRef = useRef<readonly GalleryImage[]>(galleryList);
  galleryRef.current = galleryList;
  const getGalleryImages = useCallback(() => galleryRef.current, []);
  // An extension's dialog, panel or claimed web card waits on the person. In pi's TUI it holds the
  // keys meanwhile, so Esc is its own (cancel, or a long-lived component's own use) and never
  // reaches the editor's interrupt. Esc outside it here stops nothing; Stop still does.
  // A long-lived UI opens in a right-panel tab beside the main chat; a panel chat has no
  // panel of its own, so it shows them in the floating extension panel after the waiting ones.
  const floatingCustomUis = useMemo(
    () => panel ? [...waitingCustomUis, ...longLivedCustomUis] : waitingCustomUis,
    [panel, waitingCustomUis, longLivedCustomUis],
  );
  const extensionCustomUi = floatingCustomUis[0] ?? null;
  const waitingExtensionCustomUiCount = Math.max(0, floatingCustomUis.length - 1);
  const customUiHandlersRef = useRef({ input: sendExtensionCustomInput, answer: answerWebCard, message: messageWebCard, fallBack: fallBackWebCard });
  customUiHandlersRef.current = { input: sendExtensionCustomInput, answer: answerWebCard, message: messageWebCard, fallBack: fallBackWebCard };
  const [longLivedUiFeed] = useState(() => createLongLivedUiFeed({
    input: (request, data) => customUiHandlersRef.current.input(request, data),
    answer: (requestId, value) => customUiHandlersRef.current.answer(requestId, value),
    message: (requestId, message) => customUiHandlersRef.current.message(requestId, message),
    fallBack: (requestId) => customUiHandlersRef.current.fallBack(requestId),
  }));
  useEffect(() => {
    if (!panel) longLivedUiFeed.set(longLivedCustomUis);
  }, [panel, longLivedUiFeed, longLivedCustomUis]);
  useEffect(() => {
    if (!panel) longLivedUiFeed.setCards({ sessionId: commandSessionId, fallbacks: webCardFallbacks });
  }, [panel, longLivedUiFeed, commandSessionId, webCardFallbacks]);
  useEffect(() => {
    if (panel || !onLongLivedUiFeed) return;
    onLongLivedUiFeed(longLivedUiFeed);
    return () => onLongLivedUiFeed(null);
  }, [panel, longLivedUiFeed, onLongLivedUiFeed]);
  const extensionUiWaiting = Boolean(extensionDialog || extensionCustomUi || webCardWaits.size > 0);
  /** The agent is parked on a person (approval card, extension dialog, session request): the quiet hint would be wrong. */
  const agentAwaitingUser = extensionUiWaiting
    || Boolean(interactionRequest || providerHeadersRequest || sessionRequest);

  // FX rates: only subscribe/fetch when the floating bar actually has a USD cost to show (/api/fx is pulled on demand).
  useMoneySynced((backendUsage?.costUsd ?? 0) > 0);

  // ── Stop pending state: immediate feedback on click (zcode session/stop once took up
  // to 23s; the backend is now fire-and-forget). "Stopping" is owned by useAgentSession
  // and auto-resets when the current turn settles (agent_end / full settle / bash stop).
  // Deliberately NOT tied to agentRunning: after an abort, a queued follow-up turn
  // re-sets running immediately (stop only halts the current message; the queue moves
  // on), so waiting for "fully idle" to reset would leave "stopping" stuck forever
  // (observed 2026-09). ──
  const handleAbortRequest = useCallback(() => {
    void handleAbort(); // handleAbort already sets aborting=true internally and swallows+logs errors; it does not throw
  }, [handleAbort]);

  // ── Capability-aware control gating ──────────────────────────────────────
  // Backend sessions hide unsupported features per capabilities; local sessions
  // (no capabilities) pass everything through.
  const sessionCap = useCallback(<K extends string>(k: K, fallback = true): boolean =>
    sessionCapabilities ? (sessionCapabilities[k] ?? false) : fallback,
  [sessionCapabilities]);

  /**
   * Model Gateway posture (plan D3+): "rpc" = the backend forwards the model per
   * request, so switching to/from a pi model is a hot switch; "env-restart" = the
   * gateway env is process-scoped → the composer tells the user to restart the
   * session for the switch to take effect.
   */
  const gatewayPosture = (sessionCapabilities as { gateway?: "none" | "env-restart" | "rpc" } | null)?.gateway ?? "none";
  const gatewayRestartHint = gatewayPosture === "env-restart";

  // ── E11: cold message actions ───────────────────────────────────────────────
  // A cold `ext-N` id is a projection, not a backend id. When the session is
  // dormant, actions first start it, re-read history and remap the id (turn
  // ordinal + role + content hash) before delegating to the real action.
  const coldVeilRef = useRef(false);
  const coldStarterRef = useRef<(seed?: string) => Promise<boolean>>(async () => false);
  const coldViewRef = useRef<ColdMessageView>({ entryIds: [], messages: [] });
  useEffect(() => {
    coldViewRef.current = { entryIds, messages: messages as ColdMessageView["messages"] };
  }, [entryIds, messages]);
  const pendingColdActionRef = useRef<{ entryId: string; apply: ColdAction; resolve: (ok: boolean) => void } | null>(null);
  const runColdAction = useCallback((entryId: string | undefined, apply: ColdAction): Promise<boolean> => {
    if (!entryId) return Promise.resolve(false);
    if (!coldVeilRef.current) return Promise.resolve(apply(entryId) === true);
    return new Promise<boolean>((resolve) => {
      pendingColdActionRef.current = { entryId, apply, resolve };
      void (async () => {
        const started = await coldStarterRef.current();
        if (!started) { pendingColdActionRef.current?.resolve(false); pendingColdActionRef.current = null; return; }
        const before = coldViewRef.current;
        await reloadCurrentSession();
        await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())));
        const after = coldViewRef.current;
        const pending = pendingColdActionRef.current;
        pendingColdActionRef.current = null;
        if (!pending) return;
        const mapped = remapColdEntryId(pending.entryId, before, after);
        if (!mapped) {
          addNotice({ type: "warning", message: "History changed — please select the message again" });
          pending.resolve(false);
          return;
        }
        const outcome = await pending.apply(mapped);
        if (mapped !== pending.entryId) addNotice({ type: "info", message: "History updated — action applied at the latest position" });
        pending.resolve(outcome === true);
      })();
    });
  }, [reloadCurrentSession, addNotice]);
  const handleNavigate = useCallback((entryId: string) => runColdAction(entryId, (mapped) => handleNavigateLive(mapped)), [runColdAction, handleNavigateLive]);

  // The new session starts with the forked message in its composer, ready to send again or change.
  const forkFromMessageInner = useCallback((entryId: string, message: UserMessage) => {
    void handleFork(entryId, { value: getUserMessageText(message), images: getUserMessageDraftImages(message) });
  }, [handleFork]);
  const forkFromMessage = useCallback((entryId: string, message: UserMessage) => {
    void runColdAction(entryId, (mapped) => forkFromMessageInner(mapped, message));
  }, [runColdAction, forkFromMessageInner]);

  /**
   * Composer Fork: copy this session's branch on disk (forkSessionCopy() — no runtime is
   * started or woken on the source, so an idle or subprocess-hosted session forks fine),
   * then switch to the copy and send the draft there. The draft is consumed by the copy,
   * so the source's draft slots are cleared; the handoff pipe sends it once the new
   * session has loaded (a switch with no handoff wiring keeps the draft instead).
   */
  const handleForkNew = useCallback(async (message: string, images?: AttachedImage[]): Promise<boolean> => {
    const created = await forkSessionCopy();
    if (!created) return false;
    if (!onForkHandoff) {
      // A future caller without the handoff pipe still gets the draft on the copy.
      setDraft(created.sessionId, { value: message, images: images ?? [] });
      onSessionForked?.(created.sessionId, created.session);
      return false;
    }
    // The copy's row carries its origin: clearing through it cannot hit another
    // session's draft slots when the selection moved under the click.
    const sourceId = created.session.parentSessionId ?? session?.id;
    if (sourceId) getDraftApi()?.clearAllDrafts(sourceId);
    onForkHandoff({ sessionId: created.sessionId, message, images, session: created.session });
    return true;
  }, [forkSessionCopy, onForkHandoff, onSessionForked, session?.id]);

  // While this session's run is under way its chime may come with the phone
  // locked, where a suspended context cannot start again (#1157).
  useEffect(() => {
    if (!agentRunning || !holdAudio) return;
    return holdAudio();
  }, [agentRunning, holdAudio]);
  // The folder picker of the missing-folder banner's Fork, and its refusal.
  const [forkPickerOpen, setForkPickerOpen] = useState(false);
  const [forkPickerBusy, setForkPickerBusy] = useState(false);
  const [forkPickerError, setForkPickerError] = useState<string | null>(null);
  const openForkPicker = useCallback(() => {
    setForkPickerError(null);
    setForkPickerOpen(true);
  }, []);
  const handleForkPick = useCallback(async (cwd: string) => {
    setForkPickerError(null);
    setForkPickerBusy(true);
    const error = await forkIntoCwd(cwd);
    setForkPickerBusy(false);
    if (error) setForkPickerError(error);
    else setForkPickerOpen(false);
  }, [forkIntoCwd]);

  // Expose the queue-export resolver to the parent (AppShell export dialog).
  useEffect(() => {
    onExportQueue?.(exportQueueData);
  }, [onExportQueue, exportQueueData]);

  // Register the stats refresher (AppShell pulls fresh stats when the session
  // panel opens — idle sessions have no live state to read contextUsage from).
  useEffect(() => {
    onSessionStatsRefresherRegister?.(() => { void refreshSessionStats(); });
    return () => onSessionStatsRefresherRegister?.(null);
  }, [onSessionStatsRefresherRegister, refreshSessionStats]);

  // Register the backend-usage refresher (§4-A7): AppShell exposes it as the
  // pi-web.session client service; the provider-usage panel's refresh button
  // fires both the overview refresh and this backend-usage re-fetch.
  useEffect(() => {
    onBackendUsageRefresherRegister?.(refreshBackendUsage);
    return () => onBackendUsageRefresherRegister?.(null);
  }, [onBackendUsageRefresherRegister, refreshBackendUsage]);

  // Compaction control registration: mirrored after the onSessionStatsRefresherRegister
  // precedent, registered back to AppShell (session-info panel button); state tracks
  // isCompacting / compactQueued live.
  const compactControls = useMemo(() => ({
    compact: session || isNew
      ? (sessionCap("compact") ? handleCompact : undefined)
      : undefined,
    abort: handleAbortCompaction,
    cancelQueue: cancelCompactQueue,
    isCompacting,
    compactQueued,
  }), [session, isNew, sessionCap, handleCompact, handleAbortCompaction, cancelCompactQueue, isCompacting, compactQueued]);
  useEffect(() => {
    onCompactControlsRegister?.(compactControls);
    return () => onCompactControlsRegister?.(null);
  }, [onCompactControlsRegister, compactControls]);
  const sessionBusy = agentRunning || bashRunning;
  // The "stopping" state reset now lives in useAgentSession (reset at agent_end /
  // settle / bash completion), see handleAbort and the settlement points — this no
  // longer depends on sessionBusy (it stays true while queued turns continue).

  // ── Manual refresh for stopped sessions (2026-09-15): a quiet "refresh" entry at the
  // very bottom of the message flow. Scenario: the session is stopped but may have been
  // advanced externally (zcode desktop/CLI continuing the same session outside this
  // app; the reused handle holds a stale in-memory history) — one click re-pulls
  // messages and re-aligns state with the source. ──
  const [refreshing, setRefreshing] = useState(false);
  const handleManualRefresh = useCallback(() => {
    if (refreshing) return;
    setRefreshing(true);
    void reloadCurrentSession().finally(() => setRefreshing(false));
  }, [refreshing, reloadCurrentSession]);
  // The composer's Side chat button: its draft goes back on a refusal, as a failed send's does.
  const askInSideChat = useCallback(async (message: string) => {
    let refusal: string | null;
    try {
      refusal = await startSideChat(message);
    } catch (error) {
      refusal = errorMessage(error);
    }
    if (!refusal) return;
    chatInputRef?.current?.restoreSubmission(message);
    addNotice({ type: "error", message: refusal });
  }, [addNotice, chatInputRef, startSideChat]);

  const initialPromptSentRef = useRef(false);
  useEffect(() => {
    if (loading || error || initialPromptSentRef.current) return;
    // An image-only handoff (the composer's Fork on a draft holding pictures but no
    // text) is still a message: the send path accepts it, so must this gate.
    if (!shouldDeliverInitialPrompt(initialPrompt, initialPromptImages)) return;
    initialPromptSentRef.current = true;
    // The parked draft was restored into the composer as the failed-send fallback;
    // this direct send bypasses ChatInput's own post-submit clear, so clear it here
    // first (a refused or queued send restores the submission itself).
    chatInputRef?.current?.clearInput?.();
    onInitialPromptConsumed?.();
    void handleSend(initialPrompt ?? "", initialPromptImages);
  }, [initialPrompt, initialPromptImages, loading, error, handleSend, onInitialPromptConsumed, chatInputRef]);

  // ── "Edit from here" pending-send marker (frontend-only, takes effect on send) ────────
  // Click: prefill the composer + highlight the message + button becomes "cancel";
  // nothing moves in place, no backend operations.
  // Cancel / navigate away / refresh: auto-restore (state dies with unmount; suppressDraft
  // guarantees nothing lands in the draft).
  // Send: handleSendWrapped first navigates back (navigate_tree; first message → rebuild
  // from root), then sends normally.
  const [editFromHerePending, setEditFromHerePending] = useState<{
    entryId: string;
    /** Rewind target: normally the previous assistant entryId; for the first message, the message's own entryId */
    targetId: string;
    /** Leaf loaded after rewinding (null for the first message) */
    leafId: string | null;
  } | null>(null);
  const editFromHerePendingRef = useRef(editFromHerePending);
  editFromHerePendingRef.current = editFromHerePending;

  // Branch navigation (BranchNavigator/context links) moves the view → the pending
  // "edit from here" marker is invalidated and auto-cancelled (otherwise sending would
  // force a rewind to the marked position, overriding the branch the user just navigated to).
  // The send path is unaffected: handleSendWrapped clears pending before rewinding;
  // setState(null) here is idempotent.
  useEffect(() => {
    setEditFromHerePending(null);
  }, [activeLeafId]);

  // Marking (clicking "edit from here"): don't overwrite when the composer has text and no
  // marker exists (same contract as replaceMessage's canRestore); with an existing marker,
  // clear the old prefill first then mark the new one (leftover text from the previous
  // target would make replaceMessage silently fail).
  // Pre-gate (AI-change handling): edit-from-here = rewind to that branch point and resend →
  // an extension (e.g. the git-history extension's three revert options) first lets the user
  // decide whether to roll back file changes in that range; cancelling aborts the marking
  // (forking a new session doesn't touch the original one, so the gate doesn't apply).
  const handleEditFromHereMark = useCallback(async (entryId: string, message: UserMessage, branchPointId: string | null) => {
    // E11: start + re-read + remap a cold ext-N before any branch action.
    if (coldVeilRef.current) {
      let mapped: string | null = null;
      const ok = await runColdAction(entryId, (id) => { mapped = id; return true; });
      if (!ok || !mapped) return;
      entryId = mapped;
    }
    // The quiet pre-check runs before the gate: with composer text and no marker we would
    // silently abort anyway — popping the revert gate first would waste the user's answer.
    const hasPending = editFromHerePendingRef.current != null;
    if (!hasPending && chatInputRef?.current?.hasInput?.()) return;
    const sid = sessionIdRef.current;
    if (sid) {
      // The cut-turn set = the edited message M plus every later user message entryId
      // (in session order) — the extension uses it to scope the rollback range precisely
      // (including the edited turn), not just ops after the entryId.
      // Find M's position in entryIds, then collect the role==="user" entryIds after it.
      const cutUserEntryIds: string[] = [];
      const mi = entryIds.indexOf(entryId);
      if (mi >= 0) {
        for (let i = mi; i < messages.length; i++) {
          if (messages[i]?.role === "user" && entryIds[i]) cutUserEntryIds.push(entryIds[i]);
        }
      }
      const allowed = await runSessionForkGates({ sessionId: sid, entryId, position: "before", cutUserEntryIds });
      if (!allowed) return;
      // The revert gate is a non-modal overlay: the user may have typed while it was open — re-check to avoid clobbering a prefill (canRestore contract).
      if (!editFromHerePendingRef.current && chatInputRef?.current?.hasInput?.()) return;
    }
    if (hasPending) chatInputRef?.current?.clearInput?.();
    setEditFromHerePending({
      entryId,
      targetId: branchPointId ?? entryId,
      leafId: branchPointId,
    });
    handleEditContent(message);
  }, [chatInputRef, handleEditContent, sessionIdRef, messages, entryIds, runColdAction]);

  // Cancel: restore highlighting + clear the prefilled composer (clearInput also clears the draft)
  const handleCancelEditFromHere = useCallback(() => {
    setEditFromHerePending(null);
    chatInputRef?.current?.clearInput?.();
  }, [chatInputRef]);

  // ── Message context menu ──────────────────────────────────────────────────
  // One trigger shared by every message wrapper: the wrapper records which
  // message was pressed, the builder assembles items from this render's
  // handlers (the same ones the hover actions use, so the two never drift).
  const messageMenu = useContextMenu();
  const messageMenuTarget = useRef<{ message: AgentMessage; entryId?: string; forkEntryId?: string; branchPointId: string | null; element: HTMLElement } | null>(null);
  const buildMessageMenu = useCallback((): ContextMenuTriggerTarget | null => {
    const target = messageMenuTarget.current;
    if (!target) return null;
    const { message, entryId, forkEntryId, element } = target;
    const text = contextMenuText(message);
    const selection = currentSelectionText().trim();
    const sid = sessionIdRef.current ?? session?.id;
    const items: SidebarMenuItem[] = [];
    // The hover action row is the single source of message actions (the host's
    // copy / edit / fork and every extension's): the menu lists the same
    // buttons and presses them, so the two sets can never drift.
    const seen = new Set<string>();
    for (const button of Array.from(element.querySelectorAll<HTMLButtonElement>("[data-message-actions] button"))) {
      if (button.disabled) continue;
      const label = (button.getAttribute("aria-label") ?? button.title ?? button.textContent ?? "").trim().replace(/\s+/g, " ");
      if (!label || seen.has(label.toLowerCase())) continue;
      seen.add(label.toLowerCase());
      items.push({ type: "item", id: `hover-${items.length}`, label, onSelect: () => button.click() });
    }
    // Actions the hover row does not offer.
    if (selection) {
      items.push({ type: "item", id: "copy-selection", label: t("ctx.message.copySelection"), onSelect: () => { void copyText(selection); } });
    }
    // The hover row may already offer a quote action (under its own label).
    const hoverHasQuote = [...seen].some((label) => label.includes("quote"));
    if (chatInputRef?.current && (selection || text) && !hoverHasQuote) {
      items.push({
        type: "item",
        id: "quote",
        label: t("ctx.message.quote"),
        onSelect: () => chatInputRef.current?.insertQuote(buildQuotedSelection(selection || text)),
      });
    }
    if (message.role === "user" && onAskInNewChat && entryId && sid) {
      items.push({ type: "item", id: "ask-new-chat", label: t("ctx.message.askNewChat"), onSelect: () => { void onAskInNewChat(selection || text, sid, entryId); } });
    }
    // No hover row (a tool-only reply, the streaming tail): keep the basics.
    if (items.length === 0 && text) {
      items.push({ type: "item", id: "copy-message", label: t("ctx.message.copy"), onSelect: () => { void copyText(text); } });
    }
    if (items.length === 0) {
      const forkAt = forkEntryId ?? entryId;
      if (forkAt && !isNew && sessionCap("fork")) {
        items.push({
          type: "item",
          id: "fork",
          label: t("ctx.message.fork"),
          onSelect: () => {
            if (message.role === "user") forkFromMessage(forkAt, message);
            else void runColdAction(forkAt, (mapped) => { void handleFork(mapped, { value: "", images: [] }); return true; });
          },
        });
      }
    }
    if (items.length === 0) return null;
    return { items, opts: { ariaLabel: t("ctx.aria.message"), surface: "message", element } };
  }, [t, chatInputRef, sessionIdRef, session?.id, onAskInNewChat, isNew, sessionCap, forkFromMessage, runColdAction, handleFork]);
  // A touch long press always belongs to the browser: it starts text selection there,
  // and a menu popping up on top of it blocks the selection handles. Viewport width
  // cannot gate this — a zoomed-out or desktop-mode phone reports a wide CSS viewport,
  // which brought the interception back on real phones — so it is off unconditionally.
  // Mouse right-click and the keyboard still open the menu.
  const messageMenuTrigger = useContextMenuTrigger(messageMenu.open, buildMessageMenu, { touchLongPress: false });

  // Send: with a pending marker, rewind the session first (the point where it actually
  // takes effect), then send the edited message.
  // Bash commands (! prefix) don't trigger the rewind — the user just wants to run a
  // shell command; the marker stays for the next send.
  const handleSendWrapped = useCallback(async (message: string, images?: AttachedImage[], files?: AttachedFile[]) => {
    const pending = editFromHerePendingRef.current;
    if (pending) {
      if (message.trim().startsWith("!")) {
        await handleSend(message, images, files);
        return;
      }
      setEditFromHerePending(null);
      await handleEditFromStartSend(pending.targetId, pending.leafId, pending.entryId, message, images);
      return;
    }
    await handleSend(message, images, files);
  }, [handleEditFromStartSend, handleSend]);
  const [recoveryDismissed, setRecoveryDismissed] = useState(false);
  /** Stall hint: the dialog's open state and the "keep waiting" silence (the chip hides until it ends). */
  const [stallOpen, setStallOpen] = useState(false);
  const [stallSnoozedUntil, setStallSnoozedUntil] = useState(0);
  const runningCommand = useMemo(() => runningToolCommand(agentPhase, messages), [agentPhase, messages]);
  const stallPhaseText = useMemo(
    () => phaseLabel(agentPhase, t, isCompacting, (queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0)) ?? t("chat.runningCommand"),
    [agentPhase, t, isCompacting, queuedMessages],
  );
  const handleStallKeepWaiting = useCallback(() => {
    setStallSnoozedUntil(Date.now() + STALL_SNOOZE_MS);
    setStallOpen(false);
  }, []);
  const handleStallStopCommand = useCallback(async () => {
    const sid = sessionIdRef.current ?? session?.id ?? "";
    const command = runningCommand;
    if (!sid || !command) return { ok: false, error: t("chat.stallActionFailed") };
    const clock = toolClocks?.get(command.toolCallId);
    const elapsedMs = clock && "startedAt" in clock ? Math.max(0, performance.now() - clock.startedAt) : undefined;
    const outcome = await killRunningToolCommand(sid, {
      toolCallId: command.toolCallId,
      command: command.command ?? "",
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
    });
    if (outcome.ok) {
      addNotice({ type: "info", message: t("chat.stallStoppedCommand") });
      return { ok: true };
    }
    return { ok: false, error: t("chat.stallStopFailed", { error: outcome.message ?? outcome.reason }) };
  }, [addNotice, runningCommand, session?.id, sessionIdRef, t, toolClocks]);
  const handleStallStopRun = useCallback(async () => {
    await handleAbort();
    addNotice({ type: "info", message: t("chat.stallStoppedRun") });
    return { ok: true };
  }, [addNotice, handleAbort, t]);
  const handleStallRestart = useCallback(async () => {
    const outcome = await handleRestartStuckSession();
    if (outcome.ok) {
      addNotice({ type: "info", message: t("chat.stallRestarted") });
      return { ok: true };
    }
    return {
      ok: false,
      error: outcome.reason === "tui_bridge"
        ? t("chat.stallTuiOwned")
        : outcome.message
          ? t("chat.stallRestartFailed", { error: outcome.message })
          : t("chat.stallActionFailed"),
    };
  }, [addNotice, handleRestartStuckSession, t]);
  /** "Continue" button: appears once the AI has fully stopped (no streaming) — clicking
   *  quickly sends a "continue" message to keep the agent running.
   *  Visible only while the agent is idle (ChatInput renders it only in the non-streaming
   *  branch). When the queue still has undelivered messages (e.g. restored after a restart
   *  but never continued), the queue is delivered instead (runAgentContinue path);
   *  only an empty queue sends a plain "continue". */
  const handleContinue = useCallback(() => {
    const queued = (queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0);
    if (queued > 0) {
      void handleContinueQueue();
      return;
    }
    void handleSend(t("chat.continue"));
  }, [handleSend, handleContinueQueue, queuedMessages, t]);

  // Bottom "step eye-room": while the agent runs, pad the height
  // (ch-STEP_FOLLOW_TOP_OFFSET-composerH) so smartFollowStep's "pin the last message
  // bottom at STEP_FOLLOW_TOP_OFFSET" never exceeds maxScrollTop (lost when 19031a2
  // removed the spacer → steps got clamped flush to the bottom).
  // ch changes with the AI pane/window ⇒ tracked by ResizeObserver; the container may
  // mount late (empty session has no container on first paint) ⇒ the callback ref forwards
  // scrollContainerRef and bumps scReady so the RO re-attaches once the container appears.
  const [scReady, setScReady] = useState(0);
  const handleScrollBoxRef = useCallback((node: HTMLDivElement | null) => {
    scrollContainerRef.current = node;
    setScReady((n) => n + 1);
  }, [scrollContainerRef]);
  // The composer's PageUp and PageDown: a page of the transcript, less a few lines kept in view.
  const scrollTranscriptByPage = useCallback((direction: "up" | "down") => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const page = Math.max(1, container.clientHeight - 60);
    container.scrollTo({ top: container.scrollTop + (direction === "up" ? -page : page), behavior: "instant" });
  }, [scrollContainerRef]);
  const [scrollViewportH, setScrollViewportH] = useState(0);
  useLayoutEffect(() => {
    const sc = scrollContainerRef.current;
    if (!sc) return;
    const update = () => setScrollViewportH(sc.clientHeight);
    update();
    const ro = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    ro?.observe(sc);
    return () => ro?.disconnect();
  }, [scReady, scrollContainerRef]);
  // Bottom "step eye-room": while the agent runs, pad the height
  // (ch-STEP_FOLLOW_TOP_OFFSET-composerH) so smartFollowStep's "pin the last message
  // bottom at STEP_FOLLOW_TOP_OFFSET" never exceeds maxScrollTop (lost when 19031a2
  // removed the spacer → steps got clamped flush to the bottom).
  // Must be derived during render (effect+state will not do): handleSend optimistically
  // sets agentRunning + appends the user message in the same commit, and the send jump
  // (scrollUserMsgToTop) reads maxScrollTop in that commit's layout phase. If the padding
  // lands one beat late (the old effect version), maxScrollTop excludes the padding →
  // target clamps to the current position = no-op, the new message stays below the
  // viewport and later steps are suppressed by the 2s press guard → "nothing moves after
  // sending" (the root cause of step-follow breaking). The derived value lands in the
  // same commit as agentRunning, so the jump naturally sees a maxScrollTop that includes
  // the padding.
  // Loop guard: the padding does not change the flex-fixed clientHeight (the RO reads
  // it; unchanged value → setState bails).
  // A pending request (interaction card, blocking dialog, custom UI panel) waits on the
  // person: no output is arriving to step-follow, and the eye-room padding would only scroll
  // the transcript they need to read out of sight.
  const bottomEyeRoom = agentRunning && !awaitingUserInput
    ? Math.max(0, scrollViewportH - STEP_FOLLOW_TOP_OFFSET - bottomComposerHeight)
    : 0;

  /** Draft storage key for the active session (matches ChatInput's draftKey).
   *  New sessions MUST use newSessionDraftKey (which contains a unique per-creation
   *  draftId) instead of `new:<cwd>`: a shared cwd-level key would silently restore the
   *  previous new-session leftovers (even a single @) into every subsequent new session,
   *  and promoteNewSession's rekey would never line up. */
  const draftKey = session?.id ?? newSessionDraftKey ?? undefined;

  // Draft cluster moved out (defork P2): draft scanning/silent restore/dialog composition
  // are all taken over by the draft-keeper extension via the composer contract; core no
  // longer owns a draft store and only handles server-side queue recovery + ext routing.
  // Recovery items = server queue recovery + draft items from the extension provider
  // (the keeper).
  const extRecoveryItems = useRecoveryProviderItems() as PendingRecoveryItem[];
  const recoveryItems = [
    ...pendingRecovery,
    ...extRecoveryItems,
  ];

  // Recovery dialog resolution: ext: prefixed items route back to their provider
  // (the keeper decides restore/queue/discard itself); server items go through
  // resolveRecovery; continueRun triggers handleContinueQueue for pure-draft items.
  const handleResolveRecovery = useCallback(async (
    keep: string[],
    discard: string[],
    continueRun: boolean,
  ): Promise<PendingRecoveryItem[]> => {
    const extKept = keep.filter((id) => id.startsWith("ext:")).length;
    const routed = routeRecoveryResolve(keep, discard);
    const serverKeep = routed.kept;
    const serverDiscard = routed.discarded;
    if (serverKeep.length === 0 && serverDiscard.length === 0) {
      if (continueRun && extKept > 0) void handleContinueQueue();
      return pendingRecovery;
    }
    return resolveRecovery(serverKeep, serverDiscard, continueRun && serverKeep.length > 0);
  }, [pendingRecovery, resolveRecovery, handleContinueQueue]);

  // Reset dismissal whenever the session or its pending list changes identity.
  useEffect(() => {
    setRecoveryDismissed(false);
  }, [session?.id]);

  // After recovery/import resolution (pendingRecovery drops to zero), expand
  // the queue panel so the restored messages are visible immediately instead
  // of being hidden behind the auto-collapse threshold.
  const prevRecoveryCountRef = useRef(recoveryItems.length);
  useEffect(() => {
    if (recoveryItems.length === 0 && prevRecoveryCountRef.current > 0) {
      chatInputRef?.current?.expandQueue();
    }
    prevRecoveryCountRef.current = recoveryItems.length;
  }, [recoveryItems.length, chatInputRef]);

  // One sound when a dialog appears with none on screen. A dialog queued behind
  // another one surfaces the moment the user answers that one, so it stays quiet.
  useEffect(() => {
    const surfaced = Boolean(extensionDialog) && !extensionDialogShownRef.current;
    extensionDialogShownRef.current = Boolean(extensionDialog);
    if (!completionNotificationsEnabled || !surfaced) return;
    playDoneSoundRef.current();
  }, [completionNotificationsEnabled, extensionDialog]);

  // Register the abort handler for the global Esc shortcut. An extension dialog,
  // panel or claimed web card keeps the keys meanwhile: Esc never reaches the
  // editor's interrupt then (Stop still works).
  useEffect(() => {
    if (panel) return;
    registerAbortHandler(sessionBusy && !extensionUiWaiting ? handleAbortRequest : null);
    // The shortcut registry's `when` clauses read these: `agentRunning` scopes a
    // binding (e.g. an extension's "interrupt" key) to a live run, and
    // `extensionUiWaiting` marks the moments the keyboard belongs to an
    // extension dialog. `core.agent.stop` itself keeps its handler-based guard —
    // the two say the same thing, and the handler cannot lag a render behind.
    setContextValue("agentRunning", sessionBusy);
    setContextValue("extensionUiWaiting", extensionUiWaiting);
    return () => {
      setContextValue("agentRunning", undefined);
      setContextValue("extensionUiWaiting", undefined);
    };
  }, [panel, sessionBusy, extensionUiWaiting, handleAbortRequest]);

  // --- Scroll-to-earliest / scroll-to-latest floating buttons ---



  // --- Lazy-load historical messages ---
  // Only render the last N messages initially. When the user scrolls to the
  // top, load another page while keeping the scroll position stable.
  const [visibleCount, setVisibleCount] = useState(VISIBLE_PAGE_SIZE);
  const [showSideContext, setShowSideContext] = useState(false);
  useEffect(() => { setShowSideContext(false); }, [session?.id]);
  const sideHistory = useMemo(
    () => getSideChatHistoryState(messages, hasEarlierMessages, showSideContext),
    [messages, hasEarlierMessages, showSideContext],
  );
  // State, not a ref: the sentinel can appear with nothing else changing (a
  // finished turn regrouped into more rows), and must get an observer then.
  const [sentinel, setSentinel] = useState<HTMLDivElement | null>(null);
  const messageContentRef = useRef<HTMLDivElement | null>(null);
  // The transcript's rows, each a direct child: the scroll position is kept by
  // one of them, and rows far off screen skip layout (useSkipOffscreenRows).
  const transcriptRowsRef = useRef<HTMLElement | null>(null);
  const attachTranscriptRows = useSkipOffscreenRows(transcriptRowsRef);
  // The row the reader is on while an older page lands above them, and while the
  // rows of that page settle. A fork row off screen keeps an estimated height
  // (`content-visibility: auto`, 160px in the row's own style) until it lays out,
  // so the scroll height is not final when a page lands: restoring the distance
  // from the bottom restores a position that never existed. The row moves with
  // whatever is inserted above it, so the row is what is held.
  const scrollAnchorRef = useRef<ScrollAnchor | null>(null);
  const scrollAnchorRowRef = useRef<HTMLElement | null>(null);
  // The scroll top this file wrote last: a scroll to anywhere else is someone else's.
  const scrollAnchorTopRef = useRef<number | null>(null);
  // The row at the viewport top: the last row whose top is at or above it, else
  // the first one below (a transcript shorter than its viewport).
  const readScrollAnchorRow = useCallback((): { row: HTMLElement; anchor: ScrollAnchor } | null => {
    const container = scrollContainerRef.current;
    const rows = transcriptRowsRef.current;
    if (!container || !rows) return null;
    const viewportTop = container.getBoundingClientRect().top;
    let picked: { row: HTMLElement; top: number } | null = null;
    for (const row of Array.from(rows.children)) {
      if (!(row instanceof HTMLElement) || !row.dataset.entryId) continue;
      const top = row.getBoundingClientRect().top;
      if (picked && top > viewportTop) break;
      if (!picked || top >= picked.top) picked = { row, top };
    }
    if (!picked) return null;
    return { row: picked.row, anchor: { entryId: picked.row.dataset.entryId ?? "", offset: picked.top - viewportTop } };
  }, [scrollContainerRef]);
  const disarmScrollAnchor = useCallback(() => {
    scrollAnchorRef.current = null;
    scrollAnchorRowRef.current = null;
    // Hand the scroll back to the browser's own anchoring.
    transcriptRowsRef.current?.style.removeProperty("overflow-anchor");
  }, []);
  // Remember where the reader is: what the sentinel shows, what they scroll to
  // while the page is in flight, and what a row landing above moved away.
  const armScrollAnchor = useCallback(() => {
    const picked = readScrollAnchorRow();
    if (!picked) return;
    // The browser anchors the scroll too, from a node of its own choosing, and
    // its adjustment lands after the correction below (36px off, measured on a
    // page landing). While the row is held, the transcript's scroll is this
    // file's alone.
    if (scrollAnchorRef.current === null) transcriptRowsRef.current?.style.setProperty("overflow-anchor", "none");
    scrollAnchorRef.current = picked.anchor;
    scrollAnchorRowRef.current = picked.row;
    scrollAnchorTopRef.current = scrollContainerRef.current?.scrollTop ?? null;
  }, [readScrollAnchorRow, scrollContainerRef]);
  // Put the held row back at its offset. A row a re-render replaced is found
  // again by its id; one the window no longer renders ends the hold. A scroll
  // the browser clamps (the document's top) leaves nothing to do.
  const applyScrollAnchor = useCallback(() => {
    const anchor = scrollAnchorRef.current;
    const container = scrollContainerRef.current;
    if (!anchor || !container) return;
    let row: HTMLElement | null = scrollAnchorRowRef.current;
    if (!row || !row.isConnected || row.dataset.entryId !== anchor.entryId) {
      const rows = transcriptRowsRef.current;
      row = Array.from(rows?.children ?? []).find((candidate): candidate is HTMLElement => (
        candidate instanceof HTMLElement && candidate.dataset.entryId === anchor.entryId
      )) ?? null;
      if (!row) {
        disarmScrollAnchor();
        return;
      }
      scrollAnchorRowRef.current = row;
    }
    const next = restoreAnchorScrollTop(
      container.scrollTop,
      row.getBoundingClientRect().top,
      container.getBoundingClientRect().top,
      anchor.offset,
    );
    if (Math.abs(next - container.scrollTop) <= 0.5) return;
    container.scrollTop = next;
    scrollAnchorTopRef.current = container.scrollTop;
  }, [disarmScrollAnchor, scrollContainerRef]);
  // Toggling the inherited side-chat history inserts or drops rows above the
  // reader: arm the row anchor first, so the layout effect puts the row they
  // were reading back where it was (the fork's ScrollAnchor, not a distance
  // from the bottom: rows off screen keep estimated heights).
  const toggleSideContext = useCallback(() => {
    if (!showSideContext) armScrollAnchor();
    setShowSideContext((prev) => !prev);
  }, [showSideContext, armScrollAnchor]);
  const loadingOlderRef = useRef(false);
  const restoreStartedRef = useRef(false);
  const pendingScrollRestoreRef = useRef(pendingScrollRestore);
  pendingScrollRestoreRef.current = pendingScrollRestore;
  const [pendingSearchScroll, setPendingSearchScroll] = useState<Props["searchTarget"]>(null);
  const searchMessage = messages[entryIds.indexOf(pendingSearchScroll?.entryId ?? "")];
  const searchBlock = searchMessage?.role === "assistant"
    ? (pendingSearchScroll?.blockIndex === undefined
      ? searchMessage.content.find((block) => block.type === "text")
      : searchMessage.content[pendingSearchScroll.blockIndex])
    : undefined;
  const searchHistoryRef = useRef({ entryIds, historyCursor, hasEarlierMessages });
  searchHistoryRef.current = { entryIds, historyCursor, hasEarlierMessages };
  // The cursor of the older page asked for last, kept until the next cursor
  // renders (loadOlderHistoryPage() in lib/chat-lazy-load.ts).
  const requestedCursorRef = useRef<string | null>(null);
  const loadOlderPage = useCallback((sid: string, before: string, options?: { tail?: number; through?: string; signal?: AbortSignal }) => (
    loadOlderHistoryPage(requestedCursorRef, before, () => loadContext(sid, activeLeafId, before, options))
  ), [activeLeafId, loadContext]);
  useEffect(() => {
    forgetRequestedCursor(requestedCursorRef, historyCursor);
  }, [historyCursor]);
  // Image viewer → "locate this image's message": the viewer dispatches LOCATE_MESSAGE_EVENT and
  // closes; the chat scrolls (pulling older history pages when needed) and flashes the image.
  const [pendingLocate, setPendingLocate] = useState<LocateMessageDetail | null>(null);
  const entryIdsRef = useRef(entryIds);
  entryIdsRef.current = entryIds;
  const locatePagesRef = useRef(0);
  useEffect(() => {
    const onLocate = (event: Event) => {
      const detail = (event as CustomEvent<LocateMessageDetail>).detail;
      if (!detail?.entryId) return;
      // Main and panel chats both listen; only the one showing this transcript answers.
      if (!entryIdsRef.current.includes(detail.entryId)) return;
      locatePagesRef.current = 0;
      setPendingLocate(detail);
    };
    window.addEventListener(LOCATE_MESSAGE_EVENT, onLocate);
    return () => window.removeEventListener(LOCATE_MESSAGE_EVENT, onLocate);
  }, []);
  const locateTargetIndex = useCallback((detail: LocateMessageDetail): number => {
    const byIndex = typeof detail.messageIndex === "number" ? detail.messageIndex : -1;
    if (byIndex >= 0 && byIndex < entryIds.length && entryIds[byIndex] === detail.entryId) return byIndex;
    return entryIds.indexOf(detail.entryId);
  }, [entryIds]);
  useLayoutEffect(() => {
    if (!pendingLocate) return;
    const targetIdx = locateTargetIndex(pendingLocate);
    if (targetIdx < 0) {
      // Older than the loaded history: pull pages until the message shows up (bounded).
      if (!hasEarlierMessages || !historyCursor || loadingOlderRef.current || locatePagesRef.current >= 5) {
        setPendingLocate(null);
        return;
      }
      locatePagesRef.current += 1;
      loadingOlderRef.current = true;
      void loadOlderPage(session?.id ?? sessionIdRef.current ?? "", historyCursor, { tail: 200 })
        .finally(() => { loadingOlderRef.current = false; });
      return; // entryIds refresh → this effect runs again
    }
    // A tool-result image renders inside the assistant card of its call (no row of its own):
    // anchor there. Its process group may be folded — the render pass reveals the group that
    // contains pendingLocate, so a missing node here just means "next render".
    let anchorEntryId = entryIds[targetIdx] ?? pendingLocate.entryId;
    if (messages[targetIdx]?.role === "toolResult") {
      for (let i = targetIdx - 1; i >= 0; i--) {
        if (messages[i]?.role === "assistant" && entryIds[i]) { anchorEntryId = entryIds[i]; break; }
      }
    }
    const el = scrollContainerRef.current?.querySelector<HTMLElement>(`[data-entry-id="${CSS.escape(anchorEntryId)}"]`);
    if (!el) return; // folded process group / not painted yet → next render
    setPendingLocate(null);
    const target = el.offsetHeight > 0 ? el : (el.previousElementSibling as HTMLElement | null) ?? el;
    const image = pendingLocate.src
      ? Array.from(el.querySelectorAll("img")).find((node) => node.getAttribute("src") === pendingLocate.src) ?? null
      : null;
    scrollToMessage(image ?? target);
    (image ?? target).animate([
      { outline: "2px solid var(--accent)", outlineOffset: "3px", borderRadius: "8px" },
      { outline: "2px solid transparent", outlineOffset: "3px", borderRadius: "8px" },
    ], { duration: 1800, easing: "ease-out" });
  }, [pendingLocate, entryIds, messages, locateTargetIndex, hasEarlierMessages, historyCursor, loadOlderPage, session?.id, sessionIdRef, scrollContainerRef, scrollToMessage]);

  useLayoutEffect(() => {
    const sessionId = session?.id;
    const container = scrollContainerRef.current;
    const rows = transcriptRowsRef.current;
    if (!sessionId || !onScrollPositionChange || !container || !rows) return;
    return () => {
      if (pendingScrollRestoreRef.current) return;
      if (isScrollAtTail(container.scrollTop, container.clientHeight, container.scrollHeight)) {
        onScrollPositionChange(sessionId, { atBottom: true });
        return;
      }
      const viewportTop = container.getBoundingClientRect().top;
      const anchor = findChatScrollAnchor(transcriptScrollCandidates(rows, viewportTop), viewportTop);
      if (!anchor) return;
      onScrollPositionChange(sessionId, {
        atBottom: false,
        ...anchor,
        oldestEntryId: searchHistoryRef.current.historyCursor,
      });
    };
  }, [loading, onScrollPositionChange, scrollContainerRef, session?.id]);

  useEffect(() => {
    if (searchTarget) setPendingScrollRestore(null);
  }, [searchTarget]);

  useEffect(() => {
    const position = pendingScrollRestore;
    const sessionId = session?.id;
    if (!position || !sessionId || loading || searchTarget || restoreStartedRef.current) return;
    restoreStartedRef.current = true;
    const controller = new AbortController();

    const locate = async () => {
      const initialHistory = searchHistoryRef.current;
      if (initialHistory.entryIds.includes(position.anchorEntryId)) {
        setRestoreAnchorReady(true);
        return;
      }

      loadingOlderRef.current = true;
      let before = initialHistory.historyCursor;
      let hasMore = initialHistory.hasEarlierMessages;
      try {
        while (hasMore && before && !controller.signal.aborted) {
          const context = await loadOlderPage(sessionId, before, { signal: controller.signal });
          if (controller.signal.aborted) return;
          if (!context) {
            scrollToBottom("instant");
            setPendingScrollRestore(null);
            return;
          }
          if (context.entryIds.includes(position.anchorEntryId)) {
            setRestoreAnchorReady(true);
            return;
          }
          if (context.oldestEntryId === position.oldestEntryId) break;
          before = context.oldestEntryId;
          hasMore = context.hasMore;
        }
        if (!controller.signal.aborted) {
          scrollToBottom("instant");
          setPendingScrollRestore(null);
        }
      } finally {
        loadingOlderRef.current = false;
      }
    };

    void locate();
    return () => {
      controller.abort();
      // A branch change cancels restoration and must reveal the new context.
      setPendingScrollRestore(null);
    };
  }, [activeLeafId, loadOlderPage, loading, pendingScrollRestore, scrollToBottom, searchTarget, session?.id]);

  useLayoutEffect(() => {
    const position = pendingScrollRestore;
    const rows = transcriptRowsRef.current;
    if (!position || !rows || searchTarget) return;
    const element = transcriptEntryRow(rows, position.anchorEntryId);
    if (element) {
      scrollToMessage(element, position.anchorOffset);
      // [fork] messages render with content-visibility:auto (estimated 160px placeholders).
      // The first scroll lands against estimated heights above the anchor; once the real
      // blocks lay out, heights shift. Re-anchor one frame later to absorb the drift.
      requestAnimationFrame(() => requestAnimationFrame(() => {
        if (!element.isConnected) return;
        scrollToMessage(element, position.anchorOffset);
      }));
      setPendingScrollRestore(null);
      return;
    }
    if (restoreAnchorReady) {
      scrollToBottom("instant");
      setPendingScrollRestore(null);
    }
  }, [entryIds, pendingScrollRestore, restoreAnchorReady, scrollToBottom, scrollToMessage, searchTarget]);

  useEffect(() => {
    if (!searchTarget || loading) return;
    const controller = new AbortController();
    // An aborted page never lands (loadContext() drops it), so the abort lets go of the history at once.
    let holdsHistory = false;
    const letGo = () => {
      if (holdsHistory) loadingOlderRef.current = false;
      holdsHistory = false;
    };
    const locate = async () => {
      const history = searchHistoryRef.current;
      let found = history.entryIds.includes(searchTarget.entryId);
      if (!found && history.hasEarlierMessages && history.historyCursor && !loadingOlderRef.current) {
        loadingOlderRef.current = true;
        holdsHistory = true;
        // Hold the reader's row while the page for the hit loads.
        armScrollAnchor();
        try {
          // One page down through the hit, however far up it is; none when it is on another branch.
          const context = await loadOlderPage(searchTarget.sessionId, history.historyCursor, { through: searchTarget.entryId, signal: controller.signal });
          found = Boolean(context?.entryIds.includes(searchTarget.entryId));
          // Nothing landed: no place to hold.
          if (!context) disarmScrollAnchor();
        } finally {
          letGo();
        }
      }
      if (controller.signal.aborted) return;
      if (found) {
        disarmScrollAnchor();
        // Rows from the hit to the end: an answer and its thinking are two.
        setVisibleCount((current) => Math.max(current, history.entryIds.length * 2));
        setPendingSearchScroll(searchTarget);
      } else {
        onSearchTargetHandled?.(searchTarget);
      }
    };
    void locate();
    return () => {
      controller.abort();
      letGo();
    };
  }, [searchTarget, loading, loadOlderPage, onSearchTargetHandled, armScrollAnchor, disarmScrollAnchor]);

  useLayoutEffect(() => {
    if (!pendingSearchScroll || pendingSearchScroll !== searchTarget) return;
    const selector = `[data-entry-id="${CSS.escape(pendingSearchScroll.entryId)}"]`;
    const element = scrollContainerRef.current?.querySelector<HTMLElement>(searchMessage?.role === "user" ? selector : `${selector} [data-search-target]`);
    if (element) {
      // A hit inside open Process details lands below their stuck header, not under it.
      const processHeader = element.closest("[data-process-details]")?.querySelector<HTMLElement>("[data-process-header]");
      scrollToMessage(element, 16 + (processHeader?.offsetHeight ?? 0));
      element.animate([
        { backgroundColor: "var(--bg-selected)" },
        { backgroundColor: "transparent" },
      ], { duration: 2500 });
    }
    setPendingSearchScroll(null);
    onSearchTargetHandled?.(pendingSearchScroll);
  }, [pendingSearchScroll, searchTarget, searchMessage, scrollContainerRef, scrollToMessage, onSearchTargetHandled]);

  // IntersectionObserver on the sentinel div at the top of the message list.
  // When it becomes visible, load the next page of older messages.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!sentinel || !container) return;
    
    const observer = new IntersectionObserver(
      (entries) => onHistorySentinel(entries, {
        loadingOlderRef,
        requestedCursorRef,
        hasEarlierMessages: hasEarlierMessages && !sideHistory.collapsed,
        historyCursor,
        sessionId: () => session?.id ?? sessionIdRef.current,
        armScrollAnchor,
        setVisibleCount,
        loadOlderPage,
      }),
      { root: container, threshold: 0 }
    );
    observer.observe(sentinel);
    return () => observer.disconnect();
  }, [sentinel, visibleCount, historyCursor, hasEarlierMessages, sideHistory.collapsed, session, loadOlderPage, sessionIdRef, scrollContainerRef, armScrollAnchor]);

  // Keep the rendered window at least as large as what's loaded, so prepended
  // (older) pages stay visible instead of being sliced off the top. A layout
  // effect: the grown window renders in the same commit as the restore below,
  // so the page never paints standing at the top of the transcript.
  useLayoutEffect(() => {
    setVisibleCount((current) => Math.max(current, messages.length));
  }, [messages.length]);

  // A page that landed above the reader is held in place before paint: the row
  // they were on moved down by whatever the new rows hold at their estimated
  // height, which is what this takes back. Their real heights arrive later,
  // without a commit of their own; the resize observer below holds the row
  // through those.
  useLayoutEffect(() => {
    applyScrollAnchor();
  }, [applyScrollAnchor, messages.length, showSideContext, visibleCount]);

  // The rows above the anchor keep estimated heights until they lay out, over
  // the frames after a landing, and each of them moves the row the reader is on.
  // The rows wrapper's own resizes say when that happened, so the correction
  // runs there (before paint), not on a timer and not once at the landing.
  const transcriptHasRows = messages.length > 0;
  useEffect(() => {
    const rows = transcriptRowsRef.current;
    if (!rows || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => applyScrollAnchor());
    observer.observe(rows);
    return () => observer.disconnect();
  }, [applyScrollAnchor, loading, session?.id, transcriptHasRows]);

  // While a page is landing and the rows above it settle, the reader's own
  // scrolling moves the row worth holding, so follow it. Reaching the tail hands
  // the scroll back to the live follow.
  useEffect(() => {
    const container = scrollContainerRef.current;
    if (!container) return;
    const track = () => {
      if (!scrollAnchorRef.current) return;
      if (container.scrollTop === scrollAnchorTopRef.current) return;
      if (isScrollAtTail(container.scrollTop, container.clientHeight, container.scrollHeight)) {
        disarmScrollAnchor();
        return;
      }
      armScrollAnchor();
    };
    container.addEventListener("scroll", track, { passive: true });
    return () => container.removeEventListener("scroll", track);
  }, [sentinel, scrollContainerRef, armScrollAnchor, disarmScrollAnchor, session?.id]);
  // Session stats for the toolbar's usage and Session info.
  // Compare scalar fields to avoid loops from new object identity each render.
  const statsKey = sessionStats
    ? [
      sessionStats.sessionId,
      sessionStats.sessionFile ?? "",
      sessionStats.sessionName ?? "",
      sessionStats.userMessages,
      sessionStats.assistantMessages,
      sessionStats.toolCalls,
      sessionStats.toolResults,
      sessionStats.totalMessages,
      sessionStats.tokens.input,
      sessionStats.tokens.output,
      sessionStats.tokens.cacheRead,
      sessionStats.tokens.cacheWrite,
      sessionStats.tokens.total,
      sessionStats.cost ?? 0,
      sessionStats.totalActiveMs ?? 0,
    ].join("|")
    : null;
  const sessionStatsRef = useRef(sessionStats);
  sessionStatsRef.current = sessionStats;
  useEffect(() => {
    // Upstream channel: the toolbar feed. Fork channel: the AppShell callback.
    toolbarFeed.set({ sessionStats: sessionStatsRef.current });
    onSessionStatsChange?.(sessionStatsRef.current);
  }, [statsKey, toolbarFeed, onSessionStatsChange]);
  useEffect(() => () => { onSessionStatsChange?.(null); }, [onSessionStatsChange]);

  // Context usage, for the toolbar as well.
  const ctxKey = contextUsage
    ? `${contextUsage.percent ?? "null"}|${contextUsage.contextWindow}|${contextUsage.tokens ?? "null"}`
    : null;
  const contextUsageRef = useRef(contextUsage);
  contextUsageRef.current = contextUsage;
  useEffect(() => {
    toolbarFeed.set({ contextUsage: contextUsageRef.current });
    onContextUsageChange?.(contextUsageRef.current);
  }, [ctxKey, toolbarFeed, onContextUsageChange]);
  useEffect(() => () => { onContextUsageChange?.(null); }, [onContextUsageChange]);

  const displayModelKey = displayModelValue ? `${displayModelValue.provider}:${displayModelValue.modelId}` : null;
  useEffect(() => {
    if (displayModelKey) {
      const [provider, ...rest] = displayModelKey.split(":");
      onDisplayModelChange?.({ provider, modelId: rest.join(":") });
    } else {
      onDisplayModelChange?.(null);
    }
  }, [displayModelKey, onDisplayModelChange]);
  useEffect(() => () => { onDisplayModelChange?.(null); }, [onDisplayModelChange]);

  // Images attach to the prompt. Other files and folders go through the file
  // explorer's upload into the working directory, never replacing a file
  // already there, and come back as @mentions (a folder as `@folder/`). The
  // composer's attach button takes the same path, for phones that cannot drop files.
  const uploadDroppedItems = useCallback(async (dropped: DroppedItem[]) => {
    const cwd = session?.cwd ?? newSessionCwd;
    if (!cwd) {
      addNotice({ type: "warning", message: t("chat.dropNeedsCwd") });
      return;
    }
    const names = (list: string[]) => summarizeNames(list, (count) => t("files.moreNames", { count }));
    try {
      const { items, empty, failed } = await collectDroppedItems(dropped);
      if (failed.length > 0) {
        addNotice({ type: "error", message: t("chat.dropFailed", { message: names(failed.map((item) => `${item.name}: ${item.error}`)) }) });
      }
      if (empty.length > 0) addNotice({ type: "warning", message: t("files.folderEmpty", { names: empty.join(", ") }) });
      if (items.length === 0) return;
      const total = uploadTotalBytes(items);
      if (total > MAX_UPLOAD_TOTAL_BYTES) {
        addNotice({ type: "error", message: t("files.uploadTooLarge", { size: formatImageBytes(total), limit: formatImageBytes(MAX_UPLOAD_TOTAL_BYTES) }) });
        return;
      }
      const { status, data } = await uploadFiles(cwd, items, "skip");
      if (status !== 200 && status !== 207) throw new Error(data.error ?? `HTTP ${status}`);
      const uploaded = data.uploaded ?? [];
      const skipped = data.skipped ?? [];
      const mentions = dropMentionText(items, [...uploaded, ...skipped]);
      if (mentions) chatInputRef?.current?.insertText(mentions);
      if (uploaded.length > 0) {
        addNotice({ type: "success", message: t("chat.dropUploaded", { count: uploaded.length }) });
        onFilesUploaded?.();
      }
      if (skipped.length > 0) {
        addNotice({ type: "warning", message: t("chat.dropAlreadyExists", { names: names(skipped) }) });
      }
      const errors = data.errors ?? [];
      if (errors.length > 0) {
        addNotice({ type: "error", message: t("chat.dropFailed", { message: names(errors.map((failure) => `${failure.name}: ${failure.error}`)) }) });
      }
    } catch (uploadError) {
      addNotice({ type: "error", message: t("chat.dropFailed", { message: errorMessage(uploadError) }) });
    }
  }, [addNotice, chatInputRef, newSessionCwd, onFilesUploaded, session?.cwd, t]);

  const onDrop = useCallback((items: DroppedItem[]) => {
    const { images, uploads } = splitDroppedItems(items);
    if (images.length > 0) chatInputRef?.current?.addImages(images);
    if (uploads.length > 0) void uploadDroppedItems(uploads);
  }, [chatInputRef, uploadDroppedItems]);

  // 📎 document attachments mean "show this to the session", not "add to my
  // project": they land in <cwd>/.pi-attachments (auto-created on the server,
  // git-invisible via its own `.gitignore` with `*`) and come back as @mentions
  // of the relative path. Drag-and-drop keeps the explicit upload-to-project
  // semantics (project root, sidebar upload is the same flow).
  const uploadAttachedFiles = useCallback(async (files: File[]) => {
    const cwd = session?.cwd ?? newSessionCwd;
    if (!cwd) {
      addNotice({ type: "warning", message: t("chat.dropNeedsCwd") });
      return;
    }
    try {
      const attachmentsDir = `${cwd.replace(/\/+$/, "")}/.pi-attachments`;
      const { status, data } = await uploadFiles(attachmentsDir, fileUploadItems(files), "skip", undefined, true);
      if (status !== 200 && status !== 207) throw new Error(data.error ?? `HTTP ${status}`);
      const uploaded = data.uploaded ?? [];
      const skipped = data.skipped ?? [];
      const mentions = buildFileAtMentionsText([...uploaded, ...skipped].map((name) => `.pi-attachments/${name}`));
      if (mentions) chatInputRef?.current?.insertText(mentions);
      if (uploaded.length > 0) {
        addNotice({ type: "success", message: t("chat.attachUploaded", { count: uploaded.length }) });
      }
      if (skipped.length > 0) {
        addNotice({ type: "warning", message: t("chat.attachAlreadyExists", { names: skipped.join(", ") }) });
      }
      for (const failure of data.errors ?? []) {
        addNotice({ type: "error", message: t("chat.dropFailed", { message: `${failure.name}: ${failure.error}` }) });
      }
    } catch (uploadError) {
      addNotice({ type: "error", message: t("chat.dropFailed", { message: uploadError instanceof Error ? uploadError.message : String(uploadError) }) });
    }
  }, [addNotice, chatInputRef, newSessionCwd, session?.cwd, t]);

  const onAttachFiles = useCallback((files: File[]) => {
    const images = files.filter((file) => file.type.startsWith("image/"));
    const docs = files.filter((file) => !file.type.startsWith("image/"));
    if (images.length > 0) chatInputRef?.current?.addImages(images);
    if (docs.length > 0) void uploadAttachedFiles(docs);
  }, [chatInputRef, uploadAttachedFiles]);

  // Local pi sessions (no backendSource/capabilities in get_state) and backends
  // without the fileAttachments capability have their prompt file attachments
  // dropped silently — route 📎 documents through the .pi-attachments upload
  // instead (onAttachFiles above).
  const docFilesToUpload = backendSource == null || !sessionCap("fileAttachments");

  const { isDragOver, handleDragEnter, handleDragOver, handleDragLeave, handleDrop } = useDragDrop(onDrop);

  const displayMessages = useMemo(
    () => (sideHistory.displayOffset > 0 ? messages.slice(sideHistory.displayOffset) : messages),
    [messages, sideHistory.displayOffset],
  );
  // While a run goes, an extension message that opened it anchors its turn before the reply lands.
  const openTail = agentRunning || streamState.isStreaming;
  const turnAnchors = useMemo(() => getTurnAnchors(displayMessages, { openTail }), [displayMessages, openTail]);
  // A chat that opens at its end paints the last screens first and the rest right after: what is
  // above them took most of a session switch. Not one that opens elsewhere, at a saved place or a search hit.
  const [tailFirst, setTailFirst] = useState(!pendingScrollRestore && !searchTarget);
  const rowsFrom = useMemo(() => {
    const { displayOffset, boundaryIndex } = sideHistory;
    if (!tailFirst || pendingScrollRestore || searchTarget || boundaryIndex >= 0) return displayOffset;
    return transcriptTailStart(messages, displayOffset, (index) => Boolean(turnAnchors[index - displayOffset]), openTail, TAIL_FIRST_SCREENS * window.innerHeight);
  }, [tailFirst, pendingScrollRestore, searchTarget, sideHistory, messages, turnAnchors, openTail]);
  const rowAnchors = useMemo(
    () => (rowsFrom > sideHistory.displayOffset ? turnAnchors.slice(rowsFrom - sideHistory.displayOffset) : turnAnchors),
    [rowsFrom, sideHistory.displayOffset, turnAnchors],
  );
  const hasMessages = messages.length > 0;
  useLayoutEffect(() => {
    if (!tailFirst || !hasMessages) return;
    // The guess was short: the rest comes before the first paint.
    const container = scrollContainerRef.current;
    if (container && container.clientHeight > 0 && container.scrollHeight <= container.clientHeight) setTailFirst(false);
  }, [tailFirst, hasMessages, scrollContainerRef]);
  useEffect(() => {
    if (!tailFirst || !hasMessages) return;
    return afterNextPaint(() => startTransition(() => setTailFirst(false)));
  }, [tailFirst, hasMessages]);
  // pi's entry labels on the messages they mark (lib/entry-labels.ts): a mark above each in the transcript, and on its turn in the minimap.
  const sessionLabels = sessionData?.labels;
  const messageLabels = useMemo(() => labelsByMessage(messages, entryIds, sessionLabels), [messages, entryIds, sessionLabels]);
  const displayMessageLabels = useMemo(
    () => (messageLabels && sideHistory.displayOffset > 0 ? messageLabels.slice(sideHistory.displayOffset) : messageLabels),
    [messageLabels, sideHistory.displayOffset],
  );
  // Stable Map identity: `messages` doesn't change during streaming updates
  // (the streaming message lives in streamState), so memoized MessageViews
  // skip re-rendering on every message_update event. An inline `new Map()`
  // here used to defeat MessageView's memo() on each streamed chunk.
  const toolResultsMap = useMemo(() => {
    const map = new Map(activeToolResults);
    for (const msg of messages) {
      if (msg.role === "toolResult") {
        map.set((msg as ToolResultMessage).toolCallId, msg as ToolResultMessage);
      }
    }
    return map;
  }, [activeToolResults, messages]);
  const inputHistory = useMemo(() => {
    const seen = new Set<string>();
    const history: string[] = [];
    for (let i = messages.length - 1; i >= 0; i -= 1) {
      const text = getUserInputText(messages[i]);
      if (!text || seen.has(text)) continue;
      seen.add(text);
      history.push(text);
      if (history.length >= 50) break;
    }
    return history.reverse();
  }, [messages]);
  // Same idea for the copies a grouped turn passes MessageView (see getFinalAnswerViews).
  const finalAnswerViewCache = useMemo(() => new WeakMap<AssistantMessage, FinalAnswerViews>(), []);
  const turnRefCount = displayMessages.reduce((count, message, idx) => count + (hasTurnRef(message, turnAnchors[idx]) ? 1 : 0), 0);
  const messageRefs = useMessageRefs(turnRefCount);
  const revealHistoryForMinimap = useCallback(() => {
    setVisibleCount((current) => Math.max(current, messages.length * 2));
  }, [messages.length]);
  // What the transcript's rows take from the chat (components/TranscriptRows.tsx and MobileMinimap).
  const [rowElements] = useState(() => new Map<string, HTMLDivElement>());
  const displayMessageKeys = useMemo(
    () => (sideHistory.displayOffset > 0 ? messageKeys.slice(sideHistory.displayOffset) : messageKeys),
    [messageKeys, sideHistory.displayOffset],
  );
  const onRetry = sessionBusy || isCompacting || editEntryId ? undefined : handleRetry;
  const recovery = useMemo(() => ({ onCompact: handleCompact, isCompacting, compactError, onRetry }), [handleCompact, isCompacting, compactError, onRetry]);
  const visibleEarlierTurnCount = sideHistory.collapsed ? 0 : earlierTurnCount;
  const hasTurns = minimapHasRows(turnAnchors.filter(Boolean).length, visibleEarlierTurnCount);
  useEffect(() => {
    toolbarFeed.set({ hasTurns });
  }, [hasTurns, toolbarFeed]);

  const isEmptyNew = isNew && messages.length === 0 && !streamState.isStreaming && !sessionBusy;
  // Backend usage seam: the stats-row quota chip and the session-info quota details own
  // the display (provider-usage extension); the data stays here (get_usage protocol).
  // A fresh empty session forwards null (same suppression the old floating badge had).
  useEffect(() => {
    if (!onBackendUsageChange) return;
    if (isEmptyNew || !backendUsage || !session?.id) {
      onBackendUsageChange(null);
      return;
    }
    onBackendUsageChange({ sessionId: session.id, usage: backendUsage, backendSource });
  }, [backendUsage, backendSource, isEmptyNew, session?.id, onBackendUsageChange]);
  useEffect(() => () => { onBackendUsageChange?.(null); }, [onBackendUsageChange]);
  useScrollbarVisibility(scrollContainerRef, Boolean(session?.id) || !isEmptyNew);
  // The transcript reserves its scrollbar's room on the right (scrollbar-gutter:
  // stable), so its column centres in a box that much narrower than the
  // composer's. Its width depends on the browser (Chromium's styled 10px, 6px
  // on a coarse pointer, Firefox's native one, which zoom resizes, none for an
  // overlay scrollbar), so it is measured into --chat-scrollbar for the
  // composer and the scroll-to-bottom button to centre on the same box (#1991).
  // The container has no side padding or border: its border box less its
  // content box is the gutter, fractional where zoom makes it so.
  const chatRootRef = useRef<HTMLDivElement | null>(null);
  const transcriptShown = !loading && !error && !isEmptyNew;
  const showsMinimapRail = !isMobile && !isCompact && !isEmptyNew;
  useLayoutEffect(() => {
    const root = chatRootRef.current;
    const container = scrollContainerRef.current;
    if (!transcriptShown || !root || !container || typeof ResizeObserver === "undefined") return;
    let width: string | null = null;
    const observer = new ResizeObserver(([entry]) => {
      const border = entry?.borderBoxSize?.[0]?.inlineSize;
      const content = entry?.contentBoxSize?.[0]?.inlineSize;
      // A hidden tab has no box to measure; keep the last width.
      if (!border || content === undefined) return;
      const next = `${Math.max(0, border - content)}px`;
      if (next === width) return;
      width = next;
      root.style.setProperty("--chat-scrollbar", next);
    });
    observer.observe(container);
    return () => {
      observer.disconnect();
      root.style.removeProperty("--chat-scrollbar");
    };
  }, [scrollContainerRef, transcriptShown]);
  const hasStreamingContent = Boolean(streamState.streamingMessage?.content.length);
  const messageCwd = session?.cwd ?? newSessionCwd ?? undefined;
  const webCardSessionId = session?.id;
  const webCards = useWebCards(webCardSessionId, messageCwd, webCardsRevision);
  const webCardContext = useMemo<WebCardContextValue | null>(() => (
    webCardSessionId && messageCwd
      ? { sessionId: webCardSessionId, cwd: messageCwd, cards: webCards, waits: webCardWaits, sources: webCardSources, answer: answerWebCard, fallBack: fallBackWebCard }
      : null
  ), [answerWebCard, fallBackWebCard, messageCwd, webCardSessionId, webCardSources, webCardWaits, webCards]);
  const bottomComposerRef = useRef<HTMLDivElement | null>(null);
  const bottomComposerScrollFrameRef = useRef<number | null>(null);
  const chatContentRef = useRef<HTMLDivElement | null>(null);
  // One node, two readers: the scrollbar gutter measurement (chatRootRef) and the
  // height/scroll reads (chatContentRef).
  const setChatRoots = useCallback((el: HTMLDivElement | null) => {
    chatRootRef.current = el;
    chatContentRef.current = el;
  }, []);

  useLayoutEffect(() => {
    const composer = bottomComposerRef.current;
    if (!composer) {
      bottomComposerHeightRef.current = 0;
      setBottomComposerHeight(0);
      return;
    }

    const updateBottomComposerHeight = (height?: number) => {
      // The RO callback passes borderBoxSize (fires after layout, free to read); only the initial/no-arg call reads rect
      const nextHeight = Math.ceil(height ?? composer.getBoundingClientRect().height);
      if (bottomComposerHeightRef.current === nextHeight) return;

      const previousHeight = bottomComposerHeightRef.current;
      bottomComposerHeightRef.current = nextHeight;
      setBottomComposerHeight(nextHeight);

      if (bottomComposerScrollFrameRef.current !== null) {
        cancelAnimationFrame(bottomComposerScrollFrameRef.current);
      }
      bottomComposerScrollFrameRef.current = requestAnimationFrame(() => {
        bottomComposerScrollFrameRef.current = null;
        const currentContainer = scrollContainerRef.current;
        const distanceFromBottom = currentContainer
          ? currentContainer.scrollHeight - currentContainer.clientHeight - currentContainer.scrollTop
          : Number.POSITIVE_INFINITY;
        // Preserve a tail-pinned view while avoiding a jump for history readers.
        // The walked-away check also blocks this: a user who just wheeled up a
        // few pixels must not be snapped back to the tail by a composer resize
        // (error banner / queue banner appearing) — same bug family as the idle
        // re-pin in useAgentSession.
        if (!userScrolledAwayRef.current && distanceFromBottom <= Math.abs(nextHeight - previousHeight) + 1) {
          scrollToBottom("auto");
        }
      });
    };
    updateBottomComposerHeight();

    const observer = typeof ResizeObserver === "undefined"
      ? null
      : new ResizeObserver((entries) => {
        const entry = entries[entries.length - 1];
        updateBottomComposerHeight(entry.borderBoxSize?.[0]?.blockSize ?? entry.contentRect.height);
      });
    observer?.observe(composer);
    return () => {
      observer?.disconnect();
      if (bottomComposerScrollFrameRef.current !== null) {
        cancelAnimationFrame(bottomComposerScrollFrameRef.current);
        bottomComposerScrollFrameRef.current = null;
      }
    };
  }, [error, isEmptyNew, loading, scrollContainerRef, scrollToBottom, userScrolledAwayRef]);

  // Welcome page with a soft keyboard: the brand and the workspace/backend
  // selectors are in the same column as the composer, so on a short visual
  // viewport they push its send row under the keyboard. This page scrolls as a
  // whole (session view keeps its transcript scroller); while an editor is
  // focused, bring the column back to its bottom when the viewport changes.
  useEffect(() => {
    if (!isEmptyNew) return;
    const viewport = window.visualViewport;
    if (!viewport) return;
    // The viewport hook sets the flag in its own rAF, focus grows the composer
    // over the following frames and the browser then scrolls the focused caret
    // itself. Re-pin across a short frame chain so the last write wins (no
    // timers, no polling).
    const REVEAL_FRAMES = 8;
    let frame: number | null = null;
    let framesLeft = 0;
    const revealFrame = () => {
      frame = null;
      if (document.documentElement.dataset.keyboardOpen === "true") {
        const active = document.activeElement;
        if (active instanceof HTMLTextAreaElement && active.classList.contains("chat-input-textarea")) {
          const content = chatContentRef.current;
          if (content) content.scrollTop = content.scrollHeight;
        }
      }
      if (framesLeft > 0) {
        framesLeft -= 1;
        frame = requestAnimationFrame(revealFrame);
      }
    };
    const revealComposer = () => {
      if (frame !== null) return;
      framesLeft = REVEAL_FRAMES;
      frame = requestAnimationFrame(revealFrame);
    };
    viewport.addEventListener("resize", revealComposer);
    window.addEventListener("resize", revealComposer);
    window.addEventListener("focusin", revealComposer);
    // Focus also grows the composer (textarea auto-grow, mobile button/tag
    // rows) after the viewport event; pin again on its own size changes.
    const composer = bottomComposerRef.current;
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(revealComposer);
    if (composer) observer?.observe(composer);
    return () => {
      viewport.removeEventListener("resize", revealComposer);
      window.removeEventListener("resize", revealComposer);
      window.removeEventListener("focusin", revealComposer);
      observer?.disconnect();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [isEmptyNew]);

  // Step-follow is fully owned by useAgentSession's smartFollowStep (useEffect
  // [streamState] → when content grows past the viewport, scrollTo back to STEP_FOLLOW_TOP_OFFSET).
  // No promptAnchorSpacer here anymore: that spacer's math was independent of content
  // position (constant delta), constantly inflated the 3/4 blank space below the
  // viewport during streaming, and conflicted with smartFollowStep's target computation
  // (measured: constant 457px spacer + sparse steps + abrupt jump at the end).
  // Spacer constant 0 → smartFollowStep steps normally per screen and the last message
  // stays pinned at the viewport's top quarter.

  const availableThinkingLevels = displayModelValue
    ? (modelThinkingLevels[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  const currentThinkingLevelMap = displayModelValue
    ? (modelThinkingLevelMaps[`${displayModelValue.provider}:${displayModelValue.modelId}`] ?? null)
    : null;

  // ── Cold external session start veil (plan §5.2③): covers the composer only.
  // History stays readable; a click (or the first keystroke) is the ONLY automatic
  // process-start entry. Status comes from the lease reply (E8), never from opening.
  const [coldDismissedId, setColdDismissedId] = useState<string | null>(null);
  const [coldDirect, setColdDirect] = useState(false);
  const [coldStarting, setColdStarting] = useState(false);
  const [coldSlowStart, setColdSlowStart] = useState(false);
  const coldSlowTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (coldSlowTimerRef.current) clearTimeout(coldSlowTimerRef.current); }, []);
  const [coldFailure, setColdFailure] = useState<{ message: string; noBackend: boolean } | null>(null);
  const coldAliveConfirmedRef = useRef(false);
  useEffect(() => {
    setColdDismissedId(null);
    setColdFailure(null);
    coldAliveConfirmedRef.current = false;
    setColdDirect(getColdDirectPref());
  }, [session?.id]);
  useEffect(() => {
    const sync = (e: Event) => {
      const direct = (e as CustomEvent<{ direct?: boolean }>).detail?.direct;
      setColdDirect(typeof direct === "boolean" ? direct : getColdDirectPref());
    };
    globalThis.addEventListener?.(COLD_DIRECT_PREF_EVENT, sync);
    return () => globalThis.removeEventListener?.(COLD_DIRECT_PREF_EVENT, sync);
  }, []);
  // E8: after a GC / external termination the lease reports alive:false again —
  // re-arm the veil (only after having seen this session alive once).
  useEffect(() => {
    if (sessionAlive === true) coldAliveConfirmedRef.current = true;
    else if (sessionAlive === false && coldAliveConfirmedRef.current && !coldStarting) {
      coldAliveConfirmedRef.current = false;
      setColdDismissedId(null);
      setColdFailure(null);
    }
  }, [sessionAlive, coldStarting]);
  const isColdSession = Boolean(
    session?.id && !isNew && sessionAlive === false && !agentRunning && !sessionBusy,
  );
  const showColdVeil = isColdSession && !coldDirect && coldDismissedId !== session?.id;
  // Vertical anchor for the waking chip: hover it just ABOVE the input box (the
  // user's explicit ask — the status must never cover what is being typed). The
  // area below the composer has a variable-height status shelf / notch row, so a
  // fixed bottom offset drifts; measuring the composer box keeps it pinned.
  const [coldChipBottom, setColdChipBottom] = useState<number | null>(null);
  useLayoutEffect(() => {
    if (!showColdVeil || !coldStarting) { setColdChipBottom(null); return; }
    const veil = coldVeilFocusRef.current;
    const box = document.querySelector(".chat-composer-row");
    const ta = document.querySelector("[data-chat-input]");
    const anchor = box ?? ta;
    if (!veil || !anchor) { setColdChipBottom(null); return; }
    const vr = veil.getBoundingClientRect();
    const ar = anchor.getBoundingClientRect();
    // Box top for the composer box; textarea top minus the box's own padding as fallback.
    const anchorTop = box ? ar.top : ar.top - 10;
    setColdChipBottom(Math.max(8, vr.bottom - anchorTop + 8));
  }, [showColdVeil, coldStarting, coldSlowStart, session?.id]);
  // Report dormancy, not veil visibility: the top-bar placeholders must stay
  // even when the user opted out of the veil or dismissed it for this session.
  useEffect(() => { onColdSessionChange?.(isColdSession); }, [isColdSession, onColdSessionChange]);
  useEffect(() => () => onColdSessionChange?.(false), [onColdSessionChange]);
  // Re-entry guard: concurrent attempts are keyed by an epoch so a slow-start
  // retry can supersede the hung attempt without its late result clobbering state.
  const coldStartEpochRef = useRef(0);
  const startColdSession = useCallback(async (): Promise<boolean> => {
    const sid = session?.id;
    if (!sid) return false;
    // Double-start guard: triggers inside the normal waking window are idempotent
    // no-ops (the pulsing chip is the feedback). A SLOW start is different — the
    // chip then reads "click to retry", so that click must actually fire a fresh
    // attempt; a silently swallowed click reads as a dead page.
    if (coldStarting && !coldSlowStart) return false;
    const epoch = ++coldStartEpochRef.current;
    setColdStarting(true);
    setColdFailure(null);
    setColdSlowStart(false);
    if (coldSlowTimerRef.current) clearTimeout(coldSlowTimerRef.current);
    coldSlowTimerRef.current = setTimeout(() => setColdSlowStart(true), 60_000);
    try {
      const response = await fetch(apiUrl(`/api/agent/${encodeURIComponent(sid)}`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ type: "start" }),
      });
      const json = await response.json().catch(() => ({})) as { success?: boolean; error?: string; code?: string };
      if (epoch !== coldStartEpochRef.current) return false; // a newer attempt owns the veil
      if (!response.ok || !json.success) {
        setColdFailure({ message: json.error || t("chat.cold.startFailedFallback"), noBackend: json.code === "no_backend" });
        return false;
      }
      setColdDismissedId(sid);
      // E16: a successful start wins over any in-flight cold read — force a
      // fresh read so the live history is what the view shows.
      void reloadCurrentSession();
      requestAnimationFrame(() => chatInputRef?.current?.focus());
      return true;
    } catch (e) {
      if (epoch !== coldStartEpochRef.current) return false;
      setColdFailure({ message: e instanceof Error ? e.message : String(e), noBackend: false });
      return false;
    } finally {
      // Only the attempt that currently owns the veil may tear the state down;
      // a superseded attempt must not clear the newer one's in-flight flag/timer.
      if (epoch === coldStartEpochRef.current) {
        if (coldSlowTimerRef.current) clearTimeout(coldSlowTimerRef.current);
        setColdStarting(false);
      }
    }
  }, [session?.id, coldStarting, coldSlowStart, chatInputRef, reloadCurrentSession, t]);
  coldVeilRef.current = showColdVeil;
  coldStarterRef.current = startColdSession;

  // E10/E20: read-only exits from the choice panel — import as a pi session
  // (snapshot; tools degrade to text) and browser-side portable JSON download.
  const [coldActionBusy, setColdActionBusy] = useState(false);
  const [coldActionError, setColdActionError] = useState<string | null>(null);
  const [coldExportPickerOpen, setColdExportPickerOpen] = useState(false);
  const [coldImportToo, setColdImportToo] = useState(false);
  const exportColdToDir = useCallback(async (dir: string) => {
    const sid = session?.id;
    if (!sid || coldActionBusy) return;
    setColdActionBusy(true);
    setColdActionError(null);
    try {
      const response = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sid)}/export-json`), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ dir, importToo: coldImportToo }),
      });
      const json = await response.json().catch(() => ({})) as { error?: string; path?: string; imported?: { sessionId?: string } };
      if (!response.ok || !json.path) throw new Error(json.error || t("chat.cold.exportFailed"));
      setColdExportPickerOpen(false);
      addNotice({ type: "info", message: t("chat.cold.exportedTo", { path: json.path }) });
      if (json.imported?.sessionId && onOpenSession) onOpenSession(json.imported.sessionId);
    } catch (e) {
      setColdActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setColdActionBusy(false);
    }
  }, [session?.id, coldActionBusy, coldImportToo, onOpenSession, addNotice, t]);
  const importColdSession = useCallback(async () => {
    const sid = session?.id;
    if (!sid || coldActionBusy) return;
    setColdActionBusy(true);
    setColdActionError(null);
    try {
      const response = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sid)}/import`), { method: "POST" });
      const json = await response.json().catch(() => ({})) as { sessionId?: string; error?: string };
      if (!response.ok || !json.sessionId) throw new Error(json.error || t("chat.cold.importFailed"));
      if (onOpenSession) onOpenSession(json.sessionId);
      else window.location.href = apiUrl(`/?session=${encodeURIComponent(json.sessionId)}`);
    } catch (e) {
      setColdActionError(e instanceof Error ? e.message : String(e));
    } finally {
      setColdActionBusy(false);
    }
  }, [session?.id, coldActionBusy, onOpenSession, t]);
  const downloadColdSession = useCallback(() => {
    const sid = session?.id;
    if (!sid) return;
    const link = document.createElement("a");
    link.href = apiUrl(`/api/sessions/${encodeURIComponent(sid)}/export?format=json`);
    link.download = `${session?.agent || "session"}-${sid.slice(0, 8)}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
  }, [session?.id, session?.agent]);

  const coldVeilFocusRef = useRef<HTMLDivElement | null>(null);
  // The veil is invisible: the real composer keeps its normal look underneath and
  // this transparent layer only catches the first click/keystroke. Focusing it once
  // (not on every render) keeps IME/selection from jumping.
  useEffect(() => {
    if (showColdVeil) coldVeilFocusRef.current?.focus({ preventScroll: true });
  }, [showColdVeil, session?.id]);

  const chatInputElement = (
    <div style={{ position: "relative" }}>
      {/* E9/E10: a FAILED start is the only state with visible chrome — a compact
          inline row above the composer, not a panel over it. */}
      {showColdVeil && coldFailure && (
        <div style={{
          display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap",
          padding: "5px 8px", margin: "0 0 6px 0", fontSize: 11, lineHeight: 1.5,
          background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 8,
        }}>
          <span
            title={coldFailure.message}
            style={{ color: "var(--danger)", flex: "1 1 220px", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}
          >
            {coldFailure.message}{coldActionError ? ` · ${coldActionError}` : ""}
          </span>
          <button type="button" onClick={() => void startColdSession()} style={coldRowBtn(true)}>{t("chat.cold.retry")}</button>
          {coldFailure.noBackend && (
            <button type="button" onClick={() => {
              const open = getExtClientService<(query?: string) => void>("aiti-extman.open");
              open?.(session?.agent || "");
            }} style={coldRowBtn()}>{t("chat.cold.findAgent")}</button>
          )}
          <button type="button" disabled={coldActionBusy} onClick={() => void importColdSession()} style={coldRowBtn(false, coldActionBusy)}>{t("chat.cold.importAsPi")}</button>
          <button type="button" onClick={downloadColdSession} style={coldRowBtn()}>{t("chat.cold.download")}</button>
          <button type="button" onClick={() => setColdExportPickerOpen(true)} style={coldRowBtn()}>{t("chat.cold.export")}</button>
          <button type="button" onClick={() => { setColdDismissedId(session?.id ?? null); setColdFailure(null); }} style={coldRowBtn()}>{t("chat.cold.keepViewing")}</button>
          <label style={{ display: "inline-flex", alignItems: "center", gap: 4, color: "var(--text-dim)", whiteSpace: "nowrap" }}>
            <input type="checkbox" checked={coldImportToo} onChange={(e) => setColdImportToo(e.target.checked)} />{t("chat.cold.alsoImport")}
          </label>
        </div>
      )}
      {showColdVeil && (
        <div
          ref={coldVeilFocusRef}
          tabIndex={0}
          aria-label={t("chat.cold.veilAria")}
          onClick={() => {
            // Click = wake. Focus hands off to the real composer immediately: the
            // moment the start begins the veil goes pointer-transparent (style
            // below), so the caret sits in the input box and the user keeps
            // typing/clicking with nothing blocked behind the waking status.
            // Buttons that carry their own intent (Continue, Fork) lift above
            // the veil (z-index 45, ChatInput `lift`): their click never lands
            // here — Continue's send cold-starts the backend and delivers in
            // one shot, so swallowing it would force a second click.
            void startColdSession();
            chatInputRef?.current?.focus();
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") return;
            if (e.key === "Enter" && !(e.nativeEvent as KeyboardEvent).isComposing) {
              e.preventDefault();
              void startColdSession();
              chatInputRef?.current?.focus();
              return;
            }
            // Key behavior B (plan §5.2): the first key starts the backend AND
            // keeps the character — it goes straight into the real composer, so
            // typing into a dormant session never drops it and never pauses.
            if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
              e.preventDefault();
              void startColdSession();
              chatInputRef?.current?.focus();
              chatInputRef?.current?.insertText(e.key);
            }
          }}
          style={{
            // Transparent skin: no background, no border, no copy. The composer
            // underneath looks exactly like a live one; the cursor says "type".
            // Dormant, it intercepts the first click/keystroke (the explicit
            // process-start consent). The instant the start begins it turns
            // pointer-transparent: everything that works without the backend
            // (typing, voice, attach, panel folds) keeps working while waking;
            // backend-dependent controls degrade through the same transparent-
            // start server path instead of being blocked.
            position: "absolute", inset: 0, zIndex: 40,
            background: "transparent", cursor: "text", outline: "none",
            pointerEvents: coldStarting ? "none" : "auto",
          }}
        >
          {coldStarting && (
            // Floating status chip: horizontally centered on the composer column
            // (same centerline as the messages) and hovering just ABOVE the input
            // box, so the waking status never covers what is being typed. The area
            // below the composer has a variable-height status shelf / notch row, so
            // the anchor is measured against the live composer box. Clicking it
            // retries (real retry once the start is slow; idempotent no-op before).
            // The column mirrors ChatInput's asymmetric side padding (16 left / 52
            // right on desktop for the minimap), hence the centerline offset.
            <span
              role="status"
              onClick={() => void startColdSession()}
              style={{
                position: "absolute",
                left: `calc(50% + ${(isMobile || isCompact ? 0 : -18)}px)`,
                transform: "translateX(-50%)",
                bottom: coldChipBottom ?? 64, fontSize: 12,
                color: "var(--text)", pointerEvents: "auto", cursor: "pointer",
                display: "inline-flex", alignItems: "center", gap: 7,
                background: "var(--bg-panel)", border: "1px solid var(--border)",
                borderRadius: 999, padding: "3px 11px", maxWidth: "72%",
                boxShadow: "0 2px 10px rgba(0,0,0,.14)",
                whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis",
              }}
            >
              <span aria-hidden="true" className="cold-start-pulse" style={{
                width: 6, height: 6, borderRadius: "50%", background: "var(--accent)",
                flexShrink: 0,
              }} />
              {coldSlowStart ? t("chat.cold.stillWakingUp") : t("chat.cold.wakingUp")}
            </span>
          )}
        </div>
      )}
    {delayedSendScheduled && isNew && (
      <div style={{ maxWidth: "var(--chat-content-max-width)", margin: "0 auto 6px", padding: "0 16px", boxSizing: "border-box" }}>
        <div role="status" aria-live="polite" style={{
          display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap",
          padding: "6px 10px", fontSize: 12, lineHeight: 1.5,
          background: "var(--accent-soft, rgba(99,102,241,0.10))",
          border: "1px solid var(--accent)", borderRadius: 8,
        }}>
          <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
            strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, color: "var(--accent)" }}>
            <circle cx={12} cy={12} r={10} />
            <path d="M12 7v5l3 3" />
          </svg>
          <span style={{ flex: "1 1 220px", minWidth: 0 }}>
            {t(delayedSendScheduled.recurring ? "chat.delayedSendCreatedRepeat" : "chat.delayedSendCreated", {
              time: formatLocalDateTime(delayedSendScheduled.at),
            })}
          </span>
          <button type="button" onClick={openTasksPage} style={coldRowBtn(true)}>
            {t("chat.delayedSendViewTasks")}
          </button>
          <button type="button" onClick={() => setDelayedSendScheduled(null)} aria-label={t("chat.close")} style={coldRowBtn()}>✕</button>
        </div>
      </div>
    )}
    <ChatInput
      ref={chatInputRef}
      sessionId={session?.id ?? null}
      onSend={handleSendWrapped}
      onAbort={handleAbortRequest}
      onScrollTranscript={isEmptyNew ? undefined : scrollTranscriptByPage}
      aborting={aborting}
      // Fork copies the session on disk (the sidebar's engine): available to every pi
      // session — in-process, spawn/subprocess and TUI-bridge — running or idle, since no
      // backend command is involved. External agents may fork through their own backend
      // when the live handle declares forkSession (the route creates the child's row).
      // Side chats, subagents and the fresh-session composer cannot fork.
      onForkNew={canForkSessionInComposer({
        isNew,
        missingCwd: Boolean(missingCwd),
        relationKind: session?.relation?.kind,
        agent: session?.agent,
        sessionId: session?.id,
        backendFork: sessionCapabilities?.forkSession === true,
      }) ? handleForkNew : undefined}
      // Steer needs a mid-run injection surface the backend actually has: gate it by
      // capability like setModel/compact do, otherwise the button appears on every
      // steer:false backend (qoder/codex/cursor/…) and silently enqueues a follow-up.
      onSteer={agentRunning && sessionCap("steer") ? handleSteer : undefined}
      onSideChat={onSideSession && !isHiddenRelation(session?.relation) ? askInSideChat : undefined}
      onFollowUp={agentRunning ? handleFollowUp : undefined}
      onQueueFollowUp={handleFollowUp}
      onPromptWithStreamingBehavior={agentRunning ? handlePromptWithStreamingBehavior : undefined}
      onQueueSteerSend={sessionCap("steer") ? handleSteer : undefined}
      onConvertQueueItem={convertQueuedMessage}
      isStreaming={sessionBusy}
      canContinue={!isEmptyNew}
      // Welcome page: no minimap is rendered, so the composer column centers on the
      // same 820px line as the widget cards / selectors (session view keeps the inset).
      centerColumn={isEmptyNew}
      onContinue={handleContinue}
      model={displayModelValue}
      isAutoModelSelection={isAutoModelSelection}
      modelNames={modelNames}
      modelList={modelList}
      modelError={modelError}
      missingCwd={missingCwd}
      showReconnectNotice={showReconnectNotice}
      onForkMissingCwd={canForkMissingCwd ? openForkPicker : undefined}
      modelScopeWarnings={modelScopeWarnings}
      onRefreshModels={isNew && modelsRefreshable ? refreshModels : undefined}
      onReloadModels={reloadModels}
      sessionBackendType={isNew ? sessionBackend : (session?.agent ?? backendSource ?? null)}
      modelsRefreshing={modelsRefreshing}
      allModelList={allModelList}
      onLoadAllModels={isModelScopeActive ? loadAllModels : undefined}
      onModelChange={
        session && session.agent && !sessionCap("setModel")
          ? undefined
          : handleModelChange
      }
      modelSwitching={modelSwitching}
      gatewayRestartHint={gatewayRestartHint}
      contextPercent={contextUsage?.percent ?? null}
      // Context-meter extension seam: full context snapshot + session panel entry (§4.1 of the context-meter plan doc)
      contextUsage={contextUsage}
      onSessionStatsPanelOpen={onSessionStatsPanelOpen}
      defaultModel={defaultModel}
      onSetDefaultModel={handleSetDefaultModel}
      onCompact={session || isNew
        ? (sessionCap("compact") ? handleCompact : undefined)
        : undefined}
      onAbortCompaction={handleAbortCompaction}
      isCompacting={isCompacting}
      compactError={compactError}
      onDismissCompactError={dismissCompactError}
      compactResult={compactResult}
      compactQueued={compactQueued}
      modelSwitchPending={modelSwitchPending}
      onCancelCompactQueue={cancelCompactQueue}
      toolPreset={toolPreset}
      onToolPresetChange={((session && !isHiddenRelation(session.relation)) || isNew) && sessionCap("setActiveTools", true)
        ? handleToolPresetChange
        : undefined}
      sessionCapabilities={sessionCapabilities}
      onSwitchPermissionMode={switchPermissionMode}
      permissionMode={permissionMode}
      permissionModes={permissionModes}
      thinkingLevel={thinkingLevel}
      isAutoThinkingSelection={isAutoThinkingSelection}
      onThinkingLevelChange={session || isNew
        ? (sessionCap("setThinkingLevel") ? handleThinkingLevelChange : undefined)
        : undefined}
      availableThinkingLevels={availableThinkingLevels}
      thinkingLevelMap={currentThinkingLevelMap}
      savedDefaultThinkingLevel={savedDefaultThinkingLevel}
      onSetDefaultThinkingLevel={session || isNew ? handleSetDefaultThinkingLevel : undefined}
      retryInfo={retryInfo}
      queuedMessages={queuedMessages}
      tasks={sessionTasks}
      inputHistory={inputHistory}
      onRecallQueue={handleRecallQueue}
      onExportQueue={exportQueueData}
      onImportQueue={importQueueData}
      onStageImport={stageImport}
      onMoveQueue={moveQueuedMessage}
      onRecallOne={recallQueuedMessage}
      onRequeueAt={requeueAt}
      onRemoveQueueItem={removeQueuedMessage}
      queueTrash={queueTrash}
      onRestoreQueueItem={restoreQueueItem}
      onPurgeQueueTrash={purgeQueueTrash}
      onTrashComposerInput={trashComposerInput}
      onRestoreComposerTrash={restoreComposerTrash}
      slashCommands={slashCommands}
      slashCommandsLoading={slashCommandsLoading}
      onLoadSlashCommands={loadSlashCommands}
      onGetArgumentCompletions={requestArgumentCompletions}
      extensionUiOpen={Boolean(extensionDialog || extensionCustomUi)}
      extensionUiWaiting={extensionUiWaiting}
      awaitsAnswer={awaitsAnswer}
      onBuiltinCommand={handleBuiltinSlashCommand}
      soundEnabled={soundEnabled}
      onSoundToggle={onSoundToggle}
      onAudioUnlock={unlockAudio}
      draftKey={draftKey}
      cwd={session?.cwd ?? newSessionCwd}
      suppressDraft={editFromHerePending != null}
      followStreaming={!followPaused}
      extensionStatuses={extensionStatuses}
      extensionWidgets={extensionWidgets}
      extensionFooter={extensionFooter}
      onAttachFiles={onAttachFiles}
      docFilesToUpload={docFilesToUpload}
    />
    </div>
  );

  // Session-read failure: a transport failure (backend restarting after a deploy, dev Fast
  // Refresh, a proxy hiccup) usually heals within seconds — the hook retries the read once on a
  // short timer and again on the SSE reconnect / online / page-visible signals — so showing the
  // error page the instant the request died made temporary stalls look like real failures. The
  // page waits a short grace period for transport errors only; other errors (404, an unreadable
  // folder) are facts and stay immediate.
  const transportLoadError = error ? isTransportLoadError(error) : false;
  const [loadErrorRevealed, setLoadErrorRevealed] = useState(false);
  useEffect(() => {
    if (!error || !transportLoadError) {
      setLoadErrorRevealed(false);
      return;
    }
    const timer = window.setTimeout(() => setLoadErrorRevealed(true), SESSION_LOAD_ERROR_GRACE_MS);
    return () => window.clearTimeout(timer);
  }, [error, transportLoadError]);

  if (loading) {
    return (
      <div className="flex h-full items-center justify-center text-text-muted">
         {t("chat.loadingSession")}
      </div>
    );
  }

  if (error && (!transportLoadError || loadErrorRevealed)) {
    // Transport errors map to the friendly localized line instead of the raw
    // "TypeError: Failed to fetch"; every failure still gets an in-page retry.
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center">
        <div
          className="max-w-[560px] text-[13.5px] leading-relaxed"
          style={{ color: transportLoadError ? "var(--text-muted)" : "var(--danger)" }}
        >
          {transportLoadError ? t("chat.sessionLoadNetworkError") : error}
        </div>
        <button type="button" onClick={() => void retrySessionLoad()} style={coldRowBtn(true)}>
          {t("chat.sessionLoadRetry")}
        </button>
      </div>
    );
  }

  if (error) {
    // Grace period: the read is being retried in the background; keep the loading line so a
    // momentary stall never reads as a failure.
    return (
      <div className="flex h-full items-center justify-center text-text-muted">
         {t("chat.loadingSession")}
      </div>
    );
  }

  return (
    <WebCardContext.Provider value={webCardContext}>
    <div
      ref={setChatRoots}
      // Welcome page: no transcript scroller, so the whole column must scroll
      // when a phone keyboard leaves less room than the header + composer.
      className={`chat-content relative flex h-full min-w-0 flex-col overflow-x-hidden${isEmptyNew ? " scrollbar-subtle overflow-y-auto" : " overflow-y-hidden"}`}
      style={{ paddingBottom: "env(safe-area-inset-bottom)" }}
      onDragEnter={handleDragEnter}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      {isDragOver && (
        <div className="pointer-events-none absolute inset-0 z-50 flex animate-[drop-zone-in_0.15s_ease_both] motion-reduce:animate-none items-center justify-center bg-[rgba(37,99,235,0.06)] backdrop-blur-[1px]">
          <div className="pointer-events-none absolute inset-0 flex items-center justify-center">
            {[0, 0.8, 1.6].map((delay) => (
              <div
                key={delay}
                className="absolute h-[720px] w-[720px] rounded-full border-[1.5px] border-solid border-[rgba(37,99,235,0.5)] animate-[drop-ripple_2.4s_ease-out_infinite_backwards] motion-reduce:hidden"
                style={{ transformOrigin: "center", animationDelay: `${delay}s` }}
              />
            ))}
          </div>
          <svg
            width="280" height="280" viewBox="0 0 140 140" fill="none" xmlns="http://www.w3.org/2000/svg"
            className="drop-shadow-[0_6px_18px_rgba(37,99,235,0.18)]"
          >
            <rect x="28" y="44" width="84" height="60" rx="8" fill="rgba(37,99,235,0.08)" stroke="rgba(37,99,235,0.50)" strokeWidth="1.8"/>
            <path d="M36 100 L54 72 L68 88 L80 74 L104 100Z" fill="rgba(37,99,235,0.16)" stroke="rgba(37,99,235,0.40)" strokeWidth="1.4" strokeLinejoin="round"/>
            <circle cx="96" cy="58" r="8" fill="rgba(37,99,235,0.22)" stroke="rgba(37,99,235,0.55)" strokeWidth="1.6"/>
            <g stroke="rgba(37,99,235,0.45)" strokeWidth="1.4" strokeLinecap="round">
              <line x1="96" y1="46" x2="96" y2="43"/>
              <line x1="96" y1="70" x2="96" y2="73"/>
              <line x1="84" y1="58" x2="81" y2="58"/>
              <line x1="108" y1="58" x2="111" y2="58"/>
              <line x1="87.5" y1="49.5" x2="85.4" y2="47.4"/>
              <line x1="104.5" y1="66.5" x2="106.6" y2="68.6"/>
              <line x1="104.5" y1="49.5" x2="106.6" y2="47.4"/>
              <line x1="87.5" y1="66.5" x2="85.4" y2="68.6"/>
            </g>
          </svg>
        </div>
      )}

      {/* 队列恢复对话框由 aiti-recovery 扩展经 recoveryDialog 插槽接管（注入式活 props；
          sole-owner：core 不渲染自身实现——去 fork 化 B3）。渲染条件留 core（有恢复项才挂插槽）。 */}
      {recoveryItems.length > 0 && !recoveryDismissed && (
        <ExtSlot
          name="recoveryDialog"
          extra={{
            items: recoveryItems,
            sessionId: session?.id ?? sessionIdRef.current ?? undefined,
            onResolve: handleResolveRecovery,
            onExport: exportQueueData,
            onImport: importQueueData,
            onDismiss: () => setRecoveryDismissed(true),
            mode: recoveryIsImport ? "import" : "recovery",
          }}
        />
      )}


      <SessionStallDialog
        open={stallOpen}
        sessionId={sessionIdRef.current ?? session?.id ?? ""}
        phaseText={stallPhaseText}
        running={agentRunning && !settling}
        command={runningCommand}
        runStartedAt={runStartedAtRef.current}
        lastActivityAt={lastAgentActivityRef}
        onClose={() => setStallOpen(false)}
        onKeepWaiting={handleStallKeepWaiting}
        onStopCommand={handleStallStopCommand}
        onStopRun={handleStallStopRun}
        onRestart={handleStallRestart}
      />

      <div
        style={{
          position: "absolute",
          top: 12,
          left: 0,
          right: isMobile || isCompact ? 0 : CHAT_MINIMAP_WIDTH,
          zIndex: 40,
          display: "flex",
          // Toasts live in the top-right corner
          justifyContent: "flex-end",
          padding: `0 ${CHAT_COLUMN_PADDING}px`,
          pointerEvents: "none",
        }}
      >
        <NoticeShelf notices={notices} floating onPauseChange={setNoticePaused} onAskAi={askAiAboutNotice} onDismiss={dismissNotice} />
      </div>

      {/* Session request card takeover seam (agent-capability UI moved out of core):
        extension routing first (the session-cards extension / the zcode agent client
        extension), misses fall to the core minimal fallback card (capabilities never
        render bare). Plan: docs/pi-web-agent-capability-ui-ext-plan.md §2.1. */}
      {sessionRequest && (
        <SessionRequestCardHost
          request={sessionRequest}
          respond={(answer) => respondToSessionRequest(sessionRequest.requestId, answer)}
          backendSource={backendSource}
          currentSession={session ? { id: session.id, cwd: session.cwd, name: session.name, firstMessage: session.firstMessage } : null}
        />
      )}

      {/* New-session welcome-page widget zone · top (newSessionWidgets; renders only on
          isEmptyNew, zero footprint otherwise). The zone flex-grows to absorb ALL free space
          above the composer (cards stay at natural height and hug the top, leaving natural
          breathing room below; overflowY keeps short windows safe — the composer is never
          squeezed). extra only feeds data {cwd,isMobile,area}; panel state lives in this
          component (nswCustomizeOpen). */}
      {/* The wrapper stays flex-1 even when the zone renders nothing: it is the single
          owner of the free space above the composer. Without it an empty top zone (or
          an empty bottom zone's own filler) split the space and lifted the composer to
          the middle of the welcome page. */}
      {isEmptyNew && (
        <div className="flex min-h-0 flex-1 flex-col">
          <NewSessionWidgetZone
            area="top"
            cwd={newSessionCwd}
            onEdit={() => setNswCustomizeOpen(true)}
          />
        </div>
      )}

      {/* flex-1 only in session view (hosts the message scroll box); on the welcome page
          the box would be empty yet still claim half the free flex space, squeezing the
          top widget zone (2026-11-15: top zone is flex-1 now). */}
      <div className={`relative flex min-h-0 min-w-0 overflow-hidden${isEmptyNew ? "" : " flex-1"}`}>
        {extensionDialog && (
          <ExtensionDialog key={extensionDialog.id} request={extensionDialog} waitingCount={waitingExtensionDialogCount} sessionId={session?.id ?? sessionIdRef.current ?? undefined} onRespond={respondToExtensionUi} />
        )}
        {extensionCustomUi && (
          <ExtensionCustomPanel
            key={extensionCustomUi.id}
            request={extensionCustomUi}
            waitingCount={waitingExtensionCustomUiCount}
            onInput={sendExtensionCustomInput}
            onResize={resizeExtensionCustomUi}
            card={commandSessionId && showsPluginUiCard(extensionCustomUi, webCardFallbacks)
              ? { sessionId: commandSessionId, onAnswer: answerWebCard, onMessage: messageWebCard, onFallBack: fallBackWebCard }
              : null}
          />
        )}
        {!isEmptyNew && (<>
        <ImageGalleryProvider getImages={getGalleryImages}>
        <div
          ref={handleScrollBoxRef}
          data-chat-scroll=""
          // The message list is the one place long output has to be dragged through,
          // so it shows its scrollbar instead of hiding it behind the minimap (#788).
          // A stable gutter keeps the centred column from shifting when a short
          // session grows past one screen.
          className="scrollbar-subtle min-w-0 flex-1 overflow-x-hidden overflow-y-auto pt-4 [scrollbar-gutter:stable]"
          style={{ paddingBottom: bottomEyeRoom, visibility: pendingScrollRestore ? "hidden" : undefined }}
        >
          <div style={{ minWidth: 0, padding: `0 ${CHAT_COLUMN_PADDING}px` }}>
            <div ref={messageContentRef} className="chat-transcript" style={{ width: "100%", minWidth: 0, maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}>
            <ContextWindowContext.Provider value={contextUsage?.contextWindow}>
            {/* An extension's header stands where pi's does: above the session's first message. */}
            {!hasEarlierMessages && !sideHistory.collapsed && <ExtensionHeader lines={extensionHeader} />}
            {(() => {
              const displayOffset = rowsFrom;
              const isAnchor = (idx: number) => idx >= displayOffset && Boolean(rowAnchors[idx - displayOffset]);
              let lastUserIdx = -1;
              for (let i = messages.length - 1; i >= displayOffset; i--) {
                if (messages[i].role === "user" && !isHiddenMessage(messages[i])) { lastUserIdx = i; break; }
              }
              // Anchor for live-tail detection. A compaction summary or subagent
              // completion can sit after the last user message and own the
              // still-streaming segment. lastUserIdx stays the scroll target.
              let lastAnchorIdx = -1;
              for (let i = messages.length - 1; i >= displayOffset; i--) {
                if (isAnchor(i)) { lastAnchorIdx = i; break; }
              }

              const visibleRefIndexByMessage = new Map<number, number>();
              let refIdx = 0;
              for (let idx = displayOffset; idx < messages.length; idx++) {
                if (hasTurnRef(messages[idx], isAnchor(idx))) {
                  visibleRefIndexByMessage.set(idx, refIdx++);
                }
              }

              const attachVisibleRef = (idx: number, refIndex: number) => (el: HTMLDivElement | null) => {
                messageRefs.current[refIndex] = el;
                if (idx === lastUserIdx) { (lastUserMsgRef as { current: HTMLDivElement | null }).current = el; }
              };

              const renderMessage = (idx: number, options: { attachRef?: boolean; keyPrefix?: string; messageOverride?: AgentMessage; showTimestamp?: boolean; writtenFiles?: WrittenFile[]; recoverTruncation?: boolean; turnDurationMs?: number; withNotices?: boolean; withLabels?: boolean; turnAssistantEntryIds?: string[]; suppressMessageFooter?: boolean ; onRetry?: () => void } = {}): ReactNode => {
                const msg = options.messageOverride ?? messages[idx];
                if (msg.role === "custom" && msg.customType === SIDE_BOUNDARY_MESSAGE_TYPE) {
                  return (
                    <SideChatDivider
                      key="side-chat-divider"
                      hasInherited={sideHistory.hasInherited}
                      expanded={!sideHistory.collapsed}
                      onToggle={toggleSideContext}
                    />
                  );
                }
                if (isHiddenMessage(msg)) return null;
                // pi's notices.* (#1265): read from the stored message, not a turn view's copy.
                const notices = options.withNotices === false ? [] : getTranscriptNotices(messages[idx]);
                const prevAssistantEntryId =
                  msg.role === "user" && idx > 0 && messages[idx - 1].role === "assistant"
                    ? entryIds[idx - 1]
                    : undefined;
                const isVisible = hasTurnRef(msg, isAnchor(idx));
                const currentRefIdx = visibleRefIndexByMessage.get(idx);
                const keyPrefix = options.keyPrefix ?? "message";
                const messageKey = entryIds[idx] ?? idx;
                let showTimestamp = false;
                if (msg.role === "assistant") {
                  showTimestamp = true;
                  for (let j = idx + 1; j < messages.length; j++) {
                    if (isAnchor(j)) break;
                    if (messages[j].role === "assistant") { showTimestamp = false; break; }
                  }
                  // Hide on the currently-streaming tail (the streaming bubble owns the live timestamp)
                  if (showTimestamp && streamState.isStreaming && idx === messages.length - 1) {
                    showTimestamp = false;
                  }
                }
                if (options.showTimestamp !== undefined) showTimestamp = options.showTimestamp;
                // A prompt sent during the run: its entry id, for New session only (#1746).
                const liveEntryId = entryIds[idx] === undefined ? liveUserEntryIds.get(messages[idx]) : undefined;
                const view = (
                  <MessageView
                    key={`${keyPrefix}-view-${messageKey}`}
                    message={msg}
                    toolResults={toolResultsMap}
                    toolClocks={toolClocks}
                    modelNames={modelNames}
                    cwd={messageCwd}
                    onOpenFile={onOpenFile}
                    onRevealFile={onRevealFile}
                    onOpenSubagent={onOpenSubagent}
                    entryId={entryIds[idx]}
                    searchBlock={entryIds[idx] === pendingSearchScroll?.entryId ? searchBlock : undefined}
                    onFork={isNew || !sessionCap("fork") ? undefined : forkFromMessage}
                    forkEntryId={liveEntryId}
                    forkBashRunning={bashRunning}
                    forking={forkingEntryId === (entryIds[idx] ?? liveEntryId)}
                    onNavigate={isNew ? undefined : handleNavigate}
                    prevAssistantEntryId={isNew ? undefined : prevAssistantEntryId}
                    onEditContent={sessionBusy ? undefined : handleEditContent}
                    onCancelEdit={cancelEdit}
                    isEditing={editEntryId === entryIds[idx]}
                    onEditFromHere={sessionBusy || isNew || !(sessionCap("navigateTree") || sessionCap("fork")) ? undefined : handleEditFromHereMark}
                    editingFromStart={editFromHerePending?.entryId === entryIds[idx]}
                    onCancelEditFromStart={handleCancelEditFromHere}
                    showTimestamp={showTimestamp}
                    prevTimestamp={idx > 0 ? (messages[idx - 1] as AgentMessage & { timestamp?: number }).timestamp : undefined}
                    sessionId={session?.id ?? sessionIdRef.current ?? undefined}
                    writtenFiles={options.writtenFiles}
                    turnAssistantEntryIds={options.turnAssistantEntryIds}
                    suppressMessageFooter={options.suppressMessageFooter}
                    onCompact={options.recoverTruncation ? handleCompact : undefined}
                    isCompacting={options.recoverTruncation ? isCompacting : undefined}
                    compactError={options.recoverTruncation ? compactError : undefined}
                    onRetry={options.onRetry}
                  />
                );
                const noticeLines = notices.length > 0 ? <TranscriptNoticeLines key={`${keyPrefix}-notices-${messageKey}`} notices={notices} /> : null;
                const labels = options.withLabels === false ? undefined : messageLabels?.[idx];
                const labelMark = labels ? <EntryLabelMark key={`${keyPrefix}-labels-${messageKey}`} labels={labels} align={msg.role === "user" ? "end" : "start"} /> : null;
                // Edit-from-here veil (plan A, purely visual preview): while a mark is
                // pending, everything after the marked message gets dimmed — sending
                // rewinds the session and moves those messages out of the current
                // branch. pointer-events stay untouched (re-marking / navigation /
                // copy keep working); the veil disappears by itself once the mark is
                // sent or cancelled (derived from editFromHerePending, no cleanup).
                const veiled = editFromHereMarkIdx >= 0 && idx > editFromHereMarkIdx;
                let renderedView: ReactNode = view;
                if (veiled && renderedView != null) {
                  renderedView = (
                    <div key={`${keyPrefix}-veil-${messageKey}`} style={{ position: "relative", opacity: 0.55, transition: "opacity 0.15s" }}>
                      {renderedView}
                      <div aria-hidden style={{ position: "absolute", inset: 0, background: "rgba(127,127,127,0.10)", pointerEvents: "none" }} />
                    </div>
                  );
                }
                if (editFromHereMarkIdx >= 0 && idx === editFromHereMarkIdx + 1 && renderedView != null) {
                  renderedView = (
                    <Fragment key={`${keyPrefix}-mark-${messageKey}`}>
                      <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "5px 12px", margin: "6px 0", borderRadius: 6, background: "rgba(59,130,246,0.08)", border: "1px solid rgba(59,130,246,0.22)", fontSize: 11, color: "var(--text-dim)" }}>
                        <span style={{ flex: 1 }}>{t("chat.editHereVeilHint")}</span>
                        <button
                          type="button"
                          onClick={handleCancelEditFromHere}
                          title={t("i18n.editFromHereCancelTitle")}
                          style={{ display: "flex", alignItems: "center", padding: "3px 8px", height: 22, background: "none", border: "none", borderRadius: 5, color: "var(--accent)", cursor: "pointer", fontSize: 11, fontWeight: 400, whiteSpace: "nowrap" }}
                        >
                          {t("i18n.editFromHereCancel")}
                        </button>
                      </div>
                      {renderedView}
                    </Fragment>
                  );
                }
                // One shape with or without notices, so lines arriving on a reload do not remount the view.
                if (!isVisible || currentRefIdx === undefined) return <Fragment key={`${keyPrefix}-${messageKey}`}>{labelMark}{renderedView}{noticeLines}</Fragment>;
                const bindMessageMenu = (element: HTMLElement) => {
                  messageMenuTarget.current = { message: msg, entryId: entryIds[idx], forkEntryId: liveEntryId, branchPointId: prevAssistantEntryId ?? null, element };
                };
                return (
                  <div
                    key={`${keyPrefix}-${messageKey}`}
                    data-entry-id={entryIds[idx]}
                    data-chat-msg-role={msg.role}
                    data-ctx-surface="message"
                    onContextMenu={(event) => { bindMessageMenu(event.currentTarget); messageMenuTrigger.onContextMenu(event); }}
                    onPointerDown={(event) => { bindMessageMenu(event.currentTarget); messageMenuTrigger.onPointerDown(event); }}
                    onPointerMove={messageMenuTrigger.onPointerMove}
                    onPointerUp={messageMenuTrigger.onPointerUp}
                    onPointerCancel={messageMenuTrigger.onPointerCancel}
                    ref={options.attachRef === false ? undefined : attachVisibleRef(idx, currentRefIdx)}
                    style={{ contentVisibility: "auto", containIntrinsicSize: "auto 160px" } as React.CSSProperties}
                  >
                    {labelMark}
                    {renderedView}
                    {noticeLines}
                  </div>
                );
              };

              // Edit-from-here veil scope: position of the marked message within the
              // rendered history; everything after it is preview-dimmed (see renderMessage).
              const editFromHereMarkIdx = editFromHerePending ? entryIds.indexOf(editFromHerePending.entryId) : -1;
              const rendered: ReactNode[] = [];
              for (let idx = displayOffset; idx < messages.length;) {
                const hasAnchor = isAnchor(idx);
                if (!hasAnchor && (idx !== 0 || idx === sideHistory.boundaryIndex)) {
                  rendered.push(renderMessage(idx));
                  idx += 1;
                  continue;
                }

                // The first history page starts at a fixed entry count, so a turn
                // longer than that page begins without its anchor. Group the
                // leading segment anyway instead of flattening the whole turn.
                const userIdx = hasAnchor ? idx : -1;
                const groupStartIdx = hasAnchor ? idx : 0;
                let endIdx = idx + 1;
                while (endIdx < messages.length && !isAnchor(endIdx)) endIdx += 1;

                const finalAssistantIdx = findFinalAssistantIndex(messages, userIdx, endIdx);

                if (finalAssistantIdx === -1) {
                  for (let renderIdx = groupStartIdx; renderIdx < endIdx; renderIdx++) {
                    rendered.push(renderMessage(renderIdx));
                  }
                  idx = endIdx;
                  continue;
                }

                const isLiveTail = (sessionBusy || streamState.isStreaming) && endIdx === messages.length && userIdx === lastAnchorIdx;
                if (isLiveTail) {
                  for (let renderIdx = groupStartIdx; renderIdx < endIdx; renderIdx++) {
                    rendered.push(renderMessage(renderIdx));
                  }
                  idx = endIdx;
                  continue;
                }

                if (hasAnchor) rendered.push(renderMessage(userIdx));

                const finalViews = getFinalAnswerViews(finalAnswerViewCache, messages[finalAssistantIdx] as AssistantMessage);
                const finalAnswerMessage = finalViews.answer;

                const processViews: ReactNode[] = [];
                // processViews also holds the notice lines of steps that show nothing else.
                let processMessageCount = 0;
                let processToolCount = 0;
                let processRefIdx: number | undefined;
                let revealProcess = false;
                // The steps' labels show above the fold, folded or not; the final message's go above its answer.
                const processLabels: string[] = [];
                // Locate-in-chat: open the folded group that contains the requested image
                // (a tool-result image lives inside this group's assistant card).
                const locateIdx = pendingLocate ? locateTargetIndex(pendingLocate) : -1;
                if (locateIdx >= groupStartIdx && locateIdx <= finalAssistantIdx) revealProcess = true;

                for (let processIdx = userIdx + 1; processIdx <= finalAssistantIdx; processIdx++) {
                  const processMessage = messages[processIdx];
                  if (processMessage.role === "custom") {
                    // Not counted either: a turn whose only extra is a hidden message has no process details.
                    if (isHiddenCustomMessage(processMessage)) continue;
                    revealProcess ||= Boolean(pendingSearchScroll && pendingSearchScroll.entryId === entryIds[processIdx]);
                    processMessageCount += 1;
                    processLabels.push(...(messageLabels?.[processIdx] ?? []));
                    processViews.push(renderMessage(processIdx, { attachRef: false, keyPrefix: "process", withLabels: false }));
                    continue;
                  }
                  if (processMessage.role !== "assistant") {
                    processLabels.push(...(messageLabels?.[processIdx] ?? []));
                    continue;
                  }
                  const message = processIdx === finalAssistantIdx ? finalViews.process : processMessage;
                  // The final message's notices go under its answer when it has one.
                  const withNotices = processIdx !== finalAssistantIdx || !finalAnswerMessage;
                  if (withNotices) processLabels.push(...(messageLabels?.[processIdx] ?? []));
                  const blocks = getDisplayableAssistantBlocks(message);
                  if (blocks.length === 0) {
                    const notices = withNotices ? getTranscriptNotices(processMessage) : [];
                    if (notices.length > 0) processViews.push(<TranscriptNoticeLines key={`process-notices-${messageKeys[processIdx]}`} notices={notices} />);
                    continue;
                  }
                  processRefIdx ??= visibleRefIndexByMessage.get(processIdx);
                  processToolCount += countToolCallBlocks(blocks);
                  processMessageCount += 1;
                  revealProcess ||= Boolean(pendingSearchScroll && entryIds[processIdx] === pendingSearchScroll.entryId && (!searchBlock || blocks.includes(searchBlock)));
                  processViews.push(renderMessage(processIdx, {
                    attachRef: false,
                    keyPrefix: "process",
                    messageOverride: message,
                    showTimestamp: false,
                    withNotices,
                    withLabels: false,
                    // Turn-wide written files are already aggregated by the turn-level
                    // footer at the final answer (assistantEntryIds), so per-message
                    // footers on process messages are suppressed here to avoid the same
                    // file appearing twice when the group is expanded. Only suppressed
                    // when the turn truly has a final answer — an interrupted turn (no
                    // answer blocks) has no final-answer render point, making the process
                    // messages' footer the only display spot; it must be kept.
                    suppressMessageFooter: Boolean(finalAnswerMessage),
                  }));
                }

                const processLabelMark = processLabels.length > 0
                  ? <EntryLabelMark key={`process-labels-${messageKeys[groupStartIdx]}`} labels={processLabels} align="start" />
                  : null;
                // Only notice lines, from steps that show nothing else: no fold for them.
                if (processMessageCount === 0) {
                  if (processLabelMark) rendered.push(processLabelMark);
                  rendered.push(...processViews);
                } else if (processViews.length > 0) {
                  const answered = collapsesProcessDetails(finalAnswerMessage);
                  // The steps inside the fold: the final message's own notices and usage go under its answer.
                  const foldedMessages = messages.slice(userIdx + 1, finalAnswerMessage ? finalAssistantIdx : finalAssistantIdx + 1);
                  const turnDurationMs = hasAnchor && entryIds[userIdx] ? getTurnDurationMs(messages, userIdx, endIdx) : undefined;
                  rendered.push(
                    <div
                      key={`process-group-${entryIds[groupStartIdx] ?? groupStartIdx}`}
                      ref={processRefIdx === undefined ? undefined : (el) => { messageRefs.current[processRefIdx] = el; }}
                    >
                      {processLabelMark}
                      {/* Re-key on answer availability: useState reads defaultExpanded only
                          on mount, so a turn first rendered without an answer (expanded)
                          would otherwise stay open once its answer shows up, e.g. when
                          switching between an answered and an unanswered leaf of the same
                          turn. Manual toggles survive every other re-render. */}
                      <ProcessDetailsGroup key={answered ? "answered" : "unanswered"} messageCount={processViews.length} toolCallCount={processToolCount} durationMs={turnDurationMs} cost={sumCost(foldedMessages)} cacheMisses={summarizeCacheMisses(foldedMessages)} defaultExpanded={!answered} reveal={revealProcess} t={t}>
                        {processViews}
                      </ProcessDetailsGroup>
                    </div>,
                  );
                }

                if (finalAnswerMessage) {
                  // Each tool call is stored as its own assistant entry, so the
                  // final answer alone carries no record of what the turn wrote.
                  // Gather the turn's assistant blocks and derive the file list
                  // from the write/edit calls among them.
                  const turnContent: AssistantContentBlock[] = [];
                  const turnAssistantEntryIds: string[] = [];
                  for (let i = userIdx + 1; i <= finalAssistantIdx; i++) {
                    const m = messages[i];
                    if (m?.role === "assistant") {
                      const turnEntryId = entryIds[i];
                      if (turnEntryId) turnAssistantEntryIds.push(turnEntryId);
                      for (const b of (m as AssistantMessage).content ?? []) turnContent.push(b);
                    }
                  }
                  const writtenFiles = keepWrittenFiles(finalViews, extractTurnWrittenFiles(turnContent, toolResultsMap, messageCwd));
                  rendered.push(renderMessage(finalAssistantIdx, {
                    messageOverride: finalAnswerMessage,
                    writtenFiles,
                    turnAssistantEntryIds,
                    recoverTruncation: endIdx === messages.length && !streamState.isStreaming && !hasAssistantAnswer(finalAnswerMessage),
                    onRetry: endIdx === messages.length && !streamState.isStreaming && processViews.length === 0 ? recovery.onRetry : undefined,
                  }));
                }
                for (let renderIdx = finalAssistantIdx + 1; renderIdx < endIdx; renderIdx++) {
                  rendered.push(renderMessage(renderIdx));
                }
                idx = endIdx;
              }
              const { startIndex } = getVisibleRenderWindow(rendered.length, visibleCount);
              const hasMore = startIndex > 0 || (!sideHistory.collapsed && hasEarlierMessages && rowsFrom === sideHistory.displayOffset);
              return (
                <>
                  {hasMore && (
                     <div ref={setSentinel} data-chat-history-sentinel className="py-3 text-center text-xs text-text-muted">
                       {t("chat.loadEarlier")}
                    </div>
                  )}
                  <div ref={attachTranscriptRows} className="transcript-rows">{rendered.slice(startIndex)}</div>
                </>
              );
            })()}
            <RowsAboveAnchor from={rowsFrom} container={scrollContainerRef} rows={transcriptRowsRef} />
            <TurnScrollAnchor scroll={turnScroll} live={openTail} streaming={streamState.isStreaming && hasStreamingContent} />
            {streamState.isStreaming && hasStreamingContent && streamState.streamingMessage && (
              <MessageView message={streamState.streamingMessage as AgentMessage} toolResults={toolResultsMap} isStreaming modelNames={modelNames} cwd={messageCwd} sessionId={session?.id ?? sessionIdRef.current ?? undefined} onOpenFile={onOpenFile} onOpenSubagent={onOpenSubagent} />
            )}

            {agentRunning && !hasStreamingContent && (agentPhase || isCompacting || settling) && (
              <div className="break-words py-2 text-[13px] text-text-muted">
                {settling && !agentPhase ? (
                  // agent_end: the run's answer is fully on screen, the SDK is just wrapping up
                  // (compaction checks / extension settle hooks). A non-spinning completion chip — the
                  // sidebar may still show running until agent_settled reconciles, but the chat flow
                  // should never scream "still running" once the answer is out.
                  <span>
                    {t("chat.turnCompleteSettling")}
                    {runStartedAtRef.current !== null && <ElapsedBadge startedAt={runStartedAtRef.current} />}
                  </span>
                ) : (
                  <span className="animate-[pulse_1.5s_infinite] motion-reduce:animate-none">
                    {phaseLabel(agentPhase, t, isCompacting, (queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0))}
                    {runStartedAtRef.current !== null && <ElapsedBadge startedAt={runStartedAtRef.current} />}
                  </span>
                )}
                {!settling && (
                  <SessionStallHint
                    running={agentRunning}
                    runStartedAt={runStartedAtRef.current}
                    lastActivityAt={lastAgentActivityRef}
                    snoozedUntil={stallSnoozedUntil}
                    awaitingUser={agentAwaitingUser}
                    onOpen={() => setStallOpen(true)}
                  />
                )}
              </div>
            )}

            {bashRunning && !pendingBash && (
              <div className="py-2 text-[13px] text-text-muted">
                 <span className="animate-[pulse_1.5s_infinite] motion-reduce:animate-none">{t("chat.runningCommand")}</span>
              </div>
            )}

            {pendingBash && (
              <MessageView
                message={{
                  role: "bashExecution",
                  command: pendingBash.command,
                  output: "",
                  ...pendingBash.result,
                  excludeFromContext: pendingBash.excludeFromContext,
                  // Its own card: a later command's does not open because this one was opened.
                  timestamp: pendingBash.startedAt,
                } as BashExecutionMessage}
                sessionId={session?.id ?? sessionIdRef.current ?? undefined}
                onOpenSubagent={onOpenSubagent}
              />
            )}
            {pendingBash?.liveOutput && !pendingBash.result && (
              // Its last lines while it runs, at most as many rows once wrapped, as pi's
              // TUI previews a command: the box keeps the bottom rows, a long line's end.
              <div
                aria-live="off"
                className="rounded-md border border-border px-2.5 py-1.5 font-mono text-[12px] leading-[1.45] text-text-muted"
                style={{ marginTop: -2, background: "var(--tool-bg)" }}
              >
                <pre
                  className="m-0 flex flex-col justify-end overflow-hidden whitespace-pre-wrap break-words"
                  style={{ maxHeight: `${LIVE_OUTPUT_PREVIEW_LINES * 1.45}em` }}
                >
                  <span>{liveOutputPreview(pendingBash.liveOutput)}</span>
                </pre>
              </div>
            )}

            {/* Stopped sessions: a quiet one-line "refresh" entry at the very bottom of
                the message flow (manual re-align when advanced externally / stale in-memory
                history). Common to all agents; hidden while running / on new sessions
                (refreshing a new session would break draft semantics). */}
            {!sessionBusy && !isNew && messages.length > 0 && (
              <div className="flex justify-center py-1.5">
                <button
                  onClick={handleManualRefresh}
                  disabled={refreshing}
                  title={t("chat.refreshSessionHint")}
                  className="text-[11px] leading-none text-text-muted/55 transition-colors hover:text-text-muted hover:underline disabled:opacity-60"
                >
                  {refreshing ? t("chat.refreshing") : `↻ ${t("chat.refreshSession")}`}
                </button>
              </div>
            )}

            {/* Height placeholder for the bottom composer (keeps the tail pin); the step-follow spacer was removed (constant 0) */}
            <div aria-hidden="true" style={{ height: bottomComposerHeight }} />

            <div ref={messagesEndRef} />
            </ContextWindowContext.Provider>
            </div>
          </div>
        </div>
        </ImageGalleryProvider>

        {/* The message scroll nav bar was extracted into an extension (the message-nav
            extension registers into the chatOverlay slot); the message anchor banner
            (the message-anchor extension) uses the same slot. currentSession forwards
            the session title: name + firstMessage (when there is no name, same as the
            left session list, the first user input is used). extra.revealHistory: when
            the message-nav extension's "to earliest/previous" jump target lies outside
            the render window, expand everything at once — same source as ChatMinimap's
            onRevealHistory. */}
        <ExtSlot
          name="chatOverlay"
          currentSession={session ? { id: session.id, cwd: session.cwd, name: session.name, firstMessage: session.firstMessage } : null}
          extra={{ agentRunning, isMobile, revealHistory: revealHistoryForMinimap }}
        />

        {/* The minimap's room is kept while it hides (a transcript that does
            not scroll yet, a scroll restore): the column stays put when it
            shows, and the composer's 52px keeps matching it (#1991). The
            minimap itself is the chat's full-height rail below. */}
        {isMobile || isCompact ? null : <div aria-hidden="true" style={{ width: CHAT_MINIMAP_WIDTH, flexShrink: 0 }} />}
        </>)}
      </div>

      

      {/* shrink-0 on the welcome page only: the composer must never be flex-squeezed.
          With a multi-line textarea (auto-grow up to 200px) in a short viewport the old
          shrinkable container got compressed while the textarea kept its height and
          overflowed over the widget zone below it (measured 139px overlap at 390x420,
          2026-11-15). Session view keeps the old behavior (compact/stacked + bottomMode
          folding already handle short viewports there). */}
      <div ref={bottomComposerRef} className={`relative flex min-h-0 flex-col${isEmptyNew ? " shrink-0" : ""}`}>
        {!isEmptyNew && (
          <div
            style={{
              position: "absolute",
              bottom: "100%",
              left: 0,
              // Centred over the transcript's column: the minimap and the scrollbar's gutter stay out.
              right: `calc(${isMobile || isCompact ? 0 : CHAT_MINIMAP_WIDTH}px + var(--chat-scrollbar, 0px))`,
              display: "flex",
              justifyContent: "center",
              paddingBottom: 10,
              pointerEvents: "none",
              zIndex: 20,
            }}
          >
            <button
              type="button"
              className={`chat-scroll-to-bottom${showScrollToBottom && !pendingScrollRestore ? " is-visible" : ""}`}
              title={t("chat.scrollToLatest")}
              aria-label={t("chat.scrollToLatest")}
              onClick={() => scrollToBottom("smooth")}
            >
              <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <path d="M12 5v14M5 12l7 7 7-7" />
              </svg>
            </button>
          </div>
        )}
        {isEmptyNew && (
          <div className="mb-3 w-full" style={{ paddingLeft: 16, paddingRight: 16 }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto", fontFamily: "var(--font-mono)" }}>
              <div style={{ display: "flex", alignItems: "center", gap: isMobile ? 7 : 10, minWidth: 0, flex: 1, lineHeight: 1.4, overflow: "hidden" }}>
                <Image src={withBasePath("/icons/apple-touch-icon.png")} width={32} height={32} alt="" priority style={{ flexShrink: 0 }} />
                <span style={{ fontSize: 22, color: "var(--text)", fontWeight: 700, flexShrink: 0, whiteSpace: "nowrap" }}>Pi Web</span>
                <UpdateStatusPill cwd={newSessionCwd ?? ""} />
              </div>
              <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 2, flexShrink: 0 }}>
                <span style={{ fontSize: 11, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                  web <span style={{ color: "var(--text)" }}>v{process.env.NEXT_PUBLIC_APP_VERSION ?? "0.0.0"}</span>
                </span>
                <span style={{ fontSize: 11, color: "var(--text-muted)", whiteSpace: "nowrap" }}>
                  pi <span style={{ color: "var(--text)" }}>v{process.env.NEXT_PUBLIC_PI_VERSION ?? "0.0.0"}</span>
                </span>
              </div>
            </div>
          </div>
        )}
        {isEmptyNew && (workspaceOptions.length > 0 || hasNewSessionWorkspacePicker || backendOptions.length > 0 || backendExtraOptions.length > 0 || backendRescanable || hasNewSessionSelectors) && (
          // 820px content column + symmetric 16px gutters (inside the widened max) → inner
          // content left edge lands on the same centerline as the composer/cards (2026-11-15).
          <div className="mx-auto mb-3 w-full" style={{ maxWidth: "calc(var(--chat-content-max-width, 820px) + 32px)", paddingLeft: 16, paddingRight: 16 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontFamily: "var(--font-mono)", fontSize: 12 }}>
              {/* Workspace selection (before Backend): defaults to the current cwd; choosing
                  only stages a target and doesn't switch immediately — after sending creates
                  the session, AppShell switches into the target workspace and opens the new
                  session. */}
              {(workspaceOptions.length > 0 || hasNewSessionWorkspacePicker) && (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0, maxWidth: "100%" }}>
                  <span style={{ color: "var(--text-muted)" }}>{t("chat.newSessionWorkspace")}</span>
                  {hasNewSessionWorkspacePicker ? (
                    // Extension takeover: same trigger look, but the list/actions are the
                    // sidebar's projects menu (hidden filter, pinned order, activity, browse).
                    <ExtSlot
                      name="newSessionWorkspacePicker"
                      extra={{ cwd: newSessionCwd, selected: newSessionWorkspace ?? newSessionCwd ?? null, isMobile }}
                    />
                  ) : (
                    <WorkspaceSelect
                      showLabel={false}
                      options={workspaceOptions}
                      value={newSessionWorkspace ?? newSessionCwd ?? ""}
                      onChange={(cwd) => onNewSessionWorkspaceChange?.(cwd)}
                    />
                  )}
                </span>
              )}
              {/* Extension pickers (branch/worktree pickers etc.): slot rendering wraps no
                  box (renders a fragment, the picker itself is a flex child), keeping the
                  flexWrap layout intact; the intent bar wraps to the next line via
                  flexBasis:100%. extra only feeds data {cwd,isMobile} (slot extra red
                  line); all writes live in newSessionPreparers. */}
              {hasNewSessionSelectors && (
                <ExtSlot name="newSessionSelectors" extra={{ cwd: newSessionCwd, isMobile }} />
              )}
              {(backendOptions.length > 0 || backendExtraOptions.length > 0 || backendRescanable) && (
                <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0, maxWidth: "100%" }}>
                  <span style={{ color: "var(--text-muted)" }}>{t("chat.newSessionBackend")}</span>
                  <BackendSelector
                    options={backendOptions}
                    value={sessionBackend}
                    onChange={(next) => {
                      setSessionBackend(next);
                      setWorkspaceBackend(backendWorkspace, next);
                    }}
                    onOpen={checkBackendClis}
                    cliChecks={backendCliChecks}
                    note={backendRescanNote}
                    onRescan={backendRescanable ? () => { void rescanBackends(); } : undefined}
                    rescanning={backendsRescanning}
                    onUpdateCli={(providerType) => openAgentManager({ view: "backends", providerType, update: true })}
                    actions={[
                      { key: "manage-agents", label: t("chat.manageAgents"), onClick: () => openAgentManager({ view: "backends" }), primary: true },
                      ...backendExtraOptions.map((item) => ({
                        key: `ext:${item.id}`,
                        label: item.meta?.label ?? item.id,
                        onClick: () => item.meta?.onClick?.(),
                      })),
                    ]}
                  />
                </span>
              )}
              {(() => {
                // Per-session detach toggle: only for a backend that opted in AND a
                // host whose agent-starter has a runner (otherwise the choice would
                // silently fall back to a plain child).
                const selected = backendOptions.find((b) => b.type === sessionBackend);
                const supported = Boolean(selected?.detachable) && detachSupport?.available === true;
                if (!supported) return null;
                return (
                  <DetachedToggle
                    checked={detachNewSession}
                    onChange={setDetachNewSession}
                    runner={detachSupport?.runner}
                  />
                );
              })()}
              <DelayedSendControl value={delayedSend} onChange={setDelayedSend} />
              {backendRescanNote && (
                <span style={{ color: "var(--text-dim)", fontSize: 11 }}>{backendRescanNote}</span>
              )}
            </div>
          </div>
        )}
        {/* Extension widgets appear in only two places: the desktop bottom status shelf
            (ExtensionStatusBar below) and the mobile ⓘ/+ InfoSheet (ChatInput). They used
            to render another copy above/below the input per placement, duplicating the
            status shelf (the same widget twice, one above and one below) — since collapsed;
            placement only survives as the direction icon on the status shelf trigger. */}
        {chatInputElement}
        {/* Mobile: the status shelf as a whole is not persistent (the input bar is the
            bottom-most persistent element); changes go through a toast, details live in
            ChatInput's ⓘ sheet. Desktop keeps the status shelf.
            docs/pi-web-mobile-input-wechat-plan.md §6 */}
        {isMobile
          ? <ExtensionStatusToast statuses={extensionStatuses} />
          : (
            <div style={{ flexShrink: 0, minWidth: 0, marginRight: showsMinimapRail ? CHAT_MINIMAP_WIDTH : 0 }}>
              <ExtensionStatusBar statuses={extensionStatuses} widgets={extensionWidgets} footer={extensionFooter} onFooterResize={resizeExtensionFooter} onCommand={handleSend} commandsDisabled={sessionBusy} />
            </div>
          )}
      </div>
      {/* The minimap's rail runs the chat's full height, beside the composer
          as well as the transcript (#2088): the composer's right padding and
          the transcript's spacer above keep its room. */}
      {showsMinimapRail && (
        <div style={{ position: "absolute", top: 0, right: 0, bottom: 0, display: "flex", width: CHAT_MINIMAP_WIDTH }}>
          {pendingScrollRestore ? null : (
            <ChatMinimap
              messages={displayMessages}
              streamingMessage={streamState.streamingMessage}
              scrollContainer={scrollContainerRef}
              messageRefs={messageRefs}
              onRevealHistory={revealHistoryForMinimap}
              jumpTo={jumpTo}
              turnsBefore={visibleEarlierTurnCount}
              turnAnchors={turnAnchors}
              messageLabels={displayMessageLabels}
            />
          )}
        </div>
      )}
      {isMobile && !panel && (
        <MobileMinimap
          open={mobileMinimapOpen}
          onClose={() => onMobileMinimapClose?.()}
          messages={displayMessages}
          getStreamingMessage={() => streamState.streamingMessage}
          scrollContainer={scrollContainerRef}
          jumpTo={jumpTo}
          rowElements={rowElements}
          messageKeys={displayMessageKeys}
          turnsBefore={visibleEarlierTurnCount}
          turnAnchors={turnAnchors}
          messageLabels={displayMessageLabels}
        />
      )}
      {/* Fork welcome layout: no filler here on purpose. The top widget zone is
          flex-1 and absorbs the free space above the composer; a second filler
          splits that space and lifts the composer off the bottom. Upstream keeps
          reintroducing this line in merges - resolve by deleting it (01b51d67c). */}
      {coldExportPickerOpen && (
        <DirectoryPicker
          busy={coldActionBusy}
          error={coldActionError}
          initialPath={session?.cwd || undefined}
          onCancel={() => { setColdExportPickerOpen(false); setColdActionError(null); }}
          onSelect={(path) => void exportColdToDir(path)}
        />
      )}
      {forkPickerOpen && (
        <DirectoryPicker
          busy={forkPickerBusy}
          error={forkPickerError}
          onCancel={() => {
            setForkPickerOpen(false);
            setForkPickerError(null);
          }}
          onSelect={(path) => void handleForkPick(path)}
        />
      )}
      {/* New-session welcome-page widget zone · bottom (the old filler spot below the
          composer; returns an equivalent filler div when nothing is visible, so layout
          stays byte-identical) + the customize panel singleton (portal to body). */}
      {isEmptyNew && (
        <NewSessionWidgetZone
          area="bottom"
          cwd={newSessionCwd}
          onEdit={() => setNswCustomizeOpen(true)}
        />
      )}
      {isEmptyNew && nswCustomizeOpen && (
        <NewSessionWidgetsCustomize onClose={() => setNswCustomizeOpen(false)} />
      )}
      {messageMenu.element}
    </div>
    </WebCardContext.Provider>
  );
}

// The reply being streamed: the one part of the chat a chunk re-renders.
function SideChatDivider({ hasInherited, expanded, onToggle }: {
  hasInherited: boolean;
  expanded: boolean;
  onToggle: () => void;
}) {
  const { t } = useI18n();
  return (
    // Bottom margin only: the row above keeps its own gap (useSkipOffscreenRows).
    <div role="separator" className="mb-4 flex items-center gap-3 text-xs" style={{ color: "var(--text-dim)" }}>
      <span className="h-px flex-1" style={{ background: "var(--border)" }} />
      {hasInherited ? (
        <button
          type="button"
          onClick={onToggle}
          aria-expanded={expanded}
          className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-transparent px-2 py-0.5 text-xs transition-colors hover:border-[var(--border)] hover:text-[var(--text)]"
          style={{ color: "var(--text-dim)", background: "transparent" }}
        >
          <span aria-hidden="true">{expanded ? "▾" : "▸"}</span>
          <span>{expanded ? t("sideChat.hideInherited") : t("sideChat.showInherited")}</span>
        </button>
      ) : (
        <span>{t("sideChat.divider")}</span>
      )}
      <span className="h-px flex-1" style={{ background: "var(--border)" }} />
    </div>
  );
}

// A one-line notice is exactly as tall as its entrance animation pins it, and
// its line sits dead centre: the two 1px borders, a 21px line box (14px at
// line-height 1.5) and this padding twice add up to 60px. Letting the card's
// min-height take the leftover instead leaves the top-aligned text 4.5px above
// the centre, since the rest of the leftover stays under it.
const NOTICE_MIN_HEIGHT_PX = 60;
const NOTICE_LINE_BOX_PX = 21;
const NOTICE_TEXT_PADDING_Y_PX = (NOTICE_MIN_HEIGHT_PX - 2 - NOTICE_LINE_BOX_PX) / 2;
// Toast 整体高度上限；文本区高度上限 = 整体上限 - 上下边框（全局 box-sizing: border-box，
// 文本区的 max-height 已包含它自己的上下 padding，不能再减一次）
const NOTICE_MAX_HEIGHT_PX = 500;
const NOTICE_TEXT_MAX_HEIGHT_PX = NOTICE_MAX_HEIGHT_PX - 2;

// Vertical distance (px) an upward swipe must cover before the toast is dismissed.
const NOTICE_SWIPE_DISMISS_PX = 40;

function currentSelectionText(): string {
  try {
    return window.getSelection()?.toString() ?? "";
  } catch {
    return "";
  }
}

/** A message's plain text: its string content, or its text blocks joined. */
function contextMenuText(message: AgentMessage): string {
  const content = (message as { content?: unknown }).content;
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .filter((block): block is { type: "text"; text: string } =>
      typeof block === "object" && block !== null
      && (block as { type?: unknown }).type === "text"
      && typeof (block as { text?: unknown }).text === "string")
    .map((block) => block.text)
    .join("\n");
}

/** The card's accent, carried by its dot (the text itself stays muted). */
function noticeAccentColor(type: NoticeItem["type"]): string {
  return type === "error"
    ? "#ef4444"
    : type === "warning"
      ? "#d97706"
      : type === "success"
        ? "#10b981"
        : "var(--accent)";
}

/** A notice's text: prose, the runs of block characters a terminal QR code is drawn with
 * (#755) and the http(s) links it carries. */
function NoticeMessageParts({ text }: { text: string }) {
  return (
    <>
      {splitNoticeText(text).map((part, partIndex) => part.kind === "art" ? (
        <span
          key={partIndex}
          style={{
            display: "inline-block",
            verticalAlign: "top",
            maxWidth: "100%",
            overflowX: "auto",
            whiteSpace: "pre",
            fontFamily: "Menlo, Consolas, 'DejaVu Sans Mono', monospace",
            lineHeight: 1,
            color: "var(--text)",
          }}
        >
          {part.text}
        </span>
      ) : <Fragment key={partIndex}>{splitNoticeLinks(part.text).map((piece, pieceIndex) => piece.kind === "link" ? (
        <a
          key={`${partIndex}-${pieceIndex}`}
          href={piece.text}
          target="_blank"
          rel="noopener noreferrer"
          style={{ color: "var(--accent)", textDecoration: "underline", textUnderlineOffset: 2, wordBreak: "break-all" }}
        >
          {piece.text}
        </a>
      ) : piece.text)}</Fragment>)}
    </>
  );
}

/** A multi-line notice (a command's list or help text) as a floating window rather than a
 * toast: `data-ext-float` hands it to aiti-float — drag by the title bar, resize at the
 * edges, ⛶ maximize, position remembered — and it stays until ✕ (see NoticeItem.sticky).
 * The first line is the title bar, the rest the scrolling body; without aiti-float it
 * renders as a taller card in the shelf and nothing breaks. */
function NoticeFloatCard({ notice, onAskAi, onDismiss }: {
  notice: NoticeItem;
  onAskAi?: (message: string) => void;
  onDismiss?: (id: string) => void;
}) {
  const { t } = useI18n();
  const [titleLine, ...rest] = notice.message.split("\n");
  const body = rest.join("\n").replace(/^\n+|\n+$/g, "");
  const color = noticeAccentColor(notice.type);
  return (
    <div
      data-ext-float="1"
      data-ext-float-pos="asis"
      data-ext-float-full="1"
      data-ext-float-key="pi-web-notice"
      data-ext-float-min-w={320}
      data-ext-float-min-h={120}
      className="notice-shelf-item"
      style={{
        display: "flex",
        flexDirection: "column",
        width: "min(100%, 620px)",
        maxHeight: NOTICE_MAX_HEIGHT_PX,
        overflow: "hidden",
        borderRadius: 14,
        border: "1px solid color-mix(in srgb, var(--border) 70%, transparent)",
        background: "var(--bg)",
        color: "var(--text-muted)",
        boxShadow: "0 1px 2px rgba(15,23,42,0.05), 0 10px 28px -14px rgba(15,23,42,0.24)",
        fontSize: 14,
        lineHeight: 1.5,
        pointerEvents: "auto",
        animation: notice.exiting
          ? "notice-window-out 0.18s ease-in forwards"
          : "notice-window-in 0.18s ease-out",
      }}
    >
      {/* Title bar: the drag handle aiti-float picks up (buttons inside stay clickable). */}
      <div
        data-ext-float-drag="1"
        style={{ display: "flex", alignItems: "center", gap: 10, flexShrink: 0, padding: "10px 12px 8px" }}
      >
        <span
          aria-hidden="true"
          style={{ width: 7, height: 7, borderRadius: "50%", background: color, flexShrink: 0 }}
        />
        <span
          title={titleLine}
          style={{
            flex: 1,
            minWidth: 0,
            overflow: "hidden",
            textOverflow: "ellipsis",
            whiteSpace: "nowrap",
            fontSize: 13,
            fontWeight: 650,
            color: "var(--text)",
          }}
        >
          {titleLine}
        </span>
        {(notice.type === "error" || notice.type === "warning") && onAskAi && (
          <button
            type="button"
            onClick={() => onAskAi(notice.message)}
            title={t("chat.noticeAskAiTitle")}
            style={{
              flexShrink: 0,
              padding: "2px 10px",
              fontSize: 12,
              lineHeight: 1.5,
              borderRadius: 999,
              border: "1px solid color-mix(in srgb, var(--border) 80%, transparent)",
              background: "color-mix(in srgb, var(--bg) 90%, var(--accent) 10%)",
              color: "var(--accent)",
              cursor: "pointer",
              whiteSpace: "nowrap",
            }}
          >
            {t("chat.noticeAskAi")}
          </button>
        )}
        {onDismiss && (
          <button
            type="button"
            aria-label={t("common.close")}
            title={t("common.close")}
            onClick={() => onDismiss(notice.id)}
            style={{
              flexShrink: 0,
              background: "none",
              border: "none",
              color: "var(--text-dim)",
              cursor: "pointer",
              fontSize: 13,
              lineHeight: 1,
              padding: "4px 2px",
            }}
          >
            ✕
          </button>
        )}
      </div>
      {body && (
        <div
          data-notice-scroll="1"
          tabIndex={0}
          style={{
            flex: 1,
            minHeight: 0,
            overflowY: "auto",
            scrollbarWidth: "thin",
            whiteSpace: "pre-line",
            wordBreak: "break-word",
            padding: "0 12px 10px",
          }}
        >
          <NoticeMessageParts text={body} />
        </div>
      )}
    </div>
  );
}

/** One toast card: tap anywhere to dismiss, flick up to dismiss, ✕ in the corner. */
function NoticeToastCard({ notice, floating = false, onPauseChange, onAskAi, onDismiss }: {
  notice: NoticeItem;
  floating?: boolean;
  onPauseChange?: Dispatch<SetStateAction<string | null>>;
  onAskAi?: (message: string) => void;
  onDismiss?: (id: string) => void;
}) {
  const { t } = useI18n();
  const cardRef = useRef<HTMLDivElement | null>(null);
  // Follow-finger feedback while flicking up; reset (spring back) when the swipe is too short.
  const [dragY, setDragY] = useState(0);
  const [dragging, setDragging] = useState(false);
  // Mutable gesture bookkeeping — native listeners (non-passive, to allow preventDefault)
  // write here, click/touch handlers read here. Kept in a ref so nothing re-subscribes.
  const gestureRef = useRef({ active: false, startX: 0, startY: 0, insideText: false, dragged: false, swiped: false });

  useEffect(() => {
    const el = cardRef.current;
    if (!el || !onDismiss) return;
    const gesture = gestureRef.current;
    const onTouchStart = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!touch) return;
      gesture.active = true;
      gesture.swiped = false;
      gesture.dragged = false;
      gesture.startX = touch.clientX;
      gesture.startY = touch.clientY;
      // A touch inside the text area scrolls the text (native); only the rest of the card flicks.
      gesture.insideText = !!(event.target instanceof Element && event.target.closest("[data-notice-scroll]"));
    };
    const onTouchMove = (event: TouchEvent) => {
      if (!gesture.active || gesture.insideText) return;
      const touch = event.touches[0];
      if (!touch) return;
      const dx = touch.clientX - gesture.startX;
      const dy = touch.clientY - gesture.startY;
      if (dy < 0 && Math.abs(dy) > Math.abs(dx)) {
        // Upward flick on the card: follow the finger and keep the page from scrolling along.
        gesture.dragged = true;
        event.preventDefault();
        setDragging(true);
        setDragY(Math.max(dy, -NOTICE_SWIPE_DISMISS_PX * 2));
      }
    };
    const onTouchEnd = () => {
      if (!gesture.active) return;
      gesture.active = false;
      setDragging(false);
      if (!gesture.dragged) return;
      gesture.swiped = true;
      gesture.dragged = false;
      setDragY((current) => {
        if (-current >= NOTICE_SWIPE_DISMISS_PX) onDismiss?.(notice.id);
        return 0;
      });
    };
    const onTouchCancel = () => {
      gesture.active = false;
      gesture.dragged = false;
      setDragging(false);
      setDragY(0);
    };
    el.addEventListener("touchstart", onTouchStart, { passive: true });
    el.addEventListener("touchmove", onTouchMove, { passive: false });
    el.addEventListener("touchend", onTouchEnd, { passive: true });
    el.addEventListener("touchcancel", onTouchCancel, { passive: true });
    return () => {
      el.removeEventListener("touchstart", onTouchStart);
      el.removeEventListener("touchmove", onTouchMove);
      el.removeEventListener("touchend", onTouchEnd);
      el.removeEventListener("touchcancel", onTouchCancel);
    };
  }, [notice.id, onDismiss]);

  const handleClick = (event: ReactMouseEvent) => {
    if (!onDismiss) return;
    const target = event.target instanceof Element ? event.target : null;
    // Links and buttons (Ask AI, ✕) keep their own behaviour
    if (target?.closest("a, button")) return;
    // The touchend of a flick lands here too — it already dismissed or sprang back
    if (gestureRef.current.swiped) {
      gestureRef.current.swiped = false;
      return;
    }
    // Selecting text to copy is not a dismiss tap
    if (currentSelectionText()) return;
    onDismiss(notice.id);
  };

  const color = noticeAccentColor(notice.type);
  const lift = Math.min(-dragY, NOTICE_SWIPE_DISMISS_PX);
  // A notice lets go of its own hold only: the pointer may already rest on another.
  const letGo = () => onPauseChange?.((held) => (held === notice.id ? null : held));
  return (
    <div
      ref={cardRef}
      className="notice-shelf-item"
      onClick={onDismiss ? handleClick : undefined}
      onMouseEnter={() => onPauseChange?.(notice.id)}
      // A click focuses the text too, but its focus holds no notice: it stays when the
      // pointer leaves, and the notice would never go. The keyboard's does, and so does
      // a tap where nothing hovers: a phone has no other way to keep one for reading.
      onMouseLeave={(event) => {
        if (!event.currentTarget.querySelector(":focus-visible")) letGo();
      }}
      onFocus={(event) => {
        if (event.target.matches(":focus-visible") || !window.matchMedia?.("(hover: hover)").matches) onPauseChange?.(notice.id);
      }}
      onBlur={(event) => {
        if (!event.currentTarget.matches(":hover")) letGo();
      }}
      style={{
        display: "flex",
        // Top-align children so the type dot sits by the first line on multi-line toasts
        alignItems: "flex-start",
        gap: 10,
        minHeight: NOTICE_MIN_HEIGHT_PX,
        height: "auto",
        // Overall height cap: overflow is handled by inner scrolling in the text
        // area (see the span's overflowY below); the container itself stays hidden,
        // keeping the dot pinned at the top instead of scrolling with the text
        maxHeight: NOTICE_MAX_HEIGHT_PX,
        // The floating wrapper is pointerEvents:"none" (click-through by design),
        // so the toast itself must opt back into interactivity or hover events never reach it
        pointerEvents: "auto",
        marginBottom: 0,
        overflow: "hidden",
        borderRadius: 14,
        border: "1px solid color-mix(in srgb, var(--border) 70%, transparent)",
        background: "var(--bg)",
        color: "var(--text-muted)",
        width: "fit-content",
        maxWidth: "min(100%, 620px)",
        boxShadow: floating
          ? "0 1px 2px rgba(15,23,42,0.05), 0 10px 28px -14px rgba(15,23,42,0.24)"
          : "0 1px 2px rgba(15,23,42,0.04), 0 8px 24px -12px rgba(15,23,42,0.10)",
        fontSize: 14,
        lineHeight: 1.5,
        transformOrigin: "top right",
        transform: dragY !== 0 ? `translateY(${dragY}px)` : undefined,
        transition: dragging ? "none" : "transform 0.16s ease",
        opacity: dragging ? Math.max(0.5, 1 - (lift / NOTICE_SWIPE_DISMISS_PX) * 0.5) : undefined,
        cursor: onDismiss ? "pointer" : undefined,
        // Use backwards fill for the entrance animation so height styles return to
        // inline styles once it finishes; otherwise the keyframe's fixed 60px would
        // stick around in fill mode and permanently clamp the expanded toast
        animation: notice.exiting
          ? "notice-shelf-out 0.18s ease-in forwards"
          : "notice-shelf-in 0.18s ease-out backwards",
        padding: "0 12px",
      }}
    >
      <span
        style={{
          width: 7,
          height: 7,
          borderRadius: "50%",
          background: color,
          flexShrink: 0,
          // Align with the optical center of the first text line: the text's
          // vertical padding + (21px line box - 7px dot) / 2
          marginTop: NOTICE_TEXT_PADDING_Y_PX + 7,
        }}
      />
      {/* Full text by default: pre-line preserves \n (nowrap/normal collapse
          newlines into spaces) and long lines wrap instead of truncating;
          content taller than the cap scrolls inside the text area */}
      <span
        tabIndex={0}
        style={{ padding: `${NOTICE_TEXT_PADDING_Y_PX}px 0`, minWidth: 0, maxWidth: "100%", maxHeight: NOTICE_TEXT_MAX_HEIGHT_PX, overflowY: "auto", scrollbarWidth: "thin", whiteSpace: "pre-line", wordBreak: "break-word" }}
        data-notice-scroll="1"
      >
        <NoticeMessageParts text={notice.message} />
      </span>
      {(notice.type === "error" || notice.type === "warning") && onAskAi && (
        <button
          type="button"
          onClick={() => onAskAi(notice.message)}
          title={t("chat.noticeAskAiTitle")}
          style={{
            flexShrink: 0,
            alignSelf: "flex-start",
            // Optically centre on the first text line: the compact button is
            // ~22px tall against the 21px line box, so it starts a hair above it.
            marginTop: NOTICE_TEXT_PADDING_Y_PX - 1,
            padding: "2px 10px",
            fontSize: 12,
            lineHeight: 1.5,
            borderRadius: 999,
            border: "1px solid color-mix(in srgb, var(--border) 80%, transparent)",
            background: "color-mix(in srgb, var(--bg) 90%, var(--accent) 10%)",
            color: "var(--accent)",
            cursor: "pointer",
            whiteSpace: "nowrap",
          }}
        >
          {t("chat.noticeAskAi")}
        </button>
      )}
      {onDismiss && (
        <button
          type="button"
          aria-label={t("common.close")}
          title={t("common.close")}
          onClick={(event) => {
            event.stopPropagation();
            onDismiss(notice.id);
          }}
          style={{
            flexShrink: 0,
            alignSelf: "flex-start",
            marginTop: NOTICE_TEXT_PADDING_Y_PX - 1,
            background: "none",
            border: "none",
            color: "var(--text-dim)",
            cursor: "pointer",
            fontSize: 13,
            lineHeight: 1,
            padding: "4px 2px",
          }}
        >✕</button>
      )}
    </div>
  );
}

function NoticeShelf({ notices, floating = false, align = "left", onPauseChange, onAskAi, onDismiss }: { notices: NoticeItem[]; floating?: boolean; align?: "left" | "right"; onPauseChange?: Dispatch<SetStateAction<string | null>>; onAskAi?: (message: string) => void; onDismiss?: (id: string) => void }) {
  if (notices.length === 0) return null;
  return (
    <div
      style={{
        display: "flex",
        flexDirection: "column",
        alignItems: align === "right" ? "flex-end" : "stretch",
        marginBottom: floating ? 0 : 10,
        // Never taller than the box it floats in, the transcript's above the
        // composer: a stack that does not fit scrolls there (#1780). The scroll
        // box clips, so its padding keeps the cards' shadows inside it.
        ...(floating ? {
          maxHeight: "100%",
          overflowY: "auto",
          overscrollBehavior: "contain",
          scrollbarWidth: "thin",
          padding: "4px 12px 24px",
          marginTop: -4,
          marginLeft: -12,
          marginRight: -12,
        } as const : {}),
      }}
    >
      {notices.map((notice, index) => (
        <div key={notice.id} style={{ marginBottom: index === notices.length - 1 ? 0 : 6 }}>
          {notice.sticky
            ? <NoticeFloatCard notice={notice} onAskAi={onAskAi} onDismiss={onDismiss} />
            : <NoticeToastCard notice={notice} floating={floating} onPauseChange={onPauseChange} onAskAi={onAskAi} onDismiss={onDismiss} />}
        </div>
      ))}    </div>
  );
}

type ExtensionDialogRequest = Extract<ExtensionUiRequest, { method: "select" | "confirm" | "input" | "editor" }>;

function getExtensionDialogSummary(request: ExtensionDialogRequest): string | undefined {
  if (request.method === "select" && request.options.length > 0) return stripAnsi(request.options[0]);
  if (request.method === "confirm") {
    const firstLine = stripAnsi(request.message).split("\n").find((line) => line.trim());
    return firstLine?.trim();
  }
  return undefined;
}

/** "+N more": requests of the same kind queued behind the one on screen, each shown once that one closes. */
function ExtensionWaitingCount({ count }: { count: number }) {
  const { t } = useI18n();
  if (count <= 0) return null;
  return (
    <span style={{ fontSize: 11, fontWeight: 650, color: "var(--accent)", whiteSpace: "nowrap", flexShrink: 0 }}>
      {t("chat.extensionMoreWaiting", { count })}
    </span>
  );
}

/** Corner brackets pointing outward; when expanded they point inward (restore). */
function ExtensionSizeIcon({ expanded }: { expanded: boolean }) {
  return (
    <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      {expanded
        ? <path d="M3.5 1v2.5H1M6.5 1v2.5H9M6.5 9v-2.5H9M3.5 9v-2.5H1" />
        : <path d="M1 3.5V1h2.5M6.5 1H9v2.5M9 6.5V9H6.5M3.5 9H1V6.5" />}
    </svg>
  );
}

function ExtensionDialog({
  request,
  waitingCount,
  sessionId,
  onRespond,
}: {
  request: ExtensionDialogRequest;
  /** Further dialogs queued behind this one; each opens after this one is answered. */
  waitingCount: number;
  sessionId?: string;
  onRespond: (request: ExtensionDialogRequest, response: { value: string } | { confirmed: boolean } | { cancelled: true }) => void;
}) {
  const { t } = useI18n();
  const [value, setValue] = useState(request.method === "editor" ? request.prefill ?? "" : "");
  const [collapsed, setCollapsed] = useState(false);
  // A dialog that just appeared ignores a dismissal for a moment (DIALOG_DISMISS_GRACE_MS):
  // a tap or a back gesture under way when it opened is not an answer to it. Re-armed for
  // each request, since the head of the queue changes without the component unmounting.
  const [dismissArmed, setDismissArmed] = useState(false);
  useEffect(() => {
    setDismissArmed(false);
    const timer = setTimeout(() => setDismissArmed(true), DIALOG_DISMISS_GRACE_MS);
    return () => clearTimeout(timer);
  }, [request.id]);
  // Dialogs open at the historical width and grow only when their own content cannot
  // fit (a code block or table that would scroll sideways), so no extension has to ask
  // for room. The maximize button is the user's own override for this dialog (#947).
  const dialogRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [fitWidth, setFitWidth] = useState<number | null>(null);
  const [full, setFull] = useState(false);
  const toggleFull = useCallback(() => setFull((prev) => !prev), []);
  const [now, setNow] = useState(() => Date.now());
  const focusFirstOption = useCallback((element: HTMLDivElement | null) => element?.focus(), []);
  const summary = getExtensionDialogSummary(request);
  const remainingSeconds = request.expiresAt === undefined
    ? null
    : Math.max(0, Math.ceil((request.expiresAt - now) / 1000));

  useLayoutEffect(() => {
    if (collapsed) return;
    const dialog = dialogRef.current;
    const title = titleRef.current;
    const body = bodyRef.current;
    if (!dialog || !title || !body) return;
    let disposed = false;
    const fit = () => {
      if (disposed) return;
      // The title is Markdown too, and `select` has no message: its table or fence is often there.
      const blocks = [title, body].flatMap((part) => Array.from(part.querySelectorAll<HTMLElement>("pre, .markdown-table-wrap")));
      if (blocks.length === 0) return;
      // Code fences wrap their long lines; measured unwrapped, they still widen
      // the dialog as far as the screen allows and wrap only past that. The
      // class is an attribute change, which the observer below does not watch.
      dialog.classList.add("extension-dialog-measuring");
      const overflows = blocks.map((block) => block.scrollWidth - block.clientWidth);
      dialog.classList.remove("extension-dialog-measuring");
      const needed = fitExtensionDialogWidth(dialog.offsetWidth, overflows);
      // Only ever grow: shrinking again would make the dialog jump while it is read.
      if (needed !== null) setFitWidth((prev) => (prev !== null && prev >= needed ? prev : needed));
    };
    fit();
    // Highlighted code replaces its plain fallback after the first paint, and a web
    // font can change glyph widths once it arrives.
    // Not the whole dialog: its header's countdown changes every second.
    const mutations = new MutationObserver(fit);
    mutations.observe(title, { childList: true, subtree: true, characterData: true });
    mutations.observe(body, { childList: true, subtree: true, characterData: true });
    void document.fonts?.ready.then(fit);
    return () => {
      disposed = true;
      mutations.disconnect();
    };
  }, [collapsed]);

  useEffect(() => {
    if (request.expiresAt === undefined) return;
    // The server closes expired requests via extension_ui_closed.
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [request.expiresAt]);

  const countdown = remainingSeconds !== null && (
    <span style={{ fontSize: 11, color: "var(--text-dim)", whiteSpace: "nowrap", flexShrink: 0 }}>
      {t("chat.extensionExpiresIn", { seconds: remainingSeconds })}
    </span>
  );

  const submitValue = () => {
    if (request.method === "confirm") {
      onRespond(request, { confirmed: true });
    } else {
      onRespond(request, { value });
    }
  };

  return (
    <div
      onKeyDown={(event) => {
        if (event.key !== "Escape" || event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229) return;
        // Kept from bubbling even while the dialog is too new to be dismissed: an Escape
        // nothing handles stops the running agent (the global shortcut).
        event.preventDefault();
        event.stopPropagation();
        if (dismissArmed) onRespond(request, { cancelled: true });
      }}
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 90,
        display: "flex",
        alignItems: collapsed ? "flex-start" : "center",
        justifyContent: "center",
        padding: 20,
        pointerEvents: "none",
      }}
    >
      {collapsed ? (
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          aria-expanded={false}
          style={{
            pointerEvents: "auto",
            display: "flex",
            alignItems: "center",
            gap: 10,
            maxWidth: "min(560px, 100%)",
            width: "100%",
            padding: "10px 12px",
            border: "1px solid var(--border)",
            borderRadius: 8,
            background: "var(--bg)",
            boxShadow: "0 12px 32px rgba(0,0,0,0.18)",
            color: "var(--text)",
            cursor: "pointer",
            textAlign: "left",
          }}
        >
          <span style={{ fontSize: 11, fontWeight: 650, color: "var(--accent)", flexShrink: 0 }}>
            {t("chat.extensionPending")}
          </span>
          <span style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }}>
            {stripAnsi(request.title)}
          </span>
          {summary && (
            <span style={{ fontSize: 12, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "34%", flexShrink: 1 }}>
              {summary}
            </span>
          )}
          <ExtensionWaitingCount count={waitingCount} />
          {countdown}
          <span style={{ fontSize: 12, color: "var(--text-muted)", flexShrink: 0 }}>
            {t("chat.extensionExpand")}
          </span>
        </button>
      ) : (
      <div
        ref={dialogRef}
        role="dialog"
        aria-modal="true"
        className="motion-open-dialog"
        aria-label={stripAnsi(request.title)}
        style={{
          pointerEvents: "auto",
          // "Full" fills the content region above the composer: the overlay is inset:0 with
          // 20px padding, so 100% keeps that breathing room without covering the input.
          width: full ? "100%" : `min(${fitWidth ?? EXTENSION_DIALOG_BASE_WIDTH}px, 100%)`,
          maxHeight: full ? "100%" : "min(760px, 100%)",
          display: "flex",
          flexDirection: "column",
          border: "1px solid var(--border)",
          borderRadius: 8,
          background: "var(--bg)",
          boxShadow: "0 20px 60px rgba(0,0,0,0.28)",
          overflow: "hidden",
        }}
      >
        <div style={{ flexShrink: 1, minHeight: 0, display: "flex", alignItems: "flex-start", gap: 8, padding: "12px 14px", borderBottom: "1px solid var(--border)", maxHeight: "50vh", overflowY: "auto" }}>
          <div style={{ flex: 1, minWidth: 0 }}>
            {/* select/input/editor have no separate message field, so extensions put
                multi-line text, tables and fences here. Markdown like the confirm message
                and the options, with every line break and indent kept as pi's TUI shows them.
                The dialog's own height is content-driven (only max-height is set), so a
                percentage cap on the header never resolves — the cap is viewport-based
                and the header shrinks and scrolls (#890, fork). */}
            <div ref={titleRef} style={{ flexShrink: 1, minHeight: 0, color: "var(--text)", overflowWrap: "anywhere", maxHeight: "50vh", overflowY: "auto" }}>
              <MarkdownBody className="extension-dialog-title" keepTextLayout sessionId={sessionId}>{stripAnsi(request.title)}</MarkdownBody>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, marginTop: 3, color: "var(--text-dim)", fontSize: 11, fontFamily: "var(--font-mono)" }}>
              <span>{t("chat.extensionRequest")}</span>
              <ExtensionWaitingCount count={waitingCount} />
              {countdown}
            </div>
          </div>
          <button
            type="button"
            onClick={toggleFull}
            title={full ? t("chat.extensionRestoreSize") : t("chat.extensionMaximize")}
            aria-label={full ? t("chat.extensionRestoreSize") : t("chat.extensionMaximize")}
            style={{
              display: "grid",
              placeItems: "center",
              width: 28,
              height: 28,
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "var(--bg-panel)",
              color: "var(--text-muted)",
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            <ExtensionSizeIcon expanded={full} />
          </button>
          <button
            type="button"
            onClick={() => setCollapsed(true)}
            aria-expanded={true}
            title={t("chat.extensionCollapse")}
            aria-label={t("chat.extensionCollapse")}
            style={{
              display: "grid",
              placeItems: "center",
              width: 28,
              height: 28,
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "var(--bg-panel)",
              color: "var(--text-muted)",
              cursor: "pointer",
              flexShrink: 0,
            }}
          >
            <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
              <polyline points="2 3.5 5 6.5 8 3.5" />
            </svg>
          </button>
        </div>

        <div
          ref={bodyRef}
          style={{
            padding: 14,
            flex: "1 1 auto", minHeight: 0, overflowY: "auto",
          }}
        >
          {request.method === "confirm" && (
            <MarkdownBody sessionId={sessionId}>{stripAnsi(request.message)}</MarkdownBody>
          )}
          {request.method === "select" && (
            <div
              onKeyDown={(event) => {
                if (!["ArrowDown", "ArrowRight", "ArrowUp", "ArrowLeft", "Home", "End"].includes(event.key)) return;
                const buttons = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("[data-extension-option]"));
                const index = buttons.indexOf(event.target as HTMLElement);
                if (index < 0) return;
                event.preventDefault();
                const next = event.key === "Home" ? 0
                  : event.key === "End" ? buttons.length - 1
                  : (index + (event.key === "ArrowDown" || event.key === "ArrowRight" ? 1 : -1) + buttons.length) % buttons.length;
                buttons[next].focus({ preventScroll: true });
                buttons[next].scrollIntoView({ block: "nearest" });
              }}
              style={{ display: "grid", gap: 8 }}
            >
              {request.options.map((option, index) => (
                <div
                  key={option}
                  role="button"
                  tabIndex={0}
                  data-extension-option
                  aria-label={stripAnsi(option)}
                  ref={index === 0 ? focusFirstOption : undefined}
                  onClick={() => onRespond(request, { value: option })}
                  onKeyDown={(event) => {
                    if (event.key !== "Enter" && event.key !== " ") return;
                    event.preventDefault();
                    onRespond(request, { value: option });
                  }}
                  style={{
                    width: "100%",
                    padding: "9px 10px",
                    borderRadius: 7,
                    border: "1px solid var(--border)",
                    background: "var(--bg-panel)",
                    color: "var(--text)",
                    cursor: "pointer",
                    textAlign: "left",
                    fontSize: 13,
                    overflowWrap: "anywhere",
                    // Match the scroller's padding so keyboard navigation never parks the
                    // option flush against the edge, where whole-pixel scroll snapping and
                    // overflow clipping cut off its focus ring.
                    scrollMargin: 14,
                  }}
                >
                  <div inert>
                    <MarkdownBody sessionId={sessionId}>{stripAnsi(option)}</MarkdownBody>
                  </div>
                </div>
              ))}
            </div>
          )}
          {request.method === "input" && (
            <input
              autoFocus
              value={value}
              placeholder={request.placeholder}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) submitValue();
              }}
              style={{
                width: "100%",
                padding: "9px 10px",
                borderRadius: 7,
                border: "1px solid var(--border)",
                background: "var(--bg-panel)",
                color: "var(--text)",
                outline: "none",
                fontSize: 13,
              }}
            />
          )}
          {request.method === "editor" && (
            <textarea
              autoFocus
              value={value}
              onChange={(e) => setValue(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !e.nativeEvent.isComposing && e.nativeEvent.keyCode !== 229) submitValue();
              }}
              style={{
                width: "100%",
                minHeight: 220,
                padding: 10,
                borderRadius: 7,
                border: "1px solid var(--border)",
                background: "var(--bg-panel)",
                color: "var(--text)",
                outline: "none",
                resize: "vertical",
                fontSize: 13,
                lineHeight: 1.55,
                fontFamily: "var(--font-mono)",
              }}
            />
          )}
        </div>

        <div style={{ flexShrink: 0, display: "flex", justifyContent: "flex-end", gap: 8, padding: "10px 14px", borderTop: "1px solid var(--border)", background: "var(--bg-panel)" }}>
          <button
            autoFocus={request.method === "confirm" || (request.method === "select" && request.options.length === 0)}
            onClick={() => onRespond(request, { cancelled: true })}
            disabled={!dismissArmed}
            style={{
              padding: "6px 10px",
              borderRadius: 6,
              border: "1px solid var(--border)",
              background: "var(--bg)",
              color: "var(--text-muted)",
              cursor: dismissArmed ? "pointer" : "default",
              opacity: dismissArmed ? 1 : 0.5,
            }}
          >
             {t("chat.cancel")}
          </button>
          {request.method === "confirm" ? (
            <button
              onClick={submitValue}
              style={{
                padding: "6px 10px",
                borderRadius: 6,
                border: "1px solid var(--accent)",
                background: "var(--accent)",
                color: "var(--accent-contrast)",
                cursor: "pointer",
              }}
            >
               {t("chat.confirm")}
            </button>
          ) : request.method !== "select" ? (
            <button
              onClick={submitValue}
              style={{
                padding: "6px 10px",
                borderRadius: 6,
                border: "1px solid var(--accent)",
                background: "var(--accent)",
                color: "var(--accent-contrast)",
                cursor: "pointer",
              }}
            >
               {t("chat.submit")}
            </button>
          ) : null}
        </div>
      </div>
      )}
    </div>
  );
}

type ExtensionCustomRequest = Extract<ExtensionUiRequest, { method: "custom" }>;

function ExtensionCustomPanel({
  request,
  waitingCount,
  onInput,
  onResize,
  card,
}: {
  request: ExtensionCustomRequest;
  /** Further custom panels queued behind this one; each opens after this one closes. */
  waitingCount: number;
  onInput: (request: ExtensionCustomRequest, data: string) => void;
  /**
   * The panel holds this many terminal columns, and rows when it fills the chat area
   * (`request.fullscreen`): the component renders again to fit them.
   */
  onResize: (requestId: string, columns: number, rows?: number) => void;
  /** The command's web card draws the request instead of its TUI lines (ADR 0008). */
  card: {
    sessionId: string;
    onAnswer: (requestId: string, value: unknown) => void;
    onMessage: (requestId: string, message: unknown) => void;
    onFallBack: (requestId: string) => void;
  } | null;
}) {
  const { t } = useI18n();
  // The panel's keys come from xterm's own textarea; this is the same focus() the hidden
  // field used to offer, so the mount effect and the click handler stay unchanged. A card
  // focuses itself (its frame owns its controls), so this is a no-op there.
  const termFocusRef = useRef<(() => void) | null>(null);
  const focusPanel = () => termFocusRef.current?.();
  const [collapsed, setCollapsed] = useState(false);
  const displayLines = normalizeCustomPanelLines(request.lines);
  // xterm draws the frame the extension drew, so the only thing dropped here is pi's own
  // cursor marker (an APC sequence the emulator has no meaning for). The stripping and
  // space trimming above stay for the summary and the collapsed row.
  const frameLines = request.lines.map((line) => line.replace(TUI_CURSOR_MARKER_RE, ""));
  const fullscreen = request.fullscreen === true && !card;
  const summary = displayLines.map(stripAnsi).find((line) => line.trim())?.trim();
  // A phone's soft keyboard has no arrows or Esc, which most panels navigate with.
  // The panel is keyed by its request, so a pending CTRL or ALT ends with it.
  const showExtraKeys = useTerminalExtraKeysVisible();
  const { modifiers, consumeModifiers, toggleModifier } = useTerminalModifiers();
  const sendTyped = (data: string) => onInput(request, applyTerminalModifiers(data, consumeModifiers()));
  // pi's TUI never turns on application cursor mode, so the terminal it runs in sends
  // CSI arrows (`ESC [ A`), as a hardware arrow key does here (toTerminalKeyData).
  const sendExtraKey = (key: TerminalExtraKey) => onInput(request, terminalExtraKeySequence(key, consumeModifiers(), false));

  // pi renders a component to its terminal's width; here the panel is the terminal, so a
  // phone gets lines it can show whole instead of 92 columns shrunk to fit.
  const [panelElement, setPanelElement] = useState<HTMLDivElement | null>(null);
  const [rowsElement, setRowsElement] = useState<HTMLDivElement | null>(null);
  const [columns, setColumns] = useState<number | null>(null);
  // Fullscreen panels fill the chat area, so the extension also draws as many rows
  // as the page has room for (reported through extension_ui_resize).
  const rows = useTerminalRows(fullscreen ? rowsElement : null);
  useLayoutEffect(() => {
    if (!panelElement || card || collapsed) return;
    const measure = document.createElement("canvas").getContext("2d");
    const fit = () => {
      const style = getComputedStyle(panelElement);
      // The overlay's padding, and TerminalFrame's frame padding plus gutter.
      const available = panelElement.clientWidth
        - parseFloat(style.paddingLeft) - parseFloat(style.paddingRight) - 28;
      if (!measure || available <= 0) return;
      const mono = getComputedStyle(document.documentElement).getPropertyValue("--font-mono").trim() || "monospace";
      // At TerminalFrame's largest font: the count the panel can show without shrinking.
      measure.font = `13px ${mono}`;
      const cell = measure.measureText("0").width;
      if (cell > 0) setColumns(Math.max(20, Math.floor(available / cell)));
    };
    fit();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(fit);
    observer.observe(panelElement);
    return () => observer.disconnect();
  }, [panelElement, card, collapsed]);
  const requestId = request.id;
  useEffect(() => {
    // A card draws the request instead of its TUI lines, so there is no panel width to report.
    if (columns === null || card) return;
    // A window dragged narrower reports once it settles, not on every column it passes.
    const timer = setTimeout(
      () => onResize(requestId, columns, fullscreen && rows !== null ? rows : undefined),
      120,
    );
    return () => clearTimeout(timer);
  }, [columns, rows, fullscreen, card, onResize, requestId]);

  useEffect(() => {
    if (collapsed || card) return;
    // On a phone the extra keys navigate; focusing the terminal would open the soft
    // keyboard over the panel. A tap on the panel still focuses it for typing.
    if (showExtraKeys) return;
    // A panel can arrive with the page (a reload while a request is parked, or the session
    // opened from a link): the composer mounts in the same commit and its autofocus can run
    // after this effect, leaving the keys with the composer while the panel looks dead.
    // Take focus back on the next frame — twice at most, never a loop.
    focusPanel();
    const first = requestAnimationFrame(() => {
      focusPanel();
      requestAnimationFrame(() => {
        const active = document.activeElement;
        if (!active || active.tagName !== "TEXTAREA") return;
        if (!active.closest(".extension-terminal-frame")) focusPanel();
      });
    });
    return () => cancelAnimationFrame(first);
  }, [card, collapsed, showExtraKeys]);

  return (
    <div
      ref={setPanelElement}
      style={{
        position: "absolute",
        inset: 0,
        zIndex: 95,
        display: "flex",
        alignItems: collapsed ? "flex-start" : "center",
        justifyContent: "center",
        padding: fullscreen && !collapsed ? 0 : 20,
        pointerEvents: "none",
      }}
    >
      {collapsed ? (
        <button
          type="button"
          onClick={() => setCollapsed(false)}
          aria-expanded={false}
          style={{
            pointerEvents: "auto",
            display: "flex",
            alignItems: "center",
            gap: 10,
            maxWidth: "min(920px, 100%)",
            width: "100%",
            padding: "10px 12px",
            border: "1px solid var(--border)",
            borderRadius: 8,
            background: "var(--bg)",
            boxShadow: "0 12px 32px rgba(0,0,0,0.18)",
            color: "var(--text)",
            cursor: "pointer",
            textAlign: "left",
          }}
        >
          <span style={{ fontSize: 11, fontWeight: 650, color: "var(--accent)", flexShrink: 0 }}>
            {t("chat.extensionPending")}
          </span>
          <span style={{ fontSize: 13, fontWeight: 600, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1, minWidth: 0 }}>
            {t("chat.extensionPanel")}
          </span>
          {summary && (
            <span style={{ fontSize: 12, color: "var(--text-dim)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: "34%", flexShrink: 1 }}>
              {summary}
            </span>
          )}
          <ExtensionWaitingCount count={waitingCount} />
          <span style={{ fontSize: 12, color: "var(--text-muted)", flexShrink: 0 }}>
            {t("chat.extensionExpand")}
          </span>
        </button>
      ) : (
      <div
        role="dialog"
        className="extension-custom-panel motion-open-dialog"
        // aiti-float contract: the panel becomes draggable, resizable and maximizable, and
        // remembers its geometry. Its first child (this title bar) is the drag handle, and
        // the maximize button is injected beside Close. Small screens go full-bleed instead.
        data-ext-float="1"
        data-ext-float-full="1"
        data-ext-float-key="chat:extension-panel"
        // aiti-float snapshots the panel's size when it enhances; the terminal has not laid
        // out its rows at that instant, so the frame would be cut to a fixed 200px. Give the
        // first box the height this frame actually needs (a card does not need it).
        data-ext-float-h={card ? undefined : Math.min(760, 56 + frameLines.length * 20 + 24)}
        onClick={(event) => {
          if (!(event.target as HTMLElement).closest("button")) focusPanel();
        }}
        style={{
          pointerEvents: "auto",
          position: "relative",
          // The extension already wrapped its lines to the width it asked for; show them
          // whole when that is wider than the usual 920px instead of scrolling sideways.
          // A card lays itself out in the usual width.
          width: fullscreen ? "100%" : card ? "min(920px, 100%)" : "max-content",
          minWidth: fullscreen ? 0 : "min(920px, 100%)",
          maxWidth: "100%",
          ...(fullscreen ? { height: "100%" } : { maxHeight: "min(760px, 100%)" }),
          display: "flex",
          flexDirection: "column",
          border: "1px solid var(--border)",
          borderRadius: fullscreen ? 0 : 8,
          background: "var(--bg)",
          boxShadow: fullscreen ? "none" : "0 20px 60px rgba(0,0,0,0.28)",
          overflow: "hidden",
          outline: "none",
        }}
      >
        <div style={{ flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, padding: "10px 12px", borderBottom: "1px solid var(--border)" }}>
           <div style={{ color: "var(--text)", fontSize: 13, fontWeight: 650 }}>{t("chat.extensionPanel")}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <ExtensionWaitingCount count={waitingCount} />
            <button
              type="button"
              onClick={() => setCollapsed(true)}
              aria-expanded={true}
              title={t("chat.extensionCollapse")}
              aria-label={t("chat.extensionCollapse")}
              style={{
                display: "grid",
                placeItems: "center",
                width: 28,
                height: 28,
                borderRadius: 6,
                border: "1px solid var(--border)",
                background: "var(--bg-panel)",
                color: "var(--text-muted)",
                cursor: "pointer",
                flexShrink: 0,
              }}
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                <polyline points="2 3.5 5 6.5 8 3.5" />
              </svg>
            </button>
            <button
              // A card closes as its own cancel() would. A TUI component gets Esc: pi's cancel key,
              // the one extensions listen for (pi-system-prompt closes on Esc or q, not Ctrl+C).
              // One that ignores it stays open, so its keys go back to it.
              onClick={() => {
                if (card) {
                  card.onAnswer(request.id, undefined);
                  return;
                }
                onInput(request, "\x1b");
                focusPanel();
              }}
              style={{
                padding: "5px 9px",
                borderRadius: 6,
                border: "1px solid var(--border)",
                background: "var(--bg-panel)",
                color: "var(--text-muted)",
                cursor: "pointer",
                fontSize: 12,
              }}
            >
               {t("chat.close")}
            </button>
          </div>
        </div>
        {card ? (
          <div style={{ minHeight: 0, overflow: "auto" }}>
            <PluginUiCard
              sessionId={card.sessionId}
              request={request}
              title={summary || t("chat.extensionPanel")}
              onAnswer={card.onAnswer}
              onMessage={card.onMessage}
              onFallBack={card.onFallBack}
            />
          </div>
        ) : (
          <div
            ref={setRowsElement}
            style={{ minHeight: 0, display: "flex", ...(fullscreen ? { flex: "1 1 0", fontSize: 13, lineHeight: 1.2 } : null) }}
          >
            <TerminalFrame lines={frameLines} onData={sendTyped} focusRef={termFocusRef} fill={fullscreen} />
          </div>
        )}
        {!card && showExtraKeys && <TerminalExtraKeys modifiers={modifiers} onKey={sendExtraKey} onToggleModifier={toggleModifier} />}
      </div>
      )}
    </div>
  );
}

/** Lightweight streaming text extraction: AssistantMessage.content is a block array
 *  (text/thinking/toolCall); lightweight mode concatenates only text blocks — thinking/
 *  tool-call progress is not shown live (keeps zero parsing). Once complete, the message
 *  enters the history list and renders through the full MessageView with all blocks
 *  visible. */
