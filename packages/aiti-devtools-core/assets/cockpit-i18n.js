/**
 * cockpit-i18n.js - language layer for the standalone aiti cockpit page.
 *
 * The cockpit was written with Chinese source strings. To avoid a risky
 * rewrite of every template, Chinese strings stay as the source keys and this
 * module carries the English catalog (gettext-style). `t()` returns the source
 * string for Chinese and the catalog entry for English.
 *
 * Language resolution mirrors the launcher:
 *   __dbg_lang (explicit choice) -> ?lang= (host binding) -> pi-locale -> navigator.language -> en
 *
 * Static HTML uses data-i18n / data-i18n-title / data-i18n-placeholder. Complex
 * static blocks that contain markup use data-i18n-html-en with a key from
 * HTML_EN (the original Chinese markup stays in the page for the zh locale).
 */
(function (global) {
  'use strict';

  /** Chinese source string -> English text. Keep keys exactly equal to the source. */
  const EN = {
    // ---- topbar / status ----
    '🤖 agent 会话': '🤖 Agent sessions',
    '点选设为发送目标': 'Click a row to set the send target',
    'agent 连接注册后显示': 'Agents appear after they register',
    '📥 ': '📥 ',
    '消息怎么到 agent': 'How messages reach an agent',
    '：agent 需': ': the agent must',
    '注册（aiti_hello）': 'register (aiti_hello)',
    '并': ' and',
    '持续监听 aiti_inbox': 'keep listening on aiti_inbox',
    '（拉取 + ack）才能收到/处理消息。': ' (pull + ack) to receive and process messages.',
    '📋 点我复制这个 prompt': '📋 Copy this prompt',
    'pi 安装 aiti-devtools-pi 扩展，可以自动注册并监听。': 'Install the aiti-devtools-pi extension in pi to auto-register and listen.',
    '📖 完整说明见 aiti.pw/guide/mcp ↗': '📖 Full guide at aiti.pw/guide/mcp ↗',
    '⭐ 推荐使用 aiti-agent：aiti.pw ↗': '⭐ Recommended: aiti-agent at aiti.pw ↗',
    '效果更佳。': 'for the best experience.',
    '帮助与引导': 'Help & guide',
    '设置：注入代码 / MCP 配置 / 连接端点': 'Settings: injection code / MCP config / endpoints',
    '设备互连：临时聊天 / 互传文件（连同一桥的设备；手机打开 pi-web 工作台即弹出面板）': 'Device pairing: temporary chat / file transfer (devices on the same bridge; open the pi-web workbench on your phone)',
    '调试帧：主页/iframe（下拉树形选择；选择后发消息携带该帧 pageId）': 'Debug frame: home/iframe (tree dropdown; messages carry the frame pageId)',
    '未连接': 'Not connected',
    '无已连接页面': 'No connected page',

    // ---- frame tree ----
    '未知': 'Unknown',
    '扩展': 'Extension',
    '页面': 'Page',
    '主页': 'Home',
    '（无标题）': '(untitled)',
    '🧩 扩展': '🧩 Extension',
    '无已连接页面（注入页面后自动出现）': 'No connected page (appears after injection)',
    '🔗 已连接 · 🖥 宿主页': '🔗 Connected · 🖥 Host page',
    '宿主页（页面未连桥，经 AI 窗可操作）——下拉选择 主页/iframe': 'Host page (not connected to the bridge; operable through the AI window) — pick Home/iframe from the dropdown',
    '🔗 已连接 · 🖥 无页面': '🔗 Connected · 🖥 No page',
    '🔗 已连接 · 🖥 ': '🔗 Connected · 🖥 ',
    '下拉选择调试帧（主页/iframe）': 'Pick a debug frame (Home/iframe)',
    '调试帧：': 'Debug frame: ',
    '（下拉树形选择 主页/iframe；选择后发消息携带该帧 pageId）': '(tree dropdown Home/iframe; messages carry the selected frame pageId)',

    // ---- agents ----
    '全部 agent（群发）': 'All agents (broadcast)',
    '🤖 在线/最近': '🤖 Online/recent',
    '📜 历史（掉线）': '📜 History (offline)',
    '● 在线': '● Online',
    '○ 最近活动': '○ Recently active',
    '⚠未注册': '⚠ Unregistered',
    '发送给所有已注册 agent': 'Send to every registered agent',
    '点击设为发送目标（': 'Click to set as send target (',
    '；⚠未注册——pi 会话启动后自动注册（aiti-devtools-pi 扩展）；若长时间未注册，请检查扩展是否加载': '; ⚠ unregistered — a pi session registers automatically (aiti-devtools-pi); if it stays unregistered, check that the extension is loaded',

    // ---- messages / composer ----
    '暂无消息': 'No messages yet',
    '📎 待选项（发送时替换为完整描述）': '📎 Pending items (expanded on send)',
    '清空': 'Clear',
    '点击：输入框补占位符 + 查看详情': 'Click: add a placeholder to the composer + view details',
    '💬 交互卡（agent 提问作答）': '💬 Interaction cards (agent questions)',
    '给选中 agent 发消息…（[元素N] 占位符发送时替换为完整描述；Enter 发送，Shift+Enter 换行）':
      'Message the selected agent… ([element N] placeholders expand on send; Enter sends, Shift+Enter adds a line)',
    '发送': 'Send',
    '没有已注册 agent——见上方引导：接入页面 / 接入 agent': 'No registered agent — see the guide above: connect a page / connect an agent',
    '已送达：': 'Delivered: ',
    '发送失败': 'Send failed',
    '——见上方引导': ' — see the guide above',
    '已恢复上次未发送的草稿': 'Restored the unsent draft',
    '📥 aiti（新消息）': '📥 aiti (new message)',
    '点击：发送目标切换到该 agent': 'Click: switch the send target to this agent',
    '点击：查看发送消息完整详情（实际传输 payload）': 'Click: view the full sent message (actual payload)',
    '点击：查看消息详情': 'Click: view message details',

    // ---- copy / open helpers ----
    '已复制': 'Copied',
    '已复制接入说明': 'Setup notes copied',
    '已复制注册与监听提示词': 'Registration/listening prompt copied',
    '提醒已发送': 'Reminder sent',
    '1) 调 aiti_hello 传 agentId="{0}" sessionId="{1}" name="..." 注册会话；2) 持续调 aiti_inbox 拉取消息（消息将定向到该会话）': '1) Call aiti_hello with agentId="{0}" sessionId="{1}" name="..." to register; 2) keep calling aiti_inbox to pull messages (they are routed to that session)',
    '请持续监听 aiti-devtools 消息：1) 调 aiti_hello 注册（agentId/sessionId/name）；2) 每轮/定时调 aiti_inbox 拉取消息（处理完 ack 确认）——消息将定向到本会话。详见 https://aiti.pw/guide/mcp': 'Keep listening for aiti-devtools messages: 1) register with aiti_hello (agentId/sessionId/name); 2) call aiti_inbox each round or on a timer (ack after handling) — messages are routed to this session. See https://aiti.pw/guide/mcp',
    '【aiti 提醒】你有未处理的消息，请调 aiti_inbox 查看并处理。': '[aiti reminder] You have unhandled messages; call aiti_inbox to view and process them.',
    '📋 已复制': '📋 Copied',
    '📋 已转发宿主复制': '📋 Forwarded to the host for copying',
    '剪贴板仍不可用——请用 Ctrl/Cmd+C 手动复制': 'Clipboard still unavailable — press Ctrl/Cmd+C to copy manually',
    'pair-client.js 加载失败': 'Failed to load pair-client.js',
    '未连接宿主（独立窗口部署）——请在页面内打开 AI 窗，用其 ⚙ 设置': 'Host not connected (standalone window) — open the AI window from a page and use its ⚙ settings',
    '⚠ 桥未连接——后台打开失败': '⚠ Bridge not connected — backend open failed',
    '📂 已请求后台打开（编辑器）': '📂 Requested backend open (editor)',
    '🖥 已请求前端打开': '🖥 Requested frontend open',
    '⚠ 独立桥无前端打开（pi-web 文件标签页）——请用 📂 后端打开': '⚠ Standalone bridge has no frontend open (pi-web file tab) — use 📂 Backend instead',
    '⚠ 前端打开不可用——请用 📂 后端打开': '⚠ Frontend open unavailable — use 📂 Backend instead',

    // ---- detail dialogs ----
    '组件源码': 'Component source',
    '调用处': 'Call site',
    '（文件不存在）': '(file not found)',
    '无详情（候选可能已清除）': 'No details (the candidate may have been cleared)',
    '复制此内容': 'Copy this content',
    '后台': 'Backend',
    '前端': 'Frontend',

    // ---- guide / welcome ----
    '⭐ 接入 AI 助手': '⭐ Connect an AI assistant',
    '还没有 agent 接入——推荐用 aiti-agent（第一推荐），或接入其他 agent 协作（详情 ': 'No agent connected yet — aiti-agent is recommended, or connect another agent (details ',
    '）': ')',
    'aiti-agent（第一推荐）': 'aiti-agent (recommended)',
    '——访问 ': ' — visit ',
    ' 下载安装；装好后把它的地址设置进来，AI 窗将直接由它接管：': ' to install; then set its URL here and it takes over the AI window:',
    '🔗 打开 aiti.pw': '🔗 Open aiti.pw',
    '⚙ 设置 aiti-agent 地址': '⚙ Set aiti-agent URL',
    '设置后自动与宿主协商重开 AI 窗，10 秒内协议探测，连接失败自动回退本页。': 'After setting, it renegotiates with the host, probes for 10s, and falls back to this page on failure.',
    'pi 扩展（备选）': 'pi extension (alternative)',
    '——安装 aiti-devtools-pi 扩展，启动 pi 会话即自动注册连接（本窗口右上角 🤖 出现 agent）。': ' — install aiti-devtools-pi; starting a pi session registers automatically (the agent appears under 🤖).',
    '其他 agent': 'Other agents',
    '（Claude Code / Cursor / Qoder）——mcp.json 指向服务地址，agent 调 ': ' (Claude Code / Cursor / Qoder) — point mcp.json at the service and have the agent call ',
    ' 收消息：': ' to receive messages:',
    '📋 复制 mcp.json': '📋 Copy mcp.json',
    '📖 完整指南': '📖 Full guide',
    '开始协作': 'Start collaborating',
    '——下方输入框发消息 → agent 处理 → 回答显示在消息列表。': ' — send from the composer below → the agent processes it → the answer appears in the message list.',
    '（页面注入/其他设置见 ⚙ 设置——你已在用本窗口，页面通常已接入）': '(page injection and other settings are under ⚙ Settings — this window is already in use, so the page is usually connected)',
    '🖥 ': '🖥 ',
    '当前无已连接页面': 'No page connected',
    '——在目标页面执行注入代码（或刷新已注入页面），launcher 自动连接（pageId 保持复用）。': ' — run the injection snippet on the target page (or refresh it); the launcher reconnects and reuses the pageId.',
    '📖 注入指南（注入代码 + aiti-devtools-vite）': '📖 Injection guide (snippet + aiti-devtools-vite)',
    '⚠ 有 agent 未接入（': '⚠ Agent not connected (',
    '）——接入需': ') — connect it by',
    '拉取消息 ': 'pulling messages ',
    '📋 复制接入说明': '📋 Copy setup notes',
    ' 条消息待处理——': ' messages pending — ',
    'agent 当前不在线（🤖 ○），现在发消息它收不到': 'the agent is offline (🤖 ○); messages sent now will not reach it',
    '，消息会保留直到 agent 上线监听拉取。': ', and are kept until the agent comes online and pulls them.',
    '· pi：启动 pi 会话（aiti-devtools-pi 扩展自动注册连接）': '· pi: start a pi session (aiti-devtools-pi registers automatically)',
    '· 其他：注册（aiti_hello）+ 持续监听 aiti_inbox': '· Others: register (aiti_hello) + keep listening on aiti_inbox',
    '· ⭐ 建议尝试 ': '· ⭐ Try ',
    '——带 Web 界面的 AI 助手，设置地址即接管': ' — an AI assistant with a web UI; set its URL to take over',
    '📋 复制注册与监听提示词': '📋 Copy registration/listening prompt',
    '📖 接入指南': '📖 Integration guide',
    ' 条消息待 agent 处理——agent 需': ' messages pending for the agent — it must',
    '（拉取 + ack）才能收到': ' (pull + ack) to receive them',
    '📣 发送提醒': '📣 Send reminder',

    // ---- interaction cards ----
    '❓ 确认': '❓ Confirm',
    '🔀 选择': '🔀 Choose',
    '⌨️ 输入': '⌨️ Input',
    '🖱️ 点选': '🖱️ Pick element',
    '🙋 在场': '🙋 Presence',
    '🔔 通知': '🔔 Notification',
    '✅ 是': '✅ Yes',
    '❌ 否': '❌ No',
    '都不适合': 'None fit',
    '这些都不适合': 'None of these fit',
    '输入…': 'Type…',
    '暂时无法处理': 'Cannot handle right now',
    '🙋 我在': '🙋 I am here',
    '稍后': 'Later',
    '请在页面点击元素…': 'Click an element on the page…',
    '✋ 拒绝': '✋ Reject',
    '暂停/继续倒计时': 'Pause/resume countdown',
    '⏱ 超时（用户无响应）': '⏱ Timed out (no user response)',
    '✋ 已拒绝': '✋ Rejected',
    '✍️ 都不适合': '✍️ None fit',
    '🎯 已选元素': '🎯 Element selected',
    '✅ 已作答': '✅ Answered',
    '出错': 'Error',
    '⏳ 稍后': '⏳ Later',
    '交互': 'Interaction',

    // ---- time ----
    '秒前': 's ago',
    '分钟前': 'm ago',
    '小时前': 'h ago',
    '天前': 'd ago',
    '{0}秒前': '{0}s ago',
    '{0}分钟前': '{0}m ago',
    '{0}小时前': '{0}h ago',
    '{0}天前': '{0}d ago',
    '{0} 个': '{0} agents',
    '发送给所有已注册 agent': 'Send to every registered agent',
    '点击设为发送目标（{0}）': 'Click to set as send target ({0})',
    '；⚠未注册——pi 会话启动后自动注册（aiti-devtools-pi 扩展）；若长时间未注册，请检查扩展是否加载': '; ⚠ unregistered — a pi session registers automatically (aiti-devtools-pi); if it stays unregistered, check that the extension is loaded',
    '○ 掉线 ': '○ Offline ',

    // ---- static chrome / modals ----
    '📋 复制': '📋 Copy',
    '📖 打开完整指南（aiti.pw/guide/mcp）': '📖 Open the full guide (aiti.pw/guide/mcp)',
    '⚙ 设置': '⚙ Settings',
    '⭐ aiti-agent（第一推荐）——带 Web 界面的 AI 助手，安装后设地址，AI 窗直接由它接管': '⭐ aiti-agent (recommended) — an AI assistant with a web UI; install it, set its URL, and it takes over the AI window',
    '🧩 页面注入（动态：本地连 127.0.0.1:8777，非本地连 https://8777.pi.example.com:8443）': '🧩 Page injection (dynamic: 127.0.0.1:8777 locally, https://8777.pi.example.com:8443 otherwise)',
    '🔌 Agent MCP 配置（mcp.json → mcpServers；agent 调 aiti_inbox 拉消息）': '🔌 Agent MCP config (mcp.json → mcpServers; agents pull messages with aiti_inbox)',
    '🔌 Agent MCP 配置（mcp.json → mcpServers；agent 调 aiti_inbox 收消息）': '🔌 Agent MCP config (mcp.json → mcpServers; agents receive messages with aiti_inbox)',
    '🔗 连接端点': '🔗 Endpoints',
    '🔍 工具调用详情': '🔍 Tool call details',
    '📋 元素详情': '📋 Element details',
    '📋 复制内容': '📋 Copy content',
    '剪贴板不可用——已自动全选下方内容，直接 Ctrl/Cmd+C 复制：': 'Clipboard unavailable — the text below is selected; press Ctrl/Cmd+C to copy:',
    '📋 再试复制': '📋 Retry copy',
    '关闭': 'Close',
    '✉ 设备互连': '✉ Device pairing',
    '连同一桥即互发 · 手机打开 pi-web 工作台即弹出': 'Devices on the same bridge can exchange messages/files · open the pi-web workbench on your phone',
    '🛰️ 当前状态与使用': '🛰️ Current status & usage',
    '❓ 帮助与引导': '❓ Help & guide',
  };

  /** Complex static blocks with markup: key -> English HTML (Chinese stays in the page). */
  const HTML_EN = {
    'agents.foot':
      '<div>📥 <b>How messages reach an agent</b>: the agent must <b>register (aiti_hello)</b> and <b>keep listening on aiti_inbox</b> (pull + ack) to receive and process messages. <span class="copy-link" onclick="copyInboxGuide()" title="Copy the listening prompt for the agent">📋 Copy this prompt</span></div>' +
      '<div class="dd-foot-sub">Install the aiti-devtools-pi extension in pi to auto-register and listen.</div>' +
      '<a href="https://aiti.pw/guide/mcp" target="_blank" rel="noopener">📖 Full guide at aiti.pw/guide/mcp ↗</a> · ' +
      '<a href="https://aiti.pw" target="_blank" rel="noopener">⭐ Recommended: aiti-agent at aiti.pw ↗</a><span> for the best experience.</span>',
    'messages.empty':
      'Page errors and human messages arrive in real time; pick an agent to see its history<br>(messages are persisted server-side as JSONL, like a pi session)',
    'help.status':
      '<b>Connection</b> — connected (status in the topbar).<br>' +
      '<b>🤖 Agent sessions</b> — top-right: view/switch/set the send target (click a row; 🌐 All = broadcast).<br>' +
      '<b>💬 Messages</b> — send → agent processes → answer appears; status: pending · delivered · consumed.<br>' +
      '<b>📎 Pending items</b> — page picks (🧰 toolbar) land above the composer and expand on send.<br>' +
      '<b>Connect an agent</b> — the pi extension registers automatically; others configure mcp.json and call aiti_inbox (copy below).',
    'settings.agentHint':
      'Visit <a href="https://aiti.pw" target="_blank" rel="noopener">aiti.pw</a> to install; then set its URL (it renegotiates and reopens the AI window, probes for 10s, and falls back here on failure).',
    'settings.footer':
      '💡 Page errors are pushed to subscribed agents in real time (the pi extension subscribes to page_error); message history is persisted server-side (JSONL, like a pi session).',
    'elDetail.hint':
      '📋 hover a row to copy; 📂 opens via the bridge (AITI_OPEN_CMD / system default); 🖥 opens a file tab in the pi-web host (unavailable in a standalone bridge).',
    'guide.noPage': `
      <div class="guide-tip amber">🖥 <b>No page connected</b> — run the injection snippet on the target page (or refresh it); the launcher reconnects and reuses the pageId.
      <button class="btn right" onclick="window.open('https://aiti.pw/devtools/quick-start.html','_blank')">📖 Injection guide (snippet + aiti-devtools-vite)</button></div>`,
    'guide.unregistered': `
      <div class="guide-tip amber">⚠ Agent not connected ({0}/{1}) — connect it by <b>registering (aiti_hello)</b> and <b>keeping it listening on aiti_inbox</b> to pull messages
      <button class="btn" onclick="copyRegSuggestion('{0}','{1}')">📋 Copy setup notes</button></div>`,
    'guide.pendingOffline': `
      <div class="guide-tip amber" style="display:block">📥 {0} messages pending — <b>the agent is offline (🤖 ○); messages sent now will not reach it</b>, and are kept until it comes online and pulls them.<br>
      · pi: start a pi session (aiti-devtools-pi registers automatically)<br>
      · Others: register (aiti_hello) + keep listening on aiti_inbox<br>
      · ⭐ Try <b>aiti-agent</b> (<a href="https://aiti.pw" target="_blank" rel="noopener">aiti.pw ↗</a>) — an AI assistant with a web UI; set its URL to take over
      <div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap">
      <button class="btn" onclick="copyInboxGuide()">📋 Copy registration/listening prompt</button>
      <button class="btn right" onclick="window.open('https://aiti.pw/guide/mcp','_blank')">📖 Integration guide</button></div></div>`,
    'guide.pendingOnline': `
      <div class="guide-tip amber" style="display:block">📥 {0} messages pending for the agent — it must <b>keep listening on aiti_inbox</b> (pull + ack) to receive them
      <div style="margin-top:6px;display:flex;gap:6px;flex-wrap:wrap">
      <button class="btn" onclick="copyInboxGuide()">📋 Copy registration/listening prompt</button>
      <button class="btn" onclick="pushReminder()">📣 Send reminder</button>
      <button class="btn right" onclick="window.open('https://aiti.pw/guide/mcp','_blank')">📖 Integration guide</button></div></div>`,
    'guide.welcome': `
      <div class="guide-card">
      <h2>⭐ Connect an AI assistant</h2>
      <div class="sub">No agent connected yet — aiti-agent is recommended, or connect another agent (details <a href="https://aiti.pw/guide/mcp" target="_blank" rel="noopener">aiti.pw/guide/mcp ↗</a>)</div>
      <div class="step"><span class="no">1</span><div><b>aiti-agent (recommended)</b> — visit <a href="https://aiti.pw" target="_blank" rel="noopener">aiti.pw</a> to install; then set its URL here and it takes over the AI window:
        <div class="guide-actions">
          <button class="btn" onclick="window.open('https://aiti.pw','_blank')">🔗 Open aiti.pw</button>
          <button class="btn primary" onclick="setupAiAgent()">⚙ Set aiti-agent URL</button>
        </div>
        <span class="sub">After setting, it renegotiates with the host, reopens the AI window, probes for 10s, and falls back here on failure.</span></div></div>
      <div class="step"><span class="no">2</span><div><b>pi extension (alternative)</b> — install aiti-devtools-pi; starting a pi session registers automatically (the agent appears under 🤖 in this window).</div></div>
      <div class="step"><span class="no">3</span><div><b>Other agents</b> (Claude Code / Cursor / Qoder) — point mcp.json at the service and have the agent call <b>aiti_inbox</b> to receive messages:
        <div class="guide-actions">
          <button class="btn" onclick="copyText('mcpCfg')">📋 Copy mcp.json</button>
          <button class="btn" onclick="window.open('https://aiti.pw/guide/mcp','_blank')">📖 Full guide</button>
        </div>
      </div></div>
      <div class="step"><span class="no">4</span><div><b>Start collaborating</b> — send from the composer below → the agent processes it → the answer appears in the message list.<br>
        <span class="sub">(Page injection and other settings are under ⚙ Settings — you are already using this window, so the page is usually connected)</span></div></div>
      </div>`,
  };

  function readStorage(key) {
    try { return global.localStorage ? global.localStorage.getItem(key) : null; } catch (e) { return null; }
  }

  function normalizeLang(value) {
    return /^zh/i.test(String(value || '')) ? 'zh' : 'en';
  }

  function queryLang() {
    try {
      const params = new URLSearchParams(global.location && global.location.search ? global.location.search : '');
      return params.get('lang');
    } catch (e) { return null; }
  }

  function detectLang() {
    const saved = readStorage('__dbg_lang');
    if (saved) return normalizeLang(saved);
    const fromQuery = queryLang();
    if (fromQuery) return normalizeLang(fromQuery);
    const host = readStorage('pi-locale');
    if (host) return normalizeLang(host);
    try { return normalizeLang(global.navigator && (global.navigator.language || global.navigator.userLanguage)); } catch (e) { return 'en'; }
  }

  let lang = detectLang();

  function format(template, args) {
    return String(template).replace(/\{(\d+)\}/g, (m, i) => (args[Number(i)] == null ? m : String(args[Number(i)])));
  }

  function t(source, ...args) {
    const text = lang === 'en' ? (EN[source] != null ? EN[source] : source) : source;
    return format(text, args);
  }

  function tHtml(key, ...args) {
    const text = lang === 'en' ? (HTML_EN[key] || '') : '';
    return format(text, args);
  }

  function applyStatic(root) {
    const scope = root || (global.document || null);
    if (!scope || !scope.querySelectorAll) return;
    scope.querySelectorAll('[data-i18n]').forEach((el) => {
      el.textContent = t(el.getAttribute('data-i18n'));
    });
    scope.querySelectorAll('[data-i18n-title]').forEach((el) => {
      el.setAttribute('title', t(el.getAttribute('data-i18n-title')));
    });
    scope.querySelectorAll('[data-i18n-placeholder]').forEach((el) => {
      el.setAttribute('placeholder', t(el.getAttribute('data-i18n-placeholder')));
    });
    if (lang === 'en') {
      scope.querySelectorAll('[data-i18n-html-en]').forEach((el) => {
        const key = el.getAttribute('data-i18n-html-en');
        if (HTML_EN[key]) el.innerHTML = format(HTML_EN[key], []);
      });
    }
  }

  function setLang(next, persist = true) {
    lang = normalizeLang(next);
    if (persist && global.localStorage) {
      try { global.localStorage.setItem('__dbg_lang', lang); } catch (e) { /* ignore */ }
    }
    if (global.document) global.document.documentElement.lang = lang === 'zh' ? 'zh-CN' : 'en';
    applyStatic();
    return lang;
  }

  function getLang() { return lang; }

  global.AitiCockpitI18n = {
    EN,
    HTML_EN,
    t,
    tHtml,
    applyStatic,
    setLang,
    getLang,
    detectLang,
    normalizeLang,
  };
})(typeof window !== 'undefined' ? window : globalThis);
