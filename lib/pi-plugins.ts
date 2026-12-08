import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
	CONFIG_DIR_NAME,
	getAgentDir,
	hasTrustRequiringProjectResources,
	ProjectTrustStore,
} from "@earendil-works/pi-coding-agent";
import { isRecord } from "./is-record.ts";

/**
 * Bundled pi plugin scanning (design: docs/pi-models-combo-builtin-and-apikeys-plan.md §3.3).
 *
 * Convention: drop a subdirectory containing index.ts|js|mjs into
 * <agentDir>/pi-plugins/<name>/ or <cwd>/pi-plugins/<name>/ and it becomes a
 * pi plugin shipped with the package — each RPC session loads it automatically
 * via the SDK's native `additionalExtensionPaths`, no settings.json packages
 * entry needed.
 *
 * Where the copies come from is decided by each extension's tools/deploy|install
 * scripts (build-output copy / npm package unpack); plugin sources are not
 * committed to the web app repository.
 *
 * Both channels feed the same SDK resource loader: the `packages` entries of
 * settings.json (`packageManager.resolve()`) and these copies
 * (`additionalExtensionPaths`). The loader dedupes by resolved extension path,
 * not by tool name, so a plugin present in both channels registered its tools
 * twice and the second registration was reported as `Tool "x" conflicts with …`.
 * A copy whose package is already configured in settings.json is therefore
 * skipped: the configured package is the single source, exactly as
 * `bin/pi-plugins-provision.js` treats its own manifest.
 *
 * Scan results are cached on globalThis: Next.js multi-compilation creates
 * multiple module-graph instances, and the cache guarantees a single scan per
 * process with one shared path list for all sessions.
 */
const g = globalThis as unknown as { __piBundledPiPluginPaths?: string[] };

const ENTRY_FILES = ["index.ts", "index.js", "index.mjs"] as const;

export interface BundledPluginScanOptions {
	/** Defaults to `getAgentDir()`; undefined skips the agent-dir root. */
	agentDir?: string | undefined;
	/** Defaults to `process.cwd()`; also locates `<cwd>/.pi/settings.json`. */
	cwd?: string;
	/** settings.json `packages` entries; read from disk when omitted. */
	packages?: unknown[];
}

/** The default scan, cached once per process. */
export function bundledPiPluginPaths(): string[] {
	if (g.__piBundledPiPluginPaths) return g.__piBundledPiPluginPaths;
	const out = scanBundledPiPlugins();
	g.__piBundledPiPluginPaths = out;
	if (out.length) console.log("[pi-web] built-in pi plugins:", out.map((p) => path.basename(path.dirname(p))).join(", "));
	return out;
}

/**
 * Enumerate the copies to load, minus those whose package settings.json already
 * provides (see the module comment). Options exist for tests; the app calls
 * `bundledPiPluginPaths()`.
 */
export function scanBundledPiPlugins(options: BundledPluginScanOptions = {}): string[] {
	const cwd = options.cwd ?? process.cwd();
	const agentDir = options.agentDir === undefined ? agentDirOrUndefined() : options.agentDir;
	const packages = options.packages ?? [
		...readSettingsPackages(agentDir ? path.join(agentDir, "settings.json") : undefined),
		// A project's packages load only in a trusted project (the SDK's
		// package manager refuses project storage otherwise), so an untrusted
		// project's settings.json must not suppress a copy it cannot then provide.
		...(agentDir && projectTrusted(cwd, agentDir)
			? readSettingsPackages(path.join(cwd, CONFIG_DIR_NAME, "settings.json"))
			: []),
	];
	const configured = configuredPluginKeys(packages, cwd);
	const roots: string[] = [];
	if (agentDir) roots.push(path.join(agentDir, "pi-plugins"));
	roots.push(path.join(cwd, "pi-plugins"));
	const entries = new Set<string>();
	for (const root of roots) {
		let names: string[] = [];
		try {
			names = readdirSync(root);
		} catch {
			continue; // Directory missing → skip
		}
		for (const name of names.sort()) {
			const dir = path.join(root, name);
			const entry = ENTRY_FILES.map((file) => path.join(dir, file)).find((file) => existsSync(file));
			if (!entry) continue;
			// An install script copies the package's sources, package.json included
			// only sometimes; the directory name is the convention when it is absent.
			const declared = readPackageName(dir) ?? name;
			const owner = [declared, name].map(pluginKey).find((key) => configured.has(key));
			if (owner) {
				console.log(`[pi-web] pi plugin copy skipped: ${dir} — ${owner} is configured in settings.json`);
				continue;
			}
			entries.add(entry);
		}
	}
	return [...entries];
}

/**
 * The plugin keys a settings.json `packages` list provides: unscoped, lowercased
 * package names (`@aiti-ai/pi-session-search` and a `pi-session-search/` copy
 * share one). Entries that cannot name a package (git remotes) are ignored.
 */
export function configuredPluginKeys(packages: unknown[], cwd: string = process.cwd()): Set<string> {
	const keys = new Set<string>();
	for (const pkg of packages) {
		const source = typeof pkg === "string" ? pkg : isRecord(pkg) && typeof pkg.source === "string" ? pkg.source : undefined;
		const name = source === undefined ? undefined : packageNameFromSource(source, cwd);
		if (name) keys.add(pluginKey(name));
	}
	return keys;
}

function pluginKey(name: string): string {
	const parts = name.split(/[\\/]/).filter(Boolean);
	return (parts[parts.length - 1] ?? name).toLowerCase();
}

/** `npm:@scope/name@1.2.3`, `@scope\name@1.2.3` (legacy) or a local package dir → its package name. */
function packageNameFromSource(source: string, cwd: string): string | undefined {
	let ref = source.trim();
	if (!ref) return undefined;
	if (/^(git\+|git:|https?:|ssh:|file:)/i.test(ref)) return undefined;
	if (ref.startsWith("npm:")) ref = ref.slice(4);
	if (/^(?:[A-Za-z]:[\\/]|[\\/]|~[\\/]|\.{1,2}[\\/])/.test(ref) || path.isAbsolute(ref)) {
		const dir = path.resolve(cwd, ref.replace(/^~(?=[\\/])/, homedir()));
		// A path that no longer exists still names its package by convention.
		return readPackageName(dir) ?? path.basename(dir);
	}
	const versionAt = ref.indexOf("@", 1); // 1: keep a scope's leading "@"
	return versionAt === -1 ? ref : ref.slice(0, versionAt);
}

function readPackageName(dir: string): string | undefined {
	try {
		const parsed: unknown = JSON.parse(readFileSync(path.join(dir, "package.json"), "utf8"));
		return isRecord(parsed) && typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : undefined;
	} catch {
		return undefined;
	}
}

/**
 * Best-effort: this is a dedupe hint, so a missing, empty or broken settings.json
 * reads as no packages. pi's own SettingsManager reports the real parse error
 * when the session loads.
 */
function readSettingsPackages(file: string | undefined): unknown[] {
	if (!file) return [];
	try {
		const text = readFileSync(file, "utf8").replace(/^\uFEFF/, "");
		if (!text) return [];
		const parsed: unknown = JSON.parse(text);
		return isRecord(parsed) && Array.isArray(parsed.packages) ? parsed.packages : [];
	} catch {
		return [];
	}
}

/** As `lib/project-trust.ts` answers it, minus its file-access checks. */
function projectTrusted(cwd: string, agentDir: string): boolean {
	try {
		if (!hasTrustRequiringProjectResources(cwd)) return true;
		return new ProjectTrustStore(agentDir).get(cwd) === true;
	} catch {
		return false; // An unreadable trust store never suppresses a plugin
	}
}

function agentDirOrUndefined(): string | undefined {
	try {
		return getAgentDir();
	} catch {
		return undefined;
	}
}
