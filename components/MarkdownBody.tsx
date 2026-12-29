"use client";

import { createContext, memo, useContext, useEffect, useId, useMemo, useRef, useState, type JSX, type MouseEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import ReactMarkdown, { type Components, type Options } from "react-markdown";
import type { Element, Root } from "hast";
import { useLazyMarkdownPlugins } from "@/hooks/useLazyMarkdownPlugins";
import { resolveLocalFileHref, resolveLocalFileLink, shouldOpenLocalFileInApp, type FileLinkTarget } from "@/lib/file-links";
import { buildTicketUrl } from "@/lib/file-tickets";

import { blockPlainText } from "@/lib/markdown-block-text";
import { scanFences, type FenceScanEntry } from "@/lib/markdown-blocks.ts";
import { isAudioPath, isVideoPath } from "@/lib/file-types";

import { createMarkdownUrlTransform, escapeRawHtmlTags, isExternalMarkdownHref, jumpToMarkdownFragment, markdownDocumentRehypePlugins, markdownRehypePlugins, markdownRemarkPlugins, markdownTextLayoutRemarkPlugins, markdownUrlTransform, markdownUserRemarkPlugins, normalizeDisplayMath } from "@/lib/markdown";
import { useMathMarkdownPlugins } from "@/lib/use-math-plugins";
import { isPlantUmlLang } from "@/lib/plantuml.ts";
import { parseUnifiedPatch } from "@/lib/patch.ts";
import { useI18n } from "@/hooks/useI18n";
import { fileChipMenuItems } from "@/lib/context-menu-items";
import { useContextMenu, useContextMenuTrigger } from "./ContextMenu.tsx";
import { copyText } from "@/lib/clipboard";
import { ImagePreview } from "./ImagePreview.tsx";
import { MermaidBlock, CodeBlock, PreviewFrame } from "./MermaidBlock.tsx";
import { SvgBlock } from "./SvgBlock.tsx";
import { PlantUmlBlock } from "./PlantUmlBlock.tsx";
import { SplitPatchView } from "./MessageView.tsx";
import { useParagraphClickHandlers } from "./ExtSlots.tsx";

// Minimum interval between two full Markdown parses while streaming: text deltas within
// 200ms are not re-parsed (about 5 times/s).
const STREAM_PARSE_INTERVAL_MS = 200;

/** True when the fence really holds a unified patch, not prose tagged as diff. */
function isUnifiedPatch(text: string): boolean {
  return parseUnifiedPatch(text) !== null;
}

const MarkdownLinkContext = createContext(false);

interface MarkdownBodyProps {
  children: string;
  className?: string;
  isStreaming?: boolean;
  cwd?: string;
  onOpenFile?: (filePath: string, target?: FileLinkTarget) => void;
  /** Message role ("user" / "assistant" / undefined) — consumed by the paragraph-click recognizer (e.g. show actions only for user input) */
  messageRole?: string;
  /** Session/message the paragraph belongs to (optional passthrough; filled into ParagraphClickInfo when the extension needs it);
   *  local media outside the allowed roots authorize through the session id. */
  sessionId?: string;
  messageId?: string;
  /** A document reader's own links: relative paths and `#headings` stay in the reader. */
  onNavigateLink?: (href: string) => void;
  /** Text the user typed: every line ending is a line break and raw HTML shows as text, as in pi's TUI. */
  keepLineBreaks?: boolean;
  /** An extension's custom message: keepLineBreaks, plus each paragraph line's indent, as in pi's TUI. */
  keepTextLayout?: boolean;
}

/** Click candidates among semantic blocks (core only provides the render shell; which tags are clickable is declared via extension handler.tags) */
const CLICKABLE_TAGS = ["p", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6"] as const;
type ClickableTag = (typeof CLICKABLE_TAGS)[number];

/**
 * A diff fence drawn as a patch, in a code block's frame: its language and a
 * Copy button for the fence's text, which the columns cannot be selected as.
 */
function PatchFence({ lang, code }: { lang: string; code: string }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    copyText(code).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    }, () => {});
  };
  return (
    <PreviewFrame
      lang={lang}
      actions={(
        <button type="button" onClick={copy} className="markdown-code-action">
          {copied ? t("i18n.copied") : t("i18n.copy")}
        </button>
      )}
    >
      <SplitPatchView text={code} noToolHeader />
    </PreviewFrame>
  );
}

/**
 * A display formula with a Copy button for its LaTeX, as code fences have
 * (#1380). The button sits outside KaTeX's scroller, so it stays put while a
 * wide formula scrolls; it shows on hover where there is one (app/globals.css).
 */
function MathDisplay({ source, children }: { source: string; children: ReactNode }) {
  const { t } = useI18n();
  const [copied, setCopied] = useState(false);
  const copy = () => {
    copyText(source).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  };
  return (
    <div className="markdown-math-display" dir="ltr">
      {children}
      <button type="button" onClick={copy} className="markdown-code-action markdown-math-copy">
        {copied ? t("i18n.copied") : t("i18n.copy")}
      </button>
    </div>
  );
}

// Each block keeps the browser's first-strong rule (`dir="auto"`, or the CSS
// `unicode-bidi: plaintext` on prose): code, formulas and bare URLs stay LTR
// and, as isolates, never decide the surrounding text's direction.
function markdownDirectionPlugin() {
  return (tree: Root): void => {
    const visit = (parent: Root | Element): void => {
      for (const child of parent.children) {
        if (child.type !== "element") continue;
        const { tagName, properties } = child;
        if (tagName === "span" && Array.isArray(properties.className) && properties.className.includes("katex")) {
          properties.dir = "ltr";
          continue;
        }
        visit(child);
        if (properties.dir != null) continue;
        if (tagName === "ol" || tagName === "ul" || tagName === "blockquote" || tagName === "table") {
          properties.dir = "auto";
        } else if (isBareUrlLink(child)) {
          properties.dir = "ltr";
        }
      }
    };
    visit(tree);
  };
}

function isBareUrlLink({ tagName, children }: Element): boolean {
  if (tagName !== "a" || children.length !== 1) return false;
  const label = children[0];
  return label.type === "text" && /^(?:[a-z][a-z0-9+.-]*:\/\/|www\.)\S+$/i.test(label.value);
}

const markdownBidiRehypePlugins = [...(markdownRehypePlugins ?? []), markdownDirectionPlugin];
const markdownBidiDocumentRehypePlugins = [...(markdownDocumentRehypePlugins ?? []), markdownDirectionPlugin];

interface MarkdownBlockProps {
  markdown: string;
  remarkPlugins: typeof markdownRemarkPlugins;
  urlTransform: typeof markdownUrlTransform;
  rehypePlugins: typeof markdownRehypePlugins;
  components: Components;
}

/** One parse; skipped while its text and renderers stay the same. */
const MarkdownBlock = memo(function MarkdownBlock({ markdown, remarkPlugins, urlTransform, rehypePlugins, components }: MarkdownBlockProps) {
  const mathPlugins = useLazyMarkdownPlugins(rehypePlugins);
  return (
    <ReactMarkdown
      remarkPlugins={remarkPlugins}
      rehypePlugins={mathPlugins}
      urlTransform={urlTransform}
      components={components}
    >
      {markdown}
    </ReactMarkdown>
  );
});

/**
 * A fenced block: a diagram's block for mermaid, svg and plantuml, a patch view for a diff, else a
 * code block. `fenceStreaming`: the fence may still grow (no closing line yet, or a streaming block
 * that is not the fence alone).
 */
function renderFence(lang: string, code: string, isStreaming: boolean | undefined, fenceStreaming = isStreaming) {
  if (lang === "mermaid") return <MermaidBlock code={code} isStreaming={fenceStreaming} defaultPreview />;
  if (lang === "svg") return <SvgBlock code={code} isStreaming={fenceStreaming} />;
  if (isPlantUmlLang(lang)) return <PlantUmlBlock code={code} lang={lang} isStreaming={fenceStreaming} />;
  // A unified patch in a reply gets the view an applied edit gets, so an
  // answer can show a diff instead of describing it. A fence the patch
  // parser rejects (prose tagged as diff) stays a code block, and so does one
  // that may still grow, as a diagram keeps its source: a half-written patch
  // would jump between the two views.
  if ((lang === "diff" || lang === "patch") && !fenceStreaming && isUnifiedPatch(code)) {
    return <PatchFence lang={lang} code={code} />;
  }
  return <CodeBlock code={code} lang={lang} isStreaming={isStreaming} />;
}

/** The last scanned fence that starts at or before `line`: the fence the code at that line belongs to. */
function fenceAtLine(fences: readonly FenceScanEntry[], line: number | undefined): FenceScanEntry | undefined {
  if (line === undefined) return undefined;
  let found: FenceScanEntry | undefined;
  for (const fence of fences) {
    if (fence.startLine > line) break;
    found = fence;
  }
  return found;
}

export function MarkdownBody({ children, className, isStreaming, cwd, onOpenFile, onNavigateLink, keepLineBreaks, keepTextLayout, messageRole, sessionId, messageId }: MarkdownBodyProps) {
  const normalizedMarkdown = useMemo(() => {
    const normalized = normalizeDisplayMath(children);
    // User chat text can start with / embed raw HTML tags as paste artifacts
    // (e.g. aiti-devtools pick-element payloads like `<div> …` / `<button> …`).
    // rehype-raw would nest block/interactive elements inside the paragraph
    // (p > p / p > div) — invalid HTML that React flags as a hydration error.
    // Escape them so rehype-raw becomes a no-op; `&lt;` still renders as `<`.
    return messageRole === "user" ? escapeRawHtmlTags(normalized) : normalized;
  }, [children, messageRole]);
  // Throttled parsing while streaming: during streaming children grow every frame (rAF-coalesced
  // deltas); handing them straight to ReactMarkdown would re-parse the accumulated text every
  // frame (O(n²); long streams = main-thread spikes). Here the latest text is handed to
  // ReactMarkdown at most every 200ms (it caches parse results per children internally) —
  // intermediate frames skip parsing entirely and the tail text is caught up shortly after.
  // Non-streaming (history messages / stream finished) always parses the final text immediately.
  const [renderText, setRenderText] = useState(normalizedMarkdown);
  const lastParseTs = useRef(0);
  useEffect(() => {
    if (!isStreaming) {
      setRenderText(normalizedMarkdown);
      return;
    }
    const now = performance.now();
    if (now - lastParseTs.current >= STREAM_PARSE_INTERVAL_MS) {
      lastParseTs.current = now;
      setRenderText(normalizedMarkdown);
    } else {
      // Throttle window not yet elapsed: schedule one re-check to catch up with the latest text (also picks up parsing after deltas stop).
      const t = setTimeout(() => {
        lastParseTs.current = performance.now();
        setRenderText(normalizedMarkdown);
      }, STREAM_PARSE_INTERVAL_MS - (now - lastParseTs.current));
      return () => clearTimeout(t);
    }
  }, [normalizedMarkdown, isStreaming]);
  // The text the components below render (the throttled one), scanned for fence
  // state: a closed diagram fence previews while the reply streams (#2105).
  const fences = useMemo(() => (isStreaming ? scanFences(renderText) : []), [isStreaming, renderText]);
  // Thin extension point for paragraph clicks: when handlers are registered (extensions loaded) semantic blocks become clickable; without extensions paragraphs render as plain elements.
  const handlers = useParagraphClickHandlers();
  // Local file links carry a right-click menu (open / copy path / copy relative). One
  // menu per body: a link records itself on press, the builder reads it at open time.
  // Touch long press stays with the browser like the rest of the message body: on a
  // phone it selects the path text instead of popping the menu over the selection.
  const { t: translate } = useI18n();
  const fileMenu = useContextMenu();
  const fileMenuTarget = useRef<{ filePath: string; element: HTMLElement } | null>(null);
  const fileMenuTrigger = useContextMenuTrigger(fileMenu.open, () => {
    const target = fileMenuTarget.current;
    if (!target) return null;
    const items = fileChipMenuItems(target.filePath, translate, { cwd, onOpen: onOpenFile });
    if (items.length === 0) return null;
    return { items, opts: { ariaLabel: translate("ctx.aria.file"), surface: "file-chip", element: target.element } };
  }, { touchLongPress: false });
  // Math plugins loaded on demand (P1.2): katex/remark-math are not pulled in when the body has no math markers (saves ~300KB on first paint)
  // Upstream keepLineBreaks (typed line breaks in user messages): swap in the plugin list containing remarkKeepLineBreaks, math plugins are still appended on demand
  const { remark: activeRemarkPlugins, rehype: activeMathRehypePlugins } = useMathMarkdownPlugins(
    renderText,
    keepTextLayout ? markdownTextLayoutRemarkPlugins : keepLineBreaks ? markdownUserRemarkPlugins : markdownRemarkPlugins,
    onNavigateLink ? markdownDocumentRehypePlugins : markdownRehypePlugins,
  );
  // The direction pass runs after the lazily loaded math plugins (upstream's bidi list appends it
  // last): the katex spans it marks only exist once rehype-katex has run.
  const activeRehypePlugins = useMemo(
    () => [...(activeMathRehypePlugins ?? []), markdownDirectionPlugin],
    [activeMathRehypePlugins],
  );
  // data:image and desktop-app links are allowed in both branches (img src → preview/viewer); file: links only when an in-app file handler exists (an image's file: source is always kept: the img renderers read it through the file API, #2159)
  const urlTransform = useMemo(() => createMarkdownUrlTransform(Boolean(onOpenFile)), [onOpenFile]);
  const hasClickHandlers = handlers.length > 0;
  // Clickable tags = union of what extensions declare (handler.tags; defaults to p/li/tr when undeclared). Core hardcodes no business rules —
  // new cases like headings/quote blocks take effect as soon as an extension declares them, no core change needed.
  const clickTags = useMemo(() => {
    const set = new Set<string>();
    for (const h of handlers) for (const t of h.tags ?? ["p", "li", "tr"]) set.add(t);
    return set;
  }, [handlers]);
  // Stable renderer identities keep stateful blocks mounted across message hover updates.
  const components = useMemo<Components>(() => ({
    code({ className, children, node, ...props }) {
      const lang = className?.replace("language-", "").toLowerCase() ?? "";
      const raw = String(children);
      const isBlock = className?.includes("language-") || raw.includes("\n");
      if (isBlock) {
        // A fence whose closing line has arrived is finished even while the rest
        // of the reply streams: its diagram previews instead of waiting (#2105).
        const fence = fenceAtLine(fences, node?.position?.start?.line);
        const diagramStreaming = fence?.closed ? false : isStreaming;
        if (lang === "mermaid") {
          return (
            <MermaidBlock
              code={raw.replace(/\n$/, "")}
              isStreaming={diagramStreaming}
              defaultPreview
            />
          );
        }
        if (lang === "svg") {
          return <SvgBlock code={raw.replace(/\n$/, "")} isStreaming={diagramStreaming} />;
        }
        if (isPlantUmlLang(lang)) {
          return <PlantUmlBlock code={raw.replace(/\n$/, "")} lang={lang} isStreaming={diagramStreaming} />;
        }
        // A unified patch in a reply gets the view an applied edit gets (upstream #2173), adapted
        // to the fork's inline fence renderer: a fence that may still grow keeps its source.
        if ((lang === "diff" || lang === "patch") && !diagramStreaming && isUnifiedPatch(raw.replace(/\n$/, ""))) {
          return <PatchFence lang={lang} code={raw.replace(/\n$/, "")} />;
        }
        return <CodeBlock code={raw.replace(/\n$/, "")} lang={lang} isStreaming={isStreaming} messageRole={messageRole} cwd={cwd} sessionId={sessionId} messageId={messageId} />;      }
      return (
        <code
          className="markdown-inline-code"
          dir="ltr"
          {...props}
        >
          {children}
        </code>
      );
    },
    pre({ children }) {
      return <>{children}</>;
    },
    a({ href, children, ...props }) {
      // `node` is react-markdown metadata, not a DOM attribute.
      delete props.node;
      if (onNavigateLink && href && !isExternalMarkdownHref(href)) {
        // No href: a middle-click or "Open in new tab" would load the path on the app's own URL.
        const navigate = () => onNavigateLink(href);
        return (
          <MarkdownLinkContext.Provider value={true}>
            <a {...props} role="link" tabIndex={0} onClick={navigate} onKeyDown={(event) => { if (event.key === "Enter") navigate(); }}>
              {children}
            </a>
          </MarkdownLinkContext.Provider>
        );
      }
      if (href?.startsWith("#")) {
        // An in-page link: never a second tab of Pi Web.
        return (
          <MarkdownLinkContext.Provider value={true}>
            <a href={href} {...props} onClick={jumpToMarkdownFragment}>
              {children}
            </a>
          </MarkdownLinkContext.Provider>
        );
      }
      const fileLink = onOpenFile ? resolveLocalFileLink(href, cwd) : null;
      const openFile = onOpenFile;
      if (!fileLink || !openFile) {
        // `target="_blank"` suffices in a browser, but an embedding webview may navigate the
        // chat page away instead of opening a second one. Opening http(s) explicitly keeps the
        // conversation intact; modified clicks and every other scheme stay the browser's own.
        const openInNewWindow = (event: MouseEvent<HTMLAnchorElement>) => {
          if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          if (!href || !/^https?:/i.test(href)) return;
          event.preventDefault();
          window.open(href, "_blank", "noopener,noreferrer");
        };
        return (
          <MarkdownLinkContext.Provider value={true}>
            <a href={href} {...props} onClick={openInNewWindow} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          </MarkdownLinkContext.Provider>
        );
      }

      const handleClick = (event: MouseEvent<HTMLAnchorElement>) => {
        if (!shouldOpenLocalFileInApp(event)) return;
        const target = event.currentTarget.getAttribute("target");
        if (target && target !== "_self") return;
        event.preventDefault();
        openFile(fileLink.path, fileLink.target);
      };

      return (
        <MarkdownLinkContext.Provider value={true}>
          <a
            href={href}
            {...props}
            onClick={handleClick}
            data-ctx-surface="file-chip"
            data-file-path={fileLink.path}
            onContextMenu={(event) => { fileMenuTarget.current = { filePath: fileLink.path, element: event.currentTarget }; fileMenuTrigger.onContextMenu(event); }}
            onPointerDown={(event) => { fileMenuTarget.current = { filePath: fileLink.path, element: event.currentTarget }; fileMenuTrigger.onPointerDown(event); }}
            onPointerMove={fileMenuTrigger.onPointerMove}
            onPointerUp={fileMenuTrigger.onPointerUp}
            onPointerCancel={fileMenuTrigger.onPointerCancel}
          >
            {children}
          </a>
        </MarkdownLinkContext.Provider>
      );
    },
    img({ src, alt, ...props }) {
      delete props.node;
      // Audio/video inline playback (upstream #1280): `![take 2](out/take2.wav)` is how a model
      // shows a sound or clip it made, and an <img> cannot play it. The file API already streams
      // both kinds with range requests, so pick the element by the file's kind. Local paths go
      // through the ticket contract like every other file URL (fork rule: paths never enter URLs) —
      // a hook may not run inside this callback, so the local case delegates to <LocalMedia>.
      const mediaHref = typeof src === "string" ? src : undefined;
      const mediaFilePath = mediaHref ? resolveLocalFileHref(mediaHref, cwd) : null;
      const mediaPath = mediaFilePath ?? mediaHref?.split(/[?#]/, 1)[0] ?? "";
      if (isAudioPath(mediaPath) || isVideoPath(mediaPath)) {
        const label = alt?.trim() ? alt : undefined;
        if (mediaFilePath) {
          return <LocalMedia filePath={mediaFilePath} kind={isAudioPath(mediaPath) ? "audio" : "video"} alt={label} sessionId={sessionId} />;
        }
        if (isAudioPath(mediaPath)) return <audio controls preload="metadata" src={mediaHref} aria-label={label} />;
        return <video controls playsInline preload="metadata" src={mediaHref} aria-label={label} />;
      }
      // Image inside a link: the link's own navigation wins, no preview click layer added (upstream behavior).
      // react-markdown v10 instantiates `components` renderers as real component types (per-element
      // hook scope), so useContext here is legitimate at runtime — the hooks plugin just cannot
      // see through the object-literal shorthand naming. Targeted suppression, documented.
      // eslint-disable-next-line react-hooks/rules-of-hooks
      const insideLink = useContext(MarkdownLinkContext);
      const filePath = typeof src === "string" ? resolveLocalFileHref(src, cwd) : null;
      if (!filePath) {
        // Remote / data URL images: wrap in ImagePreview — click first goes to the file-editor extension's unified viewer,
        // falls back to the native lightbox when the extension is unavailable (upstream behavior). stopPropagation sits on the wrapper
        // layer, preventing the paragraph-click recognizer (quote popup) from firing at the same time.
        const previewable = typeof src === "string" && !insideLink;
        const image = (
          // eslint-disable-next-line @next/next/no-img-element
          <img src={src} alt={alt ?? ""} loading="lazy" {...props} />
        );
        if (!previewable) return image;
        return (
          <span onClick={(event) => event.stopPropagation()}>
            <ImagePreview src={src} alt={alt ?? ""} className="markdown-image">
              {image}
            </ImagePreview>
          </span>
        );
      }
      // Local images: the path never enters a URL; a short-lived ticket is exchanged for a GET address; click → right-side file panel (same as file links).
      // LocalImage spreads {...props} onto the img, so onClick/style pass through here.
      return (
        <LocalImage
          filePath={filePath}
          alt={alt ?? ""}
          sessionId={sessionId}
          {...props}
          onClick={onOpenFile ? (e) => { e.stopPropagation(); onOpenFile(filePath); } : undefined}
          style={{ ...props.style, ...(onOpenFile ? { cursor: "zoom-in" as const } : null) }}
        />
      );
    },
    ol({ node, start, style, ...props }) {
      // An outside marker wider than the list's start padding is clipped by
      // .markdown-body's overflow-x, so the padding follows the largest number.
      const items = node?.children.filter((child) => child.type === "element" && child.tagName === "li").length ?? 0;
      const digits = String(Math.abs((start ?? 1) + Math.max(items, 1) - 1)).length;
      return <ol start={start} style={{ ...style, ["--ol-marker-digits" as string]: Math.max(digits, 2) }} {...props} />;
    },
    // react-markdown invokes these lowercase render functions as components (createElement(components.p)),
    // so hook order stays stable; rules-of-hooks false-positives purely on the lowercase function name.
    // Candidate tags uniformly get a render shell: whether to wrap in ClickableParagraph is decided by
    // the clickTags extensions declare (core holds no business judgment).
    ...CLICKABLE_TAGS.reduce((acc, tag) => {
      acc[tag] = ({ children, ...props }) => {
        delete props.node;
        const enabled = hasClickHandlers && clickTags.has(tag) && messageRole !== "user";
        if (!enabled) {
          const Tag = tag as keyof JSX.IntrinsicElements;
          return <Tag {...props}>{children}</Tag>;
        }
        return <ClickableParagraph as={tag} messageRole={messageRole} cwd={cwd} sessionId={sessionId} messageId={messageId}>{children}</ClickableParagraph>;
      };
      return acc;
    }, {} as Record<string, (p: { children?: ReactNode; [k: string]: unknown }) => ReactNode>),
    div({ node, children, ...props }) {
      const source = (node as { properties?: { dataMathSource?: unknown } } | undefined)?.properties?.dataMathSource;
      if (typeof source === "string") return <MathDisplay source={source}>{children}</MathDisplay>;
      return <div {...(props as React.ComponentProps<"div">)}>{children}</div>;
    },
    table({ children, dir }) {
      // Put the direction on the frame so both the scroller and table follow it.
      return (
        <div className="markdown-table-frame" dir={dir}>
          <div className="markdown-table-wrap">
            <table>{children}</table>
          </div>
        </div>
      );
    },
  }), [cwd, isStreaming, fences, onOpenFile, onNavigateLink, messageRole, clickTags, messageId, sessionId, fileMenuTrigger, hasClickHandlers]);

  return (
    <div className={["markdown-body", "markdown-bidi", className].filter(Boolean).join(" ")}>
      <MemoizedMarkdown
        remarkPlugins={activeRemarkPlugins}
        rehypePlugins={activeRehypePlugins}
        urlTransform={urlTransform}
        components={components}
      >
        {renderText}
      </MemoizedMarkdown>
      {fileMenu.element}
    </div>
  );
}

// react-markdown v9's Markdown component re-runs parse+runSync on every render (no internal cache) —
// while streaming, MarkdownBody re-renders every frame (even when renderText is unchanged) and would
// fully re-parse each time. Wrap it in memo: skip parsing entirely when children (renderText) and the
// plugins/components references are stable.
const MemoizedMarkdown = memo(function MemoizedMarkdown({ children, ...props }: Options & { children: string }) {
  return <ReactMarkdown {...props}>{children}</ReactMarkdown>;
});

/**
 * Thin extension point for paragraph clicks (clickable p/li/tr + click event broadcast +
 * setInline mount point + hover hint). Recognition / popup rendering / actions / dismissal all
 * live on the extension side; core only provides: clickable paragraphs, handing the full context
 * to the handler, and in-paragraph inline mounting (in-flow; tr auto-portals to body).
 * Positioning and scroll-following belong to the extension.
 */
function LocalImage({ filePath, alt, sessionId, ...props }: { filePath: string; alt: string; sessionId?: string | null } & React.ImgHTMLAttributes<HTMLImageElement>) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    buildTicketUrl(filePath, "read", sessionId ? { sessionId } : {})
      .then((u) => { if (alive) setSrc(u); })
      .catch(() => { if (alive) setSrc(null); });
    return () => { alive = false; };
  }, [filePath, sessionId]);
  // eslint-disable-next-line @next/next/no-img-element
  return <img src={src ?? undefined} alt={alt} loading="lazy" {...props} />;
}

/** Local audio/video player (upstream #1280 × fork ticket contract): the media src is a
 *  short-lived ticket URL, same as LocalImage's — never a plaintext path. */
function LocalMedia({ filePath, kind, alt, sessionId }: { filePath: string; kind: "audio" | "video"; alt?: string; sessionId?: string | null }) {
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    buildTicketUrl(filePath, "read", sessionId ? { sessionId } : {})
      .then((u) => { if (alive) setSrc(u); })
      .catch(() => { if (alive) setSrc(null); });
    return () => { alive = false; };
  }, [filePath, sessionId]);
  return kind === "audio"
    ? <audio controls preload="metadata" src={src ?? undefined} aria-label={alt} />
    : <video controls playsInline preload="metadata" src={src ?? undefined} aria-label={alt} />;
}

/**
 * A click that lands on an interactive control inside a clickable block belongs to
 * that control (a code fence's copy button, a diagram action, a link, a task
 * checkbox…), not to the extension paragraph popover: opening the popover on top
 * would steal the interaction the control just performed.
 */
export function clickOwnedByControl(target: EventTarget | null): boolean {
  // nodeType check instead of `instanceof Element`: the helper is also exercised
  // from node tests where no global Element exists (jsdom elements still match).
  // Note: `Element` is the hast type imported above, so cast to the DOM interface by name.
  const node = target as Node | null;
  if (!node || node.nodeType !== 1) return false;
  return Boolean((node as HTMLElement).closest("a, button, input, select, textarea, label, summary, [role='button'], [contenteditable='true']"));
}

function ClickableParagraph({ children, as = "p", messageRole, cwd, sessionId, messageId }: { children: ReactNode; as?: ClickableTag; messageRole?: string; cwd?: string; sessionId?: string; messageId?: string }) {
  const handlers = useParagraphClickHandlers();
  const pid = useId(); // stable paragraph id: stays stable across renders while the React tree structure is unchanged (used by extensions for toggle/dedupe)
  const ref = useRef<HTMLElement>(null);
  // Inline expansion node injected into the paragraph by extensions via info.setInline (recognition result / action bar; null = not expanded).
  const [inlineNode, setInlineNode] = useState<ReactNode | null>(null);
  const [showTip, setShowTip] = useState(false);
  const tipRef = useRef<HTMLSpanElement>(null);
  // Tip text comes from the hint of the handler registered by the extension (core holds no quote-reply copy)
  const tipText = handlers.map((h) => h.hint).find(Boolean) ?? "";
  // Detect touch capability lazily (same approach as useIsMobile but local).
  const [coarse] = useState(() => typeof window !== "undefined" && window.matchMedia?.("(pointer: coarse)").matches);

  const handleClick = (event: MouseEvent<HTMLElement>) => {
    // Controls inside the block keep their own behaviour (copy buttons, links…).
    if (clickOwnedByControl(event.target)) return;
    // Nested clickable blocks (a list item inside a list item, a paragraph inside a loose
    // list item): the innermost block owns the click. Without this guard the event bubbles
    // up and the outer block's popover replaces the inner one.
    const host = (event.target as HTMLElement | null)?.closest?.("[data-clickable-paragraph]");
    if (host && host !== event.currentTarget) return;
    // Paragraph plain text (table row = cells joined with " | "); the clone excludes transient UI children (the tip).
    const el = ref.current;
    const text = as === "tr" && el
      ? Array.from(el.querySelectorAll("td, th")).map((c) => (c.textContent ?? "").trim()).join(" | ")
      : (() => {
        if (!el) return "";
        const clone = el.cloneNode(true) as HTMLElement;
        clone.querySelectorAll("[data-quote-tip]").forEach((n) => n.remove());
        return blockPlainText(clone);
      })();
    if (!text.trim()) return;
    const r = el?.getBoundingClientRect();
    const info = {
      text,
      cwd,
      messageRole,
      rect: r ? { top: r.top, left: r.left, bottom: r.bottom, width: r.width } : { top: 0, left: 0, bottom: 0, width: 0 },
      element: el ?? undefined,
      paragraphId: pid,
      sessionId,
      messageId,
      setInline: setInlineNode,
      close: () => setInlineNode(null),
    };
    for (const h of handlers) {
      try { h(info); } catch { /* a single failing handler doesn't affect other extensions */ }
    }
  };

  // Mouse-following tip (the visual contract for clickable paragraphs); not shown for coarse pointers (touch).
  const moveTip = (x: number, y: number) => {
    if (tipRef.current) { tipRef.current.style.left = `${x + 12}px`; tipRef.current.style.top = `${y + 14}px`; }
  };
  const showTooltip = (e: MouseEvent<HTMLElement>) => {
    if (coarse) return;
    setShowTip(true);
    requestAnimationFrame(() => moveTip(e.clientX, e.clientY));
  };

  const Tag = as as React.ElementType;
  const tip = showTip && !inlineNode && tipText && (
    <span
      ref={tipRef}
      data-quote-tip
      style={{
        position: "fixed", left: -9999, top: -9999,
        fontSize: 11, color: "var(--text-dim)", background: "var(--bg-panel)",
        border: "1px solid var(--border)", borderRadius: 4, padding: "2px 6px",
        pointerEvents: "none", zIndex: 50, whiteSpace: "nowrap",
      }}
    >
      {tipText}
    </span>
  );
  // For p/li the inline expansion renders after the paragraph (as a sibling, avoiding invalid <p><div> HTML / hydration errors);
  // rendering a div in-flow inside a tr would break the table structure → portal to body (positioning managed by the extension itself).
  const inline = as === "tr" && typeof document !== "undefined"
    ? createPortal(inlineNode, document.body)
    : inlineNode;
  // The tip is always portaled to body (position: fixed is out of flow anyway): inserting it as a DOM sibling
  // of p/li inside markdown-body/blockquote would break the original :last-child — `.markdown-body p:last-child
  // { margin-bottom: 0 }` stops matching, the paragraph's 8px bottom margin returns → content shifts 8px on hover (reproduced in testing).
  // Attached to body, the markdown DOM tree stays intact, the :last-child rule is unaffected, and the fixed positioning looks identical.
  const tipOut = tip && typeof document !== "undefined"
    ? createPortal(tip, document.body)
    : tip;

  return (
    <>
      <Tag
        ref={ref}
        data-clickable-paragraph=""
        onMouseEnter={showTooltip}
        onMouseMove={coarse ? undefined : (e: MouseEvent<HTMLElement>) => moveTip(e.clientX, e.clientY)}
        onMouseLeave={() => setShowTip(false)}
        onMouseDown={() => setShowTip(false)}
        onClick={handleClick}
        style={{ position: "relative", cursor: "pointer" }}
      >
        {children}
      </Tag>
      {tipOut}
      {inline}
    </>
  );
}
