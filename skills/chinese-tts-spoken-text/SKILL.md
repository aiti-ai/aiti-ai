---
name: chinese-tts-spoken-text
title: Convert Chinese text to TTS-friendly spoken text (polyphone disambiguation)
description: Convert Chinese text to TTS-friendly spoken text before speech synthesis or read-aloud: rewrite error-prone polyphones (行/重/长/率…) to same-sound stand-ins via the tts-polyphone CLI, so engines read 一行代码 as háng while the displayed text keeps 一行代码. Use when generating narration, captions-for-voice, read-aloud copy, or any text an AI/TTS voice will speak.
---

# chinese-tts-spoken-text · 文字 → 口播文字（多音字消歧）

把中文文案转成 **TTS 友好的口播文本**：易错多音字替换成同音同调的替身字
（`一行代码` → 读 `一航代码`；`中标` → 读 zhòng；`第3行` → 读 háng）。
**替换只用于合成/朗读输入，屏幕展示的文字保持原文不变。**

## When to use

- 你要生成会被 **TTS / 语音合成 / 朗读 / 配音** 念出来的中文文案（旁白、播报、有声内容、跟读文本）；
- 文案里出现多音字风险词（行 / 重 / 长 / 率 / 曲 / 弹 / 系 / 降 / 数 / 量 / 得 / 地 / 卡 / 宿 …），
  且语境组合容易读错。

## How to run（npx，无需安装）

```bash
# stdin → stdout
echo "一行代码快速演示，中标了。" | npx -y @aiti-ai/tts-polyphone

# 文件 → 文件（-o 输出；--json 看输入/输出对照；--no-defaults 关默认表）
npx -y @aiti-ai/tts-polyphone input.txt -o spoken.txt --json

# 自定义规则（专有名词读错时；同音同调替身字，注意声调也要一致）
npx -y @aiti-ai/tts-polyphone --no-defaults --rules my-rules.json input.txt

# 校验规则文件（--rules 文件格式：[{"from":"杉山系统","to":"山山系统","note":"shan1"}]）
npx -y @aiti-ai/tts-polyphone --validate my-rules.json
```

默认表已内置常见纠错（`一行代码→一航`、`一行人→一形`、`中标→众标`、`湖泊→湖坡`、
`第3行→第3航`、`一百行→一百航` 等约 20 条），**常见词无需自己写规则**。

## Rules for the AI

1. 生成朗读/TTS 中文文案后，跑一次 CLI，把 stdout 的口播文本交给 TTS；
2. **屏幕显示/字幕用原文**，绝不能把替身字写给用户看——替身字只服务于发音；
3. 默认表没覆盖、且确认会读错的专有名词：写规则文件再跑一次（`from` 原词 → `to` 同音同调替身）；
4. `to` 里不要放句读标点（会破坏按句分段的字幕/断句管线）；
5. 结果交付前抽查：对比 `--json` 的 input/output，确认只改了预期词。

## Programmatic use

- Node/浏览器：`npm i @aiti-ai/tts-polyphone` → `applyPolyphone(text)`
- Java（零依赖）：Maven Central `pw.aiti:tts-polyphone`
- Rust：crates.io `tts-polyphone`
- 详见 npm 包 README：<https://www.npmjs.com/package/@aiti-ai/tts-polyphone>
