/**
 * BotChannelsColumn — right column of the "Open on phone" card: IM bot channels.
 *
 * Data plane: aiti-channels bot-meta (dynamic platform/agent list) + bots (bound
 * bots). Tapping a platform preselects it in the panel wizard (openBots); tapping
 * a bound bot opens the panel.
 *
 * The column is ALWAYS rendered and every state carries its next action — never a
 * silent blank (2026-11-29 report: while aiti-channels was absent or its instance
 * was down, the column showed a bare title with nothing under it, so there was no
 * way to tell what to install or where to click):
 *   loading    → probing
 *   absent     → extension not installed   → "Install extension" (extman, preselected)
 *   disabled   → extension disabled        → "Enable"
 *   failed     → extension failed to load  → "Open ext manager"
 *   needBin    → cc-connect not installed  → "Go install" (IM Channels panel, System)
 *   needConfig → instance has no config    → "Go set up" (same panel)
 *   stopped    → ready but not running     → "Start" (POST start, brings it up in place)
 *   ready      → bound bots + all platform chips
 */
import { useState, useEffect, useRef } from "react";
import { useI18n, apiUrl, extSvc, ensureMaterialized } from "./host-shim";

type BotRow = { name: string; platforms: string[]; bound: boolean };

type Phase =
  | "loading"     // first probe
  | "absent"      // aiti-channels not installed
  | "disabled"    // installed but listed in disabled-extensions.json
  | "failed"      // installed but not loaded / API unreachable
  | "needBin"     // extension present, cc-connect binary missing
  | "needConfig"  // cc-connect present, instance has no config yet
  | "stopped"     // instance ready but not running
  | "ready";      // instance running: bots + platforms

type Snapshot = { phase: Phase; bots: BotRow[]; platforms: string[]; note: string };

const INITIAL: Snapshot = { phase: "loading", bots: [], platforms: [], note: "" };

export function BotChannelsColumn() {
  const { t } = useI18n();
  const [state, setState] = useState<Snapshot>(INITIAL);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  // generation counter: a newer probe supersedes an older in-flight one (React
  // StrictMode double-mounts effects in dev — a boolean "alive" flag would keep
  // the second probe's result from ever landing and the column would stay at
  // "checking…" forever).
  const genRef = useRef(0);
  const mounted = useRef(true);

  /** one probe round: framework status decides installed/disabled/failed, the
   *  bot API carries bots + running, /status carries bin/config presence (only
   *  fetched when stopped — the ready path stays at two requests). */
  const probe = async () => {
    const gen = ++genRef.current;
    const fresh = () => mounted.current && gen === genRef.current;
    const get = async (path: string): Promise<any> => {
      try {
        const r = await fetch(apiUrl(path), { cache: "no-store", signal: AbortSignal.timeout(6000) });
        if (!r.ok) return null;
        return await r.json();
      } catch { return null; }
    };
    const [framework, botsData] = await Promise.all([
      get("/api/extensions/status"),
      get("/api/extensions/aiti-channels/bots"),
    ]);
    if (!fresh()) return;
    if (botsData && botsData.ok) {
      const bots: BotRow[] = [...(botsData.bots || []), ...(botsData.configOnly || [])].map((b: any) => ({
        name: b.name, platforms: b.platforms || [], bound: !!b.bound,
      }));
      if (!botsData.running) {
        const st = await get("/api/extensions/aiti-channels/status");
        if (!fresh()) return;
        const phase: Phase = st && st.existsBin === false ? "needBin" : st && st.existsConfig === false ? "needConfig" : "stopped";
        setState({ phase, bots, platforms: [], note: String(botsData.mgmtError || st?.mgmtError || "") });
        return;
      }
      const meta = await get("/api/extensions/aiti-channels/bot-meta");
      if (!fresh()) return;
      setState({ phase: "ready", bots, platforms: Array.isArray(meta?.platforms) ? meta.platforms : [], note: "" });
      return;
    }
    // bot API unusable → say why (framework status knows installed/enabled/loaded)
    const entry = framework?.extensions?.["aiti-channels"] as { enabled?: boolean; loaded?: boolean; error?: string } | undefined;
    if (!fresh()) return;
    if (entry) {
      setState({ phase: entry.enabled === false ? "disabled" : "failed", bots: [], platforms: [], note: String(entry.error || "") });
      return;
    }
    setState({ phase: "absent", bots: [], platforms: [], note: "" });
  };

  useEffect(() => {
    mounted.current = true;
    void probe();
    return () => { mounted.current = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /** open the aiti-channels panel (LAZY extension: its client service only
   *  registers after the UI first loads → always materialize first, or the click
   *  silently does nothing). `tab` deep-links to a specific panel tab. */
  const openPanel = async (tab?: string): Promise<boolean> => {
    type Svc = { openBots?: (platform?: string) => void; openTab?: (tab: string) => void };
    let svc = extSvc<Svc>("aiti-channels.ui");
    if (!svc) {
      const mat = ensureMaterialized("aiti-channels");
      if (mat) { try { await mat; } catch { /* materialization failure → svc stays empty */ } }
      svc = extSvc<Svc>("aiti-channels.ui");
    }
    if (tab && typeof svc?.openTab === "function") { svc.openTab(tab); return true; }
    if (typeof svc?.openBots === "function") { svc.openBots(); return true; }
    return false;
  };

  const openBots = async (platform?: string) => {
    setErr("");
    type Svc = { openBots?: (platform?: string) => void };
    let svc = extSvc<Svc>("aiti-channels.ui");
    if (!svc) {
      const mat = ensureMaterialized("aiti-channels");
      if (mat) { try { await mat; } catch { /* svc stays empty */ } }
      svc = extSvc<Svc>("aiti-channels.ui");
    }
    if (typeof svc?.openBots === "function") { svc.openBots(platform); return; }
    // aiti-channels truly absent (not installed) → tell the user instead of a dead click
    setErr(t("mobile.botsNeedChannels"));
  };

  /** extension manager, preselected on aiti-channels (install / enable / inspect). */
  const openExtman = async (): Promise<boolean> => {
    const key = "aiti-extman.open";
    let fn = extSvc<(id?: string) => void>(key);
    if (typeof fn !== "function") {
      const mat = ensureMaterialized("aiti-extman");
      if (mat) { try { await mat; } catch { /* extman absent too */ } }
      fn = extSvc<(id?: string) => void>(key);
    }
    if (typeof fn !== "function") return false;
    fn("aiti-channels");
    return true;
  };

  const startInstance = async () => {
    setBusy(true); setErr(""); setMsg("");
    try {
      const r = await fetch(apiUrl("/api/extensions/aiti-channels/start"), {
        method: "POST", headers: { "content-type": "application/json" },
        signal: AbortSignal.timeout(30000),
      });
      const d = await r.json();
      if (!d.ok) throw new Error(d.error || `HTTP ${r.status}`);
      setMsg(d.note || t("mobile.botsStarted"));
      await probe();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  };

  const doAddPlatform = async (project: string, platform: string) => {
    setBusy(true); setErr(""); setMsg("");
    try {
      const r = await fetch(apiUrl("/api/extensions/aiti-channels/bot-create-token"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ project, type: platform, options: {}, agent_type: "piweb" }),
        signal: AbortSignal.timeout(30000),
      });
      const d = await r.json();
      if (!d.ok && d.status !== 201) throw new Error(d.error || `HTTP ${r.status}`);
      setMsg(`${project} + ${platform} ✓`);
      await probe();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  };

  if (state.phase === "loading") {
    return <div style={{ fontSize: 11, color: "var(--text-muted)", padding: "10px 0" }}>{t("mobile.botsLoading")}</div>;
  }

  const btn: React.CSSProperties = { padding: "7px 10px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text)", fontSize: 12, cursor: "pointer", textAlign: "left" };
  const chip: React.CSSProperties = { ...btn, fontSize: 11, padding: "5px 9px", textAlign: "center" };
  const hint: React.CSSProperties = { fontSize: 11, color: "var(--text-muted)", lineHeight: 1.7, wordBreak: "break-word" };
  const ctaStyle: React.CSSProperties = { ...btn, background: "var(--accent)", borderColor: "var(--accent)", color: "#fff", fontWeight: 600 };
  const heading = <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text)" }}>{t("mobile.botChannels")}</div>;
  const feedback = (
    <>
      {err && <div style={{ fontSize: 11, color: "#ef4444", wordBreak: "break-all" }}>{err}</div>}
      {msg && <div style={{ fontSize: 11, color: "#16a34a" }}>{msg}</div>}
    </>
  );

  // —— not ready: title + state explanation + the next action (install/enable/setup/start) ——
  if (state.phase !== "ready") {
    const go = (fn: () => Promise<boolean>, failKey: string) => () => { void (async () => { if (!(await fn())) setErr(t(failKey)); })(); };
    const action: { label: string; run: () => void } =
      state.phase === "absent" ? { label: t("mobile.botsInstallExt"), run: go(openExtman, "mobile.botsNoExtman") }
      : state.phase === "disabled" ? { label: t("mobile.botsEnableExt"), run: go(openExtman, "mobile.botsNoExtman") }
      : state.phase === "failed" ? { label: t("mobile.botsOpenExtman"), run: go(openExtman, "mobile.botsNoExtman") }
      : state.phase === "needBin" ? { label: t("mobile.botsGoInstall"), run: go(() => openPanel("system"), "mobile.botsNeedChannels") }
      : state.phase === "needConfig" ? { label: t("mobile.botsGoSetup"), run: go(() => openPanel("system"), "mobile.botsNeedChannels") }
      : { label: t("mobile.botsStart"), run: () => void startInstance() };
    const text =
      state.phase === "absent" ? t("mobile.botsNotInstalled")
      : state.phase === "disabled" ? t("mobile.botsDisabled")
      : state.phase === "failed" ? t("mobile.botsFailed")
      : state.phase === "needBin" ? t("mobile.botsNoBin")
      : state.phase === "needConfig" ? t("mobile.botsNoConfig")
      : t("mobile.botsNotRunning");
    const canOpenPanel = state.phase === "needBin" || state.phase === "needConfig" || state.phase === "stopped";
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {heading}
        <div style={hint}>{text}</div>
        {state.note && <div style={{ ...hint, fontFamily: "var(--font-mono)", fontSize: 10 }}>{state.note}</div>}
        {feedback}
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button type="button" style={ctaStyle} disabled={busy} onClick={action.run}>
            {busy ? t("mobile.botsStarting") : action.label}
          </button>
          {canOpenPanel && (
            <button type="button" style={btn} onClick={go(() => openPanel(), "mobile.botsNeedChannels")}>{t("mobile.botsOpenPanel")}</button>
          )}
        </div>
      </div>
    );
  }

  const bound = state.bots.filter((b) => b.bound);
  const unbound = state.bots.filter((b) => !b.bound);

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, height: "100%" }}>
      <button type="button" onClick={() => void openBots()}
        style={{ fontSize: 13, fontWeight: 600, color: "var(--text)", background: "none", border: "none", cursor: "pointer", textAlign: "left", padding: 0 }}>
        {t("mobile.botChannels")}
      </button>
      {feedback}

      {/* bound bots */}
      {bound.map((b) => (
        <button key={b.name} type="button" style={{ ...btn, display: "flex", alignItems: "center", gap: 6 }}
          onClick={() => void openBots()}>
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
            {b.platforms.join("/") || "—"}
            {" · "}{b.name}
          </span>
          <span style={{ fontSize: 10, color: "#16a34a", flexShrink: 0 }}>✓</span>
        </button>
      ))}

      {/* platform chips — all cc-connect platforms, tap = open panel wizard preselected */}
      {state.platforms.length > 0 ? (
        <>
          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>{t("mobile.createBotOn")}</div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", maxHeight: 220, overflowY: "auto" }}>
            {state.platforms.map((p) => (
              <button key={p} type="button" style={{ ...chip }}
                onClick={() => void openBots(p)}>{p}</button>
            ))}
          </div>
        </>
      ) : (
        // running but no platform list back (mgmt hiccup / fresh install)
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={hint}>{t("mobile.botsNoPlatforms")}</div>
          <button type="button" style={{ ...btn, alignSelf: "flex-start" }}
            onClick={go(() => openPanel("bots"), "mobile.botsNeedChannels")}>{t("mobile.botsOpenPanel")}</button>
        </div>
      )}

      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        {unbound.map((b) => (
          <button key={b.name} type="button" style={{ ...chip, fontSize: 10 }}
            onClick={() => void doAddPlatform(b.name, b.platforms[0] || "telegram")}>{`+ ${b.name}`}</button>
        ))}
      </div>
    </div>
  );
}
