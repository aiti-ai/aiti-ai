/**
 * Shared new-session draft option resolution (host + draft-pad extension).
 *
 * The parked new-session draft keeps the fresh composer's picks (model, reasoning,
 * backend, tool preset, permission, detach). The draft pad edits those picks, and
 * the host creates/sends the new session. Both sides must resolve the same
 * effective value from the same inputs: explicit picks win; when the draft has
 * not been edited yet, the live chat on screen fills the missing fields (the
 * long-standing inheritance behavior), and detach falls back to the saved
 * preference.
 *
 * Pure functions (no DOM/fs dependencies): the host imports them through the
 * @aiti-ai/ext-shared subpath and the extension client bundles them at build time.
 */

export const NEW_SESSION_DETACH_KEY = "pi-web:new-session-detach";

export interface NewSessionDraftChoiceInput {
  model: { provider: string; modelId: string } | null;
  thinkingLevel: string | null;
}

export interface NewSessionDraftOptionsInput {
  choices?: NewSessionDraftChoiceInput | null;
  backend?: string | null;
  toolPreset?: string | null;
  permissionMode?: string | null;
  detach?: boolean | null;
  /** True once the draft pad edited an option: the snapshot fields are authoritative. */
  optionsExplicit?: boolean;
}

export interface NewSessionChatOptionsInput {
  model?: { provider: string; modelId: string; label?: string } | null;
  thinkingLevel?: string | null;
  backend?: string | null;
  toolPreset?: string | null;
  permissionMode?: string | null;
}

export interface ResolvedNewSessionDraftOptions {
  model: { provider: string; modelId: string } | null;
  thinkingLevel: string | null;
  backend: string | null;
  toolPreset: string | null;
  permissionMode: string | null;
  detach: boolean;
}

export interface NewSessionDraftOptionDelta {
  workspace?: string;
  model?: { provider: string; modelId: string } | null;
  thinkingLevel?: string | null;
  backend?: string | null;
  toolPreset?: string | null;
  permissionMode?: string | null;
  detach?: boolean;
}

/** The persisted pick table written when any draft option is edited. */
export interface NewSessionDraftOptionsPatch {
  optionsExplicit: true;
  choices: NewSessionDraftChoiceInput;
  backend: string | null;
  toolPreset: string | null;
  permissionMode: string | null;
  detach: boolean;
}

export interface NewSessionWorkspaceOption {
  key: string;
  root: string;
}

export interface NewSessionWorkspaceSelectHostProps {
  options: NewSessionWorkspaceOption[];
  value: string | null;
  onChange: (cwd: string) => void;
}

export interface NewSessionDraftOptionsHostProps {
  cwd: string;
  model: { provider: string; modelId: string } | null;
  thinkingLevel: string | null;
  backend: string | null;
  toolPreset: string | null;
  permissionMode: string | null;
  detach: boolean;
  onPick: (delta: NewSessionDraftOptionDelta) => void;
}

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

function browserStorage(): StorageLike | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage ?? null;
  } catch {
    return null;
  }
}

/** Detach preference for new sessions (host page and draft pad share the key). */
export function readNewSessionDetachPreference(storage: StorageLike | null = browserStorage()): boolean {
  if (!storage) return true;
  try {
    return storage.getItem(NEW_SESSION_DETACH_KEY) !== "0";
  } catch {
    return true;
  }
}

export function writeNewSessionDetachPreference(next: boolean, storage: StorageLike | null = browserStorage()): void {
  if (!storage) return;
  try {
    storage.setItem(NEW_SESSION_DETACH_KEY, next ? "1" : "0");
  } catch {
    // storage unavailable: preference stays best-effort
  }
}

function normalizeThinkingLevel(value: string | null | undefined): string | null {
  if (!value || value === "auto") return null;
  return value;
}

/**
 * Effective options of the next new session for the parked draft.
 * Explicit draft snapshot fields win; otherwise the live chat fills the missing
 * values, and detach falls back to the saved preference.
 */
export function resolveNewSessionDraftOptions(
  draft: NewSessionDraftOptionsInput | null | undefined,
  live: NewSessionChatOptionsInput | null | undefined,
  detachPreference: boolean,
): ResolvedNewSessionDraftOptions {
  const explicit = Boolean(draft?.optionsExplicit);
  const draftModel = draft?.choices?.model ?? null;
  const draftThinking = normalizeThinkingLevel(draft?.choices?.thinkingLevel);
  const liveModel = live?.model
    ? { provider: live.model.provider, modelId: live.model.modelId }
    : null;
  const model = explicit ? draftModel : (draftModel ?? liveModel);
  const thinkingLevel = explicit
    ? draftThinking
    : (draftThinking ?? normalizeThinkingLevel(live?.thinkingLevel));
  const backend = explicit ? (draft?.backend ?? null) : (draft?.backend ?? live?.backend ?? null);
  const toolPreset = explicit ? (draft?.toolPreset ?? null) : (draft?.toolPreset ?? live?.toolPreset ?? null);
  const permissionMode = explicit
    ? (draft?.permissionMode ?? null)
    : (draft?.permissionMode ?? live?.permissionMode ?? null);
  const detach = typeof draft?.detach === "boolean" ? draft.detach : detachPreference;
  return { model, thinkingLevel, backend, toolPreset, permissionMode, detach };
}

/**
 * Turn one control edit into a complete explicit option table: the first edit
 * materializes every effective value so later live-chat changes cannot drift the
 * picks the user now owns.
 */
export function applyNewSessionDraftOptionDelta(
  draft: NewSessionDraftOptionsInput | null | undefined,
  live: NewSessionChatOptionsInput | null | undefined,
  detachPreference: boolean,
  delta: NewSessionDraftOptionDelta,
): NewSessionDraftOptionsPatch {
  const resolved = resolveNewSessionDraftOptions(draft, live, detachPreference);
  return {
    optionsExplicit: true,
    choices: {
      model: "model" in delta ? (delta.model ?? null) : resolved.model,
      thinkingLevel: "thinkingLevel" in delta
        ? normalizeThinkingLevel(delta.thinkingLevel)
        : resolved.thinkingLevel,
    },
    backend: "backend" in delta ? (delta.backend ?? null) : resolved.backend,
    toolPreset: "toolPreset" in delta ? (delta.toolPreset ?? null) : resolved.toolPreset,
    permissionMode: "permissionMode" in delta ? (delta.permissionMode ?? null) : resolved.permissionMode,
    detach: "detach" in delta ? Boolean(delta.detach) : resolved.detach,
  };
}
