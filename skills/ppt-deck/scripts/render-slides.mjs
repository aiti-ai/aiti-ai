/**
 * render-slides.mjs - render pptxtojson slide data into the deck's HTML contract.
 *
 * `@jvmr/pptx-to-html` misses several OOXML features (theme bgFillStyleLst,
 * custom geometry, preset `line`, gradient fills, master placeholder text styles,
 * clrMap overrides). pptxtojson already resolves all of those, so for slides it
 * can render we build the HTML from its output. Slides with elements it cannot
 * draw here (charts, SmartArt, videos/audio, math without a cached image) return
 * null and the caller falls back to the @jvmr renderer for that slide.
 */

const PT = (v) => `${Number(v || 0).toFixed(2)}pt`;

const SHAPE_TAGS = /<\/?[a-zA-Z][^>]*>/g;
function hasVisibleText(content) {
  const text = String(content || "").replace(SHAPE_TAGS, "").replace(/&nbsp;/g, " ").trim();
  return text.length > 0;
}

/** Split `#RGB`, `#RRGGBB`, `#RRGGBBAA` into hex + alpha (0-1). */
function splitColor(color) {
  const c = String(color || "").trim();
  const m = /^#([0-9a-f]{3}|[0-9a-f]{4}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(c);
  if (!m) return { hex: c || "#000000", alpha: 1 };
  let h = m[1];
  if (h.length === 3 || h.length === 4) h = h.split("").map((x) => x + x).join("");
  if (h.length === 8) {
    return { hex: "#" + h.slice(0, 6), alpha: parseInt(h.slice(6, 8), 16) / 255 };
  }
  return { hex: "#" + h, alpha: 1 };
}

function cssColor(color) {
  const { hex, alpha } = splitColor(color);
  if (alpha >= 1) return hex;
  return `${hex}${Math.round(alpha * 255).toString(16).padStart(2, "0")}`;
}

function gradientStops(colors, paint) {
  const list = Array.isArray(colors) ? colors.filter(Boolean) : [];
  const n = list.length;
  return list.map((c, i) => {
    const pos = c.pos || (n <= 1 ? "0%" : `${Math.round((i / (n - 1)) * 100)}%`);
    if (paint === "svg") {
      const { hex, alpha } = splitColor(c.color);
      return `<stop offset="${pos}" stop-color="${hex}" stop-opacity="${alpha.toFixed(3)}"/>`;
    }
    return `${cssColor(c.color)} ${pos}`;
  });
}

/** CSS background properties for a Fill object. */
export function fillToCss(fill, size) {
  if (!fill || typeof fill !== "object") return {};
  if (fill.type === "color") {
    if (!fill.value) return {};
    return { backgroundColor: cssColor(fill.value) };
  }
  if (fill.type === "gradient") {
    const v = fill.value || {};
    const stops = gradientStops(v.colors, "css").join(", ");
    if (!stops) return {};
    if ((v.path || "line") === "line") {
      const cssAngle = ((Number(v.rot) || 0) + 90) % 360;
      return { backgroundImage: `linear-gradient(${cssAngle}deg, ${stops})` };
    }
    // Radial / shape gradients: approximate as a centered circle covering the box.
    return { backgroundImage: `radial-gradient(circle farthest-corner at 50% 50%, ${stops})` };
  }
  if (fill.type === "image") {
    const v = fill.value || {};
    const src = v.base64 || v.blob || "";
    if (!src) return {};
    const out = {
      backgroundImage: `url("${src}")`,
      backgroundSize: "100% 100%",
      backgroundPosition: "center",
      backgroundRepeat: "no-repeat",
    };
    if (Number.isFinite(v.opacity) && v.opacity < 1) out.opacity = String(v.opacity);
    return out;
  }
  if (fill.type === "pattern") {
    const v = fill.value || {};
    const c = v.backgroundColor || v.foregroundColor;
    return c ? { backgroundColor: cssColor(c) } : {};
  }
  return {};
}

function cssProps(obj) {
  return Object.entries(obj)
    .filter(([, v]) => v !== undefined && v !== null && v !== "")
    .map(([k, v]) => `${k.replace(/[A-Z]/g, (m) => "-" + m.toLowerCase())}:${String(v).replace(/"/g, "&quot;")};`)
    .join("");
}

function geometryStyle(el) {
  const rot = Number(el.rotate) || 0;
  const sx = el.isFlipH ? -1 : 1;
  const sy = el.isFlipV ? -1 : 1;
  let transform = "";
  if (rot) transform += `rotate(${rot}deg) `;
  if (sx < 0 || sy < 0) transform += `scale(${sx},${sy}) `;
  return (
    `position:absolute;left:${PT(el.left)};top:${PT(el.top)};` +
    `width:${PT(el.width)};height:${PT(el.height)};` +
    (transform ? `transform:${transform.trim()};transform-origin:center;` : "")
  );
}

function shadowFilter(shadow) {
  if (!shadow) return "";
  const blur = Number(shadow.blur) || 0;
  return `filter:drop-shadow(${PT(shadow.h || 0)} ${PT(shadow.v || 0)} ${PT(blur)} ${cssColor(shadow.color || "#000000")});`;
}

let gradientId = 0;
function svgGradientFill(fill, vb) {
  const v = fill.value || {};
  const stops = gradientStops(v.colors, "svg").join("");
  if (!stops) return { def: "", attr: 'fill="none"' };
  const id = `pg${++gradientId}`;
  const box = vb || { x: 0, y: 0, width: 1, height: 1 };
  const w = Number(box.width) || 1;
  const h = Number(box.height) || 1;
  if ((v.path || "line") === "line") {
    const ang = ((Number(v.rot) || 0) * Math.PI) / 180;
    const dx = Math.cos(ang);
    const dy = Math.sin(ang);
    const cx = box.x + w / 2;
    const cy = box.y + h / 2;
    const len = 0.5 * (Math.abs(w * dx) + Math.abs(h * dy));
    const def =
      `<linearGradient id="${id}" gradientUnits="userSpaceOnUse" ` +
      `x1="${(cx - len * dx).toFixed(3)}" y1="${(cy - len * dy).toFixed(3)}" ` +
      `x2="${(cx + len * dx).toFixed(3)}" y2="${(cy + len * dy).toFixed(3)}">${stops}</linearGradient>`;
    return { def, attr: `fill="url(#${id})"` };
  }
  const def =
    `<radialGradient id="${id}" cx="50%" cy="50%" r="70%">${stops}</radialGradient>`;
  return { def, attr: `fill="url(#${id})"` };
}

function svgFillAttrs(el, vb) {
  const fill = el.fill;
  if (!fill || el.strokeOnly) return { def: "", attr: 'fill="none"' };
  if (fill.type === "color") {
    if (!fill.value) return { def: "", attr: 'fill="none"' };
    const { hex, alpha } = splitColor(fill.value);
    return { def: "", attr: `fill="${hex}" fill-opacity="${alpha.toFixed(3)}"` };
  }
  if (fill.type === "gradient") return svgGradientFill(fill, vb);
  if (fill.type === "image") return { def: "", attr: 'fill="none"' }; // image fills are rare; keep geometry visible via border only
  if (fill.type === "pattern") {
    const v = fill.value || {};
    const { hex, alpha } = splitColor(v.backgroundColor || v.foregroundColor || "#ffffff");
    return { def: "", attr: `fill="${hex}" fill-opacity="${alpha.toFixed(3)}"` };
  }
  return { def: "", attr: 'fill="none"' };
}

function strokeAttrs(el) {
  const width = Number(el.borderWidth);
  if (!Number.isFinite(width) || width <= 0) return { attr: "", style: "" };
  const { hex, alpha } = splitColor(el.borderColor || "#000000");
  const dash = String(el.borderStrokeDasharray || "0");
  let dashAttr = "";
  if (dash && dash !== "0" && /^[\d\s,.]+$/.test(dash)) {
    const parts = dash.split(/[,\s]+/).filter(Boolean).map((x) => Number(x));
    if (parts.some((x) => x > 0)) dashAttr = ` stroke-dasharray="${parts.map((x) => (x / 100).toFixed(2)).join(" ")}"`;
  }
  return {
    attr: `stroke="${hex}" stroke-opacity="${alpha.toFixed(3)}"${dashAttr} vector-effect="non-scaling-stroke"`,
    style: `stroke-width:${PT(width)};`,
  };
}

/** Render the shape background (SVG path) for a shape/text element. */
function renderShapeBackground(el) {
  const fillInfo = svgFillAttrs(el, el.pathViewBox || { x: 0, y: 0, width: el.width, height: el.height });
  const stroke = strokeAttrs(el);
  const defs = fillInfo.def ? `<defs>${fillInfo.def}</defs>` : "";
  if (el.path) {
    const vb = el.pathViewBox || { x: 0, y: 0, width: el.width, height: el.height };
    const d = String(el.path).replace(/"/g, "");
    const svgStyle = `position:absolute;left:0;top:0;width:100%;height:100%;overflow:visible;${stroke.style}`;
    return `<svg viewBox="${vb.x} ${vb.y} ${vb.width} ${vb.height}" preserveAspectRatio="none" style="${svgStyle}">${defs}<path d="${d}" ${fillInfo.attr} ${stroke.attr} stroke-linejoin="round"/></svg>`;
  }
  // Fallback to a plain box when no path is available.
  const fillCss = cssProps(fillToCss(el.fill));
  const border = Number(el.borderWidth) > 0 ? `border:${PT(el.borderWidth)} solid ${cssColor(el.borderColor || "#000000")};` : "";
  return `<div style="position:absolute;left:0;top:0;width:100%;height:100%;box-sizing:border-box;${fillCss}${border}"></div>`;
}

/**
 * dom-to-pptx ignores `background-clip: text`, leaving `color: transparent` text
 * invisible after export. Replace gradient-clipped text with a solid fallback
 * colour (first stop) so the text survives the round trip.
 */
function normalizeGradientText(content) {
  if (!content || !/background-clip\s*:\s*text/i.test(content)) return content || "";
  return content.replace(/style="([^"]*)"/g, (all, css) => {
    if (!/background-clip\s*:\s*text/i.test(css)) return all;
    let fallback = "#000000";
    const kept = [];
    for (const decl of css.split(";")) {
      if (!decl.trim()) continue;
      const idx = decl.indexOf(":");
      if (idx < 0) { kept.push(decl.trim()); continue; }
      const prop = decl.slice(0, idx).trim().toLowerCase();
      const val = decl.slice(idx + 1).trim();
      if (prop === "background" || prop === "background-image") {
        const hexes = val.match(/#[0-9a-fA-F]{3,8}/g);
        if (hexes && hexes.length) fallback = hexes[0];
        continue;
      }
      if (prop === "background-clip" || prop === "-webkit-background-clip") continue;
      if (prop === "color" && /transparent/i.test(val)) {
        kept.push(`color:${fallback}`);
        continue;
      }
      kept.push(`${prop}:${val}`);
    }
    return `style="${kept.join(";")}"`;
  });
}

function normalizeContent(content, el) {
  let out = normalizeGradientText(content);
  // Paragraphs with hanging indents (margin-left Npt; text-indent -Npt) can get a
  // zero-width box inside narrow shapes; dom-to-pptx then drops the text. When the
  // paragraph starts at 0 anyway (M + I <= 0), drop both margins in that case.
  const inset = el.textInset || {};
  const avail = (Number(el.width) || 0) - (Number(inset.l ?? 7.2) + Number(inset.r ?? 7.2));
  if (avail > 0) {
    out = out.replace(/<p\b([^>]*?)style="([^"]*)"([^>]*)>/g, (all, pre, style, post) => {
      const ml = /margin-left\s*:\s*(-?[\d.]+)pt/i.exec(style);
      const ti = /text-indent\s*:\s*(-?[\d.]+)pt/i.exec(style);
      if (!ml) return all;
      const M = parseFloat(ml[1]) || 0;
      const I = ti ? parseFloat(ti[1]) || 0 : 0;
      if (M + I <= 0.01 && M >= avail) {
        const next = style
          .replace(/margin-left\s*:\s*-?[\d.]+pt/i, "margin-left:0pt")
          .replace(/text-indent\s*:\s*-?[\d.]+pt/i, "text-indent:0pt");
        return `<p${pre}style="${next}"${post}>`;
      }
      return all;
    });
  }
  return out;
}

function renderTextLayer(el) {
  if (!hasVisibleText(el.content)) return "";
  const va = el.vAlign === "mid" ? "center" : el.vAlign === "down" ? "flex-end" : "flex-start";
  const inset = el.textInset || {};
  const padding = `${PT(inset.t ?? 3.6)} ${PT(inset.r ?? 7.2)} ${PT(inset.b ?? 3.6)} ${PT(inset.l ?? 7.2)}`;
  let extra = "";
  const dir = el.textDirection || (el.isVertical ? "eaVert" : "");
  if (dir && dir !== "horz") {
    if (dir === "vert270") extra += "writing-mode:vertical-rl;transform:rotate(180deg);";
    else if (dir === "vert" || dir === "eaVert" || dir === "wordArtVert" || dir === "wordArtVertRtl" || dir === "mongolianVert") {
      extra += "writing-mode:vertical-rl;";
    }
  }
  if (el.wrap === false) extra += "white-space:nowrap;";
  const scale = el.autoFit?.type === "text" ? (Number(el.autoFit.fontScale) || 100) / 100 : 1;
  if (scale !== 1) extra += `zoom:${scale.toFixed(3)};`;
  return (
    `<div class="ppt-text" style="position:absolute;left:0;top:0;width:100%;height:100%;` +
    `padding:${padding};box-sizing:border-box;display:flex;flex-direction:column;justify-content:${va};${extra}">` +
    `${normalizeContent(el.content, el)}</div>`
  );
}

const SIMPLE_SHAPES = new Set(["rect", "roundRect", "ellipse"]);

/** Simple preset shapes stay native CSS boxes so dom-to-pptx makes editable shapes (not rasters). */
function renderSimpleShape(el) {
  const fillCss = cssProps(fillToCss(el.fill));
  let st = "position:absolute;left:0;top:0;width:100%;height:100%;box-sizing:border-box;" + fillCss;
  if (el.shapType === "ellipse") {
    st += "border-radius:50%;";
  } else if (el.shapType === "roundRect") {
    const r = Math.min(Number(el.width) || 0, Number(el.height) || 0) * 0.1667;
    st += `border-radius:${PT(r)};`;
  }
  if (Number(el.borderWidth) > 0) {
    const kind = el.borderType === "dashed" ? "dashed" : el.borderType === "dotted" ? "dotted" : "solid";
    st += `border:${PT(el.borderWidth)} ${kind} ${cssColor(el.borderColor || "#000000")};`;
  }
  return `<div style="${st}"></div>`;
}

function renderShapeElement(el) {
  const hasFill = Boolean(el.fill) || Number(el.borderWidth) > 0 || Boolean(el.path);
  let bg = "";
  if (hasFill) {
    if (el.type === "shape" && SIMPLE_SHAPES.has(el.shapType)) bg = renderSimpleShape(el);
    else bg = renderShapeBackground(el);
  }
  const text = renderTextLayer(el);
  if (!bg && !text) return "";
  const shadow = shadowFilter(el.shadow);
  return `<div class="ppt-el" style="${geometryStyle(el)}${shadow}">${bg}${text}</div>`;
}

function renderImageElement(el) {
  const base64 = el.base64 || el.picBase64 || "";
  if (!base64) return "";
  const rot = Number(el.rotate) || 0;
  const sx = el.isFlipH ? -1 : 1;
  const sy = el.isFlipV ? -1 : 1;
  let transform = "";
  if (rot) transform += `rotate(${rot}deg) `;
  if (sx < 0 || sy < 0) transform += `scale(${sx},${sy}) `;
  const wrapStyle =
    `position:absolute;left:${PT(el.left)};top:${PT(el.top)};width:${PT(el.width)};height:${PT(el.height)};` +
    `overflow:hidden;` +
    (transform ? `transform:${transform.trim()};transform-origin:center;` : "") +
    (Number(el.opacity) < 1 ? `opacity:${el.opacity};` : "") +
    (el.geom === "ellipse" ? "border-radius:50%;" : "") +
    (Number(el.borderWidth) > 0
      ? `border:${PT(el.borderWidth)} solid ${cssColor(el.borderColor || "#000000")};box-sizing:border-box;`
      : "");
  const r = el.rect || {};
  const l = Number(r.l) || 0;
  const t = Number(r.t) || 0;
  const rr = Number(r.r) || 0;
  const b = Number(r.b) || 0;
  const vw = 100 - l - rr || 100;
  const vh = 100 - t - b || 100;
  const imgStyle =
    (l || rr || t || b
      ? `position:absolute;left:${(-100 * l / vw).toFixed(3)}%;top:${(-100 * t / vh).toFixed(3)}%;` +
        `width:${(10000 / vw).toFixed(3)}%;height:${(10000 / vh).toFixed(3)}%;max-width:none;`
      : "position:absolute;left:0;top:0;width:100%;height:100%;") +
    "display:block;object-fit:fill;";
  return `<div class="ppt-img" style="${wrapStyle}"><img src="${base64}" style="${imgStyle}" alt=""></div>`;
}

function renderTableElement(el) {
  const rows = Array.isArray(el.data) ? el.data : [];
  if (!rows.length) return "";
  const totalW = Number(el.width) || 1;
  const colWidths = Array.isArray(el.colWidths) && el.colWidths.length ? el.colWidths : null;
  const defaultPad = { l: 7.2, t: 3.6, r: 7.2, b: 3.6 };
  const borderCss = (b) => {
    if (!b || !(Number(b.borderWidth) > 0)) return "";
    const kind = b.borderType === "dashed" ? "dashed" : b.borderType === "dotted" ? "dotted" : "solid";
    return `${PT(b.borderWidth)} ${kind} ${cssColor(b.borderColor || "#000000")}`;
  };
  let html = `<div class="ppt-el" style="${geometryStyle(el)}"><table style="position:absolute;left:0;top:0;width:100%;height:100%;border-collapse:collapse;table-layout:fixed;box-sizing:border-box;font-size:12pt;color:#000;">`;
  if (colWidths && colWidths.length) {
    html += `<colgroup>${colWidths.map((w) => `<col style="width:${((Number(w) / totalW) * 100).toFixed(3)}%">`).join("")}</colgroup>`;
  }
  const rowHeights = Array.isArray(el.rowHeights) ? el.rowHeights : [];
  rows.forEach((row, ri) => {
    const rh = Number(rowHeights[ri]) || (Number(el.height) || 0) / rows.length;
    html += `<tr style="height:${PT(rh)}">`;
    for (const cell of row) {
      if (!cell || cell.hMerge || cell.vMerge) continue;
      const attrs = [];
      if (Number(cell.colSpan) > 1) attrs.push(`colspan="${cell.colSpan}"`);
      if (Number(cell.rowSpan) > 1) attrs.push(`rowspan="${cell.rowSpan}"`);
      const m = cell.margins || defaultPad;
      let st = "box-sizing:border-box;overflow:hidden;";
      st += `vertical-align:${cell.vAlign === "mid" ? "middle" : cell.vAlign === "down" ? "bottom" : "top"};`;
      st += `padding:${PT(m.t ?? defaultPad.t)} ${PT(m.r ?? defaultPad.r)} ${PT(m.b ?? defaultPad.b)} ${PT(m.l ?? defaultPad.l)};`;
      if (cell.fillColor) st += `background-color:${cssColor(cell.fillColor)};`;
      if (cell.fontColor) st += `color:${cssColor(cell.fontColor)};`;
      if (cell.fontBold) st += "font-weight:bold;";
      for (const side of ["top", "right", "bottom", "left"]) {
        const b = (cell.borders && cell.borders[side]) || (el.borders && el.borders[side]);
        if (b && Number(b.borderWidth) > 0) st += `border-${side}:${borderCss(b)};`;
      }
      html += `<td${attrs.length ? " " + attrs.join(" ") : ""} style="${st}">${cell.text || ""}</td>`;
    }
    html += "</tr>";
  });
  html += "</table></div>";
  return html;
}

function renderGroupElement(el) {
  const kids = [...(el.elements || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const inner = kids.map((k) => renderElement(k)).join("");
  if (!inner) return "";
  return `<div class="ppt-group" style="${geometryStyle(el)}">${inner}</div>`;
}

function renderElement(el) {
  if (!el || !el.type) return "";
  switch (el.type) {
    case "text":
    case "shape":
      return renderShapeElement(el);
    case "image":
      return renderImageElement(el);
    case "math":
      return el.picBase64 ? renderImageElement({ ...el, base64: el.picBase64, rect: null }) : "";
    case "group":
      return renderGroupElement(el);
    case "table":
      return renderTableElement(el);
    default:
      return "";
  }
}


/** Collect the displayed box (px) of every embedded image so oversized bitmaps can be downscaled. */
export function collectImageBoxes(pptxJson) {
  const map = new Map();
  const PT2PX = 96 / 72;
  const track = (url, w, h, crop) => {
    if (typeof url !== "string" || !url.startsWith("data:image")) return;
    let bw = (Number(w) || 0) * PT2PX;
    let bh = (Number(h) || 0) * PT2PX;
    if (bw <= 0 || bh <= 0) return;
    // A cropped picture draws the full source at a larger box; downscale against
    // that full box so the visible crop stays sharp.
    if (crop) {
      const l = Number(crop.l) || 0, r = Number(crop.r) || 0, t = Number(crop.t) || 0, b = Number(crop.b) || 0;
      const fx = 1 - (l + r) / 100;
      const fy = 1 - (t + b) / 100;
      if (fx > 0.01) bw = bw / fx;
      if (fy > 0.01) bh = bh / fy;
    }
    const cur = map.get(url);
    if (!cur || bw * bh > cur.w * cur.h) map.set(url, { w: bw, h: bh });
  };
  const visit = (el) => {
    if (!el) return;
    if (el.type === "image") track(el.base64, el.width, el.height, el.rect);
    if (el.type === "math" && el.picBase64) track(el.picBase64, el.width, el.height);
    if (el.fill?.type === "image" && el.fill.value?.base64) track(el.fill.value.base64, el.width, el.height);
    if (el.type === "group") for (const k of el.elements || []) visit(k);
  };
  const size = pptxJson?.size || { width: 720, height: 540 };
  for (const s of pptxJson?.slides || []) {
    if (s.fill?.type === "image" && s.fill.value?.base64) track(s.fill.value.base64, size.width, size.height);
    for (const el of [...(s.layoutElements || []), ...(s.elements || [])]) visit(el);
  }
  return map;
}

const UNSUPPORTED_TYPES = new Set(["chart", "diagram", "math", "video", "audio", "unknown"]);

function walkCheck(elements, bad) {
  for (const el of elements || []) {
    if (!el) continue;
    if (UNSUPPORTED_TYPES.has(el.type)) return true;
    if (el.type === "group" && walkCheck(el.elements, bad)) return true;
  }
  return false;
}

/** True when this slide can be rendered faithfully by this module. */
export function slideSupported(slide) {
  if (!slide) return false;
  if (walkCheck(slide.elements) || walkCheck(slide.layoutElements)) return false;
  return true;
}

/** Render one slide to the deck's `.slide` HTML contract. Returns null if unsupported. */
export function renderSlide(slide, size) {
  if (!slideSupported(slide)) return null;
  const width = Number(size?.width) || 720;
  const height = Number(size?.height) || 540;
  const bg = cssProps(fillToCss(slide.fill, { width, height }));
  const paint = [...(slide.layoutElements || []), ...(slide.elements || [])]
    .filter(Boolean)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const inner = paint.map((el) => renderElement(el)).join("");
  return (
    `<div class="slide" style="position:relative;width:${PT(width)};height:${PT(height)};` +
    `overflow:hidden;background-color:#fff;${bg}">${inner}</div>`
  );
}

/** Render every supported slide; unsupported entries are null. */
export function renderDeck(pptxJson) {
  if (!pptxJson || !Array.isArray(pptxJson.slides)) return null;
  const size = pptxJson.size || { width: 720, height: 540 };
  return pptxJson.slides.map((s) => renderSlide(s, size));
}
