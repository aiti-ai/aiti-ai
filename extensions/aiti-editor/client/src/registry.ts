/**
 * aiti-editor · Editor registry (window.__aitiEditor module-level singleton) + builtin registrations.
 * Ported verbatim from the handwritten version: providers/languages/services/actions, edit cache
 * (memory + server diff), cross-tab BroadcastChannel, session tombstones, confirmClose blocking.
 */
import { getBase, editorRefHolder } from "./env";
import { LANG_EXT, detectFileType, isViewableBinary, isTextFile, matches, formatToml, loadVendorGlobal } from "./lib";
import { outlineJson } from "./json-outline";
import { getRuntimeBytes } from "./limits-runtime";
import { ensureEditorTicket, apiUrl, t } from "./host-shim.ts";
import { fetchSofficeStatus, buildSofficeMissingPanel } from "@aiti-ai/ext-shared/soffice-panel";
import { extOf, sortChain, resolveFenceChain, defaultCapabilityOf, shouldTakeover, type EditorCapability } from "./arbiter";
import { isFenceLang } from "./markdown";
import { mermaidRenderer } from "./md-mermaid";
import { getRootSessionId } from "./session-svc";

export function setupRegistry(ctx: Record<string, any>): void {
  const base = getBase();

  // ── Editor registry (module-level singleton, survives materialize) ──
  if (!(window as any).__aitiEditor) {
    const w = window as any;
    const providers: any[] = [];
    const languages: Record<string, string> = {};
    const services: Record<string, any> = {};
    const actions: any[] = [];
    const mdRenderers: any[] = []; // md fence renderers (md-plugins M0): array order = registration order (arbitration ties)
    const dirtyMap: Record<string, boolean> = {}; // filePath -> boolean (close/switch-tab guard)
    const editorCache: Record<string, any> = {}; // path -> {content, original, baseMtimeMs, language, size} (resume editing on return)
    const cacheWriteBlock: Record<string, number> = {}; // path -> timestamp (after user chose close-discard/save, ignore unload write-back)
    const pinnedPaths = new Set<string>(); // pinned: immune to capacity eviction / bulk close
    // EditorApp close-confirmation UI registry (confirmClose pends on it). No singleton slot under keep-alive
    // multi-instances: mount and evict land in two different React commits — "later mount registers → evicted one
    // unmounts and nulls it" punches through, and dirty closes pass silently via resolve(true) (docs/aiti-editor-right-dock-keepalive-plan.md §9.3).
    // Owner Map — keyed by handler reference; unmount removes only its own registration (compare-and-clear), no cross-clears.
    const askCloseHandlers = new Map<any, { path: string; handle: any; isVisible?: () => boolean }>();
    // Owner-keyed registry for the right-panel header's close actions. Same
    // lifetime rule as askCloseHandlers: each EditorApp registers itself and
    // removes only its own entry on unmount (keep-alive pool safety).
    const panelActionHandlers = new Map<any, {
      path: string;
      isVisible?: () => boolean;
      actions: Record<string, () => void>;
    }>();
    // Cross-tab cache notification listeners (same disease, same cure: with a singleton slot only the last-mounted editor received them)
    const cacheUpdateListeners = new Set<(msg: any) => void>();
    const _serverHasOriginal: Record<string, boolean> = {}; // server has stored the original baseline
    const _cacheGet = (p: string) => editorCache[String(p)] || null;

    // ── Multi-editor arbitration state (docs/aiti-editor-office-plan.md §1.2/§1.4a) ──
    const contentProviders: Record<string, any> = {}; // id -> ContentProviderRegistration (read/write pipeline)
    let prefs: Record<string, string> = {};           // { ".docx": "providerId" } user default preferences (server-persisted)
    let prefsReady = false;                            // server preferences loaded (before that, render with priority semantics)
    const activeProviderOverride: Record<string, string> = {}; // filePath -> providerId ("Open with" one-shot switch)
    const activeCapability: Record<string, EditorCapability> = {}; // filePath -> current capability (preview/edit state)
    const activeChangeCbs = new Set<() => void>();     // provider/preference/capability change subscriptions (EditorApp re-render + context menu sync)
    const fireActiveChange = () => { for (const cb of [...activeChangeCbs]) { try { cb(); } catch { /* a failing subscriber must not break the loop */ } } };

    // Preference persistence: server configDir/editor-prefs.json is authoritative; localStorage is a degraded mirror only (§1.4a)
    const PREFS_MIRROR_KEY = "aiti-editor:prefs";
    const prefsMirrorRead = () => { try { const raw = localStorage.getItem(PREFS_MIRROR_KEY); if (raw) prefs = JSON.parse(raw) || {}; } catch { /* corrupt mirror → ignore */ } };
    const prefsMirrorWrite = () => { try { localStorage.setItem(PREFS_MIRROR_KEY, JSON.stringify(prefs)); } catch { /* private mode etc. */ } };
    /** Set as default (★): write mirror immediately + PUT to server + broadcast other tabs + notify subscribers. Failures degrade silently (mirror fallback). */
    const setDefaultProvider = (ext: string, providerId: string) => {
      if (!ext || !providerId || prefs[ext] === providerId) return;
      prefs = { ...prefs, [ext]: providerId };
      prefsMirrorWrite();
      try {
        fetch(getBase() + "/prefs?t=" + Date.now(), {
          method: "PUT", cache: "no-store", headers: { "content-type": "application/json" },
          body: JSON.stringify({ [ext]: providerId }),
        }).catch(() => { /* server failed: mirror already written; next start reads mirror first, then server overwrites */ });
      } catch { /* ignore */ }
      if (_bc) { try { _bc.postMessage({ type: "prefs", prefs }); } catch { /* ignore */ } }
      fireActiveChange();
    };
    /** Start async loading of server preferences: until ready, render queues without preferences (priority semantics); reorder applies on ready */
    const initPrefs = () => {
      prefsMirrorRead();
      try {
        fetch(getBase() + "/prefs?t=" + Date.now(), { cache: "no-store" })
          .then((r) => r.json())
          .then((d: any) => {
            if (d && d.ok && d.prefs && typeof d.prefs === "object") {
              prefs = d.prefs; prefsReady = true;
              prefsMirrorWrite();
              fireActiveChange();
            }
          })
          .catch(() => { prefsReady = true; /* server unreachable: mirror covers it */ });
      } catch { prefsReady = true; }
    };

// Load diff-match-patch (bundled vendor; used for version compare / transfer compression)
let _dmpPromise: Promise<any> | null = null;
const loadDmp = (): Promise<any> => {
  if ((window as any).__aitiEditor_dmp) return Promise.resolve((window as any).__aitiEditor_dmp);
  if (_dmpPromise) return _dmpPromise;
  _dmpPromise = loadVendorGlobal(base + '/assets/vendor/diff-match-patch.js', 'diff_match_patch')
    .then((Cls) => {
      const inst = new Cls();
      (window as any).__aitiEditor_dmp = inst;
      return inst;
    });
  return _dmpPromise;
};
    // Content hash (FNV-1a, fast low-collision; for version compare)
    const _hashContent = (s: string): string => {
      let h = 0x811c9dc5;
      for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 0x01000193); }
      return (h >>> 0).toString(36);
    };
    // Cross-tab notification (multi-open version sync)
    const _bc = typeof BroadcastChannel !== 'undefined' ? new BroadcastChannel('aiti-editor-cache') : null;
    if (_bc) {
      _bc.onmessage = (ev: any) => {
        const msg = ev.data;
        // Preference sync (multi-tab consistency): another tab sets the default → this tab reorders on it
        if (msg && msg.type === 'prefs' && msg.prefs && typeof msg.prefs === 'object') {
          prefs = msg.prefs; prefsReady = true; fireActiveChange(); return;
        }
        if (msg && cacheUpdateListeners.size > 0) {
          for (const fn of [...cacheUpdateListeners]) { try { fn(msg); } catch { /* one failing editor must not break the loop */ } }
        }
      };
    }

    // pi-web unified event channel (host↔extension convention: window CustomEvent "pi-web:*")
    const _dispatchFileEvent = (type: string, detail: any) => {
      try { window.dispatchEvent(new CustomEvent("pi-web:file-changed", { detail: { type, ...detail } })); } catch {}
    };
    const _writeServerCache = async (p: string, keepalive?: boolean): Promise<void> => {
      const entry = editorCache[String(p)];
      if (!entry) return;
      // Large files are read-only (above the configured ceiling) and never edited, so caching
      // them only costs a full-content upload + a full diff-match-patch pass on the UI thread.
      const lb = getRuntimeBytes();
      if ((entry.content || "").length > lb.cacheBytes || (entry.original || "").length > lb.cacheBytes) return;
      const newHash = _hashContent(entry.content);
      // Content changed → record a history version (all hashes, unbounded; for version compare)
      if (entry.contentHash && entry.contentHash !== newHash && entry.content !== entry.original) {
        if (!entry.history) entry.history = [];
        entry.history.push(entry.contentHash);
      }
      entry.contentHash = newHash;
      const body: any = { filePath: p, baseMtimeMs: entry.baseMtimeMs, contentHash: newHash, history: entry.history || [] };
      if (!_serverHasOriginal[String(p)]) {
        // First write: full content + original (establish baseline; server stores original)
        body.strategy = "content";
        body.content = entry.content;
        body.original = entry.original;
        _serverHasOriginal[String(p)] = true;
      } else if ((entry.content || "").length > getRuntimeBytes().cacheDiffBytes) {
        // Above the diff budget, a full-content upload is cheaper than dmp (which is
        // quadratic on scattered edits and blocks the UI thread). Server keeps the baseline.
        body.strategy = "content";
        body.content = entry.content;
        body.original = entry.original;
      } else {
        // Subsequent writes: whichever is smaller of diff or content (no original; server keeps the baseline)
        try {
          const dmp = await loadDmp();
          const patchText = dmp.patch_toText(dmp.patch_make(entry.original, entry.content));
          if (patchText && patchText.length < entry.content.length) { body.strategy = "diff"; body.diff = patchText; }
          else {
            body.strategy = "content"; body.content = entry.content; body.original = entry.original;
          }
        } catch {
          body.strategy = "content"; body.content = entry.content; body.original = entry.original;
        }
      }
      fetch(base + "/cache-write?t=" + Date.now(), {
        method: "POST", cache: "no-store",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        ...(keepalive ? { keepalive: true } : {}), // flush path (pagehide/backgrounding): request may complete after unmount
      }).catch(() => {});
      // Broadcast to other tabs (hash only, no content) + pi-web host channel
      if (_bc) {
        _bc.postMessage({ type: 'update', filePath: p, contentHash: newHash, historyHashes: entry.history || [] });
      }
      _dispatchFileEvent("cache-update", { filePath: p, contentHash: newHash });
    };
    const _cacheSet = (p: string, v: any) => {
      const lb = getRuntimeBytes();
      if ((v.content || "").length > lb.cacheBytes || (v.original || "").length > lb.cacheBytes) return;
      v.contentHash = v.contentHash || _hashContent(v.content || '');
      v.history = v.history || [];
      editorCache[String(p)] = v;
      delete cacheWriteBlock[String(p)];
      setTimeout(() => { _writeServerCache(p); }, 0);
    };
    const _cacheDrop = (p: string) => {
      delete editorCache[String(p)];
      cacheWriteBlock[String(p)] = Date.now();
      delete _serverHasOriginal[String(p)]; // server baseline deleted; rebuilt on next write
      // Delete server cache + broadcast to other tabs
      try { fetch(base + "/cache-delete?t=" + Date.now(), { method: "POST", cache: "no-store", headers: { "content-type": "application/json" }, body: JSON.stringify({ filePath: p }) }).catch(() => {}); } catch {}
      if (_bc) { _bc.postMessage({ type: 'delete', filePath: p }); }
      _dispatchFileEvent("cache-delete", { filePath: p });
    };
    const _cacheWriteBlockAt = (p: string) => cacheWriteBlock[String(p)] || 0;
    // Pull cache from server (restore edits after page reload); force=true always pulls from server (ignores memory; multi-open restore)
    const _cacheFetchFromServer = async (p: string, force?: boolean) => {
      if (!force && editorCache[String(p)]) return editorCache[String(p)]; // memory hit wins
      try {
        const ticket = await ensureEditorTicket(p);
        const r = await fetch(base + "/t/" + ticket + "/cache-read?t=" + Date.now(), { cache: "no-store" });
        if (!r.ok) return null;
        const d = await r.json();
        if (!d.ok || !(d.content || d.diff)) return null;
        let content = d.content;
        const original = d.original || d.content;
        // Stored as diff → reconstruct via baseline original
        if (d.strategy === "diff" && d.diff) {
          try {
            const dmp = await loadDmp();
            const patches = dmp.patch_fromText(d.diff);
            const [res] = dmp.patch_apply(patches, original);
            content = typeof res === "string" ? res : d.content;
          } catch { content = d.content; }
        }
        const entry = { content, original, baseMtimeMs: d.baseMtimeMs || 0, language: "text", size: content.length, contentHash: d.contentHash || _hashContent(content), history: d.history || [] };
        editorCache[String(p)] = entry;
        _serverHasOriginal[String(p)] = true; // server has the baseline; diffs only from now on
        _dispatchFileEvent("cache-restore", { filePath: p, contentHash: entry.contentHash });
        return entry;
      } catch { return null; }
    };
    // Auto-save (afterDelay debounce policy, aligned with VS Code files.autoSave: afterDelay / Helix
    // auto-save.after-delay): 2s after typing stops on a dirty file, write back to the server cache; pagehide /
    // backgrounding flush as fallback. No more fixed 30s blind sweep.
    const AUTO_SAVE_DELAY_MS = 2000;
    let _autoSaveTimers: Record<string, any> = {}; // path -> timer (independent debounce per file)
    function _autoSaveSchedule(p: string): void {
      if (_autoSaveTimers[p]) clearTimeout(_autoSaveTimers[p]);
      _autoSaveTimers[p] = setTimeout(() => {
        delete _autoSaveTimers[p];
        if (dirtyMap[String(p)]) { _writeServerCache(String(p), true); }
      }, AUTO_SAVE_DELAY_MS);
    }
    function _flushAllDirty(): void {
      for (const p of Object.keys(_autoSaveTimers)) { clearTimeout(_autoSaveTimers[p]); delete _autoSaveTimers[p]; }
      for (const path of Object.keys(editorCache)) {
        if (dirtyMap[path]) { _writeServerCache(path, true); } // keepalive: request may complete after unmount
      }
    }
    const _onPageHide = () => { _flushAllDirty(); };
    const _onVisChange = () => { if (document.visibilityState === 'hidden') _flushAllDirty(); };
    function _startAutoSave(): void {
      window.addEventListener('pagehide', _onPageHide);
      document.addEventListener('visibilitychange', _onVisChange);
    }
    function _stopAutoSave(): void {
      _flushAllDirty(); // flush pending debounced saves before unmount
      window.removeEventListener('pagehide', _onPageHide);
      document.removeEventListener('visibilitychange', _onVisChange);
    }

    /** Hit queue (§1.2): all providers whose selectors hit, preference > priority > registration order.
     *  preview-only / edit-only both included — capability-split registration is consumed by the arbitration layer. */
    function resolveProviders(filePath: string) {
      const isText = isTextFile(filePath);
      const matched = providers.filter((p: any) => {
        if (!matches(filePath, p.selector)) return false;
        // Builtin text provider never enters the queue for non-text files: Monaco would open docx/xlsx as mojibake,
        // and it must not appear in the "Open with" menu either; text-file path unchanged (still taken over by it)
        if (p.id === "aiti-editor.text" && !isText) return false;
        return true;
      });
      return sortChain(matched, prefs, extOf(filePath));
    }
    /** Single-pick resolution (legacy-compatible): queue head + language inference */
    function resolve(filePath: string) {
      const matched = resolveProviders(filePath)[0];
      if (matched) {
        // Language: provider-specified > extension > default
        let lang = matched.languageId || "";
        if (!lang) {
          const ext = filePath.split(".").pop()?.toLowerCase() || "";
          lang = languages[ext] || ext; // registry lookup, extension fallback
        }
        return { provider: matched, languageId: lang || "plaintext" };
      }
      return null;
    }

    w.__aitiEditor = {
      registerEditorProvider(reg: any) {
        providers.push(reg);
        // Late registrations (providers appearing after lazy-load / capability probing, e.g. aiti-onlyoffice) must also
        // re-arbitrate the currently open file — otherwise an already-rendered fallback provider never switches.
        if (reg && typeof reg.render === "function") fireActiveChange();
        return () => { const i = providers.indexOf(reg); if (i >= 0) providers.splice(i, 1); };
      },
      registerLanguage(reg: any) {
        if (reg.extensions) reg.extensions.forEach((e: string) => { languages[e.replace(/^\./, "")] = reg.id; });
        return () => {};
      },
      registerLanguageService(reg: any) {
        services[reg.languageId] = { ...(services[reg.languageId] || {}), ...reg };
        return () => {};
      },
      registerAction(reg: any) {
        actions.push(reg);
        return () => { const i = actions.indexOf(reg); if (i >= 0) actions.splice(i, 1); };
      },
      /**
       * md fence renderer registration (md-plugins M0 §3.1): `lang` = fence language taken over (```<lang>).
       * Multiple declarations for one lang do NOT block; arbitration takes the queue head (§5.1). Same-id re-registration replaces in place:
       * extension hot-reload swaps in new code while preserving "builtins register first = builtins win ties" registration priority.
       */
      registerMdRenderer(reg: any) {
        if (!reg || !isFenceLang(reg.lang) || typeof reg.render !== "function") {
          console.warn("[aiti-editor] registerMdRenderer ignored (lang must match [\\w-]+ and render must be a function):", reg && reg.id);
          return () => {};
        }
        const at = reg.id ? mdRenderers.findIndex((r: any) => r && r.id === reg.id) : -1;
        if (at >= 0) mdRenderers[at] = reg;
        else mdRenderers.push(reg);
        return () => { const i = mdRenderers.indexOf(reg); if (i >= 0) mdRenderers.splice(i, 1); };
      },
      /** Arbitration queue for a fence language (priority > registration order; head = effective; preview iframe calls it via parent at runtime) */
      resolveMdRenderers(lang: string) { return resolveFenceChain(mdRenderers, String(lang || "")); },
      /** Build-time descriptors: effective provider per language, css theme-evaluated and baked into srcdoc (render fn stays in the parent page) */
      mdFenceDescriptors(dark: boolean) {
        const out: Array<{ lang: string; css: string }> = [];
        const seen: Record<string, boolean> = {};
        for (const r of mdRenderers) {
          if (!r || seen[r.lang]) continue;
          seen[r.lang] = true;
          const win = resolveFenceChain(mdRenderers, r.lang)[0] || r;
          out.push({ lang: win.lang, css: typeof win.css === "function" ? String(win.css(dark) || "") : String(win.css || "") });
        }
        return out;
      },
      // ── Multi-editor arbitration API (M0, §1.3 contract; backward compatible: legacy three-arg registration unchanged) ──
      /** Content pipeline (form B): read/write custom persistence. id maps to the editor provider
       *  (provider.contentProvider sets the id; defaults to provider.id). */
      registerContentProvider(reg: any) {
        if (reg && reg.id) contentProviders[String(reg.id)] = reg;
        return () => { delete contentProviders[String(reg?.id)]; };
      },
      /** Full hit queue (data source for the "Open with" menu): preference > priority > registration order */
      resolveProviders(fp: string) { return resolveProviders(fp); },
      /** Currently effective provider (one-shot override > queue head); an override outside the queue is treated as stale */
      getActiveProvider(fp: string) {
        const chain = resolveProviders(fp);
        const want = activeProviderOverride[String(fp)];
        return (want && chain.find((p: any) => p.id === want)) || chain[0] || null;
      },
      /** Switch effective provider: opts.makeDefault = also set as default for this extension (server-persisted);
       *  unset = one-shot only. After switching, capability state resets to the new provider's defaultCapability. */
      setActiveProvider(fp: string, providerId: string, opts?: { makeDefault?: boolean }) {
        if (providerId) activeProviderOverride[String(fp)] = providerId;
        else delete activeProviderOverride[String(fp)];
        delete activeCapability[String(fp)]; // the new provider starts from its own default capability
        if (opts && opts.makeDefault && providerId) setDefaultProvider(extOf(fp), providerId);
        fireActiveChange();
      },
      /** Current capability (preview/edit state): defaults to the current provider's defaultCapability unless explicitly switched */
      getActiveCapability(fp: string): EditorCapability {
        const stored = activeCapability[String(fp)];
        if (stored) return stored;
        const p = (window as any).__aitiEditor.getActiveProvider(fp);
        return p ? defaultCapabilityOf(p) : "preview";
      },
      setActiveCapability(fp: string, cap: EditorCapability) {
        activeCapability[String(fp)] = cap;
        fireActiveChange();
      },
      /** Subscribe to provider/preference/capability changes (cross-tab preference sync flows through here too); returns an unsubscribe fn */
      onActiveProviderChange(cb: () => void) {
        activeChangeCbs.add(cb);
        return () => { activeChangeCbs.delete(cb); };
      },
      /** Set default preference (★; server-persisted + multi-tab sync) */
      setEditorDefault(ext: string, providerId: string) { setDefaultProvider(ext, providerId); },
      /** Current preference snapshot (debug / menu display) */
      getEditorPrefs() { return { ...prefs, ready: prefsReady }; },
      _getContentProvider: (id: string) => contentProviders[String(id)] || null,
      openFile(fp: string, opts?: any) { ctx.openFile?.(fp, opts?.fileName); },
      /** Whether the file is dirty (internal/debug) */
      isFileDirty(p: string) { return !!dirtyMap[String(p)]; },
      /** path -> true (user confirmed actually closing the tab; removed from session on unmount) — stored on the singleton */
      _sessionRemoveMark: {} as Record<string, boolean>,
      /**
       * Async close/switch ask (generic blocking mechanism): core only asks, never decides why.
       * Collects blockers for the file (dirty / future scenarios push their own); none → let pass;
       * some → pend a Promise handed to EditorApp's own confirm overlay (resolve pass/block after the user chooses).
       */
      confirmClose(p: string, opts?: any) {
        const isSwitch = !!(opts && opts.isSwitch);
        const blockers: any[] = [];
        // dirty blocker: skipped on tab switch — editor content survives in editorCache and comes back on return;
        // only an actual close (discard) needs confirmation
        if (dirtyMap[String(p)] && !isSwitch) blockers.push({
          id: "unsaved",
          title: t("文件有未保存的修改"),
          actions: ["save", "discard"], // save & close / close without saving / cancel (cancel is always available)
          onSave: () => { _cacheDrop(String(p)); },   // save & close: persisted, drop the cache
          onDiscard: () => { _cacheDrop(String(p)); }, // close without saving: drop the cache
        });
        if (blockers.length === 0) {
          // Actual close (not a switch) → mark: removed from session on unmount; switch (isSwitch) does not mark
          if (!isSwitch) (w.__aitiEditor._sessionRemoveMark as any)[String(p)] = true;
          return true;
        }
        return new Promise((resolve) => {
          const pStr = String(p);
          const list = [...askCloseHandlers.values()];
          // Dispatch priority: this path & visible > any visible > this path (hidden) > any —
          // the overlay should land on an editor the user can see (most mounted editors sit hidden under keep-alive)
          const target =
            list.find((r) => r.path === pStr && (!r.isVisible || r.isVisible())) ??
            list.find((r) => !r.isVisible || r.isVisible()) ??
            list.find((r) => r.path === pStr) ??
            list[0];
          if (!target) resolve(true); // no editor UI → let pass (host provides the fallback, never blocks)
          else target.handle(pStr, blockers, resolve);
        });
      },
      /** Internal: mark after an actual close is allowed (EditorApp calls closeAsk(true)); switches do not mark */
      _markSessionRealClose(p: string) { (w.__aitiEditor._sessionRemoveMark as any)[String(p)] = true; },
      _isSessionRealClose(p: string) { return !!(w.__aitiEditor._sessionRemoveMark as any)[String(p)]; },
      /** Internal: dirty state reporting (maintained by EditorApp) */
      _setDirty(p: string, d: boolean) { if (d) { dirtyMap[String(p)] = true; _autoSaveSchedule(String(p)); } else delete dirtyMap[String(p)]; },
      /** Internal: EditorApp registers its own confirm UI (close Q&A renders inside the editor); unmount must go through _clearAskCloseHandler to remove only itself */
      _setAskCloseHandler(h: any, meta?: { path?: string; isVisible?: () => boolean }) {
        askCloseHandlers.set(h, { path: meta?.path ?? "", handle: h, isVisible: meta?.isVisible });
      },
      /** Internal: owner unregister — removes only its own registration, never touches other editors (fixes singleton over-clear, §9.3) */
      _clearAskCloseHandler(h: any) { askCloseHandlers.delete(h); },
      /** Whether the exact visible editor for this path exposes a given close action. */
      closeSupport(action: string, path: string): boolean {
        const target = [...panelActionHandlers.values()].find((r) =>
          r.path === String(path) && (!r.isVisible || r.isVisible()));
        return typeof target?.actions?.[action] === "function";
      },
      /** Dispatches a panel-header close action to the exact visible editor for this path. */
      closeVisible(action: string, path: string): Promise<boolean> {
        const target = [...panelActionHandlers.values()].find((r) =>
          r.path === String(path) && (!r.isVisible || r.isVisible()));
        const run = target?.actions?.[action];
        if (!run) return Promise.resolve(false);
        try {
          return Promise.resolve(run()).then(() => true, () => false);
        } catch {
          return Promise.resolve(false);
        }
      },
      /** Internal: EditorApp registers its close actions; unmount removes only its own entry. */
      _setPanelActionsHandler(h: any, meta?: { path?: string; isVisible?: () => boolean; actions?: Record<string, () => void> }) {
        panelActionHandlers.set(h, {
          path: meta?.path ?? "",
          isVisible: meta?.isVisible,
          actions: meta?.actions ?? {},
        });
      },
      _clearPanelActionsHandler(h: any) { panelActionHandlers.delete(h); },
      /** Internal: edit content cache (resume editing on return / disk change detection) */
      _cacheGet,
      _cacheSet, _writeServerCache, _hashContent, loadDmp,
      _cacheFetchFromServer,
      /** Reset server-baseline flag (next write uses full content after the cache was deleted) */
      _resetServerBaseline(p: string) { delete _serverHasOriginal[String(p)]; },
      /** Pin (immune to capacity eviction / bulk close): toggle returns the new state */
      isTabPinned(p: string) { return pinnedPaths.has(String(p)); },
      togglePin(p: string) {
        const s = String(p);
        if (pinnedPaths.has(s)) pinnedPaths.delete(s); else pinnedPaths.add(s);
        return pinnedPaths.has(s);
      },
      /** Save an open file (write cached content to disk) — for "Save & close" during bulk close; returns success */
      async saveOpenFile(p: string): Promise<boolean> {
        const c = editorCache[String(p)];
        if (!c || typeof c.content !== "string") return false;
        try {
          const r = await fetch(getBase() + "/save", {
            method: "POST", cache: "no-store",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({
              filePath: String(p), content: c.content,
              encoding: c.encoding || "utf-8", hasBOM: c.hasBOM === true,
            }),
          });
          const d = await r.json().catch(() => ({}));
          if (!r.ok) return false;
          c.baseMtimeMs = d.mtimeMs || Date.now();
          c.original = c.content; // save = new baseline
          delete dirtyMap[String(p)];
          return true;
        } catch { return false; }
      },
      _startAutoSave, _stopAutoSave,
      _cacheWriteBlockAt,
      _registerCacheListener(fn: (msg: any) => void) { cacheUpdateListeners.add(fn); },
      _unregisterCacheListener(fn: (msg: any) => void) { cacheUpdateListeners.delete(fn); },
      // internal use
      _resolve: resolve,
      _resolveProviders: resolveProviders,
      _isText: isTextFile,
      _isViewableBinary: isViewableBinary,
      _detectFileType: detectFileType,
      _getEditor: () => editorRefHolder.ref && editorRefHolder.ref.current,
      _getActions: () => [...actions],
      _getServices: (lang: string) => services[lang] || null,
    };
    // Expose _bc for cross-tab broadcast ('delete' notifies after cache rebuild) — must run AFTER the
    // window.__aitiEditor assignment (before it, the defineProperty target is undefined → throws and aborts the whole register)
    Object.defineProperty(w.__aitiEditor, '_bc', { get: () => _bc, configurable: true });

    // Server preference async load (event-driven, no polling): once ready, fireActiveChange drives the reorder
    initPrefs();
  }

  // ── Session tombstones: record the sessionId (EditorApp logs file open/close with it) ──
  const STORAGE_KEY = "aiti-editor:session-id";
  // Unified session service (pi-web.session): when active, take root/canonical id and write back the tombstone;
  // fall back to tombstone/anon when unset/stale — no longer reading URL ?session= directly (unverified ids cause
  // phantom requests against deleted sessions). Getter form: follows automatically when the service arrives late (materialize before active).
  function currentSid(): string {
    const svcId = getRootSessionId();
    if (svcId) {
      try { localStorage.setItem(STORAGE_KEY, svcId); } catch { /* ignore */ }
      return svcId;
    }
    let stored: string | null = null;
    try { stored = localStorage.getItem(STORAGE_KEY); } catch { /* ignore */ }
    if (stored) return stored;
    // Anonymous client session id: CSPRNG (crypto.getRandomValues/randomUUID) instead of
    // Math.random so ids are not predictable; getRandomValues fallback covers engines
    // without randomUUID (e.g. insecure origins).
    const anon = "anon-" + (typeof crypto.randomUUID === "function"
      ? crypto.randomUUID()
      : Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) => b.toString(16).padStart(2, "0")).join(""));
    try { localStorage.setItem(STORAGE_KEY, anon); } catch { /* ignore */ }
    return anon;
  }
  const w2 = window as any;
  Object.defineProperty(w2.__aitiEditor, '_sessionId', { get: () => currentSid(), configurable: true });
  // Expose the session restore method (called by AppShell when opening the file area)
  w2.__aitiEditor._restoreSession = async () => {
    if (w2.__aitiEditor._sessionRestored) return;
    w2.__aitiEditor._sessionRestored = true;
    try {
      const r = await fetch(base + "/session-files?sessionId=" + encodeURIComponent(currentSid()) + "&t=" + Date.now(), { cache: "no-store" });
      const d = await r.json();
      if (d.ok && d.files && d.files.length > 0) {
        for (let i = 0; i < d.files.length; i++) {
          const entry = d.files[i];
          const p = typeof entry === "string" ? entry : entry?.path;
          const kind = typeof entry === "string" ? "file" : (entry?.kind || "file");
          if (!p) continue;
          setTimeout(() => {
            try {
              // Always open in background: the caller just explicitly opened a file/folder tab,
              // focus must stay there — the first history entry must not steal it (i===0 select:true)
              if (kind === "folder") ctx.openFolder?.(p, undefined, { select: false });
              else ctx.openFile?.(p, undefined, { select: false });
            } catch {}
          }, 50 + i * 30);
        }
      }
    } catch { /* session restore failure is non-blocking */ }
  };

  // ── Builtin registrations: language table + text provider ──
  for (const [ext, id] of Object.entries(LANG_EXT)) {
    w2.__aitiEditor.registerLanguage({ id, extensions: [ext] });
  }
  // Text provider (generic, priority default, matches every non-binary file)
  w2.__aitiEditor.registerEditorProvider({
    id: "aiti-editor.text",
    displayName: "Text Editor",
    selector: ["**"], // ** matches every path (including /)
    priority: "default",
    supportsEdit: true,
    about: {
      summary: t("Monaco 在线文本/代码编辑器（含 Markdown 双模式）"),
      capabilities: [
        t("语法高亮与补全（40+ 语言，TS/JS 智能提示、JSON 大纲、CSV 彩虹列）"),
        t("Markdown 编辑 / 分栏 / 预览（GFM、TOC、滚动同步、变更块定位、导出 HTML/PDF）"),
        t("HTML 编辑 / 分栏 / 预览（快速态看缓冲、真预览态走目录级预览路由；视口预设、报错回传、相对链接改道 dock）"),
        t("多编码打开与保存（UTF-8 / UTF-16 / GBK / Latin-1，含 BOM）"),
        t("保存冲突检测（外部修改 → 409 → 合并或覆盖）"),
        t("git 变更视图（工作区 vs HEAD：行级标注 / 左右 / 合并 / 大纲）"),
        t("未保存内容自动缓存（停手 2s + 页面关闭兜底，刷新后恢复）"),
        t("AI 选区（问 AI / 解释 / 重构 / 新会话）、@ 提及、同目录 ‹› 遍历"),
        t("YAML / TOML / SQL 一键格式化"),
      ],
      limits: [
        t("单文件超过 1MB 只读"),
        t("二进制文件不接管（交给对应查看器 / 编辑器扩展）"),
      ],
      vendor: "Monaco Editor (MIT)",
    },
  });

  // ── Language service bridge sample (M4): JSON outline (top-level key tree) + empty-value completion ──
  // O(n) outline + per-model-version memo: the old loop called text.split("\n") twice
  // per line (O(n²); 16k lines ≈ 100s) and Monaco's sticky scroll calls it on every
  // scroll — a 2MB session export froze the page on open. See docs large-file plan R0.
  let _jsonOutlineCache: { model: any; versionId: number; symbols: any[] } | null = null;
  w2.__aitiEditor.registerLanguageService({
    languageId: "json",
    triggerCharacters: ["."],
    outline: (model: any) => {
      try {
        if (typeof model?.getTextLength === "function" && model.getTextLength() > getRuntimeBytes().providerBytes) return [];
        let versionId = -1;
        try { versionId = typeof model?.getVersionId === "function" ? model.getVersionId() : -1; } catch { versionId = -1; }
        if (_jsonOutlineCache && _jsonOutlineCache.model === model && _jsonOutlineCache.versionId === versionId) {
          return _jsonOutlineCache.symbols;
        }
        const symbols = outlineJson(String(model?.getValue?.() || "")).map((s: any) => ({
          name: s.name,
          kind: "Property",
          range: { startLineNumber: s.line, startColumn: 1, endLineNumber: s.line, endColumn: 1 },
          selectionRange: { startLineNumber: s.line, startColumn: 1, endLineNumber: s.line, endColumn: 1 },
        }));
        _jsonOutlineCache = { model, versionId, symbols };
        return symbols;
      } catch { return []; } // disposed model (editor rebuilt mid-request) → no symbols
    },
    completion: (text: string, line: number, col: number) => {
      if (text.length > getRuntimeBytes().cacheBytes) return []; // per-keystroke split of a multi-MB doc is pointless here
      const lineText = text.split("\n")[line - 1] || "";
      const prefix = lineText.slice(0, col - 1);
      if (/"[a-zA-Z_]*$/.test(prefix)) {
        return [
          { label: "key", kind: "Property", insertText: "\"key\": \"\"", detail: t("JSON 键") },
          { label: "value", kind: "Value", insertText: "\"value\"", detail: t("JSON 值") },
        ];
      }
      return [];
    },
  });

  // ── Language services: TOML / SQL. Deliberately NO formatter for YAML / CSV:
  // a js-yaml load/dump "formatter" strips comments and reorders keys, and CSV
  // "alignment" re-serializes raw data — format-on-save would silently corrupt
  // documents. YAML stays diagnostics-only (js-yaml); SQL keeps sql-formatter
  // (comment-preserving, vendor lazy-loaded). ──
  w2.__aitiEditor.registerLanguageService({ languageId: "toml", format: (text: string) => formatToml(text) });

  let _sqlFmtPromise: Promise<any> | null = null;
  const loadSqlFormatter = (): Promise<any> => {
    if ((window as any).sqlFormatter) return Promise.resolve((window as any).sqlFormatter);
    if (_sqlFmtPromise) return _sqlFmtPromise;
    _sqlFmtPromise = loadVendorGlobal(base + '/assets/vendor/sql-formatter.min.js', 'sqlFormatter');
    return _sqlFmtPromise;
  };
  w2.__aitiEditor.registerLanguageService({
    languageId: "sql",
    format: (text: string) => {
      if (!(window as any).sqlFormatter) { loadSqlFormatter(); return text; }
      try {
        return (window as any).sqlFormatter.format(text, { language: 'sql', tabWidth: 2 });
      } catch { return text; }
    },
  });

  // ── Builtin binary-file render providers (image/video/audio/PDF/archive) ──
  const BINARY_PROVIDERS = [
    {
      id: "aiti-editor.image",
      displayName: "Image Viewer",
      selector: { extensions: [".png", ".jpg", ".jpeg", ".gif", ".webp", ".bmp", ".ico", ".avif", ".heic", ".svg"] },
      priority: "default",
      supportsEdit: false,
      about: {
        summary: t("原生图片查看器"),
        capabilities: [t("缩放 / 平移 / 100% 复位"), t("EXIF 信息读取")],
        limits: [t("仅浏览器可解码的格式"), t("只读")],
        vendor: "Browser-native <img>",
      },
    },
    {
      id: "aiti-editor.video",
      displayName: "Video Player",
      selector: { extensions: [".mp4", ".webm", ".avi", ".mov", ".mkv"] },
      priority: "default",
      supportsEdit: false,
      about: {
        summary: t("原生视频播放器"),
        capabilities: [t("Range 流式播放（拖进度条不整载）"), t("时长显示"), t("文件变化实时跟随（watch）")],
        limits: [t("取决于浏览器解码器（mp4/webm/ogg 系友好；部分 .avi/.mkv 可能无法解码）"), t("只读")],
        vendor: "Browser-native <video>",
      },
    },
    {
      id: "aiti-editor.audio",
      displayName: "Audio Player",
      selector: { extensions: [".mp3", ".wav", ".ogg", ".flac", ".m4a", ".aac", ".opus", ".mid"] },
      priority: "default",
      supportsEdit: false,
      about: {
        summary: t("原生音频播放器"),
        capabilities: [t("流式播放"), t("时长显示"), t("文件变化实时跟随（watch）")],
        limits: [t("取决于浏览器解码器（.mid 多数浏览器不可播）"), t("只读")],
        vendor: "Browser-native <audio>",
      },
    },
    {
      id: "aiti-editor.pdf",
      displayName: "PDF Viewer",
      selector: { extensions: [".pdf"] },
      priority: "default",
      supportsEdit: false,
      about: {
        summary: t("PDF 只读预览"),
        capabilities: [t("浏览器内置 PDF 引擎渲染")],
        limits: [t("只读（编辑 / 批注请用专业 PDF 工具）")],
        vendor: "Browser-native <iframe>",
      },
    },
    {
      id: "aiti-editor.archive",
      displayName: "Archive Viewer",
      selector: { extensions: [".zip", ".tar", ".tgz", ".tar.gz", ".tar.bz2", ".tar.xz", ".tar.zst", ".7z", ".rar", ".cab", ".iso", ".wim", ".dmg"] },
      priority: "default",
      supportsEdit: false,
      about: {
        summary: t("压缩包浏览（纯 JS 优先 + 7-Zip 兜底）"),
        capabilities: [t("zip/tar/7z/rar/cab/iso 等列出清单"), t("压缩包内文件点击提取并打开"), t("7za 缺失时自动下载 portable 版（客户机零安装）")],
        limits: [t("加密 / 带密码压缩包不支持"), t("只读（解包请用命令行）")],
        vendor: "yauzl / tar-stream / 7-Zip (LGPL)",
      },
    },
  ];
  for (const bp of BINARY_PROVIDERS) {
    w2.__aitiEditor.registerEditorProvider(bp);
  }

  // ── Builtin: legacy formats (.doc/.ppt/odt/odp) → soffice → read-only PDF preview (capability matrix: read ✅ write ❌; nudges toward docx) ──
  w2.__aitiEditor.registerEditorProvider({
    id: "aiti-editor.doc-pdf",
    displayName: t("旧格式转 PDF 预览"),
    sourceExt: "aiti-editor",
    selector: { extensions: [".doc", ".ppt", ".pptx", ".odt", ".odp"] },
    priority: "default",
    capabilities: ["preview"],
    supportsEdit: false,
    about: {
      summary: t("老格式（.doc / .ppt / .pptx / .odt / .odp）经 soffice 转 PDF 只读预览"),
      capabilities: [t("PDF 只读预览（浏览器原生渲染，可缩放 / 打印 / 下载）"), t("转换结果按 mtime 键控缓存——二次打开秒开"), t("单文件上限 50MB")],
      limits: [
        t("只读：编辑请先另存 / 转换为 .docx（Word）"),
        t("首次打开需数秒（soffice 无头转换）；排版保真取决于 LibreOffice 对原格式的还原度"),
        t("并发转换时会提示稍后重试"),
      ],
      vendor: "LibreOffice headless (MPL-2.0)",
    },
    render(host: any, ctx: { filePath: string }) {
      const el = document.createElement("div");
      el.style.cssText = "position:relative;display:flex;flex-direction:column;height:100%;background:var(--bg,#fff);overflow:hidden;";
      let panelEl: HTMLElement | null = null;
      const showSofficePanel = () => {
        if (panelEl) return;
        panelEl = buildSofficeMissingPanel({
          apiUrl: (p: string) => apiUrl(p),
          filePath: ctx.filePath,
          targetLabel: "PDF",
          onClose: () => { try { panelEl?.remove(); } catch { /* ignore */ } panelEl = null; },
        });
        el.appendChild(panelEl);
      };
      // soffice precheck: missing → degraded panel (install/config guidance + download/VM alternatives); conversion flow not entered
      fetchSofficeStatus((p) => apiUrl(p)).then((st) => {
        if (st && st.available === false) showSofficePanel();
      }).catch(() => { /* status unreachable: keep the normal flow; degrades the same way on failure */ });
      const bar = document.createElement("div");
      bar.style.cssText = "display:flex;align-items:center;gap:8px;padding:5px 12px;font-size:11px;color:var(--text-dim,#888);border-bottom:1px solid var(--border,#e0e0e0);flex-shrink:0;";
      const tipSpan = document.createElement("span");
      tipSpan.style.flex = "1 1 auto";
      tipSpan.textContent = t("旧格式只读预览（soffice 转 PDF）");
      bar.appendChild(tipSpan);
      const convBtn = document.createElement("button");
      convBtn.type = "button";
      const isDoc = /\.doc$/i.test(ctx.filePath);
      if (isDoc) {
        convBtn.textContent = t("转为 .docx 并打开");
        convBtn.title = t("后台转换为同名 -fromdoc.docx 副本（不覆盖原文件与已有文件）并自动打开");
        convBtn.style.cssText = "padding:2px 10px;font-size:11px;font-weight:600;border:1px solid var(--border,#d0d0d0);border-radius:6px;background:var(--bg,#fff);cursor:pointer;color:var(--text,#1a1a1a);font-family:inherit;";
        convBtn.onclick = async () => {
          convBtn.disabled = true;
          convBtn.textContent = t("转换中…");
          try {
            const r = await fetch(getBase() + "/convert-saveas", {
              method: "POST", cache: "no-store", headers: { "content-type": "application/json" },
              body: JSON.stringify({ filePath: ctx.filePath }),
            }).then((x: any) => x.json());
            if (!r.ok) throw new Error(r.error || t("转换失败"));
            tipSpan.textContent = t("已创建 {name}，正在打开…", { name: String(r.newPath || "").split("/").pop() });
            try { (window as any).__aitiEditor?.openFile(r.newPath); } catch { /* open failure stays silent */ }
          } catch (e: any) {
            convBtn.disabled = false;
            convBtn.textContent = t("转为 .docx 并打开");
            tipSpan.textContent = t("转换失败：{msg}", { msg: String((e && e.message) || e) });
            showSofficePanel();
          }
        };
        bar.appendChild(convBtn);
      }
      const wrap = document.createElement("div");
      wrap.style.cssText = "flex:1;min-height:0;position:relative;";
      const loading = document.createElement("div");
      loading.style.cssText = "position:absolute;inset:0;display:flex;align-items:center;justify-content:center;color:var(--text-muted,#888);font-size:13px;background:var(--bg,#fff);";
      loading.textContent = t("正在转换（soffice）…首次约需数秒");
      const frame = document.createElement("iframe");
      frame.title = "doc-pdf-preview";
      frame.style.cssText = "width:100%;height:100%;border:none;opacity:0;";
      frame.onload = () => { frame.style.opacity = "1"; try { loading.remove(); } catch { /* ignore */ } };
      wrap.append(loading, frame);
      el.append(bar, wrap);
      let dead = false;
      let blobUrl = "";
      (async () => {
        try {
          const ticket = await ensureEditorTicket(ctx.filePath);
          const r = await fetch(getBase() + "/t/" + ticket + "/doc-pdf", { cache: "no-store" });
          if (dead) return;
          if (!r.ok) {
            const d = await r.json().catch(() => ({} as any));
            loading.textContent = d.error || t("转换失败 ({status})", { status: r.status });
            loading.style.color = "var(--danger, #f87171)";
            return;
          }
          const ct = r.headers.get("content-type") || "";
          if (!ct.includes("pdf")) { loading.textContent = t("转换结果异常（非 PDF）"); loading.style.color = "var(--danger, #f87171)"; return; }
          blobUrl = URL.createObjectURL(await r.blob());
          frame.src = blobUrl;
        } catch (e: any) {
          if (!dead) { loading.textContent = String((e && e.message) || e); loading.style.color = "var(--danger, #f87171)"; }
        }
      })();
      return {
        el,
        dispose() {
          dead = true;
          if (blobUrl) { try { URL.revokeObjectURL(blobUrl); } catch { /* ignore */ } }
        },
      };
    },
  });

  // ── Builtin registrations: md fence renderers (md-plugins M0) — mermaid dogfoods as the first opt-in consumer.
  //    Must flush before the late-arrival queue: builtins always priority:"default" and sit first ⇒ builtins win same-priority ties. ──
  // Translate at registration time: module top-level runs before __setCtx, so t() there would
  // freeze the key. displayName is the only user-visible string in this registration.
  w2.__aitiEditor.registerMdRenderer({ ...mermaidRenderer, displayName: t(mermaidRenderer.displayName || "") });

  // ── Late-provider buffered replay (§1.5): when aiti-editor loads after an implementation extension, that extension pushes
  //    its registration fn into __aitiEditorQueue; the registry drains it once ready, then broadcasts registry-ready.
  //    Must flush AFTER builtin registration: third-party providers at equal priority queue after builtins (registration order). ──
  const lateQueue = (w2 as any).__aitiEditorQueue;
  if (Array.isArray(lateQueue)) {
    (w2 as any).__aitiEditorQueue = [];
    for (const fn of lateQueue) {
      if (typeof fn !== "function") continue;
      try { fn(); } catch (e) { console.error("[aiti-editor] queue registration failed:", e); }
    }
  }
  try { window.dispatchEvent(new CustomEvent("aiti-editor:registry-ready")); } catch { /* ignore */ }
}

// ── js-yaml vendor lazy-load (module-level singleton; shared by YAML diagnostics) ──
let _jsyamlPromise: Promise<any> | null = null;
export function loadJsYaml(): Promise<any> {
  if ((window as any).jsyaml) return Promise.resolve((window as any).jsyaml);
  if (_jsyamlPromise) return _jsyamlPromise;
  _jsyamlPromise = loadVendorGlobal(getBase() + '/assets/vendor/js-yaml.min.js', 'jsyaml');
  return _jsyamlPromise;
}

/**
 * Fence renderer descriptors (for preview srcdoc construction: per language, the effective provider's lang + theme-evaluated css).
 * markdown.ts itself has zero window dependencies (directly testable via node --test), so singleton reads are centralized here.
 */
export function mdFenceDescriptors(dark: boolean): Array<{ lang: string; css: string }> {
  const we: any = (window as any).__aitiEditor;
  try { return typeof we?.mdFenceDescriptors === "function" ? we.mdFenceDescriptors(dark) : []; } catch { return []; }
}

// Language inference (looked up from the registry)
export function detectLanguage(fp: string): string {
  const we: any = (window as any).__aitiEditor;
  const resolved = we?._resolve?.(fp);
  if (resolved && resolved.languageId) return resolved.languageId;
  const ext = fp.split(".").pop()?.toLowerCase() || "";
  return LANG_EXT[ext] || "plaintext";
}

// Takeover decision: non-empty hit queue → take over (§1.6); text / renderable-binary fallback. Pure logic lives in arbiter.shouldTakeover
export function canTakeover(fp: string): boolean {
  const we: any = (window as any).__aitiEditor;
  return shouldTakeover({
    chainLength: (we?._resolveProviders?.(fp) || []).length,
    isText: we._isText(fp),
    isViewableBinary: we._isViewableBinary(fp),
  });
}
