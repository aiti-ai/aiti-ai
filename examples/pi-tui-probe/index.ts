// pi-tui-probe: a standalone TUI capability probe, loaded by the pi CLI (and therefore by
// every Pi Web backend that runs one). It answers one question with evidence instead of
// opinion: which parts of pi's terminal UI survive the trip into a browser panel.
//
// Every case writes what it did and every raw key it received to PROBE_LOG, so "the panel
// cannot be operated" splits into "no key arrived" (transport) vs "key arrived, component
// ignored it" (stub/contract).
//
// Run: /tui-probe <case>   (also available as the tui_probe tool)

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { type Component, Key, matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { appendFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

const PROBE_LOG = process.env.PI_TUI_PROBE_LOG ?? join(tmpdir(), "pi-tui-probe", "probe.log");

function record(event: Record<string, unknown>): void {
  try {
    mkdirSync(dirname(PROBE_LOG), { recursive: true });
    appendFileSync(PROBE_LOG, `${JSON.stringify({ at: new Date().toISOString(), pid: process.pid, ...event })}\n`);
  } catch {
    // A probe must never break the session it measures.
  }
}

/** What the component saw of the terminal it was handed. */
function describeTui(tui: unknown): Record<string, unknown> {
  const t = tui as Record<string, unknown> | null | undefined;
  const terminal = (t?.terminal ?? null) as Record<string, unknown> | null;
  const keys = t ? Object.keys(t).sort() : [];
  const terminalKeys = terminal ? Object.keys(terminal).sort() : [];
  const callable = (name: string): boolean => typeof (t as Record<string, unknown> | null | undefined)?.[name] === "function";
  return {
    tuiKeys: keys,
    terminal: { columns: terminal?.columns, rows: terminal?.rows, keys: terminalKeys },
    has: {
      requestRender: callable("requestRender"),
      addInputListener: callable("addInputListener"),
      removeInputListener: callable("removeInputListener"),
      setFocus: callable("setFocus"),
      start: callable("start"),
      stop: callable("stop"),
      getColumns: callable("getColumns"),
      hasOverlay: callable("hasOverlay"),
    },
  };
}

/** A list the person drives with the arrow keys; every key is logged. */
class KeyList implements Component {
  private index = 0;
  private typed = "";
  private closed = false;

  constructor(
    readonly label: string,
    private readonly items: readonly string[],
    private readonly theme: { fg?: (color: string, text: string) => string; bold?: (text: string) => string } | null,
    private readonly requestRender: () => void,
    private readonly done: (value: unknown) => void,
  ) {}

  private paint(color: string, text: string): string {
    const fg = this.theme?.fg;
    return typeof fg === "function" ? fg.call(this.theme, color, text) : text;
  }

  render(width: number): string[] {
    const head = `${this.label} — ↑/↓ move, Enter pick, type to filter, Esc/q close`;
    const lines: string[] = [this.paint("accent", head), "-".repeat(Math.max(8, Math.min(width, head.length)))];
    this.items.forEach((item, at) => {
      const marked = at === this.index ? ">" : " ";
      const line = `${marked} ${at + 1}. ${item}`;
      lines.push(at === this.index ? this.paint("accent", line) : line);
    });
    lines.push(`typed: ${JSON.stringify(this.typed)}`);
    lines.push(this.paint("dim", "keys received are logged to PI_TUI_PROBE_LOG"));
    return lines;
  }

  invalidate(): void {
    this.requestRender();
  }

  handleInput(data: string): void {
    record({ event: "key", case: this.label, data, hex: Buffer.from(data, "utf8").toString("hex") });
    if (matchesKey(data, Key.escape) || data === "q" || data === "\x03") {
      this.closed = true;
      this.done(undefined);
      return;
    }
    if (matchesKey(data, Key.up)) {
      this.index = (this.index - 1 + this.items.length) % this.items.length;
      this.requestRender();
      return;
    }
    if (matchesKey(data, Key.down) || data === "\t") {
      this.index = (this.index + 1) % this.items.length;
      this.requestRender();
      return;
    }
    if (matchesKey(data, Key.enter) || data === "\r" || data === "\n") {
      this.closed = true;
      this.done({ picked: this.items[this.index], index: this.index, typed: this.typed });
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      this.typed = this.typed.slice(0, -1);
      this.requestRender();
      return;
    }
    if (data.length === 1 && data >= " " && data !== "\x7f") {
      this.typed += data;
      this.requestRender();
    }
  }

  dispose(): void {
    if (!this.closed) record({ event: "dispose-without-close", case: this.label });
  }
}

export default function tuiProbe(pi: ExtensionAPI) {
  const run = async (name: string, ctx: any): Promise<unknown> => {
    record({
      event: "case-start",
      case: name,
      mode: ctx?.mode,
      cwd: ctx?.cwd,
      hasCustom: typeof ctx?.ui?.custom === "function",
      uiKeys: ctx?.ui ? Object.keys(ctx.ui).sort() : null,
    });
    // A claim inside the factory is what a tool's web card names (ADR 0008): the frame then
    // carries webCard.toolCallId, which is the branch where the panel and the card compete.
    let claim: string | null = null;
    const custom = (build: (tui: any, theme: any, done: (v: unknown) => void) => Component, options?: unknown) =>
      ctx.ui.custom((tui: any, theme: any, _kb: unknown, done: (v: unknown) => void) => {
        record({ event: "custom-factory", case: name, tui: describeTui(tui), themeKeys: theme ? Object.keys(theme) : null });
        if (claim) pi.events.emit("pi-web/v1/claim-ui", { toolCallId: claim });
        return build(tui, theme, done);
      }, options as never);

    switch (name) {
      case "list":
        return custom((tui, theme, done) => new KeyList("list", ["alpha", "beta", "gamma"], theme, () => tui.requestRender(), done));
      case "claim-list":
        claim = "probe-tool-call";
        return custom((tui, theme, done) => new KeyList("claim-list", ["alpha", "beta", "gamma"], theme, () => tui.requestRender(), done));
      case "list-overlay":
        return custom((tui, theme, done) => new KeyList("list-overlay", ["alpha", "beta", "gamma"], theme, () => tui.requestRender(), done), { overlay: true });
      case "select":
        return ctx.ui.select("probe select", ["alpha", "beta", "gamma"]);
      case "confirm":
        return ctx.ui.confirm("probe confirm", "does this dialog answer?");
      case "input":
        return ctx.ui.input("probe input", "type something", "default");
      case "editor":
        return ctx.ui.editor("probe editor", "line one\nline two");
      case "widget": {
        ctx.ui.setStatus("probe", "probe status line");
        ctx.ui.setWidget("probe", ["probe widget line 1", "probe widget line 2"]);
        ctx.ui.notify("probe notify", "info");
        ctx.ui.setWidget("probe", undefined);
        ctx.ui.setStatus("probe", undefined);
        return "widget/status/notify sent";
      }
      case "info":
        return { mode: ctx?.mode, env: { PI_RPC_UI_SOCKET: process.env.PI_RPC_UI_SOCKET ?? null }, uiKeys: Object.keys(ctx?.ui ?? {}).sort() };
      default:
        return `unknown case "${name}" — try: list, claim-list, list-overlay, select, confirm, input, editor, widget, info`;
    }
  };

  pi.registerTool({
    name: "tui_probe",
    label: "TUI probe",
    description: "Exercise one terminal UI capability of the current host (list, select, confirm, input, editor, widget, info).",
    parameters: Type.Object({ case: Type.String({ description: "list | list-overlay | select | confirm | input | editor | widget | info" }) }),
    async execute(_toolCallId: string, params: { case: string }, _signal: unknown, _onUpdate: unknown, ctx: unknown) {
      const value = await run(params.case, ctx);
      record({ event: "case-result", case: params.case, value });
      return { content: [{ type: "text", text: `${params.case} → ${JSON.stringify(value)}` }], details: { value } };
    },
  });

  pi.registerCommand("tui-probe", {
    description: "Probe one terminal UI capability: /tui-probe <list|claim-list|list-overlay|select|confirm|input|editor|widget|info>",
    handler: async (args: string, ctx: any) => {
      const name = String(args ?? "").trim().split(/\s+/)[0] || "list";
      const value = await run(name, ctx);
      record({ event: "case-result", case: name, value });
      if (value !== undefined && typeof ctx?.ui?.notify === "function") {
        ctx.ui.notify(`tui-probe ${name}: ${JSON.stringify(value)}`, "info");
      }
    },
  });
}
