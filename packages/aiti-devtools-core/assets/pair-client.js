/**
 * pair-client.js — pair device interconnect browser library (docs/aiti-bridge-pair-plan.md + docs/pair-reaudit-and-fix-plan.md)
 *
 * Browser-side module at the same layer as aiwin.js: protocol glue (page-identity REST + aiConns pair_msg downlink +
 * chunked file upload/download) + full widget UI (device list / chat stream / file transfer). One implementation, reused by:
 *   - cockpit.html  toolbar chat button -> popup mount
 *   - aiwin adapter opts.pair hook (headless instance via aiwin.getPair())
 *   - pi-web ext    aiti-pair panel mounts the widget (phone entry = workbench deep link ?pair=1, QR via Open on Phone)
 *
 * No vendored QR lib (phone entry uses the opts.openOnPhone hook, backed by service-tunnels Open-on-Phone;
 * degrades to link+copy when absent)
 *
 * Usage:
 *   // widget (one-liner)
 *   const pair = window.AitiPair.mount(el, { base: 'https://host/aiti', name: 'phone' });
 *   // opts.ensureIdentity: optional hook invoked while the widget has no page identity
 *   // (bridge-client not connected) so the carrier can ask aiti-devtools to connect.
 *   // headless (protocol only, no UI)
 *   const p2 = window.AitiPair.create({ base });
 *   p2.on('message', m => …); p2.on('file', m => …); p2.on('devices', list => …);
 *   await p2.sendText('<deviceId>|all', 'hi'); await p2.sendFile('<deviceId>', file);
 */
(function (global) {
  'use strict';

  var CHUNK = 1024 * 1024; // upload chunk 1MB (server cap 2MB; staying <=1MB avoids common nginx client_max_body_size defaults)
  var localeHookInstalled = false;
  var localeRerender = null;
  // i18n for kind/"self" labels: browser language binary split (zh prefix → Chinese) — consumed by
  // both createPair and mountWidget (renderDevices / detail overlay). Must live at the IIFE top
  // level: it was once misplaced inside createPair and the mountWidget side hit a ReferenceError
  // directly (device list rendering blew up on load).
  // Follow the pi-web locale first; stand-alone pages fall back to navigator.language.
  // Read on every render so a live language switch is reflected without a widget remount.
  function isZh() {
    var loc = '';
    try { loc = (global.localStorage && global.localStorage.getItem('pi-locale')) || ''; } catch (e) {}
    if (!loc) loc = (global.navigator && global.navigator.language) || 'zh';
    return !/^en/i.test(String(loc));
  }
  function pick(zh, en) { return isZh() ? zh : en; }
  var KIND_LABELS = {
    zh: { page: '网页', agent: '代理', pair: '设备' },
    en: { page: 'page', agent: 'agent', pair: 'device' },
  };
  var T_ZH = {
      allPages: '全部页面', allAgents: '全部代理', allPairDevices: '全部设备',
      save: '保存', send: '发送', copy: '复制', copied: '✓ 已复制', close: '关闭',
      copyLink: '复制链接', copyFail: '复制失败——请手动输入', copiedId: '✓ ID 已复制',
      msgTo: '发消息给 ', taPlaceholder: '发消息…（Enter 发送，Shift+Enter 换行）',
      offlineSuffix: '（离线）', noDevices: '暂无在线设备',
      sendFileTip: '发送文件', bellTip: '弹窗发送：对方设备弹通知（消息同时进聊天流）',
      exportTip: '导出聊天记录（Markdown）', phoneTip: '手机扫码接入（Open on Phone）',
      refreshTip: '刷新设备列表', deviceListTip: '设备列表', sideTip: '设备列表',
      selfNameTip: '本端设备名（回车保存，全桥可见）', online: '在线', offlineRow: '（离线）',
      showOffline: '显示离线', hideOffline: '隐藏离线', showOfflineTip: '显示离线设备', hideOfflineTip: '隐藏离线设备',
      bellPrompt: '先输入要弹窗的消息', bellSent: '🔔 已弹窗发送 → ',
      sendFail: '⚠ 发送失败：', sendFailNet: '⚠ 发送失败（网络）', offlineHint: '（离线设备不排队，消息已丢弃）',
      multiMatch: '⚠ 目标匹配多个：', nameSaved: '✓ 设备名已更新（全桥可见）', nameFail: '改名失败（网络）',
      qrTitle: '📱 手机扫码接入', qrFallbackTitle: '📱 手机扫码接入（无 QR 服务）',
      qrFallbackHint: '手机打开此链接即弹出设备互连面板（?pair=1 深链）',
      detailTitle: '设备详情', identify: '🔔 识别此设备', dm: '💬 发消息',
      exportNone: '没有可导出的消息', exportTitle: '# 设备互连聊天导出', exportTime: '- 导出时间：', exportSelf: '- 本端：',
      exportDone: '✓ 已导出 ', idCopied: '✓ ID 已复制', copyRow: '复制',
      status: '当前状态', onlineS: '在线', offlineS: '离线', sinceAgoP: '（', sinceAgoS: ' 起）',
      conn: '连接', lastActive: '最后活跃', sysBrowser: '系统与浏览器', browser: '浏览器',
      os: '操作系统', deviceType: '设备形态', hw: '硬件', screen: '屏幕', viewport: '视口',
      desktopGroup: '桌面', hostname: '主机名', platform: '平台', desktopShell: '桌面壳',
      cpu: 'CPU / 内存', touch: '触摸点', langTz: '语言 / 时区', pageSec: '页面',
      agentSec: 'Agent', cwd: '工作目录', src: '接入方式', transport: '传输通道',
      ident: '标识', deviceId: '设备 ID', copyBtn: '复制', webdriver: 'webdriver=true（自动化控制中）',
      lan: '内网', wan: '公网', today: '今天 ', queued: ' 条（掉线暂存，上线即投）',
      emptyState: '消息零服务端留存：设备在线直投<br>目标离线不排队，消息将丢弃',
      identifyTargetOff: '该设备不在通知通道内', identifySent: '🔔 识别请求已发给 ',
      notInList: '设备已不在列表', ip: '来源 IP', firstSeen: '首次接入', title: '标题', session: '会话',
      automation: '自动化', cores: ' 核', dateDay: '日', federated: ' · 联邦桥',
      offlineQueued: '（离线，消息将暂存）', notNotify: '该设备不在 aiti-user-notify 通知通道内',
      identifyFound: '🔎 找到我了——就是这台设备', identifyFail: '识别发送失败：',
      chatExport: '# pair 聊天导出', me: '我', mdItems: ' 条（Markdown）',
      unreachable: '目标不可达', renameFailShort: '改名失败', bridgeOff: '桥不可达',
      reconnecting: '重连中', connected: '已连接', notifyTitle: '设备互连',
      prefsTitle: '通知设置', prefSound: '提示音', prefNotify: '桌面通知', prefTone: '音色', prefVolume: '音量', prefPreview: '试听', prefNotifyTest: '测试',
      testNotifyBody: '这是一条测试通知：能看到它，说明桌面通知可用。',
      toneChime: '清脆', tonePing: '单音', toneKnock: '敲击',
      notifyDenied: '通知权限被拒绝（可在浏览器设置里重新允许）', notifyUnsupported: '此浏览器不支持桌面通知',
      soundOnTip: '提示音开（点此管理）', soundOffTip: '提示音关（点此管理）',
      devicesWord: '设备', allWord: '全部', onlineCount: ' 台在线', queuedLabel: '排队消息', selected: '已选中 ',
      broadcastPage: '群发：全部浏览器页面', broadcastAgent: '群发：全部 agent 会话', broadcastPair: '群发：全部 pair 设备',
      notReady: '页面身份未就绪（bridge-client 未连接）', sendNet: '发送失败（网络）', notifyFail: 'user_notify 失败',
      initFail: 'init 失败', chunkFail: 'chunk 失败', completeFail: 'complete 失败', renameNet: '改名失败（网络）',
    };
  var T_EN = {
      allPages: 'All pages', allAgents: 'All agents', allPairDevices: 'All devices',
      save: 'Save', send: 'Send', copy: 'Copy', copied: '✓ Copied', close: 'Close',
      copyLink: 'Copy link', copyFail: 'Copy failed — enter manually', copiedId: '✓ ID copied',
      msgTo: 'Message ', taPlaceholder: 'Message… (Enter to send, Shift+Enter for newline)',
      offlineSuffix: ' (offline)', noDevices: 'No devices online',
      sendFileTip: 'Send file', bellTip: 'Bell send: pops a notification on the target (also recorded in chat)',
      exportTip: 'Export chat (Markdown)', phoneTip: 'Open on phone (Open on Phone)',
      refreshTip: 'Refresh devices', deviceListTip: 'Device list', sideTip: 'Device list',
      selfNameTip: 'Local device name (Enter to save, bridge-wide)', online: 'Online', offlineRow: ' (offline)',
      showOffline: 'Online', hideOffline: 'All', showOfflineTip: 'Show offline devices', hideOfflineTip: 'Hide offline devices',
      bellPrompt: 'Type the message to pop first', bellSent: '🔔 Popped to ',
      sendFail: '⚠ Send failed: ', sendFailNet: '⚠ Send failed (network)', offlineHint: ' (offline targets do not queue — dropped)',
      multiMatch: '⚠ Multiple targets matched: ', nameSaved: '✓ Device name updated (bridge-wide)', nameFail: 'Rename failed (network)',
      qrTitle: '📱 Open on phone', qrFallbackTitle: '📱 Open on phone (no QR service)',
      qrFallbackHint: 'Open this link on the phone to pop the pairing panel (?pair=1 deep link)',
      detailTitle: 'Device details', identify: '🔔 Identify this device', dm: '💬 Message',
      exportNone: 'Nothing to export', exportTitle: '# pair chat export', exportTime: '- Exported: ', exportSelf: '- Local: ',
      exportDone: '✓ Exported ', idCopied: '✓ ID copied', copyRow: 'Copy',
      status: 'Status', onlineS: 'Online', offlineS: 'Offline', sinceAgoP: ' (since ', sinceAgoS: ')',
      conn: 'Connection', lastActive: 'Last active', sysBrowser: 'System & browser', browser: 'Browser',
      os: 'OS', deviceType: 'Form factor', hw: 'Hardware', screen: 'Screen', viewport: 'Viewport',
      desktopGroup: 'Desktop', hostname: 'Hostname', platform: 'Platform', desktopShell: 'Desktop shell',
      cpu: 'CPU / RAM', touch: 'Touch points', langTz: 'Language / TZ', pageSec: 'Page',
      agentSec: 'Agent', cwd: 'Workdir', src: 'Source', transport: 'Transport',
      ident: 'Identity', deviceId: 'Device ID', copyBtn: 'Copy', webdriver: 'webdriver=true (automated)',
      lan: 'LAN', wan: 'WAN', today: 'Today ', queued: ' queued (delivered on reconnect)',
      emptyState: 'Messages relay live with zero server retention.<br>Offline targets do not queue — messages are dropped',
      identifyTargetOff: 'Device is not on the notify channel', identifySent: '🔔 Identify request sent to ',
      notInList: 'Device no longer in list', ip: 'Source IP', firstSeen: 'First seen', title: 'Title', session: 'Session',
      automation: 'Automation', cores: ' cores', dateDay: '', federated: ' · federated bridge',
      offlineQueued: ' (offline, message queued)', notNotify: 'Device is not on the aiti-user-notify channel',
      identifyFound: '🔎 Found me — this device', identifyFail: 'Identify failed: ',
      chatExport: '# pair chat export', me: 'me', mdItems: ' items (Markdown)',
      unreachable: 'target unreachable', renameFailShort: 'Rename failed', bridgeOff: 'Bridge unreachable',
      reconnecting: 'Reconnecting', connected: 'Connected', notifyTitle: 'Device pairing',
      prefsTitle: 'Notification settings', prefSound: 'Sound', prefNotify: 'Desktop notifications', prefTone: 'Tone', prefVolume: 'Volume', prefPreview: 'Preview', prefNotifyTest: 'Test',
      testNotifyBody: 'Test notification: if you can see this, desktop notifications work.',
      toneChime: 'Chime', tonePing: 'Ping', toneKnock: 'Knock',
      notifyDenied: 'Notification permission was denied (allow it again in the browser settings)', notifyUnsupported: 'This browser does not support desktop notifications',
      soundOnTip: 'Sound on (click to manage)', soundOffTip: 'Sound off (click to manage)',
      devicesWord: 'Devices', allWord: 'All', onlineCount: ' online', queuedLabel: 'Queued messages', selected: 'Selected ',
      broadcastPage: 'Broadcast: all browser pages', broadcastAgent: 'Broadcast: all agents', broadcastPair: 'Broadcast: all pair devices',
      notReady: 'Page identity not ready (bridge-client disconnected)', sendNet: 'Send failed (network)', notifyFail: 'user_notify failed',
      initFail: 'init failed', chunkFail: 'chunk failed', completeFail: 'complete failed', renameNet: 'Rename failed (network)',
    };
  // Dynamic getters keep every T.* reference in sync with the active locale.
  var T = {};
  Object.keys(T_ZH).forEach(function (k) {
    Object.defineProperty(T, k, { get: function () { return isZh() ? T_ZH[k] : (T_EN[k] !== undefined ? T_EN[k] : T_ZH[k]); } });
  });

  function kindLabel(k) { var tbl = isZh() ? KIND_LABELS.zh : KIND_LABELS.en; return tbl[k] || k; }
  /** Row badge: a page running inside the desktop shell is a native client,
   * not a web page (the bridge marks it with surface="desktop"). */
  function deviceKindLabel(d) {
    if (d && d.kind === 'page' && d.surface === 'desktop') return pick('客户端', 'client');
    return kindLabel(d && d.kind);
  }

  // ---- Notification preferences (browser-local, per bridge base) ----
  // Same model as the chat's sound toggle: a small persisted preference object
  // that only the page owns; nothing is sent to the bridge.
  var PAIR_PREFS_KEY = '__aiti_pair_prefs:';
  var PAIR_TONES = {
    chime: [{ f: 523.25, t: 0, d: 0.45 }, { f: 659.25, t: 0.18, d: 0.45 }],
    ping: [{ f: 880, t: 0, d: 0.3 }],
    knock: [{ f: 196, t: 0, d: 0.18 }, { f: 196, t: 0.14, d: 0.22 }],
  };
  function defaultPairPrefs() { return { sound: true, notify: true, tone: 'chime', volume: 0.6 }; }
  function normalizePairPrefs(raw) {
    var out = defaultPairPrefs();
    var o = raw && typeof raw === 'object' ? raw : {};
    if (typeof o.sound === 'boolean') out.sound = o.sound;
    if (typeof o.notify === 'boolean') out.notify = o.notify;
    if (PAIR_TONES[o.tone]) out.tone = o.tone;
    if (typeof o.volume === 'number' && isFinite(o.volume)) out.volume = Math.max(0, Math.min(1, o.volume));
    return out;
  }
  function readPairPrefs(base) {
    try { return normalizePairPrefs(JSON.parse(global.localStorage.getItem(PAIR_PREFS_KEY + base) || 'null')); }
    catch (e) { return defaultPairPrefs(); }
  }
  function writePairPrefs(base, prefs) {
    var clean = normalizePairPrefs(prefs);
    try { global.localStorage.setItem(PAIR_PREFS_KEY + base, JSON.stringify(clean)); } catch (e) {}
    return clean;
  }
  /** Only somebody else's message deserves attention; a local echo never does. */
  function shouldAlertFor(m) { return !!(m && !m.mine && (m.text || m.file)); }
  function toneLabel(k) { return k === 'ping' ? T.tonePing : k === 'knock' ? T.toneKnock : T.toneChime; }

  // ---- Pair chime: one AudioContext, unlocked by a gesture, suspended while idle ----
  // Same constraints as the chat's useAudio hook: browsers start a context
  // suspended until a gesture, a resume that settles late must not play a stale
  // chime, and a running context holds an audio output stream open.
  var pairAudio = (function () {
    var STALE_MS = 3000, IDLE_MS = 1000;
    var ctx = null, resuming = 0, idleTimer = null, armed = false;
    function get() {
      if (ctx && ctx.state !== 'closed') return ctx;
      try { ctx = new (global.AudioContext || global.webkitAudioContext)(); } catch (e) { ctx = null; }
      return ctx;
    }
    function scheduleSuspend() {
      clearTimeout(idleTimer);
      idleTimer = setTimeout(function () {
        if (resuming === 0 && ctx && ctx.state === 'running') { try { ctx.suspend().catch(function () {}); } catch (e) {} }
      }, IDLE_MS);
    }
    function arm() {
      if (armed || !global.addEventListener) return;
      armed = true;
      var once = function () {
        global.removeEventListener('pointerdown', once, true);
        global.removeEventListener('keydown', once, true);
        var c = get();
        if (c && c.state !== 'running') { try { c.resume().catch(function () {}); } catch (e) {} }
      };
      global.addEventListener('pointerdown', once, { capture: true, passive: true });
      global.addEventListener('keydown', once, { capture: true });
    }
    function play(tone, volume) {
      var c = get();
      if (!c) return;
      var spec = PAIR_TONES[tone] || PAIR_TONES.chime;
      var vol = Math.max(0, Math.min(1, Number(volume) || 0)) * 0.25;
      if (!vol) return;
      var requestedAt = Date.now();
      resuming++;
      var settle = function () { resuming--; scheduleSuspend(); };
      try {
        c.resume().then(function () {
          if (Date.now() - requestedAt > STALE_MS || c.state !== 'running') return;
          var now = c.currentTime;
          spec.forEach(function (n) {
            var osc = c.createOscillator(), gain = c.createGain();
            osc.connect(gain); gain.connect(c.destination);
            osc.type = 'sine'; osc.frequency.value = n.f;
            var at = now + n.t;
            gain.gain.setValueAtTime(0, at);
            gain.gain.linearRampToValueAtTime(vol, at + 0.02);
            gain.gain.exponentialRampToValueAtTime(0.001, at + n.d);
            osc.start(at); osc.stop(at + n.d + 0.02);
          });
        }).catch(function () {}).then(settle);
      } catch (e) { settle(); }
    }
    return { arm: arm, play: play };
  })();

  var PAIR_UNREAD_KEY = '__aiti_pair_unread:';
  var PAIR_SEEN_KEY = '__aiti_pair_seen:';
  /** Cross-frame duplicate guard: the same pair message can reach more than one
   *  page frame/window (each dispatches aiti-pair-msg). One shared marker in
   *  localStorage keeps a 60s window so only the first frame alerts. */
  function seenRecently(base, id) {
    if (!id) return false;
    try {
      var all = JSON.parse(global.localStorage.getItem(PAIR_SEEN_KEY + base) || '{}') || {};
      var now = Date.now();
      if (all[id] && now - all[id] < 60000) return true;
      all[id] = now;
      var keys = Object.keys(all);
      if (keys.length > 50) {
        keys.sort(function (a, b) { return all[a] - all[b]; });
        for (var i = 0; i < keys.length - 50; i++) delete all[keys[i]];
      }
      global.localStorage.setItem(PAIR_SEEN_KEY + base, JSON.stringify(all));
      return false;
    } catch (e) { return false; }
  }
  function readUnread(base) {
    try { var n = parseInt(global.localStorage.getItem(PAIR_UNREAD_KEY + base), 10); return isFinite(n) && n > 0 ? n : 0; } catch (e) { return 0; }
  }
  function writeUnread(base, n) {
    try { if (n > 0) global.localStorage.setItem(PAIR_UNREAD_KEY + base, String(n)); else global.localStorage.removeItem(PAIR_UNREAD_KEY + base); } catch (e) {}
  }

  /** System notification: ServiceWorker first (mobile Chrome only delivers that
   *  way), window Notification as fallback. Never throws. */
  function showSystemNotification(title, body, tag, onClick) {
    var opts = { body: String(body || ''), tag: tag || undefined, silent: true, data: { url: (global.location && global.location.href) || '/' } };
    var winFallback = function () {
      try {
        var n = new global.Notification(title, opts);
        if (typeof onClick === 'function') n.onclick = function () { try { onClick(); } catch (e) {} n.close(); };
        setTimeout(function () { try { n.close(); } catch (e) {} }, 8000);
        return true;
      } catch (e) { return false; }
    };
    var sw = global.navigator && global.navigator.serviceWorker;
    if (sw && typeof sw.getRegistration === 'function') {
      return sw.getRegistration().then(function (reg) {
        if (!reg || typeof reg.showNotification !== 'function') return winFallback();
        return reg.showNotification(title, opts).then(function () { return true; }, winFallback);
      }).catch(winFallback);
    }
    return Promise.resolve(winFallback());
  }

  // ---- Alert center: one per bridge base, page-lifetime ----------------------
  // The carrier (aiti-pair extension) creates it before any panel mount, so an
  // incoming message alerts even when the pair UI was never opened. The widget
  // shares the same instance for its settings popover. Preferences and the
  // unread count are browser-local (localStorage), so a reload keeps the badge.
  var alertCenters = {};
  /** One key for the same bridge whether the base is absolute or site-relative. */
  function alertBaseKey(base) {
    var b = String(base || '').replace(/\/+$/, '');
    if (b.charAt(0) === '/' && global.location && global.location.origin) b = global.location.origin + b;
    return b;
  }
  function getAlertCenter(base, opts) {
    var key = alertBaseKey(base);
    var c = alertCenters[key];
    if (!c) { c = createAlertCenter(key); alertCenters[key] = c; }
    if (opts) {
      if (typeof opts.isOpen === 'function') c._setIsOpen(opts.isOpen);
      if (typeof opts.onActivate === 'function') c._setOnActivate(opts.onActivate);
    }
    return c;
  }
  function createAlertCenter(base) {
    var prefs = readPairPrefs(base);
    var unread = readUnread(base);
    var subs = [];
    var started = false;
    var isOpen = function () { return false; };
    var onActivate = null;
    function emit(ev, data) { subs.slice().forEach(function (cb) { try { cb(ev, data); } catch (e) {} }); }
    /** Tab-title badge: keeps a numeric prefix on top of whatever title the host has.
     *  Best-effort only: the host owns the title and may overwrite it right after
     *  (an observer that fought back starved the renderer), so the durable state
     *  is the persisted unread count + the toolbar dot, not the title. */
    function syncTitle() {
      try {
        var base0 = String(global.document.title || '').replace(/^\(\d+\)\s*/, '');
        var desired = unread > 0 ? '(' + unread + ') ' + base0 : base0;
        if (String(global.document.title) !== desired) global.document.title = desired;
      } catch (e) {}
    }
    function setUnread(n) {
      var v = Math.max(0, Math.floor(Number(n) || 0));
      if (v === unread) return;
      unread = v; writeUnread(base, unread); syncTitle(); emit('unread', unread);
    }
    function onMsg(e) {
      var m = (e && e.detail) || {};
      if (!shouldAlertFor(m)) return;
      if (seenRecently(base, String(m.id || ''))) return; // another frame already alerted for it
      if (prefs.sound) pairAudio.play(prefs.tone, prefs.volume);
      if (!isOpen()) {
        setUnread(unread + 1);
        if (prefs.notify) showPairToast(m); // in-app popup, governed by the same switch as the system notification
      }
      if (!prefs.notify) return;
      if (global.document.hasFocus && global.document.hasFocus()) return;
      if (!global.Notification || global.Notification.permission !== 'granted') return;
      queueSystemNotification(m);
    }
    // System notifications are throttled: a burst collapses into one notification
    // (fixed tag = the next one replaces it) shown at most once per window.
    var NOTIFY_MIN_MS = 3000;
    var notifyQueue = 0, notifyTimer = null, lastNotifyAt = 0, lastNotifyMsg = null;
    function queueSystemNotification(m) {
      notifyQueue += 1;
      lastNotifyMsg = m;
      var wait = Math.max(0, NOTIFY_MIN_MS - (Date.now() - lastNotifyAt));
      if (wait === 0) flushSystemNotification();
      else if (!notifyTimer) notifyTimer = setTimeout(flushSystemNotification, wait);
    }
    function flushSystemNotification() {
      notifyTimer = null;
      if (!notifyQueue) return;
      var n = notifyQueue, m = lastNotifyMsg || {};
      notifyQueue = 0;
      // The user came back while it waited: no late popup for an already-read tab.
      if (global.document.hasFocus && global.document.hasFocus()) return;
      lastNotifyAt = Date.now();
      var body = n > 1
        ? n + pick(' 条新消息', ' new messages')
        : m.type === 'file' ? '📎 ' + ((m.file && m.file.name) || '') : String(m.text || '').slice(0, 120);
      var title = n > 1 ? T.notifyTitle : ((m.from && m.from.name) || T.notifyTitle);
      showSystemNotification(title, body, 'apair-inbox', function () {
        try { global.focus(); } catch (e) {}
        if (onActivate) onActivate();
      });
    }
    /** In-app toast for a message that arrived while the panel is closed: works
     *  without notification permission or a service worker (the system
     *  notification above is the background extra). Click opens the panel. */
    function showPairToast(m) {
      try {
        var doc = global.document;
        if (!doc || !doc.body) return;
        var box = doc.getElementById('apair-toasts');
        if (!box) {
          box = doc.createElement('div');
          box.id = 'apair-toasts';
          box.style.cssText = 'position:fixed;right:16px;bottom:16px;z-index:2147483000;display:flex;flex-direction:column;gap:8px;max-width:min(340px,calc(100vw - 32px));pointer-events:none';
          doc.body.appendChild(box);
        }
        var card = doc.createElement('div');
        card.style.cssText = 'pointer-events:auto;background:var(--bg-panel,#1f2937);color:var(--text,#f9fafb);border:1px solid var(--border,rgba(255,255,255,.14));border-radius:12px;padding:10px 12px;box-shadow:0 12px 40px rgba(0,0,0,.35);font:13px/1.45 system-ui,sans-serif;cursor:pointer;display:flex;gap:8px;align-items:flex-start';
        var ic = doc.createElement('span'); ic.textContent = '✉'; ic.style.cssText = 'flex-shrink:0;opacity:.85';
        var body = doc.createElement('div'); body.style.cssText = 'min-width:0;flex:1';
        var tEl = doc.createElement('div'); tEl.textContent = (m.from && m.from.name) || T.notifyTitle;
        tEl.style.cssText = 'font-weight:600;font-size:12px;margin-bottom:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
        var mEl = doc.createElement('div');
        mEl.textContent = m.type === 'file' ? '📎 ' + ((m.file && m.file.name) || '') : String(m.text || '').slice(0, 140);
        mEl.style.cssText = 'opacity:.9;word-break:break-word;max-height:4.2em;overflow:hidden';
        var close = doc.createElement('button'); close.textContent = '✕';
        close.style.cssText = 'flex-shrink:0;background:none;border:none;color:inherit;opacity:.6;cursor:pointer;font:inherit;padding:0 2px';
        body.appendChild(tEl); body.appendChild(mEl);
        card.appendChild(ic); card.appendChild(body); card.appendChild(close);
        var dismiss = function () { try { card.remove(); } catch (e) {} };
        card.onclick = function (e) { if (e.target === close) return; dismiss(); if (onActivate) onActivate(); };
        close.onclick = dismiss;
        box.appendChild(card);
        while (box.children.length > 3) box.removeChild(box.firstChild);
        setTimeout(dismiss, 6000);
      } catch (e) {}
    }
    function start() {
      if (started) return;
      started = true;
      pairAudio.arm();
      if (global.addEventListener) global.addEventListener('aiti-pair-msg', onMsg);
      syncTitle();
    }
    function setPrefs(patch) {
      var next = {};
      for (var k in prefs) next[k] = prefs[k];
      for (var j in patch) next[j] = patch[j];
      prefs = writePairPrefs(base, next);
      emit('prefs', prefs);
      return prefs;
    }
    /** Ask for notification permission only from a user gesture (the settings toggle). */
    function requestNotify(on) {
      if (!on || !global.Notification) return Promise.resolve(setPrefs({ notify: false }));
      if (global.Notification.permission === 'granted') return Promise.resolve(setPrefs({ notify: true }));
      if (global.Notification.permission === 'denied') return Promise.resolve(setPrefs({ notify: false }));
      try {
        return Promise.resolve(global.Notification.requestPermission()).then(
          function (r) { return setPrefs({ notify: r === 'granted' }); },
          function () { return setPrefs({ notify: false }); });
      } catch (e) { return Promise.resolve(setPrefs({ notify: false })); }
    }
    function test() {
      pairAudio.play(prefs.tone, prefs.volume);
      // Explicit test: show the in-app toast even while the panel is open, so the
      // popup path itself is verifiable without waiting for a background message.
      showPairToast({ from: { name: T.notifyTitle }, type: 'text', text: T.testNotifyBody });
      if (!global.Notification) return { ok: false, error: 'unsupported' };
      if (global.Notification.permission !== 'granted') return { ok: false, error: 'permission' };
      showSystemNotification(T.notifyTitle, T.testNotifyBody, 'apair-test', onActivate);
      return { ok: true };
    }
    return {
      start: start,
      getPrefs: function () { return prefs; },
      setPrefs: setPrefs,
      requestNotify: requestNotify,
      getUnread: function () { return unread; },
      setUnread: setUnread,
      clearUnread: function () { setUnread(0); },
      test: test,
      subscribe: function (cb) { subs.push(cb); return function () { subs = subs.filter(function (x) { return x !== cb; }); }; },
      _setIsOpen: function (fn) { isOpen = fn; },
      _setOnActivate: function (fn) { onActivate = fn; },
    };
  }
  function createPair(opts) {
    opts = opts || {};
    var base = String(opts.base || inferBase()).replace(/\/+$/, '');
    var DEVICES_CACHE_KEY = '__aiti_pair_devices:' + base; // fallback data source when in-memory state is wiped (remount / freeze)
    var listeners = {}; // event -> [cb]
    var myName = opts.name || null;
    var started = false;
    var disposed = false;
    var devices = [];      // unified device view (page/agent/pair)
    var history = [];      // chat stream (live + local echo)
    // Page identity (exposed by bridge-client): pair downlink rides aiConns (pageId channel); uplink REST is endorsed by the page identity
    function identity() {
      var idt = global.__aitiBridgeIdentity;
      return idt && idt.instanceId ? idt : null; // secret may be empty: role=ai connections self-identify, the bridge verifies by instanceId
    }
    function getInstanceId() { var idt = identity(); return idt ? idt.instanceId : null; }
    function getPageId() {
      try { var d = global.__dbg; if (d && d.pageId) return String(d.pageId); } catch (e) {}
      var iid = getInstanceId();
      return iid ? iid + '/host' : null;
    }
    function getSelfPageId() {
      var pid = getPageId();
      if (pid) return pid;
      var iid = getInstanceId();
      return iid ? iid + '/host' : null;
    }
    var NAME_KEY = '__aiti_pair_name:' + base;

    function inferBase() {
      var path = String(global.location && global.location.pathname || '');
      // pi-web embedded bridge: workbench served by the extension -> bridge endpoint prefix <basePath>/api/extensions/aiti-devtools/mcp
      // (extId here is aiti-devtools; the slice keeps a /dev-style basePath prefix)
      var i = path.indexOf('/api/extensions/aiti-devtools/');
      if (i >= 0) return global.location.origin + path.slice(0, i) + '/api/extensions/aiti-devtools/mcp';
      return global.location.origin + (path.indexOf('/aiti/') === 0 ? '/aiti' : '');
    }
    // Listener errors stay isolated (one bad consumer must not break the others), but they are no longer
    // silent: a swallowed ReferenceError inside renderMsgs made received messages invisible with zero trace.
    function emit(ev, data) { (listeners[ev] || []).forEach(function (cb) { try { cb(data); } catch (e) { try { console.warn('[aiti-pair] listener ' + ev + ' failed:', e); } catch (e2) {} } }); }
    function on(ev, cb) { (listeners[ev] = listeners[ev] || []).push(cb); return function () { listeners[ev] = (listeners[ev] || []).filter(function (x) { return x !== cb; }); }; }

    function loadName() {
      try { if (!myName) myName = global.localStorage.getItem(NAME_KEY) || null; } catch (e) {}
    }
    function saveName() {
      try { global.localStorage.setItem(NAME_KEY, myName || ''); } catch (e) {}
    }
    loadName();

    /** Phone / new-device entry link (the QR payload and the copy-link share this one source).
     *  pi-web embedded bridge (relative base, may carry a basePath) → full workbench URL + ?pair=1 deep link:
     *  opening the AI window pops the pairing panel automatically, same experience as desktop
     *  "open pi-web → click device pairing" (the aiti-pair client consumes the param).
     *  Non-embedded base (standalone bridge/cockpit) has no workbench to point at -> callers hide the phone entry via piWebBase. */
    var piWebBase = /\/api\/extensions\/aiti-devtools\//.test(base); // only pi-web embedded bridges (workbench deep link) show the phone entry (pair.html retired)
    function pairPageUrl() {
      var p = base.replace(/\/mcp$/, '');
      if (p.charAt(0) === '/') {
        var root = p.split('/api/extensions')[0];
        var origin = global.location && global.location.origin ? global.location.origin : '';
        return origin + root + '/?pair=1';
      }
      return p + '/?pair=1'; // non-pi-web base (cockpit -> standalone bridge) has no workbench; callers hide the entry via piWebBase
    }

    function http(path, body, rawBody) {
      var init = body || rawBody ? { method: 'POST', headers: rawBody ? {} : { 'Content-Type': 'application/json' }, body: rawBody || JSON.stringify(body) } : {};
      return fetch(base + path, init).then(function (r) { return r.json().catch(function () { return null; }); })
        .catch(function () { return null; });
    }

    // ---- downlink consumption (aiConns pair_msg -> aiti-pair-msg page event; the aiti-pair ext adds a module-level listener for closed-state unread) ----
        // ---- Registration is deprecated: the pair widget goes up/down with its page identity
        // ---- (instanceId exposed by bridge-client) ----
        // ---- Downlink: aiConns pair_msg (bridge-forwarded, dispatched to page events via
        // ---- bridge-client) — no dedicated SSE ----
    var onPairMsg = function (e) { // B5: kept by reference; removed in stop() (prevents remount listener leak / phantom unread)
      var m = e.detail || {};
      // Live bridge frames carry type "pair_msg" (files ride in .file); only a local echo has type "file".
      // Deciding on m.type alone turned every RECEIVED file into an empty text bubble (no download card).
      var isFile = !!(m.file) || m.type === 'file';
      var env = { id: m.id, type: isFile ? 'file' : 'text', from: m.from, to: m.to, ts: m.ts, text: m.text, file: m.file };
      if (!env.from || (env.type === 'text' && !env.text && !env.file)) return;
      pushHistory(env, false);
      emit(env.type, env); emit('message', env);
    };
    global.addEventListener('aiti-pair-msg', onPairMsg);

    // ---- Page inbox catch-up (frame-drop fallback): while the panel is visible, device polling
    // ---- piggybacks incremental pulls (frame-id dedupe), zero new timers ----
    var inboxSeq = 0;
    function pullInbox() {
      var idt = identity();
      if (!idt) return;
      fetch(base + '/bridge/pair/inbox?instanceId=' + encodeURIComponent(idt.instanceId) + '&since=' + inboxSeq)
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (!d || !d.ok || !d.items || !d.items.length) { if (d && d.seq) inboxSeq = d.seq; return; }
          if (d.seq) inboxSeq = d.seq;
          d.items.forEach(function (m) {
            var env = m.env || m;
            var dup = history.some(function (h) { return h.id === env.id; });
            if (dup) return;
            pushHistory(env, false);
            emit(env.type === 'file' ? 'file' : 'text', env);
            emit('message', env);
          });
        }).catch(function () {});
    }

    // ---- Device list / inbox ---------------------------------------------------------
    // Refresh rules (all three are required for a flicker-free panel):
    //   1. one request in flight at a time; triggers landing meanwhile are coalesced into one rerun;
    //   2. an identical payload emits nothing → zero DOM writes on a no-op refresh;
    //   3. rows are patched by key (see patchKeyed): only rows whose *content* changed are rebuilt,
    //      and selection/hover only updates the class attribute — never replaces the node. Replacing
    //      rows mid-refresh is what made the list "hard to select" (a click landing on a row that was
    //      swapped out between pointerdown and pointerup is dropped) and replayed entry animations.
    var BRIDGE_EVENT = 'aiti-bridge-event';
    var devicesSig = '';      // signature of the last applied device view (change detection)
    var refreshing = null;    // in-flight refresh promise (join)
    var refreshQueued = false;// a trigger landed while a refresh was in flight → run once more
    function devicesSignature(list) {
      var rows = (list || []).map(function (d) {
        return [d.kind, d.id, d.online === false ? 0 : 1, d.name || '', d.cwd || '', d.deviceLabel || '', (d.device && d.device.deviceType) || '', (d.device && d.device.host && d.device.host.hostname) || ''].join('\u0001');
      });
      rows.sort(); // order-insensitive: a bridge-side reorder is not a device change
      return rows.join('\u0002');
    }
    function applyDevices(list) {
      devices = list;
      var sig = devicesSignature(list);
      if (sig === devicesSig) return false; // unchanged → no emit → no DOM work (idle refresh is free)
      devicesSig = sig;
      try { global.localStorage.setItem(DEVICES_CACHE_KEY, JSON.stringify({ ts: Date.now(), devices: devices })); } catch (e) {}
      emit('devices', devices);
      return true;
    }
    function refreshDevices() {
      if (disposed) return Promise.resolve(devices);
      if (refreshing) { refreshQueued = true; return refreshing; } // coalesce: one request in flight
      refreshing = fetch(base + '/bridge/pair/devices', { cache: 'no-store' }).then(function (r) { return r.json(); }).then(function (b) {
        if (b && b.devices) applyDevices(b.devices);
        emit('status', { state: 'connected' }); // B4: status dot reflects real bridge reachability (was always green)
        return devices;
      }).catch(function () { emit('status', { state: 'off' }); return devices; }).then(function (list) {
        refreshing = null;
        if (refreshQueued && !disposed) { refreshQueued = false; Promise.resolve().then(function () { refreshDevices(); }); }
        return list;
      });
      return refreshing;
    }
    // Debounced trigger (a burst of events → one request). Never a repeating timer.
    var refreshTimer = null;
    function scheduleDeviceRefresh(delay) {
      if (disposed || refreshTimer) return;
      refreshTimer = setTimeout(function () { refreshTimer = null; refreshDevices(); }, typeof delay === 'number' ? delay : 150);
    }
    function onBridgeEvent(e) {
      var m = e && e.detail;
      // Bridge-side "unified device view changed" push (join / leave / rename / online flip)
      if (m && m.type === 'event' && m.event === 'pair_devices') scheduleDeviceRefresh(120);
    }
    global.addEventListener(BRIDGE_EVENT, onBridgeEvent);
    // ---- Sending ----
    function sendText(to, text, opts) {
      var idt = identity();
      if (!idt) return Promise.reject(new Error(T.notReady));
      // notify=true → the bridge also pops an interaction card on the target page (🔔 send); it must
      // ride the request body — dropping it made the bell button behave like a plain send.
      return http('/bridge/pair/message', { instanceId: idt.instanceId, secret: idt.secret || '', pageId: getPageId(), to: to || 'all', text: String(text || ''), notify: !!(opts && opts.notify) }).then(function (r) {
        if (!r) throw new Error(T.sendNet);
        if (r.ok) {
          var pid = getPageId() || idt.instanceId;
          pushHistory({ id: 'local_' + Date.now(), type: 'text', from: { id: pid, kind: 'page', name: myName || pid }, to: to || 'all', text: String(text), ts: Date.now() }, true);
        }
        return r;
      });
    }

    /** 🔔 identify request: make the target device pop a 50s self-info card (pair → pair card;
     *  degraded to agent/page receiving a text attribution) */
    // Popup message = plain text with a 🔔 prefix (existing message endpoint, lands in the chat
    // stream); identify = a user_notify command request (callUserNotify, see below).
    /** 🔔/🔎 notify & identify (via the bridge's existing MCP HTTP endpoint tools/call user_notify,
     *  stateless direct call — zero changes underneath) —
     *  only page devices (injected pages / AI windows, the aiti-user-notify coverage) can receive:
     *  interaction notify-only → the page's ready-made notify card.
     *  pair phones are not covered by this channel → the sender just sends a message (🔔/🔎 prefix
     *  text), handled locally by the receiver. */
    function callUserNotify(targetPageId, title, body, timeoutMs) {
      return fetch(base + '/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'accept': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 'pair_notify_' + Date.now(), method: 'tools/call', params: { name: 'user_notify', arguments: { title: String(title || ''), body: String(body || ''), timeout: timeoutMs || 50000, pageId: targetPageId } } })
      }).then(function (r) { return r.json().catch(function () { return null; }); }).then(function (j) {
        var payload = j && j.result && j.result.content && j.result.content[0] ? j.result.content[0].text : null;
        var parsed = null; try { parsed = payload ? JSON.parse(payload) : null; } catch (e) {}
        if (!parsed || !parsed.notified) throw new Error(parsed && parsed.error ? parsed.error : T.notifyFail);
        return parsed;
      });
    }

    function sendFile(to, file, onProgress) {
      var idt = identity();
      if (!idt) return Promise.reject(new Error(pick('页面身份未就绪', 'Page identity not ready'))); // user-visible: localized via pick()
      var mime = file.type || 'application/octet-stream';
      return http('/bridge/pair/file/init', { instanceId: idt.instanceId, secret: idt.secret || '', pageId: getPageId(), to: to || 'all', name: file.name, size: file.size, mime: mime }).then(function (r) {
        if (!r || !r.ok) throw new Error((r && r.error) || T.initFail);
        var fileId = r.fileId;
        var off = 0;
        function next() {
          if (off >= file.size) return complete();
          var slice = file.slice(off, Math.min(off + CHUNK, file.size));
          return fetch(base + '/bridge/pair/file/chunk/' + fileId + '?n=' + Math.floor(off / CHUNK) + '&instanceId=' + encodeURIComponent(idt.instanceId) + '&pageId=' + encodeURIComponent(getPageId() || ''), { method: 'POST', body: slice })
            .then(function (resp) { return resp.json().catch(function () { return null; }); })
            .then(function (cr) {
              if (!cr || cr.error) throw new Error((cr && cr.error) || T.chunkFail);
              off = cr.bytes;
              if (onProgress) { try { onProgress(off, file.size); } catch (e) {} }
              return next();
            });
        }
        function complete() {
          return http('/bridge/pair/file/complete/' + fileId + '?instanceId=' + encodeURIComponent(idt.instanceId) + '&pageId=' + encodeURIComponent(getPageId() || ''), {}).then(function (cr) {
            if (!cr || !cr.ok) throw new Error((cr && cr.error) || T.completeFail);
            pushHistory({ id: 'local_' + Date.now(), type: 'file', from: { id: idt.instanceId, kind: 'page', name: myName }, to: to || 'all', file: { fileId: fileId, name: file.name, size: file.size, mime: mime }, ts: Date.now() }, true);
            return { fileId: fileId };
          });
        }
        return next();
      });
    }

    function fileUrl(fileId) {
      var idt = identity();
      return base + '/bridge/pair/file/' + encodeURIComponent(fileId) + (idt ? '?instanceId=' + encodeURIComponent(idt.instanceId) + '&secret=' + encodeURIComponent(idt.secret || '') : '');
    }

    function pushHistory(env, mine) {
      // pair_msg envelope normalization (live frames and inbox catch-up share the same shape): type normalized to file/text for the render/export branches
      if (env.type === 'pair_msg') env.type = env.file ? 'file' : 'text';
      env.mine = !!mine || !!(env.from && env.from.id && String(env.from.id).split('/')[0] === getInstanceId());
      history.push(env);
      if (history.length > 500) history.splice(0, history.length - 500);
      emit('history', history);
    }

    // ---- Thaw anchors (background-frozen SSE on phones is killed -> rebuild on foreground; the same
    // ---- anchors as bridge-client, plus window focus) ----
    // User-visible moments = one coalesced refresh (+ inbox catch-up): visibility / network / focus.
    // These are extra triggers on top of the interval below, not a replacement for it.
    function armThawHooks() {
      if (typeof document === 'undefined' || !document.addEventListener) return;
      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible' && started) { thaw(); }
      });
      global.addEventListener('pageshow', function (e) { if (e.persisted && started) thaw(); });
      global.addEventListener('online', function () { if (started) thaw(); });
      global.addEventListener('focus', function () { if (started) scheduleDeviceRefresh(0); });
    }
    function thaw() {
      if (disposed || !started) return;
      scheduleDeviceRefresh(0); // recovery moment → catch up (coalesced with any pending push)
      pullInbox();
    }
    armThawHooks();

    function setName(name) { // B3: actually reported to the bridge (listDevices prefers custom name); localStorage keeps local display
      var clean = String(name || '').trim().slice(0, 40);
      if (!clean) return Promise.resolve({ ok: false, error: 'bad name' });
      var idt = identity();
      if (!idt) return Promise.reject(new Error(T.notReady));
      return http('/bridge/pair/name', { instanceId: idt.instanceId, secret: idt.secret || '', pageId: getPageId(), name: clean }).then(function (r) {
        if (r && r.ok) { myName = r.name || clean; saveName(); }
        return r || { ok: false, error: T.renameNet };
      });
    }
    function getName() { return myName; }
    function getDevices() {
      if (devices && devices.length) return devices;
      // In-memory state lost (remount / freeze recovery) → fall back to the latest cache (10 min freshness) so the first frame already has a list
      try {
        var o = JSON.parse(global.localStorage.getItem(DEVICES_CACHE_KEY) || 'null');
        if (o && o.devices && o.devices.length && Date.now() - o.ts < 600000) return o.devices;
      } catch (e) {}
      return devices || [];
    }
    function getHistory() { return history; }

    function start() {
      if (started) return Promise.resolve();
      started = true;
      pullInbox(); // first pull (fills messages missed while offline after refresh)
      setPolling(true); // on by default; a no-op tick now costs zero DOM writes (see applyDevices)
      return refreshDevices();
    }
    function stop() {
      disposed = true;
      started = false;
      setPolling(false);
      if (refreshTimer) { clearTimeout(refreshTimer); refreshTimer = null; }
      global.removeEventListener('aiti-pair-msg', onPairMsg); // B5: prevents remount listener leak (phantom unread / memory growth)
      global.removeEventListener(BRIDGE_EVENT, onBridgeEvent);
    }

    // ---- Polling fallback -----------------------------------------------------------------
    // Runs only while the panel is visible (wired through setPolling) and is now harmless: a tick
    // whose payload did not change performs zero DOM writes (see applyDevices).
    var POLL_MS = 5000;
    var pollingTimer = null;
    function setPolling(on) {
      if (on && !pollingTimer && !disposed) pollingTimer = setInterval(function () { if (!disposed) { refreshDevices(); pullInbox(); } }, POLL_MS);
      else if (!on && pollingTimer) { clearInterval(pollingTimer); pollingTimer = null; }
    }

    return { start: start, stop: stop, on: on, pullInbox: pullInbox, sendText: sendText, callUserNotify: callUserNotify, sendFile: sendFile, fileUrl: fileUrl, pairPageUrl: pairPageUrl, piWebBase: function () { return piWebBase; }, setName: setName, getName: getName, getDevices: getDevices, getHistory: getHistory, getInstanceId: getInstanceId, getSelfPageId: getSelfPageId, isConnected: function () { return !!identity(); }, refreshDevices: refreshDevices, setPolling: setPolling };
  }

  // ================= widget UI (mount; shared by cockpit / pi-web ext) =================
  // Theme adaptation: on mount the widget reads CSS variables off the host documentElement
  // (pi-web --text/--bg-panel/--accent, cockpit --text/--panel name match; built-in light fallback when no host vars).
  var WIDGET_CSS = [
    '.apair{position:relative;width:100%;display:flex;flex-direction:column;height:100%;min-height:0;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,"PingFang SC","Microsoft YaHei",sans-serif;color:var(--ap-fg);background:var(--ap-panel)}',
    '.apair *,.apair *::before,.apair *::after{box-sizing:border-box}',
    '.apair ::-webkit-scrollbar{width:8px;height:8px}',
    '.apair ::-webkit-scrollbar-thumb{background:var(--ap-line);border-radius:4px}',
    '.apair ::-webkit-scrollbar-thumb:hover{background:var(--ap-dim)}',
    // ---- Header: status dot + local device name (ghost input) + device count ----
    '.apair-head{display:flex;align-items:center;gap:9px;padding:9px 12px;border-bottom:1px solid var(--ap-line);flex-shrink:0}',
    '.apair-dot{width:8px;height:8px;border-radius:50%;background:#10b981;flex-shrink:0;box-shadow:0 0 0 3px rgba(16,185,129,.16)}',
    '.apair-dot.mid{background:#f59e0b;box-shadow:0 0 0 3px rgba(245,158,11,.16);animation:ap-pulse 1.2s ease-in-out infinite}',
    '.apair-dot.off{background:#9ca3af;box-shadow:none;animation:none}',
    '@keyframes ap-pulse{50%{opacity:.35}}',
    '.apair-name{flex:0 1 auto;width:158px;min-width:0;background:transparent;border:1px solid transparent;border-radius:7px;color:var(--ap-fg);padding:3px 8px;font:inherit;font-weight:600;transition:border-color .12s,background .12s}',
    '.apair-name:hover{border-color:var(--ap-line)}',
    '.apair-name:focus{outline:none;border-color:var(--ap-accent);background:var(--ap-panel)}',
    '.apair-head .sp{flex:1;min-width:0}',
    '.apair-count{font-size:10px;color:var(--ap-dim);background:var(--ap-surface);border-radius:9px;padding:2px 9px;white-space:nowrap}',
    '.apair-target{display:none;max-width:38%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;font-weight:600;color:var(--ap-accent);cursor:pointer;border:1px solid var(--ap-line);border-radius:7px;padding:2px 8px}',
    '.apair-target::after{content:" ▼";font-size:8px;color:var(--ap-dim)}',
    '.apair-hbtn{background:transparent;border:1px solid transparent;border-radius:7px;color:var(--ap-dim);cursor:pointer;font:inherit;font-size:13px;padding:3px 6px;line-height:1;flex-shrink:0;transition:color .12s,border-color .12s}',
    '.apair-hbtn:hover{color:var(--ap-fg);border-color:var(--ap-line)}',
    '.apair-hbtn.on{color:var(--ap-accent);border-color:var(--ap-accent)}',
    '.apair-hbtn.hact{font-size:11px}',
    // ---- Sidebar device list ----
    '.apair-body{display:flex;flex:1;min-height:0}',
    '.apair-side{width:176px;flex-shrink:0;border-right:1px solid var(--ap-line);overflow-y:auto;padding:8px;display:flex;flex-direction:column;gap:2px;background:var(--ap-page)}',
    '.apair-sidehd{display:none;align-items:center;gap:4px;font-size:10px;color:var(--ap-dim);padding:2px 4px 6px 8px;text-transform:uppercase;letter-spacing:.06em}',
    '.apair-sidehd .t{flex:1;min-width:0}',
    '.apair-flt{background:transparent;border:1px solid transparent;border-radius:5px;color:var(--ap-dim);cursor:pointer;font:inherit;font-size:9px;padding:2px 6px;line-height:1;flex-shrink:0;letter-spacing:0;transition:color .12s,border-color .12s}',
    '.apair-flt:hover{color:var(--ap-fg);border-color:var(--ap-line)}',
    '.apair-flt.on{color:var(--ap-accent);border-color:var(--ap-accent)}',
    '.apair-dev{display:flex;align-items:center;gap:8px;padding:6px 8px;border-radius:8px;cursor:pointer;min-width:0;border:1px solid transparent;transition:background .12s}',
    '.apair-dev:hover{background:var(--ap-surface)}',
    '.apair-dev.sel{background:var(--ap-accent-soft)}',
    '.apair-dev.sel .nm{color:var(--ap-accent);font-weight:600}',
    '.apair-dev .ic{width:26px;height:26px;border-radius:8px;background:var(--ap-panel);border:1px solid var(--ap-line);display:flex;align-items:center;justify-content:center;font-size:13px;flex-shrink:0}',
    '.apair-dev .nmc{flex:1;min-width:0;display:flex;flex-direction:column;gap:1px}',
    '.apair-dev .nm{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12px;flex-shrink:0}',
    '.apair-dev .nm-info{white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:9px;color:var(--ap-dim)}',
    '.apair-dev.off .nm{opacity:.55}',
    '.apair-dev .dot{width:6px;height:6px;border-radius:50%;background:#10b981;flex-shrink:0}',
    '.apair-dev .dot.off{background:#cbd5e1}',
    '.apair-dev .kd{font-size:9px;color:var(--ap-dim);flex-shrink:0;letter-spacing:.04em}',
    // The self row reuses the kind slot (its "page" kind is meaningless to the operator)
    '.apair-dev .kd.self{color:var(--ap-accent);background:var(--ap-accent-soft);border-radius:6px;padding:1px 5px;font-weight:600}',
    // ---- Device detail: inline ℹ button + grouped key-value overlay ----
    '.apair-devinfo{background:transparent;border:1px solid transparent;border-radius:6px;color:var(--ap-dim);cursor:pointer;font:inherit;font-size:13px;line-height:1;padding:5px 6px;min-width:26px;flex-shrink:0;text-align:center;transition:color .12s,background .12s;display:flex;align-items:center;justify-content:center}',
    '.apair-devinfo:hover{color:var(--ap-accent);background:var(--ap-accent-soft)}',
    '.apair-devinfo svg{display:block}',
    '.apair-dl{display:flex;flex-direction:column;min-width:0;flex:1;min-height:0;overflow-y:auto}',
    '.apair-dgrp{font-size:10px;color:var(--ap-dim);letter-spacing:.06em;padding:9px 0 3px;flex-shrink:0}',
    '.apair-dgrp:first-child{padding-top:2px}',
    '.apair-drow{display:flex;gap:10px;padding:4px 0;font-size:12px;line-height:1.5;min-width:0}',
    '.apair-drow .k{flex-shrink:0;width:82px;color:var(--ap-dim)}',
    '.apair-drow .v{flex:1;min-width:0;word-break:break-all;color:var(--ap-fg)}',
    '.apair-dbadge{display:inline-block;background:var(--ap-accent-soft);color:var(--ap-accent);border-radius:6px;padding:0 6px;font-size:10px;font-weight:600;margin-left:6px;vertical-align:1px}',
    // ---- Message area: bubbles + timestamps ----
    '.apair-main{flex:1;display:flex;flex-direction:column;min-width:0;min-height:0;background:var(--ap-page)}',
    '.apair-msgs{flex:1;overflow-y:auto;padding:14px 12px;display:flex;flex-direction:column;gap:8px;min-height:0}',
    '.apair-msg{max-width:78%;display:flex;flex-direction:column;gap:3px;animation:ap-in .18s ease-out}',
    '@keyframes ap-in{from{opacity:0;transform:translateY(4px)}}',
    '.apair-msg.mine{align-self:flex-end;align-items:flex-end}',
    '.apair-bub{padding:7px 11px;border-radius:12px;background:var(--ap-panel);border:1px solid var(--ap-line);word-break:break-word;white-space:pre-wrap;box-shadow:0 1px 2px rgba(0,0,0,.04)}',
    '.apair-msg.mine .apair-bub{background:var(--ap-accent);border-color:transparent;color:var(--ap-accent-c);border-bottom-right-radius:4px}',
    '.apair-msg:not(.mine) .apair-bub{border-bottom-left-radius:4px}',
    '.apair-who{font-size:10px;color:var(--ap-dim);padding:0 4px}',
    '.apair-meta{font-size:9px;color:var(--ap-dim);padding:0 4px}',
    // ---- File card ----
    '.apair-file{display:flex;align-items:center;gap:9px;min-width:190px}',
    '.apair-file .fic{width:32px;height:32px;border-radius:8px;background:var(--ap-surface);display:flex;align-items:center;justify-content:center;font-size:15px;flex-shrink:0}',
    '.apair-msg.mine .apair-file .fic{background:rgba(255,255,255,.2)}',
    '.apair-file .fm{flex:1;min-width:0}',
    '.apair-file .fn{font-size:12px;font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.apair-file .fs{font-size:10px;color:var(--ap-dim)}',
    '.apair-msg.mine .apair-file .fs{color:inherit;opacity:.7}',
    '.apair-file .fb{flex-shrink:0;border:1px solid var(--ap-line);border-radius:7px;padding:4px 10px;font-size:11px;color:var(--ap-accent);cursor:pointer;text-decoration:none;background:var(--ap-panel)}',
    '.apair-file .fb:hover{border-color:var(--ap-accent)}',
    // ---- Empty state ----
    '.apair-empty{flex:1;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:8px;color:var(--ap-dim);font-size:12px;padding:26px 16px;text-align:center}',
    '.apair-empty .big{font-size:30px;opacity:.55}',
    // ---- Progress bar ----
    '.apair-prog{display:none;align-items:center;gap:9px;padding:7px 12px;font-size:11px;color:var(--ap-muted);border-top:1px solid var(--ap-line);flex-shrink:0;background:var(--ap-panel)}',
    '.apair-prog.show{display:flex}',
    '.apair-prog .t{max-width:40%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}',
    '.apair-prog .bar{flex:1;height:4px;border-radius:2px;background:var(--ap-surface);overflow:hidden}',
    '.apair-prog .bar i{display:block;height:100%;background:var(--ap-accent);border-radius:2px;transition:width .15s}',
    // ---- Composer ----
    '.apair-comp{display:flex;flex-direction:column;gap:6px;padding:10px;border-top:1px solid var(--ap-line);flex-shrink:0;background:var(--ap-panel)}',
    '.apair-comp textarea{width:100%;resize:none;background:var(--ap-page);border:1px solid var(--ap-line);border-radius:10px;color:var(--ap-fg);padding:8px 10px;font:inherit;min-height:52px;max-height:110px;transition:border-color .12s,box-shadow .12s;box-sizing:border-box;display:block}',
    '.apair-comp-btns{display:flex;gap:8px;justify-content:flex-end;align-items:center}',
    '.apair-comp textarea:focus{outline:none;border-color:var(--ap-accent);box-shadow:0 0 0 3px var(--ap-accent-soft)}',
    '.apair-btn{background:var(--ap-panel);border:1px solid var(--ap-line);border-radius:9px;color:var(--ap-fg);padding:7px 12px;cursor:pointer;font:inherit;white-space:nowrap;transition:border-color .12s,filter .12s}',
    '.apair-btn:hover{border-color:var(--ap-dim)}',
    '.apair-btn.primary{background:var(--ap-accent);color:var(--ap-accent-c);border-color:transparent}',
    '.apair-btn.primary:hover{border-color:transparent;filter:brightness(1.08)}',
    '.apair-btn:disabled{opacity:.5;cursor:default}',
    // ---- Notification settings popover (anchored above the composer) ----
    '.apair-prefs{position:absolute;right:10px;bottom:58px;z-index:20;width:min(280px,calc(100% - 20px));background:var(--ap-panel);border:1px solid var(--ap-line);border-radius:12px;padding:12px;display:flex;flex-direction:column;gap:10px;box-shadow:0 12px 40px rgba(0,0,0,.28)}',
    '.apair-prefs[hidden]{display:none}',
    '.apair-prefs-t{font-size:12px;font-weight:600}',
    '.apair-pref-row{display:flex;align-items:center;gap:8px;font-size:12px}',
    '.apair-pref-row>span:first-child{flex:1;min-width:0;color:var(--ap-fg)}',
    '.apair-pref-row select{background:var(--ap-page);border:1px solid var(--ap-line);border-radius:7px;color:var(--ap-fg);font:inherit;font-size:12px;padding:3px 6px}',
    '.apair-pref-row input[type=range]{flex:1;min-width:0;accent-color:var(--ap-accent)}',
    '.apair-pref-row input[type=checkbox]{accent-color:var(--ap-accent);width:15px;height:15px}',
    '.apair-pref-hint{color:#b45309;font-size:11px;line-height:1.45}',
    '.apair-pref-hint[hidden]{display:none}',
    // ---- Small screens (<=640): drawer device list + compact header + no horizontal overflow ----
    '.apair-hbtn.side-tgl{display:none}',
    // ---- Large screens: wider sidebar + narrower bubbles + more breathing room (matches the panel's 720/900 responsive default sizes) ----
    '@media (min-width:1024px){.apair-side{width:212px}.apair-msg{max-width:74%}.apair-msgs{padding:16px 14px}.apair-head{padding:10px 14px}}',
    '@media (min-width:1536px){.apair-side{width:244px}.apair-msgs{padding:18px 16px}.apair-empty .big{font-size:36px}}',
    '@media (max-width:640px){',
    '  .apair-head{gap:6px;padding:8px 10px}',
  '  .apair-head .hact{display:none}',
  '  .apair-sidehd{display:flex}',
    '  .apair-name{width:auto;flex:1;min-width:0}',
    '  .apair-count{display:none}',
    '  .apair-target{display:inline-block}',
    '  .apair-hbtn.side-tgl{display:inline-flex}',
    '  .apair-side{position:absolute;top:0;bottom:0;left:0;width:min(240px,80vw);transform:translateX(-103%);transition:transform .16s ease;z-index:6;box-shadow:10px 0 28px rgba(0,0,0,.14)}',
    '  .apair.side-open .apair-side{transform:none}',
    '  .apair-side-mask{display:none;position:absolute;inset:0;background:rgba(0,0,0,.32);z-index:5}',
    '  .apair.side-open .apair-side-mask{display:block}',
    '  .apair-comp{gap:6px;padding:8px}',
    '  .apair-comp textarea{min-width:0}',
    '  .apair-msg{max-width:88%}',
    '  .apair-side svg{max-width:100%;height:auto !important}', // the empty-state inline QR (160px) must shrink inside the drawer
    '}',
  ].join('\n');

  /** Collect theme variables from the host documentElement (light fallback); applied locally on the widget root. */
  function themeVars() {
    var cs = getComputedStyle(document.documentElement);
    function pick(names, fb) {
      for (var i = 0; i < names.length; i++) { var v = (cs.getPropertyValue(names[i]) || '').trim(); if (v) return v; }
      return fb;
    }
    var tv = {
      '--ap-fg': pick(['--text'], '#0f172a'),
      '--ap-muted': pick(['--text-muted', '--muted'], '#64748b'),
      '--ap-dim': pick(['--text-dim', '--dim'], '#94a3b8'),
      '--ap-line': pick(['--border'], '#e2e8f0'),
      '--ap-panel': pick(['--bg-panel', '--panel'], '#ffffff'),
      '--ap-surface': pick(['--bg-hover', '--panel2'], '#f1f5f9'),
      '--ap-page': pick(['--bg', '--panel2'], '#f8fafc'),
      '--ap-accent': pick(['--accent'], '#2563eb'),
      '--ap-accent-c': pick(['--accent-contrast'], '#ffffff'),
      '--ap-accent-soft': pick(['--accent-soft'], 'rgba(37,99,235,.10)'),
    };
    return tv;
  }

  // phone entry visibility (B8): only pi-web embedded bridge bases have a workbench deep link (pair.html retired)
  function createPairPiWeb(opts) {
    return /\/api\/extensions\/aiti-devtools\//.test(String((opts && opts.base) || ''));
  }

  function mountWidget(el, opts) {
    opts = opts || {};
    var p = createPair(opts);
    /** The page identity (bridge-client) may not be connected when the panel mounts:
     *  on narrow screens the aiti-devtools toolbar entry is clipped and never mounts,
     *  and that component used to own the bridge connection. Ask the carrier to
     *  ensure it; called on mount and on every device refresh, so retries ride the
     *  existing refresh cadence (no new timer) until identity appears. */
    function ensureIdentity() {
      try {
        if (p.isConnected()) return;
        if (typeof opts.ensureIdentity === "function") opts.ensureIdentity();
      } catch (e) {}
    }
    var cssId = 'apair-css';
    if (!document.getElementById(cssId)) {
      var st = document.createElement('style'); st.id = cssId; st.textContent = WIDGET_CSS;
      document.head.appendChild(st);
    }
    el.innerHTML = [
      '<div class="apair">',
      '  <div class="apair-head">',
      '    <button class="apair-hbtn side-tgl" data-act="side" title="' + T.sideTip + '">👥</button>',
      '    <span class="apair-dot"></span>',
      '    <input class="apair-name" title="' + T.selfNameTip + '" />',
      '    <span class="apair-target" data-act="side"></span>',
      '    <span class="sp"></span>',
      '    <button class="apair-hbtn hact" data-act="refresh" title="' + T.refreshTip + '">🔄</button>',
      '    <button class="apair-hbtn hact" data-act="flt" title="' + T.showOfflineTip + '">' + T.online + '</button>',
      '    <button class="apair-hbtn" data-act="phone" title="' + T.phoneTip + '"' + (createPairPiWeb(opts) ? '' : ' style="display:none"') + '>📱</button>',
      '    <button class="apair-hbtn" data-act="export" title="' + T.exportTip + '">⬇</button>',
      '    <span class="apair-count"></span>',
      '  </div>',
      '  <div class="apair-side-mask"></div>',
      '  <div class="apair-body">',
      '    <div class="apair-side"></div>',
      '    <div class="apair-main">',
      '      <div class="apair-msgs"></div>',
      '      <div class="apair-prog"><span class="t"></span><div class="bar"><i style="width:0%"></i></div></div>',
      '      <div class="apair-comp">',
      '        <textarea placeholder="' + T.taPlaceholder + '"></textarea>',
      '        <div class="apair-comp-btns">',
      '          <button class="apair-btn" data-act="prefs" title="' + T.soundOnTip + '">🔊</button>',
      '          <button class="apair-btn" data-act="file" title="' + T.sendFileTip + '">📎</button>',
      '          <button class="apair-btn" data-act="notify-send" title="' + T.bellTip + '">🔔</button>',
      '          <button class="apair-btn primary" data-act="send">' + T.send + '</button>',
      '        </div>',
      '      </div>',
      '    </div>',
      '  </div>',
      '  <div class="apair-prefs" hidden>',
      '    <div class="apair-prefs-t">' + T.prefsTitle + '</div>',
      '    <label class="apair-pref-row"><span>' + T.prefSound + '</span><input type="checkbox" data-pref="sound"></label>',
      '    <label class="apair-pref-row"><span>' + T.prefNotify + '</span><input type="checkbox" data-pref="notify"><button class="apair-btn" data-act="test-notify" style="padding:4px 8px;font-size:11px">' + T.prefNotifyTest + '</button></label>',
      '    <label class="apair-pref-row"><span>' + T.prefTone + '</span><select data-pref="tone"><option value="chime">' + T.toneChime + '</option><option value="ping">' + T.tonePing + '</option><option value="knock">' + T.toneKnock + '</option></select><button class="apair-btn" data-act="preview" style="padding:4px 8px;font-size:11px">' + T.prefPreview + '</button></label>',
      '    <label class="apair-pref-row"><span>' + T.prefVolume + '</span><input type="range" min="0" max="100" step="5" data-pref="volume"></label>',
      '    <div class="apair-pref-hint" hidden></div>',
      '  </div>',
      '  <input type="file" multiple style="display:none" />',
      '</div>',
    ].join('');
    var root = el.querySelector('.apair');
    var tv = themeVars();
    for (var k in tv) root.style.setProperty(k, tv[k]);
    var dotEl = el.querySelector('.apair-dot');
    var nameInput = el.querySelector('.apair-name');
    var countEl = el.querySelector('.apair-count');
    var sideEl = el.querySelector('.apair-side');
    var targetEl = el.querySelector('.apair-target');
    if (targetEl) targetEl.addEventListener('click', function () { root.classList.add('side-open'); p.refreshDevices(); });
    var msgsEl = el.querySelector('.apair-msgs');
    var progEl = el.querySelector('.apair-prog');
    var progT = progEl.querySelector('.t');
    var progBar = progEl.querySelector('.bar i');
    var ta = el.querySelector('textarea');
    var fileInput = el.querySelector('input[type=file]');
    var target = 'all'; // send target: a device id or 'all'
    // Selected-target persistence (keyed by page instanceId so phone/desktop never leak into each
    // other): restored after refresh/remount, never falls back to all
    var TARGET_KEY = '__aiti_pair_target:' + (opts.base || '');
    function saveTargetSelection() {
      try { global.localStorage.setItem(TARGET_KEY, JSON.stringify({ pid: p.getSelfPageId(), target: target })); } catch (e) {}
    }
    function restoreTargetSelection() {
      try {
        var o = JSON.parse(global.localStorage.getItem(TARGET_KEY) || 'null');
        if (o && o.pid === p.getSelfPageId() && o.target) target = String(o.target);
      } catch (e) {}
    }
    var icon = { page: '🖥', agent: '💻', pair: '📲' };
    var esc = function (s) { var d = document.createElement('div'); d.textContent = s == null ? '' : String(s); return d.innerHTML; };

    function fmtSize(n) { return n >= 1048576 ? (n / 1048576).toFixed(1) + 'MB' : Math.max(1, Math.round(n / 1024)) + 'KB'; }
    function fmtTime(ts) {
      var d = new Date(typeof ts === 'number' ? ts : (Date.parse(ts) || Date.now()));
      return ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
    }
    /** Same-name disambiguation tail: page rows end with "/host" (id.slice(-4) was literally "host" for
     *  every page, so two browser windows named "Linux · Edge" both rendered "Linux · Edge ·host") — prefer
     *  the canonical instanceId tail, then the id base. */
    function idTail(d) {
      var base = (d && d.instanceId) ? String(d.instanceId) : String((d && d.id) || '').split('/')[0];
      return base.slice(-4);
    }
    function targetName(id, rows) {
      if (id === 'all') return T.allPages;
      if (id === 'agents') return T.allAgents;
      if (id === 'pairs') return T.allPairDevices;
      var all = rows || p.getDevices();
      var d = all.filter(function (x) { return x.id === id; })[0];
      // Row ids for pi-web pages are pageIds whose base may differ from the bridge instanceId; after an id
      // flip the old id no longer matches a row — fall back to the canonical instanceId so labels stay readable.
      if (!d) {
        var base = String(id || '').split('/')[0];
        d = base ? all.filter(function (x) { return x.kind === 'page' && x.instanceId && x.instanceId === base; })[0] : null;
      }
      if (!d) return String(id || '').slice(0, 12);
      // Same-name ambiguity: the placeholder also carries the id tail (consistent with the list rows)
      var same = all.filter(function (x) { return x.name === d.name; }).length;
      return d.name + (same > 1 ? ' ·' + idTail(d) : '');
    }

    // Offline display preference (online only by default; persisted in localStorage)
    var showOffline = false;
    try { showOffline = global.localStorage.getItem('__aiti_pair_showOffline') === '1'; } catch (e) {}
    function setShowOffline(v) {
      showOffline = !!v;
      try { global.localStorage.setItem('__aiti_pair_showOffline', showOffline ? '1' : '0'); } catch (e) {}
      renderDevices();
    }

    /** Current workbench session id (URL ?session=, maintained by AppShell on session switch) — used to tag "your own" agent */
    function currentSessionId() {
      try { return new URLSearchParams(global.location.search).get('session') || ''; } catch (e) { return ''; }
    }

    // Online-status debounce (15s grace): a momentary SSE drop makes the server briefly report
    // offline, and the 5s polling amplifies that flicker into a "QR empty state ↔ device list"
    // flip-flop. Track each device's last-seen-online time locally and keep rendering it as online
    // within the grace window (offline→online applies immediately, online→offline only after 15s).
    var ONLINE_GRACE_MS = 15000;
    var onlineSeenAt = {}; // id -> ts
    function withOnlineHysteresis(list) {
      var now = Date.now();
      list.forEach(function (d) { if (d.online !== false) onlineSeenAt[d.id] = now; });
      return list.map(function (d) {
        if (d.online === false && onlineSeenAt[d.id] && now - onlineSeenAt[d.id] < ONLINE_GRACE_MS) {
          var copy = {}; for (var k in d) copy[k] = d[k]; copy.online = true; return copy;
        }
        return d;
      });
    }

    /** Keyed row patcher for the two scrolling lists (devices / messages).
     *  A full `container.innerHTML = html` rebuild replaced every node: animations replayed (the message
     *  bubble `ap-in` fade made the whole chat flash on each new message), hover/selection/scroll were
     *  reset by any single row change, and an idle refresh that produced a 1-character diff looked like a
     *  flicker. Here each row is keyed: a row whose html is unchanged keeps its DOM node; only changed rows
     *  are replaced and reordering/insertion is minimal (no-op when the order already matches).
     *  `cls` is applied through the class attribute instead of the row html, so state that only changes a
     *  class (selection / offline / self) never replaces the node — critical for clickability: a rebuild
     *  between pointerdown and pointerup swallows the click. */
    function patchKeyed(container, items) {
      var cache = container.__rowCache || (container.__rowCache = new Map());
      var keep = {};
      var prevEl = null;
      items.forEach(function (it) {
        keep[it.key] = 1;
        var entry = cache.get(it.key);
        if (!entry || entry.html !== it.html) {
          var wrap = document.createElement('div');
          wrap.innerHTML = it.html;
          var nextEl = wrap.firstElementChild;
          if (entry && entry.el && entry.el.parentNode === container) container.replaceChild(nextEl, entry.el);
          entry = { html: it.html, el: nextEl, cls: null };
          cache.set(it.key, entry);
        }
        // Class-only updates (selection / online / self) never rebuild the row
        if (it.cls != null && entry.cls !== it.cls) {
          entry.el.className = it.cls;
          entry.cls = it.cls;
        }
        var want = prevEl ? prevEl.nextSibling : container.firstChild;
        if (entry.el !== want) container.insertBefore(entry.el, want); // insertBefore(el, null) = append
        prevEl = entry.el;
      });
      var stale = [];
      cache.forEach(function (entry, key) { if (!keep[key]) stale.push(key); });
      stale.forEach(function (key) {
        var entry = cache.get(key);
        if (entry && entry.el.parentNode === container) { try { container.removeChild(entry.el); } catch (e) {} }
        cache.delete(key);
      });
      // Defensive: drop foreign nodes (legacy innerHTML writes / direct appends) so cache and DOM cannot diverge
      var owned = new Set();
      cache.forEach(function (entry) { owned.add(entry.el); });
      Array.prototype.slice.call(container.children).forEach(function (c) {
        if (!owned.has(c)) { try { container.removeChild(c); } catch (e) {} }
      });
    }

    /** Device row / detail card icon: kind first (agent 🤖 / pair 📱); page by form factor (mobile/tablet → 📱, desktop → 🖥) */
    function pageIcon(d) {
      if (d.kind === 'agent') return '💻';
      if (d.kind === 'pair') return '📲';
      var dt = d.device && d.device.deviceType;
      return (dt === 'mobile' || dt === 'tablet') ? '📱' : '🖥';
    }

    function renderDevices() {
      // Dead-target self-heal: the device target points at is no longer in the unified view (id
      // drift / offline cleanup) → fall back to broadcast; otherwise sends silently fail against a
      // dead id (the placeholder would show a dead target too).
      // Self-heal triggers only when the device list is "loaded and definitely does not contain
      // target" — an empty list (not loaded / fetch failed) never touches target, otherwise every
      // refresh would first jump to "all devices" and then restore (selection flicker).
      var __devs = p.getDevices();
      // Group pseudo-targets (all/agents/pairs) are not device rows — the dead-target self-heal below must
      // never reset them, otherwise picking "All agents"/"All devices" silently bounces back to "all".
      var GROUP_TARGETS = { all: 1, agents: 1, pairs: 1 };
      if (target !== 'all' && !GROUP_TARGETS[target] && __devs.length && !__devs.some(function (d) { return d.id === target; })) {
        target = 'all';
        saveTargetSelection();
      }
      // list everything (self included, marked); no self-exclusion
      var all = withOnlineHysteresis(p.getDevices());
      var online = all.filter(function (d) { return d.online !== false; });
      var countText = online.length + ' / ' + all.length + T.onlineCount;
      if (countEl.textContent !== countText) countEl.textContent = countText; // skip DOM writes when unchanged (silent refresh)
      // Header filter-button state sync (the desktop header merges device-row controls: online/all
      // toggle text and highlight; no write when unchanged)
      var headFltBtn = el.querySelector('.apair-head [data-act=flt]');
      if (headFltBtn) {
        var fltTxt = showOffline ? T.allWord : T.online;
        if (headFltBtn.textContent !== fltTxt) headFltBtn.textContent = fltTxt;
        if (headFltBtn.classList.contains('on') !== showOffline) headFltBtn.classList[showOffline ? 'add' : 'remove']('on');
        var fltTip = showOffline ? T.hideOfflineTip : T.showOfflineTip;
        if (headFltBtn.title !== fltTip) headFltBtn.title = fltTip;
      }
      var mySession = currentSessionId();
      var myIid = p.getInstanceId();
      var selfPageId = p.getSelfPageId();
      /** This page: same pageId, or the canonical bridge instanceId (the row id may be a host pageId whose
       *  base differs from the instanceId). */
      function isSelfPage(d) {
        return d.kind === 'page' && (d.id === selfPageId || (d.instanceId && d.instanceId === myIid));
      }
      /** This workbench session's agent (id/name carries the URL session) — only used as a FALLBACK:
       *  when the page row itself is listed, marking the agent too produced two rows labelled "self". */
      function isSelfAgent(d) {
        return !!(mySession && d.kind === 'agent' && (String(d.id).indexOf(mySession) !== -1 || String(d.name).indexOf(mySession) !== -1));
      }
      var hasSelfPageRow = all.some(isSelfPage);
      function isSelfRow(d) { return isSelfPage(d) || (!hasSelfPageRow && isSelfAgent(d)); }
      // Online only by default; "show offline" lists everything. A selected target stays visible even when
      // offline/filtered (the send-target context must not be lost)
      var list = showOffline ? all : all.filter(function (d) { return d.online !== false || d.id === target; });
      // This device is pinned to the top of the device block: with the old pure name sort it landed at the
      // bottom ("Windows · Edge" after "Linux · Chrome") and scrolled out of the narrow dock. Everything
      // else keeps the stable name/ID order (online state only colors the dot, never reorders rows).
      list.sort(function (a, b) {
        var sa = isSelfRow(a) ? 1 : 0, sb = isSelfRow(b) ? 1 : 0;
        if (sa !== sb) return sb - sa;
        return String(a.name).localeCompare(String(b.name)) || String(a.id).localeCompare(String(b.id));
      });
      var rows = [{ key: 'hd', html: '<div class="apair-sidehd"><span class="t">' + T.devicesWord + '</span>'
        + '<button class="apair-flt" data-act="refresh" title="' + T.refreshTip + '">🔄</button>'
        + '<button class="apair-flt' + (showOffline ? ' on' : '') + '" data-act="flt" title="' + (showOffline ? T.hideOfflineTip : T.showOfflineTip) + '">' + (showOffline ? T.allWord : T.online) + '</button></div>' }];
      var groups = [
        { id: 'all', ic: '📄', nm: T.allPages, tip: T.broadcastPage },
        { id: 'agents', ic: '🤖', nm: T.allAgents, tip: T.broadcastAgent },
        { id: 'pairs', ic: '📱', nm: T.allPairDevices, tip: T.broadcastPair },
      ];
      groups.forEach(function (g) {
        rows.push({ key: 'g:' + g.id, cls: 'apair-dev' + (target === g.id ? ' sel' : ''), html: '<div class="apair-dev" data-id="' + g.id + '" title="' + g.tip + '">'
          + '<span class="ic">' + g.ic + '</span><span class="nm">' + g.nm + '</span></div>' });
      });
      if (!list.length) {
        rows.push({ key: 'empty', html: '<div style="font-size:11px;color:var(--ap-dim);padding:8px 4px;text-align:center;line-height:1.6">' + T.noDevices + '</div>' });
      } else {
        // Same-name disambiguation: devices sharing the default name (tabs / sources / CLI sessions) get an
        // id tail, otherwise the list looks like duplicates (when names match, the cwd subtitle is hidden on
        // narrow screens anyway).
        // The self row is excluded from the count: it already carries the "self" badge, and an id tail on your
        // own row ("Windows · Edge ·8f3a") only looked like a duplicate device.
        var nameCount = {};
        list.forEach(function (d) { if (!isSelfRow(d)) nameCount[d.name] = (nameCount[d.name] || 0) + 1; });
        list.forEach(function (d) {
          var on = d.online !== false;
          var isSelf = isSelfRow(d);
          // Self row: device label + kind are noise for the operator ("Edge · Windows · 1536x864 · page" says
          // nothing about yourself) — keep the editable device name and the "self" badge only.
          var info = isSelf ? '' : (d.deviceLabel || d.cwd || '');
          var dup = !isSelf && nameCount[d.name] > 1;
          var nm = d.name + (dup ? ' <span style="color:var(--ap-dim);font-weight:400">·' + esc(idTail(d)) + '</span>' : '');
          rows.push({ key: 'd:' + d.id, cls: 'apair-dev' + (d.id === target ? ' sel' : '') + (!on ? ' off' : ''), html: '<div class="apair-dev" data-id="' + esc(d.id) + '" title="' + esc(d.name) + (info ? ' · ' + info : '') + (on ? '' : T.offlineRow) + '">'
            + '<span class="ic">' + pageIcon(d) + '</span>'
            + '<span class="nmc"><span class="nm">' + nm + '</span>'
            + (info ? '<span class="nm-info">' + esc(info.slice(0, 40)) + '</span>' : '')
            + '</span>'
            + '<button class="apair-devinfo" data-info="' + esc(d.id) + '" title="' + T.detailTitle + '"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="10"/><path d="M12 16v-4"/><path d="M12 8h.01"/></svg></button>'
            + '<span class="dot' + (!on ? ' off' : '') + '"></span>'
            // The self row occupies the kind slot: "page" tells the operator nothing about their own device
            + '<span class="kd' + (isSelf ? ' self' : '') + '">' + esc(isSelf ? pick('自己', 'self') : deviceKindLabel(d)) + '</span></div>' });
        });
      }
      // Empty-state grace: if a device list is on screen, a momentary all-empty (bridge restart / fed
      // relay flap etc.) keeps the last list instead of switching to the empty state
      if (!list.length) {
        if (sideEl.querySelector('.apair-dev[data-id]') && Date.now() - (sideEl.__lastNonEmptyAt || 0) < 30000) return;
      } else {
        sideEl.__lastNonEmptyAt = Date.now();
      }
      patchKeyed(sideEl, rows); // keyed patch: unchanged rows keep their nodes (zero DOM work on an idle refresh, selection/scroll never reset)
      var ph = T.msgTo + targetName(target, all) + '…';
      if (ta.placeholder !== ph) ta.placeholder = ph;
      // Small screens show the current send target at the top (tap opens the device-list drawer; hidden on desktop)
      var off = '';
      if (target !== 'all') {
        var td = all.filter(function (x) { return x.id === target; })[0]; // row after hysteresis (no flapping on weak networks)
        if (td && td.online === false) off = T.offlineSuffix;
      }
      var tt = targetName(target, all) + off;
      if (targetEl && targetEl.textContent !== tt) targetEl.textContent = tt;
    }
    sideEl.addEventListener('click', function (e) {
      var rfr = e.target.closest && e.target.closest('[data-act=refresh]');
      if (rfr) { p.refreshDevices(); return; }
      var flt = e.target.closest && e.target.closest('[data-act=flt]');
      if (flt) { setShowOffline(!showOffline); return; }
      var infoBtn = e.target.closest && e.target.closest('.apair-devinfo[data-info]');
      if (infoBtn) { toggleDeviceDetail(infoBtn.getAttribute('data-info')); return; } // detail button: never changes the send target
      var row = e.target.closest && e.target.closest('.apair-dev');
      if (!row) return;
      // The QR placeholder row is not a send target — a mis-click would silently set target=__qr__ and
      // every message from then on would be lost
      if (row.getAttribute('data-id') === '__qr__') return;
      target = row.getAttribute('data-id');
      saveTargetSelection();
      renderDevices();
      // Small-screen drawer: picking a device collapses it (mobileMq uses the same threshold as the CSS block; no-op on desktop)
      if (mobileMq && mobileMq.matches) root.classList.remove('side-open');
    });

    function renderMsgs() {
      var hist = p.getHistory();
      // B7: autoscroll only when user is near the bottom (<=40px) — reading history is not yanked down
      var nearBottom = msgsEl.scrollHeight - msgsEl.scrollTop - msgsEl.clientHeight < 40;
      if (!hist.length) {
        patchKeyed(msgsEl, [{ key: 'empty', html: '<div class="apair-empty"><div class="big">💬</div><div>' + T.emptyState + '</div></div>' }]);
        return;
      }
      // Keyed rows (`m:<id>`): an arriving message appends one bubble instead of rewriting the list, so the
      // existing bubbles never replay the ap-in animation (that replay was the panel's refresh flicker)
      patchKeyed(msgsEl, hist.map(function (m, i) {
        var mine = !!m.mine;
        var time = fmtTime(m.ts);
        var inner;
        if (m.type === 'file' && m.file) {
          inner = '<div class="apair-file"><span class="fic">📄</span><div class="fm"><div class="fn">' + esc(m.file.name) + '</div><div class="fs">' + fmtSize(m.file.size) + ' · ' + esc(targetName(m.to)) + '</div></div>'
            + '<span class="fb" data-fid="' + esc(m.file.fileId) + '" data-fn="' + esc(m.file.name) + '">' + T.save + '</span>' + '</div>';
        } else {
          inner = '<div class="apair-bub">' + esc(m.text || '') + '</div>';
        }
        // targetName(m.to) is deliberate: `all` only exists inside renderDevices/targetName, and a bare
        // reference here threw ReferenceError for every RECEIVED message (the sender's own echo took the
        // `mine` short-circuit, so the bug only showed on the receiving side). emit() swallows listener
        // errors, so the failure was silent: uplink worked, the peer's chat pane stayed empty.
        var who = mine ? '' : '<div class="apair-who">' + esc((m.from && m.from.name) || '?') + ' → ' + esc(targetName(m.to)) + '</div>';
        return { key: m.id ? 'm:' + m.id : 'i:' + i, html: '<div class="apair-msg' + (mine ? ' mine' : '') + '">' + who + inner + '<div class="apair-meta">' + time + '</div></div>' };
      }));
      if (nearBottom) msgsEl.scrollTop = msgsEl.scrollHeight;
    }
    msgsEl.addEventListener('click', function (e) {
      var fb = e.target.closest && e.target.closest('.fb');
      if (!fb) return;
      var a = document.createElement('a');
      a.href = p.fileUrl(fb.getAttribute('data-fid'));
      a.download = fb.getAttribute('data-fn') || '';
      document.body.appendChild(a); a.click(); a.remove();
    });

    function toast_(text) {
      progEl.classList.add('show');
      progT.textContent = text;
      progBar.style.width = '0%';
      clearTimeout(toast_._t);
      toast_._t = setTimeout(function () { progEl.classList.remove('show'); }, 4000);
    }

    /** ℹ Device detail overlay: all fields of the unified device view in grouped sections
     *  (connection / system & browser / hardware / page / agent / identity; copyable IDs,
     *  one-tap open-session) */
    function toggleDeviceDetail(id) {
      var existing = document.getElementById('apair-dev-detail');
      if (existing) { existing.remove(); return; }
      var d = p.getDevices().filter(function (x) { return String(x.id) === String(id); })[0];
      if (!d) { toast_(T.notInList); return; }
      var rows = [];
      var grp = function (t) { rows.push('<div class="apair-dgrp">' + esc(t) + '</div>'); };
      var kv = function (k, v, badge) {
        if (v === null || v === undefined || v === '') return;
        rows.push('<div class="apair-drow"><span class="k">' + esc(k) + '</span><span class="v">' + esc(String(v)) + (badge ? '<span class="apair-dbadge">' + esc(badge) + '</span>' : '') + '</span></div>');
      };
      var kindCn = pick({ page: '注入页面', agent: 'Agent 会话', pair: '配对设备' }, { page: 'Injected page', agent: 'Agent session', pair: 'Paired device' });
      var kindText = d.kind === 'page' && d.surface === 'desktop' ? pick('客户端', 'Desktop client') : (kindCn[d.kind] || d.kind);
      var on = d.online !== false;
      var ipPrivate = /^(127\.|10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1|fc|fd)/;
      grp(T.conn);
      rows.push('<div class="apair-drow"><span class="k">' + T.status + '</span><span class="v"><span style="color:' + (on ? '#10b981' : '#94a3b8') + '">●</span> ' + (on ? T.onlineS : (T.offlineS + (d.offlineAt ? T.sinceAgoP + fmtFull(d.offlineAt) + T.sinceAgoS : ''))) + '</span></div>');
      if (d.lastSeen) kv(T.lastActive, fmtFull(d.lastSeen));
      if (d.ip) kv(T.ip, d.ip, ipPrivate.test(d.ip) ? T.lan : T.wan);
      if (d.regAt) kv(T.firstSeen, fmtFull(d.regAt));
      if (d.pending != null) kv(T.queuedLabel, d.pending + T.queued);
      var dev = d.device && typeof d.device === 'object' ? d.device : null;
      if (dev && ((dev.browser && dev.browser !== '?') || (dev.os && dev.os !== '?'))) {
        grp(T.sysBrowser);
        kv(T.browser, dev.browser && dev.browser !== '?' ? dev.browser + (dev.version ? ' ' + dev.version : '') : null);
        kv(T.os, dev.os && dev.os !== '?' ? dev.os + (dev.osVer ? ' ' + dev.osVer : '') : null);
        kv(T.deviceType, dev.deviceType || null);
        if (dev.webdriver) kv(T.automation, T.webdriver);
      }
      if (dev && (dev.screen || dev.cores || dev.mem != null)) {
        grp(T.hw);
        if (dev.screen) kv(T.screen, String(dev.screen) + (dev.dpr ? ' @' + dev.dpr + 'x' : ''));
        if (dev.viewport) kv(T.viewport, String(dev.viewport));
        if (dev.cores || dev.mem) kv(T.cpu, (dev.cores ? dev.cores + T.cores : '') + (dev.cores && dev.mem ? ' / ' : '') + (dev.mem ? dev.mem + 'GB' : ''));
        if (dev.touch) kv(T.touch, String(dev.touch));
        kv(T.langTz, dev.lang && dev.tz ? dev.lang + ' · ' + dev.tz : (dev.lang || dev.tz || null));
      }
      if (dev && dev.host && (dev.host.hostname || dev.host.platform || dev.host.arch)) {
        grp(T.desktopGroup);
        kv(T.hostname, dev.host.hostname || null);
        kv(T.platform, [dev.host.platform, dev.host.arch, dev.host.osVersion].filter(Boolean).join(' · ') || null);
        if (dev.host.shell) kv(T.desktopShell, dev.host.shell + (dev.host.shellVersion ? ' ' + dev.host.shellVersion : ''));
      }
      kv('UA', d.ua || null);
      if (d.url || d.title) {
        grp(T.pageSec);
        kv('URL', d.url || null);
        kv(T.title, d.title || null);
      }
      if (d.cwd || d.source || d.transportKind || d.sessionId) {
        grp(T.agentSec);
        kv(T.session, d.sessionId ? String(d.sessionId).slice(0, 18) + (String(d.sessionId).length > 18 ? '…' : '') : null);
        kv(T.cwd, d.cwd || null);
        kv(T.src, d.source || null);
        kv(T.transport, d.transportKind || null);
      }
      grp(T.ident);
      rows.push('<div class="apair-drow"><span class="k">' + T.deviceId + '</span><span class="v"><span style="word-break:break-all">' + esc(String(d.id)) + '</span> <button class="apair-flt" data-act="id-copy" style="border-color:var(--ap-line)">' + T.copyRow + '</button></span></div>');
      // No skin/backdrop: the card is the overlay itself (fixed top-right default, drag freely by
      // the header) — never blocks interaction with the page underneath
      var cardW = Math.min(460, Math.round(global.innerWidth * 0.92));
      var panel = document.createElement('div');
      panel.id = 'apair-dev-detail';
      panel.setAttribute('data-ext-float', '1');
      panel.setAttribute('data-ext-float-key', 'aiti-pair:detail');
      panel.setAttribute('data-ext-float-w', String(cardW));
      panel.setAttribute('data-ext-float-h', String(Math.min(Math.round(global.innerHeight * 0.7), 560)));
      var cardH = Math.min(Math.round(global.innerHeight * 0.86), Math.round(global.innerHeight - 96));
    panel.style.cssText = 'position:fixed;left:' + Math.max(12, global.innerWidth - cardW - 28) + 'px;top:84px;background:var(--ap-panel,#fff);color:var(--ap-fg,#111);border:1px solid var(--ap-line);border-radius:12px;padding:14px 16px;width:' + cardW + 'px;height:' + cardH + 'px;display:flex;flex-direction:column;gap:6px;box-shadow:0 12px 40px rgba(0,0,0,.28);overflow:hidden'
      panel.innerHTML = '<div style="display:flex;align-items:center;gap:8px;cursor:grab;user-select:none"><span style="font-size:16px">' + pageIcon(d) + '</span>'
        + '<span style="font-size:13px;font-weight:600;flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">' + esc(d.name) + '</span>'
        + '<span style="font-size:10px;color:var(--ap-dim);flex-shrink:0">' + esc(kindText) + (d.fed ? T.federated : '') + '</span>'
        + '<span style="width:8px;height:8px;border-radius:50%;background:' + (on ? '#10b981' : '#cbd5e1') + ';flex-shrink:0"></span>'
        + '<button class="apair-btn" data-act="detail-close" style="padding:2px 9px;font-size:12px">✕</button></div>'
        + '<div class="apair-dl">' + rows.join('') + '</div>'
        + '<div style="display:flex;gap:8px;margin-top:4px"><button class="apair-btn primary" data-act="detail-send" style="flex:1">💬 ' + T.dm + '</button>'
        + '<button class="apair-btn" data-act="detail-identify" style="flex:1">🔔 ' + T.identify + '</button></div>';
      document.body.appendChild(panel);
      panel.addEventListener('click', function (e) {
        var act = e.target.getAttribute && e.target.getAttribute('data-act');
        if (act === 'detail-close') panel.remove();
        if (act === 'detail-send') {
          target = String(d.id);
          saveTargetSelection();
          renderDevices();
          panel.remove();
          if (mobileMq && mobileMq.matches) root.classList.remove('side-open');
          toast_(T.selected + d.name + (on ? '' : T.offlineQueued));
        }
        if (act === 'detail-identify') {
          var dev = d.device || {};
          // each field appears exactly once: browser (+version) · OS (+version) · screen · form factor · full page ID
          var parts = [];
          if (dev.browser) parts.push(dev.browser + (dev.version ? ' ' + dev.version : ''));
          if (dev.os) parts.push(dev.os + (dev.osVer ? ' ' + dev.osVer : ''));
          if (dev.host && dev.host.hostname) parts.push(dev.host.hostname);
          if (dev.screen) parts.push(String(dev.screen));
          if (dev.deviceType && dev.deviceType !== 'desktop') parts.push(String(dev.deviceType));
          parts.push('ID: ' + String(d.id || ''));
          var summary = parts.join('  ·  ');
          // identify = a user_notify command request (aiti-user-notify channel, card auto-closes after
          // 50s), content = the device's own info; only page devices (injected pages / AI windows) are
          // covered by this channel — if the target is not covered (e.g. a pair phone), show a hint instead
          if (d.kind !== 'page') { toast_(T.notNotify); }
          else {
            p.callUserNotify(d.id, T.identifyFound, (d.name || '') + '  ' + summary, 50000)
              .then(function () { panel.remove(); toast_(T.identifySent + d.name); })
              .catch(function (e) { toast_(T.identifyFail + ((e && e.message) || e)); });
          }
        }
        if (act === 'id-copy') {
          var txt = String(d.id);
          try { navigator.clipboard.writeText(txt).then(function () { toast_(T.idCopied); }, function () { toast_(txt); }); } catch (err) { toast_(txt); }
        }
      });
    }

    function fmtFull(ts) {
      var n = typeof ts === 'number' ? ts : (Date.parse(ts) || Date.now());
      var d = new Date(n);
      var sameDay = new Date().toDateString() === d.toDateString();
      var hm = ('0' + d.getHours()).slice(-2) + ':' + ('0' + d.getMinutes()).slice(-2);
      return sameDay ? T.today + hm : (d.getMonth() + 1 + (isZh() ? '月' : '/')) + d.getDate() + T.dateDay + ' ' + hm;
    }

    /** 📱 Phone entry: QR + URL + copy (the QR payload is the workbench deep link; larger QR on big screens) */
    /** phone entry (B8): prefers the opts.openOnPhone hook (service-tunnels Open-on-Phone QR with params);
     *  fallback = link + copy panel (no QR image — no vendored QR generation anymore). */
    function toggleQrPanel() {
      var url = p.pairPageUrl();
      if (typeof opts.openOnPhone === 'function') {
        try {
          var r = opts.openOnPhone(url);
          if (r && typeof r.catch === 'function') r.catch(function () { fallbackPhonePanel(url); });
          return;
        } catch (e) { /* hook error -> fallback */ }
      }
      fallbackPhonePanel(url);
    }
    function fallbackPhonePanel(url) {
      var existing = document.getElementById('apair-qr-panel');
      if (existing) { existing.remove(); return; }
      var big = global.matchMedia && global.matchMedia('(min-width:1024px)').matches;
      var panel = document.createElement('div');
      panel.id = 'apair-qr-panel';
      panel.style.cssText = 'position:fixed;inset:0;z-index:2147483000;background:rgba(0,0,0,.45);display:flex;align-items:center;justify-content:center;flex-direction:column;gap:12px;padding:16px';
      panel.innerHTML = '<div style="background:var(--ap-panel,#fff);border-radius:12px;padding:18px;display:flex;flex-direction:column;align-items:center;gap:10px;max-width:92vw">'
        + '<div style="font-size:13px;font-weight:600;color:var(--ap-fg,#111)">' + T.qrFallbackTitle + '</div>'
        + '<div style="font-size:11px;color:var(--ap-muted,#666);word-break:break-all;text-align:center;max-width:' + (big ? '420px' : '260px') + '">' + esc(url) + '</div>'
        + '<div style="font-size:10px;color:var(--ap-dim)">' + T.qrFallbackHint + '</div>'
        + '<button class="apair-btn primary" data-act="qr-copy">' + T.copyLink + '</button>'
        + '<button class="apair-btn" data-act="qr-close">' + T.close + '</button>'
        + '</div>';
      document.body.appendChild(panel);
      panel.addEventListener('click', function (e) {
        if (e.target === panel) { panel.remove(); return; }
        var act = e.target.getAttribute && e.target.getAttribute('data-act');
        if (act === 'qr-close') panel.remove();
        if (act === 'qr-copy') {
          try { navigator.clipboard.writeText(url).then(function () { toast_(T.copied); }, function () { toast_(T.copyFail); }); } catch (err) { toast_(url); }
        }
      });
    }

    function exportMd() {
      var hist = p.getHistory();
      if (!hist.length) { toast_(T.exportNone); return; }
      var lines = [T.chatExport, '', T.exportTime + new Date().toLocaleString(), T.exportSelf + (p.getName() || '?'), ''];
      hist.forEach(function (m) {
        var time = new Date(m.ts || Date.now()).toLocaleString();
        var who = m.mine ? T.me : ((m.from && m.from.name) || '?');
        var to = targetName(m.to);
        if (m.type === 'file' && m.file) lines.push('- **[' + time + '] ' + who + ' → ' + to + '** · 📄 ' + m.file.name + '（' + fmtSize(m.file.size) + '）');
        else lines.push('- **[' + time + '] ' + who + ' → ' + to + '**：' + String(m.text || '').replace(/\n/g, '\n  '));
      });
      var blob = new Blob([lines.join('\n')], { type: 'text/markdown;charset=utf-8' });
      var a = document.createElement('a');
      a.href = URL.createObjectURL(blob);
      a.download = 'pair-chat-' + new Date().toISOString().slice(0, 10) + '.md';
      document.body.appendChild(a); a.click(); a.remove();
      setTimeout(function () { try { URL.revokeObjectURL(a.href); } catch (e) {} }, 3000);
      toast_(T.exportDone + hist.length + T.mdItems);
    }

    function doSend() {
      var text = ta.value.trim();
      if (!text) return;
      ta.value = '';
      // Defensive: a QR placeholder id leaking into target falls back to broadcast (the click path already excludes it)
      var to = target === '__qr__' ? 'all' : target;
      p.sendText(to, text).then(function (r) {
        if (!r) { progEl.classList.add('show'); progT.textContent = T.sendFailNet; progBar.style.width = '0%'; return; }
        if (r.candidates && r.candidates.length) { // B1: ambiguous target -> ask to pick (message rejected)
          progEl.classList.add('show');
          progT.textContent = T.multiMatch + r.candidates.map(function (c) { return c.name || c.id; }).join('、');
          progBar.style.width = '0%';
        } else if (!r.ok) { // B1: failures must be visible (previously silent — input cleared with zero feedback)
          progEl.classList.add('show');
          progT.textContent = T.sendFail + (r.error || T.unreachable) + T.offlineHint;
          progBar.style.width = '0%';
        }
      }).catch(function (e) { progEl.classList.add('show'); progT.textContent = '⚠ ' + (e.message || e); });
    }
    /** 🔔 popup send: text goes through the regular message flow (interaction channel, visible
     *  bubble) + page devices additionally get a user_notify popup card */
    function doNotifySend() {
      var text = ta.value.trim();
      if (!text) { toast_(T.bellPrompt); return; }
      var to = target === '__qr__' ? 'all' : target;
      // 🔔: sendText({notify:true}) → bridge-side interaction notify card (popup on the receiving
      // page) + pair_* dispatch into both sides' chat streams
      p.sendText(to, text, { notify: true }).then(function () {
        ta.value = '';
        renderMsgs();
        toast_(T.bellSent + targetName(to));
      }).catch(function (e) { toast_('⚠ ' + ((e && e.message) || e)); });
    }
    el.querySelector('[data-act=send]').addEventListener('click', doSend);
    el.querySelector('[data-act=notify-send]').addEventListener('click', doNotifySend);
    el.querySelector('[data-act=phone]').addEventListener('click', toggleQrPanel);
    el.querySelector('[data-act=export]').addEventListener('click', exportMd);
    // Header device-row merged controls (desktop): refresh / online-all toggle (hidden on small
    // screens; the same-named controls in the drawer take over)
    var headRefresh = el.querySelector('.apair-head [data-act=refresh]');
    if (headRefresh) headRefresh.addEventListener('click', function () { p.refreshDevices(); });
    var headFlt = el.querySelector('.apair-head [data-act=flt]');
    if (headFlt) headFlt.addEventListener('click', function () { setShowOffline(!showOffline); });
    el.querySelector('[data-act=side]').addEventListener('click', function () { root.classList.toggle('side-open'); p.refreshDevices(); });
    // Small-screen drawer: tapping the backdrop (blank area) collapses it — no need to pick a device just to go back
    var sideMask = el.querySelector('.apair-side-mask');
    if (sideMask) sideMask.addEventListener('click', function () { root.classList.remove('side-open'); });
    // Small-screen drawer: picking a device collapses it (matchMedia threshold matches the CSS block)
    var mobileMq = global.matchMedia ? global.matchMedia('(max-width:640px)') : null;
    ta.addEventListener('keydown', function (e) {
      if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doSend(); }
    });
    el.querySelector('[data-act=file]').addEventListener('click', function () { fileInput.click(); });
    fileInput.addEventListener('change', function () {
      var files = [].slice.call(fileInput.files || []);
      fileInput.value = '';
      (function sendNext() {
        var f = files.shift();
        if (!f) { setTimeout(function () { progEl.classList.remove('show'); }, 600); return; }
        progEl.classList.add('show');
        progT.textContent = '⬆ ' + f.name;
        progBar.style.width = '0%';
        p.sendFile(target === '__qr__' ? 'all' : target, f, function (done, total) {
          progBar.style.width = Math.round((done / total) * 100) + '%';
        }).then(function () { progBar.style.width = '100%'; renderMsgs(); sendNext(); })
          .catch(function (e) { progT.textContent = '⚠ ' + f.name + '：' + (e.message || e); });
      })();
    });

    // ---- Notification settings: shared with the carrier-level alert center ----
    var alerts = getAlertCenter(String(opts.base || ''), { onActivate: function () { if (typeof opts.onActivate === 'function') opts.onActivate(); } });
    alerts.start();
    var prefsEl = el.querySelector('.apair-prefs');
    var prefsBtn = el.querySelector('[data-act=prefs]');
    var prefsHint = prefsEl.querySelector('.apair-pref-hint');
    var prefSound = prefsEl.querySelector('[data-pref=sound]');
    var prefNotify = prefsEl.querySelector('[data-pref=notify]');
    var prefTone = prefsEl.querySelector('[data-pref=tone]');
    var prefVolume = prefsEl.querySelector('[data-pref=volume]');
    function savePrefs(patch) { alerts.setPrefs(patch); syncPrefsUi(); }
    function syncPrefsUi() {
      var prefs = alerts.getPrefs();
      prefsBtn.textContent = prefs.sound ? '🔊' : '🔇';
      prefsBtn.title = prefs.sound ? T.soundOnTip : T.soundOffTip;
      prefSound.checked = prefs.sound;
      prefNotify.checked = prefs.notify;
      prefTone.value = prefs.tone;
      prefVolume.value = String(Math.round(prefs.volume * 100));
    }
    function setNotify(on) {
      prefsHint.hidden = true;
      alerts.requestNotify(on).then(function (prefs) {
        syncPrefsUi();
        if (on && !prefs.notify) { prefsHint.textContent = global.Notification ? T.notifyDenied : T.notifyUnsupported; prefsHint.hidden = false; }
      });
    }
    prefsBtn.addEventListener('click', function (e) {
      e.stopPropagation();
      prefsEl.hidden = !prefsEl.hidden;
      if (!prefsEl.hidden) syncPrefsUi();
    });
    document.addEventListener('click', function (e) {
      if (prefsEl.hidden || prefsEl.contains(e.target) || e.target === prefsBtn) return;
      prefsEl.hidden = true;
    });
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape') prefsEl.hidden = true; });
    prefSound.addEventListener('change', function () { savePrefs({ sound: this.checked }); if (this.checked) pairAudio.play(alerts.getPrefs().tone, alerts.getPrefs().volume); });
    prefNotify.addEventListener('change', function () { setNotify(this.checked); });
    prefTone.addEventListener('change', function () { savePrefs({ tone: this.value }); pairAudio.play(alerts.getPrefs().tone, alerts.getPrefs().volume); });
    prefVolume.addEventListener('change', function () { savePrefs({ volume: Number(this.value) / 100 }); pairAudio.play(alerts.getPrefs().tone, alerts.getPrefs().volume); });
    prefsEl.querySelector('[data-act=preview]').addEventListener('click', function () { pairAudio.play(alerts.getPrefs().tone, alerts.getPrefs().volume); });
    prefsEl.querySelector('[data-act=test-notify]').addEventListener('click', function () {
      var r = alerts.test();
      if (!r.ok) { prefsHint.textContent = r.error === 'permission' ? T.notifyDenied : T.notifyUnsupported; prefsHint.hidden = false; }
    });
    alerts.subscribe(function (ev) { if (ev === 'prefs') syncPrefsUi(); });
    syncPrefsUi();

    nameInput.addEventListener('keydown', function (e) {
      if (e.key === 'Enter') {
        p.setName(nameInput.value.trim()).then(function (r) {
          progEl.classList.add('show');
          progT.textContent = r && r.ok ? T.nameSaved : '⚠ ' + ((r && r.error) || T.renameFailShort);
          progBar.style.width = '0%';
          setTimeout(function () { progEl.classList.remove('show'); }, 1200);
          if (r && r.ok) { nameInput.value = r.name || nameInput.value.trim(); renderDevices(); }
        }).catch(function (e) { progEl.classList.add('show'); progT.textContent = '⚠ ' + (e.message || e); progBar.style.width = '0%'; });
      }
    });

    p.on('devices', renderDevices);
    p.on('devices', ensureIdentity); // no identity yet → ask the carrier to connect (see ensureIdentity)
    p.on('history', renderMsgs);
    p.on('status', function (s) {
      var cls = 'apair-dot' + (s.state === 'connected' ? '' : (s.state === 'reconnecting' ? ' mid' : ' off'));
      var tip = s.state === 'connected' ? T.connected : (s.state === 'off' ? T.bridgeOff : T.reconnecting);
      if (dotEl.className !== cls) dotEl.className = cls; // no DOM write when unchanged (silent refresh)
      if (dotEl.title !== tip) dotEl.title = tip;
    });

    if (opts.name) nameInput.value = opts.name;
    p.on('devices', function () { if (!nameInput.value) nameInput.value = p.getName() || ''; });
    renderDevices();
    renderMsgs(); // initial empty state (the history event only fires on the first message)
    localeRerender = function () { if (!root.isConnected) return; renderDevices(); renderMsgs(); };
    if (!localeHookInstalled && global.addEventListener) {
      localeHookInstalled = true;
      global.addEventListener('pi-web:locale-changed', function () { if (localeRerender) localeRerender(); });
    }
    p.start().then(function () {
      restoreTargetSelection(); // restore the last selection once the page identity is ready; the subsequent devices event re-renders with it
      renderDevices();
      ensureIdentity();
    });
    return p;
  }

  global.AitiPair = { create: createPair, mount: mountWidget, getAlertCenter: getAlertCenter, __test: { normalizePairPrefs: normalizePairPrefs, defaultPairPrefs: defaultPairPrefs, shouldAlertFor: shouldAlertFor, seenRecently: seenRecently } };
})(window);
