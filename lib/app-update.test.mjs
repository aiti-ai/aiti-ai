import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url);
const { getPiWebUpdateGuideUrl, getPiWebChangelogUrl, getPiWebInstallGuideUrl, isNewerStableVersion, parseAppVersion } = await jiti.import("./app-update.ts");

test("detects newer stable Pi Web versions", () => {
  assert.equal(isNewerStableVersion("0.8.8", "0.8.7"), true);
  assert.equal(isNewerStableVersion("0.9.0", "0.8.7"), true);
  assert.equal(isNewerStableVersion("1.0.0", "0.9.9"), true);
});

test("does not report equal, older, or unsupported versions as updates", () => {
  assert.equal(isNewerStableVersion("0.8.7", "0.8.7"), false);
  assert.equal(isNewerStableVersion("0.8.6", "0.8.7"), false);
  assert.equal(isNewerStableVersion("0.8.8-beta.1", "0.8.7"), false);
  assert.equal(isNewerStableVersion("invalid", "0.8.7"), false);
});

test("builds the update-guide URL only for stable versions", () => {
  assert.equal(
    getPiWebUpdateGuideUrl("0.8.8"),
    "https://aiti.pw/guide/update.html",
  );
  assert.equal(getPiWebUpdateGuideUrl("0.8.8-beta.1"), null);
});

test("changelog URL follows the UI locale (docs site: zh root, en under /en)", () => {
  assert.equal(getPiWebChangelogUrl("zh-CN"), "https://aiti.pw/changelogs/");
  assert.equal(getPiWebChangelogUrl("zh-TW"), "https://aiti.pw/changelogs/");
  assert.equal(getPiWebChangelogUrl("en"), "https://aiti.pw/en/changelogs/");
  assert.equal(getPiWebChangelogUrl("ko"), "https://aiti.pw/en/changelogs/");
  assert.equal(getPiWebChangelogUrl(undefined), "https://aiti.pw/en/changelogs/");
});

test("pi-runtime install guide URL follows the UI locale", () => {
  assert.equal(getPiWebInstallGuideUrl("zh-CN"), "https://aiti.pw/guide/install.html#pi-runtime");
  assert.equal(getPiWebInstallGuideUrl("zh-TW"), "https://aiti.pw/guide/install.html#pi-runtime");
  assert.equal(getPiWebInstallGuideUrl("en"), "https://aiti.pw/en/guide/install.html#pi-runtime");
  assert.equal(getPiWebInstallGuideUrl(undefined), "https://aiti.pw/en/guide/install.html#pi-runtime");
});

test("fork build suffix (-aiti.N): dpkg-style ordering — suffix beats bare same core", () => {
  assert.equal(isNewerStableVersion("0.16.0-aiti.1", "0.16.0"), true);
  assert.equal(isNewerStableVersion("0.16.0", "0.16.0-aiti.1"), false);
  assert.equal(isNewerStableVersion("0.16.0-aiti.2", "0.16.0-aiti.1"), true);
  assert.equal(isNewerStableVersion("0.16.0-aiti.10", "0.16.0-aiti.9"), true);
  assert.equal(isNewerStableVersion("0.16.0-aiti.1", "0.16.0-aiti.1"), false);
});

test("fork build suffix: upstream core dominates over fork suffix", () => {
  assert.equal(isNewerStableVersion("0.16.0-aiti.1", "0.15.9"), true);
  assert.equal(isNewerStableVersion("0.16.1", "0.16.0-aiti.3"), true);
  assert.equal(isNewerStableVersion("0.16.0-aiti.3", "0.16.1"), false);
  assert.equal(isNewerStableVersion("0.15.7-aiti.99", "0.16.0"), false);
});

test("fork build suffix: parse + update guide URL", () => {
  assert.deepEqual(parseAppVersion("0.16.0-aiti.1"), { parts: [0, 16, 0], fork: 1 });
  assert.deepEqual(parseAppVersion("0.15.7"), { parts: [0, 15, 7], fork: 0 });
  assert.equal(parseAppVersion("0.16.0-aiti"), null);
  assert.equal(parseAppVersion("0.16.0-beta.1"), null);
  assert.equal(
    getPiWebUpdateGuideUrl("0.16.0-aiti.1"),
    "https://aiti.pw/guide/update.html",
  );
});

// ---- Install-mode detection (resolveInstallMode / buildInstallInfo) ----

const { buildInstallInfo, resolveInstallMode } = await jiti.import("./app-update.ts");

test("install mode: archive marker wins over everything else", () => {
  assert.equal(resolveInstallMode({ hasReleaseTxt: true, hasDockerEnv: true, hasGitDir: true, npmKind: "global" }), "archive");
  assert.equal(resolveInstallMode({ hasReleaseTxt: true, hasDockerEnv: false, hasGitDir: false, npmKind: "other" }), "archive");
});

test("install mode: docker and git outrank npm kinds", () => {
  assert.equal(resolveInstallMode({ hasReleaseTxt: false, hasDockerEnv: true, hasGitDir: true, npmKind: "global" }), "docker");
  assert.equal(resolveInstallMode({ hasReleaseTxt: false, hasDockerEnv: false, hasGitDir: true, npmKind: "global" }), "git");
});

test("install mode: npm global vs npx vs other", () => {
  assert.equal(resolveInstallMode({ hasReleaseTxt: false, hasDockerEnv: false, hasGitDir: false, npmKind: "global" }), "npm-global");
  assert.equal(resolveInstallMode({ hasReleaseTxt: false, hasDockerEnv: false, hasGitDir: false, npmKind: "bun-global" }), "npm-global", "a bun global install updates in place too");
  assert.equal(resolveInstallMode({ hasReleaseTxt: false, hasDockerEnv: false, hasGitDir: false, npmKind: "npx" }), "npx");
  assert.equal(resolveInstallMode({ hasReleaseTxt: false, hasDockerEnv: false, hasGitDir: false, npmKind: "other" }), "other");
});

test("install info: only archive and npm-global are self-updatable", () => {
  assert.deepEqual(buildInstallInfo({ hasReleaseTxt: true, hasDockerEnv: false, hasGitDir: false, npmKind: "other" }), { supported: true, mode: "archive" });
  assert.deepEqual(buildInstallInfo({ hasReleaseTxt: false, hasDockerEnv: false, hasGitDir: false, npmKind: "global" }), { supported: true, mode: "npm-global" });
  assert.deepEqual(buildInstallInfo({ hasReleaseTxt: false, hasDockerEnv: false, hasGitDir: false, npmKind: "bun-global" }), { supported: true, mode: "npm-global" });
  assert.deepEqual(buildInstallInfo({ hasReleaseTxt: false, hasDockerEnv: false, hasGitDir: true, npmKind: "other" }), { supported: false, mode: "git" });
  assert.deepEqual(buildInstallInfo({ hasReleaseTxt: false, hasDockerEnv: true, hasGitDir: false, npmKind: "other" }), { supported: false, mode: "docker" });
  assert.deepEqual(buildInstallInfo({ hasReleaseTxt: false, hasDockerEnv: false, hasGitDir: false, npmKind: "npx" }), { supported: false, mode: "npx" });
  assert.deepEqual(buildInstallInfo({ hasReleaseTxt: false, hasDockerEnv: false, hasGitDir: false, npmKind: "other" }), { supported: false, mode: "other" });
});
