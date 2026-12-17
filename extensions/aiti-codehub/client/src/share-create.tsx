/**
 * Share → Create work item.
 *
 * The share dialog's sink (aiti-msg-share's `share-sink` topic) opens this
 * dialog with the shared text. One account + one project, then the create
 * form. When no account can create items, an empty state opens CodeHub
 * Settings so a store can be configured on the spot.
 */
import { useEffect, useMemo, useState, t } from "./host-shim";
import { closePanel, openFloat, useGate } from "../../../_shared/ext-float-dock";
import { createWorkItem, listScopes, type ConfigPayload, type ProviderInfo, type Scope } from "./api";
import { loadConfig } from "./store";
import { SETTINGS_KEY, SHARE_CREATE_KEY } from "./keys";
import { Btn, FloatShell, Input, S, Select, Spinner, toast } from "./ui";

export type ShareCreateResult = { ok: boolean; message?: string };

type Pending = { payload: Record<string, any>; resolve: (result: ShareCreateResult) => void };

let pending: Pending | null = null;
const listeners = new Set<() => void>();

function notify(): void {
  for (const listener of listeners) {
    try {
      listener();
    } catch {
      /* ignore */
    }
  }
}

/** Opens the dialog and resolves when it creates an item or closes. */
export function openShareCreate(payload: Record<string, any>): Promise<ShareCreateResult> {
  return new Promise((resolve) => {
    pending?.resolve({ ok: false, message: t("ch.share.cancelled") });
    pending = { payload, resolve };
    notify();
    openFloat(SHARE_CREATE_KEY);
  });
}

function finish(result: ShareCreateResult): void {
  const current = pending;
  pending = null;
  notify();
  current?.resolve(result);
  closePanel(SHARE_CREATE_KEY);
}

/** First meaningful line as a title, without Markdown decoration. */
function deriveTitle(text: string): string {
  const line = String(text || "")
    .split(/\r?\n/)
    .map((row) => row.replace(/^[#>\s*-]+/, "").trim())
    .find((row) => row.length > 0);
  if (!line) return "";
  return line.length > 80 ? `${line.slice(0, 79)}…` : line;
}

function splitList(value: string): string[] {
  return value.split(/[,，]/).map((part) => part.trim()).filter(Boolean);
}

export function ShareCreateFace() {
  const gate = useGate(SHARE_CREATE_KEY, "float");
  const [, force] = useState(0);
  useEffect(() => {
    const listener = () => force((n) => n + 1);
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  }, []);
  if (!gate || !pending) return null;
  return (
    <FloatShell title={t("ch.share.create")} floatKey={SHARE_CREATE_KEY} width={720} height={600} onClose={() => finish({ ok: false, message: t("ch.share.cancelled") })}>
      <CreateForm payload={pending.payload} onDone={finish} />
    </FloatShell>
  );
}

function CreateForm(p: { payload: Record<string, any>; onDone: (result: ShareCreateResult) => void }) {
  const text = String(p.payload?.text || "");
  const [config, setConfig] = useState<ConfigPayload | null>(null);
  const [providerId, setProviderId] = useState("");
  const [scopes, setScopes] = useState<any[]>([]);
  const [scopeId, setScopeId] = useState("");
  const [title, setTitle] = useState(() => deriveTitle(text));
  const [description, setDescription] = useState(text);
  const [status, setStatus] = useState("");
  const [priority, setPriority] = useState("");
  const [labels, setLabels] = useState(() => (Array.isArray(p.payload?.tags) ? p.payload.tags.join(", ") : ""));
  const [loading, setLoading] = useState(true);
  const [scopesLoading, setScopesLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const creatable = useMemo<ProviderInfo[]>(
    () => (config?.instances ?? config?.providers ?? []).filter((row) => (row.capabilities as any)?.workItems?.create === true),
    [config]
  );
  const provider = creatable.find((row) => row.id === providerId);
  const scopeKind: "project" | "repo" = (provider?.capabilities as any)?.workItems?.scope === "project" ? "project" : "repo";

  useEffect(() => {
    let alive = true;
    void loadConfig()
      .then((next) => {
        if (!alive) return;
        setConfig(next);
        const rows = (next?.instances ?? next?.providers ?? []).filter((row) => (row.capabilities as any)?.workItems?.create === true);
        if (rows[0]) setProviderId(String(rows[0].id));
      })
      .catch((e) => {
        if (alive) setError(String((e as Error)?.message || e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!providerId) return;
    let alive = true;
    setScopesLoading(true);
    setScopes([]);
    setScopeId("");
    void listScopes(providerId, 1, 100)
      .then((page) => {
        if (!alive) return;
        const items = page.items || [];
        setScopes(items);
        if (items[0]) setScopeId(String(items[0].id));
      })
      .catch((e) => {
        if (alive) setError(String((e as Error)?.message || e));
      })
      .finally(() => {
        if (alive) setScopesLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [providerId]);

  function openSettings(): void {
    openFloat(SETTINGS_KEY);
    p.onDone({ ok: false, message: t("ch.share.cancelled") });
  }

  async function submit(): Promise<void> {
    const scope = scopes.find((row) => String(row.id) === scopeId);
    if (!provider || !scope) return;
    const target: Scope = { kind: scopeKind, id: String(scope.id), label: String(scope.name || scope.path || scope.id) };
    setBusy(true);
    setError(null);
    try {
      const result = await createWorkItem(provider.id, target, {
        title: title.trim(),
        ...(description.trim() ? { description: description.trim() } : {}),
        ...(status.trim() ? { status: status.trim() } : {}),
        ...(priority.trim() ? { priority: priority.trim() } : {}),
        ...(splitList(labels).length ? { labels: splitList(labels) } : {}),
      });
      const key = (result as any)?.item?.key || (result as any)?.item?.id || "";
      toast(t("ch.share.created", { key }));
      p.onDone({ ok: true, message: t("ch.share.created", { key }) });
    } catch (e) {
      setError(String((e as Error)?.message || e));
    } finally {
      setBusy(false);
    }
  }

  if (loading) return <div style={{ padding: 20 }}><Spinner /></div>;

  if (!creatable.length) {
    return (
      <div style={{ padding: 8 }}>
        <div style={{ ...S.sectionTitle, fontSize: 14 }}>{t("ch.share.noProvider")}</div>
        <div style={{ ...S.dim, margin: "6px 0 14px" }}>{t("ch.share.noProviderHint")}</div>
        <Btn small primary onClick={openSettings}>{t("ch.share.openSettings")}</Btn>
      </div>
    );
  }

  const canSubmit = !!provider && !!scopeId && !!title.trim() && !busy;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <div style={{ flex: 1, minWidth: 180 }}>
          <label style={S.label}>{t("ch.share.provider")}</label>
          <Select
            value={providerId}
            onChange={(value) => setProviderId(value)}
            options={creatable.map((row) => ({ value: String(row.id), label: String(row.alias || row.label || row.id) }))}
          />
        </div>
        <div style={{ flex: 2, minWidth: 220 }}>
          <label style={S.label}>{t("ch.share.project")}</label>
          <Select
            value={scopeId}
            onChange={(value) => setScopeId(value)}
            options={scopes.map((row) => ({ value: String(row.id), label: String(row.name || row.path || row.id) }))}
            disabled={scopesLoading || scopes.length === 0}
          />
        </div>
      </div>
      {!scopesLoading && scopes.length === 0 ? (
        <div style={{ ...S.dim, display: "flex", alignItems: "center", gap: 8 }}>
          <span>{t("ch.share.noProject")}</span>
          <Btn small onClick={openSettings}>{t("ch.share.openSettings")}</Btn>
        </div>
      ) : null}

      <div>
        <label style={S.label}>{t("ch.wi.newTitle")}</label>
        <Input value={title} onChange={setTitle} placeholder={t("ch.wi.newTitle")} />
      </div>
      <div>
        <label style={S.label}>{t("ch.wi.newDesc")}</label>
        <textarea
          value={description}
          onChange={(e: any) => setDescription(e.target.value)}
          rows={7}
          style={{ ...(S.input as any), width: "100%", boxSizing: "border-box", resize: "vertical", fontFamily: "inherit" }}
        />
      </div>
      <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
        <div style={{ width: 150 }}>
          <label style={S.label}>{t("ch.wi.newStatus")}</label>
          <Input value={status} onChange={setStatus} placeholder={t("ch.wi.newStatus")} />
        </div>
        <div style={{ width: 130 }}>
          <label style={S.label}>{t("ch.wi.newPriority")}</label>
          <Input value={priority} onChange={setPriority} placeholder={t("ch.wi.newPriority")} />
        </div>
        <div style={{ flex: 1, minWidth: 160 }}>
          <label style={S.label}>{t("ch.wi.newLabels")}</label>
          <Input value={labels} onChange={setLabels} placeholder={t("ch.wi.newLabels")} />
        </div>
      </div>
      {error ? <div style={{ ...S.dim, color: "var(--danger, #e5484d)", whiteSpace: "pre-wrap" }}>{t("ch.share.failed", { error })}</div> : null}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
        <Btn small onClick={() => p.onDone({ ok: false, message: t("ch.share.cancelled") })}>{t("ch.common.cancel")}</Btn>
        <Btn small primary onClick={() => void submit()} disabled={!canSubmit}>{busy ? t("ch.common.loading") : t("ch.wi.create")}</Btn>
      </div>
    </div>
  );
}
