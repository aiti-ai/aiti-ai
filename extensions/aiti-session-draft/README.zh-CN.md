# @aiti-ai/aiti-session-draft

> 新会话面板：在旧会话里阅读时持续收集文字与截图，浮窗/停靠/最小化常驻，准备好后后台发送或整份移交到完整新会话页。

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 聊天增强 · tags: `draft` · `new-session` · `composer` · `pad` · `dock`

## 做什么

新会话输入框有内容时，只要你点开任意旧会话，草稿不会消失，而是被驻留。本扩展把这份驻留草稿显示成一个可以继续写的新会话面板：

- **粘贴/拖入文字与截图**（Ctrl+V、粘贴按钮或拖放），或用工具条按钮选图片/附件，旧会话始终留在眼前（最多 10 张图，单张 10 MB）。附件会像消息框一样上传到项目的 `.pi-attachments`，并以 @文件 形式回到草稿。
- **浮窗、停靠右栏、停靠左栏（DockStack）、最小化成小条**；刷新后能回到原来的形态与内容。✕ 关闭窗口（草稿仍驻留），– 最小化成小条。
- **新建时打开面板**（默认开，也可在 ExtMan 的 feature 里改）：新建会话动作默认打开新会话面板（仅大屏生效，小屏新建直接回到普通新会话页）；关掉后新建按钮回到普通新会话页。手动打开面板和其它动作不受影响。
- **新建并继续**（`Ctrl/Cmd+Enter`）：宿主在后台跑正常的新会话管线（preparer、composer gate/hooks、模型/工具选项、服务端检查），成功后清空草稿；新会话面板保持打开、空着等下一条。
- **新建并切换**（`Ctrl/Cmd+Shift+Enter`）：打开真正的新会话页并在那里自动提交草稿，回复立即可见。
- **回首页**：全部文字与图片回到真正的新会话输入框，选项随便改。
- **选中内容**：把选区发给「新会话」（aiti-msg-smart）时，也会加入这里。
- **顶部工作区 / 选项栏**：顶部是工作区下拉（只用欢迎页的下拉选择，不带「上传工作区」和分支选择器）；下方选项栏直接复用宿主欢迎页的控件调整模型、推理、后端和「重启不中断」，改动随草稿持久化，宿主创建新会话时按同一套解析规则生效（草稿未改动时继承当前屏幕上的会话）。

草稿不是副本：它就是宿主的驻留槽 `parked-new:<cwd>`，崩溃恢复、下一个新会话输入框和本面板读写同一个对象。

## 契约

- 宿主客户端服务 `pi-web.newSessionDraft`：`get / write / add / openAt / clear / subscribe / openFullPage / sendAndSwitch / sendInBackground / getOptions / subscribeOptions / getWorkspaces / subscribeWorkspaces / capabilities`。
- 扩展客户端服务 `aiti-session-draft.pad`：`add / open / openFor / getState / subscribe` —— 其它扩展（如 aiti-msg-smart 的「新会话」动作）把收集到的内容路由到这里。
- 输入面标记 `data-composer-surface="aiti-session-draft"`：aiti-ai-input 的候选条与 ghost text 锚定到聚焦的新会话面板输入框。
- 纯客户端扩展：不注册服务端 hook；发送全走宿主服务，不绕 preparer 与检查。

## 依赖

- pi-web 提供 `pi-web.newSessionDraft` 客户端服务（本仓宿主）。
- 可选增强：`aiti-float`（拖拽/缩放/停靠）、`aiti-draft-keeper`（草稿槽）、`session-manager`（左栏 DockStack）、`aiti-ai-input`（行内联想）。

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-session-draft/` 后 reload。

## 开发

```bash
npm run build:client   # vite build -> dist/aiti-session-draft.mjs
node tools/deploy.mjs --dev
```

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-session-draft.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-session-draft.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT
