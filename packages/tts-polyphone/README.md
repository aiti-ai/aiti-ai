# @aiti-ai/tts-polyphone

> Chinese TTS polyphone disambiguation via same-pronunciation text rewriting — literal + regex rules, zero dependencies, curated defaults built from community pronunciation-correction tables.

Neural TTS engines expose no reliable pronunciation-markup channel: the free Edge endpoint escapes SSML (`<phoneme>` is read literally), local models (HoJo, Qwen3) take plain text, and the browser Web Speech API has no phoneme control. The one universally working trick is **rewriting** (同音字改写): replace a word with a same-sound, same-tone stand-in for synthesis input only, while the visible text stays untouched — callers keep display text and audio text separate.

Example: `一行代码` (a line of code, "yī háng") is easily misread as "yī xíng". The default rules rewrite the synthesis input to `一航代码` (identical audio, correct reading); the screen keeps showing `一行代码`.

## Install

```sh
npm install @aiti-ai/tts-polyphone
```

## Usage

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
2. **Context-anchored regex rules** for the pervasive 行 háng/xíng pair: `一行代码/每行文本/3行命令→…航`, `一行人→一形人` (xíng), `第3行→第3航`, `约3行，→约3航，`, `3行4列→3航4列`. Generic xíng words (执行/银行/行李/旅行) never match — covered by negative tests.

Every stand-in is same-sound **and** same-tone, so a rule stays harmless even when the engine already pronounces the original correctly (the audio is identical). Unit tests lock each stand-in reading via `pinyin-pro` (devDependency, not shipped).

Proper nouns and rare literary words (人名、书名、古风词) are deliberately excluded from defaults; add them per-project as caller rules.

## Data sources

`DEFAULT_RULES` candidates come from two community pronunciation-correction tables (converted offline by `tools/generate-rules.mjs`, snapshots in `data/`, then human-reviewed):

- [wxxxcxx/azure-tts-lexicon-cn](https://github.com/wxxxcxx/azure-tts-lexicon-cn) (MIT) and its forks — community Azure/Edge misread lexicon
- [PaddleSpeech `polyphonic.yaml`](https://github.com/PaddlePaddle/PaddleSpeech/blob/develop/paddlespeech/t2s/frontend/polyphonic.yaml) (Apache-2.0) — TTS frontend correction dictionary

Thanks to the maintainers and contributors of both. Regenerate candidates after refreshing the snapshots with `npm run generate` (JSON to stdout); review by hand before editing `defaults.mjs` — never auto-commit generated rules.

## License

MIT. The bundled data snapshots keep their upstream licenses (MIT / Apache-2.0).
