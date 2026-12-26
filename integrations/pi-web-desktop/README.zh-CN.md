# pi-web-desktop

**把 pi-web 变成桌面应用。** [aiti-desktop-widget](../aiti-desktop-widget) 壳（Tauri 2）之上的薄包装：解析要加载的 pi-web 实例（attach 已有实例，或用本机的 Bun/Node 在后台启动一个），并打开一个**常规应用窗口**——有标题栏、可缩放、进任务栏、可聚焦——带 pi-web 品牌图标。

```bash
node bin/pi-web-desktop.mjs                 # 主窗口：运行时自动发现实例
node bin/pi-web-desktop.mjs --url https://pi.example.com:8443/dev/
```

包装器只负责**装配**；其余各归其层：

| 事项 | 归属 |
|---|---|
| 窗口边框/尺寸/聚焦/任务栏 | 壳（`--decorations true …` app 预设） |
| 窗口/任务栏/托盘图标 | 壳 `--icon`（内置 `assets/icon-512.png`） |
| 窗口几何持久化 | 壳 `--persist-geometry true`（按窗口标题记录） |
| **本机回环**目标的托盘 | **pi-web 页面**（`lib/widget-tray.ts` 检测 `window.__TAURI__`，构建托盘 + 显示/隐藏/退出） |
| **远程**目标的托盘 | 壳 `--tray true`（通用 显示/隐藏/退出） |
| profile 探测/等待/systemd 启动 | 本包装器 |
| 主窗口的实例发现 | 本包装器（`--home` 扫描本机监听端口表，对疑似 pi-web 进程持有的端口做身份探测，从根路径重定向中提取 basePath，把验证过的实例以 端口@工作路径 命名，一键添加——绝不擅自改写 `instances.json`） |

## 主窗口（Home UI）

主窗口列出**检测到的**实例（已在运行的——一键添加为条目，命名为 端口@工作路径），以及用户自己的条目（进入/停止/编辑/删除）。添加实例只需要**名称（可留空）+ 地址**：裸端口、本机回环 URL 或远程 URL——通过身份探针、根路径重定向（基础路径）和监听进程表（工作目录）自动解析，推断值填入表单且**可修改**。列表为空时有 **启动默认实例** 按钮（启动器自带默认：端口 30141，pi-web 缺失会先安装）；本地条目未运行时按钮显示 **启动** 而非"进入"。界面双语（按浏览器语言 zh/en）；运行时缺失的安装引导屏指向 [aiti.pw/guide/install.html](https://aiti.pw/guide/install.html)，其中也包含 pi-web 本体的安装。顶栏的**登录时启动**开关会写入或移除当前用户的登录启动项（Linux XDG autostart、macOS LaunchAgent、Windows 启动脚本），登录后在后台启动本机 pi-web 服务，不打开窗口、不安装依赖；命令行等价参数为 `--install-autostart`、`--uninstall-autostart`、`--autostart-status`。

## 命令行 = 应用图标

`/usr/bin/pi-web-desktop` 软链到 shell 二进制，而 shell 在**不带任何入口参数**启动时会自动使用自己可执行文件旁边的 `app.json`——所以终端命令走的就是菜单条目同一套 app-launch 流程：窗口、托盘、返回按钮。launcher 在 shell 之外裸跑 `--home`（没有 `PI_WEB_DESKTOP_UNDER_SHELL` 标记）时会 detach 同一个 shell 然后结束，而不是起一个无界面的 home；由 shell 派生的运行则照常服务。shell 还接受 stdin 控制：`{"cmd":"quit"}` 与托盘退出走同一路径退出，`--launcher-url` 可在 stdin 导航到实例后重新注入返回启动器按钮。无论 shell 以哪种方式退出，其 launcher 子进程都会随之结束；即便 launcher 已被孤儿化，下一次交接时它也会释放单实例槽——陈旧的持有者永远不会让应用黑屏。

## 选项

完整列表见 `--help`。以上功能同样都有对应命令行参数（`--profile`、`--serve`、`--install`、`--home`、`--widget-bin` 等）。

## 打包

```bash
cargo build --release --manifest-path ../aiti-desktop-widget/Cargo.toml   # 先编译 shell 二进制
node packaging/build-desktop.mjs                                         # deb（默认）
node packaging/build-desktop.mjs --formats deb,rpm,appimage,tar.gz,zip,npm --manifest
node packaging/build-desktop.mjs --platform win32 --formats nsis --shell-bin /path/to/shell.exe
node packaging/build-desktop.mjs --platform darwin --formats dmg --shell-bin /path/to/shell  # dmg 需要 macOS
```

所有格式出自同一棵安装布局 staging 树，随后在产物旁写入 `checksums.txt` 与 `desktop.json` 更新清单。缺工具（rpmbuild、appimagetool、makensis、hdiutil）的格式跳过并提示安装方式；`--strict` 把跳过升级为失败。产物契约见 `packaging/README.md`。

deb 是薄安装器：`/usr/lib/pi-web-desktop/` 装 shell 二进制、本 launcher（`bin/`、`src/`、`package.json`）和图标；`/usr/bin/pi-web-desktop` 软链到 **shell**（见上）；菜单条目以 `--close-to-tray` 启动（关窗隐藏到托盘，托盘退出会停掉本应用启动的服务，再次点击显示已开窗口）。`Depends:` 要求 `libwebkit2gtk-4.1-0, libgtk-3-0, libayatana-appindicator3-1`；Node/Bun 与 pi-web 本体**从不捆绑**——launcher 会 attach、启动或首次安装 pi-web。

## 更新

`--update-check` 将 launcher 与 shell 与渠道清单（`https://aiti.pw/desktop.json`，可用 `--update-manifest` 或 `AITI_DESKTOP_MANIFEST_URL` 覆盖）比对，包括 pi-web/桌面兼容门槛。`--update-stage` 下载匹配产物并做 sha256 校验后放入 `<state dir>/update/`；`--update-status` / `--update-clear` 查看或清除；`--update-apply` 对 npm/bun 全局安装运行包管理器，其余形态打印确切命令。任何环节都不会自行轮询或重启。在 pi-web 侧，更新中心对**非 launcher 启动**的服务也会显示桌面行：它会探测这些同样的安装布局并持续报告版本与升级。

## 测试

```bash
cd integrations/pi-web-desktop
node --test test/*.test.mjs      # gate-all 中的 gates/check-desktop-launcher.mjs 也会运行
```

无需 GUI（分离进程测试使用 fake pi-web fixture），且套件跨平台可移植——同一组测试在 linux、windows、macOS 全部通过（平台专属用例自行跳过）。shell 自身的测试在 `../aiti-desktop-widget`（Xvfb）。

## 状态

`private: true` 已移除：launcher 以 `@aiti-ai/pi-web-desktop` 打包发布（widget 壳是可选依赖）。安装器只是一种形态：deb 携带 shell + 本 launcher，从不捆绑 Node/Bun 或 pi-web 服务端（发行版 nodejs 是依赖；机器上的 pi-web 会在首次运行时使用或安装）。范围、进度与验证见工作区仓的 `docs/pi-web-desktop-packaging-plan.md`。
