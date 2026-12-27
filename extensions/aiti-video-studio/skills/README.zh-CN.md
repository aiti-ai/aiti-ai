# Video Studio agent skills

随 **aiti-video-studio** 扩展分发的 agent skills，已发布到 [skills.sh](https://skills.sh) 生态
（`npx skills add aiti-ai/aiti-ai` 会安装本仓库发布的全部五个 skill；下面三个通过仓库根的
`skills.sh.json` `paths` 列出）。

| Skill | 用途 | 文件 |
|---|---|---|
| [`video-authoring`](./video-authoring/SKILL.md) | 撰写入口：写确定性的 `scene.json`（目标、动作、旁白、覆盖层、特效）→ dryrun → 录制 → 验收产物 → 迭代 | `SKILL.md` · `SKILL.en.md` · `references/`（schema、actions、presentation、authoring、desktop、media/generation、interop、export-qa、beat-sync、motion-graphics、film-scenes、code2video、ops） |
| [`extension-ui`](./extension-ui/SKILL.md) | 在 pi-web 里操作 Video Studio 面板：工程/工作区、场景步骤、资产、导出设置、产物、实时控制——含 selector、等待条件与危险操作保护 | `SKILL.md` · `SKILL.en.md` |
| [`media-transcribe`](./media-transcribe/SKILL.md) | 用 `video_transcribe` 把音视频转写为带时间戳的文本与 `srt` / `vtt` / `segments.json` 旁车文件 | `SKILL.md` · `SKILL.en.md` |

```bash
# 安装其中一个
npx skills add aiti-ai/aiti-ai --skill video-authoring -a claude-code

# 或安装本仓库发布的全部 skill
npx skills add aiti-ai/aiti-ai
```

相关 skill：[`ppt-deck`](../../../skills/ppt-deck/SKILL.md) 与
[`chinese-tts-spoken-text`](../../../skills/chinese-tts-spoken-text/SKILL.md) 在仓库的 `skills/` 目录。

## 示例与成品（video.aiti.pw）

视频墙上的每支视频都由 Video Studio 产出，并保留完整的 `scene.json` 与源素材：

- 视频墙：<https://video.aiti.pw/> · 英文：<https://video.aiti.pw/en/>（11 支，双语）
- 机器可读目录：<https://video.aiti.pw/videos.json> · <https://video.aiti.pw/llms.txt>
- 源素材仓：[aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos) ·
  [Gitee 镜像](https://gitee.com/aiti-ai/aiti-videos)——每支视频位于
  `videos/<slug>/{zh-CN,en-US}/`，含 `scene.json`、目标页/素材与 `out/final.mp4`

值得先看的成品：

| 视频 | 能学到什么 |
|---|---|
| [feature-tour-showcase](https://video.aiti.pw/feature-tour-showcase/)（[EN](https://video.aiti.pw/en/feature-tour-showcase/)）· [源素材](https://github.com/aiti-ai/aiti-videos/tree/main/videos/feature-tour-showcase) | 用一条 `scene.json` 走完全流程：真实浏览器回放、标注与覆盖层、film 代码动画、TTS 旁白+字幕、配乐自动避让、节拍分析、导出后验收（66.4s） |
| [e02-gomoku](https://video.aiti.pw/e02-gomoku/)（[EN](https://video.aiti.pw/en/e02-gomoku/)）· [源素材](https://github.com/aiti-ai/aiti-videos/tree/main/videos/e02-gomoku) | 真实页面流程 + 断言：关键页面状态与终局结果用 `verify` / `expect` 校验 |
| [code2video-threejs](https://video.aiti.pw/code2video-threejs/)（[EN](https://video.aiti.pw/en/code2video-threejs/)）· [源素材](https://github.com/aiti-ai/aiti-videos/tree/main/videos/code2video-threejs) | Code-first `surface: "film"` 短片：每帧是 `t` 的纯函数，无头 Chromium 逐帧渲染（12s，中英双语） |
| [forbidden-city-3d](https://video.aiti.pw/forbidden-city-3d/) · [forbidden-city-snow](https://video.aiti.pw/forbidden-city-snow/) · [源素材](https://github.com/aiti-ai/aiti-videos/tree/main/videos/forbidden-city-3d) | 程序化 Three.js film 场景——纯代码几何与程序纹理 |
| [tts-polyphone-demo](https://video.aiti.pw/tts-polyphone-demo/)（[EN](https://video.aiti.pw/en/tts-polyphone-demo/)） | 旁白用 `chinese-tts-spoken-text` 做 TTS 口播文本，字幕保持原文 |

扩展还自带本地模板：`../demos/threejs-film/`（code-first film 场景，含 `scene.json`、`SPEC.md`、
`VERIFY.md`）与 `../demos/annotate-demo/`。

## 文档

- 扩展页：[中文](https://aiti.pw/extensions/aiti-video-studio.html) ·
  [English](https://aiti.pw/en/extensions/aiti-video-studio.html)
- 扩展 README：[`../README.zh-CN.md`](../README.zh-CN.md) · [`../README.md`](../README.md)
- skill 目录：[`skills/README.zh-CN.md`](../../../skills/README.zh-CN.md) ·
  [English](../../../skills/README.md)
