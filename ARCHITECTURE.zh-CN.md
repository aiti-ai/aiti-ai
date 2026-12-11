# AITI Web — 架构与仓库地图

AITI Web（`@aiti-ai/pi-web`）是 [pi 编程智能体](https://github.com/earendil-works/pi)的自托管浏览器工作台，以 npm 包形式分发，内置 **70+ 个扩展**。本文梳理仓库结构、各部分的协作方式，并说明让内置扩展层成立的结构。随包分发的准确数量维护在（并由机器校验）[docs/extensions.md](./docs/extensions.md)。

上游血缘：本仓是 [agegr/pi-web](https://github.com/agegr/pi-web)（pi 的浏览器界面）的 fork，由 [aiti](https://aiti.pw/) 生态扩展而来——见[为什么要 fork](./README.md#why-this-fork)。

---

## 1. 全景

```
Browser (React UI in app/ + components/)
  │  fetch/SSE  (base-path aware: /<basePath>/api/…)
  ▼
Next.js server (app/api routes, instrumentation → extension runtime)
  │  jiti loads extension server entries (TS at runtime, fsCache)
  │  RPC to the pi engine process (JSONL sessions on disk)
  ▼
pi coding agent (separate CLI process, shared ~/.pi/agent config)

extensions/<id>/  ── server entry (index.ts) loaded by lib/ext/registry.ts
                  └─ client bundle (dist/*.mjs) loaded via the extension manifest
extensions/_shared/ → published as @aiti-ai/ext-shared; runtime copy installed by
                      the first-boot reconcile into <webRoot>/node_modules
```

- **宿主运行时（Host runtime）**：Next.js 服务进程。拥有扩展运行时（jiti）、API 路由，以及 Web Push / 会话保活机制。
- **项目命令环境（Project command environment）**：代表所选项目运行命令（终端、shell、智能体子进程）的沙箱。
- **会话（Sessions）**：磁盘上 pi 的 JSONL 文件——界面浏览并恢复它们；多个前端（pi CLI、IDE 扩展、AITI Web）共用同一批文件。

---

## 2. 顶层地图

| 路径 | 内容 |
|---|---|
| `app/` | Next.js App Router：页面外壳 + 全部 API 路由（`app/api/**/route.ts`）。仅服务端。 |
| `components/` | React 界面：`AppShell`（顶栏、侧栏、dock、标签页）、`ChatWindow`/`ChatInput`（composer、队列、steer）、会话侧栏/看板、设置面板、文件查看器（text/MD/image/audio/video/pdf/docx/xlsx）。 |
| `hooks/` | `useAgentSession`（会话生命周期、事件流、steering/followUp）、拖拽/缩放/i18n/更新 hooks。 |
| `lib/` | 服务端+客户端核心：agent client/event wire、会话 reader 与 family（JSONL）、扩展 loader/registry/store（`lib/ext/`）、MCP host、模型缓存、i18n（en/zh-CN/zh-TW/ko）、base-path、安全/allowed-roots。 |
| `bin/` | `pi-web` CLI：start/stop/status/update/open；`bundled-extensions-reconcile.js`（首启依赖 reconcile，见 §4）。 |
| `extensions/` | **内置扩展层**——随 npm 包分发的 70+ 个扩展包（见 §3 与 [docs/extensions.md](./docs/extensions.md)）。 |
| `patches/` | `patch-package` 补丁（next + pi-agent race fix），安装时应用。 |
| `pi-plugins/` | 通过 agent `settings.json` 的 `packages` 列表接线的第一方 pi 插件：`pi-git-trace`、`pi-models-combo`、`pi-rpc-ui-bridge`、`pi-secret-vault`、`pi-session-search`、`pi-web-bridge`。 |
| `integrations/` | 仓外前端：`vscode-ext`、`browser-ext`、`openclaw-web-ext`、`opencode-ext`、`dsh-secret-mask` / `dsh-web-ext` / `dsh-market`、`pi-web-desktop`、`aiti-desktop-widget`、`relay-worker`。 |
| `packages/` | aiti-devtools 注入包（bridge、core、inject、vite/nuxt/pi/webpack 适配器、agent connector）与共享库（`secret-mask-core`、`secret-vault-core`、`tts-polyphone`、`aiti-widget-interaction`）。 |
| `docker/` | 生产镜像（`core`/`full`）、entrypoint（阶段：piweb/bridge/gui/asr/term）、扩展部署与 reconcile 脚本、冒烟/E2E 辅助。见 [docker/README.md](./docker/README.md)。 |
| `scripts/` | 仓库工具：发布 tag/promote/归档、扩展发布、上游合并守卫（`check-upstream-merge.mjs`）。 |
| `e2e/` | 浏览器 E2E 场景（Playwright 风格，`run.mjs` 驱动）。 |
| `docs/` | fork 自有文档（索引、差异、扩展、发布、Docker）、上游开发笔记、中文 README、ADR。从 [docs/index.md](./docs/index.md) 开始。 |
| `public/` | 静态资源 + `extensions.json`（扩展管理器消费的在线注册表清单）。 |

关键单文件：

- `lib/ext/registry.ts` —— 扩展运行时：扫描各来源根（user > extra > dev > **pi-plugin** > bundled），用 jiti 加载服务端入口，负责启停、功能开关与错误上报。
- `lib/ext/pi-plugin-tier.ts` —— 在 pi 插件的全部注册位置中发现已安装 pi 包携带的网页扩展（`piWeb` manifest）；只读，从不安装。
- `lib/ext/data-dir.ts` —— 扩展来源与优先级（`bundledExtensionsRoot()` = `<pkgDir>/extensions`，可用 `PI_WEB_BUNDLED_EXTENSIONS_DIR` 覆盖）。
- `lib/ext/loader.ts` —— 客户端 bundle 加载器 + jiti 实例（fsCache 固定在 `~/.pi/web/.cache/jiti`，虚拟宿主 SDK 模块）。
- `lib/base-path.ts` —— 子路径部署助手（`apiUrl()`）；所有客户端请求都经过它（由 `lib/base-path-sweep.test.mjs` 守卫）。
- `app/api/extensions/manifest` —— 扩展 manifest（id、客户端 bundle URL、slots、features），驱动整个客户端扩展体系。
- `bin/pi-web.js` —— CLI 入口：解析参数、运行 bundled 扩展 reconcile（§4）、派生 `next start`。

---

## 3. 扩展结构

每个内置扩展位于 `extensions/<id>/`，是自包含的包。

### 3.1 结构

```
extensions/aiti-example/
├── package.json        # @aiti-ai/aiti-example; piWeb (protocol + own entry); scripts.build:client
├── index.ts            # 服务端入口（TypeScript，jiti 运行时加载，无构建步骤）
├── server/             # 可选：index.ts 引入的服务端模块（路由、worker）
├── client/src/         # 客户端源码（TSX）——通过 ctx.registerItems(...) 注册
├── dist/               # 客户端构建产物（vite，build:client 的输出；gitignore，
│                       #   随 npm 包 / bundled 层分发）
├── tools/
│   ├── build-client.mjs# build:client 实现（vite + esbuild 助手）
│   └── deploy.mjs      # 部署到 ~/.pi/web{,-dev}/extensions（开发循环；npm 安装不用）
├── icon.svg  或 icons/ # manifest 图标（内联 {svg} 或文件）
├── skills/             # 扩展 ai.helpers 入口点的 AI 技能 markdown
├── AGENTS.md           # 供 AI 助手阅读的开发笔记
├── LICENSE             # MIT（发布流水线注入）
└── package-lock.json   # 可选，用于容器内确定性依赖安装
```

### 3.2 服务端/客户端拆分

- **服务端**：`index.ts` 在 Next.js 服务进程内由 jiti 运行。它可以注册 API handler、使用 Node API，并持有扩展级状态。启动时立即加载（immediate 扩展）或按需加载（lazy 扩展，`clientImmediately: false`）。
- **客户端**：`client/src/*.tsx` 由 `build:client` 构建为 `dist/*.mjs`。manifest 暴露 `client: dist/<bundle>`；宿主在引用它的 slot 渲染时懒加载。**客户端代码绝不能 import 服务端代码**——两者在不同进程运行。

### 3.3 扩展种类

| 种类 | 例子 | 构建 | 说明 |
|---|---|---|---|
| 智能体后端 | `aiti-zcode-agent`、`aiti-codex-agent`、`aiti-claude-code-agent` | `build:client: "true"`（no-op 占位） | 派生/封装外部 CLI 或 ACP 进程；注册会话后端与会话请求卡片 |
| UI 面板/dock 扩展 | `session-manager`、`aiti-git-review`、`aiti-ai-schedule` | vite → `dist/` | 注册工具栏条目、dock 面、对话框；服务端提供 `/api/extensions/<id>/...` 路由 |
| 纯客户端 | `aiti-ctx-meter`、`aiti-float`、`aiti-msg-*` | vite → `dist/` | 无 API 路由，纯 UI 增强 |
| 接管型扩展 | `aiti-editor`（fileViewer）、`aiti-model-wizard`（modelSelector/settingsModels）、`aiti-subagents`（settingsAgents） | vite → `dist/` | 整体替换原生界面；未注册时回退原生 |

### 3.4 注册面（slots）

扩展在客户端入口通过 `ctx.registerItems(slot, items)` 声明接入点。宿主的类型联合（`lib/ext/types.ts` 的 `ExtSlotName`）列出全部 slot——契约测试 `extensions/_shared/ext-entry-contracts.test.mjs` 固定镜像，拼错即失败（拼错 = 入口点失效）。主要 slot：

- **工具栏 / 顶栏**：`toolbar`、`sessionTopbar`、`topbarMobileLeading`、`sidebarFooter`
- **会话**：`sidebarProjects`、`sessionRowActions`、`sessionRowLeading`、`sessionRowMeta`、`workspacePickerActions`、`sessionStats`、`sessionStatsInline`、`sessionInfoPanel`
- **Composer 区域**：`chatInputTop`、`chatOverlay`、`composerTools`、`composerAffix`、`userMessageActions`、`assistantMessageActions`、`assistantMessageFooter`、`compactLead`、`modelInfoLead`、`queuePanel`
- **Dock 与对话框**：`dialogs`、`pages`、`rightFileDock`、`sidebarExplorerDock`、`sidebarTasks`、`terminalDock`
- **接管**：`fileViewer`、`pathPicker`、`modelSelector`、`modelSelectorFooter`、`settingsModels`、`settingsAgents`、`settingsAgentsFeature`、`noWorkspaceGuide`、`newSessionWidgets`、`newSessionSelectors`、`newSessionWorkspacePicker`、`newSessionPreparers`、`newSessionBackendOptions`、`newSessionContextTrailing`、`sessionRequestCard`、`recoveryDialog`、`sidebarContent`

条目携带 `meta: { label, icon, onClick }`（声明式——宿主渲染按钮）或 `render`（自绘），可选 `feature: "<featureId>"` 开关，以及用于懒加载两阶段协议的 `static: true` 标记。

### 3.5 加载与优先级

同 id 仲裁：**包版本更高者胜**；版本相同或无法解析时回退到 `pin > devPriority > 根目录优先`，根目录优先为 **user > extra > dev > pi-plugin > bundled**。bundled 是随包基线；用户通过扩展管理器（extman）安装/覆盖到 `~/.pi/web/extensions`。`PI_WEB_BUNDLED_EXTENSIONS_DIR` 覆盖 bundled 根（E2E 用它做隔离）。pi-plugin 层读取已安装 pi 包声明的网页扩展（`piWeb` manifest）；编写契约见 [docs/integrations.md](./docs/integrations.md)，维护者视角见 [docs/agents/pi-plugin-web-tier.md](./docs/agents/pi-plugin-web-tier.md)。

- **服务端入口**：经 jiti 加载（TypeScript 运行时转译，缓存于 `~/.pi/web/.cache/jiti`）。lazy 扩展在首次 slot 渲染时物化。
- **客户端 bundle**：经 manifest（`client: dist/<bundle>`）获取，按 slot 懒加载。
- **运行时依赖**：扩展的 `dependencies` 不会随主包由 npm 安装。首启时 `bin/bundled-extensions-reconcile.js` 计算全部内置扩展依赖的并集，装进共享根 `<webRoot>/node_modules`（指纹幂等），再把 `extensions/node_modules → <webRoot>/node_modules` 链起来，模块解析即可走进共享根。`@aiti-ai/ext-shared`（共享库：spawn-env、exec 助手、dock 核心等）就是其中之一。
- **共享库**：`extensions/_shared/` 是 `@aiti-ai/ext-shared` 的源码——它不属于内置扩展（不是扩展），作为独立 npm 包分发，由上面的 reconcile 安装。

### 3.6 约定与红线

- 每个 `package.json` 必须带 `piWeb`（protocol + 入口；由扩展入口契约测试固定）。
- `AITI_DEV` / 热重载开发循环：部署到 `~/.pi/web-dev/extensions` + reload API；开发期间绝不 `next build`。
- slot 的 `extra` 只传**数据**；行为通过已注册服务（`ctx.registerExtService` / 跨 bundle `getExtService`）。
- 扩展不得在安装期执行代码（npm 包由扩展管理器按文件安装；服务端依赖 reconcile 是唯一带代码执行的步骤）。
- 客户端 bundle URL 与 `client:` 字段必须与 `dist/` 实际产物一致（契约测试固定）。

---

## 4. 构建与发布

```
extensions/<id>:  npm run build:client   →  dist/  （每个带客户端的扩展一次构建）
repo:             npm run build          →  .next  （Next.js 生产构建）
npm pack          →  @aiti-ai/pi-web-<ver>.tgz（~16 MB）
                  files 白名单：bin、extensions（+dist，−node_modules）、.next、
                  public、patches、next.config.ts
CI 发布           →  registry.npmjs.org，`next` dist-tag；只有
                  promote-release.yml 运行时 latest 才移动（见 docs/release.md）
release.yml       →  通用归档（aiti-web-v<ver>-universal.tar.xz + .sha256）
docker/           →  core/full 镜像；安装主包 + pi 插件
```

扩展依赖发布由 `extensions/_shared/shared-copy-sync.test.mjs` + `tools/release-audit.mjs`（15 项审计：脱敏、lock 重写、LICENSE、dist 存在性、依赖解析、安装冒烟）把关。`tools/publish-all.mjs` 的决策矩阵用**内容哈希**（写进已发布 `package.json` 的 `contentHash`）与 registry 比对——registry 是“这个包是否变化”的唯一事实源，所以 CI 与本地行为一致：未变 → 跳过；已变 → 自动 bump patch → 发布；本地版本低于 registry latest → 跳过（停滞的 WIP）；本地更高 → 原样发布。

---

## 5. 测试

| 套件 | 范围 | 运行 |
|---|---|---|
| `lib/*.test.mjs`、`components/*.test.mjs`、`hooks/*.test.mjs`（node:test，jiti） | 核心单元 + 源码模式契约（base-path 扫描、上游合并守卫 pin） | `npm test` |
| `extensions/_shared/*.test.mjs`（+ 各包内的扩展测试） | 扩展单元、入口契约、镜像/门禁行为 | `node --test <file>` |
| `e2e/*.mjs` | 浏览器场景（会话、模型选择器、文件面板、外观） | `node e2e/run.mjs` |
| docker 冒烟 | 生产镜像启动、全部内置扩展加载、reload 干净 | `docker/scripts/smoke.sh` |

各代码区域的详细设计与坑：见 [AGENTS.md](./AGENTS.md) 的 Topic Notes 与 [docs/agents/](./docs/agents/)。
