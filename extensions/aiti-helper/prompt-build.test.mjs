/**
 * aiti-helper · wrapper prompt assembly unit tests (prompt-build.ts)
 *
 * Covers: both wrapper languages, manual path selection (SKILL.md / SKILL.en.md), the note added when
 * no English manual exists, fill-point field hints (label for zh, key for en), previous turns,
 * `<basePath>` substitution and the system override.
 *
 * Run: node --experimental-strip-types --test extensions/aiti-helper/prompt-build.test.mjs
 */
import assert from "node:assert/strict";
import test from "node:test";

const modPath = new URL("./prompt-build.ts", import.meta.url).pathname;
const { buildHelperPrompt, pickManualPath, fillFieldNames } = await import(modPath);

const base = {
  message: "please fill the parameters",
  cwd: "/repo",
  sessionCtx: { sessionId: "s-1", sessionName: "demo", model: { provider: "p", modelId: "m" } },
  sourcePageId: "page/ai",
  sourceIsAiWin: true,
  contextLabel: "demo scenario",
};

test("中文外壳：上下文字段/用户请求段/无帮助点时无手册段", () => {
  const { prompt, manualPath } = buildHelperPrompt({ ...base, lang: "zh" });
  assert.equal(manualPath, "");
  assert.ok(prompt.startsWith("你是 pi-web 扩展的 AI 助手"));
  assert.ok(prompt.includes("[发起上下文]"));
  assert.ok(prompt.includes("来源会话 ID: s-1"));
  assert.ok(prompt.includes("来源会话名: demo"));
  assert.ok(prompt.includes("工作目录: /repo"));
  assert.ok(prompt.includes("发自: page/ai（AI 主窗口）"));
  assert.ok(prompt.includes("来源模型: p/m"));
  assert.ok(prompt.includes("触发场景: demo scenario"));
  assert.ok(prompt.includes("---\n[用户请求]\nplease fill the parameters"));
  assert.ok(!prompt.includes("[帮助点手册]"));
  assert.ok(!prompt.includes("[回填工作流"));
});

test("英文外壳：无中文残留，来源标注为英文", () => {
  const { prompt } = buildHelperPrompt({ ...base, lang: "en" });
  assert.ok(prompt.startsWith("You are the AI assistant for pi-web extensions."));
  assert.ok(prompt.includes("[Invocation context]"));
  assert.ok(prompt.includes("Source session ID: s-1"));
  assert.ok(prompt.includes("Working directory: /repo"));
  assert.ok(prompt.includes("Sent from: page/ai (AI main window)"));
  assert.ok(prompt.includes("[User request]\nplease fill the parameters"));
  assert.ok(!/[\u3400-\u9fff]/.test(prompt), "English prompt must not contain CJK text");
});

test("英文界面 + SKILL.en.md 存在 → 指英文手册，无『手册是中文』说明", () => {
  const helper = {
    id: "model-params-fill",
    title: "AI 补全参数",
    i18n: { en: { title: "AI: fill in parameters" } },
    skillPath: "/ext/skills/model-params-fill/SKILL.md",
    skillPathEn: "/ext/skills/model-params-fill/SKILL.en.md",
  };
  const built = buildHelperPrompt({ ...base, lang: "en", helper });
  assert.equal(built.manualPath, helper.skillPathEn);
  assert.equal(built.manualIsBaseLang, false);
  assert.ok(built.prompt.includes("Help point: AI: fill in parameters"));
  assert.ok(built.prompt.includes("Manual file: " + helper.skillPathEn));
  assert.ok(!built.prompt.includes("written in Chinese"));
});

test("英文界面 + 无 SKILL.en.md → 指基础手册并说明手册是中文", () => {
  const helper = { id: "x", title: "X", skillPath: "/ext/skills/x/SKILL.md" };
  const built = buildHelperPrompt({ ...base, lang: "en", helper });
  assert.equal(built.manualPath, "/ext/skills/x/SKILL.md");
  assert.equal(built.manualIsBaseLang, true);
  assert.ok(built.prompt.includes("The manual is written in Chinese"));
});

test("中文界面即使有 SKILL.en.md 也指基础手册", () => {
  const helper = { id: "x", title: "X", skillPath: "/s/SKILL.md", skillPathEn: "/s/SKILL.en.md" };
  const built = buildHelperPrompt({ ...base, lang: "zh", helper });
  assert.equal(built.manualPath, "/s/SKILL.md");
  assert.equal(built.manualIsBaseLang, false);
});

test("fill 帮助点：中文字段提示用 label，英文用 key", () => {
  const action = {
    type: "fill",
    fields: [{ key: "contextWindow", label: "上下文窗口" }, { key: "maxTokens", label: "最大输出 maxTokens" }],
  };
  const zh = buildHelperPrompt({ ...base, lang: "zh", helper: { id: "f", title: "F", action } });
  assert.ok(zh.prompt.includes("[回填工作流——把 AI 结果直接操作到扩展弹窗表单]"));
  assert.ok(zh.prompt.includes("本弹窗字段：上下文窗口、最大输出 maxTokens"));
  assert.ok(zh.prompt.includes("\"note\": \"一两句过程说明（中文）\""));

  const en = buildHelperPrompt({ ...base, lang: "en", helper: { id: "f", title: "F", action } });
  assert.ok(en.prompt.includes("[Fill-back workflow"));
  assert.ok(en.prompt.includes("fields in this dialog: contextWindow, maxTokens"));
  assert.ok(en.prompt.includes("\"note\": \"one or two sentences on what happened\""));
});

test("非 fill 动作不注入回填工作流", () => {
  const built = buildHelperPrompt({ ...base, lang: "en", helper: { id: "a", title: "A", action: { type: "api" } } });
  assert.ok(!built.prompt.includes("[Fill-back workflow"));
});

test("多轮历史：轮次与要求/回复成对出现", () => {
  const zh = buildHelperPrompt({ ...base, lang: "zh", prevTurns: [{ message: "第一轮要求", result: "第一轮结果" }] });
  assert.ok(zh.prompt.includes("[之前的对话历史]"));
  assert.ok(zh.prompt.includes("第1轮\n用户要求：第一轮要求\nAI 回复：第一轮结果"));
  const en = buildHelperPrompt({ ...base, lang: "en", prevTurns: [{ message: "req one", result: "reply one" }] });
  assert.ok(en.prompt.includes("[Earlier turns]"));
  assert.ok(en.prompt.includes("Turn 1\nUser request: req one\nAI reply: reply one"));
});

test("<basePath> 占位符在 system 里被替换", () => {
  const { prompt } = buildHelperPrompt({ ...base, lang: "en", system: "Use {x} and <basePath> here", basePath: "/wdev" });
  assert.ok(prompt.includes("Use {x} and /wdev here"));
  assert.ok(!prompt.includes("<basePath>"));
});

test("system 覆盖人格段，但上下文与用户请求仍拼接", () => {
  const { prompt } = buildHelperPrompt({ ...base, lang: "en", system: "CUSTOM PERSONA" });
  assert.ok(prompt.startsWith("CUSTOM PERSONA"));
  assert.ok(!prompt.includes("You are the AI assistant for pi-web extensions."));
  assert.ok(prompt.includes("[Invocation context]"));
  assert.ok(prompt.includes("[User request]"));
});

test("pickManualPath / fillFieldNames 纯函数边界", () => {
  assert.equal(pickManualPath(null, "en"), "");
  assert.equal(pickManualPath({ skillPath: "/a/SKILL.md" }, "en"), "/a/SKILL.md");
  assert.equal(pickManualPath({ skillPath: "/a/SKILL.md", skillPathEn: "/a/SKILL.en.md" }, "en"), "/a/SKILL.en.md");
  assert.equal(fillFieldNames(null, "en", ", "), "");
  assert.equal(fillFieldNames({ fields: ["raw-label"] }, "en", ", "), "raw-label");
  assert.equal(fillFieldNames({ fields: [{ label: "标签" }] }, "en", ", "), "标签", "en falls back to label when key is missing");
});