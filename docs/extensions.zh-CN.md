# 扩展

> 使用指南（安装插件、显示位置、与终端的区别）：[在 Pi Web 里使用 pi 插件](./pi-plugins.zh-CN.md)。

<!-- bundled-extensions: 76 -->

扩展体系是本 fork 相对上游 pi-web 最大的增量。它把浏览器界面变成宿主：扩展可以随 npm 包分发、放在 `~/.pi/web/extensions`，或来自已安装的 pi 包；它们能增加服务端路由、客户端面板、能力接管和智能体后端，而无需改 UI 源码。

本页是面向开发者的契约。宿主内部实现见 [ARCHITECTURE.md](../ARCHITECTURE.md) 第 3 节与 [docs/agents/extensions.md](./agents/extensions.md)；与上游的有意差异见 [docs/fork-divergences.md](./fork-divergences.md)。

## 1. 扩展的来源

| 层 | 位置 | 说明 |
|---|---|---|
| bundled | `<pkgDir>/extensions/` | 随 `@aiti-ai/pi-web` 分发；70+ 个包；基线层。`PI_WEB_BUNDLED_EXTENSIONS_DIR` 可覆盖根目录。`extensions/demo`、`extensions/sm-demo-source`、`extensions/aiti-crash-fatal` 与 `_shared` 不随包。 |
| user | `~/.pi/web/extensions/` | 安装或手工部署的扩展；`PI_WEB_EXTENSIONS_DIR` 可覆盖。 |
| extra | `PI_WEB_EXTRA_EXTENSIONS_DIRS`（逗号分隔） | 有序的中间层，用于共享或团队目录。 |
| dev | `<pkgDir>/dev-exts/` | 目录存在时才生效（开发检出）。 |
| pi-plugin | 已安装 pi 包中声明 `piWeb` 的扩展 | 从 pi 的包位置发现；只读，宿主不会代装。`PI_WEB_PI_PLUGIN_TIER=off` 关闭该层；`PI_WEB_PI_PLUGIN_DIRS` 追加根目录。 |

同 id 仲裁：包版本更高者胜；版本相同或读不到时按 `source pin > dev 优先 > 根目录优先`，根目录优先为 `user > extra > dev > pi-plugin > bundled`。bundled 永远是兜底，因此用户副本会覆盖随包版本。

开发隔离：`PI_WEB_DEV_DIST=1` 把默认根切到 `~/.pi/web-dev/*`，dev 实例不会加载或改动生产扩展集。显式 `PI_WEB_EXTENSIONS_DIR` / `PI_WEB_DATA_DIR` 始终优先。

## 带网页卡片的插件

这些插件在 Pi Web 里画成[网页卡片](./integrations.md#web-cards-for-extension-tools-and-commands)，在命令行的 pi 里仍是原来的 TUI。

| 插件 | 显示什么 |
| --- | --- |
| `npm:@agegr/pi-ask-user` | AI 用卡片问你选择题。可以先试 `/ask-user-demo` |
| `npm:@agegr/pi-tic-tac-toe` | `/tic-tac-toe`：和 AI 下井字棋的棋盘 |
| `npm:@agegr/pi-buddy` | `/buddy`：右侧标签页里的 3D 机器人，跟着 AI 的状态动 |
| `npm:pi-context-view` | `/context`：上下文用量，以及平时看不到的系统提示词、工具定义和注入内容 |
| `npm:@quintinshaw/pi-dynamic-workflows` | `/workflows`：在右侧标签页里查看运行中和已保存的 workflow，以及各阶段和 agent 的结果 |
| `npm:pi-resume-check` | `/resume-check`：当前路径外的消息和工具结果，以及最近一次压缩的保留起点 |

## 2. 包结构

一个扩展就是普通 npm 包，带 `piWeb` 块：

```json
{
  "name": "@aiti-ai/aiti-example",
  "version": "0.1.0",
  "piWeb": {
    "protocol": "1.0",
    "extensions": [{ "id": "aiti-example", "entry": "./index.ts" }]
  },
  "scripts": { "build:client": "node tools/build-client.mjs" },
  "dependencies": { "@aiti-ai/ext-shared": "^0.1.37" }
}
```

- `piWeb.protocol` 是扩展协议（当前 `1.0`）；`aitiExtProtocol` 作为旧字段回退接受。设置 `PI_WEB_EXT_PROTOCOL_STRICT=1` 时，宿主拒绝不兼容、缺失、非法或过新的声明；否则只记一条警告并保留兼容层。
- `piWeb.host` 声明扩展需要的 pi-web 版本（版本范围；可选 `piWeb.hostFeatures` 标注抬高下限的 core 功能）：

  ```json
  "piWeb": {
    "protocol": "1.0",
    "host": ">=0.22.0",
    "hostFeatures": { "session-restart": "0.22.0" },
    "extensions": [{ "id": "aiti-example", "entry": "./index.ts" }]
  }
  ```

  范围支持 `>=` `>` `<=` `<` `=` `^` `~`、部分版本（`0.22` / `0.22.x`）、`*`、`||` 与连字符区间。排序按 fork 版本
  `X.Y.Z-aiti.N` 的 dpkg 语义（`0.22.1-aiti.2 > 0.22.1 > 0.22.0`），不是 npm semver 的 prerelease 语义。扩展管理器在
  **替换已安装版本之前**预检：下限高于当前 pi-web 时默认拒绝（返回 `host_incompatible`），可显式「仍然安装」，覆盖记录进
  安装元数据；批量更新逐项跳过。宿主加载时对绕过安装器的扩展告警并标徽，`PI_WEB_EXT_HOST_STRICT=1` 才拒载。发布门禁会
  拒绝「下限高于当前仓内 pi-web 版本」的扩展。未声明 = 旧扩展：不提示、不标徽。
- 字符串条目（`["./index.ts"]`）从包名派生 id：去掉 `@aiti-ai/` 前缀，其他 scope 原样保留（`@scope/thing`）。对象条目显式指定 id。id 最多含一个 `/`，会作为 URL 与数据目录片段做校验。
- 条目的默认导出是 `PiWebExtension` 对象（`lib/ext/types.ts`）：`id` 必须等于派生 id，可选 `client`、`ui`，以及服务端钩子。
- 一个包可声明多个扩展；每个都有自己的 id、数据目录与客户端 bundle。
- `piWeb.keybindings` 声明默认快捷键（协议 1.0 的附加字段；也可在入口里声明 `keybindings`，入口优先）：

  ```json
  "piWeb": {
    "protocol": "1.0",
    "extensions": [{ "id": "aiti-example", "entry": "./index.ts" }],
    "keybindings": [
      { "command": "composer.openModelSelector", "key": "mod+shift+m",
        "when": "!terminalFocus && !dialogOpen", "title": "i18n:kb.selectModel" }
    ]
  }
  ```

  `key` 全平台生效，`mac` / `win` / `linux` 可覆盖；`mod` = macOS 上 ⌘、其余 Ctrl，`[KeyM]` 是物理键，两段键用空格分隔。`when` 是上下文布尔表达式，支持比较（`platform == mac`）。`command` 用宿主动作（`composer.openModelSelector`、`composer.focus`、`core.session.new`…）或本扩展的 `ext.<id>.<name>`：宿主动作公开可绑，别的扩展的私有动作会被拒绝。键位随清单下发，所以扩展 bundle 还没加载时也生效；停用扩展即撤键位。运行时用 `ctx.keybindings.register()` 增删单条；`ctx.actions.define()` 发布带标题、分类与处理函数的动作。用户覆盖存放在 `~/.pi/agent/pi-web-bindings.json`，由 `aiti-hotkeys` 的面板管理。
- `piWeb.cli` 声明终端命令命名空间：`pi-web <name> …` 会在 pi-web CLI 进程里用 jiti 加载入口（TS 可直接跑）并调用其 `run(ctx)` 导出（或默认导出）。ctx 携带 `argv`（命名空间之后的全部参数）、`port`、`basePath`、`webRoot`、`extensionsRoot`、`dataRoot`、`agentDir`、`piWebVersion`、`extension` 与 `running`（应答中的实例，没有则 null）。内置命令名（`start`、`status`、`stop`、`update`、`pi`…）保留；按根目录优先级取第一份声明，冲突会在 stderr 提示。入口返回退出码（`undefined` = 0）。参考示例：`extensions/demo/cli.ts`；`aiti-extman` 的 `ext` 命名空间就是这么注册的。

随包扩展常用结构：

```
extensions/aiti-example/
├── index.ts            # 服务端入口（TypeScript，jiti 运行时加载）
├── server/             # 可选：index.ts 引入的服务端模块
├── client/src/         # 客户端源码（TSX），构建到 dist/
├── dist/               # 构建产物（gitignore；随 npm 包分发）
├── tools/              # build-client.mjs、deploy.mjs
├── icons/ + icon.svg   # manifest 图标
├── skills/             # 扩展 AI 助手的技能
├── AGENTS.md           # 供 AI 助手阅读的开发笔记
└── package.json
```

## 3. 服务端

服务端入口在 Next.js 服务进程内由 jiti 加载，TypeScript 直接运行、无需构建。钩子（`lib/ext/types.ts`）：

- `startup(ctx)` / `shutdown(ctx)`——获取与释放进程级状态。
- `api(req, ctx)`——处理 `GET|POST|… /api/extensions/<id>/...`；返回 `undefined` 表示放行。路由按最长已加载 id 前缀匹配，带 scope 的 id 也可用。
- `middleware(req)`——对每个请求运行，位于核心 DNS-rebinding 网关之前。
- `onAgentSession(info)` / `onAgentSessionEnd(info)`——挂接会话；实现必须幂等，因为空闲回收或热重载后宿主可能再次调用。
- `subscribeEvent(listener)`——会话事件流；宿主会回收上一轮订阅。

上下文（`ExtServerContext`）字段：

| 字段 | 用途 |
|---|---|
| `ctx.id`、`ctx.dir` | 扩展身份与代码目录（只读资产）。 |
| `ctx.configDir` | 配置与关键小状态（由 `aiti-configs` 备份）。 |
| `ctx.stateDir` | 不可再生的数据：归档、历史、统计、数据库、用户产物。 |
| `ctx.cacheDir` | 可再生的数据：缓存、venv、日志、大文件；`rm -rf` 后自动重建。 |
| `ctx.core` | `listSessions`、`getRunningSessionIds`、`getHomeDir`。 |
| `ctx.services` | 跨扩展服务定位（`provide`/`get`/`require`/`onChange`），key 带所属扩展前缀。 |
| `ctx.features` | 功能开关读取与变更通知。 |
| `ctx.sessionProviders` | 注册智能体后端。 |
| `ctx.usageAdapters`、`ctx.sessionAnnotations`、`ctx.invokeAI` | 用量/配额适配器、会话标注、宿主侧模型调用。 |

数据位于 `<webRoot>/data/<id>/`（`PI_WEB_DATA_DIR` 可覆盖根）。带层级的 id 映射为嵌套目录。**禁止**把数据库、日志或大文件写在 config 根：config 层要求小、可读、进配置备份。

## 4. 客户端

`client/src` 由包内 `build:client` 脚本构建到 `dist/`（Vite 走共享构建助手；部分包直接拷贝预构建 `.mjs`）。manifest 按需返回 bundle，客户端宿主模块（`ctx`）提供：

- `ctx.registerItems(slot, items)`——向工具栏、会话行、停靠面板、弹窗、设置页接管等插槽注册条目。插槽的权威类型是 `lib/ext/types.ts` 的 `ExtSlotName`，镜像由 `extensions/_shared/ext-entry-contracts.test.mjs` 固定，拼错会测试失败而不是静默不渲染。
- 条目可用 `meta: { label, icon, onClick }` 让宿主画按钮，或用 `render` 自绘；支持 `feature` 开关与两阶段加载的 `static` 标记。
- `ctx.registerExtService(...)` / `getExtService(...)`——跨扩展回调。插槽 `extra` 只传数据，行为走服务。
- `ui.provides`——能力接管：`session-delete` 隐藏内置删除按钮（`session-manager` 先归档）；`session-agent-source` 让 `session-manager` 拉取外部智能体会话；`queue-panel` 让 `ChatInput` 把队列交给扩展渲染。

扩展弹窗的宿主契约（浮动面板、右上角按钮、小屏全屏）由 `aiti-float` 与 `aiti-helper` 拥有；遵循契约，不要自己实现拖拽、缩放、位置持久化或角落按钮。

## 5. 共享库与依赖 reconcile

`extensions/_shared/` 是已发布的 `@aiti-ai/ext-shared` 包的源码（spawn 环境、exec 助手、dock 核心、图标、composer 契约助手）。它不是扩展，不随 bundled 层分发，而是作为独立 npm 包发布。

随包扩展**不携带** `node_modules`。首启时 `bin/bundled-extensions-reconcile.js` 汇总所有随包扩展的 `dependencies`，装进共享根 `<webRoot>/node_modules`（指纹幂等），再把 `extensions/node_modules` 链过去，模块解析即可走进共享根。若扩展在**服务端入口**新引入 `@aiti-ai/ext-shared` 的导出，必须在同一改动里抬升该扩展的依赖下界：运行时从共享根解析，而不是从仓库检出。

## 6. 构建、部署、重载

```bash
npm run build:client                       # 在扩展包内（或 tools/build-client.mjs）
node tools/deploy.mjs                      # 拷到 ~/.pi/web{,-dev}/extensions 并重载
node scripts/deploy-all.mjs --list         # 仓库级增量部署（--help 看参数）
curl -X POST http://127.0.0.1:<port>/api/extensions/reload
```

- 生产与开发实例的扩展根、数据根各自独立；跑 `scripts/deploy-all.mjs` 时显式传端口（`AITI_DEV_PORT`、`AITI_PROD_PORT`）。
- `GET /api/extensions/status` 报告禁用/失败条目、插槽、钩子、依赖与 pi-plugin 候选；`GET /api/extensions/manifest` 是浏览器加载的清单。
- 开发循环里不要跑 `next build`：它会写 `.next/` 并弄坏 dev server。
- 重载不会触发 `onAgentSessionEnd`；长生命周期状态必须可幂等重建。

## 7. 测试与发布

- 宿主测试：`npm test`（Next 应用、`bin/`、`components/`、`hooks/`、`lib/`、`public/` 与 `scripts/`）。
- 扩展测试与代码同目录（`extensions/<id>/*.test.mjs`）；单个文件用 `node --test <file>`。
- 每个随包扩展都以 `@aiti-ai/<id>` 发布；`tools/publish-all.mjs` 依据写进已发布 `package.json` 的 content hash 判断“是否变化”，`tools/release-audit.mjs` 把守脱敏、lockfile、LICENSE 与 dist。bundled 层本身随主包分发，用户无需逐个安装。
- 新建扩展从 `extensions/templates/ext-jsx-client/` 开始：脚手架、`piWeb` manifest 与契约测试期望都在里面。

## 8. 编写参考

- [docs/agents/extensions.md](./agents/extensions.md)——宿主内部、路由、能力清单。
- [ARCHITECTURE.md](../ARCHITECTURE.md) 第 3 节——结构、种类、插槽、加载与优先级。
- [docs/integrations.md](./integrations.md#host-extensions-shipped-in-a-pi-package)——从 pi 包声明网页扩展（`piWeb` manifest）。
- [extensions/_shared/README.md](../extensions/_shared/README.md)——共享库模块。
