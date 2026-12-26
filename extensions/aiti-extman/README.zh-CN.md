# @aiti-ai/aiti-extman

> 扩展管理器 —— 搜索/启停/安装/在线注册表

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库（aiti-agent，基于 pi-web）: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

分类: 系统工具 · tags: `extension` · `manager` · `registry`

安装/更新前按扩展声明的 pi-web 版本下限（`piWeb.host`）预检：需要更新宿主的更新会被拦下，可显式「仍然安装」；绕过安装器的扩展在面板里标徽。

## 命令行

管理器同时就是 `pi-web` 的 `ext` 命令命名空间：

```bash
pi-web ext list                    # 已装扩展、版本、启停状态
pi-web ext install npm:@aiti-ai/aiti-zcode-agent@next --trust
pi-web ext update --all --check
pi-web ext enable <id>
pi-web ext disable <id>
pi-web ext reload
pi-web ext reconcile               # 共享依赖 + pi plugins 声明同步
pi-web ext plugins                 # 扩展声明的 pi plugins 与 settings.json 对比
pi-web ext registry [query]        # 在线目录
pi-web ext status --port 20341 --base-path /win
```

用 `--port`（默认 `$PORT` 或 30141）、`--base-path`（默认 `$PI_WEB_BASE_PATH`）、`--root <webRoot>` 指定目标实例。命令离线可用（服务没启动也行）；有实例应答时，变更后会自动 reload（`--no-reload` 跳过）。

## 安装

随 **aiti-agent**（`@aiti-ai/pi-web`）捆绑发行——在工作台内的扩展管理器（ExtMan / 应用中心）启用即可。

手动安装：把本包放到 `~/.pi/web/extensions/aiti-extman/` 后 reload。

## 文档

- 中文文档: <https://aiti.pw/extensions/aiti-extman.html>
- Documentation (English): <https://aiti.pw/en/extensions/aiti-extman.html>
- 扩展注册表: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## 许可证

MIT
