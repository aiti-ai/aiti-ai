/**
 * Browser settings / download modal (opened from the session environment picker).
 *
 * Global default browser, detected/downloadable browsers (system + Playwright cache)
 * with version/compatibility diagnostics, Playwright Chromium/Firefox downloads with
 * event-bus progress, and custom executable entries (directory/file picker, detected
 * family + version, user-editable fields). Never triggers a download on open: only
 * the Download buttons spawn the installer.
 */
import { useEffect, useRef, useState } from "react";
import { apiUrl, currentLocale, extSvc, t } from "./host-shim";
import { getPendingHeaded, setPendingHeaded } from "./new-session-display";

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

interface CustomEntry { id: string; label: string; path: string; family: string; version?: string }
interface Settings { default: string; custom: CustomEntry[]; headed?: boolean }
interface InstallState { kind: string; state: string; message?: string; error?: string; host?: string }
interface CompatFields {
  compatible?: boolean;
  version?: string | null;
  requiredVersion?: string | null;
  warning?: string;
  compatCode?: string;
}
interface CatalogEntry extends CompatFields {
  id: string; label: string; family: string; source: string; installed: boolean;
  path: string | null; downloadable: boolean; url?: string;
}
interface SystemBrowserEntry extends CompatFields {
  kind: string; label: string; family: string; path: string; version: string | null; url?: string;
}
interface CustomCatalogInfo extends CompatFields {
  id: string; label: string; path: string; family: string; version: string | null;
}
interface Catalog {
  ok?: boolean;
  browsers?: CatalogEntry[];
  systemBrowsers?: SystemBrowserEntry[];
  custom?: CustomCatalogInfo[];
  install?: Record<string, InstallState>;
  minChromiumVersion?: number;
  playwright?: {
    available?: boolean;
    version?: string | null;
    mcpFirefox?: Array<{ revision: string; browserVersion: string; mcpVersions: string[]; installed: boolean }>;
  };
}
interface InspectCandidate {
  path: string;
  label: string;
  family: string;
  detectedFamily: string;
  version: string | null;
  compatibility: CompatFields & { message?: string };
}
interface InspectResult {
  ok: boolean;
  path: string;
  kind: string;
  candidates: InspectCandidate[];
  error?: string;
}
interface BrowseData {
  ok: boolean;
  path: string;
  parentPath?: string | null;
  directories?: Array<{ name: string; path: string }>;
  files?: Array<{ name: string; path: string; browserLike: boolean }>;
  truncated?: boolean;
  error?: string;
}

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

async function postExtension(path: string, body: unknown): Promise<any> {
  try {
    const res = await fetch(api(path), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok && data && data.ok === undefined) return { ...data, ok: false, error: `HTTP ${res.status}` };
    return data;
  } catch (e: any) {
    return { ok: false, error: String(e?.message || e) };
  }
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

function compatMessage(info: CompatFields | null | undefined): string | null {
  if (!info || info.compatible !== false) return null;
  const required = String(info.requiredVersion || (info as any).compatibility?.requiredVersion || "");
  const version = String(info.version || "");
  const code = info.compatCode || (info as any).compatibility?.code || "";
  switch (code) {
    case "version_too_old":
      return t("版本 {version} 低于最低支持版本 {required}，请升级到 {required} 或使用 Playwright Chromium。", { version: version || "?", required: required || "?" });
    case "version_unknown":
      return t("无法检测浏览器版本，请确认所选路径是可运行的浏览器。");
    case "chromium_missing":
      return t("尚未安装所需 Chromium {required}，请点击“下载”安装。", { required });
    case "chromium_mismatch":
      return t("已安装的 Chromium 与要求版本 {required} 不一致，请点击“下载”升级。", { required });
    case "firefox_missing":
      return t("尚未安装所需 Firefox {required}，请点击“下载”安装。", { required });
    case "firefox_mcp_missing":
      return t("Playwright MCP 需要 Firefox {required}，请点击“下载”安装/升级。", { required });
    case "firefox_patched_required":
      return t("Playwright 需要补丁版 Firefox（对应版本 {required}）；系统/自定义 Firefox 不兼容，请点击“下载”安装匹配版本。", { required: required || "?" });
    case "webkit_required":
      return t("WebKit 需要与 Playwright 版本匹配的构建，系统/自定义 WebKit 可能无法用于自动化。");
    case "path_missing":
      return t("保存的可执行文件路径不存在。");
    default:
      return info.warning || (info as any).compatibility?.message || null;
  }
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
  const [headed, setHeaded] = useState(false);
  const [sessionHeaded, setSessionHeaded] = useState<"default" | "headed" | "headless">(() => getPendingHeaded() ?? "default");
  const [err, setErr] = useState<string | null>(null);
  const [formErr, setFormErr] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [path, setPath] = useState("");
  const [family, setFamily] = useState("auto");
  const [version, setVersion] = useState("");
  const [editId, setEditId] = useState<string | null>(null);
  const [inspecting, setInspecting] = useState(false);
  const [detected, setDetected] = useState<InspectCandidate | null>(null);
  const [candidates, setCandidates] = useState<InspectCandidate[]>([]);
  const [showPicker, setShowPicker] = useState(false);
  const [browse, setBrowse] = useState<BrowseData | null>(null);
  const [browseBusy, setBrowseBusy] = useState(false);
  const [browsePath, setBrowsePath] = useState("");
  const [browseFilter, setBrowseFilter] = useState("");
  const [installNote, setInstallNote] = useState<Record<string, InstallState>>({});
  const alive = useRef(true);

  async function refresh() {
    try {
      const p = getJson("/api/browser-settings");
      const c = getJson("/api/extensions/aiti-ui-env/browsers");
      const s = sessionId ? getJson(`/api/sessions/${encodeURIComponent(sessionId)}/browser`) : Promise.resolve(null);
      const [settingsRes, catalogRes, sessionRes] = await Promise.all([p, c, s]);
      if (!alive.current) return;
      if (settingsRes?.ok !== false) {
        setSettings({
          default: String(settingsRes?.default || "auto"),
          custom: Array.isArray(settingsRes?.custom) ? settingsRes.custom : [],
          headed: settingsRes?.headed === true,
        });
        setHeaded(settingsRes?.headed === true);
      }
      if (catalogRes?.ok) {
        setCatalog(catalogRes);
        if (catalogRes.install) setInstallNote(catalogRes.install);
      }
      if (sessionId && sessionRes?.ok) {
        setSessionBrowser(String(sessionRes.browser || "default"));
        setSessionHeaded(sessionRes.headed === true ? "headed" : sessionRes.headed === false ? "headless" : "default");
      } else if (!sessionId) {
        setSessionHeaded(getPendingHeaded() ?? "default");
      }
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
      if (d?.ok) {
        setSettings({ default: String(d.default || choice), custom: Array.isArray(d.custom) ? d.custom : [], headed: d.headed === true });
        if (typeof d.headed === "boolean") setHeaded(d.headed);
      }
      onChanged?.();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(null); }
  }

  async function setSession(choice: string) {
    if (!sessionId) return;
    setBusy("session"); setErr(null);
    try {
      const d = await sendJson(`/api/sessions/${encodeURIComponent(sessionId)}/browser`, "PUT", { browser: choice });
      if (d?.ok) {
        setSessionBrowser(String(d.browser || choice));
        if (typeof d.headed === "boolean") setSessionHeaded(d.headed ? "headed" : "headless");
        else if (d.headed === null) setSessionHeaded("default");
      }
      onChanged?.();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(null); }
  }

  async function setGlobalHeaded(next: boolean) {
    setBusy("headed"); setErr(null);
    try {
      const d = await sendJson("/api/browser-settings", "PUT", { headed: next });
      if (d?.ok) {
        const value = d.headed === true;
        setHeaded(value);
        setSettings((prev) => prev ? { ...prev, headed: value } : prev);
      }
      onChanged?.();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(null); }
  }

  async function setSessionHeadedChoice(value: "default" | "headed" | "headless") {
    if (!sessionId) {
      setSessionHeaded(value);
      setPendingHeaded(value === "default" ? null : value);
      onChanged?.();
      return;
    }
    setBusy("session-headed"); setErr(null);
    try {
      const payload = value === "default" ? null : value === "headed";
      const d = await sendJson(`/api/sessions/${encodeURIComponent(sessionId)}/browser`, "PUT", { headed: payload });
      if (d?.ok) {
        setSessionHeaded(d.headed === true ? "headed" : d.headed === false ? "headless" : "default");
        if (d?.browser) setSessionBrowser(String(d.browser));
      }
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

  function clearForm() {
    setLabel(""); setPath(""); setFamily("auto"); setVersion("");
    setEditId(null); setDetected(null); setCandidates([]); setFormErr(null);
    setShowPicker(false);
  }

  function applyCandidate(c: InspectCandidate, keepLabel = false) {
    setPath(c.path);
    setFamily(c.family || "chromium");
    setVersion(typeof c.version === "string" ? c.version : "");
    if (!keepLabel) setLabel((prev) => prev.trim() ? prev : (c.label || ""));
    setDetected(c);
  }

  async function inspectTarget(targetInput?: string): Promise<boolean> {
    const target = String(targetInput !== undefined ? targetInput : path).trim();
    if (!target) { setFormErr(t("请填写或选择浏览器路径")); return false; }
    setInspecting(true); setFormErr(null); setDetected(null); setCandidates([]);
    try {
      const res = await postExtension("/api/extensions/aiti-ui-env/browsers/inspect", { path: target }) as InspectResult;
      if (!res?.ok || !Array.isArray(res.candidates) || !res.candidates.length) {
        setFormErr(String(res?.error || t("未识别到浏览器")));
        return false;
      }
      setCandidates(res.candidates);
      if (res.candidates.length === 1) {
        applyCandidate(res.candidates[0], !!editId);
      } else {
        setFormErr(t("该目录中检测到多个浏览器，请选择一个："));
      }
      return true;
    } catch (e: any) {
      setFormErr(String(e?.message || e));
      return false;
    } finally { setInspecting(false); }
  }

  async function saveCustom() {
    if (!path.trim()) { setFormErr(t("请填写或选择浏览器路径")); return; }
    setBusy("save-custom"); setFormErr(null);
    try {
      const body: Record<string, unknown> = {
        label: label.trim(),
        path: path.trim(),
        version: version.trim(),
      };
      if (family !== "auto") body.family = family;
      if (editId) await sendJson("/api/browser-settings/custom", "PUT", { id: editId, ...body });
      else await sendJson("/api/browser-settings/custom", "POST", body);
      clearForm();
      await refresh();
      onChanged?.();
    } catch (e: any) { setFormErr(String(e?.message || e)); }
    finally { setBusy(null); }
  }

  function startEdit(entry: CustomEntry) {
    setEditId(entry.id);
    setLabel(entry.label);
    setPath(entry.path);
    setFamily(entry.family);
    const info = catalog?.custom?.find((x) => x.id === entry.id);
    setVersion(entry.version || info?.version || "");
    setDetected(null); setCandidates([]); setFormErr(null); setShowPicker(false);
  }

  async function removeCustom(id: string) {
    setBusy("del:" + id); setErr(null);
    try {
      await sendJson("/api/browser-settings/custom?id=" + encodeURIComponent(id), "DELETE");
      if (editId === id) clearForm();
      await refresh();
      onChanged?.();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(null); }
  }

  async function addSystemAsCustom(b: SystemBrowserEntry) {
    setBusy("sys:" + b.kind); setErr(null);
    try {
      await sendJson("/api/browser-settings/custom", "POST", {
        label: b.label, path: b.path, family: b.family, version: b.version || undefined,
      });
      await refresh();
      onChanged?.();
    } catch (e: any) { setErr(String(e?.message || e)); }
    finally { setBusy(null); }
  }

  async function browseCall(dir?: string): Promise<BrowseData> {
    const data = await postExtension("/api/extensions/aiti-ui-env/browsers/browse-fs", dir ? { dir } : {}) as BrowseData;
    return data || { ok: false, path: "", error: "browse failed" };
  }

  async function openPicker() {
    setShowPicker(true); setBrowseBusy(true); setFormErr(null);
    try {
      const start = path.trim();
      let res = await browseCall(start || undefined);
      if (!res.ok && start) {
        const parent = start.replace(/[\\/][^\\/]*$/, "");
        res = await browseCall(parent || undefined);
      }
      if (!res.ok && start) res = await browseCall(undefined);
      if (!alive.current) return;
      if (res.ok) {
        setBrowse(res); setBrowsePath(res.path); setBrowseFilter("");
      } else {
        setFormErr(String(res.error || t("无法读取目录")));
      }
    } finally { setBrowseBusy(false); }
  }

  async function goBrowse(dir: string) {
    setBrowseBusy(true); setFormErr(null);
    try {
      const res = await browseCall(dir);
      if (!alive.current) return;
      if (res.ok) { setBrowse(res); setBrowsePath(res.path); }
      else setFormErr(String(res.error || t("无法读取目录")));
    } finally { setBrowseBusy(false); }
  }

  async function pickFile(filePath: string) {
    setShowPicker(false);
    await inspectTarget(filePath);
  }

  async function pickDirectory() {
    if (!browse?.path) return;
    setShowPicker(false);
    await inspectTarget(browse.path);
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
  const infoForChoice = (choice: string): CompatFields | null => {
    if (choice === "msedge" || choice === "chrome" || choice === "chromium" || choice === "firefox") {
      return catalog?.browsers?.find((b) => b.id === choice) || null;
    }
    if (choice.startsWith("custom:")) {
      const id = choice.slice("custom:".length);
      return catalog?.custom?.find((c) => c.id === id) || (settings?.custom?.find((c) => c.id === id) || null);
    }
    return null;
  };
  const formVersionWarn = (() => {
    if (family === "firefox") {
      const required = catalog?.browsers?.find((b) => b.id === "firefox")?.requiredVersion || "?";
      return t("Playwright 需要补丁版 Firefox（对应版本 {required}）；系统/自定义 Firefox 不兼容，请点击“下载”安装匹配版本。", { required });
    }
    if (family === "webkit") {
      return t("WebKit 需要与 Playwright 版本匹配的构建，系统/自定义 WebKit 可能无法用于自动化。");
    }
    if (family === "chromium" && version.trim()) {
      const major = /^(\d+)/.exec(version.trim());
      const min = catalog?.minChromiumVersion ?? 120;
      if (major && Number(major[1]) < min) {
        return t("版本 {version} 低于最低支持版本 {required}，请升级到 {required} 或使用 Playwright Chromium。", { version: version.trim(), required: `>= ${min}` });
      }
    }
    return null;
  })();
  const pickerDirs = (browse?.directories || []).filter((d) => !browseFilter.trim() || d.name.toLowerCase().includes(browseFilter.trim().toLowerCase()));
  const pickerFiles = (browse?.files || []).filter((f) => !browseFilter.trim() || f.name.toLowerCase().includes(browseFilter.trim().toLowerCase()));

  return (
    <div style={{ position: "fixed", inset: 0, zIndex: 1300, background: "rgba(0,0,0,0.45)", display: "flex", alignItems: "center", justifyContent: "center", padding: 12 }}
      onClick={onClose}>
      <div role="dialog" aria-modal="true" data-modal-dialog="1" tabIndex={-1} aria-label={t("浏览器设置与下载")}
        onClick={(e: any) => e.stopPropagation()}
        style={{ width: 620, maxWidth: "95vw", maxHeight: "88vh", display: "flex", flexDirection: "column", background: C.panel, color: C.text, border: "1px solid " + C.border, borderRadius: 10, boxShadow: "0 14px 40px rgba(0,0,0,0.35)", overflow: "hidden", fontSize: 12 }}>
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
              <div style={{ fontSize: 10.5, color: C.muted, margin: "6px 0 3px" }}>{t("当前会话显示窗口")}</div>
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <select style={{ ...inputStyle, flex: 1 }} value={sessionHeaded} disabled={busy === "session-headed"}
                  onChange={(e: any) => void setSessionHeadedChoice(String((e.target as HTMLSelectElement).value) as "default" | "headed" | "headless")}>
                  <option value="default">{t("跟随全局") + " (" + (headed ? t("显示窗口") : t("无头")) + ")"}</option>
                  <option value="headed">{t("显示窗口（Headed）")}</option>
                  <option value="headless">{t("后台运行（Headless）")}</option>
                </select>
              </div>
            </>
          ) : null}

          {!sessionId ? (
            <>
              {sectionTitle(t("新会话显示窗口"))}
              <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                <select style={{ ...inputStyle, flex: 1 }} value={sessionHeaded}
                  onChange={(e: any) => void setSessionHeadedChoice(String((e.target as HTMLSelectElement).value) as "default" | "headed" | "headless")}>
                  <option value="default">{t("跟随全局") + " (" + (headed ? t("显示窗口") : t("无头")) + ")"}</option>
                  <option value="headed">{t("显示窗口（Headed）")}</option>
                  <option value="headless">{t("后台运行（Headless）")}</option>
                </select>
              </div>
            </>
          ) : null}

          {sectionTitle(t("全局默认浏览器"))}
          <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
            {allChoices.map((choice) => {
              const selected = (settings?.default || "auto") === choice;
              const warn = compatMessage(infoForChoice(choice));
              return (
                <button key={choice} type="button" disabled={busy === "default:" + choice} style={rowBtn(selected)}
                  onClick={() => void setGlobal(choice)}>
                  <span style={{ display: "flex", flexDirection: "column", gap: 2, flex: 1 }}>
                    <span>{browserDisplayName(choice, settings)}</span>
                    {warn ? <span style={{ fontSize: 10, color: C.warn }}>⚠ {warn}</span> : null}
                  </span>
                  {selected ? <span style={{ color: C.muted }}>✓</span> : null}
                </button>
              );
            })}
          </div>

          {sectionTitle(t("浏览器窗口显示"))}
          <label style={{ display: "flex", alignItems: "flex-start", gap: 8, padding: "6px 8px", border: "1px solid " + C.border, borderRadius: 8, cursor: "pointer" }}>
            <input type="checkbox" checked={headed} disabled={busy === "headed"}
              onChange={(e: any) => void setGlobalHeaded(Boolean(e.target.checked))} style={{ marginTop: 2 }} />
            <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
              <span style={{ fontWeight: 600 }}>{t("显示浏览器窗口（调试用 / headed）")}</span>
              <span style={{ fontSize: 10.5, color: C.muted, lineHeight: 1.45 }}>
                {t("关闭 = 无头（默认）；开启后 Playwright / MCP 会弹出可见窗口，便于观察调试过程。仅对之后启动的进程生效；Linux 无桌面需配合虚拟屏/VNC。")}
              </span>
            </span>
          </label>

          {sectionTitle(t("浏览器清单"))}
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            {(catalog?.browsers || []).map((b) => {
              const token = b.id === "chromium" || b.id === "firefox" || b.id === "msedge" || b.id === "chrome" ? b.id : null;
              const run = runningState(b.id);
              const st = installFor(b.id);
              const warn = compatMessage(b);
              return (
                <div key={b.id} style={{ border: "1px solid " + C.border, borderRadius: 8, padding: "6px 8px", display: "flex", flexDirection: "column", gap: 3 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                    <span style={{ fontWeight: 600 }}>{b.label}</span>
                    <span style={{ fontSize: 10, color: b.installed ? C.ok : C.warn, border: "1px solid " + (b.installed ? C.ok : C.warn), borderRadius: 8, padding: "0 6px" }}>
                      {b.installed ? t("已安装") : t("未安装")}
                    </span>
                    {b.version ? <span style={{ fontSize: 10, color: C.muted }}>v{b.version}</span> : null}
                    {b.requiredVersion ? <span style={{ fontSize: 10, color: C.dim }}>{t("要求版本")}: {b.requiredVersion}</span> : null}
                    {token && (settings?.default || "auto") === token ? <span style={{ fontSize: 10, color: C.accent }}>• {t("全局默认")}</span> : null}
                    <span style={{ marginLeft: "auto", display: "flex", gap: 5 }}>
                      {b.downloadable ? (
                        run ? (
                          <button type="button" style={smallBtn({ borderColor: C.bad, color: C.bad })} onClick={() => void cancelInstall(b.id)}>{t("取消")}</button>
                        ) : b.installed && b.compatible !== false ? null : (
                          <button type="button" style={smallBtn({ borderColor: C.accent, color: C.accent })} disabled={!!busy} onClick={() => void install(b.id)}>
                            {b.installed ? t("升级 / 修复") : t("下载")}
                          </button>
                        )
                      ) : !b.installed && b.url ? (
                        <a href={b.url} target="_blank" rel="noreferrer" style={{ ...smallBtn(), textDecoration: "none" }}>{t("前往官网下载")}</a>
                      ) : b.compatible === false && b.url ? (
                        <a href={b.url} target="_blank" rel="noreferrer" style={{ ...smallBtn(), textDecoration: "none" }}>{t("前往官网升级")}</a>
                      ) : null}
                      {token && (settings?.default || "auto") !== token ? (
                        <button type="button" style={smallBtn()} disabled={!!busy} onClick={() => void setGlobal(token)}>{t("设为全局默认")}</button>
                      ) : null}
                    </span>
                  </div>
                  {warn ? <div style={{ fontSize: 10.5, color: C.warn, lineHeight: 1.45 }}>⚠ {warn}</div> : null}
                  {b.path ? <div style={{ fontSize: 10, color: C.dim, fontFamily: C.mono, wordBreak: "break-all" }}>{b.path}</div> : null}
                  {run ? <div style={{ fontSize: 10.5, color: C.accent }}>{String(run.message || t("下载中…"))}</div> : null}
                  {!run && st && st.state === "error" ? <div style={{ fontSize: 10.5, color: C.bad, wordBreak: "break-word" }}>{String(st.error || st.message || "")}</div> : null}
                  {!run && st && st.state === "done" ? <div style={{ fontSize: 10.5, color: C.ok }}>{t("已安装")}: {String(st.host || "")}</div> : null}
                </div>
              );
            })}
            {!catalog?.browsers?.length ? <div style={{ fontSize: 11, color: C.dim }}>{t("正在读取浏览器清单…")}</div> : null}
          </div>

          {(catalog?.systemBrowsers || []).length ? (
            <>
              {sectionTitle(t("其他已检测到的系统浏览器"))}
              <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                {(catalog?.systemBrowsers || []).map((b) => {
                  const warn = compatMessage(b);
                  return (
                    <div key={b.kind + b.path} style={{ border: "1px solid " + C.border, borderRadius: 8, padding: "5px 8px", display: "flex", flexDirection: "column", gap: 2 }}>
                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span style={{ fontWeight: 600 }}>{b.label}</span>
                        {b.version ? <span style={{ fontSize: 10, color: C.muted }}>v{b.version}</span> : null}
                        <span style={{ marginLeft: "auto", display: "flex", gap: 5 }}>
                          {b.url && b.compatible === false ? <a href={b.url} target="_blank" rel="noreferrer" style={{ ...smallBtn(), textDecoration: "none" }}>{t("前往官网升级")}</a> : null}
                          <button type="button" style={smallBtn()} disabled={!!busy} onClick={() => void addSystemAsCustom(b)}>{t("添加为自定义")}</button>
                        </span>
                      </div>
                      {warn ? <div style={{ fontSize: 10.5, color: C.warn, lineHeight: 1.45 }}>⚠ {warn}</div> : null}
                      <div style={{ fontSize: 10, color: C.dim, fontFamily: C.mono, wordBreak: "break-all" }}>{b.path}</div>
                    </div>
                  );
                })}
              </div>
            </>
          ) : null}

          {sectionTitle(editId ? t("编辑自定义浏览器") : t("自定义浏览器"))}
          <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
            <div style={{ display: "flex", gap: 6 }}>
              <input style={{ ...inputStyle, flex: 1 }} placeholder={t("名称（可选）")} value={label} onChange={(e: any) => setLabel(String((e.target as HTMLInputElement).value))} />
              <select style={{ ...inputStyle, width: 120 }} value={family} onChange={(e: any) => setFamily(String((e.target as HTMLSelectElement).value))}>
                <option value="auto">{t("自动识别")}</option>
                <option value="chromium">Chromium</option>
                <option value="firefox">Firefox</option>
                <option value="webkit">WebKit</option>
              </select>
              <input style={{ ...inputStyle, width: 150 }} placeholder={t("版本（可修改）")} value={version} onChange={(e: any) => setVersion(String((e.target as HTMLInputElement).value))} />
            </div>
            <div style={{ display: "flex", gap: 6 }}>
              <input style={{ ...inputStyle, flex: 1 }} placeholder={t("可执行文件绝对路径")} value={path} onChange={(e: any) => setPath(String((e.target as HTMLInputElement).value))} />
              <button type="button" style={smallBtn()} disabled={browseBusy || inspecting} onClick={() => void openPicker()}>{t("选择目录…")}</button>
              <button type="button" style={smallBtn()} disabled={inspecting || !path.trim()} onClick={() => void inspectTarget()}>
                {inspecting ? t("识别中…") : t("识别")}
              </button>
            </div>
            {formErr ? <div style={{ fontSize: 10.5, color: C.bad }}>{formErr}</div> : null}
            {detected ? (
              <div style={{ fontSize: 10.5, color: C.muted, lineHeight: 1.5 }}>
                {t("检测到")}: <b>{detected.label}</b> · {detected.family}{detected.version ? ` · v${detected.version}` : ""}
                {formVersionWarn ? <div style={{ color: C.warn }}>⚠ {formVersionWarn}</div> : null}
              </div>
            ) : null}
            {candidates.length > 1 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 3 }}>
                {candidates.map((c) => (
                  <button key={c.path} type="button" style={rowBtn(false)} onClick={() => { applyCandidate(c); setCandidates([]); setFormErr(null); }}>
                    <span>{c.label}</span>
                    <span style={{ fontSize: 10, color: C.muted }}>{c.version ? `v${c.version}` : ""}</span>
                    <span style={{ fontSize: 10, color: C.dim, fontFamily: C.mono, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>{c.path}</span>
                  </button>
                ))}
              </div>
            ) : null}
            {showPicker ? (
              <div style={{ border: "1px solid " + C.border, borderRadius: 8, padding: 8, display: "flex", flexDirection: "column", gap: 5, background: C.panel2 }}>
                <div style={{ fontSize: 10.5, color: C.muted }}>{t("选择浏览器所在目录或可执行文件")}</div>
                <div style={{ display: "flex", gap: 5 }}>
                  <input style={{ ...inputStyle, flex: 1 }} value={browsePath} onChange={(e: any) => setBrowsePath(String((e.target as HTMLInputElement).value))}
                    onKeyDown={(e: any) => { if (e.key === "Enter" && browsePath.trim()) void goBrowse(browsePath.trim()); }} />
                  <button type="button" style={smallBtn()} disabled={browseBusy || !browsePath.trim()} onClick={() => void goBrowse(browsePath.trim())}>{t("前往")}</button>
                  <button type="button" style={smallBtn()} disabled={browseBusy || !browse?.parentPath} onClick={() => browse?.parentPath && void goBrowse(browse.parentPath)}>{t("上一级")}</button>
                </div>
                <div style={{ display: "flex", gap: 5 }}>
                  <input style={{ ...inputStyle, flex: 1 }} placeholder={t("筛选文件夹/文件…")} value={browseFilter} onChange={(e: any) => setBrowseFilter(String((e.target as HTMLInputElement).value))} />
                  <button type="button" style={smallBtn({ borderColor: C.accent, color: C.accent })} disabled={browseBusy || inspecting || !browse?.path} onClick={() => void pickDirectory()}>{t("使用当前目录识别")}</button>
                  <button type="button" style={smallBtn()} onClick={() => setShowPicker(false)}>{t("关闭选择器")}</button>
                </div>
                {browseBusy ? <div style={{ fontSize: 10.5, color: C.dim }}>{t("读取目录中…")}</div> : null}
                {browse ? (
                  <div style={{ maxHeight: 190, overflowY: "auto", border: "1px solid " + C.border, borderRadius: 6, padding: 3 }}>
                    {pickerDirs.map((d) => (
                      <button key={"d:" + d.path} type="button" style={rowBtn(false)} onClick={() => void goBrowse(d.path)}>
                        <span style={{ color: C.accent }}>▸</span><span>{d.name}</span>
                      </button>
                    ))}
                    {pickerFiles.map((f) => (
                      <button key={"f:" + f.path} type="button" style={rowBtn(false)} onClick={() => void pickFile(f.path)}>
                        <span style={{ color: f.browserLike ? C.ok : C.dim }}>●</span>
                        <span style={{ color: f.browserLike ? C.text : C.muted }}>{f.name}</span>
                        {f.browserLike ? <span style={{ fontSize: 9, color: C.dim, marginLeft: "auto" }}>{t("浏览器候选")}</span> : null}
                      </button>
                    ))}
                    {!pickerDirs.length && !pickerFiles.length ? <div style={{ fontSize: 10.5, color: C.dim, padding: 6 }}>{t("没有匹配的文件夹或可执行文件")}</div> : null}
                  </div>
                ) : null}
                {browse?.truncated ? <div style={{ fontSize: 10, color: C.dim }}>{t("条目较多，已截断显示；可直接输入路径。")}</div> : null}
              </div>
            ) : null}
            <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
              <button type="button" style={smallBtn({ borderColor: C.accent, color: C.accent })} disabled={busy === "save-custom" || !path.trim()} onClick={() => void saveCustom()}>
                {editId ? t("保存修改") : t("添加")}
              </button>
              {editId ? <button type="button" style={smallBtn()} onClick={() => clearForm()}>{t("取消编辑")}</button> : null}
            </div>
            {(settings?.custom || []).map((c) => {
              const info = catalog?.custom?.find((x) => x.id === c.id);
              const ver = info?.version || c.version;
              const warn = compatMessage(info || null);
              return (
                <div key={c.id} style={{ border: "1px solid " + C.border, borderRadius: 8, padding: "5px 8px", display: "flex", flexDirection: "column", gap: 2 }}>
                  <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                    <span style={{ fontWeight: 600 }}>{c.label}</span>
                    <span style={{ fontSize: 10, color: C.muted }}>{info?.family || c.family}</span>
                    {ver ? <span style={{ fontSize: 10, color: C.muted }}>v{ver}</span> : null}
                    <span style={{ fontSize: 10, color: C.dim, fontFamily: C.mono, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }} title={c.path}>{c.path}</span>
                    <button type="button" style={smallBtn()} disabled={!!busy} onClick={() => startEdit(c)}>{t("编辑")}</button>
                    <button type="button" style={smallBtn({ borderColor: C.bad, color: C.bad })} disabled={busy === "del:" + c.id} onClick={() => void removeCustom(c.id)}>{t("删除")}</button>
                  </div>
                  {warn ? <div style={{ fontSize: 10.5, color: C.warn, lineHeight: 1.45 }}>⚠ {warn}</div> : null}
                </div>
              );
            })}
          </div>

          <div style={{ fontSize: 10, color: C.dim, lineHeight: 1.5, marginTop: 10 }}>
            {t("修改对之后启动的进程 / 任务生效；已连接的 MCP 需重连，已运行的浏览器不迁移。")}
          </div>
        </div>
      </div>
    </div>
  );
}
