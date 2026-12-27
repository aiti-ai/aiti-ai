# 桌面演示：交互式 overlay 窗口与环境准备

> 本文是 `video-authoring` skill 的参考文档，按需 read；入口与工作流见 [../SKILL.md](../SKILL.md)。

## desktop 交互式 overlay 窗口（可选）

需要真人点击/输入的 HTML 覆盖层（桌面演示）不要用 post-capture overlay；在 `system.overlayWindow`
里声明一个真实 `aiti-desktop-widget` 窗口，录制直接捕获它，`os-click`/`os-type` 可以操作：

```jsonc
"system": {
  "overlayWindow": {
    "src": "overlays/pet.html",   // 工程内相对 HTML（可引用同目录 CSS/JS/图片）
    "x": 120, "y": 120,           // 可选，默认居中
    "width": 420, "height": 300,
    "interactive": true,           // false = 点击穿透
    "title": "my-overlay",
    "enter": { "type": "slide-left", "durationMs": 600 }, // 可选：录制开始后滑入；也可 "fade"
    "exit": { "type": "fade", "durationMs": 400 }        // 可选：结束前淡出
  }
}
```

- 只支持 `surface:"desktop"`；窗口由 `aiti-desktop-widget` 打开，录制跨步骤保留
- 页面脚本/按钮可交互；用 `os-click` 的屏幕坐标或窗口相对坐标操作
- 不是 post-capture 的 `overlay` 字段；两者不要重复用
- 依赖 compositor 才能透明；virtual/desktop 由 aiti-ui-env 提供 picom
- 建议先在 live 模式手动确认位置/尺寸，再 record
- 录制中可用 `os-overlay` 步骤控制窗口：

```jsonc
{ "action": "os-overlay", "cmd": "move", "x": 260, "y": 240 }
{ "action": "os-overlay", "cmd": "resize", "width": 500, "height": 300 }
{ "action": "os-overlay", "cmd": "navigate", "url": "http://127.0.0.1:PORT/other.html" }
{ "action": "os-overlay", "cmd": "set", "clickThrough": true, "alwaysOnTop": true, "zoom": 1.1 }
{ "action": "os-overlay", "cmd": "hide" }
{ "action": "os-overlay", "cmd": "show" }
{ "action": "os-overlay", "cmd": "close" }
```

## 实时打标窗口（annotate widget）

`annotate.surface: "widget"`（或 live 模式下 `auto`）用 aiti-desktop-widget 打开一个透明、置顶、点击穿透的打标窗口，位置/尺寸对齐当前捕获区域（窗口跟随取该步的 captureBox）。每个带 annotate 的步骤把生成的 HTML 导航进该窗口，`ms` 到期后导航回空白页。

- 与 `system.overlayWindow` 是两个独立窗口；不要放在同一区域。
- 透明需要 compositor（aiti-ui-env 的 picom 或宿主桌面合成器）；无合成器时窗口可能不透明。
- 首次打标要等窗口启动（约 2.5s），之后复用。
- 只支持 `rect`/`at`（桌面无 DOM）；`ms` 可跨步骤。
- 录制时 widget 内容直接进画面；后期烧录会跳过这些步骤（`annotate-widget.json`），避免重复。
- 面板：步骤检查器的「打标 annotate」区块可选 `surface`。

## 环境准备（setup）与 Playwright 验证（verify）

目标服务没在跑时（本地 demo 应用/数据库），用 `scene.setup` 让扩展**开录前自己把环境准备好**
（语法参照 VS Code `launch.json`），录制结束后再自动清理：

```jsonc
"setup": {
  "cleanup": "default",                     // default | always | never（清理策略，见下）
  "launch": [                               // 顺序启动，前一个就绪才起下一个
    { "name": "app", "type": "npx", "request": "launch",
      "package": "serve", "args": ["-l", "3000", "site/"],
      "cwd": "${projectDir}",
      "ready": { "url": "http://127.0.0.1:3000/", "status": 200 } },
    { "name": "db", "type": "docker", "image": "postgres:16-alpine",
      "ports": ["55432:5432"], "env": { "POSTGRES_PASSWORD": "demo" },
      "ready": { "port": 55432 },
      "cleanPaths": ["${projectDir}/.pgdata"] }   // 服务停止时一并删除的垃圾
  ],
  "clean": ["${projectDir}/.demo-tmp"],     // 运行级垃圾（应用上传/导出/临时 db）
  "postComplete": { "module": "scripts/cleanup.mjs", "entry": "cleanup" },
  "verify": [                               // 预检：服务就绪后、开录前断言（不进成片）
    { "name": "home", "url": "http://127.0.0.1:3000/",
      "asserts": [ { "kind": "title", "value": "Demo" }, { "kind": "visible", "selector": "#app" } ] }
  ]
}
```

- 启动器：`npx`（package+args）/ `docker`（image+ports host:container+env）/ `node`（program）/
  `command`（任意可执行文件）。公共字段：`cwd`/`env`/`envFile`（dotenv 风格 KEY=VALUE 文件，相对工程根，显式 env 优先）/
  `cleanPaths`/`timeoutMs`（默认 30s，上限 120s）/
  `stop`（auto|keep）。无 shell（execFile 语义）；值支持 `${projectDir}`/`${workspaceFolder}`/`${runDir}`/`${env:VAR}`。
- 就绪探测：`{port}` TCP / `{url, status?}` HTTP / `{pattern, stream?}` stdout 正则（docker 只支持 port/url）。
  **探测已通过则复用现有服务（reused），不重复 spawn，也永不清理**——`never` 录完后想自己看看，
  下次 dryrun/record 会直接复用不撞端口。
- `setup.verify[]` 在废弃浏览器 context 里预检，失败即中止并列出**全部**失败断言；`verify` 步骤动作
  是同一断言引擎进 steps：正式步骤（可配 narration/overlay，进时间轴与成片）：
  `{ "action": "verify", "url": "{{target.url}}", "asserts": [ { "kind": "text", "selector": "h1", "value": "工作台" }, { "kind": "count", "selector": ".card", "op": ">=", "value": 3 } ] }`
  断言 kind：title / url / visible / hidden / text（contains） / count（op） / attribute / status（node fetch）。
- 清理阶段固定顺序：① `postComplete` 脚本（launch.json postDebugTask 对应物；服务仍在运行时先跑，
  可调优雅关停 API；ctx 给 `services`/`policy`/`cleanPath` 等） → ② 停进程（进程组 TERM→KILL / taskkill /T / docker rm -f）
  → ③ 删文件（cleanPaths + setup.clean；仅限 projectDir/runDir 内，scene.json/scripts/assets/blocks/auth/.git 拒删）。
- 清理策略三层：scene `setup.cleanup` → 逐服务 `stop` → 运行覆盖（`POST /record` 等 `setupCleanup`、
  CLI `--setup-cleanup`）：`default` 按 stop / `always` 强制全清 / `never` 全保留（录完自己看）。
- docker 服务支持结构化字段：`volumes`（字符串或 `{host,container,readOnly}`）、`network`、`labels`、`pull`（`missing|always|never`）、`init`、`ports`（可带绑定地址与协议 `[bind:]host:container[/tcp|udp]`）；runner 自动打 `aiti-video-studio.project/service/run` 标签并在启动前清理同项目陈旧容器、检测 host 端口占用。
- 一次性准备步骤：`setup.launch` 的 `node`/`command`/`npx` 可设 `"wait": true`（与 `ready` 互斥，docker 不支持），等进程退出码 0 后才启动后续服务；失败/超时直接中止，适合重置缓存、复制配置、装依赖等准备脚本。
- 信任面：`setup.launch`/`postComplete` 与 `script` 动作同门——项目必须开启 scripts trust；
  日志在 `<runDir>/setup/<name>.log` + `setup-log.json`，report.md 会带 Environment 节。
  `setup.launch` 会启动进程 / Docker 容器（`docker rm -f` 清陈旧容器）：运行前先向用户说明并
  取得确认，只操作工程内资源，不修改宿主服务。
- 面板：场景页有「⚙ 环境准备 setup」折叠区（launch/clean/postComplete/verify/清理策略），
  步骤检查器有 verify 断言行编辑器；都直接写 scene.json，走同一条撤销/JSON 同步链。
- 遗留服务：`pi-web vs setup-stop <project>` 停掉上次 run 保留的服务（含 docker rm -f），
  以最新 run 的 setup-log.json 为准并回写。
- **两种 surface 都支持**（browser 与 `surface:"desktop"`）：launch/clean/postComplete/清理策略语义完全一致；
  桌面场景的差异只在验证入口——`setup.verify[]` 里 title/url/visible/hidden/text/count/attribute 这类
  DOM 断言跑在**临时无头浏览器**里（桌面上没有 DOM），所以必须写绝对 `url`（纯 `status` 预检不需要浏览器，直接 node fetch）；
  `verify` 步骤动作用来断言 hybrid 可见浏览器窗口，需 `scene.browser` 或绝对 `url`，且不支持 `{{模板}}`
  （桌面 runner 不做变量插值）。桌面 setup 在开录前执行，`os-launch`/`capture.window` 可以依赖它起的服务。

## 校验闸门（guard / expect）

桌面步骤同样支持 `guard` / `expect`（与浏览器共用引擎，词汇见 [authoring.md](./authoring.md)），但只支持桌面 kind：`window` / `script` / `status`。

- `window`：`title` 和/或 `class`（WM_CLASS，来自 `wmctrl -lGx`，如 `"xterm.XTerm"`）+ `state`：
  `exists` / `absent` / `focused` / `title` / `geometry`（几何断言可带 `x/y/width/height/tolerance`）。
- `script`：项目 `scripts/*.mjs`（同一 trust 门禁），ctx 额外给 `desktop.windows()` / `focusedWindow()` / `screenshot()`。
- `status`：HTTP 状态码（桌面没有 DOM 也可用）。
- `verify` 动作 / `setup.verify` 的 `asserts` 里也可以放原生 CheckItem（`native: true` 或非 verify kind），桌面预检时同样跑在临时无头浏览器里。
- 隐式默认：输入类动作带 `window` 标题时，动作前要求该窗口聚焦、动作后仍聚焦；
  `os-launch` / `os-focus` / `os-window` 后校验窗口出现/聚焦。
- 录制无法暂停（连续 ffmpeg 采集）：闸门等待与 AI 修复记为逻辑暂停，写 `capture-gaps.json`，
  compose 时自动裁掉并前移时间线（系统音频同段裁剪；`lead ≠ 0` 时音频裁剪跳过并警告）。
