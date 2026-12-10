# 五子棋 · aiti-devtools 演示页

[English](./README.md) · 简体中文

Vue 3 + Vite 写的 15×15 五子棋。页面里注入了 **aiti-devtools**，所以除了你自己下，也可以把右侧「给 AI 的说明」交给 AI，让它代表你和这个页面对弈。

- 你执黑先手 / 执白后手（页面下方切换），页面电脑执另一色自动应手；
- 点棋盘格子落子；最后一手有标记，连五高亮；右上角悔棋 / 重开；
- 右上角「棋力 1–9」调电脑强度：6 是原始启发式，7–9 会算杀招并做 alpha-beta 搜索，1–5 更随性；
- 页面角落的调试器（准星 Inspect）就是 aiti-devtools 的入口。

## 多语言

界面支持英文、简体中文、繁体中文、韩语。当前语言存在 `pi-locale`（与工作台同一存储键、同一套浏览器语言匹配规则），没有存储值时按浏览器语言判断，仍无匹配就用英文。文案在 `src/i18n/messages/`，每种语言必须与英文包 key 一一对应、`{占位符}` 名称一致，`test/i18n.test.mjs` 会校验这两点。

## 运行

需要 **Node.js 20+**，并先启动 aiti-agent 工作台（默认 `http://127.0.0.1:30141`）。

```bash
npm install
npm run dev
```

打开终端里显示的地址（默认 <http://localhost:5173>）。工作台在别的端口时：

```bash
AITI_AI_URL=http://127.0.0.1:20341 npm run dev   # 工作台在别的端口
```

dev server 启动时会把本页的 MCP 端点注册给已安装的 agent（`~/.pi/agent/mcp.json` 等），所以**先起 dev server，再在工作台开新会话**。

## 一键启动并暴露（带登录）

`service-tunnels` 已作为 devDependency 装好（npm scripts 里 `sts` 从 `node_modules/.bin` 解析）。
它拉起 dev server 并暴露它监听的端口，**默认前面就挂着认证网关**，Ctrl-C 时连同整棵
子进程树一起收掉。

**1. 先建用户** —— 面板本身就要登录：

```bash
npm run sts:ui       # 网页管理界面 → http://127.0.0.1:4181
```

管理面板默认在登录门后面（它能建用户、改密码），首次访问会重定向到 portal 登录页。全新安装时网关
启动会打印 **break-glass** 账号（也存在 `~/.config/service-tunnels/initial-user.txt`），用它完成首次
登录，然后打开 **Users** 加一个真实用户。命令行等价做法：

```bash
npx sts auth user add demo --password 'DemoPass123!' --site default
```

真实用户一旦存在，break-glass 账号立即失效。面板与被暴露应用共用同一套用户库，但 cookie 按 host
隔离，所以两处各登录一次。只有在单用户机器上才考虑 `npm run sts:ui -- --auth none` 关掉认证门。

**2. 暴露：**

| 脚本 | 暴露方式 | 拿到什么 |
|---|---|---|
| `npm run sts` | 本地 vhost **+ 登录**（`--mode proxy --auth auto`） | <http://5173-auth.st.localhost:4180> |
| `npm run sts:open` | 本地 vhost **免认证**（`--mode proxy --auth none`） | <http://5173.st.localhost:4180> |
| `npm run sts:public` | 公网隧道 **+ 登录**（`--tunnel localtunnel --auth auto`） | `https://<随机>.loca.lt`，免账号 |

`sts:ui` 本身**没有登录**——只绑 `127.0.0.1`，拒绝陌生 `Host`（防 DNS rebinding），每个 POST 要带
会话级 CSRF token，信任边界是本机回环。需要远程管理时务必在前面挂认证，不要裸暴露该端口。

未登录请求会 302 到 portal 登录页（`/portal-<realm>/login`）；没有会话的情况下 dev server
本身不可达。全新安装时 portal 还会准备一个 break-glass 用户（启动时打印，存到
`~/.config/service-tunnels/initial-user.txt`），在第一个真实用户建好之前可用。

端口是探测出来的、不是写死的：5173 被占用、Vite 自增到 5174 时 vhost 也会跟着变。
需要透传参数就写在 `--` 之后，例如 `npm run sts -- --tunnel frpc --auth auto` 或
`npm run sts -- --site services`（独立认证域 + 独立用户库）。

## 让 AI 代表你下棋

1. 点页面角落调试器的**准星（Inspect）**；
2. 点右侧「给 AI 的说明」并确认发送（元素载荷会带上说明文字和 `pageId`）；
3. AI 自己读棋盘、落子，页面电脑自动应手，直到分出胜负。

说明文字保持短小（Inspect 载荷的文字上限是 512 字符），只写规则、布局、谁执什么和先后手——AI 自己读页面，不在这里教它接口。

## 工程说明

- `src/game.js`：纯规则（落子/胜负/悔棋/电脑棋力分级），零 Vue 依赖；
- `src/brief.js`：给 AI 的说明（按当前界面语言生成「你执黑/白、先/后手」）；
- `src/i18n/`：语言注册表、翻译工具与语言包，结构与命名对齐工作台 `lib/i18n/`；
- `src/App.vue`：棋盘与交互；`window.__gomoku` 只作为页面内部的最小操作面（不写进说明）；
- `test/`：规则、说明文本与 i18n 的单测（`npm test`）。

## 接入细节（为什么 `inject: false`）

`@aiti-ai/aiti-devtools-vite` 0.1.x 在纯 Vite 项目里会注入两次 launcher（SSR 兜底中间件 + transformIndexHtml），前者把 AI 窗指向同源 cockpit。demo 因此关掉插件的自动注入、在 `vite.config.js` 里自己注入一个 launcher 标签，保证 AI 窗指向 `AITI_AI_URL`（默认 30141）。插件本身仍负责桥、MCP 注册与资产服务。
