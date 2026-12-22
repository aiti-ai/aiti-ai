/**
 * aiti-ui-env · 显示环境核心（模式 / 探测 / 裁决 / 运行 / VNC）
 *
 * 职责：把「4 种显示模式」裁决成一份可执行的环境变量（DISPLAY/XAUTHORITY/
 * DBUS_SESSION_BUS_ADDRESS/XDG_RUNTIME_DIR/a11y 开关），供新启动的 MCP/GUI 应用使用。
 * 只依赖 Node 内建模块（fs/os/child_process），不进任何 npm 依赖。
 *
 * 关键语义（与 docs/aiti-ui-env-extension-plan.md §3 一致）：
 *   prefer-desktop   桌面可用→桌面，否则回退虚拟屏
 *   prefer-headless  虚拟屏可用→虚拟屏，否则回退桌面
 *   always-desktop   强制桌面；不可用返回 error
 *   always-headless  强制虚拟屏；不可用返回 error + 启动指引（feature 开启时自动拉起）
 *
 * 模式优先级：调用方显式 prefer > env UI_ENV_MODE > 持久化文件 configDir/env-mode.json
 * 探测带 TTL 缓存（1.5s）；实例幂等，跨扩展 reload 存活（用方挂 globalThis 单例）。
 */

import { spawn, execFile } from "node:child_process";
import { connect } from "node:net";
import { createCipheriv, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ensureRdpWasm, wasmCachePath } from "./rdp-wasm-assets.js";
import * as win from "./win.js";
import * as winDisplay from "./win-display.js";
import * as mac from "./mac.js";
import { probeErrorText, probeFail, tr, trOr } from "./i18n.js";

export const LIB_VERSION = "0.3.4"; // singleton key: bump when lib logic changes; reload swaps in a fresh instance

/** 平台分派：Windows/macOS 语义映射见 docs/aiti-ui-env-{windows-support,macos-support}-plan.md */
export const IS_WIN = process.platform === "win32";
export const IS_MAC = process.platform === "darwin";
export const IS_UNIX = !IS_WIN && !IS_MAC;

export type UeMode = "prefer-desktop" | "prefer-headless" | "always-desktop" | "always-headless";
export type UeTarget = "desktop" | "headless";

export const MODES: { id: UeMode; label: string; desc: string }[] = [
  { id: "prefer-desktop", label: "优先桌面", desc: "桌面可用走真实桌面，否则虚拟屏" },
  { id: "prefer-headless", label: "优先无头虚拟环境", desc: "虚拟屏可用走虚拟屏，否则桌面" },
  { id: "always-desktop", label: "总是桌面", desc: "强制真实桌面，不可用即报错" },
  { id: "always-headless", label: "总是无头虚拟环境", desc: "强制虚拟屏，未启动给出启动指引" },
];

/** Localized mode list for the panel / API consumers (ids stay locale-neutral). */
export function modesFor(locale?: string | null): { id: UeMode; label: string; desc: string }[] {
  return MODES.map((m) => ({ id: m.id, label: tr(locale, "mode." + m.id), desc: tr(locale, "mode." + m.id + ".desc") }));
}

export const DEFAULT_DISPLAY_NUM = 99;

/** 探测结果（一次探测的完整快照） */
export interface ProbeInfo {
  display: string;
  available: boolean;
  kind?: "x11" | "wayland" | "windows" | "macos";
  xauthority?: string;
  resolution?: string;
  /** Semantic key for a locale-dependent resolution label (see srv.probe.* in lib/i18n.ts). */
  resolutionKey?: string;
  wm?: string;
  /** Driver name behind a virtual screen (Windows: the indirect-display device). */
  driver?: string;
  dbusBus?: string;      // AT-SPI session bus（headless）
  atspi: boolean;        // at-spi 总线进程在跑
  /** VNC view channel. `session` is the RFB handshake outcome: "ok" means the server
   *  really handed out a framebuffer; anything else means the port alone proves nothing. */
  vnc?: { tcp: boolean; web: boolean; tcpPort?: number; webPort?: number; session?: string };
  /** Fallback text (zh-CN); API responses return the localized text via probeErrorText(). */
  error?: string;
  errorCode?: string;    // stable code (see srv.probe.* in lib/i18n.ts)
  errorParams?: Record<string, string | number>;
  consoleUser?: string;  // macOS：控制台登录用户（root = 停在登录窗口）
}

export interface Resolved {
  ok: boolean;
  mode: UeMode;
  target: UeTarget | null;
  env: Record<string, string>;
  exportLines: string[];
  rationale: string;
  warnings: string[];
  error?: string;
  hint?: string;
  probes: { desktop: ProbeInfo; headless: ProbeInfo };
}

export interface RunResult {
  ok: boolean;
  pid?: number;
  cmd?: string;
  target?: UeTarget;
  env?: Record<string, string>;
  logFile?: string;
  error?: string;
  /** Resolve-time remediation hint (surface next to the error). */
  hint?: string;
  /** Non-fatal resolve warnings (surfaced with the success payload). */
  warnings?: string[];
}

// ─────────────────────────── 工具小函数 ───────────────────────────

function runCmd(cmd: string, args: string[], timeoutMs = 3000): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, {
 windowsHide: true, timeout: timeoutMs, encoding: "utf8", maxBuffer: 1 << 20 },
      (err: Error | null, stdout: string) => resolve(err ? "" : String(stdout)));
  });
}

/** 执行并拿二进制输出（VNC 密码文件是 8 字节二进制，utf8 会损坏）；可喂 stdin。 */
function runCmdBuf(cmd: string, args: string[], input?: Buffer, timeoutMs = 8000): Promise<{ ok: boolean; out: Buffer }> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, {
 windowsHide: true, timeout: timeoutMs, stdio: [input ? "pipe" : "ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    let done = false;
    const fin = (ok: boolean) => { if (!done) { done = true; resolve({ ok, out: Buffer.concat(chunks) }); } };
    child.stdout?.on("data", (d: Buffer) => chunks.push(d));
    child.on("error", () => fin(false));
    child.on("close", (code) => fin(code === 0));
    if (input && child.stdin) { child.stdin.end(input); }
  });
}

function uidOf(): number | string {
  try { return process.getuid?.() ?? os.userInfo().uid; } catch { return os.userInfo().uid; }
}

/** Linux audio session env for GUI children (opt-out via behavior.audio, default on).
 *
 * pi-web is often launched from systemd/SSH without XDG_RUNTIME_DIR/PULSE_SERVER.
 * Xvfb apps inherit a temporary XDG_RUNTIME_DIR, so they cannot discover the user's
 * PipeWire/Pulse socket by convention; pass explicit socket/runtime paths instead.
 * Preserve values already present in the parent environment (user override wins). */
function linuxAudioEnv(): Record<string, string> {
  if (!IS_UNIX || !featureEnabled("behavior.audio")) return {};
  const runtime = `/run/user/${uidOf()}`;
  const out: Record<string, string> = {};
  const pulseSocket = `${runtime}/pulse/native`;
  const pipewireSocket = `${runtime}/pipewire-0`;
  // Always include a usable value in the CHILD env: the parent process may already
  // have it (hydrateProcessAudioEnv), but buildEnv starts from a small base env.
  const pulseServer = process.env.PULSE_SERVER || (fs.existsSync(pulseSocket) ? `unix:${pulseSocket}` : "");
  const pipewireRuntime = process.env.PIPEWIRE_RUNTIME_DIR || (fs.existsSync(pipewireSocket) ? runtime : "");
  if (pulseServer) out.PULSE_SERVER = pulseServer;
  if (pipewireRuntime) out.PIPEWIRE_RUNTIME_DIR = pipewireRuntime;
  return out;
}

function homeDir(): string {
  return os.homedir();
}

/** 解析可执行文件绝对路径：PATH 优先（command -v / where），再查常见安装目录 */
export async function resolveBin(bin: string): Promise<string | null> {
  if (IS_WIN) return win.winResolveBin(bin);
  // PATH lookup in-process, never `sh -c "command -v ${bin}"`: the name is data,
  // not shell text (a crafted name must not become a second command).
  const pathDirs = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const d of pathDirs) {
    const p = path.join(d, bin);
    try {
      if (fs.statSync(p).isFile()) { fs.accessSync(p, fs.constants.X_OK); return p; }
    } catch { /* keep looking */ }
  }
  const dirs = [
    path.join(homeDir(), ".local", "bin"),
    "/usr/local/bin", "/usr/bin", "/usr/sbin", "/bin", "/sbin",
    "/usr/libexec", "/usr/lib",
    "/opt/homebrew/bin", "/home/linuxbrew/.linuxbrew/bin",
    path.join(homeDir(), "bin"),
  ];
  for (const d of dirs) {
    try { if (fs.existsSync(path.join(d, bin))) return path.join(d, bin); } catch { /* ignore */ }
  }
  return null;
}

/** Detect TCP port listening (Linux/macOS: loopback connect; Windows: netstat -an LISTENING) */
export async function portListening(port: number): Promise<boolean> {
  if (IS_WIN) return win.winPortListening(port);
  if (IS_MAC) return mac.macPortListening(port);
  // Loopback connect instead of spawning ss/netstat: a connect success means something
  // accepts on that port, which is all the callers care about. No external process.
  if (!port || port <= 0) return false;
  return tcpReachable("127.0.0.1", port, 500);
}

/** 任意 host:port TCP 可达性探测（外部 VNC/RDP 目标用；本机端口用 portListening 即可）。
 *  2.5s 超时避免远程死锚点挂起。 */
export function tcpReachable(host: string, port: number, timeoutMs = 2500): Promise<boolean> {
  return new Promise((resolve) => {
    let done = false;
    let sock: ReturnType<typeof connect> | null = null;
    const finish = (ok: boolean) => { if (!done) { done = true; try { sock?.destroy(); } catch { /* ignore */ } resolve(ok); } };
    try {
      sock = connect({ host, port }, () => finish(true));
      sock.on("error", () => finish(false));
      sock.setTimeout(timeoutMs, () => finish(false));
    } catch { finish(false); } // 防同步抛异常（畸形 host 等）导致 Promise 永不 settle
  });
}

/** 抓进程列表（Xorg/Xvfb 命令行里找 -auth / 显示号） */
async function psArgs(): Promise<string[]> {
  const out = await runCmd("ps", ["-eo", "args"]).catch(() => "");
  return out.split("\n").filter(Boolean);
}

function detectDesktopDisplayNum(): number | null {
  // 保留：多桌面 socket 场景的桌面显示号解析备用（当前以 Xorg 进程为主证据）
  try {
    for (const f of fs.readdirSync("/tmp/.X11-unix")) {
      const m = f.match(/^X(\d+)$/);
      if (m) return Number(m[1]);
    }
  } catch { return null; }
  return null;
}

function findSocket(displayNum: number): boolean {
  // Strict socket check: a real X server socket is a unix-domain socket.
  // existsSync() also accepts a stale regular file or a symlink that aliases
  // another display (e.g. X154 -> X1). Such an alias made the virtual display
  // look "running", so the Xvfb spawn was skipped and x11vnc attached to the
  // user's real desktop instead.
  try { return fs.lstatSync(`/tmp/.X11-unix/X${displayNum}`).isSocket(); } catch { return false; }
}

/** Entry present at the socket path that is not a unix socket (symlink / regular file). */
function socketJunk(displayNum: number): { path: string; target: string | null } | null {
  const p = `/tmp/.X11-unix/X${displayNum}`;
  let st: fs.Stats;
  try { st = fs.lstatSync(p); } catch { return null; }
  if (st.isSocket()) return null;
  let target: string | null = null;
  try { if (st.isSymbolicLink()) target = fs.readlinkSync(p); } catch { /* ignore */ }
  return { path: p, target };
}

/** Drop a stale non-socket entry we own so Xvfb can claim the display number again. */
function clearSocketJunk(displayNum: number): boolean {
  const junk = socketJunk(displayNum);
  if (!junk) return false;
  try {
    const st = fs.lstatSync(junk.path);
    if (st.uid !== process.getuid?.()) return false; // never touch other users' entries
    fs.rmSync(junk.path, { force: true });
    return true;
  } catch { return false; }
}

/** True when an Xvfb/Xvnc process really serves this display number. */
async function hasVirtualXServer(displayNum: number): Promise<boolean> {
  const args = await psArgs();
  return args.some((l) => /Xvfb|Xvnc/.test(l) && new RegExp(`:${displayNum}(?!\\d)`).test(l) && !/grep/.test(l));
}

const XAUTH_HINTS = [
  () => `/tmp/ui-env-${DEFAULT_DISPLAY_NUM}/Xauthority`,
  () => path.join(homeDir(), ".Xauthority"),
  () => `/run/user/${uidOf()}/gdm/Xauthority`,
];

// ─────────────────────────── 探测 ───────────────────────────

let probeCache: { at: number; desktop: ProbeInfo; headless: ProbeInfo } | null = null;
const PROBE_TTL = 10000;
let probeInFlight: Promise<{ desktop: ProbeInfo; headless: ProbeInfo }> | null = null;

export async function probeAll(refresh = false): Promise<{ desktop: ProbeInfo; headless: ProbeInfo }> {
  if (!refresh && probeCache && Date.now() - probeCache.at < PROBE_TTL) return probeCache;
  // Single-flight: concurrent callers (status runs resolve()/listDisplays() in parallel,
  // both of which probe again) share one probe run instead of doubling the spawns.
  if (!refresh && probeInFlight) return probeInFlight;
  const p = Promise.all([probeDesktop(), probeHeadless(refresh)]).then(([desktop, headless]) => {
    probeCache = { at: Date.now(), desktop, headless };
    return probeCache;
  }).finally(() => { if (probeInFlight === p) probeInFlight = null; });
  if (!refresh) probeInFlight = p;
  return p;
}

async function probeDesktop(): Promise<ProbeInfo> {
  if (IS_WIN) return win.winProbeDesktop();
  if (IS_MAC) return mac.macProbeDesktop();
  const args = await psArgs();
  // 只认 Xorg（真桌面）；Xvfb/Xvnc 是无头虚拟屏，不算桌面。
  // -displayfd 启动的 Xorg 命令行里没有显式 :N → 回退 :0 并用 socket 验证。
  const xProc = args.find((l) => /(\/usr\/lib\/xorg\/Xorg|Xorg\s|\bXorg\b)/.test(l) && !/Xvfb|Xvnc/.test(l) && !/grep/.test(l));
  const numRaw = xProc && ((xProc.match(/\s:(\d+)/) || [])[1]);
  // -displayfd 的 Xorg 命令行没有显式 :N → 从 socket 目录挑非虚拟屏的最小编号（如 GDM 常见 :1）
  let num: string | null = numRaw || null;
  if (xProc && !num) {
    const headlessNum = envDisplayNum();
    const socks: number[] = [];
    try { for (const f of fs.readdirSync("/tmp/.X11-unix")) { const m = f.match(/^X(\d+)$/); if (m) socks.push(Number(m[1])); } } catch { /* ignore */ }
    const cand = socks.filter((n) => n !== headlessNum).sort((a, b) => a - b);
    num = cand.includes(0) ? "0" : (cand[0] !== undefined ? String(cand[0]) : null);
  }
  const display = num ? `:${num}` : ":0";
  const info: ProbeInfo = { display, available: false, atspi: false, error: undefined };

  // 1) socket 证据（Xorg 进程对应的显示号必须有 socket）
  if (num === null || !findSocket(Number(num))) {
    return probeFail(info, "no-xserver");
  }
  if (xProc) {
    const m = xProc.match(/-auth\s+(\S+)/);
    if (m) info.xauthority = m[1];
  }
  if (!info.xauthority) {
    for (const hint of XAUTH_HINTS) {
      try { if (fs.existsSync(hint())) { info.xauthority = hint(); break; } } catch { /* ignore */ }
    }
  }

  // 2) wayland 判定：进程里有 wayland 合成器 + XDG_RUNTIME wayland socket
  const isWayland = args.some((l) => /weston|sway|wayfire|mutter.*wayland|kwin_wayland|labwc|hyprland/.test(l) && !/grep/.test(l));
  info.kind = isWayland ? "wayland" : "x11";

  // 3) 分辨率（xdpyinfo 可选）
  const res = await runCmd("sh", ["-c", `DISPLAY=${info.display} xdpyinfo 2>/dev/null | grep -m1 dimensions`]).catch(() => "");
  if (res) info.resolution = res.trim();

  // 4) WM（常见枚举，弱证据）
  const wm = args.find((l) => /(gnome-shell|kwin|openbox|mutter|xfwm4|i3|sway|xfce4-session|plasma)/.test(l) && !/grep/.test(l));
  if (wm) info.wm = wm.trim().split(/\s+/)[0].split("/").pop();

  // 5) at-spi（桌面会话的语义总线；非必须）
  info.atspi = args.some((l) => /at-spi-bus-launcher/.test(l) && !/grep/.test(l));

  info.available = true;
  if (!info.xauthority) probeFail(info, "desktop-no-xauthority");
  return info;
}

// ─────────────── RFB session probe ───────────────

/** Outcome of a real RFB handshake. Only `ok` means a framebuffer was handed out. */
export interface RfbProbe {
  ok: boolean;
  stage: "ok" | "no-listener" | "bad-banner" | "refused" | "auth-required" | "auth-failed" | "auth-unsupported" | "no-serverinit" | "timeout";
  banner?: string;
  width?: number;
  height?: number;
  reason?: string;
}

/** Per-byte bit reversal table (d3des turns the ASCII password into the DES key this way). */
const BITREV = (() => {
  const t = new Uint8Array(256);
  for (let i = 0; i < 256; i++) {
    let r = 0;
    for (let b = 0; b < 8; b++) r |= ((i >> b) & 1) << (7 - b);
    t[i] = r;
  }
  return t;
})();

function vncAuthKey(password: string): Buffer {
  const key = Buffer.alloc(8);
  for (let i = 0; i < 8; i++) key[i] = BITREV[(i < password.length ? password.charCodeAt(i) : 0) & 0xff];
  return key;
}

/** Encrypt the 16-byte VNC auth challenge.
 *  OpenSSL 3 keeps single DES in the (usually disabled) legacy provider, so DES is emulated
 *  with 3DES-EDE under three identical keys — byte-identical output, standard provider. */
function vncEncryptChallenge(challenge: Buffer, password: string): Buffer {
  const key = vncAuthKey(password);
  const cipher: any = createCipheriv("des-ede3", Buffer.concat([key, key, key]), null);
  cipher.setAutoPadding(false);
  return Buffer.concat([cipher.update(challenge), cipher.final()]);
}

/** Buffered socket reader: waiters are woken by data/close events (no polling). */
function socketReader(sock: import("node:net").Socket) {
  let buf = Buffer.alloc(0);
  let closed = false;
  let waiters: (() => void)[] = [];
  const wake = () => { const w = waiters; waiters = []; for (const f of w) f(); };
  sock.on("data", (d: Buffer) => { buf = Buffer.concat([buf, d]); wake(); });
  sock.on("error", () => { closed = true; wake(); });
  sock.on("close", () => { closed = true; wake(); });
  return async function read(n: number): Promise<Buffer | null> {
    while (buf.length < n) {
      if (closed) return null;
      await new Promise<void>((res) => waiters.push(res));
    }
    const out = buf.subarray(0, n);
    buf = buf.subarray(n);
    return out;
  };
}

let rfbCache: { at: number; port: number; pw: string; res: RfbProbe } | null = null;
// A working handshake is cached longer than a failing one: the panel polls the status on
// every render, and every probe opens a real client session on the VNC server (UltraVNC
// starts refusing when the same peer reconnects too fast — which would read as a failure).
const RFB_OK_TTL = 60_000;
const RFB_FAIL_TTL = 10_000;

/** Probe a VNC server up to ServerInit.
 *  "The port is listening" is not evidence of a usable screen: a winvnc living in a
 *  non-interactive session completes the auth handshake and then drops the client before
 *  ServerInit (nothing to capture). Only a completed handshake reports ok; a server that
 *  demands a password we do not hold stops at auth-required and is never reported as ok. */
export async function rfbProbe(port: number, opts: { password?: string; refresh?: boolean; timeoutMs?: number } = {}): Promise<RfbProbe> {
  const pw = opts.password || "";
  if (!opts.refresh && rfbCache && rfbCache.port === port && rfbCache.pw === pw &&
    Date.now() - rfbCache.at < (rfbCache.res.ok ? RFB_OK_TTL : RFB_FAIL_TTL)) return rfbCache.res;
  const res = await probeRfbOnce(port, pw, opts.timeoutMs ?? 2500);
  rfbCache = { at: Date.now(), port, pw, res };
  return res;
}

async function probeRfbOnce(port: number, password: string, timeoutMs: number): Promise<RfbProbe> {
  const sock = connect({ host: "127.0.0.1", port });
  const read = socketReader(sock);
  const handshake = (async (): Promise<RfbProbe> => {
    const banner = await read(12);
    if (!banner) return { ok: false, stage: "no-listener" };
    const text = banner.toString("latin1").trim();
    if (!/^RFB \d{3}\.\d{3}$/.test(text)) return { ok: false, stage: "bad-banner", banner: text };
    sock.write("RFB 003.008\n");
    const countRaw = await read(1);
    if (!countRaw) return { ok: false, stage: "no-serverinit", banner: text };
    const count = countRaw[0];
    if (count === 0) {
      // RFB 3.8 security failure: 4-byte length + reason string
      const lenRaw = await read(4);
      let reason = "";
      if (lenRaw) {
        const len = lenRaw.readUInt32BE(0);
        const msg = len > 0 && len < 4096 ? await read(len) : null;
        reason = msg ? msg.toString("utf8") : "";
      }
      return { ok: false, stage: "refused", reason };
    }
    const typesRaw = await read(count);
    if (!typesRaw) return { ok: false, stage: "no-serverinit" };
    const types = [...typesRaw];
    if (types.includes(1)) {
      sock.write(Buffer.from([1])); // SecurityType None (RFB 3.8 sends no SecurityResult)
    } else if (types.includes(2)) {
      sock.write(Buffer.from([2])); // VNC auth
      const challenge = await read(16);
      if (!challenge) return { ok: false, stage: "no-serverinit" };
      if (!password) return { ok: false, stage: "auth-required" };
      let response: Buffer;
      try { response = vncEncryptChallenge(challenge, password); }
      catch { return { ok: false, stage: "auth-unsupported" }; }
      sock.write(response);
      const result = await read(4);
      if (!result || result.readUInt32BE(0) !== 0) return { ok: false, stage: "auth-failed" };
    } else {
      return { ok: false, stage: "refused", reason: "security types " + types.join(",") };
    }
    sock.write(Buffer.from([1])); // ClientInit (shared)
    // ServerInit: width, height, pixel format, name length. Some servers still emit a
    // 4-byte SecurityResult for SecurityType None (RFB 3.3 behaviour), so accept both
    // alignments instead of silently reporting a bogus resolution.
    const plausible = (b: Buffer, o: number) => {
      if (b.length < o + 24) return false;
      const w = b.readUInt16BE(o), h = b.readUInt16BE(o + 2), nameLen = b.readUInt32BE(o + 20);
      return w > 0 && h > 0 && w <= 16384 && h <= 16384 && nameLen <= 4096;
    };
    const head = await read(24);
    if (!head) return { ok: false, stage: "no-serverinit" };
    let si = head, off = 0;
    if (!plausible(head, 0)) {
      const tail = await read(4);
      if (tail) { si = Buffer.concat([head, tail]); off = 4; }
    }
    if (!plausible(si, off)) return { ok: false, stage: "no-serverinit" };
    return { ok: true, stage: "ok", width: si.readUInt16BE(off), height: si.readUInt16BE(off + 2) };
  })();
  const timer = sleep(timeoutMs).then((): RfbProbe => ({ ok: false, stage: "timeout" }));
  const res = await Promise.race([handshake, timer]);
  try { sock.destroy(); } catch { /* already closed */ }
  return res;
}

/** Windows: the exported screen *is* the VNC channel, so a listening port proves nothing.
 *  Availability follows the handshake (full VNC auth with the password this extension wrote,
 *  then ServerInit); a server that authenticates but never sends ServerInit means there is
 *  no desktop to capture (typically Session 0 / no logged-on shell). */
async function verifyWindowsHeadless(info: ProbeInfo, refresh = false): Promise<ProbeInfo> {
  const inst = vncInstances()[0];
  const rfbPort = inst ? inst.rfbPort : envNumber("UI_ENV_VNC_PORT", 5900);
  const webPort = inst ? inst.webPort : vncWebPort();
  const [tcp, web] = await Promise.all([portListening(rfbPort), portListening(webPort)]);
  info.vnc = { tcp, web, tcpPort: rfbPort, webPort };
  if (!info.available) return info; // already failing for a stronger reason (no listener / start failed)
  const probe = await rfbProbe(rfbPort, { password: win.winVncPassword(configDir) || undefined, refresh });
  info.vnc.session = probe.stage;
  if (probe.ok) {
    if (probe.width && probe.height) info.resolution = `${probe.width}x${probe.height}`;
    return info;
  }
  info.available = false;
  probeFail(info, "win-vnc-no-frame", { port: rfbPort });
  return info;
}

async function probeHeadless(refresh = false, num = envDisplayNum()): Promise<ProbeInfo> {
  const info = await probeHeadlessRaw(num);
  return info.kind === "windows" ? verifyWindowsHeadless(info, refresh) : info;
}

/** Probe one display number (Linux). Windows/macOS ignore `num` and keep their single target. */
export async function probeDisplay(num: number): Promise<ProbeInfo> {
  if (IS_WIN) {
    const mon = await winDisplay.winMonitorByIndex(cachePath(), num, true);
    if (!mon) return { display: "virtual", available: false, atspi: false, kind: "windows", error: `monitor ${num} not found` };
    return { display: mon.id, available: true, atspi: false, kind: "windows", resolution: mon.resolution, wm: mon.virtual ? "vdd" : "explorer", driver: mon.name };
  }
  if (IS_MAC) return mac.macProbeHeadless();
  return probeHeadlessRaw(num);
}

async function probeHeadlessRaw(num = envDisplayNum()): Promise<ProbeInfo> {
  if (IS_WIN) return win.winProbeHeadless(configDir);
  if (IS_MAC) return mac.macProbeHeadless();
  const display = `:${num}`;
  const info: ProbeInfo = { display, available: false, atspi: false, error: undefined };

  if (!findSocket(num)) {
    // A stale alias must not be reported as "socket exists but no process":
    // it is not a virtual display at all (reported explicitly for diagnosis).
    const junk = socketJunk(num);
    if (junk) return probeFail(info, "headless-socket-stale", { display, target: junk.target || junk.path });
    return probeFail(info, "headless-not-running", { num });
  }
  const args = await psArgs();
  const xProc = args.find((l) => /Xvfb|Xvnc/.test(l) && new RegExp(`:${num}(?!\\d)`).test(l) && !/grep/.test(l));
  if (!xProc) {
    return probeFail(info, "headless-no-process", { display });
  }
  const m = xProc.match(/-screen\s+\S+\s+(\S+)/);
  if (m) info.resolution = m[1];
  const auth = xProc.match(/-auth\s+(\S+)/);
  if (auth) info.xauthority = auth[1];

  if (!info.xauthority) {
    for (const hint of XAUTH_HINTS) {
      try { if (fs.existsSync(hint())) { info.xauthority = hint(); break; } } catch { /* ignore */ }
    }
  }

  // AT-SPI session bus：Xvfb 同用户常见路径枚举
  const busCandidates = [
    `/tmp/ui-env-${num}/bus`,
    `/run/user/${uidOf()}/at-spi/bus`,
    path.join(homeDir(), ".cache", "at-spi", `bus_${num}`),
  ];
  for (const c of busCandidates) {
    try {
      if (fs.existsSync(c)) { info.dbusBus = c; break; }
    } catch { /* ignore */ }
  }
  info.atspi = args.some((l) => /at-spi-bus-launcher/.test(l) && !/grep/.test(l)) || !!info.dbusBus;

  // WM status: show the actual WM attached to THIS display (whitelisted comm, or
  // "external" when a non-whitelisted WM owns the screen — xprop is authoritative).
  const curWm = await wmOnDisplay(display);
  info.wm = curWm?.comm ?? undefined;
  if (!info.wm && (await displayHasWm(display, info.xauthority))) info.wm = "external";
  if (!info.wm) probeFail(info, "headless-no-wm");

  // VNC layer: match instances by display; the default screen keeps the legacy "first instance" behaviour.
  const insts = vncInstances();
  const inst = insts.find((i) => !i.sys && i.displayNum === num) || (num === envDisplayNum() ? insts[0] : undefined);
  const vncPort = inst ? inst.rfbPort : (num === envDisplayNum() ? envNumber("UI_ENV_VNC_PORT", 5900) : 0);
  const webPort = inst ? inst.webPort : (num === envDisplayNum() ? vncWebPort() : 0);
  const [tcp, web] = vncPort > 0
    ? await Promise.all([portListening(vncPort), portListening(webPort)])
    : [false, false];
  info.vnc = { tcp, web, ...(vncPort > 0 ? { tcpPort: vncPort, webPort } : {}) };
  // VNC started by this extension is loopback + passwordless, so the handshake goes all the
  // way to ServerInit; a system VNC with a password stops at auth-required (still fine: the
  // virtual display itself is what makes headless available on Linux).
  if (tcp) info.vnc.session = (await rfbProbe(vncPort)).stage;

  info.available = true;
  return info;
}

// ─────────────────────────── 模式 ───────────────────────────

let configDir = ""; // startup 注入
export function setDataDir(dir: string) { configDir = dir; }
export function getDataDir(): string { return configDir; }

/** 数据分层（三目录对称 2026-09-13）：configDir = <extRoot>/config，cache 在 <extRoot>/cache 下。 */
function cachePath(...segments: string[]): string {
  return path.join(path.dirname(configDir), "cache", ...segments);
}

function modeFile(): string { return path.join(configDir, "env-mode.json"); }
function validMode(m: string): m is UeMode { return (MODES.some((x) => x.id === m)); }

export function loadMode(): UeMode {
  const envMode = process.env.UI_ENV_MODE;
  if (envMode && validMode(envMode)) return envMode;
  try {
    const j = JSON.parse(fs.readFileSync(modeFile(), "utf8"));
    if (validMode(j.mode)) return j.mode;
  } catch { /* 无文件或损坏 → 默认 */ }
  return "prefer-headless";
}

export function saveMode(mode: UeMode): UeMode {
  try {
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(modeFile(), JSON.stringify({ mode, updatedAt: new Date().toISOString() }, null, 2));
  } catch { /* 写失败不致命 */ }
  return mode;
}

let hostFeatures: any = null; // DI 方案 P1：extension startup 捕获 ctx.features（CLI 场景保持 null）
/** 扩展入口调用：捕获 ctx.features（DI 方案 P1；CLI 场景不调用，走旧通道兜底） */
export function setFeatureSource(f: unknown): void { hostFeatures = f ?? null; }
export function featureEnabled(id: string): boolean {
  try {
    const v = hostFeatures?.get?.("aiti-ui-env", id);
    if (typeof v === "boolean") return v;
    const reg = (globalThis as Record<string, any>).__piWebExt;
    if (reg && typeof reg.featureEnabled === "function") return !!reg.featureEnabled("aiti-ui-env", id);
  } catch { /* ignore */ }
  return true; // 无 registry（独立 CLI）默认开
}

// ─────────────────────────── 裁决 ───────────────────────────

let resolvedDisplayNum: number | null = null;

// ── WM (window manager) choice: whitelist + resolution + per-display detection ──

/** Window managers allowed for the headless virtual display: EWMH-compatible X11 WMs only
 *  (agent semantic actions — foreground activation, window enumeration — rely on EWMH).
 *  kwin_x11/mutter pull half a desktop stack; i3/sway are not (fully) EWMH/X11 — excluded. */
/** Window managers selectable for the headless virtual display, in preference order.
 *  Only WMs verified to run on a bare Xvfb with EWMH support are listed — agent semantic
 *  actions (foreground activation, window enumeration) depend on EWMH.
 *  Excluded on purpose:
 *   - marco: crashes on bare Xvfb (requires MATE's org.mate.* GSettings schemas)
 *   - twm: ICCCM only, no EWMH at all (wmctrl/_NET_* unusable)
 *   - kwin_x11/mutter: pull half a desktop stack; i3/sway-class tilers: no decorations and
 *     auto-tiling makes the virtual desktop hard to read for humans */
export const WM_CHOICES = ["openbox", "xfwm4", "fluxbox", "icewm", "jwm", "metacity", "pekwm", "blackbox"] as const;
/** Compositors that provide ARGB/transparent windows for Tauri/GTK captions. */
export const COMPOSITORS = ["picom", "compton", "xcompmgr"] as const;

/** Every WM name we recognise for detection/cleanup — a superset of the whitelist so that
 *  stopping a display also cleans up WMs a user started by hand. */
const KNOWN_WMS = [...WM_CHOICES, "marco", "twm", "mutter", "kwin_x11", "i3", "awesome", "bspwm", "herbstluftwm", "spectrwm", "fvwm3", "fvwm", "dwm", "xmonad", "ratpoison"] as const;

let resolvedWm: string | null = null;

/** Drop process-cached config resolutions (called on feature changes / writes). */
export function invalidateResolvedConfig(): void {
  resolvedDisplayNum = null;
  resolvedWm = null;
}

/** Read a string-type feature value (explicit setting wins, else declared default).
 *  ctx.features (captured at startup) first, host registry global as fallback. */
function featureValueString(id: string): string | null {
  try {
    const v = hostFeatures?.get?.("aiti-ui-env", id);
    if (typeof v === "string") return v;
    const reg = (globalThis as Record<string, any>).__piWebExt;
    const v2 = reg?.featureValue?.("aiti-ui-env", id);
    if (typeof v2 === "string") return v2;
  } catch { /* ignore */ }
  return null;
}

/** Write a feature value via the host registry — the same path the extension-manager
 *  panel uses, so edits from either surface land in the shared features.json store. */
export function setFeatureValueExt(id: string, value: string): { ok: boolean; error?: string } {
  try {
    const reg = (globalThis as Record<string, any>).__piWebExt;
    if (reg && typeof reg.setFeatureValue === "function") {
      reg.setFeatureValue("aiti-ui-env", id, value);
      invalidateResolvedConfig();
      return { ok: true };
    }
  } catch (e) { return { ok: false, error: String((e as Error).message || e) }; }
  return { ok: false, error: "host registry unavailable — edit this setting in the extension manager instead" };
}

/** Resolve the WM for the headless virtual display: env UI_ENV_WM > feature behavior.wm > openbox.
 *  Whitelist-external values fall back to openbox (reason surfaced in the probe/status). */
export function resolveWm(): { wm: string; requested: string; source: "env" | "feature" | "default"; fallbackReason?: string } {
  /** `requested` keeps the raw user value so the panel can show "you asked for X, using Y". */
  const pick = (wm: string, requested: string, source: "env" | "feature" | "default", fallbackReason?: string) => ({ wm, requested, source, fallbackReason });
  const envWm = process.env.UI_ENV_WM?.trim().toLowerCase();
  if (envWm) {
    if ((WM_CHOICES as readonly string[]).includes(envWm)) return pick(envWm, envWm, "env");
    return pick("openbox", envWm, "env", `UI_ENV_WM=${envWm} is not a supported WM (whitelist: ${WM_CHOICES.join(", ")})`);
  }
  const cfg = (featureValueString("behavior.wm") || "").trim().toLowerCase();
  if (!cfg) return pick("openbox", "openbox", "default");
  if ((WM_CHOICES as readonly string[]).includes(cfg)) { resolvedWm = cfg; return pick(cfg, cfg, "feature"); }
  resolvedWm = "openbox";
  return pick("openbox", cfg, "feature", `configured WM "${cfg}" is not a supported WM (whitelist: ${WM_CHOICES.join(", ")})`);
}

/** Full WM picture for the panel/status: what was asked for, which candidate chain is
 *  actually usable on this machine, and which WM is live on the virtual display right now. */
export async function wmStatus(): Promise<{
  requested: string; source: "env" | "feature" | "default"; resolved: string | null;
  installedChain: string[]; active: string | null; fallbackReason?: string;
}> {
  const sel = resolveWm();
  const installedChain: string[] = [];
  for (const cand of wmCandidates(sel.wm)) if (await resolveBin(cand)) installedChain.push(cand);
  return {
    requested: sel.requested, source: sel.source, resolved: installedChain[0] ?? null,
    installedChain, active: (await wmOnDisplay(`:${envDisplayNum()}`))?.comm ?? null,
    fallbackReason: sel.fallbackReason,
  };
}

/** Ordered candidates for automatic adaptation: the requested WM first (when whitelisted),
 *  then every other supported WM in preference order. Callers walk this list, skipping
 *  binaries that are not installed and verifying each spawn actually took over the display
 *  (a WM can exist on PATH and still die at startup — marco does). */
export function wmCandidates(requested?: string): string[] {
  const first = requested && (WM_CHOICES as readonly string[]).includes(requested) ? [requested] : [];
  return [...first, ...WM_CHOICES.filter((w) => w !== requested)];
}

/** Which whitelisted WM is attached to this exact display (/proc environ scan).
 *  Returns comm+pid so a config-switch can stop the old one; null = none detected. */
async function wmOnDisplay(display: string): Promise<{ comm: string; pid: number } | null> {
  try {
    for (const d of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      let comm = "";
      try { comm = fs.readFileSync(`/proc/${d}/comm`, "utf8").trim(); } catch { continue; }
      if (!(KNOWN_WMS as readonly string[]).includes(comm)) continue;
      try {
        const env = fs.readFileSync(`/proc/${d}/environ`, "utf8");
        if (env.split("\0").some((e) => e === `DISPLAY=${display}`)) return { comm, pid: Number(d) };
      } catch { /* gone or unreadable */ }
    }
  } catch { /* ignore */ }
  return null;
}

/** Whether THIS display is already managed by a live window manager.
 *  Authoritative: EWMH _NET_SUPPORTING_WM_CHECK — but the root property can outlive its WM
 *  (e.g. xfwm4 killed by SIGTERM leaves a stale pointer), so the pointed-to window is
 *  verified alive via _NET_WM_NAME before trusting it. Fallback: /proc whitelist scan. */
async function displayHasWm(display: string, authFile?: string): Promise<boolean> {
  const xprop = await resolveBin("xprop");
  if (xprop) {
    const pre = `DISPLAY=${display}${authFile ? ` XAUTHORITY=${authFile}` : ""}`;
    const out = await runCmd("sh", ["-c", `${pre} ${xprop} -root _NET_SUPPORTING_WM_CHECK 2>/dev/null`]).catch(() => "");
    const wid = out.match(/window id #\s*(0x[0-9a-fA-F]+)/)?.[1];
    if (wid) {
      const probe = await runCmd("sh", ["-c", `${pre} ${xprop} -id ${wid} _NET_WM_NAME 2>/dev/null`]).catch(() => "");
      if (probe.trim() && !/BadWindow|error/i.test(probe)) return true;
    }
    // No property, a stale one, or unreadable output: EWMH absence does NOT prove there is no
    // WM (ICCCM-only WMs like twm never set _NET_SUPPORTING_WM_CHECK) — fall through and scan.
  }
  return (await wmOnDisplay(display)) !== null;
}

/** 该 display 是否属于本扩展的虚拟屏（/tmp/ui-env-<n>/ 特征目录存在）。 */
function isOursDisplay(num: number): boolean {
  try {
    return fs.existsSync(`/tmp/ui-env-${num}/bus`) || fs.existsSync(`/tmp/ui-env-${num}/Xauthority`);
  } catch { return false; }
}

/** 解析 display 号（首次调用时确定并缓存，进程内稳定；持久化到 configDir 跨 reload 复用）：
 *  - UI_ENV_DISPLAY_NUM 为数字 → 强制使用该号
 *  - UI_ENV_DISPLAY_NUM 非数字（auto/random）→ 每次随机选一个空闲号（不持久化）
 *  - 缺省 → 从 99 起找空闲（被别的程序占则递增）；本扩展正在跑的号（isOursDisplay）视为己有沿用 */
function resolveDisplayNumSync(): number {
  if (resolvedDisplayNum !== null) return resolvedDisplayNum;
  if (IS_WIN) {
    // On Windows a "display" is a monitor index on the single interactive
    // desktop; X11 screen numbers (90-189) do not exist there.
    const n = Number(process.env.UI_ENV_DISPLAY_NUM);
    resolvedDisplayNum = Number.isFinite(n) && n > 0 ? Math.floor(n) : 1;
    return resolvedDisplayNum;
  }
  const explicit = process.env.UI_ENV_DISPLAY_NUM;
  const randomOk = featureEnabled("behavior.random-display");
  const persistFile = configDir ? cachePath("display-num") : null;

  // 1) env 数字 → 强制
  if (explicit) {
    const n = Number(explicit);
    if (Number.isFinite(n) && n > 0) {
      resolvedDisplayNum = n;
      if (persistFile) { try { fs.writeFileSync(persistFile, String(n)); } catch {} }
      return n;
    }
    // env 显式 auto/random → 随机（env 优先，不随 feature 开关）
    const cands = Array.from({ length: 100 }, (_, i) => 90 + i).filter((c) => !findSocket(c) || isOursDisplay(c));
    const ours = cands.filter((c) => isOursDisplay(c));
    resolvedDisplayNum = ours.length ? ours[0] : (cands.length ? cands[Math.floor(Math.random() * cands.length)] : DEFAULT_DISPLAY_NUM);
    return resolvedDisplayNum;
  }

  // 2) Fixed number (feature behavior.display-num with a non-empty digit; user setting wins,
  //    only yields to genuine foreign occupancy)
  const cfgNum = Number((featureValueString("behavior.display-num") || "").trim());
  if (Number.isFinite(cfgNum) && cfgNum > 0) {
    let n = Math.floor(cfgNum);
    while (findSocket(n) && !isOursDisplay(n)) n++;
    resolvedDisplayNum = n;
    if (persistFile) { try { fs.writeFileSync(persistFile, String(n)); } catch {} }
    return n;
  }

  // 3) auto 随机（feature 开，默认）
  if (randomOk) {
    const cands = Array.from({ length: 100 }, (_, i) => 90 + i).filter((c) => !findSocket(c) || isOursDisplay(c));
    const ours = cands.filter((c) => isOursDisplay(c));
    resolvedDisplayNum = ours.length ? ours[0] : (cands.length ? cands[Math.floor(Math.random() * cands.length)] : DEFAULT_DISPLAY_NUM);
    if (persistFile) { try { fs.writeFileSync(persistFile, String(resolvedDisplayNum)); } catch {} }
    return resolvedDisplayNum;
  }

  // 4) feature 关 → 固定 99 起避让（不随机）
  let n = DEFAULT_DISPLAY_NUM;
  if (persistFile) {
    try {
      const saved = Number(fs.readFileSync(persistFile, "utf8").trim());
      if (Number.isFinite(saved) && saved > 0 && (!findSocket(saved) || isOursDisplay(saved))) n = saved;
    } catch {}
  }
  while (findSocket(n) && !isOursDisplay(n)) n++;
  resolvedDisplayNum = n;
  if (persistFile) { try { fs.writeFileSync(persistFile, String(n)); } catch {} }
  return n;
}

// ── DISPLAY number config (host feature store: behavior.display-num; auto-random by default) ──

/** Panel/agent view: shape the feature value back into {mode,num} (empty = auto, digit = fixed). */
export function loadDisplayConfig(): { mode: "auto" | "fixed"; num?: number } {
  const v = Number((featureValueString("behavior.display-num") || "").trim());
  return Number.isFinite(v) && v > 0 ? { mode: "fixed", num: Math.floor(v) } : { mode: "auto" };
}

/** Panel/agent write: goes through the host registry into the shared features.json store.
 *  The old extension-managed display-config.json file is gone entirely (no fallback). */
export function saveDisplayConfig(cfg: { mode?: string; num?: unknown }): { ok: boolean; config: { mode: "auto" | "fixed"; num?: number }; error?: string } {
  const fixed = String(cfg.mode || "auto") === "fixed";
  const n = Number(cfg.num);
  const numVal = fixed && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  const r = setFeatureValueExt("behavior.display-num", numVal > 0 ? String(numVal) : "");
  return { ok: r.ok, error: r.error, config: numVal > 0 ? { mode: "fixed", num: numVal } : { mode: "auto" } };
}


// ── Display pool (Linux): registry, labels, on-demand screens ──
// Runtime state only: the file is regenerable and lives under cache/. Displays are
// probed from /tmp/ui-env-<n>/ plus the live process list, so a lost registry never
// hides a running screen. Displays are NOT leased: several sessions/tests may share
// one screen, and auto allocation only prefers a fresh one when the pool has room.

export interface DisplayEntry {
  num: number;
  label?: string;
  resolution?: string;
  createdAt: string;
  ephemeral?: boolean;
}
export interface DisplayInfo extends DisplayEntry {
  display: string;
  running: boolean;
  isDefault: boolean;
  wm?: string;
  atspi?: boolean;
  /** Windows: backed by an IddCx virtual monitor. */
  virtual?: boolean;
  /** Windows: adapter family (vdd/oray/other-idd/physical). */
  vendor?: string;
  vnc?: { id: string; rfbPort: number; webPort: number; tcp: boolean; web: boolean };
}

/** Parse `UI_ENV_DISPLAY_POOL` ("200-207", "200,202-204"). Invalid parts are skipped. */
export function displayPool(raw = process.env.UI_ENV_DISPLAY_POOL || "200-207"): number[] {
  const out = new Set<number>();
  for (const part of String(raw).split(",")) {
    const m = /^\s*(\d+)(?:\s*-\s*(\d+))?\s*$/.exec(part);
    if (!m) continue;
    const a = Number(m[1]);
    const b = m[2] ? Number(m[2]) : a;
    if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
    for (let n = Math.min(a, b); n <= Math.max(a, b); n++) {
      if (n > 0 && n <= 65535) out.add(n);
    }
  }
  return [...out].sort((x, y) => x - y);
}

/** Maximum number of pool displays managed at once (default 4). */
export function maxDisplays(): number {
  const n = Number(process.env.UI_ENV_MAX_DISPLAYS);
  return Number.isFinite(n) && n >= 1 ? Math.min(16, Math.floor(n)) : 4;
}

export interface DisplayCapabilities {
  /** Per-process DISPLAY isolation (X11 virtual screens). */
  x11: boolean;
  /** Virtual monitor management (Windows IddCx). */
  monitors: boolean;
  /** Bind a session/process to one display or monitor. */
  monitorBinding: boolean;
  /** One VNC instance per display (Linux x11vnc); Windows has one console VNC. */
  perDisplayVnc: boolean;
  /** The VNC view can be scoped to one monitor/region (TightVNC control channel
   *  on Windows, per-display instances on Linux). */
  vncMonitorSelect: boolean;
}

/** What the current platform can actually do with displays. Callers should
 *  branch on this instead of on the OS name. */
export function displayCapabilities(): DisplayCapabilities {
  if (IS_WIN) return { x11: false, monitors: true, monitorBinding: true, perDisplayVnc: false, vncMonitorSelect: true };
  if (IS_MAC) return { x11: false, monitors: false, monitorBinding: false, perDisplayVnc: false, vncMonitorSelect: false };
  return { x11: true, monitors: false, monitorBinding: true, perDisplayVnc: true, vncMonitorSelect: true };
}

/** Multi-display here means X11 virtual screens (Linux). Windows has monitor
 *  control instead; see displayCapabilities(). */
export function multiDisplaySupported(): boolean {
  return displayCapabilities().x11;
}

function displaysFile(): string { return cachePath("displays.json"); }

function loadDisplays(): Record<string, DisplayEntry> {
  if (!configDir) return {};
  try {
    const raw = JSON.parse(fs.readFileSync(displaysFile(), "utf8")) as { displays?: Record<string, DisplayEntry> };
    const out: Record<string, DisplayEntry> = {};
    for (const [key, value] of Object.entries(raw.displays || {})) {
      const num = Number(key);
      if (!Number.isFinite(num) || num <= 0) continue;
      if (!value || typeof value !== "object") continue;
      const clean = { ...value } as DisplayEntry & { lease?: unknown };
      delete clean.lease; // legacy lease field from older registries
      out[String(num)] = { ...clean, num };
    }
    return out;
  } catch { return {}; }
}

function saveDisplays(displays: Record<string, DisplayEntry>): void {
  if (!configDir) return;
  try {
    const dir = path.dirname(displaysFile());
    fs.mkdirSync(dir, { recursive: true });
    const tmp = displaysFile() + ".tmp";
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, displays }, null, 2));
    fs.renameSync(tmp, displaysFile());
  } catch { /* best effort: registry is an optimization */ }
}

/** Windows: every active monitor is a "display" (no registry needed). */
async function winListDisplays(): Promise<DisplayInfo[]> {
  const monitors = await winDisplay.winMonitors(cachePath());
  return monitors.map((m) => ({
    num: m.index,
    display: m.id,
    running: true,
    isDefault: m.primary,
    resolution: m.resolution,
    wm: m.virtual ? "virtual" : "physical",
    label: m.name,
    createdAt: "",
    virtual: m.virtual,
    vendor: m.vendor,
  }));
}

/** List every known or running virtual display. Sorted, default first. */
export async function listDisplays(): Promise<DisplayInfo[]> {
  if (IS_WIN) return winListDisplays();
  if (!multiDisplaySupported()) return [];
  const reg = loadDisplays();
  const nums = new Set<number>(Object.keys(reg).map(Number));
  try {
    for (const d of fs.readdirSync("/tmp")) {
      const m = /^ui-env-(\d+)$/.exec(d);
      const num = m ? Number(m[1]) : 0;
      // A leftover /tmp/ui-env-<n> directory is not a display by itself; only list it
      // when it is running or still registered.
      if (num && (findSocket(num) || reg[String(num)])) nums.add(num);
    }
  } catch { /* ignore */ }
  nums.add(envDisplayNum());
  const live = await vncList();
  const sorted = [...nums].filter((n) => n > 0).sort((a, b) => a - b);
  // Per-display probes in parallel (each spawns ps/xprop; serial here dominated status latency).
  const out: DisplayInfo[] = await Promise.all(sorted.map(async (num) => {
    const p = await probeDisplay(num);
    const entry = reg[String(num)];
    const vnc = live.find((i) => !i.sys && i.displayNum === num);
    return {
      ...(entry || { num, createdAt: "" }),
      num,
      display: ":" + num,
      running: p.available,
      isDefault: num === envDisplayNum(),
      wm: p.wm,
      atspi: p.atspi,
      ...(vnc ? { vnc: { id: vnc.id, rfbPort: vnc.rfbPort, webPort: vnc.webPort, tcp: vnc.tcp, web: vnc.web } } : {}),
    };
  }));
  return out.sort((a, b) => Number(b.isDefault) - Number(a.isDefault) || a.num - b.num);
}

/** Register a display for the pool (idempotent). */
export function registerDisplay(num: number, patch: Partial<DisplayEntry> = {}): DisplayEntry {
  const reg = loadDisplays();
  const key = String(num);
  const prev = reg[key];
  const next: DisplayEntry = {
    num,
    createdAt: prev?.createdAt || new Date().toISOString(),
    ...prev,
    ...patch,
  };
  reg[key] = next;
  saveDisplays(reg);
  return next;
}

/** Allocate a display for a process. No lease/exclusive lock is kept: `auto`
 *  prefers a fresh screen while the pool has room, then falls back to sharing a
 *  running one. `created` tells the caller whether it started the screen (and may
 *  stop it on exit). */
let acquireLock: Promise<unknown> | null = null;

export async function acquireDisplay(opts: { label?: string; resolution?: string; pid?: number; fresh?: boolean } = {}): Promise<{
  ok: boolean; num?: number; created?: boolean; error?: string; hint?: string;
}> {
  if (IS_WIN) {
    // A monitor is always "running" once it is enumerated; prefer a virtual
    // one that is not the primary (the user's own desktop stays untouched).
    const monitors = await winDisplay.winMonitors(cachePath(), true);
    const virtual = monitors.filter((m) => m.virtual);
    const pick = virtual.find((m) => !m.primary) ?? virtual[0] ?? monitors.find((m) => m.primary) ?? monitors[0];
    if (pick) return { ok: true, num: pick.index, created: false };
    const r = await winDisplay.winEnsureVirtualMonitor(cachePath(), 1, { resolution: opts.resolution, elevate: false });
    if (!r.ok) return { ok: false, error: r.error || "no monitors", hint: r.needsAdmin ? "creating a virtual monitor needs administrator rights" : undefined };
    const after = await winDisplay.winMonitors(cachePath(), true);
    return after[0] ? { ok: true, num: after[0].index, created: true } : { ok: false, error: "no monitors" };
  }
  if (!multiDisplaySupported()) return { ok: false, error: "multi-display-unsupported" };
  // The short lock only serializes number selection/start; it is not a lease.
  while (acquireLock) { try { await acquireLock; } catch { /* ignore */ } }
  let release!: () => void;
  acquireLock = new Promise<void>((r) => { release = r as () => void; });
  try {
    const reg = loadDisplays();
    // Drop stopped ephemeral entries so their numbers can be reused.
    for (const [key, entry] of Object.entries(reg)) {
      if (entry.ephemeral && !findSocket(entry.num)) delete reg[key];
    }
    saveDisplays(reg);
    const pool = displayPool();
    const running = pool.find((num) => findSocket(num));
    // Non-fresh callers prefer an already running screen; fresh callers try to
    // create their own first.
    if (!opts.fresh && running !== undefined) return { ok: true, num: running, created: false };
    // Start a known but stopped screen (explicit screens stay on exit).
    for (const num of pool) {
      const entry = reg[String(num)];
      if (!entry || findSocket(num)) continue;
      const ok = await ensureHeadless({ num, resolution: opts.resolution || entry.resolution });
      if (!ok) continue;
      registerDisplay(num, { ...(opts.label ? { label: opts.label } : {}), ...(opts.resolution ? { resolution: opts.resolution } : {}) });
      return { ok: true, num, created: !!entry.ephemeral };
    }
    // A free pool number.
    const managed = Object.values(reg).filter((e) => pool.includes(e.num)).length;
    if (managed < maxDisplays()) {
      for (const num of pool) {
        if (findSocket(num) || reg[String(num)]) continue;
        const ok = await ensureHeadless({ num, resolution: opts.resolution });
        if (!ok) continue;
        registerDisplay(num, { ephemeral: true, ...(opts.label ? { label: opts.label } : {}), ...(opts.resolution ? { resolution: opts.resolution } : {}) });
        return { ok: true, num, created: true };
      }
    }
    // Pool full: share a running screen rather than failing (no exclusivity).
    if (running !== undefined) return { ok: true, num: running, created: false };
    return { ok: false, error: "pool-exhausted", hint: `no free display in ${process.env.UI_ENV_DISPLAY_POOL || "200-207"}` };
  } finally {
    acquireLock = null;
    release();
  }
}

/** Deprecated: displays are not leased. Kept for API compatibility. */
export async function releaseDisplay(_num: number, _token?: string, _opts: { stop?: boolean } = {}): Promise<{ ok: boolean; error?: string }> {
  return { ok: true };
}

/** Stop one pool display. No lease check: sharing is allowed by design. */
export async function stopDisplay(num: number, opts: { force?: boolean; locale?: string | null } = {}): Promise<{ ok: boolean; stopped: string[]; error?: string; note?: string }> {
  if (IS_WIN) {
    const r = await winDisplay.winDisableMonitor(cachePath(), num, { elevate: opts.force === true });
    return { ok: r.ok, stopped: r.ok ? [`monitor ${num}`] : [], error: r.error, note: r.needsAdmin ? "needs administrator rights: retry with force (UAC)" : undefined };
  }
  if (!multiDisplaySupported()) return { ok: false, stopped: [], error: "multi-display-unsupported" };
  const reg = loadDisplays();
  delete reg[String(num)];
  saveDisplays(reg);
  const r = await stopHeadlessNums(new Set([num]), opts.locale);
  if (num === envDisplayNum()) {
    try { restoreProcessEnvDisplay(); } catch { /* ignore */ }
    try { writeSessionEnvSnapshot({ ok: false }); } catch { /* ignore */ }
  }
  return { ok: r.ok, stopped: r.stopped, note: r.note };
}

function envDisplayNum(): number { return resolveDisplayNumSync(); }
function envNumber(key: string, def: number): number {
  const v = Number(process.env[key]);
  return Number.isFinite(v) && v > 0 ? v : def;
}
function envStr(key: string, def: string): string { return process.env[key] || def; }

function headlessBase(num = envDisplayNum()): { num: number; authFile: string; busFile: string; runtimeDir: string } {
  // UI_ENV_XAUTH_DIR is a single-display override; pool displays always get
  // their own /tmp/ui-env-<n> tree so their auth files cannot collide.
  const base = num === envDisplayNum() ? envStr("UI_ENV_XAUTH_DIR", `/tmp/ui-env-${num}`) : `/tmp/ui-env-${num}`;
  return {
    num,
    authFile: path.join(base, "Xauthority"),
    busFile: path.join(base, "bus"),
    runtimeDir: path.join(base, "runtime"),
  };
}

function ensureDir(p: string, mode = 0o700): void {
  try { fs.mkdirSync(p, { recursive: true, mode }); } catch { /* ignore */ }
}

export function buildEnv(target: UeTarget, probes: { desktop: ProbeInfo; headless: ProbeInfo }, locale?: string | null, opts: { displayNum?: number; monitor?: winDisplay.WinMonitor } = {}): { env: Record<string, string>; warnings: string[] } {
  const warnings: string[] = [];
  if (IS_WIN) {
    // Windows：GUI 子进程继承 pi-web 交互会话即落桌面，无 DISPLAY/X11 键；
    // HOME 映射给 POSIX 工具；headless 档提供 VNC 端口提示。
    const env: Record<string, string> = {
      HOME: process.env.USERPROFILE || homeDir(),
      USER: process.env.USERNAME || "",
      LOGNAME: process.env.USERNAME || "",
      PATH: process.env.PATH || "",
      SESSIONNAME: process.env.SESSIONNAME || "",
    };
    if (target === "headless") {
      env.UI_ENV_VNC_PORT = "5900";
      if (opts.monitor) Object.assign(env, winDisplay.winMonitorEnv(opts.monitor));
      else if (opts.displayNum !== undefined) env.UI_ENV_MONITOR = String(opts.displayNum);
      if (!probes.headless.available) warnings.push(tr(locale, "srv.warn.win-headless-layer"));
    }
    return { env, warnings };
  }
  const base = {
    HOME: process.env.HOME || homeDir(),
    USER: process.env.USER || process.env.LOGNAME || "root",
    LOGNAME: process.env.LOGNAME || process.env.USER || "root",
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
  };
  const env: Record<string, string> = { ...base };
  if (IS_MAC) {
    // macOS：Aqua 应用不需要 DISPLAY/X11 键；GUI 子进程继承 pi-web（LaunchAgent=用户 GUI 会话）
    // 落控制台桌面。「无头」档 = 诚实降级（同 Windows）：GUI 仍落桌面，区别在屏幕共享 VNC 查看通道。
    if (target === "headless") {
      if (!probes.headless.available) warnings.push(tr(locale, "srv.warn.mac-screensharing-layer"));
      env.UI_ENV_VNC_PORT = "5900";
    }
    return { env, warnings };
  }

  if (target === "headless") {
    const h = probes.headless;
    const { num, authFile, busFile, runtimeDir } = headlessBase(opts.displayNum ?? envDisplayNum());
    env.DISPLAY = h.display || `:${num}`;
    if (h.xauthority) env.XAUTHORITY = h.xauthority;
    else { env.XAUTHORITY = authFile; warnings.push(tr(locale, "srv.warn.headless-xauthority", { file: authFile })); }
    if (h.dbusBus) env.DBUS_SESSION_BUS_ADDRESS = `unix:path=${h.dbusBus}`;
    else warnings.push(tr(locale, "srv.warn.headless-atspi"));
    ensureDir(runtimeDir, 0o700);
    env.XDG_RUNTIME_DIR = runtimeDir;
    env.XDG_SESSION_TYPE = "x11";
    if (featureEnabled("behavior.atspi")) {
      // 追加而非覆盖（保留用户已有 GTK_MODULES，如 gtk-im-module 等）
      env.GTK_MODULES = ["atk-bridge", envStr("GTK_MODULES", "")].filter(Boolean).join(":");
      env.QT_ACCESSIBILITY = "1";
      env.NO_AT_BRIDGE = "0";
    }
    if (featureEnabled("behavior.vnc")) {
      // Match this display; with no explicit display keep the legacy first-instance behavior.
      const insts = vncInstances();
      const inst = insts.find((i) => !i.sys && i.displayNum === num) || (opts.displayNum ? undefined : insts[0]);
      if (inst) {
        env.UI_ENV_VNC_PORT = String(inst.rfbPort);
        env.UI_ENV_VNC_WEB_PORT = String(inst.webPort);
      } else if (opts.displayNum === undefined) {
        env.UI_ENV_VNC_PORT = String(envNumber("UI_ENV_VNC_PORT", 5900));
        env.UI_ENV_VNC_WEB_PORT = String(vncWebPort());
      }
    }
    env.UI_ENV_DISPLAY_NUM = String(num);
    env.GDK_BACKEND = "x11";
    env.WAYLAND_DISPLAY = ""; // 清残留
  } else {
    const d = probes.desktop;
    env.DISPLAY = d.display || ":0";
    env.XDG_SESSION_TYPE = d.kind || "x11";
    if (d.kind === "wayland") {
      env.WAYLAND_DISPLAY = process.env.WAYLAND_DISPLAY || "wayland-0";
      env.XDG_RUNTIME_DIR = process.env.XDG_RUNTIME_DIR || `/run/user/${uidOf()}`;
    }
    if (d.xauthority) env.XAUTHORITY = d.xauthority;
    else if (envStr("XAUTHORITY", "")) env.XAUTHORITY = process.env.XAUTHORITY!;
    else warnings.push(tr(locale, "srv.warn.desktop-xauthority"));
  }
  Object.assign(env, linuxAudioEnv());
  return { env, warnings };
}

// ── Session-env snapshot (consumed by _shared/agent-spawn-env.ts) ──
// Written on every resolution change so freshly spawned agent sessions inherit
// the display environment chosen by the mode arbiter (DISPLAY/XAUTHORITY/DBUS
// for the Xvfb headless display, or the real desktop). Removed when nothing is
// available — a stale pointer to a dead display must never survive.

export interface SessionEnvSnapshot {
  target: UeTarget;
  mode: UeMode;
  rationale: string;
  env: Record<string, string>;
  updatedAt: string;
}

let lastSnapshotSig: string | null = null;

// ── In-process session env ──
// pi-web runs local pi sessions IN-PROCESS (createAgentSessionFromServices); the
// SDK has no per-session env hook, and bash/MCP children build their env from
// process.env at every spawn (getShellEnv). So the arbiter decision reaches
// in-process sessions by writing the display keys into the pi-web process env.
// Deliberately conservative whitelist: X11-client keys and VNC info only — no
// DBUS_SESSION_BUS_ADDRESS / XDG_RUNTIME_DIR / GTK_* (those point at the AT-SPI
// side bus and could break unrelated pi-web internals when set process-wide).

const PROC_ENV_DISPLAY_KEYS = [
  "DISPLAY", "XAUTHORITY", "GDK_BACKEND", "XDG_SESSION_TYPE", "WAYLAND_DISPLAY",
  "UI_ENV_VNC_PORT", "UI_ENV_VNC_WEB_PORT",
] as const;
// Audio keys are set-only: a missing value must not delete an inherited user setting.
const PROC_ENV_AUDIO_KEYS = ["PULSE_SERVER", "PIPEWIRE_RUNTIME_DIR"] as const;
const PROC_ENV_KEYS = [...PROC_ENV_DISPLAY_KEYS, ...PROC_ENV_AUDIO_KEYS] as const;

const procEnvOriginal = new Map<string, string | null>(); // null = key was absent before we touched it

function applyProcessEnvAudio(env: Record<string, string>): void {
  for (const k of PROC_ENV_AUDIO_KEYS) {
    if (!procEnvOriginal.has(k)) procEnvOriginal.set(k, process.env[k] ?? null);
    const v = env[k];
    if (typeof v === "string" && v !== "") process.env[k] = v;
    else {
      const prev = procEnvOriginal.get(k);
      if (prev === null || prev === undefined) delete process.env[k];
      else process.env[k] = prev;
    }
  }
}

function applyProcessEnvDisplay(env: Record<string, string>): void {
  for (const k of PROC_ENV_DISPLAY_KEYS) {
    if (!procEnvOriginal.has(k)) procEnvOriginal.set(k, process.env[k] ?? null);
    const v = env[k];
    if (typeof v === "string" && v !== "") process.env[k] = v;
    else delete process.env[k]; // e.g. WAYLAND_DISPLAY="" in the headless profile means "clear residue"
  }
  applyProcessEnvAudio(env);
}

function restoreProcessEnvDisplay(): void {
  for (const k of PROC_ENV_KEYS) {
    if (!procEnvOriginal.has(k)) continue;
    const prev = procEnvOriginal.get(k);
    if (prev === null) delete process.env[k];
    else process.env[k] = prev;
  }
  procEnvOriginal.clear();
}

/** Startup/feature-toggle hook: expose the user's PipeWire/Pulse socket to agent
 *  bash children even before the first resolve(). Safe to call repeatedly. */
export function hydrateProcessAudioEnv(): Record<string, string> {
  const audio = linuxAudioEnv();
  applyProcessEnvAudio(audio);
  return audio;
}

function sessionEnvSnapshotFile(): string { return cachePath("session-env.json"); }

/** Persist (or drop) the snapshot; signature-deduped, atomic tmp+rename, best effort. */
export function writeSessionEnvSnapshot(
  r: { ok: boolean; target?: UeTarget | null; mode?: UeMode; rationale?: string; env?: Record<string, string> },
): void {
  if (!configDir) return;
  const file = sessionEnvSnapshotFile();
  const usable = r.ok && (r.target === "headless" || r.target === "desktop") && r.env && Object.keys(r.env).length > 0;
  const sig = usable ? `${r.target}|${JSON.stringify(r.env)}` : "none";
  if (sig === lastSnapshotSig) return;
  try {
    if (!usable) {
      try { fs.unlinkSync(file); } catch { /* absent */ }
    } else {
      ensureDir(path.dirname(file), 0o755);
      const snap: SessionEnvSnapshot = {
        target: r.target as UeTarget,
        mode: r.mode || "prefer-headless",
        rationale: r.rationale || "",
        env: r.env as Record<string, string>,
        updatedAt: new Date().toISOString(),
      };
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(snap, null, 2));
      fs.renameSync(tmp, file);
    }
    lastSnapshotSig = sig;
  } catch { /* best effort — snapshot is an optimization, resolve() remains the source of truth */ }
}

export async function resolve(prefer?: UeTarget, refresh = false, locale?: string | null, opts: { displayNum?: number; apply?: boolean } = {}): Promise<Resolved> {
  // Per-display resolve: return that screen's environment only. It must never touch
  // process.env or the global session snapshot, otherwise one caller asking for :200
  // would silently move every other session.
  if (opts.displayNum !== undefined) {
    if (IS_WIN) {
      const mon = await winDisplay.winMonitorByIndex(cachePath(), opts.displayNum, true);
      if (!mon) {
        return {
          ok: false, mode: loadMode(), target: null, env: {}, exportLines: [], rationale: "monitor unavailable", warnings: [],
          error: `monitor ${opts.displayNum} not found`, hint: tr(locale, "srv.hint.headless-win"),
          probes: { desktop: localizeProbe(locale, await probeDesktop()), headless: localizeProbe(locale, await probeDisplay(opts.displayNum)) },
        };
      }
      const wenv = winDisplay.winMonitorEnv(mon);
      return {
        ok: true, mode: loadMode(), target: "headless", env: wenv,
        exportLines: Object.entries(wenv).map(([k, v]) => `$env:${k}='${v}'`),
        rationale: `monitor ${mon.id}`, warnings: mon.virtual ? [] : [tr(locale, "srv.warn.win-monitor-physical")],
        probes: { desktop: localizeProbe(locale, await probeDesktop()), headless: localizeProbe(locale, await probeDisplay(opts.displayNum)) },
      };
    }
    if (!multiDisplaySupported()) {
      return {
        ok: false, mode: loadMode(), target: null, env: {}, exportLines: [],
        rationale: "multi-display-unsupported", warnings: [],
        error: "multi-display-unsupported",
        // Inert probes: this branch runs before any probing (multi-display unsupported).
        probes: { desktop: { display: "", available: false, atspi: false }, headless: { display: "", available: false, atspi: false } },
      };
    }
    const requested = opts.displayNum;
    let p = await probeDisplay(requested);
    if (!p.available && featureEnabled("behavior.autostart-headless")) {
      await ensureHeadless({ num: requested });
      p = await probeDisplay(requested);
    }
    const desktop = (await probeAll(false)).desktop;
    const probes = { desktop, headless: p };
    const built = p.available ? buildEnv("headless", probes, locale, { displayNum: requested }) : { env: {}, warnings: [] };
    const warnings = [...built.warnings];
    if (!p.available) warnings.push(probeErrorText(locale, p));
    const env = built.env;
    return {
      ok: p.available,
      mode: loadMode(),
      target: p.available ? "headless" : null,
      env,
      exportLines: Object.entries(env).map(([k, v]) => v === "" ? `unset ${k}` : `export ${k}="${v}"`),
      rationale: p.available ? `display :${requested}` : "display unavailable",
      warnings: [...new Set(warnings)],
      error: p.available ? undefined : tr(locale, "srv.error.headless-unavailable"),
      hint: p.available ? undefined : tr(locale, "srv.hint.headless-linux"),
      probes: { desktop: localizeProbe(locale, desktop), headless: localizeProbe(locale, p) },
    };
  }
  const probes = await probeAll(refresh);
  const mode = loadMode();
  const warnings: string[] = [];
  let target: UeTarget | null = null;
  let error: string | undefined;
  let hint: string | undefined;
  let rationale = "";

  const needAutoHeadless = (): boolean => { // 虚拟屏缺失时是否尝试自动拉起
    return featureEnabled("behavior.autostart-headless");
  };
  // 无头层缺失时的指引（三平台各自表述）
  const headlessHint = (): string => IS_WIN
    ? tr(locale, "srv.hint.headless-win")
    : IS_MAC
      ? tr(locale, "srv.hint.headless-mac")
      : tr(locale, "srv.hint.headless-linux");
  const bothUnavailableHint = (): string => IS_MAC
    ? tr(locale, "srv.hint.both-mac")
    : tr(locale, "srv.hint.both-linux");

  // 决策：显式 prefer 是单次软覆盖（目标不够好→回退并 warning）；
  // mode 的 always-* 是硬约束（目标缺失→报错不回退）。
  if (prefer === "desktop") {
    target = probes.desktop.available ? "desktop" : (probes.headless.available ? "headless" : null);
    if (target === "desktop") rationale = tr(locale, "srv.rationale.caller-desktop-ok");
    else if (target === "headless") { warnings.push(tr(locale, "srv.warn.caller-desktop-fallback")); rationale = tr(locale, "srv.rationale.caller-desktop-fallback"); }
  } else if (prefer === "headless") {
    if (probes.headless.available) { target = "headless"; rationale = tr(locale, "srv.rationale.caller-headless-ok"); }
    else if (probes.desktop.available) { target = "desktop"; warnings.push(tr(locale, "srv.warn.caller-headless-fallback")); rationale = tr(locale, "srv.rationale.caller-headless-fallback"); }
    else if (needAutoHeadless() && (await ensureHeadless())) { target = "headless"; rationale = tr(locale, "srv.rationale.caller-headless-autostart"); }
    else { error = tr(locale, "srv.error.headless-unavailable"); hint = headlessHint(); rationale = tr(locale, "srv.rationale.caller-headless-unavailable"); }
  } else if (mode === "always-desktop") {
    if (probes.desktop.available) { target = "desktop"; rationale = tr(locale, "srv.rationale.always-desktop-ok"); }
    else { error = tr(locale, "srv.error.requires-desktop"); warnings.push(tr(locale, "srv.warn.desktop-unavailable", { error: probeErrorText(locale, probes.desktop) || tr(locale, "srv.warn.no-socket") })); rationale = tr(locale, "srv.rationale.always-desktop-unavailable"); }
  } else if (mode === "always-headless") {
    if (probes.headless.available) { target = "headless"; rationale = tr(locale, "srv.rationale.always-headless-ok"); }
    else if (needAutoHeadless() && (await ensureHeadless())) { target = "headless"; rationale = tr(locale, "srv.rationale.always-headless-autostart"); }
    else { error = tr(locale, "srv.error.requires-headless"); hint = headlessHint(); warnings.push(tr(locale, "srv.warn.headless-unavailable", { error: probeErrorText(locale, probes.headless) || tr(locale, "srv.warn.no-socket") })); rationale = tr(locale, "srv.rationale.always-headless-unavailable"); }
  } else if (mode === "prefer-desktop") {
    if (probes.desktop.available) { target = "desktop"; rationale = tr(locale, "srv.rationale.prefer-desktop-ok"); }
    else if (probes.headless.available) { target = "headless"; warnings.push(tr(locale, "srv.warn.desktop-fallback")); rationale = tr(locale, "srv.rationale.prefer-desktop-fallback"); }
    else { error = tr(locale, "srv.error.both-unavailable"); hint = bothUnavailableHint(); rationale = tr(locale, "srv.rationale.none"); }
  } else { // prefer-headless（默认）
    if (probes.headless.available) { target = "headless"; rationale = tr(locale, "srv.rationale.prefer-headless-ok"); }
    else if (probes.desktop.available) { target = "desktop"; warnings.push(tr(locale, "srv.warn.headless-fallback")); rationale = tr(locale, "srv.rationale.prefer-headless-fallback"); }
    else if (needAutoHeadless() && (await ensureHeadless())) { target = "headless"; rationale = tr(locale, "srv.rationale.prefer-headless-autostart"); }
    else { error = tr(locale, "srv.error.both-unavailable"); hint = bothUnavailableHint(); rationale = tr(locale, "srv.rationale.none"); }
  }

  if (!target) {
    if (!error) error = tr(locale, "srv.error.both-unavailable");
    warnings.push(tr(locale, "srv.warn.desktop-line", { error: probeErrorText(locale, probes.desktop) || tr(locale, "srv.warn.unavailable") }));
    warnings.push(tr(locale, "srv.warn.headless-line", { error: probeErrorText(locale, probes.headless) || tr(locale, "srv.warn.unavailable") }));
  } else {
    // 目标已选但带降级告警（如桌面无 Xauthority / 虚拟屏无 openbox）
    const chosen = target === "desktop" ? probes.desktop : probes.headless;
    if (chosen.error) warnings.push(probeErrorText(locale, chosen));
  }

  const { env, warnings: envWarnings } = target ? buildEnv(target, probes, locale) : { env: {}, warnings: [] };
  warnings.push(...envWarnings);
  const exportLines = Object.entries(env).map(([k, v]) => v === "" ? `unset ${k}` : `export ${k}="${v}"`);

  // Keep the session-env snapshot in sync with the arbiter decision (deduped inside),
  // and mirror the display keys into the pi-web process env so IN-PROCESS local pi
  // sessions (whose bash/MCP children inherit process.env at spawn time) land on the
  // chosen display too. External-CLI sessions go through agent-spawn-env's snapshot
  // read instead — same source, either side wins consistently.
  if (opts.apply !== false) {
    if (!error && target) applyProcessEnvDisplay(env);
    else {
      restoreProcessEnvDisplay();
      // Audio is independent of display resolution: keep the startup hydration even
      // when no display target is available (e.g. a transient probe failure).
      try { hydrateProcessAudioEnv(); } catch { /* best effort */ }
    }
    writeSessionEnvSnapshot({ ok: !error && !!target, target, mode, rationale, env });
  }

  return {
    ok: !error && !!target,
    mode, target, env, exportLines, rationale,
    warnings: [...new Set(warnings)], error: error || undefined, hint,
    probes: { desktop: localizeProbe(locale, probes.desktop), headless: localizeProbe(locale, probes.headless) },
  };
}

/** Joins names with the list separator that matches the locale. */
function joinList(locale: string | undefined | null, parts: string[]): string {
  return parts.join(String(locale ?? "").toLowerCase().startsWith("zh") ? "、" : ", ");
}

/** Localized copy of a probe result (the API hands this to the panel; errorCode is kept for tooling). */
export function localizeProbe<T extends ProbeInfo>(locale: string | undefined | null, info: T): T {
  return {
    ...info,
    error: probeErrorText(locale, info) || undefined,
    resolution: info.resolutionKey ? tr(locale, info.resolutionKey) : info.resolution,
  };
}

/** 最近一次 Windows 无头启动失败的原因（供 startHeadless 回传 needPassword 等结构化信息）。 */
let winHeadlessLastError: { error?: string; needPassword?: boolean } | null = null;

// ── Survivor launcher: virtual-display helpers that survive pi-web restarts ──
// spawn(..., { detached: true }) only leaves the process group — the child stays inside
// pi-web's systemd cgroup, so `systemctl restart pi-web` (KillMode=control-group)
// SIGTERMs every Xvfb/openbox/x11vnc/bridge helper with it. When a user manager bus is
// reachable we launch helpers as transient user units (`systemd-run --user`), each in
// its own cgroup outside pi-web's; otherwise fall back to a plain detached `sh -c`.
// Shell lines run in the FOREGROUND (exec …): liveness belongs to the detached sh
// (bare mode) or to systemd (unit mode), never to pi-web.

type SurvivorMode = "unit" | "bare";
let survivorMode: SurvivorMode | null = null;

/** Env for talking to this user's systemd manager (pi-web runs as a system service
 *  without these; explicit defaults keep it working from SSH sessions too). */
function userManagerEnv(): Record<string, string> {
  const uid = typeof process.getuid === "function" ? process.getuid() : 0;
  return {
    XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR || `/run/user/${uid}`,
    DBUS_SESSION_BUS_ADDRESS: process.env.DBUS_SESSION_BUS_ADDRESS || `unix:path=/run/user/${uid}/bus`,
  };
}

async function detectSurvivorMode(): Promise<SurvivorMode> {
  if (survivorMode) return survivorMode;
  survivorMode = "bare";
  try {
    if (!IS_UNIX || typeof process.getuid !== "function") return survivorMode;
    const busPath = userManagerEnv().DBUS_SESSION_BUS_ADDRESS.replace(/^unix:path=/, "");
    if (!fs.existsSync(busPath) || !(await resolveBin("systemd-run"))) return survivorMode;
    const ok = await new Promise<boolean>((res) => {
      const p = spawn("systemd-run", ["--user", `--unit=ui-env-probe-${Date.now().toString(36)}`, "--collect", "--", "true"],
        {
 windowsHide: true, detached: true, stdio: "ignore", env: { ...process.env, ...userManagerEnv() } });
      p.on("exit", (c) => res(c === 0));
      p.on("error", () => res(false));
      setTimeout(() => res(false), 6000).unref();
    });
    survivorMode = ok ? "unit" : "bare";
  } catch { /* keep bare */ }
  try { fs.appendFileSync(cachePath("logs", "ensure-headless.log"), `[${new Date().toISOString()}] survivor mode: ${survivorMode}\n`); } catch { /* ignore */ }
  return survivorMode;
}

/** systemd-run argument prefix for a transient user unit; null when unavailable (bare fallback).
 *  --collect drops the unit as soon as its main process exits; random suffix avoids clashes.
 *  `env` lands in the unit via --setenv (the unit's environment is independent of pi-web's). */
async function survivorUnitArgs(name: string, env: Record<string, string>): Promise<{ pre: string[]; unit: string; sd: string } | null> {
  if ((await detectSurvivorMode()) !== "unit") return null;
  const sd = await resolveBin("systemd-run");
  if (!sd) return null;
  const unit = `ui-env-${name}-${Math.random().toString(36).slice(2, 6)}`;
  const pre = ["--user", `--unit=${unit}`, "--collect", `--setenv=PATH=${process.env.PATH || "/usr/local/bin:/usr/bin:/bin"}`];
  for (const [k, v] of Object.entries(env)) pre.push(`--setenv=${k}=${v}`);
  pre.push(`--setenv=XDG_RUNTIME_DIR=${userManagerEnv().XDG_RUNTIME_DIR}`, "--");
  return { pre, unit, sd };
}

/** Run `shLine` (foreground!) in a restart-proof context. Bare fallback = plain detached sh. */
async function spawnSurvivor(name: string, shLine: string, env: Record<string, string> = {}): Promise<void> {
  try {
    const u = await survivorUnitArgs(name, env);
    if (u) {
      const c = spawn(u.sd, [...u.pre, "sh", "-c", shLine], {
 windowsHide: true, detached: true, stdio: "ignore", env: { ...process.env, ...userManagerEnv() } });
      c.on("error", () => { /* probe already validated the unit path */ });
      c.unref();
      return;
    }
  } catch { /* fall back */ }
  const c = spawn("sh", ["-c", shLine], {
 windowsHide: true, detached: true, stdio: "ignore", env: { ...process.env, ...env } });
  c.on("error", () => {});
  c.unref();
}

/** Argv variant (no shell) — for Xvfb, no quoting concerns. */
async function spawnSurvivorArgv(name: string, exe: string, args: string[], env: Record<string, string> = {}): Promise<void> {
  try {
    const u = await survivorUnitArgs(name, env);
    if (u) {
      const c = spawn(u.sd, [...u.pre, exe, ...args], {
 windowsHide: true, detached: true, stdio: "ignore", env: { ...process.env, ...userManagerEnv() } });
      c.on("error", () => {});
      c.unref();
      return;
    }
  } catch { /* fall back */ }
  const c = spawn(exe, args, {
 windowsHide: true, detached: true, stdio: ["ignore", "ignore", "ignore"], env: { ...process.env, ...env } });
  c.on("error", () => {});
  c.unref();
}

const shq = (s: string): string => `'` + String(s).replace(/'/g, `'\\''`) + `'`;

/** MainPID of a transient user unit (pid bookkeeping for VNC/RDP instances). */
async function unitMainPid(unit: string): Promise<number | null> {
  const r = await execFilePromise("systemctl", ["--user", "show", "--property=MainPID", "--value", unit], 5000, userManagerEnv());
  const n = Number(r.out.trim().split(/\s+/)[0]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/** Long-lived helper with a file log, returning its pid (spawnSurvivor + pid bookkeeping).
 *  Unit mode reads MainPID from systemd (short retry only covers the start race — a
 *  one-shot handshake, not a state poll); bare mode keeps the direct spawn + log fd. */
async function spawnSurvivorPid(name: string, exe: string, args: string[], env: Record<string, string> = {}, logFile?: string): Promise<number | null> {
  try {
    const u = await survivorUnitArgs(name, env);
    if (u) {
      const inner = `exec ${shq(exe)} ${args.map(shq).join(" ")}` + (logFile ? ` >> ${shq(logFile)} 2>&1` : "");
      const c = spawn(u.sd, [...u.pre, "sh", "-c", inner], {
 windowsHide: true, detached: true, stdio: "ignore", env: { ...process.env, ...userManagerEnv() } });
      c.on("error", () => {});
      c.unref();
      for (let i = 0; i < 3; i++) { await sleep(400); const pid = await unitMainPid(u.unit); if (pid) return pid; }
      return null;
    }
  } catch { /* fall back to bare */ }
  let stdio: any = "ignore";
  let logFd: number | undefined;
  if (logFile) {
    try { logFd = fs.openSync(logFile, "a"); stdio = ["ignore", logFd, logFd]; } catch { /* ignore */ }
  }
  const p = spawn(exe, args, {
 windowsHide: true, detached: true, stdio, env: { ...process.env, ...env } });
  p.on("error", () => { /* missing binary etc.: port re-probe decides */ });
  p.unref();
  return p.pid ?? null;
}

/** Per-display single-flight: two callers asking for :200 must not race two Xvfb spawns. */
const ensureLocks = new Map<number, Promise<boolean>>();

/** Bring up a virtual display (Windows: self-managed portable winvnc; macOS: screen-sharing VNC;
 *  Linux: the default display uses systemd units first, every other number goes straight to the
 *  survivor wrapper / bare spawn). True when ready. */
export async function ensureHeadless(opts: { num?: number; resolution?: string } = {}): Promise<boolean> {
  const num = opts.num ?? envDisplayNum();
  const running = ensureLocks.get(num);
  if (running) return running;
  const task = ensureHeadlessNum(num, opts.resolution).finally(() => ensureLocks.delete(num));
  ensureLocks.set(num, task);
  return task;
}

async function ensureHeadlessNum(num: number, resolution?: string): Promise<boolean> {
  try {
    if (IS_WIN) {
      // Ensure the requested monitor exists first: on Windows a "display" is a
      // monitor on the single interactive desktop, so there is nothing else to
      // start when it is already enumerated.
      const mon = await winDisplay.winMonitorByIndex(cachePath(), num, true);
      if (!mon) {
        // Only a missing screen needs a driver change; an existing physical
        // monitor is already a usable target (no UAC, no driver restart).
        const vr = await winDisplay.winEnsureVirtualMonitor(cachePath(), num, { resolution, elevate: false });
        winHeadlessLastError = vr.ok ? null : { error: vr.error, needPassword: false };
        if (!vr.ok) return false;
      }
      // A TightVNC *service* is the recommended server on Windows: it follows the console
      // session, so it can show the logon screen and the desktop. A portable winvnc can only
      // capture the session it was started in (a service context has no desktop at all), so it
      // is used only when no TightVNC install is present.
      const tv = await win.winTightVncState();
      if (tv.installed) {
        const r = await win.winTightVncService("start");
        winHeadlessLastError = r.ok ? null : { error: r.error };
        return r.ok;
      }
      const r = await win.winVncEnsure(configDir);
      winHeadlessLastError = r.ok ? null : { error: r.error, needPassword: r.needPassword };
      await sleep(500);
      return await win.winPortListening(5900);
    }
    if (IS_MAC) {
      return await mac.macEnsureHeadless();
    }
    const defaultNum = envDisplayNum();
    const logDir = cachePath("logs");
    ensureDir(logDir, 0o755);
    const logFile = path.join(logDir, "ensure-headless.log");
    // The installed systemd target owns the default display only. Pool displays are
    // independent transient units and must never touch it.
    if (num === defaultNum) {
      // 1) systemd user
      if (fs.existsSync(`${homeDir()}/.config/systemd/user/ui-env.target`)) {
        const r = await execFilePromise("systemctl", ["--user", "start", "ui-env.target"], 8000);
        if (!r.err) {
          await sleep(1200);
          return findSocket(num);
        }
      }
      // 2) system-level unit
      if (fs.existsSync("/etc/systemd/system/ui-env.target")) {
        const r = await execFilePromise("systemctl", ["start", "ui-env.target"], 8000);
        if (!r.err) {
          await sleep(1200);
          return findSocket(num);
        }
      }
    }
    // 3) 裸拉起（与 setup-linux.sh --bare 同构）
    // Clear a stale alias/file at X<num> first: findSocket() would otherwise skip
    // the Xvfb spawn and a later x11vnc could be pointed at the real desktop.
    if (clearSocketJunk(num)) {
      try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] removed stale entry at /tmp/.X11-unix/X${num}\n`); } catch { /* ignore */ }
    }
    // Stale socket recovery: a leftover socket with no Xvfb/Xvnc serving it (e.g. after a
    // pi-web restart killed the old cgroup) makes findSocket() true and would skip the
    // spawn forever — drop it so Xvfb can claim the number again.
    if (findSocket(num) && !(await hasVirtualXServer(num))) {
      try { fs.rmSync(`/tmp/.X11-unix/X${num}`, { force: true }); fs.appendFileSync(logFile, `[${new Date().toISOString()}] removed stale socket at /tmp/.X11-unix/X${num} (no Xvfb/Xvnc process)\n`); } catch { /* ignore */ }
    }
    const { authFile, busFile, runtimeDir } = headlessBase(num);
    ensureDir(path.dirname(authFile), 0o700); ensureDir(runtimeDir, 0o700);
    if (fs.existsSync(authFile)) fs.rmSync(authFile, { force: true });
    await execFilePromise("sh", ["-c", `export XAUTHORITY=${shq(authFile)}; xauth generate :${num} . trusted 2>/dev/null; xauth add :${num} . $(xxd -l 16 -p /dev/urandom) 2>/dev/null || xauth generate :${num} . trusted`], 4000);
    if (!findSocket(num)) {
      const xvfbBin = await resolveBin("Xvfb");
      if (xvfbBin) {
        await spawnSurvivorArgv(`xvfb-${num}`, xvfbBin,
          [`:${num}`, "-screen", "0", resolution || envStr("UI_ENV_RESOLUTION", "1920x1080x24"), "-nolisten", "tcp", "-auth", authFile], {});
      }
    }
    await sleep(800);
    // dbus + at-spi (idempotent: reruns are harmless) — dbus-daemon --nofork / at-spi-bus-launcher run
    // in the FOREGROUND, supervised by the survivor wrapper (unit mode = systemd MainPID; bare = the detached sh itself).
    await spawnSurvivor(`dbus-${num}`, `[ -S ${shq(busFile)} ] || exec dbus-daemon --session --nofork --address=unix:path=${shq(busFile)}`,
      { XDG_RUNTIME_DIR: runtimeDir });
    const atspiBin = await resolveBin("at-spi-bus-launcher");
    if (atspiBin) {
      await spawnSurvivor(`at-spi-${num}`, `exec ${shq(atspiBin)} --launch-immediately`,
        { DISPLAY: `:${num}`, XDG_RUNTIME_DIR: runtimeDir, DBUS_SESSION_BUS_ADDRESS: `unix:path=${busFile}` });
    }
    // WM（per-display check — a global pgrep would be fooled by a WM on another display and
    // wrongly skip ours; mirrors setup-linux.sh's per-display WM detection）。
    // Configured WM changed: a whitelisted WM other than the current one is on this display
    // → stop it and let the new one take over (takes effect on next start, not hot-switch).
    ensureOpenboxMenu(); // openbox root-menu fixup (only fills in when missing; openbox-only concern)
    const wmSel = resolveWm();
    const curWm = await wmOnDisplay(`:${num}`);
    // Only a whitelisted WM is ours to replace. A WM the user started by hand (i3, marco,
    // twm, …) stays: it is detected by displayHasWm() below, so no spawn happens either.
    const curIsWhitelisted = !!curWm && (WM_CHOICES as readonly string[]).includes(curWm.comm);
    if (curIsWhitelisted && curWm!.comm !== wmSel.wm) {
      try { process.kill(curWm!.pid, "SIGTERM"); } catch { /* already gone */ }
      try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] WM switch on :${num}: stopped ${curWm!.comm}, starting ${wmSel.wm}${wmSel.fallbackReason ? ` (${wmSel.fallbackReason})` : ""}\n`); } catch { /* ignore */ }
      await sleep(600);
    }
    if (!(await displayHasWm(`:${num}`, authFile))) {
      // Walk the candidate chain: skip WMs that are not installed and verify each spawn
      // actually took over the display (a WM can be on PATH and still die — marco does).
      const tried: string[] = [];
      for (const cand of wmCandidates(wmSel.wm)) {
        if (!(await resolveBin(cand))) { tried.push(`${cand}: not installed`); continue; }
        await spawnSurvivor(`wm-${num}-${cand}`, `exec ${shq(cand)}`,
          { DISPLAY: `:${num}`, XAUTHORITY: authFile, XDG_RUNTIME_DIR: runtimeDir, DBUS_SESSION_BUS_ADDRESS: `unix:path=${busFile}` });
        await sleep(1500);
        if (await displayHasWm(`:${num}`, authFile)) {
          if (cand !== wmSel.wm) {
            try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] WM adaptation on :${num}: ${wmSel.wm} unusable, using ${cand} (tried: ${tried.join("; ") || "none"})\n`); } catch { /* ignore */ }
          }
          break;
        }
        tried.push(`${cand}: did not take over`);
        // Clean up whatever half-started process the failed candidate left behind.
        const dead = await wmOnDisplay(`:${num}`);
        if (dead) { try { process.kill(dead.pid, "SIGKILL"); } catch { /* ignore */ } await sleep(400); }
      }
      if (tried.length === WM_CHOICES.length) {
        try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] WM start failed on :${num}: no usable window manager (tried: ${tried.join("; ")})\n`); } catch { /* ignore */ }
      }
    }
    // tint2 panel (starts with openbox; idempotent per display) — stopHeadless kills it, start brings it back
    if (!(await procOnDisplay("tint2", `:${num}`))) {
      if (await resolveBin("tint2")) {
        ensureTint2Config(); // launcher 确保含 终端/文件管理器（已存在只补缺，不覆盖用户定制）
        await spawnSurvivor(`tint2-${num}`, "exec tint2",
          { DISPLAY: `:${num}`, XAUTHORITY: authFile, XDG_RUNTIME_DIR: runtimeDir, DBUS_SESSION_BUS_ADDRESS: `unix:path=${busFile}` });
      }
    }
    // ARGB compositor: transparent Tauri caption needs one; GNOME provides its own,
    // while Xvfb+openbox needs picom/compton/xcompmgr. Idempotent per display.
    const compositorRunning = (await Promise.all(COMPOSITORS.map((c) => procOnDisplay(c, `:${num}`)))).some(Boolean);
    if (!compositorRunning) {
      for (const cand of COMPOSITORS) {
        if (!(await resolveBin(cand))) continue;
        const flags = cand === "xcompmgr" ? "" : "--backend xrender --no-vsync";
        await spawnSurvivor(`comp-${num}-${cand}`, `exec ${shq(cand)} ${flags}`.trim(),
          { DISPLAY: `:${num}`, XAUTHORITY: authFile, XDG_RUNTIME_DIR: runtimeDir, DBUS_SESSION_BUS_ADDRESS: `unix:path=${busFile}` });
        await sleep(600);
        if (await procOnDisplay(cand, `:${num}`)) {
          try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] compositor ${cand} started on :${num}\n`); } catch { /* ignore */ }
          break;
        }
      }
    }
    try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] ensureHeadless: bare start on :${num}\n`); } catch { /* ignore */ }
    await sleep(1000);
    return findSocket(num);
  } catch (e) {
    try { fs.appendFileSync(cachePath("logs", "ensure-headless.log"), `err: ${String((e as Error).message)}\n`); } catch { /* ignore */ }
    return false;
  }
}

/** 手动拉起无头虚拟屏（与 resolve 自动拉起同一条 ensureHeadless 链路；幂等，已在跑则直接返回就绪）。
 *  界面「启动虚拟屏」按钮 / API / agent 工具共用此入口。 */
export async function startHeadless(locale?: string | null, opts: { num?: number; label?: string; resolution?: string } = {}): Promise<{ ok: boolean; available: boolean; error?: string; hint?: string; needPassword?: boolean; num?: number }> {
  if (opts.num !== undefined && !displayCapabilities().monitorBinding) {
    return { ok: false, available: false, error: "multi-display-unsupported", num: opts.num };
  }
  // An explicit user action may show a UAC prompt for a MISSING screen;
  // automatic arbitration never does, and an existing screen needs none.
  if (IS_WIN && opts.num !== undefined && !(await winDisplay.winMonitorByIndex(cachePath(), opts.num))) {
    const vr = await winDisplay.winEnsureVirtualMonitor(cachePath(), opts.num, { resolution: opts.resolution, elevate: true });
    if (!vr.ok) return { ok: false, available: false, error: vr.error, num: opts.num, hint: vr.needsAdmin ? "needs administrator rights (UAC)" : undefined };
  }
  const ok = await ensureHeadless(opts.num !== undefined ? { num: opts.num, resolution: opts.resolution } : { resolution: opts.resolution });
  const p = opts.num !== undefined ? await probeDisplay(opts.num) : await probeHeadless();
  if (ok && p.available) {
    if (opts.num !== undefined) registerDisplay(opts.num, { ...(opts.label ? { label: opts.label } : {}), ...(opts.resolution ? { resolution: opts.resolution } : {}) });
    // Only the default display refreshes the global snapshot; a pool display must not move it.
    if (opts.num === undefined || opts.num === envDisplayNum()) {
      try { await resolve(undefined, true); } catch { /* ignore */ }
    }
  }
  const needPassword = !p.available && !!winHeadlessLastError?.needPassword;
  return {
    ok: ok && p.available,
    available: p.available,
    ...(opts.num !== undefined ? { num: opts.num } : {}),
    error: probeErrorText(locale, p) || winHeadlessLastError?.error,
    needPassword,
    hint: p.available ? undefined : (needPassword
      ? "需要 VNC 密码：请让用户提供一个 1~8 位密码，然后用 ui_env_headless start { password } 重试（或 POST /vnc-password 设置）"
      : IS_WIN
        ? tr(locale, "srv.start.fail-win")
        : IS_MAC
          ? tr(locale, "srv.start.fail-mac")
          : tr(locale, "srv.start.fail-linux")),
  };
}

/** 读取已设置的 VNC 密码（仅 Windows 自管 winvnc 用；返回非 null 表示已设置）。 */
export function vncPassword(configDirOverride?: string): string | null {
  return win.winVncPassword(configDirOverride || configDir);
}

/** 设置 VNC 密码（Windows 自管 winvnc 快捷方式）：等价于 resetVncPassword 的 Windows 自管路径。 */
export async function setVncPassword(pw: string): Promise<{ ok: boolean; password?: string; error?: string; needDep?: boolean }> {
  const r = await resetVncPassword(pw);
  return { ok: r.ok, password: r.password, error: r.error };
}

// ── VNC 密码重设（通用：自管 winvnc / 系统 VNC server） ─────────────────────

export interface ResetVncPasswordResult {
  ok: boolean;
  password?: string;
  applied?: string[];      // 实际写入了哪些目标（人可读）
  errors?: string[];       // 部分失败（其他目标可能已成功）
  restartRequired?: boolean;
  note?: string;
  error?: string;
}

/** 重设 VNC 密码 —— 统一入口（面板 🔑 / API / AI 工具）。
 *  Windows：自管便携 winvnc 写 ini 并重启；系统版 UltraVNC/TightVNC 写注册表（需管理员）。
 *  Linux：x11vnc 的 -rfbauth 密码文件 或 ~/.vnc/passwd（都走标准 vncpasswd 格式）。
 *  macOS：屏幕共享用系统账号密码，不支持（返回明确说明）。 */
export async function resetVncPassword(pw: string, opts: { id?: string; locale?: string | null } = {}): Promise<ResetVncPasswordResult> {
  const p = String(pw ?? "").trim().slice(0, 8);
  if (!p) return { ok: false, error: "密码不能为空" };
  if (IS_WIN) {
    const r = await win.winResetVncPassword(configDir, p, opts);
    return {
      ok: r.ok, password: p, applied: r.applied, errors: r.errors,
      restartRequired: r.restartRequired,
      note: r.restartRequired ? tr(opts.locale, "srv.pwd.registry-note") : undefined,
      error: r.ok ? undefined : r.error,
    };
  }
  if (IS_MAC) {
    return { ok: false, password: p, error: "macOS 屏幕共享用系统账号密码（不是 VNC 自己的密码），本扩展不能改：请到『系统设置 → 通用 → 共享 → 屏幕共享』修改该用户登录密码" };
  }
  const e = await linuxResetVncPassword(p, opts);
  return { ...e, password: p };
}

/** 写标准 VNC 密码文件（8 字节，vncpasswd 格式）：优先用系统自带工具，不在 JS 侧自实现 DES。 */
async function linuxWriteVncPasswdFile(pw: string, file: string): Promise<{ ok: boolean; how?: string; error?: string }> {
  const valid = () => { try { return fs.existsSync(file) && fs.statSync(file).size >= 8; } catch { return false; } };
  try { ensureDir(path.dirname(file), 0o700); } catch { /* ignore */ }
  try { fs.rmSync(file, { force: true }); } catch { /* ignore */ }
  // 1) x11vnc -storepasswd：最可靠（写的正是它自己读的格式）
  if (await resolveBin("x11vnc")) {
    await runCmd("x11vnc", ["-storepasswd", pw, file], 8000);
    if (valid()) { try { fs.chmodSync(file, 0o600); } catch { /* ignore */ } return { ok: true, how: "x11vnc -storepasswd" }; }
  }
  // 2) TigerVNC vncpasswd -f：从 stdin 读密码，二进制写 stdout
  if (await resolveBin("vncpasswd")) {
    const r = await runCmdBuf("vncpasswd", ["-f"], Buffer.from(pw + "\n"), 8000);
    if (r.ok && r.out.length === 8) { fs.writeFileSync(file, r.out, { mode: 0o600 }); return { ok: true, how: "vncpasswd -f" }; }
  }
  // 3) openssl：OpenSSL 3 需显式启用 legacy provider 才有 DES
  if (await resolveBin("openssl")) {
    const data = Buffer.alloc(8); Buffer.from(pw, "ascii").copy(data, 0, 0, Math.min(8, pw.length));
    const r = await runCmdBuf("openssl", ["enc", "-des-ecb", "-K", "17526B06234E5807", "-nopad", "-provider", "legacy", "-provider", "default"], data, 8000);
    if (r.ok && r.out.length === 8) { fs.writeFileSync(file, r.out, { mode: 0o600 }); return { ok: true, how: "openssl enc -des-ecb" }; }
  }
  return { ok: false, error: "本机缺少可用的密码生成工具（x11vnc -storepasswd / vncpasswd / openssl legacy），无法写标准 VNC 密码文件" };
}

/** 读进程完整命令行（sys 扫描里的 cmd 截断到 110 字符，取 -rfbauth 路径不够用）。 */
async function readProcCmdline(pid: number): Promise<string> {
  try { return (await fs.promises.readFile(`/proc/${pid}/cmdline`, "utf8")).split("\0").join(" ").trim(); } catch { return ""; }
}

async function linuxResetVncPassword(pw: string, opts: { id?: string; locale?: string | null }): Promise<ResetVncPasswordResult> {
  const list = await systemVncScan(opts.locale);
  let entry = opts.id ? list.find((e) => e.id === opts.id) : undefined;
  if (opts.id && !entry) return { ok: false, error: tr(opts.locale, "srv.pwd.entry-missing", { id: opts.id }) };
  if (!entry) entry = list.find((e) => e.passwordResettable) || list[0];
  if (!entry) return { ok: false, error: "本机未发现系统 VNC server" };
  if (!entry.passwordResettable) return { ok: false, error: entry.passwordNote || "该 VNC server 的密码不由本扩展管理" };

  let file = "";
  if (entry.kind === "x11vnc") {
    const cmdline = entry.pid ? await readProcCmdline(entry.pid) : "";
    file = (cmdline.match(/-rfbauth\s+(\S+)/) || [])[1] || "";
    if (!file) return { ok: false, error: entry.passwordNote || "该 x11vnc 未使用 -rfbauth 密码文件" };
  } else if (entry.kind === "vncserver") {
    file = path.join(homeDir(), ".vnc", "passwd");
  } else {
    return { ok: false, error: entry.passwordNote || tr(opts.locale, "srv.pwd.unsupported", { kind: entry.kind }) };
  }

  const w = await linuxWriteVncPasswdFile(pw, file);
  if (!w.ok) return { ok: false, error: w.error };
  return {
    ok: true, applied: [tr(opts.locale, "srv.pwd.applied-file", { file, how: w.how })], restartRequired: true,
    note: tr(opts.locale, "srv.pwd.file-note", { file, kind: entry.kind }),
  };
}

/** 进程的 DISPLAY 环境变量是否 == display（用 /proc/<pid>/environ，避免误杀真实桌面进程）。 */
async function procDisplayIs(pid: number, display: string): Promise<boolean> {
  try {
    const env = fs.readFileSync(`/proc/${pid}/environ`, "utf8");
    return env.split("\0").some((e) => e === `DISPLAY=${display}`);
  } catch { return false; }
}

/** Whether a process named `comm` is attached to this exact display (/proc environ scan).
 *  Per-display check: a global pgrep would be fooled by a WM running on another display
 *  (e.g. a leftover headless screen) and wrongly skip spawning ours / misreport status. */
async function procOnDisplay(comm: string, display: string): Promise<boolean> {
  try {
    for (const d of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        if (fs.readFileSync(`/proc/${d}/comm`, "utf8").trim() !== comm) continue;
        const env = fs.readFileSync(`/proc/${d}/environ`, "utf8");
        if (env.split("\0").some((e) => e === `DISPLAY=${display}`)) return true;
      } catch { /* gone or unreadable */ }
    }
  } catch { /* ignore */ }
  return false;
}

/** 实际运行中的本扩展虚拟屏号：resolve 号 + 扫描 /tmp/ui-env-<n>/ 特征目录（配置变更后旧号残留也能抓到）。 */
async function actualHeadlessNums(): Promise<Set<number>> {
  const set = new Set<number>();
  set.add(envDisplayNum());
  try {
    for (const d of fs.readdirSync("/tmp")) {
      const m = /^ui-env-(\d+)$/.exec(d);
      if (m && (fs.existsSync(`/tmp/${d}/bus`) || fs.existsSync(`/tmp/${d}/Xauthority`))) set.add(Number(m[1]));
    }
  } catch { /* ignore */ }
  return set;
}

/** 停止指定 display 号的虚拟屏进程（VNC + Xvfb + x11vnc + bridge + openbox + at-spi + dbus + tint2）。
 *  按 /proc/<pid>/environ 的 DISPLAY=:num 或强命令行特征精确匹配，绝不碰真实桌面。 */
async function stopHeadlessNums(nums: Set<number>, locale?: string | null): Promise<{ ok: boolean; available: boolean; stopped: string[]; note?: string }> {
  const stopped: string[] = [];

  // 1) VNC 实例（x11vnc + bridge）：虚拟屏停掉后它们失去意义
  for (const inst of vncInstances()) {
    if (nums.has(inst.displayNum)) {
      try { await vncStop(inst.id); stopped.push(`vnc:${inst.id}`); } catch { /* ignore */ }
    }
  }

  const out = await runCmd("ps", ["-eo", "pid,args"]).catch(() => "");
  const kill = async (pid: number, name: string) => {
    try { process.kill(pid, "SIGTERM"); stopped.push(name); } catch { /* 已退出 */ }
  };
  for (const line of out.split("\n").filter(Boolean)) {
    const m = line.match(/^\s*(\d+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]); const cmd = m[2];
    if (/^\s*(ps|grep|sh -c|timeout)/.test(cmd)) continue;
    for (const num of nums) {
      const display = `:${num}`;
      if (new RegExp(`Xvfb\\s+:${num}(\\s|$)`).test(cmd)) { await kill(pid, `Xvfb:${num}`); break; }
      if (/x11vnc/.test(cmd) && cmd.includes(`-display :${num}`)) { await kill(pid, `x11vnc:${num}`); break; }
      // ⚠ 不按「命令行含 vnc-bridge.mjs」全杀：vnc-bridge 命令行走不带 display/端口，
      //   含 sys 实例（桌面 VNC / QEMU 虚拟机等非本虚拟屏目标）的桥——只能按注册表 pid 精确杀
      //   （上面 step 1 的 vncStop(inst.id) 已做）。2026-09-15 教训：曾把用户正在看的
      //   QEMU 虚拟机视图桥一并杀掉。
      if (new RegExp(`^(${KNOWN_WMS.join("|")})(\\s|$)`).test(cmd) && await procDisplayIs(pid, display)) { await kill(pid, `${cmd.split(/\s+/)[0]}:${num}`); break; }
      if (/at-spi-bus-launcher/.test(cmd) && await procDisplayIs(pid, display)) { await kill(pid, `at-spi:${num}`); break; }
      if (/^tint2(\s|$)/.test(cmd) && await procDisplayIs(pid, display)) { await kill(pid, `tint2:${num}`); break; }
      if (/^(picom|compton|xcompmgr)(\s|$)/.test(cmd) && await procDisplayIs(pid, display)) { await kill(pid, `${cmd.split(/\s+/)[0]}:${num}`); break; }
      if (cmd.includes(`ui-env-${num}/bus`)) { await kill(pid, `dbus:${num}`); break; }
    }
  }

  await sleep(800);
  // Only the requested numbers count: other pool displays are not a failed stop.
  const stillRunning = [...nums].filter((n) => findSocket(n));
  return {
    ok: stillRunning.length === 0,
    available: stillRunning.length > 0,
    stopped,
    note: stillRunning.length
      ? tr(locale, "srv.stop.headless-partial", { list: joinList(locale, stillRunning.map((n) => `:${n}`)) })
      : tr(locale, "srv.stop.stopped", { list: stopped.length ? joinList(locale, stopped) : tr(locale, "srv.stop.none") }),
  };
}

/** 手动停止无头虚拟屏（Windows: 只停自管 winvnc；macOS: 无自管进程，屏幕共享是系统服务不启停；Linux: 按实际运行号）。 */
export async function stopHeadless(locale?: string | null): Promise<{ ok: boolean; available: boolean; stopped: string[]; note?: string }> {
  // Explicit stop must not leave the process env (or the snapshot file) pointing at
  // a dead display. The next resolve() (status / run / set-mode) rebuilds both if
  // some target is still usable.
  try { restoreProcessEnvDisplay(); } catch { /* ignore */ }
  try { writeSessionEnvSnapshot({ ok: false }); } catch { /* ignore */ }
  if (IS_MAC) {
    const stopped = await mac.macStopHeadless();
    // 顺带停 VNC 实例 bridge（mac 实例全是「桥接系统屏幕共享」型，停了 RFB 也没了）
    for (const inst of vncInstances()) {
      try { await vncStop(inst.id); } catch { /* ignore */ }
    }
    const still = await mac.macPortListening(5900);
    return { ok: true, available: still, stopped, note: still
      ? tr(locale, "srv.stop.mac-still")
      : tr(locale, "srv.stop.mac-stopped", { list: stopped.length ? joinList(locale, stopped) : "-" }) };
  }
  if (IS_WIN) {
    const stopped = await win.winStopHeadless(configDir);
    // Stop the bridges of self-managed servers only: a `sys` bridge points at a server that
    // outlives "headless" (a TightVNC service, a system VNC), so killing it here would just
    // break the user's viewing channel while the server keeps running.
    for (const inst of vncInstances()) {
      if (inst.sys) continue;
      try { await vncStop(inst.id); } catch { /* ignore */ }
    }
    const still = await win.winPortListening(5900);
    return { ok: !still, available: still, stopped, note: still
      ? tr(locale, "srv.stop.win-still")
      : tr(locale, "srv.stop.stopped", { list: stopped.length ? joinList(locale, stopped) : tr(locale, "srv.stop.none") }) };
  }
  return stopHeadlessNums(await actualHeadlessNums(), locale);
}

/** 虚拟屏 openbox 菜单修复：默认菜单「Terminal emulator」调 x-terminal-emulator，
 *  而系统 alternatives 常指向 gnome-terminal.wrapper——在无 GNOME 会话的 Xvfb 里
 *  DBus 激活失败（org.gnome.Terminal status 10）→ 终端打不开。
 *  写入用户级 ~/.config/openbox/menu.xml 把 Terminal 指向 Xvfb 可跑的模拟器
 *  （xfce4-terminal 优先，缺则 xterm）。已存在配置（用户自定义）不覆盖。 */
function ensureOpenboxMenu() {
  try {
    const cfgDir = path.join(homeDir(), ".config", "openbox");
    const menuFile = path.join(cfgDir, "menu.xml");
    if (fs.existsSync(menuFile)) return;
    const term = ["xfce4-terminal", "xterm"].find((t) => fs.existsSync(`/usr/bin/${t}`) || fs.existsSync(`/usr/local/bin/${t}`)) || "xterm";
    ensureDir(cfgDir, 0o755);
    // 精简菜单：终端/浏览器/文件管理器/用户应用文件夹/应用列表。刻意不含 openbox 的
    // Restart/Exit/Reconfigure/ObConf 控制项——VNC 里误点 Exit 会直接杀掉 WM。
    const obamenu = fs.existsSync("/usr/bin/obamenu")
      ? `  <menu id="applications-menu" label="Applications" execute="/usr/bin/obamenu"/>\n`
      : "";
    const fm = fs.existsSync("/usr/bin/thunar") ? "thunar" : (fs.existsSync("/usr/bin/nautilus") ? "nautilus" : "xdg-open");
    fs.writeFileSync(menuFile, `<?xml version="1.0" encoding="UTF-8"?>
<openbox_menu xmlns="http://openbox.org/3.5/menu">
  <menu id="root-menu" label="Openbox 3">
    <item label="Terminal emulator">
      <action name="Execute"><execute>${term}</execute></action>
    </item>
    <item label="Web browser">
      <action name="Execute"><execute>x-www-browser</execute></action>
    </item>
    <item label="File Manager">
      <action name="Execute"><execute>${fm}</execute></action>
    </item>
    <item label="User Applications">
      <action name="Execute"><execute>${fm} ${homeDir()}/.local/share/applications</execute></action>
    </item>
${obamenu}</menu>
</openbox_menu>
`);
  } catch { /* 写失败不影响虚拟屏拉起 */ }
}

/** tint2 面板配置：tint2rc 不存在时写一份带 终端/文件管理器/浏览器 启动器的配置；
 *  已存在但 launcher 缺 终端/文件管理器 时追加（保留用户已有项，不覆盖定制）。 */
function ensureTint2Config() {
  try {
    const cfgDir = path.join(homeDir(), ".config", "tint2");
    const cfg = path.join(cfgDir, "tint2rc");
    ensureDir(cfgDir, 0o755);
    const launcherItems = [
      "launcher_item_app = xfce4-terminal.desktop",
      "launcher_item_app = thunar.desktop",
    ];
    if (!fs.existsSync(cfg)) {
      const browsers = fs.existsSync("/usr/share/applications/firefox.desktop")
        ? ["launcher_item_app = firefox.desktop"]
        : (fs.existsSync("/usr/share/applications/google-chrome.desktop") ? ["launcher_item_app = google-chrome.desktop"] : []);
      fs.writeFileSync(cfg, `# tint2 - aiti-ui-env 虚拟屏面板（自动生成；可自行定制，已存在不再覆盖）
#---- Panel ----
panel_items = LTSC
panel_size = 100% 26
panel_position = bottom center horizontal
panel_margin = 0 0
panel_padding = 2 2 2
panel_background_id = 1
panel_layer = bottom
panel_monitor = all
panel_shrink = 0
autohide = 0
#---- Launcher ----
launcher_icon_size = 22
${launcherItems.join("\n")}
${browsers.join("\n")}
#---- Taskbar ----
taskbar_mode = multi_desktop
taskbar_hide_if_empty = 0
taskbar_padding = 2 2 4
taskbar_name = 1
taskbar_icon_size = 20
#---- Systray ----
systray_padding = 0 4 2
systray_icon_size = 20
#---- Clock ----
time1_format = %H:%M
time1_font = sans 9
clock_padding = 3 2
#---- Background 1 ----
rounded = 2
border_width = 0
border_color = #000000 0
background_color = #22222e 85
`);
      return;
    }
    // 已存在：launcher 缺 终端/文件管理器 则追加（保留已有项）
    let s = fs.readFileSync(cfg, "utf8");
    const missing = launcherItems.filter((l) => !s.includes("= " + l.split("= ")[1]));
    if (!missing.length) return;
    const lines = s.split("\n");
    const idx = lines.findIndex((l) => l.startsWith("launcher_item_app"));
    if (idx === -1) {
      const pi = lines.findIndex((l) => l.startsWith("panel_items"));
      lines.splice(pi + 1, 0, ...missing);
    } else {
      lines.splice(idx, 0, ...missing);
    }
    fs.writeFileSync(cfg, lines.join("\n"));
  } catch { /* 配置写失败不影响面板拉起 */ }
}

function sleep(ms: number): Promise<void> { return new Promise((r) => setTimeout(r, ms)); }

function execFilePromise(cmd: string, args: string[], timeoutMs: number, env?: Record<string, string>): Promise<{ err: Error | null; out: string }> {
  return new Promise((resolve) => {
    execFile(cmd, args, {
 windowsHide: true, timeout: timeoutMs, encoding: "utf8", ...(env ? { env: { ...process.env, ...env } } : {}) }, (err, stdout) => resolve({ err, out: String(stdout) }));
  });
}

// ─────────────────────────── 运行（detached） ───────────────────────────

let runSeq = 0;

export async function run(cmd: string, opts: { prefer?: UeTarget; env?: Record<string, string>; locale?: string | null; display?: number } = {}): Promise<RunResult> {
  const resolved = await resolve(opts.prefer, true, opts.locale, opts.display !== undefined ? { displayNum: opts.display, apply: false } : {});
  if (!resolved.ok || !resolved.target) {
    return { ok: false, error: resolved.error || tr(opts.locale, "srv.error.resolve-failed"), hint: resolved.hint };
  }
  const env = { ...process.env, ...resolved.env, ...(opts.env || {}) };
  const logDir = cachePath("logs");
  ensureDir(logDir, 0o755);
  const logFile = path.join(logDir, `run-${new Date().toISOString().replace(/[:.]/g, "-")}-${++runSeq}.log`);
  const out = fs.openSync(logFile, "a");
  try {
    const [shell, shellArgs] = IS_WIN
      ? ["cmd.exe", ["/d", "/s", "/c", cmd]]
      : ["/bin/sh", ["-c", cmd]];
    const child = spawn(shell, shellArgs, {
      env, detached: true, stdio: ["ignore", out, out], cwd: process.cwd() || homeDir(),
      windowsHide: IS_WIN, // 隐藏 cmd 控制台窗；GUI 子进程窗口不受影响
    } as any);
    child.unref();
    // Windows: there is no per-process display selection, so "run on monitor N"
    // means placing the windows of the spawned process tree afterwards. The GUI
    // may take a moment to create its window: a few bounded retries, no loop.
    if (IS_WIN && opts.display !== undefined) {
      const mon = await winDisplay.winMonitorByIndex(cachePath(), opts.display, true);
      if (mon) {
        for (let i = 0; i < 3; i++) {
          await sleep(300);
          const placed = await winDisplay.winPlaceWindow(cachePath(), [child.pid], mon.rect);
          if (placed.moved > 0) break;
        }
      }
    }
    const warnings = resolved.warnings.length ? resolved.warnings : undefined;
    return { ok: true, pid: child.pid, cmd, target: resolved.target, env, logFile, warnings };
  } finally {
    fs.closeSync(out); // spawn 同步抛异常（参数非法等）也释放 fd
  }
}

// ─────────────────────────── VNC ───────────────────────────

export interface VncState {
  displayNum: number;
  vncPort: number;
  webPort: number;
  tcpRunning: boolean;
  webRunning: boolean;
  webUrl: string;
  noVncDir: string | null;
  command: string;
}

/** VNC 会话票据（无状态签名 ts.hmac(token, ts)，30 分钟）——经 Set-Cookie 下发（HttpOnly），
 *  URL 无任何凭据；middleware 与 vnc-bridge 用同一 secret 双层校验（签名算法见下/桥）。 */
export const VNC_SESSION_TTL_MS = 30 * 60 * 1000;

export function makeVncSession(): string {
  const ts = Date.now().toString(36);
  const sig = createHmac("sha256", vncToken()).update("vnc-session:" + ts).digest("hex");
  return `${ts}.${sig}`;
}

export function validVncSession(sess: string | null): boolean {
  const tok = vncToken();
  if (tok === "") return true; // 关闭校验
  if (!sess) return false;
  const i = sess.lastIndexOf(".");
  if (i <= 0) return false;
  const ts = sess.slice(0, i), sig = sess.slice(i + 1);
  if (!/^[a-z0-9]+$/.test(ts)) return false;
  const age = Date.now() - parseInt(ts, 36);
  if (!Number.isFinite(age) || age < -5000 || age > VNC_SESSION_TTL_MS) return false;
  const expect = createHmac("sha256", tok).update("vnc-session:" + ts).digest("hex");
  if (sig.length !== expect.length) return false;
  return timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expect, "hex"));
}

/** VNC 访问令牌（capability secret，非用户体系）：env UI_ENV_VNC_TOKEN 优先，
 *  否则 configDir/vnc-token 持久化自动生成；空串 = 关闭校验（仅限可信内网）。 */
export function vncToken(): string {
  const envT = process.env.UI_ENV_VNC_TOKEN;
  if (envT !== undefined && envT !== null) return envT;
  const file = path.join(configDir, "vnc-token");
  try {
    if (fs.existsSync(file)) return fs.readFileSync(file, "utf8").trim();
    const t = randomBytes(16).toString("hex");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(file, t, { mode: 0o600 });
    return t;
  } catch {
    return "";
  }
}

export function validVncToken(t: string | null): boolean {
  const tok = vncToken();
  if (tok === "") return true; // 关闭校验
  return !!t && t === tok;
}

/** 无头虚拟屏的 VNC web 端口（内部 loopback 专用；对外访问走 middleware 代理） */
export function vncWebPort(): number { return envNumber("UI_ENV_VNC_WEB_PORT", 6080); }

// ── 系统 VNC 探测：接入/查看/管理系统里已有的 VNC server（x11vnc/vncserver，含真实桌面） ──

export interface SysVncEntry {
  id: string;        // "sys-<pid>" 或 "port-<p>"
  kind: string;      // x11vnc | vncserver | unknown
  display: string;   // :N
  port: number;      // RFB 端口
  pid?: number;
  ours: boolean;     // 本扩展自管（自动排除，不列入）
  stoppable: boolean;// 是否由本用户控制（可停止）
  /** Whether the port really listens; pushVerified() fills it after the scan (unset = not checked). */
  listening?: boolean; // whether the port is really listening (a -loop parent may be alive with no listener → unreachable)
  cmd?: string;
  passwordResettable?: boolean; // 本扩展能否重设该 VNC server 密码（不能时看 passwordNote）
  passwordNote?: string;        // 不能重设的原因 / 重设后的生效条件
}

/** 探测系统 VNC server：Linux= x11vnc/Xvnc 进程 + 5900-5910；macOS= screensharingd/ARDAgent + 5900-5910；
 *  Windows= winvnc/tvnserver 进程 + 5900。本扩展自启的进程自动排除。 */
/** RFB 常用端口段（5900-5999）的实际监听 pid：ss -tlnp 解析成 端口→pid[]。
 *  系统 VNC 探测用：x11vnc 无 -rfbport 时取「5900 起第一个空闲端口」，不能按 5900+displayNum 瞎猜。 */
async function rfbPortsToPids(): Promise<Map<number, number[]>> {
  const map = new Map<number, number[]>();
  const out = await runCmd("ss", ["-tlnp"]).catch(() => "");
  for (const line of out.split("\n")) {
    const pm = line.match(/:(\d+)\s/);
    if (!pm) continue;
    const port = Number(pm[1]);
    if (port < 5900 || port > 5999) continue;
    for (const m of line.matchAll(/pid=(\d+)/g)) {
      const list = map.get(port) || [];
      list.push(Number(m[1]));
      map.set(port, list);
    }
  }
  return map;
}

export async function systemVncScan(locale?: string | null): Promise<SysVncEntry[]> {
  if (IS_WIN) return win.winSystemVncScan(configDir, locale);
  if (IS_MAC) return mac.macSystemVncScan(locale);
  const out = await runCmd("ps", ["-eo", "pid,user,args"]).catch(() => "");
  const list: SysVncEntry[] = [];
  const seenPorts = new Set<number>();
  const portPids = await rfbPortsToPids(); // pid → 实际监听端口（x11vnc 无 -rfbport 时不能按 5900+displayNum 瞎猜）
  const portOfPid = (pid: number): number | null => {
    for (const [port, pids] of portPids) if (pids.includes(pid)) return port;
    return null;
  };
  const push = (e: SysVncEntry) => {
    if (e.ours) return; // 本扩展自管的排除
    if (seenPorts.has(e.port)) return;
    seenPorts.add(e.port);
    list.push(e);
  };
  const pushVerified = async (e: SysVncEntry) => {
    e.listening = e.port > 0 && (await portListening(e.port)); // -loop 父进程等：进程在但端口可能没监听 → 不可连
    push(e);
  };
  for (const line of out.split("\n").filter(Boolean)) {
    const m = line.match(/^\s*(\d+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]); const user = m[2]; const cmd = m[3].trim();
    const prog = (cmd.split(/\s+/)[0] || "").split("/").pop(); // 程序名（排除 bash -c 包装误报）
    if (prog === "bash" || prog === "sh" || prog === "ps" || prog === "grep") continue;
    const ours = cmd.includes("/tmp/ui-env-");
    if (prog === "x11vnc") {
      const display = (cmd.match(/-display\s+(:\d+)/) || [])[1] || ":?";
      const rfb = (cmd.match(/-rfbport\s+(\d+)/) || [])[1];
      // 无 -rfbport 时 x11vnc 取「5900 起第一个空闲端口」——以 ss 实际监听 pid 为准；
      // 猜 5900+displayNum 会把别的进程（如 QEMU 虚拟机 VNC）的端口误认成它的（2026-09-15 修）。
      const actual = portOfPid(pid);
      // -loop 监督父进程自己不监听（监听的是它 spawn 的子进程）——跳过，只报真正监听的那一个
      if (!rfb && actual == null && /(^|\s)-loop(\s|$)/.test(cmd)) continue;
      const port = rfb ? Number(rfb) : (actual ?? (display !== ":?" ? 5900 + Number(display.slice(1) || 0) : 0));
      const rfbauth = (cmd.match(/-rfbauth\s+(\S+)/) || [])[1] || "";
      await pushVerified({
        id: "sys-" + pid, kind: "x11vnc", display, port, pid, ours, stoppable: user === process.env.USER, cmd: cmd.slice(0, 110),
        passwordResettable: !!rfbauth,
        passwordNote: rfbauth
          ? tr(locale, "srv.pwd.note-rfbauth", { file: rfbauth })
          : (/(^|\s)-passwd(\s|$)/.test(cmd)
            ? "该 x11vnc 用 -passwd 明文参数启动，改密码需改启动命令后重启"
            : "该 x11vnc 未使用密码文件（无 -rfbauth），无密码可重设；如需密码请以其启动配置为准"),
      });
      continue;
    }
    if (prog && (prog.startsWith("Xvnc") || prog.startsWith("Xtightvnc") || prog.startsWith("Xtigervnc")) && /:\d+/.test(cmd)) {
      const display = (cmd.match(/(?:\s)(:\d+)/) || [])[1] || ":?";
      const dnum = Number(String(display).slice(1) || 0);
      await pushVerified({ id: "sys-" + pid, kind: "vncserver", display, port: portOfPid(pid) ?? 5900 + dnum, pid, ours: false, stoppable: user === process.env.USER, cmd: cmd.slice(0, 110),
        passwordResettable: user === process.env.USER,
        passwordNote: user === process.env.USER
          ? "写 ~/.vnc/passwd（标准 vncpasswd 格式）；重启该 vncserver 会话后生效"
          : tr(locale, "srv.pwd.note-vncserver-other", { user }) });
    }
  }
  // 监听 5900-5910 的未识别 VNC（进程没匹配到）
  for (let p = 5900; p <= 5910; p++) {
    if (await portListening(p) && !seenPorts.has(p)) {
      await pushVerified({ id: "port-" + p, kind: "unknown", display: `:${p - 5900}`, port: p, ours: false, stoppable: false,
        passwordResettable: false, passwordNote: "未识别到已知 VNC server 进程（可能是其它实现），密码请在其自身配置里改" });
    }
  }
  return list;
}

// ── VNC 多实例管理：每次启动随机端口，注册表持久化（跨 reload 恢复，pid 可追踪） ──

export interface VncInstance {
  id: string;            // "default"（首实例）或 "v<ts>"（附加实例）或 "sys-<ts>"（系统 VNC 实例）
  token?: string;        // 真随机 opaque 实例令牌：URL 路径段，代表该实例/端口（不落目标地址）；定期轮换
  prevToken?: string;    // 轮换前的令牌（宽限期内仍可路由，旧 URL 不立即失效）
  displayNum: number;    // 服务哪个虚拟屏（x11vnc -display :N）；sys 实例为 0（无关联虚拟屏）
  rfbPort: number;       // x11vnc RFB 端口（随机）；sys 实例 = 系统 VNC 的目标端口
  webPort: number;       // vnc-bridge 端口（随机，避免与其他服务冲突）
  x11vncPid?: number;
  bridgePid?: number;    // node vnc-bridge（自写，零依赖）
  createdAt: string;
  sys?: { host: string; port: number; label: string }; // 系统 VNC（非本扩展自启）：bridge 直连 host:port（本机=127.0.0.1）
}

function instancesFile(): string { return cachePath("vnc-instances.json"); }

function loadInstances(): Record<string, VncInstance> {
  try { return JSON.parse(fs.readFileSync(instancesFile(), "utf8")).instances || {}; } catch { return {}; }
}
function saveInstances(ins: Record<string, VncInstance>): void {
  try { fs.mkdirSync(configDir, { recursive: true }); fs.writeFileSync(instancesFile(), JSON.stringify({ instances: ins }, null, 2)); } catch { /* 写失败不致命 */ }
}

/** pid 是否存活（SIGTERM 未决） */
function pidAlive(pid: number | undefined): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// 并发 start 竞态锁：两个请求同时建 default → 后写覆盖、前者孤儿。
let vncCreateLock: Promise<unknown> | null = null;

/** systemd 服务模式（install-service.sh 固定 5900/6080 + node vnc-bridge）合成只读条目：
 *  注册表为空（服务模式）时，status/middleware 仍能看到并路由 legacy 端口。 */
function legacyVnc(): VncInstance {
  return { id: "systemd", displayNum: envDisplayNum(), rfbPort: envNumber("UI_ENV_VNC_PORT", 5900), webPort: vncWebPort(), createdAt: "" };
}
async function legacyVncRunning(): Promise<boolean> {
  const [tcp, web] = await Promise.all([portListening(envNumber("UI_ENV_VNC_PORT", 5900)), portListening(vncWebPort())]);
  return tcp || web;
}

/** 随机空闲端口（避免与其他服务冲突；顺序扫描兜底） */
export async function pickFreePort(min: number, max: number): Promise<number> {
  for (let i = 0; i < 12; i++) {
    const p = min + Math.floor(Math.random() * (max - min));
    if (!(await portListening(p))) return p;
  }
  for (let p = min; p < max; p++) if (!(await portListening(p))) return p;
  throw new Error(`端口范围 ${min}-${max} 无空闲`);
}

// ── 实例令牌（真随机 opaque，URL 路径段代表实例/端口；不落目标地址）──

/** 已用令牌集合（含两类型全部实例的 token + prevToken，避免跨类型碰撞） */
function usedInstanceTokens(): Set<string> {
  const used = new Set<string>();
  for (const i of [...Object.values(loadInstances()), ...Object.values(loadRdpInstances())]) {
    if (i.token) used.add(i.token);
    if (i.prevToken) used.add(i.prevToken as string);
  }
  return used;
}

/** 生成真随机实例令牌（24B → 32 字符 base64url ≈ 192bit 熵；碰撞检查兜底，超限则带时间戳后缀） */
export function genInstanceToken(): string {
  const used = usedInstanceTokens();
  for (let i = 0; i < 64; i++) {
    const t = randomBytes(24).toString("base64url");
    if (!used.has(t)) return t;
  }
  return randomBytes(24).toString("base64url") + "." + Date.now().toString(36);
}

/** 兼容迁移：存量实例无 token → 补发（幂等，只写有变更时保存） */
export function ensureInstanceTokens(kind: "vnc" | "rdp"): void {
  // Both registries share the token fields this function touches; the kind picks one storage.
  type Inst = Record<string, VncInstance & RdpInstance>;
  const load = (kind === "vnc" ? loadInstances : loadRdpInstances) as () => Inst;
  const save = (kind === "vnc" ? saveInstances : saveRdpInstances) as (ins: Inst) => void;
  const ins = load();
  const used = usedInstanceTokens();
  let changed = false;
  for (const i of Object.values(ins)) {
    if (!i.token) { i.token = genInstanceToken(); used.add(i.token); changed = true; }
  }
  if (changed) save(ins);
}

/** 按令牌查实例（token 或 prevToken；路由用，免探活） */
export function vncInstanceByToken(token: string): VncInstance | null {
  const t = String(token || "");
  if (!t) return null;
  ensureInstanceTokens("vnc");
  for (const i of Object.values(loadInstances())) {
    if (i.token === t || i.prevToken === t) return i;
  }
  return null;
}
export function rdpInstanceByToken(token: string): RdpInstance | null {
  const t = String(token || "");
  if (!t) return null;
  ensureInstanceTokens("rdp");
  for (const i of Object.values(loadRdpInstances())) {
    if (i.token === t || i.prevToken === t) return i;
  }
  return null;
}

/** 轮换某类型全部实例令牌（真随机、防碰撞）；旧令牌移入 prevToken 宽限（≤1 个轮换周期仍可路由）。 */
export function rotateInstanceTokens(kind: "vnc" | "rdp"): number {
  type Inst = Record<string, VncInstance & RdpInstance>;
  const load = (kind === "vnc" ? loadInstances : loadRdpInstances) as () => Inst;
  const save = (kind === "vnc" ? saveInstances : saveRdpInstances) as (ins: Inst) => void;
  ensureInstanceTokens(kind);
  const ins = load();
  const used = usedInstanceTokens();
  let n = 0;
  for (const i of Object.values(ins)) {
    if (!i.token) continue;
    const nt = genInstanceToken();
    used.add(nt);
    i.prevToken = i.token;
    i.token = nt;
    n++;
  }
  if (n) save(ins);
  return n;
}

export function vncInstance(id: string): VncInstance | null {
  return loadInstances()[id] || null;
}

/** 同步查表（middleware 用——不在请求链路里 spawn ss 探测，避免挂起/性能问题）；
 *  legacy（systemd 服务模式）兼容由 middleware 层用 fetch 探活。 */
export function vncInstanceSync(id: string): VncInstance | null {
  ensureInstanceTokens("vnc");
  return loadInstances()[id] || null;
}

export function vncInstances(): VncInstance[] {
  ensureInstanceTokens("vnc");
  return Object.values(loadInstances());
}

function defaultInstanceId(): string {
  const ins = loadInstances();
  if (ins["default"]) return "default";
  const first = Object.keys(ins)[0];
  return first || "default";
}

async function safeSpawnBin(bin: string, args: string[], envExtra: Record<string, string> = {}): Promise<number | null> {
  const exe = IS_UNIX
    ? await resolveBin(bin)
    : (bin === "node" ? process.execPath : await resolveBin(bin)); // Windows: node 用当前运行时进程
  if (!exe) return null;
  try {
    // child logs → configDir/logs (cross-platform; diagnosing WS drops; unit mode redirects via survivor,
    // bare mode writes the fd directly)
    let logFile: string | undefined;
    try {
      const fsMod = await import("node:fs");
      const logDir = configDir ? cachePath("logs") : ".";
      try { fsMod.mkdirSync(logDir, { recursive: true }); } catch { /* ignore */ }
      logFile = path.join(logDir, `bridge-${bin}-${envExtra.UI_ENV_RDP_WEB_PORT ?? envExtra.UI_ENV_VNC_WEB_PORT ?? Date.now()}.log`);
    } catch { /* fall back to ignore */ }
    return await spawnSurvivorPid(bin === "node" ? "bridge" : bin, exe, args, envExtra, logFile);
  } catch { return null; }
}

/** 创建/启动 VNC 实例：随机 RFB + Web 端口；x11vnc（若 display 有 X）+ vnc-bridge。
 *  id 缺省 = 首实例 "default"；已存在且真活着（bridge pid 存活 + web 端口在跑）→ 复用（幂等）。
 *  并发 start 用进程内锁串行（防双建覆盖/孤儿）。 */
export async function vncCreate(id: string | undefined, displayNum = envDisplayNum(), opts: { sysPort?: number; sysHost?: string; sysLabel?: string } = {}): Promise<VncInstance> {
  while (vncCreateLock) { try { await vncCreateLock; } catch { /* 忽略锁内错误 */ } }
  let release!: () => void;
  vncCreateLock = new Promise<void>((r) => { release = r as () => void; });
  try {
    // macOS：无自管 VNC server —— 非 sys 实例自动转「桥接系统屏幕共享」（127.0.0.1:5900，
    // UI_ENV_VNC_PORT 可覆盖）；RFB 认证 = mac 账号密码（noVNC 凭据层输入，见 docs/aiti-ui-env-macos-support-plan.md）。
    if (IS_MAC && !opts.sysPort) {
      opts.sysPort = envNumber("UI_ENV_VNC_PORT", 5900);
      opts.sysHost = "127.0.0.1";
      opts.sysLabel = "screensharing";
    }
    const isSys = !!opts.sysPort;
    const sysHost = isSys ? (opts.sysHost && opts.sysHost.trim() ? opts.sysHost.trim() : "127.0.0.1") : "127.0.0.1";
    const ins = loadInstances();
    // One live instance per display: a second "start" for the same screen reuses it
    // instead of leaking another bridge/x11vnc pair.
    if (!isSys) {
      let dup: VncInstance | undefined;
      for (const i of Object.values(ins)) {
        if (!i.sys && i.displayNum === displayNum && pidAlive(i.bridgePid) && (await portListening(i.webPort))) { dup = i; break; }
      }
      if (dup) return dup;
    }
    const preferredId = displayNum === envDisplayNum() ? "default" : "d" + displayNum;
    const instId = id || (ins[preferredId] ? "v" + Date.now().toString(36) : preferredId);
    // 防重复：同一外部/系统 VNC 目标（host:port）已有一个活桥 → 复用，别再加一个新实例
    if (isSys && opts.sysPort) {
      // find() callback can't be async (await in non-async arrow = ParseError,
      // and find() treats a returned Promise as truthy). Use a for-loop so
      // await portListening resolves correctly before deciding to reuse.
      let dup: VncInstance | undefined;
      for (const i of Object.values(ins)) {
        if (i.sys && i.sys.host === sysHost && i.sys.port === opts.sysPort &&
          pidAlive(i.bridgePid) && (await portListening(i.webPort))) {
          dup = i;
          break;
        }
      }
      if (dup) return dup;
    }
    const existing = ins[instId];
    // 复用条件从严：bridge pid 存活 + web 端口在跑（端口被别的服务占时不能误复用）。
    // 僵尸防护：实例存在且 web 正常，但虚拟屏可用而其 x11vnc 缺失/RFB 断（早期版本在虚拟屏
    // 未启动时创建的实例只有 bridge 没有 x11vnc）→ 强制重建，否则 noVNC 连不上 RFB 桌面白屏。
    if (existing && pidAlive(existing.bridgePid) && (await portListening(existing.webPort))) {
      if (isSys) return existing; // 系统 VNC 实例：bridge 活着即可复用
      const x11Ok = existing.x11vncPid ? pidAlive(existing.x11vncPid) : false;
      const rfbOk = await portListening(existing.rfbPort);
      // rfbPort===0（历史 bug：Linux 分支漏随机分配 → x11vnc -rfbport 0 不监听 TCP）无条件判坏重建；
      // 其余：虚拟屏在而 x11vnc 缺失/RFB 断 = 僵尸实例。
      const zombie = existing.rfbPort === 0 || (findSocket(existing.displayNum) && !x11Ok && !rfbOk);
      if (!zombie) return existing;
    }
    if (existing) {
      // 重建前先回收旧进程（防止 x11vnc 活着但 bridge 死了的孤儿）
      for (const pid of [existing.x11vncPid, existing.bridgePid]) {
        if (pidAlive(pid)) { try { process.kill(pid!, "SIGTERM"); } catch { /* ignore */ } }
      }
    }

    // sys 实例：RFB 直连系统端口（不随机、不起 x11vnc）；否则随机端口 + 起 x11vnc。
    // Windows：自管 winvnc 固定 RFB 5900（回环+随机密码 VNCAuth），无 x11vnc。
    // 虚拟屏未启动先自动拉起（幂等）——否则 x11vnc 无 X 可连，RFB 起了也看不了。
    let rfbPort = isSys ? opts.sysPort! : 0;
    let webPort = 0;
    let noVncDir: string;
    if (!isSys) {
      if (IS_WIN) {
        // TightVNC's ExtraPorts gives every monitor its own RFB port (one
        // server, many endpoints) -- the Windows equivalent of one x11vnc per
        // Xvfb screen. The patched app-mode server managed by win-display.ts
        // owns that mapping; the console service stays on 5900.
        // Sync first when the layout changed: the mapping then reflects the
        // live monitor rectangles (a no-op costs one enumeration).
        await winDisplay.winAutoSyncVncPorts(cachePath()).catch(() => null);
        const map = winDisplay.loadVncPortMap(cachePath());
        const entry = map.find((x) => x.index === displayNum);
        if (entry) {
          rfbPort = entry.port;
          const ensured = await winDisplay.winEnsureAppVnc(cachePath(), configDir);
          // A foreign TightVNC instance may already serve the port; only fall
          // back to the console server when nothing answers on it.
          if (!ensured.ok && !(await portListening(entry.port))) {
            rfbPort = envNumber("UI_ENV_VNC_PORT", 5900);
            await win.winVncEnsure(configDir);
          }
        } else {
          rfbPort = envNumber("UI_ENV_VNC_PORT", 5900);
          await win.winVncEnsure(configDir); // idempotent: keeps the console VNC alive
        }
      } else {
        if (!findSocket(displayNum)) await ensureHeadless({ num: displayNum });
        // 随机 RFB 端口（5901-5999，避开 5900 gdm/桌面 x11vnc；portListening 防撞车）。
        // 不分配会以 -rfbport 0 启动 → x11vnc 不监听 TCP，noVNC 永远连不上。
        rfbPort = await pickFreePort(5901, 5999);
      }
      webPort = await pickFreePort(6000, 6300);
      noVncDir = findNoVncDir() || cachePath("novnc");
      ensureDir(noVncDir, 0o755);
    } else {
      webPort = await pickFreePort(6000, 6300);
      noVncDir = findNoVncDir() || cachePath("novnc");
      ensureDir(noVncDir, 0o755);
    }
    const inst: VncInstance = { id: instId, token: genInstanceToken(), displayNum, rfbPort, webPort, createdAt: new Date().toISOString() };
    if (isSys) inst.sys = { host: sysHost, port: opts.sysPort!, label: opts.sysLabel || "sys" };

    if (!isSys && !IS_WIN) {
      // x11vnc：只回环 + -auth（与 Xvfb 同 cookie）；随机 rfbport 避开 gdm/桌面实例。
      // X11VNC_AVOID_WINDOWS=never：跳过「等显示器管理器消失再建 selection 窗口」的启发式
      // （默认客户端连上后要等 8~45s 才建 selwin，此窗口内客户端 ClientCutText 被静默丢弃
      //  → 查看页「发送到远程」刚打开就发会失败；本扩展的虚拟屏无 DM，立即建窗无副作用）。
      // Socket existence alone is not enough: only attach x11vnc when a real
      // Xvfb/Xvnc serves the display, otherwise the "virtual" screen could end
      // up mirroring the user's real desktop through a stale alias.
      if (findSocket(displayNum) && await hasVirtualXServer(displayNum)) {
        const auth = stTmpAuth(displayNum);
        const pid = await safeSpawnBin("x11vnc", ["-display", `:${displayNum}`, "-forever", "-shared", "-rfbport", String(rfbPort), "-localhost", ...(auth ? ["-auth", auth] : [])], { X11VNC_AVOID_WINDOWS: "never" });
        if (pid) inst.x11vncPid = pid;
      }
    }
    if (!isSys && IS_WIN) {
      // The RFB endpoint belongs to the TightVNC service, not to this instance:
      // stopping the instance only stops its bridge.
    }
    // vnc-bridge（认证固化协议：cookie 会话；token 经 env 不落 URL/命令行）。
    // Windows/自管 winvnc：密码写在 ultravnc.ini 里由 VNC server 自己认证；桥**不做任何
    // RFB 代答/协议改写**，只做纯转发 + ws cookie 会话（浏览器 noVNC 自己弹密码框）。
    const bridge = cachePath("vnc-bridge.mjs");
    if (fs.existsSync(bridge)) {
      const bridgeEnv: Record<string, string> = {
        UI_ENV_VNC_TOKEN: vncToken(), UI_ENV_VNC_WEB_PORT: String(webPort),
        UI_ENV_VNC_PORT: String(rfbPort), UI_ENV_NOVNC_DIR: noVncDir!,
        UI_ENV_VNC_HOST: sysHost,
      };
      const pid = await safeSpawnBin("node", [bridge], bridgeEnv);
      if (pid) inst.bridgePid = pid;
    }
    ins[instId] = inst;
    saveInstances(ins);
    await sleep(700);
    return inst;
  } finally {
    vncCreateLock = null;
    release();
  }
}

/** 停止实例：杀进程 + 移除注册（systemd unit 若安装则一并停）
 *  target=systemd（服务模式合成条目）→ 只停 unit，不删注册表（合成条目不在表里）。 */
export async function vncStop(id?: string, locale?: string | null): Promise<{ ok: boolean; message: string }> {
  const ins = loadInstances();
  const target = id || defaultInstanceId();
  const inst = ins[target];
  if (target === "systemd") {
    await stopSystemdUnit();
    return { ok: true, message: tr(locale, "srv.vnc.service-stop") };
  }
  if (!inst) return { ok: true, message: tr(locale, "srv.vnc.instance-missing", { id: target }) };
  for (const pid of [inst.x11vncPid, inst.bridgePid]) {
    if (pidAlive(pid)) { try { process.kill(pid!, "SIGTERM"); } catch { /* 已退出 */ } }
  }
  if (target === "default") await stopSystemdUnit();
  delete ins[target];
  saveInstances(ins);
  return { ok: true, message: tr(locale, "srv.vnc.stopped", { id: target, rfb: inst.rfbPort, web: inst.webPort }) };
}

/** 停 systemd unit（若安装） */
async function stopSystemdUnit(): Promise<void> {
  if (fs.existsSync(`${homeDir()}/.config/systemd/user/ui-env-vnc.service`) || fs.existsSync("/etc/systemd/system/ui-env-vnc.service")) {
    const args = fs.existsSync(`${homeDir()}/.config/systemd/user/ui-env-vnc.service`) ? ["--user", "stop", "ui-env-vnc"] : ["stop", "ui-env-vnc"];
    await execFilePromise("systemctl", args, 8000);
  }
}

/** 实例状态（含存活探测） */
async function instanceLive(inst: VncInstance): Promise<VncInstance & { tcp: boolean; web: boolean }> {
  const [tcp, web] = await Promise.all([portListening(inst.rfbPort), portListening(inst.webPort)]);
  // 外部 VNC（sys host 非回环）：目标端口不在本机，tcp 以「桥在跑」为准（bridge 转发即代表已连通）
  const tcpLive = (inst.sys && inst.sys.host && inst.sys.host !== "127.0.0.1" && inst.sys.host !== "localhost")
    ? web : tcp;
  return { ...inst, tcp: tcpLive, web };
}

/** 清理死实例（startup/重启后调用）：进程不活或端口不通 → 移除注册，避免 middleware 代理到死端口。 */
export async function vncPrune(): Promise<number> {
  const ins = loadInstances();
  let removed = 0;
  for (const [id, inst] of Object.entries(ins)) {
    const alive = (pidAlive(inst.x11vncPid) || pidAlive(inst.bridgePid)) && ((await portListening(inst.webPort)) || (await portListening(inst.rfbPort)));
    if (!alive) {
      delete ins[id];
      removed++;
    }
  }
  if (removed) saveInstances(ins);
  return removed;
}

// ── 剪贴板直读/直写（view.html「获取远程 / 发送到远程」按钮）──
// 为什么不只走 VNC 协议通道（协议本身有硬伤，实测 2026-09-15）：
//   远程→本地：x11vnc 只在剪贴板「变化」时 push（ServerCutText），页面后连接/同内容重拷都收不到；
//   本地→远程：① x11vnc 客户端连接后约 8s（selwin 未创建）内收到的 ClientCutText 被静默丢弃
//             ② 服务器未声明扩展剪贴板时只能走 Latin-1 旧通道，中文/emoji 全变 '?'
//             ③ QEMU 虚拟机 VNC 无 guest 代理（vdagent）时数据在 QEMU 里悬空，客户机永远收不到
// 本机 X 会话/本机系统剪贴板能直读直写就直做（xclip / Get-Clipboard / pbpaste·pbcopy）；
// 目标不是本机 X 会话（QEMU 虚拟机、远程主机）时明确报错，客户端回退 VNC 协议或改用「⌨ 输入到远程」。

/** 读 Linux X 剪贴板：CLIPBOARD 优先（Ctrl+C），空/无所有者回退 PRIMARY（中键复制）。null = 两者都读不到。
 *  xclip 无 -auth 选项，认证经 XAUTHORITY env 传入；无 auth 时显式剔除（残留 cookie 会连无鉴权 X 都被拒）。 */
async function readXClipboard(display: string, auth?: string | null): Promise<string | null> {
  if (!/^:\d+$/.test(display)) return null;
  const env: Record<string, string | undefined> = { ...process.env, DISPLAY: display };
  if (auth) env.XAUTHORITY = auth; else delete env.XAUTHORITY;
  for (const sel of ["clipboard", "primary"]) {
    const text = await new Promise<string | null>((resolve) => {
      execFile("xclip", ["-selection", sel, "-o"], {
 windowsHide: true, timeout: 3000, encoding: "utf8", maxBuffer: 1 << 20, env },
        (err: Error | null, stdout: unknown) => resolve(err ? null : String(stdout ?? "")));
    });
    if (text) return text;
  }
  return null;
}

/** 找出本机监听指定 RFB 端口的 x11vnc/Xvnc 进程并解析其 -display/-auth（系统 VNC 实例用）：
 *  x11vnc 缺省端口不能从 display 号推出（默认从 5900 起找空闲口），以 ss -tlnp 的监听 pid 为准再读 /proc 命令行。 */
async function findXServerByRfbPort(port: number): Promise<{ display: string; auth?: string } | null> {
  const out = await runCmd("ss", ["-tlnp"]).catch(() => "");
  const pids = new Set<number>();
  for (const line of out.split("\n")) {
    if (!new RegExp(`:${port}\\s`).test(line)) continue;
    for (const m of line.matchAll(/pid=(\d+)/g)) pids.add(Number(m[1]));
  }
  for (const pid of pids) {
    let cmd = "";
    try { cmd = fs.readFileSync(`/proc/${pid}/cmdline`, "utf8").replace(/\0/g, " "); } catch { continue; }
    if (!/(^|\/)(x11vnc|Xvnc|Xtigervnc|Xtightvnc)(\s|$)/.test(cmd)) continue;
    const toks = cmd.split(/\s+/);
    let display = "";
    let auth: string | undefined;
    for (let i = 0; i < toks.length; i++) {
      if (toks[i] === "-display" && toks[i + 1]) display = toks[i + 1];
      if (toks[i] === "-auth" && toks[i + 1]) auth = toks[i + 1];
      if (!display && /^:\d+$/.test(toks[i])) display = toks[i]; // Xvnc 的位置参数式 display
    }
    if (display) return { display, auth };
  }
  return null;
}

/** 实例目标是否在本机（sys 实例可指向远程主机；本机才谈得上服务端直读直写） */
function instanceIsLocal(inst: VncInstance): boolean {
  return !inst.sys || !inst.sys.host || ["127.0.0.1", "localhost", "::1"].includes(inst.sys.host);
}

/** 按 token/id 定位实例（三者依次：当前 token → 实例 id → 历史 systemd 合成条目） */
function clipboardInstance(tokenOrId: string): VncInstance | null {
  const key = String(tokenOrId || "").trim();
  if (!key) return null;
  return vncInstanceByToken(key) || vncInstanceSync(key) || (key === "systemd" ? legacyVnc() : null);
}

/** 本机 X 剪贴板目标（display + XAUTHORITY）：自管实例用 displayNum；sys 实例以 RFB 端口反查监听进程。
 *  空数组 = 不是本机 X 会话（QEMU 虚拟机 / 远程主机 / 无 X），服务端直读直写不可用。 */
async function xClipboardTargets(inst: VncInstance): Promise<{ display: string; auth?: string | null }[]> {
  const attempts: { display: string; auth?: string | null }[] = [];
  if (inst.displayNum > 0) attempts.push({ display: `:${inst.displayNum}`, auth: stTmpAuth(inst.displayNum) });
  const scanned = await findXServerByRfbPort(inst.rfbPort);
  if (scanned) attempts.push(scanned);
  return attempts;
}

/** RFB 端口监听进程名（诊断用）：x11vnc / Xvnc / qemu-system-aarch64 / …；找不到返回 null。
 *  优先 /proc/pid/cmdline 首段（comm 会被截到 15 字符，如 qemu-system-aar）。 */
async function rfbPortOwner(port: number): Promise<string | null> {
  const out = await runCmd("ss", ["-tlnp"]).catch(() => "");
  for (const line of out.split("\n")) {
    if (!new RegExp(`:${port}\\s`).test(line)) continue;
    for (const m of line.matchAll(/pid=(\d+)/g)) {
      try {
        const cmdline = fs.readFileSync(`/proc/${m[1]}/cmdline`, "utf8").split("\0")[0].trim();
        if (cmdline) return path.basename(cmdline);
      } catch { /* 进程已退出：继续 */ }
      try {
        const comm = fs.readFileSync(`/proc/${m[1]}/comm`, "utf8").trim();
        if (comm) return comm;
      } catch { /* 进程已退出：继续 */ }
    }
  }
  return null;
}

/** Windows VNC server inventory for the panel (null on other platforms).
 *  `recommended` is tightvnc: only a *service* follows the console session and can therefore
 *  show the logon screen; the portable winvnc is limited to the session it runs in. */
export interface WinVncInfo {
  recommended: "tightvnc";
  tightvnc: { installed: boolean; path: string | null; service: "running" | "stopped" | "missing"; listening: boolean };
  portable: { installed: boolean; path: string | null; running: boolean };
  active: "tightvnc" | "ultravnc" | null;
}

export async function winVncInfo(): Promise<WinVncInfo | null> {
  if (!IS_WIN) return null;
  const tv = await win.winTightVncState();
  const portablePath = win.findPortableWinVnc(configDir);
  const selfPid = win.winVncSelfPid(configDir);
  const tvActive = tv.installed && (tv.service === "running" || tv.listening);
  return {
    recommended: "tightvnc",
    tightvnc: tv,
    portable: { installed: !!portablePath, path: portablePath, running: !!selfPid },
    active: tvActive ? "tightvnc" : (selfPid ? "ultravnc" : (tv.listening ? "tightvnc" : null)),
  };
}

/** Start/stop the TightVNC service (Windows only). */
export async function tightVncService(action: "start" | "stop", locale?: string | null): Promise<{ ok: boolean; error?: string; state: string }> {
  if (!IS_WIN) return { ok: false, error: tr(locale, "srv.win.tvnc.windows-only"), state: "missing" };
  return win.winTightVncService(action);
}

/** Install TightVNC as a Windows service (password typed by the user; nothing is hardcoded). */
export async function installTightVnc(password: string, locale?: string | null): Promise<{ ok: boolean; log?: string; error?: string; needPassword?: boolean; winVnc?: WinVncInfo | null }> {
  if (!IS_WIN) return { ok: false, error: tr(locale, "srv.win.tvnc.windows-only") };
  const p = String(password ?? "").trim().slice(0, 8);
  if (!p) return { ok: false, needPassword: true, error: tr(locale, "srv.win.tvnc.need-password") };
  const r = await win.winInstallTightVnc(p, { configDir, locale });
  // Remember the password locally so the RFB handshake probe can verify the screen
  // (the VNC server itself still authenticates the viewer; the bridge never answers auth).
  if (r.ok) { try { win.winVncPasswordSet(configDir, p); } catch { /* keep going */ } }
  return { ...r, needPassword: r.needPassword, winVnc: await winVncInfo() };
}

/** 服务端直读/直写不可用时的诊断文案：说清目标是什么、为什么不行、可用什么替代。 */
async function clipboardUnavailable(inst: VncInstance, action: "read" | "write", locale?: string | null): Promise<string> {
  const owner = await rfbPortOwner(inst.rfbPort);
  const verb = tr(locale, action === "read" ? "srv.clip.verb-read" : "srv.clip.verb-write");
  if (owner && /^qemu-system/.test(owner)) {
    return tr(locale, "srv.clip.unavailable-vm", { owner, verb });
  }
  return tr(locale, "srv.clip.unavailable", { owner: owner || tr(locale, "srv.clip.owner-unknown"), verb });
}

/** 写 Linux X 剪贴板（xclip -in）：xclip 读入 stdin 后 fork 后台进程持有 selection（父进程立即退出），
 *  所以这里把文本写进 stdin 即可，不等 daemon；返回 ok 表示 xclip 已启动并交给它。 */
async function writeXClipboard(display: string, auth: string | null | undefined, text: string): Promise<boolean> {
  if (!/^:\d+$/.test(display)) return false;
  const env: Record<string, string | undefined> = { ...process.env, DISPLAY: display };
  if (auth) env.XAUTHORITY = auth; else delete env.XAUTHORITY;
  return new Promise<boolean>((resolve) => {
    let settled = false;
    const done = (ok: boolean) => { if (!settled) { settled = true; resolve(ok); } };
    try {
      const p = spawn("xclip", ["-selection", "clipboard", "-in"], {
 windowsHide: true, env, stdio: ["pipe", "ignore", "ignore"], detached: true });
      p.on("error", () => done(false));
      p.on("exit", (code) => done(code === 0));
      try { p.stdin.on("error", () => { /* 进程提前退出等 */ }); p.stdin.end(text, "utf8"); } catch { done(false); }
      setTimeout(() => done(true), 2000); // 兜底：selection 已写入但 exit 事件迟迟不来（个别 xclip/发行版）
      p.unref();
    } catch { done(false); }
  });
}

/** 读指定 VNC 实例目标桌面的当前剪贴板（按 token 或 id 定位实例）。
 *  Linux=直读目标 X display；Windows=Get-Clipboard；macOS=pbpaste（自管 winvnc/屏幕共享服务的就是系统剪贴板）。
 *  sys 实例指向远程主机时无法代读，明确报错。 */
export async function vncClipboardRead(tokenOrId: string, locale?: string | null): Promise<{ ok: boolean; text?: string; error?: string }> {
  const inst = clipboardInstance(tokenOrId);
  if (!inst) return { ok: false, error: tr(locale, "srv.vnc.unknown-instance") };
  if (!instanceIsLocal(inst)) {
    return { ok: false, error: tr(locale, "srv.clip.read-remote", { host: inst.sys!.host }) };
  }

  if (IS_WIN) {
    const out = await win.winPwsh("(Get-Clipboard -Raw)", 5000);
    return out ? { ok: true, text: out.replace(/\r?\n$/, "") } : { ok: false, error: tr(locale, "srv.clip.win-empty") };
  }
  if (IS_MAC) {
    const r = await mac.macExec("pbpaste", [], 5000);
    return r.code === 0 && r.out ? { ok: true, text: r.out } : { ok: false, error: tr(locale, "srv.clip.mac-empty") };
  }

  const attempts = await xClipboardTargets(inst);
  if (!attempts.length) return { ok: false, error: tr(locale, "srv.clip.read-failed", { detail: await clipboardUnavailable(inst, "read", locale) }) };
  for (const a of attempts) {
    const text = await readXClipboard(a.display, a.auth);
    if (text !== null) return { ok: true, text };
  }
  return { ok: false, error: tr(locale, "srv.clip.read-failed-x11") };
}

/** 写指定 VNC 实例目标桌面的剪贴板（view.html「发送到远程」主通道）：
 *  本机 X → xclip 直写 CLIPBOARD（Unicode 安全、无 x11vnc selwin 8s 窗口、QEMU 等无 X 目标明确报错）；
 *  Windows=Set-Clipboard；macOS=pbcopy。失败时客户端回退 noVNC 协议通道。
 *  说明：只写 CLIPBOARD（Ctrl+V）；不写 PRIMARY（Linux 中键粘贴）——避免把远程主选择区搅乱。 */
export async function vncClipboardWrite(tokenOrId: string, text: string, locale?: string | null): Promise<{ ok: boolean; error?: string }> {
  const inst = clipboardInstance(tokenOrId);
  if (!inst) return { ok: false, error: tr(locale, "srv.vnc.unknown-instance") };
  const value = String(text == null ? "" : text);
  if (!value) return { ok: false, error: tr(locale, "srv.clip.empty") };
  if (value.length > 1 << 20) return { ok: false, error: tr(locale, "srv.clip.too-large", { size: value.length }) };
  if (!instanceIsLocal(inst)) {
    return { ok: false, error: tr(locale, "srv.clip.write-remote", { host: inst.sys!.host }) };
  }

  if (IS_WIN) {
    const b64 = Buffer.from(value, "utf8").toString("base64");
    const out = await win.winPwsh(`$b=[Convert]::FromBase64String('${b64}'); Set-Clipboard -Value ([Text.Encoding]::UTF8.GetString($b)); 'ok'`, 6000);
    return out.includes("ok") ? { ok: true } : { ok: false, error: tr(locale, "srv.clip.win-write-failed") };
  }
  if (IS_MAC) {
    const b64 = Buffer.from(value, "utf8").toString("base64");
    const r = await mac.macExec("/bin/sh", ["-c", `printf %s '${b64}' | base64 -D | pbcopy`], 5000);
    return r.code === 0 ? { ok: true } : { ok: false, error: tr(locale, "srv.clip.mac-write-failed") };
  }

  const attempts = await xClipboardTargets(inst);
  if (!attempts.length) return { ok: false, error: tr(locale, "srv.clip.write-failed", { detail: await clipboardUnavailable(inst, "write", locale) }) };
  for (const a of attempts) {
    if (await writeXClipboard(a.display, a.auth, value)) return { ok: true };
  }
  return { ok: false, error: tr(locale, "srv.clip.write-failed-x11") };
}

export async function vncList(): Promise<(VncInstance & { tcp: boolean; web: boolean })[]> {
  const live = await Promise.all(vncInstances().map(instanceLive));
  // 注册表空但 systemd 服务模式（固定 5900/6080）在跑 → 合成只读条目（面板/agent 可见）
  if (live.length === 0 && (await legacyVncRunning())) {
    const legacy = legacyVnc();
    const [tcp, web] = await Promise.all([portListening(legacy.rfbPort), portListening(legacy.webPort)]);
    live.push({ ...legacy, tcp, web });
  }
  return live;
}

export async function vncStatus(displayNum?: number): Promise<VncState & { instances: (VncInstance & { tcp: boolean; web: boolean })[] }> {
  const live = await vncList();
  const def = displayNum !== undefined
    ? live.find((i) => !i.sys && i.displayNum === displayNum)
    : (live.find((i) => i.id === "default") || live[0]);
  const noVncDir = findNoVncDir();
  return {
    displayNum: def?.displayNum ?? displayNum ?? envDisplayNum(),
    vncPort: def?.rfbPort ?? envNumber("UI_ENV_VNC_PORT", 5900),
    webPort: def?.webPort ?? vncWebPort(),
    tcpRunning: def?.tcp ?? false,
    webRunning: def?.web ?? false,
    webUrl: def ? `http://127.0.0.1:${def.webPort}/vnc.html?autoconnect=true&resize=scale` : "",
    noVncDir, command: def ? `vnc-bridge 127.0.0.1:${def.webPort} → x11vnc 127.0.0.1:${def.rfbPort} (display :${def.displayNum})` : "无实例",
    instances: live,
  };
}

export async function vncAction(
  action: "start" | "stop" | "status",
  opts: { id?: string; displayNum?: number; locale?: string | null } = {},
): Promise<VncState & { action: string; message?: string; instances?: (VncInstance & { tcp: boolean; web: boolean })[] }> {
  if (action === "start") {
    try {
      const inst = await vncCreate(opts.id, opts.displayNum);
      const s = await vncStatus(opts.displayNum);
      return { ...s, action, message: tr(opts.locale, "srv.vnc.ready", { id: inst.id, rfb: inst.rfbPort, web: inst.webPort, display: inst.displayNum }) };
    } catch (e) {
      const s = await vncStatus();
      return { ...s, action, message: tr(opts.locale, "srv.any.start-failed", { error: String((e as Error).message) }) };
    }
  }
  if (action === "stop") {
    const r = await vncStop(opts.id, opts.locale);
    const s = await vncStatus(opts.displayNum);
    return { ...s, action, message: r.message };
  }
  return { ...(await vncStatus(opts.displayNum)), action };
}


export function findNoVncDir(): string | null {
  const num = envDisplayNum();
  const candidates = [
    envStr("UI_ENV_NOVNC_DIR", ""),
    `/tmp/ui-env-${num}/noVNC`, `/tmp/ui-env-${num}/novnc`,
    "/usr/share/novnc", "/usr/share/noVNC", "/opt/novnc", "/opt/noVNC",
    path.join(homeDir(), "noVNC"), path.join(homeDir(), ".pi", "novnc"),
  ].filter(Boolean);
  for (const c of candidates) {
    try { if (fs.existsSync(path.join(c, "vnc.html"))) return c; } catch { /* ignore */ }
  }
  // 兜底：安装脚本会在 configDir 放 vnc.html（本扩展 assets）
  try { const local = path.join(path.dirname(configDir), "novnc", "vnc.html"); if (fs.existsSync(local)) return cachePath("novnc"); } catch { /* ignore */ }
  return null;
}

function stTmpAuth(num: number): string | null {
  try {
    const base = num === envDisplayNum() ? envStr("UI_ENV_XAUTH_DIR", `/tmp/ui-env-${num}`) : `/tmp/ui-env-${num}`;
    if (fs.existsSync(path.join(base, "Xauthority"))) return path.join(base, "Xauthority");
  } catch { /* ignore */ }
  return null;
}

export interface InstallStatus { os: string; tools: Record<string, boolean>; units: Record<string, "active" | "inactive" | "missing">; }

export async function installStatus(locale?: string | null): Promise<InstallStatus> {
  const osName = process.platform === "win32" ? "windows" : process.platform === "darwin" ? "macos" : "linux";
  if (osName === "macos") return mac.macInstallStatus(configDir, locale);
  if (osName === "windows") {
    // Windows：检查项 = node / 便携 winvnc / noVNC / bridge / 虚拟显示驱动；units 无意义
    const d = await win.winCheckDeps(configDir);
    const hasNovnc = !d.coreMissing.some((c) => c.bin === "novnc");
    const hasBridge = !d.coreMissing.some((c) => c.bin === "vnc-bridge");
    const winvncPortable = !d.coreMissing.some((c) => c.bin === "winvnc(便携)");
    const tv = await win.winTightVncState();
    const tools: Record<string, boolean> = {
      node: true,
      [tr(locale, "srv.dep.win.tightvnc")]: tv.installed,
      [tr(locale, "srv.dep.win.tightvnc-service")]: tv.service === "running",
      [tr(locale, "srv.dep.win.winvnc(便携)")]: winvncPortable,
      // The system install is a mutually exclusive *alternative* to the portable build, not a
      // failed check: listing it as a red cross whenever the portable one exists read like a
      // broken dependency. Only mention it when it is the one actually in use.
      ...(winvncPortable ? {} : { [tr(locale, "srv.install.winvnc-system")]: !!d.winvncPath }),
      novnc: hasNovnc,
      "vnc/rdp-bridge": hasBridge,
      [tr(locale, "srv.dep.win.vdd-driver")]: !!d.vddDriver,
      // Port-level fact only ("something listens on 5900"); whether a framebuffer comes out is
      // the headless probe's job, so the label must not claim a working screen.
      [tr(locale, "srv.install.vnc-running")]: d.winvncRunning,
    };
    return { os: osName, tools, units: {} };
  }
  const tools = ["Xvfb", "openbox", "x11vnc", "dbus-daemon", "at-spi-bus-launcher", "xauth", "xdpyinfo", "xdotool"] as const;
  const t: Record<string, boolean> = {};
  // One batched sh probes every tool in a single spawn (was: one spawn per tool, serial).
  const script = `for tool in ${tools.join(" ")}; do command -v "$tool" >/dev/null 2>&1 && echo "$tool"; done`;
  const hit = await runCmd("sh", ["-c", script]).catch(() => "");
  const found = new Set(hit.split("\n").map((s) => s.trim()).filter(Boolean));
  for (const tool of tools) {
    t[tool] = found.has(tool);
    // PATH 不含 /usr/libexec 等常见位置时的兜底
    if (!t[tool]) {
      const known = ["/usr/bin/" + tool, "/usr/sbin/" + tool, "/usr/libexec/" + tool].find((p) => { try { return fs.existsSync(p); } catch { return false; } });
      t[tool] = !!known;
    }
  }
  // VNC web 层 = 自写 node vnc-bridge（零依赖）；检查文件已部署
  try { t["vnc-bridge"] = fs.existsSync(cachePath("vnc-bridge.mjs")); } catch { t["vnc-bridge"] = false; }
  const units: InstallStatus["units"] = {};
  const unitNames = ["ui-env-xvfb", "ui-env-bus", "ui-env-wm", "ui-env-vnc"];
  const unitChecks = unitNames.map((name) => {
    const userOk = fs.existsSync(`${homeDir()}/.config/systemd/user/${name}.service`);
    const sysOk = fs.existsSync(`/etc/systemd/system/${name}.service`);
    if (!userOk && !sysOk) return { name, state: "missing" as const };
    return { name, cmd: execFilePromise("systemctl", [...(userOk ? ["--user"] : []), "is-active", name], 4000) };
  });
  await Promise.all(unitChecks.map(async (c) => {
    if ("state" in c) { units[c.name] = c.state; return; }
    const r = await c.cmd;
    units[c.name] = r.err ? "inactive" : (r.out.trim() === "active" ? "active" : "inactive");
  }));
  return { os: osName, tools: t, units };
}

// ─────────────────────────── 依赖自检 + 自动安装（多 OS） ───────────────────────────

/** 各包管理器安装命令（pkgs 已去重） */
const PKG_INSTALL: Record<string, (pkgs: string[]) => string> = {
  apt: (p) => `DEBIAN_FRONTEND=noninteractive apt-get update -y >/dev/null 2>&1 && DEBIAN_FRONTEND=noninteractive apt-get install -y ${p.join(" ")}`,
  dnf: (p) => `dnf install -y ${p.join(" ")}`,
  yum: (p) => `yum install -y ${p.join(" ")}`,
  pacman: (p) => `pacman -S --noconfirm --needed ${p.join(" ")}`,
  apk: (p) => `apk add --no-cache ${p.join(" ")}`,
  zypper: (p) => `zypper --non-interactive install -y ${p.join(" ")}`,
  brew: (p) => `brew install ${p.join(" ")}`,
};

interface DepDef {
  bin: string; label: string; group: "core" | "ui";
  pkg: Record<string, string>; manual: string;
}

/** 虚拟屏依赖清单：core=虚拟屏必需；ui=面板/菜单增强（缺了也能跑核心） */
const DEPS: DepDef[] = [
  { bin: "Xvfb", label: "虚拟显示服务器", group: "core", manual: "apt: xvfb · dnf: xorg-x11-server-Xvfb · pacman: xorg-server-xvfb",
    pkg: { apt: "xvfb", dnf: "xorg-x11-server-Xvfb", yum: "xorg-x11-server-Xvfb", pacman: "xorg-server-xvfb", apk: "xorg-server-xvfb", zypper: "xorg-x11-server" } },
  { bin: "picom", label: "ARGB 合成器", group: "core", manual: "picom（推荐；无 picom 可用 compton/xcompmgr）",
    pkg: { apt: "picom", dnf: "picom", yum: "picom", pacman: "picom", apk: "picom", zypper: "picom" } },
  { bin: "openbox", label: "窗口管理器", group: "core", manual: "openbox（各发行版同名）",
    pkg: { apt: "openbox", dnf: "openbox", yum: "openbox", pacman: "openbox", apk: "openbox", zypper: "openbox" } },
  { bin: "xfwm4", label: "窗口管理器（备选，当前配置时必装）", group: "ui", manual: "apt/dnf: xfwm4 · pacman: xfwm4",
    pkg: { apt: "xfwm4", dnf: "xfwm4", yum: "xfwm4", pacman: "xfwm4", apk: "xfwm4", zypper: "xfwm4" } },
  { bin: "fluxbox", label: "窗口管理器（备选，当前配置时必装）", group: "ui", manual: "fluxbox（各发行版同名）",
    pkg: { apt: "fluxbox", dnf: "fluxbox", yum: "fluxbox", pacman: "fluxbox", apk: "fluxbox", zypper: "fluxbox" } },
  { bin: "jwm", label: "窗口管理器（备选，当前配置时必装）", group: "ui", manual: "jwm（各发行版同名，体积最小）",
    pkg: { apt: "jwm", dnf: "jwm", yum: "jwm", pacman: "jwm", apk: "jwm", zypper: "jwm" } },
  { bin: "pekwm", label: "窗口管理器（备选，当前配置时必装）", group: "ui", manual: "pekwm（各发行版同名）",
    pkg: { apt: "pekwm", dnf: "pekwm", yum: "pekwm", pacman: "pekwm", apk: "pekwm", zypper: "pekwm" } },
  { bin: "blackbox", label: "窗口管理器（备选，当前配置时必装）", group: "ui", manual: "blackbox（各发行版同名）",
    pkg: { apt: "blackbox", dnf: "blackbox", yum: "blackbox", pacman: "blackbox", apk: "blackbox", zypper: "blackbox" } },
  { bin: "icewm", label: "窗口管理器（备选，当前配置时必装）", group: "ui", manual: "icewm（各发行版同名）",
    pkg: { apt: "icewm", dnf: "icewm", yum: "icewm", pacman: "icewm", apk: "icewm", zypper: "icewm" } },
  { bin: "metacity", label: "窗口管理器（备选，当前配置时必装）", group: "ui", manual: "apt: metacity · dnf: metacity · pacman: metacity",
    pkg: { apt: "metacity", dnf: "metacity", yum: "metacity", pacman: "metacity", apk: "metacity", zypper: "metacity" } },
  { bin: "x11vnc", label: "VNC 服务", group: "core", manual: "x11vnc（各发行版同名）",
    pkg: { apt: "x11vnc", dnf: "x11vnc", yum: "x11vnc", pacman: "x11vnc", apk: "x11vnc", zypper: "x11vnc" } },
  { bin: "at-spi-bus-launcher", label: "AT-SPI 语义总线", group: "core", manual: "at-spi2-core",
    pkg: { apt: "at-spi2-core", dnf: "at-spi2-core", yum: "at-spi2-core", pacman: "at-spi2-core", apk: "at-spi2-core", zypper: "at-spi2-core" } },
  { bin: "xauth", label: "X 认证", group: "core", manual: "apt/dnf: xauth · pacman: xorg-xauth",
    pkg: { apt: "xauth", dnf: "xauth", yum: "xauth", pacman: "xorg-xauth", apk: "xauth", zypper: "xauth" } },
  { bin: "xdpyinfo", label: "分辨率探测", group: "core", manual: "apt: x11-utils · pacman: xorg-xdpyinfo",
    pkg: { apt: "x11-utils", dnf: "xorg-x11-utils", yum: "xorg-x11-utils", pacman: "xorg-xdpyinfo", apk: "xorg-xdpyinfo", zypper: "xorg-x11-utils" } },
  { bin: "dbus-daemon", label: "D-Bus 会话总线", group: "core", manual: "dbus（通常系统已带）",
    pkg: { apt: "dbus", dnf: "dbus-x11", yum: "dbus-x11", pacman: "dbus", apk: "dbus", zypper: "dbus-1" } },
  { bin: "tint2", label: "面板（任务栏）", group: "ui", manual: "tint2（各发行版同名）",
    pkg: { apt: "tint2", dnf: "tint2", yum: "tint2", pacman: "tint2", apk: "tint2", zypper: "tint2" } },
  { bin: "xfce4-terminal", label: "终端模拟器", group: "ui", manual: "xfce4-terminal（各发行版同名）",
    pkg: { apt: "xfce4-terminal", dnf: "xfce4-terminal", yum: "xfce4-terminal", pacman: "xfce4-terminal", apk: "xfce4-terminal", zypper: "xfce4-terminal" } },
  { bin: "thunar", label: "文件管理器", group: "ui", manual: "thunar（各发行版同名）",
    pkg: { apt: "thunar", dnf: "Thunar", yum: "Thunar", pacman: "thunar", apk: "thunar", zypper: "thunar" } },
  { bin: "xdotool", label: "自动化输入", group: "ui", manual: "xdotool（各发行版同名）",
    pkg: { apt: "xdotool", dnf: "xdotool", yum: "xdotool", pacman: "xdotool", apk: "xdotool", zypper: "xdotool" } },
  { bin: "xterm", label: "备用终端", group: "ui", manual: "xterm（各发行版同名）",
    pkg: { apt: "xterm", dnf: "xterm", yum: "xterm", pacman: "xterm", apk: "xterm", zypper: "xterm" } },
  { bin: "obamenu", label: "应用菜单生成", group: "ui", manual: "obamenu（仅 Debian/Ubuntu 系有包；缺了菜单仍可用）",
    pkg: { apt: "obamenu", dnf: "", yum: "", pacman: "", apk: "", zypper: "" } },
];

interface DepStatusItem { bin: string; label: string; group: "core" | "ui"; installed: boolean; pkg: string | null; manual: string; }

export interface DepsStatus {
  os: string; distro: string; pkgMgr: string | null; sudo: boolean;
  coreMissing: DepStatusItem[]; uiMissing: DepStatusItem[];
  allInstalled: boolean; manualHints: string[]; note?: string;
}

export interface DepsInstallResult extends DepsStatus {
  installRan: boolean; installLog?: string; error?: string;
}

function detectDistro(): { id: string; pretty: string } {
  try {
    const s = fs.readFileSync("/etc/os-release", "utf8");
    return { id: (s.match(/^ID=(\S+)/m)?.[1] || "").replace(/["']/g, ""), pretty: s.match(/^PRETTY_NAME="?([^"\n]+)/m)?.[1] || "Linux" };
  } catch { return { id: "", pretty: "Linux" }; }
}

async function detectPlatform(): Promise<{ os: string; distro: string; pkgMgr: string | null; sudo: boolean }> {
  if (process.platform === "darwin") return { os: "macos", distro: "macOS", pkgMgr: "brew", sudo: false };
  if (process.platform === "win32") return { os: "windows", distro: "Windows", pkgMgr: null, sudo: false };
  const { id, pretty } = detectDistro();
  let pkgMgr: string | null = null;
  if (/^(ubuntu|debian|linuxmint|raspbian|kali|pop|elementary|zorin)$/.test(id)) pkgMgr = "apt";
  else if (/^(fedora|rhel|centos|rocky|almalinux|ol|amzn)$/.test(id)) pkgMgr = "dnf";
  else if (/^(arch|manjaro|endeavouros|garuda|cachyos)$/.test(id)) pkgMgr = "pacman";
  else if (id === "alpine") pkgMgr = "apk";
  else if (/^opensuse/.test(id) || id === "sles") pkgMgr = "zypper";
  else {
    for (const m of ["apt-get", "dnf", "pacman", "apk", "zypper", "brew"]) { if (await resolveBin(m)) { pkgMgr = m; break; } }
  }
  let sudo = false;
  if (pkgMgr && process.platform === "linux") sudo = (await runCmd("sudo", ["-n", "true"], 3000)).trim() === "";
  return { os: "linux", distro: pretty || id || "Linux", pkgMgr, sudo };
}

function buildManualHints(plat: { os: string; pkgMgr: string | null; sudo: boolean }, coreMissing: DepStatusItem[], uiMissing: DepStatusItem[], locale?: string | null): string[] {
  const hints: string[] = [];
  if (plat.os === "macos") {
    // 理论上到不了（macOS 已在 checkDeps 前置分支走 macCheckDeps），保险兜底
    hints.push(tr(locale, "srv.dep.hint.mac"));
    return hints;
  }
  if (plat.os === "windows") {
    // 理论上到不了（Windows 已在 checkDeps 前置分支），保险兑底
    hints.push(tr(locale, "srv.dep.hint.win"));
    return hints;
  }
  if (coreMissing.length) {
    const pkgs = coreMissing.map((i) => i.pkg).filter(Boolean).join(" ");
    if (plat.pkgMgr && plat.sudo) hints.push(tr(locale, "srv.dep.hint.auto-install", { tool: plat.pkgMgr, pkgs }));
    else if (plat.pkgMgr) hints.push(tr(locale, "srv.dep.hint.manual-root", { tool: plat.pkgMgr, pkgs }));
    else hints.push(tr(locale, "srv.dep.hint.unknown-pm", { list: coreMissing.map((i) => i.manual).join(localeStartsWithZh(locale) ? "；" : "; ") }));
  }
  if (uiMissing.length) hints.push(tr(locale, "srv.dep.hint.optional-missing", { list: uiMissing.map((i) => `${i.label}(${i.pkg || tr(locale, "srv.dep.hint.no-pkg")})`).join(localeStartsWithZh(locale) ? "、" : ", ") }));
  return hints;
}

/** List-separator picker: zh uses full-width separators, en uses ASCII ones. */
function localeStartsWithZh(locale?: string | null): boolean {
  return String(locale ?? "").toLowerCase().startsWith("zh");
}

/** 自检依赖（多 OS）：返回缺失清单 + 包管理器 + sudo 状态 + 手动指引 */
export async function checkDeps(refresh = false, locale?: string | null): Promise<DepsStatus> {
  void refresh;
  if (IS_WIN) {
    const w = await win.winCheckDeps(configDir, locale);
    return { os: w.os, distro: w.distro, pkgMgr: w.pkgMgr, sudo: w.sudo, coreMissing: w.coreMissing, uiMissing: w.uiMissing, allInstalled: w.allInstalled, manualHints: w.manualHints };
  }
  if (IS_MAC) {
    const m = await mac.macCheckDeps(configDir, locale);
    return { os: m.os, distro: m.distro, pkgMgr: m.pkgMgr, sudo: m.sudo, coreMissing: m.coreMissing, uiMissing: m.uiMissing, allInstalled: m.allInstalled, manualHints: m.manualHints };
  }
  const plat = await detectPlatform();
  const items: DepStatusItem[] = [];
  // Alternative WMs: only check the one that will actually be used (the requested WM, or the
  // first installed candidate in the adaptation chain) — other whitelist members stay out of
  // the deps panel to avoid a wall of "missing" noise
  const wmSel = resolveWm();
  let activeWm: string | null = null;
  for (const cand of wmCandidates(wmSel.wm)) { if (await resolveBin(cand)) { activeWm = cand; break; } }
  // When nothing in the chain is installed, keep the requested WM and openbox visible so the
  // panel actually reports the missing window manager instead of silently checking no WM at all.
  const wmToCheck = activeWm ? [activeWm] : [wmSel.wm, "openbox"];
  for (const d of DEPS) {
    if ((WM_CHOICES as readonly string[]).includes(d.bin) && !wmToCheck.includes(d.bin)) continue;
    const installed = !!(await resolveBin(d.bin));
    items.push({ bin: d.bin, label: tr(locale, "srv.dep." + d.bin), group: d.group, installed, pkg: plat.pkgMgr ? (d.pkg[plat.pkgMgr] || null) : null, manual: trOr(locale, "srv.dep.manual." + d.bin, d.manual) });
  }
  const coreMissing = items.filter((i) => !i.installed && i.group === "core");
  const uiMissing = items.filter((i) => !i.installed && i.group === "ui");
  return {
    os: plat.os, distro: plat.distro, pkgMgr: plat.pkgMgr, sudo: plat.sudo,
    coreMissing, uiMissing, allInstalled: coreMissing.length === 0 && uiMissing.length === 0,
    manualHints: buildManualHints(plat, coreMissing, uiMissing, locale),
  };
}

/** 大缓冲执行（apt/dnf 输出可能超 1MB） */
function installExec(cmd: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolve) => {
    execFile(cmd, args, {
 windowsHide: true, timeout: timeoutMs, encoding: "utf8", maxBuffer: 16 << 20 }, (err, stdout) => resolve(String(stdout || "") + (err ? `\n[exit ${(err as any).code ?? "err"}]` : "")));
  });
}

/** 自动安装缺失组件（Unix 需免密 sudo；Windows = 下载便携 UltraVNC 到 configDir/ultravnc） */
export async function installDeps(locale?: string | null): Promise<DepsInstallResult> {
  const check = await checkDeps(true, locale);
  if (check.os === "windows") {
    const r = await win.winInstallDeps(configDir);
    const after = await checkDeps(true, locale);
    if (!r.ran) return { ...after, installRan: false, note: r.log || r.error };
    if (r.error) return { ...after, installRan: true, error: r.error };
    return { ...after, installRan: true, installLog: r.log };
  }
  if (check.os === "macos") {
    const r = await mac.macInstallDeps(configDir);
    const after = await checkDeps(true, locale);
    if (!r.ran) return { ...after, installRan: false, note: r.log || r.error };
    if (r.error) return { ...after, installRan: true, error: r.error };
    return { ...after, installRan: true, installLog: r.log };
  }
  if (!check.pkgMgr) {
    return { ...check, installRan: false, error: tr(locale, "srv.dep.install-unsupported", { os: check.os, hints: check.manualHints.join(localeStartsWithZh(locale) ? "；" : "; ") || check.pkgMgr || "-" }) };
  }
  if (!check.sudo) {
    const all = [...check.coreMissing, ...check.uiMissing];
    const pkgs = [...new Set(all.map((i) => i.pkg).filter(Boolean))].join(" ");
    return { ...check, installRan: false, error: tr(locale, "srv.dep.install-no-sudo", { tool: check.pkgMgr, pkgs }) };
  }
  const all = [...check.coreMissing, ...check.uiMissing];
  if (!all.length) return { ...check, installRan: false, note: tr(locale, "srv.dep.install-nothing") };
  const pkgs = [...new Set(all.map((i) => i.pkg).filter(Boolean))] as string[];
  const noPkg = all.filter((i) => !i.pkg).map((i) => i.label);
  if (!pkgs.length) return { ...check, installRan: false, error: tr(locale, "srv.dep.install-no-pkg", { list: noPkg.join(localeStartsWithZh(locale) ? "、" : ", "), hints: check.manualHints.join(localeStartsWithZh(locale) ? "；" : "; ") }) };
  const cmd = PKG_INSTALL[check.pkgMgr]?.(pkgs);
  if (!cmd) return { ...check, installRan: false, error: tr(locale, "srv.dep.install-unknown-pm", { tool: check.pkgMgr }) };
  const log = await installExec("sudo", ["sh", "-c", cmd], 180000);
  const after = await checkDeps(true);
  return { ...after, installRan: true, installLog: log.slice(-1500) };
}

// ─────────────────────────── RDP ───────────────────────────

/** RDP 会话票据 TTL（30 分钟，与 VNC 同值） */
export const RDP_SESSION_TTL_MS = 24 * 60 * 60 * 1000;

/** RDP 实例：桥端口随机，目标 host:port 用户指定 */
export interface RdpInstance {
  id: string;          // "default" 或 "r<ts>"
  token?: string;      // 真随机 opaque 实例令牌：URL 路径段，代表该实例/端口（不落目标地址）；定期轮换
  prevToken?: string;  // 轮换前令牌（宽限期内仍可路由）
  host: string;        // RDP 目标主机
  port: number;        // RDP 目标端口（默认 3389）
  webPort: number;     // rdp-bridge 端口（随机，避免冲突）
  bridgePid?: number;  // node rdp-bridge
  createdAt: string;
  sys?: { port: number; label: string }; // 系统 RDP（非本扩展自启）
}

function rdpInstancesFile(): string { return cachePath("rdp-instances.json"); }

function loadRdpInstances(): Record<string, RdpInstance> {
  try { return JSON.parse(fs.readFileSync(rdpInstancesFile(), "utf8")).instances || {}; } catch { return {}; }
}
function saveRdpInstances(ins: Record<string, RdpInstance>): void {
  try { fs.mkdirSync(configDir, { recursive: true }); fs.writeFileSync(rdpInstancesFile(), JSON.stringify({ instances: ins }, null, 2)); } catch {}
}

/** RDP 访问令牌：env UI_ENV_RDP_TOKEN 优先，否则 configDir/rdp-token 持久化自动生成；空串=关闭校验 */
export function rdpToken(): string {
  const envT = process.env.UI_ENV_RDP_TOKEN;
  if (envT !== undefined && envT !== null) return envT;
  const file = path.join(configDir, "rdp-token");
  try {
    if (fs.existsSync(file)) return fs.readFileSync(file, "utf8").trim();
    const t = randomBytes(16).toString("hex");
    fs.mkdirSync(configDir, { recursive: true });
    fs.writeFileSync(file, t, { mode: 0o600 });
    return t;
  } catch { return ""; }
}

export function makeRdpSession(): string {
  const ts = Date.now().toString(36);
  const sig = createHmac("sha256", rdpToken()).update("rdp-session:" + ts).digest("hex");
  return `${ts}.${sig}`;
}

export function validRdpSession(sess: string | null): boolean {
  const tok = rdpToken();
  if (tok === "") return true;
  if (!sess) return false;
  const i = sess.lastIndexOf(".");
  if (i <= 0) return false;
  const ts = sess.slice(0, i), sig = sess.slice(i + 1);
  if (!/^[a-z0-9]+$/.test(ts)) return false;
  const age = Date.now() - parseInt(ts, 36);
  if (!Number.isFinite(age) || age < -5000 || age > RDP_SESSION_TTL_MS) return false;
  const expect = createHmac("sha256", tok).update("rdp-session:" + ts).digest("hex");
  if (sig.length !== expect.length) return false;
  return timingSafeEqual(Buffer.from(sig, "hex"), Buffer.from(expect, "hex"));
}

/** RDP 静态目录（grdpwasm 优先，webRDP 兼容）：env > 常见路径 > configDir 兜底。
 * grdpwasm：有 index.html 即可——main.wasm 可缺（安装副本已删），由后端 justget
 * 缓存（ensureRdpWasm → rdp-bridge 同源回退）与页面自身 CDN 链路双重兜底。
 * webRDP 只需 index.html/main.html/vnc.html。 */
export function findRdpDist(): string | null {
  const candidates = [
    process.env.UI_ENV_RDP_DIR || "",
    // grdpwasm 静态（优先）
    "/opt/grdpwasm", "/opt/Grdpwasm",
    path.join(homeDir(), "grdpwasm", "static"),
    path.join(homeDir(), "grdpwasm"),
    path.join(homeDir(), ".pi", "grdpwasm"),
    cachePath("grdpwasm"),
    // webRDP（兼容旧方案）
    "/opt/webRDP", "/opt/WebRDP",
    path.join(homeDir(), "webRDP"), path.join(homeDir(), ".pi", "webRDP"),
    cachePath("webRDP"),
  ].filter(Boolean);
  for (const c of candidates) {
    try {
      // grdpwasm：index.html 即可（main.wasm 可缺，后端缓存 + 页面 CDN 双兜底）
      if (fs.existsSync(path.join(c, "index.html"))) return c;
      // webRDP 兼容：任意入口文件
      for (const entry of ["main.html", "vnc.html"]) {
        if (fs.existsSync(path.join(c, entry))) return c;
      }
    } catch { /* ignore */ }
  }
  return null;
}

// ── 系统 RDP 探测（xrdp / 监听端口）──

export interface SysRdpEntry {
  id: string;
  kind: string;
  display: string;
  port: number;
  pid?: number;
  ours: boolean;
  stoppable: boolean;
  listening: boolean;
  cmd?: string;
}

/** 探测系统 RDP server：Unix= xrdp 进程 + 3389；Windows= TermService 服务状态 + 3389 监听。 */
export async function systemRdpScan(): Promise<SysRdpEntry[]> {
  if (IS_WIN) return win.winSystemRdpScan();
  const out = await runCmd("ps", ["-eo", "pid,user,args"]).catch(() => "");
  const list: SysRdpEntry[] = [];
  const seenPorts = new Set<number>();
  for (const line of out.split("\n").filter(Boolean)) {
    const m = line.match(/^\s*(\d+)\s+(\S+)\s+(.+)$/);
    if (!m) continue;
    const pid = Number(m[1]); const user = m[2]; const cmd = m[3].trim();
    const prog = (cmd.split(/\s+/)[0] || "").split("/").pop();
    if (prog === "bash" || prog === "sh" || prog === "ps" || prog === "grep") continue;
    if (prog === "xrdp" || cmd.includes("xrdp")) {
      const display = (cmd.match(/:(\d+)/) || [])[1];
      const port = 3389;
      const listening = await portListening(port);
      const ours = cmd.includes("/tmp/ui-env-");
      if (!ours && !seenPorts.has(port)) {
        seenPorts.add(port);
        list.push({ id: "sys-" + pid, kind: "xrdp", display: display ? ":" + display : ":?", port, pid, ours, stoppable: user === process.env.USER, listening, cmd: cmd.slice(0, 110) });
      }
    }
  }
  for (let p = 3389; p <= 3399; p++) {
    if (await portListening(p) && !seenPorts.has(p)) {
      list.push({ id: "port-" + p, kind: "unknown", display: ":?", port: p, ours: false, stoppable: false, listening: true });
    }
  }
  return list;
}

// ── RDP 实例管理 ──

let rdpCreateLock: Promise<unknown> | null = null;

export function rdpInstance(id: string): RdpInstance | null {
  return loadRdpInstances()[id] || null;
}

export function rdpInstanceSync(id: string): RdpInstance | null {
  ensureInstanceTokens("rdp");
  return loadRdpInstances()[id] || null;
}

export function rdpInstances(): RdpInstance[] {
  ensureInstanceTokens("rdp");
  return Object.values(loadRdpInstances());
}

function defaultRdpInstanceId(): string {
  const ins = loadRdpInstances();
  if (ins["default"]) return "default";
  const first = Object.keys(ins)[0];
  return first || "default";
}

/** 创建/启动 RDP 实例：随机 web 端口；rdp-bridge 直连外部 RDP 服务器。
 *  id 缺省 = 首实例 "default"；已存在且真活着 → 复用（幂等）。并发 start 串行。 */
export async function rdpCreate(id: string | undefined, host: string, port: number, opts: { sysPort?: number; sysLabel?: string } = {}): Promise<RdpInstance> {
  while (rdpCreateLock) { try { await rdpCreateLock; } catch {} }
  let release!: () => void;
  rdpCreateLock = new Promise<void>((r) => { release = r as () => void; });
  try {
    const isSys = !!opts.sysPort;
    const ins = loadRdpInstances();
    const instId = id || (Object.keys(ins).length === 0 ? "default" : "r" + Date.now().toString(36));
    // 防重复：同一 RDP 目标（host:port）已有一个活实例 → 复用，别再加一个新实例（同地址开出一堆）
    if (isSys && opts.sysPort) {
      // 系统 RDP（sys-open 桥接本机端口）：同目标已有活桥 → 复用（find+await 不可用，用 for 循环）
      let dup: RdpInstance | undefined;
      for (const i of Object.values(ins)) {
        if (i.sys && i.sys.port === opts.sysPort &&
          pidAlive(i.bridgePid) && (await portListening(i.webPort))) {
          dup = i;
          break;
        }
      }
      if (dup) return dup;
    }
    if (!id && !isSys) {
      // 普通远程目标：find() callback can't be async (await in non-async arrow = ParseError,
      // and find() treats a returned Promise as truthy). Use a for-loop.
      let dup: RdpInstance | undefined;
      for (const i of Object.values(ins)) {
        if (!i.sys && i.host === host && i.port === port &&
          pidAlive(i.bridgePid) && (await portListening(i.webPort))) {
          dup = i;
          break;
        }
      }
      if (dup) return dup;
    }
    const existing = ins[instId];
    if (existing && pidAlive(existing.bridgePid) && (await portListening(existing.webPort))) {
      return existing;
    }
    if (existing && pidAlive(existing.bridgePid)) {
      try { process.kill(existing.bridgePid, "SIGTERM"); } catch {}
    }

    const webPort = await pickFreePort(6400, 6600);
    const rdpDist = findRdpDist();
    const inst: RdpInstance = {
      id: instId,
      token: genInstanceToken(),
      host: isSys ? "127.0.0.1" : host,
      port: isSys ? opts.sysPort! : port,
      webPort,
      createdAt: new Date().toISOString(),
    };
    if (isSys) inst.sys = { port: opts.sysPort!, label: opts.sysLabel || "sys" };

    const bridge = cachePath("rdp-bridge.mjs");
    if (fs.existsSync(bridge) && rdpDist) {
      // main.wasm 资产确保：异步预取到缓存目录（不阻塞桥启动；serve 时文件已在即生效），
      // 桥经 UI_ENV_RDP_WASM_CACHE 在静态目录缺 wasm 时同源回退到这份缓存
      const wasmCache = wasmCachePath(configDir);
      void ensureRdpWasm(configDir).catch(() => null);
      const pid = await safeSpawnBin("node", [bridge], {
        UI_ENV_RDP_TOKEN: rdpToken(),
        UI_ENV_BRIDGE_LOG: cachePath("logs", "rdp-bridge-crash.log"),
        UI_ENV_RDP_WEB_PORT: String(webPort),
        UI_ENV_RDP_PORT: String(inst.port),
        UI_ENV_RDP_HOST: inst.host,
        UI_ENV_RDP_DIR: rdpDist,
        UI_ENV_RDP_WASM_CACHE: fs.existsSync(path.join(rdpDist, "main.wasm")) ? "" : wasmCache,
      });
      if (pid) inst.bridgePid = pid;
    }

    ins[instId] = inst;
    saveRdpInstances(ins);
    await sleep(700);
    return inst;
  } finally {
    rdpCreateLock = null;
    release();
  }
}

export async function rdpStop(id?: string, locale?: string | null): Promise<{ ok: boolean; message: string }> {
  const ins = loadRdpInstances();
  const target = id || defaultRdpInstanceId();
  const inst = ins[target];
  if (!inst) return { ok: true, message: tr(locale, "srv.vnc.instance-missing", { id: target }) };
  if (pidAlive(inst.bridgePid)) { try { process.kill(inst.bridgePid!, "SIGTERM"); } catch {} }
  delete ins[target];
  saveRdpInstances(ins);
  return { ok: true, message: tr(locale, "srv.rdp.stopped", { id: target, host: inst.host, port: inst.port, web: inst.webPort }) };
}

async function rdpInstanceLive(inst: RdpInstance): Promise<RdpInstance & { web: boolean }> {
  const web = await portListening(inst.webPort);
  return { ...inst, web };
}

export async function rdpPrune(): Promise<number> {
  const ins = loadRdpInstances();
  let removed = 0;
  for (const [id, inst] of Object.entries(ins)) {
    const alive = pidAlive(inst.bridgePid) && (await portListening(inst.webPort));
    if (!alive) { delete ins[id]; removed++; }
  }
  if (removed) saveRdpInstances(ins);
  return removed;
}

export async function rdpList(): Promise<(RdpInstance & { web: boolean })[]> {
  return await Promise.all(rdpInstances().map(rdpInstanceLive));
}

export interface RdpState {
  host: string;
  port: number;
  webPort: number;
  webRunning: boolean;
  command: string;
  rdpDist: string | null;
  instances: (RdpInstance & { web: boolean })[];
}

export async function rdpStatus(): Promise<RdpState> {
  const live = await rdpList();
  const def = live.find((i) => i.id === "default") || live[0];
  return {
    host: def?.host ?? "127.0.0.1",
    port: def?.port ?? 3389,
    webPort: def?.webPort ?? 0,
    webRunning: def?.web ?? false,
    command: def ? `rdp-bridge 127.0.0.1:${def.webPort} → ${def.host}:${def.port}` : "无实例",
    rdpDist: findRdpDist(),
    instances: live,
  };
}

export async function rdpAction(
  action: "start" | "stop" | "status" | "list",
  opts: { id?: string; host?: string; port?: number; sysPort?: number; sysLabel?: string; locale?: string | null } = {},
): Promise<RdpState & { action: string; message?: string }> {
  if (action === "start") {
    if (!opts.host && !opts.sysPort) throw new Error(tr(opts.locale, "srv.rdp.host-required"));
    try {
      const inst = opts.sysPort
        ? await rdpCreate(opts.id, "127.0.0.1", 0, { sysPort: opts.sysPort, sysLabel: opts.sysLabel })
        : await rdpCreate(opts.id, opts.host!, opts.port ?? 3389);
      const s = await rdpStatus();
      return { ...s, action, message: tr(opts.locale, "srv.rdp.ready", { id: inst.id, host: inst.host, port: inst.port, web: inst.webPort }) };
    } catch (e) {
      const s = await rdpStatus();
      return { ...s, action, message: tr(opts.locale, "srv.any.start-failed", { error: String((e as Error).message) }) };
    }
  }
  if (action === "stop") {
    const r = await rdpStop(opts.id, opts.locale);
    const s = await rdpStatus();
    return { ...s, action, message: r.message };
  }
  if (action === "list") {
    const s = await rdpStatus();
    return { ...s, action, message: tr(opts.locale, "srv.rdp.count", { count: s.instances.length }) };
  }
  return { ...(await rdpStatus()), action };
}