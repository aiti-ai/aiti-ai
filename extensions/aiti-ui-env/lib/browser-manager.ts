/**
 * browser-manager — browser catalog + user-triggered Playwright browser downloads.
 *
 * The picker/modal shows installed system browsers (Edge/Chrome/Chromium) and the
 * Playwright cache (Chromium / Firefox). Downloads are explicit user actions:
 * spawn the Playwright CLI with the region-adaptive source (explicit env →
 * aiti-mcp-install-source profile → official/npmmirror latency probe), publish
 * progress on the event bus, support cancel. No startup prewarm / no polling.
 */
import { spawn } from "node:child_process";
import { accessSync, constants as fsConstants, existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { basename, delimiter, dirname, join, parse as parsePath, resolve as resolvePath } from "node:path";
import { homedir } from "node:os";
import { agentDir as resolveAgentDir } from "@aiti-ai/ext-shared/paths";
import {
  detectSystemBrowsers,
  playwrightCachedExecutableFor,
  readBrowserSettings,
  type BrowserFamily,
  type SystemBrowserKind,
} from "@aiti-ai/ext-shared/browser-env";

export type BrowserInstallKind = "chromium" | "firefox";
export const BROWSER_INSTALL_TOPIC = "aiti-ui-env:browser-install";
const CN_MIRROR_HOST = "https://cdn.npmmirror.com/binaries/playwright";
const OFFICIAL_HOST = "";
const PROBE_TIMEOUT_MS = 2500;

export interface BrowserInstallState {
  kind: BrowserInstallKind;
  state: "idle" | "running" | "done" | "error" | "canceled";
  startedAt?: number;
  updatedAt: number;
  message?: string;
  error?: string;
  host?: string;
  output?: string;
}

interface ServicesLike {
  get?: (key: string) => unknown;
  provide?: (key: string, impl: unknown) => unknown;
}

interface InstallRuntime {
  states: Record<BrowserInstallKind, BrowserInstallState>;
  children: Partial<Record<BrowserInstallKind, import("node:child_process").ChildProcess>>;
  cancel: Partial<Record<BrowserInstallKind, boolean>>;
}

const RUNTIME_KEY = Symbol.for("pi-web:aiti-ui-env-browser-install");

function runtime(): InstallRuntime {
  const g = globalThis as unknown as Record<symbol, InstallRuntime | undefined>;
  if (!g[RUNTIME_KEY]) {
    const now = Date.now();
    g[RUNTIME_KEY] = {
      states: {
        chromium: { kind: "chromium", state: "idle", updatedAt: now },
        firefox: { kind: "firefox", state: "idle", updatedAt: now },
      },
      children: {},
      cancel: {},
    };
  }
  return g[RUNTIME_KEY] as InstallRuntime;
}

function publish(kind: BrowserInstallKind, state: BrowserInstallState, services?: ServicesLike | null): void {
  try {
    const svc = (services?.get?.("aiti-event-bus.publish-local") ?? services?.get?.("aiti-event-bus.publish")) as
      | { publish?: (topic: string, data: Record<string, unknown>) => void }
      | undefined;
    svc?.publish?.(BROWSER_INSTALL_TOPIC, { kind, ...state, ts: Date.now() });
  } catch {
    /* event bus absent — the modal still reads state on open */
  }
}

function setState(next: BrowserInstallState, services?: ServicesLike | null): BrowserInstallState {
  const rt = runtime();
  rt.states[next.kind] = next;
  publish(next.kind, next, services);
  return next;
}

export function getInstallState(kind: BrowserInstallKind): BrowserInstallState {
  return runtime().states[kind];
}

export function installStates(): Record<BrowserInstallKind, BrowserInstallState> {
  const rt = runtime();
  return { chromium: rt.states.chromium, firefox: rt.states.firefox };
}

function resolvePlaywrightPkg(): { dir: string; version: string } | null {
  try {
    const req = createRequire(import.meta.url);
    const pkgPath = req.resolve("playwright/package.json");
    const version = String((JSON.parse(readFileSync(pkgPath, "utf8")) as { version?: string }).version || "");
    return { dir: dirname(pkgPath), version };
  } catch {
    return null;
  }
}

async function playwrightExecutablePath(kind: BrowserInstallKind): Promise<string | null> {
  try {
    const pw = await import("playwright");
    const browserType = (pw as unknown as Record<string, { executablePath?: () => string } | undefined>)[kind];
    const exe = browserType?.executablePath?.() || null;
    return exe;
  } catch {
    return null;
  }
}

function resolveNodeBin(env: NodeJS.ProcessEnv): string {
  const explicit = String(env.PI_WEB_NODE_BIN || "").trim();
  if (explicit && existsSync(explicit)) return explicit;
  if (!process.versions.bun) return process.execPath;
  const name = process.platform === "win32" ? "node.exe" : "node";
  for (const dir of String(env.PATH || "").split(delimiter)) {
    if (!dir) continue;
    const candidate = join(dir, name);
    if (existsSync(candidate)) return candidate;
  }
  return process.execPath;
}

function hostLabel(host: string): string {
  if (!host) return "official";
  try { return new URL(host).host; } catch { return host; }
}

async function probeHost(host: string): Promise<number | null> {
  const base = host || "https://cdn.playwright.dev";
  const started = Date.now();
  try {
    const res = await fetch(base.replace(/\/+$/, "") + "/", { method: "GET", redirect: "follow", signal: AbortSignal.timeout(PROBE_TIMEOUT_MS) });
    await res.arrayBuffer().catch(() => undefined);
    return Date.now() - started;
  } catch {
    return null;
  }
}

function explicitHost(env: NodeJS.ProcessEnv): string | null {
  const raw = env.AITI_BROWSER_DOWNLOAD_HOST ?? env.PLAYWRIGHT_DOWNLOAD_HOST ?? env.PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST ?? "";
  const value = String(raw || "").trim();
  if (!value) return null;
  try {
    const parsed = new URL(value);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") return value.replace(/\/+$/, "");
  } catch { /* invalid explicit override falls back to auto */ }
  return null;
}

async function candidateHosts(services?: ServicesLike | null, env: NodeJS.ProcessEnv = process.env): Promise<string[]> {
  const explicit = explicitHost(env);
  if (explicit) return [explicit];
  // Reuse the existing MCP install-source probe when that extension is present.
  try {
    const svc = services?.get?.("aiti-mcp-install-source.mcp.install-source") as { resolve?: () => Promise<{ mode?: string; playwrightDownloadHost?: string }> } | undefined;
    const profile = await svc?.resolve?.();
    if (profile?.mode === "cn" && profile.playwrightDownloadHost) return [profile.playwrightDownloadHost, OFFICIAL_HOST];
    if (profile?.mode === "official") return [OFFICIAL_HOST, CN_MIRROR_HOST];
  } catch { /* fall through to own probe */ }
  const [officialMs, mirrorMs] = await Promise.all([probeHost(OFFICIAL_HOST), probeHost(CN_MIRROR_HOST)]);
  if (mirrorMs !== null && (officialMs === null || mirrorMs < officialMs)) return [CN_MIRROR_HOST, OFFICIAL_HOST];
  return [OFFICIAL_HOST, CN_MIRROR_HOST];
}

/** Candidate Playwright CLI paths bundled with installed @playwright/mcp packages
 *  (npx cache + global npm roots). Each MCP revision needs its own Firefox build. */
function findMcpPlaywrightClis(env: NodeJS.ProcessEnv = process.env): string[] {
  const out: string[] = [];
  const home = env.HOME || env.USERPROFILE || "";
  const roots: string[] = [];
  const npx = home ? join(home, ".npm", "_npx") : "";
  if (npx) {
    try {
      for (const entry of readdirSync(npx)) {
        roots.push(join(npx, entry, "node_modules"));
      }
    } catch { /* no npx cache */ }
  }
  if (home) {
    try {
      for (const entry of readdirSync(join(home, ".nvm", "versions", "node"))) {
        roots.push(join(home, ".nvm", "versions", "node", entry, "lib", "node_modules"));
      }
    } catch { /* not nvm */ }
    roots.push(join(home, ".npm-global", "lib", "node_modules"), join(home, ".local", "lib", "node_modules"));
  }
  roots.push("/usr/local/lib/node_modules", "/usr/lib/node_modules");
  if (env.APPDATA) roots.push(join(env.APPDATA, "npm", "node_modules"));
  const dir = String(env.PLAYWRIGHT_MCP_DIR || "").trim();
  if (dir) roots.push(dir);
  const seen = new Set<string>();
  for (const root of roots) {
    const candidates = [
      join(root, "@playwright", "mcp", "node_modules", "playwright-core", "cli.js"),
      join(root, "playwright-core", "cli.js"),
    ];
    for (const cli of candidates) {
      if (seen.has(cli) || !existsSync(cli)) continue;
      seen.add(cli);
      out.push(cli);
    }
  }
  return out;
}

/** Install the Firefox build matching each detected Playwright MCP's own Playwright
 *  (MCP pins patched Firefox revisions; the generic 1.63 build does not drive it). */
async function installMcpFirefox(
  host: string,
  env: NodeJS.ProcessEnv,
  log: (m: string) => void,
): Promise<{ attempted: number; installed: number; errors: string[] }> {
  const clis = findMcpPlaywrightClis(env);
  let installed = 0;
  const errors: string[] = [];
  for (const cli of clis) {
    // Older Playwright MCP builds ship a CLI without --no-progress/--no-remove.
    const res = await runPlaywrightInstall("firefox", cli, host, env, undefined, (line) => log(line), true);
    if (res.code === 0) installed += 1;
    else errors.push(`${cli}: ${(res.output || "").trim().split(/\r?\n/).slice(-1)[0]?.slice(0, 160) || `exit ${res.code}`}`);
  }
  return { attempted: clis.length, installed, errors };
}

function runPlaywrightInstall(
  kind: BrowserInstallKind,
  cli: string,
  host: string,
  env: NodeJS.ProcessEnv,
  services?: ServicesLike | null,
  onOutput?: (text: string) => void,
  minimalArgs = false,
): Promise<{ code: number; output: string; canceled: boolean }> {
  return new Promise((resolveDone) => {
    const childEnv: NodeJS.ProcessEnv = { ...env };
    if (host) {
      childEnv.PLAYWRIGHT_DOWNLOAD_HOST = host;
      if (!childEnv.PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT) childEnv.PLAYWRIGHT_DOWNLOAD_CONNECTION_TIMEOUT = "30000";
    } else {
      delete childEnv.PLAYWRIGHT_DOWNLOAD_HOST;
      delete childEnv.PLAYWRIGHT_CHROMIUM_DOWNLOAD_HOST;
      delete childEnv.PLAYWRIGHT_FIREFOX_DOWNLOAD_HOST;
    }
    let child;
    try {
      const args = minimalArgs ? [cli, "install", kind] : [cli, "install", kind, "--no-progress", "--no-remove"];
      child = spawn(resolveNodeBin(childEnv), args, {
        env: childEnv,
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (e) {
      resolveDone({ code: -1, output: String((e as Error)?.message || e), canceled: false });
      return;
    }
    runtime().children[kind] = child;
    let output = "";
    const collect = (chunk: Buffer) => {
      const text = chunk.toString();
      output = (output + text).slice(-6000);
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (trimmed) onOutput?.(trimmed.slice(0, 300));
      }
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    let settled = false;
    const finish = (code: number) => {
      if (settled) return;
      settled = true;
      delete runtime().children[kind];
      resolveDone({ code, output, canceled: runtime().cancel[kind] === true });
    };
    child.once("error", (e) => { output = (output + "\n" + String((e as Error)?.message || e)).slice(-6000); finish(-1); });
    child.once("close", (code) => finish(code ?? 1));
  });
}

export async function startBrowserInstall(kind: BrowserInstallKind, services?: ServicesLike | null): Promise<BrowserInstallState> {
  if (kind !== "chromium" && kind !== "firefox") throw new Error("kind must be chromium or firefox");
  const rt = runtime();
  if (rt.states[kind].state === "running") return rt.states[kind];
  const pkg = resolvePlaywrightPkg();
  if (!pkg) {
    const failed = setState({
      kind, state: "error", updatedAt: Date.now(),
      error: "playwright package is not installed in this pi-web deployment",
    }, services);
    return failed;
  }
  const cli = join(pkg.dir, "cli.js");
  if (!existsSync(cli)) {
    const failed = setState({ kind, state: "error", updatedAt: Date.now(), error: `playwright CLI missing: ${cli}` }, services);
    return failed;
  }
  rt.cancel[kind] = false;
  const startedAt = Date.now();
  setState({ kind, state: "running", startedAt, updatedAt: startedAt, message: "starting download" }, services);
  void (async () => {
    const hosts = await candidateHosts(services);
    let lastOutput = "";
    for (const host of hosts) {
      if (rt.cancel[kind]) break;
      setState({ kind, state: "running", startedAt, updatedAt: Date.now(), host: hostLabel(host), message: `downloading via ${hostLabel(host)}` }, services);
      const res = await runPlaywrightInstall(kind, cli, host, process.env, services, (line) => {
        const cur = runtime().states[kind];
        if (cur.state !== "running") return;
        runtime().states[kind] = { ...cur, updatedAt: Date.now(), message: line };
        publish(kind, runtime().states[kind], services);
      });
      lastOutput = res.output || lastOutput;
      if (res.canceled || rt.cancel[kind]) {
        setState({ kind, state: "canceled", startedAt, updatedAt: Date.now(), host: hostLabel(host), message: "canceled" }, services);
        rt.cancel[kind] = false;
        return;
      }
      if (res.code === 0) {
        const exe = await playwrightExecutablePath(kind);
        const ok = !!exe && existsSync(exe);
        if (ok) {
          let extra = "";
          if (kind === "firefox") {
            // Playwright MCP pins its own patched Firefox revision; install it too
            // when an MCP package is present in the npx/global caches.
            const fps = await installMcpFirefox(host, process.env, (line) => {
              const cur = runtime().states[kind];
              if (cur.state !== "running") return;
              runtime().states[kind] = { ...cur, updatedAt: Date.now(), message: line };
              publish(kind, runtime().states[kind], services);
            });
            if (fps.attempted > 0) {
              extra = `; MCP Firefox: ${fps.installed}/${fps.attempted}${fps.errors.length ? ` (${fps.errors[0]})` : ""}`;
            }
          }
          const done = setState({ kind, state: "done", startedAt, updatedAt: Date.now(), host: hostLabel(host), message: `installed: ${exe}${extra}` }, services);
          return;
        }
        lastOutput = `playwright install exited 0 but executable is missing${exe ? `: ${exe}` : ""}`;
      }
      const brief = lastOutput.trim().split(/\r?\n/).slice(-2).join(" | ").slice(0, 240);
      runtime().states[kind] = { ...runtime().states[kind], updatedAt: Date.now(), message: `failed via ${hostLabel(host)}: ${brief}` };
      publish(kind, runtime().states[kind], services);
    }
    const canceled = rt.cancel[kind] === true;
    rt.cancel[kind] = false;
    if (canceled) {
      setState({ kind, state: "canceled", startedAt, updatedAt: Date.now(), message: "canceled" }, services);
      return;
    }
    setState({
      kind, state: "error", startedAt, updatedAt: Date.now(),
      error: `Playwright ${kind} download failed: ${lastOutput.trim().slice(-600) || "all sources failed"}`,
    }, services);
  })();
  return rt.states[kind];
}

export function cancelBrowserInstall(kind: BrowserInstallKind): BrowserInstallState {
  const rt = runtime();
  if (kind !== "chromium" && kind !== "firefox") throw new Error("kind must be chromium or firefox");
  if (rt.states[kind].state !== "running") return rt.states[kind];
  rt.cancel[kind] = true;
  try { rt.children[kind]?.kill("SIGTERM"); } catch { /* already gone */ }
  const timer = setTimeout(() => { try { rt.children[kind]?.kill("SIGKILL"); } catch { /* gone */ } }, 3000);
  (timer as { unref?: () => void }).unref?.();
  return { ...rt.states[kind], message: "canceling" };
}

export interface BrowserCompatibility {
  compatible: boolean;
  level: "ok" | "warn" | "error";
  requiredVersion?: string | null;
  message?: string;
  code?: string;
}

export interface BrowserCatalogEntry {
  id: BrowserInstallKind | "msedge" | "chrome" | "system-chromium";
  label: string;
  family: "chromium" | "firefox";
  source: "system" | "playwright";
  installed: boolean;
  path: string | null;
  downloadable: boolean;
  url?: string;
  version: string | null;
  requiredVersion?: string | null;
  compatible: boolean;
  warning?: string;
  compatCode?: string;
}

export interface DetectedSystemBrowser {
  kind: SystemBrowserKind;
  label: string;
  family: "chromium" | "firefox";
  path: string;
  version: string | null;
  requiredVersion?: string | null;
  compatible: boolean;
  warning?: string;
  compatCode?: string;
  url?: string;
}

export interface CustomBrowserInfo {
  id: string;
  label: string;
  path: string;
  family: BrowserFamily;
  version: string | null;
  requiredVersion?: string | null;
  compatible: boolean;
  warning?: string;
  compatCode?: string;
}

export interface McpFirefoxRequirement {
  revision: string;
  browserVersion: string;
  mcpVersions: string[];
  executablePath: string | null;
  installed: boolean;
}

export interface PlaywrightRequirements {
  available: boolean;
  version: string | null;
  chromium: { version: string | null; revision: string | null; installed: boolean; path: string | null };
  firefox: {
    version: string | null;
    revision: string | null;
    installed: boolean;
    path: string | null;
    requiredVersion: string | null;
  };
  mcpFirefox: McpFirefoxRequirement[];
}

export const MIN_SYSTEM_CHROMIUM_MAJOR = 120;
const VERSION_PROBE_TIMEOUT_MS = 5000;

/** Extract the first dotted version number from probe text. */
export function parseBrowserVersion(text: string): string | null {
  const m = /(\d+\.\d+(?:\.\d+){0,3})/.exec(String(text || ""));
  return m ? m[1] : null;
}

export function browserMajorVersion(version: string | null | undefined): number | null {
  const m = /^(\d+)/.exec(String(version || "").trim());
  return m ? Number(m[1]) : null;
}

function isExecutableFile(path: string): boolean {
  try {
    const st = statSync(path);
    if (!st.isFile()) return false;
    if (process.platform === "win32") return /\.(exe|cmd|bat)$/i.test(path);
    accessSync(path, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Query a browser executable's version without shell execution. On Windows the
 *  PE version resource is read through PowerShell (browser binaries are GUI-subsystem
 *  and do not reliably print --version to a console). */
export function probeBrowserVersion(executablePath: string): Promise<{ version: string | null; output: string }> {
  return new Promise((resolveResult) => {
    let child;
    try {
      if (process.platform === "win32") {
        const escaped = executablePath.replace(/'/g, "''");
        const script = `$v=(Get-Item -LiteralPath '${escaped}' -ErrorAction Stop).VersionInfo; if ($v.ProductVersion) { $v.ProductVersion } elseif ($v.FileVersion) { $v.FileVersion }`;
        child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      } else {
        child = spawn(executablePath, ["--version"], {
          stdio: ["ignore", "pipe", "pipe"],
          windowsHide: true,
        });
      }
    } catch (e) {
      resolveResult({ version: null, output: String((e as Error)?.message || e) });
      return;
    }
    let output = "";
    const collect = (chunk: Buffer) => {
      if (output.length > 4096) return;
      output = (output + chunk.toString()).slice(0, 4096);
    };
    child.stdout?.on("data", collect);
    child.stderr?.on("data", collect);
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      const text = output.trim();
      resolveResult({ version: parseBrowserVersion(text), output: text });
    };
    const timer = setTimeout(() => {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
      finish();
    }, VERSION_PROBE_TIMEOUT_MS);
    (timer as { unref?: () => void }).unref?.();
    child.once("error", (e) => {
      output = (output + "\n" + String((e as Error)?.message || e)).slice(0, 4096);
      finish();
    });
    child.once("close", finish);
  });
}

function familyFromName(filePath: string): BrowserFamily {
  const lower = filePath.toLowerCase();
  if (lower.includes("firefox")) return "firefox";
  if (lower.includes("webkit") || lower.includes("minibrowser") || lower.includes("pw_run")) return "webkit";
  return "chromium";
}

function familyFromOutput(output: string): BrowserFamily | null {
  const lower = output.toLowerCase();
  if (lower.includes("firefox")) return "firefox";
  if (lower.includes("webkit") || lower.includes("safari")) return "webkit";
  if (/(chrome|chromium|edge|brave|vivaldi|opera)/.test(lower)) return "chromium";
  return null;
}

function labelFromBrowser(filePath: string, output: string, family: BrowserFamily): string {
  const lower = `${basename(filePath)} ${output}`.toLowerCase();
  if (lower.includes("msedge") || lower.includes("microsoft edge") || lower.includes("edge ")) return "Microsoft Edge";
  if (lower.includes("brave")) return "Brave";
  if (lower.includes("vivaldi")) return "Vivaldi";
  if (lower.includes("opera")) return "Opera";
  if (lower.includes("firefox")) return "Mozilla Firefox";
  if (lower.includes("chrome for testing") || lower.includes("chromium")) return "Chromium";
  if (lower.includes("google chrome") || lower.includes("chrome")) return "Google Chrome";
  if (family === "webkit") return "WebKit";
  return basename(filePath);
}

export function systemChromiumCompatibility(version: string | null): BrowserCompatibility {
  if (!version) {
    return { compatible: true, level: "warn", code: "version_unknown", message: "Could not detect the browser version; make sure this path is a runnable browser." };
  }
  const major = browserMajorVersion(version);
  if (major !== null && major < MIN_SYSTEM_CHROMIUM_MAJOR) {
    return {
      compatible: false,
      level: "warn",
      code: "version_too_old",
      requiredVersion: `>= ${MIN_SYSTEM_CHROMIUM_MAJOR}`,
      message: `Version ${version} is older than the supported minimum (${MIN_SYSTEM_CHROMIUM_MAJOR}). Please upgrade to ${MIN_SYSTEM_CHROMIUM_MAJOR}+ or use the bundled Chromium.`,
    };
  }
  return { compatible: true, level: "ok", requiredVersion: `>= ${MIN_SYSTEM_CHROMIUM_MAJOR}` };
}

function firefoxCompatibility(
  version: string | null,
  source: "system" | "playwright" | "custom",
  mcpFirefox: McpFirefoxRequirement[] = [],
  installed = true,
): BrowserCompatibility {
  if (source === "playwright") {
    const missing = mcpFirefox.filter((r) => !r.installed);
    const required = mcpFirefox.map((r) => r.browserVersion).filter(Boolean).join(", ") || "155.0";
    if (!installed) {
      return { compatible: false, level: "warn", code: "firefox_missing", requiredVersion: required, message: "Firefox is not installed yet. Download to install the matching Playwright build." };
    }
    if (missing.length) {
      const missingVersions = missing.map((r) => r.browserVersion).join(", ");
      return {
        compatible: false,
        level: "warn",
        code: "firefox_mcp_missing",
        requiredVersion: missingVersions,
        message: `Playwright MCP requires Firefox ${missingVersions}. Download Firefox to install the matching build.`,
      };
    }
    return { compatible: true, level: "ok", requiredVersion: required };
  }
  const required = [...new Set(mcpFirefox.map((r) => r.browserVersion).filter(Boolean))].join(", ");
  return {
    compatible: false,
    level: "warn",
    code: "firefox_patched_required",
    requiredVersion: required || null,
    message: `Playwright automation needs its patched Firefox build${required ? ` (${required})` : ""}; system or custom Firefox is not compatible. Use the Download button to install the required build.`,
  };
}

function webkitCompatibility(): BrowserCompatibility {
  return {
    compatible: false,
    level: "warn",
    code: "webkit_required",
    message: "WebKit needs a Playwright-matched build; system or custom WebKit may fail in automation and MCP.",
  };
}

function readBrowsersJson(pwCoreDir: string): {
  chromium?: { version: string | null; revision: string | null };
  firefox?: { version: string | null; revision: string | null };
} | null {
  try {
    const raw = JSON.parse(readFileSync(join(pwCoreDir, "browsers.json"), "utf8")) as {
      browsers?: Array<{ name?: string; revision?: string | number; browserVersion?: string }>;
    };
    const pick = (name: string) => {
      const b = raw.browsers?.find((x) => x?.name === name);
      if (!b) return undefined;
      return {
        version: b.browserVersion ? String(b.browserVersion) : null,
        revision: b.revision != null ? String(b.revision) : null,
      };
    };
    return { chromium: pick("chromium"), firefox: pick("firefox") };
  } catch {
    return null;
  }
}

function readPlaywrightCoreDirs(pkgDir: string): string[] {
  return [join(pkgDir, "node_modules", "playwright-core"), join(dirname(pkgDir), "playwright-core")];
}

function readJsonVersion(filePath: string): string | null {
  try {
    const v = (JSON.parse(readFileSync(filePath, "utf8")) as { version?: string }).version;
    return typeof v === "string" && v.trim() ? v.trim() : null;
  } catch {
    return null;
  }
}

/** Detect each installed Playwright MCP's pinned (patched) Firefox requirement. */
export function mcpFirefoxRequirements(env: NodeJS.ProcessEnv = process.env): McpFirefoxRequirement[] {
  const byRevision = new Map<string, McpFirefoxRequirement>();
  for (const cli of findMcpPlaywrightClis(env)) {
    const coreDir = dirname(cli);
    const info = readBrowsersJson(coreDir);
    const ff = info?.firefox;
    if (!ff?.revision) continue;
    const exe = playwrightCachedExecutableFor("firefox", ff.revision, { env, home: env.HOME || env.USERPROFILE || undefined });
    const mcpVersion = readJsonVersion(join(coreDir, "..", "@playwright", "mcp", "package.json"))
      || readJsonVersion(join(coreDir, "..", "..", "package.json"));
    const existing = byRevision.get(ff.revision);
    if (existing) {
      if (mcpVersion && !existing.mcpVersions.includes(mcpVersion)) existing.mcpVersions.push(mcpVersion);
      if (!existing.executablePath && exe) existing.executablePath = exe;
      existing.installed = existing.installed || !!exe;
    } else {
      byRevision.set(ff.revision, {
        revision: ff.revision,
        browserVersion: ff.version || ff.revision,
        mcpVersions: mcpVersion ? [mcpVersion] : [],
        executablePath: exe,
        installed: !!exe,
      });
    }
  }
  return [...byRevision.values()].sort((a, b) => Number(a.revision) - Number(b.revision));
}

export function playwrightRequirements(env: NodeJS.ProcessEnv = process.env): PlaywrightRequirements {
  const pkg = resolvePlaywrightPkg();
  let chromiumInfo: { version: string | null; revision: string | null } = { version: null, revision: null };
  let firefoxInfo: { version: string | null; revision: string | null } = { version: null, revision: null };
  if (pkg) {
    for (const core of readPlaywrightCoreDirs(pkg.dir)) {
      const parsed = readBrowsersJson(core);
      if (parsed) {
        chromiumInfo = parsed.chromium ?? chromiumInfo;
        firefoxInfo = parsed.firefox ?? firefoxInfo;
        break;
      }
    }
  }
  return {
    available: !!pkg,
    version: pkg?.version ?? null,
    chromium: { version: chromiumInfo.version, revision: chromiumInfo.revision, installed: false, path: null },
    firefox: { version: firefoxInfo.version, revision: firefoxInfo.revision, installed: false, path: null, requiredVersion: null },
    mcpFirefox: mcpFirefoxRequirements(env),
  };
}

function expandUserPath(input: string): string {
  const raw = String(input || "").trim();
  if (!raw) return raw;
  if (raw === "~") return homedir();
  if (raw.startsWith("~/") || raw.startsWith("~\\")) return join(homedir(), raw.slice(2));
  return raw;
}

function looksLikeBrowserName(name: string): boolean {
  return /(msedge|microsoft[- ]edge|chrome|chromium|firefox|brave|vivaldi|opera|webkit|minibrowser)/i.test(name);
}

/** Inspect a browser executable (or a directory containing one, e.g. Windows
 *  `Application` dir or macOS `.app` bundle). Detects family + version and reports
 *  version compatibility requirements. */
export async function inspectBrowserPath(inputPath: string): Promise<{
  ok: boolean;
  path: string;
  kind: "file" | "dir" | "missing" | "error";
  candidates: Array<{
    path: string;
    label: string;
    family: BrowserFamily;
    detectedFamily: BrowserFamily;
    version: string | null;
    compatibility: BrowserCompatibility;
  }>;
  error?: string;
}> {
  const raw = expandUserPath(inputPath);
  const target = raw ? resolvePath(raw) : "";
  let st;
  try { st = target ? statSync(target) : null; } catch { st = null; }
  if (!st) return { ok: false, path: target, kind: "missing", candidates: [], error: "Path not found" };
  const mcpFirefox = mcpFirefoxRequirements();
  const inspectFile = async (filePath: string) => {
    const { version, output } = await probeBrowserVersion(filePath);
    const detectedFamily = familyFromOutput(output) ?? familyFromName(filePath);
    const family = familyFromOutput(output) ?? familyFromName(filePath);
    const label = labelFromBrowser(filePath, output, family);
    const compatibility = family === "firefox"
      ? firefoxCompatibility(version, "custom", mcpFirefox)
      : family === "webkit"
        ? webkitCompatibility()
        : systemChromiumCompatibility(version);
    return { path: filePath, label, family, detectedFamily, version, compatibility };
  };
  if (st.isFile()) {
    const info = await inspectFile(target);
    return { ok: true, path: target, kind: "file", candidates: [info] };
  }
  if (!st.isDirectory()) return { ok: false, path: target, kind: "error", candidates: [], error: "Not a file or directory" };
  // A macOS .app bundle is itself a directory: resolve Contents/MacOS.
  const files: string[] = [];
  const addFile = (f: string) => { if (!files.includes(f) && isExecutableFile(f)) files.push(f); };
  if (target.endsWith(".app")) {
    try {
      for (const entry of readdirSync(join(target, "Contents", "MacOS"))) addFile(join(target, "Contents", "MacOS", entry));
    } catch { /* not a bundle */ }
  }
  try {
    for (const entry of readdirSync(target, { withFileTypes: true })) {
      const full = join(target, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.endsWith(".app")) {
          try {
            const macos = join(full, "Contents", "MacOS");
            for (const bin of readdirSync(macos)) {
              if (looksLikeBrowserName(bin) || looksLikeBrowserName(entry.name)) addFile(join(macos, bin));
            }
          } catch { /* not a bundle */ }
        }
        continue;
      }
      if (looksLikeBrowserName(entry.name)) addFile(full);
    }
  } catch (e) {
    return { ok: false, path: target, kind: "error", candidates: [], error: String((e as Error)?.message || e) };
  }
  const candidates = await Promise.all(files.slice(0, 8).map((f) => inspectFile(f)));
  if (!candidates.length) {
    return { ok: false, path: target, kind: "dir", candidates: [], error: "No recognized browser executable found in this directory" };
  }
  return { ok: true, path: target, kind: "dir", candidates };
}

/** Lightweight filesystem browser for the custom-browser picker: directories plus
 *  executable files (browser-like names sorted first). */
export function browseBrowserFs(dir?: string): {
  ok: boolean;
  path?: string;
  parentPath?: string | null;
  directories?: Array<{ name: string; path: string }>;
  files?: Array<{ name: string; path: string; browserLike: boolean }>;
  truncated?: boolean;
  error?: string;
} {
  const raw = dir ? expandUserPath(dir) : homedir();
  const target = resolvePath(raw);
  let st;
  try { st = statSync(target); } catch { return { ok: false, error: "Path not found" }; }
  if (!st.isDirectory()) return { ok: false, error: "Not a directory" };
  let entries;
  try { entries = readdirSync(target, { withFileTypes: true }); } catch (e) { return { ok: false, error: String((e as Error)?.message || e) }; }
  const directories: Array<{ name: string; path: string }> = [];
  const files: Array<{ name: string; path: string; browserLike: boolean }> = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    const full = join(target, entry.name);
    if (entry.isDirectory()) {
      directories.push({ name: entry.name, path: full });
    } else if (entry.isSymbolicLink()) {
      try {
        const linkStat = statSync(full);
        if (linkStat.isDirectory()) directories.push({ name: entry.name, path: full });
        else if (linkStat.isFile() && (isExecutableFile(full) || looksLikeBrowserName(entry.name))) {
          files.push({ name: entry.name, path: full, browserLike: looksLikeBrowserName(entry.name) });
        }
      } catch { /* broken link */ }
    } else if (entry.isFile()) {
      if (isExecutableFile(full) || looksLikeBrowserName(entry.name)) {
        files.push({ name: entry.name, path: full, browserLike: looksLikeBrowserName(entry.name) });
      }
    }
  }
  directories.sort((a, b) => a.name.localeCompare(b.name));
  files.sort((a, b) => Number(b.browserLike) - Number(a.browserLike) || a.name.localeCompare(b.name));
  const parent = target === parsePath(target).root ? null : dirname(target);
  const limited = files.slice(0, 500);
  return {
    ok: true,
    path: target,
    parentPath: parent,
    directories: directories.slice(0, 500),
    files: limited,
    truncated: files.length > 500 || directories.length > 500,
  };
}

export async function browserCatalog(): Promise<{
  ok: true;
  platform: NodeJS.Platform;
  browsers: BrowserCatalogEntry[];
  systemBrowsers: DetectedSystemBrowser[];
  custom: CustomBrowserInfo[];
  system: { msedge: string | null; chrome: string | null; chromium: string | null };
  install: Record<BrowserInstallKind, BrowserInstallState>;
  playwright: {
    available: boolean;
    version: string | null;
    chromium?: { version: string | null; revision: string | null; installed: boolean; path: string | null };
    firefox?: { version: string | null; revision: string | null; installed: boolean; path: string | null; requiredVersion: string | null };
    mcpFirefox?: McpFirefoxRequirement[];
  };
  minChromiumVersion: number;
}> {
  const detected = detectSystemBrowsers();
  const byKind = new Map(detected.map((b) => [b.kind, b]));
  const pkg = resolvePlaywrightPkg();
  const pwReq = playwrightRequirements();
  const chromiumPath = await playwrightExecutablePath("chromium");
  const firefoxPath = await playwrightExecutablePath("firefox");
  const ownChromiumInstalled = !!chromiumPath && existsSync(chromiumPath);
  const ownFirefoxInstalled = !!firefoxPath && existsSync(firefoxPath);
  const allMcpFirefoxInstalled = pwReq.mcpFirefox.every((r) => r.installed);
  const firefoxInstalled = ownFirefoxInstalled && allMcpFirefoxInstalled;
  const edge = byKind.get("msedge")?.path ?? null;
  const chrome = byKind.get("chrome")?.path ?? null;
  const sysChromium = byKind.get("chromium")?.path ?? null;

  const primarySystem = detected.filter((b) => ["msedge", "chrome", "chromium"].includes(b.kind));
  const probes = await Promise.all(primarySystem.map(async (b) => {
    const { version } = await probeBrowserVersion(b.path);
    const compat = systemChromiumCompatibility(version);
    return { kind: b.kind, version, compat };
  }));
  const probeByKind = new Map(probes.map((x) => [x.kind, x]));
  const edgeProbe = probeByKind.get("msedge");
  const chromeProbe = probeByKind.get("chrome");
  const chromiumProbe = probeByKind.get("chromium");

  const expectedChromiumVersion = pwReq.chromium.version || "153.0.8010.12";
  let chromiumVersion: string | null = null;
  if (ownChromiumInstalled && chromiumPath) {
    chromiumVersion = (await probeBrowserVersion(chromiumPath)).version;
  }
  const chromiumCompat: BrowserCompatibility = !ownChromiumInstalled
    ? {
      compatible: false, level: "warn", code: "chromium_missing", requiredVersion: expectedChromiumVersion,
      message: `Playwright Chromium ${expectedChromiumVersion} is not installed. Click Download to install it.`,
    }
    : chromiumVersion && browserMajorVersion(chromiumVersion) !== browserMajorVersion(expectedChromiumVersion)
      ? {
        compatible: false, level: "warn", code: "chromium_mismatch", requiredVersion: expectedChromiumVersion,
        message: `Installed Chromium ${chromiumVersion} does not match the required Playwright version ${expectedChromiumVersion}. Download to upgrade.`,
      }
      : { compatible: true, level: "ok", requiredVersion: expectedChromiumVersion };

  const firefoxCompat = firefoxCompatibility(pwReq.firefox.version, "playwright", pwReq.mcpFirefox, firefoxInstalled);
  const firefoxRequiredVersions = [...new Set([
    pwReq.firefox.version,
    ...pwReq.mcpFirefox.map((r) => r.browserVersion),
  ].filter((v): v is string => !!v))];
  const firefoxRequired = firefoxRequiredVersions.length ? firefoxRequiredVersions.join(", ") : null;
  const firefoxVersion = ownFirefoxInstalled ? (await probeBrowserVersion(firefoxPath!)).version || pwReq.firefox.version : pwReq.firefox.version;

  const browsers: BrowserCatalogEntry[] = [
    {
      id: "msedge", label: "Microsoft Edge", family: "chromium", source: "system",
      installed: !!edge, path: edge, downloadable: false, url: "https://www.microsoft.com/edge",
      version: edgeProbe?.version ?? null,
      requiredVersion: edgeProbe?.compat.requiredVersion ?? null,
      compatible: edgeProbe ? edgeProbe.compat.compatible : true,
      ...(edgeProbe?.compat.message ? { warning: edgeProbe.compat.message } : {}),
      ...(edgeProbe?.compat.code ? { compatCode: edgeProbe.compat.code } : {}),
    },
    {
      id: "chrome", label: "Google Chrome", family: "chromium", source: "system",
      installed: !!chrome, path: chrome, downloadable: false, url: "https://www.google.com/chrome/",
      version: chromeProbe?.version ?? null,
      requiredVersion: chromeProbe?.compat.requiredVersion ?? null,
      compatible: chromeProbe ? chromeProbe.compat.compatible : true,
      ...(chromeProbe?.compat.message ? { warning: chromeProbe.compat.message } : {}),
      ...(chromeProbe?.compat.code ? { compatCode: chromeProbe.compat.code } : {}),
    },
    {
      id: "chromium", label: "Chromium (Playwright)", family: "chromium", source: "playwright",
      installed: ownChromiumInstalled, path: chromiumPath, downloadable: true,
      version: chromiumVersion || expectedChromiumVersion,
      requiredVersion: expectedChromiumVersion,
      compatible: chromiumCompat.compatible,
      ...(chromiumCompat.message ? { warning: chromiumCompat.message } : {}),
      ...(chromiumCompat.code ? { compatCode: chromiumCompat.code } : {}),
    },
    {
      id: "firefox", label: "Firefox (Playwright)", family: "firefox", source: "playwright",
      installed: firefoxInstalled, path: firefoxPath, downloadable: true,
      version: firefoxVersion,
      requiredVersion: firefoxRequired,
      compatible: firefoxCompat.compatible,
      ...(firefoxCompat.message ? { warning: firefoxCompat.message } : {}),
      ...(firefoxCompat.code ? { compatCode: firefoxCompat.code } : {}),
    },
  ];
  if (sysChromium) {
    browsers.push({
      id: "system-chromium", label: "Chromium (system)", family: "chromium", source: "system",
      installed: true, path: sysChromium, downloadable: false,
      version: chromiumProbe?.version ?? null,
      requiredVersion: chromiumProbe?.compat.requiredVersion ?? null,
      compatible: chromiumProbe ? chromiumProbe.compat.compatible : true,
      ...(chromiumProbe?.compat.message ? { warning: chromiumProbe.compat.message } : {}),
      ...(chromiumProbe?.compat.code ? { compatCode: chromiumProbe.compat.code } : {}),
    });
  }

  // Other detected system browsers (Brave/Vivaldi/Opera/system Firefox): shown in
  // the dialog so users can see installed browsers and add them as custom entries.
  const extras = detected.filter((b) => !["msedge", "chrome", "chromium"].includes(b.kind));
  const systemBrowsers: DetectedSystemBrowser[] = await Promise.all(extras.map(async (b) => {
    const { version } = await probeBrowserVersion(b.path);
    const compat = b.family === "firefox"
      ? firefoxCompatibility(version, "system", pwReq.mcpFirefox)
      : systemChromiumCompatibility(version);
    return {
      kind: b.kind,
      label: b.name,
      family: b.family,
      path: b.path,
      version,
      requiredVersion: compat.requiredVersion ?? null,
      compatible: compat.compatible,
      ...(compat.message ? { warning: compat.message } : {}),
      ...(compat.code ? { compatCode: compat.code } : {}),
      ...(b.kind === "firefox" ? { url: "https://www.mozilla.org/firefox/" } : {}),
    };
  }));

  // Inspect saved custom entries (stored version override wins over probe).
  let custom: CustomBrowserInfo[] = [];
  try {
    const settings = readBrowserSettings(resolveAgentDir());
    custom = await Promise.all(settings.custom.map(async (c) => {
      const exists = existsSync(c.path);
      const probed = exists && !c.version ? (await probeBrowserVersion(c.path)).version : null;
      const version = c.version || probed;
      const compat = !exists
        ? { compatible: false, level: "warn" as const, code: "path_missing", message: "Executable not found at the saved path." }
        : c.family === "firefox"
          ? firefoxCompatibility(version, "custom", pwReq.mcpFirefox)
          : c.family === "webkit"
            ? webkitCompatibility()
            : systemChromiumCompatibility(version);
      return {
        id: c.id,
        label: c.label,
        path: c.path,
        family: c.family,
        version,
        requiredVersion: compat.requiredVersion ?? null,
        compatible: compat.compatible,
        ...(compat.message ? { warning: compat.message } : {}),
        ...(compat.code ? { compatCode: compat.code } : {}),
      };
    }));
  } catch { /* corrupt settings handled by shared reader fallback */ }

  return {
    ok: true,
    platform: process.platform,
    browsers,
    systemBrowsers,
    custom,
    system: { msedge: edge, chrome, chromium: sysChromium },
    install: installStates(),
    playwright: {
      available: !!pkg,
      version: pkg?.version ?? null,
      chromium: { ...pwReq.chromium, installed: ownChromiumInstalled, path: chromiumPath },
      firefox: {
        ...pwReq.firefox,
        installed: ownFirefoxInstalled,
        path: firefoxPath,
        requiredVersion: firefoxRequired,
      },
      mcpFirefox: pwReq.mcpFirefox,
    },
    minChromiumVersion: MIN_SYSTEM_CHROMIUM_MAJOR,
  };
}
