/**
 * Pending-archive client state (composer toolbar archive button).
 *
 * Page-level module state: every open tab renders the button from the same snapshot.
 * Data flow is event driven — one GET on first watch (with `since` for a silent state sync),
 * then the `sm:pending-archive` bus topic only.
 *
 * Toasts are live-only: they fire for events that arrive on the bus while the page is open
 * (archive success / system cancels such as failed or aborted runs). The initial snapshot
 * never toasts — what happened while the page was closed is state, not a notification — and
 * user-initiated cancels stay silent everywhere (the clicking tab has its button-state
 * feedback). The localStorage `seq` bookmark only guards against a duplicated bus delivery.
 */
import { apiUrl, getExtService, t, useEffect, useState } from "./host-shim";
import { showToast, type ToastTone } from "./toast";
import { refreshListChannels } from "./store";

const API = "/api/extensions/session-manager/pending-archive";
const SEEN_KEY = "sm.pending-archive.seen-seq";

export interface PendingRow {
  sessionId: string;
  rowId: string;
  cwd?: string;
  title?: string;
  /** Descendants archived together with the main session when the pending entry fires. */
  childIds?: string[];
  armedAt: number;
  state: "waiting" | "countdown";
  deadline?: number;
}

export interface PendingEvent {
  seq: number;
  kind: "archived" | "cancelled";
  sessionId: string;
  title?: string;
  cwd?: string;
  reason?: string;
  /** Archived event: child sessions skipped at the deadline (still running). */
  skipped?: number;
  at: number;
}

interface PendingState {
  items: PendingRow[];
  seq: number;
  loaded: boolean;
}

const state: PendingState = { items: [], seq: 0, loaded: false };
const listeners = new Set<() => void>();
let watching = false;

function emit(): void {
  for (const l of [...listeners]) {
    try { l(); } catch { /* subscriber errors must not break the loop */ }
  }
}

export function subscribePending(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export function getPendingState(): PendingState {
  return state;
}

/** Slot-component hook (same subscription pattern as the session store). */
export function usePendingArchive(): PendingState {
  const [, force] = useState(0);
  useEffect(() => {
    let alive = true;
    const off = subscribePending(() => { if (alive) force((v: number) => v + 1); });
    ensurePendingWatch();
    return () => { alive = false; off(); };
  }, []);
  return state;
}

export function canonicalId(id: string): string {
  const raw = String(id ?? "");
  return raw.startsWith("pi:") ? raw.slice(3) : raw;
}

export function pendingFor(sessionId: string | null | undefined): PendingRow | undefined {
  if (!sessionId) return undefined;
  const bare = canonicalId(sessionId);
  return state.items.find((i) => i.sessionId === bare);
}

function lastSeenSeq(): number {
  try { return Number(localStorage.getItem(SEEN_KEY) ?? 0) || 0; } catch { return 0; }
}

function markSeen(seq: number): void {
  if (!Number.isFinite(seq) || seq <= 0) return;
  try { localStorage.setItem(SEEN_KEY, String(seq)); } catch { /* quota/private mode */ }
}

function setItems(items: PendingRow[], seq?: number): void {
  state.items = Array.isArray(items) ? items.filter((i) => i && typeof i.sessionId === "string") : [];
  if (typeof seq === "number" && Number.isFinite(seq)) state.seq = Math.max(state.seq, seq);
  emit();
}

/** Ask the current session to end before archiving it (same reset the sidebar's delete path
 *  uses, expressed through host callbacks — no host change needed). Exported for the composer
 *  button's immediate-archive path too. */
export function resetViewIfArchived(sessionId: string, cwd?: string): void {
  try {
    const sessionSvc = getExtService<{
      get?: () => { sessionId?: string | null; session?: { cwd?: string } | null } | undefined;
    }>("pi-web.session");
    const snap = sessionSvc?.get?.();
    const current = snap?.sessionId;
    if (!current || canonicalId(String(current)) !== canonicalId(sessionId)) return;
    const targetCwd = cwd || snap?.session?.cwd || "";
    if (!targetCwd) return; // no workspace to start a fresh composer in — the list refresh is enough
    const ui = getExtService<{ get?: (name: string) => unknown }>("pi-web.ui");
    const onNewSession = ui?.get?.("onNewSession") as ((id: string, cwd: string) => void) | undefined;
    if (typeof onNewSession !== "function") return;
    const tempId = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    onNewSession(tempId, targetCwd);
  } catch { /* old host without the ui callbacks: the list refresh below is the fallback */ }
}

/** Cancel-reason → i18n toast: the status line carries the reason, the session name drops
 *  to its own line. An expired cancel is a plain notice; the rest mean the archive did not
 *  happen and deserve the alert icon. User cancels never reach this (filtered upstream). */
export function toastCancelReason(reason: string | undefined, title: string): void {
  const key = reason === "failed" ? "sm.pendingCancelFailed"
    : reason === "aborted" ? "sm.pendingCancelAborted"
    : reason === "expired" ? "sm.pendingCancelExpired"
    : reason === "archive-failed" ? "sm.pendingCancelArchiveFailed"
    : reason === "unindexed" ? "sm.pendingCancelUnindexed"
    : "sm.pendingCancelInterrupted";
  showToast(t(key), { detail: title, tone: reason === "expired" ? "info" : "error" });
}

function toastForEvent(event: PendingEvent): void {
  const title = event.title || event.sessionId.slice(0, 8);
  if (event.kind === "archived") {
    showToast(t("sm.pendingArchivedTitle"), {
      detail: title,
      ...(event.skipped ? { note: t("sm.pendingArchivedSkippedNote", { count: event.skipped }) } : {}),
      tone: "success",
    });
    refreshListChannels({ force: true });
    resetViewIfArchived(event.sessionId, event.cwd);
    return;
  }
  toastCancelReason(event.reason, title);
}

/** Live events worth a toast: an archive success or a system cancel (failed / aborted / …)
 *  tells the user something they did not cause. A user cancel is silent — the clicking tab
 *  already has the button-state feedback, and other tabs learn nothing actionable from it. */
function toastworthy(event: PendingEvent): boolean {
  return event.kind === "archived" || (event.kind === "cancelled" && event.reason !== "user");
}

/** Live bus frame: toast once (the seq bookmark guards against a duplicated delivery).
 *  Initial loads never toast — they sync `seen` silently (see ensurePendingWatch). */
function applyEvent(event: PendingEvent | null | undefined, seen: number): number {
  if (!event || typeof event.seq !== "number") return seen;
  if (event.seq <= seen) return seen;
  // Mark seen first: a throwing toast/list-refresh must not replay the same notification on
  // every frame (the event ring is the source of truth, the UI side effects are best effort).
  markSeen(event.seq);
  if (toastworthy(event)) {
    try { toastForEvent(event); } catch { /* best effort */ }
  }
  return event.seq;
}

function applyFrame(frame: Record<string, unknown>, seen: number): number {
  if (!frame || frame.type !== "sm:pending-archive") return seen;
  const items = Array.isArray(frame.items) ? (frame.items as PendingRow[]) : undefined;
  if (items) setItems(items, typeof frame.seq === "number" ? frame.seq : undefined);
  const event = frame.event as PendingEvent | null | undefined;
  return applyEvent(event ?? null, seen);
}

/** Subscribe to the event bus (same slot + ready-event pattern as the session list frames). */
function subscribeBus(onFrame: (frame: Record<string, unknown>) => void): void {
  type Bus = { subscribeTopics?: (handler: (frame: Record<string, unknown>) => void, types: string[]) => unknown };
  const slot = () => (window as unknown as { __piEventBus?: Bus }).__piEventBus;
  const trySub = () => {
    const sub = slot()?.subscribeTopics;
    if (typeof sub === "function") {
      sub(onFrame, ["sm:pending-archive"]);
      return true;
    }
    return false;
  };
  try {
    if (!trySub()) window.addEventListener("piwe-event-bus-ready", trySub, { once: true });
  } catch { /* non-DOM: the initial GET still covers the state */ }
}

/** Start the page-level watcher (idempotent; called from the extension register + button mount). */
export function ensurePendingWatch(): void {
  if (watching) return;
  watching = true;
  let seen = lastSeenSeq();
  subscribeBus((frame) => { seen = applyFrame(frame, seen); });
  void fetch(`${apiUrl(API)}?since=${seen}`, { cache: "no-store" })
    .then((res) => (res.ok ? res.json() : null))
    .then((data: { items?: PendingRow[]; events?: PendingEvent[]; seq?: number } | null) => {
      if (!data) return;
      state.loaded = true;
      setItems(data.items ?? [], data.seq);
      // Snapshot sync is silent: toasts fire only for events arriving live on the bus while
      // the page is open — never as a replay of what happened while it was closed.
      for (const event of data.events ?? []) {
        if (typeof event?.seq === "number" && event.seq > seen) { seen = event.seq; markSeen(seen); }
      }
    })
    .catch(() => {
      // Offline / transient host error: allow the next mount to retry (no polling).
      watching = false;
    });
}

export interface ArmResult {
  mode: "pending" | "unsupported";
  item?: PendingRow;
}

/**
 * Arm a pending archive (call only after the user confirmed). The server never archives nor
 * judges the run from this call — the normal-finish verdict is applied at the deadline.
 */
export async function armPending(sessionId: string, cwd?: string, title?: string, childIds?: string[]): Promise<ArmResult> {
  try {
    const res = await fetch(apiUrl(`${API}/arm`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        sessionId,
        ...(cwd ? { cwd } : {}),
        ...(title ? { title } : {}),
        // An explicit empty list clears children from an existing pending entry; omitting the
        // argument leaves them untouched.
        ...(Array.isArray(childIds) ? { childIds } : {}),
      }),
    });
    if (!res.ok) return { mode: "unsupported" };
    const data = (await res.json()) as ArmResult;
    if (data.mode === "pending" && data.item) {
      setItems([...state.items.filter((i) => i.sessionId !== data.item!.sessionId), data.item]);
    }
    return data;
  } catch {
    return { mode: "unsupported" };
  }
}

/**
 * Cancel the pending entry (idempotent; the bus frame confirms across tabs).
 * `gone` = it had already been archived/cancelled elsewhere (no error worth a toast).
 */
export async function cancelPending(sessionId: string): Promise<"ok" | "gone" | "error"> {
  const bare = canonicalId(sessionId);
  try {
    const res = await fetch(apiUrl(`${API}/cancel`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionId: bare }),
    });
    if (!res.ok) return "error";
    const data = (await res.json()) as { cancelled?: boolean };
    setItems(state.items.filter((i) => i.sessionId !== bare));
    return data.cancelled === true ? "ok" : "gone";
  } catch {
    return "error";
  }
}
