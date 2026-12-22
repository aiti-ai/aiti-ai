/**
 * aiti-omp-agent — omp（oh-my-pi）fork RPC spawn 后端（拆分自 aiti-pi-agent，专一 omp）。
 *
 * 每个会话 = 一个独立 `omp --mode rpc` 子进程（bun 解释）。omp 是 pi 的超集 fork：
 * ready 握手 / get_state（contextUsage·dumpTools·sessionId·sessionFile）/ get_messages /
 * branch / host tools（set_host_tools·host_tool_call）/ login（get_login_providers·login）。
 * 引擎（线协议宿主 / spec / CLI 解析）来自共享层 fork-rpc/；omp 语义在 omp-handle.ts。
 *
 *   omp        order=30  "Oh My Pi (omp.sh)"  agentKey "omp"（导入行的家族；
 *                                             会话住 omp 自己的 ~/.omp/agent/sessions）
 */

import { dirname, join } from "node:path";
import { chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { modelsJsonPath } from "@aiti-ai/ext-shared/paths";
import { OmpSpawnHandle, OMP_SPEC, type AgentStarterLike, type AttachedChildOptions } from "./omp-handle.ts";
import { capabilitiesFor } from "./fork-rpc/spec.ts";
import { ensureGatewayToken } from "./gateway-model-group.ts";
import {
  GATEWAY_PROVIDER_ID,
  gatewayModelsYmlProvider,
  invalidateOmpCatalog,
  normalizeOmpModelRef,
  ompUserAgentDir,
  readOmpCatalog,
  toPickerEntries,
  writeOmpModelsYml,
} from "./omp-agent-home.ts";
import { resolveForkCli } from "./fork-rpc/cli-resolve.ts";
import { spawnEnvFeature, spawnDisplayEnvFeature, spawnCommandFeature, spawnArgsPrefixFeature, captureSpawnEnvFeatures, spawnFeatureI18nEn } from "@aiti-ai/ext-shared/agent-spawn-env";
import { hostToolsAllowFeature, hostToolsAllowFeatureI18nEn } from "@aiti-ai/ext-shared/host-tools-allow";
import type { LaunchOverride } from "@aiti-ai/ext-shared/agent-spawn-env";
import { createSessionRecycleApi } from "@aiti-ai/ext-shared/session-recycle";
import { wireBridgeHostTools } from "./host-tools-bridge.ts";

interface SessionCapabilitiesLike {
  [key: string]: boolean | "none" | "env-restart" | "rpc";
  gateway?: "none" | "env-restart" | "rpc";
}

/**
 * Does this machine's omp CLI already carry the aiti shim in its own MCP config?
 *
 * omp reads `<agentDir>/mcp.json` (~/.omp/agent/mcp.json) in EVERY run, so once the shim is
 * registered there the CLI gets the bridge on its own — that is the point of registering it
 * (plain terminal omp sessions work too). In a pi-web session the host-tool face would then
 * be a second copy of the same tools (`aiti_*` host tools next to `mcp__aiti_*` MCP tools),
 * so the extension leaves the host-tool wiring off and lets the CLI's own config win.
 * AITI_OMP_HOST_TOOLS=1 forces the host-tool face, =0 forces it off.
 */
function ompCliHasAitiShim(env: Record<string, string | undefined> = process.env): boolean {
  if (env.AITI_OMP_HOST_TOOLS === "1") return false;
  if (env.AITI_OMP_HOST_TOOLS === "0") return true;
  try {
    return readFileSync(join(ompUserAgentDir(env), "mcp.json"), "utf8").includes("aiti-mcp-shim");
  } catch {
    return false;
  }
}

/** 会话 recycle（D8）：存量 OmpSpawnHandle 升级到当前扩展代码。
 *  ⚠ omp 无 --session-id，重建即新会话（记档 id 保留；仅 dispose 语义）。 */
let recycleApi: ReturnType<typeof createSessionRecycleApi> | null = null;

// ── Model Gateway + omp's own catalog (docs/aiti-model-gateway-newsession-integration-plan.md) ──
// omp is a pi fork whose user-provider config is `<agentDir>/models.yml` (models.json is
// ignored as of 18.16 — measured). A session needs BOTH families in one catalog: the models
// the user configured for omp, and pi-web's own models reverse-proxied by aiti-model-gateway.
// omp reads exactly one models.yml, so every session runs with a managed agent home that
// links the user's dir through and writes a merged models.yml (user providers +
// `aiti-gateway`). See omp-agent-home.ts for the measured details.

function ompGatewayBaseUrl(): string {
  const port = process.env.PORT || "3000";
  const basePath = (process.env.PI_WEB_BASE_PATH || "").replace(/\/+$/, "");
  return `http://127.0.0.1:${port}${basePath}/api/extensions/aiti-model-gateway`;
}

/** This pi-web instance's private data dir (ctx.cacheDir at startup; env/tilde fallback
 *  keeps the module usable in tests / older hosts). Dev and prod can share one cacheDir
 *  (`.pi/web/data` is shared by design) but MUST NOT share the gateway token: each
 *  instance has its own token and base path, so everything is namespaced by an instance
 *  key derived from the deployment base path (prod "", dev "/dev"). omp's agent dir is
 *  omp's own (~/.omp/agent) and is never redirected or linked. */
let extCacheDir: string | null = null;
function instanceKey(): string {
  const basePath = (process.env.PI_WEB_BASE_PATH || "").replace(/[^a-zA-Z0-9]+/g, "");
  if (basePath) return basePath;
  const port = String(process.env.PORT || "").trim();
  return port || "default";
}
function ompCacheDir(): string {
  const root = extCacheDir || process.env.AITI_OMP_CACHE_DIR || join(homedir(), ".cache", "aiti-omp");
  return join(root, `instance-${instanceKey()}`);
}

/**
 * omp's native session id journal (record id → omp session id).
 *
 * The pi-web record id (placeholder uuid / browser URL) never changes, while omp
 * generates its own session id at spawn. Reopening an anchored row resumes the
 * backend session through this map (`--resume <omp id>`). It is a cache-tier file:
 * losing it only degrades reopen to a fresh omp session, never breaks a live one.
 */
const SESSION_ID_JOURNAL_MAX = 1000;

function sessionIdJournalFile(): string {
  return join(ompCacheDir(), "session-ids.json");
}

function readSessionIdJournal(): Record<string, string> {
  try {
    const doc = JSON.parse(readFileSync(sessionIdJournalFile(), "utf8")) as { map?: unknown };
    const map = doc && typeof doc === "object" ? doc.map : null;
    if (!map || typeof map !== "object" || Array.isArray(map)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(map as Record<string, unknown>)) {
      if (typeof v === "string" && v) out[k] = v;
    }
    return out;
  } catch {
    return {};
  }
}

/** Record the omp id behind a pi-web record id (atomic rewrite, capped). */
function rememberOmpSessionId(recordId: string, ompId: string): void {
  const record = recordId?.trim();
  const native = ompId?.trim();
  if (!record || !native || record === native) return;
  try {
    const map = readSessionIdJournal();
    if (map[record] === native) return;
    map[record] = native;
    const keys = Object.keys(map);
    for (const stale of keys.slice(0, Math.max(0, keys.length - SESSION_ID_JOURNAL_MAX))) delete map[stale];
    const file = sessionIdJournalFile();
    mkdirSync(dirname(file), { recursive: true });
    const tmp = `${file}.tmp-${process.pid}`;
    writeFileSync(tmp, JSON.stringify({ version: 1, map }, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmp, file);
  } catch { /* cache write failure must never break a session */ }
}

function lookupOmpSessionId(recordId: string | undefined): string | undefined {
  const record = recordId?.trim();
  if (!record) return undefined;
  return readSessionIdJournal()[record];
}

/**
 * omp's own id behind a row opened from the session list: `omp:<sid>` (the imported
 * family's composite id) or a bare id whose file sits in omp's store. No placeholder
 * file is created for these — the session is created when it is opened.
 */
function importedOmpId(sessionId: string | undefined): string | undefined {
  const id = sessionId?.trim();
  if (!id) return undefined;
  const bare = id.startsWith("omp:") ? id.slice("omp:".length) : id;
  if (!/^[0-9a-zA-Z._-]{6,}$/.test(bare)) return undefined;
  try {
    const root = join(ompUserAgentDir(), "sessions");
    for (const dir of readdirSync(root)) {
      if (readdirSync(join(root, dir)).some((f) => f.includes(bare))) return bare;
    }
  } catch { /* not installed */ }
  return undefined;
}

/** Owner-only dir for our files: the gateway token lives in there (bare token file and
 *  the managed models.yml). Best-effort on filesystems without POSIX modes. */
function ensurePrivateDir(dir: string): void {
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  } catch {
    /* non-POSIX filesystem */
  }
}

let piModelsCache: { at: number; models: unknown } | null = null;

/** pi model catalog (models.json first — it carries the advanced config — then the host
 *  model runtime; 30s cache). */
async function readPiModels(): Promise<unknown> {
  if (piModelsCache && Date.now() - piModelsCache.at < 30_000) return piModelsCache.models;
  try {
    const file = modelsJsonPath();
    if (existsSync(file)) {
      const models = JSON.parse(readFileSync(file, "utf8"));
      piModelsCache = { at: Date.now(), models };
      return models;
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

/** Chat models of the pi catalog, flattened (providers map or flat array). */
function flattenPiChatModels(models: unknown): Array<{ provider: string; id: string; raw: any }> {
  const out: Array<{ provider: string; id: string; raw: any }> = [];
  const push = (provider: string, raw: any) => {
    if (!provider || provider === GATEWAY_PROVIDER_ID) return;
    const id = String(raw?.id ?? "");
    if (!id) return;
    if (raw?.type && raw.type !== "chat") return;
    out.push({ provider, id, raw });
  };
  const src = models as any;
  if (Array.isArray(src)) {
    for (const m of src) if (m?.provider) push(String(m.provider), m);
  } else if (src?.providers && typeof src.providers === "object") {
    for (const [provider, cfg] of Object.entries(src.providers as Record<string, any>)) {
      for (const m of ((cfg as any)?.models ?? [])) push(provider, m);
    }
  }
  return out;
}

/**
 * Ensure omp's own `models.yml` carries the current gateway provider (fresh token + the
 * live pi catalog). omp owns its agent dir; this is the only file pi-web writes there,
 * and the user's own providers are preserved (writeOmpModelsYml).
 *
 * Returns the omp agent dir a session runs with, or null when the gateway could not be
 * written — sessions then use omp's own models alone.
 */
let gatewayModelsSignature: string | null = null;
let gatewayModelsOk = false;
let gatewayModelsInflight: Promise<string | null> | null = null;

function ensureOmpGatewayModels(): Promise<string | null> {
  // Single-flight: the new-session page and an in-session picker can open at the same
  // time and must not race the models.yml write / validation probe.
  if (!gatewayModelsInflight) {
    gatewayModelsInflight = ensureOmpGatewayModelsOnce().finally(() => {
      gatewayModelsInflight = null;
    });
  }
  return gatewayModelsInflight;
}

async function ensureOmpGatewayModelsOnce(): Promise<string | null> {
  const agentDir = ompUserAgentDir();
  const base = ompGatewayBaseUrl();
  const cacheDir = ompCacheDir();
  ensurePrivateDir(cacheDir); // plaintext gateway token lives here
  const token = await ensureGatewayToken({ baseUrl: base, cacheDir, name: "omp-agent", subject: "agent" }).catch(() => null);
  if (!token) return gatewayModelsOk ? agentDir : null;
  const models = flattenPiChatModels(await readPiModels());
  if (!models.length) return gatewayModelsOk ? agentDir : null;
  const provider = gatewayModelsYmlProvider({ baseUrl: base, token, models });
  const signature = JSON.stringify(provider);
  if (signature === gatewayModelsSignature) return gatewayModelsOk ? agentDir : null;

  const written = writeOmpModelsYml(provider);
  if (!written.ok) {
    gatewayModelsSignature = signature;
    gatewayModelsOk = false;
    console.warn(`[aiti-omp-agent] models.yml not written (${written.reason ?? "unknown"}) — sessions keep omp's own models`);
    return null;
  }
  invalidateOmpCatalog(agentDir);
  // omp validates models.yml as a whole: one rejected field disables EVERY custom provider
  // (measured with pi's `compat.thinkingFormat`) and the session would silently fall back to
  // the built-in catalog — losing the user's own providers too. Verify before a session runs.
  const catalog = await readOmpCatalog({ spec: OMP_SPEC, agentDir, force: true }).catch(() => []);
  gatewayModelsOk = catalog.some((m) => m.provider === GATEWAY_PROVIDER_ID);
  gatewayModelsSignature = signature;
  if (!gatewayModelsOk) {
    console.warn("[aiti-omp-agent] merged models.yml failed omp validation (see the CLI warning above) — sessions keep omp's own models");
  }
  return gatewayModelsOk ? agentDir : null;
}

/**
 * Start omp against its own agent dir. A selection that needs the gateway (provider
 * `aiti-gateway`, or a legacy `gateway:` ref from a cached picker) fails loud when the
 * gateway home is unavailable — silently starting with a different model is worse.
 */
async function startOmp(
  options: { sessionId?: string; cwd?: string; model?: { provider: string; id: string }; env?: Record<string, string> },
  spec: any,
): Promise<OmpSpawnHandle> {
  const model = normalizeOmpModelRef(options.model);
  const gatewayReady = await ensureOmpGatewayModels().catch((e) => {
    console.warn("[aiti-omp-agent] gateway models sync failed:", e instanceof Error ? e.message : e);
    return null;
  });
  if (model?.provider === GATEWAY_PROVIDER_ID && !gatewayReady) {
    throw new Error("[aiti-omp-agent] 所选 pi 模型需要 aiti-model-gateway（扩展未启用 / 网关不可达 / models.yml 无法写入）——先在扩展管理里启用并刷新模型列表，或改选 omp 自己的模型");
  }
  // omp runs with its own agent dir: no PI_CODING_AGENT_DIR redirect, no links.
  const base = {
    ...options,
    ...(model ? { model } : {}),
  };
  // Reopen: a session created here is resumed through the id journal; a row opened from
  // the session list carries omp's own id (it was imported from omp's store).
  const resumeId = lookupOmpSessionId(options.sessionId) ?? importedOmpId(options.sessionId);
  if (!resumeId) return OmpSpawnHandle.start(base as never, spec);
  try {
    return await OmpSpawnHandle.start({ ...base, resumeId } as never, spec);
  } catch (e) {
    console.warn(`[aiti-omp-agent] resume ${resumeId.slice(0, 8)}… failed (${e instanceof Error ? e.message : String(e)}) — starting a fresh omp session`);
    return OmpSpawnHandle.start(base as never, spec);
  }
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
      core?: { rebindSessionBackend?: (oldId: string, newId: string, opts?: { agent?: string }) => boolean };
      /** Instance cache dir (managed omp agent home + gateway token live here; dev/prod isolated). */
      cacheDir?: string;
      sessionProviders: {
        register(provider: {
          type: string;
          label: string;
          order?: number;
          agentKey?: string;
          priority?: number;
          /** CLI process spawned by pi-web → core may idle-reap it (E6). */
          reapable?: boolean;
          maxCapabilities: SessionCapabilitiesLike;
          available?: boolean;
          installHint?: string;
          /** Opt-in: host the agent in a detachable wrapper (survives pi-web restarts). */
          detachable?: boolean;
          /** Durable placeholder anchor for plain-uuid backend ids (see host types). */
          externalAnchor?: boolean;
          listModels?(): Promise<Array<{ id: string; provider: string; label?: string; hint?: string; badge?: { en: string; zh: string } }>>;
          refreshModels?(): Promise<Array<{ id: string; provider: string; label?: string; hint?: string; badge?: { en: string; zh: string } }>>;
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
      extCacheDir = typeof ctx.cacheDir === "string" && ctx.cacheDir ? ctx.cacheDir : null;
      const spec = OMP_SPEC;
      // Availability probe (dropdown grey-out): snapshot flips on rescanBackends.
      const ompCli = resolveForkCli(spec);
      const ompReady = Boolean(ompCli);
      // P2 host tools：omp 会话 ready 后把桥的 aiti_* 工具注册为宿主工具（失败静默降级）。
      const withHostTools = (h: OmpSpawnHandle): OmpSpawnHandle => {
        if (!h.spec.commands.hasHostTools) return h;
        if (ompCliHasAitiShim()) {
          // The CLI's own mcp.json carries the shim → it already exposes the bridge as MCP
          // tools in this session too; a second host-tool face would just duplicate them.
          console.log("[aiti-omp-agent] host tools skipped: omp's own mcp.json already registers the aiti shim");
          return h;
        }
        void h.whenReady.then(() => wireBridgeHostTools(h)).catch(() => {});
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
            if (recordId && realId) rememberOmpSessionId(recordId, realId); // reopen anchor → --resume
            if (!recordId || !realId || realId === recordId) {
              console.log(`[aiti-omp-agent] B4 rebind skip：record=${recordId ? "有" : "无"} real=${realId ? "有" : "无"}`);
              return;
            }
            const ok = ctx.core.rebindSessionBackend(recordId, realId, { agent: OMP_SPEC.agentKey ?? "omp" });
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
      // CLI metadata (Backend dropdown/badge/manager): omp is a user install via bun.
      const ompCliDescriptor = ompCli
        ? {
            program: ompCli.runner,
            programArgs: ompCli.args,
            release: { kind: "npm" as const, package: "@oh-my-pi/pi-coding-agent" },
            update: { kind: "bun-global" as const, package: "@oh-my-pi/pi-coding-agent" },
            installHint: "bun install -g @oh-my-pi/pi-coding-agent (bun ≥ 1.3.14, or OMP_CLI env)",
          }
        : undefined;
      const ompProvider = {
        type: `${spec.id}-spawn`,
        label: spec.label,
        order: spec.order,
        // The omp session family: rows imported from omp's own store carry this key
        // (session-manager's omp adapter), so opening one lands here. Higher priority
        // than the ACP omp backend: this path carries the gateway models + host tools.
        agentKey: "omp",
        priority: 10,
        reapable: true, // CLI process spawned by pi-web (idle reap, E6)
        // Model Gateway: rpc — a session runs against the managed agent home, whose
        // merged models.yml carries both the user's omp providers and `aiti-gateway`
        // (set_model forwards any ref per turn).
        maxCapabilities: { ...capabilitiesFor(spec), gateway: "rpc" as const },
        ...(ompCliDescriptor ? { cli: ompCliDescriptor } : {}),
        // The core may host this backend's process in a detachable wrapper; the
        // handle adopts the live process on reattach (see OmpSpawnHandle.attach).
        detachable: true,
        // Durable anchor for a plain-uuid record id: omp has no --session-id, so the row and
        // the browser URL keep the record uuid while the placeholder's extId moves to
        // `omp:<native id>` once get_state reports it (B4 rebind). Without this opt-in the
        // core writes no placeholder at all and the row disappears with its wrapper.
        externalAnchor: true,
        // NO ownsFile here yet: omp's CLI lacks --session-id, so a claimed file
        // could not be RESUMED through this provider — a reopen would spawn a
        // fresh session (history diverges from the file). Add ownsFile only once
        // omp grows resume-by-id; until then a reaped omp wrapper can still fall
        // through to the core's local-runtime path (known limitation).
        // Availability snapshot: false = CLI missing → dropdown entry greyed out
        ...(ompReady ? {} : { available: false as const, installHint: "bun install -g @oh-my-pi/pi-coding-agent (bun ≥ 1.3.14, or OMP_CLI env)" }),
        // Model catalog for the picker (new-session page AND in-session switching):
        // `omp models --json` against the same managed home the sessions run with — the
        // user's own omp providers come first, the pi group (aiti-gateway) last.
        listModels: async () => {
          await ensureOmpGatewayModels().catch(() => null);
          const agentDir = ompUserAgentDir();
          const catalog = await readOmpCatalog({ spec, agentDir }).catch(() => []);
          return toPickerEntries(catalog);
        },
        // Manual refresh (new-session page button): resync the gateway provider + force a
        // real CLI probe (bypasses the 60s catalog cache).
        refreshModels: async () => {
          await ensureOmpGatewayModels().catch(() => null);
          const agentDir = ompUserAgentDir();
          invalidateOmpCatalog(agentDir);
          const catalog = await readOmpCatalog({ spec, agentDir, force: true }).catch(() => []);
          return toPickerEntries(catalog);
        },
        createSession: (options) =>
          options.attached
            ? OmpSpawnHandle.attach(options.attached, spec).then(withHostTools)
            : wireB4Rebind(startOmp(options, spec).then(withHostTools), options),
      };
      ompProviderRef = ompProvider;
      ctx.sessionProviders.register(ompProvider);
      // P2 协议委托：launch 服务（omp 单 fork）。
      ctx.services?.provide?.("aiti-omp-agent.launch", {
        agentKey: "omp",
        capabilities: capabilitiesFor(spec),
        members: [{ name: spec.id, label: spec.label }],
        createSessionFromLaunch: async (launch: LaunchOverride, options: { sessionId?: string; cwd?: string; env?: Record<string, string> }) => {
          // Same models.yml as the picker path: a launch-override spawn still needs both
          // model families (and the gateway token) in omp's own catalog.
          await ensureOmpGatewayModels().catch(() => null);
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