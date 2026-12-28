/**
 * LaunchCard — the upgrade assistant window (single surface for the whole flow).
 *
 * Owns:
 *   · update state + two-phase actions (version, ① prefetch, ② install & restart) for the
 *     upgrade plan — moved here from the retired aiti-updater float panel
 *   · live launch progress (starting / waiting / still-starting / failed) with retry and
 *     terminal handoff, fed by the aiti-updater.launch-state client service
 *   · assistant identity + port (aiti-updater /last-launch)
 *   · browser-probed candidate addresses + the shared expose section (AuthExposeSection;
 *     proxy mode excluded because the host is the thing being stopped)
 *   · boot log / terminal / stop / close
 *
 * Cross-extension reads are aiti-updater HTTP routes or client services; no polling.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { apiUrl, extSvc, onExtSvcChange, showToast } from "./host-shim";
import { AuthExposeSection } from "./tabs/PortsTab";
import type { ExposeInfo } from "./dialog/types";

const ST_API = "/api/extensions/service-tunnels";
const UPD_API = "/api/extensions/aiti-updater";

/** Present-state key (= rightFileDock composite id "service-tunnels:launch-card"). */
export const LAUNCH_KEY = "service-tunnels:launch-card";

interface Caps { portIdentity?: boolean; exposeModes?: string[]; libVersion?: string }
interface Expose { port?: number; url?: string; mode?: string; auth?: string; name?: string }

type LaunchPhase = "idle" | "starting" | "waiting" | "ready" | "still-starting" | "failed";
interface LaunchState {
  phase: LaunchPhase;
  startedAt?: number;
  cmdSessionId?: string;
  error?: string;
  hint?: string;
  port?: number;
  recommended?: string;
  plan?: string;
}
interface LaunchStateSvc {
  get: () => LaunchState | null;
  subscribe: (cb: () => void) => () => void;
  clear?: () => void;
}

function changelogUrl(): string {
  const lang = (typeof document !== "undefined" && document.documentElement.lang)
    || (typeof navigator !== "undefined" ? navigator.language : "")
    || "";
  return String(lang).toLowerCase().startsWith("zh")
    ? "https://aiti.pw/changelogs/"
    : "https://aiti.pw/en/changelogs/";
}

export function LaunchCard({ t, onClose, embedded = false }: {
  t: (k: string, p?: Record<string, string | number>) => string;
  onClose: () => void;
  /** Docked face (right panel): fills DockBody, no float attrs/border/drag handle/own ✕ */
  embedded?: boolean;
}) {
  const [port, setPort] = useState<number | null>(null);
  const [exposes, setExposes] = useState<Expose[]>([]);
  const [injectSources, setInjectSources] = useState<Array<{ id: string; label: string; description?: string }>>([]);
  const [caps, setCaps] = useState<Caps | null>(null);
  const [basePath, setBasePath] = useState<string | undefined>(undefined);
  const [logs, setLogs] = useState<string[] | null>(null);
  /** Candidate addresses of THIS launch. `ok === null` = still probing from this browser. */
  const [addrs, setAddrs] = useState<Array<{ url: string; ok: boolean | null }>>([]);
  /** Plan of the running assistant (upgrade / restart-service / ...) — drives the title. */
  const [plan, setPlan] = useState<string>("upgrade");
  const [planChecked, setPlanChecked] = useState(false);
  /** Access token for the assistant port (?tk=), taken from the candidate addresses.
   *  Exposed tunnel URLs have to carry it too, or opening them lands on the invalid page. */
  const [urlToken, setUrlToken] = useState<string>("");
  const [err, setErr] = useState<string | null>(null);
  const [logSession, setLogSession] = useState<string>("");
  const [addrEpoch, setAddrEpoch] = useState(0);

  // Launch progress (shared with aiti-updater via the launch-state client service).
  const [ls, setLs] = useState<LaunchState | null>(null);
  const prevPhaseRef = useRef<string | null>(null);

  // Update section state (two-phase updates, ported from the retired updater panel).
  const [ver, setVer] = useState<{ currentVersion?: string; latestVersion?: string; updateAvailable?: boolean } | null>(null);
  const [pre, setPre] = useState<any>(null);
  const [dl, setDl] = useState<any>(null);
  const [verErr, setVerErr] = useState<string | null>(null);
  const [verLoading, setVerLoading] = useState(false);
  const [handoffNote, setHandoffNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const esRef = useRef<EventSource | null>(null);
  const updInitRef = useRef(false);

  const refresh = useCallback(async () => {
    try {
      const [upd, st] = await Promise.all([
        fetch(apiUrl(`${UPD_API}/last-launch`), { cache: "no-store" }).then((r) => r.json()).catch(() => null),
        fetch(apiUrl(`${ST_API}/status`), { cache: "no-store" }).then((r) => r.json()).catch(() => null),
      ]);
      const p = Number(upd?.port) || null;
      setPort(p);
      setPlan(String(upd?.plan || "upgrade"));
      setLogSession(upd?.cmdSessionId ? String(upd.cmdSessionId) : "");
      // injectSources lives at the TOP level of /status (not under self); self carries basePath.
      const inject = (st?.injectSources ?? []) as Array<{ id: string; label: string; description?: string }>;
      const selfState = (st?.self ?? {}) as { basePath?: string };
      setInjectSources(inject);
      setBasePath(selfState.basePath);
      setCaps((st?.capabilities ?? null) as Caps | null);
      setExposes(p ? ((st?.exposes ?? []) as Expose[]).filter((e) => e.port === p) : []);
    } catch (e) {
      setErr(String((e as Error)?.message ?? e).slice(0, 120));
    } finally {
      setPlanChecked(true);
    }
  }, []);
  const refreshRef = useRef(refresh);
  refreshRef.current = refresh;

  useEffect(() => { void refresh(); }, [refresh]);

  // Addresses first: if one of them opens from where the operator sits, there is nothing left
  // to configure — expose is the fallback for when none of them does.
  useEffect(() => {
    let alive = true;
    (async () => {
      const j = await fetch(apiUrl(`${UPD_API}/assistant-urls`), { cache: "no-store" })
        .then((r) => r.json()).catch(() => null);
      const list = ((j?.urls ?? []) as Array<{ url: string }>).filter((u) => u?.url);
      if (!alive) return;
      // Every candidate carries ?tk=; reuse it for exposed addresses of this port.
      for (const u of list) {
        try {
          const q = new URL(u.url).searchParams.get("tk");
          if (q) { setUrlToken(q); break; }
        } catch { /* malformed candidate */ }
      }
      setAddrs(list.map((u) => ({ url: u.url, ok: null })));
      const probed = await Promise.all(list.map(async (u) => {
        try {
          const ctrl = new AbortController();
          const timer = setTimeout(() => ctrl.abort(), 2500);
          await fetch(u.url, { mode: "no-cors", cache: "no-store", signal: ctrl.signal });
          clearTimeout(timer);
          return true;
        } catch { return false; }
      }));
      if (!alive) return;
      setAddrs(list.map((u, i) => ({ url: u.url, ok: probed[i] })));
    })();
    return () => { alive = false; };
  }, [addrEpoch]);

  // Subscribe to the aiti-updater launch-state service; when a launch becomes ready, pull the
  // fresh port/addresses. Also binds when the service registers after this card mounted.
  useEffect(() => {
    let unsub: (() => void) | null = null;
    let bound: LaunchStateSvc | null = null;
    const apply = (svc: LaunchStateSvc) => {
      const next = svc.get();
      setLs(next);
      const phase = next?.phase ?? null;
      if (phase === "ready" && prevPhaseRef.current !== "ready") {
        void refreshRef.current();
        setAddrEpoch((n) => n + 1);
      }
      prevPhaseRef.current = phase;
    };
    const bind = () => {
      const svc = extSvc<LaunchStateSvc>("aiti-updater.launch-state") ?? null;
      if (!svc || svc === bound) return;
      try { unsub?.(); } catch { /* ignore */ }
      bound = svc;
      try {
        apply(svc);
        unsub = svc.subscribe(() => apply(svc));
      } catch {
        unsub = null;
      }
    };
    bind();
    const off = onExtSvcChange((key, phase) => {
      if (key === "aiti-updater.launch-state" && phase === "up") bind();
    });
    return () => {
      try { unsub?.(); } catch { /* ignore */ }
      try { off?.(); } catch { /* ignore */ }
    };
  }, []);

  const loadVersion = useCallback(() => {
    setVerLoading(true);
    fetch(apiUrl("/api/app-update"), { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(15000) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
      .then((j) => {
        setVer({ currentVersion: j?.currentVersion, latestVersion: j?.latestVersion, updateAvailable: !!j?.updateAvailable });
        setVerErr(null);
      })
      .catch((hostErr) => {
        fetch(apiUrl(`${UPD_API}/version`), { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(15000) })
          .then((r) => r.json())
          .then((v) => {
            const npm = v?.npm;
            if (!npm) throw new Error("no version data");
            setVer({ currentVersion: npm.current, latestVersion: npm.latest, updateAvailable: npm.upToDate === false });
            setVerErr(null);
          })
          .catch(() => setVerErr(String((hostErr as Error)?.message || hostErr).slice(0, 120)));
      })
      .finally(() => setVerLoading(false));
  }, []);

  // Progress stream for phase A (SSE from the extension, event-driven).
  const attachPrefetchStream = useCallback(() => {
    try {
      esRef.current?.close();
      const es = new EventSource(apiUrl(`${UPD_API}/prefetch/events`));
      esRef.current = es;
      es.onmessage = (ev) => {
        try { setDl(JSON.parse(ev.data)); } catch { /* keepalive */ }
      };
      es.onerror = () => { try { es.close(); } catch { /* already closed */ } };
    } catch { /* EventSource unavailable */ }
  }, []);

  const loadPreflight = useCallback(() => {
    fetch(apiUrl(`${UPD_API}/preflight`), { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(20000) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
      .then((j) => {
        setPre(j);
        if (j?.prefetch?.status) setDl(j.prefetch);
        if (j?.prefetchRunning) attachPrefetchStream();
      })
      .catch(() => setPre(null));
  }, [attachPrefetchStream]);

  const effectivePlan = ls?.plan || plan || "upgrade";

  // Load the update state once the plan is known to be an upgrade (a restart/stop card
  // must not fire preflight/version probes at all).
  useEffect(() => {
    if (updInitRef.current) return;
    if (!planChecked && !ls) return;
    if (effectivePlan !== "upgrade") return;
    updInitRef.current = true;
    loadVersion();
    loadPreflight();
  }, [planChecked, ls, effectivePlan, loadVersion, loadPreflight]);

  // Elapsed display timer while a launch is in flight (re-render only; no polling).
  const counting = !!ls && (ls.phase === "starting" || ls.phase === "waiting" || ls.phase === "still-starting");
  const [, forceTick] = useState(0);
  useEffect(() => {
    if (!counting) return;
    const timer = window.setInterval(() => forceTick((x) => x + 1), 1000);
    return () => window.clearInterval(timer);
  }, [counting]);

  useEffect(() => () => { try { esRef.current?.close(); } catch { /* ignore */ } }, []);

  const clearLaunchState = () => {
    try { extSvc<LaunchStateSvc>("aiti-updater.launch-state")?.clear?.(); } catch { /* ignore */ }
    setLs(null);
  };

  /** Close FIRST, then stop in the background: /stop talks to the assistant (and may fall back
   *  to a daemon RPC), so awaiting it before closing made the button look dead whenever that
   *  call was slow or stuck. */
  const closeAndStop = () => {
    clearLaunchState();
    onClose();
    const opts = { signal: AbortSignal.timeout(15000) };
    void Promise.allSettled([
      fetch(apiUrl(`${UPD_API}/stop`), { method: "POST", ...opts }),
      fetch(apiUrl(`${ST_API}/status`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action: "tunnel-stop-all" }),
        ...opts,
      }),
    ]);
  };

  const dismiss = () => {
    clearLaunchState();
    onClose();
  };

  const loadLogs = async () => {
    try {
      const j = await fetch(apiUrl(`${UPD_API}/bootlog?tail=80`), { cache: "no-store" }).then((r) => r.json());
      setLogs(Array.isArray(j?.lines) ? j.lines : []);
    } catch { setLogs([]); }
  };

  const terminalSession = ls?.cmdSessionId || logSession;
  const openTerminal = (id: string) => {
    const svc = extSvc<(id: string, title?: string) => void>("aiti-cmd.open-session");
    if (typeof svc === "function") {
      try { svc(id, t("up.launch.terminalTitle")); return; } catch { /* fall through */ }
    }
    showToast(t("up.launch.noTerminal"), { tone: "warn" });
  };

  const startPrefetch = () => {
    setBusy(true);
    fetch(apiUrl(`${UPD_API}/prefetch`), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
      .then((r) => r.json())
      .then((j) => {
        if (j?.error) { showToast(String(j.error), { tone: "error" }); return; }
        setDl({ status: "running" });
        attachPrefetchStream();
      })
      .catch((e) => showToast(String(e), { tone: "error" }))
      .finally(() => { setBusy(false); loadPreflight(); });
  };

  const launch = () => {
    // sync placeholder window inside the user gesture (popup-blocker safe); the updater
    // service navigates it to the recommended address once the assistant is ready.
    const ph = typeof window !== "undefined" ? window.open("about:blank", "_blank") : null;
    try {
      ph?.document.write('<html><head><meta charset="utf-8"><title>' + t("up.ver.startingUpdateTitle") + '</title></head><body style="background:var(--bg-panel,var(--bg));color:var(--text-muted);font:14px/1.6 -apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div>' + t("up.ver.launchingPlaceholder") + '</div></body></html>');
    } catch { /* best-effort */ }
    const svc = extSvc<(opts?: { plan?: string; ph?: Window | null }) => Promise<any>>("aiti-updater.launch-and-show");
    if (typeof svc !== "function") {
      try { ph?.close(); } catch { /* ignore */ }
      showToast(t("up.ver.updaterMissing"), { tone: "warn" });
      return;
    }
    setBusy(true);
    Promise.resolve(svc({ plan: "upgrade", ph }))
      .catch(() => {})
      .finally(() => { setBusy(false); loadVersion(); });
  };

  const retryLaunch = () => {
    const svc = extSvc<(opts?: { plan?: string }) => Promise<any>>("aiti-updater.launch-and-show");
    if (typeof svc !== "function") {
      showToast(t("up.ver.updaterMissing"), { tone: "warn" });
      return;
    }
    void Promise.resolve(svc({ plan: effectivePlan })).catch(() => {});
  };

  const askAi = () => {
    const svc = extSvc<(input: any) => boolean>("aiti-updater.escalate-update");
    if (typeof svc !== "function") {
      setHandoffNote(t("up.ver.handoffNoComposer"));
      return;
    }
    let ok = false;
    try {
      const lang = (typeof document !== "undefined" && document.documentElement.lang)
        || (typeof navigator !== "undefined" ? navigator.language : "");
      ok = !!svc({ pre, dl, ver, verErr, lang });
    } catch { ok = false; }
    setHandoffNote(ok ? null : t("up.ver.handoffNoComposer"));
  };

  // ---- update section derived state (same rules as the retired updater panel) ----
  const up = ver?.updateAvailable;
  const noUpdate = up === false;
  const staged = pre?.stagedReady === true || dl?.status === "done";
  const canPrefetch = pre?.canPrefetch !== false;
  const prefetchRunning = dl?.status === "running" || pre?.prefetchRunning === true;
  const notConfigured = pre !== null && pre.configured === false;
  const notConfiguredReason = String(pre?.configuredReason ?? "");
  const notConfiguredText = notConfigured
    ? notConfiguredReason === "channel-unsupported"
      ? t("up.ver.notConfigured.npx")
      : notConfiguredReason === "st-cli-missing"
        ? t("up.ver.notConfigured.stMissing")
        : notConfiguredReason === "port-unresolved"
          ? t("up.ver.notConfigured.port")
          : t("up.ver.notConfigured.launcher")
    : null;
  const spec = (pre?.buildSpec ?? null) as null | {
    installCmd?: string | null; buildCmd?: string | null; distDir?: string | null;
    buildEnv?: string | null; mode?: string | null; ref?: string | null;
  };
  const specLine = spec
    ? [
        spec.ref ? `ref ${spec.ref}` : null,
        spec.mode ? `mode ${spec.mode}` : null,
        spec.installCmd ?? "install: CLI default",
        spec.buildCmd ?? "build: CLI default",
        spec.distDir ? `→ ${spec.distDir}` : null,
      ].filter(Boolean).join(" · ")
    : null;

  const planForTitle = ls?.plan || plan;
  const titleKey = planForTitle === "restart-service" ? "up.launch.titleRestart"
    : planForTitle === "stop-service" ? "up.launch.titleStop"
    : planForTitle === "unregister-service" ? "up.launch.titleUnregister"
    : planForTitle === "register-service" ? "up.launch.titleRegister"
    : "up.launch.title";
  const assistantNameKey = planForTitle === "restart-service" ? "up.launch.nameRestart"
    : planForTitle === "stop-service" ? "up.launch.nameStop"
    : planForTitle === "unregister-service" ? "up.launch.nameUnregister"
    : planForTitle === "register-service" ? "up.launch.nameRegister"
    : "up.launch.nameUpgrade";
  const phaseTitle = ls
    ? (ls.phase === "failed" ? t("up.launch.launchFailed")
      : ls.phase === "still-starting" ? t("up.launch.stillBooting")
      : ls.phase === "waiting" ? t("up.launch.booting")
      : t("up.launch.starting", { name: t(assistantNameKey) }))
    : "";
  const elapsedSecs = ls?.startedAt ? Math.max(0, Math.round((Date.now() - ls.startedAt) / 1000)) : 0;

  const headerBtn = {
    padding: "3px 10px", fontSize: 11, background: "transparent", border: "1px solid var(--border)", borderRadius: 6, cursor: "pointer", color: "var(--text)",
  } as const;
  const secondary = {
    padding: "3px 9px", fontSize: 12, borderRadius: 6,
    border: "1px solid var(--border, #d0d0d0)", background: "var(--bg-panel, #fff)",
    color: "var(--text, #1a1a1a)", cursor: busy || verLoading ? "wait" : "pointer",
  } as const;
  const primary = {
    ...secondary,
    background: "var(--accent, #3b82f6)", borderColor: "var(--accent, #3b82f6)", color: "#fff",
  } as const;
  const muted = { fontSize: 11, color: "var(--text-dim)", lineHeight: 1.5 } as const;
  const progressPlan = ls && ["starting", "waiting", "still-starting", "failed"].includes(ls.phase);
  const floatAttrs: Record<string, string> = embedded ? {} : {
    "data-ext-float": "1",
    "data-ext-float-key": LAUNCH_KEY,
    "data-ext-float-full": "1",
    "data-ext-float-dock": "right-panel",
    "data-ext-float-w": "720",
    "data-ext-float-h": "620",
  };
  const rootStyle: React.CSSProperties = embedded
    ? { display: "flex", flexDirection: "column", flex: "1 1 auto", height: "100%", minHeight: 0, minWidth: 0, background: "var(--bg-panel, var(--bg))", overflow: "hidden" }
    : { display: "flex", flexDirection: "column", height: "100%", background: "var(--bg-panel, var(--bg))", border: "1px solid var(--border)", borderRadius: 8, overflow: "hidden", boxShadow: "0 10px 40px rgba(0,0,0,.28)" };

  return (
    <div
      {...floatAttrs}
      data-launch-card="1"
      style={rootStyle}
    >
      <div
        {...(embedded ? {} : { "data-ext-float-drag": "1" })}
        style={{ flex: "0 0 auto", display: "flex", alignItems: "center", gap: 8, padding: embedded ? "8px 12px" : "10px 12px", borderBottom: "1px solid var(--border)", cursor: embedded ? "default" : "move" }}
      >
        <b style={{ fontSize: 13 }}>{t(titleKey)}</b>
        <span style={{ fontSize: 11, color: "var(--text-dim)", fontFamily: "var(--font-mono)" }}>{port ? `:${port}` : "…"}</span>
        <span style={{ flex: 1 }} />
        {terminalSession ? (
          <button onClick={() => openTerminal(terminalSession)} title={t("up.launch.terminalHint")} style={headerBtn}>{t("up.launch.terminal")}</button>
        ) : null}
        <button onClick={() => void loadLogs()} style={headerBtn}>{t("up.launch.log")}</button>
        <button onClick={closeAndStop} title={t("up.launch.closeHint")} style={{ ...headerBtn, color: "var(--danger, #f87171)" }}>{t("up.launch.close")}</button>
        {embedded ? null : (
          <button onClick={dismiss} title={t("up.launch.dismissHint")} aria-label={t("up.launch.dismiss")} style={{ ...headerBtn, color: "var(--text-muted)" }}>✕</button>
        )}
      </div>

      <div style={{ flex: "1 1 auto", overflow: "auto", padding: "10px 12px" }}>
        {err ? <div style={{ color: "var(--danger, #f87171)", fontSize: 12, marginBottom: 8 }}>{err}</div> : null}

        {/* 1) Live launch progress (starting / waiting / still-starting / failed). */}
        {progressPlan && ls ? (
          <div data-ext-launch-progress="1" style={{ border: "1px solid var(--border, #e0e0e0)", borderRadius: 8, padding: "8px 10px", marginBottom: 10, display: "flex", flexDirection: "column", gap: 6, background: "var(--bg, transparent)" }}>
            <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, fontWeight: 600 }}>
              <span>{ls.phase === "failed" ? "✗" : "⏳"}</span>
              <span>{phaseTitle}</span>
              {counting ? <span style={{ ...muted, fontVariantNumeric: "tabular-nums", marginLeft: "auto" }}>{elapsedSecs}s</span> : null}
            </div>
            {ls.phase === "still-starting" && ls.error ? (
              <div style={muted}>{t("up.launch.stillDetail", { time: String(ls.error).replace(/^assistant not ready after /, "") })}</div>
            ) : null}
            {ls.phase === "failed" && ls.error ? (
              <div style={{ ...muted, color: "var(--warn, #b45309)" }}>{ls.error}</div>
            ) : null}
            <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
              {ls.cmdSessionId ? (
                <button type="button" style={headerBtn} onClick={() => openTerminal(String(ls.cmdSessionId))}>{t("up.launch.details")}</button>
              ) : null}
              {ls.phase === "still-starting" ? (
                <button type="button" style={headerBtn} onClick={retryLaunch}>{t("up.launch.retry")}</button>
              ) : null}
            </div>
          </div>
        ) : null}

        {ls?.phase === "ready" && ls.recommended ? (
          <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, fontSize: 12 }}>
            <span style={{ color: "var(--ok, #16a34a)", fontWeight: 600 }}>✓ {t("up.launch.ready")}</span>
            <a href={ls.recommended} target="_blank" rel="noreferrer" style={{ ...secondary, background: "var(--accent, #3b82f6)", borderColor: "var(--accent, #3b82f6)", color: "#fff", textDecoration: "none", fontWeight: 500 }}>{t("up.launch.open")}</a>
          </div>
        ) : null}

        {/* 2) Update state + two-phase actions (upgrade plan only — moved from the updater panel). */}
        {effectivePlan === "upgrade" ? (
          <div data-update-section="1" style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 10 }}>
            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap", fontSize: 12 }}>
              <span style={{ color: "var(--text-muted)" }}>
                {t("up.ver.current")} <b style={{ color: "var(--text)" }}>{ver?.currentVersion ? "v" + ver.currentVersion : "?"}</b>
                {" · "}
                {t("up.ver.latest")} <b style={{ color: "var(--text)" }}>{ver?.latestVersion ? "v" + ver.latestVersion : "?"}</b>
              </span>
              {verErr ? (
                <span style={{ color: "var(--warn)" }}>{t("up.ver.checkFailed")}: {verErr}</span>
              ) : up === true ? (
                <span style={{ color: "var(--accent)" }}>↑ {t("up.ver.available")}</span>
              ) : up === false ? (
                <span style={{ color: "var(--ok)" }}>✓ {t("up.ver.uptodate")}</span>
              ) : null}
            </div>

            <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
              <button style={secondary} disabled={verLoading || busy} onClick={() => { loadVersion(); loadPreflight(); }}>{verLoading ? t("up.ver.checking") : t("up.ver.check")}</button>
              {staged ? (
                <button style={{ ...primary, ...((busy || notConfigured) ? { opacity: 0.6 } : null) }} disabled={busy || notConfigured} onClick={launch}>
                  {busy ? t("up.ver.updating") : "② " + t("up.ver.install") + (dl?.version ? `（v${dl.version}）` : "")}
                </button>
              ) : (
                <button style={{ ...primary, ...((noUpdate || !canPrefetch || notConfigured) ? { opacity: 0.45, cursor: "not-allowed" } : null) }} disabled={busy || noUpdate || !canPrefetch || prefetchRunning || notConfigured} onClick={startPrefetch}>
                  {prefetchRunning ? t("up.ver.downloading") : "① " + (pre?.channel === "git" ? t("up.ver.prefetch") : t("up.ver.download"))}
                </button>
              )}
              <a href={changelogUrl()} target="_blank" rel="noopener noreferrer"
                style={{ fontSize: 12, color: "var(--text-muted, #666)", textDecoration: "none", whiteSpace: "nowrap" }}>
                {t("up.ver.changelog")} ↗
              </a>
            </div>

            {specLine && !notConfigured ? (
              <div style={{ ...muted, wordBreak: "break-all" }}>
                {t("up.ver.willRun")}: {specLine}
                {spec?.buildEnv ? ` · env ${String(spec.buildEnv).slice(0, 120)}` : ""}
              </div>
            ) : null}
            {notConfiguredText ? <div style={muted}>{notConfiguredText}</div> : null}
            {!canPrefetch && !notConfigured ? <div style={muted}>{t("up.ver.prefetchUnsupported")}</div> : null}
            {dl?.status === "running" ? <div style={muted}>⏳ {t("up.ver.background")}</div> : null}
            {dl?.status === "done" ? (
              <div style={{ fontSize: 11, color: "var(--ok)" }}>✓ {t("up.ver.ready")}{dl?.target ? `（v${dl.target}）` : ""}</div>
            ) : null}
            {dl?.status === "failed" ? (
              <div style={{ fontSize: 11, color: "var(--warn)", display: "flex", gap: 8, alignItems: "flex-start" }}>
                <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" as const }}>
                  ✗ {t("up.ver.downloadFailed")}: {String(dl?.error || "").slice(0, 200)}
                </span>
                <button type="button" onClick={askAi} title={t("up.ver.escalateTitle")}
                  style={{ flexShrink: 0, height: 20, padding: "0 7px", borderRadius: 5, fontSize: 10.5, fontWeight: 600, cursor: "pointer",
                    background: "color-mix(in srgb, var(--accent) 14%, transparent)", color: "var(--accent)",
                    border: "1px solid color-mix(in srgb, var(--accent) 45%, transparent)" }}>@ AI</button>
              </div>
            ) : null}
            {handoffNote ? <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>⚠ {handoffNote}</div> : null}
          </div>
        ) : null}

        {/* 3) Direct entry points, probed from THIS browser. Reachable first — expose only
            matters when every one of them is blocked from here. */}
        {addrs.length ? (
          <div style={{ marginBottom: 12 }}>
            <div style={{ fontSize: 11, fontWeight: 600, color: "var(--text-muted)", marginBottom: 6 }}>{t("up.launch.addresses")}</div>
            {[...addrs].sort((a, b) => Number(b.ok === true) - Number(a.ok === true)).map((a) => (
              a.ok === null ? (
                <div key={a.url} style={{ fontSize: 11.5, color: "var(--text-dim)", fontFamily: "var(--font-mono)", margin: "3px 0", overflow: "hidden", textOverflow: "ellipsis" }}>… {a.url}</div>
              ) : a.ok ? (
                <div key={a.url} style={{ margin: "4px 0" }}>
                  <a href={a.url} target="_blank" rel="noopener" style={{ fontFamily: "var(--font-mono)", fontSize: 13, fontWeight: 600, color: "var(--ok)", wordBreak: "break-all" }}>▶ {a.url}</a>
                  <span style={{ fontSize: 11, color: "var(--text-dim)", marginLeft: 6 }}>{t("up.launch.reachable")}</span>
                </div>
              ) : (
                <div key={a.url} style={{ fontSize: 11.5, color: "var(--text-dim)", fontFamily: "var(--font-mono)", margin: "3px 0", textDecoration: "line-through", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {a.url}<span style={{ textDecoration: "none", marginLeft: 6 }}>{t("up.launch.unreachable")}</span>
                </div>
              )
            ))}
            {addrs.every((a) => a.ok === false) ? (
              <div style={{ fontSize: 11.5, color: "var(--warn, #b45309)", marginTop: 6 }}>{t("up.launch.noneReachable")}</div>
            ) : null}
          </div>
        ) : null}

        {/* 4) Public access (auth gateway) — the shared expose section for the assistant port. */}
        {port ? (
          <AuthExposeSection
            port={port}
            t={t}
            urlToken={urlToken}
            openInNewTab={(u: string) => { try { window.open(u, "_blank", "noopener"); } catch { /* ignore */ } }}
            exposes={exposes as ExposeInfo[]} // (subset: the card only reads port/url/mode/name/auth)
            onStopExpose={async (name: string) => {
              await fetch(apiUrl(`${ST_API}/status`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "tunnel-stop", name }) }).catch(() => {});
              await refresh();
            }}
            serviceBasePath={basePath}
            onSetBasePath={() => { /* handled by the ports panel */ }}
            injectSources={injectSources}
            caps={caps ? { exposeModes: caps.exposeModes ?? [] } : null} // (project the fields AuthExposeSection reads)
            excludeModes={["proxy"]}
            onChanged={() => { void refresh(); setAddrEpoch((n) => n + 1); }}
            onGoManageUsers={() => { const open = extSvc<(tab?: string) => void>("service-tunnels.open-dialog"); if (typeof open === "function") open("users"); }}
          />
        ) : (planChecked && !progressPlan && !ls?.cmdSessionId ? (
          <div style={{ fontSize: 12, color: "var(--text-dim)" }}>{t("up.launch.noPort")}</div>
        ) : null)}

        {logs ? (
          <pre style={{ marginTop: 10, maxHeight: 220, overflow: "auto", fontFamily: "var(--font-mono)", fontSize: 10.5, background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 6, padding: "8px 10px", whiteSpace: "pre-wrap", color: "var(--text-dim)" }}>
            {logs.length ? logs.join("\n") : t("up.launch.noLog")}
          </pre>
        ) : null}
      </div>
    </div>
  );
}
