/**
 * aiti-devtools 宿主协议层（浏览器端模块，公共库 aiti-devtools-core）
 *
 * AI 窗 ↔ launcher（页面宿主）的 postMessage 协议统一实现，无 UI 依赖：
 *   - aiHost/postToHost：parent/opener 检测 + 发消息
 *   - 协议分发：dbg_ai_boot / dbg_ai_element / dbg_ai_error / dbg_user_message / dbg_ai_inspect_on/off
 *   - 候选状态：元素/错误/异步作答 → [元素N]/[回答N]/[错误N] 占位符（localStorage 持久化 + 去重 + ack）
 *   - 发送文本：候选 → AI 易读描述（describeText，适配端可覆盖）
 *
 * 适配端（aiti-client.mjs / cockpit 等）只负责：
 *   - 渲染（候选区 / 消息框 / 输入框 slot）
 *   - 占位符插入方式（React textarea setter / 普通 input）
 *   - describe/brief/detailRows 覆盖（自定义发送描述，默认已是全量版）
 *
 * 描述公共库（唯一来源，适配端直接用 hp.*，勿复制）：
 *   describe(el, sourcePageId)  候选 → AI 易读发送描述（tag/尺寸/xpath/selector/class/id/aria/样式/框架/调用处/pageId/url）
 *   brief(el)                   候选区紧凑显示（tag/text/调用处）
 *   detailRows(el, sourcePageId) 详情页 [k,v] 行数组
 *   filterPayload(el)           结构化 payload（agent 收 elements 数据，按 include 筛选）
 *   clipUrl(u, max)             URL 裁剪（去 hash、query 前 2 参、限长）
 *   stripFromText(text, items)  从文本摘掉占位符
 *
 * 用法：
 *   <script src="./host-protocol.js"></script>
 *   <script>
 *     const hp = window.AitiHostProtocol.create({
 *       onPicked: (list) => { /* 候选变化 → 渲染 *\/ },
 *       onBoot: (t) => { /* 目标页变化 *\/ },
 *       onHostMsg: (kind, text, meta) => { /* 消息流 *\/ },
 *       onInspect: (on) => {},
 *       insertPlaceholder: (el) => { /* 把 el.tag 插入输入框（默认 textarea/input） *\/ },
 *       describe: (el) => { /* 候选 → 发送文本（默认基础版） *\/ },
 *     });
 *     hp.sendReady();                        // 握手（launcher flush boot/候选 + 探测）
 *     hp.getPicked();                        // 当前候选
 *     hp.describeAll();                      // 全部候选的发送文本（preSend 用）
 *     hp.stripFromText(text, items);         // 从文本摘掉占位符
 *   </script>
 */
(function (global) {
  'use strict';

  /**
   * UA / client-hint parsing — browser + OS + form factor.
   *
   * ⛔ Do NOT go back to a single leftmost-match regex like /(EdgA?|Chrome|Firefox|OPR|Safari|Edge)\/(\d+)/:
   *    Chromium derivatives (Edge/Opera/Samsung/Yandex/Vivaldi/DuckDuckGo…) embed `Chrome/<v>` BEFORE their
   *    own token and regex alternation is position-ordered, not priority-ordered — that exact bug reported
   *    `Edge 157` as `Chrome 157` (UA "…Chrome/157.0.0.0 Safari/537.36 Edg/157.0.0.0").
   *
   * Order: navigator.userAgentData.brands (UA-CH, secure contexts; explicit Edge/Opera/Brave/… brands) →
   * ordered distinctive-token table (most specific first) → plain Chrome/Firefox/Safari tail.
   *
   * ⚠ Keep in sync with packages/aiti-devtools-core/src/ua-parse.js (node/bridge copy). test/ua-parse.test.mjs
   *   runs both implementations over the same corpus and fails on any drift.
   */
  var UA_BRAND_NAMES = [
    [/Microsoft Edge/i, 'Edge'],
    [/Opera|Opera GX/i, 'Opera'],
    [/Brave/i, 'Brave'],
    [/Vivaldi/i, 'Vivaldi'],
    [/Samsung Internet/i, 'Samsung Internet'],
    [/YaBrowser|Yandex/i, 'Yandex'],
    [/DuckDuckGo/i, 'DuckDuckGo'],
    [/Google Chrome/i, 'Chrome'],
    [/Chromium/i, 'Chromium'],
  ];
  var UA_TOKENS = [
    ['EdgiOS', 'Edge'], ['EdgA', 'Edge'], ['Edg', 'Edge'], ['Edge', 'Edge'],
    ['OPiOS', 'Opera'], ['OPR', 'Opera'],
    ['SamsungBrowser', 'Samsung Internet'], ['YaBrowser', 'Yandex'], ['Vivaldi', 'Vivaldi'],
    ['DuckDuckGo', 'DuckDuckGo'], ['Whale', 'Whale'], ['Electron', 'Electron'],
    ['FxiOS', 'Firefox'], ['Firefox', 'Firefox'], ['CriOS', 'Chrome'], ['Chrome', 'Chrome'],
  ];
  var UA_VERSION_TOKENS = {
    Edge: ['Edg', 'EdgA', 'EdgiOS', 'Edge'], Opera: ['OPR', 'OPiOS'],
    'Samsung Internet': ['SamsungBrowser'], Yandex: ['YaBrowser'], Vivaldi: ['Vivaldi'],
    DuckDuckGo: ['DuckDuckGo'], Whale: ['Whale'], Electron: ['Electron'],
    Firefox: ['Firefox', 'FxiOS'], Chrome: ['Chrome', 'CriOS'],
  };
  function uaTokenVersion(ua, tokens) {
    for (var i = 0; i < (tokens || []).length; i++) {
      var t = tokens[i];
      var at = ua.indexOf(t + '/');
      if (at < 0) continue;
      var m = ua.slice(at + t.length + 1).match(/^[\d.]+/);
      if (m) return m[0];
    }
    return '';
  }
  function uaParse(ua, nav) {
    var s = String(ua || '');
    var out = { browser: '?', version: '', os: '?', osVer: '', deviceType: 'desktop', mobile: false, source: '' };
    // ---- browser: UA-CH first ----
    try {
      var brands = nav && nav.userAgentData && nav.userAgentData.brands && nav.userAgentData.brands.length ? nav.userAgentData.brands : null;
      if (brands) {
        for (var bi = 0; bi < UA_BRAND_NAMES.length; bi++) {
          var re = UA_BRAND_NAMES[bi][0], name = UA_BRAND_NAMES[bi][1], hit = null;
          for (var bj = 0; bj < brands.length; bj++) { if (brands[bj] && re.test(String(brands[bj].brand))) { hit = brands[bj]; break; } }
          if (!hit) continue;
          out.browser = name;
          out.version = String(hit.version || '');
          out.source = 'ua-ch';
          break;
        }
        if (out.browser !== '?' && out.browser !== 'Chromium') {
          var full = uaTokenVersion(s, UA_VERSION_TOKENS[out.browser]);
          if (full) out.version = full;
        }
      }
    } catch (e) {}
    // ---- browser: UA-string fallback / refinement of a generic UA-CH 'Chromium' ----
    if (out.browser === '?' || out.browser === 'Chromium') {
      for (var ti = 0; ti < UA_TOKENS.length; ti++) {
        var tok = UA_TOKENS[ti][0];
        if (s.indexOf(tok + '/') < 0) continue;
        out.browser = UA_TOKENS[ti][1];
        out.version = uaTokenVersion(s, UA_VERSION_TOKENS[out.browser]);
        if (!out.source) out.source = 'ua-string';
        break;
      }
      if (out.browser === '?') {
        var vm = s.match(/Version\/([\d.]+).*Safari/);
        if (vm) { out.browser = 'Safari'; out.version = vm[1]; out.source = 'ua-string'; }
        else if (/MSIE|Trident/.test(s)) { out.browser = 'IE'; var mi = s.match(/rv:([\d.]+)/); out.version = mi ? mi[1] : ''; out.source = 'ua-string'; }
      }
    }
    // ---- OS ----
    var ipadLike = false;
    try {
      var touch = nav && typeof nav.maxTouchPoints === 'number' ? nav.maxTouchPoints : 0;
      // iPadOS 13+ masquerades as desktop Safari (Macintosh); touch points are the only reliable tell.
      ipadLike = touch > 1 && /Mac OS X/.test(s) && !/Chrome|CriOS|Firefox|FxiOS|Edg|OPR/.test(s);
      if (/Windows Phone/.test(s)) { out.os = 'Windows Phone'; }
      else if (/Windows NT/.test(s)) {
        out.os = 'Windows';
        out.osVer = /Windows NT 10\.0/.test(s) ? '10/11' : /Windows NT 6\.[123]/.test(s) ? '7/8' : '10/11';
      } else if (/iPhone|iPad|iPod/.test(s)) {
        out.os = 'iOS'; var im = s.match(/OS (\d+[_\d]*)/); out.osVer = im ? im[1].replace(/_/g, '.') : '';
      } else if (/Android/.test(s)) {
        out.os = 'Android'; var am = s.match(/Android ([\d.]+)/); out.osVer = am ? am[1] : '';
      } else if (/CrOS/.test(s)) {
        out.os = 'ChromeOS';
      } else if (ipadLike) {
        out.os = 'iOS'; out.osVer = '';
      } else if (/Mac OS X/.test(s)) {
        out.os = 'macOS'; var mm = s.match(/Mac OS X ([\d_.]+)/); out.osVer = mm ? mm[1].replace(/_/g, '.') : '';
      } else if (/Linux|X11/.test(s)) {
        out.os = 'Linux';
      }
    } catch (e) {}
    // ---- form factor ----
    out.mobile = /Android|iPhone|iPod|Mobile|Windows Phone|IEMobile/i.test(s) || (out.os === 'iOS' && /iPhone|iPod/.test(s));
    var tablet = /iPad|Tablet|Silk|PlayBook/i.test(s) || (/Android/i.test(s) && !/Mobile/i.test(s)) || ipadLike;
    out.deviceType = tablet ? 'tablet' : out.mobile ? 'mobile' : 'desktop';
    return out;
  }

  function createHostProtocol(handlers) {
    var h = handlers || {};
    // 候选持久化 key：按 AI 窗实例分（B5）——内嵌 iframe 与 ⧉ 独立窗同开时不再互相覆盖 localStorage
    // （旧版全局 '__aiti_picked' 只见最后写入方）。getAiInstanceId 稳定（localStorage 按 session 参数
    // 分 key 持久化，刷新/重连不变），函数声明提升使此处可用。
    var PICKED_KEY_BASE = '__aiti_picked';
    function pickedKey() {
      try { var iid = getAiInstanceId(); return iid ? PICKED_KEY_BASE + '@' + iid : PICKED_KEY_BASE; } catch (e) { return PICKED_KEY_BASE; }
    }

    // ---------------- 候选状态（元素/错误/异步作答 → [元素N]/[回答N]/[错误N]） ----------------
    // 清除记录持久化（同实例分 key）：AI 窗刷新/热重载重建 hp 后内存 Map 清零，而宿主侧
    // picksPendingElements 不受 AI 窗刷新影响——其 1.5s 定时重发的迟到 dbg_ai_element 会在刷新后
    // 把已清除/已发送的候选复活回输入框。持久化后刷新不丢清除记录；上限 50 条防膨胀（按时刻裁最老）。
    function dismissedKey() {
      try { var iid = getAiInstanceId(); return (iid ? PICKED_KEY_BASE + '@' + iid : PICKED_KEY_BASE) + '@dismissed'; } catch (e) { return PICKED_KEY_BASE + '@dismissed'; }
    }
    function saveDismissed() {
      try {
        var entries = Array.from(dismissedElFps.entries()).sort(function (a, b) { return a[1] - b[1]; }).slice(-50);
        var obj = {};
        entries.forEach(function (e2) { obj[e2[0]] = e2[1]; });
        global.localStorage.setItem(dismissedKey(), JSON.stringify(obj));
      } catch (e) {}
    }
    function loadDismissed() {
      try {
        var obj = JSON.parse(global.localStorage.getItem(dismissedKey())) || {};
        Object.keys(obj).forEach(function (k) { dismissedElFps.set(String(k), Number(obj[k]) || 0); });
      } catch (e) {}
    }
    // 恢复：localStorage 持久化（key=同域同键），AI 窗刷新/重开后 create 即恢复候选（此前 load() 是
    // 死代码从未调用——刷新即丢全部候选，宿主重发仅覆盖错误/元素重发在途的）。恢复走 setPicked：
    // 触发 onPicked（适配端 syncPicked → 上报 host）+ 重新编号。已清除候选靠 dismissed 指纹（已持久化）拦截恢复。
    // ---- Placeholder labels (i18n) ----
    // Tags are data markers persisted in drafts and localStorage, so GENERATION follows the
    // AI-window UI language while PARSING accepts every language variant (a draft written under
    // another locale must keep resolving). Defined before the restore below (setPicked → deriveTags
    // runs during create). Keep PH_SRC in sync with packages/aiti-devtools-core/src/send-rewrite.ts
    // and extensions/aiti-devtools/client/src/aiti-client.mjs.
    var PH_WORDS = { zh: { el: '元素', ans: '回答', err: '错误' }, en: { el: 'Element', ans: 'Answer', err: 'Error' } };
    function phLang() {
      try {
        var host = global.localStorage && global.localStorage.getItem('pi-locale');
        if (host) return /^zh/i.test(host) ? 'zh' : 'en'; // pi-web UI language is authoritative
      } catch (e) {}
      try {
        var saved = global.localStorage && global.localStorage.getItem('__dbg_lang');
        if (saved === 'zh' || saved === 'en') return saved; // launcher override (standalone windows)
      } catch (e) {}
      try {
        var docLang = global.document && global.document.documentElement && global.document.documentElement.lang;
        if (docLang) return /^zh/i.test(docLang) ? 'zh' : 'en';
      } catch (e) {}
      try {
        var nav = String((global.navigator && (global.navigator.language || global.navigator.userLanguage)) || '');
        if (nav) return /^zh/i.test(nav) ? 'zh' : 'en';
      } catch (e) {}
      return 'en';
    }
    function phTag(kind, n) {
      var lang = phLang();
      var w = (PH_WORDS[lang] || PH_WORDS.en)[kind] || kind;
      return '[' + w + (lang === 'zh' ? '' : ' ') + n + ']'; // zh packs the number right after the word; en keeps one space ([Element 1])
    }
    var PH_SRC = '\\[(?:元素|Element|回答|Answer|错误|Error|选择)\\s*\\d+\\]'; // the legacy pick label stays parse-only
    function isPlaceholderTag(tag) { return new RegExp('^' + PH_SRC + '$').test(String(tag || '')); }
    function stripPlaceholderTag(tag) { return String(tag || '').replace(new RegExp('^' + PH_SRC + '$'), ''); }
    var picked = [];
    try {
      var __restored = load();
      if (__restored.length) setPicked(__restored);
    } catch (e) {}
    var listeners = new Set();
    var dismissedElFps = new Map();  // 已清除元素指纹 → 清除时刻（旧消息延迟重发不复活；新点选 ts 晚则复活；持久化见 dismissedKey）
    var dismissedErrKeys = new Set(); // 已清除错误 key（message 前 80 字符）
    loadDismissed();
    var debugTarget = { pageId: null, instanceId: null, frameId: null, bridge: null, targetUrl: null, title: null };
    var lastBootKey = '';

    // load：读 localStorage 并去重（同错误 key / 同元素指纹只留 1 个）——历史残留/重复恢复不再累积（实测输入框 [错误1] [错误1] 重复）
    function load() {
      var arr = [];
      try { arr = JSON.parse(global.localStorage.getItem(pickedKey())) || []; } catch (e) { return []; }
      var seenE = {}, seenF = {};
      return (arr || []).filter(function (el) {
        if (!el || typeof el !== 'object') return false;
        if (isErrCandidate(el)) {
          var k = String(el.message || '').slice(0, 80);
          if (seenE[k]) return false;
          seenE[k] = 1;
          return true;
        }
        // 元素指纹：优先候选 __elfp（同元素重复点选 → 同一候选，刷新内容不新增编号）；
        // 旧数据无 __elfp → 内容指纹（xpath/selector + text；不含 tag——tag 是 [元素N] 编号，编号不同会让去重失效）
        var fp = el.__elfp ? String(el.__elfp) : (String(el.xpath || el.selector || '') + '|' + String(el.text || '').slice(0, 40));
        if (!fp || seenF[fp]) return false;
        seenF[fp] = 1;
        return true;
      });
    }
    /** 错误候选判定：kind==='error'，或「有 message 无 answer」的错误形状。
     *  形状判定自愈旧数据——曾因 dbg_ai_error 处的 Object.assign({kind:'error'}, p) 被
     *  payload.kind（错误类型：resource/console.error…）覆盖，kind!=='error' 导致：
     *  派生标签按元素走显示 [元素N]（点开无信息）、去重/清除判定失效（清空后宿主重发即复活、重复累积）。 */
    function isErrCandidate(el) {
      return !!(el && typeof el === 'object' && (el.kind === 'error' || (el.message !== undefined && el.answer === undefined)));
    }
    function deriveTags(next) {
      var errNo = 0, elNo = 0, ansNo = 0;
      (next || []).forEach(function (el) {
        if (isErrCandidate(el)) {
          if (el.kind !== 'error') { el.errKind = el.errKind || el.kind || null; el.kind = 'error'; } // 旧数据自愈：原错误类型挪到 errKind
          errNo++; el.no = errNo; el.tag = phTag('err', errNo);
        }
        else if (el && el.answer !== undefined) { ansNo++; el.no = ansNo; el.tag = phTag('ans', ansNo); }
        else {
          // 真标签保留到 realTag：tag 字段被占位符 [元素N] 占用（输入框匹配/摘除/发送替换都按占位符），
          // 真标签（div/button…）供 describe/filterPayload/detailRows/brief 发送与展示——AI 不再收到 <[元素1]>
          if (el && el.tag && !isPlaceholderTag(el.tag)) el.realTag = el.tag;
          elNo++; el.no = elNo; el.tag = phTag('el', elNo);
        }
      });
      return next;
    }
    function setPicked(next) {
      picked = deriveTags(next);
      try { global.localStorage.setItem(pickedKey(), JSON.stringify(picked)); } catch (e) {}
      if (h.onPicked) h.onPicked(picked);
      listeners.forEach(function (l) { try { l(picked); } catch (e) {} });
    }
    function subscribe(fn) { listeners.add(fn); return function () { listeners.delete(fn); }; }
    function getPicked() { return picked; }

    function elementFp(p) {
      return (p.xpath || p.selector || '') + '|' + (p.tag || '') + '|' + String(p.text || '').slice(0, 40);
    }

    // ---------------- aiHost / postToHost ----------------
    // self 宿主模式（页面自身既是宿主又是 AI 窗，如 pi-web AI 主窗口 xxx/ai 顶部工具条点选）：
    // 本页注入了 launcher（#__dbg_launcher + __dbgLauncher）且无 opener/parent（顶层直开）→ host = 自身 window，
    // postToHost 经 window.postMessage 发给自己，同页 launcher 的 message 监听接收（进入点选/状态同步闭环）。
    function selfLauncher() {
      try {
        var _r = global.document && global.document.getElementById('__dbg_launcher');
        return !!(_r && _r.__dbgLauncher);
      } catch (e) { return false; }
    }
    // AI 弹窗协商门槛（2026-09-08）：aiHost 不再"有 opener 就认"——任意页面 window.open 打开的
    // 普通页面（如 aiti-cpu-meter「创建调试会话」跳转的 pi-web 会话页）都带 opener，被误判成
    // AI 弹窗后向宿主报 dbg_ai_ready，触发宿主 launcher 孤儿弹窗清理（routing.js
    // handleClientMessage）被 source.close() 秒关。改为"协商一致"：仅当 URL hash 带宿主打开
    // AI 窗时附带的 #__dbg_aiwin=1 标记（aiwin.js withAiWinMark；约定字符串 '__dbg_aiwin=' 与
    // bridge-client.js / aiti-client.mjs launcherHost 三处同步）才启用 opener/parent 判定；
    // 无标记一律回落 selfLauncher/null（自管理或无宿主）。跨版本：旧宿主拼的无标记 URL →
    // 新 AI 窗 JS 不认 opener（降级自管理，宿主刷新拉新产物后恢复）；旧 AI 窗 JS 无门槛照常工作。
    function hasAiwinMark() {
      try { if (String(global.location && global.location.hash || '').indexOf('__dbg_aiwin=') >= 0) return true; } catch (e) {}
      // Next.js rewrites the address bar to its canonical route right after hydration and drops the
      // hash, so by the time this runs on some routes location.hash is already clean. The navigation
      // entry keeps the original URL — fall back to it (same string as aiwin.js withAiWinMark).
      try {
        var nav = global.performance && global.performance.getEntriesByType ? global.performance.getEntriesByType('navigation')[0] : null;
        return !!(nav && nav.name && String(nav.name).indexOf('__dbg_aiwin=') >= 0);
      } catch (e) { return false; }
    }
    // 缓存已确认的宿主 window（共享全局 __dbgAiHostWin，bridge-client/aiti-client 同名读取）：
    // SPA 路由（如 Next.js）会剥掉 URL hash——mark 只在首次判定时存在，后续心跳若重读 hash 会
    // 误退自管理、互通半途断。首次 mark 判定成功后缓存 host 引用（跨域可读 closed，宿主刷新
    // 后引用仍有效——正是 adopt 恢复机制依赖的语义）；导航到新文档后缓存自然清空。
    function aiHost() {
      try {
        // 页面显式豁免（__aitiViewerStandalone，如 pi-web /viewer 独立窗口）：虽被 window.open
        // 打开（有 opener），但不是 AI 弹窗——若向 opener 报 dbg_ai_ready，会被宿主 launcher 的
        // 孤儿弹窗清理（routing.js handleClientMessage）当成残留 AI 独立窗口直接 close 掉，
        // 新窗口秒关。豁免后跳过 opener/parent 判定，回落 selfLauncher（viewer 页自身注入的
        // launcher 点选闭环照常）；无 self launcher 时返回 null（postToHost no-op，无副作用）。
        if (!global.__aitiViewerStandalone) {
          if (global.__dbgAiHostWin && !global.__dbgAiHostWin.closed) return global.__dbgAiHostWin; // 首次判定缓存（SPA 剥 hash 后仍互通）
          if (hasAiwinMark()) {                                             // 协商门槛：宿主打开时附带的 URL 标记
            if (global.opener && !global.opener.closed) { global.__dbgAiHostWin = global.opener; return global.opener; } // 新窗口模式
            if (global.parent !== global) { global.__dbgAiHostWin = global.parent; return global.parent; }               // 内嵌 iframe 模式
          }
        }
      } catch (e) {}
      try { if (selfLauncher()) return global; } catch (e) {}             // self 宿主（宿主=AI 同窗）
      return null;
    }
    function postToHost(type, payload) {
      var host = aiHost();
      if (!host) return;
      try { host.postMessage({ __dbg: 1, type: type, payload: payload || {} }, '*'); } catch (e) {}
    }

    // ---------------- 协议分发 ----------------
    function handle(m) {
      var p = m.payload || {};
      var kind = '', text = '', meta = '';
      switch (m.type) {
        case 'dbg_ai_boot': {
          var bootKey = (p.pageId || '—') + '|' + (p.targetUrl || '') + '|' + (p.frameTick || 0);
          if (bootKey === lastBootKey) return; // 去重（launcher ready 握手多发）；frameTick=帧树变化重发
          lastBootKey = bootKey;
          // 显式赋值（含空串→null）：boot 每次带实时页面上下文，避免旧值残留/空串不覆盖导致 url 错页
          debugTarget.pageId = (p.pageId != null) ? p.pageId : debugTarget.pageId;
          debugTarget.instanceId = (p.instanceId != null) ? p.instanceId : debugTarget.instanceId;
          debugTarget.frameId = (p.frameId != null) ? p.frameId : debugTarget.frameId;
          debugTarget.bridge = (p.bridge != null) ? p.bridge : debugTarget.bridge;
          debugTarget.targetUrl = (p.targetUrl != null) ? p.targetUrl : debugTarget.targetUrl;
          debugTarget.title = (p.title != null) ? p.title : debugTarget.title;
          if (Array.isArray(p.frames)) debugTarget.frames = p.frames; // 帧树（AI 窗选择 iframe 用）
          if (h.onBoot) h.onBoot(debugTarget);
          return;
        }
        case 'dbg_ai_element': {
          var fp = m.fp || elementFp(p);
          var elfp = String(p.__elfp || elementFp(p)); // 元素指纹（稳定）——合并判定；fp 是事件指纹（唯一）——ack 幂等
          var exist = null;
          for (var ei = picked.length - 1; ei >= 0; ei--) {
            var ex = picked[ei];
            if (ex && ex.__elfp === elfp && !isErrCandidate(ex) && ex.answer === undefined) { exist = ex; break; }
          }
          if (exist) {
            // 同一元素重复确认 → 刷新内容，编号/占位符不变（[元素1] 还是 [元素1]）
            var kFp = exist.__fp, kTag = exist.tag, kNo = exist.no, kInc = exist.include;
            Object.assign(exist, p, { __fp: kFp, tag: kTag, no: kNo, __elfp: elfp, kind: 'element', include: kInc });
            setPicked(picked.slice());
            if (h.insertPlaceholder) h.insertPlaceholder(exist); // 已含同占位符不重复插（适配端防重）
          } else {
            // 无已有候选：已清除的元素——旧消息延迟重发不复活，新点选（ts 晚于清除时刻）复活
            var revive = true;
            if (dismissedElFps.has(elfp)) {
              var dmAt = dismissedElFps.get(elfp) || 0;
              if (m.ts && m.ts > dmAt) { dismissedElFps.delete(elfp); saveDismissed(); }
              else revive = false;
            }
            if (revive) {
              var cand = applyPickPrefs(Object.assign({}, p, { __fp: fp, __elfp: elfp, kind: 'element' })); // 哨兵最后写（防 payload 同名字段覆盖——同 dbg_ai_error 的坑）
              setPicked(picked.concat([cand]));
              if (h.insertPlaceholder) h.insertPlaceholder(cand);
            }
          }
          postToHost('dbg_ai_element_ack', { fp: fp }); // 宿主停止定时重发（无论是否新候选）
          return;
        }
        case 'dbg_ai_error': {
          var key = String(p.message || '').slice(0, 80);
          var hasErr = picked.some(function (x) { return isErrCandidate(x) && String(x.message || '').slice(0, 80) === key; });
          if (!hasErr && !dismissedErrKeys.has(key)) {
            // kind 哨兵【最后】写：payload.kind 是错误类型（resource/console.error…）→ 挪到 errKind。
            // 曾写 Object.assign({kind:'error'}, p)——p.kind 覆盖哨兵，候选被当元素（见 isErrCandidate 注释）
            var cand2 = Object.assign({}, p, { kind: 'error' });
            if (p.kind && p.kind !== 'error') cand2.errKind = p.kind;
            // 错误候选天然无 pageId（页面错误不落具体帧）——补来源页身份（debugTarget/boot 或
            // AI 窗 URL 参数），适配端上报/发自/清理不再需要各自兜底（DSH 移植实测教训 B3）。
            if (!cand2.pageId) {
              try { var hid = hostIdentity(); if (hid && hid.pageId) cand2.pageId = hid.pageId; } catch (e) {}
            }
            setPicked(picked.concat([cand2]));
            if (h.insertPlaceholder) h.insertPlaceholder(cand2);
            if (h.onHostMsg) h.onHostMsg('⚠ 页面错误', (p.message || '') + (p.stack ? '\n' + p.stack : ''), 'from page');
          }
          postToHost('dbg_ai_error_ack', { key: key }); // 宿主停止定时重发
          return;
        }
        case 'dbg_user_message': {
          kind = '💬 宿主';
          text = p.kind === 'scene_report'
            ? '📸 现场快照：错误 ' + (((p.report && p.report.errors) || []).length) + ' 条 · 条件 ' + JSON.stringify((p.report && p.report.conditions) || {}).slice(0, 120)
            : p.kind === 'element_report' ? '📋 元素报告：' + ((p.report && p.report.instruction) || '') : (p.text || '');
          meta = 'from page';
          if (h.onHostMsg) h.onHostMsg(kind, text, meta);
          if (h.onUserMessage) h.onUserMessage(p);
          return;
        }
        case 'dbg_ai_inspect_on': debugTarget.inspectOn = true; if (h.onInspect) h.onInspect(true); if (h.onHostMsg) h.onHostMsg('🖱️ Inspector', '点选模式已开启——在页面点击元素', 'launcher'); return;
        case 'dbg_ai_inspect_off': debugTarget.inspectOn = false; if (h.onInspect) h.onInspect(false); if (h.onHostMsg) h.onHostMsg('🖱️ Inspector', '点选模式已关闭', 'launcher'); return;
        case 'dbg_ai_open_file': {
          // launcher 预览窗口「🖥 前端」→ AI 窗转发：pi-web 页内 AI 窗执行 openFileFrontend（经宿主 aiti_open_file 打开文件标签页）
          if (h.onAiOpenFile) h.onAiOpenFile(p);
          return;
        }
        case 'dbg_copy': {
          // 复制转发协议：iframe/子窗 Clipboard API 不可用（无焦点/权限）→ 请求宿主复制。
          // 宿主（AI 窗 pi-web 页 / launcher 宿主窗）执行 navigator.clipboard.writeText 并回 dbg_copy_ack
          if (h.onCopy) h.onCopy(p);
          return;
        }
        case 'dbg_preview_request': {
          // The launcher's 预览 button: render exactly what sending would produce, and send it back
          var prevReq = p.requestId || '';
          var prevText = '';
          try { prevText = describe(p.payload || {}, p.pageId); } catch (e) { prevText = 'preview failed: ' + ((e && e.message) || e); }
          postToHost('dbg_preview_result', { requestId: prevReq, text: prevText });
          return;
        }
        case 'dbg_ai_status': {
          // AI 窗桥连接状态上报（bridge-client onStatus → host-protocol 透传宿主）——宿主据此自动重载 AI 窗（断线自愈）
          if (h.onAiStatus) h.onAiStatus(p.state || 'unknown', p.text || '', p);
          return;
        }
        case 'dbg_ai_get_url': {
          // 宿主（launcher）重开 AI 窗时拉取当前 URL（追踪 URL 流程）——统一在协议层应答；
          // 此前 pi-web 适配端自答、其它适配端（DSH 等）无响应——逻辑收归单源
          reportMeta(); // 回 dbg_ai_url + dbg_ai_title（幂等重发）
          return;
        }
        case 'dbg_bridge_event': {
          // 宿主页面事件（page_log/page_network/page_error/open_file/user_answer…）→ 桥。
          // 桥的唯一浏览器端点是本 AI 窗：适配端用 BridgeClient.postEvent(type, payload, debugTarget.pageId) 上报
          // （debugTarget.pageId = boot 注册的宿主页身份，桥侧按其 instanceId 入环形缓冲，page_logs/page_network 可查）
          if (h.onBridgeEvent) h.onBridgeEvent(p.type, p.payload || {}, debugTarget);
          return;
        }
        default: return;
      }
    }
    global.addEventListener('message', function (e) {
      var m = e.data;
      if (!m || m.__dbg !== 1) return;
      handle(m);
    });

    // ---------------- 候选描述公共库（唯一来源：独立桥 AI 窗与 pi-web 扩展 client 共用，勿在适配端复制） ----------------
    // 发送文本（describe）/紧凑显示（brief）/详情行（detailRows）/结构化 payload（filterPayload）/字段筛选（inc）/URL 裁剪（clipUrl）
    /**
     * Detail-dialog field filter: send when el.include[f] !== false.
     * `computed` is the exception — CSS is the only field defaulting to OFF (it is ~40% of a
     * single-element description and does not help acting); opt in from the detail dialog, or
     * read it on demand via CSS.getComputedStyle.
     */
    function inc(el, fld) {
      // Opt-in fields (default OFF): CSS and the raw markup block.
      if (fld === 'computed') return !!(el.include && el.include.computed === true);
      if (fld === 'html') return !!(el.include && el.include.html === true);
      return !el.include || el.include[fld] !== false;
    }
    /** User preference for opt-in pick fields (persisted by the AI window in localStorage). */
    var PICK_PREFS_KEY = 'aiti-pick-prefs';
    function readPickPrefs() {
      try { var raw = global.localStorage && global.localStorage.getItem(PICK_PREFS_KEY); return raw ? JSON.parse(raw) : {}; } catch (e) { return {}; }
    }
    function writePickPref(fld, on) {
      try {
        var prefs = readPickPrefs();
        prefs[fld] = !!on;
        global.localStorage.setItem(PICK_PREFS_KEY, JSON.stringify(prefs));
      } catch (e) {}
    }
    /** Apply stored preferences to a fresh candidate (so a pick starts with the user's toggles). */
    function applyPickPrefs(cand) {
      try {
        var prefs = readPickPrefs();
        var inc2 = cand.include || {};
        if (inc2.html === undefined) inc2.html = prefs.html === true;
        if (inc2.computed === undefined) inc2.computed = prefs.computed === true;
        cand.include = inc2;
      } catch (e) {}
      return cand;
    }
    /** Element display name: the real DOM tag; placeholder tags ([Element N]) never leak. */
    function displayTag(el) { return String((el && (el.realTag || stripPlaceholderTag(el.tag))) || '?'); }
    /**
     * Head-line label: the raw tag, plus the attributes that change its meaning
     * (explicit `role` / `input[type]`). Raw tags beat an ARIA-role table: shorter,
     * zero-drift, and models read HTML natively.
     */
    function roleOfPayload(el) {
      var tag = stripPlaceholderTag(String(el.realTag || el.tag || '')).toLowerCase();
      if (!tag) return '';
      var attrs = el.attributes || {};
      var explicit = attrs.role || (el.roleAttr || '');
      if (explicit && String(explicit).trim()) return tag + '[role=' + String(explicit).trim().split(/\s+/)[0] + ']';
      var type = String(attrs.type || '').toLowerCase();
      if (tag === 'input' && type) return 'input[type=' + type + ']';
      return tag;
    }

    /** URL 裁剪：去 hash、query 只留前 2 个参数、总长 ≤ max——防巨型参数/跟踪参数撑爆上下文 */
    function clipUrl(u, max) {
      max = max || 120;
      if (!u) return '';
      var s = String(u);
      try {
        var p = new global.URL(s);
        p.hash = '';
        var out = p.origin + p.pathname;
        if (p.search) {
          var q = p.search.slice(1).split('&').filter(Boolean).slice(0, 2);
          if (q.length) out += '?' + q.join('&');
        }
        return out.length > max ? out.slice(0, max) + '…' : out;
      } catch (e) { return s.length > max ? s.slice(0, max) + '…' : s; }
    }
    /** 候选目标帧身份：优先 el.pageId（launcher enrichElPayload / client aiPickPayload 已补） */
    function elementPageId(el) { return el.pageId || (el.frame && el.frame.pageId) || null; }

    /** 候选 → AI 易读发送描述（默认全量版；适配端可传 h.describe 整体替换） */
    function describe(el, sourcePageId) {
      if (h.describe) return h.describe(el, sourcePageId);
      if (isErrCandidate(el)) {
        var elines = ['⚠ 页面错误'];
        if (el.errKind) elines.push('  · 类型: ' + String(el.errKind));
        if (el.message) elines.push('  · 消息: ' + String(el.message));
        if (el.stack) elines.push('  · 堆栈: ' + String(el.stack).split('\n').slice(0, 6).join('\n    '));
        if (el.frameId) elines.push('  · frameId: ' + el.frameId);
        // frame 来源页：完整 pageId（host 元素由来源标注 [发自:] 覆盖，不重复）
        if (el.frameId && el.frameId !== 'host') {
          var einst = sourcePageId ? String(sourcePageId).split('/')[0] : null;
          if (einst) elines.push('  · 来源页: ' + einst + '/' + el.frameId);
          else if (el.pageId) elines.push('  · 来源页: ' + el.pageId);
        }
        if (el.at) elines.push('  · 时间: ' + el.at);
        return elines.join('\n');
      }
      if (el.answer !== undefined) return String(el.answer); // 文本候选（异步作答结果）
      // 尊重 include（详情页勾选）：取消的字段不出现在发送文本——与 filterPayload 一致
      // Head line: raw tag (+ explicit role / input[type]); the text body below carries the content.
      var lines = [];
      var _role = inc(el, 'tag') ? roleOfPayload(el) : '';
      var _name = String(el.name || '').trim();
      if (!_name && el.text && inc(el, 'text')) {
        _name = String(el.text).trim().replace(/\s+/g, ' ');
      }
      var _txt = (el.text && inc(el, 'text') && !el.pwdMask) ? String(el.text).replace(/\r/g, '').trim() : '';
      var _html = (el.html && inc(el, 'html') && !el.pwdMask) ? String(el.html).trim() : '';
      var _body = '';
      // Content blocks are independent: the plain text stays greppable/cheap even when the
      // raw markup is enabled, so opting into html never drops the readable text.
      var _textBody = '';
      if (_txt && _txt.length > Math.min(60, _name.length) + 20) {
        var BODY_MAX = 1500;
        _textBody = '  · 文本: ' + _txt.slice(0, BODY_MAX) +
          (_txt.length > BODY_MAX ? '\n    …[+' + (_txt.length - BODY_MAX) + ' 字符未显示；要全文用 page_exec DOM.getInnerText]' : '');
      }
      var _htmlBody = '';
      if (_html) {   // any non-empty markup counts: small picks must not silently drop it
        var HTML_MAX = 3000;
        _htmlBody = '  · html: ' + _html.slice(0, HTML_MAX) +
          (_html.length > HTML_MAX ? '\n    …[+' + (_html.length - HTML_MAX) + ' 字符未显示；要全文用 page_exec DOM.getOuterHTML]' : '');
      }
      _body = [_textBody, _htmlBody].filter(Boolean).join('\n');
      var head = '';
      if (inc(el, 'tag')) {
        if (_role) {
          // Keep the label even when a body follows: a bare tag head reads as "content lost"
          head = _role + (_name ? ' "' + _name.slice(0, 60).replace(/"/g, "'") + '"' : '');
        } else {
          head = '<' + displayTag(el) + '>';
          if (_txt && !_body) head += ' ' + _txt.slice(0, 80);
        }
      }
      if (head) lines.push(head);
      if (el.pwdMask) lines.push('  · 值已隐藏（密码/验证码字段）');

      // Position: viewport rect (click coordinates) + document rect (scroll-independent) on one line.
      if (el.rect && inc(el, 'rect')) {
        var _pos = '  · 位置: ' + el.rect.w + '×' + el.rect.h + (el.rect.x !== undefined ? ' @(' + el.rect.x + ',' + el.rect.y + ')' : '');
        if (el.docRect && inc(el, 'docRect')) {
          _pos += ' · doc(' + el.docRect.x + ',' + el.docRect.y + ')';
          if (el.scroll && (el.scroll.x || el.scroll.y)) _pos += ' · 滚动(' + el.scroll.x + ',' + el.scroll.y + ')';
        }
        lines.push(_pos);
      }

      // selector before xpath: selector is short and stable, xpath is long and churns with the DOM.
      if (el.pick) lines.push('  · pick: ' + el.pick + ' → selector [data-aiti-pick=\"' + el.pick + '\"]');
      var _pickSel = el.pick ? ('[data-aiti-pick="' + el.pick + '"]') : '';
      if (el.selector && inc(el, 'selector') && el.selector !== _pickSel) lines.push('  · selector: ' + el.selector);
      // xpath is a fallback only: when a selector exists one locator is enough (and xpath is
      // an order of magnitude longer). The dialog's 定位 toggle governs the selector line.
      if (el.xpath && !el.selector && inc(el, 'xpath')) lines.push('  · xpath: ' + el.xpath);
      if (el.attributes && inc(el, 'attributes')) {
        var cls = String(el.attributes.class || '').trim().split(/\s+/).filter(Boolean).slice(0, 3);
        if (cls.length) lines.push('  · class: .' + cls.join('.'));
        // Skip the id line when the selector already is '#id'.
        if (el.attributes.id && !(el.selector && el.selector === '#' + el.attributes.id)) lines.push('  · id: #' + el.attributes.id);
        // title first: it is the tooltip the user actually sees on hover
        var aria = [];
        if (el.attributes.title != null && el.attributes.title !== '') aria.push('title');
        Object.keys(el.attributes).forEach(function (k) { if (/^aria-|^data-/.test(k) && k !== 'data-aiti-pick' && aria.indexOf(k) < 0 && String(el.attributes[k] || '') !== '') aria.push(k); });
        aria = aria.slice(0, 5);
        if (aria.length) lines.push('  · ' + aria.map(function (k) { return k + '=' + String(el.attributes[k]).slice(0, 60); }).join(' '));
      }
      if (el.computed && inc(el, 'computed')) {
        var c = el.computed;
        // Only the five properties that explain "invisible / covered / layering"; full CSS is opt-in or via CSS.getComputedStyle.
        var ck = ['display', 'position', 'zIndex', 'opacity', 'overflow'];
        var parts = [];
        ck.forEach(function (k) { if (c[k]) parts.push(k + ': ' + c[k]); });
        if (parts.length) lines.push('  · 样式: ' + parts.join('; ').slice(0, 120));
      }
      var f = el.framework || {};
      // 兼容两种 payload 形态：富载荷（framework 嵌套）与 hover 轻载荷（component/file/usedAt 顶层）
      var fwName = f.framework || null;
      var comp = f.component || el.component || null;
      var fFile = f.file || el.file || null;
      var fLine = f.line || el.line || null;
      var ua = f.usedAt || el.usedAt || null;
      var _fwParts = [];
      if (fwName && inc(el, 'framework')) _fwParts.push(fwName);
      if (comp && inc(el, 'component')) _fwParts.push('组件 ' + comp);
      if (fFile && inc(el, 'file')) _fwParts.push('源码 ' + fFile + (fLine ? ':' + fLine : ''));
      var _uaSameAsComp = !!(ua && !ua.file && comp && ua.component && String(ua.component) === String(comp));
      if (ua && (ua.file || ua.component) && !_uaSameAsComp && inc(el, 'usedAt')) {
        var uaT = ua.file ? ua.file + (ua.line ? ':' + ua.line : '') : '';
        if (ua.component) uaT = (uaT ? uaT + '（' + ua.component + '）' : String(ua.component));
        _fwParts.push('调用处 ' + uaT);
      }
      if (_fwParts.length) lines.push('  · 框架: ' + _fwParts.join(' · '));
      // 目标帧身份：pageId 必带——agent 可直接 page_exec 传该 pageId 操作元素所在帧；
      // url 仅 iframe（frame 选区）元素带——宿主页元素 url 与来源标注 [发自:] 重复，不重复发
      var pid = elementPageId(el);
      if (pid) lines.push('  · pageId: ' + pid);
      var inFrame = !!pid && !String(pid).endsWith('/host');
      if (inFrame && el.frame && el.frame.url && inc(el, 'frame')) lines.push('  · url: ' + clipUrl(el.frame.url, 120));
      // The source annotation ([from: pageId · url]) already carries the bridge endpoint -> only send it when explicitly included
      if (el.bridge && el.include && el.include.bridge === true) lines.push('  · bridge: ' + el.bridge);
      // Content last: locator metadata stays together, the picked text is one trailing block
      if (_body) lines.push(_body);
      return lines.join('\n') || JSON.stringify(el).slice(0, 200);
    }
    /** 候选区紧凑显示：tag/text + 调用处（有则） */
    function brief(el) {
      if (h.brief) return h.brief(el);
      if (isErrCandidate(el)) return ('⚠ ' + String(el.message || '')).slice(0, 30);
      if (el.answer !== undefined) return String(el.answer).slice(0, 30);
      var _bRole = roleOfPayload(el);
      var d = _bRole ? _bRole : ('<' + displayTag(el) + '>');
      if (el.text) d += ' ' + String(el.text).trim().slice(0, 20);
      var ua = (el.framework || {}).usedAt || el.usedAt;
      if (ua && (ua.file || ua.component)) d += ' · ' + (ua.file ? ua.file.split('/').pop() + (ua.line ? ':' + ua.line : '') : String(ua.component));
      return d;
    }
    /** 结构化 payload（agent 收 elements 数据）：完整字段，按 include 筛选 */
    function filterPayload(el) {
      if (el.answer !== undefined) { var o = { answer: el.answer }; if (el.kind) o.answerKind = el.kind; return o; }
      var out = {};
      if (el.tag && inc(el, 'tag')) { var _dt = el.realTag || stripPlaceholderTag(el.tag); if (_dt) out.tag = _dt; }
      if (el.text && inc(el, 'text')) out.text = el.text;
      if (el.xpath && inc(el, 'xpath')) out.xpath = el.xpath;
      if (el.selector && inc(el, 'selector')) out.selector = el.selector;
      if (el.rect && inc(el, 'rect')) out.rect = el.rect;
      if (el.docRect && inc(el, 'docRect')) out.docRect = el.docRect;
      if (el.scroll && inc(el, 'scroll')) out.scroll = el.scroll;
      if (el.attributes && inc(el, 'attributes')) out.attributes = el.attributes;
      if (el.computed && inc(el, 'computed')) out.computed = el.computed;
      if (el.html && inc(el, 'html')) out.html = el.html;
      if (el.pick) out.pick = el.pick;
      var f = el.framework || {};
      if (f.framework && inc(el, 'framework')) out.framework = f.framework;
      // 兼容两种 payload 形态：富载荷（framework 嵌套）与 hover 轻载荷（component/file/line/usedAt 顶层）
      var fFile2 = f.file || el.file || null;
      var fLine2 = f.line || el.line || null;
      if (fFile2 && inc(el, 'file')) out.file = fFile2;
      if (fLine2 && inc(el, 'file')) out.line = fLine2;
      var comp2 = f.component || el.component || null;
      if (comp2 && inc(el, 'component')) out.component = comp2;
      var uaF = f.usedAt || el.usedAt || null;
      if (uaF && (uaF.file || uaF.component) && inc(el, 'usedAt')) out.usedAt = uaF;
      if (el.pageId) out.pageId = el.pageId;
      if (el.frame && (el.frame.url || el.frame.title) && inc(el, 'frame')) out.frame = { url: el.frame.url, title: el.frame.title };
      return out;
    }
    /** Detail-dialog label in the current UI language (zh/en, see phLang). */
    function uiLabel(zh, en) { return phLang() === 'zh' ? zh : en; }
    /** 详情信息行（详情页显示）：[k, v] 行数组 */
    function detailRows(el, sourcePageId) {
      if (h.detailRows) return h.detailRows(el, sourcePageId);
      if (isErrCandidate(el)) {
        var erows = [];
        erows.push([uiLabel('类型', 'Type'), el.errKind ? String(el.errKind) : uiLabel('页面错误', 'Page error')]);
        if (el.message) erows.push([uiLabel('消息', 'Message'), String(el.message).slice(0, 500)]);
        if (el.stack) erows.push([uiLabel('堆栈', 'Stack'), String(el.stack).slice(0, 600)]);
        if (el.frameId) erows.push(['frameId', String(el.frameId)]);
        // frame 来源页：完整 pageId（host 由来源标注 [发自:] 覆盖，详情只展示 frame 的）
        if (el.frameId && el.frameId !== 'host' && sourcePageId) {
          erows.push([uiLabel('来源页', 'Source page'), String(sourcePageId).split('/')[0] + '/' + el.frameId]);
        }
        if (el.at) erows.push([uiLabel('时间', 'Time'), String(el.at)]);
        return erows;
      }
      if (el.answer !== undefined) return [[uiLabel('回答', 'Answer'), String(el.answer).slice(0, 300)], [uiLabel('类型', 'Type'), el.kind === 'pick_element' ? uiLabel('点选元素', 'Picked element') : (el.kind || uiLabel('文本', 'Text'))]];
      var f = el.framework || {};
      var rows = [];
      rows.push(['标签', '<' + displayTag(el) + '>']);
      if (el.text) rows.push(['文本', String(el.text).slice(0, 120)]);
      if (el.xpath) rows.push(['xpath', el.xpath]);
      if (el.selector) rows.push(['selector', el.selector]);
      var cls = el.attributes ? String(el.attributes.class || '').trim() : '';
      if (cls) rows.push(['class', '.' + cls.split(/\s+/).filter(Boolean).join('.')]);
      if (el.attributes && el.attributes.id) rows.push(['id', '#' + el.attributes.id]);
      if (el.attributes && el.attributes.title) rows.push(['title', String(el.attributes.title).slice(0, 80)]);
      if (el.rect) rows.push(['尺寸', el.rect.w + '×' + el.rect.h + (el.rect.x !== undefined ? ' @(' + el.rect.x + ',' + el.rect.y + ')' : '')]);
      if (el.docRect) rows.push(['文档位置', '(' + el.docRect.x + ',' + el.docRect.y + ')' + (el.scroll ? '（滚动偏移 ' + el.scroll.x + ',' + el.scroll.y + '）' : '')]);
      if (el.pageId && !String(el.pageId).endsWith('/host')) rows.push(['来源页', el.pageId]);
      // 兼容两种 payload 形态：富载荷（framework 嵌套）与 hover 轻载荷（component/file/usedAt 顶层）
      var comp = f.component || el.component || null;
      var fFile = f.file || el.file || null;
      var fLine = f.line || el.line || null;
      if (comp) rows.push(['组件', comp]);
      if (fFile) rows.push(['组件源码', fFile + (fLine ? ':' + fLine : '')]);
      var ua2 = f.usedAt || el.usedAt || null;
      if (ua2 && (ua2.file || ua2.component)) {
        // 无 file（构建未注入源码路径）时仍显示调用组件名，如：RouterView / 或 file:line（组件）
        var uaTxt = ua2.file ? ua2.file + (ua2.line ? ':' + ua2.line : '') : '';
        if (ua2.component) uaTxt = (uaTxt ? uaTxt + '（' + ua2.component + '）' : String(ua2.component));
        rows.push(['调用处', uaTxt]);
      }
      return rows;
    }
    /** 全部候选的发送文本（preSend 替换占位符时用：按 tag 顺序匹配） */
    function describeAll() {
      return picked.map(function (el) { return describe(el); });
    }
    /** 复制文本（公共）：Clipboard API → execCommand 兜底——iframe/无权限时 resolve(false)（调用端转发宿主 dbg_copy） */
    function copyText(text) {
      return new Promise(function (resolve) {
        if (!text) return resolve(false);
        var done = function (ok) { resolve(!!ok); };
        try {
          if (navigator.clipboard && navigator.clipboard.writeText) {
            navigator.clipboard.writeText(String(text)).then(function () { done(true); }, function () { fallback(); });
            return;
          }
        } catch (e) {}
        fallback();
        function fallback() {
          try {
            var ta = document.createElement('textarea');
            ta.value = String(text);
            ta.style.position = 'fixed'; ta.style.opacity = '0';
            document.body.appendChild(ta); ta.select();
            var ok = document.execCommand('copy');
            document.body.removeChild(ta);
            done(ok);
          } catch (e) { done(false); }
        }
      });
    }
    /** 绝对路径判定（公共）：Unix /xxx 或 Windows 盘符 C:\\ / C:/（排除 URL/相对路径/空值） */
    function isAbsPath(f) {
      if (!f || typeof f !== 'string' || !f.trim()) return false;
      if (/^[a-zA-Z]:[\\/]/.test(f)) return true;
      return f.startsWith('/');
    }
    /** Trailing slashes trimmed by a linear walk (the old /\/+$/ regex rescanned
     *  on slash runs — CodeQL js/polynomial-redos). apiBase is operator config. */
    function trimTrailingSlashes(s) {
      var out = String(s == null ? '' : s);
      var end = out.length;
      while (end > 0 && out.charCodeAt(end - 1) === 47) end--;
      return out.slice(0, end);
    }
    /** 文件存在性查询（公共）：POST file-stat { path }（根路径优先，apiBase 前缀兜底——basePath 部署下 apiUrl 加前缀可能 404）
     *  返回 {exists,isFile,isDirectory} | null（非法/网络失败） */
    function checkFileStat(path, apiBase) {
      if (!isAbsPath(path)) return Promise.resolve(null);
      var urls = ['/api/extensions/aiti-devtools/file-stat'];
      if (apiBase) urls.push(trimTrailingSlashes(apiBase) + '/api/extensions/aiti-devtools/file-stat');
      return new Promise(function (resolve) {
        var seen = {}, idx = 0;
        (function next() {
          var u = urls[idx++];
          if (!u || seen[u]) return resolve(null);
          seen[u] = 1;
          fetch(u, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ path: path }), cache: 'no-store' }).then(function (r) {
            if (!r.ok) return next();
            return r.json().then(function (d) {
              if (d && typeof d.exists === 'boolean') resolve(d);
              else next();
            }, next);
          }).catch(next);
        })();
      });
    }
    /** 详情行文件信息（公共）：按行标签提取文件路径/行号——组件源码（framework 嵌套或顶层）与调用处（usedAt）。
     *  两端（pi-web DetailDialog / cockpit showElDetail）共用，避免重复实现 */
    function rowFileInfo(el, label) {
      if (!el || typeof el !== 'object') return null;
      var f = el.framework || {};
      var ua = f.usedAt || el.usedAt || {};
      if (label === '组件源码') return { file: f.file || el.file || null, line: f.line || el.line || null };
      if (label === '调用处') return { file: ua.file || null, line: ua.line || null };
      return null;
    }
    /** 详情行是否文件行（公共）：组件源码 / 调用处 */
    function isFileRow(label) { return label === '组件源码' || label === '调用处'; }
    /** 从文本摘掉占位符（[元素N]/[回答N]/[错误N] + 前导空白） */
    function stripFromText(text, items) {
      var v = String(text || '');
      var touched = false;
      (items && items.length ? items : picked).forEach(function (el) {
        var tag = (el && el.tag) || '';
        if (!tag || v.indexOf(tag) < 0) return;
        var esc = tag.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        var next = v.replace(new RegExp('\\s*' + esc), '');
        if (next !== v) { touched = true; v = next; }
      });
      // 摘除残留空白收敛：`abc [元素1] def` 摘后双空格 → 单空格（B4；仅在实际摘过时改写）
      if (touched) v = v.replace(/ {2,}/g, ' ');
      return v;
    }
    /** 移除候选（用户清除/发送消费）——同步记录已清除指纹 + 时刻并持久化（旧消息延迟重发不复活；新点选 ts 晚则复活） */
    function removeCandidate(el) {
      if (isErrCandidate(el)) dismissedErrKeys.add(String(el.message || '').slice(0, 80)); // 按消息 key 记录（错误候选无 __fp）
      else if (el.__elfp || el.__fp) { dismissedElFps.set(el.__elfp || el.__fp, Date.now()); saveDismissed(); }
      setPicked(picked.filter(function (x) { return x !== el; }));
    }

    // ---------------- 握手 ----------------
    function sendReady() {
      postToHost('dbg_ai_ready', { mode: global.opener ? 'popup' : 'iframe' });
      postToHost('dbg_ai_pull_boot', {});
      postToHost('dbg_ai_pull_errors', {});
    }

    // ---------------- 元信息上报（title/favicon/URL → launcher；单源公共） ----------------
    // launcher 跨域读不到 AI 窗 iframe 的 document.title/favicon，只能由 AI 窗页面主动上报
    // （dbg_ai_title {title, icon} / dbg_ai_url {url}）。此前该逻辑内联在 pi-web aiti-client.mjs，
    // 其它适配端（DSH 等）没抄 → AI 窗标题栏不跟随宿主 SPA 标题变化。下沉公共库后 create 即自动
    // 启动，适配端零代码获得；无宿主窗口（独立标签页直开）时 postToHost 自行 no-op，无副作用。
    var metaStarted = false;
    function faviconUrl() {
      try {
        var links = global.document.querySelectorAll('link[rel~="icon"]');
        return links.length ? String(links[links.length - 1].href || '') : '';
      } catch (e) { return ''; }
    }
    /** 立即上报当前 URL + title/favicon（适配端可手动重发；launcher 打开 AI 窗会发 dbg_ai_get_url 拉取） */
    function reportMeta() {
      try {
        postToHost('dbg_ai_url', { url: String(global.location.href || '').slice(0, 500) });
        postToHost('dbg_ai_title', { title: String(global.document.title || '').slice(0, 200), icon: faviconUrl() });
      } catch (e) {}
    }
    /** 启动元信息上报（幂等）：初始一次 + 1.5s 轮询 URL/title 变化（宿主 SPA 内部导航/标题跟随）。
     *  create() 已自动调用，适配端无需再调。 */
    function startMetaReporting() {
      // document 缺席容错（无 DOM 桩环境/极端沙箱）：title 读不到按空串处理，URL 轮询仍工作
      function docTitle() {
        try { return (global.document && global.document.title) || ''; } catch (e) { return ''; }
      }
      if (metaStarted) return; metaStarted = true;
      reportMeta();
      var lastUrl = String(global.location.href || ''), lastTitle = docTitle();
      setInterval(function () {
        var u = String(global.location.href || ''), t = docTitle();
        if (u !== lastUrl) { lastUrl = u; postToHost('dbg_ai_url', { url: u.slice(0, 500) }); }
        if (t !== lastTitle) { lastTitle = t; postToHost('dbg_ai_title', { title: t.slice(0, 200), icon: faviconUrl() }); }
      }, 1500);
    }

    // ---------------- 桥连接公共块（AI 窗代注册宿主页；唯一来源，适配端勿复制） ----------------
    // 页面不连桥：AI 窗是桥的唯一浏览器端点。本段把「AI 窗自身身份 + 宿主页身份上报 + 连接参数」下沉公共库——
    // cockpit（aiwin.js）与 pi-web（aiti-client.mjs）等所有适配端共用。
    var aiInstanceId = null;      // AI 窗连桥自标识（role=ai；桥用它关联 aiPageReg 注册表）
    var lastReportedPage = null;  // 幂等去重；失败重置 → 适配端周期重试（refreshSessions 时调 reportAiPage）
    var lastReportedSelf = null;  // AI 主窗口自注册（xxx/ai）幂等去重；失败重置 → onReady/周期重试
    var lastReportedBase = null;  // last bridge base used by report*Page, for the host-info re-report
    // The desktop shell answers hostname/platform/arch asynchronously. If the
    // first registration went out before that, re-register once it lands:
    // the bridge updates the existing device rows instead of adding new ones.
    // Watch the same-origin ancestors too: an AI window iframe does not receive
    // events dispatched on the main window.
    var hostReadyWatched = [];
    function onDesktopHostReady() {
      resetAiPageReport(); resetSelfPageReport();
      if (lastReportedBase) { reportAiPage(lastReportedBase); reportSelfPage(lastReportedBase); }
    }
    function watchDesktopHostReady(target) {
      if (!target || !target.addEventListener || hostReadyWatched.indexOf(target) >= 0) return;
      hostReadyWatched.push(target);
      target.addEventListener('aiti-desktop-host-ready', onDesktopHostReady);
    }
    watchDesktopHostReady(global);
    try { watchDesktopHostReady(global.parent); } catch (e) {}
    try { watchDesktopHostReady(global.top); } catch (e) {}
    // 打开 URL 参数身份（pageId/targetUrl/title——launcher 拼 AI 窗地址携带）兑底无宿主 boot 场景
    var urlIdent = { pageId: null, url: null, title: null };
    // Next.js rewrites the address bar to its canonical route shortly after hydration, dropping the
    // launcher-attached ?pageId=&targetUrl=&title= params. The navigation entry still holds the
    // original URL, so merge its query in for keys missing from location.search (this script may be
    // loaded after the rewrite — landing pages, lazy bundles).
    function identityQuery() {
      var q = '';
      try { q = String((global.location && global.location.search) || ''); } catch (e) {}
      try {
        var nav = global.performance && global.performance.getEntriesByType ? global.performance.getEntriesByType('navigation')[0] : null;
        var name = nav && nav.name ? String(nav.name) : '';
        var qi = name.indexOf('?');
        if (qi >= 0) {
          var nq = name.slice(qi + 1).split('#')[0];
          var have = {};
          q.replace(/[?&]([^=&]+)=/g, function (_, k) { have[k] = 1; return _; });
          nq.replace(/([^=&]+)=([^&]*)/g, function (_, k, v) { if (!have[k]) q += (q ? '&' : '?') + k + '=' + v; return _; });
        }
      } catch (e) {}
      return q;
    }
    try {
      identityQuery().replace(/[?&]([^=&]+)=([^&]*)/g, function (_, k, v) {
        if (!k) return;
        var val = decodeURIComponent(v.replace(/\+/g, ' '));
        if (k === 'pageId') urlIdent.pageId = val;
        else if (k === 'targetUrl' || k === 'url') urlIdent.url = val;
        else if (k === 'title') urlIdent.title = val;
      });
    } catch (e) {}
    /** 宿主页身份（debugTarget 优先，urlIdent 兕底）——桥连接参数/页面合成记录共用 */
    function hostIdentity() {
      var t = null;
      if (debugTarget && debugTarget.pageId) t = debugTarget;
      else if (urlIdent.pageId) t = { pageId: urlIdent.pageId, targetUrl: urlIdent.url || null, title: urlIdent.title || null };
      return (t && t.pageId) ? t : null;
    }
    /** AI 窗自标识（首次生成后稳定；连桥 instanceId 参数用）
     *  稳定性：与 launcher ctx.pageIdentity（__dbg_page_id）同模式——localStorage 按 session 参数分 key
     *  持久化，刷新/重连复用同一 instanceId（pageId=ai-xxx/ai 不变，boundPageId 绑定不因重连过期）；
     *  不同 session 各自独立。 */
    function getAiInstanceId() {
      if (aiInstanceId) return aiInstanceId;
      var ls = null; try { ls = global.localStorage; } catch (e) {}
      var sid = (global.location && global.location.search ? global.location.search.match(/[?&]session=([^&#]+)/) : null);
      var skey = '__aiti_ai_instance' + (sid && sid[1] ? '_' + String(sid[1]).slice(0, 12) : '');
      if (ls) { try { aiInstanceId = ls.getItem(skey) || ''; } catch (e) {} }
      if (!aiInstanceId) {
        aiInstanceId = 'ai-' + Math.random().toString(36).slice(2, 10);
        if (ls) { try { ls.setItem(skey, aiInstanceId); } catch (e) {} }
      }
      return aiInstanceId;
    }
    /** 通用页面身份注册（POST /bridge/<which>/page；返回 Promise<b>，b.ok=false 或异常时调用方重置去重 key 供重试） */
    function postPageReg(base, which, payload) {
      if (!global.fetch || !base) return Promise.resolve(null);
      return global.fetch(base + '/bridge/' + which + '/page', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      }).then(function (r) { return r.json().catch(function () { return null; }); }).catch(function () { return null; });
    }
    function reportAiPage(base) {
      lastReportedBase = base;
      var BC = global.BridgeClient;
      if (!BC || !BC.isConnected || !BC.isConnected() || !aiInstanceId) return;
      var t = hostIdentity();
      if (!t) return;
      if (lastReportedPage === t.pageId) return;
      lastReportedPage = t.pageId;
      var dev = deviceInfo();
      postPageReg(base, 'ai', { instanceId: aiInstanceId, pageId: t.pageId, title: t.title || null, url: t.targetUrl || null, device: dev, deviceLabel: deviceLabel(dev) }).then(function (b) {
        if (!b || !b.ok) lastReportedPage = null; // 注册失败 → 下轮重试
      });
    }
    function resetAiPageReport() { lastReportedPage = null; } // 桥重连后置调（onReady）
    var activeListenerSet = false;
    /** AI 主窗口自注册（POST /bridge/self/page → 桥 aiSelfReg 表）——无宿主也能被 CDP 管理（xxx/ai） */
    function reportSelfPage(base) {
      lastReportedBase = base;
      var BC = global.BridgeClient;
      if (!BC || !BC.isConnected || !BC.isConnected()) return;
      if (lastReportedSelf === 'ok') return; // 已注册成功（幂等）
      // 首次注册时设 visibilitychange 监听
      if (!activeListenerSet) { activeListenerSet = true; setupActiveListener(base); }
      var dev = deviceInfo();
      postPageReg(base, 'self', {
        instanceId: getAiInstanceId(), url: topUrlSelf(), title: (document.title || '').slice(0, 120),
        device: dev, deviceLabel: deviceLabel(dev),
      }).then(function (b) {
        lastReportedSelf = (b && b.ok) ? 'ok' : null; // 失败 → 下轮重试
      });
    }
    function resetSelfPageReport() { lastReportedSelf = null; } // 桥重连后置调（onReady）
    /** AI 主窗口当前地址（同源顶层取 location.href） */
    function topUrlSelf() {
      try {
        var t = null;
        try { t = (window.self === window.top) ? window.location.href : window.top.location.href; } catch (e) {}
        if (t) return String(t).slice(0, 500);
        return String(window.location.href).slice(0, 500);
      } catch (e) { return ''; }
    }
    /** 活跃通知（POST /bridge/self/active）：用户切到此 tab 时通知桥，设 activeBoundPageId */
    function reportActive(base) {
      var BC = global.BridgeClient;
      if (!BC || !BC.isConnected || !BC.isConnected()) return;
      var sid = (global.location && global.location.search ? global.location.search.match(/[?&]session=([^&#]+)/) : null);
      if (!sid) return;
      var sessionId = decodeURIComponent(sid[1]);
      var instanceId = getAiInstanceId();
      if (!instanceId) return;
      global.fetch(base + '/bridge/self/active', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ instanceId: instanceId, sessionId: sessionId }),
      }).catch(function () {});
    }
    /** 注册 visibilitychange 监听：页面可见时通知桥活跃切换 */
    function setupActiveListener(base) {
      try {
        global.document.addEventListener('visibilitychange', function () {
          if (global.document.visibilityState === 'visible') {
            reportActive(base);
          }
        });
      } catch (e) {}
    }
    /** 轻量 CDP 执行（self）：加载 cdp-core（window.__AitiCdpCore）执行命令——复用注入 client 同源实现，零复制 */
    function selfExec(cmd, args) {
      var core = global.__AitiCdpCore;
      if (!core || !core.exec) return Promise.resolve({ error: 'cdp-core 未加载（self-exec 需要 <script src=cdp-core.js>）' });
      return Promise.resolve(core.exec(cmd, args)).then(function (r) {
        if (r && r.result && typeof r.result.then === 'function') return r.result.then(function (v) { return { ok: true, result: v }; });
        return r;
      }).catch(function (err) { return { ok: false, result: { error: String((err && err.message) || err) } }; });
    }
    /** 设备/运行环境信息收集（浏览器·屏幕·视口·性能·在线·语言·时区·自动化标记）——
     *  宿主页/自注册时随附（device + deviceLabel），桥存进注册表 → listSessions/bridge_status 直接可读，
     *  便于区分「这台机器、这个浏览器、这个标签页」。全部本机桥内使用，不对外上报。 */
    function deviceInfo() {
      var n = (typeof navigator !== 'undefined') ? navigator : null;
      var s = (typeof screen !== 'undefined') ? screen : null;
      var ua = (n && n.userAgent) ? String(n.userAgent) : '';
      var uaInfo = uaParse(ua, n);
      var browser = uaInfo.browser || '?', bver = uaInfo.version || '';
      var os = uaInfo.os || '?', osv = uaInfo.osVer || '';
      var w = 0, h = 0, vw = 0, vh = 0, dpr = 1;
      try { w = (s && s.width) || 0; h = (s && s.height) || 0; } catch (e) {}
      try { vw = (global.innerWidth) || 0; vh = (global.innerHeight) || 0; dpr = (global.devicePixelRatio) || 1; } catch (e) {}
      var touch = 0; try { touch = (n && n.maxTouchPoints) || 0; } catch (e) {}
      var online = !!(n && n.onLine);
      var cores = 0; try { cores = (n && n.hardwareConcurrency) || 0; } catch (e) {}
      var mem = null; try { mem = (n && n.deviceMemory) || null; } catch (e) {}
      var lang = (n && (n.language || (n.languages && n.languages[0]) || '')) || '';
      var tz = ''; try { tz = (typeof Intl !== 'undefined' && Intl.DateTimeFormat().resolvedOptions().timeZone) || ''; } catch (e) {}
      var wd = false; try { wd = !!n.webdriver; } catch (e) {}
      var mobile = uaInfo.mobile;
      var deviceType = uaInfo.deviceType;
      var deviceId = '';
      try { deviceId = global.localStorage.getItem('__aiti_device_id') || ''; } catch (e) {}
      if (!deviceId) { deviceId = 'dev-' + Math.random().toString(36).slice(2, 10); try { global.localStorage.setItem('__aiti_device_id', deviceId); } catch (e) {} }
      // Native host identity, only when the desktop shell published it (loopback
      // pages). Plain browsers never have it: the page sandbox cannot know the
      // machine's hostname. Read defensively so a broken global never breaks
      // device registration.
      var host = null;
      try {
        // The AI window is often an iframe under the pi-web host page, and the
        // shell publishes the global on the main window. Same-origin parent/top
        // are the same desktop; cross-origin access throws and is ignored.
        var dh = global.__AITI_DESKTOP_HOST__ || null;
        if (!dh && global.parent && global.parent !== global) dh = global.parent.__AITI_DESKTOP_HOST__ || null;
        if (!dh && global.top && global.top !== global) dh = global.top.__AITI_DESKTOP_HOST__ || null;
        if (dh && typeof dh === 'object') {
          host = {};
          ['hostname', 'deviceName', 'platform', 'arch', 'osVersion', 'shell', 'shellVersion'].forEach(function (k) {
            if (dh[k]) host[k] = String(dh[k]);
          });
          if (!host.hostname && !host.platform && !host.arch) host = null;
        }
      } catch (e) { host = null; }
      var out = {
        deviceId: deviceId, browser: browser, version: bver, os: os, osVer: osv,
        deviceType: deviceType, screen: (w && h) ? (w + 'x' + h) : '', viewport: (vw && vh) ? (vw + 'x' + vh) : '', dpr: dpr,
        touch: touch, online: online, cores: cores, mem: mem, lang: lang, tz: tz, webdriver: wd,
      };
      if (host) out.host = host;
      return out;
    }
    /** 紧凑设备摘要（bridge_status/cockpit 快速识别用） */
    function deviceLabel(d) {
      if (!d || typeof d !== 'object') return '';
      var parts = [];
      var b = d.browser || '?'; if (d.version) b += ' ' + String(d.version).split('.')[0];
      parts.push(b);
      if (d.os) parts.push(d.os + (d.osVer ? '/' + String(d.osVer).split('.')[0] : ''));
      if (d.screen) parts.push(d.screen + (d.dpr > 1 ? '·x' + d.dpr : ''));
      if (d.deviceType && d.deviceType !== 'desktop') parts.push(d.deviceType);
      if (typeof d.online === 'boolean') parts.push(d.online ? '🌐在线' : '⛔离线');
      if (d.cores) parts.push(d.cores + '核');
      if (d.lang) parts.push(d.lang);
      if (d.tz) parts.push(String(d.tz).split('/').pop());
      if (d.webdriver) parts.push('🤖自动化');
      return parts.join(' · ');
    }

    /** 桥连接公共参数（AI 窗身份 + exec 转发宿主执行；适配端 connect 时展开）——未入 UI 状态，仅参数 */
    function bridgeConnectParams() {
      return {
        role: 'ai', instanceId: getAiInstanceId(), token: 'dev',
        useForward: true, // 桥 exec → postMessage 转发宿主执行（bridge-client 内置；结果自动回桥）
      };
    }
    /** 宿主页合成记录（桥里无 session 只是 SSE 未连——用宿主身份补一条，适配端面板不再「无页面」） */
    function hostPageRecord() {
      var t = hostIdentity();
      if (!t) return null;
      return { pageId: t.pageId, instanceId: t.instanceId || null, frameId: t.frameId || null,
        url: t.targetUrl || null, title: t.title || null, bridge: t.bridge || null,
        active: true, fromHost: true, lastSeen: Date.now() };
    }

    // 元信息上报自动启动（title/favicon/URL → launcher；见上块说明）——适配端零代码获得
    startMetaReporting();

    return {
      sendReady: sendReady, postToHost: postToHost,
      reportMeta: reportMeta, startMetaReporting: startMetaReporting,
      getPicked: getPicked, subscribe: subscribe, setPicked: setPicked, removeCandidate: removeCandidate,
      getDebugTarget: function () { return debugTarget; },
      describe: describe, describeAll: describeAll, brief: brief, detailRows: detailRows,
      readPickPrefs: readPickPrefs, writePickPref: writePickPref, applyPickPrefs: applyPickPrefs,
      filterPayload: filterPayload, clipUrl: clipUrl, stripFromText: stripFromText,
      // Placeholder vocabulary (localized generation + all-language matching) for adapters
      placeholderTag: phTag, isPlaceholderTag: isPlaceholderTag, placeholderSrc: PH_SRC, placeholderLang: phLang,
      copyText: copyText, isAbsPath: isAbsPath, checkFileStat: checkFileStat,
      rowFileInfo: rowFileInfo, isFileRow: isFileRow,
      getHostWin: aiHost,
      // 桥连接公共块（AI 窗代注册宿主页）
      hostIdentity: hostIdentity, getAiInstanceId: getAiInstanceId,
      reportAiPage: reportAiPage, resetAiPageReport: resetAiPageReport,
      reportSelfPage: reportSelfPage, resetSelfPageReport: resetSelfPageReport, selfExec: selfExec,
      reportActive: reportActive, bridgeConnectParams: bridgeConnectParams, hostPageRecord: hostPageRecord,
      deviceInfo: deviceInfo, deviceLabel: deviceLabel,
    };
  }

  global.AitiHostProtocol = { create: createHostProtocol, uaParse: uaParse };
})(window);
