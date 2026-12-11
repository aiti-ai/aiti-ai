/**
 * aiti-channels · mgmt-tabs (v2 P1) — full-capability tabs backed by the
 * management proxy (GET/POST/PATCH/DELETE via /api/extensions/aiti-channels/
 * mgmt/<path>?instance=<id>):
 *   - TabCron      /cron list + pause/resume/exec/delete/interval + create
 *   - TabProviders global providers CRUD + per-project provider activate/remove
 *   - TabSkills    /skills + /skills/presets (installed matrix + preset catalog)
 *   - TabSystem    global settings (GET/PATCH /settings) + bridge adapters
 *
 * API shapes mirror cc-connect's own web client (web/src/api/*.ts). All tabs
 * degrade to a "instance not running" hint when the proxy reports 0/502.
 */
import { useState, useEffect, useCallback } from "react";
import { apiUrl, t } from "./host-shim";
import { uiConfirm, uiPrompt } from "@aiti-ai/ext-shared/ui-dialogs";
import { useSearchHistory } from "@aiti-ai/ext-shared/use-search-history";
import { SEARCH_HISTORY_CATEGORIES } from "@aiti-ai/ext-shared/search-history-categories";
import { SearchHistoryField, defaultSearchHistoryLabels } from "@aiti-ai/ext-shared/search-history-ui";
import { btnStyle, cardStyle, inp, sectionTitle, chip, Ic, ICON } from "./channels-app";
import { platformSchema } from "../../lib/platform-schema.ts";

const API = (p: string) => apiUrl(p);

/** One mgmt-proxy call; returns {ok, status, data} with the {data} unwrap. */
async function mgmt(instance: string, method: string, path: string, body?: unknown): Promise<{ ok: boolean; status: number; data: any; error?: string }> {
  const r = await fetch(API(`/api/extensions/aiti-channels/mgmt/${path}?instance=${encodeURIComponent(instance)}`), {
    method,
    headers: body === undefined ? {} : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
    cache: "no-store",
  });
  const text = await r.text();
  let raw: any = text;
  try { raw = JSON.parse(text); } catch { /* TOML/raw text */ }
  const data = raw && typeof raw === "object" && "data" in raw && !("projects" in raw || "jobs" in raw || "adapters" in raw) ? raw.data : raw;
  return { ok: r.status >= 200 && r.status < 300, status: r.status, data, error: r.status === 0 || r.status >= 500 ? (raw && (raw.error || raw.message)) || `HTTP ${r.status}` : undefined };
}

function useMgmtTab(instance: string, loader: (instance: string) => Promise<void>, deps: unknown[] = []) {
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const load = useCallback(async () => {
    setLoading(true); setErr(null);
    try { await loader(instance); } catch (e: any) { setErr(e.message); } finally { setLoading(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [instance, ...deps]);
  useEffect(() => { void load(); }, [load]);
  return { loading, err, setErr, msg, setMsg, reload: load };
}

const hintBox = { fontSize: 11, color: "var(--text-muted, #6b7280)", lineHeight: 1.6 } as Record<string, string>;
const noteStyle = (ok: boolean) => ({ fontSize: 12, color: ok ? "#16a34a" : "#ea580c", padding: "0 2px" });

// ================= TabCron =================
type CronJob = {
  id: string; project: string; cron_expr: string; prompt: string; exec: string;
  description: string; enabled: boolean; silent: boolean; session_mode: string;
  last_run: string; last_error: string;
};
let cronCache: CronJob[] | null = null;

export function TabCron({ instance }: { instance: string }) {
  const [jobs, setJobs] = useState<CronJob[]>(() => cronCache || []);
  const [form, setForm] = useState<{ project: string; cron_expr: string; prompt: string }>({ project: "", cron_expr: "", prompt: "" });
  const [openNew, setOpenNew] = useState(false);
  const tab = useMgmtTab(instance, async (inst) => {
    const r = await mgmt(inst, "GET", "cron");
    cronCache = r.ok && Array.isArray(r.data?.jobs) ? r.data.jobs : [];
    setJobs(cronCache);
    if (!r.ok) throw new Error(r.error || `HTTP ${r.status}`);
  });
  const act = async (path: string, method = "POST", label?: string, body?: unknown) => {
    const r = await mgmt(instance, method, path, body);
    tab.setMsg(r.ok ? (label || "OK") : null);
    if (!r.ok) tab.setErr(r.error || `${path}: HTTP ${r.status}`);
    void tab.reload();
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 700 }}>{t("Cron jobs")}</span>
        <span style={chip("rgba(99,102,241,0.12)", "var(--accent, #6366f1)")}>{String(jobs.length)}</span>
        <button style={{ ...btnStyle, marginLeft: "auto" }} onClick={() => setOpenNew(!openNew)}>{openNew ? t("Collapse") : "+ " + t("New")}</button>
        <button style={btnStyle} onClick={() => void tab.reload()}>{t("Refresh")}</button>
      </div>
      {openNew && (
        <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input placeholder={t("Project name")} value={form.project} onChange={(e) => setForm({ ...form, project: e.target.value })} style={inp} />
            <input placeholder='cron expression (e.g. "30 6,18 * * *")' value={form.cron_expr} onChange={(e) => setForm({ ...form, cron_expr: e.target.value })} style={inp} />
          </div>
          <textarea placeholder={t("prompt (sent to the agent on schedule)")} value={form.prompt} onChange={(e) => setForm({ ...form, prompt: e.target.value })} style={{ ...inp, minHeight: 60 }} />
          <button style={{ ...btnStyle, alignSelf: "flex-start", background: "rgba(99,102,241,0.14)", color: "var(--accent, #4f46e5)", border: "1px solid rgba(99,102,241,0.35)" }}
            onClick={async () => {
              if (!form.project || !form.cron_expr || !form.prompt) { tab.setErr(t("project + cron + prompt required")); return; }
              const r = await mgmt(instance, "POST", "cron", { project: form.project, cron_expr: form.cron_expr, prompt: form.prompt });
              if (r.ok) { setOpenNew(false); setForm({ project: "", cron_expr: "", prompt: "" }); tab.setMsg(t("Created")); void tab.reload(); }
              else tab.setErr(r.error || `HTTP ${r.status}`);
            }}>{t("Create")}</button>
        </div>
      )}
      {jobs.length === 0 && !tab.loading && <div style={{ ...cardStyle, ...hintBox }}>{t("No cron jobs (cc-connect /cron)")}</div>}
      {jobs.map((j) => (
        <div key={j.id} style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 4 }}>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={{ fontSize: 13, fontWeight: 700 }}>{j.project}</span>
            <span style={chip("rgba(99,102,241,0.12)", "var(--accent, #6366f1)")}>{j.cron_expr}</span>
            <span style={chip(j.enabled ? "rgba(34,197,94,0.15)" : "rgba(127,127,127,0.14)", j.enabled ? "#16a34a" : "var(--text-muted, #6b7280)")}>{j.enabled ? t("active") : t("paused")}</span>
            {j.last_error && <span style={{ fontSize: 11, color: "#ea580c", flex: 1, minWidth: 160, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{j.last_error}</span>}
            <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
              <button style={btnStyle} onClick={() => {
                void uiPrompt({ title: t("Expr"), message: `${t("cron expression (current ")} ${j.cron_expr})`, value: j.cron_expr }).then((v) => {
                  if (v && v.trim()) void act(`cron/${encodeURIComponent(j.id)}`, "PATCH", t("Expression updated"), undefined, { cron_expr: v.trim() });
                });
              }}>{t("Expr")}</button>
              <button style={btnStyle} onClick={() => void act(`cron/${encodeURIComponent(j.id)}/exec`, "POST", t("Triggered"))}>{t("run")}</button>
              <button style={btnStyle} onClick={() => void act(`cron/${encodeURIComponent(j.id)}`, "PATCH", j.enabled ? t("Paused") : t("Resumed"))}>{j.enabled ? t("pause") : t("resume")}</button>
              <button style={{ ...btnStyle, color: "#dc2626" }} onClick={() => { void uiConfirm({ title: t("删除"), message: t("Delete this cron job?"), confirmText: t("删除"), cancelText: t("取消"), danger: true }).then((ok) => { if (ok) void act(`cron/${encodeURIComponent(j.id)}`, "DELETE", t("Deleted")); }); }}>{t("Del")}</button>
            </span>
          </div>
          <div style={{ ...hintBox, whiteSpace: "pre-wrap", wordBreak: "break-word" }}>{(j.prompt || j.exec || "").slice(0, 200)}</div>
        </div>
      ))}
      {tab.err && <div style={noteStyle(false)}>{t("Failed: ") + tab.err}</div>}
      {tab.msg && <div style={noteStyle(true)}>{tab.msg}</div>}
    </div>
  );
}

// ================= TabProviders =================
type GlobalProvider = { name: string; base_url?: string; model?: string; api_key?: string };
type ProjProvider = { name: string; active: boolean; model: string; base_url: string };
let provCache: { global: GlobalProvider[]; byProject: Record<string, { providers: ProjProvider[]; active: string }> } | null = null;

export function TabProviders({ instance, projects }: { instance: string; projects: string[] }) {
  const [store, setStore] = useState(() => provCache || { global: [] as GlobalProvider[], byProject: {} as Record<string, { providers: ProjProvider[]; active: string }> });
  const [addForm, setAddForm] = useState<{ name: string; base_url: string; model: string; api_key: string }>({ name: "", base_url: "", model: "", api_key: "" });
  const [openAdd, setOpenAdd] = useState(false);
  // preset catalog (GET /providers/presets) → one-click form prefill
  const [presets, setPresets] = useState<Array<{ name: string; display_name?: string; agents?: Record<string, { base_url?: string; model?: string }> }>>([]);
  const tab = useMgmtTab(instance, async (inst) => {
    const g = await mgmt(inst, "GET", "providers");
    const byProject: Record<string, { providers: ProjProvider[]; active: string }> = {};
    for (const p of projects) {
      const r = await mgmt(inst, "GET", `projects/${encodeURIComponent(p)}/providers`);
      if (r.ok && r.data) byProject[p] = { providers: r.data.providers || [], active: r.data.active_provider || "" };
    }
    provCache = { global: g.ok && Array.isArray(g.data) ? g.data : (g.data?.providers || []), byProject };
    setStore(provCache);
    const pr = await mgmt(inst, "GET", "providers/presets");
    const prData = pr.data?.data || pr.data;
    setPresets(Array.isArray(prData?.providers) ? prData.providers : []);
  }, [projects.join(",")]);
  const prefill = (presetName: string) => {
    const p = presets.find((x) => x.name === presetName);
    if (!p) return;
    const agent = p.agents && (p.agents["claudecode"] || p.agents["codex"] || Object.values(p.agents)[0]);
    setAddForm({ name: p.name, base_url: agent?.base_url || "", model: agent?.model || "", api_key: addForm.api_key });
    tab.setMsg(`${t("Prefilled from preset")} ${p.display_name || p.name} (${t("api_key must be filled in")})`);
  };
  const call = async (fn: () => Promise<{ ok: boolean; error?: string; status: number }>, okMsg: string) => {
    const r = await fn();
    if (r.ok) { tab.setMsg(okMsg); void tab.reload(); } else tab.setErr(r.error || `HTTP ${r.status}`);
  };
  const projEntries = Object.entries(store.byProject);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 700 }}>{t("Model providers")}</span>
        <span style={chip("rgba(99,102,241,0.12)", "var(--accent, #6366f1)")}>{`${t("Global")} ${store.global.length}`}</span>
        <button style={{ ...btnStyle, marginLeft: "auto" }} onClick={() => setOpenAdd(!openAdd)}>{openAdd ? t("Collapse") : "+ " + t("New global")}</button>
        <button style={btnStyle} onClick={() => void tab.reload()}>{t("Refresh")}</button>
      </div>
      {openAdd && (
        <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 8 }}>
          {presets.length > 0 && (
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 11, color: "var(--text-muted, #6b7280)" }}>{t("Prefill from preset:")}</span>
              <select style={{ ...inp, flex: "0 0 220px", cursor: "pointer" }} value="" onChange={(e) => e.target.value && prefill(e.target.value)}>
                <option value="">{`${t("preset catalog")} (${presets.length})`}</option>
                {presets.map((p) => <option key={p.name} value={p.name}>{p.display_name || p.name}</option>)}
              </select>
            </div>
          )}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input placeholder={t("Name (e.g. deepseek)")} value={addForm.name} onChange={(e) => setAddForm({ ...addForm, name: e.target.value })} style={inp} />
            <input placeholder="base_url" value={addForm.base_url} onChange={(e) => setAddForm({ ...addForm, base_url: e.target.value })} style={inp} />
            <input placeholder={t("Default model")} value={addForm.model} onChange={(e) => setAddForm({ ...addForm, model: e.target.value })} style={inp} />
            <input placeholder="api_key" type="password" value={addForm.api_key} onChange={(e) => setAddForm({ ...addForm, api_key: e.target.value })} style={inp} />
          </div>
          <button style={{ ...btnStyle, alignSelf: "flex-start", background: "rgba(99,102,241,0.14)", color: "var(--accent, #4f46e5)", border: "1px solid rgba(99,102,241,0.35)" }}
            onClick={() => void call(async () => {
              if (!addForm.name) return { ok: false, error: t("name required"), status: 400 };
              const body: any = { name: addForm.name };
              if (addForm.base_url) body.base_url = addForm.base_url;
              if (addForm.model) body.model = addForm.model;
              if (addForm.api_key) body.api_key = addForm.api_key;
              return mgmt(instance, "POST", "providers", body);
            }, t("Created"))}>{t("Create global provider")}</button>
        </div>
      )}
      {/* global list */}
      {store.global.map((p) => (
        <div key={p.name} style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ fontSize: 13, fontWeight: 700 }}>{p.name}</span>
          {p.model && <span style={chip("rgba(127,127,127,0.12)", "var(--text-muted, #6b7280)")}>{p.model}</span>}
          {p.base_url && <span style={{ ...hintBox, fontFamily: "monospace" }}>{p.base_url}</span>}
          <button style={{ ...btnStyle, marginLeft: "auto", color: "#dc2626" }}
            onClick={() => { void uiConfirm({ title: t("删除"), message: `${t("Delete global provider")} ${p.name}?`, confirmText: t("删除"), cancelText: t("取消"), danger: true }).then((ok) => { if (ok) void call(() => mgmt(instance, "DELETE", `providers/${encodeURIComponent(p.name)}`), t("Deleted")); }); }}><Ic size={13} paths={ICON.trash} /></button>
        </div>
      ))}
      {/* per-project */}
      {projEntries.length > 0 && <div style={sectionTitle}>{t("Per-project")}</div>}
      {projEntries.map(([pj, info]) => (
        <div key={pj} style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ fontSize: 12.5, fontWeight: 700 }}>{pj}</div>
          {info.providers.map((p) => (
            <div key={p.name} style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 12.5 }}>{p.name}</span>
              {p.model && <span style={chip("rgba(127,127,127,0.12)", "var(--text-muted, #6b7280)")}>{p.model}</span>}
              {info.active === p.name && <span style={chip("rgba(34,197,94,0.15)", "#16a34a")}>{t("active")}</span>}
              <span style={{ marginLeft: "auto", display: "flex", gap: 6 }}>
                {info.active !== p.name && <button style={btnStyle} onClick={() => void call(() => mgmt(instance, "POST", `projects/${encodeURIComponent(pj)}/providers/${encodeURIComponent(p.name)}/activate`), t("Activated"))}>{t("Activate")}</button>}
                <button style={{ ...btnStyle, color: "#dc2626" }} onClick={() => { void uiConfirm({ title: t("删除"), message: `${t("Remove project provider")} ${p.name}?`, confirmText: t("删除"), cancelText: t("取消"), danger: true }).then((ok) => { if (ok) void call(() => mgmt(instance, "DELETE", `projects/${encodeURIComponent(pj)}/providers/${encodeURIComponent(p.name)}`), t("Removed")); }); }}><Ic size={13} paths={ICON.trash} /></button>
              </span>
            </div>
          ))}
          {info.providers.length === 0 && <div style={hintBox}>{t("(no project providers)")}</div>}
        </div>
      ))}
      {tab.err && <div style={noteStyle(false)}>{t("Failed: ") + tab.err}</div>}
      {tab.msg && <div style={noteStyle(true)}>{tab.msg}</div>}
    </div>
  );
}

// ================= TabSkills =================
type SkillInfo = { name: string; display_name?: string; description?: string; source: string };
type ProjectSkills = { project: string; agent_type: string; dirs: string[]; skills: SkillInfo[] };
type SkillPreset = { name: string; display_name: string; description?: string; description_zh?: string; agent_types?: string[]; tags?: string[]; featured?: boolean };
let skillsCache: { installed: ProjectSkills[]; presets: SkillPreset[] } | null = null;

export function TabSkills({ instance }: { instance: string }) {
  const [store, setStore] = useState(() => skillsCache || { installed: [], presets: [] });
  const [q, setQ] = useState("");
  const { history: searchHistory, remember: rememberSearch, remove: removeSearchHistory, clear: clearSearchHistory } = useSearchHistory({
    apiUrl,
    storageKey: "aiti-channels:search-history",
    category: SEARCH_HISTORY_CATEGORIES.channels,
    active: true,
  });
  const tab = useMgmtTab(instance, async (inst) => {
    const a = await mgmt(inst, "GET", "skills");
    const b = await mgmt(inst, "GET", "skills/presets");
    skillsCache = {
      installed: a.ok && Array.isArray(a.data?.projects) ? a.data.projects : [],
      presets: b.ok && Array.isArray(b.data?.skills) ? b.data.skills : [],
    };
    setStore(skillsCache);
  });
  const ql = q.trim().toLowerCase();
  const installedCount = store.installed.reduce((n, p) => n + (p.skills?.length || 0), 0);
  const presets = store.presets.filter((p) => !ql || p.name.toLowerCase().includes(ql) || (p.display_name || "").toLowerCase().includes(ql) || (p.tags || []).some((x) => x.toLowerCase().includes(ql)));
  // the query filters the installed cloud too (skill name / display_name / project)
  const installed = store.installed
    .map((p) => ({
      ...p,
      skills: (p.skills || []).filter((sk) => !ql || sk.name.toLowerCase().includes(ql) || (sk.display_name || "").toLowerCase().includes(ql) || p.project.toLowerCase().includes(ql)),
    }))
    .filter((p) => !ql || p.project.toLowerCase().includes(ql) || p.skills.length > 0);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <span style={{ fontSize: 13, fontWeight: 700 }}>{t("Skills")}</span>
        <span style={chip("rgba(99,102,241,0.12)", "var(--accent, #6366f1)")}>{`${t("installed")} ${installedCount}`}</span>
        <span style={chip("rgba(127,127,127,0.12)", "var(--text-muted, #6b7280)")}>{`${t("presets")} ${store.presets.length}`}</span>
        <SearchHistoryField
          value={q}
          onChange={setQ}
          history={searchHistory}
          onRemember={rememberSearch}
          onRemove={removeSearchHistory}
          onClear={clearSearchHistory}
          labels={defaultSearchHistoryLabels()}
          placeholder={t("Search skills & presets…")}
          ariaLabel={t("Search skills & presets…")}
          wrapperStyle={{ flex: "0 0 200px", marginLeft: "auto" }}
          inputStyle={{ ...inp, paddingRight: 24 }}
          listMode="popup"
          dataAttr="data-search-history"
        />
        <button style={btnStyle} onClick={() => void tab.reload()}>{t("Refresh")}</button>
      </div>
      {/* installed matrix */}
      {installed.map((p) => (
        <div key={p.project} style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ fontSize: 12.5, fontWeight: 700 }}>{`${p.project} · ${p.agent_type}`}</div>
          <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
            {(p.skills || []).map((s) => (
              <span key={s.name} title={s.description || s.display_name || s.name} style={chip("rgba(34,197,94,0.12)", "#16a34a")}>{s.display_name || s.name}</span>
            ))}
            {(p.skills || []).length === 0 && <span style={hintBox}>{t("(no installed skills)")}</span>}
          </div>
        </div>
      ))}
      {/* presets catalog */}
      <div style={sectionTitle}>{t("Skill catalog presets (/skills/presets)")}</div>
      {presets.slice(0, 40).map((p) => (
        <div key={p.name} style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
          <span style={{ fontSize: 12.5, fontWeight: 700 }}>{p.display_name || p.name}</span>
          {(p.tags || []).slice(0, 4).map((tg) => <span key={tg} style={chip("rgba(99,102,241,0.12)", "var(--accent, #6366f1)")}>{tg}</span>)}
          <span style={{ ...hintBox, flex: 1, minWidth: 200, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.description || p.description_zh || ""}</span>
          {p.featured && <span style={chip("rgba(245,158,11,0.16)", "#d97706")}>{t("Featured")}</span>}
        </div>
      ))}
      {tab.err && <div style={noteStyle(false)}>{t("Failed: ") + tab.err}</div>}
    </div>
  );
}

// ================= TabSystem =================
type GlobalSettings = Record<string, string | number | boolean>;
const SETTING_LABELS: Array<[string, string]> = [
  ["language", "Language (en/zh/zh-TW/ja/es/ko/ru)"],
  ["log_level", "Log level"],
  ["idle_timeout_mins", "Idle timeout (min)"],
  ["thinking_messages", "Show thinking messages"],
  ["thinking_max_len", "Thinking max length"],
  ["tool_messages", "Show tool messages"],
  ["tool_max_len", "Tool messages max length"],
  ["stream_preview_enabled", "Stream preview"],
  ["stream_preview_interval_ms", "Stream preview interval (ms)"],
  ["rate_limit_max_messages", "Rate limit: max messages"],
  ["rate_limit_window_secs", "Rate limit: window (s)"],
  ["attachment_send", "Attachment sending"],
];
let sysCache: { settings: GlobalSettings; adapters: Array<{ platform: string; project: string; capabilities: string[]; connected_at: string }> } | null = null;

export function TabSystem({ instance }: { instance: string }) {
  const [store, setStore] = useState(() => sysCache || { settings: {}, adapters: [] });
  const [draft, setDraft] = useState<GlobalSettings>({});
  const tab = useMgmtTab(instance, async (inst) => {
    const a = await mgmt(inst, "GET", "settings");
    const b = await mgmt(inst, "GET", "bridge/adapters");
    sysCache = {
      settings: a.ok && a.data && typeof a.data === "object" ? a.data : {},
      adapters: b.ok && Array.isArray(b.data?.adapters) ? b.data.adapters : [],
    };
    setStore(sysCache);
    setDraft({});
  });
  const dirty = Object.keys(draft).length > 0;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
      <div style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 8 }}>
        <span style={{ fontSize: 13, fontWeight: 700 }}>{t("Global settings (/settings)")}</span>
        <button style={{ ...btnStyle, marginLeft: "auto", ...(dirty ? { background: "rgba(99,102,241,0.14)", color: "var(--accent, #4f46e5)", border: "1px solid rgba(99,102,241,0.35)" } : {}) }}
          disabled={!dirty || tab.loading}
          onClick={async () => {
            const r = await mgmt(instance, "PATCH", "settings", draft);
            if (r.ok) { tab.setMsg(t("Settings saved")); setDraft({}); void tab.reload(); } else tab.setErr(r.error || `HTTP ${r.status}`);
          }}>{t("Save changes") + (dirty ? ` (${Object.keys(draft).length})` : "")}</button>
        <button style={btnStyle} onClick={() => void tab.reload()}>{t("Refresh")}</button>
      </div>
      <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 6 }}>
        {SETTING_LABELS.map(([key, label]) => {
          const cur = draft[key] !== undefined ? draft[key] : store.settings[key];
          return (
            <div key={key} style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span style={{ fontSize: 12, color: "var(--text-muted, #6b7280)", flex: "0 0 240px" }}>{t(label)}</span>
              {typeof cur === "boolean" || store.settings[key] === undefined || typeof store.settings[key] === "boolean" ? (
                <select
                  value={String(cur === true || cur === "true")}
                  onChange={(e) => setDraft({ ...draft, [key]: e.target.value === "true" })}
                  style={{ ...inp, flex: "0 0 160px", cursor: "pointer" }}>
                  <option value="true">true</option>
                  <option value="false">false</option>
                </select>
              ) : (
                <input
                  value={String(cur ?? "")}
                  onChange={(e) => {
                    const v = e.target.value;
                    const num = Number(v);
                    setDraft({ ...draft, [key]: v !== "" && Number.isFinite(num) && typeof store.settings[key] === "number" ? num : v });
                  }}
                  style={{ ...inp, flex: "0 0 220px" }} />
              )}
            </div>
          );
        })}
      </div>
      <div style={sectionTitle}>{t("Bridge adapters (/bridge/adapters)")}</div>
      {store.adapters.map((a, i) => (
        <div key={i} style={{ ...cardStyle, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ fontSize: 12.5, fontWeight: 700 }}>{a.platform}</span>
          <span style={chip("rgba(99,102,241,0.12)", "var(--accent, #6366f1)")}>{a.project}</span>
          {(a.capabilities || []).map((c) => <span key={c} style={chip("rgba(34,197,94,0.12)", "#16a34a")}>{c}</span>)}
          <span style={{ ...hintBox, marginLeft: "auto" }}>{a.connected_at || ""}</span>
        </div>
      ))}
      {store.adapters.length === 0 && <div style={{ ...cardStyle, ...hintBox }}>{t("(no bridge adapters connected)")}</div>}
      {tab.err && <div style={noteStyle(false)}>{t("Failed: ") + tab.err}</div>}
      {tab.msg && <div style={noteStyle(true)}>{tab.msg}</div>}
    </div>
  );
}

// ================= ProjectDetailPanel (P2: project detail editor — PATCH settings / heartbeat / workspaces / models) =================
type ProjDetail = Record<string, any>;
type HeartbeatStatus = { enabled: boolean; paused: boolean; interval_mins: number; last_run?: string; last_error?: string };
type WorkspaceBinding = { channel_key: string; channel_name?: string; workspace: string };

export function ProjectDetailPanel({ instance, project, onClose, onAddBot }: { instance: string; project: string; onClose?: () => void; onAddBot?: (project: string) => void }) {
  // tabs mirror the original admin's project detail: overview / settings /
  // heartbeat / workspaces — with the danger zone pinned at the bottom.
  type DetailTab = "overview" | "bots" | "settings" | "hb" | "ws";
  type PlatConfig = { type?: string; options?: Record<string, any>; allow_from?: string };
  const [tab, setTab] = useState<DetailTab>("overview");
  const [detail, setDetail] = useState<ProjDetail | null>(null);
  const [draft, setDraft] = useState<Record<string, any>>({});
  const [draftAllow, setDraftAllow] = useState<Record<string, string>>({});
  const [editBot, setEditBot] = useState<string | null>(null); // platform type being edited
  const [botDraft, setBotDraft] = useState<Record<string, string>>({});
  const [hb, setHb] = useState<HeartbeatStatus | null>(null);
  const [wsBindings, setWsBindings] = useState<WorkspaceBinding[]>([]);
  const [wsBase, setWsBase] = useState<{ base_dir?: string } | null>(null);
  const [models, setModels] = useState<{ models: string[]; current: string } | null>(null);
  const [newBind, setNewBind] = useState<{ channel_key: string; workspace: string }>({ channel_key: "", workspace: "" });
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);

  const reload = useCallback(async () => {
    setErr(null);
    const g = (path: string) => mgmt(instance, "GET", path).then((r) => (r.ok ? (r.data && r.data.data ? r.data.data : r.data) : null)).catch(() => null);
    const [d, h, w, m] = await Promise.all([
      g(`projects/${encodeURIComponent(project)}`),
      g(`projects/${encodeURIComponent(project)}/heartbeat`),
      g(`projects/${encodeURIComponent(project)}/workspaces`),
      g(`projects/${encodeURIComponent(project)}/models`),
    ]);
    setDetail(d || {});
    setDraft({});
    setDraftAllow({});
    setHb(h);
    setWsBindings(Array.isArray(w?.bindings) ? w.bindings : []);
    setWsBase(w || null);
    setModels(m && (m.models || m.current !== undefined) ? { models: m.models || [], current: m.current || "" } : null);
  }, [instance, project]);
  useEffect(() => { void reload(); }, [reload]);

  const call = async (path: string, method: string, body?: unknown, okMsg?: string) => {
    setBusy(true); setErr(null); setMsg(null);
    const r = await mgmt(instance, method, path, body);
    setBusy(false);
    if (r.ok) { setMsg(okMsg || "OK"); void reload(); } else setErr(r.error || `${path}: HTTP ${r.status}`);
    return r.ok;
  };
  // botCall: POST one of the aiti-channels-native endpoints (bot-platform-*) —
  // these are NOT cc-connect mgmt paths, so they must bypass the mgmt proxy.
  const botCall = async (action: string, body?: any) => {
    setBusy(true); setErr(null); setMsg(null);
    try {
      const r = await fetch(API(`/api/extensions/aiti-channels/${action}?instance=${encodeURIComponent(instance)}`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body || {}) });
      const d = await r.json();
      if (!d.ok) setErr(d.error || `${action} failed`);
      else setMsg(d.note || d.data?.message || "OK");
      return d;
    } catch (e: any) { setErr(e.message); return { ok: false }; }
  };
  const dirty = Object.keys(draft).length > 0 || Object.keys(draftAllow).length > 0;

  const saveSettings = async () => {
    // disabled_commands: the mgmt PATCH expects an array — split the comma input
    const body: Record<string, any> = { ...draft };
    if (typeof body.disabled_commands === "string") {
      body.disabled_commands = body.disabled_commands.split(",").map((x: string) => x.trim()).filter(Boolean);
    }
    if (Object.keys(draftAllow).length) body.platform_allow_from = { ...draftAllow };
    if (await call(`projects/${encodeURIComponent(project)}`, "PATCH", body, t("Settings saved"))) { setDraft({}); setDraftAllow({}); }
  };

  // label above the input: a fixed 200px label column squeezed the input to
  // nothing inside the phone-width panel
  const F = (key: string, label: string, ph?: string) => (
    <div style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
      <span style={{ fontSize: 10, color: "var(--text-muted, #6b7280)" }}>{label}</span>
      <input value={String(draft[key] !== undefined ? draft[key] : (detailVal(key) ?? ""))} placeholder={ph || ""}
        onChange={(e) => setDraft({ ...draft, [key]: e.target.value })} style={{ ...inp, width: "100%", minWidth: 0, boxSizing: "border-box" }} />
    </div>
  );
  const FB = (key: string, label: string) => {
    const cur = draft[key] !== undefined ? draft[key] : detailVal(key);
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        <span style={{ fontSize: 11, color: "var(--text-muted, #6b7280)", flex: 1, minWidth: 0 }}>{label}</span>
        <select value={String(cur === true || cur === "true")} onChange={(e) => setDraft({ ...draft, [key]: e.target.value === "true" })}
          style={{ ...inp, flex: "0 0 auto", width: 92, cursor: "pointer" }}>
          <option value="true">true</option><option value="false">false</option>
        </select>
      </div>
    );
  };

  // detail field access: settings is nested; work_dir/agent_mode are top-level
  const detailVal = (key: string): any => {
    if (draft[key] !== undefined) return draft[key];
    if (key === "language" || key === "admin_from" || key === "disabled_commands") return detail?.settings?.[key] ?? "";
    return detail?.[key] ?? "";
  };

  const platforms: Array<{ type: string; connected?: boolean; degraded?: boolean; degraded_reason?: string }> =
    Array.isArray(detail?.platforms) ? detail.platforms : [];
  const platformTypes = platforms.map((p) => p.type);
  const sessionsCount = detail?.sessions_count ?? "-";
  const activeKeys: string[] = Array.isArray(detail?.active_session_keys) ? detail.active_session_keys : [];

  const tabBtn = (key: DetailTab, label: string) => (
    <button type="button" onClick={() => setTab(key)}
      style={{ padding: "7px 12px", borderRadius: 8, border: "1px solid " + (tab === key ? "rgba(99,102,241,0.4)" : "var(--border)"), background: tab === key ? "rgba(99,102,241,0.14)" : "none", color: tab === key ? "var(--accent, #4f46e5)" : "inherit", fontSize: 12, cursor: "pointer", whiteSpace: "nowrap", flexShrink: 0 }}>
      {label}
    </button>
  );

  return (
    <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 10, borderColor: "rgba(99,102,241,0.35)" }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 8, minWidth: 0 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
          <span style={{ fontSize: 13, fontWeight: 700, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{`${t("Project detail")} · ${project}`}</span>
          {onClose && <button style={{ ...btnStyle, marginLeft: "auto", flexShrink: 0, fontSize: 11 }} onClick={onClose}>{t("Collapse")}</button>}
        </div>
        {/* tabs wrap as whole buttons (each keeps its label on one line) — all
            five stay discoverable on a phone instead of scrolling out of view */}
        <div style={{ display: "flex", gap: 6, rowGap: 6, flexWrap: "wrap", minWidth: 0 }}>
          {tabBtn("overview", t("概览"))}
          {tabBtn("bots", t("Bots"))}
          {tabBtn("settings", t("设置"))}
          {tabBtn("hb", t("Heartbeat"))}
          {tabBtn("ws", t("Workspaces"))}
        </div>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          <button style={{ ...btnStyle, ...(dirty ? { background: "rgba(99,102,241,0.14)", color: "var(--accent, #4f46e5)", border: "1px solid rgba(99,102,241,0.35)" } : {}) }}
            disabled={!dirty || busy}
            onClick={() => void saveSettings()}>
            {t("Save changes") + (dirty ? ` (${Object.keys(draft).length + Object.keys(draftAllow).length})` : "")}
          </button>
          <button style={btnStyle} onClick={() => void reload()}>{t("Refresh")}</button>
        </div>
      </div>

      {err && <div style={{ fontSize: 12, color: "#ea580c" }}>{err}</div>}
      {msg && <div style={{ fontSize: 12, color: "#16a34a" }}>{msg}</div>}

      {tab === "overview" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ fontSize: 12, fontWeight: 700 }}>{t("平台")}</div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              {platforms.length === 0 && <span style={hintBox}>{t("未配置平台")}</span>}
              {platforms.map((p) => (
                <span key={p.type} style={chip(p.connected && !p.degraded ? "rgba(34,197,94,0.15)" : "rgba(239,68,68,0.12)", p.connected && !p.degraded ? "#16a34a" : "#dc2626")}>
                  {`${p.type} ${p.connected && !p.degraded ? "✓" : "✗"}${p.degraded && p.degraded_reason ? " · " + p.degraded_reason : ""}`}
                </span>
              ))}
            </div>
          </div>
          <div style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ fontSize: 12, fontWeight: 700 }}>{t("Sessions")}</div>
            <div style={{ fontSize: 12, color: "var(--text-muted, #6b7280)" }}>{`${sessionsCount} ${t("Sessions").toLowerCase()}`}</div>
            {activeKeys.length > 0 && (
              <div style={{ display: "flex", gap: 4, flexWrap: "wrap" }}>
                {activeKeys.map((k) => <span key={k} style={chip("rgba(127,127,127,0.12)", "var(--text-muted, #6b7280)")}>{k}</span>)}
              </div>
            )}
          </div>
        </div>
      )}

      {tab === "bots" && (
        <ProjectBotsTab instance={instance} project={project} detail={detail} busy={busy}
          editBot={editBot} setEditBot={setEditBot} botDraft={botDraft} setBotDraft={setBotDraft}
          setErr={setErr} setMsg={setMsg} botCall={botCall}
          call={call} reload={reload} onAddBot={onAddBot} />)}
      {tab === "settings" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ fontSize: 12, fontWeight: 700 }}>{t("Agent")}</div>
            {F("work_dir", t("工作目录"))}
            {F("agent_type", t("Agent 类型"))}
            {F("mode", t("权限模式"))}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ fontSize: 12, fontWeight: 700 }}>{t("回复")}</div>
            {F("language", t("回复语言"), "en, zh, ja…")}
            {FB("reply_footer", t("回复脚注"))}
            {FB("inject_sender", t("注入发送者"))}
            {FB("show_context_indicator", t("显示上下文指示器"))}
            {FB("show_workdir_indicator", t("显示目录指示器"))}
          </div>
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div style={{ fontSize: 12, fontWeight: 700 }}>{t("管理")}</div>
            {F("admin_from", t("管理员身份"), "user1,user2 或 *")}
            {F("disabled_commands", t("禁用命令（逗号分隔）"), "restart, upgrade, cron")}
          </div>
          {detail?.workspace_mode !== undefined && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 700 }}>{t("Workspaces")}</div>
              {F("workspace_mode", t("工作区模式"))}
              {F("workspace_base_dir", t("工作区基目录"))}
            </div>
          )}
          {platformTypes.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={{ fontSize: 12, fontWeight: 700 }}>{t("平台访问控制（allow_from，空 = 不限）")}</div>
              {platformTypes.map((pt) => {
                const orig = ((detail?.platform_configs || []) as Array<{ type?: string; allow_from?: string }>).find((p) => p.type === pt)?.allow_from ?? "";
                const cur = draftAllow[pt] !== undefined ? draftAllow[pt] : orig;
                return (
                  <div key={pt} style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
                    <span style={{ fontSize: 10, color: "var(--text-muted, #6b7280)" }}>{`${pt} · ${t("白名单")}`}</span>
                    <input value={cur} placeholder="user1,user2（空 = 不限）"
                      onChange={(e) => setDraftAllow({ ...draftAllow, [pt]: e.target.value })} style={{ ...inp, width: "100%", minWidth: 0, boxSizing: "border-box" }} />
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {tab === "hb" && hb && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ fontSize: 12, fontWeight: 700 }}>{t("Heartbeat")}</div>
          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <span style={chip(hb.enabled ? "rgba(34,197,94,0.15)" : "rgba(127,127,127,0.14)", hb.enabled ? "#16a34a" : "var(--text-muted, #6b7280)")}>{hb.enabled ? t("Enabled") : t("Not configured")}</span>
            {hb.enabled && <span style={chip(hb.paused ? "rgba(245,158,11,0.16)" : "rgba(34,197,94,0.12)", hb.paused ? "#d97706" : "#16a34a")}>{hb.paused ? t("Paused") : t("running")}</span>}
            <span style={hintBox}>{`interval ${hb.interval_mins ?? "-"} min · last ${hb.last_run || "-"}`}</span>
            {hb.enabled && <>
              {!hb.paused
                ? <button style={btnStyle} onClick={() => void call(`projects/${encodeURIComponent(project)}/heartbeat/pause`, "POST", undefined, t("Paused"))}>{t("pause")}</button>
                : <button style={btnStyle} onClick={() => void call(`projects/${encodeURIComponent(project)}/heartbeat/resume`, "POST", undefined, t("Resumed"))}>{t("resume")}</button>}
              <button style={btnStyle} onClick={() => void call(`projects/${encodeURIComponent(project)}/heartbeat/run`, "POST", undefined, t("Triggered"))}>{t("run")}</button>
              <button style={btnStyle} onClick={() => {
                void uiPrompt({ title: t("Interval"), message: t("Heartbeat interval (min)"), value: String(hb.interval_mins || "") }).then((v) => {
                  if (v && Number(v) > 0) void call(`projects/${encodeURIComponent(project)}/heartbeat/interval`, "POST", { minutes: Number(v) }, t("Interval updated"));
                });
              }}>{t("Interval")}</button>
            </>}
            {hb.last_error && <span style={{ fontSize: 11, color: "#ea580c" }}>{hb.last_error}</span>}
          </div>
        </div>
      )}

      {tab === "ws" && detail?.workspace_mode !== undefined && (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <div style={{ fontSize: 12, fontWeight: 700 }}>{t("Workspace bindings (/workspaces)")}</div>
          {wsBase?.base_dir && <div style={hintBox}>{`base_dir: ${wsBase.base_dir}`}</div>}
          {wsBindings.map((b) => (
            <div key={b.channel_key} style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 12 }}>{b.channel_name || b.channel_key}</span>
              <span style={chip("rgba(99,102,241,0.12)", "var(--accent, #6366f1)")}>{b.workspace}</span>
              <button style={{ ...btnStyle, marginLeft: "auto", color: "#dc2626" }}
                onClick={() => { void uiConfirm({ title: t("解绑"), message: `${t("Unbind")} ${b.channel_key}?`, confirmText: t("解绑"), cancelText: t("取消"), danger: true }).then((ok) => { if (ok) void call(`projects/${encodeURIComponent(project)}/workspaces/${encodeURIComponent(b.channel_key)}`, "DELETE", undefined, t("Unbound")); }); }}>{t("Unbind")}</button>
            </div>
          ))}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input placeholder="channel_key" value={newBind.channel_key} onChange={(e) => setNewBind({ ...newBind, channel_key: e.target.value })} style={{ ...inp, flex: "0 0 200px" }} />
            <input placeholder="workspace (directory path)" value={newBind.workspace} onChange={(e) => setNewBind({ ...newBind, workspace: e.target.value })} style={{ ...inp, flex: "0 0 260px" }} />
            <button style={btnStyle} disabled={!newBind.channel_key || !newBind.workspace}
              onClick={async () => { if (await call(`projects/${encodeURIComponent(project)}/workspaces`, "POST", newBind, t("Bound"))) setNewBind({ channel_key: "", workspace: "" }); }}>{t("Bind")}</button>
          </div>
        </div>
      )}
      {tab === "ws" && detail?.workspace_mode === undefined && (
        <div style={{ ...cardStyle, color: "var(--text-muted, #6b7280)", fontSize: 12 }}>{t("此项目未启用多工作区模式")}</div>
      )}

      {/* danger */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, borderTop: "1px solid rgba(239,68,68,0.3)", paddingTop: 8 }}>
        <span style={{ fontSize: 12, color: "#dc2626", fontWeight: 700 }}>{t("Danger zone")}</span>
        <span style={hintBox}>{t("Delete the project (all platforms and session mappings)")}</span>
        <button style={{ ...btnStyle, color: "#dc2626", borderColor: "rgba(239,68,68,0.4)" }} disabled={busy}
          onClick={() => { void uiConfirm({ title: t("删除"), message: `${t("Confirm project deletion")} ${project}?`, confirmText: t("删除"), cancelText: t("取消"), danger: true }).then((ok) => { if (ok) void call(`projects/${encodeURIComponent(project)}`, "DELETE", undefined, t("Deleted (applies after instance restart)")); }); }}>
          <Ic size={13} paths={ICON.trash} /> {t("Delete project")}
        </button>
      </div>
    </div>
  );
}

// ================= ProjectBotsTab (bots tab content — extracted so the JSX
// nesting stays simple; esbuild's parser chokes on the deeply nested inline
// map + as-cast combination this used to inline) =================
export function ProjectBotsTab({ instance, project, detail, busy, editBot, setEditBot, botDraft, setBotDraft, setErr, setMsg, botCall, reload, onAddBot }: {
  instance: string;
  project: string;
  detail: Record<string, any> | null;
  busy: boolean;
  editBot: string | null;
  setEditBot: (v: string | null) => void;
  botDraft: Record<string, string>;
  setBotDraft: (v: Record<string, string>) => void;
  setErr: (v: string | null) => void;
  setMsg: (v: string | null) => void;
  botCall: (action: string, body?: any) => Promise<any>;
  reload: () => Promise<void>;
  onAddBot?: (project: string) => void;
}) {
  const platforms: Array<{ type: string; connected?: boolean; degraded?: boolean; degraded_reason?: string }> =
    Array.isArray(detail?.platforms) ? detail.platforms : [];
  const platConfigs = Array.isArray(detail?.platform_configs) ? detail.platform_configs : [];
  const editing = editBot !== null;
  const editFields = editing ? (platformSchema(editBot)?.fields || []) : [];

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ fontSize: 12, fontWeight: 700 }}>{t("Bots（平台绑定）")}</div>
      {platforms.length === 0 && <div style={{ ...cardStyle, color: "var(--text-muted, #6b7280)", fontSize: 12 }}>{t("此项目还没有 Bot")}</div>}
      {platforms.map((p) => {
        const cfgP: any = (platConfigs as any[]).find((x: any) => x.type === p.type);
        const isEdit = editing && editBot === p.type;
        const editFields = isEdit ? (platformSchema(p.type)?.fields || []) : [];
        return (
          <div key={p.type} style={{ ...cardStyle, display: "flex", flexDirection: "column", gap: 6, minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "center", gap: 6, rowGap: 6, flexWrap: "wrap", minWidth: 0 }}>
              <span style={chip(p.connected && !p.degraded ? "rgba(34,197,94,0.15)" : "rgba(239,68,68,0.12)", p.connected && !p.degraded ? "#16a34a" : "#dc2626")}>
                {`${p.type} ${p.connected && !p.degraded ? "✓" : "✗"}`}
              </span>
              <span style={{ fontSize: 11, color: "var(--text-muted, #6b7280)" }}>{cfgP?.allow_from ? `${t("白名单")}: ${cfgP.allow_from}` : t("白名单：不限")}</span>
              <button type="button" style={{ ...btnStyle, marginLeft: "auto", fontSize: 11 }}
                onClick={() => { if (editing) { setEditBot(null); return; } setEditBot(p.type); setBotDraft({});
                    void (async () => {
                      const r = await botCall("bot-platform-get", { project, type: p.type });
                      const opts = r && r.ok ? (r.options || {}) : {};
                      setBotDraft(Object.fromEntries(Object.entries(opts).map(([k, v]) => [k, String(v ?? "")])));
                    })(); }}>
                {editing && editBot === p.type ? t("收起") : t("Edit")}
              </button>
              <button type="button" style={{ ...btnStyle, color: "#dc2626", borderColor: "rgba(239,68,68,0.4)", fontSize: 11 }}
                onClick={() => { void uiConfirm({ title: t("删除"), message: `${t("移除 Bot")} ${p.type}？`, confirmText: t("删除"), cancelText: t("取消"), danger: true }).then((ok) => { if (!ok) return; void (async () => { const r = await fetch(API(`/api/extensions/aiti-channels/bot-platform-remove?instance=${encodeURIComponent(instance)}`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, type: p.type }) }).then((x) => x.json()).catch(() => null); if (r && r.ok) { void reload(); } else setErr((r && r.error) || "remove failed"); })(); }); }}>
                <Ic size={12} paths={ICON.trash} />
              </button>
            </div>
            {isEdit && (
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {editFields.map((f) => (
                  <div key={f.key} style={{ display: "flex", flexDirection: "column", gap: 3, minWidth: 0 }}>
                    <span style={{ fontSize: 10, color: "var(--text-muted, #6b7280)" }}>{`${f.label}${f.required ? " *" : ""}`}</span>
                    <input type={f.secret ? "password" : "text"} value={botDraft[f.key] ?? ""} placeholder={f.ph || ""}
                      onChange={(e) => setBotDraft({ ...botDraft, [f.key]: e.target.value })} style={{ ...inp, width: "100%", minWidth: 0, boxSizing: "border-box" }} />
                  </div>
                ))}
                <button type="button" style={{ ...btnStyle, background: "rgba(99,102,241,0.14)", color: "var(--accent, #4f46e5)", border: "1px solid rgba(99,102,241,0.35)", alignSelf: "flex-start" }}
                  disabled={busy}
                  onClick={async () => {
                    const missing = editFields.filter((f) => f.required && !(botDraft[f.key] || "").trim()).map((f) => f.label);
                    if (missing.length) { setErr(t("必填字段未填：") + missing.join(", ")); return; }
                    setErr(null);
                    const r = await fetch(API(`/api/extensions/aiti-channels/bot-platform-update?instance=${encodeURIComponent(instance)}`), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ project, type: editBot, options: botDraft }) }).then((x) => x.json()).catch(() => null);
                    if (r && r.ok) { void reload(); } else setErr((r && r.error) || "update failed");
                  }}>
                  {t("保存 Bot")}
                </button>
              </div>
            )}
          </div>
        );
      })}
      {onAddBot && (
        <button type="button" style={{ ...btnStyle, background: "rgba(99,102,241,0.14)", color: "var(--accent, #4f46e5)", border: "1px solid rgba(99,102,241,0.35)", alignSelf: "flex-start" }}
          onClick={() => onAddBot(project)}>
          {t("添加 Bot")}
        </button>
      )}
      {!onAddBot && <div style={{ fontSize: 11, color: "var(--text-muted, #6b7280)" }}>{t("添加新 Bot：关闭此面板，从项目列表上方的入口进入向导并选平台（本项目名自动带入）")}</div>}
    </div>
  );
}
