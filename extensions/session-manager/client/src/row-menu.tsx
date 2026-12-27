/**
 * row-menu —— 会话行「⋮」菜单共享件（All Sessions 面板 / SidebarDock 左栏行两面同源）。
 *
 * 抽取自 sessions-panel（2026-09-09）：模块级状态 + 常驻宿主模式（同 tag-popover /
 * confirm-dialog——RowMenuHost 挂 dialogs slot 全局一次，行 hover 卸载/面板关闭不断）。
 * 触发面两处：面板 RowMenu 组件、dock 行内 openRowMenu(items, el) 直调。
 *
 * buildLivePiRowMenuItems：活动 pi 会话全量菜单项（重命名/生成名字/移动到…/相关文档/
 * 时间线）——All Sessions 与 dock 默认同一份菜单，内容一致性由本函数唯一保证。
 *  - 生成名字：面板沿用自身 rowBusy 记账（opts.runAutoName 覆写）；dock 走模块级
 *    runAutoNameSession（自带 busy 防重入 + 失败 alert + refreshSessions）。
 *  - 移动到…：模块级 showMoveDialog（move-dialog.tsx 常驻宿主），两面同一弹窗。
 *  - 时间线：aiti-git-trace-open 公开通道（与顶栏行 ⎇ / FileViewer / aiti-git-review 同款；
 *    trace 未装/未启用时事件无人消费，静默无害）。菜单展开面低频 → 长显不接 feature。
 */
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { KeyboardEvent as ReactKeyboardEvent, ReactNode } from "react";
import { copyText } from "@aiti-ai/ext-shared/clipboard";
import { t, apiUrl, getCtx, getExtService } from "./host-shim";
import { ensureReadability, sessionTitle, SIc } from "./helpers";
import { refreshSessions, applySessionNameLocal } from "./store";
import { showRelatedDocs } from "./related-docs";
import { openExportDialog } from "./export-dialog";
import { showToast } from "./toast";
import { isTuiOwnedAutoNameError } from "./session-owner.pure";
import { sessionReferenceToken } from "./sidebar/session-ref.ts";

/** Topic-item icon → menu ReactNode: "{ svg }" (inner markup of a 24×24 line
 *  icon, the same form manifest declarative icons use) renders as a 13px
 *  currentColor icon; plain strings pass through; missing → the legacy ↗
 *  placeholder (e.g. aiti-msg-share registers its share-2 glyph). */
function extTopicIcon(icon: string | { svg: string } | undefined): ReactNode {
  if (icon && typeof icon === "object" && typeof icon.svg === "string") {
    return (
      <svg
        width={13}
        height={13}
        viewBox="0 0 24 24"
        fill="none"
        stroke="currentColor"
        strokeWidth={1.7}
        strokeLinecap="round"
        strokeLinejoin="round"
        aria-hidden="true"
        dangerouslySetInnerHTML={{ __html: icon.svg }}
      />
    );
  }
  return typeof icon === "string" ? icon : "↗"; // the {svg} form returned above
}

export type MenuItem = {
  key: string;
  icon: ReactNode;
  label: string;
  danger?: boolean;
  disabled?: boolean;
  onClick: () => void;
} | { key: string; sep: true };

/** Group boundary for the row menu (rendered as a thin divider, skipped by keyboard walk). */
export const MENU_SEP: MenuItem = { key: "sep", sep: true };

const rowMenuState = {
  open: null as null | {
    items: MenuItem[];
    rect: { top: number; bottom: number; right: number };
    /** The ⋮ that opened it: focus goes back here when the menu closes by keyboard. */
    trigger: HTMLElement | null;
    /** Its row (the ⋮ may unmount while the menu holds the focus, e.g. a hover-only row action). */
    row: HTMLElement | null;
  },
  subs: new Set<() => void>(),
};
/** Whether the shared row menu is open (capture-phase Esc handlers must yield to it). */
export function isRowMenuOpen(): boolean {
  return rowMenuState.open !== null;
}

/** Close the menu; `restoreFocus` hands the focus back to the ⋮ that opened it. */
export function closeRowMenu(restoreFocus = false) {
  const { trigger = null, row = null } = rowMenuState.open ?? {};
  rowMenuState.open = null;
  for (const l of rowMenuState.subs) l();
  if (!restoreFocus) return;
  // The menu's item held the focus; React removes that node on the next commit,
  // and whatever the host does with Esc runs around it too. Restore the focus
  // now and once more after the commit. The ⋮ is preferred, but a row that
  // shows its actions on hover/focus unmounts them while the menu has the
  // focus: the row itself then takes it, and its actions come back with it.
  const restore = () => {
    // A menu item may have opened an inline editor (rename) that focuses itself on mount.
    // The deferred restore runs after that commit; stealing the focus back blurs the new
    // input, whose onBlur commits the seeded value at once — "rename" then instantly
    // renames to the default. Leave focus where the item put it.
    const active = document.activeElement as HTMLElement | null;
    if (active && active !== document.body
      && (active.tagName === "INPUT" || active.tagName === "TEXTAREA" || active.isContentEditable)) return;
    const target = trigger?.isConnected ? trigger : row?.isConnected ? row : null;
    if (!target) return;
    try { target.focus({ preventScroll: true }); } catch { /* element gone with its list */ }
  };
  restore();
  window.setTimeout(restore, 0);
}

/** 触发「⋮」菜单（面板 RowMenu 组件与 dock 行内按钮共用的打开口）。
 *  rect 取触发按钮视口坐标（top/bottom/right），宿主按它钳位/上翻定位。
 *  触发元素可能是 null（如 React 合成事件在异步回调里 currentTarget 已置空）——
 *  无锚点则直接返回，不抛异常。调用面务必在同步代码里捕获元素再传入。 */
export function openRowMenu(items: MenuItem[], trigger: HTMLElement | null, point?: { x: number; y: number }) {
  if (!trigger) return;
  const r = trigger.getBoundingClientRect();
  rowMenuState.open = {
    items,
    // Right-click anchors at the pointer; the ⋮ keeps its button-rect anchoring.
    rect: point ? { top: point.y, bottom: point.y, right: point.x } : { top: r.top, bottom: r.bottom, right: r.right },
    trigger,
    row: trigger.closest<HTMLElement>("[data-sm-session-row]"),
  };
  for (const l of rowMenuState.subs) l();
}

/**
 * "Start detached" → ask the core to reopen an IDLE session as a detached one: the
 * agent process is then hosted by a wrapper (agent-starter) that outlives pi-web,
 * so its next turn survives a restart / extension reload and the session is
 * reattached on the following open.
 *
 * Detach is fixed at spawn time (no fd handover), so it only applies to cold
 * sessions; a running session answers `already` and the UI says so. Which backend
 * serves the session is the core's decision (session agent family + the provider's
 * `detachable` opt-in) — this extension never hardcodes a backend name, and a host
 * without a runner answers 409 with the reason.
 */
export async function reopenDetached(sessionId: string): Promise<void> {
  try {
    const r = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/detach`), { method: "POST" });
    const d = await r.json().catch(() => null) as
      | { ok?: boolean; already?: boolean; detached?: boolean; runner?: string; error?: string; reason?: string }
      | null;
    // 404 = an older host without the endpoint: say so instead of a raw status.
    if (r.status === 404 && !d?.error) throw new Error(t("sm.detachUnsupported") ?? "此 pi-web 版本未提供跨重启托管（需升级/重新构建宿主）");
    if (!r.ok) throw new Error(d?.reason || d?.error || `HTTP ${r.status}`);
    if (d?.already) {
      showToast(t("sm.detachAlready") ?? "该会话已在运行：启动方式只能在启动时定型，请先结束它再重试。", { tone: "info" });
      return;
    }
    showToast(
      `${t("sm.detachDone") ?? "已启动（agent 将跨重启存活）"}${d?.runner ? ` · ${d.runner}` : ""}`,
      { tone: "success" },
    );
    void refreshSessions({ force: true }); // detach/inprocess done → bypass throttle
  } catch (e) {
    showToast(`${t("sm.detachFailed") ?? "跨重启启动失败"}：${e instanceof Error ? e.message : String(e)}`, { tone: "error" });
  }
}

/**
 * "Start in process" → convert a previously detached (survive-restart) session
 * back to the plain in-process hosting: clears the preference marker and starts
 * the local RPC child right away. Pi sessions only; shown in the row menu only
 * on cold sessions that carry the marker.
 */
export async function startInProcess(sessionId: string): Promise<void> {
  try {
    const r = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/attach`), { method: "POST" });
    const d = await r.json().catch(() => null) as
      | { ok?: boolean; already?: boolean; started?: boolean; error?: string }
      | null;
    // 404 = an older host without the endpoint: say so instead of a raw status.
    if (r.status === 404 && !d?.error) throw new Error(t("sm.inprocessUnsupported") ?? "此 pi-web 版本未提供进程内启动（需升级/重新构建宿主）");
    if (!r.ok) throw new Error(d?.error || `HTTP ${r.status}`);
    if (d?.already) {
      showToast(t("sm.inprocessAlready") ?? "该会话已在运行。", { tone: "info" });
      return;
    }
    showToast(t("sm.inprocessDone") ?? "已以进程内方式启动（常规模式，不再跨重启）", { tone: "success" });
    void refreshSessions({ force: true }); // detach/inprocess done → bypass throttle
  } catch (e) {
    showToast(`${t("sm.inprocessFailed") ?? "进程内启动失败"}：${e instanceof Error ? e.message : String(e)}`, { tone: "error" });
  }
}

/** 「时间线」→ 打开该会话的变更时间线：aiti-git-trace-open 公开通道 */
export function openSessionTimeline(sessionId: string) {
  try {
    window.dispatchEvent(new CustomEvent("aiti-git-trace-open", { detail: { kind: "timeline", data: { sessionId } } }));
  } catch { /* noop */ }
}

// ── 生成名字（模块级）：面板缺省走自身 rowBusy，dock 走这里 ──
const autoNameBusy = new Set<string>();
export function isAutoNameBusy(sessionId: string): boolean {
  return autoNameBusy.has(sessionId);
}

/** pi-web core auto-name endpoint (not applicable to archived/external sessions); a
 *  success refreshes the session list. Running sessions (TUI-bridged included) use it
 *  too: the host snapshots the live transcript and writes the name back through the
 *  runtime / RPC. */
export async function runAutoNameSession(sess: any) {
  if (!sess?.id || autoNameBusy.has(sess.id)) return;
  autoNameBusy.add(sess.id);
  try {
    const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sess.id)}/auto-name`), { method: "POST" });
    const d = await res.json().catch(() => ({}));
    if (isTuiOwnedAutoNameError(res.ok, d)) {
      // The terminal owns the file but its bridge could not be reached: degrade to a
      // manual rename with the same explanation.
      showToast(t("sm.autoNameBridged") ?? "该会话正由终端（TUI）占用，无法自动生成名字，请手动命名。", { tone: "info" });
      return;
    }
    if (!res.ok || !d.title) showToast(`${t("sm.autoNameFailed") ?? "生成名字失败"}：${d.error ?? res.status}`, { ms: 6000, tone: "error" });
    else {
      applySessionNameLocal(sess.id, d.title); // 就地更新 store（同重命名，不等列表刷新）
      void refreshSessions(); // 后台对齐
    }
  } catch (e) {
    showToast(`${t("sm.autoNameFailed") ?? "生成名字失败"}：${e instanceof Error ? e.message : String(e)}`, { ms: 6000, tone: "error" });
  } finally { autoNameBusy.delete(sess.id); }
}

/** Row menu "Insert into chat": append the session's `#` token to the open composer.
 *  The host's composer service writes the controlled input and focuses it; when the
 *  service is absent (older host) the item is a silent no-op. */
function insertSessionReference(sess: any): void {
  try {
    const svc = getExtService<{ get?: (name: string) => unknown }>("pi-web.composer");
    const get = svc && typeof svc.get === "function" ? svc.get : null;
    if (!get) return;
    const ta = (get("textareaRef") as { current?: HTMLTextAreaElement | null } | undefined)?.current;
    const setInputValue = get("setInputValue") as ((value: string) => void) | undefined;
    if (typeof setInputValue !== "function") return;
    const token = sessionReferenceToken(sess.id, sessionTitle(sess));
    const prev = ta ? ta.value : "";
    setInputValue(prev.trim() ? `${prev.trimEnd()}\n${token}` : token);
    const focus = get("focusComposer") as (() => void) | undefined;
    if (typeof focus === "function") focus();
  } catch { /* composer service unavailable — nothing to insert into */ }
}

// ── Fork (module-level): the row menu's Fork copies the session's current branch
// into a new session beside it (POST /api/sessions/<id>/fork), as the host
// sidebar does. File-level work: it starts or stops no AgentSession, so a
// running source keeps its run. One fork per session at a time.
const forkBusy = new Set<string>();
export function isForkBusy(sessionId: string): boolean {
  return forkBusy.has(sessionId);
}

/** The toast for a refused fork (the route's `code`), in the user's language. */
function forkFailureText(code: string | undefined, error: string): string {
  switch (code) {
    case "not_found": return t("sm.forkNotFound") ?? "This session no longer exists";
    case "unsaved": return t("sm.forkUnsaved") ?? "This session has not been saved yet. Send a message before forking it.";
    case "empty": return t("sm.forkEmpty") ?? "Nothing to fork: the branch has no messages yet";
    case "subagent":
    case "side":
    case "request-denied":
      return t("sm.forkUnavailable") ?? "This session cannot be forked";
    default: {
      const msg = t("sm.forkFailed", { error });
      return !msg || msg === "sm.forkFailed" ? `Fork failed: ${error}`
        : msg.includes("{error}") ? msg.replace("{error}", error) : msg;
    }
  }
}

export async function forkSession(sess: any, onForked?: (session: any) => void): Promise<void> {
  const id = String(sess?.id ?? "");
  if (!id || forkBusy.has(id)) return;
  forkBusy.add(id);
  try {
    const res = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(id)}/fork`), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
    });
    const data = await res.json().catch(() => ({})) as { session?: any; code?: string; error?: string };
    if (!res.ok || !data.session) {
      showToast(forkFailureText(data.code, data.error ?? `HTTP ${res.status}`), { ms: 6000, tone: "error" });
      // Deleted elsewhere (the pi CLI, another window): its row goes.
      if (data.code === "not_found") void refreshSessions({ force: true });
      return;
    }
    const forked = data.session;
    showToast(t("sm.forkedToastTitle") ?? "Forked", { detail: sessionTitle(forked), tone: "success" });
    void refreshSessions({ force: true }); // the route invalidated the list: bypass the throttle
    onForked?.(forked);
  } catch (e) {
    showToast(forkFailureText(undefined, e instanceof Error ? e.message : String(e)), { ms: 6000, tone: "error" });
  } finally {
    forkBusy.delete(id);
  }
}

function pushPinItem(items: MenuItem[], pin: { pinned: boolean; onToggle: () => void } | undefined): void {
  if (!pin) return;
  items.push({
    key: "pin", icon: <SIc name="pin" size={13} />,
    label: pin.pinned ? (t("sm.unpin") ?? "取消置顶") : (t("sm.pin") ?? "置顶"),
    onClick: pin.onToggle,
  });
}

/** 两种行都适用的尾部项：相关文档 / 引用到输入框 / 导出 / 时间线 + 扩展主题项。 */
function pushCommonRowItems(items: MenuItem[], sess: any, extras?: { anchor: () => HTMLElement | null }): void {
  // Reference & share group first, then inspect; the caller appends the organize group
  // (tags / archive) after one more separator.
  items.push({ key: "insert-into-chat", icon: <SIc name="messageSquare" size={13} />, label: t("sm.insertIntoChat") ?? "引用到输入框", onClick: () => insertSessionReference(sess) });
  items.push({
    key: "copy-id", icon: <SIc name="copy" size={13} />, label: t("sm.copyId") ?? "复制会话 ID",
    onClick: () => {
      const id = String(sess?.id ?? "");
      if (!id) return;
      void copyText(id).then((ok) => {
        if (ok) showToast(t("sm.viewer.copied") ?? "已复制", { tone: "success" });
        else showToast(t("sm.copyFailed") ?? "复制失败", { tone: "error" });
      });
    },
  });
  items.push({ key: "related-docs", icon: <SIc name="fileText" size={13} />, label: t("sm.relatedDocs") ?? "相关文档", onClick: () => showRelatedDocs(sess.id, sessionTitle(sess)) });
  // External row-menu actions via topic extension point (e.g. aiti-msg-share's
  // "share session"). Providers register at client boot and gate themselves via match().
  try {
    const getTopicItems = getCtx()?.getTopicItems as ((topic: string) => Array<{ id: string; label: string; icon?: string | { svg: string }; match?: (s: unknown) => boolean; onClick: (s: unknown) => void }>) | undefined;
    const ext = getTopicItems?.("session-row-menu-action") ?? [];
    for (const a of ext) {
      try { if (a.match && !a.match(sess)) continue; } catch { continue; }
      items.push({ key: "ext:" + a.id, icon: extTopicIcon(a.icon), label: a.label, onClick: () => a.onClick(sess) });
    }
  } catch { /* topic unavailable — no external actions */ }
  items.push({
    key: "export-json", icon: <SIc name="download" size={13} />, label: t("sm.export.button"),
    onClick: () => openExportDialog({ id: sess.id, agent: sess.agent, name: sessionTitle(sess), cwd: sess.cwd }),
  });
  items.push(MENU_SEP);
  items.push({ key: "timeline", icon: "⎇", label: t("sm.timeline") ?? "时间线", onClick: () => openSessionTimeline(sess.id) });
  // Completion items (tag / archive): the menu should offer everything the row can do.
  // Both anchor back at the row element, evaluated at click time (the row may have
  // unmounted its hover buttons while the menu is open). Archive reuses the row's 📦
  // ArchiveMenu semantics (with-children / true-archive / remove / restore) via its
  // lazy chunk; the tag popover is the same one the tag chips open.
  if (extras) {
    items.push(MENU_SEP);
    items.push({
      key: "tag", icon: <SIc name="tag" size={13} />, label: t("sm.tags") ?? "Tags",
      onClick: () => { void import("./tag-ui").then((m) => m.openTagPopoverAt(sess.id, extras.anchor())).catch(() => { /* chunk load failed */ }); },
    });
    items.push({
      key: "archive", icon: <SIc name="archive" size={13} />, label: t("sm.archive") ?? "Archive",
      onClick: () => { void import("./archive-menu").then((m) => m.openArchiveMenuAt(sess.id, extras.anchor())).catch(() => { /* chunk load failed */ }); },
    });
  }
}

/** 活动 pi 会话行菜单全量项（重命名/生成名字/移动到…/相关文档/时间线）。
 *  opts.startRename/onMove 由调用面给（面板 = 行内改名 + setMoveSess 语义；dock = 行内改名 +
 *  showMoveDialog）；autoNameBusy/runAutoName 缺省回落模块级实现。
 *  opts.pin 可选：传入则菜单首项插入「置顶/取消置顶」（dock 用；面板不传 → 无此项，行为不变）。 */
export function buildLivePiRowMenuItems(opts: {
  sess: any;
  running: boolean;
  startRename: () => void;
  onMove: () => void;
  autoNameBusy?: boolean;
  runAutoName?: () => void;
  pin?: { pinned: boolean; onToggle: () => void };
  extras?: { anchor: () => HTMLElement | null };
  /** A successful fork: the caller opens the copy (the host sidebar does the same). */
  onForked?: (session: any) => void;
}): MenuItem[] {
  const { sess, running, startRename, onMove } = opts;
  const items: MenuItem[] = [];
  // Group 1: manage (pin / rename / auto-name / move); group 2: lifecycle; group 3+:
  // reference & share → timeline → tags / archive (pushCommonRowItems).
  pushPinItem(items, opts.pin);
  items.push({ key: "rename", icon: <SIc name="pencil" size={13} />, label: t("sm.rename") ?? "重命名", onClick: startRename });
  // Auto-name also works while the session runs: the host snapshots the live
  // transcript and calls our own invokeAI chain, then writes the name back
  // through the runtime / handle (no second runtime is started).
  items.push({
    key: "autoname", icon: <SIc name="sparkles" size={13} />, label: t("sm.autoName") ?? "生成名字",
    disabled: opts.autoNameBusy ?? isAutoNameBusy(sess.id),
    onClick: () => {
      if (opts.runAutoName) opts.runAutoName(); else void runAutoNameSession(sess);
    },
  });
  // Fork copies the finished entries of the current branch and leaves the source
  // alone, so it is offered while the session runs too.
  items.push({
    key: "fork", icon: <SIc name="gitBranch" size={13} />, label: t("sm.fork") ?? "Fork",
    disabled: isForkBusy(sess.id),
    onClick: () => { void forkSession(sess, opts.onForked); },
  });
  if (!running) {
    items.push({ key: "move", icon: <SIc name="folder" size={13} />, label: t("sm.move") ?? "移动到…", onClick: onMove });
    items.push(MENU_SEP);
    // "Start in process": only on cold pi sessions that were last hosted
    // detached (detachPref row flag from the core) — converts back to plain
    // in-process hosting and clears the survive-restart marker.
    if ((sess as { detachPref?: boolean } | null)?.detachPref) {
      items.push({
        key: "inprocess-start",
        icon: <SIc name="cpu" size={13} />,
        label: t("sm.inprocessStart") ?? "进程内启动",
        onClick: () => { void startInProcess(sess.id); },
      });
    }
    // "Start · survive restarts": reopen this cold session hosted in a wrapper so its next
    // turn survives a pi-web restart. Hidden while running (mode is fixed at spawn).
    items.push({
      key: "detach-start",
      icon: <SIc name="play" size={13} />,
      label: t("sm.detachStart") ?? "跨重启启动",
      onClick: () => { void reopenDetached(sess.id); },
    });
    items.push(MENU_SEP);
  }
  pushCommonRowItems(items, sess, opts.extras);
  return items;
}

/** 外部 agent 会话行菜单（dock 用）：置顶 + [重命名] + 相关文档/引用/导出/时间线 + 扩展项。
 *  不含 pi-only 入口（生成名字/移动到…/跨重启启动）：它们读写宿主 pi 会话文件，
 *  复合 id `<agent>:<sid>` 上必然落空（qoder 行「生成名字」即 404）。重命名只在该源
 *  支持按自身格式改名（行上的 canRename，claude-like custom-title）时才给。 */
export function buildExtRowMenuItems(opts: {
  sess: any;
  pin?: { pinned: boolean; onToggle: () => void };
  startRename?: () => void;
  extras?: { anchor: () => HTMLElement | null };
}): MenuItem[] {
  const items: MenuItem[] = [];
  const head: MenuItem[] = [];
  pushPinItem(head, opts.pin);
  if (opts.startRename) {
    head.push({ key: "rename", icon: <SIc name="pencil" size={13} />, label: t("sm.rename") ?? "重命名", onClick: opts.startRename });
  }
  if (head.length) {
    items.push(...head);
    items.push(MENU_SEP);
  }
  pushCommonRowItems(items, opts.sess, opts.extras);
  return items;
}

/** 「⋮」触发按钮（All Sessions 行内用；dock 行内自绘按钮直调 openRowMenu）。 */
export function RowMenu(props: { items: MenuItem[]; compact?: boolean }) {
  const compact = props.compact === true;
  const [open, setOpen] = useState(rowMenuState.open);
  useEffect(() => {
    const l = () => setOpen(rowMenuState.open);
    rowMenuState.subs.add(l);
    return () => { rowMenuState.subs.delete(l); };
  }, []);
  return (
    <span style={{ position: "relative", flexShrink: 0 }} onClick={(e) => e.stopPropagation()}>
      <button
        title={t("sm.more") ?? "更多操作"}
        aria-haspopup="menu"
        data-row-menu-trigger="1"
        onClick={(e) => { openRowMenu(props.items, e.currentTarget); }}
        style={{
          display: "inline-flex", alignItems: "center", justifyContent: "center",
          width: compact ? 20 : 26, height: compact ? 20 : 22, padding: 0, flexShrink: 0,
          background: compact ? "none" : (open ? "var(--bg-hover)" : "var(--bg)"),
          border: compact ? "none" : "1px solid var(--border)",
          borderRadius: compact ? 5 : 6, cursor: "pointer",
          color: open ? "var(--text)" : "var(--text-dim)",
          fontSize: compact ? 13 : 12, fontWeight: 700, lineHeight: 1,
          opacity: open ? 1 : 0.7,
          transition: "background .12s, color .12s, opacity .12s, border-color .12s",
        }}
        onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; e.currentTarget.style.opacity = "1"; }}
        onMouseLeave={(e) => { e.currentTarget.style.background = open ? "var(--bg-hover)" : "var(--bg)"; e.currentTarget.style.color = open ? "var(--text)" : "var(--text-dim)"; e.currentTarget.style.opacity = open ? "1" : "0.7"; }}
      >⋮</button>
    </span>
  );
}

/** 常驻「⋮」菜单宿主（entry.tsx dialogs slot 全局挂一次）：position:fixed 视口坐标 +
 *  视口钳位/上翻。z-index 2147483500 高于 aiti-float 抬升上限（2147483000）——
 *  面板点按置前后菜单仍可见；dock（左栏，非浮窗）同样覆盖。 */
export function RowMenuHost() {
  const [open, setOpen] = useState(rowMenuState.open);
  const boxRef = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  useEffect(() => {
    const l = () => setOpen(rowMenuState.open);
    rowMenuState.subs.add(l);
    return () => { rowMenuState.subs.delete(l); };
  }, []);
  // Keyboard: the menu takes the focus when it opens (the first enabled item),
  // ↑/↓/Home/End walk the items, Enter/Space run one, Esc closes and hands the
  // focus back to the trigger. A Tab closes it and lets the focus move on.
  const menuItems = () => Array.from(boxRef.current?.querySelectorAll<HTMLButtonElement>('button[role="menuitem"]:not(:disabled)') ?? []);
  useEffect(() => {
    if (!open) return;
    const id = window.requestAnimationFrame(() => menuItems()[0]?.focus({ preventScroll: true }));
    return () => window.cancelAnimationFrame(id);
  }, [open]);
  const onMenuKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      closeRowMenu(true);
      return;
    }
    if (event.key === "Tab") {
      // The menu steps aside; the browser moves the focus from where it was.
      closeRowMenu(false);
      return;
    }
    const items = menuItems();
    if (!items.length) return;
    const active = document.activeElement as HTMLButtonElement | null;
    const index = active ? items.indexOf(active) : -1;
    if (event.key === "ArrowDown" || event.key === "ArrowUp" || event.key === "Home" || event.key === "End") {
      event.preventDefault();
      const next = event.key === "ArrowDown" ? index + 1
        : event.key === "ArrowUp" ? (index <= 0 ? items.length - 1 : index - 1)
        : event.key === "Home" ? 0
        : items.length - 1;
      items[(next + items.length) % items.length]?.focus();
      return;
    }
    if (event.key === "Enter" || event.key === " ") {
      if (active && items.includes(active)) {
        event.preventDefault();
        active.click();
      }
    }
  };
  // 外部点击关闭（mousedown 捕获）：菜单项点击先执行 onClick 再收起；触发按钮保 toggle 语义不放行。
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (boxRef.current && boxRef.current.contains(target)) return;
      if (target instanceof Element && target.closest("[data-row-menu-trigger]")) return;
      closeRowMenu();
    };
    document.addEventListener("mousedown", onDown, true);
    return () => document.removeEventListener("mousedown", onDown, true);
  }, [open]);
  // 渲染后测量：视口钳位（左右）+ 底部放不下向上翻（顶）。useLayoutEffect 在绘制前同步，无闪烁。
  useLayoutEffect(() => {
    const el = boxRef.current;
    if (!el || !open) return;
    const r = el.getBoundingClientRect();
    const vw = window.innerWidth, vh = window.innerHeight, pad = 8;
    const w = Math.min(r.width, vw - pad * 2);
    let top = open.rect.bottom + 4;
    if (top + r.height > vh - pad) top = Math.max(pad, open.rect.top - r.height - 4);
    const left = Math.max(pad, Math.min(open.rect.right - w, vw - pad - w));
    setPos({ left, top });
  }, [open]);
  if (!open) return null;
  return (
    <div
      ref={boxRef}
      role="menu"
      tabIndex={-1}
      aria-label={t("sm.more") ?? "更多操作"}
      onClick={(e) => e.stopPropagation()}
      onKeyDown={onMenuKeyDown}
      style={{
        position: "fixed", left: pos?.left, top: pos?.top, zIndex: 2147483500,
        minWidth: 150, background: "var(--bg-panel)", border: "1px solid var(--border)",
        borderRadius: 9, boxShadow: "0 8px 30px rgba(0,0,0,0.35)", padding: 4,
        display: "flex", flexDirection: "column", gap: 1,
      }}
    >
      {open.items.map((it, itemIndex) => (
        "sep" in it ? (
          <div key={`sep-${itemIndex}`} role="separator" style={{ height: 1, background: "var(--border, #444)", margin: "3px 4px", opacity: 0.7, flexShrink: 0 }} />
        ) : (
        <button
          key={it.key}
          role="menuitem"
          data-menu-key={it.key}
          tabIndex={-1}
          disabled={it.disabled}
          onClick={(e) => { e.stopPropagation(); closeRowMenu(true); it.onClick(); }}
          onMouseEnter={(e) => { if (!it.disabled) e.currentTarget.style.background = "var(--bg-hover)"; }}
          onMouseLeave={(e) => { e.currentTarget.style.background = "none"; }}
          style={{
            display: "flex", gap: 7, alignItems: "center", padding: "5px 9px",
            fontSize: 11, border: "none", background: "none", textAlign: "left",
            cursor: it.disabled ? "default" : "pointer", borderRadius: 6,
            color: it.danger ? ensureReadability("var(--danger, #f87171)") : "var(--text)", whiteSpace: "nowrap",
            opacity: it.disabled ? 0.4 : 1,
          }}
        >
          <span style={{ width: 14, display: "flex", justifyContent: "center" }}>{it.icon}</span>
          {it.label}
        </button>
        )
      ))}
    </div>
  );
}
