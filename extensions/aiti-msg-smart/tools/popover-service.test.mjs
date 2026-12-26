/**
 * 跨扩展出口回归测试（aiti-editor markdown 预览集成本弹层引擎）：
 *  - 弹层引擎以客户端服务 `aiti-msg-smart.popover` 开放（open/close）
 *  - 渲染上下文 rcx 缺省顶层文档（聊天路径零变化），仅 info.doc/win 可搬到别的同源文档
 *  - info.float / info.decorateQuote / info.caps 三个扩展点接入到位
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const clientSrc = await readFile(new URL("../client/src/index.js", import.meta.url), "utf8");

test("popover 服务：注册 aiti-msg-smart.popover（open/close，走同一个 ph；划选 info 分流划选引擎）", () => {
  assert.match(clientSrc, /ctx\.registerExtService\?\.\("aiti-msg-smart\.popover"/);
  assert.match(clientSrc, /open: \(info\) => \{\s*\n\s*if \(!info\) return;/);
  assert.match(clientSrc, /if \(info\.isSelection && \(info\.range \|\| info\.rect\)\) \{ openSelectionCard\(info\.text, info\.range \|\| null, info\.element, info\); return; \}\s*\n\s*ph\(info\);/);
  // close 必须清 state.opening + 浮层监听（清不干净 → 下次点击 toggle 误判）
  assert.match(clientSrc, /close: \(\) => \{[\s\S]*?state\.opening = null;[\s\S]*?clearFloat\(\);/);
});

test("渲染上下文：rcx 缺省顶层文档/窗口（聊天路径不受影响）", () => {
  // 初值 + setRcx 缺省都回落顶层
  assert.match(clientSrc, /let rcx = \{ doc: typeof document !== "undefined" \? document : null/);
  assert.match(clientSrc, /function setRcx\(info\) \{[\s\S]*?\(info && info\.doc\) \|\| \(typeof document/);
  // ph 入口按 info 重设（每次开弹层都重新解析，framed 与聊天互不串味）
  assert.match(clientSrc, /const ph = \(info\) => \{\s*\n\s*setRcx\(info\);/);
  // Top-level delegates (selection/inline code) reset rcx explicitly in case it still points at a
  // framed popover's iframe; the ext path re-points it at the container doc/win instead.
  assert.match(clientSrc, /function openSelectionCard\(text, range, msgEl, ext\) \{\s*\n\s*setRcx\(ext \? \{ doc: ext\.doc, win: ext\.win \} : null\);/);
  assert.match(clientSrc, /setRcx\(null\); \/\/ 行内 code 弹层恒在顶层文档/);
});

test("扩展点：float（非行级也浮层）/ decorateQuote（引用加前缀）/ caps（能力裁剪）", () => {
  // renderCard 浮层判据：行级元素或 info.float
  assert.match(clientSrc, /const isFloat = isLineEl\(info\.element\) \|\| !!info\.float;/);
  // decorateQuote 缺省恒等，接入 onPick / onNewSession
  assert.match(clientSrc, /const deco = \(s\) => \(typeof info\.decorateQuote === "function" \? info\.decorateQuote\(s\) : s\);/);
  assert.match(clientSrc, /ctx\.appendText\(deco\(quote\)\);/);
  assert.match(clientSrc, /text: deco\(quote\),/);
  // caps 优先、缺失回落 feature 开关
  assert.match(clientSrc, /return c && typeof c\[key\] === "boolean" \? c\[key\] : featureEnabled\("recognizer\." \+ key\);/);
  for (const cap of ["question", "file", "url", "providers"]) {
    assert.match(clientSrc, new RegExp(`capsOf\\("${cap}"\\)`), `caps 未接入: ${cap}`);
  }
});

test("float card clamping: measured size fits the viewport on every path (chat and framed)", () => {
  // The old framed-only gate let a tall card (URL expose form) hang below the viewport in chat.
  assert.match(clientSrc, /function placeFixedCard\(cardEl, r\)/);
  assert.match(clientSrc, /const ch = cardEl\.offsetHeight \|\| 0;/);
  assert.match(clientSrc, /top = up >= 8 \? up : Math\.max\(8, vh - 8 - ch\);/);
  // cardStyle's in-flow marginTop must not push the fixed card past the clamped fit
  assert.match(clientSrc, /cardEl\.style\.marginTop = "0px";/);
  assert.doesNotMatch(clientSrc, /const framed = !!\x28/);
});

test("卡片点击穿透只针对非交互区：表单控件 / 可选择文本 / interactive 区块保持可点", () => {
  // The card container is pointer-events:none (clicks pass through to the covered source line), but interactive elements must restore auto,
  // otherwise the expose form's select/input/checkbox cannot be clicked and the click lands below the card → the outside-click listener closes the popover.
  for (const sel of ["button", "input", "select", "textarea", "option", "label", "a", "[data-msg-smart-selectable]", "[data-msg-smart-interactive]"]) {
    assert.ok(clientSrc.includes(`[data-msg-smart-card] ${sel}`), `pointer-events 白名单缺: ${sel}`);
  }
  // The expose form root is marked interactive (scroll container + controls are interactive as a whole)
  assert.match(clientSrc, /key: "expose-panel", "data-msg-smart-interactive": "1"/);
  // mousedown does not swallow the default behavior of form controls / labels / interactive blocks (focus, checking, scrollbar drag)
  assert.match(clientSrc, /target\.closest\("input,textarea,select,option,label,a,\[data-msg-smart-selectable\],\[data-msg-smart-interactive\]"\)/);
});

test("expose form: protocol follows the URL scheme on dead-port tcp fallback; feedback stays visible; autofill blocked", async () => {
  assert.match(clientSrc, /const protocol = defaultExposeProtocol\(analysis, detect && detect\.protocol\)/);
  // Invisible feedback made a click on Expose look dead: error/result + submit live in a sticky footer.
  assert.match(clientSrc, /"data-msg-smart-expose-footer": "1"/);
  assert.match(clientSrc, /position: "sticky", bottom: "-6px"/);
  assert.match(clientSrc, /"data-msg-smart-expose-feedback": "error"/);
  assert.match(clientSrc, /"data-msg-smart-expose-feedback": "result"/);
  // Validation points at the checkbox instead of echoing its label as an error.
  assert.match(clientSrc, /ex\.error = T\.exposeNeedRisk/);
  assert.match(clientSrc, /ex\.error = T\.exposeNeedOwnHost/);
  // Saved site credentials must not autofill into tunnel params (ngrok Authtoken).
  assert.match(clientSrc, /autoComplete: s\.type === "password" \? "new-password" : "off"/);
  assert.match(clientSrc, /type: "text", value: String\(value \?\? ""\), autoComplete: "off"/);
  const indexSrc = await readFile(new URL("../index.ts", import.meta.url), "utf8");
  assert.equal((indexSrc.match(/"url\.expose\.needRisk"/g) || []).length, 3);
  assert.equal((indexSrc.match(/"url\.expose\.needOwnHost"/g) || []).length, 3);
});

test("expose form: presets match the service-tunnels Ports page (last used, dropdown, save as, delete)", async () => {
  // status + last-used preset fetched in parallel; the last-used config fills the form
  assert.match(clientSrc, /body: JSON\.stringify\(\{ action: "preset-load", id: "__last__" \}\)/);
  assert.match(clientSrc, /if \(ex\.lastUsedAt && lastUsed\) \{\s*\n\s*ex\.form = coerceFormToStatus\(applyPresetConfig\(ex\.form, lastUsed\), status\);/);
  // preset list + timestamp come from status.exposePresets (same payload the Ports page reads)
  assert.match(clientSrc, /ex\.presets = status\.exposePresets\.presets/);
  assert.match(clientSrc, /ex\.lastUsedAt = status\.exposePresets\.lastUsedAt/);
  // switching the dropdown loads a preset; saving/deleting use the shared preset actions
  assert.match(clientSrc, /action: "preset-load", id \}/);
  assert.match(clientSrc, /action: "preset-save", name, presetConfig: presetConfigFromForm\(ex\.form\)/);
  assert.match(clientSrc, /action: "preset-delete", id: ex\.presetId/);
  // a successful expose becomes the new last-used entry (the server records it too)
  assert.match(clientSrc, /ex\.lastUsedAt = Date\.now\(\);\s*\n\s*ex\.presetId = "__last__";/);
  // every new T.* key exists in all three locale tables (zh-CN / en / zh-TW)
  const indexSrc = await readFile(new URL("../index.ts", import.meta.url), "utf8");
  for (const key of ["url.expose.preset", "url.expose.presetHint", "url.expose.presetLastUsed", "url.expose.presetLastUsedNone", "url.expose.presetSaveAs", "url.expose.presetSaveAsHint", "url.expose.presetSave", "url.expose.presetCancel", "url.expose.presetNamePlaceholder", "url.expose.presetDelete", "url.expose.presetDeleteHint", "url.expose.presetLoadFailed"]) {
    assert.equal((indexSrc.match(new RegExp(`"${key.replace(/\./g, "\\.")}"`, "g")) || []).length, 3, key);
  }
});

test("selection card vertical fit: measured card height decides below → above → clamp", () => {
  // A tall card (the expose form) used to hang below the viewport under a 130px check.
  assert.match(clientSrc, /const cardH = \(card && card\.offsetHeight\) \|\| 0;/);
  assert.match(clientSrc, /if \(top \+ cardH > vh - 8\)/);
  assert.match(clientSrc, /top = up >= 8 \? up : Math\.max\(8, vh - 8 - cardH\);/);
});

test("float card refits when its own size changes (async expose form)", () => {
  assert.match(clientSrc, /new ResizeObserver\(/);
  assert.match(clientSrc, /observeFloatCard\(cardEl, el, info\.rowIndex\)/);
  assert.match(clientSrc, /floatResizeObserver\.disconnect\(\)/);
});
