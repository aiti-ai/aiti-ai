/**
 * aiti-editor · 图片预览（统一查看器 + 图片浮层入口）测试。
 *
 * Run: node --experimental-strip-types --test pi-web-ext/aiti-editor/client/src/image-preview.test.mjs
 *
 * 覆盖：
 *  - 纯逻辑：guessImageExt（data URL / URL / 无扩展兜底）、estimateDataUrlBytes（base64 估算）
 *  - 源码契约（字符串级）：触屏 pinch/双击、小屏工具条自适应、消息场景下载按钮、
 *    image-float 浮层（单例 + data-ext-float 契约 + 统一查看器）；entry/index 的
 *    openImagePreview 挂载与 dialogs 注册。
 */
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const { guessImageExt, estimateDataUrlBytes, stepIndex } = await import("./lib.ts");

const imageViewerSrc = await readFile(new URL("./image-viewer.tsx", import.meta.url), "utf8");
const messageViewerSrc = await readFile(new URL("./image-float.tsx", import.meta.url), "utf8");
const entrySrc = await readFile(new URL("./entry.tsx", import.meta.url), "utf8");
const indexSrc = await readFile(new URL("../../index.ts", import.meta.url), "utf8");
const editorAppSrc = await readFile(new URL("./editor-app.tsx", import.meta.url), "utf8");

test("guessImageExt：data URL mime → 扩展名", () => {
  assert.equal(guessImageExt("data:image/png;base64,iVBORw0KGgo="), "png");
  assert.equal(guessImageExt("data:image/jpeg;base64,/9j/4AAQ"), "jpeg");
  assert.equal(guessImageExt("data:image/svg+xml;base64,PHN2Zz4="), "svg");
  assert.equal(guessImageExt("data:application/octet-stream;base64,AAAA"), "octet-stream");
});

test("guessImageExt：URL 路径尾段（忽略 query/hash；无扩展名 → 空串）", () => {
  assert.equal(guessImageExt("/api/agent/s1/image.png?token=abc"), "png");
  assert.equal(guessImageExt("https://pi.example/dev/api/x/y.JPG#frag"), "jpg");
  assert.equal(guessImageExt("/api/agent/s1/image"), "");
  assert.equal(guessImageExt(""), "");
});

test("estimateDataUrlBytes：base64 载荷字节估算（含 padding）", () => {
  // "AAAA" → 3 字节；"AAA=" → 2 字节；"AA==" → 1 字节；非 base64 → undefined
  assert.equal(estimateDataUrlBytes("data:image/png;base64,AAAA"), 3);
  assert.equal(estimateDataUrlBytes("data:image/png;base64,AAA="), 2);
  assert.equal(estimateDataUrlBytes("data:image/png;base64,AA=="), 1);
  assert.equal(estimateDataUrlBytes("data:image/png;base64,"), 0);
  assert.equal(estimateDataUrlBytes("https://x/y.png"), undefined);
  assert.equal(estimateDataUrlBytes("data:image/svg+xml,%3Csvg%3E"), undefined);
});

test("统一查看器：触屏 pinch（双指集合 + 起始基准求解）与 double-tap", () => {
  // 双指捏合主通道：≥2 指记录基准，move 按「起始状态 × 累计倍率」求解（不逐帧累加）
  assert.match(imageViewerSrc, /pointersRef\.current\.set\(e\.pointerId/);
  assert.match(imageViewerSrc, /pinchRef\.current = \{\s*dist0:/);
  assert.match(imageViewerSrc, /pinch\.scale0 \* \(dist \/ pinch\.dist0\)/);
  assert.match(imageViewerSrc, /setPointerCapture/);
  // 双指 → 单指重建拖拽基准；>2 指保持捏合
  assert.match(imageViewerSrc, /pointersRef\.current\.size === 1/);
  // 触屏 double-tap（多数触屏浏览器不发 dblclick）→ 适应/100% 切换
  assert.match(imageViewerSrc, /e\.pointerType === "touch" && d && !d\.moved/);
  assert.match(imageViewerSrc, /toggleFitOneToOne\(\)/);
});

test("统一查看器：小屏工具条不溢出（换行 + 限宽 + 安全区）+ 消息场景下载按钮", () => {
  assert.match(imageViewerSrc, /flexWrap: "wrap"/);
  assert.match(imageViewerSrc, /maxWidth: "calc\(100% - 16px\)"/);
  assert.match(imageViewerSrc, /env\(safe-area-inset-bottom/);
  // 小屏居中：外层满宽 centring row（absolute left:50% 会把可用宽度砍半，换行后只剩半屏）
  assert.match(imageViewerSrc, /left: 0, right: 0, display: "flex", justifyContent: "center", pointerEvents: "none"/);
  // 下载按钮（downloadName 提供时；文件场景在 FileToolbar，不重复）
  assert.match(imageViewerSrc, /downloadName \? \(/);
  assert.match(imageViewerSrc, /download=\{downloadName\}/);
  // data URL 不开新窗口（浏览器禁止顶层导航到 data:），http/票据 URL 才显示 ↗
  assert.match(imageViewerSrc, /!isDataUrl \? tbtn\("↗"/);
});

test("统一查看器：无磁盘路径兼容（displayName/filePath 可选、src 猜扩展）", () => {
  assert.match(imageViewerSrc, /filePath\?: string/);
  assert.match(imageViewerSrc, /displayName\?: string/);
  assert.match(imageViewerSrc, /guessImageExt\(src\)/);
});

test("统一查看器：已完成图加载兜底（complete 探测——首开空白修复）", () => {
  // Chrome 实测：消息 data 图首开 complete=true 且 load 事件不再派发 → loaded 恒 false
  // → opacity:0 全空白（关掉重开才恢复）。src 变化后必须补一次 complete 探测双保险。
  assert.match(imageViewerSrc, /if \(!img \|\| !img\.complete\) return;/);
  assert.match(imageViewerSrc, /if \(img\.naturalWidth\) onLoad\(\);/);
  // complete 且 naturalWidth=0（坏图）→ 与 onError 同语义（onSrcError 可接手自愈）
  assert.match(imageViewerSrc, /else if \(!onSrcError \|\| !onSrcError\(\)\) setLoadErr\(true\);/);
});

test("统一查看器：OCR 结果卡可收起（复制全文 / 退出选字都收起，工具条可再打开）", () => {
  // The result card is dismissible: leaving it floating over the image felt like "cannot exit
  // text selection". Copy-all and exit-text-select both hide it; the toolbar OCR button reopens.
  assert.match(imageViewerSrc, /const \[ocrPanel, setOcrPanel\] = useState\(false\)/);
  assert.match(imageViewerSrc, /\{ocrPanel && ocrState !== "idle"/);
  assert.match(imageViewerSrc, /setTextMode\(false\); clearTextSelection\(\); setOcrPanel\(false\)/);
  assert.match(imageViewerSrc, /setTextMode\(false\); clearTextSelection\(\);/);
  assert.match(imageViewerSrc, /ocrPanelTimerRef\.current = setTimeout\(\(\) => \{ ocrPanelTimerRef\.current = null; setOcrPanel\(false\); \}, 700\)/);
  assert.match(imageViewerSrc, /setTextMode\(\(v\) => \{ if \(!v\) setOcrPanel\(true\); return !v; \}\)/);
  // Recognition reopens the card (a fresh result is always visible).
  assert.match(imageViewerSrc, /setOcrPanel\(true\);\s*\n\s*setOcrNote/);
  // Terminal actions must survive the first tap: a live selection can swallow that click on
  // touch browsers, so they run on pointerup with the following click de-duplicated.
  assert.match(imageViewerSrc, /const btnTapMsRef = useRef\(0\)/);
  assert.match(imageViewerSrc, /onPointerUp: \(e: any\) => \{ e\.stopPropagation\(\); btnTapMsRef\.current = Date\.now\(\); onClick\(\); \}/);
  assert.match(imageViewerSrc, /if \(Date\.now\(\) - btnTapMsRef\.current < 800\) return;/);
  assert.match(imageViewerSrc, /const ocrPanelTimerRef = useRef<any>\(null\)/);
});

test("统一查看器：OCR 按钮常显，缺失时自动安装 → 失败交给 AI", () => {
  // The button is no longer gated by availability: a missing engine opens the install card.
  assert.doesNotMatch(imageViewerSrc, /\{ocrAvailable \? tbtn\(/);
  assert.match(imageViewerSrc, /!ocrAvailable \? t\(/);
  assert.match(imageViewerSrc, /const \[ocrSetup, setOcrSetup\] = useState<OcrSetup>/);
  assert.match(imageViewerSrc, /const done = await installOcr\(/);
  assert.match(imageViewerSrc, /const st = await ocrStatus\(true\)/);
  assert.match(imageViewerSrc, /void runOcr\(\);/); // install success finishes the user's intent
  // Failure hands over to aiti-helper with the install-ocr skill, materializing it first.
  assert.match(imageViewerSrc, /helperId: "install-ocr"/);
  assert.match(imageViewerSrc, /await ensureMaterialized\("aiti-helper"\)/);
  assert.match(imageViewerSrc, /autoSend: true/);
  assert.match(imageViewerSrc, /helperAskedRef\.current = true/);
});

test("图片浮层：单例 + data-ext-float 契约（拖拽/小屏全屏/遮罩豁免/ESC）+ 统一查看器", () => {
  assert.match(messageViewerSrc, /import \{ ImageViewer \} from "\.\/image-viewer"/);
  assert.match(messageViewerSrc, /<ImageViewer\b/);
  assert.match(messageViewerSrc, /estimateDataUrlBytes/);
  assert.match(messageViewerSrc, /downloadName/);
  // 单例：模块级 current 替换 + present("float")/useGate 门控
  assert.match(messageViewerSrc, /current = \{ src, alt: options\?\.alt, gallery \};/);
  assert.match(messageViewerSrc, /present\(FLOAT_KEY, "float"\)/); // 默认浮窗（present "float"，非 openFloat 的 "open" 语义）
  assert.match(messageViewerSrc, /useGate\(FLOAT_KEY, "float"\)/);
  assert.match(messageViewerSrc, /data-ext-float="1"/);
  assert.match(messageViewerSrc, /data-ext-float-full="1"/);
  // 遮罩豁免：aiti-float neutralizeMasks 默认把祖先链半透明遮罩中和成点击穿透
  // （遮罩点击关闭失效）——查看器要模态体验，必须 keepmask
  assert.match(messageViewerSrc, /data-ext-float-keepmask="1"/);
  // 停靠接入（audit-fix §9.1）：面板声明 zones → aiti-float 注入 ⇱；默认浮窗 = 显式 present "float"
  assert.match(messageViewerSrc, /data-ext-float-dock="right-panel"/);
  assert.match(messageViewerSrc, /data-ext-float-dock-default="right-panel"/);
  assert.match(messageViewerSrc, /declareDockZones\(FLOAT_KEY, \["right-panel"\]/);
  assert.match(messageViewerSrc, /presentState\(FLOAT_KEY\)\.startsWith\("docked:"\)/);
  assert.doesNotMatch(messageViewerSrc, /openFloat\(/); // "open" 语义违背默认浮窗（降级层直达停靠）
  assert.match(messageViewerSrc, /present\(FLOAT_KEY, "float"\)/);
  // 关闭即忘：closed 监听清形态偏好，下次打开回落默认浮窗
  assert.match(messageViewerSrc, /piwe-float-present-change/);
  assert.match(messageViewerSrc, /clearDockPref\(FLOAT_KEY\)/);
  // 右栏停靠面：rightFileDock item + DockBody chrome="tab"（页签 ⇱/✕ 宿主承担）
  assert.match(messageViewerSrc, /useGate\(FLOAT_KEY, \{ dock: "right-panel" \}\)/);
  assert.match(messageViewerSrc, /chrome="tab"/);
  // ESC 关闭（window capture，仅开窗期间，不落入宿主全局快捷键）
  assert.match(messageViewerSrc, /e\.key !== "Escape"/);
  assert.match(messageViewerSrc, /addEventListener\("keydown", onKey, true\)/);
});

test("图片浮层：会话图片序列导航（gallery 透传 / 上下张 / 键盘 / 计数）", () => {
  // Host-computed sequence (the viewer never reads the transcript model itself)
  assert.match(messageViewerSrc, /export type GalleryItem = \{/);
  assert.match(messageViewerSrc, /messageIndex: number/);
  assert.match(messageViewerSrc, /export type GalleryPayload = \{ items: readonly GalleryItem\[\]; index: number \}/);
  assert.match(messageViewerSrc, /options\.gallery\.index >= 0 \? options\.gallery : undefined/);
  assert.match(messageViewerSrc, /const multi = gallery\.items\.length > 1/);
  // Stepping: move the single current image through the sequence, both faces share the nav overlay
  assert.match(messageViewerSrc, /function stepImage\(delta: -1 \| 1\)/);
  assert.match(messageViewerSrc, /gallery\.index \+ delta/);
  assert.match(messageViewerSrc, /function GalleryNav\(/);
  assert.match(messageViewerSrc, /<GalleryNav img=\{img\} \/>/);
  // Bounds: first/last image disables the matching arrow (no wrap-around)
  assert.match(messageViewerSrc, /gallery\.index <= 0/);
  assert.match(messageViewerSrc, /gallery\.index >= gallery\.items\.length - 1/);
  // Keyboard ←/→ while open, inputs/editable areas keep their keys
  assert.match(messageViewerSrc, /stepImage\(e\.key === "ArrowLeft" \? -1 : 1\)/);
  assert.match(messageViewerSrc, /useGalleryArrowKeys\(open && !!img\)/g);
  // Counter + message number
  assert.match(messageViewerSrc, /t\("消息 #\{n\}", \{ n: item\.messageIndex \+ 1 \}\)/);
  assert.match(indexSrc, /"消息 #\{n\}": "消息 #\{n\}"/);
  assert.match(indexSrc, /"消息 #\{n\}": "Message #\{n\}"/);
  // Locate-in-chat: the crosshair asks the host to scroll to this image's message, then closes.
  assert.match(messageViewerSrc, /const LOCATE_MESSAGE_EVENT = "aiti-editor:locate-message"/);
  assert.match(messageViewerSrc, /function locateCurrentImage/);
  assert.match(messageViewerSrc, /if \(!item\?\.entryId\) return;/);
  assert.match(messageViewerSrc, /window\.dispatchEvent\(new CustomEvent\(LOCATE_MESSAGE_EVENT, \{/);
  assert.match(messageViewerSrc, /detail: \{ entryId: item\.entryId, messageIndex: item\.messageIndex, src: item\.src, imageIndex: item\.imageIndex \}/);
  assert.match(messageViewerSrc, /aria-label=\{t\("定位到消息"\)\}/);
  assert.match(indexSrc, /"定位到消息": "定位到消息"/);
  assert.match(indexSrc, /"定位到消息": "Locate in chat"/);
});

test("图片浮层：@ 提及把当前图片作为附件加入聊天输入框", () => {
  // The shared viewer exposes an optional mention action on its toolbar (the file tab's
  // FileToolbar has its own @; the message/composer float had none).
  assert.match(imageViewerSrc, /onMention\?: \(\) => boolean \| void \| Promise<boolean \| void>/);
  assert.match(imageViewerSrc, /\{onMention \? tbtn\("@"/);
  // The float turns the previewed image (data URL or http URL) into a File and hands it
  // to the host composer through ctx.addImages; a missing composer reports back.
  assert.match(messageViewerSrc, /import \{ addImages, t, getTopicItems \} from "\.\/host-shim\.ts"/);
  assert.match(messageViewerSrc, /async function imageFileOf\(/);
  assert.match(messageViewerSrc, /const ok = addImages\(\[file\]\)/);
  assert.match(messageViewerSrc, /onMention=\{mention\}/);
  assert.match(messageViewerSrc, /没有可用的聊天输入框/);
  assert.match(indexSrc, /"图片加入聊天输入框（不发送）"/);
});

test("图片 ‹ › 同目录导航：扁平目录清单（不受项目级遍历截断影响）", () => {
  // Image stepping must list the containing directory only: the project-wide DFS caps at
  // MAX_SIBLINGS, so a deep image never enters the list (no arrows, or arrows that no-op).
  assert.match(editorAppSrc, /const flat = fileType === "image"/);
  assert.match(editorAppSrc, /const root = flat \? dirOfPath\(filePath\) : siblingsRootOf\(filePath\)/);
  assert.match(editorAppSrc, /maxDepth: 0/);
  assert.match(indexSrc, /maxDepth = Math\.max\(0, Math\.min\(24, Math\.floor\(body\.maxDepth\)\)\)/);
  assert.match(indexSrc, /depth > maxDepth/);
});

test("图片 ‹ › 导航：路径归一化匹配 + 清单缺失时从插入点步进（不死箭头）", () => {
  // The arrow buttons render whenever the list holds >1 image, so a step must never be a
  // silent no-op: the current file is matched by normalized path identity (separator form
  // drift: the host normalizes Windows paths to `/`, path.join on the server keeps `\`),
  // and a file missing from a truncated list steps from its path-order insertion point.
  assert.match(editorAppSrc, /function pathKey\(p: string\): string/);
  assert.match(editorAppSrc, /const pathKeyOf = pathKey\(filePath\)/);
  assert.match(editorAppSrc, /imgSiblings\.findIndex\(\(p\) => pathKey\(p\) === pathKeyOf\)/);
  assert.match(editorAppSrc, /if \(imgIndex < 0 && imgSiblings && imgSiblings\.length > 0\)/);
  // Insertion-point steps use the point itself: next = entry at it, prev = entry before it.
  assert.match(editorAppSrc, /const pos = stepIndex\(n, imgFound, imgIndex, delta\)/);
  // The position chip only claims a real position, never an insertion point.
  assert.match(editorAppSrc, /const navLabel = \(hasNav && imgFound >= 0\)/);
});

test("stepIndex：真实位置环绕 / 插入点步进不跳项 / 空清单", () => {
  // Found: plain wrap-around over the real position.
  assert.equal(stepIndex(4, 0, 0, 1), 1);
  assert.equal(stepIndex(4, 3, 3, 1), 0); // last → first
  assert.equal(stepIndex(4, 0, 0, -1), 3); // first → last
  assert.equal(stepIndex(2, 1, 1, -1), 0);
  // Not listed: next = the entry at the insertion point, prev = the one before it.
  assert.equal(stepIndex(4, -1, 0, 1), 0);
  assert.equal(stepIndex(4, -1, 0, -1), 3); // wrap for prev at the head
  assert.equal(stepIndex(4, -1, 2, 1), 2);
  assert.equal(stepIndex(4, -1, 2, -1), 1);
  assert.equal(stepIndex(4, -1, 4, 1), 0); // insertion past the tail wraps to first
  assert.equal(stepIndex(4, -1, 4, -1), 3);
  // Degenerate lists: nothing to step to.
  assert.equal(stepIndex(0, -1, 0, 1), -1);
  assert.equal(stepIndex(1, 0, 0, 1), 0); // single entry wraps onto itself
});

test("entry 挂 openImagePreview + dialogs 浮层注册 + index 静态声明（imageViewer 已退役）", () => {
  assert.match(entrySrc, /registerItems\?\.\("dialogs"/);
  assert.match(entrySrc, /id: "image-preview"/);
  assert.match(entrySrc, /openImagePreview \}\)/); // __aitiEditor Object.assign
  assert.match(indexSrc, /\{ id: "image-preview", label: "i18n:it\.image-preview\.label" \}/);
  // 旧 imageViewer 插槽接管已整体退役（宿主 image tab 机制删除）
  assert.doesNotMatch(entrySrc, /"imageViewer"/);
  assert.doesNotMatch(indexSrc, /imageViewer/);
});
