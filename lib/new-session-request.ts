/**
 * The request fields shared by every way a new session is created:
 * the visible fresh composer (useAgentSession.ensureNewSession) and the
 * background send from the draft pad. One builder keeps the two from drifting
 * (a field added for the composer must not be silently missing in the
 * background path).
 */

import { getToolNamesForPreset, type ToolPreset } from "./tool-presets.ts";

export interface NewSessionRequestOptions {
  cwd: string;
  /** Extension contributions from the preparer pipeline (cwd/type are reserved). */
  request?: Record<string, unknown> | null;
  toolPreset?: ToolPreset | null;
  backend?: string | null;
  detach?: boolean;
  model?: { provider: string; modelId: string } | null;
  thinkingLevel?: string | null;
}

/** Common fields for POST /api/agent/new; the caller adds `type` (+ message/images). */
export function buildNewSessionRequest(options: NewSessionRequestOptions): Record<string, unknown> {
  const toolNames = getToolNamesForPreset(options.toolPreset ?? "configured");
  return {
    cwd: options.cwd,
    ...(options.request ?? {}),
    ...(toolNames !== undefined ? { toolNames } : {}),
    ...(options.backend ? { providerType: options.backend } : {}),
    ...(options.backend && options.detach !== undefined ? { detach: options.detach } : {}),
    ...(options.model ? { provider: options.model.provider, modelId: options.model.modelId } : {}),
    ...(options.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
  };
}
