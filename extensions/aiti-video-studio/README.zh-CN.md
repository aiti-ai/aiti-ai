# aiti-video-studio · 视频工作室

**Video Studio** — 以 pi-web 扩展形态交付的演示视频生产流水线：AI 编写 `scene.json` 脚本 →
Playwright 确定性回放 → CDP 绘制时刻逐帧捕获（jpeg-stitch）→ edge-tts（或任意
OpenAI 兼容 / 厂商 TTS）旁白 → ffmpeg 合成（光标/覆盖层/特效/运镜/转场/加速/画框精修）→
`final.mp4`（内嵌软字幕轨 + MP4 元数据）+ SRT/VTT 旁车 + 章节 + 报告 + 波形图，可选 9:16 /
1:1 / GIF 格式。另有实时演示模式：独立字幕条窗口 + 现场语音播报。

[English](./README.md) · 简体中文

> 你打字，它出片。AI 创作期写脚本，运行时零 AI——确定性回放、逐帧对齐、一键成片。
> 本中文版与英文版 [README.md](./README.md) 对应；细节差异以英文版为准。

## 关于 aiti

本扩展是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

## 成品视频

[video.aiti.pw](https://video.aiti.pw/) 上的每支演示视频都由 Video Studio 制作，并保留完整
`scene.json` 与源素材——目录：<https://video.aiti.pw/videos.json>；源仓：
[aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos)（[Gitee](https://gitee.com/aiti-ai/aiti-videos)）；
skill 合集：[skills/README.zh-CN.md](skills/README.zh-CN.md)。

## 工作原理

```
创作期（AI 辅助，离线）：
  AI 读 video-authoring skill → 探查目标站点（预演探针）→
  写 scene.json（步骤 + 旁白节点 + 表现层）→ /dryrun 校验
  （人类也可以用面板的结构化编辑器代替写 JSON）

运行期（确定性，设计上零 AI）：
  先 TTS（内容哈希缓存，时长已知）→ runner 在 chromium 里回放 scene.json：
  CDP screencast 帧带绘制时间戳落盘，每步在屏幕上停留的时长与旁白精确对齐；
  光标环、输入的覆盖层、DOM 特效、运镜标记写入同一时间线
  → 帧拼接为 VFR→CFR 视频 → ffmpeg 合成（运镜 zoompan、转场、画框、混音/响度归一）
  → 后处理（变速、烧字幕、锐化、章节、BT.709 编码 + 硬件编码器自动探测）
  → 附加格式、波形条、场景报告；可再生中间产物自动清理

两个显式 AI 触发点（其余全部纯回放）：
  1. ai-decide  — AI 从实时页面挑一个值（DOM 证据）写入脚本变量；
     人工兜底经面板 / agentTool
  2. onError: "ai-fix" — 失败步骤由 AI 修复（JSON patch），patch 写回 scene.json
     供后续运行使用（熔断：heal.maxFixes）
```

## 功能地图

| 领域 | 支持 |
|---|---|
| 录制校验 | 每步前后双闸门：`guard`（未就绪不执行）→ 动作 → `expect`（未达效果不结束）；全局默认强制（`scene.checks`），步骤级 `checks:"off"` / 运行时 `checks:"off"`/`--no-checks` 可特例。种类：text/selector/gone/count/attribute/title/url/fn/idle（忙碌检测）/window（桌面，支持 WM_CLASS）/script（项目脚本）/status（HTTP 状态）。面板：步骤级 guard/expect + 场景级 checks 结构化编辑；失败可进 AI 修复环并重跑；可暂停的录制在等待期间暂停抓帧，不可暂停的记入 `capture-gaps.json`，compose 时自动裁掉并前移时间线（系统音频同段裁剪，`lead` 非零时警告跳过） |
| 捕获 | `capture.mode: jpeg-stitch`（CDP 绘制时刻 JPEG 帧 + 拼接；无白场片头，文字清晰）或 `video`（recordVideo 兜底）；`fps`、`quality`、`deviceScaleFactor` 超采样 |
| film 场景 | `surface: "film"`：帧寻址的本地 HTML 代码动画 —— 工程内 `film.src` 暴露 `window.__seek(t, frame)`（可 async，runner 预注入 `window.__FILM_META`），headless Chromium 逐帧 seek → 截图 → `raw.mp4` → 同套 compose（`film.cues` TTS 旁白 + 字幕/配乐/duck/响度/格式/章节/verify/pace）。`pi-web vs still` 可按指定时刻只渲静帧 + `sheet.jpg`（不编码）。全确定性、可单帧寻址；详见 [film-scenes.md](skills/video-authoring/references/film-scenes.md) 与 [code2video.md](skills/video-authoring/references/code2video.md) |
| 光标 | 伪光标环 + 点击涟漪（`continuous`）或仅点击时的定位圆（`click`）；跨导航存活；白/彩色双环 |
| 覆盖层 | `lower-third`、`headline-card`、`callout`、`badge`、`arrow`、`image-card` + **13 个内置块**（`x-post`、`macos-notification`、`yt-lower-third`、`data-chart`、`spotify-card`、`logo-outro`、`instagram-follow`、`tiktok-follow`、`reddit-post`、`flowchart`、`app-showcase`、`ui-3d-reveal`、`custom` 本地 HTML）；6 种位置、3 种动效、按背景采样自动亮/暗主题 |
| 打标 | 步骤级 `annotate`：最多 12 个编号标记，锚定元素（`selector`）、区域（`rect`）或点位（`at`），四级结论色、标签、自动翻边，图例 + 结论卡，`ms` 可跨步骤；浏览器内注入、桌面录制后期烧录，或经 `aiti-desktop-widget` 实时渲染（`surface: widget`）；`annotate.from` 消费 `ai-decide` 变量，AI 可决定标哪里 |
| 特效 | `spotlight`、`focus-ring`、`dim-around`、`confetti`（迸发/雨，emoji），按旁白自动计时 |
| 运镜 | 导出后 `zoompan` 运镜（帧精确、覆盖层安全）含焦点框、缩放、入/驻/出；移动窗口可选运动模糊（`output.motionBlur`） |
| 转场 | `fade-through-black`、`dissolve`、`wipe-left`、`wipe-right` + ffmpeg 原生 **shader-lite** 包 `flash-white`、`chromatic`、`glitch`，在旁白场景边界（时长保持） |
| 节奏 | **场景级 `pacing`**（步前、settle、最短步长、旁白保持系数、步后、打字延迟），创建时 natural/relaxed/compact 预设 + 面板快切；策略 A 旁白时长节奏；步级 `pace.preMs/postMs`；`speedRamp.gapSpeed` 空隙压缩；步级 `playbackSpeed` 慢放/快进（视频 + 音频，字幕/章节重映射） |
| 多语言旁白 | `scene.baseLanguage` + `step.narrationI18n` 翻译；面板语言选择器；每语言 TTS 音色映射、字幕语言、user-confirm/覆盖层翻译；每语言一次确定性运行（同一脚本，分开录制） |
| 发音 | **多音字消歧**（`pronounce`）：TTS 前把旁白改写为同音替身字（`一行代码` 读 háng、`中标` 读 zhòng），经 `@aiti-ai/tts-polyphone`；内置默认表 + 场景/步级规则；字幕/SRT/时间线保持原文 |
| 音频 | 旁白混音 + 循环背景音乐（音量、2s 淡出；可选 `output.audio.duck` 在旁白区间自动压低配乐）+ 两遍线性 EBU R128 `loudnorm`；48 kHz AAC；可选 `musicCredit`/`musicTerms` 写进报告 `## Credits` 段 |
| 字幕 | `subtitle.mode`：`post`（默认，合成时烧入画面）/ `overlay`（桌面字幕窗录制入画）/ `off`（不烧入画面）；`output.embedSubtitles`（默认 true）把 SRT 以 mov_text 软轨内嵌进 MP4，可独立关闭；sidecar `final.srt` / `final.vtt` 始终输出 |
| 节拍卡点 | `pi-web vs beat`（TypeScript 移植 Cinetic Studio rhythm.py）：BPM 候选、拍点相位、逐拍 frame/attack/rise/RMS/bass 表（分析 `output.audio.music` 或任意音频/视频，写 `beats.json` + `timing.csv`）；`--fx` 找单发音效攻击点/峰值并可用 `--frame` 算摆播秒数；`--bpm`/`--zero` 人工覆写 |
| 导出精修 | Screen Studio 风格画框（内边距、圆角、投影、自动/纯色/渐变背景）、CAS 锐化、BT.709 标记、x264 `aq-mode=3`、硬件编码器探测（nvenc/qsv/vaapi/videotoolbox 真实试编码） |
| 导出后验收 | 每次 compose 自动做解码级 **export verification**（`verify.json` + `delta.csv`：帧数/帧率、PTS 规则性、重复帧、局部闪帧、孤立跳帧、低运动段、EBU R128 响度/真峰值、音画偏移）与编辑节奏 **pace review**（`pace.json`：持续低活动窗口 + 复查窗口，附重叠旁白提示）；`report.md` 追加 `## Export verification` / `## Pace review` 两段；字幕/旁白语速 warning（中文按字、英文按词）。CLI `pi-web vs verify` / `pi-web vs pace` 可对任意 mp4 跑：`--web` 按网页母版规格（H.264/yuv420p/limited bt709 + AAC 48 kHz + Rec.709 码流头校验），`pi-web vs verify` 还输出 `overview.png` 接触表 |
| 交付物 | `final.mp4`（H.264/AAC，mov_text 软字幕轨 + 元数据原子内嵌）、`final.srt`、`final.vtt`、`chapters.txt`（mp4 章节）、`report.md`、`verify.json`、`pace.json`、`delta.csv`、`waveform.png`、`timeline.json`、`meta.json`、逐步截图；`formats: ["9:16","1:1","gif"]`；**切片提取**（`clip-<from>-<to>.mp4/.gif`） |
| TTS 引擎 | `edge`（本地 CLI）、`openai`（任意 OpenAI 兼容 `/v1/audio/speech`）、`elevenlabs`、`gemini`、`sarvam`（HTTP API，key 走 env）、`kokoro`（可选本地 `kokoro-js`，懒加载） |
| 移动 | `target.isMobile` / `target.hasTouch`（触屏视口演示） |
| 管理 | 工程侧栏（搜索/过滤/状态/置顶）、模板、重命名（显示名 + 目录 id 且迁移 run）、复制、导出/导入 `scene.json`、删除 → **系统回收站**、run 清理、临时清理、并发队列批量预演/录制、重合成（保留录制重新生成旁白）、每次运行的视口覆盖 |
| 人机交互 | `user-confirm` 步骤：pi-web 页面内浮动的 confirm/choose/input 卡，等待点击后再继续；**剪掉或保留等待**（`pauseCapture`）、可选页内提示横幅（`showInPage`）；超时/取消策略；API + agentTool 兜底 |
| 播放导航 | 产物面板播放控制：播放/暂停、±3s、上一个/下一个**场景/章节**、由 `timeline.json` 构建的场景选择器（lead 校正）；原生视频控件仍可用；点任意场景跳转播放 |
| 实时演示控制 | live 运行中：暂停/继续、跳过当前步、跳到任意场景/步、停止；runner stdin 控制通道（启动中也可排队命令）。录制模式保持确定性，拒绝这些控制 |
| 隐私打码 | 场景级 `redact` 规则：CSS 选择器 + `mosaic` / `blur` / `cover`；省略 `steps` 为全局规则，列出步骤名/id 为步骤作用域。步骤也可局部定义 `redact`，仅在该步运行/停留/捕获期间生效。规则同时作用于主页面与同源 iframe；运行时在步骤边界与（含 iframe 的）导航后切换方案。Mosaic 对 img/video 用低分辨率 canvas 叠加（普通节点 CSS blur 兜底），摄像头/自拍视频同样可遮 |
| **AI 集成** | 三档 **「@ AI」提问入口** — 顶部动作条（整个工程）、步骤检查器（单个步骤）、`scene.json` 编辑器选区（精确行 + 原文摘录）— 把引用上下文发给**按工程钉住的会话**：首用弹可搜索的会话选择器（选现有或在当前 workspace 新建，消息作为首条），pin 跨刷新持久，失效自动自愈，同 workspace 的钉住会话一键沿用。消息带磁盘行号、live 标记（`run <id> · live · playing` + `mode: live · edits apply on the next run`）和固定的相关 skills 尾注。**场景监听**把外部 `scene.json` 改动（agent 工具、ai-fix 写回、CLI、手改）事件驱动地流入打开中的编辑器——最小 diff 保住光标/滚动/选中，未保存的本地修改以非阻塞提示条保护。`ai.sceneAsk.steer`（默认关）改为打断钉住会话正在跑的 turn |

## @ AI 提问（钉住会话 · 三层入口 · 场景跟随）

在面板内向 AI 提问。每次提问自动携带机器可用的上下文（工程名、`scene.json` 绝对路径、
磁盘行号、播放状态）加你的说明，发送到**钉住的会话**——按工程绑定到一条 pi-web 会话，
消息不会落进碰巧打开的会话。

三档入口：

| 入口 | 引用 |
|---|---|
| 顶部动作条 `@ AI`（全 tab 可见） | 整个工程（文件级） |
| 步骤检查器头部 `@ AI` | 当前选中步骤（`@ scene.json:42-58 → step #05`） |
| 编辑器头部 `@ AI` + `@ L42` chip | 编辑器选区（`@ scene.json:42-58 (selection) → "摘录"`） |

消息形状（skills 尾注是固定的末段）：

```text
[Video Studio] signup-demo · 12 steps · https://example.com
scene.json: /abs/path/signup-demo/scene.json
@ scene.json:42-58 → step #05 click · 点击开始       ← 步骤引用
@ scene.json:42-58 (selection) → "摘录…"              ← 编辑器选区引用
run 2026… · live · playing                           ← 仅 live 运行中
mode: live · edits apply on the next run             ← live 提示
mode: editor has unsaved edits — match the excerpt by content   ← 未保存选区
---
<你的说明>
---
Related skills (read on demand):
- @ <extDir>/skills/video-authoring/SKILL.md — 入口：工作流 + references/（schema、动作、呈现、撰写、桌面…）
- @ <extDir>/skills/extension-ui/SKILL.md — 面板操作
- @ <extDir>/skills/media-transcribe/SKILL.md — 音视频转写
```

Pin 生命周期：首次发送弹出**会话选择器**——按名字 / 首条消息 / 宿主全文命中搜索；从列表
选择，或**在当前 workspace 新建**（提问作为首条消息）。pin 按工程持久化
（`<configDir>/session-pins.json`），跨面板关闭 / 页面刷新 / 宿主重启；换钉、解钉、在宿主
主界面打开都在 chip 上；会话被删会 404、标记 stale 并重开选择器。同 workspace 其它工程的
pin 以一键**沿用**卡建议。

发送走宿主 `POST /api/agent/<sessionId>` 提问通道：冷会话自动 attach；忙时排队
（`followUp`）——`ai.sceneAsk.steer`（默认关）改为打断正在跑的 turn。

**场景监听**：面板打开该工程期间，外部 `scene.json` 改动（`video_scene_save`、ai-fix 写回、
CLI、手改）被监听（fs.watch、防抖、内容哈希）并以最小 diff 流入打开中的编辑器——光标、
滚动、选中步骤全部保留；本地未保存修改永不被覆盖（非阻塞提示条：加载新版 / 保留我的）。
每次保存的回声无害。

开关：`ai.sceneAsk.pinned`（默认开；关 = 回退「发送到当前打开的会话」）、`ai.sceneAsk.mode`
（`send` / `draft`——draft 改为填入消息框）、`ai.sceneAsk.steer`（默认关）。

## 运行时 AI 工具（ai-decide / ai-fix）

两个运行时 AI 点在回答前可调用工具：读实时页面、按需驱动页面，然后才返回决策值或修复
patch。协议为 JSON-in-text（宿主 invokeAI 文本通道 / 导出的 chat-completions 端点 / CLI
`--ai-url` 三入口一致）；循环预算 90s、8 轮、单工具 10s、连续 2 错熔断。工具_allowlist_：
浏览器 `page.*` / 白名单 `cdp.*` / 桌面 `desktop.*`；隐私打码在快照进模型前生效；`step.until`
闭环校验 AI 的答案；`ai.tools.vision` 可附截图（需视觉模型）。详见英文版
[README §AI tools](./README.md#ai-tools-in-ai-decide--ai-fix)。

## 其它要点（详见英文版 README）

- **Argo scenes.json 兼容**：导入/导出/合并
- **导入导出**：`scene.json`、工程包 zip（scene/scripts/assets/blocks）、Excel/CSV 步骤表
- **多语言旁白 / 发音消歧 / 录制节奏**：见功能地图
- **虚拟 VNC**（aiti-ui-env）、桌面录制与系统红act
- **多工作区**：任意目录发现工程（一层 `scene.json` 标记），当前 cwd 自动加入
- **共享只读源根**：多语言归档（如 `videos/<slug>/zh-CN` + 同级 `shared/`）可把语言无关素材只存一份；把 `videos/<slug>` 加成工作区即可，语言目录是工程、同级 `shared/` 自动作为只读回退根。读取按「工程文件优先，其次 `shared/`」：`assets/`（media/海报/image-card/字幕 `src`/配乐）、`film.src`、自定义 block、`scripts/*.mjs`（信任哈希含共享脚本）、`setup.launch` 的 node `program` 与 `envFile`、overlay/caption 窗口静态文件；写入永远只落工程目录（素材面板对共享文件标只读并拒绝替换/裁剪/删除；工程包导出会合入共享文件）。发现顺序：env `AITI_VIDEO_STUDIO_SHARED_ROOT` → `project.json` `sharedRoot` → 同级 `../shared`。详见英文版 [README §Shared read-only source root](./README.md#shared-read-only-source-root)
- **生成式素材**：`ai-gen-image` / `ai-gen-video`（provider 注册表：mock/zhipu/pollinations/cloudflare/openai，key 走 vault）
- **film 场景（代码动画）**：`surface: "film"` + `film.src` HTML（`window.__seek(t, frame)` 纯函数逐帧渲染）+ `film.cues` 旁白/字幕；同套 TTS/配乐/多格式/verify/pace（见 [film-scenes.md](skills/video-authoring/references/film-scenes.md)）。迭代期用 `pi-web vs still ./proj --at 0.5,2,4.5,9` 抽静帧 + `sheet.jpg` 预检（不编码）；code-first 工作流见 [code2video.md](skills/video-authoring/references/code2video.md)，10 秒 Three.js 示例见 `demos/threejs-film/`
- **AI 视频字幕**：ASR 多段字幕 + AI 矫正 + 字幕审片播放器
- **外部媒体转写**：`video_transcribe` 工具把聊天附件音频/视频转写为字幕/文本
- **独立 CLI**：通过 pi-web 扩展 CLI 机制注册为 `pi-web vs`（`package.json` 的 `piWeb.cli` → `cli/pi-web-cli.mjs`）；`pi-web vs record/check/compose <工程>` 不开面板出片；`--ai-url` 直指导出的 chat-completions 端点；`pi-web vs verify` / `pi-web vs pace` 做导出后验收、`pi-web vs beat` 做配乐卡点/音效攻击点（见下文）；无 pi-web 启动器时也可直接执行 `node <extDir>/cli/aiti-video-studio.mjs <command>`（`GET .../cli-info` 返回路径）
- **实时演示**：headed 浏览器 + 独立字幕条窗口 + 现场语音；暂停/跳过/跳步骤控制

## 导出后验收（verify / pace）

每次 compose 自动对解码后的 `final.mp4` 做技术核验与节奏体检，产物留在 run 目录并写进报告：

- **`verify.json`**（+ `delta.csv`，逐帧 `frame,seconds,delta,luma,mono_peak_dbfs`）：帧数/帧率/时长、PTS 规则性、重复帧规律、局部闪帧、孤立跳帧、低运动/近纯色段、EBU R128 响度 + 真峰值、音画起点偏移与时长差；`--web` 额外按网页母版规格校（H.264 yuv420p/progressive/limited bt709/方形像素 + AAC 2ch 48kHz，并用 `trace_headers` 核对首帧 SPS VUI 与容器色彩 tag）。
- **`pace.json`**：192px 代理帧按 10fps 采样，每点与 200ms 前画面比较 → 持续低活动窗口 `quiet_runs`（变化面积 <3.5% 且中心区 <8.5% 持续 ≥0.9s）、最弱复查窗 `inspect`、最强活动段 `strongest`，并附重叠字幕 `context`。只是“看哪里可能拖了”的提示，不是质量评分。
- **`report.md`** 追加 `## Export verification` / `## Pace review` 两段；`verify` 的问题进 `warnings`（前缀 `verify:`）。`meta.json` 记录 `verifyFile`/`paceFile`。
- **字幕语速体检**：中文 >5.5 字/秒 或 英文 >4.5 词/秒 会出 warning（ASS 定位标签不计）。
- **CLI**（纯 Node + ffmpeg，不依赖 Python）：
  ```bash
  pi-web vs verify <project|mp4> [--web] [--fps N] [--size WxH] [--minimum S] [--max-peak dBTP] [--silent] [--out DIR] [--no-sheet] [--json]
  pi-web vs pace   <project|mp4> [--tail 1.2] [--window 1.4] [--samples] [--out FILE] [--json]
  ```
  `verify` 默认输出到 `runs/<run>/verify/` 或 `<video>.review/`（`verify.json` / `delta.csv` / `overview.png` 36 格接触表），有 `errors` 时退出码 1；`pace` 项目模式写 `runs/<run>/pace.json`（单文件模式加 `--out` 落盘）。
- compose 把混音重采样到 48 kHz AAC，新合成的成片可直接通过 `pi-web vs verify <final.mp4> --web`（H.264/yuv420p/limited bt709 + AAC stereo 48 kHz + Rec.709 码流头）。

完整字段、阈值、JSON 结构与 issue 排查见 [skills/video-authoring/references/export-qa.md](skills/video-authoring/references/export-qa.md)。

## 数据

- scene/run/资产：`~/.pi/web/data/aiti-video-studio/state`；TTS 缓存：`.../cache`
- 钉住会话映射：`<configDir>/session-pins.json`

## 依赖

- `ffmpeg` / `ffprobe`（缺省可走扩展内便携下载）、Chromium 浏览器（面板任务用全局默认，agentTools 任务按会话覆盖；
  解析顺序：显式选择 → 系统 Microsoft Edge → Google Chrome/Chromium → Playwright 自带 Chromium。缺失时报引导错误，不静默下载；
  在 `aiti-ui-env` 的浏览器弹窗里用户主动选择/下载 Chromium、Firefox，下载源官方 ↔ npmmirror 自适应；
  `AITI_BROWSER`/`AITI_BROWSER_EXECUTABLE` 环境变量仍可用，Firefox/WebKit 选择自动回退 auto Chromium + 警告）、`edge-tts` 或 OpenAI 兼容 TTS
- `@aiti-ai/tts-polyphone`（多音字）、`@aiti-ai/widget-interaction`（user-confirm 桌面卡，可选）

## 许可证

MIT。移植自 Cinetic Studio (MIT) 的算法致谢见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。
