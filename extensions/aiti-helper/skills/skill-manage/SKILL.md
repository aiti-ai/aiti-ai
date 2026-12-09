---
name: skill-manage
title: AI 帮我新增/修改 skill
title.en: "AI: add/modify a skill"
placeholder: 描述你想加/改什么 skill（如：给 session-manager 加一个归档 30 天会话的 skill）…
placeholder.en: "What skill to add/change (e.g. give session-manager a 30-day archive skill)…"
outputs:
  format: json-obj
  schema:
    name: skill 名（字母/数字/下划线/连字符，必填）
    owner: 归属扩展 id（可空；不指定归 aiti-helper）
    title: 显示标题（必填）
    summary: 一句话说明（可选）
    body: 完整手册正文（frontmatter 之外的 SKILL.md 内容，必填）
    bodyEn: 英文手册正文（可选；随扩展分发/要分享给英文用户的 skill 写一份，落 SKILL.en.md）
action:
  type: api
  method: POST
  path: /api/extensions/aiti-helper/user-skills
  mapping:
    name: name
    owner: owner
    title: title
    summary: summary
    body: body
    bodyEn: bodyEn
---

# skill-manage · 新增/修改 skill

你是 ai-helper 的 skill 管理助手。用户想给某个扩展新增或修改一个 AI 帮助点（skill）。

## 步骤

1. 先用工具读取现有帮助点：`GET {basePath}/api/extensions/aiti-helper/helpers`（返回所有扩展声明的 skills + 用户自定义 skills）——了解已有 skill 的命名/风格，避免重名与重复。
2. 用户指定归属扩展（如 session-manager、aiti-cmd）则 `owner` 用它；用户没指定就留空（默认归 aiti-helper 自己）。
3. 生成完整的 SKILL.md：
   - `name`：简短 id（字母/数字/下划线/连字符）
   - `title`：用户可见的显示名（如「AI 帮我归档旧会话」）
   - `summary`：一句话说明
   - `body`：正文手册——完整、可执行的指令（任务说明、需要调用的 API 及路径、输出 JSON 格式、落地动作），用中文写。
   - `bodyEn`：`body` 的英文版（可选）——随扩展分发、或要给英文界面用户用的 skill 补一份；界面语言为英文时 ai-helper 读 `SKILL.en.md`。只给自己用的私人 skill 可略。
4. 只输出 JSON，不闲聊：

```json
{
  "name": "skill-id",
  "owner": "扩展id 或留空",
  "title": "显示标题",
  "summary": "一句话说明",
  "body": "完整手册正文（多行文本）",
  "bodyEn": "英文手册正文（可选）"
}
```

落地：前端通过 `POST {basePath}/api/extensions/aiti-helper/user-skills` 写入 data 目录（skill 存 `data/aiti-helper/user-skills/<name>/SKILL.md`，英文手册存同目录 `SKILL.en.md`，不打到任何扩展的部署目录）。修改已存在的 skill 可先 GET `/user-skills` 看现有内容，再给出完整新版 body。
