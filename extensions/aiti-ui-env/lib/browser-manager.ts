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
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { detectSystemBrowsers } from "@aiti-ai/ext-shared/browser-env";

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

export interface BrowserCatalogEntry {
  id: BrowserInstallKind | "msedge" | "chrome" | "system-chromium";
  label: string;
  family: "chromium" | "firefox";
  source: "system" | "playwright";
  installed: boolean;
  path: string | null;
  downloadable: boolean;
  url?: string;
}

export async function browserCatalog(): Promise<{
  ok: true;
  platform: NodeJS.Platform;
  browsers: BrowserCatalogEntry[];
  system: { msedge: string | null; chrome: string | null; chromium: string | null };
  install: Record<BrowserInstallKind, BrowserInstallState>;
  playwright: { available: boolean; version: string | null };
}> {
  const detected = detectSystemBrowsers();
  const byKind = new Map(detected.map((b) => [b.kind, b]));
  const pkg = resolvePlaywrightPkg();
  const chromiumPath = await playwrightExecutablePath("chromium");
  const firefoxPath = await playwrightExecutablePath("firefox");
  const chromiumInstalled = !!chromiumPath && existsSync(chromiumPath);
  const firefoxInstalled = !!firefoxPath && existsSync(firefoxPath);
  const edge = byKind.get("msedge")?.path ?? null;
  const chrome = byKind.get("chrome")?.path ?? null;
  const sysChromium = byKind.get("chromium")?.path ?? null;
  const browsers: BrowserCatalogEntry[] = [
    {
      id: "msedge", label: "Microsoft Edge", family: "chromium", source: "system",
      installed: !!edge, path: edge, downloadable: false, url: "https://www.microsoft.com/edge",
    },
    {
      id: "chrome", label: "Google Chrome", family: "chromium", source: "system",
      installed: !!chrome, path: chrome, downloadable: false, url: "https://www.google.com/chrome/",
    },
    {
      id: "chromium", label: "Chromium (Playwright)", family: "chromium", source: "playwright",
      installed: chromiumInstalled, path: chromiumPath, downloadable: true,
    },
    {
      id: "firefox", label: "Firefox (Playwright)", family: "firefox", source: "playwright",
      installed: firefoxInstalled, path: firefoxPath, downloadable: true,
    },
  ];
  if (sysChromium) {
    browsers.push({
      id: "system-chromium", label: "Chromium (system)", family: "chromium", source: "system",
      installed: true, path: sysChromium, downloadable: false,
    });
  }
  return {
    ok: true,
    platform: process.platform,
    browsers,
    system: { msedge: edge, chrome, chromium: sysChromium },
    install: installStates(),
    playwright: { available: !!pkg, version: pkg?.version ?? null },
  };
}
