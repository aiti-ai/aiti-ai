/**
 * aiti-omp-agent — omp（oh-my-pi）fork RPC spawn 后端（拆分自 aiti-pi-agent，专一 omp）。
 *
 * 每个会话 = 一个独立 `omp --mode rpc` 子进程（bun 解释）。omp 是 pi 的超集 fork：
 * ready 握手 / get_state（contextUsage·dumpTools·sessionId·sessionFile）/ get_messages /
 * branch / host tools（set_host_tools·host_tool_call）/ login（get_login_providers·login）。
 * 引擎（线协议宿主 / spec / CLI 解析）来自共享层 fork-rpc/；omp 语义在 omp-handle.ts。
 *
 *   omp-spawn  order=30  "Oh My Pi (omp.sh)"  （bun 解释 omp，未装时注册照常、
 *                                             createSession 报清晰安装指引）
 */

import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { OmpSpawnHandle, OMP_SPEC, type AgentStarterLike, type AttachedChildOptions } from "./omp-handle.ts";
import { capabilitiesFor } from "./fork-rpc/spec.ts";
import {
  ensureGatewayToken,
  gatewayEnvFor,
  gatewayModelEntries,
  gatewayModelRef,
  isGatewayModel,
} from "./gateway-model-group.ts";
import { resolveForkCli } from "./fork-rpc/cli-resolve.ts";
import { spawnEnvFeature, spawnDisplayEnvFeature, spawnCommandFeature, spawnArgsPrefixFeature, captureSpawnEnvFeatures, spawnFeatureI18nEn } from "@aiti-ai/ext-shared/agent-spawn-env";
import { hostToolsAllowFeature, hostToolsAllowFeatureI18nEn } from "@aiti-ai/ext-shared/host-tools-allow";
import type { LaunchOverride } from "@aiti-ai/ext-shared/agent-spawn-env";
import { createSessionRecycleApi } from "@aiti-ai/ext-shared/session-recycle";
import { wireBridgeHostTools } from "./host-tools-bridge.ts";

interface SessionCapabilitiesLike extends Record<string, boolean> {}

/** 会话 recycle（D8）：存量 OmpSpawnHandle 升级到当前扩展代码。
 *  ⚠ omp 无 --session-id，重建即新会话（记档 id 保留；仅 dispose 语义）。 */
let recycleApi: ReturnType<typeof createSessionRecycleApi> | null = null;

// ── Model Gateway (docs/aiti-model-gateway-newsession-integration-plan.md) ──
// omp is a pi fork: PI_MODELS_JSON redirects its model catalog, so a gateway-shaped
// models.json (every pi model, served by the local gateway) keeps omp's own picker
// consistent with the host's.

function ompGatewayBaseUrl(): string {
  const port = process.env.PORT || "3000";
  const basePath = (process.env.PI_WEB_BASE_PATH || "").replace(/\/+$/, "");
  return `http://127.0.0.1:${port}${basePath}/api/extensions/aiti-model-gateway`;
}

let piModelsCache: { at: number; models: unknown } | null = null;

/** Advanced per-model fields the fork understands (kept verbatim from models.json). */
function advancedFields(m: any): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (m?.name) out.name = String(m.name);
  for (const k of ["contextWindow", "maxTokens", "reasoning", "input", "cost", "compat", "samplingParams"]) {
    if (m?.[k] !== undefined) out[k] = m[k];
  }
  return out;
}

/** pi model catalog for the picker (host model runtime first, models.json fallback). */
async function readPiModels(): Promise<unknown> {
  if (piModelsCache && Date.now() - piModelsCache.at < 30_000) return piModelsCache.models;

  // models.json first: it is the source of truth and carries the advanced config
  // (contextWindow / maxTokens / reasoning / input) the CLIs need.
try {
  try {
    const agentDir = process.env.PI_CODING_AGENT_DIR || `${process.env.HOME || ""}/.pi/agent`;
    const file = join(agentDir, "models.json");
    if (!existsSync(file)) return [];
    const models = JSON.parse(readFileSync(file, "utf8"));
    piModelsCache = { at: Date.now(), models };
    return models;
  } catch {
    return [];
  }
  } catch { /* fall through to the host runtime */ }
  try {
    const all = (globalThis as any).__piModelRuntime?.getAll?.();
    if (Array.isArray(all) && all.length) {
      const models = all.map((m: any) => ({ provider: m.provider, id: m.id, name: m.name }));
      piModelsCache = { at: Date.now(), models };
      return models;
    }
  
  } catch { /* no catalog available */ }
  return [];
}

/**
 * Start omp; a "gateway:<ref>" selection redirects its catalog + env to the gateway.
 * Token failure → native start (fail-soft).
 */
async function startOmpWithGateway(
  options: { sessionId?: string; cwd?: string; model?: { provider: string; id: string } },
  spec: any,
): Promise<OmpSpawnHandle> {
  if (!isGatewayModel(options.model?.id)) return OmpSpawnHandle.start(options as never, spec);
  const base = ompGatewayBaseUrl();
  const cacheDir = process.env.AITI_OMP_CACHE_DIR || `${process.env.HOME || ""}/.cache/aiti-omp`;
  mkdirSync(cacheDir, { recursive: true });
  const token = await ensureGatewayToken({ baseUrl: base, cacheDir, name: "omp-agent", subject: "agent" }).catch(() => null);
  if (!token) {
    console.warn("[aiti-omp-agent] gateway model selected but token unavailable — starting native");
    return OmpSpawnHandle.start(options as never, spec);
  }
  const ref = gatewayModelRef(String(options.model?.id));
  const env = gatewayEnvFor({ baseUrl: base, token, family: "openai", modelRef: ref });
  // omp ignores PI_MODELS_JSON (measured: zero references in its bundle) and reads
  // models.json from PI_CODING_AGENT_DIR. Build an isolated agent home: symlink the user's
  // config entries through (settings/skills/AGENTS preserved) and drop a gateway catalog
  // plus auth copy on top.
  const userAgentDir = process.env.PI_CODING_AGENT_DIR || `${process.env.HOME || ""}/.pi/agent`;
  const home = join(cacheDir, "gw-agent-home");
  try {
    mkdirSync(home, { recursive: true });
    for (const name of readdirSync(userAgentDir)) {
      if (name === "models.json") continue; // ours wins
      const target = join(home, name);
      if (!existsSync(target)) {
        try { symlinkSync(join(userAgentDir, name), target); } catch { /* cross-device / exists */ }
      }
    }
    const models = (await readPiModels()) as any;
    // Array, not a map: bare model ids collide across providers (glm-5.3 exists in
    // several), and keying by id silently dropped all but the last one.
    const catalog: any[] = [];
    const push = (prov: string, m: any) => {
      if (!m?.id) return;
      const entry: Record<string, unknown> = {
        id: `${prov}/${m.id}`,
        // The fork indexes models by NAME as well: several providers ship a model called
        // "GLM-5.3", and duplicates silently collapsed (79 → 60). Keep names unique.
        name: `${prov}/${m.id}`,
        ...(Number.isFinite(m.contextWindow) ? { contextWindow: m.contextWindow } : {}),
        ...(Number.isFinite(m.maxTokens) ? { maxTokens: m.maxTokens } : {}),
        ...(m.reasoning ? { reasoning: true } : {}),
        ...(Array.isArray(m.input) ? { input: m.input } : {}),
      };
      catalog.push(entry); // ids keep the provider prefix so the gateway resolves exactly
    };
    if (Array.isArray(models)) { for (const m of models) if (m?.provider) push(String(m.provider), m); }
    else if (models?.providers) {
      for (const [prov, cfg] of Object.entries(models.providers as Record<string, any>)) {
        for (const m of ((cfg as any)?.models ?? [])) push(prov, m);
      }
    }
    writeFileSync(join(home, "models.json"), JSON.stringify({
      providers: {
        gateway: {
          baseUrl: `${base}/v1`,
          api: "openai-completions",
          apiKey: token,
          models: catalog,
        },
      },
    }, null, 2), "utf8");
    // The fork persists its model registry in models.db / models.yml and only imports
    // models.json on first init — a regenerated catalog is otherwise ignored (measured:
    // 79 models → 60 stale entries). Drop the caches so every spawn re-imports ours.
    for (const stale of ["models.db", "models.db-shm", "models.db-wal", "models.yml", "agent.db", "agent.db-shm", "agent.db-wal"]) {
      try { rmSync(join(home, stale), { force: true }); } catch { /* absent */ }
    }
    env.PI_CODING_AGENT_DIR = home;
  } catch (e) {
    console.warn("[aiti-omp-agent] gateway agent-home write failed:", e instanceof Error ? e.message : e);
  }
  return OmpSpawnHandle.start({
    ...options,
    // catalog ids carry the full pi ref under the single "gateway" provider
    model: { provider: "gateway", id: ref },
    env: { ...(options as any).env, ...env },
  } as never, spec);
}
/** Provider object captured at startup — rescanBackends flips the availability
 *  snapshot in place (same identity keeps the wireB4Rebind/withHostTools closures)
 *  and re-registers it. */
let ompProviderRef: Record<string, unknown> | null = null;

export default {
  id: "aiti-omp-agent",
  name: "Oh My Pi (omp 子进程后端)",
  icon: "icons/git-branch.svg",

  features: [spawnEnvFeature("Omp"), spawnDisplayEnvFeature("Omp"), spawnCommandFeature("Omp"), spawnArgsPrefixFeature("Omp"), hostToolsAllowFeature("Omp")],


  ui: {
    // English manifest-text overrides (name/description/feature labels); zh source lives in the manifest.
    i18n: {
      en: {
        ...spawnFeatureI18nEn(),
        ...hostToolsAllowFeatureI18nEn(),
        "ext.displayName": "Oh My Pi (omp subprocess backend)",
      },
    },
  },

  server: {
    startup(ctx: {
      /** 跨扩展服务 slot（P2 协议委托；缺省=旧宿主降级）。 */
      services?: { provide<T>(key: string, impl: T): () => void };
      /** A03/B4：宿主 core（rebindSessionBackend 换绑通道；旧宿主缺席降级）。 */
      core?: { rebindSessionBackend?: (oldId: string, newId: string) => boolean };
      sessionProviders: {
        register(provider: {
          type: string;
          label: string;
          order?: number;
          agentKey?: string;
          maxCapabilities: SessionCapabilitiesLike;
          available?: boolean;
          installHint?: string;
          /** Opt-in: host the agent in a detachable wrapper (survives pi-web restarts). */
          detachable?: boolean;
          createSession(options: {
            sessionId?: string;
            cwd?: string;
            model?: { provider: string; id: string };
            env?: Record<string, string>;
            /** Host-injected process strategy (pi-web core agent-starter). */
            agentStarter?: AgentStarterLike;
            /** Host recovery: adopt a live process instead of spawning (detached sessions). */
            attached?: AttachedChildOptions;
          }): Promise<OmpSpawnHandle>;
        }): string;
      };
    }) {
      captureSpawnEnvFeatures((ctx as any)?.features ?? null); // D1：spawn.env feature 捕获
      const spec = OMP_SPEC;
      // Availability probe (dropdown grey-out): snapshot flips on rescanBackends.
      const ompCli = resolveForkCli(spec);
      const ompReady = Boolean(ompCli);
      // P2 host tools：omp 会话 ready 后把桥的 aiti_* 工具注册为宿主工具（失败静默降级）。
      const withHostTools = (h: OmpSpawnHandle): OmpSpawnHandle => {
        if (h.spec.commands.hasHostTools) {
          void h.whenReady.then(() => wireBridgeHostTools(h)).catch(() => {});
        }
        return h;
      };
      // B4 换绑（docs/aiti-omp-agent-id-rebind-design.md）：omp 进程生成真实落盘 id，
      // get_state 读回（rpcSessionId）后为 handle 增挂别名键——recycle/resume 用真 id。
      // 时序约束：prompt 受理前的就绪窗口内完成；未读回/宿主不支持 → 维持占位语义（现状）。
      const wireB4Rebind = (
        hPromise: Promise<OmpSpawnHandle>,
        options: { sessionId?: string },
      ): Promise<OmpSpawnHandle> => {
        void (async () => {
          try {
            const handle = await hPromise;
            if (!ctx.core?.rebindSessionBackend) {
              console.log("[aiti-omp-agent] B4 rebind skipped：宿主 core 无 rebindSessionBackend（旧宿主）");
              return;
            }
            for (let i = 0; i < 40 && !handle.rpcSessionId; i++) {
              await new Promise((r) => setTimeout(r, 500));
            }
            const recordId = (options.sessionId ?? "").trim() || handle.id; // 宿主未下传时 = 适配器自生成的记档 id
            const realId = handle.rpcSessionId;
            if (!recordId || !realId || realId === recordId) {
              console.log(`[aiti-omp-agent] B4 rebind skip：record=${recordId ? "有" : "无"} real=${realId ? "有" : "无"}`);
              return;
            }
            const ok = ctx.core.rebindSessionBackend(recordId, realId);
            console.log(`[aiti-omp-agent] B4 rebind ${recordId.slice(0, 8)}… → ${realId.slice(0, 8)}…: ${ok}`);
            if (ok) {
              try { (globalThis as any).__piPageEvents?.publish("aiti-omp-agent:rebind", { from: recordId, to: realId }); } catch { /* 总线缺席：draft 行自然过期 */ }
            }
          } catch (e: any) {
            console.log("[aiti-omp-agent] B4 rebind error:", String(e?.message ?? e).slice(0, 120));
          }
        })();
        return hPromise;
      };
      // provider 对象存模块级 ref：rescanBackends 原地翻转 available 快照后重新 register
      //（同对象身份 → wireB4Rebind/withHostTools 闭包保持）
      const ompProvider = {
        type: `${spec.id}-spawn`,
        label: spec.label,
        order: spec.order,
        agentKey: spec.agentKey,
        reapable: true, // CLI process spawned by pi-web (idle reap, E6)
        // Model Gateway: rpc — verified end to end (the fork reads models.json from
        // PI_CODING_AGENT_DIR, which we redirect to a generated gateway catalog).
        maxCapabilities: { ...capabilitiesFor(spec), gateway: "rpc" as const },
        // The core may host this backend's process in a detachable wrapper; the
        // handle adopts the live process on reattach (see OmpSpawnHandle.attach).
        detachable: true,
        // NO ownsFile here yet: omp's CLI lacks --session-id, so a claimed file
        // could not be RESUMED through this provider — a reopen would spawn a
        // fresh session (history diverges from the file). Add ownsFile only once
        // omp grows resume-by-id; until then a reaped omp wrapper can still fall
        // through to the core's local-runtime path (known limitation).
        // Availability snapshot: false = CLI missing → dropdown entry greyed out
        ...(ompReady ? {} : { available: false as const, installHint: "bun install -g @oh-my-pi/pi-coding-agent (bun ≥ 1.3.14, or OMP_CLI env)" }),
        // Model Gateway: pi model group in the picker (omp is a pi fork → "rpc" posture:
        // set_model forwards any ref per turn; PI_MODELS_JSON redirect makes its own
        // catalog consistent too).
        listModels: async () => gatewayModelEntries(await readPiModels()),
        createSession: (options) =>
          options.attached
            ? OmpSpawnHandle.attach(options.attached, spec).then(withHostTools)
            : wireB4Rebind(startOmpWithGateway(options, spec).then(withHostTools), options),
      };
      ompProviderRef = ompProvider;
      ctx.sessionProviders.register(ompProvider);
      // P2 协议委托：launch 服务（omp 单 fork）。
      ctx.services?.provide?.("aiti-omp-agent.launch", {
        agentKey: "omp",
        capabilities: capabilitiesFor(spec),
        members: [{ name: spec.id, label: spec.label }],
        createSessionFromLaunch: (launch: LaunchOverride, options: { sessionId?: string; cwd?: string; env?: Record<string, string> }) => {
          return wireB4Rebind(OmpSpawnHandle.start({ ...options, launchOverride: launch }, spec).then(withHostTools), options);
        },
      });
      const cli = resolveForkCli(spec);
      console.log(`[omp-spawn] registered: ${spec.id}-spawn (${spec.id}: ${cli ? cli.origin : "未找到——条目灰显 + 安装提示，rescan 可重查"})`);
    },

    /** Backend rescan (POST /api/session-backends/rescan): re-run the availability
     *  probe — a CLI installed after host boot lights up without a restart; missing
     *  stays greyed out with the install hint. Flips the snapshot on the startup
     *  provider object (same closures) and re-registers it. */
    rescanBackends(ctx: { sessionProviders: { register(provider: unknown): string } }) {
      if (!ompProviderRef) return;
      const cli = resolveForkCli(OMP_SPEC);
      const ready = Boolean(cli);
      const p = ompProviderRef as { available?: boolean; installHint?: string };
      if (ready) {
        delete p.available;
        delete p.installHint;
      } else {
        p.available = false;
        p.installHint = "bun install -g @oh-my-pi/pi-coding-agent (bun ≥ 1.3.14, or OMP_CLI env)";
      }
      const key = (ctx.sessionProviders as { register(provider: unknown): string }).register(ompProviderRef);
      console.log(`[omp-spawn] rescan: ${ready ? "available" : "not installed"} (${key})`);
      return ready ? { registered: [key] } : { unavailable: [key] };
    },

    /** 会话 recycle（/session/recycle）：存量 handle 升级到当前扩展代码（D8）。 */
    async api(req: Request, ctx: { path: string[]; method: string }) {
      return recycleApi ? await recycleApi(req, ctx) : null;
    },
  },
};