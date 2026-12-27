/**
 * Device-record contract for the desktop host identity.
 *
 * The desktop shell publishes `window.__AITI_DESKTOP_HOST__` (loopback pages
 * only); host-protocol folds it into `deviceInfo().host`. Plain browsers have
 * no global and must keep the old record exactly (no empty host object).
 *
 * Skips when playwright / its browser binary is unavailable.
 * Run: node --test packages/aiti-devtools-core/test/host-protocol-device.test.mjs
 */
import test from "node:test";
import assert from "node:assert/strict";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ASSET = resolve(HERE, "../src/host-protocol.js");

let chromium = null;
try {
  ({ chromium } = await import("playwright"));
} catch {
  /* playwright not installed */
}

async function deviceRecords() {
  if (!chromium) return { skipped: "playwright not installed" };
  let browser;
  try {
    browser = await chromium.launch();
  } catch (e) {
    return { skipped: "chromium unavailable: " + String((e && e.message) || e).split("\n")[0] };
  }
  try {
    const page = await browser.newPage();
    await page.setContent("<!doctype html><html><body></body></html>");
    await page.addScriptTag({ path: ASSET });
    return await page.evaluate(() => {
      const api = window.AitiHostProtocol.create({});
      const plain = api.deviceInfo();
      window.__AITI_DESKTOP_HOST__ = {
        hostname: "devbox",
        platform: "linux",
        arch: "x86_64",
        osVersion: "6.8.0",
        shell: "aiti-desktop-widget",
        shellVersion: "0.3.0",
      };
      const desktop = api.deviceInfo();
      window.__AITI_DESKTOP_HOST__ = { hostname: "devbox" };
      const partial = api.deviceInfo();
      window.__AITI_DESKTOP_HOST__ = { hostname: "", platform: "", arch: "" };
      const empty = api.deviceInfo();
      return { plain, desktop, partial, empty };
    });
  } finally {
    await browser.close();
  }
}

async function iframeDeviceRecord() {
  if (!chromium) return { skipped: "playwright not installed" };
  let browser;
  try {
    browser = await chromium.launch();
  } catch (e) {
    return { skipped: "chromium unavailable: " + String((e && e.message) || e).split("\n")[0] };
  }
  try {
    const page = await browser.newPage();
    await page.setContent("<!doctype html><html><body><iframe id=\"ai\"></iframe></body></html>");
    const frame = page.frames().find((candidate) => candidate !== page.mainFrame());
    if (!frame) return { skipped: "iframe frame not available" };
    await frame.addScriptTag({ path: ASSET });
    await page.evaluate(() => {
      window.__AITI_DESKTOP_HOST__ = { hostname: "parent-host", platform: "linux", arch: "x86_64" };
    });
    return await frame.evaluate(() => window.AitiHostProtocol.create({}).deviceInfo());
  } finally {
    await browser.close();
  }
}

const OUT = await deviceRecords();
const IFRAME = await iframeDeviceRecord();

test("plain browsers keep the old record: no host key at all", (t) => {
  if (OUT.skipped) return t.skip(OUT.skipped);
  assert.equal("host" in OUT.plain, false);
  assert.ok(OUT.plain.browser);
  assert.ok(OUT.plain.os);
});

test("desktop host fields land in device.host", (t) => {
  if (OUT.skipped) return t.skip(OUT.skipped);
  assert.deepEqual(OUT.desktop.host, {
    hostname: "devbox",
    platform: "linux",
    arch: "x86_64",
    osVersion: "6.8.0",
    shell: "aiti-desktop-widget",
    shellVersion: "0.3.0",
  });
});

test("partial host info keeps only the fields that exist", (t) => {
  if (OUT.skipped) return t.skip(OUT.skipped);
  assert.deepEqual(OUT.partial.host, { hostname: "devbox" });
});

test("an empty host object is dropped instead of rendered as blanks", (t) => {
  if (OUT.skipped) return t.skip(OUT.skipped);
  assert.equal("host" in OUT.empty, false);
});

test("an AI window iframe reads the desktop host from its parent", (t) => {
  if (IFRAME.skipped) return t.skip(IFRAME.skipped);
  assert.deepEqual(IFRAME.host, { hostname: "parent-host", platform: "linux", arch: "x86_64" });
});
