/**
 * @aiti-ai/aiti-devtools-openclaw —— aiti-devtools 宿主 adapter（OpenClaw 插件）v0.2
 * 由 tools/build.mjs 生成（2026-12-05T09:55:48.046Z）；工具定义源：桥 MCP tools/list（19 个）。
 *
 * v0.3 能力：
 *   1. api.registerTool × 19（aiti_ 前缀）；execute → POST {bridge}/bridge/agent/tools/call（REST 直连，无 MCP）
 *   2. 身份接线：toolContext（agentId/sessionId/sessionKey/workspaceDir）→ 桥会话（registered + cwd 显示）
 *   3. 桥推送：每会话 SSE（/bridge/agent/sse）→ agent_push/page_event → 会话注入（见 6）
 *   4. 答复回传：api.on("before_message_write") → 已知 aiti 会话（sessionKey 匹配）→ POST /bridge/agent/answer（AI 窗/页面实时显示）
 *   5. 会话自动上线：api.on("session_start")（新会话）+ before_message_write user 消息兑底（gateway 重启后已有会话）
 *      → POST /bridge/agent/register + 开 SSE 流——**不等调过工具**（cockpit 主动发起的消息有处可投）；session_end → 下线。
 *   6. 消息进循环（v0.5）：非 bundled 插件的 scheduleSessionTurn 被 origin 门拦（返回 undefined 静默）——
 *      改走 registerHttpRoute(/aiti-devtools-push, auth:'plugin') + dispatchGatewayMethod('chat.send')（官方契约），
 *      onPush 同时 enqueueNextTurnInjection 兑底（下一轮可见）。
 *   7. 占位符改写（v0.6，DSH pre-step 等价物）：用户消息里的 [元素N]/[回答N]/[错误N] 在
 *      before_message_write（落盘前）展开为完整描述 + [发自: pid · url]；候选源 = 桥 GET /bridge/picked
 *      （cockpit 点选上报）；消费 → POST /bridge/ai/event aiti_consumed（AI 窗清候选）。
 *      另挂 before_prompt_build：prependSystemContext 注入 aiti 使用守则（缓存友好）。
 *
 * 桥地址：plugins.entries.aiti-devtools.config.bridgeUrl > 环境变量 AITI_BRIDGE_URL > http://127.0.0.1:8777。
 */
const TOOLS = [
 {
  "ocName": "aiti_page_exec",
  "name": "page_exec",
  "description": "Run a CDP-like command on a connected page (DOM/CSS/Input/Page/Runtime/Storage/Performance/Browser domains). pageId defaults to the latest AI main window (self:true); an explicit pageId wins. Dangerous commands / browser-restricted operations pop a user confirmation first; Page.captureScreenshot first pops a prep card stating the screenshot intent (args.reason — always describe in one sentence what you want to capture), the user adjusts the page before capture starts, and a preview confirmation pops afterwards (large images are written to disk and returned as a file path); the confirmation countdown is tunable via args.timeout (ms, default 280000, the server-side safety net adds +30s). Messages from a debugged page (inject) carry a [发自: <pageId> · <url>] source annotation — pass that pageId value to the pageId parameter to operate that page.\n\niframe support: Page.getFrameTree inspects the frame tree (iframe src/name/title, same-origin includes url/readyState); pass contextId to Runtime.evaluate (iframe index starting at 1, same-origin eval) to run in an iframe context.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "cmd": {
     "type": "string"
    },
    "args": {
     "type": "object"
    },
    "pageId": {
     "type": "string",
     "description": "Full ID of the target page — from an AI message's [发自: xxx] annotation (e.g. 3001/host); also queryable via /bridge/sessions"
    }
   },
   "required": [
    "cmd"
   ]
  }
 },
 {
  "ocName": "aiti_page_snapshot",
  "name": "page_snapshot",
  "description": "Pull the basic live state of a connected page (URL / selection / emulation overrides). pageId defaults to the latest AI main window (self:true); an explicit pageId wins.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "pageId": {
     "type": "string"
    }
   }
  }
 },
 {
  "ocName": "aiti_self_ui",
  "name": "self_ui",
  "description": "Scan the target page (default: AI main window xxx/ai) for currently open dialogs / forms / fields / buttons — used by ai-helper to locate fields for backfill. Returns {dialogs:[{title, fields:[{label,selector,type}], buttons}]}; dialogs is empty when none are open.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "pageId": {
     "type": "string",
     "description": "Defaults to the AI main window (xxx/ai); other pages allowed"
    }
   }
  }
 },
 {
  "ocName": "aiti_form_fill",
  "name": "form_fill",
  "description": "Backfill field values into a dialog/form on the target page (default: AI main window xxx/ai) — the AI directly operates extension dialog forms (React-compatible: native value setter + dispatched input/change). Pair with self_ui: first self_ui to get field label/selector, then form_fill to fill. Params: dialog (dialog id: title substring or 0-based index; defaults to the largest visible dialog), fields[{selector|label, value}], button (optional, button text to click after backfill, e.g. 'Save'). Returns {foundDialog, title, filled, missed, clicked}.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "pageId": {
     "type": "string",
     "description": "Defaults to the AI main window (xxx/ai); other pages allowed"
    },
    "dialog": {
     "type": "string",
     "description": "Dialog id: title substring or 0-based index; defaults to the largest visible dialog"
    },
    "fields": {
     "type": "array",
     "items": {
      "type": "object",
      "properties": {
       "selector": {
        "type": "string",
        "description": "CSS selector (preferred)"
       },
       "label": {
        "type": "string",
        "description": "In-dialog text match (label[for]/wrapping/contains)"
       },
       "value": {
        "type": "string",
        "description": "Value to fill"
       }
      },
      "required": [
       "value"
      ]
     },
     "description": "Fields to fill"
    },
    "button": {
     "type": "string",
     "description": "Button text to click after backfill (e.g. 'Save', 'OK')"
    }
   }
  }
 },
 {
  "ocName": "aiti_bridge_status",
  "name": "bridge_status",
  "description": "Query every device on the bridge (devices unified view: kind=page injected pages (pageId/url/title + device browser·OS·screen) / kind=agent agent sessions (with cwd) / kind=pair web devices like phones) + connected page details (sessions) and pending requests. When the user mentions a page title or URL, match pageId by title/url; when they mention a phone/device, pick from devices (pass its id or name to aiti_pair_send/aiti_pair_file to exchange messages/files).",
  "inputSchema": {
   "type": "object",
   "properties": {}
  }
 },
 {
  "ocName": "aiti_page_logs",
  "name": "page_logs",
  "description": "Pull locally buffered console logs from the target page (log/debug/info/warn/error, full ring; CDP Runtime.evaluate reads window.__dbg.__consoleRing). pageId defaults to the latest AI main window (self:true); an explicit pageId wins. First choice for page-error triage: start at warn/error, then widen. Returns {logs:[{ts,level,text,count}], bufferSize}.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "pageId": {
     "type": "string",
     "description": "Full ID of the target page ([发自: xxx] annotation or /bridge/sessions)"
    },
    "level": {
     "type": "string",
     "description": "Filter level: debug/log/info/warn/error (default all)"
    },
    "since": {
     "type": "string",
     "description": "ISO time: only return logs after this moment"
    },
    "limit": {
     "type": "number",
     "description": "Max entries (≤200, default 50, newest kept)"
    },
    "token": {
     "type": "string"
    }
   }
  }
 },
 {
  "ocName": "aiti_page_network",
  "name": "page_network",
  "description": "Pull locally buffered ajax/fetch request completions from the target page (CDP Runtime.evaluate reads window.__dbg.__netRing). pageId defaults to the latest AI main window (self:true); an explicit pageId wins. For failure triage pass status 400 or errorOnly:true. Note: static asset loads are not included (that is CDP Network's territory). Returns {requests:[{kind,method,url,status,statusText,durationMs,size,error,ts}], bufferSize}.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "pageId": {
     "type": "string"
    },
    "url": {
     "type": "string",
     "description": "URL substring filter"
    },
    "status": {
     "type": "number",
     "description": "Only return entries with status >= this value (e.g. 400 for failures only)"
    },
    "errorOnly": {
     "type": "boolean",
     "description": "Failures only (error non-empty or status>=400)"
    },
    "limit": {
     "type": "number",
     "description": "Max entries (≤100, default 30, newest kept)"
    },
    "token": {
     "type": "string"
    }
   }
  }
 },
 {
  "ocName": "aiti_user_pick_element",
  "name": "user_pick_element",
  "description": "Ask the human user of the current page to pick a page element (auto-enters Inspector pick mode, collapses the AI window, pops the pick panel; the user can confirm or decline). Returns the element payload {tag,rect,xpath,text,attributes,framework,selector}.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "prompt": {
     "type": "string",
     "description": "Explanation shown to the user (why this element is needed)"
    },
    "timeout": {
     "type": "number",
     "description": "Optional timeout ms (5000-600000). Omit = wait forever: the panel stays until the user acts, no countdown; when passed, a pausable countdown shows and it auto-returns timeout on expiry"
    },
    "rejectable": {
     "type": "boolean",
     "description": "Whether the user may decline (default true)"
    },
    "async": {
     "type": "boolean",
     "description": "true = async: returns immediately once dispatched; the user's answer arrives via the AI message window; default = wait synchronously"
    },
    "pageId": {
     "type": "string",
     "description": "Full ID of the target page (instanceId/frameId)"
    }
   },
   "required": [
    "prompt"
   ]
  }
 },
 {
  "ocName": "aiti_user_confirm",
  "name": "user_confirm",
  "description": "Ask the human user a yes/no question in the AI window (e.g. \"confirm this action?\" \"continue?\"); the user answers via ✅/❌ and may attach a free-text note (value.comment); a fixed \"none of these fit\" option leads to a custom answer (approved:null, custom). Returns {status, approved, comment?, custom?, reason?}.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "prompt": {
     "type": "string",
     "description": "The question text"
    },
    "timeout": {
     "type": "number",
     "description": "Optional timeout ms (5000-600000). Omit = wait forever: the panel stays until the user acts, no countdown; when passed, a pausable countdown shows and it auto-returns timeout on expiry"
    },
    "rejectable": {
     "type": "boolean",
     "description": "Whether the user may decline with \"can't handle this right now\" (default true)"
    },
    "async": {
     "type": "boolean",
     "description": "true = async: returns immediately once dispatched; the user's answer arrives via the AI message window (does not block this call); default = wait synchronously"
    },
    "pageId": {
     "type": "string"
    }
   },
   "required": [
    "prompt"
   ]
  }
 },
 {
  "ocName": "aiti_user_choose",
  "name": "user_choose",
  "description": "Offer the human user a set of options in the AI window (e.g. fix plans A/B/C). Single choice (default) → value:{index,label}; multiple:true → value:{indexes,labels}. The user may attach a free-text note (value.comment); a fixed \"none of these fit\" option leads to a custom answer (index:-1, custom:true). Returns {status, value, reason?}.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "prompt": {
     "type": "string"
    },
    "choices": {
     "type": "array",
     "items": {
      "type": "string"
     },
     "description": "Option list (2-8 items)"
    },
    "multiple": {
     "type": "boolean",
     "description": "Allow multiple selection (default false; returns indexes/labels when true)"
    },
    "timeout": {
     "type": "number",
     "description": "Optional timeout ms (5000-600000). Omit = wait forever: the panel stays until the user acts, no countdown; when passed, a pausable countdown shows and it auto-returns timeout on expiry"
    },
    "rejectable": {
     "type": "boolean",
     "description": "Whether the user may decline (default true)"
    },
    "async": {
     "type": "boolean",
     "description": "true = async: returns immediately once dispatched; the user's answer arrives via the AI message window; default = wait synchronously"
    },
    "pageId": {
     "type": "string"
    }
   },
   "required": [
    "prompt",
    "choices"
   ]
  }
 },
 {
  "ocName": "aiti_user_input",
  "name": "user_input",
  "description": "Ask the human user to type a piece of text in the AI window (e.g. desired copy, a config value, a scenario description); sent on Enter/click. Returns {status, value:{text}, reason?}.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "prompt": {
     "type": "string"
    },
    "defaultValue": {
     "type": "string",
     "description": "Optional pre-filled default"
    },
    "timeout": {
     "type": "number",
     "description": "Optional timeout ms (5000-600000). Omit = wait forever: the panel stays until the user acts, no countdown; when passed, a pausable countdown shows and it auto-returns timeout on expiry"
    },
    "rejectable": {
     "type": "boolean",
     "description": "Whether the user may decline (default true)"
    },
    "async": {
     "type": "boolean",
     "description": "true = async: returns immediately once dispatched; the user's answer arrives via the AI message window; default = wait synchronously"
    },
    "pageId": {
     "type": "string"
    }
   },
   "required": [
    "prompt"
   ]
  }
 },
 {
  "ocName": "aiti_user_presence",
  "name": "user_presence",
  "description": "Probe whether the human user is present/online (confirm before starting a long task that needs their cooperation); the user taps \"here / later\" and may attach a note (value.comment). Returns {status, present, comment?}; timeout means not present.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "prompt": {
     "type": "string",
     "description": "Question text (default \"are you there? I need your help to continue\")"
    },
    "timeout": {
     "type": "number",
     "description": "Optional timeout ms (5000-600000). Omit = wait forever until the user answers; when passed, a pausable countdown shows and it returns status:'timeout' on expiry (treated as not present) — pass it explicitly only for quick presence probes / timeboxed waits"
    },
    "async": {
     "type": "boolean",
     "description": "true = async: returns immediately once dispatched; the user's answer arrives via the AI message window; default = wait synchronously"
    },
    "pageId": {
     "type": "string"
    }
   },
   "required": []
  }
 },
 {
  "ocName": "aiti_user_notify",
  "name": "user_notify",
  "description": "Non-blocking notification: tell the user something via a browser Notification (e.g. \"fix done, please refresh and verify\") without waiting for an answer. Returns {notified:true}.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "title": {
     "type": "string",
     "description": "Notification title"
    },
    "body": {
     "type": "string",
     "description": "Notification body"
    },
    "timeout": {
     "type": "number",
     "description": "Optional: auto-dismiss time for the notification card ms (5000-600000). Omit = stays until the user closes it"
    },
    "async": {
     "type": "boolean",
     "description": "true = async: returns immediately once dispatched; the user's answer arrives via the AI message window; default = wait synchronously"
    },
    "pageId": {
     "type": "string",
     "description": "Target page: full pageId (iid/frameId) / url / title (same as resolvePageId) or bare instanceId (same namespace as pair device ids). Default = broadcast to all AI windows + the session's default page"
    }
   },
   "required": [
    "body"
   ]
  }
 },
 {
  "ocName": "aiti_aiti_hello",
  "name": "aiti_hello",
  "description": "Agent self-introduction/registration: override agentId (default clientInfo.name) and sessionId (default Mcp-Session-Id or bridge-random), bind the default target pageId, subscribe page events (page_error). Note: page_log/page_network are no longer pushed live — pull them on demand with the page_logs/page_network tools. Call once at session start — once registered, messages can be routed to this session (agentKey=agentId/sessionId).",
  "inputSchema": {
   "type": "object",
   "properties": {
    "agentId": {
     "type": "string",
     "description": "Custom agent id (e.g. pi / cc / qoder; defaults to clientInfo.name)"
    },
    "sessionId": {
     "type": "string",
     "description": "Session id of this instance (distinguishes multi-instance/multi-session; defaults to Mcp-Session-Id, or bridge-random)"
    },
    "name": {
     "type": "string",
     "description": "Display name (optional, e.g. 'pi · workspace A')"
    },
    "cwd": {
     "type": "string",
     "description": "Working directory (optional; shown as CWD . name (id) to identify the agent)"
    },
    "pageId": {
     "type": "string",
     "description": "Bind the default debug target page (pageId/url/title all accepted; leave empty to skip)"
    },
    "subEvents": {
     "type": "array",
     "items": {
      "type": "string"
     },
     "description": "Live events to subscribe: page_error (not delivered by default, only when explicitly subscribed; page_log/page_network are no longer pushed live — use page_logs/page_network to pull on demand)"
    }
   }
  }
 },
 {
  "ocName": "aiti_file_stat",
  "name": "file_stat",
  "description": "Check file existence/type/size/mtime (absolute path; for locating component source / call sites, and as the pre-check for the AI window's backend/frontend open). Non-existent or invalid paths return {exists:false}.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "path": {
     "type": "string",
     "description": "Absolute path (e.g. /home/user/src/App.vue)"
    }
   },
   "required": [
    "path"
   ]
  }
 },
 {
  "ocName": "aiti_aiti_inbox",
  "name": "aiti_inbox",
  "description": "Main message channel: pull messages addressed to this agent session (human-initiated user_message / async user_* answers user_answer / subscribed page events). Call it when starting a new round or needing fresh info; after processing, pass the message ids in the ack param to confirm (marks consumed; history is kept). Returns agentKey (agentId/sessionId); when unregistered it suggests calling aiti_hello first.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "agentId": {
     "type": "string",
     "description": "Agent id (defaults to the aiti_hello registration or clientInfo.name)"
    },
    "sessionId": {
     "type": "string",
     "description": "Session id of this instance (defaults to Mcp-Session-Id or the aiti_hello registration)"
    },
    "ack": {
     "description": "Ids of processed messages, or { ids: [...], summary: 'execution summary' } — summary (required) is shown in the console message stream as the agent's handling record",
     "oneOf": [
      {
       "type": "array",
       "items": {
        "type": "string"
       }
      },
      {
       "type": "object",
       "properties": {
        "ids": {
         "type": "array",
         "items": {
          "type": "string"
         }
        },
        "summary": {
         "type": "string"
        }
       }
      }
     ]
    }
   }
  }
 },
 {
  "ocName": "aiti_aiti_pair_send",
  "name": "aiti_pair_send",
  "description": "Send a text message to another device on the bridge (a page / another agent session / a pair web device like a phone). Pass the device id or name in to (fuzzy match; a unique hit sends, multiple/no hits return a candidate list); omitting to or passing 'all' = all pages (not cross-kind); 'agents' = all agents; 'pairs' = all pair devices. For file transfer use aiti_pair_file.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "to": {
     "type": "string",
     "description": "Target device id or name (pick from bridge_status devices; default/'all'=all pages; 'agents'=all agents; 'pairs'=all pair devices)"
    },
    "text": {
     "type": "string",
     "description": "Message text"
    }
   },
   "required": [
    "text"
   ]
  }
 },
 {
  "ocName": "aiti_aiti_pair_file",
  "name": "aiti_pair_file",
  "description": "Push a local file on the bridge's machine to another device (pair web devices download it directly in the browser; agents receive file-meta and fetch it back with aiti_pair_fetch). Pass the device id or name in to. Per-file cap 200MB, relay keeps it for 1 hour.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "to": {
     "type": "string",
     "description": "Target device id or name"
    },
    "path": {
     "type": "string",
     "description": "Absolute path of the local file"
    }
   },
   "required": [
    "to",
    "path"
   ]
  }
 },
 {
  "ocName": "aiti_aiti_pair_fetch",
  "name": "aiti_pair_fetch",
  "description": "Fetch a received pair file back onto the bridge machine's disk (fileId comes from an aiti_inbox message payload.file.fileId). Defaults to dataDir/aiti-bridge/pair-inbox/<original name> and returns a readable path; pass savePath to choose the destination.",
  "inputSchema": {
   "type": "object",
   "properties": {
    "fileId": {
     "type": "string",
     "description": "File id (aiti_inbox message payload.file.fileId)"
    },
    "savePath": {
     "type": "string",
     "description": "Absolute destination path (default: pair-inbox dir + original name)"
    }
   },
   "required": [
    "fileId"
   ]
  }
 }
];

import { randomUUID } from 'node:crypto';

let dispatchGatewayMethod = null; // 懒加载（handler 首次调用时 import；loader 禁 top-level await）

const ROUTE_TOKEN = randomUUID();
const state = { bridgeUrl: '', api: null, routeToken: ROUTE_TOKEN, gatewayPort: process.env.OPENCLAW_GATEWAY_PORT || '18789', gatewayToken: '' };
/** 桥 agentKey → ident（{agentId, sessionId, sessionKey, cwd}） */
const sessions = new Map();

function stripTrailingSlashes(u) { while (u.endsWith('/')) u = u.slice(0, -1); return u; }
function base() {
  return stripTrailingSlashes(state.bridgeUrl || process.env.AITI_BRIDGE_URL || 'http://127.0.0.1:8777');
}

async function callBridge(tool, args, ident) {
  let r;
  try {
    r = await fetch(base() + '/bridge/agent/tools/call', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        tool, args: args ?? {},
        agentId: ident.agentId, sessionId: ident.sessionId, cwd: ident.cwd, source: 'extension',
      }),
    });
  } catch (e) {
    return { ok: false, text: 'aiti-devtools 桥不可达（' + base() + '）：' + String((e && e.message) || e) };
  }
  const d = await r.json().catch(() => ({ ok: false, error: 'bad bridge response ' + r.status }));
  if (!d.ok) return { ok: false, text: '桥错误：' + String(d.error || r.status) };
  return { ok: true, text: String(d.result ?? ''), isError: !!d.isError, agentKey: d.agentKey };
}

/** 记录会话并确保桥 SSE 流（推送 → scheduleSessionTurn） */
function recordSession(ident, agentKey) {
  if (!agentKey || !ident.sessionKey) return;
  if (sessions.has(agentKey)) return;
  sessions.set(agentKey, ident);
  openStream(agentKey, ident);
}

/** 会话自动上线：register → 开流（幂等）。session_start（新会话）/ user 消息兑底（重启后已有会话）都调它。 */
async function ensureRegistered(ident) {
  if (!ident || !ident.sessionKey) return null;
  if (!ident.sessionId) {
    // bmw 的 ctx 只有 {agentId, sessionKey}（无 sessionId）——从 sessionKey 尾段派生（桥侧 sessionId 只要求稳定唯一）
    const tail = ident.sessionKey.split(':').filter(Boolean).pop();
    ident.sessionId = tail || ident.sessionKey;
  }
  for (const [k, v] of sessions) if (v.sessionKey === ident.sessionKey) return k; // 已上线
  try {
    const r = await fetch(base() + '/bridge/agent/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentId: ident.agentId, sessionId: ident.sessionId, name: 'openclaw', cwd: ident.cwd || undefined, source: 'extension' }),
    });
    const d = await r.json().catch(() => ({}));
    if (!d.ok || !d.agentKey) return null;
    recordSession({ ...ident, sessionKey: ident.sessionKey }, d.agentKey);
    try { console.log('[aiti-devtools-openclaw] 会话上线 ' + ident.sessionKey + ' → ' + d.agentKey); } catch {}
    return d.agentKey;
  } catch { return null; }
}

function dropSession(agentKey) {
  sessions.delete(agentKey); // 流靠空闲 60s 自然断；openStream 重连前查 Map 不在即停
}

const STREAM_IDLE_MS = 60000;
function openStream(agentKey, ident) {
  let retry = 2000;
  let stopped = false;
  const run = async () => {
    if (stopped || !sessions.has(agentKey)) return; // 会话已下线（session_end）→ 停止重连
    const ctrl = new AbortController();
    let idleTimer = null;
    const poke = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => { try { ctrl.abort(); } catch {} }, STREAM_IDLE_MS);
    };
    try {
      const resp = await fetch(base() + '/bridge/agent/sse?agentKey=' + encodeURIComponent(agentKey), {
        signal: ctrl.signal, headers: { Accept: 'text/event-stream' },
      });
      if (!resp.ok || !resp.body) throw new Error('SSE HTTP ' + resp.status);
      retry = 2000;
      const reader = resp.body.getReader();
      const decoder = new TextDecoder();
      let buf = '';
      poke();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        poke();
        buf += decoder.decode(value, { stream: true });
        let idx;
        while ((idx = buf.indexOf('\n\n')) >= 0) {
          const chunk = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          const line = chunk.split('\n').find((l) => l.startsWith('data:'));
          if (line) { try { onPush(ident, JSON.parse(line.slice(5).trim())); } catch {} }
        }
      }
    } catch {}
    if (idleTimer) clearTimeout(idleTimer);
    setTimeout(() => { if (!stopped) run(); }, retry);
    retry = Math.min(30000, retry * 2);
  };
  run();
}

/** 桥推送 → 会话注入：主路 chat.send（立即触发一轮）；失败才兑底 enqueueNextTurnInjection（下一轮可见）。
 *  ⚠ 两路不能同时成功——同一文本会重复进上下文（chat.send 的 prompt + enqueue 的 append_context）。 */
async function pushToSession(ident, text) {
  const api = state.api;
  // 主路：chat.send 立即触发（经插件路由获得 dispatch 作用域）
  let sent = false;
  try {
    const r = await fetch('http://127.0.0.1:' + state.gatewayPort + '/aiti-devtools-push', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aiti-token': state.routeToken, authorization: 'Bearer ' + state.gatewayToken },
      body: JSON.stringify({ sessionKey: ident.sessionKey, message: text }),
    });
    const d = await r.json().catch(() => ({}));
    if (d.ok) { sent = true; }
    else console.error('[aiti-devtools-openclaw] chat.send 失败：' + JSON.stringify(d).slice(0, 200));
  } catch (e) {
    try { console.error('[aiti-devtools-openclaw] chat.send 路由不可达', e && e.message); } catch {}
  }
  if (sent) return;
  // 兑底：下一轮注入（仅 chat.send 失败时）
  try {
    if (api && typeof api.session?.workflow?.enqueueNextTurnInjection === 'function') {
      await api.session.workflow.enqueueNextTurnInjection({ sessionKey: ident.sessionKey, text, placement: 'append_context' });
      try { console.log('[aiti-devtools-openclaw] chat.send 失败 → 已兑底 enqueue 下一轮注入'); } catch {}
    }
  } catch {}
}

function onPush(ident, m) {
  if (!m || typeof m !== 'object') return;
  let text = '';
  if (m.type === 'page_event') text = String(m.text || '');
  else if (m.type === 'agent_push') {
    const fd = (m.payload && m.payload.fromDevice) || null;
    if (m.kind === 'user_answer') text = '💬 你的交互请求有人作答（来自 aiti-devtools）：' + (m.text || '');
    else if (fd && fd.kind === 'agent') {
      const id = String(fd.id || fd.name || '?'); const nm = String(fd.name || id);
      text = '💬 session ' + (nm !== id ? nm + '（' + id + '）' : id) + ' 发来消息（来自 aiti-devtools）：' + (m.text || '');
    } else text = '💬 用户发来消息（来自 aiti-devtools）：' + (m.text || '');
  }
  if (!text) return;
  try { console.log('[aiti-devtools-openclaw] 推送 → 会话 ' + ident.sessionKey + '：' + text.slice(0, 120)); } catch {}
  // 推送到达 = 人刚操作过页面/AI 窗 → 顺手预取候选缓存（同步 bmw 展开用）
  if (ident && ident.sessionKey) {
    const k = agentKeyForSession(ident.sessionKey, null);
    if (k) refreshPickedCache(k);
  }
  pushToSession(ident, text);
}

/** 答复回传：agent 回复完成 → 已知 aiti 会话 → POST /bridge/agent/answer（AI 窗/页面实时显示）。
 *  只回传本插件记录过的会话（调过 aiti 工具），避免把钉钉等所有渠道回复灌进桥。 */
async function answerToBridge(agentKey, text) {
  try {
    const r = await fetch(base() + '/bridge/agent/answer', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ agentKey, text }),
    });
    const d = await r.json().catch(() => ({}));
    if (!d.ok) console.error('[aiti-devtools-openclaw] answer 回传失败：' + JSON.stringify(d).slice(0, 200));
    else console.log('[aiti-devtools-openclaw] 答复已回桥（' + String(text || '').slice(0, 60) + '…）');
  } catch (e) {
    try { console.error('[aiti-devtools-openclaw] answer 回传异常', e); } catch {}
  }
}

function agentKeyForSession(sessionKey, sessionId) {
  for (const [key, ident] of sessions) {
    if ((sessionKey && ident.sessionKey === sessionKey) || (!sessionKey && sessionId && ident.sessionId === sessionId)) return key;
  }
  return null;
}

// ---- 占位符改写（v0.6，core send-rewrite 语义的独立实现：无构建链依赖） ----
const PLACEHOLDER_RE = /[(?:元素|回答|错误|选择)d+]/g;
const LEGACY_TAG_RE = /[选择d+]/g;
/** 自实现 replaceTag（core 同语义：替换后清理多余空行） */
function replaceTag(text, tag, describe) {
  const out = text.split(tag).join(describe);
  return out.replace(/\n{3,}/g, '\n\n');
}
function stripOrphanTags(text) {
  return text.replace(PLACEHOLDER_RE, '').replace(/[ 	]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n');
}
function withSourceTag(text, pid, pageUrl) {
  if (!pid) return text;
  const tag = pageUrl ? ' [发自: ' + pid + ' · ' + pageUrl + '（aiti-*：pageId 参数用它）]' : ' [发自: ' + pid + '（aiti-*：pageId 参数用它）]';
  const re = /s*[发自: [^]]*]s*$/;
  return re.test(text) ? text.replace(re, tag) : text + tag;
}
/** 拉取候选（桥 GET /bridge/picked；依次试 agentKey → agentId → __all__）+ 页 URL */
async function fetchPickedAndUrl(agentKey) {
  try {
    const tries = [agentKey, 'openclaw', '__all__'];
    let cands = [];
    for (const k of tries) {
      const r = await fetch(base() + '/bridge/picked?agentKey=' + encodeURIComponent(k), { headers: { accept: 'application/json' } });
      const d = await r.json().catch(() => ({}));
      if (d.ok && Array.isArray(d.candidates) && d.candidates.length) {
        cands = d.candidates.filter((c) => c && typeof c.tag === 'string' && typeof c.describe === 'string');
        break;
      }
    }
    const pid = (cands.find((c) => c.pageId) || {}).pageId || null;
    let pageUrl = null;
    if (pid) {
      try {
        const r2 = await fetch(base() + '/bridge/sessions', { headers: { accept: 'application/json' } });
        const d2 = await r2.json().catch(() => []);
        const hit = (Array.isArray(d2) ? d2 : []).find((x) => x && x.pageId === pid);
        pageUrl = (hit && hit.url) || null;
      } catch {}
    }
    return { cands, pid, pageUrl };
  } catch { return { cands: [], pid: null, pageUrl: null }; }
}
/** 占位符改写主函数（rewriteMessage 同语义）：返回 {text, usedTags} */
function rewriteText(text, cands, pid, pageUrl) {
  let out = String(text || '');
  const usedTags = [];
  out = out.replace(LEGACY_TAG_RE, '');
  if (cands.length) {
    for (const c of cands) {
      if (c.tag && out.includes(c.tag)) {
        out = replaceTag(out, c.tag, c.describe || c.tag);
        usedTags.push(c.tag);
      }
    }
  }
  out = stripOrphanTags(out);
  return { text: withSourceTag(out, pid, pageUrl), usedTags };
}
async function notifyConsumed(tags, pid) {
  try {
    await fetch(base() + '/bridge/ai/event', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ event: 'aiti_consumed', payload: { tags, pid: pid || null, at: Date.now() } }),
    });
  } catch {}
}

/** 候选缓存（agentKey → {cands,pid,pageUrl}）：SSE 推送到达时预取；同步 bmw 展开用（不能 await） */
const pickedCache = new Map();
async function refreshPickedCache(agentKey) {
  const p = await fetchPickedAndUrl(agentKey);
  if (p.cands.length) pickedCache.set(agentKey, p);
  else pickedCache.delete(agentKey);
  return p;
}

/** AgentMessage.content → 纯文本（string 或 parts 数组） */
function extractText(content) {
  if (!content) return '';
  if (typeof content === 'string') return content.trim();
  if (Array.isArray(content)) return content.map((p) => (p && p.type === 'text' ? String(p.text || '') : '')).join('\n').trim();
  if (content.type === 'text') return String(content.text || '').trim();
  return '';
}

export default {
  name: 'aiti-devtools',
  register(api) {
    state.api = api;
    try {
      const cfg = (typeof api.getConfig === 'function' ? api.getConfig() : api.pluginConfig) || api.pluginConfig || {};
      if (cfg && typeof cfg.bridgeUrl === 'string' && cfg.bridgeUrl) state.bridgeUrl = cfg.bridgeUrl;
    } catch {}
    // gateway token（auth:'gateway' 路由的内部调用凭据）
    try {
      const t = api.config && api.config.gateway && api.config.gateway.auth && api.config.gateway.auth.token;
      if (typeof t === 'string' && t) state.gatewayToken = t;
    } catch {}
    // chat.send 触发路由（auth:'plugin'，挂 gateway 根路径；仅本插件内部调用，校验启动期随机 token）。
    // manifest contracts.gatewayMethodDispatch:['authenticated-request'] 授权 dispatchGatewayMethod。
    try {
      api.registerHttpRoute({
        path: '/aiti-devtools-push',
        auth: 'gateway',
        match: 'exact',
        gatewayRuntimeScopeSurface: 'write-default',
        async handler(req, res) {
          try {
            if (req.headers['x-aiti-token'] !== state.routeToken) { res.writeHead(403); res.end('{}'); return; }
            const chunks = [];
            for await (const c of req) chunks.push(c);
            const body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
            if (!body.sessionKey || !body.message) { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"ok":false,"error":"bad request"}'); return; }
            if (!dispatchGatewayMethod) {
              try { ({ dispatchGatewayMethod } = await import('openclaw/plugin-sdk/gateway-method-runtime')); } catch {}
            }
            if (!dispatchGatewayMethod) { res.writeHead(500, { 'content-type': 'application/json' }); res.end('{"ok":false,"error":"dispatchGatewayMethod unavailable"}'); return; }
            const r = await dispatchGatewayMethod('chat.send', { sessionKey: body.sessionKey, message: body.message, idempotencyKey: 'aiti-' + randomUUID() }, { expectFinal: true, timeoutMs: 15000 });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ ok: r.ok, error: r.error && r.error.message }));
          } catch (e) {
            try { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ ok: false, error: String((e && e.message) || e) })); } catch {}
          }
        },
      });
    } catch (e) { try { console.error('[aiti-devtools-openclaw] registerHttpRoute 失败', e); } catch {} }
    // 会话自动上线：新会话立即注册（cockpit 主动发消息有处可投）；typed hook 用 api.on。
    try {
      api.on('session_start', (event, ctx) => {
        try {
          const ident = {
            agentId: 'openclaw', // 桥侧统一身份（cockpit to:'openclaw' 可定向）
            ocAgentId: (ctx && ctx.agentId) || 'main',
            sessionId: (event && event.sessionId) || (ctx && ctx.sessionId) || '',
            sessionKey: (event && event.sessionKey) || (ctx && ctx.sessionKey) || '',
            cwd: '',
          };
          ensureRegistered(ident);
        } catch {}
      });
      api.on('session_end', (event, ctx) => {
        try {
          const sk = (event && (event.sessionKey || event.sessionId)) || (ctx && (ctx.sessionKey || ctx.sessionId));
          if (!sk) return;
          for (const [k, v] of [...sessions]) if (v.sessionKey === sk || v.sessionId === sk) dropSession(k);
        } catch {}
      });
    } catch (e) { try { console.error('[aiti-devtools-openclaw] session hooks 注册失败', e); } catch {} }
    // 占位符改写（v0.6）：user 消息落盘前展开。⚠ before_message_write 是同步 hook（async 返回值被忽略）
    // → 不能在 handler 里 await；候选已在 push 时预取缓存（pickedCache，SSE 推送自带候选时更新）。
    try {
      api.on('before_message_write', (event, ctx) => {
        try {
          const msg = event && event.message;
          if (!msg || msg.role !== 'user') return;
          const raw = extractText(msg.content);
          if (!raw) return;
          PLACEHOLDER_RE.lastIndex = 0;
          if (!PLACEHOLDER_RE.test(raw)) { PLACEHOLDER_RE.lastIndex = 0; return; }
          PLACEHOLDER_RE.lastIndex = 0;
          const sk = (ctx && ctx.sessionKey) || event.sessionKey || msg.sessionKey;
          const key = sk ? agentKeyForSession(sk, null) : null;
          const p = (key && pickedCache.get(key)) || pickedCache.get('__all__') || null;
          if (!p) return; // 无候选缓存（未收到过携带候选的推送/未预取）不改写
          // 只用与本文匹配的候选（桥 picked 全局键可能被其他宿主会话覆盖，跨会话候选不作数）
          const matched = p.cands.filter((c) => c && c.tag && raw.includes(c.tag));
          const pid = matched.length ? p.pid : null;
          const r = rewriteText(raw, matched, pid, p.pageUrl);
          if (r.text !== raw) {
            if (r.usedTags.length) notifyConsumed(r.usedTags, p.pid);
            try { console.log('[aiti-devtools-openclaw] 占位符展开（' + r.usedTags.join(',') + '）：' + raw.slice(0, 50) + ' → ' + r.text.slice(0, 80)); } catch {}
            const replaced = typeof msg.content === 'string' ? r.text
              : Array.isArray(msg.content) ? msg.content.map((blk) => (blk && blk.type === 'text' ? { ...blk, text: r.text } : blk)) : msg.content;
            return { message: { ...msg, content: replaced } };
          }
        } catch {}
      });
    } catch (e) { try { console.error('[aiti-devtools-openclaw] 占位符 hook 注册失败', e); } catch {} }
    // before_prompt_build：模型输入注入（prompt 无法直接替换，但 prependContext 会拼进模型 prompt——
    // composeModelPromptContext = prepend + prompt + append）。占位符在 transcript（bmw）已展开落盘；
    // 这里把「展开对照表」注入模型输入，双保险：模型看到完整描述 + 发自。
    try {
      api.on('before_prompt_build', async (event, ctx) => {
        try {
          try { console.log('[aiti-devtools-openclaw] before_prompt_build fired，prompt 前 40 字：' + String(event && event.prompt || '').slice(0, 40)); } catch {}
          const prompt = event && typeof event.prompt === 'string' ? event.prompt : '';
          PLACEHOLDER_RE.lastIndex = 0;
          const hasPh = PLACEHOLDER_RE.test(prompt);
          PLACEHOLDER_RE.lastIndex = 0;
          const lines = [
            '[aiti-devtools] 你接入页面调试工具集（aiti_*）：page_exec（CDP）/ page_snapshot / page_logs / page_network / user_confirm / user_pick_element 等。',
            '用户消息中的完整页面元素描述（含 [发自: pageId · url] 标注）来自目标页点选，pageId 参数用它；与页面交互前先 aiti_bridge_status 查在线页。',
          ];
          if (hasPh) {
            const sk = (ctx && ctx.sessionKey) || event.sessionKey || '';
            const key = sk && agentKeyForSession(sk, null);
            const p = key ? await fetchPickedAndUrl(key) : null;
            // 写入缓存：bpb 先于 bmw 触发（同步），此处 fetch 到的候选供同轮 bmw 展开使用
            if (key && p && p.cands.length) pickedCache.set(key, p);
            const cands = (p && p.cands) || [];
            const used = [];
            for (const c of cands) {
              PLACEHOLDER_RE.lastIndex = 0;
              if (c.tag && prompt.includes(c.tag)) used.push(c.tag + ' = ' + c.describe);
            }
            if (used.length) {
              lines.push('本轮用户消息占位符展开对照（以完整描述为准）：');
              lines.push(...used);
              if (p.pid) lines.push('[发自: ' + p.pid + (p.pageUrl ? ' · ' + p.pageUrl : '') + '（aiti-*：pageId 参数用它）]');
            }
          }
          return { prependSystemContext: lines.join('\n'), appendContext: hasPh ? undefined : undefined, prependContext: undefined };
        } catch { return undefined; }
      });
    } catch (e) { try { console.error('[aiti-devtools-openclaw] before_prompt_build 注册失败', e); } catch {} }
    // 答复回传：typed hook 必须用 api.on（registerHook 走 legacy 内部路径不会触发）。
    // before_agent_reply 仅在渠道投递路径触发（CLI/web 直答不触发），改用 before_message_write（每条消息落盘前，含 assistant 终稿；sessionKey 在第二参 ctx，event 上没有）。
    // user 消息同时兼作会话上线兑底（gateway 重启后已有会话不再发 session_start）。
    try {
      api.on('before_message_write', (event, ctx) => {
        try {
          const msg = event && event.message;
          if (!msg) return;
          const sk = (ctx && ctx.sessionKey) || event.sessionKey || msg.sessionKey;
          const sid = (ctx && ctx.sessionId) || event.sessionId || '';
          if (msg.role === 'user') {
            if (sk) ensureRegistered({ agentId: 'openclaw', ocAgentId: (ctx && ctx.agentId) || 'main', sessionId: sid, sessionKey: sk, cwd: '' });
            return;
          }
          if (msg.role !== 'assistant') return;
          const text = extractText(msg.content);
          if (!text) return;
          const key = agentKeyForSession(sk, null);
          if (!key) return; // 非 aiti 会话（未上线）不回传
          answerToBridge(key, text);
        } catch {}
      });
    } catch (e) { try { console.error('[aiti-devtools-openclaw] api.on(before_message_write) 注册失败', e); } catch {} }
    for (const t of TOOLS) {
      api.registerTool(
        (ctx) => ({
          name: t.ocName,
          description: t.description,
          parameters: t.inputSchema,
          async execute(_id, params) {
            // 身份：toolContext（可信运行时上下文）→ 桥会话（aiti_hello 可自行覆盖 agentId）
            const ident = {
              agentId: 'openclaw',
              sessionId: (ctx && ctx.sessionId) || ('oc_' + Date.now().toString(36)),
              sessionKey: (ctx && ctx.sessionKey) || '',
              cwd: (ctx && ctx.workspaceDir) || '',
            };
            const r = await callBridge(t.name, params ?? {}, ident);
            if (r.agentKey) recordSession(ident, r.agentKey);
            return {
              content: [{ type: 'text', text: r.text }],
              details: { tool: t.ocName, ok: r.ok, isError: !!r.isError },
            };
          },
        }),
        { name: t.ocName },
      );
    }
  },
};
