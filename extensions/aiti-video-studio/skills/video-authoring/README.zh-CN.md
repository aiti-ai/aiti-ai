# video-authoring

**aiti-video-studio** 撰写 skill：写一份确定性的 `scene.json`，把一段网页操作流程变成带旁白、
字幕与演示特效的成品演示视频。

**设计思想**：*脚本即源码*——一份 `scene.json` 装下流程、旁白、覆盖层、打标、特效、运镜、
转场、字幕与配乐，可 review、可 diff、可版本化。AI 只在创作期参与，运行期只有两个显式介入点
（`ai-decide`、`ai-fix`），其余全是 Playwright 确定性回放、零 AI；先合成旁白让节奏跟着语音走；
用 `guard` / `expect` 断言证明状态真的达成；`surface: "film"` 的每一帧是 `t` 的纯函数；每次
compose 自动跑导出校验与节奏复查。

**覆盖的功能**：scene schema 与动作原语（浏览器 + 桌面 + `film` + `media` + include/script/
dynamic）、覆盖层与标注、特效与运镜、转场、节奏与多语言旁白、TTS 引擎与多音字发音校正、字幕与
配乐自动避让、导出后验收、素材生成（`ai-gen-*`）、互通（Argo / zip / Excel-CSV）、`pi-web vs`
CLI 与排障。

## 安装

```bash
npx skills add aiti-ai/aiti-ai --skill video-authoring -a claude-code
```

## 文件

- `SKILL.md` / `SKILL.en.md`——撰写手册（中文正文 + 英文正文）
- `references/`——13 份按特性拆分的参考：`schema`、`actions`、`presentation`、`authoring`、
  `desktop`、`media-and-generation`、`interop`、`export-qa`、`beat-sync`、`motion-graphics`、
  `film-scenes`、`code2video`、`ops`

## 示例与成品 —— 每支视频都附带完整源代码

[video.aiti.pw](https://video.aiti.pw/)（[English](https://video.aiti.pw/en/)）的 11 支成品视频
全部由 Video Studio 制作，每支都保留完整源代码（`scene.json`、目标页/素材、`out/final.mp4`），
在公开源仓 [aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos)
（[Gitee](https://gitee.com/aiti-ai/aiti-videos)）的 `videos/<slug>/{zh-CN,en-US}/` 下——可 clone、
复现、改写成自己的片子。目录：<https://video.aiti.pw/videos.json>。

| 视频 | 看点 |
|---|---|
| [feature-tour-showcase](https://video.aiti.pw/feature-tour-showcase/) · [源码](https://github.com/aiti-ai/aiti-videos/tree/main/videos/feature-tour-showcase) | 一条 `scene.json` 走完视频制作全流程 |
| [e02-gomoku](https://video.aiti.pw/e02-gomoku/) · [源码](https://github.com/aiti-ai/aiti-videos/tree/main/videos/e02-gomoku) | 真实页面流程 + `verify` / `expect` 断言 |
| [code2video-threejs](https://video.aiti.pw/code2video-threejs/) · [源码](https://github.com/aiti-ai/aiti-videos/tree/main/videos/code2video-threejs) | `surface: "film"` 纯代码出片（每帧是 `t` 的纯函数） |
| [forbidden-city-3d](https://video.aiti.pw/forbidden-city-3d/) · [forbidden-city-snow](https://video.aiti.pw/forbidden-city-snow/) | 程序化 Three.js film 场景 |

本地模板：`demos/threejs-film/`、`demos/annotate-demo/`（随扩展分发）。
skill 合集总览：[`../README.zh-CN.md`](../README.zh-CN.md)。

## 文档

- [扩展页](https://aiti.pw/extensions/aiti-video-studio.html) ·
  [English](https://aiti.pw/en/extensions/aiti-video-studio.html)
- [扩展 README](../../README.zh-CN.md) · [skills/README.md](../README.md)
