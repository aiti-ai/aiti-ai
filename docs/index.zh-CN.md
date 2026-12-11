# 文档索引

本仓是 [agegr/pi-web](https://github.com/agegr/pi-web) 的 fork，已长成独立发行版。下面的文档有三种来源：本仓自有、自上游派生并为本 fork 维护、以及原样保留的上游文档。第三列标明属于哪一种。

第一次接触项目？先读 [README](../README.md)，再读 [ARCHITECTURE.md](../ARCHITECTURE.md)。要贡献代码？先读 [CONTRIBUTING.md](../CONTRIBUTING.md)。

## 状态说明

| 状态 | 含义 |
|---|---|
| **Fork 自有** | 为本 fork 编写，以此为准；上游合并时应保留。 |
| **Fork 维护** | 由上游文档派生，已为本 fork 更新。fork 改动应保持最小，降低上游合并成本。 |
| **上游** | 原样复制自上游，按上游文档理解。我们只校验链接与文件路径，不校验其中描述的行为。 |

语言：英文为准。面向用户或贡献者的 fork 自有文档同时提供 `zh-CN` 对照。`ja` / `ru` 文档是上游已有译文，保持原样，不再追加新章节；不新增其他语言。

## 项目级

| 文档 | 读者 | 状态 |
|---|---|---|
| [README.md](../README.md) | 用户 | Fork 维护 |
| [docs/README.zh-CN.md](./README.zh-CN.md) | 用户（中文） | Fork 维护 |
| [docs/README.ja.md](./README.ja.md) · [docs/README.ru.md](./README.ru.md) | 用户 | 上游（仅修事实，不新增章节） |
| [ARCHITECTURE.md](../ARCHITECTURE.md) · [中文](../ARCHITECTURE.zh-CN.md) | 贡献者 | Fork 自有 |
| [CONTRIBUTING.md](../CONTRIBUTING.md) · [docs/CONTRIBUTING.zh-CN.md](./CONTRIBUTING.zh-CN.md) | 贡献者 | Fork 维护 |
| [AGENTS.md](../AGENTS.md) | 贡献者与 AI 助手 | Fork 维护 |
| [SECURITY.md](../SECURITY.md) | 所有人 | Fork 维护 |
| [CONTEXT.md](../CONTEXT.md) | 贡献者（术语表） | 上游 |

## fork 新增能力

| 文档 | 内容 |
|---|---|
| [docs/fork-divergences.md](./fork-divergences.md) | 与上游有意差异的权威清单，标注每项的实现归属。合并上游或“修正” fork 行为前必读。 |
| [docs/extensions.md](./extensions.md) | 扩展体系：来源分层、`piWeb` manifest、server/client 拆分、slots 与 services、数据分层、共享库、reconcile、开发循环、发布。 |
| [docs/release.md](./release.md) | 版本方案、发布产物、notes 政策、仅由 CI 执行的发布链与 `next` → `latest` 晋升。 |
| [docker/README.md](../docker/README.md) | 官方 `core` / `full` 镜像：快速开始、端口、卷、阶段、构建与发布。另有[中文](../docker/README.zh-CN.md)、[日本語](../docker/README.ja.md)、[Русский](../docker/README.ru.md)。 |
| [docs/docker.md](./docker.md) | 从本检出构建应用镜像并用 Compose 运行。 |

## 用户与贡献者指南

| 文档 | 主题 | 状态 |
|---|---|---|
| [docs/i18n.md](./i18n.md) | 界面语言、消息包、新增语言 | Fork 维护 |
| [docs/http2.md](./http2.md) | 用 HTTP/2 提供界面 | 上游 |
| [docs/terminal.md](./terminal.md) | 终端、shell 与扩展按键 | Fork 维护 |
| [docs/worktrees.md](./worktrees.md) · [docs/worktrees.zh-CN.md](./worktrees.zh-CN.md) | 侧栏里的 Git worktree | 上游 |
| [docs/integrations.md](./integrations.md) | 集成接口：右键菜单、会话保活、网页卡片、pi 包内的宿主扩展 | Fork 维护 |
| [docs/docker.md](./docker.md) | 自建镜像与 Compose 示例 | Fork 维护 |

## 代码分区笔记

[AGENTS.md](../AGENTS.md) 把每个代码区域映射到一篇笔记。改动哪个区域，就先读那篇笔记。

| 笔记 | 区域 |
|---|---|
| [docs/agents/sessions.md](./agents/sessions.md) | AgentSession 生命周期、fork、SSE、缓存、队列、调试面板 |
| [docs/agents/chat-transcript.md](./agents/chat-transcript.md) | 会话渲染、Markdown、工具卡、流式输出 |
| [docs/agents/session-sidebar.md](./agents/session-sidebar.md) | 会话侧栏、搜索、新会话栏、`#` 引用 |
| [docs/agents/tools.md](./agents/tools.md) | 工具预设、Chat only、codemode、MCP 策略 |
| [docs/agents/mcp-runtime.md](./agents/mcp-runtime.md) | 每会话 MCP host 与 `/mcp` |
| [docs/agents/mcp-settings.md](./agents/mcp-settings.md) | 设置 › MCP 的读取、写入与撤销 |
| [docs/agents/mcp-test-sign-in.md](./agents/mcp-test-sign-in.md) | MCP 测试与 OAuth 登录 |
| [docs/agents/mcp-add.md](./agents/mcp-add.md) | MCP 添加面板与粘贴导入 |
| [docs/agents/models.md](./agents/models.md) | 模型、提供方、凭据、`enabledModels` |
| [docs/agents/files-and-access.md](./agents/files-and-access.md) | 文件访问边界、worktree、编辑、上传 |
| [docs/agents/settings-ui.md](./agents/settings-ui.md) | 通用设置、插件与技能 |
| [docs/agents/side-sessions.md](./agents/side-sessions.md) | 侧聊 |
| [docs/agents/subagents.md](./agents/subagents.md) | 内置子代理 |
| [docs/agents/web-plugins.md](./agents/web-plugins.md) | 扩展工具与命令的网页卡片 |
| [docs/agents/client-platform.md](./agents/client-platform.md) | 快捷键、动效、移动端、终端、启动器 |
| [docs/agents/extensions.md](./agents/extensions.md) | 扩展宿主（`lib/ext/`）、slots、能力接管、路由 |
| [docs/agents/pi-plugin-web-tier.md](./agents/pi-plugin-web-tier.md) | pi-plugin 网页扩展层（维护者视角） |
| [docs/agents/service-manager-selection.md](./agents/service-manager-selection.md) | Windows 服务管理器选择 |

架构决策记录在 [docs/adr/](./adr/)，均为上游记录；本 fork 不新增 ADR——fork 级决策记录在
[docs/fork-divergences.md](./fork-divergences.md) 与 [docs/extensions.md](./extensions.md)。

## 包目录

| 路径 | 内容 |
|---|---|
| `extensions/` | 随包分发的扩展层（70+ 个包）。见 [docs/extensions.md](./extensions.md)。 |
| `packages/` | aiti-devtools 注入包（bridge、core、inject、适配器、agent connector）与共享库（secret mask/vault、TTS）。各自带 README。 |
| `pi-plugins/` | 经 pi `settings.json` 包列表接线的第一方 pi 插件。各自带 README。 |
| `integrations/` | 仓外前端：VS Code、浏览器、OpenClaw、OpenCode、DSH、桌面挂件、pi-web 桌面、relay worker。各自带 README。 |
| `docker/` | 镜像定义（`core` / `full`）、entrypoint、部署/reconcile 脚本、冒烟与 E2E 辅助。先读 [docker/README.md](../docker/README.md)。 |
| `releases/` | 最近几个版本的发布说明；更早的说明在 GitHub/Gitee Release。 |

## 维护规则

1. **新增文档必须登记到本索引**（状态与读者）。没有登记 = 没人找得到。
2. **Fork 自有文档用英文，面向用户/贡献者的同时提供 `zh-CN` 对照**，同一次改动内保持同步；不新增其他语言。
3. **上游派生文档的改动保持最小。**大段 fork 内容应放进本索引列出的 fork 自有文档，而不是塞进上游笔记。
4. **数字只在一处为准。** [docs/extensions.md](./extensions.md) 带机器校验标记 `<!-- bundled-extensions: N -->`；其他文档写“70+”，避免数字腐烂。
5. **不出现私有工作区、主机与凭据。** 本仓文档不得引用内部仓库、私有 registry、RFC1918 地址、家目录路径或安全事件叙事。
6. **`node scripts/check-docs.mjs` 在 CI 中运行**，拦截相对链接失效、反引号里的死路径、私有面模式与过期的扩展计数。改完文档先本地跑一遍。
