# @aiti-ai/aiti-codehub-joplin

> 把 Joplin 的笔记与 todo 接入 [aiti-codehub](../aiti-codehub/) 工作项面板——独立第三方
> provider 插件，运行时注册只读 `joplin` 平台，走本机回环的 Joplin Web Clipper API

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的一部分——由 [pi](https://pi.dev) 驱动的个人 AI 开发工作台：**aiti-agent**（基于开源 [pi-web](https://github.com/aiti-ai/aiti-ai) 的自托管 Web 工作台），加上对主流开发工具的调试注入（aiti-devtools）与丰富的扩展体系。

- 工作台与主仓：<https://github.com/aiti-ai/aiti-ai>
- 站点：<https://aiti.pw>

分类：研发协作 · 标签：`codehub` · `工作项` · `joplin` · `笔记` · `todo` · `web-clipper` · `provider 插件`

## 它做什么

aiti-codehub 内置了大量平台，同时开放了运行时注册服务（`aiti-codehub.provider`），让一个平台可以**作为独立扩展**接入。本插件就是这条路径的参考实现：给工作项面板加一个 **Joplin** 平台，不改动 aiti-codehub 一行代码。

| codehub 概念 | Joplin |
| --- | --- |
| 工作项范围（项目） | 笔记本（`GET /folders`），外加虚拟「全部笔记」范围 |
| 工作项 | 笔记（`type: note`）/ todo（`type: todo`） |
| 状态 | `is_todo && todo_completed > 0` → 已完成，否则打开 |
| 描述 | 笔记正文——Markdown（HTML 笔记按净化富文本渲染） |
| 标签 / 附加字段 | `GET /notes/:id/tags`、来源 URL、截止日期 |
| 打开链接 | `joplin://x-callback-url/openNote?id=…` 深链 |
| 树徽章 | 打开数 + 上次「已读」以来的变化（每个范围封顶 1000） |

工作项面板、过滤器、AI 工具（`aiti_codehub_*`）与工作项选择器对 Joplin 自动生效——一切由 provider 描述符驱动，无需改任何代码。

## 安装

实验性扩展——目前以源码分发，尚未随版本发布或发到 npm。

1. 把本包放到 `~/.pi/web/extensions/aiti-codehub-joplin/`（双实例部署则 dev / prod 两个扩展根都放），reload pi-web。
2. 保持 [aiti-codehub](../aiti-codehub/) 已安装——插件向它注册，它缺席时插件自动闲置（`dependsOn: aiti-codehub`）。

## 配置

1. **Joplin 桌面端**：`工具 > 选项 > Web Clipper`——开启服务并复制显示的 token（默认端点 `http://127.0.0.1:41184`）。
2. **aiti-codehub 设置**：添加 **Joplin** 平台，粘贴 token，测试连接。

API 地址仅允许回环；远程 Joplin Server 是另一套协议，Web Clipper API 不支持。

## 边界

- **设计上只读**——codehub 工作项契约没有写路径，勾完成 / 建笔记请在 Joplin 里做。
- 指定笔记本内的关键词搜索是页内本地过滤（best-effort）；「全部笔记」范围走 Joplin 搜索引擎。
- 树徽章每个范围最多统计 1000 条（封顶指示）。
- 笔记内资源引用（`:/<id>` 图片）本版不做代理。
- 与 aiti-codehub 的启动顺序经扩展服务总线处理（`require` + `onChange`）——零轮询，任一侧 reload 都会自动重挂 provider。

## 安全

- token 只存服务端（`providers/joplin.json`，文件权限 0600），任何 API 不回显。
- Joplin 只接受 URL query 形式的 token，HTTP helper 在单一出口注入，并在每条错误信息里先脱敏，token 不会进日志或浏览器。
- 出站请求仅限回环地址。

## 开发

```bash
node --test tests/*.test.mjs   # 单测（全部合成 fixture）
```

类型检查（相邻检出提供 TypeScript）：

```bash
node ../../node_modules/typescript/bin/tsc -p .
```

## 许可

MIT
