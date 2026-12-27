/**
 * aiti-ui-env · 显示环境管理面板（JSX 版，自手写 h() 版迁移，功能一比一）。
 *
 * 4 模式 + 桌面/虚拟屏探测 + VNC-on-web / RDP-on-web + 环境预览 + 组件安装状态。
 * toolbar 🖥️ 按钮 → dialogs 面板（data-ext-float 契约：aiti-float 自动接管拖拽/缩放/持久化）。
 *
 * 迁移修正：openViewSafe 移入组件作用域——原版在 register 作用域引用 Dialog 内的
 * setErr，弹窗被拦截路径会 ReferenceError 且被 .catch(() => {}) 吞掉；正常路径行为不变。
 */
import { useState, useEffect, useRef } from "react";
import { apiUrl, currentLocale, t } from "./host-shim";
import { getPendingDisplay, setPendingDisplay, type PendingDisplay } from "./new-session-display";

// ── 模块级开关：toolbar 按钮与 dialog 共享（Esc 关闭 / 遮罩点击关闭都走这里） ──
// dock v3（P3 批）：显隐收口展示状态机（P3 保守：无 default，浮窗照旧；⇱ 菜单可手动右栏）
import { useGate, usePresent, presentState, DockBody, openFloat, closePanel, seedDockDefault } from "@aiti-ai/ext-shared/ext-float-dock";
import { uiAlert, uiConfirm, uiPrompt } from "@aiti-ai/ext-shared/ui-dialogs";

/** API URL with the current UI locale appended: the server localizes every human-readable
 *  string it returns (modes, rationale, warnings, dependency labels, errors). */
function api(path: string): string {
  const sep = path.includes("?") ? "&" : "?";
  return apiUrl(path + sep + "locale=" + encodeURIComponent(currentLocale()));
}

/** Translate a semantic key; fall back to the server-provided text when the key is missing
 *  (host versions without the entry, older table snapshots). */
function tx(key: string, fallback: string): string {
  const v = t(key);
  return v === key ? fallback : v;
}

const UIENV_KEY = "aiti-ui-env:panel";
function setPanelOpen(v: boolean) { if (v) openFloat(UIENV_KEY); else closePanel(UIENV_KEY); }
/** 懒加载 v2 两段式：静态条目点击转发用（模块级开合，不依赖组件状态） */
export function togglePanelFromToolbar() {
  if (presentState(UIENV_KEY) === "closed") openFloat(UIENV_KEY);
  else closePanel(UIENV_KEY);
}

// ── 主题（与宿主 CSS 变量对齐） ──
const C = {
  panel: "var(--bg-panel, #1a1a22)",
  panel2: "var(--bg-hover, rgba(128,128,128,0.08))",
  border: "var(--border)",
  text: "var(--text)",
  muted: "var(--text-muted)",
  dim: "var(--text-dim)",
  accent: "var(--accent)",
  ok: "var(--ok, #22c55e)",
  bad: "var(--danger, #ef4444)",
  warn: "var(--warn, #f59e0b)",
  mono: "var(--font-mono, monospace)",
};

// lucide 图标（与系统内建线条图标同风格）
const Ic = ({ size, paths }: { size: number; paths: string[] }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {paths.map((d, i) => <path key={i} d={d} />)}
  </svg>
);
const ICONS = {
  monitor: ["M2 3h20a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z", "M8 21h8", "M12 17v4"],
  cloud: ["M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9z"],
  monitorPlay: ["M10 7.75a.75.75 0 0 1 1.142-.638l3.664 2.249a.75.75 0 0 1 0 1.278l-3.664 2.25a.75.75 0 0 1-1.142-.64z", "M2 3h20a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z", "M8 21h8", "M12 17v4"],
  flask: ["M10 2v7.527a2 2 0 0 1-.211.896L4.72 20.55a1 1 0 0 0 .9 1.45h12.76a1 1 0 0 0 .9-1.45l-5.069-10.127A2 2 0 0 1 14 9.527V2", "M8.5 2h7", "M7 16h10"],
  wrench: ["M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z"],
  check: ["M20 6 9 17l-5-5"],
  x: ["M18 6 6 18", "m6 6 12 12"],
  alert: ["m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3z", "M12 9v4", "M12 17h.01"],
};

function usePanelOpen(): boolean {
  return usePresent(UIENV_KEY) !== "closed";
}

/** 小屏（手机/窄窗）探测：仅用于内容密度（内边距等）；弹窗小屏全屏已交给 aiti-float 的
 *  data-ext-float-full 标记，这里不再手写全屏切换 */
function useSmallScreen(): boolean {
  const [small, setSmall] = useState(false);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 640px)");
    const upd = () => setSmall(mq.matches);
    upd();
    if (mq.addEventListener) mq.addEventListener("change", upd);
    else mq.addListener(upd);
    return () => {
      if (mq.removeEventListener) mq.removeEventListener("change", upd);
      else mq.removeListener(upd);
    };
  }, []);
  return small;
}

const card = (extra?: Record<string, unknown>): Record<string, unknown> => ({
  background: C.panel, border: "1px solid " + C.border, borderRadius: 10,
  padding: "9px 12px", marginBottom: 8, ...extra,
});
const secTitle = () => ({
  display: "flex", alignItems: "center", gap: 7, fontSize: 12, fontWeight: 700,
  color: C.text, marginBottom: 7, letterSpacing: "0.01em",
});
const accentBar = (color?: string) => ({ width: 3, height: 12, borderRadius: 2, background: color || C.accent, flexShrink: 0 });
const dot = (color: string) => ({ width: 7, height: 7, borderRadius: 4, background: color, flexShrink: 0 });
const chip = (color: string, bg?: string) => ({
  fontSize: 10, padding: "1px 8px", borderRadius: 9, background: bg || "transparent",
  color, whiteSpace: "nowrap", flexShrink: 0, border: "1px solid " + (bg ? "transparent" : C.border),
});
const btn = (extra?: Record<string, unknown>): Record<string, unknown> => ({
  padding: "3px 9px", borderRadius: 7, fontSize: 11, cursor: "pointer",
  background: C.panel2, border: "1px solid " + C.border, color: C.muted,
  whiteSpace: "nowrap", transition: "all .12s", ...extra,
});
const rowStyle = { display: "flex", alignItems: "baseline", gap: 8, padding: "2px 0" };

function copyText(text: string) {
  try { navigator.clipboard.writeText(text).catch(() => {}); } catch {}
}

/** host:port 单页连接表单：trigger 按钮展开一行输入——host autoFocus + 全选，回车→port，再回车→确认。
 *  onStart(host, port) 返回 true = 成功（关闭表单），false/抛错 = 保持打开显示错误。 */
function ConnForm({ trigger, defaultHost, defaultPort, onStart, busy, placeholder }: {
  trigger: string;
  defaultHost: string;
  defaultPort: string;
  onStart: (host: string, port: number) => Promise<boolean>;
  busy: boolean;
  placeholder?: string;
}) {
  const [open, setOpen] = useState(false);
  const [host, setHost] = useState(defaultHost);
  const [port, setPort] = useState(defaultPort);
  const [starting, setStarting] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const hostRef = useRef<HTMLInputElement>(null);
  const portRef = useRef<HTMLInputElement>(null);

  const focusPort = () => setTimeout(() => portRef.current?.focus(), 0);
  async function start() {
    const h = host.trim();
    const p = Number(port || defaultPort);
    if (!h) { setErr(t("需要目标主机")); hostRef.current?.focus(); return; }
    if (!Number.isFinite(p) || p <= 0 || p > 65535) { setErr(t("端口需为 1-65535")); portRef.current?.focus(); return; }
    setStarting(true); setErr(null);
    try {
      const ok = await onStart(h, p);
      if (ok) { setOpen(false); setHost(defaultHost); setPort(defaultPort); }
    } catch (e: any) { setErr(String(e && e.message || e)); }
    setStarting(false);
  }
  const inputStyle = { padding: "3px 8px", borderRadius: 7, fontSize: 11.5, background: C.panel2, border: "1px solid " + C.border, color: C.text, fontFamily: C.mono } as Record<string, unknown>;

  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
      <button style={btn()} onClick={() => { setOpen(!open); setErr(null); }} disabled={busy}>{trigger}</button>
      {open ? (
        <>
          <input ref={hostRef} autoFocus value={host} placeholder="host / IP"
            onChange={(e) => setHost(e.target.value)}
            onFocus={(e) => (e.target as HTMLInputElement).select()}
            onKeyDown={(e) => { if (e.key === "Enter") focusPort(); }}
            style={{ ...inputStyle, width: 150 }} />
          <span style={{ color: C.dim }}>:</span>
          <input ref={portRef} value={port} placeholder="port"
            onChange={(e) => setPort(e.target.value)}
            onFocus={(e) => (e.target as HTMLInputElement).select()}
            onKeyDown={(e) => { if (e.key === "Enter") start(); }}
            style={{ ...inputStyle, width: 64 }} />
          <button style={{ ...btn({ color: "#a5b4fc", border: "1px solid rgba(99,102,241,0.4)", background: "rgba(99,102,241,0.12)" }), cursor: starting ? "wait" : "pointer" }}
            onClick={start} disabled={starting || busy}>{starting ? t("连接中…") : t("连接")}</button>
          <button style={btn()} onClick={() => setOpen(false)}>{t("取消")}</button>
          {err ? <span style={{ color: C.bad, fontSize: 10.5 }}>{err}</span> : null}
        </>
      ) : null}
      {placeholder ? <span style={{ fontSize: 10.5, color: C.dim }}>{placeholder}</span> : null}
    </span>
  );
}

/** 构建 VNC 访问 URL：POST /vnc-session 设 HttpOnly cookie（30min 会话）+ 取该实例真随机令牌；
 *  URL 路径段 = 实例 token（代表该实例/端口，不落目标地址）；复制到其他机器/浏览器无 cookie 直接 403。
 *  instId：指定实例（多实例）；缺省=默认实例。 */
async function buildVncUrl(instId?: string): Promise<string> {
  const q = instId ? "?id=" + encodeURIComponent(instId) : "";
  const r = await fetch(apiUrl("/api/extensions/aiti-ui-env/vnc-session" + q), { method: "POST", cache: "no-store" });
  const d = await r.json();
  if (!d.ok || !d.token) throw new Error(t("vnc-session 失败"));
  const api = new URL(apiUrl("/x"), location.origin); // apiUrl 是相对路径（含 basePath）
  const basePath = api.pathname.endsWith("/x") ? api.pathname.slice(0, -2) : "";
  const wsPath = (basePath + "/aiti-ui-env/vnc/" + d.token + "/ws").replace(/^\/+/, "");
  // url-path-ok-next — `path` is the noVNC websocket path, not a local filesystem path.
  const query = "autoconnect=true&resize=scale&lang=" + encodeURIComponent(currentLocale()) + "&path=" + encodeURIComponent(wsPath);
  // view.html = 查看外壳（旋转/双指捏合缩放，直连 RFB 无 iframe）；query 原样透传
  return location.origin + basePath + "/aiti-ui-env/vnc/" + d.token + "/view.html?" + query;
}

/** 构建 RDP 访问 URL：POST /rdp-session 设 cookie + 取该实例真随机令牌；
 *  URL 路径段 = token（不落目标地址）；grdpwasm 页面自动连该实例的 RDP 目标。 */
async function buildRdpUrl(instId?: string): Promise<string> {
  const q = instId ? "?id=" + encodeURIComponent(instId) : "";
  const r = await fetch(apiUrl("/api/extensions/aiti-ui-env/rdp-session" + q), { method: "POST", cache: "no-store" });
  const d = await r.json();
  if (!d.ok || !d.token) throw new Error(t("rdp-session 失败"));
  const api = new URL(apiUrl("/x"), location.origin);
  const basePath = api.pathname.endsWith("/x") ? api.pathname.slice(0, -2) : "";
  return location.origin + basePath + "/aiti-ui-env/rdp/" + d.token + "/index.html";
}

/** 分辨率解析：xdpyinfo 原始串 → "1920×1080" */
function fmtRes(r: unknown): string {
  if (!r) return "—";
  const m = String(r).match(/(\d+)\s*x\s*(\d+)/);
  return m ? `${m[1]}×${m[2]}` : String(r).slice(0, 24);
}

/* ── 主面板 ── */
export function UiEnvDockFace() { return renderUiEnvDialog("dock"); }
function Dialog() { return renderUiEnvDialog("float"); }
function renderUiEnvDialog(face?: string) {
  const st0 = usePresent(UIENV_KEY);
  const open = face === "float" ? st0 === "floating" : st0 === "docked:right-panel";
  const floating = face === "float";
  const small = useSmallScreen();
  const [data, setData] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [busyWhat, setBusyWhat] = useState<string | null>(null); // 在跑操作的归属：headless/vnc/rdp/deps/mode/disp（按钮文案只看自己卡）
  const [preview, setPreview] = useState<any>(null);
  const [vncUrl, setVncUrl] = useState<string | null>(null); // 默认实例会话 URL（无凭据，30min cookie 会话）
  const [deps, setDeps] = useState<any>(null); // 依赖自检结果（多 OS）
  const [dispMode, setDispMode] = useState<string | null>(null); // "auto" | "fixed"（DISPLAY 号配置）
  const [dispNum, setDispNum] = useState("");
  const [vncTab, setVncTab] = useState("own"); // VNC 卡视图：own=扩展实例 | sys=系统 VNC
  const [sysVnc, setSysVnc] = useState<any[] | null>(null);   // 系统 VNC 列表（sys-scan 结果）
  const [sysBusy, setSysBusy] = useState(false);
  const [displaysOpen, setDisplaysOpen] = useState(true);
  // Last Windows driver-install outcome (success note or the ai-helper hint).
  const [installHint, setInstallHint] = useState<string | null>(null);
  // Last TightVNC share-scope outcome (which screen the VNC view shows).
  const [shareHint, setShareHint] = useState<string | null>(null);

  async function refresh() {
    try {
      const r = await fetch(api("/api/extensions/aiti-ui-env/status?refresh=1"), { cache: "no-store" });
      const d = await r.json();
      if (!r.ok) throw new Error("HTTP " + r.status);
      setData(d); setErr(null);
      // DISPLAY 号配置：面板数据首次到达时初始化表单
      if (d.displayConfig) {
        setDispMode((prev: string | null) => prev || d.displayConfig.mode || "auto");
        setDispNum((prev: string) => prev || String(d.displayConfig.num || ""));
      }
      // VNC 会话 URL：POST vnc-session 建 30min HttpOnly cookie（刷新/重复打开可用）
      buildVncUrl().then((u) => setVncUrl(u)).catch(() => {}); // 默认实例会话 URL（string）
    } catch (e: any) { setErr(String(e && e.message || e)); }
  }
  useEffect(() => { if (open) refresh(); }, [open]);
  // 依赖自检（不阻塞主状态）：缺失组件 + 自动安装 + 手动指引
  async function loadDeps() {
    try {
      const r = await fetch(api("/api/extensions/aiti-ui-env/deps"), { cache: "no-store" });
      if (!r.ok) throw new Error("HTTP " + r.status);
      setDeps(await r.json());
    } catch { /* 忽略：deps 区块不强求 */ }
  }
  useEffect(() => { if (open) loadDeps(); }, [open]);  // Windows/macOS have a single VNC list (servers + bridges) and no tab to click, so scan
  // once the status payload tells us the platform.
  useEffect(() => {
    if (!open) return;
    const single = deps?.os === "windows" || deps?.os === "macos" ||
      (data as any)?.headless?.kind === "windows" || (data as any)?.headless?.kind === "macos";
    if (single && sysVnc === null) loadSysVnc();
  }, [open, deps, data, sysVnc]);


  // 所有按钮类操作统一包装：setBusy(true)+busyWhat=what → 操作 → 复位。
  // busyWhat：当前在跑的操作归属（headless/vnc/rdp/deps/mode/disp）——只影响对应卡片的按钮文案，
  // 避免点 VNC 卡的按钮时虚拟屏卡误显「停止中…」（全部按钮仍统一禁用防并发）。
  // 超时保护：任何 fetch 挂起（网络/服务端卡死）最多 60s 自动复位 busy。
  /** Runs one action with the busy state; returns false when it failed or timed out.
   *  Explicit user actions that wait on UAC (driver install) pass a longer timeout. */
  async function withBusy(what: string, fn: () => Promise<void>, timeoutMs = 60000): Promise<boolean> {
    setBusy(true); setBusyWhat(what);
    let done = false;
    let ok = true;
    const timer = setTimeout(() => {
      if (done) return;
      done = true; ok = false;
      setBusy(false);
      setErr(t("操作超时（60s）——后端无响应，已复位面板；请重试或刷新"));
    }, timeoutMs);
    try {
      await fn();
    } catch (e: any) { ok = false; setErr(String(e && e.message || e)); }
    if (!done) {
      done = true;
      clearTimeout(timer);
      setBusy(false); setBusyWhat(null);
    }
    return ok;
  }

  /** Install the managed VDD. It waits on a UAC prompt, so it gets its own
   *  long timeout and a failure hint that points at the AI helper skill. */
  async function installDriver() {
    setInstallHint(null);
    const ok = await withBusy("display", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/monitors"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "install", elevate: true }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.ok === false) throw new Error(d.error || d.hint || ("HTTP " + r.status));
      await refresh();
    }, 10 * 60 * 1000);
    setInstallHint(ok
      ? t("虚拟显示器驱动已安装（如未出现显示器，请重启驱动或重新登录）")
      : t("安装失败：请点右上角 🤖 用 AI 助手（ai-helper）安装，或查看 ui-env 的 Windows 虚拟显示器 skill"));
  }

  /** Windows 自管 winvnc（UltraVNC）首次启动/安装需要用户提供 VNC 密码：弹框输入 → 写入 server 配置。
   *  密码由 VNC server 自己认证（桥不代答）；返回 false 表示用户取消。 */
  async function ensureVncPassword(): Promise<boolean> {
    try {
      const st = await fetch(api("/api/extensions/aiti-ui-env/vnc-password"), { cache: "no-store" });
      if (st.ok) { const sd = await st.json().catch(() => ({})); if (sd.set) return true; }
    } catch { /* 查不到当作未设置 */ }
    const pw = await uiPrompt({
      title: t("设置 VNC 密码"),
      message: t("VNC 连接需要密码（1~8 位，UltraVNC 最长 8 位）。该密码写入本机 VNC server 配置，之后在浏览器查看时输入即可。"),
      placeholder: t("1~8 位密码"),
      inputType: "password",
      maxLength: 8,
      required: true,
    });
    if (pw == null || !pw.trim()) return false;
    const r = await fetch(api("/api/extensions/aiti-ui-env/vnc-password"), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ password: pw.trim() }),
    });
    const rd = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(rd.error || t("设置 VNC 密码失败 HTTP ") + r.status);
    return true;
  }

  /** 本机是否为 Windows（自管 winvnc 路径）——用于决定是否要询问 VNC 密码。 */
  function isWindowsEnv(): boolean {
    return deps?.os === "windows" || (data as any)?.headless?.kind === "windows";
  }

  /** macOS: no self-managed VNC server — asking for an "extension instance" just bridges the
   *  system screen-sharing server on 5900, i.e. exactly what the system list does. */
  function isMacEnv(): boolean {
    return deps?.os === "macos" || (data as any)?.headless?.kind === "macos";
  }

  /** Only Linux gets the two-tab model: there "extension VNC" is a real x11vnc bound to the
   *  virtual display on its own random port. Everywhere else a single server list is the truth. */
  function singleVncList(): boolean {
    return isWindowsEnv() || isMacEnv();
  }

  async function installDepsBtn() {
    await withBusy("deps", async () => {
      if (isWindowsEnv() && !(await ensureVncPassword())) return; // 用户取消：不装，避免装完无法设密码
      const r = await fetch(api("/api/extensions/aiti-ui-env/deps"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "install" }),
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      setDeps(await r.json());
    });
  }
  // Esc 关闭（标准模态行为）—— 必须在 early return 之前（React hooks 规则：hooks 调用顺序必须稳定）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setPanelOpen(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open]);

  async function setMode(mode: string) {
    await withBusy("mode", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/set-mode"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "HTTP " + r.status);
      await refresh();
    });
  }

  async function vncAction(action: string, id?: string) {
    await withBusy("vnc", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/vnc"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, id }),
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      await refresh();
    });
  }
  async function rdpAction(action: string, id?: string) {
    await withBusy("rdp", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/rdp"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, id }),
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      await refresh();
    });
  }
  /** RDP 启动（单页表单发起）：返回是否成功（false=失败，错误已显示在标题栏） */
  async function startRdp(host: string, port: number): Promise<boolean> {
    let ok = false;
    await withBusy("rdp", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/rdp"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "start", host, port }),
      });
      const d = await r.json();
      if (!r.ok) throw new Error(d.error || "HTTP " + r.status);
      ok = true;
      await refresh();
    });
    return ok;
  }
  /** 外部/远程 VNC 连接（sys-open 带 host）：成功即自动开查看窗 */
  async function connectVnc(host: string, port: number): Promise<boolean> {
    let ok = false;
    await withSysBusy(async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/vnc"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "sys-open", host, port, label: `${host}:${port}` }),
      });
      const d = await r.json();
      if (d.ok) {
        ok = true;
        openViewSafe(buildVncUrl, d.inst.id).catch(() => {});
        refresh();
      } else {
        throw new Error(d.error || t("打开失败"));
      }
    });
    return ok;
  }

  /* ── 系统 VNC：探测/打开/停止（自由切换扩展 VNC 与系统已有 VNC） ── */
  // 同 withBusy：sys-scan/open/stop 也可能因后端卡死挂起，统一 60s 超时复位。
  async function withSysBusy(fn: () => Promise<void>) {
    setSysBusy(true);
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      setSysBusy(false);
      setErr(t("操作超时（60s）——后端无响应，已复位；请重试"));
    }, 60000);
    try {
      await fn();
    } catch (e: any) { setErr(String(e && e.message || e)); }
    done = true;
    clearTimeout(timer);
    setSysBusy(false);
  }
  /** 重设某个系统 VNC 的密码（Linux 写 -rfbauth/密码文件；Windows 写注册表；多数需重启该 VNC 后生效）。 */
  async function resetSysPassword(v: any) {
    if (!v.passwordResettable) return;
    const pw = await uiPrompt({
      title: t("重设 VNC 密码"),
      message: `${t("目标：")}${v.kind}${v.display ? " " + v.display : ""}${v.pid ? "（pid " + v.pid + "）" : ""}\n1~8 位（VNC 密码上限 8 位）。${v.passwordNote || ""}`,
      placeholder: t("1~8 位密码"),
      inputType: "password",
      maxLength: 8,
      required: true,
    });
    if (pw == null || !pw.trim()) return;
    await withSysBusy(async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/vnc-password"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: pw.trim(), id: v.id }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || "HTTP " + r.status);
      const lines = [ ...(d.applied || []), ...(d.errors || []) ].join("\n");
      await uiAlert({ message: t("已重设 VNC 密码。") + (lines ? "\n" + lines : "") + (d.note ? "\n" + d.note : "") });
      await loadSysVnc();
    });
  }

  /** Windows VNC server actions (TightVNC service recommended). The password is always typed
   *  by the user in a masked dialog and sent to the server — never hardcoded client-side. */
  async function installTightVncBtn() {
    const pw = await uiPrompt({
      title: t("安装 TightVNC 服务"),
      message: t("将下载官方安装包（GlavSoft 签名校验）并装成 Windows 服务；服务跟随控制台会话，可看登录界面和桌面。\n请输入 VNC 密码（1~8 位）："),
      placeholder: t("1~8 位密码"),
      inputType: "password",
      maxLength: 8,
      required: true,
    });
    if (pw == null || !pw.trim()) return;
    await withBusy("vnc", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/vnc-server"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "install", password: pw.trim() }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || "HTTP " + r.status);
      await uiAlert({ message: t("TightVNC 已就绪。") + (d.log ? "\n" + d.log : ""), kind: "success" });
      await refresh();
    });
  }

  async function tightVncServiceAction(action: "start" | "stop") {
    await withBusy("vnc", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/vnc-server"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(d.error || "HTTP " + r.status);
      await refresh();
    });
  }

  /** Start/stop the self-managed portable winvnc (server lifecycle, owned by the server card). */
  async function portableServerAction(action: "start" | "stop") {
    await vncAction(action);
  }

  async function loadSysVnc() {
    await withSysBusy(async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/vnc"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "sys-scan" }),
      });
      const d = await r.json();
      if (d.ok) setSysVnc(d.sysVnc || []); else setErr(d.error || t("系统 VNC 扫描失败"));
    });
  }
  async function openSys(v: any) {
    await withSysBusy(async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/vnc"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "sys-open", port: v.port, label: v.kind + v.display }),
      });
      const d = await r.json();
      if (d.ok) {
        openViewSafe(buildVncUrl, d.inst.id).catch(() => {});
      } else setErr(d.error || t("打开失败"));
    });
  }
  async function stopSys(v: any) {
    if (!(await uiConfirm({ message: t("确定停止系统 VNC 进程（") + (v.cmd || v.kind) + t("）？该操作只发停止信号，权限不足会失败。"), danger: true }))) return;
    await withSysBusy(async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/vnc"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "sys-stop", pid: v.pid }),
      });
      const d = await r.json();
      if (d.ok) { loadSysVnc(); } else setErr(d.error || t("停止失败"));
    });
  }

  async function headlessAction(action: string) {
    await withBusy("headless", async () => {
      if (action === "start" && isWindowsEnv() && !(await ensureVncPassword())) return; // 用户取消
      const r = await fetch(api("/api/extensions/aiti-ui-env/headless"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action }),
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      await refresh();
    });
  }

  /** 设置/修改 VNC 密码（Windows 自管 winvnc）：写 server 配置 + 重启 VNC 生效。 */
  async function changeVncPassword() {
    const pw = await uiPrompt({
      title: t("设置/修改 VNC 密码"),
      message: t("1~8 位（UltraVNC 上限 8 位）。写入本机 VNC server 配置并重启 VNC 使其生效。"),
      placeholder: t("1~8 位密码"),
      inputType: "password",
      maxLength: 8,
      required: true,
    });
    if (pw == null || !pw.trim()) return;
    await withBusy("vnc", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/vnc-password"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ password: pw.trim() }),
      });
      const rd = await r.json().catch(() => ({}));
      if (!r.ok) throw new Error(rd.error || "HTTP " + r.status);
      await refresh();
    });
  }

  /** Windows monitor management (list/config/install/restart/place). */
  async function monitorAction(body: Record<string, unknown>) {
    await withBusy("display", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/monitors"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.ok === false) throw new Error(d.error || d.hint || "HTTP " + r.status);
      await refresh();
    });
  }

  /** Scope the Windows VNC view to one screen (TightVNC control channel). */
  async function shareVnc(body: Record<string, unknown>) {
    await withBusy("vnc", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/monitors"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "share", ...body }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.ok === false) throw new Error(d.error || ("HTTP " + r.status));
      setShareHint(t("VNC 已切换：") + String(d.how || ""));
    });
  }

  async function createPoolDisplay() {
    await withBusy("display", async () => {
      const created = await fetch(api("/api/extensions/aiti-ui-env/headless"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "acquire", fresh: true, label: t("会话显示环境") }),
      }).then((r) => r.json()).catch(() => null);
      if (!created?.ok || !created.num) throw new Error(created?.hint || created?.error || "no free display");
      await refresh();
    });
  }

  async function startPoolDisplay(num: number) {
    await withBusy("display", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/headless"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "start", num }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.ok === false) throw new Error(d.error || d.hint || "HTTP " + r.status);
      await refresh();
    });
  }

  async function stopPoolDisplay(num: number, force = false) {
    await withBusy("display", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/headless"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "stop", num, force }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d.ok === false) throw new Error(d.error || "HTTP " + r.status);
      await refresh();
    });
  }

  async function openPoolVnc(num: number) {
    await withBusy("vnc", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/vnc"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "start", displayNum: num }),
      });
      const d = await r.json().catch(() => ({}));
      const inst = (d.instances || []).find((i: any) => !i.sys && Number(i.displayNum) === num);
      if (!inst?.id) throw new Error(d.error || "VNC start failed");
      await openViewSafe(buildVncUrl, inst.id);
      await refresh();
    });
  }

  async function saveDispCfg() {
    await withBusy("disp", async () => {
      const r = await fetch(api("/api/extensions/aiti-ui-env/display-config"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: dispMode === "fixed" ? "fixed" : "auto", num: dispMode === "fixed" ? Number(dispNum) : undefined }),
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      const d = await r.json();
      if (d.ok === false) throw new Error(d.error || "save failed");
      setData((prev: any) => ({ ...prev, displayConfig: d.config }));
      await refresh(); // 重新解析 DISPLAY（配置变更后下次启动生效）
    });
  }

  async function loadPreview() {
    try {
      const r = await fetch(api("/api/extensions/aiti-ui-env/resolve"), { cache: "no-store" });
      setPreview(await r.json());
    } catch (e: any) { setPreview({ error: String(e && e.message || e) }); }
  }

  /** 弹窗安全打开：点击瞬间同步开空白窗（保住用户手势），拿到会话 URL 再导航；
   *  连同步开窗都被拦时退化为复制 URL 提示。（组件作用域内可直接 setErr） */
  async function openViewSafe(buildUrl: (instId?: string) => Promise<string>, instId?: string) {
    const win = window.open("", "_blank"); // 必须同步调用（用户手势栈内）
    try {
      const u = await buildUrl(instId);
      if (win && !win.closed) { win.location.href = u; return; }
      try { copyText(u); setErr(t("弹窗被拦截：查看 URL 已复制，可粘到新标签页打开（30 分钟内有效）")); } catch { setErr(t("弹窗被拦截：") + u); }
    } catch (e: any) {
      try { if (win && !win.closed) win.close(); } catch {}
      setErr(t("会话建立失败：") + String((e && e.message) || e));
    }
  }

  if (!open) return null;

  const d = data || {};
  const mode = d.mode;
  const desktop = d.desktop || {};
  const headless = d.headless || {};
  const vnc = d.vnc || {};
  const install = d.install || {};
  const feats = d.features || {};
  const modeLabel = (d.modes || []).find((m: any) => m.id === mode);
  const vncInsts = vnc.instances || [];
  const rdp = d.rdp || {};
  const rdpInsts = rdp.instances || [];
  // Display arbitration and virtual screens only exist on Linux/X11. Windows and
  // macOS have a single system desktop, so their mode/virtual-screen/preview
  // sections are hidden instead of being rendered as dead controls.
  const platform: "linux" | "windows" | "macos" =
    headless.kind === "windows" || deps?.os === "windows" || install.os === "windows" ? "windows"
      : headless.kind === "macos" || deps?.os === "macos" || install.os === "macos" ? "macos"
        : "linux";
  // Until the first status/deps reply arrives the platform is unknown; hide the
  // Linux-only sections rather than flashing the wrong controls on Windows/macOS.
  const platformKnown = Boolean(headless.kind || deps?.os || install.os);
  const linux = platform === "linux" && platformKnown;
  const displayRows: any[] = Array.isArray(d.displays) ? d.displays : [];

  const uienvContent = (
    <>
      {/* ── 窗口标题栏：标题 + 模式徽章 + 关闭 ── */}
        {/* Title bar must never push the ✕ close button off-panel on narrow screens:
            title/mode-chip shrink (chip ellipsizes) so fixed-width right buttons stay in view. */}
        <div style={{ display: "flex", alignItems: "center", gap: 10, padding: "8px 14px", borderBottom: "1px solid " + C.border, flexShrink: 0, minWidth: 0 }}>
          <span style={{ fontSize: 14, fontWeight: 700, display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}><Ic size={15} paths={ICONS.monitor} />{t("uiEnv.title")}</span>
          {linux && modeLabel ? <span style={{ ...chip("#a5b4fc", "rgba(99,102,241,0.16)"), flexShrink: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis" }}>{t("当前：") + tx("mode." + modeLabel.id, modeLabel.label)}</span> : null}
          <span style={{ marginLeft: "auto", fontSize: 10.5, color: C.dim, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{linux ? t("作用于新启动的 MCP / 应用") : platformKnown ? (platform === "windows" ? "Windows" : "macOS") : "—"}</span>
          <button onClick={() => { void refresh(); }} disabled={busy} title={t("刷新")} aria-label={t("刷新")}
            style={{ background: "none", border: "none", color: C.muted, cursor: busy ? "wait" : "pointer", padding: 4, fontSize: 13, lineHeight: 1, flexShrink: 0 }}>⟳</button>
          {err ? <span style={{ color: C.bad, fontSize: 10.5 }}>{String(err)}</span> : null}
          {floating && (
            <button onClick={() => setPanelOpen(false)} title={t("uiEnv.close")} aria-label={t("uiEnv.close")}
              style={{ background: "none", border: "none", color: C.muted, cursor: "pointer", padding: 4, fontSize: 14, lineHeight: 1, flexShrink: 0 }}>
              <Ic size={12} paths={ICONS.x} />
            </button>
          )}
        </div>
        {/* ── 内容区（可滚动） ── */}
        <div style={{ flex: 1, overflowY: "auto", padding: small ? "8px 8px 12px" : "10px 14px 14px" }}>

          {/* ── Mode section (with the DISPLAY-number row: Linux-only; hidden on Windows/macOS) ── */}
          {linux ? (
          <div style={card({ marginBottom: 8 })}>
            <div style={secTitle()}>
              <span style={accentBar("#818cf8")} />{t("显示模式")}
              {d.envOverrides?.UI_ENV_MODE ? <span style={chip(C.warn)}>{t("env 覆盖：UI_ENV_MODE=") + d.envOverrides.UI_ENV_MODE}</span> : null}
            </div>
            <div style={{ display: "grid", gridTemplateColumns: "repeat(2, minmax(0,1fr))", gap: 6 }}>
              {(d.modes || []).map((m: any) => {
                const active = mode === m.id;
                return (
                  <button key={m.id} onClick={() => setMode(m.id)} disabled={busy} title={tx("mode." + m.id + ".desc", m.desc)}
                    style={{
                      display: "flex", alignItems: "center", gap: 7, textAlign: "left",
                      padding: "5px 9px", borderRadius: 8, cursor: "pointer", flex: 1, minWidth: 0,
                      background: active ? "rgba(99,102,241,0.14)" : C.panel2,
                      border: active ? "1px solid #818cf8" : "1px solid " + C.border,
                      transition: "all .12s",
                    }}>
                    <span style={{
                      width: 11, height: 11, borderRadius: 6, flexShrink: 0,
                      border: "2px solid " + (active ? "#818cf8" : C.dim),
                      background: active ? "#818cf8" : "transparent",
                      display: "inline-block",
                    }} />
                    <span style={{ fontSize: 11.5, fontWeight: 600, color: active ? "#c7d2fe" : C.text, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{tx("mode." + m.id, m.label)}</span>
                  </button>
                );
              })}
            </div>
            {d.target ? (
              <div style={{ marginTop: 7, fontSize: 11, color: C.dim, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                <span style={dot(C.accent)} />
                {t("当前裁决：")}<b style={{ color: "#a5b4fc", fontWeight: 600 }}>{d.target.rationale}</b>
                {d.target.warnings?.length ? <span style={{ color: C.warn }} title={d.target.warnings.join("；")}><Ic size={11} paths={ICONS.alert} /> {d.target.warnings.slice(0, 1).join("；")}</span> : null}
              </div>
            ) : null}
            {/* ── DISPLAY number (default auto-random; can pin a fixed number) — Linux X11/Wayland only ── */}
            {headless.kind !== "windows" && headless.kind !== "macos" ? (
              <div style={{ borderTop: "1px solid " + C.border, marginTop: 7, paddingTop: 7 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 7, flexWrap: "wrap" }}>
                  <span style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 12, fontWeight: 700, color: C.text }}>
                    <span style={{ ...accentBar("var(--warn, #f59e0b)"), height: 10 }} />{t("DISPLAY 号配置")}
                  </span>
                  <button onClick={() => setDispMode("auto")} disabled={busy} style={{ ...btn(), ...(dispMode === "auto" ? { color: "#a5b4fc", border: "1px solid rgba(99,102,241,0.4)", background: "rgba(99,102,241,0.12)" } : {}) }}>{t("auto · 随机空闲")}</button>
                  <button onClick={() => setDispMode("fixed")} disabled={busy} style={{ ...btn(), ...(dispMode === "fixed" ? { color: "#a5b4fc", border: "1px solid rgba(99,102,241,0.4)", background: "rgba(99,102,241,0.12)" } : {}) }}>{t("指定数字")}</button>
                  {dispMode === "fixed" ? (
                    <input type="number" min={1} max={65535} value={dispNum} placeholder={t("如 99")}
                      onChange={(e) => setDispNum(e.target.value)}
                      style={{ width: 64, padding: "2px 6px", borderRadius: 7, fontSize: 11, background: C.panel2, border: "1px solid " + C.border, color: C.text }} />
                  ) : null}
                  <button onClick={saveDispCfg} disabled={busy} style={{ ...btn({ color: "#a5b4fc", border: "1px solid rgba(99,102,241,0.4)", background: "rgba(99,102,241,0.12)" }), cursor: busy ? "wait" : "pointer" }}>{busy ? t("保存中…") : t("保存")}</button>
                  {d.randomDisplayFeature === false ? <span style={chip(C.dim)}>{t("feature 关：不随机")}</span> : null}
                  {d.envOverrides?.UI_ENV_DISPLAY_NUM ? <span style={chip(C.warn)}>{t("env 覆盖：UI_ENV_DISPLAY_NUM=") + d.envOverrides.UI_ENV_DISPLAY_NUM}</span> : null}
                </div>
                <div style={{ fontSize: 10, color: C.dim, marginTop: 4, lineHeight: 1.45 }}>
                  {t("当前 DISPLAY：") + (d.headless?.display || "—") + t(" · 默认 auto：启动时自动选空闲号（随机 90–189），避免固定 :99 被其他 X 服务占用") +
                    (d.randomDisplayFeature === false ? t("；feature 关时不随机，用固定号") : "")}
                </div>
              </div>
            ) : null}
          </div>
          ) : null}

          {/* ── 环境卡 ×2 ── */}
          <div style={{ display: "grid", gridTemplateColumns: "1fr", gap: 8, marginBottom: 8 }}>
            {desktop.kind === "macos" ? envCard(<><Ic size={13} paths={ICONS.monitor} />{" "}{t("Aqua 桌面（控制台会话）")}</>, desktop, desktop.available, [
              [t("会话"), desktop.display + (desktop.consoleUser ? " · " + desktop.consoleUser : "")],
              [t("类型"), "macOS Aqua（WindowServer）"],
              [t("分辨率"), fmtRes(desktop.resolution)],
              ["WM", desktop.wm || "—"],
            ]) : desktop.kind === "windows" ? envCard(<><Ic size={13} paths={ICONS.monitor} />{" "}{t("真实桌面")}</>, desktop, desktop.available, [
              [t("会话"), desktop.display],
              [t("类型"), t("Windows 交互会话")],
              [t("分辨率"), fmtRes(desktop.resolution)],
              // wm is "explorer" only when the shell probe succeeded; do not imply a shell exists
              ["Shell", desktop.wm || t("未运行")],
            ]) : envCard(<><Ic size={13} paths={ICONS.monitor} />{" "}{t("真实桌面")}</>, desktop, desktop.available, [
              ["DISPLAY", desktop.display],
              [t("类型"), desktop.kind === "wayland" ? "Wayland" : "X11"],
              [t("分辨率"), fmtRes(desktop.resolution)],
              ["WM", desktop.wm || "—"],
            ])}
          </div>

          {/* ── Virtual displays (Linux): one tree, one child per screen ── */}
          {linux ? (
            <div style={card({})}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
                <button onClick={() => setDisplaysOpen((v) => !v)} title={t("展开/收起")}
                  style={{ background: "none", border: "none", color: C.text, cursor: "pointer", padding: 0, display: "inline-flex", alignItems: "center", gap: 5, fontSize: 12, fontWeight: 700 }}>
                  <span style={{ width: 10, fontSize: 10, color: C.muted }}>{displaysOpen ? "▾" : "▸"}</span>
                  <Ic size={13} paths={ICONS.cloud} />{t("虚拟屏")}
                  <span style={chip(C.muted)}>{displayRows.length}</span>
                </button>
                <span style={chip(C.muted)}>{(d.multiDisplay?.pool || []).join(", ")}</span>
                <button style={{ ...btn(), marginLeft: "auto" }} onClick={() => void createPoolDisplay()} disabled={busy}>
                  {busyWhat === "display" ? t("处理中…") : t("+ 新建虚拟屏")}
                </button>
              </div>
              {displaysOpen ? (
                displayRows.length === 0 ? (
                  <div style={{ fontSize: 11, color: C.dim, padding: "4px 0 4px 16px" }}>{t("无")}</div>
                ) : (
                  <div style={{ marginLeft: 4, paddingLeft: 12, borderLeft: "1px solid " + C.border }}>
                    {displayRows.map((item: any, idx: number) => (
                      <div key={item.num} style={{ display: "flex", alignItems: "center", gap: 7, padding: "6px 0", borderBottom: "1px solid " + C.border, flexWrap: "wrap" }}>
                        <span style={{ fontFamily: C.mono, fontSize: 11, color: C.dim }}>{idx === displayRows.length - 1 ? "└" : "├"}</span>
                        <span style={{ fontFamily: C.mono, fontSize: 11, fontWeight: 700, color: item.isDefault ? "#a5b4fc" : C.text }}>{":" + item.num}</span>
                        {item.isDefault ? <span style={chip("#a5b4fc")}>{t("默认")}</span> : null}
                        {item.label ? <span style={{ fontSize: 10.5, color: C.muted }}>{item.label}</span> : null}
                        <span style={chip(item.running ? C.ok : C.dim)}>{item.running ? t("在跑") : t("未启动")}</span>
                        {item.wm ? <span style={chip(C.muted)}>{item.wm}</span> : null}
                        {item.atspi ? <span style={chip(C.muted)}>AT-SPI</span> : null}
                        {item.resolution ? <span style={{ fontSize: 9.5, color: C.dim }}>{fmtRes(item.resolution)}</span> : null}
                        {item.vnc ? <span style={chip(item.vnc.tcp ? C.ok : C.warn)}>{"VNC :" + item.vnc.rfbPort + " / " + item.vnc.webPort}</span> : null}
                        <span style={{ marginLeft: "auto", display: "flex", gap: 5 }}>
                          {item.running ? null : <button style={btn()} onClick={() => void startPoolDisplay(Number(item.num))} disabled={busy}>{t("启动")}</button>}
                          <button style={btn()} onClick={() => void openPoolVnc(Number(item.num))} disabled={busy}>{t("打开")}</button>
                          {item.running ? (
                            <button style={{ ...btn(), color: C.bad }} disabled={busy}
                              onClick={async () => {
                                if (item.isDefault && !(await uiConfirm({ message: t("确定停止虚拟屏？将关闭 VNC 与虚拟桌面上的所有程序（仅虚拟屏，不动真实桌面）。"), danger: true }))) return;
                                await stopPoolDisplay(Number(item.num));
                              }}>{t("停止")}</button>
                          ) : null}
                        </span>
                      </div>
                    ))}
                  </div>
                )
              ) : null}
              <div style={{ fontSize: 9.5, color: C.dim, marginTop: 6, lineHeight: 1.5 }}>{t("每块屏独立 Xvfb + WM + AT-SPI；「新建」按池号段取下一个空号。VNC 每屏一个实例。")}</div>
            </div>
          ) : null}

          {/* ── Windows virtual monitors (IddCx): the equivalent of the Linux screen tree ── */}
          {platform === "windows" && platformKnown ? (() => {
            const vdd: any = (data as any)?.vdd || {};
            const monitors = displayRows;
            const vncPorts: any[] = Array.isArray((data as any)?.vncPorts) ? (data as any).vncPorts : [];
            const vncSync: any = (data as any)?.vncSync || {};
            const virtualCount = monitors.filter((x: any) => x.virtual).length;
            return (
              <div style={card({})}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
                  <span style={accentBar(C.ok)} />
                  <span style={{ fontSize: 12, fontWeight: 700, display: "flex", alignItems: "center", gap: 5 }}><Ic size={13} paths={ICONS.monitor} />{t("虚拟显示器")}</span>
                  <span style={chip(C.muted)}>{monitors.length}</span>
                  <span style={chip(vdd.installed ? C.ok : C.warn)}>{vdd.installed ? t("驱动已装") : t("驱动未装")}</span>
                  <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                    {!vdd.installed ? <button style={btn()} onClick={() => void installDriver()} disabled={busy}>{t("安装虚拟显示驱动")}</button> : null}
                    {vdd.installed ? <button style={btn()} onClick={() => void monitorAction({ action: "config", count: virtualCount + 1, elevate: true })} disabled={busy}>{t("+ 虚拟显示器")}</button> : null}
                    {vdd.installed ? <button style={btn()} onClick={() => void monitorAction({ action: "restart", elevate: true })} disabled={busy}>{t("重启驱动")}</button> : null}
                    <button style={btn()} onClick={() => void monitorAction({ action: "vnc-ports", force: vncSync.inSync === false })} disabled={busy}>{t("同步 VNC 端口")}</button>
                    <button style={btn()} onClick={() => void shareVnc({ mode: "full" })} disabled={busy}>{t("全部屏")}</button>
                    <button style={btn()} onClick={() => void shareVnc({ mode: "primary" })} disabled={busy}>{t("仅主屏")}</button>
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 8, flexWrap: "wrap" }}>
                  <span style={chip(vncSync.inSync ? C.ok : C.warn)}>{vncSync.inSync ? t("VNC 端口已同步") : t("VNC 端口待同步")}</span>
                  {vncSync.app?.ours ? <span style={chip(C.ok)}>{"server pid " + vncSync.app.pid}</span> : null}
                  {vncSync.app?.running && !vncSync.app?.ours ? <span style={chip(C.warn)}>{t("其它 TightVNC 实例在运行")}</span> : null}
                  {vncSync.app?.running && !vncSync.app?.ours ? <button style={btn()} disabled={busy} onClick={async () => {
                    if (!(await uiConfirm({ message: t("停止其它 TightVNC 实例？这会中断正在使用它的 VNC 会话。"), danger: true }))) return;
                    await monitorAction({ action: "vnc-app", sub: "stop" });
                  }}>{t("停止其它实例")}</button> : null}
                  <span style={{ marginLeft: "auto", display: "flex", gap: 6, alignItems: "center" }}>
                    <span style={{ fontSize: 10, color: C.dim }}>{t("快速布局")}</span>
                    <button style={btn()} onClick={() => void monitorAction({ action: "layout", kind: "side-by-side-h" })} disabled={busy}>{t("并排（横）")}</button>
                    <button style={btn()} onClick={() => void monitorAction({ action: "layout", kind: "side-by-side-v" })} disabled={busy}>{t("并排（竖）")}</button>
                    <button style={btn()} onClick={() => void monitorAction({ action: "layout", kind: "diagonal" })} disabled={busy}>{t("对角线")}</button>
                    <button style={btn()} onClick={() => void monitorAction({ action: "layout", kind: "restore" })} disabled={busy}>{t("还原布局")}</button>
                    <button style={btn()} onClick={() => void monitorAction({ action: "open-display-settings" })} disabled={busy}>{t("显示设置")}</button>
                  </span>
                </div>
                {installHint ? <div style={{ fontSize: 10, color: C.warn, marginBottom: 6, lineHeight: 1.45 }}>{installHint}</div> : null}
                {shareHint ? <div style={{ fontSize: 10, color: C.ok, marginBottom: 6, lineHeight: 1.45 }}>{shareHint}</div> : null}
                <div style={{ marginLeft: 4, paddingLeft: 12, borderLeft: "1px solid " + C.border }}>
                  {monitors.map((item: any, idx: number) => (
                    <div key={item.num} style={{ display: "flex", alignItems: "center", gap: 7, padding: "6px 0", borderBottom: "1px solid " + C.border, flexWrap: "wrap" }}>
                      <span style={{ fontFamily: C.mono, fontSize: 11, color: C.dim }}>{idx === monitors.length - 1 ? "└" : "├"}</span>
                      <span style={{ fontFamily: C.mono, fontSize: 11, fontWeight: 700, color: item.isDefault ? "#a5b4fc" : C.text }}>{"#" + item.num}</span>
                      {item.isDefault ? <span style={chip("#a5b4fc")}>{t("主屏")}</span> : null}
                      {item.virtual ? <span style={chip(C.ok)}>{t("虚拟")}</span> : <span style={chip(C.muted)}>{t("物理")}</span>}
                      <span style={{ fontSize: 10.5, color: C.muted }}>{item.label || item.display}</span>
                      {item.resolution ? <span style={{ fontSize: 9.5, color: C.dim }}>{fmtRes(item.resolution)}</span> : null}
                      {(() => { const pm = vncPorts.find((v: any) => Number(v.index) === Number(item.num)); return pm ? <span style={chip(C.muted)}>{"VNC:" + pm.port}</span> : null; })()}
                      <span style={{ marginLeft: "auto", display: "flex", gap: 5 }}>
                        <button style={btn()} disabled={busy} onClick={() => void openPoolVnc(Number(item.num))}>{t("打开 VNC")}</button>
                        {item.virtual ? <button style={{ ...btn(), color: C.bad }} disabled={busy} onClick={() => void stopPoolDisplay(Number(item.num), true)}>{t("停用")}</button> : null}
                      </span>
                    </div>
                  ))}
                </div>
                <div style={{ fontSize: 9.5, color: C.dim, marginTop: 6, lineHeight: 1.5 }}>{t("Windows 无 Xvfb：虚拟显示器是 IddCx 驱动。绑定是窗口放置+捕获区域，不是进程隔离；主屏/驱动改动会影响当前桌面。")}</div>
              </div>
            );
          })() : null}

          {/* ── Windows VNC servers: service vs portable self-managed process ── */}
          {isWindowsEnv() && (data as any)?.winVnc ? (() => {
            const wv: any = (data as any).winVnc;
            const tv: any = wv.tightvnc || {};
            const pv: any = wv.portable || {};
            const svcText = tv.service === "running" ? t("服务运行中") : tv.service === "stopped" ? t("服务已停") : t("未装服务");
            return (
              <div style={card({})}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
                  <span style={accentBar(C.ok)} />
                  <span style={{ fontSize: 12, fontWeight: 700, display: "flex", alignItems: "center", gap: 5 }}><Ic size={13} paths={ICONS.wrench} />{t("Windows VNC 服务端")}</span>
                  <span style={chip(C.ok, "color-mix(in srgb, var(--ok, #22c55e) 12%, transparent)")}>{t("推荐 TightVNC")}</span>
                  <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                    {!tv.installed ? <button style={btn()} onClick={installTightVncBtn} disabled={busy} title={t("下载官方安装包（签名校验）并装成服务，然后写入你输入的密码")}>{busyWhat === "vnc" ? t("下载/安装中…") : t("一键安装 TightVNC")}</button> : null}
                    {tv.installed && tv.service !== "running" ? <button style={btn()} onClick={() => tightVncServiceAction("start")} disabled={busy}>{t("启动服务")}</button> : null}
                    {tv.installed && tv.service === "running" ? <button style={btn()} onClick={() => tightVncServiceAction("stop")} disabled={busy}>{t("停止服务")}</button> : null}
                    <button style={btn()} onClick={() => changeVncPassword()} disabled={busy}>{t("设置密码")}</button>
                  </span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", padding: "5px 0", borderBottom: "1px solid " + C.border }}>
                  <span style={{ fontSize: 11, fontWeight: 600, fontFamily: C.mono }}>TightVNC</span>
                  <span style={chip(tv.installed ? C.ok : C.dim)}>{tv.installed ? t("已安装") : t("未安装")}</span>
                  <span style={chip(tv.service === "running" ? C.ok : tv.service === "stopped" ? C.warn : C.dim)}>{svcText}</span>
                  <span style={chip(tv.listening ? C.ok : C.dim)}>{"5900" + (tv.listening ? t("监听中") : t("未监听"))}</span>
                  <span style={{ fontSize: 10, color: C.dim, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{tv.path || ""}</span>
                </div>
                <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", padding: "5px 0" }}>
                  <span style={{ fontSize: 11, fontWeight: 600, fontFamily: C.mono }}>{t("便携 UltraVNC")}</span>
                  <span style={chip(pv.installed ? C.ok : C.dim)}>{pv.installed ? t("已安装") : t("未安装")}</span>
                  <span style={chip(pv.running ? C.warn : C.dim)}>{pv.running ? t("自管进程在跑") : t("自管进程未跑")}</span>
                  {!pv.installed
                    ? <button style={btn()} onClick={installDepsBtn} disabled={busy} title={t("下载便携 UltraVNC 到扩展缓存目录（免管理员）")}>{busyWhat === "vnc" ? t("下载/安装中…") : t("安装便携版")}</button>
                    : pv.running
                      ? <button style={btn()} onClick={() => portableServerAction("stop")} disabled={busy}>{t("停止自管进程")}</button>
                      : <button style={btn()} onClick={() => portableServerAction("start")} disabled={busy || tv.listening}
                          title={tv.listening
                            ? t("5900 已被上面的 VNC 服务占用：先停掉它，否则便携 winvnc 起不来（它只能听 5900）")
                            : t("启动便携 winvnc（只抓到它自己所在的会话）")}>{t("启动自管进程")}</button>}
                </div>
                <div style={{ marginTop: 6, fontSize: 10, color: C.dim, lineHeight: 1.5 }}
                  title={t("服务跟随控制台会话：能看登录界面和登录后的桌面。便携 winvnc 只能抓它自己所在的会话——pi-web 以服务方式运行时那个会话没有桌面，连上也看不到画面。")}>
                  {t("为什么推荐 TightVNC：服务跟随控制台会话（能看登录界面+桌面）；便携版只能抓自身会话，服务上下文里没有桌面。")}
                </div>
              </div>
            );
          })() : null}

          {/* ── VNC 卡 ──
              Windows: one list only (the machine's VNC servers + their bridges). Starting an extra
              "extension instance" is meaningless there — a portable winvnc can only listen on 5900
              anyway, and it cannot capture a service-context desktop. Linux/macOS keep the two-tab
              model, where "extension VNC" really means an x11vnc bound to the virtual display on a
              random port. ── */}
          <div style={card({})}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
              <span style={accentBar("var(--ok, #22c55e)")} />
              <span style={{ fontSize: 12, fontWeight: 700, display: "flex", alignItems: "center", gap: 5 }}><Ic size={13} paths={ICONS.monitorPlay} />VNC-on-web</span>
              {singleVncList() ? (
                <span style={chip(C.muted)}>{t("本机 VNC 服务")}</span>
              ) : (
                <>
                  <button onClick={() => setVncTab("own")} style={{ ...btn(), ...(vncTab === "own" ? { color: "#a5b4fc", border: "1px solid rgba(99,102,241,0.4)", background: "rgba(99,102,241,0.12)" } : {}) }}>{t("扩展 VNC")}</button>
                  <button onClick={() => { setVncTab("sys"); if (!sysVnc) loadSysVnc(); }} style={{ ...btn(), ...(vncTab === "sys" ? { color: "#a5b4fc", border: "1px solid rgba(99,102,241,0.4)", background: "rgba(99,102,241,0.12)" } : {}) }}>{t("系统 VNC")}</button>
                  <span style={chip(vnc.tcpRunning ? C.ok : C.dim, vnc.tcpRunning ? "color-mix(in srgb, var(--ok, #22c55e) 12%, transparent)" : undefined)}>{vnc.tcpRunning ? <Ic size={11} paths={ICONS.check} /> : <Ic size={11} paths={ICONS.x} />} RFB</span>
                </>
              )}
              <span style={chip(vnc.webRunning ? C.ok : C.dim, vnc.webRunning ? "color-mix(in srgb, var(--ok, #22c55e) 12%, transparent)" : undefined)}>{vnc.webRunning ? <Ic size={11} paths={ICONS.check} /> : <Ic size={11} paths={ICONS.x} />} Web</span>
              {isMacEnv() ? <span style={chip(headless.available ? C.ok : C.warn)}>{headless.available ? t("屏幕共享 :5900 在跑") : t("未开启")}</span> : null}
              {singleVncList() ? (
                <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                  {isMacEnv() && !headless.available ? <button style={btn()} onClick={() => headlessAction("start")} disabled={busy}
                    title={t("开启屏幕共享（免密 sudo 自动开；否则给手动步骤）")}>{busyWhat === "headless" ? t("开启中…") : t("▶ 开启屏幕共享")}</button> : null}
                  <button style={btn()} onClick={loadSysVnc} disabled={sysBusy}>{t("刷新")}</button>
                </span>
              ) : vncTab === "sys" ? (
                <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                  <button style={btn()} onClick={loadSysVnc} disabled={sysBusy}>{t("刷新")}</button>
                </span>
              ) : (
                <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                  <button style={btn()} onClick={() => vncAction("start")} disabled={busy}>{t("▶ 启动/新实例")}</button>
                  <button style={btn()} onClick={() => vncAction("stop")} disabled={busy}>{t("■ 停默认")}</button>
                </span>
              )}
            </div>

            {/* ── Single list (Windows + macOS): servers + their bridges ── */}
            {singleVncList() ? (
              <>
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
                  <ConnForm trigger={t("手动连接 host:port")} defaultHost="127.0.0.1" defaultPort="5900"
                    busy={sysBusy} onStart={connectVnc}
                    placeholder={t("外部/远程 VNC（如 10.203.10.20:5900）；也可连本机未扫描到的端口")} />
                </div>
                {sysVnc === null ? <div style={{ fontSize: 11, color: C.dim, padding: "6px 0" }}>{t("扫描系统 VNC 中…")}</div> :
                sysVnc.length === 0 ? <div style={{ fontSize: 11, color: C.dim, padding: "6px 0" }}>
                  {t("未发现本机 VNC 服务") + (isWindowsEnv()
                    ? t("：先在上方「Windows VNC 服务端」安装/启动（推荐 TightVNC 服务）")
                    : t("：macOS 请先开启「屏幕共享」（系统设置 → 通用 → 共享），再点「刷新」"))}
                </div> :
                  sysVnc.map((v) => {
                    const br: any = vncInsts.find((i: any) => i.sys && Number(i.sys.port) === Number(v.port));
                    return (
                      <div key={v.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 0", borderBottom: "1px solid " + C.border, flexWrap: "wrap" }}>
                        <span style={{ fontSize: 11, fontWeight: 600, fontFamily: C.mono }}>{v.kind}</span>
                        <span style={chip(v.listening ? C.ok : C.warn, v.listening ? "color-mix(in srgb, var(--ok, #22c55e) 10%, transparent)" : undefined)}>{"port " + v.port + (v.listening ? "" : t("·未监听"))}</span>
                        {v.pid ? <span style={{ fontSize: 10, color: C.dim }}>{"pid " + v.pid}</span> : null}
                        {br ? <span style={chip(C.ok, "color-mix(in srgb, var(--ok, #22c55e) 10%, transparent)")}>{t("通道") + " :" + br.webPort}</span> : null}
                        <span style={{ marginLeft: "auto", display: "flex", gap: 5 }}>
                          {br ? (
                            <>
                              <button style={btn()} onClick={() => { openViewSafe(buildVncUrl, br.id).catch(() => {}); }} disabled={sysBusy}>{t("打开")}</button>
                              <button style={btn()} onClick={() => { buildVncUrl(br.id).then((u) => copyText(u)).catch(() => setErr(t("会话建立失败"))); }}>{t("复制")}</button>
                              <button style={btn()} onClick={() => vncAction("stop", br.id)} disabled={busy || sysBusy}>{t("关闭通道")}</button>
                            </>
                          ) : (
                            <button style={btn()} onClick={() => openSys(v)} disabled={sysBusy || !v.listening} title={v.listening ? "" : t("端口无监听（-loop 等待中/未运行），无法连接")}>{v.listening ? t("打开") : t("不可连")}</button>
                          )}
                          <button style={btn()} onClick={() => resetSysPassword(v)} disabled={sysBusy || !v.passwordResettable}
                            title={v.passwordNote || t("该 VNC server 的密码本扩展不能改")}>{v.passwordResettable ? t("重设密码") : t("不可改")}</button>
                          {v.stoppable && v.pid ? <button style={{ ...btn(), color: C.bad }} onClick={() => stopSys(v)} disabled={sysBusy}>{t("停止")}</button> : null}
                        </span>
                      </div>
                    );
                  })}
                <div style={{ marginTop: 6, fontSize: 10, color: C.dim, lineHeight: 1.5 }}
                  title={isWindowsEnv()
                    ? t("Windows 不做多实例：便携 winvnc 只能听 5900，且在服务上下文里抓不到桌面。换服务端请在上方「Windows VNC 服务端」区块（TightVNC 服务 / 便携 UltraVNC）。")
                    : t("macOS 无自管 VNC server：列表里的通道就是桥接系统「屏幕共享」（5900），认证用 mac 账号密码。")}>
                  {isWindowsEnv()
                    ? t("Windows：只有本机 VNC 服务 + 临时查看通道（不启动新端口）；换服务端在上方服务端区块操作")
                    : t("macOS：列表即本机服务 + 通道（桥接「屏幕共享」），不启动额外端口")}
                </div>
              </>
            ) : (
            <>
            {vncTab === "sys" ? (
              <>
              <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6, flexWrap: "wrap" }}>
                <ConnForm trigger={t("手动连接 host:port")} defaultHost="127.0.0.1" defaultPort="5900"
                  busy={sysBusy} onStart={connectVnc}
                  placeholder={t("外部/远程 VNC（如 10.203.10.20:5900）；也可连本机未扫描到的端口")} />
              </div>
              {sysVnc === null ? <div style={{ fontSize: 11, color: C.dim, padding: "6px 0" }}>{t("扫描系统 VNC 中…")}</div> :
              sysVnc.length === 0 ? <div style={{ fontSize: 11, color: C.dim, padding: "6px 0" }}>{t("未发现系统 VNC server（本扩展自启的已排除）。点「刷新」重扫。")}</div> :
                sysVnc.map((v) => (
                  <div key={v.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 0", borderBottom: "1px solid " + C.border, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 11, fontWeight: 600, fontFamily: C.mono }}>{v.kind}</span>
                    <span style={chip(C.muted)}>{v.display}</span>
                    <span style={chip(v.port ? (v.listening ? C.ok : C.warn) : C.dim, v.port ? "color-mix(in srgb, var(--ok, #22c55e) 10%, transparent)" : undefined)}>{v.listening ? "port " + v.port : "port " + v.port + t("·未监听")}</span>
                    {v.pid ? <span style={{ fontSize: 10, color: C.dim }}>{"pid " + v.pid + (v.stoppable ? "" : t("（非本用户，不可停）"))}</span> : null}
                    <span style={{ marginLeft: "auto", display: "flex", gap: 5 }}>
                      <button style={btn()} onClick={() => openSys(v)} disabled={sysBusy || !v.listening} title={v.listening ? "" : t("端口无监听（-loop 等待中/未运行），无法连接")}>{v.listening ? t("打开") : t("不可连")}</button>
                      <button style={btn()} onClick={() => resetSysPassword(v)} disabled={sysBusy || !v.passwordResettable}
                        title={v.passwordNote || t("该 VNC server 的密码本扩展不能改")}>{v.passwordResettable ? t("重设密码") : t("不可改")}</button>
                      {v.stoppable && v.pid ? <button style={{ ...btn(), color: C.bad }} onClick={() => stopSys(v)} disabled={sysBusy}>{t("停止")}</button> : null}
                    </span>
                  </div>
                ))}
              </>
            ) : (
              /* ── Extension VNC view (Linux/macOS only): x11vnc bound to the virtual display, random port ── */
              vncInsts.length === 0 ? <div style={{ fontSize: 11, color: C.dim, padding: "6px 0" }}>{t("无实例（点 ▶ 启动创建；端口每次随机分配，避免与桌面/其他服务冲突）")}</div> :
                vncInsts.map((inst: any) => (
                  <div key={inst.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 0", borderBottom: "1px solid " + C.border, flexWrap: "wrap" }}>
                    <span style={{ fontSize: 11, fontWeight: 600, color: inst.id === "default" ? "#a5b4fc" : C.text, fontFamily: C.mono }}>{inst.id === "default" ? "default" : inst.id}</span>
                    {inst.sys
                      ? <span style={chip(C.warn)}>{t("桥接 →") + (inst.sys.host && inst.sys.host !== "127.0.0.1" ? `${inst.sys.host}:${inst.sys.port}` : ":" + inst.sys.port)}</span>
                      : <span style={chip(C.muted)}>{" :" + inst.displayNum}</span>}
                    {inst.sys ? null : <span style={chip(inst.tcp ? C.ok : C.dim, inst.tcp ? "color-mix(in srgb, var(--ok, #22c55e) 10%, transparent)" : undefined)}>{"RFB :" + inst.rfbPort}</span>}
                    <span style={chip(inst.web ? C.ok : C.dim, inst.web ? "color-mix(in srgb, var(--ok, #22c55e) 10%, transparent)" : undefined)}>{"Web :" + inst.webPort}</span>
                    <span style={{ marginLeft: "auto", display: "flex", gap: 5 }}>
                      <button style={btn()} onClick={() => { openViewSafe(buildVncUrl, inst.id).catch(() => {}); }}>{t("打开")}</button>
                      <button style={btn()} onClick={() => { buildVncUrl(inst.id).then((u) => copyText(u)).catch(() => setErr(t("会话建立失败"))); }}>{t("复制")}</button>
                      {inst.id !== "default" ? <button style={btn()} onClick={() => vncAction("stop", inst.id)} disabled={busy}>{t("停止")}</button> : null}
                    </span>
                  </div>
                ))
            )}
            {/* Note text is a separate child (must not be swallowed inside a ternary branch value); full copy lives in the hover title, one line in the panel */}
            {vncTab === "sys" ? (
              <div style={{ marginTop: 6, fontSize: 10, color: C.dim, lineHeight: 1.5 }}
                title={t("系统 VNC = 机器上已有的 VNC server（如真实桌面 :0 的 x11vnc、vncserver 起的虚拟桌面），本扩展起临时 bridge 转发，noVNC 直接连。") + t("有密码的会在 noVNC 里提示输入；「停止」仅对本用户启动的进程生效（root/gdm 的无权限会自动失败）。")}>
                {t("机器上已有的 VNC server，临时 bridge 转发；「打开」的临时实例在扩展 VNC 列表（sys- 前缀）可停")}
              </div>
            ) : (
              <div style={{ marginTop: 6, fontSize: 10, color: C.dim, lineHeight: 1.5 }}
                title={t("多实例：每次「▶ 启动」新实例随机分配 RFB/Web 端口，URL 路径段 = 实例真随机 token（代表该实例/端口，不落目标地址，定期轮换）。") + t("URL 零凭据——会话走 HttpOnly cookie（30 分钟，从本面板打开即自动建立），复制到别处无 cookie 打不开（防泄露）") + (vnc.noVncDir ? t(" · noVNC 目录：") + vnc.noVncDir : "")}>
                {t("端口随机分配 · URL 路径段 = 随机 token · 30min HttpOnly cookie 会话（复制到别处打不开）")}
              </div>
            )}
            </>
            )}
          </div>

          {/* ── RDP 卡（grdpwasm WASM RDP 客户端；目标不落 URL，路径段=实例真随机 token） ── */}
          <div style={card({})}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 10, flexWrap: "wrap" }}>
              <span style={accentBar("#38bdf8")} />
              <span style={{ fontSize: 12, fontWeight: 700, display: "flex", alignItems: "center", gap: 5 }}><Ic size={13} paths={ICONS.monitorPlay} />RDP-on-web</span>
              <span style={chip((rdpInsts[0] || {}).web ? C.ok : C.dim, (rdpInsts[0] || {}).web ? "color-mix(in srgb, var(--ok, #22c55e) 12%, transparent)" : undefined)}>{(rdpInsts[0] || {}).web ? <Ic size={11} paths={ICONS.check} /> : <Ic size={11} paths={ICONS.x} />} Web</span>
              <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                <ConnForm trigger={t("▶ 启动 (host:port)")} defaultHost="127.0.0.1" defaultPort="3389" busy={busy} onStart={startRdp} />
                <button style={btn()} onClick={() => rdpAction("stop")} disabled={busy}>{t("■ 停默认")}</button>
              </span>
            </div>
            {rdpInsts.length === 0 ? <div style={{ fontSize: 11, color: C.dim, padding: "6px 0" }}>{t("无实例（点「▶ 启动」填 RDP 目标 host:port，如 127.0.0.1:3390）")}</div> :
              rdpInsts.map((inst: any) => (
                <div key={inst.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "6px 0", borderBottom: "1px solid " + C.border, flexWrap: "wrap" }}>
                  <span style={{ fontSize: 11, fontWeight: 600, color: inst.id === "default" ? "#38bdf8" : C.text, fontFamily: C.mono }}>{inst.id === "default" ? "default" : inst.id}</span>
                  {inst.sys ? <span style={chip(C.warn)}>{t("系统:") + inst.sys.port}</span> : <span style={chip(C.muted)}>{inst.host + ":" + inst.port}</span>}
                  <span style={chip(inst.web ? C.ok : C.warn, inst.web ? "color-mix(in srgb, var(--ok, #22c55e) 10%, transparent)" : "color-mix(in srgb, var(--warn, #f59e0b) 14%, transparent)")}>{inst.web ? "Web :" + inst.webPort : t("断开 :") + inst.webPort}</span>
                  <span style={{ marginLeft: "auto", display: "flex", gap: 5 }}>
                    {/* 断开（bridge 进程没了）不再禁用：点击先按原参数重建 bridge 再打开——禁用无反馈是「点了没反应」的体验黑洞 */}
                    <button style={btn()} onClick={async () => {
                      if (!inst.web) {
                        await withBusy("rdp", async () => {
                          const r = await fetch(api("/api/extensions/aiti-ui-env/rdp"), {
                            method: "POST", headers: { "content-type": "application/json" },
                            body: JSON.stringify({ action: "start", id: inst.id, host: inst.host, port: inst.port, sysPort: inst.sys ? inst.sys.port : undefined, sysLabel: inst.sys ? inst.sys.label : undefined }),
                          });
                          if (!r.ok) throw new Error("HTTP " + r.status);
                          await refresh();
                        });
                      }
                      openViewSafe(buildRdpUrl, inst.id).catch(() => {});
                    }} disabled={busy}>{inst.web ? t("打开") : t("重连打开")}</button>
                    <button style={btn()} onClick={() => { buildRdpUrl(inst.id).then((u) => copyText(u)).catch(() => setErr(t("会话建立失败"))); }}>{t("复制")}</button>
                    {inst.id !== "default" ? <button style={btn()} onClick={() => rdpAction("stop", inst.id)} disabled={busy}>{t("停止")}</button> : null}
                  </span>
                </div>
              ))}
            <div style={{ marginTop: 6, fontSize: 10, color: C.dim, lineHeight: 1.5 }}
              title={t("RDP 经 grdpwasm WASM 客户端（浏览器 WebCodecs H.264 解码）桥接。目标 host:port 不落 URL——路径段是实例真随机 token（代表该实例/端口，定期轮换）。")}>
              {t("grdpwasm WASM 桥接 · 目标不落 URL（随机 token）· 30min cookie 会话，复制到别处打不开")}
            </div>
          </div>

          {/* ── Environment preview (Linux only: Windows/macOS have no display-target arbitration) ── */}
          {linux ? (
          <div style={card({})}>
            <div style={{ display: "flex", alignItems: "center", gap: 7 }}>
              <span style={accentBar(C.warn)} />
              <span style={{ fontSize: 12, fontWeight: 700, display: "flex", alignItems: "center", gap: 5 }}><Ic size={13} paths={ICONS.flask} />{t("环境裁决预览")}</span>
              <button style={{ ...btn(), marginLeft: "auto" }} onClick={loadPreview}>{t("运行 resolve")}</button>
            </div>
            {preview ? (
              preview.ok || preview.error === undefined ? (
                <div style={{ marginTop: 9 }}>
                  <div style={{ fontSize: 11, color: C.dim, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <span style={dot(C.accent)} />
                    target: <b style={{ color: "#a5b4fc" }}>{preview.target}</b>
                    {"· " + preview.rationale}
                    {preview.warnings?.length ? <span style={{ color: C.warn }}><Ic size={11} paths={ICONS.alert} /> {" "}{preview.warnings.join("；")}</span> : null}
                  </div>
                  <pre style={{
                    fontSize: 10.5, fontFamily: C.mono, background: C.panel2, padding: "9px 11px",
                    borderRadius: 7, overflow: "auto", maxHeight: 170, marginTop: 7, lineHeight: 1.55, color: C.muted,
                  }}>{(preview.exportLines || []).join("\n") || t("（无输出）")}</pre>
                </div>
              ) : (
                <div style={{ marginTop: 9, fontSize: 11, color: C.bad }}>{"error: " + (preview.error || t("resolve 失败")) + (preview.hint ? " · " + preview.hint : "")}</div>
              )
            ) : null}
          </div>
          ) : null}

          {/* ── 安装状态 ── */}
          <div style={card({ marginBottom: 0 })}>
            <div style={{ display: "flex", alignItems: "center", gap: 7, marginBottom: 9 }}>
              <span style={accentBar(C.muted)} />
              <span style={{ fontSize: 12, fontWeight: 700, display: "flex", alignItems: "center", gap: 5 }}><Ic size={13} paths={ICONS.wrench} />{t("组件安装状态")}</span>
              <span style={{ marginLeft: "auto", fontSize: 10.5, color: C.dim }}>{"OS: " + (install.os || "?")}</span>
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginBottom: 8 }}>
              {Object.entries(install.tools || {}).map(([k, v]: [string, any]) => (
                <span key={k} style={chip(v ? C.ok : C.bad, v ? "color-mix(in srgb, var(--ok, #22c55e) 10%, transparent)" : "color-mix(in srgb, var(--danger, #ef4444) 10%, transparent)")}>{v ? <Ic size={11} paths={ICONS.check} /> : <Ic size={11} paths={ICONS.x} />}{k}</span>
              ))}
            </div>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginBottom: 6 }}>
              {linux ? Object.entries(install.units || {}).map(([k, v]: [string, any]) => (
                <span key={k} style={chip(
                  v === "active" ? C.ok : (v === "missing" ? C.dim : C.bad),
                  v === "active" ? "color-mix(in srgb, var(--ok, #22c55e) 10%, transparent)" : undefined,
                )}>{k + ": " + v}</span>
              )) : null}
            </div>
            <div style={{ fontSize: 10, color: C.dim, lineHeight: 1.6, marginTop: 6 }}>
              {install.os === "windows"
                ? t("Windows：依赖自检可自动安装便携 UltraVNC（免管理员）；虚拟显示驱动可选装（IddSampleDriver/usbmmidd，需管理员一次）；Home 版无 RDP 服务端（被看用 VNC）。")
                : install.os === "macos"
                  ? t("macOS：核心 = Aqua 会话 + 屏幕共享 VNC（系统设置 → 通用 → 共享 → 屏幕共享；VNC 卡里的「开启屏幕共享」可自动开）；可选增强走 brew（cliclick/XQuartz）。")
                  : t("安装：scripts/linux/setup-linux.sh（apt + justget 兜底）· 服务化：install-service.sh · Windows：setup-windows.ps1 · macOS：scripts/macos/setup-macos.sh")}
            </div>
            {/* ── 依赖自检 + 自动安装（多 OS） ── */}
            {deps ? (
              <div style={{ borderTop: "1px solid " + C.border, marginTop: 9, paddingTop: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
                  <span style={dot(deps.allInstalled ? C.ok : C.warn)} />
                  <span style={{ fontSize: 11, fontWeight: 700, display: "flex", alignItems: "center", gap: 5 }}><Ic size={11} paths={ICONS.check} />{t("依赖自检")}</span>
                  <button style={{ ...btn(), marginLeft: "auto" }} onClick={loadDeps} disabled={busy}>{t("重新自检")}</button>
                </div>
                <div style={{ fontSize: 10, color: C.dim, marginBottom: 6 }}>
                  {(deps.distro || "?") + t(" · 包管理器 ") + (deps.pkgMgr || t("无")) + (deps.sudo ? t(" · 有 sudo") : t(" · 无免密 sudo"))}
                </div>
                {deps.allInstalled ? (
                  <div style={{ fontSize: 10.5, color: C.ok, marginBottom: 4 }}>{t("全部组件已就绪 ✓")}</div>
                ) : (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 5, marginBottom: 6 }}>
                    {(deps.coreMissing || []).map((i: any) => <span key={"c-" + i.bin} style={chip(C.bad, "color-mix(in srgb, var(--danger, #ef4444) 10%, transparent)")}><Ic size={10} paths={ICONS.x} />{i.label}{t("（必需）")}</span>)}
                    {(deps.uiMissing || []).map((i: any) => <span key={"u-" + i.bin} style={chip(C.warn)}><Ic size={10} paths={ICONS.x} />{i.label}{t("（可选）")}</span>)}
                  </div>
                )}
                {!deps.allInstalled && ((deps.sudo && deps.pkgMgr) || deps.os === "windows" || deps.os === "macos") ? (
                  <button onClick={installDepsBtn} disabled={busy}
                    style={{ ...btn({ color: "#a5b4fc", border: "1px solid rgba(99,102,241,0.4)", background: "rgba(99,102,241,0.12)" }), cursor: busy ? "wait" : "pointer" }}>
                    {busy ? t("安装中…（可能需 1-3 分钟）") : t("▶ 自动安装缺失组件")}
                  </button>
                ) : null}
                {(deps.manualHints || []).length ? (
                  <div style={{ fontSize: 10, color: C.dim, lineHeight: 1.5, marginTop: 5 }}>
                    {deps.manualHints.map((ht: string, i: number) => <div key={i} style={{ marginTop: 2 }}>{"· " + ht}</div>)}
                  </div>
                ) : null}
              </div>
            ) : null}
          </div>

        </div>
    </>
  );
  // dock v3 分面：float = 遮罩+浮窗壳（保守无 default）；dock = 右栏 tab
  if (floating) {
    return (
      <div onClick={() => setPanelOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 1000, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center" }}>
        <div onClick={(e) => e.stopPropagation()}
          data-ext-float="1" data-ext-float-key={UIENV_KEY} data-ext-float-dock="right-panel" data-ext-float-full="1" /* aiti-float 接管拖拽/缩放/持久化 + 小屏自动全屏 */
          style={{
            width: 780, maxWidth: "calc(100vw - 16px)", height: "min(720px, 86vh)", borderRadius: 12,
            background: C.panel, border: "1px solid " + C.border, display: "flex", flexDirection: "column",
            boxShadow: "0 8px 32px rgba(0,0,0,0.18)", overflow: "hidden", fontSize: 13, color: C.text,
          }}>
          {uienvContent}
        </div>
      </div>
    );
  }
  return (
    <DockBody itemKey={UIENV_KEY} zone="right-panel" title={t("uiEnv.title")} chrome="tab" zones={["right-panel"]}>
      <div style={{ width: "100%", flex: 1, minHeight: 0, display: "flex", flexDirection: "column", background: C.panel, color: C.text, overflow: "hidden", fontSize: 13 }}>
        {uienvContent}
      </div>
    </DockBody>
  );
}


/**
 * composerTools entry: per-session virtual display picker.
 *
 * Linux only — on Windows/macOS (or before the status probe confirms support) it
 * returns null, so no button, disabled state, or explanatory placeholder appears.
 * The chosen display is written to the host's session store; the host injects it
 * into that session's future bash commands and stdio MCP servers.
 */
export function SessionDisplayPicker(props: { sessionId?: string | null; isMobile?: boolean }) {
  const sessionId = props.sessionId ?? null;
  const [supported, setSupported] = useState<boolean | null>(null);
  const [open, setOpen] = useState(false);
  const [displays, setDisplays] = useState<any[]>([]);
  const [current, setCurrent] = useState<"default" | "sys" | number | string>("default");
  // Windows: the binding is a monitor id (`win:<n>`) and the list is monitors, not X11 screens.
  const [winMode, setWinMode] = useState(false);
  const [desktopDisplay, setDesktopDisplay] = useState("");
  const [desktopAvailable, setDesktopAvailable] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [delayed, setDelayed] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);

  async function load() {
    try {
      if (!sessionId) {
        // New-session page: no binding exists yet. The picker stages the choice
        // (new-session-display.ts) and the newSessionPreparers entry ships it with
        // the creation request, so the host applies it before the first spawn.
        const status = await fetch(api("/api/extensions/aiti-ui-env/status"), { cache: "no-store" })
          .then((r) => r.json()).catch(() => null);
        // Same capability check as the in-session branch: Windows lists
        // monitors and stages `win:<n>`, Linux lists X11 screens.
        const winMode = status?.multiDisplay?.capabilities?.monitors === true;
        setWinMode(winMode);
        const ok = winMode
          ? status?.multiDisplay?.capabilities?.monitorBinding === true
          : status?.multiDisplay?.supported === true;
        setSupported(ok);
        if (!ok) return;
        setDisplays(Array.isArray(status?.displays) ? status.displays : []);
        setDesktopDisplay(String(status?.desktop?.display || ""));
        setDesktopAvailable(status?.desktop?.available !== false);
        setDelayed(false);
        setCurrent(getPendingDisplay() ?? "default");
        return;
      }
      const [hostRes, statusRes, hostingRes] = await Promise.all([
        fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/display`), { cache: "no-store" }),
        fetch(api("/api/extensions/aiti-ui-env/status?refresh=1"), { cache: "no-store" }),
        fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/hosting`), { cache: "no-store" }).catch(() => null),
      ]);
      const host = await hostRes.json().catch(() => null);
      const status = await statusRes.json().catch(() => null);
      const hosting = hostingRes ? await hostingRes.json().catch(() => null) : null;
      const hostingMode = hosting?.mode ?? hosting?.nextStartMode;
      // External/TUI sessions have their own spawn path; hide the picker rather than
      // offer a no-op. Pi subprocess/detached sessions are supported, but their env is
      // fixed at spawn time, so a change there applies after the session restarts.
      const injectable = !hosting || (hosting.agent === "pi" && !["external", "tui-bridge"].includes(String(hostingMode)));
      const winMode = status?.multiDisplay?.capabilities?.monitors === true;
      setWinMode(winMode);
      const ok = injectable && host?.supported !== false
        && (winMode ? status?.multiDisplay?.capabilities?.monitorBinding === true : status?.multiDisplay?.supported === true);
      setDelayed(["subprocess", "subprocess-detached"].includes(String(hostingMode)));
      setSupported(ok);
      if (!ok) return;
      setDisplays(Array.isArray(status?.displays) ? status.displays : []);
      setDesktopDisplay(String(status?.desktop?.display || ""));
      setDesktopAvailable(status?.desktop?.available !== false);
      const value = host?.display;
      setCurrent(value === "default" || value === undefined ? "default" : value === "sys" ? "sys" : typeof value === "string" && value.startsWith("win:") ? value : Number(value));
    } catch {
      // A failed probe is "unsupported" for this button: stay invisible (and
      // drop the probing placeholder) instead of retrying forever.
      setSupported(false);
    }
  }

  useEffect(() => {
    // A session now exists: the staged choice has been handed to creation (or
    // never will be) — from here on the real binding is authoritative.
    if (sessionId) setPendingDisplay(null);
    void load();
  }, [sessionId]);

  async function choose(value: PendingDisplay) {
    if (!sessionId) {
      // Staged for the session about to be created (see new-session-display.ts).
      setPendingDisplay(value);
      setCurrent(value);
      setErr(null);
      setOpen(false);
      return;
    }
    setBusy(true); setErr(null);
    try {
      const r = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/display`), {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ display: value }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || "HTTP " + r.status);
      setCurrent(d.display === "default" ? "default" : d.display === "sys" ? "sys" : typeof d.display === "string" && d.display.startsWith("win:") ? d.display : Number(d.display));
      setOpen(false);
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
  }

  async function createAndChoose() {
    setBusy(true); setErr(null);
    try {
      const a = await fetch(api("/api/extensions/aiti-ui-env/headless"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "acquire", fresh: true, label: "session" }),
      }).then((r) => r.json()).catch(() => null);
      if (!a?.ok || !a.num) throw new Error(a?.hint || a?.error || "no free display");
      await choose(winMode ? (`win:${a.num}` as const) : a.num);
      await load();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
  }

  function toggle() {
    const next = !open;
    if (next && btnRef.current) {
      const r = btnRef.current.getBoundingClientRect();
      setPos({ left: Math.max(8, Math.min(r.left, window.innerWidth - 268)), bottom: window.innerHeight - r.top + 8 });
    }
    setOpen(next);
    if (next) void load();
  }

  if (supported === false) return null;
  // Probing (supported === null): the status request can take seconds, and a
  // 0-width item that pops in later re-wraps the whole composer action row under
  // the user's thumb. Reserve the final footprint now (same text, padding, border
  // and height, dimmed + disabled) and only swap the color when the probe lands.
  if (supported === null) {
    return (
      <span style={{ position: "relative", display: "inline-flex" }}>
        <button type="button" disabled data-session-display-pending="1"
          aria-label={t("会话显示环境")} title={t("会话显示环境")}
          style={{ width: 24, height: 28, border: "none", background: "none", color: C.muted, cursor: "default", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, opacity: 0.5 }}>
          <Ic size={15} paths={ICONS.monitor} />
        </button>
      </span>
    );
  }
  const mode: "auto" | "sys" | "virtual" = current === "default" ? "auto" : current === "sys" ? "sys" : "virtual";
  const color = mode === "auto" ? "#94a3b8" : mode === "sys" ? "#22c55e" : "#a5b4fc";
  const winLabel = typeof current === "string" && current.startsWith("win:") ? "#" + current.slice(4) : null;
  const label = mode === "auto" ? t("跟随默认") : mode === "sys" ? t("系统桌面") + (desktopDisplay ? " " + desktopDisplay : "") : (winLabel ?? ":" + current);
  // Before a session exists the choice is only staged for creation: say so in the title.
  const pendingHint = !sessionId && current !== "default" ? " · " + t("待应用") : "";
  return (
    <span style={{ position: "relative", display: "inline-flex" }}>
      <button ref={btnRef} type="button" data-session-display="1" data-session-display-mode={mode} onClick={toggle}
        aria-label={t("会话显示环境")} title={t("会话显示环境") + " · " + label + pendingHint}
        onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover, rgba(128,128,128,0.12))"; }}
        onMouseLeave={(e) => { e.currentTarget.style.background = "none"; }}
        style={{ width: 24, height: 28, border: "none", background: "none", borderRadius: 9, color, cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", position: "relative", flexShrink: 0, transition: "background 0.12s" }}>
        <Ic size={15} paths={ICONS.monitor} />
      </button>
      {open ? (
        <>
          <div onClick={() => setOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 1199 }} />
          <div style={{ position: "fixed", left: pos?.left ?? 8, bottom: pos?.bottom ?? 48, zIndex: 1200, width: 232, maxHeight: 320, overflowY: "auto", background: C.panel, border: "1px solid " + C.border, borderRadius: 8, boxShadow: "0 6px 18px rgba(0,0,0,0.18)", padding: 4 }}>
            {(() => {
              const row = (selected: boolean): Record<string, unknown> => ({
                display: "flex", alignItems: "center", gap: 6, width: "100%", textAlign: "left",
                padding: "6px 8px", borderRadius: 6, border: "none",
                background: selected ? C.panel2 : "transparent", color: C.text,
                cursor: "pointer", fontSize: 12,
              });
              return (
                <>
                  <button onClick={() => void choose("default")} disabled={busy} style={row(current === "default")}>
                    <span>{t("跟随默认")}</span>
                    {current === "default" ? <span style={{ marginLeft: "auto", color: C.muted }}>✓</span> : null}
                  </button>
                  {!winMode ? <button onClick={() => void choose("sys")} disabled={busy || !desktopAvailable}
                    title={desktopAvailable ? "" : t("系统桌面不可用")}
                    style={{ ...row(current === "sys"), opacity: desktopAvailable ? 1 : 0.45 }}>
                    <span>{t("系统桌面") + (desktopDisplay ? " " + desktopDisplay : "")}</span>
                    {current === "sys" ? <span style={{ marginLeft: "auto", color: C.muted }}>✓</span> : null}
                  </button> : null}
                  {displays.map((d: any) => {
                    const value = winMode ? (`win:${d.num}` as const) : Number(d.num);
                    const selected = current === value;
                    return (
                      <button key={d.num} onClick={() => void choose(value)} disabled={busy || !d.running}
                        title={d.running ? "" : t("未启动")}
                        style={{ ...row(selected), opacity: d.running ? 1 : 0.45 }}>
                        <span>{(winMode ? "#" + d.num : ":" + d.num) + (d.isDefault ? " · " + t("默认") : d.label ? " · " + d.label : "")}</span>
                        {selected ? <span style={{ marginLeft: "auto", color: C.muted }}>✓</span> : null}
                      </button>
                    );
                  })}
                  <div style={{ height: 1, background: C.border, margin: "3px 4px" }} />
                  <button onClick={() => void createAndChoose()} disabled={busy} style={row(false)}>
                    {busy ? t("处理中…") : t("+ 新建虚拟屏")}
                  </button>
                </>
              );
            })()}
            {err ? <div style={{ fontSize: 10, color: C.bad, padding: "4px 8px" }}>{err}</div> : null}
            <div style={{ fontSize: 9.5, color: C.dim, padding: "4px 8px 2px", lineHeight: 1.45 }}>{!sessionId ? t("新会话创建时生效（首个 bash / pi 子进程）") : t("对之后启动的 bash / MCP 生效；已打开的浏览器不迁移")}</div>
            {delayed ? <div style={{ fontSize: 9.5, color: C.dim, padding: "0 8px 3px", lineHeight: 1.45 }}>{t("子进程/跨重启会话：重启后生效")}</div> : null}
          </div>
        </>
      ) : null}
    </span>
  );
}

function envCard(title: any, info: any, available: boolean, rows: [string, unknown, string?][], extra?: any) {
  const statusColor = available ? C.ok : C.bad;
  return (
    <div style={{ ...card({ marginBottom: 0 }), display: "flex", flexDirection: "column" } as Record<string, unknown>}>
      <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 4 }} title={info.error || ""}>
        <span style={dot(statusColor)} />
        <span style={{ fontSize: 12, fontWeight: 700, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{title}</span>
        <span style={{ ...chip(statusColor, undefined), marginLeft: "auto" }}>{available ? t("可用") : t("不可用")}</span>
      </div>
      {info.error ? <div style={{ fontSize: 10, color: C.warn, marginBottom: 4, lineHeight: 1.4 }}><Ic size={11} paths={ICONS.alert} /> {" "}{info.error}</div> : null}
      {/* Compact two-column key/value grid; long values (notes) take the full row. Nothing is truncated — values wrap. */}
      <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", columnGap: 12, rowGap: 0, alignItems: "baseline" }}>
        {rows.map(([k, v, vColor]) => {
          const text = String(v ?? "—");
          const fullRow = text.length > 24;
          return (
            <div key={k} style={{ display: "flex", alignItems: "baseline", gap: 5, padding: "1px 0", minWidth: 0, ...(fullRow ? { gridColumn: "1 / -1" } : {}) }}>
              <span style={{ fontSize: 10, color: C.dim, flexShrink: 0, width: 58, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{k}</span>
              <span style={{ fontSize: 10.5, color: vColor || C.text, wordBreak: "break-all", lineHeight: 1.35 }}>{text}</span>
            </div>
          );
        })}
      </div>
      {extra ? <div style={{ marginTop: "auto", paddingTop: 5 }}>{extra}</div> : null}
    </div>
  );
}

/* ── toolbar 按钮：系统标准（AppShell topbarRowBtnStyle：flex 居中 + fixed 36×36 + hover 变色） ── */
export function ToolbarButton() {
  const open = usePanelOpen();
  return (
    <button
      title={t("uiEnv.title")}
      onClick={() => setPanelOpen(!open)}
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
      {/* lucide monitor：显示环境——与系统内建线条图标同风格 */}
      <svg width={16} height={16} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2}
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <rect key="r1" width={20} height={14} x={2} y={3} rx={2} />
        <line key="l1" x1={8} y1={21} x2={16} y2={21} />
        <line key="l2" x1={12} y1={17} x2={12} y2={21} />
      </svg>
    </button>
  );
}

export function UiEnvDialog() {
  return <Dialog />;
}
