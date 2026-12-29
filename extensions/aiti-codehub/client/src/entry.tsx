/**
 * aiti-codehub client entry.
 *
 * Registers two independent dockable surfaces (work items / repositories), their
 * floating dialogs, the shared settings dialog, the workspace-hub clone source and
 * cross-extension services.
 */
import { __setCtx, extSvc, regSvc, t, ensureMaterialized } from "./host-shim";
import { closePanel, createDockFaces, openFloat, present, presentState, sidebarZoneOf, useGate } from "../../../_shared/ext-float-dock";
import { WorkItemsPanel } from "./workitems";
import { CodePanel } from "./code";
import { WorkItemDetailFace, openWorkItem } from "./detail";
import { WorkItemPickFace, pickWorkItem, pickWorkItems } from "./workitem-picker";
import { SettingsPanel } from "./settings";
import { MRFace } from "./mr";
import { CloneFace, openClone } from "./clone";
import { HubSource } from "./hub-source";
import { RepoWorkspaceContent, openRepoWorkspace } from "./repo-workspace";
import { ensureReadOnlyEditor } from "./editor-provider";
import { registerCommitAction } from "./commit-action";
import { FloatShell, ICONS, toast } from "./ui";
import { openRulePanel, setRuleScopeCwd, RuleFace, BindingFace, BindingPanel, RulePanel } from "./rule-panel";
import { ComposerRuleButton, toggleRulePopover } from "./composer-tool";
import { SessionInfoBindingSection } from "./session-info-binding";
import { currentSession, bindPicked, getBinding, unbindItems } from "./session-binding";
import { CODE_KEY, EXT, HUB_SOURCE_ID, PICK_DIALOG_ID, REPO_KEY, SETTINGS_KEY, WORKITEMS_KEY, BINDING_KEY } from "./keys";
import { registerSearchProvider } from "./search-provider";
import { ShareCreateFace, openShareCreate } from "./share-create";

function SettingsFace() {
  const gate = useGate(SETTINGS_KEY, "float");
  if (!gate) return null;
  return (
    <FloatShell title={t("ch.dlg.settings")} floatKey={SETTINGS_KEY} width={860} height={680} onClose={() => closePanel(SETTINGS_KEY)}>
      <SettingsPanel />
    </FloatShell>
  );
}

function openSettings(): void {
  openFloat(SETTINGS_KEY);
}

/** Work items open as a floating dialog by default; docked state is respected. */
function openWork(): void {
  const st = presentState(WORKITEMS_KEY);
  if (st === "closed" || st === "floating") present(WORKITEMS_KEY, "float");
  else openFloat(WORKITEMS_KEY);
}

async function openHub(): Promise<void> {
  // Quickstart is lazy; materialize it on demand before probing its open service.
  try { await ensureMaterialized("aiti-quickstart"); } catch { /* old host / disabled */ }
  const svc = extSvc<{ open?: () => void }>("aiti-quickstart.open");
  if (svc?.open) {
    svc.open();
    return;
  }
  toast(t("ch.appcmd.quickstartMissing"));
}

/** Session row ⋮ menu action: pick 1..N work items and bind them to that session. */
async function bindFromRowMenu(sess: any): Promise<void> {
  const sessionId = String(sess?.id || "");
  if (!sessionId) return;
  // Already-bound items are shown (and blocked) inside the picker.
  const existing = await getBinding(sessionId);
  const picked = await pickWorkItems({
    bound: existing?.items,
    projectCwd: String(sess?.cwd || ""),
    onUnbind: async (b) => { await unbindItems(sessionId, [b.ref]); },
  });
  if (!picked?.length) return;
  try {
    await bindPicked(sessionId, String(sess?.cwd || ""), picked);
    toast(t("ch.row.bindDone", { count: picked.length }));
  } catch (e) {
    toast(t("ch.row.bindFailed", { error: String((e as Error)?.message || e) }));
  }
}

/** Host locale-switch event; client-registered slot metas hold evaluated strings,
 * so the catalog (commands etc.) is disposed and re-registered on a switch. */
const LOCALE_CHANGED_EVENT = "pi-web:locale-changed";

export default function register(ctx: Record<string, any>) {
  __setCtx(ctx);

  // Two independent dockable surfaces (default right panel; can move left or float).
  const workfaces = createDockFaces({
    key: WORKITEMS_KEY,
    title: t("ch.dock.workitems"),
    icon: "icons/workitems.svg",
    // Default = floating dialog; the user can dock it to the right/left via the
    // float header's position menu. Do not seed a dock default.
    zones: ["right-panel", sidebarZoneOf(WORKITEMS_KEY)],
    w: 900,
    hh: 680,
    floatAttrs: { "data-ext-float-full": "1" },
    renderContent: () => <WorkItemsPanel />,
  });
  const repofaces = createDockFaces({
    key: REPO_KEY,
    title: t("ch.dock.repo"),
    icon: "icons/repo.svg",
    zones: ["right-panel", sidebarZoneOf(REPO_KEY)],
    w: 1100,
    hh: 760,
    floatAttrs: { "data-ext-float-full": "1" },
    renderContent: () => <RepoWorkspaceContent />,
  });
  const codefaces = createDockFaces({
    key: CODE_KEY,
    title: t("ch.dock.code"),
    icon: "icons/repo.svg",
    zones: ["right-panel", sidebarZoneOf(CODE_KEY)],
    defaultZone: "right-panel",
    w: 860,
    hh: 640,
    floatAttrs: { "data-ext-float-full": "1" },
    renderContent: () => <CodePanel />,
  });

  ctx.registerItems?.("rightFileDock", [...workfaces.rightFileDock, ...codefaces.rightFileDock, ...repofaces.rightFileDock]);
  ctx.registerItems?.("sidebarExplorerDock", [...workfaces.sidebarExplorerDock, ...codefaces.sidebarExplorerDock, ...repofaces.sidebarExplorerDock]);

  ctx.registerItems?.("dialogs", [
    ...workfaces.dialogsItems,
    ...codefaces.dialogsItems,
    ...repofaces.dialogsItems,
    { id: "workitem-detail", render: WorkItemDetailFace, meta: { label: t("ch.dlg.detail") } },
    { id: PICK_DIALOG_ID, render: WorkItemPickFace, meta: { label: t("ch.dlg.pick") } },
    { id: "settings", render: SettingsFace, meta: { label: t("ch.dlg.settings") } },
    { id: "mr", render: MRFace, meta: { label: t("ch.dlg.mr") } },
    { id: "clone", render: CloneFace, meta: { label: t("ch.dlg.clone") } },
    { id: "commit-rule", render: () => <RuleFace />, meta: { label: t("ch.rule.panelTitle") } },
    { id: "commit-binding", render: () => <BindingFace />, meta: { label: t("ch.rule.bindingTitle") } },
    { id: "share-create", render: ShareCreateFace, meta: { label: t("ch.share.create") } },
  ]);

  // Commit work-item binding: composer row button (§9.1 ①) + session-info
  // section (§9.1 ②). Faces above carry the two float surfaces.
  try {
    ctx.disposeItems?.("composerTools", ["commit-workitems"]);
    ctx.registerItems?.("composerTools", [{
      id: "commit-workitems",
      render: ComposerRuleButton,
      meta: {
        label: "i18n:ch.rule.buttonLabel",
        title: t("ch.rule.buttonTitle", { count: 0 }),
        // The manifest declares this composer entry statically; its first click
        // is forwarded here after materialization (render-only items need an
        // explicit bridge). The popover lives in composer-tool's module state.
        onClick: () => toggleRulePopover(),
      },
    }]);
  } catch { /* old host */ }
  try {
    ctx.disposeItems?.("sessionInfoPanel", ["commit-workitems"]);
    ctx.registerItems?.("sessionInfoPanel", [{ id: "commit-workitems", render: SessionInfoBindingSection }]);
  } catch { /* old host */ }

  // Toolbar entry (manifest static item takes over once materialized).
  ctx.registerItems?.("toolbar", [{
    id: "open-workitems",
    meta: {
      // Merge with the dock work-items card: same (extId,label) as ch.dock.workitems, so the
      // app-center keeps one card before and after lazy materialization (was "CodeHub").
      label: t("ch.dock.workitems"),
      title: t("ch.toolbar.title"),
      icon: "icons/workitems.svg",
      onClick: () => openWork(),
    },
  }, {
    id: "open-code",
    meta: {
      label: t("ch.toolbar.code"),
      title: t("ch.toolbar.codeTitle"),
      icon: "icons/repo.svg",
      onClick: () => openFloat(CODE_KEY),
    },
  }]);

  // Command catalog (app center + input command hints). Re-registered on locale
  // switches (labels are evaluated strings; host disposeItems takes local ids).
  const registerCommands = () => {
    ctx.registerItems?.("commands", [
      {
        id: "search-workitems",
        meta: {
          label: t("ch.appcmd.search"),
          icon: { svg: ICONS.list },
          onClick: () => openWork(),
        },
      },
      {
        id: "browse-code",
        meta: {
          label: t("ch.appcmd.browse"),
          icon: { svg: ICONS.branch },
          onClick: () => openFloat(CODE_KEY),
        },
      },
      {
        id: "clone-repo",
        meta: {
          label: t("ch.appcmd.clone"),
          icon: { svg: ICONS.folder },
          onClick: () => openHub(),
        },
      },
      {
        id: "open-settings",
        meta: {
          label: t("ch.appcmd.settings"),
          icon: { svg: ICONS.gear },
          onClick: () => openSettings(),
        },
      },
      {
        id: "commit-rule",
        meta: {
          label: t("ch.appcmd.commitRule"),
          icon: { svg: ICONS.gear },
          onClick: () => openRulePanel(currentSession().cwd),
        },
      },
      {
        id: "bind-workitems",
        meta: {
          label: t("ch.appcmd.bindWorkitems"),
          icon: { svg: ICONS.list },
          onClick: () => openFloat(BINDING_KEY),
        },
      },
    ]);
  };
  registerCommands();
  try {
    window.addEventListener(LOCALE_CHANGED_EVENT, registerCommands);
  } catch { /* non-browser (tests) */ }

  // Share dialog sink (aiti-msg-share's share-sink topic): turn the shared text
  // into a work item. The dialog resolves the sink's promise on create or close.
  try {
    ctx.registerTopicItem?.("share-sink", {
      id: "create-workitem",
      order: 10,
      label: () => t("ch.share.create"),
      icon: { svg: ICONS.list },
      accepts: (payload: Record<string, any>) => !!String(payload?.text || "").trim(),
      save: (payload: Record<string, any>) => openShareCreate(payload),
    });
  } catch { /* old host without the topic registry */ }

  // Workspace-hub clone source (consumed by aiti-quickstart since 2026-11-26).
  try {
    ctx.registerTopicItem?.("workspace-hub.source", {
      id: HUB_SOURCE_ID,
      label: t("ch.appcmd.hubSource"),
      icon: "icons/repo.svg",
      order: 40,
      render: HubSource,
    });
  } catch { /* old host without a topic registry */ }

  // Session row ⋮ menu action (session-manager's session-row-menu-action topic):
  // bind work items to any listed session, not only the active one.
  try {
    ctx.registerTopicItem?.("session-row-menu-action", {
      id: "bind-workitems",
      label: t("ch.row.bindWorkitems"),
      title: t("ch.row.bindWorkitemsTip"),
      icon: { svg: ICONS.list },
      match: () => true,
      onClick: (sess: any) => { void bindFromRowMenu(sess); },
    });
    // Same menu: jump straight to the project settings shell (commit rule, hooks,
    // bound work items) for that session's project.
    ctx.registerTopicItem?.("session-row-menu-action", {
      id: "project-rules",
      label: t("ch.row.projectRules"),
      title: t("ch.row.projectRulesTip"),
      icon: { svg: ICONS.gear },
      match: () => true,
      onClick: (sess: any) => {
        try { extSvc<{ open?: (cwd?: string) => void }>("session-manager.projectSettings")?.open?.(String(sess?.cwd || "")); } catch { /* service absent */ }
      },
    });
  } catch { /* old host without the topic registry */ }

  // Cross-extension services (DI): open a surface / open the clone dialog.
  regSvc("aiti-codehub.open", {
    open: (surface?: "workitems" | "code") => (surface === "code" ? openFloat(CODE_KEY) : openWork()),
  });
  regSvc("aiti-codehub.settings", { open: () => openSettings() });
  regSvc("aiti-codehub.clone", {
    open: (target: { provider: string; repo: any }) => {
      if (!target?.repo) {
        openHub();
        return;
      }
      openClone({ provider: target.provider, repo: target.repo });
    },
  });
  // Work-item picker (consumed by aiti-folder's commit / group-commit dialogs:
  // open() → Promise<PickResult | null>, text formatted with the paste template).
  regSvc("aiti-codehub.pickWorkItem", { open: () => pickWorkItem() });
  // Search Everywhere source (no-op when that extension is absent; follows its service up/down).
  registerSearchProvider(ctx);
  // Register the "Work item" button into aiti-folder's commit-dialog action row.
  registerCommitAction();

  // Project-settings topic (§9.4): the session-manager shell reads this topic at
  // dialog-open time; codehub provides the commit rule + hooks + session items.
  try {
    // project-settings topic (session-manager shell reads it at dialog-open time);
    // registerTopicItem — the same channel the shell's getTopicItems reads.
    ctx.registerTopicItem?.("project-settings.section", {
      id: "commit-policy",
      order: 20,
      title: t("ch.rule.panelTitle"),
      render: (props: { cwd: string }) => {
        try {
          // The shell passes the selected project; pin the panel scope to it.
          setRuleScopeCwd(String(props?.cwd || ""));
        } catch { /* ignore */ }
        return (
          <div>
            <BindingPanel compact />
            <div style={{ borderTop: "1px solid var(--border)", margin: "6px 0" }} />
            <RulePanel compact />
          </div>
        );
      },
    });
  } catch { /* old host without topics */ }

  try { console.log("[aiti-codehub] client mounted"); } catch { /* ignore */ }
}

// Register the read-only Monaco provider for remote copies (lazy editor is fine).
void ensureReadOnlyEditor();
