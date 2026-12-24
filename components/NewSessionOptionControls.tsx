"use client";

/**
 * Shared new-session option controls.
 *
 * - WorkspaceSelect: the welcome page's workspace <select> (also embedded in the
 *   session-draft pad, where only the dropdown is taken — no upload-workspace
 *   footer and no branch/worktree pickers).
 * - DetachedToggle: the "survive restarts" checkbox shown when the selected
 *   backend is detachable on this host.
 * - NewSessionDraftOptions: the draft pad's model / reasoning / backend / detach
 *   bar. It reuses the host's ModelSelector, BackendSelector, ThinkingLevelMenu
 *   and the shared backend/model loaders (useNewSessionBackends + useSessionModels),
 *   so the welcome page and the pad never drift.
 */
import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useI18n } from "@/hooks/useI18n";
import { getHomeDir, subscribeHomeDir } from "@/lib/home-dir";
import { ModelSelector, modelSelectorOptionsFromCatalog } from "./ModelSelector.tsx";
import { BackendSelector } from "./BackendSelector.tsx";
import { ThinkingLevelMenu } from "./ThinkingLevelMenu.tsx";
import { useNewSessionBackends } from "@/hooks/useNewSessionBackends.ts";
import { useSessionModels } from "@/hooks/useSessionModels.ts";
import { useExtSlotItems } from "./ExtSlots.tsx";
import {
  writeNewSessionDetachPreference,
  type NewSessionDraftOptionsHostProps,
  type NewSessionWorkspaceOption,
  type NewSessionWorkspaceSelectHostProps,
} from "@aiti-ai/ext-shared/new-session-draft-options";

/** Shared look for the new-session Workspace select. */
const NEW_SESSION_SELECT_STYLE: CSSProperties = {
  padding: "4px 8px",
  background: "var(--bg-hover)",
  border: "1px solid var(--border)",
  borderRadius: 8,
  color: "var(--text)",
  fontFamily: "inherit",
  fontSize: 12,
  cursor: "pointer",
};

/** Abbreviate the home directory as ~ (passive subscription, no requests). */
function useWorkspaceLabel(): (root: string) => string {
  const [homeDir, setHomeDir] = useState<string | null>(() => getHomeDir());
  useEffect(() => {
    setHomeDir(getHomeDir());
    return subscribeHomeDir(setHomeDir);
  }, []);
  return (root: string) => (homeDir && root.startsWith(homeDir) ? `~${root.slice(homeDir.length)}` : root);
}

export interface WorkspaceSelectProps {
  options: NewSessionWorkspaceOption[];
  value: string | null;
  onChange: (cwd: string | null) => void;
  maxWidth?: string;
  /** The welcome page already renders the "Workspace" label outside the takeover decision. */
  showLabel?: boolean;
}

/** The welcome page's workspace label + native dropdown (no extension takeover). */
export function WorkspaceSelect({ options, value, onChange, maxWidth = "min(52vw, 360px)", showLabel = true }: WorkspaceSelectProps) {
  const { t } = useI18n();
  const workspaceLabel = useWorkspaceLabel();
  const select = (
    <select
      value={value ?? ""}
      onChange={(e) => onChange(e.target.value || null)}
      title={value ?? undefined}
      style={{ ...NEW_SESSION_SELECT_STYLE, maxWidth, minWidth: 0 }}
    >
      {options.map((p) => (
        <option key={p.key} value={p.root}>
          {workspaceLabel(p.root)}
        </option>
      ))}
    </select>
  );
  if (!showLabel) return select;
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8, minWidth: 0, maxWidth: "100%" }}>
      <span style={{ color: "var(--text-muted)" }}>{t("chat.newSessionWorkspace")}</span>
      {select}
    </span>
  );
}

/** Host-rendered workspace dropdown embedded by the session-draft pad. */
export function NewSessionWorkspaceSelect(props: NewSessionWorkspaceSelectHostProps) {
  return (
    <WorkspaceSelect
      options={props.options}
      value={props.value}
      onChange={(cwd) => { if (cwd) props.onChange(cwd); }}
      maxWidth="min(100%, 360px)"
    />
  );
}

export interface DetachedToggleProps {
  checked: boolean;
  onChange: (next: boolean) => void;
  runner?: string;
}

/** The shared "survive restarts" checkbox; clicking persists the preference. */
export function DetachedToggle({ checked, onChange, runner }: DetachedToggleProps) {
  const { t } = useI18n();
  return (
    <label
      title={t("chat.detachHint", { runner: runner ?? "auto" })}
      style={{ display: "inline-flex", alignItems: "center", gap: 6, cursor: "pointer", color: "var(--text-muted)", userSelect: "none" }}
    >
      <input
        type="checkbox"
        checked={checked}
        onChange={(e) => {
          const next = e.target.checked;
          writeNewSessionDetachPreference(next);
          onChange(next);
        }}
        style={{ cursor: "pointer" }}
      />
      {t("chat.surviveRestarts")}
    </label>
  );
}

/** Host-rendered option bar embedded by the session-draft pad. */
export function NewSessionDraftOptions(props: NewSessionDraftOptionsHostProps) {
  const { t } = useI18n();
  const {
    backendOptions,
    detachSupport,
    backendRescanable,
    backendsRescanning,
    backendRescanNote,
    backendCliChecks,
    rescanBackends,
    checkBackendClis,
    openAgentManager,
  } = useNewSessionBackends({
    enabled: true,
    onProvidersLoaded: (providers) => {
      if (!props.backend) return;
      const stillThere = providers.some((p) => p.type === props.backend && p.available !== false);
      if (!stillThere) props.onPick({ backend: null });
    },
  });
  const backendExtraOptions = useExtSlotItems("newSessionBackendOptions")
    .filter((it) => typeof it.meta?.onClick === "function");
  const backendActions = useMemo(() => [
    { key: "manage-agents", label: t("chat.manageAgents"), onClick: () => openAgentManager({ view: "backends" }), primary: true },
    ...backendExtraOptions.map((item) => ({
      key: `ext:${item.id}`,
      label: String(item.meta?.label ?? item.id),
      onClick: () => item.meta?.onClick?.(),
    })),
  ], [backendExtraOptions, openAgentManager, t]);

  // Model catalog: the host's own new-session model loader (cache replay, backend
  // catalogs, scope/"all", pins/defaults) drives the same ModelSelector.
  const noSessionIdRef = useRef<string | null>(null);
  const noPromiseRef = useRef<Promise<string | null> | null>(null);
  const noBooleanRef = useRef(false);
  const mountedRef = useRef(true);
  const noLoadSessionRef = useRef(async () => null);
  const models = useSessionModels({
    isNew: true,
    session: null,
    newSessionCwd: props.cwd,
    newSessionBackend: props.backend,
    context: undefined,
    initialChoices: null,
    modelsRefreshKey: 0,
    onNewSessionChoicesChange: undefined,
    addNotice: () => {},
    translate: t,
    sessionIdRef: noSessionIdRef,
    ensuringNewSessionRef: noPromiseRef,
    agentRunningRef: noBooleanRef,
    bashRunningRef: noBooleanRef,
    sessionHookMountedRef: mountedRef,
    loadSessionRef: noLoadSessionRef,
    agentRunning: false,
    deferControlCommand: () => false,
  });

  const modelOptions = useMemo(
    () => modelSelectorOptionsFromCatalog(models.modelList, models.modelNames, "unknown"),
    [models.modelList, models.modelNames],
  );
  const allModelOptions = useMemo(
    () => models.allModelList ? modelSelectorOptionsFromCatalog(models.allModelList, models.modelNames, "unknown") : null,
    [models.allModelList, models.modelNames],
  );
  const effectiveModel = props.model ?? models.displayModel;
  const thinkingKey = effectiveModel ? `${effectiveModel.provider}:${effectiveModel.modelId}` : null;
  const availableThinkingLevels = thinkingKey
    ? (models.modelThinkingLevels[thinkingKey] ?? null)
    : null;
  const thinkingLevelMap = thinkingKey
    ? (models.modelThinkingLevelMaps[thinkingKey] ?? null)
    : null;
  const selectedBackend = backendOptions.find((b) => b.type === (props.backend ?? ""));
  const detachSupported = Boolean(selectedBackend?.detachable) && detachSupport?.available === true;
  const showBackend = backendOptions.length > 0 || backendExtraOptions.length > 0 || backendRescanable;

  return (
    <div
      data-new-session-draft-options="1"
      style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", fontFamily: "var(--font-mono)", fontSize: 12, minWidth: 0 }}
    >
      <div style={{ display: "inline-flex", alignItems: "center", gap: 4, minWidth: 0, maxWidth: "100%" }}>
        <ModelSelector
          options={modelOptions}
          value={effectiveModel}
          onChange={(provider, modelId) => props.onPick({ model: { provider, modelId } })}
          disabled={false}
          busy={false}
          pending={false}
          isAutoSelection={props.model == null}
          onRefresh={models.modelsRefreshable ? models.refreshModels : undefined}
          refreshing={models.modelsRefreshing}
          onReloadModels={models.loadModels}
          sessionId={null}
          backendType={props.backend}
          defaultValue={models.newSessionDefaultModel}
          onSetDefault={(provider, modelId) => {
            void models.handleSetDefaultModel(provider, modelId);
            props.onPick({ model: { provider, modelId } });
          }}
          onShowAll={models.isModelScopeActive ? models.loadAllModels : undefined}
          allOptions={allModelOptions}
          ariaLabel={t("chat.changeModel")}
        />
        <ThinkingLevelMenu
          thinkingLevel={props.thinkingLevel ?? models.displayThinkingLevel ?? "auto"}
          isAutoSelection={props.thinkingLevel == null}
          availableThinkingLevels={availableThinkingLevels}
          thinkingLevelMap={thinkingLevelMap}
          onThinkingLevelChange={(level) => props.onPick({ thinkingLevel: level === "auto" ? null : level })}
          savedDefaultThinkingLevel={models.savedDefaultThinkingLevel}
          onSetDefaultThinkingLevel={(level) => {
            void models.handleSetDefaultThinkingLevel(level);
            props.onPick({ thinkingLevel: level });
          }}
        />
      </div>
      {showBackend ? (
        <span style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0, maxWidth: "100%" }}>
          <span style={{ color: "var(--text-muted)", whiteSpace: "nowrap" }}>{t("chat.newSessionBackend")}</span>
          <BackendSelector
            options={backendOptions}
            value={props.backend}
            onChange={(next) => props.onPick({ backend: next })}
            onOpen={checkBackendClis}
            cliChecks={backendCliChecks}
            note={backendRescanNote}
            onRescan={backendRescanable ? () => { void rescanBackends(); } : undefined}
            rescanning={backendsRescanning}
            onUpdateCli={(providerType) => openAgentManager({ view: "backends", providerType, update: true })}
            actions={backendActions}
          />
        </span>
      ) : null}
      {detachSupported ? (
        <DetachedToggle
          checked={props.detach}
          runner={detachSupport?.runner}
          onChange={(next) => props.onPick({ detach: next })}
        />
      ) : null}
    </div>
  );
}
