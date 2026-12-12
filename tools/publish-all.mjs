#!/usr/bin/env node
// publish-all.mjs（aiti-ai 发布快照仓适配版）——源自私有源仓同名脚本（pi-web-ext/tools/publish-all.mjs），
// 目录映射适配本仓布局：ROOT=extensions、插件根=pi-plugins+packages、_shared 不发布。
// 双源注意：私有源仓侧逻辑变更需同步本副本（发布域以本仓为自治事实源）。
// 增量语义：本地 package.json version 未在 registry versions 中 → 构建 + 发布；已存在 → 跳过。
// 范围（2026-09-09 起）：
//   - pi-web-ext/* 全部扩展
//   - 仓根 pi 插件：pi-models-combo、pi-subagents、pi-git-trace、pi-ext/*（plan-sandbox 等）
//   - private 包（如 pi-ext/qoder-private）保持 private：adopt 不改名不去 private，发布阶段自动跳过
// 用法：
//   node tools/publish-all.mjs [--dry-run] [--only <dir>,...] [--bump patch|minor|major]
//   --only 匹配目录短名（pi-web-ext 下为目录名；插件为包目录名，如 pi-models-combo、plan-sandbox）
// 首次使用先把各包 package.json 的 name 改为 @aiti-ai/<name> 并去掉需要发布的包的 private：
//   node tools/publish-all.mjs --adopt   # 只做改名/去 private 预处理，不发布（private 包不动）

import { readFileSync, writeFileSync, existsSync, readdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir, homedir } from "node:os";
import { join, basename, dirname, resolve, sep, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync, execSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { extProtocolInfo } from "../extensions/_shared/ext-protocol.mjs";
import { readHostCompatDeclaration, parseHostRange, rangeFloor, compareHostVersions } from "../extensions/_shared/host-compat.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "extensions");
const REPO = resolve(ROOT, "..");
// The pi-web version this checkout builds — an extension may not demand a newer host.
const HOST_VERSION = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8")).version;
const SCOPE = "@aiti-ai";
// 示例/模板目录不对外发布
// v3：_shared（@aiti-ai/ext-shared 共享层）纳入发布——4 个扩展 package.json 声明依赖它，
// 不上源则官方安装不可解析（审核 D12）
// demo/ is published on purpose (the canonical reference extension for authors); it stays out of the
// pi-web distribution through package.json files ("!extensions/demo"), the docker EXCLUDE and the
// bundled-package skip list — those are independent of npm publishing.
// aiti-crash-fatal is dev-only (it deliberately breaks core files) — never let it reach any registry.
const EXCLUDE = new Set(["demo-lazy", "sm-demo-source", "templates", "shared", "aiti-crash-fatal"]); // _shared 是 @aiti-ai/ext-shared 包源，必须发布（22 扩展的运行时依赖）
// 仓根 pi 插件根（相对 REPO）：自身或一级子目录有 package.json 即纳入。
// packages/ = aiti-devtools 全家桶（vite/webpack/nuxt/astro 载体插件 + core/inject/bridge/agent/pi）
// ——用户应用「npm i -D @aiti-ai/aiti-devtools-vite」的接入面，不发布则文档安装方式全是空谈
const PLUGIN_ROOTS = ["pi-plugins", "packages"];
// integrations/ = 外部 agent 载体适配（DSH/DeepSeek Harness、opencode、openclaw、browser-ext）——
// 两层嵌套（integrations/<repo>/<pkg>），2026-11-15 起 dsh 系插件走同一发布链（docs/pi-secret-mask-dsh-port-plan.md §6）
const INTEGRATION_ROOTS = ["integrations"];
// examples/ = runnable reference integrations published for docs/deeplinks. They are standalone:
// each one depends on the published carrier plugin and never pulls the pi-web distribution.
const EXAMPLE_ROOTS = ["examples"];

const args = process.argv.slice(2);
const has = (f) => args.includes(f);
const opt = (f) => {
  const i = args.indexOf(f);
  return i >= 0 ? args[i + 1] : null;
};
const DRY = has("--dry-run");
const ADOPT = has("--adopt");
const ONLY = opt("--only") ? opt("--only").split(",").map((s) => s.trim()) : null;
const BUMP = opt("--bump");
// 治理逃生口：缺协议声明也强行发布（详见 docs/pi-web-ext-protocol.md）
const ALLOW_MISSING_PROTOCOL = has("--allow-missing-protocol");
// v3 内容哈希变更检测：源码变了→自动 bump patch→发布；没变→跳过。
// 哈希以 contentHash 字段写进发布的 package.json → **npm registry 即为唯一事实源**
// （本地/GHA/docker 均通过 npm view 查询，零本地状态文件）。
// --force 覆盖哈希检测强发。
const FORCE = has("--force");
// --converge-hashes: treat a REGISTRY hash that only matches the legacy symlink-contaminated form
// as "changed" instead of "unchanged", so one publish run republishes those packages at a new patch
// version and their manifest records the clean hash. Without it the tolerance below keeps them quiet
// forever (that is the everyday behaviour: no spurious bumps).
const CONVERGE = has("--converge-hashes");
// --write-versions: run the same decision matrix, write the resulting versions into package.json
// and stop before publishing. Used to land a version bump in git so CI publishes EXACTLY those
// versions (a CI auto-bump is ephemeral, which is how local versions drifted behind the registry).
const WRITE_VERSIONS = has("--write-versions");
/** Collect the files the hash covers (source only: dist/node_modules/vendor and logs are out). */
function collectHashFiles(pkgDir) {
  const files = [];
  const collect = (d) => {
    let entries;
    try { entries = readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of entries) {
      const p = join(d, e.name);
      // Skip by NAME before looking at the type: CI symlinks each extension's node_modules to the
      // shared build root, and a symlink reports isDirectory() === false — the name then fell into
      // the file branch and entered the hash, so the same source hashed differently on the runner
      // than in a checkout (2026-12-12: local 10291751… vs CI 51aaf4e0… for aiti-extman 0.1.27).
      // The same guard covers a symlinked dist/ and any dangling link.
      if (["node_modules", ".git", "__pycache__", "vendor", "dist", ".aiti-trace"].includes(e.name)) continue;
      if (e.isDirectory()) collect(p);
      else if (!/\.tgz$|\.log$|\.tsbuildinfo$/.test(e.name) && !(d === pkgDir && e.name === "package.json")) {
        files.push({ rel: p.slice(pkgDir.length + 1).replace(/\\/g, "/"), p });
      }
    }
  };
  collect(pkgDir);
  // 字节序确定性排序 —— localeCompare 依赖 ICU locale，CI/本地排序不同会让同内容算出不同 hash（2026-11-18 实测）
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return files;
}

/**
 * The hash recorded on the registry for "source unchanged" comparisons.
 *
 * publishedHashOf() also accepts the pre-2026-12-12 contaminated form, where `node_modules` was a
 * symlink in the runner's tree and only its NAME was hashed. 72 packages carry that value; without
 * this tolerance every one of them would bump a patch version on its next publish.
 */
function hashOfFiles(files, extraNames = []) {
  const hash = createHash("sha256");
  const list = extraNames.length === 0
    ? files
    : [...files, ...extraNames.map((rel) => ({ rel, p: null }))].sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const f of list) {
    hash.update(f.rel);
    if (!f.p) continue;
    try { hash.update(readFileSync(f.p)); } catch {}
  }
  return hash.digest("hex").slice(0, 16);
}

function contentHash(pkgDir) {
  const files = collectHashFiles(pkgDir);
  // Hash-input dump for drift hunts: the published manifest's contentHash is the only record of
  // what a runner hashed, and "same source, different hash" is otherwise unfalsifiable. Opt-in
  // (AITI_DEBUG_HASH=1) because the list is long.
  if (process.env.AITI_DEBUG_HASH) {
    console.log(`[contentHash] ${pkgDir}: ${files.length} file(s)`);
    for (const f of files) console.log(`[contentHash]   ${f.rel}`);
  }
  return hashOfFiles(files);
}

/** True when a registry contentHash describes the current source (clean, or the legacy symlink form). */
function publishedHashMatches(publishedHash, files) {
  if (!publishedHash) return false;
  if (publishedHash === hashOfFiles(files)) return true;
  return publishedHash === hashOfFiles(files, ["node_modules"]);
}

// v3 双目标源：AITI_NPM_TARGET=official|staging（env）或 --target <t>（CLI 覆盖）
//   official（默认）：registry.npmjs.org —— 正式发布主渠道；每包发布前强制跑审核门禁
//     （release-audit.mjs 机械项，FAIL 即拒发——公开不可撤回）
//   staging：内部私仓 —— 测试发布源（预发布 -beta 验证 + 私有件 pi-subagents）；URL 属内部值，env 注入
const TARGET = (() => {
  const ti = args.indexOf("--target");
  if (ti >= 0 && ["staging", "official", "aliyun"].includes(args[ti + 1])) return args[ti + 1];
  const env = process.env.AITI_NPM_TARGET;
  if (["staging", "official", "aliyun"].includes(env)) return env;
  return "official";
})();
// ---- 本机私有配置（staging 私仓 URL 等；~/.aiti/release-redact.json，CI 用 env AITI_RELEASE_REDACT 注入）----
function loadPrivConfig() {
  const raw = process.env.AITI_RELEASE_REDACT;
  if (raw) {
    try { return JSON.parse(raw); } catch { console.error("[publish-all] AITI_RELEASE_REDACT 不是合法 JSON——忽略"); }
  }
  try { return JSON.parse(readFileSync(join(homedir(), ".aiti", "release-redact.json"), "utf8")); }
  catch { return null; }
}
const PRIV = loadPrivConfig();
if (!PRIV) console.warn("[publish-all] 未找到 ~/.aiti/release-redact.json——staging 私仓回退官方源/env");
const REGISTRIES = {
  staging: PRIV?.stagingRegistry || process.env.AITI_STAGING_REGISTRY || "https://registry.npmjs.org/", // staging 私仓从本机 ~/.aiti/release-redact.json 加载（CI 用 env AITI_RELEASE_REDACT）
  official: "https://registry.npmjs.org/",
  // 阿里云制品库（正式仓备选）：独立凭据 env（ALIYUN_NPM_USERNAME/ALIYUN_NPM_PASSWORD），
  // publish 时生成临时 userconfig 注入；私有源可覆盖重发，不跑 official 门禁
  aliyun: "https://packages.aliyun.com/63a415398d9a873a30aae528/npm/npm-registry/",
};

// aliyun 凭据 → 临时 userconfig（NPM_CONFIG_USERCONFIG 注入全部 npm 子命令）；
// 凭据只进 tmp 文件（进程结束即弃），不入仓不入 ~/.npmrc
function aliyunUserconfig() {
  const u = process.env.ALIYUN_NPM_USERNAME, p = process.env.ALIYUN_NPM_PASSWORD;
  if (!u || !p) throw new Error("target=aliyun 需要环境变量 ALIYUN_NPM_USERNAME / ALIYUN_NPM_PASSWORD");
  const hostPath = REGISTRY.replace(/^https?:\/\//, "").replace(/\/$/, "");
  const f = join(mkdtempSync(join(tmpdir(), "aliyun-npmrc-")), "npmrc");
  writeFileSync(f, [
    `//${hostPath}/:username=${u}`,
    `//${hostPath}/:_password=${Buffer.from(p).toString("base64")}`,
    `//${hostPath}/:always-auth=true`,
    `registry=${REGISTRY}`,
  ].join("\n") + "\n");
  return f;
}
const REGISTRY = REGISTRIES[TARGET];
// Private staging host for lock rewriting (machine-local config/env; never committed).
const STAGING_HOST = REGISTRIES.staging.replace(/^https?:\/\//, "").replace(/\/+$/, "");
// Plain substring needle instead of RegExp: exact host match, no metacharacter escaping
// to get wrong when the staging host comes from machine-local config.
const STAGING_LOCK_NEEDLE =
  STAGING_HOST && STAGING_HOST !== "registry.npmjs.org"
    ? `https://${STAGING_HOST}`
    : null;

// --help: enumerate usage instead of silently starting a publish run
if (has("--help") || has("-h")) {
  console.log(`usage: node tools/publish-all.mjs [flags]

  --target staging|official|aliyun   registry channel (default: official)
  --dry-run                          decide + report, publish nothing
  --converge-hashes                  republish packages whose registry contentHash is the legacy
                                     symlink-contaminated form (one patch bump each; every-day runs
                                     treat those as unchanged)
  --write-versions                   decide + write package.json versions, publish nothing
  --only <dir>[,<dir>...]            restrict to package dir names (substring match)
  --bump patch|minor|major           bump versions before publishing
  --adopt                            rename / un-private pre-pass only, no publish
  --allow-missing-protocol           publish without an aitiExtProtocol declaration
  --yes                              required for a LOCAL (non-CI) official publish
  -h, --help                         this help`);
  process.exit(0);
}

// The default target is official — an accidental bare run must not fire a
// public, irreversible publish train from an interactive shell. CI passes
// --target explicitly and is exempt; an explicit --target/--env on the local
// command line counts as intent and passes without --yes.
if (
  TARGET === "official" && DRY === false &&
  !process.env.CI && !process.env.GITHUB_ACTIONS &&
  !args.includes("--target") && !process.env.AITI_NPM_TARGET &&
  !has("--yes")
) {
  console.error("[publish-all] refusing an implicit OFFICIAL publish: the default target is the public npmjs registry.\n" +
    "  - staging (test channel):  node tools/publish-all.mjs --target staging\n" +
    "  - dry run (no publish):    node tools/publish-all.mjs --dry-run\n" +
    "  - official (intended):     add --target official (or --yes / AITI_NPM_TARGET=official)");
  process.exit(1);
}
const NPM_ENV_EXTRA = TARGET === "aliyun" ? { NPM_CONFIG_USERCONFIG: aliyunUserconfig() } : {};

// Official publishes: external-repo floors (content-share etc.) must already be on
// npmjs. Sibling repos are published by their own workflows; without this gate the
// first symptom is a raw ETARGET while the shared build root installs.
if (TARGET === "official" && !DRY) {
  try {
    execFileSync(process.execPath, [join(REPO, "scripts", "check-external-deps.mjs"), "--target", "official"], {
      cwd: REPO,
      stdio: "inherit",
    });
  } catch {
    console.error("[publish-all] ✗ external dependency floors missing on npmjs — run the owning repo's publish workflow first (command above)");
    process.exit(1);
  }
}
// official 门禁：单包机械审核（--fix 关闭——门禁只拦不改；要改用 release-audit --fix 先行）
const AUDIT_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), "release-audit.mjs");
function officialAuditGate(dir) {
  const r = spawnSync(process.execPath, [AUDIT_SCRIPT, "--only", dir, "--target", "official"], {
    cwd: REPO, encoding: "utf8", timeout: 180_000,
  });
  return { ok: r.status === 0, output: (r.stdout || "") + (r.stderr || "") };
}

// Pre-publish gate (v4): an extension's CLIENT sources must type-check. A missing import ships as
// a runtime ReferenceError (aiti-codehub 0.1.6: `apiUrl` used without an import, the panel threw on
// open) and esbuild does not type-check, so nothing in the old pipeline could see it. Same policy
// as the audit gate: FAIL refuses the package, --force is the documented emergency exit.
const TYPE_SCRIPT = join(REPO, "scripts", "check-ext-client-types.mjs");
function clientTypeGate(dir) {
  const r = spawnSync(process.execPath, [TYPE_SCRIPT, "--root", REPO, "--only", dir], {
    cwd: REPO, encoding: "utf8", timeout: 600_000,
  });
  return { ok: r.status === 0, output: (r.stdout || "") + (r.stderr || "") };
}

// ---- 收集包清单：entry = { dir: 唯一短名（--only/显示），pkgDir: 绝对路径，pjPath, p } ----
const pkgs = [];
function addPkg(pkgDir) {
  const pjPath = join(pkgDir, "package.json");
  let p;
  try { p = JSON.parse(readFileSync(pjPath, "utf8")); } catch { return; }
  pkgs.push({ dir: basename(pkgDir), pkgDir, pjPath, p });
}
for (const d of readdirSync(ROOT)) {
  const pj = join(ROOT, d, "package.json");
  if (existsSync(pj)) addPkg(join(ROOT, d));
}
for (const rel of PLUGIN_ROOTS) {
  const abs = join(REPO, rel);
  if (existsSync(join(abs, "package.json"))) { addPkg(abs); continue; }
  if (!existsSync(abs)) continue;
  for (const d of readdirSync(abs, { withFileTypes: true })) {
    if (d.isDirectory() && existsSync(join(abs, d.name, "package.json"))) addPkg(join(abs, d.name));
  }
}
// integrations：容器目录两层扫描（integrations/<repo>/[<pkg>/]package.json）
for (const rel of INTEGRATION_ROOTS) {
  const abs = join(REPO, rel);
  if (!existsSync(abs)) continue;
  for (const repo of readdirSync(abs, { withFileTypes: true })) {
    if (!repo.isDirectory()) continue;
    const repoDir = join(abs, repo.name);
    if (existsSync(join(repoDir, "package.json"))) { addPkg(repoDir); continue; }
    for (const d of readdirSync(repoDir, { withFileTypes: true })) {
      if (d.isDirectory() && existsSync(join(repoDir, d.name, "package.json"))) addPkg(join(repoDir, d.name));
    }
  }
}

for (const rel of EXAMPLE_ROOTS) {
  const abs = join(REPO, rel);
  if (!existsSync(abs)) continue;
  for (const d of readdirSync(abs, { withFileTypes: true })) {
    if (d.isDirectory() && existsSync(join(abs, d.name, "package.json"))) addPkg(join(abs, d.name));
  }
}

// registry 信息：curl 拉完整 packument（npm view 的 install-v1 缩略 Accept 在阿里云 lazy
// proxy 上不触发上游拉取恒 404——完整 JSON 才 200）。aliyun target 带 Basic 认证。
function registryPackument(fullName) {
  const url = REGISTRY + fullName.replaceAll("/", "%2f");
  const auth = TARGET === "aliyun"
    ? `-H ${JSON.stringify("Authorization: Basic " + Buffer.from(`${process.env.ALIYUN_NPM_USERNAME}:${process.env.ALIYUN_NPM_PASSWORD}`).toString("base64"))}`
    : "";
  try {
    const out = execSync(`curl -s --max-time 30 ${auth} ${JSON.stringify(url)}`, {
      encoding: "utf8", shell: true, timeout: 45_000 }
    );
    const j = JSON.parse(out);
    if (!j || j.error || !j.versions) return null;
    const versions = Object.keys(j.versions);
    const latest = j["dist-tags"] && j["dist-tags"].latest;
    const latestManifest = latest && j.versions[latest];
    return { versions: new Set(versions), latest, latestHash: (latestManifest && latestManifest.contentHash) || null };
  } catch {
    return null;
  }
}

function bump(v, kind) {
  const [a, b, c] = v.split(".").map(Number);
  if (kind === "major") return `${a + 1}.0.0`;
  if (kind === "minor") return `${a}.${b + 1}.0`;
  return `${a}.${b}.${c + 1}`;
}

// ---- adopt 阶段：统一改名 + 去 private + 补 version（private 包保持原样：不改名不去 private）----
if (ADOPT) {
  for (const { dir, pkgDir, pjPath, p } of pkgs) {
    if (EXCLUDE.has(dir)) continue;
    if (p.private) { console.log(`[adopt] ${dir}: private，保持不动`); continue; }
    const want = p.name.includes("/") ? p.name : `${SCOPE}/${p.name}`;
    const changed = [];
    if (p.name !== want) { changed.push(`name ${p.name || "-"} -> ${want}`); p.name = want; }
    if (!p.version) { changed.push("补 version 0.1.0"); p.version = "0.1.0"; }
    if (changed.length) {
      writeFileSync(pjPath, JSON.stringify(p, null, 2) + "\n");
      console.log(`[adopt] ${dir}: ${changed.join("; ")}`);
    }
  }
  console.log("adopt 完成");
  process.exit(0);
}

// ---- 发布阶段 ----
let published = 0, skippedUpToDate = 0, skippedPrivate = 0, skippedProtocol = 0, failed = 0;
/** Packages whose registry contentHash is the pre-fix symlink-contaminated form (--converge-hashes). */
const legacyHashPkgs = [];
/** Packages whose package.json this run rewrote (--write-versions). */
let written = 0;
const report = [];
// Packages that actually landed on the registry this run — installability is smoked
// once after the whole batch (see the [smoke] block below).
const publishedPkgs = [];

// ---- pre-publish materialization: Monaco AMD assets (synced from pi-web-ext/tools/publish-all.mjs) ----
// deploy.mjs syncMonaco only copies assets into local deploy dirs; npm packages must be
// self-contained. Materialize BEFORE the contentHash/audit steps so (a) a monaco upgrade
// triggers the auto-bump instead of shipping changed content under a stale version, and
// (b) the official audit gate actually scans the shipped assets. The extension's own
// tools/materialize-monaco.mjs is fingerprint-idempotent, so the prepack hook inside
// `npm publish` below becomes a no-op skip.
for (const { dir, pkgDir } of pkgs) {
  if (EXCLUDE.has(dir) || (ONLY && !ONLY.includes(dir))) continue;
  let text = "";
  try { text = readFileSync(join(pkgDir, "tools", "deploy.mjs"), "utf8"); } catch { continue; }
  if (!text.includes("monaco-editor/min/vs")) continue;
  const script = join(pkgDir, "tools", "materialize-monaco.mjs");
  if (!existsSync(script)) {
    console.warn(`[publish] ${dir}: deploy.mjs uses monaco assets but tools/materialize-monaco.mjs is missing — npm package would 404 on loader.js`);
    continue;
  }
  const r = spawnSync(process.execPath, [script, pkgDir], { encoding: "utf8" });
  const tail = ((r.stdout || "") + (r.stderr || "")).trim().split("\n").filter(Boolean).pop() || "";
  if (r.status !== 0) console.warn(`[publish] ${dir}: monaco materialization failed (${tail})`);
  else console.log(`[publish] ${dir}: ${tail}`);
}

// ---- pre-publish materialization: local core dists ----------------
// packages/secret-{mask,vault}-core are consumed in place through node_modules symlinks and
// their dist/ is untracked. A package that is skipped (local version below the registry's
// latest) never reaches its own build step, so a dependent that bundles it fails to resolve
// "./dist/index.js" (CI incident 2026-12-12: secret-vault-core could not resolve
// @aiti-ai/secret-mask-core). mtime-idempotent, so it is a no-op when the dists are fresh.
{
  const r = spawnSync(process.execPath, [join(REPO, "scripts", "ensure-core-dists.mjs")], { encoding: "utf8" });
  const lines = ((r.stdout || "") + (r.stderr || "")).trim().split("\n").filter(Boolean);
  for (const line of lines) console.log(`[publish] ${line}`);
  if (r.status !== 0) {
    console.error("[publish] local core dists are missing/stale and could not be built — aborting before the publish loop");
    process.exit(1);
  }
}

for (const { dir, pkgDir, pjPath, p } of pkgs) {
  if (EXCLUDE.has(dir)) continue;
  if (ONLY && !ONLY.includes(dir)) continue;
  if (!p.version) { report.push(`-  ${dir}: 无 version，跳过`); continue; }
  if (p.private) { skippedPrivate++; report.push(`P  ${dir}: private，保持 private，跳过`); continue; }
  // Packages with their own tag-triggered release workflow (native binaries must be
  // published before the wrapper) opt out of contentHash auto-bump/publish here.
  if (p.aitiDisableAutoPublish === true) { report.push(`-  ${dir}: 独立发布（aitiDisableAutoPublish），跳过`); continue; }
  // v3 元数据注入（幂等，缺失才写）：repository/homepage/bugs 指向 aiti-ai org、
  // license 补 MIT——npm 页面展示与消费者溯源需要；跳过的包同样补齐。写回不改
  // contentHash（package.json 已排除出哈希计算）→ 跳过判断不受影响。
  {
    // monorepo 标准形态：url 指向真实存在的公开仓 aiti-ai/aiti-ai（扩展单包仓在
    // GitHub org 上不存在——写 github.com/aiti-ai/<pkg> 是死链），子目录用
    // repository.directory 标注（npm 页面据此展示包内位置）。
    const REPO_URL = "git+https://github.com/aiti-ai/aiti-ai.git";
    const repoDir = pkgDir.startsWith(ROOT + sep)
      ? `extensions/${basename(pkgDir)}`
      : pkgDir.startsWith(join(REPO, "examples") + sep)
        ? `examples/${relative(join(REPO, "examples"), pkgDir).split(sep).join("/")}`
        : pkgDir.startsWith(join(REPO, "packages") + sep)
          ? `packages/${basename(pkgDir)}`
          : pkgDir.startsWith(join(REPO, "integrations") + sep)
            ? `integrations/${relative(join(REPO, "integrations"), pkgDir).split(sep).join("/")}`
            : `pi-plugins/${basename(pkgDir)}`;
    let metaChanged = false;
    if (!p.repository) { p.repository = { type: "git", url: REPO_URL, directory: repoDir }; metaChanged = true; }
    if (!p.homepage) { p.homepage = "https://github.com/aiti-ai/aiti-ai#readme"; metaChanged = true; }
    if (!p.bugs) { p.bugs = { url: "https://github.com/aiti-ai/aiti-ai/issues" }; metaChanged = true; }
    if (!p.license) { p.license = "MIT"; metaChanged = true; }
    if (metaChanged) writeFileSync(pjPath, JSON.stringify(p, null, 2) + "\n");
  }
  // pi-web-ext 扩展协议声明治理（docs/pi-web-ext-protocol.md）：缺/非法声明拒发该包；过期发警告但放行。
  // 注意作用域仅 pi-web-ext/*——仓根 pi 插件（combo/subagents/git-trace/pi-ext/*）不适用本字段。
  if (pkgDir.startsWith(ROOT + sep)) {
    const declaredProto = p.piWeb?.protocol ?? p.aitiExtProtocol;
    const proto = extProtocolInfo(declaredProto);
    if (proto.state === "missing" || proto.state === "invalid") {
      if (!ALLOW_MISSING_PROTOCOL) {
        skippedProtocol++;
        report.push(`✗  ${dir}@${p.version}: 缺/非法协议声明（piWeb.protocol / aitiExtProtocol）（跳过发布；修复：package.json 加 "piWeb": { "protocol": "1.0" }，或 extman 的 AI 升级 skill；--allow-missing-protocol 可强制）`);
        continue;
      }
    } else if (proto.state !== "ok") {
      console.log(`[协议警告] ${dir}: 声明=${declaredProto} state=${proto.state}${proto.upgradeRefs.length ? "（迁移手册 " + proto.upgradeRefs.join(" → ") + "）" : ""}`);
    }
  }
  // Host-version requirement (piWeb.host / hostFeatures): valid syntax + floor <= this checkout's
  // pi-web version. Publishing an extension that already requires an unreleased host is exactly the
  // "extension update ships before the host" failure this mechanism exists to prevent.
  if (pkgDir.startsWith(ROOT + sep)) {
    const decl = readHostCompatDeclaration(p);
    const hostProblems = [...decl.errors];
    if (decl.host && !parseHostRange(decl.host)) hostProblems.push(`piWeb.host is not a valid range: ${decl.host}`);
    const floor = decl.host ? rangeFloor(decl.host) : null;
    if (floor) {
      const cmp = compareHostVersions(floor.version, HOST_VERSION);
      if (cmp === null || cmp > 0 || (floor.exclusive && cmp === 0)) {
        hostProblems.push(`piWeb.host floor ${floor.exclusive ? ">" : ">="} ${floor.version} is above this checkout's pi-web ${HOST_VERSION}`);
      }
    }
    for (const feature of decl.features) {
      const cmp = compareHostVersions(feature.since, HOST_VERSION);
      if (cmp === null || cmp > 0) hostProblems.push(`piWeb.hostFeatures.${feature.name} needs ${feature.since}, above this checkout's pi-web ${HOST_VERSION}`);
    }
    if (hostProblems.length > 0) {
      report.push(`✗  ${dir}@${p.version}: 宿主版本要求不合法（${hostProblems.join("；")}）——跳过发布（扩展不得先于宿主发版；见 docs/pi-web-ext-host-version-requirement-plan.md）`);
      continue;
    }
  }
  const fullName = p.name.startsWith(SCOPE + "/") ? p.name : `${SCOPE}/${p.name}`;
  let version = p.version;
  // aliyun lazy proxy 下 npm view 恒 404——直接走 curl 完整 packument（npmjs 同样支持，
  // 两分支统一走一个实现——旧的 registryInfo 在 packument 化重构后未清理，已删除）
  const info = registryPackument(fullName);

  // v3 内容哈希变更检测：源码变了→自动 bump patch→发布；没变→跳过。
  // 哈希以 contentHash 字段写进发布的 package.json → **npm registry 即为唯一事实源**
  // （本地/GHA/docker 均通过 npm view 查询，零本地状态文件）。
  // **contentHash 不可用（旧包无字段/包不存在）视为变更** → auto bump（版本被占时）→
  // 发布带 contentHash 的新版本，全量包一次收敛进新体系。--force 覆盖强发。
  const hashFiles = collectHashFiles(pkgDir);
  const curHash = contentHash(pkgDir);
  // Per-version contentHash (NOT the latest-tag version's): the staged-channels
  // release publishes official under the `next` dist-tag and latest only moves at
  // promote time (promote-release.yml), so any latest-based lookup would re-detect
  // already-shipped versions as "changed" and bump them forever. aliyun keeps its
  // lazy-proxy latestHash special case (below).
  let publishedHash = null;
  try {
    publishedHash = execSync(`npm view ${JSON.stringify(`${fullName}@${version}`)} contentHash --json --registry ${REGISTRY}`, {
      encoding: "utf8", timeout: 30_000, env: { ...process.env, ...NPM_ENV_EXTRA },
    }).trim().replace(/^"/, "").replace(/"$/, "");
  } catch { publishedHash = null; }
  if (!publishedHash || publishedHash === "undefined" || publishedHash === "") publishedHash = null;
  if (TARGET === "aliyun") publishedHash = (info && info.latestHash) || null;
  const versionOnRegistry = info && info.versions.has(version);
  // 元数据收敛检查：npm 版本不可变 → 元数据修正只能随新版本发布。源上 latest 的
  // repository 未指向真实公开仓 aiti-ai/aiti-ai（缺失或旧死链形态
  // github.com/aiti-ai/<pkg>，org 上无单包仓）→ 视为变更走 bump 重发。
  let metaOnRegistry = "";
  try {
    metaOnRegistry = execSync(`npm view ${JSON.stringify(fullName)} repository.url --json --registry ${REGISTRY}`, {
      encoding: "utf8", timeout: 30_000, env: { ...process.env, ...NPM_ENV_EXTRA },
    }).trim().replace(/^"/, "").replace(/"$/, "");
  } catch { metaOnRegistry = ""; }
  const metaOk = metaOnRegistry.includes("github.com/aiti-ai/aiti-ai");
  const hashUnchanged = CONVERGE ? publishedHash === curHash : publishedHashMatches(publishedHash, hashFiles);
  if (CONVERGE && publishedHash !== null && publishedHash !== curHash) legacyHashPkgs.push(`${dir}@${version}`);
  if (!FORCE && !BUMP && publishedHash !== null && hashUnchanged && versionOnRegistry && metaOk) {
    // registry 有 contentHash 且与当前内容一致、且本地版本就是源上版本 → 跳过。
    // 本地版本高于源上（版本未注册）时不走此分支：内容即使一致也照发该高版本
    //（staging 测试发了多版 → 上官方直接用高版本，不 bump 不跳过）
    skippedUpToDate++;
    report.push(`=  ${dir}@${version}: 内容未变（hash ${curHash.slice(0, 8)}），跳过`);
    continue;
  }
  if (!FORCE && !BUMP && info?.latest && semLt(version, info.latest)) {
    // 本地版本低于源上 latest → 跳过（发布倒退版本没有意义；并行开发 WIP 版本号未追平，
    // 等本地版本 ≥ latest 时正常发布）。独立于 versionOnRegistry：0.1.5 < 0.1.9 即使
    // 0.1.5 未注册同样跳过。
    skippedUpToDate++;
    report.push(`=  ${dir}@${version}: 本地版本低于源上 latest ${info.latest}，跳过`);
    continue;
  }
  if (!FORCE && !BUMP && versionOnRegistry) {
    version = bump(p.version, "patch");
    p.version = version;
    // dry-run must not write back: an unbumped-but-never-published higher version would
    // make the next run take the "local higher version not on registry → publish as-is"
    // branch and ship an empty bump (2026-11-14 incident)
    if (!DRY) writeFileSync(pjPath, JSON.stringify(p, null, 2) + "\n");
    report.push(publishedHash === null
      ? `^  ${dir}: contentHash 不可用（旧包），视为变更，版本自动 bump → ${version}`
      : `^  ${dir}: 内容变更，版本自动 bump → ${version}`);
  }
  // else：版本未被占用（首次发布/新版本）→ 按当前版本直接发布
  // 构建（门禁前）：official 门禁含 C9（dist 存在性）——构建必须先于门禁，否则首次发布
  // 的扩展（树内无 dist）一律被 C9 拒发（2026-11-11 CI 实测 64/75 假拒）。构建成功后
  // dist 非空，发布块内的同款检查自然跳过（幂等）。DRY 也构建——让 dry-run 报告反映
  // 真实可发布性。
  {
    const isPackages0 = pkgDir.startsWith(join(REPO, "packages") + sep);
    const buildScript0 = p.scripts?.["build:client"] && p.scripts["build:client"].trim() !== "true"
      ? "build:client"
      : isPackages0 && p.scripts?.build ? "build" : null;
    if (buildScript0) {
      const _dist0 = join(pkgDir, "dist");
      if (existsSync(_dist0) && readdirSync(_dist0).length > 0) {
        console.log(`[publish] ${dir}: dist 已存在，跳过 ${buildScript0}`);
      } else {
        // 构建失败只跳过本包（failed++）而非整个脚本崩溃——一个扩展的 client 构建坏
        // 不应拖死其余全部包的发布（2026-11-14 aiti-sheet-univer 缺 @tailwindcss/postcss 实测）
        try {
          execSync(`npm run ${buildScript0}`, { cwd: pkgDir, stdio: "inherit" });
        } catch (e) {
          failed++;
          report.push(`✗  ${dir}: ${buildScript0} 构建失败——跳过该包`);
          continue;
        }
      }
    }
  }
  if (WRITE_VERSIONS) {
    // Nothing below this point may run: the gates and npm publish are the real release, and this
    // mode exists to land the bump in git first (CI then publishes the exact same versions).
    if (!DRY) writeFileSync(pjPath, JSON.stringify(p, null, 2) + "\n");
    written++;
    report.push(DRY
      ? `W  ${dir}@${version}: [dry-run] 将写入 package.json（未发布）`
      : `W  ${dir}@${version}: 版本已写入 package.json（未发布）`);
    continue;
  }
  // official 门禁（v3）：正式发布前跑单包机械审核（脱敏/lock/LICENSE/入口对齐/依赖可解析），
  // FAIL 即拒发——公开不可撤回。--force 可越过门禁（应急），staging 不跑门禁。
  if (TARGET === "official" && !FORCE) {
    const gate = officialAuditGate(dir);
    if (!gate.ok) {
      failed++;
      report.push(`✗  ${dir}@${version}: 官方发布审核门禁未过——拒发（修：node tools/release-audit.mjs --only ${dir} --target official --fix）`);
      if (!DRY) console.log(gate.output.split("\n").filter((l) => l.includes(":")).slice(0, 6).join("\n"));
      continue;
    }
  }
  // Client type gate: only packages that actually ship client sources pay for the tsc run.
  if (TARGET === "official" && !FORCE && existsSync(join(pkgDir, "client", "src"))) {
    const types = clientTypeGate(dir);
    if (!types.ok) {
      failed++;
      report.push(`✗  ${dir}@${version}: 扩展 client 类型检查未过——拒发（修：node scripts/check-ext-client-types.mjs --only ${dir}；仅存量基线可 --update-baseline）`);
      if (!DRY) console.log(types.output.split("\n").filter((l) => l.includes("✗") || l.includes(" + ")).slice(0, 8).join("\n"));
      continue;
    }
  }
  const tag = info && info.latest && !semLt(info.latest, version)
    ? `（注意：源上 latest ${info.latest} 不低于本地——official 发布占用 next tag，latest 由 promote 流程移动）` : "";
  console.log(`\n==> ${fullName}@${version} ${DRY ? "[dry-run]" : ""} ${tag}`);
  if (DRY) { published++; report.push(`D  ${dir}@${version}: 将发布 ${fullName}`); continue; }

  // aliyun 专有：上游聚合仓 packument 只回本地缓存（新包名=空），PUT 却校验上游——
  // 同版本撞「已存在该版本」403 时 bump patch 重试一次（新版本号必然可进）
  let _aliyunRetried = false;
  while (true) {
  try {
    // 有构建脚本先构建：扩展走 build:client（"true" 占位跳过）；packages/ 侧走 build
    const isPackages = pkgDir.startsWith(join(REPO, "packages") + sep);
    const buildScript = p.scripts?.["build:client"] && p.scripts["build:client"].trim() !== "true"
      ? "build:client"
      : isPackages && p.scripts?.build ? "build" : null;
    if (buildScript) {
      // dist 已存在（非空）则跳过构建——发布源可预置同版本构建产物（CI 对 packages 侧
      // 用 vendor tgz 解出 dist 直塞，绕开各包 build 脚本的自定义 esbuild 解析差异）；
      // 本地常规路径 dist 由发布前构建产出，语义不变
      const _dist = join(pkgDir, "dist");
      if (existsSync(_dist) && readdirSync(_dist).length > 0) {
        console.log(`[publish] ${dir}: dist 已存在，跳过 ${buildScript}`);
      } else {
        execSync(`npm run ${buildScript}`, { cwd: pkgDir, stdio: "inherit" });
      }
    }
    // official 目标：发布前 lock 重写（私源 resolved → 官方源；staging 源即私域不改）
    if (TARGET === "official") {
      const lockPath = join(pkgDir, "package-lock.json");
      if (existsSync(lockPath)) {
        const lockText = readFileSync(lockPath, "utf8");
        const rewritten = STAGING_LOCK_NEEDLE ? lockText.split(STAGING_LOCK_NEEDLE).join("https://registry.npmjs.org") : lockText;
        if (rewritten !== lockText) writeFileSync(lockPath, rewritten);
      }
    }
    // v3 把内容哈希写进 package.json contentHash 字段 → 随包发布到 registry，
    // 下一轮 npm view 即可查到（registry 本身就是变更检测的事实源）
    p.contentHash = curHash;
    writeFileSync(pjPath, JSON.stringify(p, null, 2) + "\n");
    // dist 校验：有真实构建的包发布前必须产出 dist（防止纯源码包上源）
    if (buildScript) {
      const distDir = join(pkgDir, "dist");
      if (!existsSync(distDir) || readdirSync(distDir).length === 0) {
        failed++;
        report.push(`!  ${dir}@${version}: dist/ 为空（${buildScript} 未产出）——跳过发布`);
        break;
      }
    }
    // Staged channels: official publishes under `next` — latest moves only at
    // promote time (promote-release.yml). staging/aliyun keep the implicit default tag.
    const provenance = TARGET === "official" ? " --provenance" : "";
    const publishTag = TARGET === "official" ? " --tag next" : "";
    execSync(`npm publish --registry ${REGISTRY} --access public${provenance}${publishTag}`, {
      cwd: pkgDir, stdio: "inherit", env: { ...process.env, ...NPM_ENV_EXTRA },
    });
    published++;
    publishedPkgs.push({ dir, fullName, version });
    report.push(`+  ${dir}@${version}: 已发布为 ${fullName}`);
    break;   // 成功即出 retry 循环（缺此 break 会空转第二轮、撞同版本 409 假报失败）
  } catch (e) {
    const emsg = e.message || "";
    if (TARGET === "aliyun" && !_aliyunRetried && /已存在|不允许被覆盖/.test(emsg)) {
      _aliyunRetried = true;
      version = bump(version, "patch");
      p.version = version;
      writeFileSync(pjPath, JSON.stringify(p, null, 2) + "\n");
      report.push(`^  ${dir}: aliyun 同版本撞上游缓存，bump → ${version} 重试`);
      continue;   // while 顶重试（dist 已存在 → 直发新版本号）
    }
    failed++;
    report.push(`!  ${dir}@${version}: 发布失败 — ${emsg.split("\n")[0]}`);
    break;   // 跳出 while，继续外层下一包
  }
  }   // aliyun 重试 while
}

// ── Batch installability smoke (official only) ──────────────────────────────
// npmjs indexes a freshly published version with a lag (seconds for a known package,
// "being processed and may take a few minutes" for a first publish). Smoking each
// package right after its own publish therefore reports false failures — 2026-11-22
// run: 82 packages published, 82 smoke failures, all green minutes later. Run one
// pass over the whole batch, retry the lagging ones, and only then judge.
if (TARGET === "official" && publishedPkgs.length) {
  const sleepSync = (ms) => { try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); } catch {} };
  const strict = args.includes("--strict-smoke");
  const smokeFailures = [];
  console.log(`\n[smoke] 安装冒烟：${publishedPkgs.length} 个刚发布包（传播延迟容忍重试）`);
  for (const { dir, fullName, version } of publishedPkgs) {
    const smokeDir = mkdtempSync(join(tmpdir(), "pubsmoke-"));
    let smoke = null;
    for (let attempt = 1; attempt <= 6; attempt++) {
      smoke = spawnSync("npm",
        ["install", "--dry-run", "--ignore-scripts", "--no-audit", "--no-fund", "--prefer-online", `--registry=${REGISTRY}`, `${fullName}@${version}`],
        { cwd: smokeDir, encoding: "utf8", timeout: 120_000, shell: process.platform === "win32" });
      if (smoke.status === 0) break;
      if (attempt < 6) sleepSync(20_000);
    }
    rmSync(smokeDir, { recursive: true, force: true });
    if (smoke.status !== 0) {
      const detail = ((smoke.stderr || "") + "\n" + (smoke.stdout || "")).split("\n").filter((l) => /notarget|ETARGET|ERESOLVE|E40[0-9]|EUSAGE/i.test(l)).slice(-1)[0];
      smokeFailures.push(`${dir}@${version} — ${detail || `exit ${smoke.status}`}`);
    }
  }
  if (smokeFailures.length) {
    console.log(`[smoke] ⚠ ${smokeFailures.length} 个包安装冒烟未通过（通常为 npmjs 传播/首包处理延迟，稍后复核；--strict-smoke 视为失败）`);
    for (const f of smokeFailures) console.log(`  ⚠ ${f}`);
    if (strict) failed += smokeFailures.length;
  } else {
    console.log("[smoke] ✓ 全部通过");
  }
}

console.log("\n===== 发布报告 =====");
for (const r of report) console.log(r);
console.log(`\n发布 ${published} / 最新跳过 ${skippedUpToDate} / private 跳过 ${skippedPrivate} / 协议跳过 ${skippedProtocol} / 失败 ${failed}`);
if (CONVERGE) {
  console.log(`\n[converge-hashes] ${legacyHashPkgs.length} package(s) carried the legacy symlink hash`);
  for (const line of legacyHashPkgs) console.log(`  ~ ${line}`);
}
if (WRITE_VERSIONS) console.log(DRY
  ? `\n[write-versions] [dry-run] ${written} package.json file(s) would be rewritten`
  : `\n[write-versions] ${written} package.json file(s) rewritten — commit and let CI publish`);

function semLt(a, b) {
  const pa = a.split(".").map(Number), pb = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) < (pb[i] || 0);
  return false;
}
