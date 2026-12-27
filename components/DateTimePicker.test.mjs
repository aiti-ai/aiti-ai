import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const read = async (rel) => (await readFile(new URL(rel, import.meta.url), "utf8")).replace(/\r\n/g, "\n");
const control = await read("./DelayedSendControl.tsx");
const picker = await read("./DateTimePicker.tsx");

test("exact-time mode uses the in-house picker instead of the native datetime input", () => {
  assert.match(control, /import \{ DateTimePicker \} from "\.\/DateTimePicker(?:\.tsx?)?";/);
  assert.match(control, /<DateTimePicker\s+value=\{atInput\}\s+onChange=\{setAtInput\}/);
  assert.doesNotMatch(control, /type="datetime-local"/);
});

test("picker edits a draft and only commits it through the explicit OK action", () => {
  assert.match(picker, /const \[draft, setDraft\]/);
  assert.match(picker, /const confirm = \(\) => \{/);
  assert.match(picker, /onChange\(draft\)/);
  assert.match(picker, /chat\.delayedSendDateTimeOk/);
  assert.match(picker, /chat\.delayedSendToday/);
});
