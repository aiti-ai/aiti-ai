# @aiti-ai/aiti-sheet-univer

> .xlsx/.xlsm 在线预览+编辑（exceljs 数据面 + Univer 视图面）；.xls/.ods 只读预览与一键转 .xlsx

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 开发工具 · tags: `excel` · `xlsx` · `spreadsheet` · `univer` · `editor` · `file-viewer`

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-sheet-univer/` 后 reload。

依赖：aiti-editor（多编辑器仲裁宿主）；服务器端转换需 LibreOffice (soffice)。

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-sheet-univer.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-sheet-univer.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT（本扩展；exceljs MIT、Univer Apache-2.0、@e965/xlsx Apache-2.0）
