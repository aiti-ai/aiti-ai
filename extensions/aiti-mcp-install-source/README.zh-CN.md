# @aiti-ai/aiti-mcp-install-source

> MCP 安装源——探测 npmmirror/npmjs 并选择更快的源，向 MCP 服务条目注入 npm 与 Playwright CDN 环境变量

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 服务端引擎 · tags: `mcp` · `install-source` · `npm` · `playwright` · `china`

## 功能

- 并发探测 `registry.npmmirror.com` 与 `registry.npmjs.org`（2.5s 超时），选更快的源并缓存 10 分钟。
- 尊重显式配置：`AITI_MCP_MIRROR=cn|official`、`AITI_MCP_NPM_REGISTRY`、`NPM_CONFIG_REGISTRY` / `npm_config_registry`、`AITI_PLAYWRIGHT_DOWNLOAD_HOST` / `PLAYWRIGHT_DOWNLOAD_HOST`。
- 声明 capability `mcp.install-source`（`provides`）并以服务 `aiti-mcp-install-source.mcp.install-source` 提供实现：`resolve()` 返回镜像配置；`apply(server, install)` 为 npm 类 MCP 服务器注入 `npm_config_registry`，为 Playwright 条目额外注入 `PLAYWRIGHT_DOWNLOAD_HOST` 与下载超时。宿主消费方按能力名解析生效的 provider。
- HTTP API：`GET /api/extensions/aiti-mcp-install-source/profile[?refresh=1]`、`POST /api/extensions/aiti-mcp-install-source/apply`（body `{ server, install? }`）。

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-mcp-install-source/` 后 reload。

## 测试 / 部署

```bash
npm test
node tools/deploy.mjs
```

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-mcp-install-source.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-mcp-install-source.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT
