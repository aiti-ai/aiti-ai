/**
 * aiti-ui-env · Windows 平台实现（process.platform === "win32" 专用）
 *
 * 设计（docs/aiti-ui-env-windows-support-plan.md）：
 * - 主桌面：交互会话证据（SESSIONNAME + explorer.exe + 屏幕枚举）。env 不带 DISPLAY，
 *   子进程继承 pi-web 所在交互会话即落桌面。
 * - 虚拟屏（headless）：诚实降级 = 虚拟显示驱动（PnP Display 类）+ VNC server 就绪。
 *   GUI 仍落交互会话桌面（Windows 单桌面架构无进程隔离），区别在查看通道与无屏可用性。
 * - VNC：自管便携 UltraVNC winvnc（ultravnc.portable 标记 + exe 同目录 ini，仅回环 +
 *   随机密码 VNCAuth）；系统安装（Program Files 服务型）只探测/复用不启停。
 * - RDP：rdp-bridge 客户端桥平台无关（env.ts）；此处只做 TermService/3389 探测。
 * - deps：winget/安装检测 + justget 下载兜底（UltraVNC 便携包）。
 *
 * 编码注意：PowerShell 统一 [Console]::OutputEncoding=UTF8；netstat/tasklist 输出为
 * 系统 OEM 码页（中文系统 GBK），但只解析 ASCII 结构（端口数字/LISTENING/exe 名），乱码无影响。
 */

import { spawn, execFile } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import type { ProbeInfo, SysVncEntry, SysRdpEntry } from "./env.js";
import { downloadArtifact, type ArtifactResult } from "./artifact-download.js";
import { probeFail, tr } from "./i18n.js";

/** 数据分层（三目录对称 2026-09-13）：configDir = <extRoot>/config，cache 在 <extRoot>/cache 下。 */
function cachePath(configDir: string, ...segments: string[]): string {
  return path.join(path.dirname(configDir), "cache", ...segments);
}

export interface WinDepsStatus {
  os: string;
  distro: string;
  pkgMgr: string | null;
  sudo: boolean;
  coreMissing: { bin: string; label: string; group: "core" | "ui"; installed: boolean; pkg: string | null; manual: string }[];
  uiMissing: { bin: string; label: string; group: "core" | "ui"; installed: boolean; pkg: string | null; manual: string }[];
  allInstalled: boolean;
  manualHints: string[];
  // Windows 附加探测
  session: string | null;       // SESSIONNAME（Console / RDP-Tcp#n / 空=服务上下文）
  vddDriver: string | null;     // 虚拟显示驱动名（已装）
  winvncPath: string | null;    // 找到的 winvnc.exe
  winvncPortable: boolean;      // 是否便携模式（本扩展可管 ini）
  winvncRunning: boolean;
}

// ─────────────────────────── 进程/命令工具 ───────────────────────────

export function winExec(cmd: string, args: string[], timeoutMs = 5000, maxBuffer = 4 << 20): Promise<{ out: string; code: number }> {
  return new Promise((resolve) => {
    execFile(cmd, args, { timeout: timeoutMs, encoding: "utf8", maxBuffer, windowsHide: true },
      (err: (Error & { code?: number }) | null, stdout: string) =>
        resolve({ out: String(stdout || ""), code: err ? ((err as any).code ?? 1) : 0 }));
  });
}

/** PowerShell 执行（-NoProfile -NonInteractive；输出统一 UTF8） */
export async function winPwsh(script: string, timeoutMs = 8000): Promise<string> {
  const full = `[Console]::OutputEncoding=[System.Text.Encoding]::UTF8; ${script}`;
  const r = await winExec("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", full], timeoutMs);
  return r.out;
}

/** 写临时脚本文件执行（含 Add-Type 等多行脚本用；调用方负责清理） */
export async function winPwshFile(scriptPath: string, args: string[] = [], timeoutMs = 15000): Promise<string> {
  const r = await winExec("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", scriptPath, ...args], timeoutMs);
  return r.out;
}

/** 端口监听探测（netstat -an 解析 LISTENING；netstat 输出 GBK 但 ASCII 结构可解析） */
export async function winPortListening(port: number): Promise<boolean> {
  const { out } = await winExec("netstat", ["-an"], 5000);
  if (!out) return false;
  const re = new RegExp(`:${port}\\s+\\S+\\s+LISTENING`, "i");
  return re.test(out);
}

/** 解析可执行文件：PATH（where）→ 常见安装目录（含便携位置） */
export async function winResolveBin(bin: string, extraDirs: string[] = []): Promise<string | null> {
  const { out } = await winExec("where", [bin], 4000);
  const first = out.split(/\r?\n/).map((s) => s.trim()).find((s) => s.toLowerCase().endsWith(".exe") && fs.existsSync(s));
  if (first) return first;
  const dirs = [
    ...extraDirs,
    process.env["ProgramFiles"] ? path.join(process.env["ProgramFiles"], bin.replace(/\.exe$/i, "")) : "",
    process.env["ProgramFiles"] || "",
    process.env["LocalAppData"] ? path.join(process.env["LocalAppData"], "Programs") : "",
  ].filter(Boolean);
  for (const d of dirs) {
    const p = d.toLowerCase().endsWith(".exe") ? d : path.join(d, bin);
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return null;
}

// ─────────────────────────── VNC server（自管便携 UltraVNC） ───────────────────────────

/** UltraVNC 便携包直链（uvnc.eu 官方；justget 兜底见 deps 安装） */
export const ULTRAVNC_ZIP_URL = "https://uvnc.eu/download/1800/UltraVNC_1829.zip";

/** TightVNC official installer (GPL build, signed by GlavSoft). Installed as a Windows service
 *  it follows the console session, so it can show the logon screen and the desktop; a portable
 *  winvnc can only capture the session it runs in (a service context has no desktop). */
export const TIGHTVNC_MSI_URL = "https://www.tightvnc.com/download/2.8.84/tightvnc-2.8.84-gpl-setup-64bit.msi";
const TIGHTVNC_MSI_SHA256 = "1f6f3811e97ea920486a0aaa35410c06253c3659022f5b29e80227e3ceeab3e3";
const TIGHTVNC_MSI_BYTES = 2531328;
const ULTRAVNC_ZIP_SHA256 = "ed57cb9f236aad9116b28c9b40f2a918cb6ac6c12ed1669a730a79b1bc0496f7";
const ULTRAVNC_ZIP_BYTES = 16516607;

/** Download URL list: primary (env-overridable) + `*_MIRRORS` entries.
 *  Neither TightVNC nor UltraVNC publishes public mirrors, so the list is just the official
 *  URL unless an operator points at an internal mirror; anything downloaded is still
 *  signature-checked before it runs, so a mirror can speed things up but cannot inject code. */
function artifactUrls(primaryEnv: string, mirrorsEnv: string, fallback: string[]): string[] {
  const primary = (process.env[primaryEnv] || "").trim() || fallback[0];
  const mirrors = (process.env[mirrorsEnv] || "").split(",").map((u) => u.trim()).filter(Boolean);
  return [primary, ...fallback.slice(1), ...mirrors];
}

/** Human summary for the install response / panel ("justget · 2.4 MB · 8.4s" / "cache"). */
function describeDownload(d: ArtifactResult): string {
  if (!d.ok) return "";
  const mb = ((d.bytes ?? 0) / 1048576).toFixed(1);
  if (d.reused) return `download: cache ${mb}MB`;
  return `download: ${d.via ?? "?"} ${mb}MB ${((d.ms ?? 0) / 1000).toFixed(1)}s${d.hashMatched === false ? " (sha256 mismatch, signature decides)" : ""}`;
}
const TIGHTVNC_SERVICE = "tvnserver";

export type WinServiceState = "running" | "stopped" | "missing";

function sleepMs(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

/** Raw service state code from `sc query` (-1 = not installed). Field names stay ASCII on
 *  localized Windows and the numbers are stable: 1=stopped, 2=start_pending,
 *  3=stop_pending, 4=running, 5..7=continue/pause. */
async function scStateCode(name: string): Promise<number> {
  const { out, code } = await winExec("sc", ["query", name], 6000);
  if (code !== 0) return -1;
  const m = /STATE\s*:\s*(\d+)/.exec(out);
  return m ? Number(m[1]) : -1;
}

export async function winServiceState(name: string): Promise<WinServiceState> {
  const n = await scStateCode(name);
  if (n < 0) return "missing";
  return n === 4 ? "running" : "stopped";
}

/** TightVNC server executable (Program Files install; the MSI puts it there). */
export function findTightVnc(): string | null {
  const pf = process.env["ProgramFiles"] || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  for (const p of [path.join(pf, "TightVNC", "tvnserver.exe"), path.join(pf86, "TightVNC", "tvnserver.exe")]) {
    try { if (fs.existsSync(p)) return p; } catch { /* ignore */ }
  }
  return null;
}

export interface WinTightVncState {
  installed: boolean;
  path: string | null;
  service: WinServiceState;
  listening: boolean;
}

export async function winTightVncState(): Promise<WinTightVncState> {
  const p = findTightVnc();
  const [service, listening] = await Promise.all([winServiceState(TIGHTVNC_SERVICE), winPortListening(5900)]);
  return { installed: !!p, path: p, service, listening };
}

/** Wait until the service reaches `want` state code (bounded; stop_pending must pass first). */
async function winWaitServiceState(want: number, tries: number): Promise<boolean> {
  for (let i = 0; i < tries; i++) {
    if ((await scStateCode(TIGHTVNC_SERVICE)) === want) return true;
    await sleepMs(250);
  }
  return false;
}

/** Restart the TightVNC service so a freshly written registry password takes effect.
 *  The stop must be *complete* before the start: issuing start while the service is still
 *  stop_pending fails with ERROR_SERVICE_CANNOT_ACCEPT_CTRL and leaves it down. */
async function winRestartTightVnc(): Promise<boolean> {
  await winExec("sc", ["stop", TIGHTVNC_SERVICE], 20000);
  await winWaitServiceState(1, 60);            // 15s: an active client can delay the stop
  for (let attempt = 0; attempt < 3; attempt++) {
    await winExec("sc", ["start", TIGHTVNC_SERVICE], 25000);
    for (let i = 0; i < 20; i++) {
      await sleepMs(400);
      if ((await scStateCode(TIGHTVNC_SERVICE)) === 4 && await winPortListening(5900)) {
        await tightVncSharePrimary(); // default scope: primary screen only
        return true;
      }
    }
  }
  return false;
}

/** Default VNC scope on Windows: the primary screen only. Sharing the whole
 *  multi-monitor desktop makes the remote view huge and oddly proportioned, so
 *  every service start/restart re-applies -shareprimary (the panel can re-scope
 *  to another screen afterwards). */
async function tightVncSharePrimary(): Promise<boolean> {
  const exe = findTightVnc();
  if (!exe) return false;
  const service = (await winServiceState(TIGHTVNC_SERVICE)) === "running";
  const args = [service ? "-controlservice" : "-controlapp", "-shareprimary"];
  for (let i = 0; i < 3; i++) {
    const r = await winExec(exe, args, 15000);
    if (r.code === 0) return true;
    await sleepMs(500);
  }
  return false;
}

/** Write the TightVNC auth password (HKLM registry, standard VNC DES key) and restart the
 *  service. The password always comes from the caller (the user types it) — never a constant. */
export async function winTightVncSetPassword(pw: string): Promise<{ ok: boolean; error?: string }> {
  const p = String(pw ?? "").trim().slice(0, 8);
  if (!p) return { ok: false, error: "empty password" };
  const r = await winSetRegistryVncPassword([
    "HKLM:\\SOFTWARE\\TightVNC\\Server",
    "HKLM:\\SOFTWARE\\WOW6432Node\\TightVNC\\Server",
  ], "Password", p, "E8 4A D6 60 C4 72 1A E0"); // TightVNC = the same DES key family as UltraVNC
  if (!r.ok) return r;
  if ((await winServiceState(TIGHTVNC_SERVICE)) !== "missing") {
    const up = await winRestartTightVnc();
    if (!up) return { ok: false, error: "service restarted but 5900 is not listening" };
  }
  return { ok: true };
}

/** TightVNC app-mode (HKCU) auth password: same DES scheme as the service. The
 *  app instance reads HKCU, the service reads HKLM. */
export async function winTightVncSetAppPassword(pw: string): Promise<{ ok: boolean; error?: string }> {
  const p = String(pw ?? "").trim().slice(0, 8);
  if (!p) return { ok: false, error: "empty password" };
  return winSetRegistryVncPassword(["HKCU:\\SOFTWARE\\TightVNC\\Server"], "Password", p, "E8 4A D6 60 C4 72 1A E0");
}

export async function winTightVncService(action: "start" | "stop"): Promise<{ ok: boolean; error?: string; state: WinServiceState }> {
  if ((await winServiceState(TIGHTVNC_SERVICE)) === "missing") {
    return { ok: false, error: tr("zh-CN", "srv.win.tvnc.not-installed"), state: "missing" };
  }
  await winExec("sc", [action, TIGHTVNC_SERVICE], 25000);
  for (let i = 0; i < 40; i++) {
    await sleepMs(300);
    const n = await scStateCode(TIGHTVNC_SERVICE);
    if (action === "start" ? (n === 4 && await winPortListening(5900)) : n === 1) {
      if (action === "start") await tightVncSharePrimary(); // default scope: primary screen only
      return { ok: true, state: await winServiceState(TIGHTVNC_SERVICE) };
    }
  }
  return { ok: false, error: tr("zh-CN", "srv.win.tvnc.service-timeout"), state: await winServiceState(TIGHTVNC_SERVICE) };
}

/** Download + install TightVNC as a Windows service, then set the user-supplied password.
 *  The installer is signature-checked before it runs; the password never goes through the
 *  command line (it is written to the registry afterwards), so it does not end up in the
 *  process list or the msiexec log. */
export async function winInstallTightVnc(pw: string, opts: { configDir: string; locale?: string | null }): Promise<{ ok: boolean; log?: string; error?: string; needPassword?: boolean }> {
  const locale = opts.locale;
  const p = String(pw ?? "").trim().slice(0, 8);
  if (!p) return { ok: false, needPassword: true, error: tr(locale, "srv.win.tvnc.need-password") };
  const existing = findTightVnc();
  if (existing) {
    const s = await winTightVncSetPassword(p);
    if (!s.ok) return { ok: false, error: s.error };
    return { ok: true, log: tr(locale, "srv.win.tvnc.already", { path: existing }) };
  }
  const msi = cachePath(opts.configDir, "tightvnc.msi");
  const logPath = cachePath(opts.configDir, "logs", "tightvnc-install.log");
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  const dl = await downloadArtifact({
    name: "tightvnc-msi",
    urls: artifactUrls("UI_ENV_TIGHTVNC_MSI_URL", "UI_ENV_TIGHTVNC_MIRRORS", [TIGHTVNC_MSI_URL]),
    output: msi,
    sha256: TIGHTVNC_MSI_SHA256,
    minBytes: 1024 * 1024,
    expectedBytes: TIGHTVNC_MSI_BYTES,
  });
  if (!dl.ok) return { ok: false, error: tr(locale, "srv.win.tvnc.download-failed", { error: dl.error || "?" }) };
  const sig = await winPwsh(`$s = Get-AuthenticodeSignature '${msi}'; if ($s.Status -eq 'Valid' -and $s.SignerCertificate.Subject -match 'GlavSoft') { 'OK' } else { 'BAD ' + $s.Status }`, 25000);
  if (!sig.includes("OK")) return { ok: false, error: tr(locale, "srv.win.tvnc.bad-signature", { state: sig.trim().slice(0, 120) || "unknown" }) };
  const args = [
    "/i", msi, "/qn", "/norestart", "ADDLOCAL=Server",
    "SET_USEVNCAUTHENTICATION=1", "VALUE_OF_USEVNCAUTHENTICATION=1",
    "SET_PASSWORD=0",                                   // password is written afterwards (never argv)
    "SET_USECONTROLAUTHENTICATION=1", "VALUE_OF_USECONTROLAUTHENTICATION=0",
    "SET_LOOPBACKONLY=1", "VALUE_OF_LOOPBACKONLY=1",
    "SET_ALLOWLOOPBACK=1", "VALUE_OF_ALLOWLOOPBACK=1",
    "SET_ACCEPTHTTPCONNECTIONS=1", "VALUE_OF_ACCEPTHTTPCONNECTIONS=0",
    "SET_RFBPORT=1", "VALUE_OF_RFBPORT=5900",
    "SET_RUNCONTROLINTERFACE=1", "VALUE_OF_RUNCONTROLINTERFACE=0",
    "/l*v", logPath,
  ];
  const { code } = await winExec("msiexec", args, 300000);
  if (code !== 0 && code !== 3010) { // 3010 = installed, reboot recommended
    let tail = "";
    try { tail = fs.readFileSync(logPath, "utf8").slice(-1200); } catch { /* keep quiet */ }
    return { ok: false, error: tr(locale, "srv.win.tvnc.msi-failed", { code }), log: tail };
  }
  const installed = findTightVnc();
  if (!installed) return { ok: false, error: tr(locale, "srv.win.tvnc.missing-exe") };
  const s = await winTightVncSetPassword(p);
  if (!s.ok) return { ok: false, error: s.error };
  const up = await winTightVncService("start");
  return {
    ok: up.ok && await winPortListening(5900),
    log: tr(locale, "srv.win.tvnc.installed", { path: installed }) + " · " + describeDownload(dl),
    error: up.ok ? undefined : (up.error || "service not running"),
  };
}

/** 找自管便携 winvnc.exe：configDir/ultravnc → D:\apps\ultravnc → 其他已知便携位置；
 *  系统 Program Files 安装型由 findSystemWinVnc 单独探测（只复用不接管）。 */
export function findPortableWinVnc(configDir: string): string | null {
  const candidates = [
    process.env.UI_ENV_WINVNC_EXE || "",
    cachePath(configDir, "ultravnc", "winvnc.exe"), // ui_env_deps install 装到 <extRoot>/cache/ultravnc
    path.join(configDir, "ultravnc", "winvnc.exe"), // 历史位置兼容（<extRoot>/config/ultravnc）
    "D:\\apps\\ultravnc\\winvnc.exe",
    "C:\\apps\\ultravnc\\winvnc.exe",
    path.join(os.homedir(), "ultravnc", "winvnc.exe"),
    path.join(os.homedir(), "apps", "ultravnc", "winvnc.exe"),
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(c)) return c; } catch { /* ignore */ }
  }
  return null;
}

/** 系统（Program Files）UltraVNC / TightVNC 安装探测（只探测/复用，不接管配置） */
export function findSystemWinVnc(): { path: string; kind: "ultravnc" | "tightvnc" } | null {
  const pf = process.env["ProgramFiles"] || "C:\\Program Files";
  const pf86 = process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)";
  const cands: { path: string; kind: "ultravnc" | "tightvnc" }[] = [
    { path: path.join(pf, "uvnc bvba", "UltraVNC", "winvnc.exe"), kind: "ultravnc" },
    { path: path.join(pf, "UltraVNC", "winvnc.exe"), kind: "ultravnc" },
    { path: path.join(pf86, "uvnc bvba", "UltraVNC", "winvnc.exe"), kind: "ultravnc" },
    { path: path.join(pf, "TigerVNC", "winvnc.exe"), kind: "ultravnc" },
    { path: path.join(pf, "TightVNC", "tvnserver.exe"), kind: "tightvnc" },
  ];
  for (const c of cands) {
    try { if (fs.existsSync(c.path)) return c; } catch { /* ignore */ }
  }
  return null;
}

/** 自管 winvnc 进程 pid 记录文件 */
function vncPidFile(configDir: string): string { return cachePath(configDir, "win-winvnc.pid"); }
export function winVncSelfPid(configDir: string): number | null {
  try {
    const pid = Number(fs.readFileSync(vncPidFile(configDir), "utf8").trim());
    if (Number.isFinite(pid) && pid > 0) {
      try { process.kill(pid, 0); return pid; } catch { return null; }
    }
  } catch { /* ignore */ }
  return null;
}

/** VNC 密码（≤8 字符，UltraVNC VNC auth 上限）：env UI_ENV_VNC_PASSWORD 优先 → configDir/vnc-passwd 持久化。
 *  未设置返回 null —— 由上层提示用户输入（安装/启动时），不再随机生成藏起来。
 *  密码是「用户自己知道的那个」：VNC server 用它做认证，桥/浏览器不再代答。 */
export function winVncPassword(configDir: string): string | null {
  const envPw = process.env.UI_ENV_VNC_PASSWORD;
  if (envPw && envPw.trim()) return envPw.trim().slice(0, 8);
  try {
    const file = path.join(configDir, "vnc-passwd");
    if (fs.existsSync(file)) {
      const pw = fs.readFileSync(file, "utf8").trim().slice(0, 8);
      if (pw) return pw;
    }
  } catch { /* ignore */ }
  return null;
}

/** 持久化用户设定的 VNC 密码（安装/启动时提示输入；1~8 字符，超出截断）。 */
export function winVncPasswordSet(configDir: string, pw: string): { ok: boolean; password?: string; error?: string } {
  const p = String(pw ?? "").trim().slice(0, 8);
  if (!p) return { ok: false, error: "VNC 密码不能为空" };
  try {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(path.join(configDir, "vnc-passwd"), p, { mode: 0o600 });
    try { fs.rmSync(path.join(configDir, "vnc-rfb-passwd"), { force: true }); } catch { /* 历史随机密码文件，清掉 */ }
    return { ok: true, password: p };
  } catch (e) {
    return { ok: false, error: String((e as Error).message) };
  }
}

const SET_VNC_INI_PS = String.raw`
param([string]$VncDir, [string]$Pw)
$ErrorActionPreference = "Stop"
Add-Type -Namespace Win32 -Name Prof -MemberDefinition @'
[DllImport("kernel32.dll", CharSet=CharSet.Ansi)] public static extern bool WritePrivateProfileString(string sect, string key, string val, string file);
'@
$ini = Join-Path $VncDir "ultravnc.ini"
New-Item -ItemType File -Force (Join-Path $VncDir "ultravnc.portable") | Out-Null
# 整体重建：winvnc 退出时会回写它内存里的旧配置，残留键（旧 passwd/passwd2/大小写变体）会让
# 新密码不生效；所以每次先删文件再写一份干净的，且只写小写 passwd。
Remove-Item -LiteralPath $ini -Force -ErrorAction SilentlyContinue
# UltraVNC 专有密码存储：DES-ECB(data=密码补零到 8 字节, key = E8 4A D6 60 C4 72 1A E0)
# ⚠ 不是标准 VNC 的固定钥匙 17 52 6B 06 23 4E 58 07（用错钥匙 server 解出乱码，认证必败）。
# 官方格式 = 8 字节密文 + 1 字节校验（UltraVNC 忽略该字节）的 hex。
$uvkey = [byte[]](232,74,214,96,196,114,26,224)
$pb = [System.Text.Encoding]::ASCII.GetBytes($Pw)
$data = New-Object byte[] 8
for ($i = 0; $i -lt [Math]::Min(8, $pb.Length); $i++) { $data[$i] = $pb[$i] }
$des = New-Object System.Security.Cryptography.DESCryptoServiceProvider
$des.Mode = [System.Security.Cryptography.CipherMode]::ECB
$des.Padding = [System.Security.Cryptography.PaddingMode]::None
$des.Key = $uvkey; $des.IV = New-Object byte[] 8
$h = $des.CreateEncryptor().TransformFinalBlock($data, 0, 8)
$hex = (($h | ForEach-Object { $_.ToString('X2') }) -join '') + '00'
[Win32.Prof]::WritePrivateProfileString("admin","AutoPortSelect","0",$ini) | Out-Null
[Win32.Prof]::WritePrivateProfileString("admin","PortNumber","5900",$ini) | Out-Null
[Win32.Prof]::WritePrivateProfileString("admin","LoopbackOnly","1",$ini) | Out-Null
[Win32.Prof]::WritePrivateProfileString("admin","AllowLoopback","1",$ini) | Out-Null
[Win32.Prof]::WritePrivateProfileString("admin","HTTPConnect","0",$ini) | Out-Null
[Win32.Prof]::WritePrivateProfileString("admin","FileTransferEnabled","0",$ini) | Out-Null
[Win32.Prof]::WritePrivateProfileString("admin","IdleTimeout","0",$ini) | Out-Null
[Win32.Prof]::WritePrivateProfileString("admin","QueryAccept","0",$ini) | Out-Null
[Win32.Prof]::WritePrivateProfileString("admin","Secure","0",$ini) | Out-Null
[Win32.Prof]::WritePrivateProfileString("UltraVNC","passwd",$hex,$ini) | Out-Null
Write-Output "OK"
`;

/** 写便携 winvnc 配置（portable 标记 + ini + 用户密码）。密码由调用方给出（winVncPassword）。 */
export async function winVncWriteIni(vncDir: string, configDir: string, pw: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const ps = cachePath(configDir, "tmp-set-vnc-ini.ps1");
    fs.mkdirSync(configDir, { recursive: true });
    // ⚠ 必须带 UTF-8 BOM：Windows PowerShell 5.1 对无 BOM 文件按 ANSI 解码，脚本里的中文注释
    //   会被误解码，某些字节会拼出「行尾反引号」把下一行代码吞掉（实证 $uvkey 变 null）。
    fs.writeFileSync(ps, "\uFEFF" + SET_VNC_INI_PS);
    const out = await winPwshFile(ps, ["-VncDir", vncDir, "-Pw", pw], 20000);
    try { fs.rmSync(ps, { force: true }); } catch { /* ignore */ }
    if (!out.includes("OK")) return { ok: false, error: out.slice(-300) };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: String((e as Error).message) };
  }
}

/** 重设 VNC 密码的通用入口（Windows）：自管便携 winvnc（ini+重启）+ 系统安装 UltraVNC/TightVNC（注册表）。
 *  两者都存在就都写（用户可能用任一个）；都找不到 → 报错。 */
export async function winResetVncPassword(
  configDir: string,
  pw: string,
  opts: { id?: string; locale?: string | null } = {},
): Promise<{ ok: boolean; applied: string[]; errors: string[]; restartRequired: boolean; error?: string }> {
  const locale = opts.locale;
  const applied: string[] = [];
  const errors: string[] = [];
  const set = winVncPasswordSet(configDir, pw);
  if (!set.ok) return { ok: false, applied, errors, restartRequired: false, error: set.error };
  const p = set.password!;

  // 1) 自管便携 winvnc：写 ultravnc.ini（UltraVNC 专有钥匙）并重启生效
  const portable = findPortableWinVnc(configDir);
  if (portable) {
    const r = await winVncEnsure(configDir);
    if (r.ok) applied.push(tr(locale, "srv.winpwd.self-applied", { dir: path.dirname(portable) }));
    else errors.push(tr(locale, "srv.winpwd.self-error", { error: r.error || tr(locale, "srv.common.unknown-error") }));
  }

  // 2) 系统安装的 UltraVNC / TightVNC：写注册表（需管理员；HKLM 双视图都试）
  const sys = findSystemWinVnc();
  if (sys?.kind === "ultravnc") {
    const r = await winSetRegistryVncPassword([
      "HKLM:\\SOFTWARE\\UltraVNC\\Server",
      "HKLM:\\SOFTWARE\\WOW6432Node\\UltraVNC\\Server",
    ], "passwd", p, "E8 4A D6 60 C4 72 1A E0"); // UltraVNC 专有 DES 钥匙
    if (r.ok) applied.push(tr(locale, "srv.winpwd.uvnc-applied", { path: sys.path }));
    else errors.push(tr(locale, "srv.winpwd.registry-failed", { kind: "UltraVNC", detail: r.error || tr(locale, "srv.winpwd.admin-hint") }));
  } else if (sys?.kind === "tightvnc") {
    const r = await winSetRegistryVncPassword([
      "HKLM:\\SOFTWARE\\TightVNC\\Server",
      "HKLM:\\SOFTWARE\\WOW6432Node\\TightVNC\\Server",
    ], "Password", p, "E8 4A D6 60 C4 72 1A E0"); // same .NET key as the UltraVNC ini (see below)
    if (r.ok) {
      applied.push(tr(locale, "srv.winpwd.registry-applied", { kind: "TightVNC", path: sys.path }));
      // The service caches its config at start: restart so the new password is live now
      // (otherwise the user has to know to restart it themselves).
      const up = await winRestartTightVnc();
      if (!up) errors.push(tr(locale, "srv.win.tvnc.service-timeout"));
    } else {
      errors.push(tr(locale, "srv.winpwd.registry-failed", { kind: "TightVNC", detail: r.error || tr(locale, "srv.winpwd.admin-hint") }));
    }
  }

  if (!portable && !sys) {
    return { ok: false, applied, errors, restartRequired: false, error: tr(locale, "srv.winpwd.not-found") };
  }
  return { ok: applied.length > 0, applied, errors, restartRequired: !portable && !!sys };
}

/** 写 HKLM 注册表 VNC 密码（REG_BINARY 8 字节）：DES 在 PowerShell/.NET 里算（不在 JS 侧自实现 DES）。
 *  keyHex = VNC 存储钥匙的 hex（UltraVNC 自有 / 标准 vncpasswd 各不相同）。 */
// The stored value is DES-encrypted with the *bit-reversed* form of the classic VNC fixed key
// (17 52 6B 06 23 4E 58 07), i.e. E8 4A D6 60 C4 72 1A E0 as a .NET/OpenSSL key. Using the
// classic bytes directly writes a value the server cannot decrypt — the password then never
// matches and every viewer fails auth (verified against TightVNC 2.8.84).
async function winSetRegistryVncPassword(paths: string[], name: string, pw: string, keyHex: string): Promise<{ ok: boolean; error?: string }> {
  const key = keyHex.split(/\s+/).map((h) => "0x" + h).join(",");
  const ps = [
    "$ErrorActionPreference='Stop'",
    `$key=[byte[]](${key})`,
    "$data=New-Object byte[] 8",
    `$pb=[System.Text.Encoding]::ASCII.GetBytes('${pw.replace(/'/g, "''")}')`,
    "for($i=0;$i -lt [Math]::Min(8,$pb.Length);$i++){ $data[$i]=$pb[$i] }",
    "$des=New-Object System.Security.Cryptography.DESCryptoServiceProvider",
    "$des.Mode='ECB'; $des.Padding='None'; $des.Key=$key; $des.IV=New-Object byte[] 8",
    "$b=$des.CreateEncryptor().TransformFinalBlock($data,0,8)",
    "$done=@()",
    `foreach($p in @(${paths.map((x) => `'${x}'`).join(",")})){`,
    "  try { if(-not (Test-Path $p)){ New-Item -Path $p -Force | Out-Null }",
    `        Set-ItemProperty -Path $p -Name '${name}' -Value $b -Type Binary -ErrorAction Stop`,
    "        $done += $p } catch { Write-Error $_.Exception.Message }",
    "}",
    "Write-Output ('OK:' + ($done -join ';'))",
  ].join("; ");
  const out = await winPwsh(ps, 15000);
  if (out.includes("OK:")) return { ok: true };
  return { ok: false, error: out.trim().slice(-200) };
}

/** 杀本扩展自管 winvnc（pid 文件精确匹配，不碰用户进程） */export async function winVncKillSelf(configDir: string): Promise<boolean> {
  const pid = winVncSelfPid(configDir);
  if (!pid) return false;
  try { process.kill(pid); } catch { /* 已退出 */ }
  try { fs.rmSync(vncPidFile(configDir), { force: true }); } catch { /* ignore */ }
  return true;
}

/** 兜底：pid 文件失准时（手工启动/崩溃遗留），若 5900 仍被占且占用者正是本目录的 winvnc.exe，
 *  杀掉它（只杀自管 exe，目录不符 → 判为系统/用户 VNC，一律不碰）。返回是否杀过。 */
async function winVncKillPortOwner(vncDir: string): Promise<boolean> {
  const out = await winPwsh(
    `$c = Get-NetTCPConnection -LocalPort 5900 -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1; ` +
    `if ($c) { $p = Get-Process -Id $c.OwningProcess -ErrorAction SilentlyContinue; Write-Output ("" + $c.OwningProcess + "|" + $p.Path) }`,
    8000,
  );
  const line = out.trim().split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() || "";
  const m = /^(\d+)\|(.+)$/.exec(line);
  if (!m) return false;
  const pid = Number(m[1]);
  const owner = m[2].trim();
  const sameDir = path.resolve(path.dirname(owner)).toLowerCase() === path.resolve(vncDir).toLowerCase();
  if (!sameDir || !/^winvnc\.exe$/i.test(path.basename(owner))) return false;
  try { process.kill(pid); } catch { /* ignore */ }
  await new Promise((r) => setTimeout(r, 800));
  return true;
}

/** 确保自管 winvnc 在跑：杀旧 → 写 ini（用户密码）→ 起新 → 记 pid。
 *  顺序有讲究：必须先杀旧再写 ini —— winvnc 退出时会把内存里的旧配置回写 ultravnc.ini，
 *  先写后杀会让新密码被覆盖（历史 bug 之一）。
 *  needPassword=true 表示还没设过密码：上层需提示用户输入后重试。 */
export async function winVncEnsure(configDir: string): Promise<{ ok: boolean; path?: string; error?: string; needPassword?: boolean }> {
  const exe = findPortableWinVnc(configDir);
  if (!exe) {
    const sys = findSystemWinVnc();
    return { ok: false, error: sys
      ? `未找到便携 winvnc（系统安装 ${sys.path} 属服务型，本扩展不接管；请将 UltraVNC 便携版解压到 ${cachePath(configDir, "ultravnc")} 或设置 UI_ENV_WINVNC_EXE）`
      : `未找到 winvnc.exe：跑 ui_env_deps install 自动安装便携 UltraVNC，或设置 UI_ENV_WINVNC_EXE 指向 winvnc.exe` };
  }
  const vncDir = path.dirname(exe);
  const pw = winVncPassword(configDir);
  if (!pw) return { ok: false, needPassword: true, error: "未设置 VNC 密码：VNC 连接需要密码认证，请先设置（安装/启动时会提示输入 1~8 位密码）" };
  await winVncKillSelf(configDir);
  await winVncKillPortOwner(vncDir); // pid 文件失准时的兜底（仅杀同目录 winvnc.exe）
  await new Promise((r) => setTimeout(r, 600));
  const w = await winVncWriteIni(vncDir, configDir, pw);
  if (!w.ok) return { ok: false, error: `写 winvnc 配置失败（${vncDir}）：${w.error || ""}` };
  try {
    const logFd = fs.openSync(cachePath(configDir, "logs", "winvnc.log"), "a"); // 数据分层：日志 → <extRoot>/cache/logs
    const child = spawn(exe, [], { detached: true, stdio: ["ignore", logFd, logFd], cwd: vncDir, windowsHide: false });
    child.unref();
    fs.closeSync(logFd);
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(vncPidFile(configDir), String(child.pid));
    // 等端口起来（事件驱动的有限次探测，非常驻轮询；首跑含 Add-Type 编译较慢）
    for (let i = 0; i < 24; i++) {
      await new Promise((r) => setTimeout(r, 500));
      if (await winPortListening(5900)) return { ok: true, path: exe };
    }
    return { ok: true, path: exe }; // 起了但端口未就绪（慢启动），交给上层探测
  } catch (e) {
    return { ok: false, error: "winvnc 启动失败：" + String((e as Error).message) };
  }
}

// ─────────────────────────── 探测 ───────────────────────────

/** 虚拟显示驱动（PnP Display 类，Idd/Virtual/Oray/间接显示系） */
async function winProbeVdd(): Promise<string | null> {
  const out = await winPwsh(
    `try { Get-PnpDevice -Class Display -Status OK -ErrorAction Stop | Where-Object { $_.FriendlyName -match 'Idd|Virtual|Oray|间接|Indirect' } | Select-Object -First 1 -ExpandProperty FriendlyName } catch { '' }`,
    10000);
  const name = out.trim();
  return name || null;
}

export async function winProbeDesktop(): Promise<ProbeInfo> {
  // kind is set up front: the panel picks the Windows layout from it, so a failing probe
  // must not fall through to the X11 layout (it used to render "type: X11" on Windows).
  const info: ProbeInfo = { display: "console", available: false, atspi: false, error: undefined, kind: "windows" };
  // 会话判定用进程 SessionId（schtasks/vbs 启动链的 env 无 SESSIONNAME，不可靠）：
  // 自身 SessionId == explorer.exe 的 SessionId → 同一交互会话，GUI 可落桌面。
  const sessOut = await winPwsh(
    `$my=[System.Diagnostics.Process]::GetCurrentProcess().SessionId; ` +
    `$e=(Get-Process explorer -ErrorAction SilentlyContinue | Select-Object -First 1); ` +
    `if ($e) { Write-Output (\"$my $($e.SessionId)\") } else { Write-Output (\"$my none\") }`,
    10000);
  const parts = sessOut.trim().split(/\s+/);
  const mySid = Number(parts[0]);
  const expSid = parts[1] && parts[1] !== "none" ? Number(parts[1]) : null;
  if (expSid === null) {
    info.display = "session:" + mySid;
    return probeFail(info, "win-no-shell");
  }
  if (mySid !== expSid) {
    info.display = "session:" + mySid;
    return probeFail(info, "win-session-mismatch", { mine: mySid, shell: expSid });
  }
  info.display = "session:" + mySid;
  const res = await winPwsh(
    `Add-Type -AssemblyName System.Windows.Forms; $b=[System.Windows.Forms.Screen]::PrimaryScreen.Bounds; Write-Output ("$($b.Width)x$($b.Height)"); Write-Output ([System.Windows.Forms.Screen]::AllScreens.Count)`,
    10000);
  const lines = res.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  if (lines[0]) info.resolution = lines[0] + (lines[1] ? tr("zh-CN", "srv.probe.win-screens-suffix", { count: lines[1] }) : "");
  info.wm = "explorer";
  info.available = true;
  return info;
}

/** Windows headless 探测：虚拟显示驱动 + VNC 层就绪度（available 以 VNC 层为准） */
export async function winProbeHeadless(configDir: string): Promise<ProbeInfo> {
  const info: ProbeInfo = { display: "virtual", available: false, atspi: false, error: undefined };
  const [vdd, rfbOn] = await Promise.all([winProbeVdd(), winPortListening(5900)]);
  if (vdd) { info.wm = "vdd"; info.driver = vdd; } // wm=vdd = "virtual driver present"; driver carries the real device name
  info.kind = "windows";
  const selfPid = winVncSelfPid(configDir);
  if (rfbOn) {
    info.available = true;
    if (!vdd) { info.resolutionKey = "srv.probe.win-resolution-shared"; probeFail(info, "win-vnc-ready"); }
    return info;
  }
  probeFail(info, selfPid ? "win-vnc-starting" : "win-vnc-not-ready");
  return info;
}

/** 停 Windows 虚拟屏相关自管进程（仅自管 winvnc；bridge 由 env.ts 统一停） */
export async function winStopHeadless(configDir: string): Promise<string[]> {
  const stopped: string[] = [];
  if (await winVncKillSelf(configDir)) stopped.push(tr("zh-CN", "srv.proc.winvnc-self"));
  await new Promise((r) => setTimeout(r, 500));
  return stopped;
}

// ─────────────────────────── 运行 ───────────────────────────

/** Windows 后台启动：cmd /c（GUI 落当前交互会话桌面；日志重定向由 env.ts 处理 fd） */
export async function winRun(cmd: string, env: Record<string, string>, logFile: string): Promise<{ ok: boolean; pid?: number; error?: string }> {
  try {
    const out = fs.openSync(logFile, "a");
    try {
      const child = spawn("cmd.exe", ["/d", "/s", "/c", cmd], {
        env: { ...process.env, ...env },
        detached: true,
        stdio: ["ignore", out, out],
        cwd: process.cwd() || os.homedir(),
        windowsHide: true, // 隐藏 cmd 控制台窗；GUI 子进程窗口不受影响
      });
      child.unref();
      return { ok: true, pid: child.pid };
    } finally {
      fs.closeSync(out);
    }
  } catch (e) {
    return { ok: false, error: String((e as Error).message) };
  }
}

// ─────────────────────────── 系统 VNC / RDP 扫描 ───────────────────────────

const VNC_PROCS = ["winvnc.exe", "tvnserver.exe", "vncserver.exe", "winvnc4.exe"];

export async function winSystemVncScan(configDir?: string, locale?: string | null): Promise<SysVncEntry[]> {
  const list: SysVncEntry[] = [];
  // 自管便携 winvnc 也跑 winvnc.exe → 单独识别，给出准确的重设说明（写 ini + 自动重启，而非注册表）
  const selfPortable = configDir ? findPortableWinVnc(configDir) : null;
  const { out } = await winExec("tasklist", ["/FO", "CSV", "/NH"], 6000);
  for (const line of out.split(/\r?\n/)) {
    const m = line.match(/^"([^"]+)","(\d+)"/);
    if (!m) continue;
    const name = m[1].toLowerCase();
    const pid = Number(m[2]);
    if (!VNC_PROCS.includes(name)) continue;
    let isSelf = false;
    if (selfPortable) {
      const p = (await winPwsh(`$p=Get-Process -Id ${pid} -ErrorAction SilentlyContinue; if($p){ $p.Path }`, 6000)).trim().split(/\r?\n/).pop()?.trim() || "";
      isSelf = !!p && path.resolve(p).toLowerCase() === path.resolve(selfPortable).toLowerCase();
    }
    list.push({
      id: "sys-" + pid,
      kind: name.includes("tvnserver") ? "tightvnc" : "ultravnc",
      display: "console",
      port: 5900,
      pid,
      ours: isSelf,       // 自管便携（自管实例本身在扩展 VNC 列表，这里只作信息展示）
      stoppable: false, // Windows 版不做系统 VNC 进程启停（可能是用户服务）
      listening: await winPortListening(5900),
      cmd: name,
      passwordResettable: true,
      passwordNote: isSelf
        ? tr(locale, "srv.pwd.note-win-self")
        : tr(locale, "srv.pwd.note-win-registry"),
    });
    break; // 5900 只有一个 owner
  }
  if (!list.length && (await winPortListening(5900))) {
    list.push({ id: "port-5900", kind: "unknown", display: "console", port: 5900, ours: false, stoppable: false, listening: true,
      passwordResettable: false, passwordNote: "未识别到已知 VNC server 进程（可能是其它实现），密码请在其自身配置里改" });
  }
  return list;
}

export async function winSystemRdpScan(): Promise<SysRdpEntry[]> {
  const out = await winPwsh(
    `$s = Get-Service TermService -ErrorAction SilentlyContinue; if ($s) { Write-Output ("$($s.Status)") } else { Write-Output "missing" }`,
    8000);
  const status = out.trim() || "missing";
  const listening = await winPortListening(3389);
  const isHomeEdition = await winPwsh(
    `(Get-ItemProperty "HKLM:\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion").EditionID`,
    8000);
  const edition = isHomeEdition.trim();
  const homeLike = /Core|Home/i.test(edition);
  return [{
    id: "sys-term",
    kind: "TermService" + (homeLike ? "（Home 版无 RDP 服务端）" : ""),
    display: status,
    port: 3389,
    ours: false,
    stoppable: false,
    listening,
    cmd: homeLike
      ? `Windows ${edition}：无系统 RDP 服务端（被看请用 VNC-on-web；本机作为 RDP 客户端桥连其他机器可用）`
      : `TermService ${status}${listening ? "，3389 监听中（sys-open 可桥接）" : "，3389 未监听"}`,
  }];
}

// ─────────────────────────── deps 检测 / 安装 ───────────────────────────

export async function winCheckDeps(configDir: string, locale?: string | null): Promise<WinDepsStatus> {
  // 交互会话检查（SessionId 对比，与 winProbeDesktop 同逻辑）
  const sessOut = await winPwsh(
    `$my=[System.Diagnostics.Process]::GetCurrentProcess().SessionId; ` +
    `$e=(Get-Process explorer -ErrorAction SilentlyContinue | Select-Object -First 1); ` +
    `if ($e) { Write-Output (\"$my $($e.SessionId)\") } else { Write-Output (\"$my none\") }`,
    10000);
  const sp = sessOut.trim().split(/\s+/);
  const session = sp[0] === undefined ? null : (sp[1] === sp[0] ? "session:" + sp[0] : null);
  const [vdd, portable, sys] = await Promise.all([
    winProbeVdd(),
    Promise.resolve(findPortableWinVnc(configDir)),
    Promise.resolve(findSystemWinVnc()),
  ]);
  const winvncPath = portable || sys?.path || null;
  const winvncPortable = !!portable;
  const winvncRunning = await winPortListening(5900);
  const novncDir = [cachePath(configDir, "novnc"), cachePath(configDir, "grdpwasm")];
  const hasNovnc = novncDir.some((d) => { try { return fs.existsSync(path.join(d, "vnc.html")) || fs.existsSync(path.join(d, "index.html")); } catch { return false; } });
  const hasBridges = ["vnc-bridge.mjs", "rdp-bridge.mjs"].every((f) => {
    // deploy copies the bridges into <extRoot>/cache (vncAction/rdpAction spawn them from
    // there); <extRoot>/config only carries them in the historical layout.
    try { return fs.existsSync(cachePath(configDir, f)) || fs.existsSync(path.join(configDir, f)); } catch { return false; }
  });

  const core = [
    { bin: "node", label: tr(locale, "srv.dep.node"), installed: true, manual: tr(locale, "srv.dep.manual.win.node") },
    { bin: "winvnc(便携)", label: tr(locale, "srv.dep.win.winvnc(便携)"), installed: !!portable, manual: tr(locale, "srv.dep.manual.win.winvnc(便携)", { cache: cachePath(configDir, "ultravnc") }) },
    { bin: "novnc", label: tr(locale, "srv.dep.novnc"), installed: hasNovnc, manual: tr(locale, "srv.dep.manual.win.novnc") },
    { bin: "vnc-bridge", label: tr(locale, "srv.dep.vnc-bridge"), installed: hasBridges, manual: tr(locale, "srv.dep.manual.win.vnc-bridge") },
  ];
  const ui = [
    { bin: "vdd-driver", label: tr(locale, "srv.dep.win.vdd-driver"), installed: !!vdd, manual: tr(locale, "srv.dep.manual.win.vdd-driver", { path: vdd || tr(locale, "srv.dep.hint.vdd-absent") }) },
  ];
  const coreMissing = core.filter((c) => !c.installed).map((c) => ({ ...c, group: "core" as const, pkg: null }));
  const uiMissing = ui.filter((c) => !c.installed).map((c) => ({ ...c, group: "ui" as const, pkg: null }));
  const hints: string[] = [];
  if (!session) hints.push(tr(locale, "srv.dep.win.hint.no-session"));
  if (!portable && !sys) hints.push(tr(locale, "srv.dep.win.hint.no-vnc", { cache: cachePath(configDir, "ultravnc") }));
  else if (!portable && sys) hints.push(tr(locale, "srv.dep.win.hint.system-vnc", { path: sys.path }));
  if (!vdd) hints.push(tr(locale, "srv.dep.win.hint.no-vdd"));
  return {
    os: "windows",
    distro: "Windows",
    pkgMgr: null,
    sudo: false,
    coreMissing,
    uiMissing,
    allInstalled: coreMissing.length === 0,
    manualHints: hints,
    session,
    vddDriver: vdd,
    winvncPath,
    winvncPortable,
    winvncRunning,
  };
}

/** 安装便携 UltraVNC：node fetch 下载 zip → PowerShell Expand-Archive 解压到 configDir/ultravnc。
 *  免安装、免管理员、免 UAC（推荐路线；winget TightVNC 需 UAC 且配置为服务型，不采用）。 */
export async function winInstallDeps(configDir: string): Promise<{ ran: boolean; error?: string; log?: string }> {
  const dest = cachePath(configDir, "ultravnc");
  try {
    if (fs.existsSync(path.join(dest, "winvnc.exe"))) {
      return { ran: false, error: undefined, log: `已存在：${dest}` };
    }
    fs.mkdirSync(dest, { recursive: true });
    const zipPath = cachePath(configDir, "ultravnc.zip");
    const dl = await downloadArtifact({
      name: "ultravnc-zip",
      urls: artifactUrls("UI_ENV_ULTRAVNC_ZIP_URL", "UI_ENV_ULTRAVNC_MIRRORS", [ULTRAVNC_ZIP_URL]),
      output: zipPath,
      sha256: ULTRAVNC_ZIP_SHA256,
      minBytes: 1024 * 1024,
      expectedBytes: ULTRAVNC_ZIP_BYTES,
    });
    if (!dl.ok) return { ran: true, error: `下载失败：${dl.error || "?"}（${ULTRAVNC_ZIP_URL}）` };
    // Expand-Archive 解压（zip 内含 x64/x86 目录 → 取 x64 到 dest）
    const psScript = [
      `$ErrorActionPreference="Stop"`,
      `Expand-Archive -LiteralPath '${zipPath.replace(/'/g, "''")}' -DestinationPath '${cachePath(configDir, "ultravnc-extract").replace(/'/g, "''")}' -Force`,
      `Copy-Item -Path (Join-Path '${cachePath(configDir, "ultravnc-extract").replace(/'/g, "''")}' 'x64\\*') -Destination '${dest.replace(/'/g, "''")}' -Recurse -Force`,
      `Remove-Item -Path '${cachePath(configDir, "ultravnc-extract").replace(/'/g, "''")}' -Recurse -Force`,
      `Remove-Item -LiteralPath '${zipPath.replace(/'/g, "''")}' -Force`,
      `Write-Output "UNZIP_OK"`,
    ].join("; ");
    const res = await winPwsh(psScript, 120000);
    if (!res.includes("UNZIP_OK")) return { ran: true, error: "解压失败：" + res.slice(-300) };
    if (!fs.existsSync(path.join(dest, "winvnc.exe"))) return { ran: true, error: `解压完成但缺 winvnc.exe（${dest}）` };
    // 只装程序、不写密码：密码由用户提供（winVncEnsure 时需要，缺密码会提示输入）
    const pw = winVncPassword(configDir);
    if (pw) await winVncWriteIni(dest, configDir, pw);
    return { ran: true, log: `便携 UltraVNC 已装：${dest} · ${describeDownload(dl)}${pw ? "" : "（尚未设置 VNC 密码，启动/安装时会提示输入）"}` };
  } catch (e) {
    return { ran: true, error: "安装失败：" + String((e as Error).message) };
  }
}
