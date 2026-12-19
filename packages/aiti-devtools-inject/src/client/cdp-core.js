/**
 * cdp-core —— 纯 DOM 的 CDP 命令执行核心（提取公用）
 *
 * 来源：packages/aiti-devtools-inject/src/client/index.js 的 CDP 命令表 + 纯工具函数
 *       （resolveEl/serialize/treeSummary/cleanTextOf/xpathOf/isDbgEl/CSS_WHITELIST/topUrl/stripAitiText/fileLocation）
 * 用途：AI 主窗口 self-exec（M1，xxx/ai）加载本模块，无 launcher/state 依赖即可执行 DOM/CSS/Input/Page/Runtime/Storage/Performance 命令。
 * 约定：注入 client（index.js）保持原 IIFE 不动（21 项自检红线）——此处是同源实现；
 *       若未来注入 client 也切换到此模块，则消除重复（届时 index.js 删除闭包内 CDP 表 + 引用本模块）。
 *
 * 用法：<script src=".../cdp-core.js"></script> → window.__AitiCdpCore.exec(cmd, args) → { ok, result }
 * 状态：无（选区相关命令 clearSelection 降级 no-op；无 eval 开关——默认放行，受调用方边界控制）
 */
(function (global) {
  'use strict';

  // ---------- 纯工具（提取自 index.js，无闭包依赖） ----------
  function topUrl() {
    var isTop = false;
    try { isTop = (window.self === window.top); } catch (e) {}
    if (isTop) { try { return (window.location && window.location.href) || ''; } catch (e) {} }
    try { if (window.top && window.top !== window && window.top.location && window.top.location.href) return window.top.location.href; } catch (e) {}
    try { if (window.parent && window.parent !== window && window.parent.location && window.parent.location.href) return window.parent.location.href; } catch (e) {}
    try { var r = document.referrer || ''; if (r) return r; } catch (e) {}
    try { return (window.location && window.location.href) || ''; } catch (e) {}
    return '';
  }

  function xpathOf(el) {
    if (!el || el.nodeType !== 1) return '';
    if (el.id) return '//*[@id="' + String(el.id).replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"]';
    var parts = [];
    var node = el;
    while (node && node.nodeType === 1) {
      var idx = 1;
      for (var sib = node.previousElementSibling; sib; sib = sib.previousElementSibling) {
        if (sib.tagName === node.tagName) idx++;
      }
      parts.unshift(node.tagName.toLowerCase() + '[' + idx + ']');
      node = node.parentElement;
    }
    return '/' + parts.join('/');
  }

  var CSS_WHITELIST = [
    'display', 'position', 'top', 'left', 'width', 'height',
    'padding', 'margin', 'border', 'borderRadius', 'zIndex',
    'fontFamily', 'fontSize', 'fontWeight', 'lineHeight', 'color', 'textAlign',
    'backgroundColor', 'backgroundImage', 'boxShadow', 'opacity', 'overflow',
    'flexDirection', 'alignItems', 'justifyContent', 'gap',
    'gridTemplateColumns', 'gridTemplateRows',
  ];
  var SKIP_DEFAULTS = { initial: 1, inherit: 1, normal: 1, auto: 1, none: 1, '0px': 1 };
  var AXN_TEXT_MAX = 4000;   // picked elements carry their text body (the AI needs the content, not a 40-char label)
  var AXN_HTML_MAX = 8000;   // raw innerHTML cap for a picked container
  var AXN_PICK_ATTR = 'data-aiti-pick';
  var AXN_PICK_ID = null;


  function isDbgEl(el) {
    if (!el || el.nodeType !== 1) return false;
    try {
      if (el.closest && el.closest('#__dbg_launcher')) return true;
      if (el.id === '__dbg_launcher_css') return true;
      if (el.tagName === 'SCRIPT' || el.tagName === 'STYLE') return true;
      var st = el.style;
      if (st && st.position === 'fixed' && String(st.zIndex) === '2147483646') return true;
    } catch (e) {}
    return false;
  }

  function cleanTextOf(el, max) {
    if (isDbgEl(el)) return '';
    var full = '';
    try { full = (el.innerText || el.textContent || '').trim(); } catch (e) {}
    try {
      if (full) {
        var lr = document.getElementById('__dbg_launcher');
        if (lr && lr !== el && (el === document.body || el === document.documentElement || el.contains(lr))) {
          var lt = (lr.innerText || lr.textContent || '').trim();
          if (lt && full.indexOf(lt) >= 0) {
            full = full.split(lt).join(' ').replace(/\s{2,}/g, ' ').trim();
          }
        }
      }
    } catch (e) {}
    return full.slice(0, max || 512);
  }

  function stripAitiText(s) {
    if (!s || typeof s !== 'string') return s;
    try {
      var lr = document.getElementById('__dbg_launcher');
      if (lr) {
        var lt = (lr.innerText || lr.textContent || '').trim();
        if (lt && s.indexOf(lt) >= 0) s = s.split(lt).join(' ').replace(/\s{2,}/g, ' ').trim();
      }
    } catch (e) {}
    return s;
  }

  function findFiber(el) {
    if (!el) return null;
    var keys = Object.getOwnPropertyNames(el);
    for (var i = 0; i < keys.length; i++) {
      var k = keys[i];
      if (k.indexOf('__reactFiber$') === 0 || k.indexOf('__reactInternalInstance$') === 0) return el[k] || null;
    }
    return null;
  }

  function fileLocation(el) {
    if (!el) return null;
    var loc = null;
    var fiber = findFiber(el);
    if (!fiber) {
      var p = el.parentElement, depth = 0;
      while (p && depth < 5 && !fiber) { fiber = findFiber(p); p = p.parentElement; depth++; }
    }
    if (fiber) {
      var node = fiber;
      var prodComp = null;
      for (var i = 0; node && i < 30; i++) {
        var t = node.elementType || node.type || null;
        if (typeof t === 'string') { prodComp = t; break; }
        if (node._debugSource && node._debugSource.fileName) {
          var fn = node._debugSource.fileName;
          loc = { file: fn.split('/').slice(-2).join('/'), line: node._debugSource.lineNumber, col: node._debugSource.columnNumber };
          break;
        }
        node = node.return;
      }
      if (!loc && prodComp) loc = { component: prodComp };
    }
    return loc;
  }

  function serialize(el, opts) {
    opts = opts || {};
    var out = { tag: el.tagName.toLowerCase() };
    var r = el.getBoundingClientRect();
    var _sx = window.scrollX || document.documentElement.scrollLeft || document.body.scrollLeft || 0;
    var _sy = window.scrollY || document.documentElement.scrollTop || document.body.scrollTop || 0;
    out.rect = { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) };
    out.docRect = { x: Math.round(r.x + _sx), y: Math.round(r.y + _sy), w: out.rect.w, h: out.rect.h };
    out.scroll = { x: _sx, y: _sy };
    if (opts.attrs) {
      out.attributes = {};
      var attrs = el.attributes;
      for (var i = 0; i < attrs.length && i < 30; i++) out.attributes[attrs[i].name] = String(attrs[i].value).slice(0, 200);
    }
    // Pick id: only for explicit picks (page_exec reads must not mutate the page)
    try { if (opts.pick) { var _pick = axnStampPick(el); out.pick = _pick || undefined; } } catch (e) {}
    if (opts.selector !== false) out.selector = out.pick ? ('[' + AXN_PICK_ATTR + '="' + out.pick + '"]') : axnStableSelector(el);
    if (opts.xpath) out.xpath = xpathOf(el);
    if (opts.text) out.text = cleanTextOf(el, AXN_TEXT_MAX);
    if (opts.computed) {
      out.computed = {};
      var cs = getComputedStyle(el);
      CSS_WHITELIST.forEach(function (k) { var v = cs[k]; if (v && !SKIP_DEFAULTS[v]) out.computed[k] = String(v).slice(0, 300); });
    }
    if (opts.semantics !== false) {
      // Pick id + raw markup: the id keeps the element findable across rounds,
      // the markup keeps the picked content intact (no escaping).
      try { if (opts.html) out.html = axnCleanHtml(el, AXN_HTML_MAX) || undefined; } catch (e) {}
      // Semantic fields (role + accessible name) — downstream consumers (inspect describe / AI prompts) need them to act on the element
      var _role = axnRole(el, out.tag);
      out.role = _role || undefined;
      out.name = (_role && !AXN_NO_NAME_ROLE[_role]) ? (axnName(el, _role) || undefined) : undefined;
      var _type = String((el.getAttribute && el.getAttribute('type')) || '').toLowerCase();
      var _ac = String((el.getAttribute && el.getAttribute('autocomplete')) || '').toLowerCase();
      if (_type === 'password' || _ac.indexOf('one-time-code') >= 0 || _ac.indexOf('cc-csc') >= 0) {
        out.pwdMask = true;
        if (out.attributes && out.attributes.value !== undefined) out.attributes.value = '***'; // never leak secrets
      }
    }
    if (opts.framework) out.framework = fileLocation(el);
    out.frame = { src: topUrl(), url: topUrl().slice(0, 200) };
    return out;
  }

  function treeSummary(node, depth) {
    if (!node || depth <= 0) return null;
    if (isDbgEl(node)) return null;
    var out = {
      tag: node.tagName ? node.tagName.toLowerCase() : '#' + node.nodeName,
      id: node.id || undefined,
      cls: (node.className && typeof node.className === 'string') ? node.className.slice(0, 60) : undefined,
    };
    if (node.children && node.children.length) {
      out.children = [];
      for (var i = 0; i < node.children.length && i < 15; i++) {
        var c = treeSummary(node.children[i], depth - 1);
        if (c) out.children.push(c);
      }
      if (node.children.length > 15) out.children.push({ tag: '…+' + (node.children.length - 15) });
    }
    return out;
  }

  // resolveEl：无 state 依赖（self-exec 无选区），仅 selector/xpath
  // ===== snapshot-core begin (shared snippet; parity test: test/dom-snapshot.test.mjs) =====
    // Semantic page snapshot (ego-style): one line per node, `role "name" @N locator →href ="value"`.
    // Refs resolve back to a stable selector, so agents can act without re-querying the DOM.
    var AXN_IMPLICIT_ROLE = {
      h1: 'heading', h2: 'heading', h3: 'heading', h4: 'heading', h5: 'heading', h6: 'heading',
      a: 'link', ul: 'list', ol: 'list', li: 'listitem', nav: 'navigation', main: 'main',
      header: 'banner', footer: 'contentinfo', aside: 'complementary', form: 'form',
      table: 'table', tbody: 'rowgroup', thead: 'rowgroup', tfoot: 'rowgroup', tr: 'row', td: 'cell', th: 'columnheader',
      button: 'button', select: 'combobox', textarea: 'textbox', dialog: 'dialog', summary: 'button',
      fieldset: 'group', details: 'group', article: 'article', figure: 'figure', p: 'paragraph',
    };
    var AXN_SKIP_TAG = { script: 1, style: 1, noscript: 1, template: 1, meta: 1, link: 1, hr: 1, br: 1, wbr: 1, source: 1, track: 1, head: 1, title: 1, base: 1, param: 1, map: 1, area: 1 };
    var AXN_ACTION_ROLE = { link: 1, button: 1, textbox: 1, searchbox: 1, checkbox: 1, radio: 1, combobox: 1, listbox: 1, slider: 1, spinbutton: 1, switch: 1, menuitem: 1, tab: 1, option: 1, treeitem: 1 };
    var AXN_NO_NAME_ROLE = { list: 1, listitem: 1, form: 1, main: 1, navigation: 1, banner: 1, contentinfo: 1, complementary: 1, rowgroup: 1, row: 1, cell: 1, columnheader: 1, group: 1, table: 1, region: 1, article: 1, figure: 1 };
    var AXN_VOLATILE = /^(?::?r[0-9a-z]{1,4}:?$|react-|radix-|mui-|ember\d|ext-gen\d|yui_|:R[0-9a-z]+)/i;
  var AXN_REF_MAX = 400;
    var axnRefMap = {};   // "@3" -> stable selector
    var axnRefKey = {};   // "@3" -> stable key (same as selector today)
    var axnKeyRef = {};   // stable key -> "@3" (refs stay stable across snapshots)
    var axnSeq = 0;
    var axnLast = null;   // { token, lines: { key: text }, order: [key] }
    var axnPrev = null;   // previous snapshot (diff against one round back)

    function axnVolatile(v) {
      var s = String(v == null ? '' : v);
      if (!s || s.length > 80) return true;
      if (AXN_VOLATILE.test(s)) return true;
      if (/[0-9a-f]{8}-[0-9a-f]{4}/i.test(s)) return true;   // uuid
      if (/[0-9a-f]{16,}/i.test(s)) return true;             // long hash
      return false;
    }

    function axnEscapeId(s) {
      try { if (window.CSS && window.CSS.escape) return window.CSS.escape(String(s)); } catch (e) {}
      return String(s).replace(/([^a-zA-Z0-9_-])/g, '\\$1');
    }

    /** Stable-enough selector: id > test hooks > name/aria-label/placeholder > href/type > nth-of-type path. */
    function axnStableSelector(el) {
      var tag = el.tagName ? el.tagName.toLowerCase() : '';
      if (el.id && !axnVolatile(el.id)) return '#' + axnEscapeId(el.id);
      var probes = ['data-testid', 'data-test', 'name', 'aria-label', 'placeholder', 'title', 'href', 'type'];
      for (var i = 0; i < probes.length; i++) {
        var a = probes[i];
        var v = el.getAttribute && el.getAttribute(a);
        if (!v || axnVolatile(v)) continue;
        var q = tag + '[' + a + '="' + String(v).slice(0, 60).replace(/["\\]/g, '\\$&') + '"]';
        try { if (document.querySelectorAll(q).length === 1) return q; } catch (e) {}
      }
      var parts = [], n = el, guard = 0, cand = '';
      while (n && n.nodeType === 1 && guard++ < 10) {
        var t = n.tagName.toLowerCase();
        if (n.id && !axnVolatile(n.id)) { parts.unshift('#' + axnEscapeId(n.id)); break; }
        var idx = 1, sib = n.previousElementSibling;
        while (sib) { if (sib.tagName === n.tagName) idx++; sib = sib.previousElementSibling; }
        parts.unshift(t + (idx > 1 ? ':nth-of-type(' + idx + ')' : ''));
        // Stop at the shortest ancestor chain that is already unique — long html>body>… paths waste context
        cand = parts.join('>');
        try { if (document.querySelectorAll(cand).length === 1) return cand; } catch (e) {}
        n = n.parentElement;
      }
      return cand;
    }

    function axnOwnText(el) {
      var t = '';
      try { t = el.innerText || el.textContent || ''; } catch (e) {}
      return String(t).replace(/\s+/g, ' ').trim();
    }

    /** Accessible name (AccName subset): aria-labelledby > aria-label > native label/alt/placeholder > text. */
    function axnName(el, role) {
      var v = el.getAttribute && el.getAttribute('aria-label');
      if (v && String(v).trim()) return String(v).trim().slice(0, 80);
      var lb = el.getAttribute && el.getAttribute('aria-labelledby');
      if (lb) {
        var ids = String(lb).split(/\s+/), parts = [];
        for (var i = 0; i < ids.length && parts.length < 3; i++) {
          var r = document.getElementById(ids[i]);
          if (r && r !== el) { var tt = axnOwnText(r); if (tt) parts.push(tt.slice(0, 40)); }
        }
        if (parts.length) return parts.join(' ').slice(0, 80);
      }
      var tag = el.tagName ? el.tagName.toLowerCase() : '';
      if (role === 'image') { v = el.getAttribute('alt'); return v ? String(v).trim().slice(0, 80) : ''; }
      if (role === 'textbox' || role === 'searchbox' || role === 'combobox' || role === 'spinbutton' || role === 'checkbox' || role === 'radio') {
        v = el.getAttribute('placeholder');
        if (v && String(v).trim()) return String(v).trim().slice(0, 80);
        if (el.id) {
          try {
            var lab = document.querySelector('label[for="' + axnEscapeId(el.id) + '"]');
            if (lab) { var lt = axnOwnText(lab); if (lt) return lt.slice(0, 80); }
          } catch (e) {}
        }
        try { var wr = el.closest && el.closest('label'); if (wr) { var wt = axnOwnText(wr); if (wt) return wt.slice(0, 80); } } catch (e) {}
        v = el.getAttribute('title'); if (v && String(v).trim()) return String(v).trim().slice(0, 80);
        v = el.getAttribute('name'); if (v && String(v).trim()) return String(v).trim().slice(0, 40);
        return '';
      }
      if (tag === 'input') { v = el.getAttribute('value'); if (v && String(v).trim()) return String(v).trim().slice(0, 80); }
      if (role === 'button' || role === 'link' || role === 'tab' || role === 'menuitem' || role === 'heading' || role === 'option' || role === 'summary' || role === 'paragraph') {
        var own = axnOwnText(el);
        if (own) return own.slice(0, 80);
      }
      if (role === 'dialog' || role === 'alertdialog' || role === 'region') { v = el.getAttribute('title'); return v ? String(v).trim().slice(0, 80) : ''; }
      return '';
    }

    function axnRole(el, tag) {
      var r = el.getAttribute && el.getAttribute('role');
      if (r) { var first = String(r).trim().split(/\s+/)[0]; if (first) return first.toLowerCase(); }
      if (tag === 'input') {
        var t = String((el.getAttribute && el.getAttribute('type')) || 'text').toLowerCase();
        if (t === 'hidden') return null;
        if (t === 'checkbox') return 'checkbox';
        if (t === 'radio') return 'radio';
        if (t === 'submit' || t === 'button' || t === 'reset' || t === 'image' || t === 'file') return 'button';
        if (t === 'range') return 'slider';
        if (t === 'number') return 'spinbutton';
        if (t === 'search') return 'searchbox';
        return 'textbox';
      }
      if (tag === 'select') return el.multiple ? 'listbox' : 'combobox';
      if (tag === 'a') return (el.getAttribute && el.hasAttribute('href')) ? 'link' : null;
      if (tag === 'img') return (el.getAttribute && el.getAttribute('alt') === '') ? null : 'image';
      if (tag === 'textarea') return 'textbox';
      return AXN_IMPLICIT_ROLE[tag] || null;
    }

    function axnVisible(el) {
      if (el.getAttribute && el.getAttribute('aria-hidden') === 'true') return false;
      if (el.checkVisibility) {
        try { if (!el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true })) return false; } catch (e) {}
      } else {
        var cs = null;
        try { cs = getComputedStyle(el); } catch (e) {}
        if (cs && (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0)) return false;
      }
      var r = el.getBoundingClientRect();
      if (!r || (r.width <= 0 && r.height <= 0)) return false;
      return true;
    }

    function axnInViewport(el) {
      var r = el.getBoundingClientRect();
      var w = window.innerWidth || 0, h = window.innerHeight || 0;
      return r.bottom > 0 && r.right > 0 && r.top < h && r.left < w;
    }

    /** Field value with privacy masking (password / OTP / CSC never leave the page). */
    function axnValue(el) {
      var tag = el.tagName ? el.tagName.toLowerCase() : '';
      if (tag !== 'input' && tag !== 'textarea' && tag !== 'select') return '';
      var t = String((el.getAttribute && el.getAttribute('type')) || '').toLowerCase();
      var ac = String((el.getAttribute && el.getAttribute('autocomplete')) || '').toLowerCase();
      if (t === 'password' || t === 'hidden' || ac.indexOf('one-time-code') >= 0 || ac.indexOf('cc-csc') >= 0) return '***';
      var v = el.value;
      if (v === undefined || v === null || v === '') return '';
      v = String(v).replace(/\s+/g, ' ').trim();
      return v.length > 40 ? v.slice(0, 40) + '…' : v;
    }

    /** True when a hit test lands on something above this element (would swallow the click). */
    function axnObstructed(el) {
      try {
        var r = el.getBoundingClientRect();
        var x = r.left + Math.min(r.width / 2, 12), y = r.top + Math.min(r.height / 2, 12);
        if (x < 0 || y < 0 || x > (window.innerWidth || 0) || y > (window.innerHeight || 0)) return false;
        var hit = document.elementFromPoint(x, y);
        if (!hit || hit === el || el.contains(hit)) return false;
        return true;
      } catch (e) { return false; }
    }

    function axnRefFor(key, selector) {
      var existing = axnKeyRef[key];
      if (existing) { axnRefMap[existing] = selector; axnRefKey[existing] = key; return existing; }
      var n = 1;
      while (axnRefMap['@' + n]) n++;
      var ref = '@' + n;
      axnRefMap[ref] = selector; axnRefKey[ref] = key; axnKeyRef[key] = ref;
      var all = Object.keys(axnRefMap);
      if (all.length > AXN_REF_MAX) {
        var drop = all.slice(0, all.length - AXN_REF_MAX);
        for (var i = 0; i < drop.length; i++) {
          var k = axnRefKey[drop[i]];
          delete axnRefMap[drop[i]]; delete axnRefKey[drop[i]];
          if (k) delete axnKeyRef[k];
        }
      }
      return ref;
    }

    function axnResolveRef(ref) {
      var s = String(ref == null ? '' : ref).trim();
      if (!s) return null;
      if (s.charAt(0) !== '@') s = '@' + s;
      var sel = axnRefMap[s];
      if (!sel) return null;
      try { return document.querySelector(sel); } catch (e) { return null; }
    }

      /** Line label: the raw tag, plus the attributes that actually change its meaning (explicit role / input type).
       *  Raw tags beat an ARIA-role table: shorter, zero-drift, and models read HTML natively. */
      function axnTagLabel(el) {
        var tag = el.tagName ? el.tagName.toLowerCase() : '?';
        var role = el.getAttribute && el.getAttribute('role');
        if (role && String(role).trim()) return tag + '[role=' + String(role).trim().split(/\s+/)[0] + ']';
        if (tag === 'input') {
          var t = String((el.getAttribute && el.getAttribute('type')) || '').toLowerCase();
          if (t) return 'input[type=' + t + ']';
        }
        return tag;
      }
      /**
       * Stamp the picked element so later rounds can find it again even when siblings
       * shift: selector becomes [data-aiti-pick="k3f2"]. Only one stamp lives at a time.
       */
      function axnStampPick(el) {
        try {
          if (AXN_PICK_ID) {
            var prev = document.querySelector('[' + AXN_PICK_ATTR + '="' + AXN_PICK_ID + '"]');
            if (prev && prev !== el) prev.removeAttribute(AXN_PICK_ATTR);
          }
          var id = 'k' + Math.random().toString(36).slice(2, 6);
          el.setAttribute(AXN_PICK_ATTR, id);
          AXN_PICK_ID = id;
          return id;
        } catch (e) { return null; }
      }

      /** Element markup as-is (no entity escaping), minus inline styles/handlers and our own UI. */
      function axnCleanHtml(el, max) {
        try {
          if (el.getElementsByTagName && el.getElementsByTagName('*').length > 1500) return ''; // too big to be useful; the text body is still sent
      var clone = el.cloneNode(true);
          var nodes = clone.querySelectorAll('*');
          for (var i = 0; i < nodes.length; i++) {
            var n = nodes[i];
            if (n.id && n.id.indexOf('__dbg') === 0) { n.parentNode && n.parentNode.removeChild(n); continue; }
            var attrs = n.attributes;
            for (var j = attrs.length - 1; j >= 0; j--) {
              var name = attrs[j].name;
              if (name === 'style' || name.indexOf('on') === 0) n.removeAttribute(name);
            }
          }
          var html = clone.innerHTML.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
          return html.length > max ? html.slice(0, max) : html;
        } catch (e) { return ''; }
      }
    function axnChildren(el) {
      var out = [];
      var kids = el.children || [];
      for (var i = 0; i < kids.length; i++) {
        var c = kids[i];
        var t = c.tagName ? c.tagName.toLowerCase() : '';
        if (AXN_SKIP_TAG[t] || isDbgEl(c)) continue;
        out.push(c);
      }
      return out;
    }

    function axnEmit(ctx, depth, line, key) {
      if (ctx.stop || ctx.emitted >= ctx.maxNodes || ctx.chars + line.length + 1 > ctx.maxChars) { ctx.stop = true; ctx.stopped = 1; return false; }
      ctx.lines.push(new Array(depth + 1).join('  ') + line);
      ctx.chars += line.length + depth * 2 + 1;
      ctx.emitted++;
      ctx.map[key] = line;
    ctx.raw[key] = line;
      ctx.order.push(key);
      return true;
    }

    function axnWalk(el, depth, ctx) {
      if (ctx.stop) { ctx.truncated++; return; }
      if (!el || el.nodeType !== 1) return;
      var tag = el.tagName ? el.tagName.toLowerCase() : '';
      if (AXN_SKIP_TAG[tag] || isDbgEl(el)) return;
      ctx.nodes++;
      if (!axnVisible(el)) return;
      if (ctx.viewportOnly && !axnInViewport(el)) return;

      if (tag === 'iframe') {
        var fsrc = el.getAttribute('src') || '';
        var ftitle = el.getAttribute('title') || '';
        var doc = null, cross = false;
        try { doc = el.contentDocument || (el.contentWindow && el.contentWindow.document) || null; } catch (e) { doc = null; cross = true; }
        if (!cross) { try { var _fhref = el.contentWindow && el.contentWindow.location.href; if (_fhref === undefined) cross = true; } catch (e2) { cross = true; } }
        if (!doc) cross = true;
        var fline = 'iframe' + (ftitle ? ' "' + ftitle.slice(0, 60) + '"' : '') + (fsrc ? ' src=' + String(fsrc).slice(0, 100) : '');
        if (cross) fline += ' [cross-origin]';
        axnEmit(ctx, depth, fline, 'iframe|' + fsrc + '|' + depth);
        if (doc && doc.body && ctx.iframes) {
          var fkids = doc.body.children || [];
          for (var fi = 0; fi < fkids.length && !ctx.stop; fi++) axnWalk(fkids[fi], depth + 1, ctx);
        }
        return;
      }

      // A <label> only names its control — the control line already carries that name
      if (tag === 'label') {
        var _for = el.getAttribute('for');
        var _ctl = _for ? document.getElementById(_for) : el.querySelector('input,select,textarea');
        if (_ctl) return;
      }
      var role = axnRole(el, tag);
      var kids = axnChildren(el);
      if (!role) {
        var _own = axnOwnText(el);
    if (!kids.length && _own) { axnEmit(ctx, depth, 'text "' + _own.slice(0, 80).replace(/"/g, "'") + '"', 'text|' + _own.slice(0, 40) + '|' + depth); return; }
    if (kids.length === 1 && !_own) { axnWalk(kids[0], depth, ctx); return; }
        for (var i = 0; i < kids.length && !ctx.stop; i++) axnWalk(kids[i], depth, ctx);
        return;
      }

      var name = AXN_NO_NAME_ROLE[role] ? '' : axnName(el, role);
      var text = axnOwnText(el);

      if (role !== 'text' && AXN_NO_NAME_ROLE[role] === undefined && !name && !AXN_ACTION_ROLE[role] && role !== 'dialog') {
        // Unnamed, non-actionable leaf carries no information
        if (!kids.length) return;
      }
      if (role === 'label') { role = 'text'; name = name || text.slice(0, 80); }
      if (role === 'text' && !name) { for (var _k = 0; _k < kids.length && !ctx.stop; _k++) axnWalk(kids[_k], depth, ctx); return; }

      var actionable = !!AXN_ACTION_ROLE[role];
      var selector = null, ref = '';
      if (actionable || role === 'heading' || role === 'image') {
        selector = axnStableSelector(el);
        ref = axnRefFor(selector, selector);
      }

      var line = (role === 'text') ? 'text' : axnTagLabel(el);
      if (name) line += ' "' + String(name).replace(/"/g, "'") + '"';
      if (ref) line += ' ' + ref;
      if (selector && ref) line += ' ' + selector;
      if (role === 'link') { var href = el.getAttribute('href'); if (href) line += ' →' + String(href).slice(0, 80); }
      var val = axnValue(el);
      if (val && name && String(val) === String(name)) val = '';
      if (val) line += ' ="' + val + '"';
      if (el.disabled === true) line += ' [disabled]';
      if (tag === 'input' && String(el.getAttribute('type') || '').toLowerCase() === 'submit') line += ' [submit]';
      if (actionable) {
        if (ctx.viewportOnly) { var _rr = el.getBoundingClientRect(); if (_rr.width >= 8 && _rr.height >= 8 && axnInViewport(el) && axnObstructed(el)) line += ' [overlay]'; }
        else if (!axnInViewport(el)) line += ' [offscreen]';
      }
      if (!axnEmit(ctx, depth, line, selector || (role + '|' + name + '|' + depth))) return;

      if (actionable || role === 'heading' || role === 'image' || role === 'text' || role === 'paragraph') return;   // leaf-level nodes
      for (var j = 0; j < kids.length && !ctx.stop; j++) axnWalk(kids[j], depth + 1, ctx);
    }

    /**
     * DOM.snapshot — semantic page outline with stable refs.
     * args: { scope:'viewport'|'full'|'subtree', root:'css'|'@ref', maxNodes, maxChars, iframes, since, marks }
     */
    function axnSnapshot(opts) {
      opts = opts || {};
      var t0 = (window.performance && window.performance.now) ? window.performance.now() : Date.now();
      var root = null;
      if (opts.root) {
        root = (String(opts.root).charAt(0) === '@') ? axnResolveRef(opts.root) : null;
        if (!root) { try { root = document.querySelector(String(opts.root)); } catch (e) { root = null; } }
      }
      if (!root) root = document.body;
      var scope = opts.scope === 'full' ? 'full' : (opts.scope === 'subtree' ? 'subtree' : 'viewport');
      var ctx = {
        lines: [], chars: 0, nodes: 0, emitted: 0, truncated: 0, stopped: 0, map: {}, raw: {}, order: [],
        maxNodes: Number(opts.maxNodes) > 0 ? Number(opts.maxNodes) : 250,
        maxChars: Number(opts.maxChars) > 0 ? Number(opts.maxChars) : (scope === 'full' ? 12000 : scope === 'subtree' ? 4000 : 6000),
        viewportOnly: scope === 'viewport',
        iframes: opts.iframes !== false,
      };
      axnWalk(root, 0, ctx);

      var token = 's' + (++axnSeq);
      var refs = {}, used = 0;
      for (var i = 0; i < ctx.order.length; i++) {
        var m = /@(\d+)/.exec(ctx.lines[i] || '');
        if (m) { var rf = '@' + m[1]; if (axnRefMap[rf] && refs[rf] === undefined) { refs[rf] = axnRefMap[rf]; used++; } }
      }
      var head = '# ' + String(document.title || '').slice(0, 120) + ' — ' + String(location.href || '').slice(0, 200) +
        ' · ' + ctx.emitted + '/' + ctx.nodes + ' nodes · scope:' + scope;
      var body = ctx.lines.join('\n');
      if (ctx.stopped) body += ctx.truncated > 0
      ? '\n[+' + ctx.truncated + ' more nodes — narrow with root, lower scope, or raise maxNodes/maxChars]'
      : '\n[budget reached — narrow with root/scope or raise maxNodes/maxChars]';

      var diff = null;
      var prev = null;
      if (opts.since) {
        if (axnLast && String(opts.since) === axnLast.token) prev = axnLast;
        else if (axnPrev && String(opts.since) === axnPrev.token) prev = axnPrev;
      }
      if (prev) {
        var added = [], removed = 0;
        for (var d = 0; d < ctx.order.length; d++) {
          var key = ctx.order[d];
          if (prev.lines[key] !== ctx.raw[key]) added.push('+ ' + ctx.lines[d].replace(/^\s+/, ''));
        }
        for (var oldKey in prev.lines) {
          if (!(oldKey in ctx.map)) removed++;
        }
        diff = { added: added.length, removed: removed };
        body = added.join('\n') + (removed ? '\n[-' + removed + ' nodes gone]' : '');
        if (!added.length) body = '[no visible change]';
      }
      axnPrev = axnLast;
      axnLast = { token: token, lines: ctx.map, order: ctx.order };

      var t1 = (window.performance && window.performance.now) ? window.performance.now() : Date.now();
      return {
        text: head + '\n' + body,
        refs: refs,
        token: token,
        stats: { nodes: ctx.nodes, emitted: ctx.emitted, chars: (head + body).length, truncated: ctx.truncated, ms: Math.round(t1 - t0), refs: used },
        diff: diff,
      };
    }
    // ===== snapshot-core end =====

  function resolveEl(args) {
    var el = null;
    if (args && args.ref) {
      el = axnResolveRef(args.ref);
      if (!el) throw new Error('ref not found: ' + args.ref + ' (run DOM.snapshot again — refs reset when the document changes)');
    }
    if (!el && args && args.selector) {
      var sel = String(args.selector).trim();
      if (sel.charAt(0) === '@') {
        el = axnResolveRef(sel);
        if (!el) throw new Error('ref not found: ' + sel + ' (run DOM.snapshot again — refs reset when the document changes)');
      } else { try { el = document.querySelector(args.selector); } catch (e) {} }
    }
    if (!el && args && args.xpath) {
      try {
        var r = document.evaluate(args.xpath, document, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null);
        el = r.singleNodeValue;
      } catch (e) {}
    }
    return (el && isDbgEl(el)) ? null : el;
  }

  var EXCLUDED_PROPS = {
    constructor: 1, '__proto__': 1, 'prototype': 1, 'innerHTML': 1, 'outerHTML': 1,
    'hasOwnProperty': 1, 'isPrototypeOf': 1, 'propertyIsEnumerable': 1, 'toString': 1,
    'valueOf': 1, 'toLocaleString': 1, 'onclick': 1, 'onmouseover': 1, 'onload': 1,
  };

  // ---------- 写入可编辑元素：React 兼容“真实键入”（等价 CDP Input.insertText） ----------
  // contenteditable（富文本/<p> 可编辑块）→ focus + 光标定位 + document.execCommand('insertText')
  // input/textarea → 原生原型 value setter（React 受控 value tracker 同步）+ input/change；select → 设值 + change
  // replace=true 清空现有内容再写入（setValue/type 语义），false 仅光标处插入（insertText 语义）
  function writeEditable(el, text, replace) {
    if (!el) return { ok: false, error: 'no element', tag: null };
    var value = String(text == null ? '' : text);
    var isCE = el.isContentEditable || (el.tagName !== 'INPUT' && el.tagName !== 'TEXTAREA' && el.tagName !== 'SELECT' && el.hasAttribute && el.hasAttribute('contenteditable'));
    if (isCE) {
      try { el.focus(); } catch (e) {}
      try {
        var sel = window.getSelection();
        if (sel) {
          var range = document.createRange();
          range.selectNodeContents(el);
          if (!replace) range.collapse(false);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      } catch (e) {}
      var done = false;
      try { done = document.execCommand('insertText', false, value); } catch (e) {}
      if (!done) {
        try { el.textContent = value; } catch (e) {}
        try { el.dispatchEvent(new InputEvent('input', { bubbles: true, data: value, inputType: 'insertText' })); }
        catch (e) { try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e2) {} }
      }
      return { ok: true, editable: true, value: (el.innerText != null ? el.innerText : el.textContent || '') };
    }
    if (el.tagName === 'TEXTAREA' || el.tagName === 'INPUT') {
      try { el.focus(); } catch (e) {}
      var proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
      var desc = Object.getOwnPropertyDescriptor(proto, 'value');
      try { if (desc && desc.set) desc.set.call(el, value); else el.value = value; } catch (e) { try { el.value = value; } catch (e2) {} }
      try { el.dispatchEvent(new Event('input', { bubbles: true })); } catch (e) {}
      try { el.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) {}
      return { ok: true, editable: false, value: el.value };
    }
    if (el.tagName === 'SELECT') {
      try { el.value = value; } catch (e) {}
      try { el.dispatchEvent(new Event('change', { bubbles: true })); } catch (e) {}
      return { ok: true, editable: false, value: el.value };
    }
    return { ok: false, error: 'not an editable element（目标非 input/textarea/select/contenteditable）', tag: el.tagName || null };
  }

  // ---------- CDP 命令表（提取自 index.js，选区/手势相关降级） ----------
  var CDP = {
    DOM: {
      querySelector: function (args) {
        var el = resolveEl(args);
        return el ? serialize(el, { attrs: 1, xpath: 1, text: 1, computed: 1, framework: 1, pick: !!(args && args.pick), html: !!(args && args.html) }) : null;
      },
      querySelectorAll: function (args) {
        if (!args || !args.selector) return [];
        var els = document.querySelectorAll(args.selector);
        var out = [];
        for (var i = 0; i < els.length && out.length < 20; i++) {
          if (isDbgEl(els[i])) continue;
          out.push({ tag: els[i].tagName.toLowerCase(), id: els[i].id, cls: els[i].className && String(els[i].className).slice(0, 60), text: cleanTextOf(els[i], 80), xpath: xpathOf(els[i]) });
        }
        return out;
      },
      getBoxModel: function (args) {
        var el = resolveEl(args);
        if (!el) return null;
        var r = el.getBoundingClientRect();
        var cs = getComputedStyle(el);
        return { content: [r.x, r.y, r.width, r.height], right: r.right, bottom: r.bottom, padding: cs.padding, margin: cs.margin, borderWidth: cs.borderWidth, scroll: { x: el.scrollLeft, y: el.scrollTop } };
      },
      getOuterHTML: function (args) { var el = resolveEl(args); return el ? el.outerHTML.slice(0, 8000) : null; },
      getInnerText: function (args) { var el = resolveEl(args); return el ? cleanTextOf(el, 2000) : null; },
      removeNode: function (args) { var el = resolveEl(args); if (!el || !el.parentNode) return false; el.remove(); return true; },
      setAttribute: function (args) { var el = resolveEl(args); if (!el) return false; el.setAttribute(args.name, String(args.value)); return true; },
      removeAttribute: function (args) { var el = resolveEl(args); if (!el) return false; el.removeAttribute(args.name); return true; },
      clearSelection: function () { return true; }, // 无选区状态（self-exec），no-op
      getDocument: function (args) { return treeSummary(document.body, (args && args.depth) || 3); },
      snapshot: function (args) { return axnSnapshot(args || {}); }, // semantic outline + stable refs
    },
    CSS: {
      getComputedStyle: function (args) {
        var el = resolveEl(args);
        if (!el) return null;
        var cs = getComputedStyle(el);
        var out = {};
        var props = (args && args.properties) ? String(args.properties).split(',') : CSS_WHITELIST;
        props.forEach(function (k) { if (cs[k] !== undefined) out[k] = String(cs[k]).slice(0, 300); });
        return out;
      },
      getMatchedRules: function (args) {
        var el = resolveEl(args);
        if (!el) return [];
        var out = [];
        for (var i = 0; i < document.styleSheets.length; i++) {
          var ss = document.styleSheets[i];
          var rules;
          try { rules = ss.cssRules || ss.rules; } catch (e) { continue; }
          if (!rules) continue;
          for (var j = 0; j < rules.length; j++) {
            var rule = rules[j];
            if (rule.selectorText && el.matches) {
              var matched = false;
              try { matched = el.matches(rule.selectorText); } catch (e) {}
              if (matched) out.push({ selector: rule.selectorText, cssText: rule.style ? rule.style.cssText.slice(0, 500) : '', source: (ss.href || 'inline').split('/').pop() });
            }
          }
        }
        return out.slice(0, 20);
      },
      setStyle: function (args) {
        var el = resolveEl(args);
        if (!el) return false;
        var styles = (args && args.styles) || {};
        Object.keys(styles).forEach(function (k) { el.style[k] = String(styles[k]); });
        return serialize(el, { computed: 1 }).computed;
      },
      listStyleSheets: function () {
        var out = [];
        for (var i = 0; i < document.styleSheets.length; i++) {
          var ss = document.styleSheets[i];
          var count = -1;
          try { count = ss.cssRules ? ss.cssRules.length : 0; } catch (e) {}
          out.push({ index: i, href: ss.href || '(inline)', rules: count });
        }
        return out;
      },
      getStyleSheetText: function (args) {
        try {
          var ss = document.styleSheets[args.index];
          if (!ss || !ss.cssRules) return null;
          var parts = [];
          for (var i = 0; i < ss.cssRules.length; i++) parts.push(ss.cssRules[i].cssText);
          return parts.join('\n').slice(0, 8000);
        } catch (e) { return null; }
      },
    },
    Input: {
      click: function (args) { var el = resolveEl(args); if (!el) return false; el.click(); return true; },
      hover: function (args) {
        var el = resolveEl(args); if (!el) return false;
        el.dispatchEvent(new MouseEvent('mouseover', { bubbles: true }));
        el.dispatchEvent(new MouseEvent('mouseenter', { bubbles: false }));
        return true;
      },
      focus: function (args) { var el = resolveEl(args); if (!el) return false; el.focus(); return true; },
      blur: function (args) { var el = resolveEl(args); if (!el) return false; el.blur(); return true; },
      setValue: function (args) {
        var el = resolveEl(args); if (!el) return { ok: false, error: '元素未定位' };
        var r = writeEditable(el, (args && args.value !== undefined) ? args.value : '', true);
        return { ok: r.ok, editable: !!r.editable, value: r.value, error: r.error };
      },
      type: function (args) {
        var el = resolveEl(args); if (!el) return { ok: false, error: '元素未定位' };
        var text = (args && args.text !== undefined) ? String(args.text) : '';
        var r = writeEditable(el, text, true);
        return { ok: r.ok, editable: !!r.editable, value: r.value, len: text.length, error: r.error };
      },
      // 对齐 CDP Input.insertText：在光标处插入文本（不替换已有内容）——React 受控/富文本通用
      insertText: function (args) {
        var el = resolveEl(args) || document.activeElement;
        var text = (args && args.text !== undefined) ? String(args.text) : '';
        var r = writeEditable(el, text, false);
        return { ok: r.ok, editable: !!r.editable, value: r.value, error: r.error };
      },
      keyPress: function (args) {
        var el = resolveEl(args) || document.activeElement;
        if (!el) return false;
        var opts = { key: args.key || 'Enter', code: args.code || '', bubbles: true, cancelable: true };
        el.dispatchEvent(new KeyboardEvent('keydown', opts));
        el.dispatchEvent(new KeyboardEvent('keyup', opts));
        return true;
      },
    },
    Page: {
      getMeta: function () {
        return { url: topUrl().slice(0, 2000), title: document.title, readyState: document.readyState, referrer: document.referrer.slice(0, 500), ua: navigator.userAgent.slice(0, 200) };
      },
      scrollTo: function (args) {
        window.scrollTo({ top: (args && args.top) || 0, left: (args && args.left) || 0, behavior: (args && args.behavior) || 'auto' });
        return { top: window.scrollY, left: window.scrollX };
      },
      scrollIntoView: function (args) {
        var el = resolveEl(args); if (!el) return false;
        el.scrollIntoView({ block: 'center', inline: 'nearest', behavior: (args && args.smooth) ? 'smooth' : 'auto' });
        return true;
      },
      reload: function () { location.reload(); return true; },
      navigate: function (args) { if (args && args.url) location.href = args.url; return true; },
      captureScreenshot: function () {
        // 旧 getDisplayMedia 直连截屏已下线（无手势必被浏览器拒，且与 launcher 截屏卡重复）——
        // Page.captureScreenshot 统一由 launcher 截屏卡流程接管（意图说明→可先调整页面→预览确认）
        return Promise.resolve({ error: 'Page.captureScreenshot 已由 launcher 截屏卡接管（意图说明→调整页面→预览确认），此直连路径已停用' });
      },
      getFrameTree: function () {
        function walk(win, path) {
          var doc = null, frames = [];
          try { doc = win.document; } catch (e) {}
          if (doc) {
            var ifr = doc.querySelectorAll('iframe, frame');
            for (var i = 0; i < ifr.length; i++) {
              var f = ifr[i];
              var info = { id: path + '/' + i, name: f.name || '', src: f.src || f.getAttribute('src') || '', title: f.title || '' };
              try {
                info.sameOrigin = true;
                info.url = f.contentWindow.location.href.slice(0, 500);
                try { info.title = f.contentDocument.title; } catch (e2) {}
                try { info.readyState = f.contentDocument.readyState; } catch (e2) {}
                var sub = walk(f.contentWindow, info.id);
                if (sub && sub.length) info.childFrames = sub;
              } catch (e2) { info.sameOrigin = false; }
              frames.push(info);
            }
          }
          return frames;
        }
        return { frameTree: { id: 'frame', url: topUrl().slice(0, 500), title: document.title, readyState: document.readyState, sameOrigin: true, childFrames: walk(window, 'frame') } };
      },
    },
    Runtime: {
      evaluate: function (args) {
        // contextId：进 iframe 上下文执行（同域）
        var targetWin = null;
        if (args && args.contextId) {
          var _ifrs = document.querySelectorAll('iframe, frame');
          var _idx = Number(args.contextId) - 1;
          if (_idx < 0 || _idx >= _ifrs.length) return { error: 'contextId ' + args.contextId + ' 越界' };
          targetWin = _ifrs[_idx].contentWindow;
        }
        try {
          var val = targetWin ? targetWin.eval(String(args.expression)) : eval(String(args.expression));
          if (args && args.awaitPromise && val && typeof val.then === 'function') {
            return val.then(function (v) {
              var out = { type: typeof v, value: (typeof v === 'string' ? stripAitiText(v).slice(0, 2000) : v), awaited: true };
              return out;
            }).catch(function (e) { return { error: String((e && e.message) || e) }; });
          }
          if (val && typeof val.then === 'function') {
            return { type: 'promise', isPromise: true, value: 'Promise（如需最终结果传 awaitPromise: true）' };
          }
          return { type: typeof val, value: (typeof val === 'string' ? stripAitiText(val).slice(0, 2000) : val) };
        } catch (e) { return { error: String((e && e.message) || e) }; }
      },
      fetch: function (args) {
        if (!args || !args.url) return { error: '需要 url' };
        var url = args.url, init = args.init || {};
        return window.fetch(url, init).then(function (res) {
          return res.text().then(function (text) {
            return { status: res.status, ok: res.ok, url: String(res.url || url).slice(0, 300), text: text.slice(0, 2000) };
          });
        }).catch(function (e) { return { error: String((e && e.message) || e) }; });
      },
      getProperties: function (args) {
        var el = resolveEl(args);
        if (!el) return null;
        var out = {};
        var names = Object.getOwnPropertyNames(el);
        for (var i = 0; i < names.length && i < 30; i++) {
          var n = names[i];
          if (EXCLUDED_PROPS[n]) continue;
          try {
            var v = el[n];
            out[n] = (typeof v === 'function') ? '[function]' : ((typeof v === 'object' && v !== null) ? '[object]' : String(v).slice(0, 100));
          } catch (e) { out[n] = '[unreadable]'; }
        }
        return out;
      },
    },
    Storage: {
      localStorageGet: function (args) { try { return { key: args.key, value: localStorage.getItem(args.key) }; } catch (e) { return { error: String(e.message) }; } },
      localStorageSet: function (args) { try { localStorage.setItem(args.key, String(args.value)); return true; } catch (e) { return { error: String(e.message) }; } },
      localStorageClear: function () { try { localStorage.clear(); return true; } catch (e) { return { error: String(e.message) }; } },
      sessionStorageGet: function (args) { try { return { key: args.key, value: sessionStorage.getItem(args.key) }; } catch (e) { return { error: String(e.message) }; } },
      cookies: function () { try { return document.cookie.slice(0, 2000); } catch (e) { return ''; } },
    },
    Performance: {
      getEntries: function (args) {
        var n = (args && args.count) ? args.count : 10;
        try {
          return performance.getEntriesByType('resource').slice(-n).map(function (e) {
            return { name: e.name.slice(0, 200), type: e.initiatorType, duration: Math.round(e.duration), size: e.transferSize || e.encodedBodySize || 0 };
          });
        } catch (err) { return []; }
      },
    },
    // 浏览器受限操作：self-exec 直连大多被浏览器拦截（需用户手势）——报错文本引导重试
    Browser: {
      copy: function (args) {
        return navigator.clipboard.writeText(String(args.text || '')).then(
          function () { return { copied: true }; },
          function (e) { return { error: '剪贴板被浏览器拦截（需要用户手势）：' + String((e && e.message) || e) }; }
        );
      },
      download: function (args) {
        var a = document.createElement('a');
        a.href = args.dataUrl || ('data:text/plain,' + encodeURIComponent(String(args.text || '')));
        a.download = args.name || 'dbg-download.txt';
        document.body.appendChild(a);
        a.click();
        a.remove();
        return { downloaded: a.download };
      },
      openWindow: function (args) {
        var w = window.open(args.url || 'about:blank', '_blank');
        return w ? { opened: true } : { error: '弹窗被浏览器拦截（需要用户手势）' };
      },
      paste: function () {
        if (!(navigator.clipboard && navigator.clipboard.readText)) return Promise.resolve({ error: '当前浏览器不支持剪贴板读取' });
        return navigator.clipboard.readText().then(
          function (t) { return { text: String(t || '').slice(0, 100000) }; },
          function (e) { return { error: '剪贴板读取被拒（无用户手势/未授权）' }; }
        );
      },
      pickFile: function () { return Promise.resolve({ error: '文件选择器需用户手势（直连路径不可用）' }); },
      share: function () {
        if (!navigator.share) return Promise.resolve({ error: '当前浏览器不支持 Web Share' });
        return Promise.resolve({ error: '分享需用户手势（直连路径不可用）' });
      },
      fullscreen: function (args) {
        var el = resolveEl(args) || document.documentElement;
        var p = el.requestFullscreen && el.requestFullscreen();
        if (!p) return { error: '不支持全屏' };
        return p.then(function () { return { fullscreen: true }; }, function (e) { return { error: '全屏被浏览器拦截：' + String((e && e.message) || e) }; });
      },
      play: function (args) {
        var el = resolveEl(args);
        if (!el || !el.play) return { error: '未找到可播放元素' };
        return el.play().then(
          function () { return { playing: true }; },
          function (e) { return { error: '自动播放被浏览器拦截（需要用户手势）：' + String((e && e.message) || e) }; }
        );
      },
    },
  };

  var CMD_ALIASES = {
    getInfo: 'DOM.querySelector',
    highlight: 'DOM.querySelector',
    scrollIntoView: 'Page.scrollIntoView',
  };

  /** 执行一条 CDP 命令：cmd 如 'Runtime.evaluate'；返回 { ok, result }（result 可能为 Promise，调用方 await） */
  function exec(cmd, args) {
    var c = CMD_ALIASES[cmd] || cmd;
    var dot = String(c).indexOf('.');
    var domain = dot > 0 ? c.slice(0, dot) : '';
    var method = dot > 0 ? c.slice(dot + 1) : '';
    var handler = CDP[domain] && CDP[domain][method];
    if (!handler) return { ok: false, result: { error: 'unknown command: ' + cmd + '（可用域：DOM/CSS/Input/Page/Runtime/Storage/Performance/Browser）' } };
    try {
      return { ok: true, result: handler(args || {}) };
    } catch (err) {
      return { ok: false, result: { error: String((err && err.message) || err) } };
    }
  }

  global.__AitiCdpCore = { exec: exec, CDP: CDP, version: '0.1.0' };
})(typeof window !== 'undefined' ? window : globalThis);