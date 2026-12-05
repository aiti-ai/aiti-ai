---
title: Windows 服务托管管理器：显式选择 + 一致性守卫 + win-svchost 新增
date: 2026-12-03
tags: ["方案/已实施", 方案, service-tunnels, Windows, 服务管理, aiti-updater]
---

# Windows 服务托管管理器：显式选择 + 一致性守卫 + win-svchost 新增

> 修订 3（2026-12-03）：深度审核后修订——① 管理器维度**融入既有 preflight 三态模型**
> （free/self-managed/conflict/bare + Adopt/Replace 已存在，不平行造轮子）；② 在位
> 探测改锚定**端口占用者**（既有 `probeRegisterPreflight` 产物），而非按注册名猜；
> ③ 新增 assist-plan（restart/stop/unregister）的**管理器指纹兜底**——审核发现其
> 目前仅从 upgradeConfig 读 manager，缺失时漂移；④ 新增 svc-host 日志**大小轮转**
> （防无限增长）；⑤ 探测明确走 PowerShell/CIM（schtasks/sc 输出为 UTF-16LE，文本
> 解析不可靠）；⑥ `win-svchost` 矩阵条目以 `st --version` 为门槛（原"A 发布后自动
> 亮起"表述不成立——没有探测手段）；⑦ 新增回滚方案（§7.1）。
>
> 修订 2（2026-12-03）：吸收评审意见——vendored NSSM 下载链**保留**；管理器选择
> 显式化 + 持久化 + 在位一致性守卫，不做隐式自动。

## 1. 背景与现状

2026-12-03 的 30141 事故（pi-web NSSM 服务 9 次启动失败，事件 7024）暴露了 NSSM 的
结构性缺陷，并澄清了 st 运行时的管理器选择逻辑：

| 层 | 现状 |
|---|---|
| NSSM（vendored 2.24-101，2017 终版） | `AppStdout/AppStderr` 由 NSSM 在 spawn 应用**之前**打开（service.cpp:1876）；目录缺失 → `stop_service(4)` 硬中止（7024）。io.cpp 无 CreateDirectory；2.24 hooks 在重定向之后才跑，救不了同一次启动；选项面无自动建目录/容忍失败开关。上游停更、nssm.cc 半死。**按评审意见：下载链与 win-service 插件保留，不退役** |
| 管理器选择链 | `CHAINS.win32 = ["win-task", "win-service", "unitup", "manual"]`。面板 `/register` 不带 manager → 隐式走链 → **win-task（schtasks）是今天新注册的实际默认**，但无崩溃自启（源码注释自认 T4 expected-fail），bat 与日志同目录，清理即断 |
| `win-service` 插件 | 内部优先 NSSM（PATH→缓存→bin-manifest 下载），不可用才回退 `sc.exe + svc-host`；sc 分支已配 `sc failure` 崩溃自启（restart/5000，每日计数重置） |
| svc-host 包装器 | node 包装：读 spec json，spawn 真实服务并 tee 日志；受管停止退出 0（不触发 recovery）；**日志目录不建、无轮转**（本次要修） |
| 选择机制 | `resolveManager(plugins, availability, explicit, platform)`：显式 id 硬选（不可用即 throw），无显式才走链。**aiti-updater 生成 config 从不携带 manager，也无持久化偏好** → 多次注册可能因运行上下文不同选中不同管理器，甚至多重注册 |
| 预检 | `/register-preflight`（GET）已有**三态冲突检测**：`free / self-managed / conflict / bare` + occupier 探测（`probeRegisterPreflight`/`winServiceOwnerOf`：监听 pid → SCM 服务名/ExecStart）+ 面板 Adopt/Replace 按钮。**但它不知道占用者的管理器身份**（win-task/nssm/win-svchost） |
| assist-plan | restart/stop/unregister 的 `svcManager` **仅**取自 `settings.upgradeConfig` 的 `service.manager`；缺失时 gen.service 不带 manager → 运行时走链或 byPort——对已注册服务存在**管理器漂移**（审核新增发现） |
| 本机（30141 宿主） | 存量 NSSM 注册（8 月旧流水，binPath=D:\apps\nssm.exe），日志路径已手动迁至 `~/.svc-assistant/win-services/pi-web.log`，已配 `AppEnvironmentExtra`——**手工免疫，但属补丁** |

结论：NSSM 内部无解但**保留现状**；要修两件事——① 新增"自己开日志文件、启动自建
目录"的管理器 `win-svchost`；② 把"选哪个管理器"从隐式漂移改为**显式、持久、一致**，
并修复 assist-plan 的既有漂移缺口。

## 2. 目标

1. 新增管理器 id `win-svchost`（sc+svc-host）：日志目录**每次启动自建**，清理数据
   不再导致启动失败；日志保持在直觉位置（pi-web 数据根 `logs/`）并有大小轮转
2. 管理器选择**显式化**：预检给出**本机可用**的选择（探测过滤，不给不能用的），
   用户拍板；不做静默自动切换
3. **一致性守卫**：同一服务的重复注册/重操作必须落在同一管理器上——占用者指纹
   （在位）优先 + 显式选择持久化；切换管理器必须显式 `replace` 并双明示
4. NSSM 下载链与 win-service 插件**原样保留**；win-task 保留（免提权场景）
5. 非 goal：不迁移存量 NSSM/win-task 服务；不改 linux/darwin 链

## 3. 方案设计

### 3.1 管理器选择协议（核心，本仓库 aiti-updater 为主）

**原则：识别（占用者指纹）→ 显式选择（探测过滤）→ 持久化（仅显式选择）→ 一致性
守卫（在位优先 + replace 明示）。**

`/register-preflight`（GET，扩展既有响应，不新增端点）新增 `managerMatrix`：

```js
{
  // 既有字段保留：port/state(free|self-managed|conflict|bare)/occupier...
  occupierManager: "nssm" | "win-svchost" | "win-task" | "foreign" | null,
    // 占用者的管理器指纹（占用者是 ground truth：服务名可能与 regName 不同）
  managerMatrix: [
    { id: "auto",        available: true,  note: "链式解析；推荐。同一服务的后续注册按占用者指纹保持一致" },
    { id: "win-svchost", available: <管理员探测>, note: "SCM 原生 + svc-host；需管理员；崩溃自启；日志自愈" },
    { id: "win-task",    available: <schtasks 探测>, note: "计划任务；免提权；无崩溃自启" },
    { id: "win-service", available: <which nssm || 缓存探测>, note: "NSSM；missing 时标注『执行时由运行时下载（nssm.cc）』" },
  ],
  preference: <updater-settings.json 的 serviceManager，缺省 "auto">,
}
```

**执行期选择优先级（/register 实际生成 config 时）：**

1. **在位优先**：preflight 判定 `self-managed`/`conflict`（即存在占用者注册）→
   沿用占用者管理器；本次显式选择与之不同 → 要求 `replace: true`，响应携带
   `fromManager/toManager` 供确认框双明示（运行时 foreign-unit conflict 守卫兜底）
2. **持久化偏好**次之：`updater-settings.json` 新增 `serviceManager`（"auto" 或 id），
   **仅存用户的显式选择**（auto 不回写——一致性由占用者指纹保证，无需状态回写，
   也避免了"注册尚未成功时提前固化"的时序问题）
3. **auto**（缺省）：不带 `service.manager` 生成 config，运行时链解析
   （新链序见 3.4）。auto 无跨运行漂移问题：同一服务一旦注册成功，占用者指纹
   即锚定后续行为；仅"删除服务后的全新注册"会重新走链（此时无一致性可破坏）

**运行时执行期**：config 携带显式 `service.manager` 时，`resolveManager` 不可用即
硬失败（**期望行为**：宁可靠失败，不可静默换管理器）。

### 3.2 在位管理器指纹（本仓库；探测一律走 PowerShell/CIM）

`schtasks`/`sc` 的控制台输出为 UTF-16LE 混杂编码（win-task.js 注释与 nssm
"UTF-16LE message" 均为前车之鉴），**禁止文本解析**；统一用 CIM：

```powershell
Get-CimInstance Win32_Service -Filter "Name='<occupierUnit>'" | Select PathName
Get-CimInstance Win32_ScheduledJob / Get-ScheduledTask -TaskName '<name>'   # 任务存在性
```

| PathName 指纹 | 判定 |
|---|---|
| 含 `nssm.exe` | `win-service`（NSSM 形态；本机 30141 即此：binPath=D:\apps\nssm.exe） |
| 含 `svc-host.js` | `win-svchost` |
| 其他（直启 node 等） | `foreign`——**不预选**，提示用户确认（R6） |
| SCM 无此服务且 Get-ScheduledTask 无此任务 | 无在位注册（占用者是裸进程 → bare 态既有语义） |

### 3.3 新插件 id：`win-svchost`（私有工作区）

从 `win-service` 的 sc 分支拆出独立插件（NSSM 分支与其下载链**原样保留**）：

| 项 | 设计 |
|---|---|
| id / platforms | `win-svchost` / `["win32"]` |
| `detect()` | `IS_WIN` **且管理员令牌探测**（`whoami /groups` 含 `S-1-16-12288` 或等价）——`sc create` 需要管理员；不可用返回 false（矩阵隐藏/置灰该项） |
| `install(spec)` | 现 win-service sc 分支平移：writeSpec（已有 mkdir）→ `sc create binPath=<node> <svc-host.js> <name> start= auto` → `sc failure reset=86400 actions=restart/5000`；返回 `{ manager: "win-svchost", name }` |
| 日志位置 | `spec.logFile || SERVICES_DIR()/name.log`；aiti-updater 生成 config 时携带 `service.install.logFile`（见 3.5），缺省落 st 状态根 |
| `start/stop/restart/status/updateEnv/uninstall` | 现 sc 分支逻辑平移（killByPort 树杀、1072 等待、1056 容忍、端口健康兜底） |

拆分而非翻转 win-service 内部偏好的理由：NSSM 路径与其下载链**原样保留**（评审
意见）；两个 id 在可用性矩阵中语义清晰；`win-service` 对存量用户零行为变化。

### 3.4 svc-host 启动自愈 + 日志轮转 + 链序（私有工作区）

```js
// svc-host.js：createWriteStream 之前（现 :34 顶层）
fs.mkdirSync(path.dirname(spec.logFile), { recursive: true });
// 并为 logStream 挂 error 监听：运行中目录被删不致命，下次启动自愈

// 启动时单历史轮转（防无限增长；NSSM 有 Rotate*，包装器需要自己的最小实现）：
// spec.logFile > 16MB 时 rename 为 <logFile>.old（覆盖旧 .old），再开新文件
```

```js
// plugins/index.js：auto 的链式解析顺序（仅 auto 使用；显式选择不受影响）
CHAINS.win32 = ["win-svchost", "win-task", "win-service", "unitup", "manual"];
```

win-svchost 探测失败（非管理员）时链自动落 win-task——auto 的回退语义保留；
同一服务注册成功后，占用者指纹锚定后续行为（3.1），不再重复链式评估。

### 3.5 aiti-updater（本仓库，`extensions/aiti-updater/index.ts` + 面板）

1. **preflight 集成**（扩展现有 GET /register-preflight，不新增端点）：在既有
   occupier 探测产物上追加占用者管理器指纹（CIM PathName，§3.2）+ managerMatrix
   + preference；`foreign` 指纹 → `conflict` 态语义不变，仅补充指纹字段
2. **assist-plan 指纹兜底**（审核新增缺口）：restart/stop/unregister 的
   `svcManager` 解析顺序改为——`settings.upgradeConfig` 的 `service.manager` →
   **占用者/在位指纹**（新增）→ 缺省（现状 byPort/链）。修复"upgradeConfig 缺失
   或未写 manager 的已注册服务"的操作漂移（本机即此形态）
3. **`/register`**：
   - `body.manager` 透传已有 → 显式写入 `service.manager`（"auto"/缺省不写）
   - 一致性守卫：在位管理器 ≠ 本次选择时，要求 `replace: true`，响应携带
     `fromManager/toManager`
   - 生成 `service.install.logFile = <PI_WEB_DATA_DIR>/../logs/<name>.log`
     （`PI_WEB_DATA_DIR` 已在 `REGISTER_ENV_KEYS` 白名单；缺失时不设）
   - 注册偏好持久化：`updater-settings.json` 新增 `serviceManager`（原子写，
     新增小 helper；现仓库无 settings 写路径，顺带补 `POST /settings` 的最小写入口，
     仅接受白名单字段）
4. **面板（SvcManagerCard 预检）**：渲染 managerMatrix——只给可用项 + auto（含
   占用者预选与原因注记）；切换在位管理器需确认框双明示；新增文案走
   `server/i18n.ts` 的 en + zh-CN 双语键
5. **时序门槛**：`win-svchost` 矩阵条目以 `st --version` 语义门槛引入（aiti-updater
   已有 spawnRunner(stCli) 设施）——A 发版前该条目不出现（本地探测无法证实运行时
   提供该 id，不给不能用的选择）

### 3.6 文档（本仓库）

- `docs/agents/` 相应主题注记补决策记录（选择协议、win-svchost、指纹规则、NSSM 保留）

## 4. 改动点清单

| # | 仓库/工作区 | 文件 | 内容 |
|---|---|---|---|
| A1 | 私有工作区 | `lib/plugins/win-svchost.js`（新） | sc 分支拆出；detect 含管理员探测；spec.logFile 优先 |
| A2 | 私有工作区 | `lib/svc-host.js` | 启动前 mkdirSync(logFile dirname)；logStream error 监听；启动时单历史轮转（>16MB → .old） |
| A3 | 私有工作区 | `lib/plugins/index.js` | CHAINS.win32 链首插入 `win-svchost`（仅影响 auto） |
| A4 | 私有工作区 | `lib/service.js` | spec 透传 `cfg.service.install.logFile` |
| B1 | 本仓库 | `extensions/aiti-updater/index.ts` | preflight 追加占用者管理器指纹 + managerMatrix + preference；assist-plan 指纹兜底；`/register` 显式 manager/一致性守卫/偏好持久化（原子写 + 最小 `POST /settings`）/`install.logFile` |
| B2 | 本仓库 | `extensions/aiti-updater/aiti-updater.test.mjs` | 矩阵、守卫、指纹兜底、持久化、logFile 断言（现有 73 测试不回归） |
| B3 | 本仓库 | `extensions/service-tunnels/client/src/tabs/SvcManagerCard.tsx` + `server/i18n.ts` | 预检面板渲染管理器选择（可用项过滤 + 占用者预选 + 切换双明示）+ en/zh-CN 文案 |
| C1 | 本仓库 | `docs/agents/` | 决策注记（随 B 提交） |

> B 的矩阵/守卫/指纹兜底/持久化不依赖 A，可先行合入（对现有 id 即生效）；
> `win-svchost` 条目由 3.5 的 `st --version` 门槛控制，A 发版后自动进入矩阵。

## 5. 影响面

| 对象 | 影响 |
|---|---|
| 新注册（默认 auto） | 首次：链解析（管理员→win-svchost，非管理员→win-task）；此后占用者指纹锚定，不再漂移 |
| 新注册（显式选择） | 用户拍板；执行期不可用即硬失败并明示原因（不静默换） |
| 在位切换管理器 | 必须显式 `replace` + 双明示（fromManager → toManager）；运行时 foreign-unit 守卫兜底 |
| 已注册服务的 restart/stop/unregister | 修复既有漂移：upgradeConfig 缺 manager 时按占用者指纹兜底（本机即受益形态） |
| 存量 win-task / NSSM 服务 | 不受影响；预检按占用者指纹预选，天然一致 |
| NSSM 下载链 | **保留**（win-service 插件 + bin-manifest 原样）——按评审意见 |
| 事件日志 | sc failure 的重启不节流（NSSM 有退避）——见 R4 |
| 日志体积 | win-svchost 服务获得 16MB 单历史轮转（此前 win-task/直启形态无任何轮转） |
| 本机 30141 宿主 | 已手工免疫；A 发布后可选重注册为 win-svchost（运维动作） |

## 6. 风险与对策

| # | 风险 | 对策 |
|---|---|---|
| R1 | svc-host 首次成为可选默认，生产暴露有限（此前仅回退） | 本机先重注册实测（V2 演练）；win-task/NSSM 回退链完整保留 |
| R2 | svc-host 的 spec json 是运行时必需文件（st 状态根）；清理它仍会破坏启动 | writeSpec/install 已 mkdirSync；文档标注为"程序状态"；`~/.pi/web` 清理（本次事故诱因）不触及 |
| R3 | 实施顺序：B 的 win-svchost 条目依赖 A 发布 | `st --version` 语义门槛控制矩阵条目（3.5）；其余 B 部分先行合入 |
| R4 | 崩溃循环噪音：sc failure 固定 5s 重启无退避（NSSM 有 1.5s→4min） | 一期接受（事件日志可见，属显式故障）；可选后续：svc-host 连续快退计数退避 |
| R5 | 管理员探测误判 → 矩阵给出不可用选项 | 探测失败从矩阵隐藏/置灰（宁缺勿滥）；显式选择执行期运行时再校验（硬失败明示） |
| R6 | 在位指纹误判（foreign 直启服务） | `foreign` 不预选，提示用户确认；最终以用户显式选择 + replace 为准 |
| R7 | 排查可翻译性：日志在数据目录、状态在 st 目录 | 预检面板展示管理器与日志路径（B3）；docs 注记写明两处职责 |
| R8 | **探测上下文 ≠ 执行上下文**：preflight 在 pi-web 服务进程（用户令牌）探测，实际安装由助手进程执行（可能不同提权级别） | 预检结果定位为 advisory；执行期运行时 detect/resolveManager 是唯一权威，不可用即硬失败明示 |
| R9 | 跨管理器 replace 时旧管理器不可操作（如 NSSM 服务替换但 nssm 二进制不可解析） | 回退路径文档化：`sc stop <name>` + `sc delete <name>` 手工清理后重注册；win-svchost.uninstall 不处理 nssm 形态（职责分离） |
| R10 | `st --version` 门槛依赖 st 输出可解析 | 门槛失败时视为"未提供"，矩阵不出现 win-svchost（同 R5 宁缺勿滥） |

## 7. 实施顺序与验收标准

顺序：A1→A2→A3→A4（私有工作区一次发版）→ B1/B3 可先行部分即合 → B2/C1 → V2 本机演练。

### 7.1 回滚方案

- 链序回滚：A3 是单行（CHAINS 链首移除）——回滚后新注册回到 win-task 默认，
  已注册的 win-svchost 服务不受影响（其 manager 身份在 config 中显式）
- B 回滚：preflight 字段为纯增量，客户端不渲染即无感；`serviceManager` 偏好字段
  残留无副作用
- 存量兼容断言：win-service（NSSM）与 win-task 分支代码在 A/B 中零改动（仅拆出，
  不重写）

### 7.2 验收标准

| # | 验收 |
|---|---|
| V1 | 单测：链序；win-svchost install 命令序列；svc-host 日志目录自建 + 16MB 轮转；aiti-updater 矩阵/守卫/指纹兜底/持久化/logFile |
| V2 | 本机演练：删除日志目录 → stop/start（win-svchost 注册的服务）→ RUNNING 且日志重建 |
| V3 | 一致性演练：同一服务连续两次注册 → 第二次按占用者指纹预选同一管理器；强行换管理器必须 replace + 双明示 |
| V4 | 非管理员回退：win-svchost 探测 false → 矩阵不给/链落 win-task |
| V5 | 回归：win-service（NSSM）与 win-task 既有行为不变；`node --test extensions/aiti-updater/aiti-updater.test.mjs` 全绿 |
| V6 | assist 指纹兜底：upgradeConfig 缺 manager 的已注册服务（本机形态）restart/stop/unregister 按占用者指纹命中正确管理器 |
| V7 | i18n：新增面板文案 en + zh-CN 双语齐全 |
| V8 | `st --version` 门槛：A 未发布时矩阵不出现 win-svchost；发布后出现 |

## 8. 已完成事项（本机，于本方案前手工执行）

| 事项 | 状态 |
|---|---|
| NSSM 日志路径迁出 `~/.pi/web/logs` → `~/.svc-assistant/win-services/pi-web.log` | ✅（注册表已改；A 落地后可按 V2 演练结果决定是否回迁数据目录） |
| 服务 `AppEnvironmentExtra` 用户环境基线 | ✅（注：aiti-updater 已有 `/persist-env` 路径可做同类操作，后续可复用） |
| 旧安装备份 `pi-web.old-202612010605575` 删除 | ✅ |
| aiti-updater env 白名单携带每用户基线键（commit c43af33ae） | ✅ 已提交本仓库 |

## 9. 进度

| 步骤 | 状态 | 说明 |
|---|---|---|
| 状态 tag 翻转（评审中 → 已实施） | ✅ | |
| B1 `extensions/aiti-updater/index.ts` | ✅ | preflight managerMatrix/occupierManager/preference；assist-plan 指纹兜底（先于 gen.service 构建执行）；`/register` 显式 manager + 409 一致性守卫 + install.logFile + 偏好原子持久化；`POST /settings` 白名单写入口；`st --version` 门槛实现为**插件文件存在性探测**（`winSvchostProvidedAt`：能力即文件，不做版本字符串解析——实现细节与 §3.5 的偏离，已验证更可靠） |
| B2 测试 | ✅ | 新增 7 项：指纹、矩阵、能力探测、在位指纹（SCM/schtasks/foreign）、管理员/nssm 探测、register 守卫+logFile+持久化、settings 写入；**93/93 全绿**（含另一会话新增的 13 项 persist-env/preflight 测试，无回归） |
| B3 面板 + i18n | ✅ | SvcManagerCard 预检面板渲染管理器选择（可用项过滤、占用者预选、切换双明示 + replace）；i18n en/zh-CN 各 4 键；esbuild TSX 校验通过；service-tunnels 测试 100/100 |
| C1 docs/agents 注记 | ✅ | `docs/agents/service-manager-selection.md` |
| 交叉协作发现 | ✅ | 实施期间另一会话在同一区域合入 8 个提交（persist-env/preflight 探测/确认弹窗/clickable-pid 等）——本方案改动基于其上重放，矩阵/守卫与其 persist-env 测试无冲突，全量测试互证通过 |
| 提交 | ✅ | `627f28bbc`（aiti-updater 核心 + 测试 + 两份文档）。**归属注记**：B3 的 SvcManagerCard/i18n 改动被并行会话的提交 `9bb5ab2f3` 随工作树一并打包入库（内容完整，提交信息未体现）；B1/B2 在 `627f28bbc` |
| A1–A4（私有工作区） | ⏳ | 待工作区按 §3.3/§3.4 实施；发布前 `win-svchost` 不进矩阵（能力探测=false），不影响现有行为 |

## 10. 总结

### 改动清单（本仓库，均已验证）

| 文件 | 改动 |
|---|---|
| `extensions/aiti-updater/index.ts` | ① `REGISTER_ENV_KEYS` 每用户环境基线（c43af33ae，前次）；② 管理器选择协议：`managerFromPathName` / `isAdminToken` / `nssmLocallyResolvable` / `winSvchostProvidedAt` / `buildManagerMatrix` / `incumbentManagerId` / `mergeSettingsFields` 七个可测助手；③ preflight 响应新增 `occupierManager`/`managerMatrix`/`preference`；④ assist-plan 指纹兜底；⑤ `/register` 显式 manager + 409 `manager-switch-required` 守卫 + `install.logFile` + 偏好持久化；⑥ `POST /settings` 白名单写入口；⑦ `UpdaterSettings.serviceManager` 字段 |
| `extensions/aiti-updater/aiti-updater.test.mjs` | 每用户 env 断言（前次）+ 7 项新测试 |
| `extensions/service-tunnels/client/src/tabs/SvcManagerCard.tsx` | 预检面板管理器选择 UI（可用项过滤/占用者预选/切换双明示）；注册请求携带 `manager` 与 `needsReplace` |
| `extensions/service-tunnels/server/i18n.ts` | `services.pfManager*` 4 键 × en/zh-CN |
| `docs/plans/2026-12-03-win-svchost-default-service-manager.md` + `docs/agents/service-manager-selection.md` | 方案与决策注记 |

### 验证结果

- aiti-updater：`node --test` **93/93**（新增 7 项全过；含并行会话的 persist-env/preflight 测试无回归）
- service-tunnels：`node --test server/*.test.mjs` **100/100**（i18n 改动无影响）
- SvcManagerCard.tsx：esbuild TSX 语法校验通过
- 预检矩阵在 `win-svchost` 插件落地前不出现该条目（能力探测 false）——现有行为零变化

### 遗留事项与后续建议

1. **A1–A4（私有工作区）**：按 §3.3/§3.4 实施 `win-svchost` 插件、svc-host mkdir+轮转、链序、logFile 透传；发布后本方案矩阵自动亮起 `win-svchost`（能力探测即真）
2. **本机演练（V2/V3）**：A 发布后把 30141 服务重注册为 win-svchost 并执行删目录→stop/start 自愈演练；演练通过后可回迁日志到数据目录（或保留现位置）
3. **R4 崩溃退避**：svc-host 连续快退计数退避（一期接受无退避）
4. **面板增强**（可选）：run-status 详情表展示管理器 id 与日志路径；`foreign` 占用者的专门文案
5. **NSSM 存量退役**：留待 win-svchost 生产稳定后另行评估（本方案明确不退役）
6. 提交前注意：工作区尚有非本方案的 `tsconfig.json`/`scripts/local.mjs` 遗留改动，勿混入提交
