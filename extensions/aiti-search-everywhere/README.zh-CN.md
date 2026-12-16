# @aiti-ai/aiti-search-everywhere

> **Pi Web** 的统一搜索框 —— 居中面板里搜命令、会话与文件，`Ctrl+P`（`⌘P`）或双击 `Shift` 唤起，
> 融合 IDEA 的范围标签与 VS Code 的前缀操作符。

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建）加上对主流开发工具的调试注入（aiti-devtools）与丰富的扩展体系。

- 工作台 / 生态仓库: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 界面 · tags: `search` · `quick-open` · `command-palette` · `providers`

## 功能

- **统一入口**：`Ctrl+P` / `⌘P`（走宿主快捷键注册表，可在「键盘快捷键」里改键）或 IDEA 风格的双击 `Shift`；触屏设备双击空的输入框或空白消息区，也可用应用中心命令 `Search Everywhere`。
- **范围与前缀是同一份状态**：`>` 命令、`/` 文件、`s ` 会话、`d` 文档、`w ` 工作项（CodeHub）、`?` 帮助；范围胶囊与 `Tab` 写入的是同一个前缀。
- **Provider 是公开服务**：`aiti-search-everywhere.providers`（`register / list / subscribe`），其他扩展无需改动本包即可新增数据源。
- **最近列表**：空状态下展示最近打开过的结果，前提是对应 provider 能重新打开它们（`localStorage`，最多 8 条）。
- **键盘优先**：`↑↓` 选择、`Enter` 打开、`Tab`/`Shift+Tab` 切换范围、`Esc` 关闭。
- 查询可取消（每次按键一个 `AbortController`，200 ms 防抖），单个 provider 出错相互隔离，并丢弃过期响应。

## 开发

```bash
npm install
node tools/build-client.mjs   # client/src/*.tsx → dist/aiti-search-everywhere.mjs
node --experimental-strip-types --test client/src/*.test.mjs
node tools/deploy.mjs         # 拷贝到 ~/.pi/web{,-dev}/extensions/aiti-search-everywhere
```

## 许可证

MIT
