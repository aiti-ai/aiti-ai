/**
 * The /web panels as pi TUI components: the setup form (mode / target / address /
 * port / domain / scheme / browser / extra args, with a live command preview and
 * inline completion candidates) and the running-bridge panel (status + actions).
 *
 * Both are plain state machines over `render(width)` / `handleInput(data)` so the
 * tests can drive them without a terminal. They never touch pi itself: the bridge
 * entry passes callbacks for previewing a command, listing completions and acting
 * on the outcome.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, Key, matchesKey, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

export interface SetupValues {
  mode: "attach" | "takeover";
  target: "spawn" | "reuse";
  address: string;
  port: string;
  domain: string;
  scheme: "http" | "https";
  open: boolean;
  extra: string;
}

export type SetupOutcome =
  | { action: "start"; values: SetupValues }
  | { action: "save"; values: SetupValues }
  | { action: "reset"; values: SetupValues }
  | { action: "cancel" };

export interface ProbeState {
  /** First candidate that answered /api/ping. */
  reachable?: string;
  /** Every candidate that was checked (for the "nothing answered" line). */
  checked?: string[];
}

/** Text fields that can be edited inline (and therefore have completions). */
export type CompletionField = "address" | "port" | "domain" | "extra";

export interface SetupPanelOptions {
  initial: SetupValues;
  lang?: "zh" | "en";
  probe?: ProbeState;
  sessionLabel?: string;
  piVersion?: string;
  /** Install command for the fixed footer (npm or bun, per the caller's runtime); omit to hide the footer. */
  installCmd?: string;
  buildPreview(values: SetupValues): string;
  completions?(field: CompletionField, prefix: string): string[];
}

const FIELDS = ["mode", "target", "address", "port", "domain", "scheme", "open", "extra"] as const;
type FieldId = (typeof FIELDS)[number];
const FIELD_COUNT = FIELDS.length;
const LABEL_COL = 11;
const NARROW = 58;
const MAX_CANDIDATES = 5;
const TEXT_FIELDS = new Set<FieldId>(["address", "port", "domain", "extra"]);

/**
 * pi-web's own default port (bin/pi-web-options.js: --port > PORT > 30141). The /web
 * wizard falls back to the same value, so its defaults always match what a spawned
 * (or manually started) pi-web binds.
 */
export const DEFAULT_WEB_PORT = "30141";

const ZH = {
  title: "pi-web 桥",
  session: "会话",
  pi: "pi",
  probing: "探测",
  reachable: "可达",
  unreachable: "未发现可达实例",
  field_mode: "启动方式",
  field_target: "目标",
  field_address: "地址",
  field_port: "端口",
  field_domain: "域名",
  field_scheme: "协议",
  field_open: "浏览器",
  field_extra: "附加参数",
  modeAttach: "attach",
  modeTakeover: "takeover",
  targetSpawn: "新起",
  targetReuse: "复用",
  openYes: "打开",
  openNo: "不打开",
  takeoverTarget: "(takeover 下不适用)",
  portHint: "直接输入 · Tab 候选",
  domainHint: "(空 = 不用公网域名)",
  schemeHint: "(仅填域名时生效)",
  preview: "将执行：",
  hint: "↑/↓ 选行（文本行直接输入） · ←/→ 切换 · Tab 候选 · Enter 启动 · Esc 取消 · 枚举行：s 保存 / r 重置",
  installLine: (cmd: string) => `未装 pi-web？${cmd} · 连已有实例（含远程）：--base <url> · 文档：https://aiti.pw`,
  addressWarning: (address: string) => `⚠ ${address} 不可达（2 秒超时）`,
  runningTitle: "pi-web 桥 · 运行中",
  url: "URL",
  socket: "Socket",
  pages: "页面",
  pagesValue: (n: number) => `${n} 个已连接`,
  queue: "队列",
  idle: "空闲",
  act_open: "打开浏览器",
  act_showUrl: "显示 URL（放进编辑器便于复制）",
  act_details: "查看详情",
  act_disconnect: "断开全部页面",
  act_stop: "停止桥",
  act_close: "关闭",
  runningHint: "↑/↓ 选择 · Enter 执行 · Esc 关闭",
};

const EN: typeof ZH = {
  title: "pi-web bridge",
  session: "Session",
  pi: "pi",
  probing: "Probe",
  reachable: "reachable",
  unreachable: "no reachable instance",
  field_mode: "Mode",
  field_target: "Target",
  field_address: "Address",
  field_port: "Port",
  field_domain: "Domain",
  field_scheme: "Scheme",
  field_open: "Browser",
  field_extra: "Extra args",
  modeAttach: "attach",
  modeTakeover: "takeover",
  targetSpawn: "spawn",
  targetReuse: "reuse",
  openYes: "open",
  openNo: "don't open",
  takeoverTarget: "(n/a in takeover)",
  portHint: "type inline · Tab candidates",
  domainHint: "(empty = no public domain)",
  schemeHint: "(only used with a domain)",
  preview: "Command: ",
  hint: "↑/↓ rows (text rows type inline) · ←/→ change · Tab candidates · Enter start · Esc cancel · enum rows: s save / r reset",
  installLine: (cmd: string) => `No pi-web here? ${cmd} · use an existing instance (incl. remote): --base <url> · docs: https://aiti.pw`,
  addressWarning: (address: string) => `⚠ ${address} unreachable (2s timeout)`,
  runningTitle: "pi-web bridge · running",
  url: "URL",
  socket: "Socket",
  pages: "Pages",
  pagesValue: (n: number) => `${n} attached`,
  queue: "Queue",
  idle: "Idle",
  act_open: "Open browser",
  act_showUrl: "Show URL (put it in the editor to copy)",
  act_details: "Show details",
  act_disconnect: "Disconnect all pages",
  act_stop: "Stop bridge",
  act_close: "Close",
  runningHint: "↑/↓ select · Enter run · Esc close",
};

function padTo(text: string, width: number): string {
  const w = visibleWidth(text);
  if (w >= width) return truncateToWidth(text, width, "");
  return text + " ".repeat(width - w);
}

export class SetupPanel implements Component {
  private values: SetupValues;
  private focus = 0;
  private completionItems: string[] = [];
  private completionIndex = -1;
  private readonly t: typeof ZH;
  private readonly theme: Theme;
  private readonly opts: SetupPanelOptions;
  private readonly finish: (outcome: SetupOutcome) => void;

  constructor(
    theme: Theme,
    opts: SetupPanelOptions,
    finish: (outcome: SetupOutcome) => void,
  ) {
    this.theme = theme;
    this.opts = opts;
    this.finish = finish;
    this.values = { ...opts.initial };
    this.t = (opts.lang ?? "zh") === "en" ? EN : ZH;
  }

  /** The values as currently shown: a focused text row types straight into them. */
  private current(): SetupValues {
    return { ...this.values };
  }

  private get focusedField(): CompletionField {
    return FIELDS[this.focus] as CompletionField;
  }

  /** True when the focused row is a text field: keys land in the value as typing. */
  private get typing(): boolean {
    return TEXT_FIELDS.has(FIELDS[this.focus]);
  }

  /** The panel caches nothing: every render reads the current state. */
  invalidate(): void {}

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.finish({ action: "cancel" });
      return;
    }
    // A focused text row is typing: k/j/h/l are characters there (domains and flags
    // contain them). The arrow keys stay navigation on every row.
    const nav = !this.typing;
    if (matchesKey(data, Key.up) || (nav && data === "k")) {
      this.move(-1);
      return;
    }
    if (matchesKey(data, Key.down) || (nav && data === "j")) {
      this.move(1);
      return;
    }
    if (matchesKey(data, Key.left) || matchesKey(data, Key.right) || (nav && (data === "h" || data === "l"))) {
      this.cycle();
      return;
    }
    if (matchesKey(data, Key.enter)) {
      // Enter always starts — from any row, mid-typing included. There is no dedicated
      // start row to move to and no separate confirm step for the text you typed.
      this.finish({ action: "start", values: this.current() });
      return;
    }
    if (matchesKey(data, Key.tab)) {
      this.cycleCompletions();
      return;
    }
    if (matchesKey(data, Key.backspace)) {
      if (this.typing) this.setFocusedValue(this.focusedValue.slice(0, -1));
      return;
    }
    // Save/reset are shortcuts on enum rows only: a focused text row must accept
    // "s" and "r" as characters (domains and flags contain both).
    if (!this.typing && data === "s") {
      this.finish({ action: "save", values: this.current() });
      return;
    }
    if (!this.typing && data === "r") {
      this.finish({ action: "reset", values: this.current() });
      return;
    }
    // Printable input only: keys are matched above, escape sequences and control
    // bytes never enter the value (pasted text keeps its visible characters).
    const text = data
      .replace(/\x1b\[[0-9;]*[A-Za-z]/g, "")
      .replace(/\x1b./g, "")
      .replace(/[\x00-\x1f\x7f]/g, "");
    if (text) {
      if (this.typing) this.setFocusedValue(this.focusedValue + text);
      return;
    }
  }

  private move(delta: number): void {
    this.focus = (this.focus + delta + FIELD_COUNT) % FIELD_COUNT;
    // Focusing a text row IS typing: its candidates are live from the moment the
    // cursor lands there (refreshCompletions clears them again on enum rows).
    this.refreshCompletions();
  }

  private get focusedValue(): string {
    return this.values[this.focusedField];
  }

  private setFocusedValue(value: string): void {
    this.values[this.focusedField] = value;
    this.refreshCompletions();
  }

  private refreshCompletions(): void {
    if (!this.typing) {
      this.completionItems = [];
      this.completionIndex = -1;
      return;
    }
    this.completionItems = (this.opts.completions?.(this.focusedField, this.focusedValue) ?? []).slice(0, 8);
    this.completionIndex = -1;
  }

  private cycleCompletions(): void {
    if (!this.typing) return;
    // The candidate list is captured when the row is focused / typed into and then
    // cycled as-is: re-filtering after each pick would shrink the list to the chosen
    // prefix and Tab would stop moving (it would always re-pick the first item).
    if (this.completionItems.length === 0) {
      this.completionItems = (this.opts.completions?.(this.focusedField, this.focusedValue) ?? []).slice(0, 8);
    }
    if (this.completionItems.length === 0) return;
    this.completionIndex = (this.completionIndex + 1) % this.completionItems.length;
    this.values[this.focusedField] = this.completionItems[this.completionIndex];
  }

  private cycle(): void {
    const field: FieldId | undefined = FIELDS[this.focus];
    if (!field) return;
    switch (field) {
      case "mode":
        this.values.mode = this.values.mode === "attach" ? "takeover" : "attach";
        break;
      case "target":
        this.values.target = this.values.target === "spawn" ? "reuse" : "spawn";
        break;
      case "scheme":
        this.values.scheme = this.values.scheme === "http" ? "https" : "http";
        break;
      case "open":
        this.values.open = !this.values.open;
        break;
      default: {
        // ←/→ on a text row walks the FULL candidate list (empty prefix): cycling
        // from "30141" must reach "3000", not bounce inside a prefix-filtered [30141].
        // Tab keeps the prefix-filtered list (see cycleCompletions).
        const text = field as CompletionField;
        const items = (this.opts.completions?.(text, "") ?? []).slice(0, 8);
        if (items.length === 0) break;
        const at = items.indexOf(this.values[text]);
        this.values[text] = items[(at + 1) % items.length];
        this.completionItems = [];
        this.completionIndex = -1;
        break;
      }
    }
  }

  render(width: number): string[] {
    const total = Math.max(40, Math.min(width - 2, 80));
    const inner = total - 4;
    const rows: string[] = [];
    const push = (content: string, focused = false): void => {
      const padded = padTo(content, inner);
      const body = focused ? this.theme.bg("selectedBg", padded) : padded;
      rows.push(this.theme.fg("border", "│") + " " + body + " " + this.theme.fg("border", "│"));
    };
    const blank = (): void => push("");

    const title = ` ${this.t.title} `;
    rows.push(this.theme.fg("borderAccent", "┌─" + title + "─".repeat(Math.max(0, total - visibleWidth(title) - 3)) + "┐"));

    // Header: session on the left, probe result on the right (or below when narrow).
    const left = [this.t.session, this.opts.sessionLabel ?? "?"].filter(Boolean).join(" ");
    const right = this.probeLine();
    if (inner >= NARROW && right) {
      const gap = Math.max(1, inner - visibleWidth(left) - visibleWidth(right));
      push(this.theme.fg("muted", left) + " ".repeat(gap) + right);
    } else {
      push(this.theme.fg("muted", left));
      if (right) push(right);
    }
    blank();

    for (let i = 0; i < FIELD_COUNT; i++) {
      const field = FIELDS[i];
      for (const line of this.fieldLines(field, inner)) push(line, this.focus === i);
      if (this.focus === i && TEXT_FIELDS.has(field)) {
        for (const line of this.candidateLines()) push(line);
      }
    }
    blank();

    // Live preview of the command the current values produce.
    const preview = this.opts.buildPreview(this.current());
    for (const line of wrapTextWithAnsi(this.t.preview + preview, inner)) {
      push(this.theme.fg("muted", line));
    }
    blank();

    // Key hints: Enter starts from any row; there is no dedicated start row to move to.
    const hint = this.t.hint;
    for (const line of wrapTextWithAnsi(hint, inner)) push(this.theme.fg("muted", line));

    // Fixed install footer, always the last content line inside the box: how to get a
    // pi-web on this machine (npm or bun, chosen by the caller's runtime), the flag for
    // reusing an existing instance (the remote case spawns nothing), and the docs site.
    if (this.opts.installCmd) {
      blank();
      for (const line of wrapTextWithAnsi(this.t.installLine(this.opts.installCmd), inner)) {
        push(this.theme.fg("muted", line));
      }
    }

    rows.push(this.theme.fg("borderAccent", "└" + "─".repeat(total - 2) + "┘"));
    return rows;
  }

  private probeLine(): string {
    const probe = this.opts.probe;
    if (!probe) return "";
    if (probe.reachable) {
      return this.theme.fg("muted", this.t.probing + ": ") + this.theme.fg("success", probe.reachable + " ●");
    }
    if (probe.checked && probe.checked.length > 0) {
      return this.theme.fg("muted", this.t.probing + ": ") + this.theme.fg("warning", this.t.unreachable);
    }
    return "";
  }

  /** Completion candidates under the field being edited (Tab cycles them). */
  private candidateLines(): string[] {
    if (this.completionItems.length === 0) return [];
    return this.completionItems.slice(0, MAX_CANDIDATES).map((item, index) => {
      const text = (index === this.completionIndex ? "❯ " : "  ") + item;
      return index === this.completionIndex ? this.theme.fg("accent", text) : this.theme.fg("muted", text);
    });
  }

  private fieldLines(field: FieldId, inner: number): string[] {
    const label = padTo(this.theme.fg("muted", this.t[`field_${field}`]), LABEL_COL);
    const value = this.fieldValue(field);
    if (inner < NARROW) {
      const wrapped = wrapTextWithAnsi(value, Math.max(10, inner - 2));
      return [`${label}`, ...wrapped.map((line) => "  " + line)];
    }
    const lines = wrapTextWithAnsi(value, Math.max(10, inner - LABEL_COL));
    return lines.map((line, index) => (index === 0 ? label + line : " ".repeat(LABEL_COL) + line));
  }

  private fieldValue(field: FieldId): string {
    const muted = (text: string): string => this.theme.fg("muted", text);
    const acc = (text: string): string => this.theme.fg("accent", text);
    switch (field) {
      case "mode":
        return `${acc("◂")} ${this.values.mode === "takeover" ? this.t.modeTakeover : this.t.modeAttach} ${acc("▸")}  ${muted(`${this.t.modeAttach} · ${this.t.modeTakeover}`)}`;
      case "target":
        return `${acc("◂")} ${this.values.target === "reuse" ? this.t.targetReuse : this.t.targetSpawn} ${acc("▸")}  ${muted(this.values.mode === "takeover" ? this.t.takeoverTarget : `${this.t.targetSpawn} · ${this.t.targetReuse}`)}`;
      case "scheme":
        return `${acc("◂")} ${this.values.scheme} ${acc("▸")}  ${muted("http · https" + (this.values.domain ? "" : ` ${this.t.schemeHint}`))}`;
      case "open":
        return `${acc("◂")} ${this.values.open ? this.t.openYes : this.t.openNo} ${acc("▸")}  ${muted(`${this.t.openYes} · ${this.t.openNo}`)}`;
      case "address": {
        const focused = this.focus === FIELDS.indexOf("address");
        const shown = focused ? this.values.address + "▏" : this.values.address || muted("(empty)");
        const probed = (this.opts.probe?.checked?.length ?? 0) > 0;
        const warn = !focused && this.values.target === "reuse" && this.values.address && probed && this.opts.probe?.reachable !== this.values.address
          ? "\n" + this.theme.fg("warning", this.t.addressWarning(this.values.address))
          : "";
        return shown + warn;
      }
      case "port": {
        const focused = this.focus === FIELDS.indexOf("port");
        return `${acc("◂")} ${focused ? this.values.port + "▏" : this.values.port || DEFAULT_WEB_PORT} ${acc("▸")}  ${muted(this.t.portHint)}`;
      }
      case "domain": {
        const focused = this.focus === FIELDS.indexOf("domain");
        return focused ? this.values.domain + "▏" : this.values.domain || muted(this.t.domainHint);
      }
      case "extra": {
        const focused = this.focus === FIELDS.indexOf("extra");
        return focused ? this.values.extra + "▏" : this.values.extra || muted("(none)");
      }
      default:
        return "";
    }
  }
}

export type RunningAction = "open" | "show-url" | "details" | "disconnect" | "stop" | "close";

export interface RunningInfo {
  url: string;
  socket: string;
  pages: number;
  queue: string;
  idle: string;
}

export interface RunningPanelOptions {
  info: RunningInfo;
  lang?: "zh" | "en";
}

const RUNNING_ACTIONS: RunningAction[] = ["open", "show-url", "details", "disconnect", "stop", "close"];

export class RunningPanel implements Component {
  private index = 0;
  private readonly t: typeof ZH;
  private readonly theme: Theme;
  private readonly opts: RunningPanelOptions;
  private readonly finish: (action: RunningAction) => void;

  constructor(
    theme: Theme,
    opts: RunningPanelOptions,
    finish: (action: RunningAction) => void,
  ) {
    this.theme = theme;
    this.opts = opts;
    this.finish = finish;
    this.t = (opts.lang ?? "zh") === "en" ? EN : ZH;
  }

  /** The panel caches nothing: every render reads the current state. */
  invalidate(): void {}

  handleInput(data: string): void {
    if (matchesKey(data, Key.escape)) {
      this.finish("close");
      return;
    }
    if (matchesKey(data, Key.up) || data === "k") {
      this.index = (this.index + RUNNING_ACTIONS.length - 1) % RUNNING_ACTIONS.length;
      return;
    }
    if (matchesKey(data, Key.down) || data === "j") {
      this.index = (this.index + 1) % RUNNING_ACTIONS.length;
      return;
    }
    if (matchesKey(data, Key.enter)) this.finish(RUNNING_ACTIONS[this.index]);
  }

  render(width: number): string[] {
    const total = Math.max(40, Math.min(width - 2, 80));
    const inner = total - 4;
    const rows: string[] = [];
    const push = (content: string, focused = false): void => {
      const padded = padTo(content, inner);
      const body = focused ? this.theme.bg("selectedBg", padded) : padded;
      rows.push(this.theme.fg("border", "│") + " " + body + " " + this.theme.fg("border", "│"));
    };
    const info = this.opts.info;
    const title = ` ${this.t.runningTitle} `;
    rows.push(this.theme.fg("borderAccent", "┌─" + title + "─".repeat(Math.max(0, total - visibleWidth(title) - 3)) + "┐"));
    const entry = (label: string, value: string): void => {
      const head = padTo(this.theme.fg("muted", label), 8);
      for (const line of wrapTextWithAnsi(value, Math.max(10, inner - 8))) {
        push(head + line);
      }
    };
    entry(this.t.url, info.url);
    entry(this.t.socket, info.socket);
    entry(this.t.pages, this.t.pagesValue(info.pages));
    entry(this.t.queue, info.queue);
    entry(this.t.idle, info.idle);
    push("");
    RUNNING_ACTIONS.forEach((action, index) => {
      const label = this.t[`act_${action === "show-url" ? "showUrl" : action}` as keyof typeof ZH] as string;
      push((index === this.index ? "❯ " : "  ") + label, index === this.index);
    });
    push("");
    push(this.theme.fg("muted", this.t.runningHint));
    rows.push(this.theme.fg("borderAccent", "└" + "─".repeat(total - 2) + "┘"));
    return rows;
  }
}
