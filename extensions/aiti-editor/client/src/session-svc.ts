/**
 * 统一会话状态服务桥（pi-web.session，方案 docs/pi-web-session-state-and-perf-plan.md §4）。
 *
 * 轻模块（registry.ts / entry.tsx 共享）：**仅在会话 active 时返回 root id**，替代
 * 原先直读 URL `?session=`（未验证 id 会对已删除会话产生幻影请求）。服务缺席
 * （旧宿主）静默降级：getRootSessionId() 恒 null（消费方走墓碑/anon 兜底）。
 */
let SVC_SESSION: { id: string } | null = null;
let installed = false;

function applySessionSnapshot(snap: any): void {
  // canonical id only (plan §4.4): requestedId is the initial ?session= and goes stale after an
  // in-SPA session switch — using it points the editor's file bucket at the previous session.
  SVC_SESSION = snap && snap.phase === "active" && snap.sessionId
    ? { id: String(snap.sessionId) }
    : null;
}

/** 挂载统一会话服务订阅（entry.tsx 调用一次）。 */
export function installSessionService(ctx: Record<string, any>): void {
  if (installed) return;
  installed = true;
  const attach = (): boolean => {
    const svc = ctx.getExtService?.("pi-web.session");
    if (!svc?.subscribe) return false;
    svc.subscribe(applySessionSnapshot);
    return true;
  };
  if (!attach()) {
    ctx.onExtServiceChange?.((key: string, phase: string) => {
      if (key === "pi-web.session" && phase === "up") attach();
    });
  }
}

/** Canonical session id while the service state is active; unresolved/failed → null. */
export function getRootSessionId(): string | null {
  return SVC_SESSION ? SVC_SESSION.id : null;
}
