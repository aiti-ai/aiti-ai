/**
 * Share → Create work item.
 *
 * The share dialog's sink (aiti-msg-share's `share-sink` topic) opens this
 * dialog with the shared text. One account + one project, then the create
 * form the platform itself describes (required fields, status/priority
 * candidates) via `GET /workitems/create-fields`. When no account can create
 * items, an empty state opens CodeHub Settings so a store can be configured.
 */
import { useEffect, useMemo, useState, t } from "./host-shim";
import { closePanel, openFloat, useGate } from "../../../_shared/ext-float-dock";
import {
  createWorkItem,
  getCreateFields,
  listScopes,
  type ConfigPayload,
  type ProviderInfo,
  type Scope,
  type WorkItemFieldSpec,
} from "./api";
import { loadConfig } from "./store";
import { openWorkItem } from "./detail";
import { SETTINGS_KEY, SHARE_CREATE_KEY } from "./keys";
import { Btn, FloatShell, Input, S, Select, Spinner, toast } from "./ui";

export type ShareCreateResult = {
  ok: boolean;
  message?: string;
  /** A follow-up the share dialog can offer next to the result ("view"). */
  action?: { label: string; run: () => void };
};

type Pending = { payload: Record<string, any>; resolve: (result: ShareCreateResult) => void };

/** Platforms that do not describe their form still get the two fields every create needs. */
const DEFAULT_FIELDS: WorkItemFieldSpec[] = [
  { key: "title", label: "Title", kind: "text", required: true },
  { key: "description", label: "Description", kind: "textarea" },
];
type FieldValue = string | string[];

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

function splitList(value: FieldValue | undefined): string[] {
  if (Array.isArray(value)) return value;
  return String(value || "").split(/[,，]/).map((part) => part.trim()).filter(Boolean);
}

function splitLines(value: FieldValue | undefined): string[] {
  if (Array.isArray(value)) return value;
  return String(value || "").split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
}

function isEmpty(value: FieldValue | undefined): boolean {
  return Array.isArray(value) ? value.length === 0 : !String(value ?? "").trim();
}

/** Field captions are ours; the platform's own label is the fallback. */
function fieldLabel(spec: WorkItemFieldSpec): string {
  const key = `ch.field.${spec.key}`;
  const translated = t(key);
  return translated === key ? spec.label : translated;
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
    <FloatShell
      title={t("ch.share.create")}
      floatKey={SHARE_CREATE_KEY}
      width={720}
      height={600}
      onClose={() => finish({ ok: false, message: t("ch.share.cancelled") })}
    >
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
  const [fields, setFields] = useState<WorkItemFieldSpec[]>([]);
  const [values, setValues] = useState<Record<string, FieldValue>>({});
  const [loading, setLoading] = useState(true);
  const [scopesLoading, setScopesLoading] = useState(false);
  const [fieldsLoading, setFieldsLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const creatable = useMemo<ProviderInfo[]>(
    () =>
      (config?.instances ?? config?.providers ?? []).filter(
        (row) => (row.capabilities as any)?.workItems?.create === true
      ),
    [config]
  );
  const provider = creatable.find((row) => row.id === providerId);
  const scopeKind: "project" | "repo" = (provider?.capabilities as any)?.workItems?.scope === "project" ? "project" : "repo";
  const scope: Scope | null = useMemo(() => {
    const row = scopes.find((candidate) => String(candidate.id) === scopeId);
    return row ? { kind: scopeKind, id: String(row.id), label: String(row.name || row.path || row.id) } : null;
  }, [scopes, scopeId, scopeKind]);

  useEffect(() => {
    let alive = true;
    void loadConfig()
      .then((next) => {
        if (!alive) return;
        setConfig(next);
        const rows = (next?.instances ?? next?.providers ?? []).filter(
          (row) => (row.capabilities as any)?.workItems?.create === true
        );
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
    setFields([]);
    setValues({});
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

  useEffect(() => {
    if (!providerId || !scope) return;
    let alive = true;
    setFieldsLoading(true);
    setFields([]);
    void getCreateFields(providerId, scope)
      .then((specs) => {
        if (!alive) return;
        const listed = specs.length ? specs : DEFAULT_FIELDS;
        setFields(listed);
        const seeded: Record<string, FieldValue> = {};
        for (const spec of listed) {
          // Shared text seeds the fields it has content for; the rest follow the platform default.
          if (spec.key === "title") seeded.title = deriveTitle(text);
          else if (spec.key === "description") seeded.description = text;
          else if (spec.key === "labels" && Array.isArray(p.payload?.tags)) seeded.labels = p.payload.tags.join(", ");
          else if (Array.isArray(spec.default)) seeded[spec.key] = [...spec.default];
          else seeded[spec.key] = String(spec.default ?? "");
        }
        setValues(seeded);
      })
      .catch((e) => {
        if (alive) setError(String((e as Error)?.message || e));
      })
      .finally(() => {
        if (alive) setFieldsLoading(false);
      });
    return () => {
      alive = false;
    };
  }, [providerId, scopeId]);

  function openSettings(): void {
    openFloat(SETTINGS_KEY);
    p.onDone({ ok: false, message: t("ch.share.cancelled") });
  }

  function setValue(key: string, value: FieldValue): void {
    setValues((current) => ({ ...current, [key]: value }));
  }

  const missing = fields.filter((spec) => spec.required && isEmpty(values[spec.key]));
  const canSubmit = !!provider && !!scope && fields.length > 0 && missing.length === 0 && !busy;

  async function submit(): Promise<void> {
    if (!provider || !scope) return;
    const read = (key: string): string => String(values[key] ?? "").trim();
    const readArray = (key: string): string[] => splitList(values[key]);
    const readLines = (key: string): string[] => splitLines(values[key]);
    const input = {
      title: read("title"),
      ...(read("description") ? { description: read("description") } : {}),
      ...(read("status") ? { status: read("status") } : {}),
      ...(read("type") ? { type: read("type") } : {}),
      ...(read("priority") ? { priority: read("priority") } : {}),
      ...(read("milestone") ? { milestone: read("milestone") } : {}),
      ...(readArray("assignees").length ? { assignees: readArray("assignees") } : {}),
      ...(readArray("labels").length ? { labels: readArray("labels") } : {}),
      ...(readLines("acceptanceCriteria").length ? { acceptanceCriteria: readLines("acceptanceCriteria") } : {}),
      ...(read("parentId") ? { parentId: read("parentId") } : {}),
      ...(readArray("dependencies").length ? { dependencies: readArray("dependencies") } : {}),
      fields: values,
    };
    setBusy(true);
    setError(null);
    try {
      const result = await createWorkItem(provider.id, scope, input);
      const item = (result as any)?.item;
      const key = item?.key || item?.id || "";
      const message = t("ch.share.created", { key });
      toast(message);
      p.onDone({
        ok: true,
        message,
        ...(item
          ? {
              action: {
                label: t("ch.share.open"),
                run: () =>
                  openWorkItem({
                    provider: provider.id,
                    scope,
                    item,
                    caps: {
                      comment: (provider.capabilities as any)?.workItems?.comment === true,
                      update: (provider.capabilities as any)?.workItems?.update === true,
                    },
                  }),
              },
            }
          : {}),
      });
    } catch (e) {
      setError(String((e as Error)?.message || e));
    } finally {
      setBusy(false);
    }
  }

  if (loading) {
    return (
      <div style={{ padding: 20 }}>
        <Spinner />
      </div>
    );
  }

  if (!creatable.length) {
    return (
      <div style={{ padding: 8 }}>
        <div style={{ ...S.sectionTitle, fontSize: 14 }}>{t("ch.share.noProvider")}</div>
        <div style={{ ...S.dim, margin: "6px 0 14px" }}>{t("ch.share.noProviderHint")}</div>
        <Btn small primary onClick={openSettings}>
          {t("ch.share.openSettings")}
        </Btn>
      </div>
    );
  }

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
          <Btn small onClick={openSettings}>
            {t("ch.share.openSettings")}
          </Btn>
        </div>
      ) : null}

      {fieldsLoading ? <Spinner /> : null}
      {fields.map((spec) => (
        <Field
          key={spec.key}
          spec={spec}
          value={values[spec.key]}
          onChange={(value) => setValue(spec.key, value)}
        />
      ))}

      {error ? (
        <div style={{ ...S.dim, color: "var(--danger, #e5484d)", whiteSpace: "pre-wrap" }}>
          {t("ch.share.failed", { error })}
        </div>
      ) : null}
      <div style={{ display: "flex", gap: 8, justifyContent: "flex-end" }}>
        {missing.length ? <span style={{ ...S.dim, alignSelf: "center" }}>{t("ch.share.required", { fields: missing.map(fieldLabel).join(", ") })}</span> : null}
        <Btn small onClick={() => p.onDone({ ok: false, message: t("ch.share.cancelled") })}>
          {t("ch.common.cancel")}
        </Btn>
        <Btn small primary onClick={() => void submit()} disabled={!canSubmit}>
          {busy ? t("ch.common.loading") : t("ch.wi.create")}
        </Btn>
      </div>
    </div>
  );
}

/** One platform-described field: text, select with its candidates, checkboxes or a date. */
function Field(p: { spec: WorkItemFieldSpec; value: FieldValue | undefined; onChange: (value: FieldValue) => void }) {
  const { spec } = p;
  const label = `${fieldLabel(spec)}${spec.required ? " *" : ""}`;
  const current = p.value ?? (spec.kind === "multiselect" ? [] : "");
  const inputStyle = { ...(S.input as any), width: "100%", boxSizing: "border-box" as const };
  if (spec.kind === "textarea") {
    return (
      <div>
        <label style={S.label}>{label}</label>
        <textarea
          value={String(current)}
          onChange={(e: any) => p.onChange(e.target.value)}
          placeholder={spec.placeholder}
          rows={4}
          style={{ ...inputStyle, resize: "vertical", fontFamily: "inherit" }}
        />
      </div>
    );
  }
  if (spec.kind === "select") {
    const options = spec.options || [];
    return (
      <div>
        <label style={S.label}>{label}</label>
        <Select
          value={String(current)}
          onChange={(value) => p.onChange(value)}
          options={[...(spec.required ? [] : [{ value: "", label: "—" }]), ...options]}
        />
      </div>
    );
  }
  if (spec.kind === "multiselect") {
    const chosen = Array.isArray(current) ? current : [];
    return (
      <div>
        <label style={S.label}>{label}</label>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
          {(spec.options || []).map((option) => {
            const on = chosen.includes(option.value);
            return (
              <label key={option.value} style={{ ...S.muted, display: "inline-flex", alignItems: "center", gap: 4, fontSize: 12, cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={on}
                  onChange={() => p.onChange(on ? chosen.filter((value) => value !== option.value) : [...chosen, option.value])}
                />
                {option.label}
              </label>
            );
          })}
        </div>
      </div>
    );
  }
  return (
    <div>
      <label style={S.label}>{label}</label>
      <Input
        type={spec.kind === "date" ? "date" : "text"}
        value={String(current)}
        onChange={(value) => p.onChange(value)}
        placeholder={spec.placeholder || (spec.kind === "user" ? "@name" : "")}
      />
    </div>
  );
}
