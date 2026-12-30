# ppt-deck

AI 创作的 HTML 演示文稿，可导出为 PDF、PowerPoint（PPTX）、视频和静态站点。

[English](./README.md) · 简体中文

**为什么 HTML 优先？** 在 AI 时代，演示文稿的第一创作者甚至第一读者越来越多是 AI——而 HTML 正是 AI 最擅长读写、也是表现力最丰富的演示载体：结构、样式与内容同处一个文件，原生支持排版、矢量图形、布局、动效、音频、视频与交互，背后还有整个 Web 平台的工程演进。我们的目标是让 PowerPoint 退出创作工作流：HTML 是你唯一需要维护的源文件；编辑、预览与放映都在浏览器中完成，PDF 与 PPTX（带格式或图片版）以及视频（经 Video Studio）按需导出——它们都是输出产物，而不是工作流的中心。

- **输入**：一个 HTML 文件，含 16:9 的 `.slide` 区块（默认 1920x1080）。
- **可编辑输出**：经内置的 [`dom-to-pptx`](https://www.npmjs.com/package/dom-to-pptx) 2.1.3 浏览器 bundle（MIT；`vendor/dom-to-pptx.bundle.js`）生成原生 PowerPoint 文本框、形状与表格。
- **图片输出**：每页一张整页截图（Playwright + PptxGenJS），用于无需编辑的像素级保真画面。
- **PDF 输出**：`scripts/export-pdf.mjs` 提供两种模式——`formatted`（默认，Chromium print-to-PDF：文本可选、保留矢量与链接）和 `image`（`--image`，每页一张整页 PNG，保真度最高）。隐藏页会被跳过。
- **页面元素**：`.slide` 内可选自定义元素 `<ppt-background>` / `<ppt-header>` / `<ppt-footer>` / `<ppt-page-number>`（属性即配置，样式用标准 CSS）；`scripts/ppt-elements.mjs sync` 刷新页码缓存 / `{title}` 变量 / 派生背景样式，可编辑 PPTX 得到原生文本框与整页背景形状。这些约定对 AI 不是限制：AI 完全也可以按照自己的需求重新组织这些信息（例如内联元素、统一 CSS 或自定义结构），只要最终渲染与导出结果正确即可。
- **资源目录**：每个 deck 对应 `<stem>-<hash8>.ppt.assets/`（内含记录源文件名的 `meta.json`）；≤ 64 KB 的上传背景图自动内联为 data URL。`publish.mjs --inline-assets` 生成把引用资源全部内联成 data URL 的单文件站点。

## 为什么内置 `dom-to-pptx`（不作为 npm 依赖）

上游 `dom-to-pptx@2.1.3` 为其 Node CLI/exporter 声明了 `puppeteer ^25.1.0` 和 `@puppeteer/browsers` 作为硬依赖，尽管它的浏览器 bundle 本身是独立的客户端库。从 npm 安装会额外拉取 Puppeteer 及其自带的 Chrome（~/.cache/puppeteer），与我们已经和 Video Studio 共用的 Playwright Chromium 重复。上游没有干净的纯浏览器包（2026-12-29 核查），因此我们把 MIT 的浏览器 bundle 连同许可证与元数据内置进来；完整审计、替代方案与更新步骤见 [`vendor/README.md`](vendor/README.md)。

`aiti-ppt` pi-web 扩展是建立在本工具包之上的 UI：它负责预览演示、逐页播放，并在服务端调用 `scripts/export.mjs`。演示项目就是工作区里一个可见的 `*.ppt.html` 文件——在 pi-web 中打开该文件会直接进入 PPT 面板（包含保存与外部修改监听）。不会在任何隐藏目录中存储数据。

## 安装

本工具包以 `@aiti-ai/ppt-deck` 发布（`aiti-ppt` pi-web 扩展依赖它）：

```bash
npm i @aiti-ai/ppt-deck
```

直接在当前检出中工作：

```bash
cd skills/ppt-deck
npm install          # jszip, pptxgenjs, playwright, ...
```

需要一个经 `playwright` 1.63.0 提供的 Chromium 构建——**与 Video Studio 共用同一个 Playwright 包和浏览器缓存（`~/.cache/ms-playwright`）**，无需第二套浏览器栈。解析顺序：`AITI_BROWSER` 选择 token（`auto|msedge|chrome|chromium|bundled|firefox`）/ `AITI_BROWSER_EXECUTABLE` 路径覆盖 → 系统 Microsoft Edge → Google Chrome/Chromium → Playwright 自带 Chromium。在 pi-web 中从 **会话环境 → 浏览器** 选择或下载浏览器（`aiti-ui-env` 弹窗，用户触发，官方 CDN / npmmirror 自适应源）。缺失浏览器时给出指引而不是静默下载；独立 CLI 使用前先跑一次 `npx playwright install chromium`。ppt-deck 不支持 Firefox（自动回退 Chromium + 警告）。

## 用法

```bash
# 把现有 PPTX 导入为可编辑 HTML（往返）
node scripts/import.mjs deck.pptx -o deck.html

# 逐页 <ppt-narration> 元素（查看 / 设置单页时长）
node scripts/narration.mjs deck.html --json
node scripts/narration.mjs deck.html --set-duration 2=12s

# 结构 lint：溢出、越界、过小文字、不支持的标签
node scripts/validate.mjs deck.html

# 渲染每一页为 PNG
node scripts/preview.mjs deck.html --out /tmp/deck-preview

# 可编辑 PPTX（默认）
node scripts/export.mjs deck.html -o deck.pptx

# 高保真图片版 PPTX
node scripts/export.mjs deck.html --image -o deck-image.pptx

# PDF（默认 formatted：可选文本/矢量/链接）
node scripts/export-pdf.mjs deck.html -o deck.pdf

# PDF（image：整页截图，保真度最高，文本不可选）
node scripts/export-pdf.mjs deck.html --image -o deck-image.pdf

# 套用现成 PowerPoint 模板（可编辑模式）
node scripts/export.mjs deck.html -o deck.pptx --template corp.pptx --base-layout "Title Slide"

# 浏览 / 获取预转换的开源模板目录
node scripts/templates.mjs list
node scripts/templates.mjs get blue-professional --lang en --out deck.ppt.html --design-out design.md

# 在 demo/slides.html 上跑完整自测
node scripts/smoke.mjs

# 经 Video Studio 导出 MP4（通过 /cli-info 自动探测 CLI）
node scripts/video.mjs deck.html --out deck.mp4
# 直接指定 CLI： --vs-cli <extDir>/cli/aiti-video-studio.mjs（也可用 `pi-web vs record ...`）

# 交互式静态站点 + 可选发布（播放器：语音开关、0.5x-2x 语速、可读节奏）
node scripts/publish.mjs deck.html --out publish-demo --target local
node scripts/publish.mjs deck.html --target local --no-voice   # 无声站点
node scripts/publish.mjs deck.html --target github-pages --push --repo <git-url>
```

尺寸单位为英寸：`--width 10 --height 5.625` 即 16:9。其他选项：`--selector`、`--browser-width/height`、`--lang`、`--no-pseudo`、`--json`。

## 示例与文档

- `demo/slides.html`——已验证的 4 页示例（标题 / 要点 / 卡片 / 表格）；`demo/screenshots/` 中保存了它的预览渲染图，`demo/README.md` 走通 validate → preview → export → import 全流程
- 格式规范：[.ppt.html 规范](https://aiti.pw/guide/ppt-html-spec.html) · [English](https://aiti.pw/en/guide/ppt-html-spec.html)
- 创作指南：`SKILL.md` · 参考：`references/design-guide.md`、`references/conversion-whitelist.md`
- 扩展页：[中文](https://aiti.pw/extensions/aiti-ppt.html) · [English](https://aiti.pw/en/extensions/aiti-ppt.html)
- npm 包：<https://www.npmjs.com/package/@aiti-ai/ppt-deck>

## 目录结构

```
SKILL.md                        AI 创作指南
references/conversion-whitelist.md   支持 / 降级 / 禁止的 CSS 与元素
references/design-guide.md      字号层级、配色角色、页面食谱
scripts/lib.mjs                 共享工具函数
scripts/templates.mjs           模板目录 list/get（远程 + 缓存，可覆盖为本地目录）
scripts/players/                站点播放器库（经典 + Bespoke.js 主题，README.md）
scripts/validate.mjs            结构 lint
scripts/preview.mjs             PNG 预览
scripts/import.mjs              PPTX -> HTML，经 @jvmr/pptx-to-html（Node 中配 jsdom）
scripts/narration.mjs           旁白辅助：停顿标记、时长、<ppt-narration> 查看/CLI
scripts/video.mjs               经 Video Studio 导出 MP4（项目 + 媒体场景 + 录制）
scripts/publish.mjs             交互式静态站点（语音开关、语速控制）+ GitHub Pages / EdgeOne 适配器
scripts/export.mjs              可编辑 / 图片版 PPTX 导出 + 产物自检
scripts/export-pdf.mjs          formatted / image PDF 导出（Chromium，跳过隐藏页）
vendor/dom-to-pptx.bundle.js    内置的 dom-to-pptx 2.1.3 浏览器 bundle（MIT）
scripts/smoke.mjs               端到端自测（含往返流程）
demo/slides.html                4 页已验证示例
demo/screenshots/              4 页示例的预览 PNG
demo/README.md                 示例演练 + 文档链接
```

## 已知限制

- 导入的演示文稿恢复为 PPTX 原始尺寸（10x5.625in 对应 960x540）。版式按绝对位置重建——文本、表格、图片与常见形状可以保留，但往返并非像素级一致（示例每页测得 RMSE 10-65/255）。
- 复杂的整页背景可能被栅格化成较大的 PNG（导入时，从主题 `bgFillStyleLst` / `p:bgRef` 解析出的页面背景会还原为 CSS 颜色/渐变/图片；隐藏页以 `data-pptx-hidden` 保留 -> `<p:sld show="0">`；图片模式跳过隐藏页）。
- 导入由 pptxtojson 渲染（形状、自定义路径、渐变、继承的文本样式、表格、组合、带页面主题系列色的柱状/折线/散点图、SmartArt、视频/音频封面、带透明文本的公式图片），仅对不支持的图表类型或没有缓存图片的公式回退到 `@jvmr/pptx-to-html`。过大的图片会缩放到其显示框的 2 倍；导出时嵌入原始图片而非 2x PNG 栅格图。
- 本地字体不会内嵌；请使用目标机器上已有的字体，或通过 CORS 引用 Web 字体。
- PDF `formatted` 模式依赖 Chromium 打印（可选文本/矢量/链接；特殊打印 CSS 仍可能被简化）；`--image` 模式是纯栅格（保真度最高，文本不可选）。两者都跳过隐藏页。
- 列表通常变成一个文本框（可编辑，但不是每项一个文本框）。
- 图表不会原生转换——可用 div/SVG 绘制或嵌入图片。
- 不支持 `position: fixed/sticky`、视口单位、变换与混合模式；见 `references/conversion-whitelist.md`。
