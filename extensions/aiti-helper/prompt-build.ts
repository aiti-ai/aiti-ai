/**
 * aiti-helper · wrapper prompt assembly (pure, unit-testable)
 *
 * One helper invocation becomes one prompt:
 *   system (persona + interaction rules, or a caller-supplied override)
 *   → [invocation context] → [help-point manual] → --- [user request] → [fill-back workflow]
 *
 * The manual itself is never inlined: only its absolute path is injected, so the agent reads the
 * language that matches the UI (SKILL.md, or SKILL.en.md when the UI is English).
 */
import { promptStrings, type HelperLang } from "./prompt-i18n.ts";

export interface HelperPromptSourceSession {
  sessionId?: string | null;
  sessionName?: string | null;
  model?: { provider?: string | null; modelId?: string | null } | null;
  isStreaming?: boolean | null;
}

export interface HelperPromptPoint {
  id?: string;
  title?: string;
  i18n?: { en?: { title?: string } } | null;
  skillPath?: string;
  skillPathEn?: string;
  action?: { type?: string; fields?: Array<string | { key?: string; label?: string }> } | null;
}

export interface BuildHelperPromptInput {
  lang: HelperLang;
  message: string;
  cwd: string;
  /** Caller-supplied persona; replaces persona + interaction rules when present. */
  system?: string | null;
  sessionCtx?: HelperPromptSourceSession | null;
  sourcePageId?: string | null;
  sourceIsAiWin?: boolean | null;
  contextLabel?: string | null;
  prevTurns?: Array<{ message?: string | null; result?: string | null }> | null;
  helper?: HelperPromptPoint | null;
  basePath?: string | null;
}

export interface BuiltHelperPrompt {
  prompt: string;
  /** Manual the agent is told to read ("" when the invocation has no help point). */
  manualPath: string;
  /** True when an English UI is served the Chinese base manual. */
  manualIsBaseLang: boolean;
}

/** Resolve which manual file an invocation should point at. */
export function pickManualPath(helper: HelperPromptPoint | null | undefined, lang: HelperLang): string {
  if (!helper) return "";
  const useEn = lang === "en" && helper.skillPathEn;
  return String((useEn ? helper.skillPathEn : helper.skillPath) || "");
}

/** Field hint for the fill-back workflow: Chinese UI names them by label, English UI by key. */
export function fillFieldNames(
  action: { fields?: Array<string | { key?: string; label?: string }> } | null | undefined,
  lang: HelperLang,
  separator: string,
): string {
  if (!action || !Array.isArray(action.fields)) return "";
  return action.fields
    .map((f) => {
      if (typeof f !== "object" || !f) return String(f || "");
      return String((lang === "en" ? f.key || f.label : f.label || f.key) || "");
    })
    .filter(Boolean)
    .join(separator);
}

export function buildHelperPrompt(input: BuildHelperPromptInput): BuiltHelperPrompt {
  const S = promptStrings(input.lang);
  const sessionCtx = input.sessionCtx || {};
  const ctxLines = [
    S.ctxHeader,
    sessionCtx.sessionId ? S.sourceSessionId + sessionCtx.sessionId : "",
    sessionCtx.sessionName ? S.sourceSessionName + sessionCtx.sessionName : "",
    S.cwd + input.cwd,
    input.sourcePageId ? S.sentFrom + input.sourcePageId + (input.sourceIsAiWin ? S.aiMainWindow : "") : "",
    sessionCtx.model ? S.sourceModel + (sessionCtx.model.provider || "?") + "/" + (sessionCtx.model.modelId || "?") : "",
    sessionCtx.isStreaming ? S.streaming : "",
    input.contextLabel ? S.triggered + input.contextLabel : "",
  ].filter(Boolean);

  const prevTurns = Array.isArray(input.prevTurns) ? input.prevTurns.slice(-5) : [];
  const prevTurnsText = prevTurns.length
    ? prevTurns
        .map((t, i) => S.turn(i + 1) + "\n" + S.userSaid + (t.message || "") + "\n" + S.aiSaid + String(t.result || "").slice(0, 4000))
        .join("\n\n")
    : "";

  const systemPrompt =
    (input.system || S.intro + S.interaction) +
    "\n\n" + ctxLines.join("\n") +
    (prevTurnsText ? "\n\n" + S.prevTurnsHeader + "\n" + prevTurnsText : "");

  const helper = input.helper || null;
  const manualPath = pickManualPath(helper, input.lang);
  const manualIsBaseLang = !!helper && input.lang === "en" && manualPath === helper.skillPath;
  let helperIntro = "";
  if (helper && manualPath) {
    const title = (input.lang === "en" && helper.i18n?.en?.title) || helper.title || helper.id || "";
    helperIntro =
      "\n\n" + S.helperHeader + "\n" + S.helperPoint + title +
      "\n" + S.helperFile + manualPath +
      "\n" + S.helperRead + (manualIsBaseLang ? S.helperManualZhNote : "");
  }

  const finalSystem = (systemPrompt + helperIntro).split("<basePath>").join(input.basePath || "");
  let prompt = finalSystem + "\n\n---\n" + S.userRequestHeader + "\n" + input.message;

  if (helper && helper.action && helper.action.type === "fill") {
    prompt += S.fillGuide(fillFieldNames(helper.action, input.lang, S.fieldSeparator));
  }

  return { prompt, manualPath, manualIsBaseLang };
}