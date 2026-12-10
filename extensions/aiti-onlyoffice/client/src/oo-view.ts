/**
 * aiti-onlyoffice · 视图（provider.render 挂载回调，纯 DOM 无 JSX）。
 *
 * Data flow (§2.4): GET /status (decides editor vs setup panel) → GET /config (JWT signature)
 * → load DS api.js dynamically → DocsAPI.DocEditor iframe. Saving is handled inside DS, which
 * writes straight to the server through callbackUrl.
 *
 * Degraded branch (container one-click plan): when DocumentServer is unreachable or the feature is
 * off, the view renders `setup-panel.ts` (explanation + one-click container start + manual command
 * + check again); once ready it re-enters the editor in place, with no page reload.
 */
import { apiUrl } from "./host";
import { buildOnlyofficeSetupPanel, type OnlyofficeStatus } from "./setup-panel";

/** 加载占位 */
function loadingPane(text: string): HTMLElement {
  const el = document.createElement("div");
  el.style.cssText = "position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;color:var(--text-muted,#888);font-size:13px;background:var(--bg,#fff);z-index:5;";
  const spinner = document.createElement("div");
  spinner.style.cssText = "width:22px;height:22px;border-radius:50%;border:2.5px solid var(--border,#e0e0e0);border-top-color:var(--primary,#6366f1);animation:aiti-oo-spin 0.8s linear infinite;";
  const label = document.createElement("div");
  label.textContent = text;
  el.append(spinner, label);
  if (!document.getElementById("aiti-oo-spin-style")) {
    const style = document.createElement("style");
    style.id = "aiti-oo-spin-style";
    style.textContent = "@keyframes aiti-oo-spin{to{transform:rotate(360deg)}}";
    document.head.appendChild(style);
  }
  return el;
}

/**
 * DS api.js（<dsPublicUrl>/web-apps/apps/api/documents/api.js → 全局 DocsAPI）。
 * 必须走 <script src> 真实全局执行：api.js 顶层声明依赖全局作用域（loadVendorGlobal
 * 的 new Function 包装会把顶层声明困在函数作用域内，window.DocsAPI 永不挂载）。
 * api.js 非 UMD（无 define 检测），不受页面 Monaco AMD loader 影响。
 */
function loadDocsApi(dsPublicUrl: string): Promise<any> {
  const w = window as any;
  if (w.DocsAPI) return Promise.resolve(w.DocsAPI);
  return new Promise((resolve, reject) => {
    const el = document.createElement("script");
    el.src = dsPublicUrl.replace(/\/$/, "") + "/web-apps/apps/api/documents/api.js";
    el.async = true;
    el.onload = () => {
      if (w.DocsAPI) resolve(w.DocsAPI);
      else reject(new Error("api.js 已加载但 DocsAPI 未挂载（DS 版本异常？）"));
    };
    el.onerror = () => reject(new Error("api.js 加载失败: " + el.src));
    document.head.appendChild(el);
  });
}

/**
 * OnlyOffice DocEditor 视图。
 * 返回 { el, dispose }（provider.render 契约）。
 */
export function renderOnlyofficeView(host: any, ctx: { filePath: string; cwd?: string }): { el: HTMLElement; dispose(): void } {
  const el = document.createElement("div");
  el.style.cssText = "display:flex;flex-direction:column;height:100%;overflow:hidden;background:var(--bg,#fff);position:relative;";
  const viewport = document.createElement("div");
  viewport.style.cssText = "flex:1;min-height:0;position:relative;overflow:hidden;";
  el.appendChild(viewport);

  let dead = false;
  let editor: any = null;

  const clear = () => {
    viewport.querySelectorAll("iframe").forEach((f) => f.remove());
    viewport.innerHTML = "";
  };

  const errorPane = (title: string, detail: string): HTMLElement => {
    const box = document.createElement("div");
    box.style.cssText = "position:absolute;inset:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:10px;color:var(--danger,#f87171);font-size:13px;padding:16px;text-align:center;";
    const t1 = document.createElement("div");
    t1.textContent = title;
    const t2 = document.createElement("div");
    t2.style.cssText = "color:var(--text-dim,#888);font-size:12px;word-break:break-all;max-width:80%;";
    t2.textContent = detail;
    const hint = document.createElement("div");
    hint.style.cssText = "color:var(--text-dim,#888);font-size:12px;";
    hint.textContent = "可用工具条「▦ 打开方式」切换其他编辑器";
    const retry = document.createElement("button");
    retry.type = "button";
    retry.textContent = "重试";
    retry.style.cssText = "padding:5px 14px;font-size:12px;font-weight:600;border:1px solid var(--border,#d0d0d0);border-radius:8px;background:var(--bg,#fff);cursor:pointer;font-family:inherit;color:var(--text,#1a1a1a);";
    retry.onclick = () => void boot(true);
    box.append(t1, t2, hint, retry);
    return box;
  };

  /** Fetch /status and mount either the editor or the setup panel. */
  const boot = async (refresh: boolean) => {
    if (dead) return;
    try {
      editor?.destroyEditor?.();
    } catch {
      /* ignore */
    }
    editor = null;
    clear();
    viewport.appendChild(loadingPane(refresh ? "重新检测 DocumentServer…" : "连接 OnlyOffice DocumentServer…"));

    let status: OnlyofficeStatus | null = null;
    try {
      status = await fetch(apiUrl("/api/extensions/aiti-onlyoffice/status" + (refresh ? "?refresh=1" : "")), { cache: "no-store" }).then((r) => r.json());
    } catch {
      status = null;
    }
    if (dead) return;

    if (!status || status.ok === false || !status.enabled || !status.available) {
      clear();
      viewport.appendChild(
        buildOnlyofficeSetupPanel({
          status: status || { ok: true, enabled: true, available: false, message: "状态接口不可达" },
          onRetry: () => void boot(true),
          onReady: () => void boot(true),
        }),
      );
      return;
    }

    // api.js is loaded from the browser-side DS address
    (window as any).__aitiOnlyofficeDsPublicUrl = status.publicUrl || status.dsUrl || "";
    try {
      // POST: filePath/cwd are absolute paths — they travel in the JSON body, never in a URL
      // (access logs record URLs). The GET query form stays for the compatibility window.
      const d = await fetch(apiUrl("/api/extensions/aiti-onlyoffice/config"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ filePath: ctx.filePath, ...(ctx.cwd ? { cwd: ctx.cwd } : {}) }),
        cache: "no-store",
      }).then((r) => r.json());
      if (dead) return;
      if (!d?.ok) throw new Error(d?.error || "config 获取失败");
      const DocsAPI = await loadDocsApi((window as any).__aitiOnlyofficeDsPublicUrl || new URL(apiUrl("/"), location.href).origin || "");
      if (dead) return;
      clear();
      // DS DocEditor needs a placeholder div (its content is replaced by the iframe by id) — new on every mount
      const placeholder = document.createElement("div");
      placeholder.id = "aiti-oo-editor-" + Math.random().toString(36).slice(2, 8);
      placeholder.style.cssText = "position:absolute;inset:0;";
      viewport.appendChild(placeholder);
      editor = new DocsAPI.DocEditor(placeholder.id, {
        ...d.config,
        width: "100%",
        height: "100%",
        events: {
          onDocumentReady: () => { /* DS manages saving and the dirty flag internally */ },
          onError: (e: any) => console.warn("[aiti-onlyoffice] DS 事件:", e),
        },
      });
    } catch (e) {
      if (dead) return;
      clear();
      viewport.appendChild(errorPane("OnlyOffice 打开失败", String((e && e.message) || e)));
    }
  };

  void boot(false);

  return {
    el,
    dispose() {
      dead = true;
      try {
        editor?.destroyEditor?.();
      } catch {
        /* ignore */
      }
      editor = null;
    },
  };
}
