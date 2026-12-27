# media-transcribe

Agent skill for transcribing audio/video files with the `video_transcribe` tool: chat
attachments under `.pi-attachments/` or files in a Video Studio workspace (`read` cannot open
media), producing timestamped text plus sidecar files — `<stem>.transcript.md`, `<stem>.srt`,
`<stem>.vtt`, `<stem>.segments.json`. Engine chain `service` / `local` / `cloud` / `mock`;
optional `language` / `context` hints.

## Install

```bash
npx skills add aiti-ai/aiti-ai --skill media-transcribe -a claude-code
```

## Examples

Every video page on [video.aiti.pw](https://video.aiti.pw/) ships sidecar subtitles
(`subtitles.zh-CN.vtt` / `.srt`, linked from <https://video.aiti.pw/videos.json>) — a live
reference for the artifact layout. Sources and finished videos live in
[aiti-ai/aiti-videos](https://github.com/aiti-ai/aiti-videos)
([Gitee](https://gitee.com/aiti-ai/aiti-videos)).

## Docs

- [Extension page](https://aiti.pw/extensions/aiti-video-studio.html) ·
  [English](https://aiti.pw/en/extensions/aiti-video-studio.html)
- [Extension README](../../README.md) · [skills/README.md](../README.md) ·
  [`../README.zh-CN.md`](../README.zh-CN.md)
