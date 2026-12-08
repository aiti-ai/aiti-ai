# 与上游的差异

本页是“有意区别于上游 [agegr/pi-web](https://github.com/agegr/pi-web) 的行为”的权威清单。合并上游之前、觉得某处“和上游不一样所以是 bug”之前、要动这些区域之前，先读本页。

没有列在这里的差异，按 bug 或未记录变更处理，先查清原因。`scripts/check-upstream-merge.mjs` 与组件侧的守卫测试（`AppShell.topbar-dedup`、`ChatInput.composer-shrink-chain`、`ChatInput.mobile-send`）保护的就是历史上被上游合并改坏过的区域。

## 1. 发行与打包

| 差异 | 位置 |
|---|---|
| npm 包名是 `@aiti-ai/pi-web`，界面上是 AITI Web 品牌；身份集中在 `package.json` 与 `app/`。 | `package.json`、`app/layout.tsx` |
| 主包内置扩展层：`extensions/` 下 70+ 个包首启即加载，无需逐个安装。上游只有 web plugin 与卡片，没有这一层。 | `extensions/`、[docs/extensions.md](./extensions.md) |
| 仓内冻结的 `demo/` 已移除，在线演示是独立仓库；每次合并上游都要再删一次上游的 `demo/`。 | `AGENTS.md`（Architecture） |
| Docker 提供 `core` / `full` 两个变体，由 `docker/Dockerfile.core` / `Dockerfile.full` 构建；entrypoint 按阶段拉起 pi-web、bridge、GUI/VNC、ASR 与终端。上游的根 `Dockerfile` 保留，用于最小自建镜像。 | `docker/`、[docker/README.md](../docker/README.md) |

## 2. 版本与发布

- 版本号是 `X.Y.Z-aiti.N`：`X.Y.Z` 是所基于的上游核心版本，`N` 是 fork 重建序号。排序按 dpkg 语义而非严格 semver；裸 `X.Y.Z` 会被 `scripts/release-tag.mjs` 拒绝。
- 发布说明在 bump 版本**之前**写好并经用户确认，含中英双语 Highlights（`### 中文` + `### English`）。缺少确认标记时 `scripts/release-tag.mjs` 拒绝打 tag。
- 发布只走 CI，且分步：npm 先发 `next` dist-tag，Docker 推送不带 `latest`，GitHub Release 以 `--latest=false` 创建；最后由 `promote-release.yml` 统一把 npm、Docker、GitHub Release 的 `latest` 移过去。上游是直接发 `latest`。
- 公开面发布说明不写安全事件、泄露主机、撤版或漏洞细节。见 [docs/release.md](./release.md)。

## 3. 扩展运行时

扩展宿主（`lib/ext/`）是 fork 新增，上游没有等价物。

| 差异 | 位置 |
|---|---|
| 扩展按多来源加载——user、extra、dev、pi-plugin、bundled——仲裁先比版本号，再按 `user > extra > dev > pi-plugin > bundled`。 | `lib/ext/registry.ts`、`lib/ext/data-dir.ts` |
| 扩展在 `package.json` 的 `piWeb` 里声明自己（`protocol`、`extensions`），取代旧的 `aitiExtProtocol` 字段（仍作为回退接受）。 | `lib/ext/pi-web-manifest.ts`、`lib/ext/protocol.ts` |
| 客户端渲染宿主插槽，扩展通过 `ctx.registerItems(...)` 注册；`ui.provides` 可接管内置界面（`session-delete`、`session-agent-source`、`queue-panel`）。 | `lib/ext/types.ts`、`components/ExtSlots.tsx` |
| 服务端扩展有三层数据目录——`ctx.configDir`、`ctx.stateDir`、`ctx.cacheDir`；`ctx.dataDir` 已移除，访问即抛。 | `lib/ext/types.ts`、[docs/extensions.md](./extensions.md) |
| `extensions/_shared/` 是 `@aiti-ai/ext-shared` 的源码；首启 reconcile 把各扩展依赖的并集装进 `<webRoot>/node_modules`，再链接进 `extensions/`。 | `extensions/_shared/`、`bin/bundled-extensions-reconcile.js` |
| 已安装 pi 包通过 `piWeb` 声明的网页扩展构成 pi-plugin 层（只读发现，不做安装）。 | `lib/ext/pi-plugin-tier.ts`、[docs/agents/pi-plugin-web-tier.md](./agents/pi-plugin-web-tier.md) |

## 4. 由 fork 接管的界面

| 差异 | 归属 |
|---|---|
| 自绘顶栏与移动端工具栏；去重后的顶栏与移动端前置动作是 fork 行为（守卫测试固定）。 | `components/AppShell.tsx` |
| 移动端 composer v4：收缩链、微信式发送、移动键盘处理（守卫测试固定）。 | `components/ChatInput.tsx` |
| 会话管理基本由 `session-manager` 扩展接管：看板、标签、归档、全文搜索、fork 工具，以及通过 `ui.provides: session-delete` 的“先归档再删除”。声明该能力后侧栏隐藏内置控件。 | `extensions/session-manager/` |
| 侧栏 dock 是共享契约：`SidebarContentDock` + `aiti-float` 的 dock-stack 服务；折叠状态按浏览器持久化并同步到服务端。 | `extensions/session-manager/`、`extensions/aiti-float/` |
| 草稿、队列编辑与 prompt 历史都是扩展（`aiti-draft-keeper` 拥有 composer 契约 v2，`queue-keeper` 拥有队列面板），不在核心。 | `extensions/aiti-draft-keeper/`、`extensions/aiti-queue-keeper/` |
| 提供方显示名与排序是 fork 数据，不是上游标签。 | `lib/provider-listing*.ts`、`extensions/aiti-model-wizard/` |
| 扩展弹窗遵循浮动契约（`data-ext-float`），右上角按钮簇（`data-ext-corner-group`）由框架注入。 | `extensions/aiti-float/`、`extensions/aiti-helper/` |

## 5. 智能体、模型与会话

- 多智能体后端：Claude Code、Codex、Cursor、CodeBuddy、Qoder、ZCode、OpenCode、Kimi、Gemini、Copilot、iFlow 等，CLI 与 ACP 双驱动，外加自定义 Agent 注册中心（`extensions/aiti-*-agent/`、`aiti-acp-agent`、`aiti-custom-agent`）。
- 子代理舰队与统一登录/凭据界面是扩展（`extensions/aiti-subagents/`、`aiti-agent-manager/`）。
- 中断会话的重启恢复是 fork 能力（`extensions/aiti-recovery/`）。
- 会话用量、提供方配额与余额报表是扩展（`aiti-ai-usage`、`aiti-provider-usage`、`aiti-ai-schedule`）。
- `pi-models-combo` 插件提供模型聚合与多 key 轮转，由 `pi-plugins.manifest.json` 预置，不是上游内容。

## 6. 页面注入、桥与 IDE 集成

- `packages/aiti-devtools-*` 提供页面注入调试层：FAB/HUD、八域类 CDP 命令集、Inspector 与 MCP 桥。浏览器扩展、VS Code 扩展、OpenClaw、OpenCode、DSH 前端在 `integrations/`。
- 独立桥（`packages/aiti-bridge`）与 pi 连接器（`packages/aiti-devtools-pi`）让任意 MCP 客户端能操作页面；上游两者都没有。

## 7. 运维与平台

| 差异 | 归属 |
|---|---|
| 事件总线：页面/会话事件走 `aiti-event-bus` topics，服务端过滤并有加载优先级保障；不允许兜底 SSE。 | `extensions/aiti-event-bus/` |
| 服务隧道：端口发现、虚拟主机代理、隧道、认证/TOTP 与自暴露。 | `extensions/service-tunnels/` |
| 配置版本化与崩溃自检、备份、更新都是扩展。 | `aiti-configs`、`aiti-backup`、`aiti-updater` |
| VNC UI 环境、邮件、IM 渠道、文档中心都是扩展。 | `aiti-ui-env`、`aiti-mail`、`aiti-channels`、`aiti-doc-center` |

## 8. 保持与上游一致的部分

- pi 引擎、会话 JSONL 格式、配置文件与凭据都与 pi CLI 共用。为 CLI 写的扩展在本仓必须表现一致；显示问题在 web 客户端修，不得给扩展 API 加 pi-web 专有字段（唯一例外是网页卡片协议，[ADR 0008](./adr/0008-web-plugins.md)）。
- ADR `0001`–`0009` 是上游记录。fork 级决策记录在本页与 [docs/extensions.md](./extensions.md)。
- `docs/agents/` 是上游代码分区笔记加 fork 补丁。当上游笔记与代码/本页冲突时，以代码和本页为准，更新笔记而不是保留过期描述。
