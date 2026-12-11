import { apiUrl } from "./base-path.ts";

/**
 * The live agent behind a session, as the hosting route describes it
 * (`GET /api/sessions/[id]/hosting`, the same snapshot aiti-agent-badge shows).
 * The stall dialog reads it when it opens — once, no polling — so it can name the
 * agent and its process instead of only the tool that went quiet.
 */

export interface StallHostingInfo {
  agent: string;
  /** Localized display name (a string or an `{ en, zh }` record). */
  agentLabel?: unknown;
  agentKind?: "pi" | "external";
  providerLabel?: string;
  /** in-process / subprocess / subprocess-detached / external / tui-bridge. */
  mode?: string | null;
  alive?: boolean;
  running?: boolean;
  pid?: number;
  wrapperPid?: number;
  cwd?: string;
  nativeSessionId?: string;
}

/** A backend label that is a plain string or a per-language record. */
export function localizedLabel(value: unknown, locale: string): string | undefined {
  if (typeof value === "string") return value.trim() || undefined;
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  for (const key of [locale, locale.split("-")[0] ?? "", "en", "zh"]) {
    const text = record[key];
    if (typeof text === "string" && text.trim()) return text;
  }
  return undefined;
}

/** The session's hosting snapshot, or null when the route refuses (external/TUI sessions still answer). */
export async function fetchHostingInfo(sessionId: string, signal?: AbortSignal): Promise<StallHostingInfo | null> {
  if (!sessionId) return null;
  try {
    const response = await fetch(apiUrl(`/api/sessions/${encodeURIComponent(sessionId)}/hosting`), {
      cache: "no-store",
      signal,
    });
    if (!response.ok) return null;
    const body = (await response.json()) as Record<string, unknown> | null;
    if (!body || body.ok !== true) return null;
    return {
      agent: typeof body.agent === "string" ? body.agent : "pi",
      ...(body.agentLabel !== undefined ? { agentLabel: body.agentLabel } : {}),
      ...(body.agentKind === "pi" || body.agentKind === "external" ? { agentKind: body.agentKind } : {}),
      ...(typeof body.providerLabel === "string" ? { providerLabel: body.providerLabel } : {}),
      ...(body.mode === null || typeof body.mode === "string" ? { mode: body.mode as string | null } : {}),
      ...(typeof body.alive === "boolean" ? { alive: body.alive } : {}),
      ...(typeof body.running === "boolean" ? { running: body.running } : {}),
      ...(typeof body.pid === "number" ? { pid: body.pid } : {}),
      ...(typeof body.wrapperPid === "number" ? { wrapperPid: body.wrapperPid } : {}),
      ...(typeof body.cwd === "string" ? { cwd: body.cwd } : {}),
      ...(typeof body.nativeSessionId === "string" ? { nativeSessionId: body.nativeSessionId } : {}),
    };
  } catch {
    // Aborted (dialog closed) or the instance is restarting: the dialog stays usable without it.
    return null;
  }
}