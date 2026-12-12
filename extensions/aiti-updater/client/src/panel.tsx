/**
 * aiti-updater · upgrade panel (minimal surface).
 *
 * Deliberately three things only:
 *   1. version state — current vs latest (host app-update route, 12h cache)
 *   2. "check again" — re-run the version compare on demand
 *   3. one upgrade action — launch the standalone assistant (confirm gate and
 *      ALL progress live inside the assistant window, never in this panel)
 *
 * No phase stepper, no SSE, no run history here: a stale lock.json from a
 * finished upgrade used to render as a fake progress list. Observation of a
 * live run belongs to the assistant's own status page.
 *
 * Data source:
 *   GET /api/app-update (host, authoritative) → fallback GET
 *   /api/extensions/aiti-updater/version (own npm compare)
 *   POST /api/extensions/aiti-updater/launch → open the assistant window
 */
import { useEffect, useRef, useState, apiUrl, t } from "./host-shim";
import { usePresent } from "@aiti-ai/ext-shared/ext-float-dock-lite";
import { launchAndShowCandidates } from "./entry";
import { uiAlert } from "@aiti-ai/ext-shared/ui-dialogs";

const EXT_API = "/api/extensions/aiti-updater";
const UPDATER_KEY = "aiti-updater:panel";

type AppUpdateShape = { currentVersion?: string; latestVersion?: string; updateAvailable?: boolean };

export function UpdaterPanelSlot(props?: any): any {
  // Visibility gate (aiti-mail pattern): when aiti-float is present the panel
  // renders only while the float present-state is "floating".
  const st0 = usePresent(UPDATER_KEY);
  const gated = st0 !== "floating";

  const [ver, setVer] = useState<AppUpdateShape | null>(null);
  // Two-phase state: what the install channel allows and whether a staged
  // payload already waits for the (short) stop window.
  const [pre, setPre] = useState<any>(null);
  const [dl, setDl] = useState<any>(null);
  const [verErr, setVerErr] = useState<string | null>(null);
  const [verLoading, setVerLoading] = useState(false);
  const [busy, setBusy] = useState(false);

  // Version state comes from the host's app-update route (authoritative: npm
  // check with a 12h cache and dpkg-style ordering). Fall back to the
  // extension's own npm compare when the host route is unavailable.
  const loadVersion = () => {
    setVerLoading(true);
    fetch(apiUrl("/api/app-update"), { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(15000) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
      .then((j) => {
        setVer({ currentVersion: j?.currentVersion, latestVersion: j?.latestVersion, updateAvailable: !!j?.updateAvailable });
        setVerErr(null);
      })
      .catch((hostErr) => {
        fetch(apiUrl(EXT_API + "/version"), { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(15000) })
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
  };

  // ✕ in the header: aiti-float recognizes it as the close button (anchor for
  // its own ⛶ max button); the close action itself we wire here. Defined before
  // the effects below so the Esc handler can reuse it.
  const closePanel = () => {
    const f = (typeof window !== "undefined") && (window as any).__piweFloat;
    if (f && typeof f.present === "function") f.present(UPDATER_KEY, "close");
  };

  // Run the version compare every time the panel OPENS (gated flips false;
  // also covers a restored-open mount): there is deliberately no polling, so
  // "check again" is the explicit refresh path while it stays open — but a
  // freshly opened panel must not show stale numbers from the previous open.
  const loadPreflight = () => {
    fetch(apiUrl(EXT_API + "/preflight"), { headers: { accept: "application/json" }, cache: "no-store", signal: AbortSignal.timeout(20000) })
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error("HTTP " + r.status))))
      .then((j) => { setPre(j); if (j?.prefetch?.status) setDl(j.prefetch); if (j?.prefetchRunning) attachPrefetchStream(); })
      .catch(() => setPre(null));
  };

  // Progress stream for phase A (SSE from the extension, event-driven).
  const attachPrefetchStream = () => {
    try {
      const es = new EventSource(apiUrl(EXT_API + "/prefetch/events"));
      es.onmessage = (ev) => {
        try { setDl(JSON.parse(ev.data)); } catch { /* keepalive */ }
      };
      es.onerror = () => { try { es.close(); } catch { /* already closed */ } };
      return es;
    } catch {
      return null;
    }
  };

  const startPrefetch = () => {
    setBusy(true);
    fetch(apiUrl(EXT_API + "/prefetch"), { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" })
      .then((r) => r.json())
      .then((j) => {
        if (j?.error) { void uiAlert({ message: j.error, kind: "error" }); return; }
        setDl({ status: "running" });
        attachPrefetchStream();
      })
      .catch((e) => void uiAlert({ message: String(e), kind: "error" }))
      .finally(() => { setBusy(false); loadPreflight(); });
  };

  const openedRef = useRef(false);
  useEffect(() => {
    if (gated) { openedRef.current = false; return; }
    if (openedRef.current) return; // same open spell — don't refetch on re-renders
    openedRef.current = true;
    loadVersion();
    loadPreflight();
  }, [gated]);

  // Esc closes the panel (the pre-redesign panel had it; aiti-float has no
  // global Esc handler for plain floats).
  useEffect(() => {
    if (gated) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closePanel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [gated]);

  const up = ver?.updateAvailable;
  // No update confirmed → nothing to upgrade (assistant would be a no-op).
  const noUpdate = up === false;

  const launch = () => {
    setBusy(true);
    // sync placeholder window inside the user gesture (popup-blocker safe);
    // launchAndShowCandidates probes every candidate FROM THIS BROWSER and
    // renders the verified-clickable address list on the main page
    const zh = (navigator.language || "").startsWith("zh") || document.documentElement.lang === "zh-CN";
    const ph = window.open("about:blank", "_blank");
    try {
      ph?.document.write('<html><head><meta charset="utf-8"><title>' + (zh ? "开始更新…" : "Starting the update…") + '</title></head><body style="background:var(--bg-panel,var(--bg));color:var(--text-muted);font:14px/1.6 -apple-system,sans-serif;display:flex;align-items:center;justify-content:center;height:100vh;margin:0"><div>' + (zh ? "⏳ 正在启动升级助手（约 5–10 秒）…就绪后可在助手窗口确认并查看进度。" : "⏳ Launching the upgrade assistant (~5-10 s)… confirm and follow the progress in the assistant window.") + '</div></body></html>');
    } catch { /* best-effort */ }
    launchAndShowCandidates(apiUrl(EXT_API + "/launch"), ph, zh)
      .catch(() => {})
      .finally(() => { setBusy(false); loadVersion(); });
  };

  const staged = pre?.stagedReady === true || dl?.status === "done";
  const canPrefetch = pre?.canPrefetch !== false;
  const prefetchRunning = dl?.status === "running" || pre?.prefetchRunning === true;
  // Unconfigured host: no st upgrade path (settings.upgradeConfig empty) —
  // phase A/B would only 400 with "no upgrade config". Degrade to read-only:
  // version state stays useful, the update itself belongs to the host's
  // built-in Update flow (update-guide dialog).
  const notConfigured = pre !== null && pre.configured === false;
  // Why the two-phase path is unavailable. A single "missing st CLI" line for
  // every case was wrong (and sent operators hunting a component that is
  // installed): the reason comes from the server's capability check.
  const notConfiguredReason = String(pre?.configuredReason ?? "");
  const notConfiguredText = notConfigured
    ? notConfiguredReason === "channel-unsupported"
      ? t("当前是源码 / npx 部署，不支持两阶段升级 —— 停服后按部署方式更新（源码：git 更新后重新构建；npx：直接运行最新版）")
      : notConfiguredReason === "st-cli-missing"
        ? t("未找到两阶段升级组件（service-tunnels 的 st CLI）")
        : notConfiguredReason === "port-unresolved"
          ? t("无法确定本实例端口（无启动记录与启动参数）—— 可在 updater-settings.json 设 piWebPort")
          : t("找不到 pi-web 启动器（PI_WEB_PKG_DIR）—— 无法执行更新命令")
    : null;

  // closed under aiti-float → render nothing (the host mount point stays empty)
  if (gated) return null;

  const secondary: React.CSSProperties = {
    padding: "3px 9px", fontSize: 12, borderRadius: 6,
    border: "1px solid var(--border, #d0d0d0)", background: "var(--bg-panel, #fff)",
    color: "var(--text, #1a1a1a)", cursor: busy || verLoading ? "wait" : "pointer",
  };
  const primary: React.CSSProperties = {
    ...secondary,
    background: "var(--accent, #3b82f6)", borderColor: "var(--accent, #3b82f6)", color: "#fff",
  };

  return (
    <div className="aiti-updater" data-ext-float="1" data-ext-float-full="1" style={{
      minWidth: "340px", maxWidth: "560px",
      // self-contained chrome: the float shell (aiti-float) may be absent on
      // some deployments — the panel must stay readable without it
      background: "var(--bg-panel, var(--bg, #ffffff))",
      border: "1px solid var(--border, #d0d0d0)",
      borderRadius: "10px",
      boxShadow: "0 8px 28px rgba(0,0,0,.18)",
      color: "var(--text, #1a1a1a)",
      maxHeight: "82vh",
      overflowY: "auto",
    }}>
      <div style={{ display: "flex", gap: "8px", alignItems: "center", padding: "8px 12px", borderBottom: "1px solid var(--border, #e0e0e0)", background: "var(--bg-panel, var(--bg, #fff))" }}>
        <b>⚙ {t("升级助手")}</b>
        <button
          type="button"
          onClick={closePanel}
          aria-label={t("关闭")}
          title={t("关闭")}
          style={{ marginLeft: "auto", border: "none", background: "none", cursor: "pointer", color: "var(--text-muted)", fontSize: 14, padding: "0 4px", lineHeight: 1 }}
        >
          ✕
        </button>
      </div>

      <div className="body" style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: "10px" }}>
        {/* 1) version state — current vs latest, same data the built-in banner uses */}
        <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", fontSize: 12 }}>
          <span style={{ color: "var(--text-muted)" }}>
            {t("当前版本")} <b style={{ color: "var(--text)" }}>{ver?.currentVersion ? "v" + ver.currentVersion : "?"}</b>
            {" · "}
            {t("最新版本")} <b style={{ color: "var(--text)" }}>{ver?.latestVersion ? "v" + ver.latestVersion : "?"}</b>
          </span>
          {verErr ? (
            <span style={{ color: "var(--warn)" }}>{t("检查失败")}: {verErr}</span>
          ) : up === true ? (
            <span style={{ color: "var(--accent)" }}>↑ {t("有可用更新")}</span>
          ) : up === false ? (
            <span style={{ color: "var(--ok)" }}>✓ {t("已是最新版本")}</span>
          ) : null}
        </div>

        {/* 2) two-phase actions. Phase A (download/build) runs without any window;
            only phase B (apply + restart, ~10 s) opens the assistant. */}
        <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap" }}>
          <button style={secondary} disabled={verLoading || busy} onClick={() => { loadVersion(); loadPreflight(); }}>{verLoading ? t("检查中…") : t("检查更新")}</button>
          {staged ? (
            <button className="primary" style={{ ...primary, ...((busy || notConfigured) ? { opacity: 0.6 } : null) }} disabled={busy || notConfigured} onClick={launch}>
              {busy ? t("更新中…") : "② " + t("安装并重启") + (dl?.version ? `（v${dl.version}）` : "")}
            </button>
          ) : (
            <button className="primary" style={{ ...primary, ...((noUpdate || !canPrefetch || notConfigured) ? { opacity: 0.45, cursor: "not-allowed" } : null) }} disabled={busy || noUpdate || !canPrefetch || prefetchRunning || notConfigured} onClick={startPrefetch}>
              {prefetchRunning ? t("下载中…") : "① " + (pre?.channel === "git" ? t("预下载并构建") : t("下载更新"))}
            </button>
          )}
        </div>
        {notConfiguredText ? (
          <div style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.5 }}>
            {notConfiguredText}
          </div>
        ) : null}
        {!canPrefetch && !notConfigured ? (
          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
            {t("该安装形态暂不支持先下载（npx/dev 或旧版本 CLI）")}
          </div>
        ) : null}
        {dl?.status === "running" ? (
          <div style={{ fontSize: 11, color: "var(--text-muted)" }}>
            ⏳ {t("后台下载中，服务照常可用；完成后按钮变为“安装并重启”")}
          </div>
        ) : null}
        {dl?.status === "done" ? (
          <div style={{ fontSize: 11, color: "var(--ok)" }}>
            ✓ {t("已就绪")}{dl?.target ? `（v${dl.target}）` : ""}
          </div>
        ) : null}
        {dl?.status === "failed" ? (
          <div style={{ fontSize: 11, color: "var(--warn)" }}>
            ✗ {t("下载失败")}: {String(dl?.error || "").slice(0, 160)}
          </div>
        ) : null}
      </div>
    </div>
  );
}
