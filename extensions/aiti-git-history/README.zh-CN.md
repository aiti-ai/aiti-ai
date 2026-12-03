# @aiti-ai/aiti-git-history

> Git 历史浏览器——提交列表（消息/作者/路径/pickaxe 过滤）、文件历史（`--follow` 重命名跟随）、视口分段 blame、两版本对比、reflog 安全出口（revert / reset-soft；刻意不提供 `--hard`）。所有读写走 aiti-git-ops 共享引擎——本扩展是纯客户端 UI。

[English](./README.md) · 简体中文

## 关于 aiti

**aiti** 生态的一员——基于 [pi](https://pi.dev) 的个人 AI 开发工作台：
**aiti-agent**（基于 [pi-web](https://github.com/aiti-ai/aiti-ai) 的自托管 Web 工作台）+ 主流开发工具的调试注入 + 丰富的扩展系统。

- 工作台与 monorepo：<https://github.com/aiti-ai/aiti-ai>
- 站点：<https://aiti.pw>

分类：系统工具 · 标签：`git` · `历史` · `blame` · `reflog`

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）内置——在应用内扩展管理（ExtMan / 应用中心）启用。依赖 **aiti-git-ops** 引擎扩展（软依赖；缺席时页面显示引导空态）。

手动安装：将本包放到 `~/.pi/web/extensions/aiti-git-history/` 并 reload pi-web。

## 文档

- 文档（中文）: <https://aiti.pw/extensions/aiti-git-history.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-git-history.html>
- Extension registry: <https://aiti.pw/extensions.html> · machine-readable <https://aiti.pw/extensions.json>

## 许可

MIT
