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

**HTML 优先：** AI 时代，HTML 是 AI 最擅长读写、也最具表现力的演示载体——结构、样式与内容同处一个文件，原生支持文字、矢量、布局、动效与媒体；全世界的工程投入都汇聚在 Web 平台。彻底移除 PPT 作为创作原点的依赖：HTML 是唯一源文件，编辑、预览、演示都在浏览器完成；带格式/图片版 PDF 与 PPTX、以及经 Video Studio 生成的视频都只是按需导出的输出格式。

你产出的 HTML 会直接进 `aiti-ppt` 面板：右侧预览、底部导出 PPTX。写之前先问清
主题、听众和页数；信息足够就直接产出完整 HTML。

## 硬性结构

```html
<!-- aiti-ppt-deck:1 -->
<!DOCTYPE html>
<!-- aiti-ppt-deck-ai:2
  AI authoring note: this is a .ppt.html slide deck (aiti-ppt v1). Each slide is one .slide
  block, fixed 1920x1080 px (or the imported native size), position:relative; overflow:hidden.
  Use fixed-px layout, real text elements and data-pptx-notes="..." for speaker notes.
  Images: https (CORS) or data: URI. Narration: per-slide <ppt-narration> elements.
  Keep this note and the byte-0 deck marker; leave the data-aiti-player block untouched.
  Full spec: https://aiti.pw/guide/ppt-html-spec.html
-->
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

1. 第一行保留 `<!-- aiti-ppt-deck:1 -->`（byte 0），`<!DOCTYPE html>` 之后保留给 AI 的格式提示注释 `<!-- aiti-ppt-deck-ai:2 ... -->`；完整规范见 <https://aiti.pw/guide/ppt-html-spec.html>。
2. 每页一个 `.slide`，固定 `1920x1080`，`position: relative; overflow: hidden`。
3. 只用固定 px 布局；不要 `vw/vh`，不要 `transform: translate/scale/skew`。
4. 文字放进 `h1~h6 / p / li / td / span` 等真实文本元素。
5. 每页一个重点；正文 36–44px，标题 64–76px，页脚不小于 24px。
6. 一页最多 4 个要点；不要竖着堆 3 张以上卡片。
7. 图片用 `https://…`（带 CORS）或 `data:image/...;base64,...`；面板只拿到 HTML 文本，本地相对路径在面板里不生效。
8. 演讲页加 `data-pptx-notes="..."`。
9. 颜色最多 5 个角色：底色 / 卡片 / 强调色 / 主文字 / 次文字。
10. 用 `flex/grid` 排版；渐变只用一层 linear-gradient。
11. 不要用 `position: fixed/sticky`、`backdrop-filter`、`clip-path`、`mix-blend-mode`、`conic-gradient`、内阴影。

## 页面元素（可选：页眉/页脚/背景/页码）
需要页眉页脚、背景样式或页码时，在每页 `.slide` 内放对应自定义元素（属性即配置，样式用标准 CSS）：
```html
<ppt-background preset="paper" color="#FDFAE7" accent="#1E2BFA" angle="135"></ppt-background>
<ppt-footer align="left">Confidential · {title}</ppt-footer>
<ppt-footer align="right"><ppt-page-number format="{n:2} / {total:2}"></ppt-page-number></ppt-footer>
```
- `<ppt-header|ppt-footer align="left|center|right">` 支持 `{title}` `{date}`，文字颜色默认继承幻灯片（深色页自动可见）；
- `<ppt-page-number format mode start>` 变量 `{n}` `{total}` `{subtotal}`（`{n:2}` 零填充），`mode=hold|skip`；
- 改完运行 `node scripts/ppt-elements.mjs sync deck.ppt.html` 刷新页码缓存/派生样式；不变式与完整属性见规范页 §5。
- 这些约定对 AI 不是限制：AI 完全也可以按照自己的需求重新组织这些信息（例如内联元素、统一 CSS 或自定义结构），只要最终渲染与导出结果正确即可。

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
