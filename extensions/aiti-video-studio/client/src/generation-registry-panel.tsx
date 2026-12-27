/**
 * generation-registry-panel — editor for the generation provider registry.
 *
 * Image/video generation models do not exist in pi's models.json yet, so Video
 * Studio keeps them in <configDir>/generation-providers.json. This panel edits
 * that file through `GET|POST /ai/providers`: providers with a base URL and a
 * credential *source* (secret-vault alias or env var name — never a literal
 * key), plus their models. Scene files reference the result by
 * `generation.model: "<provider>/<model-id>"`.
 *
 * Nothing here is scene state: the panel owns its own copy, loads on mount, and
 * writes the whole registry on save (the API replaces the file atomically).
 */
import { useEffect, useState } from "react";
import { apiUrl } from "./host-shim";
import { translateUiText } from "./ui-i18n";

const API = "/api/extensions/aiti-video-studio";

const ADAPTER_OPTIONS = ["mock", "openai", "zhipu", "pollinations", "cloudflare"] as const;
const KIND_OPTIONS = ["image", "video"] as const;

interface RegistryModel {
  id: string;
  kind: "image" | "video";
  adapter?: string;
  name?: string;
  size?: string;
}
interface RegistryProvider {
  baseUrl?: string;
  apiKeyVault?: string;
  apiKeyEnv?: string;
  accountId?: string;
  timeoutMs?: number;
  models?: RegistryModel[];
}
type Providers = Record<string, RegistryProvider>;

interface Status {
  path: string;
  exists: boolean;
  providers: number;
  models: number;
  skipped?: Array<{ ref: string; reason: string }>;
}

interface CredentialRow {
  provider: string;
  vaultAlias?: string;
  vaultPresent?: boolean;
  envName?: string;
  envPresent?: boolean;
  source: "vault" | "env" | "none";
  ready: boolean;
  notes: string[];
}

const input: Record<string, string | number> = {
  padding: "4px 7px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", fontSize: 12, minWidth: 0, width: "100%", boxSizing: "border-box",
};
const label: Record<string, string | number> = { display: "flex", flexDirection: "column", gap: 3, fontSize: 11, color: "var(--text-muted)", minWidth: 0 };
const row: Record<string, string | number> = { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" };
const btn: Record<string, string | number> = {
  padding: "4px 9px", borderRadius: 7, border: "1px solid var(--border)", background: "var(--bg)",
  color: "var(--text)", cursor: "pointer", fontSize: 11.5, lineHeight: 1.35,
};
const primaryBtn: Record<string, string | number> = { ...btn, border: "none", background: "var(--primary,#4f46e5)", color: "#fff" };
const muted: Record<string, string | number> = { color: "var(--text-muted)", fontSize: 10.5 };

/** Trim empty strings so a cleared field deletes the key instead of persisting "". */
function cleanProvider(p: RegistryProvider): RegistryProvider {
  const out: RegistryProvider = {};
  if (p.baseUrl?.trim()) out.baseUrl = p.baseUrl.trim();
  if (p.apiKeyVault?.trim()) out.apiKeyVault = p.apiKeyVault.trim().replace(/^vault:/i, "");
  if (p.apiKeyEnv?.trim()) out.apiKeyEnv = p.apiKeyEnv.trim();
  if (p.accountId?.trim()) out.accountId = p.accountId.trim();
  const timeout = Number(p.timeoutMs);
  if (Number.isFinite(timeout) && timeout >= 1000) out.timeoutMs = Math.round(timeout);
  out.models = (p.models || [])
    .filter((m) => m.id.trim())
    .map((m) => ({
      id: m.id.trim(),
      kind: m.kind,
      ...(m.adapter ? { adapter: m.adapter } : {}),
      ...(m.name?.trim() ? { name: m.name.trim() } : {}),
      ...(m.size?.trim() ? { size: m.size.trim() } : {}),
    }));
  return out;
}

export function GenerationRegistryPanel() {
  const [providers, setProviders] = useState<Providers>({});
  const [status, setStatus] = useState<Status | null>(null);
  const [models, setModels] = useState<Array<{ ref: string; kind: string; adapter: string; source?: string }>>([]);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [newProvider, setNewProvider] = useState("");
  const [open, setOpen] = useState(false);
  const [creds, setCreds] = useState<Record<string, CredentialRow>>({});
  const [vaultAliases, setVaultAliases] = useState<string[]>([]);
  const [testMsg, setTestMsg] = useState<Record<string, string>>({});

  const load = async () => {
    setBusy(true);
    try {
      const r = await fetch(apiUrl(`${API}/ai/providers`), { cache: "no-store" });
      const d = await r.json();
      if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      setProviders((d.registry?.providers || {}) as Providers);
      setStatus(d.status || null);
      setDirty(false);
      const m = await fetch(apiUrl(`${API}/ai/models`), { cache: "no-store" });
      const md = await m.json().catch(() => ({}));
      setModels(Array.isArray(md?.models) ? md.models.map((x: any) => ({ ref: x.ref, kind: x.kind, adapter: x.adapter, source: x.source })) : []);
      const c = await fetch(apiUrl(`${API}/ai/providers/check`), { cache: "no-store" });
      const cd = await c.json().catch(() => ({}));
      const rows: CredentialRow[] = Array.isArray(cd?.credentials) ? cd.credentials : [];
      setCreds(Object.fromEntries(rows.map((r) => [r.provider, r])));
      const va = await fetch(apiUrl(`${API}/ai/vault-aliases`), { cache: "no-store" });
      const vad = await va.json().catch(() => ({}));
      setVaultAliases(Array.isArray(vad?.aliases) ? vad.aliases.map((a: any) => a.alias) : []);
      setMsg("");
    } catch (e) {
      setMsg(String((e as Error)?.message || e));
    }
    setBusy(false);
  };

  useEffect(() => { if (open) void load(); }, [open]);

  const patch = (id: string, next: RegistryProvider) => {
    setProviders((prev) => ({ ...prev, [id]: next }));
    setDirty(true);
  };

  const save = async () => {
    setBusy(true);
    try {
      const payload: Providers = {};
      for (const [id, p] of Object.entries(providers)) {
        const key = id.trim();
        if (!key) continue;
        payload[key] = cleanProvider(p);
      }
      const r = await fetch(apiUrl(`${API}/ai/providers`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ providers: payload }),
      });
      const d = await r.json().catch(() => ({}));
      if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      setStatus(d.status || null);
      const warn = Array.isArray(d.warnings) && d.warnings.length ? ` · ${translateUiText("未就绪")}: ${d.warnings.join("; ")}` : "";
      setMsg(translateUiText("已保存") + (d.status ? ` · ${d.status.providers} provider / ${d.status.models} model` : "") + warn);
      setDirty(false);
      await load();
    } catch (e) {
      setMsg(`保存失败：${String((e as Error)?.message || e)}`);
    }
    setBusy(false);
  };

  /** One-shot generation to prove a provider works, without recording a video. */
  const testProvider = async (providerId: string) => {
    const model = models.find((m) => m.ref.startsWith(`${providerId}/`) && m.kind === "image");
    if (!model) { setTestMsg((prev) => ({ ...prev, [providerId]: "没有 image 模型可试" })); return; }
    setTestMsg((prev) => ({ ...prev, [providerId]: "测试中…" }));
    try {
      const r = await fetch(apiUrl(`${API}/ai/images/generations`), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: model.ref, prompt: "a red apple on a white table", n: 1 }),
      });
      const d = await r.json().catch(() => ({}));
      if (!d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      const first = d.data?.[0]?.b64_json || "";
      const kb = Math.round((first.length * 3) / 4 / 1024);
      setTestMsg((prev) => ({ ...prev, [providerId]: `ok · ${d.data?.length || 0} 张 · ${kb} KB` }));
    } catch (e) {
      setTestMsg((prev) => ({ ...prev, [providerId]: `失败：${String((e as Error)?.message || e)}` }));
    }
  };

  return (
    <div style={{ border: "1px solid var(--border)", borderRadius: 10, padding: 10, display: "flex", flexDirection: "column", gap: 8 }} data-vs-genreg="1">
      <div style={row}>
        <strong style={{ fontSize: 12 }}>Generation models</strong>
        <span style={muted}>
          {status ? `${status.providers} provider / ${status.models} model` : "—"}
          {status && !status.exists ? " · " + translateUiText("文件尚未创建") : ""}
        </span>
        <div style={{ flex: 1 }} />
        <button type="button" style={btn} disabled={busy} onClick={() => setOpen((v) => !v)}>
          {open ? translateUiText("收起") : translateUiText("编辑")}
        </button>
        {open && <button type="button" style={btn} disabled={busy} onClick={() => void load()}>{translateUiText("重新读取")}</button>}
        {open && <button type="button" style={primaryBtn} disabled={busy || !dirty} onClick={() => void save()}>{busy ? "…" : translateUiText("保存")}</button>}
      </div>
      <div style={muted}>
        {translateUiText("scene 用 generation.model 引用，如")} <code>zhipu/cogview-3-flash</code>；{translateUiText("key 只填 vault 别名或环境变量名")}
      </div>
      {status && <div style={{ ...muted, wordBreak: "break-all" }}>{status.path}</div>}
      {msg && <div style={{ fontSize: 10.5, color: /失败|error/i.test(msg) ? "#dc2626" : "#16a34a" }}>{msg}</div>}
      {open && (status?.skipped?.length ?? 0) > 0 && (
        <div style={{ fontSize: 10.5, color: "#d97706", display: "flex", flexDirection: "column", gap: 2 }}>
          {status!.skipped!.map((x) => (
            <span key={x.ref}>{translateUiText("未生效")}: <code>{x.ref}</code> — {x.reason}</span>
          ))}
        </div>
      )}

      {!open && models.length > 0 && (() => {
        // The list also carries host (pi) image models, which can number in the
        // hundreds; summarise those instead of dumping every ref.
        const registryRows = models.filter((m) => m.source !== "core");
        const hostCount = models.length - registryRows.length;
        const shown = registryRows.slice(0, 6).map((m) => `${m.ref} (${m.kind})`).join(" · ");
        return (
          <div style={{ ...muted, lineHeight: 1.7 }} data-vs-genreg-summary="1">
            {shown}
            {registryRows.length > 6 ? ` · +${registryRows.length - 6}` : ""}
            {hostCount > 0
              ? `${registryRows.length ? " · " : ""}${translateUiText("另有宿主模型")} ${hostCount}${translateUiText(" 个（pi 内置，无需配置）")}`
              : ""}
          </div>
        );
      })()}

      {open && (
        <>
          {Object.entries(providers).map(([id, p]) => (
            <div key={id} style={{ border: "1px solid var(--border)", borderRadius: 8, padding: 8, display: "flex", flexDirection: "column", gap: 6 }}>
              <div style={row}>
                <strong style={{ fontSize: 11.5, fontFamily: "ui-monospace,monospace" }}>{id}</strong>
                {creds[id] && (
                  <span style={{ fontSize: 10.5, color: creds[id].ready ? "#16a34a" : "#d97706" }} data-vs-genreg-cred={creds[id].ready ? "ready" : "not-ready"}>
                    {creds[id].ready
                      ? `就绪 · ${creds[id].source === "none" ? translateUiText("无需凭据") : `${creds[id].source}:${creds[id].vaultAlias || creds[id].envName}`}`
                      : `未就绪 · ${creds[id].notes[0] || ""}`}
                  </span>
                )}
                <div style={{ flex: 1 }} />
                <button type="button" style={btn} disabled={busy} onClick={() => void testProvider(id)}>{translateUiText("试生成")}</button>
                <button type="button" style={{ ...btn, color: "#dc2626" }} disabled={busy}
                  onClick={() => { setProviders((prev) => { const next = { ...prev }; delete next[id]; return next; }); setDirty(true); }}>
                  {translateUiText("删除 provider")}
                </button>
              </div>
              {testMsg[id] && (
                <div style={{ fontSize: 10.5, color: /失败/.test(testMsg[id]) ? "#dc2626" : "#16a34a" }} data-vs-genreg-test={id}>{testMsg[id]}</div>
              )}
              <div style={{ display: "grid", gridTemplateColumns: "1.4fr 1fr 1fr", gap: 6 }}>
                <label style={label}>Base URL
                  <input style={input} placeholder="https://api.example.com/v1" value={p.baseUrl || ""}
                    onChange={(e) => patch(id, { ...p, baseUrl: e.target.value })} />
                </label>
                <label style={label}>{translateUiText("vault 别名")}
                  <input style={input} list="vs-vault-aliases" placeholder="zhipu-key" value={p.apiKeyVault || ""}
                    onChange={(e) => patch(id, { ...p, apiKeyVault: e.target.value })} />
                </label>
                <label style={label}>{translateUiText("环境变量名")}
                  <input style={input} placeholder="ZHIPU_API_KEY" value={p.apiKeyEnv || ""}
                    onChange={(e) => patch(id, { ...p, apiKeyEnv: e.target.value })} />
                </label>
              </div>
              <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6 }}>
                <label style={label}>{translateUiText("账号 ID（cloudflare）")}
                  <input style={input} value={p.accountId || ""} onChange={(e) => patch(id, { ...p, accountId: e.target.value })} />
                </label>
                <label style={label}>Timeout ms
                  <input type="number" min={1000} style={input} value={Number(p.timeoutMs) || ""}
                    onChange={(e) => patch(id, { ...p, timeoutMs: Number(e.target.value) || undefined })} />
                </label>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                {(p.models || []).map((m, i) => (
                  <div key={i} style={{ display: "grid", gridTemplateColumns: "1.4fr 0.8fr 1fr auto", gap: 5, alignItems: "end" }}>
                    <label style={label}>id
                      <input style={input} placeholder="cogview-3-flash" value={m.id}
                        onChange={(e) => { const list = [...(p.models || [])]; list[i] = { ...m, id: e.target.value }; patch(id, { ...p, models: list }); }} />
                    </label>
                    <label style={label}>kind
                      <select style={input} value={m.kind}
                        onChange={(e) => { const list = [...(p.models || [])]; list[i] = { ...m, kind: e.target.value as "image" | "video" }; patch(id, { ...p, models: list }); }}>
                        {KIND_OPTIONS.map((k) => <option key={k} value={k}>{k}</option>)}
                      </select>
                    </label>
                    <label style={label}>adapter
                      <select style={input} value={m.adapter || id}
                        onChange={(e) => { const list = [...(p.models || [])]; const v = e.target.value; list[i] = { ...m, ...(v === id ? { adapter: undefined } : { adapter: v }) }; patch(id, { ...p, models: list }); }}>
                        {ADAPTER_OPTIONS.map((a) => <option key={a} value={a}>{a}</option>)}
                      </select>
                    </label>
                    <button type="button" style={{ ...btn, color: "#dc2626" }} disabled={busy}
                      onClick={() => { const list = [...(p.models || [])]; list.splice(i, 1); patch(id, { ...p, models: list }); }}>✕</button>
                  </div>
                ))}
                <div>
                  <button type="button" style={btn} disabled={busy}
                    onClick={() => patch(id, { ...p, models: [...(p.models || []), { id: "", kind: "image" }] })}>
                    ＋ {translateUiText("添加模型")}
                  </button>
                </div>
              </div>
            </div>
          ))}
          <datalist id="vs-vault-aliases">
            {vaultAliases.map((a) => <option key={a} value={a} />)}
          </datalist>
          <div style={row}>
            <input style={{ ...input, flex: 1, minWidth: 120 }} placeholder={translateUiText("新 provider id（如 zhipu）")} value={newProvider}
              onChange={(e) => setNewProvider(e.target.value)} />
            <button type="button" style={btn} disabled={busy || !newProvider.trim()}
              onClick={() => {
                const id = newProvider.trim().replace(/[^A-Za-z0-9._-]/g, "-");
                if (!id) return;
                setProviders((prev) => ({ ...prev, [id]: { models: [{ id: "", kind: "image" }] } }));
                setNewProvider("");
                setDirty(true);
              }}>
              ＋ {translateUiText("添加 provider")}
            </button>
          </div>
        </>
      )}
    </div>
  );
}
