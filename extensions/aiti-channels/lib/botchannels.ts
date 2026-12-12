/**
 * botchannels — BotChannelsColumn v2 数据面：冷启动 bootstrap、配置模型变更
 * （绑平台/解绑/改项目）、weixin setup 三件套。
 *
 * 所有配置变更走同一条路：parseConfig 解析 → 改模型 → renderConfig 重生成 →
 * 原子写（tmp + rename，留时间戳 .bak）。parseConfig 已覆盖 data_dir / language /
 * management / bridge / projects（含 agent options 与 platforms），renderConfig
 * 是向导同一写手，往返稳定。
 *
 * 已知往返损耗：非 piweb agent 的 agentOptions 只保留 work_dir/mode/model
 * （renderConfig 表单形状所限）；config 注释不保留。
 */
import { execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import { compareVersionTags, currentVersion } from "./installer.js";
import { parseConfig, readConfigFile, type CcConfig, type CcProject } from "./config.js";

/** 管理-only 启动（零项目常驻、permissive 校验）所在的最低版本。 */
export const WEIXIN_PLACEHOLDER_MIN_TAG = "v1.5.4-aiti.4";

export type AcpDeps = { connector: string; socketPath: string; connectorSocket?: string };

export type BotChannelsCtx = {
  configPath: string;
  dataDir: string;
  instId: string;
  acp: AcpDeps;
  bin: string;
};

type Model = ReturnType<typeof parseConfig>;

function loadModel(ctx: BotChannelsCtx): Model | null {
  if (!existsSync(ctx.configPath)) return null;
  try {
    return parseConfig(readFileSync(ctx.configPath, "utf8"));
  } catch {
    return null;
  }
}

/** 模型 → renderConfig 表单（config-gen 同一写手）。 */
function modelToForm(model: Model, ctx: BotChannelsCtx) {
  return {
    dataDir: model.dataDir || ctx.dataDir,
    language: model.language || "zh",
    logLevel: model.logLevel || "info",
    management: { enabled: model.management.enabled, port: model.management.port, token: model.management.token },
    bridge: { enabled: model.bridge.enabled, port: model.bridge.port, token: model.bridge.token },
    acp: ctx.acp,
    display: model.display ? { ...model.display } : undefined,
    projects: model.projects.map((p) => ({
      name: p.name,
      agent: p.agentType || "piweb",
      piwebNative: p.agentType === "piweb",
      work_dir: p.agentOptions.work_dir || "",
      mode: p.agentOptions.mode || "",
      model: p.agentOptions.model || "",
      display: p.display ? { ...p.display } : undefined,
      platforms: p.platforms.map((pp) => ({ type: pp.type, fields: { ...pp.options } })),
    })),
  };
}

/** 原子写 + 时间戳备份。writer 收到目标临时路径。 */
function atomicWrite(ctx: BotChannelsCtx, content: string): void {
  const dir = path.dirname(ctx.configPath);
  mkdirSync(dir, { recursive: true });
  const bak = ctx.configPath + ".bak-" + Date.now();
  if (existsSync(ctx.configPath)) writeFileSync(bak, readFileSync(ctx.configPath, "utf8"));
  const tmp = ctx.configPath + ".tmp-" + Date.now();
  writeFileSync(tmp, content, "utf8");
  renameSync(tmp, ctx.configPath);
}

function emptyModel(ctx: BotChannelsCtx): Model {
  return {
    apiAddr: "",
    dataDir: ctx.dataDir,
    language: "zh",
    management: { enabled: false, port: 0, token: "" },
    bridge: { enabled: false, port: 0, token: "", path: "/bridge/ws" },
    logLevel: "info",
    projects: [],
  };
}

/** 变更模型 → 重生成整份配置（原子写）。mutator 直接改 model。
 *  fresh=true（bootstrap）：配置不存在时从空模型开始，而不是报错。 */
async function regenerate(ctx: BotChannelsCtx, renderConfig: (form: any) => string, mutate: (model: Model) => void, fresh = false): Promise<void> {
  let model = loadModel(ctx);
  if (!model) {
    if (!fresh) throw new Error("config missing or unparseable");
    model = emptyModel(ctx);
  }
  mutate(model);
  const form = modelToForm(model, ctx);
  const toml = renderConfig(form);
  atomicWrite(ctx, toml);
}

// ---------------------------------------------------------------------------
// bootstrap（冷启动一键）
// ---------------------------------------------------------------------------

export type BootstrapResult = {
  ok: boolean;
  step: string;
  error?: string;
  needUpgrade?: { current: string | null; min: string };
  project?: string;
  running?: boolean;
  mgmtPort?: number;
  bridgePort?: number;
};

export function dedupeProjectName(model: Model | null, base: string): string {
  const names = new Set((model?.projects ?? []).map((p) => p.name));
  if (!names.has(base)) return base;
  let n = 2;
  while (names.has(`${base}(${n})`)) n++;
  return `${base}(${n})`;
}

/**
 * 冷启动一键：版本门禁 → suggest 参数 → 实例创建 → config-gen（weixin 占位 +
 * 当前工作区项目）→ 启动（存活确认）。依赖注入由调用方提供（renderConfig、
 * suggest、instance-create、start），本模块只编排与做模型级校验。
 */
export async function bootstrap(ctx: BotChannelsCtx, deps: {
  renderConfig: (form: any) => string;
  suggest: () => { id: string; dataDir: string; managementPort: number; bridgePort: number; token: string };
  ensureInstance: (s: { id: string; config: string; dataDir: string }) => void;
  startInstance: () => Promise<{ ok: boolean; error?: string }>;
  workDir?: string;
}): Promise<BootstrapResult> {
  const step = (s: string): BootstrapResult => ({ ok: false, step: s });
  // 版本门禁：占位降级（weixin 空 token 不再构造失败）必须在 bin 里，否则
  // bootstrap 配置会让实例启动即死。
  const ver = await currentVersion().catch(() => ({ version: null, bin: ctx.bin }));
  const gateVer = ver.version || "";
  const gatePass = !gateVer || gateVer === "dev" || !gateVer.startsWith("v") || compareVersionTags(gateVer, WEIXIN_PLACEHOLDER_MIN_TAG) >= 0;
  if (!gatePass) {
    return { ...step("version-gate"), ok: false, needUpgrade: { current: ver.version, min: WEIXIN_PLACEHOLDER_MIN_TAG },
      error: `cc-connect too old (${ver.version || "unknown"}): the placeholder platform needs >= ${WEIXIN_PLACEHOLDER_MIN_TAG} - upgrade the binary first` };
  }

  const workDir = deps.workDir && existsSync(deps.workDir) ? deps.workDir : process.cwd();
  const folder = path.basename(workDir.replace(/[\\/]+$/, "")) || "project";

  // workspace 精确匹配（决策 19）：同 work_dir 的项目已存在 → 只需保证实例运行
  const existing = loadModel(ctx);
  const sameWorkspace = existing?.projects.find(
    (p) => (p.agentOptions.work_dir || "").replace(/[\\/]+$/, "") === workDir.replace(/[\\/]+$/, ""));
  const projectName = sameWorkspace?.name ?? dedupeProjectName(existing, folder);

  const sug = deps.suggest();
  ctx = { ...ctx, instId: ctx.instId || sug.id, dataDir: ctx.dataDir || sug.dataDir };
  deps.ensureInstance({ id: ctx.instId, config: ctx.configPath, dataDir: ctx.dataDir });

  // 模型变更：bootstrap = 保证「一个 piweb 项目」。同 work_dir 项目已存在时
  // 不动模型（幂等）。管理-only 启动（cc-connect ≥ v1.5.4-aiti.4）：零项目也
  // 常驻，占位平台不再需要——之前「占位当唯一平台」会让引擎全失败退出（死锁）
  let mgmtPort = sug.managementPort;
  let bridgePort = sug.bridgePort;
  await regenerate(ctx, deps.renderConfig, (model) => {
    if (sameWorkspace) return;
    // config-gen 的 management/bridge 来自表单端口：模型里没有的要补
    model.management.enabled = true;
    if (!model.management.port) model.management.port = sug.managementPort;
    if (!model.management.token) model.management.token = sug.token;
    model.bridge.enabled = true;
    if (!model.bridge.port) model.bridge.port = sug.bridgePort;
    if (!model.bridge.token) model.bridge.token = sug.token;
    model.projects.push({
      name: projectName,
      agentType: "piweb",
      agentOptions: { work_dir: workDir, socket: ctx.acp.socketPath, display_name: "AITI Agent" },
      platforms: [],
      display: { mode: "compact", tool_messages: false, thinking_messages: false },
    });
  }, true);

  const run = await deps.startInstance();
  if (!run.ok) return { ...step("start"), ok: false, error: run.error, project: projectName };

  // 重读模型拿真实端口（config-gen 表单端口可能被已有值顶掉）
  const after = loadModel(ctx);
  mgmtPort = after?.management.port || mgmtPort;
  bridgePort = after?.bridge.port || bridgePort;

  return { ok: true, step: "done", project: projectName, running: true, mgmtPort, bridgePort };
}

// ---------------------------------------------------------------------------
// config-read（脱敏）
// ---------------------------------------------------------------------------

export function readConfigMasked(ctx: BotChannelsCtx): any {
  const model = loadModel(ctx);
  if (!model) return null;
  // show first/last 3 chars, mask the middle; fully mask short values
  const mask = (v: string) => (v.length > 8 ? v.slice(0, 3) + "••••••" + v.slice(-3) + `(${v.length})` : v ? `••••••(${v.length})` : "");
  return {
    dataDir: model.dataDir,
    language: model.language,
    display: model.display || {},
    management: { ...model.management, token: mask(model.management.token) },
    bridge: { ...model.bridge, token: mask(model.bridge.token) },
    projects: model.projects.map((p) => ({
      name: p.name,
      agent: p.agentType,
      work_dir: p.agentOptions.work_dir || "",
      display: p.display || {},
      platforms: p.platforms.map((pp) => {
        const tokenish = Object.entries(pp.options).filter(([k]) => /token|secret/i.test(k));
        const maskedOptions: Record<string, string> = {};
        for (const [k, v] of Object.entries(pp.options)) maskedOptions[k] = /token|secret/i.test(k) ? mask(v) : v;
        return {
          type: pp.type,
          bound: Object.keys(pp.options).length > 0 && (!pp.options || !!pp.options.token || tokenish.length > 0 || Object.keys(pp.options).length > 0 && !!pp.options.token),
          options: maskedOptions,
        };
      }),
    })),
  };
}

// ---------------------------------------------------------------------------
// 模型变更：平台绑定/解绑、项目改名/workspace
// ---------------------------------------------------------------------------

export function upsertPlatform(ctx: BotChannelsCtx, renderConfig: (form: any) => string, project: string, type: string, options: Record<string, string>): void {
  regenerate(ctx, renderConfig, (model) => {
    const proj = model.projects.find((p) => p.name === project);
    if (!proj) throw new Error(`project not found: ${project}`);
    const existing = proj.platforms.find((pp) => pp.type === type);
    if (existing) existing.options = { ...existing.options, ...options }; // merge: provided keys overwrite, kept secrets survive masked round-trips
    else proj.platforms.push({ type, options: { ...options } });
  });
}

export function removePlatform(ctx: BotChannelsCtx, renderConfig: (form: any) => string, project: string, type: string): void {
  regenerate(ctx, renderConfig, (model) => {
    const proj = model.projects.find((p) => p.name === project);
    if (!proj) throw new Error(`project not found: ${project}`);
    proj.platforms = proj.platforms.filter((pp) => pp.type !== type);
  });
}

export function patchProject(ctx: BotChannelsCtx, renderConfig: (form: any) => string, project: string, patch: { name?: string; work_dir?: string }): void {
  regenerate(ctx, renderConfig, (model) => {
    const proj = model.projects.find((p) => p.name === project);
    if (!proj) throw new Error(`project not found: ${project}`);
    if (patch.name && patch.name !== project) {
      const clash = model.projects.some((p) => p.name === patch.name);
      if (clash) throw new Error(`project name already in use: ${patch.name}`);
      proj.name = patch.name;
    }
    if (patch.work_dir) {
      if (!existsSync(patch.work_dir)) throw new Error(`workspace directory not found: ${patch.work_dir}`);
      proj.agentOptions.work_dir = patch.work_dir;
    }
  });
}

/** 从 config 删除项目（config-only / 实例未运行时的删除路径；运行中项目仍走 mgmt DELETE） */
export function removeProject(ctx: BotChannelsCtx, renderConfig: (form: any) => string, project: string): void {
  regenerate(ctx, renderConfig, (model) => {
    const idx = model.projects.findIndex((p) => p.name === project);
    if (idx < 0) throw new Error(`project not found: ${project}`);
    model.projects.splice(idx, 1);
  });
}

/** display-save：IM 输出格式（compact/quiet/full + 工具过程开关）。project 省略时改全局。 */
export function saveDisplay(ctx: BotChannelsCtx, renderConfig: (form: any) => string, opts: { project?: string; mode?: string; tool_messages?: boolean; thinking_messages?: boolean }): void {
  regenerate(ctx, renderConfig, (model) => {
    const apply = (d: { mode?: string; tool_messages?: boolean; thinking_messages?: boolean } | undefined) => {
      const out = { ...(d || {}) };
      if (opts.mode) out.mode = opts.mode;
      if (opts.tool_messages !== undefined) out.tool_messages = opts.tool_messages;
      if (opts.thinking_messages !== undefined) out.thinking_messages = opts.thinking_messages;
      return out;
    };
    if (opts.project) {
      const proj = model.projects.find((p) => p.name === opts.project);
      if (!proj) throw new Error(`project not found: ${opts.project}`);
      proj.display = apply(proj.display);
    } else {
      model.display = apply(model.display);
    }
  });
}

// ---------------------------------------------------------------------------
// weixin setup 三件套（独立子命令，不需要实例运行）
// ---------------------------------------------------------------------------

type SetupState = { pid: number | undefined; qrPath: string; outPath: string; errPath: string; startedAt: number };
const setupStates = new Map<string, SetupState>();

export function weixinSetupStart(ctx: BotChannelsCtx, project: string): { pid?: number; error?: string } {
  // 单飞清理：上一轮孤儿 setup（超时/页面关闭后遗留）会让新 begin 卡在"生成中"。
  // 先 SIGTERM 已知 pid，再按命令行兜底清理同实例的残留进程。
  const prev = setupStates.get(ctx.instId);
  if (prev?.pid) { try { process.kill(prev.pid, "SIGTERM"); } catch { /* already gone */ } }
  try {
    const out = execFileSync("pgrep", ["-f", `cc-connect weixin setup.*${ctx.dataDir}`], { encoding: "utf8" });
    for (const pid of out.split("\n").map((x) => parseInt(x.trim(), 10))) {
      if (Number.isFinite(pid) && pid > 0) { try { process.kill(pid, "SIGTERM"); } catch { /* gone */ } }
    }
  } catch { /* pgrep no match → nothing to clean */ }
  const qrPath = path.join(ctx.dataDir, "weixin-qr.png");
  const outPath = path.join(ctx.dataDir, "weixin-setup-out.txt");
  const errPath = path.join(ctx.dataDir, "weixin-setup-err.txt");
  mkdirSync(ctx.dataDir, { recursive: true });
  // stdio 需要 fd 数字：spawn 的 stdio 数组不接受路径字符串
  const outFd = openSync(outPath, "a");
  const errFd = openSync(errPath, "a");
  const child = spawn(ctx.bin, ["weixin", "setup", "--config", ctx.configPath, "--project", project,
    "--qr-image", qrPath, "--timeout", "600"], { detached: true, stdio: ["ignore", outFd, errFd] });
  closeSync(outFd);
  closeSync(errFd);
  child.unref();
  setupStates.set(ctx.instId, { pid: child.pid, qrPath, outPath, errPath, startedAt: Date.now() });
  return { pid: child.pid };
}

export function weixinSetupStatus(ctx: BotChannelsCtx): {
  running: boolean; phase: "idle" | "waiting-scan" | "done" | "error"; qr?: string | null; tail?: string;
} {
  const st = setupStates.get(ctx.instId);
  if (!st) return { running: false, phase: "idle", qr: null };
  let running = false;
  try { process.kill(st.pid, 0); running = true; } catch { running = false; }
  const qr = existsSync(st.qrPath)
    ? `data:image/png;base64,` + readFileSync(st.qrPath).toString("base64") : null;
  let tail = "";
  try { tail = readFileSync(st.outPath, "utf8").slice(-600); } catch { /* 尚未输出 */ }
  let phase: "idle" | "waiting-scan" | "done" | "error" = running ? "waiting-scan" : "idle";
  if (!running) {
    if (/已与微信建立连接|configured for project/i.test(tail)) phase = "done";
    else if (/Error:|失败/i.test(tail)) phase = "error";
  }
  return { running, phase, qr, tail: tail.slice(-300) };
}
