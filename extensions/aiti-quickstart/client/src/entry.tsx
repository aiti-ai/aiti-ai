/**
 * aiti-quickstart · client 入口。
 *
 * register(ctx):
 *   - newSessionWidgets x4: same-id takeover of the manifest static entries (meta shared
 *     with quickstart-logic WIDGET_METAS, titles via t(); render dispatches per widget);
 *   - workspacePickerActions: acquire-workspace row in the Workspace dropdown;
 *   - dialogs: workspace Hub + built-in demo projects dialog (find-or-release);
 *   - noWorkspaceGuide "fresh": no-workspace first screen (demo card + docs links);
 *   - client service: `aiti-quickstart.open` (opens the Hub for other extensions).
 *   - sidebarFooter / app-center filler removed on 2026-12-07 (deemed useless).
 */
import { __setCtx, regSvc, t } from "./host-shim";
import { WorkspacePickerAcquireEntry, FreshGuidePage, renderWidget, ExamplesSettings } from "./quickstart";
import { WorkspaceHubRoot } from "./workspace-hub";
import { DemoProjectsRoot } from "./demo-projects";
import { WIDGET_METAS, WIDGET_TITLE_KEYS } from "./quickstart-logic";

export default function register(ctx: Record<string, any>): () => void {
  // 必须在任何 JSX 组件渲染前调用（host-shim 模块级持 ctx）
  __setCtx(ctx);

  // 欢迎页 widget：meta 与 manifest 静态条目同源（WIDGET_METAS），注册后同 id 接管。
  // settings 契约（宿主 ⚙ 面板 ✎ 按钮，方案 docs/aiti-quickstart-examples-dynamic-prompts-plan.md
  // §3.2）：examples 自带设置面板（来源模式 + 条数），其余 widget 无 settings 不出现按钮。
  ctx.registerItems?.("newSessionWidgets", WIDGET_METAS.map((m) => ({
    id: m.id,
    render: (props: Record<string, unknown>) => renderWidget(m.id, props ?? {}),
    meta: {
      title: t(WIDGET_TITLE_KEYS[m.id] ?? m.id),
      areas: m.areas,
      defaultArea: m.defaultArea,
      w: m.w,
      h: m.h,
      minH: m.minH,
      priority: m.priority,
    },
    ...(m.id === "examples"
      ? { settings: { render: ({ close }: { close: () => void }) => <ExamplesSettings close={close} /> } }
      : {}),
  })));

  // Workspace 下拉底部动作区「获取工作区…」（静态条目同 id 接管；不设 onClick——
  // 该插槽宿主直接渲染条目组件，点击行为在组件内）
  ctx.registerItems?.("workspacePickerActions", [{ id: "acquire", render: WorkspacePickerAcquireEntry }]);

  // Dialogs: workspace Hub + built-in demo projects (self-drawn portals, float contract on the root).
  ctx.registerItems?.("dialogs", [
    { id: "aiti-quickstart-hub", render: () => <WorkspaceHubRoot /> },
    { id: "aiti-quickstart-demos", render: () => <DemoProjectsRoot /> },
  ]);

  // 宿主 noWorkspaceGuide 插槽（fresh 首屏整页引导——替代「开始使用」装饰占位；
  // 懒物化时序：宿主 ExtSlot 渲染 hasExtRender 条目，session-manager ensureMaterialized 拉起后接管）
  ctx.registerItems?.("noWorkspaceGuide", [{ id: "fresh", render: (props: Record<string, unknown>) => <FreshGuidePage {...(props as any)} /> }]);

  // Cross-extension service: open the workspace Hub (session-manager's split menu consumes it).
  const disposeOpen = regSvc("aiti-quickstart.open", { open: () => { try { window.dispatchEvent(new CustomEvent("aiti-quickstart:open-hub")); } catch { /* ignore */ } } });

  return () => {
    try { disposeOpen?.(); } catch { /* ignore */ }
  };
}
