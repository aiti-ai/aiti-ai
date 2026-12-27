# aiti-drawio-selfhost 扩展（部署目录直改指南）

## 结构
- 运行时文件平铺在本目录根（index.ts / server / web / vendor / dist …，宿主 loader 按相对路径加载——禁手改运行时平铺文件，改 client/src 或 server/ 再 build/deploy）
- `client/src/` 源码（provider 注册 + 视图逻辑）· `dist/` 构建产物（禁手改）
- `server/` 服务端静态路由（`drawio-static.ts`，扩展 `server.api` 暴露 `/drawio/*`）
- `web/preview.html` 只读预览页（viewer-static + stencils）
- `vendor/drawio/` 官方 draw.io 静态运行期子集（gitignore；`node tools/vendor-drawio.mjs` 物化，版本/SHA-256 见 `vendor/drawio.lock.json`）
- `tools/` 构建/部署/物化脚本

## 小改现场流程（改文案/样式/小逻辑）
1. 改 `client/src/` 或 `server/`
2. `node tools/build-client.mjs`（或 `npm run build:client`）重建 `dist/`
3. `node tools/deploy.mjs --dev`（拷贝到 dev 扩展树并 reload；prod 需用户明确同意）
4. 浏览器刷新页面验证

## 大改回源码仓
- 源码仓：`extensions/aiti-drawio-selfhost/`（git 管理，deploy 同步回本目录）
- 改完在源码仓跑 `node tools/deploy.mjs`（或仓库根 `node scripts/deploy-all.mjs --only aiti-drawio-selfhost`）

## vendor 升级
1. 改 `vendor/drawio.lock.json` 的 `version/tag/commit/source/archive`（先确认新 tag）
2. 删旧 `vendor/drawio/.version`（或用 `DRAWIO_ARCHIVE=<本地归档> node tools/vendor-drawio.mjs --force`），首次下载后核对打印的 sha256 并写回 lock
3. 重跑 preview/edit 浏览器实测（无外链）

## 红线
- 禁轮询（setInterval 拉取）；外部变更走 aiti-editor `host.onFileChanged` 事件流
- 禁重启生产服务（pi-web prod restart 须用户明确同意）
- 禁手改 dist/ 与运行时平铺文件；跨扩展通信走 ctx.services（禁 globalThis.__ext 直穿）
- 禁把 .drawio XML 用 innerHTML 注入父页；返回内容只作文本保存/传给 iframe
- 不上传/不请求外部服务；iframe 固定 `offline=1`，云集成关闭
