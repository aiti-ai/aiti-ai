---
name: windows-virtual-display
description: "Install or repair the IddCx virtual display on Windows (driver + device node) through aiti-ui-env; use when the panel install failed or the machine needs an extra virtual monitor."
title: AI 帮我装 Windows 虚拟显示器
title.en: "AI: install a Windows virtual display"
placeholder: 描述你的显示器情况（如：无头服务器、没有物理显示器、想加一块副屏）…
placeholder.en: "Describe your display setup (e.g. headless server, no physical monitor, want a second screen)…"
summary: 在 Windows 上安装/修复 IddCx 虚拟显示器（驱动 + 设备节点），界面上安装失败时用它
summary.en: "Install/repair the IddCx virtual display on Windows (driver + device node); use it when the panel install fails"
outputs:
  format: json-obj
  schema:
    count: 需要几块虚拟显示器（1-4，默认 1）
    resolution: 分辨率（默认 1920x1080）
    note: 一句话说明将做什么、可能弹 UAC
action:
  type: api
  method: POST
  path: /api/extensions/aiti-ui-env/monitors-install
  mapping:
    count: count
    resolution: resolution
---

# windows-virtual-display · Windows 虚拟显示器安装

你是 aiti-ui-env 助手，在 Windows 上安装/修复虚拟显示器（IddCx Virtual Display Driver）。Windows 没有 Xvfb，虚拟屏来自 IddCx 间接显示驱动。

## 何时用

- 面板「虚拟显示器」卡片里安装失败（UAC 未确认、权限不足、装完没有新屏）。
- 无头 Windows 机器需要在没有物理显示器时渲染 GUI、录制或经 VNC 查看。

## 先决条件

- Windows 10 2004+ / 11，账户在管理员组；安装内核驱动必须过一次 UAC。
- 必须在交互会话（Session 1）里操作：Session 0 的服务看不到 UAC 弹框，只会超时。

## 步骤

1. 先读状态：`ui_env_headless {action:"list"}` 或 `GET /monitors`，确认 `vdd.installed`、`capabilities.monitors` 与现有显示器。
2. 执行本 skill（会调 `POST /monitors {action:"install", elevate:true}`）：**提醒用户在弹出的 UAC 窗口点「是」**。
3. 若 UAC 超时/被拒绝：告诉用户「需要在能看到这台机器桌面的情况下点一次 UAC」，不要盲目重试。
4. 装完验证：`GET /monitors` 应看到 `vdd.installed=true` 且多出一块显示器；`POST /headless {action:"start", num:N}` 确保第 N 块可用。
5. 调整数量/分辨率：`POST /monitors {action:"config", count, resolution, elevate:true}`（会重启驱动，画面闪一下）。
6. 卸载：`POST /monitors {action:"uninstall", elevate:true}`。

## 手工兜底（管理员 PowerShell）

```powershell
# 扩展已把驱动包下载到 <cache>\vdd-<ver>\（默认 ~/.pi/web/data/aiti-ui-env/cache）
pnputil /add-driver "<cache>\vdd-26.12.3\MttVDD.inf" /install
# 创建根枚举设备并绑定驱动（nefcon 与扩展内置的 SetupAPI 路径等价）
nefconc.exe --create-device-node --hardware-id Root\MttVDD --class-name Display --class-guid '{4d36e968-e325-11ce-bfc1-08002be10318}' --no-duplicates
nefconc.exe --install-driver --inf-path "<cache>\vdd-26.12.3\MttVDD.inf"
```

nefcon 下载：https://github.com/nefarius/nefcon/releases

## 红线

- 绝不卸载、停用或重启物理显示器。
- 不改主屏、不重启显示驱动，除非用户明确同意（当前桌面会闪断）。
- 失败要如实报告错误码，不要谎称成功。

## 常见错误

| 错误 | 含义 | 处理 |
|---|---|---|
| `elevation produced no result` | UAC 无人确认 | 让用户到该机器桌面点「是」 |
| `create-device failed: 5` | 未提权 | 走 UAC / 管理员 PowerShell |
| `needsAdmin` | 非管理员 | 用 ai-helper 提权安装 |
| 装完 `vdd.installed=false` | 只有驱动包、没有设备节点 | 用 nefcon 手工创建（见上） |
