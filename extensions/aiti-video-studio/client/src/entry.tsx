/**
 * aiti-video-studio · client entry (JSX + TS + vite build)
 *
 * Assembly (float dock v1: float window + left-sidebar block + right-column tab):
 *   - toolbar button (🎬 clapperboard, feature-gated: panel.toolbar) → present(KEY,"open")
 *     (lands on the user's dockPref: float / right-panel / sidebar block)
 *   - pages slot: float face, gated by useGate(KEY,"float") — the panel root carries
 *     data-ext-float="1" (aiti-float takes over dragging/resize/persistence; the mask
 *     is auto-removed by the float contract) and data-ext-float-dock="sidebar-explorer
 *     right-panel" (the ⇱ position menu)
 *   - rightFileDock slot: dock face, DockBody chrome="tab" (host TabBar owns ⇱/✕)
 *   - sidebarExplorerDock slot: dock face, DockBody chrome="section" (collapsible block)
 *
 * Single instance: all three faces gate on the same present state machine key
 * (panel-store VS_KEY), so at most one face renders at any time; the open event,
 * the toolbar entry, the cross-extension service and the programmatic openProject
 * hook all funnel through present(KEY,"open").
 */
import { __setCtx, t, useState, useEffect } from "./host-shim";
import { installGlobalInteraction } from "./global-interaction";
import { installTranscribeWatch } from "./transcribe-watch";
import { migrateLegacyStorage } from "./legacy-migration";
import { VS_KEY, type VsFace } from "./panel-store";
import { useGate, useGateSidebar, DockBody, declareDockZones, type DockZone } from "@aiti-ai/ext-shared/ext-float-dock";
import { requestOpen } from "./open-api";
import { registerSceneEditorProvider } from "./scene-editor-stub";

const OPEN_EVENT = "aiti-video-studio:open";
/** Full dockable position set (float ⇱ menu + TabBar ⇱ menu data). */
const ZONES: DockZone[] = ["sidebar-explorer", "right-panel"];

/** Open event: optional detail.project / detail.projectId targets a project key. */
function onOpenEvent(ev?: Event): void {
  const d = (ev as CustomEvent | undefined)?.detail as { project?: unknown; projectId?: unknown } | undefined;
  const target = typeof d?.project === "string" ? d.project : typeof d?.projectId === "string" ? d.projectId : undefined;
  requestOpen(target);
}

type StudioPanelComponent = (props: { face?: VsFace; active?: boolean; sessionId?: string | null }) => any;

/** Heavy panel chunk (scene/export/runs/assets + codemirror): loaded on first open.
 *  This eager entry keeps the global wiring (transcribe-watch, interaction card,
 *  event-bus service, toolbar item); the panel UI chunk loads only when a face is active. */
function LazyStudioPanel(props: { face: VsFace; active: boolean; sessionId?: string | null }): any {
  const [Panel, setPanel] = useState<StudioPanelComponent | null>(null);
  useEffect(() => {
    if (!props.active || Panel) return;
    let alive = true;
    void import("./app").then((m) => {
      if (alive) setPanel(() => m.DemoStudioPanel as StudioPanelComponent);
    }).catch((e) => {
      try { console.warn("[aiti-video-studio] panel chunk load failed:", e); } catch { /* noop */ }
    });
    return () => { alive = false; };
  }, [props.active, Panel]);
  if (!Panel) return null;
  return <Panel {...props} />;
}

/** Float face (pages slot): renders only while the state machine says "floating".
 *  The host pages slot passes the selected session id, so panel runs can honour
 *  per-session browser / headed settings when launched from the floating panel. */
function FloatFace(props?: { sessionId?: unknown; currentSession?: { id?: string } | null }): any {
  const floating = useGate(VS_KEY, "float");
  const sid = typeof props?.sessionId === "string" && props.sessionId
    ? props.sessionId
    : (typeof props?.currentSession?.id === "string" && props.currentSession.id ? props.currentSession.id : null);
  return <LazyStudioPanel face="float" active={floating} sessionId={sid} />;
}

/** Shared dock-face wrapper: gate on the docked state, wrap content in DockBody. */
function DockFace(props: { zone: "right-panel" | "sidebar-explorer"; face: VsFace; chrome: "tab" | "section" }): any {
  const sidebarZone = useGateSidebar(VS_KEY);
  const rightDocked = useGate(VS_KEY, { dock: "right-panel" });
  const active = props.zone === "right-panel" ? rightDocked : !!sidebarZone;
  if (!active) return null;
  return (
    <DockBody itemKey={VS_KEY} chrome={props.chrome} zones={ZONES} title={t("vs.app.label")} icon="🎬" kind="dockable">
      <LazyStudioPanel face={props.face} active={true} />
    </DockBody>
  );
}

function RightDockFace(): any {
  return <DockFace zone="right-panel" face="dock-right" chrome="tab" />;
}

function SidebarDockFace(): any {
  return <DockFace zone="sidebar-explorer" face="dock-left" chrome="section" />;
}

export default function register(ctx: Record<string, any>) {
  __setCtx(ctx);
  // one-shot browser state migration (pins / float position / app-center entries)
  try { migrateLegacyStorage(); } catch (e) { console.warn("[aiti-video-studio] legacy storage migration failed", e); }
  // always-mounted floating confirm (works even when the pages panel is closed)
  try { installGlobalInteraction(); } catch (e) { console.warn("[aiti-video-studio] global interaction init failed", e); }
  // background transcription of audio/video chat attachments (M2, zero polling)
  try { installTranscribeWatch(); } catch (e) { console.warn("[aiti-video-studio] transcribe watch init failed", e); }

  // Dock zones registry: TabBar ⇱ menu data even before any face is mounted; the float
  // panel additionally declares them via data-ext-float-dock on its root. No
  // dock-default seeding — the float window stays the default landing.
  try { declareDockZones(VS_KEY, ZONES); } catch { /* optional */ }

  // All open entries funnel into the present state machine (module-level listener:
  // fires regardless of which face is mounted; present is idempotent).
  try { window.addEventListener(OPEN_EVENT, onOpenEvent); } catch { /* noop */ }

  ctx.registerItems?.("toolbar", [{
    id: "aiti-video-studio-open",
    feature: "panel.toolbar",
    meta: {
      label: "i18n:vs.app.label",
      title: "i18n:vs.app.title",
      icon: "icons/film.svg",
      onClick: () => requestOpen(),
    },
  }]);
  ctx.registerItems?.("pages", [{ id: "aiti-video-studio-panel", render: FloatFace, meta: { label: "i18n:vs.app.label" } }]);
  // Dock faces: register the raw itemId — the host joins extId:itemId into the same
  // key as the state machine (git-review convention; a composite id would double-prefix).
  ctx.registerItems?.("rightFileDock", [{ id: "aiti-video-studio-panel", render: RightDockFace, meta: { title: "i18n:vs.app.label" } }]);
  ctx.registerItems?.("sidebarExplorerDock", [{ id: "aiti-video-studio-panel", render: SidebarDockFace, meta: { title: "i18n:vs.app.label" } }]);

  // services channel (dual-track with the event above; old hosts no-op).
  // Optional argument: a project key to open once the panel chunk mounts.
  try { ctx.registerExtService?.("aiti-video-studio.open", (projectId?: unknown) => requestOpen(typeof projectId === "string" ? projectId : undefined)); } catch { /* optional */ }

  // scene.json editor-tab provider (aiti-editor): summary + open in Video Studio / open JSON.
  try { registerSceneEditorProvider(); } catch (e) { console.warn("[aiti-video-studio] scene editor provider registration failed:", e); }

  try { console.log("[aiti-video-studio] panel mounted (toolbar 🎬 → float / dock: right tab + sidebar block)"); } catch { /* noop */ }
}
