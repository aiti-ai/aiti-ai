/**
 * aiti-updater · client entry (JSX + TS + vite build; git-trace template shape).
 *
 * Assembly (docs/upgrade-assistant-plan.md §11.3):
 *   - dialogs slot: minimal upgrade panel (version state / one upgrade action / live progress /
 *     service-management jump; service ops live in the service-tunnels card)
 *   - panel data source = extension server routes (/api/extensions/aiti-updater/*) → st CLI → vendored core
 *   - backup channel: during the pi-web self-upgrade downtime window the standalone st status page takes over
 */
import { __setCtx, apiUrl, extSvc, t } from "./host-shim";
import { UpdaterPanelSlot } from "./panel";
import { uiAlert } from "@aiti-ai/ext-shared/ui-dialogs";

const EXT_API = "/api/extensions/aiti-updater";
const UPDATER_KEY = "aiti-updater:panel";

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

/** Launch + per-candidate browser-side probing + candidate list on the MAIN page.
 *  The user clicks an address to open the assistant (a real link click — never
 *  eaten by popup blockers). Unreachable → guidance banner instead of a dead popup. */
export async function launchAndShowCandidates(launchUrl: string, ph: Window | null, zh: boolean, opts?: { exposeMode?: string; config?: string }): Promise<void> {
  const exposeMode = opts?.exposeMode;
  const config = opts?.config;
  let j: any = null;
  const sourcePage = { url: location.href.split("?tk=")[0], title: document.title };
  // Local progress while the assistant boots (the server waits up to launchTimeoutMs).
  // A plain timer — no polling: first boots reconcile extensions and can take a minute.
  const startedAt = Date.now();
  const progressEl = ph?.document?.getElementById("aiti-launch-progress") ?? null;
  const progressTimer = window.setInterval(() => {
    const s = Math.round((Date.now() - startedAt) / 1000);
    const host = progressEl ?? document.getElementById("aiti-launch-progress");
    if (host) host.textContent = zh
      ? `正在启动助手… ${s}s${s >= 25 ? "（较慢，可在完成后点『查看详情』看终端输出）" : ""}`
      : `Starting the assistant… ${s}s${s >= 25 ? " (slow — after launch, use 'view details' for the terminal output)" : ""}`;
    // The expose status line on the main page used to freeze at "exposing…" with no
    // sign of life while the server waited for the tunnel URL — keep it counting.
    const stMain = document.getElementById("aiti-expose-status");
    if (stMain && exposeMode) stMain.textContent = zh
      ? `⏳ 正在以 ${exposeMode} 方式暴露… ${s}s`
      : `⏳ exposing via ${exposeMode}… ${s}s`;
  }, 1000);
  try { j = await fetch(launchUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ...(exposeMode ? { exposeMode } : {}), ...(config ? { config } : {}), source: sourcePage }) }).then((r) => r.json()); } catch (e) {
    try { ph?.close(); } catch {}
    window.clearInterval(progressTimer);
    void uiAlert({ message: zh ? "启动失败：" + String(e).slice(0, 120) : "Launch failed: " + String(e).slice(0, 120), kind: "error" });
    return;
  }
  window.clearInterval(progressTimer);
  if (j?.setupHint) {
    // credential-gated tunnel without a preset: guide to the tunnels config and
    // open the service-tunnels panel on the main page (same document)
    try { ph?.close(); } catch {}
    const tb = [...document.querySelectorAll("button")].find((b) =>
      /Service ports|服务端口/.test(b.title || "") || /Service ports|服务端口/.test(b.getAttribute("aria-label") || ""));
    if (tb) tb.click();
    void uiAlert({ message: zh
      ? `「${j.provider}」隧道需要先配置 —— 已为您打开 Service ports & tunnels 面板，请在 Tunnels 中添加该隧道（面板里的配置会直接生效），然后重新点 Update。`
      : `Tunnel "${j.provider}" needs setup — the Service ports & tunnels panel is now open; add the tunnel there (panel config applies directly), then press Update again.`, kind: "warn" });
    return;
  }
  if (j?.error) {
    try { ph?.close(); } catch {}
    // "still starting" is not a failure: offer the terminal instead of a dead end.
    if (j.stillStarting) {
      showLaunchStillStarting(j, zh);
      return;
    }
    void uiAlert({ message: zh ? "启动失败：" + j.error + (j.detail ? "（" + j.detail + "）" : "") : "Launch failed: " + j.error + (j.detail ? " (" + j.detail + ")" : ""), kind: "error" });
    return;
  }
  // Open the Ports tab on the assistant's row (it was enrolled server-side): its expose
  // panel is the same AuthExposeSection the port cards use, so params/mode/tunnel/auth all
  // live there. This replaces hunting through the Service ports dialog.
  try {
    const openPorts = extSvc<(tab?: string, opts?: { port?: number }) => void>("service-tunnels.open-dialog");
    if (typeof openPorts === "function" && j?.port) openPorts("ports", { port: Number(j.port) });
  } catch { /* panel not installed */ }

  const urls = j?.urls || [];
  // re-probe every candidate FROM THIS BROWSER (the server probe reflects the
  // server's vantage point and can say "reachable" for 127.0.0.1 while a remote
  // viewer cannot reach it)
  const probed = await Promise.all(urls.map(async (u: any) => {
    const ok = await probeFromBrowser(u.url);
    return { ...u, browserOk: ok };
  }));
  const anyReachable = probed.some((u) => u.browserOk);
  try { ph?.close(); } catch {} // no dead popup — the list lives on the main page
  // notify the opener (main pi-web page) so it can prompt "refresh / open assistant"
  try {
    window.opener?.postMessage({
      source: "aiti-updater",
      type: anyReachable ? "assistant-ready" : "assistant-unreachable",
      urls: probed.filter((u: any) => u.browserOk).map((u: any) => u.url),
    }, "*");
  } catch { /* opener may be gone */ }
  showCandidateList(j, probed, anyReachable, zh, launchUrl, exposeMode);
  if (j?.expose?.timedOut) showExposeDetail(j.expose, zh);
  if (j?.cmdSessionId) {
    // the launch output lives in an aiti-cmd terminal session; keep the entry point
    // reachable after success too (the assistant keeps printing there)
    try {
      const card = document.getElementById("aiti-updater-launch-fallback");
      if (card) {
        const bar = document.createElement("div");
        bar.style.cssText = "margin-top:10px;text-align:right";
        const b = document.createElement("button");
        b.textContent = zh ? "查看详情（启动日志）" : "View launch details";
        b.style.cssText = "background:transparent;border:1px solid var(--border,rgba(0,0,0,.16));padding:4px 10px;border-radius:6px;cursor:pointer;font-size:12px";
        b.onclick = () => openLaunchTerminal(String(j.cmdSessionId), zh);
        bar.appendChild(b);
        card.appendChild(bar);
      }
    } catch { /* card shape changed — the terminal is still reachable via the terminal ext */ }
  }
}

/** Open aiti-cmd's terminal on the launch session. Falls back to a copyable hint when
 *  that extension is not installed (the session id is useless without a terminal). */
function openLaunchTerminal(sessionId: string, zh: boolean): void {
  // Standard cross-extension client service lookup (host-shim), never a private global:
  // the host asserts "<extId>.<name>" ownership on register, so the key is the contract.
  const svc = extSvc<(id: string, title?: string) => void>("aiti-cmd.open-session");
  if (typeof svc === "function") {
    try { svc(sessionId, zh ? "升级助手 启动日志" : "Upgrade assistant launch"); return; } catch { /* fall through */ }
  }
  void uiAlert({
    message: zh
      ? `aiti-cmd 未安装或不可用，无法打开终端。可手动查看启动日志：\n~/.svc-assistant/<最新 run>/boot.log`
      : "aiti-cmd is not available, so the terminal cannot open. Check the boot log manually: ~/.svc-assistant/<latest run>/boot.log",
    kind: "warn",
  });
}

/** "Still starting" card: the launch did not finish inside the window, but the assistant
 *  may be booting normally — show elapsed time and the terminal entry point. */
function showLaunchStillStarting(j: any, zh: boolean): void {
  try { document.getElementById("aiti-updater-launch-pending")?.remove(); } catch { /* absent */ }
  const box = document.createElement("div");
  box.id = "aiti-updater-launch-pending";
  box.style.cssText = "position:fixed;left:50%;top:18%;transform:translateX(-50%);z-index:2147483000;max-width:520px;width:calc(100% - 40px);background:var(--bg-panel,#fff);border:1px solid var(--border,rgba(0,0,0,.12));border-radius:10px;padding:16px 18px;box-shadow:0 12px 40px rgba(0,0,0,.18);font-size:13px;line-height:1.6";
  box.innerHTML =
    `<div style="font-weight:600;margin-bottom:6px">${zh ? "助手仍在启动" : "The assistant is still starting"}</div>`
    + `<div style="color:var(--text-muted,#6b7280)">${zh
      ? `已等待 ${j.error ? String(j.error).replace(/^assistant not ready after /, "") : ""}。首次启动要先 reconcile 扩展依赖与预取，一分钟左右是正常的。`
      : `${j.error ? String(j.error).replace(/^assistant not ready after /, "") : ""}. The first boot reconciles extension deps and prefetches — about a minute is normal.`}</div>`
    + `<div id="aiti-launch-progress" style="margin-top:8px;font-variant-numeric:tabular-nums"></div>`
    + `<div style="margin-top:12px;display:flex;gap:8px;flex-wrap:wrap">`
    + (j.cmdSessionId
      ? `<button id="aiti-launch-terminal" style="background:var(--text,#111);color:var(--bg,#fff);border:1px solid var(--text,#111);padding:6px 12px;border-radius:6px;cursor:pointer;font-weight:500">${zh ? "查看详情（终端）" : "View details (terminal)"}</button>`
      : "")
    + `<button id="aiti-launch-retry" style="background:transparent;color:var(--text,#111);border:1px solid var(--border,rgba(0,0,0,.16));padding:6px 12px;border-radius:6px;cursor:pointer">${zh ? "重新检查" : "Check again"}</button>`
    + `<button id="aiti-launch-dismiss" style="background:transparent;border:0;color:var(--text-muted,#6b7280);padding:6px 8px;cursor:pointer">${zh ? "关闭" : "Close"}</button>`
    + `</div></div>`;
  document.body.appendChild(box);
  const startedAt = Date.now();
  const tick = window.setInterval(() => {
    const el = document.getElementById("aiti-launch-progress");
    if (!el || !document.body.contains(el)) { window.clearInterval(tick); return; }
    const s = Math.round((Date.now() - startedAt) / 1000);
    el.textContent = zh ? `仍在等待… ${s}s` : `still waiting… ${s}s`;
  }, 1000);
  const term = document.getElementById("aiti-launch-terminal");
  if (term && j.cmdSessionId) term.onclick = () => openLaunchTerminal(String(j.cmdSessionId), zh);
  document.getElementById("aiti-launch-retry")!.onclick = () => {
    window.clearInterval(tick);
    box.remove();
    void launchAndShowCandidates((window as any).__aitiLaunchUrl || "", null, zh);
  };
  document.getElementById("aiti-launch-dismiss")!.onclick = () => { window.clearInterval(tick); box.remove(); };
}

/** Candidate card on the main page: reachable addresses are CLICKABLE LINKS
 *  ("click below to open the upgrade assistant"); unreachable ones stay grayed
 *  with the expose/retry guidance. */
/** Expose diagnostics panel: why a tunnel/portmap never produced a public URL.
 *  Shows the bounded-wait trace (what /status reported each tick) plus the boot.log
 *  tail — the debug surface that the stuck "exposing…" line never had. */
export function showExposeDetail(expose: any, zh: boolean): void {
  const box = document.getElementById("aiti-updater-launch-fallback");
  if (!box) return;
  const trace = (expose?.trace || []) as string[];
  const logTail = String(expose?.logTail || "");
  const wrap = document.createElement("div");
  wrap.style.cssText = "margin-top:12px;padding:10px 12px;border:1px solid var(--danger,#b91c1c);border-radius:8px;background:var(--bg-panel)";
  const head = document.createElement("div");
  head.style.cssText = "font-weight:600;color:var(--danger,#b91c1c);font-size:13px";
  head.textContent = zh
    ? `✗ 暴露失败：${expose?.mode || "?"} 在 ${expose?.waitedSec ?? "?"} 秒内没有拿到公网地址`
    : `✗ Expose failed: ${expose?.mode || "?"} produced no public URL within ${expose?.waitedSec ?? "?"}s`;
  wrap.appendChild(head);
  const detail = document.createElement("div");
  detail.style.cssText = "margin-top:8px;font-size:12px;font-family:var(--mono,monospace);white-space:pre-wrap;color:var(--text-muted,#8b949e);max-height:220px;overflow:auto";
  detail.textContent = [
    trace.length ? (zh ? "探测记录：" : "Probe trace:") + "\n" + trace.join("\n") : "",
    logTail ? (zh ? "启动日志尾部：" : "boot.log tail:") + "\n" + logTail : "",
    expose?.logPath ? (zh ? "日志文件：" : "log file:") + " " + expose.logPath : "",
  ].filter(Boolean).join("\n\n");
  wrap.appendChild(detail);
  const bar = document.createElement("div");
  bar.style.cssText = "margin-top:8px;display:flex;gap:8px;justify-content:flex-end";
  const copy = document.createElement("button");
  copy.textContent = zh ? "复制详情" : "Copy details";
  copy.style.cssText = "cursor:pointer;background:transparent;border:1px solid var(--border);padding:4px 10px;border-radius:6px;font-size:12px";
  copy.onclick = () => { void navigator.clipboard?.writeText(detail.textContent || ""); };
  bar.appendChild(copy);
  wrap.appendChild(bar);
  box.appendChild(wrap);
}

/** Closing the launch card ends the assistant run it describes. The card exists to hand the
 *  operator a way into a detached process; leaving that process running after "close" is how
 *  stray assistants pile up on a port nobody is watching. */
async function stopAssistantOnCardClose(launchUrl?: string): Promise<void> {
  try {
    const base = launchUrl ? launchUrl.replace(/\/launch$/, "") : EXT_API;
    await fetch(apiUrl(`${base}/stop`), { method: "POST" });
  } catch { /* best effort: the card still closes */ }
  try { document.getElementById("aiti-updater-launch-fallback")?.remove(); } catch { /* ignore */ }
}

export function showCandidateList(j: any, probed: any[], anyReachable: boolean, zh: boolean, launchUrl?: string, exposeMode?: string): void {
  try { document.getElementById("aiti-updater-launch-fallback")?.remove(); } catch {}
  const sortW = (u: any) => (u.browserOk ? 0 : 1) || (u.source === "browser-host" ? 0 : u.source === "nic" ? 1 : 2);
  const sorted = [...probed].sort(sortW);
  const rows = sorted.map((u: any) =>
    u.browserOk
      ? `<div style="margin:6px 0"><a href="${u.url}" target="_blank" rel="noopener" style="font-family:var(--mono,monospace);font-size:15px;font-weight:600;color:var(--ok)">▶ ${u.url}</a> <span style="color:var(--text-muted,#8b949e);font-size:12px">${zh ? "（已验证可达）" : "(verified reachable)"}</span></div>`
      : `<div style="margin:6px 0;color:var(--text-muted,#8b949e);font-family:var(--mono,monospace);text-decoration:line-through">${u.url} <span style="font-size:12px">${zh ? "（当前网络不可达）" : "(unreachable)"}</span></div>`).join("");
  const box = document.createElement("div");
  box.id = "aiti-updater-launch-fallback";
  box.setAttribute("data-ext-float", "1");
  box.setAttribute("data-ext-float-w", "760");
  box.setAttribute("data-ext-float-h", "640");
  box.innerHTML =
    `<div style="margin:12px auto;max-width:720px;padding:16px 20px;border:1px solid ${anyReachable ? "var(--ok)" : "var(--warn,#b45309)"};background:var(--bg-panel);border-radius:8px">` +
    (anyReachable
      ? `<b style="color:var(--ok)">✅ ${zh ? "升级助手已就绪 —— 点击下面的地址打开升级助手" : "Assistant is ready — click an address below to open the upgrade assistant"}</b>`
      : `<b style="color:var(--warn,#b45309)">⚠ ${zh ? "升级助手已在本机启动，但当前网络位置无法访问它" : "Assistant is up locally, but unreachable from this network position"}</b>`) +
    `<div style="margin-top:10px;padding:10px 12px;background:var(--bg-subtle,rgba(127,127,127,.07));border:1px solid var(--border);border-radius:6px;font-size:13px">` +
    `<b>${zh ? "为什么需要升级助手？" : "Why an assistant page?"}</b> ${zh
      ? "升级期间 pi-web 会短暂停止（断连）。升级操作由这个<b>独立的升级助手页面</b>承载 —— 它不受断连影响，升级必须在这里执行、确认与回滚。"
      : "pi-web stops briefly during an upgrade. The upgrade runs in this <b>standalone assistant page</b>, which survives the disconnect — confirm, watch and roll back there."}</div>` +
    `<div style="margin-top:10px;font-size:13px;font-weight:600">${zh ? "候选地址（供能访问的设备 / 网络使用）：" : "Candidate addresses (for devices/networks that can reach them):"}</div>` +
    `<div style="margin-top:10px">${rows}</div>` +
    (launchUrl
      ? `<div style="margin-top:12px;padding:10px 12px;background:var(--bg-panel);border:1px solid var(--border);border-radius:8px">` +
        `<div style="font-size:13px;font-weight:600;margin-bottom:6px">${anyReachable
              ? (zh ? "上面的地址在你当前设备 / 网络打不开？也可以暴露一个公网地址：" : "Blocked from your device or network? Expose a public address instead:")
              : (zh ? "当前网络不可达 —— 选择一个外部可达方式（expose）：" : "Nothing reachable from here — pick an expose method:")}</div>` +
        `<div style="font-size:11px;color:var(--text-muted,#8d96a0);margin-bottom:8px">${zh ? "免账号：" : "No account needed:"}</div>` +
        `<div style="margin-bottom:10px">` +
        `<button title="bore 公共服务器（或自建）" onclick="window.__aitiExpose && window.__aitiExpose('tunnel:bore')" style="background:var(--text);color:var(--bg);border:1px solid var(--text);padding:6px 12px;border-radius:6px;cursor:pointer;margin:0 6px 6px 0;font-weight:500">tunnel · bore</button>` +
        `<button title="serveo.net（SSH 免账号）" onclick="window.__aitiExpose && window.__aitiExpose('tunnel:serveo')" style="background:var(--text);color:var(--bg);border:1px solid var(--text);padding:6px 12px;border-radius:6px;cursor:pointer;margin:0 6px 6px 0;font-weight:500">tunnel · serveo</button>` +
        `<button title="localtunnel 公共服务" onclick="window.__aitiExpose && window.__aitiExpose('tunnel:localtunnel')" style="background:var(--text);color:var(--bg);border:1px solid var(--text);padding:6px 12px;border-radius:6px;cursor:pointer;margin:0 6px 6px 0;font-weight:500">tunnel · localtunnel</button>` +
        `<button title="cloudflared quick tunnel（免 token）" onclick="window.__aitiExpose && window.__aitiExpose('tunnel:cloudflared')" style="background:var(--text);color:var(--bg);border:1px solid var(--text);padding:6px 12px;border-radius:6px;cursor:pointer;margin:0 6px 6px 0;font-weight:500">tunnel · cloudflared</button>` +
        `<button title="路由器 UPnP/NAT-PMP" onclick="window.__aitiExpose && window.__aitiExpose('portmap')" style="background:transparent;color:var(--text);border:1px solid var(--border);padding:6px 12px;border-radius:6px;cursor:pointer">portmap · UPnP</button>` +
        `</div>` +
        `<div style="font-size:11px;color:var(--text-muted,#8d96a0);margin-bottom:8px">${zh ? "需要凭据 / 预先配置：" : "Needs credentials / setup:"}</div>` +
        `<div>` +
        `<button title="需要 ngrok authtoken" onclick="window.__aitiExpose && window.__aitiExpose('tunnel:ngrok')" style="background:transparent;color:var(--text);border:1px solid var(--border);padding:6px 12px;border-radius:6px;cursor:pointer;margin:0 6px 6px 0">tunnel · ngrok</button>` +
        `<button title="需要 frps 参数（server / serverPort / subdomain 或 publicUrl）——在 service-tunnels 面板或本扩展设置 tunnelParams.frpc 里配置" onclick="window.__aitiExpose && window.__aitiExpose('tunnel:frpc')" style="background:transparent;color:var(--text);border:1px solid var(--border);padding:6px 12px;border-radius:6px;cursor:pointer;margin:0 6px 6px 0">tunnel · frpc</button>` +
        `<button title="需要 natapp authtoken（国内网络友好）——在 service-tunnels 面板或 settings.tunnelParams.natapp 里配置" onclick="window.__aitiExpose && window.__aitiExpose('tunnel:natapp')" style="background:transparent;color:var(--text);border:1px solid var(--border);padding:6px 12px;border-radius:6px;cursor:pointer;margin:0 6px 6px 0">tunnel · natapp</button>` +
        `<button title="需要 SSH server" onclick="window.__aitiExpose && window.__aitiExpose('tunnel:ssh')" style="background:transparent;color:var(--text);border:1px solid var(--border);padding:6px 12px;border-radius:6px;cursor:pointer;margin:0 6px 6px 0">tunnel · ssh</button>` +
        `<button title="自定义命令隧道" onclick="window.__aitiExpose && window.__aitiExpose('tunnel:command')" style="background:transparent;color:var(--text);border:1px solid var(--border);padding:6px 12px;border-radius:6px;cursor:pointer">tunnel · command</button>` +
        `</div>` +
        `<div id="aiti-expose-status" style="margin-top:8px;font-size:12px;color:var(--text-muted,#8b949e)">${zh ? "选择后助手将以该方式暴露一个公网可达地址。需要参数的 provider（frpc / ngrok / natapp）会带上已保存的 tunnel 配置或 settings.tunnelParams 里的参数。" : "The assistant will re-expose itself with a publicly reachable URL. Parametric providers (frpc / ngrok / natapp) carry the saved tunnel config or settings.tunnelParams."}</div></div>`
      : ``) +
    `<div style="margin-top:10px;font-size:13px;color:var(--text-muted,#8b949e)">${zh
      ? "打开后点击助手页里的「Trigger upgrade」确认开始升级。地址打不开就配置 expose（tunnel / portmap）换一个公网入口。"
      : "In the assistant window press \"Trigger upgrade\" to confirm. If the address will not open, expose it (tunnel / portmap) for a public entry point."}</div>` +
    `<div style="margin-top:8px;text-align:right"><button onclick="window.__aitiUpdaterClose && window.__aitiUpdaterClose()" title="${zh ? "关闭并停止本次启动的升级助手" : "Close and stop the assistant this launch started"}" style="cursor:pointer;padding:3px 12px">${zh ? "关闭（停止助手）" : "Close (stop assistant)"}</button></div></div>`;
  (window as any).__aitiUpdaterClose = () => void stopAssistantOnCardClose(launchUrl);
  document.body.appendChild(box);
  if (launchUrl) {
    (window as any).__aitiExpose = (mode: string) => {
      const st = document.getElementById("aiti-expose-status");
      if (st) { st.textContent = zh ? "⏳ 正在以 " + mode + " 方式暴露…" : "⏳ exposing via " + mode + "…"; }
      const ph = window.open("about:blank", "_blank");
      try {
        ph?.document.write('<html><head><meta charset="utf-8"><title>' + (zh ? "正在暴露助手端口…" : "Exposing the assistant…") + '</title></head><body style="background:var(--bg,#0d1117);color:var(--text-muted,#8b949e);font:14px/1.6 -apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div>' + (zh ? "⏳ 正在通过 " + mode + " 暴露公网地址（约 10–25 秒）…" : "⏳ Exposing a public URL via " + mode + " (~10-25 s)…") + '</div></body></html>');
      } catch { /* best-effort */ }
      void launchAndShowCandidates(launchUrl, ph, zh, { exposeMode: mode });
    };
  }
}

/** Fallback shown on the MAIN page (never a dead popup): the assistant is up
 *  locally but this network position cannot reach it — surface the candidate
 *  addresses + guidance right where the user clicked. */
function showLaunchFallbackBanner(j: any, zh: boolean): void {
  const rows = (j?.urls || []).map((u: any) =>
    `<div style="margin:2px 0;font-family:monospace">${u.reachable ? "✓" : "✗"} ${u.url}</div>`).join("");
  try { document.getElementById("aiti-updater-launch-fallback")?.remove(); } catch {}
  const box = document.createElement("div");
  box.id = "aiti-updater-launch-fallback";
  box.setAttribute("data-ext-float", "1");
  box.setAttribute("data-ext-float-w", "700");
  box.setAttribute("data-ext-float-h", "420");
  box.innerHTML =
    `<div style="margin:12px auto;max-width:680px;padding:14px 18px;border:1px solid var(--warn,#b45309);background:var(--bg-panel);border-radius:8px">` +
    `<b style="color:var(--warn,#b45309)">⚠ ${zh ? "升级助手已在本机启动，当前网络位置无法访问它" : "Assistant is up locally, unreachable from this network position"}</b>` +
    `<div style="margin-top:8px;font-size:13px">${zh ? "候选地址（请在能访问的设备上打开完成确认）：" : "Candidate addresses (open from a device that can reach them to confirm):"}${rows}</div>` +
    `<div style="margin-top:8px;font-size:12px;color:var(--text-muted,#8b949e)">${zh ? "提示：配置 expose（tunnel / portmap）可获得公网可达地址；或停止助手后重试。" : "Tip: configure expose (tunnel / portmap) for a public URL, or stop the assistant and retry."}</div>` +
    `<div style="margin-top:8px;text-align:right"><button onclick="window.__aitiUpdaterClose && window.__aitiUpdaterClose()" title="${zh ? "关闭并停止本次启动的升级助手" : "Close and stop the assistant this launch started"}" style="cursor:pointer;padding:3px 12px">${zh ? "关闭（停止助手）" : "Close (stop assistant)"}</button></div></div>`;
  document.body.appendChild(box);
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
  ctx.registerExtService?.("aiti-updater.launch-and-show", async (opts?: { exposeMode?: string; config?: string }) => {
    const zh = /^zh/i.test(navigator.language || "");
    await launchAndShowCandidates(apiUrl(EXT_API + "/launch"), null, zh, { exposeMode: opts?.exposeMode, config: opts?.config });
    return { ok: true };
  });

  // Toolbar entry: opens the panel through the aiti-float present state machine
  // (data-ext-float="1" on the panel root is already picked up by aiti-float;
  // graceful no-op when float is absent).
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
        onClick: () => {
          const f = (typeof window !== "undefined") && (window as any).__piweFloat;
          if (f && typeof f.present === "function") f.present(UPDATER_KEY, "open");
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

  ctx.registerItems?.("dialogs", [
    { id: "aiti-updater-panel", render: UpdaterPanelSlot },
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
      try { extSvc("pi-web.toast")?.show?.(t("升级完成（v{version}）—— 刷新页面查看新版本", { version: String(d.version) }), { ms: 8000 }); } catch {}
    }
  });

  try { console.log("[aiti-updater] client mounted (upgrade panel slot)"); } catch {}
  return () => {};
}
