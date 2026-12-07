# @aiti-ai/demo

> 全插槽演示扩展 —— 框架验证用，覆盖每个扩展点

## 来源 · Origin

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

This package is part of the **aiti** ecosystem — a personal AI development workbench powered by [pi](https://pi.dev): **aiti-agent** (a self-hosted web workbench built on the open-source [pi-web](https://github.com/aiti-ai/aiti-ai)) plus debug injection into mainstream dev tools (aiti-devtools) and a rich extension system.

- 工作台 / 生态仓库: <https://github.com/aiti-ai/aiti-ai>
- 官网 / site: <https://aiti.pw>

## 功能定位（中文）

扩展体系样板间：**一个包内两个扩展条目**（平台 `piWeb.extensions` 多条目能力）：

- `demo` —— 全插槽自检面板 + **能力矩阵**（37/40 扩展点）+ feature 开关示例（布尔/文本）+ agent hooks / skills / 配置文件；
- `demo-lazy` —— 按需加载样板（`clientImmediately:false`，首次点击才拉 bundle）。

覆盖的插槽/钩子以自检面板里的「能力矩阵」为准：插槽行按 live manifest 实时解析，接管类插槽（modelSelector / pathPicker / fileViewer 等）只列出、不演示。

It is also the canonical reference for the extension contract: the self-check panel renders a **capability matrix** resolved against the live manifest, plus feature flags, agent hooks, skills and config files. A second extension in the same package (`demo-lazy`) demonstrates on-demand bundle loading.

示例 · tags: `demo` · `framework` · `lazy` · `capability-matrix`

## 安装 / 部署

```bash
# 手动：整个目录复制到 <pi-web>/extensions/ 下（目录名任意，身份来自 package.json 的 piWeb）
cp -r demo ~/.pi/web/extensions/aiti-demo
curl -X POST http://127.0.0.1:30141/api/extensions/reload

# 或从扩展管理器安装 @aiti-ai/demo（两个条目会一起出现）
```

## 文档 · Documentation

- 中文完整文档（aiti-docs）: <https://aiti.pw/extensions/demo.html>
- English docs: <https://aiti.pw/en/extensions/demo.html>
- 扩展注册表 / registry: <https://aiti.pw/extensions/> · machine-readable <https://aiti.pw/extensions.json>

## License

-
