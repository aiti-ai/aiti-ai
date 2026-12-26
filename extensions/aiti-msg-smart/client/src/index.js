/**
 * aiti-msg-smart client — 消息智能（段落点击识别 → 弹层卡片动作条）
 *
 * 薄宿主扩展点：ctx.registerParagraphClick(handler)（core 广播段落点击事件 + setInline
 * 挂载点）。点击段落 → 弹层卡片，行为/样式对齐剥离前的 core QuoteReplyPopover：
 *   - question 区：每段 → 选项按钮（是/否/A/B/好，X，accent 高亮）或引用回复兜底（摘要）；
 *     多段/首段带选项时追加整段兜底引用
 *   - file 区：提取段落内路径（相对路径拼 cwd）→ /api/files 存在性校验 → 打开/定位两按钮
 *   - top row: external msg-popover-top-action providers rendered after the new-session button
 *     contract: registerTopicItem("msg-popover-top-action", { id, label, title?, onClick(text, cwd) })
 *   - provider 区：外部 msg-popover-action 主题 provider（aiti-cmd 命令识别等）
 *   - file section: external msg-file-action topic providers (e.g. aiti-msg-share)
 *     contract: registerTopicItem("msg-file-action", { id, label, title?, icon?, type?, order?, match(abs, isDir), onClick(abs, isDir) }) —
 *     the file card renders one button per matching item; providers own their gating.
 *     Row order: ascending `order` (built-ins: Open = 10, external default = 20, Reveal = 30 —
 *     see file-actions.js), so the default row reads Open → external (Share) → Reveal.
 *   - icons: every action button renders one (see ./action-icons.js). Provider actions
 *     resolve icon first, then type: icon {svg} inline markup | semantic name (copy/quote/
 *     new-session/share/file/folder-open/reveal/command/url/bookmark/code) | short text/emoji;
 *     type is the semantic fallback ("command" for aiti-cmd, "share" for msg-share).
 *     "icons/x.svg" asset paths are not resolvable inside cards — they degrade to type.
 *     Built-in buttons use fixed names: copy / quote / fill (plain insert, no `>`) /
 *     quote-line (per-segment quote) / new-session / file (open) / folder-open
 *     (directory) / reveal (locate) / url.
 *   - 复制全文：长段落附加动作
 * 异步（file 校验 / provider 识别）到达后重渲染同一卡片。
 * 「同一时刻只开一个」模块级 state（切段先关旧段、同段再点=关闭 toggle）。
 */
import {
  parseParagraph, formatQuote, summarizeSegment, extractFilePaths,
  extractUrls, mergeExternalRoots, candidatesFromRoots, selfNameCandidates,
  dirHintsFromPaths, candidatesFromDirHints,
} from "./recognize.js";
import { createQuickCopyTracker, pathAtOffset } from "./quick-copy.js";
import { FILE_ACTION_ORDER, sortFileActions } from "./file-actions.js";
import { ACTION_ICON_NODES, resolveActionIcon, actionIconReactAttrs } from "./action-icons.js";
import { actionToneStyle, toneStyle } from "./action-tones.js";
import { readToolCardExpanded, toolToggleIconName } from "./tool-card-state.js";
import { elToDom as miniToDom } from "./el-to-dom.js";
import { actionKey, keyedTitle, keyedAttrs, installCardKeys } from "./card-keys.js";
import { openNewSession } from "@aiti-ai/ext-shared/new-session-cwd";
import { copyText } from "@aiti-ai/ext-shared/clipboard";
import {
  analyzeUrl, maskUrl, suggestBasePath, normalizeStatus, defaultExposeProtocol,
  tunnelChoices, paramDefaults, buildExposeBody, composeResultUrls, isOpenableUrl,
  normalizeExposePresets, applyPresetConfig, presetConfigFromForm, suggestPresetName,
} from "./url-expose.js";

const state = { opening: null };

// ── 弹层按钮文本预算随视口宽度缩放（宽屏多显示，窄屏保守）──
// factor = 1（≤900px 手机/窄分屏）→ 2（≥1700px 宽屏）线性插值；
// 各截断预算（引用摘要 32 单位 / 选项 label 12 字 / URL 40 字符 / 动作按钮 maxWidth 220px）
// 原为硬编码常量——宽屏上按钮文本显示偏短（用户反馈），现统一按 factor 放宽。
function budgetFactor() {
  try {
    const vw = (rcx.win || window).innerWidth || 0;
    const t = Math.max(0, Math.min(1, (vw - 900) / (1700 - 900)));
    return 1 + t;
  } catch (e) { return 1; }
}

// ── 渲染上下文（跨文档渲染支持，aiti-editor markdown 预览集成用）──
// 弹层的 DOM 宿主默认是顶层文档/窗口（聊天路径行为零变化）；info.doc / info.win 可把它整体
// 搬到另一个同源文档（如预览 iframe）——弹层渲染进 iframe 内，坐标/滚动跟随/层叠全部自洽，
// 免去跨文档 rect 换算与宿主弹窗 z-index 竞争。同一时刻只开一个弹层（state.opening 模块级
// 单例），rcx 同生命周期；每次 ph 入口按 info 重设，缺省恒回落顶层。
let rcx = { doc: typeof document !== "undefined" ? document : null, win: typeof window !== "undefined" ? window : null };
function setRcx(info) {
  rcx = {
    doc: (info && info.doc) || (typeof document !== "undefined" ? document : null),
    win: (info && info.win) || (typeof window !== "undefined" ? window : null),
  };
  installCardKeys(rcx.doc);
}

// ── Action icons (data table: ./action-icons.js; one tree shared by the React and el-to-dom paths) ──
// SVG root props shared by every icon (lucide line style, currentColor follows the
// button text color: accent / muted / danger).
const ICON_SVG_PROPS = {
  viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
  strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round",
};

function svgIconEl(children, size, inner) {
  const props = {
    width: size, height: size,
    style: { flexShrink: 0 }, // text truncates first when the button hits maxWidth
    "aria-hidden": "true",
    ...ICON_SVG_PROPS,
  };
  if (inner) props.dangerouslySetInnerHTML = { __html: inner };
  const el = h("svg", props, ...(inner ? [] : [children]));
  if (el._store) el._store.validated = 1;
  return el;
}

/** Built-in semantic icon by table name ("copy" / "quote" / "reveal" / ...). */
function iconEl(name, size = 13) {
  const nodes = ACTION_ICON_NODES[name];
  if (!nodes) return null;
  return svgIconEl(nodes.map((n, i2) => h(n.tag, { key: i2, ...actionIconReactAttrs(n.attrs) })), size);
}

/**
 * Provider icon (external topic providers): item.icon first — {svg} inline markup /
 * semantic table name / short text (emoji) — then item.type (with fallbackType for
 * inline-code providers). Returns null when nothing applies; the button keeps its label.
 */
function providerIconEl(item, size = 13, fallbackType) {
  const res = resolveActionIcon(item, fallbackType);
  if (!res) return null;
  if (res.kind === "name") return iconEl(res.value, size);
  if (res.kind === "svg") return svgIconEl(null, size, res.value);
  return h("span", { style: { flexShrink: 0, fontSize: size - 1, lineHeight: 1 }, "aria-hidden": "true" }, res.value);
}

// Icon helpers above only need h — defined once register() runs (module load order).
let h = null;
function setH(hh) { h = hh; }

export default function register(ctx) {
  h = ctx.h;
  const { t } = ctx;
  // 客户端 t 查本扩展 manifest ui.i18n 表，未命中返回 key 原文（truthy）——
  // 把「命中值 === key / 非字符串」视为未命中返回空串，让下方 `tr(k) || 中文默认`
  // 兑底生效，避免按钮显示裸 key（files.openFolder 实证）
  const tr = (k) => {
    if (typeof t !== "function") return "";
    const v = t(k);
    return typeof v === "string" && v !== k ? v : "";
  };
  const T = {
    quote: tr("it.quote.label") || "引用",
    fill: tr("it.fill.label") || "填充",
    fillTip: tr("chat.fillTip") || "把该内容填入输入框（不带引用标记）",
    fillMsgTip: tr("chat.fillMsgTip") || "把这条消息填入输入框（不带引用标记）",
    quoteReply: tr("chat.quoteReply") || "引用回复",
    quoteFull: tr("chat.quoteFull") || "引用全文",
    quoteLine: tr("chat.quoteLine") || "引用单句",
    openFile: tr("i18n.openFile") || "打开文件",
    revealDir: tr("export.revealDir") || "定位目录",
    openFolder: tr("files.openFolder") || "打开文件夹", // 右侧 FolderViewer（display-only，不影响 cwd）
    copy: tr("chat.copy") || "复制",
    copied: tr("chat.copied") || "已复制",
    expand: tr("chat.expand") || "展开",
    collapse: tr("chat.collapse") || "收起",
    copyFail: tr("chat.copyFail") || "复制失败",
    quickMore: tr("quick.more") || "再点更多",
    share: tr("chat.share") || "分享",
    newSession: tr("chat.newSession") || "新会话",
    newSessionTip: tr("chat.newSessionTip") || "把该内容引用到新建会话的输入框（15 秒内有效）",
    openUrl: tr("chat.openUrl") || "新窗口打开",
    quoteMsgTip: tr("chat.quoteMsgTip") || "把这条消息引用到输入框",
    copyThought: tr("chat.copyThought") || "复制该行思考",
    copyCode: tr("chat.copyCode") || "复制该行代码",
    copySelection: tr("chat.copySelection") || "复制选中片段",
    copyPara: tr("chat.copyPara") || "复制整段文本",
    quoteThought: tr("chat.quoteThought") || "把该行思考引用到输入框",
    quoteCode: tr("chat.quoteCode") || "把该行引用到输入框",
    quoteSelection: tr("chat.quoteSelection") || "把选中片段引用到当前会话输入框",
    quotePara: tr("chat.quotePara") || "把整段引用到输入框",
    // URL confirmation + local expose (service-tunnels HTTP API)
    urlConfirmTitle: tr("url.confirm.title") || "链接",
    urlOpen: tr("url.confirm.open") || "打开链接",
    urlExpose: tr("url.confirm.expose") || "公开",
    urlBack: tr("url.confirm.back") || "返回",
    urlLocalHint: tr("url.confirm.localHint") || "本机/局域网地址",
    urlOpenBlocked: tr("url.confirm.openBlocked") || "浏览器拦截了新窗口，请复制链接后手动打开",
    exposeTitle: tr("url.expose.title") || "公开参数",
    exposeLoading: tr("url.expose.loading") || "正在读取 service-tunnels 配置…",
    exposeUnavailable: tr("url.expose.unavailable") || "未安装或未启用 service-tunnels",
    exposeMode: tr("url.expose.mode") || "方式",
    exposeProtocol: tr("url.expose.protocol") || "协议",
    exposeTunnel: tr("url.expose.tunnel") || "隧道",
    exposeProvider: tr("url.expose.provider") || "认证",
    exposeSite: tr("url.expose.site") || "站点",
    exposePort: tr("url.expose.port") || "端口",
    exposeBasePath: tr("url.expose.basePath") || "Base Path",
    exposeTunnelParams: tr("url.expose.tunnelParams") || "隧道参数",
    exposeAuthParams: tr("url.expose.authParams") || "认证参数",
    exposeAllowDownload: tr("url.expose.allowDownload") || "允许下载隧道工具",
    exposeRiskNone: tr("url.expose.riskNone") || "无认证公开到公网，我明白风险",
    exposeNeedRisk: tr("url.expose.needRisk") || "请先勾选「无认证公开到公网，我明白风险」",
    exposeOwnHost: tr("url.expose.ownHost") || "确认该地址属于本机",
    exposeNeedOwnHost: tr("url.expose.needOwnHost") || "请先勾选「确认该地址属于本机」",
    exposeSelfPort: tr("url.expose.selfPort") || "这是 pi-web 自身端口，建议用 Self 页签",
    exposeExisting: tr("url.expose.existing") || "已公开",
    exposeStop: tr("url.expose.stop") || "停止公开",
    exposeSubmit: tr("url.expose.submit") || "开始公开",
    exposeBusy: tr("url.expose.busy") || "公开中…",
    exposeResult: tr("url.expose.result") || "公开结果",
    exposeError: tr("url.expose.error") || "公开失败",
    exposeOpenPanel: tr("url.expose.openPanel") || "打开完整面板",
    exposeModeUnsupported: tr("url.expose.modeUnsupported") || "当前环境未检测到此能力，仍可尝试",
    exposeIpv6Manual: tr("url.expose.ipv6Manual") || "手动地址",
    exposeRiskHint: tr("url.expose.riskHint") || "公开会把本机服务发布到公网；没有认证时任何人可访问。",
    exposePortmap: tr("url.expose.portmap") || "路由器映射",
    exposeIpv6: tr("url.expose.ipv6") || "IPv6 地址",
    exposePreset: tr("url.expose.preset") || "方案",
    exposePresetHint: tr("url.expose.presetHint") || "选择已保存的方案直接带回全部配置；每次打开时自动回填上次使用的选项",
    exposePresetLastUsed: tr("url.expose.presetLastUsed") || "上次使用",
    exposePresetLastUsedNone: tr("url.expose.presetLastUsedNone") || "上次使用（暂无）",
    exposePresetSaveAs: tr("url.expose.presetSaveAs") || "另存为方案",
    exposePresetSaveAsHint: tr("url.expose.presetSaveAsHint") || "把当前表单选项保存为命名方案（敏感参数加密存储）",
    exposePresetSave: tr("url.expose.presetSave") || "保存",
    exposePresetCancel: tr("url.expose.presetCancel") || "取消",
    exposePresetNamePlaceholder: tr("url.expose.presetNamePlaceholder") || "方案名称",
    exposePresetDelete: tr("url.expose.presetDelete") || "删除",
    exposePresetDeleteHint: tr("url.expose.presetDeleteHint") || "删除该方案（表单内容保持不变）",
    exposePresetLoadFailed: tr("url.expose.presetLoadFailed") || "方案加载失败",
  };

  // ── quick copy first, smart popover second ──
  // First click on a code line / file path copies immediately (the common intent);
  // a second click on the same target within the window opens the full popover.
  // While any popover is open the click belongs to its toggle/switch logic ("pass").
  const quickTracker = createQuickCopyTracker();
  function quickAction(key) {
    if (state.opening || inlineCodeState.opening || selectionState.layer) return "pass";
    const action = quickTracker.hit(key);
    if (action === "open") clearQuickFeedback();
    return action;
  }

  let quickFlash = null, quickChip = null, quickFlashTimer = null, quickChipTimer = null, quickOutside = null;
  function clearQuickFeedback() {
    if (quickFlashTimer) { clearTimeout(quickFlashTimer); quickFlashTimer = null; }
    if (quickChipTimer) { clearTimeout(quickChipTimer); quickChipTimer = null; }
    if (quickFlash) { quickFlash.remove(); quickFlash = null; }
    if (quickChip) { quickChip.remove(); quickChip = null; }
    if (quickOutside) {
      (quickOutside.doc || document).removeEventListener("click", quickOutside.fn, true);
      quickOutside = null;
    }
  }

  /** Dispatch a marked click on the copied target: quick-copy handlers let it through,
   *  so the regular smart-popover path opens (including the core paragraph broadcast). */
  function openSmartFromQuick(target, x, y) {
    clearQuickFeedback();
    if (!target || !target.isConnected || typeof target.dispatchEvent !== "function") return;
    const W = (target.ownerDocument && target.ownerDocument.defaultView) || window;
    const ev = new W.MouseEvent("click", { bubbles: true, cancelable: true, button: 0, clientX: x, clientY: y });
    ev.__quickMore = true;
    target.dispatchEvent(ev);
  }

  /** Transient feedback: outline the copied target + a clickable "copied · more" pill.
   *  The pill opens the smart popover; a second click on the text does the same. */
  function flashQuickCopy(rect, ok, target, x, y) {
    const d = rcx.doc || document;
    const w = rcx.win || window;
    clearQuickFeedback();
    if (!rect) return;
    const tone = ok ? "var(--ok, #22c55e)" : "var(--danger, #ef4444)";
    const height = Math.max(1, rect.height || (rect.bottom - rect.top) || 1);
    const hl = d.createElement("span");
    hl.style.cssText = `position:fixed;left:${rect.left}px;top:${rect.top}px;width:${rect.width}px;height:${height}px;pointer-events:none;z-index:309;border-radius:3px;outline:2px solid ${tone};background:color-mix(in srgb, ${tone} 14%, transparent)`;
    d.body.appendChild(hl);
    const pill = d.createElement("div");
    pill.setAttribute("role", ok ? "button" : "status");
    const label = d.createElement("span");
    label.textContent = ok ? T.copied : T.copyFail;
    pill.appendChild(label);
    if (ok) {
      const more = d.createElement("span");
      more.textContent = T.quickMore + " ▸";
      more.style.cssText = "color:var(--accent);font-weight:600";
      pill.appendChild(more);
    }
    const left = Math.max(8, Math.min(rect.left, (w.innerWidth || 0) - 220));
    const top = Math.max(8, Math.min((rect.bottom || rect.top + height) + 4, (w.innerHeight || 0) - 30));
    pill.style.cssText = `position:fixed;left:${left}px;top:${top}px;z-index:320;pointer-events:auto;display:inline-flex;align-items:center;gap:6px;padding:3px 8px;font-size:11px;line-height:1.4;border-radius:6px;background:var(--bg);color:${tone};border:1px solid var(--border);box-shadow:0 2px 8px rgba(0,0,0,0.15);cursor:${ok ? "pointer" : "default"};user-select:none`;
    if (ok) {
      pill.addEventListener("click", (ev) => { ev.stopPropagation(); openSmartFromQuick(target, x, y); });
    }
    d.body.appendChild(pill);
    quickFlash = hl; quickChip = pill;
    quickFlashTimer = setTimeout(() => { hl.remove(); quickFlash = null; }, 900);
    quickChipTimer = setTimeout(() => { pill.remove(); quickChip = null; }, 4000);
    // Any click outside the pill drops it (registered next tick so this click doesn't).
    const fn = (ev) => { if (ev.target && pill.contains(ev.target)) return; clearQuickFeedback(); };
    setTimeout(() => {
      if (quickChip !== pill) return;
      d.addEventListener("click", fn, true);
      quickOutside = { doc: d, fn };
    }, 0);
  }

  /** Caret char offset inside root at viewport (x, y); -1 when the point misses it. */
  function textOffsetAt(root, x, y) {
    if (!root || !Number.isFinite(x) || !Number.isFinite(y)) return -1;
    const d = rcx.doc || document;
    let range = null;
    try {
      if (typeof d.caretRangeFromPoint === "function") range = d.caretRangeFromPoint(x, y);
      else if (typeof d.caretPositionFromPoint === "function") {
        const p = d.caretPositionFromPoint(x, y);
        if (p) { range = d.createRange(); range.setStart(p.offsetNode, p.offset); }
      }
    } catch (e) { range = null; }
    if (!range || !range.startContainer) return -1;
    const node = range.startContainer;
    if (node !== root && !root.contains(node)) return -1;
    try {
      const pre = d.createRange();
      pre.setStart(root, 0);
      pre.setEnd(node, range.startOffset);
      return pre.toString().length;
    } catch (e) { return -1; }
  }

  /** Viewport rect of the [start, end) char range inside root (fallback: the root itself). */
  function rangeRect(root, start, end) {
    try {
      const { startNode, startOff, endNode, endOff } = nodeOffsetsFor(root, start, end);
      const range = (rcx.doc || document).createRange();
      range.setStart(startNode, startOff);
      range.setEnd(endNode, endOff);
      const r = range.getBoundingClientRect();
      if (r && (r.width || r.height)) return r;
    } catch (e) {}
    return root.getBoundingClientRect();
  }

  /**
   * 「定位」= 右侧文件夹面板打开所在目录 **并选中该文件**。
   * 宿主 handleOpenFolder 走 aiti-folder dock 分支时忽略 select（只 present 目录不选中），
   * 选中须自己派发 folder-reveal；面板可能是 present 后才挂载——先写 __piFolderRevealLast
   * 供其挂载时重放（10s 内），与 aiti-editor「在目录打开」同链路。目录只打开自身。
   */
  function openFolderReveal(abs, isDir) {
    const dir = isDir ? abs : abs.split("/").slice(0, -1).join("/");
    if (typeof ctx.openFolder !== "function") {
      try { ctx.revealDir(abs); } catch (e) {} // 旧 host 兜底：左侧文件树 reveal
      return;
    }
    ctx.openFolder(dir, dir.split("/").pop() || abs.split("/").pop(), { select: true });
    if (isDir || !dir) return;
    const detail = { root: dir, target: abs };
    try {
      window.__piFolderRevealLast = { ...detail, ts: Date.now() };
      window.dispatchEvent(new CustomEvent("pi-web:folder-reveal", { detail }));
    } catch (e) {}
  }

  // features 启停（recognizer.*）——统一由 host 维护共享 store（manifest 已一次拉取）；
  // 此处实时读 ctx.getFeatures()，无独立请求/轮询；extman 改后 host patch store，下次读取即新值。
  function featureEnabled(fid) {
    const map = typeof ctx.getFeatures === "function" ? ctx.getFeatures() : {};
    return map[fid] !== false;
  }

  // ── 弹层卡片渲染（对齐剥离前 QuoteReplyPopover 的容器/按钮样式）──
  const cardStyle = {
    display: "flex", flexDirection: "column", gap: 3,
    marginTop: 4, width: "fit-content", maxWidth: "100%",
    background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 8,
    padding: 4, boxShadow: "0 4px 14px rgba(0,0,0,0.14)",
  };
  const optionBtnBase = {
    display: "inline-flex", alignItems: "center", gap: 4,
    padding: "3px 9px", fontSize: 12,
    borderWidth: 1, borderStyle: "solid", borderColor: "var(--border)",
    borderRadius: 6, cursor: "pointer", whiteSpace: "nowrap",
    maxWidth: "100%", overflow: "hidden", textOverflow: "ellipsis",
    transition: "background 0.12s, border-color 0.12s",
  };
  const actionBtnStyle = {
    display: "inline-flex", alignItems: "center", gap: 4,
    padding: "3px 9px", fontSize: 12,
    color: "var(--accent)", background: "color-mix(in srgb, var(--accent) 10%, transparent)",
    borderWidth: 1, borderStyle: "solid", borderColor: "var(--border)",
    borderRadius: 6, cursor: "pointer", whiteSpace: "nowrap",
    maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis",
  };

  // 锚点 rect：pre（代码/工具调用/结果行）→ 点击行矩形（计算样式实时取行高/内边距，
  //   各处 pre 字号规格不同也精确——与 core useCodeLineClick 同源算法）；
  //   其余（tr）→ 整块矩形。浮层 fixed 钉在锚点下方。
  function lineMetricsOf(el) {
    const cs = getComputedStyle(el);
    const fs = parseFloat(cs.fontSize) || 12;
    return { lineH: Math.max(1, parseFloat(cs.lineHeight) || Math.round(fs * 1.5)), padTop: parseFloat(cs.paddingTop) || 0 };
  }

  // 判断是否为「行级」可浮层锚点：tr / pre / edit 分栏 diff 格（core 标 data-diff-line）/
  // 思考块内容 div（core ThinkingBlock 标 data-thinking-content，v0.9.0 新思考 UI）
  function isLineEl(el) {
    return !!(el && (el.tagName === "TR" || el.tagName === "PRE" || (el.hasAttribute && (el.hasAttribute("data-diff-line") || el.hasAttribute("data-thinking-content")))));
  }

  // ── 工具调用卡（命令执行卡）── // cjk-ok
  // core 在卡片根标了 data-tool-call（MessageView ToolCallBlock）；行头按钮第二个 span 是 // cjk-ok
  // 调用预览（write/read/edit 的路径、bash 的命令，lib/tool-fields.ts toolInputPreview）。 // cjk-ok
  // 预览里的文件/命令不在正文点击的文本里（点击首行只拿到该行），把它并进文件识别源， // cjk-ok
  // 弹层才会出现这次调用所写/所读文件的打开/定位按钮；点标题预览本身也走同一套弹层。 // cjk-ok
  //
  // 旧核心（扩展单独部署、应用还没升级时）没有 data-tool-call，按行头结构兜底：卡片根 // cjk-ok
  // （7px 圆角 + overflow hidden）> 行 div > 按钮（≥2 个 span + 折叠箭头 svg）。思考块的 // cjk-ok
  // 按钮直接是根的子元素，用户消息卡片 12px 圆角且无行头按钮，都不会误判。 // cjk-ok
  function looksLikeToolCardRoot(node) {
    const st = node.style;
    if (!st || st.borderRadius !== "7px" || st.overflow !== "hidden") return false;
    const row = node.firstElementChild;
    if (!row || row.tagName !== "DIV") return false;
    const button = row.firstElementChild;
    if (!button || button.tagName !== "BUTTON") return false;
    let spans = 0;
    for (const child of button.children) if (child.tagName === "SPAN") spans++;
    return spans >= 2 && !!button.querySelector("svg");
  }

  function toolCallOf(el) {
    let root = el && el.closest ? el.closest("[data-tool-call]") : null;
    if (!root) {
      for (let node = el; node && node.nodeType === 1; node = node.parentElement) {
        if (looksLikeToolCardRoot(node)) { root = node; break; }
      }
    }
    if (!root || !root.closest || !root.closest("[data-chat-msg-role]")) return null; // 只管消息区内的卡片 // cjk-ok
    if (root.closest(".markdown-user-message")) return null;
    const row = root.firstElementChild;
    const button = row && row.tagName === "DIV" ? row.firstElementChild : null;
    if (!button || button.tagName !== "BUTTON") return null;
    const spans = [];
    for (const child of button.children) if (child.tagName === "SPAN") spans.push(child);
    if (spans.length < 2) return null;
    const preview = (spans[1].textContent || "").trim();
    return { root, button, previewSpan: spans[1], preview };
  }

  // 点击是否落在预览文字本身：行头按钮兼任展开/折叠，只有点中文字才转成弹层， // cjk-ok
  // 点工具名/留白/时长/箭头仍按原行为折叠卡片。 // cjk-ok
  function pointInText(el, x, y) {
    if (!el || !Number.isFinite(x) || !Number.isFinite(y)) return false;
    const box = el.getBoundingClientRect();
    if (x < box.left || x > box.right || y < box.top || y > box.bottom) return false;
    try {
      const range = (rcx.doc || document).createRange();
      range.selectNodeContents(el);
      for (const r of range.getClientRects()) {
        if (x >= r.left && x <= r.right && y >= r.top && y <= r.bottom) return true;
      }
    } catch (e) {}
    return false;
  }

  // pre 点击行定位：pre-wrap 自动换行时，像素行号会与逻辑行号错位（长行占多视觉行）。
  // 用 caretRangeFromPoint 取点击处文本偏移 → 数 \n 得逻辑行号；失败兑底像素行号。
  // 返回 { row, offset }：offset 供 anchorRect 取该逻辑行真实视觉矩形（换行行也准）。
  function clickedLineInfo(pre, clientX, clientY) {
    const d = rcx.doc || document;
    const caretFn = d.caretRangeFromPoint
      ? (x, y) => { try { return d.caretRangeFromPoint(x, y); } catch (e) { return null; } }
      : (d.caretPositionFromPoint
        ? (x, y) => { try { const p = d.caretPositionFromPoint(x, y); return p ? p.getRange() : null; } catch (e) { return null; } }
        : null);
    if (caretFn) {
      const range = caretFn(clientX, clientY);
      if (range && range.startContainer) {
        const node = range.startContainer;
        const off = range.startOffset;
        if (node === pre || (pre.contains && pre.contains(node))) {
          const offset = charOffsetWithin(pre, node, off);
          if (offset >= 0) {
            const text = pre.textContent || "";
            let line = 0;
            for (let i = 0; i < offset && i < text.length; i++) if (text.charCodeAt(i) === 10) line++;
            return { row: line, offset };
          }
        }
      }
    }
    // 兑底：未换行的等宽 pre 仍准确（offset=-1 → anchorRect 走像素路径）
    const rect = pre.getBoundingClientRect();
    const { lineH, padTop } = lineMetricsOf(pre);
    return { row: Math.floor((clientY - rect.top - padTop) / lineH), offset: -1 };
  }

  // 把 (node, offset) 映射成 root 内的绝对字符偏移（跨多个文本节点累加）
  function charOffsetWithin(root, node, offset) {
    if (node === root) {
      let total = 0;
      const kids = root.childNodes;
      for (let i = 0; i < offset && i < kids.length; i++) total += (kids[i].textContent || "").length;
      return total;
    }
    if (node.nodeType !== 3) return -1; // 非文本节点（caret 落元素边界）→ 兑底
    let total = 0;
    const walker = (rcx.doc || document).createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n = walker.nextNode();
    while (n) {
      if (n === node) return total + offset;
      total += n.textContent.length;
      n = walker.nextNode();
    }
    return -1;
  }

  // 逻辑行（charOffset 所在行，行首→行尾）的视觉矩形：换行行占多视觉行 → union getClientRects
  function lineRectAtOffset(pre, charOffset) {
    const text = pre.textContent || "";
    if (!text || charOffset < 0) return pre.getBoundingClientRect();
    let lineStart = charOffset;
    while (lineStart > 0 && text.charCodeAt(lineStart - 1) !== 10) lineStart--;
    let lineEnd = charOffset;
    while (lineEnd < text.length && text.charCodeAt(lineEnd) !== 10) lineEnd++;
    try {
      const { startNode, startOff, endNode, endOff } = nodeOffsetsFor(pre, lineStart, lineEnd);
      const range = (rcx.doc || document).createRange();
      range.setStart(startNode, startOff);
      range.setEnd(endNode, endOff);
      const rects = range.getClientRects();
      if (rects && rects.length) {
        let top = Infinity, bottom = -Infinity, left = Infinity, right = -Infinity;
        for (const r of rects) {
          if (r.top < top) top = r.top;
          if (r.bottom > bottom) bottom = r.bottom;
          if (r.left < left) left = r.left;
          if (r.right > right) right = r.right;
        }
        if (top === Infinity) return pre.getBoundingClientRect();
        return { top, left, bottom, width: right - left, height: Math.max(1, bottom - top) };
      }
    } catch (e) {}
    return pre.getBoundingClientRect();
  }

  // 把 [start, end) 字符偏移映射成 (startNode, startOff, endNode, endOff)
  function nodeOffsetsFor(root, start, end) {
    const walker = (rcx.doc || document).createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let n = walker.nextNode();
    let cur = 0;
    let startNode = null, startOff = 0, endNode = null, endOff = 0;
    while (n) {
      const nlen = n.textContent.length;
      if (startNode === null && cur + nlen > start) { startNode = n; startOff = start - cur; }
      if (cur + nlen >= end) { endNode = n; endOff = end - cur; break; }
      cur += nlen;
      n = walker.nextNode();
    }
    if (!startNode) { startNode = root; startOff = Math.min(start, root.childNodes.length); }
    if (!endNode) { endNode = root; endOff = Math.min(end, root.childNodes.length); }
    return { startNode, startOff, endNode, endOff };
  }

  // 锚点 rect：pre（优先用 caret 行矩形，兼容换行；否则像素行）/ data-diff-line（格矩形）/ tr（整块）/
  // data-thinking-content（同 pre 走 caret 行矩形——clickedLineInfo/lineRectAtOffset 只依赖 textContent 与几何，对纯文本 pre-wrap div 通用）
  function anchorRect(el, rowIndex) {
    if (el && el.__aitiClickedOffset != null && el.__aitiClickedOffset >= 0) {
      const r = lineRectAtOffset(el, el.__aitiClickedOffset);
      if (r) return r;
    }
    if (el && el.tagName === "PRE" && rowIndex != null) {
      const r = el.getBoundingClientRect();
      const { lineH, padTop } = lineMetricsOf(el);
      const y = r.top + padTop + rowIndex * lineH;
      return { top: y, left: r.left, bottom: y + lineH, width: r.width };
    }
    return el.getBoundingClientRect();
  }

  // ── 表格行（tr）/ 代码块行（pre）浮层状态：core 把 inline 节点 portal 到 body，扩展需自管定位——
  //    fixed 钉在锚点下方（scroll/resize 时跟随，对齐剥离前 core 的 floatPos 逻辑）。
  const floatState = { info: null, view: null };
  let floatListener = null;
  let floatResizeObserver = null;
  function removeFloatListener() {
    if (floatResizeObserver) { floatResizeObserver.disconnect(); floatResizeObserver = null; }
    if (!floatListener) return;
    (rcx.win || window).removeEventListener("scroll", floatListener, true);
    (rcx.win || window).removeEventListener("resize", floatListener);
    floatListener = null;
  }
  /** Re-fit the float card when its own size changes: async sections (the URL expose
   *  form) mount after the first placement and can grow the card past the viewport. */
  function observeFloatCard(cardEl, anchorEl, rowIndex) {
    if (typeof ResizeObserver === "undefined") return;
    if (floatResizeObserver) { floatResizeObserver.disconnect(); floatResizeObserver = null; }
    floatResizeObserver = new ResizeObserver(() => {
      if (!cardEl.isConnected) {
        if (floatResizeObserver) { floatResizeObserver.disconnect(); floatResizeObserver = null; }
        return;
      }
      placeFixedCard(cardEl, anchorRect(anchorEl, rowIndex));
    });
    floatResizeObserver.observe(cardEl);
  }
  function ensureFloatListener() {
    if (floatListener) return;
    const update = () => {
      if (!floatState.info || !floatState.view) return;
      const el = floatState.info.element;
      if (!el || !el.isConnected) return;
      const r = anchorRect(el, floatState.info.rowIndex);
      const top = r.bottom + 4;
      // 代码块行：滚动/缩放后行高亮重算（跟随行；卡片定位与高亮同锚）
      const v = floatState.view;
      if (isLineEl(el) && v.lineHighlight) {
        v.lineHighlight = { left: r.left, top: r.top, width: r.width, height: Math.max(1, r.bottom - r.top) };
      }
      // hover 子句高亮：滚动中鼠标未离开按钮（卡片 fixed 跟随），重算 rect 防脱锚
      if (v.hoverSeg) {
        v.hoverRects = findSegmentRects(el, v.hoverSeg);
      }
      // 滚动只挪卡片位置 + 重绘 overlay（不整卡重建——同 paintOverlay 注释的点击竞态）
      const cardEl = (rcx.doc || document).querySelector("[data-msg-smart-card]");
      if (cardEl && cardEl.style.position === "fixed") {
        placeFixedCard(cardEl, r);
      } else {
        const left = Math.max(8, Math.min(r.left, (rcx.win || window).innerWidth - 240));
        setInlineSafe(floatState.info, buildCardNode(floatState.info, floatState.view, { position: "fixed", top: r.bottom + 4, left, zIndex: 300 }));
      }
      paintOverlay(v);
    };
    floatListener = update;
    (rcx.win || window).addEventListener("scroll", update, true);
    (rcx.win || window).addEventListener("resize", update);
  }

  // 浮层卡片就位：先落锚点下方，再按实测尺寸做视口内钳制。水平钳制对 framed/聊天路径都生效
  // （按钮预算随视口放宽后，fixed 卡片可远超初始定位用的 240px 估宽——右侧锚点不按实测钳制 cjk-ok
  // 会右溢出视口）；垂直同样按实测高度钳制（放不下翻到锚点上方，再不行钳进视口，卡片内部 cjk-ok
  // 自滚）——URL 弹层的 expose 表单高达数百像素，锚点靠近视口底部时旧逻辑会让大半卡片挂在 cjk-ok
  // 视口外。framed 与聊天路径同一规则。 cjk-ok
  function placeFixedCard(cardEl, r) {
    const vw = (rcx.win || window).innerWidth;
    const vh = (rcx.win || window).innerHeight;
    let left = Math.max(8, Math.min(r.left, vw - 240));
    let top = r.bottom + 4;
    if (cardEl) {
      const cw = cardEl.offsetWidth || 0;
      if (cw) left = Math.max(8, Math.min(left, vw - 8 - cw));
      const ch = cardEl.offsetHeight || 0;
      if (ch && top + ch > vh - 8) {
        const up = r.top - ch - 8;
        top = up >= 8 ? up : Math.max(8, vh - 8 - ch);
      }
    }
    cardEl.style.top = top + "px";
    cardEl.style.left = left + "px";
    // cardStyle carries marginTop:4 for the in-flow sibling; a fixed card is already
    // offset from the anchor by r.bottom + 4, and the margin would push it 4px past the
    // clamped fit (bottom > viewport by exactly the margin).
    cardEl.style.marginTop = "0px";
  }

  // ── 高亮 overlay 独立层：点击行持久高亮（lineHighlight）+ hover 子句高亮（hoverRects）。
  //    必须与卡片 DOM 解耦——hover 高亮若走整卡重渲染，innerHTML 重建会在鼠标悬停按钮瞬间
  //    替换按钮节点，真实点击 mousedown/mouseup 目标被偷换 → click 丢失（划选弹层 url 按钮
  //    点不动的根因，2026-09 CDP 真实输入实测：hover 成功后 click 报 "Element no longer
  //    exists"；对照无 onMouseEnter 的复制按钮 hover+click 全通）。层 fixed 全屏 +
  //    pointer-events none，不挡卡片/页面交互；随弹层 view.close 一并移除。
  const overlayState = { layer: null };
  function ensureOverlayLayer() {
    if (!overlayState.layer || !overlayState.layer.isConnected) {
      const l = (rcx.doc || document).createElement("div");
      l.style.position = "fixed";
      l.style.left = "0"; l.style.top = "0"; l.style.right = "0"; l.style.bottom = "0";
      l.style.pointerEvents = "none";
      l.style.zIndex = "310";
      (rcx.doc || document).body.appendChild(l);
      overlayState.layer = l;
    }
    return overlayState.layer;
  }
  function paintOverlay(view) {
    if (!view || view.closed) return;
    const layer = ensureOverlayLayer();
    const rects = [...(view.lineHighlight ? [view.lineHighlight] : []), ...(view.hoverRects || [])];
    layer.innerHTML = "";
    for (const r of rects) {
      const s = (rcx.doc || document).createElement("span");
      s.style.cssText = "position:fixed;pointer-events:none;z-index:310;outline:2px solid var(--accent);background:color-mix(in srgb, var(--accent) 15%, transparent);border-radius:3px;box-shadow:0 0 0 1px rgba(0,0,0,0.06)";
      s.style.left = r.left + "px"; s.style.top = r.top + "px";
      s.style.width = r.width + "px"; s.style.height = r.height + "px";
      layer.appendChild(s);
    }
  }
  function clearOverlayLayer() {
    if (overlayState.layer) { overlayState.layer.remove(); overlayState.layer = null; }
  }

  // ── URL confirmation + local expose (service-tunnels HTTP API) ──
  // State lives on `view` because the card is rebuilt on every structural change;
  // text inputs update state without a rebuild so the caret is not stolen.
  const urlMonoStyle = { fontFamily: "var(--font-mono)", fontSize: 11 };
  const urlInputStyle = {
    padding: "3px 6px", fontSize: 11, background: "var(--bg)", color: "var(--text)",
    border: "1px solid var(--border)", borderRadius: 5, minWidth: 0, maxWidth: "100%",
  };
  const urlBtnStyle = {
    padding: "3px 9px", fontSize: 11, borderRadius: 6, cursor: "pointer",
    border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text)",
  };
  const urlPrimaryStyle = { ...urlBtnStyle, background: "var(--accent)", borderColor: "var(--accent)", color: "#fff", fontWeight: 600 };
  const urlDangerStyle = { ...urlBtnStyle, color: "var(--danger, #f87171)" };
  const urlGroupStyle = { display: "flex", flexDirection: "column", gap: 4, padding: "5px 7px", border: "1px solid var(--border)", borderRadius: 6 };
  const urlGroupTitle = { fontSize: 9.5, fontWeight: 600, color: "var(--text-dim)" };
  const apiPath = (p) => (typeof ctx.apiUrl === "function" ? ctx.apiUrl(p) : p);

  function localKindHint(kind) {
    return kind === "loopback" ? "loopback" : kind === "private" ? "LAN" : kind === "link-local" ? "link-local" : kind === "local-name" ? "mDNS" : "";
  }

  function openUrlTarget(view, url) {
    let win = null;
    try { win = (rcx.win || window).open("about:blank", "_blank"); } catch (e) {}
    if (!win) { view.urlOpenBlocked = true; view.rerender(); return; }
    try { win.opener = null; } catch (e) {}
    try { win.location.href = url; } catch (e) { try { win.location = url; } catch (e2) {} }
    view.urlOpenBlocked = false;
    view.rerender();
  }

  function copyUrlTarget(view, url) {
    copyText(url, rcx.doc || document).then((ok) => {
      if (view.closed) return;
      view.urlCopied = ok ? "ok" : "fail";
      view.rerender();
      setTimeout(() => { if (!view.closed) { view.urlCopied = null; view.rerender(); } }, 1500);
    });
  }

  function openUrlPanel(view, url, prev, keepExpose) {
    view.urlAsk = url;
    view.urlPrev = prev || null;
    if (!keepExpose) view.expose = null;
    view.urlCopied = null;
    view.urlOpenBlocked = false;
    view.setHold(true);
    view.rerender();
  }

  function closeUrlPanel(view) {
    if (view.urlPrev) { view.urlAsk = view.urlPrev; view.urlPrev = null; view.rerender(); return; }
    if (view.bareUrl) { view.close(); return; }
    view.urlAsk = null;
    view.expose = null;
    view.urlCopied = null;
    view.urlOpenBlocked = false;
    view.setHold(false);
    view.rerender();
  }

  function ensureExpose(view, analysis) {
    if (view.expose && !view.expose.unavailable && !view.expose.failed) return view.expose;
    const port = analysis.port;
    let lang = "en";
    try { lang = (rcx.doc && rcx.doc.documentElement && rcx.doc.documentElement.lang) || navigator.language || "en"; } catch (e) {}
    const ex = {
      open: true, loading: true, local: analysis.kind, port, status: null,
      form: null, existing: [], busy: false, error: null, result: null,
      ipv6Cands: null, ipv6Public: [], selfPort: null, unavailable: false,
      // Presets: same service-tunnels store as the Ports page.
      presets: [], lastUsedAt: null, presetId: "__last__", presetBusy: false,
      savePresetOpen: false, presetName: "",
    };
    view.expose = ex;
    view.rerender();
    Promise.allSettled([
      fetch(apiPath("/api/extensions/service-tunnels/status?lang=" + encodeURIComponent(lang)), { cache: "no-store" })
        .then((r) => { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); }),
      fetch(apiPath("/api/extensions/service-tunnels/status?detect=" + port), { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null)).catch(() => null),
      // Last-used preset is fetched in parallel (mirrors PortsTab's mount fetch; 404 when none).
      fetch(apiPath("/api/extensions/service-tunnels/status"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "preset-load", id: "__last__" }),
      }).then((r) => (r.ok ? r.json() : null)).catch(() => null),
    ]).then(([statusRes, detectRes, lastUsedRes]) => {
      if (view.closed || view.expose !== ex) return;
      ex.loading = false;
      if (statusRes.status !== "fulfilled") { ex.unavailable = true; view.rerender(); return; }
      const status = normalizeStatus(statusRes.value);
      const detect = detectRes.status === "fulfilled" && detectRes.value ? detectRes.value : null;
      ex.status = status;
      ex.selfPort = status.self && status.self.port ? Number(status.self.port) : null;
      ex.presets = status.exposePresets.presets;
      ex.lastUsedAt = status.exposePresets.lastUsedAt;
      const protocol = defaultExposeProtocol(analysis, detect && detect.protocol);
      const choices = tunnelChoices(status, protocol);
      const tunnel = choices.length ? choices[0].id : "cloudflared";
      const provider = status.providers.includes(status.defaultProvider) ? status.defaultProvider : "none";
      let pagePath = "";
      try { pagePath = (rcx.win || window).location.pathname; } catch (e) {}
      ex.form = {
        mode: "tunnel",
        protocol,
        tunnel,
        provider,
        site: "",
        port,
        basePath: suggestBasePath(analysis, status.self && status.self.port, status.self && status.self.basePath, pagePath),
        tunnelParams: paramDefaults(status.tunnelSchemas[tunnel]),
        providerParams: paramDefaults(status.authProviderSchemas[provider]),
        portmap: { method: "auto", gateway: "", externalPort: "", leaseSeconds: "" },
        ipv6: "auto", ipv6Manual: "",
        allowToolDownload: false,
        riskConfirm: false,
        ownHostConfirm: analysis.kind === "loopback",
      };
      // Restore the last-used preset like the Ports page does (saved choices win over
      // the port probe); apply it only when the preset store has a last-used record.
      const lastUsed = lastUsedRes.status === "fulfilled" && lastUsedRes.value && lastUsedRes.value.config ? lastUsedRes.value.config : null;
      if (ex.lastUsedAt && lastUsed) {
        ex.form = coerceFormToStatus(applyPresetConfig(ex.form, lastUsed), status);
        if (ex.form.mode === "ipv6") loadIpv6(view);
      }
      ex.existing = status.exposes.filter((e) => Number(e.port) === port);
      view.rerender();
    });
    return ex;
  }

  /** Keep a preset-filled form inside the host's current schema (removed tunnel/provider fall back). */
  function coerceFormToStatus(form, status) {
    if (!form || !status) return form;
    const choices = tunnelChoices(status, form.protocol);
    if (choices.length && !choices.some((c) => c.id === form.tunnel)) {
      form.tunnel = choices[0].id;
      form.tunnelParams = paramDefaults(status.tunnelSchemas[form.tunnel]);
    }
    if (form.protocol !== "tcp" && !status.providers.includes(form.provider)) {
      form.provider = status.providers.includes(status.defaultProvider) ? status.defaultProvider : "none";
      form.providerParams = paramDefaults(status.authProviderSchemas[form.provider]);
    }
    return form;
  }

  /** Load one preset (id or __last__) into the form; failures surface only for explicit picks. */
  function loadPreset(view, id) {
    const ex = view.expose;
    if (!ex || !ex.form || ex.presetBusy) return;
    ex.presetId = id;
    ex.presetBusy = true;
    view.rerender();
    fetch(apiPath("/api/extensions/service-tunnels/status"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "preset-load", id }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (view.closed || view.expose !== ex) return;
        ex.presetBusy = false;
        if (d && d.config) {
          ex.error = null;
          ex.form = coerceFormToStatus(applyPresetConfig(ex.form, d.config), ex.status);
          if (ex.form.mode === "ipv6") loadIpv6(view);
        } else if (id !== "__last__") {
          ex.error = (d && d.error) ? String(d.error) : T.exposePresetLoadFailed;
        }
        view.rerender();
      })
      .catch(() => {
        if (view.closed || view.expose !== ex) return;
        ex.presetBusy = false;
        if (id !== "__last__") ex.error = T.exposePresetLoadFailed;
        view.rerender();
      });
  }

  /** Save the current form as a named preset (same config shape as the Ports page). */
  function savePreset(view) {
    const ex = view.expose;
    if (!ex || !ex.form || ex.presetBusy) return;
    const name = String(ex.presetName || "").trim();
    if (!name) return;
    ex.presetBusy = true;
    ex.error = null;
    view.rerender();
    fetch(apiPath("/api/extensions/service-tunnels/status"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "preset-save", name, presetConfig: presetConfigFromForm(ex.form) }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (view.closed || view.expose !== ex) return;
        ex.presetBusy = false;
        if (d && d.error) {
          ex.error = String(d.error);
          view.rerender();
          return;
        }
        if (d && d.presets) ex.presets = normalizeExposePresets(d.presets).presets;
        if (d && d.saved && d.saved.id) ex.presetId = d.saved.id;
        ex.savePresetOpen = false;
        ex.presetName = "";
        view.rerender();
      })
      .catch((e) => {
        if (view.closed || view.expose !== ex) return;
        ex.presetBusy = false;
        ex.error = String(e);
        view.rerender();
      });
  }

  /** Delete the selected preset; the form keeps its values (same as the Ports page). */
  function deletePreset(view) {
    const ex = view.expose;
    if (!ex || ex.presetBusy || ex.presetId === "__last__") return;
    ex.presetBusy = true;
    ex.error = null;
    view.rerender();
    fetch(apiPath("/api/extensions/service-tunnels/status"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "preset-delete", id: ex.presetId }),
    })
      .then((r) => r.json())
      .then((d) => {
        if (view.closed || view.expose !== ex) return;
        ex.presetBusy = false;
        if (d && d.error) { ex.error = String(d.error); view.rerender(); return; }
        if (d && d.presets) ex.presets = normalizeExposePresets(d.presets).presets;
        ex.presetId = "__last__";
        view.rerender();
      })
      .catch((e) => {
        if (view.closed || view.expose !== ex) return;
        ex.presetBusy = false;
        ex.error = String(e);
        view.rerender();
      });
  }

  function loadIpv6(view) {
    const ex = view.expose;
    if (!ex || ex.ipv6Cands) return;
    fetch(apiPath("/api/extensions/service-tunnels/ipv6-addresses"), { cache: "no-store" })
      .then((r) => r.json())
      .then((d) => {
        if (view.closed || view.expose !== ex) return;
        ex.ipv6Cands = Array.isArray(d && d.addresses) ? d.addresses : [];
        ex.ipv6Public = Array.isArray(d && d.public) ? d.public : [];
        view.rerender();
      })
      .catch(() => {
        if (view.closed || view.expose !== ex) return;
        ex.ipv6Cands = [];
        view.rerender();
      });
  }

  function submitExpose(view) {
    const ex = view.expose;
    if (!ex || !ex.form || ex.busy) return;
    const f = ex.form;
    const port = Number(f.port);
    if (!Number.isInteger(port) || port < 1 || port > 65535) { ex.error = "port 1-65535"; view.rerender(); return; }
    if ((f.provider === "none" || f.protocol === "tcp") && !f.riskConfirm) { ex.error = T.exposeNeedRisk; view.rerender(); return; }
    if (ex.local && ex.local !== "loopback" && !f.ownHostConfirm) { ex.error = T.exposeNeedOwnHost; view.rerender(); return; }
    ex.busy = true;
    ex.error = null;
    ex.submittedBasePath = f.basePath;
    view.rerender();
    fetch(apiPath("/api/extensions/service-tunnels/status"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(buildExposeBody(f)),
    })
      .then((r) => r.json())
      .then((d) => {
        if (view.closed || view.expose !== ex) return;
        ex.busy = false;
        if (d && d.error) {
          ex.error = String(d.error);
        } else {
          ex.result = d;
          // The server records this successful expose as last-used.
          ex.lastUsedAt = Date.now();
          ex.presetId = "__last__";
          if (d && d.name) {
            ex.existing = [...ex.existing.filter((e) => e.name !== d.name), { name: d.name, port, url: d.url, mode: d.mode, running: true }];
          }
        }
        view.rerender();
      })
      .catch((e) => {
        if (view.closed || view.expose !== ex) return;
        ex.busy = false;
        ex.error = String(e);
        view.rerender();
      });
  }

  function stopExpose(view, name) {
    const ex = view.expose;
    if (!ex || !name) return;
    ex.busy = true;
    view.rerender();
    fetch(apiPath("/api/extensions/service-tunnels/status"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: "tunnel-stop", name }),
    })
      .then((r) => r.json())
      .then(() => {
        if (view.closed || view.expose !== ex) return;
        ex.existing = ex.existing.filter((e) => e.name !== name);
        if (ex.result && ex.result.name === name) ex.result = null;
        ex.busy = false;
        view.rerender();
      })
      .catch((e) => {
        if (view.closed || view.expose !== ex) return;
        ex.busy = false;
        ex.error = String(e);
        view.rerender();
      });
  }

  function openServiceTunnels(view, tab) {
    const port = Number((view.expose && view.expose.form && view.expose.form.port) || (analyzeUrl(view.urlAsk) || {}).port || 0);
    const closePopup = () => { try { if (view && typeof view.close === "function") view.close(); } catch (e) {} };
    const run = () => {
      let svc = null;
      try { svc = ctx.getExtService ? ctx.getExtService("service-tunnels.open-dialog") : null; } catch (e) {}
      if (typeof svc === "function") {
        try { svc(tab || "ports", port ? { port } : undefined); closePopup(); return; } catch (e) {}
      }
      if (view.expose) { view.expose.error = T.exposeUnavailable; view.rerender(); }
    };
    try {
      const p = ctx.ensureMaterialized ? ctx.ensureMaterialized("service-tunnels") : null;
      if (p && typeof p.then === "function") p.then(run, run); else run();
    } catch (e) { run(); }
  }

  function urlField(label, control, key) {
    return h("label", { key, style: { display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10, color: "var(--text-dim)", minWidth: 0, maxWidth: "100%" } },
      h("span", { style: { whiteSpace: "nowrap" } }, label), control);
  }
  function urlSelect(value, onChange, options, extra, props) {
    return h("select", { value: String(value ?? ""), onChange, style: { ...urlInputStyle, ...(extra || {}) }, ...(props || {}) },
      ...options.map((o) => h("option", { key: String(o.value), value: String(o.value) }, o.label)));
  }
  function urlTextInput(value, onValue, extra) {
    return h("input", {
      type: "text", value: String(value ?? ""), autoComplete: "off",
      onChange: (e) => onValue(e.target.value),
      onInput: (e) => onValue(e.target.value),
      style: { ...urlInputStyle, ...(extra || {}) },
    });
  }
  function urlCheck(checked, onChange, label, title, key) {
    return h("label", { key, style: { display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10, color: "var(--text-muted)", cursor: "pointer" }, title: title || "" },
      h("input", { type: "checkbox", checked: !!checked, onChange: (e) => onChange(!!e.target.checked), style: { accentColor: "var(--accent)" } }),
      label);
  }
  function schemaFields(specs, values, setValue, prefix) {
    const rows = [];
    for (const s of Array.isArray(specs) ? specs : []) {
      if (!s || typeof s.key !== "string") continue;
      const label = s.label || s.key;
      if (s.fixed) {
        rows.push(urlField(label, h("span", { style: { ...urlMonoStyle, color: "var(--text-muted)", wordBreak: "break-all" } }, String(s.value ?? values[s.key] ?? "-")), prefix + s.key));
        continue;
      }
      const v = values[s.key] !== undefined ? values[s.key] : (s.default !== undefined && s.default !== null ? s.default : "");
      if (Array.isArray(s.options) && s.options.length) {
        rows.push(urlField(label, urlSelect(v, (e) => setValue(s.key, e.target.value), s.options.map((o) => ({ value: o.value, label: o.label || o.value }))), prefix + s.key));
      } else if (s.type === "boolean") {
        rows.push(urlCheck(v === true || v === "true", (on) => setValue(s.key, on ? "true" : "false"), label, s.description || "", prefix + s.key));
      } else {
        rows.push(urlField(label, h("input", {
          type: s.type === "password" ? "password" : s.type === "number" ? "number" : "text",
          value: String(v ?? ""),
          placeholder: s.placeholder || "",
          // Keep the browser's credential manager from autofilling saved site logins into
          // tunnel params (e.g. the ngrok Authtoken password field paired with the site username).
          name: prefix + s.key,
          autoComplete: s.type === "password" ? "new-password" : "off",
          spellCheck: false,
          onChange: (e) => setValue(s.key, e.target.value),
          onInput: (e) => setValue(s.key, e.target.value),
          style: { ...urlInputStyle, width: s.type === "number" ? 80 : 150 },
        }), prefix + s.key));
      }
      if (s.description) rows.push(h("div", { key: prefix + s.key + "-desc", style: { fontSize: 9.5, color: "var(--text-dim)", marginLeft: 4 } }, s.description));
    }
    return rows;
  }

  function exposeSection(view) {
    const ex = view.expose;
    if (!ex) return [];
    if (ex.loading) return [h("div", { key: "ex-loading", style: { fontSize: 10.5, color: "var(--text-dim)" } }, T.exposeLoading)];
    if (ex.unavailable) return [h("div", { key: "ex-un", style: { fontSize: 10.5, color: "var(--text-dim)" } }, T.exposeUnavailable)];
    const f = ex.form;
    if (!f) return [];
    const nodes = [];
    nodes.push(h("div", { key: "ex-title", style: { display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
      h("span", { style: { fontSize: 10, fontWeight: 600, color: "var(--text-dim)" } }, T.exposeTitle),
      // Quick jump: open the service-tunnels panel directly and expand that port (the deep link is handled by openDialog({port}))
      h("button", { type: "button", style: { ...urlBtnStyle, padding: "2px 8px", fontSize: 10 }, title: `${T.exposeOpenPanel}: ${f.port}`,
        onClick: (e) => { e.stopPropagation(); openServiceTunnels(view, "ports"); } }, T.exposeOpenPanel)));
    // Presets: same dropdown / save-as / delete flow as the service-tunnels Ports page.
    const presetRow = [
      h("span", { key: "preset-label", style: { fontSize: 10, color: "var(--text-dim)" } }, T.exposePreset),
      h("select", {
        key: "preset-select", value: ex.presetId, disabled: ex.presetBusy, title: T.exposePresetHint,
        onChange: (e) => { loadPreset(view, e.target.value); },
        style: { ...urlInputStyle, flex: "1 1 120px", minWidth: 0, maxWidth: 230 },
      },
        h("option", { key: "__last__", value: "__last__" },
          ex.lastUsedAt ? `${T.exposePresetLastUsed}（${new Date(ex.lastUsedAt).toLocaleString()}）` : T.exposePresetLastUsedNone),
        ...ex.presets.map((p) => h("option", { key: p.id, value: p.id }, p.name))),
    ];
    if (ex.presetId !== "__last__") {
      presetRow.push(h("button", {
        key: "preset-delete", type: "button", disabled: ex.presetBusy, title: T.exposePresetDeleteHint,
        style: { ...urlDangerStyle, opacity: ex.presetBusy ? 0.6 : 1 },
        onClick: (e) => { e.stopPropagation(); deletePreset(view); },
      }, T.exposePresetDelete));
    }
    if (!ex.savePresetOpen) {
      presetRow.push(h("button", {
        key: "preset-save-as", type: "button", disabled: ex.presetBusy, title: T.exposePresetSaveAsHint,
        style: { ...urlBtnStyle, borderColor: "var(--accent)" },
        onClick: (e) => {
          e.stopPropagation();
          ex.savePresetOpen = true;
          ex.presetName = suggestPresetName(f);
          view.rerender();
        },
      }, "＋ " + T.exposePresetSaveAs));
    } else {
      presetRow.push(h("input", {
        key: "preset-name", type: "text", value: ex.presetName, autoComplete: "off",
        placeholder: T.exposePresetNamePlaceholder,
        onInput: (ev) => { ex.presetName = ev.target.value; },
        onChange: (ev) => { ex.presetName = ev.target.value; },
        onKeyDown: (ev) => {
          if (ev.key === "Enter") { ev.preventDefault(); savePreset(view); }
          else if (ev.key === "Escape") { ex.savePresetOpen = false; ex.presetName = ""; view.rerender(); }
        },
        style: { ...urlInputStyle, width: 120 },
      }));
      presetRow.push(h("button", {
        key: "preset-save", type: "button", disabled: ex.presetBusy, style: urlPrimaryStyle,
        onClick: (e) => { e.stopPropagation(); savePreset(view); },
      }, T.exposePresetSave));
      presetRow.push(h("button", {
        key: "preset-cancel", type: "button", style: urlBtnStyle,
        onClick: (e) => { e.stopPropagation(); ex.savePresetOpen = false; ex.presetName = ""; view.rerender(); },
      }, T.exposePresetCancel));
    }
    nodes.push(h("div", { key: "ex-preset", style: { display: "flex", gap: 5, alignItems: "center", flexWrap: "wrap" } }, ...presetRow));
    nodes.push(h("div", { key: "ex-risk", style: { fontSize: 10, color: "var(--warn, #b45309)" } }, T.exposeRiskHint));
    const caps = (ex.status && ex.status.exposeModes) || [];
    const modeOpts = ["tunnel", "proxy", "both", "portmap", "ipv6"].map((m2) => ({ value: m2, label: m2 }));
    nodes.push(h("div", { key: "ex-row1", style: { display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" } },
      urlField(T.exposeMode, urlSelect(f.mode, (e) => {
        f.mode = e.target.value;
        if (f.mode === "ipv6") loadIpv6(view);
        view.rerender();
      }, modeOpts, undefined, { disabled: f.protocol === "tcp" }), "mode"),
      urlField(T.exposeProtocol, urlSelect(f.protocol, (e) => {
        f.protocol = e.target.value;
        if (f.protocol === "tcp") f.mode = "tunnel";
        const choices = tunnelChoices(ex.status, f.protocol);
        if (choices.length && !choices.some((c) => c.id === f.tunnel)) {
          f.tunnel = choices[0].id;
          f.tunnelParams = paramDefaults(ex.status.tunnelSchemas[f.tunnel]);
        }
        view.rerender();
      }, [{ value: "http", label: "http" }, { value: "https", label: "https" }, { value: "tcp", label: "tcp" }]), "proto"),
      urlField(T.exposePort, h("input", {
        type: "number", min: 1, max: 65535, value: String(f.port), autoComplete: "off",
        onChange: (e) => { f.port = e.target.value; }, onInput: (e) => { f.port = e.target.value; },
        style: { ...urlInputStyle, width: 76 },
      }), "port")));
    if ((f.mode === "portmap" && caps.length && !caps.includes("portmap")) || (f.mode === "ipv6" && caps.length && !caps.includes("ipv6"))) {
      nodes.push(h("div", { key: "ex-cap", style: { fontSize: 9.5, color: "var(--warn, #b45309)" } }, T.exposeModeUnsupported));
    }
    if (f.mode === "tunnel" || f.mode === "both") {
      const choices = tunnelChoices(ex.status, f.protocol);
      nodes.push(h("div", { key: "ex-row2", style: { display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" } },
        urlField(T.exposeTunnel, urlSelect(f.tunnel, (e) => {
          f.tunnel = e.target.value;
          f.tunnelParams = paramDefaults(ex.status.tunnelSchemas[f.tunnel]);
          view.rerender();
        }, choices.map((c) => ({ value: c.id, label: c.id + (c.favorite ? " ★" : "") }))), "tunnel")));
      const specs = ex.status.tunnelSchemas[f.tunnel];
      if (specs && specs.length) {
        nodes.push(h("div", { key: "ex-tp", style: urlGroupStyle },
          h("div", { style: urlGroupTitle }, T.exposeTunnelParams),
          ...schemaFields(specs, f.tunnelParams, (k, v) => { f.tunnelParams[k] = v; }, "tp-")));
      }
    }
    if (f.protocol !== "tcp") {
      nodes.push(h("div", { key: "ex-row3", style: { display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" } },
        urlField(T.exposeProvider, urlSelect(f.provider, (e) => {
          f.provider = e.target.value;
          f.providerParams = paramDefaults(ex.status.authProviderSchemas[f.provider]);
          if (!ex.status.userManagers.includes(f.provider)) f.site = "";
          view.rerender();
        }, ex.status.providers.map((p) => ({ value: p, label: p === "none" ? "none (no auth)" : p }))), "provider")));
      if (ex.status.userManagers.includes(f.provider)) {
        nodes.push(urlField(T.exposeSite, urlSelect(f.site, (e) => { f.site = e.target.value; }, [{ value: "", label: "default" }, ...ex.status.sites.filter((s) => s !== "default").map((s) => ({ value: s, label: s }))]), "site"));
      }
      const authSpecs = ex.status.authProviderSchemas[f.provider];
      if (f.provider !== "none" && authSpecs && authSpecs.length) {
        nodes.push(h("div", { key: "ex-ap", style: urlGroupStyle },
          h("div", { style: urlGroupTitle }, T.exposeAuthParams),
          ...schemaFields(authSpecs, f.providerParams, (k, v) => { f.providerParams[k] = v; }, "ap-")));
      }
    }
    nodes.push(urlField(T.exposeBasePath, urlTextInput(f.basePath, (v) => { f.basePath = v; }, { width: 110 }), "bp"));
    if (f.mode === "portmap") {
      nodes.push(h("div", { key: "ex-pm", style: urlGroupStyle },
        h("div", { style: urlGroupTitle }, T.exposePortmap),
        h("div", { style: { display: "flex", flexWrap: "wrap", gap: 4, alignItems: "center" } },
          urlField("method", urlSelect(f.portmap.method, (e) => { f.portmap.method = e.target.value; }, [{ value: "auto", label: "auto" }, { value: "upnp", label: "UPnP" }, { value: "pcp", label: "NAT-PMP/PCP" }, { value: "ssh-router", label: "ssh-router" }]), "pm-method"),
          urlField("gateway", urlTextInput(f.portmap.gateway, (v) => { f.portmap.gateway = v; }, { width: 110 }), "pm-gw"),
          urlField("external", h("input", { type: "number", value: f.portmap.externalPort, onChange: (e) => { f.portmap.externalPort = e.target.value.replace(/\D/g, ""); }, onInput: (e) => { f.portmap.externalPort = e.target.value.replace(/\D/g, ""); }, style: { ...urlInputStyle, width: 70 } }), "pm-ext"),
          urlField("lease", h("input", { type: "number", value: f.portmap.leaseSeconds, onChange: (e) => { f.portmap.leaseSeconds = e.target.value.replace(/\D/g, ""); }, onInput: (e) => { f.portmap.leaseSeconds = e.target.value.replace(/\D/g, ""); }, style: { ...urlInputStyle, width: 70 } }), "pm-lease"))));
    }
    if (f.mode === "ipv6") {
      nodes.push(h("div", { key: "ex-v6", style: urlGroupStyle },
        h("div", { style: urlGroupTitle }, T.exposeIpv6),
        h("div", { style: { display: "flex", flexWrap: "wrap", gap: 4, alignItems: "center" } },
          urlSelect(f.ipv6, (e) => { f.ipv6 = e.target.value; if (f.ipv6 !== "auto") loadIpv6(view); view.rerender(); }, [
            { value: "auto", label: "auto" },
            ...((ex.ipv6Cands || []).map((a) => ({ value: a.address, label: `[${a.address}] (${a.iface}${ex.ipv6Public.includes(a.address) ? ", public" : ""})` }))),
            { value: "__manual", label: T.exposeIpv6Manual },
          ]),
          f.ipv6 === "__manual" ? urlTextInput(f.ipv6Manual, (v) => { f.ipv6Manual = v; }, { width: 160 }) : null)));
    }
    nodes.push(urlCheck(f.allowToolDownload, (on) => { f.allowToolDownload = on; }, T.exposeAllowDownload, "", "allow-dl"));
    if (f.provider === "none" || f.protocol === "tcp") nodes.push(urlCheck(f.riskConfirm, (on) => { f.riskConfirm = on; }, T.exposeRiskNone, "", "risk"));
    if (ex.local && ex.local !== "loopback") nodes.push(urlCheck(f.ownHostConfirm, (on) => { f.ownHostConfirm = on; }, T.exposeOwnHost, "", "own-host"));
    if (ex.selfPort && Number(f.port) === Number(ex.selfPort)) {
      nodes.push(h("div", { key: "ex-self", style: { fontSize: 10, color: "var(--warn, #b45309)", display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" } },
        T.exposeSelfPort,
        h("button", { type: "button", style: urlBtnStyle, onClick: (e) => { e.stopPropagation(); openServiceTunnels(view, "self"); } }, T.exposeOpenPanel)));
    }
    if (ex.existing.length) {
      nodes.push(h("div", { key: "ex-existing", style: { display: "flex", flexDirection: "column", gap: 3 } },
        h("div", { style: urlGroupTitle }, T.exposeExisting),
        ...ex.existing.map((e) => h("div", { key: "e-" + (e.name || e.url), style: { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" } },
          h("span", { style: { ...urlMonoStyle, wordBreak: "break-all", flex: 1, minWidth: 0 } }, e.url || e.name || ""),
          h("button", { type: "button", style: urlDangerStyle, onClick: (ev) => { ev.stopPropagation(); stopExpose(view, e.name); } }, T.exposeStop)))));
    }
    // The form is usually taller than the panel's capped height. Feedback placed after
    // the scroll area landed below the fold (clicking Expose looked like it did nothing:
    // validation hints and tunnel errors were rendered out of view). Keep the error /
    // result + submit row in a sticky footer so they always stay on screen.
    const footer = [];
    if (ex.error) footer.push(h("div", { key: "ex-err", "data-msg-smart-expose-feedback": "error", style: { fontSize: 10.5, color: "var(--danger, #f87171)", wordBreak: "break-word" } }, T.exposeError + ": " + ex.error));
    if (ex.result) {
      const urls = composeResultUrls(ex.result, view.urlAsk, ex.submittedBasePath !== undefined ? ex.submittedBasePath : f.basePath);
      if (urls.length) {
        footer.push(h("div", { key: "ex-res", "data-msg-smart-expose-feedback": "result", style: { display: "flex", flexDirection: "column", gap: 3 } },
          h("div", { style: urlGroupTitle }, T.exposeResult),
          ...urls.map((u) => h("div", { key: u, style: { display: "flex", gap: 4, alignItems: "center", flexWrap: "wrap" } },
            h("button", { type: "button", title: u, style: { ...urlMonoStyle, flex: 1, minWidth: 0, textAlign: "left", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 5, padding: "3px 6px", color: "var(--accent)", cursor: "pointer" }, onClick: (ev) => { ev.stopPropagation(); openUrlPanel(view, u, view.urlAsk, true); } }, u),
            h("button", { type: "button", style: urlBtnStyle, onClick: (ev) => { ev.stopPropagation(); copyUrlTarget(view, u); } }, T.copy)))));
      }
    }
    footer.push(h("div", { key: "ex-submit", style: { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" } },
      h("button", { type: "button", disabled: ex.busy, style: ex.busy ? { ...urlPrimaryStyle, opacity: 0.6, cursor: "default" } : urlPrimaryStyle, onClick: (e) => { e.stopPropagation(); submitExpose(view); } }, ex.busy ? T.exposeBusy : T.exposeSubmit),
      h("button", { type: "button", style: urlBtnStyle, onClick: (e) => { e.stopPropagation(); openServiceTunnels(view, "ports"); } }, T.exposeOpenPanel)));
    nodes.push(h("div", { key: "ex-foot", "data-msg-smart-expose-footer": "1", style: { position: "sticky", bottom: "-6px", margin: "auto -7px -6px", padding: "5px 7px 6px", background: "var(--bg)", borderTop: "1px solid var(--border)", display: "flex", flexDirection: "column", gap: 5, zIndex: 1 } }, ...footer));
    // data-msg-smart-interactive: the card container is globally pointer-events:none (click-through); this block
    // needs normal interaction (form controls, wheel scrolling) — the marker lets the injected stylesheet restore pointer-events:auto.
    return [h("div", { key: "expose-panel", "data-msg-smart-interactive": "1", style: { display: "flex", flexDirection: "column", gap: 5, padding: "6px 7px", border: "1px solid var(--border)", borderRadius: 6, background: "color-mix(in srgb, var(--bg-hover) 55%, transparent)", maxHeight: "min(58vh, 430px)", overflow: "auto" } }, ...nodes)];
  }

  function urlPanelSection(view) {
    const raw = view.urlAsk;
    if (!raw) return null;
    const info = analyzeUrl(raw);
    const shown = maskUrl(raw);
    const rows = [];
    rows.push(h("div", { key: "u-head", style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" } },
      h("span", { style: { fontSize: 10, fontWeight: 600, color: "var(--text-dim)" } }, T.urlConfirmTitle),
      info && info.local ? h("span", { style: { fontSize: 9, padding: "0 6px", borderRadius: 8, background: "color-mix(in srgb, var(--accent) 14%, transparent)", color: "var(--accent)" } }, localKindHint(info.kind) || T.urlLocalHint) : null));
    rows.push(h("div", {
      key: "u-text", "data-msg-smart-selectable": "1", title: shown,
      style: { ...urlMonoStyle, fontSize: 11.5, lineHeight: 1.45, wordBreak: "break-all", userSelect: "text", padding: "5px 7px", background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, maxHeight: 96, overflow: "auto" },
    }, shown));
    const btns = [
      h("button", { key: "copy", type: "button", title: keyedTitle(T.copy, "C"), ...keyedAttrs("C"), style: urlBtnStyle, onClick: (e) => { e.stopPropagation(); copyUrlTarget(view, raw); } }, iconEl("copy"), view.urlCopied === "ok" ? T.copied : view.urlCopied === "fail" ? T.copyFail : T.copy),
      isOpenableUrl(raw) ? h("button", { key: "open", type: "button", title: keyedTitle(T.urlOpen, "O"), ...keyedAttrs("O"), style: urlPrimaryStyle, onClick: (e) => { e.stopPropagation(); openUrlTarget(view, raw); } }, T.urlOpen) : null,
    ];
    if (info && info.local) btns.push(h("button", { key: "expose", type: "button", title: keyedTitle(T.urlExpose, "U"), ...keyedAttrs("U"), style: urlBtnStyle, onClick: (e) => { e.stopPropagation(); ensureExpose(view, info); } }, T.urlExpose));
    btns.push(h("button", { key: "back", type: "button", title: keyedTitle(T.urlBack, "B"), ...keyedAttrs("B"), style: urlBtnStyle, onClick: (e) => { e.stopPropagation(); closeUrlPanel(view); } }, T.urlBack));
    rows.push(h("div", { key: "u-btns", style: { display: "flex", flexWrap: "wrap", gap: 4 } }, ...btns));
    if (view.urlOpenBlocked) rows.push(h("div", { key: "u-blocked", style: { fontSize: 10, color: "var(--warn, #b45309)" } }, T.urlOpenBlocked));
    rows.push(...exposeSection(view));
    return h("div", { key: "url-panel", style: { display: "flex", flexDirection: "column", gap: 5, maxWidth: "100%" } }, ...rows);
  }

  // 卡片内容（不含定位包装）；overlayStyle 为 null 时 in-flow 渲染
  function buildCardNode(info, view, overlayStyle) {
    // Action button maxWidth follows the viewport (220..440): long URLs / file paths /
    // command names show more on wide screens and stay conservative on narrow ones.
    // Tones (./action-tones.js): content = the original pill; outbound/navigate/command/
    // toggle carry their own visual weight; danger/unavailable are modifiers read from
    // the provider item itself.
    const abStyle = { ...actionBtnStyle, maxWidth: Math.round(220 * budgetFactor()) };
    const toneBtnStyle = (tone, extra) => ({ ...abStyle, ...toneStyle(tone), ...(extra || {}) });
    const itemBtnStyle = (item, fallbackTone, extra) => ({ ...abStyle, ...actionToneStyle(item, fallbackTone).style, ...(extra || {}) });
    // Semantic sections: one 1px divider between sections (empty sections are skipped).
    const sections = [];
    if (view.urlAsk) sections.push(urlPanelSection(view));

    // ── 顶部固定：复制全文 + 引用全文 + 新会话引用（三按钮统一——点击段落/行/划选场景一致，
    //    永远最前，异步识别到达重渲染时位置不跳动）；代码块行 → 复制/引用该行；
    //    「新会话」把 fullText 以 `> ` 逐行引用投到新建会话 composer
    //    （通道收口 _shared/openNewSession，见 docs/pi-web-at-new-session-cwd-plan.md §4.5）
    sections.push(h("span", { key: "top-actions", style: { display: "flex", flexWrap: "wrap", gap: 4 } },
      h("button", {
        key: "copy-full", type: "button", title: keyedTitle(view.isThought ? T.copyThought : view.isCode ? T.copyCode : view.isSelection ? T.copySelection : T.copyPara, "C"), ...keyedAttrs("C"), style: toneBtnStyle("content"),
        onClick: (e) => { e.stopPropagation(); void copyText(view.fullText, rcx.doc || document); view.close(); },
      }, iconEl("copy"), T.copy),
      h("button", {
        key: "quote-full", type: "button", title: keyedTitle(view.isThought ? T.quoteThought : view.isCode ? T.quoteCode : view.isSelection ? T.quoteSelection : T.quotePara, actionKey("quote")), ...keyedAttrs(actionKey("quote")), style: toneBtnStyle("content"),
        onClick: (e) => { e.stopPropagation(); view.onPick(formatQuote(view.fullText)); },
      }, iconEl("quote"), T.quote),
      // Fill = insert the text itself (no `> ` quote markers) into the composer.
      h("button", {
        key: "fill-full", type: "button", title: keyedTitle(T.fillTip, "F"), ...keyedAttrs("F"), style: toneBtnStyle("content"),
        onClick: (e) => { e.stopPropagation(); view.onPick(view.fullText); },
      }, iconEl("fill"), T.fill),
      view.onNewSession && h("button", {
        key: "quote-new-session", type: "button", title: keyedTitle(T.newSessionTip, "N"), ...keyedAttrs("N"), style: toneBtnStyle("outbound"),
        onClick: (e) => { e.stopPropagation(); view.onNewSession(formatQuote(view.fullText)); },
      }, iconEl("new-session"), T.newSession),
      // ── Top-row extension point: actions rendered right after new-session in the
      // first row (e.g. share). Contract: registerTopicItem("msg-popover-top-action",
      // { id, label, title?, onClick(text, cwd) }). Providers own their gating.
      ...(() => {
        try {
          const items = typeof ctx.getTopicItems === "function" ? ctx.getTopicItems("msg-popover-top-action") : [];
          return items.map((a) => {
            const k = actionKey(a.id);
            return h("button", {
              key: "top-" + a.id, type: "button", title: keyedTitle(a.title || a.label, k), ...keyedAttrs(k), style: itemBtnStyle(a, "outbound"),
              onClick: (e) => { e.stopPropagation(); a.onClick(view.fullText, info.cwd); view.close(); },
            }, providerIconEl(a), a.label);
          });
        } catch { return []; }
      })(),
      // ── Tool-card fold (last in the row): label mirrors the card's current state.
      // Close the popover before pressing the header toggle — its capture-phase outside-click
      // guard would otherwise read the synthetic header click as an outside click. The header
      // stays the single toggle, so core keeps its expanded-set memory across remounts.
      view.toolHost && h("button", {
        key: "tool-toggle", type: "button",
        title: keyedTitle(view.toolExpanded ? T.collapse : T.expand, "E"), ...keyedAttrs("E"), style: toneBtnStyle("toggle"),
        onClick: (e) => {
          e.stopPropagation();
          const { root, button } = view.toolHost;
          view.close();
          if (!root || !button || !root.isConnected || !button.isConnected) return;
          try { button.click(); } catch { /* card gone mid-click: nothing to toggle */ }
        },
      }, iconEl(toolToggleIconName(view.toolExpanded)), view.toolExpanded ? T.collapse : T.expand),
    ));

    // ── question 区（紧跟复制/引用）：每段一行（选项或引用单句摘要）
    // 单段且无选项：引用单句 = 引用全文（顶部已有），跳过避免重复按钮
    const segNodes = [];
    let segKeyOffset = 0;
    for (let i = 0; i < view.segments.length; i++) {
      const seg = view.segments[i];
      if (view.segments.length === 1 && seg.options == null) continue;
      segNodes.push(h(SegmentRow, { key: "seg" + i, segment: seg, onPick: view.onPick, T, view, keyOffset: segKeyOffset }));
      segKeyOffset += seg.options ? seg.options.length : 1;
    }
    if (segNodes.length) sections.push(h("span", { key: "segments", style: { display: "flex", flexDirection: "column", gap: 3 } }, ...segNodes));

    // ── file section (shown after path validation): one action row per resolved path.
    //   Row order: ascending `order` (see file-actions.js) — built-ins bracket the
    //   external providers, so the default row reads Open → external (Share) → Reveal.
    if (view.paths.length) {
      // External file actions via topic extension point (msg-file-action).
      // Providers register at client boot; read synchronously at interaction time.
      const fileActions = typeof ctx.getTopicItems === "function"
        ? ctx.getTopicItems("msg-file-action") : [];
      sections.push(h("span", { key: "files", style: { display: "flex", flexWrap: "wrap", gap: 4 } },
        ...view.paths.map(({ path: abs, isDir }) => {
          const name = abs.split("/").pop() ?? abs;
          const entries = [];
          for (const a of fileActions) {
            let matched = false;
            try { matched = !a.match || a.match(abs, isDir); } catch { matched = false; }
            if (!matched) continue;
            entries.push({
              order: a.order,
              node: (() => {
                const k = actionKey(a.id || a.label);
                return h("button", {
                  key: "topic-" + (a.id || a.label), type: "button",
                  onClick: (e) => { e.stopPropagation(); a.onClick(abs, isDir); view.close(); },
                  title: keyedTitle(a.title || a.label, k), ...keyedAttrs(k), style: itemBtnStyle(a, "navigate"),
                }, providerIconEl(a), `${a.label}: ${name}`);
              })(),
            });
          }
          if (!isDir) entries.push({
            order: FILE_ACTION_ORDER.open,
            node: h("button", {
              key: "open", type: "button",
              onClick: (e) => { e.stopPropagation(); ctx.openFile(abs, name); view.close(); },
              title: keyedTitle(`${T.openFile}: ${abs}`, "O"), ...keyedAttrs("O"), style: toneBtnStyle("navigate"),
            }, iconEl("file"), `${T.openFile}: ${name}`),
          });
          entries.push({
            order: FILE_ACTION_ORDER.reveal,
            node: h("button", {
              key: "reveal", type: "button",
              // Reveal → open the right-hand folder viewer and select this file.
              // (The old path only hit the sidebar tree: it is rooted at cwd, the cwd
              // itself has no node, so files at the cwd root never highlighted.)
              // Label carries the file name — same-directory files stay distinct.
              onClick: (e) => {
                e.stopPropagation();
                openFolderReveal(abs, isDir);
                view.close();
              },
              title: keyedTitle(isDir ? T.openFolder : `${T.revealDir}: ${abs}`, "V"), ...keyedAttrs("V"), style: toneBtnStyle("navigate"),
            }, iconEl(isDir ? "folder-open" : "reveal"), isDir
              ? `${T.openFolder}: ${name}`
              : `${T.revealDir}: ${name}`),
          });
          return h("span", { key: abs, style: { display: "inline-flex", flexWrap: "wrap", gap: 4 } },
            ...sortFileActions(entries).map((x) => x.node));
        }),
      ));
    }

    // ── provider 区（外部 msg-popover-action：command 等）
    const actionBtns = [...view.providerActions, ...view.extraActions];
    if (actionBtns.length) {
      sections.push(h("span", { key: "providers", style: { display: "flex", flexWrap: "wrap", gap: 4, alignItems: "center" } },
        ...actionBtns.map((a) =>
          h("button", {
            key: a.id, type: "button",
            onClick: (e) => { e.stopPropagation(); a.onClick(view.fullText, info.cwd); if (!a.keepOpen) view.close(); },
            title: keyedTitle(a.title, actionKey(a.id)), ...keyedAttrs(actionKey(a.id)),
            // hover 高亮：优先 provider 给的精确匹配文本（match），无则退回 label（截断时可能匹配不到，自然降级不高亮）
            onMouseEnter: (e) => { if (view && view.element) highlightSegment(view, a.match || a.label); },
            onMouseLeave: () => { if (view) clearHighlight(view); },
            style: itemBtnStyle(a, "content"),
          }, providerIconEl(a), a.unavailable ? " ❌" : null, a.danger ? " ⚠" : null, a.label),
        ),
      ));
    }

    // Assemble sections: one 1px divider between sections (never above the top row;
    // empty sections are absent).
    const nodes = [];
    sections.forEach((s, i) => {
      if (i) nodes.push(h("span", { key: "sep" + i, "aria-hidden": "true", style: { borderTop: "1px solid var(--border)", opacity: 0.6, margin: "1px 0" } }));
      nodes.push(s);
    });

    // 关闭按钮（✕）——弹层右上角，沿用剥离前 UI 习惯
    // data-msg-smart-card：外部点击关闭判定标记；hover 卡片暂停自动消失计时
    const card = h("span", {
      "data-msg-smart-card": "1",
      style: { ...cardStyle, ...(overlayStyle || {}) },
      onMouseDown: (e) => {
        // Keep the source selection for button clicks, but never swallow the
        // default for form controls or selectable text (focus/caret/selection).
        const target = e.target;
        if (target && target.closest && target.closest("input,textarea,select,option,label,a,[data-msg-smart-selectable],[data-msg-smart-interactive]")) return;
        e.preventDefault();
      },
      onClick: (e) => e.stopPropagation(),
      onMouseEnter: () => { if (view.onCardEnter) view.onCardEnter(); },
      onMouseLeave: () => { if (view.onCardLeave) view.onCardLeave(); },
    }, ...nodes);
    // 高亮 overlay 已拆独立层（见 paintOverlay 注释）——卡片只含自身，hover/滚动不再重建整卡
    return card;
  }

  // 当前卡片重渲染引用（click handler 设置；hover 高亮异步触发用）
  let currentRender = null;

  // ── hover 子句高亮：在原文段落 DOM 里定位子句文本 → 矩形 overlay 圈选（不动原文 DOM）──
  function findSegmentRects(el, segText) {
    if (!el || !segText) return [];
    const full = el.textContent || "";
    let idx = full.indexOf(segText);
    let len = segText.length;
    if (idx < 0) { const st = segText.trim(); idx = full.indexOf(st); if (idx < 0) return []; len = st.length; }
    const end = idx + len;
    const walker = (rcx.doc || document).createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    let cur = 0;
    let startNode = null, startOff = 0, endNode = null, endOff = 0;
    while (node) {
      const nlen = node.textContent.length;
      if (startNode === null && cur + nlen > idx) { startNode = node; startOff = idx - cur; }
      if (cur + nlen >= end) { endNode = node; endOff = end - cur; break; }
      cur += nlen;
      node = walker.nextNode();
    }
    if (!startNode || !endNode) return [];
    try {
      const range = (rcx.doc || document).createRange();
      range.setStart(startNode, startOff);
      range.setEnd(endNode, endOff);
      return Array.from(range.getClientRects());
    } catch { return []; }
  }
  function highlightSegment(view, segText) {
    if (view.closed) return; // 弹层已关闭——不再重渲染复活旧卡片
    view.hoverSeg = segText; // 记录当前 hover 段（滚动重算 rect 用，防脱锚）
    view.hoverRects = findSegmentRects(view.element, segText);
    paintOverlay(view); // 只重绘 overlay 层——整卡重建会偷换正在悬停的按钮节点（见 paintOverlay 注释）
  }
  function clearHighlight(view) {
    if (view.closed) return;
    if (!(view.hoverRects && view.hoverRects.length) && !view.hoverSeg) return;
    view.hoverRects = [];
    view.hoverSeg = null;
    paintOverlay(view);
  }

  // 渲染完整弹层卡片：tr（表格行）/ pre（代码块行）→ fixed 钉在行下方并跟随滚动；p/li → in-flow sibling
  function renderCard(info, view) {
    // info.float：非行级元素也走 fixed 浮层（aiti-editor 预览 iframe 的 setInline 是 body 追加层，
    // in-flow 插入会掉到文档底部）。缺省 false → 聊天 p/li 仍走原 in-flow 兄弟插入。
    const isFloat = isLineEl(info.element) || !!info.float;
    if (isFloat) {
      floatState.info = info;
      floatState.view = view;
      ensureFloatListener();
      const el = info.element;
      const r = anchorRect(el, info.rowIndex);
      const left = Math.max(8, Math.min(r.left, (rcx.win || window).innerWidth - 240));
      // 代码块行/diff 格：点击行持久高亮（复用 overlay 圈选，hover 子句时叠加不互斥）
      if (isLineEl(el)) {
        view.lineHighlight = { left: r.left, top: r.top, width: r.width, height: Math.max(1, r.bottom - r.top) };
      }
      setInlineSafe(info, buildCardNode(info, view, { position: "fixed", top: r.bottom + 4, left, zIndex: 300 }));
      // 挂载后按实测尺寸二次就位（钳进视口，见 placeFixedCard） cjk-ok
      const cardEl = (rcx.doc || document).querySelector("[data-msg-smart-card]");
      if (cardEl) { placeFixedCard(cardEl, r); observeFloatCard(cardEl, el, info.rowIndex); }
      paintOverlay(view);
      return;
    }
    setInlineSafe(info, buildCardNode(info, view, null));
    paintOverlay(view);
  }

  function SegmentRow({ segment, onPick, T: TT, view, keyOffset = 0 }) {
    // Option rows = answer buttons; rows without options quote the segment itself (the
    // "quote line" fallback; summary budget widens with the viewport, 32..64 units).
    const options = segment.options ?? [{ label: `${TT.quoteLine}：${summarizeSegment(segment.text, Math.round(32 * budgetFactor()))}`, value: "" }];
    // hover 按钮 → 原文高亮圈出对应子句（仅无选项段有意义；选项段 hover 同样高亮段文本）
    const onEnter = (e) => {
      e.currentTarget.style.borderColor = "color-mix(in srgb, var(--accent) 45%, var(--border))";
      if (view && view.element) highlightSegment(view, segment.text);
    };
    const onLeave = (e) => {
      e.currentTarget.style.borderColor = "var(--border)";
      if (view) clearHighlight(view);
    };
    return h("span", { style: { display: "flex", flexWrap: "wrap", gap: 4 } },
      ...options.map((opt, j) => {
        const n = keyOffset + j + 1;
        const shortcut = n <= 9 ? String(n) : "";
        return h("button", {
          key: j, type: "button",
          // Option rows insert a quote of the paragraph followed by the answer: a question
          // that sits behind a premise ("已提交？… 要我 commit 吗？") loses that premise cjk-ok
          // without the quote. The fallback quote-line button (value "") quotes the
          // segment it summarizes.
          onClick: (e) => { e.stopPropagation(); onPick(formatQuote(segment.quote || segment.text, opt.value || undefined)); },
          title: keyedTitle((segment.quote || segment.text).slice(0, 60), shortcut), ...keyedAttrs(shortcut),
          style: {
            ...optionBtnBase,
            color: opt.value ? "var(--accent)" : "var(--text-muted)",
            background: opt.value ? "color-mix(in srgb, var(--accent) 10%, transparent)" : "var(--bg-hover)",
          },
          onMouseEnter: onEnter,
          onMouseLeave: onLeave,
          // Dedicated "quote-line" glyph (text lines + blockquote bar) — distinct from
          // the bubble "quote" used for full-text; option rows (yes/no/A/B) stay text-only.
        }, ...(segment.options == null ? [iconEl("quote-line")] : []), shortcut ? `${shortcut}. ` : null, opt.label);
      }),
    );
  }

  function setInlineSafe(info, node) {
    // A card that fails to build must not vanish silently (it did: a function-component child
    // blanked the popover right after the async path probe re-rendered it) — surface it in console.
    try { info.setInline(node); } catch (e) { try { console.error("[aiti-msg-smart] card render failed", e); } catch {} }
  }

  // 关闭时清浮层引用（tr/pre 卡片）：scroll/resize 监听不再更新已关闭卡片
  function clearFloat() {
    floatState.info = null;
    floatState.view = null;
    removeFloatListener();
  }

  // ── 迷你 React 元素 → DOM（委托场景无 react-dom：buildCardNode 产出的元素树
  //    （{type, props, children}）用 DOM API 重建挂到 body，复用整套卡片/浮层/高亮逻辑）
  // Implementation lives in ./el-to-dom.js (function components such as SegmentRow
  // must be expanded there — passing one to createElement throws and blanks the card).
  const elToDom = (node) => miniToDom(node, rcx.doc || document);

  // Code fences render gutter numbers as inline spans inside the <pre>
  // (react-syntax-highlighter: userSelect:none, but still in textContent). Reading them would
  // pollute quotes and path detection with the number ("1~/workspace/x.png", "1docs/x.md"),
  // so the line text is read from a clone without those spans. Line breaks are untouched, so
  // row indexes still match the caret-derived row; caret offsets keep using the live node.
  function preText(lineHost) {
    const raw = lineHost.textContent || "";
    if (!lineHost.querySelector || !lineHost.querySelector(".react-syntax-highlighter-line-number")) return raw;
    const clone = lineHost.cloneNode(true);
    for (const n of clone.querySelectorAll(".react-syntax-highlighter-line-number")) n.remove();
    return clone.textContent || "";
  }
  // pre 行点击委托层（扩展全权：无 core 行点击挂载）——弹层复用 buildCardNode + elToDom
  let lineClickSeq = 0;
  let paragraphHandler = null;
  // ── 划选互斥守卫：存在非折叠选区 → 本轮是「划选」而非「点击」，点击路径（段落/pre/diff）让行；
  //    选区折叠才是纯点击（todo-upstream T1：有选区 → 选中路径；选区折叠 → 点击路径）
  // winOverride：顶层委托监听（聊天路径）显式传 window——rcx 可能被上一次 framed 弹层
  // 指向 iframe，不能拿 iframe 的选区判断顶层点击。
  function selectionNonCollapsed(winOverride) {
    try {
      const win = winOverride || rcx.win || window;
      const sel = win.getSelection();
      return !!(sel && !sel.isCollapsed && sel.rangeCount > 0 && sel.toString().trim());
    } catch (e) { return false; }
  }

  // ── file path quick copy ──
  // A click landing on an extracted path (paragraph prose, table cell, tool-param
  // value cell) copies the path verbatim; a second click opens the smart popover.
  // Code hosts (pre / diff / thinking / inline code) are excluded: they have their
  // own click handlers with the same two-stage rule.
  try {
    document.addEventListener("click", (e) => {
      if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      if (e.__quickMore) return; // the pill asked for the smart popover: let the core paragraph click handle it
      if (selectionNonCollapsed(window)) return;
      let t = e.target;
      if (t && t.nodeType === 3) t = t.parentElement;
      if (!t || !t.closest) return;
      if (t.closest("[data-msg-smart-card], a, button, input, select, textarea, code, [contenteditable='true']")) return;
      if (t.closest("pre, [data-diff-line], [data-thinking-content], [data-tool-call]")) return;
      if (!t.closest("[data-chat-msg-role], .markdown-file-preview")) return;
      if (t.closest(".markdown-user-message")) return;
      const host = t.closest("p, li, td, th, h1, h2, h3, h4, h5, h6");
      if (!host) return;
      const root = t.closest("td, th") || host;
      const text = root.textContent || "";
      if (!text.trim()) return;
      const offset = textOffsetAt(root, e.clientX, e.clientY);
      if (offset < 0) return;
      // Links keep their own confirm panel: never steal a click that lands inside a URL.
      if (extractUrls(text).some((u) => {
        for (let i = text.indexOf(u); i >= 0; i = text.indexOf(u, i + 1)) {
          if (offset >= i && offset <= i + u.length) return true;
        }
        return false;
      })) return;
      const hit = pathAtOffset(text, offset);
      if (!hit) return;
      // One pending quick copy at a time (global key): the next quick-copy click opens
      // the popover. DOM-scoped keys broke when a streaming message re-rendered.
      if (quickAction("quick") !== "copy") return; // "pass" = popover toggle, "open" = next click → smart
      e.stopPropagation();
      const rect = rangeRect(root, hit.start, hit.end);
      copyText(hit.path, rcx.doc || document).then((ok) => flashQuickCopy(rect, ok, t, e.clientX, e.clientY));
    }, true);
  } catch (e) {}

  try {
    document.addEventListener("click", (e) => {
      if (selectionNonCollapsed(window)) return; // 划选结束后的 click 不误触弹层
      // target 可能是文本节点（纯文本 pre 如工具参数/结果）——textNode 无 closest，先取父元素
      let t = e.target;
      if (t && t.nodeType === 3) t = t.parentElement;

      // ── 工具调用卡标题：点中预览文字（调用路径/命令）→ 同一套弹层（复制/引用 + 文件按钮）； // cjk-ok
      //    点工具名/留白/箭头仍折叠卡片（按钮的展开行为不被劫持）── // cjk-ok
      const toolHeader = t && t.closest ? t.closest("button") : null;
      if (toolHeader && !(toolHeader.closest && toolHeader.closest(".markdown-user-message"))) {
        const tc = toolCallOf(toolHeader);
        if (tc && tc.button === toolHeader && tc.preview && pointInText(tc.previewSpan, e.clientX, e.clientY) && paragraphHandler) {
          e.stopPropagation();
          const r = tc.previewSpan.getBoundingClientRect();
          let layer = null;
          const info = {
            text: tc.preview,
            cwd: undefined,
            rect: { top: r.top, left: r.left, bottom: r.bottom, width: r.width },
            element: tc.previewSpan,
            rowIndex: null,
            float: true, // 行头不是行级元素，但仍钉在预览下方浮层 // cjk-ok
            paragraphId: `tool:${tc.root.__aitiToolId ?? (tc.root.__aitiToolId = ++lineClickSeq)}`,
            setInline: (node) => {
              const d = rcx.doc || document;
              if (!layer) { layer = d.createElement("div"); d.body.appendChild(layer); }
              layer.innerHTML = "";
              const dom = elToDom(node);
              if (dom) layer.appendChild(dom);
            },
            close: () => { if (layer) { layer.remove(); layer = null; } },
          };
          paragraphHandler(info);
          return;
        }
      }

      // ── edit 分栏 diff 格（core SplitDiffCellView 根 div 标 data-diff-line）──
      // 每格 = 一行代码（左=旧 / 右=新），点击引用/复制该格文本（行为同 pre 行）
      const diffCell = t && t.closest && t.closest("[data-diff-line]");
      if (diffCell) {
        if (!diffCell.closest("[data-chat-msg-role]")) return; // 只管消息区内的 diff 行（扩展面板同属性元素不劫持）
        if (diffCell.closest(".markdown-user-message")) return;
        const contentEl = diffCell.querySelector("span:last-of-type") || diffCell;
        const lineText = (contentEl.textContent || diffCell.textContent || "").replace(/^\u00a0$/, "").trim();
        if (!lineText || !paragraphHandler) return;
        e.stopPropagation();
        diffCell.__aitiLineId = diffCell.__aitiLineId ?? (++lineClickSeq);
        if (quickAction("quick") === "copy") {
          const r0 = diffCell.getBoundingClientRect();
          copyText(lineText, rcx.doc || document).then((ok) => flashQuickCopy(r0, ok, diffCell, e.clientX, e.clientY));
          return;
        }
        const r = diffCell.getBoundingClientRect();
        let layer = null;
        const info = {
          text: lineText,
          cwd: undefined,
          rect: { top: r.top, left: r.left, bottom: r.bottom, width: r.width },
          element: diffCell,
          rowIndex: null,
          paragraphId: `diff:${diffCell.__aitiLineId}`,
        setInline: (node) => {
          const d = rcx.doc || document;
          if (!layer) { layer = d.createElement("div"); d.body.appendChild(layer); }
          layer.innerHTML = "";
          const dom = elToDom(node);
          if (dom) layer.appendChild(dom);
        },
        close: () => { if (layer) { layer.remove(); layer = null; } },
      };
      paragraphHandler(info);
      return;
    }

      // ── 工具调用卡的参数区（core ToolFieldRows 的 <table> 行：file_path / content …）── // cjk-ok
      // 参数行不是 pre，也不走 core 段落广播；点这一行 = 与正文行相同的复制/引用弹层， // cjk-ok
      // 文件识别同样并入行头预览（点 file_path 行直接给出该文件的打开/定位）。 // cjk-ok
      // 值是多行 <pre> 的行交给下面的 pre 行点击，避免把整段参数内容塞进弹层。 // cjk-ok
      const fieldRow = t && t.closest ? t.closest("tr") : null;
      const fieldTable = fieldRow && fieldRow.closest ? fieldRow.closest("table") : null;
      if (fieldRow && fieldTable && fieldRow.closest("[data-chat-msg-role]") && !fieldRow.closest(".markdown-user-message")
        && !fieldRow.querySelector("pre")
        && !(t.closest && t.closest("button, a, input, select, textarea, [contenteditable='true'], [data-msg-smart-card]"))) {
        const tc = toolCallOf(fieldRow);
        // 只认 ToolFieldRows 的参数表：新 core 标了 data-tool-fields；旧核心（根上没有 // cjk-ok
        // data-tool-call）才按结构兜底——参数表在卡片根的直接子 div 里。新 core 上 // cjk-ok
        // 插件卡/网页卡即使结构相同也不劫持。 // cjk-ok
        const holder = fieldTable.parentElement;
        const isParamTable = tc && (fieldTable.hasAttribute("data-tool-fields")
          || (!tc.root.hasAttribute("data-tool-call") && holder && (holder === tc.root || holder.parentElement === tc.root)));
        if (isParamTable && paragraphHandler) {
          const text = (fieldRow.innerText || fieldRow.textContent || "").replace(/\s+/g, " ").trim();
          if (!text) return;
          e.stopPropagation();
          const r = fieldRow.getBoundingClientRect();
          const pid = tc.root.__aitiToolId ?? (tc.root.__aitiToolId = ++lineClickSeq);
          const rows = tc.root.querySelectorAll("tr");
          let rowIndex = 0;
          for (let i = 0; i < rows.length; i++) if (rows[i] === fieldRow) { rowIndex = i; break; }
          let layer = null;
          const info = {
            text,
            cwd: undefined,
            rect: { top: r.top, left: r.left, bottom: r.bottom, width: r.width },
            element: fieldRow,
            rowIndex: null,
            float: true, // 参数行不是行级元素，但仍钉在该行下方浮层 // cjk-ok
            paragraphId: `field:${pid}:${rowIndex}`,
            setInline: (node) => {
              const d = rcx.doc || document;
              if (!layer) { layer = d.createElement("div"); d.body.appendChild(layer); }
              layer.innerHTML = "";
              const dom = elToDom(node);
              if (dom) layer.appendChild(dom);
            },
            close: () => { if (layer) { layer.remove(); layer = null; } },
          };
          paragraphHandler(info);
          return;
        }
      }

      // ── pre 行点击（工具参数/结果/代码块）+ 思考块行点击 ──
      // 思考块：core ThinkingBlock 内容 div 标 data-thinking-content（v0.9.0 新思考 UI 不走
      // MarkdownBody，core 段落广播覆盖不到）→ 同一委托兑底，行为对齐 pre 行点击
      const lineHost = (t && t.closest && (t.closest("pre") || t.closest("[data-thinking-content]"))) || null;
      if (!lineHost) return;
      if (!lineHost.closest("[data-chat-msg-role]")) return; // 只管消息区内的代码块/思考块：扩展面板里的 pre 不劫持（stopPropagation 会吞宿主点击）
      if (lineHost.closest(".markdown-user-message")) return; // user 消息 pre 不弹层（同段落策略）
      const lines = preText(lineHost).split("\n");
      // 行号用 caret 定位：pre-wrap + break-all 下长行自动换行，像素行号会与逻辑行错位
      const { row, offset } = clickedLineInfo(lineHost, e.clientX, e.clientY);
      if (row < 0 || row >= lines.length) return;
      const lineText = lines[row].trim();
      if (!lineText) return;
      if (!paragraphHandler) return;
      e.stopPropagation(); // 阻止冒泡到段落点击（li 内 pre）
      lineHost.__aitiLineId = lineHost.__aitiLineId ?? (++lineClickSeq);
      // Two-stage click: copy the line first, open the popover on the next click in
      // this block (any row/word: the whole code block is the region).
      if (!e.__quickMore && quickAction("quick") === "copy") {
        const r0 = lineRectAtOffset(lineHost, offset);
        copyText(lineText, rcx.doc || document).then((ok) => flashQuickCopy(r0, ok, lineHost, e.clientX, e.clientY));
        return;
      }
      lineHost.__aitiClickedOffset = offset; // anchorRect 据此取该逻辑行真实视觉矩形（换行行也准）
      const rect = lineHost.getBoundingClientRect();
      let layer = lineHost.__aitiLayer;
      const info = {
        text: lineText,
        cwd: undefined,
        rect: { top: rect.top, left: rect.left, bottom: rect.bottom, width: rect.width },
        element: lineHost,
        rowIndex: row,
        paragraphId: `${lineHost.tagName === "PRE" ? "code" : "think"}:${lineHost.__aitiLineId}:${row}`,
        setInline: (node) => {
          const d = rcx.doc || document;
          if (!layer) { layer = lineHost.__aitiLayer = d.createElement("div"); d.body.appendChild(layer); }
          layer.innerHTML = "";
          const dom = elToDom(node);
          if (dom) layer.appendChild(dom);
        },
        close: () => {
          if (lineHost.__aitiLayer) { lineHost.__aitiLayer.remove(); lineHost.__aitiLayer = null; }
        },
      };
      paragraphHandler(info);
    }, true);
    // pre 可点击视觉契约（core 无 cursor 挂载，扩展注入）；弹层卡片容器点击穿透：
    //    fixed 卡片悬浮会遮挡锚点行下方 1-2 行（实测反馈「有的行可以点有的行不行」）——
    //    Container pointer-events:none: clicks on covered lines pass through and still open a new popover.
    //    But form controls / selectable text / blocks marked interactive must remain clickable: otherwise the expose form's
    //    select/input/checkbox are all click-through and the click lands below the card (the outside-click listener then closes the popover).
    const styleEl = document.createElement("style");
    styleEl.textContent = "pre { cursor: pointer; } [data-diff-line] { cursor: pointer; } [data-thinking-content] { cursor: pointer; } [data-msg-smart-card] { pointer-events: none; } "
      + "[data-msg-smart-card] button, [data-msg-smart-card] input, [data-msg-smart-card] select, [data-msg-smart-card] textarea, [data-msg-smart-card] option, [data-msg-smart-card] label, [data-msg-smart-card] a, [data-msg-smart-card] [data-msg-smart-selectable], [data-msg-smart-card] [data-msg-smart-interactive] { pointer-events: auto; }";
    document.head.appendChild(styleEl);
  } catch (e) {}

  // ── 超长多行文本（>3 段的列表）→ 只处理鼠标下的那一句 ── // cjk-ok
  // splitQuestions 把每个换行当独立 segment，预览里点整块列表（或划选长列表）会炸成 // cjk-ok
  // 19 行「引用单句」。超过 3 段时不枚举：用落点光标取所在句，复制/引用/新会话与识别 // cjk-ok
  // 都只作用于这一句（对齐聊天里点 li 只处理单条的行为）。 // cjk-ok
  function sentenceAtPoint(info) {
    const doc = (info && info.doc) || (typeof document !== "undefined" ? document : null);
    const p = info && info.click;
    if (!doc || !p || !Number.isFinite(p.x) || !Number.isFinite(p.y)) return "";
    let r = null;
    try {
      if (typeof doc.caretRangeFromPoint === "function") r = doc.caretRangeFromPoint(p.x, p.y);
      else if (typeof doc.caretPositionFromPoint === "function") {
        const c = doc.caretPositionFromPoint(p.x, p.y);
        if (c) { r = doc.createRange(); r.setStart(c.offsetNode, c.offset); r.collapse(true); }
      }
    } catch (e) { r = null; }
    if (!r || !r.startContainer) return "";
    let node = r.startContainer;
    if (node.nodeType === 3) node = node.parentElement;
    const host = (node && node.closest && node.closest("li, p, tr, h1, h2, h3, h4, h5, h6")) || node;
    const raw = (host && host.textContent) || "";
    if (!raw.trim()) return "";
    // 列表项/表格行本身就是「那一句」（列表逐项成行）：整项取用，不再按内部标点切 // cjk-ok
    const tag = host && host.tagName ? String(host.tagName).toUpperCase() : "";
    if (tag === "LI" || tag === "TR") return raw.replace(/\s+/g, " ").trim();
    let at = 0;
    try {
      const pre = doc.createRange();
      pre.setStart(host, 0);
      pre.setEnd(r.startContainer, r.startOffset);
      at = pre.toString().length;
    } catch (e) { at = 0; }
    at = Math.max(0, Math.min(at, raw.length));
    const boundary = (ch) => ch === "。" || ch === "！" || ch === "？" || ch === "；" || ch === ";" || ch === "!" || ch === "?" || ch === "\n";
    let s = 0;
    for (let i = at - 1; i >= 0; i--) if (boundary(raw[i])) { s = i + 1; break; }
    let e = raw.length;
    for (let i = at; i < raw.length; i++) if (boundary(raw[i])) { e = i + 1; break; }
    return raw.slice(s, e).replace(/\s+/g, " ").trim();
  }

  // 段落点击 handler：同步部分（question/summary）立即渲染，异步部分（file 校验 / provider 识别）到达后重渲染
  if (typeof ctx.registerParagraphClick === "function") {
    // hint：段落 hover 提示文案（core tip 视觉契约的文案来源——原「点击引用回复」）
    const ph = (info) => {
      setRcx(info); // 渲染上下文：info.doc/win 缺省顶层（聊天零变化）
      const { paragraphId, close, text, cwd, messageRole } = info;
      // Tool card the popover was opened from (header preview / body line / param row / diff
      // cell). Its header toggle stays the single source of truth; the first row only proxies it.
      // Paragraphs, standalone code blocks, selections, editor-preview containers → null.
      const toolHost = toolCallOf(info.element);
      // 能力裁剪（aiti-editor 预览等外部容器用 caps 关掉不适用的识别器；缺失回落 feature 开关）
      const capsOf = (key) => {
        const c = info && info.caps;
        return c && typeof c[key] === "boolean" ? c[key] : featureEnabled("recognizer." + key);
      };
      // 引用装饰（外部容器给引用文本加前缀，如 aiti-editor 的 @<file>#Lx-Ly 源码定位）
      const deco = (s) => (typeof info.decorateQuote === "function" ? info.decorateQuote(s) : s);
      // 划选收尾的 click 不开段落弹层（划选自身 info 走 isSelection 标记放行）；
      // 选区折叠后点击才走这里
      if (selectionNonCollapsed() && !info.isSelection) return;
      // user 消息段落不做识别弹层（core 已不广播；此处兑底防御）——只留固定引用按钮
      if (messageRole === "user" && !info.bareUrl) return;
      // 同段再点 = 关闭（toggle）
      if (state.opening && state.opening.pid === paragraphId) {
        state.opening.close();
        state.opening = null;
        clearFloat();
        return;
      }
      // 切段：先关旧段（同一时刻只开一个由本扩展自管）
      if (state.opening) {
        try { state.opening.close(); } catch (e) {}
        state.opening = null;
        clearFloat();
      }
      // 与 inline code 弹层互斥：开段落弹层前先关 code 弹层
      if (inlineCodeState.opening) {
        try { inlineCodeState.opening.close?.(); } catch (e) {}
        inlineCodeState.opening = null;
      }
      // 与划选弹层互斥：开段落弹层前先关选中弹层（同时只开一个；划选自身 info 不关——
      // openSelectionCard 已在其入口关过旧弹层，此处再关会误杀刚建的 layer/range）
      if (!info.isSelection) closeSelectionCard();

      let fullText = text;
      // 「新会话」引用：`> ` 逐行投递到新建会话 composer——通道收口 _shared/openNewSession
      // （pendingComposer 预填 + pi-web:new-session 一步到位；15s 时效/光标在末尾由 core 消费端把关）。
      // 三场景统一（段落点击/行点击/划选）；消息引用无目标目录 → targetDir 空即跳过 CWD 判定
      // （恒保持当前）；cwd 优先 info.cwd（core 广播），缺省 __piWebCwd。
      const onNewSession = (quote) => {
        const cwd2 = cwd || (typeof window !== "undefined" && window.__piWebCwd) || undefined;
        // The draft pad (aiti-session-draft) is the preferred destination: it keeps the
        // user in the current session and lets them keep collecting. Fall back to the
        // full new-session page when the pad is absent or cannot take a draft.
        let addedToPad = false;
        try {
          addedToPad = ctx.getExtService?.("aiti-session-draft.pad")?.add({
            text: deco(quote), cwd: cwd2, source: "msg-smart",
          }) === true;
        } catch (e) { addedToPad = false; }
        if (!addedToPad) try {
          openNewSession({
            text: deco(quote),
            targetDir: cwd2 || "", // 无目标目录 → resolve 恒返回当前 cwd（零 fetch）
            currentCwd: cwd2,
            apiUrl: (p) => (typeof ctx.apiUrl === "function" ? ctx.apiUrl(p) : p),
          }).catch(() => {});
        } catch (e) {}
        view.close();
      };
      // 引用动作：预填输入框后关闭弹层（按钮区无保留意义）；view 闭包延迟求值（调用时已定义）
      const onPick = (quote) => {
        try { ctx.appendText(deco(quote)); } catch (e) {}
        if (view) view.close();
      };
      let segments = capsOf("question") ? parseParagraph(text, { labelMax: Math.round(12 * budgetFactor()) }) : [];
      // 超过 3 段的多行文本（长列表）不逐句枚举：整卡只处理落点那一句 // cjk-ok
      if (segments.length > 3 && /\n/.test(text)) {
        const one = sentenceAtPoint(info);
        if (one) {
          fullText = one;
          segments = parseParagraph(one, { labelMax: Math.round(12 * budgetFactor()) });
        }
      }
      // 全空（无任何可渲染内容 + 无外部 provider）→ 关闭
      const view = {
        fullText, onPick, onNewSession, segments,
        paths: [], providerActions: [], extraActions: [], providerPending: 0,
        urlAsk: info.bareUrl || null, urlPrev: null, urlCopied: null, urlOpenBlocked: false, expose: null,
        holdDismiss: !!info.bareUrl, bareUrl: info.bareUrl || null,
        isCode: !!isLineEl(info.element),
        isThought: !!(info.element && info.element.hasAttribute && info.element.hasAttribute("data-thinking-content")),
        isSelection: !!info.isSelection,
        toolHost: toolHost ? { root: toolHost.root, button: toolHost.button } : null,
        toolExpanded: toolHost ? readToolCardExpanded(toolHost.root) : false,
        element: info.element,
        hoverRects: [],
        hoverSeg: null,
        lineHighlight: null,
        closed: false,
        onCardEnter: null, onCardLeave: null,
        // 关闭弹层：清 opening（防 toggle 残留）+ 浮层监听 + 自动消失定时器 + 外部点击监听 + inline 挂载
        close: () => {
          view.closed = true;
          clearDismiss();
          detachOutsideClose();
          if (state.opening && state.opening.pid === paragraphId) state.opening = null;
          clearFloat();
          clearOverlayLayer();
          try { close(); } catch (e) {}
        },
      };

      // ── 自动消失 + 点击外部关闭 ──
      const DISMISS_MS = 10000;
      let dismissTimer = null;
      let outsideHandler = null;
      const clearDismiss = () => { if (dismissTimer) { clearTimeout(dismissTimer); dismissTimer = null; } };
      const armDismiss = () => {
        clearDismiss();
        if (view.holdDismiss) return; // URL panel / expose form holds the card open
        dismissTimer = setTimeout(() => {
          if (view.holdDismiss) return;
          // 触发瞬间鼠标仍悬停在卡片/按钮上（含卡片重渲染后场景）→ 顺延计时不消失
          if ((rcx.doc || document).querySelector("[data-msg-smart-card]:hover")) { armDismiss(); return; }
          try { view.close(); } catch (e) {}
        }, DISMISS_MS);
      };
      const detachOutsideClose = () => {
        if (outsideHandler) { (rcx.doc || document).removeEventListener("click", outsideHandler, true); outsideHandler = null; }
      };
      view.onCardEnter = clearDismiss; // hover 卡片期间暂停计时
      view.onCardLeave = () => { if (!view.closed) armDismiss(); }; // 离开后重新计时
      // Same-gesture closing click: the selection path opens the card on mouseup, and the
      // browser fires one more click right after (target = drag start/end common ancestor,
      // e.g. ul/ol for a cross-item selection — NOT in the leaf-block whitelist below),
      // which would close the card the instant it opens. Paragraph path is unaffected by
      // this window (its click target is always in the whitelist); it just doubles the guard.
      const openedAt = Date.now();
      // 点弹层与锚点段落以外的区域 → 关闭（段落间切换/toggle 由上方 ph 主逻辑统一处理，这里不抢）
      outsideHandler = (e2) => {
        if (Date.now() - openedAt < 200) return; // same-gesture click right after mouseup-open
        let t2 = e2.target;
        if (t2 && t2.nodeType === 3) t2 = t2.parentElement;
        if (t2 && t2.closest && t2.closest("[data-msg-smart-card]")) return;
        if (t2 && t2.closest && t2.closest("p,li,tr,h1,h2,h3,h4,h5,h6,pre,[data-thinking-content]")) return;
        try { view.close(); } catch (e) {}
      };
      (rcx.doc || document).addEventListener("click", outsideHandler, true);

      const render = () => renderCard(info, view);
      currentRender = render;
      view.rerender = render;
      view.setHold = (on) => { view.holdDismiss = !!on; if (on) clearDismiss(); else armDismiss(); };

      // file 校验（异步）：相对路径拼 cwd，走 POST /api/files/get 的 probe 模式存在性探测。
      //   probe 命中返回 {exists:true, isDir}（目录/文件一次判明，替代旧 meta/list 双试）；
      //   未命中返回 200 {exists:false}——不产生 4xx（浏览器 console 无噪音），只显示存在的文件按钮。
      //   ~/ 前缀保留交给服务端展开（core /api/files 支持）；./ 剥掉拼 cwd。
      //   主 cwd 未命中 → 跨仓分辨（aiti-git-trace services.trace 服务出口协作）：
      //   AI 把文件写到 cwd 外的仓（如 ~/workspace/pi-web）但消息里只说 docs/x.md 时，
      //   用会话识别仓/workspace 关注路径作为补充分辨基逐根重试。惰性单飞：同一次点击
      //   最多发一次 resolve-roots；未装/禁用 aiti-git-trace → 空数组静默降级（行为与无跨仓分辨一致）。
      if (capsOf("file")) {
        // 上限 6：lenient 二次提取（空格/全角标点文件名）会在 strict 碎片候选之后追加  // cjk-ok
        // 整名候选，碎片探测 404 后整名命中；上限太窄会让多文件消息的真路径被挤出探测窗口  // cjk-ok
        // 工具调用卡：点击正文行时把行头预览（本次调用的路径/命令）一并识别——首行里没有 // cjk-ok
        // 路径也能给出该文件的打开/定位；行内已有路径时去重由下方的 uniq 处理。 // cjk-ok
        const card = toolCallOf(info.element);
        const fileText = card && card.preview ? `${text}\n${card.preview}` : text;
        // Message-level directory context: the message element (not just the clicked
        // paragraph) is where a screenshot folder or code-block path is named once and
        // then reused as bare file names. Capped: long AI replies stay cheap to scan.
        const msgEl = info.element && info.element.closest
          ? info.element.closest("[data-chat-msg-role], .markdown-file-preview") : null;
        const messageText = () => {
          const full = msgEl && typeof msgEl.textContent === "string" ? msgEl.textContent : fileText;
          return full.length > 200000 ? full.slice(0, 200000) : full;
        };
        const all = extractFilePaths(fileText).slice(0, 6);
        if (all.length) {
          // cwd 兜底：段落广播可能不带 cwd（pre/diff 行点击）——落到全局 __piWebCwd
          // （与 onNewSession/划选路径同源），保证相对路径拼接与自引用消歧在行点击场景也可用
          const resCwd = cwd || (typeof window !== "undefined" && window.__piWebCwd) || undefined;
          const absOf = (p) => {
            let q = p;
            if (q.startsWith("./")) q = q.slice(2);
            if (/^[\/\\]/.test(q)) return q;
            // Windows 盘符/UNC 绝对路径原样交服务端（core paths.ts isWindowsAbsolutePath 认 D:/ D:\ \\ //）；
            // 否则会被当相对路径再拼一遍 cwd（“cwd/D:/workspace/…”）探测必 404
            if (/^[A-Za-z]:[\/\\]/.test(q) || q.startsWith("\\\\")) return q;
            if (q.startsWith("~/")) return q; // ~ 由服务端展开（浏览器无 homedir）
            return resCwd ? resCwd.replace(/\/+$/, "") + "/" + q : q;
          };
          // Probe memo per popover: several files (and hint/root spellings) resolve to
          // the same absolute path; each one is requested once.
          const probeCache = new Map();
          const tryType = (abs) => {
            let hit = probeCache.get(abs);
            if (!hit) {
              hit = (async () => {
                try {
                  // apiUrl adds the basePath: a bare /api/files 404s under /dev etc. (recognition silently dies).
                  // The path travels in the body, not the URL; probe=true returns 200 {exists:false}
                  // on a miss (no 4xx console noise).
                  const url = (typeof ctx.apiUrl === "function" ? ctx.apiUrl("/api/files/get") : "/api/files/get");
                  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ path: abs, type: "meta", probe: true }), cache: "no-store" });
                  if (!res.ok) return null;
                  const d = await res.json().catch(() => null);
                  if (!d || d.exists !== true) return null;
                  return { path: abs, isDir: d.isDir === true };
                } catch { return null; }
              })();
              probeCache.set(abs, hit);
            }
            return hit;
          };
          // Message-level directory hints (lazy, once per popover): directories the
          // message itself names, validated to exist and be directories. Only kept
          // hints become search bases, so a stale mention costs one probe, not N.
          let dirHintsPromise = null;
          const dirHints = () => {
            if (!dirHintsPromise) {
              dirHintsPromise = (async () => {
                const hints = dirHintsFromPaths(extractFilePaths(messageText()));
                const hit = await Promise.all(hints.slice(0, 6).map(async (d) => {
                  const found = await tryType(absOf(d));
                  return found && found.isDir ? d : null;
                }));
                return hit.filter(Boolean);
              })();
            }
            return dirHintsPromise;
          };
          let extRootsPromise = null;
          const extRoots = () => {
            if (!extRootsPromise) {
              extRootsPromise = (async () => {
                if (!resCwd || !capsOf("fileExternalRoots")) return [];
                try {
                  // 走本扩展 server api（进程内消费 aiti-git-trace services.trace 出口；
                  // docs/aiti-plan-first-plan.md §3 模式）——客户端不直连兄弟扩展 HTTP
                  const url = (typeof ctx.apiUrl === "function" ? ctx.apiUrl("/api/extensions/aiti-msg-smart/resolve-roots") : "/api/extensions/aiti-msg-smart/resolve-roots");
                  const res = await fetch(url, {
                    method: "POST", headers: { "content-type": "application/json" },
                    body: JSON.stringify({ cwd: resCwd, session: info.sessionId || undefined }),
                  });
                  if (!res.ok) return [];
                  const d = await res.json();
                  return mergeExternalRoots(resCwd, d && d.stores, d && d.watchPaths);
                } catch { return []; }
              })();
            }
            return extRootsPromise;
          };
          Promise.all(all.map(async (p) => {
            const direct = await tryType(absOf(p.path));
            if (direct) return direct;
            const hints = await dirHints();
            const roots = await extRoots();
            const candidates = [
              // 0) message-level directory context (dir hints probed above): the message
              //    named this dir and references the file relatively -> <dir>/<rel>.
              ...candidatesFromDirHints(p.path, hints),
              // 1) 外部根拼接（绝对/~ 路径 candidatesFromRoots 返回空，天然跳过）
              ...candidatesFromRoots(p.path, roots),
              // 2) 「自带名字」自引用消歧：路径首段 = 分辨基末段名（cwd 名/外部根名）→
              //    resolved against the parent of the base + full rel - the session says <repo>/docs/x.md,
              //    或处理 cwd 外仓时按兄弟仓名引用 pi-web/docs/x.md。主 cwd 与每个外部根都试。
              ...(resCwd ? selfNameCandidates(p.path, resCwd) : []),
              ...roots.flatMap((r) => selfNameCandidates(p.path, r)),
            ];
            // 去重保序（cwd 父目录在 roots 时与外部根拼接结果可能重复，避免重复探测）
            for (const cand of [...new Set(candidates)]) {
              const hit = await tryType(cand);
              if (hit) return hit;
            }
            return null;
          })).then((found) => {
            if (view.closed) return; // 弹层已关闭/切换——晚到的异步结果不再复活旧卡片
            // dedupe by resolved abs: two spellings of one file (docs/x.md vs self-referencing <repo>/docs/x.md,
            // 跨仓分辨撞同一目标）会解析到同一路径，不去重则出两组按钮 + React key 重复
            const uniq = [];
            for (const f of found) {
              if (f && !uniq.some((u) => u.path === f.path)) uniq.push(f);
            }
            view.paths = uniq;
            render();
          });
        }
      }
            // ── url（新窗口打开）——同步识别；label 截断预算随视口放宽（40..80 字符）
      if (capsOf("url")) {
        const maxUrl = Math.round(40 * budgetFactor());
        for (const url of extractUrls(text).slice(0, 2)) {
          view.extraActions.push({
            id: "url:" + url, type: "url", keepOpen: true, label: url.length > maxUrl ? url.slice(0, maxUrl) + "…" : url,
            title: T.openUrl + ": " + maskUrl(url), // masked host stays visible on hover (label may truncate)
            onClick: () => { if (view.urlAsk !== url) openUrlPanel(view, url, null); },
          });
        }
      }

      // 外部 provider 识别（异步）
      let external = [];
      if (capsOf("providers")) {
        try { external = ctx.getTopicItems ? ctx.getTopicItems("msg-popover-action") : []; } catch (e) {}
      }
      for (const p of external) {
        try {
          const r = p.recognize ? p.recognize(text, { cwd, messageRole, element: info.element }) : null;
          if (r && typeof r.then === "function") {
            view.providerPending++;
            r.then((list) => {
              view.providerPending--;
              if (view.closed) return; // 弹层已关闭/切换——晚到的识别结果不复活旧卡片
              if (Array.isArray(list) && list.length) view.providerActions.push(...list);
              render();
            }).catch(() => { view.providerPending--; });
          } else if (Array.isArray(r) && r.length) {
            view.providerActions.push(...r);
          }
        } catch (e) { /* 单 provider 异常不影响其他 */ }
      }

      quickTracker.clear(); // a new popover resets the two-stage click memory
      state.opening = { pid: paragraphId, close: () => view.close() }; // 走 view.close 保证定时器/外部监听一并清理
      render();
      armDismiss(); // 启动自动消失计时（hover 卡片暂停，动作后 close 自清）
    };
    ph.hint = T.quoteReply;
    // 声明可点击语义块：段落/列表/表格行 + 标题（h1-h6）——core 按声明包装，无需改 core
    ph.tags = ["p", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6"];
    ctx.registerParagraphClick(ph);
    paragraphHandler = ph; // 委托层复用同一 handler（pre 行点击 → 弹层/高亮/定位全复用）

    // ── 跨扩展出口：本弹层引擎对外部容器开放（aiti-editor markdown 预览等）──
    // 调用方自带 info：{ text, element, doc, win, setInline, close, paragraphId, ... }；
    // doc/win 指向自己的文档时弹层渲染进该文档（坐标/滚动/层叠自洽），缺省顶层。
    // Optional: float (show as a floating layer even for non-line blocks) / decorateQuote
    // (prefix quoted text) / caps (capability trimming) / layerHost (element the selection
    // card mounts into; a container floating above an anchor window passes that window).
    try {
      ctx.registerExtService?.("aiti-msg-smart.popover", {
        version: 1,
        open: (info) => {
          if (!info) return;
          // Selection info: route to the selection card engine (fixed layer pinned under
          // the selection, scroll-follow) instead of the paragraph click path.
          //   - range: same-origin container (e.g. aiti-editor markdown preview) — card
          //     renders in that document (callers pass their own doc/win);
          //   - rect (+frame): cross-origin container (opaque-origin HTML preview) — no Range
          //     access, card renders in the top document, coordinates translated per frame.
          if (info.isSelection && (info.range || info.rect)) { openSelectionCard(info.text, info.range || null, info.element, info); return; }
          ph(info);
        },
        // 迷你 React 元素树 → DOM（供外部容器的 setInline 使用；按 rcx.doc 创建节点）
        toDom: (node) => elToDom(node),
        close: () => {
          if (state.opening) { try { state.opening.close(); } catch (e) {} state.opening = null; }
          clearFloat();
        },
      });
    } catch (e) {}

    // ── 划选容器注册（aiti-editor 预览 iframe 等同源容器）：标准做法（CSS-Tricks Selection API /
    //    Medium 式弹层同款）——事件探测/选区读取/弹层渲染全部发生在选区所在文档，
    //    无 postMessage 转发、无跨文档异步取选区。register({ doc, win, meta })：在容器 doc 上
    //    挂 pointerup（capture），划选发生时 meta(range, rootEl) 现场取元数据
    //    （cwd/decorateQuote/caps/...）；unregister({ doc })：摘监听（容器销毁前调用）。
    const selContainers = new Map();
    try {
      ctx.registerExtService?.("aiti-msg-smart.selection-container", {
        version: 1,
        register: (info) => {
          if (!info || !info.doc || !info.win || selContainers.has(info.doc)) return;
          if (!featureEnabled("recognizer.selection")) return;
          const handler = (e) => {
            if (e.pointerType === "mouse" && e.button !== 0) return;
            let pt = e.target;
            if (pt && pt.nodeType === 3) pt = pt.parentElement;
            if (pt && pt.closest && pt.closest("[data-msg-smart-card]")) return; // 点弹层自身 ≠ 新划选
            const sel = info.win.getSelection();
            if (!sel || sel.isCollapsed || sel.rangeCount === 0 || !sel.toString().trim()) return;
            const range = sel.getRangeAt(0);
            const node = range.commonAncestorContainer;
            const rootEl = node.nodeType === 3 ? node.parentElement : node;
            let meta = {};
            try { meta = typeof info.meta === "function" ? (info.meta(range, rootEl) || {}) : {}; } catch (err) { meta = {}; }
            const text = sel.toString().replace(/\u00a0/g, " ").trim();
            if (!text) return;
            openSelectionCard(text, range, rootEl, { doc: info.doc, win: info.win, ...meta, click: { x: e.clientX, y: e.clientY } });
          };
          info.doc.addEventListener("pointerup", handler, true);
          selContainers.set(info.doc, { win: info.win, handler });
        },
        unregister: (info) => {
          const rec = info && selContainers.get(info.doc);
          if (!rec) return;
          try { info.doc.removeEventListener("pointerup", rec.handler, true); } catch (e) {}
          selContainers.delete(info.doc);
          // 容器销毁（srcdoc 重建）：若当前划选弹层属于它（layer 挂在该文档里），一并收掉
          if (selectionState.win === rec.win) closeSelectionCard();
        },
      });
    } catch (e) {}
  }

  // ── 划选识别（上游 #698 选中分支对话的扩展侧实现，todo-upstream T1）：
  //    消息区 pointerup + 非折叠选区 → 选中片段弹层（复制/引用回复/新会话引用），
  //    与段落点击路径互斥（守卫见上）；纯点击不受影响。
  //    「新会话引用」投递：收口 _shared/openNewSession（pendingComposer + pi-web:new-session
  //    一步到位；core ChatInput 消费 15s 时效防陈文、光标落在末尾）——本扩展不再手写通道。
  // win: the window the card lives in (top-level chat = window; external containers such as the
  // aiti-editor preview iframe = that iframe's win) — scroll/resize followers and viewport
  // clamping all use it (a range's rects are relative to its own document's viewport).
  // rect/frame: cross-origin container mode (opaque origin iframe, Range unreachable) — rect is
  // container-viewport coords, frame is the parent-side iframe element; coordinates are translated
  // to the parent viewport and the card renders in the parent document.
  const selectionState = { layer: null, range: null, pid: null, scrollHandler: null, win: null, rect: null, frame: null };
  function selWin() { return selectionState.win || window; }
  function closeSelectionCard() {
    if (selectionState.scrollHandler) { const w = selWin(); w.removeEventListener("scroll", selectionState.scrollHandler, true); w.removeEventListener("resize", selectionState.scrollHandler); selectionState.scrollHandler = null; }
    if (selectionState.layer) { selectionState.layer.remove(); selectionState.layer = null; }
    selectionState.range = null;
    selectionState.pid = null;
    selectionState.win = null;
    selectionState.rect = null;
    selectionState.frame = null;
  }
  function positionSelectionCard() {
    const { layer, range } = selectionState;
    if (!layer) return;
    let rect;
    if (range) {
      try { rect = range.getBoundingClientRect(); } catch (e) { closeSelectionCard(); return; }
      // Selection DOM unmounted (virtualized scroll recycle etc.) → collapsed rect, tear down
      if (!rect || (!rect.width && !rect.height)) { closeSelectionCard(); return; }
    } else if (selectionState.rect) {
      // Cross-origin mode: container coords + the container's live parent-page position → parent
      // viewport coords (recomputed on parent scroll via the follow listener)
      const r = selectionState.rect;
      const fr = selectionState.frame;
      if (fr && !fr.isConnected) { closeSelectionCard(); return; }
      const off = fr ? fr.getBoundingClientRect() : { top: 0, left: 0 };
      rect = { top: off.top + r.top, bottom: off.top + r.bottom, left: off.left + r.left, width: r.width, height: r.height };
    } else return;
    const w = selWin();
    const vw = w.innerWidth;
    // 卡宽按实测（预算放宽后可远超旧估宽 260）；首挂载未入 DOM 时 firstChild 为空 → 兑底 260
    const card = layer.firstChild;
    const cardW = (card && card.offsetWidth) || 260;
    const cardH = (card && card.offsetHeight) || 0;
    // 中心对齐选区中心；右溢出按实测卡宽钳进视口
    const left = Math.max(8, Math.min(rect.left + rect.width / 2 - cardW / 2, vw - 8 - cardW));
    // Vertical fit uses the measured card height: the expose form is tall (hundreds of px), and
    // the old 130px check let most of it hang below the viewport. Prefer below the anchor, then
    // above it, then clamp into the viewport (the card itself scrolls internally).
    const vh = w.innerHeight;
    let top = rect.bottom + 8;
    if (cardH) {
      if (top + cardH > vh - 8) {
        const up = rect.top - cardH - 8;
        top = up >= 8 ? up : Math.max(8, vh - 8 - cardH);
      }
    } else if (top > vh - 130) top = Math.max(8, rect.top - 118); // didn't fit below → above the selection
    layer.style.top = `${top}px`;
    layer.style.left = `${left}px`;
  }
  // 划选弹层 = 构造 ph 兼容 info 走段落点击全流程（统一功能：question/file/url/provider
  // 识别全套 + 复制/引用/新会话三按钮 + 统一自动消失/点外关闭/切段互斥/hover 高亮）——
  // 仅三处差异由 info 承载：
  //  - isSelection：ph 入口守卫放行（划选本身有选区）+ 按钮 title 场景化；
  //  - setInline：自管 fixed layer 钉选区下方（renderCard 判非行级元素走 in-flow
  //    setInline 正好落在这里；滚动跟随由 scrollHandler → positionSelectionCard）；
  //  - close：closeSelectionCard（layer 生命周期随弹层，ph 的 view.close 统一触发）。
  // ext：外部容器划选（aiti-editor 预览 iframe 等）——doc/win 指向容器文档（弹层渲染进该文档，
  // range rect 与视口钳制同源自洽）；decorateQuote/caps/cwd/messageRole/sessionId 白名单并入 info。
  // 缺省 = 顶层聊天路径（行为零变化）。
  function openSelectionCard(text, range, msgEl, ext) {
    setRcx(ext ? { doc: ext.doc, win: ext.win } : null); // 顶层路径恒回落顶层（rcx 可能残指上一次 framed 弹层）
    // 弹层同时只开一个：先关现有三类弹层（段落/pre/行内 code/旧选中）
    if (state.opening) { try { state.opening.close(); } catch (e) {} state.opening = null; clearFloat(); }
    if (inlineCodeState.opening) { try { inlineCodeState.opening.close?.(); } catch (e) {} inlineCodeState.opening = null; }
    closeSelectionCard();
    selectionState.win = rcx.win || window;
    if (ext && ext.rect) { selectionState.rect = ext.rect; selectionState.frame = ext.frame || null; }
    // scroll/resize follow (positionSelectionCard previously had no listener attached — any
    // scroll un-anchored the card; fixed here)
    const follow = () => positionSelectionCard();
    selectionState.scrollHandler = follow;
    selectionState.win.addEventListener("scroll", follow, true);
    selectionState.win.addEventListener("resize", follow);

    const layer = (rcx.doc || document).createElement("div");
    layer.style.position = "fixed";
    layer.style.zIndex = "300";
    layer.style.maxWidth = "calc(100vw - 16px)";
    layer.style.pointerEvents = "none";
    // External containers that float above an anchor window pass their own layerHost:
    // the card must live inside that window's stacking context (the host raises it far
    // above any fixed z-index a body-level card could use).
    ((ext && ext.layerHost) || (rcx.doc || document).body).appendChild(layer);
    selectionState.layer = layer;
    selectionState.range = range ? range.cloneRange() : null; // rect mode (cross-origin) has no Range
    selectionState.pid = "selection:" + (++lineClickSeq);

    const info = {
      text,
      cwd: (ext && ext.cwd) || (typeof window !== "undefined" && window.__piWebCwd) || undefined,
      element: msgEl,
      rowIndex: null,
      paragraphId: selectionState.pid,
      isSelection: true,
      bareUrl: ext && ext.bareUrl ? ext.bareUrl : undefined,
      click: ext && ext.click ? ext.click : undefined,
      // 外部容器可自带 messageRole（顶层路径从消息容器 dataset 读）；decorateQuote/caps 同理并入
      messageRole: ext && ext.messageRole ? ext.messageRole
        : msgEl && msgEl.dataset ? (msgEl.dataset.chatMsgRole || undefined) : undefined,
      sessionId: ext && ext.sessionId ? ext.sessionId : undefined,
      ...(ext && ext.decorateQuote ? { decorateQuote: ext.decorateQuote } : null),
      ...(ext && ext.caps ? { caps: ext.caps } : null),
      setInline: (node) => {
        if (!selectionState.layer) return; // 弹层已被收掉（异步识别晚到/选区失效）——不复活
        layer.innerHTML = "";
        const dom = elToDom(node);
        if (dom) { layer.appendChild(dom); layer.firstChild.style.pointerEvents = "auto"; }
        positionSelectionCard();
      },
      close: () => closeSelectionCard(),
    };
    if (!paragraphHandler) { closeSelectionCard(); return; }
    paragraphHandler(info);
  }
  // Bare links in chat messages / markdown previews: the anchor itself used to navigate
  // immediately. Route it through the same URL confirmation panel (expose included) by
  // synthesizing the ph-compatible info the selection card already uses. Modifier clicks
  // keep native behavior (open in new tab etc.).
  if (featureEnabled("recognizer.url") && typeof ctx.registerParagraphClick === "function") {
    document.addEventListener("click", (e) => {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      let target = e.target;
      if (target && target.nodeType === 3) target = target.parentElement;
      if (!target || !target.closest) return;
      const link = target.closest("a[href]");
      if (!link || link.closest("[data-msg-smart-card]")) return;
      const rawHref = link.getAttribute("href") || "";
      if (!/^https?:\/\//i.test(rawHref)) return; // internal/relative links keep native behavior
      const message = link.closest("[data-chat-msg-role], .markdown-file-preview");
      if (!message) return;
      e.preventDefault();
      e.stopPropagation();
      let range = null;
      try { range = document.createRange(); range.selectNodeContents(link); } catch (err) {}
      openSelectionCard(rawHref, range, link, {
        bareUrl: rawHref,
        messageRole: message.dataset ? message.dataset.chatMsgRole : undefined,
        // Only the URL section is useful for a bare link.
        caps: { question: false, file: false, fileExternalRoots: false, summary: false, providers: false, url: true },
      });
    }, true);
  }

  if (featureEnabled("recognizer.selection")) {
    document.addEventListener("pointerup", (e) => {
      if (e.pointerType === "mouse" && e.button !== 0) return;
      // Explicit top window: rcx may still point at a framed popover's iframe —
      // reading that window's selection would pass the guard (iframe selection still
      // non-collapsed) and then crash on the top window's empty selection below
      // (getRangeAt(0) with rangeCount=0 → IndexSizeError, listener dead → no card).
      if (!selectionNonCollapsed(window)) return;
      // 点在弹层自身（复制/引用/新会话按钮等）≠ 新划选：卡片 onMouseDown preventDefault
      // 保住了选区（selectionNonCollapsed 仍 true），不排除会重走 openSelectionCard →
      // 旧 layer 被 remove 重建 → click 目标 detach，按钮点了无效（划选弹层按钮失效根因）
      let pt = e.target;
      if (pt && pt.nodeType === 3) pt = pt.parentElement;
      if (pt && pt.closest && pt.closest("[data-msg-smart-card]")) return;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0) return; // guard before getRangeAt (belt & braces)
      const range = sel.getRangeAt(0);
      // Selection must land inside a selection-aware container: a chat message
      // block (core ChatWindow data-chat-msg-role marker) or the FileViewer
      // markdown preview (.markdown-file-preview, rendered in the top document,
      // not an iframe) — file previews were previously excluded, so selecting
      // text there never opened the card.
      const node = range.commonAncestorContainer;
      const rootEl = node.nodeType === 3 ? node.parentElement : node;
      const msgEl = rootEl && rootEl.closest && rootEl.closest("[data-chat-msg-role], .markdown-file-preview");
      if (!msgEl) return;
      const text = sel.toString().replace(/\u00a0/g, " ").trim();
      if (!text) return;
      openSelectionCard(text, range, msgEl, { click: { x: e.clientX, y: e.clientY } });
    }, true);
  }

  // ── user message actions: quote / fill (userMessageActions slot, same row as 📌 save; no detection) ──
  function UserActionBtn(props) {
    return h("button", {
      title: props.tip,
      onClick: props.onClick,
      style: {
        display: "flex", alignItems: "center", gap: 4,
        padding: "3px 8px", height: 22,
        background: "none", border: "none", borderRadius: 5,
        color: "var(--text-dim)", cursor: "pointer",
        fontSize: 11, fontWeight: 400, whiteSpace: "nowrap",
        fontFamily: "inherit", transition: "color 0.12s",
      },
      onMouseEnter: (e) => { e.currentTarget.style.color = "var(--accent)"; },
      onMouseLeave: (e) => { e.currentTarget.style.color = "var(--text-dim)"; },
    }, iconEl(props.icon), props.label);
  }
  function UserQuoteFull(props) {
    const text = props.text ?? "";
    if (!text.trim()) return null;
    return h(UserActionBtn, {
      icon: "quote", label: T.quote, tip: T.quoteMsgTip,
      onClick: () => { try { ctx.appendText(formatQuote(text)); } catch (e) {} },
    });
  }
  function UserFillFull(props) {
    const text = props.text ?? "";
    if (!text.trim()) return null;
    return h(UserActionBtn, {
      icon: "fill", label: T.fill, tip: T.fillMsgTip,
      onClick: () => { try { ctx.appendText(text); } catch (e) {} },
    });
  }
  try {
    ctx.registerItems("userMessageActions", [
      { id: "aiti-msg-smart-quote", render: UserQuoteFull, meta: { label: "i18n:it.quote.label" } },
      { id: "aiti-msg-smart-fill", render: UserFillFull, meta: { label: "i18n:it.fill.label" } },
    ]);
  } catch (e) {}

  // ── 内联 code 点击弹层（可扩展主题 inline-code-action）：
  //    行内 <code>（不在 <pre>/代码块内）点击 → 复制代码 + 弹小动作层。
  //    默认「复制」按钮，外部 provider 注册 inline-code-action 主题可添加更多动作。
  //    user 消息的行内 code 同样处理（行为无害，段落本不可点）。
  //    同一时刻只开一个弹层（inlineCodeState，与段落弹层 state.opening 独立不互斥）。
  const inlineCodeState = { opening: null };
  try {
    document.addEventListener("click", (e) => {
      if (e.__quickMore) return; // the pill asked for the smart card: let the paragraph handler open it
      let t = e.target;
      if (t && t.nodeType === 3) t = t.parentElement;
      const el = (t && t.closest && t.closest("code")) || null;
      if (!el) return;
      if (!el.closest("[data-chat-msg-role]")) return; // 只管消息区内的行内代码：扩展面板里的 code（如 aiti-cmd 会话行命令）不劫持，否则 stopPropagation 吞掉整行点击
      if (el.closest("pre") || el.closest(".markdown-code-block")) return;
      const text = (el.textContent || "").trim();
      if (!text || text.length > 200) return;

      // Two-stage click: copy first, open the smart popover on the next quick-copy click
      // (the pill click arrives marked and is let through above).
      const quick = quickAction("quick");
      if (quick === "copy") {
        e.stopPropagation();
        setRcx(null);
        const r0 = el.getBoundingClientRect();
        copyText(text, rcx.doc || document).then((ok) => flashQuickCopy(r0, ok, el, e.clientX, e.clientY));
        return;
      }
      // Second stage (or a click while another popover is open): escalate to the
      // paragraph smart card, so the interaction has exactly two states:
      // copied pill → smart card. The inline mini popover would be a third state.
      // The marked click goes through the normal paragraph handler, which keeps its
      // toggle/switch semantics: a third click on the same target closes the card.
      // User messages get no paragraph broadcast, so they keep the inline popover.
      if (!el.closest(".markdown-user-message") && paragraphHandler) {
        e.stopPropagation();
        openSmartFromQuick(el, e.clientX, e.clientY);
        return;
      }

      e.stopPropagation();
      setRcx(null); // 行内 code 弹层恒在顶层文档（elToDom 走 rcx.doc）

      // toggle：同一 code 再点 → 只关弹层，不重复复制
      const codeId = el.__aitiCodeId || (el.__aitiCodeId = ++lineClickSeq);
      const codePid = "code-inline:" + codeId;
      if (inlineCodeState.opening && inlineCodeState.opening.pid === codePid) {
        try { inlineCodeState.opening.close?.(); } catch (e) {}
        inlineCodeState.opening = null;
        return;
      }
      // 切 code：先关旧的（close 会清定时器/外部点击监听）
      if (inlineCodeState.opening) {
        try { inlineCodeState.opening.close?.(); } catch (e) {}
        inlineCodeState.opening = null;
      }
      // 与段落弹层互斥：开 code 弹层前先关段落弹层（state/clearFloat 为模块级，同注册闭包内可访问）
      if (state.opening) {
        try { state.opening.close(); } catch (e) {}
        state.opening = null;
        clearFloat();
      }
      // 与划选弹层互斥：开 code 弹层前先关选中弹层
      closeSelectionCard();

      // Copy on open (the toggle branch returned above). copyText reports the real result:
      // inside a frame the Clipboard API is refused by permissions policy and it falls
      // back to execCommand, so the label must wait for the promise instead of guessing.
      let copyState = "pending";
      copyText(text, rcx.doc || document).then((ok) => {
        copyState = ok ? "ok" : "fail";
        if (inlineCodeState.opening && inlineCodeState.opening.layer === layer) {
          try { render(); } catch (err) {}
        }
      });

      // 构建弹层容器
      const layer = (rcx.doc || document).createElement("div");
      layer.style.position = "fixed";
      layer.style.zIndex = "300";
      layer.style.pointerEvents = "none";
      (rcx.doc || document).body.appendChild(layer);

      // 获取外部 provider 动作（inline-code-action 主题）
      const externalActions = [];
      let inlineExternal = [];
      try { inlineExternal = ctx.getTopicItems ? ctx.getTopicItems("inline-code-action") : []; } catch (e) {}
      for (const p of inlineExternal) {
        try {
          const r = p.recognize ? p.recognize(text, { element: el }) : null;
          if (r && typeof r.then === "function") {
            r.then((list) => {
              // 守卫：弹层可能已被关闭（2s 超时/外部点击/切换）——晚到的异步结果不再死渲染
              if (inlineCodeState.opening && inlineCodeState.opening.layer === layer) {
                if (Array.isArray(list) && list.length) { externalActions.push(...list); render(); }
              }
            }).catch(() => {});
          } else if (Array.isArray(r) && r.length) {
            externalActions.push(...r);
          }
        } catch (e) {}
      }

      // 关闭弹层：移除 layer + 清状态 + 取消定时器 + 卸载外部点击监听
      let closeTimer = null;
      let outsideHandler = null;
      const closeLayer = () => {
        if (closeTimer) { clearTimeout(closeTimer); closeTimer = null; }
        if (outsideHandler) { document.removeEventListener("click", outsideHandler, true); outsideHandler = null; }
        try { layer.remove(); } catch (e) {}
        inlineCodeState.opening = null;
      };

      // 构建弹层内容（复用段落卡片的 actionBtnStyle / cardStyle）
      // 函数声明 hoist——closeLayer/closeTimer 为闭包变量，调用时已初始化，无 TDZ
      function render() {
        // 异步 provider 到达动作时：取消自动消失定时器（有动作保持打开）
        if (externalActions.length && closeTimer) {
          clearTimeout(closeTimer);
          closeTimer = null;
        }
        const rect = el.getBoundingClientRect();
        // detached（virtualized 滚动移出 DOM）→ getBoundingClientRect 为 0 矩形，钉鼠标位置兑底
        const detached = !rect.width && !rect.height;
        const top = detached ? e.clientY + 8 : rect.bottom + 4;
        // 动作按钮 maxWidth 随视口放宽（220..440），与段落卡片一致
        const abStyle = { ...actionBtnStyle, maxWidth: Math.round(220 * budgetFactor()) };
        const left = Math.max(8, Math.min(detached ? e.clientX : rect.left, window.innerWidth - 280));
        const nodes = [];

        // Copied indicator + copy button (tone/label follow the actual clipboard result)
        const copyTone = copyState === "ok" ? "var(--ok, #22c55e)" : copyState === "fail" ? "var(--danger, #ef4444)" : "var(--accent)";
        const copyLabel = copyState === "ok" ? T.copied : copyState === "fail" ? T.copyFail : T.copy;
        nodes.push(h("button", {
          key: "copy", type: "button",
          onClick: (e2) => {
            e2.stopPropagation();
            copyText(text, rcx.doc || document).then((ok) => {
              copyState = ok ? "ok" : "fail";
              if (inlineCodeState.opening && inlineCodeState.opening.layer === layer) {
                try { render(); } catch (err) {}
              }
            });
          },
          title: keyedTitle(T.copy, "C"),
          ...keyedAttrs("C"),
          style: { ...abStyle, color: copyTone, background: "color-mix(in srgb, " + copyTone + " 10%, transparent)" },
        }, iconEl("copy"), copyLabel));
        // provider 动作
        for (const a of externalActions) {
          nodes.push(h("button", {
            key: a.id, type: "button",
            onClick: (e2) => { e2.stopPropagation(); a.onClick(text, el); closeLayer(); },
            title: keyedTitle(a.title || a.label, actionKey(a.id)), ...keyedAttrs(actionKey(a.id)),
            style: { ...abStyle, ...actionToneStyle(a, "command").style },
          }, providerIconEl(a, 13, "command"), a.label));
        }

        const card = h("span", {
          style: { ...cardStyle, pointerEvents: "auto" },
          onMouseDown: (e2) => e2.preventDefault(),
          onClick: (e2) => e2.stopPropagation(),
        }, h("span", { style: { display: "flex", flexWrap: "wrap", gap: 3, alignItems: "center" } }, ...nodes));

        const dom = elToDom(h("span", { style: { position: "fixed", top, left, zIndex: 300 } }, card));
        layer.innerHTML = "";
        if (dom) layer.appendChild(dom);
        // 挂载后按实测卡宽二次就位：按钮 maxWidth 放宽（220..440）后卡片可远超定位估宽 280，
        // 靠右的行内 code 不按实测钳制会右溢出视口（与段落卡片 placeFixedCard 同思路）
        const cardEl = layer.firstChild;
        const cw = cardEl && cardEl.offsetWidth || 0;
        if (cw && dom) dom.style.left = Math.max(8, Math.min(left, window.innerWidth - 8 - cw)) + "px";
      }

      // 外部点击关闭：capture 阶段检测点击是否在弹层外
      outsideHandler = (e2) => {
        if (inlineCodeState.opening && inlineCodeState.opening.layer !== layer) {
          // 弹层已被切走，清理本监听
          document.removeEventListener("click", outsideHandler, true);
          outsideHandler = null;
          return;
        }
        // 点的是弹层内部按钮或容器 → 不关
        if (layer.contains(e2.target)) return;
        closeLayer();
      };
      document.addEventListener("click", outsideHandler, true);

      // 无 provider 动作时 2s 自动消失（hover 弹层/按钮期间顺延不消失）；有动作则保持打开
      const armAutoClose = () => {
        closeTimer = setTimeout(() => {
          if (layer.querySelector(":hover")) { armAutoClose(); return; }
          closeLayer();
        }, 2000);
      };
      if (!externalActions.length) armAutoClose();

      quickTracker.clear();
      inlineCodeState.opening = { pid: codePid, layer, close: closeLayer };
      render();
    }, true);
  } catch (e) {}
}
