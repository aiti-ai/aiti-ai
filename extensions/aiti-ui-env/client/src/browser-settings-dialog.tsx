/**
 * Browser settings / download modal (opened from the session environment picker).
 *
 * Global default browser, detected/downloadable browsers, Playwright Chromium/Firefox
 * downloads with event-bus progress, and custom executable entries. Never triggers a
 * download on open: only the Download buttons spawn the installer.
 */
import { useEffect, useRef, useState } from "react";
import { apiUrl, currentLocale, extSvc, t } from "./host-shim";

const C = {
  panel: "var(--bg-panel, #1a1a22)",
  panel2: "var(--bg-hover, rgba(128,128,128,0.08))",
  border: "var(--border)",
  text: "var(--text)",
  muted: "var(--text-muted)",
  dim: "var(--text-dim)",
  accent: "var(--accent, #6366f1)",
  ok: "var(--ok, #22c55e)",
  warn: "var(--warn, #f59e0b)",
  bad: "var(--danger, #ef4444)",
  mono: "var(--font-mono, ui-monospace, monospace)",
};

interface CustomEntry { id: string; label: string; path: string; family: string }
interface Settings { default: string; custom: CustomEntry[] }
interface InstallState { kind: string; state: string; message?: string; error?: string; host?: string }
interface CatalogEntry {
  id: string; label: string; family: string; source: string; installed: boolean;
  path: string | null; downloadable: boolean; url?: string;
}
interface Catalog { ok?: boolean; browsers?: CatalogEntry[]; install?: Record<string, InstallState>; playwright?: { available?: boolean; version?: string | null } }


function api(path: string): string {
  const sep = path.includes("?") ? "&" : "?";
  return apiUrl(path + sep + "locale=" + encodeURIComponent(currentLocale()));
}

async function getJson(path: string): Promise<any> {
  const res = await fetch(path.startsWith("/api/browser-settings") ? apiUrl(path) : api(path), { cache: "no-store" });
  return res.json().catch(() => null);
}

async function sendJson(path: string, method: string, body?: unknown): Promise<any> {
  const res = await fetch(path.startsWith("/api/browser-settings") ? apiUrl(path) : api(path), {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok || data?.ok === false) throw new Error(String(data?.error || `HTTP ${res.status}`));
  return data;
}

export function browserDisplayName(choice: string, settings?: Settings | null): string {
  if (!choice || choice === "default") return t("跟随默认");
  if (choice === "auto") return t("自动（优先系统 Edge/Chrome）");
  if (choice === "msedge") return "Microsoft Edge";
  if (choice === "chrome") return "Google Chrome";
  if (choice === "chromium") return t("Chromium（Playwright）");
  if (choice === "firefox") return t("Firefox（Playwright）");
  if (choice.startsWith("custom:")) {
    const id = choice.slice("custom:".length);
    return settings?.custom?.find((c) => c.id === id)?.label || choice;
  }
  return choice;
}

export function BrowserSettingsDialog(props: {
  sessionId?: string | null;
  onClose: () => void;
  onChanged?: () => void;
}) {
  const { sessionId, onClose, onChanged } = props;
  const [settings, setSettings] = useState<Settings | null>(null);
  const [catalog, setCatalog] = useState<Catalog | null>(null);
  const [sessionBrowser, setSessionBrowser] = useState<string>("default");
  const [err, setErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [path, setPath] = useState("");
  const [family, setFamily] = useState("auto");
  const [installNote, setInstallNote] = useState<Record<string, InstallState>>({});
  const alive = useRef(true);

  async function refresh() {
    try {
      const p = getJson("/api/browser-settings");
      const c = getJson("/api/extensions/aiti-ui-env/browsers");
      const s = sessionId ? getJson(`/api/sessions/${encodeURIComponent(sessionId)}/browser`) : Promise.resolve(null);
      const [settingsRes, catalogRes, sessionRes] = await Promise.all([p, c, s]);
      if (!alive.current) return;
      if (settingsRes?.ok !== false) setSettings({ default: String(settingsRes?.default || "auto"), custom: Array.isArray(settingsRes?.custom) ? settingsRes.custom : [] });
      if (catalogRes?.ok) {
        setCatalog(catalogRes);
        if (catalogRes.install) setInstallNote(catalogRes.install);
      }
      if (sessionRes?.ok) setSessionBrowser(String(sessionRes.browser || "default"));
    } catch (e: any) {
      if (alive.current) setErr(String(e?.message || e));
    }
  }

  useEffect(() => {
    alive.current = true;
    void refresh();
    let off: (() => void) | null = null;
    try {
      const svc = extSvc<((h: (f: any) => void, types: string[]) => { off?: () => void }) | undefined>("aiti-event-bus.subscribe-topics");
      const sub = svc?.((frame: any) => {
        if (!frame || (frame.kind !== "chromium" && frame.kind !== "firefox")) return;
        setInstallNote((prev) => ({ ...prev, [frame.kind]: frame as InstallState }));
        if (frame.state === "done" || frame.state === "error" || frame.state === "canceled") void refresh();
      }, ["aiti-ui-env:browser-install"]);
      off = sub?.off || null;
    } catch { /* event bus optional: refresh on open still shows state */ }
    return () => { alive.current = false; try { off?.(); } catch { /* ignore */ } };
  }, [sessionId]);

  async function setGlobal(choice: string) {
    setBusy("default:" + choice); setErr(null);
    try {
      const d = await sendJson("/api/browser-settings", "PUT", { default: choice });
      if (d?.ok) setSettings({ default: String(d.default || choice), custom: Array.isArray(d.custom) ? d.custom : [] });
      onChanged?.();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(null); }
  }

  async function setSession(choice: string) {
    if (!sessionId) return;
    setBusy("session"); setErr(null);
    try {
      const d = await sendJson(`/api/sessions/${encodeURIComponent(sessionId)}/browser`, "PUT", { browser: choice });
      if (d?.ok) setSessionBrowser(String(d.browser || choice));
      onChanged?.();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(null); }
  }

  async function install(kind: string) {
    setBusy("install:" + kind); setErr(null);
    try {
      const d = await sendJson("/api/extensions/aiti-ui-env/browsers/install", "POST", { kind });
      if (d?.install) setInstallNote((prev) => ({ ...prev, [kind]: d.install as InstallState }));
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(null); }
  }

  async function cancelInstall(kind: string) {
    try { await sendJson("/api/extensions/aiti-ui-env/browsers/install-cancel", "POST", { kind }); } catch { /* ignore */ }
  }

  async function addCustom() {
    setBusy("add-custom"); setErr(null);
    try {
      await sendJson("/api/browser-settings/custom", "POST", { label, path, family });
      setLabel(""); setPath(""); setFamily("auto");
      await refresh();
      onChanged?.();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(null); }
  }

  async function removeCustom(id: string) {
    setBusy("del:" + id); setErr(null);
    try {
      await sendJson("/api/browser-settings/custom?id=" + encodeURIComponent(id), "DELETE");
      await refresh();
      onChanged?.();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(null); }
  }

  const rowBtn = (selected: boolean): Record<string, unknown> => ({
    display: "flex", alignItems: "center", gap: 8, width: "100%", textAlign: "left",
    padding: "6px 8px", borderRadius: 6, border: "1px solid " + (selected ? "rgba(99,102,241,0.45)" : "transparent"),
    background: selected ? "rgba(99,102,241,0.12)" : "transparent", color: C.text,
    cursor: "pointer", fontSize: 12,
  });
  const smallBtn = (extra?: Record<string, unknown>): Record<string, unknown> => ({
    padding: "3px 8px", borderRadius: 6, border: "1px solid " + C.border,
    background: C.panel2, color: C.text, cursor: "pointer", fontSize: 11, ...(extra || {}),
  });
  const inputStyle: Record<string, unknown> = {
    width: "100%", boxSizing: "border-box", padding: "5px 8px", borderRadius: 6,
    border: "1px solid " + C.border, background: "var(--bg, #111)", color: C.text, fontSize: 12,
  };
  const sectionTitle = (text: string) => (
    <div style={{ fontSize: 11, fontWeight: 700, color: C.muted, margin: "10px 0 5px", letterSpacing: "0.02em" }}>{text}</div>
  );

  const customChoices = (settings?.custom || []).map((c) => `custom:${c.id}` as const);
  const allChoices = ["auto", "msedge", "chrome", "chromium", "firefox", ...customChoices];
  const installFor = (kind: string): InstallState | undefined => installNote[kind];
  const runningState = (kind: string): InstallState | undefined => {
    const s = installFor(kind);
    return s && s.state === "running" ? s : undefined;
  };

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 1300, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 12 }}
      onClick={onClose}>
      <div role="dialog" aria-modal="true" data-modal-dialog="1" tabIndex={-1} aria-label={t("浏览器设置与下载")}
        onClick={(e: any) => e.stopPropagation()}
        style={{ width: 580, maxWidth: "95vw", maxHeight: "88vh", display: "flex", flexDirection: "column", background: C.panel, color: C.text, border: "1px solid " + C.border, borderRadius: 10, boxShadow: "0 14px 40px rgba(0,0,0,0.35)", overflow: "hidden", fontSize: 12 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "9px 12px", borderBottom: "1px solid " + C.border, flexShrink: 0 }}>
          <span style={{ fontSize: 13, fontWeight: 700 }}>{t("浏览器设置与下载")}</span>
          <span style={{ marginLeft: "auto", fontSize: 10, color: C.dim }}>{catalog?.playwright?.available ? `Playwright ${catalog?.playwright?.version || ""}` : "Playwright —"}</span>
          <button type="button" style={smallBtn()} onClick={() => void refresh()}>{t("刷新")}</button>
          <button type="button" style={smallBtn({ padding: "3px 7px" })} aria-label={t("关闭")} onClick={onClose}>✕</button>
        </div>
        <div style={{ overflowY: "auto", padding: "4px 12px 12px" }}>
          {err ? <div style={{ color: C.bad, fontSize: 11, padding: "5px 0", wordBreak: "break-word" }}>{err}</div> : null}

          {sessionId ? (
            <>
              {sectionTitle(t("当前会话浏览器"))}
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <select style={{ ...inputStyle, flex: 1 }} value={sessionBrowser} disabled={busy === "session"}
                  onChange={(e: any) => void setSession(String((e.target as HTMLSelectElement).value))}>
                  <option value="default">{t("跟随全局默认") + " (" + browserDisplayName(settings?.default || "auto", settings) + ")"}</option>
                  {allChoices.map((c) => <option key={c} value={c}>{browserDisplayName(c, settings)}</option>)}
                </select>
              </div>
            </>
          ) : null}

          {sectionTitle(t("全局默认浏览器"))}
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            {allChoices.map((choice) => {
              const selected = (settings?.default || "auto") === choice;
              return (
                <button key={choice} type="button" disabled={busy === "default:" + choice} style={rowBtn(selected)}
                  onClick={() => void setGlobal(choice)}>
                  <span>{browserDisplayName(choice, settings)}</span>
                  {selected ? <span style={{ marginLeft: "auto", color: C.muted }}>✓</span> : null}
                </button>
              );
            })}
          </div>

          {sectionTitle(t("浏览器清单"))}
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {(catalog?.browsers || []).map((b) => {
              const token = b.id === "chromium" || b.id === "firefox" || b.id === "msedge" || b.id === "chrome" ? b.id : null;
              const run = runningState(b.id);
              const st = installFor(b.id);
              return (
                <div key={b.id} style={{ border: "1px solid " + C.border, borderRadius: 8, padding: "6px 8px", display: "flex", flexDirection: "column", gap: 3 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 600 }}>{b.label}</span>
                    <span style={{ fontSize: 10, color: b.installed ? C.ok : C.warn, border: "1px solid " + (b.installed ? C.ok : C.warn), borderRadius: 8, padding: "0 6px" }}>
                      {b.installed ? t("已安装") : t("未安装")}
                    </span>
                    {token && (settings?.default || "auto") === token ? <span style={{ fontSize: 10, color: C.accent }}>• {t("全局默认")}</span> : null}
                    <span style={{ marginLeft: "auto", display: "flex", gap: 5 }}>
                      {b.downloadable ? (
                        run ? (
                          <button type="button" style={smallBtn({ borderColor: C.bad, color: C.bad })} onClick={() => void cancelInstall(b.id)}>{t("取消")}</button>
                        ) : b.installed ? null : (
                          <button type="button" style={smallBtn({ borderColor: C.accent, color: C.accent })} disabled={!!busy} onClick={() => void install(b.id)}>
                            {t("下载")}
                          </button>
                        )
                      ) : !b.installed && b.url ? (
                        <a href={b.url} target="_blank" rel="noreferrer" style={{ ...smallBtn(), textDecoration: "none" }}>{t("前往官网下载")}</a>
                      ) : null}
                      {token && (settings?.default || "auto") !== token ? (
                        <button type="button" style={smallBtn()} disabled={!!busy} onClick={() => void setGlobal(token)}>{t("设为全局默认")}</button>
                      ) : null}
                    </span>
                  </div>
                  {b.path ? <div style={{ fontSize: 10, color: C.dim, fontFamily: C.mono, wordBreak: "break-all" }}>{b.path}</div> : null}
                  {run ? <div style={{ fontSize: 10.5, color: C.accent }}>{String(run.message || t("下载中…"))}</div> : null}
                  {!run && st && st.state === "error" ? <div style={{ fontSize: 10.5, color: C.bad, wordBreak: "break-word" }}>{String(st.error || st.message || "")}</div> : null}
                  {!run && st && st.state === "done" ? <div style={{ fontSize: 10.5, color: C.ok }}>{t("已安装")}: {String(st.host || "")}</div> : null}
                </div>
              );
            })}
            {!catalog?.browsers?.length ? <div style={{ fontSize: 11, color: C.dim }}>{t("正在读取浏览器清单…")}</div> : null}
          </div>

          {sectionTitle(t("自定义浏览器"))}
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <div style={{ display: "flex", gap: 6 }}>
              <input style={{ ...inputStyle, flex: 1 }} placeholder={t("名称（可选）")} value={label} onChange={(e: any) => setLabel(String((e.target as HTMLInputElement).value))} />
              <select style={{ ...inputStyle, width: 140 }} value={family} onChange={(e: any) => setFamily(String((e.target as HTMLSelectElement).value))}>
                <option value="auto">{t("自动识别")}</option>
                <option value="chromium">Chromium</option>
                <option value="firefox">Firefox</option>
                <option value="webkit">WebKit</option>
              </select>
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <input style={{ ...inputStyle, flex: 1 }} placeholder={t("可执行文件绝对路径")} value={path} onChange={(e: any) => setPath(String((e.target as HTMLInputElement).value))} />
              <button type="button" style={smallBtn({ borderColor: C.accent, color: C.accent })} disabled={busy === "add-custom" || !path.trim()} onClick={() => void addCustom()}>{t("添加")}</button>
            </div>
            {(settings?.custom || []).map((c) => (
              <div key={c.id} style={{ display: "flex", alignItems: "center", gap: 6, padding: "3px 0" }}>
                <span style={{ fontWeight: 600 }}>{c.label}</span>
                <span style={{ fontSize: 10, color: C.muted }}>{c.family}</span>
                <span style={{ fontSize: 10, color: C.dim, fontFamily: C.mono, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }} title={c.path}>{c.path}</span>
                <button type="button" style={smallBtn({ borderColor: C.bad, color: C.bad })} disabled={busy === "del:" + c.id} onClick={() => void removeCustom(c.id)}>{t("删除")}</button>
              </div>
            ))}
          </div>

          <div style={{ fontSize: 10, color: C.dim, lineHeight: 1.5, marginTop: 10 }}>
            {t("修改对之后启动的进程 / 任务生效；已连接的 MCP 需重连，已运行的浏览器不迁移。")}
          </div>
        </div>
      </div>
    </div>
  );
}
