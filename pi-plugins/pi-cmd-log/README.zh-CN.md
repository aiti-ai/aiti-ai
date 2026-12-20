# pi-cmd-log

pi bash 工具调用的全量命令输出日志。

[English](./README.md) · 简体中文

## 关于 aiti

本包来自 [aiti](https://aiti.pw/)（GitHub 组织 [aiti-ai](https://github.com/aiti-ai)）——
一个以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台生态：**aiti-agent** Web 工作台
（基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建）+ 开发工具内的调试注入
（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

**可独立使用**：任何 pi（coding agent）用户均可直接 `pi install npm:@aiti-ai/pi-cmd-log`，
单独获得本包全部能力——tee 捕获、重定向捕获、`/dev/null` 捕获、截断转存、
会话索引、`cmd_log_list` AI 工具与 `/cmd-log` TUI 命令——不依赖 aiti 其它任何组件。

**也可配合 aiti-agent 使用**（自托管 Web 工作台，浏览器主操作面）：
[aiti-cmd-log](https://aiti.pw/extensions/aiti-cmd-log.html) pi-web 扩展会在启动时
自动注册本插件，并在捕获的日志之上提供可视化查看器（侧栏面板 + 运行中跟随窗）。

当命令通过管道接进过滤命令（`tail`、`head`、`grep` 等）时，被丢弃的那部分流
既到不了终端、也进不了会话转录和 pi 的截断 temp file；当命令把输出重定向进
自己的文件（`build > log`）或 `/dev/null` 时，那部分输出根本到不了工具。
本插件把这些全部保留下来：

- **tee 捕获** — 执行前把 `cat x | tail -10` 改写为 `cat x | tee <log> | tail -10`，
  完整流落盘，而模型看到的输出与不装时完全一致。**每条管道只在第一个过滤命令前**
  插一个 tee：后面过滤命令的输入已经是这次捕获的子集。tee 段是有界写入：
  全量透传给下游，但每个日志文件最多保留 `PI_CMD_LOG_MAX_TEE_BYTES`
  （默认 100 MiB）。
  模型仍只看到收窄后的输出（省上下文）；完整流保存在磁盘上，之后随时可以细看，
  无需重跑命令。
- **重定向捕获** — 命令自己把输出写进文件时（`build > log 2>&1`、`2>> err.log`、
  `&> all.log`），目标路径记入 live 登记（运行中可跟随），结束时把一份副本转存进
  存储区。fd 复制（`2>&1`）、输入重定向以及 `/dev/null` 以外的设备目标
  （`/dev/stdout` 等）忽略；含未解析展开（`$OUT/x`）的目标跳过。
  同一命令里的字面量 `cd` 会移动相对目标的基准（`cd build && make > out.log`
  保留为 `build/out.log`）；子 shell 与 `$(...)` 内的 cd 不外泄，
  `cd $DIR` 这类解析不了的 cd 之后的相对目标宁可跳过也不猜。
- **`/dev/null` 捕获** — 输出重定向到 `/dev/null`（任意 fd：`> /dev/null`、
  `2>/dev/null`、`&> /dev/null`）时改道经过一个共享 fd，由同一个有界 tee 消费，
  被丢弃的输出照常落盘并受同样的单文件上限约束。该 fd 每次 bash 调用只打开一次
  （循环体里只是复制它），命令的退出码不受影响，输入重定向（`< /dev/null`）不动。
- **截断转存** — pi 自身把超长输出截断到 `/tmp` 下的 temp file 时，该文件会被
  复制进持久存储区。
- **会话索引** — 每条完结的 bash 调用一行 JSONL（命令、改写后命令、退出码、
  时长、tee 日志、重定向日志、temp file、预览）。
- **live 登记** — 命令运行期间，其 tee 路径与重定向路径可在
  `live/<sha1(toolCallId)>.json` 发现（aiti-cmd 查看器读取它来 tail 运行中的命令，
  重定向输出也在内）。完结条目只由 TTL 清理回收。
- **`cmd_log_list` 工具** — agent 可以列出本会话已捕获的 bash 输出（完成 + 运行中）
  及其磁盘日志路径，然后用自带的文件读取工具打开。每份日志以 `#` 注释头开始，
  随后是一条以 `---- full output from:` 开头的分隔线：其后全部是原始输出，
  AI 无需额外工具就知道如何解析。

## TUI 命令

`/cmd-log` 是 `cmd_log_list` 工具的人类面板——不离开会话即可浏览捕获的日志：

- `/cmd-log` — 选一条记录，再选 tail（跟随）/ open（$EDITOR 打开）/ path（显示路径）
- `/cmd-log list [n]` — 纯文本列出最新 n 条
- `/cmd-log tail [n]` — 全屏跟随视图：文件变化即刷新（fs.watch 事件驱动，无轮询定时器），
  `up`/`down` 回看，`r` 重载，`q` 关闭
- `/cmd-log open [n]` — 在 `$EDITOR` 打开日志（超过 2 MiB 时取末尾 2 MiB）
- `/cmd-log path [n]` — 显示磁盘日志路径

`<n>` 为列表里的 `#index`（省略 = 最新一条）。pi-web 会话里同样的数据由
aiti-cmd-log 查看器消费；本 TUI 命令在 pi 能跑的任何地方都可用，包括纯 SSH 会话。

## 安装

三条路径——任选其一：

1. **自动（推荐）** — 安装
   [`aiti-cmd-log`](https://aiti.pw/extensions/aiti-cmd-log.html) pi-web 扩展：
   其启动过程把本插件声明进 `settings.json` packages，由 pi 自带的包管理器在每次
   会话启动时安装 + reconcile（退出方式：`<aiti-cmd-log configDir>/plugin-provision.json`
   写 `{"disabled": true}`，或设 `AITI_CMD_LOG_NO_PLUGIN=1`）。
2. **手动** — `pi install npm:@aiti-ai/pi-cmd-log`（npm 清单里带 `auto: false`，
   pi-web 不会自行安装）。
3. **单次试跑** — `pi -e ./path/to/pi-cmd-log`。

新 pi 会话下次启动生效；已运行会话保持现状。

若配置了不止一份副本（npm pin + 本地检出，或同一个包列了两次），只有第一个匹配的
`settings.json` `packages` 条目所指的副本会注册；没有这样的条目时先加载的副本胜出。
被跳过的副本只打一行日志、不注册 hook 与工具，`cmd_log_list` 永不冲突。
`AITI_PLUGIN_DUP_FORCE=1` 可加载所有副本（调试用）。

## 数据

一切都在 `<pi agent dir>/cmd-logs` 之下（`PI_CMD_LOG_DIR` 可覆盖），
目录 `0700`、文件 `0600`：

```
index/<sessionId>.jsonl   每条 bash 调用一行
outputs/<id>.log          tee 捕获、转存的 pi temp file、命令自己重定向
                          文件的副本（redirect-*.log）
live/<hash>.json          运行中调用：tee 路径 + 重定向路径（TTL 回收）
.last-clean               清理标记
```

重定向副本保留命令实际写入的路径（索引行里的 `source`），因此即使原文件
（如某个 `/tmp` 构建日志）已被清理，查看器仍能显示日志来自哪里。

保留策略：索引 7 天，输出总量上限 500 MB（最旧优先，始终保留最新 50 个文件），
live 条目 24 小时。清理是惰性的——每 24 小时至多一次，由索引写入触发。
整个目录随时可删，可再生。

## 日志文件头

每个 tee 捕获以一段简短注释头开始，随后是 `---` 分隔线：

```
# pi-cmd-log · tee #0 · 2026-12-13T09:49:22.282Z · session <id>
# command: seq 100|grep 1|tail -5
# content after --- is the raw output of: seq 100|
---
<原始流>
```

分隔线换行之后的全部内容就是逐字节一致的捕获流，二进制捕获按分隔线截取即可恢复。
注释中的命令文本逐行带 `#` 前缀，无法伪造分隔线：第一条 `---` 行永远是真的。

重定向副本是原始的：它们是命令所写文件的逐字节副本，没有头注释、没有分隔线。

## 配置

被视为过滤命令的命令集合可在 `<pi agent dir>/pi-cmd-log.json` 配置
（`PI_CMD_LOG_CONFIG` 可覆盖）：

```json
{
  "extraCommands": ["my-filter"],
  "disabledCommands": ["awk", "sed"]
}
```

内置：`tail head grep egrep fgrep rg awk sed cut sort uniq jq wc`。
生效集合 =（内置 ∪ extra）− disabled。文件在进程内**首次 bash 调用时读取一次**，
永不 watch：运行中的会话保持原集合，下一个 pi 会话读到改动。文件缺失或损坏时
回退内置默认。aiti-cmd-log 查看器为该文件提供设置卡片（dock 工具条上的 ⚙）。

## 安全性

改写策略是保守的：含进程替换、`|&` 管道、管道头即过滤命令、带赋值前缀或路径限定
的过滤段、以及 unbash 报错的命令一律不改写（仍会索引；`wrapped === command`
可识别）。支持 heredoc：只在插入位置位于 heredoc 流之外（首个 body 之前或最后一个
结束定界符之后）时才插 tee，因此 `EOF` 之后运行的过滤命令会被捕获，而会落进
heredoc 内容里的插入被跳过。支持命令替换与反引号：unbash 给出绝对位置，
tee 会落在 `$(...)` / 反引号内部的正确偏移。输出可能含密钥；存储区仅本地用户可读。

## 已知捕获盲区

只有到达捕获点的内容才会被保留：管道第一个过滤段上游的流、命令自己重定向进去的
文件、或替代输出重定向到 `/dev/null` 的受管日志。仍然捕获不到的：

- 来自 `/dev/null` 的**输入**重定向（`cmd < /dev/null`）——没有写出任何东西，
  无可保留。
- **其它设备目标**（`cmd > /dev/stdout`、`2> /dev/stderr`、`> /dev/tty`、
  `> /dev/full`）原样不动：只改写 `/dev/null`。
- **变量背后的 `/dev/null`**（`$NULL`、`"$DEV_NULL"`）或解析器无法解析的结构
  产生的，不做识别（不猜）。
- **解析不干净的命令**永不改写（保守策略）；其 `/dev/null` 输出照旧丢失。

受管的 `/dev/null` 日志与管道捕获由同一个有界 tee 写出
（`PI_CMD_LOG_MAX_TEE_BYTES`，默认 100 MiB，含头注释），因此失控循环不会写满磁盘：
tee 到达上限即停止写入但继续消费，命令永远不会收到 SIGPIPE。

## 查看器

- **aiti-cmd-log**（pi-web 扩展）：已完结命令的侧栏面板 + 从 aiti-cmd 运行中列表
  （或聊天区 Log 按钮）打开的浮动跟随窗。窗口会标注命令写入的文件：已转存的重定向
  副本按原路径展示。
- **aiti-cmd**：运行中行带跟随窗打开按钮（仅在安装了 aiti-cmd-log 时出现）。

## 测试

```sh
npm install && npm test
```

## 文档

- 中文文档: <https://aiti.pw/extensions/pi-cmd-log.html>
- Documentation (English): <https://aiti.pw/en/extensions/pi-cmd-log.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT
