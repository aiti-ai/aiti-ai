/**
 * Model catalogue loader shared by the HTTP route (`app/api/models/route.ts`) and
 * in-process consumers (the channels ACP bridge publishes it as `_meta.pi.models`
 * so IM clients can list/switch models over ACP — no filesystem knowledge on the
 * client side).
 *
 * Moved verbatim out of the route so both callers run the exact same resolution
 * (enabledModels scope, combo models, thinking levels, defaults).
 */
import { existsSync, readFileSync } from "fs";
import { join } from "path";
import { createAgentSessionServices, getAgentDir, type SettingsManager } from "@earendil-works/pi-coding-agent";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import { invalidateModelsCache, withModelRuntimeError, type ModelsData } from "@/lib/models-cache";
import { orderSelectorModels, resolveVisibleModels, selectInitialModelScope, filterDisabledFromScope } from "@/lib/model-scope";
import { projectTrustReloadOptions } from "@/lib/project-trust";
import { readModelsConfig } from "@/lib/models-config-store";
import { annotateVisibleModels, comboModelEntries, formatModelCostHint, mergeComboModels, parseModelCheckState, type AvailKind } from "@/lib/model-visibility";
import { migrateEnabledModelsOnce } from "@/lib/models-migrate-enabled";
import { applyDisabledModels, readDisabledModels } from "@/lib/models-disabled";
import { llamaCppExtension } from "@/lib/pi-sdk-internals";
import { providerDisplayNames, rememberProviderModels, withDeferredProviderModels } from "@/lib/deferred-provider-models";

/** Probed/runtime availability state of the model-check extension (state.json on disk).
 *  Returns provider/model → availability. Display hints only (429/errors); never used
 *  to auto-disable anything — disabling is an explicit user action.
 *  Missing/unparseable file → empty Map (nothing to show, silent degradation). */
function readModelCheckAvail(): Map<string, AvailKind> {
  try {
    // 2026-09-13 extension data layering (three-directory scheme): state.json
    // lives in the cache/ subdirectory; the old root path is kept as a fallback
    // (deployments of unmigrated/older extension versions remain readable).
    const root = join(getAgentDir(), "..", "web", "data", "aiti-model-check");
    const statePath = [join(root, "cache", "state.json"), join(root, "state.json")]
      .find((candidate) => existsSync(candidate));
    if (!statePath) return new Map();
    return parseModelCheckState(JSON.parse(readFileSync(statePath, "utf8")));
  } catch {
    /* Corrupt/unreadable state file → show no availability state */
    return new Map();
  }
}
export async function loadModelsData(
  cwd: string,
  scopeAll = false,
  options: { includeDisabled?: boolean } = {},
): Promise<ModelsData> {
  const nameMap = new Map<string, string>();
  let modelList: ModelsData["modelList"] = [];
  let defaultModel: { provider: string; modelId: string } | null = null;
  const thinkingLevels: Record<string, string[]> = {};
  const thinkingLevelMaps: Record<string, Record<string, string | null>> = {};

  const agentDir = getAgentDir();
  // Gate untrusted project extensions: enumerating models still imports and
  // runs a repository's .pi/extensions factories, so honor project trust here
  // too (see lib/project-trust.ts, #236).
  const trustReloadOptions = projectTrustReloadOptions(cwd, agentDir);
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    resourceLoaderOptions: { extensionFactories: [llamaCppExtension] },
    ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
  });
  const modelError = services.modelRuntime.getError();
  const settings: SettingsManager = services.settingsManager;
  await rememberProviderModels(services.modelRuntime);
  // One-time bridge from pi's `enabledModels` allowlist (whitelist: newly installed models are
  // hidden by default) to the panel's `disabledModels` denylist (everything on unless disabled).
  // Only runs when the user actually has the allowlist configured; never creates the denylist.
  // Escape hatch for tests / diagnostics: keep the legacy allowlist without migrating.
  const migrationDisabled = process.env.PI_WEB_DISABLE_ENABLED_MIGRATION === "1";
  if (!migrationDisabled && (settings.getGlobalSettings().enabledModels?.length || settings.getProjectSettings().enabledModels?.length)) {
    const migrationModels = await withDeferredProviderModels(services.modelRuntime).getAvailable();
    const comboRefs = comboModelEntries((readModelsConfig().providers ?? {}) as Record<string, unknown>);
    const report = await migrateEnabledModelsOnce({ settings, models: [...migrationModels, ...comboRefs] });
    // The allowlist changed under every cwd: drop cached lists (this loader's result included).
    if (report) invalidateModelsCache();
  }
  const providerNames = providerDisplayNames(services.modelRuntime);
  // `enabledModels` supports globs and fuzzy patterns, so resolve it the same
  // way the CLI does instead of comparing pattern strings literally (#307).
  const scope = await resolveVisibleModels(
    withDeferredProviderModels(services.modelRuntime),
    scopeAll ? undefined : settings.getEnabledModels(),
  );
  // The `disabledModels` denylist (models.json top level) is a display layer only: disabled
  // models leave the selector and the session model cycle, but stay available to combo members
  // and explicit choices. The combo member pool passes `includeDisabled` (full catalog); the
  // picker's "all" scope still applies the denylist.
  const disabledPatterns = options.includeDisabled ? [] : readDisabledModels();
  const visibleScope = filterDisabledFromScope(scope, disabledPatterns);
  const { visible, thinkingLevelPins, warnings } = visibleScope;
  // pi's /model order drives the selector order (upstream #783 — never re-sort by
  // name: a models.json provider loses the order its file gives). Local model
  // visibility rides on that order: models.json enabled:false entries are filtered
  // out at provider and model level, and the model-check extension's availability
  // is annotated (pure logic in lib/model-visibility; unit-testable).
  const modelsCfg = readModelsConfig();
  const providersCfg = (modelsCfg.providers ?? {}) as Record<string, unknown>;
  const selectorModels = orderSelectorModels(visibleScope).map((m) => ({
    id: m.id,
    name: m.name,
    provider: m.provider,
    // The selector groups by provider id, but labels the group with its display
    // name; models.json providers get theirs from `name` too.
    providerName: providerNames.get(m.provider) ?? m.provider,
    input: m.input,
    // Catalog cost rates as the row's dim hint ("$0.6/$2.2 per M"); absent → provider fallback in the picker.
    hint: formatModelCostHint(m.cost),
  }));
  // Combo virtual models live only in a session runtime (the engine registers the provider
  // there); list them from models.json so the picker can offer them too. A runtime that already
  // saw the engine (deferred catalog) lists them as well — merge instead of appending twice.
  const comboModels = comboModelEntries(providersCfg);
  modelList = applyDisabledModels(annotateVisibleModels(
    mergeComboModels(selectorModels, comboModels),
    providersCfg,
    readModelCheckAvail(),
  ), disabledPatterns);
  // Name map / thinking levels cover the picker-visible models only — a model
  // hidden by enabled:false keeps rendering historical messages from raw ids
  // rather than pretending it is still selectable.
  const pickerVisible = new Set(modelList.map((m) => `${m.provider}:${m.id}`));
  for (const m of visible) {
    if (!pickerVisible.has(`${m.provider}:${m.id}`)) continue;
    const key = `${m.provider}:${m.id}`;
    nameMap.set(key, m.name);
    thinkingLevels[key] = getSupportedThinkingLevels(m);
    if (m.thinkingLevelMap) thinkingLevelMaps[key] = m.thinkingLevelMap;
  }
  // Combo models are not in the plugin-less runtime's `visible` list: register their display names
  // so the top bar and replayed messages resolve them instead of showing raw ids.
  for (const m of comboModels) {
    const key = `${m.provider}:${m.id}`;
    if (pickerVisible.has(key)) nameMap.set(key, m.name);
  }

  const defaultProvider = settings.getDefaultProvider();
  const defaultModelId = settings.getDefaultModel();
  const initial = selectInitialModelScope(visibleScope, {
    ...(defaultProvider && defaultModelId
      ? { defaultModel: { provider: defaultProvider, modelId: defaultModelId } }
      : {}),
  });
  if (initial.model) {
    defaultModel = { provider: initial.model.provider, modelId: initial.model.id };
  } else if (
    defaultProvider && defaultModelId
    && comboModels.some((m) => m.provider === defaultProvider && m.id === defaultModelId)
  ) {
    // A saved default on a combo model does not resolve through the plugin-less scope.
    defaultModel = { provider: defaultProvider, modelId: defaultModelId };
  }
  const defaultThinkingLevel = initial.thinkingLevel
    ?? (initial.model
      ? settings.getModelThinkingLevel(initial.model.provider, initial.model.id)
      : undefined)
    ?? settings.getDefaultThinkingLevel()
    ?? null;

  return withModelRuntimeError(
    {
      models: Object.fromEntries(nameMap),
      modelList,
      defaultModel,
      defaultThinkingLevel,
      savedDefaultThinkingLevel: settings.getDefaultThinkingLevel() ?? null,
      thinkingLevels,
      thinkingLevelMaps,
      thinkingLevelPins,
      ...(warnings.length > 0 ? { modelScopeWarnings: warnings } : {}),
      isScoped: scopeAll ? false : scope.scopedModels.length > 0,
    },
    modelError,
  );
}

export const EMPTY_MODELS: ModelsData = {
  models: {},
  modelList: [],
  defaultModel: null,
  defaultThinkingLevel: null,
  savedDefaultThinkingLevel: null,
  thinkingLevels: {},
  thinkingLevelMaps: {},
  thinkingLevelPins: {},
  isScoped: false,
};

