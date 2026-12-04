/**
 * 统一会话状态服务桥（pi-web.session，方案 docs/pi-web-session-state-and-perf-plan.md §4）。
 *
 * 轻模块（不引 React/重 chunk）：ai-speek 薄壳 register 时 install，重 chunk 组件经
 * getRootSessionId() 读取——**仅在会话 active 时返回 root id**，替代原先直读 URL
 * `?session=`（未验证 id 会对已删除会话产生幻影请求/读取）。服务缺席（旧宿主）
 * 静默降级：getRootSessionId() 恒 null（消费方走 props 通道）。
 */
let SVC_SESSION: { id: string } | null = null;
let installed = false;
/** Render-layer subscribers (components use useSyncExternalStore so a snapshot update re-renders
 *  immediately — reading the module variable only at render time left `listId` one render behind
 *  after a session switch, so follow-read resumed the previous session). */
const listeners = new Set<() => void>();

function applySessionSnapshot(snap: any): void {
  // canonical id only: requestedId is the raw ?session= from the initial page load. AppShell keeps
  // publishing that same initial value for the whole page lifetime, so after an in-SPA session
  // switch it points at the previous session — using it would read the wrong transcript (follow-read
  // anchored to another session's entries). The session-state plan §4.4 explicitly forbids using
  // requestedId as a request key.
  const next = snap && snap.phase === "active" && snap.sessionId ? String(snap.sessionId) : null;
  const prev = SVC_SESSION ? SVC_SESSION.id : null;
  SVC_SESSION = next ? { id: next } : null;
  if (next !== prev) {
    for (const cb of [...listeners]) { try { cb(); } catch { /* subscriber errors must not break the loop */ } }
  }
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

/**
 * Canonical session id while the service state is active (message-list / text read key).
 * resolving / none / url-failed → null; consumers must not fall back to reading the URL.
 */
export function getRootSessionId(): string | null {
  return SVC_SESSION ? SVC_SESSION.id : null;
}

/** Subscribe to canonical-id changes (stable reference + unsubscribe return, useSyncExternalStore-compatible). */
export function subscribeRootSession(cb: () => void): () => void {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}
