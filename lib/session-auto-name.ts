/**
 * session-auto-name — the provider-owned auto-name path.
 *
 * Background (see aiti-pi-agent): sessions spawned by provider backends (e.g.
 * aiti-pi-agent's `pi --mode rpc` subprocess) are single-writer claimed via
 * `SessionProvider.ownsFile`, so the core must never open them in a local
 * runtime. The auto-name route's historical path (startRpcSession →
 * generateSessionTitle) therefore always failed for them with 409
 * "session bridged; auto-name skipped".
 *
 * This module names such sessions WITHOUT a runtime:
 *
 *   - transcript: live handle get_messages (normalized) or a file read
 *   - model: live handle getModel() or the file's last model_change entry;
 *     unknown/missing → invokeAI's default (cheapest non-reasoning model)
 *   - generation: a one-shot model call through lib/ai-invoke (invokeAI),
 *     independent of AgentSession — see generateSessionTitleFromTranscript
 *   - write: live handle → set_session_name RPC (the backend owns the file);
 *     cold file → appendSessionInfo on a mutable SessionManager
 *     (last-writer-wins, same precedent as PATCH rename)
 *
 * TUI-bridged sessions are handled by the route BEFORE this module (they keep
 * their 409 and the frontend's manual-rename downgrade).
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import {
  entryToUiMessage,
  getLatestModelChange,
  getSessionEntries,
  invalidateSessionListCache,
  invalidateSessionManagerCache,
  openSessionManager,
} from "./session-reader.ts";
import { resolveAnySession, resolveAttachBySessionId } from "./session/index.ts";
import { listProviders, type SessionProvider } from "./session/providers.ts";
import {
  buildTitleTranscript,
  generateSessionTitleFromTranscript,
  TITLE_MAX_TOKENS,
  type GeneratedSessionTitle,
  type TitleInvocator,
} from "./session-title.ts";
import { invokeAI, comboProviderIds, listInvokeCandidates } from "./ai-invoke.ts";

/** Find the provider that single-writer claims this session file (probe failures = not owned). */
export async function findSessionFileOwner(filePath: string): Promise<SessionProvider | undefined> {
  for (const p of listProviders()) {
    if (!p.ownsFile) continue;
    try {
      if (await p.ownsFile(filePath)) return p;
    } catch (e) {
      console.error(`[auto-name] ${p.type}.ownsFile failed:`, e instanceof Error ? e.message : e);
    }
  }
  return undefined;
}

/** invokeAI usage shape → GeneratedSessionTitle.usage shape (total is derived). */
function toTitleUsage(u: { input: number; output: number; cacheRead: number; cacheWrite: number } | undefined) {
  if (!u) return undefined;
  return { input: u.input, output: u.output, cacheRead: u.cacheRead, cacheWrite: u.cacheWrite, total: u.input + u.output + u.cacheRead + u.cacheWrite };
}

/** One attempt of a one-shot title call: provider/modelId, or `{}` for invokeAI's default. */
export interface TitleModelAttempt {
  provider?: string;
  modelId?: string;
}

/** Stable key of an attempt (the "default" key covers invokeAI's automatic pick). */
function attemptKey(attempt: TitleModelAttempt): string {
  return attempt.provider && attempt.modelId ? `${attempt.provider}/${attempt.modelId}` : "default";
}

/** TTL of the "this model just failed / this one worked" memo: provider failures are
 *  quota resets, cooldowns and region blocks — all stable for minutes, not forever. */
const TITLE_MODEL_MEMO_TTL_MS = 10 * 60_000;

interface TitleModelMemo {
  /** attempt key → expiry timestamp (skip while fresh) */
  failed: Map<string, number>;
  /** attempt keys that recently produced a title, most recent first */
  good: string[];
}

/** Process-wide (globalThis: dev hot reload keeps one copy per module instance otherwise). */
const titleModelMemo: TitleModelMemo =
  ((globalThis as { __autoNameTitleModelMemo?: TitleModelMemo }).__autoNameTitleModelMemo ??= {
    failed: new Map<string, number>(),
    good: [],
  });

function rememberTitleModel(attempt: TitleModelAttempt, outcome: "good" | "failed"): void {
  const key = attemptKey(attempt);
  if (outcome === "good") {
    titleModelMemo.failed.delete(key);
    titleModelMemo.good = [key, ...titleModelMemo.good.filter((k) => k !== key)].slice(0, 5);
  } else {
    titleModelMemo.good = titleModelMemo.good.filter((k) => k !== key);
    titleModelMemo.failed.set(key, Date.now() + TITLE_MODEL_MEMO_TTL_MS);
  }
}

/**
 * Apply the memo to an attempt plan (pure, unit-tested): models that recently worked go first,
 * models that recently failed are skipped while the memo is fresh. The list is never emptied —
 * when everything is marked failed we retry all of them (the environment may have changed).
 */
export function orderTitleModelAttempts(
  attempts: TitleModelAttempt[],
  memo: { failed: Map<string, number>; good: readonly string[] },
  now = Date.now(),
): TitleModelAttempt[] {
  const fresh = attempts.filter((attempt) => (memo.failed.get(attemptKey(attempt)) ?? 0) <= now);
  const pool = fresh.length > 0 ? fresh : attempts;
  const goodRank = new Map(memo.good.map((key, index) => [key, index]));
  // Array.prototype.sort is stable: items without a memo entry keep their planned order.
  return [...pool].sort((a, b) => {
    const ra = goodRank.get(attemptKey(a)) ?? Number.MAX_SAFE_INTEGER;
    const rb = goodRank.get(attemptKey(b)) ?? Number.MAX_SAFE_INTEGER;
    return ra - rb;
  });
}

/**
 * Attempt order for a one-shot title call (pure, so the ordering is testable without a
 * network call): the session's own model first — unless it belongs to a combo provider, whose
 * endpoint only exists inside the pi runtime — then the cheapest usable models (invokeAI's
 * default is candidates[0]). Duplicates collapse; an empty plan still tries the default.
 */
export function planTitleModelAttempts(
  sessionModel: { provider: string; id: string } | undefined,
  candidates: Array<{ provider: string; modelId: string }>,
  comboProviders: Set<string> = new Set(),
): TitleModelAttempt[] {
  const attempts: TitleModelAttempt[] = [];
  const seen = new Set<string>();
  const push = (attempt: TitleModelAttempt) => {
    const key = attempt.provider && attempt.modelId ? `${attempt.provider}/${attempt.modelId}` : "default";
    if (seen.has(key)) return;
    seen.add(key);
    attempts.push(attempt);
  };
  if (sessionModel && !comboProviders.has(sessionModel.provider)) {
    push({ provider: sessionModel.provider, modelId: sessionModel.id });
  }
  for (const candidate of candidates) push({ provider: candidate.provider, modelId: candidate.modelId });
  if (attempts.length === 0) push({});
  return attempts;
}

/** One-shot title model call. The session's model is preferred, but a session hosted by the
 *  agent runtime can carry a model the core cannot serve — a combo (composer) provider has no
 *  core-side endpoint at all, and a plan-scoped provider answers 404 for a plain completion.
 *  Each attempt therefore falls through to the next cheapest usable model, so a rename never
 *  dies on the session's model choice. */
async function invokeTitleModel(
  model: { provider: string; id: string } | undefined,
  sessionId: string,
  system: string,
  userText: string,
): Promise<{ text: string; usage?: GeneratedSessionTitle["usage"] }> {
  const base = {
    system,
    messages: [{ role: "user" as const, content: userText }],
    maxTokens: TITLE_MAX_TOKENS,
    reasoning: "off",
    sessionId,
    caller: "core-auto-name",
  };
  const candidates = await listInvokeCandidates(10).catch((e) => {
    console.error("[auto-name] candidate list unavailable:", e instanceof Error ? e.message : e);
    return [];
  });
  const attempts = orderTitleModelAttempts(planTitleModelAttempts(model, candidates, comboProviderIds()), titleModelMemo);
  let lastError: Error = new Error("The model did not return a usable session title");
  for (const attempt of attempts) {
    const label = attempt.provider && attempt.modelId ? `${attempt.provider}/${attempt.modelId}` : "default";
    try {
      const r = await invokeAI({
        ...base,
        ...(attempt.provider && attempt.modelId ? { provider: attempt.provider, modelId: attempt.modelId } : {}),
      });
      if (r.text?.trim()) {
        rememberTitleModel(attempt, "good");
        console.error(`[auto-name] title generated by ${label}`);
        return { text: r.text, usage: toTitleUsage(r.usage) };
      }
      console.error(`[auto-name] empty title text from ${label}: ${JSON.stringify(r.usage ?? {})}`);
      rememberTitleModel(attempt, "failed");
      lastError = new Error("The model did not return a usable session title");
    } catch (e) {
      console.error(`[auto-name] title call failed (${label}):`, e instanceof Error ? e.message : e);
      rememberTitleModel(attempt, "failed");
      lastError = e instanceof Error ? e : new Error(String(e));
    }
  }
  throw lastError;
}

/**
 * Generate and persist a title for a provider-owned session file.
 *
 * @param id     pi-web session id (handle-store / list key).
 * @param filePath  session file on disk (the claimed file).
 * @param invoke    optional invocator override (tests); defaults to the invokeAI adapter.
 */
export async function autoNameProviderOwned(
  id: string,
  filePath: string,
  invoke?: TitleInvocator,
): Promise<GeneratedSessionTitle> {
  // ── transcript + model ──
  // Live-handle resolution: handle store first, then the detached wrapper
  // registry — a wrapper-hosted subprocess owns the file even when no handle
  // is attached yet, so naming must go through its RPC, never a disk append.
  const live = resolveAnySession(id) ?? (await resolveAttachBySessionId(id).catch(() => undefined));
  let messages: AgentMessage[] | null = null;
  let model: { provider: string; id: string } | undefined;
  if (live?.isAlive()) {
    try {
      const r = (await live.send({ type: "get_messages" })) as { entries?: unknown[] } | null;
      if (Array.isArray(r?.entries)) messages = r.entries as unknown as AgentMessage[];
    } catch (e) {
      console.error(`[auto-name] live get_messages failed (falling back to disk):`, e instanceof Error ? e.message : e);
    }
    model = live.getModel?.();
  }
  if (!messages) {
    const entries = getSessionEntries(filePath);
    messages = entries
      .map((entry) => entryToUiMessage(entry, {}))
      .filter((m) => m !== null) as unknown as AgentMessage[];
    if (!model) {
      const latest = getLatestModelChange(entries);
      if (latest) model = { provider: latest.provider, id: latest.modelId };
    }
  }

  // ── generate (one-shot, no runtime) ──
  const transcript = buildTitleTranscript(messages);
  const result = await generateSessionTitleFromTranscript(
    transcript,
    invoke ?? ((system, userText) => invokeTitleModel(model, id, system, userText)),
  );

  // ── write ──
  // Double-check the handle AFTER generation: the session may have been started
  // while the title model ran. A live backend owns the file — rename through it
  // (set_session_name RPC), never on disk behind its back.
  const handle = resolveAnySession(id) ?? (await resolveAttachBySessionId(id).catch(() => undefined));
  if (handle?.isAlive()) {
    await handle.send({ type: "set_session_name", name: result.title });
  } else {
    const sm = openSessionManager(filePath, { mutable: true });
    sm.appendSessionInfo(result.title);
    invalidateSessionManagerCache(filePath);
  }
  invalidateSessionListCache();
  return result;
}
