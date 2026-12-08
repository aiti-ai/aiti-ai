/**
 * pi-queue — single source of truth for the TUI-attached session's queue.
 *
 * Two data sources:
 *   - AUTHORITATIVE: pi's live AgentSession, captured from the running InteractiveMode
 *     (getSteeringMessages / getFollowUpMessages / clearQueue — the same surface
 *     pi-web core uses in-process).
 *   - MIRROR: entries the bridge itself queued, plus per-entry image hints (pi's queue
 *     API reports text only). Used before the capture lands and to carry attachments.
 *
 * Mutations follow the remote-queue strategy used for pi RPC children: read the live
 * queue, clearQueue() it, re-inject the survivors through pi.sendUserMessage(deliverAs).
 * That keeps remove / recall / move / convert / requeue behaving exactly like the
 * in-process backend. Re-injection is only safe while the TUI is streaming (an idle
 * session would start a turn with the first re-injected message), so mutations refuse
 * to run when idle — the queue is empty in that state anyway.
 *
 * Every mutation notifies listeners → the bridge re-broadcasts queue_update.
 */
import { randomUUID } from "node:crypto";

export type QueueKind = "steering" | "followUp";

export interface QueueEntry {
  id: string;
  kind: QueueKind;
  text: string;
  at: number;
  images?: QueueImage[];
}

export type QueueImage = { type: "image"; data: string; mimeType: string };

export interface QueueSnapshot {
  steering: QueueEntry[];
  followUp: QueueEntry[];
}

/** Live pi session surface reached through interception (public AgentSession API). */
export interface LiveSessionQueue {
  getSteeringMessages(): readonly string[];
  getFollowUpMessages(): readonly string[];
  clearQueue(): { steering: string[]; followUp: string[] };
}

/** Re-inject one message into the TUI's own queue. */
export interface QueueInjector {
  enqueue(text: string, deliverAs: "steer" | "followUp", images?: QueueImage[]): void | Promise<void>;
}

interface ProviderDeps {
  isStreaming(): boolean;
  injector: QueueInjector;
}

type Groups = { steering: string[]; followUp: string[] };
type Listener = (snap: Groups) => void;

const kindOf = (deliverAs: "steer" | "followUp"): QueueKind => (deliverAs === "steer" ? "steering" : "followUp");
const deliverAsOf = (kind: QueueKind): "steer" | "followUp" => (kind === "steering" ? "steer" : "followUp");

export class TuiQueueProvider {
  private mirror: QueueEntry[] = [];
  private listeners = new Set<Listener>();
  private readonly deps: ProviderDeps;
  private sessionGet?: () => LiveSessionQueue | null;
  private captureState = "pending";
  /** One mutation at a time: every mutation is clear-all + re-inject, so two of them
   *  interleaving would each wipe the other's entries (same chain as remote-queue). */
  private mutationChain: Promise<unknown> = Promise.resolve();
  /** Re-attempt the capture (memoized by the bridge): called when a queue command
   *  arrives before the live session was bound. */
  private retryCapture?: () => Promise<void>;

  constructor(deps: ProviderDeps) {
    this.deps = deps;
  }

  /** Bind the captured live session (the bridge re-binds when pi swaps sessions). */
  setSessionGetter(fn: () => LiveSessionQueue | null): void {
    this.sessionGet = fn;
  }

  /** Capture bookkeeping, surfaced through get_state so a page can tell why the queue
   *  panel is list-only ("patched" = nothing repainted yet, "no-bundle" = this pi build
   *  does not expose InteractiveMode, "bound" = live session attached). */
  setCaptureState(state: string): void {
    this.captureState = state;
  }

  captureStatus(): string {
    return this.live() ? "bound" : this.captureState;
  }

  /** Register the bridge's capture retry (idempotent, memoized). */
  setCaptureRetry(fn: () => Promise<void>): void {
    this.retryCapture = fn;
  }

  /** Current queue text: live session when captured, mirror otherwise. */
  textSnapshot(): Groups {
    const live = this.live();
    if (live) return { steering: [...live.getSteeringMessages()], followUp: [...live.getFollowUpMessages()] };
    const snap = this.mirrorSnapshot();
    return { steering: snap.steering.map((e) => e.text), followUp: snap.followUp.map((e) => e.text) };
  }

  /**
   * Attachment flags aligned with a text snapshot (the mirror is the only image source).
   *
   * Alignment is BY TEXT, not by index: the live session can lag a just-queued mirror
   * entry (pi inserts it a tick later), and index-pairing then answers flags of a
   * different length than the text array — the page cannot use that, and the row loses
   * its image marker until a full refresh. Each mirror entry satisfies one text match.
   */
  imageFlagsFor(texts: { steering: string[]; followUp: string[] }): { steering: boolean[]; followUp: boolean[] } {
    const flag = (kind: QueueKind, list: string[]): boolean[] => {
      const pool = this.mirror.filter((e) => e.kind === kind);
      const used = new Array(pool.length).fill(false);
      return list.map((text) => {
        const at = pool.findIndex((e, i) => !used[i] && e.text === text);
        if (at === -1) return false;
        used[at] = true;
        return Boolean(pool[at].images?.length);
      });
    };
    return {
      steering: flag("steering", texts.steering),
      followUp: flag("followUp", texts.followUp),
    };
  }

  /**
   * Queue as reported to the page: the live session's text plus mirror entries pi has
   * not listed yet.
   *
   * pi inserts a queued message into its own queue a tick after sendUserMessage, so a
   * read-back right after an enqueue answers the PREVIOUS state — the page would show no
   * row (and the host would persist an empty sidecar) until some later event. The mirror
   * knows what was just queued; matching by text keeps duplicates honest.
   */
  broadcastSnapshot(): { steering: string[]; followUp: string[] } {
    const live = this.textSnapshot();
    const remaining = (kind: QueueKind, texts: string[]): string[] => {
      const budget = new Map<string, number>();
      for (const text of texts) budget.set(text, (budget.get(text) ?? 0) + 1);
      const extra: string[] = [];
      for (const entry of this.mirror) {
        if (entry.kind !== kind) continue;
        const left = budget.get(entry.text) ?? 0;
        if (left > 0) { budget.set(entry.text, left - 1); continue; }
        extra.push(entry.text);
      }
      return extra;
    };
    return {
      steering: [...live.steering, ...remaining("steering", live.steering)],
      followUp: [...live.followUp, ...remaining("followUp", live.followUp)],
    };
  }

  /** Attachment flags for the reported snapshot (mirror is the only image source). */
  imageFlags(): { steering: boolean[]; followUp: boolean[] } {
    return this.imageFlagsFor(this.broadcastSnapshot());
  }

  /** Mirror entries including attachments (queue panel icon/attachment viewer). */
  mirrorSnapshot(): QueueSnapshot {
    return {
      steering: this.mirror.filter((e) => e.kind === "steering"),
      followUp: this.mirror.filter((e) => e.kind === "followUp"),
    };
  }

  /** Record an enqueue that pi itself queued (bridge command or terminal Enter). */
  noteEnqueued(kind: QueueKind, text: string, images?: QueueImage[]): void {
    if (!text) return;
    const last = this.mirror.at(-1);
    if (last && last.kind === kind && last.text === text) return;
    this.mirror.push({ id: randomUUID(), kind, text, at: Date.now(), ...(images?.length ? { images } : {}) });
    this.notify();
  }

  /** Drop the mirror entry of a message the model started receiving. */
  noteDelivered(text: string): void {
    const i = this.mirror.findIndex((e) => e.text === text);
    if (i === -1) return;
    this.mirror.splice(i, 1);
    this.notify();
  }

  /** pi reports idle while the mirror is non-empty → the TUI cleared its own queue. */
  selfHeal(ctx: { hasPendingMessages(): boolean }): void {
    if (ctx.hasPendingMessages() || this.mirror.length === 0) return;
    this.mirror.length = 0;
    this.notify();
  }

  /** Listen for queue changes; the callback receives the snapshot to broadcast. */
  onChange(cb: Listener): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /**
   * Queue CRUD, mirroring SessionHandle.queueManage's contract.
   * `list` never fails hard (the bridge answers it from get_state); mutations fail loud.
   */
  async manage(req: {
    action: "list" | "clear" | "move" | "convert" | "remove" | "recall" | "requeue";
    kind?: QueueKind;
    from?: number;
    to?: number;
    index?: number;
    targetKind?: QueueKind;
    text?: string;
    images?: QueueImage[];
  }): Promise<{
    steering: string[];
    followUp: string[];
    /** clear only: attachments of the cleared entries (recall-all restores them). */
    images?: QueueImage[];
    entry?: { text: string; images?: QueueImage[] };
    removed?: { text: string };
  }> {
    if (req.action === "list") return this.textSnapshot();
    if (!this.live() && this.retryCapture) {
      // A queue command can arrive before the TUI repainted with a pending message;
      // one cheap retry usually binds the session (see installQueueCapture). Bounded: a
      // capture attempt must never hold the caller (the bridge answers within 15 s).
      try {
        await Promise.race([
          this.retryCapture(),
          new Promise<void>((resolve) => { const t = setTimeout(resolve, 1500); t.unref?.(); }),
        ]);
      } catch { /* keep the fail-loud below */ }
    }
    if (!this.live()) {
      throw new Error(`TUI session queue is not reachable in this pi mode (capture ${this.captureState})`);
    }
    switch (req.action) {
      case "clear": {
        // Attachments of the cleared entries ride along: "recall all" puts the text back
        // into the composer, and pi's queue only reports text.
        const images = [
          ...this.mirror.filter((e) => e.kind === "steering" && e.images?.length).flatMap((e) => e.images ?? []),
          ...this.mirror.filter((e) => e.kind === "followUp" && e.images?.length).flatMap((e) => e.images ?? []),
        ];
        const withImages = (groups: { steering: string[]; followUp: string[] }) => ({
          ...groups,
          ...(images.length > 0 ? { images } : {}),
        });
        if (!this.deps.isStreaming()) {
          // Nothing to clear, but report honestly rather than pretending a wipe happened.
          return withImages({ steering: [], followUp: [] });
        }
        const { before } = await this.mutate(() => ({ steering: [], followUp: [] }));
        return withImages(before);
      }
      case "remove":
      case "recall": {
        const kind = req.kind ?? "followUp";
        const index = this.indexOf(req.index, "queue index out of range");
        // Read the attachments BEFORE the mutation: it rebuilds the mirror from the
        // surviving entries, so the removed row is gone by the time the reply is built.
        const images = this.imagesAt(kind, index);
        let picked = "";
        const { after } = await this.mutate((cur) => {
          if (index >= cur[kind].length) throw new Error("queue index out of range");
          picked = cur[kind][index];
          cur[kind].splice(index, 1);
          return cur;
        });
        return {
          // Planned snapshot, not a read-back: pi lists re-injected messages a tick
          // later, so reading immediately would report an empty queue.
          ...after,
          entry: { text: picked, ...(images ? { images } : {}) },
          ...(req.action === "remove" ? { removed: { text: picked } } : {}),
        };
      }
      case "move": {
        const kind = req.kind ?? "followUp";
        const from = this.indexOf(req.from, "queue index out of range");
        const to = this.indexOf(req.to, "queue index out of range");
        const { after } = await this.mutate((cur) => {
          if (from >= cur[kind].length || to >= cur[kind].length) throw new Error("queue index out of range");
          const [moved] = cur[kind].splice(from, 1);
          cur[kind].splice(to, 0, moved);
          return cur;
        });
        return after;
      }
      case "convert": {
        const kind = req.kind ?? "steering";
        const target = req.targetKind ?? "followUp";
        if (target === kind) throw new Error("convert requires targetKind different from kind");
        const index = this.indexOf(req.index, "queue index out of range");
        const movedImages = this.imagesAt(kind, index);
        const { after } = await this.mutate((cur) => {
          if (index >= cur[kind].length) throw new Error("queue index out of range");
          const [moved] = cur[kind].splice(index, 1);
          cur[target].push(moved);
          return cur;
        });
        const movedText = after[target].at(-1) ?? "";
        if (movedImages && movedText) this.attachImages(target, movedText, movedImages);
        return after;
      }
      case "requeue": {
        const kind = req.kind ?? "followUp";
        const index = this.indexOf(req.index, "queue index out of range");
        const text = String(req.text ?? "");
        if (!text.trim()) throw new Error("requeue requires non-empty text");
        // The edited entry keeps its attachments (same as the in-process wrapper).
        // Edited text is new to the mirror, so fall back to the entry at that position.
        const images = this.normalizeImages(req.images) ?? this.imagesOf(kind, text) ?? this.imagesAt(kind, index);
        // Register first: the mutation re-injects through the mirror, which has no entry
        // for the edited text yet.
        if (images) this.attachImages(kind, text, images);
        const { after } = await this.mutate((cur) => {
          if (index > cur[kind].length) throw new Error("queue index out of range");
          // Insert at the original position — the entry was already taken out of the
          // panel by the recall step, so this is a put-back, not a replace.
          cur[kind].splice(index, 0, text);
          return cur;
        });
        if (images) this.attachImages(kind, text, images);
        return after;
      }
      default:
        throw new Error(`queueManage: unknown action "${String(req.action)}"`);
    }
  }

  // ── internals ───────────────────────────────────────────────────────────────────────

  private live(): LiveSessionQueue | null {
    try {
      return this.sessionGet?.() ?? null;
    } catch {
      return null;
    }
  }

  private indexOf(value: unknown, error: string): number {
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0) throw new Error(error);
    return n;
  }

  /**
   * Clear the live queue and re-inject `plan`'s result. Returns the pre-clear text, the
   * post-plan text, and the pre-plan text (for entry lookups by index).
   *
   * `plan` runs BEFORE anything is cleared: a rejected index must not wipe the queue it
   * was supposed to reorder (the plan is the validator).
   */
  private mutate(plan: (cur: Groups) => Groups): Promise<{ before: Groups; after: Groups; at: Groups }> {
    const run = () => this.runMutation(plan);
    const result = this.mutationChain.then(run, run);
    this.mutationChain = result.catch(() => undefined);
    return result;
  }

  private async runMutation(plan: (cur: Groups) => Groups): Promise<{ before: Groups; after: Groups; at: Groups }> {
    const live = this.live()!;
    // No streaming gate: a non-empty queue on an idle session is the stalled-run case
    // (a run errored or was retried away while follow-ups waited) — exactly when the
    // user reaches for the queue panel. Re-injection then lets the survivors run, which
    // is what pi would do anyway once the session picks the queue up again.
    const at: Groups = { steering: [...live.getSteeringMessages()], followUp: [...live.getFollowUpMessages()] };
    const next = plan({ steering: [...at.steering], followUp: [...at.followUp] });
    const cleared = live.clearQueue();
    const before: Groups = { steering: cleared.steering.map(String), followUp: cleared.followUp.map(String) };
    const failed = { steering: new Set<string>(), followUp: new Set<string>() };
    const dropped = await this.reInject("steering", next.steering);
    for (const text of dropped) failed.steering.add(text);
    const droppedFollowUp = await this.reInject("followUp", next.followUp);
    for (const text of droppedFollowUp) failed.followUp.add(text);
    const survivors = {
      steering: next.steering.filter((text) => !failed.steering.has(text)),
      followUp: next.followUp.filter((text) => !failed.followUp.has(text)),
    };
    // Report what pi actually holds: a re-injection that failed must not leave a phantom
    // row (the page, the sidecar and the attachment viewer all read this projection).
    this.mirror = [
      ...survivors.steering.map((text) => this.entryOf("steering", text)),
      ...survivors.followUp.map((text) => this.entryOf("followUp", text)),
    ];
    this.notify(survivors);
    return { before, after: survivors, at };
  }

  /** Re-inject one group; returns the texts pi refused (callers drop them so the
   *  reported queue never lists an entry the backend does not hold). */
  private async reInject(kind: QueueKind, texts: string[]): Promise<string[]> {
    const dropped: string[] = [];
    for (const text of texts) {
      // Cross-kind lookup: convert moves an entry to the other group, its attachments
      // travel with the text (the mirror still holds it under the old kind).
      const images = this.imagesOf(undefined, text);
      try {
        await Promise.resolve(this.deps.injector.enqueue(text, deliverAsOf(kind), images));
      } catch {
        dropped.push(text);
        /* best effort: a failed re-injection must not abort the rest of the queue */
      }
    }
    return dropped;
  }

  private entryOf(kind: QueueKind, text: string): QueueEntry {
    const images = this.imagesOf(undefined, text);
    return { id: randomUUID(), kind, text, at: Date.now(), ...(images ? { images } : {}) };
  }

  /** Attachments of a mirrored entry. `kind` is optional because convert moves an entry
   *  to the other group: its images travel with it, they do not belong to the old kind. */
  private imagesOf(kind: QueueKind | undefined, text: string): QueueImage[] | undefined {
    const hit = this.mirror.find((e) => e.text === text && (kind === undefined || e.kind === kind));
    return hit?.images?.length ? hit.images : undefined;
  }

  /** Attachments of the entry at `index` in a given group (used when an edit changes the
   *  text: the new text is not in the mirror yet, but the entry at that position is the
   *  one being edited). */
  private imagesAt(kind: QueueKind, index: number): QueueImage[] | undefined {
    const group = this.mirror.filter((e) => e.kind === kind);
    return group[index]?.images?.length ? group[index].images : undefined;
  }

  /** Mirror projection for queueExport (the panel's attachment viewer / edit dialog). */
  exportEntries(): { live: Array<{ kind: "steer" | "followUp"; text: string; images?: QueueImage[] }>; recovery: never[] } {
    return {
      live: [
        ...this.mirror.filter((e) => e.kind === "steering").map((e) => ({ kind: "steer" as const, text: e.text, ...(e.images?.length ? { images: e.images } : {}) })),
        ...this.mirror.filter((e) => e.kind === "followUp").map((e) => ({ kind: "followUp" as const, text: e.text, ...(e.images?.length ? { images: e.images } : {}) })),
      ],
      recovery: [],
    };
  }

  /** Bind attachments to an entry. Upserts a placeholder entry when the edited text is
   *  not in the mirror yet — the following mutation re-reads images by text. */
  private attachImages(kind: QueueKind, text: string, images: QueueImage[]): void {
    const hit = this.mirror.find((e) => e.kind === kind && e.text === text);
    if (hit) hit.images = images;
    else this.mirror.push({ id: randomUUID(), kind, text, at: Date.now(), images });
    this.notify();
  }

  private normalizeImages(raw?: QueueImage[]): QueueImage[] | undefined {
    const out = (raw ?? [])
      .filter((im) => im && typeof im.data === "string" && im.data.length > 0)
      .map((im) => ({ type: "image" as const, data: im.data, mimeType: im.mimeType || "image/png" }));
    return out.length ? out : undefined;
  }

  /**
   * Notify listeners. `snap` overrides the read-back: right after a re-injection the live
   * session may not yet list the messages we just queued (pi inserts them a tick later),
   * so mutations broadcast the planned snapshot instead of an empty read-back.
   */
  private notify(snap?: Groups): void {
    // Enqueues have no planned snapshot: report live text plus mirror entries pi has not
    // listed yet (it lags a tick), so the page and the sidecar see the row immediately.
    const payload = snap ?? this.broadcastSnapshot();
    for (const l of [...this.listeners]) {
      try {
        l(payload);
      } catch {
        /* a broken listener must not break the queue */
      }
    }
  }
}

/** Convenience for callers that need the deliverAs spelling of a queue kind. */
export { deliverAsOf, kindOf };
