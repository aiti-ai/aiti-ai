# AITI Web

[English](https://github.com/aiti-ai/aiti-ai/blob/main/README.md) | [日本語](https://github.com/aiti-ai/aiti-ai/blob/main/docs/README.ja.md) | [Русский](https://github.com/aiti-ai/aiti-ai/blob/main/docs/README.ru.md)

**AITI Web**（`@aiti-ai/pi-web`）是 [pi 编程智能体](https://github.com/earendil-works/pi)的浏览器工作台，也是 [aiti](https://aiti.pw/) 工具生态的基座：页面注入式 AI 调试工具、面向 AI agent 的 MCP 桥，以及持续增长的内置扩展库。

演示源码在 [aiti-ai/aiti-demos](https://github.com/aiti-ai/aiti-demos)；仓内旧的 `demo/` 目录已移除，本仓不再构建它。

### 为什么要 fork？

上游 [pi-web](https://github.com/agegr/pi-web) 是很优秀的 pi 本地界面——但做一个完整的 AI 开发工作台，光有界面不够：还需要扩展运行时、围绕 git 与队列的会话工具、把本地端口分享出去的服务隧道、页面级调试注入，以及 AI ↔ 页面 ↔ IDE 的深度协作。上游架构留不出这些层的空间，所以本 fork 把它们做成 **70+ 个内置扩展随包分发**——`npm i -g @aiti-ai/pi-web`，整个工作台开箱即用，无需逐个装扩展。

引擎仍是 pi（共享 JSONL 会话与本机配置），上游文档描述的一切照常适用。

项目缘起值得一读：两个十几年的老项目——[TestAgent](https://aiti.pw/extensions/aiti-testagent.html)（Java 运行时调试工具）与 [JustDB](https://justdb.ai)（数据库 IDE）——遇上 AI 时代，日常开发搬上了 pi-web，功能一个一个加着加着就与上游越走越远，aiti 便以自己的发行版开始了。一切源于真实日常使用：通勤路上写代码、spare 设备接着干、把每一个闲散 token 都用在刀刃上。完整故事见 [aiti.pw/guide/origin.html](https://aiti.pw/guide/origin.html)。文档、产品矩阵与 fork 背后的故事见 [aiti.pw](https://aiti.pw/)（[源码](https://github.com/aiti-ai/aiti-docs)）。

![AITI Web 展示包含结构化 Markdown、工具调用和项目导航的 pi 会话](https://raw.githubusercontent.com/aiti-ai/aiti-ai/main/docs/assets/screenshot.png)

### 内置扩展（精选）

上游界面全部保留；以下功能以 bundled 扩展形式随包开箱即用。

- **会话与队列**——`session-manager`（跨项目 All Sessions 管理器：看板/标签/归档/全文搜索/fork 工具）、`queue-keeper`（排队消息编辑/导出/导入/插队）、`aiti-recovery`（中断会话重启恢复向导）、`aiti-draft-keeper`、`aiti-session-cards`（审批/授权卡）
- **Git 工具链**——`aiti-git-ops`（提交图谱、AI 分组提交计划+断点回滚、worktree、分支面板）、`aiti-git-review`（Monaco diff 工作区+行标注+AI 预审）、`aiti-git-trace`（AI 变更追踪时间线）
- **页面注入调试（aiti-devtools）**——在任意本地 Web 应用内进行 AI 调试：FAB/HUD、8 域 42 命令类 CDP 命令集、Inspector、以及让 AI agent 与页面对话的 MCP 桥
- **多 Agent 后端**——Claude Code、Codex、Cursor、CodeBuddy、Qoder、ZCode、OpenCode、Kimi、Gemini、Copilot、iFlow 等（CLI+ACP 双驱动），统一登录管理、子代理舰队、自定义 Agent 注册
- **模型与用量**——模型向导（目录搜索/多 key 轮转/聚合）、可用性探测+429 限流识别、余额配额与用量报表
- **运维基础设施**——`service-tunnels`（本地端口 DNS/隧道分享+认证）、扩展管理器（在线注册表）、配置版本化+崩溃自检、备份、事件总线、VNC UI 环境、邮件、IM 渠道、文档中心
- **阅读与交互**——消息智能（点击引用/滚动导航/锚点）、语音输入输出、弹窗浮动、上下文比例条、Prompt 收藏库、方案先行、文档查看器（docx/xlsx/pdf/pptx），以及约 40 个更多

工作台之外，[aiti 生态](https://aiti.pw/)还提供 Vite/Vue/Next/React/Svelte 页面注入 SDK、Chrome 与 IDE 扩展、MCP 桥/server（任意 AI agent 直达 IDE 窗口），以及一键 Docker 镜像（core/full）。


## 功能

- **会话工作区**：按项目查找、继续、重命名、导出和删除对话，并查看运行状态、上下文占用、花费和压缩信息。
- **两种分支方式**：**新会话**会从较早的消息创建独立会话文件；**从此处编辑**会在当前会话内创建分支。
- **项目文件工具**：浏览和上传文件、查看 Git Diff，并预览源码、Markdown、图片、音频、PDF 和 DOCX；文件变化后会自动刷新。
- **Git worktree**：从侧边栏切换 checkout，同时把同一仓库不同 worktree 的会话归在一起。
- **网页配置**：无需离开 Pi Web，即可管理 Provider 登录和 API Key、模型、模型测试、插件包及技能。
- **英文、简体中文和繁体中文界面**：Pi Web 首次打开时跟随浏览器语言，也可在「设置 → 常规 → 语言」中切换语言。

## 快速开始

Pi Web 要求 Node.js 22.19.0 或更高版本。先用 `node --version` 检查版本，然后运行：

```bash
npx @aiti-ai/pi-web@latest
```

服务就绪后，命令行会尝试自动打开浏览器。如果没有打开，请访问 [http://127.0.0.1:30141](http://127.0.0.1:30141)。Pi Web 默认仅监听 `127.0.0.1`。

如果尚未配置模型 Provider，请打开**模型（Models）**面板登录或添加 API Key。

如需全局安装 `pi-web` 命令：

```bash
npm install -g @aiti-ai/pi-web@latest
pi-web
```

命令：

```bash
pi-web start [选项]     # 启动服务（等价于直接运行 pi-web）
pi-web version          # 打印已安装的版本
pi-web status           # 列出正在运行的服务
pi-web stop [--port N]  # 停止正在运行的服务
pi-web open [--port N]  # 在浏览器中打开正在运行的服务
pi-web update [--check] # 更新全局 npm 安装
```

更新时先运行 `pi-web stop`，再运行 `pi-web update`，最后运行 `pi-web start`（也可以再次执行同一条安装命令）。卸载时运行 `npm uninstall -g @aiti-ai/pi-web`。

## 配置

端口和主机名以命令行参数为准，优先于对应的环境变量。`--no-open` 与 `PI_WEB_NO_OPEN=1` 中任意一个都会关闭自动打开浏览器。运行 `pi-web --help`（或 `-h`）可打印启动选项并以退出码 0 结束，不会启动服务；未知参数会报错并以退出码 1 结束。

| 参数或环境变量 | 用途 | 默认值 |
| --- | --- | --- |
| `--help`、`-h` | 打印启动选项并退出 | — |
| `--port <端口>`、`-p <端口>` 或 `PORT` | 服务端口 | `30141` |
| `--hostname <主机>`、`-H <主机>` 或 `PI_WEB_HOSTNAME` | 监听主机名 | `127.0.0.1` |
| `--no-open` 或 `PI_WEB_NO_OPEN=1` | 不自动打开浏览器 | 自动打开 |
| `PI_WEB_APP_NAME` | PWA manifest 的 `name` 和 `short_name`；去除首尾空白，空值使用默认值 | `Pi Web` |
| `PI_WEB_SKIP_VERSION_CHECK=1` | 关闭 Pi Web 的更新检查 | 未设置 |
| `PI_WEB_ALLOWED_HOSTS` | 额外允许的代理或自定义主机名，多个值用逗号分隔，必须精确匹配 | 未设置 |
| `PI_WEB_FRAME_ANCESTORS` | 允许用 iframe 嵌入 Pi Web 的其他来源，多个值用逗号分隔，写法同 CSP 来源，例如 `https://portal.example` 或 `http://localhost:*` | 仅限同源 |
| `PI_WEB_WORKTREE_BASE_SUFFIX` | 新建 worktree 所在文件夹名的后缀 | `-worktrees` |
| `PI_WEB_PASSWORD` | 启用浏览器密码登录；API 客户端可使用用户名为 `pi` 的 Basic Auth | 不启用认证 |
| `PI_WEB_IDLE_TIMEOUT_MS` | 会话空闲超时，单位毫秒，最大 `2147483647`；`0` 表示不因空闲关闭会话；无效或超出范围的值使用默认值 | `600000`（10 分钟） |
| `PI_WEB_SHUTDOWN_DEADLINE_MS` | 关闭会话时留给扩展处理 `session_shutdown` 的时间，到时仍会释放会话；单位毫秒，最大 `2147483647`；`0`、无效或超出范围的值使用默认值 | `5000`（5 秒） |
| `PI_CODEMODE_MAX_WORKERS` | pi 同时运行 codemode 脚本的上限，由服务器里所有会话和 subagent 共用；pi 自身默认是 `2`，变量未设置或为空时 pi-web 设为 `8`。每个脚本最多可用 256 MB | `8` |

在启动服务前设置 `PI_WEB_APP_NAME`，例如 `PI_WEB_APP_NAME='工作 Pi' pi-web`。修改后重启服务即可提供新的 manifest，无需重新构建。已安装 PWA 的名称更新由浏览器管理，不保证立即生效；此设置不改变页面标题或图标。

例如：

```bash
pi-web --help
pi-web -p 8080 -H 0.0.0.0 --no-open
```

### 远程访问

监听非回环地址会暴露一个可执行高权限操作的智能体。在可信局域网中使用时，请设置足够长的随机密码：

```bash
PI_WEB_PASSWORD='足够长的随机密码' pi-web --hostname 0.0.0.0
```

密码认证不会加密连接。不要通过明文 HTTP 将 Pi Web 暴露到互联网；远程访问应使用可信反向代理提供 HTTPS，或通过可信 VPN。如果反向代理传递外部主机名，请把该名称精确加入 `PI_WEB_ALLOWED_HOSTS`。这个白名单不会改变 Pi Web 的监听地址。

同时开着很多活跃的会话、终端或文件预览时，明文 HTTP 下浏览器最多只有六个连接，请求会开始排队；见 [Serving Pi Web over HTTP/2](./http2.md)。

### Docker

每个版本都会发布 `core` / `full` 镜像到 Docker Hub（`aitiai/pi-web`）、GHCR 与阿里云 ACR，另有一个薄 GHCR 镜像 `ghcr.io/aiti-ai/aiti-ai`。官方镜像（端口、卷、阶段）见 [docker/README.md](https://github.com/aiti-ai/aiti-ai/blob/main/docker/README.zh-CN.md)；从本检出构建应用镜像并用 Compose 运行见 [Running Pi Web in Docker](./docker.md)。

### HTTP 代理

服务端的模型和 API 请求会读取标准的 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY` 环境变量。

macOS 或 Linux：

```bash
HTTP_PROXY=http://127.0.0.1:7890 \
HTTPS_PROXY=http://127.0.0.1:7890 \
NO_PROXY=localhost,127.0.0.1 \
npx @aiti-ai/pi-web@latest
```

Windows PowerShell：

```powershell
$env:HTTP_PROXY = "http://127.0.0.1:7890"
$env:HTTPS_PROXY = "http://127.0.0.1:7890"
$env:NO_PROXY = "localhost,127.0.0.1"
npx @aiti-ai/pi-web@latest
```

## 注意事项

- **智能体数据**：Pi Web 默认读取 `~/.pi/agent` 下的 pi 数据，包括 `sessions/<编码后的工作目录>/<时间戳>_<uuid>.jsonl` 中的会话文件。可通过 `PI_CODING_AGENT_DIR` 指定其他 pi agent 目录。
- **文件系统访问**：Pi Web 必须能读取智能体数据目录及会话记录中的工作目录。与现有 pi 会话共用数据时，请让 Pi Web 运行在与 pi 相同的文件系统环境中。
- **共享配置**：模型面板使用 pi 的模型、设置和凭据存储，因此两种界面都能看到相关更改。已打开的会话要再次选择该模型，才会应用保存后的模型修改。
- **文件访问边界**：文件浏览器仅能访问在 Pi Web 中选择过的工作目录，以及它已识别的项目或会话根目录；它不是通用的文件系统浏览器。
- **Git worktree**：切换器何时显示、如何创建 worktree，以及删除会产生什么影响，见 [Pi Web 里的 Worktree](https://github.com/aiti-ai/aiti-ai/blob/main/docs/worktrees.zh-CN.md)。
- **扩展的网页卡片**：pi 扩展可以把它的工具调用和命令画成聊天里或侧边标签页里的卡片，在 pi CLI 里仍是原来的 TUI。装上两个示例，再开一个新会话，它会提示你试什么：

  ```bash
  pi install npm:@agegr/pi-ask-user
  pi install npm:@agegr/pi-tic-tac-toe
  ```

  `/ask-user-demo` 让 agent 用卡片问你几道选择题；`/tic-tac-toe` 打开一个和 agent 对弈的棋盘。自己写一个：见 [Integration Hooks](https://github.com/aiti-ai/aiti-ai/blob/main/docs/integrations.md#web-cards-for-extension-tools-and-commands)。
- **pi 插件**：为 pi CLI 写的插件可以直接用。怎么安装、显示在哪里、和终端有什么区别，见 [在 Pi Web 里使用 pi 插件](https://github.com/aiti-ai/aiti-ai/blob/main/docs/pi-plugins.zh-CN.md)。
- **集成接口**：嵌入 Pi Web 的应用可以替换会话行的右键菜单，服务端的 pi 扩展可以让会话不因空闲被关闭；见 [Integration Hooks](./integrations.md)。

### 随包 pi 插件

Pi Web 会在你的 pi 设置（`~/.pi/agent/settings.json` → `packages`）中声明第一方 pi 插件，并由 pi 自己的包管理器装进 pi 管理的 npm 目录（`~/.pi/agent/npm`）。首启时注册以下三个，版本由 `pi-plugins.manifest.json` 锁定：

- `@aiti-ai/pi-models-combo`——模型聚合与多 key 轮转
- `@aiti-ai/pi-git-trace`——git 中的 AI 变更追踪
- `@aiti-ai/pi-web-bridge`——pi ↔ aiti-bridge 连接

另外三个由需要它们的扩展在自己的 package.json（`piWeb.piPlugins`）中声明，扩展启用或共享依赖 reconcile 时写进同一份设置：

- `@aiti-ai/pi-cmd-log`——bash 命令全量输出记录（aiti-cmd-log）
- `@aiti-ai/pi-secret-vault`——加密密钥保管库（aiti-secret-vault）
- `@aiti-ai/pi-subagents`——子 agent 委派引擎（aiti-subagents）

声明写进 pi 设置后，pi TUI、Pi Web 会话与派生的 pi CLI 会话加载的是同一份安装——装一次，处处生效。后续启动完全跳过 npm（指纹台账使其成为 no-op）；只有 Pi Web 升级改变锁定版本时才再跑 npm。安装过程把进度流到终端，且不阻塞启动：失败（离线、registry 不可达）时声明保留，pi 下次启动重试。

provisioner 不会碰不是它添加的包条目（同名包无论版本或本地路径形式都原样保留），你用 `pi remove` 移除的条目在下次 Pi Web 升级前不会被加回。要完全关掉，设 `AITI_SKIP_PI_PLUGINS=1`；`AITI_PI_PLUGINS_REGISTRY` 可覆盖安装用的 npm registry。`@aiti-ai/pi-plan-sandbox` 仍在开发，以 `auto: false` 写入清单——想试用可手动 `pi install npm:@aiti-ai/pi-plan-sandbox@0.1.7`。`@aiti-ai/pi-secret-vault` 是可选加密持久版：由 `aiti-secret-vault` 扩展声明（清单中 `auto: false`），扩展启用时安装；它与 pi-secret-mask 二选一（同会话握手时 mask 让位）。

### 下游会话右键菜单

Electron 封装与其他下游集成无需改 `SessionSidebar`，监听可取消的 `pi-web:session-row-contextmenu` 浏览器事件，并在接管时同步调用 `preventDefault()`：

```js
window.addEventListener("pi-web:session-row-contextmenu", (event) => {
  event.preventDefault();
  const { id, path, cwd, name, clientX, clientY, refresh } = event.detail;

  void openSessionMenu({ id, path, cwd, name, clientX, clientY }).then((changed) => {
    if (changed) refresh();
  });
});
```

`detail` 包含 `id`、`path`、`cwd`、可选 `name`、指针坐标，以及用于会话列表变化后刷新的 `refresh()`。没有监听者取消事件时，Pi Web 在指针处打开内置会话菜单（置顶、重命名、fork、标记已读/未读、归档、新标签页打开、删除），而不是浏览器原生菜单。行的 `⋯` 按钮始终打开内置菜单，不派发该事件。尚未落盘的会话没有内置菜单，仍显示原生菜单。这个钩子完全在浏览器侧，与 pi 扩展无关。

### 扩展会话保活

有分离任务的服务端 pi 扩展可通过带版本号的全局注册表阻止会话被自动空闲回收：

```js
const liveness = globalThis[Symbol.for("@aiti-ai/pi-web/session-liveness/v1")];
const release = liveness?.version === 1
  ? liveness.register({
      name: "my-extension",
      sessionId,
      sessionFile: sessionFile || undefined,
      isActive: () => detachedJobs.size > 0,
    })
  : () => {};
```

每个活跃扩展会话注册一次，在会话关闭、替换或重载时调用返回的幂等 `release`。`isActive` 必须同步、廉价，且只针对传入的会话 id 或文件；提供方错误时按保留会话处理（fail safe）。该租约只影响自动空闲回收；显式关闭与 Stop 兜底清理仍然优先。

## 开发

```bash
npm install
npm run setup   # 应用 patches/ 并链接仓内 @aiti-ai/ext-shared
npm run dev
```

任何时候重建了 node_modules（全新 `npm install`、删除重装、或检出后从未链接过），都要重跑 `npm run setup`。`node_modules/@aiti-ai/ext-shared -> extensions/_shared` 这条链接是 git-ignore 的机器本地产物：npm 重装时会把 `node_modules/@aiti-ai/` 清空重建，缺了这条链接，即使子路径导出确实存在于 `extensions/_shared/package.json`，所有 `@aiti-ai/ext-shared/*` 导入也会在构建期报 `Module not found`。

开发服务器运行在 [http://127.0.0.1:30141](http://127.0.0.1:30141)。常用检查命令：

```bash
npm test
node_modules/.bin/tsc --noEmit
npm run lint
```

日常开发时不要运行 `next build` 或 `npm run build`。它们会写入 `.next/`，可能干扰开发服务器；仅在发布流程中执行构建。

内置扩展层是本 fork 的主要增量：包契约（来源分层、`piWeb` manifest、插槽、服务、数据分层、构建与部署）见 [docs/extensions.zh-CN.md](https://github.com/aiti-ai/aiti-ai/blob/main/docs/extensions.zh-CN.md)，与上游的有意差异见 [docs/fork-divergences.zh-CN.md](https://github.com/aiti-ai/aiti-ai/blob/main/docs/fork-divergences.zh-CN.md)。

开始做新功能之前，请先阅读[参与贡献](https://github.com/aiti-ai/aiti-ai/blob/main/docs/CONTRIBUTING.zh-CN.md)，了解哪些改动在范围内以及提交 PR 前的检查项。

贡献者文档：[文档索引](https://github.com/aiti-ai/aiti-ai/blob/main/docs/index.zh-CN.md)、[扩展](https://github.com/aiti-ai/aiti-ai/blob/main/docs/extensions.zh-CN.md)、[与上游的差异](https://github.com/aiti-ai/aiti-ai/blob/main/docs/fork-divergences.zh-CN.md)和[国际化](https://github.com/aiti-ai/aiti-ai/blob/main/docs/i18n.md)。

## 仓库结构

```text
app/             Next.js 界面和 API 路由
components/      React 界面组件
hooks/           客户端状态和交互 hooks
lib/             会话、智能体、模型、文件、Git 和安全逻辑
public/          静态资源和 PWA 文件
bin/             npm CLI 入口及启动参数解析
extensions/      内置扩展层（70+ 个包）
packages/        aiti-devtools 注入包与共享库
pi-plugins/      第一方 pi 插件
integrations/    VS Code、浏览器、OpenClaw、OpenCode、DSH、桌面前端
docker/          core/full 镜像、entrypoint、冒烟与 E2E 辅助
docs/            文档：从 docs/index.zh-CN.md 开始
```

架构说明与仓库地图见 [ARCHITECTURE.zh-CN.md](https://github.com/aiti-ai/aiti-ai/blob/main/ARCHITECTURE.zh-CN.md)，开发笔记见 [AGENTS.md](https://github.com/aiti-ai/aiti-ai/blob/main/AGENTS.md)。

## 致谢

构建于 [pi](https://github.com/earendil-works/pi) 与上游 [pi-web](https://github.com/agegr/pi-web) 之上。子 agent 委派来自 [pi-subagents](https://github.com/nicobailon/pi-subagents)，以 `@aiti-ai/pi-subagents` fork 形式随包分发；IM 渠道接入来自 [cc-connect](https://github.com/chenhg5/cc-connect)，由 `aiti-channels` 扩展托管。

## 许可证

[MIT](https://github.com/aiti-ai/aiti-ai/blob/main/LICENSE)
