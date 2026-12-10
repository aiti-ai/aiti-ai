import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { tsconfigPaths: true });
const { fetchHostingInfo, localizedLabel } = await jiti.import("./hosting-info.ts");

test("a localized backend label resolves per UI locale with an English fallback", () => {
  assert.equal(localizedLabel("pi", "zh-CN"), "pi");
  assert.equal(localizedLabel({ en: "Qoder", zh: "Qoder 助手" }, "zh-CN"), "Qoder 助手");
  assert.equal(localizedLabel({ en: "Qoder", zh: "Qoder 助手" }, "ko"), "Qoder");
  assert.equal(localizedLabel({}, "en"), undefined);
  assert.equal(localizedLabel(null, "en"), undefined);
});

test("the hosting snapshot keeps the fields the dialog shows", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  let seenUrl = "";
  globalThis.fetch = async (url) => {
    seenUrl = String(url);
    return new Response(JSON.stringify({
      ok: true,
      sessionId: "acd278e0",
      nativeSessionId: "acd278e0",
      agent: "pi",
      agentKind: "pi",
      agentLabel: { en: "pi", zh: "pi" },
      mode: "in-process",
      alive: true,
      running: true,
      pid: 31842,
      cwd: "/home/wind/workspace/pi-work",
    }), { headers: { "content-type": "application/json" } });
  };
  const info = await fetchHostingInfo("acd278e0");
  assert.equal(seenUrl, "/api/sessions/acd278e0/hosting");
  assert.equal(info?.agentKind, "pi");
  assert.equal(info?.mode, "in-process");
  assert.equal(info?.pid, 31842);
  assert.equal(info?.cwd, "/home/wind/workspace/pi-work");
});

test("a refused hosting read leaves the dialog without details", async (t) => {
  const original = globalThis.fetch;
  t.after(() => { globalThis.fetch = original; });
  globalThis.fetch = async () => new Response("nope", { status: 404 });
  assert.equal(await fetchHostingInfo("missing"), null);
  assert.equal(await fetchHostingInfo(""), null);
});