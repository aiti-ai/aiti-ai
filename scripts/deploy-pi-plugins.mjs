#!/usr/bin/env node
/**
 * deploy-pi-plugins.mjs - keep the first-party pi plugin copies consistent with
 * the local sources in pi-plugins/.
 *
 * Channels this script knows about:
 *   local      pi-plugins/<dir>/package.json              (the source)
 *   settings   <agent>/settings.json packages[]           (what pi loads)
 *   npm        <agent>/npm/node_modules/@aiti-ai/<name>   (pi's package manager install)
 *   bundled    <agent>/pi-plugins/<name>                  (pi-web's extra channel)
 *   manifest   pi-plugins.manifest.json                   (auto-provision pins)
 *   declared   extensions/<ext>/package.json piWeb.piPlugins (extension-declared floors)
 *
 * Usage:
 *   node scripts/deploy-pi-plugins.mjs            # --check: report only
 *   node scripts/deploy-pi-plugins.mjs --apply    # clean/update the npm copies
 *   node scripts/deploy-pi-plugins.mjs --pins     # report pin/declaration drift
 *   node scripts/deploy-pi-plugins.mjs --json
 *
 * --apply only touches npm copies that are unambiguously ours:
 *   - a copy shadowed by a local-path settings entry (and no npm entry for the
 *     same name) is removed, after `npm explain` confirms nothing else uses it;
 *   - an npm-installed plugin without a local entry is updated when its
 *     configured range allows a newer version.
 * Pins are never rewritten here: `check-pi-plugin-pins.mjs --write` owns that
 * (it needs the registry to know what is installable).
 */
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { gt, minVersion, valid } from "semver";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PLUGINS_DIR = join(REPO, "pi-plugins");
const MANIFEST = join(REPO, "pi-plugins.manifest.json");
const AGENT = process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent");

const args = process.argv.slice(2);
const has = (flag) => args.includes(flag);
const APPLY = has("--apply");
const PINS = has("--pins");
const JSON_OUT = has("--json");

function readJson(path) {
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

/** "npm:@scope/name@1.2.3" -> "@scope/name"; anything else -> null. */
export function npmName(source) {
  if (typeof source !== "string" || !source.startsWith("npm:")) return null;
  const value = source.slice(4);
  const at = value.lastIndexOf("@");
  return at > 0 ? value.slice(0, at) : value;
}

const NON_LOCAL = /^(npm|git|github|http|https|ssh|git\+ssh|builtin|file):/;

/** A local-path settings entry -> the package name its package.json declares.
 *  Relative entries resolve from the settings directory (the agent dir). */
export function localSettingName(source, agentDir = AGENT, read = (p) => readJson(p)) {
  if (typeof source !== "string" || NON_LOCAL.test(source)) return null;
  const path = resolve(agentDir, source);
  const pkg = read(join(path, "package.json"));
  return typeof pkg?.name === "string" ? pkg.name : null;
}

/** Settings entries as {source, npm, local} records. */
export function classifySettings(packages, agentDir = AGENT, read) {
  return (packages ?? []).map((entry) => {
    const source = typeof entry === "string" ? entry : String(entry?.source ?? "");
    return { source, npm: npmName(source), local: localSettingName(source, agentDir, read) };
  });
}

/**
 * What to do with the npm copies.
 *  - shadowed: a local-path entry provides the plugin and no npm entry does
 *    -> remove (the local path is authoritative).
 *  - active: an npm entry provides it and no local entry does -> update when
 *    the local source is ahead.
 *  - both: settings name it twice -> conflict, touch nothing.
 */
export function planCopies({ local, settings, npmInstalled }) {
  const remove = [];
  const update = [];
  const conflict = [];
  for (const plugin of local) {
    const installed = npmInstalled.find((entry) => entry.name === plugin.name);
    if (!installed) continue;
    const hasLocal = settings.some((entry) => entry.local === plugin.name);
    const hasNpm = settings.some((entry) => entry.npm === plugin.name);
    if (hasLocal && hasNpm) conflict.push({ ...plugin, installed: installed.version });
    else if (hasLocal) remove.push({ ...plugin, installed: installed.version });
    else if (hasNpm && gt(plugin.version, installed.version)) update.push({ ...plugin, installed: installed.version });
  }
  return { remove, update, conflict };
}

/** Pin/declaration drift against the local source versions (offline). */
export function planPins({ local, manifestPins = {}, declared = [] }) {
  const manifest = [];
  const declarations = [];
  for (const plugin of local) {
    const pin = manifestPins[plugin.name] ?? null;
    // The manifest lists the provisioned subset only: an unlisted plugin is not drift.
    if (pin !== null && pin !== plugin.version) manifest.push({ name: plugin.name, pin, local: plugin.version });
    for (const entry of declared.filter((d) => d.name === plugin.name)) {
      const floor = minVersion(entry.range ?? "")?.version ?? null;
      if (!floor || gt(plugin.version, floor)) {
        declarations.push({ name: plugin.name, ext: entry.ext, range: entry.range, floor, local: plugin.version });
      }
    }
  }
  return { manifest, declarations };
}

// ---------------------------------------------------------------- gathering

function localPlugins() {
  if (!existsSync(PLUGINS_DIR)) return [];
  return readdirSync(PLUGINS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const pkg = readJson(join(PLUGINS_DIR, entry.name, "package.json"));
      return pkg?.name && pkg?.version ? { name: pkg.name, version: pkg.version, dir: entry.name } : null;
    })
    .filter(Boolean);
}

function settingsEntries() {
  const settings = readJson(join(AGENT, "settings.json"));
  return classifySettings(settings?.packages ?? []);
}

function npmInstalled() {
  const root = join(AGENT, "npm", "node_modules", "@aiti-ai");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const pkg = readJson(join(root, entry.name, "package.json"));
      return pkg?.name && valid(pkg?.version) ? { name: pkg.name, version: pkg.version } : null;
    })
    .filter(Boolean);
}

function bundled() {
  const root = join(AGENT, "pi-plugins");
  if (!existsSync(root)) return [];
  return readdirSync(root, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const pkg = readJson(join(root, entry.name, "package.json"));
      return { name: pkg?.name ?? entry.name, version: pkg?.version ?? null };
    });
}

function manifestPins() {
  const manifest = readJson(MANIFEST);
  return Object.fromEntries((manifest?.plugins ?? []).map((plugin) => [plugin.pkg, plugin.version]));
}

function declaredFloors() {
  const root = join(REPO, "extensions");
  if (!existsSync(root)) return [];
  const out = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const pkg = readJson(join(root, entry.name, "package.json"));
    for (const spec of pkg?.piWeb?.piPlugins ?? []) {
      const at = String(spec).lastIndexOf("@");
      if (at <= 0) continue;
      out.push({ ext: entry.name, name: String(spec).slice(0, at), range: String(spec).slice(at + 1) });
    }
  }
  return out;
}

// ---------------------------------------------------------------- npm actions

function npm(args) {
  return spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", args, {
    cwd: join(AGENT, "npm"),
    encoding: "utf8",
    timeout: 120_000,
    windowsHide: true,
    shell: process.platform === "win32",
  });
}

/** Only the root project depends on the package (safe to remove). */
function onlyRootDepends(name) {
  const result = npm(["explain", name, "--json"]);
  if (result.status !== 0) return false;
  try {
    const reasons = JSON.parse(result.stdout);
    const dependents = (Array.isArray(reasons) ? reasons : [reasons]).flatMap((reason) => reason?.dependents ?? []);
    return dependents.every((dependent) => dependent?.from?.location === join(AGENT, "npm"));
  } catch {
    return false;
  }
}

function applyPlan(plan) {
  const failed = [];
  for (const entry of plan.remove) {
    if (!onlyRootDepends(entry.name)) {
      console.log(`[skip] ${entry.name}: another package depends on it`);
      continue;
    }
    const result = npm(["uninstall", entry.name, "--no-audit", "--no-fund"]);
    if (result.status === 0) console.log(`[removed] ${entry.name}@${entry.installed} (shadowed by a local path)`);
    else { console.error(`[failed] remove ${entry.name}: ${(result.stderr || result.error?.message || "").trim()}`); failed.push(entry.name); }
  }
  for (const entry of plan.update) {
    const result = npm(["update", entry.name, "--no-audit", "--no-fund"]);
    if (result.status === 0) console.log(`[updated] ${entry.name} ${entry.installed} -> (range)`);
    else { console.error(`[failed] update ${entry.name}: ${(result.stderr || result.error?.message || "").trim()}`); failed.push(entry.name); }
  }
  return failed;
}

// ---------------------------------------------------------------- main

function main() {
  const local = localPlugins();
  const settings = settingsEntries();
  const installed = npmInstalled();
  const pins = planPins({ local, manifestPins: manifestPins(), declared: declaredFloors() });
  const plan = planCopies({ local, settings, npmInstalled: installed });

  if (JSON_OUT) {
    console.log(JSON.stringify({ local, settings, installed, bundled: bundled(), ...pins, plan }, null, 2));
    if (APPLY) applyPlan(plan);
    return 0;
  }

  console.log(`[pi-plugins] agent dir ${AGENT}`);
  const bundles = bundled();
  const pinsByName = manifestPins();
  for (const plugin of local) {
    const setting = settings.find((entry) => entry.local === plugin.name) ? "local"
      : settings.some((entry) => entry.npm === plugin.name) ? "npm" : "-";
    const copy = installed.find((entry) => entry.name === plugin.name)?.version ?? "-";
    // The bundled copy may have no package.json (a src-only copy): match by dir name.
    const bundleEntry = bundles.find((entry) => entry.name === plugin.name || plugin.name.endsWith(`/${entry.name}`));
    const bundle = bundleEntry ? (bundleEntry.version ?? "src") : "-";
    const pin = pinsByName[plugin.name] ?? "-";
    console.log(`  ${plugin.name.padEnd(30)} local ${plugin.version.padEnd(8)} settings ${setting.padEnd(5)} npm ${copy.padEnd(8)} bundled ${bundle.padEnd(8)} pin ${pin}`);
  }
  for (const entry of plan.remove) console.log(`  remove  ${entry.name}@${entry.installed} (settings uses the local path)`);
  for (const entry of plan.update) console.log(`  update  ${entry.name} ${entry.installed} -> ${entry.version}`);
  for (const entry of plan.conflict) console.log(`  conflict ${entry.name}: settings lists both a local path and npm - left alone`);
  if (PINS) {
    for (const entry of pins.manifest) console.log(`  pin drift ${entry.name}: manifest ${entry.pin ?? "-"} vs local ${entry.local} (run check-pi-plugin-pins.mjs --write)`);
    for (const entry of pins.declarations) console.log(`  declared ${entry.name} by ${entry.ext}: ${entry.range} (floor ${entry.floor ?? "-"}) vs local ${entry.local}`);
  }
  if (!plan.remove.length && !plan.update.length && !plan.conflict.length) console.log("  npm copies are consistent.");
  if (!APPLY) {
    if (plan.remove.length || plan.update.length) console.log("  (--apply performs these)");
    return 0;
  }
  return applyPlan(plan).length ? 1 : 0;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = main();
}
