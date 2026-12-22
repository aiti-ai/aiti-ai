import { SessionManager, type SessionInfo } from "@earendil-works/pi-coding-agent";
import { buildPushPayload } from "@block65/webcrypto-web-push";
import { generateKeyPairSync } from "crypto";
import { existsSync, mkdirSync, readFileSync } from "fs";
import { dirname, join } from "path";
import { writePrivateFileAtomicSync } from "./atomic-file.ts";
import { runOutcomeNotifies, truncateRunError, type SessionLastRun } from "./run-outcome.ts";
import { getLocalePlugin } from "./i18n/registry.ts";
import type { NotificationKind } from "./notification-preferences.ts";
import { getAgentDir } from "./session-reader.ts";
import { sliceText } from "./text-cut.ts";

/**
 * A browser's subscription. `turnComplete` / `needsInput` are its notification switches
 * (#2165): `false` means it turned that kind off; a record from before them has neither and
 * gets both.
 */
export interface PushSubscriptionRecord {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  locale: string;
  turnComplete?: boolean;
  needsInput?: boolean;
}

interface PushStateFile {
  vapidKeys: { publicKey: string; privateKey: string };
  subscriptions: PushSubscriptionRecord[];
}

interface WebPushEnvironment {
  send: (
    subscription: PushSubscriptionRecord,
    payload: string,
    vapidKeys: PushStateFile["vapidKeys"],
  ) => Promise<void>;
  loadState: () => PushStateFile | null;
  saveState: (state: PushStateFile) => void;
  generateVapidKeys: () => PushStateFile["vapidKeys"];
  listSessions: () => Promise<SessionInfo[]>;
}

export interface WebPushNotifier {
  getVapidPublicKey: () => string;
  addSubscription: (subscription: PushSubscriptionRecord) => void;
  /** The browser turned notifications off; an endpoint not on record is ignored. */
  removeSubscription: (endpoint: string) => void;
  notifySessionComplete: (sessionId: string, outcome?: SessionLastRun) => Promise<void>;
  /**
   * A run waits on a dialog: the session's name titles it (else "Pi needs your attention"),
   * what the dialog asks is the body (else "An extension is waiting for your input.").
   */
  notifySessionWaiting: (sessionId: string, sessionName: string | undefined, requestId: string, message: string) => Promise<void>;
}

/**
 * What the service worker shows. `renotify: false`: the tag names one event, so a notification
 * already showing it (the page's own, from its stream) is replaced without a second alert.
 */
type PushPayload = { title: string; body: string; url: string; tag: string; renotify?: false };

/** Longest body sent: a notification shows a line or two, and a push payload is capped at 4 KB. */
const MAX_PUSH_BODY_CHARS = 160;

function stateFilePath(): string {
  return join(getAgentDir(), "web-push.json");
}

/**
 * VAPID subject must be a valid `mailto:` or `https:` URL. Apple's push
 * service rejects requests whose subject is not a syntactically valid URL
 * (e.g. the previously used `mailto:pi-web@localhost`, which Apple answers
 * with 403 BadJwtToken), so default to the project homepage and let operators
 * override it via PI_WEB_PUSH_SUBJECT.
 */
export function vapidSubject(): string {
  const configured = process.env.PI_WEB_PUSH_SUBJECT?.trim();
  if (configured) return configured;
  return "https://aiti.pw";
}

// Ask the push service to deliver immediately. Lower urgencies let idle
// devices (especially iOS) defer delivery to an arbitrary later window.
export const PUSH_OPTIONS = { TTL: 2419200, urgency: "high" as const };

/**
 * VAPID keys: a P-256 key pair as base64url raw values (public key = the
 * uncompressed EC point, private key = the 32-byte scalar) — the same shape
 * web-push's generateVAPIDKeys returned.
 */
export function generateVapidKeys(): PushStateFile["vapidKeys"] {
  const { publicKey, privateKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pub = publicKey.export({ format: "jwk" });
  const priv = privateKey.export({ format: "jwk" });
  const point = Buffer.concat([
    Buffer.from([0x04]),
    Buffer.from(pub.x!, "base64url"),
    Buffer.from(pub.y!, "base64url"),
  ]);
  return { publicKey: point.toString("base64url"), privateKey: priv.d! };
}

function getDefaultEnvironment(): WebPushEnvironment {
  return {
    async send(subscription, payload, vapidKeys) {
      const request = await buildPushPayload(
        { data: payload, options: { ttl: PUSH_OPTIONS.TTL, urgency: PUSH_OPTIONS.urgency } },
        { endpoint: subscription.endpoint, expirationTime: null, keys: subscription.keys },
        { subject: vapidSubject(), publicKey: vapidKeys.publicKey, privateKey: vapidKeys.privateKey },
      );
      const response = await fetch(subscription.endpoint, request);
      if (!response.ok) {
        // Same shape web-push used: the caller prunes 404/410 subscriptions by statusCode.
        const error = new Error(`push service responded ${response.status}`) as Error & { statusCode?: number };
        error.statusCode = response.status;
        throw error;
      }
    },
    loadState() {
      const path = stateFilePath();
      if (!existsSync(path)) return null;
      try {
        return JSON.parse(readFileSync(path, "utf8")) as PushStateFile;
      } catch {
        return null;
      }
    },
    saveState(state) {
      const path = stateFilePath();
      mkdirSync(dirname(path), { recursive: true });
      writePrivateFileAtomicSync(path, JSON.stringify(state));
    },
    generateVapidKeys,
    async listSessions() {
      try {
        return await SessionManager.listAll();
      } catch {
        // Session list is best-effort; fall back to the generic title.
        return [];
      }
    },
  };
}

function pushStatusCode(error: unknown): number | undefined {
  if (typeof error !== "object" || error === null || !("statusCode" in error)) return undefined;
  const statusCode = (error as { statusCode?: unknown }).statusCode;
  return typeof statusCode === "number" ? statusCode : undefined;
}

/**
 * Locale lookup for push payloads. The browser reports its UI locale when it
 * subscribes; unknown locales fall back to English.
 */
const NOTIFICATION_I18N_KEYS = {
  sessionComplete: "i18n.sessionComplete",
  taskFinished: "i18n.taskFinished",
  taskFinishedWithContext: "i18n.taskFinishedWithContext",
  sessionFailed: "i18n.sessionFailed",
  taskFailed: "i18n.taskFailed",
  taskFailedWithContext: "i18n.taskFailedWithContext",
  taskFailedWithError: "i18n.taskFailedWithError",
  taskFailedWithContextAndError: "i18n.taskFailedWithContextAndError",
  attentionNeeded: "i18n.attentionNeeded",
  extensionInputNeeded: "i18n.extensionInputNeeded",
} as const;

/** Whether a subscription wants pushes of `kind`; only an explicit `false` opts out. */
export function subscriptionWants(subscription: PushSubscriptionRecord, kind: NotificationKind): boolean {
  return subscription[kind] !== false;
}

export type NotificationTextKey = keyof typeof NOTIFICATION_I18N_KEYS;

export const NOTIFICATION_FALLBACKS: Record<NotificationTextKey, string> = {
  sessionComplete: "Session complete",
  taskFinished: "Task finished.",
  taskFinishedWithContext: "{project} · Task finished",
  sessionFailed: "Session failed",
  taskFailed: "Task failed.",
  taskFailedWithContext: "{project} · Task failed",
  taskFailedWithError: "Task failed: {error}",
  taskFailedWithContextAndError: "{project} · Task failed: {error}",
  attentionNeeded: "Pi needs your attention",
  extensionInputNeeded: "An extension is waiting for your input.",
};

export function localeText(
  locale: string,
  key: NotificationTextKey,
  params?: { project?: string; error?: string },
): string {
  const messageKey = NOTIFICATION_I18N_KEYS[key];
  const template = getLocalePlugin(locale)?.messages[messageKey]
    ?? NOTIFICATION_FALLBACKS[key];
  return params
    ? template
      .replace(/\{project\}/g, params.project ?? "")
      .replace(/\{error\}/g, params.error ?? "")
    : template;
}

/** Project name for the session working directory (last path segment), used as the project label in notifications. */
function projectBasename(cwd: string | undefined): string | null {
  if (!cwd) return null;
  const base = cwd.split(/[\\/]/).filter(Boolean).pop();
  return base || null;
}

export function createWebPushNotifier(environment: WebPushEnvironment): WebPushNotifier {
  const state: PushStateFile = (() => {
    const loaded = environment.loadState();
    if (loaded?.vapidKeys?.publicKey && loaded.vapidKeys.privateKey) return loaded;
    return { vapidKeys: environment.generateVapidKeys(), subscriptions: [] };
  })();
  const saveState = () => {
    environment.saveState(state);
  };

  return {
    getVapidPublicKey() {
      saveState();
      return state.vapidKeys.publicKey;
    },
    addSubscription(subscription) {
      state.subscriptions = [
        ...state.subscriptions.filter((s) => s.endpoint !== subscription.endpoint),
        subscription,
      ];
      saveState();
    },
    removeSubscription(endpoint) {
      const kept = state.subscriptions.filter((s) => s.endpoint !== endpoint);
      if (kept.length === state.subscriptions.length) return;
      state.subscriptions = kept;
      saveState();
    },
    async notifySessionComplete(sessionId, outcome) {
      if (state.subscriptions.length === 0) return;
      // Terminal-state triage: user-initiated stops (aborted) are never notified; interrupted has no clear
      // completion moment (nothing to notify about).
      if (outcome && !runOutcomeNotifies(outcome.status)) return;
      const session = (await environment.listSessions()).find((s) => s.id === sessionId);
      const sessionName = session?.name;
      const projectLabel = projectBasename(session?.cwd);
      const failed = outcome?.status === "failed";
      const errorSummary = failed ? truncateRunError(outcome?.error, 120) : "";
      return sendAll("turnComplete", (locale) => ({
        title: sessionName ?? localeText(locale, failed ? "sessionFailed" : "sessionComplete"),
        body: failed
          ? (projectLabel
              ? errorSummary
                ? localeText(locale, "taskFailedWithContextAndError", { project: projectLabel, error: errorSummary })
                : localeText(locale, "taskFailedWithContext", { project: projectLabel })
              : errorSummary
                ? localeText(locale, "taskFailedWithError", { error: errorSummary })
                : localeText(locale, "taskFailed"))
          : projectLabel
            ? localeText(locale, "taskFinishedWithContext", { project: projectLabel })
            : localeText(locale, "taskFinished"),
        url: `/?session=${encodeURIComponent(sessionId)}`,
        tag: `pi-session-complete:${sessionId}`,
      }));
    },
    notifySessionWaiting(sessionId, sessionName, requestId, message) {
      return sendAll("needsInput", (locale) => ({
        title: sessionName ?? localeText(locale, "attentionNeeded"),
        body: sliceText(message.trim(), 0, MAX_PUSH_BODY_CHARS) || localeText(locale, "extensionInputNeeded"),
        url: `/?session=${encodeURIComponent(sessionId)}`,
        // The page's own notification for this dialog (AppShell's handleAttentionNeeded) has the
        // same tag: one question, one alert.
        tag: `pi-extension-ui:${requestId}`,
        renotify: false,
      }));
    },
  };

  /**
   * One push per subscription that wants `kind`, in its locale; a subscription the push service
   * no longer knows is dropped.
   */
  async function sendAll(kind: NotificationKind, payloadFor: (locale: string) => PushPayload): Promise<void> {
    let pruned = false;
    for (const subscription of state.subscriptions.filter((s) => subscriptionWants(s, kind))) {
      try {
        await environment.send(
          subscription,
          JSON.stringify(payloadFor(subscription.locale)),
          state.vapidKeys,
        );
      } catch (error) {
        const statusCode = pushStatusCode(error);
        if (statusCode === 404 || statusCode === 410) {
          state.subscriptions = state.subscriptions.filter((s) => s.endpoint !== subscription.endpoint);
          pruned = true;
        }
      }
    }
    if (pruned) saveState();
  }
}

declare global {
  var __piWebPushNotifier: Promise<WebPushNotifier> | undefined;
}

function getNotifier(): Promise<WebPushNotifier> {
  if (!globalThis.__piWebPushNotifier) {
    globalThis.__piWebPushNotifier = Promise.resolve().then(() => createWebPushNotifier(getDefaultEnvironment()));
  }
  return globalThis.__piWebPushNotifier;
}

export function getVapidPublicKey(): Promise<string> {
  return getNotifier().then((notifier) => notifier.getVapidPublicKey());
}

export function addSubscription(subscription: PushSubscriptionRecord): Promise<void> {
  return getNotifier().then((notifier) => notifier.addSubscription(subscription));
}

export function removeSubscription(endpoint: string): Promise<void> {
  return getNotifier().then((notifier) => notifier.removeSubscription(endpoint));
}

export async function notifySessionComplete(sessionId: string, outcome?: SessionLastRun): Promise<void> {
  const notifier = await getNotifier();
  await notifier.notifySessionComplete(sessionId, outcome);
}

export async function notifySessionWaiting(sessionId: string, sessionName: string | undefined, requestId: string, message: string): Promise<void> {
  const notifier = await getNotifier();
  await notifier.notifySessionWaiting(sessionId, sessionName, requestId, message);
}
