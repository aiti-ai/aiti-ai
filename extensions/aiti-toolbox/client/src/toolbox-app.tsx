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
import { getLocale, tOr } from "./host-shim";
import {
  checkRegistryUpdates,
  installRegistryPackage,
  installedPackages,
  loadApps,
  loadTab,
  searchRegistry,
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

export function ToolboxPanel({ sessionId, cwd, onClose }: {
  sessionId: string | null;
  cwd: string | null;
  onClose: () => void;
}) {
  const isMobile = useIsMobile();
  const [tab, setTab] = useState<TabId>("tools");
  const [query, setQuery] = useState("");
  const [data, setData] = useState<Partial<Record<TabId, TabData>>>({});
  const [loadingTab, setLoadingTab] = useState<TabId | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [expanded, setExpanded] = useState<Set<string>>(new Set());
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [toast, setToast] = useState<string | null>(null);
  const [bodyView, setBodyView] = useState<{ key: string; text: string } | null>(null);
  const [bodyLoading, setBodyLoading] = useState(false);
  const [installed, setInstalled] = useState<Set<string>>(new Set());
  const [scope, setScope] = useState<"global" | "project">("global");
  const [installing, setInstalling] = useState<string | null>(null);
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

  // ── installed packages (registry "installed" marks + skills cross-reference) ──
  useEffect(() => {
    let cancelled = false;
    installedPackages(cwd).then((set) => { if (!cancelled) setInstalled(set); }).catch(() => { /* offline */ });
    return () => { cancelled = true; };
  }, [cwd, refreshKey]);

  // ── registry / actions search: debounced + Enter, never on an empty query
  //    (an empty Actions query is covered by the tab's own initial load = pinned set) ──
  useEffect(() => {
    if (tab !== "repo" && tab !== "apps") return;
    const q = query.trim();
    if (!q) return;
    let cancelled = false;
    const timer = setTimeout(() => {
      setLoadingTab(tab);
      const request = tab === "repo" ? searchRegistry(q) : loadApps(q);
      request
        .then((result) => { if (!cancelled) setData((prev) => ({ ...prev, [tab]: result })); })
        .catch((error) => {
          if (!cancelled) {
            setData((prev) => ({ ...prev, [tab]: { groups: [], error: String((error as Error)?.message ?? error) } }));
          }
        })
        .finally(() => { if (!cancelled) setLoadingTab((current) => (current === tab ? null : current)); });
    }, 350);
    return () => { cancelled = true; clearTimeout(timer); };
  }, [tab, query]);

  const current = data[tab];
  const groups = useMemo(() => {
    if (!current) return [];
    const q = query.trim().toLowerCase();
    // Registry results are already server-filtered; filtering again would hide valid hits.
    if (!q || tab === "repo") return current.groups;
    return current.groups
      .map((group) => ({
        ...group,
        nodes: group.nodes.filter((node) =>
          node.label.toLowerCase().includes(q) || node.search.toLowerCase().includes(q) || group.label.toLowerCase().includes(q)),
      }))
      .filter((group) => group.nodes.length > 0);
  }, [current, query, tab]);

  const allNodes = useMemo(() => groups.flatMap((group) => group.nodes), [groups]);
  const selected = useMemo(
    () => allNodes.find((node) => node.key === selectedKey) ?? allNodes[0] ?? null,
    [allNodes, selectedKey],
  );

  const refresh = useCallback(() => {
    setData((prev) => { const next = { ...prev }; delete next[tab]; return next; });
    setRefreshKey((n) => n + 1);
  }, [tab]);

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

  // ── detail block (shared by the desktop right column and the mobile accordion) ──
  const renderDetail = (node: ToolboxNode) => {
    const isRepo = node.meta.kind === "repo";
    const actions = buildActions(node.meta, {
      installed: isRepo && installed.has(node.meta.pkg ?? ""),
      status: node.status,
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

        {isRepo && !installed.has(node.meta.pkg ?? "") ? (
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
          {detail.rows.map((row) => (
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
                  const text = await detail.loadBody!();
                  setBodyView({ key: node.key, text });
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

  const bodyHeight = isMobile ? "calc(100dvh - 96px)" : 470;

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
            <input
              ref={searchRef}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter" && (tab === "repo" || tab === "apps")) {
                  const q = query.trim();
                  if (!q) return;
                  setLoadingTab(tab);
                  const request = tab === "repo" ? searchRegistry(q) : loadApps(q);
                  request
                    .then((result) => setData((prev) => ({ ...prev, [tab]: result })))
                    .catch((error) => setData((prev) => ({ ...prev, [tab]: { groups: [], error: String((error as Error)?.message ?? error) } })))
                    .finally(() => setLoadingTab((current) => (current === tab ? null : current)));
                }
              }}
              placeholder={tOr("tb.search.ph", "搜索…（名称 / 说明 / 分组）")}
              style={{
                flex: 1, minWidth: 0, height: 30, padding: "0 10px",
                background: "var(--bg)", border: "1px solid var(--border)",
                borderRadius: 8, color: "var(--text)", fontSize: 12.5, outline: "none",
              }}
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
          <div style={{ display: "flex", flex: 1, minHeight: 0, padding: 12, gap: 12 }}>
            {/* list column */}
            <div style={{
              flex: isMobile ? "1 1 100%" : "1 1 55%",
              minWidth: 0, minHeight: 0, overflowY: "auto",
              borderRight: isMobile ? "none" : "1px solid var(--border)",
              paddingRight: isMobile ? 0 : 10,
              height: bodyHeight,
            }}>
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
                  {current.note ?? tOr("tb.noMatch", "无匹配条目")}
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
                      <span style={{ opacity: 0.7 }}>{group.nodes.length}</span>
                    </button>
                    {!isCollapsed ? group.nodes.map((node) => {
                      const active = isMobile ? expanded.has(node.key) : node.key === (selected?.key ?? "");
                      return (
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
                    }) : null}
                  </div>
                );
              })}
            </div>

            {/* detail column (desktop only) */}
            {!isMobile ? (
              <div style={{ flex: "1 1 45%", minWidth: 0, minHeight: 0, overflowY: "auto", height: bodyHeight }}>
                {selected ? renderDetail(selected) : (
                  <div style={{ fontSize: 12, color: "var(--text-muted)" }}>{tOr("tb.noMatch", "无匹配条目")}</div>
                )}
              </div>
            ) : null}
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
