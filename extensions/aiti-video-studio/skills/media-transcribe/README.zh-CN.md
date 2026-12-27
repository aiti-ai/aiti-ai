# media-transcribe

用 `video_transcribe` 转写音视频的 agent skill：聊天附件 `.pi-attachments/` 或 Video Studio
工作区里的文件（`read` 打不开音视频），产出带时间戳的文本与旁车文件——`<stem>.transcript.md`、
`<stem>.srt`、`<stem>.vtt`、`<stem>.segments.json`。引擎链 `service` / `local` / `cloud` /
`mock`，可带 `language` / `context` 提示。

## 安装

```bash
npx skills add aiti-ai/aiti-ai --skill media-transcribe -a claude-code
```

## 示例

[video.aiti.pw](https://video.aiti.pw/) 的每个视频页都提供旁车字幕（`subtitles.zh-CN.vtt` /
`.srt`，链接见 <https://video.aiti.pw/videos.json>），可作为产物格式的对照；源素材与成片在
[aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos)
（[Gitee](https://gitee.com/aiti-ai/aiti-videos)）。

## 文档

- [扩展页](https://aiti.pw/extensions/aiti-video-studio.html) ·
  [English](https://aiti.pw/en/extensions/aiti-video-studio.html)
- [扩展 README](../../README.zh-CN.md) · [skills/README.zh-CN.md](../README.zh-CN.md) ·
  [`../README.md`](../README.md)
