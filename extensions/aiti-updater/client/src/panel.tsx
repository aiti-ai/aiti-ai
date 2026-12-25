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
import { useEffect, useRef, useState, apiUrl, t, extSvc } from "./host-shim";
import { buildUpdateFailureText, escalateLang, handoffToComposer, tailLines } from "./ai-escalate";
import { useGate, present } from "@aiti-ai/ext-shared/ext-float-dock-lite";
import { launchAndShowCandidates, openLaunchTerminal } from "./entry";
import { getLaunchState, setLaunchState, subscribeLaunch, type LaunchState } from "./launch-store";
import { uiAlert } from "@aiti-ai/ext-shared/ui-dialogs";

const EXT_API = "/api/extensions/aiti-updater";
const UPDATER_KEY = "aiti-updater:panel";

/** Float face (dialogs slot): renders only while aiti-float's state is "floating". */
export function UpdaterPanelSlot(props?: any): any {
  const open = useGate(UPDATER_KEY, "float");
  if (!open) return null;
  return <UpdaterPanel face="float" />;
}

/** Dock face (rightFileDock slot): renders only while docked to the right panel.
 *  This is the ⇱ / minimize target — the launch progress stays live in the tab. */
export function UpdaterDockFace(props?: any): any {
  const open = useGate(UPDATER_KEY, { dock: "right-panel" });
  if (!open) return null;
  return <UpdaterPanel face="dock" />;
}

/** Changelog page on the docs site (Chinese at the root, English under /en). */
function changelogUrl(): string {
  const lang = (typeof document !== "undefined" && document.documentElement.lang)
    || (typeof navigator !== "undefined" ? navigator.language : "")
    || "";
  return String(lang).toLowerCase().startsWith("zh")
    ? "https://aiti.pw/changelogs/"
    : "https://aiti.pw/en/changelogs/";
}

type AppUpdateShape = { currentVersion?: string; latestVersion?: string; updateAvailable?: boolean };

/** Live launch progress (two-phase): state comes from the launch store that
 *  entry.tsx drives — no polling; the elapsed number is a display timer.
 *  Rendered in BOTH faces (floating panel + right-panel dock tab), so the window
 *  the user asked to float/dock/maximize is this panel, not a bare DOM card. */
function LaunchSection({ face }: { face?: "float" | "dock" }): any {
  const [ls, setLs] = useState<LaunchState | null>(() => getLaunchState());
  useEffect(() => subscribeLaunch(() => setLs(getLaunchState())), []);
  const [, forceTick] = useState(0);
  const counting = !!ls && (ls.phase === "starting" || ls.phase === "waiting" || ls.phase === "still-starting");
  useEffect(() => {
    if (!counting) return;
    const timer = window.setInterval(() => forceTick((x) => x + 1), 1000);
    return () => window.clearInterval(timer);
  }, [counting]);
  if (!ls || ls.phase === "idle") return null;
  const zh = ls.zh;
  const s = Math.round((Date.now() - ls.startedAt) / 1000);
  const muted: React.CSSProperties = { fontSize: 12, color: "var(--text-muted)" };
  const btn: React.CSSProperties = {
    padding: "4px 10px", fontSize: 12, borderRadius: 6,
    border: "1px solid var(--border, #d0d0d0)", background: "var(--bg-panel, #fff)",
    color: "var(--text, #1a1a1a)", cursor: "pointer", textDecoration: "none",
  };
  const retry = () => { void launchAndShowCandidates(ls.launchUrl, null, zh); };
  const minimize = () => { try { present(UPDATER_KEY, "dock:right-panel"); } catch { /* float absent */ } };
  const close = () => setLaunchState(null);
  // plan-aware label: a restart / stop assistant must not read "upgrade assistant"
  const planId = ls.plan || "upgrade";
  const assistantName = zh
    ? (planId === "restart-service" ? "重启助手" : planId === "stop-service" ? "停止助手" : planId === "unregister-service" ? "注销助手" : planId === "register-service" ? "注册助手" : "升级助手")
    : (planId === "restart-service" ? "restart assistant" : planId === "stop-service" ? "stop assistant" : planId === "unregister-service" ? "unregister assistant" : planId === "register-service" ? "register assistant" : "upgrade assistant");
  const title = ls.phase === "ready" ? (zh ? "助手已就绪" : "Assistant is ready")
    : ls.phase === "failed" ? (zh ? "启动失败" : "Launch failed")
    : ls.phase === "starting" ? (zh ? `正在启动${assistantName}…` : `Starting the ${assistantName}…`)
    : ls.phase === "waiting" ? (zh ? "助手启动中 — 首次启动的依赖 reconcile 与预取可能要几分钟" : "Assistant is booting — first-boot reconcile/prefetch can take minutes")
    : (zh ? "助手仍在启动 — 首次启动要先 reconcile 扩展依赖与预取，几分钟是正常的" : "Still starting — first-boot reconcile/prefetch can take minutes");
  return (
    <div data-ext-launch-progress="1" style={{
      border: "1px solid var(--border, #e0e0e0)", borderRadius: 8, padding: "8px 10px",
      display: "flex", flexDirection: "column", gap: 6,
      background: "var(--bg, transparent)",
    }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, fontWeight: 600 }}>
        <span>{{ starting: "⏳", waiting: "⏳", "still-starting": "⏳", ready: "✓", failed: "✗", idle: "" }[ls.phase]}</span>
        <span>{title}</span>
        {counting ? <span style={{ ...muted, fontVariantNumeric: "tabular-nums", marginLeft: "auto" }}>{s}s</span> : null}
      </div>
      {ls.phase === "still-starting" && ls.error ? <div style={muted}>{zh ? `已等待 ${String(ls.error).replace(/^assistant not ready after /, "")}；可查看终端输出确认进度，或稍后重新检查。` : `Waited ${String(ls.error).replace(/^assistant not ready after /, "")}; check the terminal output or retry later.`}</div> : null}
      {ls.phase === "failed" && ls.error ? <div style={{ ...muted, color: "var(--warn, #b45309)" }}>{ls.error}</div> : null}
      {ls.phase === "ready" && ls.urls?.length ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 2 }}>
          {ls.urls.slice(0, 5).map((u, i) => (
            <a key={i} href={u.url} target="_blank" rel="noreferrer" style={{ fontSize: 12, color: u.reachable ? "var(--accent, #3b82f6)" : "var(--text-muted)", wordBreak: "break-all" }}>
              {u.url}{u.reachable ? "" : zh ? "（不可达）" : " (unreachable)"}
            </a>
          ))}
        </div>
      ) : null}
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        {ls.cmdSessionId ? (
          <button type="button" style={{ ...btn, fontWeight: 500 }} onClick={() => openLaunchTerminal(ls.cmdSessionId!, zh)}>{zh ? "查看详情（终端）" : "View details (terminal)"}</button>
        ) : null}
        {ls.phase === "still-starting" ? (
          <button type="button" style={btn} onClick={retry}>{zh ? "重新检查" : "Check again"}</button>
        ) : null}
        {ls.phase === "ready" && ls.recommended ? (
          <a href={ls.recommended} target="_blank" rel="noreferrer" style={{ ...btn, background: "var(--accent, #3b82f6)", borderColor: "var(--accent, #3b82f6)", color: "#fff", fontWeight: 500 }}>{zh ? "打开助手" : "Open assistant"}</a>
        ) : null}
        {face === "float" && counting ? (
          <button type="button" style={btn} onClick={minimize} title={zh ? "最小化到右侧栏（启动继续进行）" : "Minimize to the right panel (launch keeps running)"}>{zh ? "最小化" : "Minimize"}</button>
        ) : null}
        <button type="button" style={{ ...btn, border: 0, background: "none", color: "var(--text-muted)" }} onClick={close}>{zh ? "关闭" : "Close"}</button>
      </div>
    </div>
  );
}

function UpdaterPanel({ face }: { face?: "float" | "dock" }): any {
  const [ver, setVer] = useState<AppUpdateShape | null>(null);
  // Two-phase state: what the install channel allows and whether a staged
  // payload already waits for the (short) stop window.
  const [pre, setPre] = useState<any>(null);
  const [dl, setDl] = useState<any>(null);
  const [verErr, setVerErr] = useState<string | null>(null);
  const [verLoading, setVerLoading] = useState(false);
  const [handoffNote, setHandoffNote] = useState<string | null>(null);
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
    if (openedRef.current) return; // same open spell — don't refetch on re-renders
    openedRef.current = true;
    loadVersion();
    loadPreflight();
  }, []);

  // Esc closes the panel (the pre-redesign panel had it; aiti-float has no
  // global Esc handler for plain floats).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closePanel();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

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
  // The git-channel build spec the prefetch will run — shown before anyone clicks,
  // because a wrong distDir/build engine only surfaces minutes into a staged build.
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
  // Why the two-phase path is unavailable. A single "missing st CLI" line for
  // every case was wrong (and sent operators hunting a component that is
  // installed): the reason comes from the server's capability check.
  // "@ AI": hand the failure (command + intent + next steps + error) to the composer draft.
  const askAi = () => {
    const failed = dl?.status === "failed" ? dl : null;
    const command = String((failed?.log ?? []).find?.((line: string) => String(line).trim().startsWith("$ ")) ?? "")
      .replace(/^\$\s*/, "");
    const lang = escalateLang(document.documentElement.lang || navigator.language);
    const gitChannel = String(pre?.channel ?? "") === "git";
    const text = buildUpdateFailureText({
      target: String(pre?.target ?? failed?.version ?? ver?.latestVersion ?? ""),
      channel: String(pre?.channel ?? ""),
      installDir: String(pre?.installDir ?? ""),
      command,
      intent: lang === "zh"
        ? (gitChannel
          ? "在停服窗口内把源码检出安全地升级到目标提交（预构建 → 换树 → 必要时回滚）"
          : "两阶段升级：先预下载新版本，再在停服窗口内安装并重启")
        : (gitChannel
          ? "upgrade the source checkout to the target commit inside the stop window (prefetch → swap → rollback if needed)"
          : "two-phase upgrade: prefetch the new version, then install and restart inside the stop window"),
      nextCommands: [
        command ? `重新预下载：${command}` : "重新预下载：面板「检查更新」→ ① ",
        "查看暂存状态：pi-web update --prefetch-status --json",
        "停服后提交：pi-web update --commit --pkg-dir <安装目录>",
        "回滚上一次提交：pi-web update --rollback --pkg-dir <安装目录>",
      ],
      error: String(failed?.error ?? pre?.configuredReason ?? verErr ?? ""),
      logTail: tailLines(failed?.log ?? [], 12),
    }, lang);
    if (handoffToComposer(text, extSvc)) setHandoffNote(null);
    else setHandoffNote(t("当前窗口没有可用的 AI 输入框"));
  };

  const notConfiguredReason = String(pre?.configuredReason ?? "");
  const notConfiguredText = notConfigured
    ? notConfiguredReason === "channel-unsupported"
      ? t("当前是 npx 缓存里运行，没有可安装目录 —— 直接运行最新版（npx @aiti-ai/pi-web@latest）")
      : notConfiguredReason === "st-cli-missing"
        ? t("未找到两阶段升级组件（service-tunnels 的 st CLI）")
        : notConfiguredReason === "port-unresolved"
          ? t("无法确定本实例端口（无启动记录与启动参数）—— 可在 updater-settings.json 设 piWebPort")
          : t("找不到 pi-web 启动器（PI_WEB_PKG_DIR）—— 无法执行更新命令")
    : null;

  // closed under aiti-float → render nothing (the host mount point stays empty)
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
    <div
      className="aiti-updater"
      // float face root: aiti-float takes over drag/resize/persist/max; ⇱ (and the
      // LaunchSection minimize button) docks the panel to the right column where
      // UpdaterDockFace renders the same content as a tab. The DOCK face renders the
      // same component WITHOUT these attrs (embedded=true pattern: float scan must
      // skip it, otherwise the fixed-position takeover rips it out of the tab body).
      {...(face === "dock" ? {} : {
        "data-ext-float": "1",
        "data-ext-float-full": "1",
        "data-ext-float-key": UPDATER_KEY,
        "data-ext-float-dock": "right-panel",
        "data-ext-float-w": 560,
        "data-ext-float-h": 620,
        "data-ext-float-min-w": 380,
      })}
      style={{
        minWidth: face === "dock" ? 0 : "340px", maxWidth: face === "dock" ? "none" : "560px",
        ...(face === "dock" ? { width: "100%", height: "100%", boxShadow: "none", border: "none", borderRadius: 0 } : {}),
        // float layout baseline: the shell (aiti-float) sets flex column + overflow
        // hidden — the body below is the scroll container (flex:1) in every state
        display: "flex", flexDirection: "column",
        // self-contained chrome: the float shell (aiti-float) may be absent on
        // some deployments — the panel must stay readable without it
        background: "var(--bg-panel, var(--bg, #ffffff))",
        border: face === "dock" ? "none" : "1px solid var(--border, #d0d0d0)",
        borderRadius: face === "dock" ? 0 : "10px",
        boxShadow: face === "dock" ? "none" : "0 8px 28px rgba(0,0,0,.18)",
        color: "var(--text, #1a1a1a)",
      }}>
      <div style={{ display: "flex", gap: "8px", alignItems: "center", padding: "8px 12px", borderBottom: "1px solid var(--border, #e0e0e0)", background: "var(--bg-panel, var(--bg, #fff))", flexShrink: 0 }}>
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

      <div className="body" style={{ padding: "10px 12px", display: "flex", flexDirection: "column", gap: "10px", flex: 1, minHeight: 0, overflowY: "auto" }}>
        {/* 0) live launch progress (two-phase): the float/dock/max window for the
            assistant startup — state driven by entry.tsx via the launch store */}
        <LaunchSection face={face} />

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
          <a href={changelogUrl()} target="_blank" rel="noopener noreferrer"
            style={{ fontSize: 12, color: "var(--text-muted, #666)", textDecoration: "none", whiteSpace: "nowrap" }}>
            {t("更新日志")} ↗
          </a>
        </div>
        {specLine && !notConfigured ? (
          <div style={{ fontSize: 11, color: "var(--text-muted)", lineHeight: 1.5, wordBreak: "break-all" }}>
            {t("本次将执行")}: {specLine}
            {spec?.buildEnv ? ` · env ${String(spec.buildEnv).slice(0, 120)}` : ""}
          </div>
        ) : null}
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
          <div style={{ fontSize: 11, color: "var(--warn)", display: "flex", gap: 8, alignItems: "flex-start" }}>
            <span style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" as const }}>
              ✗ {t("下载失败")}: {String(dl?.error || "").slice(0, 200)}
            </span>
            <button type="button" onClick={askAi} title={t("把这次失败交给 AI——已执行命令 / 意图 / 后续命令 / 错误都会附上（不自动发送）")}
              style={{ flexShrink: 0, height: 20, padding: "0 7px", borderRadius: 5, fontSize: 10.5, fontWeight: 600, cursor: "pointer",
                background: "color-mix(in srgb, var(--accent) 14%, transparent)", color: "var(--accent)",
                border: "1px solid color-mix(in srgb, var(--accent) 45%, transparent)" }}>@ AI</button>
          </div>
        ) : null}
        {handoffNote ? <div style={{ fontSize: 10.5, color: "var(--text-muted)" }}>⚠ {handoffNote}</div> : null}
      </div>
    </div>
  );
}
