/**
 * toolbox-app.tsx — the panel itself.
 *
 * Desktop: two columns (group tree left, detail right).
 * Mobile: one column accordion — a tap opens the detail inline under the row,
 * a second tap closes it (several rows may stay open).
 *
 * Floating contract: the panel root carries `data-ext-float` (+ size / key /
 * full-screen), so the float extension owns dragging, resizing, position
 * persistence and the small-screen full-screen switch.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import { apiUrl, getExtService, getLocale, onExtServiceChange, tOr } from "./host-shim";
import { useSearchHistory } from "@aiti-ai/ext-shared/use-search-history";
import { SEARCH_HISTORY_CATEGORIES } from "@aiti-ai/ext-shared/search-history-categories";
import { SearchHistoryField, defaultSearchHistoryLabels } from "@aiti-ai/ext-shared/search-history-ui";
import {
  checkRegistryUpdates,
  connectedMcpServers,
  installRegistryPackage,
  installedPackages,
  loadApps,
  loadTab,
  searchMcpRegistry,
  searchRegistry,
  type LoadedBody,
  type TabData,
  type TabId,
  type ToolboxNode,
} from "./data";
import { buildActions, type ActionResult, type NodeAction } from "./actions";

const PANEL_KEY = "aiti-toolbox";

const TABS: Array<{ id: TabId; labelKey: string; fallback: string }> = [
  { id: "tools", labelKey: "tb.tab.tools", fallback: "工具" },
  { id: "mcp", labelKey: "tb.tab.mcp", fallback: "MCP" },
  { id: "skills", labelKey: "tb.tab.skills", fallback: "Skills" },
  { id: "helpers", labelKey: "tb.tab.helpers", fallback: "帮助点" },
  { id: "repo", labelKey: "tb.tab.repo", fallback: "仓库" },
  { id: "apps", labelKey: "tb.tab.apps", fallback: "功能" },
];

function useIsMobile(): boolean {
  const [mobile, setMobile] = useState<boolean>(() =>
    typeof window !== "undefined" && window.matchMedia("(max-width: 768px)").matches);
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 768px)");
    const onChange = () => setMobile(mq.matches);
    mq.addEventListener?.("change", onChange);
    return () => mq.removeEventListener?.("change", onChange);
  }, []);
  return mobile;
}

function statusColor(status?: ToolboxNode["status"]): string {
  switch (status) {
    case "on": return "var(--ok, #22c55e)";
    case "warn": return "var(--warn, #f59e0b)";
    case "hidden": return "var(--text-dim, #777)";
    case "off": return "var(--text-dim, #777)";
    default: return "transparent";
  }
}

const btnBase: Record<string, string | number> = {
  display: "inline-flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 6,
  padding: "6px 12px",
  fontSize: 12.5,
  fontWeight: 600,
  borderRadius: 8,
  cursor: "pointer",
  background: "var(--bg)",
  border: "1px solid var(--border)",
  color: "var(--text)",
  whiteSpace: "nowrap",
};

function ActionButton({ action, onResult }: { action: NodeAction; onResult: (r: ActionResult) => void }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          const result = await action.run();
          onResult(result ?? { ok: true });
        } catch (error) {
          onResult({ ok: false, message: String((error as Error)?.message ?? error) });
        } finally {
          setBusy(false);
        }
      }}
      style={{
        ...btnBase,
        ...(action.primary
          ? { background: "var(--accent)", border: "1px solid var(--accent)", color: "#fff" }
          : null),
        opacity: busy ? 0.6 : 1,
      }}
    >
      {action.label}
    </button>
  );
}

/**
 * Default (no-query) Apps tab: embedded app-center UI.
 *
 * The app-center extension exposes its full component (icon grid, pinned,
 * two-section mode, toggles view) as a client service — the same seam
 * session-manager's sidebar filler uses. We render its element directly, so
 * the tab looks and behaves exactly like the app center itself. Searching
 * still goes through `aiti-app-center.commands` (see loadApps).
 */
function AppsEmbedded() {
  const [el, setEl] = useState<ReactNode>(null);
  const [absent, setAbsent] = useState(false);
  useEffect(() => {
    let disposed = false;
    const probe = () => {
      const api = getExtService<{ renderAppCenter?: (opts?: { header?: unknown }) => unknown }>("aiti-app-center.api");
      if (api && typeof api.renderAppCenter === "function") {
        if (!disposed) { setEl(api.renderAppCenter() as ReactNode); setAbsent(false); }
      } else if (!disposed) {
        setAbsent(true);
      }
    };
    probe();
    const off = onExtServiceChange((key) => { if (key === "aiti-app-center.api") probe(); });
    return () => { disposed = true; off(); };
  }, []);
  if (absent) {
    return <div style={{ fontSize: 12, color: "var(--text-muted)", padding: 8 }}>{tOr("tb.empty.noAppCenter", "未安装 aiti-app-center（功能不可用）")}</div>;
  }
  if (!el) {
    return <div style={{ fontSize: 12, color: "var(--text-muted)", padding: 8 }}>{tOr("tb.loading", "加载中…")}</div>;
  }
  return <div style={{ minHeight: 0, height: "100%", overflowY: "auto", paddingRight: 2 }}>{el}</div>;
}

export function ToolboxPanel({ sessionId, cwd, onClose }: {
  sessionId: string | null;
  cwd: string | null;
  onClose: () => void;
}) {
  const isMobile = useIsMobile();
  const [tab, setTab] = useState<TabId>("tools");
  const [repoSource, setRepoSource] = useState<"skills" | "mcp">("skills");
  const [query, setQuery] = useState("");
  const { history: searchHistory, remember: rememberSearch, remove: removeSearchHistory, clear: clearSearchHistory } = useSearchHistory({
    apiUrl,
    storageKey: "aiti-toolbox:search-history",
    category: SEARCH_HISTORY_CATEGORIES.toolbox,
    active: true,
  });
  const [data, setData] = useState<Partial<Record<TabId, TabData>>>({});
  const [loadingTab, setLoadingTab] = useState<TabId | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState<string | null>(null);
  const [bodyView, setBodyView] = useState<{ key: string; text: string } | null>(null);
  const [bodyLoading, setBodyLoading] = useState(false);
  const [detailExtraRows, setDetailExtraRows] = useState<Record<string, Array<{ label: string; value: string }>>>({});
  const [installed, setInstalled] = useState<Set<string>>(new Set());
  const [mcpConnected, setMcpConnected] = useState<Set<string>>(new Set());
  const [scope, setScope] = useState<"global" | "project">("global");
  const [installing, setInstalling] = useState<string | null>(null);
  const [directPkg, setDirectPkg] = useState("");
  const [directInstalling, setDirectInstalling] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const searchRef = useRef<HTMLInputElement | null>(null);

  const showToast = useCallback((message?: string) => {
    if (!message) return;
    setToast(message);
    setTimeout(() => setToast((current) => (current === message ? null : current)), 2400);
  }, []);

  // ── lazy tab loading (one fetch per tab per panel lifetime, refreshKey re-reads) ──
  useEffect(() => {
    if (data[tab]) return;
    let cancelled = false;
    setLoadingTab(tab);
    loadTab(tab, sessionId, cwd)
      .then((result) => { if (!cancelled) setData((prev) => ({ ...prev, [tab]: result })); })
      .catch((error) => {
        if (!cancelled) {
          setData((prev) => ({ ...prev, [tab]: { groups: [], error: String((error as Error)?.message ?? error) } }));
        }
      })
      .finally(() => { if (!cancelled) setLoadingTab(null); });
    return () => { cancelled = true; };
  }, [tab, sessionId, cwd, data, refreshKey]);

  // ── installed packages + connected MCP servers (registry marks) ──
  useEffect(() => {
    let cancelled = false;
    installedPackages(cwd).then((set) => { if (!cancelled) setInstalled(set); }).catch(() => { /* offline */ });
    connectedMcpServers(cwd).then((set) => { if (!cancelled) setMcpConnected(set); }).catch(() => { /* offline */ });
    return () => { cancelled = true; };
  }, [cwd, refreshKey]);

  // ── global search: one box, every tab ──
  // Typing searches all six tabs at once. Local tabs (tools/mcp/skills/helpers)
  // are matched against their cached full datasets (fetched on the first search);
  // registry + actions go through their server-side search, debounced. The whole
  // tree renders with per-level matched/total badges: hit roots expand, empty
  // roots grey out and collapse (but stay visible, so it is obvious which
  // category has matches).
  const [serverHits, setServerHits] = useState<{ apps?: TabData; repo?: TabData; mcp?: TabData }>({});
  const [searchPending, setSearchPending] = useState(false);

  const runServerSearch = useCallback((raw: string) => {
    const q = raw.trim();
    if (!q) return;
    let cancelled = false;
    setSearchPending(true);
    Promise.allSettled([loadApps(q), searchRegistry(q), searchMcpRegistry(q)])
      .then(([apps, repo, mcp]) => {
        if (cancelled) return;
        setServerHits({
          apps: apps.status === "fulfilled" ? apps.value : { groups: [], error: String(apps.reason) },
          repo: repo.status === "fulfilled" ? repo.value : { groups: [], error: String(repo.reason) },
          mcp: mcp.status === "fulfilled" ? mcp.value : { groups: [], error: String(mcp.reason) },
        });
      })
      .finally(() => { if (!cancelled) setSearchPending(false); });
    return () => { cancelled = true; };
  }, []);

  useEffect(() => {
    if (!query.trim()) { setServerHits({}); setSearchPending(false); return; }
    let dispose = () => {};
    const timer = setTimeout(() => { dispose = runServerSearch(query) ?? dispose; }, 350);
    return () => { clearTimeout(timer); dispose(); };
  }, [query, runServerSearch]);

  const current = data[tab];
  const searching = !!query.trim();

  const matchNode = (node: ToolboxNode, groupLabel: string, q: string) =>
    node.label.toLowerCase().includes(q) || node.search.toLowerCase().includes(q) || groupLabel.toLowerCase().includes(q);

  // Non-search view: the active tab's groups (plain total badge).
  const groups = useMemo(
    () => (current ? current.groups.map((group) => ({ ...group, total: group.nodes.length, hits: group.nodes })) : []),
    [current],
  );

  interface SearchGroup { id: string; label: string; total: number; hits: ToolboxNode[] }
  interface SearchRoot { key: string; label: string; hits: number; total: number | null; loading?: boolean; error?: string; groups: SearchGroup[] }

  // Combined search tree: one root per tab, every level carrying hit counts.
  const searchRoots = useMemo<SearchRoot[]>(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    const roots: SearchRoot[] = [];
    for (const t of ["tools", "mcp", "skills", "helpers"] as TabId[]) {
      const meta = TABS.find((entry) => entry.id === t)!;
      const label = tOr(meta.labelKey, meta.fallback);
      const d = data[t];
      if (!d) { roots.push({ key: t, label, hits: 0, total: null, loading: true, groups: [] }); continue; }
      if (d.error) { roots.push({ key: t, label, hits: 0, total: null, error: d.error, groups: [] }); continue; }
      const gs: SearchGroup[] = d.groups.map((group) => ({
        id: `${t}:${group.id}`,
        label: group.label,
        total: group.nodes.length,
        hits: group.nodes.filter((node) => matchNode(node, group.label, q)),
      }));
      roots.push({
        key: t,
        label,
        hits: gs.reduce((n, g) => n + g.hits.length, 0),
        total: gs.reduce((n, g) => n + g.total, 0),
        groups: gs,
      });
    }
    const activeRegistry = repoSource === "mcp" ? serverHits.mcp : serverHits.repo;
    for (const [key, label, result] of [
      ["repo", repoSource === "mcp" ? tOr("tb.repo.source.mcp", "MCP 仓库") : tOr("tb.tab.repo", "仓库"), activeRegistry],
      ["apps", tOr("tb.tab.apps", "功能"), serverHits.apps],
    ] as const) {
      if (!result) { roots.push({ key, label, hits: 0, total: null, loading: true, groups: [] }); continue; }
      if (result.error) { roots.push({ key, label, hits: 0, total: null, error: result.error, groups: [] }); continue; }
      const gs: SearchGroup[] = result.groups.map((group) => ({
        id: `${key}:${group.id}`,
        label: group.label,
        total: group.nodes.length,
        hits: group.nodes,
      }));
      roots.push({ key, label, hits: gs.reduce((n, g) => n + g.hits.length, 0), total: null, groups: gs });
    }
    return roots;
  }, [data, serverHits, query, repoSource]);

  // Local tabs not yet cached are fetched the first time a search happens.
  useEffect(() => {
    if (!searching) return;
    const missing = (["tools", "mcp", "skills", "helpers"] as TabId[]).filter((t) => !data[t]);
    if (!missing.length) return;
    let cancelled = false;
    void Promise.allSettled(missing.map((t) => loadTab(t, sessionId, cwd).then((r) => ({ t, r }))))
      .then((results) => {
        if (cancelled) return;
        setData((prev) => {
          const next = { ...prev };
          // Pair by position: a rejected fetch carries no {t, r} payload, so the tab
          // key comes from `missing`, never from the (absent) settled value.
          missing.forEach((t, i) => {
            const result = results[i];
            if (result.status === "fulfilled") next[t] = result.value.r;
            else next[t] = { groups: [], error: String(result.reason) };
          });
          return next;
        });
      });
    return () => { cancelled = true; };
  }, [searching, data, sessionId, cwd]);

  const allNodes = useMemo(
    () => (searching ? searchRoots.flatMap((root) => root.groups.flatMap((g) => g.hits)) : groups.flatMap((group) => group.hits)),
    [searching, searchRoots, groups],
  );
  const selected = useMemo(
    () => allNodes.find((node) => node.key === selectedKey) ?? (searching ? null : allNodes[0] ?? null),
    [allNodes, selectedKey, searching],
  );

  const refresh = useCallback(() => {
    setData((prev) => { const next = { ...prev }; delete next[tab]; return next; });
    setRefreshKey((n) => n + 1);
  }, [tab]);

  /** Install whatever the user typed: owner/repo · @skill · npm name · URL — the host
   *  install API passes the string straight to `npx skills add`, so every source
   *  form the upstream CLI supports works through this one path. */
  const installDirect = useCallback(async () => {
    const pkg = directPkg.trim();
    if (!pkg || directInstalling != null) return;
    setDirectInstalling(pkg);
    try {
      await installRegistryPackage(pkg, scope, cwd);
      setInstalled((prev) => new Set(prev).add(pkg));
      showToast(tOr("tb.installed", "已安装"));
      setData((prev) => { const next = { ...prev }; delete next.skills; return next; });
      setRefreshKey((n) => n + 1);
    } catch (error) {
      showToast(String((error as Error)?.message ?? error));
    } finally {
      setDirectInstalling(null);
    }
  }, [directPkg, directInstalling, scope, cwd, showToast]);

  useEffect(() => { setBodyView(null); }, [selected?.key]);

  // ── tab switch resets the search box (each tab searches its own source) ──
  const selectTab = (id: TabId) => {
    setTab(id);
    setQuery("");
    setSelectedKey(null);
    setExpanded(new Set());
  };

  const toggleGroup = (id: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id); else next.add(id);
      return next;
    });
  };

  const toggleRow = (key: string) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
    setSelectedKey(key);
  };

  // ── row (shared by the per-tab tree and the combined search tree) ──
  const renderRow = (node: ToolboxNode, active: boolean) => (
    <div key={node.key}>
      <button
        type="button"
        onClick={() => (isMobile ? toggleRow(node.key) : setSelectedKey(node.key))}
        style={{
          display: "flex", alignItems: "center", gap: 8, width: "100%",
          padding: "6px 8px", border: "none", borderRadius: 7, cursor: "pointer",
          background: active ? "var(--bg-hover)" : "none",
          textAlign: "left", color: "var(--text)",
        }}
      >
        <span style={{
          width: 7, height: 7, borderRadius: 99, flexShrink: 0,
          background: statusColor(node.status),
          border: node.status ? "none" : "1px solid var(--text-dim)",
        }} />
        <span style={{ flex: 1, minWidth: 0, display: "flex", flexDirection: "column", gap: 1 }}>
          <span style={{ fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{node.label}</span>
          {node.sub ? (
            <span style={{ fontSize: 10.5, color: "var(--text-muted)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {node.sub}
            </span>
          ) : null}
        </span>
        {isMobile ? <span style={{ color: "var(--text-dim)", fontSize: 11 }}>{active ? "▴" : "▾"}</span> : null}
      </button>
      {isMobile && active ? (
        <div style={{
          margin: "4px 0 10px", padding: 10,
          background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 9,
        }}>
          {renderDetail(node)}
        </div>
      ) : null}
    </div>
  );

  // ── combined search tree: tab roots → group roots → rows, all hit-counted ──
  const renderSearchTree = () => {
    const anyHit = searchRoots.some((root) => root.hits > 0);
    return (
      <>
        {searchPending && !anyHit ? (
          <div style={{ fontSize: 12, color: "var(--text-muted)", padding: 8 }}>{tOr("tb.loading", "加载中…")}</div>
        ) : null}
        {searchRoots.map((root) => {
          const dim = !root.loading && root.hits === 0;
          const open = root.loading || root.hits > 0;
          return (
            <div key={root.key} style={{ marginBottom: 6, opacity: dim ? 0.45 : 1 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "7px 6px 3px", fontSize: 12.5, fontWeight: 800, color: dim ? "var(--text-dim)" : "var(--text)" }}>
                <span style={{ width: 10, display: "inline-block", fontWeight: 400 }}>{open && !dim ? "▾" : "▸"}</span>
                <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{root.label}</span>
                {root.loading ? (
                  <span style={{ color: "var(--text-muted)", fontWeight: 500 }}>…</span>
                ) : (
                  <span style={{ color: root.hits > 0 ? "var(--accent)" : "var(--text-dim)", fontWeight: 700 }}>
                    {root.total != null ? `${root.hits}/${root.total}` : `${root.hits}`}
                  </span>
                )}
              </div>
              {root.error ? (
                <div style={{ fontSize: 11, color: "var(--warn, #f59e0b)", padding: "0 6px 4px 22px", wordBreak: "break-word" }}>{root.error}</div>
              ) : null}
              {open ? root.groups.map((group) => {
                const gDim = group.hits.length === 0;
                const gOpen = group.hits.length > 0;
                return (
                  <div key={group.id} style={{ marginLeft: 14, marginBottom: 3, opacity: gDim ? 0.45 : 1 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "3px 6px", fontSize: 11, fontWeight: 700, color: gDim ? "var(--text-dim)" : "var(--text-muted)" }}>
                      <span style={{ width: 9, display: "inline-block", fontWeight: 400 }}>{gOpen ? "▾" : "▸"}</span>
                      <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{group.label}</span>
                      <span style={{ color: group.hits.length > 0 ? "var(--accent)" : "var(--text-dim)" }}>{group.hits.length}/{group.total}</span>
                    </div>
                    {gOpen ? group.hits.map((node) => renderRow(node, isMobile ? expanded.has(node.key) : node.key === (selected?.key ?? ""))) : null}
                  </div>
                );
              }) : null}
            </div>
          );
        })}
        {!searchPending && searchRoots.length > 0 && !anyHit ? (
          <div style={{ fontSize: 12, color: "var(--text-muted)", padding: 8 }}>{tOr("tb.noMatch", "无匹配条目")}</div>
        ) : null}
      </>
    );
  };

  // ── detail block (shared by the desktop right column and the mobile accordion) ──
  const renderDetail = (node: ToolboxNode) => {
    const isRepo = node.meta.kind === "repo";
    const isMcpRegistry = node.meta.kind === "mcpRegistry";
    const connected = isMcpRegistry && mcpConnected.has(node.meta.serverName ?? "");
    const actions = buildActions(node.meta, {
      installed: isRepo && installed.has(node.meta.pkg ?? ""),
      status: node.status,
      connected,
      scope,
      cwd,
    });
    const detail = node.detail;
    return (
      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          <span style={{ fontWeight: 700, fontSize: 13.5, wordBreak: "break-all" }}>{node.label}</span>
          {node.statusText ? (
            <span style={{ fontSize: 11, color: statusColor(node.status), display: "inline-flex", alignItems: "center", gap: 4 }}>
              <span style={{ width: 7, height: 7, borderRadius: 99, background: statusColor(node.status), display: "inline-block" }} />
              {node.statusText}
            </span>
          ) : null}
          {isRepo && installed.has(node.meta.pkg ?? "") ? (
            <span style={{ fontSize: 11, color: "var(--accent)" }}>{tOr("tb.installedBadge", "已装")}</span>
          ) : null}
          {connected ? (
            <span style={{ fontSize: 11, color: "var(--accent)" }}>{tOr("tb.mcp.connectedBadge", "已接入")}</span>
          ) : null}
        </div>

        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
          {actions.map((action) => (
            <ActionButton key={action.id} action={action} onResult={(result) => showToast(result.message)} />
          ))}
          {isRepo && !installed.has(node.meta.pkg ?? "") ? (
            <button
              type="button"
              disabled={installing === node.meta.pkg}
              onClick={async () => {
                const pkg = node.meta.pkg ?? "";
                setInstalling(pkg);
                try {
                  await installRegistryPackage(pkg, scope, cwd);
                  setInstalled((prev) => new Set(prev).add(pkg));
                  showToast(tOr("tb.installed", "已安装"));
                  setData((prev) => { const next = { ...prev }; delete next.skills; return next; });
                  setRefreshKey((n) => n + 1);
                } catch (error) {
                  showToast(String((error as Error)?.message ?? error));
                } finally {
                  setInstalling(null);
                }
              }}
              style={{
                ...btnBase,
                background: "var(--bg-hover)",
                border: "1px solid var(--accent)",
                color: "var(--accent)",
                opacity: installing === node.meta.pkg ? 0.6 : 1,
              }}
            >
              {installing === node.meta.pkg ? tOr("tb.installing", "安装中…") : tOr("tb.install", "安装")}
            </button>
          ) : null}
        </div>

        {(isRepo ? !installed.has(node.meta.pkg ?? "") : isMcpRegistry && !connected) ? (
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, color: "var(--text-muted)" }}>
            <span>{tOr("tb.scope", "安装到")}</span>
            {(["global", "project"] as const).map((value) => (
              <button
                key={value}
                type="button"
                onClick={() => setScope(value)}
                style={{
                  ...btnBase,
                  padding: "2px 8px",
                  fontSize: 11.5,
                  fontWeight: 500,
                  ...(scope === value ? { borderColor: "var(--accent)", color: "var(--accent)" } : null),
                }}
              >
                {value === "global" ? tOr("tb.scope.global", "全局") : tOr("tb.scope.project", "项目")}
              </button>
            ))}
          </div>
        ) : null}

        <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 12 }}>
          {[...detail.rows, ...(detailExtraRows[node.key] ?? [])].map((row) => (
            <div key={row.label} style={{ display: "flex", gap: 8 }}>
              <span style={{ flex: "0 0 96px", color: "var(--text-muted)" }}>{row.label}</span>
              <span style={{ flex: 1, wordBreak: "break-word", whiteSpace: "pre-wrap" }}>{row.value}</span>
            </div>
          ))}
        </div>

        {detail.params?.length ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 2, fontSize: 11.5 }}>
            <div style={{ color: "var(--text-muted)", fontWeight: 600, marginBottom: 2 }}>parameters</div>
            {detail.params.map((field) => (
              <div key={field.name} style={{ display: "flex", gap: 8, borderTop: "1px solid color-mix(in srgb, var(--border) 45%, transparent)", paddingTop: 3 }}>
                <span style={{ flex: "0 0 120px", fontFamily: "var(--font-mono, monospace)", wordBreak: "break-all" }}>
                  {field.name}{field.required ? <span style={{ color: "var(--accent)" }}> *</span> : null}
                </span>
                <span style={{ flex: "0 0 auto", color: "var(--text-dim)" }}>{field.type}</span>
                <span style={{ flex: 1, color: "var(--text-muted)" }}>{field.description ?? ""}</span>
              </div>
            ))}
          </div>
        ) : null}

        {detail.loadBody ? (
          <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <button
              type="button"
              style={{ ...btnBase, alignSelf: "flex-start" }}
              disabled={bodyLoading}
              onClick={async () => {
                if (bodyView?.key === node.key) { setBodyView(null); return; }
                setBodyLoading(true);
                try {
                  const loaded = await detail.loadBody!();
                  const result: LoadedBody = typeof loaded === "string" ? { text: loaded } : loaded;
                  setBodyView({ key: node.key, text: result.text });
                  if (result.extraRows?.length) {
                    setDetailExtraRows((prev) => ({ ...prev, [node.key]: result.extraRows! }));
                  }
                } catch (error) {
                  showToast(String((error as Error)?.message ?? error));
                } finally {
                  setBodyLoading(false);
                }
              }}
            >
              {bodyView?.key === node.key ? tOr("tb.hideBody", "收起手册") : tOr("tb.viewBody", "查看手册")}
            </button>
            {bodyView?.key === node.key ? (
              <pre style={{
                margin: 0, padding: 10, borderRadius: 8, background: "var(--bg)",
                border: "1px solid var(--border)", fontSize: 11.5, lineHeight: 1.6,
                maxHeight: isMobile ? 260 : 300, overflow: "auto", whiteSpace: "pre-wrap", wordBreak: "break-word",
              }}>
                {bodyView.text}
              </pre>
            ) : null}
          </div>
        ) : null}
      </div>
    );
  };

  const tabLabel = (id: TabId) => {
    const meta = TABS.find((entry) => entry.id === id)!;
    return tOr(meta.labelKey, meta.fallback);
  };

  return (
    <>
      <div
        onClick={(event) => { if (event.target === event.currentTarget) onClose(); }}
        style={{
          position: "fixed", inset: 0, zIndex: 300,
          background: "rgba(0,0,0,0.35)",
          display: "flex", alignItems: "center", justifyContent: "center",
        }}
      >
        <div
          data-ext-float="1"
          data-ext-float-w={840}
          data-ext-float-h={580}
          data-ext-float-full="1"
          data-ext-float-key={PANEL_KEY}
          style={{
            width: 840, maxWidth: "calc(100vw - 16px)",
            height: 580, maxHeight: "calc(100dvh - 16px)",
            display: "flex", flexDirection: "column",
            background: "var(--bg-panel)",
            border: "1px solid var(--border)",
            borderRadius: 12,
            boxShadow: "0 18px 50px rgba(0,0,0,0.35)",
            overflow: "hidden",
          }}
        >
          {/* header — first child, the float extension's drag handle */}
          <div style={{
            display: "flex", alignItems: "center", gap: 10,
            padding: "10px 12px", borderBottom: "1px solid var(--border)",
            flexShrink: 0,
          }}>
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="var(--accent)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" style={{ flexShrink: 0 }}>
              <path d="M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z" />
            </svg>
            <span style={{ fontWeight: 700, fontSize: 13.5, flexShrink: 0 }}>{tOr("tb.title", "工具箱")}</span>
            <SearchHistoryField
              inputRef={searchRef}
              value={query}
              onChange={setQuery}
              history={searchHistory}
              onRemember={rememberSearch}
              onRemove={removeSearchHistory}
              onClear={clearSearchHistory}
              labels={defaultSearchHistoryLabels()}
              onKeyDown={(event) => {
                // Enter: skip the debounce and run the server-side searches at once.
                if (event.key === "Enter") runServerSearch(query);
              }}
              placeholder={tOr("tb.search.ph", "搜索…（跨全部页签：名称 / 说明 / 分组）")}
              ariaLabel={tOr("tb.search.ph", "搜索…（跨全部页签：名称 / 说明 / 分组）")}
              wrapperStyle={{ flex: 1, minWidth: 0 }}
              inputStyle={{
                height: 30, padding: "0 24px 0 10px",
                background: "var(--bg)", border: "1px solid var(--border)",
                borderRadius: 8, color: "var(--text)", fontSize: 12.5, outline: "none",
              }}
              listMode="popup"
              dataAttr="data-search-history"
            />
            <button
              type="button"
              onClick={refresh}
              title={tOr("tb.refresh", "刷新")}
              style={{ ...btnBase, padding: "4px 8px", color: "var(--text-muted)" }}
            >
              ⟳
            </button>
            <button
              type="button"
              onClick={onClose}
              title={tOr("tb.close", "关闭")}
              style={{ ...btnBase, padding: "4px 9px", color: "var(--text-muted)" }}
            >
              ✕
            </button>
          </div>

          {/* tabs */}
          <div style={{ display: "flex", gap: 4, padding: "8px 12px 0", flexShrink: 0, overflowX: "auto" }}>
            {TABS.map((entry) => (
              <button
                key={entry.id}
                type="button"
                onClick={() => selectTab(entry.id)}
                style={{
                  ...btnBase,
                  padding: "5px 12px",
                  fontSize: 12.5,
                  background: tab === entry.id ? "var(--bg-hover)" : "none",
                  border: "1px solid " + (tab === entry.id ? "var(--border)" : "transparent"),
                  color: tab === entry.id ? "var(--text)" : "var(--text-muted)",
                  flexShrink: 0,
                }}
              >
                {tabLabel(entry.id)}
              </button>
            ))}
          </div>

          {/* body */}
          <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0, padding: 12, gap: 12, overflow: "hidden" }}>
            {/* Apps tab, no query: the embedded app-center UI takes the whole body
                (it is a self-contained grid — the two-column browse layout does not apply). */}
            {tab === "apps" && !searching ? (
              <div style={{ flex: 1, minHeight: 0, overflow: "hidden" }}>
                <AppsEmbedded />
              </div>
            ) : (
            <>
            {/* registry tab: source switch (skills.sh / MCP registry), then the
                skills-only "install any source" box */}
            {tab === "repo" ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 4, flexShrink: 0 }}>
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <span style={{ fontSize: 11.5, color: "var(--text-muted)" }}>{tOr("tb.repo.source", "数据源")}</span>
                  {(["skills", "mcp"] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setRepoSource(value)}
                      style={{
                        ...btnBase,
                        padding: "4px 10px",
                        fontSize: 11.5,
                        fontWeight: 500,
                        ...(repoSource === value ? { borderColor: "var(--accent)", color: "var(--accent)" } : null),
                      }}
                    >
                      {value === "skills"
                        ? tOr("tb.repo.source.skills", "Skills（skills.sh）")
                        : tOr("tb.repo.source.mcp", "MCP 官方仓库")}
                    </button>
                  ))}
                </div>
                {repoSource === "skills" ? (
                <div style={{ display: "flex", gap: 6, alignItems: "center" }}>
                  <input
                    value={directPkg}
                    onChange={(event) => setDirectPkg(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter" && directPkg.trim() && directInstalling == null) void installDirect();
                    }}
                    placeholder={tOr("tb.repo.directInstall.ph", "owner/repo · owner/repo@skill · npm 包名 · 任意 URL")}
                    style={{
                      flex: 1, minWidth: 0, height: 30, padding: "0 10px",
                      background: "var(--bg)", border: "1px solid var(--border)",
                      borderRadius: 8, color: "var(--text)", fontSize: 12.5, outline: "none",
                    }}
                  />
                  {(["global", "project"] as const).map((value) => (
                    <button
                      key={value}
                      type="button"
                      onClick={() => setScope(value)}
                      style={{
                        ...btnBase, padding: "4px 8px", fontSize: 11.5,
                        ...(scope === value ? { borderColor: "var(--accent)", color: "var(--accent)" } : null),
                      }}
                    >
                      {value === "global" ? tOr("tb.scope.global", "全局") : tOr("tb.scope.project", "项目")}
                    </button>
                  ))}
                  <button
                    type="button"
                    disabled={!directPkg.trim() || directInstalling != null}
                    onClick={() => void installDirect()}
                    style={{
                      ...btnBase,
                      background: "var(--bg-hover)", borderColor: "var(--accent)", color: "var(--accent)",
                      opacity: !directPkg.trim() || directInstalling != null ? 0.5 : 1,
                    }}
                  >
                    {directInstalling != null ? tOr("tb.installing", "安装中…") : tOr("tb.install", "安装")}
                  </button>
                </div>
                ) : null}
                <div style={{ fontSize: 10.5, color: "var(--text-dim)" }}>
                  {repoSource === "skills"
                    ? tOr("tb.repo.sourceHint", "支持：GitHub 仓库（owner/repo、可 @指定单 skill）、npm 包、任意 URL；skills.sh 只是聚合索引之一")
                    : tOr("tb.mcp.sourceHint", "搜索官方 MCP Registry（registry.modelcontextprotocol.io）：远程 server 可一键接入，含认证字段的请到 设置 › MCP 添加")}
                </div>
              </div>
            ) : null}
            {/* columns row (the registry block above is a sibling, so this row stays
                a clean two-column flex: list + detail side by side) */}
            <div style={{ display: "flex", flex: 1, minHeight: 0, gap: 12, overflow: "hidden", width: "100%" }}>
            {/* list column */}
            <div style={{
              flex: isMobile ? "1 1 100%" : "1 1 55%",
              minWidth: 0, minHeight: 0, overflowY: "auto",
              borderRight: isMobile ? "none" : "1px solid var(--border)",
              paddingRight: isMobile ? 0 : 10,
              height: "100%",
            }}>
              {searching ? renderSearchTree() : (
              <>
              {loadingTab === tab ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)", padding: 8 }}>{tOr("tb.loading", "加载中…")}</div>
              ) : null}
              {current?.error ? (
                <div style={{ fontSize: 12, color: "var(--warn, #f59e0b)", padding: 8 }}>{current.error}</div>
              ) : null}
              {!current && loadingTab !== tab ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)", padding: 8 }}>{tOr("tb.loading", "加载中…")}</div>
              ) : null}
              {current && groups.length === 0 ? (
                <div style={{ fontSize: 12, color: "var(--text-muted)", padding: 8 }}>
                  {tab === "repo" && repoSource === "mcp"
                    ? tOr("tb.mcp.repoHint", "搜索 MCP 官方仓库 registry.modelcontextprotocol.io（回车开始搜索）")
                    : (current.note ?? tOr("tb.noMatch", "无匹配条目"))}
                </div>
              ) : null}
              {groups.map((group) => {
                const isCollapsed = collapsed.has(group.id);
                return (
                  <div key={group.id} style={{ marginBottom: 8 }}>
                    <button
                      type="button"
                      onClick={() => toggleGroup(group.id)}
                      style={{
                        display: "flex", alignItems: "center", gap: 6, width: "100%",
                        padding: "5px 6px", background: "none", border: "none",
                        borderRadius: 7, cursor: "pointer", color: "var(--text-muted)",
                        fontSize: 11.5, fontWeight: 700, textAlign: "left",
                      }}
                    >
                      <span style={{ width: 10, display: "inline-block" }}>{isCollapsed ? "▸" : "▾"}</span>
                      <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{group.label}</span>
                      <span style={{ opacity: 0.85 }}>{group.total}</span>
                    </button>
                    {!isCollapsed ? group.hits.map((node) => renderRow(node, isMobile ? expanded.has(node.key) : node.key === (selected?.key ?? ""))) : null}
                  </div>
                );
              })}
              </>
              )}
            </div>

            {/* detail column (desktop only) */}
            {!isMobile ? (
              <div style={{ flex: "1 1 45%", minWidth: 0, minHeight: 0, overflowY: "auto", height: "100%" }}>
                {selected ? renderDetail(selected) : (
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{searching ? tOr("tb.detail.pick", "点击左侧条目查看详情") : tOr("tb.noMatch", "无匹配条目")}</div>
                )}
              </div>
            ) : null}
            </div>
            </>
            )}
          </div>

          {/* footer: session context */}
          <div style={{
            display: "flex", alignItems: "center", gap: 10, flexShrink: 0,
            padding: "6px 12px", borderTop: "1px solid var(--border)",
            fontSize: 10.5, color: "var(--text-dim)",
          }}>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {tOr("tb.session", "会话")}: {sessionId ?? tOr("tb.none", "（无）")}
            </span>
            <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
              {tOr("tb.cwd", "工作目录")}: {cwd ?? tOr("tb.none", "（无）")}
            </span>
            <span style={{ marginLeft: "auto", flexShrink: 0 }}>{getLocale()}</span>
          </div>
        </div>
      </div>

      {toast ? (
        <div style={{
          position: "fixed", left: "50%", bottom: 84, transform: "translateX(-50%)",
          zIndex: 400, padding: "8px 14px", borderRadius: 9,
          background: "rgba(20,20,20,0.94)", color: "#fff", fontSize: 12.5,
          boxShadow: "0 8px 24px rgba(0,0,0,0.35)", pointerEvents: "none",
          maxWidth: "80vw", textAlign: "center",
        }}>
          {toast}
        </div>
      ) : null}
    </>
  );
}
