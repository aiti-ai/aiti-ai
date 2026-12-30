import { NextResponse } from "next/server";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { existsSync } from "fs";
import { randomUUID } from "crypto";
import { allowFileRoot } from "@/lib/file-access";
import { invalidateSessionListCache } from "@/lib/session-reader";
import { startRpcSession } from "@/lib/rpc-manager";
import { createSessionHandle, getProvider } from "@/lib/session";
import { setSessionDisplay } from "@/lib/session-display";
import { resolveSessionDisplaySelection, type SessionDisplaySelection } from "@/lib/session-display-request";
import { setSessionBrowserValue, setSessionHeadedValue } from "@/lib/session-browser";
import { resolveSessionBrowserSelection, type SessionBrowserSelection } from "@/lib/session-browser-request";
import { cwdMissingBody } from "@/lib/missing-cwd";
import { isThinkingLevel } from "@/lib/thinking-levels";
import { errorMessage, httpErrorStatus, refusal } from "@/lib/errors";

function parseThinkingLevel(value: unknown): ThinkingLevel | undefined {
  if (value === undefined) return undefined;
  if (isThinkingLevel(value)) return value;
  throw refusal(`Invalid thinking level: ${String(value)}`, 400);
}
// POST /api/agent/new  body: { cwd: string; type: string; message?: string;
//                              providerType?: string; socketPath?: string; ... }
// Spawns a brand-new session. Default (no providerType) = local pi session via
// startRpcSession — unchanged legacy behavior. With providerType != "local",
// the session is created through the named SessionProvider (attach/spawn/
// extension backends) and served to the same chat flow via the handle adapter.
export async function POST(req: Request) {
  let commandType: string | undefined;
  let promptAccepted = false;
  try {
    const body = await req.json().catch(() => {
      throw refusal("Request body must be JSON", 400);
    }) as {
      cwd?: string;
      providerType?: string;
      socketPath?: string;
      profile?: string;
      /** Per-session display for the session this request creates: "default" | "sys" | N. */
      sessionDisplay?: unknown;
      /** Per-session browser for the session this request creates: "default" | token. */
      sessionBrowser?: unknown;
      /** Per-session headed-window override for the session this request creates: true | false | null. */
      sessionHeaded?: unknown;
      /** Per-session detach preference for non-local backends (undefined = provider default). */
      detach?: boolean;
      [key: string]: unknown;
    };
    const { cwd, providerType, socketPath, profile, sessionDisplay, sessionBrowser, sessionHeaded, ...command } = body;
    commandType = typeof command.type === "string" ? command.type : undefined;

    if (!cwd || typeof cwd !== "string") {
      return NextResponse.json({
        error: "cwd is required",
        ...(commandType === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 400 });
    }
    if (!existsSync(cwd)) {
      return NextResponse.json({
        ...cwdMissingBody(cwd),
        ...(commandType === "prompt"
          ? { code: "prompt_rejected", accepted: false }
          : {}),
      }, { status: 400 });
    }

    // A display picked before the session exists (new-session composer picker):
    // resolve it once here so both the local runtime and the subprocess backends
    // start on the same screen, and persist the binding for later restarts.
    let displaySelection: SessionDisplaySelection | undefined;
    if (sessionDisplay !== undefined) {
      const resolved = await resolveSessionDisplaySelection(sessionDisplay);
      if (!resolved.ok) return NextResponse.json(resolved.body, { status: resolved.status });
      displaySelection = resolved.selection;
    }
    let headedStaged: boolean | null | undefined;
    if (sessionHeaded !== undefined) {
      if (sessionHeaded === null || sessionHeaded === "default") headedStaged = null;
      else if (typeof sessionHeaded === "boolean") headedStaged = sessionHeaded;
      else if (sessionHeaded === "true") headedStaged = true;
      else if (sessionHeaded === "false") headedStaged = false;
      else return NextResponse.json({ ok: false, code: "invalid_headed", error: "sessionHeaded must be true, false or null" }, { status: 400 });
    }
    let browserSelection: SessionBrowserSelection | undefined;
    if (sessionBrowser !== undefined || headedStaged !== undefined) {
      const browserValue = sessionBrowser === undefined ? "default" : sessionBrowser;
      const resolved = resolveSessionBrowserSelection(browserValue, getAgentDir(), { headed: headedStaged });
      if (!resolved.ok) return NextResponse.json(resolved.body, { status: resolved.status });
      browserSelection = resolved.selection;
    }

    // ── Non-local backend path ──────────────────────────────────────────────
    if (providerType && providerType !== "local") {
      const provider = getProvider(providerType);
      if (!provider) {
        return NextResponse.json({ error: `Unknown session provider "${providerType}"` }, { status: 400 });
      }
      try {
        // cc-switch semantics: the model is applied at creation time (spawn args / initial state)
        const reqModel = typeof command.provider === "string" && typeof command.modelId === "string"
          ? { provider: command.provider, id: command.modelId }
          : undefined;
        const handle = await createSessionHandle({
          providerType,
          cwd,
          ...(socketPath ? { socketPath } : {}),
          ...(reqModel ? { model: reqModel } : {}),
          ...(profile ? { profile } : {}),
          ...(typeof body.detach === "boolean" ? { detach: body.detach } : {}),
          // Merged after the display-mode snapshot: the explicit picker choice wins
          // for this session's very first spawn (pi-handle → agentSpawnEnv).
          ...(displaySelection || browserSelection
            ? { sessionEnv: { ...(displaySelection?.env ?? {}), ...(browserSelection?.env ?? {}) } }
            : {}),
        });
        if (displaySelection) {
          await setSessionDisplay(getAgentDir(), handle.id, displaySelection.display, displaySelection.env);
        }
        if (browserSelection && browserSelection.browser !== "default") {
          await setSessionBrowserValue(getAgentDir(), handle.id, browserSelection.browser);
        }
        if (browserSelection && typeof browserSelection.headed === "boolean") {
          await setSessionHeadedValue(getAgentDir(), handle.id, browserSelection.headed);
        }
        // ensure_session only provisions; prompt flows through /api/agent/[id]
        // (handle adapter) exactly like local sessions.
        return NextResponse.json({
          success: true,
          sessionId: handle.id,
          data: null,
          model: handle.getModel() ?? null,
          thinkingLevel: undefined,
          backend: providerType,
        });
      } catch (error) {
        return NextResponse.json(
          { error: error instanceof Error ? error.message : String(error) },
          { status: 500 },
        );
      }
    }

    // Use a one-time key so startRpcSession's lock doesn't conflict with real session ids
    const { provider, modelId, toolNames, thinkingLevel, enableExtTools, ...promptCommand } = command as { provider?: string; modelId?: string; toolNames?: string[]; thinkingLevel?: unknown; enableExtTools?: string[]; [key: string]: unknown };
    if ((provider && !modelId) || (!provider && modelId)) {
      throw refusal("provider and modelId must be provided together", 400);
    }
    const explicitThinkingLevel = parseThinkingLevel(thinkingLevel);

    // Must be unique per request: startRpcSession coalesces concurrent callers
    // that share a key onto one session. Date.now() (ms resolution) collides for
    // requests in the same millisecond, merging two new sessions into one.
    const tempKey = `__new__${randomUUID()}`;
    const { session, realSessionId } = await startRpcSession(tempKey, "", cwd, {
      ...(toolNames ? { toolNames } : {}),
      ...(provider && modelId ? { initialModel: { provider, modelId } } : {}),
      ...(explicitThinkingLevel ? { thinkingLevel: explicitThinkingLevel } : {}),
      ...(enableExtTools?.length ? { enableExtTools } : {}),
    });
    // The in-process bash tool reads this binding per command, so it applies to
    // the first command of the new session (no spawn-time copy to race).
    if (displaySelection) {
      await setSessionDisplay(getAgentDir(), realSessionId, displaySelection.display, displaySelection.env);
    }
    if (browserSelection && browserSelection.browser !== "default") {
      await setSessionBrowserValue(getAgentDir(), realSessionId, browserSelection.browser);
    }
    if (browserSelection && typeof browserSelection.headed === "boolean") {
      await setSessionHeadedValue(getAgentDir(), realSessionId, browserSelection.headed);
    }

    // Keep the files-route allowed-roots cache (see app/api/files/[...path]/route.ts)
    // in sync so the new cwd is immediately readable via /api/files. Without this,
    // a file request under a brand-new cwd would 403 for up to the cache TTL.
    allowFileRoot(cwd);
    invalidateSessionListCache();

    // Answers before session_start has finished when it waits on an extension dialog (#1678):
    // the page opens the event stream that shows the dialog only once this reply names the id.
    const state = await session.send({ type: "get_state" }) as {
      model?: { id: string; provider: string };
      thinkingLevel?: string;
    };

    if (promptCommand.type === "ensure_session") {
      return NextResponse.json({
        success: true,
        sessionId: realSessionId,
        data: null,
        model: state.model
          ? { provider: state.model.provider, modelId: state.model.id }
          : null,
        thinkingLevel: state.thinkingLevel,
      });
    }

    const result = await session.send(promptCommand);
    promptAccepted = promptCommand.type === "prompt";

    return NextResponse.json({
      success: true,
      sessionId: realSessionId,
      data: result,
      model: state.model
        ? { provider: state.model.provider, modelId: state.model.id }
        : null,
      thinkingLevel: state.thinkingLevel,
    });
  } catch (error) {
    return NextResponse.json({
      error: errorMessage(error),
      ...(commandType === "prompt" && !promptAccepted
        ? { code: "prompt_rejected", accepted: false }
        : {}),
    }, { status: httpErrorStatus(error) });
  }
}
