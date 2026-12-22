/** Shapes shared with the host `pi-web.newSessionDraft` service (lib/new-session-draft.ts). */

export interface DraftImage {
  data: string;
  mimeType: string;
}

export interface DraftChoices {
  model: { provider: string; modelId: string } | null;
  thinkingLevel: string | null;
}

export interface DraftSnapshot {
  key: string;
  cwd: string;
  text: string;
  images: DraftImage[];
  choices: DraftChoices | null;
  backend: string | null;
  toolPreset: string | null;
  /** Mirrors the host draft snapshot's permission mode (optional: older hosts omit it). */
  permissionMode?: string | null;
  rev: number;
  updatedAt: number;
}

/** Opaque delayed-send value from the host control (`{ at, repeat, … }`). */
export interface DelayedValue {
  at: number;
  repeat?: unknown;
}

export interface DraftPatch {
  text?: string;
  images?: DraftImage[];
  rev?: number;
}

/** Live options of the chat on screen (host chat-options store). */
export interface ChatOptions {
  model: { provider: string; modelId: string; label: string } | null;
  thinkingLevel: string | null;
  permissionMode: string | null;
  backend: string | null;
  agentLabel: string | null;
  toolPreset: string | null;
}

export interface HostDraftService {
  get(): DraftSnapshot | null;
  write(patch: DraftPatch): boolean;
  add(payload: { text?: string; images?: DraftImage[]; cwd?: string }): boolean;
  openAt(cwd: string, opts?: { create?: boolean }): boolean;
  getOptions(): ChatOptions;
  subscribeOptions(cb: () => void): () => void;
  clear(): void;
  subscribe(cb: (snapshot: DraftSnapshot | null) => void): () => void;
  openFullPage(): void;
  sendAndSwitch(): void;
  sendInBackground(options?: { delayed?: DelayedValue | null }): Promise<{ ok: boolean; sessionId?: string; scheduledAt?: number; error?: string }>;
  capabilities(): { openFullPage: boolean; sendAndSwitch: boolean; sendInBackground: boolean };
}

/** This extension's own service, consumed by e.g. aiti-msg-smart. */
export interface SessionDraftService {
  add(payload: { text?: string; images?: DraftImage[]; cwd?: string; source?: string }): boolean;
  open(): void;
  /** Open the pad for a cwd (start an empty draft when none exists); false = fall back. */
  openFor(cwd?: string | null): boolean;
  getState(): { snapshot: DraftSnapshot | null; minimized: boolean };
  subscribe(cb: () => void): () => void;
}
