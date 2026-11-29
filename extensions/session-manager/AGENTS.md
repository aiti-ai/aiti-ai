# session-manager 扩展（部署目录直改指南）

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
- 源码仓：`extensions/session-manager/`（git 管理，deploy 同步回本目录）
- 改完在源码仓跑 `node tools/deploy.mjs`（或仓库根 `node scripts/deploy-all.mjs --only session-manager`）

## 数据目录（数据分层：config / cache）
- `ctx.configDir` 根级 = 配置与关键小状态（aiti-configs 备份范围；小、珍贵、人可读）
- `ctx.cacheDir`（= `<configDir>/cache/`）= 可删缓存：db/venv/日志/大文件；rm -rf 后扩展下次访问自动重建
- `ctx.dataDir` 已移除（访问即抛）——新代码禁用
- 本扩展白名单（永不为 cache 的配置文件）见 package.json `aitiConfigs.configFiles`

## 红线
- 禁轮询（setInterval 拉取）；需要等待用事件/回调/SSE（桥的 SSE、aiti-event-bus topics）
- 禁重启生产服务（pi-web 3002 等 restart 须用户明确同意）
- 禁手改 dist/ 与运行时平铺文件；跨扩展通信走 ctx.services（禁 globalThis.__ext 直穿）
- 服务端：SQLite 一律 WAL + 分批小事务（批间 setImmediate 让步）；禁 execFileSync 调 >1s 外部程序；>8MB 文件禁同步读
- **索引写只在 worker（2026-09-12）**：sync/syncExt/vacuum 重活一律经 `lib/session-index-async.ts` 门面派发 `dist/index-worker.mjs`（vite 双入口产出；bundle 缺失 → **本轮推迟并记日志**，绝不在主线程重放——2026-11-29 事件循环冻结事故的根因就是旧版「失败回落主线程」）；主线程连接只做读 + 小写（upsertExtParsed/refreshExtTimestamps/markArchived 级别）。唯一例外是非内置适配器（parse 闭包过不了线程边界），它在主线程写，但删除走 rowid 定向（不再全表扫）。
- **FTS rowid 契约（schema v2，2026-11-29）**：`fts.rowid` 恒等于对应 `messages.rowid`（插入用 `lastInsertRowid` 显式回填），删会话 = `DELETE FROM fts WHERE rowid IN (SELECT rowid FROM messages WHERE session_id=?)`；旧的 `DELETE FROM fts WHERE session_id=?`（session_id 是 UNINDEXED → 每次全表扫 3G+ 索引）已禁新增。schema 版本在 `PRAGMA user_version`，迁移游标在 `index_meta` 表；旧库由 worker 启动时按块重建（`migrateFtsRowids`，可断点续跑，主线程绝不可调）。
- **dev/prod 索引库分库**：`lib/index-db-path.ts` 依 `PI_WEB_DEV_DIST` 给 dev 用 `index-dev.sqlite`——两实例共用一个 dataDir（PI_WEB_DATA_DIR）时同一 SQLite 文件会互抢写锁，对端长写风暴一超 busy_timeout 就全线 "database is locked"。**显式覆盖 `PI_SM_INDEX_DB=<绝对路径>` 优先级最高**（运维给每个实例钉死自己的库，不依赖 dev-dist 推断；dev drop-in 已设）。新增取库路径一律走该 helper，禁再手写 `join(..., "cache", "index.sqlite")`。
- **索引 vacuum schedule**：扩展 `schedules` 声明 `session-index-vacuum`（aiti-ai-schedule 聚合执行；默认每日 86400s，`PI_SM_VACUUM_INTERVAL_SEC` 可覆盖为周/月，<3600 忽略）。run 只向索引 worker 投递 `{cmd:"vacuum"}`；真逻辑在 `worker-src/index-worker.ts` → `runVacuumOn`：freelist=0 直接 no-op；`auto_vacuum!=INCREMENTAL` 时首次全量 VACUUM 并落 pragma；之后每轮有界 incremental（≤30s）。worker 不在场则本轮跳过并打日志。
- 适配器**禁同步整库复制大文件**（zcode 61GB/轮拷贝风暴事故根因）——db 型源 readOnly 直读（busy_timeout 2000）或 mtime 门控副本；db 型源必须提供 per-session rev（如 `session.time_updated`）做水位，禁锚定「每轮都会变的物理文件」。方案与事故取证 `docs/session-manager-index-worker-plan.md`
