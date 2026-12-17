/**
 * aiti-app-center · client 入口。
 *
 * 注册跨扩展客户端服务 `aiti-app-center.api`（{ renderAppCenter }）——session-manager
 * 编排器消费后作 DockStack filler 渲染进全折叠空白（docs/aiti-app-center-plan.md §2.3）。
 * 服务是本扩展唯一出口：无 UI 插槽条目、无浮窗、无区块。
 */
import { __setCtx, regSvc } from "./host-shim";
import { createAppCenterApi } from "./app-center";
import { readPinned, writePinned, readHidden, writeHidden } from "./app-registry";
import { registerCommandsService } from "./commands";

export default function register(ctx: Record<string, unknown>): () => void {
  __setCtx(ctx);
  const api = createAppCenterApi(ctx);
  const dispose = regSvc("aiti-app-center.api", api);
  // 应用命令提示查询服务（aiti-ai-input suggest kind="app" 数据源）+ manifest 后台预热
  const disposeCmd = registerCommandsService();
  // The host toolbar's right-click only asks (pi-web:app-center:request):
  // this extension stays the single writer of the pin/hide stores.
  const onRequest = (event: Event) => {
    const detail = (event as CustomEvent<{ action?: "pin" | "unpin" | "hide"; cardId?: string | null; barId?: string }>).detail;
    if (!detail?.action || !detail.barId) return;
    const cardId = api.resolveCardId(detail.barId) ?? detail.cardId ?? (detail.barId.includes(":") ? detail.barId : `builtin:${detail.barId}`);
    if (detail.action === "pin") {
      const current = readPinned();
      if (!current.includes(cardId)) writePinned([...current, cardId]);
    } else if (detail.action === "unpin") {
      writePinned(readPinned().filter((id) => id !== cardId));
    } else {
      const current = readHidden();
      if (!current.includes(cardId)) writeHidden([...current, cardId]);
    }
  };
  window.addEventListener("pi-web:app-center:request", onRequest);
  return () => {
    window.removeEventListener("pi-web:app-center:request", onRequest);
    try { dispose?.(); } catch { /* ignore */ }
    try { disposeCmd?.(); } catch { /* ignore */ }
  };
}
