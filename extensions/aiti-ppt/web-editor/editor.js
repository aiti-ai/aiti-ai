(function () {
  "use strict";
  var MSG_SOURCE = "aiti-ppt-webedit";
  var $ = function (id) { return document.getElementById(id); };
  var editor = null;
  var canvasReady = false;
  var pendingApply = null;
  var slideSize = { w: 1920, h: 1080 };
  var zoom = 100;
  var fitMode = true;
  var silent = true;
  var baselineHtml = "";
  var lastReportedHtml = "";
  var changeTimer = null;
  var resizeRaf = 0;

  function post(msg) {
    var out = {};
    for (var k in msg) out[k] = msg[k];
    out.source = MSG_SOURCE;
    window.parent.postMessage(out, location.origin);
  }

  function reportError(e) {
    var msg = (e && e.message) || String(e || "editor error");
    try { post({ type: "error", message: msg }); } catch (err) { /* parent closed */ }
  }

  var BLOCK_ICONS = {
    heading: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16M4 17h16M12 7v10"/></svg>',
    text: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M4 6h16M4 11h16M4 16h10"/></svg>',
    list: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6h11M9 12h11M9 18h11"/><circle cx="4" cy="6" r="1" fill="currentColor"/><circle cx="4" cy="12" r="1" fill="currentColor"/><circle cx="4" cy="18" r="1" fill="currentColor"/></svg>',
    quote: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 7v10M11 9c0 3-1 5-3 6M18 9c0 3-1 5-3 6M11 9h4M18 9h1"/></svg>',
    image: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><circle cx="8.5" cy="10" r="1.5"/><path d="M21 16l-5-5-8 8"/></svg>',
    button: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="8" width="18" height="8" rx="4"/><path d="M8 12h8"/></svg>',
    card: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M10 5v14"/></svg>',
    box: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="6" width="16" height="12" rx="2"/></svg>',
    col2: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M12 5v14"/></svg>',
    col3: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M9 5v14M15 5v14"/></svg>',
    divider: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"><path d="M4 12h16"/><path d="M4 7h10M4 17h7" opacity=".45"/></svg>',
    table: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 10h18M3 15h18M9 5v14M15 5v14"/></svg>'
  };

  function blockDefinitions() {
    var svgPlaceholder = "data:image/svg+xml;charset=utf-8," + encodeURIComponent(
      '<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><rect width="100%" height="100%" fill="#dfe5ef"/><circle cx="300" cy="140" r="34" fill="#b3bfd2"/><path d="M150 300l110-120 75 80 45-50 110 90z" fill="#b3bfd2"/></svg>'
    );
    var cols2 = '<div style="display:flex;gap:48px;width:100%;"><div style="flex:1;min-width:0;font-size:34px;line-height:1.6;">左栏内容</div><div style="flex:1;min-width:0;font-size:34px;line-height:1.6;">右栏内容</div></div>';
    var cols3 = '<div style="display:flex;gap:40px;width:100%;"><div style="flex:1;min-width:0;font-size:32px;line-height:1.6;">左栏</div><div style="flex:1;min-width:0;font-size:32px;line-height:1.6;">中栏</div><div style="flex:1;min-width:0;font-size:32px;line-height:1.6;">右栏</div></div>';
    var table = (function () {
      var head = "";
      for (var c = 1; c <= 4; c++) head += '<th style="text-align:left;padding:16px 22px;background-color:#0f3460;color:#ffffff;font-size:30px;border-bottom:2px solid #e3e8f2;">表头 ' + c + "</th>";
      var body = "";
      for (var r = 1; r <= 3; r++) {
        body += "<tr>";
        for (var j = 1; j <= 4; j++) body += '<td style="padding:14px 22px;border-bottom:2px solid #e3e8f2;font-size:28px;">内容 ' + r + "-" + j + "</td>";
        body += "</tr>";
      }
      return '<table style="width:100%;border-collapse:collapse;"><thead><tr>' + head + "</tr></thead><tbody>" + body + "</tbody></table>";
    })();
    return [
      ["heading", "标题", "文字", '<h2 style="font-size:64px;line-height:1.2;margin:0 0 24px;">标题文字</h2>'],
      ["text", "正文", "文字", '<p style="font-size:36px;line-height:1.6;margin:0 0 20px;">在这里输入正文内容，双击文字可直接编辑。</p>'],
      ["list", "列表", "文字", '<ul style="font-size:36px;line-height:1.6;margin:0 0 20px;padding-left:48px;"><li>要点一</li><li>要点二</li><li>要点三</li></ul>'],
      ["quote", "引用", "文字", '<blockquote style="margin:0;padding:16px 32px;border-left:8px solid #e94560;font-size:36px;line-height:1.6;">引用文字</blockquote>'],
      ["image", "图片", "媒体", '<img src="' + svgPlaceholder + '" alt="图片" style="width:480px;height:270px;object-fit:cover;border-radius:16px;"/>'],
      ["button", "按钮", "媒体", '<a href="#" style="display:inline-block;padding:16px 40px;border-radius:999px;background-color:#e94560;color:#ffffff;font-size:32px;text-decoration:none;">按钮</a>'],
      ["card", "卡片", "布局", '<div style="width:620px;padding:44px 48px;border-radius:24px;background-color:#f4f6fb;border-left:12px solid #e94560;box-sizing:border-box;"><h3 style="font-size:44px;margin:0 0 16px;">卡片标题</h3><p style="font-size:32px;line-height:1.55;margin:0;color:#40506b;">卡片说明文字，可替换为要点内容。</p></div>'],
      ["box", "色块", "布局", '<div style="width:320px;height:180px;border-radius:20px;background-color:#e8eefc;"></div>'],
      ["col2", "2 栏", "布局", cols2],
      ["col3", "3 栏", "布局", cols3],
      ["divider", "分割线", "布局", '<hr style="border:none;border-top:4px solid #d9e0ee;margin:32px 0;width:100%;"/>'],
      ["table", "表格", "表格", table]
    ];
  }

  function registerBlocks() {
    var defs = blockDefinitions();
    defs.forEach(function (d) {
      editor.BlockManager.add(d[0], {
        label: d[1],
        category: d[2],
        media: '<div class="we-bicon">' + BLOCK_ICONS[d[0]] + "</div>",
        content: d[3]
      });
    });
  }

  function createEditor(size) {
    slideSize = { w: size.w || 1920, h: size.h || 1080 };
    editor = grapesjs.init({
      container: "#gjs",
      height: "100%",
      width: "100%",
      fromElement: false,
      storageManager: false,
      cssIcons: "",
      panels: { defaults: [] },
      protectedCss: "html,body{margin:0;padding:0;background:#fff;}",
      selectorManager: { componentFirst: true, states: [], appendTo: "#we-selectors" },
      styleManager: { appendTo: "#we-styles" },
      layerManager: { appendTo: "#we-layers" },
      traitManager: { appendTo: "#we-traits" },
      blockManager: { appendTo: "#we-blocks", appendOnClick: function (block) { appendBlock(block); } },
      avoidInlineStyle: false,
      forceClass: false,
      showToolbar: true,
      deviceManager: { devices: [{ id: "slide", name: "幻灯片", width: slideSize.w + "px", height: slideSize.h + "px" }] },
      i18n: { locale: "zh", detectLocale: false, messages: { zh: window.__GJS_LOCALE_ZH || {} } }
    });

    editor.on("load", function () {
      canvasReady = true;
      if (pendingApply) {
        var p = pendingApply;
        pendingApply = null;
        applyToCanvas(p.payload, p.opts);
      }
    });
    editor.on("component:selected", updateTableOps);
    editor.on("component:add", keepSlidesInsideRoot);
    editor.on("component:deselected", updateTableOps);
    editor.on("update", function () {
      if (silent) return;
      scheduleChanged();
    });

    $("we-undo").addEventListener("click", function () { editor.UndoManager.undo(); });
    $("we-redo").addEventListener("click", function () { editor.UndoManager.redo(); });
    $("we-zoom-out").addEventListener("click", function () { fitMode = false; applyZoom(zoom - 10); });
    $("we-zoom-in").addEventListener("click", function () { fitMode = false; applyZoom(zoom + 10); });
    $("we-fit").addEventListener("click", function () { fitMode = true; fitZoom(); });
    $("we-100").addEventListener("click", function () { fitMode = false; applyZoom(100); });
    $("we-taddrow").addEventListener("click", addTableRow);
    $("we-taddcol").addEventListener("click", addTableCol);
    $("we-tdelrow").addEventListener("click", deleteTableRow);
    $("we-tdelcol").addEventListener("click", deleteTableCol);
    $("we-imgpick").addEventListener("click", function () { $("we-imgfile").click(); });
    $("we-imgfile").addEventListener("change", handleImagePick);

    Array.prototype.forEach.call(document.querySelectorAll(".we-sidetab[data-side]"), function (btn) {
      btn.addEventListener("click", function () {
        var side = btn.getAttribute("data-side");
        Array.prototype.forEach.call(document.querySelectorAll(".we-sidetab[data-side]"), function (b) { b.classList.toggle("on", b === btn); });
        $("we-side-styles").style.display = side === "styles" ? "" : "none";
        $("we-side-traits").style.display = side === "traits" ? "" : "none";
      });
    });
    Array.prototype.forEach.call(document.querySelectorAll(".we-sidetab[data-left]"), function (btn) {
      btn.addEventListener("click", function () {
        var left = btn.getAttribute("data-left");
        Array.prototype.forEach.call(document.querySelectorAll(".we-sidetab[data-left]"), function (b) { b.classList.toggle("on", b === btn); });
        $("we-blocks").style.display = left === "blocks" ? "" : "none";
        $("we-layers").style.display = left === "layers" ? "" : "none";
      });
    });

    registerBlocks();

    var wrap = document.querySelector(".we-canvas-wrap");
    if (typeof ResizeObserver !== "undefined") {
      new ResizeObserver(function () {
        if (!canvasReady || !fitMode || !editor.Canvas.getFrames().length) return;
        if (resizeRaf) return;
        resizeRaf = requestAnimationFrame(function () {
          resizeRaf = 0;
          if (canvasReady && fitMode) fitZoom();
        });
      }).observe(wrap);
    }
  }

  function canvasDoc() {
    var frame = editor && editor.Canvas.getFrameEl();
    return frame && frame.contentDocument;
  }

  function measureSlideSize(payload) {
    return new Promise(function (resolve) {
      var f = document.createElement("iframe");
      f.style.cssText = "position:absolute;left:-10000px;top:0;width:1920px;height:1080px;visibility:hidden;border:0;";
      f.srcdoc = "<!doctype html><html><head><meta charset=\"utf-8\"><style>" + (payload.css || "") + "\n" + (payload.varsCss || "") + "\nhtml,body{margin:0;padding:0;}</style></head><body>" + (payload.html || "") + "</body></html>";
      var done = false;
      var finish = function () {
        if (done) return;
        done = true;
        var size = { w: 1920, h: 1080 };
        try {
          var d = f.contentDocument;
          var el = d && d.querySelector(".slide");
          if (el) {
            var w = el.offsetWidth || 0;
            var h = el.offsetHeight || 0;
            if (w > 0 && h > 0) size = { w: w, h: h };
          }
        } catch (e) { /* defaults */ }
        try { f.remove(); } catch (e) { /* ignore */ }
        resolve(size);
      };
      f.addEventListener("load", finish);
      document.body.appendChild(f);
      setTimeout(finish, 2500);
    });
  }

  function applyToCanvas(payload, opts) {
    opts = opts || {};
    silent = true;
    if (changeTimer) { clearTimeout(changeTimer); changeTimer = null; }
    var prevSelection = opts.keepView ? captureSelectionPath() : null;
    var doc = canvasDoc();
    if (doc) {
      var st = doc.getElementById("we-deck-css");
      if (!st) {
        st = doc.createElement("style");
        st.id = "we-deck-css";
        doc.head.appendChild(st);
      }
      st.textContent = (payload.css || "") + "\n" + (payload.varsCss || "");
    }
    editor.setComponents(payload.html || "");
    protectRoot();
    protectChrome();
    if (opts.reset) {
      try { editor.UndoManager.clear(); } catch (e) { /* ignore */ }
    }
    var sizeChanged = syncDeviceToSlide();
    if (prevSelection && prevSelection.length) {
      try {
        var sel = componentByPath(prevSelection);
        if (sel) editor.select(sel);
      } catch (e) { /* selection restore is best-effort */ }
    }
    requestAnimationFrame(function () {
      requestAnimationFrame(function () {
        var loading = $("we-loading");
        if (loading) loading.classList.add("hidden");
        expandLayers();
        updateTableOps();
        if (opts.keepView && !sizeChanged && !fitMode) {
          editor.Canvas.setZoom(zoom);
          $("we-zoom-label").textContent = Math.round(zoom) + "%";
        } else if (opts.keepView && sizeChanged) {
          fitZoom();
        } else {
          fitMode = true;
          fitZoom();
        }
        baselineHtml = exportHtml();
        lastReportedHtml = baselineHtml;
        silent = false;
        post({ type: "loaded", index: payload.index, slideCount: payload.slideCount, hash: payload.hash || "" });
      });
    });
  }

  function slideRoot() {
    if (!editor) return null;
    var found = editor.getWrapper().find(".slide");
    return found && found.length ? found[0] : null;
  }

  function isInsideRoot(comp, root) {
    var cur = comp;
    while (cur) {
      if (cur === root) return true;
      cur = cur.parent && cur.parent();
    }
    return false;
  }

  function keepSlidesInsideRoot(comp) {
    if (!comp || comp.get("type") === "wrapper") return;
    try {
      var wrapper = editor.getWrapper();
      var parent = comp.parent && comp.parent();
      if (parent !== wrapper) return;
      var root = slideRoot();
      if (!root || comp === root) return;
      var top = wrapper.components().models || [];
      if (top.length <= 1) return;
      if (comp.__movedIntoRoot) return;
      comp.__movedIntoRoot = true;
      root.append(comp);
    } catch (e) { /* best-effort guard */ }
  }

  function isContainerTag(tag) {
    return ["div", "section", "td", "th", "li", "ul", "ol", "blockquote", "figure", "article", "aside", "header", "footer", "main", "tr", "tbody", "thead", "table"].indexOf(tag) >= 0;
  }

  function appendBlock(block) {
    var root = slideRoot();
    if (!root) return;
    var content = block && block.get && block.get("content");
    if (!content) return;
    var sel = editor.getSelected && editor.getSelected();
    var added = null;
    try {
      if (sel && sel !== root && isInsideRoot(sel, root)) {
        var tag = String((sel.get && sel.get("tagName")) || "").toLowerCase();
        var parent = sel.parent && sel.parent();
        if (isContainerTag(tag)) {
          added = sel.append(content);
        } else if (parent) {
          var models = parent.components().models || [];
          var idx = models.indexOf(sel);
          added = parent.append(content, { at: idx >= 0 ? idx + 1 : undefined });
        }
      }
      if (!added || (added.length === 0)) added = root.append(content);
    } catch (e) {
      added = null;
      try { added = root.append(content); } catch (e2) { reportError(e2); return; }
    }
    var first = Array.isArray(added) ? added[0] : added;
    if (first && editor.select) editor.select(first);
    if (block && block.id === "image") {
      try { $("we-imgfile").click(); } catch (e) { /* ignore */ }
    }
  }

  function protectRoot() {
    try {
      var root = getRoot();
      if (root) root.set({ draggable: false, removable: false, copyable: false, highlightable: false });
    } catch (e) { /* root protection is best-effort */ }
  }

  /** ppt-* custom elements (background/header/footer/page-number/narration) are read-only in the visual editor. */
  function lockChromeTree(comp, insideChrome) {
    if (!comp) return;
    var tag = "";
    try { tag = String(comp.get("tagName") || (comp.attributes && comp.attributes.tagName) || "").toLowerCase(); } catch (e) { tag = ""; }
    var isChrome = insideChrome || /^ppt-(background|header|footer|page-number|narration)$/.test(tag);
    if (isChrome) {
      try { comp.set({ draggable: false, removable: false, copyable: false, selectable: false, editable: false, highlightable: false, layerable: false }); } catch (e) { /* ignore */ }
      try { comp.setLocked && comp.setLocked(true); } catch (e) { /* ignore */ }
    }
    try {
      var kids = comp.components && comp.components();
      if (kids && kids.length) kids.forEach(function (child) { lockChromeTree(child, isChrome); });
    } catch (e) { /* ignore */ }
  }

  function protectChrome() {
    try { lockChromeTree(getRoot(), false); } catch (e) { /* best effort */ }
  }

  function getRoot() {
    if (!editor) return null;
    var comps = editor.getComponents();
    if (!comps) return null;
    var first = comps.models ? comps.models[0] : comps[0];
    if (!first) return null;
    var classes = (first.getClasses && first.getClasses()) || [];
    if (classes.indexOf && classes.indexOf("slide") >= 0) return first;
    var found = editor.getWrapper().find(".slide");
    return found && found.length ? found[0] : first;
  }

  function captureSelectionPath() {
    try {
      var sel = editor.getSelected && editor.getSelected();
      if (!sel) return null;
      var path = [];
      var cur = sel;
      var root = getRoot();
      while (cur && cur !== root) {
        var parent = cur.parent && cur.parent();
        if (!parent) break;
        var models = parent.components().models || [];
        var idx = models.indexOf(cur);
        if (idx < 0) return null;
        path.unshift(idx);
        cur = parent;
      }
      return cur === root ? path : null;
    } catch (e) {
      return null;
    }
  }

  function componentByPath(path) {
    var cur = getRoot();
    for (var i = 0; cur && i < path.length; i++) {
      var models = cur.components().models || [];
      cur = models[path[i]];
    }
    return cur;
  }

  function syncDeviceToSlide() {
    try {
      var doc = canvasDoc();
      var el = doc && doc.querySelector(".slide");
      if (!el) return false;
      var w = el.offsetWidth || 0;
      var h = el.offsetHeight || 0;
      if (w < 1 || h < 1) return false;
      if (Math.abs(w - slideSize.w) <= 1 && Math.abs(h - slideSize.h) <= 1) return false;
      slideSize = { w: w, h: h };
      var dev = editor.Devices.getSelected();
      if (dev) dev.set({ width: w + "px", height: h + "px" });
      return true;
    } catch (e) {
      return false;
    }
  }

  function expandLayers() {
    try {
      editor.Layers.setOpen(editor.getWrapper(), true);
      var root = getRoot();
      if (!root) return;
      editor.Layers.setOpen(root, true);
      root.components().forEach(function (c) { editor.Layers.setOpen(c, true); });
    } catch (e) { /* layers API is best-effort */ }
  }

  function exportHtml() {
    if (!editor) return "";
    var root = getRoot();
    if (!root) return "";
    var classes = (root.getClasses && root.getClasses()) || [];
    if (classes.indexOf && classes.indexOf("slide") < 0) return "";
    try {
      return editor.getHtml({ component: root });
    } catch (e) {
      return "";
    }
  }

  function scheduleChanged() {
    if (changeTimer) clearTimeout(changeTimer);
    changeTimer = setTimeout(function () {
      changeTimer = null;
      if (silent) return;
      var html = exportHtml();
      if (!html) {
        post({ type: "error", message: "当前页缺少 .slide 根元素，无法导出" });
        return;
      }
      if (html === lastReportedHtml) return;
      lastReportedHtml = html;
      post({ type: "changed", html: html });
    }, 350);
  }

  function syncZoomLabel() {
    zoom = Math.round(editor.Canvas.getZoom());
    $("we-zoom-label").textContent = zoom + "%";
  }

  function applyZoom(target) {
    var z = Math.max(10, Math.min(250, Math.round(target)));
    editor.Canvas.fitViewport({ gap: 24, zoom: function () { return z; } });
    syncZoomLabel();
    zoom = z;
  }

  function fitZoom() {
    editor.Canvas.fitViewport({ gap: 24 });
    syncZoomLabel();
  }

  function selectedTable() {
    if (!editor) return null;
    var comp = editor.getSelected && editor.getSelected();
    while (comp) {
      var tag = String((comp.get && comp.get("tagName")) || "").toLowerCase();
      var type = String((comp.get && comp.get("type")) || "").toLowerCase();
      if (tag === "table" || type === "table") return comp;
      comp = comp.parent && comp.parent();
    }
    return null;
  }

  function updateTableOps() {
    var box = $("we-tableops");
    if (box) box.style.display = selectedTable() ? "" : "none";
    var imgBtn = $("we-imgpick");
    if (imgBtn) imgBtn.style.display = selectedImage() ? "" : "none";
  }

  function selectedImage() {
    if (!editor) return null;
    var comp = editor.getSelected && editor.getSelected();
    if (!comp) return null;
    var tag = String((comp.get && comp.get("tagName")) || "").toLowerCase();
    var type = String((comp.get && comp.get("type")) || "").toLowerCase();
    if (tag === "img" || type === "image") return comp;
    return null;
  }

  function readFileAsImage(file) {
    return new Promise(function (resolve, reject) {
      if (!file) { resolve(""); return; }
      var reader = new FileReader();
      reader.onerror = function () { reject(new Error("读取图片失败")); };
      reader.onload = function () {
        var dataUrl = String(reader.result || "");
        var img = new window.Image();
        img.onload = function () {
          var w = img.naturalWidth || img.width || 0;
          var h = img.naturalHeight || img.height || 0;
          var maxEdge = 1920;
          var longest = Math.max(w, h);
          var needScale = longest > maxEdge;
          var bigFile = Number(file.size) > 1200 * 1024;
          if (!needScale && !bigFile) { resolve(dataUrl); return; }
          try {
            var scale = Math.min(1, maxEdge / (longest || 1));
            var cw = Math.max(1, Math.round(w * scale));
            var ch = Math.max(1, Math.round(h * scale));
            var canvas = document.createElement("canvas");
            canvas.width = cw; canvas.height = ch;
            var ctx = canvas.getContext("2d");
            ctx.drawImage(img, 0, 0, cw, ch);
            var keepAlpha = /png|webp|gif/i.test(String(file.type || ""));
            var outType = keepAlpha && Number(file.size) <= 2000 * 1024 ? "image/png" : "image/jpeg";
            var out = canvas.toDataURL(outType, outType === "image/jpeg" ? 0.88 : undefined);
            resolve(out && out.length < dataUrl.length ? out : dataUrl);
          } catch (e) {
            resolve(dataUrl);
          }
        };
        img.onerror = function () { resolve(dataUrl); };
        img.src = dataUrl;
      };
      reader.readAsDataURL(file);
    });
  }

  function handleImagePick(ev) {
    var input = ev && ev.target;
    var file = input && input.files && input.files[0];
    if (input) { try { input.value = ""; } catch (e) { /* ignore */ } }
    if (!file) return;
    var comp = selectedImage();
    if (!comp) return;
    readFileAsImage(file).then(function (dataUrl) {
      if (!dataUrl) return;
      var cur = selectedImage() || comp;
      cur.addAttributes({ src: dataUrl });
      post({ type: "info", message: "图片已插入为内嵌 data URL（" + Math.max(1, Math.round(dataUrl.length / 1024)) + " KB）" });
    }).catch(function (e) {
      reportError(e);
    });
  }

  function cellDef(isTh) {
    return isTh
      ? { tagName: "th", content: "表头", style: { "text-align": "left", padding: "16px 22px", "background-color": "#0f3460", color: "#ffffff", "font-size": "30px", "border-bottom": "2px solid #e3e8f2" } }
      : { tagName: "td", content: "新单元格", style: { padding: "14px 22px", "border-bottom": "2px solid #e3e8f2", "font-size": "28px" } };
  }

  function isHeaderRow(tr) {
    var cells = tr.components();
    return !!(cells.length && String(cells.models[0].get("tagName") || "").toLowerCase() === "th");
  }

  function addTableRow() {
    var table = selectedTable();
    if (!table) return;
    var trs = table.find("tr");
    var last = trs[trs.length - 1];
    if (!last) return;
    var host = last.parent();
    if (!host) return;
    var isTh = isHeaderRow(last);
    var cells = [];
    last.components().forEach(function () { cells.push(cellDef(isTh)); });
    host.append({ tagName: "tr", components: cells });
  }

  function addTableCol() {
    var table = selectedTable();
    if (!table) return;
    table.find("tr").forEach(function (tr) {
      tr.append(cellDef(isHeaderRow(tr)));
    });
  }

  function deleteTableRow() {
    var table = selectedTable();
    if (!table) return;
    var trs = table.find("tr");
    if (trs.length <= 1) return;
    trs[trs.length - 1].remove();
  }

  function deleteTableCol() {
    var table = selectedTable();
    if (!table) return;
    var trs = table.find("tr");
    if (!trs.length) return;
    if (trs[0].components().length <= 1) return;
    trs.forEach(function (tr) {
      var cells = tr.components();
      if (cells.length > 1) cells.models[cells.length - 1].remove();
    });
  }

  function handleLoad(payload, opts) {
    if (!editor) {
      measureSlideSize(payload).then(function (size) {
        createEditor(size);
        pendingApply = { payload: payload, opts: opts || {} };
        // If the canvas load event fired before pendingApply was stored, apply now.
        if (canvasReady && pendingApply) {
          var p = pendingApply;
          pendingApply = null;
          applyToCanvas(p.payload, p.opts);
        }
      }).catch(function (e) { reportError(e); });
      return;
    }
    if (!canvasReady) {
      pendingApply = { payload: payload, opts: opts || {} };
      return;
    }
    applyToCanvas(payload, opts || {});
  }

  window.addEventListener("message", function (ev) {
    if (ev.source !== window.parent || ev.origin !== location.origin) return;
    var d = ev.data;
    if (!d || d.source !== MSG_SOURCE) return;
    try {
      if (d.type === "load") {
        handleLoad(d.payload || {}, { keepView: false, reset: true });
      } else if (d.type === "reload") {
        if (editor && canvasReady) applyToCanvas(d.payload || {}, { keepView: true });
        else handleLoad(d.payload || {}, { keepView: false, reset: true });
      } else if (d.type === "export") {
        post({ type: "exported", reqId: d.reqId, html: exportHtml() });
      }
    } catch (e) {
      reportError(e);
    }
  });

  window.addEventListener("error", function (e) {
    reportError(e && (e.error || e.message));
  });
  window.addEventListener("unhandledrejection", function (e) {
    reportError(e && e.reason);
  });

  // Tiny surface for automated tests (the iframe is same-origin with the parent).
  window.__aitiWebEditor = {
    getEditor: function () { return editor; },
    exportHtml: exportHtml,
    apply: function (payload) { handleLoad(payload, { keepView: true }); }
  };

  post({ type: "ready" });
})();
