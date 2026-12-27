# 演示呈现：overlay / fx / annotate

> 本文是 `video-authoring` skill 的参考文档，按需 read；入口与工作流见 [../SKILL.md](../SKILL.md)。

## 覆盖层 overlay（演示讲解卡）

```jsonc
"overlay": {
  "type": "lower-third",              // lower-third | headline-card | callout | badge | arrow | image-card | block
  "text": "自动演示视频",
  "placement": "bottom-center",       // top-left | top-right | bottom-left | bottom-right | bottom-center | center
  "motion": "slide-in",               // none | fade-in | slide-in
  "ms": 2200,                          // 最短停留（旁白更长时自动延长）
  "autoBackground": true
}
```

按类型补充字段：

| type | 字段 | 用途 |
|---|---|---|
| `lower-third` / `callout` | `text` | 底部字幕条 / 小圆角提示 |
| `headline-card` | `title`, `kicker?`, `body?` | 毛玻璃标题卡（标题/眉题/正文） |
| `badge` | `text`, `color` | 彩色胶囊标签 |
| `arrow` | `direction`(8 向), `label?`, `color?`, `size?` | 手绘风箭头 |
| `image-card` | `src`, `title?`, `body?` | 图片卡（src 用 http(s)/data:） |
| `block` | `block`, `props` | 内置演示卡（见下） |

**内置 block（13 个；props 全部 HTML 转义、支持 `{{vars.x}}`）**：

| block | 主要 props | 场景 |
|---|---|---|
| `x-post` | name, handle, body, timestamp | 社会证明推文卡 |
| `macos-notification` | title, body | 系统通知风提示 |
| `yt-lower-third` | name, title | 讲者条（YouTube 风） |
| `data-chart` | title, labels[], values[] | 迷你柱状图 |
| `spotify-card` | title, artist | 正在播放卡 |
| `logo-outro` | title, subtitle | 收尾大字卡（缩放弹出） |
| `instagram-follow` | name, subtitle, button | 渐变头像 + Follow |
| `tiktok-follow` | name, subtitle, button | 霓虹环 + Follow |
| `reddit-post` | subreddit, author, title, votes, comments | 帖子卡 |
| `flowchart` | title, steps[] | 节点串联 + 逐个出现 |
| `app-showcase` | title, subtitle, apps[] | 图标矩阵 |
| `ui-3d-reveal` | title, subtitle | 透视翻转揭示 |
| `custom` | `src`（overlay 级，工程内相对路径） | 自定义本地 HTML（脚本不执行） |

自定义 block 示例：`"overlay": { "type": "block", "block": "custom", "src": "blocks/my-card.html", "placement": "center" }`。

**复杂 overlay 动效（media 步骤）**：block/custom（以及远程 image-card）默认只抓一张透明快照；可改为逐帧录制：

```jsonc
"overlay": { "type": "block", "block": "flowchart", "placement": "center",
             "animate": true, "animationMs": 1200, "animationFps": 10 }
```

- `animate:false` 时用 `snapshotDelayMs`（0..5000）明确快照时间点
- 动画逐帧截图 → 透明 VP9 WebM → compose 叠加，播完保持末帧
- 会消耗步骤时间（动画采集计入该 step 的时间轴）

底部落点的 overlay 在有旁白时会自动上移 58px，避免压住烧录字幕。

## DOM 特效 fx（录制时注入页面）

```jsonc
"fx": [
  { "type": "spotlight", "selector": "#panel", "dim": 0.55, "padding": 8 },
  { "type": "focus-ring", "selector": "#save", "color": "#f59e0b" },
  { "type": "dim-around", "selector": ".card:nth-child(2)", "dim": 0.75 },
  { "type": "confetti", "spread": "burst", "emoji": ["🎉", "✨"], "ms": 1600 }
]
```

- `spotlight`：压暗其余区域，聚光目标
- `focus-ring`：脉冲描边强调
- `dim-around`：同层兄弟元素淡出
- `confetti`：撒花（burst 爆发 / rain 雨落；emoji 可字符串或数组）
- 所有特效自动持续到旁白结束并清理；`ms` 设最短时长

## 打标 annotate（元素锚定编号标注）

把「① 这里、② 那里」画在录制画面上，并配图例/结论卡。与 `fx` 的区别：`fx` 只强调单个元素且无文案；`annotate` 一次标多个目标、带编号与标签，浏览器与桌面都支持。

```jsonc
{
  "action": "click", "selector": "#save",
  "narration": "点击保存，注意这里的二次确认。",
  "annotate": {
    "marks": [
      { "selector": "#save",           "label": "保存入口", "level": "fail" },
      { "selector": ".confirm-dialog", "label": "二次确认", "level": "check", "pad": 8 },
      { "rect": { "x": 820, "y": 220, "width": 360, "height": 180 }, "label": "日志区", "level": "info" }
    ],
    "legend":  { "title": "本步要点", "placement": "top-right" },
    "summary": { "title": "结论", "items": [{ "level": "fail", "text": "保存入口不在规范位置" }] },
    "style":   { "theme": "auto", "fontSize": 14, "fadeInMs": 200 },
    "ms": 6000
  }
}
```

**简写**：`"annotate": [{ "selector": "#a", "label": "A" }]` 等价于 `{ marks: [...] }`，编号自动。

| 字段 | 说明 |
|---|---|
| `marks[]` | 1..12 个标记；锚点三选一：`selector`（页面元素） / `rect {x,y,width,height}`（区域） / `at {x,y}` 或 `{px,py}`（点位小框） |
| `marks[].label` | 标签文本（图例条目也来自它） |
| `marks[].level` | `fail` 红 / `check` 橙 / `info` 蓝（默认） / `pass` 绿；`color` 可覆盖 |
| `marks[].pad` | 框外扩像素（0..80，默认 6） |
| `marks[].badgeAt` | 编号徽标贴在哪个角：`tl`（默认）/`tr`/`bl`/`br` |
| `marks[].labelPos` | `auto`（默认，自动翻边）/ `top` / `bottom` / `left` / `right` |
| `legend` | `false` 关闭；对象可设 `title`、`placement`（缺省右上）；有 label 时默认开启 |
| `summary` | 结论卡：`title`、`placement`、`items[{level,text}]` |
| `style` | `theme`（auto/dark/light）、`fontSize`（10..24）、`fadeInMs`、`maxMarks` |
| `ms` | 持续时长；默认到本步结束，设更长可**跨步骤**保留（下一次 annotate 或页面跳转清除） |
| `from` | 运行时变量（如 `var:marks`），由 `ai-decide` 产出，见下 |
| `surface` | `auto`（默认：live 用 widget，录制用后期烧录）/ `burn`（后期烧录）/ `widget`（桌面实时窗口，aiti-desktop-widget） |

**坐标**：`at` 的约定与 `os-click` 一致——`{x,y}` 为 0..1 归一化，`{px,py}` 为像素；浏览器步骤相对 viewport，桌面步骤相对捕获区域。

**桌面步骤**：`os-*` 没有 DOM，只能用 `rect`/`at`；默认在合成阶段烧录成透明 PNG（支持图例/结论卡与淡入），`surface:"widget"` 则用 aiti-desktop-widget 在捕获区域上实时渲染同一份 HTML（见 [desktop.md](./desktop.md)）。`browser-*` 步骤仍走页面注入。

**AI 自动打标**：`ai-decide` 可以把结构化结果写进变量，`annotate.from` 直接消费：

```jsonc
{ "action": "ai-decide", "id": "review", "output": "var:marks",
  "prompt": "审查当前页面，列出不符合规范的 UI 元素（selector + 问题 + level）",
  "schema": { "type": "array", "items": { "type": "object" } } },
{ "action": "wait", "ms": 300,
  "annotate": { "from": "var:marks", "legend": { "title": "AI 审查" } } }
```

变量可以是 marks 数组，或 `{ marks, legend, summary }` 对象；静态字段覆盖运行时值（静态 marks 非空时替换）。字符串字段也支持 `{{vars.x}}` 插值，例如 `"selector": "{{vars.saveSel}}"`。

**坐标校准与自检**：

1. 在目标步骤后临时加 `{ "action": "inspect", "selectors": ["#save", ".toolbar"], "all": true }`，跑 `pi-web vs check ./demo`，看输出的 `box/viewport/scroll/dpr`（同时落盘 `shots/inspect-<步骤>.json`）。
2. 写好 `annotate` 后录一小段，用 `pi-web vs frame` 抽帧、`pi-web vs crop` 放大局部，确认框没被截断、编号/标签不重叠。
3. 运行日志会告警：selector 找不到、框越界、标注重叠、图例压住标记、标记与脱敏区域相交。

> `media` 步骤上的 `annotate` 会被忽略（记录一条告警）。
