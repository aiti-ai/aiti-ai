/**
 * aiti-extman CLI — the "ext" command namespace of `pi-web` (bin/pi-web-ext-cli.js
 * on the host side discovers it through package.json piWeb.cli).
 *
 * Offline first: every command works on the deployed files under <webRoot> without
 * a running server (install/remove/list/enable/disable/update/reconcile). When a
 * pi-web instance answers on the requested port, mutating commands finish with a
 * best-effort POST /api/extensions/reload so the server picks the change up.
 *
 * The host normalizes process.env before loading this module
 * (PI_WEB_EXTENSIONS_DIR / PI_WEB_DATA_DIR / PI_WEB_PKG_DIR point at the target
 * instance), which is why the shared path helpers below resolve the right root.
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { agentDir, bundledExtensionsRoot, dataRoot, extensionsRoot } from "@aiti-ai/ext-shared/paths";
import { HostIncompatibleError, gitUpdateInfo, installExtension, parseInstallSource, readInstallMeta, removeExtension, runNpm } from "./installer.js";
import type { InstallMeta } from "./installer.js";
import { collectPiPluginDeclarations, compareVersions } from "./pi-plugins.js";
import { addTrusted, isTrusted, resolvePublisherForSource } from "./publisher.js";
import { reconcile } from "./shared-deps.js";

/** Contract injected by bin/pi-web-ext-cli.js (host-side; this extension cannot import it). */
export interface CliContext {
  namespace: string;
  argv: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  port: number;
  basePath: string;
  webRoot: string;
  extensionsRoot: string;
  dataRoot: string;
  agentDir: string;
  piWebVersion: string;
  extension: { id: string; dir: string; version: string };
  running: { pid: number | null; port: number; basePath: string; url: string; alive: boolean } | null;
}

interface Args {
  command: string;
  positional: string[];
  flags: Map<string, string | boolean>;
}

/** Flags that take a value; everything else after -- is a boolean switch. */
const VALUE_FLAGS = new Set(["--id", "--registry"]);

function parseArgs(argv: string[]): Args {
  const flags = new Map<string, string | boolean>();
  const positional: string[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === "--") {
      positional.push(...argv.slice(index + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 0) flags.set(arg.slice(0, eq), arg.slice(eq + 1));
    else if (VALUE_FLAGS.has(arg) && index + 1 < argv.length) flags.set(arg, argv[(index += 1)]);
    else flags.set(arg, true);
  }
  return { command: positional.shift() || "help", positional, flags };
}

function flag(args: Args, name: string): boolean {
  return args.flags.get(name) === true;
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function readJson(file: string): Record<string, unknown> | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as Record<string, unknown>;
  } catch {
    return null;
  }
}

// ── deployed-state readers (same files the host registry uses) ──

const DISABLED_FILE = "disabled-extensions.json";

function readDisabled(): Set<string> {
  const raw = readJson(join(dataRoot(), DISABLED_FILE));
  return new Set(Array.isArray(raw) ? raw.filter((item): item is string => typeof item === "string") : []);
}

function writeDisabled(disabled: Set<string>): void {
  mkdirSync(dataRoot(), { recursive: true });
  writeFileSync(join(dataRoot(), DISABLED_FILE), `${JSON.stringify([...disabled].sort(), null, 2)}\n`);
}

interface InstalledExt {
  id: string;
  dir: string;
  version: string;
  enabled: boolean;
  meta: InstallMeta | null;
}

function installed(root = extensionsRoot()): InstalledExt[] {
  const disabled = readDisabled();
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return [];
  }
  const out: InstalledExt[] = [];
  for (const name of names.sort()) {
    const dir = join(root, name);
    try {
      if (!statSync(dir).isDirectory()) continue;
    } catch {
      continue;
    }
    const pkg = readJson(join(dir, "package.json"));
    // _shared and other support directories have a package.json but are not extensions.
    if (!pkg || !pkg.piWeb || !Array.isArray((pkg.piWeb as Record<string, unknown>).extensions)) continue;
    out.push({
      id: name,
      dir,
      version: typeof pkg.version === "string" ? pkg.version : "?",
      enabled: !disabled.has(name),
      meta: readInstallMeta(dir),
    });
  }
  return out;
}

// ── output helpers ──

function printTable(header: string[], rows: string[][]): void {
  const all = [header, ...rows];
  const widths = header.map((_, column) => Math.max(...all.map((row) => String(row[column] ?? "").length)));
  for (const row of all) {
    console.log(row.map((cell, column) => String(cell ?? "").padEnd(widths[column])).join("  ").trimEnd());
  }
}

function printJson(value: unknown): void {
  console.log(JSON.stringify(value, null, 2));
}

// ── running-instance helpers ──

function reloadUrl(ctx: CliContext): string | null {
  if (!ctx.running) return null;
  return `${ctx.running.url.replace(/\/+$/, "")}${ctx.basePath}/api/extensions/reload`;
}

async function reload(ctx: CliContext): Promise<boolean> {
  const url = reloadUrl(ctx);
  if (!url) {
    console.log(`[ext] no running pi-web on port ${ctx.port}; change applies on the next start`);
    return false;
  }
  try {
    const res = await fetch(url, { method: "POST" });
    const body = (await res.json().catch(() => null)) as { ok?: boolean; error?: string } | null;
    if (!res.ok || body?.ok === false) throw new Error(body?.error || `HTTP ${res.status}`);
    console.log(`[ext] reloaded ${ctx.running?.url}${ctx.basePath}`);
    return true;
  } catch (error) {
    console.warn(`[ext] reload failed (${message(error)}); the change applies after the next reload/restart`);
    return false;
  }
}

async function ops(ctx: CliContext, body: Record<string, unknown>): Promise<Record<string, unknown>> {
  const url = `${ctx.running?.url.replace(/\/+$/, "")}${ctx.basePath}/api/extensions/aiti-extman/ops`;
  const res = await fetch(url, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  const payload = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || payload?.ok === false) throw new Error(String(payload?.error || `HTTP ${res.status}`));
  return payload || {};
}

async function reconcileAndReport(reason: string): Promise<void> {
  const result = await reconcile(reason);
  if (result.ok) {
    const changed = result.changed ? " (manifest updated)" : "";
    console.log(`[ext] shared deps ok${changed}${result.skipped && Object.keys(result.skipped).length ? `; skipped: ${Object.keys(result.skipped).join(", ")}` : ""}`);
  } else {
    console.warn(`[ext] shared deps failed: ${result.error || "unknown error"}`);
  }
}

// ── commands ──

const HELP = `Manage pi-web extensions from the command line.

Usage:
  pi-web ext list [--json] [--all]
  pi-web ext install <source> [--id <id>] [--trust] [--allow-incompatible-host]
                             [--no-reconcile] [--no-reload]
  pi-web ext remove <id> [--no-reconcile] [--no-reload]
  pi-web ext enable|disable <id> [--no-reload]
  pi-web ext update [<id>|--all] [--check]
  pi-web ext reload
  pi-web ext reconcile
  pi-web ext plugins [--json]
  pi-web ext registry [<query>] [--json]
  pi-web ext status [--json]

Target selection (handled by the host, before this CLI):
  --port <n>        instance port (default $PORT or 30141)
  --base-path <p>   deployed sub path (default $PI_WEB_BASE_PATH)
  --root <dir>      web root override (default from run record / env)

Sources: npm:@scope/pkg[@version|@tag], git:https://...#branch,
         https://github.com/owner/repo, or an absolute local path.`;

async function cmdList(args: Args): Promise<number> {
  const roots = [extensionsRoot()];
  if (flag(args, "--all")) {
    const bundled = bundledExtensionsRoot();
    if (bundled && bundled !== extensionsRoot()) roots.push(bundled);
  }
  const rows: { id: string; version: string; enabled: boolean; source: string; kind: string; root: string; dir: string }[] = [];
  for (const root of roots) {
    for (const ext of installed(root)) {
      rows.push({
        id: ext.id,
        version: ext.version,
        enabled: ext.enabled,
        source: ext.meta?.source || "local",
        kind: ext.meta?.kind || "path",
        root,
        dir: ext.dir,
      });
    }
  }
  if (flag(args, "--json")) {
    printJson(rows);
    return 0;
  }
  printTable(
    ["ID", "VERSION", "STATE", "SOURCE"],
    rows.map((row) => [row.id, row.version, row.enabled ? "enabled" : "disabled", row.source]),
  );
  return 0;
}

async function cmdInstall(ctx: CliContext, args: Args): Promise<number> {
  const source = args.positional[0];
  if (!source) throw new Error("usage: pi-web ext install <source> [--id <id>] [--trust]");
  const plan = parseInstallSource(source);
  if (!plan) throw new Error(`unrecognized extension source: ${source}`);
  const publisher = await resolvePublisherForSource(plan.kind, plan.ref);
  if (!isTrusted(publisher)) {
    if (!flag(args, "--trust")) {
      throw new Error(`publisher ${publisher.name || publisher.fingerprint} is not trusted; re-run with --trust to accept it`);
    }
    addTrusted(publisher);
    console.log(`[ext] trusted ${publisher.name || publisher.fingerprint}`);
  }
  try {
    const result = await installExtension(source, (args.flags.get("--id") as string) || undefined, undefined, {
      hostVersion: ctx.piWebVersion,
      allowIncompatibleHost: flag(args, "--allow-incompatible-host"),
    });
    const pkg = readJson(join(result.dir, "package.json"));
    console.log(`[ext] installed ${result.id}@${typeof pkg?.version === "string" ? pkg.version : "?"}${result.replaced ? " (replaced)" : ""} → ${result.dir}`);
    if (result.hostCompatOverride) console.warn("[ext] installed despite the host-version requirement (override recorded)");
  } catch (error) {
    if (error instanceof HostIncompatibleError) {
      throw new Error(`${error.message} (use --allow-incompatible-host to override)`);
    }
    throw error;
  }
  if (!flag(args, "--no-reconcile")) await reconcileAndReport(`cli:install:${plan.id}`);
  if (!flag(args, "--no-reload")) await reload(ctx);
  return 0;
}

async function cmdRemove(ctx: CliContext, args: Args): Promise<number> {
  const id = args.positional[0];
  if (!id) throw new Error("usage: pi-web ext remove <id>");
  if (id === "aiti-extman") throw new Error("the extension manager cannot remove itself");
  const dir = removeExtension(id);
  console.log(`[ext] removed ${id} (${dir}); its data directory is kept`);
  if (!flag(args, "--no-reconcile")) await reconcileAndReport(`cli:remove:${id}`);
  if (!flag(args, "--no-reload")) await reload(ctx);
  return 0;
}

async function cmdToggle(ctx: CliContext, args: Args, enable: boolean): Promise<number> {
  const id = args.positional[0];
  if (!id) throw new Error(`usage: pi-web ext ${enable ? "enable" : "disable"} <id>`);
  if (id === "aiti-extman" && !enable) throw new Error("the extension manager cannot be disabled");
  if (ctx.running) {
    // The running registry owns the dependency/capability checks; let it decide.
    await ops(ctx, { action: enable ? "enable" : "disable", id });
  } else {
    const disabled = readDisabled();
    if (enable) disabled.delete(id);
    else disabled.add(id);
    writeDisabled(disabled);
    console.log(`[ext] ${enable ? "enabled" : "disabled"} ${id} offline (dependency checks run on the next boot)`);
  }
  if (!flag(args, "--no-reload")) await reload(ctx);
  return 0;
}

async function latestFor(ext: InstalledExt): Promise<{ version: string; spec: string } | null> {
  const meta = ext.meta;
  if (!meta) return null;
  if (meta.kind === "npm") {
    const at = meta.ref.startsWith("@") ? meta.ref.indexOf("@", 1) : meta.ref.lastIndexOf("@");
    const name = at > 0 ? meta.ref.slice(0, at) : meta.ref;
    const { stdout } = await runNpm(["view", name, "version", "--json"], ext.dir);
    const version = JSON.parse(stdout.trim() || "null");
    return typeof version === "string" ? { version, spec: `npm:${name}@${version}` } : null;
  }
  if (meta.kind === "git") {
    const info = await gitUpdateInfo(ext.dir);
    if (!info || !info.remote || info.remote === info.head) return null;
    return { version: `${info.remote.slice(0, 10)} (remote)`, spec: meta.source };
  }
  return null;
}

async function cmdUpdate(ctx: CliContext, args: Args): Promise<number> {
  const target = args.positional[0];
  const all = flag(args, "--all") || !target;
  const candidates = installed().filter((ext) => ext.meta && (all || ext.id === target));
  if (!candidates.length) {
    console.log("[ext] nothing to update");
    return 0;
  }
  const rows: { ext: InstalledExt; latest: { version: string; spec: string } | null }[] = [];
  for (const ext of candidates) {
    let latest: { version: string; spec: string } | null = null;
    try {
      latest = await latestFor(ext);
    } catch (error) {
      console.warn(`[ext] ${ext.id}: update check failed (${message(error)})`);
    }
    rows.push({ ext, latest });
  }
  const upgradable = rows.filter(
    (row) => row.latest && compareVersions(row.latest.version, row.ext.version) > 0,
  );
  printTable(
    ["ID", "INSTALLED", "AVAILABLE", "ACTION"],
    rows.map((row) => [row.ext.id, row.ext.version, row.latest?.version || "-", row.latest && compareVersions(row.latest.version, row.ext.version) > 0 ? "update" : "current"]),
  );
  if (flag(args, "--check") || !upgradable.length) return 0;
  for (const row of upgradable) {
    console.log(`[ext] updating ${row.ext.id} → ${row.latest?.version}`);
    await installExtension(row.latest!.spec, row.ext.id, undefined, { hostVersion: ctx.piWebVersion });
  }
  await reconcileAndReport("cli:update");
  await reload(ctx);
  return 0;
}

async function cmdPlugins(args: Args): Promise<number> {
  const declarations = collectPiPluginDeclarations([extensionsRoot()]);
  const settings = readJson(join(agentDir(), "settings.json")) || {};
  const packages = Array.isArray(settings.packages) ? settings.packages.filter((item): item is string => typeof item === "string") : [];
  const rows = declarations.map((decl) => {
    const wanted = `npm:${decl.pkg}@${decl.spec}`;
    const entry = packages.find((item) => item.includes(decl.pkg)) || "";
    return { pkg: decl.pkg, spec: decl.spec, ext: decl.ext, settings: entry, inSync: entry === wanted };
  });
  if (flag(args, "--json")) {
    printJson(rows);
    return 0;
  }
  printTable(["PLUGIN", "DECLARED", "EXTENSION", "SETTINGS", "SYNC"], rows.map((row) => [row.pkg, row.spec, row.ext, row.settings || "-", row.inSync ? "ok" : "pending"]));
  return 0;
}

async function cmdRegistry(args: Args): Promise<number> {
  const url = process.env.PI_WEB_EXT_REGISTRY_URL || "https://aiti.pw/extensions.json";
  const res = await fetch(url, { signal: AbortSignal.timeout(10_000) });
  if (!res.ok) throw new Error(`registry HTTP ${res.status} (${url})`);
  const doc = (await res.json()) as { extensions?: Record<string, unknown>[] };
  const query = (args.positional[0] || "").toLowerCase();
  const items = (Array.isArray(doc.extensions) ? doc.extensions : []).filter((item) => {
    if (!query) return true;
    const haystack = [item.id, item.name, item.nameEn, item.description, item.descriptionEn].filter(Boolean).join(" ").toLowerCase();
    return haystack.includes(query);
  });
  if (flag(args, "--json")) {
    printJson(items);
    return 0;
  }
  printTable(
    ["ID", "NAME", "DESCRIPTION"],
    items.map((item) => [
      String(item.id ?? ""),
      String(item.name ?? ""),
      String(item.description ?? "").slice(0, 60),
    ]),
  );
  console.log(`\n${items.length} extension(s) from ${url}`);
  return 0;
}

function cmdStatus(ctx: CliContext, args: Args): number {
  const exts = installed();
  const status = {
    piWebVersion: ctx.piWebVersion,
    port: ctx.port,
    basePath: ctx.basePath,
    running: ctx.running ? { pid: ctx.running.pid, url: ctx.running.url } : null,
    webRoot: ctx.webRoot,
    extensionsRoot: extensionsRoot(),
    dataRoot: dataRoot(),
    agentDir: agentDir(),
    installed: exts.length,
    enabled: exts.filter((ext) => ext.enabled).length,
    disabled: exts.filter((ext) => !ext.enabled).map((ext) => ext.id),
  };
  if (flag(args, "--json")) printJson(status);
  else {
    console.log(`pi-web ${status.piWebVersion}${status.running ? ` (running: ${status.running.url}, pid ${status.running.pid})` : " (not running)"}`);
    console.log(`  port:        ${status.port}`);
    console.log(`  base path:   ${status.basePath || "/"}`);
    console.log(`  web root:    ${status.webRoot}`);
    console.log(`  extensions:  ${status.extensionsRoot} (${status.installed} installed, ${status.enabled} enabled)`);
    console.log(`  data root:   ${status.dataRoot}`);
    console.log(`  agent dir:   ${status.agentDir}`);
    if (status.disabled.length) console.log(`  disabled:    ${status.disabled.join(", ")}`);
  }
  return 0;
}

export default async function run(ctx: CliContext): Promise<number> {
  const args = parseArgs(ctx.argv);
  try {
    switch (args.command) {
      case "list":
        return await cmdList(args);
      case "install":
        return await cmdInstall(ctx, args);
      case "remove":
      case "uninstall":
        return await cmdRemove(ctx, args);
      case "enable":
        return await cmdToggle(ctx, args, true);
      case "disable":
        return await cmdToggle(ctx, args, false);
      case "update":
        return await cmdUpdate(ctx, args);
      case "reload":
        return (await reload(ctx)) ? 0 : 1;
      case "reconcile":
        await reconcileAndReport("cli:reconcile");
        return 0;
      case "plugins":
        return await cmdPlugins(args);
      case "registry":
        return await cmdRegistry(args);
      case "status":
        return cmdStatus(ctx, args);
      case "help":
      case "--help":
      case "-h":
        console.log(HELP);
        return 0;
      default:
        console.error(`[ext] unknown command: ${args.command}\n`);
        console.log(HELP);
        return 1;
    }
  } catch (error) {
    console.error(`[ext] ${message(error)}`);
    return 1;
  }
}
