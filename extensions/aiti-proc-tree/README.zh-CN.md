# aiti-proc-tree — 子进程管理

树形列出 pi-web 生态派生的子进程（终端 / 隧道 / 子代理 / 外部 Agent / 宿主后代），
显示 CPU、内存、运行时长与命令行，可结束单个进程或整棵子树。

面板**只在打开时采样**（dock 展开或浮窗可见）；折叠 dock 或隐藏页面即停止客户端
轮询，服务端零定时器。

## 显示范围

| 来源 | 发现方式 |
|---|---|
| 宿主树 | `process.pid` + `bin/pi-web.js` / `next dev` 祖先链 + `/proc` ppid 图 |
| aiti-cmd 终端 | `aiti-cmd.procs` 服务（in-process + detached）+ `~/.pi/agent/aiti-cmd-host/registry/*.json` |
| service-tunnels | `service-tunnels.procs` 服务 + `registered-pids-<ppid>.json` + `SERVICE_TUNNELS_*` 标记 |
| 子代理 | `aiti-subagents.procs`（attached）+ `/tmp/pi-subagents-*/async-subagent-runs/*/status.json`（detached） |
| 外部 Agent | `~/.pi/agent/agent-starter/registry/*.json`、`bridge-registry.json`、`aiti-acp-agent.procs` |

**不采集无关进程**：全量只读 `stat` 建 ppid 图，只对可见集合读 `status/cmdline/cwd`
（env 标记只读种子进程）。`showUnknown` 开关仅列出 stat 级只读信息。

## 操作

- 六列均可点击排序（名称 / PID / CPU / 内存 / 子树内存 / 时长，再点翻转升降序）；
  子树内存 = 本进程加其全部子进程的内存合计（RSS 累加，共享页按进程重复计算，
  悬停 tooltip 会说明可能偏高）；点击行打开
  详情抽屉：完整命令行、cwd、白名单环境变量、TCP 监听端口、父/子进程，以及「结束进程」「结束子树」
  操作；终端行可「打开终端」（双击行同效），外部 Agent 行可「打开会话」。监听端口按需查询
  （每个抽屉行一次 `/listen/<pid>` 请求，采样循环零开销）：Linux 读 `/proc/net/tcp{,6}` +
  fd socket inode 反查（纯 /proc 无 spawn），macOS 用 `lsof`、Windows 用 `netstat -ano`
  （异步 spawn，TTL 缓存；工具缺失/超时降级为可见提示，绝不阻塞）。装了
  service-tunnels 时每个端口附带身份标注：隧道对齐（名称/类型/协议/URL）+ 回环
  协议探测（http/https/tcp + 页面标题）。
- kill 护栏：同 uid、保护名单（init / 扩展宿主 / pi-web CLI / 其它实例）、仅已识别
  归属、二次确认、`kill-audit.jsonl` 审计。
- 侧栏 dock 块：同一棵树的紧凑只读版（分组带计数、深度缩进、CPU 列，顶部统计行）；
  头行带进程总数徽标与「打开完整面板」按钮；行点击直达浮窗（详情/结束进程在浮窗）。
  从 dock 打开的浮窗关闭后自动回到 dock；在 dock 头部 ⋮ 关闭则是彻底关闭。

## 小屏适配

版式跟随**面板自身宽度**（ResizeObserver），不看窗口：浮窗可任意拉宽，手机上则铺满视口。

- 窄面板（≤760px，即停靠抽屉后行区不足约 440px）：详情改为整面覆盖的抽屉（左上角「←」返回）；
  手机（视口 ≤640px）上系统返回键先收抽屉，再收面板。
- 行区 ≤480px：紧凑列宽、行操作常显、去掉 ⋯（点行本身就是看详情）。
- 行区 ≤380px：隐藏「时长」列；名称/PID/CPU/内存/子树内存保持单行数值，不再折行。
- 宽面板下停靠的详情抽屉会预留 320px，表格自动回流，任何一列都不会被抽屉盖住。

## 开发

```bash
cd extensions/aiti-proc-tree
npm install
node tools/build-client.mjs
node --test test/core.test.mjs
node tools/deploy.mjs
```

零运行时依赖；纯逻辑在 `core.ts`（服务端经 jiti 转译加载，扩展热重载即生效——共享 .cjs 会被
Node 进程级 require/import 缓存钉死；客户端打包同一份模块）。
