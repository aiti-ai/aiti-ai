#!/usr/bin/env node
// build-release-archive.mjs —— GitHub Releases 预构建产物打包（npm 渠道之外的第二分发渠道）。
//
// Output = one universal archive (aiti-web-v<ver>-universal.tar.xz),
// 一个包通吃全部支持平台（linux/darwin x64+arm64、win32 x64+arm64），解压即用、零 npm。
//
// Content = npm package contents (bin/extensions(.next dist)/public/…, authoritative filter: npm pack)
//        + node_modules production dependency closure (npm install --omit=dev)
//        + universal post-processing (see postProcessUniversal — flatten platform differences, drop dead weight).
//
// Platform-independence rationale (2026-11-14, replaces the 4-platform matrix):
//   - The npm channel is platform-independent already (optionalDependencies pick the
//     platform binary at install time); the release archive freezes the platform by
//     installing the closure on the build machine. Post-processing flattens the
//     platform-bound pieces: @next/swc-<p> deleted (production serve does not use it;
//     verified offline), sharp/@img deleted entirely (images.unoptimized, Next never
//     loads it), @esbuild/<p> completed for every platform (shim picks at runtime).
//   - node-pty / pi-tui / quickjs-wasi ship cross-platform prebuilds; nothing to do.
//
// 两种模式：
//   --from-tgz <path>  复用已打好的 npm tgz（CI：prepare job 的平台无关构建产物）
//   （无参）            本地自包含：git archive HEAD → 隔离 staging 完整构建 → pack → 闭包
//                      (isolated: built from a HEAD snapshot, independent of the work tree)
//
// 用法：
//   node scripts/build-release-archive.mjs                     # 完整构建，输出双格式资产 + .sha256
//   node scripts/build-release-archive.mjs --out-dir /tmp/x    # 资产输出目录（默认仓库根）
//   node scripts/build-release-archive.mjs --postprocess-only <appDir>  # 只对现有闭包跑后处理（调试）

import { execFileSync, execSync, spawnSync } from "node:child_process";
import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync, cpSync, readdirSync } from "node:fs";
import { join, resolve, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { tmpdir, arch as nodeArch, platform as nodePlatform } from "node:os";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const opt = (f) => (args.includes(f) ? args[args.indexOf(f) + 1] : null);
const POSTPROCESS_ONLY = args.includes("--postprocess-only") ? args[args.indexOf("--postprocess-only") + 1] : null;

const OUT_DIR = opt("--out-dir");
const FROM_TGZ = opt("--from-tgz"); // CI 复用 prepare job 的 npm tgz
const LOCK = opt("--lock"); // package-lock.json（npm pack 硬排除 lock，闭包 npm ci 需单独传入）
const OS = opt("--os") || nodePlatform; // 仅影响闭包安装平台；后处理抹平，资产与平台无关
const ARCH = opt("--arch") || nodeArch;
const REGISTRY = process.env.AITI_PACK_REGISTRY || "";
const NODE_OPTIONS = process.env.NODE_OPTIONS || "--max-old-space-size=8192";
// 风险开关：未来若生产启用需要 swc 的特性（reactCompiler / on-demand recompile 等），
// 置 AITI_RELEASE_KEEP_SWC=1 保留平台 swc 二进制——此时包重新平台绑定，workflow matrix 需一并恢复。
const KEEP_SWC = process.env.AITI_RELEASE_KEEP_SWC === "1";

// 全部路径统一绝对化——脚本后半段以临时 staging 为 cwd 跑命令，相对路径会被吞
const abs = (p) => (p ? resolve(p) : p);

const pkg = JSON.parse(readFileSync(join(REPO, "package.json"), "utf8"));
const VERSION = pkg.version;
// files 白名单排除的扩展（demo / aiti-crash-fatal 等 dev-only 件）不构建也不进产物。
// npm pack 会按 files 过滤 tgz，但本地自包含分支仍会遍历 extensions/ 白建一遍，这里同步跳过。
const excludedExts = new Set(
  (pkg.files || [])
    .filter((f) => f.startsWith("!extensions/"))
    .map((f) => f.replace("!extensions/", "").split("/")[0])
    .filter((n) => n && n !== "node_modules" && n !== "_shared"),
);

const run = (cmd, cwd, label) => {
  console.log(`\n[release] ${label || cmd}`);
  // shell:true（默认 shell）而非 bash -c——CI 的 windows runner 无 bash，命令保持跨平台形态。
  // env 卫生：剔除 pi-web 实例运行时注入的 basePath/dist 变量——在 pi-web 进程树里跑本脚本
  // （aiti-cmd 面板/终端）会继承 PI_WEB_DEV_DIST=1 / PI_WEB_BASE_PATH=/dev 等，令 next build
  // 变成 dev 形态产物（distDir=.next-dev、路由带 /dev 前缀）；CI 干净环境不受影响，剔除后两端一致。
  const env = { ...process.env, NODE_OPTIONS };
  for (const k of ["PI_WEB_DEV_DIST", "PI_WEB_BASE_PATH", "PI_WEB_BUILD_BASEPATH", "PI_WEB_DIST_DIR"]) delete env[k];
  const r = spawnSync(cmd, { windowsHide: true, cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], shell: true, env });
  if (r.status !== 0) {
    console.error((r.stderr || "").slice(-1500));
    throw new Error(`${label || cmd} 失败 (exit ${r.status})`);
  }
  return r.stdout;
};

const dirSize = (p) => {
  try {
    const out = execFileSync("du", ["-sk", p], { windowsHide: true, encoding: "utf8" }).trim();
    return Number(out.split("\t")[0]) * 1024;
  } catch {
    return 0; // du 缺失（如 win32 本地跑）时退化为 0，只影响日志展示
  }
};
const fmt = (n) => `${(n / 1048576).toFixed(1)} MB`;

// npm pack 指定包并解到 node_modules/<name> 下——不用 npm install（会按 lock 重整整棵树，
// 把后处理删掉的平台二进制装回来），pack+untar 与 install 产物逐字节等效（这些包无 install 脚本）。
function packIntoNodeModules(appDir, spec, destRel) {
  const dest = join(appDir, "node_modules", destRel);
  if (existsSync(dest)) return false;
  const tmp = join(appDir, ".pack-tmp");
  // 清理前置：幂等重跑时残留的旧 tgz 会让下面的 readdir find 拿错包
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { recursive: true });
  run(`npm pack ${spec} --pack-destination ${JSON.stringify(tmp)} --loglevel=error` + (REGISTRY ? ` --registry ${REGISTRY}` : ""), appDir, `npm pack ${spec}`);
  const tgz = readdirSync(tmp).find((f) => f.endsWith(".tgz"));
  if (!tgz) throw new Error(`npm pack ${spec}: tgz not found`);
  mkdirSync(dest, { recursive: true });
  // 系统 tar（windows 上 System32 bsdtar）：Git Bash 的 GNU tar 会把 C:\ 路径当 host:path
  const TAR = nodePlatform === "win32" ? `${process.env.SystemRoot || "C:\\Windows"}\\System32\\tar.exe` : "tar";
  run(`${TAR} xzf ${JSON.stringify(join(tmp, tgz))} -C ${JSON.stringify(dest)} --strip-components=1`, appDir, `unpack ${tgz} → node_modules/${destRel}`);
  rmSync(tmp, { recursive: true, force: true });
  return true;
}

// next.config.ts → next.config.mjs: the archive has no platform SWC binary, and
// Next loads a TS config through SWC. Pre-transpiling the config keeps `next
// start` working with plain JS. Idempotent; esbuild is a root dependency.
function transpileNextConfig(appDir) {
  const configTs = join(appDir, "next.config.ts");
  if (!existsSync(configTs)) {
    console.log("[release] next.config: no TS config to transpile");
    return;
  }
  const outfile = join(appDir, "next.config.mjs");
  const r = spawnSync(join(REPO, "node_modules", ".bin", OS === "win32" ? "esbuild.cmd" : "esbuild"),
    [configTs, "--outfile=" + outfile, "--format=esm", "--platform=node", "--target=node20", "--log-level=error"],
    { encoding: "utf8", windowsHide: true });
  if (r.status !== 0 || r.error) {
    const why = r.error?.message || (r.signal ? `killed by signal ${r.signal}` : (r.stderr || r.stdout || "").trim().slice(-300));
    throw new Error(`next.config.ts transpile failed: ${why}`);
  }
  rmSync(configTs);
  console.log("[release] next.config: next.config.ts → next.config.mjs (serve needs no SWC)");
}

// universal 后处理：单包通吃所有平台 + 生产包死重清理。幂等（各项存在才处理）。
function postProcessUniversal(appDir) {
  const nm = join(appDir, "node_modules");
  if (!existsSync(nm)) throw new Error(`postProcessUniversal: node_modules missing under ${appDir}`);
  const sizeBefore = dirSize(appDir);
  const rmTree = (rel) => {
    const p = join(nm, rel);
    if (existsSync(p)) rmSync(p, { recursive: true, force: true });
  };

  // 1) @next/swc-<p>（每平台 87-191M，最大单项）：next start 生产服务不加载
  //    （.next 全预编译、middleware matcher 为空）。缺失时 Next 仅尝试在线下载、
  //    失败静默降级（实测：断网启动 116ms、页面/静态资源 200）。
  if (!KEEP_SWC) {
    const nextDir = join(nm, "@next");
    const swcVariants = existsSync(nextDir) ? readdirSync(nextDir).filter((e) => e.startsWith("swc-")) : [];
    for (const v of swcVariants) rmTree(join("@next", v));
    console.log(`[release] swc 平台二进制: removed ${swcVariants.length ? swcVariants.join(", ") : "(none present)"}`);
  } else {
    console.log("[release] swc 平台二进制: AITI_RELEASE_KEEP_SWC=1 → 保留（包将重新平台绑定）");
  }

  // 2) Delete sharp/@img entirely: next.config.ts sets images.unoptimized, so Next's
  //    image optimizer (the only consumer of sharp/libvips) is never loaded on any
  //    request path. This also drops the LGPL libvips binaries and the wasm fallback.
  for (const dead of ["sharp", "@img"]) {
    if (existsSync(join(nm, dead))) {
      rmTree(dead);
      console.log(`[release] sharp: removed ${dead}`);
    }
  }

  // 3) @esbuild/<p> 补齐全平台（运行时真依赖：lib/ext/client-bundle.ts；
  //    esbuild JS shim 运行时按 process.platform/arch 自动选对应包，多平台共存无冲突）
  if (existsSync(join(nm, "esbuild"))) {
    const esbuildVersion = JSON.parse(readFileSync(join(nm, "esbuild", "package.json"), "utf8")).version;
    const platforms = ["linux-x64", "linux-arm64", "darwin-x64", "darwin-arm64", "win32-x64", "win32-arm64"];
    const added = [];
    for (const p of platforms) {
      if (packIntoNodeModules(appDir, `@esbuild/${p}@${esbuildVersion}`, join("@esbuild", p))) added.push(p);
    }
    console.log(`[release] esbuild 全平台 @${esbuildVersion}: added ${added.length ? added.join(", ") : "(all present)"}`);
  }

  // 4) 生产死重（平台无关的纯浪费）：
  //    *.map（~128M source maps）、*.d.ts（~18M 类型声明）、@types/* + undici-types
  //    （纯类型包，运行时从不 require）、next/dist/docs（官方文档）、next 的 *.dev.js
  //    （dev-only runtime 变体）、openai/src（TS 源码，main=index.js 不经此路径）。
  const rmFile = (p) => rmSync(p, { force: true });
  const walk = (dir, cb) => {
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const p = join(dir, e.name);
      if (e.isDirectory()) {
        if (e.name === ".bin") continue; // npm 启动 shim，symlink 保留
        walk(p, cb);
      } else if (e.isFile() && !e.isSymbolicLink()) cb(p);
    }
  };
  let maps = 0;
  let dtypes = 0;
  let devJs = 0;
  let pdbs = 0;
  let extLocks = 0;
  walk(nm, (p) => {
    if (p.endsWith(".map")) { rmFile(p); maps++; }
    else if (p.endsWith(".pdb")) { rmFile(p); pdbs++; }
    else if (p.endsWith(".d.ts") || p.endsWith(".d.mts") || p.endsWith(".d.cts")) { rmFile(p); dtypes++; }
    else if (p.startsWith(join(nm, "next")) && p.endsWith(".dev.js")) { rmFile(p); devJs++; }
  });
  walk(join(appDir, ".next"), (p) => {
    if (p.endsWith(".map")) { rmFile(p); maps++; }
  });
  // extensions subtree: same sourcemap/pdb pruning, plus the sprawling dev-time
  // lock files (nothing reads them at runtime — install reconcile parses
  // package.json declarations). The archive-root package-lock.json is the
  // reconcile input and must stay, so only prune inside the extensions subtree.
  walk(join(appDir, "extensions"), (p) => {
    if (p.endsWith(".map")) { rmFile(p); maps++; }
    else if (p.endsWith(".pdb")) { rmFile(p); pdbs++; }
    else if (p.endsWith("package-lock.json")) { rmFile(p); extLocks++; }
  });
  rmTree("@types");
  rmTree("undici-types");
  rmTree(join("next", "dist", "docs"));
  rmTree(join("openai", "src"));
  console.log(`[release] 死重清理: ${maps} .map, ${dtypes} .d.ts, ${devJs} next dev bundles, ${pdbs} .pdb, ${extLocks} ext package-lock, @types/undici-types/docs/openai-src`);

  const sizeAfter = dirSize(appDir);
  console.log(`[release] app 目录: ${fmt(sizeBefore)} → ${fmt(sizeAfter)}（-${fmt(sizeBefore - sizeAfter)}）`);
}

const t0 = Date.now();

// ---- 全流程模式 ----
let appDir;
let stage = null;
if (!POSTPROCESS_ONLY) {
  stage = join(tmpdir(), `aiti-release-${Date.now()}`);
  mkdirSync(stage, { recursive: true });
  console.log(`[release] v${VERSION} universal（闭包构建机: ${OS}-${ARCH}）  staging: ${stage}`);

  // ---- 1) 拿到平台无关的 npm tgz（含 .next + 扩展 dist）----
  let tgzPath;
  let lockPath = LOCK ? abs(LOCK) : null;
  if (FROM_TGZ && existsSync(abs(FROM_TGZ))) {
    tgzPath = abs(FROM_TGZ);
    if (!lockPath) throw new Error("--from-tgz 模式必须配 --lock（npm pack 硬排除 lock）");
    console.log(`[release] 复用 npm tgz: ${tgzPath}`);
  } else {
    // Isolated full build: HEAD snapshot → build → pack
    run(`git archive HEAD | tar -x -C ${JSON.stringify(stage)}`, REPO, "git archive HEAD → staging");
    if (!lockPath) lockPath = join(stage, "package-lock.json");
    // --include=dev：build 需要 devDeps（typescript —— next 用它把 tsconfig paths 变成
    // webpack alias，缺了全局 @/ import 全部 Module not found）。NODE_ENV=production 的
    // 环境里 npm 默认 omit dev，显式声明免疫；npm pack 的 files 白名单不收 devDeps，无泄漏。
    run("npm install --include=dev --no-audit --no-fund --loglevel=error" + (REGISTRY ? ` --registry ${REGISTRY}` : ""), stage, "npm install（主包依赖）");
    // npm install drops the @aiti-ai/ext-shared link (it is not a package.json dependency);
    // the build resolves it to the in-tree extensions/_shared source. Same step as the Dockerfile.
    run("node scripts/link-shared-deps.mjs", stage, "link shared deps");
    run("npm run build", stage, "next build（.next）");
    const extRoot = join(stage, "extensions");
    // ext-shared declares no runtime dependencies; its devDependencies (turndown, mammoth,
    // jszip …) are what extension client bundles import from the in-tree source at build
    // time. Locally the shared root carries them through reconcile; install them here.
    run("npm install --include=dev --no-audit --no-fund --loglevel=error" + (REGISTRY ? ` --registry ${REGISTRY}` : ""), join(extRoot, "_shared"), "install ext-shared devDeps");
    const exts = readdirSync(extRoot, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
    let built = 0;
    const failed = [];
    for (const ext of exts) {
      if (excludedExts.has(ext)) continue;
      const pjPath = join(extRoot, ext, "package.json");
      if (!existsSync(pjPath)) continue;
      let p;
      try {
        p = JSON.parse(readFileSync(pjPath, "utf8"));
      } catch {
        continue;
      }
      const bc = p.scripts?.["build:client"];
      if (!bc || bc.trim() === "true") continue;
      try {
        // --include=dev：同主包 install —— vite 在扩展 devDeps 里，NODE_ENV=production 的
        // 运行环境（如 pi-web 进程树）下 npm 默认 omit dev，不显式声明扩展 client 构建必挂
        run("npm install --include=dev --no-audit --no-fund --loglevel=error" + (REGISTRY ? ` --registry ${REGISTRY}` : ""), join(extRoot, ext), `install ${ext}`);
        // npm install resolves @aiti-ai/ext-shared from the registry into a real directory,
        // shadowing the in-tree source; relink before the client build (idempotent).
        run("node scripts/link-shared-deps.mjs", stage, "link shared deps");
        run("npm run build:client", join(extRoot, ext), `build ${ext}`);
        built++;
      } catch (e) {
        failed.push(ext);
        console.error(`[release] ✗ ${ext}: ${e.message.slice(0, 120)}`);
      }
    }
    if (failed.length) throw new Error(`扩展构建失败: ${failed.join(", ")}`);
    console.log(`[release] 扩展 dist: built ${built}`);
    // Monaco AMD assets: served verbatim by the host and gitignored, so a staging
    // tree built from `git archive HEAD` never carries them. Materialize from the
    // extension's installed node_modules (fingerprint-idempotent) before packing;
    // without this the archive's editor 404s on monaco/vs/loader.js.
    {
      const editorDir = join(extRoot, "aiti-editor");
      const materialize = join(editorDir, "tools", "materialize-monaco.mjs");
      if (!existsSync(materialize)) throw new Error("aiti-editor: tools/materialize-monaco.mjs missing — the archive would 404 on monaco loader.js");
      run("node tools/materialize-monaco.mjs", editorDir, "materialize Monaco (aiti-editor)");
    }
    run("npm pack --pack-destination " + JSON.stringify(stage), stage, "npm pack（主包）");
    tgzPath = join(stage, `aiti-ai-pi-web-${VERSION}.tgz`);
  }
  if (!existsSync(tgzPath)) throw new Error(`npm tgz 缺失: ${tgzPath}`);

  // ---- 2) 解包 → app/（npm pack 顶层目录固定 package/）+ 注入 lock 供闭包 npm ci ----
  // windows 显式用 System32 bsdtar：PATH 里 Git Bash 的 GNU tar 把 "D:\..." 当远程主机（host:path 语义）
  const TAR = OS === "win32" ? `${process.env.SystemRoot || "C:\\Windows"}\\System32\\tar.exe` : "tar";
  run(`${TAR} xzf ${JSON.stringify(tgzPath)} -C ${JSON.stringify(stage)}`, stage, "解包 npm tgz");
  appDir = join(stage, "aiti-web");
  cpSync(join(stage, "package"), appDir, { recursive: true });
  rmSync(join(stage, "package"), { recursive: true, force: true });
  if (!existsSync(lockPath)) throw new Error(`package-lock.json 缺失: ${lockPath}`);
  cpSync(lockPath, join(appDir, "package-lock.json"));

  // ---- 3) production dependency closure ----
  // npm install 而非 ci：lock 的 resolved 已脱敏指向官方源，@aiti-ai/* 上官方源前
  // 在 ci 严格模式下必 404；install 会在 registry 不可达时按 configured registry 重解析
  run(
    "npm install --omit=dev --no-audit --no-fund --loglevel=error" + (REGISTRY ? ` --registry ${REGISTRY}` : ""),
    appDir,
    `npm install --omit=dev（${OS}-${ARCH} 闭包）`,
  );
} else {
  appDir = abs(POSTPROCESS_ONLY); // --postprocess-only：对现有闭包目录只跑后处理（调试用）
  console.log(`[release] postprocess-only: ${appDir}`);
}

// ---- 4) universal 后处理：抹平平台差异 + 删死重 ----
postProcessUniversal(appDir);

// ---- 4.5) next.config.ts → next.config.mjs ----
// The universal archive drops @next/swc-<platform> (production serve does not
// need SWC), but Next loads a TypeScript config THROUGH SWC - on a host without
// the platform binary `next start` dies with "Failed to load SWC binary". Ship
// the config pre-transpiled as plain ESM instead; the .ts stays in the npm
// package and the source tree.
transpileNextConfig(appDir);

// ---- 5) self-check: critical artifacts present (extension dist / .next / no nested node_modules leftovers) ----
// patches/ is deliberately not shipped: patch-package is development-only since the
// install-time postinstall was dropped (npm run setup), and the archive needs no npm install.
const listing = execSync(`find . -path ./node_modules -prune -o -type f -print`, { windowsHide: true, cwd: appDir, encoding: "utf8", shell: true });
const count = (re) => (listing.match(new RegExp(re, "gm")) || []).length;
const checks = {
  "扩展 dist 文件": count("^\\./extensions/[^/]+/dist/[^/]+$"),
  "monaco/vs/loader.js（编辑器资产）": count("^\\./extensions/aiti-editor/monaco/vs/loader\\.js$"),
  ".next 条目": count("^\\./\\.next/"),
  "bin/pi-web.js": count("^\\./bin/pi-web\\.js$"),
};
console.log("\n[release] 自检:");
let bad = false;
for (const [k, v] of Object.entries(checks)) {
  if (v === 0) {
    bad = true;
    console.log(`  ✗ ${k}: 0`);
  } else console.log(`  ✓ ${k}: ${v}`);
}
if (bad) throw new Error("产物自检失败——构件缺失");
// dev-only 件（崩溃演习等）只存在于工作树，任何分发产物都不应带上
const devOnlyCount = count("^\\./extensions/aiti-crash-fatal/");
if (devOnlyCount !== 0) throw new Error(`产物自检失败——含 dev-only 扩展 aiti-crash-fatal（${devOnlyCount} 个文件）`);

writeFileSync(join(appDir, "RELEASE.txt"), [
  `version=${VERSION}`,
  `platform=universal`,
  `builtAt=${new Date().toISOString()}`,
  `node=${process.version}`,
].join("\n") + "\n");

// ---- 6) archive: one universal .tar.xz. One package for every platform — xz is 44%
// smaller than tar.gz and 53% smaller than zip, and unpacking needs nothing extra:
// Windows 10 1803+ bsdtar and macOS bsdtar carry liblzma, Linux GNU tar (-J) shells
// out to xz. XZ_OPT makes GNU tar's -J compress multi-threaded (bsdtar uses its
// built-in liblzma and ignores it).
const outBase = `aiti-web-v${VERSION}-universal`;
const outDir = OUT_DIR ? abs(OUT_DIR) : REPO;
const appBase = appDir.split("/").pop().split("\\").pop(); // tar packing root (always aiti-web)
mkdirSync(outDir, { recursive: true });

const tarXzPath = join(outDir, `${outBase}.tar.xz`);
process.env.XZ_OPT = process.env.XZ_OPT || "-9 -T0";
run(`tar -cJf ${JSON.stringify(tarXzPath)} ${JSON.stringify(appBase)}`, dirname(appDir), `tar.xz → ${outBase}.tar.xz`);

// ---- 7) sha256（随资产上传，release job 合并为 checksums.txt；更新器下载时校验）----
for (const asset of [tarXzPath]) {
  if (!existsSync(asset)) continue;
  const sha = spawnSync(`sha256sum ${JSON.stringify(asset)}`, { windowsHide: true, encoding: "utf8", shell: true });
  if (sha.status !== 0) throw new Error(`sha256sum failed for ${asset}`);
  writeFileSync(`${asset}.sha256`, sha.stdout);
  console.log(`[release] ${(sha.stdout.match(/^[0-9a-f]+/) || ["sha?"])[0].slice(0, 16)}…  ${asset.split("/").pop().split("\\").pop()}`);
}

const sizes = [tarXzPath].filter(existsSync).map((p) => `${p.split("/").pop().split("\\").pop()} ${fmt(dirSize(p))}`);
console.log(`\n[release] 完成: ${sizes.join(" · ")}（总耗时 ${((Date.now() - t0) / 60000).toFixed(1)} min）`);

// staging（staging/appDir 内含 800MB+ 闭包）在产物落 outDir 后已无价值，总是清理
if (!POSTPROCESS_ONLY) rmSync(stage, { recursive: true, force: true });
