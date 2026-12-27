/**
 * ai-escalate · hand a failed git operation to the AI.
 *
 * Failure bars in the git dialogs carry an "@ AI" button: it builds a self-contained report
 * (what ran, on which repo/branch, what came back) and appends it to the composer **draft** —
 * never replaces a half-typed message, never sends. The user reviews and presses Send.
 *
 * Composer access follows the host contract (`pi-web.composer` is a capability query:
 * `get("setInputValue" | "focusComposer" | "textareaRef")`), same pipeline as
 * aiti-quickstart's ExamplesWidget and session-manager's insertSessionReference.
 * Pure text builders live here so they stay unit-testable without a DOM.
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

export interface SyncFailureReport {
  repo: string;
  branch: string;
  upstream: string;
  /** Commits each direction had when the run started (0 = none). */
  ahead: number;
  behind: number;
  /** The exact command sequence the host attempted (e.g. "git pull --rebase --autostash && git push"). */
  action: string;
  error: string;
}

export interface PlanFailureReport {
  repo: string;
  baseHead: string;
  /** Groups committed before the failure; failedGroup is 1-based display order. */
  completed: number;
  failedGroup: number | null;
  error: string;
}

/** Report for a failed (or stopped) push/pull/sync — pull-first runs say so explicitly. */
export function buildSyncFailureText(r: SyncFailureReport, lang: EscalateLang): string {
  const action = r.action || "git pull && git push";
  if (lang === "zh") {
    return [
      "同步失败，请帮我排查并修复。",
      "",
      `仓库：${r.repo}`,
      `分支：${r.branch || "?"} → ${r.upstream || "?"}`,
      `待拉取：${r.behind} 个提交；待推送：${r.ahead} 个提交`,
      `已执行：${action}`,
      "",
      "错误：",
      r.error,
      "",
      "请说明失败原因（例如 rebase 冲突、工作区改动冲突），给出修复步骤；需要我执行的命令请直接列出。",
    ].join("\n");
  }
  return [
    "Sync failed — please investigate and fix it.",
    "",
    `Repo: ${r.repo}`,
    `Branch: ${r.branch || "?"} → ${r.upstream || "?"}`,
    `To pull: ${r.behind} remote commit(s); to push: ${r.ahead} local commit(s)`,
    `Attempted: ${action}`,
    "",
    "Error:",
    r.error,
    "",
    "Explain the cause (e.g. an unresolved rebase or a dirty-worktree conflict), give the fix steps, and list any commands I should run.",
  ].join("\n");
}

/** Report for a failed remote-management action (add / edit / remove / fetch). */
export interface GitOpsFailureReport {
  repo: string;
  action: string;
  remote?: string;
  branch?: string;
  error: string;
}

export function buildGitOpsFailureText(r: GitOpsFailureReport, lang: EscalateLang): string {
  if (lang === "zh") {
    return [
      "Git 操作失败，请帮我排查并修复。",
      "",
      `仓库：${r.repo}`,
      `已执行：${r.action}`,
      ...(r.remote ? [`Remote：${r.remote}${r.branch ? " · 分支：" + r.branch : ""}`] : []),
      "",
      "错误：",
      r.error,
      "",
      "请说明失败原因并给出修复步骤；需要我执行的命令请直接列出。",
    ].join("\n");
  }
  return [
    "A git operation failed — please investigate and fix it.",
    "",
    `Repo: ${r.repo}`,
    `Attempted: ${r.action}`,
    ...(r.remote ? [`Remote: ${r.remote}${r.branch ? " · branch: " + r.branch : ""}`] : []),
    "",
    "Error:",
    r.error,
    "",
    "Explain the cause, give the fix steps, and list any commands I should run.",
  ].join("\n");
}

/** Report for the grouped-commit plan stopping mid-way. */
export function buildPlanFailureText(r: PlanFailureReport, lang: EscalateLang): string {
  const failed = r.failedGroup == null ? "?" : String(r.failedGroup + 1);
  if (lang === "zh") {
    return [
      "分组提交计划中途失败，请帮我排查并修复。",
      "",
      `仓库：${r.repo}`,
      `起点 HEAD：${r.baseHead || "?"}`,
      `已提交：${r.completed} 组；卡在第 ${failed} 组`,
      "",
      "错误：",
      r.error,
      "",
      "请判断原因并给出修复步骤（未完成的分组是否需要回滚、如何继续）；需要我执行的命令请直接列出。",
    ].join("\n");
  }
  return [
    "The grouped-commit plan stopped part-way — please investigate and fix it.",
    "",
    `Repo: ${r.repo}`,
    `Base HEAD: ${r.baseHead || "?"}`,
    `Committed: ${r.completed} group(s); stuck at group ${failed}`,
    "",
    "Error:",
    r.error,
    "",
    "Explain the cause and give the fix steps (whether the remaining groups should be rolled back, how to continue); list any commands I should run.",
  ].join("\n");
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
    // textareaRef mirrors the controlled value (ChatInput's [value] DOM sync), so this reads the
    // latest draft even though setInputValue is the only writer we touch.
    const ta = (composer?.get?.("textareaRef") as { current?: HTMLTextAreaElement | null } | undefined)?.current;
    setInputValue(appendToComposer(ta?.value, text));
    focusComposer?.();
    return true;
  } catch {
    return false;
  }
}