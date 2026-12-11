# float-dialog-adapter · Wire an extension dialog into the aiti-float floating contract

You are helping the user wire an extension dialog (panel) into the aiti-float floating contract. Authoritative doc: `docs/aiti-web-ext-float-dialogs.md` (the source repo); reference implementations: `pi-web-ext/aiti-ui-env/client/src/ui-env-app.tsx`, `pi-web-ext/demo`, `pi-web-ext/templates/ext-jsx-client`.

## Standard integration (minimal change)

Two changes only, zero logic and zero state:

1. **The panel root node** (not the fullscreen mask layer!) gets attributes:

```jsx
<div onClick={(e) => e.stopPropagation()}          {/* panel: stop propagation to the mask's outside-click close */}
     data-ext-float="1"
     data-ext-float-w={780} data-ext-float-h={720} /* initial size px */
     data-ext-float-full="1"                       /* mobile fullscreen (≤640px wide or ≤700px high); always add it */
     style={{ width: 780, maxWidth: "calc(100vw - 16px)",
              height: "min(720px, 86vh)", borderRadius: 12, ... }}>
```

   - **Keep** width/height/borderRadius in style — they are the fallback styling when aiti-float is not installed; once float takes over it overrides them with `!important`, so a React re-render cannot wash them out.
2. Wrap the **content area** in `style={{ flex: 1, overflowY: "auto", minHeight: 0 }}` (float adds the `display:flex; flex-direction:column; overflow:hidden` layout baseline to the panel).

You get for free: drag to move by the title bar (the first child element = the handle), edge/bottom-right resizing, position and size persistence, bring-to-front on click, viewport clamping, double-click the handle to reset, **automatic mobile fullscreen** (switched dynamically across breakpoints; do not hand-write matchMedia/useSmallScreen style switching any more).

## Attribute reference

| Attribute | Purpose |
|---|---|
| `data-ext-float` | `"1"` move+resize; `"drag"` move only; `"resize"` resize only |
| `data-ext-float-drag` | set on a child element = designate the drag handle (default: the first child element) |
| `data-ext-float-w/-h` | initial size px |
| `data-ext-float-min-w/-min-h` | minimum size (default 320×200) |
| `data-ext-float-autoh="1"` | automatic height: the height follows the content and is not taken over (for dialogs with variable content height, e.g. a wizard's first page) |
| `data-ext-float-key` | persistence key (default: looked up from the framework's `data-ext-item`; usually no need to fill it in) |
| `data-ext-float-full` | mobile fullscreen (always add it to a new dialog) |
| `data-ext-float-max` | `"0"` = do not inject the automatic maximize button (injected by default, no code needed) |
| `data-ext-float-keepmask` | `"1"` = keep the translucent mask (for real modal confirmations); by default the mask is removed automatically — a translucent fullscreen mask in the ancestor chain becomes transparent + click-through, so the floating window does not block the message area |

## Maximize button (auto-injected since v0.4.0, zero code)

When float enhances the panel it automatically inserts a ⛶/❐ button into the title bar (inserted before the last interactive element = usually ✕);
clicking it toggles maximize and syncs the icon; in the mobile fullscreen state it is hidden automatically. **The extension writes nothing**.

To really draw it yourself / opt out: add `data-ext-float-max="0"` to the panel, then use the API:

```jsx
<button onClick={(e) => {
  const panel = e.currentTarget.closest("[data-ext-float]");
  setMaximized(window.__piweFloat.toggleMax(panel)); // returns the state after the toggle; sync the icon
}}>
  {maximized ? "Restore" : "Fullscreen"}
</button>
```

React state stores only the icon state; do not switch style yourself and do not remount by key. There are also `__piweFloat.setMax(p,v)` / `.isMax(p)` / `.isFull(p)`.
**Do not ship your own toggleMax button** (extman / ai-usage / ai-schedule / subagents have already migrated to the auto-injection).

## Checklist (go through it item by item once the change is done)

- [ ] Attributes are on the **panel**, not on the mask div
- [ ] If clicking the mask closes the panel, the panel calls `stopPropagation`
- [ ] The content area has a `flex:1 + overflow:auto` wrapper
- [ ] Mobile adaptation uses `data-ext-float-full`; the hand-written matchMedia/useState fullscreen logic is deleted
- [ ] The dialog has no self-drawn drag logic of its own (if it has, **do not wire it up**; two gesture systems fight — e.g. ai-helper)
- [ ] Build and deploy: the extension's `tools/deploy.mjs` + `POST /api/extensions/reload`, then refresh the page and open the dialog to verify: it drags / it resizes / the position survives close-and-reopen / it fills a narrow window
