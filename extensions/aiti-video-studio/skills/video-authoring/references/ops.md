# 排障、CLI 与面板 @ 消息

> 本文是 `video-authoring` skill 的参考文档，按需 read；入口与工作流见 [../SKILL.md](../SKILL.md)。

## 排障

- **health**：`GET .../health` 看 ffmpeg/ffprobe/edge-tts/chromium 探测。
- **step-error**：看 `shots/step-NN-err.png` + status/job 里的 error。
- **check-fail / 卡在闸门**：事件流里的 `check-fail`（phase=pre/post、kind、reason）说明是哪道闸门没过；
  失败截图在 `shots/check-*-fail.png`，`report.md` 的 Recording check gates 段有逐步骤通过率与 AI 修复数。
  单步例外写 `"checks": "off"`，整轮例外用 `POST /record` 的 `checks:"off"`、CLI `--no-checks` 或面板「跳过校验」（跳过全部闸门，含显式）。
- **录制时长和预期不符 / 有等待段**：看 runDir 的 `capture-gaps.json`（逻辑暂停，含 phase/step/起止时间）
  与 `timeline.json` 的 `captureGaps`；compose 会自动裁掉这些段并前移时间线，report 的 Recording gaps 段列出明细。
- **字幕漂移**：`report.md` / `meta.json` 的 warnings；视频比时间轴**短** >250ms 才会告警。
- **画面糊/卡**：`capture.mode=jpeg-stitch` 时 2x dsf 会显著降帧；改用 `deviceScaleFactor: 1`
  或降低 `capture.quality`。需要兜底时 `capture.mode: "video"`。
- **TTS 失败**：`POST .../tts-probe` 单段验证；换 `tts.engine: "openai"` + 本地服务可绕开在线依赖。
- **登录态**：storageState 放工程 `auth/`，`target.storageState` 写相对路径。
- **live 模式**：需要 pi-web 跑在有显示器的会话（DISPLAY 非空）；字幕条是独立 Chromium 窗口。
- **只改导出参数**：用 `POST .../compose`（不重录，秒级到分钟级）；改旁白才需要 `record`。
- **verify 报 `Audio sample_rate is 44100, expected 48000.`**：compose 已统一输出 48 kHz AAC，新成片不会再报；只有旧 run 或外部转码成片可能触发，对当前工程重新 `compose` 即可（见 [export-qa.md](./export-qa.md)）。
- **导出后有问题但不知道怎么定位**：先看 `report.md` 的 `## Export verification` / `## Pace review` + `delta.csv`（逐帧 delta/luma/mono peak）；`verify` 的 `inspect` 帧号可用 `pi-web vs frame ./demo --run <id> --at <秒>` 抽帧复核。

## CLI（`pi-web vs` / 直接执行 cli js）

The CLI is registered as the pi-web extension command `pi-web vs` (declared in package.json
`piWeb.cli`; the launcher loads `cli/pi-web-cli.mjs`). Run the same pipeline without opening
the pi-web UI:

```bash
pi-web vs check  ./demo
pi-web vs record ./demo            # --no-checks 关闭隐式/必需闸门
pi-web vs compose ./demo --run <runId>
```

Direct execution (when the pi-web launcher is unavailable, or from an extension checkout):

```bash
node <extDir>/cli/aiti-video-studio.mjs check  ./demo
node cli/aiti-video-studio.mjs record ./demo   # from the extension directory
```

`GET /api/extensions/aiti-video-studio/cli-info` returns the deployed CLI path (`cli`), the
registered command (`pi-web vs`) and the direct command (`node <cli>`). `pi-web vs` resolves the
target instance with `--port` / `--base-path` / `--root` (run record → env → defaults); the
extension data root follows the target's data root, and `AITI_VS_DATA_ROOT` still overrides it.

`plan <dir> --prompt "<goal>" --ai-url <url>` authors a scene.json with the AI (validated;
`--dry-run` prints, `--force` overwrites). `gen-run/gen-list/gen-pick` manage P0a candidates from the CLI; `--json` is JSONL on stdout, `--auto` is for non-TTY, `--ai-url/--ai-model` connect `ai-decide`/`ai-fix` to an OpenAI-compatible endpoint (the bearer token is read from the `AITI_VS_AI_KEY` environment variable — never pass or store literal keys on the command line or in scene.json). CLI claims the project with `.aiti-video-studio.lock` (stale PID detection) for the duration of a run; `doctor` prints ffmpeg/ffprobe/chromium/edge-tts/TTS/audio diagnostics; `audio-devices` lists PulseAudio/AVFoundation/DirectShow capture devices for `system.audio.device`; `"device":"auto"` picks a loopback/monitor when one exists. Data lives in the same root as pi-web (`AITI_VS_DATA_ROOT` overrides).

**放大自检 / 抽帧**（不需要跑 pi-web）：

```bash
pi-web vs crop ./shots/step-03.png --rect 120,80,640,360 --scale 2 --out /tmp/zoom.png
pi-web vs frame ./demo --run latest --at 12.5 --out /tmp/frame.png     # --at 也接受 mm:ss
pi-web vs still ./film-demo --at 0.5,2,4.5,9                          # surface=film 单帧预检：PNG + sheet.jpg（不编码）
```

`crop` 用 ffmpeg 裁剪并放大（越界自动钳制），`frame` 从该 run 的成片抽一帧，`still` 只支持 `surface:"film"`（见 [film-scenes.md](./film-scenes.md)）。

**导出后验收：节奏体检（pace）+ 解码级核验（verify）**（纯 Node + ffmpeg，不依赖 Python；成片以外也接受任意 mp4）。
完整字段、阈值、`verify.json`/`pace.json` 结构、字幕语速规则与 issue 处理见 [export-qa.md](./export-qa.md)：

```bash
pi-web vs pace   ./demo --run latest                      # 写 runs/<run>/pace.json（+ 打印摘要）
pi-web vs verify ./demo --run latest --web                # 写 runs/<run>/verify/{verify.json,delta.csv,overview.png}
pi-web vs verify /path/ref.mp4 --web --json               # 任意成片；--web 按网页母版规格校
pi-web vs pace   /path/ref.mp4 --samples --out /tmp/p.json  # --samples 附带每 100ms 的采样行

# 节拍/落点（配乐卡点、音效攻击点）
pi-web vs beat ./demo --run latest                        # 分析配乐 → runs/<run>/{beats.json,timing.csv}
pi-web vs beat assets/bgm.mp3 --fps 30 --json             # 任意音频/视频
pi-web vs beat sfx/clap.wav --fx --frame 42 --json        # 单发攻击点 + 摆放秒数
```

- `pace`（移植自 Cinetic Studio tempo.py 的思路）：192px 代理帧按 10fps 采样，比较相隔 200ms 的画面变化，输出持续低活动窗口（`quiet_runs`）、最弱复查窗（`inspect`）、最强活动段（`strongest`）；`--tail`（默认 1.2s，忽略片尾定格）、`--window`（默认 1.4s，复查窗长）。项目模式下用 `final.srt` 给每个窗口附上重叠旁白（`context`）。**只是给你看哪里可能拖了的提示，不是质量评分**。
- `verify`（移植自 Cinetic Studio review.py 的核心校验）：帧数/帧率/时长、packet 时间戳规则性（不规则 pts）、重复帧/降帧规律（doubled frames）、孤立闪帧（local flash）、孤立跳帧、低运动段、EBU R128 综合响度 + 真峰值（`--max-peak` 默认 0 dBTP）、音画起点偏移与时长差；`--web` 额外校 H.264 yuv420p / progressive / limited bt709 / 方形像素、AAC 2ch 48kHz，并用 `trace_headers` 核对码流 VUI 与容器色彩 tag 一致（limited Rec.709）；`--fps/--size/--minimum/--silent/--out/--no-sheet/--sheet-width` 可指定期望。有任何 `errors` 时退出码为 1（可做脚本门禁）。
- compose 每次合成收尾都会自动跑 `verify`（不强制 web 规格；输出 `verify.json` + `delta.csv`）与 `pace`（`pace.json`），并在 `report.md` 追加 `## Export verification` / `## Pace review` 两段；有问题会进 `warnings`（`verify:` 前缀）。另外 compose 会对每条字幕/旁白做**语速体检**（中文按字 >5.5 字/秒、英文按词 >4.5 词/秒 时 warning，提示缩短文案或给足停留时间）。
- `beat`（移植自 Cinetic Studio rhythm.py）：对配乐/视频音频做 BPM 候选、拍点相位、逐拍 `frame/rise_ms/attack/rms_db/bass_db_rel` 表（写 `beats.json` + `timing.csv`）；`--fx` 找单发音效的攻击点/峰值，配 `--frame` 输出摆放秒数。项目模式优先分析 `scene.output.audio.music`。详见 [beat-sync.md](./beat-sync.md)。

## 面板 @ 消息（收到后怎么处理）

面板的 @ AI 入口（顶部动作条 / Step Inspector / 编辑器选区三档）会把引用上下文 + 用户说明发到
**钉住的会话**；本 skill 的绝对路径固定附在消息末尾（Related skills 段）。

消息形状：

```text
[Video Studio] <工程> · N steps · <targetUrl>
scene.json: <绝对路径>
@ scene.json:42-58 → step #05 click · 点击开始        ← 步骤引用（磁盘行号）
@ scene.json:42-58 (selection) → "摘录…"              ← 编辑器选区引用
run 2026… · live · playing                            ← 仅 live 运行中
mode: live · edits apply on the next run              ← live 提示：改动下一次 live/record 生效
mode: editor has unsaved edits — match the excerpt by content  ← 面板有未保存修改
---
<用户说明>
---
Related skills (read on demand):
- @ <绝对路径>/SKILL.md — …
```

处理要点：

- `@ scene.json:L-L` 是**磁盘行号**：直接 read 该路径定位，改完用 `video_scene_save` 保存——
  面板编辑器通过 scene watch 自动平滑跟随，无需人工刷新。
- `(selection)` 且带 `mode: editor has unsaved edits`：面板有未保存修改未落盘，行号是编辑器行——
  **按摘录内容匹配**，不要盲信行号；保存后面板会提示加载新版。
- `run … · live`：live 正在跑，runner 用的是启动时快照——改动在**下一次** live/record 才生效；
  不要在 live 录制中改盘。
- `Related skills` 列出的路径可按需 read；本 skill（video-authoring）负责 scene.json schema、
  动作原语与录制流程，`extension-ui` 负责面板操作。
