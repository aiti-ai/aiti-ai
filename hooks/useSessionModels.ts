import { useCallback, useEffect, useRef, useState, type MutableRefObject } from "react";
import { apiUrl } from "@/lib/base-path";
import { agentStatusUrl, sendAgentCommand } from "@/lib/agent-client";
import { readBackendModels, writeBackendModels } from "@/lib/backend-models-client-cache";
import { missingCwdFromBody } from "@/lib/missing-cwd";
import type { Translate } from "@/lib/i18n/types";
import { readCachedModels, writeCachedModels } from "@/lib/models-client-cache";
import type { NoticeType } from "@/lib/notice-queue";

// The model and reasoning level of a chat, as its selectors show and change them: the
// folder's model list (with pi's `enabledModels` scope and the "all" list behind it), a
// fresh composer's picks and the defaults it starts from, an open session's live model,
// a switch in flight, and the saved defaults the selectors' star writes. useAgentSession
// owns the session; it tells this hook what a session read or start found
// (`syncLiveModel`, `applySessionRead`, `applyNewSessionStartState`), and reads the
// composer's picks (`newSessionModelOverrideRef`, `thinkingLevelOverrideRef`) to start one.
//
// Fork extras (documented on SessionModelsOptions): the new-session backend's own catalog
// with its client cache, the manual refresh with its cooldown, the i18n refresh notice, the
// cold-session control deferral, and the live-model mirror for callbacks that keep no model
// state of their own.

export type ThinkingLevelOption = "auto" | "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
export type ConcreteThinkingLevel = Exclude<ThinkingLevelOption, "auto">;

/**
 * What a fresh composer was told to use instead of the automatic choice. The
 * bar above it moves the composer to another folder by remounting it; these
 * go along with the draft. (The tool preset needs no carrying: a pick is the
 * browser's preference, which every fresh composer starts from.)
 */
export interface NewSessionChoices {
  model: { provider: string; modelId: string } | null;
  thinkingLevel: ConcreteThinkingLevel | null;
}

function asConcreteThinkingLevel(value?: string | null): ConcreteThinkingLevel | null {
  if (!value || value === "auto") return null;
  return value as ConcreteThinkingLevel;
}

export type SelectedModel = { provider: string; modelId: string };
export type ModelEntry = { id: string; name: string; provider: string; providerName?: string; avail?: "ok" | "rl" | "err" | "unprobed"; providerRL?: boolean; /** Right-aligned dim picker text from ext-agent catalogs (e.g. qoder billing "0.5x"); absent → provider id. */ hint?: string; /** Server-disabled ext model (quota/plan state); shown greyed and not selectable. */ disabled?: boolean; /** Locale-keyed pill tag from ext catalog metadata ("New"/"Free"/promo); host localizes. */ badge?: { en: string; zh: string }; /** Effective context window in tokens; host renders it compactly in the picker row. */ contextWindow?: number };
export type ModelsResponse = {
  models: Record<string, string>;
  modelList?: ModelEntry[];
  defaultModel?: SelectedModel | null;
  defaultThinkingLevel?: string | null;
  savedDefaultThinkingLevel?: string | null;
  thinkingLevels?: Record<string, string[]>;
  thinkingLevelMaps?: Record<string, Record<string, string | null>>;
  thinkingLevelPins?: Record<string, string>;
  modelError?: string;
  modelScopeWarnings?: string[];
  isScoped?: boolean;
  /** The asked folder is gone and the list came from the repo its worktree branched from (#1891). */
  missingCwd?: string;
};

/** What a session's live state says of its model. */
interface LiveModelState {
  model?: { provider: string; id: string };
  thinkingLevel?: string;
}

// Retry temporary model-list failures without requiring a page refresh.
const MODELS_RETRY_DELAYS_MS = [2_000, 5_000, 10_000];

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/** Coalesce concurrent load windows of POST /api/models (same cwd shares one request; successful results are micro-cached for 2.5s).
 *  Same idea as dedupeFetch, except the body is a POST cwd and the cache key is per-cwd. */
const modelsShared = new Map<string, { at: number; promise: Promise<ModelsResponse> }>();
const MODELS_SHARED_TTL_MS = 2_500;
function fetchModelsShared(cwd: string): Promise<ModelsResponse> {
  const key = cwd || "";
  const hit = modelsShared.get(key);
  if (hit && Date.now() - hit.at < MODELS_SHARED_TTL_MS) return hit.promise;
  const promise = fetch(apiUrl("/api/models"), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(key ? { cwd: key } : {}),
  }).then(async (res) => {
    if (!res.ok) {
      let detail = "";
      let cwdGone: string | null = null;
      try {
        const body: unknown = await res.json();
        if (body && typeof body === "object" && "error" in body && typeof body.error === "string") {
          detail = body.error;
        }
        cwdGone = missingCwdFromBody(body);
      } catch {
        // Non-JSON error responses fall back to the HTTP status.
      }
      throw Object.assign(new Error(detail || `Failed to load models (HTTP ${res.status})`), { missingCwd: cwdGone });
    }
    return await res.json() as ModelsResponse;
  }).catch((e) => {
    if (modelsShared.get(key)?.promise === promise) modelsShared.delete(key);
    throw e;
  });
  modelsShared.set(key, { at: Date.now(), promise });
  return promise;
}

/**
 * Prefetch the model list (AppShell calls this before the real cwd is ready,
 * warming up "recently used cwds"): hits/shares modelsShared (loadModels for
 * the same cwd reuses the in-flight request) and on success writes the client
 * cache — ChatWindow's mount-time cache replay no longer waits for another
 * network round trip. Best-effort: silent on failure (loadModels owns retry
 * and error surfacing for the real load).
 */
export function prefetchModels(cwd: string): void {
  if (!cwd) return;
  void fetchModelsShared(cwd)
    .then((d) => writeCachedModels(cwd, d))
    .catch(() => {});
}

export interface SessionModelsOptions {
  isNew: boolean;
  session: { id: string; cwd: string; agent?: string | null } | null | undefined;
  newSessionCwd: string | null | undefined;
  /** The selected new-session backend (provider type): its catalog replaces pi's model list. */
  newSessionBackend: string | null | undefined;
  /** The session as last read: its model, reasoning level, and message count. */
  context: { model?: SelectedModel | null; thinkingLevel?: string; messageCount: number } | undefined;
  initialChoices: NewSessionChoices | null;
  modelsRefreshKey: number | undefined;
  onNewSessionChoicesChange: ((choices: NewSessionChoices) => void) | undefined;
  addNotice: (notice: { id?: string; message: string; type?: NoticeType }) => void;
  /** i18n translate, for the refresh-failure notice. */
  translate: Translate;
  // The session's own state, which a switch reads and waits on.
  sessionIdRef: MutableRefObject<string | null>;
  ensuringNewSessionRef: MutableRefObject<Promise<string | null> | null>;
  agentRunningRef: MutableRefObject<boolean>;
  bashRunningRef: MutableRefObject<boolean>;
  sessionHookMountedRef: MutableRefObject<boolean>;
  /** useAgentSession's loadSession, defined after this hook runs. */
  loadSessionRef: MutableRefObject<(sid: string, showLoading?: boolean, includeState?: boolean) => Promise<unknown>>;
  /** The running flag as state: settles the "applies next turn" badge when the run ends. */
  agentRunning: boolean;
  /** Holds a control command for a dormant session; true when it was held. */
  deferControlCommand: (sid: string, command: Record<string, unknown>) => boolean;
  /** Mirrors the live model for callbacks that keep no model state of their own. */
  onLiveModelChange?: (model: SelectedModel | null) => void;
}

export function useSessionModels(options: SessionModelsOptions) {
  const {
    isNew, session, newSessionCwd, newSessionBackend, context, initialChoices, modelsRefreshKey,
    onNewSessionChoicesChange, addNotice, translate, sessionIdRef, ensuringNewSessionRef,
    agentRunningRef, bashRunningRef, sessionHookMountedRef, loadSessionRef, agentRunning,
    deferControlCommand, onLiveModelChange,
  } = options;
  const loadSession = useCallback(
    (sid: string, showLoading?: boolean, includeState?: boolean) => loadSessionRef.current(sid, showLoading, includeState),
    [loadSessionRef],
  );

  const [modelNames, setModelNames] = useState<Record<string, string>>({});
  const [modelList, setModelList] = useState<ModelEntry[]>([]);
  // Whether a load has answered, so an empty list before it is not read as "no models".
  const [modelsListed, setModelsListed] = useState(false);
  const [modelError, setModelError] = useState<string | null>(null);
  // The session's or composer's folder, once a route said it no longer exists (#1422).
  // Kept apart by source: a model list read from a removed worktree's main repo
  // succeeds, and must not clear what a refused prompt reported.
  const [modelsMissingCwd, setModelsMissingCwd] = useState<string | null>(null);
  const [modelScopeWarnings, setModelScopeWarnings] = useState<string[]>([]);
  /** Manual model-catalog refresh in progress (new-session page "refresh model list"; drives the button's disabled/spinner state). */
  const [modelsRefreshing, setModelsRefreshing] = useState(false);
  /** Whether the current new-session page backend supports refresh (provider.refreshModels contract → the route's refreshable flag). */
  const [modelsRefreshable, setModelsRefreshable] = useState(false);
  /** Refresh cooldown timestamp (coalesces rapid clicks within 5s). */
  const modelsRefreshAtRef = useRef(0);
  const [isModelScopeActive, setIsModelScopeActive] = useState(false);
  // Every available model, fetched only when the selector switches to "all" or the
  // shown model is outside the scope; null until then and after each loadModels.
  const [allModelList, setAllModelList] = useState<ModelEntry[] | null>(null);
  const allModelsLoadRef = useRef<object | null>(null);
  const [modelThinkingLevels, setModelThinkingLevels] = useState<Record<string, string[]>>({});
  const [modelThinkingLevelMaps, setModelThinkingLevelMaps] = useState<Record<string, Record<string, string | null>>>({});
  /** A model switch was made while the agent was running — applies next turn.
   *  Stores the target model; switching back to the current run's model cancels. */
  const [modelSwitchPending, setModelSwitchPending] = useState<SelectedModel | null>(null);
  /** Model the current agent run started with (agent_start / running transition). */
  const agentRunModelRef = useRef<SelectedModel | null>(null);
  const [newSessionModel, setNewSessionModel] = useState<SelectedModel | null>(() => initialChoices?.model ?? null);
  const [newSessionDefaultModel, setNewSessionDefaultModel] = useState<SelectedModel | null>(null);
  const [newSessionThinkingLevel, setNewSessionThinkingLevel] = useState<ConcreteThinkingLevel | null>(() => initialChoices?.thinkingLevel ?? null);
  const [newSessionDefaultThinkingLevel, setNewSessionDefaultThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  // The same, for a switch back to automatic to send once a pending start has answered.
  const newSessionDefaultThinkingLevelRef = useRef<ConcreteThinkingLevel | null>(null);
  const setDefaultThinkingLevel = useCallback((level: ConcreteThinkingLevel | null) => {
    newSessionDefaultThinkingLevelRef.current = level;
    setNewSessionDefaultThinkingLevel(level);
  }, []);
  const [savedDefaultThinkingLevel, setSavedDefaultThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  const [currentThinkingOverride, setCurrentThinkingOverride] = useState<ConcreteThinkingLevel | null>(null);
  const [liveThinkingLevel, setLiveThinkingLevel] = useState<ConcreteThinkingLevel | null>(null);
  const [currentModelOverride, setCurrentModelOverride] = useState<SelectedModel | null>(null);
  const [liveModel, setLiveModel] = useState<SelectedModel | null>(null);
  const [pendingModel, setPendingModel] = useState<SelectedModel | null>(null);
  const [modelSwitching, setModelSwitching] = useState(false);
  const newSessionModelOverrideRef = useRef<SelectedModel | null>(initialChoices?.model ?? null);
  const thinkingLevelOverrideRef = useRef<ConcreteThinkingLevel | null>(initialChoices?.thinkingLevel ?? null);
  const thinkingLevelPinsRef = useRef<Record<string, string>>({});
  const defaultThinkingLevelRef = useRef<ConcreteThinkingLevel | null>(null);
  const modelSwitchPendingRef = useRef(false);
  // Counts a model or level pick made here as it starts and as it lands: a state read started
  // before either must not put the earlier model or level back (`syncLiveModel(state, picks)`).
  const modelPicksRef = useRef(0);

  useEffect(() => {
    if (isNew) onNewSessionChoicesChange?.({ model: newSessionModel, thinkingLevel: newSessionThinkingLevel });
  }, [isNew, newSessionModel, newSessionThinkingLevel, onNewSessionChoicesChange]);

  const currentModel = currentModelOverride ?? liveModel ?? context?.model ?? pendingModel ?? null;
  const displayModel = isNew
    ? (newSessionModel ?? newSessionDefaultModel)
    : currentModel ?? (context?.messageCount === 0 ? newSessionDefaultModel : null);
  const contextThinkingLevel = asConcreteThinkingLevel(
    context?.thinkingLevel && context.thinkingLevel !== "off"
      ? context.thinkingLevel
      : null,
  );
  const currentThinkingLevel = currentThinkingOverride ?? liveThinkingLevel ?? contextThinkingLevel;
  const displayThinkingLevel = isNew
    ? (newSessionThinkingLevel ?? newSessionDefaultThinkingLevel)
    : currentThinkingLevel ?? (context?.messageCount === 0 ? newSessionDefaultThinkingLevel : null);

  const syncLiveModel = useCallback((state?: LiveModelState, picks?: number) => {
    if (picks !== undefined && picks !== modelPicksRef.current) return;
    const next = state?.model
      ? { provider: state.model.provider, modelId: state.model.id }
      : null;
    setLiveModel(next);
    onLiveModelChange?.(next);
    if (state?.thinkingLevel !== undefined) {
      setLiveThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
    }
  }, [onLiveModelChange]);

  /** A backend reported a model change: show it, and drop a pending switch it satisfies. */
  const noteModelSelect = useCallback((provider: string, modelId: string) => {
    setCurrentModelOverride({ provider, modelId });
    setModelSwitchPending((pending) =>
      pending && pending.provider === provider && pending.modelId === modelId ? null : pending);
  }, []);

  /** A reply came from this model: a pending switch to it has taken effect. */
  const noteModelApplied = useCallback((provider: string, modelId: string) => {
    setModelSwitchPending((prev) =>
      prev && prev.modelId === modelId && prev.provider === provider ? null : prev);
  }, []);

  /**
   * A session read was applied: a switch still in flight keeps its model, the reasoning
   * level override goes, and without the live state the read's own level shows
   * (useAgentSession passes undefined when it also read the live state).
   */
  const applySessionRead = useCallback((readThinkingLevel: string | null | undefined) => {
    setCurrentModelOverride((current) => modelSwitchPendingRef.current ? current : null);
    setCurrentThinkingOverride(null);
    if (readThinkingLevel && readThinkingLevel !== "off") {
      setLiveThinkingLevel(asConcreteThinkingLevel(readThinkingLevel));
    }
  }, []);

  // The model and reasoning level a fresh composer's session started with, unless the user
  // picked others since `selectedModel` / `selectedThinkingLevel` were read.
  const applyNewSessionStartState = useCallback((
    state: { model?: SelectedModel | null; thinkingLevel?: string },
    selectedModel: SelectedModel | null,
    selectedThinkingLevel: ConcreteThinkingLevel | null,
  ) => {
    if (state.model && newSessionModelOverrideRef.current === selectedModel) {
      setPendingModel(state.model);
      if (!selectedModel) setNewSessionDefaultModel(state.model);
    }
    if (state.thinkingLevel && thinkingLevelOverrideRef.current === selectedThinkingLevel) {
      setLiveThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
      if (!selectedThinkingLevel) {
        setDefaultThinkingLevel(asConcreteThinkingLevel(state.thinkingLevel));
      }
    }
  }, [setDefaultThinkingLevel]);

  const handleModelChange = useCallback(async (provider: string, modelId: string) => {
    if (isNew) {
      const selectedModel = { provider, modelId };
      newSessionModelOverrideRef.current = selectedModel;
      setNewSessionModel(selectedModel);
      setPendingModel(selectedModel);
      // The new model's automatic level, which a pick hides until it goes back to automatic.
      setDefaultThinkingLevel(
        asConcreteThinkingLevel(thinkingLevelPinsRef.current[`${provider}/${modelId}`]) ?? defaultThinkingLevelRef.current,
      );
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      if (!sid) return;
      // A session already started behind the composer gets the pick; otherwise it
      // rides into ensure_session with the first message (never spawn one here).
      if (deferControlCommand(sid, { type: "set_model", provider, modelId })) return;
      // A session already started behind the composer (a `/` menu, the System panel) runs the
      // level a start with these picks would: pi's set_model takes the new model's own level or
      // the default instead, while the composer still showed the pick (#1986).
      const stillShown = () => sessionHookMountedRef.current && sessionIdRef.current === sid
        && newSessionModelOverrideRef.current === selectedModel;
      try {
        await sendAgentCommand(sid, { type: "set_model", provider, modelId });
        if (!stillShown()) return;
        // Read once pi has switched: a level picked meanwhile may have reached it first.
        const startLevel = thinkingLevelOverrideRef.current
          ?? asConcreteThinkingLevel(thinkingLevelPinsRef.current[`${provider}/${modelId}`]);
        if (startLevel) {
          await sendAgentCommand(sid, { type: "set_thinking_level", level: startLevel });
        } else {
          // Without a pick or pin the composer shows the level pi took, as a start's answer does.
          const res = await fetch(agentStatusUrl(sid)).catch(() => null);
          const d = res?.ok ? await res.json().catch(() => null) as { state?: LiveModelState } | null : null;
          const level = asConcreteThinkingLevel(d?.state?.thinkingLevel);
          if (level && stillShown() && thinkingLevelOverrideRef.current === null) setDefaultThinkingLevel(level);
        }
      } catch (e) {
        console.error("Failed to set model:", e);
      }
      return;
    }
    const sid = sessionIdRef.current;
    if (!sid || modelSwitchPendingRef.current) return;
    const target = { provider, modelId };
    const previousOverride = currentModelOverride;
    modelSwitchPendingRef.current = true;
    modelPicksRef.current += 1;
    setCurrentModelOverride(target);
    setModelSwitching(true);
    // Dormant session: hold the pick until the next real start instead of
    // spawning a whole agent just to store a preference.
    if (deferControlCommand(sid, { type: "set_model", provider, modelId })) {
      modelSwitchPendingRef.current = false;
      setModelSwitching(false);
      return;
    }
    // A switch during a run applies from the run's next model request, as the
    // reasoning level does. Reading the file then would swap the run's messages
    // under the stream, so take the model and level from the live state; the
    // run's end reads the file.
    const midRun = agentRunningRef.current || bashRunningRef.current;
    const syncLiveState = async () => {
      const res = await fetch(agentStatusUrl(sid)).catch(() => null);
      const d = res?.ok ? await res.json().catch(() => null) as { state?: LiveModelState } | null : null;
      if (d?.state && sessionHookMountedRef.current && sessionIdRef.current === sid) syncLiveModel(d.state);
    };
    try {
      const selected = await sendAgentCommand<{ provider: string; id: string } | null>(sid, { type: "set_model", provider, modelId });
      // External backends answer a set_model with nothing (the handle applied it
      // and has no echo): keep the requested target instead of dereferencing
      // null. A pi runtime always echoes {provider,id}, so it keeps priority.
      const applied = selected?.provider && selected?.id
        ? { provider: selected.provider, modelId: selected.id }
        : { provider, modelId };
      setLiveModel(applied);
      onLiveModelChange?.(applied);
      setCurrentModelOverride({ provider, modelId });
      // Switching mid-run only takes effect next turn (the in-flight request
      // still uses the old model). Surface this so the user isn't confused by
      // the model name updating immediately. Switching back to the model the
      // current run is using cancels the pending switch instead.
      if (agentRunning) {
        const runModel = agentRunModelRef.current;
        if (runModel && runModel.provider === provider && runModel.modelId === modelId) {
          setModelSwitchPending(null);
        } else {
          setModelSwitchPending({ provider, modelId });
        }
      }
      modelSwitchPendingRef.current = false;
      if (midRun) {
        // [fork] the override stays set (the fork's pending-switch badge reads
        // it); the live-state sync below only refreshes the run's live model.
        await syncLiveState();
      } else {
        // Pi persists model_change synchronously. Reload the canonical session so
        // the model, thinking level, and active leaf all advance together.
        await loadSession(sid);
      }
    } catch (e) {
      console.error("Failed to set model:", e);
      modelSwitchPendingRef.current = false;
      setCurrentModelOverride(previousOverride);
      addNotice({
        type: "error",
        message: `Failed to switch model: ${e instanceof Error ? e.message : String(e)}`,
      });
      // A failed response can still follow a server-side write (for example, a
      // dropped connection), so let the server settle the displayed model.
      if (midRun) await syncLiveState();
      else await loadSession(sid, false, true);
    } finally {
      modelSwitchPendingRef.current = false;
      modelPicksRef.current += 1;
      setModelSwitching(false);
    }
  }, [addNotice, agentRunning, currentModelOverride, deferControlCommand, isNew, loadSession, onLiveModelChange, syncLiveModel]);

  /** /api/models response → component state (cache replay and network results share the same mapping). */
  const applyModelsResponse = useCallback((d: ModelsResponse) => {
    setModelNames(d.models);
    setModelError(d.modelError ?? null);
    setModelScopeWarnings(d.modelScopeWarnings ?? []);
    setIsModelScopeActive(Boolean(d.isScoped));
    // The maps below replace the ones loadAllModels merged into: load that list again.
    setAllModelList(null);
    const allLoadWasInFlight = allModelsLoadRef.current !== null;
    allModelsLoadRef.current = null;
    // Its answer is stale now and would be dropped, leaving the all scope on "Loading
    // models…": ask again once this response has been applied.
    if (allLoadWasInFlight) queueMicrotask(() => loadAllModelsRef.current());
    setModelThinkingLevels(d.thinkingLevels ?? {});
    setModelThinkingLevelMaps(d.thinkingLevelMaps ?? {});
    const nextModelList = d.modelList ?? [];
    setModelList(nextModelList);
    setModelsListed(true);
    const displayDefaultModel = d.defaultModel
      ? nextModelList.find((m) => m.id === d.defaultModel?.modelId && m.provider === d.defaultModel?.provider)
      : undefined;
    setNewSessionDefaultModel(displayDefaultModel
      ? { provider: displayDefaultModel.provider, modelId: displayDefaultModel.id }
      : null);
    thinkingLevelPinsRef.current = d.thinkingLevelPins ?? {};
    defaultThinkingLevelRef.current = asConcreteThinkingLevel(d.defaultThinkingLevel);
    setSavedDefaultThinkingLevel(asConcreteThinkingLevel(d.savedDefaultThinkingLevel));
    if (isNew && !sessionIdRef.current) {
      // A picked model this folder does not offer (one carried over from the
      // composer this one replaced, or since scoped out) goes back to automatic.
      // An empty list offers nothing to compare with (a failed load answers
      // with one): the pick stays. An active scope does not wipe out an
      // intentionally selected unscoped model.
      const picked = newSessionModelOverrideRef.current;
      const kept = picked && (nextModelList.length === 0
        || Boolean(d.isScoped)
        || nextModelList.some((m) => m.provider === picked.provider && m.id === picked.modelId));
      if (picked && !kept) {
        newSessionModelOverrideRef.current = null;
        setNewSessionModel(null);
      }
      // The first listed model is not necessarily the runtime's automatic choice.
      // An `enabledModels` pattern may pin a thinking level (`anthropic/*:high`).
      // Like pi, apply it to the model a new session starts with.
      const startModel = kept ? picked : displayDefaultModel && { provider: displayDefaultModel.provider, modelId: displayDefaultModel.id };
      const pinned = startModel && d.thinkingLevelPins?.[`${startModel.provider}/${startModel.modelId}`];
      if (thinkingLevelOverrideRef.current === null) {
        setDefaultThinkingLevel(
          asConcreteThinkingLevel(pinned) ?? defaultThinkingLevelRef.current,
        );
      }
    }
  }, [isNew, sessionIdRef, setDefaultThinkingLevel]);

  const loadModels = useCallback(async (signal?: AbortSignal) => {
    // ── New-session page + backend selected: the model catalog comes from the provider's static listModels
    //    (available without a session).
    //    - models: non-empty array → show it (the backend owns the model universe from here on).
    //    - models: empty array → the provider answered but has nothing usable (CLI missing / not logged
    //      in / its background probe has not landed yet): keep a replayed cached catalog when there is
    //      one, otherwise show an empty picker with a hint instead of silently falling back to the pi
    //      list — the composer would otherwise advertise pi models that the chosen backend will never use.
    //    - models: null (no static catalog — the pi-family backends share pi's model universe) or network
    //      failure (with no cached replay) → fall back to the local list. (Forced refresh uses
    //      refreshModels' separate path: the route's &refresh=1; not coupled to this function.)
    //    A cached catalog (localStorage, slotted by provider type) is replayed synchronously first
    //    (stale-while-revalidate): the picker renders on first paint; the network result overwrites
    //    it on arrival and a non-empty answer rewrites the cache.
    const applyBackendCatalog = (raw: Array<{ id: string; provider: string; label?: string; hint?: string; note?: string; disabled?: boolean; badge?: { en: string; zh: string }; contextWindow?: number }>) => {
      const list = raw.map((m) => ({ id: m.id, name: m.label ?? m.id, provider: m.provider, ...(m.hint ? { hint: m.hint } : {}), ...(m.note ? { note: m.note } : {}), ...(m.disabled ? { disabled: true } : {}), ...(m.badge ? { badge: m.badge } : {}), ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}) }));
      setModelList(list);
      setModelNames(Object.fromEntries(list.map((m) => [m.id, m.name])));
      setModelError(null);
      setModelScopeWarnings([]);
      setModelsListed(true);
      setNewSessionDefaultModel(list[0] ? { provider: list[0].provider, modelId: list[0].id } : null);
    };
    if (isNew && newSessionBackend && !sessionIdRef.current) {
      // Show-first (stale-while-revalidate, 2026-11-30): replay the per-backend localStorage
      // catalog synchronously so the picker renders on first paint instead of "loading" —
      // the round trip measures 0.6~5.8s over the public internet and the server may also
      // still be running its background availability probe. The network result below
      // overwrites the replay on arrival.
      const cachedBackendModels = readBackendModels(newSessionBackend);
      if (cachedBackendModels.length > 0) {
        applyBackendCatalog(cachedBackendModels);
      }
      try {
        const res = await fetch(
          apiUrl(`/api/session-backends?provider=${encodeURIComponent(newSessionBackend)}`),
          signal ? { signal } : undefined,
        );
        const d = await res.json() as { models?: Array<{ id: string; provider: string; label?: string; hint?: string; note?: string; disabled?: boolean; badge?: { en: string; zh: string }; contextWindow?: number }> | null; refreshable?: boolean };
        setModelsRefreshable(Boolean(d.refreshable));
        if (Array.isArray(d.models)) {
          if (d.models.length > 0) {
            applyBackendCatalog(d.models);
            writeBackendModels(newSessionBackend, d.models);
            return;
          }
          // Provider answered with an empty catalog: not a pi-model situation — but a replayed
          // cache keeps showing while the server's background probe may still land (an empty
          // answer usually means "probe has not finished yet", not "no models"); show the empty
          // state only when nothing was replayed.
          if (cachedBackendModels.length === 0) {
            setModelList([]);
            setModelNames({});
            setModelError("No models available for this backend — check that its CLI is installed and logged in.");
            setModelScopeWarnings([]);
            setModelsListed(true);
            setNewSessionDefaultModel(null);
          }
          return;
        }
        // models:null (no static catalog) → fall through to the local list below.
      } catch {
        // Network failure: a replayed cache keeps showing (falling through to the pi list
        // would advertise models the chosen backend will never use); without one, fall back
        // to the local list as before.
        if (cachedBackendModels.length > 0) return;
      }
    }
    // ── Backend sessions (attach/spawn/extension): the model list comes from the list_models capability, not the
    //    local /api/models. Switching reuses the existing set_model command (adapter mapping).
    //    pi-family sessions (no agent tag, or the "pi" spawn badge) share the HOST model universe: asking a
    //    cold session for list_models would spawn its agent process just to fill the picker. They use
    //    /api/models like native in-process sessions (scoped list + the picker's "all" switch).
    const backendCatalog = Boolean(session?.agent) && String(session?.agent ?? "").toLowerCase() !== "pi";
    if (!isNew && backendCatalog && sessionIdRef.current) {
      try {
        const d = await sendAgentCommand<{ models?: Array<{ id: string; provider: string; label?: string; hint?: string; note?: string; disabled?: boolean; badge?: { en: string; zh: string }; contextWindow?: number }> }>(
          sessionIdRef.current,
          { type: "list_models" },
        );
        const list = (d.models ?? []).map((m) => ({ id: m.id, name: m.label ?? m.id, provider: m.provider, ...(m.hint ? { hint: m.hint } : {}), ...(m.note ? { note: m.note } : {}), ...(m.disabled ? { disabled: true } : {}), ...(m.badge ? { badge: m.badge } : {}), ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}) }));
        setModelList(list);
        setModelNames(Object.fromEntries(list.map((m) => [m.id, m.name])));
        setModelError(null);
        setModelScopeWarnings([]);
        setModelsListed(true);
        return;
      } catch {
        // Backend does not support listModels → fall back to the local list (usually empty too, so the picker disables naturally)
      }
    }
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    // Replay the local cache first (stale-while-revalidate): on slow networks / cold starts, issuing and receiving
    // the request is often dragged out over seconds by the main thread and the network round trip; model names and
    // the default model should not wait for the network before showing. The network result overwrites on arrival;
    // on failure the cache stays visible (no more blank state).
    const cachedModels = readCachedModels<ModelsResponse>(modelCwd);
    if (cachedModels) applyModelsResponse(cachedModels);
    let d: ModelsResponse;
    try {
      // Coalesce load windows: concurrent/same-second duplicate mounts for the same cwd (StrictMode double
      // effects, session window remounts) share one POST; a caller's own abort only affects that caller's result
      // and does not tear down the shared request (the trigger's unmount must not fail another caller still
      // waiting for the model list).
      d = await fetchModelsShared(modelCwd);
      signal?.throwIfAborted();
    } catch (e) {
      if (!signal?.aborted && !(e instanceof DOMException && e.name === "AbortError")) {
        // A moved or deleted project folder is not a model problem (#1422).
        const missingCwd = (e as { missingCwd?: string | null }).missingCwd ?? null;
        setModelsMissingCwd(missingCwd);
        setModelError(missingCwd ? null : e instanceof Error ? e.message : String(e));
      }
      throw e;
    }
    // #1891 (upstream 0.21.0): the asked folder is gone and the list came from the repo its
    // worktree branched from — the route says so in the body; surface it instead of clearing.
    setModelsMissingCwd(typeof d.missingCwd === "string" && d.missingCwd ? d.missingCwd : null);
    applyModelsResponse(d);
    writeCachedModels(modelCwd, d);
  }, [applyModelsResponse, isNew, newSessionBackend, newSessionCwd, session?.agent, session?.cwd, sessionIdRef]);

  /**
   * Manually refresh the model catalog (new-session page + a selected backend
   * that supports refresh): the route's ?refresh=1 makes the provider's
   * refreshModels do a forced real probe. A 5s cooldown coalesces rapid
   * clicks; only the catalog is replaced and no local fallback is written
   * (refresh semantics); failures surface via notice and leave the current
   * list untouched.
   */
  const refreshModels = useCallback(async () => {
    if (!isNew || sessionIdRef.current || !newSessionBackend || modelsRefreshing) return;
    const now = Date.now();
    if (now - modelsRefreshAtRef.current < 5000) return;
    modelsRefreshAtRef.current = now;
    setModelsRefreshing(true);
    try {
      const res = await fetch(apiUrl(`/api/session-backends?provider=${encodeURIComponent(newSessionBackend)}&refresh=1`));
      const d = await res.json() as {
        models?: Array<{ id: string; provider: string; label?: string; contextWindow?: number }> | null;
        refreshable?: boolean;
        error?: string;
      };
      if (!res.ok || !d.models || d.models.length === 0) {
        throw new Error(d.error || `HTTP ${res.status}`);
      }
      const list = d.models.map((m) => ({ id: m.id, name: m.label ?? m.id, provider: m.provider, ...(typeof m.contextWindow === "number" ? { contextWindow: m.contextWindow } : {}) }));
      setModelList(list);
      setModelNames(Object.fromEntries(list.map((m) => [m.id, m.name])));
      setModelsRefreshable(Boolean(d.refreshable));
      setModelError(null);
      setModelScopeWarnings([]);
      setModelsListed(true);
      setNewSessionDefaultModel({ provider: list[0].provider, modelId: list[0].id });
      // Authoritative answer (forced probe) → refresh the stale-while-revalidate cache too.
      writeBackendModels(newSessionBackend, d.models);
    } catch (e) {
      addNotice({ type: "error", message: translate("session.modelRefreshFailed", { error: e instanceof Error ? e.message : String(e) }) });
    } finally {
      setModelsRefreshing(false);
    }
  }, [addNotice, isNew, modelsRefreshing, newSessionBackend, sessionIdRef, translate]);

  // pi's /model "all" scope: names and reasoning levels of models outside
  // `enabledModels` join the maps, so a picked unscoped model shows them too.
  // The ref lets an applied scoped response restart a load that raced it (see
  // applyModelsResponse), without depending on that effect's conditions re-running.
  const loadAllModelsRef = useRef<() => void>(() => {});
  const loadAllModels = useCallback(() => {
    if (allModelsLoadRef.current) return;
    const load = {};
    allModelsLoadRef.current = load;
    const modelCwd = newSessionCwd ?? session?.cwd ?? "";
    // cwd travels in the JSON body (never in the URL): query strings land in access logs.
    fetch(apiUrl("/api/models"), {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ scope: "all", ...(modelCwd ? { cwd: modelCwd } : {}) }),
    })
      .then(async (res) => {
        if (!res.ok) throw new Error(`Failed to load models (HTTP ${res.status})`);
        const d = await res.json() as ModelsResponse;
        if (allModelsLoadRef.current !== load) return;
        setModelNames((prev) => ({ ...d.models, ...prev }));
        setModelThinkingLevels((prev) => ({ ...d.thinkingLevels, ...prev }));
        setModelThinkingLevelMaps((prev) => ({ ...d.thinkingLevelMaps, ...prev }));
        setAllModelList(d.modelList ?? []);
      })
      .catch((e) => {
        if (allModelsLoadRef.current !== load) return;
        allModelsLoadRef.current = null;
        addNotice({ type: "error", message: e instanceof Error ? e.message : String(e) });
      });
  }, [addNotice, newSessionCwd, session?.cwd]);
  loadAllModelsRef.current = loadAllModels;

  useEffect(() => {
    if (!isModelScopeActive || !displayModel || allModelList) return;
    if (modelList.some((m) => m.provider === displayModel.provider && m.id === displayModel.modelId)) return;
    loadAllModels();
  }, [allModelList, displayModel, isModelScopeActive, loadAllModels, modelList]);

  // Picking a model or reasoning level is session-scoped, as in the TUI. The
  // selectors' star is the explicit Ctrl+S equivalent: it saves the global
  // default new sessions start with and also selects it for this chat.
  const saveDefaultPreferences = useCallback(async (
    edit: { provider: string; modelId: string } | { thinkingLevel: ConcreteThinkingLevel },
  ) => {
    const cwd = newSessionCwd ?? session?.cwd;
    const res = await fetch(apiUrl("/api/models/default"), {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...(cwd ? { cwd } : {}), ...edit }),
    });
    if (res.ok) return;
    let detail = "";
    try {
      const body: unknown = await res.json();
      if (body && typeof body === "object" && "error" in body && typeof body.error === "string") detail = body.error;
    } catch {
      // Non-JSON error responses fall back to the HTTP status.
    }
    throw new Error(detail || `HTTP ${res.status}`);
  }, [newSessionCwd, session?.cwd]);

  const reloadModelsQuietly = useCallback(() => {
    // The star already updated the marker; a failed refresh keeps the old list.
    loadModels().catch(() => {});
  }, [loadModels]);

  const handleSetDefaultModel = useCallback(async (provider: string, modelId: string) => {
    try {
      await saveDefaultPreferences({ provider, modelId });
    } catch (e) {
      addNotice({ type: "error", message: `Failed to save default model: ${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    addNotice({ type: "success", message: `Default model: ${provider}/${modelId}` });
    setNewSessionDefaultModel({ provider, modelId });
    // The star is Ctrl+S plus a pick: apply it to this chat too, unconditionally. Guarding on
    // the shown model skipped the switch whenever that value was stale (a session started
    // behind the composer still showed the default), and a redundant set_model is a no-op
    // in the wrapper (reselecting the unchanged model writes nothing).
    await handleModelChange(provider, modelId);
    reloadModelsQuietly();
  }, [addNotice, handleModelChange, reloadModelsQuietly, saveDefaultPreferences]);

  const handleThinkingLevelChange = useCallback(async (level: ThinkingLevelOption) => {
    if (level === "auto") {
      thinkingLevelOverrideRef.current = null;
      setNewSessionThinkingLevel(null);
      setCurrentThinkingOverride(null);
      if (!isNew) return;
      // A session already started behind the composer still runs the earlier pick: it gets the
      // automatic level the composer now shows, as a start without a pick would (#1986).
      const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
      const automatic = newSessionDefaultThinkingLevelRef.current;
      if (!sid || !automatic || !sessionHookMountedRef.current || sessionIdRef.current !== sid
        || thinkingLevelOverrideRef.current !== null) return;
      if (deferControlCommand(sid, { type: "set_thinking_level", level: automatic })) return;
      await sendAgentCommand(sid, { type: "set_thinking_level", level: automatic })
        .catch((e) => console.error("Failed to set thinking level:", e));
      return;
    }
    if (isNew) {
      thinkingLevelOverrideRef.current = level;
      setNewSessionThinkingLevel(level);
    } else {
      setCurrentThinkingOverride(level);
      modelPicksRef.current += 1;
    }
    const sid = sessionIdRef.current ?? await ensuringNewSessionRef.current;
    if (!sid) return;
    // Dormant session: keep the pick in the composer and apply it on the next real start.
    if (deferControlCommand(sid, { type: "set_thinking_level", level })) return;
    try {
      await sendAgentCommand(sid, { type: "set_thinking_level", level });
      modelPicksRef.current += 1;
      if (sessionHookMountedRef.current && sessionIdRef.current === sid) {
        setLiveThinkingLevel(level);
        setCurrentThinkingOverride(null);
      }
    } catch (e) {
      console.error("Failed to set thinking level:", e);
      setCurrentThinkingOverride(null);
    }
  }, [deferControlCommand, ensuringNewSessionRef, isNew, sessionHookMountedRef, sessionIdRef]);

  const handleSetDefaultThinkingLevel = useCallback(async (level: ConcreteThinkingLevel) => {
    try {
      await saveDefaultPreferences({ thinkingLevel: level });
    } catch (e) {
      addNotice({ type: "error", message: `Failed to save default reasoning level: ${e instanceof Error ? e.message : String(e)}` });
      return;
    }
    addNotice({ type: "success", message: `Default reasoning level: ${level}` });
    setSavedDefaultThinkingLevel(level);
    if (displayThinkingLevel !== level) await handleThinkingLevelChange(level);
    reloadModelsQuietly();
  }, [addNotice, displayThinkingLevel, handleThinkingLevelChange, reloadModelsQuietly, saveDefaultPreferences]);

  // Load the model list with bounded retries; loadModels exposes each failure.
  useEffect(() => {
    const controller = new AbortController();
    (async () => {
      for (let attempt = 0; ; attempt++) {
        try {
          await loadModels(controller.signal);
          return;
        } catch (e) {
          if (controller.signal.aborted) return;
          if (e instanceof DOMException && e.name === "AbortError") return;
          if (attempt >= MODELS_RETRY_DELAYS_MS.length) return;
          await delay(MODELS_RETRY_DELAYS_MS[attempt]);
          if (controller.signal.aborted) return;
        }
      }
    })();
    return () => controller.abort();
  }, [loadModels, modelsRefreshKey]);

  // Record the model the current run started with, then clear the "applies
  // next turn" hint once the agent finishes the run.
  useEffect(() => {
    if (agentRunning) {
      if (currentModel) {
        agentRunModelRef.current = { provider: currentModel.provider, modelId: currentModel.modelId };
      }
    } else {
      agentRunModelRef.current = null;
      setModelSwitchPending(null);
    }
    // Intentionally only reacts to agentRunning: currentModel may change mid-run
    // when the user switches, which must NOT overwrite the run's start model.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [agentRunning]);

  return {
    modelNames, modelList, modelsListed, modelError, modelsMissingCwd, modelScopeWarnings, isModelScopeActive, allModelList,
    modelThinkingLevels, modelThinkingLevelMaps, newSessionModel, newSessionThinkingLevel,
    newSessionDefaultModel, savedDefaultThinkingLevel, currentModel, displayModel, displayThinkingLevel, modelSwitching,
    modelSwitchPending, modelsRefreshing, modelsRefreshable, refreshModels,
    newSessionModelOverrideRef, thinkingLevelOverrideRef, modelPicksRef,
    setPendingModel, syncLiveModel, noteModelSelect, noteModelApplied, applySessionRead, applyNewSessionStartState,
    loadModels, loadAllModels, handleModelChange, handleSetDefaultModel, handleThinkingLevelChange, handleSetDefaultThinkingLevel,
  };
}
