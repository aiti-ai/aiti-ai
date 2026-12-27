# scene.json schema（v2）

> 本文是 `video-authoring` skill 的参考文档，按需 read；入口与工作流见 [../SKILL.md](../SKILL.md)。

```jsonc
{
  "name": "my-demo",
  "baseLanguage": "zh-CN",                 // 基础旁白语言
  "language": "en-US",                     // 本次录制语言（可切换）
  "target": {
    "url": "https://example.com/",
    "viewport": { "width": 1280, "height": 720, "deviceScaleFactor": 1 },
    "storageState": "auth/site.json",          // 可选：相对工程根的登录态
    "locale": "en-US",                          // 强烈建议固定（headed 与 headless 默认语言可能不同）
    "isMobile": false, "hasTouch": false,       // 移动端演示（配合窄 viewport）
    "browser": "chromium",                      // 仅 chromium
    "display": "host",                          // host（默认）| vnc = aiti-ui-env 虚拟桌面（强制 headed）
    "headless": true
  },
  "capture": { "mode": "jpeg-stitch", "fps": 30, "quality": 82, "followPopup": false },
  // jpeg-stitch = CDP 逐帧（默认，画面清晰、无片头白帧）；video = recordVideo 兜底
  // 拼接时自动丢弃近黑帧（导航/刷新闪黑），由上一帧持住；无需配置
  "pacing": { "preStepMs": 250, "settleMs": 300, "minStepMs": 1600, "holdScale": 1.12, "postStepMs": 400, "typingDelayMs": 40 },
  // 新工程默认自然节奏；无旁白步骤至少 1.6s 在屏。新建 UI 可选 自然/舒缓/紧凑
  // 多语：narration 为 baseLanguage 原文；narrationI18n 写 { "en-US": "..." } 翻译。
  // 切换 language 后录制该语言版本；缺失翻译会回退原文并 warning。
  // deviceScaleFactor=2 会录 2x 超采样帧，但 CDP 吞吐降到 ~13fps（只在静态/慢速镜头用）
  "cursor": { "mode": "continuous", "color": "#3b82f6", "radius": 20, "pulse": true, "clickRipple": true, "opacity": 0.5 },
  // mode: continuous=跟随光环（默认）| click=只在点击处闪定位圈；false = 关闭
  "overlays": { "theme": "auto", "autoBackground": true, "defaultPlacement": "bottom-center" },
  // theme: auto 自动按落点背景亮度选深/浅卡片；defaultPlacement 为全局默认落点
  "tts": {
    "voice": "zh-CN-XiaoxiaoNeural", "model": "hojo-40m", "rate": "+0%", "pitch": "+0Hz",
    "engine": "edge",                          // edge | openai | elevenlabs | gemini | sarvam | kokoro
    "baseUrl": "http://127.0.0.1:8768/v1",     // openai/兼容服务地址；vendor 引擎可覆盖默认端点
    "model": "qwen3-tts", "apiKeyEnv": "OPENAI_API_KEY", "voices": ["alloy"],
    "lang": "zh-CN"                            // sarvam 等需要语言提示的引擎
  },
  "pronounce": {
    // 多音字消歧（只改 TTS 输入；字幕/SRT/timeline 保持原文）。
    // 默认表已内置（@aiti-ai/tts-polyphone：一行代码→读「一航」、中标→读「众标」、第N行→读「N航」等），
    // 无需逐条重写常见词；pronounce.rules 只写默认表没覆盖的专有名词/领域词。
    "useDefaults": true,
    "rules": [
      { "from": "杉山系统", "to": "山山系统", "note": "shan1 shan1" },                     // literal：整词替换
      { "from": "杉山(?!银行)", "to": "山山", "regex": true, "note": "shan1；排除银行分支名" } // regex：语境锚定
    ]
  },
  // 步级（单步覆盖，追加在工程规则之后）：
  // "steps[i].pronounce": { "rules": [ { "from": "把行字念错", "to": "把航字念错" } ] }
  "subtitle": { "mode": "post", "style": "bottom-bar", "lang": "zh-CN", "fontName": "Noto Sans CJK SC", "fontSize": 22, "stripTrailingPeriod": false },
  // mode: post（默认，合成时烧入画面）| overlay（桌面字幕窗录制入画）| off（不烧入画面；仍输出 SRT/VTT，可配合 embedSubtitles 内嵌软轨）
  // style: bottom-bar（默认）| bottom-box | top-bar | minimal；stripTrailingPeriod: 字幕末尾句号不显示（只改字幕，不改语音）
  "output": {
    "format": "mp4", "crf": 21, "preset": "medium", "gpu": true,
    "frame": { "padding": 40, "borderRadius": 14, "shadow": 0.4,
               "background": { "type": "auto" } },            // auto | solid | gradient（+value）
    "transition": { "type": "fade-through-black", "durationMs": 800 },
    // fade-through-black | dissolve | wipe-left | wipe-right
    // + ffmpeg 原生 shader-lite：flash-white（闪白）| chromatic（色散）| glitch（故障）
    "speedRamp": { "gapSpeed": 2, "minGapMs": 500 },           // 压缩步骤间空隙（视频+音频同步）
    "motionBlur": true,                                        // 运镜窗口内的动态模糊（tblend）
    "audio": { "loudnorm": true, "music": "assets/bgm.mp3", "musicVolume": 0.15,
               "duck": { "db": 8, "attackMs": 120, "releaseMs": 260 },
               "musicCredit": "Track — Artist (CC BY 4.0)", "musicTerms": "https://…" },
    // audio: loudnorm 默认 true（两遍线性 EBU R128: I=-16 LUFS / TP=-1.5 dBTP，48 kHz AAC）；
    // duck: true | {db 1..30, attackMs 5..2000, releaseMs 5..5000} —— 在每段旁白区间自动压低配乐（默认关），
    // 起点前 attackMs 渐入、结束点后 releaseMs 渐出；旁白/配乐均需存在，无旁白时忽略
    // musicCredit / musicTerms: 可选（各 ≤512 字符），写进 report.md 的 ## Credits 段（配乐署名/授权）
    "formats": ["9:16", "1:1", "gif"],                          // 附加成片（竖屏/方形为模糊填充，GIF 无字幕）
    "chapters": true,                                           // mp4 章节 + final.vtt + report.md
    "embedSubtitles": true,                                     // 软字幕轨内嵌（mov_text CC，默认开；textI18n 各语言一条可切换轨；配 subtitle.mode:"off" 可只留软轨不烧画面）
    "metadata": { "title": "", "artist": "" },                   // MP4 元数据 atoms（仅显式配置才写；description/comment/copyright 同）
    "sharpen": { "strength": 0.5 }                              // CAS 锐化（文字更利）
  },
  "vars": { "appName": "" },
  "setup": { /* 环境准备：见 desktop.md */ },
  "steps": [ /* 动作原语见 actions.md */ ],
  "onError": "abort",                 // abort | skip | ai-fix
  "heal": { "maxFixes": 3, "resumeMode": "restart" },
  "checks": { "defaults": true, "require": "error", "aiFix": true,
              "pauseCapture": "auto", "maxWaitMs": 30000, "onFail": "abort",
              "idle": { "quietMs": 400, "busySelectors": ["[aria-busy=true]"], "network": false } }
}
```

变量模板：url/selector/text/fn（以及 guard/expect 的断言字段、overlay 文案与 props）里可写 `{{target.url}}`、`{{vars.appName}}`；
`when` 支持 `"vars.x"` / `"!vars.x"`，也支持嵌套路径（如 `"vars.result.win"`、`"!vars.expectFailed.chat"`）。

## 每步通用可选字段

- `narration`：基础语言旁白（edge-tts 朗读 + 烧字幕；建议 ≤ 2 句 / 40 字）
- `narrationI18n` / `promptI18n` / `detailI18n`：按 BCP-47 的翻译；缺翻译回退基础语言，job 会 warning
- `pace`: `{ "preMs": 300, "postMs": 600 }`（步前/步后额外停留；步总时长会自动补齐到语音长度）
- `when`：条件执行；`shot: false`：该步不自动截图；`id`：步骤标识
- `frame`：iframe 选择器；该步的 click/type/press/scroll/waitFor/highlight/evaluate/goto 与 `guard`/`expect` 都在该 frame 内执行（`script` 的 `ctx.frame` 也指向它）
- `guard`：动作前的断言数组（未就绪不执行）；`expect`：动作后的断言数组（未达效果不结束）。两者共用：text/selector/gone/count/attribute/title/url/fn/idle/script/status（桌面：window/script/status；`window` 支持 `title` 和/或 `class`）；每项可带 `timeoutMs`、`intervalMs`、`onFail`、`retry`、`vars`。默认全局强制（不写 `checks` 也会给变更类动作加隐式闸门）
- `checks`：仅该步的例外声明，`"off"` 关闭隐式闸门与 require 检查（显式 guard/expect 仍执行）；整轮例外见运行选项「跳过校验」/ `--no-checks`
- `verify` 动作与 `setup.verify` 的 `asserts` 条目也接受原生 CheckItem（`native: true`，或 kind 不在 verify 词汇中时自动识别）
- `followPopup`：仅 click 步；点击打开新窗口时自动跟过去（默认取 scene.capture.followPopup）
- `playbackSpeed`：0.25–4（该步视频/音频变速；0.5 = 慢镜头，2 = 快放）
- `overlay`：演示覆盖层（见 [presentation.md](./presentation.md)）
- `fx`：DOM 特效数组（见 [presentation.md](./presentation.md)）
- `annotate`：多点打标层（见 [presentation.md](./presentation.md)）
- `camera`：`{ "selector": "#panel", "scale": 1.35, "durationMs": 900, "holdMs": 1500 }`
  ——后期 ffmpeg zoompan 运镜（overlay-safe、帧精确；不影响页面本身）

## surface: "film"（帧寻址代码动画场景）

无真实网页可录的整画面动效（宣传片/片头/文字动效/数据动画）用 `surface: "film"`：

```jsonc
{
  "name": "launch-clip",
  "surface": "film",
  "target": { "viewport": { "width": 1920, "height": 1080 } },   // 输出尺寸，默认 1280×720
  "film": {
    "src": "film/index.html",                 // 工程内相对 HTML；不能 / 开头或含 ..
    "durationMs": 12000,                       // 100..3600000
    "fps": 60,                                 // 5..60，默认 30（即成片帧率）
    "seek": "__seek",                          // 可选：全局函数路径，默认 window.__seek
    "seekTimeoutMs": 15000,                    // 可选：加载后等 seek 函数的超时（500..120000，默认 15000）
    "background": "#0b0f17",                   // 可选：html/body 背景色，默认 #000000
    "cues": [                                  // 旁白/字幕时间点（按 at 升序，最多 200）
      { "at": 500, "text": "One place to edit every clip." },
      { "at": 5200, "text": "Cut to the beat.", "ms": 2600, "voice": "en-US-AvaMultilingualNeural" }
    ]
  },
  "steps": [],                                 // film 场景必须为空数组（旁白用 film.cues）
  "tts": { "engine": "edge" },
  "subtitle": { "style": "bottom-bar" },
  "output": { "crf": 18, "formats": ["9:16"],
              "audio": { "loudnorm": true, "music": "assets/bgm.mp3", "duck": true } }
}
```

- HTML 需暴露 `window.__seek(tSeconds, frameIndex)`（可为 async），拿到 runner 预先注入的
  `window.__FILM_META = { width, height, fps, durationMs, totalFrames }`；画面必须是 `t/frame` 的纯函数
  （禁 `Math.random` / `Date.now` / CSS 动画自走）。
- 项目目录由本地临时 HTTP 服务提供（ES module / fetch / 字体 / 图片 / WebGL 均可相对引用）；渲染逐帧截图 PNG 序列再编码 raw.mp4。
- `film.cues` 的 `at`（ms 起点）/`text`（旁白+字幕）/`ms?`（最短停留）/`voice?`；时长 = `max(ms, 旁白TTS时长)` 并截断在 `durationMs`；目前为单语言（不走 `narrationI18n` 多语保持同轨）。
- 可用：TTS、字幕烧录/软轨、配乐/duck/loudnorm、formats、chapters、metadata、transition、verify/pace、重组成片（pi-web vs compose）。
- 不支持：`steps` 非空、`setup`、`capture`（忽略）、`live` 模式、`ai-decide`/`ai-fix`/`media`/`include` 步骤、overlay/fx/annotate 注入。
- 详细契约、示例与技巧见 [film-scenes.md](./film-scenes.md)。
