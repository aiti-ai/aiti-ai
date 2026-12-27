# @aiti-ai/tts-polyphone

> Chinese TTS polyphone disambiguation via same-pronunciation rewriting (多音字同音字替换) — literal + regex rules, curated defaults, **library + CLI**, zero npm dependencies. Ports for **Java (Maven)** and **Rust (crates.io)**.

English · [简体中文](./README.zh-CN.md)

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
| Java | `pw.aiti:tts-polyphone` (Maven Central, **Java 8+**) | see `java/` |
| Rust | `tts-polyphone` (crates.io) | `cargo add tts-polyphone`, see `rust/` |

All ports share the same rule table and semantics; the Rust crate adds `fancy-regex` (lookaround support — the std regex crate lacks lookbehind), everything else is dependency-free.

## Usage (library)

```js
import { applyPolyphone, applyRules, mergeRules, validateRules, DEFAULT_RULES, EXPERIMENTAL_RULES } from "@aiti-ai/tts-polyphone";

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

Four ways to feed text — pipe, inline (`-i`), file (`-f`) or positional; `-o` writes to a file, omit it to print to stdout:

```sh
echo "一行代码快速演示，中标了。" | npx -y @aiti-ai/tts-polyphone   # ① stdin pipe
# → 一航代码快速演示，众标了。

npx -y @aiti-ai/tts-polyphone -i "一行代码快速演示"                 # ② inline text
npx -y @aiti-ai/tts-polyphone -f input.txt -o spoken.txt           # ③ file -> file
npx -y @aiti-ai/tts-polyphone input.txt --json                     # ④ positional + JSON report
npx -y @aiti-ai/tts-polyphone --no-defaults --rules rules.json -f in.txt
npx -y @aiti-ai/tts-polyphone -i "文案" -l ./my-mappings.json       # ⑤ load a mapping library (file)
npx -y @aiti-ai/tts-polyphone -i "文案" -l https://x/lib.json       #     …or an http(s) URL
npx -y @aiti-ai/tts-polyphone -i "文案" -l a.json -l b.json         #     repeatable, merged in order
npx -y @aiti-ai/tts-polyphone --validate rules.json                # validate a rules file
npx -y @aiti-ai/tts-polyphone --list-defaults                      # built-in table as JSON
```

Java and Rust CLIs accept the same flags (`-i/-f/-o/--rules/--no-defaults/--validate/--list-defaults`):

```sh
java -cp tts-polyphone.jar pw.aiti.ttspolyphone.Cli -i "一行代码"   # Java (jar Main-Class)
cargo run -p tts-polyphone -- -i "一行代码"                         # Rust (bin target)
```

Options: `-i/--input` · `-f/--file` · `-o/--out` · `-l/--lib` (mapping library: file or http(s) URL, repeatable) · `--rules <file>` · `--no-defaults` · `--json` · `--validate <file>` · `--list-defaults` · `-h/--help` · `-V/--version`.

**Rule precedence**: built-in defaults → `--rules` → `-l` libraries (in the order given); later entries override earlier ones for the same key. A library accepts three shapes: `[{from,to}]`, `{rules:[…]}`, or the flat shorthand `{"原文":"替身"}` — so an AI can hand over a plain word→word map. Exit codes: 0 ok · 1 usage/IO error · 2 rule validation failed.

Rule files are JSON arrays: `[{"from": "杉山系统", "to": "山山系统", "note": "shan1"}]`.

## API

| Export | Signature | Description |
|---|---|---|
| `applyRules` | `(text, rules) => string` | Apply rules in order; each rule sees the previous output; invalid rules are skipped |
| `mergeRules` | `(...groups) => rules` | Merge groups left-to-right; later same-key entries override earlier ones |
| `validateRules` | `(rules) => { errors, warnings }` | Bad shape / invalid regex → errors; no-op or sentence-punctuation `to` → warnings |
| `applyPolyphone` | `(text, opts?) => string` | `DEFAULT_RULES` (unless `useDefaults:false`) + `opts.rules` |
| `DEFAULT_RULES` | `PolyphoneRule[]` | Curated default table (see below) |
| `EXPERIMENTAL_RULES` | `PolyphoneRule[]` | Rare-character stand-ins verified on Edge only — **not** in the defaults; opt in with `applyPolyphone(t, { rules: EXPERIMENTAL_RULES })` |

## Default rules

Two kinds, hand-reviewed:

1. **Literal word rules** for words the community tables report as misread by Microsoft/Azure-family voices (which the Edge endpoint shares): e.g. `老本行→老本航` (háng), `中标→众标` (zhòng), `刹车→杀车` (shā), `湖泊→湖坡` (pō), `地壳→地峭` (qiào), `曝光→爆光` (bào), `朝鲜→朝显` (xiǎn)…
2. **Context-anchored regex rules** for the pervasive 行 háng/xíng pair: `一行代码/每行文本/3行命令/一百行/三千行/一百二十三行 → …航`, `一行人→一形人` (xíng), `第3行→第3航`, `约3行，→约3航，`, `3行4列→3航4列`. Generic xíng words (执行/银行/行李/旅行) never match — covered by negative tests. Digit classes accept `0-9`, fullwidth `０-９` and Chinese numerals 一两三四五六七八九十百千万亿零〇.

Every stand-in is same-sound **and** same-tone, so a rule stays harmless even when the engine already pronounces the original correctly (the audio is identical). Unit tests lock each stand-in reading via `pinyin-pro` (devDependency, not shipped).

The 2026-12 batch (≈130 rules: 口供→口贡, 似的→是的, 游说→游税, 倔强→倔酱, 供给→供挤, 粘贴→沾贴, 便秘→便闭, 半身不遂→半身不随…) was verified end to end by synthesizing the rewritten sentence with Edge TTS and transcribing it back through xfyun ASR: a correct stand-in makes the recognizer return the **original** word. Context rules cover 重 chóng (`重启/重试/重置/重新…`), 载 zǎi (`转载/连载/刊载`), 露 lòu (`露馅/露面/露出马脚`), 场 cháng (`一场大雨/一场大战`) and 幢 zhuàng (`一幢楼`), each with negative tests so 重要/下载/露水/市场 never match.

The háng-compound batch (2026-12-06, ≈60 rules: 状态行→状态航, 命令行→命令航, 换行→换航, 当前行→当前航, 标题行→标题航, 行长→航长, 行情→航情, 隔行如隔山→隔航如隔山, 字里行间→字里航间, 行行出状元→航航出状元, 拍卖行→拍卖航…) uses a harder bar: each candidate is synthesized in both original and stand-in form across five zh-CN Edge voices and compared by waveform RMSE. Since 航 is unambiguously háng, RMSE ≈ 0 means the engine already says háng (word stays out of the table); a big RMSE means it says xíng (word goes in). Words the engines already read right (下一行/上一行/空行/首行/本行/每行/逐行/跨行/内行/外行/在行/行话/一目十行…) are never added, keeping the table lean. Same-spelling xíng words are locked by negative tests: 单行道/单行线/单行本, 这行不通/这行不行, 记录行程/汇总行程 never match.

`EXPERIMENTAL_RULES` holds the rare-character stand-ins (拤 for 卡 qiǎ, 啈 for 横 hèng) that Edge pronounces correctly in context but dictionaries list differently — enable them per project only after testing your own engine.

Proper nouns and rare literary words (names, book titles, archaic vocabulary) are excluded from the defaults by policy: add them per-project as caller rules. The only exception is a short hand-verified block at the end of `DEFAULT_RULES` for proper nouns that appear in everyday tech prose (鸭绿江, 蚌埠, 秦桧, 阿房宫, 论语, 可汗, 朱重八…) — drop that block if your domain never mentions them.

## Agent skill

A ready-made agent skill (`chinese-tts-spoken-text`, `skills/` in this package and in the repo) teaches coding agents to run the CLI via `npx` before handing copy to a TTS pipeline. Installable individually from the skills.sh ecosystem:

```sh
npx skills add aiti-ai/aiti-ai --skill chinese-tts-spoken-text -a claude-code
```

Also usable without installing (prints the prompt or launches the agent): `npx skills use aiti-ai/aiti-ai@chinese-tts-spoken-text`.

## Data sources

`DEFAULT_RULES` candidates come from two community pronunciation-correction tables (converted offline by `tools/generate-rules.mjs`, snapshots in `data/`, then human-reviewed):

- [wxxxcxx/azure-tts-lexicon-cn](https://github.com/wxxxcxx/azure-tts-lexicon-cn) (MIT) and its forks — community Azure/Edge misread lexicon
- [PaddleSpeech `polyphonic.yaml`](https://github.com/PaddlePaddle/PaddleSpeech/blob/develop/paddlespeech/t2s/frontend/polyphonic.yaml) (Apache-2.0) — TTS frontend correction dictionary

Thanks to the maintainers and contributors of both. Regenerate candidates after refreshing the snapshots with `npm run generate` (JSON to stdout); review by hand before editing `defaults.mjs`, then `npm run export-rules` refreshes the JSON consumed by the Java/Rust ports — never auto-commit generated rules.

## Agent skill

A ready-made agent skill (`chinese-tts-spoken-text`, in `skills/`) teaches coding agents
to run the CLI via `npx` before handing copy to a TTS pipeline. Installable individually
from the skills.sh ecosystem:

```sh
npx skills add aiti-ai/aiti-ai --skill chinese-tts-spoken-text -a claude-code
```

Also usable without installing: `npx skills use aiti-ai/aiti-ai@chinese-tts-spoken-text`.

## 中文

中文版说明（安装 / CLI / 默认表 / 数据来源）：**[README.zh-CN.md](./README.zh-CN.md)**

## License

MIT. The bundled data snapshots keep their upstream licenses (MIT / Apache-2.0).
