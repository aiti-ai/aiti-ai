<h1 align="center">
  <a href="https://aiti.pw"><img src="https://aiti.pw/logo.svg" alt="aiti" width="64" valign="middle" /></a> AITI Web
</h1>

<p align="center">
  <a href="https://www.npmjs.com/package/@aiti-ai/pi-web"><img src="https://img.shields.io/npm/v/@aiti-ai/pi-web?style=flat&amp;color=08C" alt="npm 版本" /></a>
  <a href="https://www.npmjs.com/package/@aiti-ai/pi-web"><img src="https://img.shields.io/npm/dm/@aiti-ai/pi-web?style=flat&amp;color=08C" alt="npm 下载量" /></a>
  <a href="https://github.com/aiti-ai/aiti-ai"><img src="https://img.shields.io/github/stars/aiti-ai/aiti-ai?style=flat&amp;color=08C&amp;label=%E2%98%85" alt="GitHub stars" /></a>
  <img src="https://img.shields.io/badge/license-MIT-08C?style=flat" alt="许可证：MIT" />
  <img src="https://img.shields.io/badge/Linux%20%7C%20macOS%20%7C%20Windows-4493F8?style=flat-square" alt="支持平台：Linux、macOS、Windows" />
  <a href="https://aiti.pw"><img src="https://img.shields.io/badge/docs-aiti.pw-08C?style=flat" alt="文档" /></a>
</p>

<p align="center">
  <sub><a href="https://github.com/aiti-ai/aiti-ai/blob/main/README.md">English</a> · <a href="https://github.com/aiti-ai/aiti-ai/blob/main/docs/README.ja.md">日本語</a> · <a href="https://github.com/aiti-ai/aiti-ai/blob/main/docs/README.ru.md">Русский</a></sub>
</p>

<h2 align="center">你的自托管 AI 开发工作台。</h2>

<p align="center">
  pi、Claude Code、Codex、Qoder 与任意 ACP agent 在同一个浏览器面板里并肩工作。
  70+ 扩展开箱即用：模型管理、密钥脱敏、终端 / VNC / RDP、IM 遥控、服务隧道、
  子代理与页面调试工具链。一条命令安装，浏览器优先，数据留在你自己的机器上。
</p>

<h3 align="center"><a href="#%E5%AE%89%E8%A3%85"><ins>安装</ins></a> &nbsp;·&nbsp; <a href="https://demo.aiti.pw"><ins>在线 Demo →</ins></a> &nbsp;·&nbsp; <a href="https://aiti.pw"><ins>文档 →</ins></a></h3>

<p align="center">
  <img src="https://aiti.pw/images/zh/home/hero.png" alt="AITI Web 展示包含结构化 Markdown、工具调用和项目导航的 pi 会话" width="960" />
</p>

## 功能特性

<table>
<tr>
<td width="50%" valign="top">

### 多 Agent 同堂

pi、Claude Code、Codex、Qoder、Cursor、CodeBuddy、ZCode、OpenCode、Kimi、Gemini、Copilot、iFlow 或任意 ACP agent 共用一个会话列表。历史会话不是化石：点一下就复活。

[会话管理器 →](https://aiti.pw/extensions/session-manager.html)

</td>
<td width="50%" valign="top">

### 模型管理一条龙

添加向导支持目录搜索与「贴地址反向匹配」，多 key 粘性轮转、模型聚合、可用性探测（429 识别与恢复预测）、提供方余额报表。

[模型文档 →](https://aiti.pw/extensions/aiti-model-wizard.html)

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 默认「随手贴不泄密」

贴进 prompt 的 token、密钥在发送模型前变成占位符，工具执行时自动还原真值。随手贴，不泄密，原生支持中文关键词。

[安装 →](https://aiti.pw/guide/install.html)

</td>
<td width="50%" valign="top">

### 70+ 扩展，零配置

会话、git、终端、VNC、RDP、IM 渠道、隧道、语音、文档查看器、Prompt 库、用量看板……全部内置：`npm i -g` 之后工作台即就位，无需逐个安装。

[扩展注册表 →](https://aiti.pw/extensions/)

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 终端 · VNC · RDP

真 PTY 命令终端、无头虚拟屏 + 浏览器 VNC、浏览器直连 RDP 远程桌面。没有显示器，也有舞台。

[aiti-cmd →](https://aiti.pw/extensions/aiti-cmd.html)

</td>
<td width="50%" valign="top">

### IM 里遥控 AI

钉钉、飞书、微信接入工作台。人离开电脑，agent 仍在群里干活、汇报。

[aiti-channels →](https://aiti.pw/extensions/aiti-channels.html)

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 服务隧道

本地端口自动发现，一键暴露为带认证的 HTTP/HTTPS/TCP 隧道（TOTP），远程调试器一键注入。

[service-tunnels →](https://aiti.pw/extensions/service-tunnels.html)

</td>
<td width="50%" valign="top">

### 子代理舰队

一句话派活：scout、worker、reviewer、oracle 并行或流水线运行，Fleet 面板盯进度。

[aiti-subagents →](https://aiti.pw/extensions/aiti-subagents.html)

</td>
</tr>
<tr>
<td width="50%" valign="top">

### 开发血缘

git 记录改了什么，血缘记录为什么改：每行代码可归因到会话、prompt、方案与操作。可评审、可回滚、可检索。

[aiti-git-review →](https://aiti.pw/extensions/aiti-git-review.html)

</td>
<td width="50%" valign="top">

### 配置安全网

AI 或人改坏配置：有 diff 可看，一键回滚。系统本身崩了，命令行 watchdog 不依赖出问题的系统也能兜底恢复。

[aiti-configs →](https://aiti.pw/extensions/aiti-configs.html)

</td>
</tr>
</table>

**还有更多：**

- **页面注入调试（aiti-devtools）**：在任意本地 Web 应用内进行 AI 调试，带 Vite / webpack / Nuxt / Astro 插件、Inspector、类 CDP 命令集，以及连接 agent 与页面的 MCP 桥。
- **会话管理器**：跨项目 All Sessions、看板、标签、归档、全文搜索与 fork 工具。
- **队列与草稿**：排队消息编辑、导出、导入、插队；草稿保护。
- **语音输入输出**：按句朗读并高亮跟随，中文多音字感知 TTS。
- **文档查看器**：docx、xlsx、pdf、pptx 预览，就在产出它们的 agent 旁边。
- **配对、分享与文件互传**：页面、手机与 agent 之间互发消息和文件；片段分享到公网托管时自动脱敏。
- **视频工作室**：写一次 `scene.json`，AI 出片：可回放演示视频 + TTS 旁白 + 字幕。
- **用量与上下文仪表**：token 看板、提供方余额、上下文比例条。
- **Worktree、git 评审与追踪**：并行 checkout、Monaco diff 行级标注评审、AI 变更时间线。
- **配置版本化、备份、事件总线、VNC 环境、邮件、IM 渠道、文档中心**……以及另外约 40 个。

## 兼容的 Agent

支持你常用的 CLI agent，以及**任意 ACP agent**。

<p>
  <a href="https://pi.dev"><kbd>Pi</kbd></a> &nbsp;
  <a href="https://docs.anthropic.com/claude/docs/claude-code"><kbd>Claude Code</kbd></a> &nbsp;
  <a href="https://github.com/openai/codex"><kbd>Codex</kbd></a> &nbsp;
  <a href="https://cursor.com/cli"><kbd>Cursor</kbd></a> &nbsp;
  <a href="https://www.codebuddy.ai/cli"><kbd>CodeBuddy</kbd></a> &nbsp;
  <a href="https://qoder.com"><kbd>Qoder</kbd></a> &nbsp;
  <a href="https://zcode.z.ai/en/docs"><kbd>ZCode</kbd></a> &nbsp;
  <a href="https://opencode.ai/docs/cli/"><kbd>OpenCode</kbd></a> &nbsp;
  <a href="https://www.kimi.com/code/docs/en/kimi-code-cli/getting-started.html"><kbd>Kimi</kbd></a> &nbsp;
  <a href="https://github.com/google-gemini/gemini-cli"><kbd>Gemini</kbd></a> &nbsp;
  <a href="https://docs.github.com/en/copilot/how-tos/set-up/install-copilot-cli"><kbd>GitHub Copilot</kbd></a> &nbsp;
  <a href="https://iflow.cn"><kbd>iFlow</kbd></a> &nbsp;
  <kbd>+ 任意 ACP agent</kbd>
</p>

## Agent skills

仓库内置 agent skills（[skills.sh](https://skills.sh) 生态），可被 Claude Code、Cursor、Codex、pi 等 agent 直接使用：

```bash
# 从 GitHub 仓库安装（交互选择技能与 agent）
npx skills add aiti-ai/aiti-ai

# 指定技能与 agent
npx skills add aiti-ai/aiti-ai --skill ppt-deck -a claude-code
```

| Skill | 用途 / Purpose |
|---|---|
| [`ppt-deck`](../skills/ppt-deck) | 用 HTML 编写 16:9 演示文稿，导出可编辑或图片版 PPTX / Author an HTML deck and export PPTX |
| [`chinese-tts-spoken-text`](../skills/chinese-tts-spoken-text) | 中文文案转 TTS/朗读友好的口播文本（多音字消歧） / TTS-friendly Chinese copy |
| `video-authoring` | 编写 `scene.json` 演示脚本并录制确定性的演示视频 / Author scenes and record demo videos |
| `extension-ui` | 在浏览器中操作 aiti-video-studio 面板 / Operate the Video Studio panel |
| `media-transcribe` | 把音视频转写为带时间戳的文本与 `srt`/`vtt` 旁车文件 / Transcribe audio and video |
| `containers-ops` | 用 aiti-containers 排障容器（docker / podman / nerdctl） / Container troubleshooting |
| `pre-review` | 用 aiti-git-review 对 git 变更做 AI 预审 / AI pre-review of git changes |
| `model-wizard` | 搜提供商 → 填 token → 测连通 → 写 `models.json` / Model wizard |
| `model-params-fill` | 查权威参数并回填模型向导的参数面板 / Fill model parameters |
| `ui-env-setup` | 按场景选显示模式（桌面 / 无头 / 虚拟屏） / Pick the display mode |
| `windows-virtual-display` | 在 Windows 上安装/修复 IddCx 虚拟显示器 / Windows virtual display |

完整目录（位置、示例、文档链接）：[`skills/README.zh-CN.md`](../skills/README.zh-CN.md)。

npm 包也携带 `skills/` 下的独立技能，作为依赖安装 `@aiti-ai/pi-web` 后可运行 `npx skills sync` 同步。需要 `skills` CLI 支持的 Node.js 22.20+。

## 安装

**npm / npx**（Node.js ≥ 22.19.0）

```bash
npm install -g @aiti-ai/pi-web@latest
pi-web                      # 服务就绪后自动打开浏览器
npx @aiti-ai/pi-web@latest   # 不全局安装
```

**Bun**（1.4+）

```bash
bun install -g --registry https://registry.npmjs.org @aiti-ai/pi-web
bun --bun "$(command -v pi-web)"
```

**Docker**（`core` / `full` 镜像，镜像名 `aitiai/pi-web`）

```bash
docker run -d --name aiti --init -p 30144:30141 \
  -v aiti_data:/opt/aiti/data -v aiti_agent:/opt/aiti/agent \
  -v ~/my-project:/workspace aitiai/pi-web:core
# 打开 http://localhost:30144
```

**一键脚本**

```bash
curl -fsSL https://aiti.pw/install.sh | sh                  # macOS / Linux
irm https://aiti.pw/install.ps1 | iex                        # Windows PowerShell
```

**源码运行**：见[开发](#%E5%BC%80%E5%8F%91)。完整选项与系统要求见[安装指南](https://aiti.pw/guide/install.html)。

如果尚未配置模型提供方，打开**模型（Models）**面板登录或添加 API Key。Pi Web 默认监听 `127.0.0.1`。

## 文档

- **[aiti.pw](https://aiti.pw/)**：产品文档、指南与[特色功能全览](https://aiti.pw/guide/features.html)
- **[扩展注册表](https://aiti.pw/extensions/)**：全部内置扩展，按分类浏览
- **[aiti-devtools](https://aiti.pw/devtools/)**：页面注入式 AI 调试：注入 SDK、MCP 桥、IDE 插件
- **[产品矩阵](https://aiti.pw/products/)**与**[路线图](https://aiti.pw/roadmaps/master-plan.html)**
- **[ARCHITECTURE.zh-CN.md](../ARCHITECTURE.zh-CN.md)**与 **[docs/index.zh-CN.md](./index.zh-CN.md)**
- **[Releases](https://github.com/aiti-ai/aiti-ai/releases)**与[变更历史](https://aiti.pw/changelogs/)

## 为什么选 aiti？

上游 [pi-web](https://github.com/agegr/pi-web) 是很优秀的 pi 本地界面。但做一个完整的 AI 开发工作台，光有界面不够：还需要扩展运行时、围绕 git 与队列的会话工具、服务隧道、页面级调试注入，以及 AI ↔ 页面 ↔ IDE 的深度协作。上游架构留不出这些层的空间，所以本 fork 把它们做成 **70+ 个内置扩展**随包分发。

- **同一引擎，同一批会话**：引擎仍是 pi，共享 JSONL 会话与本机配置，上游文档描述的一切照常适用。pi CLI 与 pi IDE 扩展操作的是同一批会话。
- **开箱即用**：装一次就得到整个工作台；扩展声明自己需要的宿主版本（`piWeb.host`），扩展管理器会拒绝需要更新宿主的安装，预发布扩展不会悄悄弄坏旧版本。
- **不止浏览器标签页**：注入 Vite/Vue/Next/Svelte 应用的 devtools、MCP 桥、Chrome 与 IDE 扩展、Docker 镜像，让任意 AI agent 都能触达工作台窗口。

项目缘起值得一读：两个十几年的老项目——[TestAgent](https://aiti.pw/extensions/aiti-testagent.html)（Java 运行时调试工具）与 [JustDB](https://justdb.ai)（数据库 IDE）——遇上 AI 时代，日常开发搬上 pi-web，aiti 便以自己的发行版开始了。完整故事见 [aiti.pw/guide/origin.html](https://aiti.pw/guide/origin.html)。

## 配置

端口和主机名以命令行参数为准，优先于对应的环境变量。

| 参数或环境变量 | 用途 | 默认值 |
| --- | --- | --- |
| `--port <端口>`、`-p <端口>` 或 `PORT` | 服务端口 | `30141` |
| `--hostname <主机>`、`-H <主机>` 或 `PI_WEB_HOSTNAME` | 监听主机名 | `127.0.0.1` |
| `--no-open` 或 `PI_WEB_NO_OPEN=1` | 不自动打开浏览器 | 自动打开 |
| `PI_WEB_PASSWORD` | 启用浏览器密码登录；API 客户端可使用用户名为 `pi` 的 Basic Auth | 不启用认证 |
| `PI_WEB_ALLOWED_HOSTS` | 额外允许的代理或自定义主机名，逗号分隔，必须精确匹配 | 未设置 |
| `PI_WEB_IDLE_TIMEOUT_MS` | 会话空闲超时，单位毫秒；`0` 表示不因空闲关闭 | `600000`（10 分钟） |

> **远程访问**：监听非回环地址会暴露一个可执行高权限操作的 agent。在可信局域网中也应设置足够长的随机密码。密码认证不会加密连接：请通过可信反向代理提供 HTTPS，或走 VPN，绝不要用明文 HTTP 暴露到互联网。如果代理传递外部主机名，请把该名称精确加入 `PI_WEB_ALLOWED_HOSTS`。

<details>
<summary><b>完整参数参考</b></summary>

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

同一份参考也在 [aiti.pw/guide/env-vars.html](https://aiti.pw/guide/env-vars.html)。

</details>

## 随包 pi 插件

Pi Web 会在你的 pi 设置（`~/.pi/agent/settings.json` → `packages`）中声明第一方 pi 插件，并由 pi 自己的包管理器装进 pi 管理的 npm 目录（`~/.pi/agent/npm`）。首启时注册以下三个，版本由 `pi-plugins.manifest.json` 锁定：

- `@aiti-ai/pi-models-combo`——模型聚合与多 key 轮转
- `@aiti-ai/pi-git-trace`——git 中的 AI 变更追踪
- `@aiti-ai/pi-web-bridge`——pi ↔ aiti-bridge 连接

另外三个由需要它们的扩展在自己的 package.json（`piWeb.piPlugins`）中声明，扩展启用或共享依赖 reconcile 时写进同一份设置：

- `@aiti-ai/pi-cmd-log`——bash 命令全量输出记录（aiti-cmd-log）
- `@aiti-ai/pi-secret-vault`——加密密钥保管库（aiti-secret-vault）
- `@aiti-ai/pi-subagents`——子 agent 委派引擎（aiti-subagents）

声明写进 pi 设置后，pi TUI、Pi Web 会话与派生的 pi CLI 会话加载的是同一份安装：装一次，处处生效。后续启动完全跳过 npm（指纹台账使其成为 no-op）；只有 Pi Web 升级改变锁定版本时才再跑 npm。安装过程把进度流到终端，且不阻塞启动：失败（离线、registry 不可达）时声明保留，pi 下次启动重试。

provisioner 不会碰不是它添加的包条目（同名包无论版本或本地路径形式都原样保留），你用 `pi remove` 移除的条目在下次 Pi Web 升级前不会被加回。要完全关掉，设 `AITI_SKIP_PI_PLUGINS=1`；`AITI_PI_PLUGINS_REGISTRY` 可覆盖安装用的 npm registry。`@aiti-ai/pi-plan-sandbox` 仍在开发，以 `auto: false` 写入清单——想试用可手动 `pi install npm:@aiti-ai/pi-plan-sandbox@0.1.7`。`@aiti-ai/pi-secret-vault` 是可选加密持久版：由 `aiti-secret-vault` 扩展声明（清单中 `auto: false`），扩展启用时安装；它与 pi-secret-mask 二选一（同会话握手时 mask 让位）。

## 注意事项

- **版本号**：发行版带 Debian 风格构建后缀 `X.Y.Z-aiti.N`，`X.Y.Z` 是所基于的上游核心版本，`N` 是 fork 重建次数。排序按 dpkg 语义而非严格 semver（`0.22.1-aiti.2 > 0.22.1-aiti.1 > 0.22.1`；`0.22.2 > 0.22.1-aiti.3`）。
- **智能体数据**：Pi Web 默认读取 `~/.pi/agent` 下的 pi 数据，包括 `sessions/<编码后的工作目录>/<时间戳>_<uuid>.jsonl` 中的会话文件。可通过 `PI_CODING_AGENT_DIR` 指定其他 pi agent 目录。
- **文件系统访问**：Pi Web 必须能读取智能体数据目录及会话记录中的工作目录。与现有 pi 会话共用数据时，请让 Pi Web 运行在与 pi 相同的文件系统环境中。
- **共享配置**：模型面板使用 pi 的模型、设置和凭据存储，因此两种界面都能看到相关更改。已打开的会话要再次选择该模型，才会应用保存后的模型修改。
- **文件访问边界**：文件浏览器仅能访问在 Pi Web 中选择过的工作目录，以及它已识别的项目或会话根目录；它不是通用的文件系统浏览器。
- **Git worktree**：切换器何时显示、如何创建 worktree，以及删除会产生什么影响，见 [Pi Web 里的 Worktree](https://github.com/aiti-ai/aiti-ai/blob/main/docs/worktrees.zh-CN.md)。
- **HTTP/2**：同时开着很多聊天、终端或预览时，明文 HTTP 会撞上浏览器六连接上限；见 [Serving Pi Web over HTTP/2](./http2.md)。
- **代理**：服务端的模型和 API 请求会读取 `HTTP_PROXY`、`HTTPS_PROXY` 和 `NO_PROXY`。
- **集成接口**：下游应用与扩展作者可以接管会话行右键菜单、让分离任务在空闲回收后继续存活、把扩展工具调用画成网页卡片，并直接使用 pi CLI 插件。见 [Integration Hooks](./integrations.md) 与 [在 Pi Web 里使用 pi 插件](./pi-plugins.md)。

## 开发

```bash
npm install
npm run setup   # 应用 patches/ 并链接仓内 @aiti-ai/ext-shared
npm run dev
```

开发服务器运行在 [http://127.0.0.1:30141](http://127.0.0.1:30141)。

任何时候重建了 node_modules（全新 `npm install`、删除重装、或检出后从未链接过），都要重跑 `npm run setup`。`node_modules/@aiti-ai/ext-shared -> extensions/_shared` 这条链接是 git-ignore 的机器本地产物：npm 重装时会把 `node_modules/@aiti-ai/` 清空重建，缺了这条链接，即使子路径导出确实存在于 `extensions/_shared/package.json`，所有 `@aiti-ai/ext-shared/*` 导入也会在构建期报 `Module not found`。

常用检查命令：

```bash
npm test
node_modules/.bin/tsc --noEmit
npm run lint
```

日常开发时不要运行 `next build` 或 `npm run build`。它们会写入 `.next/`，可能干扰开发服务器；仅在发布流程中执行构建。

内置扩展层是本 fork 的主要增量：包契约（来源分层、`piWeb` manifest、插槽、服务、数据分层、构建与部署）见 [docs/extensions.zh-CN.md](https://github.com/aiti-ai/aiti-ai/blob/main/docs/extensions.zh-CN.md)，与上游的有意差异见 [docs/fork-divergences.zh-CN.md](https://github.com/aiti-ai/aiti-ai/blob/main/docs/fork-divergences.zh-CN.md)。开始做新功能之前，请先阅读[参与贡献](https://github.com/aiti-ai/aiti-ai/blob/main/docs/CONTRIBUTING.zh-CN.md)，了解改动范围与 PR 检查项。更多：[文档索引](https://github.com/aiti-ai/aiti-ai/blob/main/docs/index.zh-CN.md)、[国际化](https://github.com/aiti-ai/aiti-ai/blob/main/docs/i18n.md)。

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
