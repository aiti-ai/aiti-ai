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
 * TUI-bridged sessions go through the same path: the bridge protocol carries
 * get_messages and set_session_name, and the pi process stays the sole writer
 * (the attach handle only talks to it over the socket). A bridge that cannot be
 * reached keeps the 409 / manual-rename downgrade (`requireLiveWrite`), never a
 * disk append behind the terminal's back.
 */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import type { AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { existsSync } from "node:fs";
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
import { splitForkSuffix } from "./session-fork-name.ts";
import { invokeAI, comboProviderIds, listInvokeCandidates } from "./ai-invoke.ts";
import { refusal } from "./errors.ts";
import { serializeByKey } from "./key-serializer.ts";
import { sliceText } from "./text-cut.ts";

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
 * Name a session held by a live pi-web runtime (an in-process rpc session).
 *
 * The transcript is snapshotted from the live agent, and the one-shot model
 * call goes through our own invokeAI chain (lib/ai-invoke) with the same model
 * fallback as the provider-owned path — not through the session's own model.
 * The caller writes the name back through the runtime
 * (AgentSession.setSessionName) so the live session sees it, exactly like pi's
 * `/name`.
 */
export async function generateTitleForLiveSession(
  id: string,
  source: AgentSession,
  invoke?: TitleInvocator,
): Promise<GeneratedSessionTitle> {
  const { messages, model } = source.agent.state;
  const transcript = buildTitleTranscript([...messages]);
  const sessionModel = model ? { provider: model.provider, id: model.id } : undefined;
  return generateSessionTitleFromTranscript(
    transcript,
    invoke ?? ((system, userText) => invokeTitleModel(sessionModel, id, system, userText)),
  );
}

/** Options for {@link autoNameProviderOwned}. */
export interface AutoNameOptions {
  /**
   * Never write on disk behind a live backend's back. When no live handle can
   * be resolved (the bridge is unreachable), refuse with a 409 instead of the
   * cold-file append. Used for TUI-bridged sessions, where the terminal owns
   * the file; a spawn-owned session may legitimately be cold.
   */
  requireLiveWrite?: boolean;
}

/** The 409 refusal a bridge-held session answers when its live handle is gone. */
function bridgeWriteUnavailable(): Error {
  return refusal("session bridged; auto-name skipped", 409);
}

/** The live handle of a session: the handle store first, then the detached wrapper
 *  registry (a wrapper-hosted subprocess owns the file even with no handle attached). */
async function resolveLiveSession(id: string) {
  return resolveAnySession(id) ?? (await resolveAttachBySessionId(id).catch(() => undefined));
}

/** Messages and model for a title call: the live handle's, else the session file's. */
async function readTitleSource(
  id: string,
  filePath: string,
): Promise<{ messages: AgentMessage[]; model?: { provider: string; id: string } }> {
  const live = await resolveLiveSession(id);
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
  return { messages, model };
}

/** Persist a title where the session's owner allows: the live backend's RPC,
 *  else an append on the cold file (never behind a live owner's back). */
async function writeSessionTitle(
  id: string,
  filePath: string,
  title: string,
  options: AutoNameOptions,
): Promise<void> {
  const handle = await resolveLiveSession(id);
  if (handle?.isAlive()) {
    await handle.send({ type: "set_session_name", name: title });
  } else if (options.requireLiveWrite) {
    throw bridgeWriteUnavailable();
  } else {
    // A file deleted between the route's resolve and this write must not be
    // recreated by SessionManager.open()'s silent empty-session fallback.
    if (!existsSync(filePath)) throw refusal("Session not found", 404);
    const sm = openSessionManager(filePath, { mutable: true });
    sm.appendSessionInfo(title);
    invalidateSessionManagerCache(filePath);
  }
  invalidateSessionListCache();
}

/**
 * Generate and persist a title for a provider-owned session file.
 *
 * @param id     pi-web session id (handle-store / list key).
 * @param filePath  session file on disk (the claimed file).
 * @param invoke    optional invocator override (tests); defaults to the invokeAI adapter.
 * @param options   requireLiveWrite: refuse instead of appending behind a live owner.
 */
export async function autoNameProviderOwned(
  id: string,
  filePath: string,
  invoke?: TitleInvocator,
  options: AutoNameOptions = {},
): Promise<GeneratedSessionTitle> {
  // ── transcript + model ──
  const live = await resolveLiveSession(id);
  if (options.requireLiveWrite && !live?.isAlive()) throw bridgeWriteUnavailable();
  const { messages, model } = await readTitleSource(id, filePath);

  // ── generate (one-shot, no runtime) ──
  const transcript = buildTitleTranscript(messages);
  const result = await generateSessionTitleFromTranscript(
    transcript,
    invoke ?? ((system, userText) => invokeTitleModel(model, id, system, userText)),
  );

  await writeSessionTitle(id, filePath, result.title, options);
  return result;
}

/** Characters of the fork's inherited tail and of its first new message kept in
 *  the naming transcript: a little context, the new direction in full. */
const FORK_CONTEXT_MESSAGES = 4;
const FORK_INPUT_CHARS = 2000;

/**
 * The transcript for naming a fork from its first new input (pure): a line on
 * where it was forked from, the last few inherited messages, and the new input
 * marked as the direction to name. The inherited tail goes through
 * buildTitleTranscript(), so it keeps that per-message budget and its
 * tool-call filtering.
 */
export function buildForkInputTranscript(opts: {
  text: string;
  /** The fork placeholder's base (the source's title): context only. */
  sourceTitle?: string;
  inherited?: AgentMessage[];
}): string {
  const text = opts.text.trim();
  const tail = (opts.inherited ?? []).slice(-FORK_CONTEXT_MESSAGES);
  const context = tail.length ? buildTitleTranscript(tail) : "";
  const input = text.length > FORK_INPUT_CHARS ? `${sliceText(text, 0, FORK_INPUT_CHARS)}…` : text;
  return [
    opts.sourceTitle ? `The session was forked from: ${opts.sourceTitle}` : "",
    context ? `Inherited conversation tail:\n${context}` : "",
    `The user's first message after the fork (name the session after this new direction):\n${input}`,
  ].filter(Boolean).join("\n\n");
}

/** Drop a trailing user message: it is the just-sent input being named, not inherited context. */
function beforeNewInput(messages: AgentMessage[]): AgentMessage[] {
  const last = messages[messages.length - 1] as { role?: string } | undefined;
  return last?.role === "user" ? messages.slice(0, -1) : messages;
}

/**
 * Name a fork from the first message sent in it (row menu / composer / message
 * fork alike): that message plus a little of the inherited tail. Only a fork
 * still carrying a placeholder name (see forkPlaceholder()) is renamed, so a
 * user's rename, or an earlier naming, is never overwritten. Serialized per
 * session: two tabs sending at once name it once.
 */
export function autoNameForkFromInput(
  id: string,
  filePath: string,
  text: string,
  invoke?: TitleInvocator,
  options: AutoNameOptions = {},
): Promise<GeneratedSessionTitle> {
  return serializeByKey(Symbol.for("pi-web:fork-input-name"), id, () =>
    autoNameForkFromInputLocked(id, filePath, text, invoke, options));
}

async function autoNameForkFromInputLocked(
  id: string,
  filePath: string,
  text: string,
  invoke?: TitleInvocator,
  options: AutoNameOptions = {},
): Promise<GeneratedSessionTitle> {
  const input = text.trim();
  if (!input) throw refusal("The message has no text to name", 400);
  if (input.startsWith("/") || input.startsWith("!")) throw refusal("A command does not name a session", 409);
  const reader = openSessionManager(filePath);
  const placeholder = forkPlaceholder(reader);
  if (!placeholder.pending) throw refusal("The fork already has a name", 409);
  // Refuse before the model call when a TUI-held file has no reachable bridge to write through.
  if (options.requireLiveWrite && !(await resolveLiveSession(id))?.isAlive()) throw bridgeWriteUnavailable();

  const { messages, model } = await readTitleSource(id, filePath);
  const transcript = buildForkInputTranscript({
    text: input,
    sourceTitle: placeholder.base,
    inherited: beforeNewInput(messages),
  });
  const result = await generateSessionTitleFromTranscript(
    transcript,
    invoke ?? ((system, userText) => invokeTitleModel(model, id, system, userText)),
  );

  // Another tab (or the user) may have named it while the title model ran.
  if (!forkPlaceholder(openSessionManager(filePath)).pending) throw refusal("The fork was named meanwhile", 409);
  await writeSessionTitle(id, filePath, result.title, options);
  return result;
}

/**
 * Whether a fork still carries a placeholder name: the sidebar's
 * "<source> · 4hex", no name at all, or the source's own name entry inherited
 * unchanged by a branch fork (its newest session_info is older than the fork
 * header, while a rename or a naming writes a newer one). Not a fork → false.
 */
export function forkPlaceholder(manager: Pick<SessionManager, "getHeader" | "getSessionName" | "getEntries">): { pending: boolean; base?: string } {
  const header = manager.getHeader() as { parentSession?: unknown; timestamp?: string } | null;
  if (typeof header?.parentSession !== "string" || !header.parentSession) return { pending: false };
  const name = manager.getSessionName();
  if (!name) return { pending: true };
  const split = splitForkSuffix(name);
  if (split) return { pending: true, base: split.base };
  const lastInfo = [...manager.getEntries()].reverse().find((entry) => entry.type === "session_info") as { timestamp?: string } | undefined;
  const headerAt = Date.parse(String(header.timestamp ?? ""));
  const infoAt = Date.parse(String(lastInfo?.timestamp ?? ""));
  // Strictly older: a rename in the header's own millisecond counts as a rename
  // (worse to overwrite a user's name than to miss naming an inherited one).
  if (lastInfo && Number.isFinite(headerAt) && Number.isFinite(infoAt) && infoAt < headerAt) {
    return { pending: true, base: name };
  }
  return { pending: false };
}
