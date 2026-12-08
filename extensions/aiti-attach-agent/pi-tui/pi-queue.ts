/**
 * pi-queue — single source of truth for the TUI-attached session's queue.
 *
 * Two reads of truth:
 *   - AUTHORITATIVE: pi's own live AgentSession (captured from the running
 *     InteractiveMode via prototype interception): getSteeringMessages /
 *     getFollowUpMessages + clearQueue — the same surface pi-web core uses
 *     (AgentSession.clearQueue / getSteeringMessages / getFollowUpMessages).
 *   - MIRROR fallback: entries we enqueue ourselves before any capture, plus
 *     per-entry image hints (session queue reports text only).
 *
 * Mutations (clear / remove / recall / move / convert / requeue) read the
 * authoritative queue, clearQueue() it, then re-inject the survivor entries via
 * pi.sendUserMessage(deliverAs) — byte-for-byte parity with the remote-queue
 * layer (see extensions/_shared/pi-fork-rpc/remote-queue.ts). Only valid while
 * the TUI is streaming; otherwise the queue is empty anyway.
 *
 * Both enqueue sources feed the mirror:
 *   - bridge prompt/steer/follow_up commands while busy
 *   - terminal-local Enter/Alt+Enter enqueues (input event, source==="interactive")
 * Every provider mutation notifies listeners → bridge re-broadcasts queue_update.
 */
import { randomUUID } from "node:crypto";

export type QueueKind = "steering" | "followUp";

export interface QueueEntry {
  id: string;
  kind: QueueKind;
  text: string;
  at: number;
  images?: Array<{ type: "image"; data: string; mimeType: string }>;
}

export interface QueueSnapshot {
  steering: QueueEntry[];
  followUp: QueueEntry[];
}

/** Live pi session surface we reach through interception (public AgentSession API). */
export interface LiveSessionQueue {
  getSteeringMessages(): readonly string[];
  getFollowUpMessages(): readonly string[];
  clearQueue(): { steering: string[]; followUp: string[] };
}

/** Re-inject text(s) into the TUI's queue. */
export interface QueueInjector {
  enqueue(text: string, deliverAs: "steer" | "followUp", images?: Array<{ type: "image"; data: string; mimeType: string }>): void | Promise<void>;
}

interface ProviderDeps {
  isStreaming(): boolean;
  injector: QueueInjector;
}

type Listener = () => void;

export class TuiQueueProvider {
  private mirror: QueueEntry[] = [];
  private listeners = new Set<Listener>();
  private deps: ProviderDeps | null = null;
  private sessionGet?: () => LiveSessionQueue | null;

  constructor(deps: ProviderDeps) {
    this.deps = deps;
  }

  /** Update authoritative session getter after a new capture (the bridge's
   *  InteractiveMode interception re-captures when pi swaps sessions). */
  setSessionGetter(fn: () => LiveSessionQueue | null) { this.sessionGet = fn; }

  /** Authoritative steering / followUp text arrays (session first, mirror fallback). */
  textSnapshot(): { steering: string[]; followUp: string[] } {
    const s = this.sessionGet?.();
    if (s) {
      return {
        steering: [...s.getSteeringMessages()],
        followUp: [...s.getFollowUpMessages()],
      };
    }
    const snap = this.mirrorSnapshot();
    return { steering: snap.steering.map((e) => e.text), followUp: snap.followUp.map((e) => e.text) };
  }

  /** Parallel image flags aligned with textSnapshot() groups, from the mirror. */
  imageFlags(): { steering: boolean[]; followUp: boolean[] } {
    const snap = this.mirrorSnapshot();
    return {
      steering: snap.steering.map((e) => Boolean(e.images?.length)),
      followUp: snap.followUp.map((e) => Boolean(e.images?.length)),
    };
  }

  /** Full mirror snapshot (entries incl. images): used by queue panel attachments. */
  mirrorSnapshot(): QueueSnapshot {
    return {
      steering: [...this.mirror.filter((e) => e.kind === "steering")],
      followUp: [...this.mirror.filter((e) => e.kind === "followUp")],
    };
  }

  /** Note an enqueue that went into pi's own queue while streaming (mirror keeps images). */
  noteEnqueued(kind: QueueKind, text: string, images?: QueueEntry["images"]) {
    if (!text) return;
    const last = this.mirror.at(-1);
    if (last && last.kind === kind && last.text === text) return;
    this.mirror.push({ id: randomUUID(), kind, text, at: Date.now(), ...(images ? { images } : {}) });
    this.notify();
  }

  /** Note that text was delivered to the model (message_start): drop its mirror entry. */
  noteDelivered(text: string) {
    const i = this.mirror.findIndex((e) => e.text === text);
    if (i !== -1) { this.mirror.splice(i, 1); this.notify(); }
  }

  /** Self-heal: pi reports idle while mirror non-empty → TUI cleared locally → clear mirror. */
  selfHeal(ctx: { hasPendingMessages(): boolean }) {
    if (!ctx.hasPendingMessages() && this.mirror.length > 0) {
      this.mirror.length = 0;
      this.notify();
    }
  }

  /** Attach a change listener (bridge re-broadcasts queue_update). */
  onChange(cb: Listener) { this.listeners.add(cb); return () => this.listeners.delete(cb); }

  private notify() { for (const l of [...this.listeners]) { try { l(); } catch { /* ignore */ } } }

  /** Re-inject entries (texts + attached mirror images) in order per kind. */
  private async reInject(kind: QueueKind, entries: { text: string; images?: QueueEntry["images"] }[]) {
    const deliverAs = kind === "steering" ? "steer" : "followUp";
    for (const e of entries) {
      try { await Promise.resolve(this.deps!.injector.enqueue(e.text, deliverAs, e.images)); } catch { /* best effort */ }
    }
  }

  /** Clear + re-inject survivors. Returns pre-clear text. */
  private async mutateServe(kind: QueueKind, plan: (cur: { text: string; images?: QueueEntry["images"] }[]) => { text: string; images?: QueueEntry["images"] }[]): Promise<{ steering: string[]; followUp: string[] }> {
    if (!this.deps.isStreaming()) throw new Error("queue mutation only while streaming");
    const before = this.sessionGet?.()?.clearQueue() ?? { steering: [], followUp: [] };
    const cur = before[kind].map((t, i) => ({ text: t, images: this.mirrorImages(kind, i) }));
    const next = plan(cur);
    await this.reInject(kind, next);
    this.mirror = this.mirror.filter((e) => e.kind !== kind);
    for (const e of next) this.mirror.push({ id: randomUUID(), kind, text: e.text, at: Date.now(), ...(e.images ? { images: e.images } : {}) });
    this.notify();
    return before;
  }

  private mirrorImages(kind: QueueKind, i: number): QueueEntry["images"] | undefined {
    const group = this.mirror.filter((e) => e.kind === kind);
    return group[i]?.images;
  }

  /** Full queueManage CRUD. Returns { steering, followUp, entry?, removed? }. */
  async manage(req: {
    action: "list" | "clear" | "move" | "convert" | "remove" | "recall" | "requeue";
    kind?: QueueKind;
    from?: number; to?: number; index?: number;
    targetKind?: QueueKind; text?: string;
  }): Promise<{ steering: string[]; followUp: string[]; entry?: { text: string; images?: QueueEntry["images"] }; removed?: { text: string } }> {
    if (req.action === "list") return { ...this.textSnapshot() };

    const s = this.sessionGet?.();
    if (!s) throw new Error("TUI session queue not reachable (capture pending); list only");

    switch (req.action) {
      case "clear": {
        const cleared = s.clearQueue();
        this.mirror.length = 0;
        this.notify();
        return cleared;
      }
      case "remove":
      case "recall": {
        const kind = (req.kind ?? "followUp") as QueueKind;
        const group = [...(kind === "steering" ? s.getSteeringMessages() : s.getFollowUpMessages())];
        const i = Number(req.index);
        if (!Number.isInteger(i) || i < 0 || i >= group.length) throw new Error("queue index out of range");
        const [removed] = group.splice(i, 1);
        const plan = () => group.map((t) => ({ text: t }));
        const before = await this.mutateServe(kind, plan);
        return { ...before, entry: { text: removed }, removed: { text: removed } };
      }
      case "move": {
        const kind = (req.kind ?? "followUp") as QueueKind;
        const group = [...(kind === "steering" ? s.getSteeringMessages() : s.getFollowUpMessages())];
        const from = Number(req.from); const to = Number(req.to);
        if (!Number.isInteger(from) || !Number.isInteger(to) || from < 0 || from >= group.length || to < 0 || to >= group.length) throw new Error("queue index out of range");
        const [moved] = group.splice(from, 1); group.splice(to, 0, moved);
        const plan = () => group.map((t) => ({ text: t }));
        const before = await this.mutateServe(kind, plan);
        return { ...before };
      }
      case "convert": {
        const kind = (req.kind ?? "steering") as QueueKind;
        const target = req.targetKind === "followUp" ? "followUp" : "steering";
        if (target === kind) throw new Error("convert requires targetKind different from kind");
        const sourceMsgs = kind === "steering" ? s.getSteeringMessages() : s.getFollowUpMessages();
        const targetMsgs = target === "steering" ? s.getSteeringMessages() : s.getFollowUpMessages();
        const i = Number(req.index);
        if (!Number.isInteger(i) || i < 0 || i >= sourceMsgs.length) throw new Error("queue index out of range");
        const sourceGroup = [...sourceMsgs]; const targetGroup = [...targetMsgs];
        const [moved] = sourceGroup.splice(i, 1); targetGroup.push(moved);
        await this.mutateServe(kind, () => sourceGroup.map((t) => ({ text: t })));
        await this.mutateServe(target, () => targetGroup.map((t) => ({ text: t })));
        return this.textSnapshot();
      }
      case "requeue": {
        const kind = (req.kind ?? "followUp") as QueueKind;
        const group = [...(kind === "steering" ? s.getSteeringMessages() : s.getFollowUpMessages())];
        const i = Number(req.index);
        const text = String(req.text ?? "");
        if (!Number.isInteger(i) || i < 0 || i > group.length) throw new Error("queue index out of range");
        if (!text.trim()) throw new Error("requeue requires non-empty text");
        group.splice(i, 0, text);
        const plan = () => group.map((t) => ({ text: t }));
        const before = await this.mutateServe(kind, plan);
        return { ...before };
      }
      default:
        throw new Error(`queue manage: unknown action "${String(req.action)}"`);
    }
  }
}
