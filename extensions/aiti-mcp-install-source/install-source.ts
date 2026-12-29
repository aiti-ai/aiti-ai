/**
 * Download-source selection for recommended MCP servers: pick the faster npm
 * registry (npmmirror in mainland China, npmjs elsewhere), respect explicit
 * user configuration, and inject the chosen mirror into the server entry's
 * env when it is written to mcp.json. Pure: no Node APIs, so the client can use
 * `applyMcpInstallSourceToServer()` to build the same config the route will store.
 */

export type McpInstallSourceMode = "cn" | "official";
export type McpInstallSourceOrigin = "env" | "user-config" | "probe:mirror" | "probe:npmjs" | "probe:fallback";

export interface McpInstallSourceProfile {
  mode: McpInstallSourceMode;
  npmRegistry: string;
  playwrightDownloadHost?: string;
  source: McpInstallSourceOrigin;
}

export interface McpInstallSourceInstall {
  kind?: string;
  playwright?: boolean;
}

export interface McpInstallSourceResolveOptions {
  fetchImpl?: typeof fetch;
  env?: Readonly<Record<string, string | undefined>>;
  timeoutMs?: number;
  /** Current time in ms; tests can pin it. */
  now?: number;
}

export const MCP_NPMJS_REGISTRY = "https://registry.npmjs.org/";
export const MCP_NPMMIRROR_REGISTRY = "https://registry.npmmirror.com/";
export const MCP_PLAYWRIGHT_CN_HOST = "https://cdn.npmmirror.com/binaries/playwright";
export const MCP_PLAYWRIGHT_DOWNLOAD_TIMEOUT_MS = "120000";

const PROBE_TIMEOUT_MS = 2500;
const INSTALL_SOURCE_CACHE_TTL_MS = 10 * 60_000;
const ENV_KEYS = [
  "AITI_MCP_MIRROR",
  "AITI_MCP_NPM_REGISTRY",
  "NPM_CONFIG_REGISTRY",
  "npm_config_registry",
  "AITI_PLAYWRIGHT_DOWNLOAD_HOST",
  "PLAYWRIGHT_DOWNLOAD_HOST",
  "PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST",
] as const;

interface InstallSourceCacheEntry {
  key: string;
  at: number;
  profile: McpInstallSourceProfile;
}

let installSourceCache: InstallSourceCacheEntry | null = null;

/** Test hook: drop the in-memory probe result. */
export function resetMcpInstallSourceCacheForTest(): void {
  installSourceCache = null;
}

function trimEnv(value: string | undefined): string {
  return typeof value === "string" ? value.trim() : "";
}

function validRegistry(value: string): string | undefined {
  if (!value) return undefined;
  try {
    const parsed = new URL(value);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return undefined;
    if (parsed.search || parsed.hash) return undefined;
    const href = parsed.toString();
    return href.endsWith("/") ? href : `${href}/`;
  } catch {
    return undefined;
  }
}

function forcedMode(env: Readonly<Record<string, string | undefined>>): McpInstallSourceMode | undefined {
  const raw = trimEnv(env.AITI_MCP_MIRROR).toLowerCase();
  if (raw === "cn" || raw === "china" || raw === "mirror") return "cn";
  if (raw === "official" || raw === "global" || raw === "npmjs") return "official";
  return undefined;
}

function isCnRegistry(registry: string): boolean {
  try {
    const host = new URL(registry).hostname.toLowerCase();
    return host === "npmmirror.com" || host.endsWith(".npmmirror.com") || host.endsWith("taobao.org");
  } catch {
    return false;
  }
}

function playwrightHost(
  env: Readonly<Record<string, string | undefined>>,
  mode: McpInstallSourceMode,
): string | undefined {
  const explicit = trimEnv(
    env.AITI_PLAYWRIGHT_DOWNLOAD_HOST
      ?? env.PLAYWRIGHT_DOWNLOAD_HOST
      ?? env.PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST,
  );
  if (explicit) {
    try {
      const parsed = new URL(explicit);
      if (parsed.protocol === "http:" || parsed.protocol === "https:") return parsed.toString().replace(/\/+$/, "");
    } catch {
      /* invalid override falls back to the mode default */
    }
  }
  return mode === "cn" ? MCP_PLAYWRIGHT_CN_HOST : undefined;
}

function profileFor(
  registry: string,
  mode: McpInstallSourceMode,
  source: McpInstallSourceOrigin,
  env: Readonly<Record<string, string | undefined>>,
): McpInstallSourceProfile {
  const downloadHost = playwrightHost(env, mode);
  return {
    mode,
    npmRegistry: registry,
    ...(downloadHost ? { playwrightDownloadHost: downloadHost } : {}),
    source,
  };
}

function cacheKey(env: Readonly<Record<string, string | undefined>>): string {
  return ENV_KEYS.map((key) => trimEnv(env[key])).join("\u0000");
}

async function probeRegistry(
  base: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<number | null> {
  const started = Date.now();
  try {
    const res = await fetchImpl(`${base}-/ping`, {
      redirect: "follow",
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    await res.text();
    return Date.now() - started;
  } catch {
    return null;
  }
}

/**
 * Chooses the npm registry and mirror settings for recommended MCP installs.
 * Precedence: AITI_MCP_NPM_REGISTRY / user npm registry (respected as-is) →
 * AITI_MCP_MIRROR=cn|official → latency probe of npmmirror vs npmjs.
 */
export async function resolveMcpInstallSource(options: McpInstallSourceResolveOptions = {}): Promise<McpInstallSourceProfile> {
  const env = options.env ?? {};
  const now = options.now ?? Date.now();
  const key = cacheKey(env);
  if (installSourceCache && installSourceCache.key === key && now - installSourceCache.at < INSTALL_SOURCE_CACHE_TTL_MS && now >= installSourceCache.at) {
    return installSourceCache.profile;
  }

  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? PROBE_TIMEOUT_MS;
  const mode = forcedMode(env);

  let profile: McpInstallSourceProfile;
  const explicitRegistry = validRegistry(trimEnv(env.AITI_MCP_NPM_REGISTRY));
  const userRegistry = validRegistry(trimEnv(env.NPM_CONFIG_REGISTRY) || trimEnv(env.npm_config_registry));

  if (explicitRegistry !== undefined) {
    profile = profileFor(explicitRegistry, mode ?? (isCnRegistry(explicitRegistry) ? "cn" : "official"), "env", env);
  } else if (userRegistry !== undefined) {
    profile = profileFor(userRegistry, mode ?? (isCnRegistry(userRegistry) ? "cn" : "official"), "user-config", env);
  } else if (mode === "cn") {
    profile = profileFor(MCP_NPMMIRROR_REGISTRY, "cn", "env", env);
  } else if (mode === "official") {
    profile = profileFor(MCP_NPMJS_REGISTRY, "official", "env", env);
  } else {
    const [npmjsMs, mirrorMs] = await Promise.all([
      probeRegistry(MCP_NPMJS_REGISTRY, fetchImpl, timeoutMs),
      probeRegistry(MCP_NPMMIRROR_REGISTRY, fetchImpl, timeoutMs),
    ]);
    if (npmjsMs === null && mirrorMs === null) {
      profile = profileFor(MCP_NPMJS_REGISTRY, "official", "probe:fallback", env);
    } else if (npmjsMs === null) {
      profile = profileFor(MCP_NPMMIRROR_REGISTRY, "cn", "probe:mirror", env);
    } else if (mirrorMs === null) {
      profile = profileFor(MCP_NPMJS_REGISTRY, "official", "probe:npmjs", env);
    } else if (mirrorMs < npmjsMs) {
      profile = profileFor(MCP_NPMMIRROR_REGISTRY, "cn", "probe:mirror", env);
    } else {
      profile = profileFor(MCP_NPMJS_REGISTRY, "official", "probe:npmjs", env);
    }
  }

  installSourceCache = { key, at: now, profile };
  return profile;
}

/** Environment variables injected into an npm-installed recommended MCP server. */
export function mcpInstallSourceEnv(
  profile: McpInstallSourceProfile,
  options: { playwright?: boolean } = {},
): Record<string, string> {
  const env: Record<string, string> = {
    npm_config_registry: profile.npmRegistry,
    npm_config_update_notifier: "false",
  };
  if (options.playwright && profile.playwrightDownloadHost) {
    env.PLAYWRIGHT_DOWNLOAD_HOST = profile.playwrightDownloadHost;
    env.PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT = MCP_PLAYWRIGHT_DOWNLOAD_TIMEOUT_MS;
  }
  return env;
}

/** The server config with the mirror env merged in (catalog env wins on conflicts). */
export function applyMcpInstallSourceToServer(
  server: Record<string, unknown>,
  install: McpInstallSourceInstall | undefined,
  profile: McpInstallSourceProfile | null | undefined,
): Record<string, unknown> {
  const cloned: Record<string, unknown> = { ...server };
  if (!profile || install?.kind !== "npm") return cloned;
  const existing: Record<string, string> = {};
  if (server.env && typeof server.env === "object" && !Array.isArray(server.env)) {
    for (const [key, value] of Object.entries(server.env)) {
      if (typeof value === "string") existing[key] = value;
    }
  }
  cloned.env = {
    ...mcpInstallSourceEnv(profile, { playwright: install.playwright === true }),
    ...existing,
  };
  return cloned;
}
