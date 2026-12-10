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
}
// [boot-perf 2026-12] The proactive Monaco idle warm-up was removed: boot-window
// prefetch competed with first-paint work. Monaco now loads on the first file open
// via loadMonaco (idempotent: module-level promise + loader handshake + shared
// window.monaco instance with aiti-git-review, backoff retry built in). The
// editor-app still writes the "aiti-editor:opened" sessionStorage marker; it is
// kept for diagnostics and any future warm-up reintroduction.
