# aiti-video-studio · 视频工作室 skills

**Video Studio** 把「AI 写一份脚本」变成一支带旁白、字幕与演示特效的成品视频：创作期由 AI 编写
确定性的 `scene.json`，运行期用 Playwright 逐帧回放真实页面、先合成 TTS 旁白再按语音时长编排
节奏、ffmpeg 统一混音合成——**运行时零 AI**，每一次渲染都可复现、可迭代、可校验。

这三个 agent skills 随 `aiti-video-studio` 扩展分发，并发布到 [skills.sh](https://skills.sh) 生态
（`npx skills add aiti-ai/aiti-ai` 安装本仓库发布的全部五个 skill；下面三个通过仓库根的
`skills.sh.json` `paths` 列出）。

## 设计思想

- **脚本即源码**：一支视频 = 一个 `scene.json`（+ 目标页面与素材）。流程、旁白、覆盖层、打标、
  特效、运镜、转场、字幕、配乐全部写在场景里——可 review、可 diff、可版本化，改一个字段重放即得新片。
- **创作期用 AI，运行期零 AI**：AI 只在写脚本时参与，另有两个显式介入点——`ai-decide`
  （从真实页面读数/选值）与 `onError: "ai-fix"`（失败步骤由 AI 生成 JSON patch 写回脚本，
  带修复次数熔断）。没有隐式模型调用，产物可复现。
- **语音先行**：先合成旁白（内容哈希缓存、时长已知）再录制，画面按语音时长自动停留；字幕、
  章节与节奏都由同一条时间线推导。多语言旁白是同一脚本的另一条语言轨。
- **真实页面是唯一真源**：不剪辑录屏、不摆拍——`guard` / `expect` 页面断言证明状态真的达成，
  导出后再做解码级验收。
- **确定性的代码动画（film）**：没有现成页面也能出片：`surface: "film"` 的每一帧是时间 `t`
  的纯函数（`window.__seek(t, frame)`），无头 Chromium 逐帧渲染后走同一套 TTS / 字幕 / 配乐 /
  验收管线。
- **可验证的交付**：每次 compose 自动跑导出校验（帧数/帧率/闪帧/响度/音画偏移）与节奏复查
  （低活动窗口 / 语速），问题写入 `report.md` 的 warnings。

## 功能特性

| 领域 | 能力 |
|---|---|
| 捕获 | `jpeg-stitch`（CDP 绘制时刻逐帧捕获 + 拼接：无白场片头、文字清晰）或 `video` 兜底；`fps` / `quality` / 超采样；多页跟随 popup；导航黑帧自动丢弃 |
| 场景表面 | 真实网页录制；`surface: "film"` 代码动画；`surface: "widget"` 桌面覆盖层 |
| 录制校验 | 每步前后双闸门：`guard`（未就绪不执行）→ 动作 → `expect`（未达效果不结束）；种类含 text/selector/gone/count/attribute/title/url/fn/idle/window/script/status；录制等待可暂停抓帧，不可暂停段记入 `capture-gaps.json` 并在 compose 时自动裁掉 |
| 覆盖层与打标 | `lower-third` / `headline-card` / `callout` / `badge` / `arrow` / `image-card` + 13 个内置块（`x-post`、`macos-notification`、`data-chart`、`logo-outro`、`app-showcase`、`custom` 本地 HTML 等）、6 种位置、3 种动效、按背景采样自动亮暗主题；步骤级标注最多 12 个编号标记、四级结论色、图例+结论卡 |
| 特效与运镜 | `spotlight` / `focus-ring` / `dim-around` / `confetti`（按旁白自动计时）；导出后 `zoompan` 帧精确运镜与运动模糊；`fade` / `dissolve` / `wipe` + `flash-white` / `chromatic` / `glitch` 转场 |
| 节奏与多语言 | 场景级 `pacing` 预设（natural/relaxed/compact）+ 步级微调 + 空隙压缩 + 慢放/快进；`baseLanguage` + `narrationI18n` 一脚本多语，每语言独立音色映射与字幕 |
| 旁白与发音 | edge-tts / OpenAI 兼容 / ElevenLabs / Gemini / Sarvam / Kokoro 引擎；`pronounce` 多音字消歧（`一行代码` 读 háng，字幕保持原文） |
| 音频与字幕 | 旁白混音 + 背景音乐自动避让（`duck`）+ EBU R128 响度；烧字幕 / 桌面字幕窗 / `mov_text` 软轨内嵌 + 始终输出 SRT/VTT；节拍/拍点分析（`pi-web vs beat`） |
| 导出与交付 | `final.mp4` + SRT/VTT + 章节 + `report.md` / `verify.json` / `pace.json` / `timeline.json` + `waveform.png` + 9:16 / 1:1 / GIF；画框圆角投影、锐化、BT.709、硬件编码器探测；切片提取 |
| 导出后验收 | 自动解码级 export verification（帧数/帧率/重复帧/闪帧/跳帧/响度/音画偏移）+ pace review（低活动窗口、重叠旁白、字幕语速）；`pi-web vs verify|pace` 可对任意 mp4 跑 |
| 人机协作与隐私 | `user-confirm` 卡片（确认/选择/输入）；场景级 `redact`（mosaic/blur/cover）；实时演示控制（暂停/跳过/跳场景）；`@ AI` 三层引用入口 + `scene.json` 场景监听；工程侧栏、模板、导入导出、回收站、并发队列 |
| 生成与互通 | `ai-gen-*` 素材生成（候选池/联系表/预检，凭据用 vault alias 或 env 名）；Argo `scenes.json` / 工程包 zip / Excel-CSV 步骤表互通；`pi-web vs` CLI 全流水线可脱离面板运行 |

完整清单见扩展 README 的功能地图与 `video-authoring/references/`。

## Agent skills

| Skill | 用途 | 文件 |
|---|---|---|
| [`video-authoring`](./video-authoring/SKILL.md) | 撰写入口：写确定性的 `scene.json` → dryrun → 录制 → 验收产物 → 迭代；13 份按特性拆分的参考文档 | `SKILL.md` · `SKILL.en.md` · `references/`（schema、actions、presentation、authoring、desktop、media/generation、interop、export-qa、beat-sync、motion-graphics、film-scenes、code2video、ops） |
| [`extension-ui`](./extension-ui/SKILL.md) | 在 pi-web 里操作 Video Studio 面板：工程/工作区、场景步骤、资产、导出设置、产物、实时控制——含稳定 selector、等待条件与危险操作保护 | `SKILL.md` · `SKILL.en.md` |
| [`media-transcribe`](./media-transcribe/SKILL.md) | 用 `video_transcribe` 把音视频转写为带时间戳的文本与 `srt` / `vtt` / `segments.json` 旁车文件 | `SKILL.md` · `SKILL.en.md` |

```bash
# 安装其中一个
npx skills add aiti-ai/aiti-ai --skill video-authoring -a claude-code

# 或安装本仓库发布的全部 skill
npx skills add aiti-ai/aiti-ai
```

相关 skill：[`ppt-deck`](../../../skills/ppt-deck/SKILL.md)（HTML 演示 → PPTX）与
[`chinese-tts-spoken-text`](../../../skills/chinese-tts-spoken-text/SKILL.md)（TTS 口播文本）。

## 示例与成品 —— 每支视频都附带完整源代码

视频墙上的 11 支成品视频全部由 Video Studio 制作，且**每支视频都保留完整源代码**：`scene.json`、
目标页面/素材与成片 `out/final.mp4` 都在公开源仓里，可 clone、复现、改写成自己的片子。

- 视频墙：<https://video.aiti.pw/> · English：<https://video.aiti.pw/en/>（中英双语）
- 机器可读目录：<https://video.aiti.pw/videos.json> · <https://video.aiti.pw/llms.txt>
- 源素材仓：[aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos) ·
  [Gitee 镜像](https://gitee.com/aiti-ai/aiti-videos)——每支视频位于
  `videos/<slug>/{zh-CN,en-US}/`

| 视频 | 看点 |
|---|---|
| [feature-tour-showcase](https://video.aiti.pw/feature-tour-showcase/)（[EN](https://video.aiti.pw/en/feature-tour-showcase/)）· [源码](https://github.com/aiti-ai/aiti-videos/tree/main/videos/feature-tour-showcase) | 用一条 `scene.json` 走完视频制作全流程：真实浏览器回放、标注与覆盖层、film 代码动画、TTS 旁白与字幕、配乐自动避让、节拍分析、导出后验收（66.4s） |
| [e02-gomoku](https://video.aiti.pw/e02-gomoku/)（[EN](https://video.aiti.pw/en/e02-gomoku/)）· [源码](https://github.com/aiti-ai/aiti-videos/tree/main/videos/e02-gomoku) | 真实页面完整流程：关键页面状态与终局 win/lose/draw 均由 `verify` / `expect` 断言校验 |
| [code2video-threejs](https://video.aiti.pw/code2video-threejs/)（[EN](https://video.aiti.pw/en/code2video-threejs/)）· [源码](https://github.com/aiti-ai/aiti-videos/tree/main/videos/code2video-threejs) | Code2Video：`surface: "film"` 纯代码出片，每帧是 `t` 的纯函数，无头 Chromium 逐帧渲染（12s，中英双语） |
| [forbidden-city-3d](https://video.aiti.pw/forbidden-city-3d/) · [forbidden-city-snow](https://video.aiti.pw/forbidden-city-snow/) · [源码](https://github.com/aiti-ai/aiti-videos/tree/main/videos/forbidden-city-3d) | 程序化 Three.js 紫禁城 3D 漫游与雪景：纯代码几何与程序纹理 |
| [tts-polyphone-demo](https://video.aiti.pw/tts-polyphone-demo/)（[EN](https://video.aiti.pw/en/tts-polyphone-demo/)） | 旁白用 `chinese-tts-spoken-text` 转口播文本纠正多音字，字幕保持原文 |

扩展还自带本地模板：`../demos/threejs-film/`（code-first film 场景，含 `scene.json`、`SPEC.md`、
`VERIFY.md`）与 `../demos/annotate-demo/`。

## 文档

- 扩展页：[中文](https://aiti.pw/extensions/aiti-video-studio.html) ·
  [English](https://aiti.pw/en/extensions/aiti-video-studio.html)
- 扩展 README：[`../README.zh-CN.md`](../README.zh-CN.md) · [`../README.md`](../README.md)
- skill 目录：[`skills/README.zh-CN.md`](../../../skills/README.zh-CN.md) ·
  [English](../../../skills/README.md)
