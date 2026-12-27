/**
 * aiti-drawio-selfhost · client entry.
 *
 * Registers an aiti-editor provider for .drawio files (preview + edit) through the
 * shared injection buffer, so load order relative to aiti-editor does not matter.
 * Idempotent across extension client reloads via a symbol-keyed state slot
 * (no new window.__ globals).
 */
import { whenAitiEditorReady } from "@aiti-ai/ext-shared/aiti-editor-inject";
import { renderDrawioView } from "./drawio-view";
import { EXT_ID, PROVIDER_ID } from "./drawio-proto";

const STATE_KEY = Symbol.for("aiti-drawio-selfhost.state");

interface ExtensionState {
  disposables: Array<() => void>;
}

function stateSlot(): ExtensionState {
  const g = globalThis as unknown as Record<symbol, ExtensionState | undefined>;
  if (!g[STATE_KEY]) g[STATE_KEY] = { disposables: [] };
  return g[STATE_KEY] as ExtensionState;
}

export default function register(ctx: Record<string, any>): void {
  const apiUrl = typeof ctx?.apiUrl === "function" ? (p: string) => (ctx.apiUrl as (x: string) => string)(p) : (p: string) => p;

  whenAitiEditorReady(() => {
    const we = (window as any).__aitiEditor;
    if (!we) return;
    const slot = stateSlot();
    for (const off of slot.disposables) {
      try {
        off();
      } catch {
        /* ignore stale disposer */
      }
    }
    slot.disposables = [];

    let editable = true;
    try {
      const features = ctx?.getFeatures?.() || {};
      if (features["drawio.edit"] === false) editable = false;
    } catch {
      /* feature lookup unavailable -> default on */
    }
    const capabilities: Array<"preview" | "edit"> = editable ? ["preview", "edit"] : ["preview"];

    slot.disposables.push(
      we.registerEditorProvider({
        id: PROVIDER_ID,
        displayName: "draw.io（自托管）",
        sourceExt: EXT_ID,
        selector: { extensions: [".drawio"] },
        priority: "preferred",
        capabilities,
        defaultCapability: "preview",
        about: {
          summary: ".drawio 图表：只读预览 + 可视化编辑（自托管 draw.io 静态版，离线）",
          capabilities: [
            "只读预览（draw.io viewer：分页 / 缩放 / 图层 / 灯箱）",
            "可视化编辑（draw.io 编辑器 embed 模式，图形化拖拽编辑）",
            "保存走 aiti-editor /save（mtime 乐观锁，409 冲突条：覆盖 / 重载 / 取消）",
            "外部修改实时跟随（ed-watch 事件流，关标签页前自动同步）",
            "完全自托管：静态运行时随扩展包携带，运行期零外网请求",
          ],
          limits: [
            "无多人实时协同（draw.io 开源版不含 RT 服务）",
            "保存会把压缩 XML 展开为未压缩 <mxfile>（文件体积可能变大）",
            "单文件保存上限沿用 aiti-editor /save 的 1MB（超出返回 413）",
            "暂不支持另存为（可复制文件后编辑副本）",
            "不支持 .drawio.png / .drawio.svg 内嵌图（走图片查看器）",
          ],
          vendor: "draw.io 33.0.9 static web app (Apache-2.0, self-hosted, pinned + SHA-256)",
          license: "MIT (extension) / Apache-2.0 (draw.io)",
        },
        render: (host: any, c: any) => renderDrawioView(host, c, { apiUrl, editEnabled: editable }),
      }),
    );

    // Raw XML editing via the built-in Text Editor gets XML highlighting.
    try {
      slot.disposables.push(we.registerLanguage({ id: "xml", extensions: ["drawio"] }));
    } catch {
      /* older host without registerLanguage */
    }
  });
}
