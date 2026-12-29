/**
 * service-tunnels 客户端入口（register(ctx)）。
 *
 * 装配：
 *   - toolbar：🌐 globe 按钮（原 AppShell 内建 services 按钮规格）→ 打开 ServicesDialog
 *   - dialogs：ServicesDialog（Ports / Self / Users 三页签，功能与 pi-web core 版一致）
 *   - banners：自暴露无认证红色告警（原 SelfExposeAlert）
 *
 * API 走 /api/extensions/service-tunnels/*（宿主 catch-all 分发，DNS-rebinding
 * 门禁由宿主完成）。文件打开经 aiti_open_file postMessage（宿主 AppShell 监听）。
 */
import { __setCtx, extSvc, openFileInHost, setHostCwd, translate, ensureMaterialized, onExtSvcChange } from "./host-shim";
import { useI18n as useI18nShim } from "./host-shim";
// 库 CATALOG 新域键合并进 I18N（构建期静态；模块副作用——必须先于消费组件求值）
import "./lib-i18n";
import { ST_KEY, ServicesDialog } from "./ServicesDialog";
import { LaunchCard, LAUNCH_KEY } from "./LaunchCard";
import { SelfExposeAlert } from "./SelfExposeAlert";
import { MobileAccessCard } from "./MobileAccessCard";
import { MOBILE_KEY, type MobileLaunch } from "./mobile-logic";
import { UrlExposeDialogHost, openUrlExpose } from "./UrlExposeDialog";
// dock v3（P3 批）：面板显隐收口展示状态机 + 右栏停靠 face
import { usePresent, DockBody, openFloat, closePanel } from "@aiti-ai/ext-shared/ext-float-dock";

// 对话框开关 + 初始页签（工具栏按钮 / 告警条幅共用）；显隐收口展示状态机
let initialTab: "ports" | "self" | "users" = "ports";
/** Deep-link target port (expanded in the ports tab); set by openDialog({ port }). */
let initialPort: number | null = null;
function setDialog(v: boolean, tab: "ports" | "self" | "users" = initialTab) {
  if (v) initialTab = tab;
  if (v) openFloat(ST_KEY); else closePanel(ST_KEY);
}
function openDialog(tab: "ports" | "self" | "users" = "ports", opts?: { port?: number }) {
  // aiti-containers may be lazy: materialize before the dialog reads its port-map/open services.
  void ensureMaterialized("aiti-containers");
  const port = opts && Number.isFinite(Number(opts.port)) ? Math.trunc(Number(opts.port)) : 0;
  if (port > 0) initialPort = port;
  setDialog(true, tab);
  // 已挂载实例（openFloat 幂等不重挂、initialTab 不生效）经事件换页签；未挂载时 initialTab 兜底
  try { window.dispatchEvent(new CustomEvent("piwe-st-switch-tab", { detail: tab })); } catch { /* ignore */ }
  // Expand the deep-link port's row so its expose form is immediately visible.
  if (port > 0) {
    try { window.dispatchEvent(new CustomEvent("piwe-st-expand-port", { detail: port })); } catch { /* ignore */ }
    // First mount races the listener registration (openFloat renders next frame), so repeat
    // once after the panel exists. Without this the assistant row only opened on the second
    // invocation — i.e. never for an operator who just clicked Update.
    setTimeout(() => {
      try { window.dispatchEvent(new CustomEvent("piwe-st-expand-port", { detail: port })); } catch { /* ignore */ }
    }, 400);
  }
}
// 播种默认落位：用户无偏好时 open 直达右栏 tab
try {
  const pk = "pi-web:ext-float:dockpref:v1:" + ST_KEY;
  if (!localStorage.getItem(pk)) localStorage.setItem(pk, "right-panel");
} catch { /* ignore */ }

// 自暴露告警按事件驱动（mount + focus/visibility/online），无需脉冲。

export default function register(ctx: {
  // Host render primitives: typed here so destructured locals stay callable (the other
  // extensions type ctx as Record<string, any>; this file spells the fields out instead).
  h: (...args: any[]) => any;
  useState: <T>(initial: T | (() => T)) => [T, (v: T | ((prev: T) => T)) => void];
  useEffect: (fn: () => unknown, deps?: unknown[]) => void;
  useRef: <T>(v: T) => { current: T };
  useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps?: unknown[]) => T;
  useMemo: <T>(fn: () => T, deps?: unknown[]) => T;
  apiUrl: (p: string) => string;
  // render is optional: declarative (pre-materialization) items register meta only.
  registerItems: (slot: string, items: Array<{ id: string; render?: (props: Record<string, unknown>) => unknown; meta?: Record<string, unknown> }>) => void;
  [key: string]: unknown;
}) {
  // 1) 先把 ctx 交给 shim（react hooks / apiUrl / i18n 委托）
  __setCtx(ctx as Record<string, unknown>);
  const { h, useState, useEffect, useRef } = ctx;

  // （原 usePulse 脉冲已移除：自暴露告警改为事件驱动，不再轮询）

  // 2) 工具栏 globe 按钮（原 AppShell services 内建按钮规格）
  function ToolbarButton() {
    // dock v3：开态高亮跟随展示状态机（浮窗/停靠都算开）
    const st = usePresent(ST_KEY);
    const isOpen = st !== "closed";
    return h("button", {
      type: "button",
      title: "服务端口与隧道（发现 / 公开 / 认证 / 自身公开）",
      "aria-label": "服务端口",
      "aria-haspopup": "dialog",
      "aria-expanded": isOpen,
      onClick: () => (isOpen ? setDialog(false) : openDialog("ports")),
      onMouseEnter: (e) => { if (!isOpen) e.currentTarget.style.color = "var(--text)"; },
      onMouseLeave: (e) => { if (!isOpen) e.currentTarget.style.color = "var(--text-muted)"; },
      style: {
        display: "flex", alignItems: "center", justifyContent: "center",
        width: 36, height: 36, padding: 0,
        background: isOpen ? "var(--bg-selected)" : "none",
        borderTop: "none", borderRight: "1px solid var(--border)",
        color: isOpen ? "var(--text)" : "var(--text-muted)",
        cursor: "pointer", flexShrink: 0, fontSize: 16, lineHeight: 1,
        transition: "color 0.12s",
      },
    },
      h("svg", {
        width: 16, height: 16, viewBox: "0 0 24 24", fill: "none",
        stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round",
      },
        h("circle", { key: "c1", cx: 12, cy: 12, r: 10 }),
        h("line", { key: "l1", x1: 2, y1: 12, x2: 22, y2: 12 }),
        h("path", { key: "p1", d: "M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" }),
      ),
    );
  }

  // 2.5) composerTools entry (control row under the chat input; the mobile "+" sheet renders
  // the same slot). Two-stage: ui.composerTools in index.ts declares the static globe
  // placeholder (zero bundle) → the first click materializes this extension through the
  // staticClickForwarder → the registered item with the same id takes over rendering;
  // meta.onClick is what the forwarder runs after materialization (same behavior as a click).
  function ComposerButton() {
    const st = usePresent(ST_KEY);
    const isOpen = st !== "closed";
    const [hover, setHover] = useState(false);
    const { t } = useI18nShim();
    return h("button", {
      type: "button",
      title: t("st.ports.title"),
      "aria-label": t("st.ports.label"),
      "aria-haspopup": "dialog",
      "aria-expanded": isOpen,
      onClick: () => (isOpen ? setDialog(false) : openDialog("ports")),
      onMouseEnter: () => setHover(true),
      onMouseLeave: () => setHover(false),
      style: {
        display: "inline-flex", alignItems: "center", justifyContent: "center",
        width: 24, height: 28, padding: 0, flexShrink: 0,
        background: isOpen ? "var(--bg-selected)" : hover ? "var(--bg-hover)" : "none",
        border: "none", borderRadius: 9,
        color: isOpen ? "var(--text)" : "var(--text-muted)",
        cursor: "pointer", lineHeight: 1,
        transition: "background 0.12s, color 0.12s",
      },
    },
      h("svg", { width: 15, height: 15, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
        h("circle", { key: "c1", cx: 12, cy: 12, r: 10 }),
        h("line", { key: "l1", x1: 2, y1: 12, x2: 22, y2: 12 }),
        h("path", { key: "p1", d: "M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z" }),
      ),
    );
  }

  // 3) ServicesDialog（dialogs 插槽 = 浮窗 face：仅 floating 渲染）
  // Local dismissal guard (same belt-and-braces as the launch card): closing must hide the
  // window even when the float state machine no-ops (stale store / replaced __piweFloat
  // instance after a hot reload) — otherwise ✕ looks dead with no error anywhere.
  function DialogsSlot() {
    const st = usePresent(ST_KEY);
    const [dismissed, setDismissed] = useState(false);
    const [, bumpContainers] = useState(0);
    useEffect(() => {
      const off = onExtSvcChange((key) => { if (key.startsWith("aiti-containers.")) bumpContainers((v) => v + 1); });
      return () => { try { off?.(); } catch { /* ignore */ } };
    }, []);
    useEffect(() => {
      if (st === "floating") {
        setDismissed(false);
        void ensureMaterialized("aiti-containers");
      }
    }, [st]);
    if (st !== "floating" || dismissed) return null;
    if (st !== "floating" || dismissed) return null;
    return h(ServicesDialog, {
      onClose: () => {
        setDismissed(true);
        try { closePanel(ST_KEY); } catch { /* ignore */ }
      },
      onOpenFile: (filePath: string, fileName?: string) => openFileInHost(filePath, fileName),
      initialTab,
      initialPort,
      openContainer: openContainerPanel,
      containerByPort: containerPortMap(),
    });
  }

  // 3.5) 右栏停靠 face（rightFileDock item "ports" → 复合 id = ST_KEY）：仅 docked:right-panel 渲染
  function TunnelDockFace() {
    const st = usePresent(ST_KEY);
    const [, bumpContainersDock] = useState(0);
    useEffect(() => {
      const off = onExtSvcChange((key) => { if (key.startsWith("aiti-containers.")) bumpContainersDock((v) => v + 1); });
      return () => { try { off?.(); } catch { /* ignore */ } };
    }, []);
    useEffect(() => { if (st === "docked:right-panel") void ensureMaterialized("aiti-containers"); }, [st]);
    if (st !== "docked:right-panel") return null;
    return h(DockBody, {
      itemKey: ST_KEY, zone: "right-panel", title: "服务端口", chrome: "tab",
      zones: ["right-panel"], defaultZone: "right-panel",
    },
      h(ServicesDialog, {
        embedded: true,
        onClose: () => setDialog(false),
        onOpenFile: (filePath: string, fileName?: string) => openFileInHost(filePath, fileName),
        // Deep-link intent from openDialog(): the mount-time prop is the only channel that
        // works on a first open — the piwe-st-switch-tab event is dispatched before this face
        // mounts, so a hardcoded "ports" here landed the first click on the wrong tab (the
        // second click then worked because the already-mounted dialog received the event).
        initialTab,
        initialPort,
        openContainer: openContainerPanel,
        containerByPort: containerPortMap(),
      }));
  }

  // 4) 自暴露无认证告警（宿主挂载点 <ExtSlot name="banners">）
  function BannersSlot() {
    return h(SelfExposeAlert, {
      onOpenServices: () => openDialog("self"),
    });
  }

  // ── 「手机访问」（方案 v2：入口 = 左侧栏底行「扩展」右侧，sidebarFooter slot）──
  // Parametrized launch (sources-and-service plan §3.2): module-level launch
  // snapshot passed through by MobileDialogSlot; the card watches the launch
  // reference so re-launching while open applies the new args.
  let mobileLaunch: MobileLaunch | null = null;
  function openMobile() { openFloat(MOBILE_KEY); }
  function closeMobile() { mobileLaunch = null; closePanel(MOBILE_KEY); }

  /** Client service "service-tunnels.mobile": other extensions open the card
   *  bare or with args ({url} renders that link's QR directly / {query}
   *  appends onto the ready pi-web channel / {title} custom caption).
   *  Empty/invalid args = plain open (self/memory). Consumers must null-check
   *  getExtService (lazy-extension constraint, same as aiti-extman.open). */
  function openMobileWith(opts?: MobileLaunch) {
    mobileLaunch = opts && (opts.url || opts.query || opts.title) ? { url: opts.url, query: opts.query, title: opts.title } : null;
    openFloat(MOBILE_KEY);
  }
  try { (ctx as { registerExtService?: (k: string, impl: unknown) => unknown }).registerExtService?.("service-tunnels.mobile", openMobileWith); } catch (e) { console.warn("[service-tunnels] registerExtService(service-tunnels.mobile) failed", e); }

  /** Deep link into aiti-containers (eager extension, so the service is normally
   *  registered already; a missing service simply does nothing). */
  function openContainerPanel(name: string) {
    try {
      const open = (ctx as { getExtService?: (k: string) => unknown }).getExtService?.("aiti-containers.open") as ((o: { container: string }) => void) | undefined;
      if (typeof open === "function") open({ container: name });
    } catch {
      /* soft dependency absent */
    }
  }

  /** Published port -> container map from aiti-containers (eager extension; the
   *  service returns its last state snapshot synchronously). */
  function containerPortMap(): Record<number, { container: string; image?: string }> {
    try {
      const get = (ctx as { getExtService?: (k: string) => unknown }).getExtService?.("aiti-containers.port-map") as (() => Record<number, { container: string; image?: string }>) | undefined;
      const map = typeof get === "function" ? get() : null;
      return map && typeof map === "object" ? map : {};
    } catch {
      return {};
    }
  }

  /** Client service "service-tunnels.open-dialog": other extensions (e.g. aiti-containers'
   *  port tab) open this panel so the human picks provider/auth themselves.
   *  Consumers must materialize this lazy extension first (ctx.ensureMaterialized). */
  try {
    (ctx as { registerExtService?: (k: string, impl: unknown) => unknown }).registerExtService?.(
      "service-tunnels.open-dialog",
      (tab?: string, opts?: { port?: number }) => openDialog(tab === "self" || tab === "users" ? tab : "ports", opts),
    );
  } catch (e) {
    console.warn("[service-tunnels] registerExtService(service-tunnels.open-dialog) failed", e);
  }

  /** Client service "service-tunnels.open-launch-card": the ONE entry other extensions use
   *  after launching the upgrade assistant — it opens the assistant's own float (port, boot
   *  log, and the shared expose panel), not the Ports tab. */
  try {
    (ctx as { registerExtService?: (k: string, impl: unknown) => unknown }).registerExtService?.(
      "service-tunnels.open-launch-card",
      (_opts?: { port?: number }) => { openFloat(LAUNCH_KEY); },
    );
  } catch (e) {
    console.warn("[service-tunnels] registerExtService(service-tunnels.open-launch-card) failed", e);
  }

  // 底行按钮：样式与宿主内建 模型/技能/设置 同规格（flex:1 + 图标 + 2 字短词），
  // 开态高亮跟随展示状态机；icon 内联 svg（禁 emoji）。
  // Mobile viewports render nothing: already on the phone, the "scan to open" entry is
  // pointless (same 640px breakpoint as the host useIsMobile; the manifest static item
  // is gated by meta.hideOnMobile for the pre-materialization phase).
  function MobileFooterButton() {
    const st = usePresent(MOBILE_KEY);
    const isOpen = st !== "closed";
    const { t } = useI18nShim();
    const [isMobile, setIsMobile] = useState(() => typeof window !== "undefined" && !!window.matchMedia?.("(max-width: 640px)")?.matches);
    useEffect(() => {
      const mq = window.matchMedia?.("(max-width: 640px)");
      if (!mq) return;
      const apply = () => setIsMobile(mq.matches);
      apply();
      if (mq.addEventListener) mq.addEventListener("change", apply);
      else mq.addListener?.(apply);
      return () => { if (mq.removeEventListener) mq.removeEventListener("change", apply); else mq.removeListener?.(apply); };
    }, []);
    if (isMobile) return null;
    return h("button", {
      type: "button",
      onClick: () => (isOpen ? closeMobile() : openMobile()),
      title: t("mobile.footerTitle"),
      "aria-label": t("mobile.footerTitle"),
      style: {
        flex: 1, display: "flex", alignItems: "center", justifyContent: "center", gap: 6,
        height: 32, padding: 0, background: "none", border: "none",
        borderRadius: 9, color: "var(--text-muted)", cursor: "pointer",
        fontSize: 12, transition: "background 0.12s, color 0.12s",
      },
      onMouseEnter: (e) => { e.currentTarget.style.background = "var(--bg-hover)"; e.currentTarget.style.color = "var(--text)"; },
      onMouseLeave: (e) => { e.currentTarget.style.background = "none"; e.currentTarget.style.color = "var(--text-muted)"; },
    },
      h("svg", { width: 14, height: 14, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor", strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": true },
        h("rect", { key: "q1", x: 3, y: 3, width: 6, height: 6, rx: 1 }),
        h("path", { key: "q2", d: "M6 6h.01" }),
        h("rect", { key: "q3", x: 15, y: 3, width: 6, height: 6, rx: 1 }),
        h("path", { key: "q4", d: "M18 6h.01" }),
        h("rect", { key: "q5", x: 3, y: 15, width: 6, height: 6, rx: 1 }),
        h("path", { key: "q6", d: "M6 18h.01" }),
        h("path", { key: "q7", d: "M14 14h.01M17 14h.01M20 14h.01M14 17h.01M17 17h.01M20 17h.01M14 20h.01M17 20h.01M20 20h.01" }),
      ),
      h("span", null, t("mobile.footerLabel")),
    );
  }

  // 简单卡 face（dialogs 插槽 = 浮窗渲染；data-ext-float 属性在卡片根节点）
  function MobileDialogSlot(props?: { currentSession?: { cwd?: string } | null }) {
    // Feed the host cwd snapshot for bot-channels' zero-project name fallback.
    setHostCwd(props?.currentSession?.cwd || null);
    const st = usePresent(MOBILE_KEY);
    if (st !== "floating") return null;
    return h(MobileAccessCard, {
      launch: mobileLaunch,
      onClose: closeMobile,
      onOpenPorts: () => { closeMobile(); openDialog("ports"); },
      onOpenSelf: () => { closeMobile(); openDialog("self"); },
    });
  }

  /** 宿主 i18n 委托（shim useI18n 依赖 ctx 已就绪；底行按钮渲染时 ctx 必已注入）。 */

  // 懒加载 v2 M3批②：声明式条目（无 render）。banner（自暴露告警）物化前不显示——低频安全提示，已记录可接受
  ctx.registerItems("toolbar", [{
    id: "ports",
    meta: {
      label: "i18n:st.ports.label",
      title: "i18n:st.ports.title",
      icon: { svg: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>' },
      onClick: () => openDialog("ports"),
    },
  }]);
  ctx.registerItems("dialogs", [{ id: "ports", render: DialogsSlot }]);
  // The upgrade assistant gets its own surface (float, or the right-panel dock tab after
  // the user picks dock via ⇱): the service card's Update and the updater's launch both
  // land here.
  function LaunchCardSlot() {
    const st = usePresent(LAUNCH_KEY);
    const { t } = useI18nShim();
    // Belt and braces: closePanel drives the float state machine, but the card must disappear
    // even if that call is a no-op in the current host — otherwise "关闭并停止" stops the
    // assistant and leaves a dead window on screen.
    const [dismissed, setDismissed] = useState(false);
    useEffect(() => { if (st === "floating") setDismissed(false); }, [st]);
    // Clear the shared launch snapshot whenever the card is closed by any path (✕, TabBar
    // close, host command) so the next open starts clean instead of showing a stale state.
    const prevStRef = useRef<string | null>(null);
    useEffect(() => {
      const prev = prevStRef.current;
      prevStRef.current = st;
      if (st === "closed" && prev && prev !== "closed") {
        try { extSvc<{ clear?: () => void }>("aiti-updater.launch-state")?.clear?.(); } catch { /* ignore */ }
      }
    }, [st]);
    if (st !== "floating" || dismissed) return null;
    return h(LaunchCard, {
      t,
      onClose: () => {
        setDismissed(true);
        try { closePanel(LAUNCH_KEY); } catch { /* ignore */ }
        // No imperative node removal: the node belongs to React, and detaching it behind
        // React's back makes the next unmount commit throw NotFoundError (removeChild).
        // The dismissed state above already guarantees the card disappears via React.
      },
    });
  }
  ctx.registerItems("dialogs", [{ id: "launch", render: LaunchCardSlot }]);

  // Right-panel dock face for the assistant card: same card embedded in DockBody (tab
  // chrome). Gated on docked:right-panel — the state machine keeps float and dock exclusive.
  function LaunchDockFace() {
    const st = usePresent(LAUNCH_KEY);
    const { t } = useI18nShim();
    if (st !== "docked:right-panel") return null;
    return h(DockBody, {
      itemKey: LAUNCH_KEY,
      zone: "right-panel",
      title: t("up.launch.title"),
      chrome: "tab",
      zones: ["right-panel"],
    }, h(LaunchCard, {
      t,
      embedded: true,
      onClose: () => { try { closePanel(LAUNCH_KEY); } catch { /* ignore */ } },
    }));
  }
  // composerTools: service-ports entry next to the timeline / run-status buttons (the static
  // placeholder hands over to this registration after the first click materializes the client)
  ctx.registerItems("composerTools", [{
    id: "ports-entry",
    render: ComposerButton,
    // meta.label = the short mobile-sheet chip caption (the long label stays the tooltip/menu text)
    meta: { label: "i18n:st.ports.chip", title: "i18n:st.ports.title", onClick: () => openDialog("ports") },
  }]);
  ctx.registerItems("dialogs", [{ id: "mobile-face", render: MobileDialogSlot }]);
  // URL expose dialog + msg-url-action topic provider: aiti-msg-smart's link confirmation
  // panel renders our expose button for local links; everything after the click (dialog,
  // form, presets, results) lives in this extension.
  function UrlExposeDialogSlot() {
    return h(UrlExposeDialogHost, {
      onOpenSelf: () => openDialog("self"),
      onOpenUsers: () => openDialog("users"),
    });
  }
  ctx.registerItems("dialogs", [{ id: "url-expose", render: UrlExposeDialogSlot }]);
  try {
    (ctx as { registerTopicItem?: (topic: string, item: unknown) => unknown }).registerTopicItem?.(
      "msg-url-action",
      {
        id: "service-tunnels-expose",
        label: translate("st.urlExpose.action"),
        title: translate("st.urlExpose.title"),
        icon: { svg: '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>' },
        order: 20,
        // Only local links offered by the generic link analysis; the scheme is re-checked here.
        match: (url: string, info?: { local?: boolean } | null) =>
          !!info?.local && /^https?:\/\//i.test(String(url || "")),
        onClick: (url: string) => { openUrlExpose(url); },
      },
    );
  } catch (e) {
    console.warn("[service-tunnels] registerTopicItem(msg-url-action) failed", e);
  }
  // 「手机访问」底行按钮（sidebarFooter slot = 底行最右端，「扩展」之后；extman 同款范式）
  ctx.registerItems?.("sidebarFooter", [{ id: "service-tunnels-mobile", render: MobileFooterButton, meta: { label: "i18n:mobile.footerLabel", title: "i18n:mobile.footerTitle", icon: "icons/qr-code.svg", onClick: () => openMobile() } }]);
  // aiti-float dock v3: right-panel tabs for Service ports and the upgrade assistant
  ctx.registerItems("rightFileDock", [
    { id: "ports", render: TunnelDockFace, meta: { title: "i18n:st.ports.label" } },
    { id: "launch-card", render: LaunchDockFace, meta: { title: "i18n:up.launch.title" } },
  ]);
  ctx.registerItems("banners", [{ id: "self-expose-alert", render: BannersSlot }]);
}
