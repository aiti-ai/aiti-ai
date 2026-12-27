/**
 * json-editor — CodeMirror 6 JSON editor for scene.json.
 *
 * Features: JSON syntax highlighting, line numbers, folding, bracket matching,
 * search (Mod-F), JSON lint (parse errors + scene step diagnostics), selected-step
 * highlight + scroll-into-view, formatting, save/run keybindings.
 */
import { useEffect, useRef } from "react";
import { EditorState, StateEffect, StateField, type Extension } from "@codemirror/state";
import { EditorView, Decoration, keymap, type DecorationSet } from "@codemirror/view";
import { basicSetup } from "codemirror";
import { json } from "@codemirror/lang-json";
import { forceLinting, linter, lintGutter, type Diagnostic } from "@codemirror/lint";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import { findStepRanges, jsonErrorOffset } from "./json-ranges";
import { diffCommonSpan } from "../../shared/scene-map";

export interface JsonErrorMark {
  stepIndex?: number | null;
  message: string;
  severity?: "error" | "warning" | "info";
}

interface Props {
  value: string;
  onChange: (next: string) => void;
  selectedStep?: number | null;
  errors?: JsonErrorMark[];
  onSave?: () => void;
  onRun?: () => void;
  onView?: (view: EditorView | null) => void;
  /** Non-empty text selection in the editor (display line numbers, 1-based,
   *  inclusive); null when the selection is empty. Drives the layer-3 "@ AI
   *  selection" context. */
  onSelection?: (sel: { lineStart: number; lineEnd: number; text: string } | null) => void;
  style?: Record<string, string | number>;
}

const setStepSel = StateEffect.define<{ from: number; to: number } | null>();

const stepSelField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(deco, tr) {
    deco = deco.map(tr.changes);
    for (const e of tr.effects) {
      if (e.is(setStepSel)) {
        deco = e.value ? Decoration.set([Decoration.mark({ class: "cm-demo-step-sel" }).range(e.value.from, e.value.to)]) : Decoration.none;
      }
    }
    return deco;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const demoTheme = EditorView.theme({
  "&": { height: "100%", backgroundColor: "transparent", color: "var(--text)", fontSize: "12px" },
  ".cm-scroller": { fontFamily: "ui-monospace,SFMono-Regular,Menlo,Consolas,monospace", lineHeight: "1.55", overflow: "auto" },
  ".cm-content": { caretColor: "var(--text)", padding: "6px 0" },
  ".cm-gutters": { backgroundColor: "transparent", color: "var(--text-muted)", borderRight: "1px solid var(--border)" },
  ".cm-activeLine": { backgroundColor: "rgba(99,102,241,.06)" },
  ".cm-activeLineGutter": { backgroundColor: "rgba(99,102,241,.08)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground": { backgroundColor: "rgba(99,102,241,.22)" },
  ".cm-demo-step-sel": { backgroundColor: "rgba(99,102,241,.13)", outline: "1px solid rgba(99,102,241,.35)", borderRadius: "2px" },
  ".cm-tooltip": { backgroundColor: "var(--bg)", color: "var(--text)", border: "1px solid var(--border)" },
  ".cm-panels": { backgroundColor: "var(--bg)", color: "var(--text)", borderTop: "1px solid var(--border)" },
  ".cm-searchMatch": { backgroundColor: "rgba(245,158,11,.28)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "rgba(245,158,11,.5)" },
});

const demoHighlight = HighlightStyle.define([
  { tag: tags.propertyName, color: "#7c3aed" },
  { tag: tags.string, color: "#0d9488" },
  { tag: tags.number, color: "#d97706" },
  { tag: [tags.bool, tags.null], color: "#dc2626", fontWeight: "600" },
  { tag: tags.punctuation, color: "var(--text-muted)" },
]);

/** Format the JSON document in place (no-op on parse errors). */
export function formatJsonDoc(view: EditorView): boolean {
  const text = view.state.doc.toString();
  try {
    const next = JSON.stringify(JSON.parse(text), null, 2);
    view.dispatch({ changes: { from: 0, to: text.length, insert: next } });
    return true;
  } catch { return false; }
}

export function JsonEditor({ value, onChange, selectedStep, errors, onSave, onRun, onView, onSelection, style }: Props) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  const valueRef = useRef(value);
  const errorsRef = useRef<JsonErrorMark[]>(errors || []);
  const saveRef = useRef(onSave);
  const runRef = useRef(onRun);
  const selRef = useRef(onSelection);
  const syncing = useRef(false);
  const lastSelected = useRef<number | null | undefined>(undefined);
  valueRef.current = value;
  errorsRef.current = errors || [];
  saveRef.current = onSave;
  runRef.current = onRun;
  selRef.current = onSelection;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const extensions: Extension[] = [
      basicSetup,
      json(),
      demoTheme,
      syntaxHighlighting(demoHighlight),
      stepSelField,
      lintGutter(),
      linter((view) => {
        const text = view.state.doc.toString();
        const out: Diagnostic[] = [];
        try {
          JSON.parse(text);
        } catch (e) {
          const msg = String((e as Error)?.message || e);
          const pos = jsonErrorOffset(msg, text);
          out.push({ from: pos, to: Math.min(text.length, pos + 1), severity: "error", message: "JSON: " + msg });
        }
        const ranges = findStepRanges(text);
        for (const er of errorsRef.current) {
          if (er.stepIndex !== undefined && er.stepIndex !== null && ranges[er.stepIndex]) {
            const r = ranges[er.stepIndex];
            out.push({ from: r.from, to: r.to, severity: er.severity || "warning", message: er.message });
          }
        }
        return out;
      }),
      keymap.of([
        { key: "Mod-s", preventDefault: true, run: () => { saveRef.current?.(); return true; } },
        { key: "Mod-Enter", preventDefault: true, run: () => { runRef.current?.(); return true; } },
      ]),
      EditorView.updateListener.of((u) => {
        if ((u.selectionSet || u.docChanged) && selRef.current) {
          const sel = u.state.selection.main;
          if (sel.empty) selRef.current(null);
          else {
            const fromLine = u.state.doc.lineAt(sel.from);
            const toLine = u.state.doc.lineAt(sel.to);
            selRef.current({ lineStart: fromLine.number, lineEnd: toLine.number, text: u.state.doc.sliceString(sel.from, sel.to) });
          }
        }
        if (!u.docChanged || syncing.current) return;
        onChange(u.state.doc.toString());
      }),
    ];
    const view = new EditorView({
      state: EditorState.create({ doc: valueRef.current, extensions }),
      parent: host,
    });
    viewRef.current = view;
    onView?.(view);
    return () => {
      view.destroy();
      viewRef.current = null;
      onView?.(null);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // external value → editor: minimal diff span, not a whole-document replace —
  // cursor and scroll survive external scene.json edits (the old full replace
  // jumped the caret to the top and scrolled away = the "skipping lines" bug).
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const current = view.state.doc.toString();
    if (current === value) return;
    const { prefixLen, suffixLen } = diffCommonSpan(current, value);
    const from = prefixLen;
    const to = current.length - suffixLen;
    const insert = value.slice(prefixLen, value.length - suffixLen);
    if (from === to && insert === "") return;
    syncing.current = true;
    view.dispatch({ changes: { from, to, insert } });
    syncing.current = false;
  }, [value]);

  // selected step → decoration + scroll
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const ranges = findStepRanges(view.state.doc.toString());
    const r = selectedStep !== null && selectedStep !== undefined ? ranges[selectedStep] : null;
    // don't scroll on every keystroke: only when the selection changes or the editor
    // is not focused (external structured edit)
    const changed = lastSelected.current !== selectedStep;
    lastSelected.current = selectedStep;
    const shouldScroll = !!r && changed;
    view.dispatch({
      effects: [
        setStepSel.of(r || null),
        ...(shouldScroll ? [EditorView.scrollIntoView(r.from, { y: "center" })] : []),
      ],
    });
  }, [selectedStep, value]);

  // external diagnostics → force re-lint
  useEffect(() => {
    const view = viewRef.current;
    if (view) void forceLinting(view);
  }, [errors]);

  // container resize (fullscreen toggle)
  useEffect(() => {
    const id = setTimeout(() => viewRef.current?.requestMeasure(), 60);
    return () => clearTimeout(id);
  }, [style?.height, style?.display]);

  return <div ref={hostRef} style={{ height: "100%", minHeight: 0, overflow: "hidden", borderRadius: 8, border: "1px solid var(--border)", background: "var(--bg)", ...style }} />;
}
