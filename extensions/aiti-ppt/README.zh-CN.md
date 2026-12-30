# aiti-ppt

pi-web 内的 HTML 优先演示工作台：编辑、预览、放映，并导出 PDF / PPTX / 视频。

[English](./README.md) · 简体中文

- **页面设置（页眉 / 页脚 / 背景样式 / 页码）**：每页相关位置放自定义元素
  `<ppt-background>` / `<ppt-header>` / `<ppt-footer>` / `<ppt-page-number>`，属性即配置（参照
  PPTX 占位符/字段模型，无集中配置块）；面板「页面设置」可把页眉页脚文案、标准 CSS 样式、页码
  （`{n}` / `{total}` / `{subtotal}`、零填充 `{n:2}`、`mode=normal|hold|skip`、`start`）与背景预设
  （纯色/渐变/纸感/点阵/网格/蓝图/柔光/图片）应用到全部页 / 仅补缺失 / 仅当前页。编辑时自动同步，
  增删复制隐藏页后页码自动更新；预览/放映、PDF/PPTX/视频导出、发布站点、直接打开浏览器均原生生效。
  上传的背景图 ≤ 64 KB 自动内联为 data URL，大图存 `<stem>-<hash8>.ppt.assets/`（按 hash 命名，
  `meta.json` 记录源文件名；重命名移动目录并改写引用；复制时按引用复制一份自己的目录）。
  生成/发布站点对话框提供「全部内联为 data URL」选项（`--inline-assets`），生成单文件站点。
  这些约定对 AI 不是限制：AI 完全也可以按照自己的需求重新组织这些信息（例如内联元素、统一 CSS 或自定义结构），只要最终渲染与导出结果正确即可。

## 关于 aiti

本扩展是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

**为什么 HTML 优先？** 在 AI 时代，演示文稿的第一创作者甚至第一读者越来越多是 AI——而 HTML 正是 AI 最擅长读写、也是表现力最丰富的演示载体：结构、样式与内容同处一个文件，原生支持排版、矢量图形、布局、动效、音频、视频与交互，背后还有整个 Web 平台的工程演进。我们的目标是让 PowerPoint 退出创作工作流：HTML 是你唯一需要维护的源文件；编辑、预览与放映都在浏览器中完成，PDF 与 PPTX（带格式或图片版）以及视频（经 Video Studio）按需导出——它们都是输出产物，而不是工作流的中心。

- 逐页预览 `*.ppt.html` 演示文稿，或全屏放映（键盘、滚轮、备注、自动播放）。
- 导出可编辑 PPTX（原生文本/形状/表格）或高保真图片版 PPTX；并支持把 PPTX 导回可编辑 HTML。
- 两种模式导出 PDF：**带格式**（经由 Chromium print-to-PDF，文本可选、保留矢量与链接）或 **图片**（每页一张整页 PNG，保真度最高）；两种模式都会跳过隐藏页。
- 逐页旁白放在 `<ppt-narration>` 元素里：支持带停顿点的文本（`[[pause 1.5]]`）、本页时长、字幕；来源可选 TTS 自动生成（可预生成试听）或用户录制/附加音频（录制优先于 TTS；ASR 可把录音转为字幕；可随时恢复为 TTS 自动生成）。
- 导入/导出后可选 AI 修复：两个文件连同工具包文档一并交给聊天 agent。
- 按工作区管理演示库；经 Video Studio 导出视频；静态发布（GitHub Pages / EdgeOne）可选「生成配音」：缺失的旁白音频用 TTS 合成进站点，或者发布无声站点。发布后的播放器带声音开关、六档语速（0.5x–2x）和可读的默认节奏。点击 生成站点/发布 会先弹出对话框，内含 导出音频 开关和可选的站点导出目录（用文件夹选择器选取，留空保持默认：演示文稿旁）。结果行给出可点击的路径，以及 打开站点 / 打开目录 / 在系统中显示 操作。
- 新建演示流程：从精选开源模板开始、用 AI 提示词生成，或先选模板再加一条 AI 指令。双语模板目录（中文/英文 HTML、预览图、设计指南与元数据）按需从 `https://aiti.pw/ppt-templates/`（aiti-docs）提供并在本地缓存；AI agent 会同时收到模板的 `design.md` 与 `ppt-deck` 技能规则。
- 发布对话框包含 **播放器** 选择器（经典语音播放器或 Bespoke.js 的 midnight/paper/neon 主题）以及可选的主题强调色。
- 日常播放（▶）与发布对话框共用同一个播放器库；放映模式会应用所选播放器的主题、强调色与行为配置（自动播放间隔、计时器、循环、自动隐藏界面元素）。
- **播放器库**：浏览/复制内置播放器预设，并管理自己的播放器（新建、查看、编辑、复制、删除、搜索），支持自定义引擎/主题、强调色、自动播放配置，以及可直接编辑的完整 CSS/JS 代码。播放器库以 aiti-float 浮窗打开（拖拽、边缘缩放、最大化按钮），小屏自动全屏。
- 多页懒加载：流式索引把 `*.ppt.html` 切成按字节范围的页面分块（图片 CSS 变量按块解析）；预览/放映只拉取当前页窗口，原始源码编辑器按需加载。
- 舞台优先工作区：默认整页预览；左侧为可折叠幻灯片缩略图导航（虚拟化、按需懒加载），HTML 源码从「编辑」菜单按需在可调宽度的抽屉中打开；底部常驻 AI 指令条（整份演示 / 当前页范围）。
- 左上角工作区入口：切换/添加工作区、搜索并打开当前工作区扫描到的演示，也提供新建/导入/示例/工具链/刷新。
- 精简的导入/导出入口：工具栏只保留「导入」「导出」两个按钮——导入弹窗选择本地上传或服务端文件（自动识别 PPTX / HTML，也可手动指定），导出弹窗选择下载或服务端文件并在 PPTX / PDF / 视频 / 网站之间切换；演示库批量导出同样弹出选择下载 ZIP 或保存为服务端文件。
- 演示文稿格式：每个 `.ppt.html` 在字节 0 保留 `<!-- aiti-ppt-deck:1 -->` 标记，并在 `<!DOCTYPE html>` 之后紧跟带版本的 AI 创作说明（`<!-- aiti-ppt-deck-ai:2 ... -->`），指向完整规范 <https://aiti.pw/guide/ppt-html-spec.html>。

## 网页编辑器（GrapesJS）

- 自托管的可视化 HTML 编辑器，用于编辑当前 `.slide` 页面，从面板的 `网页编辑` 按钮以模态 iframe 打开（`web-editor/`）。GrapesJS 本地内置（0.23.9，BSD-3-Clause——见 `web-editor/vendor/LICENSE`），运行时不访问任何 CDN 或外部服务。
- 元素块（标题/文本/列表/引用/图片/按钮/卡片/形状/2–3 列/分隔线/表格，点击或拖拽插入）、行内文本编辑、样式管理器（显示计算值；修改只写成所选元素的行内样式，共享的演示 CSS 保持只读）、traits、图层面板、组件工具条（移动/复制/删除）、表格行列操作、撤销/重做与适配窗口的画布缩放。
- 页面级操作同时提供在面板预览头部与编辑器模态中：新建页、复制页、删除页（行内确认，至少保留一页）、隐藏/取消隐藏页（`data-pptx-hidden="1"`；放映模式、发布/视频输出、图片版 PPTX/PDF 导出中跳过，可编辑 PPTX 导出中标记为隐藏）。
- 图片：选中图片后点击 `更换图片…`（或插入图片块）上传本地文件——会以内嵌 `data:` URL 存入（过大时缩放到最长边 1920px 并重新压缩），保证单文件 `.ppt.html` 自包含；traits 面板仍可直接把 `src` 改为任意 `https://` 或 `data:` URL。预览/编辑器 iframe 不支持相对本地路径（与工具包技能相同的单文件契约）。
- 历史抽屉（模态头部的 `历史版本`，或面板预览头部的 `历史`）：从 `POST /deck/history` 列出当前页已保存的修订（类型、时间、短哈希、文本预览、大小）；`恢复此版本` 先确认，再调用 `POST /deck/history/restore`（乐观锁 `baseHash`，记录一条新的 `restore` 修订，并重新加载画布与面板预览）。
- 与演示文件双向绑定：所见即所得编辑会防抖自动保存回 `.slide` 字节区间（乐观锁 `baseHash`，冲突返回 409）；外部写入（AI / 其他工具）经已有的演示 SSE 监听发现，在无脏改动时重新载入编辑器（尽力保留撤销栈/缩放/选中状态）。
- 保存冲突时在 `<stateDir>/edit-history/` 保留三路快照（base/local/remote + meta.json，每页最多保留最近 30 个修订），并提供 `交给 AI 合并`（锁定画布，把三个快照路径与 `tools/patch-slide.mjs --deck <deck> --index <n> --html <merged>` 命令发给聊天 agent，文件变化后自动载入合并结果）、`载入磁盘版本` 或 `用我的版本覆盖`。成功保存也会记录一条修订；`POST /deck/history` 列出已存修订。
- 新增服务端端点：`POST /deck/visual`（原始页 + 演示 CSS + 引用到的图片变量 CSS + 内容哈希）、`POST /deck/slide`（可选 `baseHash` -> 409 冲突 + 历史快照）、`POST /deck/page/{new,duplicate,delete,visibility}`、`POST /deck/history`、`POST /deck/history/capture`；`PUT /deck` 在完整 HTML 模式下接受 `baseMtimeMs`。`node tools/patch-slide.mjs --deck <path> --index <n> --html <file>` 原子替换单页（供 AI 冲突合并流程使用）。

## 运行要求

本扩展是 `ppt-deck` 工具包的 UI，该工具包以 `@aiti-ai/ppt-deck` 发布并声明为依赖。运行时按以下顺序查找：

1. `AITI_PPT_SKILL_DIR`（环境变量，显式覆盖）
2. `<cwd>/skills/ppt-deck`（在 aiti-ai 检出内运行）
3. `node_modules/@aiti-ai/ppt-deck`（已声明的依赖）
4. `~/.pi/agent/skills/ppt-deck`（已安装的技能）

视频导出还需要 Video Studio；TTS/ASR 在可用时使用 `aiti-ai-speek` / `aiti-ai-input` 服务。预览、校验与 PDF/PPTX 渲染都使用工具包内置的 Playwright 1.63.0 Chromium——与 Video Studio 共用同一个 Playwright 包与 `~/.cache/ms-playwright` 浏览器缓存（无需另装 Puppeteer/Chrome）。来自 **会话环境 → 浏览器** 的全局浏览器设置会以环境变量 token 传给导出脚本（优先系统 Edge/Chrome，也支持自定义条目与 Playwright Chromium）。缺失浏览器时给出指引报错；下载由同一浏览器弹窗中的用户操作触发（官方 CDN / npmmirror 自适应源）。

## 安装

本包独立于 pi-web 捆绑包发布：

```bash
npm i -g @aiti-ai/aiti-ppt     # 或加入到 pi-web 扩展层
```

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-ppt.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-ppt.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT
