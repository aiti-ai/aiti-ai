/**
 * app.tsx — aiti-video-studio management panel (pages slot, data-ext-float dialog).
 *
 * Shell: project sidebar (search/filter/status/menu/batch) + main tabs
 * (overview / scene / export / artifacts). The scene tab delegates to ScenePanel
 * (structured editor + CodeMirror JSON); export/runs are split into components.
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { apiUrl, t, extSvc, renderSlot, getHostCtx } from "./host-shim";
import { present, closePanel } from "@aiti-ai/ext-shared/ext-float-dock";
import { uiConfirm, uiPrompt } from "@aiti-ai/ext-shared/ui-dialogs";
import { vsSnapshot, vsSet, VS_KEY, loadViewportPrefs, saveViewportPrefs, saveViewportPresets, takePendingOpenProject, subscribePendingOpenProject, type VsFace } from "./panel-store";
import { ScenePanel } from "./scene-panel";
import { ExportPanel } from "./export-panel";
import { RunsPanel, type RunRow } from "./runs-panel";
import { SceneAskBar } from "./scene-ask";
import { AssetsPanel } from "./assets-panel";
import type { JsonErrorMark } from "./json-editor";
import { PACING_PRESETS, PACING_PRESET_HINTS, PACING_PRESET_LABELS, pacingPresetOf, pacingValues, type PacingPreset } from "../../shared/pacing";
import { defaultVoiceForLanguage, isKnownDefaultVoice, LANGUAGE_PRESETS, languageChoices, languageLabel, normalizeLanguage } from "../../shared/languages";
import { translateApiError, translateUiText } from "./ui-i18n";

const API = "/api/extensions/aiti-video-studio";
const PIN_KEY = "pi:video:pin";
const WORKSPACE_COLLAPSE_KEY = "pi:video:workspace-collapse";

function hostCwd(): string {
  try { return String((window as unknown as { __piWebCwd?: string | null }).__piWebCwd || ""); } catch { return ""; }
}

/** Compact layout: phone portrait, plus landscape phones (width <=900, short height). */
function isNarrowViewport(): boolean {
  if (typeof window === "undefined") return false;
  return window.innerWidth <= 760 || (window.innerWidth <= 900 && window.innerHeight <= 560);
}

interface JobStep { action: string; state: string; tStart?: number; tEnd?: number; error?: string; shot?: string }
interface Job {
  runId?: string; projectId?: string; mode?: string; state?: string; error?: string;
  warnings?: string[]; steps?: Record<string, JobStep>; leadMs?: number; runEndMs?: number;
  videoDurationMs?: number; outputDurationMs?: number; artifacts?: Record<string, string>;
  pendingDecision?: { id: string; prompt: string; output: string; askedAt: number; via: string } | null;
  pendingFix?: { i: number; error: string; askedAt: number } | null;
  pendingInteraction?: {
    id: string; kind: "confirm" | "choose" | "input"; prompt: string; detail?: string;
    options?: string[]; askedAt: number; timeoutSec?: number; onTimeout?: string; onCancel?: string; output?: string | null;
  } | null;
  toolCalls?: Array<{ name: string; argsDigest: string; ok: boolean; ms: number; error?: string }>;
  captureMode?: string; frameCount?: number; encoder?: string; formats?: string[];
  transitions?: number; cameraMoves?: number; paused?: boolean;
  display?: string; displayInfo?: { display?: string; [key: string]: unknown } | null;
  language?: string;
}
interface ProjectRow {
  id: string; name: string; updatedAt: number; runs: number;
  target?: string; lastRun?: { runId: string; startedAt: number; hasMp4: boolean; formats: string[] } | null;
  dirId?: string; workspaceId?: string; workspaceName?: string; workspacePath?: string; dir?: string;
}
interface WorkspaceRow {
  id: string; name: string; path: string; pinned: boolean; system: boolean;
  available: boolean; projectCount: number;
}
interface Health {
  ffmpeg?: string | null; ffprobe?: string | null; edgeTts?: string | null; chromium?: string | null;
  chromiumSource?: string | null; chromiumChoice?: string | null; chromiumAutoInstall?: boolean; chromiumError?: string | null;
  ffmpegSource?: "cache" | "path" | "missing"; ffmpegCacheDir?: string | null;
  running?: Array<{ projectId: string; state: string; mode: string }>;
  queue?: Array<{ projectId: string; mode: string }>;
  stateDir?: string;
  workspaces?: WorkspaceRow[];
}
interface TemplateRow { id: string; name: string; desc: string }
interface SceneStep { action?: string; narration?: string; selector?: string; url?: string; overlay?: any; fx?: any[]; camera?: any; playbackSpeed?: number; when?: string; [k: string]: unknown }

// ── styles ───────────────────────────────────────────────────────────────────

const btn: Record<string, Record<string, string | number>> = {
  base: { padding: "5px 11px", borderRadius: 8, border: "1px solid var(--border)", background: "var(--bg)", color: "var(--text)", cursor: "pointer", fontSize: 12, lineHeight: 1.4 },
  primary: { padding: "5px 12px", borderRadius: 8, border: "none", background: "var(--primary,#4f46e5)", color: "#fff", cursor: "pointer", fontSize: 12, lineHeight: 1.4 },
  soft: { padding: "5px 11px", borderRadius: 8, border: "1px solid transparent", background: "rgba(79,70,229,.10)", color: "var(--primary,#6366f1)", cursor: "pointer", fontSize: 12, lineHeight: 1.4 },
  danger: { padding: "5px 11px", borderRadius: 8, border: "1px solid #dc2626", background: "none", color: "#dc2626", cursor: "pointer", fontSize: 12, lineHeight: 1.4 },
  tiny: { padding: "2px 8px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg)", color: "var(--text)", cursor: "pointer", fontSize: 11, lineHeight: 1.35 },
};
const styleInput: Record<string, string | number> = {
  padding: "5px 8px", borderRadius: 8, border: "1px solid var(--border)",
  background: "var(--bg)", color: "var(--text)", fontSize: 12, minWidth: 0,
};
const chip = (color: string) => ({ padding: "1px 8px", borderRadius: "99px", fontSize: 11, background: `${color}22`, color, whiteSpace: "nowrap" as const });
const muted: Record<string, string> = { color: "var(--text-muted)" };
const mono: Record<string, string> = { fontFamily: "ui-monospace,SFMono-Regular,Menlo,monospace" };
const tabBtn = (active: boolean): Record<string, string | number> => ({
  padding: "6px 12px", border: "none", borderBottom: active ? "2px solid var(--primary,#6366f1)" : "2px solid transparent",
  background: "none", color: active ? "var(--text)" : "var(--text-muted)", cursor: "pointer", fontSize: 12, fontWeight: active ? 600 : 400,
});
const card: Record<string, string | number> = { border: "1px solid var(--border)", borderRadius: 12, padding: 12, background: "var(--bg)" };

function stateColor(s?: string): string {
  if (s === "done") return "#16a34a";
  if (s === "error") return "#dc2626";
  if (s === "composing" || s === "stitching") return "#d97706";
  if (s === "recording" || s === "tts" || s === "planning") return "#2563eb";
  return "#6b7280";
}

async function api<T = any>(path: string, init?: RequestInit): Promise<T> {
  const r = await fetch(apiUrl(API + path), init);
  const data = (await r.json().catch(() => null)) as any;
  if (data && typeof data === "object" && data.code && typeof data.error === "string") {
    data.error = translateApiError(String(data.code), data.error);
  }
  return data as T;
}
const post = <T = any>(path: string, body: Record<string, unknown> = {}) =>
  api<T>(path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
const patch = <T = any>(path: string, body: Record<string, unknown> = {}) =>
  api<T>(path, { method: "PATCH", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

function sceneFieldLocal(text: string, path: string): any {
  const sc = parseSceneText(text);
  if (!sc) return undefined;
  let cur: any = sc;
  for (const part of path.split(".")) {
    if (cur === null || cur === undefined) return undefined;
    cur = cur[part];
  }
  return cur;
}

function parseSceneText(text: string): Record<string, any> | null {
  try { const v = JSON.parse(text); return v && typeof v === "object" && !Array.isArray(v) ? v : null; } catch { return null; }
}
function shortTime(ms?: number): string {
  if (!ms || ms < 0) return "0:00";
  const s = Math.round(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}
function mapSceneErrors(errors: string[] | undefined): JsonErrorMark[] {
  return (errors || []).map((e) => {
    const m = /^steps\[(\d+)\]/.exec(e);
    return { stepIndex: m ? Number(m[1]) : null, message: e, severity: "error" as const };
  });
}
function short(s: string, n = 60): string {
  const t = String(s || "").replace(/\s+/g, " ").trim();
  return t.length > n ? t.slice(0, n - 1) + "…" : t;
}

function Modal({ title, children, onClose }: { title: string; children: any; onClose: () => void }) {
  return (
    <div style={{ position: "absolute", inset: 0, background: "rgba(0,0,0,.35)", display: "flex", alignItems: "center", justifyContent: "center", zIndex: 500 }} onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div style={{ width: 420, maxWidth: "92%", background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 14, boxShadow: "0 18px 60px rgba(0,0,0,.35)", padding: 16, display: "flex", flexDirection: "column", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center" }}><strong style={{ fontSize: 13 }}>{title}</strong><div style={{ flex: 1 }} /><button type="button" style={btn.tiny} onClick={onClose}>✕</button></div>
        {children}
      </div>
    </div>
  );
}

// ── panel ────────────────────────────────────────────────────────────────────

export function DemoStudioPanel(props?: { face?: VsFace; active?: boolean; sessionId?: string | null }): any {
  const face: VsFace = props?.face || "float";
  const active = props?.active ?? false;
  const panelSessionId = typeof props?.sessionId === "string" && props.sessionId ? props.sessionId : "";
  const [, setLocaleTick] = useState(0);
  const [tab, setTab] = useState<"overview" | "scene" | "assets" | "export" | "runs">(() => (vsSnapshot().tab as "overview" | "scene" | "assets" | "export" | "runs") || "overview");
  const [fullscreen, setFullscreen] = useState(false);
  // scene.json editor-only fullscreen (fills the panel; Esc or the toolbar button exits)
  const [editorFull, setEditorFull] = useState(false);
  useEffect(() => {
    if (!editorFull) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") setEditorFull(false); };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editorFull]);
  useEffect(() => { if (tab !== "scene") setEditorFull(false); }, [tab]);
  const [containerW, setContainerW] = useState(0);
  // Compact layout = small viewport OR narrow container (docked faces in the left
  // sidebar / a shrunken float window both go compact; event-driven via ResizeObserver).
  const narrow = isNarrowViewport() || (containerW > 0 && containerW <= 760);
  const [sidebarOpen, setSidebarOpen] = useState<boolean>(() => vsSnapshot().sidebarOpen ?? (typeof window === "undefined" || !isNarrowViewport()));
  const [mobileSettings, setMobileSettings] = useState<boolean>(() => vsSnapshot().mobileSettings);
  const [projects, setProjects] = useState<ProjectRow[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceRow[]>([]);
  const [activeWorkspace, setActiveWorkspace] = useState<string>(() => vsSnapshot().activeWorkspace);
  const [currentWorkspaceId, setCurrentWorkspaceId] = useState("");
  const [collapsedWorkspaces, setCollapsedWorkspaces] = useState<Record<string, boolean>>(() => {
    try { return JSON.parse(localStorage.getItem(WORKSPACE_COLLAPSE_KEY) || "{}"); } catch { return {}; }
  });
  const [workspaceOpen, setWorkspaceOpen] = useState(false);
  const [workspacePath, setWorkspacePath] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [workspaceNotice, setWorkspaceNotice] = useState("");
  const [projectId, setProjectId] = useState<string>(() => vsSnapshot().projectId);
  // mirrors projectId for async flows (refreshes, hooks) — see refreshProjects
  const projectIdRef = useRef("");
  projectIdRef.current = projectId;
  const [sceneText, setSceneText] = useState<string>(() => vsSnapshot().sceneText);
  const [sceneMsg, setSceneMsg] = useState<{ kind: string; text: string } | null>(null);
  const [sceneErrors, setSceneErrors] = useState<JsonErrorMark[]>([]);
  const [job, setJob] = useState<Job | null>(null);
  const [runs, setRuns] = useState<RunRow[]>([]);
  const [preview, setPreview] = useState<{ runId: string; file: string } | null>(null);
  const [answer, setAnswer] = useState("");
  const [interactionValue, setInteractionValue] = useState("");
  const [busy, setBusy] = useState(false);
  const [health, setHealth] = useState<Health | null>(null);
  const [ffmpegInstalling, setFfmpegInstalling] = useState(false);
  const [ffmpegMsg, setFfmpegMsg] = useState("");
  const [resynth, setResynth] = useState<boolean>(() => vsSnapshot().resynth);
  const [viewport, setViewport] = useState<string>(() => vsSnapshot().viewport || loadViewportPrefs().viewport);
  const [viewportW, setViewportW] = useState<number>(() => vsSnapshot().viewportW || loadViewportPrefs().w);
  const [viewportH, setViewportH] = useState<number>(() => vsSnapshot().viewportH || loadViewportPrefs().h);
  // Saved custom viewport presets ("WxH" strings, newest first, persisted in localStorage)
  const [viewportPresets, setViewportPresets] = useState<string[]>(() => loadViewportPrefs().presets);
  const [displayOverride, setDisplayOverride] = useState<string>(() => vsSnapshot().displayOverride);
  // Run-level check-gate exception (not persisted: it is a per-run escape hatch).
  const [checksOff, setChecksOff] = useState(false);
  // Virtual screen number for displayOverride="vnc"; empty = the default screen.
  const [vncDisplay, setVncDisplay] = useState("");
  const hostLanguage = (() => String(navigator.language || "zh-CN").toLowerCase().startsWith("zh") ? "zh-CN" : "en-US")();
  const [newLanguage, setNewLanguage] = useState(hostLanguage);
  const [selectedStep, setSelectedStep] = useState<number | null>(null);
  /** Project id whose scene.json is currently in the editor (test/automation hook). */
  const [sceneProjectId, setSceneProjectId] = useState("");
  const [dirty, setDirty] = useState<boolean>(() => vsSnapshot().dirty);
  const [past, setPast] = useState<string[]>([]);
  const [future, setFuture] = useState<string[]>([]);
  const [search, setSearch] = useState<string>(() => vsSnapshot().search);
  const [filter, setFilter] = useState<"all" | "runs" | "running">(() => (vsSnapshot().filter as "all" | "runs" | "running") || "all");
  const [menuFor, setMenuFor] = useState<string | null>(null);
  const [workspaceMenuFor, setWorkspaceMenuFor] = useState<string | null>(null);
  const [pins, setPins] = useState<string[]>(() => { try { return JSON.parse(localStorage.getItem(PIN_KEY) || "[]"); } catch { return []; } });
  const [templates, setTemplates] = useState<TemplateRow[]>([]);
  const [helpOpen, setHelpOpen] = useState(false);
  const [newOpen, setNewOpen] = useState(false);
  const [newWorkspace, setNewWorkspace] = useState("managed");
  const [newName, setNewName] = useState("");
  const [newTemplate, setNewTemplate] = useState("blank");
  const [newTarget, setNewTarget] = useState("");
  const [newPacing, setNewPacing] = useState<PacingPreset>("natural");
  const [renameOpen, setRenameOpen] = useState(false);
  const [renameTarget, setRenameTarget] = useState("");
  const [renameName, setRenameName] = useState("");
  const [renameId, setRenameId] = useState("");
  const [modalMsg, setModalMsg] = useState("");
  const fileRef = useRef<HTMLInputElement | null>(null);
  const argoFileRef = useRef<HTMLInputElement | null>(null);
  const bundleFileRef = useRef<HTMLInputElement | null>(null);
  const sheetFileRef = useRef<HTMLInputElement | null>(null);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const sceneDirty = useRef(false);
  const lastJsonPush = useRef(0);

  const sceneObj = useMemo(() => parseSceneText(sceneText), [sceneText]);
  const sceneSteps: SceneStep[] = (sceneObj?.steps as SceneStep[]) || [];
  const baseLanguage = normalizeLanguage(sceneObj?.baseLanguage, "zh-CN");
  const activeLanguage = normalizeLanguage(sceneObj?.language, baseLanguage);
  const extraLanguages = useMemo(() => {
    const set = new Set<string>([baseLanguage, activeLanguage]);
    for (const step of sceneSteps) for (const lang of Object.keys(step.narrationI18n || {})) set.add(lang);
    return set;
  }, [baseLanguage, activeLanguage, sceneSteps]);
  const languageOptions = useMemo(() => languageChoices(extraLanguages), [extraLanguages]);
  const currentProject = projects.find((p) => p.id === projectId);
  const currentWorkspace = workspaces.find((w) => w.id === activeWorkspace) || workspaces[0];
  const unpinnedWorkspaces = workspaces.filter((w) => !w.system && !w.pinned);
  const runningIds = new Set((health?.running || []).map((r) => r.projectId));
  const queuedIds = new Set((health?.queue || []).map((r) => r.projectId));
  const running = !!job && job.state !== "done" && job.state !== "error";

  const setDirtyFlag = (v: boolean) => { setDirty(v); sceneDirty.current = v; };

  // "@ AI" ask preferences (host-synced feature values; getFeatures is sync, zero requests)
  const readAskPrefs = () => {
    const f = (getHostCtx() as any)?.getFeatures?.() || {};
    return {
      draftMode: String(f["ai.sceneAsk.mode"] || "send") === "draft",
      pinnedEnabled: f["ai.sceneAsk.pinned"] !== false,
      steer: f["ai.sceneAsk.steer"] === true,
    };
  };
  const [askPrefs, setAskPrefs] = useState(readAskPrefs);
  useEffect(() => {
    const onChange = () => setAskPrefs(readAskPrefs());
    window.addEventListener("pi-web:ext-features-changed", onChange);
    return () => window.removeEventListener("pi-web:ext-features-changed", onChange);
  }, []);

  // On re-activation after being gated off (float ⇄ dock switches), adopt the latest
  // cross-face snapshot: this instance stayed mounted while hidden, so its local state
  // may be stale relative to edits made by the sibling face. First activation adopts
  // the (default) snapshot harmlessly. MUST run before the mirror effect below —
  // effects fire in declaration order, and the mirror would otherwise write this
  // instance's stale state back over the snapshot before it gets read.
  const wasActiveRef = useRef(active);
  useEffect(() => {
    if (active && !wasActiveRef.current) {
      const s = vsSnapshot();
      setTab((s.tab as "overview" | "scene" | "assets" | "export" | "runs") || "overview");
      setActiveWorkspace(s.activeWorkspace);
      setProjectId(s.projectId);
      setSceneText(s.sceneText);
      setDirtyFlag(s.dirty);
      setSearch(s.search);
      setFilter((s.filter as "all" | "runs" | "running") || "all");
      setResynth(s.resynth);
      setViewport(s.viewport);
      setViewportW(s.viewportW);
      setViewportH(s.viewportH);
      setDisplayOverride(s.displayOverride);
      setMobileSettings(s.mobileSettings);
      if (s.sidebarOpen !== null) setSidebarOpen(s.sidebarOpen);
    }
    wasActiveRef.current = active;
  }, [active]);

  // Mirror the cross-face selection into the snapshot store on every render (cheap
  // field assignment); a sibling face reads it when it mounts, so switching
  // float ⇄ dock keeps the project/tab/editor/dirty state. localStorage writes are
  // signature-gated so a stale sibling instance re-rendering can't clobber the
  // saved viewport with its outdated state.
  const mirrorSigRef = useRef("");
  useEffect(() => {
    vsSet({ tab, activeWorkspace, projectId, sceneText, dirty, search, filter, resynth, viewport, viewportW, viewportH, displayOverride, mobileSettings, sidebarOpen });
    const sig = JSON.stringify([tab, activeWorkspace, projectId, sceneText, dirty, search, filter, resynth, viewport, viewportW, viewportH, displayOverride, mobileSettings, sidebarOpen]);
    if (sig !== mirrorSigRef.current) {
      mirrorSigRef.current = sig;
      saveViewportPrefs(viewport, viewportW, viewportH);
    }
  });

  useEffect(() => {
    const onLocale = () => setLocaleTick((n) => n + 1);
    window.addEventListener("pi-web:locale-changed", onLocale);
    return () => {
      window.removeEventListener("pi-web:locale-changed", onLocale);
    };
  }, []);

  // small-screen layout: the sidebar becomes a drawer, the action bar scrolls
  // horizontally, and the scene/export grids collapse to one/two columns.
  useEffect(() => { setSidebarOpen(!narrow); }, [narrow]);

  // Programmatic entry point: open the panel on an exact project id. A sidebar row
  // click goes through list state, which is racy right after a reload; tests and
  // scripts need a deterministic way to load a known project.
  useEffect(() => {
    (window as unknown as Record<string, unknown>).__aitiVideoStudio = {
      openProject: (id: string) => { present(VS_KEY, "open"); projectIdRef.current = String(id); void switchProject(String(id)); },
      projectId,
      sceneProjectId,
      selectStep: (i: number | null) => setSelectedStep(i === null ? null : Number(i)),
      tab: (name: string) => setTab(name as "overview" | "scene" | "assets" | "export" | "runs"),
    };
  }, [projectId, sceneProjectId]);

  useEffect(() => { contentRef.current?.scrollTo({ top: 0 }); }, [tab, projectId]);

  // Container-size tracking (ResizeObserver, event-driven): containerW feeds the
  // compact-layout decision; the float face additionally tracks host-fullscreen
  // (the host float extension owns inset/width and its own fullscreen button).
  useEffect(() => {
    const el = panelRef.current;
    if (!active || !el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver(() => {
      const r = el.getBoundingClientRect();
      setContainerW(r.width || 0);
      if (face === "float") setFullscreen(r.width > window.innerWidth * 0.86);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [active, face]);

  const toggleHostFullscreen = () => {
    const btn = panelRef.current?.querySelector<HTMLButtonElement>("[data-piwe-max-btn]");
    if (btn) btn.click();
    else setFullscreen((v) => !v);
  };

  const refreshProjects = async (keepProjectId?: string) => {
    const cwd = hostCwd();
    const d = await api<{ projects?: ProjectRow[]; workspaces?: WorkspaceRow[]; currentWorkspaceId?: string | null; notice?: string | null }>(
      `/workspaces`,
      // POST: host cwd is an absolute path — it travels in the JSON body, not a URL.
      { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(cwd ? { cwd } : {}) },
    );
    const rows = d?.projects || [];
    const ws = d?.workspaces || [];
    setProjects(rows);
    setWorkspaces(ws);
    setCurrentWorkspaceId(String(d?.currentWorkspaceId || ""));
    setWorkspaceNotice(String(d?.notice || ""));
    // Pending "open this project" request (scene.json editor stub / external openers):
    // the project key may belong to a workspace that /open-file just registered, so it
    // is applied against this fresh list instead of racing a second fetch.
    let pendingRow: ProjectRow | null = null;
    const pendingOpen = takePendingOpenProject();
    if (pendingOpen) {
      pendingRow = rows.find((p) => p.id === pendingOpen) || null;
      if (!pendingRow) setSceneMsg({ kind: "error", text: `${translateUiText("工程未找到")}: ${pendingOpen}` });
      else if (sceneDirty.current && pendingOpen !== projectIdRef.current) {
        const ok = await uiConfirm({ message: translateUiText("当前 scene.json 有未保存修改，切换工程会丢失。继续？"), danger: true });
        if (!ok) pendingRow = null;
      }
    }
    if (pendingRow && pendingOpen) {
      if (pendingRow.workspaceId) setActiveWorkspace(pendingRow.workspaceId);
      projectIdRef.current = pendingOpen;
      setProjectId(pendingOpen);
      setPreview(null);
      setMenuFor(null);
      await loadScene(pendingOpen);
      await refreshStatus(pendingOpen);
      return;
    }
    const preferredWs = d?.currentWorkspaceId && ws.some((w) => w.id === d.currentWorkspaceId)
      ? d.currentWorkspaceId
      : ws[0]?.id || "managed";
    const preferredRows = rows.filter((p) => (p.workspaceId || "managed") === preferredWs);
    // Use the ref: an async refresh started before a project switch would otherwise
    // read the stale closure value and jump back to the first project in the list.
    const desiredProject = keepProjectId || projectIdRef.current;
    const nextProject = (() => {
      if (desiredProject && rows.some((p) => p.id === desiredProject)) return desiredProject;
      return (preferredRows[0] || rows[0])?.id || "";
    })();
    setProjectId(nextProject);
    setActiveWorkspace((prev) => prev && ws.some((w) => w.id === prev) ? prev : preferredWs);
  };

  const refreshHealth = async () => {
    try {
      const d = await api<Health>("/health");
      // Only a real health payload counts as loaded; error JSON must not surface missing-dependency chips.
      if (d && typeof d === "object" && "ffmpegSource" in d) setHealth(d);
    } catch { /* transient read failure: keep dependency chips hidden until a health read succeeds */ }
  };

  const installFfmpeg = async () => {
    setFfmpegInstalling(true);
    setFfmpegMsg(translateUiText("正在下载 portable ffmpeg（GitHub + 国内镜像竞速）…"));
    try {
      const d = await post<{ ok?: boolean; error?: string; started?: boolean; install?: { message?: string } }>("/ffmpeg/install", {});
      if (!d?.ok) throw new Error(d?.error || translateUiText("下载失败"));
      setFfmpegMsg(d.install?.message || translateUiText("正在下载 portable ffmpeg（GitHub + 国内镜像竞速）…"));
    } catch (e) {
      setFfmpegMsg(`${translateUiText("ffmpeg 下载失败")}: ${String((e as Error)?.message || e)}`);
    } finally {
      setFfmpegInstalling(false);
    }
  };

  const refreshStatus = async (id: string) => {
    if (!id) return;
    const d = await api<{ job?: Job | null; runs?: RunRow[] }>(`/status?project=${encodeURIComponent(id)}`); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
    setJob(d?.job || null);
    setRuns(d?.runs || []);
    void refreshHealth();
  };

  const answerInteraction = async (approved: boolean, value?: unknown) => {
    if (!projectId) return;
    const id = job?.pendingInteraction?.id;
    const d = await post<{ ok?: boolean; error?: string }>("/interaction-answer", {
      project: projectId,
      ...(id ? { id } : {}),
      approved,
      ...(value !== undefined ? { value } : {}),
    });
    if (!d?.ok) setSceneMsg({ kind: "error", text: d?.error || "提交失败" });
    await refreshStatus(projectId);
  };

  /** Monotonic token: a slow response for an older project must not reset the editor. */
  const sceneReqRef = useRef(0);
  const loadScene = async (id: string) => {
    if (!id) { setSceneText(""); setSceneProjectId(""); return; }
    const req = ++sceneReqRef.current;
    setSceneProjectId("");
    const d = await api<{ scene?: unknown; valid?: boolean; errors?: string[] }>(`/scene?project=${encodeURIComponent(id)}`); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
    if (req !== sceneReqRef.current) return;
    setSceneText(d?.scene ? JSON.stringify(d.scene, null, 2) : "");
    setSceneProjectId(id);
    setSceneErrors(mapSceneErrors(d?.errors));
    setSceneMsg(d?.valid ? null : { kind: "error", text: (d?.errors || []).join("; ") });
    setDirtyFlag(false);
    setSelectedStep(null);
    setPast([]);
    setFuture([]);
  };

  // ── external scene.json edits (watch topic "aiti-video-studio:scene") ──
  const sceneTextRef = useRef(sceneText);
  sceneTextRef.current = sceneText;
  const applyingExternal = useRef(false);
  const [externalPending, setExternalPending] = useState(false);

  /**
   * Smoothly apply an external scene.json edit (agent tools, ai-fix write-back,
   * CLI, hand editors). Never goes through loadScene — the editor is not reset.
   */
  const applyExternalScene = async () => {
    const id = projectIdRef.current;
    if (!id || applyingExternal.current) return;
    applyingExternal.current = true;
    try {
      const req = ++sceneReqRef.current;
      const d = await api<{ ok?: boolean; scene?: unknown; errors?: string[] }>(`/scene?project=${encodeURIComponent(id)}`); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
      if (req !== sceneReqRef.current) return;
      if (!d?.ok || !("scene" in (d as object))) return;
      if (sceneDirty.current) { setExternalPending(true); return; }
      const next = d?.scene ? JSON.stringify(d.scene, null, 2) : "";
      // same-text skip: our own save echoes back through the watcher; pushing it
      // would add a no-op undo entry, and undo's forced dirty flag would fake
      // "unsaved changes" on identical content.
      if (next === sceneTextRef.current) { setExternalPending(false); return; }
      pushHistory(sceneTextRef.current);
      setSceneText(next);
      setSceneErrors(mapSceneErrors(d?.errors));
      const st = (d?.scene as { steps?: unknown } | undefined)?.steps;
      const n = Array.isArray(st) ? st.length : 0;
      setSelectedStep((cur: number | null) => (cur === null ? null : n === 0 ? null : Math.min(cur, n - 1)));
      setExternalPending(false);
    } catch { /* transient read failure: the next watch frame retries */ } finally {
      applyingExternal.current = false;
    }
  };

  const switchProject = async (id: string) => {
    if (id === projectId) return;
    if (sceneDirty.current && !(await uiConfirm({ message: translateUiText("当前 scene.json 有未保存修改，切换工程会丢失。继续？"), danger: true }))) return;
    setProjectId(id);
    if (narrow) setSidebarOpen(false);
    const row = projects.find((p) => p.id === id);
    if (row?.workspaceId) setActiveWorkspace(row.workspaceId);
    setPreview(null);
    setMenuFor(null);
    await loadScene(id);
    await refreshStatus(id);
  };

  // A queued project-open request (scene.json editor stub / external openers) refreshes
  // the project list, which consumes the pending key once the fetch returns.
  useEffect(() => {
    if (!active) return;
    const off = subscribePendingOpenProject(() => { void refreshProjects(); });
    return off;
  }, [active]);

  // event bus (zero polling)
  const subRef = useRef<{ off?: () => void }>({});
  useEffect(() => {
    if (!active) return;
    void refreshProjects();
    void refreshHealth();
    if (projectId) { void refreshStatus(projectId); if (!sceneText) void loadScene(projectId); }
    void api<{ templates?: TemplateRow[] }>("/projects/templates").then((d) => setTemplates(d?.templates || []));
    void api<{ install?: { running?: boolean; message?: string } }>("/ffmpeg/install-status").then((d) => {
      if (d?.install?.running) {
        setFfmpegInstalling(true);
        setFfmpegMsg(String(d.install.message || translateUiText("正在下载 portable ffmpeg（GitHub + 国内镜像竞速）…")));
      }
    });
    const svc = extSvc<((h: (f: any) => void, types: string[]) => { off: () => void }) | undefined>("aiti-event-bus.subscribe-topics");
    if (svc && !subRef.current.off) {
      const h = (f: any) => {
        if (!f) return;
        if (f.kind === "ffmpeg") {
          if (f.state === "running" || f.state === "progress") {
            setFfmpegInstalling(true);
            setFfmpegMsg(String(f.message || translateUiText("正在下载 portable ffmpeg（GitHub + 国内镜像竞速）…")));
          } else if (f.state === "done") {
            setFfmpegInstalling(false);
            setFfmpegMsg(translateUiText("ffmpeg 已就绪（缓存）"));
            void refreshHealth();
          } else if (f.state === "error") {
            setFfmpegInstalling(false);
            setFfmpegMsg(`${translateUiText("ffmpeg 下载失败")}: ${String(f.error || f.message || "")}`);
          }
          return;
        }
        if (f.kind === "scene") {
          // external scene.json edit: smooth-follow in the editor (dirty → banner).
          // Reads projectIdRef, not the effect closure — the subscription is kept
          // across project switches, so the closure would go stale.
          if (!projectIdRef.current || f.projectId !== projectIdRef.current) return;
          void applyExternalScene();
          return;
        }
        if (f.kind !== "job") return;
        if (projectId && f.projectId && f.projectId !== projectId) { void refreshHealth(); return; }
        void refreshStatus(projectId || f.projectId);
      };
      const sub = svc(h, ["aiti-video-studio:jobs", "aiti-video-studio:ffmpeg", "aiti-video-studio:scene"]);
      if (sub?.off) subRef.current.off = sub.off;
    }
    return () => { /* keep the subscription across open/close cycles */ };
  }, [active, projectId]);

  // scene.json external-edit watch: reference-counted server-side while the panel
  // is active with a project open (the hidden float face is gated off by `active`).
  useEffect(() => {
    if (!active || !projectId) return;
    void post("/scene/watch", { project: projectId });
    return () => { void post("/scene/unwatch", { project: projectId }); };
  }, [active, projectId]);

  // keyboard: save / undo / redo (skip CodeMirror + form fields)
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      const mod = e.ctrlKey || e.metaKey;
      if (!mod) return;
      const el = e.target as HTMLElement | null;
      const inEditor = !!el?.closest?.(".cm-editor, textarea, input, select, [contenteditable=true]");
      if (e.key.toLowerCase() === "s") { e.preventDefault(); void saveScene(); return; }
      if (inEditor) return;
      if (e.key.toLowerCase() === "z" && !e.shiftKey) { e.preventDefault(); undo(); }
      if ((e.key.toLowerCase() === "z" && e.shiftKey) || e.key.toLowerCase() === "y") { e.preventDefault(); redo(); }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  });

  const pushHistory = (text: string) => {
    setPast((p) => [...p.slice(-49), text]);
    setFuture([]);
  };

  // keep state updates outside the updater functions: React may replay updaters
  // (StrictMode) and nested setState inside them would duplicate history entries.
  const undo = () => {
    if (!past.length) return;
    const prev = past[past.length - 1];
    setPast(past.slice(0, -1));
    setFuture([sceneText, ...future].slice(0, 50));
    setSceneText(prev);
    setDirtyFlag(true);
  };
  const redo = () => {
    if (!future.length) return;
    const next = future[0];
    setPast([...past.slice(-49), sceneText]);
    setFuture(future.slice(1));
    setSceneText(next);
    setDirtyFlag(true);
  };

  const applyScene = (fn: (scene: Record<string, any>) => void, selectAfter?: number | null) => {
    const sc = parseSceneText(sceneText);
    if (!sc) { setSceneMsg({ kind: "error", text: "scene.json 不是合法 JSON，先修好再做结构化编辑" }); return; }
    pushHistory(sceneText);
    try { fn(sc); } catch (e) { setSceneMsg({ kind: "error", text: String((e as Error).message || e) }); return; }
    setSceneText(JSON.stringify(sc, null, 2));
    setDirtyFlag(true);
    if (selectAfter !== undefined) setSelectedStep(selectAfter);
  };

  const useAssetInScene = (path: string, kind: "image" | "audio" | "video" | "subtitle" | "other") => {
    if (kind === "subtitle" || kind === "other") {
      setSceneMsg({ kind: "error", text: "字幕请在步骤检查器的 subtitle.src 里配置；其他类型不能直接作为媒体步骤" });
      return;
    }
    const steps = (sceneObj?.steps as Record<string, any>[] | undefined) || [];
    const replace = selectedStep !== null && steps[selectedStep]?.action === "media";
    const nextIndex = replace ? selectedStep! : steps.length;
    applyScene((sc) => {
      const list = Array.isArray(sc.steps) ? sc.steps : [];
      if (replace && list[selectedStep!]) {
        list[selectedStep!].src = path;
        list[selectedStep!].kind = kind;
      } else {
        list.push({ action: "media", kind, src: path });
        sc.steps = list;
      }
    }, nextIndex);
    setTab("scene");
  };

  const onChangeText = (next: string) => {
    const now = Date.now();
    if (now - lastJsonPush.current > 700) { pushHistory(sceneText); lastJsonPush.current = now; }
    setSceneText(next);
    setDirtyFlag(true);
  };

  const saveScene = async (): Promise<boolean> => {
    if (!projectId) return false;
    let scene: unknown;
    try { scene = JSON.parse(sceneText); } catch (e) {
      setSceneMsg({ kind: "error", text: "JSON parse: " + String((e as Error).message) });
      return false;
    }
    const d = await post<{ ok?: boolean; error?: string; errors?: string[]; warnings?: string[] }>("/scene", { project: projectId, scene });
    if (d?.ok) {
      setSceneErrors(mapSceneErrors(d.errors));
      setSceneMsg({ kind: "ok", text: "已保存" + (d.warnings?.length ? "（警告: " + d.warnings.slice(0, 3).join("; ") + (d.warnings.length > 3 ? " …" : "") + "）" : "") });
      setDirtyFlag(false);
      await refreshProjects();
      return true;
    }
    const errs = d?.errors || (d?.error ? [d.error] : ["save failed"]);
    setSceneErrors(mapSceneErrors(errs));
    setSceneMsg({ kind: "error", text: d?.error || errs.join("; ") });
    return false;
  };

  // Custom-drawn dropdown: native <select> menus can't host an actionable "custom size"
  // entry (HarmonyOS browser closes the menu without firing change), so the menu is
  // plain DOM — works identically on every browser, with the custom entry at the bottom.
  const [vpMenuOpen, setVpMenuOpen] = useState(false);
  const vpBuiltins: Array<{ v: string; label: string }> = [
    { v: "", label: translateUiText("视口：场景默认") },
    { v: "720x1280", label: translateUiText("竖屏 720×1280") },
    { v: "1080x1920", label: translateUiText("竖屏 1080×1920") },
    { v: "1080x1080", label: translateUiText("方形 1080×1080") },
  ];
  const vpMenuLabel = (() => {
    if (viewport === "custom") return `${translateUiText("自定义")} ${viewportW}×${viewportH}`;
    if (viewport.startsWith("c:")) return viewport.slice(2).replace("x", "×");
    return (vpBuiltins.find((b) => b.v === viewport) || vpBuiltins[0]).label;
  })();

  const controlLive = async (action: "pause" | "resume" | "skip" | "jump", step?: number) => {
    if (!projectId) return;
    const d = await post<{ ok?: boolean; error?: string }>("/control", { project: projectId, action, ...(step === undefined ? {} : { step }) });
    if (!d?.ok) { setSceneMsg({ kind: "error", text: d?.error || "控制命令失败" }); return; }
    if (action === "jump" && step !== undefined) setSceneMsg({ kind: "ok", text: `已请求跳到第 ${step} 步` });
    else if (action === "skip") setSceneMsg({ kind: "ok", text: "已请求跳过当前步骤" });
    else setSceneMsg({ kind: "ok", text: action === "pause" ? "已暂停" : "已继续" });
    await refreshStatus(projectId);
  };

  // Effective one-run viewport override (scene default = null). "custom" reads the
  // W/H inputs, "c:WxH" is a saved preset; presets are plain "WxH". Same bounds
  // as the server's parseViewport.
  const effectiveViewport = (): { width: number; height: number } | null => {
    const raw = viewport === "custom" ? `${viewportW}x${viewportH}` : viewport.startsWith("c:") ? viewport.slice(2) : viewport;
    if (!raw) return null;
    const [w, h] = raw.split("x").map(Number);
    if (!(w >= 200 && w <= 3840 && h >= 200 && h <= 2160)) return null;
    return { width: w, height: h };
  };

  const saveViewportPreset = () => {
    const raw = `${viewportW}x${viewportH}`;
    const [w, h] = raw.split("x").map(Number);
    if (!(w >= 200 && w <= 3840 && h >= 200 && h <= 2160)) {
      setSceneMsg({ kind: "error", text: translateUiText("宽高超出范围（200..3840 × 200..2160）") });
      return;
    }
    const next = [raw, ...viewportPresets.filter((p) => p !== raw)].slice(0, 8);
    setViewportPresets(next);
    saveViewportPresets(next);
    setViewport(`c:${raw}`);
    setSceneMsg({ kind: "ok", text: translateUiText("已保存视口预设") });
  };

  const deleteViewportPreset = () => {
    if (!viewport.startsWith("c:")) return;
    const raw = viewport.slice(2);
    const next = viewportPresets.filter((p) => p !== raw);
    setViewportPresets(next);
    saveViewportPresets(next);
    setViewport("");
  };

  const runPipeline = async (kind: "dryrun" | "record" | "live" | "compose" | "cancel") => {
    if (!projectId) return;
    // saving first is what the user means by "run": the runner only sees scene.json
    if (kind !== "cancel" && sceneDirty.current && !(await saveScene())) return;
    setBusy(true);
    let body: Record<string, unknown> = { project: projectId };
    if (panelSessionId) body.sessionId = panelSessionId;
    if (kind === "compose") body.resynth = resynth;
    // viewport override applies to every browser mode (record / live / dryrun)
    const vp = effectiveViewport();
    if (vp && (kind === "record" || kind === "live" || kind === "dryrun")) body.viewport = vp;
    if (displayOverride && (kind === "record" || kind === "live" || kind === "dryrun")) {
      body.display = displayOverride === "vnc" && /^\d{1,5}$/.test(vncDisplay.trim()) && Number(vncDisplay) > 0
        ? `vnc:${Number(vncDisplay)}`
        : displayOverride;
    }
    if ((kind === "record" || kind === "live" || kind === "dryrun") && activeLanguage) body.language = activeLanguage;
    if (checksOff && (kind === "record" || kind === "live" || kind === "dryrun")) body.checks = "off";
    const d = await post<{ ok?: boolean; error?: string; runId?: string }>(`/${kind}`, body);
    setBusy(false);
    if (!d?.ok) setSceneMsg({ kind: "error", text: d?.error || "start failed" });
    else if (kind === "record") setTab("overview");
    await refreshStatus(projectId);
  };

  const dryrunTo = async (index: number) => {
    if (!projectId) return;
    if (sceneDirty.current && !(await saveScene())) return;
    setBusy(true);
    const d = await post<{ ok?: boolean; error?: string }>("/dryrun", { project: projectId, until: index, ...(panelSessionId ? { sessionId: panelSessionId } : {}) });
    setBusy(false);
    setSceneMsg(d?.ok ? { kind: "ok", text: `试运行到第 ${index} 步已开始（概览看结果）` } : { kind: "error", text: d?.error || "dryrun failed" });
    if (d?.ok) setTab("overview");
    await refreshStatus(projectId);
  };

  const batch = async (mode: "record" | "check") => {
    if (sceneDirty.current && !(await uiConfirm({ message: translateUiText("当前工程有未保存修改；批量任务使用磁盘上的 scene.json。继续？"), danger: true }))) return;
    setBusy(true);
    const d = await post<{ ok?: boolean; results?: Array<{ projectId: string; ok: boolean; queued?: boolean; skipped?: boolean; error?: string }> }>("/record-all", { ...(mode === "check" ? { compose: false, mode: "check" } : { compose: true }), ...(checksOff ? { checks: "off" } : {}), workspace: activeWorkspace, ...(panelSessionId ? { sessionId: panelSessionId } : {}) });
    setBusy(false);
    const skipped = (d?.results || []).filter((r) => r.skipped).length;
    const started = (d?.results || []).filter((r) => r.ok && !r.queued && !r.skipped).length;
    const queued = (d?.results || []).filter((r) => r.queued).length;
    setSceneMsg(d?.ok ? { kind: "ok", text: `${mode === "check" ? "预演" : "录制"}全部：启动 ${started}，排队 ${queued}${skipped ? `，跳过运行中 ${skipped}` : ""}` } : { kind: "error", text: "批量启动失败" });
    await refreshHealth();
  };

  const applyPacing = (preset: PacingPreset) => {
    applyScene((sc) => { sc.pacing = { ...PACING_PRESETS[preset] }; });
  };

  const createProject = async () => {
    if (sceneDirty.current && !(await uiConfirm({ message: translateUiText("当前工程有未保存修改，创建新工程会丢弃。继续？"), danger: true }))) return;
    const name = newName.trim();
    if (!name) { setModalMsg("请填写工程名称"); return; }
    const d = await post<{ ok?: boolean; id?: string; error?: string }>("/projects", { name, workspace: newWorkspace || activeWorkspace, template: newTemplate, targetUrl: newTarget.trim() || undefined, pacingPreset: newPacing, language: newLanguage });
    if (!d?.ok || !d.id) { setModalMsg(d?.error || "创建失败"); return; }
    setNewOpen(false); setNewName(""); setNewTarget(""); setNewTemplate("blank"); setNewPacing("natural"); setNewLanguage(hostLanguage); setModalMsg("");
    setProjectId(d.id);
    setActiveWorkspace(newWorkspace || activeWorkspace);
    if (narrow) setSidebarOpen(false);
    await refreshProjects(d.id);
    await loadScene(d.id);
    await refreshStatus(d.id);
  };

  const doRename = async () => {
    const target = renameTarget || projectId;
    if (!target) return;
    // renaming rewrites scene.json on disk — save pending edits first
    if (target === projectId && sceneDirty.current && !(await saveScene())) return;
    const name = renameName.trim();
    const newId = renameId.trim();
    if (!name) { setModalMsg("名称不能为空"); return; }
    const d = await patch<{ ok?: boolean; id?: string; error?: string }>("/projects", { project: target, name, newId: newId && newId !== target ? newId : undefined });
    if (!d?.ok) { setModalMsg(d?.error || "重命名失败"); return; }
    const nextId = d.id || target;
    setRenameOpen(false); setModalMsg("");
    await refreshProjects(nextId);
    if (target === projectId) {
      setProjectId(nextId);
      await loadScene(nextId);
      await refreshStatus(nextId);
    }
    setSceneMsg({ kind: "ok", text: `已重命名为 ${name}${nextId !== target ? `（目录 ID → ${nextId}）` : ""}` });
  };

  const duplicate = async (id: string) => {
    if (id === projectId && sceneDirty.current && !(await saveScene())) return;
    const d = await post<{ ok?: boolean; id?: string; workspaceId?: string; error?: string }>("/projects/duplicate", { project: id });
    if (!d?.ok || !d.id) { setSceneMsg({ kind: "error", text: d?.error || "复制失败" }); return; }
    await refreshProjects(d.id);
    if (d.workspaceId) setActiveWorkspace(d.workspaceId);
    await switchProject(d.id);
    setSceneMsg({ kind: "ok", text: `已复制为 ${d.id}` });
  };

  const exportBundle = async (id: string) => {
    const r = await fetch(apiUrl(`${API}/projects/bundle?project=${encodeURIComponent(id)}`), { cache: "no-store" }); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
    if (!r.ok) { setSceneMsg({ kind: "error", text: "导出工程包失败" }); return; }
    try {
      const blob = await r.blob();
      const row = projects.find((p) => p.id === id);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${row?.dirId || id}.zip`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      setSceneMsg({ kind: "ok", text: "工程包（scene + scripts + assets + blocks）已导出" });
    } catch { setSceneMsg({ kind: "error", text: "浏览器阻止了下载" }); }
  };

  const importBundle = async (file: File) => {
    if (sceneDirty.current && !(await uiConfirm({ message: translateUiText("当前工程有未保存修改，导入工程包会切换工程。继续？"), danger: true }))) return;
    setBusy(true);
    try {
      const name = file.name.replace(/\.zip$/i, "");
      const r = await fetch(apiUrl(`${API}/projects/bundle-import?name=${encodeURIComponent(name)}&workspace=${encodeURIComponent(activeWorkspace)}`), { // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
        method: "POST", headers: { "content-type": "application/zip" }, body: file,
      });
      const d = await r.json().catch(() => null);
      if (!r.ok || !d?.ok) throw new Error(d?.error || `HTTP ${r.status}`);
      await refreshProjects(d.id);
      setProjectId(d.id);
      if (d.workspaceId) setActiveWorkspace(d.workspaceId);
      if (narrow) setSidebarOpen(false);
      await loadScene(d.id);
      await refreshStatus(d.id);
      setSceneMsg({ kind: "ok", text: "工程包已导入" });
    } catch (e) { setSceneMsg({ kind: "error", text: String((e as Error).message || e) }); }
    setBusy(false);
  };

  const exportScene = async (id: string) => {
    const d = await api<{ ok?: boolean; scene?: unknown; error?: string }>(`/projects/export?project=${encodeURIComponent(id)}`); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
    if (!d?.ok) { setSceneMsg({ kind: "error", text: d?.error || "导出失败" }); return; }
    try {
      const blob = new Blob([JSON.stringify(d.scene, null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      const row = projects.find((p) => p.id === id);
      a.download = `${row?.dirId || id}.scene.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      setSceneMsg({ kind: "ok", text: "scene.json 已导出" });
    } catch { setSceneMsg({ kind: "error", text: "浏览器阻止了下载" }); }
  };

  const deleteProjectById = async (id: string) => {
    const dirtyHint = id === projectId && sceneDirty.current ? "\n当前有未保存修改，也会一并丢弃。" : "";
    const row = projects.find((p) => p.id === id);
    if (!(await uiConfirm({ message: `${translateUiText("删除工程")} ${row?.dirId || id}？\n${translateUiText("会连同产物移入系统回收站，可在系统回收站恢复。")}${dirtyHint}`, danger: true }))) return;
    const d = await post<{ ok?: boolean; path?: string; error?: string }>("/projects/delete", { project: id });
    if (!d?.ok) { setSceneMsg({ kind: "error", text: d?.error || "删除失败" }); return; }
    setSceneMsg({ kind: "ok", text: `已移入系统回收站：${d.path || ""}` });
    if (id === projectId) { setProjectId(""); setSceneText(""); setRuns([]); setJob(null); setPreview(null); setDirtyFlag(false); }
    await refreshProjects();
  };

  const cleanupTempById = async (id: string) => {
    if (!(await uiConfirm({ message: translateUiText("清理该工程的运行临时文件（pass-a / frame / shots）？直接删除，不进回收站。"), danger: true }))) return;
    const d = await post<{ ok?: boolean; bytes?: number; removed?: string[] }>("/runs/cleanup-temp", { project: id });
    setSceneMsg({ kind: "ok", text: `已清理 ${(d?.removed || []).length} 个临时文件 · ${Math.round((d?.bytes || 0) / 1024)}KB` });
  };

  const importScene = async (file: File) => {
    if (sceneDirty.current && !(await uiConfirm({ message: translateUiText("当前工程有未保存修改，导入并切换工程会丢弃。继续？"), danger: true }))) return;
    let parsed: unknown;
    try { parsed = JSON.parse(await file.text()); } catch { setSceneMsg({ kind: "error", text: "文件不是合法 JSON" }); return; }
    const base = (parsed as { name?: string })?.name || file.name.replace(/\.json$/i, "");
    const name = await uiPrompt({ message: translateUiText("导入为工程（名称）"), value: base });
    if (!name) return;
    const d = await post<{ ok?: boolean; id?: string; workspaceId?: string; error?: string; warnings?: string[] }>("/projects/import", { name, scene: parsed, workspace: activeWorkspace });
    if (!d?.ok || !d.id) { setSceneMsg({ kind: "error", text: d?.error || "导入失败" }); return; }
    await refreshProjects(d.id);
    setProjectId(d.id);
    if (d.workspaceId) setActiveWorkspace(d.workspaceId);
    if (narrow) setSidebarOpen(false);
    await loadScene(d.id);
    await refreshStatus(d.id);
    setSceneMsg({ kind: "ok", text: `已导入 ${d.id}` + (d.warnings?.length ? `（${d.warnings.length} 条警告）` : "") });
  };

  const importArgo = async (file: File) => {
    let parsed: unknown;
    try { parsed = JSON.parse(await file.text()); } catch { setSceneMsg({ kind: "error", text: "Argo 文件不是合法 JSON" }); return; }
    const isManifest = Array.isArray(parsed) || !!(parsed && typeof parsed === "object" && Array.isArray((parsed as { scenes?: unknown }).scenes));
    const manifest = Array.isArray(parsed) ? parsed : (parsed as { scenes?: unknown })?.scenes;
    const config = !isManifest && parsed && typeof parsed === "object" ? parsed : (parsed as { config?: unknown })?.config;
    if (!isManifest && !config) { setSceneMsg({ kind: "error", text: "无法识别：需要 Argo scenes 数组、{scenes:[...]} 或 Argo config JSON" }); return; }
    const d = await post<{ ok?: boolean; applied?: number; appended?: number; warnings?: string[]; error?: string }>("/scene/import-argo", {
      project: projectId,
      manifest: isManifest ? manifest : [],
      config: config || undefined,
      mode: "merge",
    });
    if (!d?.ok) { setSceneMsg({ kind: "error", text: d?.error || "Argo 导入失败" }); return; }
    await loadScene(projectId);
    const warn = (d.warnings || []).slice(0, 3).join("; ");
    setSceneMsg({ kind: warn ? "ok" : "ok", text: `Argo 导入：合并 ${d.applied || 0} 条，追加 ${d.appended || 0} 条${warn ? `（${warn}${(d.warnings || []).length > 3 ? " …" : ""}）` : ""}` });
  };

  const exportArgo = async () => {
    if (!projectId) return;
    const d = await api<{ ok?: boolean; scenes?: unknown[]; warnings?: string[]; error?: string }>(`/scene/export-argo?project=${encodeURIComponent(projectId)}`); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
    if (!d?.ok) { setSceneMsg({ kind: "error", text: d?.error || "Argo 导出失败" }); return; }
    try {
      const blob = new Blob([JSON.stringify(d.scenes || [], null, 2)], { type: "application/json" });
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${currentProject?.dirId || projectId.replace(/[\\/]/g, "_")}.scenes.json`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      const warn = (d.warnings || []).length ? `（${d.warnings![0]}${d.warnings!.length > 1 ? " …" : ""}）` : "";
      setSceneMsg({ kind: "ok", text: `已导出 Argo scenes.json（${(d.scenes || []).length} 条）${warn}` });
    } catch { setSceneMsg({ kind: "error", text: "浏览器阻止了下载" }); }
  };

  const exportSheet = async (id: string, format: "xlsx" | "csv") => {
    if (!id) return;
    const r = await fetch(apiUrl(`${API}/scene/export-sheet?project=${encodeURIComponent(id)}&format=${format}`), { cache: "no-store" }); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
    if (!r.ok) {
      const d = await r.json().catch(() => null) as { error?: string } | null;
      setSceneMsg({ kind: "error", text: d?.error || "步骤表导出失败" });
      return;
    }
    try {
      const blob = await r.blob();
      const row = projects.find((p) => p.id === id);
      const a = document.createElement("a");
      a.href = URL.createObjectURL(blob);
      a.download = `${row?.dirId || id.replace(/[\\/]/g, "_")}.steps.${format}`;
      a.click();
      setTimeout(() => URL.revokeObjectURL(a.href), 2000);
      setSceneMsg({ kind: "ok", text: `步骤表已导出（${format}）` });
    } catch { setSceneMsg({ kind: "error", text: "浏览器阻止了下载" }); }
  };

  const importSheet = async (file: File) => {
    if (!projectId) { setSceneMsg({ kind: "error", text: "先选择工程，再导入步骤表" }); return; }
    if (sceneDirty.current && !(await uiConfirm({ message: translateUiText("当前工程有未保存修改，导入步骤表会基于已保存版本合并。继续？"), danger: true }))) return;
    setBusy(true);
    setSceneMsg({ kind: "ok", text: "AI 正在识别步骤表…（可能需要 10–60 秒）" });
    try {
      const buf = await file.arrayBuffer();
      const d = await api<{ ok?: boolean; mode?: string; steps?: number; rows?: number; warnings?: string[]; error?: string }>(
        `/scene/import-sheet?project=${encodeURIComponent(projectId)}&mode=merge`, // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
        { method: "POST", headers: { "content-type": "application/octet-stream" }, body: buf },
      );
      if (!d?.ok) { setSceneMsg({ kind: "error", text: d?.error || "步骤表导入失败" }); return; }
      await loadScene(projectId);
      const warn = (d.warnings || []).slice(0, 3).join("; ");
      setSceneMsg({ kind: "ok", text: `步骤表导入：AI 生成 ${d.steps || 0} 步（${d.rows || 0} 行）${warn ? `（${warn}…）` : ""}` });
    } catch (e) { setSceneMsg({ kind: "error", text: String((e as Error).message || e) }); }
    setBusy(false);
  };

  const openVnc = async () => {
    try {
      const sceneDisplay = String(sceneFieldLocal(sceneText, "target.display") || "");
      const source = displayOverride === "vnc"
        ? (vncDisplay.trim() ? `vnc:${vncDisplay.trim()}` : "vnc")
        : (displayOverride || sceneDisplay);
      const displayMatch = /^vnc:(\d{1,5})$/.exec(source);
      const num = displayMatch && Number(displayMatch[1]) > 0 && Number(displayMatch[1]) <= 65535 ? Number(displayMatch[1]) : undefined;
      const start = async () => {
        await fetch(apiUrl("/api/extensions/aiti-ui-env/vnc"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(num ? { action: "start", displayNum: num } : { action: "start" }),
        }).catch(() => null);
      };
      let d = await fetch(apiUrl("/api/extensions/aiti-ui-env/vnc-session"), {
        method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify(num ? { displayNum: num } : {}),
      }).then((r) => r.json()).catch(() => null);
      if (!d?.ok || !d.path) {
        await start();
        d = await fetch(apiUrl("/api/extensions/aiti-ui-env/vnc-session"), {
          method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify(num ? { displayNum: num } : {}),
        }).then((r) => r.json()).catch(() => null);
      }
      if (!d?.ok || !d.path) { setSceneMsg({ kind: "error", text: "VNC 不可用：请确认 aiti-ui-env 已启用并启动虚拟屏" }); return; }
      // apiUrl() already carries the host basePath (e.g. /dev); strip the extension API
      // prefix to get the mount root for the noVNC viewer.
      const api = new URL(apiUrl(""), location.origin);
      const basePath = api.pathname.replace(/\/api\/extensions\/[^/]+\/?$/, "");
      window.open(location.origin + basePath + d.path, "_blank", "noopener");
    } catch (e) { setSceneMsg({ kind: "error", text: `VNC 打开失败：${String((e as Error).message || e)}` }); }
  };

  const changeSceneLanguage = (lang: string) => {
    applyScene((sc) => {
      sc.baseLanguage = sc.baseLanguage || "zh-CN";
      sc.language = lang;
      sc.tts = { ...(sc.tts || {}) };
      if (!sc.tts.voice || isKnownDefaultVoice(sc.tts.voice)) sc.tts.voice = defaultVoiceForLanguage(lang);
      sc.tts.lang = lang;
      sc.subtitle = { ...(sc.subtitle || {}), lang };
    });
  };

  const toggleWorkspaceCollapse = (id: string) => {
    setCollapsedWorkspaces((prev) => {
      const next = { ...prev, [id]: !prev[id] };
      try { localStorage.setItem(WORKSPACE_COLLAPSE_KEY, JSON.stringify(next)); } catch { /* ignore */ }
      return next;
    });
  };

  const refreshWorkspacesOnly = async () => {
    const d = await api<{ workspaces?: WorkspaceRow[] }>("/workspaces");
    setWorkspaces(d?.workspaces || []);
  };

  const addWorkspace = async () => {
    const path = workspacePath.trim();
    if (!path) { setModalMsg("请填写工作区目录"); return; }
    const d = await post<{ ok?: boolean; workspace?: WorkspaceRow; error?: string }>("/workspaces", { path, name: workspaceName.trim() || undefined });
    if (!d?.ok || !d.workspace) { setModalMsg(d?.error || "添加工作区失败"); return; }
    setWorkspaceOpen(false); setWorkspacePath(""); setWorkspaceName(""); setModalMsg("");
    setActiveWorkspace(d.workspace.id);
    await refreshProjects();
  };

  const toggleWorkspacePin = async (id: string) => {
    const w = workspaces.find((x) => x.id === id);
    if (!w || w.system) return;
    const d = await patch<{ ok?: boolean; error?: string }>("/workspaces", { id, pinned: !w.pinned });
    if (!d?.ok) { setSceneMsg({ kind: "error", text: d?.error || "固定工作区失败" }); return; }
    await refreshProjects();
  };

  const renameWorkspace = async (id: string) => {
    const w = workspaces.find((x) => x.id === id);
    if (!w || w.system) return;
    const name = await uiPrompt({ message: translateUiText("工作区名称"), value: w.name });
    if (!name || name === w.name) return;
    const d = await patch<{ ok?: boolean; error?: string }>("/workspaces", { id, name });
    if (!d?.ok) { setSceneMsg({ kind: "error", text: d?.error || "重命名失败" }); return; }
    await refreshProjects();
  };

  const removeWorkspace = async (id: string) => {
    const w = workspaces.find((x) => x.id === id);
    if (!w || w.system) return;
    if (!(await uiConfirm({ message: `${translateUiText("移除工作区")} ${w.name}？\n${translateUiText("只从列表移除，不会删除磁盘文件。")}`, danger: true }))) return;
    const d = await api<{ ok?: boolean; error?: string }>("/workspaces", { method: "DELETE", headers: { "content-type": "application/json" }, body: JSON.stringify({ id }) });
    if (!d?.ok) { setSceneMsg({ kind: "error", text: d?.error || "移除失败" }); return; }
    if (activeWorkspace === id) setActiveWorkspace("managed");
    await refreshProjects();
  };

  const openNewProject = (workspaceId: string) => {
    setNewWorkspace(workspaceId);
    setNewOpen(true);
    setModalMsg("");
  };

  const openAcquireWorkspace = async () => {
    // Quickstart is lazy: materialize it on demand before probing its open service.
    try { await Promise.resolve((getHostCtx() as any)?.ensureMaterialized?.("aiti-quickstart")); } catch { /* old host / disabled */ }
    const svc = extSvc<{ open?: () => void }>("aiti-quickstart.open");
    if (!svc || typeof svc.open !== "function") {
      setModalMsg("aiti-quickstart 未启用：请先在扩展管理中启用「快速上手 / Workspace Hub」");
      return;
    }
    try {
      // Workspace Hub accepts an optional onSelect detail: clone/upload/local/new
      // choices are returned here instead of switching the new-session cwd.
      window.dispatchEvent(new CustomEvent("aiti-quickstart:open-hub", {
        detail: { onSelect: (root: string) => { setWorkspacePath(root); setModalMsg(`已选择：${root}。点「添加」打开此工作区。`); } },
      }));
    } catch { setModalMsg("无法打开获取工作区"); }
  };

  const uploadWorkspace = () => {
    const svc = extSvc<{ open?: (cb: { onSelect: (root: string) => void; onClose: () => void }) => void }>("session-manager.uploadWorkspace");
    if (!svc || typeof svc.open !== "function") { setModalMsg("session-manager 未启用：无法使用上传工作区"); return; }
    try {
      svc.open({ onSelect: (root) => setWorkspacePath(root), onClose: () => {} });
    } catch { setModalMsg("打开上传工作区失败"); }
  };

  const togglePin = (id: string) => {
    const next = pins.includes(id) ? pins.filter((p) => p !== id) : [...pins, id];
    setPins(next);
    try { localStorage.setItem(PIN_KEY, JSON.stringify(next)); } catch { /* ignore */ }
  };

  const filteredProjects = useMemo(() => {
    const q = search.trim().toLowerCase();
    let rows = projects.filter((p) => !q || `${p.id} ${p.name} ${p.dirId || ""} ${p.target || ""}`.toLowerCase().includes(q));
    if (filter === "runs") rows = rows.filter((p) => p.runs > 0);
    if (filter === "running") rows = rows.filter((p) => runningIds.has(p.id) || queuedIds.has(p.id));
    rows = [...rows].sort((a, b) => {
      const pa = pins.includes(a.id) ? 1 : 0;
      const pb = pins.includes(b.id) ? 1 : 0;
      if (pa !== pb) return pb - pa;
      return b.updatedAt - a.updatedAt;
    });
    return rows;
  }, [projects, search, filter, pins, runningIds, queuedIds]);

  const workspaceGroups = useMemo(() => workspaces.map((w) => ({
    workspace: w,
    rows: filteredProjects.filter((p) => (p.workspaceId || "managed") === w.id),
  })), [workspaces, filteredProjects]);

  const steps = useMemo(() => {
    const s = job?.steps || {};
    return Object.keys(s).map(Number).sort((a, b) => a - b).map((k) => [k, s[k]] as const);
  }, [job]);

  const tabs: Array<[typeof tab, string, number?]> = [
    ["overview", "概览"],
    ["scene", "场景", sceneSteps.length || undefined],
    ["assets", "资产"],
    ["export", "导出"],
    ["runs", "产物", runs.length || undefined],
  ];

  // Host fullscreen already anchors the panel at the viewport origin; using 96vw/92vh
  // left a visible gap on the right/bottom and made the layout look clipped.
  const isFloat = face === "float";
  const dialogW = !isFloat ? "100%" : narrow || fullscreen ? "100vw" : 1240;
  const dialogH = !isFloat ? "100%" : narrow ? "100dvh" : fullscreen ? "100vh" : 760;
  const drawerWidth = Math.min(340, Math.max(250, (containerW || (typeof window !== "undefined" ? window.innerWidth : 390)) * 0.86));

  const runSettings = (
    <>
      {/* Custom-drawn viewport dropdown — see the vpMenuOpen state comment above. */}
      <div style={{ position: "relative", minWidth: 0, ...(narrow ? {} : { width: 146 }) }}>
        <button type="button" data-vs-select="1" onClick={() => setVpMenuOpen((v) => !v)}
          style={{ ...styleInput, width: "100%", display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6, textAlign: "left", cursor: "pointer" }}
          title="本次运行视口覆盖（录制/实时/预演通用，不改 scene.json）；菜单底部「自定义宽高」可存为预设复用">
          <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{vpMenuLabel}</span>
          <span aria-hidden="true" style={{ color: "var(--text-muted)", fontSize: 10, flexShrink: 0 }}>▾</span>
        </button>
        {vpMenuOpen && (
          <>
            <div style={{ position: "fixed", inset: 0, zIndex: 29 }} onPointerDown={() => setVpMenuOpen(false)} />
            <div role="listbox" aria-label={translateUiText("视口：场景默认")}
              style={{ position: "absolute", top: "calc(100% + 4px)", left: 0, right: 0, zIndex: 30, background: "var(--bg,#fff)", border: "1px solid var(--border)", borderRadius: 10, boxShadow: "0 12px 40px rgba(0,0,0,.22)", overflowY: "auto", maxHeight: 300, padding: 4 }}>
              {vpBuiltins.map((it) => (
                <button key={it.v || "default"} type="button" role="option" aria-selected={viewport === it.v}
                  onClick={() => { setViewport(it.v); setVpMenuOpen(false); }}
                  style={{ display: "flex", width: "100%", alignItems: "center", gap: 6, padding: "8px 10px", border: "none", background: viewport === it.v ? "rgba(99,102,241,.12)" : "transparent", color: "var(--text)", fontSize: 12.5, borderRadius: 7, cursor: "pointer", textAlign: "left" }}>
                  <span style={{ width: 14, color: "var(--primary,#4f46e5)", flexShrink: 0 }}>{viewport === it.v ? "✓" : ""}</span>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{it.label}</span>
                </button>
              ))}
              {viewportPresets.length > 0 && (
                <div style={{ fontSize: 10, color: "var(--text-muted)", padding: "5px 10px 2px" }}>{translateUiText("自定义视口")}</div>
              )}
              {viewportPresets.map((p) => (
                <button key={p} type="button" role="option" aria-selected={viewport === `c:${p}`}
                  onClick={() => { setViewport(`c:${p}`); setVpMenuOpen(false); }}
                  style={{ display: "flex", width: "100%", alignItems: "center", gap: 6, padding: "8px 10px", border: "none", background: viewport === `c:${p}` ? "rgba(99,102,241,.12)" : "transparent", color: "var(--text)", fontSize: 12.5, borderRadius: 7, cursor: "pointer", textAlign: "left" }}>
                  <span style={{ width: 14, color: "var(--primary,#4f46e5)", flexShrink: 0 }}>{viewport === `c:${p}` ? "✓" : ""}</span>
                  <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.replace("x", "×")}</span>
                </button>
              ))}
              <div style={{ borderTop: "1px solid var(--border)", margin: "4px 2px" }} />
              <button type="button"
                onClick={() => { setVpMenuOpen(false); setViewport("custom"); }}
                style={{ display: "flex", width: "100%", alignItems: "center", gap: 6, padding: "9px 10px", border: "none", background: "transparent", color: "var(--primary,#4f46e5)", fontSize: 12.5, fontWeight: 600, borderRadius: 7, cursor: "pointer", textAlign: "left" }}>
                <span style={{ width: 14, flexShrink: 0 }}>✎</span>
                <span>{translateUiText("自定义宽高…")}</span>
              </button>
            </div>
          </>
        )}
      </div>
      {(viewport === "custom" || viewport.startsWith("c:")) && (
        <div style={{ display: "flex", gap: 4, alignItems: "center", gridColumn: narrow ? "1 / -1" : undefined }}>
          <input type="number" min={200} max={3840} step={10} value={viewportW} onChange={(e) => { setViewportW(Number(e.target.value)); if (viewport.startsWith("c:")) setViewport("custom"); }} style={{ ...styleInput, width: 76 }} title={translateUiText("视口宽")} />
          <span style={{ ...muted, fontSize: 11 }}>×</span>
          <input type="number" min={200} max={2160} step={10} value={viewportH} onChange={(e) => { setViewportH(Number(e.target.value)); if (viewport.startsWith("c:")) setViewport("custom"); }} style={{ ...styleInput, width: 76 }} title={translateUiText("视口高")} />
          {viewport === "custom" && (
            <button type="button" style={{ ...btn.tiny, flexShrink: 0 }} title="把当前宽高保存为预设，下拉里随时复用（最多 8 个）" onClick={saveViewportPreset}>{translateUiText("存为预设")}</button>
          )}
          {viewport.startsWith("c:") && (
            <button type="button" style={{ ...btn.tiny, flexShrink: 0 }} title="删除选中的自定义预设" onClick={deleteViewportPreset}>{translateUiText("删预设")}</button>
          )}
        </div>
      )}
      <select data-vs-select="1" style={{ ...styleInput, width: narrow ? "100%" : 146 }} value={displayOverride} onChange={(e) => setDisplayOverride(e.target.value)} title="本次运行显示：本机桌面或 aiti-ui-env 虚拟 VNC（不改 scene.json）">
        <option value="">显示：场景默认</option>
        <option value="host">本机桌面</option>
        <option value="vnc">虚拟 VNC</option>
      </select>
      {displayOverride === "vnc" && (
        <input type="number" min={1} max={65535} value={vncDisplay} onChange={(e) => setVncDisplay(e.target.value)}
          placeholder="屏号（空=默认）" title="虚拟屏号：留空用 aiti-ui-env 默认屏；填 200 等指定某块屏"
          style={{ ...styleInput, width: narrow ? "100%" : 110 }} />
      )}
      <select data-vs-select="1" style={{ ...styleInput, width: narrow ? "100%" : 126, gridColumn: narrow ? "1 / -1" : undefined }} disabled={!projectId} value={activeLanguage} onChange={(e) => changeSceneLanguage(e.target.value)} title="旁白/字幕语言（切换后编辑该语言的翻译）">
        {languageOptions.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
      </select>
      <label data-vs-checks-off="1" style={{ ...muted, display: "flex", alignItems: "center", gap: 4, fontSize: 11, cursor: "pointer" }} title="本次运行跳过全部 guard/expect 闸门（含隐式与显式）；不改 scene.json">
        <input type="checkbox" checked={checksOff} onChange={(e) => setChecksOff(e.target.checked)} />
        {translateUiText("跳过校验")}
      </label>
    </>
  );

  const projectRow = (p: ProjectRow) => {
    const active = p.id === projectId;
    const isRunning = runningIds.has(p.id);
    const isQueued = queuedIds.has(p.id);
    const dirId = p.dirId || p.id;
    return (
      <div key={p.id} style={{ position: "relative", marginBottom: 4 }}>
        <button type="button" data-vs-project={p.id} onClick={() => void switchProject(p.id)}
          style={{
            display: "block", width: "100%", textAlign: "left", padding: "7px 9px 7px 18px", borderRadius: 9,
            border: active ? "1px solid rgba(99,102,241,.5)" : "1px solid transparent",
            background: active ? "rgba(99,102,241,.10)" : "none", color: "var(--text)", cursor: "pointer",
          }}>
          <div style={{ display: "flex", alignItems: "center", gap: 5 }}>
            {pins.includes(p.id) && <span style={{ fontSize: 10 }}>★</span>}
            <span style={{ fontSize: 12.5, fontWeight: active ? 600 : 500, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.name}</span>
            <span style={{ width: 7, height: 7, borderRadius: 99, background: isRunning ? "#2563eb" : isQueued ? "#d97706" : "#9ca3af" }} />
          </div>
          <div style={{ ...muted, fontSize: 10.5, display: "flex", gap: 6 }}>
            <span style={{ ...mono, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 100 }}>{dirId}</span>
            <span>{p.runs} 条</span>
            {p.target && <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{p.target}</span>}
          </div>
        </button>
        <button type="button" title="工程操作：重命名、复制、导出、清理、删除" style={{ position: "absolute", right: 4, top: 5, ...btn.tiny, padding: "0 5px", opacity: 0.7 }}
          onClick={(e) => { e.stopPropagation(); setMenuFor(menuFor === p.id ? null : p.id); setWorkspaceMenuFor(null); }}>⋮</button>
        {menuFor === p.id && (
          <div style={{ position: "absolute", right: 4, top: 28, zIndex: 20, background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 9, boxShadow: "0 10px 30px rgba(0,0,0,.2)", padding: 4, minWidth: 150, fontSize: 11.5 }}
            onMouseLeave={() => setMenuFor(null)}>
            {[
              ...(isRunning ? [["取消运行中的任务", () => { void post("/cancel", { project: p.id }).then(() => { setSceneMsg({ kind: "ok", text: "已请求取消" }); void refreshStatus(p.id); }); setMenuFor(null); }]] : []),
              ...(isQueued ? [["取消排队", () => { void post("/queue/clear", { project: p.id }).then((r) => { setSceneMsg({ kind: "ok", text: `已移出队列：${(r?.removed || []).join(", ")}` }); void refreshHealth(); }); setMenuFor(null); }]] : []),
              ["置顶/取消置顶", () => { togglePin(p.id); setMenuFor(null); }],
              ["重命名 / 改 ID…", () => { setRenameTarget(p.id); setRenameName(p.name); setRenameId(dirId); setModalMsg(""); setRenameOpen(true); setMenuFor(null); }],
              ["复制工程", () => { void duplicate(p.id); setMenuFor(null); }],
              ["导出 scene.json", () => { void exportScene(p.id); setMenuFor(null); }],
              ["导出工程包（zip）", () => { void exportBundle(p.id); setMenuFor(null); }],
              ["导出步骤表（Excel）", () => { void exportSheet(p.id, "xlsx"); setMenuFor(null); }],
              ["导出 Argo scenes.json", () => { void (async () => {
                const d = await api<{ ok?: boolean; scenes?: unknown[]; warnings?: string[]; error?: string }>(`/scene/export-argo?project=${encodeURIComponent(p.id)}`); // url-path-ok: project/workspace are whitelisted opaque ids, never filesystem paths
                if (!d?.ok) { setSceneMsg({ kind: "error", text: d?.error || "Argo 导出失败" }); return; }
                try {
                  const blob = new Blob([JSON.stringify(d.scenes || [], null, 2)], { type: "application/json" });
                  const a = document.createElement("a");
                  a.href = URL.createObjectURL(blob);
                  a.download = `${dirId}.scenes.json`;
                  a.click();
                  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
                  setSceneMsg({ kind: "ok", text: `已导出 ${dirId}.scenes.json` });
                } catch { setSceneMsg({ kind: "error", text: "浏览器阻止了下载" }); }
              })(); setMenuFor(null); }],
              ["清理临时文件", () => { void cleanupTempById(p.id); setMenuFor(null); }],
              ["复制数据目录", () => {
                const dir = p.dir || `${health?.stateDir || ""}/video-studio/${dirId}`;
                void navigator.clipboard?.writeText(dir).then(() => setSceneMsg({ kind: "ok", text: `已复制：${dir}` })).catch(() => setSceneMsg({ kind: "ok", text: dir }));
                setMenuFor(null);
              }],
              ["删除（系统回收站）", () => { void deleteProjectById(p.id); setMenuFor(null); }],
            ].map(([label, fn]: any) => (
              <button key={label} type="button" onClick={fn}
                style={{ display: "block", width: "100%", textAlign: "left", padding: "5px 7px", borderRadius: 6, border: "none", background: "none", color: label.startsWith("删除") ? "#dc2626" : "var(--text)", cursor: "pointer", fontSize: 11.5 }}>{label}</button>
            ))}
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      {active && (
        <div ref={panelRef} data-vs-panel="1"
          {...(isFloat ? {
            "data-ext-float": "1",
            "data-ext-float-w": 1240,
            "data-ext-float-h": 760,
            "data-ext-float-full": "1",
            "data-ext-float-dock": "sidebar-explorer right-panel",
            role: "dialog",
            "aria-label": t("vs.app.label"),
          } : {})}
          style={isFloat ? {
            width: dialogW, height: dialogH, maxHeight: "100dvh",
            background: "var(--bg,#fff)", color: "var(--text,#111)",
            borderRadius: 16, boxShadow: "0 24px 80px rgba(0,0,0,.35)", display: "flex", flexDirection: "column",
            overflow: "hidden", zIndex: 300, border: "1px solid var(--border)",
          } : {
            position: "relative", width: "100%", height: "100%", minHeight: 0,
            background: "var(--bg,#fff)", color: "var(--text,#111)",
            display: "flex", flexDirection: "column", overflow: "hidden", border: "1px solid var(--border)",
          }}>
          {narrow && (
            <style>{`
              [data-vs-panel] [style*="grid-template-columns: 1fr 1fr"] { grid-template-columns: minmax(0,1fr) !important; }
              [data-vs-panel] [style*="repeat(3,"] { grid-template-columns: repeat(2,minmax(0,1fr)) !important; }
              [data-vs-panel] [style*="repeat(5,"] { grid-template-columns: repeat(2,minmax(0,1fr)) !important; }
              [data-vs-panel] [style*="minmax(0, 1.5fr)"] { grid-template-columns: minmax(0,1fr) minmax(0,1fr) !important; }
              [data-vs-panel] [data-vs-actions] { scrollbar-width: thin; }
              [data-vs-panel] [data-vs-actions] > * { flex-shrink: 0; }
              [data-vs-panel] [data-vs-actions] [data-vs-primary] { order: 1; }
              [data-vs-panel] [data-vs-mobile-settings] { grid-template-columns: 1fr 1fr !important; }
              [data-vs-panel] [data-vs-export-head] { flex-direction: column !important; align-items: stretch !important; }
              [data-vs-panel] [data-vs-export-head] > div { flex-wrap: wrap; }
              [data-vs-panel] [data-vs-tabs] { scrollbar-width: thin; }
              [data-vs-panel] [data-vs-tabs] > button { flex-shrink: 0; }
            `}</style>
          )}
          {/* window chrome: float face only (dock faces get their chrome from DockBody/TabBar) */}
          {isFloat && (
          <div style={{ display: "flex", alignItems: "center", gap: narrow ? 6 : 10, padding: narrow ? "7px 10px" : "9px 16px", borderBottom: "1px solid var(--border)", flexShrink: 0, background: "linear-gradient(180deg, rgba(99,102,241,.07), transparent)" }}>
            {narrow && (
              <button type="button" style={btn.tiny} title={sidebarOpen ? "收起工程列表" : "打开工程列表"} onClick={() => setSidebarOpen((v) => !v)}>
                ☰
              </button>
            )}
            <strong style={{ fontSize: narrow ? 13 : 14 }}>{narrow ? "🎬" : `🎬 ${t("vs.app.title")}`}</strong>
            {currentProject && <span style={{ ...muted, fontSize: 11, maxWidth: narrow ? 118 : undefined, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{currentProject.name}{!narrow && currentProject.dirId ? ` · ${currentProject.dirId}` : ""}</span>}
            {job && <span style={chip(stateColor(job.state))}>{job.mode} · {job.state}</span>}
            {dirty && !narrow && <span style={chip("#dc2626")}>未保存</span>}
            <div style={{ flex: 1 }} />
            <button type="button" style={btn.tiny} title="查看主要按钮说明" onClick={() => setHelpOpen(true)}>{narrow ? "?" : "? 说明"}</button>
            {!narrow && <button type="button" style={btn.tiny} title={fullscreen ? "退出全屏" : "全屏编辑"} onClick={toggleHostFullscreen}>{fullscreen ? "⛶ 退出全屏" : "⛶ 全屏"}</button>}
            <button type="button" style={btn.base} title={translateUiText("关闭")} onClick={() => closePanel(VS_KEY)}>✕</button>
          </div>
          )}

          <div style={{ display: "flex", flex: 1, minHeight: 0, position: "relative", overflow: "hidden" }}>
              {narrow && sidebarOpen && <div style={{ position: "absolute", inset: 0, zIndex: 40, background: "rgba(0,0,0,.32)" }} onClick={() => setSidebarOpen(false)} />}
              <aside style={narrow ? {
                position: "absolute", top: 0, left: 0, bottom: 0, zIndex: 50, width: drawerWidth, flexShrink: 0,
                borderRight: "1px solid var(--border)", display: "flex", flexDirection: "column", minHeight: 0,
                background: "var(--bg)", boxShadow: "8px 0 32px rgba(0,0,0,.28)",
                transform: sidebarOpen ? "translateX(0)" : "translateX(-105%)", transition: "transform .18s ease",
              } : { width: fullscreen ? 230 : 250, flexShrink: 0, borderRight: "1px solid var(--border)", display: "flex", flexDirection: "column", minHeight: 0, background: "rgba(0,0,0,.012)" }}>
                <div style={{ padding: "9px 10px 5px", display: "flex", gap: 6, alignItems: "center" }}>
                  <input style={{ ...styleInput, flex: 1 }} placeholder={narrow ? "搜索工程…" : "搜索工作区/工程…"} title="搜索工作区/工程" value={search} onChange={(e) => setSearch(e.target.value)} />
                  <button type="button" style={btn.tiny} title="在当前工作区新建工程（选择模板、初始节奏和视频语言）" onClick={() => openNewProject(activeWorkspace)}>＋</button>
                  <button type="button" style={btn.tiny} title="添加工作区文件夹（最多 3 个未固定；固定后不受限）" onClick={() => { setWorkspaceOpen(true); setWorkspacePath(hostCwd()); setWorkspaceName(""); setModalMsg(""); }}>＋工作区</button>
                </div>
                <div style={{ display: "flex", gap: 3, padding: "0 10px 4px", flexWrap: "wrap", alignItems: "center" }}>
                  {([["all", "全部"], ["runs", "有产物"], ["running", "运行中"]] as const).map(([k, label]) => (
                    <button key={k} type="button" title={k === "all" ? "显示全部工程" : k === "runs" ? "只显示有产物的工程" : "只显示正在运行/排队的工程"} onClick={() => setFilter(k)}
                      style={{ ...btn.tiny, background: filter === k ? "rgba(99,102,241,.14)" : "transparent", borderColor: filter === k ? "rgba(99,102,241,.4)" : "transparent", color: filter === k ? "var(--text)" : "var(--text-muted)" }}>{label}</button>
                  ))}
                  <input ref={fileRef} type="file" accept="application/json,.json" style={{ display: "none" }}
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) void importScene(f); e.currentTarget.value = ""; }} />
                  <input ref={argoFileRef} type="file" accept="application/json,.json" style={{ display: "none" }}
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) void importArgo(f); e.currentTarget.value = ""; }} />
                  <input ref={bundleFileRef} type="file" accept=".zip,application/zip" style={{ display: "none" }}
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) void importBundle(f); e.currentTarget.value = ""; }} />
                  <input ref={sheetFileRef} type="file" accept=".xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,text/csv" style={{ display: "none" }}
                    onChange={(e) => { const f = e.target.files?.[0]; if (f) void importSheet(f); e.currentTarget.value = ""; }} />
                  <button type="button" style={{ ...btn.tiny, marginLeft: "auto" }} title="导入 scene.json 到当前工作区" onClick={() => fileRef.current?.click()}>导入</button>
                  <button type="button" style={{ ...btn.tiny }} title="导入工程 zip（scene/scripts/assets/blocks）" onClick={() => bundleFileRef.current?.click()}>导入包</button>
                </div>
                <div style={{ ...muted, fontSize: 10, padding: "0 10px 5px", lineHeight: 1.35 }}>
                  工作区 {unpinnedWorkspaces.length}/3 未固定
                  {unpinnedWorkspaces.length >= 3 ? " · 固定或移除后可添加" : " · 固定可超过 3 个"}
                  {workspaceNotice && <div style={{ color: "#d97706" }}>{workspaceNotice}</div>}
                </div>

                <div style={{ flex: 1, overflowY: "auto", padding: "0 7px", minHeight: 0 }}>
                  {workspaceGroups.filter((g) => g.rows.length > 0 || (!search.trim() && filter === "all")).length === 0 && (
                    <div style={{ ...muted, fontSize: 12, padding: 10 }}>没有匹配的工作区/工程。点「＋工作区」打开一个文件夹。</div>
                  )}
                  {workspaceGroups
                    .filter((g) => g.rows.length > 0 || (!search.trim() && filter === "all"))
                    .map(({ workspace: w, rows }) => {
                      const collapsed = !!collapsedWorkspaces[w.id];
                      const isActiveWs = activeWorkspace === w.id;
                      return (
                        <div key={w.id} style={{ marginBottom: 8 }}>
                          <div style={{
                            display: "flex", alignItems: "center", gap: 3, padding: "3px 4px", borderRadius: 8,
                            background: isActiveWs ? "rgba(99,102,241,.06)" : "transparent",
                            border: "1px solid " + (isActiveWs ? "rgba(99,102,241,.28)" : "transparent"),
                          }}>
                            <button type="button" title={collapsed ? "展开工作区" : "收起工作区"} onClick={() => toggleWorkspaceCollapse(w.id)}
                              style={{ ...btn.tiny, padding: "0 3px", border: "none", background: "none", color: "var(--text-muted)" }}>{collapsed ? "▸" : "▾"}</button>
                            <button type="button" title={w.path} onClick={() => { setActiveWorkspace(w.id); if (collapsed) toggleWorkspaceCollapse(w.id); }}
                              style={{ display: "flex", alignItems: "center", gap: 4, flex: 1, minWidth: 0, border: "none", background: "none", color: "var(--text)", cursor: "pointer", textAlign: "left", padding: 0 }}>
                              <span style={{ fontSize: 11 }}>{w.system ? "🎬" : "📁"}</span>
                              <span style={{ fontSize: 11.5, fontWeight: isActiveWs ? 650 : 550, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{w.name}</span>
                              <span style={{ ...muted, fontSize: 10 }}>{rows.length}</span>
                              {w.id === currentWorkspaceId && <span style={{ fontSize: 9, color: "var(--primary,#6366f1)" }}>当前</span>}
                              {w.pinned && !w.system && <span style={{ fontSize: 9 }}>★</span>}
                              {!w.available && <span style={{ fontSize: 9, color: "#dc2626" }}>!</span>}
                            </button>
                            <button type="button" title="工作区操作" style={{ ...btn.tiny, padding: "0 4px", border: "none", background: "none", opacity: 0.7 }}
                              onClick={(e) => { e.stopPropagation(); setWorkspaceMenuFor(workspaceMenuFor === w.id ? null : w.id); setMenuFor(null); }}>⋮</button>
                          </div>
                          {workspaceMenuFor === w.id && (
                            <div style={{ position: "relative", zIndex: 25 }}>
                              <div style={{ position: "absolute", left: 16, top: 1, background: "var(--bg)", border: "1px solid var(--border)", borderRadius: 9, boxShadow: "0 10px 30px rgba(0,0,0,.2)", padding: 4, minWidth: 160, fontSize: 11.5 }}
                                onMouseLeave={() => setWorkspaceMenuFor(null)}>
                                {[
                                  ["在此工作区新建工程", () => { openNewProject(w.id); setWorkspaceMenuFor(null); }],
                                  ...(w.system ? [] : [[w.pinned ? "取消固定" : "固定工作区（不受 3 个限制）", () => { void toggleWorkspacePin(w.id); setWorkspaceMenuFor(null); }]]),
                                  ...(w.system ? [] : [["重命名工作区…", () => { void renameWorkspace(w.id); setWorkspaceMenuFor(null); }]]),
                                  ["复制目录路径", () => { void navigator.clipboard?.writeText(w.path).then(() => setSceneMsg({ kind: "ok", text: `已复制：${w.path}` })).catch(() => setSceneMsg({ kind: "ok", text: w.path })); setWorkspaceMenuFor(null); }],
                                  ...(w.system ? [] : [["移除工作区（不删文件）", () => { void removeWorkspace(w.id); setWorkspaceMenuFor(null); }]]),
                                ].map(([label, fn]: any) => (
                                  <button key={label} type="button" onClick={fn}
                                    style={{ display: "block", width: "100%", textAlign: "left", padding: "5px 7px", borderRadius: 6, border: "none", background: "none", color: String(label).startsWith("移除") ? "#dc2626" : "var(--text)", cursor: "pointer", fontSize: 11.5 }}>{label}</button>
                                ))}
                                {!w.available && <div style={{ color: "#dc2626", fontSize: 10, padding: "4px 7px" }}>目录不存在或不可读</div>}
                              </div>
                            </div>
                          )}
                          {!collapsed && rows.map(projectRow)}
                          {!collapsed && rows.length === 0 && (
                            <div style={{ ...muted, fontSize: 10.5, padding: "5px 8px 5px 18px", lineHeight: 1.4 }}>
                              此工作区还没有带 scene.json 的工程。
                              <button type="button" style={{ ...btn.tiny, marginLeft: 4, padding: "0 5px" }} onClick={() => openNewProject(w.id)}>新建</button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                </div>

                <div style={{ borderTop: "1px solid var(--border)", padding: "7px 9px", display: "flex", flexDirection: "column", gap: 5 }}>
                  <div style={{ display: "flex", gap: 4 }}>
                    <button type="button" style={{ ...btn.tiny, flex: 1 }} disabled={busy} title="对所有工程做预演检查（不录制/不出片，可发现脚本失效）" onClick={() => void batch("check")}>▶ 预演全部</button>
                    <button type="button" style={{ ...btn.tiny, flex: 1 }} disabled={busy} title="对所有工程排队执行完整录制+合成（并发槽位满后排队）" onClick={() => void batch("record")}>🎥 录制全部</button>
                  </div>
                  {(health?.queue?.length || 0) > 0 && (
                    <div style={{ ...muted, fontSize: 10.5, display: "flex", alignItems: "center", gap: 4 }}>
                      <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>排队：{health!.queue!.map((q) => q.projectId).join(", ")}</span>
                      <button type="button" style={{ ...btn.tiny, padding: "0 5px" }} title="清空排队" onClick={() => { void post("/queue/clear", {}).then(() => void refreshHealth()); }}>清空</button>
                    </div>
                  )}
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4, fontSize: 10.5 }}>
                    {/* Dependency chips stay hidden until the first /health response arrives (no flash of false "missing" state). */}
                    {health && (
                      <>
                        {health.ffmpeg ? (
                          <span style={chip("#16a34a")} title={health.ffmpeg}>ffmpeg ✓{health.ffmpegSource === "cache" ? " cache" : ""}</span>
                        ) : (
                          <button
                            type="button"
                            style={{ ...chip("#dc2626"), border: "1px solid #dc2626", cursor: ffmpegInstalling ? "default" : "pointer" }}
                            disabled={ffmpegInstalling}
                            title={translateUiText("系统没有 ffmpeg；用 justget 从 GitHub + 国内镜像竞速下载到缓存")}
                            onClick={() => void installFfmpeg()}
                          >{ffmpegInstalling ? translateUiText("ffmpeg 下载中…") : translateUiText("⤓ 下载 ffmpeg")}</button>
                        )}
                        <span style={chip(health.edgeTts ? "#16a34a" : "#d97706")}>tts {health.edgeTts ? "✓" : "–"}</span>
                        {health.chromium ? (
                          <span style={chip("#16a34a")} title={`${health.chromium}${health.chromiumSource ? ` (${health.chromiumSource})` : ""}`}>chromium ✓</span>
                        ) : (
                          <span style={chip("#dc2626")} title={health.chromiumError || "在 会话环境 → 浏览器 中选择或下载浏览器"}>chromium ✗</span>
                        )}
                      </>
                    )}
                    <button type="button" title="刷新工程/环境/当前运行状态" style={{ ...btn.tiny, marginLeft: "auto" }} onClick={() => { void refreshProjects(); void refreshHealth(); if (projectId) void refreshStatus(projectId); }}>⟳</button>
                  </div>
                  {ffmpegMsg && <div style={{ ...muted, fontSize: 10, lineHeight: 1.4 }}>{ffmpegMsg}</div>}
                  <div style={{ ...muted, fontSize: 10, lineHeight: 1.4 }}>删除进系统回收站；运行临时文件直接删除，需自行清理。</div>
                </div>
              </aside>

            <div style={{ flex: 1, display: "flex", flexDirection: "column", minWidth: 0, minHeight: 0 }}>
              {/* Small screens: icon+word buttons, wrap instead of horizontal scroll (touch has no hover for title) */}
              <div data-vs-actions="1" style={narrow ? { display: "flex", gap: 6, rowGap: 6, alignItems: "center", flexWrap: "wrap", padding: "6px 8px", borderBottom: "1px solid var(--border)" } : { display: "flex", gap: 8, alignItems: "center", padding: "9px 14px", borderBottom: "1px solid var(--border)", flexWrap: "wrap" }}>
                {!isFloat && narrow && (
                  <button type="button" style={{ ...btn.base, flexShrink: 0 }} title={sidebarOpen ? "收起工程列表" : "打开工程列表"} onClick={() => setSidebarOpen((v) => !v)}>☰</button>
                )}
                {!narrow && <span style={{ fontSize: 13, fontWeight: 600, maxWidth: 280, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {currentProject?.name || "（未选择工程）"}
                </span>}
                {!narrow && <div style={{ flex: 1 }} />}
                {!narrow && runSettings}
                {(displayOverride === "vnc" || String(sceneFieldLocal(sceneText, "target.display") || "").startsWith("vnc") || String(job?.display || "").startsWith("vnc")) && (
                  <button type="button" style={btn.base} disabled={!projectId} onClick={() => void openVnc()} title="打开 aiti-ui-env 的 noVNC 虚拟桌面">🖥 VNC</button>
                )}
                <button data-vs-primary="1" type="button" style={btn.base} disabled={busy || running || !projectId} onClick={() => void runPipeline("dryrun")}
                  title="预演检查：只打开页面逐步骤验证选择器/等待，不录制、不合成、不出片">▶ 预演</button>
                <button data-vs-primary="1" type="button" style={btn.primary} disabled={busy || running || !projectId} onClick={() => void runPipeline("record")}
                  title="完整流程：预生成旁白 → 打开浏览器按脚本录制 → ffmpeg 合成成片（默认会出 final.mp4）">{narrow ? "🎥 录制" : "🎥 录制+合成"}</button>
                <button data-vs-primary="1" type="button" style={btn.base} disabled={busy || running || !projectId} onClick={() => void runPipeline("live")}
                  title="实时演示：打开可见浏览器现场播放脚本，可在概览暂停/跳过/跳步骤；默认不自动出片（需要显示器或虚拟 VNC）">🪩 实时</button>
                <label data-vs-primary="1" style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, ...muted }}
                  title="只在「仅重新合成」时生效：用当前旁白文本重新生成 TTS（改了旁白/语言/音色时勾选）">
                  <input type="checkbox" checked={resynth} onChange={(e) => setResynth(e.target.checked)} />重生成旁白
                </label>
                <button data-vs-primary="1" type="button" style={btn.base} disabled={running || !projectId} onClick={() => void runPipeline("compose")}
                  title="仅重新合成：复用最近一次录制，按当前 scene 的旁白/字幕/导出参数重新合成；不会重新打开浏览器录制">🎛 仅合成</button>
                {narrow && <button data-vs-primary="1" type="button" style={{ ...btn.base, flexShrink: 0 }} title="录制设置：视口 / 显示 / 语言" onClick={() => setMobileSettings((v) => !v)}>⚙ 设置</button>}
                {running && <button data-vs-primary="1" type="button" style={btn.danger} onClick={() => void runPipeline("cancel")}
                  title="取消当前运行；已启动的 ffmpeg 合成可能继续跑完当前步骤">■ 取消</button>}
                <span style={{ marginLeft: "auto", display: "inline-flex", flexShrink: 0, order: 2 }}>
                  <SceneAskBar projectId={projectId} projectName={currentProject?.name}
                    draftMode={askPrefs.draftMode} pinnedEnabled={askPrefs.pinnedEnabled} steer={askPrefs.steer} />
                </span>
              </div>

              {narrow && mobileSettings && (
                <div data-vs-mobile-settings="1" style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 6, padding: "6px 8px", borderBottom: "1px solid var(--border)", background: "rgba(99,102,241,.04)" }}>
                  <div style={{ gridColumn: "1 / -1", fontSize: 10.5, color: "var(--text-muted)" }}>录制设置</div>
                  {runSettings}
                </div>
              )}

              <div data-vs-tabs="1" style={{ display: "flex", alignItems: "center", gap: 2, padding: "0 10px", borderBottom: "1px solid var(--border)", flexShrink: 0, overflowX: narrow ? "auto" : "visible" }}>
                {tabs.map(([id, label, count]) => {
                  const hint: Record<string, string> = {
                    overview: "运行状态、阶段、最近产物和录制节奏",
                    scene: "编辑步骤、动作、覆盖层、特效和步骤节奏",
                    assets: "工程资产工作台：缩略图、引用、上传/替换/裁剪/删除",
                    export: "画面/导出参数、TTS、多语言、录制节奏",
                    runs: "历史产物播放、场景跳转、剪辑和清理",
                  };
                  return (
                    <button key={id} type="button" style={tabBtn(tab === id)} title={hint[id]} onClick={() => setTab(id)}>
                      {label}{count ? <span style={{ ...muted, fontSize: 10.5, marginLeft: 4 }}>{count}</span> : null}
                    </button>
                  );
                })}
                <div style={{ flex: 1 }} />
                {sceneMsg && <span style={{ fontSize: 11, color: sceneMsg.kind === "error" ? "#dc2626" : "#16a34a", maxWidth: narrow ? 120 : 460, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={sceneMsg.text}>{sceneMsg.text}</span>}
              </div>

              <div ref={contentRef} style={{ flex: 1, overflowY: "auto", padding: narrow ? 8 : tab === "scene" ? 10 : "12px 14px", minHeight: 0 }}>
                {job?.pendingInteraction && (
                  <div style={{ ...card, borderColor: "#0891b2", background: "rgba(8,145,178,.06)", marginBottom: 10, display: "flex", flexDirection: "column", gap: 8 }}>
                    <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                      <strong style={{ fontSize: 12, color: "#0e7490" }}>⏸ 演示等待你确认</strong>
                      <span style={{ ...muted, fontSize: 11 }}>{job.pendingInteraction.kind} · {job.pendingInteraction.id}</span>
                      <SceneAskBar projectId={projectId} projectName={currentProject?.name} buildExtra={() => ({
                        runId: job?.runId || null,
                        scenePos: `user-confirm pending · ${job.pendingInteraction!.kind}`,
                        mode: "live · edits apply on the next run",
                      })} draftMode={askPrefs.draftMode} pinnedEnabled={askPrefs.pinnedEnabled} steer={askPrefs.steer} />
                      <div style={{ flex: 1 }} />
                      {job.pendingInteraction.timeoutSec ? <span style={{ ...muted, fontSize: 11 }}>超时 {job.pendingInteraction.onTimeout === "continue" ? "自动继续" : "中止"}</span> : null}
                    </div>
                    <div style={{ fontSize: 13, fontWeight: 600, whiteSpace: "pre-wrap" }}>{job.pendingInteraction.prompt}</div>
                    {job.pendingInteraction.detail && <div style={{ ...muted, fontSize: 11.5, whiteSpace: "pre-wrap" }}>{job.pendingInteraction.detail}</div>}
                    {job.pendingInteraction.kind === "choose" ? (
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                        {(job.pendingInteraction.options || []).map((o) => (
                          <button key={o} type="button" style={btn.base} onClick={() => void answerInteraction(true, o)}>{o}</button>
                        ))}
                      </div>
                    ) : job.pendingInteraction.kind === "input" ? (
                      <div style={{ display: "flex", gap: 6 }}>
                        <input value={interactionValue} onChange={(e) => setInteractionValue(e.target.value)} placeholder="输入后提交"
                          onKeyDown={(e) => { if (e.key === "Enter") void answerInteraction(true, interactionValue); }}
                          style={{ ...styleInput, flex: 1 }} />
                        <button type="button" style={btn.primary} onClick={() => void answerInteraction(true, interactionValue)}>提交</button>
                      </div>
                    ) : null}
                    <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                      <button type="button" style={btn.base} onClick={() => void answerInteraction(false)}>取消</button>
                      {job.pendingInteraction.kind !== "choose" && job.pendingInteraction.kind !== "input" && (
                        <button type="button" style={btn.primary} onClick={() => void answerInteraction(true)}>继续</button>
                      )}
                    </div>
                  </div>
                )}

                {job?.pendingDecision && (
                  <div style={{ ...card, borderColor: "#d97706", background: "#fffbeb", marginBottom: 10 }}>
                    <div style={{ fontSize: 12, fontWeight: 600, color: "#92400e" }}>🤔 决策点待定（{job.pendingDecision.via === "human" ? "AI 未决，转人工" : "AI 决策中…"}）</div>
                    <div style={{ fontSize: 12, marginTop: 4 }}>{job.pendingDecision.prompt}</div>
                    <div style={{ display: "flex", gap: 6, marginTop: 6 }}>
                      <input value={answer} onChange={(e) => setAnswer(e.target.value)} placeholder="输入决策值…"
                        onKeyDown={(e) => { if (e.key === "Enter" && job.pendingDecision) { let v: unknown = answer; try { v = JSON.parse(answer); } catch { /* string */ } void post("/decide-answer", { project: projectId, value: v }).then((r) => { if (r?.ok) setAnswer(""); }); } }}
                        style={{ ...styleInput, flex: 1 }} />
                      <button type="button" style={btn.primary} onClick={() => {
                        if (!job.pendingDecision) return;
                        let v: unknown = answer;
                        try { v = JSON.parse(answer); } catch { /* keep string */ }
                        void post("/decide-answer", { project: projectId, value: v }).then((r) => { if (r?.ok) setAnswer(""); else setSceneMsg({ kind: "error", text: "决策已被处理" }); });
                      }}>提交</button>
                    </div>
                  </div>
                )}

                {tab === "overview" && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                    <div style={{ ...card, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                      {[["planning", "规划"], ["tts", "语音"], ["recording", "录制"], ["stitching", "拼接"], ["composing", "合成"], ["done", "完成"]].map(([k, label]) => {
                        const order = ["planning", "tts", "recording", "stitching", "composing", "done"];
                        const active = job?.state === k;
                        const passed = !!job && order.indexOf(job.state!) > order.indexOf(k);
                        const color = job?.state === "error" ? "#9ca3af" : active ? "#2563eb" : passed ? "#16a34a" : "#9ca3af";
                        return <span key={k} style={{ ...chip(color), fontWeight: active ? 600 : 400 }}>{passed ? "✓ " : active ? "… " : ""}{label}</span>;
                      })}
                      <div style={{ flex: 1 }} />
                      {job ? (
                        <span style={{ fontSize: 11, ...muted }}>
                          {job.runId} · 视频 {job.videoDurationMs ? shortTime(job.videoDurationMs) : "–"}{job.outputDurationMs && job.outputDurationMs !== job.videoDurationMs ? ` → 成片 ${shortTime(job.outputDurationMs)}` : ""}
                        </span>
                      ) : <span style={{ fontSize: 11, ...muted }}>尚未运行；先「预演」再「录制」。</span>}
                      {job?.language && <span style={chip("#0d9488")}>{languageLabel(job.language)}</span>}
                      {job?.display === "vnc" && <span style={chip("#7c3aed")}>VNC {job.displayInfo?.display || ""}</span>}
                      {job?.captureMode && <span style={chip("#2563eb")}>{job.captureMode}{job.frameCount ? ` · ${job.frameCount}f` : ""}</span>}
                      {job?.encoder && <span style={chip("#7c3aed")}>{job.encoder}</span>}
                      {job?.error && <span style={{ fontSize: 11, color: "#dc2626" }}>{job.error}</span>}
                    </div>

                    {running && job?.mode === "live" && (
                      <div style={{ ...card, borderColor: "#0891b2", background: "rgba(8,145,178,.05)" }}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                          <strong style={{ fontSize: 12, color: "#0e7490" }}>🎛 实时演示控制</strong>
                          <span style={{ ...muted, fontSize: 11 }}>{job.paused ? "已暂停" : "演示中"}</span>
                          <div style={{ flex: 1 }} />
                          <button type="button" style={btn.base} title={job.paused ? "继续实时回放" : "在下一个安全点暂停实时回放"} onClick={() => void controlLive(job.paused ? "resume" : "pause")}>{job.paused ? "▶ 继续" : "⏸ 暂停"}</button>
                          <button type="button" style={btn.base} title="跳过当前步骤剩余的停留/等待，继续下一步" onClick={() => void controlLive("skip")}>⏭ 跳过当前</button>
                          <select style={{ ...styleInput, width: 210 }} value="" onChange={(e) => { const i = Number(e.target.value); if (Number.isInteger(i) && i >= 0) void controlLive("jump", i); }}>
                            <option value="">选择场景 / 步骤…</option>
                            {sceneSteps.map((st, i) => <option key={i} value={i}>#{String(i).padStart(2, "0")} {st.action || "?"}{st.narration ? ` · ${String(st.narration).slice(0, 32)}` : ""}</option>)}
                          </select>
                          <button type="button" style={btn.danger} title="立即结束实时演示" onClick={() => void runPipeline("cancel")}>■ 停止</button>
                          <SceneAskBar projectId={projectId} projectName={currentProject?.name} buildExtra={() => ({
                            runId: job?.runId || null,
                            scenePos: job?.paused ? "live · paused" : "live · playing",
                            mode: "live · edits apply on the next run",
                          })} draftMode={askPrefs.draftMode} pinnedEnabled={askPrefs.pinnedEnabled} steer={askPrefs.steer} />
                        </div>
                        <div style={{ ...muted, fontSize: 10.5 }}>仅实时模式可用：暂停/继续、跳过当前步、跳到选定步骤（录制模式保持确定性，不支持中途控制）。</div>
                      </div>
                    )}

                    {(() => {
                      const pace = pacingValues(sceneObj?.pacing);
                      const key = pacingPresetOf(sceneObj?.pacing);
                      return (
                        <div style={card}>
                          <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                            <strong style={{ fontSize: 12 }}>录制节奏</strong>
                            <span style={{ ...muted, fontSize: 11 }}>
                              每步最短 {pace.minStepMs}ms · 前 {pace.preStepMs} / 后 {pace.postStepMs}ms · 稳定 {pace.settleMs}ms · 旁白 ×{pace.holdScale}
                            </span>
                            <div style={{ flex: 1 }} />
                            <select style={{ ...styleInput, width: 132 }} value={key} title="修改后记得保存；详细字段在「导出」标签"
                              onChange={(e) => { const v = e.target.value; if (v !== "custom") applyPacing(v as PacingPreset); }}>
                              {key === "custom" && <option value="custom">自定义（当前）</option>}
                              {(Object.keys(PACING_PRESETS) as PacingPreset[]).map((p) => <option key={p} value={p}>{PACING_PRESET_LABELS[p]}</option>)}
                            </select>
                            <button type="button" style={btn.tiny} onClick={() => setTab("export")}>详细设置 →</button>
                          </div>
                        </div>
                      );
                    })()}

                    {runs.length > 0 && (
                      <div style={card}>
                        <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                          <strong style={{ fontSize: 12 }}>最近产物</strong>
                          <span style={{ ...muted, fontSize: 11 }}>{runs[0].runId}</span>
                          <div style={{ flex: 1 }} />
                          <button type="button" title="打开产物列表：播放、场景跳转、剪辑、清理" style={btn.tiny} onClick={() => setTab("runs")}>全部产物 →</button>
                        </div>
                        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
                          {runs[0].hasMp4 && <button type="button" style={btn.soft} onClick={() => { setPreview({ runId: runs[0].runId, file: "final.mp4" }); setTab("runs"); }}>▶ 成片</button>}
                          {runs[0].hasWaveform && <button type="button" style={btn.base} onClick={() => { setPreview({ runId: runs[0].runId, file: "waveform.png" }); setTab("runs"); }}>〰 波形</button>}
                          {runs[0].hasReport && <button type="button" style={btn.base} onClick={() => { setPreview({ runId: runs[0].runId, file: "report.md" }); setTab("runs"); }}>📄 报告</button>}
                          {(runs[0].formats || []).map((f) => (
                            <button key={f} type="button" style={btn.base}
                              onClick={() => { setPreview({ runId: runs[0].runId, file: f === "9:16" ? "final-9x16.mp4" : f === "1:1" ? "final-1x1.mp4" : "final.gif" }); setTab("runs"); }}>{f}</button>
                          ))}
                        </div>
                      </div>
                    )}

                    <div style={card}>
                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                        <strong style={{ fontSize: 12 }}>步骤</strong>
                        <span style={{ ...muted, fontSize: 11 }}>{steps.length || sceneSteps.length} 步 · {sceneSteps.filter((s) => s.narration).length} 段旁白</span>
                        <div style={{ flex: 1 }} />
                        <button type="button" title="打开场景编辑器修改步骤和动作" style={btn.tiny} onClick={() => setTab("scene")}>去编辑 →</button>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 2, maxHeight: 260, overflowY: "auto" }}>
                        {(steps.length ? steps : sceneSteps.map((s, i) => [i, { action: s.action || "?", state: "pending" }] as const)).map(([k, st]) => {
                          const sc = sceneSteps[k] || {};
                          return (
                            <div key={k} style={{ display: "flex", gap: 8, alignItems: "baseline", fontSize: 11.5 }}>
                              <span style={{ color: stateColor(st.state), width: 14 }}>{st.state === "done" ? "✓" : st.state === "error" ? "✗" : st.state === "running" ? "…" : st.state === "skip" ? "–" : "·"}</span>
                              <span style={{ ...mono, width: 84, ...muted }}>#{String(k).padStart(2, "0")} {st.action}</span>
                              <span style={{ flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: st.state === "error" ? "#dc2626" : undefined }}>{String((st as any).error || sc.narration || sc.selector || sc.url || sc.prompt || "")}</span>
                              {sc.overlay && <span style={chip("#0891b2")}>{sc.overlay.block || sc.overlay.type}</span>}
                              {(sc.fx?.length || 0) > 0 && <span style={chip("#d97706")}>fx×{sc.fx!.length}</span>}
                              {sc.camera && <span style={chip("#0d9488")}>运镜</span>}
                            </div>
                          );
                        })}
                      </div>
                      {(job?.toolCalls?.length || 0) > 0 && (
                        <details style={{ marginTop: 8 }}>
                          <summary style={{ cursor: "pointer", fontSize: 11, color: "var(--text-muted)" }}>
                            🛠 AI 工具调用 {job!.toolCalls!.length} 次 · 成功 {job!.toolCalls!.filter((c) => c.ok).length}
                          </summary>
                          <div style={{ display: "flex", flexDirection: "column", gap: 2, maxHeight: 160, overflowY: "auto", marginTop: 4 }}>
                            {job!.toolCalls!.map((c, idx) => (
                              <div key={idx} style={{ fontSize: 10.5, display: "flex", gap: 6, alignItems: "baseline" }}>
                                <span style={chip(c.ok ? "#16a34a" : "#dc2626")}>{c.ok ? "ok" : "err"}</span>
                                <span style={{ fontFamily: "ui-monospace,monospace" }}>{c.name}</span>
                                <span style={{ ...muted, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", maxWidth: 260 }} title={c.argsDigest}>{c.argsDigest}</span>
                                <span style={muted}>{c.ms}ms</span>
                                {c.error && <span style={{ color: "#dc2626" }} title={c.error}>{c.error.slice(0, 60)}</span>}
                              </div>
                            ))}
                          </div>
                        </details>
                      )}
                      {(job?.warnings?.length || 0) > 0 && (
                        <div style={{ marginTop: 8, color: "#d97706", fontSize: 11, display: "flex", flexDirection: "column", gap: 2, maxHeight: 140, overflowY: "auto" }}>
                          {job!.warnings!.slice(-10).map((w, idx) => <div key={idx}>⚠ {w}</div>)}
                        </div>
                      )}
                    </div>
                  </div>
                )}

                {tab === "assets" && (
                  <AssetsPanel
                    projectId={projectId}
                    sceneText={sceneText}
                    selectedStep={selectedStep}
                    onUse={useAssetInScene}
                  />
                )}

                {tab === "scene" && externalPending && (
                  <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontSize: 11, padding: "5px 9px", borderRadius: 8, border: "1px solid #d97706", background: "rgba(217,119,6,.08)", color: "#b45309" }}>
                    <span>{translateUiText("scene.json 已被外部修改；本地有未保存修改，未自动覆盖。")}</span>
                    <button type="button" style={{ padding: "2px 8px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg)", color: "var(--text)", cursor: "pointer", fontSize: 10.5 }}
                      onClick={() => { setDirtyFlag(false); setExternalPending(false); void applyExternalScene(); }}>{translateUiText("加载新版")}</button>
                    <button type="button" style={{ padding: "2px 8px", borderRadius: 6, border: "1px solid var(--border)", background: "var(--bg)", color: "var(--text)", cursor: "pointer", fontSize: 10.5 }}
                      onClick={() => setExternalPending(false)}>{translateUiText("忽略本版")}</button>
                  </div>
                )}

                {tab === "scene" && (
                  <ScenePanel
                    projectId={projectId}
                    narrow={narrow}
                    language={activeLanguage}
                    sceneText={sceneText}
                    scene={sceneObj}
                    onChangeText={onChangeText}
                    applyScene={applyScene}
                    selected={selectedStep}
                    onSelect={setSelectedStep}
                    canUndo={past.length > 0}
                    canRedo={future.length > 0}
                    undo={undo}
                    redo={redo}
                    dirty={dirty}
                    onSave={() => void saveScene()}
                    onDryrunTo={(i) => void dryrunTo(i)}
                    errors={sceneErrors}
                    msg={sceneMsg}
                    fullscreen={fullscreen}
                    onToggleFullscreen={toggleHostFullscreen}
                    editorFull={editorFull}
                    onToggleEditorFull={() => setEditorFull((v) => !v)}
                    onImportBundle={() => bundleFileRef.current?.click()}
                    onImportArgo={() => argoFileRef.current?.click()}
                    onImportSheet={() => sheetFileRef.current?.click()}
                    onExportBundle={() => void exportBundle(projectId)}
                    onExportArgo={() => void exportArgo()}
                    onExportSheet={(format) => void exportSheet(projectId, format)}
                    sceneAsk={{ projectName: currentProject?.name, draftMode: askPrefs.draftMode, pinnedEnabled: askPrefs.pinnedEnabled, steer: askPrefs.steer }}
                  />
                )}

                {tab === "export" && <ExportPanel projectId={projectId} sceneText={sceneText} applyPatch={applyScene} />}

                {tab === "runs" && <RunsPanel projectId={projectId} compact={narrow} runs={runs} preview={preview} setPreview={setPreview} onRefresh={() => refreshStatus(projectId)} setMsg={setSceneMsg} projectName={currentProject?.name} askPrefs={askPrefs} />}
              </div>
            </div>
          </div>

          {/* button help modal */}
          {helpOpen && (
            <Modal title="操作说明" onClose={() => setHelpOpen(false)}>
              <div style={{ display: "flex", flexDirection: "column", gap: 9, fontSize: 11.5, lineHeight: 1.55, maxHeight: "68vh", overflowY: "auto" }}>
                <div><strong>▶ 预演检查</strong><br />只打开目标页面，按步骤检查选择器和等待条件；<b>不录制、不合成、不出片</b>。改完脚本先跑它，减少正式录制的失败。</div>
                <div><strong>🎥 录制+合成</strong><br />完整流程：先生成旁白（此时可读到每步时长）→ 打开浏览器按脚本录制 → ffmpeg 合成 <code>final.mp4</code>、字幕和报告。</div>
                <div><strong>🪩 实时演示</strong><br />打开可见浏览器现场播放脚本，适合边讲边演示；默认不自动出片。运行后可在概览使用暂停、跳过、跳到步骤和停止。</div>
                <div><strong>🎛 仅重新合成</strong><br />复用<b>最近一次录制</b>，只按当前 scene 的旁白、字幕和导出参数重新合成，不再打开浏览器。改了字幕/导出设置或想快速换语言时用它。</div>
                <div><strong>重生成旁白（仅合成）</strong><br />勾选后配合「仅重新合成」，会用当前旁白文本重新生成 TTS；改了旁白、语言或音色时使用。</div>
                <div><strong>🖥 VNC</strong><br />打开 aiti-ui-env 的虚拟桌面；当场景设置了「虚拟 VNC」或需要远程查看录制窗口时使用。</div>
                <div><strong>场景 / 产物</strong><br />场景 = 一个可编辑的演示脚本；产物 = 某次录制得到的一条 run（成片、SRT、报告、截帧等）。</div>
                <div style={{ ...muted, fontSize: 10.5 }}>大多数按钮也支持鼠标悬停查看简短提示；本说明可随时从标题栏的「? 说明」打开。</div>
              </div>
            </Modal>
          )}

          {/* add workspace modal */}
          {workspaceOpen && (
            <Modal title="添加工作区文件夹" onClose={() => setWorkspaceOpen(false)}>
              <div style={{ fontSize: 11, ...muted }}>目录（使用项目同款目录选择器；也可直接输入绝对路径）</div>
              <div style={{ border: "1px solid var(--border)", borderRadius: 9, padding: 5, background: "var(--bg)" }}>
                {renderSlot("pathPicker", { extra: { path: workspacePath, onSelect: (p: string) => setWorkspacePath(p) } }) as any}
              </div>
              <input style={{ ...styleInput, width: "100%" }} value={workspacePath} autoFocus onChange={(e) => setWorkspacePath(e.target.value)} placeholder="/home/me/workspace/my-videos" />
              <div style={{ display: "flex", gap: 5, flexWrap: "wrap" }}>
                <button type="button" style={btn.tiny} onClick={() => setWorkspacePath(hostCwd())} title="使用当前 pi-web 工作区">当前工作区</button>
                <button type="button" style={btn.tiny} onClick={openAcquireWorkspace} title="Git 克隆 / 上传压缩包 / 本地目录 / 新建空目录">获取工作区…</button>
                <button type="button" style={btn.tiny} onClick={uploadWorkspace} title="上传 zip/tar/rar/7z 并解压为工作区">上传工作区…</button>
              </div>
              <label style={{ fontSize: 11, ...muted }}>显示名称（可选）
                <input style={{ ...styleInput, width: "100%", marginTop: 3 }} value={workspaceName} onChange={(e) => setWorkspaceName(e.target.value)} placeholder="默认使用目录名" />
              </label>
              <div style={{ ...muted, fontSize: 10.5, lineHeight: 1.45 }}>
                <div>工作区只扫描一层：直接子目录含 <code>scene.json</code> 即识别为视频工程（类似 package.json 的标记）。</div>
                <div>最多 3 个未固定工作区；固定后不受限制。</div>
                <div>当前未固定：{unpinnedWorkspaces.length}/3</div>
              </div>
              {modalMsg && <div style={{ fontSize: 11, color: "#dc2626" }}>{modalMsg}</div>}
              <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                <button type="button" style={btn.base} onClick={() => setWorkspaceOpen(false)}>取消</button>
                <button type="button" style={btn.primary} onClick={() => void addWorkspace()}>添加</button>
              </div>
            </Modal>
          )}

          {/* new project modal */}
          {newOpen && (
            <Modal title="新建工程" onClose={() => setNewOpen(false)}>
              <label style={{ fontSize: 11, ...muted }}>名称
                <input style={{ ...styleInput, width: "100%", marginTop: 3 }} value={newName} autoFocus onChange={(e) => setNewName(e.target.value)} placeholder="我的演示工程" />
              </label>
              <label style={{ fontSize: 11, ...muted }}>工作区
                <select style={{ ...styleInput, width: "100%", marginTop: 3 }} value={newWorkspace || activeWorkspace} onChange={(e) => setNewWorkspace(e.target.value)}>
                  {workspaces.map((w) => <option key={w.id} value={w.id}>{w.name} — {w.path}</option>)}
                </select>
              </label>
              <label style={{ fontSize: 11, ...muted }}>模板
                <select style={{ ...styleInput, width: "100%", marginTop: 3 }} value={newTemplate} onChange={(e) => setNewTemplate(e.target.value)}>
                  {(templates.length ? templates : [{ id: "blank", name: "空白工程", desc: "" }]).map((t) => <option key={t.id} value={t.id}>{t.name} — {t.desc}</option>)}
                </select>
              </label>
              <label style={{ fontSize: 11, ...muted }}>初始节奏
                <select style={{ ...styleInput, width: "100%", marginTop: 3 }} value={newPacing} onChange={(e) => setNewPacing(e.target.value as PacingPreset)}>
                  {(Object.keys(PACING_PRESETS) as PacingPreset[]).map((p) => <option key={p} value={p}>{PACING_PRESET_LABELS[p]} — {PACING_PRESET_HINTS[p]}</option>)}
                </select>
              </label>
              <label style={{ fontSize: 11, ...muted }}>视频语言
                <select style={{ ...styleInput, width: "100%", marginTop: 3 }} value={newLanguage} onChange={(e) => setNewLanguage(e.target.value)}>
                  {LANGUAGE_PRESETS.map((l) => <option key={l.id} value={l.id}>{l.label}</option>)}
                </select>
              </label>
              <label style={{ fontSize: 11, ...muted }}>目标 URL（可选）
                <input style={{ ...styleInput, width: "100%", marginTop: 3 }} value={newTarget} onChange={(e) => setNewTarget(e.target.value)} placeholder="https://example.com/" />
              </label>
              {modalMsg && <div style={{ fontSize: 11, color: "#dc2626" }}>{modalMsg}</div>}
              <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                <button type="button" style={btn.base} onClick={() => setNewOpen(false)}>取消</button>
                <button type="button" style={btn.primary} onClick={() => void createProject()}>创建</button>
              </div>
            </Modal>
          )}

          {/* rename modal */}
          {renameOpen && (
            <Modal title="重命名工程 / 修改目录 ID" onClose={() => setRenameOpen(false)}>
              <label style={{ fontSize: 11, ...muted }}>显示名（scene.name）
                <input style={{ ...styleInput, width: "100%", marginTop: 3 }} value={renameName} onChange={(e) => setRenameName(e.target.value)} />
              </label>
              <label style={{ fontSize: 11, ...muted }}>目录 ID
                <input style={{ ...styleInput, width: "100%", marginTop: 3 }} value={renameId} onChange={(e) => setRenameId(e.target.value)} />
              </label>
              <div style={{ fontSize: 10.5, color: "#d97706", lineHeight: 1.45 }}>改 ID 会把工程目录与 runs 一并迁移；旧 ID 的链接/书签会失效，进行中的任务必须先取消。</div>
              {modalMsg && <div style={{ fontSize: 11, color: "#dc2626" }}>{modalMsg}</div>}
              <div style={{ display: "flex", gap: 6, justifyContent: "flex-end" }}>
                <button type="button" style={btn.base} onClick={() => setRenameOpen(false)}>取消</button>
                <button type="button" style={btn.primary} onClick={() => void doRename()}>保存</button>
              </div>
            </Modal>
          )}
        </div>
      )}
    </>
  );
}
