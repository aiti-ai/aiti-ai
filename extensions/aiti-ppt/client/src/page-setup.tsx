/**
 * page-setup.tsx - Page Setup dock panel: header/footer, page number, background.
 *
 * No central config: the panel reads/writes the distributed ppt-* custom elements
 * on slides through POST /deck/elements (server applies ops + runs element sync).
 */
import { useEffect, useMemo, useRef, useState } from "react";
import { apiUrl } from "./host-shim";

const API = "/api/extensions/aiti-ppt";

const BG_PRESETS: Array<{ id: string; label: string }> = [
  { id: "none", label: "不设置" },
  { id: "solid", label: "纯色" },
  { id: "gradient", label: "渐变" },
  { id: "paper", label: "纸感" },
  { id: "dots", label: "点阵" },
  { id: "grid", label: "网格" },
  { id: "blueprint", label: "蓝图" },
  { id: "glow", label: "柔光" },
  { id: "image", label: "图片" },
];

const PAGE_FORMATS = [
  ["{n}", "1"],
  ["{n} / {total}", "1 / 10"],
  ["{n:2} / {total:2}", "01 / 10"],
  ["第 {n} 页 / 共 {total} 页", "第 1 页 / 共 10 页"],
  ["{n} / {subtotal}", "1 / 10（当前编号段）"],
];

type Parsed = {
  header: { left: string; center: string; right: string };
  footer: { left: string; center: string; right: string };
  styles: Array<{ kind: string; align: string; style: string }>;
  page: { enabled: boolean; format: string; slot: string; start: string; mode: string };
  bg: { preset: string; color: string; accent: string; angle: string; image: string };
};

function textWithoutPageNumber(el: Element): string {
  const clone = el.cloneNode(true) as Element;
  for (const pn of [...clone.querySelectorAll("ppt-page-number")]) pn.remove();
  return (clone.textContent || "").replace(/\s+/g, " ").trim();
}

function parseStyleValue(styleText: string, prop: string): string {
  const m = new RegExp(`(?:^|;)\\s*${prop}\\s*:\\s*([^;]+)`, "i").exec(styleText || "");
  return m ? m[1].trim() : "";
}

function parseSlide(slideHtml: string): Parsed {
  const out: Parsed = {
    header: { left: "", center: "", right: "" },
    footer: { left: "", center: "", right: "" },
    styles: [],
    page: { enabled: false, format: "{n} / {total}", slot: "footer-right", start: "", mode: "normal" },
    bg: { preset: "none", color: "#ffffff", accent: "#1e2bfa", angle: "135", image: "" },
  };
  try {
    const doc = new DOMParser().parseFromString(`<!doctype html><body>${slideHtml || ""}</body>`, "text/html");
    const slide = doc.querySelector(".slide");
    if (!slide) return out;
    const tagAligns = ["left", "center", "right"];
    for (const kind of ["header", "footer"] as const) {
      for (const el of [...slide.querySelectorAll(`ppt-${kind}`)]) {
        const align = tagAligns.includes(el.getAttribute("align") || "") ? String(el.getAttribute("align")) : "left";
        const txt = textWithoutPageNumber(el);
        if (txt && !(out[kind] as any)[align]) (out[kind] as any)[align] = txt;
        out.styles.push({ kind, align, style: el.getAttribute("style") || "" });
      }
    }
    const pn = slide.querySelector("ppt-page-number");
    if (pn) {
      out.page.enabled = true;
      out.page.format = pn.getAttribute("format") || "{n} / {total}";
      out.page.start = pn.getAttribute("start") || "";
      out.page.mode = (pn.getAttribute("mode") || "normal").toLowerCase();
      const parent = pn.closest("ppt-header, ppt-footer");
      if (parent) {
        const a = parent.getAttribute("align") || "left";
        out.page.slot = `${parent.tagName.toLowerCase() === "ppt-header" ? "header" : "footer"}-${["left", "center", "right"].includes(a) ? a : "left"}`;
      } else {
        out.page.slot = "footer-right";
      }
      if (!out.styles.length) out.styles.push({ kind: "page", align: "right", style: pn.getAttribute("style") || "" });
    }
    const bg = slide.querySelector("ppt-background");
    if (bg) {
      out.bg.preset = bg.getAttribute("preset") || "solid";
      out.bg.color = bg.getAttribute("color") || "#ffffff";
      out.bg.accent = bg.getAttribute("accent") || "#1e2bfa";
      out.bg.angle = bg.getAttribute("angle") || "135";
      out.bg.image = bg.getAttribute("image") || "";
    }
  } catch { /* ignore parse errors */ }
  return out;
}

export function PageSetupPanel(props: {
  deckPath: string;
  index: number;
  slideCount: number;
  slideHtml: string;
  supported: boolean;
  onChanged: (index?: number) => Promise<void> | void;
}) {
  const { deckPath, index, slideCount, slideHtml, supported, onChanged } = props;
  const parsed = useMemo(() => parseSlide(slideHtml), [slideHtml]);
  const [header, setHeader] = useState(parsed.header);
  const [footer, setFooter] = useState(parsed.footer);
  const [fontSize, setFontSize] = useState("24");
  const [color, setColor] = useState("#111111");
  const [opacity, setOpacity] = useState("0.62");
  const [pageEnabled, setPageEnabled] = useState(parsed.page.enabled);
  const [pageFormat, setPageFormat] = useState(parsed.page.format);
  const [pageSlot, setPageSlot] = useState(parsed.page.slot);
  const [pageStart, setPageStart] = useState(parsed.page.start);
  const [pageMode, setPageMode] = useState(parsed.page.mode);
  const [bg, setBg] = useState(parsed.bg);
  const [scope, setScope] = useState<"all" | "missing" | "current">("all");
  const [skipFirst, setSkipFirst] = useState(false);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState("");
  const [err, setErr] = useState("");
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    setHeader(parsed.header);
    setFooter(parsed.footer);
    setPageEnabled(parsed.page.enabled);
    setPageFormat(parsed.page.format);
    setPageSlot(parsed.page.slot);
    setPageStart(parsed.page.start);
    setPageMode(parsed.page.mode);
    setBg(parsed.bg);
    const st = parsed.styles[0]?.style || "";
    const fs = parseStyleValue(st, "font-size");
    if (fs) setFontSize(fs.replace(/px$/i, ""));
    const c = parseStyleValue(st, "color");
    if (c) setColor(c);
    const op = parseStyleValue(st, "opacity");
    if (op) setOpacity(op);
    setMsg("");
    setErr("");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slideHtml, index]);

  async function post(op: Record<string, any>): Promise<any> {
    const r = await fetch(apiUrl(API + "/deck/elements"), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: deckPath, ...op }),
    });
    const d = await r.json().catch(() => null);
    if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
    return d;
  }

  async function run(label: string, fn: () => Promise<void>) {
    if (!supported) { setErr("当前 @aiti-ai/ppt-deck 版本过旧（缺 ppt-elements.mjs），请升级工具包后再用页面设置"); return; }
    setBusy(true); setErr(""); setMsg("");
    try {
      await fn();
      await onChanged(index);
      setMsg(label);
    } catch (e) {
      setErr(`${label}失败：${(e as Error).message || e}`);
    } finally {
      setBusy(false);
    }
  }

  function styleDecls(): string {
    const parts: string[] = [];
    const fsRaw = String(fontSize).trim();
    const fsNum = parseFloat(fsRaw);
    if (fsRaw && Number.isFinite(fsNum)) parts.push(`font-size: ${fsNum}px`);
    if (color.trim()) parts.push(`color: ${color.trim()}`);
    if (opacity.trim()) parts.push(`opacity: ${opacity.trim()}`);
    return parts.join("; ");
  }

  async function applyHF(kind: "header" | "footer", align: "left" | "center" | "right", text: string) {
    await post({ op: kind, align, text, style: styleDecls(), scope, ...(scope === "current" ? { index } : {}) });
  }

  function applyHeaderFooter() {
    void run("已应用页眉页脚", async () => {
      for (const align of ["left", "center", "right"] as const) {
        await applyHF("header", align, header[align] || "");
        await applyHF("footer", align, footer[align] || "");
      }
    });
  }

  function applyPageNumber() {
    void run("已应用页码", async () => {
      const startVal = pageStart.trim();
      await post({
        op: "pageNumber",
        enabled: pageEnabled,
        format: pageFormat,
        slot: pageSlot,
        ...(startVal !== "" ? { start: Number(startVal) } : {}),
        scope,
        ...(scope === "current" ? { index } : {}),
      });
      if (pageEnabled && skipFirst) await post({ op: "pageMode", index: 0, mode: "skip" });
    });
  }

  function applyPageMode(mode: string) {
    void run("已更新本页页码模式", async () => {
      await post({ op: "pageMode", index, mode });
    });
  }

  function applyBackground(remove = false) {
    void run(remove ? "已移除本页背景" : "已应用背景", async () => {
      await post({
        op: "background",
        ...(remove ? { remove: true, scope: "current", index } : {
          preset: bg.preset, color: bg.color, accent: bg.accent, angle: bg.angle, image: bg.image,
          scope, ...(scope === "current" ? { index } : {}),
        }),
      });
    });
  }

  function clearCurrent(targets: string[], label: string) {
    void run(label, async () => { await post({ op: "clear", index, targets }); });
  }

  async function uploadImage(file: File) {
    setBusy(true); setErr(""); setMsg("");
    try {
      const dataUrl = await new Promise<string>((resolve, reject) => {
        const fr = new FileReader();
        fr.onload = () => resolve(String(fr.result || ""));
        fr.onerror = () => reject(fr.error);
        fr.readAsDataURL(file);
      });
      const r = await fetch(apiUrl(API + "/deck/background"), {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deckPath, name: file.name, mime: file.type, base64: dataUrl.split(",")[1] || "" }),
      });
      const d = await r.json().catch(() => null);
      if (!d || !d.ok) throw new Error((d && d.error) || `HTTP ${r.status}`);
      const value = String(d.dataUrl || d.rel || "");
      setBg((b) => ({ ...b, preset: "image", image: value }));
      setMsg(d.inline ? `小图已内联为 data URL（${Math.round(Number(d.bytes || 0) / 1024)} KB，点“应用”写入）` : `已上传背景图：${d.rel}（点“应用”写入）`);
    } catch (e) {
      setErr("上传背景图失败：" + ((e as Error).message || e));
    } finally {
      setBusy(false);
    }
  }

  if (!deckPath) {
    return (
      <div className="ppt-dock-body">
        <div className="ppt-msg">请先将演示保存为工作区内的 `.ppt.html` 文件，再使用页面设置。</div>
      </div>
    );
  }
  if (!supported) {
    return (
      <div className="ppt-dock-body">
        <div className="ppt-msg err">当前 @aiti-ai/ppt-deck 版本过旧（缺 scripts/ppt-elements.mjs），页面设置不可用。请升级工具包。</div>
      </div>
    );
  }

  const row = (kind: "header" | "footer", label: string, state: any, setState: any) => (
    <div className="ppt-es-row">
      <b className="ppt-es-lbl">{label}</b>
      {(["left", "center", "right"] as const).map((a) => (
        <input key={a} className="ppt-lib-input ppt-es-in" placeholder={`${a === "left" ? "左" : a === "center" ? "中" : "右"}`}
          title="支持 {title} {date}；留空应用时移除该槽"
          value={state[a] || ""} onChange={(e: any) => setState({ ...state, [a]: e.target.value })} />
      ))}
    </div>
  );

  return (
    <div className="ppt-dock-body ppt-es">
      <div className="ppt-es-scopebar">
        <span className="ppt-muted">应用范围（覆盖各页现有元素）：</span>
        <select className="ppt-sel" value={scope} onChange={(e: any) => setScope(e.target.value)}>
          <option value="all">更新全部页</option>
          <option value="missing">仅补缺失页</option>
          <option value="current">仅当前页</option>
        </select>
        <span className="ppt-muted">第 {index + 1} / {slideCount} 页</span>
        <span className="ppt-muted" style={{ marginLeft: "auto" }}>元素属性即配置；样式用标准 CSS（对齐 PPTX）</span>
      </div>

      {row("header", "页眉", header, setHeader)}
      {row("footer", "页脚", footer, setFooter)}
      <div className="ppt-es-row">
        <b className="ppt-es-lbl">样式</b>
        <label className="ppt-muted">字号 <input className="ppt-lib-input ppt-es-num" value={fontSize} onChange={(e: any) => setFontSize(e.target.value)} /> px</label>
        <label className="ppt-muted">颜色 <input className="ppt-lib-input ppt-es-num" value={color} onChange={(e: any) => setColor(e.target.value)} /></label>
        <label className="ppt-muted">不透明度 <input className="ppt-lib-input ppt-es-num" value={opacity} onChange={(e: any) => setOpacity(e.target.value)} /></label>
        <button className="ppt-btn primary" disabled={busy} onClick={applyHeaderFooter}>应用页眉页脚</button>
        <button className="ppt-btn" disabled={busy} onClick={() => clearCurrent(["header", "footer"], "已清除本页页眉页脚")}>清除本页页眉页脚</button>
      </div>

      <div className="ppt-es-row">
        <b className="ppt-es-lbl">页码</b>
        <label className="ppt-muted"><input type="checkbox" checked={pageEnabled} onChange={(e: any) => setPageEnabled(!!e.target.checked)} /> 启用</label>
        <select className="ppt-sel" value={PAGE_FORMATS.some(([f]) => f === pageFormat) ? pageFormat : "__custom__"} onChange={(e: any) => { if (e.target.value !== "__custom__") setPageFormat(e.target.value); }}>
          {PAGE_FORMATS.map(([f, l]) => <option key={f} value={f}>{l}（{f}）</option>)}
          <option value="__custom__">自定义…</option>
        </select>
        <input className="ppt-lib-input ppt-es-in" value={pageFormat} onChange={(e: any) => setPageFormat(e.target.value)} title="变量：{n} {total} {subtotal}，可写 {n:2} 零填充" />
        <select className="ppt-sel" value={pageSlot} onChange={(e: any) => setPageSlot(e.target.value)} title="页码位置">
          {["footer-left", "footer-center", "footer-right", "header-left", "header-center", "header-right"].map((s) => (
            <option key={s} value={s}>{s.replace("footer-", "页脚").replace("header-", "页眉").replace("left", "左").replace("center", "中").replace("right", "右")}</option>
          ))}
        </select>
        <label className="ppt-muted">起始 <input className="ppt-lib-input ppt-es-num" value={pageStart} placeholder="自动" onChange={(e: any) => setPageStart(e.target.value)} /></label>
        <label className="ppt-muted" title="第 1 页不显示页码且不计入总数"><input type="checkbox" checked={skipFirst} onChange={(e: any) => setSkipFirst(!!e.target.checked)} /> 封面不参与页码</label>
        <button className="ppt-btn primary" disabled={busy} onClick={applyPageNumber}>应用页码</button>
        <label className="ppt-muted">本页模式
          <select className="ppt-sel" value={pageMode} onChange={(e: any) => { setPageMode(e.target.value); applyPageMode(e.target.value); }}>
            <option value="normal">正常</option>
            <option value="hold">沿用上页号</option>
            <option value="skip">跳过且不计入</option>
          </select>
        </label>
      </div>

      <div className="ppt-es-row">
        <b className="ppt-es-lbl">背景</b>
        <select className="ppt-sel" value={bg.preset} onChange={(e: any) => setBg({ ...bg, preset: e.target.value })}>
          {BG_PRESETS.map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
        </select>
        <label className="ppt-muted">底色 <input className="ppt-lib-input ppt-es-num" value={bg.color} onChange={(e: any) => setBg({ ...bg, color: e.target.value })} /></label>
        <label className="ppt-muted">强调 <input className="ppt-lib-input ppt-es-num" value={bg.accent} onChange={(e: any) => setBg({ ...bg, accent: e.target.value })} /></label>
        <label className="ppt-muted">角度 <input className="ppt-lib-input ppt-es-num" value={bg.angle} onChange={(e: any) => setBg({ ...bg, angle: e.target.value })} /></label>
        {bg.preset === "image" ? (
          <>
            <input className="ppt-lib-input ppt-es-in" placeholder="图片 URL 或上传后的相对路径" value={bg.image} onChange={(e: any) => setBg({ ...bg, image: e.target.value })} />
            <button className="ppt-btn" disabled={busy} onClick={() => fileRef.current?.click()}>上传图片…</button>
            <input ref={fileRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" style={{ display: "none" }}
              onChange={(e: any) => { const f = e.target.files?.[0]; if (f) void uploadImage(f); e.target.value = ""; }} />
          </>
        ) : null}
        <button className="ppt-btn primary" disabled={busy} onClick={() => applyBackground(false)}>应用背景</button>
        <button className="ppt-btn" disabled={busy} onClick={() => applyBackground(true)}>移除本页背景</button>
      </div>

      {msg ? <div className="ppt-msg">{msg}</div> : null}
      {err ? <div className="ppt-msg err">{err}</div> : null}
    </div>
  );
}
