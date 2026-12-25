/**
 * aiti-session-draft · New Session Pad
 *
 * Pure client extension: keeps the "next new session" draft surface alive while
 * the user reads an old session. The draft itself is still the host's parked
 * `parked-new:<cwd>` slot (the single source of truth); this extension is only
 * an editable view over it:
 *   - float / right-panel / left-sidebar DockStack faces (aiti-float contract
 *     and the dock state machine);
 *   - minimize to a corner bar;
 *   - text + pasted/dropped screenshots, picked images and attachments
 *     (uploads land in .pi-attachments as @file mentions);
 *   - a "draft mode" feature (default on): on large screens the New-session
 *     action opens the pad (small screens always go to the normal page);
 *     off = the normal new-session page (explicit pad opens are unaffected);
 *   - auto-show (desktop widths) when a non-empty draft is left behind for an
 *     old session (host `pi-web.newSessionDraft` service notifications);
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
  name: "New Session Pad",
  icon: "icon.svg",
  client: "dist/aiti-session-draft.mjs",

  // Manageable in ExtMan (extension detail → Feature management) and mirrored by the
  // pad's own toolbar checkbox. Only the implicit New-session path reads it: the
  // explicit pad button, auto-show and every send/restore action stay unchanged.
  features: [
    {
      id: "draftMode",
      type: "boolean",
      label: "Open pad on New",
      group: "Mode",
      default: true,
      description: "The New-session button opens the New Session Pad by default on large screens (small screens always go to the normal new-session page). Off: New goes to the normal new-session page; the pad still opens from its own button.",
    },
  ],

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
        "ext.displayName": "新会话面板",
        "pad.title": "新会话面板",
        "pad.empty": "从会话里复制文字，或直接粘贴截图。",
        "pad.workspace": "工作区",
        "pad.target": "目标",
        "pad.options": "选项",
        "pad.home": "回首页",
        "pad.sendSwitch": "新建并切换",
        "pad.sendStay": "新建并继续",
        "pad.minimize": "最小化",
        "pad.discard": "丢弃内容",
        "pad.discardConfirm": "再点一次丢弃",
        "pad.close": "关闭",
        "pad.sent": "已在新会话发送",
        "pad.openSent": "打开会话",
        "pad.pasteHint": "Ctrl+V 或粘贴按钮粘贴文字或截图 · Ctrl+Enter 新建并继续 · Ctrl+Shift+Enter 新建并切换 · 回首页可改更多选项 · 选中内容后点新会话也会加入这里",
        "pad.addImage": "添加图片",
        "pad.attachFile": "添加附件",
        "pad.paste": "粘贴剪贴板",
        "pad.pasteBlocked": "读不到剪贴板，请在输入框里长按粘贴",
        "pad.imageSkipped": "部分图片超过 10 MB 或格式不支持，已跳过",
        "pad.uploadFailed": "附件上传失败：{message}",
        "pad.uploadNoTarget": "还没有目标目录，先选一个项目",
        "pad.draftMode": "新建时打开面板",
        "pad.draftModeHint": "新建会话默认打开新会话面板（仅大屏；小屏新建直接回到普通新会话页）；关闭后新建按钮回到普通新会话页，面板仍可手动打开",
        "pad.draftModeFailed": "无法保存该设置，请在 ExtMan 里修改",
        "pad.images": "图片",
        "pad.removeImage": "移除图片",
        "pad.previewImage": "预览图片",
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
        "pad.commandOnly": "以 / 或 ! 开头的内容请用回首页或新建并切换发送",
        "pad.noHost": "当前宿主不支持新会话面板接口，只保留本地显示。",
        "pad.dockRight": "右栏",
        "pad.dockSidebar": "左栏",
      },
      en: {
        "ext.displayName": "New Session Pad",
        "pad.title": "New Session Pad",
        "pad.empty": "Copy text from a session, or paste a screenshot.",
        "pad.workspace": "Workspace",
        "pad.target": "Target",
        "pad.options": "Options",
        "pad.home": "Home",
        "pad.sendSwitch": "Create & switch",
        "pad.sendStay": "Create & stay",
        "pad.minimize": "Minimize",
        "pad.discard": "Discard content",
        "pad.discardConfirm": "Click again to discard",
        "pad.close": "Close",
        "pad.sent": "Sent in a new session",
        "pad.openSent": "Open session",
        "pad.pasteHint": "Ctrl+V or the paste button for text or a screenshot · Ctrl+Enter creates & stays · Ctrl+Shift+Enter creates & switches · Home to change more options · Selecting content then New also lands here",
        "pad.addImage": "Add image",
        "pad.attachFile": "Attach file",
        "pad.paste": "Paste from clipboard",
        "pad.pasteBlocked": "Can't read the clipboard; long-press inside the input to paste",
        "pad.imageSkipped": "Some images were over 10 MB or unsupported and got skipped",
        "pad.uploadFailed": "Attachment upload failed: {message}",
        "pad.uploadNoTarget": "No target directory yet; pick a project first",
        "pad.draftMode": "Open pad on New",
        "pad.draftModeHint": "New session opens the New Session Pad by default on large screens (small screens go straight to the normal new-session page); off returns the New button to the normal new-session page (the pad still opens manually)",
        "pad.draftModeFailed": "Couldn't save this setting; change it in ExtMan",
        "pad.images": "Images",
        "pad.removeImage": "Remove image",
        "pad.previewImage": "Preview image",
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
        "pad.commandOnly": "Content starting with / or ! goes through the home page or create & switch",
        "pad.noHost": "This host has no New Session Pad API; showing local content only.",
        "pad.dockRight": "Right panel",
        "pad.dockSidebar": "Sidebar",
      },
    },
  },
};
