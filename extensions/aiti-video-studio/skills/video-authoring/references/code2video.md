# Code2Video：用代码出片（film 场景的 code-first 工作流）

> 适用：**没有现成网页可录**的代码动画/3D 画面——片头、讲解图、数据动画、程序化 3D、风格化画面。
> 本文负责「怎么做对（流程纪律）」，[film-scenes.md](./film-scenes.md) 负责「怎么接管线（`scene.film` / runner / compose）」。
> 方法来源：公开的 Nano Code2Video（NVlabs/nanolize，Apache-2.0）与 SenseNova 6.8 Code2Video
> `code-video` skill；本文按本扩展的 film surface、`pi-web vs still` 与 compose 管线重写。
> 成品模板：`demos/threejs-film/`（10 s Three.js 片，含 `SPEC.md` / `VERIFY.md` / 实测数据）。

## 0. 四条铁律（这类工作的真实失败模式）

1. **交付物是能播的成片**：代码、静帧、计划都只是中间产物——`final.mp4` 通过验收前不算完。
2. **画面是 `t` 的纯函数**：同一 `t` 永远同一帧；任何墙上时钟/自走动画/未播种随机都会让代码失效。
3. **必须看真实像素**：先看静帧（`pi-web vs still`），成片后再读 `verify` 联系表；代码"应该画出来"不算证据。
4. **成片必须对得上需求**：先写 `SPEC.md`，成片后逐条写 `VERIFY.md`（PASS/FAIL + 像素证据）。

## 1. 先写 `SPEC.md`（工程根目录，动代码前）

- **格式**：W×H、fps、时长、帧数 `= round(durationSec × fps)`、是否循环、音频（旁白/配乐/无）。
- **逐字文案**：所有要出现在屏幕上的字符串逐字写死；画面**不得出现** SPEC 之外的事实、数字、价格。
- **事实与数字**：画面必须展示/遵守的每个值，注明来源；素材文件及其用法（原样使用、不改色不变形）。
- **must-haves**：需求里每条硬约束一行（如「相机逆时针环绕约 90°」「不穿模」），验收时逐条对。
- **时间盒**：单个子问题（调一个效果/找一个常量）约 30 分钟没进展就换做法——简化效果或改设计。

## 2. 先跑通一条"丑但完整"的片

- 用 film 场景：`surface: "film"` + `film.src` HTML + `film.cues` 旁白（模板见 [film-scenes.md](./film-scenes.md)）。
- **先做 3–5 秒 + 低 fps 验证**（或 `pi-web vs still` 看关键帧），确认字号/配色/构图后再拉长到目标时长。
- 先渲一条全长的粗糙版（真实时序），再逐段打磨；不要憋大招最后才第一次渲染。
- **不要另起框架**：Remotion / Manim / Blender / UE 都不是本管线的默认栈（重 3D 需 GPU/桌面软件）；
  本扩展的逐帧截图 + compose 已覆盖 2D/3D/字幕/配乐/卡点/多格式/验收。只有现有管线真做不到的特定效果才考虑外部工具，并把产物当素材接回来。

## 3. `frame(t)` 纯函数（核心约束）

- 入口 `window.__seek(t, frame)`（可 async；`film.seek` 可换函数路径，如 `app.render`）。
- **禁止**：`Date.now()`、`performance.now()` 计时、自走的 `requestAnimationFrame` 状态推进、CSS `animation`/`transition`、`setTimeout` 动画、未播种 `Math.random()`、依赖上一帧遗留状态。
- **随机**：播种一次（如 mulberry32），后续只按索引取；**模拟**（物理/粒子/元胞/群集）先按固定步长+种子算好存表，`__seek` 里按 `t` 插值取样，绝不在 `__seek` 里累积积分。
- **动效**（缓动/弹簧/多段目标）都写成 `t` 的闭式函数；GSAP 用 paused timeline 的 `seek(t)`，CSS 动画固定 `animation-play-state: paused` 并算 `t`。
- 尺寸/时长一律取 runner 注入的 `window.__FILM_META`（`{ width, height, fps, durationMs, totalFrames }`），别写死分辨率。
- **循环片**：所有周期量周期整除总时长（旋转/摆动/噪声偏移/相机路径都对齐），帧 `N` ≡ 帧 `0`，渲 `0…N-1`，并对比首尾帧确认是连续状态而非重复帧。

## 4. 技术栈选择（都在 `film/index.html` 内）

| 内容 | 默认做法 |
|---|---|
| 2D 图示、公式、粒子、像素/手绘风 | Canvas 2D |
| 矢量图形、UI、动态字体、logo | SVG / HTML+CSS（按 `t` 设样式，不用 transition） |
| 3D 场景、产品、相机运动 | Three.js（`WebGLRenderer`；本地 ESM，如 `demos/threejs-film/film/vendor/three.module.min.js`） |
| 着色器、极光、场、后处理 | WebGL / GLSL fragment shader |
| 复杂真实光照/离线重渲染 | 默认不用 Blender/UE；若用，输出 PNG/视频后再当素材接回（`media kind:"video"` 或预抽帧） |

**WebGL 实测（2026-12-26，本机 48，headless Chromium）**

- 渲染走 SwiftShader（ANGLE Vulkan 1.3，CPU），**WebGL2 可用，WebGPU 不可用**（`navigator.gpu` 为空）→
  Three.js 用 `WebGLRenderer`；TSL / WebGPU 路线不要用。
- 每帧耗时（含 seek + 2×rAF + PNG 截图）：720p 简单场景 ~150 ms/帧，1080p ~210 ms/帧；
  10 s@30fps（300 帧）约 45–65 s 出片（加 compose 约 1 分钟）。先用 `pi-web vs still` 量体量，重阴影/多光源/高 instance 要减面或关阴影。
- Three.js 写法：`new THREE.WebGLRenderer({ canvas, antialias: true, preserveDrawingBuffer: true })`；
  `setPixelRatio(1)`、`setSize(W, H, false)`、`outputColorSpace = SRGBColorSpace`、`toneMapping = ACESFilmicToneMapping`；
  在 `__seek` 里更新世界/相机后 `renderer.render()`；全屏后处理平面设 `frustumCulled = false`。
- film-runner 本地服已支持 `.glb` / `.gltf` MIME（`GLTFLoader` 可直接加载模型）、`.wasm`、字体；离线优先，不依赖外网 CDN。

**视频/图片素材**

- **不要在录制时用 `<video>` 的 currentTime 取帧**（headless 下异步、慢且可能空白）。
  先用 ffmpeg 把要用到的片段按成片 fps 抽成帧序列（`-vf fps=30,scale=1280:720 -q:v 3`），`__seek` 里按 `floor((t-start)*fps)` 取帧、钳制窗口。
- 图片/字体：模块顶层 `await` 加载完成后再暴露 `__seek`（runner 会等 `__seek` 出现 + `document.fonts.ready`）；检查每个字形都有渲染，中文别出现方框。

## 5. 看帧闭环（最重要的纪律）

**像素是唯一证据。** 看每张静帧先做**冷读**（假装不知道代码：主体是什么、能否一眼叫出名字、多大、最亮/最抢眼的是什么、能读到哪些字），再对照 SPEC。文字/主体用测量，不靠估。

- **关键帧数量级**：主体在关键帧占画面高度 ≥ 1/3；1080p 最小文字约 28 px（720p ≈ 19 px），别为了塞下而缩字；
  文字停留参考：英文 `letters / 15 + 1.5 s`，中文 `chars / 4.5 + 1.5 s`，标题卡至少 2 s。
- **先看静帧**：
  ```bash
  pi-web vs still ./proj --at 0.5,2,4.5,6.5,8.5,9.5   # 6 张关键帧 + sheet.jpg（拼版，一次读完）
  ```
  缺省 `--count 6` 等距取点；`--size 640x360` 半分辨率快速看；产物在 `still-NN.png` + `sheet.jpg` + `stills.json`
  （缺省落系统临时目录 `aiti-video-stills/<name>-<hash>/`，`--out DIR` 可指定）。
- **动作条**：快动作/揭示/碰撞/形变每 0.1–0.2 s 抽一帧（`pi-web vs still ./proj --at 2.0,2.1,2.2,2.3`）——静帧会藏住瞬移、跳变、穿模、滑动。
- **至少两轮**「看 → 修 → 再看」：先冷读再改；改完复用同一组关键帧复核，直到过。
- **成片后**：`pi-web vs verify` 的 `overview.png` 联系表从头读到尾（构图、可读性、连续性、空帧/坏帧、段间是否雷同），
  并**完整看片至少两遍**；`pi-web vs pace` 的低活动窗口对照旁白判断是"留白"还是"无效等待"。
- 排版/节奏/导演判断见 [motion-graphics.md](./motion-graphics.md)（开场 2 秒、节奏、8 种特效时序、文字规则）。

## 6. 声音与配乐

- **旁白**写 `film.cues`（`at` 毫秒、`text`、可选 `ms`/`voice`），TTS 引擎/音色/多音字走 scene 级 `tts` 与 `pronounce`（见 [schema.md](./schema.md) / [authoring.md](./authoring.md)）。
- **配乐**：`output.audio.music` + `musicVolume` + `duck` + `loudnorm`（默认两遍线性到 −16 LUFS）；卡点先用
  `pi-web vs beat assets/bgm.mp3` 拿 BPM/拍点帧表（[beat-sync.md](./beat-sync.md)），再把转场/重音对齐拍点。
- **语速**：`report.md` 的字幕语速 warning（中文 >5.5 字/秒 / 英文 >4.5 词/秒）要改文案或给足停留。
- **旁白只讲产品/结果**，不写打码、预置、模拟、剪掉等幕后处理。
- 纯画面片（无旁白/配乐）：SPEC 写明 silent；compose 会输出静音 AAC 轨并 warning，`pi-web vs verify --web` 需加 `--silent`（compose 内部 verify 不报错）。

## 7. 渲染与验收

```bash
pi-web vs still  ./proj --at 0.5,2,4.5,6.5,8.5,9.5      # ① 关键帧（不编码）→ 看 sheet.jpg / 单帧
pi-web vs check  ./proj                                  # ② 加载页面 + seek(0)，报 console/page error
pi-web vs record ./proj                                  # ③ 全片逐帧 → raw.mp4 → TTS/compose → final.mp4
pi-web vs verify ./proj --run latest --web [--silent]    # ④ 母版规格 + overview.png 联系表
pi-web vs pace   ./proj --run latest                     # ⑤ 节奏体检
```

- 迭代期只用 `pi-web vs still`/`pi-web vs check`；`pi-web vs record` 留给成片与复核（300 帧量级 ~1 分钟，别在循环里反复全量录）。
- 渲染/长任务是阻塞等待（不要加轮询）；先冒烟一个小样例确认输出在变。
- **`VERIFY.md`**：按 `SPEC.md` 每条 must-have 逐条写 PASS/FAIL + 证据——时间点、静帧里实际看到的内容、量到的大小；
  不写"已检查"。没在像素上看到就标 FAIL 并修，或列为已知缺口。
- `report.md` 的 warnings 与 `Export verification` 的 issues 必须处理；`pi-web vs verify` 的 exit code 可直接做门禁。

## 8. 常见失败与修复

| 症状 | 原因 | 修复 |
|---|---|---|
| 视频播太快/抖动 | 画面依赖墙钟或 rAF 推进状态 | 全部从 `t` 算 |
| 首帧空白/字体错 | 图片/字体没加载完就截 | 顶层 await 字体/图片解码后再暴露 `__seek` |
| 粒子/纹理闪烁 | 每帧重抽随机 | 播一次种，存表，按 `t` 取样 |
| 主体太小/被挤到边 | 没在成片尺寸看静帧 | `pi-web vs still` 复核关键帧；主体 ≥1/3 画面高 |
| 主体认不出（锦鲤像树叶） | 只按意图想当然 | 冷读后再对需求；先定轮廓再抠细节 |
| 主效果不突出 | 背景细节抢戏 | 主体对比最高，压暗其余 |
| 文字重叠/出画 | 靠估位置 | 用真实字体量文本框，留 5% 安全边 |
| 时长/帧数差几帧 | 取整或动画计时不一致 | 帧数 = `round(dur × fps)`；用 `pi-web vs verify` 核对 |
| 出现未授权的宣称/数字 | 凭记忆写文案 | 只放 `SPEC.md` 里的逐字字符串 |
| 渲染中间帧没出现 | 状态未赋值/逻辑空转 | 冒烟测试断言状态变化和输出文件在增长 |

## 9. 长片（1–2 分钟）

- **先写结构**：分场/段落顺序、每段展示什么、大约多久、如何交棒；合计对总时长。
- **每段都要有自己的视觉状态**（尺度/空间/配色/相机/密度/机制之一），每几秒都有可感知变化；一个效果重复两分钟是典型失败。
- 节奏：开头有钩子、中段至少一次提速和一次呼吸、结尾回应开头；一个世界/一套配色逻辑/一套字号体系贯穿。
- **分 pass**：先粗全长（简形+真实时序），再逐段打磨；每段都要看静帧，不只开头；整片至少看两遍。

## 10. 参考

- 管线与 scene 契约：[film-scenes.md](./film-scenes.md) · 动效/排版：[motion-graphics.md](./motion-graphics.md)
- 卡点：[beat-sync.md](./beat-sync.md) · 验收：[export-qa.md](./export-qa.md)
- 模板：`demos/threejs-film/`（10 s Three.js film；`SPEC.md`、`VERIFY.md`、`film/index.html`）
- 方法来源：NVlabs/nanolize 的 `nano-code2video` skill（Apache-2.0）；OpenSenseNova/SenseNova-6.8-Code2Video 的 `code-video` skill（仅方法参考，本文按本管线重写，未复制原文）
