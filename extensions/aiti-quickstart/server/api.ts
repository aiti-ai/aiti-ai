/**
 * aiti-quickstart — server API（/api/extensions/aiti-quickstart/...，宿主 [...path] 代理）。
 *
 * 工作区获取（v2 Workspace Hub，方案 docs/aiti-quickstart-hub-plan.md）：
 *   POST workspace/clone    {url, dir?, branch?, depth?} → git clone → {ok, root, name, jobId}
 *   GET  workspace/history  → {ok, workspaces: WorkspaceRecord[]}（记录 + ~/workspace 扫描合并）
 *   POST workspace/forget   {id} → 从记录中移除
 *
 * Built-in demo projects (guide step 6):
 *   GET  demo/status        → current state of both demos under Documents/aiti-projects (offline)
 *   POST demo/release       → find-or-release (existing folders reused; only missing ones downloaded)
 *
 * clone 本体与历史存取在 ./clone.ts；本文件只做路由 + body 解析（api() 拦截在 bodyJson
 * 之前不必要——clone body 是小 JSON；对齐 session-manager api() 形状）。
 */
import type { ExtApiCtx } from "./types.ts";
import { handleClone, handleHistory, handleForget, handleRecord } from "./clone.ts";
import { readExamplesConfig, writeExamplesConfig } from "./examples-config.ts";
import { demoErrorStatus, demoErrorMessage, demoStatus, releaseDemos } from "./demo-projects.ts";

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" },
  });
}

export async function api(req: Request, ctx: ExtApiCtx): Promise<Response | null> {
  const [action, sub] = ctx.path;
  // 「试试这样问」动态设置（widget settings 面板读写；方案 docs/aiti-quickstart-examples-dynamic-prompts-plan.md §3.4）
  if (action === "examples" && sub === "config") {
    try {
      if (req.method === "GET") return json({ ok: true, config: readExamplesConfig(ctx.configDir) });
      if (req.method === "PUT") {
        let body: unknown = null;
        try { body = await req.json(); } catch { body = null; }
        return json({ ok: true, config: writeExamplesConfig(ctx.configDir, body) });
      }
    } catch (e) {
      console.error("[aiti-quickstart] examples config failed:", e);
      return json({ ok: false, error: "examples config failed (internal error, see server log)" }, 500);
    }
  }
  if (action === "demo") {
    try {
      if (req.method === "GET" && sub === "status") return json(demoStatus(ctx));
      if (req.method === "POST" && sub === "release") {
        let body: { force?: unknown } | null = null;
        try { body = (await req.json()) as { force?: unknown }; } catch { body = null; }
        const force = Array.isArray(body?.force)
          ? body.force.filter((id): id is string => typeof id === "string")
          : body?.force === true ? ["*"] : [];
        return json(await releaseDemos(ctx, { force }));
      }
      return json({ ok: false, error: "unknown demo action" }, 404);
    } catch (e) {
      console.error("[aiti-quickstart] demo action failed:", e);
      return json({ ok: false, error: demoErrorMessage(e) }, demoErrorStatus(e));
    }
  }
  if (action !== "workspace") return null;
  let body: Record<string, unknown> | null = null;
  if (req.method === "POST" || req.method === "PUT") {
    try { body = (await req.json()) as Record<string, unknown>; } catch { body = null; }
  }
  try {
    if (req.method === "POST" && sub === "clone") return await handleClone(body, ctx);
    if (req.method === "GET" && sub === "history") return await handleHistory(ctx);
    if (req.method === "POST" && sub === "forget") return await handleForget(body, ctx);
    // 客户端补记（local/new；scan/clone 由服务端自身写入）——source 白名单校验在 handleRecord
    if (req.method === "PUT" && sub === "history") return await handleRecord(body, ctx);
    return json({ ok: false, error: "unknown workspace action" }, 404);
  } catch (e) {
    console.error("[aiti-quickstart] workspace action failed:", e);
    return json({ ok: false, error: "workspace action failed (internal error, see server log)" }, 500);
  }
}
