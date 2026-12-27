# extension-ui

在 pi-web 里操作 **Video Studio 面板**的 agent skill：工程/工作区、场景步骤、资产、导出设置、
产物与实时控制——给出稳定 selector（`[data-vs-panel="1"]`、`[data-vs-actions="1"]`、
`[data-vs-tabs="1"]`）、等待条件与危险操作保护；scene/API 撰写交给 `video-authoring`。

**覆盖内容**：打开面板、界面地图（工程侧栏、顶部操作条、主标签：概览 / 场景 / 资产 / 导出 /
产物）、标准 UI 任务（新建/打开工程、编辑步骤、预演与录制、资产工作台、产物、人工确认与 AI
决策、三档 `@ AI` 提问入口、工作区）、UI 自动化规则与 selector 小抄、常见问题。

## 安装

```bash
npx skills add aiti-ai/aiti-ai --skill extension-ui -a claude-code
```

## 示例与成品 —— 每支视频都附带完整源代码

[video.aiti.pw](https://video.aiti.pw/)（[English](https://video.aiti.pw/en/)）的 11 支成品视频
都由 Video Studio 制作，每支保留完整源代码（`scene.json`、目标页/素材、`out/final.mp4`），
在公开源仓 [aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos)
（[Gitee](https://gitee.com/aiti-ai/aiti-videos)）。先看
[feature-tour-showcase](https://video.aiti.pw/feature-tour-showcase/)（面板全流程）与
[e02-gomoku](https://video.aiti.pw/e02-gomoku/)（真实页面完整流程）。

## 文档

- [扩展页](https://aiti.pw/extensions/aiti-video-studio.html) ·
  [English](https://aiti.pw/en/extensions/aiti-video-studio.html)
- [扩展 README](../../README.zh-CN.md) · [skills/README.zh-CN.md](../README.zh-CN.md) ·
  [`../README.md`](../README.md)
