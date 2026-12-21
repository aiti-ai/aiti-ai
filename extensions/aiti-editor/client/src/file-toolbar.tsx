/**
 * aiti-editor · 文件编辑/预览窗口通用顶栏——文本编辑与二进制预览共用的公共能力：
 *   状态点 · 路径 · ‹› 同目录深度遍历 + 计数 · 通知 · @ 提及 · 下载 · ⋯ 菜单
 *   (download / copy path / rename / reveal-in-folder are the default menu items; exports come via menuTop)
 * 通过 modes/rightExtra/trailing 承载视图差异（模式切换/保存按钮/类型·大小）；leading 留静态自定义元素。
 * 零依赖、内联样式，样式值与 editor-app 的 T.* 保持一致。
 *
 * 小屏收敛：顶栏宽度不足（ResizeObserver 实测 < COMPACT_AT）时进入 compact 态——
 * ‹› 遍历/计数/⬇/↗/类型·大小 标签全部收进 ⋯ 菜单（‹› 变「上一个/下一个文件」菜单项），
 * 只留 状态点 + 路径 + @ + 插槽（保存/模式切换）+ ⋯；@ 是最高优先级动作恒留外面。
 * Mid-band overflow squeeze: between COMPACT_AT and the toolbar's full natural width the row
 * genuinely overflows (all right-side buttons are flexShrink:0 → the tail incl. ⋮ gets clipped
 * with no scrollbar). measure() watches scrollWidth > clientWidth and strips one group per
 * overflow tick (every stripped group already has an equivalent entry inside the ⋯ menu):
 *   squeeze L1 close icon row → L2 new-window/terminal/download → L3 ‹› nav + count.
 * Still overflowing at max level → force compact (exit threshold ratchets to width+60 so the
 * exit render keeps the stripped level and cannot loop). Restore needs real spacer slack
 * (≥ RESTORE_SLACK, larger than any single group) — resize dragging won't oscillate.
 * modes 模式切换（编辑/分栏/预览）默认内联 tabs；空间不够时才变下拉——判据用弹性占位的实测宽度
 * （= 顶栏剩余空间，天然涵盖 git 徽标/保存按钮/信息位等真实占用），带滞回防抖。
 * Leading slot: the ⋯ menu mirrors the full cluster (git badge + view select + outline) at every
 * width (dual entry); buttons and the view select inside that row close the menu once they act
 * (the click that opens the select's native dropdown does not). Narrow screens (compact): the
 * full leading cluster moves into the ⋯ menu while the bar keeps the one-icon leadingCompact
 * form (aiti-editor passes a ⇋ cycle entry) so the tail (⋯ itself) can never be clipped; the bar
 * also allows wrapping as a last-resort guard so no button is ever pushed out of the viewport.
 * The filename flex basis drops to 40px in compact so line-breaking sees a tiny item and wrap
 * only kicks in below ~300px (a wrapping flex container sizes lines BEFORE shrinking, so a
 * content-sized filename would otherwise force the tail onto a second row on ordinary phones).
 * Dropdown panels (⋯ / open-with / mode select) are viewport-clamped fixed-position: absolute
 * left/right:0 anchoring renders almost entirely off-screen when the trigger sits near the
 * opposite viewport edge (wrapped row, narrow split pane, mobile) — see clampedMenuPos().
 */
import { useState, useEffect, useRef } from "react";
import { extSvc, t, getTopicItems } from "./host-shim.ts";
import { dismissOnBack } from "@aiti-ai/ext-shared/overlay-back-client";
import { squeezeStep } from "./toolbar-squeeze.ts";

export type MenuAction = { label: string; title?: string; /** 可选图标（ReactNode，如 aiti-git-review 的统一 GrEyeIcon）；渲染在文案左侧 */ icon?: any; onClick: () => void };
/** Icon-only action rendered inside a labelled group row (same shape as the close row). */
export type IconAction = { key?: string; title: string; icon: any; onClick: () => void };

/** modes 模式切换内联↔下拉的空间判据（px，读弹性占位宽度）：
 *  下拉→内联：占位 ≥ MODE_INLINE_NEED（≈ 内联 tabs 比下拉钮多占的 ~90px + 余量，切换后仍留正空隙）；
 *  内联→下拉：占位被压到 minWidth(8) 附近（≤ MODE_INLINE_SQUEEZED）= 内容真挤不下。
 *  两阈值间隔大于切换带来的宽度差 → 滞回，来回拖拽不会抖动。 */
const MODE_INLINE_NEED = 114;
const MODE_INLINE_SQUEEZED = 10;

/** Viewport-clamped coordinates for dropdown panels (⋯ / open-with / mode select).
 *  The old absolute `right:0`/`left:0` hang breaks when the trigger sits near the opposite
 *  viewport edge — the panel then renders mostly off-screen and looks like "the menu does not
 *  open". Measure the trigger on open and clamp a fixed-position panel into the layout viewport
 *  with an 8px margin; align="right" mimics the previous right:0 hang. estWidth is the panel's
 *  expected width, used to pre-offset right-aligned panels and to cap maxWidth so the rendered
 *  box can never spill past the viewport edge. Returns null when the anchor is not measurable
 *  (caller falls back to the old absolute hang). */
type MenuXY = { left: number; top: number; maxWidth: number };
function clampedMenuPos(anchor: any, align: "right" | "left", estWidth: number): MenuXY | null {
  if (!anchor || typeof anchor.getBoundingClientRect !== "function") return null;
  const r = anchor.getBoundingClientRect();
  const vw = document.documentElement.clientWidth || window.innerWidth || 0;
  if (!vw) return null;
  const m = 8;
  const w = Math.max(40, Math.min(estWidth, vw - m * 2));
  let left = align === "right" ? r.right - w : r.left;
  left = Math.max(m, Math.min(left, Math.max(m, vw - m - w)));
  return { left, top: r.bottom + 4, maxWidth: Math.max(120, vw - m - left) };
}

/** 终端图标（> _ 线稿）；与 aiti-folder 菜单图标体系对齐 */
function TerminalIcon(_props: { size?: number }) {
  return <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>;
}

/** Pointer-based variant of clampedMenuPos: clamp a fixed panel to the viewport at the
 *  right-click coordinates (context-menu fusion — the ⋯ panel opens at the pointer). */
function clampedMenuPosAt(x: number, y: number, estWidth: number): MenuXY | null {
  const vw = document.documentElement.clientWidth || window.innerWidth || 0;
  if (!vw) return null;
  const m = 8;
  const w = Math.max(40, Math.min(estWidth, vw - m * 2));
  const left = Math.max(m, Math.min(x, Math.max(m, vw - m - w)));
  return { left, top: y + 4, maxWidth: Math.max(120, vw - m - left) };
}

// ── 菜单线稿图标（feather 风格 13px · stroke currentColor）——⋯ 菜单统一图标体系，与 aiti-folder 一致 ──
function mkMenuIcon(render: () => any) {
  return function MenuIcon({ size = 13 }: { size?: number } = {}) {
    // render() 渲染时才创建元素（模块顶层时宿主 ctx.h 未注入）；size 供工具栏按钮放大（默认菜单 13px）
    return <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }} aria-hidden>{render()}</svg>;
  };
}
// 图标内部一律用 Fragment（<>…</>）而非裸数组：数组子元素无 key 会触发 React
// "Each child in a list should have a unique key" dev 告警；Fragment 编译为
// jsxs(Fragment,…) → host-shim 的 jsxs 会对静态子元素打 validated 标记，告警消除。
export const MiAt = mkMenuIcon(() => <><circle cx="12" cy="12" r="4"/><path d="M16 8v5a3 3 0 0 0 6 0v-1a10 10 0 1 0-4 8"/></>);
export const MiInfo = mkMenuIcon(() => <><circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/></>);
export const MiDownload = mkMenuIcon(() => <><path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4"/><polyline points="7 10 12 15 17 10"/><line x1="12" y1="15" x2="12" y2="3"/></>);
export const MiCopy = mkMenuIcon(() => <><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></>);
export const MiClipboard = mkMenuIcon(() => <><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/></>);
export const MiExternal = mkMenuIcon(() => <><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/></>);
export const MiPencil = mkMenuIcon(() => <><path d="M17 3a2.83 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/></>);
export const MiMove = mkMenuIcon(() => <><polyline points="5 9 2 12 5 15"/><polyline points="9 5 12 2 15 5"/><polyline points="15 19 12 22 9 19"/><polyline points="19 9 22 12 19 15"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="12" y1="2" x2="12" y2="22"/></>);
export const MiFolder = mkMenuIcon(() => <><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></>);
export const MiFolderOpen = mkMenuIcon(() => <><path d="m6 14 1.45-2.9A2 2 0 0 1 9.24 10H20a2 2 0 0 1 1.94 2.5l-1.55 6a2 2 0 0 1-1.94 1.5H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h3.9a2 2 0 0 1 1.69.9l.81 1.2a2 2 0 0 0 1.67.9H18a2 2 0 0 1 2 2v2"/></>);
export const MiChevronL = mkMenuIcon(() => <><polyline points="15 18 9 12 15 6"/></>);
export const MiChevronR = mkMenuIcon(() => <><polyline points="9 18 15 12 9 6"/></>);
// 🔊 Read the current file aloud (aiti-speek read entry; same shape as lucide volume-2)
export const MiVolume = mkMenuIcon(() => <><path d="M11 5 6 9H2v6h4l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/><path d="M19 5a9 9 0 0 1 0 14"/></>);
export const MiFileText = mkMenuIcon(() => <><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/></>);
export const MiPin = mkMenuIcon(() => <><line x1="12" y1="17" x2="12" y2="22"/><path d="M5 17h14v-1.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/></>);
export const MiX = mkMenuIcon(() => <><path d="M18 6 6 18"/><path d="m6 6 12 12"/></>);
export const MiCloseLeft = mkMenuIcon(() => <><line x1="3" y1="4" x2="3" y2="20"/><path d="m12 7-5 5 5 5"/><path d="M17 12H7"/></>);
export const MiCloseRight = mkMenuIcon(() => <><line x1="21" y1="4" x2="21" y2="20"/><path d="m12 7 5 5-5 5"/><path d="M7 12h10"/></>);
export const MiCloseAll = mkMenuIcon(() => <><circle cx="12" cy="12" r="10"/><path d="m15 9-6 6"/><path d="m9 9 6 6"/></>);
export const MiSave = mkMenuIcon(() => <><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></>);
export const MiSaveAs = mkMenuIcon(() => <><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><line x1="12" y1="16" x2="12" y2="10"/></>);
export const MiRefresh = mkMenuIcon(() => <><polyline points="23 4 23 10 17 10"/><polyline points="1 20 1 14 7 14"/><path d="M3.51 9a9 9 0 0 1 14.85-3.36L23 10M1 14l4.64 4.36A9 9 0 0 0 20.49 15"/></>);
// 钉住已钉态（lucide pin-off：图钉 + 斜删除线——与 aiti-folder MiPinOff 同形，保持图钉基底不用 ✓）
export const MiPinOff = mkMenuIcon(() => <><line x1="12" y1="17" x2="12" y2="22"/><path d="M9 10.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24V16h14v-.76a2 2 0 0 0-1.11-1.79l-1.78-.9A2 2 0 0 1 15 10.76V6h1a2 2 0 0 0 0-4H8a2 2 0 0 0 0 4h1v4.76a2 2 0 0 1-1.11 1.79l-1.78.9A2 2 0 0 0 5 15.24Z"/><line x1="2" y1="2" x2="22" y2="22"/></>);

const S: Record<string, any> = {
  // Use column/row gaps instead of the `gap` shorthand: the compact variant overrides only
  // rowGap, and mixing a shorthand with a longhand across renders makes React warn/drop values.
  bar: { display: "flex", alignItems: "center", columnGap: 8, rowGap: 8, padding: "5px 12px",
    borderBottom: "1px solid var(--border,#e0e0e0)", fontSize: 11,
    color: "var(--text-dim,#666)", background: "var(--bg,#fff)", flexShrink: 0 },
  path: { fontFamily: "var(--font-mono, ui-monospace, monospace)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" },
  btn: { display: "inline-flex", alignItems: "center", gap: 5, padding: "4px 10px",
    border: "1px solid var(--border,#d0d0d0)", borderRadius: 7, cursor: "pointer",
    background: "var(--bg-selected,#eef2ff)", color: "var(--text,#1a1a1a)",
    fontSize: 11, fontWeight: 500, fontFamily: "inherit" },
};
S.btnD = { ...S.btn, opacity: 0.5, cursor: "not-allowed", background: "var(--bg,#fff)" };

export function FileToolbar(props: {
  filePath: string;
  /** 状态点（缺省灰点=只读预览）；color/title 自定 */
  dot?: { title: string; color: string };
  /** ‹› 同目录深度遍历：siblings 清单 + 当前索引（-1=不在清单内）+ 步进回调 */
  nav?: { siblings: string[] | null; index: number; insertPos?: number; onStep: (d: number) => void };
  /** 瞬时通知（复制成功/重命名结果等） */
  notice?: { kind: string; text: string } | null;
  /** 左侧插槽：静态自定义元素（模式切换请用 modes——小屏自动变下拉） */
  leading?: any;
  /** leading's compact face (optional; aiti-editor passes the one-icon ⇋ compare entry): on the
   *  compact toolbar it replaces leading (whose full cluster lives in the ⋯ menu's top row —
   *  that row is kept at every width, dual entry); when absent the compact bar has no leading. */
  leadingCompact?: any;
  /** 模式切换（markdown 编辑/分栏/预览等）：空间足够时渲染内联 tabs，不够时自动变下拉（当前项 ✓）。
   *  item.disabled = 禁用态（如无 edit 能力时「编辑」项），disabledTitle 替代 title 说明禁用原因。 */
  modes?: { items: { label: string; value: string; title?: string; disabled?: boolean; disabledTitle?: string }[]; value: string; onChange: (v: string) => void };
  /** 「打开方式」（M0 多编辑器仲裁，§1.4 位置 A）：命中队列全列；行点击 = 仅本次切换，
   *  ★ 点击 = 设为默认（服务端持久化）。items.length > 1 时才渲染 ▦ 按钮。 */
  openWith?: {
    items: Array<{ id: string; displayName: string; source?: string; badge: string; active: boolean; isDefault: boolean }>;
    onPick: (id: string) => void;
    onSetDefault: (id: string) => void;
  };
  /** 保存 / 另存为（⋯ 菜单项；提供即显示——编辑型工具条传入，只读查看器不传） */
  onSave?: () => void;
  onSaveAs?: () => void;
  /** 「关于编辑器」（M0）：当前生效编辑器的名称/能力/限制/依赖；提供即显示 ⋯ 菜单项。 */
  about?: {
    name: string;
    id: string;
    source?: string;
    summary?: string;
    capabilities?: string[];
    limits?: string[];
    vendor?: string;
    license?: string;
  };
  /** @ 提及（不传则不显示按钮） */
  onMention?: () => void;
  mentionTitle?: string;
  /** @ 到新会话（⋯ 菜单项）：新建会话并插入 @ 引用 */
  onMentionNewSession?: () => void;
  /** 文件信息（⋯ 菜单项）：弹出文件信息面板 */
  onFileInfo?: () => void;
  /** 右侧按钮插槽：保存 / 扩展注册动作 */
  rightExtra?: any;
  /** 最右信息：二进制类型的「图片 · 1.2 MB」标签 */
  trailing?: any;
  /** 紧跟文件名/‹›遍历之后的信息位（类型·大小·时长·实时态）——compact 仍显示，窄时省略号收敛 */
  infoAfterNav?: any;
  /** ⋯ 菜单顶部追加项（如 markdown 导出），渲染在默认项之前 */
  menuTop?: MenuAction[];
  /** Export action group (markdown HTML/PDF/Word): one labelled icon row instead of three menu
   *  lines, same shape as the close row. Toolbar row drops on squeeze; the ⋯ menu row keeps it. */
  exportActions?: IconAction[];
  /** 顶栏独立快捷下载按钮（⬇）；不设则仅 ⋯ 菜单内有「下载文件」；compact 态收进菜单 */
  downloadBtn?: boolean;
  onDownload?: () => void;
  onCopyPath?: () => void;
  /** 复制内容（⋯ 菜单项）：复制文件全部文本到剪贴板；只传给文本视图（大小限制由调用方负责） */
  onCopyContent?: () => void;
  onRename?: () => void;
  onOpenDir?: () => void;
  /** Open in the OS file manager (window row icon): reveal the current file on the device
   *  running Pi Web; omitted = hidden */
  onOpenInFileManager?: () => void;
  /** 移动到（⋯ 菜单项）：把当前文件移到目标目录（两级选择 workspace → 目录） */
  onMove?: () => void;
  /** 在独立窗口打开（pi-web /viewer：只含文件查看器的浏览器窗口）；不传则不显示 */
  onNewWindow?: () => void;
  /** 重新加载（⋯ 菜单项）：从磁盘重读最新内容；不传则不显示（aiti-folder 等其他使用方零影响） */
  onReload?: () => void;
  /** 关闭动作组（2026-09-15 拍板）：提供即渲染一排 4 图标（关闭左侧/自己/右侧/全部）；
   *  大屏在工具条右端常驻，compact 收进 ⋯ 菜单（同款图标排，名称+图标右对齐）。 */
  closeActions?: { left?: () => void; self?: () => void; right?: () => void; all?: () => void };
  /** 打开终端（当前文件所在目录；Unix=bash / Windows=PowerShell）；顶栏快捷按钮 + ⋯ 菜单项，compact 收进菜单 */
  onTerminal?: () => void;
  /** 🔊 Read the current file aloud (aiti-speek; always-on semantics guaranteed by the caller: when
   *  speek is not installed, the callback guides the install).
   *  The ⋯ menu "browse" row's render condition loosened to hasSibs || onSpeak (single file without
   *  a list still gets a read button). */
  onSpeak?: () => void;
  /** 钉住动作（2026-11-24 菜单单行化：从 menuTop 文字项移入 ⋯ 窗口图标排）；
   *  null/缺省 = 不渲染钉住钮（dock face 态无宿主 tab 钉住语义）。 */
  pin?: { isPinned: () => boolean; toggle: () => void } | null;
}) {
  const { filePath, dot, nav, notice, leading, leadingCompact, modes, openWith, about, onSave, onSaveAs, onMention, mentionTitle, onMentionNewSession, onFileInfo, rightExtra, trailing, menuTop, exportActions, infoAfterNav } = props;
  const closeActions = props.closeActions;
  const pin = props.pin;
  const [menuOpen, setMenuOpen] = useState(false);
  // Dropdown panels render position:fixed at viewport-clamped coords (see clampedMenuPos) so a
  // trigger near a viewport edge can never push its panel off-screen; null = unmeasurable
  // anchor → fall back to the old absolute hang. Panels stay nested in their trigger wrappers,
  // so the existing outside-mousedown close handlers keep working unchanged.
  const [menuXY, setMenuXY] = useState<MenuXY | null>(null);
  const menuAnchorRef = useRef<any>(null);
  const toggleMore = () => {
    if (!menuOpen) setMenuXY(clampedMenuPos(menuAnchorRef.current, "right", 230));
    setMenuOpen(!menuOpen);
  };
  // Close the ⋯ menu on any outside mousedown (buttons, preview, edit area) - same recipe as
  // owOpen/modeOpen. Previews can be iframes (markdown/html): a click inside one never reaches the
  // parent document as mousedown, it only blurs the parent window, so listen for blur as well
  // (closing on window switch is harmless too).
  useEffect(() => {
    if (!menuOpen) return;
    const h = (e: any) => { if (!(e.target as Element).closest?.("[data-more-dd]")) setMenuOpen(false); };
    const onBlur = () => setMenuOpen(false);
    document.addEventListener("mousedown", h);
    window.addEventListener("blur", onBlur);
    return () => { document.removeEventListener("mousedown", h); window.removeEventListener("blur", onBlur); };
  }, [menuOpen]);
  const [aboutOpen, setAboutOpen] = useState(false);
  // 小屏系统返回 = 关闭「关于」弹窗
  useEffect(() => {
    if (!aboutOpen) return;
    return dismissOnBack(() => extSvc("pi-web.overlayBack"), () => setAboutOpen(false));
  }, [aboutOpen]);
  const barRef = useRef<any>(null);
  // 打开方式下拉（点外部关闭）
  const [owOpen, setOwOpen] = useState(false);
  const [owXY, setOwXY] = useState<MenuXY | null>(null);
  const owAnchorRef = useRef<any>(null);
  const toggleOw = () => {
    if (!owOpen) setOwXY(clampedMenuPos(owAnchorRef.current, "right", 280));
    setOwOpen(!owOpen);
  };
  useEffect(() => {
    if (!owOpen) return;
    const h = (e: any) => { if (!(e.target as Element).closest?.("[data-openwith-dd]")) setOwOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [owOpen]);
  // 小屏收敛：顶栏实测宽度 < COMPACT_AT → 次要按钮收进 ⋯ 菜单；
  // modes 内联↔下拉看弹性占位实测宽度（= 剩余空间的直接读数，事件驱动非轮询非估算）
  const [compact, setCompact] = useState(false);
  const [tiny, setTiny] = useState(false);
  // Graduated overflow squeeze (0..SQUEEZE_MAX, see header): true-overflow band between the
  // compact threshold and the toolbar's full natural width
  const [squeeze, setSqueeze] = useState(0);
  const squeezeRef = useRef(0);
  const forceCompactAtRef = useRef(0); // exit width threshold for forced compact (ratchets up only on overflow)
  squeezeRef.current = squeeze;
  const nameRef = useRef<any>(null);
  const nameTextRef = useRef<any>(null);
  const measure = () => {
    const el = barRef.current;
    if (!el) return;
    // Slack source: the filename box's own headroom (allocated width minus text width).
    // It used to be the flex spacer's width, but the filename now grows to absorb the
    // remaining space itself (so no dead whitespace sits before the action buttons),
    // and this measurement is semantically identical: positive = spare px before the
    // name would clip, negative = clipped amount. minWidth does not count as slack.
    const nameEl = nameRef.current;
    const sp = nameEl && nameTextRef.current
      ? Math.max(0, nameEl.clientWidth - nameTextRef.current.getBoundingClientRect().width)
      : 8;
    const overflow = el.scrollWidth > el.clientWidth + 1;
    // Squeeze state machine (pure fn, see toolbar-squeeze.ts): overflow strips one group per
    // tick / still-overflowing at max forces compact with a ratcheted exit threshold / hysteresis
    // on restore; the plain compact (<620) decision is folded in here too.
    const step = squeezeStep(squeezeRef.current, forceCompactAtRef.current, el.clientWidth, overflow, sp - 8);
    forceCompactAtRef.current = step.forceCompactAt;
    setCompact(step.compact);
    // 滞回：下拉态占位≥NEED 才升内联；内联态占位≤SQUEEZED 才降回下拉（两阈值间隔大于切换宽度差，不抖）
    setTiny((cur) => (cur ? sp < MODE_INLINE_NEED : sp <= MODE_INLINE_SQUEEZED));
    setSqueeze(step.squeeze);
  };
  useEffect(() => {
    const el = barRef.current;
    if (!el) return;
    measure();
    let ro: any = null;
    if (typeof ResizeObserver !== "undefined") {
      ro = new ResizeObserver(measure);
      ro.observe(el);
    } else {
      window.addEventListener("resize", measure);
    }
    return () => { if (ro) ro.disconnect(); else window.removeEventListener("resize", measure); };
  }, []);
  // 内容变化（dirty 保存钮出现/消失、notice、git 徽标…）不改顶栏总宽，RO 不触发——渲染后补测一次兜底
  // （measure 幂等，值不变时 setState bail-out，无循环风险；host-shim 未导出 useLayoutEffect，用 useEffect）
  useEffect(measure);

  // modes 下拉（很小屏态）：点外部关闭
  const [modeOpen, setModeOpen] = useState(false);
  const [modeXY, setModeXY] = useState<MenuXY | null>(null);
  const modeAnchorRef = useRef<any>(null);
  const toggleMode = () => {
    if (!modeOpen) setModeXY(clampedMenuPos(modeAnchorRef.current, "left", 130));
    setModeOpen(!modeOpen);
  };
  useEffect(() => {
    if (!modeOpen) return;
    const h = (e: any) => { if (!(e.target as Element).closest?.("[data-modes-dd]")) setModeOpen(false); };
    document.addEventListener("mousedown", h);
    return () => document.removeEventListener("mousedown", h);
  }, [modeOpen]);
  // 当前模式项（下拉触发按钮文案用）；无 modes 或 value 不在清单内时取第一项展示
  const curMode = modes ? (modes.items.find((m) => m.value === modes.value) || modes.items[0]) : null;

  const menuItem = (a: MenuAction, key?: string | number) => (
    <button key={key} type="button" title={a.title || undefined}
      onClick={() => { a.onClick && a.onClick(); setMenuOpen(false); }}
      style={{ ...S.btn, padding: "5px 12px", background: "transparent", border: "none", justifyContent: "flex-start", width: "100%", textAlign: "left" }}
    >
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
        {a.icon ? <span style={{ display: "inline-flex", flexShrink: 0 }}>{a.icon}</span> : null}
        {a.label}
      </span>
    </button>
  );
  const divider = <div style={{ height: 1, background: "var(--border,#eee)", margin: "2px 4px" }} />;

  // ── 关闭图标排（2026-09-15 拍板：关闭左侧 / 关闭自己 / 关闭右侧 / 全部关闭 = 一排
  //   无歧义图标；大屏工具条常驻 + compact 收进 ⋯ 菜单，hover tooltip 兜底）──
  const closeBtn = (fn: (() => void) | undefined, title: string, icon: any, size = 22, key?: string) => fn ? (
    <button key={key} type="button" title={title} aria-label={title}
      onClick={() => { setMenuOpen(false); fn(); }}
      onMouseEnter={(e: any) => { e.currentTarget.style.background = "var(--bg-hover,#f3f4f6)"; }}
      onMouseLeave={(e: any) => { e.currentTarget.style.background = "transparent"; }}
      style={{ display: "inline-flex", alignItems: "center", justifyContent: "center",
        width: size, height: size, padding: 0, border: "none", borderRadius: 6,
        background: "transparent", color: "var(--text-muted,#777)", cursor: "pointer", fontFamily: "inherit", flexShrink: 0 }}
    >{icon}</button>
  ) : null;
  // 图标排行（label 居左 + 图标钮居右；items 空数组不渲染）——菜单单行化共用形态
  const iconRow = (label: string, items: any[], key: string) => items.filter(Boolean).length === 0 ? null : (
    <div key={key} data-ext-editor-action-row="1" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, padding: "5px 10px" }}>
      <span style={{ fontSize: 12, color: "var(--text-dim,#888)", flexShrink: 0, userSelect: "none" }}>{label}</span>
      <div style={{ display: "flex", gap: 6, marginLeft: "auto", flexShrink: 0 }}>{items}</div>
    </div>
  );
  // Export icon row (HTML / PDF / Word): the three formats share one labelled row.
  const exportIconRow = exportActions && exportActions.length > 0 ? iconRow(t("导出"),
    exportActions.map((a, i) => closeBtn(a.onClick, a.title, a.icon, 28, a.key || "export-" + i)), "row-export") : null;
  const closeIconRow = closeActions ? (
    <div data-ext-close-icon-row="1" style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, padding: "5px 10px" }}>
      <span style={{ fontSize: 12, color: "var(--text-dim,#888)", flexShrink: 0, userSelect: "none" }}>{t("关闭")}</span>
      <div style={{ display: "flex", gap: 6, marginLeft: "auto", flexShrink: 0 }}>
        {closeBtn(closeActions.left, t("关闭左侧"), <MiCloseLeft size={16} />, 28)}
        {closeBtn(closeActions.self, t("关闭"), <MiX size={16} />, 28)}
        {closeBtn(closeActions.right, t("关闭右侧"), <MiCloseRight size={16} />, 28)}
        {closeBtn(closeActions.all, t("关闭全部"), <MiCloseAll size={16} />, 28)}
      </div>
    </div>
  ) : null;

  const sibIndex = nav ? nav.index : -1;
  const hasSibs = !!nav && !!nav.siblings && nav.siblings.length > 0;
  // 不在清单内时用插入点定位计数
  let posLabel = "";
  if (hasSibs) {
    const n = nav!.siblings!.length;
    const idx = nav!.index >= 0 ? nav!.index : Math.max(nav!.insertPos ?? 0, 0);
    posLabel = (idx >= n ? n : idx + (nav!.index >= 0 ? 1 : 0)) + "/" + n;
  }
  const navDisabled = !hasSibs;

  // ⋯ 菜单内容（大屏 = 全量功能入口；小屏额外承载被收敛进来的顶栏按钮）
  const menu = (
    <div style={{ ...(menuXY
      ? { position: "fixed", top: menuXY.top, left: menuXY.left, maxWidth: menuXY.maxWidth }
      : { position: "absolute", top: "100%", right: 0, maxWidth: "92vw" }),
      zIndex: 100,
      display: "flex", flexDirection: "column", gap: 2, padding: 6, minWidth: 170,
      maxHeight: "80vh", overflowY: "auto",
      background: "var(--bg,#fff)", border: "1px solid var(--border,#d0d0d0)", borderRadius: 10,
      boxShadow: "0 4px 12px rgba(0,0,0,0.15)", fontSize: 12 }}>
      {/* ── 菜单单行化重排（2026-11-24，方案 docs/aiti-menu-single-row-plan.md §4.1/§5.4）：
       *    menuTop 注入（扩展动作/导出）→ 关闭排 → 浏览排（‹›遍历）→ 窗口排（钉住/新窗口/终端）
       *    → 保存组（保存/另存/下载）→ @ 组 → 查看组（重载/复制路径/复制内容）→ 整理组 → 元信息沉底。
       *    浏览/窗口排为「label+图标排」形态（同关闭排规格）；全部项条件渲染保持现状语义。── */}
      {(menuTop || []).map((a, i) => menuItem(a, "menuTop-" + i))}
      {(menuTop || []).length > 0 && divider}
      {/* Leading slot (git badge + change-view select) mirrored into the menu at every width
          (2026-12-20: narrow screens keep a one-icon ⇋ entry on the bar too, and the full
          cluster stays reachable here). Buttons and the view select close the menu once they
          act; the click that merely opens the select's native dropdown must NOT close it,
          hence the button-only click check plus a separate change handler. */}
      {leading ? (
        <>
          <div data-ext-leading-menu-row="1"
            onClick={(e: any) => { const el = e.target as Element; if (el && el.closest && el.closest("button")) setMenuOpen(false); }}
            onChange={() => setMenuOpen(false)}
            style={{ display: "flex", alignItems: "center", justifyContent: "flex-end", gap: 8, padding: "5px 10px" }}>{leading}</div>
          {divider}
        </>
      ) : null}
      {exportIconRow}
      {exportIconRow && divider}
      {closeIconRow}
      {closeIconRow && divider}
      {/* 浏览排：🔊 朗读当前文件（onSpeak 恒传时渲染）+ 上/下一文件（hasSibs && nav 才渲染）；
          点击关菜单同 menuItem——朗读继续（文件桶独立），不停读 */}
      {(hasSibs || props.onSpeak) && iconRow(t("浏览"), [
        props.onSpeak ? closeBtn(props.onSpeak, t("朗读当前文件（aiti-speek 跟读模式）"), <MiVolume size={16} />, 28, "speak") : null,
        nav ? closeBtn(() => nav.onStep(-1), t("上一个文件（同目录深度遍历）"), <MiChevronL size={16} />, 28, "nav-l") : null,
        nav ? closeBtn(() => nav.onStep(1), t("下一个文件（同目录深度遍历）"), <MiChevronR size={16} />, 28, "nav-r") : null,
      ], "row-browse")}
      {/* Window row: pin / new window / terminal / file manager (convention: file manager last) — render when any exists */}
      {(pin || props.onNewWindow || props.onTerminal || props.onOpenInFileManager) && iconRow(t("窗口"), [
        pin ? closeBtn(pin.toggle, pin.isPinned() ? t("取消钉住") : t("钉住"), pin.isPinned() ? <MiPinOff size={16} /> : <MiPin size={16} />, 28, "pin") : null,
        props.onNewWindow ? closeBtn(props.onNewWindow, t("在新窗口打开（独立查看窗口）"), <MiExternal size={16} />, 28, "nw") : null,
        props.onTerminal ? closeBtn(props.onTerminal, t("打开终端（当前文件所在目录；Unix=bash / Windows=PowerShell）"), <TerminalIcon size={16} />, 28, "term") : null,
        props.onOpenInFileManager ? closeBtn(props.onOpenInFileManager, t("在文件管理器打开（显示当前文件）"), <MiFolderOpen size={16} />, 28, "fm") : null,
      ], "row-window")}
      {(closeIconRow || (hasSibs || props.onSpeak) || pin || props.onNewWindow || props.onTerminal || props.onOpenInFileManager) && divider}
      {/* 保存组：保存 / 另存为 / 下载（重新加载移至查看组） */}
      {onSave && menuItem({ label: t("保存"), title: t("保存当前编辑内容（Ctrl+S）"), icon: <MiSave />, onClick: onSave })}
      {onSaveAs && menuItem({ label: t("另存为…"), title: t("把当前内容保存为新文件"), icon: <MiSaveAs />, onClick: onSaveAs })}
      {props.onDownload && menuItem({ label: t("下载文件"), icon: <MiDownload />, onClick: props.onDownload })}
      {(onSave || onSaveAs || props.onDownload) && divider}
      {/* @ 组：当前会话 / 新会话 */}
      {onMention && menuItem({ label: "@ " + t("到聊天"), title: mentionTitle || t("将当前文件写入聊天输入框"), icon: <MiAt />, onClick: onMention })}
      {onMentionNewSession && menuItem({ label: "@ " + t("到新会话"), title: t("新建会话并在输入框插入当前文件的 @ 引用"), icon: <MiAt />, onClick: onMentionNewSession })}
      {(onMention || onMentionNewSession) && divider}
      {/* 查看组：重新加载 / 复制路径 / 复制内容 */}
      {props.onReload && menuItem({ label: t("重新加载"), title: t("从磁盘重读最新内容（有未保存编辑时会先询问：合并/加载磁盘/保留）"), icon: <MiRefresh />, onClick: props.onReload })}
      {props.onCopyPath && menuItem({ label: t("复制路径"), icon: <MiCopy />, onClick: props.onCopyPath })}
      {props.onCopyContent && menuItem({ label: t("复制内容"), title: t("复制文件全部内容到剪贴板（超过 1MB 拒绝）"), icon: <MiClipboard />, onClick: props.onCopyContent })}
      {(props.onReload || props.onCopyPath || props.onCopyContent) && divider}
      {/* 整理组 */}
      {props.onRename && menuItem({ label: t("重命名..."), icon: <MiPencil />, onClick: props.onRename })}
      {props.onMove && menuItem({ label: t("移动到..."), title: t("把当前文件移到其他目录"), icon: <MiMove />, onClick: props.onMove })}
      {props.onOpenDir && menuItem({ label: t("在目录打开"), icon: <MiFolder />, onClick: props.onOpenDir })}
      {(props.onRename || props.onMove || props.onOpenDir) && divider}
      {/* 元信息沉底：文件信息 / 关于编辑器 */}
      {onFileInfo && menuItem({ label: t("文件信息"), title: t("查看文件大小 / 修改时间等信息"), icon: <MiInfo />, onClick: onFileInfo })}
      {about && menuItem({ label: t("关于编辑器…"), title: t("{name}——能力与限制", { name: about.name }), icon: <MiInfo />, onClick: () => setAboutOpen(true) })}
    </div>
  );

  return (
    <div
      ref={barRef}
      onContextMenu={(e) => {
        // Right-click anywhere on the toolbar: open the ⋯ menu at the pointer (fusion
        // contract — every toolbar action reachable from the context menu).
        e.preventDefault();
        e.stopPropagation();
        setMenuXY(clampedMenuPosAt(e.clientX, e.clientY, 230));
        setMenuOpen(true);
      }}
      style={compact ? { ...S.bar, flexWrap: "wrap", rowGap: 4 } : S.bar}>
      {/* 状态点 */}
      <span title={(dot && dot.title) || t("只读预览")}
        style={{ width: 7, height: 7, borderRadius: "50%", flexShrink: 0,
          background: (dot && dot.color) || "var(--border,#e0e0e0)" }} />
      {/* 文件名（完整路径进 title 悬浮）——信息紧随其后，长路径不再挤爆工具条 */}
      {/* compact: flex basis 40px — a wrapping flex container breaks lines at hypothetical sizes
          BEFORE shrinking, so the content-sized basis would otherwise push the tail (⋮) onto a
          second row on ordinary phones; the 40px basis keeps everything on one line and the item
          grows back up to its 42% cap within the line. */}
      {/* Filename grows to absorb ALL remaining toolbar space (no dead whitespace before
          the action cluster); CSS clips its tail when narrower than the full name. The
          inner span measures the text width for the squeeze/modes slack budget. */}
      <span ref={nameRef} style={{ ...S.path, flex: "1 1 0", minWidth: 40 }} title={filePath}>
        <span ref={nameTextRef} style={{ whiteSpace: "nowrap" }}>{filePath.split(/[\\/]/).pop() || filePath}</span>
      </span>
      {/* ‹› same-dir deep walk (squeeze L3 / compact: collapsed into the menu "browse" row) */}
      {nav && !compact && squeeze < 3 && (
        <div style={{ display: "flex", gap: 2, flexShrink: 0 }}>
          <button type="button" title={t("上一个文件（深度遍历）")} disabled={navDisabled}
            onClick={() => nav.onStep(-1)}
            style={{ ...(navDisabled ? S.btnD : S.btn), padding: "3px 9px", display: "inline-flex", alignItems: "center" }}><MiChevronL size={14} /></button>
          <button type="button" title={t("下一个文件（深度遍历）")} disabled={navDisabled}
            onClick={() => nav.onStep(1)}
            style={{ ...(navDisabled ? S.btnD : S.btn), padding: "3px 9px", display: "inline-flex", alignItems: "center" }}><MiChevronR size={14} /></button>
        </div>
      )}
      {hasSibs && !compact && squeeze < 3 && (
        <span title={sibIndex >= 0
          ? t("深度遍历共 {n} 个文件（仅文件，不含文件夹）", { n: nav!.siblings!.length })
          : t("当前文件不在遍历清单内，按路径序定位相邻文件（共 {n} 个）", { n: nav!.siblings!.length })}
          style={{ flexShrink: 0, color: sibIndex >= 0 ? "var(--text-dim,#888)" : "var(--text-muted,#aaa)", fontSize: 10, fontFamily: "var(--font-mono, ui-monospace, monospace)" }}>
          {posLabel}
        </span>
      )}
      {/* 信息位：类型 · 大小 · 时长 · 实时态（紧随文件名/‹›遍历之后） */}
      {infoAfterNav}
      {/* 通知（可收缩：行宽不够时自身省略号收敛，绝不把右侧按钮簇/⋮ 顶出可视区） */}
      {notice && <span style={{ color: notice.kind === "err" ? "var(--danger, #f87171)" : notice.kind === "ok" ? "var(--ok, #4ade80)" : "var(--warn, #f59e0b)", marginRight: 8, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: compact ? 90 : 160, flexShrink: 1, minWidth: 0 }}>{notice.text}</span>}
      {/* 模式切换（编辑/分栏/预览等）：空间足够（弹性占位实测）内联 tabs；挤不下才变下拉进一步省空间 */}
      {modes && !tiny && (
        <div style={{ display: "flex", gap: 4, flexShrink: 0 }}>
          {modes.items.map((m) => (
            <button key={m.value} type="button" title={(m.disabled ? m.disabledTitle : m.title) || undefined} disabled={m.disabled}
              onClick={() => modes.onChange(m.value)}
              style={m.disabled ? { ...S.btn, opacity: 0.45, cursor: "not-allowed", background: "transparent", border: "none", color: "var(--text-muted,#888)" }
                : modes.value === m.value
                  ? { ...S.btn, background: "var(--bg-selected,#eef2ff)" }
                  : { ...S.btn, background: "transparent", border: "none", color: "var(--text-muted,#888)" }}
            >{m.label}</button>
          ))}
        </div>
      )}
      {modes && tiny && curMode && (
        <div data-modes-dd="1" ref={modeAnchorRef} style={{ position: "relative", flexShrink: 0 }}>
          <button type="button" title={t("视图模式")} onClick={toggleMode}
            style={{ ...S.btn, padding: "3px 8px", gap: 3 }}>{curMode.label}<span style={{ fontSize: 9, lineHeight: 1, opacity: 0.7 }}>{modeOpen ? "▲" : "▼"}</span></button>
          {modeOpen && (
            <div style={{ ...(modeXY
              ? { position: "fixed", top: modeXY.top, left: modeXY.left, maxWidth: modeXY.maxWidth }
              : { position: "absolute", top: "100%", left: 0 }),
              zIndex: 100,
              display: "flex", flexDirection: "column", gap: 2, padding: 6, minWidth: 110,
              background: "var(--bg,#fff)", border: "1px solid var(--border,#d0d0d0)", borderRadius: 10,
              boxShadow: "0 4px 12px rgba(0,0,0,0.15)", fontSize: 12 }}>
              {modes.items.map((m) => {
                const cur = m.value === modes.value;
                return (
                  <button key={m.value} type="button" title={(m.disabled ? m.disabledTitle : m.title) || undefined} disabled={m.disabled}
                    onClick={() => { setModeOpen(false); modes.onChange(m.value); }}
                    style={{ ...S.btn, justifyContent: "flex-start", textAlign: "left", width: "100%",
                      background: "transparent", border: "none", padding: "5px 12px",
                      opacity: m.disabled ? 0.45 : 1, cursor: m.disabled ? "not-allowed" : "pointer",
                      fontWeight: cur ? 600 : 400, color: cur ? "var(--accent,#4f8ef7)" : "var(--text,#1a1a1a)" }}
                  >{m.label}{cur ? "  ✓" : ""}</button>
                );
              })}
            </div>
          )}
        </div>
      )}
      {/* left slot (static custom elements); narrow screens move the full cluster into the ⋯ menu
          and keep a one-icon compact form (leadingCompact, e.g. aiti-editor's ⇋ cycle button) on
          the bar so the compare entry stays one click away without opening the menu.
          Must be a ternary: `leading && !compact` evaluates to the boolean true when leading is an
          element (React then renders nothing) — the desktop badge vanished because of that. */}
      {!compact ? leading : (leadingCompact ? leadingCompact : null)}
      {/* 打开方式（▦，M0 多编辑器仲裁；多 provider 命中时才出现）：行点击=仅本次，★=设为默认 */}
      {openWith && openWith.items.length > 1 && (
        <div data-openwith-dd="1" ref={owAnchorRef} style={{ position: "relative", flexShrink: 0 }}>
          <button type="button" title={t("打开方式（本文件类型有多个编辑器）")} onClick={toggleOw}
            style={{ ...S.btn, padding: "3px 8px", fontSize: 13 }}>▦</button>
          {owOpen && (
            <div style={{ ...(owXY
              ? { position: "fixed", top: owXY.top, left: owXY.left, maxWidth: owXY.maxWidth }
              : { position: "absolute", top: "100%", right: 0 }),
              zIndex: 120,
              display: "flex", flexDirection: "column", gap: 1, padding: 6, minWidth: 240,
              background: "var(--bg,#fff)", border: "1px solid var(--border,#d0d0d0)", borderRadius: 10,
              boxShadow: "0 4px 12px rgba(0,0,0,0.15)", fontSize: 12 }}>
              <div style={{ padding: "3px 8px 5px", fontWeight: 600, fontSize: 11, color: "var(--text-dim,#888)" }}>
                {t("打开方式（★ = 设为默认）")}
              </div>
              {openWith.items.map((it) => (
                <div key={it.id}
                  title={it.active ? t("当前生效") : t("点击用此编辑器打开（仅本次）")}
                  onClick={() => { if (!it.active) { setOwOpen(false); openWith.onPick(it.id); } }}
                  style={{ display: "flex", alignItems: "center", gap: 6, padding: "5px 8px", borderRadius: 6,
                    cursor: it.active ? "default" : "pointer",
                    background: it.active ? "var(--bg-selected,#eef2ff)" : "transparent" }}
                  onMouseEnter={(e: any) => { if (!it.active) e.currentTarget.style.background = "var(--bg-hover,#f3f4f6)"; }}
                  onMouseLeave={(e: any) => { if (!it.active) e.currentTarget.style.background = "transparent"; }}>
                  <span style={{ flex: "1 1 auto", minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap",
                    fontWeight: it.active ? 600 : 400, color: it.active ? "var(--accent,#4f8ef7)" : "var(--text,#1a1a1a)" }}>
                    {t(it.displayName)}
                    {it.source ? <span style={{ color: "var(--text-dim,#888)", fontWeight: 400 }}> · {it.source}</span> : null}
                  </span>
                  <span title={it.badge.includes("✏️") ? (it.badge.includes("👁") ? t("预览 + 编辑") : t("编辑")) : t("预览")}
                    style={{ flexShrink: 0, fontSize: 11 }}>{it.badge}</span>
                  {it.active ? <span style={{ flexShrink: 0, color: "var(--accent,#4f8ef7)", fontSize: 11 }}>✓</span> : null}
                  <button type="button" title={it.isDefault ? t("当前默认（点击无变化）") : t("设为 {name} 为默认（持久化）", { name: t(it.displayName) })}
                    onClick={(e) => { e.stopPropagation(); if (!it.isDefault) { openWith.onSetDefault(it.id); setOwOpen(false); } }}
                    style={{ flexShrink: 0, border: "none", background: "transparent", cursor: "pointer", fontSize: 13,
                      color: it.isDefault ? "var(--warn, #f59e0b)" : "var(--text-muted,#aaa)", padding: "0 2px", lineHeight: 1 }}>
                    {it.isDefault ? "★" : "☆"}
                  </button>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
      {/* @ 提及（最高优先级：任何宽度恒留外面） */}
      {onMention && (
        <button type="button" title={mentionTitle || t("提及文件——将当前文件写入聊天输入框")}
          onClick={onMention}
          style={{ ...S.btn, padding: "2px 8px", fontSize: 13, flexShrink: 0, fontFamily: "inherit" }}>{"\u0040"}</button>
      )}
      {/* quick download (optional; squeeze L2 / compact: menu already has "download file") */}
      {props.downloadBtn && props.onDownload && !compact && squeeze < 2 && (
        <button type="button" title={t("下载文件")} onClick={props.onDownload}
          style={{ ...S.btn, padding: "3px 8px", fontSize: 13, flexShrink: 0 }}>⬇</button>
      )}
      {/* 右侧插槽（保存/扩展动作） */}
      {rightExtra}
      {/* open-in-new-window (squeeze L2 / compact: collapsed into the menu) */}
      {props.onNewWindow && !compact && squeeze < 2 && (
        <button type="button" title={t("在新窗口打开（独立查看窗口）")} onClick={props.onNewWindow}
          style={{ ...S.btn, padding: "3px 8px", display: "inline-flex", alignItems: "center", flexShrink: 0 }}><MiExternal size={14} /></button>
      )}
      {/* terminal quick open (squeeze L2 / compact: menu already has "open terminal") */}
      {props.onTerminal && !compact && squeeze < 2 && (
        <button type="button" title={t("打开终端（当前文件所在目录）")} onClick={props.onTerminal}
          style={{ ...S.btn, padding: "3px 8px", fontSize: 13, flexShrink: 0 }}>🖥</button>
      )}
      {/* export icon row (same group shape as close; strips at squeeze L2, the menu row keeps it) */}
      {exportActions && exportActions.length > 0 && !compact && squeeze < 2 && (
        <div data-ext-export-toolbar-row="1" style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          {exportActions.map((a, i) => closeBtn(a.onClick, a.title, a.icon, 22, a.key || "export-" + i))}
        </div>
      )}
      {/* close icon row (squeeze L1 strips it first: batch close is low-frequency and the menu
          has the same labelled row; compact collapses it the same way) */}
      {closeActions && !compact && squeeze < 1 && (
        <div data-ext-close-toolbar-row="1" style={{ display: "flex", alignItems: "center", gap: 2, flexShrink: 0 }}>
          {closeBtn(closeActions.left, t("关闭左侧"), <MiCloseLeft size={14} />)}
          {closeBtn(closeActions.self, t("关闭"), <MiX size={14} />)}
          {closeBtn(closeActions.right, t("关闭右侧"), <MiCloseRight size={14} />)}
          {closeBtn(closeActions.all, t("关闭全部"), <MiCloseAll size={14} />)}
        </div>
      )}
      {/* External file actions via editor-file-action topic (e.g. share file/selection).
          icon: plain string renders as text; { svg } renders as a 13px currentColor
          line icon (same form manifest declarative icons use). */}
      {getTopicItems<{ id: string; label: string; icon?: string | { svg: string }; onClick: (file: { filePath: string; selectionText?: string }) => void }>("editor-file-action").map((a) => (
        <button key={a.id} type="button" title={a.label}
          onClick={() => {
            const svc = extSvc<{ getSelectionText?: () => string }>("aiti-editor.selection");
            a.onClick({ filePath, selectionText: svc?.getSelectionText?.() });
          }}
          style={{ ...S.btn, padding: "3px 8px", fontSize: 13, flexShrink: 0 }}>
          {a.icon && typeof a.icon === "object" && typeof a.icon.svg === "string" ? (
            <svg width={13} height={13} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={1.7}
              strokeLinecap="round" strokeLinejoin="round" aria-hidden="true"
              dangerouslySetInnerHTML={{ __html: a.icon.svg }} />
          ) : (a.icon as string) || "↗"}
        </button>
      ))}
      {/* 更多菜单（⋮，2026-09-16 重排）：钉住 → 关闭排 → 上/下一文件 → 保存组 → @组 → 查看/整理/打开 */}
      <div data-more-dd="1" ref={menuAnchorRef} style={{ position: "relative", flexShrink: 0 }}>
        <button type="button" onClick={toggleMore}
          style={{ ...S.btn, padding: "4px 8px", fontWeight: 700 }} title={t("更多")}>⋮</button>
        {menuOpen && menu}
      </div>
      {/* 最右信息标签（compact 收进「文件信息」） */}
      {!compact && trailing}
      {/* 关于编辑器弹窗（⋯ 菜单触发；能力/限制/依赖/许可） */}
      {aboutOpen && about && (
        <div
          onClick={(e) => { if (e.target === e.currentTarget) setAboutOpen(false); }}
          style={{ position: "fixed", inset: 0, zIndex: 900, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.35)" }}
        >
          <div style={{ width: 430, maxWidth: "94vw", maxHeight: "86vh", overflowY: "auto", padding: "16px 18px", borderRadius: 12,
            background: "var(--bg,#fff)", border: "1px solid var(--border,#ddd)", boxShadow: "0 12px 40px rgba(0,0,0,0.25)", fontSize: 13 }}>
            <div style={{ display: "flex", alignItems: "baseline", gap: 8, marginBottom: 4 }}>
              <span style={{ fontWeight: 600, fontSize: 15 }}>{about.name}</span>
              {about.source ? <span style={{ fontSize: 11, color: "var(--text-dim,#888)" }}>{t("来自扩展 {src}", { src: about.source })}</span> : null}
            </div>
            <div style={{ fontFamily: "var(--font-mono,ui-monospace,monospace)", fontSize: 11, color: "var(--text-dim,#888)", marginBottom: 10, wordBreak: "break-all" }}>{about.id}</div>
            {about.summary && <div style={{ marginBottom: 12, lineHeight: 1.5 }}>{t(about.summary)}</div>}
            {(about.capabilities || []).length > 0 && (
              <>
                <div style={{ fontWeight: 600, fontSize: 12, margin: "10px 0 4px", color: "var(--text-dim,#888)" }}>{t("能力")}</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                  {about.capabilities!.map((c, i) => (
                    <div key={i} style={{ display: "flex", gap: 6, lineHeight: 1.45 }}>
                      <span style={{ color: "#16a34a", flexShrink: 0 }}>✓</span><span>{t(c)}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
            {(about.limits || []).length > 0 && (
              <>
                <div style={{ fontWeight: 600, fontSize: 12, margin: "12px 0 4px", color: "var(--text-dim,#888)" }}>{t("限制")}</div>
                <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                  {about.limits!.map((c, i) => (
                    <div key={i} style={{ display: "flex", gap: 6, lineHeight: 1.45 }}>
                      <span style={{ color: "#d97706", flexShrink: 0 }}>⚠</span><span>{t(c)}</span>
                    </div>
                  ))}
                </div>
              </>
            )}
            {(about.vendor || about.license) && (
              <div style={{ marginTop: 12, paddingTop: 8, borderTop: "1px solid var(--border,#eee)", fontSize: 11, color: "var(--text-dim,#888)" }}>
                {about.vendor ? <div>{t("实现：")}{about.vendor}</div> : null}
                {about.license ? <div>{t("许可：")}{about.license}</div> : null}
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end", marginTop: 12 }}>
              <button type="button" onClick={() => setAboutOpen(false)} style={{ display: "inline-flex", alignItems: "center", gap: 5, padding: "4px 12px",
                border: "1px solid var(--border,#d0d0d0)", borderRadius: 7, cursor: "pointer", background: "var(--bg-selected,#eef2ff)",
                color: "var(--text,#1a1a1a)", fontSize: 12, fontWeight: 500, fontFamily: "inherit" }}>{t("关闭")}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
