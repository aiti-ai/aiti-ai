import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";

const jiti = createJiti(import.meta.url);
const { scanBundledPiPlugins, configuredPluginKeys } = await jiti.import("./pi-plugins.ts");

function tempDir(t) {
	const dir = mkdtempSync(join(tmpdir(), "pi-plugins-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	return dir;
}

/** A bundled copy: `<root>/pi-plugins/<name>/index.ts`, package.json only when `pkgName` is given. */
function writeCopy(t, root, name, pkgName) {
	const dir = join(root, "pi-plugins", name);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "index.ts"), "export default () => {};\n");
	if (pkgName) writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkgName, version: "0.0.0" }));
	return join(dir, "index.ts");
}

/** A configured package on disk, as scripts/local.mjs points settings.json at the repo. */
function writePackage(t, root, dirName, pkgName) {
	const dir = join(root, dirName);
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "package.json"), JSON.stringify({ name: pkgName, version: "0.0.0" }));
	return dir;
}

function writeSettings(dir, packages) {
	mkdirSync(dir, { recursive: true });
	writeFileSync(join(dir, "settings.json"), JSON.stringify({ packages }));
}

const scan = (agentDir, cwd) => scanBundledPiPlugins({ agentDir, cwd });

test("a copy whose package is configured in settings.json is skipped, matched by directory name", (t) => {
	const log = t.mock.method(console, "log", () => {});
	const agentDir = tempDir(t);
	const repo = tempDir(t);
	const configured = writePackage(t, repo, "pi-session-search", "@aiti-ai/pi-session-search");
	writeSettings(agentDir, [configured]);
	// The install script copies the sources, package.json not included.
	writeCopy(t, agentDir, "pi-session-search");
	const installed = writeCopy(t, agentDir, "pi-secret-mask");

	assert.deepEqual(scan(agentDir, tempDir(t)), [installed]);
	assert.match(
		log.mock.calls.map((call) => call.arguments.join(" ")).join("\n"),
		/pi-session-search is configured in settings\.json/,
	);
});

test("a copy that declares its scoped package name is skipped by that name", (t) => {
	t.mock.method(console, "log", () => {});
	const agentDir = tempDir(t);
	writeSettings(agentDir, ["npm:@aiti-ai/pi-secret-vault@0.3.2"]);
	writeCopy(t, agentDir, "vault-copy", "@aiti-ai/pi-secret-vault");
	const kept = writeCopy(t, agentDir, "pi-git-trace");

	assert.deepEqual(scan(agentDir, tempDir(t)), [kept]);
});

test("npm sources and the legacy backslash-scoped form both match", (t) => {
	t.mock.method(console, "log", () => {});
	const agentDir = tempDir(t);
	writeSettings(agentDir, ["npm:@aiti-ai/pi-models-combo@0.4.14", "@aiti-ai\\pi-git-trace@0.1.14"]);
	writeCopy(t, agentDir, "pi-models-combo");
	writeCopy(t, agentDir, "pi-git-trace");

	assert.deepEqual(scan(agentDir, tempDir(t)), []);
});

test("copies that settings.json does not declare still load", (t) => {
	t.mock.method(console, "log", () => {});
	const agentDir = tempDir(t);
	const repo = tempDir(t);
	writeSettings(agentDir, [writePackage(t, repo, "pi-session-search", "@aiti-ai/pi-session-search")]);
	const other = writeCopy(t, agentDir, "pi-web-bridge");

	assert.deepEqual(scan(agentDir, tempDir(t)), [other]);
});

test("a trusted project's .pi/settings.json suppresses the copy under <cwd>/pi-plugins", (t) => {
	t.mock.method(console, "log", () => {});
	const agentDir = tempDir(t);
	const cwd = tempDir(t);
	writeSettings(join(cwd, ".pi"), ["npm:@aiti-ai/pi-session-search@0.1.2"]);
	new ProjectTrustStore(agentDir).set(cwd, true);
	writeCopy(t, cwd, "pi-session-search");
	const fromAgent = writeCopy(t, agentDir, "pi-models-combo");

	assert.deepEqual(scan(agentDir, cwd), [fromAgent]);
});

test("an untrusted project's packages suppress nothing: its copy still loads", (t) => {
	t.mock.method(console, "log", () => {});
	const agentDir = tempDir(t);
	const cwd = tempDir(t);
	writeSettings(join(cwd, ".pi"), ["npm:@aiti-ai/pi-session-search@0.1.2"]);
	new ProjectTrustStore(agentDir).set(cwd, false);
	const copy = writeCopy(t, agentDir, "pi-session-search");

	assert.deepEqual(scan(agentDir, cwd), [copy]);
});

test("a broken settings.json is a dedupe hint only: copies still load", (t) => {
	t.mock.method(console, "log", () => {});
	const agentDir = tempDir(t);
	writeFileSync(join(agentDir, "settings.json"), "{ not json");
	const copy = writeCopy(t, agentDir, "pi-session-search");

	assert.deepEqual(scan(agentDir, tempDir(t)), [copy]);
});

test("git remotes and empty entries name no package", () => {
	assert.deepEqual([...configuredPluginKeys(["git+https://example.com/x.git", "", {}, { source: 42 }], ".")], []);
	assert.deepEqual([...configuredPluginKeys([{ source: "npm:@aiti-ai/pi-session-search@1.0.0" }], ".")], ["pi-session-search"]);
});
