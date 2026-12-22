# @aiti-ai/aiti-session-draft

> 新会话草稿台：在旧会话里阅读时持续收集文字与截图，浮窗/停靠/最小化常驻，准备好后直接发送或整份移交到完整新会话页。

[English](./README.md) · 简体中文

## 做什么

新会话输入框有内容时，只要你点开任意旧会话，草稿不会消失，而是被驻留。本扩展把这份驻留草稿显示成一个可以继续写的草稿台：

- **粘贴/拖入截图与文字**，旧会话始终留在眼前。
- **浮窗、停靠右栏、停靠左栏（DockStack）、最小化成小条**。
- **与其它扩展协作**：客户端服务 `aiti-session-draft` 提供 `add / open / getState / subscribe`；`aiti-msg-smart` 的「新会话」动作在草稿台可用时优先路由到这里。
- **不切页直接发送**：宿主在后台跑正常的新会话管线（preparer、模型/工具选项、服务端检查），成功后清空草稿。
- **或打开完整页**：全部文字与图片回到真正的新会话输入框，选项随便改。

草稿不是副本：它就是宿主的驻留槽 `parked-new:<cwd>`，崩溃恢复、下一个新会话输入框和本面板读写同一个对象。

## 依赖

- pi-web 提供 `pi-web.newSessionDraft` 客户端服务（本仓宿主）。
- 可选增强：`aiti-float`（拖拽/缩放/停靠）、`aiti-draft-keeper`（草稿槽）、`session-manager`（左栏 DockStack）、`aiti-ai-input`（行内联想）。

## 开发

```bash
npm run build:client   # vite build -> dist/aiti-session-draft.mjs
node tools/deploy.mjs --dev
```

## License

MIT
