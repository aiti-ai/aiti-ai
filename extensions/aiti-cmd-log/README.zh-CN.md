# aiti-cmd-log（命令日志查看器）

浏览 bash 命令的**完整输出**——被 `| tail` / `| head` 消费丢弃的部分、pi 自身截断的
长输出——数据来自 [pi-cmd-log](https://aiti.pw/extensions/) pi 插件的落盘记录。

两个入口：

- **侧栏面板**（命令日志 dock）：选会话 → 命令列表（exit 码 / 耗时 / tee 大小 /
  截断徽标）→ 单条全量输出；窗口化分段读，GB 级日志也不会整文件进内存。
- **跟随窗口**（agent 命令的 `tail -f`）：aiti-cmd 的运行中命令行上带
  「日志/tail」按钮（仅当本扩展安装时出现），点击打开独立浮窗，像 tail -f 一样
  跟随该命令的磁盘全量输出，支持**下载**完整日志。命令结束跟随自动停止；
  窗口绝不自动弹出。日志里的行/划选文本可打开 `aiti-msg-smart` 弹层
  （复制 / 引用 / 填充 / 新会话，链接与命令识别），`@` 按钮把当前日志文件
  （已知行号时带行范围）引用到会话输入框。
- **聊天 bash 工具卡动作**：`日志`、下载、`预估` 都由本扩展通过宿主的通用槽位
  `toolCallActions` 渲染。`日志` 打开跟随窗；`预估` 在运行中的命令超过 5 秒后出现（固定 5s，
  与下面的统计阈值无关），
  按 cwd + 完整命令列出运行历史——执行次数、成功运行的最短 / 最长 / 平均 / 总时长，
  失败单独聚合（绝不进入平均）——以及预计结束时间和每秒刷新的剩余时间。
  预估 = `min(成功平均 × 1.2, 历史最长成功运行)`。统计只计入达到阈值的运行（默认 20s；
  可在命令日志设置卡、`timing.json` 或 `AITI_CMD_LOG_LONG_MS` 调整）；最近记录默认保留
  10 条（`recentLimit` / `AITI_CMD_LOG_RECENT_LIMIT`，超出先进先出）。

## 安装

暂不在默认 npm bundled 里——需显式安装：

```sh
pi-web 扩展管理 → 搜索 @aiti-ai/aiti-cmd-log
# 或
npm install @aiti-ai/aiti-cmd-log
```

安装本扩展会**自动注册 `pi-cmd-log` pi 插件**：本扩展 package.json 声明
`piWeb.piPlugins`，aiti-extman 在依赖 reconcile / 扩展启用时把它写进
`<agentDir>/settings.json` 的 packages（版本取自本扩展对 `@aiti-ai/pi-cmd-log`
的依赖声明，单一来源）：由 pi 官方包管理器安装，并在每次会话启动时
reconcile——TUI 与 pi-web 全部开始记录命令全量输出。registry 不可达或版本
未发布时，pi 警告、跳过、稍后重试——**会话绝不因插件而挂**。opt-out：
`<agentDir>/pi-plugin-provision.json` → `{"disabled": true}`。不装本扩展则
不声明；插件也可独立安装：`pi install npm:@aiti-ai/pi-cmd-log`。

## 集成关系

| 对象 | 效果 |
|---|---|
| `pi-cmd-log` 插件 | 本扩展自动注册（见上）；一切数据之源 |
| `aiti-cmd` | 其 running 行出现「日志/tail」按钮，经 `aiti-cmd-log.openFullLog` 客户端服务打开跟随窗；其 full-log API 承载运行中命令数据 |
| `aiti-msg-smart` | 日志行/划选打开其弹层（复制 / 引用 / 填充 / 新会话）；未装时日志保持纯文本 |
| composer（`pi-web.composer`） | 跟随窗的 `@` 按钮把当前日志文件（已知行号时带行范围）引用到当前会话输入框 |
| 都不装 | 本扩展侧栏面板仍可独立浏览既有 `cmd-logs` 存储 |

## 数据

只读访问 pi-cmd-log 存储 `<pi agent dir>/cmd-logs`（可用 `PI_CMD_LOG_DIR`
覆盖）。本扩展不写该目录；整目录可随时删除，可再生。

## 本地开发

```sh
npm run build:client                # 刷新 dist/
```

pi-cmd-log 插件是普通 npm 依赖（`dependencies` 里的 `@aiti-ai/pi-cmd-log`）：
`pi-plugins/pi-cmd-log` 发版后 bump 该范围即可——settings 声明由它推导。

## 测试

服务端数据层测试见兄弟扩展 `aiti-cmd`（`full-log.test.mjs`）；本扩展客户端由
容器 e2e 全链路覆盖。
