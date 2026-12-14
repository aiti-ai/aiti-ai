/**
 * remote-queue — queueManage adapter for the remote pi-protocol queue (shared layer; copies deploy
 * with the extensions — changes must sync both ways; docs/aiti-remote-queue-and-sidecar-plan.md §2).
 *
 * Applies to: pi RPC child processes (aiti-pi-agent) and their superset fork omp (aiti-omp-agent) —
 * the queue is held by the child process; the protocol natively supports clear_queue (returns the
 * pre-clear text, same contract as pi-web core clearQueue) and steer/follow_up re-injection; the
 * child forwards queue_update frames over the RPC stream (with the full text arrays).
 *
 * Image awareness (parity with pi-web core rpc-manager's queueMirror): pi's queue_update frames and
 * clear_queue responses report text only, but steer/follow_up frames ACCEPT images and the child
 * delivers them with the entry when it drains. The mirror therefore tracks a per-entry image list
 * from two sources:
 *   - image hints recorded by the handle before it sends a queueable frame (FIFO per kind —
 *     pi-web core's hintQueueImages semantics); a hint is dropped again when the turn turns out
 *     to have started instead of queued (token-based, so a later unrelated hint is never dropped);
 *   - text matching on each frame: an entry pi already reports keeps its mirror images; only
 *     unknown NEW entries consume hints.
 * list / every mutation result carry parallel steeringHasImages / followUpHasImages arrays (the
 * handle-adapter passes them through to the frontend, which feeds the queue-row attachment icons),
 * and exportEntries() returns the mirror entries with images so the panel's attachment viewer can
 * fetch them. Re-injection forwards the entry's images, so move/convert/requeue keep them;
 * hydrate() (after a reattach) re-injects the text the child reports and takes the images
 * from the mirror, which the handle seeds from the host's durable queue sidecar before
 * warm-up (seedMirror) — clear_queue itself reports text only, so entries the seed does
 * not know still re-inject text-only (documented degradation).
 *
 * Mirror freshness: the mirror is fed only by queue_update frames (observeFrame). A
 * reattach starts empty, and the wrapper journal is a 4 MB ring — a long session's last
 * queue frame is already dropped on replay. adopt() therefore calls hydrate() once: when
 * the child still reports pending messages and no frame was observed yet, the mirror is
 * rebuilt through one clear_queue + re-inject round-trip (the protocol has no list-queue
 * command; get_state carries pendingMessageCount only). Text survives the round-trip; the
 * images survive when the mirror was seeded from the durable sidecar (see above), and an
 * entry the seed does not know degrades to text-only.
 *
 * Mutation-operation semantics (same as pi-web core rpc-manager move_queue): compute the new order
 * from the mirror -> clear_queue wipes everything -> re-inject in the new order. The race where a
 * re-injected steer during a run may be consumed immediately is that strategy's existing semantics
 * (clear+re-enqueue is atomic enough within a single request).
 */

/** Structural image shape on the wire (prompt/steer/follow_up frames carry these as-is). */
export interface RemoteQueueImageLike {
  data?: unknown;
  mimeType?: unknown;
}

/** Normalized mirror image (only entries with a usable base64 payload are kept). */
export interface RemoteQueueImage {
  type: "image";
  data: string;
  mimeType: string;
}

export interface RemoteQueueManageReq {
  action: "list" | "clear" | "move" | "convert" | "remove" | "recall" | "requeue";
  kind?: "steer" | "followUp";
  from?: number;
  to?: number;
  index?: number;
  targetKind?: "steer" | "followUp";
  text?: string;
  /** requeue only: image attachments of the edited entry (requeue_at parity with the in-process wrapper). */
  images?: RemoteQueueImageLike[];
}

export interface RemoteQueueManageResult {
  steering: string[];
  followUp: string[];
  /** Parallel attachment markers (same indexes as the steering/followUp arrays) — queue-row icons. */
  steeringHasImages?: boolean[];
  followUpHasImages?: boolean[];
  /** clear only: attachments of the cleared entries (the recall-all path restores them). */
  images?: RemoteQueueImage[];
  entry?: { text: string; images?: RemoteQueueImage[] };
  /** Returned by remove (aligns with the backend-queue / pi-web core QueueTrashItem text field). */
  removed?: { text: string };
}

/** Export entry (the panel's attachment viewer fetches images through queueExport). */
export interface RemoteQueueExportEntry {
  kind: "steer" | "followUp";
  text: string;
  images?: RemoteQueueImage[];
}

/**
 * Durable-mirror seed entry (the host's queue sidecar, passed on a reattach): the payloads
 * the rebuilt mirror must keep. clear_queue only reports text, so without this seed a
 * hydrate() would destroy the queued attachments instead of restoring them.
 */
export interface RemoteQueueSeedEntry {
  kind: "steer" | "followUp";
  text: string;
  images?: RemoteQueueImageLike[];
}

export interface RemotePiQueue {
  /** Feed child-process frames from handle.onFrame; only queue_update is consumed (mirror maintenance, no re-broadcast — the original frame is emitted by the handle as usual). */
  observeFrame(msg: Record<string, unknown>): void;
  /** True while no queue_update was ever observed: the mirror has not been synced with the child yet. */
  needsHydrate(): boolean;
  /** Rebuild the mirror from the child after a reattach (no-op once a queue_update was observed). */
  hydrate(): Promise<void>;
  /** Direct forward of SessionHandle.queueManage. */
  queueManage(req: RemoteQueueManageReq): Promise<RemoteQueueManageResult>;
  /** Current mirror snapshot (the steer/followUp text groups). */
  snapshot(): { steering: string[]; followUp: string[] };
  /** Parallel attachment markers of the current mirror (handle merges them into queue_update frames). */
  attachmentFlags(): { steeringHasImages: boolean[]; followUpHasImages: boolean[] };
  /** Record image attachments of a queueable frame before it is sent (FIFO per kind). Returns a token for dropHint. */
  hintImages(kind: "steer" | "followUp", images?: RemoteQueueImageLike[], text?: string): object;
  /** Drop a hint that turned out unconsumed (the entry started instead of queuing). No-op when already consumed. */
  dropHint(kind: "steer" | "followUp", token: object): void;
  /** Full live queue with images (SessionHandle.queueExport; recovery has no remote representation). */
  exportEntries(): { live: RemoteQueueExportEntry[]; recovery: RemoteQueueExportEntry[] };
  /** Seed the mirror with entries a durable sidecar knows (text + images), before warm-up's hydrate. */
  seedMirror(entries: RemoteQueueSeedEntry[]): void;
  /** Drop unconfirmed mirror entries (a seed the child's queue no longer matches). */
  resetMirror(): void;
}

interface MirrorEntry {
  text: string;
  images?: RemoteQueueImage[];
}

interface HintRecord {
  /** The text this hint belongs to (absent when the sender does not know it). */
  text?: string;
  images: RemoteQueueImage[];
}

/** Keep only images with a usable payload; undefined when nothing usable remains. */
function normalizeImages(images?: RemoteQueueImageLike[]): RemoteQueueImage[] | undefined {
  const out = (images ?? [])
    .filter((im): im is RemoteQueueImageLike => Boolean(im) && typeof im.data === "string" && (im.data as string).length > 0)
    .map((im) => ({ type: "image" as const, data: im.data as string, mimeType: typeof im.mimeType === "string" && im.mimeType ? im.mimeType : "image/png" }));
  return out.length > 0 ? out : undefined;
}

export function createRemotePiQueueSupport(opts: {
  /** Child-process clear_queue request (returns the pre-clear text; when upstream does not support it, the caller turns the fail-loud into human-readable wording). */
  clearRemote(): Promise<{ steering?: string[]; followUp?: string[] }>;
  /** Re-inject one entry (kind=steer -> the steer command; followUp -> the follow_up command). */
  reinject(text: string, kind: "steer" | "followUp", images?: RemoteQueueImage[]): Promise<void>;
}): RemotePiQueue {
  let mirror: { steering: MirrorEntry[]; followUp: MirrorEntry[] } = { steering: [], followUp: [] };
  /** Image hints recorded before queueable frames were sent. Consumed by the frame entry
   *  whose TEXT matches (pi reports queued messages as text); a text-less hint is the FIFO
   *  fallback for entries whose text a template expansion rewrote. Blind FIFO matching let
   *  a reorder/remove re-inject leave hints behind that the next real enqueue then stole —
   *  the row appeared without its attachments. */
  const hints: Record<"steer" | "followUp", HintRecord[]> = { steer: [], followUp: [] };
  /** Observed queue_update frames: after a re-inject loop the child's own frames
   *  are the authoritative state (they also carry entries enqueued meanwhile). */
  let frameSeq = 0;
  /** A hydrate() already rebuilt the mirror (covers backends whose clear/re-inject emits no
   *  queue_update at all — frameSeq stays 0 there and must not trigger a second round-trip). */
  let hydrated = false;
  /** Mutation chain: every mutation is clear-all + re-inject, so two of them
   *  interleaved would each wipe the other's entries (and the mirror). */
  let mutationChain: Promise<unknown> = Promise.resolve();

  const snapshot = () => ({
    steering: mirror.steering.map((e) => e.text),
    followUp: mirror.followUp.map((e) => e.text),
  });

  const attachmentFlags = () => ({
    steeringHasImages: mirror.steering.map((e) => Boolean(e.images?.length)),
    followUpHasImages: mirror.followUp.map((e) => Boolean(e.images?.length)),
  });

  /** Text groups + attachment flags: the canonical projection every queueManage result carries. */
  const snapshotWithFlags = (): RemoteQueueManageResult => ({ ...snapshot(), ...attachmentFlags() });

  const hintImages = (kind: "steer" | "followUp", images?: RemoteQueueImageLike[], text?: string): object => {
    const record: HintRecord = {
      ...(typeof text === "string" && text ? { text } : {}),
      images: normalizeImages(images) ?? [],
    };
    hints[kind].push(record);
    return record;
  };

  /** Token-based drop: only the hint this call site recorded, never a later one. */
  const dropHint = (kind: "steer" | "followUp", token: object): void => {
    const queue = hints[kind];
    const i = queue.indexOf(token as HintRecord);
    if (i >= 0) queue.splice(i, 1);
  };

  /** True while the mirror has never been synchronized with the child (no queue_update observed). */
  const needsHydrate = (): boolean => frameSeq === 0 && !hydrated;

  /** Sync one kind's mirror with a frame's text array. queue_update is a FULL
   *  snapshot (pi always emits both arrays, empty groups as []): a missing group
   *  normalizes to empty — keeping stale rows for a group the frame says nothing
   *  about would contradict the snapshot semantics. */
  /** Take the hint for `text` (exact text first, then a text-less FIFO hint). */
  const takeHint = (kind: "steer" | "followUp", text: string): RemoteQueueImage[] | undefined => {
    const queue = hints[kind];
    const exact = queue.findIndex((hint) => hint.text === text);
    const at = exact >= 0 ? exact : queue.findIndex((hint) => hint.text === undefined);
    if (at < 0) return undefined;
    const [hint] = queue.splice(at, 1);
    return hint?.images?.length ? hint.images : undefined;
  };

  const reconcileKind = (kind: "steer" | "followUp", texts: unknown): void => {
    const list = Array.isArray(texts) ? texts.map(String) : [];
    // mirror groups are keyed "steering"/"followUp"; only the hints map uses the bare kind.
    const group = kind === "steer" ? "steering" : "followUp";
    const cur = mirror[group];
    const used = new Set<number>();
    mirror[group] = list.map((text) => {
      const idx = cur.findIndex((e, i) => e.text === text && !used.has(i));
      if (idx >= 0) {
        used.add(idx);
        return cur[idx];
      }
      const images = takeHint(kind, text);
      return images ? { text, images } : { text };
    });
  };

  const observeFrame = (msg: Record<string, unknown>): void => {
    if (msg.type !== "queue_update") return;
    frameSeq += 1;
    reconcileKind("steer", msg.steering);
    reconcileKind("followUp", msg.followUp);
  };

  /** Multiset difference (a − b): entries of `a` not accounted for by `b` (pi queues are
   *  plain text arrays; the same text may legitimately appear twice). */
  const minus = (a: string[], b: string[]): string[] => {
    const left = new Map<string, number>();
    for (const text of b) left.set(text, (left.get(text) ?? 0) + 1);
    const out: string[] = [];
    for (const text of a) {
      const n = left.get(text) ?? 0;
      if (n > 0) left.set(text, n - 1);
      else out.push(text);
    }
    return out;
  };

  /** Run one mutation at a time; a failed turn must not break the chain. */
  const serialized = <T>(run: () => Promise<T>): Promise<T> => {
    const result = mutationChain.then(run, run);
    mutationChain = result.catch(() => undefined);
    return result;
  };

  /**
   * One-shot mirror rebuild after a reattach (pi-web restart / detached-wrapper recovery).
   *
   * A reattached handle starts with an empty mirror and is only fed by queue_update
   * frames. The wrapper journal replays recent frames, but it is a 4 MB ring: on a
   * long-running session the frame that last reported the queue has long been dropped,
   * so the restored handle reports an empty queue until the user queues something new
   * (that frame then carries the full arrays). The RPC protocol has no "list queue"
   * command (get_state carries pendingMessageCount only), so the only way to recover
   * the remaining text is the same clear + re-inject round-trip the mutation actions
   * use.
   *
   * Attachments: clear_queue reports text only, so a cleared entry's images can only
   * come from the mirror itself. The handle seeds the mirror from the host's durable
   * queue sidecar before warm-up (seedMirror); every cleared entry is re-injected with
   * the payload the seed knows for its text, and entries the seed does not know
   * re-inject text-only (documented degradation).
   */
  const hydrate = (): Promise<void> => serialized(async () => {
    // A replayed or live frame already synced the mirror while this call was queued.
    if (frameSeq > 0 || hydrated) return;
    const known = { steering: [...mirror.steering], followUp: [...mirror.followUp] };
    const framesBefore = frameSeq;
    const cleared = await opts.clearRemote();
    const clearedSteering = (cleared.steering ?? []).map(String);
    const clearedFollowUp = (cleared.followUp ?? []).map(String);
    /** Take the payload the pre-clear mirror holds for this text (FIFO in queue order). */
    const takeImages = (kind: "steer" | "followUp", text: string): RemoteQueueImage[] | undefined => {
      const group = kind === "steer" ? known.steering : known.followUp;
      // Consume the first entry of this text, with or without images: skipping
      // image-less duplicates would hand the payload of a later occurrence to an
      // earlier one.
      const i = group.findIndex((e) => e.text === text);
      if (i < 0) return undefined;
      const [hit] = group.splice(i, 1);
      return hit.images;
    };
    const restored: { steering: MirrorEntry[]; followUp: MirrorEntry[] } = { steering: [], followUp: [] };
    /** Frames are authoritative for the text but carry no payloads: put the surviving
     *  images back onto their rows (positionally, per kind). */
    const mergeBack = (): void => {
      for (const group of ["steering", "followUp"] as const) {
        const used = new Set<MirrorEntry>();
        for (const entry of restored[group]) {
          const row = mirror[group].find((e) => !used.has(e) && e.text === entry.text);
          if (!row) continue;
          used.add(row);
          if (entry.images?.length && !row.images?.length) row.images = entry.images;
        }
      }
    };
    /** Settle the mirror against what this round-trip actually restored. */
    const finish = (): void => {
      if (frameSeq === framesBefore) mirror = restored;
      else mergeBack();
    };
    // EVERY cleared entry goes back: clear_queue wiped the whole child queue, so dropping
    // one here would lose the message (the old `cleared − mirror` plan assumed the mirror
    // was empty and the two sets identical). An empty text without payloads is the one
    // exception: re-injecting it would only queue an empty message.
    try {
      for (const text of clearedSteering) {
        const images = takeImages("steer", text);
        if (!text && !images?.length) continue;
        await opts.reinject(text, "steer", images);
        restored.steering.push({ text, ...(images?.length ? { images } : {}) });
      }
      for (const text of clearedFollowUp) {
        const images = takeImages("followUp", text);
        if (!text && !images?.length) continue;
        await opts.reinject(text, "followUp", images);
        restored.followUp.push({ text, ...(images?.length ? { images } : {}) });
      }
    } catch (e) {
      // A failed re-inject leaves the rest of the cleared queue lost; keep the mirror
      // truthful about what did go back so no later mutation plans from phantom entries.
      finish();
      throw e;
    }
    finish();
    hydrated = true;
  });

  /**
   * Shared skeleton for mutating actions: plan the new order from the mirror,
   * clear the child's queue, then re-inject in that order (entries keep their
   * images — the re-inject frames carry them).
   *
   * The plan runs INSIDE the mutation chain, so it reads the mirror as it is when
   * this mutation actually starts (never a snapshot taken while it was queued).
   *
   * Extras = what the clear really removed MINUS the plan's base: entries
   * enqueued after the plan's base but before the clear itself (typical: the
   * queue panel's steer-send prompt racing the remove that follows it). The
   * subtraction baseline must be the BASE, never the planned next queue —
   * against `next`, entries the plan deliberately removed (remove/recall
   * targets) would fall into extras and be re-injected, resurrecting every
   * deletion. Extras' images are unknown (clear reports text only) — they
   * re-inject text-only, the documented degradation.
   *
   * The mirror is not overwritten with the plan at the end: the child emits
   * queue_update on every clear/re-inject, and those frames are authoritative
   * (they also carry entries enqueued while the re-inject loop ran).
   */
  const mutate = <T>(
    plan: (cur: { steering: MirrorEntry[]; followUp: MirrorEntry[] }) => { next: { steering: MirrorEntry[]; followUp: MirrorEntry[] }; result: T },
  ): Promise<T> => serialized(async () => {
    const base = { steering: [...mirror.steering], followUp: [...mirror.followUp] };
    const { next, result } = plan({ steering: [...base.steering], followUp: [...base.followUp] });
    const framesBefore = frameSeq;
    const cleared = await opts.clearRemote();
    const clearedSteering = (cleared.steering ?? []).map(String);
    const clearedFollowUp = (cleared.followUp ?? []).map(String);
    const extras = {
      steering: minus(clearedSteering, base.steering.map((e) => e.text)),
      followUp: minus(clearedFollowUp, base.followUp.map((e) => e.text)),
    };
    for (const entry of next.steering) await opts.reinject(entry.text, "steer", entry.images);
    for (const text of extras.steering) await opts.reinject(text, "steer");
    for (const entry of next.followUp) await opts.reinject(entry.text, "followUp", entry.images);
    for (const text of extras.followUp) await opts.reinject(text, "followUp");
    // Fallback for a backend whose clear/re-inject emits no queue_update at all:
    // with frames observed the mirror is already authoritative (do not clobber it).
    if (frameSeq === framesBefore) {
      mirror = {
        steering: [...next.steering, ...extras.steering.map((text) => ({ text }))],
        followUp: [...next.followUp, ...extras.followUp.map((text) => ({ text }))],
      };
    }
    return result;
  });

  const at = (arr: unknown[], i: number | undefined): number => {
    const n = Number(i);
    if (!Number.isInteger(n) || n < 0 || n >= arr.length) throw new Error("queue index out of range");
    return n;
  };

  const queueManage = async (req: RemoteQueueManageReq): Promise<RemoteQueueManageResult> => {
    if (req.action === "list") return snapshotWithFlags();
    switch (req.action) {
      case "clear": {
        // Remote-authoritative clear: the return value = the pre-clear text (i.e. "what was wiped";
        // snapshot semantics do not apply here). The mirror still holds the entries, so their
        // attachments ride along: "recall all" restores text AND images into the composer.
        return await serialized(async () => {
          const framesBefore = frameSeq;
          const clearedImages = [
            ...mirror.steering.filter((e) => e.images?.length).flatMap((e) => e.images ?? []),
            ...mirror.followUp.filter((e) => e.images?.length).flatMap((e) => e.images ?? []),
          ];
          const cleared = await opts.clearRemote();
          if (frameSeq === framesBefore) mirror = { steering: [], followUp: [] };
          return {
            steering: (cleared.steering ?? []).map(String),
            followUp: (cleared.followUp ?? []).map(String),
            ...(clearedImages.length > 0 ? { images: clearedImages } : {}),
            ...attachmentFlags(),
          };
        });
      }
      case "remove":
      case "recall": {
        const kind: "steer" | "followUp" = req.kind === "steer" ? "steer" : "followUp";
        const picked = await mutate((cur) => {
          const group = kind === "steer" ? cur.steering : cur.followUp;
          const [removed] = group.splice(at(group, req.index), 1);
          return { next: cur, result: removed };
        });
        return {
          ...snapshotWithFlags(),
          entry: { text: picked.text, ...(picked.images?.length ? { images: picked.images } : {}) },
          ...(req.action === "remove" ? { removed: { text: picked.text } } : {}),
        };
      }
      case "move": {
        await mutate((cur) => {
          const group = req.kind === "steer" ? cur.steering : cur.followUp;
          // Validate both indexes against the pre-move length (pi-web core move_queue semantics)
          const from = at(group, req.from);
          const to = at(group, req.to);
          const [moved] = group.splice(from, 1);
          group.splice(to, 0, moved);
          return { next: cur, result: undefined };
        });
        return snapshotWithFlags();
      }
      case "requeue": {
        await mutate((cur) => {
          const group = req.kind === "steer" ? cur.steering : cur.followUp;
          const i = Number(req.index);
          const text = String(req.text ?? "");
          if (!Number.isInteger(i) || i < 0 || i > group.length) throw new Error("queue index out of range");
          if (!text.trim()) throw new Error("requeue requires non-empty text");
          const images = normalizeImages(req.images);
          group.splice(i, 0, images ? { text, images } : { text });
          return { next: cur, result: undefined };
        });
        return snapshotWithFlags();
      }
      case "convert": {
        const target = req.targetKind === "followUp" ? "followUp" : "steer";
        const kind: "steer" | "followUp" = req.kind === "steer" ? "steer" : "followUp";
        if (target === kind) throw new Error("convert requires a targetKind different from the current kind");
        const picked = await mutate((cur) => {
          const [moved] = (kind === "steer" ? cur.steering : cur.followUp).splice(at(kind === "steer" ? cur.steering : cur.followUp, req.index), 1);
          (target === "steer" ? cur.steering : cur.followUp).push(moved);
          return { next: cur, result: moved };
        });
        return {
          ...snapshotWithFlags(),
          entry: { text: picked.text, ...(picked.images?.length ? { images: picked.images } : {}) },
        };
      }
      default:
        throw new Error(`queueManage: unknown action "${String(req.action)}"`);
    }
  };

  const exportEntries = (): { live: RemoteQueueExportEntry[]; recovery: RemoteQueueExportEntry[] } => ({
    live: [
      ...mirror.steering.map((entry) => ({ kind: "steer" as const, text: entry.text, ...(entry.images?.length ? { images: entry.images } : {}) })),
      ...mirror.followUp.map((entry) => ({ kind: "followUp" as const, text: entry.text, ...(entry.images?.length ? { images: entry.images } : {}) })),
    ],
    recovery: [],
  });

  /**
   * Seed the mirror from the host's durable queue sidecar (a reattach). Only image-bearing
   * entries are worth seeding: the child reports the text itself, the payloads are what
   * the clear+re-inject round-trip cannot recover. hydrate() reconciles the seed against
   * the child's own queue, so stale seed entries never resurrect a delivered message.
   */
  const seedMirror = (entries: RemoteQueueSeedEntry[]): void => {
    // Frames are full snapshots and outrank any seed: once one was observed the
    // mirror is already the child's truth (a seed now would only add phantoms).
    if (frameSeq > 0) return;
    for (const entry of entries ?? []) {
      const kind = entry?.kind === "steer" ? "steer" : entry?.kind === "followUp" ? "followUp" : undefined;
      if (!kind) continue;
      const text = typeof entry.text === "string" ? entry.text : "";
      const images = normalizeImages(entry.images);
      // An empty text is a real entry when it carries payloads (an image-only
      // queued message): clear_queue reports it as "" and hydrate matches it back.
      if (!images) continue;
      (kind === "steer" ? mirror.steering : mirror.followUp).push({ text, images });
    }
  };

  /** Drop entries no frame has confirmed yet (warm-up found the child queue empty). */
  const resetMirror = (): void => {
    mirror = { steering: [], followUp: [] };
  };

  return { observeFrame, needsHydrate, hydrate, queueManage, snapshot, attachmentFlags, hintImages, dropHint, exportEntries, seedMirror, resetMirror };
}
