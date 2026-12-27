# 节拍与落点：`pi-web vs beat`

> 本文是 `video-authoring` skill 的参考文档，按需 read；入口与工作流见 [../SKILL.md](../SKILL.md)。
> 实现：`server/beat.ts`（纯 Node + ffmpeg/ffprobe，无 Python）。算法移植自 Cinetic Studio `rhythm.py`
> （MIT, Copyright (c) 2026 Leonxlnx；见扩展根目录 `THIRD-PARTY-NOTICES.md`），用于给配乐做卡点、
> 给旁白/步骤节奏做参考、以及为音效找攻击点和摆放时刻。

## 何时用

- 宣传片/片头片段想让**转场、入场、镜头重音**落到配乐拍点上。
- 旁白演示片要调整步骤时长/停顿，让关键动作（点击、结果出现）更贴合音乐氛围（**不要为了卡点牺牲字幕可读性**）。
- 往工程里加一个音效（`media` 音频步骤）时，找出素材的**攻击点（onset）**，倒推素材应该从哪一秒开始播。
- 任意参考配乐/视频都可以分析（不需要工程/pi-web）。

## 用法

```bash
# 1) 工程：优先分析 scene.output.audio.music 指向的配乐；没有配乐则回退到最新 run 的成片音频
pi-web vs beat ./demo [--run <runId|latest>]
# → 写 runs/<run>/beats.json + runs/<run>/timing.csv（目录存在时）

# 2) 任意音频/视频文件（mp3/wav/mp4/mov…）
pi-web vs beat assets/bgm.mp3 --fps 30 --out /tmp/beats.json --json
pi-web vs beat ref.mp4 --start 30 --seconds 20 --json     # 只分析 30s 起的 20 秒

# 3) 覆盖测速结果（听感校准：先听一遍确认 downbeat，再写死）
pi-web vs beat bgm.mp3 --bpm 128 --zero 0.412 --json

# 4) 单发音效攻击点（--fx）：可配合 --frame 算摆放时刻
pi-web vs beat sfx/clap.wav --fx --fps 30 --frame 42 --json
pi-web vs beat sfx/clap.wav --fx --start 1.0 --seconds 0.5   # 局部片段
```

参数：
- `--start <sec>` / `--seconds <sec>`：分析区间（默认 0 / 到结尾；音乐模式至少 3 秒）。
- `--fps <n>`：输出里 `frame` 字段用（默认 30，与 video-studio 输出 fps 对齐）。
- `--bpm <n>`：强制 BPM（30..300）；不传用自动候选第一名。
- `--zero <sec>`：人工确认的拍点零位（源时间秒）；不传用估计相位。
- `--fx`：单发攻击点模式；可配 `--frame <n>` 计算 `place_s = frame/fps − attack_ms/1000`。
- `--out <file|dir>`：`.json` → 写 JSON；否则当目录写 `beats.json` + `timing.csv`（`--fx` 写 `attacks.json`）。
  项目模式默认写 run 目录；单文件模式不写文件（仅摘要，`--json` 到 stdout）。
- `--json`：把结果 JSON 打到 stdout（摘要走 stderr）。

## 输出字段

音乐模式：

```jsonc
{
  "file": "bgm.mp3",
  "bpm": 120,                 // 采用的 BPM（自动第一候选或 --bpm）
  "guesses": [120, 80, 160],  // 自动候选前三（半速/倍速歧义留给人工判断）
  "zero": 0.249512,           // 拍点零位（源时间秒），可传给 --zero 固定
  "measured": 0.249512,       // 相位测量值（start + phase）
  "second": 0.057,            // 备选相位的相关强度（0..1）
  "rival": 0.370605,          // 备选相位（秒）
  "activity": 0.0,            // 第一处明显活动（源秒）
  "duration": 12.0,           // 分析区间时长
  "fps": 30,
  "rows": [{                  // 每个 predicted 拍点一行（帧为相对 edit 时间）
    "beat": 0, "source_s": 0.249512, "edit_s": 0.249512, "frame": 7,
    "rise_ms": -2,            // 拍点附近 flux 峰值相对拍点的偏移（正=峰在拍点后）
    "attack": 20.29,          // flux 峰值 / 95 分位（越大越敲得重）
    "rms_db": -21.8,          // 该拍窗口 RMS（dB）
    "bass_db_rel": 0.0        // 该拍低频相对整段平均（dB；正=鼓点多）
  }]
}
```

`timing.csv` 列：`beat,source_s,edit_s,frame,rise_ms,attack,rms_db,bass_db_rel`。

`--fx` 模式：

```jsonc
{
  "file": "clap.wav",
  "candidates": [
    { "attack_ms": 500.02, "peak_ms": 500.25, "level_db": -6.1, "place_s": 0.49998 }
  ]
}
```

- `attack_ms`：攻击起点（毫秒，相对分析片段 start）；`peak_ms`：主体峰值；`level_db`：峰值 dBFS。
- `place_s`：仅当传 `--frame` 时出现——让攻击点（`attack_ms`）正好落在 `frame/fps` 秒所需的素材**起播秒数**（相对分析片段；负值表示需要把素材往前裁或选更早的帧）。
- 候选最多 10 个（间隔 ≥65ms、强度 ≥ 最大攻击的 8%），按时间升序。

## 算法（移植自 `rhythm.py`，阈值同源）

1. 解码为 16 kHz 单声道（立体声取能量大的声道；避免相位抵消）。
2. 4ms 跳步（hop 64）的 512 点 Hann 窗谱特征：对 `log1p(2·|FFT|)` 与两帧前做正差，分低/中/高三个频段求和，按 `.44/.36/.20` 加权并除以 98.5 分位（上限 2）→ 得到 onset 通量（首帧为 0）。
3. BPM 候选：去均值 onset 的自相关，在 65–186（步长 0.05）上按 1..16 倍拍长加权打分（1/2/4/8 倍权重更高），取前三名且间隔 >2 BPM。
4. 拍点相位：按该 BPM 周期把所有 flux 采样投到 1024 格相位环，用 σ=11ms 高斯核圆周平滑；取峰值得相位与备选相位/强度。
5. 逐拍表：从拍点零位开始铺拍，跳过越界帧；每拍取 `t±55ms` 内 flux 峰值算 `rise_ms`/`attack`，`[t, t+step)` 窗口算 `rms_db` / `bass_db_rel`。
6. `--fx`：48 kHz 采样按 1ms 分桶算 RMS，5ms 平滑；攻击量 = 当前 5ms 均值 − 前 20ms 均值（滞后 5ms）；非极大值筛选后回溯到门限（0.095×峰值）起点作为 onset。

仅估计脉冲，不判断小节第一拍——**听到的 downbeat 才算数**，用 `--zero` 固定。无稳定鼓点/纯环境音的 `guesses` 可能没有意义，需人工确认。

## 在 scene 里怎么用

- **选切点/卡点**：看 `rows[].frame`（已按 `--fps` 换算成输出帧）和 `attack`/`bass_db_rel` 挑强拍；转场/覆盖层/步骤停顿的时间通过
  `pacing`、`pace.preMs/postMs`、`step.ms` 去靠拢（当前 scene 的时间轴由步骤与旁白驱动，没有任意时间点剪辑）。
- **旁白片段**：字幕语速 warning 仍是硬约束（>5.5 中文字/秒 / >4.5 英文词/秒要改文案或给时长）；卡点只调**步间停顿/开场留白**，别压缩可读时间。
- **音效落点**：用 `pi-web vs beat sfx/x.wav --fx --frame <n>` 的 `place_s` 决定音效素材前面裁掉多少（可在资产页处理素材）或选更合适的帧。
- **`--bpm/--zero`**：二次迭代时固定上次确认的结果，保证不同版本时间对齐一致。
- 与 `pi-web vs verify` / `pi-web vs pace` 配合：卡点改动后仍用默认 compose 验收（`report.md` 两段 + warnings）。
