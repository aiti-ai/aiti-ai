# Agent skills

本仓库发布到 [skills.sh](https://skills.sh) 生态的 agent skills——任何能读取 `SKILL.md` 的 agent
（Claude Code、Cursor、Codex、pi 等）都可以直接安装使用。

```bash
# 安装本仓库发布的全部 skills（交互选择技能与 agent）
npx skills add aiti-ai/aiti-ai

# 给指定 agent 安装单个 skill
npx skills add aiti-ai/aiti-ai --skill ppt-deck -a claude-code
```

仓库页：<https://skills.sh/aiti-ai/aiti-ai> · `skills` CLI 需要 Node.js 22.20+。

## Skills

| Skill | 位置 / Source | 用途 / What it does |
|---|---|---|
| [`ppt-deck`](./ppt-deck) | `skills/ppt-deck` | HTML 演示 → 可编辑 / 图片版 PPTX、PPTX 回导入 HTML、开源模板库、旁白、MP4、静态发布 |
| [`chinese-tts-spoken-text`](./chinese-tts-spoken-text) | `skills/chinese-tts-spoken-text` | 中文文案转 TTS 口播文本（多音字消歧） |
| [`video-authoring`](../extensions/aiti-video-studio/skills/video-authoring) | `extensions/aiti-video-studio/skills` | 编写 `scene.json` 演示脚本并录制确定性演示视频 |
| [`extension-ui`](../extensions/aiti-video-studio/skills/extension-ui) | `extensions/aiti-video-studio/skills` | 在浏览器中操作 Video Studio 面板 |
| [`media-transcribe`](../extensions/aiti-video-studio/skills/media-transcribe) | `extensions/aiti-video-studio/skills` | 把音视频转写为带时间戳的文本与 `srt`/`vtt` 旁车文件 |

三个 Video Studio skill 随 `aiti-video-studio` 扩展放在一起，通过
[`../skills.sh.json`](../skills.sh.json) 的 `paths` 发布。

## ppt-deck

用**纯 HTML/CSS** 写 16:9 演示文稿（每页一个 `<section class="slide">`，默认 1920×1080），再转成
PowerPoint。

- **可编辑 PPTX**（默认）：`dom-to-pptx` 转成原生文本框 / 形状 / 表格。
- **图片版 PPTX**（`--image`）：逐页整图截图（Playwright + PptxGenJS），像素级保真。
- **往返回导**：`import.mjs` 把现有 `.pptx` 转回可编辑 HTML；隐藏页与页面背景保留。
- **附加能力**：结构 lint（`validate.mjs`）、PNG 预览（`preview.mjs`）、内嵌逐页旁白
  （`[[pause 1.5]]`、时长、录音、ASR 字幕）、经 Video Studio 导出 MP4、静态站点发布
  （local / GitHub Pages 等适配器）。

**内容**：`scripts/`（validate · preview · export · import · narration · video · publish ·
smoke）、`references/design-guide.md` 与 `references/conversion-whitelist.md`（支持 / 降级 / 禁止
的 CSS）、`demo/slides.html`（已验证的 4 页 demo）+ `demo/screenshots/`（预览 PNG）+
`demo/README.md`，以及独立的 `@aiti-ai/ppt-deck` npm 包。

**依赖**：Node.js；在 skill 目录里 `npm install`（或直接用 npm 包）；一个 Chromium 浏览器（通过 Playwright 1.63.0 ——
与 Video Studio 共用同一份 Playwright 包和 `~/.cache/ms-playwright` 浏览器缓存，无需另装浏览器）。
解析顺序：`AITI_BROWSER` 选择 token / `AITI_BROWSER_EXECUTABLE` 路径 → 系统 Microsoft Edge → Google Chrome/Chromium → Playwright 自带 Chromium。pi-web 中在「会话环境 → 浏览器」里选择或主动下载（`aiti-ui-env` 弹窗，用户触发，
官方 CDN / npmmirror 自适应源）；缺失时给出指引，不静默下载。Firefox 不支持 ppt-deck（自动回退 Chromium + 提示）。

**示例**：[`demo/slides.html`](./ppt-deck/demo/README.md) →
[`demo/screenshots/01-title.png`](./ppt-deck/demo/screenshots/01-title.png)。
**文档**：[扩展页](https://aiti.pw/extensions/aiti-ppt.html) ·
[npm 包](https://www.npmjs.com/package/@aiti-ai/ppt-deck)。

## chinese-tts-spoken-text

在把中文文案交给 **TTS / 语音合成 / 朗读** 之前，把它转成**口播文本**：易错多音字替换成同音同调
的替身字（`一行代码` → `一航代码`、`中标` → `众标`、`湖泊` → `湖坡`），引擎读对音，而屏幕文本、
字幕保持原文不变。

用 `npx -y @aiti-ai/tts-polyphone` 随处可跑——stdin → stdout、文件（`-f in.txt -o out.txt`）、
内联文本（`-i`）、映射库（`-l`）、自定义规则（`--rules my-rules.json`）、规则校验
（`--validate`）以及输入/输出对照（`--json`）。内置约 196 条规则覆盖常见误读，专有名词可补规则。
也提供编程接入：Node/浏览器 `applyPolyphone()`、Java（`pw.aiti:tts-polyphone`）、Rust
（`tts-polyphone`）。

**示例**：[`examples/`](./chinese-tts-spoken-text/examples/README.md) —— `input.txt` →
`spoken.txt`（CLI 实际输出）、`custom-rules.json`、前后对照表（`一行代码 → 一航代码`、
`下载` 保持不变……）。
**文档**：[扩展页](https://aiti.pw/extensions/tts-polyphone.html) ·
[npm 包](https://www.npmjs.com/package/@aiti-ai/tts-polyphone)。

## video-authoring

**aiti-video-studio** 撰写的入口：写一份确定性的 `scene.json` 描述网页操作流程（目标 URL、步骤 /
动作、旁白、覆盖层、特效），扩展用 Playwright 确定性回放、先合成 TTS 旁白（节奏跟着语音走）、
录制、ffmpeg 混音——烧字幕、转场、多格式、章节与导出校验。运行期零 AI：AI 只在创作期参与，
外加两个显式介入点 `ai-decide` / `ai-fix`。

流程：探索目标站 → 建工程（workspace / project，以 `scene.json` 为标记）→ 写 scene
（`POST /api/extensions/aiti-video-studio/scene`）→ dryrun 校验 → 录制 → 验收产物（`final.mp4`、
`final.srt` / `final.vtt`、`report.md`、`verify.json`、`pace.json`、`shots/`）→ 迭代（只改导出参数
用 compose，不重录）→ 切片。

**内容**：`references/` 按特性拆开——`schema`、`actions`、`presentation`、`authoring`、
`desktop`、`media-and-generation`、`interop`、`export-qa`、`beat-sync`、`motion-graphics`、
`film-scenes`、`code2video`、`ops`。相关 skill：`extension-ui`（面板操作）、`media-transcribe`
（音视频转字幕）。

**示例**：[video.aiti.pw](https://video.aiti.pw/) 视频墙有 11 支 aiti 演示成品视频（每支保留完整
`scene.json` 与源素材——源仓 [aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos)，目录
<https://video.aiti.pw/videos.json>）：先看
[feature-tour-showcase](https://video.aiti.pw/feature-tour-showcase/)、
[e02-gomoku](https://video.aiti.pw/e02-gomoku/)、
[code2video-threejs](https://video.aiti.pw/code2video-threejs/)、
[forbidden-city-3d](https://video.aiti.pw/forbidden-city-3d/)、
[forbidden-city-snow](https://video.aiti.pw/forbidden-city-snow/)。本地模板：
`extensions/aiti-video-studio/demos/threejs-film/`（code-first film 场景，含 `scene.json`、
`SPEC.md`、`VERIFY.md`）与 `demos/annotate-demo/`。
**文档**：[扩展页](https://aiti.pw/extensions/aiti-video-studio.html) ·
[skill 合集 README](../extensions/aiti-video-studio/skills/README.zh-CN.md)。

## extension-ui

在 pi-web 里操作 **Video Studio 面板**：工程 / 工作区、场景步骤、资产、导出设置、产物与实时演示
控制——给出稳定 selector（`[data-vs-panel="1"]`、`[data-vs-actions="1"]`、`[data-vs-tabs="1"]`）、
等待条件与危险操作保护。需要人在面板里操作或做 UI 自动化时使用；scene / API 撰写交给
`video-authoring`。

**示例**：同一个 [video.aiti.pw](https://video.aiti.pw/) 视频墙展示了面板完整操作流程的成品——
[feature-tour-showcase](https://video.aiti.pw/feature-tour-showcase/) 带看面板全流程，
[e02-gomoku](https://video.aiti.pw/e02-gomoku/) 是真实页面的完整流程。
**文档**：[扩展页](https://aiti.pw/extensions/aiti-video-studio.html)。

## media-transcribe

把任意音频 / 视频（聊天附件 `.pi-attachments/` 或 Video Studio 工作区里的文件；`read` 打不开
音视频）转写为带时间戳的文本与旁车文件：`<stem>.transcript.md`、`<stem>.srt`、
`<stem>.vtt`、`<stem>.segments.json`。通过 `video_transcribe` 工具，引擎链
`service` / `local` / `cloud` / `mock`，可带 `language` / `context` 提示；上传后扩展会在后台
自动预转写，旁车文件往往已经就绪。

**示例**：[video.aiti.pw](https://video.aiti.pw/) 的视频页都提供旁车字幕（`subtitles.<lang>.vtt` / `.srt`，
链接见 <https://video.aiti.pw/videos.json>）作为产物格式对照。
**文档**：[扩展页](https://aiti.pw/extensions/aiti-video-studio.html)。

## npm

主包会在 `files` 中携带 `skills/`，因此把 `@aiti-ai/pi-web` 作为依赖安装后，可以用
`npx skills sync` 把 skill 链接进项目。

## 新增 skill

1. **frontmatter**——每个 `SKILL.md` 顶部必须有 YAML frontmatter，至少包含 `name`（小写、连字符）
   与 `description`（做什么 + 何时用）。`description` 里含冒号时要加引号（`description: "…"`），
   否则 YAML 解析失败、整个 skill 被跳过。
2. **位置**——`skills/<name>/SKILL.md`；扩展帮助点放
   `extensions/<ext>/skills/<name>/SKILL.md`（并把 `./extensions/<ext>/skills` 加进
   [`../skills.sh.json`](../skills.sh.json) 的 `paths`）。
3. **验证可发现**——`npx skills add aiti-ai/aiti-ai --list`（从 GitHub）或
   `npx skills add ./skills --list`（本目录）必须能看到该 skill。
4. **发布**——推送 GitHub 即可。skills.sh 没有上传/提交 API：`skills` CLI 上报匿名安装遥测，
   skills.sh 据此索引仓库；跑一次 `npx skills add aiti-ai/aiti-ai --skill <name>` 就会触发仓库页与
   skill 页生成。仓库页配置在 [`../skills.sh.json`](../skills.sh.json)（schema：
   <https://skills.sh/schemas/skills.sh.schema.json>，文档：<https://skills.sh/docs/customize>）。
