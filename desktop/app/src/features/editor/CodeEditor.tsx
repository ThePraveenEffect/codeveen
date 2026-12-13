// Code editor surface — CodeMirror 6: Crown Night token colours
// (CodeVeen original — no VS Code yellow), line numbers, brackets,
// fold gutter, undo, find/replace, optional minimap.
//
// Per-tab view state: cursor + scroll are saved per path (in memory
// and localStorage) and restored on tab switch — switching files no
// longer throws you back to line 1.
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { setEditorContext } from "../../services/editorContext";
import { EditorState, Compartment, Transaction, type Extension } from "@codemirror/state";
import {
  EditorView,
  lineNumbers,
  highlightActiveLine,
  highlightActiveLineGutter,
  drawSelection,
  keymap,
} from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab, toggleComment, moveLineUp, moveLineDown, copyLineDown } from "@codemirror/commands";
import {
  bracketMatching,
  indentOnInput,
  indentUnit,
  foldGutter,
  foldKeymap,
  syntaxHighlighting,
} from "@codemirror/language";
import { autocompletion, closeBrackets, closeBracketsKeymap, completionKeymap } from "@codemirror/autocomplete";
import { crownNight, editorTheme } from "./editorTheme";
import {
  search,
  SearchQuery,
  setSearchQuery,
  getSearchQuery,
  findNext,
  findPrevious,
  replaceNext,
  replaceAll,
  selectNextOccurrence,
  selectSelectionMatches,
  searchKeymap,
} from "@codemirror/search";
import { javascript } from "@codemirror/lang-javascript";
import { json } from "@codemirror/lang-json";
import { html } from "@codemirror/lang-html";
import { css } from "@codemirror/lang-css";
import { markdown } from "@codemirror/lang-markdown";
import { python } from "@codemirror/lang-python";
import { rust } from "@codemirror/lang-rust";
import { showMinimap } from "@replit/codemirror-minimap";

export type FindOptions = { caseSensitive: boolean; wholeWord: boolean; regex: boolean };
export type FindInfo = { count: number; index: number }; // index is 1-based, 0 = none selected

export type CodeEditorHandle = {
  focus: () => void;
  /** The live CodeMirror view, for commands the page-level key
   *  handler delegates (toggle comment, etc.). null before mount. */
  view: () => EditorView | null;
  setFind: (query: string, opts: FindOptions, replacement?: string) => FindInfo;
  findNextMatch: () => FindInfo;
  findPrevMatch: () => FindInfo;
  replaceNextMatch: (replacement: string) => FindInfo;
  replaceAllMatches: (replacement: string) => number;
  getSelectionText: () => string;
  gotoLine: (line: number) => void;
  gotoLineCol: (line: number, col: number) => void;
};

function languageFor(path: string) {
  const name = (path.split("/").pop() ?? "").toLowerCase();
  const ext = name.includes(".") ? name.split(".").pop() ?? "" : "";
  switch (ext) {
    case "ts":
    case "tsx":
    case "mts":
    case "cts":
      return javascript({ typescript: true, jsx: true });
    case "js":
    case "jsx":
    case "mjs":
    case "cjs":
      return javascript({ jsx: true });
    case "json":
    case "jsonc":
      return json();
    case "html":
    case "htm":
    case "xml":
    case "svg":
      return html();
    case "css":
    case "scss":
      return css();
    case "md":
    case "markdown":
      return markdown();
    case "py":
      return python();
    case "rs":
      return rust();
    default:
      return [];
  }
}

// ---- per-tab view state (cursor + scroll), restored on switch ----
type ViewState = { anchor: number; head: number; scrollTop: number };
const viewStates = new Map<string, ViewState>();
const CURSOR_KEY = "codeveen-editor-cursors";

function loadCursors(): Record<string, { line: number; col: number }> {
  try {
    return JSON.parse(localStorage.getItem(CURSOR_KEY) || "{}");
  } catch {
    return {};
  }
}

function saveCursor(path: string, line: number, col: number) {
  try {
    const all = loadCursors();
    all[path] = { line, col };
    const keys = Object.keys(all);
    if (keys.length > 200) for (const k of keys.slice(0, keys.length - 200)) delete all[k];
    localStorage.setItem(CURSOR_KEY, JSON.stringify(all));
  } catch {
    // storage unavailable — in-memory state still works
  }
}

/** Minimal prefix/suffix diff so an external edit (same file open in
 * the other split group) doesn't yank this view's cursor to 0. */
function diffChange(oldText: string, newText: string): { from: number; to: number; insert: string } | null {
  if (oldText === newText) return null;
  let from = 0;
  const maxPrefix = Math.min(oldText.length, newText.length);
  while (from < maxPrefix && oldText[from] === newText[from]) from++;
  let oldEnd = oldText.length;
  let newEnd = newText.length;
  while (oldEnd > from && newEnd > from && oldText[oldEnd - 1] === newText[newEnd - 1]) {
    oldEnd--;
    newEnd--;
  }
  return { from, to: oldEnd, insert: newText.slice(from, newEnd) };
}

function findInfo(view: EditorView): FindInfo {
  const q = getSearchQuery(view.state);
  if (!q.search) return { count: 0, index: 0 };
  let count = 0;
  let index = 0;
  const sel = view.state.selection.main;
  const cursor = q.getCursor(view.state);
  for (let r = cursor.next(); !r.done; r = cursor.next()) {
    count++;
    if (r.value.from === sel.from && r.value.to === sel.to) index = count;
    if (count > 10000) break;
  }
  return { count, index };
}

/** Folding UI: the gutter arrows plus the fold keymap. Lives behind a
 *  compartment so a new EditorState (tab switch) can restyle it back. */
function foldExtensions(): Extension {
  return [foldGutter(), keymap.of(foldKeymap)];
}

/** Minimap extension, or nothing when the setting is off. */
function minimapExtensions(minimap: boolean): Extension {
  if (!minimap) return [];
  return showMinimap.of({
    create: () => ({ dom: document.createElement("div") }),
    // The previous config only supplied a blank div, so the minimap
    // strip mounted, took up space, and drew nothing: the "Minimap"
    // setting looked broken. "characters" paints each line's real text
    // in its syntax colour, so the strip shows the file's shape.
    displayText: "characters",
    showOverlay: "always",
  });
}

export const CodeEditor = forwardRef<
  CodeEditorHandle,
  {
    path: string;
    content: string;
    fontSize: number;
    fontFamily: string;
    tabSize: number;
    showLineNumbers: boolean;
    minimap: boolean;
    wrap: boolean;
    onChange: (content: string) => void;
    onCursor: (line: number, col: number) => void;
    onFocus?: () => void;
  }
>(function CodeEditor(
  { path, content, fontSize, fontFamily, tabSize, showLineNumbers, minimap, wrap, onChange, onCursor, onFocus },
  ref,
) {
  const hostRef = useRef<HTMLDivElement>(null);
  const viewRef = useRef<EditorView | null>(null);
  const langCompartment = useRef(new Compartment());
  const themeCompartment = useRef(new Compartment());
  const wrapCompartment = useRef(new Compartment());
  const gutterCompartment = useRef(new Compartment());
  const indentCompartment = useRef(new Compartment());
  const minimapCompartment = useRef(new Compartment());
  const foldCompartment = useRef(new Compartment());
  const callbacks = useRef({ onChange, onCursor, onFocus });
  callbacks.current = { onChange, onCursor, onFocus };
  const pathRef = useRef(path);
  const applyingExternal = useRef(false);
  const lastCursorSave = useRef("");

  const gotoLineCol = (line: number, col: number) => {
    const view = viewRef.current;
    if (!view) return;
    const doc = view.state.doc;
    const clampedLine = Math.max(1, Math.min(line, doc.lines));
    const lineObj = doc.line(clampedLine);
    const pos = Math.min(lineObj.from + Math.max(0, col - 1), lineObj.to);
    view.dispatch({
      selection: { anchor: pos },
      effects: EditorView.scrollIntoView(pos, { y: "center" }),
    });
    view.focus();
  };

  useImperativeHandle(ref, () => ({
    focus: () => viewRef.current?.focus(),
    view: () => viewRef.current,
    setFind: (query: string, opts: FindOptions, replacement = "") => {
      const view = viewRef.current;
      if (!view) return { count: 0, index: 0 };
      if (!query) {
        view.dispatch({ effects: setSearchQuery.of(new SearchQuery({ search: "" })) });
        return { count: 0, index: 0 };
      }
      const q = new SearchQuery({
        search: query,
        caseSensitive: opts.caseSensitive,
        wholeWord: opts.wholeWord,
        regexp: opts.regex,
        replace: replacement,
      });
      view.dispatch({ effects: setSearchQuery.of(q) });
      return findInfo(view);
    },
    findNextMatch: () => {
      const view = viewRef.current;
      if (!view) return { count: 0, index: 0 };
      findNext(view);
      return findInfo(view);
    },
    findPrevMatch: () => {
      const view = viewRef.current;
      if (!view) return { count: 0, index: 0 };
      findPrevious(view);
      return findInfo(view);
    },
    replaceNextMatch: (replacement: string) => {
      const view = viewRef.current;
      if (!view) return { count: 0, index: 0 };
      const q = getSearchQuery(view.state);
      if (q.replace !== replacement) {
        view.dispatch({
          effects: setSearchQuery.of(
            new SearchQuery({
              search: q.search,
              caseSensitive: q.caseSensitive,
              wholeWord: q.wholeWord,
              regexp: q.regexp,
              replace: replacement,
            }),
          ),
        });
      }
      replaceNext(view);
      return findInfo(view);
    },
    replaceAllMatches: (replacement: string) => {
      const view = viewRef.current;
      if (!view) return 0;
      const before = findInfo(view).count;
      const q = getSearchQuery(view.state);
      view.dispatch({
        effects: setSearchQuery.of(
          new SearchQuery({
            search: q.search,
            caseSensitive: q.caseSensitive,
            wholeWord: q.wholeWord,
            regexp: q.regexp,
            replace: replacement,
          }),
        ),
      });
      replaceAll(view);
      return before;
    },
    getSelectionText: () => {
      const view = viewRef.current;
      if (!view) return "";
      const sel = view.state.selection.main;
      return sel.empty ? "" : view.state.doc.sliceString(sel.from, sel.to);
    },
    gotoLine: (line: number) => gotoLineCol(line, 1),
    gotoLineCol,
  }));

  // Extension set for a fresh EditorState. Rebuilt per file: a new
  // state resets undo history, so Ctrl+Z in file B can never revert
  // to file A's text (the old whole-doc dispatch swap polluted the
  // history — undo across a tab switch could overwrite B with A).
  const makeExtensions = (docPath: string): Extension[] => [
        gutterCompartment.current.of(showLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : []),
        highlightActiveLine(),
        drawSelection(),
        foldCompartment.current.of(foldExtensions()),
        bracketMatching(),
        closeBrackets(),
        autocompletion(),
        indentOnInput(),
        indentCompartment.current.of([EditorState.tabSize.of(tabSize), indentUnit.of(" ".repeat(tabSize))]),
        history(),
        search(),
        syntaxHighlighting(crownNight),
        langCompartment.current.of(languageFor(docPath)),
        themeCompartment.current.of(editorTheme(fontSize, fontFamily)),
        wrapCompartment.current.of(wrap ? EditorView.lineWrapping : []),
        minimapCompartment.current.of(minimapExtensions(minimap)),
        keymap.of([
          { key: "Mod-/", run: toggleComment },
          { key: "Alt-ArrowUp", run: moveLineUp },
          { key: "Alt-ArrowDown", run: moveLineDown },
          { key: "Shift-Alt-ArrowDown", run: copyLineDown },
          { key: "Mod-d", run: selectNextOccurrence },
          { key: "Shift-Mod-l", run: selectSelectionMatches },
          indentWithTab,
          ...closeBracketsKeymap,
          ...completionKeymap,
          // CodeMirror's own find. Without this, Ctrl+F inside the
          // editor was handled by our page-level handler and the search
          // panel extension had no key at all, so the browser's find
          // bar opened over the app on some platforms.
          ...searchKeymap,
          ...defaultKeymap,
          ...historyKeymap,
        ]),
        EditorView.domEventHandlers({
          focus: () => callbacks.current.onFocus?.(),
        }),
        EditorView.updateListener.of((update) => {
          if (update.docChanged && !applyingExternal.current) {
            callbacks.current.onChange(update.state.doc.toString());
          }
          if (update.selectionSet || update.docChanged) {
            const pos = update.state.selection.main.head;
            const line = update.state.doc.lineAt(pos);
            const col = pos - line.from + 1;
            callbacks.current.onCursor(line.number, col);
            const saveKey = `${pathRef.current}:${line.number}:${col}`;
            if (saveKey !== lastCursorSave.current) {
              lastCursorSave.current = saveKey;
              saveCursor(pathRef.current, line.number, col);
            }
            const sel = update.state.selection.main;
            const selText = sel.empty ? "" : update.state.doc.sliceString(sel.from, sel.to);
            setEditorContext({
              path: pathRef.current,
              selectionText: selText.slice(0, 8000),
              selectionFromLine: update.state.doc.lineAt(sel.from).number,
              selectionToLine: update.state.doc.lineAt(sel.to).number,
            });
          }
        }),
  ];

  // Create the view once; a fresh EditorState per file (see above).
  useEffect(() => {
    if (!hostRef.current) return;
    const state = EditorState.create({
      doc: content,
      extensions: makeExtensions(path),
    });
    const view = new EditorView({ state, parent: hostRef.current });
    viewRef.current = view;
    // Restore cursor for the first file (restart restore).
    const saved = loadCursors()[pathRef.current];
    if (saved && (saved.line > 1 || saved.col > 1)) gotoLineCol(saved.line, saved.col);
    return () => {
      view.destroy();
      viewRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // File switch: save outgoing view state, swap document + language,
  // restore incoming cursor/scroll.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    if (pathRef.current !== path) {
      const sel = view.state.selection.main;
      viewStates.set(pathRef.current, {
        anchor: sel.anchor,
        head: sel.head,
        scrollTop: view.scrollDOM.scrollTop,
      });
      pathRef.current = path;
      // Fresh state, not a whole-doc dispatch: a dispatch would be
      // recorded in undo history, letting Ctrl+Z resurrect the
      // previous file's text into this buffer.
      applyingExternal.current = true;
      view.setState(EditorState.create({ doc: content, extensions: makeExtensions(path) }));
      applyingExternal.current = false;
      // A fresh EditorState also forgets folded ranges. Without this
      // every Ctrl+Tab unfolded the whole file, which made the fold
      // gutter useless for anyone navigating a long file. setState
      // keeps the compartment instances, so the effect that follows
      // applied -- minimap on/off -- did not need to re-run and never
      // did: toggling the setting then coming back to the tab
      // resurrected the minimap. Re-apply both explicitly.
      view.dispatch({
        effects: [
          foldCompartment.current.reconfigure(foldExtensions()),
          minimapCompartment.current.reconfigure(minimapExtensions(minimap)),
        ],
      });
      const savedState = viewStates.get(path);
      if (savedState) {
        const len = view.state.doc.length;
        view.dispatch({
          selection: {
            anchor: Math.min(savedState.anchor, len),
            head: Math.min(savedState.head, len),
          },
        });
        // rAF: CodeMirror re-renders after setState and would
        // otherwise overwrite a scrollTop set synchronously.
        const restoreTop = savedState.scrollTop;
        requestAnimationFrame(() => {
          view.scrollDOM.scrollTop = restoreTop;
        });
        const pos = view.state.selection.main.head;
        const line = view.state.doc.lineAt(pos);
        callbacks.current.onCursor(line.number, pos - line.from + 1);
      } else {
        const saved = loadCursors()[path];
        if (saved && (saved.line > 1 || saved.col > 1)) gotoLineCol(saved.line, saved.col);
        else callbacks.current.onCursor(1, 1);
      }
    } else {
      // External change to the same file (other split group, revert,
      // replace-in-files): apply a minimal diff, keep the cursor.
      const change = diffChange(view.state.doc.toString(), content);
      if (change) {
        applyingExternal.current = true;
        // Not undoable here: this pane didn't make the edit (the
        // other split group / replace-in-files did), so its undo
        // stack must not "undo" someone else's change.
        view.dispatch({ changes: change, annotations: Transaction.addToHistory.of(false) });
        applyingExternal.current = false;
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [path, content]);

  useEffect(() => {
    viewRef.current?.dispatch({ effects: themeCompartment.current.reconfigure(editorTheme(fontSize, fontFamily)) });
  }, [fontSize, fontFamily]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: wrapCompartment.current.reconfigure(wrap ? EditorView.lineWrapping : []),
    });
  }, [wrap]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: gutterCompartment.current.reconfigure(
        showLineNumbers ? [lineNumbers(), highlightActiveLineGutter()] : [],
      ),
    });
  }, [showLineNumbers]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: indentCompartment.current.reconfigure([
        EditorState.tabSize.of(tabSize),
        indentUnit.of(" ".repeat(tabSize)),
      ]),
    });
  }, [tabSize]);

  useEffect(() => {
    viewRef.current?.dispatch({
      effects: minimapCompartment.current.reconfigure(minimapExtensions(minimap)),
    });
  }, [minimap]);

  return <div ref={hostRef} className="min-w-0 flex-1 overflow-hidden [&_.cm-editor]:h-full" />;
});
