# @aiti-ai/aiti-provider-usage

> Provider 余额/配额查询 —— 17 个适配器 id（DeepSeek/OpenRouter/Z.AI/OpenCode Go/Kimi/Codex/Copilot/QwenAI Token Plan 等），会话信息面板「剩余额度」区块当前会话置顶展开，5min TTL 总览 + 手动刷新，事件驱动零轮询

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 系统工具 · tags: `provider` · `usage` · `quota` · `balance`

## 控制台会话登录（扩展点）

额度只存在于浏览器会话后的 provider（当前是 QwenAI Token Plan）不使用 API key，而是注册一个登录 provider，
由面板驱动握手：

1. 模块加载时调用 `registerUsageLogin({ id, providerName, status, start, poll })`。
   `start()` 返回 `{ verificationUrl, expiresIn, intervalSeconds }`；`poll()` 返回
   `{ status: "pending" | "ok" | "none" }`；`status()` 报告 `ok` / `login-required`。
2. 在额度适配器里，凭据不可用时抛 `loginRequired(id)`。
3. 其余无需处理：面板按注册 id 渲染一行「登录」，宿主提供 `POST /logins`、`POST /login/start`、
   `POST /login/poll`。UI 在新窗口打开授权页并按 RFC 8628 节奏轮询（服务端给的 interval、链式超时、
   5 分钟上限，无常驻轮询）。轮询成功即落盘凭据并刷新总览。

`registerUsageLogin`、`loginRequired` 及相关类型由 `lib/server/index.ts` 再导出，其他扩展也可以注册
自己的控制台会话 provider。


## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-provider-usage/` 后 reload。

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-provider-usage.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-provider-usage.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT
