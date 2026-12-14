import {
  createAgentSessionServices,
  getAgentDir,
  SettingsManager,
  type InlineExtension,
  type ModelRuntime,
} from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { rememberProviderModels } from "./deferred-provider-models.ts";
import { serializeByKey } from "./key-serializer.ts";
import { llamaCppExtension } from "./pi-sdk-internals.ts";
import { getProjectTrustStatus, projectTrustReloadOptions } from "./project-trust.ts";
import { replayImageProviders } from "./image-generation.ts";
import { openRouterImageApiProvider, OPENROUTER_PROVIDER } from "./image-openrouter-api.ts";

/**
 * ModelRuntime that also includes providers registered by extensions (an
 * extension that calls `registerProvider` / `createProvider` during resource
 * loading). A bare `ModelRuntime.create()` only knows built-in providers plus
 * models.json, so extension-registered providers were invisible to the
 * provider-listing and auth routes.
 *
 * The agent dir acts as cwd so project-local extensions stay out; global
 * package extensions always load. Every call runs every extension factory, so
 * routes that only read the runtime use `getModelRuntimeWithExtensions()`.
 * The OAuth login stream and the catalog refresh build their own: `login()`
 * and a network `refresh()` change the runtime they run on, for seconds.
 */
/**
 * Replays image providers that extensions registered through
 * `ctx.core.registerImageProvider()` (lib/image-generation.ts). The SDK builds a
 * fresh runtime on TTL expiry and `/reload`, so the ledger must be re-applied
 * here — the same shape as llamaCppExtension, one layer up.
 */
const imageProvidersExtension: InlineExtension = {
  name: "pi-web:image-providers",
  builtin: true,
  async factory(pi) {
    const replayed = replayImageProviders(pi as unknown as { registerProvider: (name: string, config: never) => void });
    if (replayed > 0) console.log(`[pi-web] replayed ${replayed} extension-registered image provider(s)`);
    // pi's built-in `openrouter-images` posts to chat/completions, which OpenRouter's
    // dedicated image models reject (404 "use /api/v1/images"). Register a sibling
    // provider that speaks the image endpoint so those models are usable.
    try {
      pi.registerProvider(OPENROUTER_PROVIDER, openRouterImageApiProvider() as never);
    } catch (e) {
      console.warn("[pi-web] openrouter image-api provider registration failed:", e);
    }
  },
};

export async function createModelRuntimeWithExtensions(): Promise<ModelRuntime> {
  const agentDir = getAgentDir();
  const services = await createAgentSessionServices({
    cwd: agentDir,
    agentDir,
    resourceLoaderOptions: {
      extensionFactories: [llamaCppExtension, imageProvidersExtension],
      // Only ModelRuntime is needed here; skip scanning skills/prompts/themes/context files.
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
  });
  await rememberProviderModels(services.modelRuntime);
  return services.modelRuntime;
}

/**
 * Build a SettingsManager for `cwd` honoring project trust, without loading
 * extensions or scanning skills/prompts/themes. Trusted by the folder's
 * decision, as a session's settings are (`startRpcSession()`).
 */
export function createSettingsManagerForCwd(cwd: string, agentDir = getAgentDir()): SettingsManager {
  return SettingsManager.create(cwd, agentDir, { projectTrusted: getProjectTrustStatus(cwd, agentDir).trusted });
}

/**
 * Whether `cwd` is trusted and declares project-local extensions or packages
 * that require a per-cwd extension load instead of reusing the shared runtime.
 */
export function hasProjectExtensionOverrides(cwd: string, settingsManager: SettingsManager): boolean {
  if (!cwd || !settingsManager.isProjectTrusted()) return false;
  const project = settingsManager.getProjectSettings();
  if (project.extensions && project.extensions.length > 0) return true;
  if (project.packages && project.packages.length > 0) return true;
  // cwd comes from the request: normalize it and keep the probe inside that root.
  const root = resolve(cwd);
  const probe = join(root, ".pi", "extensions");
  if (!probe.startsWith(root.endsWith(sep) ? root : root + sep)) return false;
  return existsSync(probe);
}

/**
 * Return the extension-loaded ModelRuntime for `cwd`.
 *
 * Folders without trusted project extensions/packages reuse the process-shared
 * runtime (`getModelRuntimeWithExtensions()`), which refreshes `models.json`,
 * `auth.json`, and `models-store.json` offline without re-importing extensions
 * or clearing the SDK's single-cwd extension cache across folders.
 */
export async function getModelRuntimeForCwd(
  cwd: string,
  settingsManager: SettingsManager,
  agentDir = getAgentDir(),
): Promise<ModelRuntime> {
  if (!hasProjectExtensionOverrides(cwd, settingsManager)) {
    return getModelRuntimeWithExtensions();
  }
  const trustReloadOptions = projectTrustReloadOptions(cwd, agentDir);
  const services = await createAgentSessionServices({
    cwd,
    agentDir,
    settingsManager,
    resourceLoaderOptions: {
      extensionFactories: [llamaCppExtension],
      noSkills: true,
      noPromptTemplates: true,
      noThemes: true,
      noContextFiles: true,
    },
    ...(trustReloadOptions ? { resourceLoaderReloadOptions: trustReloadOptions } : {}),
  });
  await rememberProviderModels(services.modelRuntime);
  return services.modelRuntime;
}

/**
 * The options pi's TUI passes to `ModelRuntime.login()`. Sign in with ChatGPT
 * (the `openai` provider's OAuth) refuses to start without this installation's
 * device ID; pi creates it on first use and keeps it as `deviceId` in the
 * global settings.json, so the TUI and Pi Web sign in as the same host.
 * `flush()` waits for that first write.
 */
export function createLoginOptions(agentDir = getAgentDir()) {
  const settingsManager = SettingsManager.create(agentDir, agentDir);
  return {
    options: { getDeviceId: () => settingsManager.getOrCreateDeviceId() },
    flush: () => settingsManager.flush(),
  };
}

interface SharedModelRuntime {
  agentDir: string;
  runtime: Promise<ModelRuntime>;
  /** This entry's refresh queue, so a refresh stuck in an extension holds no later entry. */
  queueKey: string;
}

declare global {
  var __piWebSharedModelRuntime: SharedModelRuntime | undefined;
}

// Pi Web's own plugin changes and reloads invalidate the entry
// (`invalidateModelRuntimeWithExtensions()`), which is the only rebuild trigger.
// There is deliberately no timer: every build re-imports every extension with
// `moduleCache: false` (13 s with 11 extensions, #1465), and an extension that
// holds a process-wide resource (one loopback proxy per module instance, for
// example) leaks one per build unless it shares the resource process-wide. A
// change made outside Pi Web (`pi install` from a terminal, an edited extension
// file) shows once something drops the entry: `/reload`, a plugin action, or a
// session's reload. Dropping the timer gave up only those recoveries.
const REFRESH_QUEUE_KEY: symbol = Symbol.for("pi-web:shared-model-runtime-refresh");

/**
 * One extension-loaded runtime per agent dir, shared by the routes that only
 * read it: the provider lists, the Models switches, the logout and API-key
 * provider lookups and MCP Test's provider token (#1226).
 *
 * Building one runs every extension, and the SDK keeps its extension factory
 * cache for one cwd only, so a build at the agent dir after a session's build
 * at its project re-imports every extension and blocks the event loop while
 * it does. Only the extension registrations are reused: each call refreshes
 * the runtime offline, which reads models.json, auth.json and
 * models-store.json again, so auth status is as fresh as a new runtime's.
 * Extensions changed outside Pi Web show once the entry expires; Pi Web's own
 * plugin changes and reloads call `invalidateModelRuntimeWithExtensions()`.
 */
export async function getModelRuntimeWithExtensions(): Promise<ModelRuntime> {
  const agentDir = getAgentDir();
  let entry = globalThis.__piWebSharedModelRuntime;
  if (!entry || entry.agentDir !== agentDir) {
    entry = buildSharedModelRuntime(agentDir);
    globalThis.__piWebSharedModelRuntime = entry;
  }
  // Awaited outside the queue: a build stuck in an extension factory (the SDK
  // awaits each one with no timeout) would otherwise hold every later call,
  // even after invalidation.
  const shared = await entry.runtime;
  // One refresh at a time, each started after its caller asked. When two
  // overlap, the SDK keeps only the later availability pass, and the earlier
  // caller returned the auth status from before both: a key saved a moment
  // ago still read as missing.
  return serializeByKey(REFRESH_QUEUE_KEY, entry.queueKey, async () => {
    await shared.refresh({ allowNetwork: false });
    await rememberProviderModels(shared);
    return shared;
  });
}

function buildSharedModelRuntime(agentDir: string): SharedModelRuntime {
  const entry: SharedModelRuntime = {
    agentDir,
    runtime: createModelRuntimeWithExtensions(),
    // A refresh runs extension providers' refreshModels(), which the SDK awaits
    // with no timeout: one stuck there blocks only this entry's queue, and the
    // entry after an invalidation starts its own.
    queueKey: `${agentDir}\0${randomUUID()}`,
  };
  entry.runtime.then(undefined, () => {
    // A failed build is not kept: the next caller tries again.
    if (globalThis.__piWebSharedModelRuntime === entry) globalThis.__piWebSharedModelRuntime = undefined;
  });
  return entry;
}

/** Build the shared runtime again on its next use, after the extension set may have changed. */
export function invalidateModelRuntimeWithExtensions(): void {
  globalThis.__piWebSharedModelRuntime = undefined;
}
