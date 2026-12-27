# @aiti-ai/aiti-drawio-selfhost

> 为 `aiti-editor` 提供自托管 `.drawio` 支持：只读预览 + 官方 draw.io 静态版可视化编辑（Apache-2.0），完全离线，无需 Docker / Java / 桌面版。

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 开发工具 · tags: `editor` · `drawio` · `diagram` · `self-hosted` · `file-viewer`

## 能力

- 打开 `.drawio` 默认进入**只读预览**（draw.io viewer：分页 / 缩放 / 图层 / 灯箱）。
- 可切「编辑」：在文件面板内运行完整 draw.io 编辑器 UI（embed 模式 + `postMessage`）。
- 保存走 aiti-editor 既有 `/save` 接口（mtime 乐观锁；409 冲突条：覆盖磁盘 / 重新加载 / 取消）。
- 外部修改通过 aiti-editor 的 `onFileChanged` 事件流实时刷新（零轮询）。
- **完全自托管**：draw.io 静态运行时（固定版本 + SHA-256 校验）由本扩展自己的 API 路由提供；`offline=1` 关闭云存储与插件；运行期无任何外网请求。
- 「打开方式」保留内置 Text Editor 可切回源码 XML 编辑（带 XML 高亮）。
- 依赖 `aiti-editor`（多编辑器 provider 宿主）。

## 安装

**不随 aiti-agent（`@aiti-ai/pi-web`）捆绑发行**：本扩展以 `@aiti-ai/aiti-drawio-selfhost` 独立发布（单发），不进 pi-web 主包、Docker 镜像与发行归档。按需在工作台内的扩展管理器（ExtMan / 应用中心）安装；或手动放到 `~/.pi/web/extensions/aiti-drawio-selfhost/` 后 reload pi-web。

- 依赖：`aiti-editor`（多编辑器仲裁宿主）。
- npm 包自带 `vendor/drawio/`；源码检出里首次需跑一次 `node tools/vendor-drawio.mjs`（下载固定官方 tag 归档、校验 SHA-256、抽取运行时子集）。

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-drawio-selfhost.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-drawio-selfhost.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

本扩展 MIT。随包的 draw.io 运行时为 Apache-2.0（`jgraph/drawio`，安装包里见 `vendor/drawio/LICENSE`；来源元数据在 `vendor/drawio.lock.json`）。
