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

/** CSS background properties for a Fill object. `urlResolver` can rewrite image fills to CSS vars. */
export function fillToCss(fill, size, urlResolver = null) {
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
    const resolved = urlResolver ? urlResolver(v) : null;
    const src = resolved || (v.base64 || v.blob ? `url("${v.base64 || v.blob}")` : "");
    if (!src) return {};
    const out = {
      backgroundImage: src,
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
function renderShapeBackground(el, ctx) {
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
  const fillCss = cssProps(fillToCss(el.fill, null, ctx?.fillUrl || null));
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
  let content = normalizeContent(el.content, el);
  if (scale !== 1) {
    // CSS zoom does not change computed font-size, which is what dom-to-pptx reads;
    // apply normAutofit fontScale to the inline font sizes instead.
    content = content.replace(/font-size:\s*([\d.]+)pt/gi, (_m, v) => `font-size:${(Number(v) * scale).toFixed(2)}pt`);
  }
  return (
    `<div class="ppt-text" style="position:absolute;left:0;top:0;width:100%;height:100%;` +
    `padding:${padding};box-sizing:border-box;display:flex;flex-direction:column;justify-content:${va};${extra}">` +
    `${content}</div>`
  );
}

const SIMPLE_SHAPES = new Set(["rect", "roundRect", "ellipse"]);

/** Simple preset shapes stay native CSS boxes so dom-to-pptx makes editable shapes (not rasters). */
function renderSimpleShape(el, ctx) {
  const fillCss = cssProps(fillToCss(el.fill, null, ctx?.fillUrl || null));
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

function renderShapeElement(el, ctx) {
  const hasFill = Boolean(el.fill) || Number(el.borderWidth) > 0 || Boolean(el.path);
  let bg = "";
  if (hasFill) {
    if (el.type === "shape" && SIMPLE_SHAPES.has(el.shapType)) bg = renderSimpleShape(el, ctx);
    else bg = renderShapeBackground(el, ctx);
  }
  const text = renderTextLayer(el);
  if (!bg && !text) return "";
  const shadow = shadowFilter(el.shadow);
  return `<div class="ppt-el" style="${geometryStyle(el)}${shadow}">${bg}${text}</div>`;
}

function renderImageElement(el, ctx) {
  const resolved = ctx?.resolveImage ? ctx.resolveImage(el) : null;
  const base64 = el.base64 || el.picBase64 || "";
  const cssUrl = resolved?.cssUrl || (base64 ? `url('${base64}')` : "");
  const imgUrl = resolved?.dataUrl || base64;
  if (!cssUrl && !imgUrl) return "";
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
  const cropped = Boolean(l || rr || t || b);
  if (cropped) {
    if (!imgUrl) return "";
    const imgStyle =
      `position:absolute;left:${(-100 * l / vw).toFixed(3)}%;top:${(-100 * t / vh).toFixed(3)}%;` +
      `width:${(10000 / vw).toFixed(3)}%;height:${(10000 / vh).toFixed(3)}%;max-width:none;` +
      "display:block;object-fit:fill;";
    return `<div class="ppt-img" style="${wrapStyle}"><img src="${imgUrl}" style="${imgStyle}" alt=""></div>`;
  }
  // Full-box images become background-image divs so the image can live in a CSS
  // custom property (var(--ppt-img-N)) instead of an inline data URL.
  const bgStyle =
    "position:absolute;left:0;top:0;width:100%;height:100%;display:block;object-fit:fill;;" +
    `background-image:${cssUrl};background-repeat:no-repeat;background-size:100% 100%;`;
  return `<div class="ppt-img" style="${wrapStyle}"><div style="${bgStyle}"></div></div>`;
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


// ---------------------------------------------------------------------------
// Charts (barChart / lineChart / scatterChart) - compact SVG renderer
// ---------------------------------------------------------------------------
const CHART_PALETTE = ["#4472C4", "#ED7D31", "#A5A5A5", "#FFC000", "#5B9BD5", "#70AD47"];
const SUPPORTED_CHARTS = new Set(["barChart", "lineChart", "scatterChart"]);

function escXml(v) {
  return String(v ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function fmtTick(v) {
  if (!Number.isFinite(v)) return "";
  const abs = Math.abs(v);
  if (abs >= 1000) return Math.round(v).toLocaleString("en-US");
  if (Number.isInteger(v)) return String(v);
  if (abs >= 1) return String(Math.round(v * 100) / 100);
  return String(Math.round(v * 1000) / 1000);
}

function niceNum(range, round) {
  const exponent = Math.floor(Math.log10(range || 1e-9));
  const fraction = range / Math.pow(10, exponent);
  let nice;
  if (round) nice = fraction < 1.5 ? 1 : fraction < 3 ? 2 : fraction < 7 ? 5 : 10;
  else nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return nice * Math.pow(10, exponent);
}

function chartTicks(min, max, count = 5) {
  const span = max - min;
  if (!(span > 0)) return [min, max];
  const step = niceNum(span / count, true);
  const ticks = [];
  const start = Math.ceil(min / step - 1e-9) * step;
  for (let v = start; v <= max + step * 0.001; v += step) {
    ticks.push(Number(v.toPrecision(12)));
  }
  return ticks;
}

function chartSeries(el, ctx) {
  const data = Array.isArray(el.data) ? el.data : [];
  const theme = Array.isArray(ctx?.theme) ? ctx.theme : null;
  return data.map((s, i) => {
    const color =
      (Array.isArray(el.colors) && el.colors[i]) ||
      (theme && theme[i]) ||
      CHART_PALETTE[i % CHART_PALETTE.length];
    const values = Array.isArray(s.values) ? s.values : [];
    return {
      name: s.key || `Series ${i + 1}`,
      color,
      values: values.map((v) => ({ x: v.x, y: Number(v.y) })).filter((v) => Number.isFinite(v.y)),
      xlabels: s.xlabels || {},
    };
  });
}

function chartLegend(series, x, y) {
  if (series.length < 2) return "";
  const parts = [];
  let cx = x;
  for (let i = 0; i < series.length; i++) {
    const s = series[i];
    parts.push(`<rect x="${cx.toFixed(2)}" y="${(y - 7).toFixed(2)}" width="7" height="7" fill="${s.color}"/>`);
    parts.push(`<text x="${(cx + 10).toFixed(2)}" y="${(y - 0.8).toFixed(2)}" font-size="9" fill="#404040">${escXml(s.name)}</text>`);
    cx += 10 + String(s.name).length * 5.2 + 10;
  }
  return parts.join("");
}

function renderChartSvg(el, ctx) {
  const w = Number(el.width) || 0;
  const h = Number(el.height) || 0;
  if (w <= 1 || h <= 1) return "";
  const series = chartSeries(el, ctx);
  if (!series.length) return "";
  const type = el.chartType;
  const multi = series.length > 1;
  const padL = 38, padR = 14, padT = multi ? 28 : 14, padB = 26;
  const x0 = padL, y0 = padT, x1 = w - padR, y1 = h - padB;
  const plotW = Math.max(1, x1 - x0), plotH = Math.max(1, y1 - y0);
  const parts = [];
  const axis = 'stroke="#8c8c8c" stroke-width="0.75"';
  const grid = 'stroke="#e0e0e0" stroke-width="0.5"';
  const font = 'font-family="Arial, sans-serif" fill="#595959"';

  if (type === "barChart" || type === "lineChart") {
    const cats = [];
    const first = series[0];
    const xl = first.xlabels || {};
    const keys = Object.keys(xl).filter((k) => /^\d+$/.test(k)).sort((a, b) => Number(a) - Number(b));
    if (keys.length) for (const k of keys) cats.push(xl[k]);
    else for (let i = 0; i < first.values.length; i++) cats.push(String(first.values[i].x ?? i));
    const nCats = Math.max(1, ...series.map((s) => s.values.length), cats.length);
    const yVals = series.flatMap((s) => s.values.map((v) => v.y));
    const stacked = (el.grouping || "").toLowerCase().includes("stack");
    const percent = (el.grouping || "").toLowerCase().includes("percent");
    let min = 0, max = 0;
    if (type === "barChart") {
      min = Math.min(0, ...yVals); max = Math.max(0, ...yVals);
    } else {
      min = Math.min(...yVals); max = Math.max(...yVals);
      if (min === max) { min -= 1; max += 1; }
    }
    if (type === "barChart" && percent) { min = 0; max = 1; }
    if (type === "barChart" && stacked && !percent) {
      let mx = 0, mn = 0;
      for (let c = 0; c < nCats; c++) {
        let pos = 0, neg = 0;
        for (const s of series) { const v = s.values[c]?.y ?? 0; if (v >= 0) pos += v; else neg += v; }
        mx = Math.max(mx, pos); mn = Math.min(mn, neg);
      }
      min = mn; max = mx;
    }
    const ticks = chartTicks(min, max, 5);
    const tMin = Math.min(min, ticks[0] ?? min), tMax = Math.max(max, ticks[ticks.length - 1] ?? max);
    const range = Math.max(1e-9, tMax - tMin);
    const yOf = (v) => y1 - ((v - tMin) / range) * plotH;
    // grid + y axis labels
    for (const t of ticks) {
      const yy = yOf(t);
      if (yy < y0 - 0.5 || yy > y1 + 0.5) continue;
      parts.push(`<line x1="${x0}" y1="${yy.toFixed(2)}" x2="${x1}" y2="${yy.toFixed(2)}" ${grid}/>`);
      parts.push(`<text x="${(x0 - 4).toFixed(2)}" y="${(yy + 3).toFixed(2)}" text-anchor="end" font-size="9" ${font}>${escXml(fmtTick(t))}</text>`);
    }
    parts.push(`<line x1="${x0}" y1="${y0}" x2="${x0}" y2="${y1}" ${axis}/>`);
    parts.push(`<line x1="${x0}" y1="${y1}" x2="${x1}" y2="${y1}" ${axis}/>`);
    const catBand = plotW / nCats;
    const labelSize = Math.max(7, Math.min(10, catBand / 5));
    for (let c = 0; c < cats.length; c++) {
      const cx = x0 + catBand * (c + 0.5);
      parts.push(`<text x="${cx.toFixed(2)}" y="${(y1 + 13).toFixed(2)}" text-anchor="middle" font-size="${labelSize.toFixed(1)}" ${font}>${escXml(cats[c])}</text>`);
    }
    if (type === "barChart") {
      const barW = Math.max(1, (catBand * 0.72) / (stacked ? 1 : series.length));
      const zero = yOf(0);
      series.forEach((s, si) => {
        if (stacked) {
          const totals = new Array(nCats).fill(0).map((_, c) => series.reduce((a, sr) => a + Math.abs(sr.values[c]?.y ?? 0), 0) || 1);
          let posBase = new Array(nCats).fill(0);
          let negBase = new Array(nCats).fill(0);
          // stacked cumulative in series order
          for (let sj = 0; sj <= si; sj++) {
            // computed incrementally below
          }
          parts.push("");
        }
      });
      // Compute per-category stacks (works for stacked & clustered)
      for (let si = 0; si < series.length; si++) {
        const s = series[si];
        for (let c = 0; c < nCats; c++) {
          const v = s.values[c]?.y;
          if (!Number.isFinite(v)) continue;
          let dv = v;
          let base = 0;
          if (stacked) {
            let prevSum = 0;
            const total = series.reduce((a, sr) => a + Math.abs(sr.values[c]?.y ?? 0), 0) || 1;
            for (let sj = 0; sj < si; sj++) prevSum += Math.abs(series[sj].values[c]?.y ?? 0);
            if (percent) { dv = Math.abs(v) / total; base = prevSum / total; }
            else { if (v < 0) { let negPrev = 0; for (let sj = 0; sj < si; sj++) negPrev += Math.min(0, series[sj].values[c]?.y ?? 0); base = negPrev; } else { let posPrev = 0; for (let sj = 0; sj < si; sj++) posPrev += Math.max(0, series[sj].values[c]?.y ?? 0); base = posPrev; } }
          }
          const bx = x0 + catBand * c + (catBand - (stacked ? barW : series.length * barW)) / 2 + (stacked ? 0 : si * barW);
          const yTop = stacked ? yOf(base + dv) : yOf(v);
          const yBot = stacked ? yOf(base) : zero;
          const top = Math.min(yTop, yBot), bh = Math.max(0.5, Math.abs(yBot - yTop));
          parts.push(`<rect x="${bx.toFixed(2)}" y="${top.toFixed(2)}" width="${barW.toFixed(2)}" height="${bh.toFixed(2)}" fill="${s.color}"/>`);
        }
      }
    } else {
      const xStep = nCats > 1 ? plotW / (nCats - 1) : 0;
      for (const s of series) {
        let d = "";
        let prev = -2;
        for (let i = 0; i < s.values.length; i++) {
          const v = s.values[i]?.y;
          if (!Number.isFinite(v)) continue;
          const px = series.length && nCats > 1 ? x0 + i * xStep : x0 + catBand * (i + 0.5);
          const py = yOf(v);
          d += i === prev + 1 ? ` L ${px.toFixed(2)} ${py.toFixed(2)}` : ` M ${px.toFixed(2)} ${py.toFixed(2)}`;
          prev = i;
        }
        parts.push(`<path d="${d.trim()}" fill="none" stroke="${s.color}" stroke-width="1.75"/>`);
        if (el.marker) {
          for (let i = 0; i < s.values.length; i++) {
            const v = s.values[i]?.y;
            if (!Number.isFinite(v)) continue;
            const px = nCats > 1 ? x0 + i * xStep : x0 + catBand * (i + 0.5);
            parts.push(`<circle cx="${px.toFixed(2)}" cy="${yOf(v).toFixed(2)}" r="2" fill="${s.color}"/>`);
          }
        }
      }
    }
    parts.push(chartLegend(series, x0, 16));
  } else if (type === "scatterChart") {
    const xs = [], ys = [];
    for (const s of series) for (const v of s.values) { const px = Number(v.x); if (Number.isFinite(px)) xs.push(px); ys.push(v.y); }
    let minX = Math.min(...xs), maxX = Math.max(...xs), minY = Math.min(...ys), maxY = Math.max(...ys);
    if (!Number.isFinite(minX)) { minX = 0; maxX = 1; }
    if (minX === maxX) { minX -= 0.5; maxX += 0.5; }
    if (minY === maxY) { minY -= 0.5; maxY += 0.5; }
    const xTicks = chartTicks(minX, maxX, 5), yTicks = chartTicks(minY, maxY, 5);
    const xMin = Math.min(minX, xTicks[0] ?? minX), xMax = Math.max(maxX, xTicks[xTicks.length - 1] ?? maxX);
    const yMin = Math.min(minY, yTicks[0] ?? minY), yMax = Math.max(maxY, yTicks[yTicks.length - 1] ?? maxY);
    const xOf = (v) => x0 + ((v - xMin) / Math.max(1e-9, xMax - xMin)) * plotW;
    const yOf = (v) => y1 - ((v - yMin) / Math.max(1e-9, yMax - yMin)) * plotH;
    for (const t of yTicks) {
      const yy = yOf(t);
      if (yy < y0 - 0.5 || yy > y1 + 0.5) continue;
      parts.push(`<line x1="${x0}" y1="${yy.toFixed(2)}" x2="${x1}" y2="${yy.toFixed(2)}" ${grid}/>`);
      parts.push(`<text x="${(x0 - 4).toFixed(2)}" y="${(yy + 3).toFixed(2)}" text-anchor="end" font-size="9" ${font}>${escXml(fmtTick(t))}</text>`);
    }
    for (const t of xTicks) {
      const xx = xOf(t);
      if (xx < x0 - 0.5 || xx > x1 + 0.5) continue;
      parts.push(`<line x1="${xx.toFixed(2)}" y1="${y0}" x2="${xx.toFixed(2)}" y2="${y1}" ${grid}/>`);
      parts.push(`<text x="${xx.toFixed(2)}" y="${(y1 + 12).toFixed(2)}" text-anchor="middle" font-size="9" ${font}>${escXml(fmtTick(t))}</text>`);
    }
    parts.push(`<line x1="${x0}" y1="${y0}" x2="${x0}" y2="${y1}" ${axis}/>`);
    parts.push(`<line x1="${x0}" y1="${y1}" x2="${x1}" y2="${y1}" ${axis}/>`);
    const connect = String(el.style || "").toLowerCase().includes("line");
    for (const s of series) {
      let d = "";
      for (const v of s.values) {
        const px = Number(v.x);
        if (!Number.isFinite(px)) continue;
        const sx = xOf(px), sy = yOf(v.y);
        parts.push(`<circle cx="${sx.toFixed(2)}" cy="${sy.toFixed(2)}" r="2" fill="${s.color}"/>`);
        d += (d ? " L " : "M ") + `${sx.toFixed(2)} ${sy.toFixed(2)}`;
      }
      if (connect && d) parts.push(`<path d="${d}" fill="none" stroke="${s.color}" stroke-width="1.25"/>`);
    }
    parts.push(chartLegend(series, x0, 16));
  }
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" height="100%" preserveAspectRatio="none" style="position:absolute;left:0;top:0;width:100%;height:100%;overflow:hidden;font-family:Arial,sans-serif;">${parts.join("")}</svg>`;
}

function renderChartElement(el, ctx) {
  const svg = renderChartSvg(el, ctx);
  if (!svg) return "";
  return `<div class="ppt-el ppt-chart" style="${geometryStyle(el)}">${svg}</div>`;
}

function renderGroupElement(el, ctx) {
  const kids = [...(el.elements || [])].sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  const inner = kids.map((k) => renderElement(k, ctx)).join("");
  if (!inner) return "";
  return `<div class="ppt-group" style="${geometryStyle(el)}">${inner}</div>`;
}

function renderElement(el, ctx) {
  if (!el || !el.type) return "";
  switch (el.type) {
    case "text":
    case "shape":
      return renderShapeElement(el, ctx);
    case "image":
      return renderImageElement(el, ctx);
    case "video":
    case "audio":
      return el.poster ? renderImageElement({ ...el, base64: el.poster, rect: null, rotate: 0 }, ctx) : "";
    case "math":
      return el.picBase64 || el.picRef || ctx?.resolveImage ? renderImageElement({ ...el, base64: el.picBase64, rect: null }, ctx) : "";
    case "group":
    case "diagram":
      return renderGroupElement(el, ctx);
    case "chart":
      return SUPPORTED_CHARTS.has(el.chartType) ? renderChartElement(el, ctx) : "";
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
    if (el.type === "group" || el.type === "diagram") for (const k of el.elements || []) visit(k);
  };
  const size = pptxJson?.size || { width: 720, height: 540 };
  for (const s of pptxJson?.slides || []) {
    if (s.fill?.type === "image" && s.fill.value?.base64) track(s.fill.value.base64, size.width, size.height);
    for (const el of [...(s.layoutElements || []), ...(s.elements || [])]) visit(el);
  }
  return map;
}


/** Collect the displayed box (px) per image ref so oversized bitmaps can be downscaled on demand. */
export function collectImageRefBoxes(pptxJson) {
  const map = new Map();
  const PT2PX = 96 / 72;
  const track = (ref, w, h, crop) => {
    if (typeof ref !== "string" || !ref) return;
    let bw = (Number(w) || 0) * PT2PX;
    let bh = (Number(h) || 0) * PT2PX;
    if (bw <= 0 || bh <= 0) return;
    if (crop) {
      const l = Number(crop.l) || 0, r = Number(crop.r) || 0, t = Number(crop.t) || 0, b = Number(crop.b) || 0;
      const fx = 1 - (l + r) / 100;
      const fy = 1 - (t + b) / 100;
      if (fx > 0.01) bw = bw / fx;
      if (fy > 0.01) bh = bh / fy;
    }
    const cur = map.get(ref);
    if (!cur || bw * bh > cur.w * cur.h) map.set(ref, { w: bw, h: bh });
  };
  const visit = (el) => {
    if (!el) return;
    if (el.type === "image") track(el.ref, el.width, el.height, el.rect);
    if (el.type === "math") track(el.picRef, el.width, el.height);
    if (el.fill?.type === "image") track(el.fill.value?.ref, el.width, el.height);
    if (el.type === "group" || el.type === "diagram") for (const k of el.elements || []) visit(k);
  };
  const size = pptxJson?.size || { width: 720, height: 540 };
  for (const s of pptxJson?.slides || []) {
    if (s.fill?.type === "image") track(s.fill.value?.ref, size.width, size.height);
    for (const el of [...(s.layoutElements || []), ...(s.elements || [])]) visit(el);
  }
  return map;
}

const UNSUPPORTED_TYPES = new Set(["unknown"]);

function walkCheck(elements) {
  for (const el of elements || []) {
    if (!el) continue;
    if (UNSUPPORTED_TYPES.has(el.type)) return true;
    if (el.type === "math" && !el.picBase64 && !el.picRef) return true;
    if (el.type === "chart" && !SUPPORTED_CHARTS.has(el.chartType)) return true;
    if ((el.type === "group" || el.type === "diagram") && walkCheck(el.elements)) return true;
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
export function renderSlide(slide, size, hiddenTexts, force = false, hidden = false, theme = null, extraCtx = null) {
  if (!force && !slideSupported(slide)) return null;
  const width = Number(size?.width) || 720;
  const height = Number(size?.height) || 540;
  const ctx = { theme, ...(extraCtx || {}) };
  const bg = cssProps(fillToCss(slide.fill, { width, height }, ctx.fillUrl || null));
  const paint = [...(slide.layoutElements || []), ...(slide.elements || [])]
    .filter(Boolean)
    .sort((a, b) => (a.order ?? 0) - (b.order ?? 0));
  let inner = paint.map((el) => renderElement(el, ctx)).join("");
  if (Array.isArray(hiddenTexts) && hiddenTexts.length) {
    // Transparent text keeps source text (e.g. equation paragraphs) in the PPTX
    // when the visual comes from a cached math picture.
    const paras = hiddenTexts
      .filter((t) => t && t.trim())
      .map((t) => `<p style="margin:0;text-align:left;"><span style="color:transparent;font-size:10pt;font-family:Arial, sans-serif;">${escXml(t)}</span></p>`)
      .join("");
    inner +=
      `<div class="ppt-el ppt-hidden-text" style="position:absolute;left:0;top:0;width:${PT(width)};height:${PT(height)};">` +
      `<div class="ppt-text" style="position:absolute;left:0;top:0;width:100%;height:100%;padding:0;box-sizing:border-box;display:flex;flex-direction:column;justify-content:flex-start;">${paras}</div></div>`;
  }
  return (
    `<div class="slide"${hidden ? ' data-pptx-hidden="1"' : ""} style="position:relative;width:${PT(width)};height:${PT(height)};` +
    `overflow:hidden;background-color:#fff;${bg}">${inner}</div>`
  );
}

/** Render every supported slide; unsupported entries are null. */
export function renderDeck(pptxJson, opts = {}) {
  if (!pptxJson || !Array.isArray(pptxJson.slides)) return null;
  const size = pptxJson.size || { width: 720, height: 540 };
  const hiddenTexts = opts.hiddenTexts || null;
  const hiddenFlags = opts.hiddenFlags || null;
  const themes = opts.themes || null;
  const force = Boolean(opts.force);
  return pptxJson.slides.map((s, i) =>
    renderSlide(s, size, hiddenTexts ? hiddenTexts[i] : null, force, Boolean(hiddenFlags?.[i]), themes ? themes[i] : null)
  );
}

/** True when the slide has a fill that renders as a CSS background. */
export function slideHasFill(slide) {
  const fill = slide?.fill;
  if (fill?.type === "image") return Boolean(fill.value?.ref || fill.value?.base64 || fill.value?.blob);
  return Object.keys(fillToCss(fill)).length > 0;
}
