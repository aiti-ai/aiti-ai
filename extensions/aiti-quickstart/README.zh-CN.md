# @aiti-ai/aiti-quickstart

> 空白态引导扩展——新建会话欢迎页 widget（上手步骤 / 快捷操作 / 任务运行时 / 示例提示词，走宿主 newSessionWidgets 插槽可 ⚙ 自定义）+ 左栏 DockStack v2 工作区获取 Hub（Git 克隆 / 上传压缩包 / 本地目录 / 新建）+ 内置 demo 项目（第 6 项 / 无工作区首屏：查找或释放五子棋与扩展样板间到 ~/Documents/aiti-projects）

欢迎页的 **快捷操作 / Shortcuts** 卡会列出输入框快捷键及其实时键位，含 `Shift Shift` 打开全局搜索。

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 会话与项目 · tags: `quickstart` · `onboarding` · `guide` · `welcome` · `new-session-widgets` · `demo-projects` · `get-started`

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-quickstart/` 后 reload。

软依赖（缺席自动降级）：session-manager（上传工作区复用）、aiti-event-bus（clone 进度帧）、aiti-model-wizard（配置模型深链）。内置 demo 下载走 justget（缺失时 fetch 回退），解压依赖 yauzl。

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-quickstart.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-quickstart.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT
