# extension-ui

Agent skill for operating the **Video Studio panel** inside pi-web: projects/workspaces, scene
steps, assets, export settings, artifacts and live controls — with stable selectors
(`[data-vs-panel="1"]`, `[data-vs-actions="1"]`, `[data-vs-tabs="1"]`), wait conditions and
destructive-action guards. Scene/API authoring is delegated to `video-authoring`.

**What it covers**: opening the panel, the UI map (project sidebar, action bar, main tabs:
概览 / 场景 / 资产 / 导出 / 产物), standard UI tasks (create/open projects, edit steps, dry-run
& record, assets, artifacts, human confirm / AI decisions, the three `@ AI` ask entries,
workspaces), UI automation rules and a selector cheat sheet, plus common issues.

## Install

```bash
npx skills add aiti-ai/aiti-ai --skill extension-ui -a claude-code
```

## Examples and finished videos — every video ships its full source

All 11 videos on [video.aiti.pw](https://video.aiti.pw/) ([English](https://video.aiti.pw/en/)) are
produced with Video Studio and keep their complete source (`scene.json`, target page/assets,
`out/final.mp4`) in [aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos)
([Gitee](https://gitee.com/aiti-ai/aiti-videos)). Good starting points:
[feature-tour-showcase](https://video.aiti.pw/feature-tour-showcase/) walks the panel end to end,
[e02-gomoku](https://video.aiti.pw/e02-gomoku/) is a full real-page flow.

## Docs

- [Extension page](https://aiti.pw/extensions/aiti-video-studio.html) ·
  [English](https://aiti.pw/en/extensions/aiti-video-studio.html)
- [Extension README](../../README.md) · [skills/README.md](../README.md) ·
  [`../README.zh-CN.md`](../README.zh-CN.md)
