# @aiti-ai/aiti-toolbox

> 输入区一枚按钮，浏览并调用会话可用的全部能力——内置/扩展工具、MCP 工具、skills、AI 帮助点、skills 仓库、应用中心功能——全局搜索整棵能力树，按场景把提示词放进输入框（绝不自动发送）

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 聊天增强 · tags: `toolbox` · `tools` · `mcp` · `skills` · `help-points` · `registry` · `app-center` · `composer`

## 功能

输入框工具条上的 🧰 按钮（小屏在 `＋` 面板底部动作区）打开一个浮动面板，六个页签：

| 页签 | 内容 |
|---|---|
| 工具 | 内置工具（bash/read/edit…）+ 扩展注入的 `aiti_*` 工具，状态点区分启用 / 未启用 / 仅脚本可调 |
| MCP | 按 server 分组的 MCP 工具树；配置里有但没连上的 server 标 off |
| Skills | pi skills（全局 / 项目 / npm 安装），含「已禁用模型调用」标记与安装来源 |
| 帮助点 | aiti-helper 聚合的各扩展声明式 skills，按归属扩展分组 |
| 仓库 | 双数据源一个搜索框：skills.sh（搜索 + 任意源安装：GitHub 仓库 / `owner/repo@skill` / npm 包 / 任意 URL，按包预览 SKILL.md 手册）与 MCP 官方仓库（registry.modelcontextprotocol.io，远程 server 一键接入） |
| 功能 | 内嵌应用中心原界面（分类 chips、图标卡片网格、开关视图） |

**全局搜索**：顶部搜索框跨全部六个页签同时检索，结果为一棵完整树（页签 → 分组 → 条目），每一级显示「命中数/总数」徽章；命中枝自动展开，零命中枝置灰折叠但保留可见——一眼看清哪个分类有货。

**调用动作**按场景组装提示词放进输入框——追加到现有草稿，不清空、不发送：

- 已启用工具 → `调用 bash：`
- 未启用工具 → `请先启用 … 工具，然后调用它完成：`
- 已禁用模型调用的 skill → `请参照 <SKILL.md 路径> 完成任务：`（AI 读手册照做）
- 帮助点 → 直接唤起 AI Helper 弹窗并预选该帮助点
- 仓库条目（未装）→ 不安装直接用（`npx -y skills use`）/ 安装并使用 / 直接安装（global / project scope）
- 仓库条目（已装）→ `使用 skill <名称>：`
- MCP 仓库条目（未接入）→ 接入（走宿主 add 通道）/ 参照接入；远程 server 无认证字段时可一键写入 mcp.json，需要认证字段的提示到「设置 › MCP」添加
- MCP 仓库条目（已接入）→ 复制名称 / 复制 URL

「复制名称」复制注册名供他处引用。详情区展示描述、参数 schema 表、SKILL.md 正文（按需加载）、安装来源。

## 软依赖

未装 `aiti-helper` / `aiti-app-center` 仅对应页签降级（空态说明缺什么）；无活会话时工具/MCP 页签回退为已配置内置工具清单。浮动面板走 aiti-float 契约（拖拽 / 缩放 / 持久化 / 小屏全屏），未装 aiti-float 时居中兜底。全部数据来自宿主现成 API 与跨扩展服务——本扩展零服务端逻辑。

## 开关

扩展管理器 → 工具箱 → 「显示工具箱按钮」（`toolbox.show`）。

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-toolbox/` 后 reload。

## 构建 / 部署

```bash
npm install
node tools/build-client.mjs
node tools/deploy.mjs
```

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-toolbox.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-toolbox.html>
- 扩展注册表: <https://aiti.pw/extensions.html> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT
