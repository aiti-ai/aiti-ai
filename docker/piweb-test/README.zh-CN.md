# piweb-test — pi-web 冷装 / 发布归档测试容器

[English](README.md) | 中文

一个薄而通用的容器底座，用于测试 pi-web 冷装与发布归档。镜像**不烘焙任何 pi-web 版本**：
被测产物（发布归档或 npm 包）在 `docker run` 时挂载或指定。切换版本不需要重建镜像；
容器环境与宿主隔离（干净的 HOME、无宿主 `node_modules`/PATH 污染、可并行、不碰宿主 npm 缓存）。

---

## 1. 构建

```bash
cd docker/piweb-test
./build.sh                       # -> aiti/piweb-test:latest
./build.sh --tag aiti/piweb-test:dev --no-cache
AITI_SRC=/path/to/aiti-ai ./build.sh
```

`build.sh` 会从 aiti-ai 检出读取两个版本并锁进镜像：

| build arg | 来源 | 作用 |
|---|---|---|
| `PLAYWRIGHT_VERSION` | `<AITI>/node_modules/playwright` | 保证镜像内 chromium revision 与检出的 e2e 脚本一致 |
| `PI_CLI_VERSION` | `<AITI>/node_modules/@earendil-works/pi-coding-agent` | 兜底 `pi` CLI（产物自身不带 CLI 时 agent 探针仍可运行） |

默认 `AITI_SRC` 指向本目录上两级的 aiti-ai 仓库根目录。镜像约 1.9 GB，包含：Node 24 +
git/curl/tar/xz/unzip + python3/build-essential + net-tools（`netstat`）/ lsof /
openssh-client（`ssh`，可做容器到宿主 `-R` 反向隧道）+ playwright/chromium
（`/opt/ms-playwright`）+ 兜底 pi CLI + `smoke.mjs` + 仓内冷装 e2e 脚本副本
（未挂载 `/aiti` 时的回退）。

### 1.1 镜像源

| 通道 | 默认 | 覆盖方式 |
|---|---|---|
| apt | `mirrors.tuna.tsinghua.edu.cn`（deb822 `debian.sources`） | `--apt-mirror <host>` / `--official` |
| npm | `https://registry.npmmirror.com`（`NPM_CONFIG_REGISTRY`，容器内全局生效） | `--npm-registry <url>` / `--official` |
| pip | `https://pypi.tuna.tsinghua.edu.cn/simple`（`/etc/pip.conf`） | `--pip-index <url>` / `--official` |
| playwright 浏览器 CDN | `https://cdn.npmmirror.com/binaries/playwright` | `--official` |

```bash
./build.sh --official     # 全部切换到官方上游源
```

镜像同时写入 `/home/node/.npmrc` 与 `/root/.npmrc`，作为读取 `.npmrc` 但忽略环境变量的
工具的兜底；`NPM_CONFIG_REGISTRY` 仍然优先级最高，并且能穿透 smoke 的沙箱 HOME。

使用自定义/私有 registry 时，环境变量优先级高于挂载的 `~/.npmrc`。请显式传入 registry
（或在容器内设置 `NPM_CONFIG_REGISTRY`）：

```bash
docker run --rm --shm-size=1g -v /path/to/aiti-ai:/aiti:ro \
  aiti/piweb-test:latest smoke npm <version> --registry https://registry.example.com
```

## 2. 用法

### 2.1 归档冷装冒烟（发布归档验证）

```bash
docker run --rm --shm-size=1g \
  -v /path/to/aiti-ai:/aiti:ro \
  -v /path/to/releases:/releases:ro \
  aiti/piweb-test:latest smoke archive /releases/aiti-web-v<version>-universal.tar.xz
```

一条命令依次执行：解压 → 起服 → 首启 reconcile → 扩展 reload → 全扩展面板扫描 →
真实 pi 会话探针 → 隔离目录审计。退出码 0 表示全部步骤通过。

第 7 步（`scripts/audit-isolated-dirs.mjs --app <产物目录>`）用一次性 HOME 与一次性
`PI_*` 根启动第二个实例，断言一次性 HOME 内零写入——用于发现绕过目录环境变量的代码路径。
脚本来自挂载的检出（产物本身不带 `scripts/`）；只挂载产物时该步会打印提示并跳过，
而不是误判失败。

### 2.2 npm 冷装冒烟（next / staging / 指定版本 / 本地 tgz）

```bash
# npmjs dist-tag
docker run --rm --shm-size=1g -v /path/to/aiti-ai:/aiti:ro \
  aiti/piweb-test:latest smoke npm next

# 自定义/私有 registry：挂载 npmrc，同时仍显式传 registry
docker run --rm --shm-size=1g -v /path/to/aiti-ai:/aiti:ro \
  -v ~/.npmrc:/home/node/.npmrc:ro \
  aiti/piweb-test:latest smoke npm <version> --registry https://registry.example.com

# 本地 tgz（路径是容器内路径，需要先挂载）
docker run --rm --shm-size=1g -v /path/to/aiti-ai:/aiti:ro \
  -v /path/to/artifacts:/releases:ro \
  aiti/piweb-test:latest smoke npm /releases/aiti-ai-pi-web-<version>.tgz
```

### 2.3 启动可浏览实例

```bash
docker run -d --rm --name piweb-test --shm-size=1g \
  -p 30142:30142 \
  -v /path/to/releases:/releases:ro \
  aiti/piweb-test:latest start archive /releases/aiti-web-v<version>-universal.tar.xz

# http://127.0.0.1:30142 （无密码；容器内监听 0.0.0.0:30142）
docker logs -f piweb-test
docker stop piweb-test
```

宿主 30142 已被占用时，改映射宿主端口（`-p 31991:30142`）；容器内端口保持不变。

### 2.4 运行任意挂载脚本

```bash
docker run --rm --shm-size=1g \
  -v /path/to/scripts:/scripts:ro \
  -v /path/to/aiti-ai:/aiti:ro \
  aiti/piweb-test:latest run node /scripts/your-script.mjs --root /aiti
```

传给 `run` 的命令以 uid 1000 执行（可用 `PUID`/`PGID` 覆盖）；`/work` 可写。

### 2.5 root / sudo

`node` 用户带免密 sudo（与 aiti/aiti 镜像一致）。三种进入 root 的方式：

```bash
docker run --rm -it aiti/piweb-test:latest run sudo -i           # 免密 sudo（单次调试推荐）
docker exec -u 0 -it <running-container> bash                    # 运行中容器内直接 root
docker run --rm -it -e AITI_ROOT=1 aiti/piweb-test:latest shell  # 整个容器以 root 运行（HOME=/root）
```

注意：**单独 `-u 0` 不会得到 root 会话**——entrypoint 默认会降权回 PUID/PGID，避免写入
bind mount 时改变宿主文件属主。要 root 容器请用 `-e AITI_ROOT=1`。root 无密码，不使用 `su`。

## 3. 挂载约定

| 容器路径 | 用途 | 是否必需 |
|---|---|---|
| `/aiti` | aiti-ai 检出：e2e 脚本（`scripts/e2e-cold-*.mjs`、`scripts/audit-isolated-dirs.mjs`）。只读即可 | 可选；缺失时使用镜像内烘焙副本 |
| `/releases` | 发布归档目录（tar.xz/zip/tgz） | archive 模式必需 |
| `/work` | 临时工作区：每次运行一个 `run-<id>/`（解压产物 + HOME + server.log）；默认跑完删除，`--keep` 时保留 | 用 `--keep` 排障时建议挂载宿主目录 |
| `/home/node/.npmrc` | 自定义/私有 registry 认证（只读挂载）；smoke 会镜像进沙箱 HOME 并在清理时删除 | 仅私仓测试需要 |

`smoke` 选项：`--port N`（默认 30142）、`--lenient`（面板扫描只在 render crash 时失败）、
`--keep`（保留 `/work/run-<id>` 及日志）、`--reconcile-timeout 480`、`--registry URL`。

## 4. 设计要点 / 坑

- **不烘焙版本**：区别于源码构建的发布镜像（如 `aiti/aiti:core|full`）；本镜像只提供
  能安装、运行、扫描 pi-web 产物的环境。
- **Playwright 版本对齐**：面板 e2e 的浏览器 revision 由 playwright 包决定。挂载的
  `/aiti/node_modules/playwright` 与镜像版本不一致时，smoke 会回退到镜像内烘焙的 e2e
  副本（仅版本一致时才使用挂载脚本）。仓库升级 playwright 后请重跑 `./build.sh`。
- **Chromium 需要 `--shm-size=1g`**：默认 64 MB `/dev/shm` 下 Chromium 可能随机崩溃。
- **agent 探针故意不设置 `PI_CODING_AGENT_DIR`**：用于覆盖默认 `~/.pi/agent` 回退路径。
- **烘焙的 e2e 副本是构建时快照**：要测最新脚本请挂载 `/aiti`；仅 playwright 版本一致时
  才使用挂载脚本。
- **PUID/PGID**：默认 1000:1000。宿主 uid/gid 不同时传
  `-e PUID=$(id -u) -e PGID=$(id -g)`，否则写 bind mount 可能权限失败。
- **`/work` 未挂载时随容器销毁**：大量解压时请挂载宿主目录（`-v <host-dir>:/work`）。
- **仅测试用途**：镜像不带常驻 pi-web 服务；`start` 默认端口 30142。不要当作部署镜像。
- **systemd 变体**：`Dockerfile.systemd` 基于本镜像构建 `aiti/piweb-test:systemd`，
  用于服务模式升级测试（需要 cgroup v2 宿主；`docker run` 参数见文件头注释）。

### 4.1 镜像内预置 ENV（会改变被测行为）

`docker inspect aiti/piweb-test:latest` 会看到若干故意设置的变量；写断言前需了解：

| ENV | 影响 | 测真实行为时 |
|---|---|---|
| `PI_WEB_SKIP_VERSION_CHECK=1` | `/api/app-update` 直接返回 `latestVersion = currentVersion`、`updateAvailable: false`，不查询 registry；界面走这条路径永远显示"已是最新" | `-e PI_WEB_SKIP_VERSION_CHECK=0` |
| `NPM_CONFIG_REGISTRY=https://registry.npmmirror.com` | 容器内 npm 默认走 npmmirror；扩展依赖 reconcile 也使用它 | `-e NPM_CONFIG_REGISTRY=...` 或 `-e AITI_NPM_MIRROR=...`（优先级更高） |
| `NODE_PATH=/opt/piweb-test/node_modules` | 兜底解析镜像内烘焙的 pi CLI 等依赖 | `-e NODE_PATH=` 获得干净解析 |
| `AITI_ROOT=/aiti` | 指向挂载的 aiti-ai 检出 | 未挂载时保持默认 |
| `PORT=30142` | smoke/start 默认端口 | `-e PORT=...` |

**教训**：一次升级检查排查中，代码、manifest、registry 优先级都正确，真正原因是镜像里的
`PI_WEB_SKIP_VERSION_CHECK=1`。启用版本检查前，用本镜像做的冷装运行中任何"已是最新"结论
都无效。

### 4.2 已知限制：容器 UI 测试中 bundled 扩展入口可能不出现

打包安装（扩展 `source: bundled`）时，某个 bundled 扩展的客户端入口偶尔不渲染到工具栏，
尽管其客户端模块已经注册。把同一扩展复制到用户扩展目录
（`$HOME/.pi/web/extensions/<id>/`）后入口会出现；对比 manifest 条目、graph 条目、客户端
bundle、dist 产物与 `clientImmediately` / `prefetchOnIdle` 声明仍未定位根因。

UI 测试的绕过方式：

```bash
docker exec <container> sh -c '
  PKG=/work/app/node_modules/@aiti-ai/pi-web  # adjust to the installed package directory
  mkdir -p $HOME/.pi/web/extensions
  cp -a $PKG/extensions/<extension-id> $HOME/.pi/web/extensions/
  chown -R node:node $HOME/.pi/web/extensions/<extension-id>'
# 重启 pi-web 后入口出现
```

根因仍在排查中，不要视为已修复。
