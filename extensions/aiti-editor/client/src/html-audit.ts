/**
 * aiti-editor · static audit for the HTML preview trust decision.
 *
 * The preview has two layers: an opaque-origin sandbox (the hard boundary) and a
 * user-facing trust switch that lifts the sandbox. Lifting it must not be one
 * careless click on a document that can act on its own, so the pane asks this
 * module first: a document with no executable script and no risky construct is
 * trusted automatically (no dialog, media loads), everything else keeps the
 * confirm flow.
 *
 * Parsing uses the browser's own DOMParser (the same parser as rendering, but an
 * inert document that loads no subresources) and the resulting tree is walked.
 * The audit is deliberately conservative: anything it cannot prove harmless is a
 * risk, and a missing parser is a risk too — never "safe by default".
 *
 * Zero window/ctx imports beyond the shared script stripper → `node --test` can
 * drive it with jsdom's DOMParser.
 */
import { stripUserScripts } from "../../preview/strip-scripts.ts";

export interface HtmlAuditOptions {
  /**
   * Absolute preview namespace base (`…/preview/<ticket>/`). Relative references
   * resolve inside it; absolute http(s) URLs outside it are external fetches.
   */
  base?: string;
  /** HTML parser override (tests pass jsdom's DOMParser). Defaults to the browser one. */
  parse?: (html: string) => Document | null;
}

export interface HtmlAuditResult {
  /** No script and no risk: safe to trust without a dialog. */
  safe: boolean;
  /** Executable script surface found (script element, on* handler, javascript: URL). */
  scripted: boolean;
  /** Stable risk ids (shown in the trust tooltip). */
  risks: string[];
  /** External URL references (short `<tag> attr=url` entries), for the tooltip. */
  external: string[];
}

/** Elements that can pull in another document or navigate on their own. */
const BLOCKED_TAGS: Record<string, string> = {
  iframe: "frame", frame: "frame", frameset: "frame", object: "frame",
  embed: "frame", applet: "frame", portal: "frame",
  base: "base", form: "form",
};

/** Elements whose URL attributes trigger a fetch (a link click is user-initiated and not listed). */
const MEDIA_ATTRS: Record<string, string[]> = {
  img: ["src", "srcset"], source: ["src", "srcset"], video: ["src", "poster"],
  audio: ["src"], track: ["src"], input: ["src"], link: ["href"],
  body: ["background"], table: ["background"], td: ["background"], th: ["background"],
  image: ["href"], use: ["href"], feimage: ["href"], script: ["src"],
  iframe: ["src"], embed: ["src"], object: ["data"],
};

/** http-equiv values that are metadata only (anything else may navigate, set cookies or report out). */
const META_HTTP_EQUIV_OK = new Set(["charset", "content-type", "x-ua-compatible", "default-style"]);

export type RefClass = "local" | "external" | "app";

/** Classify one URL reference against the preview namespace. */
export function classifyRef(raw: string, base = ""): RefClass {
  const v = String(raw == null ? "" : raw).trim();
  if (!v || v.charAt(0) === "#" || v.charAt(0) === "?") return "local";
  if (/^(?:data|blob|about):/i.test(v)) return "local";
  if (v.startsWith("//")) return "external";
  const scheme = /^([a-zA-Z][a-zA-Z0-9+.-]*):/.exec(v);
  if (scheme) {
    const s = scheme[1].toLowerCase();
    if (s === "http" || s === "https") {
      if (base && v.toLowerCase().startsWith(base.toLowerCase())) return "local";
      return "external";
    }
    return "external"; // file:, ftp:, ws:, … are not part of the preview namespace
  }
  if (v.charAt(0) === "/") {
    const b = String(base || "");
    if (b) {
      try { if (new URL(v, b).href.toLowerCase().startsWith(b.toLowerCase())) return "local"; } catch { /* fall through */ }
    }
    // Root-absolute app paths are kept pointing at pi-web by the preview rewriters.
    return /^\/(?:api|_next)(?:\/|$)/.test(v) ? "app" : "local";
  }
  return "local"; // relative reference → preview namespace
}

/** URL scheme of an attribute value (browsers strip tab/newline before parsing). */
function urlSchemeOf(value: string): string {
  const v = String(value == null ? "" : value).replace(/^[\u0000-\u0020]+/, "").replace(/[\t\n\r]/g, "").toLowerCase();
  const m = /^([a-z][a-z0-9+.-]*):/.exec(v);
  return m ? m[1] : "";
}

function parseHtml(html: string, parse?: (html: string) => Document | null): Document | null {
  if (parse) return parse(html);
  if (typeof DOMParser === "undefined") return null;
  try { return new DOMParser().parseFromString(html, "text/html"); } catch { return null; }
}

/** Walk every element, descending into <template> content (its children live off the main tree). */
function walkElements(root: Node, fn: (el: Element) => void): void {
  const kids = root.childNodes;
  for (let i = 0; i < kids.length; i++) {
    const c = kids[i];
    if (c.nodeType !== 1) continue;
    const el = c as Element;
    fn(el);
    const tpl = el as Element & { content?: DocumentFragment };
    if (el.localName.toLowerCase() === "template" && tpl.content) walkElements(tpl.content, fn);
    walkElements(el, fn);
  }
}

/** Split a srcset into candidate URLs (a data: URL's comma is mis-split, which can only over-report). */
function srcsetUrls(value: string): string[] {
  return String(value || "").split(",").map((part) => part.trim().split(/\s+/)[0]).filter(Boolean);
}

/** CSS fragment audit: external url()/@import, expression() and similar legacy script vectors. */
function auditCss(css: string, addRisk: (r: string) => void, noteRef: (url: string) => void): void {
  const s = String(css == null ? "" : css).replace(/\/\*[\s\S]*?\*\//g, "");
  if (/expression\s*\(/i.test(s) || /-moz-binding/i.test(s) || /(?:^|[;{\s])behavior\s*:/i.test(s)) addRisk("css-expression");
  s.replace(/@import\s+([^;{}]+)/gi, (_m, body: string) => {
    const m = /url\(\s*(['"]?)([^'")]+)\1\s*\)/i.exec(body) || /(['"])([^'"]+)\1/.exec(body);
    if (m) noteRef(m[2]);
    return _m;
  });
  s.replace(/url\(\s*(['"]?)([^'")]*)\1\s*\)/gi, (_m, _q, u: string) => { noteRef(u); return _m; });
}

/**
 * Audit one HTML document. Never loads anything; only inspects the parsed tree.
 */
export function auditHtml(html: string, opts: HtmlAuditOptions = {}): HtmlAuditResult {
  const src = String(html == null ? "" : html);
  const base = String(opts.base || "");
  const risks: string[] = [];
  const external: string[] = [];
  let scripted = false;

  const addRisk = (r: string) => { if (!risks.includes(r)) risks.push(r); };
  const noteRef = (tag: string, attr: string, raw: string) => {
    const v = String(raw == null ? "" : raw).trim();
    if (!v) return;
    const cls = classifyRef(v, base);
    if (cls === "local") return;
    if (cls === "app") addRisk("app-path");
    addRisk("external");
    const entry = "<" + tag + "> " + attr + "=" + v.slice(0, 160);
    if (external.length < 12 && !external.includes(entry)) external.push(entry);
  };

  const doc = parseHtml(src, opts.parse);
  if (!doc) {
    addRisk("no-parser");
    return { safe: false, scripted: true, risks, external };
  }

  walkElements(doc, (el) => {
    const tag = String(el.localName || "").toLowerCase();
    if (tag === "script") { scripted = true; addRisk("script"); }
    const blocked = BLOCKED_TAGS[tag];
    if (blocked) addRisk(blocked);

    const mediaAttrs = MEDIA_ATTRS[tag] || [];
    let httpEquiv = "";
    for (let i = 0; i < el.attributes.length; i++) {
      const attr = el.attributes[i];
      const name = String(attr.name || "").toLowerCase();
      const value = String(attr.value == null ? "" : attr.value);
      if (/^on/.test(name)) { scripted = true; addRisk("event-handler"); }
      const scheme = urlSchemeOf(value);
      if (scheme === "javascript" || scheme === "vbscript") { scripted = true; addRisk("js-url"); }
      if (name === "style") auditCss(value, addRisk, (u) => noteRef("style", "url()", u));
      if (name === "ping" && value.trim()) addRisk("ping");
      if (name === "target" && /^_(?:top|parent)$/i.test(value.trim())) addRisk("target-top");
      if (tag === "meta" && name === "http-equiv") httpEquiv = value.trim().toLowerCase();
      const local = String(attr.localName || name).toLowerCase();
      if (mediaAttrs.includes(local)) {
        if (local === "srcset") for (const u of srcsetUrls(value)) noteRef(tag, local, u);
        else noteRef(tag, local, value);
      }
    }
    if (tag === "meta") {
      if (httpEquiv === "refresh") addRisk("meta-refresh");
      else if (httpEquiv && !META_HTTP_EQUIV_OK.has(httpEquiv)) addRisk("meta-http-equiv");
    }
    if (tag === "style") auditCss(el.textContent || "", addRisk, (u) => noteRef("style", "url()", u));
  });

  // Belt and braces: the regex stripper is the same judgement used when scripts are
  // toggled off, so anything it would strip keeps the confirm flow too.
  let commentFree = "";
  {
    const s = src;
    let i = 0;
    while (i < s.length) {
      const lt = s.indexOf("<!--", i);
      if (lt < 0) { commentFree += s.slice(i); break; }
      commentFree += s.slice(i, lt);
      const end = s.indexOf("-->", lt + 4);
      if (end < 0) break;
      i = end + 3;
    }
  }
  if (stripUserScripts(commentFree).removed > 0) { scripted = true; addRisk("script"); }

  return { safe: !scripted && risks.length === 0, scripted, risks, external };
}
