# @aiti-ai/aiti-onlyoffice

> .docx/.xlsx/.pptx 完整保真预览+编辑（OnlyOffice DocumentServer Docker 后端）。AGPL 社区版，feature 默认关

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 开发工具 · tags: `word` · `excel` · `powerpoint` · `onlyoffice` · `editor` · `docker`

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-onlyoffice/` 后 reload。

1. 启动 DocumentServer——两种等价方式：
   - **界面内（推荐）**：直接用「Word（OnlyOffice）」打开任意 `.docx`。后端未运行时视图会显示引导面板，带「一键启动」按钮：它把精确的 `docker run` 参数（镜像、`127.0.0.1:8802:80`、数据/日志卷、含 JWT secret 的 `--env-file`、`--restart unless-stopped`）预填进容器扩展的运行表单，所有字段仍可修改，DocumentServer 就绪后原地打开编辑器。
   - **命令行**：`scripts/onlyoffice-up.sh`（同样参数；Docker，常态 ~2G 内存）。
   已存在同名但已停止的容器会被识别并直接启动（不重建）；JWT secret 落在 `<数据目录>/aiti-onlyoffice/config/{jwt-secret,container.env}`（0600），不进浏览器。
2. 扩展管理器 → aiti-onlyoffice → 功能 → 勾选「启用 OnlyOffice」并刷新页面（上述一键启动以 feature 已启用为前提）。

依赖：aiti-editor（多编辑器仲裁宿主）+ Docker + aiti-containers（一键启动用）。

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-onlyoffice.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-onlyoffice.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT（本扩展）。OnlyOffice DocumentServer 本身为 AGPL-3.0，以独立容器运行、由你自行拉取与托管——不随本包分发。
