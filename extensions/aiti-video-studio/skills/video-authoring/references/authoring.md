# 撰写指南与结果自校验

> 本文是 `video-authoring` skill 的参考文档，按需 read；入口与工作流见 [../SKILL.md](../SKILL.md)。

## 撰写指南（决定成片质量）

**Selector 稳健性（最重要）**：
1. 优先 `data-testid`、语义 `role`、明确文本（`text=新建会话`）；
2. 避免 `nth-child`、长链 `div > span:nth(3)`；
3. 关键交互前加 `waitFor`；加载完成用 `evaluate` 断言；
4. 先 dryrun 再正式录制。

**多语旁白**：`narration` 写 `baseLanguage` 原文，`narrationI18n` 写其他语言翻译（`user-confirm` 用 `promptI18n`/`detailI18n`；模板 overlay 用 `i18n`/`propsI18n`）；在面板语言选择器切换后编辑翻译，录制时按当前语言生成 TTS/字幕。每种语言单独录一条 run（时长随该语言 TTS 变化）。

**旁白多音字消歧（pronounce，必做自查）**：生成旁白/字幕文案后，逐句扫一遍多音字风险词（行/重/长/率/曲/弹/系/降/数/量/得/地/卡/宿…）。默认表（`@aiti-ai/tts-polyphone`）已覆盖「一行代码→读一航、一行人→读一形、第N行→读N航、中标→读众标」等常见情况；品牌名 `aiti` 由内置品牌规则读作「啊替」（带英文词边界，不会误伤 waiting 这类单词）——**默认表已处理的不要重写**；确认会读错或语境易错且默认表没覆盖的，写成 `pronounce.rules`（工程级 `scene.pronounce` 或步级 `step.pronounce`）：优先 literal `{from,to}`（from=原文片段，to=同音同调替身），需要语境区分时用 `{regex:true}`；`note` 写明读音与原因。字幕/屏幕文本**不改**——替换只作用于 TTS 输入。另有**跨工程共享的用户映射文件**（aiti-ai-speek 设置「多音字映射」维护，全局生效），工程规则叠加在其上。规则例：`{"from":"杉山系统","to":"山山系统","note":"shan1"}`。只影响单句时用步级`step.pronounce.rules`（如旁白提到字符本身：`{"from":"把行字念错","to":"把航字念错"}`）；面板步骤编辑器暂无 pronounce 输入框，直接写 scene.json。

**脚本 AI diff（P2）**：`video_script_patch` 生成 unified diff；面板预览后人工确认才写入，写入后 trust 失效。

**动态步骤 dynamic（P1a）**：`{"action":"dynamic","module":"scripts/gen.mjs","entry":"run","maxSteps":20}`；
resolver 返回 `{steps:[...]}`，步骤运行时插入当前位置之后；动态旁白支持 runtime TTS；`await ctx.step(step)` 可立即执行并返回 StepResult；eager 旁白也走 runtime TTS；
生成步骤带 `origin:"dynamic"`，原后续步骤保留 sourceIndex，旁白/媒体时间轴不漂移。

**开场等加载完 capture.readySelector**：`"capture":{"readySelector":"h1","settleMs":600}` 会在开始录制前先打开 `target.url` 并等到选择器出现（首个白屏/加载帧不进片）。
设了它就不要在 steps 里再重复写同一个 goto；中途跳转的页面用 `goto` + `waitFor` 就绪选择器，等待间隙交给 speedRamp 压缩。

**隐私打码 redact**：`{"redact":[{"selector":"img.avatar, video#selfie","mode":"mosaic","blocks":12,"region":{"x":0.1,"y":0.1,"width":0.4,"height":0.4}}]}`。
场景级规则可加 `"steps":["Checkout","Payment"]` 只在同名/同 id 的 step 启用；步骤自身可写
`"redact":[{...}]`（只在该步骤执行/停留/截图期间生效）。步骤加 `"name"` 供过滤。
（region 0..1 表示元素内部百分比；省略=整元素；blur/cover 也支持区域）
在 document start 注入、首帧前生效；mosaic 对 img/video 做像素化，blur/cover 为 CSS；规则始终生效。
规则在主页面和所有同源 iframe 内同时生效（step 作用域切换、清理与 frame 导航后重应用都覆盖同源 iframe）；无需为 iframe 另写外层选择器。
不是 DRM，只遮渲染输出；跨域 iframe/shadow DOM/静态媒体素材有边界（跨域 iframe 无法注入时跳过）。

**音频段 media（P1b）**：`{"action":"media","kind":"audio","src":"assets/tone.mp3","durationMs":2000,"audioVolume":0.5}`
源音频按 timeline 混入成片，不在浏览器里播放；原文件保留。图片/音频都支持本地 assets/ 或远程 URL。

**视频段 media（P1c）**：`{"action":"media","kind":"video","src":"assets/clip.mp4","durationMs":1500,"trimStartMs":100,"fit":"contain","audioVolume":0.7}`
源视频保留，合成时替换该段时间轴并抽源音轨混音；短于旁白 freeze 最后一帧。

**图片段 media（P1a）**：`{"action":"media","kind":"image","src":"assets/intro.png","durationMs":3000,"fit":"contain","subtitle":{"text":"..."}}`
用图片充当一段视频；本地图片必须在工程 assets/，远程 URL 会下载缓存原图；时长显式，短于旁白时 freeze 最后一帧；
P1a 仅 image，video/audio 见后续；不要用它替代页面交互。

**子场景 include**：`{"action":"include","project":"s1/e00-intro","run":"latest","record":true,"audioVolume":1}`
把另一个 video-studio 工程的成片当作视频段接进来；`record:true` 会先自动录制子场景（check 模式只复用已有 run，不录）。
展开成 media 步骤（时长 ffprobe 自动读取，源文件复制到 assets/includes/）。`subtitles` 可选 `auto`（默认）/`always`/`none`：默认只在子片未把字幕烧进画面时把子片 final.srt 作为主片对应时段的静态字幕并入，已烧录的子片不会重复叠字幕。
仅 browser surface；嵌套最多 3 层，循环引用直接报错；展开后的 scene 存 scene-expanded.json，compose 不重录。

**外部脚本**：复杂步骤可用 `"action":"script"` 引用工程 `scripts/*.mjs`：
`module` 是 `scripts/...` 路径，`entry` 是导出函数名（缺省 default/run），`args` 递归模板插值；
一个模块可导出多个函数。脚本运行前必须授予**工程级信任**（绑定 scripts 树 hash，脚本改动即失效；面板在步骤检查器，纯 CLI 用 `vs trust <project>` 审阅脚本清单与 hash 后确认）；
脚本与扩展同用户权限，不是沙箱，只运行审查过的代码。P0 无内置编辑器，用外部编辑器修改 `scripts/`。
`ctx.switchPage(target)` 可切换录制页（`"opener"|"popup"|"last"` 或 `{urlContains,titleContains,index}`），返回新 page。

**实时演示控制**：`live` 运行中可在概览暂停/继续、跳过当前步、跳到指定场景/步骤；录制（record）保持确定性，不支持中途控制。旁白语速约 4 字/秒，停留时间自动补齐；
重点 UI 用 `highlight` 或 `fx`；结尾留 `wait 800–1200ms` + `screenshot`。

**整体录制节奏**（觉得成片太快/太慢时改这里，不要逐段加 wait）：
```jsonc
// 新工程默认「自然」节奏（无旁白步骤也有 1.6s 在屏 + 动作前后停留）
"pacing": { "preStepMs": 250, "settleMs": 300, "minStepMs": 1600, "holdScale": 1.12, "postStepMs": 400, "typingDelayMs": 40 }
```
- 舒缓 ≈ `{preStepMs:400, settleMs:450, minStepMs:2200, holdScale:1.25, postStepMs:700}` + `speedRamp.gapSpeed:1.3`
- 紧凑 ≈ `{preStepMs:0, settleMs:80, minStepMs:900, holdScale:0.95, postStepMs:100}` + `gapSpeed:2.5`
- 新建工程时可直接选「自然/舒缓/紧凑」；面板「概览」可快速切换，「导出」有六个字段细调。
- 旁白语速用 `tts.rate`（-10%…+10%）；`speedRamp` 只压缩步骤间空隙，逐段变速用 `playbackSpeed`。

**转场**：只在「场景切换」的步骤起点出现（按旁白步骤自动布点）；`durationMs` 建议 700–2000。
内容变化放在该步动作里、旁白覆盖变化后的画面。

**运镜**：`camera.scale` 1.1–1.6 足够；`durationMs` 600–1200；`holdMs` 覆盖讲解时长。
`selector` 省略时以整屏中心为焦点。

**速度策略**：`speedRamp.gapSpeed` 只压缩**无旁白空隙**（页面加载、无解说停顿），旁白与动作步保持原速；
单步快放/慢放用 `playbackSpeed`。

**画框（Screen Studio 风）**：`output.frame.padding` 30–60、`borderRadius` 12–18、`shadow` 0.3–0.5；
`background.type: "auto"` 会取视频平均色生成渐变，最稳。画框会缩小画面有效区域，字号本来就小的页面慎用。

**多格式**：`formats: ["9:16","1:1"]` 为模糊填充版（适合社交），`gif` 用于 README（无字幕、文件较大）。

**字幕两条独立开关**：`subtitle.mode: "post"`（默认）在合成时把字幕烧进画面，`"off"` 关闭硬烧字幕（`"overlay"` 仅用于桌面字幕窗录制入画）；`output.embedSubtitles`（默认 true）把 `final.srt` 以 mov_text 轨内嵌进 MP4，设 `false` 则不嵌软轨。想要“只嵌软轨、不烧画面”：`subtitle.mode: "off"` + `embedSubtitles: true`；想要字幕文件 sidecar：`final.srt`/`final.vtt` 始终交付。多语言翻译各嵌一条可切换软轨；`output.metadata` 写 MP4 title/artist 等原子（仅显式配置才写）。

**决策点**：需要按页面状态分支时用 `ai-decide`，结果写 vars，后续步骤用 `when` 分叉；`ai-decide` / `ai-fix` 都能**多轮调用工具**（`page.snapshot` / `page.assert` / `page.console` / `page.click` / `cdp.send` 白名单，桌面用 `desktop.*`）先查现场再回答；

**结果校验（强烈建议）**：给 `ai-decide` 加 `until`，AI 回答后 runner 会断言目标状态，不满足就把原因 +
重读的现场回灌让它继续干（默认重试 3 次），避免模型「做一步就宣称完成」：

```jsonc
// 浏览器
"until": { "selector": "#created", "state": "visible", "timeoutMs": 2000, "retries": 3 }
// 桌面（无 DOM，断言窗口）
"until": { "window": "记事本", "state": "exists|absent|focused|title", "text": "…", "retries": 2 }
```

**看图（可选）**：`ai.tools.vision` 打开后决策/修复的截图作为图片给模型，模型自己 `page.screenshot`
截的图也会在下一轮附上；需要视觉模型（如 `zai-coding-cn/glm-5.3-flash`、`opencode-go/hy4-flash-free`），
纯文本模型会回「看不到图」。

**诊断**：console/pageerror 与失败请求默认进决策证据（`ai.diagnostics: false` 可关）；也可主动调
`page.console` / `page.network`。
录视频可先跑一遍把决策冻结进脚本（成片零等待）。

## 自校验（step.guard / step.expect）与编写规范

**执行层**（runner 已支持）：每步两道闸门，共用同一断言引擎（`runner/checks.mjs`）：

- `guard`：动作**之前**跑。没就绪 → 不执行动作。
- `expect`：动作**之后**立刻跑。没达到效果 → 不结束步骤、不切下一步；校验耗时计入步骤总时长，逻辑暂停不占旁白节奏预算（compose 时裁掉）。

全局默认强制（`scene.checks` 不写也生效）：浏览器变更类步骤自动加 `idle` 前后闸门（需要等网络静默时在 `checks.idle.network` 或闸门项上开 `network`），桌面输入类步骤（带 `window` 标题时）自动要求聚焦窗口并校验窗口状态。手工特例：步骤 `"checks": "off"`、场景 `checks.defaults:false` / `require:"off"`、运行时 `checks:"off"` / CLI `--no-checks` / 面板「跳过校验」（整轮跳过全部闸门，含显式；`AITI_VS_CHECKS=off` 兜底）。

```jsonc
"guard": [
  { "kind": "idle", "quietMs": 300 },                              // 页面不忙、DOM 已静默
  { "kind": "selector", "selector": "#dialog", "state": "visible" },
  { "kind": "window", "title": "Terminal", "state": "focused" },   // 桌面：目标窗口在前台
  { "kind": "window", "class": "XTerm", "state": "focused" }        // 也可按 WM_CLASS 识别
],
"expect": [
  { "kind": "text", "any": ["钉钉 ✓", "DingTalk · connected"], "timeoutMs": 5000 },
  { "kind": "selector", "selector": "[data-bot-channels] img", "state": "attached" },
  { "kind": "count", "selector": ".row", "op": ">=", "n": 1 },
  { "kind": "attribute", "selector": "#chip", "name": "data-state", "value": "online" },
  { "kind": "gone", "selector": "text=Danger zone" },
  { "kind": "fn", "fn": "(() => !!document.querySelector('...'))()" },
  { "kind": "script", "module": "scripts/checks.mjs", "entry": "channelsOnline", "args": { "want": 2 } },
  { "kind": "text", "any": ["Bridge connected"], "onFail": "skip-segment", "segment": "chat" }
]
```

- **kind**：浏览器 `text/selector/gone/count/attribute/title/url/fn/idle/script/status`；桌面 `window/script/status`（`window` 支持 `title` 和/或 `class`）。`idle` = 忙碌检测（`aria-busy`、DOM 静默窗口、非无限动画、readyState、可选 networkidle）。
- **onFail**：`abort`（默认）| `ai-fix` | `skip-step` | `skip-segment`（配 `segment`，后续步骤 `when: "!vars.expectFailed.<seg>"` 联动跳过）| `mark`（仅警告）| `retry`。
- **每项可选**：`timeoutMs`（默认 10s）、`intervalMs`、`retry: { attempts, backoffMs }`、`vars: { 变量名: 结果字段 }`。
- **AI 修复**：闸门失败且 `ai-fix` 可用时，AI 能看到失败项/期望/实际/截图/DOM，可操作页面或桌面，也可修改 `guard`/`expect` 条目（修改留痕，改完必须重跑闸门）；后置闸门修复不会重放动作。
- **录制暂停**：可暂停的抓帧在等待/修复期间暂停，不入片；不可暂停的（recordVideo、桌面连续录制）记入 `capture-gaps.json` 与 `timeline.json` 的 `captureGaps`；compose 时自动裁掉并前移时间线（系统音频同段裁剪，`lead` 非零时警告跳过）。
- **面板**：Step Inspector 内有结构化 guard/expect 编辑器（含 `checks:"off"` 例外）；场景页有结构化 `checks` 策略编辑器（defaults/require/aiFix/pauseCapture/maxWaitMs/onFail/idle），但仍可直接改 JSON。

**编写规范（AI 出场景时必须遵守）**：

1. **结果性 narration 必须配 expect**：旁白宣称某个状态达成（「钉钉就上线」「双通道在线」「保存即热应用」）→ 同一步必须带证明该状态的 expect。纯动作步（「点开它」）可省略。
2. **有状态依赖的动作配 guard**：先等页面 idle / 弹窗出现 / 窗口聚焦，再点。优先 `idle` 与结构化 selector，少用裸 `wait`。
3. **怀疑界面没画完就用 `idle`**：`aria-busy`、持续动画、DOM 抖动都会拦住；无限动画默认忽略，避免永远等。
4. **复杂状态用 script**：多元素联动 / 业务数据校验写成 `scripts/*.mjs`，返回 `true` 或 `{ ok:false, reason }`（reason 会进失败信息）；脚本受项目 trust 门禁。
5. **失败分级**：核心叙事步骤（绑定成功/通道上线）默认 abort 或 ai-fix；可选拍摄段用 `skip-segment` + 后续 `when` 联动——一段失败不拖垮整片。
6. **narration 禁写幕后指示**：打码/预置/模拟/剪掉等录制处理细节不得出现在 narration。
7. **selector 双语/结构化**：文本匹配给双语 `any` 数组或结构性 selector（role=、[data-*]、placeholder）。
8. **redact 与断言交互**：mosaic 会替换 img 渲染——对已打码元素用 `state: "attached"` 或断言相邻文本，禁用 visible。
9. **验收**：录制后看 `timeline.json`（步骤 error 为空、`captureGaps` 是否需扣除）与 `report.md`（Recording gaps 段、Recording check gates 段）。
10. **verify 也能吃原生 CheckItem**：`verify` 动作与 `setup.verify` 的 `asserts` 条目加 `native: true`（或直接用 verify 没有的 kind，如 `idle`/`fn`/`script`）即走同一校验引擎；桌面预检里的原生条目仍跑在临时无头浏览器里。
11. **resolver 的 eager `ctx.step`**：默认不跑闸门；需要时在传入的步骤上加 `"gates": true`。
