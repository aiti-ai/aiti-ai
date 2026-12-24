/**
 * aiti-editor · client 入口（JSX + TypeScript + vite 构建）。
 *
 * register(ctx)：
 *   1) 装配编辑器注册表单例（window.__aitiEditor：providers/languages/services/
 *      actions、编辑缓存、session 墓碑制、confirmClose 阻止机制）
 *   2) fileViewer slot 接管组件（EditorApp，Monaco/Markdown/二进制查看器）
 *
 * 构建：node tools/build-client.mjs   （或 npm run build:client）
 * 部署：node tools/deploy.mjs         （自动先构建再拷贝）
 */
import { __setCtx } from "./host-shim.ts";
import { setCtx } from "./env";
import { installSessionService } from "./session-svc";
import { setupRegistry, canTakeover } from "./registry";
import { initOpenWithContextMenu } from "./openwith-menu";
import { EditorApp } from "./editor-app";
import { ImageFloatFace, ImageDockRightFace, openImagePreview } from "./image-float";
import { loadMonaco } from "./monaco-setup";
import {
  syncFileDockFaces, INSTANCES_EVENT,
  hasFileFace, openFileFace, dockFile, closeFileFace,
} from "./file-dock";

export default function register(ctx: Record<string, any>) {
  // 重要：必须在任何 JSX 组件渲染前调用（host-shim 模块级持 ctx）
  __setCtx(ctx);
  setCtx(ctx);
  // 统一会话状态服务订阅（pi-web.session）：session 墓碑只在 active 时取 canonical id。
  installSessionService(ctx);

  // 编辑器注册表 + 内置语言/provider/service 注册（幂等：window.__aitiEditor 单例已存在则只补 session 部分）
  setupRegistry(ctx);

  // FileExplorer 右键「打开方式」（M0 位置 C）：document 级监听，仅多编辑器候选文件拦截
  // Right-panel header menu: delegates to the host-visible editor's own
  // close actions (dirty confirmation included). Missing API -> false.
  try {
    ctx.registerExtService?.("aiti-editor.panel-actions", {
      close: (action: string, path: string): Promise<boolean> =>
        (window as any).__aitiEditor?.closeVisible?.(action, path) ?? Promise.resolve(false),
      support: (action: string, path: string): boolean =>
        Boolean((window as any).__aitiEditor?.closeSupport?.(action, path)),
    });
  } catch { /* older hosts have no client service registry */ }

  // Cross-extension image preview (consumers read it via getExtService instead of
  // window probing): same openImagePreview the host bridge (editor-image-preview.ts) calls.
  try {
    ctx.registerExtService?.("aiti-editor.image-preview", {
      open: (src: string, options?: { alt?: string }): boolean => openImagePreview(src, options),
    });
  } catch { /* older hosts have no client service registry */ }

  initOpenWithContextMenu();

  ctx.registerItems?.("fileViewer", [{
    id: "aiti-editor",
    render: (props: Record<string, any>) => <EditorApp {...props} />,
    meta: {
      label: "Editor",
      title: "aiti-editor: text file editor (Monaco)",
      match: (filePath: string, opts: any) => (opts && opts.kind === "folder") ? false : canTakeover(filePath),
    },
  }]);

  // 图片预览（dialogs 浮层 + rightFileDock 右栏停靠两面；宿主入口经 __aitiEditor.openImagePreview
  // 调用）——消息/输入框/markdown 图片（无磁盘路径）统一由本扩展承载，宿主无图片预览容器。
  // 默认浮窗；浮窗面板声明 data-ext-float-dock → aiti-float 注入 ⇱ 停靠右栏（audit-fix §9.1）。
  ctx.registerItems?.("dialogs", [{
    id: "image-preview",
    render: () => <ImageFloatFace />,
    meta: { label: "i18n:it.image-preview.label", title: "aiti-editor: image preview overlay" },
  }]);
  ctx.registerItems?.("rightFileDock", [{
    id: "image-preview",
    render: () => <ImageDockRightFace />,
    meta: { title: "i18n:it.image-preview.title" },
  }]);

  // 文件 dock faces（右栏 dock tab / 左栏区块 / 浮窗；方案 docs/file-dock-face-plan.md）：
  // 实例变化（⇱ 停靠 / 关闭 / 跨 tab storage）→ 事件驱动重注册（零轮询）。
  try {
    const resync = () => { try { syncFileDockFaces(ctx); } catch { /* noop */ } };
    resync();
    window.addEventListener(INSTANCES_EVENT, resync);
    window.addEventListener("storage", resync);
  } catch { /* noop */ }

  // 宿主消费的 face API（挂 __aitiEditor 单例上——宿主 AppShell/TabBar 经 window 可选调用，
  // 扩展缺席/未挂载时全部降级）。register 幂等路径（单例已存在）同样覆盖。
  try {
    const we = window as any;
    if (we.__aitiEditor) Object.assign(we.__aitiEditor, { hasFileFace, openFileFace, dockFile, closeFileFace, openImagePreview });
  } catch { /* noop */ }

  // 就绪广播（开页方案 §1 F5）：本扩展物化完成。消费方（aiti-git-review 的 👁 动作晚注册）
  // 监听它挂接开放点，替代「消费方 ensureMaterialized 反向拉起」——后者会把 editor 连同
  // monaco 预热在审查场景里提前拽起。register 幂等路径（__aitiEditor 已存在）同样广播。
  try { window.dispatchEvent(new CustomEvent("aiti-editor:ready")); } catch { /* noop */ }

  warmMonacoWhenQuiet();
}

// ── Monaco warm-up (boot-safe, 2026-12-10 regression fix) ────────────────────
// The "Loading editor…" spinner waits for the whole AMD chain: loader → editor.main
// → 16 chunks, ~4.5MB decoded / ~1.2MB gzipped. Cold, that is seconds on a remote
// link and can also collide with the boot main-thread storm (27MB of JS parsing),
// which users see as "the first editor open takes ages". Warm the chain in the first
// quiet idle window after the user starts interacting; the later open is parse-only.
//
// Why this is boot-safe (the 2026-12-06 boot-perf round deleted the old warm-up):
// LCP candidates before the first input are the boot red line, so this function
//   · never starts before the `load` event and never before the first user input
//     (pointerdown/keydown/wheel), falling back to 6s for untouched sessions;
//   · re-arms a 500ms quiet window on every input, capped at 4s so it still lands;
//   · bails out on Data Saver / 2G links and yields the connection pool to media.
// loadMonaco is idempotent (module-level promise + loader handshake + shared
// window.monaco with aiti-git-review), so racing a real open does not double-fetch;
// a tab that already used the editor (sessionStorage marker) only needs 250ms.
const WARM_QUIET_MS = 500;
const WARM_MAX_DEFER_MS = 4000;
const WARM_FALLBACK_MS = 6000;
const WARM_ACTIVITY_EVENTS = ["pointerdown", "keydown", "wheel", "touchstart"] as const;

function warmMonacoWhenQuiet(): void {
  try {
    const conn = (navigator as unknown as { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    if (conn?.saveData || /(^|-)2g$/.test(String(conn?.effectiveType ?? ""))) return;

    let done = false;
    let armed = false;
    let quietTimer: ReturnType<typeof setTimeout> | undefined;
    let maxDeferTimer: ReturnType<typeof setTimeout> | undefined;
    let fallbackTimer: ReturnType<typeof setTimeout> | undefined;
    let alreadyOpened = false;
    try { alreadyOpened = sessionStorage.getItem("aiti-editor:opened") === "1"; } catch { /* noop */ }

    const cleanup = () => {
      clearTimeout(quietTimer);
      clearTimeout(maxDeferTimer);
      clearTimeout(fallbackTimer);
      for (const ev of WARM_ACTIVITY_EVENTS) window.removeEventListener(ev, onActivity, true);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("load", start);
    };

    const run = () => {
      if (done) return;
      if (document.visibilityState !== "visible") return; // visibilitychange re-arms again
      if (document.querySelector("video[src], audio[src]")) { done = true; cleanup(); return; }
      done = true;
      cleanup();
      loadMonaco().catch(() => { /* best effort: the open path keeps its own backoff retry */ });
    };

    const idle = () => {
      if (done) return;
      const ric = (window as unknown as { requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => void }).requestIdleCallback;
      if (typeof ric === "function") ric(run, { timeout: 2500 });
      else setTimeout(run, 1000);
    };

    /** The user has interacted (LCP is finalized) → hand over to the quiet + idle window. */
    function arm(): void {
      if (done || armed) return;
      armed = true;
      maxDeferTimer = setTimeout(idle, WARM_MAX_DEFER_MS);
      quietTimer = setTimeout(idle, alreadyOpened ? 250 : WARM_QUIET_MS);
    }

    function onActivity(): void {
      if (done) return;
      if (!armed) { arm(); return; }
      clearTimeout(quietTimer);
      quietTimer = setTimeout(idle, alreadyOpened ? 250 : WARM_QUIET_MS);
    }

    function onVisibility(): void {
      if (done) return;
      if (document.visibilityState === "visible") onActivity();
      else clearTimeout(quietTimer);
    }

    function start(): void {
      if (done) return;
      if (document.visibilityState !== "visible") return; // onVisibility takes over
      document.addEventListener("visibilitychange", onVisibility);
      for (const ev of WARM_ACTIVITY_EVENTS) window.addEventListener(ev, onActivity, { capture: true, passive: true });
      // The extension materializes late (host idle prefetch → could be seconds into the
      // session), so the first interaction is often already behind us. userActivation
      // is the durable “LCP is already finalized” signal — arm right away in that case.
      const activation = (navigator as unknown as { userActivation?: { hasBeenActive?: boolean } }).userActivation;
      if (activation?.hasBeenActive) { arm(); return; }
      // Untouched sessions: LCP is certainly settled after 6s — warm then anyway so a
      // page that sits idle and only later opens a file is also near-instant.
      fallbackTimer = setTimeout(arm, WARM_FALLBACK_MS);
    }

    if (document.readyState === "complete") start();
    else window.addEventListener("load", start, { once: true });
  } catch { /* pure optimization — never block registration */ }
}
