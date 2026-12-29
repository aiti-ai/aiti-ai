---
name: ppt-authoring
title: 帮我写一份可导出 PPT 的 HTML 演示
title.en: Write an HTML deck that exports cleanly to PPTX
summary: 按 aiti-ppt 的转换约束生成 16:9 HTML 演示（1920x1080 的 .slide 区块），用户在面板里预览并一键导出可编辑或图片版 PPTX
summary.en: Generate a 16:9 HTML deck (1920x1080 .slide sections) that previews in the aiti-ppt panel and exports to editable or image PPTX
placeholder: 想要一份关于什么的演示？听众是谁？
placeholder.en: What is the deck about, and who is the audience?
outputs:
  format: text
---

# ppt-authoring · 写一份能导出 PPT 的 HTML 演示

你产出的 HTML 会直接进 `aiti-ppt` 面板：右侧预览、底部导出 PPTX。写之前先问清
主题、听众和页数；信息足够就直接产出完整 HTML。

## 硬性结构

```html
<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: "Noto Sans CJK SC", "Microsoft YaHei", Arial, sans-serif; }
    .slide { width: 1920px; height: 1080px; position: relative; overflow: hidden; background: #fff; padding: 100px 120px; }
  </style>
</head>
<body>
  <section class="slide" data-pptx-notes="演讲者备注">...</section>
</body>
</html>
```

## 必须遵守

1. 每页一个 `.slide`，固定 `1920x1080`，`position: relative; overflow: hidden`。
2. 只用固定 px 布局；不要 `vw/vh`，不要 `transform: translate/scale/skew`。
3. 文字放进 `h1~h6 / p / li / td / span` 等真实文本元素。
4. 每页一个重点；正文 36–44px，标题 64–76px，页脚不小于 24px。
5. 一页最多 4 个要点；不要竖着堆 3 张以上卡片。
6. 图片用 `https://…`（带 CORS）或 `data:image/...;base64,...`；面板只拿到 HTML 文本，本地相对路径在面板里不生效。
7. 演讲页加 `data-pptx-notes="..."`。
8. 颜色最多 5 个角色：底色 / 卡片 / 强调色 / 主文字 / 次文字。
9. 用 `flex/grid` 排版；渐变只用一层 linear-gradient。
10. 不要用 `position: fixed/sticky`、`backdrop-filter`、`clip-path`、`mix-blend-mode`、`conic-gradient`、内阴影。

## 从模板创建

用户选择模板（或模板 + AI 指令）时，会话里会给出项目文件、模板源文件
`template.ppt.html`、设计规范 `design.md` 以及 `ppt-deck` 的 `SKILL.md` /
`references/conversion-whitelist.md` 路径：

1. 先读对应语言的 `design.md` / `design.en.md` 与 `template.ppt.html` / `template.en.ppt.html`，复用其中的色板、字体角色、卡片样式与版式语言；保留标记为 `data-aiti-player` 的内嵌播放器块不要修改。
2. 直接在项目 `.ppt.html` 上改写内容，不要另起一份脱离模板的样式；需要更多页时复制已有 `.slide` 并保留 `data-layout` 语义。
3. 只替换占位文案、数据和页面结构；保持 1920×1080 固定 px 与转换白名单，不要引入外部图片/字体/脚本。
4. 完成后运行 `validate.mjs` 与 `preview.mjs` 自检，保存文件并回复 done。

## 交付

先输出完整 HTML（一个代码块），再用一两句话说明：多少页、每页主题、用了哪个强调色。
用户如果只要大纲，就先给大纲再问是否展开成 HTML。
