# 动作原语与交互步骤

> 本文是 `video-authoring` skill 的参考文档，按需 read；入口与工作流见 [../SKILL.md](../SKILL.md)。

## 动作原语（v1 全集）

| action | 必填字段 | 常用可选字段 | 说明 |
|---|---|---|---|
| `goto` | url | waitUntil, timeoutMs | 打开页面 |
| `click` | selector | timeoutMs | 单击 |
| `dblclick` | selector | timeoutMs | 双击 |
| `hover` | selector | timeoutMs | 悬停 |
| `type` | selector, text | delayMs, timeoutMs | 点入焦点后逐字输入 |
| `press` | key | selector | 按键（可先聚焦某元素） |
| `scroll` | dy 或 dx | selector, dy, dx | 滚动元素或窗口 |
| `wait` | ms | | 固定等待 |
| `waitFor` | selector | state(visible/hidden/attached/detached), timeoutMs | 等待元素状态 |
| `select` | selector, value | timeoutMs | 在原生 `<select>` 中选项（value；label 亦可） |
| `highlight` | selector | ms, color | 高亮框（自动持续到旁白结束） |
| `evaluate` | fn | timeoutMs | 页面表达式，假值即失败（就绪断言） |
| `verify` | asserts | url, waitUntil, timeoutMs | 断言步骤（title/url/visible/hidden/text/count/attribute/status），断言原语与 guard/expect 共用同一引擎（`runner/checks.mjs`），全部失败一次性列出；可配旁白/覆盖层，进时间轴（详见 [desktop.md](./desktop.md)） |
| `screenshot` | | name | 命名截图产物 |
| `switch-page` | | to(opener/popup/last), urlContains, titleContains, index | 切换录制页（多窗口演示）；给定多个条件时全部匹配 |
| `ai-decide` | id, prompt, output | context, schema, timeout, onTimeout, until, pace | 决策点：AI 现场决策写 vars；`until` 校验目标状态并在失败时回灌继续 |
| `user-confirm` | prompt | id, detail, kind(confirm/choose/input), options, output, timeout, onTimeout, onCancel, pauseCapture | 暂停等人工确认/选择/输入（浮窗卡片） |

> 跨 iframe 的步骤加 `frame: "iframe 选择器"`（如内嵌 AI 窗）；弹窗/新标签页用 `capture.followPopup` 或 `switch-page` 切过去、再切回来。

## 步骤闸门（guard / expect）

每个动作都可带 `guard`（动作前）与 `expect`（动作后）两个断言数组，词汇与示例见
[authoring.md](./authoring.md) 的自校验一节，字段见 [schema.md](./schema.md)。

```jsonc
{ "action": "click", "selector": "#save",
  "guard":  [{ "kind": "idle", "quietMs": 300 }, { "kind": "selector", "selector": "#save", "state": "enabled" }],
  "expect": [{ "kind": "text", "any": ["已保存", "Saved"], "timeoutMs": 8000 }] }
```

- 未就绪不执行动作（guard 失败）；效果未出现不结束步骤（expect 失败）。
- `onFail`：abort / ai-fix / skip-step / skip-segment / mark / retry；失败可进 AI 修复环并重跑。
- 默认强制：变更类动作自动加 `idle` 闸门，桌面输入（带窗口标题）自动加聚焦闸门；
  步骤 `checks:"off"`、场景 `checks` 配置、运行时 `checks:"off"` / `--no-checks` 可特例。

## 人工确认（user-confirm）

需要人工介入的环节（登录、切设备、选数据）用 `user-confirm`：runner 暂停，pi-web 页面弹出
**浮动确认卡**，用户点「继续」后恢复。

```jsonc
{ "action": "user-confirm", "id": "login", "kind": "confirm",
  "prompt": "请先完成登录，然后点继续", "detail": "登录后页面会跳到工作台",
  "timeout": 300, "onTimeout": "abort", "onCancel": "abort", "pauseCapture": true }
```

- `kind`：`confirm`（默认）/ `choose`（配 `options: [...]`）/ `input`（配 `output: "var:name"` 存值）。
- 超时/取消策略：`onTimeout` / `onCancel` = `abort` | `continue`；`timeout: 0` 表示不限时。
- `pauseCapture`（默认 true）：jpeg-stitch 录制期间暂停采集，等待时间**不会进成片**；
  `false` = **保留等待**（适合自动化难的手动操作 / 教学引导）。
- `showInPage`：在录制页面顶部显示操作提示；保留等待时默认 true，剪掉时默认 false。
- 场景级默认：`"interaction": { "pauseCapture": false, "showInPage": true }`，单步可覆盖。
- 保留等待 + 录屏时，若要用户真的操作页面，需要 `target.headless: false`（headless 会 warning）。
- 想在虚拟桌面（而非本机桌面）上观看/操作：`target.display: "vnc"`（aiti-ui-env 扩展；headless 会被强制关闭），
  面板头部也可临时选「显示：虚拟 VNC」，不改 scene.json。
- `capture.mode: video` 无法暂停（录成静止帧，会有 warning）；live 模式正常等待。
- dryrun 会跳过该步，避免预演被卡住。
- 也支持 `POST /interaction-answer` 与 agentTool `video_answer_interaction` 兜底。
