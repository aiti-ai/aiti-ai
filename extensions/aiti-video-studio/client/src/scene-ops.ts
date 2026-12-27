/**
 * scene-ops — authoring catalogs and pure helpers shared by the structured editor.
 *
 * Everything here mirrors server/scene.ts (actions, overlay types, blocks, fx,
 * placements). Defaults are intentionally conservative; the inspector edits them
 * in place so unknown/author-specific fields survive round trips.
 */

export type ActionGroup = "导航" | "交互" | "输入" | "演示" | "等待" | "AI" | "脚本" | "素材" | "桌面混合" | "验证";

export interface ActionSpec {
  action: string;
  label: string;
  group: ActionGroup;
  desc: string;
  defaults: Record<string, unknown>;
}

export const ACTIONS: ActionSpec[] = [
  { action: "goto", label: "打开页面 goto", group: "导航", desc: "导航到 URL（支持 {{target.url}} 模板）", defaults: { url: "{{target.url}}", waitUntil: "load" } },
  { action: "click", label: "单击 click", group: "交互", desc: "点击元素", defaults: { selector: "" } },
  { action: "dblclick", label: "双击 dblclick", group: "交互", desc: "双击元素", defaults: { selector: "" } },
  { action: "hover", label: "悬停 hover", group: "交互", desc: "鼠标移到元素上", defaults: { selector: "" } },
  { action: "press", label: "按键 press", group: "交互", desc: "按下键盘按键（可先聚焦元素）", defaults: { key: "Enter" } },
  { action: "type", label: "输入 type", group: "输入", desc: "点击聚焦后逐字输入", defaults: { selector: "", text: "" } },
  { action: "scroll", label: "滚动 scroll", group: "交互", desc: "滚动元素或窗口", defaults: { dy: 300 } },
  { action: "wait", label: "等待 wait", group: "等待", desc: "固定等待毫秒", defaults: { ms: 800 } },
  { action: "waitFor", label: "等待元素 waitFor", group: "等待", desc: "等待元素状态", defaults: { selector: "", state: "visible" } },
  { action: "highlight", label: "高亮 highlight", group: "演示", desc: "给元素加高亮框（持续到旁白结束）", defaults: { selector: "", ms: 1500 } },
  { action: "evaluate", label: "断言 evaluate", group: "等待", desc: "页面表达式；假值即失败", defaults: { fn: "true" } },
  { action: "screenshot", label: "截图 screenshot", group: "演示", desc: "命名截图产物", defaults: { name: "shot" } },
  { action: "inspect", label: "探测 inspect", group: "演示", desc: "输出 selector 的 box/viewport/scroll/dpr（坐标校准）", defaults: { selectors: ["#app"], all: false } },
  { action: "verify", label: "断言 verify", group: "验证", desc: "Playwright 断言（title/url/visible/hidden/text/count/attribute/status）；全部失败一次性列出", defaults: { asserts: [{ kind: "visible", selector: "#app" }] } },
  { action: "ai-decide", label: "AI 决策 ai-decide", group: "AI", desc: "运行时让 AI 按页面证据决策并写入变量", defaults: { id: "decide", prompt: "", output: "var:value", onTimeout: "ask-human", timeout: 60 } },
  { action: "script", label: "外部脚本 script", group: "脚本", desc: "运行工程 scripts/*.mjs 导出的函数（复杂 Playwright 流程）", defaults: { module: "", args: {}, timeoutMs: 120000, check: "run" } },
  { action: "dynamic", label: "动态步骤 dynamic", group: "脚本", desc: "运行时 resolver 返回额外步骤（P1a：无动态 TTS）", defaults: { module: "", args: {}, timeoutMs: 120000, maxSteps: 20 } },
  { action: "media", label: "图片段 media", group: "素材", desc: "用工程 assets/ 或远程 URL 的图片充当一段视频（P1a；显式时长）", defaults: { kind: "image", src: "", durationMs: 3000, fit: "contain", background: "#0b1020" } },
  { action: "ai-gen-image", label: "AI image ai-gen-image", group: "素材", desc: "Generate image candidates locally (P0a mock) and materialize a media segment", defaults: { id: "hero", prompt: "", count: 1, pick: "c1", durationMs: 4000 } },
  { action: "ai-gen-video", label: "AI video ai-gen-video", group: "素材", desc: "Generate video candidates locally (P0a mock) and materialize a media segment", defaults: { id: "clip", prompt: "", count: 1, pick: "c1", durationMs: 4000, fps: 24 } },
  { action: "browser-open", label: "打开可见浏览器 browser-open", group: "桌面混合", desc: "在桌面启动可见 Chromium；后续 browser-* 通过 Playwright 控制", defaults: {} },
  { action: "browser-goto", label: "浏览器导航 browser-goto", group: "桌面混合", desc: "导航可见浏览器页面", defaults: { url: "{{target.url}}" } },
  { action: "browser-click", label: "浏览器单击 browser-click", group: "桌面混合", desc: "Playwright 点击可见页面元素", defaults: { selector: "" } },
  { action: "browser-type", label: "浏览器输入 browser-type", group: "桌面混合", desc: "Playwright 输入可见页面元素", defaults: { selector: "", text: "" } },
  { action: "browser-key", label: "浏览器按键 browser-key", group: "桌面混合", desc: "Playwright 键盘按键", defaults: { key: "Enter" } },
  { action: "browser-waitFor", label: "浏览器等待 browser-waitFor", group: "桌面混合", desc: "等待可见页面元素", defaults: { selector: "", state: "visible" } },
  { action: "browser-scroll", label: "浏览器滚动 browser-scroll", group: "桌面混合", desc: "滚动可见页面", defaults: { dy: 300 } },
  { action: "browser-evaluate", label: "浏览器表达式 browser-evaluate", group: "桌面混合", desc: "在可见页面执行表达式", defaults: { fn: "() => true" } },
  { action: "browser-screenshot", label: "浏览器截图 browser-screenshot", group: "桌面混合", desc: "截取可见页面到 shots/", defaults: {} },
];

export const ACTION_MAP: Record<string, ActionSpec> = Object.fromEntries(ACTIONS.map((a) => [a.action, a]));

export const ZONES = [
  { id: "top-left", label: "左上" }, { id: "top-right", label: "右上" },
  { id: "bottom-left", label: "左下" }, { id: "bottom-right", label: "右下" },
  { id: "bottom-center", label: "底部居中" }, { id: "center", label: "居中" },
];

export const OVERLAY_TYPES = [
  { id: "lower-third", label: "字幕条", desc: "底部姓名/说明条", fields: ["text"] },
  { id: "headline-card", label: "标题卡", desc: "标题 + 眉题 + 正文", fields: ["title", "kicker", "body"] },
  { id: "callout", label: "提示", desc: "小圆角提示气泡", fields: ["text"] },
  { id: "badge", label: "标签", desc: "彩色胶囊标签", fields: ["text", "color"] },
  { id: "arrow", label: "箭头", desc: "手绘风箭头 + 文案", fields: ["direction", "label", "color", "size"] },
  { id: "image-card", label: "图片卡", desc: "图片 + 标题 + 说明", fields: ["src", "title", "body"] },
  { id: "block", label: "演示卡（block）", desc: "13 个内置卡 / 自定义 HTML", fields: ["block", "props"] },
];

export interface BlockSpec { id: string; name: string; desc: string; props: Record<string, unknown> }

export const BLOCKS: BlockSpec[] = [
  { id: "x-post", name: "X 推文卡", desc: "社会证明 / 用户评价", props: { name: "Jane Doe", handle: "@jane", body: "this is exactly what I needed", timestamp: "2m" } },
  { id: "macos-notification", name: "macOS 通知", desc: "系统通知风提示", props: { title: "Video Studio", body: "final.mp4 is ready — 30s, 720p" } },
  { id: "yt-lower-third", name: "YouTube 讲者条", desc: "讲者姓名 + 身份", props: { name: "Jane Doe", title: "Host · Video Studio" } },
  { id: "data-chart", name: "迷你柱状图", desc: "4 组数据快速对比", props: { title: "Weekly run time", labels: ["Mon", "Tue", "Wed", "Thu"], values: [42, 68, 54, 90] } },
  { id: "spotify-card", name: "正在播放", desc: "音乐/播客卡", props: { title: "Video Studio Theme", artist: "Ambient · 3:24" } },
  { id: "logo-outro", name: "收尾大字卡", desc: "结束页标题 + 副标题", props: { title: "Video Studio", subtitle: "Write the script once, re-record the video forever." } },
  { id: "instagram-follow", name: "Instagram 关注", desc: "渐变头像 + Follow", props: { name: "jane.demos", subtitle: "Video Studio · product videos", button: "Follow" } },
  { id: "tiktok-follow", name: "TikTok 关注", desc: "霓虹环 + Follow", props: { name: "@demo.studio", subtitle: "Videos · 128", button: "Follow" } },
  { id: "reddit-post", name: "Reddit 帖子", desc: "投票 + 标题 + 评论", props: { subreddit: "webdev", author: "u/demo", title: "Recorded our whole demo pipeline in one afternoon", votes: "1.2k", comments: "84" } },
  { id: "flowchart", name: "流程图", desc: "节点串联 + 逐个出现", props: { title: "PIPELINE", steps: ["Author", "Record", "Export"] } },
  { id: "app-showcase", name: "应用矩阵", desc: "图标网格 + 标题", props: { title: "One studio, every demo", subtitle: "Script · Voice · Capture · Export", apps: ["🎬", "🎙️", "✂️", "📈", "🧩", "🚀"] } },
  { id: "ui-3d-reveal", name: "3D 揭示", desc: "透视翻转出现", props: { title: "AI-native demo videos", subtitle: "Deterministic replay · narration · polish" } },
  { id: "custom", name: "自定义 HTML", desc: "工程内 blocks/*.html（不执行脚本）", props: {} },
];

export const BLOCK_MAP: Record<string, BlockSpec> = Object.fromEntries(BLOCKS.map((b) => [b.id, b]));

export const FX_TYPES = [
  { id: "spotlight", label: "聚光灯", desc: "压暗其余区域" },
  { id: "focus-ring", label: "聚焦环", desc: "脉冲描边" },
  { id: "dim-around", label: "压暗同层", desc: "同层兄弟元素淡出" },
  { id: "confetti", label: "撒花", desc: "burst / rain + emoji" },
];

export const TRANSITIONS = [
  { id: "none", label: "无" },
  { id: "fade-through-black", label: "淡入淡出" },
  { id: "dissolve", label: "溶解" },
  { id: "wipe-left", label: "左擦除" },
  { id: "wipe-right", label: "右擦除" },
  { id: "flash-white", label: "闪白" },
  { id: "chromatic", label: "色散" },
  { id: "glitch", label: "故障" },
];

export const SUBTITLE_STYLES = [
  { id: "bottom-bar", label: "底栏" },
  { id: "bottom-box", label: "底框" },
  { id: "top-bar", label: "顶栏" },
  { id: "minimal", label: "极简" },
];

export const TTS_ENGINES = [
  { id: "edge", label: "edge-tts（默认）" },
  { id: "openai", label: "OpenAI 兼容" },
  { id: "local", label: "本地 TTS（Hojo/Qwen3，OpenAI 兼容）" },
  { id: "elevenlabs", label: "ElevenLabs" },
  { id: "gemini", label: "Gemini TTS" },
  { id: "sarvam", label: "Sarvam" },
  { id: "kokoro", label: "Kokoro（本地）" },
];

export const PRIMARY_ACTIONS = ["goto", "click", "type", "press", "wait", "highlight", "waitFor", "screenshot"];

  // ── templates (demo blocks) ──────────────────────────────────────────────

export interface StepTemplate { id: string; name: string; desc: string; steps: Array<Record<string, unknown>> }

export const STEP_TEMPLATES: StepTemplate[] = [
  {
    id: "intro", name: "开场标题", desc: "打开页面 + 标题卡 + 等待",
    steps: [
      { action: "goto", url: "{{target.url}}", narration: "欢迎来到演示", narrationI18n: { "en-US": "Welcome to the demo" } },
      { action: "waitFor", selector: "h1", narration: "页面加载完成", narrationI18n: { "en-US": "Page loaded" } },
      { action: "highlight", selector: "h1", ms: 1500, narration: "先看主标题", narrationI18n: { "en-US": "Start with the headline" }, overlay: { type: "headline-card", kicker: "DEMO", title: "标题写这里", body: "一句话说明", placement: "top-right", motion: "slide-in", i18n: { "en-US": { title: "Title goes here", body: "One-line description" } } } },
    ],
  },
  {
    id: "spotlight-click", name: "聚光点击", desc: "点击 + 聚光灯 + 运镜",
    steps: [
      { action: "click", selector: "#cta", narration: "点击这里开始", narrationI18n: { "en-US": "Click here to start" }, fx: [{ type: "spotlight", selector: "#cta", dim: 0.55 }], camera: { selector: "#cta", scale: 1.25, durationMs: 800, holdMs: 1200 } },
    ],
  },
  {
    id: "typing", name: "逐字输入", desc: "输入 + 提示气泡",
    steps: [
      { action: "type", selector: "input", text: "hello", delayMs: 60, narration: "输入内容", narrationI18n: { "en-US": "Type the text" }, overlay: { type: "callout", text: "逐字输入", placement: "top-left", motion: "fade-in", i18n: { "en-US": { text: "Typing effect" } } } },
    ],
  },
  {
    id: "outro", name: "撒花收尾", desc: "撒花 + 大字卡 + 截图",
    steps: [
      { action: "click", selector: "button.primary", narration: "完成！", narrationI18n: { "en-US": "Done!" }, fx: [{ type: "confetti", spread: "burst", emoji: ["🎉", "✨"], ms: 1600 }] },
      { action: "wait", ms: 600, narration: "最后看一眼成品", narrationI18n: { "en-US": "One last look at the result" }, overlay: { type: "block", block: "logo-outro", props: { title: "Video Studio", subtitle: "谢谢观看" }, placement: "center", propsI18n: { "en-US": { subtitle: "Thanks for watching" } } } },
      { action: "screenshot", name: "final" },
    ],
  },
  {
    id: "guide", name: "手动操作确认", desc: "user-confirm + 保留等待 + 画面内提示",
    steps: [
      { action: "user-confirm", id: "manual-step", kind: "confirm", prompt: "请按画面内提示完成手动操作，然后点「继续」", promptI18n: { "en-US": "Complete the manual step using the on-screen prompt, then click Continue" }, detail: "等待会保留在视频里", detailI18n: { "en-US": "The wait is kept in the video" }, timeout: 0, onTimeout: "continue", onCancel: "continue", pauseCapture: false, showInPage: true },
    ],
  },
  {
    id: "decide", name: "AI 决策分支", desc: "ai-decide + when 分叉示例",
    steps: [
      { action: "ai-decide", id: "pick", prompt: "从当前页面选择一个最有演示价值的应用名", promptI18n: { "en-US": "Pick the app name on this page that is most worth demoing" }, output: "var:appName", context: ["dom"], schema: { type: "string" }, timeout: 60, onTimeout: "ask-human", narration: "让 AI 现场做决定", narrationI18n: { "en-US": "Let AI decide on the spot" } },
      { action: "click", selector: ".app-{{vars.appName}}", when: "vars.appName", narration: "按决策结果进入应用", narrationI18n: { "en-US": "Open the app chosen by the decision" } },
      { action: "wait", ms: 600, when: "!vars.appName", narration: "没有找到应用，先看概览", narrationI18n: { "en-US": "No app found; show the overview first" } },
    ],
  },
];

// ── helpers ─────────────────────────────────────────────────────────────────

export function defaultsForAction(action: string): Record<string, unknown> {
  const spec = ACTION_MAP[action];
  return { action, ...(spec ? { ...spec.defaults } : {}) };
}

export function defaultOverlay(type: string): Record<string, unknown> {
  const base: Record<string, unknown> = { type, placement: "bottom-center", motion: "fade-in", ms: 1600 };
  if (type === "headline-card") return { ...base, kicker: "", title: "标题写这里", body: "" };
  if (type === "arrow") return { ...base, direction: "down", label: "", color: "#ef4444", size: 56 };
  if (type === "badge") return { ...base, text: "NEW", color: "#ef4444" };
  if (type === "image-card") return { ...base, src: "", title: "", body: "" };
  if (type === "block") return { ...base, block: "x-post", props: { ...BLOCK_MAP["x-post"].props } };
  return { ...base, text: "" };
}

export function defaultFx(type: string): Record<string, unknown> {
  if (type === "confetti") return { type, spread: "burst", emoji: ["🎉", "✨"], ms: 1600 };
  if (type === "dim-around") return { type, selector: "", dim: 0.75 };
  if (type === "focus-ring") return { type, selector: "", color: "#f59e0b" };
  return { type, selector: "", dim: 0.55, padding: 8 };
}

export const ANNOTATE_LEVELS = [
  { id: "fail", label: "不符合 fail", color: "#ef4444" },
  { id: "check", label: "需核对 check", color: "#f59e0b" },
  { id: "info", label: "信息 info", color: "#3b82f6" },
  { id: "pass", label: "已到位 pass", color: "#22c55e" },
];

export function defaultAnnotate(): Record<string, unknown> {
  return {
    marks: [{ selector: "", label: "", level: "info", pad: 6 }],
    legend: { title: "" },
    style: { fontSize: 14, fadeInMs: 200 },
  };
}

export function estimateNarrationSec(text: string | undefined): number {
  const s = String(text || "").trim();
  if (!s) return 0;
  const cjk = (s.match(/[\u3400-\u9fff]/g) || []).length;
  const words = s.replace(/[\u3400-\u9fff]/g, " ").trim().split(/\s+/).filter(Boolean).length;
  return Math.max(0.3, cjk / 4 + words / 2.5);
}

export function stepLabel(step: Record<string, any>): string {
  return [step.module, step.src, step.selector, step.url, step.text, step.fn, step.prompt, step.detail, step.name].find((v) => typeof v === "string" && v.trim()) as string || "";
}

export function short(s: string, n = 60): string {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}
