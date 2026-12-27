# @aiti-ai/aiti-word-docx-preview

> .docx 高保真只读预览（docx-preview：分页 / 页眉页脚 / 表格 / 图片 / 列表还原）

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 开发工具 · tags: `word` · `docx` · `preview` · `docx-preview` · `file-viewer`

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-word-docx-preview/` 后 reload。

依赖：aiti-editor（多编辑器仲裁宿主）。

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-word-docx-preview.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-word-docx-preview.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT（本扩展）。vendor 内的 docx-preview 为 Apache-2.0；JSZip 按 MIT 许可选项使用（见 `NOTICE` 与 `vendor/jszip.LICENSE`）。
