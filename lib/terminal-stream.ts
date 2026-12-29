import { pageId, trackEventSource } from "./page-debug.ts";
import { openEventStream, type EventStream } from "./shared-event-source.ts";
import type { TerminalEvent } from "./terminal-manager.ts";
import { apiUrl } from "./base-path.ts";
import { onConnStarvation } from "./conn-guard.ts";
import { getEventBus, type BusEventSource } from "./event-bus-client.ts";

export interface TerminalStreamListener {
  /** The output offset to resume from; undefined for all of the history. */
  offset(): number | undefined;
  /** The stream reached the server after none was open for this terminal. */
  open(): void;
  event(event: TerminalEvent | { type: "missing" }): void;
  /** The stream dropped; it reopens by itself, or when the page is back or online. */
  down(): void;
}

interface Entry { listener: TerminalStreamListener; attached: boolean }

type SourceLike = Pick<EventStream, "onopen" | "onmessage" | "onerror" | "close">;

type StreamEvent = (TerminalEvent | { type: "missing" }) & { id: string };

interface StreamSpec { id: string; after: number | undefined }

const RETRY_MS = 2_000;

function parseSpecs(url: string): StreamSpec[] {
  const params = new URL(url, "http://localhost").searchParams;
  const specs: StreamSpec[] = [];
  for (const value of params.getAll("t")) {
    const [id, cursor] = value.split(":");
    if (!id) continue;
    const after = cursor && /^\d+$/.test(cursor) && Number.isSafeInteger(Number(cursor)) ? Number(cursor) : undefined;
    specs.push({ id, after });
  }
  return specs;
}

/**
 * Fork adapter: keep upstream's one-stream client/server contract (`/api/terminal/events?t=...`)
 * but carry the frames over the page event bus (`terminal-<id>` topics) when it is deployed.
 * Each terminal's snapshot is fetched from `/api/terminal/<id>/buffered` before queued live frames
 * so replay history always arrives first; the legacy shared SSE remains the fallback.
 */
function openTerminalBusSource(url: string): SourceLike | null {
  const specs = parseSpecs(url);
  if (!specs.length) return null;

  const buses: Array<StreamSpec & { bus: BusEventSource }> = [];
  for (const spec of specs) {
    const bus = getEventBus(`/api/terminal/${encodeURIComponent(spec.id)}/events`, { topic: `terminal-${spec.id}` });
    if (!bus) {
      for (const prior of buses) {
        prior.bus.onopen = prior.bus.onmessage = prior.bus.onerror = null;
        prior.bus.close();
      }
      return null;
    }
    buses.push({ ...spec, bus });
  }

  let closed = false;
  let opened = false;
  let readyCount = 0;
  let failed = false;
  const waitingSnapshot = new Set<string>();
  const queued = new Map<string, TerminalEvent[]>();

  const source: SourceLike = {
    onopen: null,
    onmessage: null,
    onerror: null,
    close() {
      if (closed) return;
      closed = true;
      waitingSnapshot.clear();
      queued.clear();
      for (const item of buses) {
        item.bus.onopen = null;
        item.bus.onmessage = null;
        item.bus.onerror = null;
        item.bus.close();
      }
    },
  };

  const emit = (event: StreamEvent) => {
    if (closed) return;
    try {
      source.onmessage?.call(source as unknown as EventSource, { data: JSON.stringify(event) } as MessageEvent<string>);
    } catch { /* subscriber exceptions don't propagate */ }
  };

  const flush = (id: string) => {
    if (closed || waitingSnapshot.has(id)) return;
    const pending = queued.get(id);
    if (!pending?.length) return;
    queued.delete(id);
    for (const event of pending) {
      if (closed) return;
      emit({ ...event, id });
    }
  };

  const fetchSnapshot = async (id: string, after: number | undefined): Promise<void> => {
    try {
      if (typeof fetch !== "function") return;
      const response = await fetch(apiUrl(`/api/terminal/${encodeURIComponent(id)}/buffered${after === undefined ? "" : `?after=${after}`}`));
      if (closed) return;
      if (response.status === 404) {
        emit({ type: "missing", id });
        return;
      }
      if (!response.ok) return;
      const snap = await response.json() as { output?: TerminalEvent & { type: "output" }; exited?: boolean; exitCode?: number | null } | null;
      if (closed || !snap?.output) return;
      if (!snap.output.reset && after !== undefined && snap.output.offset <= after) {
        if (snap.exited) emit({ type: "exit", exitCode: snap.exitCode ?? 0, id });
        return;
      }
      emit({ ...snap.output, id });
      if (snap.exited) emit({ type: "exit", exitCode: snap.exitCode ?? 0, id });
    } catch {
      // Snapshot failure is not fatal: queued live frames flush next and a reconnect refetches.
    }
  };

  const fail = () => {
    if (closed || failed) return;
    failed = true;
    const onerror = source.onerror;
    source.close();
    try { onerror?.call(source as unknown as EventSource, { type: "error" } as Event); } catch { /* noop */ }
  };

  for (const item of buses) {
    item.bus.onopen = () => {
      if (closed) return;
      readyCount += 1;
      if (opened || readyCount < buses.length) return;
      opened = true;
      try { source.onopen?.call(source as unknown as EventSource, { type: "open" } as Event); } catch { /* noop */ }
      if (closed) return;
      for (const target of buses) {
        waitingSnapshot.add(target.id);
        void fetchSnapshot(target.id, target.after).finally(() => {
          if (closed) return;
          waitingSnapshot.delete(target.id);
          flush(target.id);
        });
      }
    };
    item.bus.onerror = () => fail();
    item.bus.onmessage = (message) => {
      if (closed) return;
      let event: TerminalEvent;
      try {
        event = JSON.parse(message.data) as TerminalEvent;
      } catch {
        return;
      }
      if (!opened || waitingSnapshot.has(item.id)) {
        const pending = queued.get(item.id) ?? [];
        pending.push(event);
        queued.set(item.id, pending);
        return;
      }
      emit({ ...event, id: item.id });
    };
  }

  return source;
}

function defaultTerminalSource(url: string): SourceLike {
  const busSource = openTerminalBusSource(url);
  if (busSource) return busSource;
  return trackEventSource("terminal", openEventStream(url), "terminals");
}

/**
 * All of a page's terminals on one EventSource (`/api/terminal/events`), so many open terminals
 * never take more than one of HTTP/1.1's six connections (#2323). A change to the set of
 * terminals reopens it with every terminal's offset; the server replays each from there, so no
 * output is lost or drawn twice, and a terminal already attached is not told it reconnected.
 */
export function createTerminalStream(
  openSource: (url: string) => SourceLike = defaultTerminalSource,
  online: () => boolean = () => navigator.onLine,
) {
  const entries = new Map<string, Entry>();
  let source: SourceLike | null = null;
  let pending = false;
  let suspended = false;
  let retry: ReturnType<typeof setTimeout> | null = null;

  const close = () => {
    if (retry) clearTimeout(retry);
    retry = null;
    if (!source) return;
    source.onopen = source.onmessage = source.onerror = null;
    source.close();
    source = null;
  };
  const drop = () => {
    close();
    for (const entry of entries.values()) {
      entry.attached = false;
      entry.listener.down();
    }
  };
  const open = () => {
    pending = false;
    close();
    if (!entries.size || !online() || suspended) return;
    const query = new URLSearchParams({ holder: pageId() });
    for (const [id, { listener }] of entries) {
      const offset = listener.offset();
      query.append("t", offset === undefined ? id : `${id}:${offset}`);
    }
    // The browser would reconnect with the offsets it was opened with: this reopens itself instead.
    const next = openSource(`/api/terminal/events?${query}`);
    const included = new Set(entries.keys());
    source = next;
    next.onopen = () => {
      for (const [id, entry] of entries) {
        if (entry.attached || !included.has(id)) continue;
        entry.attached = true;
        entry.listener.open();
      }
    };
    next.onmessage = (message) => {
      const event = JSON.parse(message.data) as StreamEvent;
      entries.get(event.id)?.listener.event(event);
    };
    next.onerror = () => {
      drop();
      retry = setTimeout(open, RETRY_MS);
    };
  };
  // A burst of changes (a reload restoring every tab) reopens once.
  const reopen = () => {
    if (pending) return;
    pending = true;
    queueMicrotask(open);
  };

  if (typeof window !== "undefined") {
    window.addEventListener("pagehide", drop);
    window.addEventListener("offline", drop);
    window.addEventListener("pageshow", (event) => { if (event.persisted) open(); });
    window.addEventListener("online", open);
  }

  return {
    /** Streams the terminal's events until the returned function runs. */
    subscribe(id: string, listener: TerminalStreamListener): () => void {
      const entry = { listener, attached: false };
      entries.set(id, entry);
      reopen();
      return () => {
        if (entries.get(id) !== entry) return;
        entries.delete(id);
        reopen();
      };
    },
    /** Connection-pool starvation yield: drop all terminal streams without reporting a browser error. */
    suspend() {
      if (suspended) return;
      suspended = true;
      drop();
    },
    /** Restore after starvation: reopen if terminals are still subscribed. */
    resume() {
      if (!suspended) return;
      suspended = false;
      open();
    },
  };
}

export const terminalStream = createTerminalStream();

if (typeof window !== "undefined") {
  // Yield terminal streams while same-origin fetches are starved, then reopen them.
  onConnStarvation((starved) => {
    if (starved) terminalStream.suspend();
    else terminalStream.resume();
  });
}
