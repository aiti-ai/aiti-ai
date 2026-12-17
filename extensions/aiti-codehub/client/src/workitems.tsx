/**
 * Work items surface: provider → scope (project / repo) → filters → list.
 * Tabs: items · recent · settings.
 */
import { apiUrl, useEffect, useMemo, useRef, useState, t } from "./host-shim";
import {
  createWorkItem,
  fetchCounts,
  getState,
  getWorkItem,
  listScopes,
  listWorkItems,
  markSeen,
  toggleFavorite,
  type Page,
  type ProviderInfo,
  type Scope,
  type WorkItem,
} from "./api";
import { instanceTitle, readSelectedProvider, useProviders } from "./store";
import { readStoredScope, writeStoredScope, type StoredScope } from "./keys";
import { isBound, isBoundId, isPickMode, isPicked, isPickedId, openPickDetail, submitPick, usePickMode } from "./workitem-picker";
import { useSearchHistory } from "@aiti-ai/ext-shared/use-search-history";
import { SEARCH_HISTORY_CATEGORIES } from "@aiti-ai/ext-shared/search-history-categories";
import { SearchHistoryField, defaultSearchHistoryLabels } from "@aiti-ai/ext-shared/search-history-ui";
import { InstanceSelect } from "./instance-picker";
import { openWorkItem } from "./detail";
import { ScopeTreeSelect, type ScopeCount } from "./scope-tree";
import { SettingsPanel } from "./settings";
import { YUNXIAO_STATUS_KEY } from "../../ui-i18n";
import { Btn, Empty, ErrBox, friendlyError, fmtTime, Ic, ICONS, Input, Section, S, Spinner, StateBadge, Tabs, Tag, tf, toast, useLocaleTick, useNarrow } from "./ui";

type TabId = "items" | "recent" | "settings";

/* Provider descriptor copy (filters) is server data: translate by platform+key with
 * the server value as fallback. State/option values that the server matches with
 * CONTAINS stay as data on the wire — only the displayed label is localized. */
/** True when the (already normalized) error is the localized auth hint. */
function isAuthError(msg: string | null): boolean {
  return !!msg && msg === t("ch.err.authInvalid");
}

function filterLabel(_providerId: string, f: { key: string; label?: string }): string {
  return tf(`ch.prov.filter.${f.key}`, String(f.label || f.key));
}
function filterOptLabel(providerId: string, f: { key: string }, o: { value: string; label: string }): string {
  const platform = String(providerId.split("~")[0] || providerId);
  if (platform === "yunxiao" && f.key === "type") {
    return tf(`ch.prov.filteropt.type.${o.value}`, o.label);
  }
  if (platform === "yunxiao" && f.key === "status") {
    const suffix = YUNXIAO_STATUS_KEY[o.label];
    if (suffix) return tf(`ch.prov.filteropt.status.${suffix}`, o.label);
  }
  return o.label;
}

export function WorkItemsPanel() {
  useLocaleTick();
  const narrow = useNarrow();
  const picking = usePickMode();
  const { providers, groups, providerId, setProviderId, reload: reloadProviders, loading: providersLoading, error: providersError, authRev } = useProviders("workitems");
  const provider: ProviderInfo | undefined = providers.find((p) => p.id === providerId);

  const [tab, setTab] = useState<TabId>("items");
  const [scopeQuery, setScopeQuery] = useState("");
  const [scopes, setScopes] = useState<any[]>([]);
  const [scopesLoading, setScopesLoading] = useState(false);
  const [scopeId, setScopeId] = useState<string>(() => readStoredScope(readSelectedProvider())?.id || "");
  const [scopesErr, setScopesErr] = useState<string | null>(null);

  const [keyword, setKeyword] = useState("");
  const { history: searchHistory, remember: rememberSearch, remove: removeSearchHistory, clear: clearSearchHistory } = useSearchHistory({
    apiUrl,
    storageKey: "aiti-codehub:search-history",
    category: SEARCH_HISTORY_CATEGORIES.codehub,
    active: true,
  });
  const [selected, setSelected] = useState<Record<string, string[]>>({});
  const [assignee, setAssignee] = useState("");
  const [labels, setLabels] = useState("");
  const [exclude, setExclude] = useState<boolean>(true);
  const [filtersOpen, setFiltersOpen] = useState<boolean>(false);

  const [page, setPage] = useState(1);
  const [data, setData] = useState<Page<WorkItem> | null>(null);
  const [loading, setLoading] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const [recents, setRecents] = useState<any[]>([]);
  const [recentLoading, setRecentLoading] = useState(false);
  const [usageMap, setUsageMap] = useState<Record<string, any>>({});
  const [favProjects, setFavProjects] = useState<string[]>([]);
  const [countsMap, setCountsMap] = useState<Record<string, ScopeCount>>({});
  /* track the last scope we marked seen, so pagination/reload doesn't re-report */
  const seenForRef = useRef<string>("");

  const workItemsCap = (provider?.capabilities as any)?.workItems;
  const scopeKind: "project" | "repo" = workItemsCap?.scope === "project" ? "project" : "repo";
  const filters = (workItemsCap?.filters || []) as any[];
  const canCreate = !!workItemsCap?.create && !picking;

  /* create form (only providers that declare the capability) */
  const [creating, setCreating] = useState(false);
  const [createBusy, setCreateBusy] = useState(false);
  const [createErr, setCreateErr] = useState<string | null>(null);
  const [draft, setDraft] = useState({ title: "", description: "", status: "", priority: "", labels: "", assignees: "", ac: "" });

  async function submitCreate(): Promise<void> {
    if (!scope) return;
    const title = draft.title.trim();
    if (!title) return;
    setCreateBusy(true);
    setCreateErr(null);
    try {
      const split = (value: string): string[] => value.split(/[,，]/).map((s) => s.trim()).filter(Boolean);
      await createWorkItem(providerId, scope, {
        title,
        ...(draft.description.trim() ? { description: draft.description.trim() } : {}),
        ...(draft.status.trim() ? { status: draft.status.trim() } : {}),
        ...(draft.priority.trim() ? { priority: draft.priority.trim() } : {}),
        ...(split(draft.labels).length ? { labels: split(draft.labels) } : {}),
        ...(split(draft.assignees).length ? { assignees: split(draft.assignees) } : {}),
        ...(draft.ac.split(/\n/).map((s) => s.trim()).filter(Boolean).length
          ? { acceptanceCriteria: draft.ac.split(/\n/).map((s) => s.trim()).filter(Boolean) }
          : {}),
      });
      setDraft({ title: "", description: "", status: "", priority: "", labels: "", assignees: "", ac: "" });
      setCreating(false);
      await loadItems(1, false);
    } catch (e) {
      setCreateErr(friendlyError(e));
    } finally {
      setCreateBusy(false);
    }
  }

  /* scope list */
  useEffect(() => {
    if (!providerId) return;
    let alive = true;
    setScopesLoading(true);
    setScopesErr(null);
    setScopes([]);
    setData(null);
    void listScopes(providerId, 1, 100, scopeQuery || undefined)
      .then((p) => {
        if (!alive) return;
        const items = p.items || [];
        setScopes(items);
        const stored = readStoredScope(providerId);
        const found = stored ? items.find((x: any) => String(x.id) === String(stored.id)) : undefined;
        if (found) {
          setScopeId(String(found.id));
        } else if (stored) {
          /* remembered scope is beyond the fetched page (or removed): keep it
           * selected via the stored label instead of silently picking the first */
          setScopeId(String(stored.id));
        } else {
          setScopeId(items.length ? String(items[0].id) : "");
        }
      })
      .catch((e) => { if (alive) setScopesErr(friendlyError(e)); })
      .finally(() => { if (alive) setScopesLoading(false); });
    return () => { alive = false; };
  }, [providerId, scopeQuery, authRev]);

  const storedScope = useMemo(() => readStoredScope(providerId), [providerId]);
  const scope: Scope | null = useMemo(() => {
    const s = scopes.find((x) => String(x.id) === scopeId);
    if (s) return { kind: scopeKind, id: String(s.id), label: String(s.name || s.path || s.id) };
    if (storedScope && scopeId === String(storedScope.id)) {
      return { kind: storedScope.kind, id: String(storedScope.id), label: storedScope.label };
    }
    return null;
  }, [scopes, scopeId, scopeKind, storedScope]);

  useEffect(() => {
    if (!providerId || !scopeId) return;
    const s = scopes.find((x) => String(x.id) === scopeId);
    if (!s) return; /* synthetic (remembered-but-not-listed) selection: keep the stored record */
    writeStoredScope(providerId, { id: scopeId, label: String(s.name || s.path || s.id), kind: scopeKind });
  }, [providerId, scopeId, scopes, scopeKind]);

  /** Provider switch: clear per-provider transient state and pre-restore the
   * remembered scope immediately (the list effect re-runs via providerId). */
  function switchProviderSurface(v: string): void {
    if (v === providerId) return;
    setProviderId(v);
    setScopeQuery("");
    setCountsMap({});
    const st = readStoredScope(v);
    setScopeId(st?.id || "");
  }

  /* usage + project favorites */
  useEffect(() => {
    if (!providerId) return;
    void getState()
      .then((s) => {
        setUsageMap(s.usage || {});
        setFavProjects(s.favorites?.[providerId]?.projects || []);
      })
      .catch(() => { /* ignore */ });
  }, [providerId]);

  async function starProject(): Promise<void> {
    if (!scope || scope.kind !== "project") return;
    try {
      const r = await toggleFavorite(providerId, "projects", scope.id);
      setFavProjects((cur) => (r.active ? [...cur, scope.id] : cur.filter((x) => x !== scope.id)));
    } catch { /* ignore */ }
  }

  /* items */
  async function loadItems(nextPage = 1, append = false): Promise<void> {
    if (!provider || !scope) return;
    setLoading(true);
    setErr(null);
    try {
      const res = await listWorkItems({
        provider: provider.id,
        scope,
        keyword: keyword.trim() || undefined,
        types: selected.type,
        statuses: selected.status,
        states: selected.state,
        assignee: assignee.trim() || undefined,
        labels: labels ? labels.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
        excludeTerminal: exclude,
        page: nextPage,
        pageSize: undefined,
      });
      setPage(nextPage);
      setData((prev) => (append && prev ? { ...res, items: [...prev.items, ...res.items] } : res));
      void getState().then((st) => setUsageMap(st.usage || {})).catch(() => { /* ignore */ });
      /* first full load of a scope = "user looked at it": record + clear its badge */
      if (nextPage === 1 && !append) {
        const key = `${provider.id}:${scope.id}`;
        if (seenForRef.current !== key) {
          seenForRef.current = key;
          void markSeen(provider.id, scope).catch(() => { /* ignore */ });
          setCountsMap((prev) => {
            const cur = prev[scope.id];
            if (!cur) return prev;
            return { ...prev, [scope.id]: { ...cur, changed: 0, seenAt: Date.now() } };
          });
        }
      }
    } catch (e) {
      setErr(friendlyError(e));
    } finally {
      setLoading(false);
    }
  }

  /* batched badge counts, request-driven (each batch of the chain renders as it lands; no polling) */
  const countsChainRef = useRef(0);
  async function refreshCounts(refresh = false): Promise<void> {
    if (!provider) return;
    if (!provider.capabilities?.workItems) return;
    const list = scopes.map((s) => ({ kind: scopeKind, id: String(s.id), label: String(s.name || s.path || s.id) }));
    if (!list.length) return;
    const chain = ++countsChainRef.current;
    const BATCH = 20;
    for (let i = 0; i < list.length; i += BATCH) {
      if (chain !== countsChainRef.current) return; /* a newer refresh superseded this chain */
      try {
        const batch = await fetchCounts(provider.id, list.slice(i, i + BATCH), refresh);
        setCountsMap((prev) => {
          const next = { ...prev };
          for (const [id, c] of Object.entries(batch)) {
            /* a locally-newer seen mark wins: an in-flight batch computed against the old seen */
            const prevSeen = next[id]?.seenAt ?? 0;
            const batchSeen = c.seenAt ?? 0;
            if (prevSeen > batchSeen) continue;
            next[id] = c;
          }
          return next;
        });
      } catch { /* ignore batch failure; badges just stay empty */ }
    }
  }

  /* warm-up: start counting as soon as the panel has scopes (cache makes tree open instant later) */
  useEffect(() => {
    if (scopes.length) void refreshCounts();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [providerId, scopes.length]);

  useEffect(() => {
    if (tab !== "items") return;
    if (!scope) return;
    void loadItems(1, false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, provider?.id, scope?.id, scope?.kind, authRev]);

  /* recents */
  async function loadRecents(): Promise<void> {
    setRecentLoading(true);
    try {
      const s = await getState();
      setRecents(s.recents || []);
    } catch {
      setRecents([]);
    } finally {
      setRecentLoading(false);
    }
  }

  useEffect(() => {
    if (tab === "recent") void loadRecents();
  }, [tab]);

  function toggleMulti(key: string, value: string, single = false): void {
    setSelected((prev) => {
      const cur = prev[key] || [];
      const next = cur.includes(value)
        ? { ...prev, [key]: cur.filter((v) => v !== value) }
        : { ...prev, [key]: single ? [value] : [...cur, value] };
      /* filters take effect live: reload from page 1 with the new selection */
      void loadItemsWith(next, 1, false);
      return next;
    });
  }

  /** loadItems reads `selected` from closure state, which lags one render — pass the
   * fresh selection explicitly for live filter application. */
  function loadItemsWith(sel: Record<string, string[]>, nextPage = 1, append = false): Promise<void> {
    if (!provider || !scope) return Promise.resolve();
    setLoading(true);
    setErr(null);
    return listWorkItems({
      provider: provider.id,
      scope,
      keyword: keyword.trim() || undefined,
      types: sel.type,
      statuses: sel.status,
      states: sel.state,
      assignee: assignee.trim() || undefined,
      labels: labels ? labels.split(",").map((s) => s.trim()).filter(Boolean) : undefined,
      excludeTerminal: exclude,
      page: nextPage,
      pageSize: undefined,
    })
      .then((res) => {
        setPage(nextPage);
        setData((prev) => (append && prev ? { ...res, items: [...prev.items, ...res.items] } : res));
        void getState().then((st) => setUsageMap(st.usage || {})).catch(() => { /* ignore */ });
      })
      .catch((e) => setErr(friendlyError(e)))
      .finally(() => setLoading(false));
  }

  function openDetail(item: WorkItem): void {
    const tgt = {
      provider: providerId,
      scope: item.scope || scope!,
      item,
      caps: {
        comment: workItemsCap?.comment === true,
        update: workItemsCap?.update === true,
        archive: workItemsCap?.archive === true,
        delete: workItemsCap?.delete === true,
      },
    };
    if (isPickMode()) { openPickDetail(tgt); return; }
    openWorkItem(tgt);
  }

  /** Inline Select on a list row: complete the active pick with the listed item. */
  function pickRow(item: WorkItem): void {
    void submitPick(item, providerId);
  }

  /** Inline Select on a recent row: fetch the full item first (template needs
   * type/status), then complete the pick. */
  async function pickRecentRow(r: any): Promise<void> {
    if (!r?.scopeId) { toast(t("ch.wi.recentMissingScope")); return; }
    const rs = { kind: r.scopeKind === "repo" ? "repo" : "project", id: String(r.scopeId), label: String(r.sub || r.scopeId) } as Scope;
    const itemKind = r.itemKind === "pr" || r.itemKind === "discussion" ? r.itemKind : undefined;
    try {
      const full = await getWorkItem(String(r.provider), rs, String(r.id), itemKind);
      await submitPick(full.item, String(r.provider));
    } catch { /* keep the pick active; the row click opens the detail instead */ }
  }

  return (
    <div style={S.panel}>
      <div style={S.bar}>
        {providers.length > 1 ? (
          <InstanceSelect value={providerId} onChange={(v) => switchProviderSurface(v)} instances={providers} groups={groups} style={{ width: narrow ? "100%" : 160 }} />
        ) : providers.length === 1 ? (
          <span style={{ ...S.muted, whiteSpace: "nowrap" }} title={instanceTitle(providerId)}>{instanceTitle(providerId)}</span>
        ) : null}
        <ScopeTreeSelect
          value={scopeId}
          onChange={setScopeId}
          scopes={scopes}
          storedLabel={storedScope && scopeId === String(storedScope.id) ? storedScope.label : undefined}
          loading={scopesLoading}
          mine={provider?.status?.account?.username || ""}
          favorites={favProjects}
          providerId={providerId}
          counts={countsMap}
          onOpen={() => void refreshCounts()}
          style={{ flex: 1, minWidth: narrow ? 0 : 120 }}
        />
        {scope?.kind === "project" ? (
          <Btn small title={favProjects.includes(scope.id) ? t("ch.wi.favProjectRemove") : t("ch.wi.favProjectAdd")} onClick={() => void starProject()}>
            {favProjects.includes(scope.id) ? "★" : "☆"}
          </Btn>
        ) : null}
        <Btn small title={t("ch.wi.refreshScopes")} onClick={() => { setScopeQuery("");
          void listScopes(providerId, 1, 100).then((p) => setScopes(p.items || [])).catch((e) => setScopesErr(friendlyError(e)));
          if (scope) void loadItems(1, false);
          void refreshCounts(true);
        }}><Ic paths={ICONS.refresh} /></Btn>
        <Btn small title={t("ch.common.settings")} onClick={() => setTab("settings")}><Ic paths={ICONS.gear} /></Btn>
      </div>

      <div style={{ padding: "4px 10px 0" }}>
        <Tabs
          tabs={[{ id: "items", label: t("ch.wi.tabItems") }, { id: "recent", label: t("ch.wi.tabRecent") }, { id: "settings", label: t("ch.wi.tabSettings") }]}
          active={tab}
          onChange={(id) => setTab(id as TabId)}
        />
      </div>

      {providersError ? <div style={{ padding: "0 10px" }}><ErrBox text={providersError} onRetry={() => void reloadProviders()} /></div> : null}
      {/* auth failures repeat for scopes + list (same root cause) — show one line with a Setup action */}
      {scopesErr && !(isAuthError(scopesErr) && isAuthError(err)) ? <div style={{ padding: "0 10px" }}><ErrBox text={scopesErr} onRetry={() => setScopeQuery(scopeQuery ? scopeQuery + " " : "")} onSetup={isAuthError(scopesErr) ? () => setTab("settings") : undefined} /></div> : null}

      {tab === "items" ? (
        <>
          <div style={{ padding: "6px 10px 0", display: "flex", gap: 6, flexWrap: "wrap", alignItems: "center" }}>
            <div style={{ flex: 1, minWidth: 120 }}>
              <SearchHistoryField
                value={keyword}
                onChange={setKeyword}
                history={searchHistory}
                onRemember={rememberSearch}
                onRemove={removeSearchHistory}
                onClear={clearSearchHistory}
                labels={defaultSearchHistoryLabels()}
                placeholder={scopeKind === "project" ? t("ch.wi.keywordPhProject") : t("ch.wi.keywordPhRepo")}
                ariaLabel={scopeKind === "project" ? t("ch.wi.keywordPhProject") : t("ch.wi.keywordPhRepo")}
                inputStyle={{ ...S.input, paddingRight: 24 }}
                wrapperStyle={{ width: "100%" }}
                onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); void loadItems(1, false); } }}
                listMode="popup"
                dataAttr="data-search-history"
              />
            </div>
            <Btn small primary onClick={() => void loadItems(1, false)} disabled={loading}><Ic paths={ICONS.search} /> {t("ch.common.search")}</Btn>
            <Btn small onClick={() => { setKeyword(""); setSelected({}); setAssignee(""); setLabels(""); void loadItems(1, false); }} disabled={loading}>{t("ch.common.clear")}</Btn>
            {canCreate ? (
              <Btn small onClick={() => setCreating((v) => !v)} disabled={!scope || createBusy}>
                {creating ? t("ch.common.cancel") : `+ ${t("ch.wi.newItem")}`}
              </Btn>
            ) : null}
          </div>

          {creating && canCreate ? (
            <div style={{ padding: "6px 10px 0" }}>
              <Section title={t("ch.wi.newItem")}>
                <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
                  <Input value={draft.title} onChange={(v) => setDraft({ ...draft, title: v })} placeholder={t("ch.wi.newTitle")} />
                  <textarea
                    value={draft.description}
                    onChange={(e: any) => setDraft({ ...draft, description: e.target.value })}
                    placeholder={t("ch.wi.newDesc")}
                    rows={3}
                    style={{ ...(S.input as any), resize: "vertical", fontFamily: "inherit" }}
                  />
                  <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                    <Input value={draft.status} onChange={(v) => setDraft({ ...draft, status: v })} placeholder={t("ch.wi.newStatus")} style={{ width: 130 }} />
                    <Input value={draft.priority} onChange={(v) => setDraft({ ...draft, priority: v })} placeholder={t("ch.wi.newPriority")} style={{ width: 110 }} />
                    <Input value={draft.labels} onChange={(v) => setDraft({ ...draft, labels: v })} placeholder={t("ch.wi.newLabels")} style={{ width: 140 }} />
                    <Input value={draft.assignees} onChange={(v) => setDraft({ ...draft, assignees: v })} placeholder={t("ch.wi.newAssignees")} style={{ width: 140 }} />
                  </div>
                  <textarea
                    value={draft.ac}
                    onChange={(e: any) => setDraft({ ...draft, ac: e.target.value })}
                    placeholder={t("ch.wi.newAc")}
                    rows={2}
                    style={{ ...(S.input as any), resize: "vertical", fontFamily: "inherit" }}
                  />
                  {createErr ? <div style={{ ...S.dim, color: "var(--danger, #e5484d)" }}>{createErr}</div> : null}
                  <div style={{ display: "flex", gap: 5 }}>
                    <Btn small primary onClick={() => void submitCreate()} disabled={createBusy || !draft.title.trim()}>{createBusy ? t("ch.common.loading") : t("ch.wi.create")}</Btn>
                  </div>
                </div>
              </Section>
            </div>
          ) : null}

          {filters.length ? (
            <div style={{ padding: "6px 10px 0" }}>
              <Section title={t("ch.wi.filters")}>
                {/* Single row: multi-value chips scroll horizontally; text inputs and
                    future filter kinds collapse behind the toggle. */}
                <div style={{ display: "flex", gap: 5, alignItems: "center" }}>
                  <div style={{ display: "flex", gap: 4, alignItems: "center", overflowX: "auto", flex: 1, minWidth: 0, paddingBottom: 2 }}>
                    {filters.map((f) => {
                      if (f.kind !== "multi") return null;
                      const cur = selected[f.key] || [];
                      const single = f.key === "state";
                      return (
                        <span key={f.key} style={{ display: "inline-flex", gap: 4, alignItems: "center", flex: "none" }}>
                          <span style={{ ...S.dim, marginRight: 2, whiteSpace: "nowrap" }}>{filterLabel(providerId, f)}:</span>
                          {f.options.map((o: any) => {
                            const on = cur.includes(o.value);
                            return (
                              <button
                                key={o.value}
                                type="button"
                                onClick={() => toggleMulti(f.key, o.value, single)}
                                style={{
                                  padding: "2px 9px",
                                  fontSize: 10.5,
                                  borderRadius: 999,
                                  cursor: "pointer",
                                  fontFamily: "inherit",
                                  whiteSpace: "nowrap",
                                  color: on ? "#fff" : "var(--text-muted, #aaa)",
                                  background: on ? "var(--accent, #2563eb)" : "transparent",
                                  border: `1px solid ${on ? "var(--accent, #2563eb)" : "var(--border, #3a3a3a)"}`,
                                }}
                              >
                                {filterOptLabel(providerId, f, o)}
                              </button>
                            );
                          })}
                        </span>
                      );
                    })}
                  </div>
                  {filters.some((f) => f.kind !== "multi") ? (
                    <Btn small onClick={() => setFiltersOpen((v) => !v)}>{filtersOpen ? "▾" : "▸"} {t("ch.wi.moreFilters")}</Btn>
                  ) : null}
                </div>
                {filtersOpen ? (
                  <div style={{ display: "flex", gap: 5, flexWrap: "wrap", alignItems: "center", marginTop: 6 }}>
                    {filters.map((f) => {
                      if (f.kind === "bool") {
                        return (
                          <label key={f.key} style={{ ...S.muted, display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, cursor: "pointer" }}>
                            <input type="checkbox" checked={exclude} onChange={(e: any) => setExclude(!!e.target.checked)} />
                            {filterLabel(providerId, f)}
                          </label>
                        );
                      }
                      if (f.kind === "user") {
                        return (
                          <span key={f.key} style={{ display: "inline-flex", alignItems: "center", gap: 4, ...(narrow ? { flexBasis: "100%" } : null) }}>
                            <span style={S.dim}>{filterLabel(providerId, f)}:</span>
                            <Input value={assignee} onChange={setAssignee} placeholder={t("ch.wi.assigneePh")} style={narrow ? { width: "auto", flex: 1, minWidth: 0 } : { width: 110 }} onEnter={() => void loadItems(1, false)} />
                          </span>
                        );
                      }
                      if (f.kind === "tags") {
                        return (
                          <span key={f.key} style={{ display: "inline-flex", alignItems: "center", gap: 4, ...(narrow ? { flexBasis: "100%" } : null) }}>
                            <span style={S.dim}>{filterLabel(providerId, f)}:</span>
                            <Input value={labels} onChange={setLabels} placeholder={t("ch.wi.labelsPh")} style={narrow ? { width: "auto", flex: 1, minWidth: 0 } : { width: 130 }} onEnter={() => void loadItems(1, false)} />
                          </span>
                        );
                      }
                      return null;
                    })}
                  </div>
                ) : null}
              </Section>
            </div>
          ) : null}

          <div style={S.body}>
            {loading && !data ? <div style={{ padding: 16 }}><Spinner /></div> : null}
            {err ? <ErrBox text={err} onRetry={() => void loadItems(page, false)} onSetup={isAuthError(err) ? () => setTab("settings") : undefined} /> : null}
            {!loading && !err && data && data.items.length === 0 ? (
              <Empty text={scope ? t("ch.wi.noMatch") : t("ch.wi.pickScopeFirst")} />
            ) : null}
            {data?.items.map((item) => (
              <WorkItemRow key={`${item.scope?.id}:${item.id}`} item={item} usage={usageMap[`${providerId}:${item.id}`]} narrow={narrow} onClick={() => openDetail(item)} onPick={picking ? () => pickRow(item) : undefined} picked={picking ? isPicked(item, providerId) : undefined} bound={picking ? isBound(item, providerId) : undefined} />
            ))}
            {data?.hasMore ? (
              <div style={{ display: "flex", justifyContent: "center", padding: "8px 0" }}>
                <Btn small onClick={() => void loadItems(page + 1, true)} disabled={loading}>{loading ? t("ch.common.loading") : t("ch.common.loadMore")}</Btn>
              </div>
            ) : null}
            {data?.total !== undefined ? <div style={{ ...S.dim, textAlign: "center", padding: "6px 0" }}>{t("ch.common.total", { n: data.total })}</div> : null}
          </div>
        </>
      ) : null}

      {tab === "recent" ? (
        <div style={S.body}>
          {recentLoading ? <Spinner /> : recents.length === 0 ? <Empty text={t("ch.wi.noRecents")} /> : null}
          {recents.map((r) => {
            const label = String(r.label || r.id);
            const rKey = label.replace(/^#/, "").split(" ")[0];
            const rTitle = label.replace(/^#\S+\s*/, "");
            return (
            <div
              key={`${r.provider}:${r.kind}:${r.id}`}
              style={{ ...S.row, alignItems: "flex-start" }}
              onClick={() => {
                if (!r.scopeId) {
                  toast(t("ch.wi.recentMissingScope"));
                  return;
                }
                const stubTarget = {
                  provider: String(r.provider),
                  scope: { kind: r.scopeKind === "repo" ? "repo" : "project", id: String(r.scopeId), label: String(r.sub || r.scopeId) } as Scope,
                  item: { id: String(r.id), key: String(rKey), title: String(rTitle), type: "", status: "", state: "other", tags: [], kind: r.itemKind === "pr" || r.itemKind === "discussion" ? r.itemKind : undefined, scope: { kind: r.scopeKind === "repo" ? "repo" : "project", id: String(r.scopeId), label: String(r.sub || "") } } as WorkItem,
                };
                if (isPickMode()) { openPickDetail(stubTarget); return; }
                openWorkItem(stubTarget);
              }}
            >
              <div style={{ flex: 1, minWidth: 0 }}>
                <div style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{r.label}</div>
                <div style={{ ...S.dim, marginTop: 2 }}>
                  {instanceTitle(String(r.provider))} · {r.sub ? r.sub + " · " : ""}{fmtTime(r.at)} · {t("ch.wi.usedCount", { n: r.count })}
                </div>
              </div>
              {picking ? (isBoundId(String(r.provider), String(r.scopeId || ""), String(rKey)) ? <Btn small disabled>{t("ch.pick.bound")}</Btn> : <Btn small primary onClick={(e: any) => { e.stopPropagation(); void pickRecentRow(r); }}>{isPickedId(String(r.provider), String(r.scopeId || ""), String(r.id)) ? t("ch.pick.selected") : t("ch.pick.choose")}</Btn>) : null}
            </div>
            );
          })}
        </div>
      ) : null}

      {tab === "settings" ? <SettingsPanel compact /> : null}
    </div>
  );
}

function WorkItemRow(p: { item: WorkItem; usage?: any; narrow?: boolean; picked?: boolean; bound?: boolean; onClick: () => void; onPick?: () => void }) {
  const it = p.item;
  /* Narrow screens: the meta cluster (type / state / usage / assignee / time)
   * moves to its own wrapped second line so the title keeps the full width. */
  const meta = (
    <>
      {it.type ? <Tag>{it.type}</Tag> : null}
      {it.pr?.merged ? <Tag>{t("ch.pr.merged")}</Tag> : null}
      <StateBadge state={it.state} status={it.status} />
      {p.usage?.sentToAIAt ? <Tag title={t("ch.wi.tagSentAI")}>AI</Tag> : null}
      {p.usage?.pastedAt ? <Tag title={t("ch.wi.tagPasted")}>✎</Tag> : null}
      {p.usage?.branch ? <Tag title={t("ch.wi.tagBranch", { name: p.usage.branch })}>⎇</Tag> : null}
      {it.assignee ? <Tag title={it.assignee}>{it.assignee}</Tag> : null}
    </>
  );
  return (
    <div
      style={{ ...S.row, flexWrap: "wrap", rowGap: 3 }}
      onClick={p.onClick}
      onMouseEnter={(e: any) => { e.currentTarget.style.background = "var(--bg-hover, rgba(255,255,255,0.05))"; }}
      onMouseLeave={(e: any) => { e.currentTarget.style.background = "transparent"; }}
    >
      <span style={{ fontFamily: "ui-monospace, SFMono-Regular, monospace", fontSize: 11, color: "var(--text-muted, #999)", minWidth: 58 }}>#{it.key}</span>
      <span style={{ flex: 1, minWidth: 130, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={it.title}>{it.title}</span>
      {p.narrow ? (
        <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", rowGap: 3, flexBasis: "100%", paddingLeft: 58 }}>
          {meta}
          <span style={{ ...S.dim, marginLeft: "auto", whiteSpace: "nowrap" }}>{fmtTime(it.updatedAt || it.createdAt)}</span>
          {p.onPick ? <Btn small primary disabled={p.bound} onClick={(e: any) => { e.stopPropagation(); p.onPick?.(); }}>{p.bound ? t("ch.pick.bound") : p.picked ? t("ch.pick.selected") : t("ch.pick.choose")}</Btn> : null}
        </div>
      ) : (
        <>
          {meta}
          <span style={{ ...S.dim, marginLeft: "auto", whiteSpace: "nowrap" }}>{fmtTime(it.updatedAt || it.createdAt)}</span>
          {p.onPick ? <Btn small primary disabled={p.bound} onClick={(e: any) => { e.stopPropagation(); p.onPick?.(); }}>{p.bound ? t("ch.pick.bound") : p.picked ? t("ch.pick.selected") : t("ch.pick.choose")}</Btn> : null}
        </>
      )}
    </div>
  );
}
