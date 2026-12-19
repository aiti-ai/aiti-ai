// A command's output reaches the page even when the page's stream subscribes after it ran.
// A slash command writes no transcript entry, and its ctx.ui.notify() output is emitted while
// handleSend is still creating the session, before the page opens its stream: the wrapper keeps
// the latest notices for the next stream, as it keeps the startup notices. pi's TUI shows the
// line because it runs in-process.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fauxProvider } from "@earendil-works/pi-ai";
import {
  createAgentSession, createEventBus, DefaultResourceLoader, ModelRuntime, SessionManager, SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { AgentSessionWrapper } = await jiti.import("./rpc-manager.ts");
const { WebPluginHost } = await jiti.import("./web-plugins.ts");
const { AGENT_EVENT_REPLAY_MAX_AGE_MS: replayMaxAgeMs } = await jiti.import("./agent-event-wire.ts");

const EXTENSION = `
export default function (pi) {
  pi.registerCommand("echoargs", {
    description: "Echo the args the handler received",
    handler: async (args, ctx) => {
      ctx.ui.notify("args=" + JSON.stringify(args ?? ""), "info");
    },
  });
  pi.registerCommand("startup-notice", {
    description: "Say something as the session starts",
    handler: async () => {},
  });
  pi.on("session_start", (_event, ctx) => {
    ctx.ui.notify("startup notice", "info");
  });
}
`;

async function waitFor(condition, timeoutMs = 10_000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error("timed out");
    await delay(20);
  }
}

/** A wrapper with a fake model and the test extension installed as a pi package. */
async function startSession(t) {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-notice-replay-"));
  const extensionDir = join(dir, "echo-ext");
  await mkdir(extensionDir, { recursive: true });
  await writeFile(join(extensionDir, "index.ts"), EXTENSION);
  const faux = fauxProvider({ models: [{ id: "faux-notice" }] });
  const modelRuntime = await ModelRuntime.create({ authPath: join(dir, "auth.json"), modelsPath: null, refreshOnCreate: false });
  modelRuntime.registerNativeProvider(faux.provider);
  const settingsManager = SettingsManager.inMemory({ packages: [extensionDir] });
  const eventBus = createEventBus();
  const webPlugins = new WebPluginHost(eventBus);
  const resourceLoader = new DefaultResourceLoader({
    cwd: dir,
    agentDir: dir,
    settingsManager,
    eventBus,
    noSkills: true,
    noPromptTemplates: true,
    noThemes: true,
    noContextFiles: true,
  });
  await resourceLoader.reload();
  const { session } = await createAgentSession({
    cwd: dir,
    agentDir: dir,
    modelRuntime,
    model: faux.getModel("faux-notice"),
    sessionManager: SessionManager.inMemory(dir),
    settingsManager,
    resourceLoader,
  });
  // startupIssues: kept for later streams, as a session pi-web starts keeps them.
  const wrapper = new AgentSessionWrapper(session, { webPlugins, startupIssues: [] });
  wrapper.start();
  t.after(async () => {
    wrapper.destroy();
    await rm(dir, { recursive: true, force: true, maxRetries: 8, retryDelay: 150 });
  });
  wrapper.beginExtensionBinding();
  await wrapper.waitUntilReady();
  return { wrapper, faux };
}

function collectNotices(wrapper) {
  const notices = [];
  wrapper.onEvent((event) => {
    if (event.type === "extension_ui_request" && event.method === "notify") notices.push(event.message);
  });
  return notices;
}

test("a command's notify reaches a stream that subscribes after it ran", async (t) => {
  const { wrapper } = await startSession(t);
  // The page's stream is not up yet: this is the new-session first prompt / a reload.
  await wrapper.send({ type: "prompt", message: "/echoargs hello world" });
  await delay(100);
  const notices = collectNotices(wrapper);
  await waitFor(() => notices.some((message) => message.startsWith("args=")));
  assert.deepEqual(notices.filter((message) => message.startsWith("args=")), ['args="hello world"']);
});

test("a subscribed stream gets the notice once, and live notices arrive once", async (t) => {
  const { wrapper } = await startSession(t);
  const notices = collectNotices(wrapper);
  await wrapper.send({ type: "prompt", message: "/echoargs one" });
  await waitFor(() => notices.filter((message) => message === 'args="one"').length === 1);
  // A second listener (another tab, or a reconnect) replays the same id; the page shows it once.
  const second = collectNotices(wrapper);
  await waitFor(() => second.some((message) => message.startsWith("args=")));
  assert.deepEqual(second.filter((message) => message.startsWith("args=")), ['args="one"']);
  await wrapper.send({ type: "prompt", message: "/echoargs two" });
  await waitFor(() => notices.includes('args="two"'));
  assert.equal(notices.filter((message) => message === 'args="two"').length, 1);
});

test("a startup notice is replayed once, not again as a recent notice", async (t) => {
  const { wrapper } = await startSession(t);
  // session_start ran during the extension binding: the notice joined the startup notices, and
  // the recent-notice buffer as well — a later stream still shows it once.
  const notices = collectNotices(wrapper);
  await waitFor(() => notices.length > 0);
  assert.equal(notices.filter((message) => message === "startup notice").length, 1);
});

test("a stream that opens while the command runs gets its notice once", async (t) => {
  const { wrapper } = await startSession(t);
  // handleSend opens the stream after the session exists, so a command's prompt can still be
  // running: the notice must arrive once, whether by the live path or the replay.
  const sending = wrapper.send({ type: "prompt", message: "/echoargs midway" });
  const notices = collectNotices(wrapper);
  await sending;
  await waitFor(() => notices.some((message) => message.startsWith("args=")));
  assert.deepEqual(notices.filter((message) => message.startsWith("args=")), ['args="midway"']);
});

test("a reconnecting stream resumes from its cursor: recent events replay, stale ones never", async (t) => {
  const { wrapper } = await startSession(t);
  const seen = [];
  wrapper.onEvent((event, seq) => seen.push({ type: event.type, seq }));
  await wrapper.send({ type: "prompt", message: "/echoargs replay" });
  await waitFor(() => seen.some((entry) => entry.type === "extension_ui_request"));
  // The live path numbers every event; replays of held UI requests keep their own identity.
  const numbered = seen.filter((entry) => typeof entry.seq === "number");
  assert.ok(numbered.length > 0, "live events carry their sequence");
  const lastSeq = Math.max(...numbered.map((entry) => entry.seq));

  const replayed = [];
  wrapper.replayEventsSince(lastSeq - 1, (_event, seq) => replayed.push(seq));
  assert.deepEqual(replayed, [lastSeq], "the ring replays exactly what the cursor missed");

  replayed.length = 0;
  wrapper.replayEventsSince(lastSeq, (_event, seq) => replayed.push(seq));
  assert.deepEqual(replayed, [], "an up-to-date cursor has nothing to replay");

  // The age limit: an entry older than the shared window is never replayed, however old the cursor.
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  t.mock.timers.setTime(Date.now() + replayMaxAgeMs + 1);
  wrapper.replayEventsSince(lastSeq - 1, (_event, seq) => replayed.push(seq));
  assert.deepEqual(replayed, [], "a stale cursor gets nothing, so an old command is never re-applied");
  t.mock.timers.reset();
});
