# @aiti-ai/aiti-hotkeys

> Pi Web 的默认键位包 + 快捷键管理器 —— 键位写在 `package.json` 里由宿主注册表分发；另提供改键/录制/冲突/启停面板、`mod+/` 速查浮层，以及"始终显示当前键位"的控件 tooltip

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 系统工具 · tags: `shortcuts` · `keybindings` · `hotkeys` · `registry` · `chord` · `manager` · `tooltip`

## 能力

- **默认键位**：写在 `package.json` 的 `piWeb.keybindings`，随客户端清单下发——**首帧生效**，不用等扩展 bundle。
- **管理器**：动作树 + 搜索（按动作名或键位）、录制（一次组合键；1.2 秒内再按一段成 chord）、恢复默认、单条停用、全局开关、冲突分组、导入导出，且应用前先给逐动作 `旧键 → 新键` 差异预览。纯修饰键手势（如 Search Everywhere 的双击 `Shift`）无法写成 chord，在对应动作行上以虚线只读胶囊展示，不可录制/改键。
- **速查浮层**：`mod+/`（焦点不在文本框时 `?`）列出**此刻真会触发**的键位——宿主先求值 `when`，所以不会显示按不出来的键。
- **tooltip 联动**：给任意元素加 `data-aiti-shortkey="<动作 id>"`，当前键位自动拼进 `title`，改键/停用/扩展热重载后即时更新。
- **给所有扩展的注册表**：键位可声明（清单）也可运行时注册；匹配、守卫、chord、平台差异、用户层全部由宿主负责。

## 键位

| 键位（macOS / Windows·Linux） | 动作 | 来源 |
| --- | --- | --- |
| `⇧⌘M` / `Ctrl+Shift+M`，或 `⌥⌘M` / `Ctrl+Alt+M` | 打开模型选择器 | 本扩展 |
| `⌥⌘C` / `Ctrl+Alt+C` | 压缩上下文 | 本扩展 |
| `⌘/` / `Ctrl+/`，或 `?`（无文本焦点） | 快捷键速查 | 本扩展 |
| `⇧⌘A` / `Ctrl+Shift+A`（或 `⇧⌘P` / `Ctrl+Shift+P`，Firefox 除外） | 打开应用中心（命令目录） | 本扩展 |
| `⌘B` / `Ctrl+B`，或 `Alt+1` | 开合侧栏 | 本扩展 |
| `⌘J` / `Ctrl+J`（Firefox 除外），或 `⌥⌘J` / `Ctrl+Alt+J` | 开合右侧面板 | 本扩展 |
| ``⌘` `` / ``Ctrl+` ``，或 `Alt+F12` | 打开终端 | 本扩展 |
| `⌘,` / `Ctrl+,`，或 `⌥⌘S` / `Ctrl+Alt+S` | 打开设置 | 本扩展 |
| `⌘K ⌘S` / `Ctrl+K Ctrl+S`，或 `⌥⌘K` / `Ctrl+Alt+K` | 快捷键管理 | 本扩展 |
| `/`（无文本焦点） | 聚焦输入框 | 本扩展 |
| `⌃⌥N` / `Ctrl+Alt+N` | 新建会话 | 宿主默认层 |
| `Esc` | 停止当前运行 | 宿主默认层 |

## 声明自己的键位

```json
"piWeb": {
  "protocol": "1.0",
  "extensions": [{ "id": "my-ext", "entry": "./index.ts" }],
  "keybindings": [
    { "command": "composer.openModelSelector", "key": "mod+shift+m",
      "when": "!terminalFocus && !dialogOpen", "title": "i18n:kb.selectModel" }
  ]
}
```

- `key` 全平台生效，`mac` / `win` / `linux` 覆盖；`mod` = macOS ⌘、其余 Ctrl；`[KeyM]` 是物理键；两段键用空格分隔。
- `command` 是宿主动作（`composer.*` / `core.*`）或本扩展自己的 `ext.<id>.*`。
- `when` 是上下文布尔表达式，支持比较（`platform == mac`、`dialogOpen > 0`）；未知标识符按 false。

运行时：`ctx.actions.define({ id, title, category, run })`、`ctx.keybindings.register({ command, key, when })`。
读/管理：`pi-web.keybindings`（`label`、`active`、`snapshot`、`document`、`save`、`defaults`、`removalFor`）与 `pi-web.actions`（`list` / `run` / `subscribe`）。

## 说明

- 用户改键存在 `~/.pi/agent/pi-web-bindings.json`；停用本扩展会撤掉它声明的默认键位，但你的改键仍在。
- macOS 的 Option 会把字符变成 `µ` 或死键（此时按物理键判定）；Windows 的 AltGr 等同 Ctrl+Alt，只按字符判定，绝不吞真实输入。
- `localStorage["pi-web:keybindings-debug"] = "1"` 后每次按键都会打印候选与命中原因。

## 开发

```bash
npm install
node tools/build-client.mjs   # client/src/*.tsx → dist/aiti-hotkeys.mjs
node tools/deploy.mjs         # 拷贝到 ~/.pi/web{,-dev}/extensions/aiti-hotkeys 并热重载
```

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-hotkeys/` 后 reload。

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-hotkeys.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-hotkeys.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT