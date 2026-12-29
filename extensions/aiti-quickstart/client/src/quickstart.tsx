/**
 * aiti-quickstart · quickstart — component layer (JSX; host render primitives come from host-shim).
 *
 * Surfaces + actions (v2, plan docs/aiti-quickstart-hub-plan.md §4):
 *   - GuideWidget: the state-machine start card — fresh (no cwd, no history) = big-button flow
 *     (get a workspace / configure models); hasWorkspace (workspace, no model) = last-workspace
 *     chips + configure-model guidance; full = the v1 four-step card. Its id stays "guide" so
 *     the host widget preference survives.
 *   - ShortcutsWidget: shortcuts card (8 items: new session / send / new line / stop +
 *     @ / slash / history recall).
 *   - RuntimeWidget: the "while it runs" concept card (fork / side chat / steer / follow-up /
 *     continue; icons mirror the host streaming button row).
 *   - ExamplesWidget: same as v1.
 *   - Built-in demo projects: step 6 on the guide card + a card on the no-workspace
 *     fresh screen + a chip on the start card, all opening the same find-or-release
 *     dialog (the sidebar/app-center filler and footer entry were removed 2026-12-07).
 *   - WorkspacePickerAcquireEntry: Workspace dropdown action row (opens the Hub).
 *   - openWorkspaceHub / openModelConfig: Hub and model-config deep links (wizard service →
 *     window global → pi-web.ui setSettingsSection semi-private fallback → toast).
 *
 * extra is read-only data (slot-extra red line): widgets receive { cwd, isMobile, area };
 * every action goes through a service.
 */
import { useState, useEffect, t, extSvc, apiUrl, onExtServiceChange, ensureMaterialized } from "./host-shim";
import { buildShortcutRows, type ShortcutRow } from "./quickstart-logic";
import { MenuActionRow } from "@aiti-ai/ext-shared/menu-row";
import { dedupeFetch } from "@aiti-ai/ext-shared/dedupe-fetch";
import { deriveOnboardingState, splitKbdHint, RUNTIME_ROWS, assembleExampleChips, appendToComposer, normalizeExamplesConfig, shuffle, type ExamplesMode, type ExampleChip, type ExamplePromptItem, type OnboardingState } from "./quickstart-logic";
import { openDemoProjects } from "./demo-projects";
import { openFreeModels } from "./model-nav";

/* ── Shared styles (CSS vars with fallbacks, same card idiom as app-center; compacted
 *   2026-11-12; on 2026-11-15 the host's top region became flex-adaptive — it eats all the
 *   empty space above the composer, cards keep their natural height stacked at the top and
 *   the whitespace stays below; short windows scroll inside via overflowY) ── */
const cardStyle: Record<string, unknown> = {
  width: "100%",
  height: "100%",
  display: "flex",
  flexDirection: "column",
  gap: 2,
  padding: "3px 10px",
  border: "1px solid var(--border, #3a3a3a)",
  borderRadius: 10,
  boxSizing: "border-box",
  overflow: "hidden",
  fontFamily: "inherit",
};
const titleStyle: Record<string, unknown> = {
  display: "flex",
  alignItems: "center",
  gap: 6,
  fontSize: 12,
  fontWeight: 600,
  color: "var(--text, #ddd)",
  flexShrink: 0,
};
const chipBase: Record<string, unknown> = {
  display: "inline-flex",
  alignItems: "center",
  gap: 5,
  border: "1px solid var(--border, #3a3a3a)",
  borderRadius: 999,
  padding: "1px 8px",
  fontSize: 10.5,
  color: "var(--text-muted, #999)",
  background: "none",
  cursor: "pointer",
  fontFamily: "inherit",
  transition: "border-color 0.12s, color 0.12s, background 0.12s",
};
const primaryBtn: Record<string, unknown> = {
  display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 6,
  border: "1px solid var(--accent, #2563eb)", borderRadius: 8, padding: "6px 12px",
  background: "none", color: "var(--accent, #2563eb)", cursor: "pointer",
  fontSize: 12, fontFamily: "inherit", transition: "background 0.12s",
};

/** lucide folder-plus — the same icon as the host's "add folder to sidebar" (system icon
 *  language: acquire/add a workspace; rocket keeps the guide title/footer brand slot, the
 *  "get a workspace" action always uses this one). */
function FolderPlusIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path d="M4 20h16a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13c0 1.1.9 2 2 2Z" />
      <line x1="12" y1="10" x2="12" y2="16" />
      <line x1="9" y1="13" x2="15" y2="13" />
    </svg>
  );
}

function RocketIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ color: "var(--accent, #2563eb)", flexShrink: 0 }}>
      <path d="M4.5 16.5c-1.5 1.26-2 5-2 5s3.74-.5 5-2c.71-.84.7-2.13-.09-2.91a2.18 2.18 0 0 0-2.91-.09z" />
      <path d="m12 15-3-3a22 22 0 0 1 2-3.95A12.88 12.88 0 0 1 22 2c0 2.72-.78 7.5-6 11a22.35 22.35 0 0 1-4 2z" />
      <path d="M9 12H4s.55-3.03 2-4c1.62-1.08 5 0 5 0" />
      <path d="M12 15v5s3.03-.55 4-2c1.08-1.62 0-5 0-5" />
    </svg>
  );
}

/* ── cwd source collection ([URL rule] no URL source) ── */

function readTabCwd(): string | null {
  try {
    const raw = window.sessionStorage.getItem("pi-web:tab-open-session");
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { kind?: string; cwd?: string };
    return parsed?.kind === "new" && typeof parsed.cwd === "string" ? parsed.cwd : null;
  } catch {
    return null;
  }
}

function readSessionCwd(): string | null {
  try {
    const v = (window as unknown as { __piWebCwd?: string | null }).__piWebCwd;
    return typeof v === "string" ? v : null;
  } catch {
    return null;
  }
}

interface RecentProjectRow { cwd?: string; projectRoot?: string | null; modified?: string }

/** Deduplicated recent project roots (`/api/sessions?projects=1&summary=1`). Hosts that
 *  predate the param ignore it and answer the full sessions list, which derives the
 *  same roots — keeps the extension working across host versions. */
async function fetchRecentProjectRows(): Promise<RecentProjectRow[]> {
  const res = await dedupeFetch(apiUrl("/api/sessions?projects=1&summary=1"), { headers: { accept: "application/json" } });
  const d = (await res.json()) as { projects?: Array<{ root?: string; modified?: string }>; sessions?: RecentProjectRow[] };
  if (Array.isArray(d.projects)) return d.projects.map((p) => ({ projectRoot: p.root, modified: p.modified }));
  return d.sessions ?? [];
}

/* ── navigation actions ── */

/** Open the Workspace Hub (shared by the start card / filler / dropdown action row; entry.tsx registers it as the aiti-quickstart.open service). */
export function openWorkspaceHub(): void {
  try { window.dispatchEvent(new CustomEvent("aiti-quickstart:open-hub")); } catch { /* ignore */ }
}

/** Model-config deep link: wizard openTab("add") → window.__aitiModelWizardOpenTab →
 *  pi-web.ui.get("setSettingsSection")("models") (the host runtime set registers it but it is not
 *  in the documented HOST_UI_FIELDS contract — semi-private fallback; if the host narrows it,
 *  fall back to a toast) → toast. */
export function openModelConfig(): void {
  try {
    const wizard = extSvc<(tab?: string) => void>("aiti-model-wizard.openTab");
    if (typeof wizard === "function") { wizard("add"); return; }
  } catch { /* ignore */ }
  try {
    const g = (window as unknown as { __aitiModelWizardOpenTab?: (tab?: string) => void }).__aitiModelWizardOpenTab;
    if (typeof g === "function") { g("add"); return; }
  } catch { /* ignore */ }
  try {
    const ui = extSvc<{ get: (name: string) => unknown }>("pi-web.ui");
    const setSection = ui?.get?.("setSettingsSection") as ((s: string) => void) | undefined;
    if (typeof setSection === "function") { setSection("models"); return; }
  } catch { /* ignore */ }
  try { extSvc<{ show: (msg: string) => void }>("pi-web.toast")?.show?.(t("qs.start.modelMissing")); } catch { /* ignore */ }
}

/* ── state gathering hook (shared by the start card / filler v2) ── */

interface Vitals { cwd: string | null; recentRootCount: number; modelCount: number; ready: boolean; modelsOk: boolean }

/* Per-cwd micro-cache for the vitals model count. The scan() effect re-runs on
 * sessions-changed / visibilitychange / models-changed, and during the boot window
 * those fire several times for the same cwd — each pass used to POST /api/models
 * again (4 POSTs measured on a single page load, two of them byte-identical).
 * TTL covers the boot/reload window; the models-changed invalidation keeps the
 * count honest across real config edits. Failed fetches are never cached. */
const VITALS_MODELS_TTL_MS = 15_000;
let vitalsModelsCache: { cwd: string; at: number; count: number } | null = null;
let vitalsModelsFlight: Promise<{ count: number; ok: boolean }> | null = null;
try { window.addEventListener("pi-web:models-changed", () => { vitalsModelsCache = null; }); } catch { /* ignore */ }

function fetchVitalsModels(cwdKey: string): Promise<{ count: number; ok: boolean }> {
  const hit = vitalsModelsCache;
  if (hit && hit.cwd === cwdKey && Date.now() - hit.at < VITALS_MODELS_TTL_MS) {
    return Promise.resolve({ count: hit.count, ok: true });
  }
  if (vitalsModelsFlight) return vitalsModelsFlight;
  vitalsModelsFlight = fetch(apiUrl("/api/models"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ cwd: cwdKey || undefined }) })
    .then(async (res) => {
      const d = (await res.json()) as { modelList?: unknown[] };
      // modelsOk means the probe succeeded (response carries a modelList array) — on
      // failure the UI must not claim "no models configured" (2026-11-07 user capture:
      // a bare relative fetch 404'd under trailing-slash-less /dev → always 0 → false
      // claim; switched to apiUrl).
      if (res.ok && Array.isArray(d.modelList)) {
        vitalsModelsCache = { cwd: cwdKey, at: Date.now(), count: d.modelList.length };
        return { count: d.modelList.length, ok: true };
      }
      return { count: 0, ok: false };
    })
    .catch(() => ({ count: 0, ok: false }))
    .finally(() => { vitalsModelsFlight = null; });
  return vitalsModelsFlight;
}

function useVitals(cwdFromExtra?: string | null): Vitals {
  const [vitals, setVitals] = useState<Vitals>({ cwd: cwdFromExtra ?? null, recentRootCount: 0, modelCount: 0, ready: false, modelsOk: false });
  useEffect(() => {
    let alive = true;
    const scan = async () => {
      // cwd: slot extra (live on the welcome page) first, then tab-session / session cwd
      const cwd = (cwdFromExtra && cwdFromExtra.trim()) || readTabCwd() || readSessionCwd();
      let recentRootCount = 0;
      let modelCount = 0;
      let modelsOk = false;
      try {
        const roots = new Set<string>();
        for (const s of await fetchRecentProjectRows()) {
          const r = (s.projectRoot && String(s.projectRoot).trim()) || (s.cwd && String(s.cwd).trim()) || "";
          if (r) roots.add(r);
        }
        recentRootCount = roots.size;
      } catch { /* ignore */ }
      try {
        const m = await fetchVitalsModels(cwd ?? "");
        modelCount = m.count;
        modelsOk = m.ok;
      } catch { /* ignore */ }
      if (alive) setVitals({ cwd: cwd ?? null, recentRootCount, modelCount, ready: true, modelsOk });
    };
    void scan();
    const refresh = () => { void scan(); };
    try {
      window.addEventListener("pi-web:models-changed", refresh);
      window.addEventListener("pi-web:sessions-changed", refresh);
      document.addEventListener("visibilitychange", refresh);
    } catch { /* ignore */ }
    return () => {
      alive = false;
      try {
        window.removeEventListener("pi-web:models-changed", refresh);
        window.removeEventListener("pi-web:sessions-changed", refresh);
        document.removeEventListener("visibilitychange", refresh);
      } catch { /* ignore */ }
    };
  }, [cwdFromExtra]);
  return vitals;
}

/* ── welcome-page widgets ── */

const FULL_STEP_KEYS = ["qs.step1", "qs.step2", "qs.step3", "qs.step4", "qs.step5", "qs.step6", "qs.step7"] as const;
/** devtools 5-minute guide (step 5's external link target; live aiti.pw address). */
const QUICKSTART_DOC_URL = "https://aiti.pw/devtools/quick-start.html";
const STEP_DOC_KEY = "qs.step5";
/** Step 6: release the built-in demo projects into <documents>/aiti-projects. */
const DEMO_STEP_KEY = "qs.step6";
/** Step 7: community free-model plugins → Model Wizard's free tab (no API key needed). */
const FREE_STEP_KEY = "qs.step7";
const DEMO_DOC_URL = "https://aiti.pw/guide/demo-projects.html";
const EXTENSIONS_URL = "https://aiti.pw/extensions/";

function openExternal(url: string): void {
  try { window.open(url, "_blank", "noopener"); } catch { /* ignore */ }
}
const stepNumStyle: Record<string, unknown> = {
  display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0,
  width: 16, height: 16, borderRadius: 999, fontSize: 10.5, fontWeight: 600,
  color: "var(--accent, #2563eb)", border: "1px solid var(--accent, #2563eb)",
};
const stepLabelStyle: Record<string, unknown> = { fontSize: 11, color: "var(--text-muted, #999)", lineHeight: 1.35, minWidth: 0 };
function openQuickstartDoc(): void {
  try { window.open(QUICKSTART_DOC_URL, "_blank", "noopener"); } catch { /* ignore */ }
}
/** lucide crosshair (same outline as aiti-client's InspectButton) — the step-5 page-debug icon. */
function CrosshairIcon({ size = 12, color }: { size?: number; color?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color || "currentColor"} strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      <circle cx="12" cy="12" r="10" />
      <line x1="22" x2="18" y1="12" y2="12" />
      <line x1="6" x2="2" y1="12" y2="12" />
      <line x1="12" x2="12" y1="6" y2="2" />
      <line x1="12" x2="12" y1="22" y2="18" />
    </svg>
  );
}
/** lucide gift — step 7 free-models entry (same icon as the wizard's free tab). */
function GiftIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      <rect x="3" y="8" width="18" height="4" rx="1" />
      <path d="M12 8v13" />
      <path d="M19 12v7a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2v-7" />
      <path d="M7.5 8a2.5 2.5 0 0 1 0-5A4.8 8 0 0 1 12 8a4.8 8 0 0 1 4.5-5 2.5 2.5 0 0 1 0 5" />
    </svg>
  );
}

/** lucide package (box) — step 6 demo entry icon. */
function BoxIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path d="m7.5 4.27 9 5.15" />
      <path d="M21 8a2 2 0 0 0-1-1.73l-7-4a2 2 0 0 0-2 0l-7 4A2 2 0 0 0 3 8v8a2 2 0 0 0 1 1.73l7 4a2 2 0 0 0 2 0l7-4A2 2 0 0 0 21 16Z" />
      <path d="m3.3 7 8.7 5 8.7-5" />
      <path d="M12 22V12" />
    </svg>
  );
}

/** One step row: plain text for normal steps; qs.step5 is clickable (the devtools feature
 *  slot) and spans the full width (grid-column: 1/-1, so a two-column cell cannot crowd it),
 *  crosshair icon + opens the aiti.pw 5-minute guide in a new window. */
function StepRow({ k, num }: { k: string; num: number }) {
  const [hov, setHov] = useState(false);
  if (k === FREE_STEP_KEY) {
    return (
      <div
        title={t("qs.step7.title")}
        role="button"
        tabIndex={0}
        onClick={openFreeModels}
        onKeyDown={(e: any) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openFreeModels(); } }}
        onMouseEnter={() => setHov(true)}
        onMouseLeave={() => setHov(false)}
        style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, cursor: "pointer", borderRadius: 6, outline: "none", gridColumn: "1 / -1", whiteSpace: "nowrap" }}
      >
        <span style={stepNumStyle}>{num}</span>
        <span style={{ ...stepLabelStyle, display: "inline-flex", alignItems: "center", gap: 5, color: hov ? "var(--accent, #2563eb)" : (stepLabelStyle.color as string), overflow: "hidden", textOverflow: "ellipsis" }}>
          <GiftIcon size={12} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", minWidth: 0, flexShrink: 1 }}>{t(k)}</span>
        </span>
      </div>
    );
  }
  if (k === DEMO_STEP_KEY) {
    return (
      <div
        title={t("qs.step6.title")}
        role="button"
        tabIndex={0}
        onClick={openDemoProjects}
        onKeyDown={(e: any) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openDemoProjects(); } }}
        onMouseEnter={() => setHov(true)}
        onMouseLeave={() => setHov(false)}
        style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, cursor: "pointer", borderRadius: 6, outline: "none", gridColumn: "1 / -1", whiteSpace: "nowrap" }}
      >
        <span style={stepNumStyle}>{num}</span>
        <span style={{ ...stepLabelStyle, display: "inline-flex", alignItems: "center", gap: 5, color: hov ? "var(--accent, #2563eb)" : (stepLabelStyle.color as string), overflow: "hidden", textOverflow: "ellipsis" }}>
          <BoxIcon size={12} />
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", minWidth: 0, flexShrink: 1 }}>{t(k)}</span>
        </span>
      </div>
    );
  }
  if (k !== STEP_DOC_KEY) {
    return (
      <div style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0 }}>
        <span style={stepNumStyle}>{num}</span>
        <span style={stepLabelStyle}>{t(k)}</span>
      </div>
    );
  }
  return (
    <div
      title={t("qs.step5.title")}
      role="button"
      tabIndex={0}
      onClick={openQuickstartDoc}
      onKeyDown={(e: any) => { if (e.key === "Enter" || e.key === " ") { e.preventDefault(); openQuickstartDoc(); } }}
      onMouseEnter={() => setHov(true)}
      onMouseLeave={() => setHov(false)}
      style={{ display: "flex", alignItems: "center", gap: 8, minWidth: 0, cursor: "pointer", borderRadius: 6, outline: "none", gridColumn: "1 / -1", whiteSpace: "nowrap" }}
    >
      <span style={stepNumStyle}>{num}</span>
      <span style={{ ...stepLabelStyle, display: "inline-flex", alignItems: "center", gap: 5, color: hov ? "var(--accent, #2563eb)" : (stepLabelStyle.color as string), overflow: "hidden", textOverflow: "ellipsis" }}>
        <CrosshairIcon size={12} color={hov ? "var(--accent, #2563eb)" : "var(--text-muted, #999)"} />
        <span style={{ overflow: "hidden", textOverflow: "ellipsis", minWidth: 0, flexShrink: 1 }}>{t(k)}</span>
      </span>
    </div>
  );
}
/** 9 base shortcut items (4 columns ×3 rows on desktop, 2 columns on mobile): base rows
 *  (session / double-Shift search / send / newline / stop) + input rows (@, /, history recall).
 *  The card appends the live model row and the manager row when they can work.
 *  Semantics follow the host's ChatInput handleKeyDown. */
const SHORTCUT_KEYS = [
  "qs.sc.newSession", "qs.sc.shiftShift", "qs.sc.enter", "qs.sc.shiftEnter", "qs.sc.escStop",
  "qs.sc.at", "qs.sc.slash", "qs.sc.upRecall", "qs.sc.upHistory",
] as const;
const EXAMPLE_KEYS = ["qs.ex.1", "qs.ex.2", "qs.ex.3", "qs.ex.4", "qs.ex.5", "qs.ex.6", "qs.ex.7", "qs.ex.8"] as const;

/** "Try asking" settings-changed event (the widget settings panel broadcasts after saving; the card listens and reloads — event-driven, no polling). */
const EXAMPLES_CHANGED_EVENT = "aiti-quickstart:examples-changed";

/** Favourites suggest endpoint (aiti-prompts runs its server from startup, so the API is immune to lazy materialization). */
function fetchPromptsSuggest(limit: number): Promise<ExamplePromptItem[]> {
  return fetch(apiUrl(`/api/extensions/aiti-prompts/prompts/suggest?limit=${limit}`), { headers: { accept: "application/json" } })
    .then((r) => (r.ok ? (r.json() as Promise<{ results?: ExamplePromptItem[] }>) : null))
    .then((d) => (Array.isArray(d?.results) ? d!.results : []))
    .catch(() => []);
}

function fetchExamplesConfig(): Promise<{ mode: ExamplesMode; maxChips: number }> {
  return fetch(apiUrl("/api/extensions/aiti-quickstart/examples/config"), { headers: { accept: "application/json" } })
    .then((r) => (r.ok ? (r.json() as Promise<{ config?: unknown }>) : null))
    .then((d) => normalizeExamplesConfig(d?.config))
    .catch(() => normalizeExamplesConfig(null));
}

/** "Recent workspaces" chip data: two merged sources — roots derived from /api/sessions
 *  (distinct projectRoot) + the extension's workspace history (directories acquired before any
 *  session exists are still recorded). With sessions alone, a user who acquired a workspace but
 *  has not sent a message lands on the Get started page after a refresh with no way forward
 *  (the sidebar's auto-select also needs a non-empty session list) — the history source closes
 *  that loop (2026-11-15). */
function useRecentRoots(): Array<{ root: string; name: string }> {
  const [roots, setRoots] = useState<Array<{ root: string; name: string }>>([]);
  useEffect(() => {
    let alive = true;
    const scan = async () => {
      const best = new Map<string, number>();
      try {
        for (const s of await fetchRecentProjectRows()) {
          const r = (s.projectRoot && String(s.projectRoot).trim()) || (s.cwd && String(s.cwd).trim()) || "";
          if (!r) continue;
          const tm = s.modified ? Date.parse(s.modified) : 0;
          if ((best.get(r) ?? -1) < tm) best.set(r, tm);
        }
      } catch { /* ignore */ }
      try {
        const res = await fetch(apiUrl("/api/extensions/aiti-quickstart/workspace/history"), { headers: { accept: "application/json" } });
        const d = (await res.json()) as { ok?: boolean; workspaces?: Array<{ root?: string; time?: number }> };
        for (const w of d.workspaces ?? []) {
          const r = (w.root && String(w.root).trim()) || "";
          if (!r) continue;
          const tm = typeof w.time === "number" ? w.time : 0;
          if ((best.get(r) ?? -1) < tm) best.set(r, tm);
        }
      } catch { /* ignore */ }
      const list = [...best.entries()].sort((x, y) => y[1] - x[1]).slice(0, 3)
        .map(([root]) => ({ root, name: root.split(/[\\/]/).filter(Boolean).pop() ?? root }));
      if (alive) setRoots(list);
    };
    void scan();
    const refresh = () => { void scan(); };
    try { window.addEventListener("pi-web:sessions-changed", refresh); } catch { /* ignore */ }
    return () => { alive = false; try { window.removeEventListener("pi-web:sessions-changed", refresh); } catch { /* ignore */ } };
  }, []);
  return roots;
}

function StepChip({ label }: { label: string }) {
  return <span style={{ ...chipBase, cursor: "default" }}>{label}</span>;
}

/** Getting-started card (top, w8 h2): the tri-state machine. Its id stays "guide" to keep the host preference. */
export function GuideWidget(props: { cwd?: string | null; isMobile?: boolean; area?: string }) {
  const isMobile = props.isMobile === true;
  const vitals = useVitals(props.cwd ?? null);
  const recents = useRecentRoots(); // top-level hook call (used inside the hasWorkspace branch)
  const importReady = useImportServiceReady();
  const state: OnboardingState = vitals.ready
    ? deriveOnboardingState({ cwd: vitals.cwd, recentRootCount: vitals.recentRootCount, modelCount: vitals.modelCount })
    : "full"; // render full (v1 shape) until data arrives, switch when ready — zero-flash cost is acceptable

  const head = (
    <div style={{ ...titleStyle, justifyContent: "space-between" }}>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
        <RocketIcon />{t("qs.guideTitle")}
      </span>
      <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-dim, #888)" }}>{t("qs.guideHint")}</span>
    </div>
  );

  if (state === "fresh") {
    return (
      <div style={cardStyle}>
        {head}
        <div style={{ fontSize: 12, color: "var(--text-muted, #999)", flexShrink: 0 }}>{t("qs.start.subtitle")}</div>
        <div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: isMobile ? "column" : "row", gap: 8, alignItems: "center", justifyContent: "center" }}>
          <button type="button" style={{ ...primaryBtn, flex: isMobile ? undefined : 1, maxWidth: 280 }} onClick={openWorkspaceHub}
            onMouseEnter={(e: any) => { e.currentTarget.style.background = "var(--bg-selected, #2a2a2a)"; }}
            onMouseLeave={(e: any) => { e.currentTarget.style.background = "none"; }}>
            <RocketIcon size={12} />
            <span style={{ display: "inline-flex", flexDirection: "column", alignItems: "flex-start", lineHeight: 1.3 }}>
              <span>{t("qs.start.acquire")}</span>
              <span style={{ fontSize: 10, color: "var(--text-dim, #888)" }}>{t("qs.start.acquireHint")}</span>
            </span>
          </button>
          <button type="button" style={{ ...primaryBtn, flex: isMobile ? undefined : 1, maxWidth: 280 }} onClick={openModelConfig}
            onMouseEnter={(e: any) => { e.currentTarget.style.background = "var(--bg-selected, #2a2a2a)"; }}
            onMouseLeave={(e: any) => { e.currentTarget.style.background = "none"; }}>
            <span style={{ display: "inline-flex", flexDirection: "column", alignItems: "flex-start", lineHeight: 1.3 }}>
              <span>{t("qs.start.configureModel")}</span>
              <span style={{ fontSize: 10, color: "var(--text-dim, #888)" }}>{t("qs.start.modelMissing")}</span>
            </span>
          </button>
          {importReady ? (
            <button type="button" style={{ ...primaryBtn, flex: isMobile ? undefined : 1, maxWidth: 280 }} onClick={openModelsImport} title={t("qs.start.importModelsTitle")}
              onMouseEnter={(e: any) => { e.currentTarget.style.background = "var(--bg-selected, #2a2a2a)"; }}
              onMouseLeave={(e: any) => { e.currentTarget.style.background = "none"; }}>
              <ImportIcon />
              <span style={{ display: "inline-flex", flexDirection: "column", alignItems: "flex-start", lineHeight: 1.3 }}>
                <span>{t("qs.start.importModels")}</span>
                <span style={{ fontSize: 10, color: "var(--text-dim, #888)" }}>{t("qs.start.importModelsHint")}</span>
              </span>
            </button>
          ) : null}
        </div>
        {/* Free models: zero-key first test drive (blank instance has no model at all yet). */}
        <button type="button" onClick={openFreeModels} title={t("qs.step7.title")}
          style={{
            display: "flex", alignItems: "center", gap: 6, flexShrink: 0, alignSelf: isMobile ? "stretch" : "center",
            padding: "5px 10px", border: "1px dashed var(--border, #3a3a3a)", borderRadius: 8,
            background: "none", color: "var(--text-muted, #999)", cursor: "pointer",
            fontSize: 11, fontFamily: "inherit", textAlign: "left", transition: "border-color 0.12s, color 0.12s",
          }}
          onMouseEnter={(e: any) => { e.currentTarget.style.borderColor = "var(--accent, #2563eb)"; e.currentTarget.style.color = "var(--accent, #2563eb)"; }}
          onMouseLeave={(e: any) => { e.currentTarget.style.borderColor = "var(--border, #3a3a3a)"; e.currentTarget.style.color = "var(--text-muted, #999)"; }}>
          <GiftIcon size={12} />
          <span style={{ flex: 1, minWidth: 0 }}>{t("qs.free.fresh")}</span>
          <span style={{ color: "var(--accent, #2563eb)", flexShrink: 0 }}>{t("qs.free.cta")} →</span>
        </button>
        <div style={{ display: "flex", flexWrap: "wrap", gap: 6, flexShrink: 0 }}>
          <StepChip label={t("qs.start.step.workspace")} />
          <StepChip label={t("qs.start.step.model")} />
          <StepChip label={t("qs.start.step.msg")} />
        </div>
      </div>
    );
  }

  if (state === "hasWorkspace") {
    return (
      <div style={cardStyle}>
        {head}
        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", flexShrink: 0 }}>
          <span style={{ fontSize: 11.5, color: "var(--text-dim, #888)" }}>{t("qs.start.recent")}</span>
          {recents.map((r) => (
            <button key={r.root} type="button" style={chipBase}
              onClick={() => { try { extSvc<{ setCwd: (p: string) => void }>("pi-web.newSession")?.setCwd?.(r.root); } catch { /* ignore */ } }}
              onMouseEnter={(e: any) => { e.currentTarget.style.borderColor = "var(--accent, #2563eb)"; e.currentTarget.style.color = "var(--accent, #2563eb)"; }}
              onMouseLeave={(e: any) => { e.currentTarget.style.borderColor = "var(--border, #3a3a3a)"; e.currentTarget.style.color = "var(--text-muted, #999)"; }}>
              {r.name}
            </button>
          ))}
          <button type="button" style={{ ...chipBase, borderColor: "var(--accent, #2563eb)", color: "var(--accent, #2563eb)" }}
            title={t("qs.step6.title")} onClick={openDemoProjects}>
            🎲 {t("qs.demo.chip")}
          </button>
          <button type="button" style={chipBase} title={t("qs.step7.title")} onClick={openFreeModels}>
            <GiftIcon size={11} /> {t("qs.free.chip")}
          </button>
          {vitals.modelsOk && vitals.modelCount === 0 ? (
            <>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 11, color: "var(--text-dim, #888)" }}>
                ● {t("qs.start.modelMissing")}
              </span>
              <button type="button" style={{ ...chipBase, borderColor: "var(--accent, #2563eb)", color: "var(--accent, #2563eb)" }} onClick={openModelConfig}>
                {t("qs.start.configureModel")}
              </button>
              {importReady ? (
                <button type="button" style={{ ...chipBase, borderColor: "var(--accent, #2563eb)", color: "var(--accent, #2563eb)" }} onClick={openModelsImport} title={t("qs.start.importModelsTitle")}>
                  <ImportIcon />
                  <span>{t("qs.start.importModels")}</span>
                </button>
              ) : null}
            </>
          ) : null}
        </div>
        <div style={{ flex: 1, minHeight: 0, display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: "3px 12px", alignContent: "center" }}>
          {FULL_STEP_KEYS.slice(2).map((key, i) => (
            <StepRow key={key} k={key} num={i + 3} />
          ))}
        </div>
      </div>
    );
  }

  // full: four-step card + title-row icon actions (2026-11-15: action chips folded into
  // icon-only title-row actions + tooltips, hint kept — the short-window top region no longer
  // clips the third card; within the 820px wide row title + 3 chips + hint still fit)
  const iconChip = (icon: any, title: string, onClick: () => void, key: string) => ( // any: rendered as JSX child
    <button key={key} type="button" title={title} aria-label={title} onClick={onClick}
      style={{
        display: "inline-flex", alignItems: "center", justifyContent: "center",
        width: 24, height: 20, flexShrink: 0, border: "1px solid var(--border, #3a3a3a)",
        borderRadius: 6, background: "none", color: "var(--text-muted, #999)",
        cursor: "pointer", padding: 0,
      }}
      onMouseEnter={(e: any) => { e.currentTarget.style.borderColor = "var(--accent, #2563eb)"; e.currentTarget.style.color = "var(--accent, #2563eb)"; }}
      onMouseLeave={(e: any) => { e.currentTarget.style.borderColor = "var(--border, #3a3a3a)"; e.currentTarget.style.color = "var(--text-muted, #999)"; }}>
      {icon}
    </button>
  );
  const headFull = (
    <div style={{ ...titleStyle, justifyContent: "space-between" }}>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
        <RocketIcon />{t("qs.guideTitle")}
      </span>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 5 }}>
        {iconChip(<FolderPlusIcon />, t("qs.open.hub"), openWorkspaceHub, "hub")}
        {iconChip(<CpuIcon />, t("qs.start.configureModel"), openModelConfig, "model")}
        {importReady ? iconChip(<ImportIcon />, t("qs.start.importModels"), openModelsImport, "import") : null}
        {/* hint kept on desktop (helps discover the ⚙ panel); on small screens the title row is
            narrow, hide it to avoid crowding (the ⚙ panel is still reachable from the edit row) */}
        {!isMobile && <span style={{ fontSize: 11, fontWeight: 400, color: "var(--text-dim, #888)", marginLeft: 2 }}>{t("qs.guideHint")}</span>}
      </span>
    </div>
  );
  return (
    <div style={cardStyle}>
      {headFull}
      <div style={{ flex: 1, minHeight: 0, display: "grid", gridTemplateColumns: isMobile ? "1fr" : "1fr 1fr", gap: "3px 12px", alignContent: "center" }}>
        {FULL_STEP_KEYS.map((key, i) => (
          <StepRow key={key} k={key} num={i + 1} />
        ))}
      </div>
    </div>
  );
}

/** lucide import (tray + down arrow) — same icon as the aiti-models-import toolbar (import model configs from other agents). */
function ImportIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path d="M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4" />
      <path d="m7 10 5 5 5-5" />
      <path d="M12 15V3" />
    </svg>
  );
}

/** Probe the aiti-models-import.open service (absent → null, the entry is not rendered). */
function modelsImportService(): { open: () => void } | null {
  try {
    const svc = extSvc<{ open?: unknown }>("aiti-models-import.open");
    if (svc && typeof svc.open === "function") return svc as { open: () => void };
  } catch { /* ignore */ }
  return null;
}

/** Import-service readiness hook: check on render + re-render on service up/down events —
 *  lazy extensions materialize late (aiti-models-import may materialize after the filler/card's
 *  first render; without the listener the probe stays null forever). */
function useImportServiceReady(): boolean {
  const [, force] = useState(0);
  useEffect(() => {
    // aiti-models-import is lazy: materialize it when the welcome card needs its CTA,
    // otherwise the service probe would stay null and the entry never appears.
    if (!modelsImportService()) void ensureMaterialized("aiti-models-import");
    const off = onExtServiceChange((k) => { if (k === "aiti-models-import.open") force((v) => v + 1); });
    return () => { try { off?.(); } catch { /* ignore */ } };
  }, []);
  return modelsImportService() !== null;
}

/** Import model configs from other agents (aiti-models-import's ImportDialog — zero re-implementation). */
function openModelsImport(): void {
  try { modelsImportService()?.open(); } catch { /* ignore */ }
}

/** lucide cpu — same icon as the host settings "Models" section (every configure-model action
 *  uses it; the old settings-2 gear is the host's "General" section glyph, semantically wrong —
 *  user note 2026-11-15). */
function CpuIcon({ size = 12 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <rect x="9" y="9" width="6" height="6" />
      <path d="M9 1v3M15 1v3M9 20v3M15 20v3M20 9h3M20 15h3M1 9h3M1 15h3" />
    </svg>
  );
}

/** kbd pill (compact mono — the shortcut idiom). */
const kbdStyle: Record<string, unknown> = {
  display: "inline-flex", alignItems: "center", justifyContent: "center", flexShrink: 0,
  border: "1px solid var(--border, #3a3a3a)", borderRadius: 6, padding: "1px 5px",
  fontFamily: "var(--font-mono, ui-monospace, monospace)", fontSize: 10,
  color: "var(--text, #ddd)", background: "var(--bg-hover, #232323)", lineHeight: 1.6,
};

/** Shortcuts card (w8 full width, same row width as quickstart — user call 2026-11-07):
 *  kbd pills + description rows; 4 columns ×2 rows on desktop (8 items), 2 columns on mobile
 *  (8 rows is too tall). Same rhythm as the guide step rows. */
interface KeybindingsCardService {
  label?: (command: string) => string | undefined;
  subscribe?: (cb: () => void) => () => void;
}

interface ActionsCardService {
  list?: () => Array<{ id: string }>;
  subscribe?: (cb: () => void) => () => void;
  run?: (id: string) => Promise<boolean> | boolean;
}

/** The shortcut manager's own action (aiti-hotkeys); absent when disabled. */
const MANAGE_ACTION = "ext.aiti-hotkeys.manage";

/** Re-render whenever the registry or the action list changes (rebind, disable). */
function useShortcutRegistry(): { modelLabel: string | undefined; canManage: boolean } {
  const [tick, setTick] = useState(0);
  useEffect(() => {
    const kb = extSvc<KeybindingsCardService>("pi-web.keybindings");
    const actions = extSvc<ActionsCardService>("pi-web.actions");
    const offs = [kb?.subscribe?.(() => setTick((n) => n + 1)), actions?.subscribe?.(() => setTick((n) => n + 1))];
    return () => { for (const off of offs) { try { off?.(); } catch { /* ignore */ } } };
  }, []);
  void tick;
  const kb = extSvc<KeybindingsCardService>("pi-web.keybindings");
  const actions = extSvc<ActionsCardService>("pi-web.actions");
  return {
    modelLabel: kb?.label?.("composer.openModelSelector"),
    canManage: (actions?.list?.() ?? []).some((action) => action.id === MANAGE_ACTION),
  };
}

/** Shortcuts card: the fixed composer keys plus the two live rows (select model,
 *  more settings). The live rows disappear when they cannot work — no key that
 *  does nothing, no button for a disabled extension. */
export function ShortcutsWidget(props: { cwd?: string | null; isMobile?: boolean; area?: string }) {
  const isMobile = props.isMobile === true;
  const { modelLabel, canManage } = useShortcutRegistry();
  const base: ShortcutRow[] = SHORTCUT_KEYS.map((key) => {
    const { kbd, desc } = splitKbdHint(t(key));
    return { key, kbd, desc };
  });
  const rows = buildShortcutRows({
    base,
    modelLabel,
    modelDesc: t("qs.sc.model"),
    moreDesc: t("qs.sc.more"),
    moreRuns: MANAGE_ACTION,
    canManage,
  });
  return (
    <div style={cardStyle}>
      <div style={titleStyle}>{t("qs.shortcutsTitle")}</div>
      <div style={{ flex: 1, minHeight: 0, display: "grid", gridTemplateColumns: isMobile ? "1fr 1fr" : "repeat(4, minmax(0, 1fr))", gap: "3px 12px", alignContent: "center" }}>
        {rows.map((row) => {
          const content = (
            <>
              <kbd style={kbdStyle}>{row.kbd}</kbd>
              <span style={{ fontSize: 10.5, color: "var(--text-muted, #999)", lineHeight: 1.35, minWidth: 0, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>{row.desc}</span>
            </>
          );
          if (!row.runs) {
            return <div key={row.key} style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>{content}</div>;
          }
          return (
            <button
              key={row.key}
              type="button"
              title={row.desc}
              data-qs-shortcut={row.key}
              onClick={() => { void extSvc<ActionsCardService>("pi-web.actions")?.run?.(row.runs!); }}
              style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0, background: "none", border: "none", padding: 0, cursor: "pointer", textAlign: "left", color: "inherit" }}
            >{content}</button>
          );
        })}
      </div>
    </div>
  );
}

/* ── "While it runs" concept card (streaming widget): icons/colors mirror the host
 *   ChatInput streaming button row — the card is the button legend (the icons a user sees on
 *   the welcome page are exactly what the running buttons look like). */

/** Same fg colors as the host streaming buttons (identical values in ChatInput.tsx StreamingActionButton). */
const RT_COLOR = {
  fork: "rgba(37,99,235,1)",
  sideChat: "rgba(37,99,235,0.9)",
  steer: "rgba(180,130,0,1)",
  followUp: "rgba(99,102,241,1)",
  continue: "rgba(5,150,105,1)",
} as const;

/** New session (same path as the host ForkNewIcon). */
function RtForkIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      <circle cx="12" cy="18" r="3" />
      <circle cx="6" cy="6" r="3" />
      <circle cx="18" cy="6" r="3" />
      <path d="M18 9v2c0 .6-.4 1-1 1H7c-.6 0-1-.4-1-1V9" />
      <path d="M12 12v3" />
    </svg>
  );
}

/** Side chat (same bubble+ as the host streaming button row). */
function RtSideChatIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path d="M21 12a8 8 0 0 1-8 8H5.5a2 2 0 0 1-1.4-3.4A8 8 0 1 1 21 12z" />
      <path d="M13 8.5v7M9.5 12h7" />
    </svg>
  );
}

/** Steer (same arrow as the host streaming button row). */
function RtSteerIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      <path d="M5 1 L9 5 L5 9" />
      <line x1="1" y1="5" x2="9" y2="5" />
    </svg>
  );
}

/** Follow-up (same double-arrow flow as the host streaming button row). */
function RtFollowUpIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      <line x1="2" y1="1.5" x2="8" y2="1.5" />
      <path d="M2 1.5 L2 2.5 L5 5 L2 7.5 L2 8.5" />
      <path d="M8 1.5 L8 2.5 L5 5 L8 7.5 L8 8.5" />
      <line x1="2" y1="8.5" x2="8" y2="8.5" />
    </svg>
  );
}

/** Continue (same double V as the host Continue button). */
function RtContinueIcon({ size = 13 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 12 12" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0 }}>
      <polyline points="1.5 2.5 5.5 6 1.5 9.5" />
      <polyline points="6.5 2.5 10.5 6 6.5 9.5" />
    </svg>
  );
}

/** Runtime row (key/descKey in quickstart-logic RUNTIME_ROWS; row order = the streaming buttons' appearance order + continue). */
const RUNTIME_ROW_META: Record<string, { color: string; Icon: (p: { size?: number }) => any }> = {
  "qs.rt.fork": { color: RT_COLOR.fork, Icon: RtForkIcon },
  "qs.rt.sideChat": { color: RT_COLOR.sideChat, Icon: RtSideChatIcon },
  "qs.rt.steer": { color: RT_COLOR.steer, Icon: RtSteerIcon },
  "qs.rt.followUp": { color: RT_COLOR.followUp, Icon: RtFollowUpIcon },
  "qs.rt.continue": { color: RT_COLOR.continue, Icon: RtContinueIcon },
};

/** "While it runs" card (top, w8, p15): follow-up / steer / side chat / fork / continue concept
 *  rows — icons and colors match the host streaming buttons; 3 columns ×2 rows on desktop
 *  (5 items), 1 column on mobile. */
export function RuntimeWidget(props: { isMobile?: boolean; area?: string }) {
  const isMobile = props.isMobile === true;
  return (
    <div style={cardStyle}>
      <div style={titleStyle}>{t("qs.rt.title")}</div>
      <div style={{ flex: 1, minHeight: 0, display: "grid", gridTemplateColumns: isMobile ? "1fr" : "repeat(3, minmax(0, 1fr))", gap: "3px 16px", alignContent: "center" }}>
        {RUNTIME_ROWS.map((row) => {
          const meta = RUNTIME_ROW_META[row.key];
          const Icon = meta.Icon;
          return (
            <div key={row.key} style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
              <span style={{ color: meta.color, display: "inline-flex", flexShrink: 0 }}><Icon size={12} /></span>
              <span style={{ fontSize: 11, fontWeight: 600, color: meta.color, flexShrink: 0 }}>{t(row.key)}</span>
              <span style={{ fontSize: 10.5, color: "var(--text-muted, #999)", lineHeight: 1.35, minWidth: 0 }}>{t(row.descKey)}</span>
            </div>
          );
        })}
      </div>
    </div>
  );
}

/** Examples card (bottom, w8 h1), assembled dynamically (plan
 *  docs/aiti-quickstart-examples-dynamic-prompts-plan.md §3.3) — mode=auto prefers
 *  aiti-prompts favourites (the suggest endpoint already drops suggest:false and sorts by
 *  use count / recency) and fills the rest from the built-in pool (8 localized prompts) at
 *  random; mode=prompts / builtin use a single source. A click appends into the composer
 *  through appendToComposer — an existing draft is kept and the prompt starts on a new
 *  line, never replaced — and POSTs touch for favourites; settings are edited via the
 *  widget settings contract (entry.tsx) in the host's ⚙ panel. pi-web.composer is the
 *  field-access { get(name), names() } service (ChatInput composerUiRef contract). */
export function ExamplesWidget() {
  const [chips, setChips] = useState<ExampleChip[] | null>(null);
  const [reloadTick, setReloadTick] = useState(0);
  const [poolShuffled] = useState(() => shuffle(EXAMPLE_KEYS.map((k) => t(k)))); // shuffle once on mount; re-renders do not flicker
  useEffect(() => {
    const onChange = () => setReloadTick((v) => v + 1);
    try { window.addEventListener(EXAMPLES_CHANGED_EVENT, onChange); } catch { /* ignore */ }
    return () => { try { window.removeEventListener(EXAMPLES_CHANGED_EVENT, onChange); } catch { /* ignore */ } };
  }, []);
  useEffect(() => {
    let alive = true;
    void (async () => {
      const config = await fetchExamplesConfig();
      const prompts = config.mode === "builtin" ? [] : await fetchPromptsSuggest(config.maxChips);
      if (!alive) return;
      setChips(assembleExampleChips({ mode: config.mode, maxChips: config.maxChips, prompts, pool: poolShuffled }));
    })();
    return () => { alive = false; };
  }, [reloadTick, poolShuffled]);
  const fill = (chip: ExampleChip) => {
    try {
      const composer = extSvc<{ get: (name: string) => unknown }>("pi-web.composer");
      const setInputValue = composer?.get?.("setInputValue") as ((v: string) => void) | undefined;
      const focusComposer = composer?.get?.("focusComposer") as (() => void) | undefined;
      // Append, never replace: a half-typed draft must survive an example click.
      // textareaRef tracks the controlled value (ChatInput [value] DOM effect), so it reads the latest input.
      const ta = (composer?.get?.("textareaRef") as { current?: HTMLTextAreaElement | null } | undefined)?.current;
      setInputValue?.(appendToComposer(ta?.value, chip.text));
      focusComposer?.();
    } catch { /* ignore */ }
    // Record usage for favourites (fire-and-forget; aiti-prompts sorts by useCount/lastUsedAt).
    // Real route shape /prompts/touch/{id} (aiti-prompts api.ts p[1]==="touch"; the comment
    // spelling /prompts/{id}/touch is a typo).
    if (chip.promptId) {
      void fetch(apiUrl(`/api/extensions/aiti-prompts/prompts/touch/${encodeURIComponent(chip.promptId)}`), { method: "POST" }).catch(() => { /* ignore */ });
    }
  };
  return (
    <div style={{ ...cardStyle, height: "auto", minHeight: "100%" }}>
      <div style={titleStyle}>{t("qs.examplesTitle")}</div>
      <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
        {(chips ?? []).map((chip, i) => (
          <button key={`${chip.promptId ?? "builtin"}:${i}`} type="button" title={chip.text} style={chipBase} onClick={() => fill(chip)}
            onMouseEnter={(e: any) => { e.currentTarget.style.borderColor = "var(--accent, #2563eb)"; e.currentTarget.style.color = "var(--accent, #2563eb)"; }}
            onMouseLeave={(e: any) => { e.currentTarget.style.borderColor = "var(--border, #3a3a3a)"; e.currentTarget.style.color = "var(--text-muted, #999)"; }}>
            {chip.promptId ? <BookmarkIcon /> : null}
            {chip.label}
          </button>
        ))}
      </div>
    </div>
  );
}

/** lucide bookmark (favourite marker: chips from the aiti-prompts favourites library carry a small bookmark). */
function BookmarkIcon() {
  return (
    <svg width={10} height={10} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ flexShrink: 0, opacity: 0.75 }}>
      <path d="m19 21-7-4-7 4V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2v16z" />
    </svg>
  );
}

/** "Try asking" settings panel (the widget settings contract body; opened by the ✎ button in
 *  the host's ⚙ panel). Reads/writes the aiti-quickstart server config (examples.json atomic
 *  write) and broadcasts EXAMPLES_CHANGED_EVENT after saving so the card refreshes at once. */
export function ExamplesSettings({ close }: { close: () => void }) {
  const [mode, setMode] = useState<ExamplesMode>("auto");
  const [maxChips, setMaxChips] = useState(4);
  const [loaded, setLoaded] = useState(false);
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    let alive = true;
    void fetchExamplesConfig().then((c) => {
      if (!alive) return;
      setMode(c.mode);
      setMaxChips(c.maxChips);
      setLoaded(true);
    });
    return () => { alive = false; };
  }, []);
  const save = async () => {
    setSaving(true);
    try {
      await fetch(apiUrl("/api/extensions/aiti-quickstart/examples/config"), {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode, maxChips }),
      });
      try { window.dispatchEvent(new CustomEvent(EXAMPLES_CHANGED_EVENT)); } catch { /* ignore */ }
      close();
    } finally {
      setSaving(false);
    }
  };
  const rowStyle: Record<string, unknown> = { display: "flex", alignItems: "center", justifyContent: "space-between", gap: 10, padding: "7px 0" };
  const labelStyle: Record<string, unknown> = { fontSize: 12, color: "var(--text, #ddd)", flexShrink: 0 };
  const modeOptions: Array<{ v: ExamplesMode; label: string }> = [
    { v: "auto", label: t("qs.exs.mode.auto") },
    { v: "prompts", label: t("qs.exs.mode.prompts") },
    { v: "builtin", label: t("qs.exs.mode.builtin") },
  ];
  const stepBtn: Record<string, unknown> = {
    display: "inline-flex", alignItems: "center", justifyContent: "center",
    width: 24, height: 24, border: "1px solid var(--border, #3a3a3a)", borderRadius: 6,
    background: "none", color: "var(--text, #ddd)", cursor: "pointer", fontSize: 13, padding: 0, fontFamily: "inherit",
  };
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 2, fontFamily: "inherit" }}>
      <div style={rowStyle}>
        <span style={labelStyle}>{t("qs.exs.mode")}</span>
        <select value={mode} disabled={!loaded} onChange={(e: any) => setMode(e.target.value as ExamplesMode)}
          style={{ flex: 1, minWidth: 0, maxWidth: 260, background: "var(--bg-hover, #232323)", color: "var(--text, #ddd)", border: "1px solid var(--border, #3a3a3a)", borderRadius: 6, padding: "4px 8px", fontSize: 12, fontFamily: "inherit" }}>
          {modeOptions.map((o) => <option key={o.v} value={o.v}>{o.label}</option>)}
        </select>
      </div>
      <div style={rowStyle}>
        <span style={labelStyle}>{t("qs.exs.maxChips")}</span>
        <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
          <button type="button" style={stepBtn} disabled={!loaded || maxChips <= 2} onClick={() => setMaxChips((v) => Math.max(2, v - 1))} aria-label="-">−</button>
          <span style={{ fontSize: 12, color: "var(--text, #ddd)", minWidth: 16, textAlign: "center" }}>{maxChips}</span>
          <button type="button" style={stepBtn} disabled={!loaded || maxChips >= 8} onClick={() => setMaxChips((v) => Math.min(8, v + 1))} aria-label="+">＋</button>
        </span>
      </div>
      <div style={{ display: "flex", justifyContent: "flex-end", padding: "8px 0 2px" }}>
        <button type="button" disabled={!loaded || saving} onClick={() => { void save(); }}
          style={{ border: "1px solid var(--accent, #2563eb)", borderRadius: 6, background: "none", color: "var(--accent, #2563eb)", fontSize: 12, padding: "5px 14px", cursor: "pointer", fontFamily: "inherit", opacity: !loaded || saving ? 0.5 : 1 }}>
          {t("qs.exs.save")}
        </button>
      </div>
    </div>
  );
}

/** Widget render dispatch (used by entry.tsx registerItems; id = the bare registered id). */
export function renderWidget(id: string, props: Record<string, unknown>): unknown {
  switch (id) {
    case "guide": return <GuideWidget {...(props as any)} />;
    case "shortcuts": return <ShortcutsWidget {...(props as any)} />;
    case "streaming": return <RuntimeWidget {...(props as any)} />;
    case "examples": return <ExamplesWidget {...(props as any)} />;
    default: return null;
  }
}

/* ── Main-area fresh screen (host noWorkspaceGuide slot; replaces the decorative "Get started" placeholder) ── */

/** Brand-new first screen (no cwd, no sessions): title + three big buttons (get a workspace /
 *  configure models / import from agents) + ①②③ steps. Without a cwd the widget area does not
 *  exist (the host placeholder has no composer), so this component is the fresh screen's main body. */
export function FreshGuidePage(props: { isMobile?: boolean }) {
  const isMobile = props.isMobile === true;
  const vitals = useVitals(null);
  const importReady = useImportServiceReady();
  const recents = useRecentRoots();
  const bigBtn = (icon: any, label: string, hint: string, onClick: () => void, key: string, accent = false) => ( // any: rendered as JSX child
    <button key={key} type="button"
      style={{
        display: "flex", flexDirection: "column", alignItems: "flex-start", gap: 6,
        flex: isMobile ? undefined : 1, minWidth: isMobile ? undefined : 160,
        padding: "12px 14px", border: `1px solid var(--border, #3a3a3a)`, borderRadius: 12,
        background: accent ? "var(--bg-hover, #232323)" : "none",
        color: "var(--text, #ddd)", cursor: "pointer", fontFamily: "inherit", textAlign: "left",
        transition: "border-color 0.12s, background 0.12s",
      }}
      onClick={onClick}
      onMouseEnter={(e: any) => { e.currentTarget.style.borderColor = "var(--accent, #2563eb)"; }}
      onMouseLeave={(e: any) => { e.currentTarget.style.borderColor = "var(--border, #3a3a3a)"; }}>
      <span style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 13.5, fontWeight: 600 }}>
        {icon}{label}
      </span>
      <span style={{ fontSize: 11, color: "var(--text-dim, #888)", lineHeight: 1.5 }}>{hint}</span>
    </button>
  );
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 18, padding: "8px 4px", fontFamily: "inherit" }}>
      <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontSize: 20, fontWeight: 600, color: "var(--text, #ddd)" }}>
          <RocketIcon size={22} />{t("qs.start.title")}
        </div>
        <div style={{ fontSize: 13, color: "var(--text-muted, #999)" }}>{t("qs.start.subtitle")}</div>
      </div>
      <div style={{ display: "flex", flexDirection: isMobile ? "column" : "row", gap: 10 }}>
        {bigBtn(<FolderPlusIcon size={16} />, t("qs.start.acquire"), t("qs.start.acquireHint"), openWorkspaceHub, "hub", true)}
        {bigBtn(<CpuIcon size={16} />, t("qs.start.configureModel"), vitals.modelsOk && vitals.modelCount > 0 ? t("qs.start.modelOk") : t("qs.start.modelMissing"), openModelConfig, "model")}
        {importReady ? bigBtn(<ImportIcon size={16} />, t("qs.start.importModels"), t("qs.start.importModelsHint"), openModelsImport, "import") : null}
      </div>
      {/* Free models: community free-model plugins — the zero-key first test drive (a blank
          instance has no model at all, so this sits with the model actions). */}
      <button type="button" onClick={openFreeModels} title={t("qs.step7.title")}
        style={{
          display: "flex", alignItems: "center", gap: 10, width: "100%", textAlign: "left",
          padding: "10px 14px", border: "1px dashed var(--border, #3a3a3a)", borderRadius: 12,
          background: "none", color: "var(--text, #ddd)", cursor: "pointer",
          fontFamily: "inherit", transition: "border-color 0.12s",
        }}
        onMouseEnter={(e: any) => { e.currentTarget.style.borderColor = "var(--accent, #2563eb)"; }}
        onMouseLeave={(e: any) => { e.currentTarget.style.borderColor = "var(--border, #3a3a3a)"; }}>
        <span style={{ display: "inline-flex", color: "var(--accent, #2563eb)", flexShrink: 0 }}><GiftIcon size={16} /></span>
        <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
          <span style={{ fontSize: 13.5, fontWeight: 600 }}>{t("qs.free.chip")}</span>
          <span style={{ fontSize: 11, color: "var(--text-dim, #888)", lineHeight: 1.5 }}>{t("qs.free.fresh")}</span>
        </span>
        <span style={{ marginLeft: "auto", fontSize: 12, color: "var(--accent, #2563eb)", flexShrink: 0 }}>{t("qs.free.cta")} →</span>
      </button>
      {/* Built-in demo projects: no workspace needed; releasing gives a ready-to-run project. */}
      <button type="button" onClick={openDemoProjects} title={t("qs.step6.title")}
        style={{
          display: "flex", alignItems: "center", gap: 12, width: "100%", textAlign: "left",
          padding: "12px 14px", border: "1px solid var(--border, #3a3a3a)", borderRadius: 12,
          background: "var(--bg-hover, #232323)", color: "var(--text, #ddd)", cursor: "pointer",
          fontFamily: "inherit", transition: "border-color 0.12s",
        }}
        onMouseEnter={(e: any) => { e.currentTarget.style.borderColor = "var(--accent, #2563eb)"; }}
        onMouseLeave={(e: any) => { e.currentTarget.style.borderColor = "var(--border, #3a3a3a)"; }}>
        <span style={{ fontSize: 20, flexShrink: 0 }}>🎲</span>
        <span style={{ display: "flex", flexDirection: "column", gap: 2, minWidth: 0 }}>
          <span style={{ fontSize: 13.5, fontWeight: 600 }}>{t("qs.demo.freshTitle")}</span>
          <span style={{ fontSize: 11, color: "var(--text-dim, #888)", lineHeight: 1.5 }}>{t("qs.demo.freshHint")}</span>
        </span>
        <span style={{ marginLeft: "auto", fontSize: 12, color: "var(--accent, #2563eb)", flexShrink: 0 }}>{t("qs.demo.freshCta")}</span>
      </button>
      {recents.length > 0 ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
          <span style={{ fontSize: 11, color: "var(--text-dim, #888)" }}>{t("qs.start.recent")}</span>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
            {recents.map((r) => (
              <button key={r.root} type="button" title={r.root} style={chipBase}
                onClick={() => { try { extSvc<{ setCwd: (p: string) => void }>("pi-web.newSession")?.setCwd?.(r.root); } catch { /* ignore */ } }}
                onMouseEnter={(e: any) => { e.currentTarget.style.borderColor = "var(--accent, #2563eb)"; e.currentTarget.style.color = "var(--accent, #2563eb)"; }}
                onMouseLeave={(e: any) => { e.currentTarget.style.borderColor = "var(--border, #3a3a3a)"; e.currentTarget.style.color = "var(--text-muted, #999)"; }}>
                {r.name}
              </button>
            ))}
          </div>
        </div>
      ) : null}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        {[t("qs.start.step.workspace"), t("qs.start.step.model"), t("qs.start.step.msg")].map((label, i) => (
          <span key={label} style={{ display: "inline-flex", alignItems: "center", gap: 6, fontSize: 12, color: "var(--text-muted, #999)" }}>
            <span style={{ display: "inline-flex", alignItems: "center", justifyContent: "center", width: 18, height: 18, borderRadius: 999, fontSize: 11, fontWeight: 600, color: "var(--accent, #2563eb)", border: "1px solid var(--accent, #2563eb)" }}>{i + 1}</span>
            {label}
          </span>
        ))}
      </div>
      {/* Docs: useful before a workspace exists (pure links, no session needed). */}
      <div style={{ display: "flex", flexWrap: "wrap", gap: 14, fontSize: 11.5 }}>
        {[
          { url: QUICKSTART_DOC_URL, label: t("qs.docs.devtools") },
          { url: DEMO_DOC_URL, label: t("qs.docs.demos") },
          { url: EXTENSIONS_URL, label: t("qs.docs.extensions") },
        ].map((link) => (
          <a key={link.url} href={link.url} onClick={(e: any) => { e.preventDefault(); openExternal(link.url); }}
            style={{ color: "var(--text-muted, #999)", textDecoration: "none" }}
            onMouseEnter={(e: any) => { e.currentTarget.style.color = "var(--accent, #2563eb)"; }}
            onMouseLeave={(e: any) => { e.currentTarget.style.color = "var(--text-muted, #999)"; }}>
            {link.label} ↗
          </a>
        ))}
      </div>
    </div>
  );
}

/* ── Workspace dropdown action-row entry (workspacePickerActions registered item) ── */

/** workspacePickerActions slot entry: the shared menu row shape (one look with the project
    menu's own actions). Props are data-only per the host contract; the click opens the Hub. */
export function WorkspacePickerAcquireEntry() {
  return (
    <MenuActionRow
      icon={<FolderPlusIcon size={13} />}
      label={t("qs.open.hub")}
      title={t("qs.open.hub")}
      onClick={openWorkspaceHub}
    />
  );
}
