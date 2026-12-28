# @aiti-ai/aiti-updater

> pi-web 的宿主升级面板——版本状态、两段式（先下载 → 再停机切换）升级与服务管理，停机窗口由独立的升级助手页面承载。

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

## 它做什么

- **版本状态**——当前 vs 最新（宿主权威的 app-update 路由，扩展自己的 npm 比较为兜底），
  附服务卡片的 up-to-date 标记。
- **两段式升级**——阶段 A 在服务持续可用时下载/构建新产物（无窗口、无停机）；阶段 B 在
  亚秒级停机窗口内完成切换（目录 rename），全程保有回滚资本。
- **服务管理**——运行形态检测（systemd 持久单元 vs 裸进程）、注册为服务、停止/重启/注销
  协助、环境变量编辑。
- **升级助手窗口**——停机窗口由独立的助手页面（隔离的编排器副本）承载，而不是面板：
  切换期间 pi-web 本体停机，观察、确认与回滚必须活过断连。

```
面板（浏览器） ──HTTP──▶ aiti-updater（pi-web 扩展） ──▶ st CLI / daemon
                                │                                │
                                ▼                                ▼
                     pi-web update --download          内置（vendored）升级核心
                     （阶段 A，服务持续可用）            （助手窗口 / 停机窗口）
```

路由为 daemon 优先（status/run/stop 与服务动词走 `st daemon call` RPC 桥；daemon 不可达时
兜底走 CLI 子进程）；SSE 与回滚直连活着的助手。

## 两段式升级

阶段 A（`POST /prefetch`）分离执行并把进度写到 `~/.svc-assistant/prefetch.json`；面板经
`GET /prefetch/events`（SSE，事件驱动——无轮询）跟随，可按精确 pid 取消。全程服务持续可用；
暂存就绪后按钮变为「安装并重启」。

阶段 B 即助手窗口：启动它，在 ARMED 页面按 **Trigger upgrade**，编排器随后停止服务、执行
暂存的 commit、验证端口并重启——并保有回退到旧目录树的回滚路径。启动是幂等的：已有一个
升级语义相同的助手在跑时直接复用，不会起第二个。

启动管线优先系统级临时单元（`sudo -n systemd-run`，远程会话安全），降级到用户管理器，最后
兜底普通分离进程。候选地址（浏览器主机 / loopback / 网卡 IP）会**从浏览器侧**二次探测，
并以「已验证可达」的可点击列表渲染在主页面；当前网络全不可达时，expose 兜底卡片给出
tunnel/portmap 选项（bore、serveo、localtunnel、cloudflared 等）。

## 服务管理

- **运行形态**——以进程 cgroup 为唯一事实：持久单元（`UnitFileState` 非空）= "service"；
  临时/会话单元或无单元 = "manual"。
- **注册服务**——从当前运行进程生成一次性 register-service config（launch/env 白名单采样、
  经 `stat` 解析 owner），走同一管线启动。
- **注册预检**——注册流程前的端口占用四方检测（`free` / `self-managed` / `conflict` /
  `bare`）。
- **服务动词**——install / uninstall / start / stop / restart / status / logs / enable /
  disable；restart 保持 CLI 恢复管线（stop → verify → start → verify）；env 编辑走
  `service.action updateenv`。
- **备份通道**——pi-web 自升级停机窗口期间，由独立的 `st` 升级页（tunnel + `?tk=`）接管
  观察与恢复。

## 配置

可选的 `<configDir>/updater-settings.json`——设置文件 > env > 探测默认值：

| 字段 | 含义 | 默认值 |
|---|---|---|
| `stCli` | service-tunnels CLI 入口路径 | 自动发现：兄弟 service-tunnels 扩展的 node_modules → webRoot node_modules → `~/workspace/service-tunnels/dist/cli.js` |
| `upgradeConfig` | launch.json 形态的升级/服务配置 | 兜底用 `/prefetch` 生成的一次性配置（`assist-upgrade.generated.json`） |
| `exposeMode` | proxy / tunnel / portmap | `proxy` |
| `upgradeGitDir` | git 形态版本比较的仓库目录 | — |
| `npmCheck` | npm 版本比较的 `{ pkgDir, pkgName, registry? }` | 从 `PI_WEB_PKG_DIR` 自动探测 |
| `piWebPort` | 版本 API 展示的端口（仅显示） | `20341` |
| `pkgDir` | 两段式更新作用的运行安装 | `PI_WEB_PKG_DIR` |
| `boreServer` | 自建 bore 服务器（tunnel 用） | `bore.pub` |

env 覆盖项：`AITI_ST_CLI`、`AITI_UPDATER_CONFIG`、`AITI_UPDATER_NPM_PKG_DIR`、
`AITI_UPDATER_NPM_PKG_NAME`、`AITI_UPDATER_NPM_REGISTRY`、`AITI_UPDATER_GIT_DIR`、
`AITI_UPDATER_EXPOSE_MODE`、`AITI_UPDATER_PIWEB_PORT`、`AITI_UPDATER_BORE_SERVER`、
`AITI_UPDATER_DEBUG`。

dev 实例（`PI_WEB_DEV_DIST=1`）改读 `updater-settings.dev.json`——dev 与 prod 共享同一数据根的
机器上，单文件会让两个实例作用到对方的服务上。

## 管理面板（浏览器 UI）

工具条 **Updater** 按钮与每次启动都打开助手卡片（service-tunnels 的 `LaunchCard`）——整个
流程的唯一窗口：版本状态、再次检查、两段式按钮（① 下载更新 / ② 安装并重启）、启动进度与
重试、助手地址、公网访问/认证网关、启动日志/终端以及停止/关闭。卡片默认浮窗，可从 ⇱
位置菜单停靠到右侧栏（也能在停靠 tab 的 ⇱ 菜单拉回浮窗）。更新控件只在 upgrade plan
下显示；restart/stop/register 计划显示同一个卡片但不带更新区。刻意不做进度步骤条、不做
运行历史：一次已结束的升级留下的陈旧 `lock.json` 曾被渲染成假进度列表。实时观察属于助手
自己的状态页。

扩展仍接管内建的 **Update** 按钮（沙箱/旧宿主走 DOM 层；原生分支消费
`aiti-updater.launch` 客户端服务），通过 `aiti-updater.launch-state` 向卡片提供启动进度，
并把助手的 "upgrade-done" 消息转发为宿主 toast，提示刷新。

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-updater/` 后 reload pi-web。

## 开发

```bash
node tools/deploy.mjs                       # 构建 client + 双实例部署 + reload
node --experimental-strip-types --test aiti-updater.test.mjs
```

## 许可证

MIT
