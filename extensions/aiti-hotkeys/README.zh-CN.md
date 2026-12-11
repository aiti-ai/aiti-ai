# aiti-hotkeys —— 默认快捷键包

在 `package.json` 的 `piWeb.keybindings` 里声明 Pi Web 的默认快捷键。宿主的快捷键注册表
（`lib/ext/keybindings.ts`、`lib/ext/keybindings-runtime.ts`）从扩展清单读取，因此：

- **首帧就生效**——不用等扩展自己的代码加载；
- **停用扩展即撤键位**；
- 用户可以在注册表里改键，改键数据存在宿主，停用本扩展也不会丢。

## 键位

| 键位（macOS / Windows·Linux） | 动作 | 生效范围 |
| --- | --- | --- |
| `⌘⇧M` / `Ctrl+Shift+M` | 打开模型选择（`composer.openModelSelector`） | 不在终端、不在模态层之上 |

输入框里的 `/model` 依然可用，这个键只是同一个动作的免打字入口。

## 键位怎么声明

```json
"piWeb": {
  "protocol": "1.0",
  "extensions": [{ "id": "aiti-hotkeys", "entry": "./index.ts" }],
  "keybindings": [
    {
      "command": "composer.openModelSelector",
      "key": "mod+shift+m",
      "when": "!terminalFocus && !dialogOpen",
      "title": "i18n:kb.openModelSelector"
    }
  ]
}
```

- `key` 对三平台生效；`mac` / `win` / `linux` 可单独覆盖；
- `mod` = macOS 上 ⌘、其余平台 Ctrl（一份写法覆盖三平台）；
- `[KeyM]` / `[Slash]` 是物理键（键盘布局把字母挪走时的逃生门）；
- 两段键用空格分隔（`ctrl+k ctrl+s`）；
- `when` 是上下文布尔表达式（`composerFocus`、`terminalFocus`、`dialogOpen`、`agentRunning`、
  `mobile`、`platform`…），支持比较：`platform == mac`；
- `command` 必须是宿主动作（如 `composer.openModelSelector`）或本扩展自己的 `ext.aiti-hotkeys.<name>`。

## 停用与改键

- 在扩展管理里停用本扩展 → 默认键位一起消失；
- 用户覆盖存在宿主绑定文件里（完整安装为 `~/.pi/agent/pi-web-bindings.json`），
  停用本扩展不影响这些覆盖；管理面板是本扩展的 client 部分。

## 说明

- 任何扩展都可以在 `piWeb.keybindings` 里声明自己的键位，或在运行时用
  `ctx.keybindings.register()` 注册；
- 注册表是唯一的键盘监听（输入框自己的菜单键除外）：宿主原先针对 `Esc` / `Ctrl+Alt+N`
  的私有监听已并进注册表。