import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { SessionStallDialog, SessionStallHint } = await jiti.import("./SessionStallHint.tsx");
const { STALL_MIN_RUN_MS, STALL_QUIET_MS } = await jiti.import("@/lib/stall-detection.ts");

const h = React.createElement;
const render = (element) => renderToStaticMarkup(h(I18nProvider, { initialLocale: "en" }, element));
const text = (html) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

const now = Date.now();
const idleHandlers = {
  onClose: () => {},
  onKeepWaiting: () => {},
  onStopRun: async () => ({ ok: true }),
  onRestart: async () => ({ ok: true }),
};

function dialog(overrides = {}) {
  return h(SessionStallDialog, {
    open: true,
    sessionId: "acd278e0-aa4b-423b-bc75-32bb2bc92461",
    phaseText: "Running bash...",
    running: true,
    command: { toolCallId: "call-1", toolName: "bash", command: "npm run build" },
    runStartedAt: now - 7 * 60_000,
    lastActivityAt: { current: now - 6 * 60_000 },
    ...idleHandlers,
    ...overrides,
  });
}

test("the dialog names the agent, session and command and offers every way out", () => {
  const body = text(render(dialog()));
  assert.match(body, /This run may be stuck/);
  assert.match(body, /Running bash\.\.\./);
  assert.match(body, /no output for 6m/);
  assert.match(body, /npm run build/);
  assert.match(body, /acd278e0/);
  assert.match(body, /Keep waiting/);
  assert.match(body, /Stop run/);
  assert.match(body, /Restart session/);
  assert.match(body, /Close/);
});

test("the middle action stops the run (pi has no per-command cancel)", () => {
  const body = text(render(dialog()));
  assert.match(body, /Stop run/);
  assert.doesNotMatch(body, /Stop command/);
});

test("a closed dialog renders nothing", () => {
  assert.equal(render(dialog({ open: false })), "");
});

test("the chip stays hidden until a long, quiet run", () => {
  const quiet = { current: now - STALL_QUIET_MS - 60_000 };
  const fresh = render(h(SessionStallHint, {
    running: true,
    runStartedAt: now - STALL_MIN_RUN_MS,
    lastActivityAt: { current: now },
    snoozedUntil: 0,
    onOpen: () => {},
  }));
  assert.equal(fresh, "", "output a second ago means it is working");

  const stalled = render(h(SessionStallHint, {
    running: true,
    runStartedAt: now - 7 * 60_000,
    lastActivityAt: quiet,
    snoozedUntil: 0,
    onOpen: () => {},
  }));
  assert.match(text(stalled), /⏳ 6m no output/);

  const waiting = render(h(SessionStallHint, {
    running: true,
    runStartedAt: now - 7 * 60_000,
    lastActivityAt: quiet,
    snoozedUntil: 0,
    awaitingUser: true,
    onOpen: () => {},
  }));
  assert.equal(waiting, "", "an approval card or dialog means the agent is waiting on a person");

  const asleep = render(h(SessionStallHint, {
    running: true,
    runStartedAt: now - 7 * 60_000,
    lastActivityAt: quiet,
    snoozedUntil: now + 60_000,
    onOpen: () => {},
  }));
  assert.equal(asleep, "", "keep-waiting silences it");
});