/**
 * aiti-ui-env · composer session-display picker (eager: composer row must settle before paint).
 *
 * Kept in its own small module so the thin entry chunk can import it without pulling
 * the heavy environment dialog / VNC / preview panel code.
 */
import { useEffect, useRef, useState } from "react";
import { apiUrl, currentLocale, t } from "./host-shim";
import { getPendingDisplay, setPendingDisplay, type PendingDisplay } from "./new-session-display";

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

export function SessionDisplayPicker(props: { sessionId?: string | null; isMobile?: boolean }) {
  const sessionId = props.sessionId ?? null;
  const [supported, setSupported] = useState<boolean | null>(null);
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

  async function load() {
    try {
      if (!sessionId) {
        // New-session page: no binding exists yet. The picker stages the choice
        // (new-session-display.ts) and the newSessionPreparers entry ships it with
        // the creation request, so the host applies it before the first spawn.
        const status = await fetch(api("/api/extensions/aiti-ui-env/status"), { cache: "no-store" })
          .then((r) => r.json()).catch(() => null);
        // Same capability check as the in-session branch: Windows lists
        // monitors and stages `win:<n>`, Linux lists X11 screens.
        const winMode = status?.multiDisplay?.capabilities?.monitors === true;
        setWinMode(winMode);
        const ok = winMode
          ? status?.multiDisplay?.capabilities?.monitorBinding === true
          : status?.multiDisplay?.supported === true;
        setSupported(ok);
        if (!ok) return;
        setDisplays(Array.isArray(status?.displays) ? status.displays : []);
        setDesktopDisplay(String(status?.desktop?.display || ""));
        setDesktopAvailable(status?.desktop?.available !== false);
        setDelayed(false);
        setCurrent(getPendingDisplay() ?? "default");
        return;
      }
      const [hostRes, statusRes, hostingRes] = await Promise.all([
        fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/display`), { cache: "no-store" }),
        fetch(api("/api/extensions/aiti-ui-env/status?refresh=1"), { cache: "no-store" }),
        fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/hosting`), { cache: "no-store" }).catch(() => null),
      ]);
      const host = await hostRes.json().catch(() => null);
      const status = await statusRes.json().catch(() => null);
      const hosting = hostingRes ? await hostingRes.json().catch(() => null) : null;
      const hostingMode = hosting?.mode ?? hosting?.nextStartMode;
      // External/TUI sessions have their own spawn path; hide the picker rather than
      // offer a no-op. Pi subprocess/detached sessions are supported, but their env is
      // fixed at spawn time, so a change there applies after the session restarts.
      const injectable = !hosting || (hosting.agent === "pi" && !["external", "tui-bridge"].includes(String(hostingMode)));
      const winMode = status?.multiDisplay?.capabilities?.monitors === true;
      setWinMode(winMode);
      const ok = injectable && host?.supported !== false
        && (winMode ? status?.multiDisplay?.capabilities?.monitorBinding === true : status?.multiDisplay?.supported === true);
      setDelayed(["subprocess", "subprocess-detached"].includes(String(hostingMode)));
      setSupported(ok);
      if (!ok) return;
      setDisplays(Array.isArray(status?.displays) ? status.displays : []);
      setDesktopDisplay(String(status?.desktop?.display || ""));
      setDesktopAvailable(status?.desktop?.available !== false);
      const value = host?.display;
      setCurrent(value === "default" || value === undefined ? "default" : value === "sys" ? "sys" : typeof value === "string" && value.startsWith("win:") ? value : Number(value));
    } catch {
      // A failed probe is "unsupported" for this button: stay invisible (and
      // drop the probing placeholder) instead of retrying forever.
      setSupported(false);
    }
  }

  useEffect(() => {
    // A session now exists: the staged choice has been handed to creation (or
    // never will be) — from here on the real binding is authoritative.
    if (sessionId) setPendingDisplay(null);
    void load();
  }, [sessionId]);

  async function choose(value: PendingDisplay) {
    if (!sessionId) {
      // Staged for the session about to be created (see new-session-display.ts).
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
      setOpen(false);
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(false); }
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

  if (supported === false) return null;
  // Probing (supported === null): the status request can take seconds, and a
  // 0-width item that pops in later re-wraps the whole composer action row under
  // the user's thumb. Reserve the final footprint now (same text, padding, border
  // and height, dimmed + disabled) and only swap the color when the probe lands.
  if (supported === null) {
    return (
      <span style={{ position: "relative", display: "inline-flex" }}>
        <button type="button" disabled data-session-display-pending="1"
          aria-label={t("会话显示环境")} title={t("会话显示环境")}
          style={{ width: 24, height: 28, border: "none", background: "none", color: C.muted, cursor: "default", display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0, opacity: 0.5 }}>
          <Ic size={15} paths={ICONS.monitor} />
        </button>
      </span>
    );
  }
  const mode: "auto" | "sys" | "virtual" = current === "default" ? "auto" : current === "sys" ? "sys" : "virtual";
  const color = mode === "auto" ? "#94a3b8" : mode === "sys" ? "#22c55e" : "#a5b4fc";
  const winLabel = typeof current === "string" && current.startsWith("win:") ? "#" + current.slice(4) : null;
  const label = mode === "auto" ? t("跟随默认") : mode === "sys" ? t("系统桌面") + (desktopDisplay ? " " + desktopDisplay : "") : (winLabel ?? ":" + current);
  // Before a session exists the choice is only staged for creation: say so in the title.
  const pendingHint = !sessionId && current !== "default" ? " · " + t("待应用") : "";
  return (
    <span style={{ position: "relative", display: "inline-flex" }}>
      <button ref={btnRef} type="button" data-session-display="1" data-session-display-mode={mode} onClick={toggle}
        aria-label={t("会话显示环境")} title={t("会话显示环境") + " · " + label + pendingHint}
        onMouseEnter={(e) => { e.currentTarget.style.background = "var(--bg-hover, rgba(128,128,128,0.12))"; }}
        onMouseLeave={(e) => { e.currentTarget.style.background = "none"; }}
        style={{ width: 24, height: 28, border: "none", background: "none", borderRadius: 9, color, cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center", position: "relative", flexShrink: 0, transition: "background 0.12s" }}>
        <Ic size={15} paths={ICONS.monitor} />
      </button>
      {open ? (
        <>
          <div onClick={() => setOpen(false)} style={{ position: "fixed", inset: 0, zIndex: 1199 }} />
          <div style={{ position: "fixed", left: pos?.left ?? 8, bottom: pos?.bottom ?? 48, zIndex: 1200, width: 232, maxHeight: 320, overflowY: "auto", background: C.panel, border: "1px solid " + C.border, borderRadius: 8, boxShadow: "0 6px 18px rgba(0,0,0,0.18)", padding: 4 }}>
            {(() => {
              const row = (selected: boolean): Record<string, unknown> => ({
                display: "flex", alignItems: "center", gap: 6, width: "100%", textAlign: "left",
                padding: "6px 8px", borderRadius: 6, border: "none",
                background: selected ? C.panel2 : "transparent", color: C.text,
                cursor: "pointer", fontSize: 12,
              });
              return (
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
                  <div style={{ height: 1, background: C.border, margin: "3px 4px" }} />
                  <button onClick={() => void createAndChoose()} disabled={busy} style={row(false)}>
                    {busy ? t("处理中…") : t("+ 新建虚拟屏")}
                  </button>
                </>
              );
            })()}
            {err ? <div style={{ fontSize: 10, color: C.bad, padding: "4px 8px" }}>{err}</div> : null}
            <div style={{ fontSize: 9.5, color: C.dim, padding: "4px 8px 2px", lineHeight: 1.45 }}>{!sessionId ? t("新会话创建时生效（首个 bash / pi 子进程）") : t("对之后启动的 bash / MCP 生效；已打开的浏览器不迁移")}</div>
            {delayed ? <div style={{ fontSize: 9.5, color: C.dim, padding: "0 8px 3px", lineHeight: 1.45 }}>{t("子进程/跨重启会话：重启后生效")}</div> : null}
          </div>
        </>
      ) : null}
    </span>
  );
}
