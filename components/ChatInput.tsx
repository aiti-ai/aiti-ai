"use client";

// Upstream #1902: message keys are typed (a key with no message fails tsc), so the
// thinking-level description map below is `MessageKey`, not bare strings.
import type { MessageKey } from "@/lib/i18n/types";
import type { Translate } from "@/lib/i18n/types";
import React, { useRef, useState, useCallback, useEffect, useLayoutEffect, useImperativeHandle, forwardRef, useSyncExternalStore, useMemo, KeyboardEvent } from "react";import type { BuiltinSlashCommandResult, CompactResultInfo, QueuedMessages, SlashCommandInfo } from "@/hooks/useAgentSession";
import type { QueueTrashItem } from "@/lib/queue-store";
import type { QueueEntry, QueueEntryInput } from "@/lib/composer/queue-api";
import { downloadQueueExport, parseQueueImport } from "@/lib/queue-export";
import type { SkillsResponse } from "@/lib/api-types";
import type { TextContent, UserMessage } from "@/lib/types";
import {
  type ChatDraftImage,
  type DraftSnapshot as ChatDraft,
  getDraftApi,
} from "@/lib/composer/draft-api";
import { applyChatHooksToText } from "@/lib/composer/chat-hooks";
import {
  MAX_ATTACHED_IMAGE_BYTES,
  MAX_ATTACHED_IMAGES,
  isBase64ImageWithinLimits,
} from "@/lib/image-attachments";
import { apiUrl } from "@/lib/base-path";
import { ariaKeyShortcut } from "@/lib/ext/keybindings";
import { useKeybindingLabel } from "@/hooks/useKeybindingLabel";
import { holdStoredDraft } from "@/lib/draft-store";
import {
  argumentCompletionIsSuppressed,
  argumentCompletionOwnsEscape,
  argumentCompletionSnapshotIsCurrent,
  argumentCompletionSnapshotKey,
  getArgumentCompletionTarget,
  ownsArgumentCompletionRequest,
  replaceArgumentCompletion,
} from "@/lib/composer-argument-completion";
import type { ExtensionStatusItem, ExtensionWidgetItem } from "@/lib/types";
import { copyText } from "@/lib/clipboard";
import { useContextMenu, useContextMenuTrigger } from "./ContextMenu.tsx";
import { useComposerPrimaryVariantMenu, type ComposerPrimaryVariant, type PrimaryVariantTriggerProps } from "./ComposerPrimaryVariants.tsx";
import type { ComposerPrimaryVariantMeta } from "@/lib/ext/types";
import type { SidebarMenuItem } from "./SidebarMenu.tsx";
import { stripAnsi } from "@/lib/ansi";
import { contextUrgency, CTX_BREATHE_CSS, type CtxUrgency } from "@/lib/context-urgency";
import type { ContextUsage } from "@/lib/pi-types";
import { formatExtensionStatusLine } from "./ExtensionStatusBar.tsx";
import { AnsiText } from "./AnsiText.tsx";
import { ImagePreview } from "./ImagePreview.tsx";
import { ForkNewIcon } from "./SidebarIcons.tsx";
import { ExtensionWidgets } from "./ExtensionWidgets.tsx";
import { useChatHooks, ExtSlot, registerChatSend, useExtSlotItems, ExtItemBoundary, registerExtClientService, getExtClientService, onExtClientServiceChange, SHEET_ACTION_CHIP_STYLE } from "@/components/ExtSlots";
import { hasExtRender } from "@/lib/ext-ui-store";
import { HOST_COMPOSER_SERVICE } from "@/lib/ext/host-ui-contract";

import {
  AT_RESULT_LIMIT,
  buildEntriesFromFiles,
  buildAtInsertText,
  nextAtQuery,
  filterFileEntries,
  narrowPathListing,
  type AtQueryMatch,
  type FileIndexEntry,
  type PathListingResponse,
} from "@/lib/file-fuzzy";
import { isOutsideCwdPathQuery, lastPathSeparator } from "@/lib/at-path";
import {
  emitComposerChange, emitComposerKeyChange, emitComposerClearToTrash, runComposerSubmit, runComposerGate,
  setComposerWriter, setComposerTrashWriter, subscribeComposerEnhancers, getComposerEnhancersVersion,
} from "@/lib/composer/bus";
import type { QueuePanelProps } from "@/lib/composer/queue-api";
import { getQueuePanelController } from "@/lib/composer/queue-api";
import { getMarkdownListContinuation, getMarkdownListIndentEdit } from "@/lib/markdown-list-continuation";
import { quoteSeparator } from "@/lib/quoted-selection";
import { isBareMcpCommand, isBuiltinMcpCommand } from "@/lib/mcp-command";
import { FolderIcon, getFileIcon } from "./FileIcons.tsx";
import { DismissButton } from "./DismissButton.tsx";
import { TaskListPanel, type SessionTask } from "./TaskListPanel.tsx";
import { useIsMobile, useIsCompact, useIsCoarsePointer } from "@/hooks/useIsMobile";
import { useEnterSendMode } from "@/hooks/useEnterSendMode";
import { useStopConfirmArmed, useStopConfirmMode } from "@/hooks/useStopConfirm";
import { cancelStopConfirm, pressStopKey } from "@/lib/stop-confirm";
// Upstream's composer menu state (opens on the token, clamps the selection):
// the fork's keydown keeps its own imperative structure but derives the slash/@
// menu state from this hook instead of paired useStates.
import { useTokenMenu } from "@/hooks/useTokenMenu.ts";
import { isInterruptKey } from "@/lib/interrupt-key";
// Upstream #1921's file-pick helper (clears the input's value so the same file can
// be picked again); the image pipeline stays the fork's inline one.
import { attachPickedFiles } from "@/lib/composer-images.ts";
import { useI18n } from "@/hooks/useI18n";
import { useChatAppearance } from "@/hooks/useChatAppearance";
import { useFontPreferences } from "@/hooks/useFontPreferences";
import type { ToolPreset } from "@/lib/tool-presets";
// Upstream #1949: the desktop composer grows to 30% of the viewport (never under
// 200 px). The fork's mobile composer v4 keeps its own 200 px cap — the shrink
// chain owns the phone composer's height; the CSS var is the visual viewport
// while a phone keyboard is open (hooks/useViewportHeight).
import { COMPOSER_MAX_HEIGHT } from "@/lib/composer-textarea.ts";
import { SelectorRow } from "./SelectorRow.tsx";
import { showCompletionMenu } from "@/lib/composer-menus.ts";
import { ModelSelector, modelSelectorOptionsFromCatalog, type ModelSelectorOption } from "./ModelSelector.tsx";
import { ThinkingLevelMenu, THINKING_LEVEL_OPTIONS, THINKING_LEVEL_DESC_KEYS, thinkingLevelDisplayLabel } from "./ThinkingLevelMenu.tsx";

import { filterModelOptions } from "./ModelSelector.tsx";
export { filterModelOptions } from "./ModelSelector.tsx";

/**
 * Write a textarea value through the native setter AND resync React's internal
 * value tracker (_valueTracker). The composer is uncontrolled (`defaultValue`,
 * de8c80f streaming-perf), so programmatic writes that bypass the tracker
 * leave it stale; React's ChangeEventPlugin then treats the next real user
 * edit landing on the tracked (stale) value as "no change" and suppresses
 * onChange. Concrete failure: restore a draft into the box (tracker still
 * ""), user selects all + deletes (DOM becomes "") → no onChange → state
 * keeps the draft text → the draft store is never cleared → the deleted
 * draft resurrects on the next session load (and Enter can re-send stale text).
 */
function writeTextareaValue(ta: HTMLTextAreaElement, nextValue: string): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  if (descriptor?.set) descriptor.set.call(ta, nextValue);
  else ta.value = nextValue;
  const tracker = (ta as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker;
  tracker?.setValue(nextValue);
  // Extension-point notification (host custom-event convention): programmatic
  // writes deliberately skip the input event (to avoid a React onChange/tracker
  // loop), so extensions cannot observe host-driven writes (send-clear, draft
  // restore, composer-contract writes) — broadcast a window custom event here,
  // outside the React pipeline. Consumers include the AI-input extension's
  // placeholder chips.
  try { window.dispatchEvent(new CustomEvent("pi-web:composer-value-written")); } catch {}
}

/**
 * Give the uncontrolled textarea its dirty value flag, the way a real keystroke
 * does. React rewrites `defaultValue` on EVERY commit of an uncontrolled box;
 * while the flag is clear (nothing typed into this element yet) the browser
 * re-applies that default to `value` and collapses the selection to (0,0).
 * Programmatic writes that only go through React state ("edit from here"'s
 * replaceMessage, contract writes, prepended queue entries) take exactly that
 * path, so the caret the user clicks into afterwards is wiped by the next
 * commit (focus/blur, hover, a streaming tick): the composer looks normal but
 * ignores the mouse and cannot select text until one real keystroke sets the
 * flag. Two native-setter writes (a different value, then the real one) set it
 * now; the caret/selection is put back, so this is invisible.
 */
function markTextareaDirty(ta: HTMLTextAreaElement): void {
  const descriptor = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value");
  const setValue = descriptor?.set;
  if (!setValue) return;
  const value = ta.value;
  const start = ta.selectionStart;
  const end = ta.selectionEnd;
  const scrollTop = ta.scrollTop;
  setValue.call(ta, value + "\u200b");
  setValue.call(ta, value);
  ta.scrollTop = scrollTop;
  if (document.activeElement === ta && start !== null && end !== null) {
    try { ta.setSelectionRange(Math.min(start, value.length), Math.min(end, value.length)); } catch { /* ignore */ }
  }
}

/** Merge submitted text into existing text (submitted first, current after, blank-line separated). */
export function mergeText(submitted: string, current: string): string {
  if (!submitted.trim()) return current;
  if (!current.trim()) return submitted;
  return `${submitted}\n\n${current}`;
}
/** Merge submitted text + images into the existing draft (images capped at 10). */
export function mergeSubmission(
  submittedText: string,
  submittedImages: ChatDraftImage[] | undefined,
  currentText: string,
  currentImages: ChatDraftImage[],
): ChatDraft {
  const images = [...(submittedImages ?? []), ...currentImages].slice(0, 10)
    .map(({ data, mimeType }) => ({ data, mimeType }));
  return { value: mergeText(submittedText, currentText), images };
}

export interface AttachedImage {
  data: string;   // base64, no prefix
  mimeType: string;
  previewUrl: string; // object URL for display
}

/** Non-image file attachments (PDF/documents etc.) — backend sessions only (fileAttachments capability). */
export interface AttachedFile {
  data: string;   // base64, no prefix
  mimeType: string;
  filename: string;
}

interface ModelOption {
  provider: string;
  modelId: string;
  name: string;
}

interface Props {
  onSend: (message: string, images?: AttachedImage[], files?: AttachedFile[]) => void;
  /** "New session" fork (silent, in the background): clone a new session from the
   *  current full context and start it with the input content as its first user
   *  message (does not switch the current session; works while running or idle).
   *  Returns false = not created (nothing to fork / backend unsupported) — the
   *  input content is left untouched. */
  onForkNew?: (message: string, images?: AttachedImage[], files?: AttachedFile[]) => Promise<boolean> | boolean | void;
  onAbort: () => void;
  /** PageUp and PageDown scroll the transcript above; absent where none shows. */
  onScrollTranscript?: (direction: "up" | "down") => void;
  /** A stop request has been sent and the agent is winding down (the backend is
   *  fire-and-forget but still waits for agent_settled): the stop button switches
   *  to a "stopping" spinning hourglass + disabled to prevent double clicks. */
  aborting?: boolean;
  /** Current session id: forwarded to the chatInputTop extension slot (e.g. per-session AI usage accounting in the AI-input extension) */
  sessionId?: string | null;
  onSteer?: (message: string, images?: AttachedImage[], files?: AttachedFile[]) => void;
  /** Sends the draft to a new side chat instead of the running agent (upstream #1469). */
  onSideChat?: (message: string) => void;
  onFollowUp?: (message: string, images?: AttachedImage[], files?: AttachedFile[]) => void;
  /** Enqueue only, no dispatch (draft-restore "Re-queue" semantics): even when
   *  idle the message only enters the follow-up queue. Unlike onFollowUp — which
   *  ChatWindow wires only while the agent runs (for the hidden button) —
   *  onQueueFollowUp is always wired (the recovery path must enqueue while idle). */
  onQueueFollowUp?: (message: string, images?: AttachedImage[], files?: AttachedFile[]) => void;
  /** Send a queued follow-up as a steer (interrupt now). Available even when idle.
   *  Resolves once the backend accepted the steer; the caller removes the entry
   *  after that (a removal racing the send can clear the just-queued steer). */
  onQueueSteerSend?: (message: string, images?: AttachedImage[]) => void | Promise<void>;
  /** Show the "Continue" button: appears when the AI is fully stopped (no streaming at all) and the input is empty. */
  canContinue?: boolean;
  /** Clicking "Continue": sends a "continue" message that makes the agent resume running. */
  onContinue?: () => void;
  /** Convert a queued message's kind (steer ↔ follow-up) without dispatching it. */
  onConvertQueueItem?: (kind: "steer" | "followUp", index: number, targetKind: "steer" | "followUp") => Promise<boolean>;
  onPromptWithStreamingBehavior?: (message: string, behavior: "steer" | "followUp", images?: AttachedImage[], files?: AttachedFile[]) => void;
  /** Backend session capabilities (capability-aware control rendering; null = local session) */
  sessionCapabilities?: Record<string, boolean> | null;
  /** Current permission mode (backend sessions only; absent for local sessions) */
  permissionMode?: string;
  /** Modes the backend declares (empty/absent = the static fallback list). */
  permissionModes?: Array<{ id: string; name?: string; description?: string }>;
  /** Switch permission mode (available when the setPermissionMode capability is present) */
  onSwitchPermissionMode?: (mode: string) => boolean | Promise<boolean>;
  isStreaming: boolean;
  /** Text-only composer without the session controls or outer spacing. */
  compact?: boolean;
  /** Welcome-page mode: the chat minimap is not rendered, so the fieldset drops the
   *  36px right inset that centers the inner 820px column on the content centerline
   *  (same left edge as the widget cards / selectors). Session view keeps the inset. */
  centerColumn?: boolean;
  model?: { provider: string; modelId: string } | null;
  isAutoModelSelection?: boolean;
  modelNames?: Record<string, string>;
  modelList?: { id: string; name: string; provider: string; providerName?: string; input?: string[]; avail?: "ok" | "rl" | "err" | "unprobed"; providerRL?: boolean; hint?: string; note?: string; disabled?: boolean; badge?: { en: string; zh: string }; contextWindow?: number }[];
  modelError?: string | null;
  /** The session's folder, when it no longer exists (moved or renamed): said instead of a model error (#1422). */
  missingCwd?: string | null;
  showReconnectNotice?: boolean;
  /** Fork the session into another folder: offered while `missingCwd` is shown and the session can be forked. */
  onForkMissingCwd?: () => void;
  /** Diagnostics from resolving `enabledModels`, e.g. a pattern that matched nothing. */
  modelScopeWarnings?: string[];
  /** Manually refresh the model catalog (passed by ChatWindow on the new-session page when the backend supports it; the refresh row is hidden by default) */
  onRefreshModels?: () => void;
  /** Reload the model catalog in place (model-selector footer actions, e.g. after an extension changes catalog metadata). */
  onReloadModels?: () => void;
  /** Active backend type for the model-selector footer (existing session agent or new-session backend key). */
  sessionBackendType?: string | null;
  modelsRefreshing?: boolean;
  /** Every available model, once loaded for the selector's "all" scope. */
  allModelList?: { id: string; name: string; provider: string; providerName?: string; note?: string }[] | null;
  /** Set only while `enabledModels` narrows the list: loads `allModelList`. */
  onLoadAllModels?: () => void;
  onModelChange?: (provider: string, modelId: string) => void;
  modelSwitching?: boolean;
  /** Model Gateway posture "env-restart": switching gateway models needs a session restart
   *  (the gateway env is process-scoped). Shows a persistent hint next to the model chip. */
  gatewayRestartHint?: boolean;
  /** Current session context percentage (ChatWindow forwards contextUsage?.percent) — drives the urgency coloring of the compact button/dialog dot */
  contextPercent?: number | null;
  /** Full context snapshot (ChatWindow forwards contextUsage) — extra.context data source for the composerTools/modelInfoLead slots (the context-meter extension's ratio bar) */
  contextUsage?: ContextUsage | null;
  /** Open the session stats panel (AppShell openSessionStatsPanel) — slot extra.openSessionInfo */
  onSessionStatsPanelOpen?: () => void;
  /** The model new sessions start with, starred in the model selector. */
  defaultModel?: { provider: string; modelId: string } | null;
  /** Saves a model as the default for new sessions and selects it here. */
  onSetDefaultModel?: (provider: string, modelId: string) => void;
  onCompact?: () => void;
  onAbortCompaction?: () => void;
  isCompacting?: boolean;
  compactError?: string | null;
  onDismissCompactError?: () => void;
  compactResult?: CompactResultInfo | null;
  /** Manual compaction was queued while the agent was running. */
  compactQueued?: boolean;
  onCancelCompactQueue?: () => void;
  /** A model switch was made mid-run; applies next turn. Switching back to the
   *  current run's model cancels it (null). */
  modelSwitchPending?: { provider: string; modelId: string } | null;
  toolPreset?: ToolPreset;
  onToolPresetChange?: (preset: ToolPreset) => void;
  thinkingLevel?: "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
  /** New session has not committed a thinking level; the button still shows the resolved default. */
  isAutoThinkingSelection?: boolean;
  onThinkingLevelChange?: (level: "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max") => void;
  availableThinkingLevels?: string[] | null;
  thinkingLevelMap?: Record<string, string | null> | null;
  /** `defaultThinkingLevel` saved in settings, starred in the reasoning menu. */
  savedDefaultThinkingLevel?: string | null;
  /** Saves a reasoning level as the default for new sessions and selects it here. */
  onSetDefaultThinkingLevel?: (level: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max") => void;
  retryInfo?: { attempt: number; maxAttempts: number; errorMessage?: string } | null;
  queuedMessages?: QueuedMessages | null;
  /** Task list (read-only mirror of the agent working plan; empty arrays render nothing, see TaskListPanel) */
  tasks?: SessionTask[] | null;
  inputHistory?: string[];
  onRecallQueue?: () => void;
  /** Fetch full queue entries (live + recovery) for export. */
  onExportQueue?: () => Promise<{ live: QueueEntry[]; recovery: QueueEntry[] } | null>;
  /** Re-queue entries parsed from an imported .json file. Returns count. */
  onImportQueue?: (entries: QueueEntryInput[]) => Promise<number | null>;
  /** Stage imported entries as pending recovery (pops the recovery dialog). */
  onStageImport?: (entries: QueueEntryInput[]) => Promise<number | null>;
  /** Move a queued message within its queue (clear + re-enqueue). */
  onMoveQueue?: (kind: "steer" | "followUp", fromIndex: number, toIndex: number) => Promise<boolean>;
  /** Pull one queued message back to the input box; returns its text + images. */
  onRecallOne?: (kind: "steer" | "followUp", index: number) => Promise<{ text: string; images?: ChatDraftImage[] } | null>;
  /** Insert an edited message back into the queue at its original position. */
  onRequeueAt?: (kind: "steer" | "followUp", index: number, text: string, images?: ChatDraftImage[]) => Promise<boolean>;
  /**
   * Remove a single queued message (soft delete — entry moves to the trash).
   * Returns the removed entry view (null on failure) so the UI can offer an
   * undo toast. `permanent: true` skips the trash (dispatch paths).
   */
  onRemoveQueueItem?: (kind: "steer" | "followUp", index: number, opts?: { permanent?: boolean }) => Promise<QueueTrashItem | null>;
  /** Soft-deleted entries (recoverable from the trash bin). */
  queueTrash?: QueueTrashItem[] | null;
  /** Restore a trashed entry; optional index places it within its kind. */
  onRestoreQueueItem?: (id: string, index?: number) => Promise<boolean>;
  /** Permanently delete trash entries (omit ids to empty the whole trash). */
  onPurgeQueueTrash?: (ids?: string[]) => Promise<boolean>;
  /**
   * Composer × clear path: write the cleared input content (text + images)
   * straight to the trash (trash_direct_add, bypassing the live queue).
   * Returns whether the write succeeded.
   */
  onTrashComposerInput?: (text: string, images?: ChatDraftImage[]) => Promise<boolean>;
  /**
   * Restore a composer (cleared-input) entry from the trash and return its full
   * content (including image base64); the input box refills it for continued
   * editing (it does not enter the queue).
   */
  onRestoreComposerTrash?: (id: string) => Promise<{ text: string; images: ChatDraftImage[] } | null>;
  slashCommands?: SlashCommandInfo[];
  slashCommandsLoading?: boolean;
  /**
   * An extension's dialog or panel is open over the chat. Its layer sits under the composer's
   * menus, so the history, `/` and `@` menus hide meanwhile and come back once it closes: typing
   * `/` in a fresh composer is what shows a dialog session_start asks (#1678).
   */
  extensionUiOpen?: boolean;
  /**
   * An extension's dialog, panel or claimed web card waits on the person. Esc does not stop the
   * run meanwhile: as in pi's TUI, where the extension's UI holds the keys, Esc is that UI's. A
   * waiting card sits in the transcript, so unlike `extensionUiOpen` it leaves the menus alone.
   */
  extensionUiWaiting?: boolean;
  /**
   * An extension asked something the person has not answered: a dialog, or what a run waits for.
   * No message is steered or queued beside it. A panel a command opened (`/context`) asks nothing.
   */
  awaitsAnswer?: boolean;
  onLoadSlashCommands?: () => Promise<SlashCommandInfo[]> | SlashCommandInfo[];
  onGetArgumentCompletions?: (name: string, prefix: string, signal: AbortSignal) => Promise<Array<{ value: string; label: string; description?: string }> | null>;
  onBuiltinCommand?: (message: string) => Promise<BuiltinSlashCommandResult>;
  soundEnabled?: boolean;
  onSoundToggle?: () => void;
  onAudioUnlock?: () => void;
  draftKey?: string;
  /** Session working directory — enables the @ file autocomplete menu */
  cwd?: string | null;
  /** True while an "edit from here" pending-send marker is active: the prefilled content must not be written to the draft (it auto-restores on navigation/refresh) */
  suppressDraft?: boolean;
  /** Mobile: scroll-follow state (inverted mirror of smartFollow's userScrolledAway) — consumed by the placeholder P3/P4 logic. */
  followStreaming?: boolean;
  /** Mobile ⓘ sheet "extension status" row data (the desktop status rack is unchanged and rendered directly by ChatWindow). */
  extensionStatuses?: ExtensionStatusItem[];
  /** Mobile ⓘ sheet "extension panels" row data (the desktop status rack is unchanged). */
  extensionWidgets?: ExtensionWidgetItem[];
  /** Mobile ⓘ sheet "custom footer" row data: an extension's setFooter lines, which the desktop
   *  status rack draws under the composer and the phone has no room for outside the sheet. */
  extensionFooter?: string[] | null;
  /** Files picked with the attach button, handled like files dropped onto the chat. Without it the button takes images only. */
  onAttachFiles?: (files: File[]) => void;
  /** [55446c6b] 📎 docs land in the session (onAttachFiles) instead of the project when the backend lacks fileAttachments. */
  docFilesToUpload?: boolean;
}

export interface ChatInputHandle {
  insertText: (text: string) => void;
  /** An extension's `setEditorText()`: the draft becomes `text`, as pi's editor `setText()` does (undoable). */
  setText: (text: string) => void;
  /** An extension's `pasteToEditor()`: `text` at the caret as typed, like a paste. */
  pasteText: (text: string) => void;
  /** Insert at the caret as a paragraph of its own: a blockquote must start a line. */
  insertQuote: (text: string) => void;
  insertIfEmpty: (text: string) => void;
  replaceMessage: (message: UserMessage) => void;
  /** Recall queued text into the composer: recalled text first, whatever is typed stays below.
   *  `images` are the attachments of the recalled entries (clear_queue returns them). */
  prependText: (text: string, images?: Array<{ data: string; mimeType: string }>) => void;
  appendText: (text: string) => void;
  addImages: (files: File[]) => void;
  /** Restore an unsent draft (crash recovery) into the input box. */
  restoreDraft: (draft: ChatDraft) => void;
  /** Move the composer's live draft from one slot to another (carryComposer; the mounted input is the live text owner). */
  rekeyDraft: (from: string, to: string) => void;
  /** Failed-submit refills (quoted-branch): merge the text back into the current input (concatenating when input exists); the draft is persisted by the keeper via the onChange broadcast. */
  restoreSubmission: (text: string) => void;
  /** Run the extension chat hooks' preSend ([element N]/[answer N]/[error N] → real content); returns the text unchanged when no hooks are registered. */
  runChatHooks: (text: string) => string;
  /** True when the input box has text or images (used to tell a live draft from a recoverable one). */
  hasInput: () => boolean;
  /** Programmatic write (composer-contract controlled path: state → DOM sync effect, tracker kept in sync) */
  setValueTracked: (text: string) => void;
  /** Clear the input box (prefill/draft/image previews included) — used by "cancel edit-from-here" */
  clearInput: () => void;
  /** Force the queue panel to expand (used after recovery/import resolution). */
  expandQueue: () => void;
  /** Focus the composer (upstream #1317: a fresh session focuses the composer; AppShell rAF-calls it). */
  focus: () => void;
}

// "configured" sends no override, so the session follows settings.json defaultTools.
const TOOL_PRESETS = ["configured", "chat-only", "read-only", "default", "full"] as const;
type ToolPresetLabel = typeof TOOL_PRESETS[number];
const TOOL_PRESET_MAP: Record<ToolPresetLabel, ToolPreset> = {
  configured: "configured",
  "chat-only": "none",
  "read-only": "read-only",
  default: "default",
  full: "full",
};
const COMPOSITION_END_ENTER_GRACE_MS = 100;
const TEXT_COLLATOR = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const ANCHORED_MENU_GAP = 8;

export function getUpwardMenuMaxHeight(menuBottom: number, visibleTop: number, gap = ANCHORED_MENU_GAP): number {
  return Math.max(0, Math.floor(menuBottom - visibleTop - gap));
}

export function cycleListIndex(index: number, length: number, delta: number): number {
  if (length <= 0) return 0;
  return ((index + delta) % length + length) % length;
}

// Plain replacement for when execCommand is unavailable or refuses: no undo
// entry, but the mention still lands and React's onChange still fires.
function setTextareaRange(textarea: HTMLTextAreaElement, start: number, end: number, text: string): void {
  textarea.setRangeText(text, start, end, "end");
  textarea.dispatchEvent(new Event("input", { bubbles: true }));
}

// Replace [start, end) with `text` as native edits so the textarea's own
// undo/redo history records them. With a collapsed caret inside the range the
// typed prefix is deleted and the tail forward-deleted, so undo returns to
// what the user had typed.
export function replaceTextareaRange(
  textarea: HTMLTextAreaElement,
  start: number,
  end: number,
  text: string,
  cursorOffset = text.length,
): void {
  const selectionStart = textarea.selectionStart;
  const selectionEnd = textarea.selectionEnd;
  textarea.focus();

  if (selectionStart === selectionEnd && start <= selectionStart && end >= selectionEnd) {
    const finalLength = textarea.value.length - (end - start) + text.length;
    for (let edits = selectionStart - start; edits > 0 && textarea.selectionStart > start; edits--) {
      if (!document.execCommand("delete")) break;
    }
    if (document.execCommand("insertText", false, text)) {
      for (let edits = end - selectionEnd; edits > 0 && textarea.value.length > finalLength; edits--) {
        if (!document.execCommand("forwardDelete")) break;
      }
    } else {
      // Whatever prefix the deletes left is still in [start, caret); the tail is untouched.
      setTextareaRange(textarea, start, textarea.selectionStart + (end - selectionEnd), text);
    }
  } else {
    textarea.setSelectionRange(start, end);
    if (!document.execCommand("insertText", false, text)) setTextareaRange(textarea, start, end, text);
  }

  if (cursorOffset !== text.length) {
    textarea.setSelectionRange(start + cursorOffset, start + cursorOffset);
  }
}

export function replaceLinksWithMarkdown(
  text: string,
  links: Iterable<{ label: string; href: string; occurrence: number }>,
): string | null {
  let result = "";
  let searchFrom = 0;
  let replaced = false;

  for (const { label, href, occurrence } of links) {
    if (!label || !href) continue;
    let index = 0;
    for (let match = 0; match <= occurrence; match++) {
      index = text.indexOf(label, match ? index + label.length : 0);
      if (index < 0) break;
    }
    if (index < searchFrom) continue;
    const escapedLabel = label.replace(/([\\[\]])/g, "\\$1");
    const escapedHref = href.replace(/([\\()])/g, "\\$1");
    result += `${text.slice(searchFrom, index)}[${escapedLabel}](${escapedHref})`;
    searchFrom = index + label.length;
    replaced = true;
  }

  return replaced ? result + text.slice(searchFrom) : null;
}

/**
 * The composer's height cap in px: the textarea's resolved `max-height`. The
 * style is the one place the cap is set (COMPOSER_MAX_HEIGHT on desktop,
 * 200 px on a phone — the v4 shrink chain owns the mobile composer's height),
 * and every height computation reads it back instead of a second 200.
 */
function composerCapPx(ta: HTMLTextAreaElement): number {
  const view = ta.ownerDocument?.defaultView;
  const cap = view ? Number.parseFloat(view.getComputedStyle(ta).maxHeight) : Number.NaN;
  return Number.isFinite(cap) ? cap : 200;
}

/**
 * The composer's auto-grow step: fit the text to its cap, then let a scrollbar
 * appear only when the text is still taller than the box.
 *
 * The height comes from the value, not from scrollHeight: a wrapped
 * placeholder counts toward scrollHeight too, so an empty box would grow to
 * its own hint's lines. Only typed text scrolls, so a placeholder that
 * overflows the box stays cut off instead of showing a scrollbar.
 *
 * The "auto" step clamps scrollTop to 0, so the scroll the browser gave the
 * caret is captured first and restored last.
 */
export function autoGrowTextarea(ta: HTMLTextAreaElement): void {
  // The "auto" step fits the whole text, which clamps scrollTop to 0; keep the
  // scroll the browser gave the caret (typing at the end had already scrolled
  // it into view), or the capped height hides the caret again.
  const scrollTop = ta.scrollTop;
  ta.style.height = "auto";
  ta.style.height = `${ta.value ? Math.min(ta.scrollHeight, composerCapPx(ta)) : ta.clientHeight}px`;
  ta.style.overflowY = ta.value && ta.scrollHeight > ta.clientHeight ? "auto" : "hidden";
  ta.scrollTop = scrollTop;
  // A re-wrap with no keystroke (the run's buttons narrowing the composer, a
  // font change) brings no browser caret scroll, so the old offset can leave an
  // end caret below the fold.
  if (ta.value) scrollTextareaCaretIntoView(ta);
}

/**
 * A programmatic value change (history restore, draft restore, follow-up
 * prepend, pasted markdown) moves the caret without a native edit, so nothing
 * scrolls it into view. A textarea cannot report its caret's pixel position,
 * so only the common case is handled: a caret at the very end scrolls an
 * overflowing box to its bottom.
 */
export function scrollTextareaCaretIntoView(ta: HTMLTextAreaElement): void {
  if (ta.selectionEnd === ta.value.length) ta.scrollTop = ta.scrollHeight;
}

function getVisibleTopBoundary(element: HTMLElement): number {
  let visibleTop = window.visualViewport?.offsetTop ?? 0;

  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    const overflowY = window.getComputedStyle(parent).overflowY;
    if (overflowY === "auto" || overflowY === "scroll" || overflowY === "hidden" || overflowY === "clip") {
      visibleTop = Math.max(visibleTop, parent.getBoundingClientRect().top + parent.clientTop);
    }
  }

  return visibleTop;
}

function subscribeUpwardMenuMaxHeight(
  menu: HTMLElement,
  onChange: (height: number) => void,
): () => void {
  let frameId: number | null = null;
  const update = () => {
    frameId = null;
    onChange(getUpwardMenuMaxHeight(
      menu.getBoundingClientRect().bottom,
      getVisibleTopBoundary(menu),
    ));
  };
  const scheduleUpdate = () => {
    if (frameId !== null) cancelAnimationFrame(frameId);
    frameId = requestAnimationFrame(update);
  };

  update();
  const parent = menu.parentElement;
  const layoutContainer = parent?.parentElement;
  const anchorObserver = typeof ResizeObserver === "undefined" || !parent
    ? null
    : new ResizeObserver(scheduleUpdate);
  if (parent) anchorObserver?.observe(parent);
  if (layoutContainer) anchorObserver?.observe(layoutContainer);
  const viewport = window.visualViewport;
  viewport?.addEventListener("resize", scheduleUpdate);
  viewport?.addEventListener("scroll", scheduleUpdate);
  window.addEventListener("resize", scheduleUpdate);
  window.addEventListener("scroll", scheduleUpdate, true);

  return () => {
    anchorObserver?.disconnect();
    viewport?.removeEventListener("resize", scheduleUpdate);
    viewport?.removeEventListener("scroll", scheduleUpdate);
    window.removeEventListener("resize", scheduleUpdate);
    window.removeEventListener("scroll", scheduleUpdate, true);
    if (frameId !== null) cancelAnimationFrame(frameId);
  };
}

function formatTokenCount(tokens: number): string {
  if (tokens >= 1_000_000) return `${(tokens / 1_000_000).toFixed(1)}M`;
  if (tokens >= 1_000) return `${Math.round(tokens / 1_000)}k`;
  return tokens.toLocaleString();
}

type BuiltinSlashCommand = {
  name: string;
  description: string;
  source: "builtin";
  availableWhileStreaming?: boolean;
};

type SlashCommandPaletteItem = SlashCommandInfo | BuiltinSlashCommand;

type SlashCommandSource = SlashCommandPaletteItem["source"];

const BUILTIN_SLASH_COMMANDS: BuiltinSlashCommand[] = [
  { name: "compact", description: "chat.commandCompact", source: "builtin" },
  { name: "auto-compact", description: "chat.commandAutoCompact", source: "builtin" },
  { name: "reload", description: "chat.commandReload", source: "builtin" },
  { name: "name", description: "chat.commandName", source: "builtin" },
  { name: "session", description: "chat.commandSession", source: "builtin", availableWhileStreaming: true },
  { name: "copy", description: "chat.commandCopy", source: "builtin", availableWhileStreaming: true },
  { name: "clone", description: "chat.commandClone", source: "builtin" },
  // A side chat forks the session while it runs (ADR 0007): the primary use
  // case is a side question during a long parent run, so it must be offered
  // mid-stream. The fork is file-level, never touching the running agent.
  { name: "side", description: "chat.commandSide", source: "builtin", availableWhileStreaming: true },
  // pi's TUI `/model` opens a model selector; the web composer opens its model
  // dropdown in place instead (the composer's own entry, so it works on every
  // backend: the command never reaches the agent as text).
  { name: "model", description: "chat.commandModel", source: "builtin", availableWhileStreaming: true },
];

function getBuiltinSlashCommand(message: string): BuiltinSlashCommand | undefined {
  const match = message.trim().match(/^\/([^\s]+)(?:\s|$)/);
  if (!match) return undefined;
  return BUILTIN_SLASH_COMMANDS.find((command) => command.name === match[1]);
}


export function canRunBuiltinSlashCommandWhileStreaming(message: string): boolean {
  return getBuiltinSlashCommand(message)?.availableWhileStreaming === true;
}

/**
 * Whether a message sent while a run streams goes to the built-in handler
 * first: a built-in that may run then, or a bare `/mcp`, which opens
 * Settings › MCP when pi's built-in MCP extension owns it (useAgentSession)
 * and is otherwise sent as before.
 */
export function offersBuiltinSlashCommandWhileStreaming(message: string): boolean {
  return canRunBuiltinSlashCommandWhileStreaming(message) || isBareMcpCommand(message);
}

export function isExactSlashCommand(message: string, command: SlashCommandPaletteItem): boolean {
  return command.source === "builtin" && message.trim() === `/${command.name}`;
}

/**
 * Whether Enter on the highlighted palette entry submits the message rather
 * than completing it to "/name ": a built-in typed in full (while a run
 * streams, only one that may run then), or a bare `/mcp` on pi's built-in
 * `/mcp`, which opens Settings › MCP at once, as it does before the command
 * list has loaded. Every other extension command still takes a second Enter.
 */
export function submitsSlashCommandOnEnter(message: string, command: SlashCommandPaletteItem, isStreaming: boolean): boolean {
  if (command.source === "builtin") {
    return isExactSlashCommand(message, command) && (!isStreaming || command.availableWhileStreaming === true);
  }
  return isBuiltinMcpCommand(command) && isBareMcpCommand(message);
}

export function canClearBuiltinCommandInput(message: string, imageCount: number, submittedMessage: string): boolean {
  return imageCount === 0 && message.trim() === submittedMessage;
}

export const RUN_END_CLICK_GUARD_MS = 600;

/**
 * When a run ends, Compact (and the tools button) take the place Stop held in
 * the controls row, so the second click of a double click on Stop, or a click
 * aimed at Stop just as the run ends, lands on them. Such a pointer click is
 * ignored; a keyboard one (Enter/Space, `detail` 0) never is.
 */
export function isRunEndStrayClick(detail: number, msSinceRunEnd: number): boolean {
  return detail > 0 && msSinceRunEnd < RUN_END_CLICK_GUARD_MS;
}

/**
 * Whether the composer box stacks its draft above its buttons instead of sitting
 * them side by side. A phone has no room for the steer and follow-up buttons next
 * to the draft: in one row the two of them take more than half the width and the
 * placeholder is cut to "立即引导 / 排队后...". So while a run streams they move to
 * their own right-aligned row below the draft. Quote mode (`compact`) stacks for
 * its own reason: it is a short excerpt, not a full composer.
 */
export function stacksComposerLayout(compact: boolean, isMobile: boolean, isStreaming: boolean): boolean {
  return compact || (isMobile && isStreaming);
}

const SLASH_SOURCES: SlashCommandSource[] = ["builtin", "extension", "prompt", "skill"];

const SLASH_SOURCE_GROUP_LABEL_KEYS: Record<SlashCommandSource, MessageKey> = {
  builtin: "chat.builtIn",
  extension: "chat.extensions",
  prompt: "chat.prompts",
  skill: "chat.skills",
};

const SLASH_SOURCE_ORDER: Record<SlashCommandSource, number> = {
  builtin: 0,
  extension: 1,
  prompt: 2,
  skill: 3,
};

// pi's TUI matches a skill by its bare name (pi-tui's
// CombinedAutocompleteProvider), so `/copy` finds `skill:copy-text` by prefix;
// the full `skill:<name>` still matches a query that spells the prefix.
function slashMatchRank(command: SlashCommandPaletteItem, query: string): number {
  const name = command.name.toLowerCase();
  const bareName = command.source === "skill" && name.startsWith("skill:") ? name.slice("skill:".length) : name;
  if (bareName === query || name === query) return 0;
  if (bareName.startsWith(query) || name.startsWith(query)) return 1;
  if (name.includes(query)) return 2;
  return 3;
}

function getSlashDescription(command: SlashCommandPaletteItem, t: Translate): string {
  return command.source === "builtin" ? t(command.description as MessageKey) : command.description ?? "";
}

/**
 * The palette's matches for a lower-cased query. pi's TUI matches names only;
 * the palette searches descriptions too, but only when no name matches, so
 * `/copy` lists the built-in, not every skill whose description says "copy".
 */
export function filterSlashCommands(
  commands: SlashCommandPaletteItem[],
  query: string,
  t: Translate,
): SlashCommandPaletteItem[] {
  const ranked = commands.map((command) => ({ command, rank: slashMatchRank(command, query) }));
  const byName = ranked.filter(({ rank }) => rank < 3);
  const matches = byName.length > 0
    ? byName
    : ranked.filter(({ command }) => getSlashDescription(command, t).toLowerCase().includes(query));
  return matches
    .sort((a, b) => a.rank - b.rank
      || SLASH_SOURCE_ORDER[a.command.source] - SLASH_SOURCE_ORDER[b.command.source]
      || TEXT_COLLATOR.compare(a.command.name, b.command.name))
    .map(({ command }) => command);
}

// Skill slash commands are named "skill:<skillName>"; look the skill up in the
// dormancy map fetched from /api/skills. Unknown skills are treated as active.
function isDormantSkillCommand(command: SlashCommandPaletteItem, dormancy: Record<string, boolean>): boolean {
  if (command.source !== "skill" || !command.name.startsWith("skill:")) return false;
  return dormancy[command.name.slice("skill:".length)] === true;
}

export function buildSlashCommandLayout(
  commands: SlashCommandPaletteItem[],
  dormancy: Record<string, boolean>,
  query = "",
) {
  let index = 0;
  const groups = SLASH_SOURCES
    .map((source) => {
      const sourceCommands = commands.filter((command) => command.source === source);
      const orderedCommands = source === "skill" && !query
        ? [
            ...sourceCommands.filter((command) => !isDormantSkillCommand(command, dormancy)),
            ...sourceCommands.filter((command) => isDormantSkillCommand(command, dormancy)),
          ]
        : sourceCommands;
      return {
        source,
        items: orderedCommands.map((command) => ({ command, index: index++ })),
      };
    })
    .filter((group) => group.items.length > 0);

  return {
    commands: groups.flatMap((group) => group.items.map(({ command }) => command)),
    groups,
  };
}

// Attached images go to pi as they are: pi resizes prompt images itself, following
// images.autoResize and the model's inputLimits.images.resize.
export function readImageFile(file: Blob, mimeType: string): Promise<{ data: string; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const data = typeof reader.result === "string" ? reader.result.split(",")[1] : undefined;
      if (!data) {
        reject(new Error("Failed to read image"));
        return;
      }
      resolve({ data, mimeType });
    };
    reader.onerror = reject;
    reader.readAsDataURL(file);
  });
}

function imageToDraftImage(image: AttachedImage): ChatDraftImage {
  return { data: image.data, mimeType: image.mimeType };
}

function draftImageToAttachedImage(image: ChatDraftImage): AttachedImage {
  return {
    ...image,
    previewUrl: `data:${image.mimeType};base64,${image.data}`,
  };
}

function draftImagesToAttachedImages(images: ChatDraftImage[] | undefined): AttachedImage[] {
  return (images ?? [])
    .filter(isBase64ImageWithinLimits)
    .slice(0, MAX_ATTACHED_IMAGES)
    .map(draftImageToAttachedImage);
}

/**
 * Attachments of the queued entry a promote-to-steer is about to dispatch.
 *
 * The composer's queued view carries the text plus a `hasImages` flag only (the base64
 * stays on the backend), so dispatching that entry as a steer used to send the text
 * alone: the attachments stayed behind on the entry the promote then removed, and were
 * gone. The export read is how the queue panel's attachment viewer gets them too, so
 * the entry is looked up by kind + text and its images travel with the steer.
 * Backends without a queue export (or an entry that no longer matches) keep the old
 * text-only behavior.
 */
export function queuedEntryImages(
  live: QueueEntry[] | null | undefined,
  kind: "steer" | "followUp",
  text: string,
): AttachedImage[] | undefined {
  const hit = (live ?? []).find((entry) => entry.kind === kind && entry.text === text);
  const images = (hit?.images ?? [])
    .filter((image) => image && typeof image.data === "string" && image.data.length > 0)
    .slice(0, MAX_ATTACHED_IMAGES)
    .map((image) => draftImageToAttachedImage({ data: image.data, mimeType: image.mimeType }));
  return images.length > 0 ? images : undefined;
}

export function canRestoreUserMessage(
  value: string,
  attachedImageCount: number,
  pendingImageCount: number,
): boolean {
  return !value.trim() && attachedImageCount === 0 && pendingImageCount === 0;
}

/** ↑/↓ queue navigation target (pure function): navigation spans the flattened
 *  queue [steering…, followUp…] (matching the panel display order). Returns null
 *  at either end (top/bottom) — the current edit stays put. */
export function adjacentQueueTarget(
  kind: "steer" | "followUp",
  index: number,
  steeringCount: number,
  followUpCount: number,
  dir: -1 | 1,
): { kind: "steer" | "followUp"; index: number } | null {
  const total = steeringCount + followUpCount;
  if (total === 0) return null;
  const curFlat = kind === "steer" ? index : steeringCount + index;
  const targetFlat = curFlat + dir;
  if (targetFlat < 0 || targetFlat >= total) return null;
  return targetFlat < steeringCount
    ? { kind: "steer", index: targetFlat }
    : { kind: "followUp", index: targetFlat - steeringCount };
}

export function getUserMessageText(message: UserMessage): string {
  if (typeof message.content === "string") return message.content;
  return message.content
    .filter((block): block is TextContent => block.type === "text")
    .map((block) => block.text)
    .join("\n");
}

export function getUserMessageDraftImages(message: UserMessage): ChatDraftImage[] {
  if (typeof message.content === "string") return [];
  return message.content.flatMap((block) => {
    if (block.type !== "image") return [];

    // Support both the current nested image format and older flat pi-ai entries.
    const flat = block as unknown as { data?: unknown; mimeType?: unknown };
    const src = "source" in block ? block.source : undefined;
    const data = src?.type === "base64" ? src.data : flat.data;
    const mimeType = src?.type === "base64" ? src.media_type : flat.mimeType;
    if (typeof data !== "string" || typeof mimeType !== "string") return [];

    const image = { data, mimeType };
    return isBase64ImageWithinLimits(image) ? [image] : [];
  });
}

function revokeImagePreview(image: AttachedImage): void {
  if (image.previewUrl.startsWith("blob:")) {
    URL.revokeObjectURL(image.previewUrl);
  }
}

/** Read-only fallback queue rows (upstream-shaped: count + Recall all + read-only
 *  rows; the full row-action UI renders in the queue-keeper extension's queuePanel
 *  slot — de-forking P3).
 *  When no takeover exists (extension missing/disabled), core renders these rows
 *  plus Recall all and the count-only fallback banner. */
/** Queue row attachment icons (lucide image / paperclip, matching the inline
 *  action icon style). Shared visual language between the core fallback row and
 *  the extension queue row: marks a message as carrying images/files. */
export function QueueAttachIcons({ hasImages, hasFiles, imageTitle, fileTitle }: {
  hasImages?: boolean; hasFiles?: boolean; imageTitle?: string; fileTitle?: string;
}) {
  if (!hasImages && !hasFiles) return null;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 2, flexShrink: 0, color: "var(--text-dim)" }}>
      {hasImages && (
        <span title={imageTitle} style={{ display: "inline-flex", alignItems: "center" }}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
            <circle cx="8.5" cy="8.5" r="1.5" />
            <polyline points="21 15 16 10 5 21" />
          </svg>
        </span>
      )}
      {hasFiles && (
        <span title={fileTitle} style={{ display: "inline-flex", alignItems: "center" }}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m21.44 11.05-9.19 9.19a6 6 0 0 1-8.49-8.49l8.57-8.57A4 4 0 1 1 18 8.84l-8.59 8.57a2 2 0 0 1-2.83-2.83l8.49-8.48" />
          </svg>
        </span>
      )}
    </span>
  );
}

function FallbackQueueRow({ kind, text, hasImages }: { kind: "steer" | "follow-up"; text: string; hasImages?: boolean }) {
  const { t } = useI18n();
  return (
    <div
      title={text}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "3px 10px",
        fontSize: 12,
        color: "var(--text-muted)",
        minWidth: 0,
      }}
    >
      <span
        style={{
          flexShrink: 0,
          fontSize: 10,
          fontFamily: "var(--font-mono)",
          padding: "1px 7px",
          borderRadius: 999,
          border: `1px solid ${kind === "steer" ? "color-mix(in srgb, var(--accent) 45%, transparent)" : "var(--border)"}`,
          color: kind === "steer" ? "var(--accent)" : "var(--text-dim)",
        }}
      >
        {kind === "steer" ? t("chat.steer") : t("chat.followUp")}
      </span>
      <QueueAttachIcons hasImages={hasImages} imageTitle={t("chat.queueHasImages")} fileTitle={t("chat.queueHasFiles")} />
      <span dir="auto" style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{text}</span>
    </div>
  );
}

/** Windows-10 "show desktop"-style thin vertical bar cycling the bottom panel states.
 *  The visible line stays thin, but the tap target is 32px wide (mobile-friendly). */
function BottomModeBar({ mode, onClick, height = 32, tapWidth = 32, count, label }: {
  mode: "full" | "queueHidden" | "minimal";
  onClick: () => void;
  height?: number;
  tapWidth?: number;
  count?: number;
  label?: string;
}) {
  const { t } = useI18n();
  // Label describes what the NEXT cycle step does (full → queueHidden →
  // minimal → full; the queueHidden level is skipped when the queue is
  // empty, so "full" jumps straight to "minimal" = collapse input).
  const nextLevel = mode === "full" ? (count ? "queueHidden" : "minimal") : mode === "queueHidden" ? "minimal" : "full";
  const defaultLabel = nextLevel === "queueHidden" ? t("chat.minimizeQueue") : nextLevel === "minimal" ? t("chat.minimizeInput") : t("chat.restoreBottom");
  const effectiveLabel = label ?? defaultLabel;
  return (
    <button
      type="button"
      onClick={onClick}
      title={effectiveLabel}
      aria-label={effectiveLabel}
      style={{
        flexShrink: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: tapWidth,
        height,
        padding: 0,
        background: "none",
        border: "none",
        borderRadius: 7,
        color: "var(--text-muted)",
        cursor: "pointer",
        transition: "background 0.12s, color 0.12s, box-shadow 0.12s",
      }}
      onMouseEnter={(e) => {
        e.currentTarget.style.background = "var(--bg-hover)";
        e.currentTarget.style.boxShadow = "0 0 0 1px var(--border)";
        e.currentTarget.style.color = "var(--text)";
      }}
      onMouseLeave={(e) => {
        e.currentTarget.style.background = "none";
        e.currentTarget.style.boxShadow = "none";
        e.currentTarget.style.color = "var(--text-muted)";
      }}
    >
      {typeof count === "number" && count > 0 && (
        <span
          style={{
            flexShrink: 0,
            fontSize: 10.5,
            fontFamily: "var(--font-mono)",
            color: mode === "minimal" ? "var(--accent)" : "inherit",
            lineHeight: 1,
          }}
        >
          {count}
        </span>
      )}
      <svg width="2" height="16" viewBox="0 0 2 16" style={{ flexShrink: 0, borderRadius: 1 }}>
        <rect x="0" y="0" width="2" height="16" fill={mode === "minimal" ? "var(--accent)" : "currentColor"} />
      </svg>
    </button>
  );
}

/** Handle (shared since the v4 13th review): three states — a capsule (with an embedded count ⎯ N ⎯ when a queue exists), a thin bar, or an "expand" affordance (upward chevron + base bar — the desktop collapsed restore control; the bare bar read as decoration, not as "expand"). Tap cycles the three bottom modes. */
function NotchHandle({ capsule, count, onClick, title, variant = "bar" }: {
  capsule: boolean;
  count: number;
  onClick: () => void;
  title: string;
  /** "expand" renders the chevron + base-bar pull-up tab (desktop restore); default keeps the thin grabber bar. */
  variant?: "bar" | "expand";
}) {
  if (variant === "expand") {
    return (
      <button
        type="button"
        aria-label={title}
        onClick={onClick}
        title={title}
        style={{
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          gap: 3,
          padding: "6px 18px 7px",
          background: "none",
          border: "none",
          borderRadius: 8,
          color: "var(--text-muted)",
          cursor: "pointer",
          transition: "background 0.12s, color 0.12s, box-shadow 0.12s",
        }}
        onMouseEnter={(e) => {
          e.currentTarget.style.background = "var(--bg-hover)";
          e.currentTarget.style.boxShadow = "0 0 0 1px var(--border)";
          e.currentTarget.style.color = "var(--text)";
        }}
        onMouseLeave={(e) => {
          e.currentTarget.style.background = "none";
          e.currentTarget.style.boxShadow = "none";
          e.currentTarget.style.color = "var(--text-muted)";
        }}
      >
        <svg width="24" height="12" viewBox="0 0 24 12" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden="true">
          <polyline points="4 9.5 12 2.5 20 9.5" />
        </svg>
        <span aria-hidden="true" style={{ width: 36, height: 4, borderRadius: 2, background: "currentColor", opacity: 0.45 }} />
      </button>
    );
  }
  if (!capsule) {
    return (
      <div
        aria-hidden="true"
        onClick={onClick}
        title={title}
        style={{ width: 28, height: 4, borderRadius: 2, background: "var(--border)", cursor: "pointer" }}
      />
    );
  }
  return (
    <button
      type="button"
      aria-label={title}
      onClick={onClick}
      title={title}
      style={{ display: "flex", alignItems: "center", padding: "3px 9px", background: "transparent", border: "none", cursor: "pointer" }}
    >
      {/* The capsule background wraps only the middle ⎯ N ⎯ content; the button ends stay transparent so the text below is not covered */}
      <span style={{ display: "flex", alignItems: "center", gap: 5, padding: "3px 9px", borderRadius: 99, background: "var(--border)", color: "var(--text-muted)", fontSize: 11, fontWeight: 700, lineHeight: 1.2 }}>
        <span aria-hidden="true" style={{ width: 9, height: 2, borderRadius: 1, background: "currentColor" }} />
        {count}
        <span aria-hidden="true" style={{ width: 9, height: 2, borderRadius: 1, background: "currentColor" }} />
      </span>
    </button>
  );
}

function ModelNoticeBanner({ tone, title, body, onClose, children }: { tone: "error" | "warning"; title: string; body: string; onClose?: () => void; children?: React.ReactNode }) {
  const { t } = useI18n();
  const color = tone === "error" ? "239,68,68" : "234,179,8";
  const textColor = tone === "error" ? "var(--danger)" : "var(--warning)";
  return (
    <div
      role="alert"
      style={{
        display: "flex",
        alignItems: "flex-start",
        gap: 8,
        maxHeight: 120,
        marginBottom: 8,
        padding: "7px 10px",
        overflowY: "auto",
        border: `1px solid rgba(${color},0.3)`,
        borderRadius: 6,
        background: `rgba(${color},0.07)`,
        color: textColor,
        fontSize: 11,
        lineHeight: 1.45,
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
        style={{ flexShrink: 0, marginTop: 1 }}
        aria-hidden="true"
      >
        <path d="M10.3 2.9 1.8 17a2 2 0 0 0 1.7 3h17a2 2 0 0 0 1.7-3L13.7 2.9a2 2 0 0 0-3.4 0Z" />
        <line x1="12" y1="9" x2="12" y2="13" />
        <line x1="12" y1="17" x2="12.01" y2="17" />
      </svg>
      <div style={{ minWidth: 0, flex: 1 }}>
        <div style={{ fontWeight: 600 }}>{title}</div>
        <div style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{body}</div>
        {children}
      </div>
      {onClose && (
        <button
          type="button"
          onClick={onClose}
          aria-label={t("sidebar.dismiss")}
          style={{
            flexShrink: 0,
            background: "none",
            border: "none",
            padding: "0 2px",
            cursor: "pointer",
            color: "inherit",
            opacity: 0.7,
            fontSize: 13,
            lineHeight: 1,
          }}
        >
          ×
        </button>
      )}
    </div>
  );
}

/**
 * The session's folder no longer exists: nothing was sent, and no model was asked (#1422).
 * `onFork` offers pi's Fork (pi 1.5.2): the session copied into a folder that exists.
 */
export function MissingCwdBanner({ cwd, onFork }: { cwd?: string | null; onFork?: () => void }) {
  const { t } = useI18n();
  if (!cwd) return null;
  return (
    <ModelNoticeBanner tone="error" title={t("chat.cwdMissingTitle")} body={t("chat.cwdMissingBody", { cwd })}>
      {onFork && (
        <button
          type="button"
          onClick={onFork}
          style={{
            display: "block",
            marginTop: 6,
            padding: "2px 8px",
            border: "1px solid currentColor",
            borderRadius: 5,
            background: "transparent",
            color: "inherit",
            cursor: "pointer",
            font: "inherit",
          }}
        >
          {t("chat.cwdMissingFork")}
        </button>
      )}
    </ModelNoticeBanner>
  );
}

export function ModelErrorBanner({ error }: { error?: string | null }) {
  const { t } = useI18n();
  if (!error) return null;
  return <ModelNoticeBanner tone="error" title={t("chat.modelError")} body={error} />;
}

/** True when the selected model is known to accept image input (#584). Unknown modality info never blocks the user. */
export function modelSupportsImageInput(
  model: { provider: string; modelId: string } | null | undefined,
  modelList: { id: string; name: string; provider: string; providerName?: string; input?: string[] }[] | undefined
): boolean {
  if (!model) return true;
  const entry = modelList?.find((m) => m.provider === model.provider && m.id === model.modelId);
  if (!entry || !entry.input) return true;
  return entry.input.includes("image");
}

/** Surfaces `enabledModels` patterns that matched nothing, so a typo is visible (#307). */
export function ModelScopeWarningBanner({ warnings }: { warnings?: string[] }) {
  const { t } = useI18n();
  if (!warnings || warnings.length === 0) return null;
  return (
    <ModelNoticeBanner
      tone="warning"
      title={warnings.length > 1 ? t("chat.modelScopeWarnings") : t("chat.modelScopeWarning")}
      body={warnings.join("\n")}
    />
  );
}

/** Compact icon-only action button for the streaming input row, with a
 *  hover/focus popover that carries the label + hint. Keeping the inline text
 *  out of the row prevents the two queue buttons from squeezing the textarea —
 *  the meaning lives in the popup (popup-only styling), the button itself stays a
 *  fixed square that never changes width. */
function StreamingActionButton({
  label, hint, disabled, onClick, bg, border, fg, lift, children, triggerProps, suppressHint,
}: {
  label: string;
  hint?: string;
  disabled?: boolean;
  onClick: () => void;
  bg: string;
  border: string;
  fg: string;
  /**
   * Keep the button clickable above the dormant-session veil (z-index 40), which
   * covers the whole composer to turn a click or the first keystroke into a
   * process start. Actions that carry their own intent set this so the veil does
   * not swallow the click: the file-level Fork (starts no backend) and Continue
   * (its prompt itself cold-starts the backend — swallowing the click lost the
   * send and forced a second click once the wake finished).
   */
  lift?: boolean;
  /** Primary-button variant menu gesture props (composerPrimaryVariants slot). */
  triggerProps?: Partial<PrimaryVariantTriggerProps>;
  /** The variant menu replaces the hover tooltip while it is available. */
  suppressHint?: boolean;
  children: React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const isMobile = useIsMobile();
  const active = !disabled;
  // Mobile touch targets are uniformly enlarged 120% (30 → 36px); icons scale proportionally.
  const size = isMobile ? 36 : 30;
  const iconScale = size / 30;
  return (
    <span
      style={{ position: "relative", display: "inline-flex", ...(lift ? { zIndex: 45 } : {}) }}
      onMouseEnter={() => setOpen(true)}
      onMouseLeave={() => setOpen(false)}
    >
      <button
        type="button"
        onClick={onClick}
        disabled={disabled}
        aria-label={label}
        onFocus={() => setOpen(true)}
        onBlur={() => setOpen(false)}
        {...triggerProps}
        style={{
          display: "inline-flex", alignItems: "center", justifyContent: "center",
          width: size, height: size, padding: 0,
          background: active ? bg : "none",
          border: `1px solid ${active ? border : "var(--border)"}`,
          borderRadius: Math.round(size * 0.27),
          color: active ? fg : "var(--text-dim)",
          cursor: active ? "pointer" : "not-allowed",
          transition: "background 0.12s",
          ...(triggerProps ? { WebkitTouchCallout: "none" as const, userSelect: "none" as const } : {}),
        }}
      >
        <span style={{ display: "inline-flex", transform: `scale(${iconScale})` }}>{children}</span>
      </button>
      {open && !suppressHint && (
        <span role="tooltip" style={{
          position: "absolute",
          bottom: "calc(100% + 6px)",
          right: 0,
          zIndex: 60,
          whiteSpace: "nowrap",
          padding: "4px 8px",
          fontSize: 11,
          fontWeight: 600,
          lineHeight: 1.4,
          color: "var(--text)",
          background: "var(--bg-panel)",
          border: "1px solid var(--border)",
          borderRadius: 6,
          boxShadow: "0 4px 12px rgba(0,0,0,0.18)",
          pointerEvents: "none",
        }}>
          {label}
          {hint ? <span style={{ color: "var(--text-dim)", fontWeight: 500, marginLeft: 6 }}>{hint}</span> : null}
        </span>
      )}
    </span>
  );
}

// ============================================================================
// Mobile "WeChat-style" input-area helpers (mobile input plan v3)
// ============================================================================

/** base64 → Blob (for rebuilding image previews on clear-undo/trash-restore: the snapshot holds only data references, previewUrl must be reconstructed). */
export function base64ToBlob(b64: string, mimeType: string): Blob {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: mimeType });
}

// ============================================================================
// Mobile "WeChat-style" state matrix (mobile input plan §3/§7; dropped in the
// v4 10th review: the placeholder matrix is retired — same logic as desktop, no
// separately maintained levels) —
// pure function: the component renders from the result, and unit tests pin the
// matrix (P8).
// ============================================================================

/** Mobile right-side button matrix (v4, §19): the left group is gone, all buttons
 *  live on the right — ＋(info panel)/images are persistent, while the conditional
 *  buttons (clear/🎤/continue/send/stop/steer/queue) float in at the render layer
 *  when "focused or has content"; the matrix only decides existence.
 *  canSteerFromQueue (restored in the 11th review): with an empty input and a
 *  non-empty queue the steer button reappears — clicking dispatches the first
 *  queued follow-up as a steer (v3 S9a entry regression; the sendQueued
 *  empty-input path supports it natively). */
export interface MobileComposerMatrix {
  hasContent: boolean;
  /** steer/⏰ (while running) enabled when there is text or images (v4 9th review: images unblocked — the pipeline already forwards images). */
  steerReady: boolean;
  /** Send button enabled: idle = has content; running = has text and no images. */
  sendEnabled: boolean;
  /** ＋ info-panel entry (persistent; replaces the v3 ⓘ). */
  plus: boolean;
  /** Images (persistent; disabled while running). */
  image: boolean;
  /** Clear × (when there is content). */
  clear: boolean;
  /** Continue (empty input and not running; the render site also &&s onContinue && canContinue). */
  cont: boolean;
  /** Send (idle with content; not rendered while running — steer is the only entry point, avoiding a duplicate button since the v4 5th review). */
  send: boolean;
  /** Stop (while running; since v4 [user decision] no longer limited to empty input). */
  stop: boolean;
  /** Steer (running with content; the disable-with-images rule follows F3). */
  steer: boolean;
  /** Queue (running with content; the disable-with-images rule follows F3). */
  clock: boolean;
  /** Fork a new session (when there is content; shown running or idle, silent in the background without switching). */
  fork: boolean;
}

/** Context-meter extension seam: contextUsage → slot extra.context snapshot;
 *  null/undefined pass through as null (the extension's gray "no context data"
 *  state). urgency is the full contextUrgency(percent) result (level/color/bg/
 *  border — the host is the single source of the color scale; the extension
 *  ships no palette of its own). */
export function buildExtContextSnapshot(
  contextUsage: Pick<ContextUsage, "percent" | "contextWindow" | "tokens"> | null | undefined,
  urgency: CtxUrgency,
): { percent: number | null; contextWindow: number | null; tokens: number | null; urgency: CtxUrgency } | null {
  if (!contextUsage) return null;
  return {
    percent: contextUsage.percent ?? null,
    // 0 = window unknown (ratio-only backends, e.g. qoder): expose null so the
    // meter renders its "unknown window" tooltip instead of "window 0".
    contextWindow: contextUsage.contextWindow > 0 ? contextUsage.contextWindow : null,
    tokens: contextUsage.tokens ?? null,
    urgency,
  };
}

export function computeMobileComposerMatrix(opts: {
  isStreaming: boolean;
  hasInputText: boolean;
  imageCount: number;
  canSteerFromQueue?: boolean;
  hasSteerCapability: boolean;
  hasFollowUpCapability: boolean;
  hasAbortCapability: boolean;
}): MobileComposerMatrix {
  const { isStreaming, hasInputText, imageCount, canSteerFromQueue, hasSteerCapability, hasFollowUpCapability, hasAbortCapability } = opts;
  const hasContent = hasInputText || imageCount > 0;
  // v4 9th review: images unblocked — the steer/followUp pipeline already
  // forwards images (onSteer/onFollowUp/onPromptWithStreamingBehavior); the
  // disable was purely an old F3 UI-layer constraint. Any content can steer now.
  const steerReady = hasContent;
  if (!isStreaming) {
    return {
      hasContent,
      steerReady: false,
      sendEnabled: hasContent,
      plus: true,
      image: true,
      clear: hasContent,
      cont: !hasContent,
      send: hasContent,
      stop: false,
      steer: false,
      clock: false,
      fork: hasContent,
    };
  }
  return {
    hasContent,
    steerReady,
    sendEnabled: steerReady,
    plus: true,
    image: true,
    clear: hasContent,
    cont: false,
    // v4 5th review: no Send while running (duplicate of steer — both are sendQueued("steer"); steer is the single entry)
    send: false,
    stop: hasAbortCapability,
    // v4 11th review: with empty input but a non-empty queue, steer still appears — clicking dispatches the first queued entry as a steer (the empty-input sendQueued path supports it natively)
    steer: hasSteerCapability && (hasContent || Boolean(canSteerFromQueue)),
    clock: hasFollowUpCapability && hasContent,
    fork: hasContent,
  };
}

/** Steering rows are read-only when the backend injected them into its own process
 *  and the protocol can't take them back (CLI backends such as zcode). A backend
 *  without a steer surface never produces steering rows, and pi-protocol backends
 *  reinject on every queue mutation (`steerQueueManage`), so those stay manageable. */
export function computeQueueSteerReadonly(caps: Record<string, boolean> | null | undefined): boolean {
  return caps?.steer === true && caps.steerQueueManage !== true;
}

/** True when the backend declares capabilities but has no mid-run steer surface
 *  (qoder/codex/cursor/…): running input can only queue for the next turn, so the
 *  queue affordances must stop promising "press Enter again to interrupt". Local pi
 *  sessions pass no capabilities and keep the steer wording. */
export function computeQueueOnlyBackend(caps: Record<string, boolean> | null | undefined): boolean {
  return caps != null && caps.steer !== true;
}

/** Mobile matrix icon button: 32×32 hit area, no background, 120ms fade-in on
 *  entry (a lightweight take on the WeChat "＋↔send" transition). Pure display
 *  component; enable state and tint come from the caller. */
function MobileIconButton({ label, title, onClick, disabled, color, onPointerDown, lift, children, triggerProps }: {
  label: string;
  title?: string;
  onClick: () => void;
  disabled?: boolean;
  color?: string;
  onPointerDown?: React.PointerEventHandler<HTMLButtonElement>;
  /** Keep the button clickable above the dormant-session veil (see StreamingActionButton). */
  lift?: boolean;
  /** Primary-button variant menu gesture props (composerPrimaryVariants slot). */
  triggerProps?: Partial<PrimaryVariantTriggerProps>;
  children: React.ReactNode;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={title ?? label}
      disabled={disabled}
      onPointerDown={onPointerDown}
      onClick={onClick}
      {...triggerProps}
      className="ci-mobile-icon"
      style={{
        flexShrink: 0,
        display: "flex",
        alignItems: "center",
        justifyContent: "center",
        width: 32,
        height: 32,
        padding: 0,
        background: "none",
        border: "none",
        borderRadius: 9,
        color: color ?? "var(--text-muted)",
        opacity: disabled ? 0.4 : 1,
        cursor: disabled ? "not-allowed" : "pointer",
        transition: "opacity 0.12s, color 0.12s",
        ...(triggerProps ? { WebkitTouchCallout: "none" as const, userSelect: "none" as const } : {}),
        ...(lift ? { position: "relative" as const, zIndex: 45 } : {}),
      }}
    >
      {children}
    </button>
  );
}

/** ⓘ sheet collapsible section row: header row (tap to toggle) + expandable body. Single-open behavior is controlled by parent state. */
function SheetSection({ label, summary, badge, open, onToggle, children }: {
  label: string;
  summary?: React.ReactNode;
  badge?: React.ReactNode;
  open: boolean;
  onToggle: () => void;
  children?: React.ReactNode;
}) {
  return (
    <div style={{ borderBottom: "1px solid color-mix(in srgb, var(--border) 60%, transparent)" }}>
      <button
        type="button"
        onClick={onToggle}
        aria-expanded={open}
        style={{
          width: "100%",
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "11px 14px",
          background: "none",
          border: "none",
          color: "var(--text)",
          cursor: "pointer",
          fontSize: 13.5,
          textAlign: "left",
        }}
      >
        <span style={{ flexShrink: 0, display: "inline-flex", width: 7, height: 7, borderRadius: 99, background: "var(--accent)", opacity: 0.75 }} />
        <span style={{ flexShrink: 0, fontWeight: 600 }}>{label}</span>
        <span title={typeof summary === "string" ? summary : undefined} style={{ minWidth: 0, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: "var(--text-muted)", fontSize: 12.5, textAlign: "right" }}>{summary}</span>
        {badge}
        <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--text-dim)" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, transform: open ? "rotate(180deg)" : undefined, transition: "transform 0.15s" }}>
          <polyline points="6 9 12 15 18 9" />
        </svg>
      </button>
      {open && <div style={{ padding: "0 14px 12px" }}>{children}</div>}
    </div>
  );
}

/** Option row (inside the sheet): check state + label + right-side description. */
function SheetOptionRow({ active, label, desc, onClick }: {
  active: boolean;
  label: React.ReactNode;
  desc?: React.ReactNode;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      style={{
        width: "100%",
        display: "flex",
        alignItems: "center",
        gap: 8,
        padding: "8px 10px",
        background: active ? "var(--bg-selected)" : "none",
        border: "none",
        borderRadius: 7,
        color: active ? "var(--text)" : "var(--text-muted)",
        cursor: "pointer",
        fontSize: 12.5,
        textAlign: "left",
        fontWeight: active ? 600 : 400,
      }}
    >
      {active
        ? <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>
        : <span style={{ width: 10, flexShrink: 0 }} />}
      <span style={{ flex: 1, minWidth: 0 }}>{label}</span>
      {desc != null && <span style={{ fontSize: 11, color: "var(--text-dim)", marginLeft: 8 }}>{desc}</span>}
    </button>
  );
}

/** Mini inline action button inside the sheet (queue recall/import/export). */
function sheetMiniBtn(): React.CSSProperties {
  return {
    display: "inline-flex",
    alignItems: "center",
    padding: "5px 10px",
    background: "none",
    border: "1px solid var(--border)",
    borderRadius: 7,
    color: "var(--text)",
    cursor: "pointer",
    fontSize: 11.5,
    whiteSpace: "nowrap",
  };
}

/** New-session promotion detection: provisional draft key (`new:<draftId>:<cwd>`)
 *  → real session id. This is not "switching sessions" — a session switch bumps
 *  AppShell's sessionKey and remounts the whole ChatWindow, so this instance's
 *  previousDraftKey is undefined; only a `new:…` → sid migration while the same
 *  composer tree stays alive counts as a promotion. */
export function isDraftKeyPromotion(previous: string | undefined, next: string | undefined): boolean {
  return typeof previous === "string" && previous.startsWith("new:")
    && typeof next === "string" && !next.startsWith("new:");
}

// Focus handoff: the moment a new session is sent, the composer moves from
// "centered on the welcome page" to "bottom of the message flow" — two different
// DOM positions, the whole ChatInput remounts, and focus dies with the old node
// → the mobile keyboard collapses and IME composition is lost. On unmount the
// old instance records "focus is on me" in module scope; the new instance picks
// it up on mount (after a send in an existing session focus already stays in the
// box, so both branches align).
let composerLiveFocused = false;
let pendingFocusHandoff = false;

// Keep the slash and argument-completion palettes visually consistent.
function paletteShellStyle(maxHeight: string): React.CSSProperties {
  return {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: "calc(100% + 8px)",
    zIndex: 120,
    background: "var(--bg)",
    border: "1px solid var(--border)",
    borderRadius: 8,
    boxShadow: "0 -6px 20px rgba(0,0,0,0.12)",
    overflow: "hidden",
    boxSizing: "border-box",
    display: "flex",
    flexDirection: "column",
    maxHeight,
  };
}

function paletteHeaderStyle(): React.CSSProperties {
  return {
    padding: "8px 10px",
    borderBottom: "1px solid var(--border)",
    display: "flex",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
    fontSize: 11,
    color: "var(--text-dim)",
    flexShrink: 0,
  };
}

function paletteCardStyle(active: boolean): React.CSSProperties {
  return {
    width: "100%",
    minWidth: 0,
    display: "flex",
    flexDirection: "column",
    alignItems: "flex-start",
    gap: 4,
    justifyContent: "center",
    padding: "8px 10px",
    border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
    borderRadius: 7,
    background: active ? "var(--bg-selected)" : "var(--bg-panel)",
    color: "var(--text)",
    cursor: "pointer",
    textAlign: "left",
    boxShadow: active ? "0 0 0 1px color-mix(in srgb, var(--accent) 28%, transparent)" : "none",
  };
}

const ChatInputInner = forwardRef<ChatInputHandle, Props>(function ChatInput({
  sessionId,
  onSend, onAbort, onScrollTranscript, aborting, onForkNew, onSteer, onSideChat, onFollowUp, onQueueFollowUp, onQueueSteerSend, canContinue, onContinue, onConvertQueueItem, isStreaming, model, isAutoModelSelection, modelNames, modelList, modelError, missingCwd, onForkMissingCwd, showReconnectNotice, modelScopeWarnings, allModelList, onLoadAllModels, onModelChange, modelSwitching, gatewayRestartHint, onRefreshModels, onReloadModels, sessionBackendType, modelsRefreshing,
  sessionCapabilities, onSwitchPermissionMode, permissionMode, permissionModes,
  contextPercent, contextUsage, onSessionStatsPanelOpen, onCompact, onAbortCompaction, isCompacting, compactError, compactResult, compactQueued, onCancelCompactQueue, modelSwitchPending, toolPreset, onToolPresetChange,  thinkingLevel, isAutoThinkingSelection = false, onThinkingLevelChange, availableThinkingLevels, thinkingLevelMap,
  retryInfo, queuedMessages, tasks, inputHistory = [], onRecallQueue,
  onExportQueue, onImportQueue, onStageImport, onMoveQueue, onRecallOne, onRequeueAt, onRemoveQueueItem,
  queueTrash, onRestoreQueueItem, onPurgeQueueTrash, onTrashComposerInput, onRestoreComposerTrash,
  slashCommands, slashCommandsLoading, onLoadSlashCommands, onGetArgumentCompletions,
  extensionUiOpen = false, extensionUiWaiting = false, awaitsAnswer = false,
  onBuiltinCommand,
  soundEnabled, onSoundToggle, onAudioUnlock,
  onPromptWithStreamingBehavior,
  draftKey,
  cwd,
  suppressDraft,
  extensionStatuses = [],
  extensionWidgets = [],
  extensionFooter = null,
  onAttachFiles,
  docFilesToUpload = false,
  defaultModel, onSetDefaultModel,
  onDismissCompactError,
  savedDefaultThinkingLevel, onSetDefaultThinkingLevel,
  compact = false,
  centerColumn = false,
}: Props, ref) {
  const { t } = useI18n();
  // Context urgency (lib/context-urgency.ts is the single source): colors the
  // idle-state compact button/dialog dot; the critical-level breathe animation
  // applies only while idle (the compacting/queued states keep their red/yellow
  // action colors and add no animation).
  const ctxUrg = contextUrgency(contextPercent);
  const idleCtxColor = ctxUrg.color;
  const idleCtxBreathe = ctxUrg.level === "critical" ? CTX_BREATHE_CSS : undefined;
  // ── Context-meter extension seam (§4/§5): context snapshot + compaction tri-state
  //    + session-panel entry forwarded to composerTools / modelInfoLead — the host
  //    holds zero display logic; presentation/interaction live entirely in the extension.
  const extSeamContext = buildExtContextSnapshot(contextUsage, ctxUrg);
  const extSeamCompact = useMemo(() => ({ onCompact, onAbortCompaction, onCancelCompactQueue, isCompacting, compactQueued }), [onCompact, onAbortCompaction, onCancelCompactQueue, isCompacting, compactQueued]);
  const { fontSize } = useChatAppearance();
  const { ui: uiFontFamily, uiWeight } = useFontPreferences();
  const isMobile = useIsMobile();
  const isCompact = useIsCompact();
  const isCoarsePointer = useIsCoarsePointer();
  // Upstream initializes value with getDraft(draftKey) at mount; this fork never
  // auto-restores drafts (they surface in the queue-recovery dialog instead —
  // see the draftKey effect below), so the box always starts empty.
  // The controls row under the composer: a finger's 44px on a phone.
  const controlSize = isMobile ? 44 : 28;
  // Icon-only row buttons use a tighter desktop cell (24px) so the 15px glyphs sit
  // closer together; labeled chips keep controlSize. Mobile keeps the 44px touch size.
  const iconControlSize = isMobile ? 44 : 24;
  const stackedComposer = stacksComposerLayout(compact, isMobile, isStreaming);
  const enterSendMode = useEnterSendMode();
  const [value, setValue] = useState("");
  const [modelDropdownOpen, setModelDropdownOpen] = useState(false);
  const [modelFilter] = useState("");
  // Per-provider collapse state in the model dropdown. Providers are collapsed
  // by default when there are many (>2 providers & >6 models total); the
  // provider that holds the currently-selected model is always expanded so the
  // active selection stays visible. Users can toggle each group afterwards.
  const [, setCollapsedProviders] = useState<Record<string, boolean>>({});
  const collapsedProvidersInitializedRef = useRef(false);
  const [toolDropdownOpen, setToolDropdownOpen] = useState(false);
  // Mobile ＋ panel (v4: ⓘ upgraded into the ＋ panel — model/thinking/tools/
  // compaction/sound/queue sections + extension status/extension panels (open by
  // default) + bottom action area (core: camera/files//commands; the composerTools
  // slot supplies the rest))
  const [infoSheetOpen, setInfoSheetOpen] = useState(false);
  const [infoSheetSections, setInfoSheetSections] = useState<Set<"model" | "thinking" | "permission" | "tools" | "extStatus" | "extWidgets" | "extFooter">>(new Set());
  const [infoSheetBottom, setInfoSheetBottom] = useState(12);
  const [infoSheetMaxHeight, setInfoSheetMaxHeight] = useState(480);
  const infoSheetBodyRef = useRef<HTMLDivElement>(null);
  const infoSheetContentRef = useRef<HTMLDivElement>(null);
  const [infoSheetScrollCue, setInfoSheetScrollCue] = useState({ up: false, down: false });
  const queueImportInputRef = useRef<HTMLInputElement>(null);
  const [attachedImages, setAttachedImages] = useState<AttachedImage[]>([]);
  const [attachedFiles, setAttachedFiles] = useState<AttachedFile[]>([]);
  const anyFileInputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);
  const trimmedValue = value.trimStart();
  const bashMode = attachedImages.length === 0 && trimmedValue.startsWith("!");
  const bashExcluded = bashMode && trimmedValue.startsWith("!!");
  const [slashMenuMaxHeight, setSlashMenuMaxHeight] = useState<number | null>(null);
  // P1 palette ownership: an installed composer extension (aiti-ai-input) declares itself through a
  // client service; the host keeps rendering its own palette until the takeover flag is consumed (P2).
  const aiInputPalette = useSyncExternalStore(
    (onChange) => onExtClientServiceChange((key) => { if (key === "aiti-ai-input.palette") onChange(); }),
    () => Boolean(getExtClientService("aiti-ai-input.palette")),
    () => false,
  );
  const [argumentCompletions, setArgumentCompletions] = useState<Array<{ value: string; label: string; description?: string }>>([]);
  const argumentCompletionsRef = useRef(argumentCompletions);
  argumentCompletionsRef.current = argumentCompletions;
  const [argumentCompletionIndex, setArgumentCompletionIndex] = useState(0);
  const [argumentCompletionMaxHeight, setArgumentCompletionMaxHeight] = useState<number | null>(null);
  const [argumentCaretRevision, setArgumentCaretRevision] = useState(0);
  const [atQuery, setAtQuery] = useState<AtQueryMatch | null>(null);
  /** The file the @ menu just inserted, until the next edit: a backspace into it reopens the menu, as in the TUI. */
  const pickedFileRef = useRef<AtQueryMatch["folder"]>(undefined);
  const [atMenuMaxHeight, setAtMenuMaxHeight] = useState<number | null>(null);
  const [imageWarningDismissed, setImageWarningDismissed] = useState(false);
  const [historyMenuOpen, setHistoryMenuOpen] = useState(false);
  const [historyActiveIndex, setHistoryActiveIndex] = useState(0);
  // Direct session-history paging (shell-style ↑/↓, when no queued messages):
  // null = not paging; while paging, tracks the matched history index plus the
  // original text we wrote into the box (to detect manual edits → auto-exit paging).
  const historyNavIndexRef = useRef<number | null>(null);
  const historyNavTextRef = useRef<string>("");
  // Recall mutex: forbids concurrent recall/requeue while ↑/↓ is held down or a
  // row button is tapped repeatedly, so one entry cannot be requeued twice or orphaned.
  const recallBusyRef = useRef(false);
  const [builtinCommandPending, setBuiltinCommandPending] = useState(false);
  const builtinCommandPendingRef = useRef(false);
  const builtinCommandFocusRef = useRef<HTMLTextAreaElement | null>(null);
  const [fileIndex, setFileIndex] = useState<{ cwd: string; entries: FileIndexEntry[]; truncated: boolean } | null>(null);
  const [fileIndexLoading, setFileIndexLoading] = useState(false);
  const [skillDormancyState, setSkillDormancyState] = useState<{
    cwd: string;
    values: Record<string, boolean>;
  } | null>(null);
  const skillDormancy = cwd && skillDormancyState?.cwd === cwd
    ? skillDormancyState.values
    : {};

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const chatHooksRef = useRef<ReturnType<typeof useChatHooks>>([]);
  chatHooksRef.current = useChatHooks();
  const toolDropdownRef = useRef<HTMLDivElement>(null);
  const historyMenuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  // Cycle the bottom panels (queue banner + input + toolbar) to leave more
  // room for the conversation during long runs. Persisted so the choice
  // survives reloads. Clicking the thin BottomModeBar cycles on every screen
  // size; the swipe gestures below are touch-only.
  //   full        → everything visible
  //   queueHidden → queue banner hidden, input + toolbar visible
  //   minimal     → only a slim capsule bar (with the cycle button) remains
  type BottomMode = "full" | "queueHidden" | "minimal";
  const [bottomMode, setBottomMode] = useState<BottomMode>(() => {
    if (typeof window === "undefined") return "full";
    // Mobile new session (welcome page): enough space, don't fold — ignore persisted minimal/queueHidden.
    if (isMobile && sessionId == null) return "full";
    try {
      const v = window.localStorage.getItem("pi-chat-bottom-mode");
      return v === "queueHidden" || v === "minimal" ? v : "full";
    } catch { return "full"; }
  });
  const bottomModeRef = useRef(bottomMode);
  useEffect(() => { bottomModeRef.current = bottomMode; }, [bottomMode]);
  // Mobile new session (welcome page, no session id): input folding is disabled
  // entirely — no handle rendered, swipe gestures inert, bottom mode pinned to
  // full. Only the centered input bar exists and there is no message flow to make
  // room for, so folding is pure downside; once the first message is sent the
  // sessionId lands → the three-mode folding resumes automatically.
  const foldDisabled = isMobile && sessionId == null;
  const effectiveBottomMode: BottomMode = foldDisabled ? "full" : bottomMode;
  // Mobile folded to minimal: flash a one-time "swipe up from the bottom to pull
  // the input back" hint (auto-dismisses) plus a low-frequency handle pulse.
  // Fires on every entry into minimal; cleared on expand (effect cleanup cancels
  // the timer early).
  const [collapseHintVisible, setCollapseHintVisible] = useState(false);
  const prevEffectiveModeRef = useRef<BottomMode>(effectiveBottomMode);
  useEffect(() => {
    const prev = prevEffectiveModeRef.current;
    prevEffectiveModeRef.current = effectiveBottomMode;
    if (!isMobile || effectiveBottomMode !== "minimal" || prev === "minimal") return;
    setCollapseHintVisible(true);
    const timer = window.setTimeout(() => setCollapseHintVisible(false), 4000);
    return () => window.clearTimeout(timer);
  }, [isMobile, effectiveBottomMode]);
  // Mirrors the live queue count for cycleBottomMode (defined before queueCount).
  const queueCountRef = useRef(0);
  const cycleBottomMode = useCallback((dir: 1 | -1 = 1, wrap = true) => {
    if (foldDisabled) return;
    const prev = bottomModeRef.current;
    // With no queued messages the "queue hidden" level is pointless, so both
    // swipes and click-cycles skip it: full ↔ minimal directly.
    const order: BottomMode[] = queueCountRef.current === 0
      ? ["full", "minimal"]
      : ["full", "queueHidden", "minimal"];
    let idx = order.indexOf(prev);
    if (idx === -1) {
      // A persisted queueHidden is no longer in order once the queue empties
      // (indexOf=-1) — normalize toward its parent level (full): +1 → minimal
      // (matching the BottomModeBar label), -1 → stay expanded.
      idx = order.indexOf("full");
    }
    // Swipe gestures must NOT wrap: swiping up from "full" (already fully
    // expanded) must stay at "full" instead of cycling to "minimal" (which
    // collapses the input area); same for swiping down from "minimal".
    const nextIdx = wrap
      ? (idx + dir + order.length) % order.length
      : Math.min(order.length - 1, Math.max(0, idx + dir));
    const next = order[nextIdx];
    try { window.localStorage.setItem("pi-chat-bottom-mode", next); } catch { /* ignore */ }
    if (next === "minimal") {
      setModelDropdownOpen(false);
    }
    setBottomMode(next);
  }, [foldDisabled]);

  // Swipe gestures on the bottom panels: swipe down collapses one level
  // (full → queueHidden → minimal), swipe up expands one level back.
  const SWIPE_THRESHOLD = 44;
  const touchStartRef = useRef<{ y: number; x: number; active: boolean } | null>(null);
  const [swipeHint, setSwipeHint] = useState<"up" | "down" | null>(null);
  const handleTouchStart = useCallback((e: React.TouchEvent) => {
    if (!isMobile) return;
    if (foldDisabled) {
      // Mobile new-session (welcome page): collapsing fully disabled, swipe gestures not registered
      touchStartRef.current = null;
      return;
    }
    // Gestures disabled while the ⓘ sheet is open (a swipe on the overlay must not fold the bottom area)
    if (infoSheetOpen) {
      touchStartRef.current = null;
      return;
    }
    if (e.target instanceof Element) {
      // Text editing / scrolling inside the textarea takes priority.
      if (e.target.closest("textarea")) {
        touchStartRef.current = null;
        return;
      }
      // Affix-slot buttons (core × / extension 🎤): push-to-talk is a long-press gesture and must never be treated as a collapse swipe
      if (e.target.closest("[data-composer-affix]")) {
        touchStartRef.current = null;
        return;
      }
      // Popup panels floating above the input area (model list/ slash, @, history
      // menu/thinking, tools dropdown): scrolling the list inside a panel is a
      // normal action and must not be read as a downward fold gesture collapsing
      // the whole bottom input area.
      if (e.target.closest("[data-input-overlay]")) {
        touchStartRef.current = null;
        return;
      }
    }
    const t = e.touches[0];
    touchStartRef.current = { y: t.clientY, x: t.clientX, active: true };
  }, [isMobile, infoSheetOpen, foldDisabled]);
  const handleTouchMove = useCallback((e: React.TouchEvent) => {
    const s = touchStartRef.current;
    if (!s || !s.active || !isMobile) return;
    const t = e.touches[0];
    const dy = t.clientY - s.y;
    const dx = t.clientX - s.x;
    // Horizontal-dominant gesture: cancel (edge swipes / other horizontal UX).
    if (Math.abs(dx) > Math.abs(dy) * 1.5 && Math.abs(dx) > 24) {
      touchStartRef.current = null;
      setSwipeHint(null);
      return;
    }
    if (dy > SWIPE_THRESHOLD) setSwipeHint("down");
    else if (dy < -SWIPE_THRESHOLD) setSwipeHint("up");
    else setSwipeHint(null);
  }, [isMobile]);
  const handleTouchEnd = useCallback((e: React.TouchEvent) => {
    setSwipeHint(null);
    const s = touchStartRef.current;
    touchStartRef.current = null;
    if (!s || !s.active || !isMobile) return;
    const t = e.changedTouches[0];
    const dy = t.clientY - s.y;
    if (Math.abs(dy) < SWIPE_THRESHOLD) return;
    // Swipe down = collapse further (full→queueHidden→minimal), swipe up = expand back.
    // No wrapping: hitting either end keeps that state.
    cycleBottomMode(dy > 0 ? 1 : -1, false);
  }, [isMobile, cycleBottomMode]);
  // ── Queue panel (the queue-keeper extension renders it via the queuePanel slot; core keeps only the count and edit-intent) ──
  const queueCount = (queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0);
  const trashCount = queueTrash?.length ?? 0;
  // v4 queue visibility (§19): any queue growth (enqueue/import/recovery/Re-queue —
  // a rising queueCount covers all paths) → force bottomMode back to full + pulse
  // the banner once. prevQueueCountRef starts at the current value on mount, so a
  // session's pre-existing restored queue does not trigger; recall/steer injection
  // shrinking the queue does not trigger either.
  const prevQueueCountRef = useRef<number | null>(null);
  const queueBannerRef = useRef<HTMLDivElement | null>(null);
  const [queueBannerPulse, setQueueBannerPulse] = useState(0);
  useEffect(() => {
    const prev = prevQueueCountRef.current;
    prevQueueCountRef.current = queueCount;
    if (prev == null || queueCount <= prev) return;
    setBottomMode((m) => {
      if (m !== "full") {
        try { window.localStorage.setItem("pi-chat-bottom-mode", "full"); } catch { /* ignore */ }
        return "full";
      }
      return m;
    });
    setQueueBannerPulse((p) => p + 1);
  }, [queueCount]);
  // Re-trigger the pulse animation via DOM class manipulation (the extension panel is not remounted — its expanded state/scroll position survive)
  useEffect(() => {
    if (queueBannerPulse === 0) return;
    const el = queueBannerRef.current;
    if (!el) return;
    el.classList.remove("queue-banner-pulse");
    void el.offsetWidth; // force a reflow to restart the animation
    el.classList.add("queue-banner-pulse");
  }, [queueBannerPulse]);
  // Oversized-attachment notice (a core-owned lightweight notice; queue-panel notifications moved to the extension along with the UI)
  const [fileNotice, setFileNotice] = useState<{ text: string; ok: boolean } | null>(null);
  const fileNoticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const showFileNotice = useCallback((text: string, ok: boolean) => {
    setFileNotice({ text, ok });
    if (fileNoticeTimerRef.current) clearTimeout(fileNoticeTimerRef.current);
    fileNoticeTimerRef.current = setTimeout(() => setFileNotice(null), 3000);
  }, []);

  // Double-press stop confirm (Settings > Chat): the first press of the stop
  // key opens a short window (the hint above the composer), the second one
  // inside it stops the run.
  const stopConfirmArmed = useStopConfirmArmed();
  const stopConfirmDouble = useStopConfirmMode() === "double";
  // A run that ended (any stop path) or an unmount closes the confirm window.
  useEffect(() => {
    if (!isStreaming) cancelStopConfirm();
    return cancelStopConfirm;
  }, [isStreaming]);

  // P3 takeover detection: an actual item in the queuePanel slot (extension
  // materialized and feature on) → hide the core fallback banner; the extension
  // renders the full UI through the slot. The capability contract
  // EXT_PROVIDES.queuePanel stays registered in lib/ext/types.ts (documentation);
  // at runtime the actual slot items decide — feature off/unloaded/async load
  // incomplete falls back to the banner (zero data migration; sidecar/trash all
  // live in core).
  const extOwnsQueuePanel = useExtSlotItems("queuePanel").length > 0;

  // Model button takeover (the model-wizard extension): an item with render in the
  // modelSelector slot → render the extension component in place of the native
  // ModelSelector (handed the same model/options/onChange contract); unregistered/
  // still loading → native dropdown fallback with zero regression (the same
  // springboard pattern as fileViewer). useExtSlotItems materializes on demand.
  const modelSelectorTakeover = useExtSlotItems("modelSelector").find(hasExtRender);

  // Assemble queuePanel slot props (core → extension: live view + trash + action
  // primitives). All actions forward ChatInput's existing RPC handlers;
  // parseImport/downloadExport pass core pure functions straight through (single
  // implementation, zero logic in the extension).
  const queuePanelExtra: QueuePanelProps = {
    live: {
      steering: (queuedMessages?.steering ?? []).map((text, i) => ({
        id: `steer:${i}`, kind: "steer" as const, text,
        hasImages: Boolean(queuedMessages?.steeringHasImages?.[i]), hasFiles: false, queuedAt: 0, index: i,
      })),
      followUp: (queuedMessages?.followUp ?? []).map((text, i) => ({
        id: `followUp:${i}`, kind: "followUp" as const, text,
        hasImages: Boolean(queuedMessages?.followUpHasImages?.[i]), hasFiles: false, queuedAt: 0, index: i,
      })),
    },
    trash: queueTrash ?? null,
    queueCount,
    trashCount,
    // Steering rows are readonly only for backends that injected them into their own
    // process and can't take them back (see computeQueueSteerReadonly): zcode-style
    // CLI backends raise AgentCommandError on recall/move/convert, so the panel hides
    // those row actions up front. pi-protocol backends reinject their remote queue,
    // and steer-incapable backends never produce steering rows at all.
    steerReadonly: computeQueueSteerReadonly(sessionCapabilities),
    actions: {
      move: (kind, from, to) => kind !== "composer" ? (onMoveQueue?.(kind, from, to) ?? Promise.resolve(false)) : Promise.resolve(false),
      convert: (kind, index, target) => kind !== "composer" && target !== "composer" ? (onConvertQueueItem?.(kind, index, target) ?? Promise.resolve(false)) : Promise.resolve(false),
      // Recall into the input box (the edit-intent state machine lives in core; the extension only triggers) — returns the text for display
      recallOne: async (kind, index) => {
        if (kind === "composer") return null; // composer trash entries never go through queue recall (restoreToComposer only)
        const text = await handleRecallOne(kind, index);
        return text ? { text } : null;
      },
      requeueAt: (kind, index, text, images) => kind !== "composer" ? (onRequeueAt?.(kind, index, text, images) ?? Promise.resolve(false)) : Promise.resolve(false),
      // Soft delete (→ trash; touches no core edit-intent path; the undo toast is managed inside the extension)
      remove: (kind, index, opts) => kind !== "composer" ? (handleRemoveQueueItem(kind, index, opts) ?? Promise.resolve(null)) : Promise.resolve(null),
      restore: (id, index) => onRestoreQueueItem?.(id, index) ?? Promise.resolve(false),
      // Trash composer (cleared-input) entry → restore into the input box for continued editing (core fetches the full content and refills)
      restoreToComposer: (id) => handleRestoreComposerTrash(id),
      purge: (ids) => onPurgeQueueTrash?.(ids) ?? Promise.resolve(false),
      recallAll: () => onRecallQueue?.(),
      // Presence = capability: ChatWindow unwires onQueueSteerSend when the backend has no
      // mid-run steer surface, so handing over a wrapper that only no-ops inside would let
      // the panel delete the entry it "steered" — input gone, nothing sent.
      steerSend: onQueueSteerSend ? (text, images) => onQueueSteerSend(text, images?.length ? images.map((im) => ({ data: im.data, mimeType: im.mimeType, previewUrl: `data:${im.mimeType};base64,${im.data}` })) : undefined) : undefined,
      exportAll: () => onExportQueue?.() ?? Promise.resolve(null),
      downloadExport: (entries, meta, format) => downloadQueueExport(entries, meta, format),
      parseImport: (content) => parseQueueImport(content),
      importEntries: (entries) => onImportQueue?.(entries) ?? Promise.resolve(null),
      stageImport: (entries) => onStageImport?.(entries) ?? Promise.resolve(null),
    },
    isMobile,
    isCoarsePointer,
  };
  // Entry pulled out for editing; sending re-inserts it at its original spot.
  const recalledRef = useRef<{ kind: "steer" | "followUp"; index: number; text: string; images?: ChatDraftImage[] } | null>(null);
  const [recalledVisible, setRecalledVisible] = useState(false);
  // When the input is crowded (small screens / lots of text), the
  // steer/followUp buttons collapse to icons so they don't push the textarea
  // or wrap awkwardly. Measured from the input row container.
  const [queueButtonsCollapsed, setQueueButtonsCollapsed] = useState(false);
  const [buttonsWrapped, setButtonsWrapped] = useState(false);
  const inputRowRef = useRef<HTMLDivElement>(null);
  /** Recall core (no mutex). mode="append" (default): merge with the input box's
   *  existing content (inline recall button); mode="replace": replace the input
   *  content wholesale (↑/↓ queue navigation steps through entries).
   *  Returns the recalled text (null when nothing recalled/failed) — consumed by
   *  the queue panel contract's actions.recallOne. */
  const doRecallOne = useCallback(async (kind: "steer" | "followUp", index: number, mode: "append" | "replace" = "append"): Promise<string | null> => {
    if (!onRecallOne) return null;
    const entry = await onRecallOne(kind, index);
    if (!entry) return null;
    // Attachments ride along with the text: a recalled entry's images go back
    // into the composer (visible, removable, re-sent on requeue) instead of
    // living only in recalledRef, where the edit box showed none of them.
    const recalledImages = draftImagesToAttachedImages(entry.images);
    if (recalledImages.length > 0) {
      setAttachedImages((prev) => {
        if (mode === "replace") prev.forEach(revokeImagePreview);
        const next = [...(mode === "replace" ? [] : prev), ...recalledImages].slice(0, MAX_ATTACHED_IMAGES);
        attachedImagesRef.current = next;
        return next;
      });
    }
    // Images now in the composer need no requeue fallback; anything the
    // composer could not take (invalid / over the cap) still rides along from
    // recalledRef so a requeue never drops it.
    const imagesInComposer = recalledImages.length === (entry.images?.length ?? 0);
    recalledRef.current = { kind, index, text: entry.text, images: imagesInComposer ? undefined : entry.images };
    setRecalledVisible(true);
    const ta = textareaRef.current;
    const current = mode === "replace" ? "" : (ta ? ta.value : value);
    const combined = [entry.text, current].filter((t) => t.trim()).join("\n\n");
    setValue(combined);
    setAtQuery(null);
    requestAnimationFrame(() => {
      if (!ta) return;
      ta.focus();
      // Cursor lands at the END of the inserted (recalled) text, not the end
      // of the whole combined value (which sits below the user's existing
      // input when they already typed something).
      ta.setSelectionRange(entry.text.length, entry.text.length);
      ta.style.height = "auto";
      ta.style.height = `${Math.min(ta.scrollHeight, composerCapPx(ta))}px`;
    });
    // Expand the queue panel after recalling into the box (via the controller when the extension has taken over; no-op with no takeover/no folded state)
    getQueuePanelController()?.expand();
    return entry.text;
  }, [onRecallOne, value]);
  /** Recall one queued message into the input box for continued editing (mutex: new requests are ignored during rapid ↑/↓ or repeated taps). Returns the recalled text. */
  const handleRecallOne = useCallback(async (kind: "steer" | "followUp", index: number, mode: "append" | "replace" = "append") => {
    if (recallBusyRef.current) return null;
    recallBusyRef.current = true;
    try {
      return await doRecallOne(kind, index, mode);
    } finally {
      recallBusyRef.current = false;
    }
  }, [doRecallOne]);
  const cancelRecall = useCallback(() => {
    recalledRef.current = null;
    setRecalledVisible(false);
  }, []);
  /** Soft-delete one entry (core primitive: forwards the RPC + edit-intent
   *  cleanup; the undo toast is managed inside the extension panel).
   *  Shared by the send flow (empty-box Enter promotes the first entry) and the
   *  extension's actions.remove. */
  const handleRemoveQueueItem = useCallback(async (
    kind: "steer" | "followUp",
    index: number,
    opts?: { permanent?: boolean },
  ): Promise<QueueTrashItem | null> => {
    if (!onRemoveQueueItem) return null;
    return onRemoveQueueItem(kind, index, opts);
  }, [onRemoveQueueItem]);
  const isComposingRef = useRef(false);
  const lastCompositionEndAtRef = useRef(0);
  const pendingPasteRef = useRef<object | null>(null);
  const slashCommandsRequestedRef = useRef(false);
  const slashMenuRef = useRef<HTMLDivElement>(null);
  const slashItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const argumentCompletionRequestRef = useRef(0);
  const argumentCompletionAbortRef = useRef<AbortController | null>(null);
  const argumentCompletionSnapshotRef = useRef<string | null>(null);
  const argumentCompletionRequestSnapshotRef = useRef<string | null>(null);
  const argumentCompletionSuppressedRef = useRef<string | null>(null);
  const argumentCompletionItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const argumentCompletionMenuRef = useRef<HTMLDivElement>(null);
  const atMenuRef = useRef<HTMLDivElement>(null);
  const atItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const historyItemRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const fileIndexMetaRef = useRef<{ cwd: string; fetchedAt: number } | null>(null);
  const fileIndexFetchingRef = useRef<string | null>(null);
  // Starts undefined so the draftKey effect also runs on first mount →
  // emitComposerKeyChange broadcasts the initial key (composer enhancement
  // contract: extensions need the current key to store drafts)
  const draftKeyRef = useRef<string | undefined>(undefined);
  // The textarea element whose dirty value flag we already set (see
  // markTextareaDirty). A remount yields a new element and needs it again.
  const dirtyTextareaRef = useRef<HTMLTextAreaElement | null>(null);
  const valueRef = useRef(value);
  const attachedImagesRef = useRef(attachedImages);
  // A draft submission may wait on the async pre-send gate (an extension's scan or
  // confirmation dialog). The composer clears only after the gate resolves, so a
  // repeated Enter/click while the app is busy (no visible feedback yet) would gate
  // the same draft again and enqueue 2-3 identical follow-ups from one input. One
  // gate at a time; duplicates are dropped.
  const submitGateRef = useRef(false);
  // True once the user (or a draft restore) put content into the box — the
  // save effect must NOT touch the stored draft while the box is merely empty
  // on open (that draft may be awaiting recovery in the dialog).
  const pendingImageCountRef = useRef(0);
  valueRef.current = value;
  // Palette takeover (an installed composer extension declares aiti-ai-input.palette): that
  // extension renders the argument candidates itself (in-flow bar on coarse pointers, its own
  // popup on desktop), and this menu's key handling already stands down for the takeover — so
  // rendering the host card too only showed every candidate twice (dead chrome: Tab/Enter went
  // to the extension). Without the takeover the host menu stays the only palette.
  const argumentCompletionVisible = !aiInputPalette && !extensionUiOpen && !isComposingRef.current && argumentCompletions.length > 0
    && argumentCompletionSnapshotIsCurrent(argumentCompletionSnapshotRef.current, argumentCompletionSnapshotKey(
      textareaRef.current?.value ?? value,
      textareaRef.current?.selectionStart ?? 0,
      textareaRef.current?.selectionEnd ?? 0,
      draftKey,
    ));
  attachedImagesRef.current = attachedImages;
  queueCountRef.current = (queuedMessages?.steering.length ?? 0) + (queuedMessages?.followUp.length ?? 0);

  // Controlled write (for extensions: autocomplete insertion etc.): syncs
  // valueRef + triggers the React state update. Matches the existing write paths
  // (onSend/appendText etc.): valueRef first, setValue after.
  const setInputValue = useCallback((text: string) => {
    valueRef.current = text;
    setValue(text);
  }, []);

  useImperativeHandle(ref, () => ({
    setText(text: string) {
      const ta = textareaRef.current;
      if (!ta) {
        valueRef.current = text;
        setValue(text);
        return;
      }
      // Selected whole, the draft goes in one undoable insert; a collapsed caret
      // would delete it character by character.
      ta.setSelectionRange(0, ta.value.length);
      replaceTextareaRange(ta, 0, ta.value.length, text);
      setAtQuery(null);
      requestAnimationFrame(() => autoGrowTextarea(ta));
    },
    pasteText(text: string) {
      // An empty paste inserts nothing, as in the TUI; over a selection it would delete it.
      if (!text) return;
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + text);
        return;
      }
      replaceTextareaRange(ta, ta.selectionStart ?? ta.value.length, ta.selectionEnd ?? ta.value.length, text);
      setAtQuery(null);
      requestAnimationFrame(() => autoGrowTextarea(ta));
    },
    insertIfEmpty(text: string) {
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      if (current.trim()) return;
      valueRef.current = text;
      setValue(text);
      setAtQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        autoGrowTextarea(ta);
        scrollTextareaCaretIntoView(ta);
      });
    },
    replaceMessage(message: UserMessage) {
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      if (!canRestoreUserMessage(current, attachedImagesRef.current.length, pendingImageCountRef.current)) return;

      const restoredText = getUserMessageText(message);
      const restoredImages = draftImagesToAttachedImages(getUserMessageDraftImages(message));
      valueRef.current = restoredText;
      attachedImagesRef.current = restoredImages;
      setValue(restoredText);
      setAtQuery(null);
      setHistoryMenuOpen(false);
      setAttachedImages((prev) => {
        prev.forEach(revokeImagePreview);
        return restoredImages;
      });
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        // The whole box was replaced: continue editing at the end of the quoted
        // message (React's uncontrolled defaultValue commit leaves the selection
        // at 0 otherwise).
        ta.setSelectionRange(ta.value.length, ta.value.length);
        autoGrowTextarea(ta);
        scrollTextareaCaretIntoView(ta);
      });
    },
    prependText(text: string, images?: Array<{ data: string; mimeType: string }>) {
      // Attachments of the recalled entries come back with the text: append them to
      // whatever is already attached (a recall must not drop a queued image).
      if (images?.length) {
        const recalled = draftImagesToAttachedImages(images.map(({ data, mimeType }) => ({ data, mimeType })));
        if (recalled.length > 0) {
          // Same shape as processImageFiles: state AND ref, so a later submit/grant
          // sees the recalled attachments (the ref is what the send path reads).
          setAttachedImages((prev) => {
            const next = [...prev, ...recalled].slice(0, MAX_ATTACHED_IMAGES);
            attachedImagesRef.current = next;
            return next;
          });
        }
      }
      if (!text.trim()) return;
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      // Mirrors the TUI's queue restore: queued text first, then whatever
      // the user already typed, separated by a blank line.
      const combined = [text, current].filter((t) => t.trim()).join("\n\n");
      valueRef.current = combined;
      setValue(combined);
      setAtQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        // Cursor lands at the END of the prepended text (not the end of the
        // whole combined value), so further typing continues the recalled
        // message instead of jumping below the user's existing input.
        ta.setSelectionRange(text.length, text.length);
        autoGrowTextarea(ta);
      });
    },
    /** Append to the END of the input. Only a single newline separates the
     *  inserted text from whatever was already typed (no blank line); if the
     *  current value already ends with a newline (or is empty) nothing extra
     *  is added, so the quote starts on its own line without glueing to the
     *  previous input. Cursor lands at the tail of the combined value. */
    appendText(text: string) {
      if (!text.trim()) return;
      const ta = textareaRef.current;
      const current = ta ? ta.value : value;
      const hasContent = current.trim().length > 0;
      const sep = hasContent && !current.endsWith("\n") ? "\n" : "";
      const combined = (hasContent ? current : "") + sep + text;
      // Write the new value into the DOM synchronously: React 18's controlled
      // commit is asynchronously scheduled; if we only setValue and queue an rAF
      // to place the caret, the rAF can run before the React commit — ta.value is
      // then still the old (empty) value, setSelectionRange(combined.length) gets
      // clamped to 0, and the later commit moves the caret to the end without
      // scrolling — a long quote stays stuck on the first line. After the
      // synchronous write, React's controlled commit sees node.value already
      // equals the new value and skips the overwrite (leaving our caret alone).
      // Must go through writeTextareaValue (native setter + synced _valueTracker):
      // a bare ta.value write bypasses React's value tracker, and a user edit that
      // lands back on the same value would be deduped away.
      if (ta) writeTextareaValue(ta, combined);
      valueRef.current = combined;
      setValue(combined);
      setAtQuery(null);
      requestAnimationFrame(() => {
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(combined.length, combined.length);
        // The caret target (the end) may be outside the viewport: in the frame
        // right after the value is written the browser does not guarantee that
        // setSelectionRange scrolls to the caret; scroll to the bottom explicitly
        // so the user sees where the reply landed (a long quote ends on its last line).
        autoGrowTextarea(ta);
        scrollTextareaCaretIntoView(ta);
      });
    },
    // The caret goes after a draft that came back, so typing continues it.
    focus() {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(ta.value.length, ta.value.length);
    },
    insertText(text: string) {
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + (v ? " " : "") + text);
        return;
      }
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      const before = ta.value.slice(0, start);
      const sep = before.length > 0 && !before.endsWith(" ") ? " " : "";
      replaceTextareaRange(ta, start, end, sep + text);
      setAtQuery(null);
    },
    insertQuote(text: string) {
      const ta = textareaRef.current;
      if (!ta) {
        setValue((v) => v + quoteSeparator(v) + text);
        return;
      }
      const start = ta.selectionStart ?? ta.value.length;
      const end = ta.selectionEnd ?? ta.value.length;
      replaceTextareaRange(ta, start, end, quoteSeparator(ta.value.slice(0, start)) + text);
      setAtQuery(null);
    },
    addImages(files: File[]) {
      processImageFiles(files);
    },
    rekeyDraft(previousKey: string, nextKey: string) {
      if (previousKey === nextKey) return;
      // 合并：物理搬移走 keeper 的 rekey（v2 契约，单一写入口）；live 文本以输入框为准。
      getDraftApi()?.rekeyDraft?.(previousKey, nextKey);
      if (draftKeyRef.current === previousKey) {
        draftKeyRef.current = nextKey;
        setAtQuery(null);
        setHistoryMenuOpen(false);
      }
    },
    restoreDraft(draft: ChatDraft) {
      // Sync-write DOM + tracker (do not gamble on the React commit vs rAF
      // ordering — after an async setValue the rAF can run before the commit,
      // leaving the DOM at the old value with the caret dropped at the start)
      const taNow = textareaRef.current;
      // Capture the caret before writing: once the DOM value is overwritten the browser shoves the caret to the end and it cannot be recovered afterwards.
      const wasFocused = !!taNow && taNow === document.activeElement;
      const caretBefore = taNow ? taNow.selectionStart : null;
      const lenBefore = taNow ? taNow.value.length : 0;
      // Same-value restore (draft text identical to the box, e.g. a failed-submit
      // refill) skips the DOM write: writing the same value would still push the
      // caret to the end — while typing mid-text it looks like "the caret got
      // yanked forward for no reason".
      const sameText = !!taNow && taNow.value === draft.value;
      valueRef.current = draft.value;
      if (!sameText && taNow) writeTextareaValue(taNow, draft.value);
      setValue(draft.value);
      setAtQuery(null);
      setHistoryMenuOpen(false);
      setAttachedImages((prev) => {
        prev.forEach(revokeImagePreview);
        return draftImagesToAttachedImages(draft.images);
      });
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        if (!sameText) {
          // User editing inside the box (focused, caret not at the end) → keep the
          // original caret position (clamped to the new length);
          // otherwise (empty box / caret already at the end / unfocused) the caret
          // lands at the end of the restored text.
          const pos = wasFocused && caretBefore !== null && caretBefore < lenBefore
            ? Math.min(caretBefore, ta.value.length)
            : ta.value.length;
          if (ta !== document.activeElement) ta.focus();
          ta.setSelectionRange(pos, pos);
        }
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, composerCapPx(ta))}px`;
      });
    },
    hasInput() {
      return Boolean(value.trim()) || attachedImagesRef.current.length > 0;
    },
    clearInput: () => clearInput(),
    /** Programmatic write (composer-contract controlled path: state → DOM sync effect, tracker kept in sync) */
    setValueTracked: (text: string) => setInputValue(text),
    runChatHooks(text: string) {
      return applyChatHooks(text);
    },
    restoreSubmission(text: string) {
      if (!text.trim()) return;
      const restored = valueRef.current.trim() ? `${valueRef.current}\n\n${text}` : text;
      valueRef.current = restored;
      setInputValue(restored);
      setAtQuery(null);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(ta.value.length, ta.value.length);
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, composerCapPx(ta))}px`;
      });
    },
    expandQueue() {
      // P3: the extension owns the folded state; after core resolves recovery/import it expands via the controller (no-op without takeover)
      getQueuePanelController()?.expand();
    },
  }));

  const MAX_ATTACHED_FILE_BYTES = 10 * 1024 * 1024;
  const processDocFiles = useCallback(async (files: File[]) => {
    const remaining = Math.max(0, MAX_ATTACHED_IMAGES - attachedFiles.length);
    const docs = files
      .filter((f) => f.size <= MAX_ATTACHED_FILE_BYTES)
      .slice(0, remaining);
    const skipped = files.length - docs.length;
    if (skipped > 0) showFileNotice(t("chat.fileTooLarge"), false);
    if (!docs.length) return;
    try {
      const newFiles = await Promise.all(
        docs.map(
          (file) =>
            new Promise<AttachedFile>((resolve, reject) => {
              const reader = new FileReader();
              reader.onload = () => {
                const result = reader.result as string;
                resolve({
                  data: result.split(",")[1],
                  mimeType: file.type || "application/octet-stream",
                  filename: file.name,
                });
              };
              reader.onerror = reject;
              reader.readAsDataURL(file);
            }),
        ),
      );
      setAttachedFiles((prev) => [...prev, ...newFiles].slice(0, MAX_ATTACHED_IMAGES));
    } catch (e) {
      console.error("Failed to read file attachment:", e);
    }
  }, [attachedFiles.length, t, MAX_ATTACHED_FILE_BYTES, showFileNotice]);

  const removeAttachedFile = useCallback((index: number) => {
    setAttachedFiles((prev) => prev.filter((_, i) => i !== index));
  }, []);

  const processImageFiles = useCallback(async (files: File[]) => {
    if (compact) return;
    const remaining = Math.max(
      0,
      MAX_ATTACHED_IMAGES - attachedImagesRef.current.length - pendingImageCountRef.current,
    );
    const imageFiles = files
      .filter((f) => f.type.startsWith("image/") && f.size <= MAX_ATTACHED_IMAGE_BYTES)
      .slice(0, remaining);
    if (!imageFiles.length) return;
    pendingImageCountRef.current += imageFiles.length;
    try {
      const newImages = await Promise.all(
        imageFiles.map(async (file) => ({
          ...await readImageFile(file, file.type),
          previewUrl: URL.createObjectURL(file),
        }))
      );
      setAttachedImages((prev) => {
        const accepted = newImages.slice(0, Math.max(0, MAX_ATTACHED_IMAGES - prev.length));
        newImages.slice(accepted.length).forEach(revokeImagePreview);
        const next = [...prev, ...accepted];
        attachedImagesRef.current = next;
        return next;
      });
    } finally {
      pendingImageCountRef.current -= imageFiles.length;
    }
  }, [compact]);

  const handleFilePick = useCallback((e: React.ChangeEvent<HTMLInputElement>) => {
    attachPickedFiles(e.target, onAttachFiles, processImageFiles);
  }, [onAttachFiles, processImageFiles]);

  const removeImage = useCallback((index: number) => {
    setAttachedImages((prev) => {
      const next = [...prev];
      const [removed] = next.splice(index, 1);
      if (removed) revokeImagePreview(removed);
      attachedImagesRef.current = next;
      return next;
    });
  }, []);

  const clearImages = useCallback(() => {
    attachedImagesRef.current = [];
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return [];
    });
  }, []);

  // ── Attachment chips context menu ─────────────────────────────────────────
  // One menu for every image/file chip in the composer: the chip records itself
  // on right-click, the builder reads the current attachment by index.
  const attachmentMenu = useContextMenu();
  const attachmentTarget = useRef<{ kind: "image" | "file"; index: number; element: HTMLElement } | null>(null);
  const copyAttachedImage = async (image: AttachedImage) => {
    try {
      const blob = await (await fetch(`data:${image.mimeType};base64,${image.data}`)).blob();
      await navigator.clipboard.write([new ClipboardItem({ [image.mimeType]: blob })]);
    } catch { /* clipboard unavailable or refused: the menu item is a best effort */ }
  };
  const attachmentTrigger = useContextMenuTrigger(attachmentMenu.open, () => {
    const target = attachmentTarget.current;
    if (!target) return null;
    const items: SidebarMenuItem[] = [];
    if (target.kind === "image") {
      const image = attachedImages[target.index];
      if (!image) return null;
      items.push({ type: "item", id: "preview", label: t("ctx.composer.preview"), onSelect: () => target.element.querySelector<HTMLButtonElement>("button")?.click() });
      items.push({ type: "item", id: "copy-image", label: t("ctx.composer.copyImage"), onSelect: () => { void copyAttachedImage(image); } });
      items.push({ type: "item", id: "remove", label: t("ctx.composer.remove"), danger: true, onSelect: () => removeImage(target.index) });
    } else {
      const file = attachedFiles[target.index];
      if (!file) return null;
      items.push({ type: "item", id: "copy-name", label: t("ctx.composer.copyName"), onSelect: () => { void copyText(file.filename); } });
      items.push({ type: "item", id: "remove", label: t("ctx.composer.remove"), danger: true, onSelect: () => removeAttachedFile(target.index) });
    }
    return {
      items,
      opts: {
        ariaLabel: t(target.kind === "image" ? "ctx.aria.image" : "ctx.aria.attachment"),
        surface: target.kind === "image" ? "composer-image" : "composer-file",
        element: target.element,
      },
    };
  });

  const clearInput = useCallback(() => {
    valueRef.current = "";
    setValue("");
    setAtQuery(null);
    setHistoryMenuOpen(false);
    // The only path that clears the draft = the draft-keeper extension's onChange("") clear-confirmation chain
    // (single owner); core no longer calls clearDraft directly (its overlap with the clear-confirmation
    // chain/promote hand-off was once a race source)
    clearImages();
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }
    historyNavIndexRef.current = null;
    historyNavTextRef.current = "";
    // Blink flex-wrap layout-cache workaround: the empty-input re-render (affix
    // unmount + paddingRight swap) can poison the cached flex layout so the
    // textarea's wrapper sticks at 0×0 and the whole row collapses to its
    // padding — the composer renders as a flat empty bar with no placeholder
    // and cannot be focused, and it stays broken until some unrelated
    // re-render forces a relayout. A detached clone of the same DOM lays out
    // fine, so the DOM/CSS is correct and only the cached layout is wrong.
    // Repro (desktop, quiet session): type → × clear or send → next frame the
    // textarea rect is 0×0. Detect it one frame after the commit (the poisoned
    // layout has landed by then) and force a single subtree relayout by
    // toggling the row's display. One-shot check, not a poll.
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      const rowEl = inputRowRef.current;
      if (!ta || !rowEl) return;
      if (ta.getBoundingClientRect().width === 0) {
        rowEl.style.display = "none";
        void rowEl.offsetHeight;
        rowEl.style.display = "";
      }
    });
  }, [clearImages]);

  // ── Clear undo + trash (v3 §3.1 + trash enhancement): before × clears, grab an
  // in-memory snapshot (zero-copy — images elements are held by reference and
  // clearImages only revokes previewUrl, data is untouched); a full undo stays
  // possible for 5s. At the same time the onClearToTrash enhancer (the
  // queue-keeper extension) writes the content straight to the trash
  // (trash_direct_add, bypassing the live queue) — a durable backstop so an
  // accidental clear can always be recovered.
  // The snapshot is memory-only: no localStorage and no draft-keeper involvement
  // (the draft mechanism remains the primary loss-prevention path).
  // Single level only: clearing again overwrites.
  const [undoSnapshot, setUndoSnapshot] = useState<{ text: string; images: AttachedImage[] } | null>(null);
  const undoTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  /** Restore a {text, images} snapshot into the input box (shared by the in-memory
   *  undo and the trash→composer restore; previewUrl must be rebuilt). Programmatic
   *  writes go through setInputValue → the [value] DOM sync effect. */
  const restoreSnapshotToComposer = useCallback((text: string, images: ChatDraftImage[]) => {
    const restored = images.map((im) => ({ ...im, previewUrl: URL.createObjectURL(base64ToBlob(im.data, im.mimeType)) }));
    valueRef.current = text;
    setInputValue(text);
    setAtQuery(null);
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      attachedImagesRef.current = restored;
      return restored;
    });
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(text.length, text.length);
      ta.style.height = "auto";
      ta.style.height = `${Math.min(ta.scrollHeight, composerCapPx(ta))}px`;
    });
  }, [setInputValue]);

  const clearWithUndo = useCallback(() => {
    const snapshot = { text: valueRef.current, images: attachedImagesRef.current };
    // Hand to the queue-keeper extension's onClearToTrash enhancer to write the
    // trash (fire-and-forget; ignored when no enhancer is present — clearing
    // still has the immediate 5s in-memory undo as its backstop).
    emitComposerClearToTrash({
      value: snapshot.text,
      images: snapshot.images.map(imageToDraftImage),
      imageCount: snapshot.images.length,
      hasInput: Boolean(snapshot.text.trim()) || snapshot.images.length > 0,
    });
    clearInput();
    setUndoSnapshot(snapshot);
    if (undoTimerRef.current) clearTimeout(undoTimerRef.current);
    undoTimerRef.current = setTimeout(() => setUndoSnapshot(null), 5000);
    // Refocus after clearing: the keyboard stays up (WeChat-style)
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, [clearInput]);
  const undoClear = useCallback(() => {
    if (undoTimerRef.current) { clearTimeout(undoTimerRef.current); undoTimerRef.current = null; }
    const snap = undoSnapshot;
    setUndoSnapshot(null);
    if (!snap) return;
    restoreSnapshotToComposer(snap.text, snap.images.map((im) => ({ data: im.data, mimeType: im.mimeType })));
  }, [undoSnapshot, restoreSnapshotToComposer]);

  /** Trash "restore to composer": fetch the composer entry's full content from the server (including image base64) → refill for continued editing. */
  const handleRestoreComposerTrash = useCallback(async (id: string): Promise<boolean> => {
    if (!onRestoreComposerTrash) return false;
    const restored = await onRestoreComposerTrash(id);
    if (!restored) return false;
    // The restore rewrites the input content: invalidate any in-memory undo
    // snapshot still inside its 5s window, so clicking "Undo" cannot clobber the
    // freshly restored content back to the pre-clear value.
    if (undoTimerRef.current) { clearTimeout(undoTimerRef.current); undoTimerRef.current = null; }
    setUndoSnapshot(null);
    restoreSnapshotToComposer(restored.text, restored.images);
    return true;
  }, [onRestoreComposerTrash, restoreSnapshotToComposer]);

  // Trash-writer wiring: the enhancer (the queue-keeper extension's onClearToTrash)
  // picks this function up via getComposerTrashWriter() to write the trash
  // (fire-and-forget, failures silent).
  useEffect(() => {
    setComposerTrashWriter((snapshot) => {
      void onTrashComposerInput?.(snapshot.value, snapshot.images);
    });
    return () => setComposerTrashWriter(null);
  }, [onTrashComposerInput]);

  /** ↑/↓ queue navigation while recalling-to-edit: put the current edit back at
   *  its original queue position, then recall the adjacent entry to continue
   *  editing (exactly the same path as the inline recall button). Navigation spans
   *  the flattened queue [steering…, followUp…] (matching the panel display
   *  order). If the edit box was emptied, the original text is requeued as a
   *  fallback — navigation never loses a queue entry. */
  const navigateRecalled = useCallback(async (dir: -1 | 1) => {
    const recalled = recalledRef.current;
    if (!recalled || !onRequeueAt || !onRecallOne || recallBusyRef.current) return;
    const steeringCount = queuedMessages?.steering.length ?? 0;
    const target = adjacentQueueTarget(recalled.kind, recalled.index, steeringCount, queuedMessages?.followUp.length ?? 0, dir);
    if (!target) return;
    recallBusyRef.current = true;
    try {
      const edited = valueRef.current.trim();
      const msg = edited || recalled.text;
      const images = attachedImagesRef.current.length ? attachedImagesRef.current : recalled.images;
      const ok = await onRequeueAt(recalled.kind, recalled.index, msg, images);
      if (!ok) return; // requeue failed: keep the recall-edit state so the user can retry
      recalledRef.current = null;
      setRecalledVisible(false);
      clearInput();
      await doRecallOne(target.kind, target.index, "replace");
    } finally {
      recallBusyRef.current = false;
    }
  }, [queuedMessages, onRequeueAt, onRecallOne, doRecallOne, clearInput]);

  // Ordering matters: the [draftKey] effect must run before the [value] broadcast
  // effect — on mount/session switch keyChange fires first (the keeper records
  // pendingScan) and the subsequent onChange("") triggers the scan-restore. In the
  // reverse order onChange fires first (ignored because currentKey is unset),
  // pendingScan never sees another onChange, and recovery never runs.
  useEffect(() => {
    const previousDraftKey = draftKeyRef.current;
    if (previousDraftKey === draftKey) return;
    // Persisting/clearing the old key's draft is owned by the keeper via
    // onKeyChange (writeNow for the old key + scan on key change);
    // core no longer calls setDraft(previousDraftKey) itself (avoid scattering)
    draftKeyRef.current = draftKey;
    // Composer enhancement contract: key-change broadcast (consumed by the draft
    // persistence scan-on-key-change and other extensions)
    emitComposerKeyChange(previousDraftKey, draftKey);
    // A promotion keeps the text: at that moment the box usually holds the next
    // input the user just typed while the AI was answering, and clearing it would
    // swallow their words in front of them + break IME composition (on mobile that
    // is exactly "interrupt my typing while the AI is still displaying"). The value
    // stays; the following onChange broadcast lands it in the sid slot (the keeper
    // already redirected currentKey to the sid in its sessionCreated intent).
    if (isDraftKeyPromotion(previousDraftKey, draftKey)) return;
    // Drafts are never auto-restored: an unsent draft from a previous visit
    // surfaces in the queue-recovery dialog instead, where the user decides.
    setValue("");
    setAtQuery(null);
    setHistoryMenuOpen(false);
    setAttachedImages((prev) => {
      prev.forEach(revokeImagePreview);
      return [];
    });
  }, [draftKey]);

  // Cross-session prefill ("open in a new session" style features): the extension first writes
  // window.__piWebPendingComposer = { text, at }, then dispatches pi-web:new-session / pi-web:open-session;
  // the target composer consumes and inserts it after mounting/key change. A 15s TTL keeps stale text from
  // being misdelivered; a one-shot short-delay timer avoids the same-commit [draftKey] clear effect
  // (the setValue("") above) and the extension restore chain — not polling.
  useEffect(() => {
    const w = window as Window & { __piWebPendingComposer?: { text?: unknown; at?: unknown } };
    const pending = w.__piWebPendingComposer;
    if (!pending || typeof pending.text !== "string" || !pending.text) return;
    const text = pending.text; // extract the narrowed value after the guard: the timer closure no longer relies on property narrowing
    if (Date.now() - (Number(pending.at) || 0) > 15000) { delete w.__piWebPendingComposer; return; }
    const timer = setTimeout(() => {
      const cur = w.__piWebPendingComposer;
      if (!cur || cur !== pending) return; // already replaced/consumed
      delete w.__piWebPendingComposer;
      const combined = text;
      valueRef.current = combined;
      setValue(combined);
      setAtQuery(null);
      requestAnimationFrame(() => {
        const ta = textareaRef.current;
        if (!ta) return;
        ta.focus();
        ta.setSelectionRange(combined.length, combined.length);
        ta.style.height = "auto";
        ta.style.height = `${Math.min(ta.scrollHeight, composerCapPx(ta))}px`;
      });
    }, 150);
    return () => clearTimeout(timer);
  }, [draftKey]);

  // Composer enhancement contract: value-change broadcast (consumed by draft
  // slotting/queue banner and other extensions).
  // Draft persistence is owned by the draft-keeper extension via onChange; core no
  // longer persists drafts itself (the original save effect was removed)
  useEffect(() => {
    emitComposerChange({
      value,
      images: attachedImages.map(imageToDraftImage),
      imageCount: attachedImages.length,
      hasInput: Boolean(value.trim()) || attachedImages.length > 0,
      suppress: suppressDraft,
    });
  }, [value, attachedImages, suppressDraft]);

  // Late-enhancer compensation: extension clients load asynchronously, and
  // keyChange/onChange broadcasts made before registration are lost (without
  // currentKey the keeper is fully crippled). When the enhancer set changes,
  // re-emit the current key and snapshot (draftKeyRef already holds the current
  // value — just re-send).
  const enhancersVersion = useSyncExternalStore(subscribeComposerEnhancers, getComposerEnhancersVersion, () => 0);
  useEffect(() => {
    if (enhancersVersion === 0) return;
    emitComposerKeyChange(draftKeyRef.current, draftKeyRef.current);
    emitComposerChange({
      value: valueRef.current,
      images: attachedImagesRef.current.map(imageToDraftImage),
      imageCount: attachedImagesRef.current.length,
      hasInput: Boolean(valueRef.current.trim()) || attachedImagesRef.current.length > 0,
      suppress: suppressDraft,
    });
  }, [enhancersVersion, suppressDraft]);

  // (The flushAllDrafts unmount effect was removed — the keeper's
  // beforeunload/pagehide/visibilitychange listeners handle persistence; across
  // SPA unmounts the keeper's drafts map survives, and onKeyChange already flushes
  // the old key)

  // Composer enhancement contract: wire the controlled write entry (programmatic
  // writes uniformly go state → the existing [value] DOM sync effect; tracker sync
  // is guaranteed there). Cleared on unmount.
  useEffect(() => {
    setComposerWriter({
      snapshot: () => ({
        value: valueRef.current,
        images: attachedImagesRef.current.map(imageToDraftImage),
        imageCount: attachedImagesRef.current.length,
        hasInput: Boolean(valueRef.current.trim()) || attachedImagesRef.current.length > 0,
        suppress: suppressDraft,
      }),
      setValue: (text) => setInputValue(text),
    });
    return () => setComposerWriter(null);
  }, [setInputValue, suppressDraft]);

  // Upstream extracted height measurement into resizeTextarea (useLayoutEffect
  // [value,fontSize] + a width ResizeObserver reusing it); our fork folds in the
  // uncontrolled sync (writeTextareaValue + tracker alignment) — draft restores/
  // extension injections rewrite the DOM value outside React, so they must be
  // written back in sync here, or the stale tracker swallows onChange (draft
  // resurrection/cannot-clear, see the note below).
  const resizeTextarea = useCallback(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    // Uncontrolled sync: React state changes (draft restore/extension injection/
    // send-clear/recall etc.) are written back to the DOM. Skipped during voice/
    // IME composition — composition text belongs to the input method and React
    // must not overwrite it (protects voice input from interruption). Goes through
    // writeTextareaValue to sync _valueTracker: a bare ta.value write leaves a
    // stale tracked value, so a select-all+delete after restoring a draft makes
    // React think "nothing changed" and swallow onChange — state keeps the old
    // draft, the draft cannot be cleared, it resurrects on the next load, and
    // Enter can even resend the stale text.
    if (!isComposingRef.current && ta.value !== value) {
      // The write-back also pushes the caret to the end: while the user is editing
      // in the box (focused, caret not at the end) keep the original caret position
      // (clamped to the new length) — otherwise (caret already at the end/
      // unfocused) keep the old "land at the end" behavior.
      const wasFocused = ta === document.activeElement;
      const caretBefore = ta.selectionStart;
      const lenBefore = ta.value.length;
      writeTextareaValue(ta, value);
      if (wasFocused && caretBefore !== null && caretBefore < lenBefore) {
        const pos = Math.min(caretBefore, ta.value.length);
        ta.setSelectionRange(pos, pos);
      }
    }
    // A programmatic value that React committed through `defaultValue` leaves
    // the dirty value flag clear, so the next commit re-applies the default and
    // drops the caret/selection the user just made (composer "ignores the
    // mouse" until one keystroke). Set the flag once per element; the helper
    // restores the current caret, and an IME composition must not be disturbed.
    if (!isComposingRef.current && dirtyTextareaRef.current !== ta && ta.value) {
      dirtyTextareaRef.current = ta;
      markTextareaDirty(ta);
    }
    // React's defaultValue commit goes through the textContent path (not the value
    // setter) and bypasses _valueTracker the same way — after every commit, force
    // the tracked value back onto the real DOM value so subsequent user edits
    // (especially select-all+delete landing back on the stale tracked value)
    // always fire onChange normally.
    const tracker = (ta as unknown as { _valueTracker?: { setValue(v: string): void } })._valueTracker;
    tracker?.setValue(ta.value);
    if (ta.value) autoGrowTextarea(ta);
    else {
      ta.style.height = "auto";
      ta.style.overflowY = "hidden";
    }
  }, [value]);

  useLayoutEffect(resizeTextarea, [value, fontSize, uiFontFamily, uiWeight, resizeTextarea]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    let previousWidth = -1;
    const observer = new ResizeObserver(([entry]) => {
      // Height updates also notify the observer; remeasure on width changes,
      // and when a lower cap (a shorter viewport, a phone keyboard) clipped
      // text the last fit had shown without a scrollbar.
      const clipped = Boolean(ta.value) && ta.style.overflowY === "hidden" && ta.scrollHeight > ta.clientHeight;
      if (entry.contentRect.width === previousWidth && !clipped) return;
      previousWidth = entry.contentRect.width;
      resizeTextarea();
    });
    observer.observe(ta);
    // The cap follows the viewport's height, so a taller window lets a capped
    // draft grow again.
    window.addEventListener("resize", resizeTextarea);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", resizeTextarea);
    };
  }, [resizeTextarea]);

  // (The value-change broadcast is emitted in exactly one place above, with
  //  suppress — a stale second broadcast without suppress once double-fired on
  //  every change and punched through suppressDraft: "edit from here" prefill
  //  leaked into the draft slot through it, then got "restored" back into the box
  //  via the scan on send, and the clear confirmation was polluted into
  //  ineffectiveness. Removed — never add a second broadcast point.)

  const handleFocus = useCallback(() => {
    composerLiveFocused = true;
    setInputFocused(true);
    // Re-measure once the focus-driven layout settles. Focusing alone does not
    // fire onChange/onInput, so a height computed at an earlier width (mobile
    // keyboard opening, buttons wrapping onto their own row) stays stale
    // until the next keystroke — e.g. after pasting text and tapping back in.
    requestAnimationFrame(resizeTextarea);
  }, [resizeTextarea]);

  const handleBlur = useCallback(() => {
    composerLiveFocused = false;
    setInputFocused(false);
  }, []);

  // Focus hand-off across remounts (see pendingFocusHandoff). Runs as a pair during the layout phase: the
  // old instance records focus ownership on cleanup and the new instance takes it back right on mount, so
  // the user never sees the gap. preventScroll avoids "scrolling the page as a side effect of refocusing".
  useLayoutEffect(() => {
    if (pendingFocusHandoff) {
      pendingFocusHandoff = false;
      const ta = textareaRef.current;
      if (ta && document.activeElement !== ta) {
        ta.focus({ preventScroll: true });
        composerLiveFocused = true;
      }
    }
    return () => {
      pendingFocusHandoff = composerLiveFocused;
    };
  }, []);

  // Collapse the Send button label when the input row gets crowded (narrow
  // viewport or long text); the streaming steer/follow-up buttons are now
  // fixed-size icon-only popovers, so they never squeeze the textarea.
  useEffect(() => {
    const el = inputRowRef.current;
    const ta = textareaRef.current;
    if (!el || !ta) return;
    const measure = () => {
      const rowWidth = el.clientWidth;
      // Measure on a detached clone at the FULL row width so results do not
      // depend on the textarea's current width — otherwise toggling flex-basis
      // changes the width, which changes scrollHeight/scrollWidth, which can
      // flip the flags forever (page jumping, especially on narrow screens
      // with long unbroken strings).
      const clone = ta.cloneNode(true) as HTMLTextAreaElement;
      clone.style.position = "absolute";
      clone.style.visibility = "hidden";
      clone.style.width = `${el.clientWidth - 2}px`;
      clone.style.height = "auto";
      clone.style.minHeight = "0";
      // v4 8th review: placeholder wrapping must not count as content measurement —
      // with empty input the full-width placeholder wraps to 2 lines → scrollHeight
      // 51>30 → buttonsWrapped misfires true → an unfocused empty input sticks at
      // the two-line layout with an invisible extra button row at the bottom (real
      // device screenshot: input not flush with the bottom + blank band). What we
      // measure is whether the typed content wraps.
      clone.placeholder = "";
      document.body.appendChild(clone);
      const fullWidthHeight = clone.scrollHeight;
      const fullWidthScrollW = clone.scrollWidth;
      const fullWidthClientW = clone.clientWidth;
      clone.remove();
      // Collapse button labels only when the text itself overflows the
      // textarea at full width AND the row is tight (small screens keep full
      // labels by wrapping the buttons instead of hiding text).
      setQueueButtonsCollapsed(fullWidthScrollW > fullWidthClientW + 4 && rowWidth < 720);
      // Buttons wrap below only once the textarea grows past a single line
      // (multi-line input), so the default layout stays one row: textarea
      // filling the space + buttons on the right.
      setButtonsWrapped(fullWidthHeight > 30);
      // The wrap flags change the textarea's flex-basis (full width once the
      // buttons move to their own row), which re-wraps the text at a new
      // width. Re-sync the height after that re-render so an input box that
      // just expanded on a small screen is not left at a stale height.
      requestAnimationFrame(resizeTextarea);
    };
    measure();
    // Batch resize notifications into the next frame: the measure() clones the
    // textarea, appends it to the document, and reads its metrics — running it
    // on every ResizeObserver callback (fired multiple times per streaming
    // turn as buttons wrap/unwrap) forces repeated synchronous layouts. A
    // trailing rAF coalesces all changes in one frame into a single measure.
    let raf = 0;
    const ro = new ResizeObserver(() => {
      if (raf) return;
      raf = requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    });
    ro.observe(el);
    return () => { ro.disconnect(); if (raf) cancelAnimationFrame(raf); };
  }, [resizeTextarea, value, isStreaming]);

  useEffect(() => {
    const ta = textareaRef.current;
    if (!ta) return;
    // Shift+Enter on desktop, Enter on mobile keyboards: every newline the
    // textarea inserts arrives here, while IME confirmations and sends do not.
    // The new item and the numbers it shifts further down are one undoable edit.
    const continueList = (event: InputEvent) => {
      if (event.inputType !== "insertLineBreak" || !event.cancelable || event.defaultPrevented) return;
      if (event.isComposing || isComposingRef.current) return;
      const { selectionStart, selectionEnd } = ta;
      const edit = getMarkdownListContinuation(ta.value, selectionStart, selectionEnd);
      if (!edit) return;
      ta.setSelectionRange(edit.start, edit.end);
      if (!document.execCommand(edit.text ? "insertText" : "delete", false, edit.text)) {
        ta.setSelectionRange(selectionStart, selectionEnd);
        return; // The browser can still perform the original edit.
      }
      event.preventDefault();
      ta.setSelectionRange(edit.caret, edit.caret);
    };
    ta.addEventListener("beforeinput", continueList);
    return () => ta.removeEventListener("beforeinput", continueList);
  }, []);

  useEffect(() => {
    return () => {
      attachedImagesRef.current.forEach(revokeImagePreview);
    };
  }, []);

  // Unified entry for extension chat hooks: Enter send / steer / queue (follow-up)
  // all pass through here — [element N]/[answer N]/[error N] placeholders are
  // replaced on every send path (devtools extension: candidate content + source prefix)
  const applyChatHooks = useCallback((text: string): string => applyChatHooksToText(chatHooksRef.current, text), []);
  useLayoutEffect(() => {
    if (builtinCommandPending) {
      const cancelRestore = (event: PointerEvent) => {
        if (event.target !== builtinCommandFocusRef.current) builtinCommandFocusRef.current = null;
      };
      document.addEventListener("pointerdown", cancelRestore, true);
      return () => document.removeEventListener("pointerdown", cancelRestore, true);
    }
    const textarea = builtinCommandFocusRef.current;
    builtinCommandFocusRef.current = null;
    // Disabling the fieldset blurs its editor. Wait for the enabling commit,
    // and leave focus alone if the command or the user moved it elsewhere.
    if (textarea?.isConnected && document.activeElement === document.body
      && !document.querySelector('[aria-modal="true"]')) {
      textarea.focus({ preventScroll: true });
    }
  }, [builtinCommandPending]);

  // Programmatic-open counter for the model dropdown ("pi-web.composer".get("openModelSelector") and
  // the built-in /model command). Bumping this instead of clicking the trigger makes
  // ModelSelector consume each new value once and open itself, so the focus hand-back on pick
  // stays on the existing restoreFocusAfterClose path. Declared before runBuiltinCommand, which
  // bumps it for the /model slash command.
  const [modelSelectorOpenRequest, setModelSelectorOpenRequest] = useState(0);

  const runBuiltinCommand = useCallback(async (msg: string): Promise<boolean> => {
    if (attachedImages.length || !msg.startsWith("/") || !onBuiltinCommand) return false;
    if (builtinCommandPendingRef.current) return true;
    builtinCommandFocusRef.current = document.activeElement === textareaRef.current ? textareaRef.current : null;
    builtinCommandPendingRef.current = true;
    setBuiltinCommandPending(true);
    // The command stays in the composer while it runs, but it was already
    // issued: a reload meanwhile must not bring it back to be run again.
    const releaseStoredDraft = draftKeyRef.current ? holdStoredDraft(draftKeyRef.current) : null;
    try {
      const result = await onBuiltinCommand(msg);
      if (!result.handled) return false;
      // /model opens the model dropdown in place: bump the programmatic-open
      // signal ModelSelector consumes once (same path as the extension command
      // hint "select model").
      if (result.action === "openModelSelector") setModelSelectorOpenRequest((n) => n + 1);
      if (!result.error && canClearBuiltinCommandInput(valueRef.current, attachedImagesRef.current.length, msg)) clearInput();
      return true;
    } finally {
      releaseStoredDraft?.();
      builtinCommandPendingRef.current = false;
      setBuiltinCommandPending(false);
    }
  }, [attachedImages.length, clearInput, onBuiltinCommand]);

  const handleSend = useCallback(async () => {
    // Read the live draft (valueRef), not the render closure: after a send clears the
    // composer the closure `value` stays stale until React commits — while the app is
    // busy a repeated Enter would otherwise send the old text again.
    const msg = valueRef.current.trim();
    const liveImages = attachedImagesRef.current;
    // Recalling-to-edit: Enter always = put back at the original queue position
    // (order unchanged); if the edit was emptied, the original text is requeued —
    // an entry is never lost. Requeueing is a pure queue operation, equally valid
    // while streaming.
    const recalled = recalledRef.current;
    if (!msg && !liveImages.length && !(recalled && recalled.text)) return;
    onAudioUnlock?.();
    if (recalled) {
      recalledRef.current = null;
      setRecalledVisible(false);
      if (onRequeueAt) {
        const ok = await onRequeueAt(recalled.kind, recalled.index, msg || recalled.text, liveImages.length ? liveImages : recalled.images);
        if (!ok) {
          // Failed to requeue: restore the edit state so the user can retry.
          recalledRef.current = { ...recalled, text: msg || recalled.text };
          setRecalledVisible(true);
        }
        clearInput();
        return;
      }
      // Host without onRequeueAt and the edit was emptied: nothing to do, do not send an empty message
      if (!msg && !liveImages.length) return;
    }
    // Upstream v0.8.10: builtin slash commands may also run while streaming (whitelisted
    // commands do not interrupt the agent); the upstream-evolved offers… additionally
    // admits the bare /mcp command (opens Settings › MCP).
    const builtinAllowed = !isStreaming || offersBuiltinSlashCommandWhileStreaming(msg);
    if (builtinAllowed && await runBuiltinCommand(msg)) return;
    // A `!` command runs beside the run, as in pi's TUI; anything else queues
    // (upstream #1541 — this fork's streaming Enter routes steer/follow-up through
    // sendQueued, whose `!` guard sends shell drafts back here; the fork pipeline
    // below then applies to the admitted `!` draft too).
    if (isStreaming && !(msg.startsWith("!") && !liveImages.length)) return;
    // Pre-send gate (async): an enhancer may await the user (e.g. "this looks like
    // a credential — mask / send as-is / cancel"). Cancelling keeps the composer
    // untouched so the user can edit instead of losing the draft.
    // Snapshot first: the gate can stay open for seconds (confirmation dialog) and
    // the user may keep typing meanwhile — that new text must survive.
    const snapshotValue = msg;
    if (submitGateRef.current) return;
    submitGateRef.current = true;
    let gate: { text: string; cancel: boolean };
    try {
      gate = await runComposerGate(msg, liveImages.length);
    } finally {
      submitGateRef.current = false;
    }
    if (gate.cancel) return;
    // Composer enhancement contract: pre-send chained hooks → extension chat hooks (the existing [element N]/[answer N]/[error N] replacement)
    const submittedMsg = runComposerSubmit(gate.text, liveImages.length);
    const finalMsg = applyChatHooks(submittedMsg);
    onSend(finalMsg, liveImages.length ? liveImages : undefined, attachedFiles.length ? attachedFiles : undefined);
    setAttachedFiles([]);

    // Only clear what was actually sent (same guard as the fork path).
    if (valueRef.current.trim() === snapshotValue) clearInput();
  }, [attachedFiles, isStreaming, runBuiltinCommand, onSend, clearInput, onAudioUnlock, onRequeueAt, applyChatHooks]);

  /** "New session" fork (right-edge group button in the input row): uses the
   *  current input as the new session's first user message, auto-run in the
   *  forked background session; the current session is not switched (the user
   *  stays in the original session). Click → busy state (spinning icon + disabled)
   *  until the new session is created; on failure the input is left as-is and the
   *  notice surfaces through the hook. */
  const [forkingNew, setForkingNew] = useState(false);
  const forkingNewRef = useRef(false);
  const handleForkNew = useCallback(async () => {
    const msg = valueRef.current.trim();
    const liveImages = attachedImagesRef.current;
    if ((!msg && !liveImages.length) || forkingNewRef.current) return;
    onAudioUnlock?.();
    forkingNewRef.current = true;
    setForkingNew(true);
    // Snapshot: accepting the fork can take seconds, during which the user may
    // keep typing/changing attachments — on success only the submitted snapshot
    // content is cleared, never newer input.
    const snapshotValue = msg;
    const snapshotImages = liveImages;
    // Forking into a new session is a send path: same pre-send gate. Cancelling
    // keeps the input so the user can edit instead of losing the draft.
    const gate = await runComposerGate(msg, liveImages.length);
    if (gate.cancel || !gate.text.trim()) return;
    try {
      const ok = await onForkNew?.(
        gate.text,
        liveImages.length ? liveImages : undefined,
        attachedFiles.length ? attachedFiles : undefined,
      );
      if (ok !== false
        && valueRef.current.trim() === snapshotValue
        && attachedImagesRef.current === snapshotImages) {
        setAttachedFiles([]);
        clearInput();
      }
    } finally {
      forkingNewRef.current = false;
      setForkingNew(false);
    }
  }, [attachedFiles, onForkNew, clearInput, onAudioUnlock]);

  /** Extension-driven programmatic send (prompts extension etc.): same pipeline as
   *  user input — applyChatHooks applies; while the agent streams, mode routes to
   *  steer/followUp (same branch as sendQueued), and when idle it fires directly
   *  (equivalent to Enter).
   *  The input box is not cleared: the extension's content is sent without
   *  touching what the user is typing. */
  const handleExtensionSend = useCallback((text: string, mode: "steer" | "followUp" | "queue", images?: { data: string; mimeType: string }[]) => {
    if (!text || !text.trim()) return;
    const finalMsg = applyChatHooks(text);
    // Draft-restore multi-entry leftovers etc.: queue a follow-up carrying images (base64 → AttachedImage)
    const attached = images?.length
      ? images.map((im) => ({ data: im.data, mimeType: im.mimeType, previewUrl: `data:${im.mimeType};base64,${im.data}` }))
      : undefined;
    if (mode === "queue") {
      // Enqueue only, no dispatch: even when idle it only enters the follow-up queue (draft-restore "Re-queue" semantics)
      onQueueFollowUp?.(finalMsg, attached);
      return;
    }
    if (finalMsg.startsWith("/") && onPromptWithStreamingBehavior) {
      onPromptWithStreamingBehavior(finalMsg, mode, attached);
      return;
    }
    if (mode === "steer" && onSteer) {
      onSteer(finalMsg, attached);
    } else if (mode === "followUp" && onFollowUp) {
      onFollowUp(finalMsg, attached);
    } else {
      // Idle (onSteer/onFollowUp are only passed while the agent runs) → fire a turn immediately
      onSend?.(finalMsg, attached);
    }
  }, [applyChatHooks, onSend, onSteer, onFollowUp, onQueueFollowUp, onPromptWithStreamingBehavior]);

  useEffect(() => {
    registerChatSend(handleExtensionSend);
    return () => registerChatSend(null);
  }, [handleExtensionSend]);

  // `/Users/` from the @ menu starts the draft with a slash while that menu goes on inside it.
  const slashQuery = !compact && !atQuery?.folder && value.startsWith("/") && !/\s/.test(value.slice(1))
    ? value.slice(1).toLowerCase()
    : null;

  const filteredSlashCommands = (() => {
    if (slashQuery === null) return [];
    const builtinCommands = isStreaming
      ? BUILTIN_SLASH_COMMANDS.filter((command) => command.availableWhileStreaming)
      : BUILTIN_SLASH_COMMANDS;
    // A name the composer handles itself outranks an extension command of the
    // same name (the built-in entry carries the richer host action), so the
    // palette never lists two identical-looking rows.
    const builtinNames = new Set(builtinCommands.map((command) => command.name));
    const commands = [...builtinCommands, ...(slashCommands ?? []).filter((command) => !builtinNames.has(command.name))];
    return filterSlashCommands(commands, slashQuery, t);
  })();

  const {
    commands: displayedSlashCommands,
    groups: groupedSlashCommands,
  } = buildSlashCommandLayout(filteredSlashCommands, skillDormancy, slashQuery ?? "");
  const {
    open: slashTokenOpen, index: slashActiveIndex, select: setSlashActiveIndex, close: closeSlashMenu,
  } = useTokenMenu(slashQuery, displayedSlashCommands.length);
  const slashMenuOpen = slashTokenOpen && showCompletionMenu(slashQuery, displayedSlashCommands.length, slashCommandsLoading);

  const slashCommandCountLabel = filteredSlashCommands.length === 1
    ? t(slashQuery ? "chat.match" : "chat.command")
    : t(slashQuery ? "chat.matches" : "chat.commands", { count: filteredSlashCommands.length });
  const hasInputText = Boolean(value.trim());
  const holdsMessages = isStreaming && awaitsAnswer;
  const canQueueStreamingMessage = hasInputText || attachedImages.length > 0;
  // With no typed text, the steer button still works when the queue holds a
  // follow-up: clicking it dispatches the FIRST queued follow-up as a steer
  // (same action as the row/collapsed-bar steer button).
  const canSteerFromQueue = !hasInputText && !attachedImages.length && (queuedMessages?.followUp?.length ?? 0) > 0;
  // Backend has no mid-run steer surface → running input only ever queues (the steer
  // button is not wired at all; wording must not promise an interrupt either).
  const queueOnlyBackend = computeQueueOnlyBackend(sessionCapabilities);
  // Steer/queue button hover hints differentiate by state: while the AI is
  // processing with an empty input (no message, no images, and no queueable
  // follow-up to steer from) both buttons gray out together — the hint then says
  // to type a message first.
  // (Images may queue along with a message — the queue-store/recall-edit/replay
  // pipeline supports it natively, #3 image queue recovery)
  const queueDisabledNoInput = !hasInputText && attachedImages.length === 0;
  // ── Mobile "WeChat-style" matrix derivation: the pure computeMobileComposerMatrix
  // (unit-test pinned) — re-derived automatically after draft restore (F14) and
  // send-clear (F15). Placeholder behaves exactly like desktop (v4 10th review).
  const mobileMatrix = computeMobileComposerMatrix({
    isStreaming,
    hasInputText,
    imageCount: attachedImages.length,
    canSteerFromQueue,
    hasSteerCapability: Boolean(onSteer),
    hasFollowUpCapability: Boolean(onFollowUp),
    hasAbortCapability: Boolean(onAbort),
  });
  const mobileSendEnabled = mobileMatrix.sendEnabled;
  const hasContent = mobileMatrix.hasContent;
  // v4 "float-in": the conditional button group (clear/🎤/continue/send/stop/steer/
  // queue) floats in only when focused or has content; ＋/images stay persistent.
  // composerAffixExtCount exists only to avoid an empty-slot placeholder (when 🎤
  // is not registered).
  const composerAffixExtCount = useExtSlotItems("composerAffix").length;
  const [inputFocused, setInputFocused] = useState(false);
  // While the mobile fullscreen model panel is open the composer must stay expanded:
  // tapping the panel's filter box moves focus off the textarea (inputFocused false),
  // and with an empty idle input that would flip mobileExpanded → the conditionally
  // rendered ModelSelector unmounts → the open panel (rendered inside it) vanishes
  // together with its open state. The selector mirrors its open state back here so
  // expansion is pinned for the panel's lifetime.
  // The full catalog for pi /model's "all" scope, shaped like `options`: both the desktop
  // row and the phone's expanded row show it.
  const allModelOptions = useMemo(
    () => allModelList?.map((m) => ({ provider: m.provider, providerName: m.providerName, modelId: m.id, name: m.name, ...(m.note ? { note: m.note } : {}) })),
    [allModelList],
  );
  const [modelPanelOpen, setModelPanelOpen] = useState(false);
  const mobileExpanded = !isMobile || inputFocused || hasContent || isStreaming || modelPanelOpen;
  // Opening the ⓘ sheet: first close other popups + cancel recording (S28
  // mutual exclusion), then position bottom from the input row's location.
  // maxHeight = "the space above the input row" (no extra vh cap): on tall
  // screens the sheet may use the full gap so every row fits without scrolling;
  // on the welcome page the input sits centered so the gap above is naturally
  // short and the sheet still stays inside the viewport (✕ within reach).
  // Sheet geometry = "anchored above the input row, as tall as the gap". Measured
  // on open and re-measured on every viewport resize while the sheet is open (the
  // keyboard retract/raise animation keeps changing the resizes-content viewport).
  const measureInfoSheetGeometry = useCallback(() => {
    const rect = inputRowRef.current?.getBoundingClientRect();
    const vh = window.visualViewport?.height ?? window.innerHeight;
    const bottom = rect && rect.height > 0 ? Math.max(8, vh - rect.top + 6) : 12;
    setInfoSheetBottom(bottom);
    setInfoSheetMaxHeight(Math.max(220, Math.floor(vh - bottom - 12)));
  }, []);
  const updateInfoSheetScrollCue = useCallback(() => {
    const el = infoSheetBodyRef.current;
    if (!el) return;
    const up = el.scrollTop > 2;
    const down = el.scrollTop + el.clientHeight < el.scrollHeight - 2;
    setInfoSheetScrollCue((prev) => (prev.up === up && prev.down === down ? prev : { up, down }));
  }, []);
  // Re-check the scroll fades after mount, content-height changes and viewport
  // changes while the sheet is open (event-driven, no polling).
  useEffect(() => {
    if (!infoSheetOpen) return;
    const body = infoSheetBodyRef.current;
    if (!body) return;
    const update = () => updateInfoSheetScrollCue();
    update();
    const raf = requestAnimationFrame(update);
    const ro = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : null;
    ro?.observe(body);
    if (infoSheetContentRef.current) ro?.observe(infoSheetContentRef.current);
    window.addEventListener("resize", update);
    return () => {
      cancelAnimationFrame(raf);
      ro?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [infoSheetOpen, updateInfoSheetScrollCue]);
  // While the sheet is open, keep re-anchoring on viewport changes (event-driven
  // — no polling): keyboard retract/raise, mobile browser toolbar show/hide.
  useEffect(() => {
    if (!infoSheetOpen) return;
    const vv = window.visualViewport;
    const reanchor = () => measureInfoSheetGeometry();
    vv?.addEventListener("resize", reanchor);
    window.addEventListener("resize", reanchor);
    return () => {
      vv?.removeEventListener("resize", reanchor);
      window.removeEventListener("resize", reanchor);
    };
  }, [infoSheetOpen, measureInfoSheetGeometry]);
  const openInfoSheet = useCallback(() => {
    setHistoryMenuOpen(false);
    setModelDropdownOpen(false);
    setToolDropdownOpen(false);
    try { window.dispatchEvent(new CustomEvent("pi-web:composer-affix-cancel")); } catch { /* fine with no listener */ }
    // WeChat-style ＋ panel: retract the keyboard so the sheet gets the full
    // space above the input row instead of the keyboard-squeezed remainder.
    // The visualViewport listener above re-anchors the sheet while the viewport
    // regrows from the keyboard-retract animation.
    const ta = textareaRef.current;
    if (ta && document.activeElement === ta) ta.blur();
    measureInfoSheetGeometry();
    setInfoSheetSections(new Set(["extStatus", "extWidgets"])); // v4: extension status/panels start expanded
    setInfoSheetOpen(true);
  }, [measureInfoSheetGeometry]);
  // v4 second re-review (user verdict "＋ stays on the right" sent it back): ＋ sits
  // to the left of the textarea (first position on the left).
  // In the single-line state it renders before the textarea; in the wrapped state
  // (buttonsWrapped) and the compact quote box it joins the right-side button
  // cluster — otherwise, under flexWrap with the textarea owning the whole row,
  // ＋ would dangle on its own line.
  // Bottom-row taps must not steal the textarea focus on mobile (WeChat-style):
  // pointerdown preventDefault stops the browser from moving focus from the
  // textarea to the button (click still fires normally) — in the focused/expanded
  // state, tapping any bottom-row button (＋/model/🎤/images/continue/send/stop/
  // steer/queue) no longer blurs and collapses first, interrupting typing.
  // The handler hangs on the bottom-row container so it covers everything (the
  // model selector's mobile fullscreen panel also renders inside the container
  // DOM, so its buttons get the same treatment); only input/textarea/
  // contenteditable are exempt — the model panel's filter box must be able to
  // take focus and raise the keyboard normally.
  const suppressComposerBlurOnPress = useCallback((e: React.PointerEvent) => {
    if ((e.target as HTMLElement | null)?.closest?.("input, textarea, [contenteditable]")) return;
    e.preventDefault();
  }, []);
  const mobilePlusButton = (
    <span style={{ position: "relative", display: "inline-flex", flexShrink: 0 }}>
      <MobileIconButton label={t("chat.plusPanel")} onClick={openInfoSheet} lift>
        {/* 20px: the circle outline reads visually smaller than the solid-ish neighbours at the same box size (user feedback: looked smaller than the image button). */}
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><circle cx="12" cy="12" r="9" /><line x1="12" y1="8" x2="12" y2="16" /><line x1="8" y1="12" x2="16" y2="12" /></svg>
      </MobileIconButton>
      {modelSwitchPending && <span style={{ position: "absolute", top: 3, right: 3, width: 7, height: 7, borderRadius: 99, background: "#f59e0b" }} />}
    </span>
  );
  const handleSheetQueueExport = useCallback(async () => {
    if (!onExportQueue) return;
    const data = await onExportQueue();
    if (data) downloadQueueExport(data.live, { sessionId: sessionId ?? undefined, source: "live" }, "json");
  }, [onExportQueue, sessionId]);
  const extStatusLine = formatExtensionStatusLine(extensionStatuses);
  // A footer that draws nothing (blank or ANSI-space rows) takes no row, as on the desktop shelf.
  const extFooterText = extensionFooter && extensionFooter.some((line) => stripAnsi(line).trim())
    ? extensionFooter.join("\n")
    : null;
  // Warn when images are attached but the selected model is known not to accept
  // image input (#584), including a resolved default. Unknown models stay silent.
  const showImageUnsupportedWarning = (
    attachedImages.length > 0
    && !modelSupportsImageInput(model, modelList)
    && !imageWarningDismissed
  );
  useEffect(() => {
    if (attachedImages.length === 0) setImageWarningDismissed(false);
  }, [attachedImages.length]);

  // ── @ file autocomplete ──────────────────────────────────────────────────
  // Recomputed from the text before the caret on every change/caret move.
  // Disabled entirely when there is no cwd (new session without a directory).
  const updateAtQuery = useCallback((text: string, cursor: number | null) => {
    if (!cwd) {
      setAtQuery(null);
      return;
    }
    const pos = cursor ?? text.length;
    const picked = pickedFileRef.current;
    if (picked && text.slice(0, pos) === `${picked.before}${picked.inserted} `) {
      setAtQuery(null);
      return;
    }
    pickedFileRef.current = undefined;
    setAtQuery((previous) => nextAtQuery(
      picked ? { start: picked.before.length, query: "", quoted: false, folder: picked } : previous, text, pos,
    ));
  }, [cwd]);

  const atQueryText = atQuery?.query ?? null;
  // A token naming a directory as the filesystem has it (`../`, `./`, `~/`,
  // absolute) lists that directory on demand (app/api/file-index/browse)
  // instead of filtering the project index.
  const atPathQuery = atQueryText !== null && isOutsideCwdPathQuery(atQueryText) ? atQueryText : null;
  const atLocalMatches: FileIndexEntry[] = React.useMemo(() => (
    atQueryText !== null && atPathQuery === null && fileIndex && fileIndex.cwd === cwd
      ? filterFileEntries(fileIndex.entries, atQueryText)
      : []
  ), [atQueryText, atPathQuery, fileIndex, cwd]);

  // When the client index is truncated (repo larger than the index cap),
  // local filtering cannot see deep files, so queries are also ranked
  // server-side against the full listing. Local matches render immediately
  // and are replaced when the (debounced) server result for the current
  // query arrives; stale responses are ignored via the query/cwd tag.
  // A path query lists a directory instead (below): the project index holds only the cwd.
  const needsServerSearch = Boolean(atPathQuery === null && atQueryText && fileIndex?.truncated && fileIndex.cwd === cwd);
  // Fork channel: cwd/q go in the POST body, so an absolute path never lands in a URL.
  // A failed search leaves the local matches up; the next keystroke retries.
  const [atServerResult, setAtServerResult] = useState<{ cwd: string; query: string; matches: FileIndexEntry[] } | null>(null);
  useEffect(() => {
    if (!needsServerSearch || !cwd || !atQueryText) return;
    const fetchCwd = cwd;
    const query = atQueryText;
    const timer = setTimeout(() => {
      fetch(apiUrl("/api/file-index"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: fetchCwd, q: query }),
      })
        .then((res) => {
          if (!res.ok) throw new Error(`file search failed: ${res.status}`);
          return res.json() as Promise<{ matches?: FileIndexEntry[] }>;
        })
        .then((data) => setAtServerResult({ cwd: fetchCwd, query, matches: data.matches ?? [] }))
        .catch(() => {
          // Keep showing local matches; the next keystroke retries.
        });
    }, 150);
    return () => clearTimeout(timer);
  }, [needsServerSearch, atQueryText, cwd]);
  const serverResultInUse = needsServerSearch
    && atServerResult !== null
    && atServerResult.cwd === cwd
    && atServerResult.query === atQueryText;

  // Debounced like the index search: one request per paused prefix, under the
  // prefix as typed. While the next one is in flight, the previous listing
  // narrows by the segment begun when it listed the same directory, so typing
  // on inside a directory never blanks the menu. Fork channel: POST body, the
  // typed path never lands in a URL.
  const [atPathListing, setAtPathListing] = useState<{ cwd: string; query: string; data: PathListingResponse } | null>(null);
  const [atPathListingFailed, setAtPathListingFailed] = useState(false);
  useEffect(() => {
    if (atPathQuery === null || !cwd) return;
    const fetchCwd = cwd;
    const query = atPathQuery;
    const timer = setTimeout(() => {
      fetch(apiUrl("/api/file-index/browse"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: fetchCwd, path: query }),
      })
        .then((res) => {
          if (!res.ok) throw new Error(`path listing failed: ${res.status}`);
          return res.json() as Promise<PathListingResponse>;
        })
        .then((data) => {
          setAtPathListingFailed(false);
          setAtPathListing({ cwd: fetchCwd, query, data });
        })
        .catch(() => {
          // The menu narrows the previous listing; the next keystroke retries.
          setAtPathListingFailed(true);
        });
    }, 150);
    return () => clearTimeout(timer);
  }, [atPathQuery, cwd]);
  const pathListingData = atPathListing && atPathListing.cwd === cwd && atPathListing.query === atPathQuery
    ? atPathListing.data
    : null;
  // Another cwd's listing is another folder: only this cwd's narrows.
  const lastPathListing = useRef<{ cwd: string; query: string; data: PathListingResponse } | null>(null);
  useEffect(() => {
    if (pathListingData && atPathQuery !== null && cwd) lastPathListing.current = { cwd, query: atPathQuery, data: pathListingData };
  }, [pathListingData, atPathQuery, cwd]);

  // The menu shows AT_RESULT_LIMIT rows like the index does; a listing with
  // more keeps its count for the label.
  const atMatches: FileIndexEntry[] = React.useMemo(() => {
    if (atPathQuery !== null) {
      // Another session's `../` is another folder: only this cwd's listing narrows.
      const last = lastPathListing.current?.cwd === cwd ? lastPathListing.current : null;
      const entries = pathListingData?.entries ?? narrowPathListing(atPathQuery, last);
      return entries.slice(0, AT_RESULT_LIMIT);
    }
    return serverResultInUse && atServerResult ? atServerResult.matches : atLocalMatches;
  }, [atPathQuery, pathListingData, serverResultInUse, atServerResult, atLocalMatches, cwd]);
  const atMatchCount = atPathQuery !== null && pathListingData ? pathListingData.entries?.length ?? 0 : atMatches.length;
  // A listing's own answer counts every match, not just the rows the menu
  // shows; only the server's cap makes that count a lower bound.
  const atMatchCountCapped = atPathQuery !== null && Boolean(pathListingData?.truncated);

  // Open/reset the menu whenever the @token appears or changes (as the slash
  // menu does: Escape closes it, the next keystroke re-opens it).
  const atTokenKey = atQuery === null ? null : `${atQuery.start}:${atQuery.quoted ? 1 : 0}:${atQuery.query}`;
  const {
    open: atMenuOpen, index: atActiveIndex, select: setAtActiveIndex, close: closeAtMenu,
  } = useTokenMenu(atTokenKey, atMatches.length);

  // Fetch the file index when the menu opens. The server caches per cwd for
  // ~10s, so re-opening refreshes cheaply; while typing nothing refetches.
  // A path query never reads it: the index holds only the cwd's files.
  const atIndexTokenActive = atQuery !== null && atPathQuery === null;
  useEffect(() => {
    if (!atIndexTokenActive || !cwd) return;
    const meta = fileIndexMetaRef.current;
    if (meta && meta.cwd === cwd && Date.now() - meta.fetchedAt < 10_000) return;
    if (fileIndexFetchingRef.current === cwd) return;
    fileIndexFetchingRef.current = cwd;
    const fetchCwd = cwd;
    setFileIndexLoading(true);
    fetch(apiUrl("/api/file-index"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: fetchCwd }),
    })
      .then((res) => {
        if (!res.ok) throw new Error(`file index failed: ${res.status}`);
        return res.json() as Promise<{ files?: string[]; truncated?: boolean }>;
      })
      .then((data) => {
        setFileIndex({ cwd: fetchCwd, entries: buildEntriesFromFiles(data.files ?? []), truncated: !!data.truncated });
        fileIndexMetaRef.current = { cwd: fetchCwd, fetchedAt: Date.now() };
      })
      .catch(() => {
        // Leave any previous index in place; next open retries.
        fileIndexMetaRef.current = null;
      })
      .finally(() => {
        fileIndexFetchingRef.current = null;
        setFileIndexLoading(false);
      });
  }, [atIndexTokenActive, cwd]);

  const applyAtCompletion = useCallback((entry: FileIndexEntry) => {
    if (!atQuery) return;
    const ta = textareaRef.current;
    if (!ta) return;
    const cursor = ta.selectionStart ?? ta.value.length;
    // Completing inside a quoted token ("my dir/… with the caret before the
    // closing quote): replace that old quote too, since the insertion has one.
    const replaceEnd = cursor + (atQuery.quoted && ta.value[cursor] === '"' ? 1 : 0);
    const insert = buildAtInsertText(entry.path, entry.isDir, atQuery.quoted);
    const newPos = atQuery.start + insert.cursorOffset;
    replaceTextareaRange(ta, atQuery.start, replaceEnd, insert.text, insert.cursorOffset);
    // The native input event updates the controlled value. Re-derive using the
    // adjusted caret because quoted directories place it before the last quote.
    const before = ta.value.slice(0, atQuery.start);
    pickedFileRef.current = entry.isDir ? undefined : { before, inserted: insert.text.trimEnd() };
    const folder = entry.isDir ? { before, inserted: insert.text.slice(0, insert.cursorOffset) } : undefined;
    setAtQuery(nextAtQuery(folder ? { ...atQuery, folder } : null, ta.value, newPos));
  }, [atQuery]);

  useEffect(() => {
    atItemRefs.current.length = atMatches.length;
  }, [atMatches.length]);

  useEffect(() => {
    if (!atMenuOpen) return;
    atItemRefs.current[atActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [atActiveIndex, atMenuOpen]);

  useEffect(() => {
    if (historyActiveIndex >= inputHistory.length) {
      setHistoryActiveIndex(Math.max(0, inputHistory.length - 1));
    }
  }, [inputHistory.length, historyActiveIndex]);

  useEffect(() => {
    historyItemRefs.current.length = inputHistory.length;
  }, [inputHistory.length]);

  useEffect(() => {
    if (!historyMenuOpen || extensionUiOpen) return;
    historyItemRefs.current[historyActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [historyActiveIndex, historyMenuOpen, extensionUiOpen]);

  const applyHistoryInput = useCallback((text: string) => {
    // History picked from the menu → exit direct-paging mode (the two mechanisms are mutually exclusive)
    historyNavIndexRef.current = null;
    historyNavTextRef.current = "";
    setValue(text);
    setHistoryMenuOpen(false);
    setHistoryActiveIndex(0);
    setAtQuery(null);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(text.length, text.length);
      autoGrowTextarea(ta);
      scrollTextareaCaretIntoView(ta);
    });
  }, []);

  /** Shell-style session-history paging: copy the index-th history entry into the input box (editable and re-sendable). */
  const applyHistoryNav = useCallback((index: number) => {
    if (index < 0 || index >= inputHistory.length) {
      historyNavIndexRef.current = null;
      historyNavTextRef.current = "";
      return;
    }
    const text = inputHistory[index];
    historyNavIndexRef.current = index;
    historyNavTextRef.current = text;
    valueRef.current = text;
    setValue(text);
    setAtQuery(null);
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(text.length, text.length);
      ta.style.height = "auto";
      ta.style.height = `${Math.min(ta.scrollHeight, composerCapPx(ta))}px`;
    });
  }, [inputHistory]);

  const applySlashCommand = useCallback((command: SlashCommandPaletteItem) => {
    const nextValue = `/${command.name} `;
    setValue(nextValue);
    closeSlashMenu();
    requestAnimationFrame(() => {
      const ta = textareaRef.current;
      if (!ta) return;
      ta.focus();
      ta.setSelectionRange(nextValue.length, nextValue.length);
      autoGrowTextarea(ta);
    });
  }, [closeSlashMenu]);

  /** After a button click (including Enter on a Tab-focused button), hand focus
   *  back to the input box — otherwise focus stays on the button and continued
   *  typing never reaches the input. rAF waits one render pass (clearInput and
   *  other state updates) before focusing. */
  const refocusInput = useCallback(() => {
    requestAnimationFrame(() => textareaRef.current?.focus());
  }, []);

  // Primary send/continue button variant menu (composerPrimaryVariants slot): the
  // host owns the long-press/hover gesture and menu chrome; items only describe
  // a label plus preset text or a callback. See ComposerPrimaryVariants.tsx.
  const primaryVariantItems = useExtSlotItems("composerPrimaryVariants");
  const primaryVariants = useMemo<ComposerPrimaryVariant[]>(() => primaryVariantItems.flatMap((it) => {
    const meta = it.meta as ComposerPrimaryVariantMeta | undefined;
    if (!meta || typeof meta.label !== "string" || !meta.label) return [];
    return [{
      id: it.id,
      label: meta.label,
      hint: typeof meta.hint === "string" ? meta.hint : undefined,
      text: typeof meta.text === "string" ? meta.text : undefined,
      onSelect: typeof meta.onSelect === "function" ? meta.onSelect as () => void : undefined,
    }];
  }), [primaryVariantItems]);
  const pickPrimaryVariant = useCallback((variant: ComposerPrimaryVariant) => {
    try {
      if (variant.onSelect) variant.onSelect();
      else if (variant.text) handleExtensionSend(variant.text, "followUp");
    } catch (error) {
      console.warn("[ChatInput] primary variant failed:", error);
    }
    refocusInput();
  }, [handleExtensionSend, refocusInput]);
  const { triggerProps: primaryVariantTriggerProps, menu: primaryVariantMenu } =
    useComposerPrimaryVariantMenu({ items: primaryVariants, onPick: pickPrimaryVariant });

  // ── Host capability service "pi-web.composer" (slot-extra callback decoupling,
  //    batch B, 2026-09-16):
  //    reference-stable callbacks/refs are registered as a read-only service open
  //    to all extensions; slot render-site extras converge to pure data
  //    (fields whose values change per render stay in slot props — the service
  //    get is an imperative snapshot). Consumer resolution chain:
  //    rp first → getExtService("pi-web.composer") fallback (the folder
  //    extension's resolveHostFace pattern).
  //    impl delegates to the latest render closure via a ref (same as hostUiRef);
  //    registration happens once on mount and unregisters on unmount. ──
  // The registry's current chord for the model action: the trigger announces it
  // (`aria-keyshortcuts`, W3C spelling) and its tooltip shows it (the binder
  // reads `data-aiti-shortkey`). Subscribed: the manifest's bindings and the
  // user's overrides both land after the first render.
  const modelShortcutLabel = useKeybindingLabel("composer.openModelSelector");
  const modelShortcutAria = modelShortcutLabel ? ariaKeyShortcut(modelShortcutLabel) : undefined;

  const composerUiRef = useRef<Record<string, unknown>>({});
  composerUiRef.current = {
    setInputValue,
    focusComposer: refocusInput,
    textareaRef,
    // Programmatic model selection (extension command hints / any future command surface): on
    // mobile the composer must be focused first — that is what expands it (the selector only
    // renders in the expanded state) and what makes the textarea the focus target recorded by
    // rememberFocusBeforeOpen. On desktop the selector is already mounted and the filter input
    // auto-focuses on open, so focusing the composer here would steal focus back from the filter.
    openModelSelector: () => {
      if (isMobile) refocusInput();
      setModelSelectorOpenRequest((n) => n + 1);
    },
    // The entry inside the mobile InfoSheet must collapse the sheet before opening stats (no effect on desktop — InfoSheet is a mobile-only state)
    openSessionInfo: () => { setInfoSheetOpen(false); onSessionStatsPanelOpen?.(); },
    // Queue panel action primitives (same set as queuePanel extra.actions; consumed by the composerTools import entry etc.)
    queueActions: queuePanelExtra.actions,
  };
  useEffect(() => {
    return registerExtClientService(HOST_COMPOSER_SERVICE.provider, HOST_COMPOSER_SERVICE.name, {
      /** Fetch a composer capability by name (field contract in lib/ext/host-ui-contract.ts). */
      get: (name: string) => composerUiRef.current[name],
      /** List of field names. */
      names: () => Object.keys(composerUiRef.current),
    });
  }, []);

  // Pure-data extra shared by the three composerAffix render sites (previously 3
  // hand-assembled duplicates containing callbacks — now service-backed)
  const composerAffixExtra = useMemo(() => ({
    hasContent, hasInputText, isStreaming, focused: inputFocused, inputValue: value,
  }), [hasContent, hasInputText, isStreaming, inputFocused, value]);
  // Pure-data extra shared by the two modelInfoLead render sites (the 5176/4398
  // spellings had drifted; unified)
  const modelInfoLeadExtra = useMemo(() => ({
    sessionId, cwd, context: extSeamContext, compact: extSeamCompact, isMobile: true,
  }), [sessionId, cwd, extSeamContext, extSeamCompact]);
  const sendToSideChat = useCallback(() => {
    const msg = valueRef.current.trim();
    if (!msg || attachedImagesRef.current.length || !onSideChat) return;
    // Side chat is another destination for composer text: same pre-send gate.
    void (async () => {
      if (submitGateRef.current) return;
      submitGateRef.current = true;
      let gate: { text: string; cancel: boolean };
      try {
        gate = await runComposerGate(msg, 0);
      } finally {
        submitGateRef.current = false;
      }
      if (gate.cancel || !gate.text.trim()) return;
      if (valueRef.current.trim() !== msg) return;
      clearInput();
      onSideChat(gate.text);
    })();
  }, [onSideChat, clearInput]);

  const sendQueued = useCallback((mode: "steer" | "followup") => {
    // Live draft (valueRef), not the render closure: after a send clears the composer
    // the closure `value` stays stale until React commits — while the app is busy a
    // repeated Enter would otherwise queue the same follow-up again.
    const msg = valueRef.current.trim();
    const liveImages = attachedImagesRef.current;
    // No typed text: the steer button dispatches the first queued follow-up
    // as a steer (interrupt now) instead of doing nothing.
    if (!msg && !liveImages.length) {
      if (mode === "steer") {
        // Recalling-to-edit (input emptied): do not grab-dispatch the first queued entry — press Enter first to requeue the current edit, avoiding orphaning
        if (recalledRef.current) return;
        const fu = queuedMessages?.followUp?.[0];
        if (fu && onQueueSteerSend) {
          onAudioUnlock?.();
          recalledRef.current = null;
          setRecalledVisible(false);
          // The queued view the composer holds is text + a has-images flag; a promote
          // that dispatched the text alone lost the entry's attachments (the removed
          // row took them with it), so read them back from the queue export and send
          // them along. Without an export the promote stays text-only, as before.
          const carried = Boolean(queuedMessages?.followUpHasImages?.[0]);
          void (async () => {
            let images: AttachedImage[] | undefined;
            if (carried && onExportQueue) {
              try {
                images = queuedEntryImages((await onExportQueue())?.live, "followUp", fu);
              } catch { /* export failed: fall back to the text-only promote */ }
            }
            try {
              await onQueueSteerSend(fu, images);
            } catch {
              return; // rejected send keeps the row untouched — nothing is lost
            }
            // Take the entry out only after the steer was accepted: removal on the
            // pi/omp backends is a clear + re-enqueue, so running it beside the send
            // can clear the row the send just queued (the message vanishes, never
            // steered).
            await handleRemoveQueueItem("followUp", 0, { permanent: true });
          })();
        }
      }
      return;
    }
    if (msg.startsWith("!") && !liveImages.length) {
      // A shell command is never steered into the run as text (upstream #1541).
      void handleSend();
      return;
    }
    onAudioUnlock?.();
    if (!liveImages.length && onBuiltinCommand && canRunBuiltinSlashCommandWhileStreaming(msg)) {
      void runBuiltinCommand(msg);
      return;
    }
    // The user explicitly chose a send mode (steer / followUp): dispatch as
    // such instead of putting the recalled entry back into the queue.
    recalledRef.current = null;
    setRecalledVisible(false);
    const images = liveImages.length ? liveImages : undefined;
    // Steer / follow-up is a send path too: run the same pre-send gate (mask or
    // cancel) before anything leaves the composer, then the extension chat hooks
    // ([element N]/[answer N]/[error N]) on whatever survived the gate.
    const dispatch = async () => {
      // pi's TUI puts a question in the editor's place: a message typed beside it is never
      // steered or queued; the draft stays until it is answered.
      if (holdsMessages) return;
      // One gate at a time: while a slow gate (extension scan / confirmation) runs,
      // the composer is still uncleared, so a repeated Enter/click arrives here again.
      // Without this guard each repeat enqueues another identical follow-up.
      if (submitGateRef.current) return;
      submitGateRef.current = true;
      let gate: { text: string; cancel: boolean };
      try {
        gate = await runComposerGate(msg, liveImages.length);
      } finally {
        submitGateRef.current = false;
      }
      if (gate.cancel || !gate.text.trim()) return;
      // The draft changed while the gate ran (a prior submit cleared it): this
      // submission is stale and must not send the old text again.
      if (valueRef.current.trim() !== msg) return;
      const finalMsg = applyChatHooks(gate.text);
      const streamingBehavior = mode === "steer" ? "steer" : "followUp";
      const clearSent = () => { if (valueRef.current.trim() === msg) clearInput(); };
      if (finalMsg.startsWith("/") && onPromptWithStreamingBehavior) {
        clearSent();
        onPromptWithStreamingBehavior(finalMsg, streamingBehavior, images);
        return;
      }
      clearSent();
      if (mode === "steer" && onSteer) {
        onSteer(finalMsg, images);
      } else if (mode === "followup" && onFollowUp) {
        onFollowUp(finalMsg, images);
      }
    };
    // Settings › MCP opens when pi's built-in MCP extension owns /mcp; another
    // extension's /mcp is dispatched as before. Unhandled (or failed) → still dispatch.
    if (!liveImages.length && onBuiltinCommand && isBareMcpCommand(msg)) {
      void runBuiltinCommand(msg).then((handled) => {
        if (!handled) void dispatch();
      }, () => void dispatch());
      return;
    }
    void dispatch();
  }, [queuedMessages, onPromptWithStreamingBehavior, onSteer, onFollowUp, onQueueSteerSend, onExportQueue, handleRemoveQueueItem, clearInput, onAudioUnlock, applyChatHooks, onBuiltinCommand, runBuiltinCommand, handleSend, holdsMessages]);

  const getNextSlashIndex = useCallback((direction: "up" | "down" | "left" | "right") => {
    const lastIndex = displayedSlashCommands.length - 1;
    if (lastIndex < 0) return 0;

    if (direction === "left") return Math.max(0, slashActiveIndex - 1);
    if (direction === "right") return Math.min(lastIndex, slashActiveIndex + 1);

    const currentNode = slashItemRefs.current[slashActiveIndex];
    if (!currentNode) {
      return direction === "down"
        ? Math.min(lastIndex, slashActiveIndex + 1)
        : Math.max(0, slashActiveIndex - 1);
    }

    const currentRect = currentNode.getBoundingClientRect();
    const currentX = currentRect.left + currentRect.width / 2;
    const currentY = currentRect.top + currentRect.height / 2;
    let bestIndex = -1;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let index = 0; index <= lastIndex; index += 1) {
      if (index === slashActiveIndex) continue;
      const node = slashItemRefs.current[index];
      if (!node) continue;
      const rect = node.getBoundingClientRect();
      const candidateY = rect.top + rect.height / 2;
      const verticalDelta = candidateY - currentY;
      if (direction === "down" ? verticalDelta <= 4 : verticalDelta >= -4) continue;

      const candidateX = rect.left + rect.width / 2;
      const score = Math.abs(verticalDelta) * 1000 + Math.abs(candidateX - currentX);
      if (score < bestScore) {
        bestIndex = index;
        bestScore = score;
      }
    }

    if (bestIndex >= 0) return bestIndex;
    return direction === "down"
      ? Math.min(lastIndex, slashActiveIndex + 1)
      : Math.max(0, slashActiveIndex - 1);
  }, [displayedSlashCommands.length, slashActiveIndex]);

  const invalidateArgumentCompletion = useCallback(() => {
    argumentCompletionRequestRef.current += 1;
    argumentCompletionAbortRef.current?.abort();
    argumentCompletionAbortRef.current = null;
    argumentCompletionRequestSnapshotRef.current = null;
    argumentCompletionSnapshotRef.current = null;
    setArgumentCompletions([]);
    setArgumentCaretRevision((revision) => revision + 1);
  }, []);

  useEffect(() => {
    const textarea = textareaRef.current;
    // Runs after every keystroke. Set state only when there is something to
    // clear: a new [] each time queues a normal-priority render that fast key
    // events never let finish, and after 50 keystroke commits with it waiting
    // React throws "Maximum update depth exceeded" from the next onChange,
    // which loses that keystroke's character.
    if (argumentCompletionsRef.current.length > 0) setArgumentCompletions([]);
    argumentCompletionSnapshotRef.current = null;
    argumentCompletionAbortRef.current?.abort();
    argumentCompletionAbortRef.current = null;
    argumentCompletionRequestSnapshotRef.current = null;
    // Note: aiInputPalette takeover covers the candidate menus the palette
    // extension renders (command list, @ files, command arguments) — asking the
    // host RPC would only feed a card nobody renders, on top of the same request
    // the extension already makes for its own palette.
    if (aiInputPalette || !onGetArgumentCompletions || !draftKey || extensionUiOpen || isComposingRef.current || !textarea) return;
    const snapshot = argumentCompletionSnapshotKey(value, textarea.selectionStart, textarea.selectionEnd, draftKey);
    if (argumentCompletionIsSuppressed(snapshot, argumentCompletionSuppressedRef.current) || textarea.selectionStart !== textarea.selectionEnd) return;
    const target = getArgumentCompletionTarget(value, textarea.selectionStart);
    if (!target || !slashCommands?.some((command) => command.name === target.commandName && command.source === "extension")) return;
    const requestId = ++argumentCompletionRequestRef.current;
    const controller = new AbortController();
    argumentCompletionAbortRef.current = controller;
    argumentCompletionRequestSnapshotRef.current = snapshot;
    const timer = window.setTimeout(() => {
      onGetArgumentCompletions(target.commandName, target.prefix, controller.signal).then((items) => {
        const current = textareaRef.current;
        const currentSnapshot = current && argumentCompletionSnapshotKey(current.value, current.selectionStart, current.selectionEnd, draftKeyRef.current);
        const isCurrentRequest = ownsArgumentCompletionRequest(
          requestId,
          argumentCompletionRequestRef.current,
          controller,
          argumentCompletionAbortRef.current,
        );
        if (isCurrentRequest) {
          argumentCompletionRequestSnapshotRef.current = null;
          argumentCompletionAbortRef.current = null;
        }
        if (!isCurrentRequest || controller.signal.aborted || isComposingRef.current || currentSnapshot !== snapshot) return;
        argumentCompletionSnapshotRef.current = snapshot;
        setArgumentCompletions(items ?? []);
        setArgumentCompletionIndex(0);
      }).catch(() => {
        const isCurrentRequest = ownsArgumentCompletionRequest(
          requestId,
          argumentCompletionRequestRef.current,
          controller,
          argumentCompletionAbortRef.current,
        );
        if (isCurrentRequest) {
          argumentCompletionRequestSnapshotRef.current = null;
          argumentCompletionAbortRef.current = null;
        }
        if (isCurrentRequest && !controller.signal.aborted) setArgumentCompletions([]);
      });
    }, 100);
    return () => {
      window.clearTimeout(timer);
      controller.abort();
      if (argumentCompletionAbortRef.current === controller) {
        argumentCompletionAbortRef.current = null;
        argumentCompletionRequestSnapshotRef.current = null;
      }
    };
  }, [value, draftKey, slashCommands, onGetArgumentCompletions, extensionUiOpen, aiInputPalette, argumentCaretRevision]);

  const applyArgumentCompletion = useCallback((item: { value: string; label: string; description?: string }) => {
    const textarea = textareaRef.current;
    if (!textarea) return;
    const caret = textarea.selectionStart;
    const snapshot = argumentCompletionSnapshotKey(textarea.value, caret, textarea.selectionEnd, draftKeyRef.current);
    if (argumentCompletionSnapshotRef.current !== snapshot || caret !== textarea.selectionEnd) return;
    const target = getArgumentCompletionTarget(textarea.value, caret);
    if (!target) return;
    replaceArgumentCompletion(textarea, target, item.value, draftKeyRef.current, (accepted) => {
      argumentCompletionSuppressedRef.current = accepted;
    });
    setValue(textarea.value);
    setArgumentCompletions([]);
    requestAnimationFrame(() => {
      textarea.focus();
      autoGrowTextarea(textarea);
    });
  }, []);

  useLayoutEffect(() => {
    if (!argumentCompletionVisible || extensionUiOpen) {
      setArgumentCompletionMaxHeight(null);
      return;
    }
    const menu = argumentCompletionMenuRef.current;
    if (!menu) return;
    return subscribeUpwardMenuMaxHeight(menu, (height) => setArgumentCompletionMaxHeight((current) => current === height ? current : height));
  }, [argumentCompletionVisible, extensionUiOpen]);

  useEffect(() => {
    if (argumentCompletionVisible) argumentCompletionItemRefs.current[argumentCompletionIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [argumentCompletionIndex, argumentCompletionVisible]);

  const handleKeyDown = useCallback(
    (e: KeyboardEvent<HTMLTextAreaElement>) => {
      const nativeEvent = e.nativeEvent;
      // Any other key closes the double-press stop window: Esc pressed after
      // typing is a first press again, never a stop.
      if (!isInterruptKey(nativeEvent)) cancelStopConfirm();
      const enterKey = e.key === "Enter" && !e.shiftKey && !e.repeat;
      // Fork (ada119b4): WeChat-style send — on a phone the bare Enter sends
      // (the soft keyboard shows a Send key via enterKeyHint="send"), there is
      // no Ctrl on a phone keyboard. Desktop follows the Enter/Ctrl+Enter
      // preference (#1001). NB the operator precedence: isMobile must short-
      // circuit BEFORE the ctrlEnter ternary — the upstream form
      // `isMobile || enterSendMode === "ctrlEnter" ? enterKey && (ctrl||meta) : enterKey`
      // binds as `(isMobile || mode==="ctrlEnter") ? (enterKey && (ctrl||meta)) : enterKey`,
      // which demands Ctrl on a phone and silently turns Enter into a newline.
      const sendShortcut = isMobile
        ? enterKey
        : enterSendMode === "ctrlEnter"
          ? enterKey && (e.ctrlKey || e.metaKey)
          : enterKey;
      // Popup menus and the IME guard take plain Enter in either send mode on a
      // desktop keyboard. Mobile keyboards insert a line break on Enter, so they
      // keep using the send shortcut there.
      const acceptShortcut = isMobile ? sendShortcut : enterKey;
      const recentlyComposed = Date.now() - lastCompositionEndAtRef.current < COMPOSITION_END_ENTER_GRACE_MS;
      const isComposing =
        isComposingRef.current ||
        nativeEvent.isComposing ||
        nativeEvent.keyCode === 229;

      if (acceptShortcut && (isComposing || recentlyComposed)) {
        if (recentlyComposed) e.preventDefault();
        return;
      }

      if (e.key === "Escape" && !isComposing && !extensionUiOpen && !aiInputPalette) {
        const textarea = textareaRef.current;
        const target = textarea && getArgumentCompletionTarget(textarea.value, textarea.selectionStart);
        const snapshot = textarea && argumentCompletionSnapshotKey(textarea.value, textarea.selectionStart, textarea.selectionEnd, draftKeyRef.current);
        const commandHasCompleter = target && onGetArgumentCompletions
          && slashCommands?.some((command) => command.name === target.commandName && command.source === "extension");
        const visibleResults = Boolean(snapshot && argumentCompletionSnapshotRef.current === snapshot && argumentCompletions.length > 0);
        const ownsArgumentCompletion = argumentCompletionOwnsEscape({
          visibleResults,
          pendingRequest: Boolean(commandHasCompleter && argumentCompletionRequestSnapshotRef.current === snapshot && argumentCompletionAbortRef.current),
          snapshot,
          suppressedSnapshot: argumentCompletionSuppressedRef.current,
        });
        if (ownsArgumentCompletion) {
          e.preventDefault();
          if (snapshot) argumentCompletionSuppressedRef.current = snapshot;
          invalidateArgumentCompletion();
          return;
        }
      }

      const textarea = textareaRef.current;
      const currentArgumentSnapshot = textarea && argumentCompletionSnapshotKey(textarea.value, textarea.selectionStart, textarea.selectionEnd, draftKeyRef.current);
      const hasCurrentArgumentResults = Boolean(currentArgumentSnapshot
        && argumentCompletionSnapshotRef.current === currentArgumentSnapshot
        && argumentCompletions.length > 0);
      if (hasCurrentArgumentResults && !extensionUiOpen && !isComposing && !aiInputPalette) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          const delta = e.key === "ArrowDown" ? 1 : -1;
          setArgumentCompletionIndex((index) => (index + delta + argumentCompletions.length) % argumentCompletions.length);
          return;
        }
        if ((e.key === "Tab" || acceptShortcut) && argumentCompletions[argumentCompletionIndex]) {
          e.preventDefault();
          applyArgumentCompletion(argumentCompletions[argumentCompletionIndex]);
          return;
        }
      }

      // PageUp and PageDown scroll the transcript while the composer keeps the keys,
      // as pi's fullscreen TUI does (#2351): an open menu, a modifier, an IME
      // composition or a draft taller than its box keeps them.
      if ((e.key === "PageUp" || e.key === "PageDown") && !isComposing && onScrollTranscript) {
        const ta = textareaRef.current;
        const menuOpen = !extensionUiOpen && !aiInputPalette && (
          hasCurrentArgumentResults
          || historyMenuOpen
          || (slashMenuOpen && slashQuery !== null)
          || (atMenuOpen && atQuery !== null)
        );
        const modified = e.shiftKey || e.altKey || e.ctrlKey || e.metaKey;
        const draftScrolls = Boolean(ta?.value && ta.scrollHeight > ta.clientHeight);
        if (!modified && !menuOpen && !draftScrolls) {
          e.preventDefault();
          onScrollTranscript(e.key === "PageUp" ? "up" : "down");
          return;
        }
      }

      if (historyMenuOpen && !extensionUiOpen && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setHistoryActiveIndex((i) => Math.min(Math.max(0, inputHistory.length - 1), i + 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setHistoryActiveIndex((i) => Math.max(0, i - 1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          setHistoryMenuOpen(false);
          return;
        }
        if ((e.key === "Tab" || acceptShortcut) && inputHistory[historyActiveIndex]) {
          e.preventDefault();
          applyHistoryInput(inputHistory[historyActiveIndex]);
          return;
        }
      }

      if (slashMenuOpen && slashQuery !== null && !extensionUiOpen && !aiInputPalette) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("down"));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("up"));
          return;
        }
        if (e.key === "ArrowRight") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("right"));
          return;
        }
        if (e.key === "ArrowLeft") {
          e.preventDefault();
          setSlashActiveIndex(getNextSlashIndex("left"));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          closeSlashMenu();
          return;
        }
        const selectedCommand = displayedSlashCommands[slashActiveIndex];
        if (e.key === "Tab" && selectedCommand) {
          e.preventDefault();
          applySlashCommand(selectedCommand);
          return;
        }
        if (acceptShortcut && selectedCommand) {
          e.preventDefault();
          if (sendShortcut && submitsSlashCommandOnEnter(value, selectedCommand, isStreaming)) {
            closeSlashMenu();
            void handleSend();
          } else {
            applySlashCommand(selectedCommand);
          }
          return;
        }
      }

      // @ file menu — skip while composing so IME candidate navigation
      // (arrows/Enter/Tab) is never intercepted.
      if (atMenuOpen && atQuery !== null && !extensionUiOpen && !isComposing) {
        if (e.key === "ArrowDown") {
          e.preventDefault();
          setAtActiveIndex(cycleListIndex(atActiveIndex, atMatches.length, 1));
          return;
        }
        if (e.key === "ArrowUp") {
          e.preventDefault();
          setAtActiveIndex(cycleListIndex(atActiveIndex, atMatches.length, -1));
          return;
        }
        if (e.key === "Escape") {
          e.preventDefault();
          closeAtMenu();
          return;
        }
        if ((e.key === "Tab" || acceptShortcut) && atMatches[atActiveIndex]) {
          e.preventDefault();
          applyAtCompletion(atMatches[atActiveIndex]);
          return;
        }
      }

      // ── Queue navigation while recalling-to-edit (↑/↓): put the current edit back
      // at its queue position, recall the adjacent entry to continue editing. ──
      // Exactly the same path as the inline recall button; at either end nothing
      // moves (the current edit is kept).
      if (!isComposing && recalledRef.current && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        void navigateRecalled(e.key === "ArrowUp" ? -1 : 1);
        return;
      }

      // ── Direct session-history paging in progress (shell-style ↑/↓ when no
      // messages are queued) ──
      // ↑ previous (older); ↓ next (newer); paging past the newest returns to an
      // empty input.
      // If the user edited the text by hand (value ≠ the original we wrote) →
      // treat as exiting paging and restore normal caret movement.
      if (!isComposing && historyNavIndexRef.current !== null && valueRef.current === historyNavTextRef.current
        && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
        e.preventDefault();
        const navIdx = historyNavIndexRef.current;
        if (e.key === "ArrowDown") {
          if (navIdx + 1 >= inputHistory.length) {
            // Paged past the newest: clear the input (paging only starts from an
            // empty input, so the "original draft" is blank)
            historyNavIndexRef.current = null;
            historyNavTextRef.current = "";
            valueRef.current = "";
            setValue("");
            setAtQuery(null);
          } else {
            applyHistoryNav(navIdx + 1);
          }
        } else {
          applyHistoryNav(Math.max(0, navIdx - 1));
        }
        return;
      }

      // ↑ on empty input: with queued messages → recall the last one into the box
      // for continued editing (followUp first; the last steering when there is no
      // followUp; also works while streaming — sending puts it back at its queue
      // position);
      // no queued messages but session history exists → start paging directly
      // (newest first into the box, re-sendable).
      if (e.key === "ArrowUp" && !isComposing && !e.shiftKey && value.trim().length === 0 && !recalledRef.current) {
        const steerCount = queuedMessages?.steering.length ?? 0;
        const followUpCount = queuedMessages?.followUp.length ?? 0;
        if (followUpCount > 0 || steerCount > 0) {
          e.preventDefault();
          closeSlashMenu();
          closeAtMenu();
          setHistoryMenuOpen(false);
          const useFollowUp = followUpCount > 0;
          void handleRecallOne(useFollowUp ? "followUp" : "steer", (useFollowUp ? followUpCount : steerCount) - 1, "replace");
          return;
        }
        if (inputHistory.length > 0) {
          e.preventDefault();
          closeSlashMenu();
          closeAtMenu();
          setHistoryMenuOpen(false);
          applyHistoryNav(inputHistory.length - 1);
          return;
        }
      }
      // Shift+↑: open the history menu (the original empty-input ↑ behavior; visual browsing, Enter/Tab to pick).
      if (e.key === "ArrowUp" && e.shiftKey && !isComposing && !isStreaming && inputHistory.length > 0 && value.trim().length === 0) {
        e.preventDefault();
        closeSlashMenu();
        closeAtMenu();
        setHistoryActiveIndex(inputHistory.length - 1);
        setHistoryMenuOpen(true);
        return;
      }

      // The key pi's `app.interrupt` names (Esc by default; upstream #2280) stops the
      // agent when no slash/@/history menu or IME composition is active
      // (upstream #1870: not while an extension's dialog, panel or waiting web card
      // holds the person — that UI owns the key, as in pi's TUI). With the
      // double-press confirm on (Settings > Chat), the first press opens the
      // confirm window instead; a second press inside it stops the run.
      if (isInterruptKey(nativeEvent) && !isComposing && !extensionUiWaiting && isStreaming && onAbort) {
        e.preventDefault();
        if (stopConfirmDouble && !stopConfirmArmed) {
          // Opens the confirm window. A false return means the window was in
          // fact already armed (a stale closure against a faster second
          // press): fall through and stop for real.
          if (!pressStopKey()) return;
        }
        cancelStopConfirm();
        onAbort();
        return;
      }

      // Tab nests the Markdown list items the selection touches; anywhere else
      // the key keeps its native focus move. Shift+Tab moves them back out one
      // level. The menus above have already taken their keys.
      if (e.key === "Tab" && !isComposing && !extensionUiOpen && !e.ctrlKey && !e.metaKey && !e.altKey) {
        const ta = e.currentTarget;
        const indentEdit = getMarkdownListIndentEdit(
          ta.value,
          ta.selectionStart,
          ta.selectionEnd,
          e.shiftKey ? "outdent" : "indent",
        );
        if (indentEdit) {
          e.preventDefault();
          replaceTextareaRange(ta, indentEdit.start, indentEdit.end, indentEdit.text);
          ta.setSelectionRange(indentEdit.selectionStart, indentEdit.selectionEnd);
          scrollTextareaCaretIntoView(ta);
        }
      }

      if (sendShortcut) {
        e.preventDefault();
        // Recalling-to-edit: Enter = put back at the original queue position (same
        // as the "requeue" button, order unchanged) —
        // while streaming this still takes handleSend's recall branch instead of
        // appending the text as a new follow-up.
        if (recalledRef.current) {
          void handleSend();
        } else if (isStreaming && (onSteer || onFollowUp)) {
          // Default Enter queues as a follow-up (the non-destructive action).
          // With an empty input, a second Enter promotes the first queued
          // follow-up to a steer (delivered at the next turn boundary instead
          // of waiting for the run to end) — so "Enter to queue, Enter again
          // to insert". Alt/Option+Enter is the exact inverse: with typed text
          // it steers immediately (interrupt), degrading to the other mode
          // when that capability is missing. An empty input has no queueable
          // text to invert, so both keys promote the queue to a steer.
          if (valueRef.current.trim()) {
            const wants = e.altKey ? "steer" : "followup";
            const fallback = e.altKey ? "followup" : "steer";
            sendQueued((wants === "steer" ? onSteer : onFollowUp) ? wants : fallback);
          } else {
            sendQueued("steer");
          }
        } else {
          handleSend();
        }
      }
    },
    [isMobile, enterSendMode, isStreaming, onSteer, onFollowUp, onAbort, onScrollTranscript, extensionUiOpen, extensionUiWaiting, stopConfirmDouble, argumentCompletions, argumentCompletionIndex, applyArgumentCompletion, onGetArgumentCompletions, slashCommands, invalidateArgumentCompletion, closeSlashMenu, closeAtMenu, slashMenuOpen, slashQuery, displayedSlashCommands, slashActiveIndex, applySlashCommand, sendQueued, handleSend, getNextSlashIndex, atMenuOpen, atQuery, atMatches, atActiveIndex, applyAtCompletion, historyMenuOpen, inputHistory, historyActiveIndex, applyHistoryInput, applyHistoryNav, navigateRecalled, handleRecallOne, queuedMessages, value, aiInputPalette, setAtActiveIndex, setSlashActiveIndex]
  );

  // onInput only measures height (upstream semantics) — never reuse resizeTextarea
  // here: it contains the uncontrolled value-write sync, and an input event where
  // state lags the DOM would wipe the characters the user just typed (losing
  // React onChange with them).
  const handleInput = useCallback(() => {
    pendingPasteRef.current = null;
    const ta = textareaRef.current;
    if (!ta) return;
    autoGrowTextarea(ta);
  }, []);

  const handlePaste = useCallback((e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const items = Array.from(e.clipboardData?.items ?? []);
    const files = items
      .filter((item) => item.kind === "file")
      .map((item) => item.getAsFile())
      .filter((f): f is File => f !== null);
    const imageFiles = files.filter((file) => file.type.startsWith("image/"));
    const otherFiles = files.filter((file) => !file.type.startsWith("image/"));
    if (!compact && (imageFiles.length > 0 || (otherFiles.length > 0 && onAttachFiles))) {
      e.preventDefault();
      if (imageFiles.length > 0) processImageFiles(imageFiles);
      if (otherFiles.length > 0) onAttachFiles?.(otherFiles);
      return;
    }

    const html = e.clipboardData.getData("text/html");
    const text = e.clipboardData.getData("text/plain");
    if (text) {
      // A dictation tool that pastes and then restores the clipboard can write
      // it during this event; Chrome then drops its own insertion (#1513). When
      // no input followed the paste, insert the text the event delivered.
      const ta = e.currentTarget;
      const native = e.nativeEvent;
      const start = ta.selectionStart;
      const end = ta.selectionEnd;
      const paste = {};
      pendingPasteRef.current = paste;
      setTimeout(() => {
        if (pendingPasteRef.current !== paste) return;
        pendingPasteRef.current = null;
        if (!native.defaultPrevented && ta.isConnected) replaceTextareaRange(ta, start, end, text);
      }, 0);
    }
    if (!html || !text) return;
    const document = new DOMParser().parseFromString(html, "text/html");
    const links = Array.from(document.querySelectorAll("a[href]"), (link) => {
      const label = link.textContent ?? "";
      const range = document.createRange();
      range.setStart(document.body, 0);
      range.setEndBefore(link);
      return {
        label,
        href: link.getAttribute("href")?.trim() ?? "",
        occurrence: label ? range.toString().split(label).length - 1 : 0,
      };
    });
    const markdown = replaceLinksWithMarkdown(text, links);
    if (markdown === null) return;

    const ta = e.currentTarget;
    const start = ta.selectionStart;
    const nextValue = ta.value.slice(0, start) + markdown + ta.value.slice(ta.selectionEnd);
    e.preventDefault();
    valueRef.current = nextValue;
    setValue(nextValue);
    setHistoryMenuOpen(false);
    updateAtQuery(nextValue, start + markdown.length);
    requestAnimationFrame(() => {
      ta.focus();
      ta.setSelectionRange(start + markdown.length, start + markdown.length);
      scrollTextareaCaretIntoView(ta);
    });
  }, [compact, processImageFiles, onAttachFiles, updateAtQuery]);

  useEffect(() => {
    if (slashQuery === null) {
      slashCommandsRequestedRef.current = false;
      return;
    }
    if (!slashCommandsRequestedRef.current && onLoadSlashCommands) {
      slashCommandsRequestedRef.current = true;
      Promise.resolve(onLoadSlashCommands()).catch(() => {
        slashCommandsRequestedRef.current = false;
      });
    }
  }, [slashQuery, onLoadSlashCommands]);

  // Lazy-load skill dormancy (disable-model-invocation) each time the slash
  // palette opens, so toggles made in the skills panel are reflected on the
  // next open. Failures degrade silently to the unannotated palette.
  useEffect(() => {
    if (!slashTokenOpen || !cwd) return;
    const requestCwd = cwd;
    let cancelled = false;
    setSkillDormancyState({ cwd: requestCwd, values: {} });
    fetch(apiUrl("/api/skills"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: requestCwd }),
    })
      .then((res) => {
        if (!res.ok) throw new Error(`skills fetch failed: ${res.status}`);
        return res.json() as Promise<Partial<SkillsResponse>>;
      })
      .then((data) => {
        if (cancelled) return;
        const dormancy: Record<string, boolean> = {};
        for (const skill of data.skills ?? []) dormancy[skill.name] = skill.disableModelInvocation;
        setSkillDormancyState({ cwd: requestCwd, values: dormancy });
      })
      .catch(() => {
        if (!cancelled) setSkillDormancyState({ cwd: requestCwd, values: {} });
      });
    return () => {
      cancelled = true;
    };
  }, [slashTokenOpen, cwd]);

  useEffect(() => {
    slashItemRefs.current.length = displayedSlashCommands.length;
  }, [displayedSlashCommands.length]);

  useEffect(() => {
    if (!slashMenuOpen || extensionUiOpen) return;
    slashItemRefs.current[slashActiveIndex]?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [slashActiveIndex, slashMenuOpen, extensionUiOpen]);

  // extensionUiOpen too: the menu mounts again once an extension's dialog closes.
  useLayoutEffect(() => {
    if (!slashMenuOpen || slashQuery === null || extensionUiOpen) {
      setSlashMenuMaxHeight(null);
      return;
    }
    const menu = slashMenuRef.current;
    if (!menu) return;
    return subscribeUpwardMenuMaxHeight(menu, (nextHeight) => {
      setSlashMenuMaxHeight((current) => current === nextHeight ? current : nextHeight);
    });
  }, [slashMenuOpen, slashQuery, extensionUiOpen]);

  useLayoutEffect(() => {
    if (!atMenuOpen || atQuery === null || extensionUiOpen) {
      setAtMenuMaxHeight(null);
      return;
    }
    const menu = atMenuRef.current;
    if (!menu) return;
    return subscribeUpwardMenuMaxHeight(menu, (nextHeight) => {
      setAtMenuMaxHeight((current) => current === nextHeight ? current : nextHeight);
    });
  }, [atMenuOpen, atQuery, extensionUiOpen]);

  // Build model options: prefer modelList (has provider info), fallback to modelNames
  const modelOptions: ModelSelectorOption[] = modelSelectorOptionsFromCatalog(modelList, modelNames, model?.provider ?? "unknown");
  const filteredModelOptions = filterModelOptions(modelOptions, modelFilter);

  // Group options by provider, preserving insertion order
  const modelsByProvider: { provider: string; options: ModelOption[] }[] = [];
  for (const opt of filteredModelOptions) {
    const group = modelsByProvider.find((g) => g.provider === opt.provider);
    if (group) group.options.push(opt);
    else modelsByProvider.push({ provider: opt.provider, options: [opt] });
  }

  // Ambiguity guard: when a model with the same name appears in multiple provider
  // groups (e.g. opencode-go and opencode-go-2 both listing ox-alpha-free), the
  // adjacent groups' option labels are identical and easy to mis-click — and since
  // set_model matches provider+id exactly, a mis-click silently switches to another
  // provider. Append the provider in small text after such duplicate names.
  // Computed from the full list (not the filtered result) so the annotation does
  // not flicker while typing a filter.

  // Decide whether providers should be auto-collapsed: when there are more
  // than 2 providers and the (unfiltered) model list has more than 6 entries.
  // The provider holding the active model stays expanded so the user can see
  // what is currently selected. Computed from the full option list so that
  // typing a filter doesn't flip the trigger mid-session.
  const fullProviderCount = (() => {
    const seen = new Set<string>();
    for (const opt of modelOptions) seen.add(opt.provider);
    return seen.size;
  })();
  const autoCollapseProviders = fullProviderCount > 2 && modelOptions.length > 6;

  // (Re)initialize the per-provider collapse state when the dropdown opens
  // (or when it was never initialized). Reset to defaults so the toggle is
  // deterministic each time the panel is opened.
  useEffect(() => {
    if (!modelDropdownOpen) {
      collapsedProvidersInitializedRef.current = false;
      return;
    }
    if (collapsedProvidersInitializedRef.current) return;
    if (autoCollapseProviders) {
      const activeProvider = model?.provider ?? null;
      const next: Record<string, boolean> = {};
      for (const g of modelsByProvider) next[g.provider] = g.provider !== activeProvider;
      setCollapsedProviders(next);
    } else {
      setCollapsedProviders({});
    }
    collapsedProvidersInitializedRef.current = true;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [modelDropdownOpen, autoCollapseProviders]);

  const compactSavedTokens = compactResult
    ? Math.max(0, compactResult.tokensBefore - compactResult.estimatedTokensAfter)
    : 0;
  const compactResultText = compactResult
    ? `${compactResult.reason && compactResult.reason !== "manual" ? `${compactResult.reason[0].toUpperCase()}${compactResult.reason.slice(1)} ` : t("chat.compacted")} ${formatTokenCount(compactResult.tokensBefore)} -> ${formatTokenCount(compactResult.estimatedTokensAfter)} tokens (${t("chat.tokensSaved", { saved: formatTokenCount(compactSavedTokens) })})`
    : null;
  const thinkingDisplayLabel = thinkingLevelDisplayLabel(thinkingLevel, thinkingLevelMap);
  const rawToolPresetLabel = Object.entries(TOOL_PRESET_MAP).find(([, v]) => v === (toolPreset ?? "configured"))?.[0] ?? "configured";
  const toolPresetLabel = rawToolPresetLabel === "chat-only" ? t("chat.chatOnly") : rawToolPresetLabel;

  // Close dropdowns on outside click
  useEffect(() => {
    const handler = (e: MouseEvent) => {
      if (toolDropdownRef.current && !toolDropdownRef.current.contains(e.target as Node)) {
        setToolDropdownOpen(false);
      }
      if (historyMenuRef.current && !historyMenuRef.current.contains(e.target as Node) && !textareaRef.current?.contains(e.target as Node)) {
        setHistoryMenuOpen(false);
      }
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, []);

  // Companion to upstream #743: collapse the hover dropdowns when a new streaming turn starts, so an expanded state cannot leak across turns
  useEffect(() => {
    if (!isStreaming) return;
    setToolDropdownOpen(false);
  }, [isStreaming]);

  // ── composerTools slot narrow-window overflow (per-item) ──
  // The control row's flex children keep their natural width (no shrinking),
  // so a narrow window shows up as the row overflowing (scrollWidth >
  // clientWidth). The composer column itself is width-capped
  // (--chat-content-max-width, 820px), so "make the window big enough" does
  // not always widen the row — an all-or-nothing fold could therefore never
  // unfold again. Instead the check hides ONE extension item at a time from
  // the tail until the row fits, and reveals hidden items one by one whenever
  // the freed spacer covers the next one's width (+8px hysteresis, so dragging
  // at the exact boundary cannot flicker). The vertical "⋮ more" button
  // (second from the right, just left of the minimize BottomModeBar) appears
  // only while items are hidden and its popup lists exactly those items (the
  // inline-visible ones are mirrored away). React never unmounts items —
  // their state and subscriptions survive a hide/show cycle. ResizeObserver
  // drives everything (no timers): any size change of the row / its arms /
  // the slot wrapper re-runs the check, which iterates to a stable split.
  const [extHiddenCount, setExtHiddenCount] = useState(0);
  const [extMoreOpen, setExtMoreOpen] = useState(false);
  const extHiddenCountRef = useRef(0);
  const extItemWidthsRef = useRef(new WeakMap<HTMLElement, number>());
  // Exactly the items the fold check itself has hidden (extension-owned
  // hidden nodes like a queue-keeper's <input type=file> stay out of this set,
  // so the popup only ever lists what the fold actually folded).
  const extFoldedElsRef = useRef(new Set<HTMLElement>());
  const controlsRowRef = useRef<HTMLDivElement | null>(null);
  const controlsLeftRef = useRef<HTMLDivElement | null>(null);
  const controlsSpacerRef = useRef<HTMLDivElement | null>(null);
  const controlsRightRef = useRef<HTMLDivElement | null>(null);
  const extToolsWrapRef = useRef<HTMLDivElement | null>(null);
  const extMoreRef = useRef<HTMLDivElement | null>(null);
  const extPopupListRef = useRef<HTMLDivElement | null>(null);
  const extFoldRoRef = useRef<ResizeObserver | null>(null);
  // Inline display each item had before the fold hid it. Reveal must restore
  // THAT value, not "": writing "" strips the declaration React put there
  // (extension buttons carry display:flex inline), React's diff never re-applies
  // an unchanged style key, and the item silently degrades to display:block
  // (icons park at the left edge of their cell).
  const extOrigDisplayRef = useRef(new Map<HTMLElement, string>());
  // ⋮ popup rows: same save/restore contract as the inline fold (see below).
  const popupOrigDisplayRef = useRef(new WeakMap<HTMLElement, string>());
  const checkExtFold = useCallback(() => {
    const row = controlsRowRef.current;
    const wrap = extToolsWrapRef.current;
    if (!row || !wrap) return;
    const kids = Array.from(wrap.children) as HTMLElement[];
    if (kids.length === 0) {
      if (extHiddenCountRef.current !== 0) {
        extHiddenCountRef.current = 0;
        setExtHiddenCount(0);
        setExtMoreOpen(false);
      }
      return;
    }
    const widths = extItemWidthsRef.current;
    const GAP = 2;   // wrapper gap between items
    const SLACK = 2; // hysteresis: guards the show branch against sub-pixel scrollWidth rounding — an item is only revealed with this much spare room left, so a reveal can never land in overflow and oscillate
    // Hidden children report width 0, so remember the last measured width of each.
    for (const el of kids) {
      const w = el.offsetWidth;
      if (w > 0) widths.set(el, w);
    }
    const widthOf = (el: HTMLElement) => widths.get(el) ?? el.offsetWidth;
    // Skip zero-width children (hidden file inputs, empty spans — some
    // extensions mount them): they must never be revealed (revealing a
    // zero-width item that turns out to occupy space would make the
    // hide/show check oscillate) and never count as "folded".
    const items = kids.filter((el) => el.style.display !== "none" || widthOf(el) > 0);
    const folded = extFoldedElsRef.current;
    // Iterate to a stable split (each pass hides or shows exactly one item).
    for (let guard = items.length + 1; guard > 0; guard--) {
      if (row.scrollWidth > row.clientWidth) {
        const lastVisible = [...items].reverse().find((el) => el.style.display !== "none" && widthOf(el) > 0);
        if (!lastVisible) break; // core controls alone overflow — nothing left to give
        extOrigDisplayRef.current.set(lastVisible, lastVisible.style.display || "");
        lastVisible.style.display = "none";
        extFoldedElsRef.current.add(lastVisible);
        continue;
      }
      const spacer = controlsSpacerRef.current;
      const firstHidden = items.find((el) => el.style.display === "none" && widthOf(el) > 0);
      if (!spacer || !firstHidden) break; // nothing hidden (or no spacer yet): done
      // Revealing the LAST folded item also dismisses the ⋮ button, handing
      // its 32px (+gap) back to the row — take that into account, otherwise a
      // set that fits unfolded could stay stuck one item short forever.
      const need = widthOf(firstHidden) + GAP + SLACK - (folded.size === 1 ? 34 : 0);
      if (spacer.offsetWidth >= need) {
        const orig = extOrigDisplayRef.current.get(firstHidden);
        firstHidden.style.display = orig ?? "";
        extOrigDisplayRef.current.delete(firstHidden);
        extFoldedElsRef.current.delete(firstHidden);
        continue;
      }
      break;
    }
    // Drop elements whose extension went away while folded.
    for (const el of [...folded]) {
      if (!wrap.contains(el)) { folded.delete(el); extOrigDisplayRef.current.delete(el); }
    }
    const hidden = folded.size;
    if (hidden !== extHiddenCountRef.current) {
      extHiddenCountRef.current = hidden;
      setExtHiddenCount(hidden);
      if (hidden === 0) setExtMoreOpen(false);
    }
  }, []);
  const ensureExtFoldObserver = useCallback(() => {
    if (typeof ResizeObserver === "undefined") { checkExtFold(); return; }
    if (!extFoldRoRef.current) extFoldRoRef.current = new ResizeObserver(() => checkExtFold());
    const ro = extFoldRoRef.current;
    ro.disconnect();
    for (const el of [controlsRowRef.current, controlsLeftRef.current, controlsSpacerRef.current, controlsRightRef.current, extToolsWrapRef.current]) {
      if (el) ro.observe(el);
    }
    checkExtFold();
  }, [checkExtFold]);
  // Callback refs (not plain refs): the row unmounts/remounts with bottom mode
  // and mobile flips, so the observer must re-attach to each new element.
  const attachControlsRow = useCallback((el: HTMLDivElement | null) => { controlsRowRef.current = el; if (el) ensureExtFoldObserver(); }, [ensureExtFoldObserver]);
  const attachControlsLeft = useCallback((el: HTMLDivElement | null) => { controlsLeftRef.current = el; if (el) ensureExtFoldObserver(); }, [ensureExtFoldObserver]);
  const attachControlsSpacer = useCallback((el: HTMLDivElement | null) => { controlsSpacerRef.current = el; if (el) ensureExtFoldObserver(); }, [ensureExtFoldObserver]);
  const attachControlsRight = useCallback((el: HTMLDivElement | null) => { controlsRightRef.current = el; if (el) ensureExtFoldObserver(); }, [ensureExtFoldObserver]);
  const attachExtToolsWrap = useCallback((el: HTMLDivElement | null) => { extToolsWrapRef.current = el; if (el) ensureExtFoldObserver(); }, [ensureExtFoldObserver]);
  // The ⋮ popup lists exactly the items the fold check has hidden (see
  // extFoldedElsRef — extension-owned hidden nodes are never listed). Runs
  // pre-paint (layout effect) and re-syncs while open when the split shifts
  // (window resized with the popup up).
  useLayoutEffect(() => {
    const popup = extPopupListRef.current;
    if (!popup) return;
    const inlineKids = extToolsWrapRef.current ? Array.from(extToolsWrapRef.current.children) : [];
    const folded = extFoldedElsRef.current;
    (Array.from(popup.children) as HTMLElement[]).forEach((el, i) => {
      const twin = inlineKids[i];
      const foldedNow = twin instanceof HTMLElement && folded.has(twin);
      // Same contract as the inline fold above: remember the display React gave
      // the row and restore it on reveal — never overwrite it with "".
      if (!popupOrigDisplayRef.current.has(el)) popupOrigDisplayRef.current.set(el, el.style.display || "");
      const orig = popupOrigDisplayRef.current.get(el) ?? "";
      (el as HTMLElement).style.display = foldedNow ? "none" : orig;
    });
  }, [extMoreOpen, extHiddenCount]);
  // The ⋮ popup closes on any outside mousedown (same pattern as the thinking /
  // tool-preset dropdowns; the trigger button lives inside extMoreRef so its
  // own toggle click is not swallowed).
  useEffect(() => {
    if (!extMoreOpen) return;
    const handler = (e: MouseEvent) => {
      if (extMoreRef.current && !extMoreRef.current.contains(e.target as Node)) setExtMoreOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [extMoreOpen]);
  useEffect(() => () => { extFoldRoRef.current?.disconnect(); }, []);

  // Upstream #1131: set in the commit that swaps Stop for Compact, before any
  // click can reach it — a second click of a double click on Stop must not land
  // on Compact and wipe the session context.
  const runEndedAtRef = useRef(Number.NEGATIVE_INFINITY);
  useLayoutEffect(() => {
    if (!isStreaming) return;
    return () => { runEndedAtRef.current = performance.now(); };
  }, [isStreaming]);
  const isStrayClick = (e: React.MouseEvent) => isRunEndStrayClick(e.detail, performance.now() - runEndedAtRef.current);

  // (Upstream also closes its mobile controls menu here; this fork's mobile
  // composer v4 ＋ panel replaces that UI, so there is nothing to close.)



  return (
    <fieldset
      disabled={builtinCommandPending}
      aria-busy={builtinCommandPending}
      className={compact ? undefined : "chat-input-shell"}
      style={{
        position: "relative",
        // Never taller than the chat: a short window shrinks the queue first (#1428).
        ...(compact ? { flexShrink: 0 } : { display: "flex", flexDirection: "column", minHeight: 0 }),        minWidth: 0,
        margin: 0,
        border: 0,
        background: "transparent",
        padding: compact ? 0 : "0 16px 8px",
        // The transcript's right side: its 16px padding, the ChatMinimap's 36px
        // on a desktop, and its scrollbar's gutter, measured by ChatWindow (#1991).
        paddingRight: compact ? 0 : `calc(${isMobile || isCompact || centerColumn ? 16 : 52}px + var(--chat-scrollbar, 0px))`,
        opacity: builtinCommandPending ? 0.5 : 1,
        transition: "opacity 0.15s",
      }}
      onTouchStart={handleTouchStart}
      onTouchMove={handleTouchMove}
      onTouchEnd={handleTouchEnd}
      onTouchCancel={handleTouchEnd}
    >
      {/* Swipe direction hint (mobile) */}
      {swipeHint && (
        <div style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: "calc(100% - 6px)",
          display: "flex",
          justifyContent: "center",
          pointerEvents: "none",
          zIndex: 70,
        }}>
          <div style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            padding: "4px 10px",
            borderRadius: 999,
            background: "color-mix(in srgb, var(--bg-panel) 92%, var(--bg))",
            border: "1px solid var(--border)",
            boxShadow: "0 4px 14px rgba(0,0,0,0.12)",
            fontSize: 11.5,
            color: "var(--text)",
            whiteSpace: "nowrap",
          }}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ transform: swipeHint === "down" ? "rotate(180deg)" : undefined }}>
              <polyline points="6 15 12 9 18 15" />
            </svg>
            {swipeHint === "down" ? t("chat.swipeCollapse") : t("chat.swipeExpand")}
          </div>
        </div>
      )}
      {/* Clear-undo toast (v3 §3.1 + trash): 5s window, single level. Shared by
          large and small screens (desktop keyboard deletes get the same undo).
          Positioned like swipeHint — hovering above the bottom area */}
      {undoSnapshot && (
        <div style={{
          position: "absolute",
          left: 0,
          right: 0,
          bottom: "calc(100% + 8px)",
          display: "flex",
          justifyContent: "center",
          zIndex: 90,
        }}>
          <div style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 10,
            padding: "7px 8px 7px 14px",
            borderRadius: 999,
            background: "color-mix(in srgb, var(--bg-panel) 94%, var(--bg))",
            border: "1px solid var(--border)",
            boxShadow: "0 4px 14px rgba(0,0,0,0.14)",
            fontSize: 12.5,
            color: "var(--text)",
            whiteSpace: "nowrap",
          }}>
            {t("chat.clearedToast")}
            <button
              type="button"
              onClick={undoClear}
              style={{
                padding: "4px 12px",
                background: "none",
                border: "none",
                borderRadius: 999,
                color: "var(--accent)",
                fontWeight: 700,
                fontSize: 12.5,
                cursor: "pointer",
              }}
            >
              {t("chat.undoClear")}
            </button>
          </div>
        </div>
      )}
      {/* Hidden file input. No `capture`: phones still offer the photo library and camera. */}
      {!compact && <input
        ref={fileInputRef}
        type="file"
        accept={onAttachFiles ? undefined : "image/*"}
        multiple
        style={{ display: "none" }}
        onChange={handleFilePick}
      />}
      {/* Hidden camera input (v4: ＋ panel "📷 Camera" — mobile invokes the rear camera directly, capture=environment) */}
      {!compact && <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const files = Array.from(e.target.files ?? []);
          processImageFiles(files);
          e.target.value = "";
        }}
      />}
      {/* Hidden generic-file input (file attachments: PDF/documents etc., backend fileAttachments capability) */}
      {!compact && <input
        ref={anyFileInputRef}
        type="file"
        multiple
        style={{ display: "none" }}
        onChange={(e) => {
          const picked = Array.from(e.target.files ?? []);
          const imgs = picked.filter((f) => f.type.startsWith("image/"));
          const docs = picked.filter((f) => !f.type.startsWith("image/"));
          if (imgs.length) processImageFiles(imgs);
          if (docs.length) {
            if (docFilesToUpload && onAttachFiles) onAttachFiles(docs);
            else void processDocFiles(docs);
          }
          e.target.value = "";
        }}
      />}
      {/* Hidden queue-import input (mobile ⓘ sheet queue "Import": .json → parse → stageImport) */}
      {!compact && <input
        ref={queueImportInputRef}
        type="file"
        accept="application/json,.json"
        style={{ display: "none" }}
        onChange={async (e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file || !onStageImport) return;
          try {
            const entries = parseQueueImport(await file.text());
            if (entries.length) await onStageImport(entries);
          } catch { /* parse failure stays silent — same lenient semantics as the desktop import */ }
        }}
      />}
      <div style={{ ...(compact ? undefined : { display: "flex", flexDirection: "column", minHeight: 0, width: "100%" }), maxWidth: "var(--chat-content-max-width, 820px)", margin: "0 auto" }}>
        {showReconnectNotice && (
          <ModelNoticeBanner tone="warning" title={t("chat.disconnected")} body={t("chat.reconnecting")} />
        )}
        <MissingCwdBanner cwd={missingCwd} onFork={onForkMissingCwd} />
        <ModelErrorBanner error={modelError} />
        <ModelScopeWarningBanner warnings={modelScopeWarnings} />
        {showImageUnsupportedWarning && (() => {
          const entry = modelList?.find((m) => m.provider === model?.provider && m.id === model?.modelId);
          return (
            <ModelNoticeBanner
              tone="warning"
              title={t("chat.imageNotSupportedTitle")}
              body={t("chat.imageNotSupportedBody", { model: entry?.name || model?.modelId || "" })}
              onClose={() => setImageWarningDismissed(true)}
            />
          );
        })()}
        {/* Queue panel: the queue-keeper extension renders the full UI through the
            queuePanel slot (banner/row actions/trash/undo bar/import-export/
            notices). Without a takeover (extension missing/disabled or feature
            off) the upstream-shaped fallback banner renders (count + Recall all +
            read-only rows) — de-forking P3. */}
        {fileNotice && (
          <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 6 }}>
            <span style={{
              display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11,
              color: fileNotice.ok ? "var(--success)" : "var(--danger)", whiteSpace: "nowrap",
            }}>
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
                {fileNotice.ok
                  ? <><polyline points="20 6 9 17 4 12" /></>
                  : <><circle cx="12" cy="12" r="10" /><line x1="12" y1="8" x2="12" y2="12" /><line x1="12" y1="16" x2="12.01" y2="16" /></>}
              </svg>
              {fileNotice.text}
            </span>
          </div>
        )}
        {/* Double-press stop confirm (Settings > Chat): the window is open, the
            next press of the stop key stops the run; any other key or the 2s
            window closing dismisses it. */}
        {stopConfirmArmed && (
          <div style={{ display: "flex", justifyContent: "flex-end", marginBottom: 6 }}>
            <span style={{
              display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11,
              color: "var(--danger)", whiteSpace: "nowrap",
            }}>
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" style={{ flexShrink: 0 }}>
                <rect x="1.5" y="1.5" width="7" height="7" rx="1.5" fill="currentColor" />
              </svg>
              {t("chat.stopConfirmHint")}
            </span>
          </div>
        )}
        {/* Task list (read-only mirror of the agent working plan; same zone as
            queuePanel, empty lists render nothing;
            bottomMode expanded-state visibility — when collapsed it hides together
            with the queue instead of occupying space alone) */}
        {effectiveBottomMode === "full" && tasks && tasks.length > 0 && <TaskListPanel tasks={tasks} />}
        {/* The queue panel renders only in the expanded bottomMode (queueHidden/
            minimal hides it together with the extension panel, consistent with the
            core bottomMode tri-state semantics — plan §4-④ kept in core). The outer
            ref container carries the v4 queue pulse animation
            (queue-banner-pulse, globals.css). */}
        <div ref={queueBannerRef}>
        {effectiveBottomMode === "full" && <ExtSlot name="queuePanel" extra={queuePanelExtra} />}
        {!extOwnsQueuePanel && effectiveBottomMode === "full" && (queueCount > 0 || trashCount > 0) && (
          <div style={{
            position: "relative",
            display: "flex",
            flexDirection: "column",
            minHeight: 72, // the header and one whole row
            marginBottom: 8,
            border: "1px solid var(--border)",
            borderRadius: 6,
            background: "var(--bg-panel)",
            padding: "5px 0",
          }}>
            <div style={{
              display: "flex",
              alignItems: "center",
              justifyContent: "space-between",
              gap: 8,
              padding: "2px 8px 4px 10px",
            }}>
              <span style={{
                fontSize: 10,
                fontFamily: "var(--font-mono)",
                color: "var(--text-dim)",
                textTransform: "uppercase",
                letterSpacing: 0.4,
              }}>
                {t("chat.queued", { count: String(queueCount) })}
              </span>
              {onRecallQueue && (
                <button
                  onClick={onRecallQueue}
                  title={t("chat.recallTitle")}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 6,
                    padding: "4px 12px",
                    fontSize: 12,
                    color: "var(--text)",
                    background: "transparent",
                    border: "1px solid var(--border)",
                    borderRadius: 7,
                    cursor: "pointer",
                    whiteSpace: "nowrap",
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = "var(--bg-hover)";
                    e.currentTarget.style.borderColor = "color-mix(in srgb, var(--accent) 45%, var(--border))";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = "transparent";
                    e.currentTarget.style.borderColor = "var(--border)";
                  }}
                >
                  {/* Pencil (square-pen) = move back to the input box for editing (same icon as the queue-keeper extension) */}
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7" />
                    <path d="M18.375 2.625a1 1 0 0 1 3 3l-9.013 9.014a2 2 0 0 1-.853.505l-2.873.84a.5.5 0 0 1-.62-.62l.84-2.873a2 2 0 0 1 .506-.852z" />
                  </svg>
                  {t("chat.recall")}
                </button>
              )}
            </div>
            {/* Only the rows scroll: a long queue must not push the input and its buttons off screen (#1428). */}
            <div style={{
              maxHeight: "min(180px, calc(var(--app-viewport-height, 100dvh) * 0.25))",
              overflowY: "auto",
              overscrollBehavior: "contain",
            }}>
              {queuedMessages?.steering.map((text, i) => (
                <FallbackQueueRow key={`steer-${i}`} kind="steer" text={text}
                  hasImages={Boolean(queuedMessages?.steeringHasImages?.[i])} />
              ))}
              {queuedMessages?.followUp.map((text, i) => (
                <FallbackQueueRow key={`followup-${i}`} kind="follow-up" text={text}
                  hasImages={Boolean(queuedMessages?.followUpHasImages?.[i])} />
              ))}
            </div>
          </div>
        )}
        </div>
        {/* Retry banner */}
        {retryInfo && (
          <div style={{
            marginBottom: 8, padding: "5px 10px",
            background: "rgba(234,179,8,0.08)", border: "1px solid rgba(234,179,8,0.25)",
            borderRadius: 6, fontSize: 12, color: "rgba(180,130,0,0.9)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <path d="M3 12a9 9 0 1 0 9-9 9.75 9.75 0 0 0-6.74 2.74L3 8" />
              <path d="M3 3v5h5" />
            </svg>
             {t("chat.retrying", { attempt: retryInfo.attempt, max: retryInfo.maxAttempts })}{retryInfo.errorMessage && <span style={{ opacity: 0.7, marginLeft: 4 }}>— {retryInfo.errorMessage}</span>}
          </div>
        )}
        {compactResultText && (
          <div style={{
            marginBottom: 8, padding: "5px 10px",
            background: "rgba(16,185,129,0.08)", border: "1px solid rgba(16,185,129,0.24)",
            borderRadius: 6, fontSize: 12, color: "rgba(5,150,105,0.95)",
            display: "flex", alignItems: "center", gap: 6,
          }}>
            <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <polyline points="20 6 9 17 4 12" />
            </svg>
            {compactResultText}
          </div>
        )}
        {compactError && (
          <div
            role="alert"
            style={{
              display: "flex",
              alignItems: "flex-start",
              gap: 6,
              marginBottom: 8,
              padding: onDismissCompactError ? "3px 3px 3px 10px" : "7px 10px",
              background: "rgba(239,68,68,0.07)",
              border: "1px solid rgba(239,68,68,0.3)",
              borderRadius: 6,
              color: "var(--danger)",
              fontFamily: "var(--font-mono)",
              fontSize: 12,
              lineHeight: 1.5,
            }}
          >
            <span style={{ minWidth: 0, flex: 1, padding: onDismissCompactError ? "4px 0" : 0, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{compactError}</span>
            {onDismissCompactError && <DismissButton onClick={onDismissCompactError} title={t("chat.dismissCompactError")} />}
          </div>
        )}
        {/* Image previews */}
        {attachedImages.length > 0 && (
          <div style={{ display: "flex", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
            {attachedImages.map((img, i) => (
              <div
                key={i}
                data-ctx-surface="composer-image"
                style={{ position: "relative", flexShrink: 0 }}
                onContextMenu={(event) => { attachmentTarget.current = { kind: "image", index: i, element: event.currentTarget }; attachmentTrigger.onContextMenu(event); }}
                onPointerDown={(event) => { attachmentTarget.current = { kind: "image", index: i, element: event.currentTarget }; attachmentTrigger.onPointerDown(event); }}
                onPointerMove={attachmentTrigger.onPointerMove}
                onPointerUp={attachmentTrigger.onPointerUp}
                onPointerCancel={attachmentTrigger.onPointerCancel}
              >
                {/* v4 12th review: click the thumbnail to preview (reusing the same
                    ImagePreview as message images) — src passes a stable
                    data URL: the blob previewUrl gets revoked by revokeImagePreview
                    (attachment removal/send-clear) and would break inside the
                    file-editor extension's floating viewer (the image tab mechanism
                    is gone; see the image-preview unify plan) */}
                <ImagePreview src={`data:${img.mimeType};base64,${img.data}`} style={{ borderRadius: 6 }}>
                  {/* eslint-disable-next-line @next/next/no-img-element */}
                  <img
                    src={img.previewUrl}
                    alt=""
                    style={{ width: 56, height: 56, objectFit: "cover", borderRadius: 6, border: "1px solid var(--border)", display: "block" }}
                  />
                </ImagePreview>
                <button
                  type="button"
                  onClick={() => removeImage(i)}
                  style={{
                    position: "absolute", top: -4, right: -4,
                    width: 16, height: 16, borderRadius: "50%",
                    background: "var(--bg-panel)", border: "1px solid var(--border)",
                    display: "flex", alignItems: "center", justifyContent: "center",
                    cursor: "pointer", padding: 0, color: "var(--text-muted)",
                  }}
                >
                  <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                    <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        )}
        {attachedFiles.length > 0 && (
          <div style={{ display: "flex", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
            {attachedFiles.map((f, i) => (
              <div
                key={`${f.filename}-${i}`}
                data-ctx-surface="composer-file"
                style={{
                  display: "flex", alignItems: "center", gap: 5,
                  padding: "5px 9px", borderRadius: 6,
                  background: "var(--bg-hover)", border: "1px solid var(--border)",
                  fontSize: 11, color: "var(--text)", maxWidth: 220,
                }}
                onContextMenu={(event) => { attachmentTarget.current = { kind: "file", index: i, element: event.currentTarget }; attachmentTrigger.onContextMenu(event); }}
                onPointerDown={(event) => { attachmentTarget.current = { kind: "file", index: i, element: event.currentTarget }; attachmentTrigger.onPointerDown(event); }}
                onPointerMove={attachmentTrigger.onPointerMove}
                onPointerUp={attachmentTrigger.onPointerUp}
                onPointerCancel={attachmentTrigger.onPointerCancel}
              >
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  📎 {f.filename}
                </span>
                <button
                  onClick={() => removeAttachedFile(i)}
                  style={{ background: "none", border: "none", cursor: "pointer", padding: 0, color: "var(--text-muted)", display: "flex" }}
                >
                  <svg width="8" height="8" viewBox="0 0 8 8" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round">
                    <line x1="1" y1="1" x2="7" y2="7" /><line x1="7" y1="1" x2="1" y2="7" />
                  </svg>
                </button>
              </div>
            ))}
          </div>
        )}
        {attachmentMenu.element}

        {/* Main input */}
        <div style={{ position: "relative", minWidth: 0 }}>
          {historyMenuOpen && !extensionUiOpen && inputHistory.length > 0 && (
            <div
              ref={historyMenuRef}
              data-input-overlay="1"
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: "calc(100% + 8px)",
                zIndex: 120,
                background: "var(--bg)",
                border: "1px solid var(--border)",
                borderRadius: 8,
                boxShadow: "0 -6px 20px rgba(0,0,0,0.12)",
                overflow: "hidden",
                maxHeight: "min(44vh, 360px)",
              }}
            >
              <div
                title={t("chat.inputHistory")}
                style={{
                  height: 30,
                  padding: "0 10px",
                  borderBottom: "1px solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  color: "var(--text-dim)",
                }}
              >
                <svg
                  width="14"
                  height="14"
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth="1.8"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  aria-hidden="true"
                >
                  <path d="M3 12a9 9 0 1 0 3-6.7" />
                  <path d="M3 4v5h5" />
                  <path d="M12 7v5l3 2" />
                </svg>
              </div>
              <div style={{ maxHeight: "calc(min(44vh, 360px) - 31px)", overflowY: "auto", padding: 4 }}>
                {inputHistory.map((item, index) => {
                  const active = index === historyActiveIndex;
                  return (
                    <button
                      key={`${index}:${item}`}
                      ref={(node) => {
                        historyItemRefs.current[index] = node;
                      }}
                      type="button"
                      onMouseDown={(e) => {
                        e.preventDefault();
                        applyHistoryInput(item);
                      }}
                      onMouseEnter={() => setHistoryActiveIndex(index)}
                      style={{
                        width: "100%",
                        display: "flex",
                        alignItems: "flex-start",
                        gap: 8,
                        padding: "7px 8px",
                        border: "none",
                        borderRadius: 6,
                        background: active ? "var(--bg-selected)" : "none",
                        color: "var(--text)",
                        cursor: "pointer",
                        textAlign: "left",
                        fontSize: 12.5,
                        lineHeight: 1.45,
                      }}
                    >
                      <span style={{ flexShrink: 0, fontFamily: "var(--font-mono)", fontSize: 11, color: "var(--text-dim)", paddingTop: 1 }}>
                        {index + 1}
                      </span>
                      <span style={{ minWidth: 0, display: "-webkit-box", WebkitBoxOrient: "vertical", WebkitLineClamp: 2, overflow: "hidden", overflowWrap: "anywhere", unicodeBidi: "plaintext", textAlign: "start" }}>
                        {item}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
          )}
          {argumentCompletionVisible && !extensionUiOpen && (
            <div ref={argumentCompletionMenuRef} role="listbox" aria-label={t("chat.slashCommands", { label: slashCommandCountLabel })} data-input-overlay="1" style={{ ...paletteShellStyle(argumentCompletionMaxHeight === null ? "min(48vh, 360px)" : `min(48vh, 360px, ${argumentCompletionMaxHeight}px)`), zIndex: 121 }}>
              <div style={paletteHeaderStyle()}>
                <span>{t("chat.slashCommands", { label: argumentCompletions.length === 1 ? t("chat.match") : t("chat.matches", { count: argumentCompletions.length }) })}</span>
                <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
              </div>
              <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: 8, display: "flex", flexDirection: "column", gap: 6 }}>
                {argumentCompletions.map((item, index) => (
                  <button key={`${item.value}:${index}`} ref={(node) => { argumentCompletionItemRefs.current[index] = node; }} type="button" role="option" aria-selected={index === argumentCompletionIndex}
                    onMouseDown={(event) => { event.preventDefault(); applyArgumentCompletion(item); }}
                    onMouseEnter={() => setArgumentCompletionIndex(index)}
                    style={paletteCardStyle(index === argumentCompletionIndex)}>
                    <span style={{ fontSize: 13, overflowWrap: "anywhere", wordBreak: "break-word" }}>{item.label}</span>
                    {item.description && <span style={{ color: "var(--text-dim)", fontSize: 11, lineHeight: 1.35 }}>{item.description}</span>}
                  </button>
                ))}
              </div>
            </div>
          )}
          {!aiInputPalette && slashMenuOpen && slashQuery !== null && !extensionUiOpen && (
            <div
              ref={slashMenuRef}
              data-input-overlay="1"
              style={{
                position: "absolute",
                left: 0,
                right: 0,
                bottom: "calc(100% + 8px)",
                zIndex: 120,
                background: "var(--bg)",
                border: "1px solid var(--border)",
                borderRadius: 8,
                boxShadow: "0 -6px 20px rgba(0,0,0,0.12)",
                overflow: "hidden",
                boxSizing: "border-box",
                display: "flex",
                flexDirection: "column",
                maxHeight: slashMenuMaxHeight === null
                  ? "min(72.8vh, 598px)"
                  : `min(72.8vh, 598px, ${slashMenuMaxHeight}px)`,
              }}
            >
              <div
                style={{
                  padding: "8px 10px",
                  borderBottom: "1px solid var(--border)",
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "space-between",
                  gap: 8,
                  fontSize: 11,
                  color: "var(--text-dim)",
                  flexShrink: 0,
                }}
              >
                 <span>{slashCommandsLoading ? t("chat.loadingCommands") : t("chat.slashCommands", { label: slashCommandCountLabel })}</span>
                 <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
              </div>
              <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: 10 }}>
                {!slashCommandsLoading && filteredSlashCommands.length === 0 ? (
                  <div style={{ padding: "2px 2px 4px", fontSize: 12, color: "var(--text-dim)" }}>
                     {t("chat.noCommands")}
                  </div>
                ) : (
                  groupedSlashCommands.map((group) => (
                    <section key={group.source} style={{ marginBottom: 12 }}>
                      <div
                        style={{
                          position: "sticky",
                          top: -10,
                          zIndex: 1,
                          display: "flex",
                          alignItems: "center",
                          justifyContent: "space-between",
                          gap: 8,
                          padding: "4px 0 6px",
                          background: "var(--bg)",
                          color: "var(--text-dim)",
                          fontSize: 10,
                          fontWeight: 600,
                          textTransform: "uppercase",
                        }}
                      >
                           <span>{t(SLASH_SOURCE_GROUP_LABEL_KEYS[group.source])}</span>
                        <span style={{ fontFamily: "var(--font-mono)", fontWeight: 500 }}>{group.items.length}</span>
                      </div>
                      <div
                        style={{
                          display: "grid",
                          gridTemplateColumns: "repeat(auto-fit, minmax(220px, 1fr))",
                          gap: 8,
                        }}
                      >
                        {group.items.map(({ command, index }) => {
                          const active = index === slashActiveIndex;
                          const dormant = isDormantSkillCommand(command, skillDormancy);
                          return (
                            <button
                              key={`${command.source}:${command.name}`}
                              ref={(node) => {
                                slashItemRefs.current[index] = node;
                              }}
                              type="button"
                              onMouseDown={(e) => {
                                e.preventDefault();
                                applySlashCommand(command);
                              }}
                              onMouseEnter={() => setSlashActiveIndex(index)}
                              style={{
                                width: "100%",
                                minWidth: 0,
                                minHeight: 58,
                                display: "flex",
                                flexDirection: "column",
                                gap: 4,
                                justifyContent: "center",
                                padding: "9px 10px",
                                border: `1px solid ${active ? "var(--accent)" : "var(--border)"}`,
                                borderRadius: 7,
                                background: active ? "var(--bg-selected)" : "var(--bg-panel)",
                                color: "var(--text)",
                                cursor: "pointer",
                                textAlign: "left",
                                boxShadow: active ? "0 0 0 1px color-mix(in srgb, var(--accent) 28%, transparent)" : "none",
                              }}
                            >
                              <span style={{
                                fontSize: 13,
                                fontFamily: "var(--font-mono)",
                                overflowWrap: "anywhere",
                                wordBreak: "break-word",
                                color: dormant ? "var(--text-dim)" : undefined,
                              }}>
                                /{command.name}
                                {dormant && (
                                  <span style={{
                                    marginLeft: 6,
                                    padding: "0 4px",
                                    border: "1px solid var(--border)",
                                    borderRadius: 3,
                                    fontSize: 9,
                                    color: "var(--text-dim)",
                                    whiteSpace: "nowrap",
                                  }}>
                                    {t("chat.dormant")}
                                  </span>
                                )}
                              </span>
                               {command.description && (
                                <span style={{
                                  display: "-webkit-box",
                                  WebkitBoxOrient: "vertical",
                                  WebkitLineClamp: 2,
                                  overflow: "hidden",
                                  fontSize: 11,
                                  lineHeight: 1.35,
                                  color: "var(--text-dim)",
                                }}>
                                   {getSlashDescription(command, t)}
                                </span>
                              )}
                            </button>
                          );
                        })}
                      </div>
                    </section>
                  ))
                )}
              </div>
            </div>
          )}
          {atMenuOpen && atQuery !== null && !extensionUiOpen && (() => {
            // Provisional rows stand in while a listing loads; only a prefix
            // that names a new directory, or nothing at all, waits.
            const indexLoading = atPathQuery !== null
              ? atPathListing === null && !atPathListingFailed && atMatches.length === 0
              : fileIndexLoading && (!fileIndex || fileIndex.cwd !== cwd);
             const matchCountLabel = atMatchCountCapped
               ? t("chat.manyMatches", { count: atMatchCount })
               : atMatchCount === 1 ? t("chat.match") : t("chat.matches", { count: atMatchCount });
            // With a truncated index, local results are provisional — the
            // debounced server search over the full listing replaces them.
            const truncatedHint = atPathQuery === null && fileIndex?.truncated && !serverResultInUse
               ? (atQuery.query ? t("chat.searchingAll") : t("chat.indexTruncated"))
              : "";
            return (
              <div
                data-input-overlay="1"
                ref={atMenuRef}
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: "calc(100% + 8px)",
                  zIndex: 120,
                  background: "var(--bg)",
                  border: "1px solid var(--border)",
                  borderRadius: 8,
                  boxShadow: "0 -6px 20px rgba(0,0,0,0.12)",
                  overflow: "hidden",
                  boxSizing: "border-box",
                  display: "flex",
                  flexDirection: "column",
                  maxHeight: atMenuMaxHeight === null
                    ? "min(48vh, 400px)"
                    : `min(48vh, 400px, ${atMenuMaxHeight}px)`,
                }}
              >
                <div
                  style={{
                    padding: "8px 10px",
                    borderBottom: "1px solid var(--border)",
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 8,
                    fontSize: 11,
                    color: "var(--text-dim)",
                    flexShrink: 0,
                  }}
                >
                  <span>
                    {indexLoading
                       ? t("chat.loadingFiles")
                       : t("chat.files", { label: matchCountLabel, hint: truncatedHint })}
                  </span>
                   <span style={{ fontFamily: "var(--font-mono)" }}>{t("chat.tabEnter")}</span>
                </div>
                <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: 4 }}>
                  {!indexLoading && atMatches.length === 0 ? (
                    <div style={{ padding: "6px 8px", fontSize: 12, color: "var(--text-dim)" }}>
                       {needsServerSearch && !serverResultInUse ? t("chat.searching") : t("chat.noMatchingFiles")}
                    </div>
                  ) : (
                    atMatches.map((entry, index) => {
                      const active = index === atActiveIndex;
                      const name = entry.path.slice(lastPathSeparator(entry.path) + 1) || entry.path;
                      const dirPrefix = entry.path.slice(0, entry.path.length - name.length);
                      const fullPath = entry.isDir ? `${entry.path}/` : entry.path;
                      return (
                        <button
                          key={`${entry.isDir ? "d" : "f"}:${entry.path}`}
                          title={fullPath}
                          aria-label={fullPath}
                          ref={(node) => {
                            atItemRefs.current[index] = node;
                          }}
                          type="button"
                          onMouseDown={(e) => {
                            e.preventDefault();
                            applyAtCompletion(entry);
                          }}
                          onMouseEnter={() => setAtActiveIndex(index)}
                          style={{
                            width: "100%",
                            display: "flex",
                            alignItems: "center",
                            gap: 8,
                            padding: "6px 8px",
                            border: "none",
                            borderRadius: 6,
                            background: active ? "var(--bg-selected)" : "none",
                            color: "var(--text)",
                            cursor: "pointer",
                            textAlign: "left",
                            fontSize: 12.5,
                            fontFamily: "var(--font-mono)",
                          }}
                        >
                          <span style={{ flexShrink: 0, display: "flex", alignItems: "center" }}>
                            {entry.isDir ? <FolderIcon size={14} /> : getFileIcon(name, 14)}
                          </span>
                          <span dir="ltr" style={{ display: "flex", alignItems: "baseline", gap: 8, minWidth: 0, flex: 1, whiteSpace: "nowrap" }}>
                            <span style={{ display: "flex", minWidth: 0, flexShrink: 0, maxWidth: dirPrefix ? "70%" : "100%" }}>
                              <bdi style={{ overflow: "hidden", textOverflow: "ellipsis" }}>{name}</bdi>
                              {entry.isDir && <span style={{ color: "var(--text-dim)" }}>/</span>}
                            </span>
                            {dirPrefix && (
                              <span dir="rtl" style={{ overflow: "hidden", textOverflow: "ellipsis", color: "var(--text-dim)", fontSize: 11.5 }}>
                                <bdi dir="ltr">{dirPrefix}</bdi>
                              </span>
                            )}
                          </span>
                        </button>
                      );
                    })
                  )}
                </div>
              </div>
            );
          })()}
          {effectiveBottomMode !== "minimal" && recalledVisible && recalledRef.current && (
            <div style={{
              display: "flex",
              alignItems: "center",
              gap: 8,
              marginBottom: 6,
              padding: "6px 10px",
              borderRadius: 8,
              fontSize: 12,
              color: "var(--text-muted)",
              background: "color-mix(in srgb, var(--accent) 8%, transparent)",
              border: "1px solid color-mix(in srgb, var(--accent) 30%, var(--border))",
              flexWrap: "wrap",
            }}>
              <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0, color: "var(--accent)" }}>
                <polyline points="1 4 1 10 7 10" />
                <path d="M3.51 15a9 9 0 1 0 2.13-9.36L1 10" />
              </svg>
              <span style={{ minWidth: 0, flex: 1 }}>
                {t("chat.recalledEditing", { pos: String(recalledRef.current.index + 1) })}
              </span>
              <button
                onClick={() => { void handleSend(); refocusInput(); }}
                title={t("chat.recalledRequeue")}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  padding: "3px 10px",
                  borderRadius: 6,
                  border: "1px solid color-mix(in srgb, var(--accent) 50%, var(--border))",
                  background: "var(--accent)",
                  color: "#fff",
                  fontSize: 11.5,
                  fontWeight: 600,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {t("chat.recalledRequeue")}
              </button>
              <button
                onClick={cancelRecall}
                title={t("chat.recalledCancel")}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: 5,
                  padding: "3px 8px",
                  borderRadius: 6,
                  border: "1px solid var(--border)",
                  background: "transparent",
                  color: "var(--text-muted)",
                  fontSize: 11.5,
                  cursor: "pointer",
                  whiteSpace: "nowrap",
                }}
              >
                {t("chat.recalledCancel")}
              </button>
            </div>
          )}
          {effectiveBottomMode === "minimal" ? (
            /* v4 13th review: the minimal folded state = pure handle (same as the
                notch) — a thin bar without a queue, a count-embedded capsule ⎯ N ⎯
                with one; tap expands back to full; the old "N queued" text strip is
                retired.
                Mobile floating: a 44px spacer bar pushed the message flow up and
                exposed a white gap at the shell bottom (user feedback) —
                switch to an absolute overlay that takes no layout space, the flow
                extends to the bottom, and the sides stay fully transparent to touch
                (pointer-events converge onto the handle itself). Desktop keeps its
                in-flow spacer unchanged. */
            isMobile ? (
              <div
                style={{
                  position: "absolute",
                  left: 0,
                  right: 0,
                  bottom: 0,
                  display: "flex",
                  alignItems: "center",
                  justifyContent: "center",
                  minHeight: 44,
                  pointerEvents: "none",
                  zIndex: 5,
                }}
              >
                <div style={{ pointerEvents: "auto", display: "flex", flexDirection: "column", alignItems: "center", gap: 8 }}>
                  {collapseHintVisible && (
                    <div
                      onClick={() => cycleBottomMode()}
                      title={t("chat.restoreBottom")}
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 5,
                        padding: "5px 11px",
                        borderRadius: 999,
                        background: "color-mix(in srgb, var(--bg-panel) 94%, var(--bg))",
                        border: "1px solid var(--border)",
                        boxShadow: "0 4px 14px rgba(0,0,0,0.14)",
                        fontSize: 11.5,
                        color: "var(--text)",
                        whiteSpace: "nowrap",
                        marginBottom: 2,
                        cursor: "pointer",
                      }}
                    >
                      <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round">
                        <polyline points="6 15 12 9 18 15" />
                      </svg>
                      {t("chat.collapsedPullUpHint")}
                    </div>
                  )}
                  <div className="chat-collapse-handle-breathe">
                    <NotchHandle
                      capsule={queueCount > 0}
                      count={queueCount}
                      onClick={() => cycleBottomMode()}
                      title={t("chat.restoreBottom")}
                    />
                  </div>
                </div>
              </div>
            ) : (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "center", minHeight: 44 }}>
                <NotchHandle
                  capsule={queueCount > 0}
                  count={queueCount}
                  onClick={() => cycleBottomMode()}
                  title={t("chat.restoreBottom")}
                  variant={queueCount > 0 ? "bar" : "expand"}
                />
              </div>
            )
          ) : (
          <div
            ref={inputRowRef}
            className={stackedComposer ? undefined : "chat-composer-row"}
            style={{
              position: "relative",
              minWidth: 0,
              display: "flex",
              flexDirection: compact ? "column" : "row",
              flexWrap: compact ? "nowrap" : "wrap",
              gap: 8,
              alignItems: compact ? "stretch" : "center",
              background: "var(--bg)",
              border: compact ? "none" : `1px solid ${bashMode ? "var(--tool-bg)" : isStreaming && (onSteer || onFollowUp)
                ? "rgba(234,179,8,0.4)"
                : "color-mix(in srgb, var(--border) 70%, transparent)"}`,
              borderRadius: compact ? 0 : 14,
              padding: compact ? 0 : isMobile ? "6px 6px 6px 12px" : "10px 10px 10px 14px",
              boxShadow: compact ? "none" : "0 1px 2px rgba(15,23,42,0.04), 0 8px 24px -12px rgba(15,23,42,0.10)",
              transition: "border-color 0.15s, background 0.15s, box-shadow 0.15s",
            } as React.CSSProperties}
          >
          {/* Notch handle (v3 merged into the input row's top edge; gesture area =
              the whole input row). v4: in a non-full mode with a queue it grows into
              a count-embedded mini capsule (⎯ 3 ⎯); tapping still cycles the three
              fold modes — a visible anchor while the queue is hidden. */}
          {isMobile && !foldDisabled && (effectiveBottomMode !== "full" && queueCount > 0 ? (
            <div style={{ position: "absolute", top: 3, left: "50%", transform: "translateX(-50%)", zIndex: 1 }}>
              <NotchHandle capsule count={queueCount} onClick={() => cycleBottomMode()} title={t("chat.restoreBottom")} />
            </div>
          ) : (
            <div style={{ position: "absolute", top: 4, left: "50%", transform: "translateX(-50%)", zIndex: 1 }}>
              <NotchHandle capsule={false} count={0} onClick={() => cycleBottomMode()} title={t(effectiveBottomMode === "full" ? (queueCount > 0 ? "chat.minimizeQueue" : "chat.minimizeInput") : "chat.restoreBottom")} />
            </div>
          ))}
          <ExtSlot name="chatInputTop" extra={{ inputValue: value, cwd, sessionId, isStreaming, menuOpen: historyMenuOpen || atMenuOpen || (!aiInputPalette && (slashMenuOpen || argumentCompletionVisible)), model, slashCommands: slashCommands ?? [], groupedSlashCommands, requestArgumentCompletions: onGetArgumentCompletions, aiInputPalette }} />
          {/* textarea wrapper: positioning context for the affix slot (inner right
              edge); the flex contract moved from the textarea to this wrapper.
              v4 3rd review (user verdict: focused or has input → the input box and
              the bottom-most row are **separate**):
              in the expanded state (mobileExpanded = focused or has content) the
              textarea owns the whole row (flex 100%) and
              all buttons pin to the bottom row; collapsed state is the single line
              [＋|textarea|images]. */}
          <div data-ai-palette={aiInputPalette ? "1" : "0"} style={{ position: "relative", flex: compact ? "none" : buttonsWrapped || (isMobile && mobileExpanded) ? "1 1 100%" : "1 1 0", minWidth: 0, display: "flex" }}>
          {isMobile && !compact && !mobileExpanded && mobilePlusButton}
          <textarea
            ref={textareaRef}
            data-chat-input="1"
            enterKeyHint="send"
            className="chat-input-textarea"
            dir="auto"
            aria-label={compact ? t("chat.quoteQuestion") : undefined}
            defaultValue={value}
            onChange={(e) => {
              valueRef.current = e.target.value;
              argumentCompletionSuppressedRef.current = null;
              invalidateArgumentCompletion();
              setValue(e.target.value);
              setHistoryMenuOpen(false);
              updateAtQuery(e.target.value, e.target.selectionStart);
            }}
            onSelect={(e) => {
              const el = e.currentTarget;
              invalidateArgumentCompletion();
              updateAtQuery(el.value, el.selectionStart);
            }}
            onKeyDown={handleKeyDown}
            onCompositionStart={() => {
              isComposingRef.current = true;
            }}
            onCompositionEnd={(e) => {
              isComposingRef.current = false;
              lastCompositionEndAtRef.current = Date.now();
              const el = e.currentTarget;
              // Composition ended: fold the value the IME finally wrote into the DOM back into state (prevents state lagging the DOM and dropping characters from drafts/subsequent writes)
              valueRef.current = el.value;
              setValue(el.value);
              updateAtQuery(el.value, el.selectionStart);
            }}
            onInput={handleInput}
            onFocus={handleFocus}
            onBlur={handleBlur}
            onPaste={handlePaste}
            placeholder={isCompacting
              ? t("chat.compactingPlaceholder")
              : holdsMessages ? t("chat.waitingForAnswer")
              : isStreaming && (onSteer || onFollowUp)
              ? queueOnlyBackend ? t("chat.queueOnlyPlaceholder") : t("chat.steerPlaceholder")
              : isStreaming ? t("chat.agentPlaceholder")
              : t("chat.messagePlaceholder")}
            rows={1}
            style={{
              flex: "1 1 auto",
              minWidth: 0,
              background: "none",
              border: "none",
              outline: "none",
              resize: "none",
              color: "var(--text)",
              fontSize: "var(--chat-content-font-size, 14px)",
              lineHeight: 1.6,
              fontFamily: "inherit",
              minHeight: compact ? 96 : 24,
              // Desktop grows to 30% of the viewport (upstream #1949); a phone keeps
              // 200 px — the v4 shrink chain owns the mobile composer's height.
              maxHeight: isMobile ? 200 : COMPOSER_MAX_HEIGHT,
              // Trailing affix clearance: desktop inner-right-edge [×clear|🎤] group
              // (62px reserved when 🎤 is registered;
              // 30px for the content-only × single button when not; none when
              // neither) — keeps text from flowing under the buttons
              paddingRight: isMobile ? 34 : composerAffixExtCount > 0 ? 62 : hasContent ? 30 : undefined,
              // A phone keeps scrolling past its cap; the desktop box grows to its cap
              // and hides the overflow (Safari draws a horizontal bar otherwise).
              ...(isMobile ? { overflow: "auto" } : { overflowX: "hidden", overflowY: "hidden" }),
            }}
          />
          {/* Collapsed-state composerAffix (🎤 voice, registered by an extension):
              side by side with images/continue — with voice enabled the collapsed
              icon count matches the expanded float-in set (＋ persistent left +
              [🎤][images][continue?]); when the feature is off the component renders
              null with zero footprint; the button carries its own
              data-composer-affix (the long-press gesture is not hijacked by the
              fold gesture).
              The expanded state is handled by the conditional group slot; the two
              render sites are mutually exclusive, never duplicated (images follow
              the same pattern) */}
          {isMobile && !compact && !mobileExpanded && (
            <span style={{ position: "relative", zIndex: 45, display: "inline-flex" }}>
              <ExtSlot name="composerAffix" extra={composerAffixExtra} />
            </span>
          )}
          {/* v4 8th review: persistent collapsed-state slot for images (textarea's
              right edge, the unfocused+empty single-line state);
              the expanded state is handled by the conditional group slot (after
              voice), mutually exclusive, never duplicated */}
          {isMobile && !compact && !mobileExpanded && (
            <MobileIconButton
              label={t("chat.addImage")}
              onClick={() => fileInputRef.current?.click()}
              lift
            >
              <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2.5" /><circle cx="8.7" cy="8.7" r="1.6" /><path d="M21 15.5l-4.5-4.5L6 21.5" /></svg>
            </MobileIconButton>
          )}
          {/* Collapsed-state "Continue": when idle (unfocused+empty input+not
              running, matrix.cont always true) it sits beside images —
              previously Continue only lived in the expanded conditional group, so
              the collapsed single line [＋|textarea|images] missed it;
              the expanded state is still handled by the conditional group slot, the
              two render sites are mutually exclusive, never duplicated */}
          {isMobile && !compact && !mobileExpanded && mobileMatrix.cont && onContinue && canContinue && (
            <MobileIconButton
              label={t("chat.continue")}
              onClick={() => { onContinue(); refocusInput(); }}
              color="rgba(5,150,105,1)"
              lift
              triggerProps={primaryVariantTriggerProps}
            >
              <svg width="15" height="15" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                <polyline points="1.5 2.5 5.5 6 1.5 9.5" />
                <polyline points="6.5 2.5 10.5 6 6.5 9.5" />
              </svg>
            </MobileIconButton>
          )}
          {/* v4 5th review: the × clear button pins to the input box's tail (inner
              right edge, vertically centered) — always follows the input box (shows
              with content, never floats with the bottom row); clicking runs
              clearWithUndo (the undo toast remains). Mobile only (desktop has a
              keyboard).
              v4 15th review: styling aligned with the system type=search native
              clear button — thin × with no fill, small hit area. */}
          {isMobile && mobileMatrix.clear && (
            <button
              type="button"
              aria-label={t("chat.clearComposer")}
              onClick={clearWithUndo}
              style={{
                position: "absolute",
                right: 8,
                top: "50%",
                transform: "translateY(-50%)",
                width: 20,
                height: 20,
                display: "flex",
                alignItems: "center",
                justifyContent: "center",
                padding: 0,
                background: "none",
                border: "none",
                borderRadius: 99,
                color: "var(--text-dim)",
                cursor: "pointer",
                zIndex: 1,
                touchAction: "manipulation",
                WebkitTouchCallout: "none",
                userSelect: "none",
                transition: "opacity 0.12s, color 0.12s",
              }}
            >
              <svg width="11" height="11" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><line x1="3.5" y1="3.5" x2="10.5" y2="10.5" /><line x1="10.5" y1="3.5" x2="3.5" y2="10.5" /></svg>
            </button>
          )}
          {/* Desktop input-box trailing affix group: [×clear | 🎤voice] — semantics
              aligned with mobile:
              × is a thin clear button with a 20px hit area and an 11px unfilled
              glyph (aligned to the text line height, clearWithUndo same as mobile);
              🎤 is 32px to match the button height (composerAffix slot; the
              extension's feature gating lives inside its own component,
              zero footprint when unregistered). Mutually exclusive with the mobile
              pair of ExtSlots (collapsed wrapper slot / expanded conditional group
              slot) via isMobile — exactly one instance mounted at any moment. */}
          {!isMobile && (hasContent || composerAffixExtCount > 0) && (
            <div
              data-composer-affix="1"
              style={{
                position: "absolute",
                right: 8,
                top: "50%",
                transform: "translateY(-50%)",
                display: "flex",
                alignItems: "center",
                gap: 2,
                zIndex: 1,
              }}
            >
              {hasContent && (
                <button
                  type="button"
                  aria-label={t("chat.clearComposer")}
                  onClick={clearWithUndo}
                  style={{
                    width: 20,
                    height: 20,
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "center",
                    padding: 0,
                    background: "none",
                    border: "none",
                    borderRadius: 99,
                    color: "var(--text-dim)",
                    cursor: "pointer",
                    touchAction: "manipulation",
                    userSelect: "none",
                    transition: "opacity 0.12s, color 0.12s",
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-dim)"; }}
                >
                  <svg width="11" height="11" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round"><line x1="3.5" y1="3.5" x2="10.5" y2="10.5" /><line x1="10.5" y1="3.5" x2="3.5" y2="10.5" /></svg>
                </button>
              )}
              <span style={{ position: "relative", zIndex: 45, display: "inline-flex" }}>
                <ExtSlot name="composerAffix" extra={composerAffixExtra} />
              </span>
            </div>
          )}
          </div>

          {/* v4 right-edge group (§19): the conditional button group floats in when
              "focused or has content" (120ms transition, zero footprint collapsed).
              v4 6th review (final order): bottom row [＋ fixed left|flexible
              spacer|🎤voice|images|continue/send/stop/steer/queue] —
              ＋ does not shift between the two states; images sit at the single-line
              textarea's right edge collapsed and after voice expanded.
              The collapsed single line [＋|textarea|images] is unchanged. The
              data-composer-affix marker moves with the group — 🎤 gestures are not
              hijacked. */}
          {isMobile && (
            <div
              onPointerDown={suppressComposerBlurOnPress}
              /* v4 17th review (user verdict: pin both ends, adapt the middle): the
                 left group (＋/ctx) hugs left, the
                 right group (voice/images/send…) hugs right — the model wrapper's
                 flex:1 1 0 absorbs all the remaining middle space,
                 so model name length only affects its own ellipsis truncation and
                 no longer shoves the right-side buttons (nor gets pushed off
                 screen);
                 the flexible spacer span retires with it. The group keeps
                 minWidth 0/flexShrink 1 for ultra-narrow screens. */
              style={{ display: "flex", alignItems: "center", gap: 2, minWidth: 0, flexShrink: 1, flexGrow: (isMobile && mobileExpanded) ? 1 : 0, position: "relative", zIndex: 45 }}
            >
              {(compact || (isMobile && mobileExpanded)) && mobilePlusButton}
              {/* Mobile expanded state: model selection shows directly (right of ＋)
                  — v4 once folded it into the ⓘ sheet and the user asked to restore
                  the direct display;
                  the sheet copy stays too (dual entry points coexist). Width
                  constraints keep a long model name from bursting the button row;
                  the trigger is 32 tall, flush with
                  MobileIconButton, and the pending badge ships with the component.
                  Hidden in the compact quote box (same condition as the flexible
                  spacer). */}
              {/* Context-meter extension widget: model-info leading slot — shown whenever model info is shown */}
{gatewayRestartHint ? (
  <span title={t("chat.gatewayRestartHint")} style={{ fontSize: 10, color: "var(--warning)", whiteSpace: "nowrap", flexShrink: 0, marginRight: 6 }}>
    {t("chat.gatewayRestartBadge")}
  </span>
) : null}
              {isMobile && mobileExpanded && !compact && onModelChange && (
                <ExtSlot name="modelInfoLead" extra={modelInfoLeadExtra} />
              )}
              {isMobile && mobileExpanded && !compact && onModelChange && (
                /* v4 17th review: absorb the remaining middle space (flex 1 1 0 /
                   minWidth 0); long names truncate via ellipsis —
                   right-side button positions stay constant, unaffected by model
                   name length. */
                <div style={{ flex: "1 1 0", minWidth: 0, display: "flex" }}>
                  <ModelSelector
                    options={modelOptions}
                    value={model}
                    onChange={(provider, modelId) => { onModelChange(provider, modelId); refocusInput(); }}
                    disabled={false}
                    busy={modelSwitching}
                    pending={modelSwitchPending != null}
                    isAutoSelection={isAutoModelSelection}
                    onRefresh={onRefreshModels}
                    onReloadModels={onReloadModels}
                    sessionId={sessionId}
                    backendType={sessionBackendType}
                    refreshing={modelsRefreshing}
                    hideIcon
                    ariaKeyShortcut={modelShortcutAria}
                    shortcutCommand="composer.openModelSelector"
                    defaultValue={defaultModel}
                    onSetDefault={onSetDefaultModel}
                    onOpenChange={setModelPanelOpen}
                    openRequest={modelSelectorOpenRequest}
                    // The same scoped/all switch and full catalog the desktop row offers
                    // (pi /model's "scoped | all"): the phone's sheet lists models too.
                    onShowAll={onLoadAllModels}
                    allOptions={allModelOptions}
                  />
                </div>
              )}
              <div
                data-composer-affix="1"
                style={{
                  display: "flex", alignItems: "center", gap: 2,
                  opacity: mobileExpanded ? 1 : 0,
                  maxWidth: mobileExpanded ? 340 : 0,
                  overflow: "hidden",
                  transition: "opacity 0.12s, max-width 0.15s",
                }}
              >
                {/* 16th/17th review: composerAffix (🎤) mounts only in the expanded
                    state — the collapsed state is handled by the wrapper's collapsed
                    slot; the two slots mount mutually exclusively (one instance at
                    any moment), same pattern as images */}
                {mobileExpanded && (
                  <span style={{ position: "relative", zIndex: 45, display: "inline-flex" }}>
                    <ExtSlot name="composerAffix" extra={composerAffixExtra} />
                  </span>
                )}
                {/* v4 6th/8th review: images sit after 🎤 voice and before the remaining buttons; rendered only in the expanded state (the collapsed state is handled by the wrapper's right-edge slot — persistent, never duplicated) */}
                {mobileExpanded && (
                <MobileIconButton
                  label={t("chat.addImage")}
                  onClick={() => fileInputRef.current?.click()}
                  lift
                >
                  <svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><rect x="3" y="3" width="18" height="18" rx="2.5" /><circle cx="8.7" cy="8.7" r="1.6" /><path d="M21 15.5l-4.5-4.5L6 21.5" /></svg>
                </MobileIconButton>
                )}
                {mobileMatrix.cont && onContinue && canContinue && (
                  <MobileIconButton label={t("chat.continue")} onClick={() => { onContinue(); refocusInput(); }} color="rgba(5,150,105,1)" lift triggerProps={primaryVariantTriggerProps}>
                    <svg width="15" height="15" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="1.5 2.5 5.5 6 1.5 9.5" />
                      <polyline points="6.5 2.5 10.5 6 6.5 9.5" />
                    </svg>
                  </MobileIconButton>
                )}
                {mobileMatrix.fork && onForkNew && (
                  <MobileIconButton
                    label={t("chat.forkNew")}
                    title={forkingNew ? t("chat.forkNewBusy") : `${t("chat.forkNew")} — ${t("chat.forkNewHint")}`}
                    disabled={forkingNew}
                    onClick={() => { void handleForkNew(); refocusInput(); }}
                    color={forkingNew ? "var(--text-dim)" : "rgba(37,99,235,1)"}
                    lift
                  >
                    <span className={forkingNew ? "composer-spin" : undefined} style={{ display: "inline-flex" }}>
                      <ForkNewIcon size={15} />
                    </span>
                  </MobileIconButton>
                )}
                {mobileMatrix.send && (
                  <button
                    type="button"
                    onClick={() => { void handleSend(); refocusInput(); }}
                    {...primaryVariantTriggerProps}
                    disabled={!mobileSendEnabled}
                    style={{
                      flexShrink: 0,
                      position: "relative",
                      zIndex: 45,
                      display: "flex", alignItems: "center", gap: 7,
                      padding: "8px 17px",
                      background: mobileSendEnabled ? "var(--accent)" : "var(--bg-panel)",
                      border: "none",
                      borderRadius: 10,
                      color: mobileSendEnabled ? "#fff" : "var(--text-dim)",
                      cursor: mobileSendEnabled ? "pointer" : "not-allowed",
                      fontSize: 16,
                      fontWeight: 600,
                      letterSpacing: "-0.01em",
                      boxShadow: mobileSendEnabled ? "0 1px 3px rgba(37,99,235,0.25)" : "none",
                      opacity: mobileSendEnabled ? 1 : 0.6,
                      transition: "background 0.15s, box-shadow 0.15s, opacity 0.12s",
                      ...(primaryVariants.length ? { WebkitTouchCallout: "none" as const, userSelect: "none" as const } : {}),
                    }}
                  >
                    <svg width="17" height="17" viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <line x1="2" y1="7" x2="11" y2="7" />
                      <polyline points="7.5 3 12 7 7.5 11" />
                    </svg>
                    {t("chat.send")}
                  </button>
                )}
                {mobileMatrix.stop && (
                  <MobileIconButton
                    label={aborting ? t("chat.stopping") : t("chat.stop")}
                    title={aborting ? t("chat.stopping") : t("chat.stop")}
                    data-aiti-shortkey="core.agent.stop"
                    onClick={() => { onAbort(); refocusInput(); }}
                    color="var(--danger)"
                  >
                    {aborting ? (
                      /* Same spinner + label swap as the desktop Stop (abort is
                         async — without this the tap looks dead while the
                         backend winds the run down). Deliberately NOT disabled:
                         on mobile a dropped settle event must not lock out a
                         retry tap. */
                      <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" className="composer-spin">
                        <path d="M12 3a9 9 0 0 1 9 9" />
                        <path d="M12 21a9 9 0 0 1-9-9" opacity="0.45" />
                      </svg>
                    ) : (
                      <svg width="13" height="13" viewBox="0 0 10 10" fill="none"><rect x="1.5" y="1.5" width="7" height="7" rx="1.5" fill="currentColor" /></svg>
                    )}
                  </MobileIconButton>
                )}
                {mobileMatrix.steer && (
                  <MobileIconButton
                    label={t("chat.steer")}
                    onClick={() => { sendQueued("steer"); refocusInput(); }}
                    color="rgba(180,130,0,1)"
                  >
                    <svg width="15" height="15" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M5 1 L9 5 L5 9" /><line x1="1" y1="5" x2="9" y2="5" /></svg>
                  </MobileIconButton>
                )}
                {mobileMatrix.clock && (
                  <MobileIconButton
                    label={t("chat.delayedTask")}
                    onClick={() => { sendQueued("followup"); refocusInput(); }}
                    color="rgba(99,102,241,1)"
                  >
                    <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M5 22h14" /><path d="M5 2h14" /><path d="M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22" /><path d="M7 2v4.172a2 2 0 0 0 .586 1.414L12 10l4.414-4.414A2 2 0 0 0 17 4.172V2" /></svg>
                  </MobileIconButton>
                )}
              </div>
            </div>
          )}
          {!isMobile && (isStreaming && !bashMode ? (
            // upstream #1541: a `!` draft beside a running agent shows the idle
            // group (Send runs the command via handleSend) instead of steer/follow-up
            // — a shell command is never steered into the run as text.
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, alignSelf: "flex-end", marginLeft: "auto" }}>
              {/* Fork new session (silent background, current session untouched):
                  shown left of steer/queue when there is content;
                  click → busy (spinning icon + disabled) until the new session is
                  created or fails */}
              {hasContent && onForkNew && (
                <StreamingActionButton
                  label={t("chat.forkNew")}
                  hint={forkingNew ? t("chat.forkNewBusy") : t("chat.forkNewHint")}
                  disabled={forkingNew}
                  onClick={() => { void handleForkNew(); refocusInput(); }}
                  bg="rgba(37,99,235,0.12)"
                  border="rgba(37,99,235,0.35)"
                  fg="rgba(37,99,235,1)"
                  lift
                >
                  <span className={forkingNew ? "composer-spin" : undefined} style={{ display: "inline-flex" }}>
                    <ForkNewIcon />
                  </span>
                </StreamingActionButton>
              )}
              {/* Side chat (upstream #1469): send the draft to a side chat forked
                  from this session; the running task is untouched. Text-only. */}
              {onSideChat && (
                <StreamingActionButton
                  label={t("chat.sideChat")}
                  hint={attachedImages.length ? t("chat.sideChatHint") : t("chat.sideChatHint")}
                  disabled={!hasInputText || attachedImages.length > 0}
                  onClick={() => { sendToSideChat(); refocusInput(); }}
                  bg="rgba(37,99,235,0.10)"
                  border="rgba(37,99,235,0.30)"
                  fg="rgba(37,99,235,0.9)"
                >
                  <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="M21 12a8 8 0 0 1-8 8H5.5a2 2 0 0 1-1.4-3.4A8 8 0 1 1 21 12z" /><path d="M13 8.5v7M9.5 12h7" />
                  </svg>
                </StreamingActionButton>
              )}
              {onSteer && (
                <StreamingActionButton
                  label={t("chat.steer")}
                  hint={holdsMessages ? t("chat.waitingForAnswer")
                    : canSteerFromQueue ? t("chat.steerFromQueueHint")
                    : queueDisabledNoInput ? t("chat.steerNoInput")
                    : t("chat.steerHint")}
                  disabled={holdsMessages || (!canQueueStreamingMessage && !canSteerFromQueue)}
                  onClick={() => { sendQueued("steer"); refocusInput(); }}
                  bg="rgba(234,179,8,0.12)"
                  border="rgba(234,179,8,0.35)"
                  fg="rgba(180,130,0,1)"
                >
                  <svg width="13" height="13" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M5 1 L9 5 L5 9" /><line x1="1" y1="5" x2="9" y2="5" />
                  </svg>
                </StreamingActionButton>
              )}
              {/* follow-up: hidden on mobile with empty input (replaced by Stop); always shown on desktop (grayed out with empty input). */}
              {onFollowUp && (hasInputText || !isMobile) && (
                <StreamingActionButton
                  label={t("chat.followUp")}
                  hint={holdsMessages ? t("chat.waitingForAnswer")
                    : queueDisabledNoInput ? t("chat.followUpNoInput")
                    : queueOnlyBackend ? t("chat.followUpHintQueueOnly")
                    : t("chat.followUpHint")}
                  disabled={holdsMessages || !canQueueStreamingMessage}
                  onClick={() => { sendQueued("followup"); refocusInput(); }}
                  bg="rgba(129,140,248,0.16)"
                  border="rgba(129,140,248,0.45)"
                  fg="rgba(99,102,241,1)"
                >
                  <svg width="13" height="13" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round">
                    <line x1="2" y1="1.5" x2="8" y2="1.5" />
                    <path d="M2 1.5 L2 2.5 L5 5 L2 7.5 L2 8.5" />
                    <path d="M8 1.5 L8 2.5 L5 5 L8 7.5 L8 8.5" />
                    <line x1="2" y1="8.5" x2="8" y2="8.5" />
                  </svg>
                </StreamingActionButton>
              )}
              {/* follow-up hides when the input has no message — on mobile (bottom
                  toolbar folded) it is replaced by the Stop button;
                  the desktop bottom toolbar always has Stop, so no duplicate is
                  needed. */}
              {!hasInputText && onAbort && isMobile && (
                <StreamingActionButton
                  label={aborting ? t("chat.stopping") : t("chat.stop")}
                  hint={aborting ? t("chat.stopping") : t("chat.stopAgent")}
                  disabled={aborting}
                  onClick={() => { onAbort(); refocusInput(); }}
                  bg="rgba(239,68,68,0.1)"
                  border="rgba(239,68,68,0.35)"
                  fg="#ef4444"
                >
                  <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round"
                    className={aborting ? "composer-spin" : undefined}>
                    <path d="M12 3a9 9 0 0 1 9 9" />
                    <path d="M12 21a9 9 0 0 1-9-9" opacity="0.45" />
                  </svg>
                </StreamingActionButton>
              )}
            </div>
          ) : (
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexShrink: 0, alignSelf: "flex-end", marginLeft: "auto" }}>
              {/* Continue: appears when the AI is fully stopped (no streaming at
                  all) and the input is empty — clicking quickly sends
                  "continue" to make the agent resume (meaningless while streaming —
                  the agent is already working).
                  Also shown when the queue is non-empty (e.g. a queue restored
                  after a restart but not resumed): clicking dispatches the whole
                  queue.
                  lift: on a dormant session the click must reach the button —
                  the prompt/queue route cold-starts the backend and delivers in
                  one shot; letting the veil swallow the click lost the send and
                  forced a second click after the wake finished. */}
              {onContinue && canContinue && !hasInputText && !attachedImages.length && (
                <StreamingActionButton
                  label={t("chat.continue")}
                  hint={t(queueCount > 0 ? "chat.continueQueueHint" : "chat.continueHint")}
                  onClick={() => { onContinue(); refocusInput(); }}
                  triggerProps={primaryVariantTriggerProps}
                  suppressHint={primaryVariants.length > 0}
                  bg="rgba(16,185,129,0.14)"
                  border="rgba(16,185,129,0.4)"
                  fg="rgba(5,150,105,1)"
                  lift
                >
                  <svg width="13" height="13" viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round">
                    <polyline points="1.5 2.5 5.5 6 1.5 9.5" />
                    <polyline points="6.5 2.5 10.5 6 6.5 9.5" />
                  </svg>
                </StreamingActionButton>
              )}
              {/* Fork new session (silent background, current session untouched):
                  shown left of Send when there is content;
                  click → busy (spinning icon + disabled) until the new session is
                  created or fails */}
              {hasContent && onForkNew && (
                <StreamingActionButton
                  label={t("chat.forkNew")}
                  hint={forkingNew ? t("chat.forkNewBusy") : t("chat.forkNewHint")}
                  disabled={forkingNew}
                  onClick={() => { void handleForkNew(); refocusInput(); }}
                  bg="rgba(37,99,235,0.12)"
                  border="rgba(37,99,235,0.35)"
                  fg="rgba(37,99,235,1)"
                  lift
                >
                  <span className={forkingNew ? "composer-spin" : undefined} style={{ display: "inline-flex" }}>
                    <ForkNewIcon />
                  </span>
                </StreamingActionButton>
              )}
              <button
              onClick={() => { void handleSend(); refocusInput(); }}
              {...primaryVariantTriggerProps}
              disabled={!value.trim() && !attachedImages.length}
              title={t("chat.send")}
              aria-label={t("chat.send")}
              style={{
                flexShrink: 0,
                alignSelf: "flex-end",
                marginLeft: "auto",
                display: "flex", alignItems: "center", gap: isMobile ? 7 : 6,
                padding: isMobile ? "8px 17px" : "7px 14px",
                background: (value.trim() || attachedImages.length) ? "var(--accent)" : "var(--bg-panel)",
                border: "none",
                borderRadius: isMobile ? 10 : 8,
                color: (value.trim() || attachedImages.length) ? "var(--accent-contrast)" : "var(--text-dim)",
                cursor: (value.trim() || attachedImages.length) ? "pointer" : "not-allowed",
                fontSize: isMobile ? 16 : 13,
                fontWeight: 600,
                letterSpacing: "-0.01em",
                boxShadow: (value.trim() || attachedImages.length) ? "0 1px 3px color-mix(in srgb, var(--accent) 25%, transparent)" : "none",
                transition: "background 0.15s, box-shadow 0.15s",
                ...(primaryVariants.length ? { WebkitTouchCallout: "none" as const, userSelect: "none" as const } : {}),
              }}
            >
              <svg width={isMobile ? 17 : 14} height={isMobile ? 17 : 14} viewBox="0 0 14 14" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <line x1="2" y1="7" x2="11" y2="7" />
                <polyline points="7.5 3 12 7 7.5 11" />
              </svg>
              {!queueButtonsCollapsed && t("chat.send")}
            </button>
            </div>
          ))}
          </div>
          )}
        </div>

        {/* Bash mode status label (v3: the row is removed on mobile — the info is
            embedded in the placeholder (P5/P5b); desktop unchanged) */}
        {effectiveBottomMode !== "minimal" && bashMode && !isMobile && (
          <div className="text-xs px-2 py-1" style={{ color: bashExcluded ? "var(--text-muted)" : "var(--accent)", marginTop: 4 }}>
             {t("chat.shell")} · {bashExcluded ? t("chat.outputLocal") : t("chat.outputModel")}
          </div>
        )}

        {/* Bottom bar: left | center (context) | right
            v3: the whole row is removed on mobile (attachments/model/thinking/tools/
            compaction/sound/queue operations fold into the ⓘ InfoSheet, and
            BottomModeBar merges into the input row's top-edge notch) — the input row
            becomes the mobile bottom-most persistent element. */}
        {!compact && !isMobile && effectiveBottomMode !== "minimal" && (
        <div className="chat-input-controls" ref={attachControlsRow} style={{
          marginTop: 8,
          // Above the dormant-session veil (zIndex 40): opening a control here is
          // UI/server work, not agent work, so a cold session must not be woken just
          // to click one (the veil stays the first-click consent surface for the
          // input box). The few entries that do act on the agent (compact, queue
          // import) send their own command and start it themselves.
          position: "relative",
          zIndex: 45,
          display: isMobile ? "grid" : "flex",
          gridTemplateColumns: isMobile ? "minmax(0, 1fr) auto" : undefined,
          alignItems: "center",
          gap: 4,
        }}>

          {/* LEFT: attach + model selector (idle) or steer/followup toggle (streaming) */}
          <div ref={attachControlsLeft} style={{ flex: isMobile ? "1 1 auto" : "0 1 auto", minWidth: 0, display: "flex", alignItems: "center", gap: 1 }}>
            <button
              onClick={() => anyFileInputRef.current?.click()}
              title={t("chat.attachFile")}
              style={{
                flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center",
                width: iconControlSize, height: controlSize, padding: 0,
                background: "none", border: "none",
                borderRadius: 9,
                color: attachedFiles.length ? "var(--accent)" : "var(--text-muted)",
                cursor: "pointer",
                transition: "background 0.12s, color 0.12s",
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = "var(--bg-hover)";
                e.currentTarget.style.color = attachedFiles.length ? "var(--accent)" : "var(--text)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "none";
                e.currentTarget.style.color = attachedFiles.length ? "var(--accent)" : "var(--text-muted)";
              }}
            >
              <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <path d="M14.5 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7.5L14.5 2z" />
                <polyline points="14 2 14 8 20 8" />
              </svg>
            </button>
            <button
              onClick={() => fileInputRef.current?.click()}
              title={t("chat.attachFiles")}
              style={{
                flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center",
                width: iconControlSize, height: controlSize, padding: 0,
                background: "none", border: "none",
                borderRadius: 9,
                color: attachedImages.length ? "var(--accent)" : "var(--text-muted)",
                cursor: "pointer",
                opacity: 1,
              }}
              onMouseEnter={(e) => {
                e.currentTarget.style.background = "var(--bg-hover)";
                e.currentTarget.style.color = attachedImages.length ? "var(--accent)" : "var(--text)";
              }}
              onMouseLeave={(e) => {
                e.currentTarget.style.background = "none";
                e.currentTarget.style.color = attachedImages.length ? "var(--accent)" : "var(--text-muted)";
              }}
            >
              <svg width={isMobile ? 18 : 15} height={isMobile ? 18 : 15} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                <rect x="3" y="3" width="18" height="18" rx="2" ry="2" />
                <circle cx="8.5" cy="8.5" r="1.5" />
                <polyline points="21 15 16 10 5 21" />
              </svg>
            </button>
            {/* Model selector — visible always; only locked while a switch request is in flight. Streaming stays clickable: switching mid-run applies next turn (modelSwitchPending badge).
                ⚠ Tightened condition (2026-08-27): drop the modelOptions/model
                dependency — the first frame is empty before data arrives, the trigger
                would vanish and never re-render (worst when an attached session's
                models/cwd misbehave). Always render; the empty state is handled by
                ModelSelector (No models/Select model title fallback).
                ⚠ Takeover (2026-09): an extension takeover item in the modelSelector
                slot → hand rendering to the extension (with the same
                model/options/onChange contract); unregistered → native dropdown
                fallback. */}
            {onModelChange && (
              modelSelectorTakeover ? (
                <ExtItemBoundary extId={modelSelectorTakeover.extId} slot="modelSelector" itemId={modelSelectorTakeover.id}>
                  <modelSelectorTakeover.render
                    currentSession={sessionId ? { id: sessionId, cwd: "" } : null}
                    model={model}
                    options={modelOptions}
                    onChange={onModelChange}
                    busy={modelSwitching}
                    pending={modelSwitchPending != null}
                    isAutoSelection={isAutoModelSelection}
                    onRefresh={onRefreshModels}
                    refreshing={modelsRefreshing}
                  />
                </ExtItemBoundary>
              ) : (
                <ModelSelector
                  options={modelOptions}
                  value={model}
                  onChange={onModelChange}
                  disabled={false}
                  busy={modelSwitching}
                  pending={modelSwitchPending != null}
                  isAutoSelection={isAutoModelSelection}
                  onRefresh={onRefreshModels}
                  onReloadModels={onReloadModels}
                  sessionId={sessionId}
                  backendType={sessionBackendType}
                  refreshing={modelsRefreshing}
                  defaultValue={defaultModel}
                  ariaKeyShortcut={modelShortcutAria}
                  shortcutCommand="composer.openModelSelector"
                  onSetDefault={onSetDefaultModel}
                  onReselect={onModelChange}
                  allOptions={allModelOptions}
                  onShowAll={onLoadAllModels}
                  openRequest={modelSelectorOpenRequest}
                />
              )
            )}
          </div>

          {/* spacer */}
          {!isMobile && <div ref={attachControlsSpacer} style={{ flex: 1 }} />}

          {/* RIGHT: thinking + tools preset + compact + sound (idle) | Stop + sound (streaming) */}
          <div ref={attachControlsRight} style={{
            flex: "0 0 auto",
            display: "flex",
            alignItems: "center",
            justifyContent: "flex-end",
            position: "relative",
            marginLeft: "auto",
          }}>
            <div data-input-overlay="1" style={{
              display: "flex",
              alignItems: "center",
              gap: 1,
            }}>
            <ThinkingLevelMenu
              thinkingLevel={thinkingLevel}
              isAutoSelection={isAutoThinkingSelection}
              isStreaming={isStreaming}
              availableThinkingLevels={availableThinkingLevels}
              thinkingLevelMap={thinkingLevelMap}
              onThinkingLevelChange={onThinkingLevelChange}
              savedDefaultThinkingLevel={savedDefaultThinkingLevel}
              onSetDefaultThinkingLevel={onSetDefaultThinkingLevel}
            />
            {/* Not gated on isStreaming: session/set_mode is a control-plane request the
                agent accepts mid-run (qoder/ACP switch while a turn is in flight). Hiding
                the entry while busy made "switch it now" impossible exactly when the user
                is staring at the permission card they want to stop seeing. */}
            {onSwitchPermissionMode && sessionCapabilities?.setPermissionMode && (
              <PermissionModeDropdown
                currentMode={permissionMode}
                modes={permissionModes}
                onSwitch={onSwitchPermissionMode}
              />
            )}
            {!isStreaming && onToolPresetChange && (
              <div ref={toolDropdownRef} style={{
                // On a phone the menu opens from the strip's right edge, not
                // the button's: its preset descriptions are wider than the room
                // right of the button, so it ran off the screen.
                position: isMobile ? "static" : "relative",
              }}>
                <button
                  onClick={(e) => { if (!isStreaming && !isStrayClick(e)) setToolDropdownOpen((v) => !v); }}
                  disabled={isStreaming}
                  title={t("chat.changeToolPreset") + `: ${toolPresetLabel}`}
                  aria-label={t("chat.changeToolPreset")}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                    padding: isMobile ? "0 10px" : "0 5px",
                    width: isMobile ? "auto" : undefined,
                    height: controlSize,
                    background: toolDropdownOpen ? "var(--bg-hover)" : "none",
                    border: "none",
                    borderRadius: 9,
                    color: "var(--text-muted)",
                    cursor: isStreaming ? "not-allowed" : "pointer",
                    fontSize: 12,
                    opacity: isStreaming ? 0.5 : 1,
                  }}
                  onMouseEnter={(e) => {
                    if (isStreaming) return;
                    e.currentTarget.style.background = "var(--bg-hover)";
                    e.currentTarget.style.color = "var(--text)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = toolDropdownOpen ? "var(--bg-hover)" : "none";
                    e.currentTarget.style.color = "var(--text-muted)";
                  }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
                  </svg>
                  <span style={{ whiteSpace: "nowrap" }}>{toolPresetLabel}</span>
                </button>
                {toolDropdownOpen && (
                  <div data-input-overlay="1" className="motion-open-up" style={{
                    position: "absolute",
                    bottom: "calc(100% + 6px)",
                    right: 0,
                    maxWidth: isMobile ? "calc(100vw - 16px)" : undefined,
                    zIndex: 100, background: "var(--bg)", border: "1px solid var(--border)",
                    borderRadius: 8, boxShadow: "0 -4px 16px rgba(0,0,0,0.10)",
                    overflow: "hidden", minWidth: 120,
                  }}>
                    {TOOL_PRESETS.map((lvl) => {
                      const preset = TOOL_PRESET_MAP[lvl];
                      const isActive = (toolPreset ?? "configured") === preset;
                      let desc: string;
                      if (lvl === "configured") desc = t("chat.configuredTools");
                      else if (lvl === "chat-only") desc = t("chat.chatOnly");
                      else if (lvl === "read-only") desc = t("chat.readOnlyTools", { count: 4 });
                      else if (lvl === "default") desc = t("chat.builtInTools", { count: 4 });
                      else desc = t("chat.allBuiltInTools");
                      return (
                        <button
                          key={lvl}
                          onClick={() => { setToolDropdownOpen(false); if (!isActive) onToolPresetChange(preset); }}
                          style={{
                            display: "flex", alignItems: "center", gap: 8,
                            width: "100%", padding: "7px 12px",
                            background: isActive ? "var(--bg-selected)" : "none",
                            border: "none",
                            color: isActive ? "var(--text)" : "var(--text-muted)",
                            cursor: "pointer", fontSize: 12, textAlign: "left",
                            fontWeight: isActive ? 600 : 400,
                            whiteSpace: "nowrap",
                          }}
                          onMouseEnter={(e) => { if (!isActive) e.currentTarget.style.background = "var(--bg-hover)"; }}
                          onMouseLeave={(e) => { if (!isActive) e.currentTarget.style.background = "none"; }}
                        >
                          {isActive
                            ? <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}><polyline points="1.5 5 4 7.5 8.5 2.5" /></svg>
                            : <span style={{ width: 10, flexShrink: 0 }} />}
                          <span style={{ flex: 1 }}>{lvl}</span>
                          <span style={{ fontSize: 11, color: "var(--text-dim)", marginLeft: 8 }}>{desc}</span>
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            )}

            {/* Context-meter extension ratio bar: the slot just left of the compact button (§4.3; zero footprint when no extension is registered) */}
            <ExtSlot name="compactLead" extra={{ sessionId, cwd, context: extSeamContext, compact: extSeamCompact }} />

            {onCompact && (
              <div>
                <button
                  onClick={(e) => {
                    if (isCompacting) onAbortCompaction?.();
                    else if (compactQueued) onCancelCompactQueue?.();
                    else if (!isStrayClick(e)) onCompact();
                  }}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                    padding: isMobile ? "0 10px" : "0 5px",
                    width: isMobile ? "auto" : undefined,
                    height: controlSize,
                    background: isCompacting ? "rgba(239,68,68,0.08)" : compactQueued ? "rgba(217,119,6,0.1)" : "none",
                    border: "none",
                    borderRadius: 9,
                    color: isCompacting ? "var(--danger)" : compactQueued ? "var(--warning)" : idleCtxColor,
                    cursor: "pointer",
                    fontSize: 12, opacity: 1,
                    whiteSpace: "nowrap",
                    animation: !isCompacting && !compactQueued ? idleCtxBreathe : undefined,
                  }}
                  onMouseEnter={(e) => {
                    e.currentTarget.style.background = isCompacting ? "rgba(239,68,68,0.16)" : compactQueued ? "rgba(217,119,6,0.2)" : "var(--bg-hover)";
                    e.currentTarget.style.color = isCompacting ? "var(--danger)" : compactQueued ? "var(--warning)" : "var(--text)";
                  }}
                  onMouseLeave={(e) => {
                    e.currentTarget.style.background = isCompacting ? "rgba(239,68,68,0.08)" : compactQueued ? "rgba(217,119,6,0.1)" : "none";
                    e.currentTarget.style.color = isCompacting ? "var(--danger)" : compactQueued ? "var(--warning)" : idleCtxColor;
                  }}
                   title={isCompacting ? t("chat.stopCompaction") : compactQueued ? t("chat.cancelCompactQueue") : t("chat.compactContext")}
                   aria-label={isCompacting ? t("chat.stopCompaction") : compactQueued ? t("chat.cancelCompactQueue") : t("chat.compactContext")}
                   data-aiti-shortkey="composer.compact"
                >
                  {isCompacting ? (
                    <><svg width="12" height="12" viewBox="0 0 10 10" fill="none"><rect x="2" y="2" width="6" height="6" rx="1" fill="currentColor" /></svg><span style={{ whiteSpace: "nowrap" }}>{t("chat.compacting")}</span></>
                  ) : compactQueued ? (
                    <><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><polyline points="12 6 12 12 16 14" /></svg><span style={{ whiteSpace: "nowrap" }}>{t("chat.compactQueued")}</span></>
                  ) : (
                    <><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                      <polyline points="4 14 10 14 10 20" /><polyline points="20 10 14 10 14 4" />
                      <line x1="10" y1="14" x2="3" y2="21" /><line x1="21" y1="3" x2="14" y2="10" />
                    </svg><span style={{ whiteSpace: "nowrap" }}>{t("chat.compact")}</span></>
                  )}
                </button>
              </div>
            )}

            {isStreaming && (
              <button
                onClick={onAbort}
                disabled={aborting}
                 title={aborting ? t("chat.stopping") : t("chat.stopAgent")}
                 aria-label={aborting ? t("chat.stopping") : t("chat.stopAgent")}
                 data-aiti-shortkey="core.agent.stop"
                style={{
                  display: "flex", alignItems: "center", gap: 5,
                  padding: isMobile ? "8px 14px" : "0 10px",
                  height: controlSize,
                  background: "rgba(239,68,68,0.08)",
                  border: "1px solid rgba(239,68,68,0.3)",
                  borderRadius: 9,
                  color: "var(--danger)",
                  cursor: aborting ? "default" : "pointer",
                  fontSize: 12, fontWeight: 600,
                  whiteSpace: "nowrap", letterSpacing: "-0.01em",
                  opacity: aborting ? 0.85 : 1,
                }}
                onMouseEnter={(e) => { if (!aborting) e.currentTarget.style.background = "rgba(239,68,68,0.16)"; }}
                onMouseLeave={(e) => { if (!aborting) e.currentTarget.style.background = "rgba(239,68,68,0.08)"; }}
              >
                {aborting ? (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="3" strokeLinecap="round" className="composer-spin">
                    <path d="M12 3a9 9 0 0 1 9 9" />
                    <path d="M12 21a9 9 0 0 1-9-9" opacity="0.45" />
                  </svg>
                ) : (
                  <svg width="12" height="12" viewBox="0 0 10 10" fill="none">
                    <rect x="1.5" y="1.5" width="7" height="7" rx="1.5" fill="currentColor" />
                  </svg>
                )}
                {aborting ? t("chat.stopping") : t("chat.stop")}
              </button>
            )}

            {onSoundToggle !== undefined && (
              <button
                onClick={onSoundToggle}
                 title={soundEnabled ? t("chat.disableSound") : t("chat.enableSound")}
                 aria-label={soundEnabled ? t("chat.disableSound") : t("chat.enableSound")}
                style={{
                  display: "flex", alignItems: "center", justifyContent: "center", gap: 5,
                  width: iconControlSize,
                  height: controlSize,
                  padding: 0,
                  background: "none",
                  border: "none",
                  borderRadius: 9,
                  color: soundEnabled ? "var(--text-muted)" : "var(--text-dim)",
                  cursor: "pointer",
                  opacity: soundEnabled ? 1 : 0.55,
                }}
                onMouseEnter={(e) => {
                  e.currentTarget.style.background = "var(--bg-hover)";
                  e.currentTarget.style.color = "var(--text)";
                  e.currentTarget.style.opacity = "1";
                }}
                onMouseLeave={(e) => {
                  e.currentTarget.style.background = "none";
                  e.currentTarget.style.color = soundEnabled ? "var(--text-muted)" : "var(--text-dim)";
                  e.currentTarget.style.opacity = soundEnabled ? "1" : "0.55";
                }}
              >
                {soundEnabled ? (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                    <path d="M15.54 8.46a5 5 0 0 1 0 7.07" />
                    <path d="M19.07 4.93a10 10 0 0 1 0 14.14" />
                  </svg>
                ) : (
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
                    <polygon points="11 5 6 9 2 9 2 15 6 15 11 19 11 5" />
                    <line x1="23" y1="9" x2="17" y2="15" />
                    <line x1="17" y1="9" x2="23" y2="15" />
                  </svg>
                )}
              </button>
            )}
            {/* Extension entries (composerTools slot): 32×32 icon buttons on the
                same row as compact/import (git-trace extension: timeline main
                entry); streaming lets plan chips etc. refresh end-of-turn state.
                Callbacks are service-backed (pi-web.composer: queueActions/
                openSessionInfo), so extra carries data only */}
            {/* Inline extension row: items that no longer fit get display:none
                one by one (the fold check above) — React never unmounts them,
                so item state and subscriptions survive. display:flex + gap
                mirrors the host row's spacing. */}
            <div ref={attachExtToolsWrap} data-ext-tools-wrap="1" style={{ display: "flex", alignItems: "center", gap: 1 }}>
              <ExtSlot name="composerTools" extra={{
                sessionId, cwd, streaming: isStreaming,
                // Context-meter extension seam: context ratio bar + compaction tri-state + session-panel entry
                context: extSeamContext,
                compact: extSeamCompact,
              }} />
            </div>
            </div>
            {/* Narrow-window overflow: vertical "⋮ more" (second from the right —
                just left of the minimize bar), shown only while items are hidden;
                its popup lists exactly those items. data-input-overlay keeps it
                off the fold-gesture surface; outside mousedown closes it. */}
            {extHiddenCount > 0 && (
              <div ref={extMoreRef} data-input-overlay="1" style={{ position: "relative", flexShrink: 0, display: "flex" }}>
                <button
                  type="button"
                  onClick={() => setExtMoreOpen((v) => !v)}
                  title={t("chat.extMore")}
                  aria-label={t("chat.extMore")}
                  aria-expanded={extMoreOpen}
                  style={{
                    display: "flex", alignItems: "center", justifyContent: "center",
                    width: controlSize, height: controlSize, padding: 0,
                    background: extMoreOpen ? "var(--bg-hover)" : "none",
                    border: "none", borderRadius: 9,
                    color: "var(--text-muted)",
                    cursor: "pointer",
                    transition: "background 0.12s, color 0.12s",
                  }}
                  onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; }}
                  onMouseLeave={(e) => { e.currentTarget.style.background = extMoreOpen ? "var(--bg-hover)" : "none"; e.currentTarget.style.color = "var(--text-muted)"; }}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor">
                    <circle cx="12" cy="5" r="2" /><circle cx="12" cy="12" r="2" /><circle cx="12" cy="19" r="2" />
                  </svg>
                </button>
                {extMoreOpen && (
                  <div
                    data-input-overlay="1"
                    aria-label={t("chat.extMore")}
                    className="motion-open-up"
                    style={{
                      position: "absolute", bottom: "calc(100% + 6px)", right: 0, zIndex: 100,
                      width: 196, maxWidth: "min(240px, calc(100vw - 32px))",
                      background: "var(--bg)", border: "1px solid var(--border)",
                      borderRadius: 8, boxShadow: "0 -4px 16px rgba(0,0,0,0.10)",
                      padding: 6,
                      maxHeight: "min(420px, 60vh)", overflowY: "auto",
                    }}
                  >
                    <div ref={extPopupListRef} data-ext-tools-popup="1" style={{ display: "flex", flexDirection: "column", alignItems: "stretch", gap: 2 }}>
                      <ExtSlot menu name="composerTools" extra={{
                        sessionId, cwd, streaming: isStreaming,
                        context: extSeamContext,
                        compact: extSeamCompact,
                      }} />
                    </div>
                  </div>
                )}
              </div>
            )}
            {/* Desktop cycle: click walks the bottom
                modes (full → queueHidden → minimal → full, queueHidden skipped
                when the queue is empty). Collapsing the queue rows themselves
                stays on the queue header chevron button. Mobile: BottomModeBar
                merges into the input row's top-edge notch (v3) and this row does
                not render at all. */}
            <BottomModeBar
              mode={effectiveBottomMode}
              onClick={() => cycleBottomMode()}
              count={queueCount}
              height={controlSize}
              tapWidth={isMobile ? 44 : 14}
            />
          </div>
        </div>
        )}

        {/* Mobile ⓘ InfoSheet: a bottom sheet with a WeChat "+" panel feel — model/
            thinking/tools/compaction/sound/
            queue/extension status/extension panels (§5). fixed positioning with
            bottom computed from the input row's top edge; overlay click closes. */}
        {infoSheetOpen && (
          <>
            <div
              data-input-overlay="1"
              onClick={() => setInfoSheetOpen(false)}
              style={{ position: "fixed", inset: 0, zIndex: 118, background: "rgba(0,0,0,0.28)" }}
            />
            <div
              role="dialog"
              aria-modal="true"
              aria-label={t("chat.plusPanel")}
              data-input-overlay="1"
              className="info-sheet"
              style={{
                position: "fixed",
                left: 8,
                right: 8,
                bottom: infoSheetBottom,
                zIndex: 119,
                background: "var(--bg-panel)",
                border: "1px solid var(--border)",
                borderRadius: 14,
                boxShadow: "0 -8px 30px rgba(0,0,0,0.22)",
                maxHeight: infoSheetMaxHeight,
                display: "flex",
                flexDirection: "column",
                overflow: "hidden",
                overscrollBehavior: "contain",
              }}
            >
              <div className="info-sheet-header" style={{ position: "relative", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", padding: "9px 12px 3px", background: "var(--bg-panel)", borderBottom: "1px solid color-mix(in srgb, var(--border) 40%, transparent)" }}>
                <span style={{ width: 36, height: 4, borderRadius: 2, background: "var(--border)" }} />
                <button
                  type="button"
                  aria-label={t("chat.collapseControls")}
                  onClick={() => setInfoSheetOpen(false)}
                  style={{ position: "absolute", right: 10, top: 5, width: 28, height: 28, display: "flex", alignItems: "center", justifyContent: "center", background: "none", border: "none", borderRadius: 8, color: "var(--text-muted)", cursor: "pointer", fontSize: 15, lineHeight: 1 }}
                >
                  ✕
                </button>
              </div>
              <div className="info-sheet-body-wrap" style={{ position: "relative", flex: "1 1 auto", minHeight: 0, display: "flex" }}>
                <div
                  ref={infoSheetBodyRef}
                  className="info-sheet-body"
                  onScroll={updateInfoSheetScrollCue}
                  style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", overflowX: "hidden", overscrollBehavior: "contain", WebkitOverflowScrolling: "touch" }}
                >
                  <div ref={infoSheetContentRef}>
              {/* Model: the same ModelSelector as desktop (v4 7th review — the
                  sheet's hand-rolled list was retired; the user asked for the same
                  component instead of a custom one).
                  Recents/filtering/duplicate-name guard/geometry re-anchoring all
                  ship with the component; the panel's fixed zIndex 500 covers the
                  sheet. */}
              {onModelChange && (
                <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "9px 14px", borderBottom: "1px solid color-mix(in srgb, var(--border) 60%, transparent)" }}>
                  <span style={{ flexShrink: 0, display: "inline-flex", width: 7, height: 7, borderRadius: 99, background: "var(--accent)", opacity: 0.75 }} />
                  <span style={{ flexShrink: 0, fontWeight: 600, fontSize: 13.5 }}>{t("chat.sheetModel")}</span>
                  {modelSwitchPending && <span style={{ flexShrink: 0, width: 7, height: 7, borderRadius: 99, background: "#f59e0b" }} />}
                  <div style={{ marginLeft: "auto", minWidth: 0, display: "flex", alignItems: "center", gap: 6, justifyContent: "flex-end" }}>
                    {/* Context-meter extension widget: the sheet's leading slot — clicking collapses the sheet before opening the session panel */}
                    <ExtSlot name="modelInfoLead" extra={modelInfoLeadExtra} />
                    <ModelSelector
                      options={modelOptions}
                      value={model}
                      onChange={onModelChange}
                      disabled={false}
                      busy={modelSwitching}
                      pending={modelSwitchPending != null}
                      isAutoSelection={isAutoModelSelection}
                      onRefresh={onRefreshModels}
                      onReloadModels={onReloadModels}
                      sessionId={sessionId}
                      backendType={sessionBackendType}
                      refreshing={modelsRefreshing}
                      hideIcon
                      ariaKeyShortcut={modelShortcutAria}
                      shortcutCommand="composer.openModelSelector"
                      defaultValue={defaultModel}
                      onSetDefault={onSetDefaultModel}
                    />
                  </div>
                </div>
              )}
              {/* Thinking level (locked while running, same as the desktop dropdown) */}
              {onThinkingLevelChange && !isStreaming && (
                <SheetSection
                  label={t("chat.sheetThinking")}
                  summary={thinkingDisplayLabel}
                  open={infoSheetSections.has("thinking")}
                  onToggle={() => setInfoSheetSections((s) => { const n = new Set(s); if (n.has("thinking")) n.delete("thinking"); else n.add("thinking"); return n; })}
                >
                  {THINKING_LEVEL_OPTIONS.filter((lvl) => {
                    if (!availableThinkingLevels) return true;
                    if (lvl === "auto") return true;
                    return availableThinkingLevels.includes(lvl);
                  }).map((lvl) => {
                    const isActive = (thinkingLevel ?? "auto") === lvl;
                    const mappedVal = (lvl !== "auto" && thinkingLevelMap) ? thinkingLevelMap[lvl] : undefined;
                    const displayLabel = (mappedVal != null && mappedVal !== lvl) ? mappedVal : lvl;
                    return (
                      <SheetOptionRow
                        key={lvl}
                        active={isActive}
                        label={<>{displayLabel}{mappedVal != null && mappedVal !== lvl && <span style={{ fontSize: 10, color: "var(--text-dim)", fontFamily: "var(--font-mono)", marginLeft: 5 }}>({lvl})</span>}</>}
                        desc={t(THINKING_LEVEL_DESC_KEYS[lvl])}
                        onClick={() => { if (!isActive) onThinkingLevelChange(lvl); }}
                      />
                    );
                  })}
                </SheetSection>
              )}
              {/* Permission mode: the desktop strip's dropdown has no room here, so the phone
                  gets the same surface as a section. Not locked while running — session/set_mode
                  is a control-plane request the agent accepts mid-turn (same as desktop). */}
              {onSwitchPermissionMode && sessionCapabilities?.setPermissionMode && (
                <SheetSection
                  label={t("chat.sheetPermission")}
                  summary={permissionModeLabel(permissionMode, permissionModes, t)}
                  open={infoSheetSections.has("permission")}
                  onToggle={() => setInfoSheetSections((s) => { const n = new Set(s); if (n.has("permission")) n.delete("permission"); else n.add("permission"); return n; })}
                >
                  {permissionModeChoices(permissionModes, t).map((m) => (
                    <SheetOptionRow
                      key={m.value}
                      active={m.value === permissionMode}
                      label={m.label}
                      desc={m.hint}
                      onClick={() => { if (m.value !== permissionMode) void onSwitchPermissionMode(m.value); }}
                    />
                  ))}
                </SheetSection>
              )}
              {/* Tool preset (locked while running, same as the desktop dropdown) */}
              {onToolPresetChange && !isStreaming && (
                <SheetSection
                  label={t("chat.sheetTools")}
                  summary={toolPresetLabel}
                  open={infoSheetSections.has("tools")}
                  onToggle={() => setInfoSheetSections((s) => { const n = new Set(s); if (n.has("tools")) n.delete("tools"); else n.add("tools"); return n; })}
                >
                  {TOOL_PRESETS.map((lvl) => {
                    const preset = TOOL_PRESET_MAP[lvl];
                    const isActive = (toolPreset ?? "default") === preset;
                    let desc: string;
                    if (lvl === "chat-only") desc = t("chat.chatOnly");
                    else if (lvl === "read-only") desc = t("chat.readOnlyTools", { count: 4 });
                    else if (lvl === "default") desc = t("chat.builtInTools", { count: 4 });
                    else desc = t("chat.allBuiltInTools");
                    return (
                      <SheetOptionRow
                        key={lvl}
                        active={isActive}
                        label={lvl}
                        desc={desc}
                        onClick={() => { if (!isActive) onToolPresetChange(preset); }}
                      />
                    );
                  })}
                </SheetSection>
              )}
              {/* Compaction: tri-state single row (compacting→stop; queued→cancel; idle→compact) */}
              {onCompact && (
                <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "11px 14px", borderBottom: "1px solid color-mix(in srgb, var(--border) 60%, transparent)" }}>
                  <span style={{ flexShrink: 0, display: "inline-flex", width: 7, height: 7, borderRadius: 99, background: idleCtxColor, opacity: 0.75, animation: idleCtxBreathe }} />
                  <span style={{ flexShrink: 0, fontWeight: 600, fontSize: 13.5 }}>{t("chat.sheetCompact")}</span>
                  <button
                    type="button"
                    onClick={() => {
                      if (isCompacting) onAbortCompaction?.();
                      else if (compactQueued) onCancelCompactQueue?.();
                      else onCompact();
                    }}
                    style={{
                      marginLeft: "auto",
                      display: "inline-flex",
                      alignItems: "center",
                      gap: 5,
                      padding: "6px 12px",
                      background: isCompacting ? "rgba(239,68,68,0.08)" : compactQueued ? "rgba(217,119,6,0.1)" : "none",
                      border: `1px solid ${isCompacting ? "rgba(239,68,68,0.35)" : compactQueued ? "rgba(217,119,6,0.4)" : "var(--border)"}`,
                      borderRadius: 8,
                      color: isCompacting ? "var(--danger)" : compactQueued ? "var(--warning)" : idleCtxColor,
                      cursor: "pointer",
                      fontSize: 12,
                      fontWeight: 600,
                      whiteSpace: "nowrap",
                      animation: !isCompacting && !compactQueued ? idleCtxBreathe : undefined,
                    }}
                  >
                    {isCompacting ? t("chat.stopCompaction") : compactQueued ? t("chat.cancelCompactQueue") : t("chat.compactContext")}
                  </button>
                </div>
              )}
              {/* Sound: on/off switch row */}
              {onSoundToggle !== undefined && (
                <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "11px 14px", borderBottom: "1px solid color-mix(in srgb, var(--border) 60%, transparent)" }}>
                  <span style={{ flexShrink: 0, display: "inline-flex", width: 7, height: 7, borderRadius: 99, background: "var(--accent)", opacity: 0.75 }} />
                  <span style={{ flexShrink: 0, fontWeight: 600, fontSize: 13.5 }}>{t("chat.sheetSound")}</span>
                  <button
                    type="button"
                    role="switch"
                    aria-checked={soundEnabled}
                    aria-label={soundEnabled ? t("chat.disableSound") : t("chat.enableSound")}
                    onClick={onSoundToggle}
                    style={{
                      marginLeft: "auto",
                      display: "inline-flex",
                      alignItems: "center",
                      padding: 2,
                      width: 40,
                      height: 22,
                      background: soundEnabled ? "var(--accent)" : "var(--border)",
                      border: "none",
                      borderRadius: 99,
                      cursor: "pointer",
                      justifyContent: soundEnabled ? "flex-end" : "flex-start",
                      transition: "background 0.15s",
                    }}
                  >
                    <span style={{ width: 18, height: 18, borderRadius: 99, background: "#fff", display: "inline-flex", alignItems: "center", justifyContent: "center", fontSize: 9, color: "var(--text-muted)", fontWeight: 700 }} />
                  </button>
                  <span style={{ flexShrink: 0, fontSize: 12, color: "var(--text-muted)", minWidth: 16, textAlign: "center" }}>{soundEnabled ? t("chat.soundOn") : t("chat.soundOff")}</span>
                </div>
              )}
              {/* Queue: count + recall/export/import. v4 re-review (hidden when the
                  queue is empty, consistent with desktop):
                  the whole row hides when the queue is empty — the desktop
                  queue-keeper QueuePanel and the core fallback banner share the same
                  hasAny=queueCount>0||trashCount>0 gate; import is unaffected (the
                  queue-keeper import button in the bottom action area's
                  composerTools comes from the same source as desktop and is always
                  present). */}
              {(queueCount > 0 || trashCount > 0) && (onRecallQueue || onExportQueue || onStageImport) && (
                <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "11px 14px", borderBottom: "1px solid color-mix(in srgb, var(--border) 60%, transparent)", flexWrap: "wrap" }}>
                  <span style={{ flexShrink: 0, display: "inline-flex", width: 7, height: 7, borderRadius: 99, background: "var(--accent)", opacity: 0.75 }} />
                  <span style={{ flexShrink: 0, fontWeight: 600, fontSize: 13.5 }}>{t("chat.sheetQueue")}</span>
                  <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{t("chat.queued", { count: String(queueCount) })}</span>
                  <span style={{ marginLeft: "auto", display: "inline-flex", gap: 6 }}>
                    {onRecallQueue && (
                      <button type="button" onClick={() => { onRecallQueue(); setInfoSheetOpen(false); }} style={sheetMiniBtn()}>{t("chat.queueRecall")}</button>
                    )}
                    {onExportQueue && (
                      <button type="button" onClick={() => { void handleSheetQueueExport(); }} style={sheetMiniBtn()}>{t("chat.queueExport")}</button>
                    )}
                    {onStageImport && (
                      <button type="button" onClick={() => queueImportInputRef.current?.click()} style={sheetMiniBtn()}>{t("chat.queueImport")}</button>
                    )}
                  </span>
                </div>
              )}
              {/* Extension status: full ANSI statuses (where the desktop status rack ends up) */}
              {extensionStatuses.length > 0 && (
                <SheetSection
                  label={t("chat.sheetExtStatus")}
                  summary={String(extensionStatuses.length)}
                  open={infoSheetSections.has("extStatus")}
                  onToggle={() => setInfoSheetSections((s) => { const n = new Set(s); if (n.has("extStatus")) n.delete("extStatus"); else n.add("extStatus"); return n; })}
                >
                  <div style={{ fontSize: 11, lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                    <AnsiText text={extStatusLine} />
                  </div>
                </SheetSection>
              )}
              {/* Extension panels: full extensionWidgets (v2 gap closed — the widgets' home) */}
              {extensionWidgets.length > 0 && (
                <SheetSection
                  label={t("chat.sheetExtWidgets")}
                  summary={extensionWidgets.length === 1
                    ? `${extensionWidgets[0].key} · ${t(extensionWidgets[0].lines.length === 1 ? "chat.extensionWidgetLine" : "chat.extensionWidgetLines", { count: extensionWidgets[0].lines.length })}`
                    : String(extensionWidgets.length)}
                  open={infoSheetSections.has("extWidgets")}
                  onToggle={() => setInfoSheetSections((s) => { const n = new Set(s); if (n.has("extWidgets")) n.delete("extWidgets"); else n.add("extWidgets"); return n; })}
                >
                  <ExtensionWidgets variant="sheet" widgets={extensionWidgets} />
                </SheetSection>
              )}
              {/* Extension footer (upstream #2036): the desktop shelf draws it under the composer;
                  a phone has no room there, so it lives in this sheet like the statuses/widgets. */}
              {extFooterText && (
                <SheetSection
                  label={t("chat.sheetExtFooter")}
                  summary=""
                  open={infoSheetSections.has("extFooter")}
                  onToggle={() => setInfoSheetSections((s) => { const n = new Set(s); if (n.has("extFooter")) n.delete("extFooter"); else n.add("extFooter"); return n; })}
                >
                  <pre className="extension-footer" style={{ margin: 0, fontFamily: "var(--font-mono)", fontSize: 11, lineHeight: 1.5, whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>
                    <AnsiText text={extFooterText} />
                  </pre>
                </SheetSection>
              )}
                  </div>
                </div>
                <div className={`info-sheet-fade info-sheet-fade-top${infoSheetScrollCue.up ? " is-visible" : ""}`} aria-hidden="true" />
                <div className={`info-sheet-fade info-sheet-fade-bottom${infoSheetScrollCue.down ? " is-visible" : ""}`} aria-hidden="true" />
              </div>
              {/* v4 bottom action area: a 4-column equal-width icon-over-label
                  grid (WeChat "+" panel feel) — the core entries (camera / files /
                  commands, short labels: a phone sheet has no room for "Attach
                  files") plus the full composerTools slot (git-trace timeline /
                  queue-keeper import / toolbox / ports / archive). The slot is
                  rendered `labeled`, so an extension entry declaring a short
                  meta.label gets the same cell frame instead of a bare icon
                  button; equal columns keep every row aligned no matter how many
                  entries register. Pinned as a flex-column footer outside the
                  scroll body (never overlaps content); compressed height leaves
                  more room for the scroll area. */}
              <div className="info-sheet-actions" style={{ flexShrink: 0, background: "var(--bg-panel)", display: "grid", gridTemplateColumns: "repeat(4, minmax(0, 1fr))", alignItems: "stretch", gap: 6, padding: "8px 14px", borderTop: "1px solid color-mix(in srgb, var(--border) 60%, transparent)" }}>
                <button
                  type="button"
                  onClick={() => { setInfoSheetOpen(false); requestAnimationFrame(() => cameraInputRef.current?.click()); }}
                  style={SHEET_ACTION_CHIP_STYLE}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M23 19a2 2 0 0 1-2 2H3a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4l2-3h6l2 3h4a2 2 0 0 1 2 2z" /><circle cx="12" cy="13" r="4" /></svg>
                  {t("chat.camera")}
                </button>
                <button
                  type="button"
                  onClick={() => { setInfoSheetOpen(false); requestAnimationFrame(() => anyFileInputRef.current?.click()); }}
                  style={SHEET_ACTION_CHIP_STYLE}
                >
                  <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z" /><polyline points="14 2 14 8 20 8" /></svg>
                  {t("chat.attachFilesShort")}
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setInfoSheetOpen(false);
                    setInputValue("/");
                    requestAnimationFrame(() => { const ta = textareaRef.current; if (!ta) return; ta.focus(); ta.setSelectionRange(1, 1); });
                  }}
                  style={SHEET_ACTION_CHIP_STYLE}
                >
                  <span style={{ fontFamily: "var(--font-mono)", fontWeight: 700 }}>/</span>
                  {t("chat.insertCommandShort")}
                </button>
                <ExtSlot labeled name="composerTools" extra={{ sessionId, cwd, streaming: isStreaming, context: extSeamContext, compact: extSeamCompact, isMobile: true }} />
              </div>
            </div>
          </>
        )}
        </div>
        {primaryVariantMenu}
    </fieldset>
  );
});
// ============================================================================
// PermissionModeDropdown — runtime permission-mode switching for backend
// sessions (aligned with the cc-connect ModeSwitcher)
// ============================================================================

/** Fallback list for backends that can switch modes but declare no list of their own
 *  (`auto` included: qoder accepts it even though no static table had it). */
const PERMISSION_MODES: Array<{ value: string; label: string }> = [
  { value: "default", label: "Default" },
  { value: "acceptEdits", label: "Accept Edits" },
  { value: "plan", label: "Plan" },
  { value: "dontAsk", label: "Don't Ask" },
  { value: "bypassPermissions", label: "Bypass" },
  { value: "auto", label: "Auto" },
];

/** Localized label/description for the canonical permission-mode ids. Every ACP host we ship
 *  (claude-code / qoder / codebuddy / zcode) announces this same set with its **English**
 *  `name`/`description` strings, so rendering those verbatim left the whole mode menu
 *  untranslatable. Known ids go through `t()`; an id outside this table keeps the agent's own
 *  strings so a host that invents its own modes still renders exactly as it declares itself. */
const PERMISSION_MODE_KEYS: Record<string, { label: MessageKey; desc: MessageKey }> = {
  default: { label: "chat.permDefault", desc: "chat.permDefaultDesc" },
  acceptEdits: { label: "chat.permAcceptEdits", desc: "chat.permAcceptEditsDesc" },
  plan: { label: "chat.permPlan", desc: "chat.permPlanDesc" },
  dontAsk: { label: "chat.permDontAsk", desc: "chat.permDontAskDesc" },
  bypassPermissions: { label: "chat.permBypass", desc: "chat.permBypassDesc" },
  fullAccess: { label: "chat.permBypass", desc: "chat.permBypassDesc" },
  yolo: { label: "chat.permBypass", desc: "chat.permBypassDesc" },
  auto: { label: "chat.permAuto", desc: "chat.permAutoDesc" },
};

/** The mode options the composer offers: the agent's own declaration wins (it knows its set —
 *  ACP hosts announce different ones, qoder has no `plan`), the static table is the fallback.
 *  Labels/hints for known ids are localized (see `PERMISSION_MODE_KEYS`).
 *  Note: the id stays the value sent to the backend — only the text is translated. */
function permissionModeChoices(
  modes: Array<{ id: string; name?: string; description?: string }> | undefined,
  t: Translate,
): Array<{ value: string; label: string; hint?: string }> {
  if (!modes?.length) {
    return PERMISSION_MODES.map((m) => {
      const keys = PERMISSION_MODE_KEYS[m.value];
      return { value: m.value, label: keys ? t(keys.label) : m.label, hint: keys ? t(keys.desc) : undefined };
    });
  }
  return modes.map((m) => {
    const keys = PERMISSION_MODE_KEYS[m.id];
    return {
      value: m.id,
      label: keys ? t(keys.label) : (m.name || PERMISSION_MODES.find((f) => f.value === m.id)?.label || m.id),
      hint: keys ? t(keys.desc) : m.description,
    };
  });
}

/** Display label for the mode in effect ("—" when the backend has not reported one). */
function permissionModeLabel(
  current: string | undefined,
  modes: Array<{ id: string; name?: string; description?: string }> | undefined,
  t: Translate,
): string {
  if (!current) return "—";
  return permissionModeChoices(modes, t).find((m) => m.value === current)?.label ?? current;
}

function PermissionModeDropdownInner({ currentMode, modes, onSwitch }: {
  /** Undefined = the backend has not reported a mode (adopted/replayed session); never
   *  pretend it is "default" — that label was the original "it says Default but asks anyway". */
  currentMode?: string;
  modes?: Array<{ id: string; name?: string; description?: string }>;
  onSwitch: (mode: string) => boolean | Promise<boolean>;
}) {
  const [open, setOpen] = useState(false);
  /** Mode id being switched to (the backend answers asynchronously: echo event or rejection). */
  const [pending, setPending] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const ref = useRef<HTMLDivElement>(null);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);
  useEffect(() => {
    if (!open) return;
    const handler = (e: MouseEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("mousedown", handler);
    return () => document.removeEventListener("mousedown", handler);
  }, [open]);

  const { t } = useI18n();
  const options = permissionModeChoices(modes, t);
  const label = permissionModeLabel(currentMode, modes, t);

  const choose = async (mode: string) => {
    setOpen(false);
    if (mode === currentMode || pending) return;
    setError(null);
    setPending(mode);
    try {
      const ok = await onSwitch(mode);
      // A rejection is not an error state to hide: the label stays on the mode the agent
      // actually runs and the reason shows inline, so "clicked, nothing happened" is gone.
      if (!ok && alive.current) setError(mode);
    } catch (e) {
      if (alive.current) setError(mode);
      console.error("permission mode switch failed:", e);
    } finally {
      if (alive.current) setPending(null);
    }
  };

  return (
    <div ref={ref} style={{ position: "relative" }}>
      <button onClick={() => setOpen((v) => !v)} title={
        error ? t("chat.permTitleFailed", { mode: label, target: permissionModeLabel(error, modes, t) })
          : currentMode ? t("chat.permTitle", { mode: label })
            : t("chat.permTitleUnknown")
      }
        aria-busy={pending !== null}
        style={{
          display: "flex", alignItems: "center", gap: 5,
          padding: "6px 10px", height: 30,
          background: open ? "var(--bg-hover)" : "none", border: "none", borderRadius: 9,
          color: error ? "var(--danger, var(--warning))" : currentMode && currentMode !== "default" ? "var(--warning)" : "var(--text-muted)",
          cursor: pending ? "progress" : "pointer", fontSize: 12,
          opacity: pending ? 0.6 : 1,
          transition: "background 0.12s, color 0.12s",
        }}
      >
        <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2">
          <rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>
        </svg>
        <span>{pending ? `${permissionModeLabel(pending, modes, t)}…` : label}</span>
      </button>
      {open && (
        <div style={{
          position: "absolute", bottom: "calc(100% + 4px)", left: 0, minWidth: 180, maxWidth: 280,
          background: "var(--bg-panel)", border: "1px solid var(--border)", borderRadius: 8,
          boxShadow: "0 -4px 16px rgba(0,0,0,0.15)", zIndex: 130, overflow: "hidden",
        }}>
          {options.map((m) => (
            <button key={m.value} onClick={() => { void choose(m.value); }}
              disabled={pending !== null}
              style={{
                display: "block", width: "100%", padding: "7px 14px", textAlign: "left",
                background: m.value === currentMode ? "var(--bg-selected)" : "none",
                border: "none", cursor: pending ? "progress" : "pointer", fontSize: 12,
                color: m.value === currentMode ? "var(--accent)" : "var(--text)",
                fontWeight: m.value === currentMode ? 600 : 400,
              }}
            >
              {m.label}
              {m.hint && <span style={{ display: "block", fontSize: 10, color: "var(--text-dim)", marginTop: 2 }}>{m.hint}</span>}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
const PermissionModeDropdown = React.memo(PermissionModeDropdownInner);

// memo: while the AI streams, ChatWindow re-renders on every token (streamState
// reference changes), but every prop passed to this component is a stable
// reference (useCallback/useState/useMemo inside the hook) — with memo, the input
// box no longer re-renders along with the stream (performance + keeps controlled
// overwrites from interrupting voice/IME composition).
export const ChatInput = React.memo(ChatInputInner);