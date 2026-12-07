# aiti-model-wizard 扩展（部署目录直改指南）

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
- 源码仓：`extensions/aiti-model-wizard/`（git 管理，deploy 同步回本目录）
- 改完在源码仓跑 `node tools/deploy.mjs`（或仓库根 `node scripts/deploy-all.mjs --only aiti-model-wizard`）

## 数据目录（数据分层：config / cache）
- `ctx.configDir` 根级 = 配置与关键小状态（aiti-configs 备份范围；小、珍贵、人可读）
- `ctx.cacheDir`（= `<configDir>/cache/`）= 可删缓存：db/venv/日志/大文件；rm -rf 后扩展下次访问自动重建
- `ctx.dataDir` 已移除（访问即抛）——新代码禁用
- 本扩展白名单（永不为 cache 的配置文件）见 package.json `aitiConfigs.configFiles`

## 模型可见性 / 自动 combo（2026-12-07）
- 禁用清单：`models.json` 顶层 `disabledModels`（显式 `provider/model` refs，无 glob；默认空 = 全部启用）。宿主 `/api/models/disabled` 读写；模型列表卡 `client/src/enabled-scope.tsx` 直调该端点。
- combo 成员池：`/api/models` 请求 `{scope:"all", includeDisabled:true}`（无视启用/禁用）；picker 的 all 仍过滤禁用；保存写显式成员。
- 自动 free 聚合组：`core.cjs` 的 `detectFreeProviders` / `buildAutoFreeComboInput` / `syncAutoFreeComboData` + `index.ts` 的 `/free-combos/*` 端点；`combo.autoFree` 标记，用户经编辑器保存后转手动。禁用其虚拟模型即从 UI 隐藏（provider 存在，reconcile 不重建）。
- 历史 `enabledModels` 迁移：`lib/models-migrate-enabled.ts`（`loadModelsData` 触发，备份 settings.json + 报告，幂等；`PI_WEB_DISABLE_ENABLED_MIGRATION=1` 可关）。
- 模型禁用是显示层：不影响 combo 成员解析与显式指定模型；CLI/TUI 由 pi-models-combo 的 `isVisibleModel` 同步过滤。
- combo 备注：`providers[combo].note`（provider 级）与 `models[].note`（虚拟模型级）；编辑器写、`/api/models` 透出、模型选择器行内显示（虚拟模型 note 优先）。自动 free combo 的默认 note 由 `core.autoFreeNote/autoFreeVmNote` 生成，reconcile 只补空值。

## 红线
- 禁轮询（setInterval 拉取）；需要等待用事件/回调/SSE（桥的 SSE、aiti-event-bus topics）
- 禁重启生产服务（pi-web 3002 等 restart 须用户明确同意）
- 禁手改 dist/ 与运行时平铺文件；跨扩展通信走 ctx.services（禁 globalThis.__ext 直穿）
- 服务端：SQLite 一律 WAL + 分批小事务（批间 setImmediate 让步）；禁 execFileSync 调 >1s 外部程序；>8MB 文件禁同步读
