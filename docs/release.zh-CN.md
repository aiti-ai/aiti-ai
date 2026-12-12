# 发布流程

发布由维护者执行，且**只由 GitHub Actions 发布**。没有本地 `npm publish` 通道：npm 的 `release` 脚本已因此删除，所有发布 workflow 都是 `workflow_dispatch`——push tag 本身不会触发任何发布。

## 1. 版本方案

fork 版本号是 `X.Y.Z-aiti.N`：

- `X.Y.Z` 是所基于的上游 pi-web 核心版本。
- `N` 是该核心上的 fork 重建序号。
- 排序按 Debian/dpkg 语义，不是严格 semver：核心版本优先，后缀只用于打平（`0.16.0-aiti.2 > 0.16.0-aiti.1 > 0.16.0`；`0.16.1 > 0.16.0-aiti.3`）。
- tag 为 `v<version>`，与 npm 版本、发布资产名同源。裸 `X.Y.Z` 一律拒绝——那些 tag 属于上游。

`scripts/release-tag.mjs` 是唯一的打 tag 入口。它会拒绝：不是 `X.Y.Z-aiti.N` 的版本号、本地或 `origin` 已存在的 tag、脏工作树、缺失发布说明、说明缺少中英双语 Highlights、说明缺少用户确认标记。

```bash
node scripts/release-tag.mjs --suggest     # 当前核心版本的下一个 -aiti.N
node scripts/release-tag.mjs --dry-run     # 跑全部守卫，不写任何东西
node scripts/release-tag.mjs               # 创建 annotated tag
```

## 2. 先写发布说明（用户确认）

在 bump 版本**之前**写说明：

```bash
node scripts/draft-release-notes.mjs --tag v<version> --prev v<previous>
```

`releases/v<version>.md` 以中英双语 Highlights 开头（`### 中文` 在前，`### English` 在后），下面接英文变更清单（就是 commit 标题）。只有用户明确确认草案后，才加 `<!-- release-notes-confirmed-by-user -->`；`--skip-notes` 仅用于热修，会打印警告。

发布说明与 commit message 的公开面规则：

- 只写用户可感知的能力与修复。不得写安全事件、泄露主机、内网地址段、脱敏事件、历史重写、撤版/下架构建、漏洞细节或 CVE 编号。
- `scripts/draft-release-notes.mjs` 会自动丢弃命中敏感词的提交；发布说明门禁会对仍进入说明文件的条目报错。
- 发布说明永久公开。发布后需要更正时，用 `scripts/assemble-release-notes.mjs --tag <tag> --prev <prev> --out <file>` 重新装配，再用 `gh release edit` 覆盖。

## 3. 发一版

1. 把 `package.json` bump 到 `X.Y.Z-aiti.N`，与说明文件一起提交。
2. 跑本地检查（见 §5），用 `scripts/release-tag.mjs` 打 tag，然后推送提交与 tag。
3. 按顺序 dispatch 发布 workflow（注意各自的 ref）：

| 步骤 | Workflow | 结果 |
|---|---|---|
| 1 | `publish-npm.yml` | 所有 `@aiti-ai/*` 包发到 npm 的 **`next`** dist-tag；`latest` 不动。`--target staging` 可用于预发布验证。 |
| 2 | `publish.yml`（`npm_only=true`，ref `v<version>`） | 主包发到 npm 的 **`next`**。`npm_only` 会跳过容器 job——薄镜像要 `FROM aitiai/pi-web:v<version>-core`，而该 core 镜像由步骤 3 才产出。 |
| 3 | `publish-docker.yml`（`version_tag=v<version>`） | Docker Hub 上的 `aitiai/pi-web:v<version>-core` / `-full` 与滚动 `core` / `full` / `next` tag，并 1:1 镜像到阿里云 ACR。不带 `latest`。其 `deps-on-registry` job 会等步骤 2 的主包可见（`scripts/wait-npm-visible.mjs`，npmjs 实测约 23 分钟）。 |
| 4 | `publish.yml`（`image_only=true`、`image_tag=v<version>`、`image_only_tags=release`，ref `v<version>`） | 以步骤 3 产出的 `<version>-core` 为基构建 GHCR 薄镜像。漏掉 `image_only_tags=release` 只会推 `-thinprobe` 探针 tag，后续 promote 会失败。 |
| 5 | `release.yml`（ref `v<version>`） | 创建 GitHub Release，附通用归档（`aiti-web-v<version>-universal.tar.xz` + `.sha256`），`--latest=false`；Gitee 镜像 job 在此运行。 |

`scripts/release-pipeline.mjs --tag v<version>` 就按此顺序跑步骤 1–5（可用 `--from N` 续跑），优先用它，不要手工逐个 dispatch。

workflow 的 ref 有讲究：`publish-npm.yml` 与 `publish-docker.yml` 用 `--ref main`（Docker 需 `-f version_tag=…`）；`publish.yml` 与 `release.yml` 必须用 `v<version>` tag，因为首个 job 校验 tag 与 `package.json` 一致。

## 4. 晋升 latest

验证通过的版本停留在 `next`，直到维护者晋升。`promote-release.yml`（封装为 `scripts/promote-release.mjs --tag v<version>`）是唯一入口：

- npm：把所有 `@aiti-ai/*` 包的 `next` 版本移到 `latest`。
- Docker：把三个 registry 的 `latest` 重新指向 `<version>-core`。
- GitHub：把该 Release 标记为 latest。
- Gitee：保留 stable 与最新的 `next` 两个 Release，清理更早的（Gitee 附件配额很小）。
- 记录文档站的 stable 通道，并重新同步 npmmirror 镜像。

晋升也是回拨通道：`--pin --tag v<older>` 把 npm `latest` 指回仍存在的旧版本，GitHub / Docker / 镜像步骤同样跟随。

## 5. 本地验证

打 tag 之前，维护者至少跑：

```bash
npm ci
npm test
npx tsc --noEmit
npm run lint
npm run build          # 干净工作树，且不携带 dev 模式环境变量
node scripts/build-release-archive.mjs
```

然后用真实实例验证候选版本（浏览器、扩展面板、真实会话），npm 版本另做一次冷装验证。具体实例矩阵与预发布用的 staging registry 属于维护者内部资料；公开契约是：检查通过且说明经用户确认后才允许打 tag。

## 6. 产物

| 产物 | 位置 |
|---|---|
| 主包 `@aiti-ai/pi-web` | npmjs（晋升前为 `next`）、GitHub Release（带校验和的归档） |
| 随包扩展包 `@aiti-ai/*` | npmjs（晋升前为 `next`） |
| Docker `core` / `full` | Docker Hub 的 `aitiai/pi-web`，镜像到阿里云 ACR；滚动 `core` / `full` / `next` tag |
| GHCR 薄镜像 | `ghcr.io/aiti-ai/aiti-ai:<version>` 与 `<major>.<minor>` |
| 发布归档 | GitHub Release（`aiti-web-v<version>-universal.tar.xz` + `.sha256`），镜像到 Gitee |

npm 镜像（`registry.npmmirror.com`）在晋升后同步，因为 `latest` 已移动，而镜像会缓存 dist-tags。

## 7. 禁止事项

- 不得在本地对 `@aiti-ai/*` 执行 `npm publish`。发布由 CI 拥有（OIDC/trusted publishing）。
- 不得复用已发布的版本号；npm 版本不可变，发过即烧毁。
- 不得 `git push --tags`；按名字推送发布 tag。
- 不得把事件叙事写进发布说明、commit message 或 Release body。
