# aiti-ui-env 扩展（部署目录直改指南）

## 结构
- 运行时文件平铺在本目录根（index.ts / core.cjs …，宿主 loader 按相对路径加载——**禁手改运行时平铺文件**，改 src/ 再 build）
- `src/` 源码（client/src + 服务端 ts/cjs）· `dist/` 构建产物（禁手改）· `tools/` 构建/部署脚本
- npm 包形态的扩展：本目录 package.json 含 version 与 aitiConfigs 声明

## 小改现场流程（改文案/样式/小逻辑）
1. 改 `src/` 下对应源码
2. `node tools/build.mjs`（client 有构建产物的扩展；纯服务端改动跳过）
3. `curl -X POST http://127.0.0.1:3001/api/extensions/reload`（dev；prod 3002；外部经 nginx 带 basePath：/dev、/mac、/mdev、/win、/wdev → `/xxx/api/extensions/reload`）
4. 浏览器刷新页面验证

## 大改回源码仓
- 源码仓：`extensions/aiti-ui-env/`（git 管理，deploy 同步回本目录）
- 改完在源码仓跑 `node tools/deploy.mjs`（或仓库根 `node scripts/deploy-all.mjs --only aiti-ui-env`）

## 数据目录（数据分层：config / cache）
- `ctx.configDir` 根级 = 配置与关键小状态（aiti-configs 备份范围；小、珍贵、人可读）
- `ctx.cacheDir`（= `<configDir>/cache/`）= 可删缓存：db/venv/日志/大文件；rm -rf 后扩展下次访问自动重建
- `ctx.dataDir` 已移除（访问即抛）——新代码禁用
- 本扩展白名单（永不为 cache 的配置文件）见 package.json `aitiConfigs.configFiles`

## 红线
- 禁轮询（setInterval 拉取）；需要等待用事件/回调/SSE（桥的 SSE、aiti-event-bus topics）
- 禁重启生产服务（pi-web 3002 等 restart 须用户明确同意）
- 禁手改 dist/ 与运行时平铺文件；跨扩展通信走 ctx.services（禁 globalThis.__ext 直穿）
- 服务端：SQLite 一律 WAL + 分批小事务（批间 setImmediate 让步）；禁 execFileSync 调 >1s 外部程序；>8MB 文件禁同步读

## 虚拟屏进程托管（survivor wrapper，2026-11-23 定）

- 虚拟屏全栈（Xvfb / dbus-daemon / at-spi / WM / tint2 / compositor / x11vnc / vnc-bridge / rdp-bridge）统一经 `lib/env.ts` 的 survivor 启动器拉起：探测到 user manager bus（`/run/user/<uid>/bus` + `systemd-run`）→ transient user unit（`systemd-run --user --unit=ui-env-<name>-<rand> --collect --setenv=… --`），每个组件独立 cgroup，**pi-web restart（KillMode=control-group）不再误杀**；无 systemd 环境回退 detached `sh -c`。
- shLine 一律**前台 exec 语义**（`exec <bin>`），活性归 detached sh（bare）或 systemd（unit），绝不归 pi-web；unit 模式下 pid 记账用 `systemctl --user show -P MainPID` 回填（一次性短重试，非状态轮询）。
- 排障：`cache/logs/ensure-headless.log` 记录 survivor 模式与 WM 适配；unit 列表 `systemctl --user list-units 'ui-env-*'`；transient unit 随进程退出自动除名（--collect），stopHeadless 语义不变（按 display/端口探测杀）。
- 残留 socket 自愈：`/tmp/.X11-unix/X<N>` 存在但无 Xvfb/Xvnc 进程服务时，ensureHeadless 会先删掉再拉起（旧行为会永久跳过 spawn 报「socket 存在但无进程」）。

## 多虚拟屏池与会话显示绑定（Linux，2026-12-11）

- **池**：`cache/displays.json` 记录 `{num,label,resolution,ephemeral}`；`UI_ENV_DISPLAY_POOL` 默认 `200-207`，`UI_ENV_MAX_DISPLAYS` 默认 4。注册表是可重建运行态，不是 aitiConfigs 配置。
- **生命周期**：`ensureHeadless({num})` 对任意号幂等（按号单飞锁）；**不再停其他屏**；默认号才走 systemd fixed units，其他号走 survivor 裸拉起。`stopDisplay(num)` 只停目标号；`stopHeadless()` 不带号仍是旧的「停全部」。
- **不独占**：`acquireDisplay({label,fresh?})` 返回 `{num,created}`，不写 lease、不记录 pid、不阻止别人使用；`fresh` 优先新建空号，池满退回共享。`releaseDisplay` 仅保留为兼容 no-op。wrapper 只在 `created && !keep` 时停自己新建的屏。
- **VNC**：`vncCreate(id,displayNum)` 按 displayNum 复用一个 live 实例，非默认屏 id = `d<num>`；`vncStatus(displayNum)`、`/vnc-session {displayNum}` 按屏。
- **按屏 resolve**：`resolve(..., {displayNum})` 只返回 env，**绝不**写 `process.env` 或全局 `session-env.json`；默认 resolve 行为不变。
- **会话绑定**：宿主文件 `pi-web-session-display.json`（`lib/session-display.ts` + `/api/sessions/[id]/display`）。bash 在 `project-command-env` 的 sanitize 之后注入；stdio MCP 在 `mcp-transport` 的 base env 注入（条目自己的 `env` 最后覆盖）。pi 子进程/跨重启会话由 `ext-shared/agent-spawn-env.ts` 在 spawn 时读取同一文件（`aiti-pi-agent` 传 sessionId），所以改动在重启会话后生效；外部 CLI 仍未覆盖。Windows/macOS 返回 `{}` 且 API 拒绝数字。
- **UI**：`composerTools` 的 `SessionDisplayPicker` 现为「会话环境（桌面+浏览器）」合并选择器：桌面段在 Win/mac 或不支持时隐藏，但浏览器段在所有平台渲染（`/api/browser-settings` + `/api/sessions/:id/browser` 可用时）；按钮仍是图标，颜色：优先桌面模式色（灰 auto / 绿系统桌面 / 靛虚拟屏），仅浏览器时灰。弹窗内「⚙ 自定义 / 下载浏览器…」打开 `browser-settings-dialog.tsx`（全局默认、浏览器清单含系统已装浏览器版本与兼容性提示、用户触发下载/升级 Chromium/Firefox、自定义浏览器目录/文件选择器 + 自动识别类型/版本 + 可编辑字段与编辑保存）。服务端 API 追加：`POST browsers/inspect`（文件/目录扫描识别类型与版本 + 兼容性）、`POST browsers/browse-fs`（目录浏览）、`lib/browser-manager.ts` 版本探测与依赖检查（系统 Chromium 系最低 120，Playwright 1.63 Chromium/Firefox 与 MCP 锁定的补丁版 Firefox）。宿主 `PUT /api/browser-settings/custom` 支持更新自定义条目（含 version 覆盖）。 浏览器窗口开关（headed 调试）：宿主 `PUT /api/browser-settings` 支持 `headed`（显式全局，默认 headless）；`PUT /api/sessions/:id/browser` 支持 `headed: true|false|null`（会话覆盖）；`extensions/_shared/browser-env.ts` 解析优先级 session > global > env（`AITI_BROWSER_HEADLESS=0` / `PLAYWRIGHT_MCP_HEADLESS=false`）> headless，并输出 `AITI_BROWSER_HEADLESS=1|0`、`PLAYWRIGHT_MCP_HEADLESS=true|false` 给 bash/MCP/外部 CLI/ppt-deck/video-studio（video scene 显式 `target.headless` 优先，VNC 强制 headed）。`ui.clientImmediately = true`，否则按钮在首次打开面板前不存在。
- **新会话页预选（2026-12-18）**：还没有 sessionId 时选择器同样渲染（只探 `/status`），选择先存进 `client/src/new-session-display.ts`（sessionStorage 镜像，标题带「待应用」）；`newSessionPreparers` 条目把它作为 `request.sessionDisplay` 混进 `POST /api/agent/new`。宿主在创建时解析（`lib/session-display-request.ts`）：本地 in-process 在返回前写绑定；spawn 后端把 env 作为 `sessionEnv` 传给 `agentSpawnEnv`（排在显示模式快照与会话绑定之后，首个 pi 子进程即生效），创建后再持久化绑定供重启沿用。
- **集成点**：`scripts/ui-env-wrap.mjs`（部署到 `~/.pi/bin/ui-env-wrap`）给 pi-web 外的独立进程自动占屏；它只写 stderr，绝不污染 MCP stdout。

## VNC 密码契约（Windows 自管 winvnc / UltraVNC，2026-09-18 定稿）

**原题**：扩展自己生成随机密码、由桥在 RFB 握手时代答 VNC auth —— 密码对不上，查看页永远弹
「服务器要求认证」，用户以为是 Windows 账户密码。现已改为：**用户设密码 + VNC server 自己认证，桥不代答**。

- **密码来源**：`ctx.configDir/vnc-passwd`（明文，环境变量 `UI_ENV_VNC_PASSWORD` 优先）；
  不再有 `vnc-rfb-passwd` 随机密码。设置入口：面板弹框（client `ensureVncPassword`）/ `POST /vnc-password` /
  安装时 `ui_env_deps install { password }`、`ui_env_headless start { password }` / `setup-windows.ps1 -VncPassword`。
- **UltraVNC ini 的 passwd 是它专有格式**（`lib/win.ts` `SET_VNC_INI_PS`）：
  `hex( DES-ECB(data=密码补零到 8 字节, key = E8 4A D6 60 C4 72 1A E0) ) + "00"`，共 9 字节 hex。
  ⚠ **不是**标准 VNC/vncpasswd 的固定钥匙 `17 52 6B 06 23 4E 58 07` —— 用错钥匙 UltraVNC 解出乱码，认证必败（本项目长期踩的坑）。
- **写入顺序**：先杀 winvnc 再写 ini（winvnc 退出时会回写内存里的旧配置覆盖新密码）；
  并整体重建 ini（删文件重写），避免 `passwd2` / 大小写变体等残留键干扰。
- **PS 脚本必须带 UTF-8 BOM**：Windows PowerShell 5.1 对无 BOM 文件按 ANSI 解码，中文注释会被误解码，
  某些字节拼出行尾反引号把下一行代码吞掉（实证 `$uvkey` 变 null → 写 ini 静默失败）。
- **桥是纯透传**（`lib/vnc-bridge.mjs`）：不做任何 RFB 握手改写/代答，只做 cookie 会话 + ws↔tcp 转发；
  浏览器 noVNC 自己弹密码框（VNC auth 只问密码）。
- **查看页凭据表单**（`index.ts` VNC_VIEW_HTML）：`askCreds(types)` 按服务器 types 显隐用户名行；
  CSS 必须保留 `#cred label[hidden]{display:none}` —— 作者样式 `#cred label{display:flex}` 优先级高于 UA 的 `[hidden]`，
  否则 username 行永远显示（这就「把用户搞蒙」的原因）。
- 验证：`winVncPasswordSet` → `winVncEnsure` → 直接用标准 VNC auth 客户端拿明文密码连 5900 应得 `SecurityResult=0` + ServerInit。

## VNC 密码重设（2026-09-18）

统一入口 `env.resetVncPassword(pw, { id? })`（API `POST /vnc-password {password, id?}`、工具 `ui_env_vnc action=reset-password`、面板 🔑）：

| 目标 | 怎么改 | 生效 |
|---|---|---|
| Windows 自管便携 winvnc | 重写 `ultravnc.ini`（UltraVNC 专有钥匙）+ 自动重启 | 立即 |
| Windows 系统版 UltraVNC | `HKLM\SOFTWARE[\WOW6432Node]\UltraVNC\Server` `passwd`（REG_BINARY 8B，UV 钥匙）| 需重启该服务（需管理员） |
| Windows 系统版 TightVNC | `…\TightVNC\Server` `Password`（REG_BINARY 8B，**与 UltraVNC 同一把 .NET 钥匙**，见下）| **写完自动重启该服务**（需管理员） |
| Linux x11vnc | 其 `-rfbauth <file>` 指向的密码文件（标准 vncpasswd 格式）| 需重启该 x11vnc（本扩展不擅动系统进程） |
| Linux Xvnc/vncserver | `~/.vnc/passwd`（仅限当前用户的会话）| 需重启该会话 |
| macOS 屏幕共享 / 未知实现 | **不改**：返回明确原因（屏幕共享 = 系统账号密码）| — |

- `SysVncEntry` 带 `passwordResettable` / `passwordNote`：面板「系统 VNC」每条显示 🔑 重设密码（不可改的置灰并把原因放 title）。
- 密码文件写入**不自实现 DES**：优先 `x11vnc -storepasswd` → `vncpasswd -f`（stdin→二进制 stdout）→ `openssl enc -des-ecb -provider legacy`；Win 注册表在 PowerShell/.NET 里算。
- **钥匙只有一个，别再被两串 hex 绕进去**：d3des 的经典固定钥匙是 `17 52 6B 06 23 4E 58 07`，但
  **.NET / OpenSSL 侧要传它逐字节位反转后的形式 `E8 4A D6 60 C4 72 1A E0`**。UltraVNC 的 ini `passwd`、
  UltraVNC 注册表 `passwd`、**TightVNC 注册表 `Password` 三者同一把**。
  ⚠ 2026-12-11 实测推翻旧说法：TightVNC 用 `17 52 6B 06 23 4E 58 07` 原值写出的是 `5EE0B0A9…`，
  服务端解不出 → 认证必败（`SecurityResult=1`）；换成位反转钥匙写出的 `4C18DCB1F892D173` 与官方 MSI
  安装时写入的值逐字节一致，认证 `0,0,0,0` 通过。

## Windows VNC 服务端：服务 vs 便携（2026-12-11 定）

**为什么不能只有便携 winvnc**：服务上下文（Session 0）没有可抓的桌面——RFB 握手过认证后拿不到
ServerInit，浏览器端表现就是「一直连接中/反复重连」。只有**服务型 VNC server**（跟随控制台会话）能看
登录界面与桌面，因此 Windows 推荐 **TightVNC 服务**。

| 形态 | 端口 | 能抓到的桌面 | 本扩展如何对待 |
|---|---|---|---|
| TightVNC **服务**（推荐，`tvnserver`）| 5900 | 控制台会话（含登录界面） | 一键安装（官方 MSI + Authenticode 校验）、服务起停、写注册表设密码（自动重启服务）|
| 便携 UltraVNC（`winvnc.exe`）| 5900（固定）| **只有它自己所在的会话** | 自管进程：安装到 `cache/ultravnc`、起停、写 ini 设密码 |
| 系统已装 UltraVNC/TightVNC | 5900± | 取决于它自己 | 只探测/复用，不接管 |

- **可用性判据只看真握手**：`rfbProbe()` 跑到 ServerInit 才算 ok（`session=no-serverinit` 就是"端口在听但没画面"）。
  仅凭「5900 在监听」判可用是错的（历史 bug）。
- **面板职责切分**：服务端生命周期只归「Windows VNC 服务端」卡片（安装/起停/密码/启动自管进程）；
  VNC-on-web 卡片只负责"怎么看"（本机服务列表 + 通道状态）。**一个动作只有一个入口**。
- **平台差异**：只有 Linux 保留「扩展 VNC / 系统 VNC」双 tab（那里扩展 VNC = `x11vnc` 绑虚拟屏 + 随机端口，
  真·多实例）。Windows 与 macOS 都是单列表：macOS 的"扩展实例"在 `vncCreate` 里本来就被改写成桥接系统
  屏幕共享 5900，与系统列表等价。
- **API**：`GET/POST /vnc-server`（install/start/stop，install 必须带 `password`，缺则 `400 needPassword`）。
  headless `start` 在 Windows 优先起服务；`stop` 只停自管进程与**非 sys** 桥（系统服务不属于我们，不擅停）。
- **密码纪律**：只由用户在掩码框里输入（`uiPrompt({inputType:"password", maxLength:8})`），**绝不写死**、
  也**不进 argv**（安装后写注册表，避免出现在进程列表与 MSI 日志）。

## Windows 多屏 VNC 端点与快速布局（2026-12-20）

方案：内部文档 `aiti-ui-env-windows-multiscreen-vnc-plan.md`。

- **每屏一个 RFB 端口**：TightVNC 的 `ExtraPorts = 端口:WxH+X+Y,...` 在**一个 server 进程**里为每块屏开一个端点，
  等价于 Linux 的「每屏一个 x11vnc」。映射由扩展自动生成（`assignVncPorts`：同一显示器 id 保持原端口，
  被别的程序占用的端口跳过），用户不接触坐标/端口。
- **一律使用补丁版 `tvnserver`**（fork `aiti-ai/tightvnc` 的 release 资产，`PATCHED_TVNSERVER` 记
  tag/文件名/仓库）：原版会把额外端口裁剪到主屏高度、且不接受负坐标（主屏左侧/上方的屏）。**扩展不内置 exe**
  （npm 包里带 1.8 MB 的 Windows PE 会拉低供应链评分）：运行时用 justget 按需下载
  （GitHub 主源 + Gitee 镜像 → `cache/tightvnc-aiti/tvnserver.exe`）；`UI_ENV_TVNSERVER_EXE` 可指定现成
  二进制，`UI_ENV_TVNSERVER_URL`/`_MIRRORS`/`_SHA256` 覆盖下载源与校验。补丁版以**应用模式**运行，
  读 **HKCU** `SOFTWARE\TightVNC\Server`，无需 UAC；系统安装的 TightVNC（服务，5900）只探测不动。
- **单实例互斥**：TightVNC 不允许两个 server 同时跑。若已有别的实例在运行，`winEnsureAppVnc` 返回
  `another TightVNC app instance is running`（**绝不自动杀**）；面板给「停止其它实例」按钮（需确认）。
- **自动同步**：显示器签名（`monitorSignature` = 排序后的 `id+rect+primary` 哈希）变化才重写 ExtraPorts
  并 `-controlapp -reload`；`/monitors` 返回 `vncSync`（`inSync`、当前端口映射、server 状态）。
  布局/驱动数量变化后 API 动作会自动跑一次同步。
- **验证不看「端口在听」，只看帧缓冲尺寸**：`/monitors` 的 `vnc-ports` 动作对每个端点做 RFB 握手，
  断言 `ServerInit` 的宽高 = 该屏矩形（`checks[]` / `allOk`）。原版 server 会在这里报尺寸不符。
- **快速布局**（`/monitors` 的 `layout` 动作）：`side-by-side-h` / `side-by-side-v` / `diagonal`（默认推荐，
  只在一个角接触，鼠标不会被吸到邻屏）/ `restore`。实现 = `SetDisplayConfig` 只改 source mode 位置，
  分辨率/刷新率/主屏不动（无需管理员）。首次改动前把原布局存 `cache/win-layout-backup.json`，`restore` 用后即删。
  `open-display-settings` 动作打开系统显示设置（`ms-settings:display`）。
- **DPI 空间**：`winMonitors()` 的矩形是 per-monitor DPI aware 的物理像素，与 TightVNC 帧缓冲同一坐标空间
  （已用 fork 的 `_test/monitors.py` 校准）；映射直接使用，不要再乘/除缩放。

## 安装包下载层（2026-12-11 定）

`lib/artifact-download.ts` 是 Windows 两个安装包的唯一下载入口：

```
缓存命中(size+sha) → justget 多连接竞速 → fetch 单流回退 → 体积/sha 校验 → *.part 原子 rename
```

- **完整性策略**：sha256 只做「缓存命中判定 + 镜像预警」；**Authenticode 签名才是执行前闸门**。
  上游同版本重发不会把安装搞挂，坏镜像也跑不起来。
- **镜像**：两家都**没有公共镜像**（`sourceforge.net/projects/tightvnc` 404，UltraVNC 只有 `uvnc.eu`）。
  需要镜像时用 env 注入：`UI_ENV_TIGHTVNC_MSI_URL` / `_MIRRORS`、`UI_ENV_ULTRAVNC_ZIP_URL` / `_MIRRORS`；
  另有 `UI_ENV_DOWNLOAD_TIMEOUT_MS`、`UI_ENV_DOWNLOAD_CHUNKS`、`UI_ENV_DOWNLOAD_NO_JUSTGET=1`（强制走 fetch）。
- **日志**：每轮一行 JSON 进 `cache/logs/<name>.download.log`（`via/bytes/ms/hashMatched`），排障先看它。
- 单测：`lib/artifact-download.test.mjs`（本地 http server，不起外网）。


## 多语（i18n）契约（2026-11-21 定）

- **单一词表** `lib/i18n.ts`：既是 manifest `ui.i18n`（宿主 client `t()`），也是服务端 `tr(locale, key, params)` 的唯一来源。禁止再往 `index.ts` 内联词表。
- **键形态**：客户端 UI 文案用中文源串作 key（zh-CN 由 `derivedZh` 自动派生 identity，**新增文案只需补 en**）；描述类/服务端消息用语义 key（`ext.` / `feat.` / `mode.` / `srv.`），必须同时写 en + zh-CN。
- **服务端必须带 locale**：API 每个请求解析一次 `?locale=`（缺省 `Accept-Language`，无则 en），传给 `env.*`；返回给面板的人类可读串（模式、裁决、告警、依赖标签、错误）一律 `tr(locale, …)`。探测结果缓存跨 locale —— 所以探测错误只存 `errorCode`（`srv.probe.*`），出 API 前用 `localizeProbe()` 翻译。
- **面板请求**走 client `api()`（自动拼 `?locale=`）；查看页 view.html 带 `&lang=`。
- **manifest 分组**：`features[].group` 用 `i18n:feat.group.<x>` 前缀，宿主/extman 走 `resolveExtItemText` 级联解析（纯文本 group 原样显示）。
- **自检**：`npm run check:i18n`（或 `node --experimental-strip-types tools/check-i18n.mjs`）——校验 client/service 键全覆盖、zh-CN 完整、无死键。改文案后必跑。
- **例外**：`extensions/aiti-ui-env/index.ts` 的 agent 工具描述、`ai.intro`、`skills/*` 属 AI 面文案，暂不参与面板多语。
