/**
 * action-tones tests — tone table integrity + resolution contract.
 *
 * resolveActionTone priority: item.tone → item.type → fallback → content.
 * actionToneStyle applies modifiers after the tone: unavailable, then danger
 * (danger wins colors, keeps the command font, never resets opacity).
 */
import assert from "node:assert/strict";
import test from "node:test";
import {
  TONE_NAMES, TYPE_TONE, TONE_STYLE, DANGER_STYLE, UNAVAILABLE_STYLE,
  resolveActionTone, toneStyle, actionToneStyle,
} from "../client/src/action-tones.js";

test("tone table is complete; content is the untouched base", () => {
  for (const name of TONE_NAMES) assert.ok(TONE_STYLE[name], `missing tone: ${name}`);
  assert.deepEqual(TONE_STYLE.content, {});
  assert.deepEqual(toneStyle("content"), {});
  // Unknown tones degrade to content, never throw.
  assert.deepEqual(toneStyle("mystery"), {});
});

test("type table only maps to declared tones", () => {
  for (const [type, tone] of Object.entries(TYPE_TONE)) {
    assert.ok(TONE_NAMES.includes(tone), `${type} → unknown tone ${tone}`);
  }
});

test("explicit item.tone wins over type and fallback", () => {
  assert.equal(resolveActionTone({ tone: "navigate", type: "command" }, "outbound"), "navigate");
  // Invalid explicit tone is ignored.
  assert.equal(resolveActionTone({ tone: "mystery", type: "share" }, "content"), "outbound");
});

test("semantic type mapping (provider shapes)", () => {
  assert.equal(resolveActionTone({ type: "command" }), "command");
  assert.equal(resolveActionTone({ type: "share" }), "outbound");
  assert.equal(resolveActionTone({ type: "new-session" }), "outbound");
  assert.equal(resolveActionTone({ type: "url" }), "outbound");
  assert.equal(resolveActionTone({ type: "file" }), "navigate");
  assert.equal(resolveActionTone({ type: "folder-open" }), "navigate");
  assert.equal(resolveActionTone({ type: "reveal" }), "navigate");
  assert.equal(resolveActionTone({ type: "copy" }), "content");
  assert.equal(resolveActionTone({ type: "chevron-down" }), "toggle");
});

test("unknown / missing type falls back, then content", () => {
  assert.equal(resolveActionTone({ type: "mystery" }, "command"), "command");
  assert.equal(resolveActionTone({}, "outbound"), "outbound");
  assert.equal(resolveActionTone({}), "content");
  assert.equal(resolveActionTone({ type: "mystery" }, "mystery"), "content");
});

test("danger overrides tone colors but keeps the command font", () => {
  const { tone, style } = actionToneStyle({ type: "command", danger: true });
  assert.equal(tone, "command");
  assert.equal(style.fontFamily, TONE_STYLE.command.fontFamily);
  assert.deepEqual(style.color, DANGER_STYLE.color);
  assert.deepEqual(style.background, DANGER_STYLE.background);
});

test("unavailable applies below danger and danger never resets opacity", () => {
  const un = actionToneStyle({ type: "file", unavailable: true }).style;
  assert.equal(un.opacity, UNAVAILABLE_STYLE.opacity);
  assert.deepEqual(un.color, UNAVAILABLE_STYLE.color);
  const both = actionToneStyle({ type: "file", unavailable: true, danger: true }).style;
  assert.deepEqual(both.color, DANGER_STYLE.color);
  assert.equal(both.opacity, UNAVAILABLE_STYLE.opacity);
});

test("resolved styles are copies (providers cannot mutate the shared table)", () => {
  const a = toneStyle("navigate");
  a.color = "red";
  assert.notEqual(TONE_STYLE.navigate.color, "red");
  const b = actionToneStyle({ type: "command" }).style;
  b.background = "black";
  assert.notEqual(TONE_STYLE.command.background, "black");
});
