import { stat } from "fs/promises";
import { resolve } from "path";
import { type ModelRuntime } from "@earendil-works/pi-coding-agent";
import { getAllowedFileRoots, isExistingFilePathAllowed } from "@/lib/file-access";
import { invalidateModelsCache } from "@/lib/models-cache";
import { getModelRuntimeWithExtensions } from "@/lib/model-runtime";
import { withDeferredProviderModels } from "@/lib/deferred-provider-models";
import { readModelsConfig, getModelsConfigPath } from "@/lib/models-config-store";
import { customProviderIds } from "@/lib/enabled-models-runtime";
import { comboModelEntries, mergeComboModels } from "@/lib/model-visibility";
import {
  isModelDisabled,
  mutateDisabledModels,
  readDisabledModels,
  staleDisabledPatterns,
  writeDisabledModels,
} from "@/lib/models-disabled";

export const dynamic = "force-dynamic";

/**
 * Model enable/disable API (the panel's model list card).
 *
 *   POST /api/models/disabled → { allEnabled, disabled, stalePatterns, enabledTotal,
 *                                  availableTotal, providers, settingsPath, editable }
 *   PUT  /api/models/disabled → { op: "provider" | "models" | "clear" | "prune" | "resync", ... } → view
 *
 * The stored setting is a denylist inside models.json (`disabledModels`): every model is
 * enabled by default, only entries the user turned off are listed. Disabled models leave the
 * selector and session lists, but combo member resolution still sees them.
 */

interface DisabledProviderView {
  id: string;
  name: string;
  kind: "builtin" | "custom";
  enabledCount: number;
  models: { id: string; name: string; ref: string; enabled: boolean; contextWindow?: number }[];
}

interface DisabledView {
  allEnabled: boolean;
  disabled: string[];
  stalePatterns: string[];
  enabledTotal: number;
  availableTotal: number;
  providers: DisabledProviderView[];
  settingsPath: string;
  editable: boolean;
}

function providerNameMap(runtime: ModelRuntime): Map<string, string> {
  const names = new Map<string, string>();
  for (const provider of runtime.getProviders()) {
    if (provider?.id) names.set(provider.id, provider.name || provider.id);
  }
  return names;
}

function modelKey(model: { provider: string; id: string }): string {
  return `${model.provider}:${model.id}`;
}

interface ListedModel { id: string; name: string; provider: string; contextWindow?: number }

/** All models the selector can show: live runtime (extension providers included) + combo virtual models. */
async function listAllModels(runtime: ModelRuntime): Promise<ListedModel[]> {
  const available = await runtime.getAvailable();
  const providersCfg = (readModelsConfig().providers ?? {}) as Record<string, unknown>;
  const merged = mergeComboModels(available, comboModelEntries(providersCfg));
  const seen = new Set<string>();
  return merged
    .filter((model) => {
      const key = modelKey(model);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .map((model) => {
      const source = available.find((m) => m.provider === model.provider && m.id === model.id);
      return {
        id: model.id,
        name: model.name || model.id,
        provider: model.provider,
        ...(source && typeof source.contextWindow === "number" ? { contextWindow: source.contextWindow } : {}),
      };
    });
}

async function buildView(): Promise<DisabledView> {
  const disabled = readDisabledModels();
  const runtime = withDeferredProviderModels(await getModelRuntimeWithExtensions());
  const models = await listAllModels(runtime);
  const names = providerNameMap(runtime);
  const custom = customProviderIds(runtime);
  const providersCfg = (readModelsConfig().providers ?? {}) as Record<string, Record<string, unknown>>;

  const byProvider = new Map<string, { id: string; name: string; kind: "builtin" | "custom"; models: DisabledProviderView["models"] }>();
  for (const model of models) {
    const providerId = model.provider;
    if (!providerId) continue;
    let entry = byProvider.get(providerId);
    if (!entry) {
      const cfgName = typeof providersCfg[providerId]?.name === "string" ? String(providersCfg[providerId].name) : "";
      entry = {
        id: providerId,
        name: cfgName || names.get(providerId) || providerId,
        kind: custom.has(providerId) ? "custom" : "builtin",
        models: [],
      };
      byProvider.set(providerId, entry);
    }
    entry.models.push({
      id: model.id,
      name: model.name || model.id,
      ref: `${providerId}/${model.id}`,
      enabled: !isModelDisabled(disabled, providerId, model.id),
      ...(typeof model.contextWindow === "number" ? { contextWindow: model.contextWindow } : {}),
    });
  }

  const providers = [...byProvider.values()]
    .sort((a, b) => a.id.localeCompare(b.id))
    .map((entry) => ({
      ...entry,
      enabledCount: entry.models.filter((model) => model.enabled).length,
    }));

  return {
    allEnabled: disabled.length === 0,
    disabled,
    stalePatterns: staleDisabledPatterns(disabled, models),
    enabledTotal: providers.reduce((sum, provider) => sum + provider.enabledCount, 0),
    availableTotal: providers.reduce((sum, provider) => sum + provider.models.length, 0),
    providers,
    settingsPath: getModelsConfigPath(),
    editable: true,
  };
}

async function resolveCwd(raw: string | null): Promise<{ cwd: string } | { error: Response }> {
  if (!raw) return { cwd: process.cwd() };
  const cwd = resolve(raw);
  let cwdStat;
  try {
    cwdStat = await stat(cwd);
  } catch {
    return { error: Response.json({ error: `Directory does not exist: ${cwd}` }, { status: 400 }) };
  }
  if (!cwdStat.isDirectory()) {
    return { error: Response.json({ error: `Not a directory: ${cwd}` }, { status: 400 }) };
  }
  const allowedRoots = await getAllowedFileRoots();
  if (!isExistingFilePathAllowed(cwd, allowedRoots)) {
    return { error: Response.json({ error: "Access denied" }, { status: 403 }) };
  }
  return { cwd };
}

// GET /api/models/disabled?cwd= — kept for callers that cannot POST.
export async function GET(req: Request) {
  return disabledView(new URL(req.url).searchParams.get("cwd"));
}

// POST /api/models/disabled  body: { cwd? } — read path.
export async function POST(req: Request) {
  let bodyCwd: string | null = null;
  try {
    const body = (await req.json()) as { cwd?: unknown };
    if (typeof body.cwd === "string" && body.cwd.trim()) bodyCwd = body.cwd;
  } catch {
    // Empty/non-JSON body → default cwd
  }
  return disabledView(bodyCwd);
}

async function disabledView(requestedCwd: string | null): Promise<Response> {
  const resolved = await resolveCwd(requestedCwd);
  if ("error" in resolved) return resolved.error;
  try {
    return Response.json(await buildView());
  } catch (error) {
    return Response.json({ error: String(error) }, { status: 500 });
  }
}

interface DisabledRequest {
  cwd?: unknown;
  op?: unknown;
  provider?: unknown;
  refs?: unknown;
  enabled?: unknown;
  renames?: unknown;
}

function stringArray(value: unknown): string[] | null {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string")) return null;
  return value as string[];
}

export async function PUT(req: Request) {
  let body: DisabledRequest;
  try {
    body = (await req.json()) as DisabledRequest;
  } catch {
    return Response.json({ error: "Invalid JSON body" }, { status: 400 });
  }

  const op = body.op;
  if (op !== "provider" && op !== "models" && op !== "clear" && op !== "prune" && op !== "resync") {
    return Response.json({ error: "Invalid op" }, { status: 400 });
  }
  if (op !== "clear" && op !== "prune" && op !== "resync") {
    if (typeof body.enabled !== "boolean") {
      return Response.json({ error: "enabled must be a boolean" }, { status: 400 });
    }
    if (op === "provider" && (typeof body.provider !== "string" || !body.provider.trim())) {
      return Response.json({ error: "provider required" }, { status: 400 });
    }
  }
  if (op === "models" && !stringArray(body.refs)) {
    return Response.json({ error: "refs must be a string array" }, { status: 400 });
  }
  if (body.cwd !== undefined && typeof body.cwd !== "string") {
    return Response.json({ error: "Invalid cwd" }, { status: 400 });
  }
  const resolved = await resolveCwd(typeof body.cwd === "string" ? body.cwd : null);
  if ("error" in resolved) return resolved.error;

  const current = readDisabledModels();
  let result: { ok: true; patterns: string[] } | { ok: false; error: string };

  if (op === "clear") {
    result = writeDisabledModels([]);
  } else if (op === "prune") {
    const runtime = withDeferredProviderModels(await getModelRuntimeWithExtensions());
    const models = await listAllModels(runtime);
    const stale = new Set(staleDisabledPatterns(current, models));
    result = writeDisabledModels(current.filter((pattern) => !stale.has(pattern)));
  } else if (op === "resync") {
    const pairs = Array.isArray(body.renames)
      ? (body.renames as { from?: unknown; to?: unknown }[]).filter((pair) => typeof pair?.from === "string" && typeof pair?.to === "string")
      : [];
    const renames = new Map(pairs.map((pair) => [String(pair.from), String(pair.to)]));
    result = writeDisabledModels(current.map((pattern) => {
      for (const [from, to] of renames) {
        if (pattern.startsWith(`${from}/`)) return `${to}/${pattern.slice(from.length + 1)}`;
      }
      return pattern;
    }));
  } else if (op === "provider") {
    const provider = String(body.provider);
    if (body.enabled === false) {
      // Expand to explicit refs, one per model — the stored list never contains globs.
      const runtime = withDeferredProviderModels(await getModelRuntimeWithExtensions());
      const refs = (await listAllModels(runtime))
        .filter((model) => model.provider === provider)
        .map((model) => `${model.provider}/${model.id}`);
      result = mutateDisabledModels({ add: refs });
    } else {
      result = writeDisabledModels(current.filter((pattern) => !pattern.startsWith(`${provider}/`)));
    }
  } else {
    // models: refs are explicit `provider/modelId` strings.
    const refs = stringArray(body.refs) ?? [];
    result = body.enabled === false
      ? mutateDisabledModels({ add: refs })
      : writeDisabledModels(current.filter((pattern) => !refs.includes(pattern)));
  }

  if (!result.ok) return Response.json({ error: result.error }, { status: 500 });
  invalidateModelsCache();
  try {
    return Response.json(await buildView());
  } catch (error) {
    return Response.json({ error: String(error) }, { status: 500 });
  }
}
