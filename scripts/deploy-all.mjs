#!/usr/bin/env node
/**
 * aiti-ai 统一一键部署（deploy-all）——把有变更的扩展 / pi 插件一次性部署到位。
 *
 * 覆盖范围：
 *   A. extensions/ 全部扩展（动态扫描有 tools/deploy.mjs 的目录，66+，含 demo）
 *      → 逐个跑 `node extensions/<dir>/tools/deploy.mjs`（各脚本自带构建/拷贝/deploy commit/双实例热重载）
 *      → post-deploy pass: every web-ext entry's deployed tree must hold the client bundle its
 *        entry declares (missing = that entry failed, exit 1). Centralized for the same reason as
 *        syncDeclaredIcons — per-extension scripts are uneven. Mechanism: _shared/check-client-bundle.mjs
 *   B. 自家 pi 插件 / 服务（本次新增）：
 *      - combo          pi-models-combo → ~/.pi/agent/pi-plugins/（install-plugin.mjs）
 *      - bridge         bridge 全家桶（extensions/aiti-attach-agent/tools/deploy.mjs）：
 *                       TUI pi-web-bridge + pi-web attach 后端 + bridge-core + aiti_* 连接器 bundle；
 *                       TUI side allows a single registration only — when settings.json
 *                       `packages` already lists @aiti-ai/pi-web-bridge (npm spec or local
 *                       dir) the child script refreshes that package's src/dist and moves
 *                       the legacy ~/.pi/agent/extensions dir away instead of registering
 *                       the same plugin twice;
 *                       packages/aiti-devtools-core 有变更时附带 systemctl restart aiti-bridge（独立桥跑仓库源码）
 *      - secret-cores    packages/secret-{mask,vault}-core dist builds — runtime deps of the
 *                        directly-mounted pi-secret-vault plugin (always-on, mtime-idempotent)
 *      - pi-plugins      first-party pi plugin copies: remove npm installs shadowed by a
 *                        local settings path, update active ones, report pin drift
 *                        (scripts/deploy-pi-plugins.mjs)
 *   C. 直连条目（只提示，不部署）：
 *      - pi-git-trace   settings.json 本地路径直连，改源码即生效
 *      - pi-secret-vault  settings.json direct mounts (its core dists are
 *                        kept buildable by the secret-cores entry above)
 *      - pi-subagents 独立仓（npm:@aiti-ai/pi-subagents），不在本仓
 *
 * 变更检测（增量默认开）：
 *   - 条目路径 git status 未提交改动 → 变更
 *   - 上次部署记录的 HEAD 之后该路径有新 commit → 变更
 *   - 共享依赖变更联动：extensions/_shared → 全部 web-ext 扩展；
 *     packages/aiti-devtools-core → aiti-devtools + bridge；inject → aiti-devtools；agent → bridge
 *   - 状态文件：~/.cache/aiti-ai/deploy-state.json（无记录首次视为变更）
 *     v2 records dev and prod separately: --dev only marks the dev tree deployed.
 *
 * 用法（参数风格与现有 deploy.mjs 一致）：
 *   node scripts/deploy-all.mjs --help         # print the full help and exit (deploys nothing)
 *   node scripts/deploy-all.mjs                # 增量：只部署有变更的
 *   node scripts/deploy-all.mjs --all          # 全量（忽略变更检测）
 *   node scripts/deploy-all.mjs --only aiti-cmd,combo,bridge
 *   node scripts/deploy-all.mjs --skip demo,demo-lazy
 *   node scripts/deploy-all.mjs --list         # 只列出条目与变更状态
 *   node scripts/deploy-all.mjs --dry-run      # 列出将部署哪些，不执行
 *   node scripts/deploy-all.mjs --prod|--dev   # forwarded to every extension deploy script (default writes both trees); the state is recorded per tree, so --dev only marks dev deployed
 *   node scripts/deploy-all.mjs --restart-bridge # 强制重启独立桥 aiti-bridge
 *   node scripts/deploy-all.mjs --allow-conflicts  # 跳过冲突标记防呆（默认检测到 git 冲突标记即中止）
 *
 * 生效：web 扩展 = 各 deploy.mjs 末尾自动 POST /api/extensions/reload（允许失败）；
 *       批量场景下由本脚本统一批次合并（子条目注入 PI_WEB_DEFER_RELOAD=1 各自 defer，
 *       全部完成后收尾统一 reload 一轮——N 条目 × 2 实例 → 2 次 POST，避免 reload 风暴）；
 *       pi 插件 = 重启 pi 会话/进程生效；bridge-core 更新需重启 pi-web 进程（桥单例跨 reload，须用户确认，本脚本不自动做）。
 */
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, writeFileSync, mkdirSync } from "node:fs";
import { resolve, join, dirname } from "node:path";
import { syncExtIcons } from "../extensions/_shared/sync-ext-icons.mjs";
import { scanDeployedTrees } from "../extensions/_shared/check-client-bundle.mjs";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const NODE = process.execPath;
const PI_WEB_EXT = join(REPO, "extensions");
const AGENT = homedir();

// ---------- 参数 ----------
const args = process.argv.slice(2);
const has = (f) => args.includes(f);
// Collect EVERY occurrence of a value flag and merge them: `--only a --only b` used to keep only
// `a` (the old single-index opt() read the first match and the validator silently consumed the
// second value), so a repeated flag deployed one entry and still logged "1 / 1" success -- the
// second entry was never deployed and the run looked clean. Comma form stays canonical, repeats merge.
const optAll = (f) => {
  const out = [];
  for (let i = 0; i < args.length; i++) if (args[i] === f && args[i + 1]) out.push(args[i + 1]);
  return out;
};
const splitOpts = (vals) => [...new Set(vals.flatMap((v) => v.split(",")).map((s) => s.trim()).filter(Boolean))];

// Help/unknown-argument handling runs BEFORE anything else: this script writes into both the dev
// and the prod deployment trees and reloads both instances, so an unrecognised flag (e.g. the
// historical `--help`, which used to be silently ignored and trigger a full run) must abort
// instead of deploying.
const USAGE = `deploy-all — deploy changed extensions / pi plugins into the dev and prod trees

Usage:
  node scripts/deploy-all.mjs [options]

Options:
  --all                  Deploy every entry (ignore incremental change detection)
  --only <a,b>           Only these entries (comma separated, space after the flag); the flag may
                         also be repeated (--only a --only b) -- occurrences are merged
  --skip <a,b>           Skip these entries (comma separated)
  --list                 List entries with their change status; deploy nothing
  --dry-run, -n          Print what would be deployed; deploy nothing
  --prod | --dev         Deploy one tree only (prod / dev). Forwarded to every extension
                         deploy script (canonical default = both trees); scripts that do not
                         parse the flag keep writing both trees (reported at deploy time)
  --restart-bridge       Restart the standalone aiti-bridge service
  --allow-conflicts      Skip the git conflict-marker guard
  -h, --help             Show this help and exit

Environment:
  AITI_DEV_PORT / AITI_PROD_PORT
      Required when the run should reload live instances, e.g.
      AITI_DEV_PORT=30142 AITI_PROD_PORT=20341 node scripts/deploy-all.mjs
      Unset → child deploy scripts fall back to generic defaults (3001/3002) and every
      reload POST fails with ECONNREFUSED although both services are healthy.

Examples:
  node scripts/deploy-all.mjs --list
  node scripts/deploy-all.mjs --dry-run --all
  AITI_DEV_PORT=30142 AITI_PROD_PORT=20341 node scripts/deploy-all.mjs --only aiti-folder,aiti-git-review
`;

if (has("--help") || has("-h")) {
  console.log(USAGE);
  process.exit(0);
}

const KNOWN_FLAGS = new Set(["-n", "--dry-run", "--all", "--list", "--restart-bridge", "--prod", "--dev", "--allow-conflicts"]);
const KNOWN_OPTS = new Set(["--only", "--skip"]);
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  const key = a.split("=")[0];
  if (KNOWN_OPTS.has(key)) {
    if (a.includes("=")) {
      console.error(`[deploy-all] ${key} takes a space-separated value: ${key} <a,b>\n`);
      process.exit(2);
    }
    const v = args[i + 1];
    if (!v || v.startsWith("-")) {
      console.error(`[deploy-all] ${key} needs a value, e.g. ${key} aiti-cmd,bridge\n`);
      process.exit(2);
    }
    i++; // consume the value
    continue;
  }
  if (a.startsWith("-")) {
    if (KNOWN_FLAGS.has(a)) continue;
    console.error(`[deploy-all] unknown option: ${a}\n`);
    console.error(USAGE);
    process.exit(2);
  }
  console.error(`[deploy-all] unexpected argument: ${a}\n`);
  console.error(USAGE);
  process.exit(2);
}
const DRY = has("--dry-run") || has("-n");
const ALL = has("--all");
const LIST = has("--list");
const RESTART_BRIDGE = has("--restart-bridge");
const ONLY_VALUES = splitOpts(optAll("--only"));
const ONLY = ONLY_VALUES.length ? ONLY_VALUES : null;
const SKIP = splitOpts(optAll("--skip"));
if (has("--prod") && has("--dev")) {
  console.error("[deploy-all] --prod and --dev are mutually exclusive (pass one, or neither for both trees)\n");
  process.exit(2);
}
// Forwards to every extension deploy script (not just aiti-devtools): the child script owns the
// tree list, so a dropped flag silently turns `--prod` into a dev-only deploy (2026-11-30:
// `--only aiti-containers --prod` never wrote the prod tree).
const TARGET_ARG = has("--prod") ? ["--prod"] : has("--dev") ? ["--dev"] : [];
// The trees this run writes: the flag decides; no flag = the canonical both.
const TREES = has("--prod") ? ["prod"] : has("--dev") ? ["dev"] : ["dev", "prod"];
const ALLOW_CONFLICTS = has("--allow-conflicts");

const STATE_FILE = join(process.env.XDG_CACHE_HOME || join(AGENT, ".cache"), "aiti-ai", "deploy-state.json");

// ---------- git 辅助 ----------
function git(outArgs, { cwd = REPO } = {}) {
  const r = spawnSync("git", outArgs, { windowsHide: true, cwd, encoding: "utf8" });
  return r.status === 0 ? r.stdout : null;
}
const headRev = () => (git(["rev-parse", "HEAD"]) || "").trim() || null;

function dirtySig(paths) {
  // Dirty-workspace signature: porcelain (file list) + unstaged diff content hash, combined.
  // Porcelain alone under-reports "the same file edited multiple times within a session" (the file
  // list stays the same while the content changed → same hash → wrongly judged as no-change and not
  // deployed — bit us during the 2026-11-15 i18n batch injection); the diff content hash adds the
  // content dimension.
  const r = git(["status", "--porcelain", "--", ...paths]);
  const s = (r || "").trim();
  if (!s) return null;
  const d = git(["diff", "--", ...paths]);
  return createHash("sha1").update(s + "\n" + (d || "")).digest("hex").slice(0, 12);
}
function diffPaths(from, to, paths) {
  const r = git(["diff", "--name-only", `${from}..${to}`, "--", ...paths]);
  return !!(r && r.trim());
}

// ---------- 防呆：冲突标记检查 ----------
// 部署前扫描将部署路径的已跟踪文件，命中 git 冲突标记（7 字符后跟空格/行尾）即 fail-fast。
// 只扫已提交文件（git grep 忽略 untracked/node_modules/dist），避免把带冲突标记的源码 deploy 成坏产物。
function scanConflicts(paths) {
  const r = spawnSync(
    "git", ["grep", "-nE", "^(<<<<<<<|=======|>>>>>>>)( |$)", "--", ...paths],
    { windowsHide: true, cwd: REPO, encoding: "utf8" },
  );
  if (r.status === 1) return []; // 无匹配
  if (r.status !== 0) {
    const err = (r.stderr || "").trim();
    if (err) console.warn(`[防呆] git grep 扫描异常（沿用）：${err}`);
    return [];
  }
  return (r.stdout || "").trim().split("\n").filter(Boolean);
}

// ---------- 条目定义 ----------
// A. extensions/ 动态扫描（有 tools/deploy.mjs 的目录）
const extEntries = readdirSync(PI_WEB_EXT, { withFileTypes: true })
  .filter((e) => e.isDirectory() && existsSync(join(PI_WEB_EXT, e.name, "tools", "deploy.mjs")))
  .map((e) => e.name)
  .sort()
  .map((d) => ({
    name: d,
    group: "web-ext",
    title: `扩展 ${d}`,
    cmd: [NODE, join(PI_WEB_EXT, d, "tools", "deploy.mjs"), ...TARGET_ARG],
    paths: [`extensions/${d}`],
  }));

// B. 自家 pi 插件（symlink 直连的归入 directEntries）
const pluginEntries = [
  {
    name: "combo", group: "plugin", title: "pi-models-combo → ~/.pi/agent/pi-plugins/（pi-web 内置插件副本）",
    cmd: [NODE, join(REPO, "pi-plugins", "pi-models-combo", "tools", "install-plugin.mjs")],
    paths: ["pi-plugins/pi-models-combo"],
  },
  {
    name: "bridge", group: "plugin", title: "bridge 全家桶：TUI pi-web-bridge + attach 后端 + bridge-core + aiti_* bundle",
    cmd: [NODE, join(PI_WEB_EXT, "aiti-attach-agent", "tools", "deploy.mjs")],
    paths: ["extensions/aiti-attach-agent", "pi-plugins/pi-web-bridge", "packages/aiti-devtools-pi", "packages/aiti-devtools-agent", "packages/aiti-devtools-core"],
    restartBridgeIf: ["packages/aiti-devtools-core"],
  },
  {
    // The agent npm dir is not git-tracked, so drift there never shows up as a
    // changed path: run every time (the script is a cheap read-only no-op when
    // the copies are consistent).
    name: "pi-plugins", group: "plugin", always: true,
    title: "第一方 pi 插件副本（清理被本地路径替代的 npm 副本 / 更新 active npm 安装）",
    cmd: [NODE, join(REPO, "scripts", "deploy-pi-plugins.mjs"), "--apply", "--pins"],
    paths: ["pi-plugins", "pi-plugins.manifest.json"],
  },
];

// In-repo core build outputs consumed in place by directly-mounted pi plugins. That dist output
// is untracked: a fresh checkout is git-clean yet pi fails at startup with
// "Cannot find module .../dist/index.js". always: true bypasses git change detection — the
// entry runs on EVERY deploy-all invocation; scripts/ensure-core-dists.mjs owns idempotency
// (mtime check, instant no-op when the dists are fresh).
const coreEntries = [
  {
    name: "secret-cores", group: "core", always: true,
    title: "packages/secret-{mask,vault}-core dist 构建（直连 pi 插件的运行时依赖；幂等，fresh 即跳过）",
    cmd: [NODE, join(REPO, "scripts", "ensure-core-dists.mjs")],
    paths: ["packages/secret-mask-core", "packages/secret-vault-core"],
  },
];

// C. 直连条目（只提示，不部署）
const directEntries = [
  { name: "pi-git-trace", group: "direct", title: "settings.json 本地路径直连——改源码即生效，无需部署", paths: ["pi-plugins/pi-git-trace"] },
  { name: "pi-secret-vault", group: "direct", title: "settings.json 直连——改源码即生效；core dist 由 secret-cores 条目保证", paths: ["pi-plugins/pi-secret-vault"] },
];

const ENTRIES = [...extEntries, ...pluginEntries, ...coreEntries, ...directEntries];

// ---------- 共享依赖联动 ----------
const SHARED_TRIGGERS = [
  { key: "_shared", paths: ["extensions/_shared"], affects: (e) => e.group === "web-ext" },
  { key: "_core", paths: ["packages/aiti-devtools-core"], affects: (e) => e.name === "aiti-devtools" || e.name === "bridge" },
  { key: "_inject", paths: ["packages/aiti-devtools-inject"], affects: (e) => e.name === "aiti-devtools" },
  { key: "_agent", paths: ["packages/aiti-devtools-agent"], affects: (e) => e.name === "bridge" },
];

// ---------- 状态 ----------
function loadState() {
  try { return JSON.parse(readFileSync(STATE_FILE, "utf8")); } catch { return {}; }
}
function saveState(s) {
  mkdirSync(dirname(STATE_FILE), { recursive: true });
  writeFileSync(STATE_FILE, JSON.stringify(s, null, 2) + "\n");
}

const STATE_VERSION = 2;

/** Per-tree deploy records.
 *
 * v2 keeps dev and prod separately: a `--dev` run used to mark the entry
 * deployed for both trees, so a stale dev tree looked up to date on the next
 * `--list` (2026-12-21: aiti-zcode-agent was 0.1.25 in dev while the source was
 * 0.1.26). The legacy top-level `entries` is tree-agnostic: it seeds both trees
 * once so the upgrade does not redeploy everything, and every later deploy
 * records only the tree it wrote. */
function treeEntries(state, tree) {
  state.version ??= STATE_VERSION;
  state.trees ??= {};
  if (!state.trees[tree]) {
    state.trees[tree] = { entries: JSON.parse(JSON.stringify(state.entries ?? {})) };
  }
  return state.trees[tree].entries;
}

// ---------- 变更检测 ----------
// 判据：相对「上次部署时记录的 HEAD + 脏状态签名」内容是否变了。
//   - 未提交改动但签名没变（重复跑）→ 不重复部署
//   - 部署后 commit 了同一内容 → diff(st.head..head) 空 → 不重复部署
//   - 新 commit / 新改动 / 无记录 / st.head 失效（rebase）→ 变更
function pathChanged(entries, key, paths, head) {
  const st = entries[key];
  const sig = dirtySig(paths);
  if (sig) return !st || st.dirty !== sig || st.head !== head;
  if (!st) return true; // 从未部署过（或历史状态无记录）
  if (st.head && head && st.head !== head) {
    try { return diffPaths(st.head, head, paths); } catch { return true; }
  }
  return false;
}
function computeChanged(state, head) {
  const sharedHit = new Map(TREES.map((tree) => [tree, SHARED_TRIGGERS.filter((t) => pathChanged(treeEntries(state, tree), t.key, t.paths, head))]));
  const map = new Map();
  for (const e of ENTRIES) {
    if (e.group === "direct") { map.set(e.name, { any: false }); continue; }
    // always: bypass git change detection (a fresh checkout is a clean tree with no dist);
    // idempotency is owned by the entry's script via mtime checks instead.
    const perTree = {};
    for (const tree of TREES) {
      perTree[tree] = Boolean(e.always || ALL || (ONLY && ONLY.includes(e.name))
        || pathChanged(treeEntries(state, tree), e.name, e.paths, head)
        || sharedHit.get(tree).some((t) => t.affects(e)));
    }
    perTree.any = TREES.some((tree) => perTree[tree]);
    map.set(e.name, perTree);
  }
  return map;
}

// ---------- icon sync ----------
/**
 * Copy every SVG icon an extension references into its deployed directories.
 *
 * `icon: "icons/<name>.svg"` points at the shared line-icon library (extensions/_shared/icons),
 * `icon: "icon.svg"` at a file shipped inside the extension. References live in the manifest
 * `ui.<slot>[]` declarations and in client registrations (evaluated strings inside the built
 * client bundle), so the scan covers index.ts + client/src + dist — the previous version only
 * looked at the extension-level `icon:` field and missed every item-level icon (deployed trees
 * drifted into 404s). Per-extension deploy scripts carried an empty placeholder for this step;
 * doing it here guarantees every deployed tree has the files.
 */
function syncDeclaredIcons(extName) {
  const home = process.env.HOME || process.env.USERPROFILE;
  if (!home) return;
  const result = syncExtIcons({
    root: join(PI_WEB_EXT, extName),
    extId: extName,
    sharedIconDir: join(PI_WEB_EXT, "_shared", "icons"),
    targets: [
      join(home, ".pi", "web", "extensions", extName),
      join(home, ".pi", "web-dev", "extensions", extName),
    ],
    log: (m) => console.log("[icons] " + m),
  });
  if (result.copied.length) console.log(`[icons] ${extName}: ${result.copied.length} icon file(s) synced`);
}

// ---------- post-deploy client-bundle verification ----------
/**
 * Compare every web-ext target this run deployed with its own `client:` declaration.
 *
 * Same reason syncDeclaredIcons lives here: per-extension deploy scripts are uneven. One copied
 * dist/ only "if exists" (aiti-video-studio, 2026-12-18) and shipped a half extension — server
 * up, client file missing, the UI silently falling back to the built-in one while the deploy
 * printed "done". The host only notices at load time (registry.ts "client file missing"); this
 * pass fails the deploy instead. Both trees are scanned; a tree the entry was not deployed to
 * is skipped (dev-only and prod-only scripts are legitimate).
 */
function verifyDeployedClients(targets, failed) {
  const names = targets.filter((t) => t.group === "web-ext" && !failed.includes(t.name)).map((t) => t.name);
  if (!names.length) return [];
  const res = scanDeployedTrees({ ids: names });
  for (const m of res.missing) {
    console.error(`✋ [client] [${m.root}] ${m.id}: entry declares client "${m.path}" but the deployed tree has no such file — its deploy script skipped the client build/copy (build first, then copy dist/ unconditionally; cf. aiti-plan-review / aiti-git-trace)`);
  }
  console.log(`[client] 部署后校验 client bundle：${res.checked.length} 棵树已核对，缺失 ${res.missing.length}${res.dynamic.length ? `，非字面量声明 ${res.dynamic.length} 处无法静态核对（${res.dynamic.map((d) => d.id).join(", ")}）` : ""}`);
  return [...new Set(res.missing.map((m) => m.id))];
}

// ---------- 执行 ----------
/**
 * Report entries whose deploy script does not parse --prod/--dev.
 *
 * The target flag lives with the child script (it owns the tree list), so this script can only
 * forward it: a child that never looks at the flag keeps its own behaviour (usually dual-write).
 * Saying that out loud beats the 2026-11-30 surprise where `--only aiti-containers --prod`
 * reported success while the prod tree was never written.
 */
function reportTargetCoverage(targets) {
  if (!TARGET_ARG.length) return;
  const deaf = targets.filter((t) => {
    if (t.group === "core") return false; // in-repo builds, no deployment tree involved
    const script = t.cmd && t.cmd[1];
    if (!script || !script.endsWith(".mjs")) return false;
    try {
      const body = readFileSync(script, "utf8");
      return !body.includes("--prod") && !body.includes("--dev");
    } catch { return false; }
  });
  if (deaf.length) {
    const names = deaf.length <= 12 ? deaf.map((t) => t.name).join(", ")
      : deaf.slice(0, 8).map((t) => t.name).join(", ") + ` … 共 ${deaf.length} 个`;
    console.log(`[target] ${TARGET_ARG[0]}：${deaf.length} 个条目的 deploy 脚本不解析该 flag（按各脚本自身行为部署）：${names}`);
  }
}
function runEntry(e) {
  console.log(`\n━━━ [${e.name}] ${e.title} ━━━`);
  if (e.fn) { e.fn(); return true; }
  // PI_WEB_DEFER_RELOAD=1：子部署脚本末尾的 reloadInstances 跳过（打印 defer），
  // 由本脚本收尾统一执行一轮——批次合并，避免 N 条目逐个全量热重载。
  const r = spawnSync(e.cmd[0], e.cmd.slice(1), {
    windowsHide: true,
    cwd: REPO,
    stdio: "inherit",
    env: { ...process.env, PI_WEB_DEFER_RELOAD: "1" },
  });
  if (r.status !== 0) { console.error(`[${e.name}] deploy 失败（exit ${r.status ?? r.error?.code}）`); return false; }
  if (e.group === "web-ext") syncDeclaredIcons(e.name);
  return true;
}
function restartBridge() {
  const active = spawnSync("systemctl", ["is-active", "--quiet", "aiti-bridge"]).status === 0;
  if (!active) { console.log("[bridge] 独立桥 aiti-bridge 未在运行，跳过重启"); return; }
  const r = spawnSync("systemctl", ["restart", "aiti-bridge"]);
  if (r.status === 0) console.log("[bridge] ✓ systemctl restart aiti-bridge（独立桥跑仓库源码，重启即新）");
  else console.log("[bridge] ✗ 重启失败——手动执行：systemctl restart aiti-bridge");
}

function main() {
  return mainAsync();
}

async function mainAsync() {
  const state = loadState();
  if (!state.entries) state.entries = {};
  const head = headRev();
  const changed = computeChanged(state, head);

  // Protocol declaration precheck (warn-only, never blocks): the extension package.json's piWeb.protocol
  // (missing/stale declarations do not stop the deploy; the warning points at extman's AI upgrade).
  try {
    // Optional external quality gates (a separate policy repo on dev machines); unset → precheck skipped.
    const gatesDir = process.env.AITI_GATES_DIR || "";
    if (!gatesDir || !existsSync(join(gatesDir, "check-ext-protocol.mjs"))) throw new Error("no gates");
    const r = spawnSync(NODE, [join(gatesDir, "check-ext-protocol.mjs"), "--json", "--warn"], { windowsHide: true, cwd: REPO, encoding: "utf8" });
    const j = JSON.parse(r.stdout || "{}");
    if (j && j.ok === false && j.summary) {
      const s = j.summary;
      console.warn(`⚠ [协议预检] 扩展协议声明异常：missing=${s.missing} invalid=${s.invalid} stale=${s.stale} incompatible=${s.incompatible} too_new=${s.too_new}（不阻断部署）`);
    }
  } catch { /* 预检失败不影响部署 */ }

  // Fail fast on a typo: an unknown --only/--skip name used to end as "0 targets" with exit 0,
  // which reads as "deployed but nothing changed" (the same class of silent no-op as the
  // repeated-flag bug above).
  const knownNames = new Set(ENTRIES.map((e) => e.name));
  const unknown = [...new Set([...(ONLY || []), ...SKIP])].filter((n) => !knownNames.has(n));
  if (unknown.length) {
    console.error(`[deploy-all] 未知条目：${unknown.join(", ")}（--only/--skip 只接受部署条目名；--list 列全部）\n`);
    process.exit(2);
  }
  // Direct-mounted entries are legitimate names with nothing to deploy; say it instead of
  // silently vanishing from the target list.
  const onlyDirect = ONLY ? ONLY.filter((n) => ENTRIES.some((e) => e.name === n && e.group === "direct")) : [];
  if (onlyDirect.length) console.log(`[deploy-all] 直连条目无需部署（改源码即生效）：${onlyDirect.join(", ")}`);

  // 将被部署的条目（DRY/LIST 也用它做冲突预告）
  const targets = ENTRIES.filter((e) => e.group !== "direct"
    && changed.get(e.name).any && !SKIP.includes(e.name) && (!ONLY || ONLY.includes(e.name)));

  reportTargetCoverage(targets);

  // 防呆：冲突标记检查（部署前 fail-fast；--dry-run 只预告不阻断；--list 不扫）
  if (!LIST && targets.length) {
    const hits = scanConflicts([...new Set(targets.flatMap((t) => t.paths))]);
    if (hits.length) {
      const detail = hits.map((h) => "  " + h).join("\n");
      if (DRY) {
        console.warn(`⚠ [防呆] 检测到 ${hits.length} 处 git 冲突标记，正式部署会中止（--dry-run 仅预告）：\n${detail}`);
      } else if (ALLOW_CONFLICTS) {
        console.warn(`⚠ [防呆] 检测到 ${hits.length} 处 git 冲突标记（--allow-conflicts 显式允许，继续）：\n${detail}`);
      } else {
        console.error(`✋ [防呆] 中止部署：工作区存在未解决的 git 冲突标记（${hits.length} 处），会被 deploy 成坏产物。\n${detail}\n请先解决冲突后重试；确需强行部署加 --allow-conflicts。`);
        process.exit(1);
      }
    }
  }

  if (LIST || DRY) {
    console.log(`aiti-ai 部署清单（HEAD ${head ? head.slice(0, 9) : "?"}${ALL ? " · --all 全量" : ""}）：\n`);
    for (const e of ENTRIES) {
      if (e.group === "direct") { console.log(`  ○ ${e.name.padEnd(22)} 直连·无需部署 — ${e.title}`); continue; }
      const ch = changed.get(e.name);
      const trees = TREES.filter((tree) => ch[tree]);
      const mark = e.always ? "◆ 必跑" : ch.any ? `● 变更(${trees.join(",")})` : "  无变更";
      const sel = ONLY && !ONLY.includes(e.name) ? "（--only 未选）" : SKIP.includes(e.name) ? "（--skip）" : "";
      console.log(`  ${mark}  ${e.name.padEnd(22)} ${sel}${e.title}`);
    }
    const n = ENTRIES.filter((e) => e.group !== "direct" && changed.get(e.name).any && !SKIP.includes(e.name)).length;
    console.log(`\n共 ${ENTRIES.filter((e) => e.group !== "direct").length} 个部署条目，本次变更 ${n} 个。`);
    if (LIST) return;
    if (!n) { console.log("无变更，无需部署。"); return; }
    if (DRY) { console.log("(--dry-run 未执行)"); return; }
  }

  console.log(`部署 ${targets.length} 个条目：${targets.map((t) => t.name).join(", ") || "（无）"}`);
  const failed = [];
  let restartBridgeNow = RESTART_BRIDGE;
  let done = 0;
  for (const e of targets) {
    done++;
    console.log(`\n【${done}/${targets.length}】`);
    // bridge 重启判定要在写状态前用旧记录判（core 相对上次部署是否变了）
    if (e.restartBridgeIf && TREES.some((tree) => pathChanged(treeEntries(state, tree), "_core", e.restartBridgeIf, head))) restartBridgeNow = true;
    if (runEntry(e)) {
      for (const tree of TREES) {
        treeEntries(state, tree)[e.name] = { head, dirty: dirtySig(e.paths), at: new Date().toISOString() };
        // Affected shared dependencies are recorded too, so the next run does not repeat the cascade.
        for (const t of SHARED_TRIGGERS) {
          if (t.affects(e)) treeEntries(state, tree)[t.key] = { head, dirty: dirtySig(t.paths), at: new Date().toISOString() };
        }
      }
      saveState(state); // per-entry persistence: an interrupted run resumes next time
    } else failed.push(e.name);
  }

  // Post-deploy verification: a declared client bundle must be in the tree that now ships it.
  for (const id of verifyDeployedClients(targets, failed)) failed.push(id);

  // 直连条目提示（只打一次）
  if (!LIST && !DRY) for (const e of directEntries) console.log(`[直连] ${e.name}：${e.title}`);

  if (restartBridgeNow) { console.log(""); restartBridge(); }

  // ── 批次合并热重载（收尾统一执行）：子条目部署脚本被 PI_WEB_DEFER_RELOAD=1 defer 掉的 reload ──
  // 只发一轮（dev+prod 各 1 次 POST）；允许失败永不影响退出码。无实际部署（list/dry-run）不触发。
  // Core-group entries only build in-repo dist outputs (consumed in place, no deployed tree
  // changes) — a run whose targets are all core entries must not fire the batch reload round.
  const needsReload = targets.some((t) => t.group !== "core");
  if (!LIST && !DRY && targets.length > 0 && needsReload) {
    try {
      const { reloadInstances } = await import("../extensions/_shared/reload-instances.mjs");
      await reloadInstances("[deploy-all] ");
    } catch (e) {
      console.log("[deploy-all] 统一 reload 未执行（" + String((e && e.message) || e) + "）— 需手动 POST /api/extensions/reload");
    }
  }

  state.lastHead = head; // 兼容旧字段
  state.updatedAt = new Date().toISOString();
  saveState(state);

  console.log(`\n━━━ 汇总：成功 ${targets.length - failed.length} / ${targets.length}${failed.length ? `，失败：${failed.join(", ")}` : ""} ━━━`);
  console.log("提示：bridge-core 更新需重启 pi-web 进程才生效（桥单例跨 reload）——生产重启须用户确认，本脚本不自动做。");
  if (failed.length) process.exit(1);
}

main().catch((e) => { console.error("[deploy-all] 未捕获错误：", e); process.exit(1); });
