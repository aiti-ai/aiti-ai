/**
 * ai-escalate · hand a failed update step to the AI.
 *
 * Failure lines in the panel carry an "@ AI" button: it builds a self-contained report (what
 * ran, what it was trying to do, what came back, and the commands that would move forward) and
 * appends it to the composer **draft** — never replaces a half-typed message, never sends. The
 * user reviews and presses Send.
 *
 * Composer access follows the host contract (`pi-web.composer` is a capability query:
 * `get("setInputValue" | "focusComposer" | "textareaRef")`), the same pipeline aiti-folder's git
 * dialogs use. Pure text builders live here so they stay unit-testable without a DOM.
 */

export type EscalateLang = "zh" | "en";

/** Map a host locale string to the report language (zh-* → zh, everything else → en). */
export function escalateLang(locale: string | null | undefined): EscalateLang {
  return /^zh/i.test(String(locale || "")) ? "zh" : "en";
}

/** Append policy shared with the other composer writers: keep the draft, start on a new line. */
export function appendToComposer(prev: string | null | undefined, text: string): string {
  const base = typeof prev === "string" ? prev : "";
  return base.trim() ? `${base.trimEnd()}\n${text}` : text;
}

export interface UpdateFailureReport {
  /** Upgrade target (version or ref) the step was working towards. */
  target: string;
  /** Install channel + install dir, so the reader knows which code path failed. */
  channel: string;
  installDir: string;
  /** The exact command line that ran (the prefetch/commit argv, when known). */
  command: string;
  /** What the step was trying to achieve — one line, human wording. */
  intent: string;
  /** Commands that would move forward from here (shown verbatim to the user and the AI). */
  nextCommands: string[];
  /** Error text as the CLI/assistant reported it. */
  error: string;
  /** Tail of the run log (bounded by the caller) — the AI needs the failing lines. */
  logTail?: string;
}

/** Report for a failed prefetch / commit / rollback on the updater panel. */
export function buildUpdateFailureText(r: UpdateFailureReport, lang: EscalateLang): string {
  const commands = r.nextCommands.filter((c) => c && c.trim());
  if (lang === "zh") {
    return [
      "pi-web 升级失败，请帮我排查并给出修复步骤。",
      "",
      `目标：${r.target || "?"}`,
      `渠道：${r.channel || "?"}（安装目录：${r.installDir || "?"}）`,
      `意图：${r.intent || "?"}`,
      `已执行：${r.command || "(未记录命令行)"}`,
      "",
      "错误：",
      r.error || "(无错误文本)",
      ...(r.logTail ? ["", "日志尾部：", r.logTail] : []),
      "",
      commands.length ? `后续可执行：\n${commands.map((c) => `- ${c}`).join("\n")}` : "",
      "",
      "请说明失败原因，判断是环境问题还是升级逻辑问题；需要我执行的命令请逐条列出（不要自行执行）。",
    ].filter((line) => line !== "").join("\n");
  }
  return [
    "The pi-web upgrade failed — please investigate and give me the fix steps.",
    "",
    `Target: ${r.target || "?"}`,
    `Channel: ${r.channel || "?"} (install dir: ${r.installDir || "?"})`,
    `Intent: ${r.intent || "?"}`,
    `Ran: ${r.command || "(command line not recorded)"}`,
    "",
    "Error:",
    r.error || "(no error text)",
    ...(r.logTail ? ["", "Log tail:", r.logTail] : []),
    "",
    commands.length ? `Next commands:\n${commands.map((c) => `- ${c}`).join("\n")}` : "",
    "",
    "Explain the cause, judge whether it is environmental or an upgrade-logic bug, and list any commands I should run (do not run them yourself).",
  ].filter((line) => line !== "").join("\n");
}

/** Keep the log tail short enough to stay readable in the composer. */
export function tailLines(lines: readonly string[] | null | undefined, count = 12): string {
  const list = Array.isArray(lines) ? lines.filter((line) => String(line || "").trim()) : [];
  return list.slice(-Math.max(1, count)).map((line) => String(line)).join("\n");
}

/**
 * Append the report to the composer draft. Returns false when the host has no composer service
 * in this window (the caller shows its fallback hint). Never sends anything.
 */
export function handoffToComposer(text: string, getService: (key: string) => unknown): boolean {
  if (!text) return false;
  try {
    const composer = getService("pi-web.composer") as { get?: (name: string) => unknown } | undefined;
    const setInputValue = composer?.get?.("setInputValue") as ((v: string) => void) | undefined;
    if (typeof setInputValue !== "function") return false;
    const focusComposer = composer?.get?.("focusComposer") as (() => void) | undefined;
    // textareaRef mirrors the controlled value, so this reads the latest draft even though
    // setInputValue is the only writer we touch.
    const ta = (composer?.get?.("textareaRef") as { current?: HTMLTextAreaElement | null } | undefined)?.current;
    setInputValue(appendToComposer(ta?.value, text));
    focusComposer?.();
    return true;
  } catch {
    return false;
  }
}