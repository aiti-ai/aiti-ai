/**
 * i18n · locale text contract for the branch "reference in a new session" prefill.
 * The prefill must be a neutral branch reference: these strings carry only the branch
 * label, while the @<dir>/ part is composed by new-session-cwd's buildAtText at the
 * call site. No task instruction (summarize / relative-to-main) may leak in here.
 */
import test from "node:test";
import assert from "node:assert/strict";
import { makeT } from "./i18n.mjs";

const BRANCH = "merge-upstream-20261221";
const LOCALES = ["zh-CN", "en", "zh-TW"];

test("branchAtNewLabel is a neutral branch label in all locales", () => {
  for (const locale of LOCALES) {
    const label = makeT(locale)("branchAtNewLabel", BRANCH);
    assert.ok(label.includes(BRANCH), `${locale}: label must contain the branch name`);
    assert.ok(!/summariz|relative|梳理|相對|相对/i.test(label), `${locale}: label must not be a task instruction: ${label}`);
  }
});

test("branch label matches the locale wording", () => {
  assert.equal(makeT("en")("branchAtNewLabel", BRANCH), `branch ${BRANCH}`);
  assert.equal(makeT("zh-CN")("branchAtNewLabel", BRANCH), `分支 ${BRANCH}`);
  assert.equal(makeT("zh-TW")("branchAtNewLabel", BRANCH), `分支 ${BRANCH}`);
});

test("branchAtNewTitle no longer promises a prefilled summarize request", () => {
  for (const locale of LOCALES) {
    const title = makeT(locale)("branchAtNewTitle");
    assert.ok(!/梳理請求|梳理请求|summarize request|prefilled\)/i.test(title), `${locale}: stale title: ${title}`);
    assert.ok(/引用|reference/i.test(title), `${locale}: title must describe a reference: ${title}`);
  }
});
