import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

// Source-level assertions for the session-load recovery path: a session read that dies on
// a transport failure (backend restarting) must be retryable — via an exported entry for
// the manual button, and automatically via event-driven signals (SSE data again, page
// visible, browser online) — with no polling timers added.
const hookSource = (await readFile(new URL("./useAgentSession.ts", import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const chatWindowSource = (await readFile(new URL("../components/ChatWindow.tsx", import.meta.url), "utf8")).replace(/\r\n/g, "\n");

test("a failed session read is retryable and the retry entry is exported", () => {
  assert.ok(hookSource.includes("const retrySessionLoad = useCallback"), "hook defines retrySessionLoad");
  assert.ok(hookSource.includes("retrySessionLoad,\n    scrollToBottom"), "hook returns retrySessionLoad next to reloadCurrentSession");
  assert.ok(hookSource.includes("await loadSession(sid, true, true, { force: true })"), "retry re-runs the forced read with showLoading");
  assert.ok(hookSource.includes("loadRetryInFlightRef"), "concurrent retries are guarded");
});

test("auto-recovery rides existing signals, zero polling", () => {
  assert.ok(hookSource.includes("sessionLoadAutoRetryRef.current?.()"), "SSE onActivity is a recovery signal");
  assert.ok(hookSource.includes('window.addEventListener("online", autoRetrySessionLoad)'), "online event is a recovery signal");
  assert.ok(hookSource.includes('if (document.visibilityState === "visible") autoRetrySessionLoad();'), "page-visible is a recovery signal");
  assert.ok(hookSource.includes("isTransportLoadError(sessionLoadErrorRef.current)"), "auto-retry gates on transport-level errors only");
  assert.ok(!/setInterval\([^)]*(?:retry|Retry)/.test(hookSource), "no retry polling timer");
});

test("ChatWindow error page offers an in-page retry instead of a dead end", () => {
  assert.ok(chatWindowSource.includes("void retrySessionLoad()"), "retry button wired to the hook entry");
  assert.ok(chatWindowSource.includes('t("chat.sessionLoadRetry")'), "localized retry label");
  assert.ok(chatWindowSource.includes("isTransportLoadError(error)"), "transport errors map to the friendly line");
  assert.ok(chatWindowSource.includes('t("chat.sessionLoadNetworkError")'), "transport errors use the localized message");
});

test("a transient transport failure waits out a grace period before the error page", () => {
  assert.ok(chatWindowSource.includes("export const SESSION_LOAD_ERROR_GRACE_MS = 5_000"), "one grace constant for the error page");
  assert.ok(
    chatWindowSource.includes("setTimeout(() => setLoadErrorRevealed(true), SESSION_LOAD_ERROR_GRACE_MS)"),
    "the grace timer reveals the error page when the stall persists",
  );
  assert.ok(
    chatWindowSource.includes("error && (!transportLoadError || loadErrorRevealed)"),
    "non-transport errors stay immediate; transport errors wait for the timer",
  );
  assert.ok(
    chatWindowSource.includes('if (error) {\n    // Grace period'),
    "during the grace period the loading line stands in for the error page",
  );
  assert.ok(hookSource.includes("const SESSION_LOAD_RETRY_DELAY_MS = 3_000"), "the hook retries the read once on a short timer");
  assert.ok(hookSource.includes("sessionLoadDelayedRetryArmedRef"), "the delayed retry is armed once per outage, never chained");
  assert.ok(!/setInterval\([^)]*(?:retry|Retry)/.test(hookSource), "the retry stays one-shot, not a poll");
});
