/**
 * aiti-updater · client entry (JSX + TS + vite build; git-trace template shape).
 *
 * Assembly (docs/upgrade-assistant-plan.md §11.3):
 *   - no dialogs slot: the assistant card (service-tunnels LaunchCard) is the single surface;
 *     this client drives launch orchestration and exposes launch-state / escalation services
 *   - panel data source = extension server routes (/api/extensions/aiti-updater/*) → st CLI → vendored core
 *   - backup channel: during the pi-web self-upgrade downtime window the standalone st status page takes over
 */
import { __setCtx, apiUrl, extSvc, t } from "./host-shim";
import { getLaunchState, setLaunchState, subscribeLaunch } from "./launch-store";
import { escalateUpdateFailure } from "./ai-escalate";
import { uiAlert } from "@aiti-ai/ext-shared/ui-dialogs";

const EXT_API = "/api/extensions/aiti-updater";

/** Browser-side reachability probe: a no-cors fetch resolves on ANY network
 *  response (opaque body is fine) and rejects only on network-level failure —
 *  exactly the "can this viewer reach the assistant?" signal the server cannot know. */
export async function probeFromBrowser(url: string): Promise<boolean> {
  try {
    await fetch(url, { mode: "no-cors", cache: "no-store", signal: AbortSignal.timeout(3500) });
    return true;
  } catch {
    return false;
  }
}

/** Bring the assistant card (service-tunnels LaunchCard) forward. It is the ONE
 *  surface for every launch: progress, addresses, expose, log, stop and the
 *  update controls. Absent service-tunnels → no-op. */
function openLaunchCard(): void {
  try {
    const openCard = extSvc<(opts?: { port?: number }) => void>("service-tunnels.open-launch-card");
    if (typeof openCard === "function") openCard();
  } catch { /* service-tunnels not installed */ }
}

/** Launch + per-candidate browser-side probing + candidate list on the MAIN page.
 *  The user clicks an address to open the assistant (a real link click — never
 *  eaten by popup blockers). Unreachable → guidance banner instead of a dead popup.
 *
 *  Two-phase protocol (matches the extension server): phase "start" spawns the
 *  assistant and answers within seconds — the progress UI (with the terminal
 *  "view details" button) appears at once instead of after the whole ready wait;
 *  phase "wait" then runs the long ready wait server-side. An older server that
 *  answers with the full payload (j.launched) right away is handled as final. */
export async function launchAndShowCandidates(launchUrl: string, ph: Window | null, zh: boolean, opts?: { exposeMode?: string; config?: string; plan?: string }): Promise<void> {
  const exposeMode = opts?.exposeMode;
  const config = opts?.config;
  const sourcePage = { url: location.href.split("?tk=")[0], title: document.title };
  setLaunchState({ phase: "starting", startedAt: Date.now(), launchUrl, zh, ...(opts?.plan ? { plan: opts.plan } : {}) });
  // Every launch (upgrade / restart / stop / ...) gets the same assistant card and
  // already shows its live progress there — no second window, no upgrade-only controls
  // flashing on a service restart.
  openLaunchCard();
  const post = (body: Record<string, unknown>) => fetch(launchUrl, {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body),
  }).then((r) => r.json());
  // Success side effects shared by both shapes: navigate the gesture-created
  // placeholder tab to the recommended address (cross-origin navigation of a
  // window we opened is allowed), surface the launch card, remember the log session.
  const finishSuccess = (j: any) => {
    const recommended = String(j?.recommended || "");
    if (ph && recommended) { try { ph.location.href = recommended; } catch { /* closed */ } }
    try { ph?.focus(); } catch { /* closed */ }
    openLaunchCard();
    if (j?.cmdSessionId) {
      try { (window as any).__aitiUpdaterLastLog = String(j.cmdSessionId); } catch { /* ignore */ }
    }
    setLaunchState({
      phase: "ready",
      port: Number(j?.port) || undefined,
      recommended: recommended || undefined,
      urls: Array.isArray(j?.urls) ? j.urls : undefined,
      allUnreachable: !!j?.allUnreachable,
      cmdSessionId: j?.cmdSessionId ? String(j.cmdSessionId) : undefined,
      runner: j?.runner ? String(j.runner) : undefined,
      ...(j?.plan ? { plan: String(j.plan) } : {}),
    });
  };
  const failFast = (message: string, extra?: Record<string, unknown>) => {
    try { ph?.close(); } catch { /* gone */ }
    setLaunchState({ phase: "failed", error: message, ...(extra || {}) });
    void uiAlert({ message, kind: "error" });
  };
  let j: any = null;
  try {
    j = await post({ phase: "start", ...(exposeMode ? { exposeMode } : {}), ...(config ? { config } : {}), source: sourcePage });
  } catch (e) {
    failFast(zh ? "启动失败：" + String(e).slice(0, 120) : "Launch failed: " + String(e).slice(0, 120));
    return;
  }
  if (j?.setupHint) {
    // credential-gated tunnel without a preset: guide to the tunnels config and
    // open the service-tunnels panel on the main page (same document)
    try { ph?.close(); } catch {}
    setLaunchState({ phase: "failed", error: `tunnel ${j.provider} needs setup` });
    const tb = [...document.querySelectorAll("button")].find((b) =>
      /Service ports|服务端口/.test(b.title || "") || /Service ports|服务端口/.test(b.getAttribute("aria-label") || ""));
    if (tb) tb.click();
    void uiAlert({ message: zh
      ? `「${j.provider}」隧道需要先配置 —— 已为您打开 Service ports & tunnels 面板，请在 Tunnels 中添加该隧道（面板里的配置会直接生效），然后重新点 Update。`
      : `Tunnel "${j.provider}" needs setup — the Service ports & tunnels panel is now open; add the tunnel there (panel config applies directly), then press Update again.`, kind: "warn" });
    return;
  }
  if (j?.error && !j?.started) {
    // "still starting" is not a failure: offer the terminal instead of a dead end.
    if (j.stillStarting) {
      // Legacy single-request server: the whole wait already elapsed.
      setLaunchState({ phase: "still-starting", error: String(j.error), hint: j.hint, cmdSessionId: j.cmdSessionId ? String(j.cmdSessionId) : undefined });
      return;
    }
    failFast(zh ? "启动失败：" + j.error + (j.detail ? "（" + j.detail + "）" : "") : "Launch failed: " + j.error + (j.detail ? " (" + j.detail + ")" : ""));
    return;
  }
  if (j?.launched) {
    // Legacy full payload (already-running reopen, or an older server): final.
    finishSuccess(j);
    return;
  }
  // phase "start" answered: the terminal button is available NOW; the long wait
  // runs server-side while this UI counts up.
  setLaunchState({
    phase: "waiting",
    launchId: j?.launchId ? String(j.launchId) : undefined,
    cmdSessionId: j?.cmdSessionId ? String(j.cmdSessionId) : undefined,
    runner: j?.runner ? String(j.runner) : undefined,
    cmdError: j?.cmdError ? String(j.cmdError) : undefined,
    hint: j?.hint ? String(j.hint) : undefined,
    ...(j?.plan ? { plan: String(j.plan) } : {}),
  });
  let w: any = null;
  try {
    w = await post({ phase: "wait", ...(j?.launchId ? { launchId: String(j.launchId) } : {}), ...(exposeMode ? { exposeMode } : {}) });
  } catch (e) {
    setLaunchState({ phase: "failed", error: zh ? "启动失败：" + String(e).slice(0, 120) : "Launch failed: " + String(e).slice(0, 120) });
    return;
  }
  if (w?.launched) { finishSuccess(w); return; }
  if (w?.error && w.stillStarting) {
    setLaunchState({
      phase: "still-starting",
      error: String(w.error),
      hint: w.hint ? String(w.hint) : undefined,
      cmdSessionId: (w.cmdSessionId ?? j?.cmdSessionId) ? String(w.cmdSessionId ?? j.cmdSessionId) : undefined,
      cmdError: w.cmdError ? String(w.cmdError) : undefined,
    });
    return;
  }
  failFast(zh ? "启动失败：" + (w?.error || "unknown") + (w?.detail ? "（" + w.detail + "）" : "") : "Launch failed: " + (w?.error || "unknown") + (w?.detail ? " (" + w.detail + ")" : ""));
}

/** Open aiti-cmd's terminal on the launch session. Falls back to a copyable hint when
 *  that extension is not installed (the session id is useless without a terminal). */
export function openLaunchTerminal(sessionId: string, zh: boolean): void {
  // Standard cross-extension client service lookup (host-shim), never a private global:
  // the host asserts "<extId>.<name>" ownership on register, so the key is the contract.
  const svc = extSvc<(id: string, title?: string) => void>("aiti-cmd.open-session");
  if (typeof svc === "function") {
    try { svc(sessionId, zh ? "助手启动日志" : "Assistant launch log"); return; } catch { /* fall through */ }
  }
  void uiAlert({
    message: zh
      ? `aiti-cmd 未安装或不可用，无法打开终端。可手动查看启动日志：\n~/.svc-assistant/<最新 run>/boot.log`
      : "aiti-cmd is not available, so the terminal cannot open. Check the boot log manually: ~/.svc-assistant/<latest run>/boot.log",
    kind: "warn",
  });
}

// Panel visibility is gated by the official float hooks (usePresent in
// _shared/ext-float-dock-lite, dual-channel subscription); the toolbar button
// below just calls present(UPDATER_KEY, "open") on the float state machine.

/** DOM-layer takeover of the built-in Update button (takes effect immediately on sandbox/older hosts;
 * the native takeover branch ships with the next pi-web release). Signature: text is exactly the built-in Update
 * button's label in either locale ("Update" / its zh-UI form), plus the version banner's down-arrow icon (path d="M12 3v12..." — an i18n/position-independent, stable marker).
 * Missing button → silent no-op (native behavior untouched). */
function takeoverUpdateButton(launchUrl: string) {
  const labels = new Set(["update", "更新"]); // the second entry is the zh-UI label of the built-in Update button
  let launching = false; // re-entry guard
  document.addEventListener("click", (e) => {
    const el = (e.target as HTMLElement | null)?.closest?.("button,a") as HTMLElement | null;
    if (!el) return;
    const txt = (el.textContent || "").trim().toLowerCase();
    if (!labels.has(txt)) return;
    const isBannerBtn = !!el.querySelector('path[d^="M12 3v12"]') || /update pi web/i.test(el.title || el.getAttribute("aria-label") || "");
    if (!isBannerBtn) return;
    e.preventDefault();
    e.stopPropagation();
    if (launching) return;
    launching = true;
    // Immediate feedback: the launch pipeline takes ~5-12s (spawn + ready wait +
    // candidate probing). Open a placeholder tab SYNCHRONOUSLY inside the user
    // gesture so popup blockers cannot eat it, then navigate it to the real
    // assistant URL when /launch resolves.
    const zh = (navigator.language || "").startsWith("zh") || document.documentElement.lang === "zh-CN";
    const origHtml = el.innerHTML;
    el.innerHTML = zh ? "⏳ 启动助手…" : "⏳ Launching assistant…";
    const ph = window.open("about:blank", "_blank");
    try {
      ph?.document.write('<html><head><meta charset="utf-8"><title>' + (zh ? "启动升级助手…" : "Launching upgrade assistant…") + '</title></head><body style="background:var(--bg,#0d1117);color:var(--text-muted,#8b949e);font:14px/1.6 -apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div>' + (zh ? "⏳ 正在启动升级助手（约 5–10 秒）…完成后自动跳转。" : "⏳ Launching the upgrade assistant (~5-10 s)… redirecting when ready.") + '</div></body></html>');
    } catch { /* placeholder decoration is best-effort */
    }
    const restore = () => { try { el.innerHTML = origHtml; } catch {} launching = false; };
    void launchAndShowCandidates(launchUrl, ph, zh).finally(() => restore());
  }, { capture: true });
  try { console.log("[aiti-updater] built-in Update button takeover armed"); } catch {}
}

export default function register(ctx: Record<string, any>) {
  __setCtx(ctx);

  // Launch progress snapshot + subscription for the assistant card (service-tunnels
  // LaunchCard). The card is the one UI window now; the launch orchestration still
  // lives here (two-phase fetch + browser-side candidate probing).
  ctx.registerExtService?.("aiti-updater.launch-state", {
    get: () => getLaunchState(),
    subscribe: (cb: () => void) => subscribeLaunch(cb),
    clear: () => setLaunchState(null),
  });

  // Failure report builder + composer handoff for the card's "@ AI" button.
  ctx.registerExtService?.("aiti-updater.escalate-update", (input: any) => escalateUpdateFailure(input, (key: string) => extSvc(key)));

  // Cross-extension client service: host-side takeover entry (consumed by the native ChatWindow branch;
  // without this extension the host falls back to UpdateGuideDialog). The host ctx's registerExtService
  // requires the full key ("<extId>.<name>" anti-impersonation assert) — no automatic prefixing.
  // REJECTS on failure (not-configured host, spawn error): the host's native branch opens its own
  // update-guide dialog on a rejected launcher — "the click never dead-ends silently". Resolving
  // with an error payload would look like success and leave the button doing nothing.
  ctx.registerExtService?.("aiti-updater.launch", () =>
    fetch(apiUrl(EXT_API + "/launch"), { method: "POST" }).then(async (r: any) => {
      const j = await r.json().catch(() => null);
      if (!j || j.error) throw new Error(j?.error || `launch failed (HTTP ${r.status})`);
      return j;
    }));

  /** Launch AND present the candidate list — the ONE place that decides which address the
   *  operator gets. Other extensions (service-tunnels' update button, the native Update
   *  takeover) call this instead of opening a URL themselves: the assistant listens on
   *  loopback, so a hardcoded http://127.0.0.1:<port>/ is unreachable for anyone not on the
   *  host, and only this flow probes each candidate from the operator's own browser and
   *  offers the reachable ones as links. */
  ctx.registerExtService?.("aiti-updater.launch-and-show", async (opts?: { exposeMode?: string; config?: string; plan?: string; ph?: Window | null }) => {
    const zh = /^zh/i.test(navigator.language || "");
    await launchAndShowCandidates(apiUrl(EXT_API + "/launch"), opts?.ph ?? null, zh, { exposeMode: opts?.exposeMode, config: opts?.config, plan: opts?.plan });
    return { ok: true };
  });

  // Toolbar entry: the assistant card (service-tunnels LaunchCard) is the single
  // window — update controls, launch progress, addresses and expose live there.
  ctx.registerItems?.("toolbar", [
    {
      id: "aiti-updater-open",
      meta: {
        // i18n:<key> labels are resolved by the host (translateExtItemText) against
        // this extension's manifest ui.i18n table — they follow the UI locale,
        // unlike a one-shot zhPref() snapshot taken at register time.
        label: "i18n:up.toolbar.label",
        title: "i18n:up.toolbar.title",
        icon: "icons/refresh.svg",
        onClick: async () => {
          const host = ctx as any;
          try { await host.ensureMaterialized?.("service-tunnels"); } catch { /* maybe eager */ }
          const openCard = extSvc<(opts?: { port?: number }) => void>("service-tunnels.open-launch-card");
          if (typeof openCard === "function") { openCard(); return; }
          void uiAlert({ message: t("需要 service-tunnels 扩展才能打开升级助手"), kind: "warn" });
        },
      },
    },
  ]);

  // "Service management" command: visible in the App Center AND the input smart
  // menu (the commands slot feeds both). Opens the service-tunnels panel straight
  // onto the Pi-web tab (the run-status / register / stop / restart surface).
  ctx.registerItems?.("commands", [
    {
      id: "service-management",
      meta: {
        label: "i18n:服务管理",
        title: "i18n:运行形态 / 注册服务 / 重启 / 停止 / 注销都在服务端口面板的 Pi-web 页",
        category: "system",
        keywords: ["服务", "管理", "注册", "重启", "停止", "注销", "服务端口", "service", "systemd", "register", "restart", "stop", "unregister"],
        icon: { svg: '<path d="M12 2l7 4v6c0 5-3.5 8.5-7 10-3.5-1.5-7-5-7-10V6z"/><path d="M9 12l2 2 4-4"/>' },
        onClick: async () => {
          // materialize the (possibly lazy) service-tunnels extension, then open
          // its dialog straight onto the Pi-web tab via its client service
          const host = ctx as any;
          try { await host.ensureMaterialized?.("service-tunnels"); } catch { /* maybe eager */ }
          const open = extSvc("service-tunnels.open-dialog") as ((tab?: string) => void) | undefined;
          if (typeof open === "function") { open("self"); return; }
          // fallback: find the service-ports toolbar button and click it
          const tb = [...document.querySelectorAll("button")].find((b) => /Service ports|服务端口/.test(b.title || "") || /Service ports|服务端口/.test(b.getAttribute("aria-label") || ""));
          tb?.click();
        },
      },
    },
  ]);

  // Arm the DOM-layer takeover ONLY when the st upgrade path is configured on
  // this host (settings file or env). Unconfigured hosts (plain npm/docker
  // installs) must keep the built-in Update flow: /launch would only 400 with
  // "no upgrade config" and the takeover would dead-end the button with a raw
  // alert instead of the host's update-guide dialog. Pre-0.19 hosts without the
  // native branch simply fall through to the built-in default — the guide
  // dialog itself, which is exactly the right fallback there.
  void fetch(apiUrl(EXT_API + "/preflight"), { headers: { accept: "application/json" } })
    .then((r: any) => r.json())
    .then((j: any) => { if (j?.configured) takeoverUpdateButton(apiUrl(EXT_API + "/launch")); })
    .catch(() => { /* probe failed → leave the built-in Update flow untouched */ });

  // Upgrade-done relay: the assistant page (possibly a tunnel URL = different
  // origin) posts "upgrade-done" to its opener when the upgrade finishes; the
  // main pi-web page reacts with a host toast prompting a refresh. Best-effort.
  window.addEventListener("message", (e: MessageEvent) => {
    const d = e.data as any;
    if (!d || d.source !== "aiti-updater") return;
    if (d.type === "upgrade-done") {
      try { extSvc<{ show?: (msg: string, opts?: { ms?: number }) => void }>("pi-web.toast")?.show?.(t("升级完成（v{version}）—— 刷新页面查看新版本", { version: String(d.version) }), { ms: 8000 }); } catch {}
    }
  });

  try { console.log("[aiti-updater] client mounted (launch services)"); } catch {}
  return () => {};
}
