# @aiti-ai/aiti-extman

> 扩展管理器 —— 搜索/启停/安装/在线注册表

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 系统工具 · tags: `extension` · `manager` · `registry`

安装/更新前按扩展声明的 pi-web 版本下限（`piWeb.host`）预检：需要更新宿主的更新会被拦下，可显式「仍然安装」；绕过安装器的扩展在面板里标徽。

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-extman/` 后 reload。

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-extman.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-extman.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT
