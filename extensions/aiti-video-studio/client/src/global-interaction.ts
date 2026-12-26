/**
 * global-interaction — always-mounted floating confirm/choose/input card.
 *
 * The client entry runs as soon as the extension is loaded, while the pages panel is
 * lazy (only mounted after the user opens it). A `user-confirm` step can wait for a
 * human at any time, so this module builds the card with plain DOM (no React root) and
 * subscribes to the event bus directly. It is rendered in the pi-web host page, never
 * inside the recorded target page.
 */
import { apiUrl, extSvc, getHostCtx } from "./host-shim";
import { translateUiText } from "./ui-i18n";

const API = "/api/extensions/aiti-video-studio";
const TOPIC = "aiti-video-studio:jobs";

interface PendingInteraction {
  projectId: string;
  runId?: string;
  mode?: string;
  id: string;
  kind: "confirm" | "choose" | "input";
  prompt: string;
  detail?: string;
  options?: string[];
  timeoutSec?: number;
  onTimeout?: string;
  onCancel?: string;
  askedAt?: number;
}

const pending = new Map<string, PendingInteraction>();
let root: HTMLDivElement | null = null;
let rootProject = "";
let countdownTimer: ReturnType<typeof setInterval> | null = null;

function clearRoot(): void {
  if (countdownTimer) { clearInterval(countdownTimer); countdownTimer = null; }
  root?.remove();
  root = null;
  rootProject = "";
}

function nextPending(): PendingInteraction | null {
  const first = pending.values().next();
  return first.done ? null : first.value;
}

async function answer(projectId: string, approved: boolean, value?: unknown): Promise<void> {
  try {
    const res = await fetch(apiUrl(`${API}/interaction-answer`), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ project: projectId, approved, ...(value !== undefined ? { value } : {}) }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => null) as { error?: string } | null;
      throw new Error(body?.error || `HTTP ${res.status}`);
    }
    pending.delete(projectId);
    clearRoot();
    render();
  } catch (e) {
    const err = root?.querySelector<HTMLElement>("[data-demo-int-error]");
    if (err) err.textContent = `${translateUiText("提交失败")}：${String((e as Error)?.message || e)}`;
  }
}

function button(text: string, primary: boolean, onClick: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.textContent = text;
  b.style.cssText = [
    "padding:7px 16px", "border-radius:9px", "font-size:13px", "cursor:pointer",
    primary ? "border:none;background:var(--primary,#4f46e5);color:#fff;font-weight:600" : "border:1px solid var(--border);background:var(--bg);color:var(--text)",
  ].join(";");
  b.addEventListener("click", onClick);
  return b;
}

function render(): void {
  if (root) return;
  const item = nextPending();
  if (!item) return;
  const host = document.body;
  root = document.createElement("div");
  root.setAttribute("data-aiti-video-interaction", "1");
  root.style.cssText = "position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.38);display:flex;align-items:center;justify-content:center;padding:20px;font-family:system-ui,-apple-system,'Noto Sans CJK SC',sans-serif;";

  const card = document.createElement("div");
  card.style.cssText = "width:460px;max-width:94vw;background:var(--bg,#fff);color:var(--text,#111);border:1px solid var(--border);border-radius:16px;box-shadow:0 24px 80px rgba(0,0,0,.35);padding:18px 20px;display:flex;flex-direction:column;gap:10px;";

  const head = document.createElement("div");
  head.style.cssText = "display:flex;align-items:center;gap:8px;font-size:12px;color:var(--text-muted);";
  head.innerHTML = `<span style="font-size:16px">⏸</span><strong style="font-size:13px;color:var(--text)">${translateUiText("演示需要你确认")}</strong><span style="flex:1"></span><span style="font-family:ui-monospace,monospace;font-size:11px">${item.projectId}${item.runId ? " · " + item.runId : ""}</span>`;
  card.appendChild(head);

  const prompt = document.createElement("div");
  prompt.style.cssText = "font-size:15px;line-height:1.55;font-weight:600;white-space:pre-wrap;";
  prompt.textContent = item.prompt;
  card.appendChild(prompt);

  if (item.detail) {
    const detail = document.createElement("div");
    detail.style.cssText = "font-size:12px;line-height:1.55;color:var(--text-muted);white-space:pre-wrap;";
    detail.textContent = item.detail;
    card.appendChild(detail);
  }

  const err = document.createElement("div");
  err.setAttribute("data-demo-int-error", "1");
  err.style.cssText = "font-size:11px;color:#dc2626;min-height:1px;";

  let value: unknown = undefined;
  const chooseButtons: HTMLButtonElement[] = [];

  if (item.kind === "input") {
    const wrap = document.createElement("div");
    const label = document.createElement("div");
    label.style.cssText = "font-size:11px;color:var(--text-muted);margin-bottom:4px;";
    label.textContent = translateUiText("输入内容");
    const inputEl = document.createElement("input");
    inputEl.type = "text";
    inputEl.placeholder = item.detail || translateUiText("输入后回车提交");
    inputEl.style.cssText = "width:100%;box-sizing:border-box;padding:8px 10px;border-radius:9px;border:1px solid var(--border);background:var(--bg);color:var(--text);font-size:13px;";
    inputEl.addEventListener("input", () => { value = inputEl.value; });
    inputEl.addEventListener("keydown", (e) => { if (e.key === "Enter") void answer(item.projectId, true, value); });
    wrap.appendChild(label);
    wrap.appendChild(inputEl);
    card.appendChild(wrap);
    setTimeout(() => inputEl.focus(), 60);
  } else if (item.kind === "choose") {
    const list = document.createElement("div");
    list.style.cssText = "display:flex;flex-direction:column;gap:6px;";
    for (const opt of item.options || []) {
      const b = button(opt, false, () => {
        for (const other of chooseButtons) other.disabled = true;
        void answer(item.projectId, true, opt);
      });
      b.style.textAlign = "left";
      b.style.justifyContent = "flex-start";
      chooseButtons.push(b);
      list.appendChild(b);
    }
    card.appendChild(list);
  }

  if (item.timeoutSec && item.timeoutSec > 0) {
    const countdown = document.createElement("div");
    countdown.style.cssText = "font-size:11px;color:var(--text-muted);";
    const deadline = Date.now() + item.timeoutSec * 1000;
    const tick = () => {
      const left = Math.max(0, Math.round((deadline - Date.now()) / 1000));
      if (left > 0) {
        countdown.textContent = `${translateUiText("等待确认：剩余")} ${left}s${item.onTimeout === "continue" ? translateUiText("（超时自动继续）") : translateUiText("（超时中止）")}`;
      } else {
        countdown.textContent = `${translateUiText("已超时：")}${item.onTimeout === "continue" ? translateUiText("自动继续中…") : translateUiText("即将中止…")}`;
      }
    };
    tick();
    countdownTimer = setInterval(tick, 1000);
    card.appendChild(countdown);
  }

  card.appendChild(err);
  const footer = document.createElement("div");
  footer.style.cssText = "display:flex;gap:8px;justify-content:flex-end;align-items:center;";
  const queueHint = document.createElement("span");
  queueHint.style.cssText = "font-size:11px;color:var(--text-muted);margin-right:auto;";
  if (pending.size > 1) queueHint.textContent = `${translateUiText("还有")} ${pending.size - 1} ${translateUiText("个待确认")}`;
  footer.appendChild(queueHint);
  footer.appendChild(button(translateUiText("取消"), false, () => { clearRoot(); void answer(item.projectId, false); }));
  if (item.kind !== "choose") footer.appendChild(button(item.kind === "input" ? translateUiText("提交") : translateUiText("继续"), true, () => {
    if (item.kind === "input") {
      const inputEl = root?.querySelector<HTMLInputElement>("input");
      value = inputEl?.value ?? value;
    }
    void answer(item.projectId, true, value);
  }));
  card.appendChild(footer);

  root.appendChild(card);
  root.addEventListener("mousedown", (e) => { if (e.target === root) { /* click mask = no-op (avoid accidental cancel) */ } });
  host.appendChild(root);
  rootProject = item.projectId;

  // best-effort desktop notification (never auto-request permission)
  try {
    if (typeof Notification !== "undefined" && Notification.permission === "granted") {
      const n = new Notification(translateUiText("演示需要你确认"), { body: item.prompt, tag: `aiti-video-${item.projectId}` });
      n.onclick = () => { window.focus(); n.close(); };
    }
  } catch { /* notifications unavailable */ }
}

function upsert(data: PendingInteraction): void {
  if (!data || !data.projectId || !data.id) return;
  pending.set(data.projectId, data);
  render();
}

function resolve(projectId?: string): void {
  if (projectId) pending.delete(projectId);
  if (root && (!projectId || rootProject === projectId || !nextPending())) {
    clearRoot();
  }
  render();
}

/** Install the global overlay + event/pending subscriptions. Safe to call once per client load. */
export function installGlobalInteraction(): void {
  const ctx = getHostCtx();
  if (!ctx) return;
  let attached = false;
  const dbg = ((globalThis as any).__aitiDemoInteractionDebug = { attempts: 0, attached: false, error: null as string | null, extSvc: false, windowBus: false, frames: 0, pendingSeen: 0, subscribed: false });
  const attach = (): boolean => {
    if (attached) return true;
    dbg.attempts++;
    const direct = extSvc<((h: (f: any) => void, types: string[]) => { off: () => void }) | undefined>("aiti-event-bus.subscribe-topics");
    const fallback = (globalThis as any).__piEventBus?.subscribeTopics as any;
    const svc = fallback || direct; // window singleton is the proven broker; prefer it
    if (typeof svc !== "function") { dbg.error = "service not ready"; return false; }
    dbg.extSvc = typeof direct === "function";
    dbg.windowBus = typeof fallback === "function";
    const handler = (f: any) => {
        dbg.frames++;
        if (!f || f.kind !== "job") return;
        if (f.pending === "interaction") dbg.pendingSeen++;
        if (f.pending === "interaction" && f.projectId && f.id) {
          const ik = f.interactionKind || f.kind;
          upsert({
            projectId: String(f.projectId), runId: f.runId ? String(f.runId) : undefined, mode: f.mode ? String(f.mode) : undefined,
            id: String(f.id), kind: (["confirm", "choose", "input"].includes(String(ik)) ? ik : "confirm") as PendingInteraction["kind"],
            prompt: String(f.prompt || ""), detail: f.detail ? String(f.detail) : undefined,
            options: Array.isArray(f.options) ? f.options.map(String) : undefined,
            timeoutSec: Number(f.timeoutSec) || 0, onTimeout: f.onTimeout ? String(f.onTimeout) : undefined, onCancel: f.onCancel ? String(f.onCancel) : undefined,
            askedAt: Date.now(),
          });
        } else if (f.resolved === "interaction") {
          resolve(f.projectId ? String(f.projectId) : undefined);
        } else if (f.projectId && (f.state === "done" || f.state === "error")) {
          resolve(String(f.projectId));
        }
      };
    try {
      svc(handler, [TOPIC]);
      dbg.subscribed = true;
    } catch (e) {
      dbg.error = String((e as Error)?.message || e);
      return false;
    }
    attached = true;
    dbg.attached = true;
    dbg.error = null;
    return true;
  };
  const onLocale = () => { if (root) { root.remove(); root = null; render(); } };
  window.addEventListener("pi-web:locale-changed", onLocale);
  // In-flight + 3s TTL merge: boot (direct call + service-up callback + bounded retries
  // + focus) used to fire this several times per load window for the same answer
  // (3 GETs measured on one page load). Retry/focus passes inside the window now reuse
  // the fresh result; real new fetches happen after the window or on later focus events.
  const PENDING_TTL_MS = 3000;
  let pendingFlight: Promise<void> | null = null;
  let pendingAt = 0;
  const refreshPending = () => {
    if (pendingFlight && Date.now() - pendingAt < PENDING_TTL_MS) return pendingFlight;
    pendingAt = Date.now();
    pendingFlight = fetch(apiUrl(`${API}/interactions/pending`)).then((r) => r.json()).then((d: { pending?: PendingInteraction[] }) => {
      for (const p of d?.pending || []) upsert(p);
    }).catch(() => { /* offline */ });
    return pendingFlight;
  };
  const tryAttach = (): boolean => {
    const ok = attach();
    if (ok) refreshPending();
    return ok;
  };
  try {
    if (!tryAttach()) {
      // event bus may load after this extension; attach as soon as it is up. The bounded
      // one-shot retries also cover hosts where the service-up event fired before our entry.
      (ctx as any).onExtServiceChange?.((key: string, phase: string) => {
        if (key === "aiti-event-bus.subscribe-topics" && phase === "up") tryAttach();
      });
      for (const ms of [300, 1500, 5000]) setTimeout(tryAttach, ms);
      window.addEventListener("focus", tryAttach);
      window.addEventListener("aiti-video-studio:open", tryAttach);
    }
  } catch { /* event bus unavailable: the panel still shows the pending card */ }
  refreshPending();

}
