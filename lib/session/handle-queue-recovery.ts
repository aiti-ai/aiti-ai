/**
 * Queue recovery for backend-owned (handle) sessions.
 *
 * Local pi sessions keep their queue mirror plus the crash-recovery sidecar in the
 * in-process wrapper (lib/agent-session-wrapper.ts). Provider sessions (pi spawn /
 * omp / …) own their queue inside their own process, so the wrapper's queue-recovery
 * commands were answered with null there — the recovery dialog listed the sidecar
 * entries (the GET route reads <session>.queue.json directly), but "Re-queue",
 * "Discard" and "Re-queue & continue" raced off into a silent no-op: the dialog
 * closed, nothing was enqueued, and the same entries came back on the next mount
 * because the sidecar had never been touched (2026-12-07 report).
 *
 * This module implements the same contract against a SessionHandle:
 *   resolve_recovery → enqueue kept entries into the backend queue, drop kept +
 *                      discarded entries from the sidecar, optionally start a run
 *   continue_queue   → lift the queue head out of the backend queue and prompt it
 *                      (same "first entry starts the run, the rest stay queued"
 *                      semantics as the wrapper's runAgentContinue)
 *   stage_recovery / import_queue → the import flows the recovery dialog and the
 *                      queue panel use
 *
 * Entries already sitting in the backend's live queue are never enqueued twice
 * (count-based by kind+text): a reattached session can carry both a live queue and
 * a stale sidecar copy of it.
 */
import {
  createQueueEntry,
  loadQueueFile,
  removeQueue,
  saveQueue,
  type QueueEntry,
  type QueueEntryInput,
  type PendingRecoveryItem,
} from "../queue-store.ts";

/** The slice of SessionHandle this module needs (structural, so tests can fake it). */
export interface HandleQueueFace {
  id: string;
  steer?(text: string, images?: unknown[]): Promise<void>;
  followUp?(text: string, images?: unknown[]): Promise<void>;
  prompt(text: string, options?: { images?: unknown[] }): Promise<unknown>;
  isRunning?(): boolean;
  queueManage?(req: {
    action: "list" | "remove";
    kind?: "steer" | "followUp";
    index?: number;
  }): Promise<{
    steering?: string[];
    followUp?: string[];
    entry?: { text?: string; images?: Array<{ type?: unknown; data?: string; mimeType?: string }> };
  }>;
}

export interface ResolveHandleRecoveryResult {
  resolved: number;
  kept: number;
  remaining: PendingRecoveryItem[];
  failed: string[];
  /** Set only for continueRun: whether a run was actually started. */
  started?: boolean;
}

export interface StartHandleQueueResult {
  started: boolean;
  empty?: boolean;
  /** The backend raced a running turn and put the head back into its queue (no run started). */
  queued?: boolean;
  /** The backend declares no queueManage → its queue cannot be read or drained here. */
  unsupported?: boolean;
}

function toPublicView(entry: QueueEntry): PendingRecoveryItem {
  return {
    id: entry.id,
    kind: entry.kind,
    text: entry.text,
    hasImages: Boolean(entry.images?.length),
    queuedAt: entry.queuedAt,
  };
}

/** Kind+text key used for the live-queue dedupe (count-based: duplicates still restore). */
function queueKey(kind: string, text: string): string {
  return `${kind}\u0000${text}`;
}

/** Push one entry into the backend-owned queue (no sidecar bookkeeping). */
async function enqueueEntry(
  handle: HandleQueueFace,
  entry: Pick<QueueEntry, "kind" | "text" | "images">,
): Promise<void> {
  const images = entry.images?.length ? entry.images : undefined;
  if (entry.kind === "steer") {
    if (!handle.steer) throw new Error("This backend cannot accept steering messages");
    await handle.steer(entry.text, images);
    return;
  }
  if (!handle.followUp) throw new Error("This backend cannot accept follow-up messages");
  await handle.followUp(entry.text, images);
}

/** Live backend queue as (kind+text → count), or null when the backend cannot list it. */
async function liveQueueCounts(handle: HandleQueueFace): Promise<Map<string, number> | null> {
  if (!handle.queueManage) return null;
  try {
    const live = await handle.queueManage({ action: "list" });
    const counts = new Map<string, number>();
    const bump = (kind: string, text: string) => {
      const key = queueKey(kind, text);
      counts.set(key, (counts.get(key) ?? 0) + 1);
    };
    for (const text of live?.steering ?? []) bump("steer", String(text));
    for (const text of live?.followUp ?? []) bump("followUp", String(text));
    return counts;
  } catch {
    // Queue not readable (backend dying / protocol gap): resolve without the dedupe.
    return null;
  }
}

/**
 * Decide what to do with pending recovery entries of a handle-hosted session:
 * keep (re-queue into the backend, optionally starting a run) and/or discard.
 * Returns the remaining pending entries (failures stay recoverable).
 */
export async function resolveHandleRecovery(
  handle: HandleQueueFace,
  sessionFile: string | null,
  opts: { keep?: string[]; discard?: string[]; continueRun?: boolean },
): Promise<ResolveHandleRecoveryResult> {
  const keepIds = new Set(opts.keep ?? []);
  const discardIds = new Set(opts.discard ?? []);
  if (!sessionFile) return { resolved: 0, kept: 0, remaining: [], failed: [] };
  const { entries, trash } = loadQueueFile(sessionFile);
  const dedupe = await liveQueueCounts(handle);
  const keptIds = new Set<string>();
  const failed: string[] = [];
  for (const entry of entries) {
    if (!keepIds.has(entry.id)) continue;
    // Already in the backend queue (a live queue that survived, or a hydrated
    // mirror): treat the sidecar copy as restored instead of queueing it twice.
    const key = queueKey(entry.kind, entry.text);
    const liveCount = dedupe?.get(key) ?? 0;
    if (dedupe && liveCount > 0) {
      dedupe.set(key, liveCount - 1);
      keptIds.add(entry.id);
      continue;
    }
    try {
      await enqueueEntry(handle, entry);
      keptIds.add(entry.id);
    } catch (error) {
      failed.push(entry.text?.slice(0, 60) || entry.id);
      console.error(
        `[pi-web] resolve_recovery (handle ${handle.id}): enqueue failed (${entry.kind}):`,
        error,
      );
    }
  }
  // Successful keeps and discards leave recovery; failed keeps stay so the user can
  // retry or export them instead of losing them (same contract as the local wrapper).
  const remaining = entries.filter(
    (entry) => !keptIds.has(entry.id) && !discardIds.has(entry.id),
  );
  const resolved = entries.length - remaining.length;
  if (remaining.length === 0 && trash.length === 0) removeQueue(sessionFile);
  else saveQueue(sessionFile, remaining, trash);
  let started: boolean | undefined;
  if (opts.continueRun && keptIds.size > 0) {
    started = (await startHandleQueuedRun(handle)).started;
  }
  return {
    resolved,
    kept: keptIds.size,
    remaining: remaining.map(toPublicView),
    failed,
    ...(started !== undefined ? { started } : {}),
  };
}

/**
 * Start draining the backend's live queue: lift the head entry out of the queue
 * (queueManage remove = clear + re-inject in the remote-queue layer, so the rest
 * stay queued) and prompt it. Prompting while the same text still sat in the queue
 * would run it twice, which is why the head is removed first.
 */
export async function startHandleQueuedRun(
  handle: HandleQueueFace,
): Promise<StartHandleQueueResult> {
  if (typeof handle.isRunning === "function" && handle.isRunning()) return { started: false };
  const manage = handle.queueManage;
  if (!manage) return { started: false, unsupported: true };
  let live: Awaited<ReturnType<NonNullable<HandleQueueFace["queueManage"]>>>;
  try {
    live = await manage({ action: "list" });
  } catch {
    return { started: false };
  }
  const steering = live?.steering ?? [];
  const followUp = live?.followUp ?? [];
  if (steering.length === 0 && followUp.length === 0) return { started: false, empty: true };
  const kind: "steer" | "followUp" = steering.length > 0 ? "steer" : "followUp";
  let removed: Awaited<ReturnType<NonNullable<HandleQueueFace["queueManage"]>>> | null = null;
  try {
    removed = await manage({ action: "remove", kind, index: 0 });
  } catch {
    // Do not prompt a possibly still-queued head (would duplicate the message).
    return { started: false };
  }
  const text = removed?.entry?.text;
  if (!text) return { started: false };
  // The remove result carries the entry's mirror images when the backend tracked them
  // (remote-queue mirror); normalize to the queue-store image shape before prompting.
  const images = (removed?.entry?.images ?? [])
    .filter((image): image is { type?: unknown; data: string; mimeType?: string } =>
      typeof image?.data === "string" && image.data.length > 0)
    .map((image) => ({ type: "image" as const, data: image.data, mimeType: image.mimeType || "image/png" }));
  try {
    const submission = await handle.prompt(text, images.length > 0 ? { images } : undefined);
    // A backend that raced a still-running turn queues the message instead of
    // starting one (pi-handle's followUp fallback). The head is back in the queue,
    // so no run started — the queue drains when the current turn settles.
    if (submission && typeof submission === "object" && (submission as { queued?: unknown }).queued === true) {
      return { started: false, queued: true };
    }
  } catch (error) {
    // Put the head back so a failed start does not lose the message.
    try {
      await enqueueEntry(handle, { kind, text, images: images.length > 0 ? images : undefined });
    } catch { /* best effort */ }
    throw error;
  }
  return { started: true };
}

/**
 * Stage imported entries as pending recovery (sidecar only — nothing enters the
 * backend queue) so the recovery dialog opens and the user decides, exactly like
 * the local wrapper's stage_recovery.
 */
export function stageHandleRecovery(
  sessionFile: string | null,
  inputs: QueueEntryInput[],
): { staged: number; pendingRecovery: PendingRecoveryItem[] } {
  if (!sessionFile) throw new Error("Cannot stage queued messages: session file not found");
  const { entries, trash } = loadQueueFile(sessionFile);
  let staged = 0;
  for (const input of inputs) {
    if (
      (input.kind !== "steer" && input.kind !== "followUp")
      || typeof input.text !== "string"
    ) {
      continue;
    }
    entries.push(createQueueEntry(input.kind, input.text, input.images));
    staged += 1;
  }
  if (staged > 0) saveQueue(sessionFile, entries, trash);
  return { staged, pendingRecovery: entries.map(toPublicView) };
}

/**
 * Import entries straight into the backend queue (queue panel import, not the
 * staged recovery flow). The backend drains them on its next turn; there is no
 * sidecar copy (the remote queue has no host-side mirror — same limitation as the
 * live queue itself).
 */
export async function importHandleQueue(
  handle: HandleQueueFace,
  inputs: QueueEntryInput[],
): Promise<{ imported: number; steering?: string[]; followUp?: string[] }> {
  let imported = 0;
  for (const input of inputs) {
    if (
      (input.kind !== "steer" && input.kind !== "followUp")
      || typeof input.text !== "string"
    ) {
      continue;
    }
    await enqueueEntry(handle, { kind: input.kind, text: input.text, images: input.images });
    imported += 1;
  }
  if (!handle.queueManage) return { imported };
  try {
    const live = await handle.queueManage({ action: "list" });
    return { imported, steering: live?.steering ?? [], followUp: live?.followUp ?? [] };
  } catch {
    return { imported };
  }
}
