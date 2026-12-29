/**
 * panel-store.ts — cross-face snapshot store for the Video Studio panel.
 *
 * The panel renders as up to two sibling React instances (float face in the pages
 * slot, dock face in rightFileDock/sidebarExplorerDock). Instance-local useState
 * does not survive a face switch, so the selection the user cares about is
 * mirrored here: every instance initializes its state from this snapshot and
 * writes back on each render (see the mirror effect in app.tsx). Server-derived
 * state (projects/workspaces/job/health/runs) is deliberately NOT here — each
 * instance refetches on activation (idempotent GETs).
 */
export type VsFace = "float" | "dock-left" | "dock-right";

/** Present-state-machine key: must equal the float persistence key chain
 *  (host-stamped data-ext-item = extId:itemId of the pages item id
 *  "aiti-video-studio-panel") so the float ⇱ button, the state machine and all
 *  useGate calls agree; dock slot items register the raw id (host re-joins it
 *  into this same key). */
export const VS_KEY = "aiti-video-studio:aiti-video-studio-panel";

export interface VsSnapshot {
  /** Active main tab (overview/scene/assets/export/runs). */
  tab: string;
  /** Selected workspace id. */
  activeWorkspace: string;
  /** Selected project id. */
  projectId: string;
  /** scene.json editor text (unsaved edits included). */
  sceneText: string;
  /** Editor dirty flag. */
  dirty: boolean;
  /** Sidebar search box. */
  search: string;
  /** Sidebar filter (all/runs/running). */
  filter: string;
  /** "Recompose with fresh TTS" checkbox. */
  resynth: boolean;
  /** Run-viewport override select ("" = scene default, presets "WxH", "custom" = viewportW/H). */
  viewport: string;
  /** Custom viewport width for the "custom" viewport option (200..3840). */
  viewportW: number;
  /** Custom viewport height for the "custom" viewport option (200..2160). */
  viewportH: number;
  /** Run-display override select. */
  displayOverride: string;
  /** Compact-layout run-settings drawer. */
  mobileSettings: boolean;
  /** Sidebar drawer visibility (null = not initialized yet). */
  sidebarOpen: boolean | null;
}

const snap: VsSnapshot = {
  tab: "overview",
  activeWorkspace: "",
  projectId: "",
  sceneText: "",
  dirty: false,
  search: "",
  filter: "all",
  resynth: false,
  viewport: "",
  viewportW: 1280,
  viewportH: 720,
  displayOverride: "",
  mobileSettings: false,
  sidebarOpen: null,
};

export function vsSnapshot(): VsSnapshot {
  return snap;
}

export function vsSet(patch: Partial<VsSnapshot>): void {
  Object.assign(snap, patch);
}

// ── viewport persistence (localStorage) ─────────────────────────────────
// The in-memory snapshot keeps faces in sync within a session; localStorage
// keeps the selected viewport, the custom width/height and the saved presets
// across reloads. Presets are plain "WxH" strings, newest first, capped at 8.
const LS_VP = "pi:video:viewport";
const LS_VP_WH = "pi:video:viewport-wh";
const LS_VP_PRESETS = "pi:video:viewport-presets";

export function loadViewportPrefs(): { viewport: string; w: number; h: number; presets: string[] } {
  let viewport = "", w = 1280, h = 720;
  let presets: string[] = [];
  try { viewport = String(localStorage.getItem(LS_VP) || ""); } catch { /* storage unavailable */ }
  try {
    const arr = JSON.parse(localStorage.getItem(LS_VP_WH) || "[]");
    if (Array.isArray(arr) && arr.length === 2) { w = Number(arr[0]) || 1280; h = Number(arr[1]) || 720; }
  } catch { /* noop */ }
  try {
    const arr = JSON.parse(localStorage.getItem(LS_VP_PRESETS) || "[]");
    if (Array.isArray(arr)) presets = arr.map(String).filter((p) => /^\d+x\d+$/.test(p)).slice(0, 8);
  } catch { /* noop */ }
  return { viewport, w, h, presets };
}

export function saveViewportPrefs(viewport: string, w: number, h: number): void {
  try {
    localStorage.setItem(LS_VP, viewport);
    localStorage.setItem(LS_VP_WH, JSON.stringify([w, h]));
  } catch { /* noop */ }
}

export function saveViewportPresets(presets: string[]): void {
  try { localStorage.setItem(LS_VP_PRESETS, JSON.stringify(presets.slice(0, 8))); } catch { /* noop */ }
}

// ── pending "open project" request (scene.json stub / external openers) ──
// The panel chunk mounts lazily; an open request that carries a project key must
// survive until the panel is active and its project list has been refreshed.
let pendingOpenProject = "";
const pendingOpenListeners = new Set<() => void>();

/** Queue a project key to open; notifies a mounted panel immediately when present. */
export function setPendingOpenProject(id: string): void {
  pendingOpenProject = String(id || "").trim();
  if (!pendingOpenProject) return;
  for (const fn of [...pendingOpenListeners]) {
    try { fn(); } catch { /* noop */ }
  }
}

/** Consume the queued open request (returns "" when none is pending). */
export function takePendingOpenProject(): string {
  const v = pendingOpenProject;
  pendingOpenProject = "";
  return v;
}

/** Subscribe to newly queued open requests (returns the unsubscribe fn). */
export function subscribePendingOpenProject(fn: () => void): () => void {
  pendingOpenListeners.add(fn);
  return () => { pendingOpenListeners.delete(fn); };
}
