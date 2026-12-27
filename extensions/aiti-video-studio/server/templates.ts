/**
 * templates — starter scenes for new projects (blank / landing / product tour /
 * mobile / AI decision). Kept server-side so the project API and the panel share
 * one source of truth.
 */
import { defaultScene, type DemoScene } from "./scene.ts";
import { PACING_PRESETS, type PacingPreset } from "../shared/pacing.ts";
import { DEFAULT_BASE_LANGUAGE, normalizeLanguage } from "../shared/languages.ts";

/** Base narration + English translation (the two first-class template languages). */
function say(zh: string, en: string): { narration: string; narrationI18n: Record<string, string> } {
  return { narration: zh, narrationI18n: { "en-US": en } };
}

function ovl(en: { text?: string; title?: string; kicker?: string; body?: string; label?: string }) {
  return { i18n: { "en-US": en } };
}

export interface SceneTemplate { id: string; name: string; desc: string }

export const TEMPLATES: SceneTemplate[] = [
  { id: "blank", name: "空白工程", desc: "goto + 标题 + 高亮的最小骨架" },
  { id: "landing", name: "落地页演示", desc: "首屏标题 → 主按钮 → 卡片区 → 收尾" },
  { id: "tour", name: "功能导览", desc: "导航切换 + 覆盖层讲解 + 聚光点击" },
  { id: "mobile", name: "移动端竖屏", desc: "390×844 + 触摸视口 + 滚动/点击" },
  { id: "decide", name: "AI 决策分支", desc: "ai-decide 写变量 + when 分叉" },
  { id: "guide", name: "教学引导（手动操作）", desc: "保留等待 + 画面内提示 + 人工确认" },
];

function base(name: string, url: string, pacing: PacingPreset, language: string): DemoScene {
  const scene = defaultScene(name, PACING_PRESETS[pacing], language);
  scene.baseLanguage = DEFAULT_BASE_LANGUAGE;
  scene.language = normalizeLanguage(language, DEFAULT_BASE_LANGUAGE);
  scene.target.url = url;
  return scene;
}

export function sceneForTemplate(name: string, template: string, targetUrl?: string, pacingPreset: PacingPreset = "natural", language: string = DEFAULT_BASE_LANGUAGE): DemoScene {
  const url = targetUrl && /^https?:\/\//.test(targetUrl) ? targetUrl : "https://example.com/";
  const scene = base(name, url, pacingPreset, language);
  if (template === "landing") {
    scene.output = { ...(scene.output || {}), transition: { type: "fade-through-black", durationMs: 800 }, speedRamp: { gapSpeed: 2, minGapMs: 500 }, formats: ["9:16", "gif"] };
    scene.steps = [
      { action: "goto", url: "{{target.url}}", ...say("欢迎来到产品首页", "Welcome to the product home page") },
      { action: "waitFor", selector: "h1", ...say("先看主标题", "Start with the headline") },
      { action: "highlight", selector: "h1", ms: 1400, ...say("一句话讲清楚价值", "State the value in one sentence"), overlay: { type: "headline-card", kicker: "PRODUCT", title: "标题写这里", body: "一句价值主张", placement: "top-right", motion: "slide-in", ...ovl({ title: "Title goes here", body: "One-line value proposition" }) } },
      { action: "click", selector: "a[href*='signup'], button", ...say("点击主按钮开始", "Click the primary button to get started"), fx: [{ type: "spotlight", selector: "a[href*='signup'], button", dim: 0.55 }] },
      { action: "scroll", dy: 420, ...say("向下浏览核心能力", "Scroll down to see the core capabilities") },
      { action: "wait", ms: 600, ...say("最后收个尾", "Wrap up"), overlay: { type: "block", block: "logo-outro", props: { title: "标题写这里", subtitle: "谢谢观看" }, placement: "center", propsI18n: { "en-US": { title: "Title goes here", subtitle: "Thanks for watching" } } } },
      { action: "screenshot", name: "final" },
    ];
    return scene;
  }
  if (template === "tour") {
    scene.steps = [
      { action: "goto", url: "{{target.url}}", ...say("进入产品工作台", "Enter the product workspace") },
      { action: "waitFor", selector: "nav", ...say("加载完成", "Loaded") },
      { action: "click", selector: "nav a:nth-child(2), nav button:nth-child(2)", ...say("切换到第二个功能", "Switch to the second feature") },
      { action: "highlight", selector: "main", ms: 1600, ...say("这里是核心工作区", "This is the core workspace"), overlay: { type: "callout", text: "核心工作区", placement: "top-right", motion: "fade-in", ...ovl({ text: "Core workspace" }) }, camera: { scale: 1.25, durationMs: 900, holdMs: 1200 } },
      { action: "click", selector: "button", ...say("点一个主要操作", "Trigger a primary action"), fx: [{ type: "focus-ring", selector: "button", color: "#f59e0b" }] },
      { action: "wait", ms: 800, ...say("操作完成", "Action complete"), overlay: { type: "block", block: "macos-notification", props: { title: "完成", body: "演示到此结束" }, placement: "top-left", motion: "slide-in", propsI18n: { "en-US": { title: "Done", body: "That is the end of the demo" } } } },
      { action: "screenshot", name: "final" },
    ];
    return scene;
  }
  if (template === "mobile") {
    scene.target.viewport = { width: 390, height: 844, deviceScaleFactor: 2 };
    scene.target.isMobile = true;
    scene.target.hasTouch = true;
    scene.cursor = { mode: "click", color: "#22d3ee", radius: 22, opacity: 0.6 };
    scene.steps = [
      { action: "goto", url: "{{target.url}}", ...say("手机端打开页面", "Open the page on mobile") },
      { action: "waitFor", selector: "h1", ...say("首屏加载完成", "First screen loaded") },
      { action: "highlight", selector: "h1", ms: 1200, ...say("先看标题", "Start with the headline"), overlay: { type: "badge", text: "MOBILE", placement: "top-right" } },
      { action: "scroll", dy: 520, ...say("向下滚动", "Scroll down") },
      { action: "click", selector: "button", ...say("点击按钮", "Tap the button") },
      { action: "screenshot", name: "final" },
    ];
    return scene;
  }
  if (template === "guide") {
    scene.interaction = { pauseCapture: false, showInPage: true };
    scene.steps = [
      { action: "goto", url: "{{target.url}}", ...say("进入页面后按提示完成手动操作", "Follow the on-screen prompt to complete the manual step") },
      { action: "waitFor", selector: "h1", ...say("页面已加载", "Page loaded") },
      { action: "user-confirm", id: "manual-step", kind: "confirm", prompt: "请按画面内提示完成手动操作，然后点「继续」", promptI18n: { "en-US": "Complete the manual step using the on-screen prompt, then click Continue" }, detail: "这段等待会保留在视频里（教学引导）", detailI18n: { "en-US": "This wait is kept in the video (teaching guide)" }, timeout: 0, onTimeout: "continue", onCancel: "continue", pauseCapture: false, showInPage: true },
      { action: "wait", ms: 800, ...say("操作完成", "Action complete") },
      { action: "screenshot", name: "final" },
    ];
    return scene;
  }
  if (template === "decide") {
    scene.vars = { appName: "" };
    scene.onError = "ai-fix";
    scene.steps = [
      { action: "goto", url: "{{target.url}}", ...say("打开应用列表", "Open the app list") },
      { action: "waitFor", selector: "main", ...say("等待列表加载", "Wait for the list to load") },
      { action: "ai-decide", id: "pick", prompt: "从当前页面选择一个最有演示价值的应用名", promptI18n: { "en-US": "Pick the app name on this page that is most worth demoing" }, output: "var:appName", context: ["dom"], schema: { type: "string" }, timeout: 60, onTimeout: "ask-human", ...say("让 AI 现场选一个应用", "Let AI pick an app on the spot") },
      { action: "click", selector: ".app-{{vars.appName}}", when: "vars.appName", ...say("按决策结果进入应用", "Open the app chosen by the decision") },
      { action: "wait", ms: 800, when: "!vars.appName", ...say("没有命中，先看概览", "No match; show the overview first") },
      { action: "screenshot", name: "final" },
    ];
    return scene;
  }
  return scene;
}
