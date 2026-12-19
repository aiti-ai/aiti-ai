/**
 * rpc-ui-bridge — the UI layer, usable from any carrier (this package,
 * @aiti-ai/pi-rpc-ui-bridge): lets extensions' `ctx.ui.custom` work where no terminal UI host
 * exists or where the terminal is not where the person is looking.
 *
 * Environments (guards in `amendBindings`, runtime choice in the delegate):
 *   - `pi --mode rpc` subprocess (spawned by aiti-pi-agent with PI_RPC_UI_SOCKET):
 *     upstream rpc-mode hard-codes `custom()` to `undefined` and never binds
 *     mode "tui", so every documented guard (pi-ask-user's "Questions need an
 *     interactive session") declines and component UIs are dead. We patch
 *     AgentSession.prototype.bindExtensions — a public typed API whose class is
 *     the same instance the process runs (pi's jiti aliases the SDK specifier
 *     to its own entry) — to report mode "tui" and to replace ONLY `custom`
 *     with a delegate. Frames travel over a dedicated socket served by the
 *     wire side; stdout/stdin (the rpc protocol) stay untouched.
 *   - pi-web-bridge attach sessions (real TUI, PI_WEB_BRIDGE_AUTO=1): the TUI
 *     renders custom components in the terminal, where a browser page cannot
 *     see or answer them. The delegate hands the request to the bridge over
 *     pi.events; with an attached page it is answered there, without one it
 *     falls back to the original terminal rendering within the same tick.
 *
 * Everything else stays intact:
 *   - select/confirm/input/editor keep the upstream rpc frames;
 *   - the pi-web host's own bindExtensions call (mode "tui" + its full UI
 *     host) is never amended: the host process carries PI_WEB_* env markers
 *     and no PI_RPC_UI_SOCKET, and the host guard below sends any bind that
 *     already carries a working `custom` straight through;
 *   - a plain terminal without the bridge never sees this layer.
 *
 * Frames mirror pi-web's main-session shapes (`extension_ui_request` method
 * "custom" with lines + optional card source; `custom_ui_result` /
 * `custom_ui_message` / `extension_ui_input` answers), so a page consumes
 * main sessions and bridged ones through one code path. Page refresh recovers
 * pending cards for free: the frames ride the session event buffer and are
 * replayed with `connected.pendingExtensionUiIds`.
 *
 * Known limitations (design notes §4):
 *   - the upstream wrapUIPromptContext spreads our context, so getters (theme)
 *     flatten to snapshot values there — theme is a process-level constant;
 *   - the fallback path calls the original custom directly, so
 *     ui_prompt_start/end do not fire for it;
 *   - `setWidget` component factories are rendered by us into lines (see withBridgeWidgets);
 *   - a command card's entry is resolved by unique match against the loaded
 *     extensions' roots — not against a precise "command is running" scope.
 */

import { AgentSession } from "@earendil-works/pi-coding-agent";
import { KeybindingsManager, TUI_KEYBINDINGS } from "@earendil-works/pi-tui";
import { readFileSync, statSync } from "node:fs";
import * as nodeModule from "node:module";
import { randomUUID } from "node:crypto";
import type { Socket } from "node:net";
import { connect } from "node:net";

// ── constants ────────────────────────────────────────────────────────────────

const PATCH_KEY = Symbol.for("aiti.rpc-ui-bridge.patched");
const PATCH_ORIGINAL_KEY = Symbol.for("aiti.rpc-ui-bridge.original-bind");
const PATCH_ORIGINAL_ABORT_KEY = Symbol.for("aiti.rpc-ui-bridge.original-abort");
/** Marks a ui method this module already wrapped, so a second patch does not chain. */
const UI_WRAPPED_KEY = Symbol.for("aiti.rpc-ui-bridge.ui-wrapped");

/**
 * The custom() each ui context had before this layer wrapped it, keyed by the context
 * object the caller actually holds. A caller that must stay terminal-first (the /web
 * management panels) uses terminalCustomOf() instead of guessing from ui.custom, which
 * may already be the page-first delegate by the time it runs.
 */
const terminalCustoms = new WeakMap<object, unknown>();

/** The un-wrapped custom() of a ui context, or undefined when this layer never touched it. */
export function terminalCustomOf(uiContext: unknown): unknown {
  if ((typeof uiContext !== "object" && typeof uiContext !== "function") || uiContext === null) return undefined;
  return terminalCustoms.get(uiContext as object);
}
export const REQ_CHANNEL = "aiti-bridge/v1/ui-request";
export const RES_CHANNEL = "aiti-bridge/v1/ui-response";
export const CLOSED_CHANNEL = "aiti-bridge/v1/ui-closed";
const TOOL_CARD_CHANNEL = "pi-web/v1/tool-card";
export const CLAIM_CHANNEL = "pi-web/v1/claim-ui";
/** Card module size cap — same limit as pi-web's web-plugin loader. */
const MAX_CARD_BYTES = 2 * 1024 * 1024;
/** Answer value/message cap — same limit as pi-web's web-card bridge. */
const MAX_MESSAGE_CHARS = 64 * 1024;
const DEFAULT_COLUMNS = 92;
/** Host → plugin, on every UI-socket (re)connect: send a frame per still-open custom. */
const REPLAY_FRAMES_REQUEST = "ui_replay_open";
/** Same named error pi-web's headless TUI throws before spawning a child. */
const NO_TERMINAL_HANDOVER =
  "Pi Web draws this extension's UI in the browser and has no terminal to hand over (tui.stop/tui.start)";

// ── shapes ───────────────────────────────────────────────────────────────────

/** Outgoing frame (UI layer → transport → page event stream). */
export interface UiFrame {
  type: "extension_ui_request";
  id: string;
  method: "custom";
  lines: string[];
  closed?: boolean;
  /** Same field name the pi-web host uses (lib/types.ts WebCardOnRequest). */
  webCard?: { source: string; props?: unknown; placement?: "float" | "panel" } | { toolCallId: string; source?: string; placement?: "float" };
  placement?: "float" | "panel";
  toolCallId?: string;
  toolName?: string;
}

/** Answer routed back by the transport (kind selects the dispatch below). */
export type UiAnswer =
  | { id: string; kind: "accepted" }   // transport took the frame; the real answer may take a while
  | { id: string; kind: "declined" }   // no taker right now (no page attached / socket dead) → fall back
  | { id: string; kind: "input"; data: string }
  | { id: string; kind: "result"; value: unknown }
  | { id: string; kind: "message"; message: unknown };

/** ADR 0008 claim, second form carries functions — same process, fine. */
type Claim =
  // `toolName` is captured when the claim arrives: re-sending the frame later must
  // not depend on the (transient) running-tool map, or a parked card degrades to
  // the read-only ANSI panel the moment its tool call ends (2026-12-07).
  | { toolCallId: string; toolName?: string }
  | {
    entry: string;
    placement?: "float" | "panel";
    props?: () => unknown;
    onMessage?: (message: unknown) => void;
  };

interface ActiveCustom {
  component: {
    render(width: number): string[];
    handleInput?(data: string): void;
    dispose?(): void;
  };
  width: number;
  settled: boolean;
  claimed: Claim | null;
  transportKind: TransportKind;
  /** False once no taker can answer it: never re-announced, never reported as open. */
  answerable: boolean;
}

type TransportKind = "socket" | "channel";
type Outcome = { kind: "settled"; value: unknown } | { kind: "declined" };
type Pending = {
  resolve(o: Outcome): void;
  transport: TransportKind;
  accepted: boolean; // set by the transport's sync ack; without it the frame has no taker
};
/** One-shot guard: an un-acked frame is declined after this long (not polling). */
const ACK_GUARD_MS = 250;

// ── state (module-level: one instance per pi process) ────────────────────────

const active = new Map<string, ActiveCustom>();
const toolCards = new Map<string, { root: string; entry: string }>();
const runningTools = new Map<string, string>();
const claimedByCall = new Map<string, Claim>();
const pending = new Map<string, Pending>();
const moduleCache = new Map<string, { mtime: number; source: string }>();

let claimingId: string | null = null;
let unsubs: Array<() => void> = [];
let socketClient: Socket | null = null;
/** The AgentSession running in this pi process (set on bind): argument completions run here. */
let sessionRef: unknown = null;
let socketDown = false;
/** Self-heal reconnect backoff (the ui socket server may restart: the spawn host can die and another pi-web instance takes the listen over). */
let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
let reconnectDelayMs = 2000;
let installed = false;

/** Quiet by default: this layer is infrastructure and must not pollute the TUI.
 *  Set PI_RPC_UI_BRIDGE_DEBUG=1 to see install / preconnect / trace lines. */
function log(msg: string): void {
  if (process.env.PI_RPC_UI_BRIDGE_DEBUG === "1") console.log(`[rpc-ui-bridge] ${msg}`);
}

/** Real failures stay visible on stderr even without the debug flag. */
function logError(msg: string): void {
  console.error(`[rpc-ui-bridge] ${msg}`);
}

// ── guards ───────────────────────────────────────────────────────────────────

/** pi-web host marker detection — same rule pi-web-bridge uses for /web. */
function isWebHostEnv(): boolean {
  const keep = new Set([
    "PI_WEB_BRIDGE_AUTO", "PI_WEB_BRIDGE_BASE", "PI_WEB_BRIDGE_PORT",
    "PI_WEB_BRIDGE_LANG", "PI_WEB_IDLE_TIMEOUT_MS",
  ]);
  return Object.keys(process.env).some(
    (k) => k.startsWith("PI_WEB_") && !keep.has(k),
  );
}

/** Kind forced by an explicit activate() call (the bridge knows its own mode). */
let forcedKind: TransportKind | null = null;

/** Env → transport kind for the *delegate* (null = never amend the bind). */
function bindTransportKind(): TransportKind | null {
  if (process.env.PI_RPC_UI_SOCKET) return "socket";
  if (forcedKind) return forcedKind;
  if (process.env.PI_WEB_BRIDGE_AUTO === "1" && !isWebHostEnv()) return "channel";
  return null;
}

/** The live-session amend: splice the delegate onto a uiContext pi already
 *  bound (manual /web on a running session — bindExtensions will not run
 *  again for it). Returns false when ui.custom is not a function. The
 *  original function stays captured inside the delegate's fallback. */
/**
 * `setWidget(key, factory)` asks pi to draw a live component in the terminal, which an rpc
 * subprocess does not have. Everything else we do here is line-based, so the factory is run
 * against a headless TUI and its `render(width)` output is handed to the real `setWidget` as
 * lines — and re-rendered whenever the component calls `requestRender()`. That is what makes
 * a live overlay such as a todo panel show up instead of silently doing nothing.
 */
function withBridgeWidgets(uiContext: Record<string, unknown>, ui: Record<string, unknown>, kind: TransportKind): void {
  const original = (ui as { setWidget?: unknown }).setWidget;
  if (typeof original !== "function") return;
  // Already shimmed (the TUI patches the live context and the bindings copy): a second wrapper
  // would run the factory twice and publish twice, which is how every widget frame arrived
  // duplicated.
  if ((original as unknown as Record<symbol, unknown>)[UI_WRAPPED_KEY] === true) return;
  const setWidget = original as (key: string, content: unknown, options?: unknown) => void;
  type LiveWidget = {
    component: { render: (width: number) => string[]; dispose?: () => void };
    options: unknown;
    render: () => void;
    pending?: boolean;
  };
  const live = new Map<string, LiveWidget>();

  /** Channel transport (a real TUI): pi draws widgets locally, so we relay the lines. In a
   *  rpc subprocess the original setWidget already writes them to the wire. */
  const publish = (key: string, lines: string[] | undefined, placement: "aboveEditor" | "belowEditor"): void => {
    if (kind !== "channel" || !piRef) return;
    try {
      piRef.events.emit(REQ_CHANNEL, {
        frame: {
          type: "extension_ui_request",
          id: randomUUID(),
          method: "setWidget",
          widgetKey: key,
          widgetLines: lines,
          widgetPlacement: placement,
        },
      });
    } catch { /* no page attached: the TUI still shows it */ }
  };

  const widgetRender = (key: string): void => {
    const entry = live.get(key);
    if (!entry) return;
    let lines: string[];
    try {
      lines = entry.component.render(DEFAULT_COLUMNS);
    } catch (e) {
      lines = [`Extension widget render failed: ${e instanceof Error ? e.message : String(e)}`];
    }
    if (!live.has(key)) return; // disposed while rendering
    try {
      setWidget.call(ui, key, lines, entry.options);
    } catch { /* the host rejected it: nothing else to do */ }
    publish(key, lines, (entry.options as { placement?: "aboveEditor" | "belowEditor" } | undefined)?.placement ?? "aboveEditor");
  };

  const bridgedSetWidget = function bridgedSetWidget(key: string, content: unknown, options?: unknown): void {
    if (typeof content !== "function") {
      // A string array (or undefined) is upstream's own shape, and replacing a live one
      // means the extension stopped using the factory.
      const previous = live.get(key);
      if (previous) {
        live.delete(key);
        try { previous.component.dispose?.(); } catch { /* already gone */ }
      }
      setWidget.call(ui, key, content, options);
      publish(key, Array.isArray(content) ? content.map(String) : undefined, (options as { placement?: "aboveEditor" | "belowEditor" } | undefined)?.placement ?? "aboveEditor");
      return;
    }
    const previous = live.get(key);
    if (previous) {
      live.delete(key);
      try { previous.component.dispose?.(); } catch { /* already gone */ }
    }
    const entry: LiveWidget = {
      component: undefined as unknown as { render: (width: number) => string[]; dispose?: () => void },
      options,
      render: () => widgetRender(key),
    };
    const tui = {
      terminal: Object.freeze({ columns: DEFAULT_COLUMNS, rows: 40, kittyProtocolActive: false as const }),
      // A widget asks to be redrawn through this; coalesce to one render per tick.
      requestRender: () => {
        if (entry.pending) return;
        entry.pending = true;
        queueMicrotask(() => {
          entry.pending = false;
          entry.render();
        });
      },
      stop: (): never => { throw new Error(NO_TERMINAL_HANDOVER); },
      start: (): never => { throw new Error(NO_TERMINAL_HANDOVER); },
    } as unknown as { terminal: unknown; requestRender: () => void };
    let component: unknown;
    try {
      component = (content as (tui: unknown, theme: unknown) => unknown)(tui, currentTheme);
    } catch (e) {
      logError(`widget factory failed on "${key}": ${e instanceof Error ? e.message : String(e)}`);
      return;
    }
    if (!component || typeof (component as { render?: unknown }).render !== "function") {
      logError(`widget factory "${key}" did not return a component with render(width)`);
      return;
    }
    entry.component = component as { render: (width: number) => string[]; dispose?: () => void };
    live.set(key, entry);
    widgetRender(key);
  };
  (bridgedSetWidget as unknown as Record<symbol, unknown>)[UI_WRAPPED_KEY] = true;
  uiContext.setWidget = bridgedSetWidget;
}

export function amendUiContextInPlace(ui: Record<string, unknown>, kind: TransportKind = "channel"): boolean {
  const originalCustom = (ui as { custom?: unknown }).custom;
  if (typeof originalCustom !== "function") return false;
  if ((originalCustom as unknown as Record<symbol, unknown>)[UI_WRAPPED_KEY] === true) return true;
  const copy = withBridgeCustom(ui, originalCustom, kind) as Record<string, unknown>;
  const desc = Object.getOwnPropertyDescriptor(copy, "custom");
  if (!desc) return false;
  terminalCustoms.set(ui, originalCustom);
  Object.defineProperty(ui, "custom", desc);
  // In place means the extensions keep this very object, so the widget shim goes on it.
  withBridgeWidgets(ui, ui, kind);
  return true;
}

// ── bind patch ───────────────────────────────────────────────────────────────

interface BindingsLike {
  uiContext?: Record<string, unknown> | undefined;
  mode?: string | undefined;
  [key: string]: unknown;
}

/** Keep every descriptor of the original context, override only `custom`. */
function withBridgeCustom(
  uiContext: Record<string, unknown>,
  originalCustom: unknown,
  kind: TransportKind,
): Record<string, unknown> {
  const theme = (uiContext as { theme?: unknown }).theme;
  currentTheme = theme; // handed to factories on every subsequent custom call
  const delegate = async function custom(
    this: unknown,
    factory: unknown,
    options: unknown,
  ): Promise<unknown> {
    // A dead socket transport still opens (lazy connect retry on the next
    // custom call); openCustom's ack guard decides live vs fallback.
    const id = randomUUID();
    const outcome = await openCustom(id, factory, options, kind);
    if (outcome.kind === "declined") {
      return callOriginal(originalCustom, this, factory, options);
    }
    return outcome.value;
  };
  (delegate as unknown as Record<symbol, unknown>)[UI_WRAPPED_KEY] = true;
  const descriptors = Object.getOwnPropertyDescriptors(uiContext);
  // Getters become snapshot values (field access can throw — keep going); the
  // upstream wrap flattens them anyway. `custom` is replaced below, so its
  // descriptor is dropped: assigning over a getter-only descriptor would throw.
  for (const key of Object.keys(descriptors)) {
    const d = descriptors[key];
    if (d.get) {
      let value: unknown;
      try {
        value = d.get.call(uiContext);
      } catch {
        value = undefined;
      }
      descriptors[key] = { value, writable: true, enumerable: true, configurable: true };
    }
  }
  delete descriptors.custom;
  const copy = Object.create(Object.getPrototypeOf(uiContext) ?? null);
  Object.defineProperties(copy, descriptors);
  copy.theme = theme; // snapshot (upstream wrap flattens it anyway — see limits)
  copy.custom = delegate;
  terminalCustoms.set(copy, originalCustom);
  withBridgeWidgets(copy, copy, kind);
  return copy;
}

function callOriginal(originalCustom: unknown, thisArg: unknown, factory: unknown, options: unknown): unknown {
  if (typeof originalCustom !== "function") return undefined;
  return (originalCustom as (...a: unknown[]) => unknown).call(thisArg, factory, options);
}

function amendBindings(bindings: BindingsLike): BindingsLike {
  const kind = bindTransportKind();
  if (!kind) return bindings; // pi-web host / plain terminal: straight through
  const next: BindingsLike = { ...bindings };
  if (kind === "socket" && next.mode !== "tui") next.mode = "tui";
  const ui = next.uiContext;
  if (ui && typeof ui === "object") {
    const originalCustom = (ui as { custom?: unknown }).custom;
    if (typeof originalCustom === "function") {
      next.uiContext = withBridgeCustom(ui, originalCustom, kind);
    }
  }
  return next;
}

function patchAgentSession(): void {
  const proto = AgentSession.prototype as unknown as Record<symbol | string, unknown>;
  if (proto[PATCH_KEY]) return;
  const originalBind = (proto as { bindExtensions?: unknown }).bindExtensions;
  if (typeof originalBind !== "function") {
    logError("bindExtensions not found on AgentSession — fail-open, layer disabled");
    return;
  }
  proto[PATCH_KEY] = true;
  proto[PATCH_ORIGINAL_KEY] = originalBind;
  proto.bindExtensions = function (this: unknown, bindings: BindingsLike) {
    sessionRef = this;
    // Capture the session's extension runner for in-process queries the rpc
    // protocol has no command for (argument completions are runner-direct in
    // a real TUI; here the host asks over our own transport and we answer
    // from this process). Field name is pi's private convention — probed.
    const sessionAny = this as { _extensionRunner?: unknown; extensionRunner?: unknown };
    const runner = sessionAny._extensionRunner ?? sessionAny.extensionRunner;
    if (runner && typeof (runner as { getCommand?: unknown }).getCommand === "function") {
      runnerRef = runner as ExtensionRunnerLike;
    }
    let amended = bindings;
    try {
      amended = amendBindings(bindings);
    } catch (e) {
      logError(`amend failed, binding unmodified: ${e instanceof Error ? e.message : String(e)}`);
    }
    return (originalBind as (...a: unknown[]) => unknown).call(this, amended);
  };
  // Abort wiring, same prototype-patch pattern: a Stop that lands while a tool
  // execute is blocked on a custom UI answer must dismiss that UI first, or
  // waitForIdle inside the original abort() hangs forever and the stop times
  // out (30s rpc timeout). Covers every carrier and every extension — no
  // extension-side signal plumbing required.
  const originalAbort = (proto as { abort?: unknown }).abort;
  if (typeof originalAbort === "function") {
    proto[PATCH_ORIGINAL_ABORT_KEY] = originalAbort;
    proto.abort = function (this: unknown, ...args: unknown[]) {
      try {
        cancelAllPendingCustoms("session.abort()");
      } catch { /* the cancel must never block the abort */ }
      return (originalAbort as (...a: unknown[]) => unknown).apply(this, args);
    };
  }
  log(`patched AgentSession.bindExtensions (transport=${bindTransportKind() ?? "none at bind"})`);
}

// ── transports ───────────────────────────────────────────────────────────────

interface Transport {
  send(frame: UiFrame): void;
  sendClosed(id: string): void;
}

function frameToJsonl(frame: UiFrame): string {
  return JSON.stringify(frame);
}

function dispatchAnswer(raw: unknown): void {
  const a = raw as UiAnswer;
  // Id-less decline = the transport died entirely (bridge stopped / all pages
  // gone): every pending custom falls back and every open one is closed.
  if (a && (a as { kind?: unknown }).kind === "declined" && typeof a.id !== "string") {
    for (const p of pending.values()) p.resolve({ kind: "declined" });
    pending.clear();
    closeAllActive();
    return;
  }
  if (!a || typeof a.id !== "string") return;
  const act = active.get(a.id);
  if (a.kind === "accepted") {
    const p = pending.get(a.id);
    if (p) p.accepted = true;
    return;
  }
  if (a.kind === "declined") {
    const p = pending.get(a.id);
    if (p) {
      pending.delete(a.id);
      p.resolve({ kind: "declined" });
    }
    return;
  }
  if (!act || act.settled) return; // late/second answer — already settled
  if (a.kind === "input") {
    if (typeof a.data !== "string" || a.data.length > MAX_MESSAGE_CHARS) return;
    try {
      act.component.handleInput?.(a.data);
    } catch (e) {
      logError(`handleInput failed, closing #${a.id.slice(0, 8)}: ${e instanceof Error ? e.message : String(e)}`);
      settleActive(a.id, undefined);
      return;
    }
    renderActive(a.id);
    return;
  }
  if (a.kind === "result") {
    // A card's done(value): only a claimed request that is still open takes it.
    if (!act.claimed) return;
    settleActive(a.id, a.value);
    return;
  }
  if (a.kind === "message") {
    const claim = act.claimed;
    if (!claim || !("onMessage" in claim) || typeof claim.onMessage !== "function") return;
    try {
      claim.onMessage(a.message);
    } catch (e) {
      logError(`onMessage failed on #${a.id.slice(0, 8)}: ${e instanceof Error ? e.message : String(e)}`);
    }
    renderActive(a.id); // re-render from (possibly updated) state
  }
}

/** Host → plugin: run one command's argument completion inside this pi process. */
async function answerArgumentCompletions(sock: Socket, msg: Record<string, unknown>): Promise<void> {
  let items: unknown = null;
  try {
    // pi's AgentSession keeps the runner on the underscore-private field
    // (_extensionRunner — see _tryExecuteExtensionCommand in the pi bundle);
    // accept both spellings so a renamed field cannot silently null this.
    const session = sessionRef as { extensionRunner?: unknown; _extensionRunner?: unknown } | null;
    const runner = (session?.extensionRunner ?? session?._extensionRunner) as
      | { getCommand?: (name: string) => { getArgumentCompletions?: (prefix: string) => unknown } | undefined }
      | undefined;
    const name = typeof msg.name === "string" ? msg.name : "";
    const prefix = typeof msg.prefix === "string" ? msg.prefix : "";
    const cmd = name ? runner?.getCommand?.(name) : undefined;
    const fn = (cmd as { getArgumentCompletions?: (prefix: string) => unknown } | undefined)?.getArgumentCompletions;
    if (typeof fn === "function") items = await fn.call(cmd, prefix);
  } catch { items = null; }
  try { sock.write(JSON.stringify({ type: "ui_rpc_result", id: msg.id, items: items ?? null }) + "\n"); } catch { /* dead socket */ }
}

/** Socket transport for rpc subprocesses. Connects lazily, with a self-heal backoff:
 *  the socket server lives in whichever pi-web host spawned (or took over) the
 *  session — when that host dies and another instance takes the listen over, the
 *  child reconnects on its own instead of staying dark until the next UI call. */
function socketTransport(): Transport | null {
  const path = process.env.PI_RPC_UI_SOCKET;
  if (!path) return null;
  if (!socketClient && !socketDown) {
    connectSocket(path);
  }
  const client = socketClient;
  return {
    send(frame: UiFrame): void {
      try {
        client!.write(frameToJsonl(frame) + "\n");
      } catch { /* dead socket — the page misses this render, next one may reconnect */ }
    },
    sendClosed(id: string): void {
      try {
        client!.write(frameToJsonl(closedFrame(id)) + "\n");
      } catch { /* same */ }
    },
  };
}

/**
 * Re-send the frame of every still-open custom UI (lines, claim, card module rebuilt
 * from live state) to a (re)connected host. A pi-web restart takes the UI socket
 * over, and the new host inherits nothing the previous one relayed: without this the
 * page never learns about the card a parked run waits on, and the request hangs.
 * Frames are keyed by request id, so a host that already has one just overwrites it.
 */
function replayOpenCustoms(write: (line: string) => boolean): number {
  let sent = 0;
  for (const [id, act] of Array.from(active)) {
    if (act.transportKind !== "socket" || act.settled || !act.answerable) continue;
    let line: string;
    try {
      line = frameToJsonl(buildFrame(id));
    } catch {
      continue; // one component that cannot render again must not block the others
    }
    if (!write(line + "\n")) break;
    sent += 1;
  }
  if (sent > 0) log(`replayed ${sent} open custom UI frame(s) to the reconnected host`);
  return sent;
}

/** One connect attempt against the ui socket. Failures and drops arm the backoff
 *  reconnect (the server may be down while its host restarts, or the listen may
 *  have been taken over by another pi-web instance after the spawn host died). */
function connectSocket(path: string): void {
  try {
    const s = connect(path);
    let buf = "";
    s.on("connect", () => {
      socketDown = false;
      socketConnected = true;
      reconnectDelayMs = 2000;
      log(`connected to wire socket ${path}`);
    });
    s.on("data", (chunk: Buffer | string) => {
      buf += typeof chunk === "string" ? chunk : chunk.toString("utf8");
      let idx: number;
      while ((idx = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        try {
          const frame = JSON.parse(line) as Record<string, unknown>;
          if (frame && frame.type === "ui_rpc_request") {
            void answerArgumentCompletions(s, frame);
          } else if (frame && frame.type === REPLAY_FRAMES_REQUEST) {
            replayOpenCustoms((line) => {
              try {
                s.write(line);
                return true;
              } catch { return false; }
            });
          } else {
            dispatchAnswer(frame);
          }
        } catch { /* malformed line — ignore */ }
      }
    });
    s.on("error", () => {
      // The wire server may still be starting (it listens right after spawn) or be
      // restarting: keep the backoff reconnect armed instead of staying dark.
      socketDown = true;
      socketConnected = false;
      socketClient = null;
      scheduleReconnect(path);
    });
    s.on("close", () => {
      socketConnected = false;
      socketClient = null;
      scheduleReconnect(path);
    });
    socketClient = s;
  } catch {
    socketDown = true;
    socketClient = null;
    scheduleReconnect(path);
  }
}

/** Arm the backoff reconnect (2s doubling, capped at 30s). One timer at a time;
 *  a triggered attempt that fails re-arms with a longer delay. */
function scheduleReconnect(path: string, delay?: number): void {
  if (reconnectTimer || socketClient) return;
  const wait = delay ?? reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, 30000);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!socketClient) connectSocket(path);
  }, wait);
  reconnectTimer.unref?.();
}

/** Channel transport for bridge-attached sessions (same process as the bridge). */
function channelTransport(): Transport | null {
  if (!piRef) return null;
  const events = piRef.events;
  const RESP = REQ_CHANNEL.replace("ui-request", "arg-completions-resp");
  const REQ_ARG = REQ_CHANNEL.replace("ui-request", "arg-completions-req");
  unsubsArg.push(events.on(REQ_ARG, (data: unknown) => {
    const d = data as { id?: unknown; name?: unknown; prefix?: unknown } | undefined;
    if (!d || typeof d.id !== "string") return;
    void getArgumentCompletions(String(d.name ?? ""), String(d.prefix ?? "")).then((items) => {
      events.emit(RESP, { id: d.id, items });
    });
  }));
  return {
    send(frame: UiFrame): void {
      events.emit(REQ_CHANNEL, { frame });
    },
    sendClosed(id: string): void {
      events.emit(CLOSED_CHANNEL, { id });
    },
  };
}

// ── headless custom driving (mirrors pi-web's extension-ui-host) ─────────────

interface HeadlessTui {
  readonly terminal: { columns: number; rows: number; kittyProtocolActive: false };
  requestRender(force?: boolean): void;
  stop(): never;
  start(): never;
}

function headlessTui(requestRender: () => void, width: number): HeadlessTui {
  const noHandover = (): never => {
    throw new Error(NO_TERMINAL_HANDOVER);
  };
  return {
    terminal: Object.freeze({ columns: width, rows: 40, kittyProtocolActive: false as const }),
    requestRender,
    stop: noHandover,
    start: noHandover,
  };
}

/**
 * The keybindings argument a component factory receives. An empty object used to be
 * passed here, and any extension that consults it (`kb.matches(data, "tui.select.up")`,
 * `getKeys`, `getDefinition`) threw on the first keypress — the bridge then closed the
 * panel, so the UI looked like it quit itself. The host side already builds this from
 * pi-tui's own table; the child does the same.
 */
const componentKeybindings = new KeybindingsManager(TUI_KEYBINDINGS);

function getWidth(options: unknown): number {
  if (!options || typeof options !== "object") return DEFAULT_COLUMNS;
  const oo = (options as { overlayOptions?: unknown }).overlayOptions;
  const resolved = typeof oo === "function" ? (oo as () => unknown)() : oo;
  if (!resolved || typeof resolved !== "object") return DEFAULT_COLUMNS;
  const w = (resolved as { width?: unknown }).width;
  if (typeof w !== "number" || !Number.isFinite(w)) return DEFAULT_COLUMNS;
  return Math.max(40, Math.min(140, Math.round(w)));
}

function closedFrame(id: string): UiFrame {
  return { type: "extension_ui_request", id, method: "custom", lines: [], closed: true };
}

function buildFrame(id: string): UiFrame {
  const debug = process.env.PI_RPC_UI_BRIDGE_DEBUG === "1";
  const act = active.get(id)!;
  const frame: UiFrame = {
    type: "extension_ui_request",
    id,
    method: "custom",
    lines: renderLines(id),
  };
  const claim = act.claimed;
  if (claim && "entry" in claim) {
    const moduleRef = resolveClaimModule(claim);
    if (debug) log(`frame ${id.slice(0, 8)} command-card: entry=${claim.entry} resolved=${moduleRef ? moduleRef.abs : "null"} roots=${allExtensionRoots().length}`);
    const source = moduleRef ? readModuleSource(moduleRef.abs) : null;
    if (source) {
      // Page shape parity with in-process frames: `placement` lives INSIDE webCard
      // (showsPluginUiCard checks `"placement" in request.webCard`).
      const placement = claim.placement ?? "float";
      frame.webCard = { source, props: claim.props !== undefined ? safeProps(claim.props) : undefined, placement };
      frame.placement = placement;
    }
  } else if (claim && "toolCallId" in claim) {
    const toolName = claim.toolName ?? runningTools.get(claim.toolCallId);
  if (debug) log(`frame ${id.slice(0, 8)} tool-card: tool=${toolName ?? "?"} registeredEntry=${toolCards.get(toolName ?? "")?.entry ?? "-"}`);
    if (toolName) {
      frame.toolCallId = claim.toolCallId;
      frame.toolName = toolName;
      frame.placement = "float";
      const moduleRef = resolveToolCard(toolName);
      if (debug) log(`frame ${id.slice(0, 8)} tool-card: resolved=${moduleRef ? moduleRef.abs : "null"}`);
      const source = moduleRef ? readModuleSource(moduleRef.abs) : null;
      if (source) frame.webCard = { toolCallId: claim.toolCallId, source, placement: "float" };
    }
  }
  return frame;
}

function renderLines(id: string): string[] {
  const act = active.get(id);
  if (!act) return [];
  try {
    return act.component.render(act.width);
  } catch (e) {
    return [`Extension custom UI render failed: ${e instanceof Error ? e.message : String(e)}`];
  }
}

function renderActive(id: string): void {
  const act = active.get(id);
  if (!act || act.settled) return;
  transportOf(act)?.send(buildFrame(id));
}

function safeProps(props: unknown): unknown {
  if (typeof props === "function") {
    try { return (props as () => unknown)(); } catch { return undefined; }
  }
  return props;
}

function settleActive(id: string, value: unknown): void {
  const act = active.get(id);
  if (!act || act.settled) return;
  act.settled = true;
  active.delete(id);
  claimedByCall.delete(id);
  const p = pending.get(id);
  pending.delete(id);
  try {
    act.component.dispose?.();
  } catch { /* dispose errors are ignored, like pi-web's host */ }
  transportOf(act)?.sendClosed(id);
  p?.resolve({ kind: "settled", value });
}

function transportOf(act: ActiveCustom): Transport | null {
  return act.transportKind === "socket" ? socketTransport() : channelTransport();
}

function closeAllActive(): void {
  for (const id of Array.from(active.keys())) settleActive(id, undefined);
}

/**
 * Cancel every pending custom right now with settled-undefined semantics —
 * deliberately NOT the id-less decline path (that one falls back to the
 * original custom, which in rpc mode is a no-op but in a TUI would re-render
 * the very component the stop is trying to dismiss). Stop/abort must not wait
 * on a UI answer: the blocked tool execute returns immediately, the agent loop
 * settles, and `session.abort()`'s waitForIdle completes instead of hanging
 * until some page answers (the dead stop-button failure mode). Platform-level:
 * extensions need no abort wiring of their own.
 */
function cancelAllPendingCustoms(reason: string): void {
  const openIds = Array.from(active.keys());
  const pendingCount = pending.size;
  for (const id of openIds) settleActive(id, undefined);
  for (const p of Array.from(pending.values())) p.resolve({ kind: "settled", value: undefined });
  pending.clear();
  if (openIds.length > 0 || pendingCount > 0) {
    log(`cancelled ${openIds.length} open / ${pendingCount} pending custom(s) on ${reason}`);
  }
}

// ── claim host (mini WebPluginHost) ──────────────────────────────────────────

function onToolCard(data: unknown): void {
  const d = data as { tool?: unknown; entry?: unknown };
  if (typeof d?.tool !== "string" || typeof d?.entry !== "string" || !d.tool || !d.entry) return;
  // The root may be unresolvable at extension-load time (registration order —
  // E7); claim time re-resolves it via probeConventionalCard/getAllTools.
  toolCards.set(d.tool, { root: rootOfTool(d.tool) ?? "", entry: d.entry });
}

function onClaim(data: unknown): void {
  const c = data as { toolCallId?: unknown; entry?: unknown };
  if (!claimingId) return; // only a claim from the factory's synchronous part
  if (typeof c?.toolCallId === "string" && c.toolCallId) {
    const toolName = runningTools.get(c.toolCallId);
    if (!toolName) return;
    const registered = toolCards.get(toolName);
    const resolved = registered ?? probeConventionalCard(rootOfTool(toolName), toolName);
    // Even with no card anywhere the claim is kept (the ANSI panel stays the
    // rendering path); the tool name rides along so a later re-send still
    // resolves the tool after its call has ended.
    claimedByCall.set(claimingId, { toolCallId: c.toolCallId, toolName });
    return;
  }
  if (typeof c?.entry === "string" && c.entry) {
    claimedByCall.set(claimingId, {
      entry: c.entry,
      ...(typeof (c as { placement?: unknown }).placement === "string"
        ? { placement: (c as { placement: "float" | "panel" }).placement }
        : {}),
      ...(typeof (c as { props?: unknown }).props === "function"
        ? { props: (c as { props: () => unknown }).props }
        : {}),
      ...(typeof (c as { onMessage?: unknown }).onMessage === "function"
        ? { onMessage: (c as { onMessage: (m: unknown) => void }).onMessage }
        : {}),
    });
  }
}

function rootOfTool(toolName: string): string | null {
  try {
    const tools = piRef?.getAllTools?.() as Array<{
      name?: unknown;
      sourceInfo?: { baseDir?: unknown; path?: unknown };
    }> | undefined;
    if (!tools) return null;
    for (const t of tools) {
      if (t.name !== toolName) continue;
      const si = t.sourceInfo ?? {};
      // ADR 0008 §3: directory extensions get the AGENT DIR as baseDir — their
      // own folder comes from the extension file's path. Packages report baseDir.
      if (typeof si.path === "string" && si.path) return dirOf(si.path);
      if (typeof si.baseDir === "string" && si.baseDir) return si.baseDir;
      return null;
    }
  } catch { /* tools unavailable — claim resolution degrades */ }
  return null;
}

function dirOf(p: string): string {
  const idx = Math.max(p.lastIndexOf("/"), p.lastIndexOf("\\"));
  return idx > 0 ? p.slice(0, idx) : p;
}

/**
 * E7 fallback: the tool-card message can race extension load order (pi loads
 * -e extensions last). Before giving up on a card, probe the conventional
 * `web/<tool>.ts` layout under the tool's own root, with -/_ variants.
 */
function probeConventionalCard(root: string | null, toolName: string): { root: string; entry: string } | null {
  if (!root) return null;
  const base = toolName.replace(/[^A-Za-z0-9_-]/g, "");
  const names = new Set([base, base.replace(/_/g, "-"), base.replace(/-/g, "_")]);
  for (const dir of ["web", "."]) {
    for (const name of names) {
      for (const ext of [".ts", ".mts", ".js", ".mjs"]) {
        const entry = `${dir === "." ? "." : dir}/${name}${ext}`;
        const abs = `${root}/${entry}`.replace(/\/\.\//, "/");
        try {
          if (statSync(abs).isFile()) return { root, entry };
        } catch { /* not there — keep probing */ }
      }
    }
  }
  return null;
}

interface ResolvedModule {
  root: string;
  entry: string;
  abs: string;
}

function resolveClaimModule(claim: Claim & { entry: string }): ResolvedModule | null {
  // Unique match against the loaded extensions' roots (fail-closed, ADR 0008
  // §3: an entry may never reach past the extension's own folder).
  const roots = allExtensionRoots();
  const matches: ResolvedModule[] = [];
  for (const root of roots) {
    const normalized = claim.entry.startsWith("./") || claim.entry.startsWith("/")
      ? claim.entry
      : `./${claim.entry}`;
    const abs = normalized.startsWith("/")
      ? normalized
      : `${root}/${normalized.slice(2)}`;
    try {
      if (statSync(abs).isFile()) matches.push({ root, entry: normalized, abs });
    } catch { /* not under this root */ }
  }
  return matches.length === 1 ? matches[0] : null;
}

function allExtensionRoots(): string[] {
  const roots = new Set<string>();
  try {
    const tools = (piRef?.getAllTools?.() ?? []) as Array<{ sourceInfo?: { baseDir?: unknown; path?: unknown } }>;
    for (const t of tools) {
      const si = t.sourceInfo ?? {};
      // pi reports baseDir = the AGENT DIR for directory extensions (ADR 0008 §3);
      // the extension's own folder comes from the file path. Prefer path.
      if (typeof si.path === "string" && si.path) roots.add(dirOf(si.path));
      else if (typeof si.baseDir === "string" && si.baseDir) roots.add(si.baseDir);
    }
  } catch { /* best effort */ }
  return Array.from(roots);
}

/** A tool card's module: the tool-card registration's entry inside that tool's own root (ADR 0008 §3). */
function resolveToolCard(toolName: string): ResolvedModule | null {
  const registered = toolCards.get(toolName);
  const root = registered?.root || rootOfTool(toolName);
  if (!root) {
    log(`tool card ${toolName}: no root (registered=${registered ? registered.entry : "-"}, tools=${((piRef?.getAllTools?.() as unknown[] | undefined) ?? []).length})`);
    return null;
  }
  const entry = registered?.entry ?? probeConventionalCard(root, toolName)?.entry ?? null;
  if (!entry) {
    log(`tool card ${toolName}: no entry under ${root}`);
    return null;
  }
  const normalized = entry.startsWith("./") || entry.startsWith("/") ? entry : `./${entry}`;
  const abs = normalized.startsWith("/") ? normalized : `${root}/${normalized.slice(2)}`;
  try {
    if (statSync(abs).isFile()) return { root, entry: normalized, abs };
    log(`tool card ${toolName}: not a file: ${abs}`);
  } catch {
    log(`tool card ${toolName}: missing: ${abs}`);
  }
  return null;
}

/**
 * A card module's TypeScript, for a browser that cannot parse it. pi-web runs on Node, whose
 * `module.stripTypeScriptTypes` does this, and on Bun, which does not implement that export
 * (the named import is `undefined`) but transpiles with `Bun.Transpiler`. Browsers run the
 * bridge's host under either, so the card must strip in both.
 */
function stripTypes(source: string): string {
  // Off the namespace, not a named import: Bun has no such export and refuses to link one.
  const nodeStrip = (nodeModule as { stripTypeScriptTypes?: (code: string) => string }).stripTypeScriptTypes;
  if (typeof nodeStrip === "function") return nodeStrip(source);
  const bun = (globalThis as { Bun?: { Transpiler?: new (options: { loader: "ts" }) => { transformSync(code: string): string } } }).Bun;
  if (typeof bun?.Transpiler === "function") return new bun.Transpiler({ loader: "ts" }).transformSync(source);
  throw new Error("this runtime can neither strip nor transpile TypeScript");
}

function readModuleSource(abs: string): string | null {
  try {
    const mtime = statSync(abs).mtimeMs;
    const cached = moduleCache.get(abs);
    if (cached && cached.mtime === mtime) return cached.source;
    const raw = readFileSync(abs, "utf8");
    if (raw.length > MAX_CARD_BYTES) {
      logError(`card module ${abs} exceeds ${MAX_CARD_BYTES} bytes — ANSI panel stays`);
      return null;
    }
    const ext = abs.slice(abs.lastIndexOf("."));
    let source: string;
    try {
      source = ext === ".ts" || ext === ".mts" ? stripTypes(raw) : raw;
    } catch (e) {
      logError(`card module ${abs} type-strip failed: ${e instanceof Error ? e.message : String(e).slice(0, 120)}`);
      return null;
    }
    moduleCache.set(abs, { mtime, source });
    return source;
  } catch (e) {
    logError(`card module ${abs} unreadable: ${e instanceof Error ? e.message : String(e).slice(0, 120)}`);
    return null;
  }
}

// ── custom open / render / answer plumbing ───────────────────────────────────

function openCustom(
  id: string,
  factory: unknown,
  options: unknown,
  transportKind: TransportKind,
): Promise<Outcome> {
  if (typeof factory !== "function") return Promise.resolve({ kind: "declined" });
  // Upstream dialog semantics (handleDialogPromise): a provided signal settles
  // with the default value instead of declining into a terminal fallback.
  const signal = (options as { signal?: AbortSignal } | null | undefined)?.signal;
  if (signal?.aborted) return Promise.resolve({ kind: "settled", value: undefined });
  // Resolve the transport now: a dead socket returns null → declined (the
  // delegate falls back; the next custom call retries the lazy connect).
  const transport = transportKind === "socket" ? socketTransport() : channelTransport();
  if (!transport) return Promise.resolve({ kind: "declined" });
  return new Promise<Outcome>((resolve) => {
    pending.set(id, { resolve, transport: transportKind, accepted: false });
    let component: ActiveCustom["component"] | null = null;
    const width = getWidth(options);
    const tui = headlessTui(() => renderActive(id), width);
    const done = (value: unknown): void => {
      // The component's own done(): settles exactly once, tells the page, and
      // resolves the delegate (which returns the value to the extension).
      settleActive(id, value);
    };
    claimingId = id;
    try {
      component = (factory as unknown as (
        tui: HeadlessTui,
        theme: unknown,
        keybindings: unknown,
        done: (value: unknown) => void,
      ) => ActiveCustom["component"])(tui, currentTheme, componentKeybindings, done);
    } catch (e) {
      claimingId = null;
      pending.delete(id);
      claimedByCall.delete(id);
      logError(`factory failed on #${id.slice(0, 8)}: ${e instanceof Error ? e.message : String(e)}`);
      resolve({ kind: "declined" });
      return;
    } finally {
      // only the synchronous part of the factory may claim
      if (claimingId === id) claimingId = null;
    }
    if (!component || typeof component.render !== "function") {
      pending.delete(id);
      claimedByCall.delete(id);
      resolve({ kind: "declined" });
      return;
    }
    active.set(id, {
      component,
      width,
      settled: false,
      claimed: claimedByCall.get(id) ?? null,
      transportKind,
      answerable: true,
    });
    claimedByCall.delete(id);
    // First frame, then the ack protocol: a bridge answers synchronously (the
    // pi.events bus is a plain EventEmitter), the wire answers over the
    // socket. No ack within the one-shot guard = no taker right now → the
    // delegate falls back to the original custom (terminal render / rpc no-op).
    let acked = false;
    const syncPending = pending.get(id)!;
    // Mid-flight cancel via options.signal: same semantics as a component's
    // done(undefined) — dispose, closed frame to the page, settled value.
    const onAbortSignal = (): void => settleActive(id, undefined);
    if (signal) signal.addEventListener("abort", onAbortSignal, { once: true });
    const removeAbortListener = (): void => { signal?.removeEventListener("abort", onAbortSignal); };
    const guard = setTimeout(() => {
      if (acked) return;
      const p = pending.get(id);
      if (p === syncPending && !p.accepted) {
        pending.delete(id);
        removeAbortListener();
        // No taker: the extension already fell back to its own terminal render,
        // so this component can never be answered again. Keep it (disposing it
        // would pull state out from under the extension) but mark it unanswerable
        // — otherwise every re-announce offers the page a card that does nothing.
        const abandoned = active.get(id);
        if (abandoned) abandoned.answerable = false;
        resolve({ kind: "declined" });
      }
    }, ACK_GUARD_MS);
    guard.unref?.();
    const origResolve = syncPending.resolve;
    syncPending.resolve = (o: Outcome) => {
      acked = true;
      clearTimeout(guard);
      removeAbortListener();
      origResolve(o);
    };
    transport.send(buildFrame(id));
    // Channel ack lands synchronously inside emit() — check right after.
    if (transportKind === "channel" && !syncPending.accepted) {
      const p = pending.get(id);
      if (p === syncPending) {
        clearTimeout(guard);
        pending.delete(id);
        removeAbortListener();
        const abandoned = active.get(id);
        if (abandoned) abandoned.answerable = false;
        resolve({ kind: "declined" });
      }
    }
  });
}

// ── install ──────────────────────────────────────────────────────────────────

type ExtensionApiLike = {
  events: { emit(channel: string, data: unknown): void; on(channel: string, h: (d: unknown) => void): () => void };
  on(event: string, h: (d: unknown) => void): () => void;
  getAllTools?(): unknown;
};

let currentTheme: unknown = undefined;
let piRef: ExtensionApiLike | null = null;
/** The session's extension runner, captured at bind time (for argument completions). */
interface ExtensionRunnerLike {
  getCommand?(name: string): { getArgumentCompletions?: (prefix: string) => unknown } | undefined;
}
let runnerRef: ExtensionRunnerLike | null = null;
let unsubsArg: Array<() => void> = [];
let socketConnected = false;
const argCompletionsPending = new Map<string, (items: unknown) => void>();

/** In-process argument completions: the TUI gets these by calling the runner
 *  directly; over rpc we answer from the captured runner instead. AutocompleteItem
 *  is {value, label?, description?} upstream — passed through shape-untouched. */
export async function getArgumentCompletions(name: string, prefix: string): Promise<unknown> {
  const registered = runnerRef?.getCommand?.(name);
  const get = registered?.getArgumentCompletions;
  if (typeof get !== "function") return null;
  try {
    return await get(prefix);
  } catch {
    return null;
  }
}

/**
 * Install the layer onto one pi process. Idempotent: pi re-runs extension
 * factories on every /reload, so a re-install unsubscribes the previous
 * listeners first and the prototype patch is a guarded one-shot.
 */
export function installRpcUiBridge(pi: ExtensionApiLike): void {
  piRef = pi;
  // Conditional by design: engage only when the process carries our marker.
  // The bridge calls activate()/deactivate() around /web, so a plain terminal
  // that merely has the plugin installed is never patched at all.
  if (process.env.PI_RPC_UI_SOCKET) activate();
}

/** Engage the patch + bus listeners. Idempotent; re-entry re-subscribes fresh. */
export function activate(kind?: TransportKind): void {
  if (!piRef) return;
  forcedKind = kind ?? (process.env.PI_RPC_UI_SOCKET ? "socket" : null);
  patchAgentSession();
  // Connect now rather than on the first custom: the host also asks this process for
  // command argument completions, which must work before any component UI appears.
  // The wire server listens a moment after spawning us, so retry past the first refusal.
  if (process.env.PI_RPC_UI_SOCKET) {
    socketTransport();
    for (const delay of [800, 2000, 5000]) {
      setTimeout(() => {
        if (socketClient) return;
        socketDown = false;
        socketTransport();
      }, delay);
    }
  }
  for (const off of unsubs) {
    try { off(); } catch { /* already gone */ }
  }
  unsubs = [];
  const events = piRef.events;
  unsubs.push(events.on(RES_CHANNEL, dispatchAnswer));
  unsubs.push(events.on(TOOL_CARD_CHANNEL, onToolCard));
  unsubs.push(events.on(CLAIM_CHANNEL, onClaim));
  unsubs.push(piRef.on("tool_execution_start", (raw) => {
    const e = raw as { toolCallId?: unknown; toolName?: unknown; parentToolCallId?: unknown };
    if (typeof e?.toolCallId === "string" && typeof e?.toolName === "string"
      && typeof e?.parentToolCallId !== "string") {
      runningTools.set(e.toolCallId, e.toolName);
    }
  }));
  unsubs.push(piRef.on("tool_execution_end", (raw) => {
    const e = raw as { toolCallId?: unknown };
    if (typeof e?.toolCallId === "string") runningTools.delete(e.toolCallId);
  }));
  unsubs.push(piRef.on("session_shutdown", () => {
    // Every open custom gets the answer a closed one gets (same as pi-web's host).
    closeAllActive();
  }));
  // A settled run can never answer a tool's parked custom: that tool call is over
  // (usually cancelled), so the card would be a zombie — it re-announced a
  // read-only panel forever on 2026-12-07. Command cards (entry claims, usually a
  // right-panel tab) legitimately outlive a turn and stay open.
  unsubs.push(piRef.on("agent_settled", () => {
    for (const [id, act] of Array.from(active)) {
      if (!act.settled && act.claimed && "toolCallId" in act.claimed) settleActive(id, undefined);
    }
  }));
  installed = true;
  // Pre-connect the socket transport when it is the engaged kind: host-side
  // queries (argument completions) must work before the first custom call,
  // which is otherwise the transport's first lazy connect trigger. The host's
  // server may not be listening yet (spawn race) — retry briefly, then leave
  // the rest to the lazy connect on the first custom call.
  if (bindTransportKind() === "socket") {
    let tries = 0;
    const preconnect = (): void => {
      if (socketConnected || tries >= 12) return;
      tries += 1;
      socketDown = false;
      log(`preconnect try ${tries} → ${process.env.PI_RPC_UI_SOCKET}`);
      socketTransport();
      setTimeout(preconnect, 400);
    };
    preconnect();
  }
  const resolved = bindTransportKind();
  log(`installed (transport=${resolved ?? "none"}${resolved ? `, delegate active` : ", delegates dormant"})`);
}

/**
 * Disengage completely: open customs are declined (the bridge stopping means
 * the pages are gone → the delegate's fallback re-opens them in the terminal),
 * listeners unsubscribe, and the original bindExtensions is restored so the
 * host process is left exactly as it was before the bridge came up.
 */
export function deactivate(): void {
  forcedKind = null;
  for (const off of unsubsArg) {
    try { off(); } catch { /* already gone */ }
  }
  unsubsArg = [];
  runnerRef = null;
  for (const p of argCompletionsPending.values()) p(null);
  argCompletionsPending.clear();
  for (const p of pending.values()) p.resolve({ kind: "declined" });
  pending.clear();
  closeAllActive();
  for (const off of unsubs) {
    try { off(); } catch { /* already gone */ }
  }
  unsubs = [];
  installed = false;
  const proto = AgentSession.prototype as unknown as Record<symbol | string, unknown>;
  const original = proto[PATCH_ORIGINAL_KEY] as ((this: unknown, b: BindingsLike) => unknown) | undefined;
  if (proto[PATCH_KEY] && typeof original === "function") {
    proto.bindExtensions = original;
    delete proto[PATCH_KEY];
    delete proto[PATCH_ORIGINAL_KEY];
    const originalAbort = proto[PATCH_ORIGINAL_ABORT_KEY] as ((...a: unknown[]) => unknown) | undefined;
    if (typeof originalAbort === "function") {
      proto.abort = originalAbort;
      delete proto[PATCH_ORIGINAL_ABORT_KEY];
    }
    log("deactivated — original bindExtensions/abort restored");
  }
}

export function isInstalled(): boolean {
  return installed;
}

/** The live AgentSession captured by the bindExtensions patch, or null before the
 *  first bind. RPC/spawn sessions (headless workers, `--mode rpc`) never build an
 *  InteractiveMode, so queue consumers read this as their fallback session source —
 *  the AgentSession itself carries the full queue surface
 *  (getSteeringMessages / getFollowUpMessages / clearQueue). */
export function capturedSession(): unknown {
  return sessionRef;
}

/** Test surface: the core paths without a real pi process. Not a stable API. */
export const __test = {
  amendBindings,
  /** Install the widget shim on a bare ui context (tests only). */
  amendUiContext: (ui: Record<string, unknown>, kind: TransportKind = "channel"): Record<string, unknown> => {
    const copy = Object.create(Object.getPrototypeOf(ui) ?? null) as Record<string, unknown>;
    Object.defineProperties(copy, Object.getOwnPropertyDescriptors(ui));
    withBridgeWidgets(copy, copy, kind);
    return copy;
  },
  dispatchAnswer,
  cancelAllPendingCustoms,
  openCustom,
  replayOpenCustoms,
  stripTypes,
  resetForTest(): void {
    active.clear();
    pending.clear();
    claimedByCall.clear();
    toolCards.clear();
    runningTools.clear();
    socketClient = null;
    socketDown = false;
    socketConnected = false;
    installed = false;
    forcedKind = null;
    runnerRef = null;
    for (const p of argCompletionsPending.values()) p(null);
    argCompletionsPending.clear();
    for (const off of unsubs) {
      try { off(); } catch { /* gone */ }
    }
    unsubs = [];
  },
};
