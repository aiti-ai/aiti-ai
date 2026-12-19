/**
 * cockpit-i18n.test.mjs - unit checks for the cockpit language layer.
 *
 * Run: node packages/aiti-devtools-pi/test/cockpit-i18n.test.mjs
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";

let pass = 0;
let fail = 0;
const ok = (cond, msg) => { if (cond) pass++; else { fail++; console.error("✗ " + msg); } };
const eq = (a, b, msg) => ok(JSON.stringify(a) === JSON.stringify(b), (msg || "") + " 期望=" + JSON.stringify(b) + " 实际=" + JSON.stringify(a));

const here = dirname(fileURLToPath(import.meta.url));
const script = readFileSync(
  resolve(here, "..", "..", "aiti-devtools-core", "assets", "cockpit-i18n.js"),
  "utf8",
);

/** Fresh jsdom per case so localStorage / location do not leak. */
function load({ url = "http://127.0.0.1:8777/cockpit.html", storage = {} } = {}) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>", {
    url,
    runScripts: "outside-only",
    pretendToBeVisual: true,
  });
  for (const [key, value] of Object.entries(storage)) dom.window.localStorage.setItem(key, value);
  dom.window.eval(script);
  return dom.window;
}

{
  const win = load({ url: "http://127.0.0.1:8777/cockpit.html?lang=en" });
  eq(win.AitiCockpitI18n.getLang(), "en", "t01 ?lang=en");
  win.close();
}

{
  const win = load({
    url: "http://127.0.0.1:8777/cockpit.html?lang=en",
    storage: { __dbg_lang: "zh" },
  });
  eq(win.AitiCockpitI18n.getLang(), "zh", "t02 __dbg_lang 优先于 ?lang=");
  win.close();
}

{
  const win = load({ storage: { "pi-locale": "en" } });
  eq(win.AitiCockpitI18n.getLang(), "en", "t03 pi-locale");
  win.close();
}

{
  const win = load({ storage: { __dbg_lang: "zh" } });
  const i18n = win.AitiCockpitI18n;
  eq(i18n.normalizeLang("zh-TW"), "zh", "t04 zh-TW → zh");
  eq(i18n.normalizeLang("fr-FR"), "en", "t05 fr-FR → en");
  eq(i18n.t("发送"), "发送", "t06 zh 返回源串");
  eq(i18n.t("不存在的 key"), "不存在的 key", "t07 缺翻译回退源串");
  win.close();
}

{
  const win = load({ storage: { __dbg_lang: "en" } });
  const i18n = win.AitiCockpitI18n;
  eq(i18n.t("发送"), "Send", "t08 en 命中词典");
  eq(i18n.t("{0} 个", 3), "3 agents", "t09 占位符替换");
  eq(i18n.t("不存在的 key"), "不存在的 key", "t10 缺翻译回退源串");
  win.close();
}

console.log(`\ncockpit-i18n.test.mjs 结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail === 0 ? 0 : 1);
