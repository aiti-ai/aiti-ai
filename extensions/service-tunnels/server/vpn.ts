/**
 * VPN provider status + actions (Tailscale / EasyTier) for the extension UI.
 *
 * Tailscale is driven through its CLI (system-only tool):
 *  - status: `tailscale status --json`, `tailscale serve status --json`
 *  - actions: `tailscale up --timeout=15s` (login link), `<serve|funnel> --https=<port> off`
 * EasyTier core resolving/installation goes through the service-tunnels tool registry.
 * All commands use execFile/spawn without a shell; errors degrade to typed fields.
 */
import { execFile, spawn, type ChildProcess } from "node:child_process";
import type { ServiceTunnels } from "service-tunnels";
import { getServiceTunnels, stopExposeWithResources, removeExposeStartedAt, removeExposeInject } from "./integration.ts";

export const TAILSCALE_CLI_PORTS = [443, 8443, 10000] as const;
export type TailscaleAccessMode = "serve" | "funnel";

export interface CliResult {
  stdout: string;
  stderr: string;
  code: number;
}

export interface TailscaleServeRule {
  id: string;
  host: string;
  httpsPort: number;
  mode: TailscaleAccessMode;
  url: string;
  proxy: string | null;
  path: string;
  managed: boolean;
  tunnelName?: string;
  tunnelRunning?: boolean;
}

export interface VpnTunnelRow {
  name: string;
  type: "tailscale" | "easytier";
  running: boolean;
  url: string | null;
  target?: number;
  mode?: TailscaleAccessMode;
  httpsPort?: number;
  phoneAccess?: {
    setupUrl: string;
    phoneUrl: string;
    phonePort: number;
    gatePort: number;
    user: string | null;
    pairing: boolean;
    nodes: string[];
    networkId?: string;
  };
}

export interface TailscaleVpnStatus {
  installed: boolean;
  path: string | null;
  source: string | null;
  version: string | null;
  backendState: string;
  connected: boolean;
  needsLogin: boolean;
  stopped: boolean;
  dnsName: string | null;
  ips: string[];
  magicDnsSuffix: string | null;
  health: string[];
  authUrl: string | null;
  error: string | null;
  rules: TailscaleServeRule[];
  tunnels: VpnTunnelRow[];
}

export interface EasytierVpnStatus {
  installed: boolean;
  path: string | null;
  source: string | null;
  allowDownload: boolean;
  canInstall: boolean;
  tunnels: VpnTunnelRow[];
}

export interface VpnStatusResponse {
  tailscale: TailscaleVpnStatus;
  easytier: EasytierVpnStatus;
}

type Runner = (bin: string, args: string[], timeoutMs: number) => Promise<CliResult>;

export function runCli(bin: string, args: string[], timeoutMs = 4_000): Promise<CliResult> {
  return new Promise((resolve) => {
    execFile(
      bin,
      args,
      { timeout: timeoutMs, maxBuffer: 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const e = err as (NodeJS.ErrnoException & { code?: number | string }) | null;
        const code = e ? (typeof e.code === "number" ? e.code : 1) : 0;
        resolve({
          stdout: String(stdout ?? ""),
          stderr: String(stderr ?? "") || (e ? String(e.message || "") : ""),
          code,
        });
      },
    );
  });
}

export interface ParsedTailscaleStatus {
  backendState: string;
  authUrl: string | null;
  dnsName: string | null;
  ips: string[];
  magicDnsSuffix: string | null;
  health: string[];
}

export function parseTailscaleStatus(raw: string): ParsedTailscaleStatus {
  let obj: Record<string, unknown> = {};
  try {
    const v = JSON.parse(raw || "{}");
    if (v && typeof v === "object" && !Array.isArray(v)) obj = v as Record<string, unknown>;
  } catch {
    throw new Error("tailscale status returned invalid JSON");
  }
  const self = (obj.Self && typeof obj.Self === "object" ? obj.Self : {}) as Record<string, unknown>;
  const backendState = typeof obj.BackendState === "string" && obj.BackendState ? obj.BackendState : "Unknown";
  const dnsRaw = typeof self.DNSName === "string" ? self.DNSName.trim().replace(/\.+$/, "").toLowerCase() : "";
  const ips = Array.isArray(self.TailscaleIPs)
    ? self.TailscaleIPs.filter((x): x is string => typeof x === "string" && x.length > 0)
    : [];
  const health = Array.isArray(obj.Health) ? obj.Health.filter((x): x is string => typeof x === "string") : [];
  const auth = typeof obj.AuthURL === "string" && obj.AuthURL.trim() ? obj.AuthURL.trim() : null;
  return {
    backendState,
    authUrl: auth,
    dnsName: dnsRaw || null,
    ips,
    magicDnsSuffix: typeof obj.MagicDNSSuffix === "string" && obj.MagicDNSSuffix ? obj.MagicDNSSuffix : null,
    health,
  };
}

export function parseTailscaleVersion(raw: string): string | null {
  const m = /\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/.exec(raw || "");
  return m ? m[1]! : null;
}

function parseWebHandler(handlers: unknown): { path: string; proxy: string | null } {
  if (!handlers || typeof handlers !== "object" || Array.isArray(handlers)) return { path: "/", proxy: null };
  const entries = Object.entries(handlers as Record<string, unknown>);
  const root = entries.find(([path]) => path === "/");
  const pick = root ?? entries[0];
  if (!pick) return { path: "/", proxy: null };
  const [path, val] = pick;
  const rec = (val && typeof val === "object" ? val : {}) as Record<string, unknown>;
  const proxy = typeof rec.Proxy === "string" && rec.Proxy.trim() ? rec.Proxy.trim() : null;
  return { path, proxy };
}

/** Parse `tailscale serve status --json` into serve/funnel rules. */
export function parseServeRules(raw: string, status?: Pick<ParsedTailscaleStatus, "dnsName"> | null): TailscaleServeRule[] {
  if (!raw.trim()) return [];
  let obj: Record<string, unknown>;
  try {
    const v = JSON.parse(raw);
    if (!v || typeof v !== "object" || Array.isArray(v)) return [];
    obj = v as Record<string, unknown>;
  } catch {
    return [];
  }
  const web = (obj.Web && typeof obj.Web === "object" && !Array.isArray(obj.Web) ? obj.Web : {}) as Record<string, unknown>;
  const allow = (obj.AllowFunnel && typeof obj.AllowFunnel === "object" && !Array.isArray(obj.AllowFunnel) ? obj.AllowFunnel : {}) as Record<string, unknown>;
  const fallbackHost = status?.dnsName ?? "";
  const out: TailscaleServeRule[] = [];
  for (const [key, val] of Object.entries(web)) {
    const m = /^(.*):(\d+)$/.exec(key);
    const host = (m ? m[1]! : key || fallbackHost).toLowerCase();
    const httpsPort = m ? Number(m[2]) : 443;
    if (!host || !Number.isInteger(httpsPort)) continue;
    const rec = (val && typeof val === "object" ? val : {}) as Record<string, unknown>;
    const { path, proxy } = parseWebHandler(rec.Handlers);
    const isFunnel = allow[key] === true || allow[`${host}:${httpsPort}`] === true;
    const mode: TailscaleAccessMode = isFunnel ? "funnel" : "serve";
    const portSuffix = httpsPort === 443 ? "" : `:${httpsPort}`;
    const pathSuffix = path === "/" ? "" : path;
    out.push({
      id: `${host}:${httpsPort}${path === "/" ? "" : path}`,
      host,
      httpsPort,
      mode,
      url: `https://${host}${portSuffix}${pathSuffix}`,
      proxy,
      path,
      managed: false,
    });
  }
  return out;
}

function toolPathFromList(toolStatus: unknown, name: string): { path: string | null; source: string | null } | null {
  if (!Array.isArray(toolStatus)) return null;
  const row = toolStatus.find((t) => t && typeof t === "object" && (t as { name?: unknown }).name === name) as
    | { path?: unknown; source?: unknown }
    | undefined;
  if (!row) return null;
  return {
    path: typeof row.path === "string" && row.path ? row.path : null,
    source: typeof row.source === "string" && row.source ? row.source : null,
  };
}

function resolveToolInfo(st: ServiceTunnels, name: string, toolStatus: unknown): { path: string | null; source: string | null } {
  const fromList = toolPathFromList(toolStatus, name);
  if (fromList?.path) return fromList;
  let path: string | null = null;
  try {
    const tools = st.tools as unknown as { resolve?: (n: string) => string | null };
    path = typeof tools.resolve === "function" ? tools.resolve(name) : null;
  } catch {
    path = null;
  }
  if (path) {
    const source = fromList?.source ?? (path.includes("/bin/") || path.includes("\\") ? "path" : null);
    return { path, source };
  }
  return fromList ?? { path: null, source: null };
}

function tunnelRows(st: ServiceTunnels, type: "tailscale" | "easytier"): VpnTunnelRow[] {
  try {
    const infos = st.tunnels.list() as unknown as Array<Record<string, unknown>>;
    const cfgs = typeof (st.tunnels as { configs?: () => unknown[] }).configs === "function"
      ? (st.tunnels.configs() as unknown as Array<Record<string, unknown>>)
      : [];
    const cfgByName = new Map(cfgs.map((c) => [String(c.name ?? ""), c]));
    const out: VpnTunnelRow[] = [];
    for (const info of infos) {
      if (info.type !== type) continue;
      const name = String(info.name ?? "");
      const cfg = cfgByName.get(name);
      const ext = (info.external && typeof info.external === "object" ? info.external : {}) as Record<string, unknown>;
      const httpsPort = Number(ext.httpsPort ?? cfg?.httpsPort ?? 0) || undefined;
      const modeRaw = String(ext.mode ?? cfg?.access ?? "");
      const row: VpnTunnelRow = {
        name,
        type,
        running: info.running === true,
        url: typeof info.url === "string" ? info.url : null,
      };
      const target = Number(info.target ?? cfg?.target ?? 0);
      if (target > 0) row.target = target;
      if (httpsPort) row.httpsPort = httpsPort;
      if (modeRaw === "serve" || modeRaw === "funnel") row.mode = modeRaw;
      const pa = info.phoneAccess as VpnTunnelRow["phoneAccess"] | undefined;
      if (pa && typeof pa.setupUrl === "string") row.phoneAccess = pa;
      out.push(row);
    }
    return out;
  } catch {
    return [];
  }
}

/** True when a running panel-managed tailscale tunnel owns this Serve/Funnel rule. */
function tunnelMatchesRule(t: VpnTunnelRow, httpsPort: number, mode?: TailscaleAccessMode): boolean {
  return t.running && t.httpsPort === httpsPort && (!mode || !t.mode || t.mode === mode);
}

export interface VpnStatusOptions {
  toolStatus?: unknown;
  allowDownload?: boolean;
  run?: Runner;
  now?: () => number;
}

const versionCache = new Map<string, { at: number; version: string | null }>();

async function readVersion(run: Runner, bin: string, args: string[], now: () => number): Promise<string | null> {
  const key = `${bin}|${args.join(" ")}`;
  const hit = versionCache.get(key);
  if (hit && now() - hit.at < 60_000) return hit.version;
  try {
    const res = await run(bin, args, 2_000);
    const version = res.code === 0 ? parseTailscaleVersion(res.stdout || res.stderr) : null;
    versionCache.set(key, { at: now(), version });
    return version;
  } catch {
    versionCache.set(key, { at: now(), version: null });
    return null;
  }
}

// Pending login process (only one at a time; `--timeout=15s` bounds it).
let loginChild: ChildProcess | null = null;
let loginAuthUrl: string | null = null;
let loginStartedAt = 0;

export interface TailscaleLoginResult {
  ok: boolean;
  pending: boolean;
  authUrl: string | null;
  message?: string;
}

function extractLoginUrl(text: string): string | null {
  const m = /https?:\/\/[^\s"'<>]+/.exec(text);
  if (!m) return null;
  return m[0].replace(/[),.;]+$/, "");
}

export async function startTailscaleLogin(st: ServiceTunnels, opts?: { resolveTool?: (name: string) => string | null; now?: () => number }): Promise<TailscaleLoginResult> {
  if (loginChild && loginChild.exitCode === null && !loginChild.killed) {
    return { ok: true, pending: true, authUrl: loginAuthUrl };
  }
  const resolved = opts?.resolveTool ? opts.resolveTool("tailscale") : resolveToolInfo(st, "tailscale", undefined).path;
  if (!resolved) throw new Error("Tailscale CLI is not installed (install Tailscale or set toolPaths.tailscale)");
  loginAuthUrl = null;
  loginStartedAt = opts?.now ? opts.now() : Date.now();

  return await new Promise<TailscaleLoginResult>((resolve, reject) => {
    let settled = false;
    let buffer = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    const child = spawn(resolved, ["up", "--timeout=15s"], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    loginChild = child;
    const finish = (r: TailscaleLoginResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const fail = (err: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err instanceof Error ? err : new Error(String(err)));
    };
    const onData = (chunk: Buffer) => {
      buffer = (buffer + chunk.toString()).slice(-8000);
      const url = extractLoginUrl(buffer);
      if (url) {
        loginAuthUrl = url;
        finish({ ok: true, pending: true, authUrl: url });
      }
    };
    child.stdout?.on("data", onData);
    child.stderr?.on("data", onData);
    child.once("error", (err) => {
      if (loginChild === child) loginChild = null;
      fail(err);
    });
    child.once("exit", (code) => {
      if (loginChild === child) loginChild = null;
      if (settled) return;
      const out = buffer.trim();
      if (code === 0) {
        finish({ ok: true, pending: false, authUrl: null, message: out || undefined });
        return;
      }
      const url = extractLoginUrl(buffer);
      if (url) {
        loginAuthUrl = url;
        finish({ ok: true, pending: true, authUrl: url });
        return;
      }
      fail(new Error(`tailscale up failed${out ? `: ${out.slice(-600)}` : ` (exit ${code ?? 1})`}`));
    });
    // Return as soon as a login URL appears; if none appears, let the CLI's own timeout bound it.
    timer = setTimeout(() => {
      finish({ ok: true, pending: true, authUrl: loginAuthUrl, message: loginAuthUrl ? undefined : "Waiting for Tailscale login URL…" });
    }, 4_500);
    void loginStartedAt;
  });
}

/**
 * Disconnect this machine from the tailnet (`tailscale down`): tailscaled stops
 * forwarding and the backend state becomes Stopped; sign-in prefs are kept, so
 * a later `tailscale up` reconnects without logging in again.
 */
export async function stopTailscale(st: ServiceTunnels, opts?: { resolveTool?: (name: string) => string | null }): Promise<{ ok: true }> {
  const bin = opts?.resolveTool ? opts.resolveTool("tailscale") : resolveToolInfo(st, "tailscale", undefined).path;
  if (!bin) throw new Error("Tailscale CLI is not installed");
  const res = await runCli(bin, ["down"], 15_000);
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || "").trim().slice(-600);
    throw new Error(`tailscale down failed${detail ? `: ${detail}` : ` (exit ${res.code})`}`);
  }
  return { ok: true };
}

export function pendingTailscaleLogin(): { pending: boolean; authUrl: string | null; startedAt: number } {
  return {
    pending: !!(loginChild && loginChild.exitCode === null && !loginChild.killed),
    authUrl: loginAuthUrl,
    startedAt: loginStartedAt,
  };
}

export async function readVpnStatus(st: ServiceTunnels, opts: VpnStatusOptions = {}): Promise<VpnStatusResponse> {
  const run = opts.run ?? runCli;
  const now = opts.now ?? (() => Date.now());
  const tsTool = resolveToolInfo(st, "tailscale", opts.toolStatus);
  const etTool = resolveToolInfo(st, "easytier", opts.toolStatus);
  const allowDownload = opts.allowDownload ?? (() => {
    try { return st.tools.allowDownload() !== false; } catch { return true; }
  })();
  const tsTunnels = tunnelRows(st, "tailscale");
  const etTunnels = tunnelRows(st, "easytier");
  const pending = pendingTailscaleLogin();

  let tailscale: TailscaleVpnStatus;
  if (!tsTool.path) {
    tailscale = {
      installed: false,
      path: null,
      source: tsTool.source,
      version: null,
      backendState: "NotInstalled",
      connected: false,
      needsLogin: false,
      stopped: false,
      dnsName: null,
      ips: [],
      magicDnsSuffix: null,
      health: [],
      authUrl: null,
      error: null,
      rules: [],
      tunnels: tsTunnels,
    };
  } else {
    const [version, statusRes, serveRes] = await Promise.all([
      readVersion(run, tsTool.path, ["version"], now),
      run(tsTool.path, ["status", "--json"], 4_000).catch((e) => ({ stdout: "", stderr: String(e), code: 1 }) as CliResult),
      run(tsTool.path, ["serve", "status", "--json"], 4_000).catch((e) => ({ stdout: "", stderr: String(e), code: 1 }) as CliResult),
    ]);
    let parsed: ParsedTailscaleStatus;
    let err: string | null = null;
    if (statusRes.code !== 0) {
      err = (statusRes.stderr || statusRes.stdout || `tailscale status failed (${statusRes.code})`).trim().slice(-600);
      parsed = { backendState: "Unknown", authUrl: null, dnsName: null, ips: [], magicDnsSuffix: null, health: [] };
    } else {
      try {
        parsed = parseTailscaleStatus(statusRes.stdout);
      } catch (e) {
        err = e instanceof Error ? e.message : String(e);
        parsed = { backendState: "Unknown", authUrl: null, dnsName: null, ips: [], magicDnsSuffix: null, health: [] };
      }
    }
    const rules = parseServeRules(serveRes.code === 0 ? serveRes.stdout : "", parsed);
    for (const rule of rules) {
      const managed = tsTunnels.find((t) => tunnelMatchesRule(t, rule.httpsPort, rule.mode));
      if (managed) {
        rule.managed = true;
        rule.tunnelName = managed.name;
        rule.tunnelRunning = managed.running;
      }
    }
    if (pending.pending) {
      if (pending.authUrl) parsed.authUrl = pending.authUrl;
    }
    tailscale = {
      installed: true,
      path: tsTool.path,
      source: tsTool.source,
      version,
      backendState: parsed.backendState,
      connected: parsed.backendState === "Running",
      needsLogin: parsed.backendState === "NeedsLogin",
      stopped: parsed.backendState === "Stopped" || parsed.backendState === "NoState",
      dnsName: parsed.dnsName,
      ips: parsed.ips,
      magicDnsSuffix: parsed.magicDnsSuffix,
      health: parsed.health,
      authUrl: pending.pending ? (pending.authUrl ?? parsed.authUrl) : parsed.authUrl,
      error: err,
      rules,
      tunnels: tsTunnels,
    };
  }

  const easytier: EasytierVpnStatus = {
    installed: !!etTool.path,
    path: etTool.path,
    source: etTool.source,
    allowDownload,
    canInstall: !etTool.path && allowDownload,
    tunnels: etTunnels,
  };
  return { tailscale, easytier };
}

export async function stopTailscaleRule(
  st: ServiceTunnels,
  httpsPort: number,
  mode: TailscaleAccessMode,
  opts?: { resolveTool?: (name: string) => string | null },
): Promise<{ ok: true; kind: "managed" | "external"; tunnelName?: string; output?: string }> {
  if (!TAILSCALE_CLI_PORTS.includes(httpsPort as (typeof TAILSCALE_CLI_PORTS)[number])) {
    throw new Error(`invalid Tailscale HTTPS port: ${httpsPort} (expected 443, 8443 or 10000)`);
  }
  if (mode !== "serve" && mode !== "funnel") throw new Error(`invalid Tailscale mode: ${String(mode)}`);
  const managed = tunnelRows(st, "tailscale").find((t) => tunnelMatchesRule(t, httpsPort, mode));
  if (managed) {
    await stopExposeWithResources(managed.name);
    try { removeExposeStartedAt(managed.name); } catch { /* ignore */ }
    try { removeExposeInject(managed.name); } catch { /* ignore */ }
    return { ok: true, kind: "managed", tunnelName: managed.name };
  }
  const bin = opts?.resolveTool ? opts.resolveTool("tailscale") : resolveToolInfo(st, "tailscale", undefined).path;
  if (!bin) throw new Error("Tailscale CLI is not installed");
  const res = await runCli(bin, [mode, `--https=${httpsPort}`, "off"], 15_000);
  if (res.code !== 0) {
    const detail = (res.stderr || res.stdout || "").trim().slice(-600);
    throw new Error(`tailscale ${mode} off failed${detail ? `: ${detail}` : ` (exit ${res.code})`}`);
  }
  return { ok: true, kind: "external", output: (res.stdout || res.stderr || "").trim() || undefined };
}

export async function installEasytierCore(st: ServiceTunnels): Promise<{ ok: true; path: string }> {
  let allow = true;
  try { allow = st.tools.allowDownload() !== false; } catch { /* keep default */ }
  if (!allow) throw new Error("EasyTier core is missing and online tool downloads are disabled");
  const p = await st.tools.ensure("easytier");
  if (!p) throw new Error("EasyTier core installation did not produce a binary");
  return { ok: true, path: p };
}

export async function stopVpnTunnel(st: ServiceTunnels, name: string): Promise<{ ok: true; stopped: string }> {
  const key = String(name || "").trim();
  if (!key) throw new Error("tunnel name required");
  const allowed = tunnelRows(st, "tailscale").some((t) => t.name === key) || tunnelRows(st, "easytier").some((t) => t.name === key);
  if (!allowed) throw new Error(`not a VPN tunnel: ${key}`);
  await stopExposeWithResources(key);
  try { removeExposeStartedAt(key); } catch { /* ignore */ }
  try { removeExposeInject(key); } catch { /* ignore */ }
  return { ok: true, stopped: key };
}

export { getServiceTunnels };
