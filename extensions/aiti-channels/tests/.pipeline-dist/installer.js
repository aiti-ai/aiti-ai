/**
 * aiti-channels · cc-connect install/update (justget racing download + Gitee mirror)
 *
 * Downloads the cc-connect binary from a GitHub release with the Gitee release
 * mirror as the second source: justget races both and falls back automatically.
 *
 * Release source (2026-11-29): installs come from our fork release line, which
 * carries patches that upstream has not released yet. When those patches land
 * upstream and upstream ships a release, the switch back is a two-line edit —
 * DEFAULT_GH_REPO / DEFAULT_GITEE_REPO below. CC_CONNECT_GH_REPO and
 * CC_CONNECT_GITEE_REPO override the source (either line) for testing.
 *
 * Two download channels:
 *   primary  — the justget npm dependency, in-process download(): no CLI, no
 *              spawn, same code on all three platforms;
 *   fallback — an external justget CLI (env > workspace > global incl.
 *              %APPDATA%\npm → npx) for the window where the package has not
 *              been reconciled into <webRoot>/node_modules. npx is a .cmd shim
 *              on win32, so spawn needs shell:true there.
 *
 * Extraction: tar.gz via system tar, zip via yauzl (pure JS — Windows artifacts
 * are zip and there is no unzip on a bare Windows). The binary is installed into
 * the managed bin dir (no sudo) and, when sudo is available, also synced to
 * /usr/local/bin/cc-connect.
 */
import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { execFileAsync } from "@aiti-ai/ext-shared/exec-async";
import { extDir } from "@aiti-ai/ext-shared/paths";
import { homedir, platform, arch } from "node:os";
import * as fs from "node:fs";
import * as path from "node:path";
const IS_WIN = platform() === "win32";
// yauzl（CJS）双环境可解析：jiti 运行时与 node strip-types 测试都走这里，
// walk-up 命中扩展本地或共享根 <webRoot>/node_modules。
const require_ = createRequire(import.meta.url);
/** Default release repos (fork line). Read the file header before changing these. */
export const DEFAULT_GH_REPO = "aiti-ai/cc-connect";
export const DEFAULT_GITEE_REPO = "aiti-ai/cc-connect";
/** Active release repos: env override → defaults. */
/**
 * Compare two version tags ("v1.5.4-aiti.2", "v1.5.4-aiti.3-win-e2e").
 * Returns >0 when a is newer, <0 when b is newer, 0 when equal. Semver core
 * compares numerically; the prerelease follows semver rules (numeric
 * identifiers numerically, others ASCII; a version without prerelease
 * outranks one with it). Build metadata after "+" is ignored.
 */
export function compareVersionTags(a, b) {
    const parse = (v) => {
        const m = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+.*)?$/.exec(v.trim());
        if (!m)
            return null;
        return { core: [Number(m[1]), Number(m[2]), Number(m[3])], pre: m[4] ? m[4].split(".") : null };
    };
    const pa = parse(a);
    const pb = parse(b);
    if (!pa || !pb) {
        // Unparseable on either side: fall back to plain inequality so the old
        // "tag differs" behavior is preserved for exotic tags.
        return a === b ? 0 : a < b ? -1 : 1;
    }
    for (let i = 0; i < 3; i++) {
        if (pa.core[i] !== pb.core[i])
            return pa.core[i] - pb.core[i];
    }
    if (pa.pre === null && pb.pre === null)
        return 0;
    if (pa.pre === null)
        return 1; // release outranks prerelease
    if (pb.pre === null)
        return -1;
    const n = Math.max(pa.pre.length, pb.pre.length);
    for (let i = 0; i < n; i++) {
        const x = pa.pre[i];
        const y = pb.pre[i];
        if (x === undefined)
            return -1; // fewer identifiers = older
        if (y === undefined)
            return 1;
        const nx = /^\d+$/.test(x) ? Number(x) : null;
        const ny = /^\d+$/.test(y) ? Number(y) : null;
        if (nx !== null && ny !== null) {
            if (nx !== ny)
                return nx - ny;
        }
        else if (nx !== null || ny !== null) {
            return nx !== null ? -1 : 1; // numeric identifiers outrank alphanumeric
        }
        else if (x !== y) {
            return x < y ? -1 : 1;
        }
    }
    return 0;
}
export function releaseSources() {
    return {
        github: process.env.CC_CONNECT_GH_REPO || DEFAULT_GH_REPO,
        gitee: process.env.CC_CONNECT_GITEE_REPO || DEFAULT_GITEE_REPO,
    };
}
/** Latest-release API endpoints for the active sources (GitHub first, Gitee fallback). */
export function latestApis() {
    const s = releaseSources();
    return {
        github: `https://api.github.com/repos/${s.github}/releases/latest`,
        gitee: `https://gitee.com/api/v5/repos/${s.gitee}/releases/latest`,
    };
}
/** Human-facing source URLs (what the panel shows next to the version). */
export function sourceUrls() {
    const s = releaseSources();
    return {
        github: `https://github.com/${s.github}/releases`,
        gitee: `https://gitee.com/${s.gitee}/releases/download`,
    };
}
/** Release download bases for the active sources (justget primary + mirror). */
export function downloadBases() {
    const s = releaseSources();
    return {
        github: `https://github.com/${s.github}/releases/download`,
        gitee: `https://gitee.com/${s.gitee}/releases/download`,
    };
}
/** 托管 bin 目录（免 sudo）：~/.pi/web/data/aiti-channels/cache/bin/cc-connect（数据分层：可再下载 → cache） */
export function managedBinDir() {
    // Derive from the extension data root (PI_WEB_DATA_DIR / PI_WEB_DEV_DIST aware) instead of a
    // hardcoded prod path — a second pi-web instance (recording/e2e sandbox) must not install/upgrade
    // into the production cache (2026-12-03).
    return path.join(extDir("aiti-channels").cache, "bin");
}
/** 托管二进制文件名（Windows 必须带 .exe：无扩展名文件 Node 直 spawn 虽可过，但用户手动/cmd 跑不了，且语义脏） */
export function managedBinName() {
    return IS_WIN ? "cc-connect.exe" : "cc-connect";
}
export function managedBin() {
    return path.join(managedBinDir(), managedBinName());
}
const SYSTEM_BIN = "/usr/local/bin/cc-connect";
function sysTriple() {
    const osMap = { linux: "linux", darwin: "darwin", win32: "windows" };
    const archMap = { x64: "amd64", arm64: "arm64" };
    const os = osMap[platform()] || "linux";
    const a = archMap[arch()] || "amd64";
    return `${os}-${a}`;
}
/** 当前安装版本（托管 bin 优先，回退系统 bin） */
export async function currentVersion() {
    for (const bin of [managedBin(), SYSTEM_BIN]) {
        if (!fs.existsSync(bin))
            continue;
        try {
            const out = await execFileAsync(bin, ["--version"], {
                timeoutMs: 5000
            });
            // keep the prerelease suffix (v1.5.2-beta.1): /v[\d.]+/ alone truncates it to
            // "v1.5.2", which breaks needUpdate comparisons against a stable latest tag
            const m = out.match(/v[\d.]+(?:-[0-9A-Za-z.-]+)?/);
            return { version: m ? m[0] : out.trim().split("\n")[0] || null, bin };
        }
        catch { /* 继续找下一个 */ }
    }
    return { version: null, bin: null };
}
/** 最新 release 版本（GitHub API，失败回退 Gitee API） */
export async function latestVersion() {
    const apis = latestApis();
    for (const [source, api] of [["github", apis.github], ["gitee", apis.gitee]]) {
        try {
            const r = await fetch(api, { signal: AbortSignal.timeout(12000), headers: source === "github" ? { "user-agent": "aiti-channels" } : {} });
            if (!r.ok)
                continue;
            const d = await r.json().catch(() => null);
            const tag = d?.tag_name || d?.tagName;
            if (tag)
                return { tag, source };
        }
        catch { /* 下一个源 */ }
    }
    throw new Error("无法获取最新版本（GitHub/Gitee API 均失败）");
}
/** 解析 justget CLI 路径：环境变量 > 本机 workspace > 全局（含 Windows %APPDATA%\npm）逐级探测 */
export function resolveJustgetCli() {
    if (process.env.JUSTGET_CLI && fs.existsSync(process.env.JUSTGET_CLI))
        return process.env.JUSTGET_CLI;
    const candidates = [
        path.join(homedir(), "workspace", "justget", "dist", "cli.js"),
        path.join(homedir(), "workspace", "justget-internal", "dist", "cli.js"),
        path.join(homedir(), ".local", "lib", "node_modules", "justget", "dist", "cli.js"),
    ];
    if (IS_WIN && process.env.APPDATA) {
        candidates.push(path.join(process.env.APPDATA, "npm", "node_modules", "justget", "dist", "cli.js"));
    }
    for (const c of candidates)
        if (fs.existsSync(c))
            return c;
    return "npx"; // 兜底：npx justget（win32 下 npx 是 .cmd shim，spawn 必须 shell:true——lessons §0.1）
}
/** 当前下载通道：npm=进程内依赖（主）；cli=外部 justget/npx 兜底（包未 reconcile 的窗口期）。 */
export async function justgetMode() {
    return (await loadJustget()) ? "npm" : "cli";
}
let _jgDownload;
async function loadJustget() {
    if (_jgDownload !== undefined)
        return _jgDownload;
    try {
        const mod = await import("justget");
        _jgDownload = typeof mod?.download === "function" ? mod.download : null;
    }
    catch {
        _jgDownload = null;
    } // 包未装（reconcile 未跑/独立脚本环境）→ CLI 兜底
    return _jgDownload;
}
/**
 * Download options shared by both justget channels.
 *
 * sizeThreshold: 1 MB replaces justget's 50 MB default for starting mirrors.
 * cc-connect archives are ~17 MB, so with the default the Gitee mirror would
 * never race and a slow-but-alive GitHub connection would be waited on for
 * the whole download. Above 1 MB the mirror races as a real fallback; tiny
 * replies skip it, and a fast primary still short-circuits via
 * fastPrimaryThreshold.
 */
export const JUSTGET_OPTIONS = { timeout: 300000, connectTimeout: 10000, sizeThreshold: 1048576 };
/**
 * Measure a source by reading the first 256 KB of the archive.
 *
 * No Range header: the Gitee release endpoint answers 200 (full body) instead
 * of 206, so a ranged probe scores 0 there and loses the race. A plain GET
 * cancelled after 256 KB measures both sources on equal terms; a dead or
 * stalling source scores 0 at the deadline, a healthy one finishes in well
 * under a second.
 */
async function scoreSource(url, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    // Start the clock before the request: TTFB is part of what makes a source
    // feel slow, and buffered small bodies would otherwise score ~0 ms.
    const t0 = Date.now();
    try {
        const res = await fetch(url, { signal: ctrl.signal });
        if (!res.ok || !res.body) {
            try {
                await res.body?.cancel();
            }
            catch { /* ignore */ }
            return 0;
        }
        const reader = res.body.getReader();
        let got = 0;
        while (got < 262144) {
            const { done, value } = await reader.read();
            if (done)
                break;
            got += value.byteLength;
        }
        try {
            await reader.cancel();
        }
        catch { /* ignore */ }
        return got > 0 ? got / Math.max(1, Date.now() - t0) : 0;
    }
    catch {
        return 0;
    }
    finally {
        clearTimeout(timer);
    }
}
/**
 * Pick the primary source for justget by measuring both in parallel.
 *
 * justget alone starts the mirror only after the primary proves slow, and a
 * primary holding chunks at a crawl keeps them for `minReplaceTime` (30 s)
 * before the mirror takes over — on this network that turned a 10 s Gitee
 * download into a 64 s one. Choosing the faster source up front removes the
 * stall; the loser still rides along as the mirror. Both probes run in
 * parallel and are bounded by `timeoutMs`, so a dead GitHub costs ~3 s, not a
 * minute. Falls back to GitHub-first when neither source answers.
 */
export async function pickDownloadSource(github, gitee, timeoutMs = 3000) {
    const [ghScore, geScore] = await Promise.all([scoreSource(github, timeoutMs), scoreSource(gitee, timeoutMs)]);
    return geScore > ghScore ? { primary: gitee, mirror: github } : { primary: github, mirror: gitee };
}
/** 用 justget 下载（主源 github + 镜像 gitee），输出到 outPath。npm 进程内为主，CLI 兜底。 */
export async function justgetDownload(dlUrl, mirrorUrl, outPath) {
    const { primary, mirror } = await pickDownloadSource(dlUrl, mirrorUrl);
    const jg = await loadJustget();
    if (jg) {
        try {
            await jg({ url: primary, mirrors: [mirror], output: outPath, options: { ...JUSTGET_OPTIONS } });
        }
        catch (e) {
            throw new Error(`justget 下载失败：${(e && e.message) || e}`);
        }
        if (!fs.existsSync(outPath))
            throw new Error(`justget 下载完成但未产出文件：${outPath}`);
        return outPath;
    }
    return cliJustgetDownload(primary, mirror, outPath);
}
/** CLI 兜底：解析 justget CLI 并 spawn（justget npm 包不可用时才走）。 */
function cliJustgetDownload(dlUrl, mirrorUrl, outPath) {
    return new Promise((resolve, reject) => {
        const cli = resolveJustgetCli();
        // --min-size 1048576 mirrors JUSTGET_OPTIONS.sizeThreshold (mirror races
        // for archives above 1 MB instead of the CLI's 50 MB default).
        const baseArgs = cli === "npx"
            ? ["--yes", "justget", dlUrl, "-o", outPath, "-m", mirrorUrl, "--timeout", "300000", "--connect-timeout", "10000", "--min-size", "1048576"]
            : [dlUrl, "-o", outPath, "-m", mirrorUrl, "--timeout", "300000", "--connect-timeout", "10000", "--min-size", "1048576"];
        // cli.js 无执行权限，用 node 解释器跑
        const isJs = cli.endsWith(".js") || cli.endsWith(".mjs") || cli.endsWith(".cjs");
        const cmd = isJs ? "node" : cli;
        const args = isJs ? [cli, ...baseArgs] : baseArgs;
        const child = spawn(cmd, args, {
            stdio: ["ignore", "pipe", "pipe"],
            shell: IS_WIN && cmd === "npx", // 全部参数自构造（URL/时间戳路径），无用户输入注入面
            windowsHide: true, // 常驻服务上下文防控制台窗闪
        });
        let err = "";
        child.stdout.on("data", () => { });
        child.stderr.on("data", (d) => { err += String(d); });
        child.on("error", (e) => reject(new Error("justget 启动失败：" + e.message)));
        child.on("close", (code) => {
            if (code === 0 && fs.existsSync(outPath))
                resolve(outPath);
            else
                reject(new Error(`justget 下载失败（exit ${code}）：${err.slice(-300)}`));
        });
    });
}
/** zip 解包到目录（yauzl 流式逐条写盘，防大二进制整包进内存；路径穿越/盘符/绝对路径防御同 aiti-extman 样板）。 */
export function extractZipToDir(zipPath, dest) {
    const yauzl = require_("yauzl");
    return new Promise((resolve, reject) => {
        yauzl.open(zipPath, { lazyEntries: true, autoClose: true, decodeStrings: true }, (err, zip) => {
            if (err || !zip)
                return reject(err ?? new Error("zip 打开失败"));
            let failed = false;
            const fail = (e) => { if (!failed) {
                failed = true;
                reject(e instanceof Error ? e : new Error(String(e)));
            } };
            zip.on("error", fail);
            zip.on("end", () => { if (!failed)
                resolve(); });
            zip.on("entry", (entry) => {
                if (failed)
                    return;
                const name = String(entry.fileName).replace(/\\/g, "/");
                if (name.endsWith("/"))
                    return zip.readEntry();
                const rel = name.split("/").filter((p) => p && p !== "." && !/^[A-Za-z]:$/.test(p) && p !== "__MACOSX");
                if (rel.includes("..") || rel.length === 0)
                    return fail(new Error(`zip 含非法路径：${entry.fileName}`));
                const target = path.join(dest, ...rel);
                zip.openReadStream(entry, (e, rs) => {
                    if (failed)
                        return;
                    if (e || !rs)
                        return fail(e ?? new Error(`zip 条目读取失败：${name}`));
                    fs.mkdirSync(path.dirname(target), { recursive: true });
                    const ws = fs.createWriteStream(target);
                    rs.on("error", fail);
                    ws.on("error", fail);
                    ws.on("finish", () => { if (!failed)
                        zip.readEntry(); });
                    rs.pipe(ws);
                });
            });
            zip.readEntry();
        });
    });
}
/**
 * Download the release archive and extract the binary.
 *
 * A racing downloader can land a truncated archive under a flaky mirror, which
 * surfaces only when extraction fails, so this retries once from scratch
 * (bounded by design — no background retry loop).
 */
async function downloadAndExtract(github, gitee, ext) {
    let lastErr = new Error("下载失败");
    for (let attempt = 1; attempt <= 2; attempt++) {
        const tmpTar = path.join(managedBinDir(), `.download-${Date.now()}-${attempt}${ext}`);
        const extractDir = path.join(managedBinDir(), `.extract-${Date.now()}-${attempt}`);
        try {
            await justgetDownload(github, gitee, tmpTar);
            fs.mkdirSync(extractDir, { recursive: true });
            if (ext === ".tar.gz") {
                // system tar for tar.gz; zip goes through yauzl (pure JS) because a bare
                // Windows has no unzip and GNU tar cannot read zip at all
                await new Promise((res, rej) => {
                    const c = spawn("tar", ["-xzf", tmpTar, "-C", extractDir]);
                    c.on("error", rej);
                    c.on("close", (code) => code === 0 ? res() : rej(new Error("tar 解压失败")));
                });
            }
            else {
                await extractZipToDir(tmpTar, extractDir);
            }
            const found = findBinRecursive(extractDir);
            if (!found)
                throw new Error("解压目录未找到 cc-connect 二进制");
            return { found, tmpTar, extractDir };
        }
        catch (e) {
            lastErr = e;
            for (const p of [tmpTar, extractDir]) {
                try {
                    fs.rmSync(p, { recursive: true, force: true });
                }
                catch { /* ignore */ }
            }
        }
    }
    throw lastErr;
}
/** 下载 + 解压 + 安装。返回安装信息。 */
export async function install(tag, opts = {}) {
    const targetTag = tag || (await latestVersion()).tag;
    const triple = sysTriple();
    const ext = triple.startsWith("windows") ? ".zip" : ".tar.gz";
    const filename = `cc-connect-${targetTag}-${triple}${ext}`;
    const bases = downloadBases();
    const github = `${bases.github}/${targetTag}/${filename}`;
    const gitee = `${bases.gitee}/${targetTag}/${filename}`;
    fs.mkdirSync(managedBinDir(), { recursive: true });
    const backupBin = path.join(managedBinDir(), "cc-connect.bak");
    // 1+2. download (github primary + gitee mirror, raced by justget) + extract
    const { found, tmpTar, extractDir } = await downloadAndExtract(github, gitee, ext);
    try {
        if (!IS_WIN)
            fs.chmodSync(found, 0o755);
        // 3. 备份旧 + 安装到托管目录（运行中的镜像文件被 OS 锁定：win=EPERM/EBUSY，POSIX=ETXTBSY——
        //    给出可操作的报错而非裸系统错误）
        if (fs.existsSync(managedBin())) {
            fs.rmSync(backupBin, { force: true });
            fs.copyFileSync(managedBin(), backupBin);
        }
        // rename（而非 copy）安装：copyFileSync 会 truncate 目标文件，POSIX 上对运行中的
        // 二进制抛 ETXTBSY（Windows EPERM/EBUSY）；rename 只换目录项，运行中进程继续用旧
        // inode，重启后即加载新版——与 UI 文案「installing does not affect the running
        // process; applies on next restart」一致。同目录内先落临时名再 rename 保证原子性。
        const stagedBin = managedBin() + ".staged-" + Date.now();
        try {
            fs.copyFileSync(found, stagedBin);
            if (!IS_WIN)
                fs.chmodSync(stagedBin, 0o755);
            fs.renameSync(stagedBin, managedBin());
        }
        catch (e) {
            try {
                fs.rmSync(stagedBin, { force: true });
            }
            catch { /* ignore */ }
            if (["EPERM", "EBUSY", "ETXTBSY", "EACCES"].includes(String(e?.code))) {
                throw new Error(`install failed: managed bin is locked (${e.code}) - stop the instance first, then install/update`);
            }
            throw e;
        }
        // 4. sudo 可用时同步系统 bin（与现有启动路径一致；Windows 无此概念，直接跳过）
        let systemInstalled = false;
        if (!IS_WIN && opts.systemBin !== false) {
            try {
                await execFileAsync("sudo", ["-n", "cp", managedBin(), SYSTEM_BIN], {
                    timeoutMs: 8000
                });
                await execFileAsync("sudo", ["-n", "chmod", "755", SYSTEM_BIN], {
                    timeoutMs: 8000
                });
                systemInstalled = true;
            }
            catch {
                systemInstalled = false;
            }
        }
        const ver = ((await currentVersion()).version) || targetTag;
        return {
            ok: true, tag: targetTag, version: ver, triple,
            bin: managedBin(), systemBin: systemInstalled ? SYSTEM_BIN : null,
            downloaded: tmpTar, extracted: found, backup: fs.existsSync(backupBin) ? backupBin : null,
            mirror: gitee,
        };
    }
    finally {
        // 清理临时文件
        for (const f of [tmpTar, extractDir]) {
            try {
                fs.rmSync(f, { recursive: true, force: true });
            }
            catch { /* ignore */ }
        }
    }
}
export function findBinRecursive(dir) {
    const excluded = /\.(tar\.gz|tgz|zip|gz|bak|tmp|md|txt|json|yaml|yml|log|sum|txt|sig)$/;
    const entries = fs.readdirSync(dir, { withFileTypes: true });
    for (const e of entries) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) {
            const sub = findBinRecursive(p);
            if (sub)
                return sub;
        }
        else if (e.name === "cc-connect" || e.name === "cc-connect.exe" || (e.name.startsWith("cc-connect") && !excluded.test(e.name))) {
            return p;
        }
    }
    return null;
}
