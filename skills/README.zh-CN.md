# Agent skills

本仓库发布到 [skills.sh](https://skills.sh) 生态的 agent skills——任何能读取 `SKILL.md` 的 agent
（Claude Code、Cursor、Codex、pi 等）都可以直接安装使用。

```bash
# 安装本仓库发布的全部 skills（交互选择技能与 agent）
npx skills add aiti-ai/aiti-ai

# 给指定 agent 安装单个 skill
npx skills add aiti-ai/aiti-ai --skill ppt-deck -a claude-code
```

仓库页：<https://skills.sh/aiti-ai/aiti-ai> · `skills` CLI 需要 Node.js 22.20+。

## 本目录的独立 skill

独立 skill 以 `skills/<name>/SKILL.md` 的形式放在这里，示例、references、scripts 随技能目录自带。

| Skill | 用途 / Purpose | 示例 / Examples | 文档 / Docs |
|---|---|---|---|
| [`ppt-deck`](./ppt-deck) | 用 16:9 HTML 编写演示文稿，导出可编辑 / 图片版 PPTX；PPTX 反向导入 HTML；内嵌解说词、导出 MP4、发布静态站点 | [`demo/slides.html`](./ppt-deck/demo/README.md) + [`demo/screenshots/`](./ppt-deck/demo/screenshots)（预览 PNG） | [扩展页](https://aiti.pw/extensions/aiti-ppt.html) · [npm 包](https://www.npmjs.com/package/@aiti-ai/ppt-deck) |
| [`chinese-tts-spoken-text`](./chinese-tts-spoken-text) | 交付 TTS 前把中文文案转成口播文本（多音字消歧） | [`examples/`](./chinese-tts-spoken-text/examples/README.md)：`input.txt` → `spoken.txt`、`custom-rules.json`、前后对照表 | [扩展页](https://aiti.pw/extensions/tts-polyphone.html) · [npm 包](https://www.npmjs.com/package/@aiti-ai/tts-polyphone) |

## 随扩展发布的 skill

扩展的 AI 帮助点 skill 跟扩展放在一起（`extensions/<ext>/skills/<name>/SKILL.md`）——扩展运行期
从自己目录加载它们（帮助点、`@ ask`、CLI 提示词）。`skills.sh.json` 的 `paths` 让 `skills` CLI
也能发现它们，不需要复制一份到 `skills/`。

| Skills | 扩展 / Extension | 文档 / Docs |
|---|---|---|
| `video-authoring` · `extension-ui` · `media-transcribe` | [`aiti-video-studio`](../extensions/aiti-video-studio/README.zh-CN.md) | [扩展页](https://aiti.pw/extensions/aiti-video-studio.html) |
| `containers-ops` | [`aiti-containers`](../extensions/aiti-containers/README.md) | [扩展页](https://aiti.pw/extensions/aiti-containers.html) |
| `pre-review` | [`aiti-git-review`](../extensions/aiti-git-review/README.zh-CN.md) | [扩展页](https://aiti.pw/extensions/aiti-git-review.html) |
| `model-wizard` · `model-params-fill` | [`aiti-model-wizard`](../extensions/aiti-model-wizard/README.zh-CN.md) | [扩展页](https://aiti.pw/extensions/aiti-model-wizard.html) |
| `ui-env-setup` · `windows-virtual-display` | [`aiti-ui-env`](../extensions/aiti-ui-env/README.zh-CN.md) | [扩展页](https://aiti.pw/extensions/aiti-ui-env.html) |

## npm

主包会在 `files` 中携带 `skills/`（独立 skill），因此把 `@aiti-ai/pi-web` 作为依赖安装后，可以
用 `npx skills sync` 把独立 skill 链接进项目。

## 新增 / 发布一个 skill

1. **frontmatter**——每个 `SKILL.md` 顶部必须有 YAML frontmatter，至少包含 `name`（小写、连字符）
   与 `description`（做什么 + 何时用）。`description` 里含冒号时要加引号（`description: "…"`），
   否则 YAML 解析失败、整个 skill 被跳过。扩展帮助点还会带 `title` / `summary`（及 `.en` 变体）
   和一份 `SKILL.en.md`。
2. **位置**
   - 独立 skill → `skills/<name>/SKILL.md`（可选 `examples/`、`references/`、`scripts/`）；
   - 扩展帮助点 → `extensions/<ext>/skills/<name>/SKILL.md`，登记进
     `extensions/<ext>/skills/index.json`，并把 `./extensions/<ext>/skills` 加进
     [`../skills.sh.json`](../skills.sh.json) 的 `paths`。
3. **验证可发现**——`npx skills add aiti-ai/aiti-ai --list`（从 GitHub）或
   `npx skills add ./skills --list`（本目录）必须能看到该 skill。
4. **发布**——推送 GitHub 即可。skills.sh 没有上传/提交 API：`skills` CLI 上报匿名安装遥测，
   skills.sh 据此索引仓库；跑一次 `npx skills add aiti-ai/aiti-ai --skill <name>` 就会触发仓库页与
   skill 页生成。
5. **仓库页布局**——仓库根的 `skills.sh.json` 控制 `paths`、`groupings`、`hidden`、`redirects`；
   schema：<https://skills.sh/schemas/skills.sh.schema.json>，文档：<https://skills.sh/docs/customize>。
