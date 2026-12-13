# @aiti-ai/demo

> 扩展体系样板间：全插槽自检 + 能力矩阵 + feature 开关，外加一个按需加载样例 —— 一个包两个扩展。

[English](./README.md) · 简体中文

## 关于 aiti

本包是 **aiti** 生态的组成部分——以 [pi](https://pi.dev) 为引擎的个人 AI 开发工作台与本地调试注入生态：**aiti-agent**（自托管 Web 工作台，基于开源项目 [pi-web](https://github.com/aiti-ai/aiti-ai) 构建，浏览器为主操作面）+ 各开发工具内的调试注入（aiti-devtools）+ 丰富的扩展体系。

- 工作台 / 生态仓库: <https://github.com/aiti-ai/aiti-ai>
- 官网: <https://aiti.pw>

## 这是什么

一个包内两个扩展条目（平台 `piWeb.extensions` 多条目能力）：

- **demo** —— 全插槽自检面板 + **能力矩阵**（覆盖 37/40 扩展点，插槽行按当前 manifest 实时解析）+ feature 开关示例（布尔与文本两种）+ agent hooks / skills / 配置文件；
- **demo-lazy** —— 按需加载样板（`clientImmediately: false`，首次点击才拉取 bundle）。

覆盖范围以自检面板里的「能力矩阵」为准；接管类插槽（modelSelector / pathPicker / fileViewer 等）只列出、有意不演示——它们会替换宿主 UI。

它同时是扩展契约的样板：两种 client 写法并列（`client/demo-client.mjs` 手写 hyperscript；`client/src/*.tsx` 用 JSX + npm 依赖，vite 构建成 `dist/demo-jsx.mjs`）。

标签：`demo` · `framework` · `lazy` · `capability-matrix`

## 安装

```bash
# 手动：整个目录复制到 <pi-web>/extensions/ 下（目录名任意 —— 身份来自 package.json 的 piWeb manifest）
cp -r demo ~/.pi/web/extensions/aiti-demo
curl -X POST http://127.0.0.1:30141/api/extensions/reload

# 或从扩展管理器安装 @aiti-ai/demo（两个条目会一起出现）
```

## feature 开关

| id | 类型 | 默认 | 作用 |
|---|---|---|---|
| `sessionRowMark` | boolean | 开 | 会话行上的 demo 芯片 |
| `statsChip` | boolean | 关 | 会话统计栏里的芯片 |
| `greeting` | string | `hello from the demo extension` | 会话信息面板里的文案 |

在扩展管理器里开关即时生效（client 用 `getFeatures` 读取、`onFeatureChange` 订阅，零轮询）。

## 文档

- 中文完整文档: <https://aiti.pw/extensions/demo.html>
- English docs: <https://aiti.pw/en/extensions/demo.html>
- 扩展注册表: <https://aiti.pw/extensions/> · 机器可读 <https://aiti.pw/extensions.json>

## License

MIT
