"use client";

import type { MessageKey } from "@/lib/i18n/types";
import { useEffect, useImperativeHandle, useLayoutEffect, useState, useCallback, useMemo, useRef, type KeyboardEvent as ReactKeyboardEvent, type MouseEvent as ReactMouseEvent, type ReactNode, type Ref, type RefObject, type UIEvent as ReactUIEvent } from "react";
import type { SessionInfo } from "@/lib/types";
import { listSessionFamilies, type SessionFamily, isHiddenRelation } from "@/lib/session-family";
import { subscribeRunningEvents, reconnectRunningEvents } from "@/lib/agent-running-events";
import { dispatchSessionRowContextMenu } from "@/lib/session-row-context-menu";
import { cancelHoverPrefetch, prefetchSessionView, prefetchSessionViewOnHover, selectWhenSessionViewReady } from "@/lib/session-view-prefetch";
import { getProjectActivity, getRecentProjects } from "@/lib/project-groups";
import { workspaceKeyOf } from "@/lib/workspace-memory";
import { loadHiddenWorkspaces, WORKSPACES_CHANGED_EVENT } from "@/lib/workspace-hide";
import { ExtSlot, useExtProvides, useExtSlotItems } from "./ExtSlots.tsx";
import { EXT_PROVIDES, type WorkspacePickerActionsProps } from "@/lib/ext/types";
import { apiUrl } from "@/lib/base-path";
import { fetchSessionsList, invalidateSessionsListCache } from "@/lib/sessions-client";
import { getDraftApi } from "@/lib/composer/draft-api";
import { dedupeFetch } from "@/lib/dedupe-fetch";
import { ensureHomeDir, getHomeDir } from "@/lib/home-dir";
import { missingCwdFromBody } from "@/lib/missing-cwd";
import {
  adjacentProjectMove,
  archivedFamilyIds,
  buildArchiveRows,
  buildSessionTree,
  familiesToArchive,
  familyIds,
  isFamilyArchived,
  isGroupExpanded,
  keepOutgoingGroupOpen,
  locateSessionRow,
  nextProjectKeysToRecord,
  showLessFamilies,
  showMoreFamilies,
  type SidebarProject,
  type SidebarRow,
} from "@/lib/session-tree";
import {
  forgetRetiredSidebarKeys,
  loadArchiveCollapsed,
  loadGroupExpansion,
  loadPinnedCollapsed,
  loadShowIgnoredFiles,
  loadSidebarTab,
  saveArchiveCollapsed,
  saveGroupExpansion,
  savePinnedCollapsed,
  saveShowIgnoredFiles,
  saveSidebarTab,
  type SidebarTab,
} from "@/lib/sidebar-prefs";
import {
  forkFailureMessage,
  projectNameMenuEntries,
  projectRenameRequest,
  sessionMenuEntries,
  type SessionMenuActionId,
  worktreeCreateFailure,
} from "@/lib/sidebar-actions";
import { shortenPath } from "@/lib/display-path";
import { splitBeforeForkSuffix } from "@/lib/session-fork-name";
import {
  mergeProjectChoices,
  newSessionContextKey,
  newSessionCwdIsGone,
  newSessionCwdOf,
  newSessionTargetForProject,
  projectForCwd,
  withProjectAlias,
  type NewSessionContext,
  type NewSessionOptions,
  type NewSessionTarget,
  type ProjectChoice,
  type WorktreeChoice,
} from "@/lib/new-session-context";
import {
  chunkForSessionUiRequests,
  MAX_PROJECT_ORDER_KEYS,
  MAX_SESSION_UI_IDS_PER_REQUEST,
  type ProjectMovePosition,
  type SessionUiStateRequest,
} from "@/lib/session-ui-state-shared";
import { countFaviconUnread, syncFaviconBadge } from "@/lib/favicon-badge";
import { focusIfLost, type FocusDocument } from "@/lib/stacked-dialog";
import { useDropReadMarks } from "@/hooks/useDropReadMarks";
import { noteRunningPoll } from "@/lib/page-debug";
import {
  applyUnreadMarksStorageEvent,
  createServerClock,
  manualMarkTime,
  needsRead,
  parseUnreadMarks,
  serializeUnreadMarks,
  unreadIdsOf,
  UNREAD_SESSIONS_STORAGE_KEY,
} from "@/lib/unread-markers";
import { isPageAttended, subscribePageAttention } from "@/lib/user-attention";
import { useFilesPlacement } from "@/hooks/useFilesPlacement";
import { useI18n } from "@/hooks/useI18n";
import { useIsMobile } from "@/hooks/useIsMobile";
import { useScrollbarVisibility } from "@/hooks/useScrollbarVisibility";
import { useSessionUiState } from "@/hooks/useSessionUiState";
import { DirectoryPicker } from "./DirectoryPicker.tsx";
import { DismissButton } from "./DismissButton.tsx";
import { FileExplorer, type FileExplorerHandle } from "./FileExplorer.tsx";
import { ProjectWorktreePicker, type ProjectWorktreePickerHandle, type WorktreeRemoval } from "./ProjectWorktreePicker.tsx";
import { SessionSearch } from "./SessionSearch.tsx";
import { SessionTree, sessionRowTitle, type SessionTreeReveal } from "./SessionTree.tsx";
import { SidebarMenu, type SidebarMenuAnchor, type SidebarMenuItem } from "./SidebarMenu.tsx";
import { SidebarToast, type SidebarToastAction, type SidebarToastData } from "./SidebarToast.tsx";
import {
  ArchiveIcon,
  ChangesIcon,
  CheckIcon,
  ChevronIcon,
  DotIcon,
  DotOutlineIcon,
  EyeIcon,
  FolderIcon,
  MessageIcon,
  ForkIcon,
  PencilIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  RefreshIcon,
  RestoreIcon,
  SearchIcon,
  TerminalIcon,
  TrashIcon,
  UploadIcon,
} from "./SidebarIcons.tsx";

interface FileManagerAvailability {
  supported: boolean;
  reason: string | null;
  platform: string;
}

// Server error codes with a translation; any other code is shown verbatim.
const FILE_MANAGER_ERROR_KEYS: Record<string, MessageKey> = {
  remote: "sidebar.openInExplorerRemoteOnly",
  "unsupported-platform": "sidebar.openInExplorerUnsupported",
  "no-desktop-session": "sidebar.openInExplorerNoDesktop",
  "no-bridge": "sidebar.openInExplorerNoBridge",
};

declare global {
  interface Window {
    piDesktop?: {
      selectDirectory: () => Promise<string | null>;
    };
  }
}

/** An icon button of the files tab's action row, under the project and worktree. */
function ToolbarIconButton({
  onClick,
  title,
  disabled,
  pressed,
  done,
  className,
  children,
}: {
  onClick: () => void;
  title: string;
  disabled?: boolean;
  /** A toggle's state: shown pressed (accent) and exposed as aria-pressed. */
  pressed?: boolean;
  /** Brief confirmation after an action (refresh). */
  done?: boolean;
  className?: string;
  children: ReactNode;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title}
      aria-pressed={pressed}
      className={`sidebar-tool-button${pressed ? " is-active" : ""}${done ? " is-done" : ""}${className ? ` ${className}` : ""}`}
    >
      {children}
    </button>
  );
}

function sessionListUrl(summary: boolean, force: boolean): string {
  if (summary) return apiUrl("/api/sessions?summary=1");
  if (force) return apiUrl("/api/sessions?force=1");
  return apiUrl("/api/sessions");
}

/** How a pick in the sidebar opens a session. */
export interface SelectSessionOptions {
  /** Leave a phone's drawer open: the sidebar has more to show (a fork's revealed row and its toast). */
  keepSidebarOpen?: boolean;
}

/** Full-list response shape lives in the shared network layer (`@/lib/sessions-client`):
 *  AppShell's restore fallback and the welcome page's recent-sessions widget share the
 *  same coalescing/TTL/ETag layer instead of firing their own bare full-list fetches. */
interface Props {
  selectedSessionId: string | null;
  onSelectSession: (session: SessionInfo, isRestore?: boolean, entryId?: string, blockIndex?: number, options?: SelectSessionOptions) => void;
  /** A side chat's search hit: its parent opens, then the side chat's tab. */
  onSelectSideChat: (session: SessionInfo) => void;
  /** projectKey: the target's project identity when it is known (a group's "+", the composer's bar). */
  onNewSession?: (sessionId: string, cwd: string, projectKey?: string | null, options?: NewSessionOptions) => void;
  /** What the bar above a fresh composer moves through (`SessionSidebarControl`). */
  controlRef?: Ref<SessionSidebarControl>;
  /** The sidebar's cwd as the bar above a fresh composer shows it; reported when that changes. */
  onNewSessionContextChange?: (context: NewSessionContext | null) => void;
  initialSessionId?: string | null;
  /** The initial ?session= id came from a side chat link: its tab, not the main chat, is pre-selected. */
  initialSessionLinked?: boolean;
  skipInitialProjectSelection?: boolean;
  onInitialRestoreDone?: () => void;
  refreshKey?: number;
  onSessionDeleted?: (sessionId: string) => void;
  selectedCwd?: string | null;
  onCwdChange?: (
    cwd: string | null,
    projectRoot?: string | null,
    projectKey?: string | null,
  ) => void;
  onOpenFile?: (filePath: string, fileName: string, options?: { sourceSessionId?: string | null; modeHint?: "diff" }) => void;
  onFileEntryMoved?: (from: string, to: string) => void;
  onFileEntryDeleted?: (path: string) => void;
  onOpenTerminal?: (cwd: string) => void;
  explorerRefreshKey?: number;
  onExplorerRefresh?: () => void;
  onAtMention?: (relativePath: string, isDir: boolean) => void;
  onAtMentions?: (entries: Array<{ path: string; isDir: boolean }>) => void;
  /** Full selected session object — used to render a client-side draft row when
   *  its id isn't on disk yet (aiti fork). pi only persists the .jsonl on the first assistant
   *  reply (SessionManager._persist returns early without an assistant message),
   *  so /api/sessions can't list it during that window. */
  selectedSession?: SessionInfo | null;
  /** Fallback when the URL ?session= id is not found in the local list (e.g. an empty session /
   *  an unindexed attach session): the host opens it by id (socket-first, in the background).
   *  options.initialRestore: the call originates from initial URL restore — on a host 404 it is
   *  used to clear the stale last-open record + immediately clear the URL; returning false means
   *  not found/failed (older hosts may return void; the caller then takes no failure action). */
  onOpenById?: (sessionId: string, options?: { initialRestore?: boolean }) => Promise<boolean> | void;
  /** Folder picked in the file explorer opens a folder tab (aiti fork folder tabs). */
  onOpenFolder?: (folderPath: string, folderName: string) => void;
  /** AppShell-owned ref bound to the FileExplorer (reveal folders); forwarded alongside the
   *  internal ref so both callers keep working. */
  fileExplorerRef?: Ref<FileExplorerHandle>;
  /** Fired when a session that is not currently selected finishes running.
  /** Fired when sessions that are not currently selected finish running.
   *  Lets the app play a cross-workspace completion tone. `since`: no earlier
   *  than the poll that last saw them running (a chime claim's bound, #1688). */
  onBackgroundTaskDone?: (sessionIds: string[], since: number) => void;
  /**
   * Sessions that finished while the tab was hidden (#1484): usually the
   * selected one, which `unreadSessionIds` excludes. Counted by the favicon
   * until the tab is opened again; never persisted, never dotted.
   */
  hiddenFinishedSessionIds?: Set<string>;
  onRunningSessionIdsChange?: (ids: Set<string>) => void;
  onSessionsChange?: (sessions: SessionInfo[]) => void;
}

/**
 * How the bar above a fresh composer (components/NewSessionContextBar.tsx)
 * moves it: the sidebar keeps the cwd and the project identity, so every
 * move goes through here, as the sidebar's own "+" buttons do.
 */
export interface SessionSidebarControl {
  /** Identity, then the sidebar's cwd, then `onNewSession`, as any new session. */
  startNewSessionIn(target: NewSessionTarget): void;
  /** The header "+" (Ctrl+Alt+N too): false when the sidebar has no folder to start in; true also when it asks for one because that folder is gone. */
  startNewSession(): boolean;
  /**
   * Opens the folder picker; the validated folder goes to `onPicked`, which
   * decides whether to start there. Focus goes back to `returnFocusTo` when
   * the picker closes without moving the composer.
   */
  openFolderForNewSession(onPicked: (target: NewSessionTarget) => void, returnFocusTo: HTMLElement | null): void;
  /** "Use default directory": today's ~/pi-cwd folder, validated as the folder picker's, goes to `onPicked`. */
  openDefaultDirectoryForNewSession(onPicked: (target: NewSessionTarget) => void): void;
  /** Lists the worktrees of the sidebar's cwd again (the composer's worktree menu opening). */
  refreshWorktrees(): void;
  /** Creates a worktree of `project` and lists it at once; the caller starts the session in it. */
  createWorktree(project: ProjectChoice, branch: string): Promise<{ path: string } | { error: string }>;
}

type WorktreeEntry = WorktreeChoice;

interface WorktreeState {
  /** The cwd this data was fetched for — guards against stale responses */
  forCwd: string;
  projectRoot: string;
  /** Stable server-computed identity; never derive OS path semantics here. */
  projectKey: string;
  isGit: boolean;
  /** False when forCwd is a repo subdirectory — the switcher is hidden there
   *  because subdir sessions keep their own project identity */
  isTopLevel: boolean;
  /** Canonical path of the checkout containing forCwd, resolved server-side. */
  currentWorktreePath: string | null;
  worktrees: WorktreeEntry[];
}

interface ProjectSelection {
  root: string;
  key: string;
}

interface ValidatedProject {
  cwd: string;
  root: string;
  key: string;
}

type SessionRow = Extract<SidebarRow, { kind: "session" }>;

/** The one popup menu of the sidebar; kept here, above the virtualized rows. */
type SidebarMenuState =
  | { kind: "row"; row: SessionRow; anchor: SidebarMenuAnchor; opener: HTMLElement | null }
  | { kind: "group"; project: SidebarProject; olderCount: number; allCount: number; anchor: SidebarMenuAnchor; opener: HTMLElement }
  | { kind: "archive-group"; project: SidebarProject; anchor: SidebarMenuAnchor; opener: HTMLElement };

const LAST_CUSTOM_CWD_STORAGE_KEY = "pi-web:last-custom-cwd";
const RUNNING_SESSIONS_POLL_MS = 15000; // aiti fork: slow fallback polling — the SSE main channel (agent-running-events) carries running-state changes; this only actually requests when the SSE heartbeat goes silent
const RUNNING_SSE_FRESH_MS = 45_000; // heartbeat is 30s; any frame seen within 45s = SSE healthy, skip the fallback poll
// While the SSE is healthy the full poll (awaiting-input badges, ui revisions) still runs, just
// slowly: the SSE running frames carry no awaiting/ui-state fields, so upstream's parked-dialog
// badge reconciles at this cadence instead of the fallback interval.
const RUNNING_RECONCILE_POLL_MS = 60_000;
const SESSION_DETAILS_HYDRATION_DELAY_MS = 750;
// How long the running poll leaves an unknown list version to the first summary (a cold disk).
const INITIAL_SUMMARY_WAIT_MS = 15_000;
/** "Archive sessions older than 7 days" in a project's menu. */
const ARCHIVE_OLDER_THAN_MS = 7 * 24 * 60 * 60 * 1000;
const TOAST_TITLE_MAX = 28;

const SESSION_ACTION_LABEL_KEYS: Record<SessionMenuActionId, MessageKey> = {
  pin: "sidebar.pin",
  unpin: "sidebar.unpin",
  rename: "sidebar.rename",
  fork: "sidebar.fork",
  "mark-read": "sidebar.markRead",
  "mark-unread": "sidebar.markUnread",
  archive: "sidebar.archive",
  unarchive: "sidebar.unarchive",
  delete: "sidebar.delete",
};

function sessionActionIcon(id: SessionMenuActionId): ReactNode {
  switch (id) {
    case "pin": return <PinIcon />;
    case "unpin": return <PinOffIcon />;
    case "rename": return <PencilIcon />;
    case "fork": return <ForkIcon />;
    case "mark-read": return <DotOutlineIcon />;
    case "mark-unread": return <DotIcon />;
    case "archive": return <ArchiveIcon />;
    case "unarchive": return <RestoreIcon />;
    case "delete": return <TrashIcon />;
  }
}

function loadLastCustomCwd(): string {
  if (typeof window === "undefined") return "";
  try {
    return window.localStorage.getItem(LAST_CUSTOM_CWD_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

function saveLastCustomCwd(cwd: string): void {
  if (typeof window === "undefined") return;
  try {
    window.localStorage.setItem(LAST_CUSTOM_CWD_STORAGE_KEY, cwd);
  } catch {
    // Persistence is best-effort.
  }
}

/**
 * The running set for a polled id list: `previous` itself while it holds the
 * same ids. A new set on every poll would rebuild every tree row (memoized
 * by identity) and re-run everything that watches the set, for nothing.
 */
export function sameIdsOr(previous: Set<string>, ids: readonly string[]): Set<string> {
  const next = new Set(ids);
  if (next.size !== previous.size) return next;
  for (const id of next) {
    if (!previous.has(id)) return next;
  }
  return previous;
}

function loadUnreadMarks(): Map<string, number> {
  if (typeof window === "undefined") return new Map();
  try {
    return parseUnreadMarks(window.localStorage.getItem(UNREAD_SESSIONS_STORAGE_KEY));
  } catch {
    return new Map();
  }
}

function saveUnreadMarks(marks: ReadonlyMap<string, number>): void {
  if (typeof window === "undefined") return;
  try {
    const value = serializeUnreadMarks(marks);
    if (value === null) window.localStorage.removeItem(UNREAD_SESSIONS_STORAGE_KEY);
    else window.localStorage.setItem(UNREAD_SESSIONS_STORAGE_KEY, value);
  } catch {
    // ignore storage quota / privacy-mode errors
  }
}


/** Temporary id for a session that does not exist yet: pi is spawned lazily
 *  when the user sends the first message, so no backend call is needed. */
function createTempSessionId(): string {
  return typeof crypto.randomUUID === "function"
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
}

/** `title` cut to `max` code points and an ellipsis: an emoji is never cut in half. */
function shortTitle(title: string, max: number): string {
  const points = Array.from(title);
  return points.length > max ? `${points.slice(0, max).join("")}…` : title;
}

/** The element that has focus, for the folder picker to give it back to (Ctrl+Alt+N's composer). */
function focusedElement(): HTMLElement | null {
  const active = document.activeElement;
  return active instanceof HTMLElement && active !== document.body ? active : null;
}

/**
 * focusIfLost, also when focus is still on an element that is no longer
 * rendered (in a view just hidden): browsers move it to <body> only at their
 * next rendering update, so it does not count as lost yet.
 */
function focusIfHidden(target: HTMLElement | null): void {
  const active = document.activeElement;
  if (target && active instanceof HTMLElement && active !== document.body && active.getClientRects().length === 0) {
    target.focus({ preventScroll: true });
    return;
  }
  focusIfLost(document, target);
}

/** A menu placed below (or above) a button, lined up with one of its edges. */
/**
 * How much of the toolbar row's labels fit (`data-fit`, app/sidebar.css):
 * all (0), New's + alone (1), the tabs' icons too (2). Measured, not a fixed
 * width, since the labels' widths change with the language; on the row
 * itself, before paint, again whenever it resizes or `labels` change.
 */
function useHeaderFit(ref: RefObject<HTMLElement | null>, labels: string): void {
  useLayoutEffect(() => {
    const header = ref.current;
    if (!header) return;
    const fit = () => {
      for (const level of ["0", "1", "2"]) {
        header.dataset.fit = level;
        if (header.scrollWidth <= header.clientWidth) return;
      }
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(header);
    return () => observer.disconnect();
  }, [ref, labels]);
}

function buttonAnchor(element: HTMLElement, align: "start" | "end"): SidebarMenuAnchor {
  const rect = element.getBoundingClientRect();
  return { kind: "rect", rect: { left: rect.left, top: rect.top, right: rect.right, bottom: rect.bottom }, align };
}

export function SessionSidebar({ selectedSessionId, selectedSession, onSelectSession, onSelectSideChat, onNewSession, controlRef, onNewSessionContextChange, initialSessionId, initialSessionLinked, skipInitialProjectSelection, onInitialRestoreDone, onOpenById, refreshKey, onSessionDeleted, selectedCwd: selectedCwdProp, onCwdChange, onOpenFile, onOpenFolder, onFileEntryMoved, onFileEntryDeleted, onOpenTerminal, explorerRefreshKey, onExplorerRefresh, onAtMention, onAtMentions, fileExplorerRef: fileExplorerRefProp, onBackgroundTaskDone, hiddenFinishedSessionIds, onRunningSessionIdsChange, onSessionsChange }: Props) {
  const { t } = useI18n();
  const isMobile = useIsMobile();
  const [allSessions, setAllSessions] = useState<SessionInfo[]>([]);
  // Tracked in a ref only: the version is compared against the polled value to
  // decide whether the list needs reloading, and no render reads it.
  const sessionListVersionRef = useRef<number | null>(null);
  const sessionLoadIdRef = useRef(0);
  // While the first summary list is in flight, the running poll must not take the
  // unknown list version for an invalidation and supersede it with a full scan.
  // Bounded: a summary request that stalls (a dropped phone connection) must not
  // keep the poll from loading the list forever.
  const initialSummaryStartedAtRef = useRef<number | null>(null);
  const [loading, setLoading] = useState(true);
  // The first paint lists summary rows (their time is the file's mtime); the
  // project order is first saved from the full details.
  const [sessionDetailsLoaded, setSessionDetailsLoaded] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [selectedCwd, setSelectedCwd] = useState<string | null>(null);
  const [homeDir, setHomeDir] = useState<string>("");
  // Open for the files tab's project list, or for the composer's bar ("new-session").
  const [customPathOpen, setCustomPathOpen] = useState<false | "files" | "new-session">(false);
  const [customPathValue, setCustomPathValue] = useState(loadLastCustomCwd);
  const [customPathError, setCustomPathError] = useState<string | null>(null);
  const [customPathValidating, setCustomPathValidating] = useState(false);
  const [validatedProject, setValidatedProject] = useState<ValidatedProject | null>(null);
  // The files tab's project and worktree picker.
  const filesPickerRef = useRef<ProjectWorktreePickerHandle>(null);
  const [worktreeState, setWorktreeState] = useState<WorktreeState | null>(null);
  const [worktreeLoadingCwd, setWorktreeLoadingCwd] = useState<string | null>(null);
  /**
   * The cwd whose worktree listing answered that its folder is gone, or that
   * it is a removed worktree whose folder still stands: no place for a new session.
   */
  const [removedCwd, setRemovedCwd] = useState<string | null>(null);
  const [explorerKey, setExplorerKey] = useState(0);
  const [explorerUploadBusy, setExplorerUploadBusy] = useState(false);
  const [fileSearchOpen, setFileSearchOpen] = useState(false);
  const [sessionSearchOpen, setSessionSearchOpen] = useState(false);
  const [sessionSearchQuery, setSessionSearchQuery] = useState("");
  const [changesCount, setChangesCount] = useState(0);
  const [changesCollapsed, setChangesCollapsed] = useState(true);
  const [showIgnoredFiles, setShowIgnoredFiles] = useState(false);
  const [explorerRefreshDone, setExplorerRefreshDone] = useState(false);
  const [fileManager, setFileManager] = useState<FileManagerAvailability | null>(null);
  const [fileManagerError, setFileManagerError] = useState<string | null>(null);
  const [runningSessionIds, setRunningSessionIds] = useState<Set<string>>(() => new Set());
  const [awaitingInputSessionIds, setAwaitingInputSessionIds] = useState<Set<string>>(() => new Set());
  // Sessions whose subagents can still report back with a run there: not done yet (#1434).
  const [subagentsActiveSessionIds, setSubagentsActiveSessionIds] = useState<Set<string>>(() => new Set());
  // This browser's unread markers, each dated on the server's clock (lib/unread-markers.ts).
  const [unreadMarks, setUnreadMarks] = useState<Map<string, number>>(() => loadUnreadMarks());
  const previousRunningSessionIdsRef = useRef<Set<string>>(new Set());
  const previousActiveSessionIdsRef = useRef<Set<string>>(new Set());
  // When (this page's clock) the running set was last observed (`latest`),
  // and the observation before it (`before`). A completion shows in the
  // latest answer, so `before` is the last time its session was seen running:
  // its marker is dated then, no later than the run's end, so a read written
  // at that end covers it, and a read written earlier in the run does not.
  const runningObservedAtRef = useRef<{ latest: number | null; before: number | null }>({ latest: null, before: null });
  const serverClockRef = useRef<ReturnType<typeof createServerClock> | null>(null);
  serverClockRef.current ??= createServerClock();
  // Selected sessions whose run finished while nobody was looking at the
  // page: read as soon as someone is (subscribePageAttention below).
  const pendingReadIdsRef = useRef(new Set<string>());
  const readsInFlightRef = useRef(new Set<string>());
  const currentSuppressedCompletionSessionIdsRef = useRef<Set<string>>(new Set());
  const previousSuppressedCompletionSessionIdsRef = useRef<Set<string>>(new Set());
  // Once polling has delivered a snapshot it is the source of truth for
  // running state; late /api/sessions responses must not overwrite it.
  const runningPollAuthoritativeRef = useRef(false);
  const detailsHydrationTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const explorerRefreshTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const fileExplorerRef = useRef<FileExplorerHandle>(null);
  // aiti fork: forward the internal handle to the AppShell-owned ref (reveal folders), so both
  // the internal callers and the host ref see the same FileExplorer instance.
  useImperativeHandle(fileExplorerRefProp, () => fileExplorerRef.current as FileExplorerHandle);

  // Sessions | Files. Both panels stay mounted; only the active one is shown.
  // The tab, the group choices and the pinned section start as the server
  // renders them and are restored from browser storage after hydration.
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>("sessions");
  const sessionsTabRef = useRef<HTMLButtonElement>(null);
  const filesTabRef = useRef<HTMLButtonElement>(null);
  const sessionsPanelRef = useRef<HTMLDivElement>(null);
  const filesPanelRef = useRef<HTMLDivElement>(null);
  const panelScrollTopsRef = useRef(new WeakMap<Element, number>());
  // Project groups: explicit expand/collapse choices, how many families "show
  // more" has revealed per group (SHOW_MORE_STEP a click), the pinned section,
  // the archive view.
  const [groupExpansion, setGroupExpansion] = useState<Readonly<Record<string, boolean>>>({});
  const [moreShown, setMoreShown] = useState<Readonly<Record<string, number>>>({});
  const [pinnedCollapsed, setPinnedCollapsed] = useState(false);
  const [archiveView, setArchiveView] = useState(false);
  // True once the mount effect below has put the browser's folds back: set
  // in the same batch, so a render that has it has them too.
  const [sidebarPrefsRestored, setSidebarPrefsRestored] = useState(false);
  /** Project keys whose archive view groups start folded (upstream #1351 follow-up). */
  const [archiveCollapsed, setArchiveCollapsed] = useState<readonly string[]>([]);
  // Row states that must survive virtualization live here, not in the rows.
  const [renamingRootId, setRenamingRootId] = useState<string | null>(null);
  const [renamingProjectKey, setRenamingProjectKey] = useState<string | null>(null);
  const [confirmDeleteRootId, setConfirmDeleteRootId] = useState<string | null>(null);
  const [menu, setMenu] = useState<SidebarMenuState | null>(null);
  // A row the main tree should scroll to (a fork's new row); see
  // SessionTreeReveal. Held until the tree says it is done with it.
  const [treeReveal, setTreeReveal] = useState<SessionTreeReveal | null>(null);
  const treeRevealIdRef = useRef(0);
  const handleRevealHandled = useCallback((id: number) => {
    setTreeReveal((current) => (current?.id === id ? null : current));
  }, []);
  const selectedSessionIdRef = useRef(selectedSessionId);
  selectedSessionIdRef.current = selectedSessionId;
  const [toast, setToast] = useState<SidebarToastData | null>(null);
  const toastIdRef = useRef(0);
  const [uiWriteFailures, setUiWriteFailures] = useState(0);
  const shownUiWriteFailuresRef = useRef(0);
  // Focus to hand to the files tab once it shows (the control that moved
  // there was in the sessions tab, which hides with its focus).
  const filesTabFocusRef = useRef<"project-button" | "project-list" | null>(null);
  const contextMenuFocusRef = useRef<HTMLElement | null>(null);
  // The composer's "Open another project…": where the validated folder goes,
  // and the control focus returns to when the composer does not move.
  const folderPickRef = useRef<((target: NewSessionTarget) => void) | null>(null);
  const folderReturnFocusRef = useRef<HTMLElement | null>(null);

  // Focus to settle once a change is on the page, after the control that had
  // it went away with that change (a toast's button, a delete confirmation's
  // Cancel, the folder picker). Only focus that fell to <body> moves
  // (focusIfLost): focus the user put elsewhere stays.
  const focusAfterCommitRef = useRef<(() => HTMLElement | null) | null>(null);
  const [focusRequest, setFocusRequest] = useState(0);
  const focusAfterCommit = useCallback((target: () => HTMLElement | null) => {
    focusAfterCommitRef.current = target;
    setFocusRequest((count) => count + 1);
  }, []);
  useEffect(() => {
    const target = focusAfterCommitRef.current;
    focusAfterCommitRef.current = null;
    if (target) focusIfLost(document, target());
  }, [focusRequest]);
  // Pins, archive and project order: pi-web's own state, kept on the server for every window.
  const {
    state: uiState,
    loaded: uiStateLoaded,
    synced: uiStateSynced,
    error: uiStateError,
    apply: applyUiStateRequest,
    snapshot: snapshotUiState,
    noteRevision: noteUiRevision,
  } = useSessionUiState();

  // Reads shared across browsers (#1559, lib/unread-markers.ts): the rows
  // show this browser's markers that no read covers, and a new read drops
  // the ones it covers.
  const readAt = uiState.readAt;
  const unreadSessionIds = useMemo(() => unreadIdsOf(unreadMarks, readAt), [unreadMarks, readAt]);
  useDropReadMarks(setUnreadMarks, readAt);

  // What the read triggers below read when they fire: an input, a poll's
  // answer, a selection; never a closure from an older render.
  const readContextRef = useRef({ allSessions, readAt, unreadMarks, runningSessionIds, subagentsActiveSessionIds });
  readContextRef.current = { allSessions, readAt, unreadMarks, runningSessionIds, subagentsActiveSessionIds };

  // Records on the server that someone looking at a page has seen `ids`. In
  // the background: a refused write shows no toast, and the next look tries again.
  const sendRead = useCallback((ids: readonly string[]) => {
    const inFlight = readsInFlightRef.current;
    const wanted = [...new Set(ids)].filter((id) => !inFlight.has(id));
    if (wanted.length === 0) return;
    for (const id of wanted) inFlight.add(id);
    void applyUiStateRequest({ action: "read", ids: wanted }).then((ok) => {
      for (const id of wanted) {
        inFlight.delete(id);
        if (ok) pendingReadIdsRef.current.delete(id);
      }
    });
  }, [applyUiStateRequest]);

  // A look at `id` (opening it, coming back to the page on it) is a read
  // when someone is looking, the session is not running (its end is read on
  // its own, below) and there is something new to read.
  const readIfSeen = useCallback((id: string, marked: boolean) => {
    const context = readContextRef.current;
    if (context.runningSessionIds.has(id) || context.subagentsActiveSessionIds.has(id)) return;
    if (!isPageAttended()) {
      // Opened with nobody at the page (a tab the browser restored): the
      // marker this page held goes, but the read waits for someone to look.
      if (marked) pendingReadIdsRef.current.add(id);
      return;
    }
    const session = context.allSessions.find((item) => item.id === id);
    const modifiedMs = session ? Date.parse(session.modified) : Number.NaN;
    const last = context.readAt && Object.prototype.hasOwnProperty.call(context.readAt, id) ? context.readAt[id] : undefined;
    if (needsRead({
      readAt: last,
      modifiedMs: Number.isFinite(modifiedMs) ? modifiedMs : undefined,
      marked,
      pending: pendingReadIdsRef.current.has(id),
    })) {
      sendRead([id]);
    }
  }, [sendRead]);

  // Someone is at the page again (the first input, a return after a while
  // away): the session on screen has been seen.
  useEffect(() => subscribePageAttention(() => {
    const id = selectedSessionIdRef.current;
    if (id) readIfSeen(id, false);
  }), [readIfSeen]);

  // The explorer's scroll container is always mounted (empty without a cwd),
  // so the scrollbar hook stays bound to the element that is on the page.
  const headerRef = useRef<HTMLDivElement>(null);
  const explorerScrollRef = useRef<HTMLDivElement>(null);
  useScrollbarVisibility(explorerScrollRef);

  // Browser storage is unavailable during server rendering. Restore the
  // sidebar preferences after hydration: read in a state initializer, a saved
  // Files tab would make the first client render differ from the server's
  // HTML (a hydration error, and the server markup thrown away).
  useEffect(() => {
    const tab = loadSidebarTab();
    if (tab !== "sessions") setSidebarTab(tab);
    const groups = loadGroupExpansion();
    if (Object.keys(groups).length > 0) setGroupExpansion(groups);
    if (loadPinnedCollapsed()) setPinnedCollapsed(true);
    const archiveFolds = loadArchiveCollapsed();
    if (archiveFolds.length > 0) setArchiveCollapsed(archiveFolds);
    if (loadShowIgnoredFiles()) setShowIgnoredFiles(true);
    setSidebarPrefsRestored(true);
    forgetRetiredSidebarKeys();
  }, []);

  // aiti fork: green-flash feedback on a successful manual refresh (button glows briefly).
  const [manualRefreshDone, setSessionRefreshDone] = useState(false);
  const manualRefreshDoneTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const loadSessions = useCallback(async (showLoading = false, force = false, summary = false, alongside?: () => void): Promise<boolean> => {
    const loadId = ++sessionLoadIdRef.current;
    try {
      if (showLoading) setLoading(true);
      // aiti fork: the network layer goes through module-level fetchSessionsList — concurrent
      // triggers from multiple points/timings send only one real request, repeats within the TTL
      // reuse the last result, and non-forced full requests get ETag/304 empty transfers.
      const data = await fetchSessionsList(sessionListUrl(summary, force), force);
      if (loadId !== sessionLoadIdRef.current) return false;
      sessionListVersionRef.current = data.sessionListVersion;
      setAllSessions(data.sessions);
      alongside?.();
      // A summary row whose file changed since the last scan is the only one
      // without its details; the others were checked against their file's stat.
      const needsDetails = data.sessions.some((session) => session.detailsPending === true);
      if (!summary || !needsDetails) setSessionDetailsLoaded(true);
      // Treat the fetched running set as an initial fallback only. Once the
      // lightweight poll is live, a slow session-list fetch cannot overwrite it.
      if (!runningPollAuthoritativeRef.current) {
        currentSuppressedCompletionSessionIdsRef.current = new Set(
          data.completionNotificationSuppressedSessionIds ?? [],
        );
        runningObservedAtRef.current = { latest: Date.now(), before: runningObservedAtRef.current.latest };
        setRunningSessionIds((previous) => sameIdsOr(previous, data.runningSessionIds ?? []));
        setAwaitingInputSessionIds((previous) => sameIdsOr(previous, data.awaitingInputSessionIds ?? []));
      }
      // Drop markers for deleted sessions and for hidden family members
      // (subagents, side chats), whose completion is intentionally silent
      // even if an older client marked them unread.
      const unreadEligibleIds = new Set(
        data.sessions
          .filter((session) => !isHiddenRelation(session.relation))
          .map((session) => session.id),
      );
      setUnreadMarks((prev) => {
        if (prev.size === 0) return prev;
        const next = new Map([...prev].filter(([id]) => unreadEligibleIds.has(id)));
        return next.size === prev.size ? prev : next;
      });
      setError(null);
      // aiti fork: manual-refresh green flash (success feedback on the button).
      if (force) {
        setSessionRefreshDone(true);
        if (manualRefreshDoneTimer.current) clearTimeout(manualRefreshDoneTimer.current);
        manualRefreshDoneTimer.current = setTimeout(() => setSessionRefreshDone(false), 1200);
      }
      return needsDetails;
    } catch (e) {
      if (loadId === sessionLoadIdRef.current) setError(String(e));
      return false;
    } finally {
      if (loadId === sessionLoadIdRef.current) setLoading(false);
    }
  }, []);

  const initialLoadDone = useRef(false);
  useEffect(() => {
    const isFirst = !initialLoadDone.current;
    initialLoadDone.current = true;
    let active = true;

    if (isFirst) {
      // Header/stat metadata is enough to select the URL session and paint the
      // sidebar. Hydrate exact counts, names, and first messages once the
      // selected chat has had a chance to start loading, and only when the
      // summary has rows a full scan still owes.
      initialSummaryStartedAtRef.current = Date.now();
      void loadSessions(true, false, true).then((needsDetails) => {
        initialSummaryStartedAtRef.current = null;
        if (!active || !needsDetails) return;
        detailsHydrationTimerRef.current = setTimeout(() => {
          detailsHydrationTimerRef.current = null;
          if (active) void loadSessions(false, true);
        }, SESSION_DETAILS_HYDRATION_DELAY_MS);
      });
    } else {
      // Every refreshKey bump follows a change the server already invalidated
      // the list for (a run's agent_end, a fork, a delete, a name, a new
      // session). Forcing would rescan again and bump the version, so every
      // other open tab would reload the list once more.
      void loadSessions();
    }

    return () => {
      active = false;
      if (detailsHydrationTimerRef.current) {
        clearTimeout(detailsHydrationTimerRef.current);
        detailsHydrationTimerRef.current = null;
      }
    };
  }, [loadSessions, refreshKey]);

  // Only the server can raise a file-manager window, and only when the browser
  // runs on that same machine. Ask it once so the button can pick the right
  // label (Explorer / Finder / generic) and disable itself when unavailable.
  useEffect(() => {
    let cancelled = false;
    fetch(apiUrl("/api/open-in-explorer"))
      .then((res) => res.ok ? res.json() as Promise<FileManagerAvailability> : null)
      .then((data) => { if (!cancelled && data) setFileManager(data); })
      .catch(() => {});
    return () => { cancelled = true; };
  }, []);

  // A failure belongs to the project it happened on.
  useEffect(() => {
    setFileManagerError(null);
  }, [selectedCwd, selectedCwdProp]);

  const openInFileManager = useCallback(async () => {
    const dir = selectedCwd ?? selectedCwdProp;
    if (!dir) return;
    try {
      const res = await fetch(apiUrl("/api/open-in-explorer"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: dir }),
      });
      if (res.ok) {
        setFileManagerError(null);
        return;
      }
      const data = await res.json().catch(() => ({})) as { error?: string };
      setFileManagerError(data.error ?? `HTTP ${res.status}`);
    } catch (error) {
      setFileManagerError(error instanceof Error ? error.message : String(error));
    }
  }, [selectedCwd, selectedCwdProp]);

  const fileManagerLabel = t(
    fileManager?.platform === "darwin"
      ? "sidebar.openInFinder"
      : fileManager?.platform === "win32"
        ? "sidebar.openInExplorer"
        : "sidebar.openInFileManager",
  );
  const fileManagerUnavailable = fileManager?.supported === false;
  const fileManagerErrorMessage = fileManagerError
    ? t(FILE_MANAGER_ERROR_KEYS[fileManagerError] ?? fileManagerError)
    : null;

  // Persist unread markers so they survive a browser refresh before the user
  // has actually opened the completed session.
  useEffect(() => {
    saveUnreadMarks(unreadMarks);
  }, [unreadMarks]);

  // Another tab's read or mark-unread of the same session: its localStorage
  // write is the only cross-tab notice there is, and the browser fires the
  // storage event only in the tabs that did not write. Without adopting the
  // written set here, a session read in the other tab keeps its dot in this
  // one, and this tab's next local write would persist the stale marker
  // again, resurrecting it everywhere after a refresh.
  useEffect(() => {
    const onStorage = (event: StorageEvent) => applyUnreadMarksStorageEvent(event, setUnreadMarks);
    window.addEventListener("storage", onStorage);
    return () => window.removeEventListener("storage", onStorage);
  }, []);

  useEffect(() => {
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;

    const clearTimer = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };

    let es: (() => void) | null = null; // aiti fork: broker unsubscribe (page-level singleton connection)
    let lastSseFrameAt = 0; // time of the last SSE frame (data/heartbeat); 0 = never received

    const schedule = () => {
      clearTimer();
      if (stopped || document.visibilityState !== "visible") return;
      // SSE healthy → slow reconcile cadence (awaiting badges / ui revisions); SSE silent →
      // the fast fallback interval takes over the running set too.
      const healthy = Date.now() - lastSseFrameAt < RUNNING_SSE_FRESH_MS;
      timer = setTimeout(() => void poll(), healthy ? RUNNING_RECONCILE_POLL_MS : RUNNING_SESSIONS_POLL_MS);
    };

    // SSE main channel (aiti fork): running/events pushes running-state changes (the server
    // broadcasts only on change; no more fast polling every 2.5s). Any received event is treated
    // as an authoritative snapshot.
    // The connection is a page-level singleton (subscribeRunningEvents) — this component has
    // multiple instances under desktop/mobile dual rendering, and per-instance connections once
    // exhausted the HTTP/1.1 per-host pool of 6 (all media requests pended).
    const connectSSE = () => {
      if (stopped || es) return;
      es = subscribeRunningEvents((kind, data) => {
        if (stopped) return;
        if (kind === "heartbeat") { lastSseFrameAt = Date.now(); return; }
        if (kind === "error") {
          // HTTP non-2xx (4xx/5xx, e.g. a 502 right as the bridge restarts): EventSource enters
          // CLOSED and stops auto-retrying — an explicit rebuild is needed (3s delay inside the
          // broker, avoiding a high-frequency 4xx loop).
          reconnectRunningEvents();
          return;
        }
        // Data frame: any frame is proof of liveness
        lastSseFrameAt = Date.now();
        if (data && data.type === "running" && Array.isArray(data.runningSessionIds)) {
          runningPollAuthoritativeRef.current = true;
          setRunningSessionIds((previous) => sameIdsOr(previous, data.runningSessionIds ?? []));
          // Future-proof: if the frame ever carries the upstream fields, take them too.
          const frame = data as { awaitingInputSessionIds?: string[] };
          if (Array.isArray(frame.awaitingInputSessionIds)) {
            setAwaitingInputSessionIds((previous) => sameIdsOr(previous, frame.awaitingInputSessionIds ?? []));
          }
        }
      });
    };

    // Fallback/reconcile snapshot: with a healthy SSE it only refreshes the fields the running
    // frames don't carry (awaiting-input badges, ui revisions, list version); when the SSE goes
    // silent (disconnected/half-open/4xx) it also re-syncs the running set. Always aligns on
    // return to foreground.
    const poll = async () => {
      if (stopped || document.visibilityState !== "visible") return;
      const current = new AbortController();
      controller?.abort();
      controller = current;
      // The debug panel's record of this poll (noteRunningPoll() in the finally): the request
      // alone, up to its answer, without the session-list reload that may follow.
      const startedAt = Date.now();
      let answeredAt: number | null = null;
      let outcome: "ok" | "error" | "aborted" = "error";
      let httpStatus: number | null = null;
      try {
        // dedupeFetch (aiti fork): desktop/mobile dual instances + fallback snapshots before the
        // SSE health clock is established coalesce within the same window.
        const res = await dedupeFetch(apiUrl("/api/agent/running"), {
          cache: "no-store",
          signal: current.signal,
        });
        httpStatus = res.status;
        if (!res.ok) return;
        outcome = "ok";
        const data = await res.json() as {
          sessionListVersion: number;
          runningSessionIds?: string[];
          awaitingInputSessionIds?: string[];
          completionNotificationSuppressedSessionIds?: string[];
          subagentsActiveSessionIds?: string[];
          sessionUiStateRevision?: number | null;
          serverNow?: number;
        };
        answeredAt = Date.now();
        if (stopped || controller !== current) return;
        runningPollAuthoritativeRef.current = true;
        if (typeof data.serverNow === "number") serverClockRef.current?.note(data.serverNow, startedAt, answeredAt);
        // The request's start: the server saw this set no earlier, so a marker dated by it is never late.
        runningObservedAtRef.current = { latest: startedAt, before: runningObservedAtRef.current.latest };
        currentSuppressedCompletionSessionIdsRef.current = new Set(
          data.completionNotificationSuppressedSessionIds ?? [],
        );
        // The answer's running sets, applied with the session list of the same
        // moment: a run's end comes with a new list version (agent_end), and
        // shown before that list, the session would be idle with the times
        // of before its run.
        let applied = false;
        const applyRunning = () => {
          if (applied || stopped || controller !== current) return;
          applied = true;
          setRunningSessionIds((previous) => sameIdsOr(previous, data.runningSessionIds ?? []));
          setAwaitingInputSessionIds((previous) => sameIdsOr(previous, data.awaitingInputSessionIds ?? []));
          setSubagentsActiveSessionIds((previous) => sameIdsOr(previous, data.subagentsActiveSessionIds ?? []));
        };
        // Pins and archive changed in another window: reload them.
        noteUiRevision(data.sessionUiStateRevision);
        // The first summary may still be in flight (a cold disk): its version is
        // unknown, not stale, so a full scan must not supersede it.
        const summaryStartedAt = initialSummaryStartedAtRef.current;
        const summaryInFlight = summaryStartedAt !== null && Date.now() - summaryStartedAt < INITIAL_SUMMARY_WAIT_MS;
        if (!summaryInFlight && data.sessionListVersion !== sessionListVersionRef.current) {
          // Reuse the invalidated cache; forcing a scan would change the version again.
          await loadSessions(false, false, false, applyRunning);
        }
        // No list to wait for, or its load failed or was overtaken.
        applyRunning();
      } catch {
        // Keep the last known state; the next visible-tab poll retries.
        outcome = current.signal.aborted ? "aborted" : "error";
      } finally {
        if (controller === current) controller = null;
        schedule();
        // Assignments only, after the next poll is scheduled: it cannot change how polling goes on.
        noteRunningPoll(startedAt, outcome, httpStatus, answeredAt);
      }
    };

    const onVisibilityChange = () => {
      if (document.visibilityState === "visible") {
        connectSSE();
        void poll(); // align once immediately on return to foreground (SSE events may be dropped while backgrounded)
        return;
      }
      // Background: disconnect SSE (save connections); the slow poll remains but is gated paused by visibility
      if (es) { es(); es = null; }
      clearTimer();
      controller?.abort();
      controller = null;
    };

    connectSSE();
    void poll();
    document.addEventListener("visibilitychange", onVisibilityChange);
    return () => {
      stopped = true;
      clearTimer();
      controller?.abort();
      if (es) { es(); es = null; }
      document.removeEventListener("visibilitychange", onVisibilityChange);
    };
  }, [loadSessions, noteUiRevision]);

  useEffect(() => {
    onRunningSessionIdsChange?.(runningSessionIds);
  }, [onRunningSessionIdsChange, runningSessionIds]);

  useEffect(() => {
    onSessionsChange?.(allSessions);
  }, [allSessions, onSessionsChange]);

  // Another surface changed the session list (the session-manager dock's rename / archive /
  // delete / restore): the extension dispatches this event and the host list used to ignore it,
  // so a rename made there left the host rows (and the selected session's title) on the old
  // name until a reload. Refetch through the shared cache rather than trusting the stale copy.
  useEffect(() => {
    const onSessionsChanged = () => {
      invalidateSessionsListCache();
      void loadSessions();
    };
    window.addEventListener("sm:sessions-changed", onSessionsChanged);
    return () => window.removeEventListener("sm:sessions-changed", onSessionsChanged);
  }, [loadSessions]);

  // The tab strip's favicon mirrors what the rows show (#1483): a persistent
  // badge after the completion sound fades, cleared the same way the blue dot is.
  // Sessions that finished while the tab was hidden count too (#1484): the rows
  // exclude the selected session ("already looking"), which is false while hidden.
  useEffect(() => {
    syncFaviconBadge({
      awaiting: awaitingInputSessionIds.size,
      unread: countFaviconUnread(unreadSessionIds, hiddenFinishedSessionIds),
    });
  }, [awaitingInputSessionIds, unreadSessionIds, hiddenFinishedSessionIds]);

  useEffect(() => {
    const previous = previousRunningSessionIdsRef.current;
    const completedInBackground = [...previous].filter((id) => !runningSessionIds.has(id) && id !== selectedSessionId);
    // A session is done once it neither runs nor waits for a subagent's report, which starts
    // another run there: its first run's end is not the task's (#1434). Leaving that set is the
    // completion, so a last run too short for any poll to see still counts.
    const active = new Set([...runningSessionIds, ...subagentsActiveSessionIds]);
    const finishedInBackground = [...previousActiveSessionIdsRef.current].filter((id) => !active.has(id) && id !== selectedSessionId);
    // Subagent runs and side chats finish silently: a side chat is an aside
    // the user drives, not a background task that owes a notification.
    const knownSubagentIds = new Set(
      allSessions
        .filter((session) => isHiddenRelation(session.relation))
        .map((session) => session.id),
    );
    const completedWithNotifications = finishedInBackground.filter(
      (id) => !previousSuppressedCompletionSessionIdsRef.current.has(id) && !knownSubagentIds.has(id),
    );
    const newlyRunning = [...runningSessionIds].filter((id) => !previous.has(id));

    if (completedWithNotifications.length > 0 || newlyRunning.length > 0) {
      // Dated by the last poll that saw them running, on the server's clock.
      const observedAt = runningObservedAtRef.current.before;
      const markedAt = serverClockRef.current!.toServer(observedAt ?? undefined);
      setUnreadMarks((prev) => {
        const next = new Map(prev);
        runningSessionIds.forEach((id) => next.delete(id));
        completedWithNotifications.forEach((id) => next.set(id, markedAt));
        return next;
      });
    }
    // The session on screen finished: read now if someone is looking, else
    // as soon as someone is. Not a look's read: its file may not show the
    // run's end yet, so it is written whatever readAt holds.
    if (selectedSessionId && previousActiveSessionIdsRef.current.has(selectedSessionId) && !active.has(selectedSessionId)) {
      if (isPageAttended()) sendRead([selectedSessionId]);
      else pendingReadIdsRef.current.add(selectedSessionId);
    }
    const hasUnlistedRunningSession = newlyRunning.some(
      (id) => !allSessions.some((session) => session.id === id),
    );
    // aiti fork: the selected session completing also needs a list refresh — the .jsonl is now
    // persisted, so /api/sessions includes it as a real (non-transient) row, replacing the
    // client-side draft row. Independent of the AppShell's refreshKey bump: this works even when
    // the agent_end / prompt_done event chain has timing gaps.
    const selectedSessionCompleted =
      selectedSessionId !== null && previous.has(selectedSessionId) && !runningSessionIds.has(selectedSessionId);
    if (completedInBackground.length > 0 || hasUnlistedRunningSession || selectedSessionCompleted) {
      loadSessions(false, true);
    }
    if (completedWithNotifications.length > 0) {
      // They finished after the poll that last saw them running started. Without one
      // (the set came from the session list), the last two polls' span stands in.
      const since = runningObservedAtRef.current.before ?? Date.now() - 2 * RUNNING_SESSIONS_POLL_MS;
      onBackgroundTaskDone?.(completedWithNotifications, since);
    }

    previousRunningSessionIdsRef.current = runningSessionIds;
    previousActiveSessionIdsRef.current = active;
    const previousSuppressed = previousSuppressedCompletionSessionIdsRef.current;
    previousSuppressedCompletionSessionIdsRef.current = new Set(
      [...active].filter(
        (id) => currentSuppressedCompletionSessionIdsRef.current.has(id) || knownSubagentIds.has(id)
          // A subagent waiting for its own subagents is no longer listed as suppressed.
          || (previousSuppressed.has(id) && !runningSessionIds.has(id)),
      ),
    );
  }, [runningSessionIds, subagentsActiveSessionIds, selectedSessionId, allSessions, loadSessions, onBackgroundTaskDone, sendRead, currentSuppressedCompletionSessionIdsRef, runningObservedAtRef, serverClockRef]);

  // Opening a session reads it here, and everywhere once someone has looked.
  useEffect(() => {
    if (!selectedSessionId) return;
    const marked = readContextRef.current.unreadMarks.has(selectedSessionId);
    readIfSeen(selectedSessionId, marked);
    if (!marked) return;
    setUnreadMarks((prev) => {
      if (!prev.has(selectedSessionId)) return prev;
      const next = new Map(prev);
      next.delete(selectedSessionId);
      return next;
    });
  }, [selectedSessionId, readIfSeen]);

  useEffect(() => {
    if (explorerRefreshKey !== undefined) setExplorerKey((k) => k + 1);
  }, [explorerRefreshKey]);

  useEffect(() => {
    // home dir is invariant within a session (aiti fork): lib/home-dir shared singleton — host +
    // extensions go through one place, one request; remounts/dual instances cost zero requests.
    const cached = getHomeDir();
    if (cached) { setHomeDir(cached); return; }
    void ensureHomeDir().then((dir) => {
      if (dir) setHomeDir(dir);
    });
  }, []);

  // Hidden workspaces (aiti fork, session-manager contract): re-filter the pickers when the
  // hidden list changes (written by the extension; dispatched on the same window or across tabs).
  const [hiddenWorkspaces, setHiddenWorkspaces] = useState<ReadonlySet<string>>(() => loadHiddenWorkspaces());
  useEffect(() => {
    const syncHidden = () => setHiddenWorkspaces(loadHiddenWorkspaces());
    window.addEventListener(WORKSPACES_CHANGED_EVENT, syncHidden);
    window.addEventListener("storage", syncHidden);
    return () => {
      window.removeEventListener(WORKSPACES_CHANGED_EVENT, syncHidden);
      window.removeEventListener("storage", syncHidden);
    };
  }, []);

  const restoredRef = useRef(false);

  /** Resolve both display root and stable identity from server-provided data. */
  const projectFor = useCallback((cwd: string | null): ProjectSelection | null => (
    cwd ? projectForCwd(cwd, { validated: validatedProject, listing: worktreeState, sessions: allSessions }) : null
  ), [validatedProject, worktreeState, allSessions]);

  // The project of the sidebar's cwd: the files tab shows it, and its group in
  // the sessions tab exists even before it has a session.
  const selectedProject = useMemo(() => projectFor(selectedCwd), [projectFor, selectedCwd]);

  // A worktree/session refresh can hydrate the stable key without changing
  // cwd, so notify when either changes. The parent treats same-cwd key changes
  // as identity hydration rather than a workspace switch.
  const lastNotifiedProjectRef = useRef<{ cwd: string | null; key: string | null } | null>(null);
  useEffect(() => {
    const project = projectFor(selectedCwd);
    const previous = lastNotifiedProjectRef.current;
    if (previous?.cwd === selectedCwd && previous.key === (project?.key ?? null)) return;
    lastNotifiedProjectRef.current = { cwd: selectedCwd, key: project?.key ?? null };
    onCwdChange?.(
      selectedCwd,
      project?.root ?? null,
      project?.key ?? null,
    );
  }, [selectedCwd, onCwdChange, projectFor]);

  // Sync the worktree switcher to the selected session's cwd. Sessions of all
  // worktrees in a project share one group, so clicking a session from another
  // worktree should move the effective cwd there. Only fires when the prop
  // value changes, so a manual switcher change is not snapped back. The prop
  // goes null when the shell switches project from here; forgetting the last
  // value then lets a restored session in a worktree that was synced before
  // move the cwd again, so the files tab shows the checkout the chat uses.
  const lastSyncedCwdPropRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedCwdProp) {
      lastSyncedCwdPropRef.current = null;
      return;
    }
    if (selectedCwdProp !== lastSyncedCwdPropRef.current) {
      lastSyncedCwdPropRef.current = selectedCwdProp;
      setSelectedCwd(selectedCwdProp);
    }
  }, [selectedCwdProp]);

  // Load worktrees for the current effective cwd
  const [wtRefreshKey, setWtRefreshKey] = useState(0);
  useLayoutEffect(() => {
    if (!selectedCwd) {
      setWorktreeState(null);
      setWorktreeLoadingCwd(null);
      return;
    }
    let cancelled = false;
    setWorktreeLoadingCwd(selectedCwd);
    // cwd goes in the JSON body (access logs record URLs, not bodies).
    fetch(apiUrl("/api/worktrees/query"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd: selectedCwd }),
    })
      .then((r) => r.json())
      .then((d: { projectRoot?: string; projectKey?: string; isGit?: boolean; isTopLevel?: boolean; currentWorktreePath?: string | null; worktrees?: WorktreeEntry[]; removedWorktree?: boolean; error?: string }) => {
        if (cancelled) return;
        setWorktreeLoadingCwd(null);
        setRemovedCwd(missingCwdFromBody(d) === selectedCwd || d.removedWorktree === true ? selectedCwd : null);
        if (d.error || !d.projectRoot) {
          setWorktreeState(null);
          return;
        }
        setWorktreeState({
          forCwd: selectedCwd,
          projectRoot: d.projectRoot,
          projectKey: d.projectKey ?? d.projectRoot,
          isGit: d.isGit ?? false,
          isTopLevel: d.isTopLevel ?? false,
          currentWorktreePath: d.currentWorktreePath ?? null,
          worktrees: d.worktrees ?? [],
        });
      })
      .catch(() => {
        if (!cancelled) {
          setWorktreeLoadingCwd(null);
          setWorktreeState(null);
        }
      });
    return () => { cancelled = true; };
  }, [selectedCwd, wtRefreshKey, refreshKey]);

  // [restore watchdog] If the sessions list never lands (extension server restarting
  // during a hot-reload window), settle the URL restore through the host by-id open
  // after the grace period instead of sitting on the "Opening session…" placeholder
  // forever. restoredRef latches, so a late list landing is a no-op.
  const restoreWatchdogRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (restoreWatchdogRef.current != null) window.clearTimeout(restoreWatchdogRef.current);
  }, []);

  const refreshWorktrees = useCallback(() => setWtRefreshKey((k) => k + 1), []);

  /** Lists a worktree just created in `project` before the reload answers. */
  const addListedWorktree = useCallback((projectKey: string, worktree: WorktreeChoice) => {
    setWorktreeState((prev) => (prev && prev.projectKey === projectKey && !prev.worktrees.some((listed) => listed.path === worktree.path)
      ? { ...prev, worktrees: [...prev.worktrees, worktree] }
      : prev));
  }, []);

  // Auto-select cwd and restore session from URL on first load
  useEffect(() => {
    if (skipInitialProjectSelection) return;
    if (initialSessionId && !restoredRef.current && allSessions.length === 0) {
      if (restoreWatchdogRef.current == null) {
        restoreWatchdogRef.current = setTimeout(() => {
          restoreWatchdogRef.current = null;
          if (restoredRef.current) return;
          restoredRef.current = true;
          void onOpenById?.(initialSessionId, { initialRestore: true });
          onInitialRestoreDone?.();
        }, 5000);
      }
      return;
    }
    if (restoreWatchdogRef.current != null) {
      window.clearTimeout(restoreWatchdogRef.current);
      restoreWatchdogRef.current = null;
    }
    if (allSessions.length === 0) return;

    if (selectedCwd === null) {
      // If restoring a session, set cwd to match that session
      if (initialSessionId && !restoredRef.current) {
        restoredRef.current = true;
        const target = allSessions.find((s) => s.id === initialSessionId);
        if (target) {
          setSelectedCwd(target.cwd);
          onSelectSession(target, true);
          return;
        }
        // Session not found — give the host the by-id fallback first (aiti fork: socket-first
        // open of an empty/unindexed attach session; may return false = not found), then notify
        // it so it can show the placeholder / clear the stale URL.
        void onOpenById?.(initialSessionId, { initialRestore: true });
        onInitialRestoreDone?.();
      }
      const projects = getRecentProjects(allSessions);
      if (projects.length > 0) setSelectedCwd(projects[0].root);
    }
  }, [allSessions, selectedCwd, initialSessionId, skipInitialProjectSelection, onSelectSession, onInitialRestoreDone, onOpenById]);

  // Prefer an exact UI selection while a refetch is in flight. Once the
  // response catches up, the server-resolved path handles Windows case and
  // separator differences without teaching the browser OS path semantics.
  const currentWorktree = worktreeState
    ? worktreeState.worktrees.find((worktree) => worktree.path === selectedCwd)
      ?? (worktreeState.forCwd === selectedCwd && worktreeState.currentWorktreePath
        ? worktreeState.worktrees.find((worktree) => worktree.path === worktreeState.currentWorktreePath)
        : undefined)
      ?? worktreeState.worktrees.find((worktree) => worktree.isMain)
    : undefined;
  const currentWorktreePath = currentWorktree?.path ?? null;

  // `purpose`: who asked, the folder picker's opener by default ("Use default directory" names its own).
  const commitCustomPath = useCallback(async (candidate?: string, { remember = true, purpose = customPathOpen } = {}) => {
    const path = (candidate ?? customPathValue).trim();
    if (!path || customPathValidating) return;

    setCustomPathValidating(true);
    setCustomPathError(null);
    try {
      const res = await fetch(apiUrl("/api/cwd/validate"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: path }),
      });
      const data = await res.json().catch(() => ({})) as {
        cwd?: string;
        projectRoot?: string;
        projectKey?: string;
        error?: string;
      };
      if (!res.ok || data.error || !data.cwd || !data.projectRoot || !data.projectKey) {
        setCustomPathError(data.error ?? `HTTP ${res.status}`);
        return;
      }
      if (remember) {
        saveLastCustomCwd(data.cwd);
        setCustomPathValue(data.cwd);
      }
      setCustomPathOpen(false);
      if (purpose === "new-session") {
        // The composer's bar asked: the shell decides whether its fresh
        // composer moves there, and the sidebar's cwd moves only with it.
        const pick = folderPickRef.current;
        const opener = folderReturnFocusRef.current;
        folderPickRef.current = null;
        folderReturnFocusRef.current = null;
        pick?.({ cwd: data.cwd, projectKey: data.projectKey, projectRoot: data.projectRoot });
        // Not moved (the folder in use): the bar's control takes focus back.
        focusAfterCommit(() => (opener?.isConnected ? opener : null));
        return;
      }
      setValidatedProject({
        cwd: data.cwd,
        root: data.projectRoot,
        key: data.projectKey,
      });
      setSelectedCwd(data.cwd);
    } catch (e) {
      setCustomPathError(e instanceof Error ? e.message : String(e));
    } finally {
      setCustomPathValidating(false);
    }
  }, [customPathOpen, customPathValue, customPathValidating, focusAfterCommit]);

  const handleCustomPathClick = useCallback(() => {
    setCustomPathOpen("files");
    setCustomPathError(null);
  }, []);
  // The picker's cancel: the composer's "Open another project…" puts focus back on its
  // control — the picker took it and leaves nothing behind.（fork 原为 DirectoryPicker 的
  // inline onCancel；合并后抽成命名回调供 JSX 按引用传入。）
  const cancelCustomPath = useCallback(() => {
    const opener = customPathOpen === "new-session" ? folderReturnFocusRef.current : null;
    folderPickRef.current = null;
    folderReturnFocusRef.current = null;
    setCustomPathOpen(false);
    setCustomPathError(null);
    if (opener) focusAfterCommit(() => (opener.isConnected ? opener : null));
  }, [customPathOpen, focusAfterCommit]);
  const handleDefaultCwd = useCallback(async (purpose: "files" | "new-session" = "files") => {
    try {
      const res = await fetch(apiUrl("/api/default-cwd"), { method: "POST" });
      const data = await res.json() as { cwd?: string; error?: string };
      // Select it like any other directory, so validation, project identity and
      // the file allow-list all go through /api/cwd/validate. It is not a path
      // the user typed, so the custom-path picker does not remember it.
      if (data.cwd) await commitCustomPath(data.cwd, { remember: false, purpose });
    } catch {
      // ignore
    }
  }, [commitCustomPath]);
  // The composer's bar asks through the handle, which is made once.
  const handleDefaultCwdRef = useRef(handleDefaultCwd);
  handleDefaultCwdRef.current = handleDefaultCwd;

  // The bar's two entries, as named callbacks: the control handle below and
  // askFolderForNewSession (a gone folder's ask) both go through them.
  const openFolderForNewSession = useCallback((onPicked: (target: NewSessionTarget) => void, returnFocusTo: HTMLElement | null) => {
    folderPickRef.current = onPicked;
    folderReturnFocusRef.current = returnFocusTo;
    setCustomPathError(null);
    setCustomPathOpen("new-session");
  }, []);

  const openDefaultDirectoryForNewSession = useCallback((onPicked: (target: NewSessionTarget) => void) => {
    folderPickRef.current = onPicked;
    folderReturnFocusRef.current = null;
    void handleDefaultCwdRef.current("new-session");
  }, []);

  // Both pickers create through here: the worktree is listed at once, so
  // projectFor() keeps it in the project before the refetch lands, and
  // listed even when nobody moves there. The picker moves there itself.
  const createWorktree = useCallback(async (project: ProjectChoice, branch: string): Promise<{ path: string } | { error: string }> => {
    try {
      const res = await fetch(apiUrl("/api/worktrees"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: project.root, branch }),
      });
      const data = await res.json().catch(() => ({})) as { path?: string; error?: string; code?: string; branch?: string; worktreePath?: string };
      if (!res.ok || data.error || !data.path) {
        const failure = worktreeCreateFailure(data, res.status);
        return "key" in failure
          ? { error: t(failure.key, { ...failure.params, path: shortenPath(failure.params.path) }) }
          : failure;
      }
      const path = data.path;
      addListedWorktree(project.key, { path, branch, isMain: false });
      refreshWorktrees();
      return { path };
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [t, addListedWorktree, refreshWorktrees]);

  // The files tab's remove button. A checkout with changes answers "dirty",
  // and the picker asks before retrying with force.
  const handleRemoveWorktree = useCallback(async (project: ProjectChoice, path: string, force: boolean): Promise<WorktreeRemoval> => {
    try {
      const res = await fetch(apiUrl("/api/worktrees"), {
        method: "DELETE",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: project.root, path, force }),
      });
      const data = await res.json().catch(() => ({})) as { error?: string; dirty?: boolean };
      if (!res.ok) {
        if (data.dirty && !force) return "dirty";
        return { error: data.error ?? `HTTP ${res.status}` };
      }
      if (currentWorktreePath === path) setSelectedCwd(project.root);
      refreshWorktrees();
      return "removed";
    } catch (e) {
      return { error: e instanceof Error ? e.message : String(e) };
    }
  }, [currentWorktreePath, refreshWorktrees]);

  // The files tab's picks move the sidebar's cwd, with the identity the
  // picker read from the project list or the worktree listing: a pinned
  // project without sessions keeps its server key, as in startNewSessionIn.
  // [fork] 上游 0.21.0 把这步身份学习放进 useCustomProjectPath().rememberProject；
  // 本 fork 的 sidebar（dock 接管）不挂那个 hook，直接写自己的 validatedProject。
  const handleFilesPick = useCallback(({ cwd, projectKey, projectRoot }: NewSessionTarget) => {
    if (projectKey && projectRoot) setValidatedProject({ cwd, root: projectRoot, key: projectKey });
    setSelectedCwd(cwd);
  }, []);

  // Clicking a session moves the effective cwd to that session's worktree.
  // Done on the click path (not via the selectedCwd prop sync) so it also
  // works when the prop value won't change — e.g. re-clicking the already
  // open session after manually switching worktrees.
  // Another session opens once its view is read (lib/session-view-prefetch.ts),
  // so the chat shows the old session until it can show the new one instead of
  // a "Loading session..." frame. The cwd moves with the pick, not before it.
  const handleSelectSessionFromList = useCallback((s: SessionInfo, entryId?: string, blockIndex?: number, options?: SelectSessionOptions) => {
    const select = () => {
      setAllSessions((current) => current.some((session) => session.id === s.id) ? current : [s, ...current]);
      if (s.cwd) setSelectedCwd(s.cwd);
      onSelectSession(s, false, entryId, blockIndex, options);
    };
    if (s.id === selectedSessionIdRef.current) select();
    else selectWhenSessionViewReady(s.id, select);
  }, [onSelectSession, setAllSessions]);

  // A row the pointer rests on, or presses, is read ahead. Never the open
  // session: its view is cached when the chat leaves it, wider than a read.
  const handlePrefetchFamily = useCallback((family: SessionFamily, immediate: boolean) => {
    const id = family.root.id;
    if (id === selectedSessionIdRef.current) return;
    if (immediate) void prefetchSessionView(id);
    else prefetchSessionViewOnHover(id);
  }, []);

  // Every "new session" goes through here. The cwd moves first, on the click
  // path like a session pick, and the shell gets the target's project so it
  // adopts it up front: a session in another project closes the previous
  // project's file tabs instead of being mistaken for identity hydration.
  const startNewSessionIn = useCallback(({ cwd, projectKey, projectRoot, carryComposer }: NewSessionTarget) => {
    // A worktree without sessions has no other source of identity yet.
    if (projectKey && projectRoot) setValidatedProject({ cwd, root: projectRoot, key: projectKey });
    setSelectedCwd(cwd);
    onNewSession?.(createTempSessionId(), cwd, projectKey, carryComposer ? { carryComposer: true } : undefined);
  }, [onNewSession]);
  // The handle below is made once: it calls the newest closure.
  const startNewSessionInRef = useRef(startNewSessionIn);
  startNewSessionInRef.current = startNewSessionIn;

  const startNewSessionRef = useRef<() => boolean>(() => false);

  useImperativeHandle(controlRef, () => ({
    startNewSessionIn: (target) => startNewSessionInRef.current(target),
    startNewSession: () => startNewSessionRef.current(),
    openFolderForNewSession,
    openDefaultDirectoryForNewSession,
    refreshWorktrees,
    createWorktree,
  }), [createWorktree, openDefaultDirectoryForNewSession, openFolderForNewSession, refreshWorktrees]);

  // Where the "+" buttons start: the sidebar's cwd, or its project's root
  // once the cwd is known to be a removed worktree, its folder gone (#1875)
  // or still standing (#1925).
  const newSessionCwd = newSessionCwdOf(selectedCwd, removedCwd, selectedProject?.root);
  // That folder is itself gone when no repository could be traced (a worktree
  // outside `<repo>-worktrees/`, a removed plain folder): ask for one instead,
  // as the composer's "Open another project…" does. Cancel changes nothing.
  const newSessionCwdGone = newSessionCwdIsGone(selectedCwd, removedCwd, selectedProject?.root);
  const askFolderForNewSession = useCallback((opener: HTMLElement | null) => {
    openFolderForNewSession((target) => startNewSessionInRef.current(target), opener);
  }, [openFolderForNewSession]);

  // Header "+": a new session in the sidebar's current cwd (worktree).
  // Ctrl+Alt+N calls it with no opener: focus goes back where it was.
  const handleNewSession = useCallback((opener?: HTMLElement) => {
    if (!newSessionCwd) return false;
    if (newSessionCwdGone) askFolderForNewSession(opener ?? focusedElement());
    else startNewSessionIn({ cwd: newSessionCwd });
    return true;
  }, [askFolderForNewSession, newSessionCwd, newSessionCwdGone, startNewSessionIn]);
  startNewSessionRef.current = () => handleNewSession();

  // aiti fork: hidden workspaces (session-manager contract) drop out of the picker lists and
  // menus; the sessions tree keeps its own grouping (hiding never touches sessions/files).
  const recentProjects = useMemo(
    () => getRecentProjects(allSessions).filter((project) => !hiddenWorkspaces.has(project.root)),
    [allSessions, hiddenWorkspaces],
  );

  // aiti fork: client-side draft row — the just-created session isn't on disk yet (pi persists
  // the .jsonl only on the first assistant reply), so inject the host-provided selectedSession
  // until a real fetch returns it; then this is a no-op.
  const listedSessions = useMemo(() => {
    if (!selectedSession || allSessions.some((session) => session.id === selectedSession.id)) return allSessions;
    return [selectedSession, ...allSessions];
  }, [allSessions, selectedSession]);

  const sessionFamilies = useMemo(() => listSessionFamilies(listedSessions), [listedSessions]);
  const familyByRootId = useMemo(
    () => new Map(sessionFamilies.map((family) => [family.root.id, family])),
    [sessionFamilies],
  );

  // Every session id of an archived family (search tags them), and how many
  // families each project has in the archive.
  const archiveIndex = useMemo(() => {
    const ids = new Set<string>();
    const countByProject = new Map<string, number>();
    for (const family of sessionFamilies) {
      if (!isFamilyArchived(family, uiState, runningSessionIds)) continue;
      for (const id of familyIds(family)) ids.add(id);
      const key = workspaceKeyOf(family.root);
      countByProject.set(key, (countByProject.get(key) ?? 0) + 1);
    }
    return { ids, countByProject };
  }, [sessionFamilies, uiState, runningSessionIds]);

  // Per-project activity counts (running / unread) for the files tab's project menu.
  // Uses the same stable server key as the project list and filtering. An
  // archived family is out of sight, so it does not count as activity.
  const projectActivity = useMemo(
    () => getProjectActivity(
      archiveIndex.ids.size === 0 ? allSessions : allSessions.filter((session) => !archiveIndex.ids.has(session.id)),
      runningSessionIds,
      unreadSessionIds,
    ),
    [allSessions, archiveIndex, runningSessionIds, unreadSessionIds],
  );

  const showWorktreeSwitcher = Boolean(
    worktreeState?.isGit
    && worktreeState.isTopLevel
    && selectedCwd
    && selectedProject?.key === worktreeState.projectKey
  );
  const worktreeGuide = selectedCwd
    && worktreeState
    && selectedProject?.key === worktreeState.projectKey
    && !showWorktreeSwitcher
    ? (worktreeState.isGit
        ? {
             label: t("sidebar.openRepoRoot"),
             title: t("sidebar.openRepoRootTitle"),
          }
        : {
             label: t("sidebar.gitRepoRootOnly"),
             title: t("sidebar.gitRepoRootOnlyTitle"),
          })
    : null;
  const worktreeLoading = Boolean(selectedCwd && worktreeLoadingCwd === selectedCwd);
  const inactiveWorktreeSelector = worktreeGuide
    ?? (worktreeLoading && !showWorktreeSwitcher
      ? {
           label: t("sidebar.worktrees"),
           title: t("sidebar.checkingWorktrees"),
        }
      : null);

  // The tree of every project. Its group for the current project exists even
  // without sessions (a fresh custom path, a new worktree).
  const currentProjectKey = selectedProject?.key ?? null;
  const currentProjectRoot = selectedProject?.root ?? null;
  const currentProject = useMemo(
    () => (currentProjectKey && currentProjectRoot ? { key: currentProjectKey, root: currentProjectRoot } : null),
    [currentProjectKey, currentProjectRoot],
  );
  const model = useMemo(() => buildSessionTree({
    sessions: allSessions,
    uiState,
    runningIds: runningSessionIds,
    awaitingIds: awaitingInputSessionIds,
    unreadIds: unreadSessionIds,
    selectedSessionId,
    currentProject,
    groupExpansion,
    moreShown,
    pinnedCollapsed,
  }), [allSessions, uiState, runningSessionIds, awaitingInputSessionIds, unreadSessionIds, selectedSessionId, currentProject, groupExpansion, moreShown, pinnedCollapsed]);
  const archiveCollapsedSet = useMemo(() => new Set(archiveCollapsed), [archiveCollapsed]);
  const archiveRows = useMemo(() => (archiveView ? buildArchiveRows({
    sessions: allSessions,
    uiState,
    runningIds: runningSessionIds,
    awaitingIds: awaitingInputSessionIds,
    unreadIds: unreadSessionIds,
    selectedSessionId,
    currentProject,
    collapsed: archiveCollapsedSet,
  }) : []), [archiveView, allSessions, uiState, runningSessionIds, awaitingInputSessionIds, unreadSessionIds, selectedSessionId, currentProject, archiveCollapsedSet]);
  const archiveGroups = useMemo(
    () => archiveRows.flatMap((row) => (row.kind === "archive-group" ? [row] : [])),
    [archiveRows],
  );
  const projectByKey = useMemo(
    () => new Map(model.projects.map((project) => [project.key, project])),
    [model.projects],
  );

  // The project order is saved as projects turn up: a project without a place
  // renders at the top of its band, and saving it puts it at the top of the
  // list, so nothing moves on screen; from then on only a drag or Move up/down
  // moves it. The first save (an empty order) records the activity order the
  // user sees. It waits for real server state (a failed GET leaves the local
  // state empty: archived projects would count as live) and for the session
  // details (the summary rows' times are file mtimes). When more keys wait
  // than one request holds, the bottom ones go first
  // (nextProjectKeysToRecord): a batch never lands below keys still unsaved.
  // Each key is sent once per page: a refused save is not retried in a loop,
  // and keys that do not fit a full list are not sent again and again. A
  // background save fails quietly (the raw apply, no toast).
  const recordedOrderKeysRef = useRef(new Set<string>());
  const projectKeysToRecord = model.projectKeysToRecord;
  const storedOrderLength = uiState.projectOrder?.length ?? 0;
  useEffect(() => {
    if (loading || !uiStateSynced || !sessionDetailsLoaded) return;
    if (storedOrderLength >= MAX_PROJECT_ORDER_KEYS) return;
    const recorded = recordedOrderKeysRef.current;
    const keys = nextProjectKeysToRecord(projectKeysToRecord, recorded, MAX_SESSION_UI_IDS_PER_REQUEST);
    if (keys.length === 0) return;
    for (const key of keys) recorded.add(key);
    void applyUiStateRequest({ action: "add-projects", keys });
  }, [applyUiStateRequest, loading, projectKeysToRecord, sessionDetailsLoaded, storedOrderLength, uiStateSynced]);

  // Every project in the groups' order, then those with sessions but no
  // group (all of them archived, or pinned while the project is not): the
  // project menus of the files tab and of the bar above a fresh composer,
  // with the names the user gave them.
  const projectNames = uiState.projectNames;
  const projectChoiceList = useMemo(
    () => mergeProjectChoices(model.projects, recentProjects, projectNames),
    [model.projects, recentProjects, projectNames],
  );

  // What both pickers show for this cwd: the project, its worktrees where the
  // files tab offers them (the top of a git checkout), every project. The
  // tree is rebuilt on every refresh and running poll; the bar above a fresh
  // composer hears of it only when something it shows changed.
  const newSessionContext = useMemo<NewSessionContext | null>(() => {
    if (!selectedCwd || !selectedProject) return null;
    const listed = showWorktreeSwitcher && worktreeState !== null;
    return {
      cwd: selectedCwd,
      project: withProjectAlias(selectedProject, projectNames),
      worktrees: listed ? worktreeState.worktrees.map(({ path, branch, isMain }) => ({ path, branch, isMain })) : null,
      currentWorktreePath: listed ? currentWorktreePath : null,
      projects: projectChoiceList,
    };
  }, [selectedCwd, selectedProject, showWorktreeSwitcher, worktreeState, currentWorktreePath, projectChoiceList, projectNames]);
  const newSessionContextRef = useRef(newSessionContext);
  newSessionContextRef.current = newSessionContext;
  const newSessionContextSignature = newSessionContextKey(newSessionContext);
  useEffect(() => {
    onNewSessionContextChange?.(newSessionContextRef.current);
  }, [newSessionContextSignature, onNewSessionContextChange]);

  // Picking a session in another group makes its project current. The group
  // that was current keeps its look instead of folding up under the pointer
  // (keepOutgoingGroupOpen), before the browser paints the change.
  const previousCurrentProjectKeyRef = useRef(currentProjectKey);
  useLayoutEffect(() => {
    const previous = previousCurrentProjectKeyRef.current;
    previousCurrentProjectKeyRef.current = currentProjectKey;
    if (previous === null || previous === currentProjectKey) return;
    const next = keepOutgoingGroupOpen(groupExpansion, projectByKey.get(previous));
    if (next === groupExpansion) return;
    setGroupExpansion(next);
    saveGroupExpansion(next);
  }, [currentProjectKey, groupExpansion, projectByKey]);

  const showToast = useCallback((message: string, actions: SidebarToastAction[] = [], tail?: string) => {
    toastIdRef.current += 1;
    setToast({ id: toastIdRef.current, message, ...(tail ? { tail } : {}), actions });
  }, []);

  /** The selected tab: focus has somewhere to go when the control it was on is gone. */
  const selectedTabButton = useCallback(
    () => (sessionsPanelRef.current?.hidden ? filesTabRef : sessionsTabRef).current,
    [],
  );

  // A family's row where the tree shows it now (pinned, in its group, or in
  // the open archive view), else the selected tab.
  const familyRowButton = useCallback((rootId: string): HTMLElement | null => {
    const panel = sessionsPanelRef.current;
    for (const context of ["pinned", "group", "archive"]) {
      const key = CSS.escape(`session:${context}:${rootId}`);
      const button = panel?.querySelector<HTMLElement>(`[data-row-key="${key}"] .session-tree-main`);
      if (button && button.getClientRects().length > 0) return button;
    }
    return selectedTabButton();
  }, [selectedTabButton]);

  // A project's group header (its toggle), else the selected tab.
  const groupHeaderButton = useCallback((projectKey: string): HTMLElement | null => {
    const key = CSS.escape(`group:${projectKey}`);
    const button = sessionsPanelRef.current?.querySelector<HTMLElement>(`[data-row-key="${key}"] .session-tree-group-toggle`);
    return button && button.getClientRects().length > 0 ? button : selectedTabButton();
  }, [selectedTabButton]);

  // Pin and archive changes apply at once and are saved in the background; a
  // refused save rolls back (useSessionUiState) and says why in a toast.
  const applyUiState = useCallback(async (request: SessionUiStateRequest) => {
    const ok = await applyUiStateRequest(request);
    if (!ok) setUiWriteFailures((count) => count + 1);
    return ok;
  }, [applyUiStateRequest]);
  useEffect(() => {
    if (uiWriteFailures === shownUiWriteFailuresRef.current) return;
    shownUiWriteFailuresRef.current = uiWriteFailures;
    showToast(t("sidebar.uiStateFailed", { error: uiStateError ?? "" }));
  }, [uiWriteFailures, uiStateError, showToast, t]);

  // A drop, or Move up/down: the project goes next to another of its band.
  // Its band's projects without a place are saved first, top to bottom, so
  // it lands where the user saw it; past one request's worth (a full list, a
  // move before the first save), the bottom ones, which land where they
  // show. The moved group is then scrolled into view (a drop past a tall
  // group, a keyboard move); kept mounted until then, it is still there for
  // the menu to give focus back to.
  const moveProject = useCallback((projectKey: string, anchorKey: string, position: ProjectMovePosition) => {
    const project = projectByKey.get(projectKey);
    const anchor = projectByKey.get(anchorKey);
    // Pinned or unpinned in another window meanwhile: a move never crosses bands.
    if (!project || !anchor || project === anchor || project.pinned !== anchor.pinned) return;
    const add = model.unorderedKeysByBand[project.pinned ? "pinned" : "other"].slice(-MAX_SESSION_UI_IDS_PER_REQUEST);
    void applyUiState({ action: "move-project", projectKey, anchorKey, position, add });
    treeRevealIdRef.current += 1;
    setTreeReveal({ id: treeRevealIdRef.current, at: Date.now(), rowKey: `group:${projectKey}` });
  }, [applyUiState, model.unorderedKeysByBand, projectByKey]);

  const switchTab = useCallback((tab: SidebarTab) => {
    setSidebarTab(tab);
    saveSidebarTab(tab);
  }, []);

  // A hidden panel is display: none, and browsers do not reliably keep the
  // scroll position of what it holds. Positions are noted as the user
  // scrolls and put back when the panel (or the tree under the archive
  // view) shows again; SessionTree then re-reads its window from them.
  const rememberScroll = useCallback((event: ReactUIEvent<HTMLDivElement>) => {
    const target = event.target;
    if (target instanceof Element) panelScrollTopsRef.current.set(target, target.scrollTop);
  }, []);
  useLayoutEffect(() => {
    const panel = (sidebarTab === "sessions" ? sessionsPanelRef : filesPanelRef).current;
    if (!panel) return;
    for (const element of panel.querySelectorAll<HTMLElement>(".session-tree-scroll, .sidebar-files-scroll")) {
      const saved = panelScrollTopsRef.current.get(element);
      if (saved !== undefined && element.scrollTop !== saved) element.scrollTop = saved;
    }
  }, [sidebarTab, archiveView]);

  // With `projectKey` (a group menu's "View archived") that project's header
  // goes to the top of the archive, unfolded if it was; the other projects
  // stay as they were.
  const openArchiveView = useCallback((projectKey?: string) => {
    setMenu(null);
    setArchiveView(true);
    // Search results would cover it.
    setSessionSearchOpen(false);
    switchTab("sessions");
    if (projectKey === undefined) return;
    if (archiveCollapsed.includes(projectKey)) {
      const next = archiveCollapsed.filter((key) => key !== projectKey);
      setArchiveCollapsed(next);
      saveArchiveCollapsed(next);
    }
  }, [archiveCollapsed, switchTab]);

  // Opening the archive hides the tree that held focus (the footer link, a
  // menu's opener, the toast's View) and Back removes the archive's own
  // controls. Focus that went with them moves to the archive's Back button,
  // then back to the footer link, or to the tab when that row is not shown.
  const archiveBackRef = useRef<HTMLButtonElement>(null);
  const previousArchiveViewRef = useRef(archiveView);
  // Where closing the archive put focus: a fork opened from the archive
  // reveals its row and may take focus from there.
  const archiveCloseFocusRef = useRef<HTMLElement | null>(null);
  useEffect(() => {
    if (previousArchiveViewRef.current === archiveView) return;
    previousArchiveViewRef.current = archiveView;
    if (archiveView) {
      focusIfHidden(archiveBackRef.current);
      return;
    }
    const footer = sessionsPanelRef.current?.querySelector<HTMLElement>('[data-row-key="footer-archived"] button');
    const target = footer && footer.getClientRects().length > 0 ? footer : selectedTabButton();
    focusIfHidden(target);
    if (target && document.activeElement === target) archiveCloseFocusRef.current = target;
  }, [archiveView, selectedTabButton]);

  const handleTabKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight" && event.key !== "Home" && event.key !== "End") return;
    event.preventDefault();
    const next: SidebarTab = event.key === "Home" ? "sessions"
      : event.key === "End" ? "files"
      : sidebarTab === "sessions" ? "files" : "sessions";
    switchTab(next);
    (next === "sessions" ? sessionsTabRef : filesTabRef).current?.focus();
  };

  // A session family's pin and archive flags live on its root session.
  const setFamilyPinned = useCallback((family: SessionFamily, pinned: boolean) => {
    void applyUiState({ action: "set", ids: [family.root.id], pinned });
  }, [applyUiState]);

  // Mark as read is a read like any other: other browsers drop their
  // markers too. Mark as unread stays in this browser, dated after the last
  // read so that read does not clear it at once.
  const markFamilyRead = useCallback((family: SessionFamily, read: boolean) => {
    if (read) {
      const marks = readContextRef.current.unreadMarks;
      sendRead([family.root.id, ...familyIds(family).filter((id) => marks.has(id))]);
    }
    const reads = readContextRef.current.readAt;
    const lastRead = reads && Object.prototype.hasOwnProperty.call(reads, family.root.id) ? reads[family.root.id] : undefined;
    const markedAt = manualMarkTime(serverClockRef.current!.toServer(), lastRead);
    setUnreadMarks((prev) => {
      const next = new Map(prev);
      if (read) {
        for (const id of familyIds(family)) next.delete(id);
      } else {
        // Subagents never carry the marker (loadSessions prunes them).
        next.set(family.root.id, markedAt);
      }
      return next;
    });
  }, [sendRead, serverClockRef]);

  // Unread markers coming back (Undo, a refused archive) with their times,
  // except on the session that is open by now: it has been read.
  const restoreUnread = useCallback((entries: ReadonlyArray<readonly [string, number]>) => {
    if (entries.length === 0) return;
    setUnreadMarks((prev) => {
      const next = new Map(prev);
      for (const [id, at] of entries) {
        if (id !== selectedSessionIdRef.current && !next.has(id)) next.set(id, at);
      }
      return next.size === prev.size ? prev : next;
    });
  }, []);

  const archiveFamilies = useCallback((families: readonly SessionFamily[]) => {
    const archivable = families.filter((family) => !family.root.transient);
    if (archivable.length === 0) return;
    const snapshot = snapshotUiState(archivable.map((family) => family.root.id));
    // Archived means dealt with: its unread markers go, and Undo brings them back.
    const memberIds = archivable.flatMap((family) => familyIds(family));
    const unreadBefore = memberIds.flatMap((id): Array<[string, number]> => {
      const at = unreadMarks.get(id);
      return at !== undefined && unreadSessionIds.has(id) ? [[id, at]] : [];
    });
    // A request carries at most MAX_SESSION_UI_IDS_PER_REQUEST families, so a
    // big "Archive sessions older than 7 days" goes in parts; the write queue
    // of useSessionUiState keeps them, and an Undo after them, in order.
    for (const part of chunkForSessionUiRequests(archivable)) {
      const ids = part.map((family) => family.root.id);
      void applyUiState({ action: "set", ids, archived: true }).then((ok) => {
        // A refused part is back in the tree (rolled back): so are its markers.
        if (ok || unreadBefore.length === 0) return;
        const partIds = new Set(part.flatMap((family) => familyIds(family)));
        restoreUnread(unreadBefore.filter(([id]) => partIds.has(id)));
      });
    }
    if (unreadBefore.length > 0) {
      setUnreadMarks((prev) => {
        const next = new Map(prev);
        for (const id of memberIds) next.delete(id);
        return next;
      });
    }
    const message = archivable.length === 1
      ? t("sidebar.archivedToast", { title: shortTitle(sessionRowTitle(archivable[0].root), TOAST_TITLE_MAX) })
      : t("sidebar.archivedManyToast", { count: archivable.length });
    showToast(message, [
      {
        id: "undo",
        label: t("sidebar.undo"),
        onClick: () => {
          for (const entries of chunkForSessionUiRequests(snapshot)) {
            void applyUiState({ action: "restore", entries });
          }
          restoreUnread(unreadBefore);
          // The toast held focus; the first family back in the tree takes it.
          focusAfterCommit(() => familyRowButton(archivable[0].root.id));
        },
      },
      { id: "view", label: t("sidebar.viewArchive"), onClick: openArchiveView },
    ]);
  }, [applyUiState, focusAfterCommit, familyRowButton, openArchiveView, restoreUnread, showToast, snapshotUiState, t, unreadMarks, unreadSessionIds]);

  // The row's archive button. A running family would come straight back, so
  // it is not archived (the row offers no button for it either).
  const archiveFamily = useCallback((family: SessionFamily) => {
    if (familyIds(family).some((id) => runningSessionIds.has(id))) return;
    archiveFamilies([family]);
  }, [archiveFamilies, runningSessionIds]);

  const restoreFamily = useCallback((family: SessionFamily) => {
    const ids = [family.root.id];
    const snapshot = snapshotUiState(ids);
    void applyUiState({ action: "set", ids, archived: false });
    showToast(t("sidebar.restoredToast", { title: shortTitle(sessionRowTitle(family.root), TOAST_TITLE_MAX) }), [
      {
        id: "undo",
        label: t("sidebar.undo"),
        onClick: () => {
          void applyUiState({ action: "restore", entries: snapshot });
          // Back in the archive view if it is open; else the tab takes focus.
          focusAfterCommit(() => familyRowButton(family.root.id));
        },
      },
    ]);
  }, [applyUiState, familyRowButton, focusAfterCommit, showToast, snapshotUiState, t]);

  const startRename = useCallback((family: SessionFamily) => {
    if (family.root.transient) return;
    setConfirmDeleteRootId(null);
    setRenamingRootId(family.root.id);
  }, []);

  const commitRename = useCallback(async (family: SessionFamily, renameValue: string) => {
    const session = family.root;
    const title = sessionRowTitle(session);
    const name = renameValue.trim();
    setRenamingRootId((current) => (current === session.id ? null : current));
    // No-op when unchanged: the fallback title (first message / id) isn't a
    // real stored name, so don't persist it as one. (The rename input seeds
    // from the same collapsed first message, so an untouched rename of a
    // skill-invoked session stays a no-op instead of persisting raw XML.)
    if (renameValue === title || name === (session.name ?? "")) return;
    try {
      const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(session.id)}`), {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name }),
      });
      // Instant feedback: the row carries the new name as soon as the server took it, and the
      // list refresh below aligns everything else (a bridged / provider-owned session is renamed
      // by its own backend, so the scan behind the list can trail by a moment). Without this the
      // row kept the old name from the cached list until a full reload.
      if (res.ok) {
        setAllSessions((previous) => previous.map((item) => (item.id === session.id ? { ...item, name } : item)));
        invalidateSessionsListCache();
        // Symmetric with a rename made in the session-manager dock (which notifies this sidebar
        // through the same event): its rows keep every other surface on the new name too.
        window.dispatchEvent(new Event("sm:sessions-changed"));
      }
      void loadSessions();
    } catch {
      // ignore
    }
  }, [loadSessions]);

  // A project's display name is pi-web's own (the UI state file): renaming
  // it never selects the project, nor moves, pins or folds its group. The
  // header's field goes as the name is saved; its toggle takes the focus.
  const startProjectRename = useCallback((project: SidebarProject) => {
    setRenamingProjectKey(project.key);
  }, []);

  const endProjectRename = useCallback((projectKey: string) => {
    setRenamingProjectKey((current) => (current === projectKey ? null : current));
    focusAfterCommit(() => groupHeaderButton(projectKey));
  }, [focusAfterCommit, groupHeaderButton]);

  const commitProjectRename = useCallback((project: SidebarProject, value: string) => {
    endProjectRename(project.key);
    const request = projectRenameRequest(project, value);
    if (request) void applyUiState(request);
  }, [applyUiState, endProjectRename]);

  const performDelete = useCallback(async (family: SessionFamily) => {
    const session = family.root;
    if (session.transient) return;
    setConfirmDeleteRootId((current) => (current === session.id ? null : current));
    try {
      // The server deletes the family's subagent sessions with it.
      const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(session.id)}`), { method: "DELETE" });
      // Drafts are kept by the draft-keeper: they go with their sessions, once the server deleted them.
      if (res.ok) [session, ...family.subagents].forEach((member) => getDraftApi()?.clearAllDrafts(member.id));
      onSessionDeleted?.(session.id);
      void loadSessions();
    } catch {
      // The row stays; the next refresh shows what happened.
    }
  }, [loadSessions, onSessionDeleted]);

  // Only Shift skips the confirmation (Shift+click, Shift+Enter or Shift+D in the menu).
  const requestDelete = useCallback((family: SessionFamily, shiftKey: boolean) => {
    if (shiftKey) {
      void performDelete(family);
    } else {
      setRenamingRootId(null);
      setConfirmDeleteRootId(family.root.id);
    }
  }, [performDelete]);

  // The session open in the chat has its row in view, however it was opened
  // (#1595): a row click, a search pick, a fork, a reload or a link
  // (`?session=`), a notification, the agent switcher. One effect, keyed on
  // the selected id, so a new way to open a session needs nothing here. A new
  // selection waits for the list, the ui state and the browser's folds (React
  // may apply the mount effect's restore after the list has rendered: read
  // before it, a folded group looks open and its fold comes back over the
  // revealed row), and for the main tree to be on the page (not the files
  // tab, the archive view or search results over it). Then, once, it opens
  // the fold over the row as the user's own choice would (the pinned
  // section, or a group folded on purpose) and asks the tree for the row
  // (locateSessionRow()); the tree's reveal waits for the row and lets go of
  // it if it does not turn up. The tree scrolls only when the row is not
  // wholly in view ("nearest": a row cut by an edge moves just far enough).
  // Focus stays put, except where a fork says it may move. Nothing else
  // scrolls the tree: a run, the running poll, a list reload or another
  // tab's change reach the effect only while a selection still waits.
  const mainTreeShown = (sidebarTab === "sessions")
    && !archiveView
    && !(sessionSearchOpen && sessionSearchQuery.trim() !== "");
  // The selection still to reveal, and the last one seen.
  const openRevealRef = useRef<string | null>(null);
  const openRevealSessionIdRef = useRef<string | null>(null);
  // A fork's focus rule for its copy's row (openForked), used by the reveal of that session only.
  const openRevealFocusRef = useRef<{ sessionId: string; takeFocusFrom: (active: Element) => boolean } | null>(null);
  useEffect(() => {
    if (selectedSessionId !== openRevealSessionIdRef.current) {
      openRevealSessionIdRef.current = selectedSessionId;
      openRevealRef.current = selectedSessionId;
    }
    const sessionId = openRevealRef.current;
    // What the tree waits for before it shows rows (treeLoading below), the folds, the tree on the page.
    if (!sessionId || loading || !uiStateLoaded || !sidebarPrefsRestored || !mainTreeShown) return;
    openRevealRef.current = null;
    const focus = openRevealFocusRef.current;
    openRevealFocusRef.current = null;
    const location = locateSessionRow({
      sessions: allSessions,
      uiState,
      runningIds: runningSessionIds,
      groupExpansion,
      pinnedCollapsed,
    }, sessionId);
    if (!location) return;
    if (location.unfoldPinned) {
      setPinnedCollapsed(false);
      savePinnedCollapsed(false);
    }
    if (location.unfoldGroup) {
      const next = { ...groupExpansion };
      // Re-inserted, so the choice counts as the newest one kept.
      delete next[location.projectKey];
      next[location.projectKey] = true;
      setGroupExpansion(next);
      saveGroupExpansion(next);
    }
    treeRevealIdRef.current += 1;
    setTreeReveal({
      id: treeRevealIdRef.current,
      at: Date.now(),
      rowKey: location.rowKey,
      block: "nearest",
      ...(focus?.sessionId === sessionId ? { takeFocusFrom: focus.takeFocusFrom } : {}),
    });
  }, [selectedSessionId, allSessions, uiState, runningSessionIds, groupExpansion, pinnedCollapsed, loading, uiStateLoaded, sidebarPrefsRestored, mainTreeShown, saveGroupExpansion]);

  // Fork (the row menu's F): the server copies the family's current branch
  // into a new session beside it (POST /api/sessions/[id]/fork) and leaves
  // the source as it is, running or not. The copy opens where its row is: the
  // archive view closes (the copy has no pin or archive flag), and the open
  // session's reveal above brings its row into view (opening its group if the
  // user collapsed it); the row takes focus when it is still on the source's
  // row (or fell to the page). Called after a request and from a toast, so
  // always through openForkedRef: the newest state and AppShell's newest
  // selection handler, never a click-time closure. `fromRowKey` is the row
  // whose Fork this answers: focus may move from it, and a phone's drawer
  // stays open, since the copy looks just like its source and only the
  // sidebar (its row, the toast) tells them apart. null is the toast's Open,
  // which opens the copy as a row click does.
  const openForked = (forked: SessionInfo, fromRowKey: string | null) => {
    archiveCloseFocusRef.current = null;
    if (archiveView) {
      // The main tree's saved position would be put back over the reveal.
      const main = sessionsPanelRef.current?.querySelector(".sidebar-sessions-view .session-tree-scroll");
      if (main) panelScrollTopsRef.current.delete(main);
      setArchiveView(false);
    }
    const groupKey = workspaceKeyOf(forked);
    if (Object.hasOwn(groupExpansion, groupKey) && groupExpansion[groupKey] === false) {
      const next = { ...groupExpansion };
      // Re-inserted, so the choice counts as the newest one kept.
      delete next[groupKey];
      next[groupKey] = true;
      setGroupExpansion(next);
      saveGroupExpansion(next);
    }
    const fromRow = fromRowKey ? `[data-row-key="${CSS.escape(fromRowKey)}"]` : null;
    openRevealFocusRef.current = {
      sessionId: forked.id,
      takeFocusFrom: (active) => (fromRow !== null && active.closest(fromRow) !== null) || active === archiveCloseFocusRef.current,
    };
    handleSelectSessionFromList(forked, undefined, undefined, { keepSidebarOpen: fromRowKey !== null });
    // The route invalidated the list: the next load has the copy.
    void loadSessions();
  };
  const openForkedRef = useRef(openForked);
  openForkedRef.current = openForked;

  // One fork per session at a time: F again on a session whose fork is under
  // way does nothing; another session's Fork goes ahead.
  const forkingIdsRef = useRef(new Set<string>());
  const forkFamily = useCallback(async (row: SessionRow) => {
    const source = row.family.root;
    if (source.transient || forkingIdsRef.current.has(source.id)) return;
    forkingIdsRef.current.add(source.id);
    const selectedAtClick = selectedSessionIdRef.current;
    try {
      const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(source.id)}/fork`), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: "{}",
      });
      const data = await res.json().catch(() => ({})) as { session?: SessionInfo; code?: string; error?: string };
      if (!res.ok || !data.session) {
        const { key, params } = forkFailureMessage(data.code, data.error ?? `HTTP ${res.status}`);
        showToast(t(key, params));
        // Deleted elsewhere (the pi CLI, another window): its row goes.
        if (data.code === "not_found") void loadSessions();
        return;
      }
      const forked = data.session;
      // The copy's name ends in the suffix that tells it from its source: the
      // toast's ellipsis cuts the name before it, never the suffix. A copy
      // left unnamed (its source had no title) is cut as other toasts are.
      const title = sessionRowTitle(forked);
      const { head: message, tail } = splitBeforeForkSuffix(t("sidebar.forkedToast", { title }), title)
        ?? { head: t("sidebar.forkedToast", { title: shortTitle(title, TOAST_TITLE_MAX) }), tail: undefined };
      if (selectedSessionIdRef.current !== selectedAtClick) {
        // Another session was opened meanwhile: the user stays there. The
        // copy waits in its group, unread (so it shows beyond the group's
        // limit), and the toast offers to open it.
        setAllSessions((current) => (current.some((session) => session.id === forked.id) ? current : [forked, ...current]));
        const forkMarkedAt = serverClockRef.current!.toServer();
        setUnreadMarks((prev) => new Map(prev).set(forked.id, forkMarkedAt));
        void loadSessions();
        showToast(message, [{ id: "open", label: t("sidebar.open"), onClick: () => openForkedRef.current(forked, null) }], tail);
        return;
      }
      openForkedRef.current(forked, row.key);
      showToast(message, [], tail);
    } catch (error) {
      showToast(t("sidebar.forkFailed", { error: error instanceof Error ? error.message : String(error) }));
    } finally {
      forkingIdsRef.current.delete(source.id);
    }
  }, [loadSessions, showToast, t, serverClockRef, setAllSessions]);

  const runSessionAction = (id: SessionMenuActionId, row: SessionRow, shiftKey: boolean) => {
    if (extOwnsDelete && id === "delete") return; // takeover: the extension owns the deletion flow
    const { family } = row;
    switch (id) {
      case "pin": setFamilyPinned(family, true); break;
      case "unpin": setFamilyPinned(family, false); break;
      case "rename": startRename(family); break;
      case "fork": void forkFamily(row); break;
      case "mark-read": markFamilyRead(family, true); break;
      case "mark-unread": markFamilyRead(family, false); break;
      case "archive": archiveFamily(family); break;
      case "unarchive": restoreFamily(family); break;
      case "delete": requestDelete(family, shiftKey); break;
    }
  };

  const openRowMenu = useCallback((row: SessionRow, anchor: SidebarMenuAnchor, opener: HTMLElement | null) => {
    if (row.status.transient) return;
    setMenu({ kind: "row", row, anchor, opener });
  }, []);

  // Right-click: an extension listening for the downstream event (a pi-web
  // integration) claims the row first; only an unclaimed event opens the
  // built-in menu. A transient row has nothing to offer, so the browser's own
  // menu stays.
  const handleContextMenu = useCallback((row: SessionRow, event: ReactMouseEvent) => {
    const session = row.family.root;
    if (session.id === renamingRootId || session.id === confirmDeleteRootId) return;
    if (dispatchSessionRowContextMenu({
      id: session.id,
      path: session.path,
      cwd: session.cwd,
      name: session.name,
      clientX: event.clientX,
      clientY: event.clientY,
      refresh: () => { void loadSessions(); },
    })) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    if (session.transient) return;
    event.preventDefault();
    const rowElement = event.currentTarget instanceof HTMLElement ? event.currentTarget : null;
    // The keyboard's context-menu key reports no pointer position.
    const anchor: SidebarMenuAnchor = event.clientX === 0 && event.clientY === 0 && rowElement
      ? buttonAnchor(rowElement, "start")
      : { kind: "point", x: event.clientX, y: event.clientY };
    // Focus goes back into the row it came from (the keyboard case). An
    // element elsewhere (the composer) is not made the menu's opener, whose
    // next click the menu would take as "close"; it gets focus back after.
    const active = document.activeElement;
    const inRow = active instanceof HTMLElement && rowElement !== null && rowElement.contains(active);
    contextMenuFocusRef.current = !inRow && active instanceof HTMLElement && active !== document.body ? active : null;
    openRowMenu(row, anchor, inRow ? active : null);
  }, [confirmDeleteRootId, loadSessions, openRowMenu, renamingRootId]);

  const treeSelectionInput = useMemo(() => ({
    sessions: allSessions,
    uiState,
    runningIds: runningSessionIds,
    awaitingIds: awaitingInputSessionIds,
    unreadIds: unreadSessionIds,
    selectedSessionId,
  }), [allSessions, uiState, runningSessionIds, awaitingInputSessionIds, unreadSessionIds, selectedSessionId]);


  const saveArchiveFolds = useCallback((next: readonly string[]) => {
    setArchiveCollapsed(next);
    saveArchiveCollapsed(next);
  }, []);
  const setAllArchiveGroupsExpanded = useCallback((expanded: boolean) => {
    const keys = archiveGroups.map((row) => row.project.key);
    const others = archiveCollapsed.filter((key) => !keys.includes(key));
    saveArchiveFolds(expanded ? others : [...others, ...keys]);
  }, [archiveCollapsed, archiveGroups, saveArchiveFolds]);
  const handleToggleArchiveGroup = useCallback((projectKey: string, all: boolean) => {
    const expanded = archiveCollapsed.includes(projectKey);
    if (all) {
      setAllArchiveGroupsExpanded(expanded);
      return;
    }
    saveArchiveFolds(expanded ? archiveCollapsed.filter((key) => key !== projectKey) : [...archiveCollapsed, projectKey]);
  }, [archiveCollapsed, saveArchiveFolds, setAllArchiveGroupsExpanded]);

  const handleArchiveGroupMenu = useCallback((project: SidebarProject, opener: HTMLElement) => {
    setMenu({ kind: "archive-group", project, anchor: buttonAnchor(opener, "end"), opener });
  }, []);

  const handleGroupMenu = useCallback((project: SidebarProject, opener: HTMLElement) => {
    const now = Date.now();
    const olderCount = familiesToArchive(treeSelectionInput, project.key, ARCHIVE_OLDER_THAN_MS, now).length;
    const allCount = familiesToArchive(treeSelectionInput, project.key, "all", now).length;
    setMenu({ kind: "group", project, olderCount, allCount, anchor: buttonAnchor(opener, "end"), opener });
  }, [treeSelectionInput]);

  // A group menu's two archive items: the same families, by age or all of them
  // ("Archive all sessions", upstream #1969).
  const archiveProjectSessions = useCallback((project: SidebarProject, olderThanMs: number | "all") => {
    const ids = familiesToArchive(treeSelectionInput, project.key, olderThanMs, Date.now());
    archiveFamilies(ids.flatMap((id) => {
      const family = familyByRootId.get(id);
      return family ? [family] : [];
    }));
  }, [archiveFamilies, familyByRootId, treeSelectionInput]);

  const archiveOlderSessions = useCallback((project: SidebarProject) => {
    archiveProjectSessions(project, ARCHIVE_OLDER_THAN_MS);
  }, [archiveProjectSessions]);

  const archiveAllSessions = useCallback((project: SidebarProject) => {
    archiveProjectSessions(project, "all");
  }, [archiveProjectSessions]);

  // A group's "+": a new session at once. The current project starts in the
  // sidebar's worktree, another one in its root (the main checkout); the bar
  // above the fresh composer picks another worktree. The group's own key and
  // root go along, so a worktree is never taken for another project, and a
  // pinned project without sessions keeps its server identity.
  const handleGroupNew = useCallback((project: SidebarProject, opener: HTMLElement) => {
    setMenu(null);
    const target = newSessionTargetForProject(project, newSessionCwd);
    if (newSessionCwdGone && target.cwd === newSessionCwd) askFolderForNewSession(opener);
    else startNewSessionIn(target);
  }, [askFolderForNewSession, newSessionCwd, newSessionCwdGone, startNewSessionIn]);

  const closeMenu = useCallback(() => setMenu(null), []);

  // After a right-click menu, focus returns to where it was unless the chosen
  // action put it somewhere (a rename field, a delete confirmation).
  useEffect(() => {
    if (menu !== null) return;
    const previous = contextMenuFocusRef.current;
    contextMenuFocusRef.current = null;
    if (!previous?.isConnected) return;
    const active = document.activeElement;
    if (!active || active === document.body) previous.focus({ preventScroll: true });
  }, [menu]);

  // A row whose menu is open can leave the tree (archived or deleted in
  // another window): its menu goes with it.
  const visibleRows = archiveView ? archiveRows : model.rows;
  useEffect(() => {
    if (menu?.kind !== "row") return;
    if (!visibleRows.some((row) => row.key === menu.row.key)) setMenu(null);
  }, [menu, visibleRows]);

  // Rows are rebuilt on every refresh; the menu acts on the current one.
  const menuRow = menu?.kind === "row"
    ? (visibleRows.find((row): row is SessionRow => row.kind === "session" && row.key === menu.row.key) ?? menu.row)
    : null;

  const handleSelectFamily = useCallback((family: SessionFamily) => {
    handleSelectSessionFromList(family.root);
  }, [handleSelectSessionFromList]);

  // Every group at once: a group's menu, or Alt+click on its header.
  // Re-inserted, so the choices count as the newest ones kept.
  const setAllGroupsExpanded = useCallback((expanded: (project: SidebarProject) => boolean) => {
    const next = { ...groupExpansion };
    for (const project of model.projects) {
      delete next[project.key];
      next[project.key] = expanded(project);
    }
    setGroupExpansion(next);
    saveGroupExpansion(next);
  }, [groupExpansion, model.projects]);

  // Expanding or collapsing a group only changes the view: it never moves the
  // cwd (picking a project does that, in the files tab). With Alt, every
  // group follows the one clicked, as in a Finder outline.
  const handleToggleGroup = useCallback((projectKey: string, all: boolean) => {
    const project = projectByKey.get(projectKey);
    if (!project) return;
    const expanded = !isGroupExpanded(project, groupExpansion);
    if (all) {
      setAllGroupsExpanded(() => expanded);
      return;
    }
    const next = { ...groupExpansion };
    // Re-inserted, so the choice counts as the newest one kept.
    delete next[projectKey];
    next[projectKey] = expanded;
    setGroupExpansion(next);
    saveGroupExpansion(next);
  }, [groupExpansion, projectByKey, setAllGroupsExpanded]);

  const handleShowMore = useCallback((key: string) => {
    setMoreShown((prev) => showMoreFamilies(prev, key));
  }, []);
  const handleShowLess = useCallback((key: string) => {
    setMoreShown((prev) => showLessFamilies(prev, key));
  }, []);

  const handleTogglePinned = () => {
    const next = !pinnedCollapsed;
    setPinnedCollapsed(next);
    savePinnedCollapsed(next);
  };

  // "Open in Files" of another project is a deliberate project switch, the
  // same as choosing it in the files tab's project list.
  const openProjectInFiles = (project: SidebarProject) => {
    if (!project.current) setSelectedCwd(project.root);
    filesTabFocusRef.current = "project-button";
    switchTab("files");
  };

  const handleOpenOtherProject = () => {
    filesTabFocusRef.current = "project-list";
    switchTab("files");
  };
  // Once the files tab shows, the project button takes the focus, or its
  // menu opens below it (the menu takes the focus: its filter or first project).
  useEffect(() => {
    const target = filesTabFocusRef.current;
    if (!target || sidebarTab !== "files") return;
    filesTabFocusRef.current = null;
    if (target === "project-list") filesPickerRef.current?.openMenu("project");
    else filesPickerRef.current?.button("project")?.focus({ preventScroll: true });
  }, [sidebarTab]);

  // Capability takeover (aiti fork): when an extension declares session-delete (ui.provides),
  // the built-in delete flow is owned by that extension (e.g. session-manager's archive-first,
  // delete-on-the-archived-record) — drop the entry from the row menu and ignore the action.
  const extOwnsDelete = useExtProvides().has(EXT_PROVIDES.sessionDelete);
  // aiti fork: workspacePickerActions slot has a provider → the project menu gets the extension's
  // manage actions at its bottom (gated so an empty slot renders no footer box at all).
  const workspaceSlotItems = useExtSlotItems("workspacePickerActions");
  const projectMenuFooter = workspaceSlotItems.length > 0 ? (
    <ExtSlot
      name="workspacePickerActions"
      extra={{
        projects: recentProjects.map((p) => ({ key: p.key, root: p.root })),
        allProjects: getRecentProjects(allSessions).map((p) => ({ key: p.key, root: p.root })),
        selectedCwd: selectedCwd ?? selectedCwdProp ?? null,
        hiddenWorkspaces,
        onSelect: (root: string) => { setSelectedCwd(root); },
        onClose: () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); },
      } satisfies WorkspacePickerActionsProps}
    />
  ) : undefined;

  const sessionMenuItems = (row: SessionRow): SidebarMenuItem[] => sessionMenuEntries(row.context, row.status)
    .filter((entry) => !(extOwnsDelete && entry.kind === "action" && entry.id === "delete"))
    .map((entry, index) => {
    if (entry.kind === "separator") return { type: "separator", id: `separator-${index}` };
    const label = t(SESSION_ACTION_LABEL_KEYS[entry.id]);
    return {
      type: "item",
      id: entry.id,
      label: entry.id === "delete" ? `${label}…` : label,
      icon: sessionActionIcon(entry.id),
      shortcut: entry.shortcut,
      danger: entry.id === "delete",
      disabled: entry.disabledReason !== undefined,
      disabledReason: entry.disabledReason === "running" ? t("sidebar.cannotArchiveRunning") : undefined,
      onSelect: ({ shiftKey }) => runSessionAction(entry.id, row, shiftKey),
    };
  });

  // An archive header's ⋯ (upstream #1351 fold follow-up): restore every family
  // of the project, or delete them one by one through the family delete flow.
  const archiveGroupMenuItems = (project: SidebarProject): SidebarMenuItem[] => {
    const ids = archivedFamilyIds(treeSelectionInput, { projectKey: project.key });
    const deleteOne = async (sessionId: string) => {
      try {
        await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}`), { method: "DELETE" });
        onSessionDeleted?.(sessionId);
      } catch {
        // 该行保留；下次刷新见真章。
      }
    };
    return [
      {
        type: "item",
        id: "restore-all",
        label: t("sidebar.restoreAllArchived", { count: ids.length }),
        icon: <RestoreIcon />,
        disabled: ids.length === 0,
        onSelect: () => {
          const snapshot = snapshotUiState(ids);
          void applyUiState({ action: "set", ids, archived: false });
          void loadSessions();
          showToast(t("sidebar.restoredToast", { count: ids.length }), [
            { id: "undo", label: t("sidebar.undo"), onClick: () => { void applyUiState({ action: "restore", entries: snapshot }); } },
          ]);
        },
      },
      { type: "separator", id: "separator-archive-group-delete" },
      {
        type: "item",
        id: "delete-all",
        label: t("sidebar.deleteAllArchived", { count: ids.length }),
        icon: <TrashIcon />,
        danger: true,
        disabled: ids.length === 0,
        onSelect: () => { void Promise.all(ids.map((id) => deleteOne(id))); },
      },
    ];
  };

  const groupMenuItems = (project: SidebarProject, olderCount: number, allCount: number): SidebarMenuItem[] => {
    const archivedCount = archiveIndex.countByProject.get(project.key) ?? 0;
    // Within the project's band; disabled at its edges.
    const up = adjacentProjectMove(model.projects, project.key, "up");
    const down = adjacentProjectMove(model.projects, project.key, "down");
    const nameItems = projectNameMenuEntries(project).map((id): SidebarMenuItem => (id === "rename-project" ? {
      type: "item",
      id,
      label: t("sidebar.renameProject"),
      icon: <PencilIcon />,
      onSelect: () => startProjectRename(project),
    } : {
      type: "item",
      id,
      label: t("sidebar.resetProjectName"),
      icon: <RestoreIcon />,
      onSelect: () => { void applyUiState({ action: "rename-project", projectKey: project.key, name: null }); },
    }));
    return [
      {
        type: "item",
        id: "pin-project",
        label: t(project.pinned ? "sidebar.unpinProject" : "sidebar.pinProject"),
        icon: project.pinned ? <PinOffIcon /> : <PinIcon />,
        onSelect: () => { void applyUiState({ action: "pin-project", projectKey: project.key, root: project.root, pinned: !project.pinned }); },
      },
      ...nameItems,
      {
        type: "item",
        id: "move-up",
        label: t("sidebar.moveProjectUp"),
        icon: <ChevronIcon className="sidebar-icon-up" />,
        disabled: up === null,
        onSelect: () => { if (up) moveProject(project.key, up.anchorKey, up.position); },
      },
      {
        type: "item",
        id: "move-down",
        label: t("sidebar.moveProjectDown"),
        icon: <ChevronIcon className="sidebar-icon-down" />,
        disabled: down === null,
        onSelect: () => { if (down) moveProject(project.key, down.anchorKey, down.position); },
      },
      {
        type: "item",
        id: "archive-older",
        label: t("sidebar.archiveOlderThanWeek", { count: olderCount }),
        icon: <ArchiveIcon />,
        disabled: olderCount === 0,
        onSelect: () => archiveOlderSessions(project),
      },
      {
        type: "item",
        id: "archive-all",
        label: t("sidebar.archiveAllSessions", { count: allCount }),
        icon: <ArchiveIcon />,
        disabled: allCount === 0,
        onSelect: () => archiveAllSessions(project),
      },
      {
        type: "item",
        id: "open-in-files",
        label: t("sidebar.openInFilesTab"),
        icon: <FolderIcon />,
        onSelect: () => openProjectInFiles(project),
      },
      { type: "separator", id: "separator-groups" },
      {
        // This project open, every other one closed.
        type: "item",
        id: "collapse-others",
        label: t("sidebar.collapseOtherGroups"),
        icon: <ChevronIcon />,
        disabled: model.projects.every((other) => isGroupExpanded(other, groupExpansion) === (other.key === project.key)),
        onSelect: () => setAllGroupsExpanded((other) => other.key === project.key),
      },
      {
        type: "item",
        id: "expand-all",
        label: t("sidebar.expandAllGroups"),
        icon: <ChevronIcon className="sidebar-icon-down" />,
        disabled: model.projects.every((other) => isGroupExpanded(other, groupExpansion)),
        onSelect: () => setAllGroupsExpanded(() => true),
      },
      { type: "separator", id: "separator" },
      {
        type: "item",
        id: "view-archived",
        label: t("sidebar.viewArchived", { count: archivedCount }),
        icon: <ArchiveIcon />,
        disabled: archivedCount === 0,
        onSelect: () => openArchiveView(project.key),
      },
    ];
  };

  let menuTitle: string | undefined;
  let menuLabel = "";
  // Room for "Archive sessions older than 7 days · N".
  let menuWidth: number | undefined;
  let menuItems: SidebarMenuItem[] | undefined;
  if (menu?.kind === "row" && menuRow) {
    const row = menuRow;
    menuTitle = sessionRowTitle(row.family.root);
    menuLabel = t("sidebar.sessionActions");
    menuItems = sessionMenuItems(menuRow);
  } else if (menu?.kind === "archive-group") {
    const project = projectByKey.get(menu.project.key) ?? menu.project;
    menuTitle = project.name;
    menuLabel = t("sidebar.archivedProjectActions", { name: project.name });
    menuItems = archiveGroupMenuItems(project);
    menuWidth = 264;
  } else if (menu?.kind === "group") {
    // The project as the tree has it now: pinned, unpinned, renamed or moved in another window while the menu is open.
    const project = projectByKey.get(menu.project.key) ?? menu.project;
    menuTitle = project.name;
    menuLabel = t("sidebar.projectActions", { name: project.name });
    menuItems = groupMenuItems(project, menu.olderCount, menu.allCount);
    menuWidth = 264;
  }

  // The tree row (and the button in it) that the open menu belongs to.
  const activeMenuRowKey = menu?.kind === "row"
    ? menu.row.key
    : menu?.kind === "group" ? `group:${menu.project.key}`
    : menu?.kind === "archive-group" ? `archive:${menu.project.key}` : null;

  const treeLayout = isMobile ? "mobile" : "desktop";
  // Until pins and archive have loaded, archived rows would flash in.
  const treeLoading = loading || !uiStateLoaded;
  const treeProps = {
    layout: treeLayout,
    loading: treeLoading,
    error,
    renamingRootId,
    renamingProjectKey,
    confirmDeleteRootId,
    activeMenuRowKey,
    onSelectFamily: handleSelectFamily,
    onPrefetchFamily: handlePrefetchFamily,
    onPrefetchCancel: cancelHoverPrefetch,
    onToggleGroup: handleToggleGroup,
    onShowMore: handleShowMore,
    onShowLess: handleShowLess,
    onTogglePinned: handleTogglePinned,
    onArchiveFamily: archiveFamily,
    onRestoreFamily: restoreFamily,
    onOpenRowMenu: openRowMenu,
    onRowContextMenu: handleContextMenu,
    onRenameCommit: (family: SessionFamily, value: string) => { void commitRename(family, value); },
    onRenameCancel: () => setRenamingRootId(null),
    onRenameProjectCommit: commitProjectRename,
    onRenameProjectCancel: () => { if (renamingProjectKey) endProjectRename(renamingProjectKey); },
    onDeleteConfirm: (family: SessionFamily) => { void performDelete(family); },
    onDeleteCancel: () => {
      const rootId = confirmDeleteRootId;
      setConfirmDeleteRootId(null);
      // Cancel goes with the confirmation: the row's own button takes focus.
      if (rootId) focusAfterCommit(() => familyRowButton(rootId));
    },
    onGroupNew: handleGroupNew,
    onGroupMenu: handleGroupMenu,
    onPinEmptyGroup: (project: SidebarProject) => {
      void applyUiState({ action: "pin-project", projectKey: project.key, root: project.root, pinned: true });
      // The button goes with the pin: its group's header takes the focus.
      focusAfterCommit(() => groupHeaderButton(project.key));
    },
    onToggleArchiveGroup: handleToggleArchiveGroup,
    onArchiveGroupMenu: handleArchiveGroupMenu,
    onOpenOtherProject: handleOpenOtherProject,
    onOpenArchive: openArchiveView,
    // The archive view has no group rows: only the main tree's can be dragged.
    onMoveGroup: moveProject,
  } as const;

  const explorerCwd = selectedCwd ?? selectedCwdProp ?? null;
  // The toolbar row's search button searches the files on the files tab:
  // the head has no search of its own.
  const searchesFiles = sidebarTab === "files" && explorerCwd !== null;
  // What the toolbar row's widths depend on (the chosen tab's label is bolder).
  useHeaderFit(headerRef, [t("sidebar.tabSessions"), t("sidebar.tabFiles"), t("sidebar.new"), explorerCwd && changesCount > 0 ? changesCount : "", sidebarTab].join("\n"));
  const archivedCount = model.archivedCount;

  return (
    <div className={`session-sidebar${toast ? " has-toast" : ""}`}>
      {customPathOpen && (
        <DirectoryPicker
          initialPath={customPathValue}
          busy={customPathValidating}
          error={customPathError}
          onCancel={cancelCustomPath}
          onSelect={(path) => void commitCustomPath(path)}
        />
      )}
      {/* One toolbar row, in the cells of the chat's top bar beside it (its
          line continues that bar's): Sessions | Files, then New and the
          search of the tab in view. Only the two tabs are the tablist. */}
      <div ref={headerRef} className="sidebar-header">
        <div className="sidebar-tabs-list" role="tablist" aria-label={t("sidebar.tabsLabel")}>
          <button
            ref={sessionsTabRef}
            type="button"
            role="tab"
            id="session-sidebar-tab-sessions"
            aria-selected={sidebarTab === "sessions"}
            aria-controls="session-sidebar-panel-sessions"
            tabIndex={sidebarTab === "sessions" ? 0 : -1}
            className={`sidebar-tab${sidebarTab === "sessions" ? " is-selected" : ""}`}
            onClick={() => switchTab("sessions")}
            onKeyDown={handleTabKeyDown}
          >
            <MessageIcon size={13} className="sidebar-tab-icon" />
            <span className="sidebar-tab-label">{t("sidebar.tabSessions")}</span>
          </button>
          <button
            ref={filesTabRef}
            type="button"
            role="tab"
            id="session-sidebar-tab-files"
            aria-selected={sidebarTab === "files"}
            aria-controls="session-sidebar-panel-files"
            tabIndex={sidebarTab === "files" ? 0 : -1}
            title={explorerCwd && changesCount > 0 ? t("sidebar.changedFiles", { count: changesCount }) : undefined}
            className={`sidebar-tab${sidebarTab === "files" ? " is-selected" : ""}`}
            onClick={() => switchTab("files")}
            onKeyDown={handleTabKeyDown}
          >
            <FolderIcon size={13} className="sidebar-tab-icon" />
            <span className="sidebar-tab-label">{t("sidebar.tabFiles")}</span>
            {explorerCwd && changesCount > 0 && <span className="sidebar-tab-count" aria-hidden="true">{changesCount}</span>}
          </button>
        </div>
        <span className="sidebar-header-spacer" />
        <button
          type="button"
          className="sidebar-new-button"
          onClick={(event) => handleNewSession(event.currentTarget)}
          disabled={!newSessionCwd}
          title={newSessionCwd
            ? t(newSessionCwdGone ? "sidebar.newSessionFolderGone" : "sidebar.newSessionTitle", { path: newSessionCwd })
            : t("sidebar.selectProject")}
        >
          <PlusIcon size={12} />
          <span className="sidebar-new-label">{t("sidebar.new")}</span>
        </button>
                <button
          type="button"
          onClick={() => {
            // The search of the tab in view: the files tab's searches its
            // files; without a folder there, it opens the sessions tab's.
            if (searchesFiles) {
              setFileSearchOpen((open) => !open);
              return;
            }
            if (sidebarTab !== "sessions") {
              switchTab("sessions");
              setSessionSearchOpen(true);
              return;
            }
            setSessionSearchOpen((open) => !open);
          }}
          title={searchesFiles ? t("sidebar.searchFiles") : t("sidebar.toggleSessionSearch")}
          aria-label={searchesFiles ? t("sidebar.searchFiles") : t("sidebar.toggleSessionSearch")}
          aria-expanded={searchesFiles ? fileSearchOpen : sessionSearchOpen}
          aria-controls={searchesFiles ? "file-search-input" : "session-search-input"}
          className={`sidebar-search-toggle${(searchesFiles ? fileSearchOpen : sessionSearchOpen) ? " is-active" : ""}`}
        >
          <SearchIcon size={16} />
                </button>
        {/* aiti fork: 手动刷新（会话页）——绿闪确认走上游 ToolbarIconButton 的 done 模式 */}
        <ToolbarIconButton
          onClick={() => { void loadSessions(false, true); }}
          title={t("sidebar.refreshTitle")}
          done={manualRefreshDone}
        >
          <RefreshIcon size={12} />
        </ToolbarIconButton>      </div>

      {/* aiti fork: extension content slot under the sidebar toolbar (session-manager's
          SidebarContentDock etc. render here; nothing without a registered provider). */}
      <ExtSlot name="sidebar" />

      {/* Sessions tab: every project's sessions, or the archive */}
      <div
        ref={sessionsPanelRef}
        id="session-sidebar-panel-sessions"
        role="tabpanel"
        aria-labelledby="session-sidebar-tab-sessions"
        hidden={sidebarTab !== "sessions"}
        className="sidebar-panel"
        onScrollCapture={rememberScroll}
      >
        {sessionSearchOpen && (
          <div className="sidebar-search">
            <input
              id="session-search-input"
              type="search"
              autoFocus
              value={sessionSearchQuery}
              maxLength={200}
              aria-label={t("sidebar.searchSessions")}
              placeholder={t("sidebar.searchSessions")}
              onChange={(event) => setSessionSearchQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Escape" && !event.nativeEvent.isComposing && event.keyCode !== 229) {
                  event.stopPropagation();
                  setSessionSearchQuery("");
                }
              }}
              className="sidebar-search-input"
            />
          </div>
        )}
        <SessionSearch
          open={sessionSearchOpen}
          query={sessionSearchQuery}
          selectedSessionId={selectedSessionId}
          onSelectSession={handleSelectSessionFromList}
          onSelectSideChat={onSelectSideChat}
          sessions={allSessions}
          archivedSessionIds={archiveIndex.ids}
          projectNames={projectNames}
        >
          {/* Kept mounted under the archive view, so going back finds it as it was. */}
          <div className="sidebar-sessions-view" hidden={archiveView}>
            <SessionTree
              {...treeProps}
              rows={model.rows}
              emptyLabel={t("sidebar.noSessions")}
              reveal={treeReveal}
              onRevealHandled={handleRevealHandled}
            />
          </div>
          {archiveView && (
            <div className="sidebar-sessions-view">
              <div className="sidebar-archive-bar">
                <button
                  ref={archiveBackRef}
                  type="button"
                  className="sidebar-archive-back"
                  title={t("sidebar.backToSessions")}
                  aria-label={`${t("sidebar.backToSessions")}: ${t("sidebar.archivedCount", { count: archivedCount })}`}
                  onClick={() => setArchiveView(false)}
                >
                  <ChevronIcon size={13} className="sidebar-icon-back" />
                  <span>{t("sidebar.archived")}</span>
                  <span className="sidebar-archive-count">· {archivedCount}</span>
                </button>
              </div>
              <SessionTree {...treeProps} rows={archiveRows} emptyLabel={t("sidebar.noArchived")} />
            </div>
          )}
        </SessionSearch>
      </div>

      {/* Files tab: the project and worktree in use, and its files */}
      <div
        ref={filesPanelRef}
        id="session-sidebar-panel-files"
        role="tabpanel"
        aria-labelledby="session-sidebar-tab-files"
        hidden={sidebarTab !== "files"}
        className="sidebar-panel"
        onScrollCapture={rememberScroll}
      >
        {/* One head: the folder in use, then what is done with it. The
            buttons are the head's, not the picker's: its group names only
            the project and worktree. */}
        <div className="sidebar-files-head">
          {/* The project and worktree in use: the same picker as the bar above a
              fresh composer, as two boxes. Its worktree box shows only at the
              top of a git checkout (repo subdirs keep their own project
              identity, so switching from them would jump projects); a disabled
              box says why elsewhere. The list comes from the loaded project
              (not just its forCwd), so switching between worktrees of one
              project keeps the box instead of flickering while it refetches. */}
          <ProjectWorktreePicker
            handleRef={filesPickerRef}
            layout="stacked"
            context={newSessionContext ?? { project: null, worktrees: null, currentWorktreePath: null, projects: projectChoiceList }}
            mobile={isMobile}
            label={t("sidebar.projectAndWorktree")}
            placeholder={initialSessionId && !restoredRef.current ? "" : t("sidebar.selectProject")}
            homeDir={homeDir}
            projectActivity={projectActivity}
            worktreeHint={inactiveWorktreeSelector}
            newWorktreeTitle={t("sidebar.createWorktreeTitle")}
            onPick={handleFilesPick}
            onUseDefaultDirectory={() => { void handleDefaultCwd(); }}
            onOpenFolder={handleCustomPathClick}
            onRefreshWorktrees={refreshWorktrees}
            onCreateWorktree={createWorktree}
            onRemoveWorktree={handleRemoveWorktree}
            projectMenuFooter={projectMenuFooter}
          />
          {/* Always the same buttons in the same places: the changes view
              stays (disabled) while there is nothing changed, so nothing
              moves as an agent edits files and commits. The folder's
              actions first, the tree's two views last (what it lists, then
              its changes); its search is the header's search button. */}
          {explorerCwd && (
            <div className="sidebar-files-actions" role="group" aria-label={t("sidebar.fileActions")}>
              {onOpenTerminal && (
                <ToolbarIconButton
                  onClick={() => onOpenTerminal(explorerCwd)}
                  title={t("terminal.open")}
                >
                  <TerminalIcon size={14} />
                </ToolbarIconButton>
              )}
              <ToolbarIconButton
                onClick={() => { void openInFileManager(); }}
                disabled={fileManagerUnavailable}
                title={fileManagerUnavailable
                  ? t(fileManager?.reason === "remote" ? "sidebar.openInExplorerRemoteOnly" : "sidebar.openInExplorerUnsupported")
                  : fileManagerLabel}
              >
                <FolderIcon size={14} />
              </ToolbarIconButton>
              <ToolbarIconButton
                onClick={() => fileExplorerRef.current?.openUploadPicker("files")}
                disabled={explorerUploadBusy}
                title={t("sidebar.uploadFilesTitle")}
              >
                <UploadIcon size={14} />
              </ToolbarIconButton>
              <ToolbarIconButton
                onClick={() => {
                  if (onExplorerRefresh) onExplorerRefresh();
                  else setExplorerKey((k) => k + 1);
                  setExplorerRefreshDone(true);
                  if (explorerRefreshTimerRef.current) clearTimeout(explorerRefreshTimerRef.current);
                  explorerRefreshTimerRef.current = setTimeout(() => setExplorerRefreshDone(false), 2000);
                }}
                title={t("sidebar.refreshExplorer")}
                done={explorerRefreshDone}
              >
                {explorerRefreshDone ? <CheckIcon size={14} /> : <RefreshIcon size={14} />}
              </ToolbarIconButton>
              <ToolbarIconButton
                onClick={() => {
                  const next = !showIgnoredFiles;
                  setShowIgnoredFiles(next);
                  saveShowIgnoredFiles(next);
                }}
                title={t("sidebar.showIgnoredFiles")}
                pressed={showIgnoredFiles}
                className="sidebar-files-views-start"
              >
                <EyeIcon size={14} />
              </ToolbarIconButton>
              <ToolbarIconButton
                onClick={() => setChangesCollapsed((v) => !v)}
                disabled={changesCount === 0}
                title={t("sidebar.changedFiles", { count: changesCount })}
                pressed={changesCount > 0 && !changesCollapsed}
              >
                <ChangesIcon size={14} />
              </ToolbarIconButton>
            </div>
          )}
        </div>

        {explorerCwd && fileManagerErrorMessage && (
          <div role="alert" className="sidebar-files-error">
            <span className="sidebar-files-error-text">{fileManagerErrorMessage}</span>
            <DismissButton onClick={() => setFileManagerError(null)} title={t("files.dismissError")} />
          </div>
        )}
        {/* Mounted whenever there is a cwd, also while the tab is hidden, so the
            expanded tree, a search and an upload in progress survive a switch. */}
        <div ref={explorerScrollRef} className="sidebar-files-scroll scrollbar-subtle">
          {explorerCwd && (
            <FileExplorer
              ref={fileExplorerRef}
              cwd={explorerCwd}
              onOpenFile={onOpenFile ?? (() => {})}
              onOpenFolder={onOpenFolder}
              onEntryMoved={onFileEntryMoved}
              onEntryDeleted={onFileEntryDeleted}
              refreshKey={explorerKey}
              onAtMention={onAtMention}
              onAtMentions={onAtMentions}
              onUploadBusyChange={setExplorerUploadBusy}
              changesCollapsed={changesCollapsed}
              onChangesCountChange={setChangesCount}
              fileSearchOpen={fileSearchOpen}
              onFileSearchOpenChange={setFileSearchOpen}
              showHidden={showIgnoredFiles}
            />
          )}
        </div>
      </div>

      <SidebarMenu
        open={menu !== null}
        anchor={menu?.anchor ?? null}
        sheet={isMobile}
        ariaLabel={menuLabel}
        title={menuTitle}
        items={menuItems}
        cancelLabel={t("sidebar.cancel")}
        onClose={closeMenu}
        returnFocusTo={menu?.opener ?? null}
        width={menuWidth}
      />
      <SidebarToast toast={toast} onDismiss={() => setToast(null)} dismissLabel={t("sidebar.dismiss")} />
    </div>
  );
}
