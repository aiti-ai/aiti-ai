import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { jsx: { runtime: "automatic" }, tsconfigPaths: true });
const React = await jiti.import("react");
const { renderToStaticMarkup } = await jiti.import("react-dom/server");
const { I18nProvider } = await jiti.import("@/hooks/useI18n");
const { enMessages } = await jiti.import("@/lib/i18n/messages/en.ts");
const { UpdateRow, UpdateSection, describeUpdatePill, desktopNote, desktopUpdatePending, runtimeVersions, summarizeUpdateSources } = await jiti.import("./UpdateCenterDialog.tsx");
const source = await readFile(new URL("./UpdateCenterDialog.tsx", import.meta.url), "utf8");

const h = React.createElement;

function interpolate(template, params = {}) {
  return template.replace(/\{(\w+)\}/g, (_, name) => String(params[name] ?? `{${name}}`));
}

const t = (key, params) => interpolate(enMessages[key] ?? key, params);

test("the pill sums the three categories and names each one in its tooltip", () => {
  const none = summarizeUpdateSources({ appUpdateAvailable: false, extensions: 0, plugins: 0, partial: false });
  assert.equal(none.count, 0);
  assert.deepEqual(describeUpdatePill(none, t), {
    label: "Up to date",
    tooltip: "Everything is up to date",
    active: false,
  });

  const some = summarizeUpdateSources({
    appUpdateAvailable: true,
    appLatestVersion: "0.21.0-aiti.5",
    extensions: 2,
    plugins: 1,
    partial: false,
  });
  assert.equal(some.count, 4);
  const pill = describeUpdatePill(some, t);
  assert.equal(pill.label, "Update 4");
  assert.equal(pill.active, true);
  // All three categories are spelled out explicitly, not just the total.
  assert.equal(pill.tooltip, "Pi Web v0.21.0-aiti.5 · 2 extension(s) · 1 plugin(s)");
});

test("a partially failed check still renders, without pretending the count is final", () => {
  const state = summarizeUpdateSources({ appUpdateAvailable: false, extensions: 1, plugins: 0, partial: true });
  assert.equal(state.count, 1);
  assert.equal(state.partial, true);
  assert.equal(describeUpdatePill(state, t).active, true);
});

test("a section renders its title and actions; a row renders versions, badges and its result", () => {
  const html = renderToStaticMarkup(h(UpdateSection, {
    title: "Extensions (1)",
    actions: h("button", { type: "button" }, "Update"),
    children: h(UpdateRow, {
      name: "aiti-ai-speek",
      badges: ["npm"],
      versions: "0.2.3 → 0.2.10",
      note: "note line",
      result: { ok: false, text: "Update failed: boom" },
      actionLabel: "Update",
      onAction: () => {},
    }),
  }));

  assert.match(html, /<section[^>]*><div[^>]*><span>Extensions \(1\)<\/span>/);
  assert.match(html, /aiti-ai-speek/);
  assert.match(html, />npm</);
  assert.match(html, /0\.2\.3 → 0\.2\.10/);
  assert.match(html, /note line/);
  assert.match(html, /Update failed: boom/);
  assert.match(html, /<button type="button"[^>]*>Update<\/button>/);
});

test("a row without an action is not clickable (uncheckable packages say why)", () => {
  const html = renderToStaticMarkup(h(UpdateRow, {
    name: "local-plugin",
    note: "Not checkable automatically",
    actionLabel: "Update",
    disabled: true,
  }));
  assert.doesNotMatch(html, /<button/);
  assert.match(html, /Not checkable automatically/);
});

test("the dialog wires each category to its own mechanism", () => {
  // 1 — app: the updater service first, the guide dialog as the fallback.
  assert.match(source, /getExtClientService<\(\) => Promise<unknown>>\("aiti-updater\.launch"\)/);
  assert.match(source, /setGuideOpen\(true\)/);
  assert.match(source, /<UpdateGuideDialog update=\{app\.data\}/);
  // 2 — extensions: the extman update endpoints, never a local installer.
  assert.match(source, /apiUrl\("\/api\/extensions\/aiti-extman\/update-all"\)/);
  assert.match(source, /apiUrl\("\/api\/extensions\/aiti-extman\/ops"\)/);
  assert.match(source, /action: "install", source: entry\.installable/);
  // 3 — pi plugins: the host route, which runs the official package manager.
  assert.match(source, /apiUrl\("\/api\/pi-update"\)/);
  assert.match(source, /action: "plugins",\s*cwd,/);
  // A plugin can carry a piWeb half: reload the host after the install so the
  // extension tier picks up the new code; extman's own ops already reloaded
  // server-side, so those only resync the client caches.
  assert.match(source, /await reloadExtensions\(\)/);
  assert.match(source, /reloadExtensions\(\{ resyncOnly: true \}\)/);
});

test("update all runs plugins → extensions → app (the app restarts the server)", () => {
  const body = source.slice(source.indexOf("const updateAll = useCallback("), source.indexOf("const refresh = useCallback("));
  const plugins = body.indexOf("updatePlugins(pluginUpdates)");
  const extensions = body.indexOf("updateAllExtensions()");
  const app = body.indexOf("updateApp()");
  assert.ok(plugins > 0 && extensions > plugins && app > extensions, `order was ${plugins}/${extensions}/${app}`);
  // A failed category stops the run before anything restarts.
  assert.match(body, /if \(!ok\) \{\s*setProgress\(t\("updateCenter\.partialFailure"/);
});

test("the dialog degrades when the extension manager is absent", () => {
  assert.match(source, /response\.status === 404 \|\| response\.status === 400\) return \{ entries: \[\], unavailable: true \}/);
  assert.match(source, /t\("updateCenter\.extensionsUnavailable"\)/);
  assert.match(source, /getExtClientService<\(query\?: string\) => void>\("aiti-extman\.open"\)/);
});

test("the runtime row explains the follow-app policy instead of offering a fake action", () => {
  assert.match(source, /t\("updateCenter\.piRuntimeFollowApp"\)/);
  assert.match(source, /t\("updateCenter\.piRuntimeUpstream", \{ version: pi\.data\.runtime\.latestVersion \}\)/);
  assert.match(source, /t\("updateCenter\.piRuntimePath"\)/);
  // The runtime action opens the docs' pi-runtime section (it ships with the app).
  assert.match(source, /onAction=\{pi\.data\.runtime\.updateAvailable \? \(\) => window\.open\(getPiWebInstallGuideUrl\(locale\), "_blank", "noopener"\) : undefined\}/);
  assert.doesNotMatch(source, /npm install|npmInstall|--prefix/);
});

test("the runtime version cell shows the arrow only for a real update", () => {
  const runtime = (extra) => ({ currentVersion: "1.10.0", latestVersion: "1.10.0", updateAvailable: false, source: "bundled", ...extra });
  // No update: one version, never "v1.10.0 → v1.10.0".
  assert.equal(runtimeVersions(runtime({}), t), "v1.10.0");
  assert.equal(runtimeVersions(runtime({ updateAvailable: true, latestVersion: "1.11.0" }), t), "v1.10.0 → v1.11.0");
  // Unknown latest with a known update keeps the arrow honest about the gap.
  assert.equal(runtimeVersions(runtime({ updateAvailable: true, latestVersion: null }), t), "v1.10.0 → ?");
  // No resolvable CLI: nothing to show.
  assert.equal(runtimeVersions(runtime({ currentVersion: null }), t), undefined);
});

test("the shell renders without a DOM (server render parity)", () => {
  const html = renderToStaticMarkup(h(I18nProvider, null, h(UpdateSection, { title: "Pi & plugins (0)" }, h(UpdateRow, {
    name: "Pi runtime",
    versions: "v1.8.0 → v1.8.0",
    badges: ["bundled"],
  }))));
  assert.match(html, /Pi &amp; plugins \(0\)/);
  assert.match(html, /Pi runtime/);
});

test("the update check runs once per page, in the pill that owns the update center", () => {
  // The three-source check moved out of ChatWindow into the update center; the
  // page-level singleton keeps a later header from re-asking (and from growing
  // a pill in its first paint).
  assert.match(source, /let summaryCheck: Promise<UpdateSummaryState> \| null = null;\s*let summaryValue: UpdateSummaryState \| null = null;/);
  assert.match(source, /summaryCheck \?\?= checkUpdateSummary\(cwd\)/);
  assert.match(source, /useState<UpdateSummaryState \| null>\(\(\) => summaryValue\);/);
  assert.match(source, /if \(summaryValue\) return;\s*let cancelled = false;/);
  // Every source is asked through apiUrl (basePath deployments).
  assert.match(source, /fetch\(apiUrl\(`\/api\/app-update\$\{force \? "\?force=1" : ""\}`\)/);
  assert.match(source, /apiUrl\(`\/api\/extensions\/aiti-extman\/updates\$\{force \? "\?force=1" : ""\}`\)/);
  assert.match(source, /apiUrl\(`\/api\/pi-update\?\$\{query\}`\)/);
  assert.match(source, /apiUrl\(`\/api\/desktop-update\$\{force \? "\?force=1" : ""\}`\)/);
  // No polling: one check per page, one forced re-check when the dialog opens.
  assert.doesNotMatch(source, /setInterval|setTimeout\(\s*\(\)\s*=>\s*void loadAll/);
});

test("the app row carries its own forced refresh (the server caches the verdict for 12 h)", () => {
  // The row button re-asks the registry through ?force=1 and updates the row in
  // place; the page-level pill check stays cache-friendly (no force).
  assert.match(source, /const refreshApp = useCallback/);
  assert.match(source, /const data = await fetchAppUpdate\(true\);/);
  assert.match(source, /refreshing=\{appRefreshing\}/);
  assert.match(source, /refreshLabel=\{t\("updateCenter\.checkAgain"\)\}/);
  // Opening the dialog / "check again" bypasses the cache too.
  assert.match(source, /const app = fetchAppUpdate\(true\)\.then/);
  // The pill's page-scoped check does not force (12 h cache stays warm).
  assert.match(source, /fetchAppUpdate\(\),/);
});

test("a row renders its refresh button when told to", () => {
  const withRefresh = renderToStaticMarkup(h(UpdateRow, {
    name: "Pi Web",
    versions: "v0.23.0",
    onRefresh: () => {},
    refreshLabel: "Check again",
  }));
  assert.match(withRefresh, /aria-label="Check again"/);
  assert.match(withRefresh, /<svg/);
  const without = renderToStaticMarkup(h(UpdateRow, { name: "Pi Web", versions: "v0.23.0" }));
  assert.doesNotMatch(without, /aria-label="Check again"/);
});

test("the desktop app counts as an update source only when it asks for action", async () => {
  const { DESKTOP_NOT_STARTED_REASON } = await jiti.import("../lib/desktop-update.ts");
  const base = { supported: true, current: "0.1.0", latest: "0.1.0", updateAvailable: false, shell: { current: "0.3.1", latest: "0.3.1", updateAvailable: false }, installMode: "deb", channel: "stable", actions: [], notesUrl: null, source: "manifest", compat: { piWebMeetsDesktopMin: true, desktopMeetsPiWebMin: true, requiredDesktop: null, requiredPiWeb: ">=0.22.0" } };
  assert.equal(desktopUpdatePending(null), false);
  assert.equal(desktopUpdatePending(base), false);
  assert.equal(desktopUpdatePending({ ...base, updateAvailable: true }), true);
  assert.equal(desktopUpdatePending({ ...base, compat: { ...base.compat, piWebMeetsDesktopMin: false } }), true, "a compat gate asks for action too");
  assert.equal(desktopUpdatePending({ ...base, supported: false, reason: DESKTOP_NOT_STARTED_REASON }), false);
  const count = summarizeUpdateSources({ appUpdateAvailable: false, extensions: 0, plugins: 0, desktopUpdateAvailable: true, partial: false });
  assert.equal(count.count, 1);
  const t = (key, params) => `${key}${params ? ` ${JSON.stringify(params)}` : ""}`;
  assert.equal(desktopNote(base, t), "updateCenter.upToDate");
  assert.equal(desktopNote({ ...base, latest: null }, t), "updateCenter.versionUnknown", "an unpublished channel is unknown, not up to date");
  assert.equal(desktopNote({ ...base, compat: { ...base.compat, piWebMeetsDesktopMin: false } }, t), 'updateCenter.desktopNeedsPiWeb {"version":">=0.22.0"}');
  assert.equal(desktopNote({ ...base, compat: { ...base.compat, desktopMeetsPiWebMin: false, requiredDesktop: "0.1.0" } }, t), 'updateCenter.piWebNeedsDesktop {"version":"0.1.0"}');
  assert.equal(desktopNote({ ...base, source: "unavailable" }, t), "updateCenter.desktopSourceUnavailable");
  assert.equal(desktopNote({ ...base, updateAvailable: true }, t), undefined, "an update has the arrow in the versions column");
});
