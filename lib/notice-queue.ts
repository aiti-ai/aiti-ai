// The page's notice shelf: at most MAX_NOTICES show at once, the oldest leaves first
// (marked `exiting` for its animation, then removed), and the rest wait their turn.

export type NoticeType = "info" | "success" | "warning" | "error";

export type NoticeItem = {
  id: string;
  message: string;
  type: NoticeType;
  exiting?: boolean;
  /** Does not expire on the countdown: it stays until closed. Multi-line notices
   * (command output such as /vault list) are rendered as a floating window and are
   * sticky, since a window that vanishes mid-drag or maximized is no window. */
  sticky?: boolean;
};

export type NoticeState = {
  visible: NoticeItem[];
  pending: NoticeItem[];
};

export type NoticeAction =
  | { type: "add"; notice: NoticeItem }
  | { type: "mark_oldest_exiting" }

  | { type: "dismiss"; id: string }
  | { type: "remove"; id: string };

export const MAX_NOTICES = 5;
/** How long the oldest notice shows, counted while it is not hovered or focused. */
export const NOTICE_VISIBLE_MS = 5000;
export const NOTICE_EXIT_ANIMATION_MS = 180;

export function createNoticeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `${Date.now()}-${Math.random().toString(36).slice(2)}`;
}

function markOldestNoticeExiting(notices: NoticeItem[]): NoticeItem[] {
  const index = notices.findIndex((notice) => !notice.exiting && !notice.sticky);
  if (index === -1) return notices;
  return notices.map((notice, i) => (
    i === index ? { ...notice, exiting: true } : notice
  ));
}

function fillPendingNotices(visible: NoticeItem[], pending: NoticeItem[]): NoticeState {
  let nextVisible = visible;
  let nextPending = pending;
  while (nextPending.length > 0 && nextVisible.length < MAX_NOTICES) {
    const [next, ...rest] = nextPending;
    nextVisible = [...nextVisible, next];
    nextPending = rest;
  }
  if (nextPending.length > 0 && !nextVisible.some((notice) => notice.exiting)) {
    nextVisible = markOldestNoticeExiting(nextVisible);
  }
  return { visible: nextVisible, pending: nextPending };
}

export function noticeReducer(state: NoticeState, action: NoticeAction): NoticeState {
  switch (action.type) {
    case "add": {
      // A new sticky notice replaces the previous one, visible or still queued: they
      // share the geometry aiti-float remembers (data-ext-float-key), so two would sit
      // on top of each other.
      const visible = action.notice.sticky
        ? state.visible.map((notice) => (notice.sticky && !notice.exiting ? { ...notice, exiting: true } : notice))
        : state.visible;
      const pending = action.notice.sticky
        ? state.pending.filter((notice) => !notice.sticky)
        : state.pending;
      if (visible.some((notice) => notice.exiting) || visible.length >= MAX_NOTICES) {
        return {
          visible: visible.some((notice) => notice.exiting)
            ? visible
            : markOldestNoticeExiting(visible),
          pending: [...pending, action.notice],
        };
      }
      return { ...state, visible: [...visible, action.notice], pending };
    }
    case "mark_oldest_exiting":
      return { ...state, visible: markOldestNoticeExiting(state.visible) };
    // Closed by hand: it leaves the way an expired one does, wherever it stands on the shelf.
    case "dismiss":
      if (!state.visible.some((notice) => notice.id === action.id && !notice.exiting)) return state;
      return {
        ...state,
        visible: state.visible.map((notice) => (notice.id === action.id ? { ...notice, exiting: true } : notice)),
      };
    case "remove": {
      const visible = state.visible.filter((notice) => notice.id !== action.id);
      return fillPendingNotices(visible, state.pending);
    }
    default:
      return state;
  }
}
