/**
 * aiti-channels client —— cc-connect 完整管理面板（v4 · JSX 版，自手写 h() 版迁移）
 *
 * 定位（用户澄清：aiti-channels 是 cc-connect 的完整管理者，从安装到配置全生命周期托管）：
 *   9 个 tab：🏠总览 / 📦安装 / 📝配置 / 🗂项目 / 🔌渠道 / 💬会话 / 📜消息 / 📋日志 / 🖥️原版
 *   - 大屏：左侧导航栏 + 内容区
 *   - 小屏：底部导航栏（横向滚动）+ 内容区全屏
 *   - 顶栏：状态灯 + 启停/重启 + 💾reload + ♻自重启 + ⟳刷新 + ✕关闭
 *
 * 数据源（index.ts API）：
 *   status / start / stop / restart / log / config(GET+POST) / send / sessions
 *   / reload-cc / restart-cc / msg-log / install / install-status
 *
 * 架构：模块级单例 store（state/listeners/setState）+ ChannelsPanelComp 订阅强制重渲染
 * ——与手写版一致（configForm 等跨 tab 状态保留语义不变），仅渲染层 h() → JSX。
 */
import { useState, useEffect, useRef } from "react";
import type { CSSProperties } from "react";
import { apiUrl, t, setHostCwd } from "./host-shim";
import { uiConfirm, uiPrompt } from "@aiti-ai/ext-shared/ui-dialogs";
import { present, closePanel, usePresent } from "@aiti-ai/ext-shared/ext-float-dock";
import { PLATFORM_SCHEMAS, platformSchema } from "../../lib/platform-schema.ts";
import { TabBots, RemoteView, openWizard } from "./bots";
import { TabCron, TabProviders, TabSkills, TabSystem, ProjectDetailPanel } from "./mgmt-tabs";
import { TabChat } from "./chat";
import { qrDataUrl } from "./qr";

const API = (p: string) => apiUrl(p);
export const CHANNELS_KEY = "aiti-channels:panel";
const state: Record<string, any> = {
  open: false,
  status: null,          // /status 载荷
  tab: "overview",       // 当前 tab
  nav: "left",           // left(大屏) | bottom(小屏)
  log: [],
  sessions: [],
  msgLog: [],
  install: null,         // /install-status 载荷
  configRaw: "",         // config.toml 原文
  configCfg: null,
  instances: [],          // 实例列表
  curInstance: "default", // 当前实例 id
  configForm: {
    management: { port: 9820, token: "" },
    bridge: { port: 9810 },
    projects: [{ name: "", agent: "piweb", work_dir: "", platforms: [{ type: "dingtalk", client_id: "", client_secret: "", agent_id: "" }] }],
  },
  newInst: { id: "", name: "", dataDir: "" }, // 新建实例表单（旧）
  addCfg: { open: false, name: "" }, // ➕添加配置向导：只填名字，其余自动
  sendForm: { project: "", session_key: "", message: "" },
  busy: false,
  loading: false,
  error: null,
  msg: null,             // 操作结果提示
};
const listeners = new Set<() => void>();
function notify() { for (const l of listeners) l(); }
function rawSetState(patch: Record<string, unknown>) {
  if ("open" in patch) {
    const { open, ...rest } = patch;
    // F1: toolbar open is a forced float — no dock states exist for this panel anymore
    if (open) present(CHANNELS_KEY, "float"); else closePanel(CHANNELS_KEY);
    patch = rest;
    if (Object.keys(patch).length === 0) return;
  }
  Object.assign(state, patch); notify();
}

/** exported: bots.tsx cross-view tab switches (openBotsNew) go through the same state machine,
 *  with legacy v2 tab keys normalized onto the six-tab IA */
export function setState(patch: Record<string, unknown>) {
  if (typeof patch.tab === "string") patch = { ...patch, tab: normalizeTab(patch.tab) };
  rawSetState(patch);
}

// lucide 图标 path（与系统内建线条图标同风格）
export const Ic = ({ size, paths }: { size: number; paths: string[] }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {paths.map((d, i) => <path key={i} d={d} />)}
  </svg>
);
export const ICON: Record<string, string[]> = {
  home: ["m3 9 9-7 9 7v11a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z", "M9 22V12h6v10"],
  package: ["m7.5 4.27 9 5.15", "M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16z", "M3.3 7 12 12l8.7-5", "M12 22V12"],
  fileEdit: ["M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z", "M14 2v4a2 2 0 0 0 2 2h4", "M10.4 12.6a2 2 0 0 1 3 3L8 21l-4 1 1-4Z"],
  folder: ["M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"],
  plug: ["M12 22v-5", "M9 8V2", "M15 8V2", "M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"],
  msg: ["M7.9 20A9 9 0 1 0 4 16.1L2 22Z"],
  scroll: ["M19 17H5a2 2 0 0 0-2 2", "M19 17V5a2 2 0 0 0-2-2H7a2 2 0 0 0-2 2v12", "M8 7h8", "M8 11h6"],
  list: ["M8 6H21", "M8 12H21", "M8 18H21", "M3 6h.01", "M3 12h.01", "M3 18h.01"],
  monitor: ["M2 3h20a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z", "M8 21h8", "M12 17v4"],
  play: ["m6 3 14 9-14 9V3z"],
  save: ["M15.2 3a2 2 0 0 1 1.4.6l3.8 3.8a2 2 0 0 1 .6 1.4V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z", "M17 21v-7H7v7", "M7 3v4h10"],
  refresh: ["M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8", "M21 3v5h-5", "M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16", "M8 16H3v5"],
  upRight: ["M7 7h10v10", "M7 17 17 7"],
  circle: ["M22 12a10 10 0 1 1-20 0 10 10 0 0 1 20 0z"],
  file: ["M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z", "M14 2v4a2 2 0 0 0 2 2h4"],
  settings: ["M12.22 2h-.44a2 2 0 0 0-2 2v.18a2 2 0 0 1-1 1.73l-.43.25a2 2 0 0 1-2 0l-.15-.08a2 2 0 0 0-2.73.73l-.22.38a2 2 0 0 0 .73 2.73l.15.1a2 2 0 0 1 1 1.72v.51a2 2 0 0 1-1 1.74l-.15.09a2 2 0 0 0-.73 2.73l.22.38a2 2 0 0 0 2.73.73l.15-.08a2 2 0 0 1 2 0l.43.25a2 2 0 0 1 1 1.73V20a2 2 0 0 0 2 2h.44a2 2 0 0 0 2-2v-.18a2 2 0 0 1 1-1.73l.43-.25a2 2 0 0 1 2 0l.15.08a2 2 0 0 0 2.73-.73l.22-.39a2 2 0 0 0-.73-2.73l-.15-.08a2 2 0 0 1-1-1.74v-.5a2 2 0 0 1 1-1.74l.15-.09a2 2 0 0 0 .73-2.73l-.22-.38a2 2 0 0 0-2.73-.73l-.15.08a2 2 0 0 1-2 0l-.43-.25a2 2 0 0 1-1-1.73V4a2 2 0 0 0-2-2z", "M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z"],
  wrench: ["M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"],
  x: ["M18 6 6 18", "m6 6 12 12"],
  bot: ["M4 8h16a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2v-8a2 2 0 0 1 2-2z", "M12 2v4", "M9 4h6", "M9 14h.01", "M15 14h.01"],
  trash: ["M3 6h18", "M19 6v14a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V6z", "M8 6V4a2 2 0 0 1 2-2h4a2 2 0 0 1 2 2v2", "M10 11v6", "M14 11v6"],
  phone: ["M2 4c0-1.1.9-2 2-2h12a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z", "M11 19h2"],
  clock: ["M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z", "M12 6v6l4 2"],
  clipboard: ["M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2", "M9 2h6a1 1 0 0 1 1 1v2a1 1 0 0 1-1 1H9a1 1 0 0 1-1-1V3a1 1 0 0 1 1-1z"],
  send: ["m22 2-7 20-4-9-9-4Z", "M22 2 11 13"],
  mobile: ["M2 4c0-1.1.9-2 2-2h12a2 2 0 0 1 2 2v16a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2z", "M11 19h2"],
  layers: ["m12 2 10 5-10 5L2 7Z", "m2 12 10 5 10-5", "m2 17 10 5 10-5"],
};

const C = {
  panelBg: "var(--bg, #ffffff)",
  border: "1px solid var(--border, rgba(127,127,127,0.18))",
  muted: "var(--text-muted, #6b7280)",
  text: "var(--text, #111827)",
  accent: "var(--accent, #6366f1)",
  bgHover: "var(--bg-hover, rgba(127,127,127,0.08))",
};
export const btnStyle = {
  padding: "5px 12px", background: C.bgHover, border: C.border, borderRadius: 8,
  color: C.text, cursor: "pointer", fontSize: 12, fontWeight: 600, whiteSpace: "nowrap",
};
export function chip(bg: string, fg: string) {
  return { fontSize: 10, padding: "2px 8px", borderRadius: 10, background: bg, color: fg, whiteSpace: "nowrap", flexShrink: 0 };
}
export const cardStyle = {
  background: "var(--bg-panel, #ffffff)", border: C.border, borderRadius: 12,
  padding: "12px 14px", boxShadow: "0 1px 3px rgba(0,0,0,0.05)",
};
export const inp = { padding: "7px 10px", border: "1px solid var(--border, rgba(127,127,127,0.2))", borderRadius: 8, fontSize: 13, background: "var(--bg-panel, #fff)", color: "var(--text, #111)", outline: "none", flex: 1, minWidth: 120 };
export const sectionTitle = { fontSize: 13, fontWeight: 700, marginBottom: 8, display: "flex", alignItems: "center", gap: 6 };

// ---------- 数据 ----------
async function refreshStatus() {
  setState({ loading: true, error: null });
  try {
    const r = await fetch(API("/api/extensions/aiti-channels/status"), { cache: "no-store" });
    const d = await r.json();
    setState({ status: d, loading: false });
    void refreshLog();
  } catch (e: any) { setState({ loading: false, error: t("状态拉取失败：") + e.message }); }
}
async function refreshLog() {
  try {
    const r = await fetch(API("/api/extensions/aiti-channels/log?n=120"), { cache: "no-store" });
    const d = await r.json();
    setState({ log: d.lines || [] });
  } catch { /* ignore */ }
}
async function refreshSessions() {
  try {
    const r = await fetch(API("/api/extensions/aiti-channels/sessions"), { cache: "no-store" });
    const d = await r.json();
    if (d.ok) {
      const raw = d.data;
      setState({ sessions: Array.isArray(raw) ? raw : (raw && raw.sessions) || [] });
    }
  } catch { /* ignore */ }
}
async function refreshMsgLog() {
  try {
    const r = await fetch(API("/api/extensions/aiti-channels/msg-log?n=100"), { cache: "no-store" });
    const d = await r.json();
    setState({ msgLog: (d && d.logs) || [] });
  } catch { /* ignore */ }
}
async function refreshInstall() {
  setState({ loading: true });
  try {
    const r = await fetch(API("/api/extensions/aiti-channels/install-status"), { cache: "no-store" });
    const d = await r.json();
    setState({ install: d, loading: false });
  } catch (e: any) { setState({ loading: false, error: t("安装状态拉取失败：") + e.message }); }
}
async function refreshInstances() {
  try {
    const r = await fetch(API("/api/extensions/aiti-channels/instances"), { cache: "no-store" });
    const d = await r.json();
    if (d.ok) setState({ instances: d.instances || [] });
  } catch { /* ignore */ }
}
/** 按当前实例拉状态（status?instance=<id>） */
async function refreshStatusInst() {
  setState({ loading: true, error: null });
  try {
    const r = await fetch(API(`/api/extensions/aiti-channels/status?instance=${state.curInstance}`), { cache: "no-store" });
    const d = await r.json();
    setState({ status: d, loading: false });
    void refreshLog();
  } catch (e: any) { setState({ loading: false, error: t("状态拉取失败：") + e.message }); }
}
async function refreshConfig() {
  setState({ loading: true });
  try {
    const r = await fetch(API("/api/extensions/aiti-channels/config"), { cache: "no-store" });
    const d = await r.json();
    setState({ configCfg: d.cfg || null, configRaw: d.raw || "", loading: false });
  } catch (e: any) { setState({ loading: false, error: t("配置拉取失败：") + e.message }); }
}
async function op(action: string, label: string) {
  setState({ busy: true, error: null, msg: null });
  try {
    const r = await fetch(API(`/api/extensions/aiti-channels/${action}`), { method: "POST" });
    const d = await r.json();
    setState({ busy: false, error: d.error ? `${label}${t("失败：")}${d.error}` : null, msg: d.note || (d.ok ? `${label}${t("完成")}` : null) });
    await refreshStatus(); await refreshSessions();
    try { window.dispatchEvent(new CustomEvent("aiti-channels:bots-changed")); } catch { /* ignore */ }
  } catch (e: any) { setState({ busy: false, error: `${label}${t("失败：")}` + e.message }); }
}
/** 触发 cc-connect reload（热应用）或 restart（自动重启） */
export async function ccAction(action: string, label: string) {
  setState({ busy: true, error: null, msg: null });
  try {
    const r = await fetch(API(`/api/extensions/aiti-channels/${action}`), { method: "POST" });
    const d = await r.json();
    if (d.ok && d.data) {
      const msg = d.data.projects_updated
        ? `${t("已热应用配置 → 项目：")}${d.data.projects_updated.join("、")}`
        : (d.data.message || t("reload 已触发"));
      setState({ busy: false, msg });
    } else {
      setState({ busy: false, error: d.error || (label + t("失败")) });
    }
    await refreshStatus();
    try { window.dispatchEvent(new CustomEvent("aiti-channels:bots-changed")); } catch { /* ignore */ }
  } catch (e: any) { setState({ busy: false, error: label + t("失败：") + e.message }); }
}

// ---------- Tab 定义 ----------
// t() runs at RENDER time (a module-level const would evaluate before __setCtx,
// leaving every nav label stuck on the raw zh key in any locale).
function TABS(): [string, string, string][] {
  // v3 IA: six tabs (plan §3.1). Install/Config/Log live inside System; Cron/
  // Providers/Skills inside Automation; Sessions/MsgLog inside Chat; Projects/
  // Channels content is absorbed by bot rows. "remote" stays reachable
  // (overview card + renderTab) but is intentionally not in the nav.
  return [
    ["overview", "home", t("总览")],
    ["bots", "bot", t("项目")],
    ["chat", "msg", t("对话")],
    ["automate", "clock", t("自动化")],
    ["system", "settings", t("系统")],
    // "original" 保留渲染与深链（renderTab + LEGACY_TAB），不再占导航位（方案 §3.2）
  ];
}

/** Legacy tab keys (v2 15-tab IA) map onto the six-tab homes so stale state,
 *  quick links and docs deep-links keep working. */
const LEGACY_TAB: Record<string, string> = {
  install: "system", config: "system", log: "system",
  projects: "bots", channels: "bots",
  sessions: "chat", msglog: "chat",
  cron: "automate", providers: "automate", skills: "automate",
};
function normalizeTab(tab: string): string {
  return LEGACY_TAB[tab] || tab;
}

// ---------- Tab 内容 ----------
function renderTab() {
  switch (state.tab) {
    case "overview": return <TabOverview />;
    case "bots": return <TabBots instance={state.curInstance} />;
    case "remote": return <RemoteView />;
    case "chat": return <TabChatView />;
    case "automate": return <TabAutomateView />;
    case "system": return <TabSystemView />;
    case "original": return <TabOriginal />;
    default: return <TabOverview />;
  }
}

// ---------- 🏠 总览 ----------

/** State-driven onboarding (plan §3.2): the next step follows the instance's real
 *  state — install → start → wizard (no bots) → channel diagnostics → ready
 *  (phone QR + chat). Replaces the v2 static four-step copy. */
function Onboarding({ running, installed, botCount, bound, connected }: { running: boolean; installed: boolean; botCount: number; bound: number; connected: string[] }) {
  const step = !installed ? 0 : !running ? 1 : botCount === 0 ? 2 : bound === 0 ? 3 : 4;
  const STEPS: Array<{ label: string; hint: string; cta: string; go: () => void }> = [
    { label: t("安装实例"), hint: t("cc-connect 尚未安装——装好后才能托管 IM 渠道。"), cta: t("去安装"), go: () => setState({ tab: "system" }) },
    { label: t("启动实例"), hint: t("实例已安装但未运行——启动后 IM 渠道才会连上。"), cta: t("启动"), go: () => { void ccAction("start", t("启动")); } },
    { label: t("创建第一个机器人"), hint: t("向导五步：命名 → 选平台 → 凭据 → 生效 → 验证，全程不换 tab。"), cta: t("打开向导"), go: () => openWizard() },
    { label: t("连接平台"), hint: t("机器人已建但还没有平台连上（绑定为 0）——去机器人 tab 完成扫码/绑定。"), cta: t("机器人诊断"), go: () => setState({ tab: "bots" }) },
    { label: t("全就绪"), hint: t("手机扫码远程控制，或直接进对话。"), cta: t("手机接入"), go: () => setState({ tab: "remote" }) },
  ];
  const cur = STEPS[step];
  return (
    <div style={{ fontSize: 12, lineHeight: 1.8, background: "rgba(99,102,241,0.07)", border: "1px solid rgba(99,102,241,0.25)", borderRadius: 10, padding: "10px 12px", display: "flex", flexDirection: "column", gap: 4 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 11, fontWeight: 700, color: "var(--accent, #4f46e5)" }}>{`${t("下一步")} (${step + 1}/5)`}</span>
        <span style={{ fontWeight: 700 }}>{cur.label}</span>
        <button style={{ ...btnStyle, marginLeft: "auto", background: "rgba(99,102,241,0.14)", color: "var(--accent, #4f46e5)", border: "1px solid rgba(99,102,241,0.35)" }} onClick={cur.go}>{cur.cta}</button>
      </div>
      <div style={{ fontSize: 11, color: C.muted }}>{cur.hint}</div>
    </div>
  );
}

/** Diagnostics rows: stable codes from lib/diagnostics.ts → localized text.
 *  Facts only — what was observed, where, how many times. No inferred causes. */
function diagText(d: any): string {
  const p = d.params || {};
  const at = String(p.last || "").slice(11, 16);
  switch (d.code) {
    case "config.missing":
      return `${t("缺少必填项：")}${p.field}`;
    case "config.placeholder":
      return `${t("占位值：")}${p.field} = "${p.value ?? ""}"`;
    case "config.port":
      return `${t("端口超出范围：")}${p.field} = ${p.value}`;
    case "config.no-platforms":
      return t("该项目没有配置任何渠道");
    case "config.duplicate-project":
      return t("项目名重复");
    case "runtime.dingtalk-auth":
      return `${t("钉钉鉴权失败")}${p.count}${t(" 次")}${at ? ` · ${t("最近")} ${at}` : ""}`;
    case "runtime.bind":
      return `${t("端口监听失败")}${p.count}${t(" 次")}${at ? ` · ${t("最近")} ${at}` : ""}`;
    case "runtime.panic":
      return `${t("日志出现 panic")}${p.count}${t(" 条")}`;
    case "runtime.agent":
      return `${t("日志出现不支持 agent 类型的提示")}${p.count}${t(" 条")}`;
    case "runtime.error":
      return `${t("日志错误")}${p.count}${t(" 条")}：${p.msg || ""}`;
    default:
      return d.code;
  }
}

function TabOverview() {
  const s = state.status || {};
  const running = !!s.running;
  const projects = (s.cfg && s.cfg.projects) || [];
  const platforms: Record<string, number> = {};
  projects.forEach((p: any) => (p.platforms || []).forEach((pl: any) => { platforms[pl.type] = (platforms[pl.type] || 0) + 1; }));
  const inst = state.install || {};
  const statusColor = running ? (s.sockAlive ? "var(--ok, #22c55e)" : "var(--warn, #eab308)") : "var(--danger, #ef4444)";
  // Dashboard stat: bound bot count (bots aggregate; mgmt sessions_count sum when reachable)
  const [botStat, setBotStat] = useState<{ count: number; sessions: number | null; bound: number }>({ count: 0, sessions: null, bound: 0 });
  // Dashboard extras: uptime / connected platforms / recent sessions (mgmt /status + per-project sessions)
  const [dash, setDash] = useState<{ uptime: string | null; connected: string[]; recent: Array<{ project: string; name: string; updated_at: string }> }>({ uptime: null, connected: [], recent: [] });
  useEffect(() => {
    let alive = true;
    (async () => {
      try {
        const r = await fetch(API(`/api/extensions/aiti-channels/bots?instance=${encodeURIComponent(state.curInstance)}`), { cache: "no-store" });
        const d = await r.json();
        if (!alive || !d.ok) return;
        const bots = [...(d.bots || []), ...(d.configOnly || [])];
        const sess = bots.reduce((n: number, b: any) => n + (typeof b.sessions_count === "number" ? b.sessions_count : 0), 0);
        setBotStat({ count: bots.length, sessions: bots.some((b: any) => typeof b.sessions_count === "number") ? sess : null, bound: bots.filter((b: any) => b.bound).length });
      } catch { /* ignore */ }
      if (!running) return;
      try {
        const st = await fetch(API(`/api/extensions/aiti-channels/mgmt/status?instance=${encodeURIComponent(state.curInstance)}`), { cache: "no-store" }).then((x) => x.json()).then((x) => (x && x.data ? x.data : x));
        const up = Number(st?.uptime_seconds ?? 0);
        const fmt = (s: number) => (s >= 86400 ? `${Math.floor(s / 86400)}d ${Math.floor((s % 86400) / 3600)}h` : s >= 3600 ? `${Math.floor(s / 3600)}h ${Math.floor((s % 3600) / 60)}m` : `${Math.floor(s / 60)}m`);
        const recent: Array<{ project: string; name: string; updated_at: string }> = [];
        for (const pj of ((s.cfg && s.cfg.projects) || []).slice(0, 4).map((p: any) => p.name)) {
          try {
            const sr = await fetch(API(`/api/extensions/aiti-channels/mgmt/projects/${encodeURIComponent(pj)}/sessions?instance=${encodeURIComponent(state.curInstance)}`), { cache: "no-store" }).then((x) => x.json()).then((x) => (x && x.data ? x.data : x));
            for (const ss of (sr?.sessions || []).slice(0, 3)) recent.push({ project: pj, name: ss.name || ss.chat_name || ss.session_key, updated_at: ss.updated_at || "" });
          } catch { /* project unreachable */ }
        }
        recent.sort((a, b) => (b.updated_at || "").localeCompare(a.updated_at || ""));
        if (alive) setDash({ uptime: up > 0 ? fmt(up) : null, connected: Array.isArray(st?.connected_platforms) ? st.connected_platforms : [], recent: recent.slice(0, 5) });
      } catch { /* instance down */ }
    })();
    return () => { alive = false; };
  }, [state.curInstance, running]);
  const stat = (label: string, value: any, color?: string, target?: string) => {
    const inner = (
      <>
        <span style={{ fontSize: 11, color: C.muted }}>{label}</span>
        <span style={{ fontSize: 18, fontWeight: 600, color: color || C.text, fontVariantNumeric: "tabular-nums" }}>{value == null ? "-" : String(value)}</span>
      </>
    );
    if (!target) return <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 4, minWidth: 0 }}>{inner}</div>;
    return (
      <button type="button" title={t("View list")} onClick={() => setState({ tab: target })}
        style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 4, minWidth: 0, cursor: "pointer", textAlign: "left" }}>
        {inner}
      </button>
    );
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {/* 状态横幅（一行式；实例控制在头部 ⋯/Start/Stop——单一控制点） */}
      <div style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
        <span style={{ width: 12, height: 12, borderRadius: "50%", background: statusColor, flexShrink: 0 }} />
        <span style={{ fontSize: 15, fontWeight: 700 }}>{running ? t("cc-connect 运行中") : t("cc-connect 未运行")}</span>
        <span style={{ fontSize: 12, color: C.muted }}>{`${s.version || "?"} · pid ${s.pid || "-"}${running && dash.uptime ? " · " + dash.uptime : ""}`}</span>
        <span style={{ fontSize: 11, color: C.muted, marginLeft: "auto" }}>{`[mgmt :${s.port9820 ? "9820" : "-"}] [bridge :${(s.cfg && s.cfg.bridge && s.cfg.bridge.port) || "-"}]`}</span>
      </div>
      {/* diagnostics — config problems and log errors must be visible without reading cc-connect.log */}
      {(() => {
        const dg = s.diagnostics || { items: [], errors: 0, warnings: 0 };
        const items: any[] = dg.items || [];
        if (items.length === 0) return null;
        const hasErr = (dg.errors || 0) > 0;
        const tone = hasErr ? "var(--danger, #ef4444)" : "var(--warn, #eab308)";
        return (
          <div style={{ ...cardStyle, border: `1px solid color-mix(in srgb, ${tone} 45%, transparent)`, background: `color-mix(in srgb, ${tone} 7%, transparent)`, display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ ...sectionTitle, color: tone }}>{`⚠ ${t("诊断")} · ${t("错误")} ${dg.errors || 0} / ${t("提示")} ${dg.warnings || 0}`}</div>
            {items.map((d, i) => {
              const c = d.level === "error" ? "var(--danger, #ef4444)" : "var(--warn, #eab308)";
              return (
                <div key={i} style={{ display: "flex", gap: 6, alignItems: "baseline", fontSize: 12 }}>
                  <span style={{ color: c, flexShrink: 0 }}>{d.level === "error" ? "✕" : "!"}</span>
                  {d.scope && <span style={{ fontFamily: "var(--font-mono, monospace)", fontSize: 10.5, color: C.muted, flexShrink: 0 }}>{d.scope}</span>}
                  <span style={{ minWidth: 0, wordBreak: "break-word" }}>{diagText(d)}</span>
                </div>
              );
            })}
          </div>
        );
      })()}
      {/* stat figures — equal-track grid so rows end flush on narrow panels */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(150px, 1fr))", gap: 8 }}>
        {stat(t("项目"), projects.length, undefined, "bots")}
        {stat(t("已连平台"), running ? dash.connected.length : platforms.length ? Object.keys(platforms).length : "-", undefined, "bots")}
        {stat(t("Bot 会话"), botStat.sessions ?? state.sessions.length, undefined, "chat")}
        {stat(t("消息记录"), state.msgLog.length, undefined, "chat")}
      </div>
      {/* recent sessions (cross-project) */}
      {dash.recent.length > 0 && (
        <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={sectionTitle}>{t("最近会话")}</div>
          {dash.recent.map((r2, i) => (
            <div key={i} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11.5 }}>
              <span style={{ fontFamily: "var(--font-mono, monospace)", fontSize: 10.5, color: C.muted, flexShrink: 0 }}>{r2.project}</span>
              <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: C.muted }}>{r2.name}</span>
              <span style={{ fontSize: 10, color: C.muted }}>{(r2.updated_at || "").replace("T", " ").slice(0, 16)}</span>
            </div>
          ))}
        </div>
      )}
      {/* 安装状态摘要 */}
      {inst && (
        <div style={{ ...cardStyle, display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center" }}>
          <span style={{ fontSize: 12, fontWeight: 700 }}><Ic size={12} paths={ICON.package} />{t("版本")}</span>
          <span style={{ fontFamily: "var(--font-mono, monospace)", fontSize: 11, color: inst.current ? C.muted : "var(--danger, #ef4444)" }}>{`${t("当前")} ${inst.current || t("未安装")}`}</span>
          {inst.latest && <span style={{ fontFamily: "var(--font-mono, monospace)", fontSize: 11, color: C.muted }}>{`${t("最新")} ${inst.latest}`}</span>}
          {inst.localNewer && <span style={{ fontSize: 11, color: "#2563eb" }}>{t("本地版本更新")}</span>}
          {inst.needUpdate && <span style={{ fontSize: 11, color: "#ea580c" }}><Ic size={12} paths={ICON.upRight} />{t("有新版本")}</span>}
          <button style={{ ...btnStyle, marginLeft: "auto" }} onClick={() => setState({ tab: "install" })}>{t("去安装")}</button>
        </div>
      )}
      {/* 快捷入口 */}
      <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={sectionTitle}>{t("快捷操作")}</div>
        <Onboarding running={running} installed={!!(inst && inst.current)} botCount={botStat.count} bound={botStat.bound} connected={dash.connected} />
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {[["bots", "bot", t("新建项目")], ["chat", "msg", t("聊天")], ["config", "fileEdit", t("编辑配置")], ["original", "monitor", t("打开管理台")]].map(([k, icon, l]) =>
            <button key={k} style={{ ...btnStyle, flex: 1, minWidth: 110 }} onClick={() => setState({ tab: k })}>{l}</button>)}
          <button style={{ ...btnStyle, flex: 1, minWidth: 100 }} onClick={openRemote}><span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}><Ic size={13} paths={ICON.mobile} />{t("移动端远程控制")}</span></button>
        </div>
      </div>
      {/* 配置摘要 */}
      {s.cfg && (
        <div style={{ ...cardStyle, fontSize: 12, lineHeight: 1.8, display: "flex", flexDirection: "column", gap: 2 }}>
          <div style={sectionTitle}>{t("配置摘要")}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 5 }}><Ic size={11} paths={ICON.file} />{" " + (s.cfg.path || "")}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 5 }}><Ic size={11} paths={ICON.settings} />{" [management] " + (s.cfg.management && s.cfg.management.enabled ? t("开") : t("关")) + " :" + (s.cfg.management && s.cfg.management.port) + " · [bridge] " + (s.cfg.bridge && s.cfg.bridge.enabled ? t("开") : t("关")) + " :" + (s.cfg.bridge && s.cfg.bridge.port)}</div>
          <div><Ic size={12} paths={ICON.folder} />{t(" 项目：") + projects.map((p: any) => p.name).join("、") || t("无")}</div>
        </div>
      )}
    </div>
  );
}

// ---------- 📦 安装 ----------
function TabInstall() {
  const inst = state.install || {};
  // 版本号自动带：预填 latest（不需要用户输入）
  const target = state.installTag || (inst.latest ? inst.latest : "");
  const latest = !!inst.latest;
  const isLatest = !!(inst.current && inst.latest && inst.current === inst.latest);
  const doInstall = async (e?: any) => {
    e && e.preventDefault();
    setState({ busy: true, error: null, msg: null });
    try {
      const r = await fetch(API("/api/extensions/aiti-channels/install"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ tag: target || undefined, systemBin: true }) });
      const d = await r.json();
      setState({ busy: false, error: d.error ? t("安装失败：") + d.error : null, msg: d.ok ? `已安装 ${d.version}（${d.triple}${t("）到托管目录，sudo 可用时已同步系统 bin")}` : null });
      await refreshInstall(); await refreshStatus();
    } catch (e2: any) { setState({ busy: false, error: t("安装失败：") + e2.message }); }
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12, maxWidth: 640 }}>
      <div style={{ ...sectionTitle, display: "flex", alignItems: "center", gap: 5 }}><Ic size={13} paths={ICON.package} />{t("cc-connect 安装 / 更新（justget 多源竞速 + gitee 镜像）")}</div>
      <button style={btnStyle} disabled={state.loading} onClick={() => refreshInstall()}><Ic size={13} paths={ICON.refresh} />{t("检测版本")}</button>
      {/* 版本状态 */}
      <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
        <div style={{ ...cardStyle, flex: 1, minWidth: 160, display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: 11, color: C.muted }}>{t("当前安装")}</span>
          <span style={{ fontSize: 18, fontWeight: 700 }}>{inst.current || t("未安装")}</span>
          <span style={{ fontSize: 10, color: C.muted, wordBreak: "break-all" }}>{inst.currentBin || ""}</span>
        </div>
        <div style={{ ...cardStyle, flex: 1, minWidth: 160, display: "flex", flexDirection: "column", gap: 4 }}>
          <span style={{ fontSize: 11, color: C.muted }}>{t("最新发布")}</span>
          <span style={{ fontSize: 18, fontWeight: 700, color: isLatest ? "#16a34a" : (inst.needUpdate ? "#ea580c" : C.text) }}>{inst.latest || t("未知")}</span>
          <span style={{ fontSize: 10, color: C.muted }}>{`${t("源：")}${inst.latestSource || "-"}${isLatest ? t(" · 已是最新") : (inst.needUpdate ? t(" · 可更新") : "")}`}</span>
        </div>
      </div>
      {/* 下载源信息 */}
      <div style={{ ...cardStyle, fontSize: 12, lineHeight: 1.8, display: "flex", flexDirection: "column", gap: 2 }}>
        <div style={sectionTitle}>{t("下载方式")}</div>
        <div style={{ display: "flex", alignItems: "center", gap: 5 }}><Ic size={11} paths={ICON.wrench} />{t(" 下载器：justget（多源竞速分块下载） — ") + (inst.justgetCli || "-")}</div>
        <div style={{ display: "flex", alignItems: "center", gap: 5 }}><Ic size={10} paths={ICON.circle} />{t("主源 GitHub：") + (inst.sources?.github || "-")}</div>
        <div>{t("镜像 Gitee（国内快，谁快用谁）：") + (inst.sources?.gitee || "-")}</div>
        <div style={{ color: C.muted }}><Ic size={12} paths={ICON.package} />{t(" 安装位置：") + (inst.managedBin || "-") + t("（免 sudo；sudo 可用时同步 /usr/local/bin/cc-connect）")}</div>
      </div>
      {/* 安装表单 */}
      <form onSubmit={doInstall} style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ fontSize: 12, fontWeight: 700 }}>{isLatest ? t("已是最新版本") : t("执行安装 / 更新")}</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <div style={{ ...inp, flex: 1, display: "flex", alignItems: "center", background: "rgba(0,0,0,0.04)", color: C.muted }}>
            <span style={{ fontSize: 12 }}>{t("版本：") + (target || t("自动获取最新"))}</span>
          </div>
          {isLatest
            ? <button type="button" style={{ ...btnStyle, background: "color-mix(in srgb, var(--ok, #22c55e) 12%, transparent)", color: "#16a34a", border: "1px solid color-mix(in srgb, var(--ok, #22c55e) 30%, transparent)" }} disabled>{t("已是最新")}</button>
            : <button type="submit" style={{ ...btnStyle, background: C.accent, color: "var(--accent-contrast, #fff)", border: "none" }} disabled={state.busy || !latest}>{state.busy ? t("下载中…") : t("安装 / 更新")}</button>}
        </div>
        <div style={{ fontSize: 10, color: C.muted }}>{t("版本自动取最新发布版（无需手动输入）；下载较大（约 50MB 二进制），耗时取决于网络；进度看服务端日志。")}</div>
      </form>
      {/* 提示 */}
      {inst.error && <div style={{ fontSize: 11, color: "#ea580c" }}>{t("版本检测告警：") + inst.error}</div>}
      <div style={{ ...cardStyle, fontSize: 11, color: C.muted, lineHeight: 1.7 }}>{t("说明：安装后当前运行进程不受影响；下次重启（♻自重启/restart-cc）会用新版本。安装源是我们的 fork 构建（含上游尚未发布的本地定制），升级前请注意。")}</div>
    </div>
  );
}

// ---------- 📝 配置 ----------
function TabConfig() {
  // ---- 表单辅助 ----
  const f = state.configForm;
  const up = (patch: any) => setState({ configForm: { ...state.configForm, ...patch } });
  const upProj = (i: number, patch: any) => { const ps = state.configForm.projects.slice(); ps[i] = { ...ps[i], ...patch }; up({ projects: ps }); };
  const upPlat = (pi: number, pli: number, patch: any) => { const ps = state.configForm.projects.slice(); const pls = ps[pi].platforms.slice(); pls[pli] = { ...pls[pli], ...patch }; ps[pi] = { ...ps[pi], platforms: pls }; up({ projects: ps }); };
  const delProj = (i: number) => { const ps = state.configForm.projects.slice(); ps.splice(i, 1); up({ projects: ps.length ? ps : [{ name: "", agent: "piweb", work_dir: "", platforms: [{ type: "dingtalk", client_id: "", client_secret: "", agent_id: "" }] }] }); };
  const delPlat = (pi: number, pli: number) => { const ps = state.configForm.projects.slice(); const pls = ps[pi].platforms.slice(); pls.splice(pli, 1); ps[pi] = { ...ps[pi], platforms: pls.length ? pls : [{ type: "dingtalk", client_id: "", client_secret: "", agent_id: "" }] }; up({ projects: ps }); };
  const addProj = () => up({ projects: [...state.configForm.projects, { name: "", agent: "piweb", work_dir: "", platforms: [{ type: "dingtalk", client_id: "", client_secret: "", agent_id: "" }] }] });
  const addPlat = (pi: number) => { const ps = state.configForm.projects.slice(); ps[pi] = { ...ps[pi], platforms: [...ps[pi].platforms, { type: "dingtalk", fields: {} }] }; up({ projects: ps }); };
  const upField = (pi: number, pli: number, key: string, v: string) => {
    const ps = state.configForm.projects.slice();
    const pls = ps[pi].platforms.slice();
    pls[pli] = { ...pls[pli], fields: { ...(pls[pli].fields || {}), [key]: v } };
    ps[pi] = { ...ps[pi], platforms: pls };
    up({ projects: ps });
  };
  /** 生成前必填校验：按 schema 检查每个平台的 required 字段 */
  const validatePlatforms = (): string | null => {
    for (const pj of state.configForm.projects) {
      for (const pl of pj.platforms || []) {
        const sch = platformSchema(pl.type);
        if (!sch) continue;
        for (const f of sch.fields) {
          if (f.required && !(pl.fields || {})[f.key]) return `${t("项目「")}${pj.name || t("未命名")}」的 ${sch.label} 缺必填项：${f.label}`;
        }
      }
      if (pj.agent === "piweb" && !pj.work_dir) return `${t("项目「")}${pj.name || t("未命名")}${t("」是 piweb（pi-web 会话），需要填 work_dir")}`;
    }
    return null;
  };

  const genAndSave = async (confirmOverwrite?: boolean): Promise<boolean> => {
    setState({ busy: true, error: null, msg: null });
    try {
      // 缺陷 6：服务端对已存在配置要求 confirmOverwrite —— 409 时弹确认框而非裸错误
      const r = await fetch(API(`/api/extensions/aiti-channels/config-gen?instance=${state.curInstance}`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...state.configForm, ...(confirmOverwrite ? { confirmOverwrite: true } : {}) }) });
      const d = await r.json();
      if (r.status === 409 && d.overwriteRequired) {
        setState({ busy: false });
        if (await uiConfirm({ title: t("配置"), message: t("配置文件已存在。整份重新生成会覆盖现有文件（服务端已自动备份）。确认覆盖？"), confirmText: t("继续"), cancelText: t("取消"), danger: true })) return await genAndSave(true);
        return false;
      }
      const ok = !!d.ok && !d.error;
      setState({ busy: false, error: d.error ? t("配置生成失败：") + d.error : null, msg: d.note || (d.ok ? t("配置已生成") : null) });
      return ok;
    } catch (e: any) { setState({ busy: false, error: t("配置生成失败：") + e.message }); return false; }
  };
  const startInst = async () => {
    setState({ busy: true, error: null, msg: null });
    try {
      const r = await fetch(API(`/api/extensions/aiti-channels/start?instance=${state.curInstance}`), { method: "POST" });
      const d = await r.json();
      setState({ busy: false, error: d.error ? t("启动失败：") + d.error : null, msg: d.note || (d.ok ? t("已启动") : null) });
      await refreshStatusInst();
    } catch (e: any) { setState({ busy: false, error: t("启动失败：") + e.message }); }
  };
  /** 生命周期开关：随 pi-web 启动（写 instances.json lifecycle；服务启动钩子据此自动拉起） */
  const toggleStartWithPiWeb = async (inst: any, on: boolean) => {
    setState({ busy: true, error: null, msg: null });
    try {
      const r = await fetch(API("/api/extensions/aiti-channels/instance"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: "save", id: inst.id, name: inst.name, config: inst.config, dataDir: inst.dataDir, lifecycle: { startWithPiWeb: on, onPiWebStop: "keep-running" } }) });
      const d = await r.json();
      setState({ busy: false, error: d.error ? t("保存失败：") + d.error : null, msg: d.ok ? (on ? t("已开启：pi-web 启动时自动拉起本实例") : t("已关闭")) : null });
      await refreshInstances();
    } catch (e: any) { setState({ busy: false, error: t("保存失败：") + e.message }); }
  };

  const createInst = async () => {
    const ni = state.newInst;
    if (!ni.id || !ni.dataDir) { setState({ error: t("需要实例 id + dataDir（cc-connect 数据目录）") }); return; }
    setState({ busy: true, error: null, msg: null });
    try {
      const r = await fetch(API("/api/extensions/aiti-channels/instance"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: "create", id: ni.id, name: ni.name || ni.id, dataDir: ni.dataDir }) });
      const d = await r.json();
      setState({ busy: false, error: d.error ? t("创建失败：") + d.error : null, msg: d.ok ? t("实例已创建，填写下方表单生成配置") : null, curInstance: d.ok ? ni.id : state.curInstance, newInst: { id: "", name: "", dataDir: "" } });
      await refreshInstances(); await refreshStatusInst();
    } catch (e: any) { setState({ busy: false, error: t("创建失败：") + e.message }); }
  };

  // ➕ 添加配置向导：只填名字 → 后端自动分配 id/dataDir/端口/token → 建实例 + 预填表单（piweb 项目 + IM 壳）
  const addCfgOpen = (v: boolean) => setState({ addCfg: { open: v, name: "" } });
  const addCfgRun = async () => {
    const name = String(state.addCfg.name || "").trim();
    if (!name) { setState({ error: t("先填配置名（如 my-im）") }); return; }
    setState({ busy: true, error: null, msg: null });
    try {
      // ① 自动分配 id/dataDir/端口/token
      const s = await (await fetch(API("/api/extensions/aiti-channels/suggest-config"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ name }) })).json();
      if (!s.ok) { setState({ busy: false, error: t("分配失败：") + (s.error || "?") }); return; }
      // ② 建实例
      const c = await (await fetch(API("/api/extensions/aiti-channels/instance"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ op: "create", id: s.id, name: s.name, dataDir: s.dataDir }) })).json();
      if (!c.ok) { setState({ busy: false, error: t("创建失败：") + (c.error || "?") }); return; }
      // ③ 预填表单（piweb 项目 + 钉钉 IM 壳）+ 切实例
      setState({
        busy: false,
        addCfg: { open: false, name: "" },
        curInstance: s.id,
        configForm: {
          management: { port: s.managementPort, token: s.token },
          bridge: { port: s.bridgePort },
          projects: [{ name: "", agent: "piweb", work_dir: "", platforms: [{ type: "dingtalk", client_id: "", client_secret: "", agent_id: "" }] }],
        },
        msg: `${t("配置「")}${s.name}」已建（端口 ${s.managementPort}/${s.bridgePort} 自动分配）。填 workspace 路径 + IM 凭证，然后点 生成并启动`,
      });
      await refreshInstances(); await refreshStatusInst();
    } catch (e: any) { setState({ busy: false, error: t("添加配置失败：") + e.message }); }
  };
  // 🚀 生成并启动：校验 → config-gen 成功后自动 start
  const genStart = async () => {
    const err = validatePlatforms();
    if (err) { setState({ error: err }); return; }
    const ok = await genAndSave();
    if (!ok) return; // 生成失败/用户取消覆盖 —— 不继续 start（修复 409 取消后仍 start 的连锁）
    await startInst();
  };
  const genAndSave2 = genAndSave; // 别名：仅生成也走校验

  // ---- 扫码授权向导（feishu；device flow 标准轮询——OAuth Device Authorization Grant 协议要求，
  //      completed/denied/expired 即停，非实时刷新）----
  const wizRef = useRef<any>(null);
  const stopWiz = () => { if (wizRef.current) { clearInterval(wizRef.current); wizRef.current = null; } setState({ setupWiz: null }); };
  useEffect(() => () => { if (wizRef.current) clearInterval(wizRef.current); }, []);
  const startWiz = async (pi: number, pli: number) => {
    const sch = platformSchema(state.configForm.projects[pi].platforms[pli].type);
    if (!sch?.wizard) return;
    setState({ busy: true, setupWiz: { platform: sch.wizard, status: "begin", err: null } });
    try {
      const r = await fetch(API(`/api/extensions/aiti-channels/setup/${sch.wizard}/begin`), { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
      const d = await r.json();
      const dd = d.data?.data || d.data || {}; // 代理包一层 + cc-connect mgmtJSON 再包一层
      if (!d.ok || !dd.qr_url) { setState({ busy: false, setupWiz: { platform: sch.wizard, status: "error", err: d.error || dd.error || t("begin 失败（实例未运行？）") } }); return; }
      const interval = Math.max((Number(dd.interval) || 5) * 1000, 3000);
      setState({ busy: false, setupWiz: { platform: sch.wizard, status: "pending", qrUrl: dd.qr_url, deviceCode: dd.device_code, err: null } });
      // QR image for the wizard (link stays as the scan-fallback)
      try { const img = await qrDataUrl(dd.qr_url, { size: 140 }); const w: any = state.setupWiz; if (w && w.status === "pending") setState({ setupWiz: { ...w, qrImg: img } }); } catch { /* qrcode unavailable → link only */ }
      const tick = async () => {
        try {
          const pr = await fetch(API(`/api/extensions/aiti-channels/setup/${sch.wizard}/poll`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ device_code: wizDevice.current }) });
          const pd = await pr.json();
          const s = pd.data?.data || pd.data || {};
          if (s.status === "completed" && s.app_id) {
            stopWiz();
            upField(pi, pli, "app_id", String(s.app_id));
            upField(pi, pli, "app_secret", String(s.app_secret || ""));
            setState({ setupWiz: { platform: sch.wizard, status: "done", err: null } });
            return;
          }
          if (s.status === "denied" || s.status === "expired" || s.status === "error") {
            stopWiz();
            setState({ setupWiz: { platform: sch.wizard, status: "error", err: s.status + (s.error ? ": " + s.error : "") } });
          }
        } catch { /* 网络抖动继续下一轮 */ }
      };
      wizDevice.current = d.data.device_code;
      wizRef.current = setInterval(tick, interval);
    } catch (e: any) { setState({ busy: false, setupWiz: { platform: sch.wizard, status: "error", err: e.message } }); }
  };
  const wizDevice = useRef<any>(null);

  const cur = (state.instances || []).find((i: any) => i.id === state.curInstance);
  const instStatus = state.status || {};
  const running = !!instStatus.running;
  const field = (label: string, value: any, onChange: (v: string) => void, ph?: string) => (
    <div style={{ display: "flex", flexDirection: "column", gap: 3, flex: 1, minWidth: 120 }}>
      <span style={{ fontSize: 10, color: C.muted }}>{label}</span>
      <input value={value} placeholder={ph || ""} onChange={(e) => onChange(e.target.value)} style={inp} />
    </div>
  );

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {/* 实例选择 + 新建 */}
      <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ fontSize: 13, fontWeight: 700 }}>{t("实例")}</span>
          <select value={state.curInstance} onChange={(e) => { setState({ curInstance: e.target.value }); void refreshStatusInst(); }} style={{ ...inp, flex: 1, maxWidth: 220, cursor: "pointer" }}>
            {(state.instances || []).map((i: any) => <option key={i.id} value={i.id}>{`${i.id}${i.name && i.name !== i.id ? " · " + i.name : ""}`}</option>)}
          </select>
          <span style={{ fontSize: 11, color: C.muted }}>{running ? `● 运行中 ${instStatus.version || ""}` : t("○ 未运行")}</span>
          <button style={{ ...btnStyle, background: "var(--ok, #22c55e)", color: "#fff", border: "none" }} disabled={state.busy} onClick={startInst}>
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}><Ic size={13} paths={running ? ICON.refresh : ICON.play} />{running ? t("重启") : t("启动")}</span>
          </button>
          <button style={{ ...btnStyle, marginLeft: "auto" }} onClick={() => refreshInstances()}><Ic size={13} paths={ICON.refresh} />{t("刷新")}</button>
        </div>
        {cur && (
          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={{ fontSize: 11, color: C.muted, fontFamily: "monospace", wordBreak: "break-all" }}>
              {`config: ${cur.config} · dataDir: ${cur.dataDir}${instStatus.sock ? " · sock: " + instStatus.sock : ""}`}
            </div>
            <label style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 11, color: C.muted, cursor: "pointer" }}>
              <input type="checkbox" checked={!!(cur as any).lifecycle?.startWithPiWeb} onChange={(e) => void toggleStartWithPiWeb(cur, e.target.checked)} />
              {t("随 pi-web 启动（服务启动时自动拉起本实例；pi-web 停止/重启实例继续运行）")}
            </label>
          </div>
        )}
        {/* ➕ 添加配置向导：只填名字，其余自动 */}
        <div style={{ display: "flex", flexDirection: "column", gap: 6, borderTop: C.border, paddingTop: 8 }}>
          {!state.addCfg.open ? (
            <button style={{ ...btnStyle, alignSelf: "flex-start", background: "rgba(99,102,241,0.1)", color: C.accent, border: "1px solid rgba(99,102,241,0.3)" }} onClick={() => addCfgOpen(true)}>{t("添加配置（多 workspace × 多 IM，一键建）")}</button>
          ) : (
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
              <input autoFocus placeholder={t("配置名（如 my-im、atest）")} value={state.addCfg.name} onChange={(e) => setState({ addCfg: { ...state.addCfg, name: e.target.value } })} onKeyDown={(e: any) => e.key === "Enter" && addCfgRun()} style={{ ...inp, flex: 1, minWidth: 160 }} />
              <button style={{ ...btnStyle, background: C.accent, color: "var(--accent-contrast, #fff)", border: "none" }} disabled={state.busy} onClick={addCfgRun}>{t("自动创建（id/dataDir/端口全自动）")}</button>
              <button style={btnStyle} onClick={() => addCfgOpen(false)}>{t("取消")}</button>
              <span style={{ fontSize: 10, color: C.muted, flexBasis: "100%" }}>{t("创建后默认带一个 piweb（pi-web 会话）项目 + 钉钉 IM 壳，填路径和凭证即可用")}</span>
            </div>
          )}
        </div>
      </div>
      {/* 全局配置 */}
      <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ fontSize: 13, fontWeight: 700 }}>{t("全局（management / bridge / log）")}</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {field(t("management 端口"), String(f.management.port || ""), (v) => up({ management: { ...f.management, port: v } }), t("如 9820"))}
          {field(t("management token（Web UI 登录）"), f.management.token || "", (v) => up({ management: { ...f.management, token: v } }), t("自动生成/留空"))}
          {field(t("bridge 端口"), String(f.bridge.port || ""), (v) => up({ bridge: { ...f.bridge, port: v } }), t("如 9810"))}
        </div>
      </div>
      {/* 项目列表 */}
      <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <span style={{ fontSize: 13, fontWeight: 700 }}><Ic size={12} paths={ICON.folder} />{t(" 项目（") + state.configForm.projects.length + "）"}</span>
          <button style={{ ...btnStyle, marginLeft: "auto" }} onClick={addProj}>{t("添加项目")}</button>
        </div>
        {state.configForm.projects.map((pj: any, pi: number) => (
          <div key={pi} style={{ display: "flex", flexDirection: "column", gap: 6, border: C.border, borderRadius: 10, padding: 10 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 11, fontWeight: 700, color: C.accent }}>{`项目 ${pi + 1}`}</span>
              <button style={{ ...btnStyle, marginLeft: "auto", color: "var(--danger, #ef4444)", border: "1px solid color-mix(in srgb, var(--danger, #ef4444) 30%, transparent)" }} onClick={() => delProj(pi)}>{t("删除")}</button>
            </div>
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
              {field(t("项目名"), pj.name, (v) => upProj(pi, { name: v }), t("如 atest"))}
              <div style={{ display: "flex", flexDirection: "column", gap: 3, flex: 1, minWidth: 100 }}>
                <span style={{ fontSize: 10, color: C.muted }}>{t("agent 类型")}</span>
                <select value={pj.agent || "piweb"} onChange={(e) => upProj(pi, { agent: e.target.value })} style={{ ...inp, cursor: "pointer" }}>
                  {["piweb", "claudecode", "codex", "cursor", "gemini", "qoder", "opencode"].map((a) => <option key={a} value={a}>{a === "piweb" ? t("piweb（pi-web 会话）") : a}</option>)}
                </select>
              </div>
              {field(t("工作目录 work_dir"), pj.work_dir, (v) => upProj(pi, { work_dir: v }), t("如 /home/.../atest"))}
            </div>
            {pj.agent === "piweb" && pj.work_dir && (
              <div style={{ fontSize: 10, color: C.muted, lineHeight: 1.6 }}>{t("piweb：IM 消息会进")}<b>{pj.work_dir}</b>{t("下的 pi-web 会话（带完整工具能力），会话可在 All Sessions 里打开查看/继续互动；图片附件落在该目录 .cc-connect/attachments/。")}<label style={{ display: "inline-flex", alignItems: "center", gap: 4, marginLeft: 8, cursor: "pointer", color: C.text }}>
                  <input type="checkbox" checked={!!pj.piwebNative} onChange={(e) => upProj(pi, { piwebNative: e.target.checked })} />{t("原生直连（type=piweb，无连接器进程；需新版 cc-connect）")}</label>
              </div>
            )}
            {/* 平台（schema 驱动：每类型字段不同，来源 cc-connect 源码实证） */}
            {(pj.platforms || []).map((pl: any, pli: number) => {
              const sch = platformSchema(pl.type);
              const wiz: any = state.setupWiz;
              // the wizard object itself when it targets this platform (not a boolean —
              // the QR/status UI below reads .status/.qrImg/.qrUrl off it)
              const wizHere = wiz && sch?.wizard && wiz.platform === sch.wizard ? wiz : null;
              return (
              <div key={pli} style={{ display: "flex", flexDirection: "column", gap: 4, border: "1px dashed var(--border, rgba(127,127,127,0.25))", borderRadius: 8, padding: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 10, fontWeight: 700, color: "#0ea5e9" }}><Ic size={11} paths={ICON.plug} />{t(" 平台 ") + (pli + 1)}{sch ? " · " + sch.label : ""}</span>
                  <button style={{ ...btnStyle, marginLeft: "auto", color: "var(--danger, #ef4444)", padding: "3px 8px" }} onClick={() => delPlat(pi, pli)} aria-label={t("删除")}><Ic size={11} paths={ICON.x} /></button>
                </div>
                <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                  <div style={{ display: "flex", flexDirection: "column", gap: 3, flex: 1, minWidth: 100 }}>
                    <span style={{ fontSize: 10, color: C.muted }}>{t("平台类型")}</span>
                    <select value={pl.type} onChange={(e) => upPlat(pi, pli, { type: e.target.value, fields: {} })} style={{ ...inp, cursor: "pointer" }}>
                      {PLATFORM_SCHEMAS.map((s: any) => <option key={s.type} value={s.type}>{s.label}</option>)}
                    </select>
                  </div>
                  {sch ? sch.fields.map((f: any) => (
                    <div key={f.key} style={{ display: "flex", flexDirection: "column", gap: 3, flex: 1, minWidth: 120 }}>
                      <span style={{ fontSize: 10, color: C.muted }}>{f.label}{f.required ? " *" : ""}</span>
                      <input type={f.secret ? "password" : "text"} value={(pl.fields || {})[f.key] || ""} placeholder={f.ph || ""} onChange={(e) => upField(pi, pli, f.key, e.target.value)} style={inp} />
                    </div>
                  )) : (
                    <div style={{ fontSize: 10, color: "#ea580c", alignSelf: "center" }}>{t("该类型未收录参数表——生成后到 config.toml 手填 options")}</div>
                  )}
                </div>
                {/* 申请指引：怎么注册、去哪拿 token */}
                {sch?.guide && (
                  <details style={{ fontSize: 11, color: C.muted }}>
                    <summary style={{ cursor: "pointer", color: "#0ea5e9", userSelect: "none" }}>❓ 怎么注册 / 获取凭证？（{sch.label}）</summary>
                    <ol style={{ margin: "6px 0 0", paddingLeft: 18, lineHeight: 1.8, display: "flex", flexDirection: "column", gap: 2 }}>
                      {sch.guide.steps.map((s: string, si: number) => <li key={si}>{s}</li>)}
                    </ol>
                    {sch.guide.link && <div style={{ marginTop: 4 }}>{t("官网入口：")}<a href={sch.guide.link.url} target="_blank" rel="noreferrer" style={{ color: "#0ea5e9" }}>{sch.guide.link.label}</a></div>}
                    {sch.guide.note && <div style={{ marginTop: 2, color: "var(--warn, #f59e0b)" }}>{sch.guide.note}</div>}
                  </details>
                )}
                {/* 扫码授权（feishu；需实例已启动，management 可达） */}
                {sch?.wizard === "feishu" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                    {!wizHere || wizHere.status === "done" || wizHere.status === "error" || wizHere.status === "begin" ? (
                      <button style={{ ...btnStyle, alignSelf: "flex-start", color: "#0ea5e9", border: "1px solid rgba(14,165,233,0.3)" }} disabled={state.busy} onClick={() => startWiz(pi, pli)}>{t("扫码授权（自动获取 AppID/Secret）")}</button>
                    ) : wizHere.status === "pending" ? (
                      <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap", fontSize: 11 }}>
                        {wizHere.qrImg && <img src={wizHere.qrImg} alt="QR" width={140} height={140} style={{ borderRadius: 8, background: "#fff" }} />}
                        <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                          <a href={wizHere.qrUrl} target="_blank" rel="noreferrer" style={{ color: "#0ea5e9" }}>{t("无法扫码？打开授权页")}</a>
                          <span style={{ color: C.muted }}>{t("等待授权中…完成后凭证自动填入")}</span>
                          <button style={{ ...btnStyle, padding: "2px 8px", alignSelf: "flex-start" }} onClick={stopWiz}>{t("取消")}</button>
                        </div>
                      </div>
                    ) : null}
                    {wizHere?.status === "done" && <div style={{ fontSize: 10, color: "#16a34a" }}>{t("授权成功，凭证已自动填入上方字段")}</div>}
                    {wizHere?.status === "error" && <div style={{ fontSize: 10, color: "#ea580c" }}>{t("授权失败：") + wizHere.err + t("（可手填凭证）")}</div>}
                  </div>
                )}
              </div>
              );
            })}
            <button style={{ ...btnStyle, color: "#0ea5e9", border: "1px solid rgba(14,165,233,0.3)" }} onClick={() => addPlat(pi)}>{t("添加平台")}</button>
          </div>
        ))}
      </div>
      {/* 操作 */}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <button style={{ ...btnStyle, background: "var(--ok, #22c55e)", color: "#fff", border: "none" }} disabled={state.busy} onClick={genStart}><Ic size={13} paths={ICON.play} />{t("生成并启动（配置写入 + 拉起实例）")}</button>
        <button style={btnStyle} disabled={state.busy} onClick={() => genAndSave()}><Ic size={13} paths={ICON.save} />{t("仅生成配置")}</button>
        <button style={btnStyle} onClick={() => setState({ tab: "log" })}><Ic size={13} paths={ICON.list} />{t("查看日志")}</button>
      </div>
      {/* current config reality: actual projects already in this instance's config.toml */}
      {(() => {
        const cur = ((state.status?.cfg?.projects) || []);
        if (!cur.length) return null;
        return (
          <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 4 }}>
            <div style={{ fontSize: 12, fontWeight: 700 }}>{t("config 当前实际项目")}</div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
              {cur.map((p: any) => <span key={p.name} style={chip("rgba(34,197,94,0.14)", "#16a34a")}>{`${p.name} (${(p.platforms || []).length})`}</span>)}
            </div>
            <div style={{ fontSize: 11, color: C.muted, lineHeight: 1.6 }}>{t("上方表单只用于【整份重新生成】config.toml（批量初始化场景）；日常单个项目的增改请走 项目 tab（新建/详情）或 机器人 tab（扫码/Token 接平台）——它们经 cc-connect 官方 API 增量写入并热应用，不覆盖整份配置。")}</div>
            <button style={{ ...btnStyle, alignSelf: "flex-start" }} onClick={() => setState({ tab: "projects" })}>{t("去项目 tab 管理单个项目 →")}</button>
          </div>
        );
      })()}
      <div style={{ ...cardStyle, fontSize: 11, color: C.muted, lineHeight: 1.7 }}>{t("表单化配置：填好项目/平台/凭据 → 生成 config.toml（自动备份）→ 启动实例。每个实例独立 config/dataDir/socket/端口，互不影响。钉钉接入需在钉钉开放平台建应用（Stream 模式，AppKey/AppSecret/AgentId）。")}</div>
    </div>
  );
}

// ---------- 🗂 项目 ----------
function TabProjects() {
  const projects = (state.status && state.status.cfg && state.status.cfg.projects) || [];
  const [manage, setManage] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [form, setForm] = useState<{ name: string; agent: string; workDir: string; type: string; fields: Record<string, string> }>({ name: "", agent: "piweb", workDir: "", type: "telegram", fields: {} });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const sch = platformSchema(form.type);
  const create = async () => {
    if (!form.name.trim()) { setErr(t("需要项目名")); return; }
    setBusy(true); setErr(null);
    try {
      const r = await fetch(API(`/api/extensions/aiti-channels/bot-create-token?instance=${encodeURIComponent(state.curInstance)}`), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project: form.name.trim(), type: form.type, options: form.fields, work_dir: form.workDir.trim() || undefined, agent_type: form.agent || "piweb" }),
      });
      const d = await r.json();
      if (!d.ok && d.status !== 201) { setErr(d.error || `HTTP ${r.status}`); setBusy(false); return; }
      setBusy(false);
      setState({ msg: t("项目已创建（reload 热应用）") });
      setCreating(false);
      setForm({ name: "", agent: "piweb", workDir: "", type: "telegram", fields: {} });
      await ccAction("reload-cc", "reload");
      await refreshStatus();
    } catch (e: any) { setBusy(false); setErr(e.message); }
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <div style={sectionTitle}><Ic size={12} paths={ICON.folder} />{t(" 项目（") + projects.length + "）"}</div>
        <span style={{ fontSize: 11, color: C.muted, marginLeft: "auto" }}>{t("使用流程：新建项目 → 接平台（机器人 tab 扫码/Token）→ 聊天/会话交互")}</span>
        <button style={{ ...btnStyle, background: "rgba(99,102,241,0.14)", color: "var(--accent, #4f46e5)", border: "1px solid rgba(99,102,241,0.35)" }} onClick={() => setCreating(!creating)}>{creating ? t("收起") : "＋ " + t("新建项目")}</button>
      </div>
      {creating && (
        <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input placeholder={t("项目名")} value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} style={inp} />
            <input placeholder="agent_type（缺省 piweb = pi-web 会话）" value={form.agent} onChange={(e) => setForm({ ...form, agent: e.target.value })} style={inp} />
            <input placeholder={t("work_dir（工作目录，可后补）")} value={form.workDir} onChange={(e) => setForm({ ...form, workDir: e.target.value })} style={inp} />
          </div>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
            <span style={{ fontSize: 11, color: C.muted }}>{t("首个平台（可选——之后也可在机器人 tab 扫码/填 token 接入）")}</span>
            <select value={form.type} onChange={(e) => setForm({ ...form, type: e.target.value, fields: {} })} style={{ ...inp, flex: "0 0 200px", cursor: "pointer" }}>
              {PLATFORM_SCHEMAS.map((p) => <option key={p.type} value={p.type}>{p.type}</option>)}
            </select>
          </div>
          {sch && sch.fields.filter((f) => f.required).map((f) => (
            <div key={f.key} style={{ display: "flex", gap: 8, alignItems: "center" }}>
              <span style={{ fontSize: 11, color: C.muted, flex: "0 0 220px" }}>{`${f.label}${f.required ? " *" : ""}`}</span>
              <input type={f.secret ? "password" : "text"} placeholder={f.ph || ""} value={form.fields[f.key] || ""}
                onChange={(e) => setForm({ ...form, fields: { ...form.fields, [f.key]: e.target.value } })} style={inp} />
            </div>
          ))}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button style={{ ...btnStyle, background: "rgba(99,102,241,0.16)", color: "var(--accent, #4f46e5)", border: "1px solid rgba(99,102,241,0.4)" }} disabled={busy} onClick={() => void create()}>{t("创建项目（add-platform + reload 热应用）")}</button>
            <button style={btnStyle} onClick={() => setCreating(false)}>{t("取消")}</button>
            {(form.type === "feishu" || form.type === "lark" || form.type === "weixin") && <span style={{ fontSize: 11, color: "#d97706", alignSelf: "center" }}>{t("扫码接入更顺：到 机器人 tab 新建机器人")}</span>}
          </div>
        </div>
      )}
      {projects.length === 0 && !creating && <div style={{ ...cardStyle, color: C.muted, fontSize: 12 }}>{t("暂无项目 — 点右上「新建项目」，或到 机器人 tab 扫码直建")}</div>}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {projects.map((p: any) => (
          <div key={p.name} style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 14, fontWeight: 700 }}>{p.name}</span>
              <span style={chip("rgba(99,102,241,0.12)", C.accent)}>{p.agentType || "agent"}</span>
              <span style={{ marginLeft: "auto", fontSize: 11, color: C.muted }}>{`${t("会话")} ${p.sessions_count ?? "-"}`}</span>
              <button style={{ ...btnStyle, padding: "4px 10px" }} onClick={() => setManage(manage === p.name ? null : p.name)}>{manage === p.name ? t("收起管理") : t("管理")}</button>
            </div>
            {manage === p.name && <ProjectDetailPanel instance={state.curInstance} project={p.name} onClose={() => setManage(null)} />}
            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
              {(p.platforms || []).map((pl: any) => <span key={pl.type} style={chip("rgba(14,165,233,0.12)", "#0ea5e9")}>{pl.type}</span>)}
              {(p.platforms || []).length === 0 && <span style={{ fontSize: 11, color: C.muted }}>{t("(无平台)")}</span>}
            </div>
            <div style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 11, color: C.muted, fontFamily: "monospace", wordBreak: "break-all" }}>
              <div>{`work_dir: ${(p.agentOptions && p.agentOptions.work_dir) || "-"}`}</div>
              <div>{`bot_name: ${(p.platforms && p.platforms[0] && p.platforms[0].bot_name) || "-"}`}</div>
            </div>
          </div>
        ))}
      </div>
      {err && <div style={{ fontSize: 12, color: "#ea580c" }}>{t("失败：") + err}</div>}
    </div>
  );
}

// ---------- 🔌 渠道 ----------
function TabChannels() {
  const projects = (state.status && state.status.cfg && state.status.cfg.projects) || [];
  // Per-project platform health (mgmt GET /projects/{name} — connected/degraded,
  // Issue #1618) + allow_from editing (PATCH platform_allow_from). Falls back to
  // config-only rows when the instance is down.
  const [health, setHealth] = useState<Record<string, Array<{ type: string; connected: boolean; degraded?: boolean; degraded_reason?: string }>>>({});
  const [allowFrom, setAllowFrom] = useState<Record<string, Record<string, string>>>({});
  useEffect(() => {
    let alive = true;
    (async () => {
      const h: Record<string, any> = {};
      const af: Record<string, any> = {};
      for (const p of projects) {
        try {
          const r = await fetch(API(`/api/extensions/aiti-channels/mgmt/projects/${encodeURIComponent(p.name)}?instance=${encodeURIComponent(state.curInstance)}`), { cache: "no-store" });
          const d = await r.json();
          const det = d && d.data ? d.data : d;
          if (det && Array.isArray(det.platforms)) {
            h[p.name] = det.platforms.map((x: any) => ({ type: x.type, connected: !!x.connected, degraded: !!x.degraded, degraded_reason: x.degraded_reason || x.reason || "" }));
            af[p.name] = det.platform_allow_from || det.allow_from || {};
          }
        } catch { /* instance down → config-only display */ }
      }
      if (alive) { setHealth(h); setAllowFrom(af); }
    })();
    return () => { alive = false; };
  }, [state.curInstance, projects.map((p: any) => p.name).join(",")]);
  const editAllow = (pj: string, type: string) => {
    const cur = (allowFrom[pj] || {})[type] || "";
    void uiPrompt({ title: t("白名单 allow_from"), message: `${pj} / ${type}; ${t("空=不限，逗号分隔")}`, value: cur }).then((v) => {
      if (v === null) return;
      (async () => {
      try {
        const body = { platform_allow_from: { ...(allowFrom[pj] || {}), [type]: v.trim() } };
        const r = await fetch(API(`/api/extensions/aiti-channels/mgmt/projects/${encodeURIComponent(pj)}?instance=${encodeURIComponent(state.curInstance)}`), { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
        setState({ msg: r.ok ? `${t("已保存 allow_from")} ${pj}/${type})` : null, error: r.ok ? null : `${t("保存失败")} HTTP ${r.status}` });
        setAllowFrom({ ...allowFrom, [pj]: { ...(allowFrom[pj] || {}), [type]: v.trim() } });
      } catch (e: any) { setState({ error: t("保存失败：") + e.message }); }
      })();
    });
  };
  const pairs: Array<{ pj: string; type: string }> = [];
  projects.forEach((p: any) => (p.platforms || []).forEach((pl: any) => pairs.push({ pj: p.name, type: pl.type })));
  const hOf = (pj: string, type: string) => (health[pj] || []).find((x) => x.type === type);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={sectionTitle}>{`${t("渠道")} (${pairs.length})`}</div>
      {pairs.length === 0 && <div style={{ ...cardStyle, color: C.muted, fontSize: 12 }}>{t("未配置平台 — 到 配置 在 [[projects.platforms]] 添加")}</div>}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {pairs.map(({ pj, type }) => {
          const h = hOf(pj, type);
          const af = (allowFrom[pj] || {})[type];
          return (
            <div key={`${pj}/${type}`} style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <span aria-hidden style={{ width: 8, height: 8, borderRadius: 4, background: h?.connected ? "var(--ok, #22c55e)" : "var(--text-muted)", flexShrink: 0 }} />
              <span style={{ fontSize: 13, fontWeight: 700 }}>{type}</span>
              <span style={chip("rgba(99,102,241,0.12)", C.accent)}>{pj}</span>
              {h ? (
                h.degraded
                  ? <span style={chip("rgba(245,158,11,0.18)", "#d97706")} title={h.degraded_reason || ""}>{t("degraded")}</span>
                  : <span style={chip("rgba(34,197,94,0.15)", "#16a34a")}>{t("connected")}</span>
              ) : <span style={chip("rgba(127,127,127,0.12)", C.muted)}>{t("（实例未运行，无健康数据）")}</span>}
              {af !== undefined && af !== "" && <span style={chip("rgba(14,165,233,0.12)", "#0ea5e9")}>{`${t("白名单")}: ${String(af).slice(0, 24)}`}</span>}
              <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                <button style={btnStyle} onClick={() => editAllow(pj, type)}>{t("白名单")}</button>
              </span>
            </div>
          );
        })}
      </div>
      <div style={{ ...cardStyle, fontSize: 11, color: C.muted, lineHeight: 1.7 }}>{t("渠道接入（钉钉/飞书/微信…）在 cc-connect 配置 [projects] 的 platforms 里定义（app_id/secret/bot 等）。健康/白名单经 management API 实时读取，出站发消息走 socket API，接入细节见原版管理台。")}</div>
    </div>
  );
}

// ---------- 💬 会话 + 发消息 ----------
function TabSessions() {
  const sessions = state.sessions;
  const f = state.sendForm;
  const send = async (e?: any) => {
    e && e.preventDefault();
    if (!f.project || !f.message) { setState({ error: t("需要项目名 + 消息内容") }); return; }
    setState({ busy: true, error: null, msg: null });
    try {
      const r = await fetch(API("/api/extensions/aiti-channels/send"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(f) });
      const d = await r.json();
      setState({ busy: false, error: d.error ? t("发送失败：") + d.error : null, msg: d.ok ? t("消息已发送并记录日志") : null, sendForm: d.ok ? { project: "", session_key: "", message: "" } : f });
      await refreshMsgLog();
    } catch (e2: any) { setState({ busy: false, error: t("发送失败：") + e2.message }); }
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      {/* 发消息表单 */}
      <form onSubmit={send} style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 8 }}>
        <div style={{ fontSize: 13, fontWeight: 700 }}>{t("发消息（socket API → IM）")}</div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          <input placeholder={t("项目名（如 autoai）")} value={f.project} onChange={(e) => setState({ sendForm: { ...f, project: e.target.value } })} style={{ ...inp, flex: 1 }} />
          <input placeholder={t("session_key（点下方会话填充）")} value={f.session_key} onChange={(e) => setState({ sendForm: { ...f, session_key: e.target.value } })} style={{ ...inp, flex: 1.5 }} />
        </div>
        <textarea placeholder={t("消息内容…")} rows={2} value={f.message} onChange={(e) => setState({ sendForm: { ...f, message: e.target.value } })} style={{ ...inp, resize: "vertical" }} />
        <button type="submit" style={{ ...btnStyle, background: C.accent, color: "var(--accent-contrast, #fff)", border: "none" }} disabled={state.busy || !f.project || !f.message}>{t("发送")}</button>
      </form>
      {/* 会话列表 */}
      <div style={sectionTitle}>{`${t("活跃会话")} (${sessions.length})`}</div>
      {sessions.length === 0 && <div style={{ ...cardStyle, textAlign: "center", color: C.muted, fontSize: 12 }}>{t("无活跃会话（IM 里给机器人发消息激活）")}</div>}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {sessions.map((s: any, i: number) => (
          <div key={`${i}:${s.project || ""}:${s.session_key || ""}`} style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 4, cursor: "pointer" }}
            onClick={() => setState({ sendForm: { ...f, project: s.project || f.project, session_key: s.session_key || "" } })}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span style={chip("rgba(99,102,241,0.12)", C.accent)}>{s.project || "-"}</span>
              <span style={chip("rgba(14,165,233,0.12)", "#0ea5e9")}>{s.platform || "im"}</span>
              {s.active && <span style={chip("color-mix(in srgb, var(--ok, #22c55e) 12%, transparent)", "#16a34a")}>{t("活跃")}</span>}
              {s.chat_name && <span style={{ fontSize: 11, color: C.muted, marginLeft: "auto" }}>{s.chat_name}</span>}
            </div>
            <div style={{ fontSize: 10, color: C.muted, fontFamily: "monospace", wordBreak: "break-all" }}>{s.session_key || s.id || ""}</div>
            {s.last_message && (
              <div style={{ fontSize: 11, color: C.muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {`↪ ${typeof s.last_message === "string" ? s.last_message : (s.last_message && s.last_message.content) || ""}`}
              </div>
            )}
            <div style={{ display: "flex", justifyContent: "flex-end" }}>
              <button style={{ ...btnStyle, padding: "3px 8px", color: "#dc2626" }}
                onClick={async (e) => {
                  e.stopPropagation();
                  const sid = s.session_key || s.id || "";
                  if (!s.project || !sid || !(await uiConfirm({ title: t("删除会话"), message: `${t("删除会话")} ${sid}？`, confirmText: t("删除"), cancelText: t("取消"), danger: true }))) return;
                  setState({ busy: true });
                  try {
                    const r = await fetch(API(`/api/extensions/aiti-channels/mgmt/projects/${encodeURIComponent(s.project)}/sessions/${encodeURIComponent(sid)}?instance=${encodeURIComponent(state.curInstance)}`), { method: "DELETE" });
                    setState({ busy: false, msg: r.ok ? t("会话已删除") : null, error: r.ok ? null : `${t("删除失败")} HTTP ${r.status}` });
                    await refreshSessions();
                  } catch (e2: any) { setState({ busy: false, error: t("删除失败：") + e2.message }); }
                }}>{t("删")}</button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------- 📜 消息日志 ----------
function TabMsgLog() {
  const logs = state.msgLog || [];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <div style={sectionTitle}>{`${t("消息日志")} (${logs.length})`}</div>
        <button style={{ ...btnStyle, marginLeft: "auto" }} onClick={() => refreshMsgLog()}>{t("⟳ 刷新")}</button>
      </div>
      {logs.length === 0 && <div style={{ ...cardStyle, color: C.muted, fontSize: 12 }}>{t("暂无消息记录 — 经本面板/aiti-im-send 发出的消息都会记录")}</div>}
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        {logs.map((l: any, i: number) => (
          <div key={i} style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span style={{ fontSize: 11, color: C.muted, fontFamily: "monospace" }}>{(l.ts || "").replace("T", " ").slice(0, 19)}</span>
              <span style={chip("rgba(99,102,241,0.12)", C.accent)}>{l.project || "-"}</span>
              <span style={{ fontSize: 10, color: C.muted, fontFamily: "monospace", wordBreak: "break-all" }}>{(l.session_key || "").slice(0, 30)}</span>
              <span style={{ marginLeft: "auto", ...chip(l.result === "ok" ? "color-mix(in srgb, var(--ok, #22c55e) 12%, transparent)" : "color-mix(in srgb, var(--danger, #ef4444) 12%, transparent)", l.result === "ok" ? "#16a34a" : "var(--danger, #ef4444)") }}>{l.result || "-"}</span>
            </div>
            <div style={{ fontSize: 12, color: C.text }}>{l.message || t("(空消息)")}</div>
            {l.file && <div style={{ fontSize: 10, color: "#0ea5e9", fontFamily: "monospace" }}>{`${l.file}`}</div>}
          </div>
        ))}
      </div>
    </div>
  );
}

// ---------- 📋 运行日志 ----------
function TabLog() {
  const lines = state.log || [];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
        <div style={sectionTitle}>{t("cc-connect 运行日志")}</div>
        <button style={{ ...btnStyle, marginLeft: "auto" }} onClick={() => refreshLog()}>{t("⟳ 刷新")}</button>
      </div>
      <pre style={{ margin: 0, maxHeight: "70vh", overflowY: "auto", background: "rgba(0,0,0,0.05)", borderRadius: 10, padding: 12, fontSize: 11, lineHeight: 1.6, whiteSpace: "pre-wrap", wordBreak: "break-all" }}>
        {lines.length ? lines.join("\n") : t("(无日志)")}
      </pre>
    </div>
  );
}

// ---------- 🖥️ 原版视图 ----------
function TabOriginal() {
  const s = state.status || {};
  const url = s.iframeUrl;
  return (
    <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
      <div style={{ ...cardStyle, marginBottom: 8, fontSize: 12, color: C.muted, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 13 }}>{t("cc-connect 原生管理台（独立子域 iframe，共享登录态，含实时聊天）")}</span>
        {url && <a href={url} target="_blank" rel="noreferrer" style={{ ...btnStyle, textDecoration: "none", marginLeft: "auto" }}>{t("↗ 新窗打开")}</a>}
      </div>
      {url && <div style={{ ...cardStyle, fontSize: 11, color: C.muted, marginBottom: 8 }}>{t("iframe 空白或报错？先在「Open on phone → Service entry」为 cc 管理台配置服务 vhost（admin 子域），或直接用新窗打开。")}</div>}
      <div style={{ flex: 1, minHeight: 0, position: "relative" }}>
        {url
          ? <iframe src={url} style={{ position: "absolute", inset: 0, width: "100%", height: "100%", border: "1px solid var(--border, rgba(127,127,127,0.18))", borderRadius: 10 }} title={t("cc-connect 管理台")} allow="clipboard-write" />
          : <div style={{ padding: 40, textAlign: "center", color: C.muted }}>{t("管理台地址未就绪（需 cc-connect 启用 [management]）")}</div>}
      </div>
    </div>
  );
}


// ---------- v3 six-tab composite views (reuse components, no rewrites) ----------
/** ③ Chat = live chat stream + session management (delete/outbound) + message log */
function TabChatView() {
  const projects: string[] = ((state.status?.cfg?.projects) || []).map((p: any) => p.name);
  // 方案 §3.5：会话工作台为主视图；活跃会话/IM 广播/消息日志收进第二 tab，替代三段平铺
  const [view, setView] = useState<"chat" | "imlog">("chat");
  const tabBtn = (k: "chat" | "imlog", label: string) => (
    <button style={{ ...btnStyle, background: view === k ? "rgba(99,102,241,0.12)" : "transparent", color: view === k ? "var(--accent, #4f46e5)" : "var(--text-muted, #6b7280)", border: view === k ? "1px solid rgba(99,102,241,0.4)" : C.border }} onClick={() => setView(k)}>{label}</button>
  );
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", gap: 8 }}>
        {tabBtn("chat", t("会话工作台"))}
        {tabBtn("imlog", t("IM 广播与日志"))}
      </div>
      {view === "chat" ? <TabChat instance={state.curInstance} projects={projects} /> : <><TabSessions /><TabMsgLog /></>}
    </div>
  );
}

/** ④ Automation = Cron + Providers + Skills (vertical stack, components reused as-is) */
function TabAutomateView() {
  const projects: string[] = ((state.status?.cfg?.projects) || []).map((p: any) => p.name);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
      <TabCron instance={state.curInstance} />
      <TabProviders instance={state.curInstance} projects={projects} />
      <TabSkills instance={state.curInstance} />
    </div>
  );
}

/** ⑤ System = install / settings / bulk config generation (with warnings) / instance log (segmented) */
/** raw config.toml 编辑器（方案 §3.6）：读原文 → 编辑 → 写回（服务端自动备份）→ reload/restart 提示 */
function RawConfigEditor() {
  const [raw, setRaw] = useState<string>(state.configRaw || "");
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const path = (state.status?.cfg?.path) || "~/.config/cc-connect.toml";
  const save = async () => {
    if (!(await uiConfirm({ title: t("配置"), message: t("整份写回 config.toml？服务端会先自动备份当前文件。"), confirmText: t("继续"), cancelText: t("取消"), danger: true }))) return;
    setBusy(true);
    try {
      const r = await fetch(API("/api/extensions/aiti-channels/config"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ raw }) });
      const d = await r.json();
      if (d.ok) { setState({ msg: d.note || t("已写回 config.toml，点 💾reload 热应用运行时参数（项目/平台增删改需重启）") }); setDirty(false); void refreshConfig(); }
      else setState({ error: d.error || `HTTP ?` });
    } catch (e: any) { setState({ error: e.message }); }
    setBusy(false);
  };
  return (
    <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 13, fontWeight: 700 }}><Ic size={12} paths={ICON.fileEdit} />{t("config.toml 原文编辑")}</span>
        <span style={{ fontFamily: "var(--font-mono, monospace)", fontSize: 10.5, color: C.muted, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{path}</span>
        <button style={{ ...btnStyle, ...(dirty ? { color: "var(--accent, #4f46e5)", border: "1px solid rgba(99,102,241,0.4)" } : {}) }} disabled={busy || !dirty} onClick={() => void save()}>{t("保存（自动备份）")}</button>
      </div>
      <textarea value={raw} rows={14}
        onChange={(e) => { setRaw(e.target.value); setDirty(true); }}
        spellCheck={false}
        style={{ ...inp, fontFamily: "var(--font-mono, monospace)", fontSize: 11.5, lineHeight: 1.5, resize: "vertical", minHeight: 220 }} />
      <div style={{ fontSize: 11, color: C.muted }}>{t("运行时参数用 💾reload 热应用；项目/平台增删改需重启实例。")}</div>
    </div>
  );
}

function TabSystemView() {
  const [seg, setSeg] = useState<string>("install");
  const [adopting, setAdopting] = useState(false);
  const [adoptMsg, setAdoptMsg] = useState<string | null>(null);
  const st: any = state.status || {};
  // Adopt: an external process (manual systemd unit / nohup, no runtime.json)
  // running → stop it, then restart under proc-runner (transient unit, cgroup
  // tree-kill, panel-managed lifecycle). The button only shows for that shape.
  const adoptable = !!st.running && !st.runner;
  const adopt = async () => {
    if (!(await uiConfirm({ title: t("接管"), message: t("接管会把当前外部进程停止，再由面板托管启动（短暂断线）。继续？"), confirmText: t("继续"), cancelText: t("取消"), danger: true }))) return;
    setAdopting(true); setAdoptMsg(null);
    try {
      const stop = await fetch(API(`/api/extensions/aiti-channels/stop?instance=${encodeURIComponent(state.curInstance)}`), { method: "POST" }).then((r) => r.json());
      if (!stop.ok) { setAdoptMsg(t("停止失败：") + (stop.error || "")); setAdopting(false); return; }
      await new Promise((r) => setTimeout(r, 800));
      const start = await fetch(API(`/api/extensions/aiti-channels/start?instance=${encodeURIComponent(state.curInstance)}`), { method: "POST" }).then((r) => r.json());
      setAdoptMsg(start.ok ? t("已接管（面板托管 systemd 单元）。") : t("启动失败：") + (start.error || ""));
      if (start.ok) await refreshStatus();
    } catch (e: any) { setAdoptMsg(t("启动失败：") + e.message); }
    setAdopting(false);
  };
  const adoptCard = (st.running || st.runner) ? (
    <div style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
      <span style={{ fontSize: 12, fontWeight: 700 }}>{t("进程托管")}</span>
      <span style={{ fontSize: 11, color: C.muted }}>
        {st.runner ? t("面板托管（systemd transient unit，cgroup 树杀）") : st.running ? t("外部进程（手工 systemd unit / nohup），面板不管理其生命周期") : t("未运行")}
      </span>
      {adoptable && <button style={{ ...btnStyle, marginLeft: "auto", background: "rgba(99,102,241,0.14)", color: "var(--accent, #4f46e5)", border: "1px solid rgba(99,102,241,0.35)" }} disabled={adopting} onClick={() => void adopt()}>{adopting ? t("接管中…") : t("接管到面板托管")}</button>}
      {adoptMsg && <span style={{ fontSize: 11, color: adoptMsg.indexOf(t("失败")) >= 0 ? "#ea580c" : "#16a34a" }}>{adoptMsg}</span>}
    </div>
  ) : null;
  // 方案 §3.6：两组子段——Instance（安装+托管+日志）/ Config（设置+生成+raw 编辑）
  const [group, setGroup] = useState<"instance" | "config">("instance");
  useEffect(() => { if (group === "config") void refreshConfig(); }, [group]);
  const GROUPS: [string, string][] = [["instance", t("实例")], ["config", t("配置")]];
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ display: "flex", gap: 4 }}>
        {GROUPS.map(([k, label]) => (
          <button key={k} onClick={() => setGroup(k as any)}
            style={{ ...btnStyle, ...(group === k ? { background: "rgba(99,102,241,0.14)", color: "var(--accent, #4f46e5)", border: "1px solid rgba(99,102,241,0.35)" } : {}) }}>{label}</button>
        ))}
      </div>
      {group === "instance" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          {adoptCard}
          <TabInstall />
          <TabLog />
        </div>
      )}
      {group === "config" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <TabConfig />
          <div style={{ fontSize: 12, lineHeight: 1.7, background: "rgba(245,158,11,0.1)", border: "1px solid rgba(245,158,11,0.35)", borderRadius: 10, padding: "10px 12px", color: "var(--warn, #92400e)" }}>
            {t("批量生成工具：整份重写 config.toml，会覆盖手工/向导做的修改。日常加机器人用机器人 tab 的向导；这里只用于多实例批量装机。")}
          </div>
          <TabSystem instance={state.curInstance} />
          <RawConfigEditor />
        </div>
      )}
    </div>
  );
}

// ---------- 导航 ----------
function NavButtons({ vertical }: { vertical: boolean }) {
  return (state.nav === "left" ? TABS() : TABS()).map(([k, icon, label]) => {
    const active = state.tab === k;
    return (
      <button
        key={k} onClick={() => setState({ tab: k })}
        style={vertical
          ? { display: "flex", alignItems: "center", gap: 8, width: "100%", padding: "9px 12px", border: "none", borderRadius: 8, cursor: "pointer", fontSize: 12, fontWeight: active ? 700 : 500, background: active ? C.bgHover : "transparent", color: active ? C.accent : C.muted, textAlign: "left", flexShrink: 0 }
          : { display: "flex", alignItems: "center", gap: 5, padding: "13px 16px", borderTop: "none", borderLeft: "none", borderRight: "none", borderBottom: active ? "2px solid " + C.accent : "2px solid transparent", cursor: "pointer", fontSize: 12, fontWeight: active ? 600 : 500, background: active ? C.bgHover : "none", color: active ? C.accent : C.muted, whiteSpace: "nowrap", flexShrink: 0 }}
      >
        <span style={{ display: "inline-flex" }}>{ICON[icon] ? <Ic size={vertical ? 14 : 15} paths={ICON[icon]} /> : icon}</span>
        {vertical && <span>{label}</span>}
      </button>
    );
  });
}

// ---------- 顶栏 ----------
function TopBar() {
  const s = state.status || {};
  const running = !!s.running;
  const statusColor = running ? (s.sockAlive ? "var(--ok, #22c55e)" : "var(--warn, #eab308)") : "var(--danger, #ef4444)";
  // M6: narrow containers fold the lifecycle buttons (stop/restart/reload/
  // auto-restart/refresh) into a ⋯ menu — they sit next to ✕ and invites
  // mis-taps when the float is squeezed (94vw on small screens).
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  useEffect(() => {
    const el = hostRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => setNarrow(el.clientWidth < 600));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  // Reload binary（原「自重启」restart-cc）：exec 换 bin 加载新版本。改名+确认——
  // 旧名读起来像自动重启开关（审计缺陷 11），且会中断运行中会话。
  // Menu rows share one rhythm: a fixed 16px icon column + label, same height
  // and padding, so items with and without a leading icon line up.
  const menuBtn: any = {
    ...btnStyle, display: "inline-flex", alignItems: "center", gap: 8,
    justifyContent: "flex-start", textAlign: "left",
    background: "transparent", border: "none", width: "100%",
    padding: "7px 10px", borderRadius: 8, fontWeight: 500,
  };
  const menuIcon = (paths: string[]) => (
    <span style={{ display: "inline-flex", width: 16, justifyContent: "center", flexShrink: 0, color: C.muted }}>
      <Ic size={13} paths={paths} />
    </span>
  );
  const reloadBinary = () => {
    void uiConfirm({ title: t("换 bin 重启"), message: t("换 bin 重启会中断运行中的会话并加载已安装的新版本。继续？"), confirmText: t("继续"), cancelText: t("取消"), danger: true }).then((ok) => {
      if (ok) void ccAction("restart-cc", t("换 bin 重启"));
    });
  };
  const startStop = !running
    ? <button style={{ ...btnStyle, background: "var(--ok, #22c55e)", color: "#fff", border: "none" }} disabled={state.busy} onClick={() => op("start", t("启动"))}><Ic size={13} paths={ICON.play} />{t("启动")}</button>
    : <button style={{ ...btnStyle, background: "var(--danger, #ef4444)", color: "#fff", border: "none" }} disabled={state.busy} onClick={() => op("stop", t("停止"))}>{t("停止")}</button>;
  const menuItems = (
    <>
      {running && <button style={menuBtn} onClick={() => { setMenuOpen(false); reloadBinary(); }}>{menuIcon(ICON.package)}{t("换 bin 重启")}</button>}
      <button style={menuBtn} disabled={state.busy} title={t("热应用 config.toml（POST /api/v1/reload）")} onClick={() => { setMenuOpen(false); void ccAction("reload-cc", "reload"); }}>{menuIcon(ICON.layers)}{t("热应用")}</button>
      <button style={menuBtn} onClick={() => { setMenuOpen(false); setState({ tab: "system" }); }}>{menuIcon(ICON.wrench)}{t("诊断")}</button>
      <button style={menuBtn} onClick={() => { setMenuOpen(false); setState({ tab: "original" }); }}>{menuIcon(ICON.upRight)}{t("原版管理台")}</button>
      <button style={menuBtn} disabled={state.loading} title={t("刷新")} onClick={() => { setMenuOpen(false); refreshStatus(); refreshSessions(); refreshMsgLog(); refreshInstall(); }}>{menuIcon(ICON.refresh)}{t("刷新")}</button>
    </>
  );
  // 宽窄两态统一：[Start/Stop][Restart][⋯]——实例操作全部收进 ⋯（单一控制点，缺陷 2/11）
  const lifecycle = (
    <>
      {startStop}
      {running && <button style={btnStyle} disabled={state.busy} onClick={() => op("restart", t("重启"))}>{t("重启")}</button>}
      <span style={{ position: "relative", display: "inline-flex" }}>
        <button style={btnStyle} title={t("实例操作")} onClick={() => setMenuOpen(!menuOpen)}>⋯</button>
        {menuOpen && (
          <span style={{ position: "absolute", top: "110%", right: 0, zIndex: 30, display: "flex", flexDirection: "column", gap: 2, background: "var(--bg, #fff)", border: C.border, borderRadius: 10, padding: 6, boxShadow: "0 8px 24px rgba(0,0,0,0.18)", minWidth: 190 }}>
            {menuItems}
          </span>
        )}
      </span>
    </>
  );
  return (
    <div ref={hostRef} style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", borderBottom: C.border, background: "var(--bg-panel, rgba(255,255,255,0.92))", backdropFilter: "blur(8px)", flexShrink: 0, flexWrap: "wrap" }}>
      <span title={running ? t("运行中") : t("未运行")} style={{ width: 10, height: 10, borderRadius: "50%", background: statusColor, flexShrink: 0 }} />
      <span style={{ fontSize: 12, fontWeight: 700, display: "inline-flex", alignItems: "center", gap: 5 }}><Ic size={13} paths={ICON.msg} />{t("IM 渠道 & cc-connect")}</span>
      <span style={{ fontSize: 11, color: C.muted }}>{s.version || ""}</span>
      <span style={{ fontSize: 11, color: C.muted }}>{running ? `pid ${s.pid || ""}` : t("未运行")}</span>
      <span style={{ marginLeft: "auto", display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
        {lifecycle}
        <button style={{ ...btnStyle, padding: "4px 10px" }} onClick={() => setState({ open: false })}>✕</button>
      </span>
      {(state.error || state.msg) && <div style={{ width: "100%", fontSize: 11, color: state.error ? "var(--danger, #ef4444)" : "#16a34a" }}>{state.error || state.msg}</div>}
    </div>
  );
}

// ---------- Panel shell (float / left / right faces) ----------
function ChannelsPanel({ face = "float" }: { face?: string }) {
  const st = usePresent(CHANNELS_KEY);
  // F1: the only face is floating — dock faces retired with their registrations
  if (face !== "float" || st !== "floating") return null;
  const floating = true;
  // Docked narrow containers always use the bottom nav bar (132px side nav eats too much width).
  const leftNav = floating && state.nav === "left";
  const content = (
    <>
      <TopBar />
      <div style={{ flex: 1, display: "flex", minHeight: 0 }}>
        {leftNav && (
          <nav style={{ width: 132, flexShrink: 0, borderRight: C.border, display: "flex", flexDirection: "column", gap: 2, padding: 8, background: "var(--bg, #fff)", overflowY: "auto" }}>
            <NavButtons vertical={true} />
          </nav>
        )}
        <div style={{ flex: 1, minWidth: 0, overflowY: "auto", padding: 14 }}>
          {renderTab()}
        </div>
      </div>
      {!leftNav && (
        <nav style={{ display: "flex", gap: 2, padding: "6px 8px calc(6px + env(safe-area-inset-bottom, 0px))", borderTop: C.border, background: "var(--bg-panel, rgba(255,255,255,0.95))", overflowX: "auto", flexShrink: 0 }}>
          <NavButtons vertical={false} />
        </nav>
      )}
    </>
  );
  if (floating) {
    return (
      <div style={{ position: "fixed", inset: 0, zIndex: 2147483000, display: "flex", alignItems: "center", justifyContent: "center", background: "rgba(0,0,0,0.35)" }}>
        <div style={panelBox(state)} data-ext-float="1" data-ext-float-key={CHANNELS_KEY} data-ext-float-w={1100} data-ext-float-h={760} data-ext-float-min-w={480} data-ext-float-min-h={360} data-ext-float-full="1" onClick={(e) => e.stopPropagation()}>
          {content}
        </div>
      </div>
    );
  }
  return null;
}

function panelBox(_s: Record<string, unknown>): CSSProperties {
  return { width: "min(1100px, 94vw)", height: "min(760px, 90vh)", maxWidth: "94vw", maxHeight: "90vh", display: "flex", flexDirection: "column", background: C.panelBg, overflow: "hidden", borderRadius: 12 };
}

/** F2: remote is a panel tab now — open the panel straight onto it */
function openRemote() {
  setState({ tab: "remote", open: true, error: null, msg: null });
}

/** Cross-extension deep link (aiti-channels.ui.openTab): open the panel onto any
 *  tab. Other extensions use it to hand the user to the exact fix — e.g. the phone
 *  card's Bot Channels column sends a "cc-connect not installed" click to System
 *  (install/start lives there). Legacy tab keys go through normalizeTab. */
export function openTabNew(tab: string) {
  setState({ tab: normalizeTab(tab), open: true, error: null, msg: null });
}

// ---------- register 辅助（entry.tsx 调用；matchMedia 导航模式监听与手写版同位） ----------
export function setupNavMediaQuery() {
  if (typeof window !== "undefined" && window.matchMedia) {
    const mq = window.matchMedia("(max-width: 720px)");
    const apply = () => setState({ nav: mq.matches ? "bottom" : "left" });
    apply();
    mq.addEventListener && mq.addEventListener("change", apply);
  }
}

/** 懒加载 v2 两段式：静态条目点击转发用（模块级开台 + 状态刷新） */
export function openFromToolbar() {
  setState({ open: true, tab: "overview", error: null, msg: null });
  void refreshStatus(); void refreshSessions(); void refreshMsgLog(); void refreshInstall(); void refreshConfig(); void refreshInstances();
}

export function ToolbarButton() {
  return (
    <button
      title={t("channels.title")}
      onClick={() => {
        setState({ open: true, tab: "overview", error: null, msg: null });
        void refreshStatus(); void refreshSessions(); void refreshMsgLog(); void refreshInstall(); void refreshConfig(); void refreshInstances();
      }}
      onMouseEnter={(e) => { e.currentTarget.style.color = "var(--text)"; }}
      onMouseLeave={(e) => { e.currentTarget.style.color = "var(--text-muted)"; }}
      style={{
        display: "flex", alignItems: "center", justifyContent: "center",
        width: 36, height: 36, padding: 0,
        background: "none", borderTop: "none", borderRight: "1px solid var(--border)",
        color: "var(--text-muted)", cursor: "pointer", flexShrink: 0, fontSize: 16, lineHeight: 1,
        transition: "color 0.12s",
      }}
    >
      {/* lucide message-circle：IM 会话——与系统内建线条图标同风格 */}
      <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <path d="M7.9 20A9 9 0 1 0 4 16.1L2 22Z" />
      </svg>
    </button>
  );
}

function SubscribedPanel({ face }: { face?: string }) {
  const [, force] = useState(0);
  useEffect(() => { const l = () => force((x) => x + 1); listeners.add(l); return () => { listeners.delete(l); }; }, []);
  // A restored panel (page reload, dock/float re-open) starts from the module
  // store, which can be empty or stale — the panel then claims "not installed"
  // and shows zeros while the instance is healthy. Pull the real state on mount.
  useEffect(() => {
    void refreshStatus(); void refreshSessions(); void refreshMsgLog(); void refreshInstall(); void refreshConfig(); void refreshInstances();
  }, []);
  return <ChannelsPanel face={face} />;
}

/** Host slot entry (dialogs render): the host hands the current session so the
 *  mobile deep link can carry ?session=<id> (F6). */
let hostSession: { id?: string } | null = null;
export function getHostSessionId(): string {
  return (hostSession && hostSession.id) || "";
}
export function ChannelsPanelComp() { return <SubscribedPanel face="float" />; }
export function ChannelsPanelSlot({ currentSession, newSessionCwd }: { currentSession?: { id?: string; cwd?: string } | null; newSessionCwd?: string | null } = {}) {
  hostSession = currentSession || null;
  // carry the current workbench cwd for the bot wizard prefill (phone-card
  // platform chips → wizard fully prefilled, no re-selection); precedence:
  // active session cwd > workbench new-session target cwd
  setHostCwd(currentSession?.cwd || newSessionCwd || null);
  return <SubscribedPanel face="float" />;
}
