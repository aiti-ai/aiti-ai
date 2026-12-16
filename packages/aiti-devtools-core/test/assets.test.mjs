/**
 * assets.test.mjs —— 默认资产目录解析（平台路径回归）  // cjk-ok
 * 用法：node test/assets.test.mjs  // cjk-ok
 *
 * 回归：默认目录曾用 `new URL("../assets/", import.meta.url).pathname`。Windows 上 pathname 是  // cjk-ok
 * `/C:/Users/…`（前导斜杠 + 正斜杠），再 join 得到 `\C:\Users\…`，每次 fs 读取 ENOENT，开发服务器  // cjk-ok
 * 上 `/aiti/*` 全部 404。改用 fileURLToPath 后本用例在 Windows 上才会通过——CI 需要 windows-latest  // cjk-ok
 * 跑这一组，Linux/macOS 无法暴露该差异（两者的 pathname 本身就是合法路径）。  // cjk-ok
 */
import assert from "node:assert/strict";
import { ASSET_NAMES, loadAssets } from "../src/assets.ts";

const assets = loadAssets();
assert.deepEqual(
  Object.keys(assets).sort(),
  ASSET_NAMES.map((name) => "/" + name).sort(),
  "loadAssets() without assetsDir must load every shipped asset from this package's assets/",
);
for (const [key, file] of Object.entries(assets)) {
  assert.equal(typeof file.content, "string");
  assert.ok(file.content.length > 0, `${key} must not be empty`);
  assert.match(file.type, key.endsWith(".js") ? /javascript/ : /html/);
}

// An explicit assetsDir still wins (the consumer-side workaround must keep working).
const warn = console.warn;
console.warn = () => {};
try {
  assert.deepEqual(loadAssets("/definitely/not/here"), {}, "a missing assetsDir must report each miss, not fall back to the default");
} finally {
  console.warn = warn;
}

console.log("assets.test.mjs ok");