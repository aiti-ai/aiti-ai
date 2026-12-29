/**
 * aiti-secret-vault client — management dialog (zero-build, host h()/useState).
 *
 * Two tabs:
 *   Vault     aliases + metadata, add/rotate (masked value field), reveal, delete,
 *             lock/unlock, unlock-mode switch (keyfile ↔ OS keychain)
 *   Sessions  zero-value session records (landing mode + mounted alias names)
 *
 * The value never goes to the AI: it travels browser → local pi-web server →
 * encrypted vault. The AI button / extman button are injected by the host
 * dialog layer (never hand-written here).
 */
let _ctx = null;
function __setCtx(ctx) { _ctx = ctx; }
function c(name) { return _ctx?.[name] ?? function () { return undefined; }; }
function t(k) { var fn = _ctx && _ctx.t; return typeof fn === "function" ? fn(k) : k; }
function h(type) { return c("h").apply(null, arguments); }
function useState(init) { return c("useState")(init); }
function useEffect(fn, deps) { return c("useEffect")(fn, deps); }
function apiUrl(p) { var fn = _ctx?.apiUrl; return typeof fn === "function" ? fn(p) : p; }
var API = function (p) { return apiUrl("/api/extensions/aiti-secret-vault" + p); };

var SV_KEY = "aiti-secret-vault:panel";
var localOpen = false;
function floatApi() {
  var a = typeof window !== "undefined" ? window.__piweFloat : null;
  return a && typeof a.present === "function" ? a : null;
}
function isOpen() {
  var a = floatApi();
  return a ? (a.presented(SV_KEY) || "closed") !== "closed" : localOpen;
}
function setOpen(v) {
  var a = floatApi();
  if (a) { a.present(SV_KEY, v ? "open" : "close"); return; }
  localOpen = v;
  try { window.dispatchEvent(new Event("piwe-float-present-change")); } catch (e) {}
}

var ICONS = {
  key: ["M21 2l-2 2", "M15.5 8.5 19 12", "M10.5 13.5a5.5 5.5 0 1 1-8 8 5.5 5.5 0 0 1 8-8z", "M11 12l4-4"],
  x: ["M18 6 6 18", "m6 6 12 12"],
  eye: ["M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7-10-7-10-7z", "M12 9a3 3 0 1 0 0 6 3 3 0 0 0 0-6z"],
  copy: ["M9 9h10a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H9a2 2 0 0 1-2-2V11a2 2 0 0 1 2-2z", "M5 15V5a2 2 0 0 1 2-2h10"],
  lock: ["M5 11h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z", "M7 11V7a5 5 0 0 1 10 0v4"],
  unlock: ["M5 11h14a2 2 0 0 1 2 2v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-6a2 2 0 0 1 2-2z", "M7 11V7a5 5 0 0 1 9.6-1.9"],
  refresh: ["M23 4v6h-6", "M1 20v-6h6", "M3.5 9a9 9 0 0 1 14.8-3.4L23 10", "M1 14l4.7 4.4A9 9 0 0 0 20.5 15"],
  swap: ["M8 3 4 7l4 4", "M4 7h16", "M16 21l4-4-4-4", "M20 17H4"],
};
function Ic(size, paths) {
  return h("svg", { width: size, height: size, viewBox: "0 0 24 24", fill: "none", stroke: "currentColor",
    strokeWidth: 2, strokeLinecap: "round", strokeLinejoin: "round", "aria-hidden": "true" },
    paths.map(function (d, i) { return h("path", { key: i, d: d }); }));
}

// Panel box. aiti-float owns left/top/width/height (it centers the panel on first open
// and keeps a dragged position afterwards), so these declarations are the no-float
// fallback and must center themselves: inset 0 + margin auto + an explicit size.
var dlgRoot = { position: "fixed", inset: 0, margin: "auto", width: "min(760px, 94vw)", height: "min(560px, 88vh)",
  background: "var(--bg,#fff)", color: "var(--text,#1a1a1a)", boxSizing: "border-box",
  border: "1px solid var(--border,#ddd)", borderRadius: 10, boxShadow: "0 18px 50px rgba(0,0,0,.25)",
  display: "flex", flexDirection: "column", overflow: "hidden", fontSize: 12.5 };

/** Small-screen breakpoint: the float contract's own value (data-ext-float-full uses the same
 *  `(max-width: 640px)`). Used for INNER layout only — the panel's small-screen fullscreen mode
 *  is aiti-float's job and is never re-implemented here. */
var SMALL_MQ = "(max-width: 640px)";
/** Live small-screen flag (matchMedia change events only — no polling, no resize timers). */
function useIsSmall() {
  var s = useState(typeof window !== "undefined" && !!window.matchMedia && window.matchMedia(SMALL_MQ).matches);
  useEffect(function () {
    if (typeof window === "undefined" || !window.matchMedia) return;
    var mq = window.matchMedia(SMALL_MQ);
    var onChange = function () { s[1](mq.matches); };
    mq.addEventListener("change", onChange);
    return function () { mq.removeEventListener("change", onChange); };
  }, []);
  return s[0];
}
// column/row gaps instead of the `gap` shorthand: the small-screen variant only overrides
// rowGap, and mixing a shorthand with a longhand across renders makes React drop the value.
var headStyle = { display: "flex", alignItems: "center", columnGap: 8, rowGap: 8, padding: "8px 12px", borderBottom: "1px solid var(--border,#ddd)" };
var btn = function (bg, color) { return { padding: "4px 10px", borderRadius: 6, fontSize: 12, cursor: "pointer",
  background: bg, border: "1px solid var(--border,#ddd)", color: color }; };
var inputStyle = { padding: "5px 8px", borderRadius: 6, fontSize: 12.5, border: "1px solid var(--border,#ddd)",
  background: "var(--bg)", color: "var(--text)", width: "100%", boxSizing: "border-box" };
var tdStyle = { padding: "4px 8px", borderBottom: "1px solid var(--border,#eee)", verticalAlign: "top", fontSize: 11.5 };
var thStyle = { textAlign: "left", padding: "4px 8px", borderBottom: "1px solid var(--border,#ddd)", color: "var(--text-muted)", fontWeight: 600 };
var thSortStyle = Object.assign({}, thStyle, { cursor: "pointer", userSelect: "none", whiteSpace: "nowrap" });

/** Local-time "YYYY-MM-DD HH:mm" from an ISO string; missing/invalid stays empty. */
function fmtTime(v) {
  if (!v) return "";
  var d = new Date(v);
  if (isNaN(d.getTime())) return String(v);
  var p = function (n) { return (n < 10 ? "0" : "") + n; };
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

/** Clickable sortable header cell (▲/▼ arrow, ↕ hint when inactive). */
function SortTh(props) {
  var active = props.sort.key === props.col;
  var arrow = active ? (props.sort.dir === "asc" ? "▲" : "▼") : "↕";
  return h("th", { key: props.col, onClick: function () { props.onSort(props.col); }, title: t("sv.sort.title"), style: thSortStyle },
    props.label,
    h("span", { style: { fontSize: 9, marginLeft: 3, opacity: active ? 0.95 : 0.4 } }, arrow));
}
/** New column: take the column's default direction (time columns sort desc first). */
function flipSort(s, col) {
  if (s.key === col) return { key: col, dir: s.dir === "asc" ? "desc" : "asc" };
  return { key: col, dir: col === "updated" ? "desc" : "asc" };
}

/**
 * FNV-1a 32-bit over UTF-16 code units — the placeholder digest of
 * @aiti-ai/secret-mask-core (hash.ts). Duplicated on purpose: the client must work
 * against whatever core version is installed in the shared root (a server-side
 * helper would need a published core bump first). test/search-token.test.mjs pins
 * parity with the core implementation.
 */
function fnv1a(s) {
  var h = 0x811c9dc5;
  for (var i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** Stable vault token for an alias — exactly what `/vault get` prints and what vault_get returns. */
function vaultToken(alias) {
  return "rsec_" + fnv1a("vault:" + String(alias == null ? "" : alias)).slice(0, 8);
}

/** Everything the vault search box may hit for one entry (values are never fetched). */
function entryHaystack(e) {
  return [e.alias || "", e.desc || "", (e.tags || []).join(" "), e.scope || "", vaultToken(e.alias)].join(" ").toLowerCase();
}

/**
 * Vault search filter: alias / description / tags / scope plus the masked token.
 * A pasted token — bare, or embedded in a longer line such as an Authorization
 * header — resolves back to its alias (the token is derived from the alias), and
 * the legacy v1 `[REDACTED:alias]` form is accepted too. So "I saw this token in
 * the chat, which secret is it?" is one paste away.
 */
function filterVaultEntries(entries, query) {
  var list = Array.isArray(entries) ? entries : [];
  var q = String(query == null ? "" : query).trim().toLowerCase();
  if (!q) return list;
  var tokenHit = /rsec_[0-9a-f]{2,8}/i.exec(q);
  var tokenFrag = tokenHit ? tokenHit[0].toLowerCase() : "";
  var legacyHit = /\[redacted:([a-z0-9_.-]{1,64})/i.exec(q);
  var legacyAlias = legacyHit ? legacyHit[1].toLowerCase() : "";
  return list.filter(function (e) {
    if (entryHaystack(e).indexOf(q) >= 0) return true; // alias/desc/tags/scope or the full token
    if (tokenFrag) return vaultToken(e.alias).toLowerCase().indexOf(tokenFrag) === 0; // partial token
    if (legacyAlias) return String(e.alias || "").toLowerCase().indexOf(legacyAlias) === 0;
    return false;
  });
}

/** Sort rows by a getter map; empty values always sink to the bottom. */
function sortRows(rows, sort, getters) {
  var get = getters[sort.key];
  if (!get) return rows;
  var dir = sort.dir === "asc" ? 1 : -1;
  return rows.slice().sort(function (a, b) {
    var va = get(a), vb = get(b);
    var ea = va == null || va === "", eb = vb == null || vb === "";
    if (ea || eb) return ea && eb ? 0 : (ea ? 1 : -1);
    var d = typeof va === "number" && typeof vb === "number"
      ? va - vb
      : String(va).localeCompare(String(vb), undefined, { sensitivity: "base", numeric: true });
    return d * dir;
  });
}

// ---------------------------------------------------------------------------
// Float-ready dialog shell
// ---------------------------------------------------------------------------
// Every dialog in this extension is a real modal (mask + panel) and the PANEL root
// carries the aiti-float contract, so the dialog is centered on open, draggable by its
// title row, resizable, and fills the viewport on small screens (<=640px). Without
// aiti-float the mask's flex box keeps it centered and the panel's own width/max-height
// keep it inside the viewport — no dialog is ever left unpositioned.
//   · keepmask="1" → the mask keeps blocking: an open secret must not be click-through;
//     clicking the mask closes through the same path as ✕/Esc.
//   · persist="0"  → one-shot dialogs never restore an old position (each open centers).
//   · max="0"      → no maximize button (they are autoh + capped already).
// The mask sits at 2147483000, above the floating vault panel (~3001), so a dialog
// always stacks over the panel without relying on the browser top layer.
var DIALOG_Z = 2147483000;

/** Open svDialog instances, oldest first: only the topmost responds to keys. */
var svDialogStack = [];
function isTopSvDialog(d) {
  return svDialogStack.length > 0 && svDialogStack[svDialogStack.length - 1] === d;
}
function dropSvDialog(d) {
  var i = svDialogStack.indexOf(d);
  if (i >= 0) svDialogStack.splice(i, 1);
}

function svDialog(opts) {
  var w = opts.w || 520;
  var mask = document.createElement("div");
  mask.setAttribute("data-sv-dialog", "1");
  mask.style.cssText = "position:fixed;inset:0;z-index:" + DIALOG_Z + ";background:rgba(0,0,0,.32);" +
    "display:flex;align-items:center;justify-content:center;padding:12px;box-sizing:border-box;";
  var panel = document.createElement("div");
  panel.setAttribute("data-ext-float", "1");
  panel.setAttribute("data-ext-float-key", opts.key);
  panel.setAttribute("data-ext-float-w", String(w));
  panel.setAttribute("data-ext-float-autoh", "1");
  panel.setAttribute("data-ext-float-full", "1");
  panel.setAttribute("data-ext-float-max", "0");
  panel.setAttribute("data-ext-float-persist", "0");
  panel.setAttribute("data-ext-float-keepmask", "1");
  // The mask blocks pointer input, so keyboard focus must come along or the user would
  // keep typing into the composer behind the modal.
  panel.setAttribute("role", "dialog");
  panel.setAttribute("aria-modal", "true");
  panel.tabIndex = -1;
  panel.style.cssText = "width:" + w + "px;max-width:100%;max-height:calc(100vh - 24px);max-height:calc(100dvh - 24px);box-sizing:border-box;" +
    "display:flex;flex-direction:column;overflow:hidden;font-family:inherit;font-size:13px;" +
    "color:var(--text,#1a1a1a);background:var(--bg-panel,var(--bg,#fff));border:1px solid var(--border,#ddd);" +
    "border-radius:12px;box-shadow:0 18px 50px rgba(0,0,0,.25);";
  // Title row = float drag handle (first child); body scrolls; footer stays put.
  var head = document.createElement("div");
  head.style.cssText = "display:flex;align-items:center;gap:8px;padding:14px 16px 0;flex:0 0 auto;";
  var body = document.createElement("div");
  body.style.cssText = "flex:1 1 auto;min-height:0;overflow:auto;padding:10px 16px 0;";
  var foot = document.createElement("div");
  foot.style.cssText = "display:flex;gap:8px;justify-content:flex-end;flex-wrap:wrap;padding:14px 16px;flex:0 0 auto;";
  panel.appendChild(head);
  panel.appendChild(body);
  panel.appendChild(foot);
  mask.appendChild(panel);

  var closed = false;
  var prevFocus = typeof document !== "undefined" ? document.activeElement : null;
  var self = { close: null };
  function onKey(e) {
    if (!e || e.key !== "Escape") return;
    // Only the topmost dialog answers Escape; stacked dialogs stay open.
    if (!isTopSvDialog(self)) return;
    // Stop the key here so no background dialog/hotkey sees it, even while the IME
    // is composing (an Escape that cancels composition must not close the dialog).
    try { e.stopPropagation(); } catch (x) {}
    try { if (typeof e.stopImmediatePropagation === "function") e.stopImmediatePropagation(); } catch (x) {}
    if (e.isComposing || e.keyCode === 229) return;
    try { e.preventDefault(); } catch (x) {}
    close("cancel");
  }
  function close(v) {
    if (closed) return;
    closed = true;
    dropSvDialog(self);
    try { document.removeEventListener("keydown", onKey, true); } catch (e) {}
    try { mask.remove(); } catch (e) {}
    try {
      if (prevFocus && prevFocus.isConnected !== false && typeof prevFocus.focus === "function") prevFocus.focus();
    } catch (e) {}
    if (opts.onClose) { try { opts.onClose(v); } catch (e) {} }
  }
  mask.addEventListener("click", function (e) { if (e.target === mask) close("cancel"); });
  try { document.addEventListener("keydown", onKey, true); } catch (e) {}
  document.body.appendChild(mask);
  svDialogStack.push(self);
  try { panel.focus(); } catch (e) {}
  self.close = close;
  return { mask: mask, panel: panel, head: head, body: body, foot: foot, close: close };
}

/** Dialog button (raw DOM, so it keeps the extension's own visual language). */
function svDialogBtn(label, opts, on) {
  var primary = !!(opts && opts.primary);
  var danger = !!(opts && opts.danger);
  var b = document.createElement("button");
  b.setAttribute("type", "button");
  b.textContent = label;
  b.style.cssText = "padding:6px 14px;border-radius:6px;font-size:13px;cursor:pointer;font-family:inherit;" +
    (primary
      ? "background:" + (danger ? "var(--danger,#ef4444)" : "var(--accent,#2563eb)") + ";border:1px solid transparent;color:#fff;font-weight:600;"
      : "background:var(--bg-hover,#f0f0f2);border:1px solid var(--border,#ddd);color:var(--text,#1a1a1a);");
  b.addEventListener("click", on);
  return b;
}

/** Title text + ✕ (the ✕ is what aiti-float's small-screen back-dismiss binds to). */
function svDialogTitle(dialog, text, onClose) {
  var title = document.createElement("div");
  title.textContent = text;
  title.style.cssText = "flex:1;min-width:0;font-size:15px;font-weight:700;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;";
  dialog.head.appendChild(title);
  try { dialog.panel.setAttribute("aria-label", text); } catch (e) {}
  if (onClose) {
    var x = document.createElement("button");
    x.setAttribute("type", "button");
    x.setAttribute("data-modal-esc-close", "1");
    x.textContent = "×";
    x.setAttribute("aria-label", t("sv.close"));
    x.title = t("sv.close");
    x.style.cssText = "background:none;border:none;cursor:pointer;font-size:18px;line-height:1;" +
      "color:var(--text-muted,#9a9aa4);padding:2px 6px;flex-shrink:0;";
    x.addEventListener("click", onClose);
    dialog.head.appendChild(x);
  }
  return title;
}

/** True modal confirm (float-adapted). Resolves false on ✕ / mask click / Esc. */
function svConfirm(message, opts) {
  return new Promise(function (resolve) {
    var settled = false;
    var finish = function (ok) { if (settled) return; settled = true; resolve(!!ok); };
    var d = svDialog({
      key: "aiti-secret-vault:confirm", w: 440,
      onClose: function (v) { finish(v === "ok"); },
    });
    svDialogTitle(d, (opts && opts.title) || t("sv.mode"), function () { d.close("cancel"); });
    var msg = document.createElement("div");
    msg.textContent = message;
    msg.style.cssText = "line-height:1.55;white-space:pre-wrap;word-break:break-word;";
    d.body.appendChild(msg);
    d.foot.appendChild(svDialogBtn(t("sv.cancel"), {}, function () { d.close("cancel"); }));
    d.foot.appendChild(svDialogBtn(t("sv.confirm"), { primary: true, danger: !!(opts && opts.danger) },
      function () { d.close("ok"); }));
  });
}

// Reveal dialog — plaintext value; centered, draggable, small-screen full.
function revealDialog(data, flash) {
  var d = svDialog({ key: "aiti-secret-vault:reveal", w: 620 });
  svDialogTitle(d, t("sv.reveal.title") + " · " + data.alias, function () { d.close("close"); });
  if (data.weak) {
    var w = document.createElement("span");
    w.textContent = "⚠ " + t("sv.weak");
    w.style.cssText = "color:var(--danger,#ef4444);font-size:12px;font-weight:600;white-space:nowrap;";
    d.head.appendChild(w);
  }

  var hint = document.createElement("div");
  hint.textContent = t("sv.reveal.hint");
  hint.style.cssText = "color:var(--text-muted,#9a9aa4);font-size:11.5px;margin-bottom:10px;line-height:1.5;";
  d.body.appendChild(hint);

  var code = document.createElement("code");
  code.textContent = String(data.value);
  code.style.cssText = "display:block;font-family:var(--font-mono,ui-monospace,monospace);font-size:12.5px;word-break:break-all;white-space:pre-wrap;" +
    "background:var(--bg-hover,#f0f0f2);border:1px solid var(--border,#ddd);border-radius:8px;padding:10px 12px;";
  d.body.appendChild(code);

  d.foot.appendChild(svDialogBtn(t("sv.copy"), {}, function () {
    try { navigator.clipboard.writeText(String(data.value)); if (flash) flash("ok", t("sv.copied")); } catch (e) {}
  }));
  d.foot.appendChild(svDialogBtn(t("sv.close"), { primary: true }, function () { d.close("close"); }));
}

function useFlash() {
  var s = useState(null);
  return [s[0], function (kind, text) { s[1]({ kind: kind, text: text }); }];
}

/** Icon-only square button (label lives in title/aria-label). */
function IconBtn(props) {
  return h("button", { onClick: props.onClick, title: props.label, "aria-label": props.label, disabled: props.disabled,
    style: { display: "flex", alignItems: "center", justifyContent: "center", width: 30, height: 30, flexShrink: 0,
      borderRadius: 6, cursor: props.disabled ? "default" : "pointer", opacity: props.disabled ? 0.45 : 1,
      background: "var(--bg)", color: "var(--text)", border: "1px solid var(--border,#ddd)" } },
    Ic(15, props.icon));
}

/**
 * Footer actions, bottom-left: lock/unlock, refresh and the unlock-mode switch. Icons
 * only — the top of the panel stays a pure status + list surface (on a phone the old
 * text buttons ate a full row above the table).
 */
function VaultActions(props) {
  var st = props.status || {};
  var small = !!props.small;
  var fl = props.flash;
  var [targetMode, setTargetMode] = useState(st.mode || "keyfile");
  // Status arrives after the first render: follow it when it does, so a mode switch
  // does not leave the select pointing at the previous mode.
  useEffect(function () { if (st.mode) setTargetMode(st.mode); }, [st.mode]);

  function lockToggle() {
    var path = st.locked ? "/unlock" : "/lock";
    fetch(API(path), { method: "POST" }).then(function (r) { return r.json(); }).then(function (d) {
      if (d.ok) props.reload(); else fl("err", t("sv.failed") + " " + (d.error || ""));
    });
  }
  function switchMode() {
    if (targetMode === st.mode) return;
    // Float-adapted confirm (never window.confirm: native dialogs are unstyleable, not
    // movable and block the main thread).
    svConfirm(t("sv.mode.confirm"), { title: t("sv.mode") + " → " + targetMode, danger: true }).then(function (ok) {
      if (!ok) return;
      fetch(API("/mode"), { method: "POST", headers: { "content-type": "application/json" },
        body: JSON.stringify({ mode: targetMode }) })
        .then(function (r) { return r.json(); })
        .then(function (d) {
          if (!d.ok) { fl("err", t("sv.failed") + " " + (d.error || "")); return; }
          fl("ok", t("sv.mode") + " → " + targetMode + " (" + d.result.files + " file(s))");
          props.reload();
        });
    });
  }

  return h("div", { style: { display: "flex", alignItems: "center", flexWrap: "wrap", columnGap: 6, rowGap: 6, flexShrink: 0,
    padding: small ? "6px 8px" : "6px 12px", borderTop: "1px solid var(--border,#ddd)", background: "var(--bg,#fff)" } },
    IconBtn({ icon: st.locked ? ICONS.unlock : ICONS.lock, label: st.locked ? t("sv.unlock") : t("sv.lock"), onClick: lockToggle }),
    IconBtn({ icon: ICONS.refresh, label: t("sv.refresh"), onClick: props.reload }),
    h("span", { style: { width: 1, height: 18, background: "var(--border,#ddd)", margin: "0 4px" } }),
    h("span", { style: { display: "flex", alignItems: "center", color: "var(--text-muted)" }, title: t("sv.mode") }, Ic(14, ICONS.key)),
    h("select", { value: targetMode, "aria-label": t("sv.mode"), title: t("sv.mode"),
      onChange: function (e) { setTargetMode(e.target.value); },
      style: { padding: "4px 6px", borderRadius: 6, fontSize: 12, border: "1px solid var(--border,#ddd)",
        background: "var(--bg)", color: "var(--text)", maxWidth: small ? 140 : 200 } },
      h("option", { value: "keyfile" }, t("sv.mode.keyfile")),
      h("option", { value: "keychain" }, t("sv.mode.keychain"))),
    IconBtn({ icon: ICONS.swap, label: t("sv.mode.switch"), onClick: switchMode, disabled: targetMode === st.mode }));
}

function VaultTab(props) {
  var st = props.status || {};
  var entries = props.entries || [];
  var fl = props.flash;
  var small = !!props.small;
  // Narrow screens: tighter cells + a horizontal scroll shell (below) so the action
  // column never gets pushed off-screen by long aliases/descriptions.
  var cell = small ? Object.assign({}, tdStyle, { padding: "3px 6px" }) : tdStyle;
  var [alias, setAlias] = useState("");
  var [desc, setDesc] = useState("");
  var [tags, setTags] = useState("");
  var [value, setValue] = useState("");
  var [project, setProject] = useState(false);
  // Add/rotate form starts collapsed — the entry list stays above the fold,
  // especially on narrow screens where the four inputs eat the whole viewport.
  var [formOpen, setFormOpen] = useState(false);
  var [sort, setSort] = useState({ key: "updated", dir: "desc" });
  var [pendingDelete, setPendingDelete] = useState("");
  var [busy, setBusy] = useState(false);
  // Search accepts the masked token as well as alias/desc/tags: a token seen in the
  // chat is the one thing a user can copy — it must lead back to the alias.
  var [search, setSearch] = useState("");

  function save() {
    if (!alias.trim() || !value) { fl("err", t("sv.alias") + " / " + t("sv.value")); return; }
    setBusy(true);
    fetch(API("/entries"), { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ alias: alias.trim(), value: value, desc: desc.trim(), tags: tags, project: project }) })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        setBusy(false);
        if (!d.ok) { fl("err", t("sv.failed") + " " + (d.error || "")); return; }
        setAlias(""); setDesc(""); setTags(""); setValue("");
        setFormOpen(false); // done — collapse so the list is visible again
        if (d.warning) fl("warn", t("sv.saved") + " · " + d.result.alias + " — " + d.warning);
        else fl("ok", t("sv.saved") + " · " + d.result.alias + " v" + d.result.version);
        props.reload();
      })
      .catch(function (e) { setBusy(false); fl("err", t("sv.failed") + " " + String(e)); });
  }
  function reveal(a) {
    fetch(API("/entries/" + encodeURIComponent(a) + "/reveal"), { method: "POST" })
      .then(function (r) { return r.json(); })
      .then(function (d) { if (d.ok) revealDialog(d, fl); else fl("err", t("sv.failed") + " " + (d.error || "")); });
  }
  function remove(a) {
    if (pendingDelete !== a) { setPendingDelete(a); return; }
    setPendingDelete("");
    fetch(API("/entries/" + encodeURIComponent(a)), { method: "DELETE" })
      .then(function (r) { return r.json(); })
      .then(function (d) {
        if (!d.ok) { fl("err", t("sv.failed") + " " + (d.error || "")); return; }
        fl("ok", t("sv.removed") + " · " + a);
        props.reload();
      });
  }
  var statusLine = h("div", { style: { display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center", fontSize: 11.5, color: "var(--text-muted)" } },
    h("span", null, (st.locked ? "🔒 " + t("sv.locked") : "🔓 " + t("sv.unlocked"))),
    h("span", null, t("sv.entries") + ": " + (props.entries ? props.entries.length : 0)),
    st.weakEntries ? h("span", { style: { color: "var(--danger,#ef4444)" } }, "⚠ " + t("sv.weakCount") + ": " + st.weakEntries) : null,
    h("span", null, t("sv.mode") + ": " + (st.mode || "keyfile")),
    h("span", null, t("sv.keychain") + ": " + (st.keychainBackend || "-")));

  var addToggle = h("div", { style: { display: "flex", marginTop: 8 } },
    h("button", { style: btn("var(--bg)"), onClick: function () { setFormOpen(!formOpen); },
      "aria-expanded": formOpen }, (formOpen ? "− " : "＋ ") + t("sv.add")));
  var form = !formOpen ? null : h("div", { style: { border: "1px solid var(--border,#ddd)", borderRadius: 8, padding: 10, marginTop: 6 } },
    h("div", { style: { display: "grid", gridTemplateColumns: small ? "minmax(0, 1fr)" : "1fr 1fr", gap: 6 } },
      h("input", { style: inputStyle, placeholder: t("sv.alias"), value: alias, onChange: function (e) { setAlias(e.target.value); } }),
      h("input", { style: inputStyle, placeholder: t("sv.desc"), value: desc, onChange: function (e) { setDesc(e.target.value); } }),
      h("input", { style: inputStyle, placeholder: t("sv.tags"), value: tags, onChange: function (e) { setTags(e.target.value); } }),
      h("input", { style: inputStyle, type: "password", placeholder: t("sv.value"), value: value, autoComplete: "new-password",
        onChange: function (e) { setValue(e.target.value); } })),
    h("div", { style: { display: "flex", alignItems: "center", gap: 10, marginTop: 6 } },
      h("label", { style: { display: "flex", alignItems: "center", gap: 4, fontSize: 11.5, color: "var(--text-muted)" } },
        h("input", { type: "checkbox", checked: project, onChange: function (e) { setProject(e.target.checked); } }), t("sv.project")),
      h("span", { style: { flex: 1 } }),
      h("button", { style: btn("var(--accent,#2563eb)", "#fff"), onClick: save, disabled: busy }, t("sv.add"))));

  // Time cell: updated is always shown (lastUsedAt alone used to leave rows
  // blank); full created/updated/used history lives in the tooltip.
  function timeCell(e) {
    var tip = t("sv.created") + " " + (fmtTime(e.createdAt) || "-") + "\n" + t("sv.updated") + " " + (fmtTime(e.updatedAt) || "-");
    if (e.lastUsedAt) tip += "\n" + t("sv.used") + " " + fmtTime(e.lastUsedAt) + (e.lastUsedSession ? " · " + String(e.lastUsedSession).slice(0, 8) : "");
    return h("td", { style: cell, title: tip },
      h("div", null, fmtTime(e.updatedAt) || "—"),
      e.lastUsedAt ? h("div", { style: { fontSize: 10, color: "var(--text-muted)" } }, "↗ " + t("sv.used") + " " + fmtTime(e.lastUsedAt)) : null);
  }

  var vaultGetters = {
    alias: function (e) { return e.alias || ""; },
    desc: function (e) { return e.desc || ""; },
    tags: function (e) { return (e.tags || []).join(", "); },
    version: function (e) { return Number(e.version) || 0; },
    // latest activity wins: max(updatedAt, lastUsedAt), ISO strings compare lexically
    updated: function (e) {
      var cands = [e.updatedAt, e.lastUsedAt].filter(Boolean).sort();
      return cands.length ? cands[cands.length - 1] : "";
    },
  };
  function toggleSort(col) { setSort(function (s) { return flipSort(s, col); }); }
  var filtered = filterVaultEntries(entries, search);
  var sorted = sortRows(filtered, sort, vaultGetters);

  var searchRow = entries.length === 0 ? null : h("div", { style: { display: "flex", alignItems: "center", columnGap: 6, marginTop: 8 } },
    h("div", { style: { flex: "1 1 auto", position: "relative" } },
      h("input", { style: Object.assign({}, inputStyle, { paddingRight: 28 }), value: search, placeholder: t("sv.search"),
        onChange: function (e) { setSearch(e.target.value); }, "aria-label": t("sv.search") }),
      search ? h("button", { onClick: function () { setSearch(""); }, title: t("sv.search.clear"), "aria-label": t("sv.search.clear"),
        style: { position: "absolute", right: 4, top: "50%", transform: "translateY(-50%)", display: "flex",
          background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)", padding: 2 } }, Ic(12, ICONS.x)) : null),
    h("span", { title: t("sv.search.countTitle"), style: { fontSize: 11, color: "var(--text-muted)", whiteSpace: "nowrap" } },
      filtered.length + " / " + entries.length));

  var rows = entries.length === 0
    ? h("div", { style: { padding: "18px 0", textAlign: "center", color: "var(--text-muted)" } }, t("sv.empty"))
    : filtered.length === 0
    ? h("div", { style: { padding: "18px 0", textAlign: "center", color: "var(--text-muted)" } }, t("sv.search.none"))
    : h("div", { style: { overflowX: "auto", WebkitOverflowScrolling: "touch", marginTop: 8 } },
        h("table", { style: { width: "100%", borderCollapse: "collapse", minWidth: small ? 560 : 0 } },
          h("thead", null, h("tr", null,
            SortTh({ col: "alias", label: t("sv.alias"), sort: sort, onSort: toggleSort }),
            SortTh({ col: "desc", label: t("sv.desc"), sort: sort, onSort: toggleSort }),
            SortTh({ col: "tags", label: t("sv.tags"), sort: sort, onSort: toggleSort }),
            SortTh({ col: "version", label: "v", sort: sort, onSort: toggleSort }),
            SortTh({ col: "updated", label: t("sv.updated"), sort: sort, onSort: toggleSort }),
            h("th", { key: "_act", style: small ? Object.assign({}, thStyle, { position: "sticky", right: 0, background: "var(--bg,#fff)" }) : thStyle }, ""))),
          h("tbody", null, sorted.map(function (e) {
            return h("tr", { key: e.scope + ":" + e.alias },
              h("td", { style: cell }, h("b", null, e.alias), e.scope === "project" ? h("span", { style: { color: "var(--text-muted)" } }, " [" + t("sv.project") + "]") : null,
                e.weak ? h("span", { style: { color: "var(--danger,#ef4444)", marginLeft: 6 } }, "⚠ " + t("sv.weak")) : null,
                // The masked form the chat shows, so a token seen elsewhere can be matched
                // against this row by eye; searching by it does the same thing.
                h("div", { title: t("sv.rowhint"), style: { fontFamily: "var(--font-mono,ui-monospace,monospace)", fontSize: 10.5, color: "var(--text-muted)" } }, vaultToken(e.alias))),
              h("td", { style: cell }, e.desc || ""),
              h("td", { style: cell }, (e.tags || []).join(", ")),
              h("td", { style: cell }, String(e.version)),
              timeCell(e),
              h("td", { style: Object.assign({}, cell, { whiteSpace: "nowrap" }, small ? { position: "sticky", right: 0, background: "var(--bg,#fff)" } : {}) },
                h("button", { style: Object.assign({}, btn("var(--bg)"), { marginRight: 4 }), onClick: function () { reveal(e.alias); } }, t("sv.reveal")),
                h("button", { style: btn(pendingDelete === e.alias ? "var(--danger,#ef4444)" : "var(--bg)", pendingDelete === e.alias ? "#fff" : undefined), onClick: function () { remove(e.alias); } },
                  pendingDelete === e.alias ? t("sv.deleteConfirm") : t("sv.delete"))));
          }))));

  return h("div", null, statusLine, addToggle, form, searchRow, rows,
    h("div", { style: { marginTop: 10, fontSize: 11, color: "var(--text-muted)" } }, t("sv.hint")));
}

function SessionsTab(props) {
  var sessions = props.sessions || {};
  var [sort, setSort] = useState({ key: "updated", dir: "desc" });
  var small = !!props.small;
  var cell = small ? Object.assign({}, tdStyle, { padding: "3px 6px" }) : tdStyle;
  // Only sessions that actually have an alias mounted: empty historical
  // records are noise (every session writes one on startup).
  var ids = Object.keys(sessions).filter(function (id) {
    var s = sessions[id];
    return !!(s && Array.isArray(s.mounted) && s.mounted.length > 0);
  });
  if (ids.length === 0) {
    return h("div", { style: { padding: "18px 0", textAlign: "center", color: "var(--text-muted)" } },
      h("div", null, t("sv.session.empty")),
      h("div", { style: { fontSize: 11, marginTop: 6 } }, t("sv.session.retention")));
  }
  // Materialize rows first so every column (including the title fallback
  // chain) can be sorted by clicking the header.
  var rows = ids.map(function (id) {
    var s = sessions[id] || {};
    var meta = (props.names && props.names[id]) || {};
    var first = meta.firstMessage ? String(meta.firstMessage).replace(/\s+/g, " ").trim().slice(0, 80) : "";
    var title = s.name || meta.name || first || id.slice(0, 8);
    return { id: id, title: title, cwd: s.cwd || "", landing: s.landing || "",
      mounted: (s.mounted || []).join(", "), updatedAt: s.updatedAt || "" };
  });
  var sessGetters = {
    session: function (r) { return r.title; },
    cwd: function (r) { return r.cwd; },
    landing: function (r) { return r.landing; },
    mounted: function (r) { return r.mounted; },
    updated: function (r) { return r.updatedAt; },
  };
  function toggleSort(col) { setSort(function (s) { return flipSort(s, col); }); }
  var sorted = sortRows(rows, sort, sessGetters);
  return h("div", { style: { overflowX: "auto", WebkitOverflowScrolling: "touch", marginTop: 4 } },
    h("table", { style: { width: "100%", borderCollapse: "collapse", minWidth: small ? 640 : 0 } },
      h("thead", null, h("tr", null,
        SortTh({ col: "session", label: "session", sort: sort, onSort: toggleSort }),
        SortTh({ col: "cwd", label: "cwd", sort: sort, onSort: toggleSort }),
        SortTh({ col: "landing", label: t("sv.session.landing"), sort: sort, onSort: toggleSort }),
        SortTh({ col: "mounted", label: t("sv.session.mounted"), sort: sort, onSort: toggleSort }),
        SortTh({ col: "updated", label: t("sv.updated"), sort: sort, onSort: toggleSort }),
        h("th", { key: "_act", style: small ? Object.assign({}, thStyle, { position: "sticky", right: 0, background: "var(--bg,#fff)" }) : thStyle }, ""))),
      h("tbody", null, sorted.map(function (r) {
        var s = sessions[r.id] || {};
        var openIt = function (e) { if (e) e.stopPropagation(); if (props.onOpen) props.onOpen(s, r.id); };
        return h("tr", { key: r.id, onClick: openIt, style: { cursor: "pointer" }, title: r.id },
          h("td", { style: Object.assign({}, cell, { fontFamily: "inherit" }) },
            h("div", { style: { fontWeight: 600 } }, r.title),
            h("div", { style: { fontFamily: "monospace", fontSize: 10.5, color: "var(--text-muted)" } }, r.id.slice(0, 8))),
          h("td", { style: Object.assign({}, cell, { maxWidth: 220, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }), title: r.cwd }, r.cwd),
          h("td", { style: cell }, r.landing),
          h("td", { style: cell }, r.mounted),
          h("td", { style: Object.assign({}, cell, { whiteSpace: "nowrap" }), title: r.updatedAt || "" }, fmtTime(r.updatedAt) || "—"),
          h("td", { style: Object.assign({}, cell, { whiteSpace: "nowrap" }, small ? { position: "sticky", right: 0, background: "var(--bg,#fff)" } : {}) },
            h("button", { style: btn("var(--bg)"), onClick: openIt, title: r.id }, t("sv.open"))));
      })),
      h("tfoot", null, h("tr", null, h("td", { colSpan: 6, style: { padding: "8px", fontSize: 11, color: "var(--text-muted)" } }, t("sv.session.retention"))))));
}

function VaultPanel() {
  var [tab, setTab] = useState("vault");
  var [status, setStatus] = useState(null);
  var [entries, setEntries] = useState([]);
  var [sessions, setSessions] = useState({});
  var [sessionNames, setSessionNames] = useState({});
  var fl = useFlash();
  var [busy, setBusy] = useState(false);
  var [openTick, setOpenTick] = useState(0);
  var small = useIsSmall();

  // The dialog is registered as a React dialog and must render nothing while
  // aiti-float says it is closed; otherwise the panel stays visible and its
  // close button only changes the float state (window "cannot be closed").
  useEffect(function () {
    var sync = function () { setOpenTick(function (n) { return n + 1; }); };
    window.addEventListener("piwe-float-present-change", sync);
    return function () { window.removeEventListener("piwe-float-present-change", sync); };
  }, []);
  var open = isOpen();

  function reload() {
    setBusy(true);
    Promise.all([
      fetch(API("/status")).then(function (r) { return r.json(); }),
      fetch(API("/entries")).then(function (r) { return r.json(); }),
      fetch(apiUrl("/api/sessions")).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; }),
    ]).then(function (res) {
      setBusy(false);
      if (res[0] && res[0].ok) { setStatus(res[0].status); setSessions(res[0].sessions || {}); }
      else if (res[0] && !res[0].ok) fl[1]("err", t("sv.failed") + " " + (res[0].error || ""));
      if (res[1] && res[1].ok) setEntries(res[1].entries || []);
      var rows = (res[2] && res[2].sessions) || [];
      var map = {};
      rows.forEach(function (row) { if (row && row.id) map[row.id] = row; });
      setSessionNames(map);
    }).catch(function (e) { setBusy(false); fl[1]("err", t("sv.failed") + " " + String(e)); });
  }
  useEffect(function () { if (open) reload(); }, [open]);

  if (!open) return null;
  void openTick;
  var tabBtn = function (id, label) {
    return h("button", { key: id, onClick: function () { setTab(id); }, disabled: busy,
      style: btn(tab === id ? "var(--accent,#2563eb)" : "var(--bg)", tab === id ? "#fff" : undefined) }, label);
  };
  var msg = fl[0] && h("div", { role: "alert", style: { margin: "0 12px 0", padding: "6px 10px", borderRadius: 6, fontSize: 12,
    background: fl[0].kind === "ok" ? "color-mix(in srgb, var(--ok,#10b981) 12%, transparent)" : fl[0].kind === "warn" ? "color-mix(in srgb, var(--warning,#f59e0b) 14%, transparent)" : "color-mix(in srgb, var(--danger,#ef4444) 12%, transparent)",
    color: fl[0].kind === "ok" ? "var(--ok,#10b981)" : fl[0].kind === "warn" ? "var(--warning,#b45309)" : "var(--danger,#ef4444)" } }, fl[0].text);

  var closeBtn = h("button", { onClick: function () { setOpen(false); }, "aria-label": t("sv.close"), title: t("sv.close"),
    style: { background: "none", border: "none", cursor: "pointer", color: "var(--text-muted)", flexShrink: 0, padding: 2 } }, Ic(13, ICONS.x));
  var pfBtn = h("button", { key: "pf", onClick: function () {
      setPreflightEnabled(!preflightEnabled());
      setPreflightAuto(null);
      setOpenTick(openTick + 1); // re-render the chip label
    }, title: t("sv.pf.toggleTitle"), style: btn("var(--bg)") },
    t("sv.pf.toggle") + ": " + (preflightEnabled() ? t("sv.on") : t("sv.off")));
  // Narrow screens: the brand takes its own line and the tools row wraps below it
  // (the old single row squeezed the title into two lines between buttons).
  var brand = h("span", { style: { fontWeight: 700, fontSize: 14, display: "flex", alignItems: "center", gap: 6,
    minWidth: 0, flex: "1 1 auto" } },
    Ic(15, ICONS.key),
    h("span", { style: { overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } }, t("sv.panel.label")));
  var tools = h("div", { style: { display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", marginLeft: "auto" } },
    pfBtn, tabBtn("vault", t("sv.tab.vault")), tabBtn("sessions", t("sv.tab.sessions")), closeBtn);

  return h("div", { "data-ext-float": "1", "data-ext-float-key": SV_KEY, "data-ext-float-w": 760, "data-ext-float-h": 560,
    "data-ext-float-full": "1", style: dlgRoot },
    h("div", { style: small ? Object.assign({}, headStyle, { flexWrap: "wrap", rowGap: 6 }) : headStyle },
      brand,
      tools),
    msg,
    h("div", { style: { flex: 1, minHeight: 0, overflowY: "auto", padding: small ? 8 : 12 } },
      tab === "vault"
        ? h(VaultTab, { status: status, entries: entries, reload: reload, flash: fl[1], small: small })
        : h(SessionsTab, { sessions: sessions, names: sessionNames, small: small, onOpen: function (record, id) {
          if (!id) return;
          try { window.dispatchEvent(new CustomEvent("pi-web:open-session", { detail: { id } })); } catch (e) {}
          setOpen(false);
        } })),
    // Bottom-left action bar (vault tab only): lock/unlock, refresh, unlock mode.
    tab === "vault" ? h(VaultActions, { status: status, reload: reload, flash: fl[1], small: small }) : null);
}

// ---------------------------------------------------------------------------
// Pre-send preflight: the message is checked in the browser before it leaves the
// composer. Detection here is deliberately stricter than auto-masking (a human
// confirms), and "mask" encrypts into the vault first, so the model never sees
// the plaintext — not in the session log, not in the provider payload.
// ---------------------------------------------------------------------------

var PF_OFF_KEY = "aiti-secret-vault:preflight-off";
var PF_AUTO_KEY = "aiti-secret-vault:preflight-auto";

/** Persistent off-switch (panel toggle). */
function preflightEnabled() {
  try { return window.localStorage.getItem(PF_OFF_KEY) !== "1"; } catch (e) { return true; }
}
function setPreflightEnabled(on) {
  try { window.localStorage.setItem(PF_OFF_KEY, on ? "0" : "1"); } catch (e) {}
}
/** Session-scoped auto answer ("mask" | "raw" | null) remembered from the dialog. */
function preflightAuto() {
  try { return window.sessionStorage.getItem(PF_AUTO_KEY) || null; } catch (e) { return null; }
}
function setPreflightAuto(mode) {
  try {
    if (mode) window.sessionStorage.setItem(PF_AUTO_KEY, mode);
    else window.sessionStorage.removeItem(PF_AUTO_KEY);
  } catch (e) {}
}

/** Three-way decision dialog. Resolves: { decision: "mask"|"raw"|"cancel", remember: boolean }. */
function preflightDialog(candidates, locked) {
  return new Promise(function (resolve) {
    var remember = false;
    var d = svDialog({
      key: "aiti-secret-vault:preflight",
      w: 560,
      onClose: function (v) { resolve({ decision: v === "mask" || v === "raw" ? v : "cancel", remember: remember }); },
    });
    svDialogTitle(d, t("sv.pf.title"), function () { d.close("cancel"); });

    var hint = document.createElement("div");
    hint.textContent = locked ? t("sv.pf.locked") : t("sv.pf.hint");
    hint.style.cssText = "color:var(--text-muted,#9a9aa4);line-height:1.5;margin-bottom:8px;";
    d.body.appendChild(hint);

    var list = document.createElement("div");
    list.style.cssText = "margin-bottom:10px;";
    candidates.forEach(function (c) {
      var r = document.createElement("div");
      r.style.cssText = "display:flex;align-items:flex-start;gap:8px;padding:4px 0;flex-wrap:wrap;";
      var dot = document.createElement("span");
      dot.textContent = c.confidence === "high" ? "●" : "○";
      dot.title = c.confidence === "high" ? t("sv.pf.high") : t("sv.pf.medium");
      dot.style.cssText = "color:" + (c.confidence === "high" ? "var(--danger,#ef4444)" : "var(--warn,#f59e0b)") + ";";
      var pv = document.createElement("code");
      pv.textContent = c.preview;
      pv.style.cssText = "font-family:var(--font-mono, ui-monospace, monospace);font-size:12px;" +
        "background:var(--bg-hover,#f0f0f2);border-radius:4px;padding:1px 6px;word-break:break-all;";
      var lab = document.createElement("span");
      lab.textContent = c.label + (c.stored ? " · " + t("sv.pf.stored") : "");
      lab.style.cssText = "color:var(--text-muted,#9a9aa4);font-size:11.5px;";
      r.appendChild(dot); r.appendChild(pv); r.appendChild(lab);
      list.appendChild(r);
    });
    d.body.appendChild(list);

    // "remember this answer" — session scoped, so a long paste-heavy session is
    // not interrupted every time while a reload forgets it again.
    var rememberRow = document.createElement("label");
    rememberRow.style.cssText = "display:flex;align-items:flex-start;gap:6px;margin:2px 0 4px;color:var(--text-muted,#9a9aa4);font-size:12px;cursor:pointer;line-height:1.45;";
    var cb = document.createElement("input");
    cb.type = "checkbox";
    cb.style.cssText = "margin-top:2px;flex-shrink:0;";
    cb.addEventListener("change", function () { remember = !!cb.checked; });
    rememberRow.appendChild(cb);
    rememberRow.appendChild(document.createTextNode(t("sv.pf.remember")));
    d.body.appendChild(rememberRow);

    d.foot.appendChild(svDialogBtn(t("sv.pf.cancel"), {}, function () { d.close("cancel"); }));
    d.foot.appendChild(svDialogBtn(t("sv.pf.raw"), {}, function () { d.close("raw"); }));
    d.foot.appendChild(svDialogBtn(t("sv.pf.mask"), { primary: true }, function () { d.close("mask"); }));
  });
}

function pfPost(path, body) {
  return fetch(API(path), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  }).then(function (r) { return r.json(); });
}

// Serialize gate invocations: two quick Enters must not stack two modal dialogs.
var gateChain = Promise.resolve();

/** Composer pre-send gate: returns replacement text, or {cancel}. */
function preflightGate(text) {
  var run = gateChain.then(function () { return preflightGateNow(text); });
  gateChain = run.then(function () {}, function () {});
  return run;
}

async function preflightGateNow(text) {
  if (!preflightEnabled() || !text || text.length < 8) return undefined;
  if (text.indexOf("rsec_") >= 0) return undefined; // already masked
  // Very large paste: the confirmation list would be unreviewable and the round
  // trip costly. Auto-masking (shape + context rules) still runs agent-side.
  if (text.length > 20000) return undefined;
  var auto = preflightAuto();
  if (auto === "raw") return undefined;             // asked and answered "send as-is" this session
  var scan;
  try { scan = await pfPost("/preflight/scan", { text: text, strict: true }); } catch (e) { return undefined; }
  if (!scan || !scan.ok || !scan.candidates || scan.candidates.length === 0) return undefined;
  var decision = auto || "ask";
  if (decision === "ask") {
    var answer = await preflightDialog(scan.candidates, !!scan.locked);
    decision = answer.decision;
    if (answer.remember && (decision === "mask" || decision === "raw")) setPreflightAuto(decision);
  }
  if (decision === "cancel") return { cancel: true };
  if (decision !== "mask") return undefined;
  try {
    var res = await pfPost("/preflight/mask", { text: text, indices: scan.candidates.map(function (c) { return c.index; }), strict: true });
    if (res && res.ok && typeof res.text === "string") return { text: res.text };
  } catch (e) {}
  // Masking failed (locked / write error): do not silently send plaintext.
  return { cancel: true };
}

function register(ctx) {
  __setCtx(ctx);
  ctx.registerItems("toolbar", [{
    id: "aiti-secret-vault-open",
    meta: {
      label: "i18n:sv.open.label",
      title: "i18n:sv.open.title",
      icon: "icons/key-round.svg",
      onClick: function () { setOpen(true); },
    },
  }]);
  ctx.registerItems("dialogs", [{ id: "aiti-secret-vault-panel", render: VaultPanel }]);
  // Pre-send gate (composer contract v0.3 onBeforeSend): stricter detection than
  // auto-masking, human decision, vault-first masking.
  try {
    if (typeof ctx.registerComposerEnhancement === "function") {
      ctx.registerComposerEnhancement({ id: "aiti-secret-vault-preflight", onBeforeSend: preflightGate });
      try { console.log("[aiti-secret-vault] pre-send gate registered (onBeforeSend)"); } catch (e) {}
    }
  } catch (e) {}
  try { console.log("[aiti-secret-vault] management dialog attached (toolbar key icon → dialog)"); } catch (e) {}
}

export { register as default, fnv1a, vaultToken, filterVaultEntries, svConfirm };
