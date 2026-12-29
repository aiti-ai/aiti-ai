# @aiti-ai/aiti-ui-env

> 后台无头服务器 UI 调试的环境分配器 —— 4 态模式裁决新启动 MCP/应用的显示环境，Xvfb+openbox+picom+AT-SPI 虚拟屏 + VNC-on-web + RDP-on-web，Linux/Windows/macOS 三平台服务化；VNC 密码由 VNC server 自己认证（桥纯透传）

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 调试 · tags: `headless` · `xvfb` · `vnc` · `rdp` · `atspi` · `audio` · `pipewire` · `pulseaudio` · `display` · `virtual-desktop` · `noVNC` · `vnc-password`

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-ui-env/` 后 reload。

服务化（虚拟屏常驻，Linux）：

```bash
cd scripts/linux && ./setup-linux.sh && ./install-service.sh
```

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-ui-env.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-ui-env.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 音频会话（Linux，默认开）

经 `resolve` / `run` / 无头虚拟屏启动的 GUI 应用会继承用户的 PipeWire/Pulse 会话，
即使 pi-web 本身由 systemd 或 SSH 启动：

- `PULSE_SERVER=unix:/run/user/<uid>/pulse/native`
- `PIPEWIRE_RUNTIME_DIR=/run/user/<uid>`

路径按当前 uid 自动探测，只在 socket 存在时注入；父进程已显式设置的值优先。扩展启动时
也会把音频环境 hydrate 到进程 env，agent bash 会话可直接继承。开关在扩展管理器
（ExtMan）→ aiti-ui-env → 功能管理 → **音频输出（Linux PipeWire/Pulse）**，**默认开**；
关闭后不改动任何音频环境变量。

## ARGB compositor（2026-11-21）

Linux 虚拟屏在 WM 之后自动启动 **picom**（缺失时回退 compton/xcompmgr），用于 Tauri/GTK 透明字幕窗：

- 裸拉起：`--bare` / `ensureHeadless` 自动启动，按 `DISPLAY=:N` 进程级幂等
- systemd：新增 `ui-env-compositor.service`，target 的 `Wants` 引入；ExecStart 自动选 picom/compton/xcompmgr
- setup 脚本：依赖清单增加 `picom`，安装后无需手工启动
- 停止虚拟屏：`stopHeadless` 一并清理该 display 的 compositor
- 验证：`DISPLAY=:N picom --backend xrender --no-vsync` 运行后，24/32-bit Xvfb 上的 Tauri caption 透明

## 多虚拟屏（Linux）

Linux 可以同时跑多块互相独立的 Xvfb 屏。默认屏保持原行为；额外的屏来自号池
（`UI_ENV_DISPLAY_POOL`，默认 `200-207`，上限 `UI_ENV_MAX_DISPLAYS` = 4），每块屏有自己的
VNC 实例和随机端口。

- **面板**：「虚拟屏」树列出每块屏（默认屏在前）、VNC 端口；每个子项可启动/停止/打开 VNC，不再有独立显示池卡片。
- **CLI**：`ui-env displays`、`eval "$(ui-env env --display 200)"`、`ui-env run --display 200 -- <命令>`。
- **一个进程一块屏**（MCP / 测试）：`~/.pi/bin/ui-env-wrap --display auto -- <命令>`。
  优先为子进程新建一块屏、启动 VNC、透传 stdio；显示池不独占，池满时共享已有屏。退出时只停本次新建的屏；`--keep` 可保留方便查看。
- **会话级选择**：Linux 的 pi-web 输入框工具条会出现屏选择按钮（桌面端仅图标；移动端「+」网格同样只渲图标，文字「会话显示环境」由宿主标签提供，颜色区分：灰=auto、绿=真实系统桌面、靛=虚拟屏），选项为「跟随默认 / 系统桌面（真实 :1 或 Wayland）/ 各虚拟屏」；选择写入宿主会话存储；
  宿主把 `DISPLAY`/`XAUTHORITY`/`DBUS_SESSION_BUS_ADDRESS`/`XDG_RUNTIME_DIR` 注入该会话之后启动的
  bash 和 stdio MCP。pi 子进程/跨重启会话在（重新）拉起时读取绑定，因此改动在重启会话后生效。
  Windows/macOS 完全不显示该按钮，也没有显示池，仍使用单一系统桌面。

MCP 配置示例（可用 `ui-env mcp-json --name chrome-devtools --display auto` 生成）：

```json
{
  "mcpServers": {
    "chrome-devtools": {
      "command": "node",
      "args": ["/home/<用户>/.pi/bin/ui-env-wrap", "--display", "auto", "--label", "chrome-devtools",
               "--", "npx", "-y", "chrome-devtools-mcp@latest", "--isolated"]
    }
  }
}
```

多虚拟屏仅 Linux/X11；Windows/macOS 的池 API 返回 `supported: false`，会话选择器的桌面段不渲染（浏览器段所有平台可用）。

## 会话环境：桌面 + 浏览器

- 输入框工具条的「会话环境」按钮把桌面选择与浏览器选择合并：桌面段沿用多虚拟屏选择（Linux），浏览器段在所有平台可用。
- 浏览器解析优先级：会话级选择 > 全局默认 > 启动环境变量（`AITI_BROWSER` / `AITI_BROWSER_EXECUTABLE`）> 自动检测（系统 Edge → Chrome → Chromium → Playwright 自带 Chromium）。
- 「自定义 / 下载浏览器」弹窗：设置全局默认；列出系统 Edge/Chrome/Chromium、Playwright 缓存 Chromium/Firefox；用户主动点击下载 Chromium/Firefox（安装到 Playwright 缓存，下载源官方 CDN ↔ npmmirror 自适应，进度经事件总线，可取消）；添加包含名称+绝对路径+内核类型的自定义浏览器；Edge/Chrome 仅检测系统安装并提供官方下载链接。
- 生效范围：本地 pi 会话的 bash / MCP stdio（`PLAYWRIGHT_MCP_BROWSER` / `PLAYWRIGHT_MCP_EXECUTABLE_PATH`）、外部 agent CLI 的全局默认、`aiti-video-studio`（job 级浏览器）、`aiti-ppt`/`ppt-deck`。已连接的 MCP 与已运行的浏览器不迁移，下个会话/重连后生效。
- 不做启动期探测/预下载；首次使用时缺浏览器返回引导错误，由用户在弹窗里主动选择/下载。

## 许可证

MIT

