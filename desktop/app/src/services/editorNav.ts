// Editor navigation bus — "open this file at this line" from anywhere
// (search results, F4 navigation, palette). App owns which file is
// open; EditorView owns the CodeMirror view. This bus carries the
// line/column half of the request so the two never need to know
// about each other.

export type OpenAt = { path: string; line: number; col: number; nonce: number };

let pending: OpenAt | null = null;
const listeners = new Set<(req: OpenAt) => void>();

export function requestOpenAt(path: string, line: number, col = 1) {
  pending = { path, line: Math.max(1, line), col: Math.max(1, col), nonce: Date.now() };
  for (const l of listeners) l(pending);
}

/** EditorView calls this when a file's buffer is ready; returns and
 * clears a pending request for that path. */
export function consumeOpenAt(path: string): OpenAt | null {
  if (pending && pending.path === path) {
    const p = pending;
    pending = null;
    return p;
  }
  return null;
}

export function subscribeOpenAt(cb: (req: OpenAt) => void): () => void {
  listeners.add(cb);
  return () => listeners.delete(cb);
}
