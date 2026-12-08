import { EventEmitter } from "node:events";
import { join } from "node:path";
import * as undici from "undici";
import { defaultAgentDir } from "./pi-agent-dir.ts";
import { readRegularFileText } from "./regular-file.ts";

export { defaultAgentDir };

export const DEFAULT_HTTP_IDLE_TIMEOUT_MS = 300_000;

type DispatcherGlobal = typeof globalThis & {
  __piWebHttpDispatcher?: {
    dispatcher: undici.EnvHttpProxyAgent;
    timeoutMs: number;
    httpProxy?: string;
    httpsProxy?: string;
  };
};

const dispatcherGlobal = globalThis as DispatcherGlobal;
const originalGlobalFetch = globalThis.fetch;
const ignoreUndiciDispatcherError = (): void => {};

function parseHttpIdleTimeoutMs(value: unknown): number | undefined {
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.toLowerCase() === "disabled") return 0;
    if (trimmed.length === 0) return undefined;
    return parseHttpIdleTimeoutMs(Number(trimmed));
  }

  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
    return undefined;
  }
  return Math.floor(value);
}

export function parseHttpProxy(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    if (url.protocol === "http:" || url.protocol === "https:") {
      // Undici's HTTP proxy client takes an origin.
      if (url.pathname !== "/" || url.search || url.hash) return undefined;
    } else if ((url.protocol !== "socks5:" && url.protocol !== "socks:") || !url.hostname) {
      return undefined;
    }
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
    return value.trim();
  } catch {
    return undefined;
  }
}
/**
 * pi's agent directory, resolved as pi's `getAgentDir()` resolves it. The
 * implementation lives in `pi-agent-dir.ts` so every host feature shares one
 * normalizePath (see that module's header); this re-export keeps the historical
 * import path working.
 */
function readSettingsFile(agentDir: string): Record<string, unknown> {
  try {
    const text = readRegularFileText(join(agentDir, "settings.json"));
    if (!text) return {};
    const settings = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text);
    return settings && typeof settings === "object" ? settings : {};
  } catch {
    return {};
  }
}

/**
 * The global `httpIdleTimeoutMs`, read the way the pi CLI reads it, so a Web UI
 * session gets the HTTP idle timeout the user configured instead of the
 * built-in default. Only the global file counts: the dispatcher is configured
 * once at startup, before any project is selected, so a project's
 * `.pi/settings.json` cannot apply here.
 *
 * A missing file, a file that does not parse, an absent key, or a value the CLI
 * would reject yields `undefined`, which leaves `configureHttpDispatcher`'s own
 * default in place.
 */
export function readHttpIdleTimeoutMs(agentDir: string = defaultAgentDir()): number | undefined {
  return parseHttpIdleTimeoutMs(readSettingsFile(agentDir).httpIdleTimeoutMs);
}

// Undici can emit an internal Client error while terminating a response body.
// The body stream still rejects; this prevents the EventEmitter error from
// terminating the Next.js process first.
function withUndiciErrorListener<T extends undici.Dispatcher>(dispatcher: T): T {
  if (dispatcher instanceof EventEmitter) {
    EventEmitter.prototype.on.call(dispatcher, "error", ignoreUndiciDispatcherError);
  }
  return dispatcher;
}

function createUndiciClient(origin: string | URL, options: object): undici.Dispatcher {
  return withUndiciErrorListener(
    new undici.Client(origin, options as undici.Client.Options),
  );
}

function createUndiciOriginDispatcher(origin: string | URL, options: object): undici.Dispatcher {
  const dispatcherOptions = options as undici.Pool.Options;
  if (dispatcherOptions.connections === 1) {
    return createUndiciClient(origin, dispatcherOptions);
  }

  return withUndiciErrorListener(
    new undici.Pool(origin, {
      ...dispatcherOptions,
      factory: createUndiciClient,
    }),
  );
}

export function configureHttpDispatcherFromSettings(agentDir: string = defaultAgentDir()): void {
  const settings = readSettingsFile(agentDir);
  configureHttpDispatcher(
    parseHttpIdleTimeoutMs(settings.httpIdleTimeoutMs),
    parseHttpProxy(settings.httpProxy),
  );
}

export function configureHttpDispatcher(
  timeoutMs: number = DEFAULT_HTTP_IDLE_TIMEOUT_MS,
  proxyUrl?: string,
): void {
  if (dispatcherGlobal.__piWebHttpDispatcher) return;

  const normalizedTimeoutMs = parseHttpIdleTimeoutMs(timeoutMs);
  if (normalizedTimeoutMs === undefined) {
    throw new Error(`Invalid HTTP idle timeout: ${String(timeoutMs)}`);
  }
  installHttpDispatcher(normalizedTimeoutMs, proxyUrl);
}

/** A replacement dispatcher inherits the timeout chosen at startup. */
export function setHttpProxy(proxyUrl: string | undefined): void {
  const proxy = parseHttpProxy(proxyUrl);
  if (proxy === undefined && proxyUrl?.trim()) throw new Error("Invalid proxy URL");
  const timeoutMs = dispatcherGlobal.__piWebHttpDispatcher?.timeoutMs
    ?? readHttpIdleTimeoutMs()
    ?? DEFAULT_HTTP_IDLE_TIMEOUT_MS;
  installHttpDispatcher(timeoutMs, proxy);
}

function proxyForProtocol(variable: "http_proxy" | "https_proxy", proxyUrl?: string) {
  const upper = variable.toUpperCase();
  const lowerValue = process.env[variable];
  const envValue = lowerValue ?? process.env[upper];
  if (envValue === undefined) return { url: proxyUrl, source: "settings" };
  // Windows' environment is case-insensitive; use its conventional uppercase label.
  const source = lowerValue !== undefined && process.platform !== "win32" ? variable : upper;
  return { url: envValue, source };
}

export function resolveHttpProxies(proxyUrl?: string) {
  const http = proxyForProtocol("http_proxy", proxyUrl);
  const https = proxyForProtocol("https_proxy", proxyUrl);
  const httpSource = http.url ? http.source : "direct";
  // EnvHttpProxyAgent falls back to its HTTP agent when the HTTPS URL is empty.
  return {
    httpProxy: http.url,
    httpsProxy: https.url,
    sources: { http: httpSource, https: https.url ? https.source : httpSource },
  };
}

function installHttpDispatcher(normalizedTimeoutMs: number, proxyUrl?: string): void {
  const { httpProxy, httpsProxy } = resolveHttpProxies(proxyUrl);
  const previous = dispatcherGlobal.__piWebHttpDispatcher;
  if (previous && previous.httpProxy === httpProxy && previous.httpsProxy === httpsProxy) return;

  const dispatcher = withUndiciErrorListener(
    new undici.EnvHttpProxyAgent({
      httpProxy,
      httpsProxy,
      allowH2: false,
      bodyTimeout: normalizedTimeoutMs,
      headersTimeout: normalizedTimeoutMs,
      clientFactory: createUndiciClient,
      factory: createUndiciOriginDispatcher,
      connect: {
        autoSelectFamily: true,
        autoSelectFamilyAttemptTimeout: 500,
      },
    }),
  );
  undici.setGlobalDispatcher(dispatcher);

  // Keep fetch and the dispatcher on the same undici implementation. Preserve
  // an intentional fetch override installed after this module was loaded.
  if (!previous && globalThis.fetch === originalGlobalFetch) {
    undici.install?.();
  }
  dispatcherGlobal.__piWebHttpDispatcher = { dispatcher, timeoutMs: normalizedTimeoutMs, httpProxy, httpsProxy };

  // close() drains active responses. New fetches already use the new dispatcher.
  previous?.dispatcher.close().catch((error) => console.warn("Failed to close the previous HTTP dispatcher", error));
}
