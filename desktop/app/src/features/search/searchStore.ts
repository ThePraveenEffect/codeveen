// Search state — module singleton (same pattern as gitStore) so
// results survive view switches and F4 navigation works from the
// editor. The Search view renders it; App's F4 handler drives it.
import { useSyncExternalStore } from "react";
import * as api from "../../services/tauri";
import { requestOpenAt } from "../../services/editorNav";
import { loadSettings } from "../../shared/settings";
import { plainError, toast } from "../../shared/toast";
import type { ReplacePreview, SearchHit, SearchOptions, SearchResult } from "../../shared/types";

export type SearchState = {
  query: string;
  replacement: string;
  caseSensitive: boolean;
  wholeWord: boolean;
  regex: boolean;
  include: string;
  exclude: string;
  showReplace: boolean;
  running: boolean;
  result: SearchResult | null;
  error: string | null;
  /** Index into result.hits of the "current" hit for F4 navigation. */
  current: number;
  preview: ReplacePreview | null;
  previewRunning: boolean;
  /** Paths excluded from replace-apply (unchecked in preview). */
  excluded: Set<string>;
  applying: boolean;
};

const PERSIST_KEY = "codeveen-search-v1";
function loadPersisted(): Partial<SearchState> {
  try {
    return JSON.parse(localStorage.getItem(PERSIST_KEY) || "{}");
  } catch {
    return {};
  }
}
const persisted = loadPersisted();

let state: SearchState = {
  query: persisted.query ?? "",
  replacement: persisted.replacement ?? "",
  caseSensitive: persisted.caseSensitive ?? false,
  wholeWord: persisted.wholeWord ?? false,
  regex: persisted.regex ?? false,
  include: persisted.include ?? "",
  exclude: persisted.exclude ?? "",
  showReplace: false,
  running: false,
  result: null,
  error: null,
  current: -1,
  preview: null,
  previewRunning: false,
  excluded: new Set(),
  applying: false,
};

const listeners = new Set<() => void>();
function emit() {
  for (const l of listeners) l();
}
function set(patch: Partial<SearchState>) {
  state = { ...state, ...patch };
  emit();
  try {
    localStorage.setItem(
      PERSIST_KEY,
      JSON.stringify({
        query: state.query,
        replacement: state.replacement,
        caseSensitive: state.caseSensitive,
        wholeWord: state.wholeWord,
        regex: state.regex,
        include: state.include,
        exclude: state.exclude,
      }),
    );
  } catch {
    // persistence is a nicety
  }
}

export function useSearchState(): SearchState {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => state,
  );
}

function options(): SearchOptions {
  return {
    query: state.query,
    case_sensitive: state.caseSensitive,
    whole_word: state.wholeWord,
    regex: state.regex,
    max_results: loadSettings().searchMaxResults,
    include: state.include.trim() ? state.include : null,
    exclude: state.exclude.trim() ? state.exclude : null,
  };
}

let runSeq = 0;

export const searchStore = {
  setQuery: (query: string) => set({ query, preview: null }),
  setReplacement: (replacement: string) => set({ replacement, preview: null }),
  setCase: (caseSensitive: boolean) => set({ caseSensitive, preview: null }),
  setWord: (wholeWord: boolean) => set({ wholeWord, preview: null }),
  setRegex: (regex: boolean) => set({ regex, preview: null }),
  setInclude: (include: string) => set({ include, preview: null }),
  setExclude: (exclude: string) => set({ exclude, preview: null }),
  setShowReplace: (showReplace: boolean) => set({ showReplace }),
  clearPreview: () => set({ preview: null }),
  setCurrent: (current: number) => set({ current }),

  async run() {
    const q = state.query.trim();
    if (!q) {
      set({ result: null, error: null, current: -1 });
      return;
    }
    const seq = ++runSeq;
    set({ running: true, error: null });
    try {
      const result = await api.searchWorkspace(options());
      if (seq !== runSeq) return; // a newer search superseded this one
      set({ result, running: false, current: result.hits.length > 0 ? 0 : -1, preview: null });
    } catch (e) {
      if (seq !== runSeq) return;
      set({ running: false, error: plainError(e), result: null, current: -1 });
    }
  },

  openHit(hit: SearchHit, index?: number) {
    if (index !== undefined) set({ current: index });
    requestOpenAt(hit.path, hit.line, hit.col);
  },

  /** F4 / Shift+F4: step through hits, opening each in the editor. */
  step(dir: 1 | -1) {
    const hits = state.result?.hits ?? [];
    if (hits.length === 0) return false;
    const next = (state.current + dir + hits.length) % hits.length;
    set({ current: next });
    const hit = hits[next];
    requestOpenAt(hit.path, hit.line, hit.col);
    return true;
  },

  async runPreview() {
    if (!state.query.trim()) return;
    set({ previewRunning: true, error: null });
    try {
      const preview = await api.replacePreview({ options: options(), replacement: state.replacement });
      set({ preview, previewRunning: false, excluded: new Set() });
    } catch (e) {
      set({ previewRunning: false, error: plainError(e) });
    }
  },

  toggleExcluded(path: string) {
    const excluded = new Set(state.excluded);
    if (excluded.has(path)) excluded.delete(path);
    else excluded.add(path);
    set({ excluded });
  },

  async applyReplace(onApplied: (paths: string[]) => void) {
    const preview = state.preview;
    if (!preview) return;
    const files = preview.files
      .filter((f) => !state.excluded.has(f.path))
      .map((f) => ({ path: f.path, hash: f.hash }));
    if (files.length === 0) {
      toast.info("No files are selected for replace. Tick at least one file in the preview.");
      return;
    }
    set({ applying: true });
    try {
      const results = await api.replaceApply({ options: options(), replacement: state.replacement }, files);
      const ok = results.filter((r) => r.ok);
      const failed = results.filter((r) => !r.ok);
      const total = ok.reduce((n, r) => n + r.replaced, 0);
      if (total > 0) {
        toast.success(
          `Replaced ${total} match${total === 1 ? "" : "es"} in ${ok.length} file${ok.length === 1 ? "" : "s"}.`,
        );
      }
      for (const f of failed.slice(0, 3)) {
        toast.error(`${f.rel}: ${plainError(f.error ?? "replace failed")}`);
      }
      onApplied(ok.map((r) => r.path));
      set({ applying: false, preview: null });
      void searchStore.run();
    } catch (e) {
      set({ applying: false });
      toast.error(plainError(e));
    }
  },
};
