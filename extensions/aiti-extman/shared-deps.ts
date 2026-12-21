/**
 * aiti-extman shared-deps —— 扩展共享 node_modules（每 webRoot 一份：<webRoot>/node_modules）
 *
 * 原理：jiti 以扩展入口为起点解析裸说明符（node 规则逐级向上找 <dir>/node_modules），
 * <webRoot>/node_modules 一旦存在即对 extensions/ 下所有扩展生效——扩展本地 node_modules
 * 就近优先，共享根兜底没带副本的包。机制仿 pi 本体 npm: 包安装（~/.pi/agent/npm/）：
 * 骨架 package.json + `npm install --prefix <webRoot> --legacy-peer-deps`，去重 /
 * lockfile / 卸载裁剪全交 npm。
 *
 * 约定：<webRoot>/package.json 的 dependencies 字段由本模块全权管理——每次 reconcile
 * 用「用户扩展根全部扩展 package.json 的 dependencies+optionalDependencies 并集」重写，
 * 手改会被覆盖。devDependencies（构建期）与 peerDependencies（宿主提供）不收；
 * --legacy-peer-deps 防止把 @earendil-works/pi-* 之类 peer 从 registry 装进共享根
 * （与 pi 同理由）。reconcile 只由 install/remove/ops reconcile-deps / deploy 通知触发，
 * 无任何定时轮询；模块内 Promise 队列串行（跨进程唯一的写入方就是本模块）。
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "fs";
import { dirname, join } from "path";
import { runNpm } from "./installer.js";
import { syncPiPluginDeclarations } from "./pi-plugins.js";

import { bundledExtensionsRoot as sharedBundledExtensionsRoot, webRoot as sharedWebRoot } from "@aiti-ai/ext-shared/paths";

// ── 目录约定（内联自 pi-web lib/ext/data-dir.ts；与 installer.ts 同款 env 覆盖）──

function webRoot(): string {
  return sharedWebRoot();
}

function extensionsRoot(): string {
  return process.env.PI_WEB_EXTENSIONS_DIR || join(webRoot(), "extensions");
}

/** 共享根 = <webRoot>（node_modules 与骨架 package.json 所在；取 extensionsRoot 的父目录，env 覆盖天然一致）。 */
export function sharedRoot(): string {
  return dirname(extensionsRoot());
}

/** 用户扩展根（供 index.ts 圈定注解范围；其他根 dev/bundled/extra 的依赖不进共享根）。 */
export function extensionsRootPath(): string {
  return extensionsRoot();
}

const SKELETON = { name: "pi-web-extensions", private: true } as const;

function readJson(p: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(p, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/** 确保共享根有骨架 package.json（缺失才写；避免部署目录无 package.json 时裸 npm i 向上「假成功」的历史坑）。 */
export function ensureSkeleton(): string {
  const root = sharedRoot();
  mkdirSync(root, { recursive: true });
  const pkgPath = join(root, "package.json");
  if (!existsSync(pkgPath)) writeFileSync(pkgPath, JSON.stringify(SKELETON, null, 2) + "\n");
  return pkgPath;
}

// ── 依赖并集收集 ──

export interface DepsUnion {
  /** 并集（name → spec；同名不同 spec 由 mergeSpecs 合并——同族区间取交集，互斥区间才留 `||`）。 */
  deps: Record<string, string>;
  /** 逐扩展声明的依赖（含 optional；供 status 注解与按扩展排查）。 */
  byExt: Record<string, Record<string, string>>;
}

/** 简单区间：^x.y.z / ~x.y.z / x.y.z。带 || >= * tag 的一律算复杂。 */
const SIMPLE_SPEC = /^([~^]?)(\d+)\.(\d+)\.(\d+)$/;

type SemVer = [number, number, number];

function parseSimple(spec: string): { prefix: string; ver: SemVer } | null {
  const m = SIMPLE_SPEC.exec(spec);
  if (!m) return null;
  return { prefix: m[1], ver: [+m[2], +m[3], +m[4]] as SemVer };
}

function cmpVer(a: SemVer, b: SemVer): number {
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] - b[i];
  return 0;
}

/** npm 区间上界语义：^0.1.x 锁 minor、^0.0.x 锁 patch、~ 锁 major.minor、裸版本号精确。 */
function covers(spec: string, ver: SemVer): boolean {
  const s = parseSimple(spec)!;
  if (cmpVer(s.ver, ver) > 0) return false;
  if (s.prefix === "") return cmpVer(s.ver, ver) === 0;
  if (s.prefix === "~") return ver[0] === s.ver[0] && ver[1] === s.ver[1];
  if (s.ver[0] > 0) return ver[0] === s.ver[0];
  if (s.ver[1] > 0) return ver[0] === 0 && ver[1] === s.ver[1];
  return ver[0] === 0 && ver[1] === 0 && ver[2] === s.ver[2];
}

/**
 * 同名依赖的多条区间合并。**共享根只有一份物理拷贝**，`a || b` 等于放弃约束：npm 看到
 * 已装的 0.1.4 满足 `^0.1.3 || ^0.1.4 || ^0.1.5` 就不再动手，声明 `^0.1.5` 的扩展永远拿不到
 * 它要的新 API（实测把 aiti-qoder-agent v0.4.0 卡在门外）。所以同族区间取**交集**——即下界
 * 最高的那条（^0.1.5 ⊂ ^0.1.3，高下界同时满足所有声明者）；区间互不相交（跨 major 等）或有
 * 复杂 spec 时退回 `||`，因为单拷贝本就服务不了互斥区间，交回 npm 自选。
 */
export function mergeSpecs(specs: string[]): string {
  const fallback = specs.join(" || ");
  if (specs.some((s) => !parseSimple(s))) return fallback;
  const top = specs.reduce((a, b) =>
    cmpVer(parseSimple(a)!.ver, parseSimple(b)!.ver) >= 0 ? a : b);
  const ver = parseSimple(top)!.ver;
  return specs.every((s) => covers(s, ver)) ? top : fallback;
}

/** 捆绑扩展根（宿主主包的 extensions/）：这些扩展同样经共享根 node_modules
 *  解析依赖（装版 extensions/node_modules 是指向 <webRoot>/node_modules 的软链）。
 *  union 不含它们时，下一轮 npm install 会把捆绑 union 的包当 extraneous 剪掉
 *  （service-tunnels 消失事件：用户根只有 2 个扩展，一次 reconcile 把 31 个共享
 *  包剪到 26，service-tunnels 被剪后整个扩展被宿主丢弃 → “未安装”）。 */
function bundledExtensionsRoot(): string | null {
  const pkgDir = process.env.PI_WEB_PKG_DIR;
  if (!pkgDir) return null;
  const dir = join(pkgDir, "extensions");
  return statSync(dir, { throwIfNoEntry: false })?.isDirectory() ? dir : null;
}

function scanDepsDir(root: string, byDep: Record<string, Set<string>>, byExt: Record<string, Record<string, string>>): void {
  let names: string[] = [];
  try {
    names = readdirSync(root).filter((d) => !d.startsWith("."));
  } catch {
    return;
  }
  for (const name of names) {
    const dir = join(root, name);
    if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory()) continue;
    const pkg = readJson(join(dir, "package.json"));
    if (!pkg) continue;
    const mine: Record<string, string> = {};
    for (const field of ["dependencies", "optionalDependencies"] as const) {
      const obj = pkg[field];
      if (!obj || typeof obj !== "object") continue;
      for (const [dep, spec] of Object.entries(obj as Record<string, unknown>)) {
        if (typeof spec !== "string" || !spec) continue;
        (byDep[dep] ??= new Set()).add(spec);
        mine[dep] = spec;
      }
    }
    if (Object.keys(mine).length > 0) byExt[name] = mine;
  }
}

/** 收集用户扩展根里全部扩展声明的运行时依赖并集。只做静态读文件，不执行任何扩展代码。
 *  捆绑扩展根（PI_WEB_PKG_DIR/extensions）一并并入：共享根只有一份，npm 按
 *  package.json 里的并集做增删，漏掉任一 Roots 的声明都会被剪。 */
export function collectDeps(root = extensionsRoot()): DepsUnion {
  const byDep: Record<string, Set<string>> = {};
  const byExt: Record<string, Record<string, string>> = {};
  // 捆绑根先行、用户根后扫：同名时 byExt 以用户部署副本为准；依赖 Set 并集与顺序无关
  const bundled = bundledExtensionsRoot();
  if (bundled && bundled !== root) scanDepsDir(bundled, byDep, byExt);
  scanDepsDir(root, byDep, byExt);
  const deps: Record<string, string> = {};
  for (const dep of Object.keys(byDep).sort()) deps[dep] = mergeSpecs([...byDep[dep]]);
  return { deps, byExt };
}

// ── reconcile（并集写根 package.json → npm install；串行） ──

export interface ReconcileResult {
  ok: boolean;
  reason: string;
  root: string;
  /** Dependency union aligned to this round (including post-fallback pinned versions). */
  deps: Record<string, string>;
  /** 并集相比根 package.json 现值是否有变化（有变化才重写 deps 字段；npm install 始终跑，satisfied 时秒级空转）。 */
  changed: boolean;
  output?: string;
  error?: string;
  /** Specs the registry cannot satisfy (pinned to the installed version or dropped); keyed by package name, value = reason. */
  skipped?: Record<string, string>;
  /** Protected dependency whose spec the registry rejected this round; the full union stayed on disk and the round failed. */
  protectedFailure?: string;
  /** Extension dirs whose stale per-extension copy of the shared package was removed. */
  pruned?: string[];
}

/**
 * Declares the pi plugins installed extensions ask for in pi's own settings
 * (`piWeb.piPlugins` in an extension package.json). Runs on every shared-deps
 * reconcile and when an extension is enabled; idempotent and never throws.
 */
export function syncPiPlugins(): void {
  try {
    const roots = [extensionsRoot()];
    // local.mjs (in-place dev runs) strips PI_WEB_PKG_DIR, so the env-only root above
    // is null there; the shared helper falls back to pkgDir()/cwd and still finds the
    // repository's bundled extensions tier.
    const bundled = bundledExtensionsRoot() ?? sharedBundledExtensionsRoot();
    if (bundled) roots.unshift(bundled);
    const sync = syncPiPluginDeclarations({ roots });
    const written = [...sync.added, ...sync.updated];
    if (written.length) console.log(`[extman] pi plugins: ${written.join(", ")}`);
    if (sync.error) console.warn(`[extman] pi plugin declarations skipped: ${sync.error}`);
  } catch (e) {
    console.warn(`[extman] pi plugin declarations skipped: ${e instanceof Error ? e.message : String(e)}`);
  }
}

let lastResult: ReconcileResult | null = null;
let queue: Promise<unknown> = Promise.resolve();

/** 全量 reconcile。内部吞错（ok:false + error 返回），调用方无需 try；多次并发调用按序执行。 */
export function reconcile(reason = "manual"): Promise<ReconcileResult> {
  const run = queue.then(() => doReconcile(reason));
  queue = run.catch(() => {});
  return run;
}

/**
 * Packages that must never be peeled out of the shared-root union.
 *
 * The shared layer is a hard runtime dependency of (nearly) every extension, so dropping
 * its declaration is not a graceful degradation: the next `npm install` prunes it from
 * node_modules and every importer fails to load until a later reconcile succeeds. Keep
 * the declared spec and fail the round instead — the next reconcile retries it once the
 * registry catches up.
 *
 * Only add a name here when its absence breaks the whole extension set; for ordinary
 * dependencies the peel/pin fallback is still the right escape hatch.
 */
const PROTECTED_DEPS = new Set(["@aiti-ai/ext-shared"]);

async function doReconcile(reason: string): Promise<ReconcileResult> {
  const pkgPath = ensureSkeleton();
  const root = sharedRoot();
  const { deps } = collectDeps();
  const pkg = readJson(pkgPath) ?? { ...SKELETON };
  const prev = (pkg.dependencies ?? {}) as Record<string, string>;
  const result: ReconcileResult = { ok: false, reason, root, deps, changed: JSON.stringify(prev) !== JSON.stringify(deps) };
  // npm install always runs: with unchanged deps it aligns node_modules with the lockfile
  // (self-heal after a manual wipe / a previous failure); with changed deps it installs
  // the additions and prunes packages that left the union.
  //
  // One unresolvable spec (e.g. a range pushed ahead of its publish) fails the whole
  // install — and since it is already written into the skeleton package.json, every
  // later reconcile (self-heal included) fails again: one bad version string permanently
  // breaks all shared deps. Fallback: peel the offending packages out of the npm error,
  // pin the ones with an installed version to that exact version (runtime imports keep
  // working; the range resolves once published and the next reconcile upgrades), drop
  // the ones without, then retry the install.
  const effective: Record<string, string> = { ...deps };
  const skipped: Record<string, string> = {};
  try {
    for (let round = 0; ; round++) {
      pkg.dependencies = effective;
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
      try {
        const { stdout, stderr } = await runNpm(
          ["install", "--prefix", root, "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"],
          root,
        );
        result.ok = true;
        result.output = (stderr || stdout || "").split("\n").filter(Boolean).slice(-6).join("\n");
        break;
      } catch (e) {
        const err = e as { stderr?: string; stdout?: string; message?: string };
        const text = [err.stderr, err.stdout, err.message].filter(Boolean).join("\n");
        const offenders = unresolvableSpecs(text, Object.keys(effective));
        const protectedHit = offenders.find((name) => PROTECTED_DEPS.has(name));
        if (protectedHit) {
          // Never peel or pin a protected dependency: keep the declared spec on disk and
          // let this round fail (the caller surfaces ok:false).
          result.protectedFailure = protectedHit;
          result.error = text.split("\n").filter(Boolean).slice(-8).join("\n");
          break;
        }
        if (offenders.length === 0 || round >= 4) {
          result.error = text.split("\n").filter(Boolean).slice(-8).join("\n");
          break;
        }
        for (const name of offenders) {
          // Escape hatch: a pin that npm itself still rejects (exact specs of never-published
          // versions hit the registry even when node_modules holds a copy) must not loop forever
          // — give up on the shared-root entry for this name; vendored copies under
          // extensions/node_modules keep such packages resolvable without npm.
          const cur = effective[name];
          const alreadyPinned = cur !== deps[name] && /^\d+\.\d+\.\d+$/.test(cur);
          const pinned = alreadyPinned ? null : installedVersion(root, name);
          if (pinned) {
            effective[name] = pinned;
            skipped[name] = `${deps[name]}: no registry version satisfies it; pinned to installed ${pinned}`;
          } else {
            delete effective[name];
            skipped[name] = alreadyPinned
              ? `${deps[name]}: pinned ${cur} still unresolvable on registry; dropped from shared root`
              : `${deps[name]}: no registry version satisfies it and nothing installed; dropped from shared root`;
          }
        }
      }
    }
    result.deps = effective;
    result.changed = JSON.stringify(prev) !== JSON.stringify(effective);
    if (Object.keys(skipped).length > 0) result.skipped = skipped;
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string; message?: string };
    result.error = (err.stderr || err.stdout || err.message || String(e))
      .split("\n")
      .filter(Boolean)
      .slice(-8)
      .join("\n");
  }
  // A failed round must not persist a peeled union: the skeleton package.json is npm's
  // input, not this round's outcome. Left peeled, the dropped declaration disappears for
  // good — npm prunes it from node_modules on the next run and nothing puts it back.
  if (!result.ok) {
    result.deps = deps;
    result.changed = JSON.stringify(prev) !== JSON.stringify(deps);
    try {
      pkg.dependencies = deps;
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
    } catch { /* best effort: the next reconcile rewrites it anyway */ }
  }
  lastResult = result;
  if (result.ok) {
    const pruned = pruneShadowedSharedPackage();
    if (pruned.length) {
      result.pruned = pruned;
      console.log(`[extman] removed stale per-extension @aiti-ai/ext-shared copies: ${pruned.join(", ")}`);
    }
  }
  syncPiPlugins();
  return result;
}

/**
 * Drop per-extension copies of the shared package itself.
 *
 * Node resolves `<ext>/node_modules/@aiti-ai/ext-shared` before `<webRoot>/node_modules`,
 * so a copy left behind by the old per-extension install path (pre-2026-09 deploys wrote
 * `npm i --prefix <ext>`) silently shadows every shared-layer update: the shared root is
 * freshly installed while the runtime keeps loading the stale copy — a shared-layer fix
 * then looks deployed and simply never runs. The shared root is the only writer, so such
 * copies are stale by definition. Only this package is pruned; other local deps stay.
 */
export function pruneShadowedSharedPackage(): string[] {
  const root = extensionsRoot();
  let names: string[] = [];
  try { names = readdirSync(root); } catch { return []; }
  const pruned: string[] = [];
  for (const name of names) {
    const copy = join(root, name, "node_modules", "@aiti-ai", "ext-shared");
    if (!existsSync(copy)) continue;
    try {
      rmSync(copy, { recursive: true, force: true });
      pruned.push(name);
    } catch { /* locked / read-only: retry next reconcile */ }
  }
  return pruned;
}

/**
 * Package names npm could not resolve (ETARGET "No matching version found for name@spec",
 * E404 "name is not in the npm registry", or the %2f-encoded scope name in a 404 GET
 * line). Only names present in the candidate union are returned, so unrelated errors
 * never cause collateral damage.
 */
function unresolvableSpecs(text: string, candidates: string[]): string[] {
  const stripSpec = (raw: string) => {
    const i = raw.lastIndexOf("@");
    return i > 0 ? raw.slice(0, i) : raw;
  };
  const hits = new Set<string>();
  const add = (raw: string) => {
    const name = stripSpec(raw.replace(/%2f/gi, "/").replace(/\?.*$/, "")).trim();
    if (candidates.includes(name)) hits.add(name);
  };
  for (const m of text.matchAll(/No matching version found for (\S+)/g)) add(m[1]);
  for (const m of text.matchAll(/["']([^"']+)["'] is not in the npm registry/g)) add(m[1]);
  for (const m of text.matchAll(/404[^\n]*?GET \S*?((?:@[^\s/]+%2[fF])?[^\s/?]+)/gi)) add(m[1]);
  return [...hits];
}

/** Installed version of a package in the shared root (reads the package's own package.json; null when never installed). */
function installedVersion(root: string, name: string): string | null {
  try {
    const p = join(root, "node_modules", ...name.split("/"), "package.json");
    const v = (JSON.parse(readFileSync(p, "utf8")) as { version?: string }).version;
    return typeof v === "string" && v ? v : null;
  } catch {
    return null;
  }
}

// ── 状态视图（status 注解用） ──

export type DepState = "local" | "shared" | "missing";

export interface SharedDepsState {
  root: string;
  nodeModules: string;
  pkgExists: boolean;
  /** 根 package.json 当前的 dependencies（extman 管理的并集视图）。 */
  deps: Record<string, string>;
  lastResult: ReconcileResult | null;
}

export function depsState(): SharedDepsState {
  const root = sharedRoot();
  const pkg = readJson(join(root, "package.json"));
  return {
    root,
    nodeModules: join(root, "node_modules"),
    pkgExists: pkg != null,
    deps: (pkg?.dependencies ?? {}) as Record<string, string>,
    lastResult,
  };
}

/**
 * 逐扩展依赖状态（文件级探测，不用 require.resolve）：就近优先语义就是文件系统事实——
 * 扩展本地 node_modules/<name> 存在 = local，共享根存在 = shared，都没有 = missing。
 * 关键原因：长驻进程里 Module._pathCache 会缓存目录删除前的旧解析结果（require.resolve
 * 命中缓存不碰磁盘），状态会撒谎；existsSync 永远是真值。直接依赖在共享根是平铺顶层，
 * 无需处理嵌套 hoist。
 */
export function extDepStates(dir: string, depNames: string[]): Record<string, DepState> {
  const out: Record<string, DepState> = {};
  const localNm = join(dir, "node_modules");
  const sharedNm = join(sharedRoot(), "node_modules");
  for (const name of depNames) {
    if (existsSync(join(localNm, name))) out[name] = "local";
    else if (existsSync(join(sharedNm, name))) out[name] = "shared";
    else out[name] = "missing";
  }
  return out;
}

/**
 * Argv for the explicit "upgrade a satisfied dependency anyway" path.
 *
 * `npm install` keeps whatever version the lockfile already satisfies, which is why a range that
 * is merely satisfied (say `^0.1.39` with 0.1.44 on disk) never moves to 0.1.46. `npm update`
 * re-resolves WITHIN the declared range and rewrites the lock — that is the correct primitive for
 * "there is a newer version inside the range we already promised". When the caller names a version
 * the range cannot express, we install that exact spec and save it as the floor for this boot.
 */
export function forceUpgradeArgs(name: string, version?: string): string[] {
  const root = sharedRoot();
  const base = ["--prefix", root, "--omit=dev", "--legacy-peer-deps", "--no-audit", "--no-fund"];
  if (!version) return ["update", name, ...base];
  return ["install", `${name}@${version}`, ...base, "--save-exact"];
}

/** Newest version inside the declared range (default), or an exact override. */
export async function forceUpgrade(name: string, version?: string): Promise<{ ok: boolean; name: string; version?: string; output?: string; error?: string }> {
  try {
    const { stdout, stderr } = await runNpm(forceUpgradeArgs(name, version), sharedRoot());
    lastResult = null;
    return {
      ok: true,
      name,
      ...(version ? { version } : {}),
      output: (stderr || stdout || "").split("\n").filter(Boolean).slice(-6).join("\n"),
    };
  } catch (e) {
    const err = e as { stderr?: string; stdout?: string; message?: string };
    return {
      ok: false,
      name,
      ...(version ? { version } : {}),
      error: (err.stderr || err.stdout || err.message || String(e)).split("\n").filter(Boolean).slice(-6).join("\n"),
    };
  }
}
