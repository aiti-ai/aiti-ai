# @aiti-ai/tts-polyphone

> 中文多音字朗读纠正：把易错多音字在**合成输入**里改写成同音同调替身字——literal + regex 规则、内置精选默认表、**库 + CLI** 双模式、npm 零依赖。另有 **Java (Maven)** 与 **Rust (crates.io)** 移植版。

[简体中文](./README.zh-CN.md) · English

神经类 TTS 引擎都没有可靠的读音标记通道：Edge 免费端点会转义 SSML（`<phoneme>` 被当字符读出）、本地模型（HoJo、Qwen3）只收纯文本、浏览器 Web Speech API 没有音素控制。唯一全引擎通用的手段是**改字法**（same-pronunciation rewriting）：把易错词替换成同音同调的替身字——只改写送给 TTS 的文本，屏幕展示的文字保持不变（调用方把「展示文本」与「合成文本」分开存放）。

例：`一行代码`（读 "yī háng"）很容易被读成 "yī xíng"。默认规则会把合成输入改写成 `一航代码`（发音完全一致、读音正确）；屏幕上仍显示 `一行代码`。

## 关于 aiti

本库是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库：<https://github.com/aiti-ai/aiti-ai>
- 官网：<https://aiti.pw>

分类：文本处理 · 标签：`tts` · `polyphone` · `多音字`

## 安装

```sh
npm install @aiti-ai/tts-polyphone
```

库（Node ≥ 18 / 浏览器打包）、CLI（任意能跑 npx 的环境），以及移植版：

| 语言 | 包 | 安装 |
|---|---|---|
| JavaScript / TypeScript | `@aiti-ai/tts-polyphone`（npm） | `npm i @aiti-ai/tts-polyphone` |
| CLI（任何能跑 npx 的运行时） | 同包，`bin: tts-polyphone` | `npx @aiti-ai/tts-polyphone` |
| Java | `pw.aiti:tts-polyphone`（Maven Central，**Java 8+**） | 见 `java/` |
| Rust | `tts-polyphone`（crates.io） | `cargo add tts-polyphone`，见 `rust/` |

各移植版共享同一份规则表与语义；Rust 版额外依赖 `fancy-regex`（标准 regex crate 不支持 lookbehind），其余全部零依赖。

## 用法（库）

```js
import { applyPolyphone, applyRules, mergeRules, validateRules, DEFAULT_RULES, EXPERIMENTAL_RULES } from "@aiti-ai/tts-polyphone";

// 内置默认表
applyPolyphone("一行代码快速演示"); // "一航代码快速演示"

// 关闭默认表、只用自己的规则（替身字必须同音同调！）
applyPolyphone("产品名杉山", {
  useDefaults: false,
  rules: [{ from: "杉山", to: "山山" }], // "shān shān"
});

// 规则结构
// { from: string, to: string, regex?: boolean, note?: string }
//  - regex:true 时 from 是正则源（全局匹配，支持 $1..$n 反向引用）
//  - literal 规则按序做普通子串替换
```

**改写结果绝不能用于展示。** 它只是合成输入；请与可见文案分开存放（aiti-ai-speek 与
aiti-video-studio 的集成正是这样做的：展示文本与旁白文本分开存储）。

## 用法（CLI）

四种输入方式——管道、内联（`-i`）、文件（`-f`）或位置参数；`-o` 写文件，省略则直接输出到屏幕：

```sh
echo "一行代码快速演示，中标了。" | npx -y @aiti-ai/tts-polyphone   # ① 管道
# → 一航代码快速演示，众标了。

npx -y @aiti-ai/tts-polyphone -i "一行代码快速演示"                 # ② 内联文本
npx -y @aiti-ai/tts-polyphone -f input.txt -o spoken.txt           # ③ 文件 → 文件
npx -y @aiti-ai/tts-polyphone input.txt --json                     # ④ 位置参数 + JSON 报告
npx -y @aiti-ai/tts-polyphone --no-defaults --rules rules.json -f in.txt
npx -y @aiti-ai/tts-polyphone -i "文案" -l ./我的映射.json          # ⑤ 加载映射库（文件）
npx -y @aiti-ai/tts-polyphone -i "文案" -l https://x/lib.json      #     …或 http(s) URL
npx -y @aiti-ai/tts-polyphone -i "文案" -l a.json -l b.json        #     可重复，按序合并
npx -y @aiti-ai/tts-polyphone --validate rules.json                # 校验规则文件
npx -y @aiti-ai/tts-polyphone --list-defaults                      # 打印内置表（JSON）
```

Java 与 Rust 的 CLI 支持相同参数（`-i/-f/-o/--rules/--no-defaults/--validate/--list-defaults`）：

```sh
java -cp tts-polyphone.jar pw.aiti.ttspolyphone.Cli -i "一行代码"   # Java（jar Main-Class）
cargo run -p tts-polyphone -- -i "一行代码"                         # Rust（bin target）
```

参数：`-i/--input` · `-f/--file` · `-o/--out` · `-l/--lib`（映射库：文件或 http(s) URL，可重复）· `--rules <file>` · `--no-defaults` · `--json` · `--validate <file>` · `--list-defaults` · `-h/--help` · `-V/--version`。

**规则优先级**：内置默认表 → `--rules` → `-l` 映射库（按给定顺序）；同 key 后者覆盖前者。映射库支持三种形态：`[{from,to}]`、`{rules:[…]}`、扁平简写 `{"原文":"替身"}`——AI 可以直接交一份「词→词」映射表。退出码：0 成功 · 1 用法/IO 错误 · 2 规则校验失败。

规则文件是 JSON 数组：`[{"from": "杉山系统", "to": "山山系统", "note": "shan1"}]`。

## API

| 导出 | 签名 | 说明 |
|---|---|---|
| `applyRules` | `(text, rules) => string` | 按序应用规则；每条规则看到前一条的输出；非法规则自动跳过 |
| `mergeRules` | `(...groups) => rules` | 左到右合并规则组；同 key 的后者覆盖前者 |
| `validateRules` | `(rules) => { errors, warnings }` | 结构错误 / 正则非法 → errors；no-op 或 `to` 含句读标点 → warnings |
| `applyPolyphone` | `(text, opts?) => string` | `DEFAULT_RULES`（`useDefaults:false` 可关）+ `opts.rules` |
| `DEFAULT_RULES` | `PolyphoneRule[]` | 精选内置默认表（见下） |
| `EXPERIMENTAL_RULES` | `PolyphoneRule[]` | 生僻字替身（仅在 Edge 上实测通过，**不在**默认表）；`applyPolyphone(t, { rules: EXPERIMENTAL_RULES })` 显式启用 |

## 内置默认表

两类，均经人工审核：

1. **字面词规则**：社区纠错表报告的微软/Azure 系（与 Edge 端点同源声学）易错词，如
   `老本行→老本航`（háng）、`中标→众标`（zhòng）、`刹车→杀车`（shā）、`湖泊→湖坡`（pō）、
   `地壳→地峭`（qiào）、`曝光→爆光`（bào）、`朝鲜→朝显`（xiǎn）…
2. **语境锚定正则规则**：覆盖高频的 行 háng/xíng 对——`一行代码/每行文本/3行命令/一百行/三千行/一百二十三行 → …航`、
   `一行人→一形人`（xíng）、`第3行→第3航`（含中文数字：第一百行）、`约3行，→约3航，`、`3行4列→3航4列`。
   通用 xíng 词（执行/银行/行李/旅行）永远不命中——负例测试覆盖。数字支持 `0-9`、全角 `０-９`
   与中文数字 一两三四五六七八九十百千万亿零〇。

每个替身字都**同音且同调**，因此即使引擎本来就读对了，规则命中也无害（发音完全一致）。
单测用 `pinyin-pro`（devDependency，不随包分发）锁定每个替身字的读音。

**2026-12 批次（约 130 条）**：`口供→口贡`、`似的→是的`、`游说→游税`、`倔强→倔酱`、`供给→供挤`、
`粘贴→沾贴`、`便秘→便闭`、`半身不遂→半身不随` 等，全部经「Edge 合成 → 讯飞 ASR 回转」闭环验证——
替身读音正确时，识别结果会还原成**原词**。语境规则另覆盖 重 chóng（`重启/重试/重置/重新…`）、
载 zǎi（`转载/连载/刊载`）、露 lòu（`露馅/露面/露出马脚`）、场 cháng（`一场大雨/一场大战`）、
幢 zhuàng（`一幢楼`），均带负例测试（重要/下载/露水/市场 永不命中）。

**行 háng 复合词批次（2026-12-06，约 60 条）**：`状态行→状态航`、`命令行→命令航`、`换行→换航`、
`当前行→当前航`、`标题行→标题航`、`行长→航长`、`行情→航情`、`隔行如隔山→隔航如隔山`、
`字里行间→字里航间`、`行行出状元→航航出状元`、`拍卖行→拍卖航` 等。收录口径更硬：每个候选词
用 5 个 zh-CN Edge voice 分别合成「原句 + 替身句」，波形 RMSE 对比——「航」只有一个读音 háng，
两段音频发音相同（RMSE≈0）说明引擎本来就读对、不收录；差异大（>0.01）说明被读成 xíng、收录。
引擎本来就读对的词（`下一行/上一行/空行/首行/本行/每行/逐行/跨行/内行/外行/在行/行话/一目十行`
等）一律不收录，避免表膨胀。xíng 同形词有负例锁定：`单行道/单行线/单行本`（xíng）、
`这行不通/这行不行`（xíng）、`记录行程/汇总行程`（xíng）永不命中。

`EXPERIMENTAL_RULES` 收的是**生僻字替身**：`拤`（卡 qiǎ）、`啈`（横 hèng）——Edge 句内读音实测正确，
但通用字典给的是别的读音，换引擎前请先自测。

人名、书名、古风词按方针**不进默认表**，用调用方规则添加；唯一例外是表尾一小块经过人工核验的高频专名
（鸭绿江、蚌埠、秦桧、阿房宫、论语、可汗、朱重八…），领域不涉及时可整块关掉。

## Agent skill

包内 `skills/`（与仓库根同名目录）提供现成的 agent skill（`chinese-tts-spoken-text`），
教编码类 agent 在把文案交给 TTS 管线前先用 `npx` 跑本 CLI。skills.sh 生态可单装：

```sh
npx skills add aiti-ai/aiti-ai --skill chinese-tts-spoken-text -a claude-code
```

也支持免安装直接用（打印 prompt 或启动 agent）：`npx skills use aiti-ai/aiti-ai@chinese-tts-spoken-text`。

## 数据来源

`DEFAULT_RULES` 候选来自两个社区读音纠正表（由 `tools/generate-rules.mjs` 离线转换、
快照在 `data/`、再人工审核）：

- [wxxxcxx/azure-tts-lexicon-cn](https://github.com/wxxxcxx/azure-tts-lexicon-cn)（MIT）及其 fork——社区维护的 Azure/Edge 读错词表
- [PaddleSpeech `polyphonic.yaml`](https://github.com/PaddlePaddle/PaddleSpeech/blob/develop/paddlespeech/t2s/frontend/polyphonic.yaml)（Apache-2.0）——TTS 前端纠音字典

感谢两个项目的维护者与贡献者。上游快照刷新后用 `npm run generate` 重新生成候选（JSON 输出到
stdout）；人工审核后再改 `defaults.mjs`，然后 `npm run export-rules` 刷新 Java/Rust 端口消费的
JSON——**绝不要自动提交生成的规则**。

## English

English documentation (install / CLI / default table / data sources): **[README.md](./README.md)**

## 许可

MIT。随包分发的数据快照保留其上游许可（MIT / Apache-2.0）。
