# film 场景（`surface: "film"`）：帧寻址的代码动画

> 本文是 `video-authoring` skill 的参考文档，按需 read；入口与工作流见 [../SKILL.md](../SKILL.md)。
> 适合**没有真实网页可录**的整画面动效：宣传片、片头、文字动效、数据动画、信息图、logo 收尾等。
> code-first 出片的完整流程纪律（SPEC → frame(t) → 看帧闭环 → 验收）见 [code2video.md](./code2video.md)。
> 普通产品操作演示仍用默认浏览器 surface（Playwright 回放 + 逐帧捕获）；film 是可选的第二种场景类型，
> 复用同一套 compose 管线（TTS 旁白/字幕/配乐/duck/响度/多格式/章节/verify/pace）。

## 工作原理

```
scene.json (surface=film, film.src=durationMs/fps/cues)
  → film-runner: 本地 HTTP 起项目目录 → headless Chromium 打开 film.src
  → 逐帧: 调 window.__seek(t, frame) → 2×rAF → 截图 PNG
  → ffmpeg: PNG 序列 → raw.mp4 (H.264 CRF16, BT.709, yuv420p, fps=film.fps)
  → 常规 compose: film.cues 的 TTS 旁白 + 字幕 + 配乐/duck/loudnorm + 格式 + 章节
  → verify.json / pace.json / delta.csv 照常产出
```

- 每一帧都是 `t = frame / fps` 的**纯函数渲染**（可寻址）：想看第 270 帧，直接 `__seek(270/fps, 270)` 复现；
  改一个参数重录即可全片更新，不需要手工重剪。
- 全程确定性：不依赖实时计时、掉帧、录屏吞吐；多慢的动画都能稳定 60fps 输出。
- 时长=帧数/fps（`totalFrames = round(durationMs/1000*fps)`）；`film.fps` 就是成片帧率。

## 最小示例

`scene.json`：

```jsonc
{
  "name": "launch-clip",
  "surface": "film",
  "language": "en-US",
  "target": { "viewport": { "width": 1920, "height": 1080 } },
  "film": {
    "src": "film/index.html",     // 工程内相对路径（.html/.htm，不能含 .. 或绝对路径）
    "durationMs": 12000,          // 100..3600000（ms）
    "fps": 60,                    // 5..60，默认 30
    "seek": "__seek",             // 可选：全局函数路径（默认 window.__seek；支持 app.render 这类点路径）
    "seekTimeoutMs": 15000,      // 可选：页面加载后等 seek 函数的超时（500..120000，默认 15000）
    "background": "#0b0f17",      // 可选：注入到 html/body 的背景色（默认 #000000）
    "cues": [                     // 可选：旁白/字幕时间点（按 at 升序，最多 200 条）
      { "at": 500,  "text": "One place to edit every clip." },
      { "at": 5200, "text": "Cut to the beat — in one pass.", "ms": 2600, "voice": "en-US-AndrewMultilingualNeural" }
    ]
  },
  "steps": [],                    // film 场景必须为空数组（旁白用 film.cues，不用 steps）
  "tts": { "engine": "edge", "voice": "en-US-AvaMultilingualNeural" },
  "subtitle": { "style": "bottom-bar" },
  "output": {
    "crf": 18, "preset": "medium",
    "formats": ["9:16"],
    "audio": { "loudnorm": true, "music": "assets/bgm.mp3", "musicVolume": 0.15, "duck": true }
  }
}
```

`film/index.html`（Canvas 2D 最小骨架）：

```html
<!doctype html>
<meta charset="utf-8">
<style>html,body{margin:0;height:100%} canvas{display:block}</style>
<canvas id="c"></canvas>
<script>
  const { width, height } = window.__FILM_META;   // runner 注入：{width,height,fps,durationMs,totalFrames}
  const c = document.getElementById("c");
  c.width = width; c.height = height;
  const g = c.getContext("2d");
  const ease = (x) => Math.max(0, Math.min(1, x)) ** 2 * (3 - 2 * Math.max(0, Math.min(1, x)));
  window.__seek = (t, frame) => {                 // t 秒；frame 帧号；可返回 Promise
    g.fillStyle = "#0b0f17"; g.fillRect(0, 0, width, height);
    const p = ease((t - 0.3) / 0.8);
    g.globalAlpha = p;
    g.fillStyle = "#e8edf5";
    g.font = `600 ${Math.round(height * 0.09)}px system-ui, sans-serif`;
    g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText("One place to edit every clip.", width / 2, height / 2 - (1 - p) * 24);
  };
</script>
```

命令行（与普通场景完全一样）：

```bash
pi-web vs check  ./film-demo        # dry run：打开 film.html、确认 __seek 存在并调一次 t=0（不出片）
pi-web vs still  ./film-demo --at 0.5,2,4.5,6.5,8.5,9.5   # 单帧预检：只渲这些时刻的 PNG + sheet.jpg（不编码）
pi-web vs record ./film-demo        # 逐帧渲染 → compose → final.mp4
pi-web vs verify ./film-demo --run latest --web   # 导出后规格核验
pi-web vs pace   ./film-demo --run latest         # 节奏体检
```

## 单帧预检（`pi-web vs still`）

迭代期看画面不用整段渲染：`pi-web vs still` 只打开页面、对指定时刻调 `__seek(t)`、等 2×rAF 后截图 PNG，并拼一张 `sheet.jpg`。

```bash
pi-web vs still ./demo                          # 缺省 6 张等距关键帧（--count N 改数量，1..24）
pi-web vs still ./demo --at 0.5,2,4.5,6.5       # 指定秒（也接受 0:02 这种 mm:ss，逗号分隔；超出时长钳到最后一帧）
pi-web vs still ./demo --size 640x360           # 半分辨率快看（页面按 __FILM_META 自适应尺寸）
pi-web vs still ./demo --out /tmp/look          # 输出目录（缺省：系统临时目录 aiti-video-stills/<name>-<hash>/）
pi-web vs still ./demo --no-sheet --json        # 不拼联系表 / 输出 JSON
```

- 产物：`still-01.png` …、`sheet.jpg`（≥2 张时用 ffmpeg 拼版，3 列 × N 行，一次读一张图）、`stills.json`（含 at/frame/file 清单）。
- 每次运行会清理输出目录里旧的 `still-NN.png` / `sheet.jpg`；只支持 `surface: "film"`（浏览器场景用 `pi-web vs check`/`pi-web vs record` + `pi-web vs frame`）。
- 典型用法：先 `--at` 抽 6–8 张关键帧读 `sheet.jpg` → 修 → 同命令复核；动作/转场前后按 0.1–0.2s 间隔抽帧看跳变。
- console/pageerror 会以 `[warn]` 打印；`pi-web vs still` 需要 ffmpeg 才能拼 `sheet.jpg`（无 ffmpeg 时仍输出单帧）。

## 页面契约（film.html / 模块）

- **必须暴露 seek 函数**：默认 `window.__seek(t, frame)`，`t` 是秒（0 .. durationMs/1000），`frame` 是整数帧号；
  可同步也可返回 Promise（runner 会 await）。`film.seek` 可改成其它全局路径（如 `app.render`，点路径）。
  页面加载（load）后最多等 `film.seekTimeoutMs`（默认 15000ms）直到该函数出现，否则报错退出；也可用
  `pi-web vs check ./film-demo` 先确认页面能加载、seek 能调用。
- **`window.__FILM_META`**：页面脚本执行前注入，含 `{ width, height, fps, durationMs, totalFrames }`，用它设定 canvas 尺寸/排版比例。
- **确定性**：画面必须是 `t/frame` 的纯函数。禁止 `Math.random()`、`Date.now()`、`performance.now()` 计时、
  `setTimeout` 动画、CSS animation/transition 自走（要动效就自己按 t 算位置）；不要依赖上一帧遗留状态。
- **资源加载**：runner 用临时本地 HTTP 服务（`http://127.0.0.1:<随机端口>/`）提供**整个工程目录**（只读、无目录穿越），
  所以 `<script type="module">`、`fetch()`、字体/图片/WebGL 贴图、相对路径 `assets/...` 都能用。离线优先，别依赖外网 CDN。
  `window.__seek` 存在前会等待页面 load + `document.fonts.ready`；若需加载自己的数据，请在模块顶层
  `await` 完成后于 `window.__seek` 里直接用（或让 `__seek` 返回一个 await 资产的 Promise）。
- **画面铺满 viewport**：输出尺寸 = `target.viewport`（默认 1280×720；200..3840 × 200..2160）；
  建议显式设 `{ "width": 1920, "height": 1080 }`。`deviceScaleFactor` 会被忽略（固定 1x，1 CSS px = 1 输出 px）；
  字体/图形按目标分辨率直接画，放大/截屏不缩放。runner 注入基础样式：
  `html,body{margin:0;padding:0;width:100%;height:100%;overflow:hidden;background:<film.background>}`。
- **控制台错误**：`pageerror` / `console.error` 最多 5 条会进 job warnings（便于排查）；`pi-web vs check` 只做加载 + seek(0)。
- 渲染顺序：调用 `seek(t, i)` → 等两个 `requestAnimationFrame` → 截图 PNG（viewport）。每帧一份 PNG 存
  `runs/<run>/film-frames/`，编码完自动删除。

## 旁白与字幕（`film.cues`）

每条 cue：`{ at, text, ms?, voice? }`

- `at`（必填）：字幕/旁白起点（ms，0..durationMs，按升序）；`text`（必填）：旁白文本（同时作为字幕）；
  `ms`（可选）：该 cue 的最短停留（ms），实际时长为 `max(ms, 旁白TTS时长)`，并截断到 `durationMs`；
  `voice`（可选）：该条单独指定 TTS 音色（否则用 `scene.tts.voice`）。
- TTS 在录制前逐条合成（命中缓存）：`narration-00.mp3`、`narration-01.mp3` …（下标=cue 顺序）；
  字幕（烧录 + 软字幕轨 + SRT/VTT）、章节、多语言切换都走现有 compose 能力；语速 warning 照常（中文 >5.5 字/秒 / 英文 >4.5 词/秒）。
- cue 之间没有旁白的时间就是纯音乐/画面时间；`pace` 会指出低活动窗口，`pi-web vs beat` 可给配乐拍点对齐参考。
- 目前 `film.cues` 是**单语言**：不支持 `narrationI18n` 多语同轨（多用 `output.subtitle` / `language` 单一语言即可）。

## WebGL / Three.js 与视频素材

- runner 的本地服按需提供整个工程目录，模块脚本/WebGL 均可用；坐标/字体照旧按 `__FILM_META` 画满 viewport。
- **WebGL2 可用，WebGPU 不可用**：headless Chromium 走 ANGLE Vulkan + SwiftShader（CPU 软渲染，无 GPU 依赖）。
  实测 three@0.170：1280×720 简单场景 ~150 ms/帧、1920×1080 ~210 ms/帧（含 seek + 2×rAF + PNG 截图）；
  10 s@30fps（300 帧）720p 整条 record+compose ~54 s。重阴影/多光源/高 instance 会明显变慢，先 `pi-web vs still` 量体量。
- Three.js 要点：`preserveDrawingBuffer: true`（截图需要）、`setPixelRatio(1)`、尺寸取 `__FILM_META`、
  在 `__seek` 里更新世界与相机后 `renderer.render(scene, camera)`；全屏后处理平面设 `frustumCulled = false`。
  three 的 ESM 放工程内（如 `film/vendor/three.module.min.js`，离线优先；见 `demos/threejs-film/`）。
- **模型/素材**：本地服 MIME 已支持 `.glb` / `.gltf`（`GLTFLoader` 可直接加载）、`.wasm`、字体/图片。
- **视频片段**：不要在录制时用 `<video>` seek（异步、慢、可能空白）——先用 ffmpeg 按成片 fps 抽帧序列
  （如 `-vf fps=30,scale=1280:720 -q:v 3`）到 `assets/`，在 `__seek` 里按 `Math.floor((t - start) * fps)` 取样。
- 完整 code-first 流程（SPEC、纯函数约束、冷读/联系表、验收）：[code2video.md](./code2video.md)；
  十秒完整示例：`demos/threejs-film/`（`film/index.html` + `SPEC.md` + `VERIFY.md`）。

## 可用 / 不可用的功能

**可用（与普通场景一致）**：TTS（全部引擎/音色/多音字全局规则）、`subtitle` 样式与烧字幕/软轨、`output.audio`
（`music` / `musicVolume` / `duck` / `loudnorm` / `musicCredit` / `musicTerms`）、`output.formats`（9:16 / 1:1 / GIF）、
`chapters`、`metadata`、`crf/preset/gpu`、`speedRamp`、`transition`（按旁白 cue 边界）、`verify`/`pace` 验收。
`pi-web vs compose` 重合成（改字幕样式/音量/配乐/格式而不重渲染画面）。

**不支持/被忽略**：
- `steps` 必须为 `[]`（旁白请用 `film.cues`；`steps` 上的 overlay/fx/annotate/camera/guard/expect 等不适用）。
- `scene.setup`（环境准备）不支持；`capture` 被忽略（帧率由 `film.fps` 决定）；`live` 模式不支持（仅 record/check）。
- 不走 `ai-decide`/`ai-fix`/`include`/`media` 步骤；画面里要用的素材请直接放进工程并由 film.html 引用。
- `redact` / 光标 / overlay 注入不适用（film 自己画）；面板步骤编辑区对 film 场景为空，建议用 JSON/编辑器/CLI 编写。

## 实用技巧

- **先只做 3–5 秒**：`durationMs: 4000` 试渲，检查字号/节奏/颜色；确认后再加长。
- **单帧对比**：用 `pi-web vs still ./demo --at 2.5` 直接看改动的时刻（不必整段重新 record 再 `frame`）；
  只改一个参数（配色/字号/曲线）时同命令重跑对比复现。
- **动效设计参考**：[motion-graphics.md](./motion-graphics.md)（开场 2 秒、节奏、8 种特效时序、文字规则）。
- **配乐卡点**：先用 [beat-sync.md](./beat-sync.md) 的 `pi-web vs beat assets/bgm.mp3 --json` 拿拍点帧表，再在 `__seek(t)`
  里把关键转场/重音绑定到拍点时间。
- **性能**：逐帧截图约每帧 50–150 ms（普通页面/canvas 1080p），纯 Three.js 软渲染约 150–210 ms/帧（720p–1080p）；
  60fps × 12s = 720 帧约 1–2 分钟；先用低 fps/短时长或 `pi-web vs still` 验证。
- **渲染中间文件**：`film-frames/` 编码后自动删除；`raw.mp4` 是逐帧 H.264（BT.709），`final.mp4` 由 compose 产出。
