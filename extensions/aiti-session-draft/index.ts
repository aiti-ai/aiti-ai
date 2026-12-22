/**
 * aiti-session-draft · New Session Draft Pad
 *
 * Pure client extension: keeps the "next new session" draft surface alive while
 * the user reads an old session. The draft itself is still the host's parked
 * `parked-new:<cwd>` slot (the single source of truth); this extension is only
 * an editable view over it:
 *   - float / right-panel / left-sidebar DockStack faces (aiti-float contract
 *     and the dock state machine);
 *   - minimize to a corner bar;
 *   - text + pasted/dropped screenshots;
 *   - auto-show when a non-empty draft is left behind for an old session (host
 *     `pi-web.newSessionDraft` service notifications);
 *   - send / open-full-page run through host services, never around preparers
 *     or checks.
 *
 * Other extensions:
 *   - provides the client service `aiti-session-draft.pad`
 *     ({ add, open, getState, subscribe }); aiti-msg-smart's "new session"
 *     action prefers this pad.
 *   - consumes the host service `pi-web.newSessionDraft` (read/write/open/send).
 */
export default {
  id: "aiti-session-draft",
  name: "New Session Draft Pad",
  icon: "icon.svg",
  client: "dist/aiti-session-draft.mjs",

  ui: {
    // Static entries: they give the slot graph a lazy-load trigger and keep the
    // declared surface in sync with what the client registers (slot-declaration
    // gate). Rendering still comes from the client registration.
    dialogs: [{ id: "draft-pad", label: "i18n:pad.title" }],
    rightFileDock: [{ id: "draft-pad", label: "i18n:pad.title" }],
    sidebarExplorerDock: [{ id: "draft-pad", label: "i18n:pad.title" }],
    composerTools: [{ id: "draft-pad-open", label: "i18n:pad.title" }],
    i18n: {
      "zh-CN": {
        "ext.displayName": "新会话草稿台",
        "pad.title": "新会话草稿",
        "pad.empty": "从会话里复制文字，或直接粘贴截图。",
        "pad.target": "目标",
        "pad.options": "选项",
        "pad.home": "回首页",
        "pad.sendSwitch": "新建并切换",
        "pad.sendStay": "新建并继续",
        "pad.minimize": "最小化",
        "pad.discard": "丢弃草稿",
        "pad.discardConfirm": "再点一次丢弃",
        "pad.close": "关闭",
        "pad.sent": "已在新会话发送",
        "pad.openSent": "打开会话",
        "pad.pasteHint": "Ctrl+V 粘贴文字或截图 · Ctrl+Enter 新建并继续 · 回首页可改更多选项 · 选中内容后点新会话也会加入这里",
        "pad.images": "图片",
        "pad.removeImage": "移除图片",
        "pad.clearInput": "清空输入",
        "pad.count": "{images} 图 · {chars} 字",
        "pad.optModel": "模型 {value}",
        "pad.optReasoning": "reasoning {value}",
        "pad.optBackend": "后端 {value}",
        "pad.optTools": "工具 {value}",
        "pad.optPermission": "权限 {value}",
        "pad.optAgent": "Agent {value}",
        "pad.optionsHint": "模型/推理/权限 · 点此修改",
        "pad.delay": "定时发送",
        "pad.delayClear": "取消定时",
        "pad.scheduled": "已排定 {time}",
        "pad.delayNoSwitch": "定时发送不会立即创建会话，请用「新建并继续」",
        "pad.commandOnly": "以 / 或 ! 开头的草稿请用回首页或新建并切换发送",
        "pad.noHost": "当前宿主不支持草稿台接口，只保留本地显示。",
        "pad.dockRight": "右栏",
        "pad.dockSidebar": "左栏",
      },
      en: {
        "ext.displayName": "New Session Draft Pad",
        "pad.title": "New session draft",
        "pad.empty": "Copy text from a session, or paste a screenshot.",
        "pad.target": "Target",
        "pad.options": "Options",
        "pad.home": "Home",
        "pad.sendSwitch": "Create & switch",
        "pad.sendStay": "Create & stay",
        "pad.minimize": "Minimize",
        "pad.discard": "Discard draft",
        "pad.discardConfirm": "Click again to discard",
        "pad.close": "Close",
        "pad.sent": "Sent in a new session",
        "pad.openSent": "Open session",
        "pad.pasteHint": "Ctrl+V to paste text or a screenshot · Ctrl+Enter creates & stays · Home to change more options · Selecting content then New also lands here",
        "pad.images": "Images",
        "pad.removeImage": "Remove image",
        "pad.clearInput": "Clear input",
        "pad.count": "{images} img · {chars} chars",
        "pad.optModel": "Model {value}",
        "pad.optReasoning": "reasoning {value}",
        "pad.optBackend": "Backend {value}",
        "pad.optTools": "Tools {value}",
        "pad.optPermission": "Permission {value}",
        "pad.optAgent": "Agent {value}",
        "pad.optionsHint": "Model/reasoning/permission · click to change",
        "pad.delay": "Schedule send",
        "pad.delayClear": "Clear schedule",
        "pad.scheduled": "Scheduled {time}",
        "pad.delayNoSwitch": "A scheduled send creates the session later; use Create & stay",
        "pad.commandOnly": "A draft starting with / or ! goes through the home page or create & switch",
        "pad.noHost": "This host has no draft-pad API; showing local content only.",
        "pad.dockRight": "Right panel",
        "pad.dockSidebar": "Sidebar",
      },
    },
  },
};
