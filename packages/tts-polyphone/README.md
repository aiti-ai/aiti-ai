# @aiti-ai/tts-polyphone

> Chinese TTS polyphone disambiguation via same-pronunciation rewriting (多音字同音字替换) — literal + regex rules, curated defaults, **library + CLI**, zero npm dependencies. Ports for **Java (Maven)** and **Rust (crates.io)**.

中文多音字朗读纠正库：把「一行代码」（读 háng）这类易错词在**合成输入**里改写成同音同调替身字（读「一航代码」），屏幕展示文字保持原文。附带 CLI（`npx @aiti-ai/tts-polyphone`）与中文说明，见下。

Neural TTS engines expose no reliable pronunciation-markup channel: the free Edge endpoint escapes SSML (`<phoneme>` is read literally), local models (HoJo, Qwen3) take plain text, and the browser Web Speech API has no phoneme control. The one universally working trick is **rewriting** (同音字替换): replace a word with a same-sound, same-tone stand-in for synthesis input only, while the visible text stays untouched — callers keep display text and audio text separate.

Example: `一行代码` (a line of code, "yī háng") is easily misread as "yī xíng". The default rules rewrite the synthesis input to `一航代码` (identical audio, correct reading); the screen keeps showing `一行代码`.

## About aiti

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- Workbench & monorepo: <https://github.com/aiti-ai/aiti-ai>
- Site: <https://aiti.pw>

Category: Text processing · Tags: `tts` · `polyphone` · `多音字`

## Install

```sh
npm install @aiti-ai/tts-polyphone
```

Library (Node ≥ 18 / browser bundles), CLI (any Node, via `npx`), plus ports:

| Language | Package | Install |
|---|---|---|
| JavaScript / TypeScript | `@aiti-ai/tts-polyphone` (npm) | `npm i @aiti-ai/tts-polyphone` |
| CLI (any runtime that runs npx) | same package, `bin: tts-polyphone` | `npx @aiti-ai/tts-polyphone` |
| Java | `pw.aiti:tts-polyphone` (Maven Central) | see `java/` |
| Rust | `tts-polyphone` (crates.io) | `cargo add tts-polyphone`, see `rust/` |

All ports share the same rule table and semantics; the Rust crate adds `fancy-regex` (lookaround support — the std regex crate lacks lookbehind), everything else is dependency-free.

## Usage (library)

```js
import { applyPolyphone, applyRules, mergeRules, validateRules, DEFAULT_RULES } from "@aiti-ai/tts-polyphone";

// built-in defaults
applyPolyphone("一行代码快速演示"); // "一航代码快速演示"

// opt out of defaults, add your own rules (exact same-sound stand-ins!)
applyPolyphone("产品名杉山", {
  useDefaults: false,
  rules: [{ from: "杉山", to: "山山" }], // "shān shān"
});

// rule shape
// { from: string, to: string, regex?: boolean, note?: string }
//  - regex:true treats `from` as a regex source (global match, $1..$n work)
//  - literal rules are plain substring replacements applied in order
```

**Never apply the result to text you display.** This is synthesis input only; keep it in a separate field from the visible copy (the aiti-ai-speek and aiti-video-studio integrations store display text and narration separately for exactly this reason).

## Usage (CLI)

```sh
echo "一行代码快速演示，中标了。" | npx -y @aiti-ai/tts-polyphone
# → 一航代码快速演示，众标了。

npx -y @aiti-ai/tts-polyphone input.txt -o spoken.txt            # file -> file
npx -y @aiti-ai/tts-polyphone input.txt --json                   # { input, output, applied }
npx -y @aiti-ai/tts-polyphone --no-defaults --rules rules.json in.txt
npx -y @aiti-ai/tts-polyphone --validate rules.json              # validate a rules file
npx -y @aiti-ai/tts-polyphone --list-defaults                    # built-in table as JSON
```

Options: `--rules <file>` · `--no-defaults` · `-o/--out <file>` · `--json` · `--validate <file>` · `--list-defaults` · `-h/--help` · `-V/--version`. Exit codes: 0 ok · 1 usage/IO error · 2 rule validation failed.

Rule files are JSON arrays: `[{"from": "杉山系统", "to": "山山系统", "note": "shan1"}]`.

## API

| Export | Signature | Description |
|---|---|---|
| `applyRules` | `(text, rules) => string` | Apply rules in order; each rule sees the previous output; invalid rules are skipped |
| `mergeRules` | `(...groups) => rules` | Merge groups left-to-right; later same-key entries override earlier ones |
| `validateRules` | `(rules) => { errors, warnings }` | Bad shape / invalid regex → errors; no-op or sentence-punctuation `to` → warnings |
| `applyPolyphone` | `(text, opts?) => string` | `DEFAULT_RULES` (unless `useDefaults:false`) + `opts.rules` |
| `DEFAULT_RULES` | `PolyphoneRule[]` | Curated default table (see below) |

## Default rules

Two kinds, hand-reviewed:

1. **Literal word rules** for words the community tables report as misread by Microsoft/Azure-family voices (which the Edge endpoint shares): e.g. `老本行→老本航` (háng), `中标→众标` (zhòng), `刹车→杀车` (shā), `湖泊→湖坡` (pō), `地壳→地峭` (qiào), `曝光→爆光` (bào), `抗住→扛住` (káng), `朝鲜→朝显` (xiǎn)…
2. **Context-anchored regex rules** for the pervasive 行 háng/xíng pair: `一行代码/每行文本/3行命令/一百行/三千行/一百二十三行 → …航`, `一行人→一形人` (xíng), `第3行→第3航`, `约3行，→约3航，`, `3行4列→3航4列`. Generic xíng words (执行/银行/行李/旅行) never match — covered by negative tests. Digit classes accept `0-9`, fullwidth `０-９` and Chinese numerals 一两三四五六七八九十百千万亿零〇.

Every stand-in is same-sound **and** same-tone, so a rule stays harmless even when the engine already pronounces the original correctly (the audio is identical). Unit tests lock each stand-in reading via `pinyin-pro` (devDependency, not shipped).

Proper nouns and rare literary words (人名、书名、古风词) are deliberately excluded from defaults; add them per-project as caller rules.

## 中文说明（多音字朗读纠正）

### 关于 aiti

本库是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）：<https://github.com/aiti-ai/aiti-ai>
- 官网：<https://aiti.pw>

中文多音字（「一行代码」的行 = háng /「一行人」的行 = xíng）在主流 TTS 引擎里都没有可靠的读音标记通道，
本库用**同音同调替身字改写**：只改写送给 TTS 的文本，屏幕展示文字保持原文。

```sh
echo "一行代码快速演示，中标了。" | npx -y @aiti-ai/tts-polyphone
# 输出：一航代码快速演示，众标了。
```

- 默认表覆盖常见易错词与「行」的语境读法（一行/第N行/N行M列/一行人 等，数字支持 0-9、全角与中文 一~十/百/千/万/亿）；
- 专有名词读错时用 `--rules` 自定义规则（`{"from":"原词","to":"同音同调替身"}`）；
- 规则即数据：`--validate` 校验、`--list-defaults` 查看内置表；
- 搜索关键词：多音字 / 同音字替换 / 读音纠正 / TTS 前端 / 文本归一化 / 拼音 / 语音合成 / 朗读。

## Agent skill

A ready-made agent skill (`chinese-tts-spoken-text`, `skills/` in this package and in the repo) teaches coding agents to run the CLI via `npx` before handing copy to a TTS pipeline; discoverable on skills.sh.

## Data sources

`DEFAULT_RULES` candidates come from two community pronunciation-correction tables (converted offline by `tools/generate-rules.mjs`, snapshots in `data/`, then human-reviewed):

- [wxxxcxx/azure-tts-lexicon-cn](https://github.com/wxxxcxx/azure-tts-lexicon-cn) (MIT) and its forks — community Azure/Edge misread lexicon
- [PaddleSpeech `polyphonic.yaml`](https://github.com/PaddlePaddle/PaddleSpeech/blob/develop/paddlespeech/t2s/frontend/polyphonic.yaml) (Apache-2.0) — TTS frontend correction dictionary

Thanks to the maintainers and contributors of both. Regenerate candidates after refreshing the snapshots with `npm run generate` (JSON to stdout); review by hand before editing `defaults.mjs`, then `npm run export-rules` refreshes the JSON consumed by the Java/Rust ports — never auto-commit generated rules.

## License

MIT. The bundled data snapshots keep their upstream licenses (MIT / Apache-2.0).
