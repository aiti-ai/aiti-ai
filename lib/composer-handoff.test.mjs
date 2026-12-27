import assert from "node:assert/strict";
import test from "node:test";
import { createJiti } from "jiti";

const jiti = createJiti(import.meta.url, { interopDefault: true, moduleCache: false });
const { shouldDeliverInitialPrompt } = await jiti.import("./composer-handoff.ts");

const IMAGE = { data: "aW1n", mimeType: "image/png" };

test("a text draft is delivered", () => {
  assert.equal(shouldDeliverInitialPrompt("try again", undefined), true);
});

test("an image-only draft is delivered (the composer accepts empty text with images)", () => {
  assert.equal(shouldDeliverInitialPrompt("", [IMAGE]), true);
  assert.equal(shouldDeliverInitialPrompt(undefined, [IMAGE]), true);
});

test("blank text without images delivers nothing", () => {
  assert.equal(shouldDeliverInitialPrompt("", undefined), false);
  assert.equal(shouldDeliverInitialPrompt("   \n", []), false);
  assert.equal(shouldDeliverInitialPrompt(undefined, undefined), false);
});

test("text plus images is delivered (the images ride along)", () => {
  assert.equal(shouldDeliverInitialPrompt("look at this", [IMAGE]), true);
});
