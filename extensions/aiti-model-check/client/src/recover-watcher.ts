/**
 * aiti-model-check · page-level recover watcher (eager thin-entry part).
 *
 * Keeps the mc:recover -> browser Notification listener alive on every page load
 * without pulling the 90KB panel app into the initial bundle.
 */
import { extSvc, t } from "./host-shim";

// Server-side time-based recover alerts: page-level subscription delivers
// browser notifications (click opens the panel) and a window event for open panels.
export type RecoverAlert = { provider: string; model: string; alertAt: number; limitedSince?: number; limitedMs?: number };

function subscribeRecoverEvents(cb: (frame: any) => void): () => void {
  // Event-bus topics are centralized (mc:recover whitelist); missing bus = no-op.
  const topicsSvc = extSvc<((h: (f: any) => void, types: string[]) => { off: () => void }) | undefined>("aiti-event-bus.subscribe-topics");
  if (!topicsSvc) return () => {};
  const sub = topicsSvc((frame: any) => { if (frame && frame.type === "mc:recover") { try { cb(frame); } catch { /* noop */ } } }, ["mc:recover"]);
  return () => { try { sub.off(); } catch { /* noop */ } };
}

export const fmtRecoverDur = (ms: number) => {
  if (ms == null || ms < 0) return "-";
  const h = ms / 3600000;
  if (h < 48) return (Math.round(h * 10) / 10) + t(" 小时");
  return Math.floor(h / 24) + t(" 天 ") + Math.round(h % 24) + t(" 小时");
};

/** Browser notification per due model (tag dedup); click opens the model-check panel. */
function showRecoverNotifications(alerts: RecoverAlert[]) {
  try {
    if (typeof Notification === "undefined" || Notification.permission !== "granted") return;
    for (const a of alerts || []) {
      const n = new Notification("⏰ " + a.provider + "/" + a.model + t(" 限流预计已恢复"), {
        body: t("记录的预计恢复时间 ") + new Date(a.alertAt).toLocaleString("zh-CN", { hour12: false }) + t(" 已到点")
          + (a.limitedMs ? t("（已持续限流 ") + fmtRecoverDur(a.limitedMs) + ")" : "") + t(" · 打开面板点「测」验证"),
        tag: "mc-recover-" + a.provider + "/" + a.model,
      });
      n.onclick = () => { try { window.focus(); window.__aitiModelCheckOpen?.(); n.close(); } catch { /* noop */ } };
    }
  } catch { /* notifications unavailable (permission/env): silent, panel records remain */ }
}

/** Page-level recover listener (called once from entry register). */
export function initRecoverWatcher(): () => void {
  return subscribeRecoverEvents((frame: any) => {
    const alerts: RecoverAlert[] = Array.isArray(frame.alerts) ? frame.alerts : [];
    showRecoverNotifications(alerts);
    try { window.dispatchEvent(new CustomEvent("aiti-model-check:recover", { detail: frame })); } catch { /* noop */ }
  });
}

/** Request browser notification permission (call from a user gesture). */
export async function askNotifyPermission() {
  try { if (typeof Notification !== "undefined" && Notification.permission === "default") await Notification.requestPermission(); } catch { /* noop */ }
}
