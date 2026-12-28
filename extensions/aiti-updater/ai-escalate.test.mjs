/**
 * aiti-updater ai-escalate unit tests — the "@ AI" report must carry everything needed to
 * diagnose an upgrade failure without the reader re-running anything: the command that ran,
 * the intent, the error, the log tail and the next commands. Composer handoff never sends.
 */
import assert from "node:assert/strict";
import test from "node:test";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const mod = await import(path.join(here, "client", "src", "ai-escalate.ts"));
const { buildUpdateFailureText, appendToComposer, escalateLang, tailLines, handoffToComposer, escalateUpdateFailure } = mod;

const report = {
  target: "0.22.2-aiti.1",
  channel: "git",
  installDir: "D:\\workspace\\aiti-ai",
  command: "node bin/pi-web.js update --download --json --dist-dir .next-prod --ref m4-drill",
  intent: "在停服窗口内把源码检出安全地升级到目标提交",
  nextCommands: ["pi-web update --prefetch-status --json", "pi-web update --commit --pkg-dir <安装目录>"],
  error: "1 tracked file(s) have uncommitted changes — commit or stash them first",
  logTail: "[err] Prefetch failed: 1 tracked file(s) have uncommitted changes",
};

test("zh 报告：命令 / 意图 / 错误 / 日志尾 / 后继续命令 一个都不少", () => {
  const text = buildUpdateFailureText(report, "zh");
  for (const needle of [
    "0.22.2-aiti.1",
    "git",
    "D:\\workspace\\aiti-ai",
    "在停服窗口内把源码检出安全地升级到目标提交",
    "--dist-dir .next-prod",
    "uncommitted changes",
    "Prefetch failed",
    "pi-web update --prefetch-status --json",
    "pi-web update --commit",
  ]) {
    assert.ok(text.includes(needle), `报告缺少 ${needle}`);
  }
  assert.match(text, /不要自行执行/, "must tell the AI not to run anything itself");
});

test("en 报告与 zh 同构；空字段不炸", () => {
  const text = buildUpdateFailureText({ ...report, target: "", channel: "", installDir: "", command: "", error: "", logTail: "" }, "en");
  assert.ok(text.includes("Target: ?"));
  assert.ok(text.includes("(command line not recorded)"));
  assert.ok(text.includes("(no error text)"));
  assert.ok(!text.includes("Log tail:"));
});

test("escalateLang / appendToComposer / tailLines", () => {
  assert.equal(escalateLang("zh-CN"), "zh");
  assert.equal(escalateLang("zh-TW"), "zh");
  assert.equal(escalateLang("en"), "en");
  assert.equal(escalateLang(undefined), "en");

  assert.equal(appendToComposer("draft", "report"), "draft\nreport");
  assert.equal(appendToComposer("draft\n\n", "report"), "draft\nreport");
  assert.equal(appendToComposer("", "report"), "report");
  assert.equal(appendToComposer(null, "report"), "report");

  assert.equal(tailLines(["a", "", "b", "c"], 2), "b\nc");
  assert.equal(tailLines(null), "");
});

test("handoffToComposer：追加到草稿并聚焦，不发送；没有 composer 服务时返回 false", () => {
  let value = "half-typed";
  let focused = 0;
  const services = {
    "pi-web.composer": {
      get: (name) => (
        name === "setInputValue" ? (v) => { value = v; }
          : name === "focusComposer" ? () => { focused += 1; }
            : name === "textareaRef" ? { current: { value: "half-typed" } }
              : undefined
      ),
    },
  };
  const ok = handoffToComposer("REPORT", (key) => services[key]);
  assert.equal(ok, true);
  assert.equal(value, "half-typed\nREPORT", "the draft is kept, the report appended");
  assert.equal(focused, 1, "the composer is focused so the user can review");
  assert.equal(handoffToComposer("REPORT", () => undefined), false);
  assert.equal(handoffToComposer("", (key) => services[key]), false);
});

test("escalateUpdateFailure：从 prefetch 失败态拼出报告并追加到草稿", () => {
  let value = "";
  const services = {
    "pi-web.composer": {
      get: (name) => (
        name === "setInputValue" ? (v) => { value = v; }
          : name === "focusComposer" ? () => {}
            : name === "textareaRef" ? { current: { value } }
              : undefined
      ),
    },
  };
  const ok = escalateUpdateFailure({
    pre: { channel: "git", target: "0.27.0", installDir: "/src/aiti-ai" },
    dl: { status: "failed", error: "build failed", log: ["$ npm run build", "boom"] },
    ver: { latestVersion: "0.27.0" },
    lang: "en",
  }, (key) => services[key]);
  assert.equal(ok, true);
  assert.ok(value.includes("npm run build"), "failing command carried into the report");
  assert.ok(value.includes("build failed"), "error carried into the report");
  assert.ok(value.includes("0.27.0"), "target carried into the report");
  assert.equal(escalateUpdateFailure({ pre: {}, dl: null }, () => undefined), false, "no composer → false");
});
