"use strict";

// Extension CLI namespaces: an installed extension can declare commands in its
// package.json
//
//   "piWeb": { "cli": [{ "name": "ext", "entry": "./cli.ts", "description": "..." }] }
//
// and `pi-web <name> ...` dispatches to it. Built-in commands always win.
// Discovery only reads manifests; the entry is loaded (through jiti, so TS works
// in the installed layout too) when the namespace is actually invoked.
//
// Target resolution deliberately has no prod/dev names: a pi-web instance is
// identified by --port (default $PORT or 30141), --base-path (default
// $PI_WEB_BASE_PATH) and --root (a web root, default from the same env/paths
// precedence a running instance records).

const fs = require("fs");
const path = require("path");
const records = require("./run-records");
const webPaths = require("./web-paths");

// Commands the launcher itself owns; an extension can never shadow them.
const RESERVED = new Set(["start", "version", "status", "stop", "open", "update", "pi", "wrapper"]);
const NAMESPACE_RE = /^[a-z][a-z0-9-]{0,23}$/;
const DEFAULT_PORT = "30141";

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function packageVersion() {
  const pkg = readJson(path.join(__dirname, "..", "package.json"));
  return pkg && typeof pkg.version === "string" ? pkg.version : "0.0.0";
}

/** Last `--name value` / `--name=value` in argv (undefined when absent). */
function optionValue(argv, name) {
  let value;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === name && index + 1 < argv.length) value = argv[index + 1];
    else if (arg.startsWith(`${name}=`)) value = arg.slice(name.length + 1);
  }
  return value;
}

/** Any HTTP answer on the port means an instance is listening (404 pages included). */
async function probePort(port, timeoutMs = 800) {
  for (const host of ["127.0.0.1", "[::1]"]) {
    try {
      const res = await fetch(`http://${host}:${port}/`, { signal: AbortSignal.timeout(timeoutMs), redirect: "manual" });
      await res.body?.cancel().catch(() => {});
      return `http://${host}:${port}`;
    } catch {
      // try the next address family
    }
  }
  return null;
}

function normalizeBasePath(value) {
  const raw = (value || "").trim();
  if (!raw || raw === "/") return "";
  return `/${raw.replace(/^\/+|\/+$/g, "")}`;
}

/**
 * Resolve the instance the command targets.
 *   port:      --port > $PORT > 30141
 *   basePath:  --base-path > run record > $PI_WEB_BASE_PATH
 *   web root:  --root > run record > $PI_WEB_EXTENSIONS_DIR > paths.webRoot()
 *   data root: run record > $PI_WEB_DATA_DIR > <webRoot>/data
 */
async function resolveTarget(argv = [], env = process.env, deps = {}) {
  const listRunRecords = deps.listRunRecords || records.listRunRecords;
  const getRunDir = deps.getRunDir || records.getRunDir;
  const port = Number(optionValue(argv, "--port") || env.PORT || DEFAULT_PORT);
  const rootOverride = optionValue(argv, "--root");
  const baseOverride = optionValue(argv, "--base-path");

  let record = null;
  try {
    const running = await listRunRecords(getRunDir(env));
    record = running.find((entry) => String(entry.port) === String(port)) || null;
  } catch {
    record = null;
  }

  // Instances started outside the launcher (plain `next start`, service scripts)
  // have no run record: probe the port directly so reload still has a target.
  // With --root the user picked a tree, not an instance, so no probe.
  let probedUrl = null;
  if (!record && !rootOverride) {
    const probe = deps.probe || probePort;
    probedUrl = await probe(port);
  }

  const resolvedWebRoot = rootOverride
    ? path.resolve(rootOverride)
    : record && record.webRoot
      ? record.webRoot
      : env.PI_WEB_EXTENSIONS_DIR
        ? path.dirname(path.resolve(env.PI_WEB_EXTENSIONS_DIR))
        : webPaths.webRoot(env);

  const extensionsRoot = rootOverride
    ? path.join(resolvedWebRoot, "extensions")
    : record && record.extensionsRoot
      ? record.extensionsRoot
      : env.PI_WEB_EXTENSIONS_DIR
        ? path.resolve(env.PI_WEB_EXTENSIONS_DIR)
        : path.join(resolvedWebRoot, "extensions");

  const dataRoot = rootOverride
    ? env.PI_WEB_DATA_DIR
      ? path.resolve(env.PI_WEB_DATA_DIR)
      : path.join(resolvedWebRoot, "data")
    : record && record.dataRoot
      ? record.dataRoot
      : env.PI_WEB_DATA_DIR
        ? path.resolve(env.PI_WEB_DATA_DIR)
        : path.join(resolvedWebRoot, "data");

  const basePath = normalizeBasePath(
    baseOverride !== undefined
      ? baseOverride
      : record && record.basePath !== undefined
        ? record.basePath
        : env.PI_WEB_BASE_PATH,
  );

  // --root means "this tree, not the running one": only keep the record when it
  // describes the same extension root (so reload still targets the right server).
  const reloadable = Boolean(record)
    ? !rootOverride || path.resolve(record.extensionsRoot || "") === path.resolve(extensionsRoot)
    : Boolean(probedUrl);

  return { port, basePath, webRoot: resolvedWebRoot, extensionsRoot, dataRoot, record, probedUrl, reloadable };
}

function extensionDeclarations(extDir) {
  const pkg = readJson(path.join(extDir, "package.json"));
  const declared = pkg && pkg.piWeb && pkg.piWeb.cli;
  if (!Array.isArray(declared)) return [];
  const configured = pkg.piWeb.extensions;
  const declaredId = Array.isArray(configured) && configured[0] && typeof configured[0].id === "string" ? configured[0].id : null;
  const id = declaredId || path.basename(extDir);
  const version = typeof pkg.version === "string" ? pkg.version : "";
  const out = [];
  for (const item of declared) {
    if (!item || typeof item.name !== "string" || !NAMESPACE_RE.test(item.name) || RESERVED.has(item.name)) continue;
    if (typeof item.entry !== "string" || !item.entry.trim()) continue;
    const entryAbs = path.resolve(extDir, item.entry);
    if (!entryAbs.startsWith(path.resolve(extDir) + path.sep)) continue;
    let stat;
    try {
      stat = fs.statSync(entryAbs);
    } catch {
      continue;
    }
    if (!stat.isFile()) continue;
    out.push({
      name: item.name,
      entry: item.entry,
      entryAbs,
      description: typeof item.description === "string" ? item.description : "",
      id,
      version,
      dir: extDir,
    });
  }
  return out;
}

function extensionDirs(root) {
  let entries;
  try {
    entries = fs.readdirSync(root, { withFileTypes: true });
  } catch {
    return [];
  }
  // _shared and friends have no piWeb.cli; sorting keeps the winner deterministic.
  return entries
    .filter((entry) => entry.isDirectory() || entry.isSymbolicLink())
    .map((entry) => path.join(root, entry.name))
    .filter((dir) => {
      try {
        return fs.statSync(dir).isDirectory();
      } catch {
        return false;
      }
    })
    .sort();
}

/** Roots to scan, highest priority first. */
function candidateRoots(target, deps = {}) {
  const bundled = deps.bundledRoot || path.join(__dirname, "..", "extensions");
  const roots = [target.extensionsRoot, bundled].map((root) => path.resolve(root));
  return roots.filter((root, index) => roots.indexOf(root) === index);
}

/** Every declared namespace per root, first hit wins (others kept for the conflict note). */
function listNamespaces(roots) {
  const byName = new Map();
  for (const root of roots) {
    for (const dir of extensionDirs(root)) {
      for (const declaration of extensionDeclarations(dir)) {
        const hit = { ...declaration, root };
        const existing = byName.get(hit.name);
        if (existing) existing.others.push(hit);
        else byName.set(hit.name, { ...hit, others: [] });
      }
    }
  }
  return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function findNamespace(name, roots) {
  return listNamespaces(roots).find((entry) => entry.name === name) || null;
}

function buildContext(namespace, argv, target, hit, env = process.env) {
  return {
    namespace,
    argv,
    cwd: process.cwd(),
    env,
    port: target.port,
    basePath: target.basePath,
    webRoot: target.webRoot,
    extensionsRoot: target.extensionsRoot,
    dataRoot: target.dataRoot,
    agentDir: records.getAgentDir(),
    piWebVersion: packageVersion(),
    extension: { id: hit.id, dir: hit.dir, version: hit.version },
    running: target.reloadable
      ? {
          pid: target.record ? target.record.pid : null,
          port: target.port,
          basePath: target.basePath,
          url: target.record ? target.record.url : target.probedUrl,
          alive: true,
        }
      : null,
  };
}

async function loadEntry(entryAbs, deps = {}) {
  const createJiti = deps.createJiti || require("jiti").createJiti;
  const jiti = createJiti(__filename, { interopDefault: true, moduleCache: false });
  return jiti.import(entryAbs);
}

function pickRunner(mod) {
  if (typeof mod === "function") return mod;
  if (mod && typeof mod.run === "function") return mod.run;
  if (mod && typeof mod.default === "function") return mod.default;
  return null;
}

/**
 * Run `pi-web <namespace> ...` when the namespace is declared by an installed
 * extension. Returns false (caller falls through to the launcher) when it is not.
 */
async function runNamespace(namespace, argv = [], deps = {}) {
  if (!namespace || namespace.startsWith("-") || RESERVED.has(namespace)) return false;
  const env = deps.env || process.env;
  const target = await resolveTarget(argv, env, deps);
  const roots = candidateRoots(target, deps);
  const hit = findNamespace(namespace, roots);
  if (!hit) return false;

  if (hit.others.length) {
    process.stderr.write(
      `[pi-web] "${namespace}" is provided by several extensions; using ${hit.id}@${hit.version} (${hit.root}). Others: ${hit.others.map((o) => `${o.id}@${o.version} (${o.root})`).join(", ")}\n`,
    );
  }

  // Normalize the path env the extension's own modules resolve through.
  env.PI_WEB_EXTENSIONS_DIR = target.extensionsRoot;
  env.PI_WEB_DATA_DIR = target.dataRoot;
  env.PI_WEB_JITI_CACHE_DIR = env.PI_WEB_JITI_CACHE_DIR || path.join(target.webRoot, ".cache", "jiti");
  env.PI_WEB_PKG_DIR = env.PI_WEB_PKG_DIR || path.join(__dirname, "..");

  const mod = await loadEntry(hit.entryAbs, deps);
  const runner = pickRunner(mod);
  if (!runner) {
    process.stderr.write(`[pi-web] ${namespace}: ${hit.id} declares no runnable CLI entry (${hit.entry})\n`);
    process.exitCode = 1;
    return true;
  }
  try {
    const result = await runner(buildContext(namespace, argv, target, hit, env));
    process.exitCode = typeof result === "number" ? result : 0;
  } catch (error) {
    process.stderr.write(`pi-web ${namespace}: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
  // Same rationale as pi-web's exitWhenIdle: let fetch()/Windows handles wind
  // down instead of process.exit() racing them. Embedders (tests) can opt out.
  if (deps.scheduleExit !== false) setTimeout(() => process.exit(process.exitCode || 0), 2_000).unref();
  return true;
}

/** Help block for `pi-web --help` (empty string when nothing is installed). */
async function namespacesHelp(deps = {}) {
  const env = deps.env || process.env;
  let target;
  try {
    target = await resolveTarget([], env, deps);
  } catch {
    return "";
  }
  const namespaces = listNamespaces(candidateRoots(target, deps));
  if (!namespaces.length) return "";
  const width = Math.max(...namespaces.map((entry) => entry.name.length));
  const lines = namespaces.map(
    (entry) => `  ${entry.name.padEnd(width)}  ${entry.id}@${entry.version}  ${entry.description}`.trimEnd(),
  );
  return `\nExtension commands (from installed extensions):\n${lines.join("\n")}\n`;
}

module.exports = {
  DEFAULT_PORT,
  NAMESPACE_RE,
  RESERVED,
  candidateRoots,
  extensionDeclarations,
  extensionDirs,
  findNamespace,
  listNamespaces,
  namespacesHelp,
  normalizeBasePath,
  optionValue,
  probePort,
  resolveTarget,
  runNamespace,
};
