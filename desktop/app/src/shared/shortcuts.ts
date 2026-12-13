// Keyboard shortcuts — one registry for the whole app.
//
// Before this, bindings were scattered across App.tsx, EditorView,
// CodeEditor and FileTree with no map anywhere: if you didn't already
// know a shortcut, you could never find it. Now every binding is
// declared here once; handlers match against the registry and the
// Keyboard Shortcuts map (Settings + palette) renders the same list,
// so what the map says is what the app does.

export type Shortcut = {
  id: string;
  /** Display form, e.g. "Ctrl+Shift+F". */
  keys: string;
  label: string;
  group: "Global" | "Editor" | "Explorer" | "Search" | "Palette";
  /** Machine form for matching. key is KeyboardEvent.key, lowercased. */
  mod?: boolean; // Ctrl or Cmd
  shift?: boolean;
  alt?: boolean;
  key: string;
  /**
   * Extra KeyboardEvent.key values that mean the same command on some
   * layouts. Ctrl+Shift+minus reports key="_" on US keyboards, and a
   * numpad "+" is "add" rather than "=", so zoom-out/zoom-in silently
   * did nothing on those layouts. Matching only on `key` made the app
   * depend on how the OS happened to name the punctuation.
   */
  also?: string[];
};

export const SHORTCUTS: Shortcut[] = [
  // Global
  { id: "palette", keys: "Ctrl+K / Ctrl+P", label: "Quick open — files, threads, commands", group: "Global", mod: true, key: "k" },
  { id: "palette-commands", keys: "Ctrl+Shift+P", label: "Command palette (commands only)", group: "Global", mod: true, shift: true, key: "p" },
  { id: "search", keys: "Ctrl+Shift+F", label: "Search in files", group: "Global", mod: true, shift: true, key: "f" },
  { id: "git", keys: "Ctrl+Shift+G", label: "Source control", group: "Global", mod: true, shift: true, key: "g" },
  { id: "settings", keys: "Ctrl+,", label: "Settings", group: "Global", mod: true, key: "," },
  { id: "terminal", keys: "Ctrl+`", label: "Toggle terminal", group: "Global", mod: true, key: "`" },
  { id: "sidebar", keys: "Ctrl+B", label: "Toggle sidebar / explorer", group: "Global", mod: true, key: "b" },
  { id: "right-panel", keys: "Ctrl+Alt+B", label: "Toggle right panel", group: "Global", mod: true, alt: true, key: "b" },
  { id: "search-next", keys: "F4", label: "Go to next search result", group: "Search", key: "f4" },
  { id: "search-prev", keys: "Shift+F4", label: "Go to previous search result", group: "Search", shift: true, key: "f4" },
  // Editor
  { id: "save", keys: "Ctrl+S", label: "Save file", group: "Editor", mod: true, key: "s" },
  { id: "close-tab", keys: "Ctrl+W", label: "Close tab", group: "Editor", mod: true, key: "w" },
  { id: "reopen-tab", keys: "Ctrl+Shift+T", label: "Reopen closed tab", group: "Editor", mod: true, shift: true, key: "t" },
  { id: "next-tab", keys: "Ctrl+Tab", label: "Next tab", group: "Editor", mod: true, key: "tab" },
  { id: "prev-tab", keys: "Ctrl+Shift+Tab", label: "Previous tab", group: "Editor", mod: true, shift: true, key: "tab" },
  { id: "find", keys: "Ctrl+F", label: "Find in file", group: "Editor", mod: true, key: "f" },
  { id: "replace", keys: "Ctrl+H", label: "Find and replace in file", group: "Editor", mod: true, key: "h" },
  { id: "goto-line", keys: "Ctrl+G", label: "Go to line", group: "Editor", mod: true, key: "g" },
  { id: "split", keys: "Ctrl+\\", label: "Split editor right", group: "Editor", mod: true, key: "\\" },
  { id: "comment", keys: "Ctrl+/", label: "Toggle line comment", group: "Editor", mod: true, key: "/" },
  { id: "wrap", keys: "Alt+Z", label: "Toggle word wrap", group: "Editor", alt: true, key: "z" },
  { id: "zoom-in", keys: "Ctrl+=", label: "Editor font bigger", group: "Editor", mod: true, key: "=", also: ["+", "add"] },
  { id: "zoom-out", keys: "Ctrl+-", label: "Editor font smaller", group: "Editor", mod: true, key: "-", also: ["_", "subtract"] },
  { id: "zoom-reset", keys: "Ctrl+0", label: "Editor font reset", group: "Editor", mod: true, key: "0" },
  { id: "move-line-up", keys: "Alt+↑", label: "Move line up", group: "Editor", alt: true, key: "arrowup" },
  { id: "move-line-down", keys: "Alt+↓", label: "Move line down", group: "Editor", alt: true, key: "arrowdown" },
  { id: "copy-line-down", keys: "Shift+Alt+↓", label: "Copy line down", group: "Editor", shift: true, alt: true, key: "arrowdown" },
  { id: "select-next", keys: "Ctrl+D", label: "Select next occurrence", group: "Editor", mod: true, key: "d" },
  // Explorer
  { id: "rename", keys: "F2", label: "Rename file or folder", group: "Explorer", key: "f2" },
  { id: "delete", keys: "Delete", label: "Delete (moves to trash, Undo available)", group: "Explorer", key: "delete" },
  { id: "new-file", keys: "Ctrl+N", label: "New file in explorer", group: "Explorer", mod: true, key: "n" },
  { id: "explorer-nav", keys: "↑ / ↓", label: "Move selection in explorer", group: "Explorer", key: "arrowdown" },
  // Palette
  { id: "palette-nav", keys: "↑ / ↓", label: "Move selection", group: "Palette", key: "arrowdown" },
  { id: "palette-open", keys: "Enter", label: "Open selected item", group: "Palette", key: "enter" },
  { id: "palette-close", keys: "Esc", label: "Close palette / find bar", group: "Palette", key: "escape" },
  { id: "palette-commands-prefix", keys: ">", label: "Type > to show commands only", group: "Palette", key: ">" },
];

const byId = new Map(SHORTCUTS.map((s) => [s.id, s]));

/** Does this keyboard event trigger the named shortcut? */
export function isShortcut(e: KeyboardEvent, id: string): boolean {
  const s = byId.get(id);
  if (!s) return false;
  const mod = e.ctrlKey || e.metaKey;
  if (!!s.mod !== mod) return false;
  if (!!s.shift !== e.shiftKey) return false;
  if (!!s.alt !== e.altKey) return false;
  const pressed = e.key.toLowerCase();
  if (pressed === s.key) return true;
  return s.also !== undefined && s.also.includes(pressed);
}

export function shortcutKeys(id: string): string {
  return byId.get(id)?.keys ?? "";
}
