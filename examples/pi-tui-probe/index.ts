// pi-tui-probe: a standalone TUI capability probe, loaded by the pi CLI (and therefore by
// every Pi Web backend that runs one). It answers one question with evidence instead of
// opinion: which parts of pi's terminal UI survive the trip into a browser panel.
//
// Every case writes what it did and every raw key it receives to PROBE_LOG, so "the panel
// cannot be operated" splits into "no key arrived" (transport) vs "key arrived, component
// ignored it" (stub/contract).
//
// Run: /tui-probe            → a menu of every case (pick one with the arrow keys)
//      /tui-probe <case>     → that case directly
//      /tui-probe menu        → the menu, even though every name is also a case
// Also available as the tui_probe tool.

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

/** Every case, in menu order: the name is what `/tui-probe <name>` takes, the hint is what
 *  the menu and the argument completion show beside it. */
const CASES = [
  { name: "list", hint: "ANSI panel: arrow keys move a selection (no web card)" },
  { name: "claim-list", hint: "the same request also claimed as a web card (card wins, panel is the fallback)" },
  { name: "list-overlay", hint: "same panel, drawn as an overlay" },
  { name: "select", hint: "extension_ui.select dialog" },
  { name: "confirm", hint: "extension_ui.confirm dialog" },
  { name: "input", hint: "extension_ui.input dialog with a default value" },
  { name: "editor", hint: "extension_ui.editor multiline dialog" },
  { name: "widget", hint: "status line + widget + notify (one-way frames)" },
  { name: "info", hint: "what this host gives the extension (no UI)" },
] as const;

const CASE_NAMES: readonly string[] = CASES.map((c) => c.name);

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
    private readonly items: readonly { name: string; hint?: string }[],
    private readonly footer: string,
    private readonly theme: { fg?: (color: string, text: string) => string; bold?: (text: string) => string } | null,
    private readonly requestRender: () => void,
    private readonly done: (value: unknown) => void,
    /** Flipped by the case runner once the request settles (a card may answer it, never the panel). */
    private readonly state?: { settled: boolean },
  ) {}

  private paint(color: string, text: string): string {
    const fg = this.theme?.fg;
    return typeof fg === "function" ? fg.call(this.theme, color, text) : text;
  }

  /** The rows the filter keeps, in their original order: the selection moves inside this
   *  list, so Enter can only ever pick a row the person can see. */
  private visible(): { name: string; hint?: string; at: number }[] {
    const filter = this.typed.toLowerCase();
    const out: { name: string; hint?: string; at: number }[] = [];
    this.items.forEach((item, at) => {
      if (filter && !item.name.toLowerCase().includes(filter) && !(item.hint ?? "").toLowerCase().includes(filter)) return;
      out.push({ name: item.name, hint: item.hint, at });
    });
    return out;
  }

  render(width: number): string[] {
    const head = `${this.label} — ↑/↓ move, Enter pick, type to filter, Esc/q close`;
    const lines: string[] = [this.paint("accent", head), "-".repeat(Math.max(8, Math.min(width, head.length)))];
    const rows = this.visible();
    const shown = Math.max(0, Math.min(this.index, rows.length - 1));
    rows.forEach((item, at) => {
      const marked = at === shown ? ">" : " ";
      const line = `${marked} ${item.at + 1}. ${item.name}${item.hint ? `  ·  ${item.hint}` : ""}`;
      lines.push(at === shown ? this.paint("accent", line) : line);
    });
    if (rows.length === 0) lines.push(this.paint("dim", "no match — Backspace to widen"));
    lines.push(`typed: ${JSON.stringify(this.typed)}`);
    lines.push(this.paint("dim", this.footer));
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
    const rows = this.visible();
    if (rows.length === 0) {
      if (matchesKey(data, Key.backspace)) {
        this.typed = this.typed.slice(0, -1);
        this.requestRender();
      }
      return;
    }
    this.index = Math.min(this.index, rows.length - 1);
    if (matchesKey(data, Key.up)) {
      this.index = (this.index - 1 + rows.length) % rows.length;
      this.requestRender();
      return;
    }
    if (matchesKey(data, Key.down) || data === "\t") {
      this.index = (this.index + 1) % rows.length;
      this.requestRender();
      return;
    }
    if (matchesKey(data, Key.enter) || data === "\r" || data === "\n") {
      const picked = rows[this.index];
      this.closed = true;
      this.done({ picked: picked?.name, index: picked?.at, typed: this.typed });
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      this.typed = this.typed.slice(0, -1);
      this.index = 0;
      this.requestRender();
      return;
    }
    if (data.length === 1 && data >= " " && data !== "\x7f") {
      this.typed += data;
      this.index = 0;
      this.requestRender();
    }
  }

  dispose(): void {
    // A card answering the same request disposes this panel without a close of its own:
    // that is the designed path, not a lost panel, so the log says which one it was.
    if (this.closed) return;
    record({ event: this.state?.settled ? "dispose-after-answer" : "dispose-without-close", case: this.label });
  }
}

export default function tuiProbe(pi: ExtensionAPI) {
  // The card module this package ships, addressed from the extension's own root (ADR 0008):
  // registering it up front means a claim resolves even before the first frame, and
  // `claim-list` never falls back to "panel only" just because nothing knew the tool.
  const CARD_ENTRY = "./web/tui_probe.ts";
  try {
    pi.events.emit("pi-web/v1/tool-card", { tool: "tui_probe", entry: CARD_ENTRY });
  } catch {
    // A host without the claim host has no cards; the panel cases still work.
  }

  const custom = async (
    ctx: any,
    name: string,
    claim: { entry: string } | null,
    build: (tui: any, theme: any, done: (v: unknown) => void, state: { settled: boolean }) => Component,
    options?: unknown,
  ): Promise<unknown> => {
    // Shared with the component so a dispose can tell "the request was answered" (by this
    // panel, by a card, by Esc) from "the panel went away while still open".
    const state = { settled: false };
    try {
      return await ctx.ui.custom((tui: any, theme: any, _kb: unknown, done: (v: unknown) => void) => {
        record({ event: "custom-factory", case: name, tui: describeTui(tui), themeKeys: theme ? Object.keys(theme) : null });
        // A claim inside the factory's synchronous part is what names the request's web card
        // (ADR 0008). An `entry` claim resolves against the loaded extensions' roots, so it
        // works from a command too — `toolCallId` only works inside a running tool.
        if (claim) pi.events.emit("pi-web/v1/claim-ui", { entry: claim.entry, props: { case: name } });
        return build(tui, theme, done, state);
      }, options as never);
    } finally {
      state.settled = true;
    }
  };

  const pickCase = async (ctx: any): Promise<string | null> => {
    const picked = await custom(ctx, "menu", null, (tui, theme, done) =>
      new KeyList(
        "TUI probe",
        CASES.map((c) => ({ name: c.name, hint: c.hint })),
        "keys received are logged to PI_TUI_PROBE_LOG",
        theme,
        () => tui.requestRender(),
        done,
      ),
    );
    record({ event: "menu-result", value: picked });
    const name = (picked as { picked?: unknown } | undefined)?.picked;
    return typeof name === "string" && CASE_NAMES.includes(name) ? name : null;
  };

  /** Runs one case; `menu` and an empty name open the case picker first. */
  const run = async (requested: string, ctx: any): Promise<unknown> => {
    let name = requested.trim();
    if (!name || name === "menu") {
      const picked = await pickCase(ctx);
      if (!picked) return { cancelled: true };
      name = picked;
    }
    if (!CASE_NAMES.includes(name)) {
      return `unknown case "${name}" — try: ${CASE_NAMES.join(", ")}`;
    }
    record({
      event: "case-start",
      case: name,
      mode: ctx?.mode,
      cwd: ctx?.cwd,
      hasCustom: typeof ctx?.ui?.custom === "function",
      uiKeys: ctx?.ui ? Object.keys(ctx.ui).sort() : null,
    });

    switch (name) {
      case "list":
        return custom(ctx, name, null, (tui, theme, done, state) =>
          new KeyList("list", ["alpha", "beta", "gamma"].map((n) => ({ name: n })), "keys received are logged to PI_TUI_PROBE_LOG", theme, () => tui.requestRender(), done, state),
        );
      case "claim-list":
        return custom(ctx, name, { entry: CARD_ENTRY }, (tui, theme, done, state) =>
          new KeyList("claim-list", ["alpha", "beta", "gamma"].map((n) => ({ name: n })), "keys received are logged to PI_TUI_PROBE_LOG", theme, () => tui.requestRender(), done, state),
        );
      case "list-overlay":
        return custom(
          ctx,
          name,
          null,
          (tui, theme, done, state) =>
            new KeyList("list-overlay", ["alpha", "beta", "gamma"].map((n) => ({ name: n })), "keys received are logged to PI_TUI_PROBE_LOG", theme, () => tui.requestRender(), done, state),
          { overlay: true },
        );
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
        return {
          mode: ctx?.mode,
          env: { PI_RPC_UI_SOCKET: process.env.PI_RPC_UI_SOCKET ?? null },
          uiKeys: Object.keys(ctx?.ui ?? {}).sort(),
          cases: CASE_NAMES,
        };
      default:
        return `unknown case "${name}" — try: ${CASE_NAMES.join(", ")}`;
    }
  };

  pi.registerTool({
    name: "tui_probe",
    label: "TUI probe",
    description: `Exercise one terminal UI capability of the current host. Leave the case empty to pick from a menu. Cases: ${CASE_NAMES.join(", ")}.`,
    parameters: Type.Object({
      case: Type.Optional(Type.String({ description: `one of: ${CASE_NAMES.join(", ")} (empty = menu)` })),
    }),
    async execute(_toolCallId: string, params: { case?: string }, _signal: unknown, _onUpdate: unknown, ctx: unknown) {
      const name = String(params.case ?? "").trim();
      const value = await run(name, ctx);
      record({ event: "case-result", case: name || "menu", value });
      return { content: [{ type: "text", text: `${name || "menu"} → ${JSON.stringify(value)}` }], details: { value } };
    },
  });

  pi.registerCommand("tui-probe", {
    description: `Probe one terminal UI capability (no argument = pick from a menu): ${CASE_NAMES.join(", ")}`,
    // Without this the composer cannot suggest anything after "/tui-probe " — the host asks
    // the command for its completions and there was nothing to answer with.
    getArgumentCompletions: (prefix: string) => {
      const typed = prefix.trim().toLowerCase();
      const items = CASES.filter((c) => !typed || c.name.startsWith(typed))
        .map((c) => ({ value: c.name, label: c.name, description: c.hint }));
      return items.length > 0 ? items : null;
    },
    handler: async (args: string, ctx: any) => {
      const name = String(args ?? "").trim().split(/\s+/)[0] ?? "";
      const value = await run(name, ctx);
      record({ event: "case-result", case: name || "menu", value });
      if (value !== undefined && typeof ctx?.ui?.notify === "function") {
        ctx.ui.notify(`tui-probe ${name || "menu"}: ${JSON.stringify(value)}`, "info");
      }
    },
  });
}
