# aiti-editor 扩展（部署目录直改指南）

## 结构
- 运行时文件平铺在本目录根（index.ts / core.cjs …，宿主 loader 按相对路径加载——**禁手改运行时平铺文件**，改 src/ 再 build）
- `src/` 源码（client/src + 服务端 ts/cjs）· `dist/` 构建产物（禁手改）· `tools/` 构建/部署脚本
- npm 包形态的扩展：本目录 package.json 含 version 与 aitiConfigs 声明

## 小改现场流程（改文案/样式/小逻辑）
1. 改 `src/` 下对应源码
2. `node tools/build.mjs`（client 有构建产物的扩展；纯服务端改动跳过）
3. `curl -X POST http://127.0.0.1:3001/api/extensions/reload`（dev；prod 3002；外部经 nginx 带 basePath：/dev、/mac、/mdev、/win、/wdev → `/xxx/api/extensions/reload`）
4. 浏览器刷新页面验证

## 大改回源码仓
- 源码仓：`extensions/aiti-editor/`（git 管理，deploy 同步回本目录）
- 改完在源码仓跑 `node tools/deploy.mjs`（或仓库根 `node scripts/deploy-all.mjs --only aiti-editor`）

## 数据目录（数据分层：config / cache）
- `ctx.configDir` 根级 = 配置与关键小状态（aiti-configs 备份范围；小、珍贵、人可读）
- `ctx.cacheDir`（= `<configDir>/cache/`）= 可删缓存：db/venv/日志/大文件；rm -rf 后扩展下次访问自动重建
- `ctx.dataDir` 已移除（访问即抛）——新代码禁用
- 本扩展白名单（永不为 cache 的配置文件）见 package.json `aitiConfigs.configFiles`

## 图片 OCR（选字层）
- 端点：`GET /api/extensions/aiti-editor/ocr/status`（可用性/引擎/语言）、`POST /api/extensions/aiti-editor/ocr`（`{src: dataURL}` 或 `{filePath}`，可选 `langs`/`refresh`）。
- 引擎：宿主 `tesseract` CLI（TSV → 词级 bbox）；未安装 → status.available=false，工具条按钮自动隐藏。
- 可选 MCP 引擎：`<configDir>/ocr.json` 写 `{provider:"mcp", mcp:{url, tool, args:{"image":"{{dataUrl}}"}}}`（文本型结果无坐标 → 客户端退化为可复制文本面板）。
- 缓存：`<cacheDir>/ocr/<sha256(bytes)+langs+provider>.json`（OCR 秒级 CPU，重复开图零成本；`refresh:true` 绕过）。
- 客户端：`client/src/image-viewer.tsx` 工具条「文」按需识别；`image-ocr.tsx` 渲染透明选字层（与 `<img>` 同一 transform，缩放/旋转天然对齐）；`image-ocr-text.ts` 负责行分组与分隔符（拉丁↔拉丁/CJK 加空格，CJK↔CJK 不加，每行一个 `<br>` 保证复制出换行）。

## 红线
- 禁轮询（setInterval 拉取）；需要等待用事件/回调/SSE（桥的 SSE、aiti-event-bus topics）
- 禁重启生产服务（pi-web 3002 等 restart 须用户明确同意）
- 禁手改 dist/ 与运行时平铺文件；跨扩展通信走 ctx.services（禁 globalThis.__ext 直穿）
- 服务端：SQLite 一律 WAL + 分批小事务（批间 setImmediate 让步）；禁 execFileSync 调 >1s 外部程序；>8MB 文件禁同步读
