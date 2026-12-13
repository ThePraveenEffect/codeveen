// Editor context — the active editor file + selection, shared with
// the Composer so agent sends carry real code context.
// CodeEditor reports selection changes here; App reads at send time.
export type EditorContext = {
  path: string | null;
  selectionText: string;
  selectionFromLine: number;
  selectionToLine: number;
};

let current: EditorContext = { path: null, selectionText: "", selectionFromLine: 0, selectionToLine: 0 };
const listeners = new Set<() => void>();

export function setEditorContext(next: EditorContext) {
  current = next;
  listeners.forEach((f) => f());
}

export function getEditorContext(): EditorContext {
  return current;
}

export function subscribeEditorContext(fn: () => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

/** Human line describing exactly what a send will attach. */
export function editorContextLabel(ctx: EditorContext): string {
  if (!ctx.path) return "";
  const name = ctx.path.split("/").pop() ?? ctx.path;
  const sel = ctx.selectionText.trim()
    ? ` · selection L${ctx.selectionFromLine}–L${ctx.selectionToLine} (${ctx.selectionText.length} chars)`
    : "";
  return `context: ${name}${sel}`;
}
