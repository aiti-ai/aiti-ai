/**
 * aiti-ui-env · composer session environment picker (desktop + browser).
 *
 * Eager: the composer row must settle before paint. The desktop section keeps the
 * existing display binding behavior; the browser section adds a per-session browser
 * choice backed by /api/sessions/:id/browser + /api/browser-settings. The browser
 * section renders on every platform (desktop display support is separate).
 */
import { useEffect, useRef, useState } from "react";
import { apiUrl, currentLocale, t } from "./host-shim";
import {
  getPendingDisplay, setPendingDisplay,
  getPendingBrowser, setPendingBrowser,
  getPendingHeaded, setPendingHeaded,
  type PendingDisplay, type PendingBrowser, type PendingHeaded,
} from "./new-session-display";
import { BrowserSettingsDialog, browserDisplayName } from "./browser-settings-dialog";

const C = {
  panel: "var(--bg-panel, #1a1a22)",
  panel2: "var(--bg-hover, rgba(128,128,128,0.08))",
  border: "var(--border)",
  text: "var(--text)",
  muted: "var(--text-muted)",
  dim: "var(--text-dim)",
  bad: "var(--danger, #ef4444)",
};

function api(path: string): string {
  const sep = path.includes("?") ? "&" : "?";
  return apiUrl(path + sep + "locale=" + encodeURIComponent(currentLocale()));
}

const Ic = ({ size, paths }: { size: number; paths: string[] }) => (
  <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor"
    strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
    {paths.map((d, i) => <path key={i} d={d} />)}
  </svg>
);
const ICONS = {
  monitor: ["M2 3h20a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H2a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z", "M8 21h8", "M12 17v4"],
};

type BrowserSettingsClient = {
  default: string;
  custom: Array<{ id: string; label: string; path: string; family: string }>;
  headed?: boolean;
};

const BUILTIN_BROWSERS = ["auto", "msedge", "chrome", "chromium", "firefox"] as const;

export function SessionDisplayPicker(props: { sessionId?: string | null; isMobile?: boolean }) {
  const sessionId = props.sessionId ?? null;
  const [displaySupported, setDisplaySupported] = useState<boolean | null>(null);
  const [browserSupported, setBrowserSupported] = useState<boolean | null>(null);
  const [injectable, setInjectable] = useState(true);
  const [browserInjectable, setBrowserInjectable] = useState(true);
  const [open, setOpen] = useState(false);
  const [displays, setDisplays] = useState<any[]>([]);
  const [current, setCurrent] = useState<"default" | "sys" | number | string>("default");
  // Windows: the binding is a monitor id (`win:<n>`) and the list is monitors, not X11 screens.
  const [winMode, setWinMode] = useState(false);
  const [desktopDisplay, setDesktopDisplay] = useState("");
  const [desktopAvailable, setDesktopAvailable] = useState(true);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [delayed, setDelayed] = useState(false);
  const btnRef = useRef<HTMLButtonElement | null>(null);
  const [pos, setPos] = useState<{ left: number; bottom: number } | null>(null);
  const [browserSettings, setBrowserSettings] = useState<BrowserSettingsClient | null>(null);
  const [currentBrowser, setCurrentBrowser] = useState<string>("default");
  const [currentHeaded, setCurrentHeaded] = useState<"default" | "headed" | "headless">("default");
  const [globalHeaded, setGlobalHeaded] = useState(false);
  const [pendingHeaded, setPendingHeadedState] = useState<PendingHeaded | null>(() => getPendingHeaded());
  const [browserDialog, setBrowserDialog] = useState(false);
  const [restartAsk, setRestartAsk] = useState(false);
  const [restarting, setRestarting] = useState(false);

  async function load() {
    try {
      const bsPromise = fetch(apiUrl("/api/browser-settings"), { cache: "no-store" })
        .then((r) => (r.ok ? r.json() : null)).catch(() => null);
      if (!sessionId) {
        // New-session page: no binding exists yet. The picker stages the choice
        // and the newSessionPreparers entry ships it with the creation request.
        const [status, bs] = await Promise.all([
          fetch(api("/api/extensions/aiti-ui-env/status"), { cache: "no-store" }).then((r) => r.json()).catch(() => null),
          bsPromise,
        ]);
        const winMode = status?.multiDisplay?.capabilities?.monitors === true;
        setWinMode(winMode);
        const ok = winMode
          ? status?.multiDisplay?.capabilities?.monitorBinding === true
          : status?.multiDisplay?.supported === true;
        setDisplaySupported(ok);
        if (ok) {
          setDisplays(Array.isArray(status?.displays) ? status.displays : []);
          setDesktopDisplay(String(status?.desktop?.display || ""));
          setDesktopAvailable(status?.desktop?.available !== false);
          setDelayed(false);
          setCurrent(getPendingDisplay() ?? "default");
        }
        if (bs?.ok) {
          setBrowserSettings({ default: String(bs.default || "auto"), custom: Array.isArray(bs.custom) ? bs.custom : [], headed: bs.headed === true });
          setBrowserSupported(true);
          setCurrentBrowser(getPendingBrowser() ?? "default");
          const staged = getPendingHeaded();
          setPendingHeadedState(staged);
          setCurrentHeaded(staged ?? "default");
          setGlobalHeaded(bs.headed === true);
        } else {
          setBrowserSupported(false);
        }
        return;
      }
      const [hostRes, statusRes, hostingRes, bs, sb] = await Promise.all([
        fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/display`), { cache: "no-store" }),
        fetch(api("/api/extensions/aiti-ui-env/status?refresh=1"), { cache: "no-store" }),
        fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/hosting`), { cache: "no-store" }).catch(() => null),
        bsPromise,
        fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/browser`), { cache: "no-store" })
          .then((r) => r.json()).catch(() => null),
      ]);
      const host = await hostRes.json().catch(() => null);
      const status = await statusRes.json().catch(() => null);
      const hosting = hostingRes ? await hostingRes.json().catch(() => null) : null;
      const hostingMode = hosting?.mode ?? hosting?.nextStartMode;
      // External/TUI sessions have their own spawn path; hide the per-session choice
      // rather than offer a no-op. Pi subprocess/detached sessions are supported, but
      // their env is fixed at spawn time, so a change there applies after restart.
      const injectableNow = !hosting || (hosting.agent === "pi" && !["external", "tui-bridge"].includes(String(hostingMode)));
      setInjectable(injectableNow);
      // Browser overrides work for pi sessions and provider-backed external agents on
      // their next spawn/resume; TUI-bridge/external attach sessions cannot be injected.
      const browserInjectableNow = !hosting || !["tui-bridge", "external"].includes(String(hostingMode));
      setBrowserInjectable(browserInjectableNow);
      const winMode = status?.multiDisplay?.capabilities?.monitors === true;
      setWinMode(winMode);
      const ok = injectableNow && host?.supported !== false
        && (winMode ? status?.multiDisplay?.capabilities?.monitorBinding === true : status?.multiDisplay?.supported === true);
      setDelayed(["subprocess", "subprocess-detached"].includes(String(hostingMode)));
      setDisplaySupported(ok);
      if (ok) {
        setDisplays(Array.isArray(status?.displays) ? status.displays : []);
        setDesktopDisplay(String(status?.desktop?.display || ""));
        setDesktopAvailable(status?.desktop?.available !== false);
        const value = host?.display;
        setCurrent(value === "default" || value === undefined ? "default" : value === "sys" ? "sys" : typeof value === "string" && value.startsWith("win:") ? value : Number(value));
      }
      if (bs?.ok) {
        setBrowserSettings({ default: String(bs.default || "auto"), custom: Array.isArray(bs.custom) ? bs.custom : [], headed: bs.headed === true });
        setBrowserSupported(true);
        setCurrentBrowser(sb?.ok ? String(sb.browser || "default") : "default");
        setCurrentHeaded(sb?.ok ? (sb.headed === true ? "headed" : sb.headed === false ? "headless" : "default") : "default");
        setGlobalHeaded(bs.headed === true);
      } else {
        setBrowserSupported(false);
      }
    } catch {
      // A failed probe is "unsupported" for this button: stay invisible instead of retrying forever.
      setDisplaySupported(false);
      setBrowserSupported(false);
    }
  }

  useEffect(() => {
    // A session now exists: staged choices have been handed to creation (or never will be).
    if (sessionId) {
      setPendingDisplay(null);
      setPendingBrowser(null);
      setPendingHeaded(null);
      setPendingHeadedState(null);
    }
    void load();
  }, [sessionId]);

  async function choose(value: PendingDisplay) {
    if (!sessionId) {
      setPendingDisplay(value);
      setCurrent(value);
      setErr(null);
      setOpen(false);
      return;
    }
    setBusy(true); setErr(null);
    try {
      const r = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/display`), {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ display: value }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || "HTTP " + r.status);
      setCurrent(d.display === "default" ? "default" : d.display === "sys" ? "sys" : typeof d.display === "string" && d.display.startsWith("win:") ? d.display : Number(d.display));
      closeWithRestartAsk();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
  }

  async function chooseBrowser(value: PendingBrowser) {
    if (!sessionId) {
      setPendingBrowser(value);
      setCurrentBrowser(value);
      setErr(null);
      setOpen(false);
      return;
    }
    setBusy(true); setErr(null);
    try {
      const r = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/browser`), {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ browser: value }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || "HTTP " + r.status);
      setCurrentBrowser(String(d.browser || value));
      closeWithRestartAsk();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
  }

  async function chooseHeaded(value: "default" | "headed" | "headless") {
    if (!sessionId) {
      const staged = value === "default" ? null : value;
      setPendingHeaded(staged);
      setPendingHeadedState(staged);
      setCurrentHeaded(value);
      setErr(null);
      setOpen(false);
      return;
    }
    setBusy(true); setErr(null);
    try {
      const r = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/browser`), {
        method: "PUT", headers: { "content-type": "application/json" },
        body: JSON.stringify({ headed: value === "default" ? null : value === "headed" }),
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || !d.ok) throw new Error(d.error || "HTTP " + r.status);
      setCurrentHeaded(d.headed === true ? "headed" : d.headed === false ? "headless" : "default");
      closeWithRestartAsk();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
  }

  /** Subprocess/detached sessions carry their env from spawn time: after a saved
   *  change, offer the same process-level stop the agent badge exposes (DELETE
   *  hosting) so the next use respawns with the new environment. */
  function closeWithRestartAsk() {
    setOpen(false);
    if (delayed) setRestartAsk(true);
  }

  async function stopProcessNow() {
    if (!sessionId) return;
    setRestarting(true); setErr(null);
    try {
      const r = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/hosting`), {
        method: "DELETE", headers: { accept: "application/json" },
      });
      const d = await r.json().catch(() => ({}));
      if (!r.ok || d?.ok === false) throw new Error(d?.error || "HTTP " + r.status);
      setRestartAsk(false);
      void load();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setRestarting(false); }
  }

  async function createAndChoose() {
    setBusy(true); setErr(null);
    try {
      const a = await fetch(api("/api/extensions/aiti-ui-env/headless"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "acquire", fresh: true, label: "session" }),
      }).then((r) => r.json()).catch(() => null);
      if (!a?.ok || !a.num) throw new Error(a?.hint || a?.error || "no free display");
      await choose(winMode ? (`win:${a.num}` as const) : a.num);
      await load();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
  }

  function toggle() {
    const next = !open;
    if (next && btnRef.current) {
      const r = btnRef.current.getBoundingClientRect();
      setPos({ left: Math.max(8, Math.min(r.left, window.innerWidth - 268)), bottom: window.innerHeight - r.top + 8 });
    }
    setOpen(next);
    if (next) void load();
  }

  if (displaySupported === false && browserSupported === false) return null;
  // Probing: reserve the final footprint now (same size/text as the final icon button).
  if (displaySupported === null || browserSupported === null) {
    return (
      <span style={{ position: "relative", display: "inline-flex" }}>
        <button type="button" disabled data-session-display-pending="1"
          aria-label={t("会话环境")} title={t("会话环境")}
          style={{ width: 24, height: 28, border: "none", background: "none", color: C.muted, cursor: "default", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, opacity: 0.5 }}>
          <Ic size={15} paths={ICONS.monitor} />
        </button>
      </span>
    );
  }
  const mode: "auto" | "sys" | "virtual" = current === "default" ? "auto" : current === "sys" ? "sys" : "virtual";
  const displayColor = mode === "auto" ? "#94a3b8" : mode === "sys" ? "#22c55e" : "#a5b4fc";
  const color = displaySupported ? displayColor : "#94a3b8";
  const winLabel = typeof current === "string" && current.startsWith("win:") ? "#" + current.slice(4) : null;
  const displayLabel = mode === "auto" ? t("跟随默认") : mode === "sys" ? t("系统桌面") + (desktopDisplay ? " " + desktopDisplay : "") : (winLabel ?? ":" + current);
  const browserLabel = browserDisplayName(currentBrowser, browserSettings);
  const activeHeaded = sessionId ? currentHeaded : (pendingHeaded ?? "default");
  const headedLabel = activeHeaded === "headed" ? t("显示窗口") : activeHeaded === "headless" ? t("无头") : "";
  const title = t("会话环境") + " · " + (displaySupported ? displayLabel + " · " : "") + t("浏览器") + ": " + browserLabel
    + (activeHeaded !== "default" ? " · " + headedLabel : "")
    + (!sessionId && (current !== "default" || currentBrowser !== "default" || pendingHeaded) ? " · " + t("待应用") : "");
  const row = (selected: boolean): Record<string, unknown> => ({
    display: "flex", alignItems: "center", gap: 6, width: "100%", textAlign: "left",
    padding: "6px 8px", borderRadius: 6, border: "none",
    background: selected ? C.panel2 : "transparent", color: C.text,
    cursor: "pointer", fontSize: 12,
  });
  const browserRows: Array<{ value: PendingBrowser; label: string }> = [
    { value: "default", label: t("跟随默认") + (browserSettings?.default ? " (" + browserDisplayName(browserSettings.default, browserSettings) + ")" : "") },
    ...BUILTIN_BROWSERS.map((v) => ({ value: v as PendingBrowser, label: browserDisplayName(v, browserSettings) })),
    ...(browserSettings?.custom || []).map((c) => ({ value: (`custom:${c.id}` as PendingBrowser), label: c.label })),
  ];
  const sectionLabel = (text: string) => (
    <div style={{ fontSize: 10, fontWeight: 700, color: C.dim, padding: "4px 8px 2px", letterSpacing: "0.04em" }}>{text}</div>
  );

  return (
    <span style={{ position: "relative", display: "inline-flex" }}>
      <button ref={btnRef} type="button" data-session-display="1" data-session-display-mode={mode} data-session-browser={currentBrowser} onClick={toggle}
        aria-label={t("会话环境")} title={title}
        onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover, rgba(128,128,128,0.12))"; }}
        onMouseLeave={(e) => { e.currentTarget.style.background = "none"; }}
        style={{ width: 24, height: 28, border: "none", background: "none", borderRadius: 9, color, cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", position: "relative", flexShrink: 0, transition: "background 0.12s" }}>
        <Ic size={15} paths={ICONS.monitor} />
      </button>
      {open ? (
        <>
          <div onClick={() => setOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 1199 }} />
          <div style={{ position: "fixed", left: pos?.left ?? 8, bottom: pos?.bottom ?? 48, zIndex: 1200, width: 248, maxHeight: "min(600px, calc(100vh - 96px))", overflowY: "auto", background: C.panel, border: "1px solid " + C.border, borderRadius: 8, boxShadow: "0 6px 18px rgba(0,0,0,0.18)", padding: 4 }}>
            {displaySupported ? (
              <>
                <button onClick={() => void choose("default")} disabled={busy} style={row(current === "default")}>
                  <span>{t("跟随默认")}</span>
                  {current === "default" ? <span style={{ marginLeft: "auto", color: C.muted }}>✓</span> : null}
                </button>
                {!winMode ? <button onClick={() => void choose("sys")} disabled={busy || !desktopAvailable}
                  title={desktopAvailable ? "" : t("系统桌面不可用")}
                  style={{ ...row(current === "sys"), opacity: desktopAvailable ? 1 : 0.45 }}>
                  <span>{t("系统桌面") + (desktopDisplay ? " " + desktopDisplay : "")}</span>
                  {current === "sys" ? <span style={{ marginLeft: "auto", color: C.muted }}>✓</span> : null}
                </button> : null}
                {displays.map((d: any) => {
                  const value = winMode ? (`win:${d.num}` as const) : Number(d.num);
                  const selected = current === value;
                  return (
                    <button key={d.num} onClick={() => void choose(value)} disabled={busy || !d.running}
                      title={d.running ? "" : t("未启动")}
                      style={{ ...row(selected), opacity: d.running ? 1 : 0.45 }}>
                      <span>{(winMode ? "#" + d.num : ":" + d.num) + (d.isDefault ? " · " + t("默认") : d.label ? " · " + d.label : "")}</span>
                      {selected ? <span style={{ marginLeft: "auto", color: C.muted }}>✓</span> : null}
                    </button>
                  );
                })}
                <button onClick={() => void createAndChoose()} disabled={busy} style={row(false)}>
                  {busy ? t("处理中…") : t("+ 新建虚拟屏")}
                </button>
              </>
            ) : null}
            {displaySupported && browserSupported ? <div style={{ height: 1, background: C.border, margin: "3px 4px" }} /> : null}
            {browserSupported ? (
              <>
                {sectionLabel(t("浏览器"))}
                {sessionId && !browserInjectable ? (
                  <div style={{ fontSize: 10.5, color: C.dim, padding: "4px 8px", lineHeight: 1.45 }}>
                    {t("当前会话不支持会话级浏览器覆盖；请在弹窗修改全局默认或在新会话选择")}
                  </div>
                ) : (
                  browserRows.map((r) => {
                    const selected = currentBrowser === r.value;
                    return (
                      <button key={r.value} onClick={() => void chooseBrowser(r.value)} disabled={busy} style={row(selected)}>
                        <span>{r.label}</span>
                        {selected ? <span style={{ marginLeft: "auto", color: C.muted }}>✓</span> : null}
                      </button>
                    );
                  })
                )}
                <div style={{ height: 1, background: C.border, margin: "3px 4px" }} />
                {sectionLabel(t("浏览器窗口显示"))}
                {sessionId && !browserInjectable ? (
                  <div style={{ fontSize: 10.5, color: C.dim, padding: "4px 8px", lineHeight: 1.45 }}>
                    {t("当前会话不支持会话级浏览器覆盖；请在弹窗修改全局默认或在新会话选择")}
                  </div>
                ) : (
                  [
                    { value: "default" as const, label: t("跟随全局") + " (" + (globalHeaded ? t("显示窗口") : t("无头")) + ")" },
                    { value: "headed" as const, label: t("显示窗口（Headed）") },
                    { value: "headless" as const, label: t("后台运行（Headless）") },
                  ].map((r) => {
                    const selected = activeHeaded === r.value;
                    return (
                      <button key={r.value} onClick={() => void chooseHeaded(r.value)} disabled={busy} style={row(selected)}>
                        <span>{r.label}</span>
                        {selected ? <span style={{ marginLeft: "auto", color: C.muted }}>✓</span> : null}
                      </button>
                    );
                  })
                )}
                <div style={{ height: 1, background: C.border, margin: "3px 4px" }} />
                <button onClick={() => { setOpen(false); setBrowserDialog(true); }} style={row(false)}>
                  {t("⚙ 自定义 / 下载浏览器…")}
                </button>
              </>
            ) : null}
            {err ? <div style={{ fontSize: 10, color: C.bad, padding: "4px 8px" }}>{err}</div> : null}
            <div style={{ fontSize: 9.5, color: C.dim, padding: "4px 8px 2px", lineHeight: 1.45 }}>
              {!sessionId ? t("新会话创建时生效（首个 bash / pi 子进程）") : t("对之后启动的 bash / MCP / 录制 / 导出生效；已打开的浏览器不迁移")}
            </div>
            {sessionId && delayed ? <div style={{ fontSize: 9.5, color: C.dim, padding: "0 8px 3px", lineHeight: 1.45 }}>{t("子进程/跨重启会话：重启后生效")}</div> : null}
          </div>
        </>
      ) : null}
      {restartAsk ? (
        <div style={{ position: "fixed", inset: 0, zIndex: 1300, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 12 }}
          onClick={() => { if (!restarting) setRestartAsk(false); }}>
          <div role="dialog" aria-modal="true" data-modal-dialog="1" tabIndex={-1} aria-label={t("停止进程以应用新环境？")}
            onClick={(e: any) => e.stopPropagation()}
            style={{ width: 400, maxWidth: "92vw", background: C.panel, color: C.text, border: "1px solid " + C.border, borderRadius: 10, boxShadow: "0 14px 40px rgba(0,0,0,0.35)", padding: 14, fontSize: 12, display: "flex", flexDirection: "column", gap: 10 }}>
            <div style={{ fontWeight: 700, fontSize: 13 }}>{t("停止进程以应用新环境？")}</div>
            <div style={{ color: C.muted, lineHeight: 1.55 }}>
              {t("子进程会话的环境在进程启动时固定；已保存的设置需停止当前进程，下次使用时以新环境重启后生效。运行中的回合将被放弃。")}
            </div>
            {err ? <div style={{ color: C.bad, fontSize: 11, wordBreak: "break-word" }}>{err}</div> : null}
            <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
              <button type="button" disabled={restarting}
                onClick={() => setRestartAsk(false)}
                style={{ padding: "5px 10px", borderRadius: 6, border: "1px solid " + C.border, background: "none", color: C.text, cursor: "pointer", fontSize: 12 }}>
                {t("稍后再说")}
              </button>
              <button type="button" disabled={restarting} data-agent-badge-stop="1"
                onClick={() => void stopProcessNow()}
                style={{ padding: "5px 10px", borderRadius: 6, border: "1px solid " + C.bad, background: "none", color: C.bad, cursor: restarting ? "default" : "pointer", fontSize: 12, opacity: restarting ? 0.6 : 1 }}>
                {restarting ? t("停止中…") : t("停止进程")}
              </button>
            </div>
          </div>
        </div>
      ) : null}
      {browserDialog ? <BrowserSettingsDialog sessionId={sessionId} onClose={() => { setBrowserDialog(false); void load(); }} onChanged={() => void load()} /> : null}
    </span>
  );
}
