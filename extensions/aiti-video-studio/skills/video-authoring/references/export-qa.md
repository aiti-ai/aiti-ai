# 导出后验收：verify / pace / 字幕语速

> 本文是 `video-authoring` skill 的参考文档，按需 read；入口与工作流见 [../SKILL.md](../SKILL.md)。
> 工具为**纯 Node + ffmpeg/ffprobe** 实现（不依赖 Python）。`pace` 的算法移植自 Cinetic Studio
> `tempo.py`，`verify` 的核心检查移植自 `review.py`（MIT，版权与许可全文见扩展根目录
> `THIRD-PARTY-NOTICES.md`），并针对本扩展的产物流水线做了适配（字幕上下文、报告段落、CLI 等）。

## 何时用

- **每次 compose 自动执行**（零配置）：`verify`（解码级核验，含 `delta.csv`）与 `pace`（节奏体检），结果写进
  `report.md` 的 `## Export verification` / `## Pace review` 两段；`verify` 的问题会进 `warnings`（前缀 `verify:`）。
- **任意成片 / 参考片**：`pi-web vs verify <video>`、`pi-web vs pace <video>`（可脱离 pi-web 与工程目录直接跑）。
- **发布/交付门禁**：`pi-web vs verify <project|mp4> --web --fps 30 --size 1920x1080 --json`——有任何 `errors` 时退出码为 **1**，
  适合脚本断言。

## compose 自动产出

| 文件 | 说明 |
|---|---|
| `verify.json` | 成片解码核验结果（字段见下）；同时会写 `delta.csv`（逐帧 `frame,seconds,delta,luma,mono_peak_dbfs`）到 run 目录 |
| `pace.json` | 节奏体检摘要（`quiet_runs` / `inspect` / `strongest`，含重叠字幕 `context`） |
| `report.md` 的 `## Export verification` 段 | 视频/音频/信号摘要、cadence 概况、issues 列表（无问题写 `issues: none`） |
| `report.md` 的 `## Pace review` 段 | 中位变化面积、<1% 对比占比、≥8% 占比、quiet runs、复查窗口、strongest |
| `meta.json` / `meta.verifyFile` / `meta.paceFile` | 指向上述两个报告文件；`artifacts` 事件里也有 `verify` / `pace` 两项 |

compose 里的 `verify` 参数：`web: false`、`fps = 输出 fps`、`size = 输出尺寸`、`maxPeak = 0`、
`sheet: false`（不额外生成接触表）、`deltaCsv: true`；`silent` 取决于本次是否有任何音频来源
（旁白 / media 音频 / system audio / 配乐）。所以**静音成片不会误报** "No audio stream"，而真实有声成片会受响度/真峰值检查。

> compose 的混音统一重采样到 **48 kHz AAC**（`AUDIO_RATE = 48000`），所以新合成的成片直接满足 `verify --web` 的音频规格
> （AAC stereo 48 kHz）与视频/色彩头规格；若对**旧 run 或外部转码**的 44.1 kHz 成片跑 `--web`，才会看到
> `Audio sample_rate is 44100, expected 48000.`——重新 `compose` 一次即可修复。

## `pi-web vs verify` — 解码级技术核验

### 用法

```bash
pi-web vs verify <project-dir|project-key|video.mp4> [--run <runId|latest>] [--web]
          [--fps <n>] [--size WxH] [--minimum <sec>] [--max-peak <dBTP>] [--silent]
          [--out <dir>] [--no-sheet] [--sheet-width <px>] [--json]
```

- 输出目录：`--out` 指定；否则项目模式写 `runs/<runId>/verify/`，单文件模式写 `<video>.review/`。
- 写 `verify.json`；默认同时写 `delta.csv` 与 `overview.png`（36 格接触表，6×6；`--no-sheet` 关闭、`--sheet-width` 改宽）。
- `--json` 把报告 JSON 打到 stdout（人类可读摘要走 stderr）；`errors` 非空时退出码 1。

### 检查项与阈值

| 检查 | 规则 | 是否进 `errors` |
|---|---|---|
| 帧数/帧率/时长 | 解码灰度流得到实际帧数 `frames`；`fps` 取 `avg_frame_rate`（回退 `r_frame_rate`）；`seconds = frames/fps` | 期望不符（`--fps` >0.001 误差、`--size` 不符、`--minimum` 不足、`--seconds` 帧数不等）才报 |
| 时间戳规则性 | `ffprobe` 取全部 packet `pts_time` 排序，相邻间隔 ×fps 偏离 1 超过 0.15 帧即记 `irregular_timestamps` | 有 irregular 且传了 `--fps` 或 `--web` 时报 `Irregular presentation timestamps…` |
| 重复帧/降帧规律 | 96×54 灰度逐帧差 `change[i]`；按 `0.065 / 0.55` 二/三值化后匹配 1/2、1/3、1/4、1/5、2/5、5/12、5/6 的 pulldown 周期，持续窗口记 `possible_doubled_frames` | 仅入报告（不默认报错；供人工判断） |
| 局部闪帧 | 连续三帧 4×4 块：中帧与前后差 >15、前后互相差 <9，持续 4×4；位置归一化 `[x,y]` 记 `local_flashes_xy` | 仅入报告，供定位 |
| 孤立跳帧 | `change[i] > max(2.1, 4.5 × 邻域中位数)`（邻域取 i±3 共 6 帧）记 `isolated_spikes` | 仅入报告 |
| 低运动段 | `change < 0.075` 连续 ≥ `max(3, round(fps×0.26))` 帧记 `low_motion_runs` | 仅入报告 |
| 近纯色段 | 96×54 灰度 `max-min < 9` 的帧段记 `near_solid_runs` | 仅入报告 |
| 音频存在 | 无音轨且未传 `--silent` | 报 `No audio stream…` |
| 响度/真峰值 | `ebur128=peak=true` 的 Summary：`integrated_lufs`、`true_peak_dbtp`（`Peak:` 行；完全静音时可能为 null） | 未 silent 且无有效读数或 I < −57 LUFS → `Silent or unmeasurable audio.`；`--max-peak`（默认 0 dBTP）被超过 → `Decoded audio exceeds … dBTP.` |
| 音画时长差 | `|audio.duration − frames/fps| > max(0.08, 1/fps)` | 报 `Audio and picture differ in duration.` |
| 音画起点偏移 | `offset = audio.start_time − video.start_time`（`audio.offset_ms` 始终记录） | `--web` 下 `|offset| > 0.55/fps` 才报 `Audio starts … ms from the first picture.` |
| `--web` 母版规格：视频 | `codec_name=h264`、`pix_fmt=yuv420p`、`field_order=progressive`、`color_range=tv`、`color_primaries/color_space/color_transfer=bt709`、`sample_aspect_ratio=1:1` | 每项不符各报一条 |
| `--web` 母版规格：音频 | `codec_name=aac`、`channels=2`、`sample_rate=48000` | 每项不符各报一条 |
| `--web` 色彩头一致性 | `ffmpeg -bsf:v trace_headers` 读首帧 H.264 SPS VUI：`colour_primaries=1`、`transfer_characteristics=1`、`matrix_coefficients=1`、`video_full_range_flag=0`；并比对容器 `nclx/nclc` tag | 任一侧不符/冲突 → `Check <side> for limited Rec.709. Found …`；ffmpeg 日志不完整时 `headers.coverage = "Partial…"`（不算错误） |

`delta.csv` 每一行对应一帧：`frame,seconds,delta,luma,mono_peak_dbfs`。`delta` 是 96×54 灰度帧平均绝对差，
`luma` 是该帧平均亮度，`mono_peak_dbfs` 是按帧切的单声道峰值（`aresample=ochl=mono:rematrix_maxval=1`，最大绝对值），
可用于定位音画错位、静帧、爆音帧。

### `verify.json` 主要字段

```jsonc
{
  "file": "final.mp4",
  "video_codec": "h264", "pixel_format": "yuv420p", "fps": 30, "frames": 301, "seconds": 10.033,
  "dimensions": [1920, 1080], "colorspace": "bt709",
  "signal": { "color_primaries": "bt709", "color_transfer": "bt709", "color_space": "bt709",
              "color_range": "tv", "sample_aspect_ratio": "1:1", "field_order": "progressive" },
  "inspect": {
    "irregular_timestamps": [], "possible_doubled_frames": [],
    "local_flashes_xy": {}, "low_motion_runs": [[3, 89]],
    "near_solid_runs": [[287, 300]], "isolated_spikes": [90, 124],
    "largest_changes": [1, 90, 124]
  },
  "audio": { "codec": "aac", "channels": 2, "rate": "48000", "duration": "10.040000",
             "offset_ms": 0, "integrated_lufs": -19.0, "true_peak_dbtp": -6.3 },
  "headers": { "container": { … }, "first_avc": { … }, "coverage": "…" },   // 仅 --web
  "errors": [],
  "deltaFile": "delta.csv", "sheet": "overview.png"
}
```

### 常见 issue 处理

| issue | 含义 / 处理 |
|---|---|
| `Audio sample_rate is 44100, expected 48000.` | compose 现在输出 48 kHz AAC（新成片不会再触发）；只有旧 run 或外部转码成片是 44.1 kHz。对当前工程重新 `compose` 即可，或接受 44.1k（不跑 `--web`） |
| `Video color_primaries is unspecified, expected bt709.` 等 | 输出缺少色彩 tag（常见于外部转码/二次封装）。本扩展 compose 的 pass B 与 `setparams` 会写 BT.709；若自己加滤镜/重封装需保留 `-color_primaries bt709 -color_trc bt709 -colorspace bt709 -color_range tv` 并带 `setparams=…` |
| `Check container/first_avc for limited Rec.709…` | 码流 VUI 与容器 tag 不一致或非 limited Rec.709；按上一条重编码（`-x264-params colorprim=bt709:transfer=bt709:colormatrix=bt709`） |
| `Irregular presentation timestamps…` | 时间戳不等间隔（VFR 源/丢帧/可变帧率录屏）。检查源素材或重新以 CFR 输出 |
| `Audio and picture differ in duration.` | 音画时长差超过 `max(0.08s, 1/fps)`；看 `delta.csv` 与 `timeline.json`，多半是音轨裁剪/变速/尾音问题 |
| `Decoded audio exceeds 0 dBTP.` | 混音真峰值超 0 dBTP，会削波；降低配乐/音量或开 `loudnorm`（两遍线性 `I=-16:TP=-1.5`，默认开启；若混音含旁白/配乐直接在 `output.audio` 配置） |
| `possible_doubled_frames` / `local_flashes_xy` / `isolated_spikes` | 不是自动错误，是**定位提示**：重复帧（源帧率/录制掉帧）、单帧闪烁（渲染/注入瞬时态）、孤立跳帧（画面突变/切页）；结合 `delta.csv` 帧号用 `pi-web vs frame` 抽帧确认 |

## `pi-web vs pace` — 编辑节奏体检

### 用法

```bash
pi-web vs pace <project-dir|project-key|video.mp4> [--run <runId|latest>]
        [--tail 1.2] [--window 1.4] [--samples] [--out pace.json] [--json]
```

- 默认输出：项目模式写 `runs/<runId>/pace.json`；单文件模式仅打印摘要（需要文件用 `--out`）。
- `--tail`：忽略片尾定格（默认 1.2s，适合发布片 logo hold；产品演示片可设小一点或 `0`）。
- `--window`：建议复查窗口长度（默认 1.4s，范围 0.4–30）。
- `--samples`：JSON 里附带每 100ms 采样行（`t/frame/previous/area/center/outside`）。
- 项目模式会读同目录 `final.srt`，给窗口挂上重叠的字幕文本（`context`）；compose 报告用同样的映射（基于字幕行）。

### 算法与阈值（移植自 Cinetic Studio `tempo.py`）

1. ffmpeg 解码代理帧：最长边缩到 192px（`bgr24`），按源帧率逐帧输出（`-fps_mode passthrough`）。
2. 采样时刻 `t = 0, 0.1, 0.2, …`（`< duration`），每时刻取最近的源帧（`pts_time` 最近邻）。
3. 对每个采样时刻，与**200ms 前**的采样帧做像素差：单像素任一通道 |Δ| > 16 记为变化。
   得到 `area`（全画面变化占比）、`center`（中心半幅区域占比）、`outside`（外圈占比）。
4. **quiet run**：`area < 0.035 && center < 0.085` 连续 ≥ 9 个采样（≈0.9s）；中间允许一次孤立低幅（前后都 quiet 且该点 `area < 0.065`）被合并。按持续时长降序。
5. **复查窗口**：滑窗（长度 `round(10×window) − 1` 个采样），评分 `0.72×area + 0.28×center`，取最低且互不重叠的最多 3 个窗口（`inspect`）；另给最高评分窗口（`strongest`）。
6. 片尾 `--tail` 秒不参与统计；`body_seconds = duration − tail`。
7. 输出比例保留 5 位小数，时间 1 位小数；`quiet_runs[].first/last` 为源帧号（`take` 的 `previous`/`frame`）。

### 解读

`Pace review` **是提示不是评分**：它只告诉你「这里画面几乎不动」。

- quiet run **同时有旁白/字幕** → 多半是讲解停顿/刻意留白；结合 `context` 判断能否剪短或加字。
- quiet run **没有旁白** → 很可能是无效等待（加载、空镜、鼠标静置）；剪掉、加速或补内容。
- `inspect` 窗口 → 最弱的 3 段，值得回看「观众是不是早懂了」；可剪短、提前下一步或换构图。
- `strongest` → 全片信息/变化最密集的窗口，拿它对照弱段判断节奏落差。
- 演示类视频大量静止画面是正常的（旁白驱动）；报告里的 `median changed area 0%` 不一定有问题，重点看「无旁白又静止」的窗口。
- 仅用于人工判断：`tail` 对产品演示默认 1.2s 可能偏长，短 demo 可传 `--tail 0.4`。

### `pace.json` 主要字段

```jsonc
{
  "file": "final.mp4", "seconds": 4.0, "preview": [192, 108], "frames": 120, "source_fps": 30,
  "body_seconds": 3.4, "tail_ignored": 0.6,
  "median_area": 0, "median_center": 0, "median_outside": 0,
  "localized_fraction": 0.625, "broad_fraction": 0.375,
  "quiet_runs": [{ "start": 1.2, "end": 3.3, "first": 36, "last": 99,
                   "mean_area": 0, "peak_area": 0, "context": ["…字幕…"] }],
  "inspect": [ … ], "strongest": { … }
}
```

## 字幕/旁白语速体检（compose 内建）

compose 在写报告前对所有字幕行（`narrations` + `staticSubtitles`，含变速重映射后的时长）做语速检查：

- **中文按字**：CJK 字符（汉字/假名/谚文）`≥ 2` 且 `字数 / 秒 > 5.5` → warning。
- **英文按词**：拉丁词 `≥ 2` 且 `词数 / 秒 > 4.5` → warning。
- ASS 定位标签（`{\an8}`）不计入字数；warning 形如：
  `subtitle reading speed too fast for "第一条字幕" (6.3 CJK chars/s > 5.5) — shorten the line or give it more time`
- 修复：缩短文案 / 拆成多行 / 增加该步停留（`step.ms`、`pacing` 预设、旁白文本长度）。语速是体验阈值，不是硬错误。

## 推荐工作流（配方）

```bash
# 1) 正常出片后看报告两段（compose 已自动产出）
sed -n '/## Export verification/,$p' runs/<runId>/report.md

# 2) 任意参考片/外部成片做体检（不写回项目）
pi-web vs pace   ref.mp4 --tail 0.8
pi-web vs verify ref.mp4 --web --out /tmp/ref-review

# 3) 交付前门禁（有错误退出 1）
pi-web vs verify ./demo --web --fps 30 --size 1920x1080 --max-peak -1 --json > verify.json

# 4) 抽帧复核 verify 的提示帧（帧号 → 秒）
pi-web vs frame ./demo --at 3.0 --out /tmp/frame.png
pi-web vs crop  /tmp/frame.png --rect 120,80,320,180 --scale 2 --out /tmp/zoom.png
```

与 Python 原工具相比**未移植**的部分（暂无计划）：`review.py --plan/--edit/--cues` 的节拍图与台词预演页、审片 HTML 页、
`study.py` 光学跟踪 / 双片对比。需要时可直接安装原 `cinetic-studio` skill 单独使用。

## 致谢

- [Leonxlnx/cinetic](https://github.com/Leonxlnx/cinetic) — Cinetic Studio（MIT License, Copyright (c) 2026 Leonxlnx）：
  `pace` 的 `tempo.py` 算法与 `verify` 的 `review.py` 核心检查移植自该项目，适配为 TypeScript 并接入本扩展的
  compose/report/CLI 流程。许可全文见扩展根目录 `THIRD-PARTY-NOTICES.md`。
