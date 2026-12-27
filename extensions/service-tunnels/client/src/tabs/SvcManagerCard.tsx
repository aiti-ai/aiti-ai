/**
 * tabs/SvcManagerCard — service management card for the Pi-web tab (SelfTab).
 *
 * Data source: the aiti-updater extension's /run-status API (form detection via
 * cgroup + systemctl UnitFileState persistence; launch sampling; version
 * compare). Actions go through the same extension's /register, /launch,
 * /bare/* and /service/* routes. When aiti-updater is not deployed the card
 * degrades to a one-line hint and never blocks the tab.
 */
import { useEffect, useRef, useState } from "react";
import { apiUrl, extSvc, ensureMaterialized, onExtSvcChange } from "../host-shim";
import { ConfirmDialog } from "../dialog/shared";

const UPD = "/api/extensions/aiti-updater";

type RunStatus = {
  form?: "service" | "manual" | "unknown";
  unit?: string | null;
  unitFile?: string | null;
  unitState?: string | null;
  unitEnabled?: string | null;
  pid?: number | null;
  uptimeMs?: number | null;
  serviceName?: string | null;
  displayName?: string | null;
  manager?: string | null;
  port?: number | null;
  basePath?: string | null;
  launch?: { cmd: string; args: string[]; cwd: string } | null;
  envKeys?: string[];
  /** KEY=value map for the details table (run-status sends it alongside envKeys;
  *  sampled runtime config only — ports/paths/flags, no credentials). */
  env?: Record<string, string>;
  versions?: { current?: string; latest?: string; upToDate?: boolean } | null;
  upgradeConfig?: string;
};

const tailPath = (p: string): string => {
  try {
    const parts = String(p).split("/").filter(Boolean);
    return parts.length <= 2 ? String(p) : "…/" + parts.slice(-2).join("/");
  } catch {
    return String(p);
  }
};

/** 可点击 PID：打开 aiti-proc-tree 的进程详情抽屉（跨扩展客户端服务；
 *  未加载时退化为纯文本）。aiti-proc-tree 是懒扩展：首帧通常还没注册，
 *  先 ensureMaterialized 拉包，服务上线后重渲染（与 aiti-agent-badge 的
 *  PID 行同一模式）。 */
function PidValue({ pid, t }: { pid: number; t: (k: string, params?: Record<string, string>) => string }) {
  const [openProcDetails, setOpenProcDetails] = useState<((pid: number) => void) | undefined>(() => extSvc<(pid: number) => void>("aiti-proc-tree.openPid"));
  useEffect(() => {
    if (openProcDetails) return;
    ensureMaterialized("aiti-proc-tree");
    const off = onExtSvcChange((key, phase) => {
      if (key === "aiti-proc-tree.openPid") setOpenProcDetails(phase === "up" ? extSvc<(pid: number) => void>("aiti-proc-tree.openPid") : undefined);
    });
    return () => { off?.(); };
  }, [openProcDetails]);
  if (!openProcDetails) return <>{pid}</>;
  return (
    <button
      type="button"
      title={`${t("services.svcPidOpen")} — pid ${pid}`}
      onClick={() => { try { openProcDetails(pid); } catch { /* panel may have just unloaded */ } }}
      style={{ background: "none", border: "none", padding: 0, margin: 0, color: "var(--accent, #4c8bf5)", cursor: "pointer", font: "inherit", textDecoration: "underline", textUnderlineOffset: 2 }}
    >{pid}</button>
  );
}

export function SvcManagerCard({ t, onChanged, applyEnvValue, onApplyEnv }: { t: (k: string, params?: Record<string, string>) => string; onChanged?: () => void; /** 页面实时参数（PI_WEB_EXPOSE 值）：应用到服务/注册为服务的确认弹窗展示 + 注册时写入 */ applyEnvValue?: string | null; onApplyEnv?: () => Promise<void> }) {
  const [st, setSt] = useState<RunStatus | null>(null);
  // "check" = first load in flight · "ok" = last poll answered · "missing" =
  // the API returned 404 (extension truly absent) · "failed" = timeout or
  // server error (cold npm version check can take seconds on Windows; a slow
  // first answer must not read as "not deployed")
  const [avail, setAvail] = useState<"check" | "ok" | "missing" | "failed">("check");
  const [busy, setBusy] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  /** aiti-cmd session of the last upgrade-assistant launch (boot-log tailer). Fetched from
   *  the updater so the "view launch log" entry survives a page reload. */
  const [launchLog, setLaunchLog] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [regName, setRegName] = useState("piweb");
  // 注册管理器选择：占用者指纹（一致性）→ 持久化偏好 → auto（预检打开时预置）
  const [regManager, setRegManager] = useState("auto");
  const [pf, setPf] = useState<any | null>(null);
  const [pfOpen, setPfOpen] = useState(false);
  // 顶部服务管理的确认弹窗（应用到服务 / 注册为服务共用）：先看到服务名、
  // 启动命令、将写入的 PI_WEB_EXPOSE 与影响，再执行——不盲点
  const [confirmState, setConfirmState] = useState<{ title: string; body: React.ReactNode; onConfirm: () => Promise<void> } | null>(null);

  // 注册确认体：服务名 + 启动命令 + （可选）PI_WEB_EXPOSE + 影响说明。
  // 注册同时把页面实时参数烧进服务环境（assistant 安装时写入 NSSM/unit env）
  // 注册确认体：服务名 + 管理器选择 + 启动命令 + （可选）PI_WEB_EXPOSE + 影响说明。
  // 管理器默认预选：现有注册（一致性）→ 持久化偏好 → auto；切换在位管理器时
  // 确认框双明示 from → to，并以 replace 执行（服务端 409 守卫兜底）。
  const registerConfirm = (replace: boolean) => {
    const switchFrom = pf?.occupierManager && regManager !== "auto" && pf.occupierManager !== regManager && pf.occupierManager !== "foreign"
      ? String(pf.occupierManager) : null;
    const needsReplace = replace || !!switchFrom;
    return {
    title: t("services.svcRegister"),
    body: (
      <div>
        <div>{t("services.svcNameLabel")}: <b style={{ color: "var(--text)" }}>{regName.trim() || "piweb"}</b>{needsReplace ? <span style={{ color: "var(--danger, #f87171)" }}> · {t("services.pfReplace")}</span> : null}</div>
        <div style={{ marginTop: 4 }}>{t("services.pfManagerLabel")}: <b style={{ color: "var(--text)" }}>{regManager === "auto" ? t("services.pfManagerAuto") : regManager}</b>{switchFrom ? <span style={{ color: "var(--danger, #f87171)" }}> ({t("services.pfManagerSwitch", { from: switchFrom, to: regManager })})</span> : null}</div>
        {st?.launch ? <div style={{ marginTop: 4, fontFamily: "var(--font-mono)", wordBreak: "break-all", color: "var(--text)" }}>{String(st.launch.cmd)} {(st.launch.args || []).join(" ")}</div> : null}
        {applyEnvValue ? (
          <div style={{ marginTop: 4 }}>
            {t("services.svcApplyEnvLabel")}:
            <div style={{ fontFamily: "var(--font-mono)", wordBreak: "break-all", color: "var(--text)", margin: "2px 0" }}>PI_WEB_EXPOSE="{applyEnvValue}"</div>
          </div>
        ) : null}
        <div style={{ marginTop: 6 }}>{t("services.svcRegisterEffect")}</div>
      </div>
    ),
    onConfirm: async () => {
      const gen = await post("/register", { name: regName.trim() || "piweb", replace: needsReplace, manager: regManager || "auto", ...(applyEnvValue ? { env: { PI_WEB_EXPOSE: applyEnvValue } } : {}) }) as any;
      await post("/launch", { config: gen.configPath, source: sourcePage() });
      setPfOpen(false);
      onChanged?.();
    },
    };
  };
  const alive = useRef(true);
  // Re-arm on effect re-run: React StrictMode (dev) runs effect → cleanup →
  // effect, and without the re-assignment alive stays false forever, so every
  // successful poll drops its result and the card freezes on its loading state.
  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  const poll = async () => {
    try {
      // generous timeout: the first poll after a cold start runs the version
      // check (`npm view`) and the SCM/systemd probe inside one request
      const r = await fetch(apiUrl(`${UPD}/run-status`), { signal: AbortSignal.timeout(15000) });
      if (!r.ok) {
        // 404 = the extension is really absent; anything else is a transient
        // probe failure — retryable, never reported as "not deployed"
        if (alive.current) { setAvail(r.status === 404 ? "missing" : "failed"); setSt(null); }
        return;
      }
      const j = (await r.json()) as RunStatus;
      if (alive.current) { setSt(j); setAvail("ok"); }
    } catch {
      if (alive.current) { setAvail("failed"); setSt(null); }
    }
  };
  // Event-driven refresh (mount + window focus / visibility / online), no interval: the run
  // form only changes through operator actions, and every action re-polls explicitly.
  useEffect(() => {
    poll();
    const onWake = () => { if (document.visibilityState !== "hidden") poll(); };
    window.addEventListener("focus", onWake);
    window.addEventListener("online", onWake);
    document.addEventListener("visibilitychange", onWake);
    return () => {
      window.removeEventListener("focus", onWake);
      window.removeEventListener("online", onWake);
      document.removeEventListener("visibilitychange", onWake);
    };
  }, []);

  const sourcePage = () => ({ url: window.location.href.split("?tk=")[0], title: document.title });
  const post = async (path: string, body?: unknown) => {
    const r = await fetch(apiUrl(`${UPD}${path}`), { method: "POST", headers: { "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
    const j = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error((j as any).error || `HTTP ${r.status}`);
    return j;
  };
/** ONE way to reach the assistant, shared by every action on this card: aiti-updater's
 *  launch flow probes each candidate from THIS browser and lists the reachable ones. Doing
 *  it locally meant opening the server-side guess (http://127.0.0.1:<port>/) — dead for
 *  anyone not on the host — and getting blocked as a non-gesture popup. */
const launchAssistant = async (opts: { config?: string; exposeMode?: string; plan?: string }) => {
  const svc = extSvc<(o?: { config?: string; exposeMode?: string; plan?: string }) => Promise<any>>("aiti-updater.launch-and-show");
  if (typeof svc === "function") {
    await svc(opts);
    // The updater owns the launch; re-read its last-launch instead of trusting a return
    // value, so the "Launch log" entry appears from the same single source of truth.
    try {
      const r = await fetch(apiUrl(`${UPD}/last-launch`), { cache: "no-store" });
      const j = await r.json();
      if (j?.available && j.cmdSessionId) setLaunchLog(String(j.cmdSessionId));
    } catch { /* no terminal available */ }
    return;
  }
  // Defensive fallback (updater disabled): report what the server knows, never open it.
  const j = await post("/launch", { ...opts, source: sourcePage() }) as any;
  if (j?.cmdSessionId) setLaunchLog(String(j.cmdSessionId));
  const urls = (j?.urls || []).filter((u: any) => u.reachable).map((u: any) => u.url);
  setMsg(urls.length ? `${t("services.svcLaunchOpen")} ${urls[0]}` : t("services.svcLaunchNoUrl"));
};

  // ---- Action preflight (plan) -------------------------------------------
  // Every action that touches the service shows WHAT it will run first: the
  // updater's /plan projects the argv + preconditions without executing, and
  // /bootlog gives the current run's log tail so a failure is debuggable from
  // here instead of only in a terminal.
  const [plan, setPlan] = useState<any | null>(null);
  const [planOpen, setPlanOpen] = useState(false);
  const [planLog, setPlanLog] = useState<string[] | null>(null);
  const [planCopied, setPlanCopied] = useState(false);
  const planExec = useRef<(() => Promise<void>) | null>(null);

  const openPlan = async (action: string, exec: () => Promise<void>, extra?: Record<string, unknown>) => {
    setBusy("plan"); setMsg(null); setPlanLog(null); setPlanCopied(false);
    try {
      const r = await fetch(apiUrl(`${UPD}/plan`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ action, ...(extra ?? {}) }),
      }).then((x) => x.json());
      if (r?.error) throw new Error(String(r.error));
      planExec.current = exec;
      setPlan(r); setPlanOpen(true);
    } catch (e) {
      setMsg(t("services.svcFailed") + ": " + String((e as Error).message).slice(0, 120));
    } finally { if (alive.current) setBusy(null); }
  };

  const loadPlanLog = async () => {
    setBusy("plan-log");
    try {
      const r = await fetch(apiUrl(`${UPD}/bootlog?tail=60`), { cache: "no-store" }).then((x) => x.json());
      setPlanLog(Array.isArray(r?.lines) ? r.lines : []);
    } catch { setPlanLog([]); }
    finally { if (alive.current) setBusy(null); }
  };

  const act = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key); setMsg(null);
    try { await fn(); onChanged?.(); await poll(); } catch (e) { setMsg(t("services.svcFailed") + ": " + String((e as Error).message).slice(0, 120)); } finally { if (alive.current) setBusy(null); }
  };

  useEffect(() => {
    let alive2 = true;
    (async () => {
      try {
        const r = await fetch(apiUrl(`${UPD}/last-launch`), { cache: "no-store" });
        const j = await r.json();
        if (alive2 && j && j.available && j.cmdSessionId) setLaunchLog(String(j.cmdSessionId));
      } catch { /* updater absent → no entry */ }
    })();
    return () => { alive2 = false; };
  }, []);

  const card: React.CSSProperties = { border: "1px solid var(--border)", borderRadius: 10, padding: "12px 14px", background: "var(--bg-panel)" };
  const label: React.CSSProperties = { fontSize: 12.5, fontWeight: 600, color: "var(--text)", marginBottom: 8 };
  const kv: React.CSSProperties = { fontSize: 11.5, color: "var(--text-dim)" };
  const btn: React.CSSProperties = { height: 28, padding: "0 9px", display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11.5, borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg-panel)", color: "var(--text)", cursor: busy ? "wait" : "pointer" };
  const danger: React.CSSProperties = { ...btn, color: "var(--danger, #f87171)", borderColor: "color-mix(in srgb, var(--danger, #f87171) 40%, var(--border))" };
  const primary: React.CSSProperties = { ...btn, background: "var(--accent)", borderColor: "var(--accent)", color: "var(--accent-contrast, #fff)", fontWeight: 600 };

  if (avail === "missing") {
    return (
      <div style={card}>
        <div style={label}>{t("services.svcTitle")}</div>
        <div style={{ fontSize: 12, color: "var(--text-dim)" }}>{t("services.svcUnavailable")}</div>
      </div>
    );
  }
  if (!st) {
    return (
      <div style={card}>
        <div style={label}>{t("services.svcTitle")}</div>
        <div style={{ fontSize: 12, color: "var(--text-dim)", display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span>{avail === "failed" ? t("services.svcCheckFailed") : t("services.svcLoading")}</span>
          {avail === "failed" ? (
            <button style={btn} onClick={() => { setAvail("check"); poll(); }}>↻ {t("services.svcRetry")}</button>
          ) : null}
        </div>
      </div>
    );
  }

  const form = st.form || "unknown";
  const isSvc = form === "service";
  const dotColor = form === "service" ? "var(--ok, #16a34a)" : form === "manual" ? "var(--warn, #d97706)" : "var(--text-dim)";
  const formLabel = isSvc ? t("services.svcFormService") : form === "manual" ? t("services.svcFormBare") : t("services.svcFormUnknown");
  const up = st.versions?.upToDate;

  return (
    <div style={card}>
      <div style={label}>{t("services.svcTitle")}</div>

      {/* single identity row: dot + form + name · manager · unit · cmd · port · cwd · latest */}
      <div style={{ display: "flex", flexWrap: "wrap", alignItems: "center", gap: "4px 10px", fontSize: 12 }}>
        <span style={{ width: 8, height: 8, borderRadius: "50%", background: dotColor, flexShrink: 0, boxShadow: `0 0 0 3px color-mix(in srgb, ${dotColor} 18%, transparent)` }} />
        <b>{formLabel}</b>
        <span style={kv}>·</span>
        {st.serviceName ? <span style={kv}><b style={{ color: "var(--text)" }}>{st.serviceName}</b>{st.manager ? ` · ${st.manager}` : ""}</span> : null}
        {st.unit ? <span style={kv} title={st.unitFile || ""}>· {t("services.svcUnit")} {st.unit}</span> : null}
        {st.launch ? <span style={kv} title={`${st.launch.cmd} ${(st.launch.args || []).join(" ")}`}>· {String(st.launch.cmd).split("/").pop()} {Array.isArray(st.launch.args) && st.launch.args[0] ? String(st.launch.args[0]).split("/").pop() : ""}</span> : null}
        <span style={kv}>· :{st.port ?? "?"}{st.launch?.cwd ? ` · ${tailPath(st.launch.cwd)}` : ""}</span>
        {st.versions?.latest ? (
          <span style={kv} title={t("services.svcVersionsTip")}>
            · {t("services.svcLatest")} {st.versions.latest} {up ? <span style={{ color: "var(--ok, #16a34a)" }}>✓</span> : <span style={{ color: "var(--accent)" }}>· {t("services.svcUpdateAvailable")}</span>}
          </span>
        ) : null}
        <span style={{ marginLeft: "auto", display: "flex", gap: 6, flexWrap: "wrap", justifyContent: "flex-end" }}>
          {/* Update hidden unless the version compare POSITIVELY says an update exists:
              versions data missing (no npmCheck configured) must not render a button
              that can only fail — same rule as the upgrade panel (operator rule).
              NOT limited to the service form: a bare process upgrades through the same
              assistant (stop byPort → swap → start), and showing "update available"
              without any entry point just left the operator stuck. */}
          {up === false ? (
            <button style={primary} disabled={busy !== null}
              onClick={() => openPlan("update", async () => {
                // Delegate to aiti-updater's launch flow: it probes every candidate from
                // THIS browser and shows the reachable ones as links. Opening a URL here
                // could only ever be the server-side guess (usually http://127.0.0.1:…,
                // useless to anyone not on the host).
                await act("upgrade", async () => { await launchAssistant({}); });
              })}
              title={t("services.svcUpgradeHint")}>
              ↓ {t("services.svcUpgrade")}
            </button>
          ) : null}
          {launchLog ? (
            <button style={btn} disabled={busy !== null}
              onClick={() => {
                const open = extSvc<(id: string, title?: string) => void>("aiti-cmd.open-session");
                if (typeof open === "function") {
                  try { open(launchLog, t("services.svcLaunchLog")); return; } catch { /* fall through */ }
                }
                setMsg(t("services.svcLaunchNoTerminal"));
              }}
              title={t("services.svcLaunchLogHint")}>
              ▤ {t("services.svcLaunchLogBtn")}
            </button>
          ) : null}
          <button style={btn} disabled={busy !== null} onClick={() => setOpen(!open)}>ℹ {t("services.svcDetails")}</button>
          {isSvc && onApplyEnv ? (
            <button style={btn} disabled={busy !== null} onClick={() => setConfirmState({
              title: t("services.selfApplySvc"),
              body: (
                <div>
                  <div>{t("services.svcNameLabel")}: <b style={{ color: "var(--text)" }}>{String(st.serviceName || "")}</b></div>
                  <div style={{ marginTop: 4 }}>{t("services.svcApplyEnvLabel")}:</div>
                  <div style={{ fontFamily: "var(--font-mono)", wordBreak: "break-all", color: "var(--text)", margin: "2px 0 6px" }}>PI_WEB_EXPOSE="{applyEnvValue}"</div>
                  <div>{t("services.svcApplyEffect")}</div>
                </div>
              ),
              onConfirm: async () => { await onApplyEnv(); },
            })} title={t("services.selfApplySvcHint")}>⤓ {t("services.selfApplySvc")}</button>
          ) : null}
          {!isSvc ? (
            <button style={primaryOutline()} disabled={busy !== null} onClick={async () => {
              setBusy("preflight"); setMsg(null);
              try {
                const r = await fetch(apiUrl(`${UPD}/register-preflight`)).then((x) => x.json());
                // 管理器预选：占用者指纹（一致性）→ 持久化偏好 → auto
                setRegManager(String(r.occupierManager || r.preference || "auto"));
                setPf(r); setPfOpen(true);
              } catch (e) { setMsg(t("services.svcFailed") + ": " + String((e as Error).message).slice(0, 120)); }
              finally { setBusy(null); }
            }} title={t("services.svcRegisterHint")}>▶ {t("services.svcRegister")}</button>
          ) : null}
          <button style={btn} disabled={busy !== null} onClick={() => openPlan("restart", async () => {
            // restart goes through the assistant too: the operator watches the
            // stop -> start -> health verification live; one auto-retry on a
            // failed start; terminal page stays up with the result.
            await act("restart", async () => {
              const gen = await post("/assist-plan", { plan: "restart-service" });
              await launchAssistant({ config: gen.configPath, plan: "restart-service" });
            });
          })} title={t("services.svcRestartAssistantHint")}>⟳ {t("services.svcRestart")}</button>
          <button style={danger} disabled={busy !== null} onClick={() => openPlan("stop", async () => {
            // terminal stop goes through the assistant: an external process
            // survives the parent going down and shows the stop output + the
            // stop verification. Confirm gate = the assistant window's trigger.
            await act("stop", async () => {
              const gen = await post("/assist-plan", { plan: "stop-service" });
              await launchAssistant({ config: gen.configPath, plan: "stop-service" });
            });
          })} title={t("services.svcStopAssistantHint")}>⏹ {t("services.svcStop")}</button>
          {isSvc ? (
            <button style={danger} disabled={busy !== null} onClick={() => openPlan("unregister", async () => {
              // unregister is terminal: it runs in the assistant so the process
              // cannot die mid-flight — the assistant shows the removal output,
              // the stop verification and the manual relaunch command.
              await act("unregister", async () => {
                const gen = await post("/assist-plan", { plan: "unregister-service" });
                await launchAssistant({ config: gen.configPath, plan: "unregister-service" });
              });
            })} title={t("services.svcUnregisterHint")}>⤫ {t("services.svcUnregister")}</button>
          ) : null}
        </span>
      </div>

      {msg ? <div style={{ marginTop: 8, fontSize: 11.5, color: "var(--danger, #f87171)" }}>{msg}</div> : null}

      {/* action preflight: what will run + precondition checklist + log tail */}
      {planOpen && plan ? (
        <div style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "8px 10px", marginTop: 8, fontSize: 11.5 }}>
          <div style={{ fontWeight: 600, marginBottom: 4 }}>{t("services.planWillRun")}</div>
          <div style={{ display: "flex", gap: 6, alignItems: "flex-start" }}>
            <code style={{ flex: 1, fontFamily: "var(--font-mono)", wordBreak: "break-all", color: "var(--text)", background: "var(--bg-subtle, rgba(127,127,127,.07))", padding: "4px 6px", borderRadius: 5 }}>
              {String(plan.display || (plan.argv || []).join(" "))}
            </code>
            <button style={btn} onClick={() => {
              void navigator.clipboard?.writeText(String(plan.display || (plan.argv || []).join(" ")));
              setPlanCopied(true);
            }}>{planCopied ? t("services.planCopied") : t("services.planCopy")}</button>
          </div>

          {Array.isArray(plan.checks) && plan.checks.length ? (
            <div style={{ marginTop: 8 }}>
              <div style={{ color: "var(--text-dim)", marginBottom: 3 }}>{t("services.planChecks")}</div>
              {plan.checks.map((c: any) => {
                // The server ships data, not prose (it has no locale): every string here
                // comes from this extension's i18n table, so a zh card stays zh.
                const id = String(c.id);
                const label = t(`services.check.${id}.label`);
                const data = (c.data ?? {}) as Record<string, unknown>;
                const stateKey = c.ok ? `services.check.${id}.ok` : `services.check.${id}.fail`;
                const state = t(stateKey);
                const hint = c.ok ? null : t(`services.check.${id}.hint`);
                return (
                  <div key={id} style={{ marginBottom: 3 }}>
                    <span style={{ color: c.ok ? "var(--ok)" : "var(--danger, #f87171)" }}>{c.ok ? "✓" : "✗"}</span>{" "}
                    <b>{label === `services.check.${id}.label` ? id : label}</b>
                    {id === "unit" && !c.ok ? null : (
                      <span style={{ color: "var(--text-dim)" }}>
                        {" · "}
                        {id === "unit" && data.unit
                          ? t("services.check.unit.ok").replace("{unit}", String(data.unit))
                          : id === "unit"
                            ? t("services.check.unit.okRuntime")
                            : state === stateKey
                              ? (c.raw ? String(c.raw) : "")
                              : state.replace("{mode}", String(data.mode ?? "?")).replace("{unit}", String(data.unit ?? ""))}
                      </span>
                    )}
                    {hint && hint !== `services.check.${id}.hint` ? (
                      <div style={{ color: "var(--warn, #b45309)", marginLeft: 14 }}>{hint}</div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          ) : null}

          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
            <button style={primary} disabled={busy !== null || (Array.isArray(plan.checks) && plan.checks.some((c: any) => !c.ok && (c.id === "config" || c.id === "token")))}
              title={t("services.planHint")}
              onClick={() => {
                const fn = planExec.current;
                setPlanOpen(false);
                if (fn) void fn();
              }}>{t("services.planRun")}</button>
            <button style={btn} disabled={busy !== null} onClick={() => void loadPlanLog()}>{t("services.planLog")}</button>
            <button style={btn} onClick={() => { setPlanOpen(false); setPlan(null); setPlanLog(null); }}>{t("services.planCancel")}</button>
          </div>
          <div style={{ marginTop: 4, fontSize: 10.5, color: "var(--text-dim)" }}>
            {t("services.planHint")}
            {plan.note === "generated-config" ? " " + t("services.planGeneratedConfig") : ""}
          </div>

          {planLog ? (
            <pre style={{ marginTop: 6, maxHeight: 200, overflow: "auto", fontFamily: "var(--font-mono)", fontSize: 10.5, background: "var(--bg-subtle, rgba(127,127,127,.07))", padding: "6px 8px", borderRadius: 5, whiteSpace: "pre-wrap", color: "var(--text-dim)" }}>
              {planLog.length ? planLog.join("\n") : t("services.planLogEmpty")}
            </pre>
          ) : null}
        </div>
      ) : null}

      {/* preflight three-state panel */}
      {pfOpen && pf ? (
        <div style={{ border: "1px solid var(--border)", borderRadius: 8, padding: "8px 10px", marginTop: 8, fontSize: 11.5 }}>
          <div style={{ fontWeight: 600, marginBottom: 6 }}>
            {pf.state === "free" && <span style={{ color: "var(--ok)" }}>✓ {t("services.pfFree")}</span>}
            {pf.state === "self-managed" && <span style={{ color: "var(--accent)" }}>✓ {t("services.pfSelfManaged")}</span>}
            {pf.state === "conflict" && <span style={{ color: "var(--danger, #f87171)" }}>⚠ {t("services.pfConflict")}</span>}
            {pf.state === "bare" && <span>{t("services.pfBare")}</span>}
          </div>
          {pf.occupierPid ? (
            <div style={{ color: "var(--text-dim)", marginBottom: 6 }}>
              {t("services.pfOccupier")}: pid {pf.occupierPid}{pf.occupierUnit ? ` · ${pf.occupierUnit}` : ""}{pf.occupierExecStart ? <div style={{ fontFamily: "var(--font-mono)", wordBreak: "break-all" }}>{pf.occupierExecStart}</div> : null}
            </div>
          ) : null}
          {/* 管理器选择：仅列本机可用项；预选占用者/偏好（见方案 2026-12-03）*/}
          {Array.isArray(pf.managerMatrix) && pf.managerMatrix.length ? (
            <div style={{ marginBottom: 6 }}>
              <div style={{ color: "var(--text-dim)", marginBottom: 4 }}>{t("services.pfManagerLabel")}</div>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                {pf.managerMatrix.filter((m: any) => m.available).map((m: any) => (
                  <button key={m.id} style={m.id === regManager ? { ...btn, color: "var(--accent)", borderColor: "var(--accent)" } : btn}
                    disabled={busy !== null} title={m.note || m.id}
                    onClick={() => setRegManager(String(m.id))}>{m.id === "auto" ? t("services.pfManagerAuto") : m.id}</button>
                ))}
              </div>
              {pf.occupierManager && pf.occupierManager !== "foreign" && pf.occupierManager !== regManager ? (
                <div style={{ marginTop: 4, color: "var(--text-dim)" }}>{t("services.pfManagerIncumbent", { manager: String(pf.occupierManager) })}</div>
              ) : null}
            </div>
          ) : null}
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {pf.state === "self-managed" ? (
              <>
                <button style={{ ...btn, color: "var(--ok)", borderColor: "var(--ok)" }} disabled={busy !== null} onClick={async () => {
                  setPfOpen(false); setMsg(t("services.pfAdopted")); onChanged?.(); await poll();
                }}>{t("services.pfAdopt")}</button>
                <button style={danger} disabled={busy !== null} onClick={() => setConfirmState(registerConfirm(true))}>{t("services.pfReregister")}</button>
              </>
            ) : null}
            {pf.state === "conflict" ? (
              <>
                <button style={danger} disabled={busy !== null} onClick={() => setConfirmState(registerConfirm(true))}>{t("services.pfReplace")}</button>
                <button style={btn} onClick={() => setPfOpen(false)}>{t("services.pfCancel")}</button>
              </>
            ) : null}
            {pf.state === "free" || pf.state === "bare" ? (
              <>
                <button style={primary} disabled={busy !== null} onClick={() => setConfirmState(registerConfirm(false))}>{t("services.svcRegister")}</button>
                <button style={btn} onClick={() => setPfOpen(false)}>{t("services.pfCancel")}</button>
              </>
            ) : null}
          </div>
        </div>
      ) : null}

      {/* register name row (bare form only) */}
      {!isSvc ? (
        <div style={{ display: "flex", alignItems: "center", gap: 8, marginTop: 8, fontSize: 11.5 }}>
          <span style={{ color: "var(--text-dim)" }}>{t("services.svcNameLabel")}</span>
          <input value={regName} onInput={(e: any) => setRegName(e.target.value)}
            style={{ padding: "3px 8px", borderRadius: 5, border: "1px solid var(--border)", background: "var(--bg)", color: "var(--text)", width: 150 }} />
        </div>
      ) : null}

      {/* details table (Details toggles) — plain React nodes: run-status values are
          filesystem paths (and a path may legitimately contain markup characters) */}
      {open ? (
        <table style={{ width: "100%", borderCollapse: "collapse", marginTop: 8, fontSize: 11.5 }}>
          <tbody>
            {([
              [t("services.svcF"), form],
              st.serviceName ? [t("services.svcNameLabel"), <span><b>{st.serviceName}</b>{st.displayName ? ` (${st.displayName})` : ""}</span>] : null,
              st.manager ? [t("services.svcManager"), st.manager] : null,
              st.unit ? [t("services.svcUnit"), (
                <span>
                  {st.unit}
                  {st.unitFile ? <><br /><span style={{ opacity: 0.7 }}>{st.unitFile}</span></> : null}
                  {st.unitState ? <> · <span style={{ color: "var(--ok)" }}>{st.unitState}</span>{st.unitEnabled ? " · " + st.unitEnabled : null}</> : null}
                </span>
              )] : null,
              st.pid ? ["pid", <PidValue pid={st.pid} t={t} />] : null,
              st.launch ? [t("services.svcCmd"), (
                <span>
                  <span style={{ fontFamily: "var(--font-mono)" }}>{st.launch.cmd} {(st.launch.args || []).join(" ")}</span>
                  <br /><span style={{ opacity: 0.7 }}>cwd: {st.launch.cwd}</span>
                </span>
              )] : null,
              [t("services.svcListen"), `:${st.port ?? "?"} (127.0.0.1) · ${t("services.svcBasePath")} ${st.basePath || "/"}`],
              st.env && Object.keys(st.env).length ? ["env", (
                <span>
                  {Object.entries(st.env).map(([k, v]) => (
                    <div key={k} style={{ fontFamily: "var(--font-mono)" }}>{k}={v}</div>
                  ))}
                </span>
              )] : st.envKeys?.length ? ["env", st.envKeys.join(" · ")] : null,
              st.form === "manual" ? [t("services.svcStopHow"), t("services.svcStopHowVal")] : null,
              st.versions ? [t("services.svcVersions"), (
                <span>
                  current <b>{st.versions.current ?? "-"}</b> · {t("services.svcLatest")} <b>{st.versions.latest ?? "-"}</b>
                  {" · "}
                  {up ? <span style={{ color: "var(--ok)" }}>✓</span> : <span style={{ color: "var(--accent)" }}>{t("services.svcUpdateAvailable")}</span>}
                </span>
              )] : null,
            ] as Array<[string, React.ReactNode] | null>).filter((row): row is [string, React.ReactNode] => row !== null).map(([k, v], i) => (
              <tr key={i}>
                <td style={{ padding: "4px 0", color: "var(--text-dim)", whiteSpace: "nowrap", width: 110, verticalAlign: "top" }}>{k}</td>
                <td style={{ padding: "4px 0", wordBreak: "break-all" }}>{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {confirmState ? (
        <ConfirmDialog
          title={confirmState.title}
          body={confirmState.body}
          confirmLabel={t("services.svcConfirmGo")}
          cancelLabel={t("services.pfCancel")}
          onConfirm={() => {
            const c = confirmState;
            setConfirmState(null);
            setBusy("confirm");
            c.onConfirm().then(() => poll()).catch((e) => setMsg(t("services.svcFailed") + ": " + String((e as Error).message).slice(0, 120))).finally(() => { if (alive.current) setBusy(null); });
          }}
          onCancel={() => setConfirmState(null)}
        />
      ) : null}
      <div style={{ marginTop: 6, fontSize: 10.5, color: "var(--text-dim)" }}>{t("services.svcSource")}</div>
    </div>
  );

  function primaryOutline(): React.CSSProperties {
    return { ...btn, color: "var(--accent)", borderColor: "color-mix(in srgb, var(--accent) 55%, var(--border))", fontWeight: 600 };
  }
}
