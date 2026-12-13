/**
 * Project settings dialog (plan §9.4): the shell lives here (session-manager,
 * Projects ⋮ → "Project settings…"); the content comes from the cross-extension topic
 * `project-settings.section` — aiti-git-trace (watched repos) and aiti-codehub
 * (commit rule + hooks + session work items) register sections into it.
 *
 * The shell knows NO concrete extension: with no providers it renders an empty
 * shell (never an error). Lazy extensions are materialized once before the
 * topic snapshot (rev 6 #6) — otherwise their sections never appear.
 * Floating contract (drag/resize/persist) is delegated to aiti-float via
 * `data-ext-float`.
 */
import { useEffect, useState, useSyncExternalStore } from "react";
import { t, getTopicItems, ensureMaterialized } from "./host-shim";

export interface ProjectSettingsSection {
  id: string;
  order?: number;
  title?: string;
  render: (props: { cwd: string }) => unknown;
}

let openState: { open: boolean; cwd: string } = { open: false, cwd: "" };
const openSubs = new Set<() => void>();

function emitOpen(): void {
  for (const l of [...openSubs]) {
    try { l(); } catch { /* ignore */ }
  }
}

/** Open the dialog for a project (sidebar menu, session row menu, cross-extension
 * service `session-manager.projectSettings`). While already open it only retargets cwd. */
export function openProjectSettings(cwd?: string): void {
  openState = { open: true, cwd: cwd || openState.cwd };
  emitOpen();
}

export function closeProjectSettings(): void {
  openState = { ...openState, open: false };
  emitOpen();
}

/** Sidebar shell subscribes: whether the dialog is open and for which cwd. */
export function useProjectSettingsOpen(): { open: boolean; cwd: string } {
  return useSyncExternalStore(
    (cb) => { openSubs.add(cb); return () => { openSubs.delete(cb); }; },
    () => openState,
  );
}

export function ProjectSettingsDialog(p: { cwd?: string | null; onClose: () => void }) {
  const [cwd, setCwd] = useState<string>(p.cwd || "");
  const [sections, setSections] = useState<ProjectSettingsSection[]>([]);
  const [loading, setLoading] = useState(true);
  const [cwds, setCwds] = useState<string[]>([]);

  // An external request may retarget the project while the dialog is already open.
  useEffect(() => {
    if (p.cwd) setCwd(p.cwd);
  }, [p.cwd]);

  // Materialize the known providers, then snapshot the topic (read-once contract).
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        await Promise.allSettled([ensureMaterialized("aiti-codehub"), ensureMaterialized("aiti-git-trace")]);
      } catch { /* absent extensions are fine */ }
      if (cancelled) return;
      const items = getTopicItems<ProjectSettingsSection>("project-settings.section")
        .slice()
        .sort((a, b) => (a.order ?? 100) - (b.order ?? 100));
      setSections(items);
      setLoading(false);
    })();
    return () => { cancelled = true; };
  }, []);

  // Recent project cwds (picker): from the sessions the sidebar already knows is
  // heavy — keep it simple: the current cwd plus the session list passed by props
  // is not available here, so the selector offers the current project only when
  // no other sources registered (§9.4 selector narrows as producers grow).
  useEffect(() => {
    if (cwd) setCwds((prev) => (prev.includes(cwd) ? prev : [cwd, ...prev].slice(0, 8)));
  }, [cwd]);

  const hooksTotal = sections.length; // section count is what the shell can honestly count

  return (
    <div
      onClick={(e) => { if (e.target === e.currentTarget) p.onClose(); }}
      style={{ position: "fixed", inset: 0, zIndex: 900, background: "rgba(0,0,0,0.35)", display: "flex", alignItems: "center", justifyContent: "center" }}
    >
      <div
        data-ext-float="1" data-ext-float-full="1" data-ext-float-keepmask="1"
        data-ext-float-key="sm.project-settings" data-ext-float-w={720} data-ext-float-h={560} data-ext-float-min-h={320}
        onClick={(e) => e.stopPropagation()}
        style={{ width: 720, height: 560, maxWidth: "94vw", maxHeight: "84vh", display: "flex", flexDirection: "column", borderRadius: 10, background: "var(--bg)", border: "1px solid var(--border)", boxShadow: "0 14px 36px color-mix(in srgb, var(--text) 16%, transparent)", fontSize: 12, color: "var(--text)" }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 12px", borderBottom: "1px solid var(--border)", fontWeight: 600 }}>
          {t("sm.projectSettings")}
          <span style={{ color: "var(--text-dim)", fontSize: 10.5, fontFamily: "var(--font-mono)", fontWeight: 400, flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" as const }}>{cwd}</span>
          <button type="button" onClick={p.onClose} aria-label="✕"
            style={{ border: "none", background: "none", color: "var(--text-dim)", cursor: "pointer", fontSize: 12, padding: "2px 4px" }}>✕</button>
        </div>
        <div style={{ padding: "6px 12px", borderBottom: "1px solid var(--border)", display: "flex", gap: 8, alignItems: "center" }}>
          <span style={{ color: "var(--text-dim)", fontSize: 11 }}>{t("sm.projectSettingsProject")}</span>
          <input
            value={cwd}
            onChange={(e) => setCwd(e.target.value)}
            placeholder="/path/to/project"
            spellCheck={false}
            style={{ flex: 1, minWidth: 0, height: 24, boxSizing: "border-box" as const, background: "var(--bg-hover)", border: "1px solid var(--border)", borderRadius: 6, color: "var(--text)", fontSize: 11, fontFamily: "var(--font-mono)", padding: "0 8px", outline: "none" }}
          />
          <span style={{ color: "var(--text-dim)", fontSize: 10.5 }}>{t("sm.projectSettingsSections", { count: hooksTotal })}</span>
        </div>
        <div style={{ flex: "1 1 auto", minHeight: 0, overflowY: "auto", padding: "8px 12px" }}>
          {loading ? (
            <div style={{ color: "var(--text-dim)", padding: "8px 0" }}>…</div>
          ) : sections.length === 0 ? (
            <div style={{ color: "var(--text-dim)", padding: "8px 0" }}>{t("sm.projectSettingsEmpty")}</div>
          ) : sections.map((s) => (
            <div key={s.id} style={{ marginBottom: 12 }}>
              {s.title ? <div style={{ fontWeight: 600, fontSize: 11.5, marginBottom: 4, color: "var(--text-muted)" }}>{s.title}</div> : null}
              <div data-project-section={s.id}>{s.render({ cwd }) as any}</div>
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
