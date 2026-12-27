/**
 * Optional external-widget channel for `user-confirm` steps.
 *
 * Off by default (`AITI_VS_WIDGET_INTERACTION=1` to enable). The package
 * `@aiti-ai/widget-interaction` is loaded lazily: if it is not installed or no widget binary
 * exists, a run keeps using the existing panel/global-overlay cards and only a warning is
 * logged. The runner still owns timeouts; this channel only mirrors the question.
 */

export type WidgetInteractionKind = "confirm" | "choose" | "input";

export interface WidgetAskRequest {
  /** Runner request id; the answer is routed back with the same id. */
  id: string;
  kind: WidgetInteractionKind;
  prompt: string;
  detail?: string;
  options?: string[];
  /** Runner-side timeout in seconds (0 = none). The widget card mirrors it. */
  timeoutSec?: number;
}

export interface WidgetAskAnswer {
  approved: boolean;
  value?: unknown;
}

export interface WidgetInteractionInput {
  kind: WidgetInteractionKind;
  title: string;
  message: string;
  detail?: string;
  timeoutMs?: number;
  options?: Array<{ id: string; label: string }>;
  input?: { placeholder?: string; defaultValue?: string; secret?: boolean };
  actions?: Array<{ id: string; label: string; kind?: "primary" | "secondary" | "danger" | "ghost" }>;
}

/** `AITI_VS_WIDGET_INTERACTION=1|true|yes|always` turns the widget channel on. */
export function widgetInteractionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|yes|on|always)$/i.test(String(env.AITI_VS_WIDGET_INTERACTION || "").trim());
}

/** Map a runner interaction onto the shared widget protocol (pure; unit-tested). */
export function toWidgetInput(request: WidgetAskRequest): WidgetInteractionInput {
  const title = request.prompt.slice(0, 120) || "Video Studio";
  const detail = request.detail;
  const timeoutMs = Math.max(0, Math.round((Number(request.timeoutSec) || 0) * 1000));
  if (request.kind === "choose") {
    const options = (request.options || []).filter(Boolean);
    return {
      kind: "choose",
      title,
      message: request.prompt,
      detail,
      timeoutMs,
      options: options.map((label, index) => ({ id: `opt-${index}`, label })),
    };
  }
  if (request.kind === "input") {
    return { kind: "input", title, message: request.prompt, detail, timeoutMs, input: { placeholder: "Type here…" } };
  }
  return {
    kind: "confirm",
    title,
    message: request.prompt,
    detail,
    timeoutMs,
    actions: [
      { id: "approve", label: "Continue", kind: "primary" },
      { id: "reject", label: "Cancel", kind: "danger" },
    ],
  };
}

interface WidgetModuleLike {
  InteractionBroker: new () => {
    open: (input: unknown) => { id: string; result: Promise<{ status: string; approved?: boolean; value?: unknown }> };
    cancel: (id: string, reason?: string) => boolean;
  };
  startInteractionServer: (options: { broker: unknown; port: number; autosize?: boolean }) => Promise<{ url: string; close: () => Promise<void> }>;
  InteractionWidgetWindow: new (options: { width?: number; height?: number; title?: string; x?: number; y?: number }) => {
    open: (url: string) => Promise<boolean>;
    move: (x: number, y: number) => boolean;
    close: () => Promise<void>;
  };
  /** Optional: the package ships placement helpers; used to keep cards off the recording. */
  placeOutside?: (avoid: { x: number; y: number; width: number; height: number }, size: { width: number; height: number }, options?: { gap?: number }) => { x: number; y: number };
}

export interface WidgetChannelOptions {
  /** Injection point for tests. */
  loadModule?: () => Promise<WidgetModuleLike>;
  /** Defaults to opening a widget window; tests pass false. */
  openWindow?: boolean;
}

export interface WidgetAskOptions {
  /** Recording rect (absolute screen px): the window is placed outside it when possible. */
  avoid?: { x: number; y: number; width: number; height: number } | null;
  /** Window size used for placement math; defaults to 560x260. */
  size?: { width: number; height: number };
}

export interface WidgetInteractionChannel {
  status(): { state: "idle" | "ready" | "unavailable"; reason?: string };
  ask(request: WidgetAskRequest, options?: WidgetAskOptions): Promise<WidgetAskAnswer | null>;
  cancel(id: string): void;
  reset(): void;
}

const overlaps = (a: { x: number; y: number; width: number; height: number }, b: { x: number; y: number; width: number; height: number }): boolean =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;

export function createWidgetInteractionChannel(options: WidgetChannelOptions = {}): WidgetInteractionChannel {
  const load = options.loadModule || (() => import("@aiti-ai/widget-interaction") as Promise<WidgetModuleLike>);
  const openWindow = options.openWindow !== false;
  let sessionPromise: Promise<{ module: WidgetModuleLike; broker: InstanceType<WidgetModuleLike["InteractionBroker"]>; server: { url: string } } | null> | null = null;
  let unavailableReason = "";
  let widgetWindow: InstanceType<WidgetModuleLike["InteractionWidgetWindow"]> | null = null;
  let widgetWindowSpot = "";
  let windowOpening: Promise<void> | null = null;

  const session = (): Promise<{ module: WidgetModuleLike; broker: InstanceType<WidgetModuleLike["InteractionBroker"]>; server: { url: string } } | null> => {
    if (!sessionPromise) {
      sessionPromise = (async () => {
        try {
          const module = await load();
          const broker = new module.InteractionBroker();
          // Pinned size: the card must stay exactly where placement put it, otherwise the
          // content-driven auto-fit could grow it back into the recording rect.
          const server = await module.startInteractionServer({ broker, port: 0, autosize: false });
          return { module, broker, server };
        } catch (error) {
          unavailableReason = String((error as Error)?.message || error);
          console.warn(`[widget-interaction] unavailable (${unavailableReason}); keep panel confirmations`);
          return null;
        }
      })();
    }
    return sessionPromise;
  };

  /** Open once (at the first ask) and keep the card outside the recording when there is room. */
  const ensureWindow = async (
    active: { module: WidgetModuleLike; server: { url: string } },
    options: WidgetAskOptions,
  ): Promise<void> => {
    if (!openWindow) return;
    const size = options.size || { width: 560, height: 260 };
    const avoid = options.avoid || null;
    let spot: { x: number; y: number } | null = null;
    if (avoid && active.module.placeOutside) {
      spot = active.module.placeOutside(avoid, size, { gap: 24 });
      if (spot && overlaps({ ...spot, ...size }, avoid)) {
        console.warn(`[widget-interaction] no room outside the capture rect (spot=${JSON.stringify(spot)}); the card will be recorded`);
      }
    }
    const key = spot ? `${Math.round(spot.x)},${Math.round(spot.y)}` : "";
    if (widgetWindow) {
      if (spot && key !== widgetWindowSpot) {
        widgetWindow.move(Math.round(spot.x), Math.round(spot.y));
        widgetWindowSpot = key;
      }
      return;
    }
    if (windowOpening) return windowOpening;
    windowOpening = (async () => {
      try {
        widgetWindow = new active.module.InteractionWidgetWindow({
          width: size.width,
          height: size.height,
          title: "aiti video-studio",
          ...(spot ? { x: Math.round(spot.x), y: Math.round(spot.y) } : {}),
        });
        const opened = await widgetWindow.open(active.server.url);
        if (!opened) {
          console.warn(`[widget-interaction] widget binary not found; keep panel confirmations (page: ${active.server.url})`);
          widgetWindow = null;
          return;
        }
        widgetWindowSpot = key;
      } catch (error) {
        console.warn(`[widget-interaction] window failed (${String((error as Error)?.message || error)}); keep panel confirmations`);
        widgetWindow = null;
      } finally {
        windowOpening = null;
      }
    })();
    return windowOpening;
  };

  return {
    status() {
      if (unavailableReason) return { state: "unavailable", reason: unavailableReason };
      return { state: sessionPromise ? "ready" : "idle" };
    },
    async ask(request, options = {}) {
      const active = await session();
      if (!active) return null;
      await ensureWindow(active, options);
      const opened = active.broker.open(toWidgetInput(request));
      const result = await opened.result;
      if (result.status !== "answered") return null; // timeout/cancel stays with the runner
      return { approved: result.approved !== false, value: result.value };
    },
    cancel(id) {
      try {
        void sessionPromise?.then((active) => active?.broker.cancel(id, "answered elsewhere"));
      } catch {
        /* channel not started yet */
      }
    },
    reset() {
      sessionPromise = null;
      unavailableReason = "";
      widgetWindow = null;
      widgetWindowSpot = "";
      windowOpening = null;
    },
  };
}

export const widgetChannel = createWidgetInteractionChannel();
