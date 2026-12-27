# Examples — chinese-tts-spoken-text

Run every command from the skill directory (`skills/chinese-tts-spoken-text`).

| File | What it is |
|---|---|
| `input.txt` | Chinese narration copy with polyphone-prone words |
| `spoken.txt` | Exact CLI output for `input.txt` using the built-in table |
| `custom-rules.json` | Sample custom rule file for proper nouns the built-in table misses |

## Before / after (`input.txt` → `spoken.txt`)

```bash
npx -y @aiti-ai/tts-polyphone@0.2.17 -f examples/input.txt -o examples/spoken.txt
```

Only the spoken copy is rewritten — subtitles and screen text keep the original wording.

| Original (screen text / subtitles) | Spoken copy (TTS input) | Reading |
|---|---|---|
| 一行代码 | 一航代码 | háng — "a line of code" |
| 第3行 | 第3航 | háng — line number |
| 湖泊 | 湖坡 | pō |
| 重复 / 重新 | 崇复 / 崇新 | chóng |
| 中标 | 众标 | zhòng |
| 对称 | 对衬 | chèn |
| 老本行 | 老本航 | háng |
| 汇总三行 / 隔行 | 汇总三航 / 隔航 | háng |
| AITI | 啊替 | brand name, read as a-ti |
| 下载 | 下载 (unchanged) | zài — the default table deliberately leaves it alone |

## Custom rules (proper nouns)

```bash
# validate a rule file (exit 2 on errors)
npx -y @aiti-ai/tts-polyphone@0.2.17 --validate examples/custom-rules.json

# defaults plus your rule file; --json prints input/output/applied for review
npx -y @aiti-ai/tts-polyphone@0.2.17 -f examples/input.txt --rules examples/custom-rules.json --json
```

`custom-rules.json` uses the `--rules` shape everywhere: `[{"from": ..., "to": ..., "note": ...}]`,
where `to` is a same-sound, same-tone stand-in and contains no sentence punctuation.

## Docs

- CLI, options and the full rules reference: <https://www.npmjs.com/package/@aiti-ai/tts-polyphone>
- Extension page: [中文](https://aiti.pw/extensions/tts-polyphone.html) · [English](https://aiti.pw/en/extensions/tts-polyphone.html)
