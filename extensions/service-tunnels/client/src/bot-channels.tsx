/**
 * BotChannelsColumn v2 — right column of the "Open on phone" card: cc-connect
 * bootstrap, platform binding and per-channel management, all in place.
 *
 * Phase machine (unchanged contract): loading / absent / disabled / failed /
 * needBin / needConfig / stopped / ready. v2 turns the panel-jump actions into
 * in-place ones:
 *   needBin    → install in place (managed bin, GitHub+Gitee sources)
 *   needConfig → one-click bootstrap (bin version gate; weixin placeholder needs
 *                ≥ v1.5.4-aiti.3), current pi-web workspace as the project's
 *                work_dir, folder name as the project name
 *   stopped    → start (the server confirms liveness before answering ok)
 *   ready      → project cards (rename / workspace via project-patch, restart),
 *                channels with credentials management (masked config-read,
 *                platform-save merge semantics), weixin QR binding via the
 *                standalone setup command, unbind danger zone
 *
 * Everything degrades to the panel jump when an in-place call fails.
 */
import { useState, useEffect, useRef } from "react";
import { useI18n, apiUrl, extSvc, ensureMaterialized, hostCwd } from "./host-shim";
import { uiConfirm } from "@aiti-ai/ext-shared/ui-dialogs";

type BotRow = { name: string; platforms: string[]; bound: boolean };
type ChannelInfo = { type: string; bound: boolean; options: Record<string, string> };
type ProjectInfo = { name: string; agent: string; work_dir: string; platforms: ChannelInfo[] };

type Phase =
  | "loading" | "absent" | "disabled" | "failed"
  | "needBin" | "needConfig" | "stopped" | "ready";

type Display = { mode?: string; tool_messages?: boolean; thinking_messages?: boolean; auto_start?: boolean };
type Snapshot = { phase: Phase; bots: BotRow[]; platforms: string[]; note: string; projects?: ProjectInfo[]; display?: Display };

const INITIAL: Snapshot = { phase: "loading", bots: [], platforms: [], note: "" };

/** 扫码型排前，其余按固定序；未知平台殿后。 */
const PLATFORM_ORDER = ["weixin", "qqbot", "dingtalk", "feishu", "telegram", "wecom", "slack", "qq", "yuanbao", "discord", "matrix", "line", "max", "webex", "googlechat", "wps-xiezuo", "wps-agentspace", "weibo", "tuitui"];

/** 凭证型平台的字段（schema 驱动的最小内联集）；weixin 不在此表（走扫码）。 */
/** 凭证型平台的字段（权威来源：cc-connect config.example.toml 各平台 options）。 */
const PLATFORM_FIELDS: Record<string, { key: string; label: string; secret?: boolean }[]> = {
  weixin: [{ key: "token", label: "token", secret: true }, { key: "account_id", label: "account_id" }],
  qq: [{ key: "ws_url", label: "NapCat ws_url" }, { key: "token", label: "token", secret: true }],
  qqbot: [{ key: "app_id", label: "app_id" }, { key: "app_secret", label: "app_secret", secret: true }],
  dingtalk: [{ key: "client_id", label: "client_id" }, { key: "client_secret", label: "client_secret", secret: true }],
  feishu: [{ key: "app_id", label: "app_id" }, { key: "app_secret", label: "app_secret", secret: true }],
  telegram: [{ key: "token", label: "bot token", secret: true }],
  wecom: [{ key: "corp_id", label: "corp_id" }, { key: "corp_secret", label: "corp_secret", secret: true }, { key: "agent_id", label: "agent_id" }],
  slack: [{ key: "bot_token", label: "bot token", secret: true }, { key: "app_token", label: "app token", secret: true }],
  yuanbao: [{ key: "bot_token", label: "bot_token", secret: true }],
};

/** 各平台「去获取」：开放平台注册/创建应用文档（weixin 走产品内扫码，无需外链）。 */
const PLATFORM_DOCS: Record<string, string> = {
  qq: "https://github.com/NapNeko/NapCatQQ",
  qqbot: "https://q.qq.com",
  dingtalk: "https://open.dingtalk.com/console",
  feishu: "https://open.feishu.cn/document/home/introduction-to-springboard-and-common-specifications/create-a-custom-app",
  telegram: "https://core.telegram.org/bots/tutorial",
  wecom: "https://developer.work.weixin.qq.com/document/path/90664",
  slack: "https://api.slack.com/quickstart",
  yuanbao: "https://yuanbao.tencent.com",
};

const sortPlatforms = (list: string[]): string[] =>
  [...list].sort((a, b) => {
    const ia = PLATFORM_ORDER.indexOf(a), ib = PLATFORM_ORDER.indexOf(b);
    return (ia < 0 ? 999 : ia) - (ib < 0 ? 999 : ib) || a.localeCompare(b);
  });

export function BotChannelsColumn() {
  const { t } = useI18n();
  const [state, setState] = useState<Snapshot>(INITIAL);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const [msg, setMsg] = useState("");
  // ready 态的本地导航：null = 项目列表；{project, type} = 通道详情；{bind: type} = 绑定流
  const [view, setView] = useState<{ project?: string; channel?: string; bind?: string; settings?: boolean; picker?: boolean } | null>(null);
  const [draft, setDraft] = useState<{ name?: string; work_dir?: string }>({});
  const [showDisp, setShowDisp] = useState(false);
  const [dispDraft, setDispDraft] = useState<Display>({ mode: "compact", tool_messages: false, thinking_messages: false, auto_start: true });
  const [dispBusyNote, setDispBusyNote] = useState("");
  // weixin QR 机
  const [qr, setQr] = useState<{ phase: "idle" | "waiting" | "done" | "error"; data?: string | null; note?: string; formState?: Record<string, string> }>({ phase: "idle" });
  const genRef = useRef(0);
  const mounted = useRef(true);

  // (removed: dead `fresh` helper — it referenced a `gen` outside its scope and was never called;
  // probe() uses its own isFresh() closure)
  const get = async (path: string): Promise<any> => {
    try {
      const r = await fetch(apiUrl(path), { cache: "no-store", signal: AbortSignal.timeout(6000) });
      if (!r.ok) return null;
      return await r.json();
    } catch { return null; }
  };
  const post = async (path: string, body?: any, timeoutMs = 60000): Promise<any> => {
    const r = await fetch(apiUrl(path), {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify(body ?? {}), signal: AbortSignal.timeout(timeoutMs),
    });
    const d = await r.json().catch(() => ({ ok: false, error: `HTTP ${r.status}` }));
    if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
    return d;
  };

  /** go：跑一个就地动作，失败时把 failKey 文案放进错误条（面板跳转兜底共用）。 */
  const go = (fn: () => Promise<boolean>, failKey: string) => () => { void (async () => { if (!(await fn())) setErr(t(failKey)); })(); };

  /** probe：既有 phase 机 + ready 时拉 config-read（项目/通道管理数据面）。 */
  const probe = async () => {
    const gen = ++genRef.current;
    const isFresh = () => mounted.current && gen === genRef.current;
    const [framework, botsData] = await Promise.all([
      get("/api/extensions/status"),
      get("/api/extensions/aiti-channels/bots"),
    ]);
    if (!isFresh()) return;
    if (botsData && botsData.ok) {
      const bots: BotRow[] = [...(botsData.bots || []), ...(botsData.configOnly || [])].map((b: any) => ({
        name: b.name, platforms: b.platforms || [], bound: !!b.bound,
      }));
      if (!botsData.running) {
        const st = await get("/api/extensions/aiti-channels/status");
        if (!isFresh()) return;
        const phase: Phase = st && st.existsBin === false ? "needBin" : st && st.existsConfig === false ? "needConfig" : "stopped";
        setState({ phase, bots, platforms: [], note: String(botsData.mgmtError || st?.mgmtError || "") });
        return;
      }
      const [meta, cfgRead] = await Promise.all([
        get("/api/extensions/aiti-channels/bot-meta"),
        get("/api/extensions/aiti-channels/config-read"),
      ]);
      if (!isFresh()) return;
      setState({
        phase: "ready", bots, platforms: Array.isArray(meta?.platforms) ? meta.platforms : [], note: "",
        projects: Array.isArray(cfgRead?.projects) ? cfgRead.projects : [],
        display: cfgRead?.display || {},
      });
      return;
    }
    const entry = framework?.extensions?.["aiti-channels"];
    if (!isFresh()) return;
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

  const openPanel = async (tab?: string): Promise<boolean> => {
    type Svc = { openBots?: (platform?: string) => void; openTab?: (tab: string) => void };
    let svc = extSvc<Svc>("aiti-channels.ui");
    if (!svc) {
      const mat = ensureMaterialized("aiti-channels");
      if (mat) { try { await mat; } catch { /* ignore */ } }
      svc = extSvc<Svc>("aiti-channels.ui");
    }
    if (tab && typeof svc?.openTab === "function") { svc.openTab(tab); return true; }
    if (typeof svc?.openBots === "function") { svc.openBots(); return true; }
    return false;
  };

  // —— 一键 bootstrap（needConfig 就地） ——
  const doBootstrap = async () => {
    setBusy(true); setErr(""); setMsg("");
    try {
      await post("/api/extensions/aiti-channels/bootstrap", {}, 90000);
      setMsg(t("mobile.bcPrepared"));
      await probe();
    } catch (e: any) {
      setErr(e.message);
      await probe();
    }
    setBusy(false);
  };

  // —— needBin 就地安装 ——
  const doInstall = async () => {
    setBusy(true); setErr(""); setMsg(t("mobile.bcInstalling"));
    try {
      await post("/api/extensions/aiti-channels/install", {}, 300000);
      setMsg("");
      await probe();
    } catch (e: any) { setErr(e.message); setBusy(false); }
  };

  const startInstance = async () => {
    setBusy(true); setErr("");
    try { await post("/api/extensions/aiti-channels/start", {}, 45000); await probe(); }
    catch (e: any) { setErr(e.message); }
    setBusy(false);
  };

  const restartInstance = async () => {
    setBusy(true); setErr(""); setMsg(t("mobile.bcRestarting"));
    try { await post("/api/extensions/aiti-channels/restart", {}, 45000); await probe(); }
    catch (e: any) { setErr(e.message); }
    setBusy(false);
  };

  // —— weixin 扫码机 ——
  const pollQr = (gen: number) => {
    const tick = async () => {
      if (!mounted.current || gen !== genRef.current) return;
      const st = await get("/api/extensions/aiti-channels/weixin-setup");
      if (!st || !mounted.current || gen !== genRef.current) return;
      if (st.phase === "done") {
        setQr({ phase: "done", note: t("mobile.bcScanDone") });
        setMsg(t("mobile.bcRestartNote"));
        return;
      }
      if (st.phase === "error") {
        setQr({ phase: "error", note: String(st.tail || "").slice(-200) || t("mobile.bcScanError") });
        return;
      }
      if (st.qr) setQr({ phase: "waiting", data: st.qr });
      setTimeout(() => void pollQr(gen), 2500);
    };
    void tick();
  };

  const startWeixinSetup = async (project: string) => {
    setBusy(true); setErr(""); setMsg("");
    setQr({ phase: "waiting", data: null });
    const gen = genRef.current;
    try {
      await post("/api/extensions/aiti-channels/weixin-setup", { project });
      setBusy(false);
      pollQr(gen);
    } catch (e: any) { setErr(e.message); setBusy(false); }
  };

  // —— 模型变更：凭证保存 / 解绑 / 项目设置 ——
  const saveCredentials = async (project: string, type: string, fields: Record<string, string>) => {
    setBusy(true); setErr(""); setMsg("");
    try {
      await post("/api/extensions/aiti-channels/platform-save", { project, type, options: fields });
      setMsg(t("mobile.bcSavedRestart"));
      await restartInstance();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  };

  const unbindChannel = async (project: string, type: string) => {
    if (!(await uiConfirm({ title: t("mobile.bcUnbind"), message: t("mobile.bcUnbindConfirm"), confirmText: t("mobile.bcUnbind"), cancelText: t("mobile.cancel"), danger: true }))) return;
    setBusy(true); setErr("");
    try {
      await post("/api/extensions/aiti-channels/platform-unbind", { project, type });
      setMsg(t("mobile.bcUnbound"));
      await restartInstance();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  };

  // Delete a project (bot-delete = DELETE project; bot and project are 1:1).
  // No restart: the mgmt DELETE applies to the running instance, and a
  // config-only project is removed from config.toml directly.
  const deleteProject = async (name: string) => {
    if (!(await uiConfirm({ title: t("mobile.bcDeleteProject"), message: t("mobile.bcDeleteProjectConfirm", { name }), confirmText: t("mobile.bcDeleteProject"), cancelText: t("mobile.cancel"), danger: true }))) return;
    setBusy(true); setErr(""); setMsg("");
    try {
      await post("/api/extensions/aiti-channels/bot-delete", { project: name });
      setMsg(t("mobile.bcProjectDeleted"));
      setView(null);
      await probe();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  };

  const saveDisplay = async () => {
    setBusy(true); setErr(""); setMsg(t("mobile.bcSaving"));
    try {
      const r = await post("/api/extensions/aiti-channels/display-save", {
        mode: dispDraft.mode || "compact",
        tool_messages: dispDraft.tool_messages ?? false,
        thinking_messages: dispDraft.thinking_messages ?? false,
        auto_start: dispDraft.auto_start !== false,
      }, 60000);
      setMsg(r.note || t("mobile.bcSaved"));
      if (r.applied === "started" || r.hot) await probe();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  };

  const patchProject = async (project: string, patch: { name?: string; work_dir?: string }) => {
    setBusy(true); setErr(""); setMsg("");
    try {
      await post("/api/extensions/aiti-channels/project-patch", { project, ...patch });
      setMsg(t("mobile.bcSavedRestart"));
      await restartInstance();
    } catch (e: any) { setErr(e.message); }
    setBusy(false);
  };

  if (state.phase === "loading") {
    return <div style={{ fontSize: 11, color: "var(--text-muted)", padding: "10px 0" }}>{t("mobile.botsLoading")}</div>;
  }

  const btn: React.CSSProperties = { padding: "7px 10px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text)", fontSize: 12, cursor: "pointer", textAlign: "left" };
  const chip: React.CSSProperties = { ...btn, fontSize: 11, padding: "5px 9px", textAlign: "center" };
  const hint: React.CSSProperties = { fontSize: 11, color: "var(--text-muted)", lineHeight: 1.7, wordBreak: "break-word" };
  const cta: React.CSSProperties = { ...btn, background: "var(--accent)", borderColor: "var(--accent)", color: "#fff", fontWeight: 600, textAlign: "center" };
  const input: React.CSSProperties = { width: "100%", border: "1px solid var(--border)", borderRadius: 7, fontSize: 12, padding: "6px 8px", fontFamily: "var(--font-mono)", color: "var(--text)", background: "var(--bg)" };
  const label: React.CSSProperties = { fontSize: 11, color: "var(--text-muted)", margin: "8px 0 3px" };
  const heading = <div style={{ fontSize: 13, fontWeight: 600, color: "var(--text)" }}>{t("mobile.botChannels")}</div>;
  const feedback = (
    <>
      {err && <div style={{ fontSize: 11, color: "#ef4444", wordBreak: "break-all" }}>{err}</div>}
      {msg && <div style={{ fontSize: 11, color: "#16a34a" }}>{msg}</div>}
    </>
  );

  /** openExtman: open the extension manager and focus aiti-channels (false when extman is absent; the caller shows the hint). */
  const openExtman = async (): Promise<boolean> => {
    type Svc = { (extId?: string): void };
    let svc = extSvc<Svc>("aiti-extman.open");
    if (!svc) {
      const mat = ensureMaterialized("aiti-extman");
      if (mat) { try { await mat; } catch { /* ignore */ } }
      svc = extSvc<Svc>("aiti-extman.open");
    }
    if (typeof svc === "function") { svc("aiti-channels"); return true; }
    return false;
  };

  // —— 非 ready：状态说明 + 就地动作（v2：needBin/needConfig 就地完成）——
  if (state.phase !== "ready") {
    const meta: { label: string; run: () => void } =
      state.phase === "absent" ? { label: t("mobile.botsInstallExt"), run: go(openExtman, "mobile.botsNoExtman") }
      : state.phase === "disabled" ? { label: t("mobile.botsEnableExt"), run: go(openExtman, "mobile.botsNoExtman") }
      : state.phase === "failed" ? { label: t("mobile.botsOpenExtman"), run: go(openExtman, "mobile.botsNoExtman") }
      : state.phase === "needBin" ? { label: t("mobile.botsGoInstall"), run: () => void doInstall() }
      : state.phase === "needConfig" ? { label: t("mobile.bcPrepareBtn"), run: () => void doBootstrap() }
      : { label: t("mobile.botsStart"), run: () => void startInstance() };
    const text =
      state.phase === "absent" ? t("mobile.botsNotInstalled")
      : state.phase === "disabled" ? t("mobile.botsDisabled")
      : state.phase === "failed" ? t("mobile.botsFailed")
      : state.phase === "needBin" ? t("mobile.botsNoBin")
      : state.phase === "needConfig" ? t("mobile.botsNoConfig")
      : t("mobile.botsNotRunning");
    return (
      <div data-bot-channels="1" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {heading}
        <div style={hint}>{text}</div>
        {state.note && <div style={{ ...hint, fontFamily: "var(--font-mono)", fontSize: 10 }}>{state.note}</div>}
        {feedback}
        <button type="button" style={cta} disabled={busy} onClick={meta.run}>
          {busy ? (state.phase === "needBin" ? t("mobile.bcInstalling") : state.phase === "needConfig" ? t("mobile.bcPreparing") : t("mobile.botsStarting")) : meta.label}
        </button>
        {(state.phase === "needBin" || state.phase === "needConfig" || state.phase === "stopped") && (
          <button type="button" style={btn} onClick={go(() => openPanel(), "mobile.botsNeedChannels")}>{t("mobile.botsOpenPanel")}</button>
        )}
      </div>
    );
  }

  // —— ready：项目/通道管理 ——
  const projects = state.projects || [];
  const boundTypes = new Set(projects.flatMap((p) => p.platforms.filter((c) => c.bound).map((c) => c.type)));
  const pickerPlatforms = sortPlatforms(state.platforms).filter((p) => !boundTypes.has(p));
  const openProject = view?.project && projects.find((p) => p.name === view.project);
  const openChannel = openProject?.platforms.find((c) => c.type === view?.channel && c.bound);
  const bindType = view?.bind;

  // 项目卡
  const projectCards = (
    <>
      {projects.map((p) => (
        <div key={p.name} style={{ border: "1px solid var(--border)", borderRadius: 10, padding: "10px 12px", background: "var(--bg)" }}>
          <div style={{ display: "flex", alignItems: "flex-start", gap: 4 }}>
            <button type="button" onClick={() => { setView({ project: p.name, settings: true }); setErr(""); setMsg(""); setDraft({ name: p.name, work_dir: p.work_dir || "" }); }}
              style={{ background: "none", border: "none", color: "var(--text)", textAlign: "left", width: "100%", cursor: "pointer", padding: 0 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{p.name}</div>
              <div style={{ fontSize: 11, color: "var(--text-muted)", fontFamily: "var(--font-mono)" }}>{p.work_dir || "—"}</div>
            </button>
            <button type="button" title={t("mobile.bcProjectSettings")}
              style={{ background: "none", border: "none", color: "var(--text-muted)", cursor: "pointer", padding: "0 4px", flexShrink: 0 }}
              onClick={() => { setView({ project: p.name, settings: true }); setDraft({ name: p.name, work_dir: p.work_dir || "" }); }}>⚙</button>
          </div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 6 }}>
            {p.platforms.filter((c) => c.bound).map((c) => (
              <button key={c.type} type="button" title={t("mobile.bcManageChannel")}
                style={{ ...chip, background: "var(--ok-bg, #e7f5ec)", color: "#1a7f37", borderColor: "transparent", padding: "4px 8px" }}
                onClick={() => { setView({ project: p.name, channel: c.type }); setErr(""); setMsg(""); }}>
                {c.type} ✓
              </button>
            ))}
            {p.platforms.filter((c) => !c.bound).map((c) => (
              <span key={c.type} style={{ ...chip, color: "var(--text-muted)" }}>{c.type} · {t("mobile.bcPendingChip")}</span>
            ))}
            <button type="button" style={{ ...chip, borderStyle: "dashed", color: "var(--accent)" }}
              onClick={() => { setView({ picker: true, project: p.name }); setErr(""); setMsg(""); }}>
              + {t("mobile.bcBindChannel")}
            </button>
            <button type="button" style={{ ...chip, color: "#ef4444", marginLeft: "auto" }}
              disabled={busy} onClick={() => void deleteProject(p.name)}>
              {t("mobile.bcDeleteProject")}
            </button>
          </div>
        </div>
      ))}
      {projects.length === 0 && <div style={hint}>{t("mobile.botsNoConfig")}</div>}
    </>
  );

  // —— 详情视图：已绑定通道 ——
  if (openProject && openChannel) {
    const masked = openChannel.options || {};
    const isWeixin = openChannel.type === "weixin";
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {heading}
        <button type="button" onClick={() => { setView(null); setErr(""); setMsg(""); }}
          style={{ background: "none", border: "none", color: "var(--accent)", fontSize: 12, cursor: "pointer", textAlign: "left", padding: 0 }}>
          ‹ {t("mobile.bcBackToList")}
        </button>
        {feedback}
        <div style={{ border: "1px solid var(--border)", borderRadius: 10, padding: "10px 12px" }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>{openChannel.type} <span style={{ fontSize: 10, color: "#16a34a" }}>· {t("mobile.bcBoundState")}</span></div>
          {Object.entries(masked).map(([k, v]) => (
            <div key={k} className="mono" style={{ fontSize: 10.5, color: "var(--text-muted)", marginTop: 4, wordBreak: "break-all" }}>{k} = {v}</div>
          ))}
        </div>
        {isWeixin && (
          <button type="button" style={btn} disabled={busy || qr.phase === "waiting"}
            onClick={() => void startWeixinSetup(openProject.name)}>
            {qr.phase === "waiting" ? t("mobile.bcWaitingScan") : t("mobile.bcUpdateCredsScan")}
          </button>
        )}
        {!isWeixin && (PLATFORM_FIELDS[openChannel.type] || [{ key: "token", label: "token", secret: true }]).map((f) => (
          <div key={f.key}>
            <div style={label}>{f.label}{f.secret ? "（留空 = 保持不变）" : ""}</div>
            <input type={f.secret ? "password" : "text"} data-cred-key={f.key} style={input} value={qr.formState?.[f.key]
              ?? (f.key === "client_id" ? String((openChannel.options as Record<string, unknown> | undefined)?.client_id ?? "") : "")}
              onChange={(e) => setQr((q) => ({ ...q, formState: { ...(q.formState || {}), [f.key]: e.target.value } }))} />
          </div>
        ))}
        {!isWeixin && (
          <button type="button" style={cta} disabled={busy}
            onClick={() => { const fs2 = PLATFORM_FIELDS[openChannel.type] || []; const fields: Record<string, string> = {}; for (const f of fs2) { const v = qr.formState?.[f.key]; if (v) fields[f.key] = v; } void saveCredentials(openProject.name, openChannel.type, fields); }}>
            {t("mobile.bcSaveCreds")}
          </button>
        )}
        {qr.data && <img src={qr.data} alt="QR" style={{ width: 180, height: 180, borderRadius: 10, border: "1px solid var(--border)", alignSelf: "center" }} />}
        {qr.note && <div style={hint}>{qr.note}</div>}
        <div style={{ border: "1px solid #f1c9c4", borderRadius: 10, padding: "10px 12px", background: "#fdf3f2" }}>
          <div style={{ fontSize: 12, fontWeight: 600, color: "#b42318" }}>{t("mobile.bcDangerZone")}</div>
          <button type="button" style={{ ...btn, color: "#b42318", borderColor: "#f1c9c4", marginTop: 6 }}
            disabled={busy}
            onClick={() => void unbindChannel(openProject.name, openChannel.type)}>
            {t("mobile.bcUnbind")}
          </button>
          <div style={{ ...hint, marginTop: 6 }}>{t("mobile.bcUnbindNote")}</div>
        </div>
      </div>
    );
  }

  // —— 绑定视图：内联扫码（weixin）或凭证表单（其他） ——
  // Zero-project (admin-only bootstrap) binding: view.project falls back to the
  // host workspace name, so the form must not depend on openProject being set.
  if (bindType && view?.project) {
    const fields = PLATFORM_FIELDS[bindType];
    const docs = PLATFORM_DOCS[bindType];
    const project = view.project;
    return (
      <div data-bot-channels="1" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {heading}
        <button type="button" onClick={() => { setView(null); setErr(""); setMsg(""); setQr({ phase: "idle" }); }}
          style={{ background: "none", border: "none", color: "var(--accent)", fontSize: 12, cursor: "pointer", textAlign: "left", padding: 0 }}>
          ‹ {t("mobile.bcBackToPicker")}
        </button>
        {feedback}
        {bindType === "weixin" ? (
          <>
            <div style={hint}>{t("mobile.bcWeixinSharedHint")}</div>
            <div style={{ border: "1px solid var(--border)", borderRadius: 10, padding: 12, textAlign: "center" }}>
              <div style={{ fontSize: 12, color: qr.phase === "done" ? "#16a34a" : "var(--text-muted)", marginBottom: 8 }}>
                {qr.phase === "done" ? t("mobile.bcScanDone") : qr.data ? t("mobile.bcScanWait") : t("mobile.bcScanStarting")}
              </div>
              {qr.data && <img src={qr.data} alt="QR" style={{ width: 200, height: 200, borderRadius: 10, border: "1px solid var(--border)" }} />}
            </div>
            {qr.phase === "done" && (
              <button type="button" style={cta} onClick={() => void restartInstance()}>{t("mobile.bcSaveRestart")}</button>
            )}
            <button type="button" style={btn} onClick={() => void startWeixinSetup(project)}>{t("mobile.bcScanRegen")}</button>
          </>
        ) : (
          <div style={{ border: "1px solid var(--border)", borderRadius: 10, padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <div style={{ fontSize: 13, fontWeight: 600 }}>{bindType}</div>
              {docs && <a href={docs} target="_blank" rel="noopener noreferrer" style={{ marginLeft: "auto", fontSize: 11, color: "var(--accent)" }}>{t("mobile.bcGetCreds")} ↗</a>}
            </div>
            {(fields || [{ key: "token", label: "token", secret: true }]).map((f) => (
              <div key={f.key}>
                <div style={label}>{f.label}</div>
                <input type={f.secret ? "password" : "text"} data-cred-key={f.key} style={input} value={qr.formState?.[f.key] ?? ""}
                  onChange={(e) => setQr((q) => ({ ...q, formState: { ...(q.formState || {}), [f.key]: e.target.value } }))} />
              </div>
            ))}
            <button type="button" style={cta} disabled={busy}
              onClick={() => { const fs2 = fields || [{ key: "token", secret: true }]; const opts: Record<string, string> = {}; for (const f of fs2) { const v = qr.formState?.[f.key]; if (v) opts[f.key] = v; } void saveCredentials(project, bindType, opts); }}>
              {t("mobile.bcSaveAndBind")}
            </button>
            <div style={hint}>{t("mobile.bcCredsHint")}</div>
          </div>
        )}
      </div>
    );
  }

  // —— 项目设置视图：改名 / workspace（project-patch → 重启生效） ——
  if (openProject && view?.settings) {
    return (
      <div data-bot-channels="1" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {heading}
        <button type="button" onClick={() => { setView(null); setErr(""); setMsg(""); }}
          style={{ background: "none", border: "none", color: "var(--accent)", fontSize: 12, cursor: "pointer", textAlign: "left", padding: 0 }}>
          ‹ {t("mobile.bcBackToList")}
        </button>
        {feedback}
        <div style={{ border: "1px solid var(--border)", borderRadius: 10, padding: 12, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ fontSize: 13, fontWeight: 600 }}>{t("mobile.bcProjectSettings")}</div>
          <div>
            <div style={label}>{t("mobile.bcProjectName")}</div>
            <input style={input} value={draft.name ?? ""} onChange={(e) => setDraft({ ...draft, name: e.target.value })} />
          </div>
          <div>
            <div style={label}>{t("mobile.bcWorkspace")}</div>
            <input style={input} value={draft.work_dir ?? ""} onChange={(e) => setDraft({ ...draft, work_dir: e.target.value })} />
          </div>
          <button type="button" style={cta} disabled={busy}
            onClick={() => { const patch: any = {}; if (draft.name && draft.name !== openProject.name) patch.name = draft.name; if (draft.work_dir && draft.work_dir !== openProject.work_dir) patch.work_dir = draft.work_dir; if (Object.keys(patch).length) void patchProject(openProject.name, patch); }}>
            {t("mobile.bcSaveRestart")}
          </button>
          <div style={hint}>{t("mobile.bcPatchHint")}</div>
        </div>
      </div>
    );
  }

  // —— ready 主视图：项目卡 + 选择器 ——
  const picker = view?.picker;
  const pickerList = pickerPlatforms;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8, height: "100%" }}>
      {heading}
      {feedback}
      {projectCards}
      <div style={{ border: "1px solid var(--border)", borderRadius: 10, padding: "10px 12px" }}>
        <button type="button" style={{ background: "none", border: "none", color: "var(--text)", fontSize: 12, fontWeight: 600, cursor: "pointer", padding: 0, width: "100%", textAlign: "left" }}
          onClick={() => { setShowDisp(!showDisp); setDispDraft(state.display ? { ...state.display } : { mode: "compact", tool_messages: false, thinking_messages: false }); }}>
          {t("mobile.bcDisplaySettings")} {state.display?.mode ? <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>{`· ${state.display.mode}`}</span> : null}
          <span style={{ float: "right", color: "var(--text-muted)" }}>{showDisp ? "▾" : "▸"}</span>
        </button>
        {showDisp && (
          <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 8 }}>
            {(["full", "compact", "quiet"] as const).map((m) => (
              <label key={m} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, cursor: "pointer" }}>
                <input type="radio" name="disp-mode" checked={(dispDraft.mode || "compact") === m} onChange={() => setDispDraft({ ...dispDraft, mode: m })} />
                {m === "full" ? t("mobile.bcDispFull") : m === "compact" ? t("mobile.bcDispCompact") : t("mobile.bcDispQuiet")}
              </label>
            ))}
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, cursor: "pointer" }}>
              <input type="checkbox" checked={dispDraft.tool_messages ?? false} onChange={(e) => setDispDraft({ ...dispDraft, tool_messages: e.target.checked })} />
              {t("mobile.bcDispTools")}
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 12, cursor: "pointer" }}>
              <input type="checkbox" checked={dispDraft.thinking_messages ?? false} onChange={(e) => setDispDraft({ ...dispDraft, thinking_messages: e.target.checked })} />
              {t("mobile.bcDispThinking")}
            </label>
            <label style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 11, color: "var(--text-muted)", cursor: "pointer" }}>
              <input type="checkbox" checked={dispDraft.auto_start !== false} onChange={(e) => setDispDraft({ ...dispDraft, auto_start: e.target.checked })} />
              {t("mobile.bcAutoStart")}
            </label>
            <button type="button" style={{ ...btn, alignSelf: "flex-start" }} disabled={busy} onClick={() => void saveDisplay()}>
              {busy && dispBusyNote ? dispBusyNote : t("mobile.bcSaveDisplay")}
            </button>
          </div>
        )}
      </div>
      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
        <button type="button" style={{ ...chip, borderStyle: "dashed", color: "var(--accent)" }}
          onClick={() => { setView({ picker: true, project: projects.length === 1 ? projects[0].name : undefined }); setErr(""); setMsg(""); }}>
          + {t("mobile.bcBindChannel")}
        </button>
        <button type="button" style={chip} onClick={() => void restartInstance()}>{t("mobile.bcRestart")}</button>
        <button type="button" style={chip} onClick={go(() => openPanel("bots"), "mobile.botsNeedChannels")}>
          {t("mobile.bcMoreManagement")}
        </button>
      </div>
      {picker && projects.length > 1 && !view.project ? (
        <div style={{ border: "1px solid var(--border)", borderRadius: 10, padding: "8px 10px", display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ fontSize: 12, fontWeight: 600 }}>{t("mobile.bcPickProject")}</div>
          {projects.map((p) => (
            <button key={p.name} type="button" style={btn} onClick={() => { setView({ picker: true, project: p.name }); setErr(""); setMsg(""); }}>
              {p.name}
              <span style={{ color: "var(--text-muted)", fontWeight: 400, marginLeft: 6, fontSize: 10 }}>{p.work_dir || "—"}</span>
            </button>
          ))}
          <button type="button" style={btn} onClick={() => { setView(null); }}>‹ {t("mobile.bcBackToList")}</button>
        </div>
      ) : picker && (
        <div style={{ border: "1px solid var(--border)", borderRadius: 10, padding: "8px 10px", display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ fontSize: 12, fontWeight: 600 }}>{t("mobile.bcPickPlatform")}{view.project ? <span style={{ color: "var(--text-muted)", fontWeight: 400 }}>{` · ${view.project}`}</span> : null}</div>
          {pickerList.length === 0 && <div style={hint}>{t("mobile.botsNoPlatforms")}</div>}
          {pickerList.map((p) => (
            <button key={p} type="button" style={btn} onClick={() => {
              // Binding must also work with zero projects (admin-only bootstrap): the project
              // name falls back to the current workspace directory name; platform-save then
              // creates the project (config-only) on disk and auto-starts the instance.
              const pj = view.project || projects[0]?.name || (hostCwd() ? hostCwd().replace(/\\/g, "/").split("/").filter(Boolean).pop() : "") || "im-demo";
              setView({ project: pj, bind: p }); setQr({ phase: "idle" });
              if (p === "weixin") void startWeixinSetup(pj);
            }}>
              {p}{p === "weixin" ? t("mobile.bcScanTag") : PLATFORM_FIELDS[p] ? t("mobile.bcManualTag") : ""}
            </button>
          ))}
          <button type="button" style={btn} onClick={() => { setView(null); }}>‹ {t("mobile.bcBackToList")}</button>
        </div>
      )}
    </div>
  );
}
