---
name: install-ocr
title: AI 帮我在服务器准备 OCR 环境（图片选字）
title.en: "AI: prepare the OCR environment on the server (selectable image text)"
placeholder: 描述情况，如「图片预览里没有「文」按钮 / 识别不了中文」…
placeholder.en: "Describe the problem, e.g. no text-recognition button in the image viewer / Chinese not recognized…"
summary: 图片预览的选字能力依赖服务端 OCR 引擎（默认 tesseract + 中文语言包）。AI 自动探测现状、按平台安装（Linux 多发行版 / Windows winget / macOS brew）、补装 chi_sim 语言包、必要时写 ocr.json 指定可执行文件路径，装完用真实图片验证
summary.en: "Selectable text in the image viewer needs a server-side OCR engine (tesseract with the Chinese language pack by default). The AI probes the current state, installs it per platform (Linux multi-distro / Windows winget / macOS brew), adds the chi_sim language data, writes ocr.json when the service PATH cannot see the binary, and verifies with a real image"
outputs:
  format: text
---

# install-ocr · 服务器准备 OCR 环境

用户在图片预览里看不到「文」（识别文字）按钮，或点了识别结果为空 / 中文乱码 —— 说明 **pi-web 服务所在机器没有可用的 OCR 引擎**。你的会话 shell 与 pi-web 服务在同一台机器上，直接在本机装即可。

## 最快路径：一键自动安装（本轮新增）

图片预览工具条的「文」按钮现在**始终显示**：缺 OCR 时点击会弹出安装卡，点「自动安装」即走服务端一键安装；失败时界面会自动唤起本 skill 并把错误摘要发给你。

也可手动调同一端点（NDJSON 进度流，最后一行是 `{"type":"done","ok":...}`）：

```bash
curl -N -X POST "{basePath}/api/extensions/aiti-editor/ocr/install" \
  -H 'content-type: application/json' -d '{"confirm":true}'
```

它按平台执行固定命令表（Linux：apt/dnf/yum/pacman/apk/zypper，仅 `sudo -n` 免密可用时提权；macOS：brew；Windows：winget），
并在缺中文语言包时把 `chi_sim.traineddata` 下到可写的 tessdata 目录、写 `ocr.json` 的 `tessdataDir`（不需要 root）。
端点跑完仍不可用时，再按下面的步骤手动兜底。

## 步骤

1. **先探测现状**（`refresh=1` 绕过 10 分钟语言包缓存）：

   ```
   curl -s "{basePath}/api/extensions/aiti-editor/ocr/status?refresh=1"
   ```

   - `available: true` 且 `langs` 含 `chi_sim`（识别中文需要）→ 已就绪：报告 `provider`/`bin`/`langs`，让用户**刷新页面**再试，结束（不要重装）。
   - `available: true` 但缺 `chi_sim` → 跳过安装引擎，直接做第 4 步补语言包。
   - `available: false` → 走第 2 步装引擎。

2. **判定平台**：`uname -s`
   - `Linux` → 第 3 步
   - `MINGW*` / `MSYS*` / `CYGWIN*`（Windows，git-bash）→ 第 3b 步
   - `Darwin` → `brew install tesseract tesseract-lang`，完成后跳第 4 步

3. **Linux 安装**（任选实际发行版对应命令；`sudo` 需要密码时**不要反复重试**，把命令交给用户手动跑）：

   | 发行版 | 命令 |
   |---|---|
   | Debian / Ubuntu | `sudo apt-get install -y tesseract-ocr tesseract-ocr-chi-sim tesseract-ocr-eng` |
   | Fedora / RHEL | `sudo dnf install -y tesseract tesseract-langpack-chi_sim tesseract-langpack-eng` |
   | Arch | `sudo pacman -S --noconfirm tesseract tesseract-data-chi_sim tesseract-data-eng` |
   | Alpine | `sudo apk add tesseract-ocr tesseract-ocr-data-chi_sim tesseract-ocr-data-eng` |
   | openSUSE | `sudo zypper install -y tesseract-ocr tesseract-ocr-traineddata-chinese-simplified` |

3b. **Windows**（git-bash 里调 winget，约 100MB，耐心等命令返回）：

   ```bash
   winget install --id UB-Mannheim.TesseractOCR -e --silent --accept-source-agreements --accept-package-agreements
   ```

   默认落点 `C:\Program Files\Tesseract-OCR\tesseract.exe`。
   ⚠️ pi-web 在 Windows 上常由 **nssm 服务**启动：服务的 `PATH` 是安装前快照，装完服务**看不到**新目录。此时不要重启服务，直接写配置让扩展认路径（第 5 步）。

4. **补中文语言包**（`chi_sim` 缺时）：

   ```
   tesseract --list-langs
   ```

   没有 `chi_sim` → 下载到 tessdata 目录（Linux 通常 `/usr/share/tesseract-ocr/5/tessdata/`，Windows `C:\Program Files\Tesseract-OCR\tessdata\`）：

   ```
   curl -L -o <tessdata>/chi_sim.traineddata \
     https://raw.githubusercontent.com/tesseract-ocr/tessdata_fast/main/chi_sim.traineddata
   ```

   （下载失败可换 `tessdata_best` 或 gitee 镜像；扩展部署机在国内时优先镜像。）

5. **PATH 不可见时指定可执行文件**（Windows 服务 / 自定义安装路径）：

   写 `<dataDir>/aiti-editor/config/ocr.json`（prod 默认 `~/.pi/web/data/aiti-editor/config/ocr.json`，dev 为 `~/.pi/web-dev/data/...`；容器里是 `$PI_WEB_DATA_DIR/aiti-editor/config/`）：

   ```json
   { "bin": "C:/Program Files/Tesseract-OCR/tesseract.exe", "langs": "chi_sim+eng" }
   ```

   同一文件也可切到 MCP 引擎（结果只有纯文本、没有坐标，界面上退化为可复制的文本框）：

   ```json
   { "provider": "mcp", "mcp": { "url": "http://127.0.0.1:8931/mcp", "tool": "ocr_image", "args": { "image": "{{dataUrl}}" } } }
   ```

6. **验证**（必须带 `refresh=1`）：

   ```
   curl -s "{basePath}/api/extensions/aiti-editor/ocr/status?refresh=1"
   curl -s -X POST "{basePath}/api/extensions/aiti-editor/ocr" \
     -H 'content-type: application/json' \
     -d '{"src":"data:image/png;base64,<一张含中英文的小图 base64>"}'
   ```

   判据：`available: true`、`langs` 含 `chi_sim`；POST 返回 `ok: true` 且 `words` 非空（含中文词）。
   用真实图片更直观：从用户会话里拿一张截图（`data:` URL 或磁盘路径 `filePath`）直接 POST。

7. **报告给用户**：平台 → 装了什么（引擎/语言包/配置）→ 验证结果（`bin`、`langs`、识别词数）→ 下一步（**刷新页面**，点图片预览工具条的「文」按钮；识别是手动的，不会自动跑）。

## 注意

- 首次识别会慢几秒（大图更久，服务端 90s 超时、24MB 上限），不是故障。
- 结果按图片内容哈希缓存在 `<cacheDir>/ocr/`，同一张图第二次是秒开；面板上的 ↻ 可忽略缓存重识别。
- 剪贴板文本质量取决于引擎：中文词不加空格、拉丁词加空格、每行换行由扩展重建，**不需要**额外后处理。
- 只装引擎不改代码：这是纯执行任务，结果用 text 报告，无需表单回填。
- 验证口径统一为 `ocr/status?refresh=1`：`available: true` 且 `langs` 含 `chi_sim`（或 `provider: "mcp"`）。
- 失败（网络/权限/磁盘）如实报告错误摘要与手动命令，不要声称成功；不要重启 pi-web 生产实例（需用户明确同意）。
