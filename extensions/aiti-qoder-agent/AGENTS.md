# aiti-qoder-agent 扩展（部署目录直改指南）

## 驱动协议：ACP（2026-11-13 重写，源码仓）
- **背景**：qoderclicn 1.1.81+ 移除 SDK worker 会话（CLI 原话 "SDK worker sessions are no longer supported... roll back the CLI to 1.1.80 or earlier"），stream-json 模式的入站 control_request 通道（interrupt/set_model/set_permission_mode）全部断链——生产事故：CN 1.1.83 忙时无视 interrupt，前端「停止中」永挂。
- **现状**：spawn `qodercli/qoderclicn --acp`（JSON-RPC over stdio，传输层 `qoder-acp.ts`）。控制面：`session/prompt`（回合）、`session/cancel`（停止，秒回 `stopReason:cancelled`）、`session/set_model`（运行时切模型）、`session/set_mode`（权限档；`yolo`↔bypassPermissions 映射；**plan 档 ACP 面无**→返 false）。事件面：`session/update`（agent_message/thought_chunk 双气泡、tool_call/tool_call_update 卡（真名在 `_meta.qoder.toolName`）、plan→taskList、available_commands_update→斜杠面板、usage_update→contextUsage）、`session/request_permission`→interaction 账本（应答 accept→allow 选项 / decline→deny 选项）。
- **接管既有会话**：`session/load`（不再 `--resume`/seedHistory——CLI 回放更权威，双喂会重复）；stream-json 时代的老会话也能 load（CLI 会话存储共享，2026-11-13 探针验证）。
- **steer（运行中注入）**：ACP 注入面 = 主轮 `session/prompt` 在途时**再发一条 `session/prompt`**（CLI initialize 自报 `agentCapabilities._meta.qoder.promptQueueing`；入队默认 `priority:"next"`，AgentLoop 工具间隙吸收）。能力位仍按 steer-gate 纪律实跑取证后才开；未开门前运行中输入一律本地 followUp 队列。
- **compact（手动上下文压缩）**：ACP 无 `session/compact`——唯一通道是把 CLI 自己的 `/compact` 当普通 `session/prompt` 发（qoderclicn 1.1.87+ 认并落 `compact_boundary`，qodercli 1.1.83 回「requires interactive UI ... not available in ACP」，intl 1.1.108 起命令层接受）。**默认开启**；探针账本只用于否决实测会拒绝的二进制，详见下面「compact 能力」节。
- **credits**：session/prompt 响应无 credits 字段（只有 usage tokens）→ 面板额度继续走 REST（WASM client），不变。
- 探针工具（tools/steer-probe-acp.mjs 为 ACP 现行版；tools/steer-probe.mjs 为 stream-json 旧版）保留；版本敏感行为重验时先跑探针再点亮能力。
- **流式气泡分段**：一个回合里 thought/message chunk → tool_call 会反复出现。工具卡的 message_end 会关闭宿主流式气泡，所以出卡前必须先把已累积的 thinking/text flush 成独立消息（`contentIndex` 从 0 重计，`resetStream` 里归零），下一段 chunk 再发 `message_start` 重开气泡。只在回合收口 flush 会让第一张卡之后的思考不再上屏，并把整轮思考堆到最后一个工具结果之后。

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
- 源码仓：`extensions/aiti-qoder-agent/`（git 管理，deploy 同步回本目录）
- 改完在源码仓跑 `node tools/deploy.mjs`（或仓库根 `node scripts/deploy-all.mjs --only aiti-qoder-agent`）

## 数据目录（数据分层：config / cache）
- `ctx.configDir` 根级 = 配置与关键小状态（aiti-configs 备份范围；小、珍贵、人可读）
- `ctx.cacheDir`（= `<configDir>/cache/`）= 可删缓存：db/venv/日志/大文件；rm -rf 后扩展下次访问自动重建
- `ctx.dataDir` 已移除（访问即抛）——新代码禁用
- 本扩展白名单（永不为 cache 的配置文件）见 package.json `aitiConfigs.configFiles`

## 变体键（intl / cn）——一处定义，勿在别处拼字符串
- 唯一来源 `variants.ts`（`QODER_VARIANTS` / `qoderVariant(variant)`），三个键各有主人：
  - `type` = provider 注册键（`aiti-qoder-agent/<type>`）：recycleApi providerType、前端后端记忆引用
  - `agentKey` = **All Sessions join key** = 复合 id / `handle.id` 前缀：**必须等于 session-manager 适配器 id**（`session-manager/lib/agents/registry.ts`；CN 是 `qodercn`，不是 `qoder-cn`）
  - `stateKey` = 模型状态文件命名空间（`~/.pi/agent/ext-agents/<stateKey>/`，CN 沿用 `qoder-cn` 存量）
- 宿主 `findProvidersForAgent` 是**精确匹配**：agentKey 与行 id 前缀不一致 → `qodercn:<sid>` 的 URL 直开、`?session=` 恢复、All Sessions 接管全部 404（2026-09-20 事故即此）。回归测试 `variants.test.mjs` 直接拿适配器表校验，改表/加变体先跑它。
- 接管既有会话的 **cwd 必须来自原会话**（`session-manager.sessions.parseSession(id).meta.cwd`）：qodercli 的 `--resume` 只在 cwd 对应项目目录里找历史，回退进程 cwd 即「会话不存在」。宿主 by-id 路径（URL 恢复）不提供 cwd，故在 `QoderHandle.start` 内解析。
- `deploy.mjs` 文件集含 `variants.ts`（缺文件直接 throw）——新增模块级源文件记得同步补清单。

## abort（停止）两段式与 CN 版 interrupt 实况（2026-11-13）
- **CN 版 qoderclicn 忙时对 `control_request/interrupt` 完全无视**（探针实测：运行 sleep 25 任务中 T+6s 发 interrupt，T+20s 仍无 control_response 也无 result 帧；intl 版 qodercli 2026-09-06 实测亚秒回执）。
- 因此 `abort()` 是两段式：interrupt 等待确认（`INTERRUPT_ACK_TIMEOUT_MS`，默认 5s）→ 未确认即硬杀（SIGTERM → `HARD_KILL_GRACE_MS` 后 SIGKILL，codex 后端同款）。exit → markDead → `session_backend_dead` 让前端「停止中」复位；下次 prompt 宿主 `--resume` 重建（链路已验证）。
- 历史 bug（已修）：未确认时只 `console.warn` 不兜底 → 前端「停止中」永挂（CLI 照跑、无终态帧）；另 control_response 曾不按 request_id 分发，任意回执（如 set_permission_mode）会误放 interrupt waiter——均已回归钉死（`qoder-hardening.test.mjs`）。

## steer（运行中注入）能力门控
- `steer` **不看代码看证据**：只有 `<stateDir>/steer-probe.json`（= `<PI_WEB_DATA_DIR|~/.pi/web/data>/aiti-qoder-agent/state/`）里**本 CLI 二进制的 realpath 键**记着 `verdict:"pass"` **且 `driver:"acp"`**，`QODER_CAPABILITIES.steer` 才为 true、`backend-queue` 才挂 `steer` 钩子；否则运行中输入一律本地排队（诚实降级，非 bug）。stream-json 时代的旧证据（无 driver / `driver:"stream-json"`）**不给 ACP 开门**。
- 开门：`node tools/steer-probe-acp.mjs --record`（ACP 版探针：initialize → session/new → 主轮 4×sleep → 首个工具完成后并发第二条 session/prompt，判据 C0 promptQueueing / C1 注入早于主轮收口 / C2 注入后再无 tool_call 且出现 INJECTED-OK）→ reload 扩展 → **新开会话**（存量会话能力表创建时已固化）。
- 注入实现（`index.ts`）：`steer()` → 共享层 `routePrompt` → `injectSteer()` → `sendPromptTurn(..., "steer")`。`promptsInFlight` 计数归零才 `finishTurn`（注入可能另起一段 loop，UI 不得中途闪回空闲）；注入失败自动降级入本地队列。
- CLI 未自报 `promptQueueing` 时注入会 fail-loud → 共享层降级入队（能力位是账本级的，运行时能力是二次闸）。
- **禁手改账本伪造 pass**：键是二进制路径、值是行为级判据（注入后模型当轮改口），假证据=假按钮复发；`index.ts` 的 `QODER_CAPABILITIES` 基表也保持 `steer:false`。
- 当前账实（2026-11-30 本机复核，48 机 Linux）：**qoderclicn 1.1.102（CN 通道最新）→ steer=on**（`tools/steer-probe-acp.mjs --record`：4 轮 3 pass = PASS，证据键 `<home>/.qoder-cn/bin/qoderclicn/qoderclicn-1.1.102`；dev 30142 + prod 20341 reload 后 `GET /api/session-backends` 均 `qodercn steer=true`）。**qodercli（intl）仍 steer=off**（无 1.1.102 的 ACP 证据）。
  - **注入语义 = NEXT（不是 NOW）**：ACP 的 `session/prompt` schema 没有 priority 字段，CLI 内部 `toCommand()` 给并发 prompt 补 `priority:"next"`（SDK 文档 `SendPriority`：NOW=尽快 / NEXT=当前处理中这条之后 / LATER=所有排队之后）。实测它在**下一个 loop iteration 边界**靠 `[AgentLoop] Mid-turn drain` 并入**同一个 turn**（CLI 日志逐条可对：`[thread-session] user message queued` → `Mid-turn drain: 1 consumed command(s)` → 同 turn id 的 `loop.iteration.started` 里 `request_message_count` +3）。**由此：注入排队时已经在跑的那个工具调用必然跑完**，用户可感知延迟 ≈ 一个工具调用；这不是注入失败。
  - **1.1.87 才是真坏的**：注入照样被 drain（模型当轮能看到并回 marker），但**第二条请求永不回响应**（客户端挂死）——1.1.96 changelog "修复 ACP 会话执行期间追加的并发输入已被处理却始终无响应的问题"。intl/CN 通用规律：**< 1.1.96 不许开 steer**。
  - **探针判据已改（2026-11-30）**：`C0` 自报 / `C1` 注入早于主轮收口 / `C2` 注入请求拿到响应（判挂死）/ `C3` 当轮出现 marker（跨 chunk 拼接判定）且 marker 后无新 tool_call 且 marker 早于主轮响应。旧判据要求"注入后不得有任何 tool_call"，与 NEXT 语义矛盾 → 会把好版本判成 FAIL（1.1.102 曾因此被误判）。注入后 1 个在途 tool_call 记 `lagToolCallsAfterInject` 作为时延证据；两请求收口后无 marker 则 2s 收口不再白等到 deadline。
  - **`_meta.qoder.priority` 实验（2026-11-30）**：`--meta-priority now|next|later` 三档实测行为**完全一致**（都 1 个在途 tool_call、时间线同形）→ 1.1.102 **忽略**该 `_meta`；ACP 面无法请求 NOW（要「抢在当前工具前」只能自己 `session/cancel` + 重发，那是打断语义、且丢当前工具结果）。
  - **行为层风险（非传输问题）**：注入指令偶尔被模型当"提示注入"拒掉（实测 1/4 轮出现「treating it as an injected instruction rather than following it」并继续原任务）——marker 判据会把这种轮次判 FAIL，正是要的行为级证据。
  - 另 CLI 仍把标准 ACP `initialized` 通知报 `Method not found`（-32601），ACP 层实现粗糙；升级 CLI 后重跑 `tools/steer-probe-acp.mjs --record` 即可（pass 覆盖 fail 开门，换二进制后旧证据自动失效）。
- 探针 Windows 兼容：动态 import 必须走 `pathToFileURL().href`（裸 `D:\` 路径不是合法 ESM specifier）；Node 原生类型剥离不给 node_modules 下的 `.ts` 用——源码仓跑探针需把 `extensions/aiti-qoder-agent/node_modules/@aiti-ai/ext-shared` junction 到**源码** `_shared`（realpath 不含 node_modules 段即可剥离），部署共享根的拷贝不行。
- 协议取证细节 → `docs/aiti-qoder-steer-injection-plan.md`（stream-json 时代判据，ACP 版判据见 `tools/steer-probe-acp.mjs` 头注释）。

## compact（手动上下文压缩）能力（2026-11-26 加；2026-12-09 改为默认开启 + 账本否决）
- **运行时事实（逐二进制，不能靠读二进制字符串下结论）**：ACP 没有 `session/compact`，唯一通道是把 CLI 自己的 `/compact` 斜杠命令当 `session/prompt` 发下去：
  - `qoderclicn`（CN）1.1.87 / 1.1.102：**认**。有模型回合后发 `/compact` → 落一条 `system/compact_boundary`（`trigger:"manual"`, `preTokens:22349 → postTokens:468`），ACP 侧无回复文本。
  - `qodercli`（intl）1.1.83：**不认**，1.7s 内回 `Command /compact requires interactive UI and is not available in ACP.`（无模型调用）。
  - `qodercli`（intl）1.1.108：**命令层接受**（空会话回「Nothing to compress yet. /compact needs at least one model response ...」）；实测账号无推理额度（403 `pricingUrl`），拿不到 boundary 实证，记 blocked。
  - 两版 `available_commands_update` 都不含 compact；`session/new` 的 `configOptions` 只有 `mode`/`model`，没有 autoCompact 开关。
- **当前策略（owner 决定 2026-12-09）**：`capabilities.compact` **默认 true**，用户不需要先跑探针。只有 `<stateDir>/compact-probe.json` 里**本 CLI 二进制 realpath 键**记着 `verdict:"fail"` **且 `driver:"acp"`**（实跑看到 CLI 拒绝）时才否决、按钮隐藏；`blocked`（额度/登录）和无记录都不否决；二进制升级后 realpath 键变化，旧否决自动失效。与 steer 的 fail-closed 不同：被拒的 `/compact` 只回一句 CLI 错误（无模型调用、零额度），误注入 steer 才会消耗一轮并污染 transcript。**compact 与 steer 两个账本文件仍互不继承**（不同探针、不同判据）。
- **探针（可选，留痕/否决）**：`node tools/compact-probe-acp.mjs --record`（流程：initialize → session/new → 空会话先发 `/compact`（不认的 CLI 在此 2s 内拒绝，零 credits）→ 只在不被拒时才跑一条 `Reply with exactly: OK` 预热回合 → 再发 `/compact`，等 transcript 出现 `compact_boundary`；判据 C0 命令是否被广告 / C1 未被 ACP 拒绝 / C2 CLI 侧压缩实证）→ reload 扩展 → **新开会话**。pass = 该二进制实证可用；fail = 否决该二进制；blocked = 无结论、不否决。
- **执行实现**（`index.ts`）：`compact(customInstructions?)` → `/compact[ 额外指令]` 当普通 `session_prompt` 发（`sendPromptTurn(..., "primary")`）；回复含拒绝文案 → **原话抛错**（绝不静默成功）；真压缩 → 数字取本次 `compact_boundary` 的 `preTokens/postTokens` 返回（宿主横幅显示真实节省），旧 boundary 不复用（`timestamp` 早于本次调用即丢弃）。压缩成功后**立即发布新占比**：`getContextUsage()` 优先用 boundary 的 `postTokens`（有 ACP `usage_update` 帧用帧窗口，否则用 boundary 自身 `preTokens / compactUsage.context_usage_ratio` 反推窗口），宿主 `get_state` 当场读到压缩后的 percent——`/compact` 不是模型回合，CLI 不会补发 usage 帧，不写这一笔就要等下一轮才变；客户端在 compact POST 完成 / `compaction_end` 后主动 `refreshContextUsage`。
- **CLI 自动压缩不受影响**：本机真会话 transcript 里 `trigger:"auto"` 的 boundary 一直在（~168k → ~4k），手动压缩只是“不用等它自己压”。
- 当前账实（2026-12-09）：`qoderclicn 1.1.102 → pass`（已否决记录之外，默认开）；`qodercli 1.1.108 → blocked`（403 pricingUrl，账户无推理额度 → 不否决，按钮开）。intl 1.1.83 的拒绝已由 1.1.108 的命令层接受取代（C1 ✔），升级后重跑探针即可刷新记录。

## 认证 / token 刷新（2026-12-14）
- 服务端会独立于凭据里的 `expire_time` 吊销 device token：`model/list` 回 403，`quota/usage` 回 HTTP 200 但 body 是 `{"code":"105","message":"Login expired"}`。旧逻辑把它当普通目录拉取失败静默降级 → 模型选择器只剩 pi/gateway 组（「qoder 模型又加载不出来」）。
- `QoderClient` 现在按官方 CLI 的链路自愈：先重读磁盘凭据（CLI 可能已刷新，直接采用）→ 否则 `POST {openapiBase}/api/v1/deviceToken/refresh {refresh_token}` → WASM `generate_runtime_auth_fields` 用新 token 重生成 `encrypt_user_info/key` → `credential_storage_encrypt` 原子写回 `~/.qoder{,-cn}/.auth/user`（与 CLI 共用，别用内存态覆盖磁盘）→ 原请求重试一次。refresh 被 400/401 拒绝才是真登录失效，只有受控登录能修。
- `qoder-core.mjs` 是原生 ESM 子模块，扩展热 reload **不会**换掉它：改它之后必须重启 pi-web 进程（`index.ts` 的改动可热 reload）。
- 失效态是用户可见的一等状态（2026-12-14）：refresh 被拒/刷新后仍 401·403 时记录原因，经 `/login/status` 回 `authState:"missing"` + `error`（descriptor `extReportsAuthState`）→ agent-manager 红徽章与错误行（凭据文件还在、`expire_time` 在未来也照样红）；回合因此收口时聊天里补一条"请重新登录"提示；任何认证调用成功或受控登录成功即清除。额度失败视图同时带 `error`（面板 tooltip 读它）。

## 红线
- 禁轮询（setInterval 拉取）；需要等待用事件/回调/SSE（桥的 SSE、aiti-event-bus topics）
- 禁重启生产服务（pi-web 3002 等 restart 须用户明确同意）
- 禁手改 dist/ 与运行时平铺文件；跨扩展通信走 ctx.services（禁 globalThis.__ext 直穿）
- 禁手改探针账本（`steer-probe.json` / `compact-probe.json`）：能力位只认探针实跑结论（compact 账本里伪造 fail 会误关按钮，steer 账本里伪造 pass 会误开注入）
- 服务端：SQLite 一律 WAL + 分批小事务（批间 setImmediate 让步）；禁 execFileSync 调 >1s 外部程序；>8MB 文件禁同步读

## 账号档 / 额度对接
- 本扩展已 provide `<extId>.agent` 描述符（账号档槽位）与 `accountQuota` 额度出口 `GET /login/quota`。
  接入契约 / 现状待办 / 平台坑（.mjs reload 缓存）→ `docs/pi-web-ext-agent-account-contract.md`。
