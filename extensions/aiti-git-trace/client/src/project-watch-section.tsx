/**
 * project-settings.section provider (plan §9.4): the watched-repos block inside
 * the session-manager "Project settings…" dialog. Lightweight embed — the full
 * watch panel (dock state machine) stays in panels.tsx; this section shares the
 * same storage via the watch REST surface, so both views stay in sync.
 * Add/remove here is the same watch list aiti-codehub consumes for hooks.
 */
import { useEffect, useState } from "react";
import { apiUrl, t } from "./host-shim";

interface WatchPath { path: string; repoRoot: string | null; origin?: string }

async function apiPost(path: string, body: Record<string, unknown>): Promise<any> {
  const r = await fetch(apiUrl(`/api/extensions/aiti-git-trace/${path}`), {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  return r.json().catch(() => null);
}

async function apiGet(path: string): Promise<any> {
  const r = await fetch(apiUrl(`/api/extensions/aiti-git-trace/${path}`));
  return r.json().catch(() => null);
}

export function ProjectWatchSection(props: { cwd?: string }) {
  const cwd = String(props?.cwd || "");
  const [paths, setPaths] = useState<WatchPath[]>([]);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [manual, setManual] = useState("");
  const [nogit, setNogit] = useState(false);

  const load = (): void => {
    if (!cwd) return;
    void (async () => {
      const d = await apiPost("workspace/resolve", { cwd });
      if (d?.ok) {
        setKey(String(d.key || ""));
        setNogit(Boolean(d.nogit));
        setPaths((d.config?.paths || []) as WatchPath[]);
      }
    })();
  };
  useEffect(() => { load(); }, [cwd]);

  const save = async (next: WatchPath[]): Promise<void> => {
    setBusy(true);
    try {
      const d = await apiPost("workspace", { key, paths: next, autoDiscover: true });
      if (d?.ok) setPaths((d.config?.paths || []) as WatchPath[]);
    } finally {
      setBusy(false);
    }
  };

  const addManual = async (): Promise<void> => {
    const p = manual.trim();
    if (!p || !key) return;
    setManual("");
    await save([...paths.filter((x) => x.path !== p), { path: p, repoRoot: null, origin: "user" }]);
  };

  /** Direct-child repo scan (same semantics as codehub's suggestion scan). */
  const scan = async (): Promise<void> => {
    if (!cwd || !key) return;
    setBusy(true);
    try {
      const d = await apiPost("watch/scan", { cwd }).catch(() => null);
      const found: string[] = Array.isArray(d?.repos) ? d.repos.map(String) : [];
      if (!found.length) return;
      const have = new Set(paths.map((p) => p.path));
      await save([...paths, ...found.filter((f) => !have.has(f)).map((f) => ({ path: f, repoRoot: null, origin: "user" as const }))]);
    } finally {
      setBusy(false);
    }
  };

  if (!cwd) return <div style={{ color: "var(--text-dim)", fontSize: 11.5 }}>…</div>;

  return (
    <div style={{ fontSize: 11.5, color: "var(--text)" }}>
      {paths.length === 0 ? <div style={{ color: "var(--text-dim)", padding: "3px 0" }}>{t("gt.watch.projectEmpty")}</div> : paths.map((p) => (
        <div key={p.path} style={{ display: "flex", alignItems: "center", gap: 6, padding: "3px 0", borderBottom: "1px solid var(--border)" }}>
          <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const, fontFamily: "var(--font-mono)" }}>
            {p.path}
            {!p.repoRoot ? <span style={{ color: "var(--text-dim)" }}> · {t("gt.watch.trackOnly")}</span> : null}
          </span>
          <button type="button" onClick={() => void save(paths.filter((x) => x.path !== p.path))} disabled={busy}
            style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 11, padding: "1px 4px" }}>✕</button>
        </div>
      ))}
      <div style={{ display: "flex", gap: 6, marginTop: 6, alignItems: "center" }}>
        <input
          value={manual} onChange={(e: any) => setManual(e.target.value)}
          placeholder={t("gt.watch.projectAddPlaceholder")} spellCheck={false}
          onKeyDown={(e: any) => { if (e.key === "Enter") void addManual(); }}
          style={{ flex: 1, minWidth: 0, height: 22, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: "var(--font-mono)", padding: "0 7px", outline: "none" }}
        />
        <button type="button" onClick={() => void addManual()} disabled={busy || !manual.trim()}
          style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: "var(--text)", borderRadius: 6, fontSize: 11, padding: "2px 8px", cursor: "pointer" }}>
          ＋ {t("gt.watch.projectAdd")}
        </button>
        <button type="button" onClick={() => void scan()} disabled={busy || nogit} title={nogit ? t("gt.watch.projectScanNogit") : undefined}
          style={{ border: "1px solid var(--border)", background: "var(--bg-hover)", color: nogit ? "var(--text-dim)" : "var(--text)", borderRadius: 6, fontSize: 11, padding: "2px 8px", cursor: busy || nogit ? "default" : "pointer", opacity: busy || nogit ? 0.6 : 1 }}>
          {t("gt.watch.projectScan")}
        </button>
      </div>
    </div>
  );
}
