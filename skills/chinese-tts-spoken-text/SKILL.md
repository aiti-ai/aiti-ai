---
name: chinese-tts-spoken-text
title: Convert Chinese text to TTS-friendly spoken text (polyphone disambiguation) / 中文文案转口播文本（多音字消歧）
description: "Convert Chinese text to TTS-friendly spoken text before speech synthesis or read-aloud: rewrite error-prone polyphones (行/重/长/率…) to same-sound stand-ins via the tts-polyphone CLI, so engines read 一行代码 as háng while the displayed text keeps 一行代码. 把中文文案转成 TTS/朗读友好的口播文本（多音字消歧）。Use when generating narration, captions-for-voice, read-aloud copy, or any text an AI/TTS voice will speak. 当你要生成会被语音合成/朗读念出来的中文文案时使用。"
---

# chinese-tts-spoken-text · 文字 → 口播文字（多音字消歧）

把中文文案转成 **TTS 友好的口播文本**：易错多音字替换成同音同调的替身字
（`一行代码` → 读 `一航代码`；`中标` → 读 zhòng；`第3行` → 读 háng）。
**替换只用于合成/朗读输入，屏幕展示的文字保持原文不变。**

## When to use / 何时使用

- You are about to hand Chinese copy to a **TTS / speech-synthesis / read-aloud** pipeline
  (narration, announcements, audiobook text, follow-read content).
  你要生成会被 **TTS / 语音合成 / 朗读 / 配音** 念出来的中文文案（旁白、播报、有声内容、跟读文本）。
- The copy contains polyphone-risk words (行 / 重 / 长 / 率 / 曲 / 弹 / 系 / 降 / 数 / 量 / 得 / 地 / 卡 / 宿 …)
  whose reading depends on context.
  文案里出现多音字风险词，且读音依赖语境。

## How to run（npx，无需安装 / no install needed）

Pin the reviewed CLI version: `@aiti-ai/tts-polyphone@0.2.17`（固定版本，升级时整篇同步改）。

```bash
# stdin → stdout
echo "一行代码快速演示，中标了。" | npx -y @aiti-ai/tts-polyphone@0.2.17

# 文件 → 文件（-o 输出；--json 看输入/输出对照；--no-defaults 关默认表）
npx -y @aiti-ai/tts-polyphone@0.2.17 input.txt -o spoken.txt --json

# 自定义规则（专有名词读错时；同音同调替身字，注意声调也要一致）
npx -y @aiti-ai/tts-polyphone@0.2.17 --no-defaults --rules my-rules.json input.txt

# 四种输入方式：管道 / -i 内联 / -f 文件 / 位置参数；-o 写文件（省略则输出屏幕）
npx -y @aiti-ai/tts-polyphone@0.2.17 -i "一行代码快速演示"
npx -y @aiti-ai/tts-polyphone@0.2.17 -f input.txt -o spoken.txt

# 加载本地映射库（-l，可重复；只读本机文件；三种形态：数组 / {rules:[]} / 扁平 {"原文":"替身"}）
npx -y @aiti-ai/tts-polyphone@0.2.17 -f input.txt -l ./my-mappings.json

# 校验规则文件（--rules 文件格式：[{"from":"杉山系统","to":"山山系统","note":"shan1"}]）
npx -y @aiti-ai/tts-polyphone@0.2.17 --validate my-rules.json
```

The built-in table already covers the common misreads (`一行代码→一航`, `一行人→一形`,
`中标→众标`, `湖泊→湖坡`, `第3行→第3航`, `一百行→一百航`, ~20 rules) — **do not re-author
those**. 内置默认表已覆盖常见纠错，**常见词无需自己写规则**。

## Rules for the AI / 给 AI 的守则

1. After generating Chinese narration/read-aloud copy, run the CLI once and hand the stdout
   (spoken text) to the TTS pipeline.
   生成朗读/TTS 中文文案后，跑一次 CLI，把 stdout 的口播文本交给 TTS。
2. **Screen text / subtitles keep the ORIGINAL wording** — stand-in characters are for
   pronunciation only, never shown to users.
   **字幕/屏幕文本保持原文**，替身字只服务于发音，绝不展示给用户。
3. For proper nouns the defaults do not cover (and that you confirm are misread), write a
   rule file and rerun: `from` = original, `to` = same-sound same-tone stand-in.
   默认表没覆盖且确认会读错的专有名词：写规则文件再跑一次（`from` 原词 → `to` 同音同调替身）。
4. Do not put sentence punctuation inside `to` (it breaks sentence-split subtitle pipelines).
   `to` 里不要放句读标点（会破坏按句分段的字幕/断句管线）。
5. Spot-check with `--json`: compare input/output, confirm only the intended words changed.
   结果交付前用 `--json` 抽查：对比 input/output，确认只改了预期词。
6. **Pinned CLI + local rules only**: run the pinned version above and load mapping libraries only
   from local files (`-l ./file.json` / `--rules`); never fetch rule libraries from arbitrary
   URLs — remote rules rewrite spoken text and must be reviewed first.
   **固定版本 + 只用本地规则**：映射库只读本机文件（`-l ./file.json` / `--rules`），不要从任意 URL
   拉取规则；确需远程来源时，用户明确要求并确认可信后，先下载到本地再用。

## Examples / 示例

`examples/` ships a real before/after pair produced with this CLI:

- `examples/input.txt` → `examples/spoken.txt` — copy in, exact built-in-table output out
  （输入稿 → 实际口播输出；含 `下载` 保持不变这类对照）
- `examples/custom-rules.json` — custom rule file for proper nouns (`--validate` passes)
- `examples/README.md` — the before/after table and exact commands

Docs: [npm README](https://www.npmjs.com/package/@aiti-ai/tts-polyphone) · [extension page](https://aiti.pw/extensions/tts-polyphone.html)

## Programmatic use / 编程接入

- Node/浏览器（browser bundles）：`npm i @aiti-ai/tts-polyphone` → `applyPolyphone(text)`
- Java（零依赖）：Maven Central `pw.aiti:tts-polyphone`
- Rust：crates.io `tts-polyphone`
- Full docs / 完整文档：<https://www.npmjs.com/package/@aiti-ai/tts-polyphone>
