// Editor workbench — VS Code layout: Explorer (real folder tree) on
// the left, editor groups on the right. Two groups max (split right),
// each with its own tabs, find bar and preview mode; buffers are
// shared, so the same file can sit in both groups and stay in sync.
// Tabs can be pinned, dragged between groups, closed in bulk from
// the tab menu, and reopened with Ctrl+Shift+T. Cursor + scroll
// survive tab switches and restarts (CodeEditor view state).
//
// There is no Save button — Ctrl+S saves, and Settings → Auto Save
// (VS Code's afterDelay model) can save for you. Images and PDFs
// open in the MediaViewer instead of erroring as "binary".
import { Suspense, lazy, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { fmtBytes } from "../../shared/format";
import { ICONS, Icon } from "../../shared/icons";
import { FONT_FAMILIES, openSettings, updateSettings, useSettings } from "../../shared/settings";
import { isShortcut } from "../../shared/shortcuts";
import { toggleComment } from "@codemirror/commands";
import { nextInRing, pruneRecent, touchRecent } from "./mru";
import { plainError, toast } from "../../shared/toast";
import { setDirtyPaths } from "../../services/dirtyFiles";
import { consumeOpenAt, subscribeOpenAt } from "../../services/editorNav";
import type { FileTreeNode } from "../../shared/types";
import * as api from "../../services/tauri";
import { useBuffers } from "./buffers";
import { FileTree, type TreeSection } from "./FileTree";
import { FindBar, emptyFindState, type FindBarState } from "./FindBar";
import { languageLabel } from "./highlight";
import { CodeEditor, type CodeEditorHandle } from "./CodeEditor";
const MediaViewer = lazy(() => import("./MediaViewer").then((m) => ({ default: m.MediaViewer })));
import { HtmlPreview, previewKindForPath } from "./HtmlPreview";
import { ancestorsOf, baseName, fileBadge, findNode } from "./tree";
import { usePersistedSize } from "../../shared/layout";
import { ResizeHandle } from "../../widgets/ResizeHandle";

const GROUPS_KEY = "codeveen-editor-groups-v2";
const OLD_TABS_KEY = "codeveen-editor-tabs";
const EXPANDED_KEY = "codeveen-explorer-expanded";

type PreviewMode = "code" | "preview" | "split";

type Group = {
  tabs: string[];
  active: string | null;
  previewMode: PreviewMode;
  find: FindBarState;
  findOpen: boolean;
  findNonce: number;
  cursor: { line: number; col: number };
  gotoQ: string;
};

type Persisted = {
  groups: { tabs: string[]; active: string | null; previewMode: PreviewMode }[];
  focused: number;
  pinned: string[];
  closed: string[];
};

function loadJson<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function emptyGroup(tabs: string[] = [], active: string | null = null): Group {
  return {
    tabs,
    active,
    previewMode: "split",
    find: { ...emptyFindState },
    findOpen: false,
    findNonce: 0,
    cursor: { line: 1, col: 1 },
    gotoQ: "",
  };
}

function initialState(): { groups: Group[]; focused: number; pinned: string[]; closed: string[] } {
  const saved = loadJson<Persisted | null>(GROUPS_KEY, null);
  if (saved && saved.groups.length > 0) {
    return {
      groups: saved.groups.slice(0, 2).map((g) => ({ ...emptyGroup(g.tabs, g.active), previewMode: g.previewMode })),
      focused: Math.min(saved.focused, saved.groups.length - 1),
      pinned: saved.pinned ?? [],
      closed: saved.closed ?? [],
    };
  }
  const oldTabs = loadJson<string[]>(OLD_TABS_KEY, []);
  return { groups: [emptyGroup(oldTabs, oldTabs[oldTabs.length - 1] ?? null)], focused: 0, pinned: [], closed: [] };
}

export function EditorView({
  explorerCollapsed,
  onToggleExplorer,
  projectTree,
  notesTree,
  openPath,
  onOpenPath,
  onRefresh,
  panelSlotRef,
  panelMaximized,
}: {
  explorerCollapsed: boolean;
  onToggleExplorer: () => void;
  projectTree: FileTreeNode | null;
  notesTree: FileTreeNode | null;
  openPath: string | null;
  onOpenPath: (path: string | null) => void;
  onRefresh: () => void;
  panelSlotRef: (el: HTMLDivElement | null) => void;
  panelMaximized: boolean;
}) {
  const settings = useSettings();
  const bufs = useBuffers();
  const [init] = useState(initialState);
  const [groups, setGroups] = useState<Group[]>(init.groups);
  const [focused, setFocused] = useState(init.focused);
  const [pinned, setPinned] = useState<Set<string>>(() => new Set(init.pinned));
  const [closedStack, setClosedStack] = useState<string[]>(init.closed);
  const [expanded, setExpanded] = useState<Set<string>>(() => new Set(loadJson<string[]>(EXPANDED_KEY, [])));
  const [filter, setFilter] = useState("");
  const [createSignal, setCreateSignal] = useState<{ kind: "file" | "folder"; nonce: number } | null>(null);
  const [closeConfirm, setCloseConfirm] = useState<{ group: number; path: string } | null>(null);
  const [tabMenu, setTabMenu] = useState<{ group: number; path: string; x: number; y: number } | null>(null);
  const [revealSignal, setRevealSignal] = useState<{ path: string; nonce: number } | null>(null);
  const [lastSaved, setLastSaved] = useState<Date | null>(null);
  const [explorerW, setExplorerW] = usePersistedSize("explorer", { min: 180, max: 520, fallback: 280 });
  const [splitMilli, setSplitMilli] = usePersistedSize("editor-groups", { min: 200, max: 800, fallback: 500 });
  const [previewMilli, setPreviewMilli] = usePersistedSize("split", { min: 200, max: 800, fallback: 500 });
  const [saveNonce, setSaveNonce] = useState(0);
  const codeRefs = useRef<(CodeEditorHandle | null)[]>([]);
  // Recently-used file order for Ctrl+Tab (features/editor/mru.ts).
  const recentRef = useRef<string[]>([]);
  const gotoRefs = useRef<(HTMLInputElement | null)[]>([]);
  const pendingGoto = useRef<{ path: string; line: number; col: number } | null>(null);
  const restoredRef = useRef(false);

  const sections: TreeSection[] = useMemo(
    () => [
      { id: "project", title: (projectTree?.name || "WORKSPACE").toUpperCase(), root: projectTree },
      { id: "notes", title: "NOTES", root: notesTree },
    ],
    [projectTree, notesTree],
  );

  const focusedGroup = groups[focused] ?? groups[0];
  const focusedActive = focusedGroup?.active ?? null;

  // Persist groups/pins/closed.
  useEffect(() => {
    const persisted: Persisted = {
      groups: groups.map((g) => ({ tabs: g.tabs, active: g.active, previewMode: g.previewMode })),
      focused,
      pinned: [...pinned],
      closed: closedStack.slice(-20),
    };
    try {
      localStorage.setItem(GROUPS_KEY, JSON.stringify(persisted));
    } catch {
      // storage full — session state still works
    }
  }, [groups, focused, pinned, closedStack]);

  useEffect(() => localStorage.setItem(EXPANDED_KEY, JSON.stringify([...expanded])), [expanded]);
  useEffect(() => setDirtyPaths(bufs.dirtyPaths), [bufs.dirtyPaths]);

  const patchGroup = useCallback((idx: number, patch: Partial<Group>) => {
    setGroups((gs) => gs.map((g, i) => (i === idx ? { ...g, ...patch } : g)));
  }, []);

  const expandPaths = useCallback((paths: string[]) => {
    setExpanded((prev) => {
      const next = new Set(prev);
      paths.forEach((p) => next.add(p));
      return next;
    });
  }, []);

  const revealInExplorer = useCallback(
    (path: string) => {
      for (const s of sections) {
        if (s.root && path.startsWith(s.root.path)) expandPaths(ancestorsOf(s.root, path));
      }
      setRevealSignal({ path, nonce: Date.now() });
    },
    [expandPaths, sections],
  );

  const openFile = useCallback(
    (path: string, groupIdx?: number) => {
      // Already open somewhere? Focus that group (VS Code behaviour).
      const existing = groups.findIndex((g) => g.tabs.includes(path));
      const target = groupIdx ?? (existing >= 0 ? existing : focused);
      setGroups((gs) =>
        gs.map((g, i) =>
          i === target ? { ...g, tabs: g.tabs.includes(path) ? g.tabs : [...g.tabs, path], active: path } : g,
        ),
      );
      setFocused(target);
      recentRef.current = touchRecent(recentRef.current, path);
      onOpenPath(path);
      bufs.load(path);
      revealInExplorer(path);
    },
    [bufs, focused, groups, onOpenPath, revealInExplorer],
  );

  // Restore the active tab on first mount (restart restore).
  useEffect(() => {
    if (restoredRef.current) return;
    restoredRef.current = true;
    if (!openPath && focusedActive) {
      onOpenPath(focusedActive);
      bufs.load(focusedActive);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Every group's active file needs its buffer loaded — restore
  // only knows the focused one, so an unfocused group would sit on
  // the empty state with a breadcrumb but no content.
  useEffect(() => {
    for (const g of groups) {
      if (g.active && !bufs.buffers[g.active]) bufs.load(g.active);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [groups]);

  // External open requests (palette, graph, search) land here.
  useEffect(() => {
    if (openPath && openPath !== focusedActive) openFile(openPath);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openPath]);

  // "Open at line" requests from search / F4.
  useEffect(() => {
    const apply = (path: string, line: number, col: number) => {
      pendingGoto.current = { path, line, col };
      openFile(path);
    };
    const unsub = subscribeOpenAt((req) => apply(req.path, req.line, req.col));
    if (openPath) {
      const pending = consumeOpenAt(openPath);
      if (pending) pendingGoto.current = { path: pending.path, line: pending.line, col: pending.col };
    }
    return unsub;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Apply a pending goto once the target buffer is loaded.
  useEffect(() => {
    const pending = pendingGoto.current;
    if (!pending) return;
    const buf = bufs.buffers[pending.path];
    if (!buf || buf.loading || buf.kind !== "text") return;
    const gi = groups.findIndex((g) => g.active === pending.path);
    const handle = codeRefs.current[gi >= 0 ? gi : focused];
    if (handle) {
      handle.gotoLineCol(pending.line, pending.col);
      pendingGoto.current = null;
    }
  }, [bufs.buffers, groups, focused]);

  // Workspace switch: tabs pointing into the old root close.
  useEffect(() => {
    const roots = [projectTree?.path, notesTree?.path].filter(Boolean) as string[];
    if (roots.length === 0) return;
    setGroups((gs) => {
      const next = gs.map((g) => {
        const tabs = g.tabs.filter((p) => roots.some((r) => p === r || p.startsWith(r + "/")));
        return { ...g, tabs, active: g.active && tabs.includes(g.active) ? g.active : (tabs[tabs.length - 1] ?? null) };
      });
      return next.length > 1 && next[1].tabs.length === 0 ? [next[0]] : next;
    });
  }, [projectTree?.path, notesTree?.path]);

  // External writes (replace-in-files): reload clean buffers, warn on dirty.
  useEffect(() => {
    const onChanged = (e: Event) => {
      const paths = (e as CustomEvent<{ paths: string[] }>).detail?.paths ?? [];
      for (const path of paths) {
        if (bufs.dirtyPaths.has(path)) {
          toast.error(
            `${baseName(path)} has unsaved changes, so the editor kept your version. The file on disk was replaced — Revert to load the disk version.`,
          );
        } else {
          void bufs.reloadFromDisk(path);
        }
      }
      if (paths.length > 0) onRefresh();
    };
    window.addEventListener("codeveen-files-changed", onChanged);
    return () => window.removeEventListener("codeveen-files-changed", onChanged);
  }, [bufs, onRefresh]);

  const isOpenAnywhere = useCallback(
    (path: string, exceptGroup?: number) => groups.some((g, i) => i !== exceptGroup && g.tabs.includes(path)),
    [groups],
  );

  const closeTab = useCallback(
    (groupIdx: number, path: string, force = false) => {
      if (!force && bufs.dirtyPaths.has(path) && !isOpenAnywhere(path, groupIdx)) {
        setCloseConfirm({ group: groupIdx, path });
        return;
      }
      setCloseConfirm(null);
      setClosedStack((s) => [...s.filter((p) => p !== path), path].slice(-20));
      if (!isOpenAnywhere(path, groupIdx)) bufs.drop(path);
      setGroups((gs) => {
        const next = gs.map((g, i) => {
          if (i !== groupIdx) return g;
          const tabs = g.tabs.filter((p) => p !== path);
          let active = g.active;
          if (active === path) {
            const idx = g.tabs.indexOf(path);
            active = tabs[Math.min(idx, tabs.length - 1)] ?? null;
          }
          return { ...g, tabs, active };
        });
        if (next.length > 1 && next[groupIdx].tabs.length === 0) {
          const kept = next.filter((_, i) => i !== groupIdx);
          setFocused(0);
          onOpenPath(kept[0].active);
          return kept;
        }
        if (groupIdx === focused) onOpenPath(next[groupIdx].active);
        return next;
      });
    },
    [bufs, focused, isOpenAnywhere, onOpenPath],
  );

  const closeOthers = useCallback(
    (groupIdx: number, keep: string) => {
      const g = groups[groupIdx];
      for (const p of g.tabs) {
        if (p !== keep && !pinned.has(p)) closeTab(groupIdx, p);
      }
    },
    [closeTab, groups, pinned],
  );

  const closeToRight = useCallback(
    (groupIdx: number, path: string) => {
      const g = groups[groupIdx];
      const idx = g.tabs.indexOf(path);
      for (const p of g.tabs.slice(idx + 1)) closeTab(groupIdx, p);
    },
    [closeTab, groups],
  );

  const reopenClosed = useCallback(() => {
    setClosedStack((s) => {
      const next = [...s];
      const path = next.pop();
      if (path) openFile(path);
      return next;
    });
  }, [openFile]);

  const splitRight = useCallback(
    (path?: string) => {
      const file = path ?? focusedActive;
      if (!file) return;
      if (groups.length === 1) {
        setGroups((gs) => [gs[0], emptyGroup([file], file)]);
        setFocused(1);
        bufs.load(file);
      } else {
        const other = focused === 0 ? 1 : 0;
        openFile(file, other);
      }
    },
    [bufs, focused, focusedActive, groups.length, openFile],
  );

  // Ctrl+Tab walks recently-used files, not the left-to-right tab strip.
  // With four tabs open, tab-strip order is rarely the order you last
  // looked at them in, so Ctrl+Tab kept landing a different file than
  // the one you meant. See features/editor/mru.ts.
  const cycleTab = useCallback(
    (dir: 1 | -1) => {
      const g = groups[focused];
      if (!g || g.tabs.length < 2 || !g.active) return;
      const recent = pruneRecent(recentRef.current, g.tabs);
      recentRef.current = recent;
      const next = nextInRing(recent, g.active, dir, g.tabs);
      if (next) openFile(next, focused);
    },
    [focused, groups, openFile],
  );

  const remapPrefix = useCallback(
    (oldPrefix: string, newPrefix: string) => {
      const map = (p: string) =>
        p === oldPrefix ? newPrefix : p.startsWith(oldPrefix + "/") ? newPrefix + p.slice(oldPrefix.length) : p;
      setGroups((gs) =>
        gs.map((g) => ({ ...g, tabs: g.tabs.map(map), active: g.active ? map(g.active) : null })),
      );
      setPinned((prev) => new Set([...prev].map(map)));
      setExpanded((prev) => new Set([...prev].map(map)));
      for (const p of Object.keys(bufs.buffers)) {
        if (map(p) !== p) bufs.rename(p, map(p));
      }
      if (focusedActive && map(focusedActive) !== focusedActive) onOpenPath(map(focusedActive));
    },
    [bufs, focusedActive, onOpenPath],
  );

  const save = useCallback(async () => {
    if (!focusedActive) return;
    const ok = await bufs.save(focusedActive);
    if (ok) {
      setLastSaved(new Date());
      setSaveNonce((n) => n + 1);
      onRefresh();
    } else if (bufs.buffers[focusedActive]?.error) {
      toast.error(plainError(bufs.buffers[focusedActive].error));
    }
  }, [bufs, focusedActive, onRefresh]);

  // Auto Save (Settings → Auto Save): afterDelay model.
  useEffect(() => {
    if (!settings.autoSave || bufs.dirtyPaths.size === 0) return;
    const t = setTimeout(async () => {
      const n = await bufs.saveAll();
      if (n > 0) {
        setLastSaved(new Date());
        setSaveNonce((x) => x + 1);
        onRefresh();
      }
    }, settings.autoSaveDelay);
    return () => clearTimeout(t);
  }, [settings.autoSave, settings.autoSaveDelay, bufs.dirtyPaths, bufs, onRefresh]);

  const openFind = useCallback(
    (withReplace: boolean) => {
      const g = groups[focused];
      const handle = codeRefs.current[focused];
      const sel = handle?.getSelectionText() ?? "";
      const query = sel && !sel.includes("\n") && sel.length <= 200 ? sel : g.find.query;
      patchGroup(focused, {
        findOpen: true,
        findNonce: g.findNonce + 1,
        find: { ...g.find, query, showReplace: withReplace || g.find.showReplace },
      });
      if (query) {
        const info = handle?.setFind(query, g.find.opts, g.find.replacement);
        if (info) patchGroup(focused, { find: { ...g.find, query, info, showReplace: withReplace || g.find.showReplace } });
      }
    },
    [focused, groups, patchGroup],
  );

  // Re-apply an open find bar's query when its group switches files,
  // so highlights + counts follow the tab (VS Code does the same).
  const findAppliedRef = useRef<Record<number, string>>({});
  useEffect(() => {
    groups.forEach((g, gi) => {
      if (!g.findOpen || !g.active) return;
      const key = `${g.active}|${g.find.query}|${g.find.opts.caseSensitive}|${g.find.opts.wholeWord}|${g.find.opts.regex}`;
      if (findAppliedRef.current[gi] === key) return;
      const handle = codeRefs.current[gi];
      const buf = bufs.buffers[g.active];
      if (!handle || !buf || buf.loading || buf.kind !== "text") return;
      findAppliedRef.current[gi] = key;
      const info = handle.setFind(g.find.query, g.find.opts, g.find.replacement);
      patchGroup(gi, { find: { ...g.find, info } });
    });
  }, [groups, bufs.buffers, patchGroup]);

  // ---- editor keyboard shortcuts (registry: shared/shortcuts.ts) ----
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const isText = focusedActive ? bufs.buffers[focusedActive]?.kind === "text" : false;
      if (isShortcut(e, "save")) {
        e.preventDefault();
        void save();
      } else if (isShortcut(e, "close-tab")) {
        e.preventDefault();
        if (focusedActive) closeTab(focused, focusedActive);
      } else if (isShortcut(e, "reopen-tab")) {
        e.preventDefault();
        reopenClosed();
      } else if (isShortcut(e, "next-tab")) {
        e.preventDefault();
        cycleTab(1);
      } else if (isShortcut(e, "prev-tab")) {
        e.preventDefault();
        cycleTab(-1);
      } else if (isShortcut(e, "split")) {
        e.preventDefault();
        splitRight();
      } else if (isShortcut(e, "find")) {
        if (!isText) return;
        e.preventDefault();
        openFind(false);
      } else if (isShortcut(e, "replace")) {
        if (!isText) return;
        e.preventDefault();
        openFind(true);
      } else if (isShortcut(e, "goto-line")) {
        if (!isText) return;
        e.preventDefault();
        gotoRefs.current[focused]?.focus();
        gotoRefs.current[focused]?.select();
      } else if (isShortcut(e, "new-file")) {
        e.preventDefault();
        setCreateSignal({ kind: "file", nonce: Date.now() });
      } else if (isShortcut(e, "wrap")) {
        e.preventDefault();
        updateSettings({ wordWrap: !settings.wordWrap });
      } else if (isShortcut(e, "zoom-in")) {
        e.preventDefault();
        updateSettings({ editorFontSize: Math.min(24, settings.editorFontSize + 1) });
      } else if (isShortcut(e, "zoom-out")) {
        e.preventDefault();
        updateSettings({ editorFontSize: Math.max(10, settings.editorFontSize - 1) });
      } else if (isShortcut(e, "zoom-reset")) {
        e.preventDefault();
        updateSettings({ editorFontSize: 13 });
      } else if (isShortcut(e, "comment")) {
        // The registry has always advertised Ctrl+/ for toggling a
        // comment, and so did the shortcuts map in Settings. Nothing
        // listened for it: the key fell through to the browser, which
        // on Chrome toggles the page's own find/quick-find instead.
        // CodeMirror owns the real command, so hand it over and keep
        // the browser out of it.
        if (!isText) return;
        const view = codeRefs.current[focused]?.view();
        if (!view || !view.hasFocus) return;
        e.preventDefault();
        toggleComment(view);
        view.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [save, closeTab, reopenClosed, cycleTab, splitRight, openFind, focused, focusedActive, bufs.buffers, settings.wordWrap, settings.editorFontSize]);

  // Commands from the palette (Find, Replace, Split, …) arrive as
  // window events so the palette never needs editor internals.
  useEffect(() => {
    const onCommand = (e: Event) => {
      const cmd = (e as CustomEvent<{ cmd: string }>).detail?.cmd;
      if (cmd === "find") openFind(false);
      else if (cmd === "replace") openFind(true);
      else if (cmd === "split") splitRight();
      else if (cmd === "reopen") reopenClosed();
      else if (cmd === "new-file") setCreateSignal({ kind: "file", nonce: Date.now() });
      else if (cmd === "close-tab" && focusedActive) closeTab(focused, focusedActive);
    };
    window.addEventListener("codeveen-editor-command", onCommand);
    return () => window.removeEventListener("codeveen-editor-command", onCommand);
  }, [openFind, splitRight, reopenClosed, closeTab, focused, focusedActive]);

  // ---- file operations (all real, via the Rust file service) ----
  const onCreate = useCallback(
    async (parent: string, name: string, kind: "file" | "folder") => {
      const res = kind === "file" ? await api.createFile(parent, name) : await api.createFolder(parent, name);
      onRefresh();
      toast.success(kind === "file" ? `Created ${res.rel}` : `Created folder ${res.rel}`);
      return res.path;
    },
    [onRefresh],
  );

  const onRename = useCallback(
    async (path: string, newName: string) => {
      const res = await api.renamePath(path, newName);
      remapPrefix(path, res.path);
      onRefresh();
      return res.path;
    },
    [onRefresh, remapPrefix],
  );

  const onDelete = useCallback(
    async (path: string) => {
      const res = await api.deletePath(path);
      groups.forEach((g, gi) => {
        for (const t of g.tabs.filter((p) => p === path || p.startsWith(path + "/"))) closeTab(gi, t, true);
      });
      onRefresh();
      toast.success(`Moved ${res.name} to trash`, {
        actionLabel: "Undo",
        onAction: () => {
          void api
            .restorePath(res.path, res.rel)
            .then((r) => {
              onRefresh();
              toast.success(`Restored ${r.name}`);
            })
            .catch((e) => toast.error(plainError(e)));
        },
      });
    },
    [closeTab, groups, onRefresh],
  );

  const onMove = useCallback(
    async (src: string, destDir: string) => {
      const res = await api.movePath(src, destDir);
      remapPrefix(src, res.path);
      onRefresh();
      toast.success(`Moved ${res.name} → ${res.rel}`);
    },
    [onRefresh, remapPrefix],
  );

  const onCopy = useCallback(
    async (src: string, destDir: string) => {
      const res = await api.copyPath(src, destDir);
      onRefresh();
      toast.success(`Duplicated as ${res.name}`);
    },
    [onRefresh],
  );

  const focusGroup = useCallback(
    (idx: number) => {
      if (idx === focused) return;
      setFocused(idx);
      onOpenPath(groups[idx]?.active ?? null);
    },
    [focused, groups, onOpenPath],
  );

  const moveTabToGroup = useCallback(
    (from: number, path: string, to: number) => {
      if (from === to) return;
      setGroups((gs) => {
        const next = gs.map((g, i) => {
          if (i === from) {
            const tabs = g.tabs.filter((p) => p !== path);
            return { ...g, tabs, active: g.active === path ? (tabs[tabs.length - 1] ?? null) : g.active };
          }
          if (i === to) return { ...g, tabs: g.tabs.includes(path) ? g.tabs : [...g.tabs, path], active: path };
          return g;
        });
        if (next.length > 1 && next[from].tabs.length === 0) {
          setFocused(0);
          onOpenPath(path);
          return next.filter((_, i) => i !== from);
        }
        return next;
      });
      setFocused(to);
      onOpenPath(path);
      bufs.load(path);
    },
    [bufs, onOpenPath],
  );

  const orderedTabs = useCallback(
    (tabs: string[]) => [...tabs.filter((p) => pinned.has(p)), ...tabs.filter((p) => !pinned.has(p))],
    [pinned],
  );

  const fontFamily = FONT_FAMILIES[settings.editorFontFamily]?.css ?? FONT_FAMILIES.jetbrains.css;

  const renderGroup = (group: Group, gi: number) => {
    const active = group.active;
    const buf = active ? bufs.buffers[active] : undefined;
    const isText = buf?.kind === "text";
    const dirty = !!active && bufs.dirtyPaths.has(active);
    const previewKind = active ? previewKindForPath(active) : null;
    const showPreview = isText && previewKind !== null && group.previewMode !== "code";
    const showCode = !showPreview || group.previewMode === "split";
    const openMeta = active
      ? sections.reduce<FileTreeNode | null>((hit, s) => hit ?? (s.root ? findNode(s.root, active) : null), null)
      : null;
    const crumbs = openMeta ? openMeta.rel.split("/") : active ? [baseName(active)] : [];
    const lineCount = buf && buf.kind === "text" ? buf.content.split("\n").length : 0;
    const savePill = bufs.saving
      ? "Saving…"
      : dirty
        ? settings.autoSave
          ? "Auto-saving…"
          : "● Save"
        : settings.autoSave
          ? "Auto-save"
          : "Saved";

    return (
      <div
        key={gi}
        data-testid={`editor-group-${gi}`}
        onMouseDownCapture={() => focusGroup(gi)}
        className="flex min-h-0 min-w-0 flex-1 flex-col"
        style={groups.length === 2 ? { width: `${(gi === 0 ? splitMilli : 1000 - splitMilli) / 10}%`, flex: "none" } : undefined}
      >
        {/* Tab strip */}
        <div
          className={`flex h-[34px] flex-none items-stretch gap-px overflow-x-auto border-b border-line px-1.5 pt-1 ${gi === focused ? "bg-panel" : "bg-bg"}`}
          onDragOver={(e) => e.preventDefault()}
          onDrop={(e) => {
            e.preventDefault();
            try {
              const data = JSON.parse(e.dataTransfer.getData("text/codeveen-tab")) as { group: number; path: string };
              if (data.path) moveTabToGroup(data.group, data.path, gi);
            } catch {
              // not a tab drag
            }
          }}
        >
          {orderedTabs(group.tabs).map((path) => {
            const isActive = path === active;
            const isDirty = bufs.dirtyPaths.has(path);
            const isPinned = pinned.has(path);
            const badge = fileBadge(path.split(".").pop() ?? "");
            return (
              <div
                key={path}
                draggable
                onDragStart={(e) => e.dataTransfer.setData("text/codeveen-tab", JSON.stringify({ group: gi, path }))}
                onClick={() => openFile(path, gi)}
                onAuxClick={(e) => e.button === 1 && closeTab(gi, path)}
                onContextMenu={(e) => {
                  e.preventDefault();
                  setTabMenu({ group: gi, path, x: e.clientX, y: e.clientY });
                }}
                className={`group flex max-w-[190px] cursor-pointer items-center gap-1.5 rounded-t-[7px] border border-b-0 px-2.5 text-[12px] ${
                  isActive ? "border-line bg-[#0a0a0d] text-ink" : "border-transparent text-muted hover:bg-panel2"
                } ${gi === focused && isActive ? "shadow-[inset_0_2px_0_0_#e45a3a]" : ""}`}
                title={path}
              >
                {isPinned ? (
                  <span className="text-amber2" title="Pinned">
                    <Icon d={ICONS.pin} size={10} />
                  </span>
                ) : (
                  <span className="font-mono text-[8px] font-bold" style={{ color: badge.color }}>
                    {badge.label}
                  </span>
                )}
                <span className="truncate font-mono text-[11.5px]">{baseName(path)}</span>
                <button
                  className="flex h-[16px] w-[16px] flex-none items-center justify-center rounded-[4px] text-faint hover:bg-panel3 hover:text-ink"
                  onClick={(e) => {
                    e.stopPropagation();
                    closeTab(gi, path);
                  }}
                  title={isDirty ? "Unsaved changes — close…" : "Close tab (Ctrl+W)"}
                >
                  {isDirty ? <span className="h-2 w-2 rounded-full bg-amber group-hover:hidden" /> : null}
                  <span className={isDirty ? "hidden group-hover:block" : ""}>
                    <Icon d={ICONS.x} size={10} />
                  </span>
                </button>
              </div>
            );
          })}
          {group.tabs.length === 0 && <div className="flex items-center px-2 text-[12px] text-faint">No file open</div>}
          <button
            onClick={() => splitRight(active ?? undefined)}
            disabled={!active}
            title="Split editor right (Ctrl+\)"
            className="ml-auto flex h-[26px] w-[26px] flex-none items-center justify-center self-center rounded-[6px] text-faint hover:bg-panel2 hover:text-ink disabled:opacity-30"
          >
            <Icon d={ICONS.split} size={13} />
          </button>
        </div>

        {/* Breadcrumbs + editor actions */}
        <div className="flex h-[34px] flex-none items-center gap-1.5 border-b border-line bg-panel px-2.5">
          <nav className="flex min-w-0 items-center gap-0.5 overflow-hidden text-[11.5px]">
            {crumbs.map((seg, i) => {
              const isLast = i === crumbs.length - 1;
              const segPath = openMeta
                ? `${sections.find((s) => s.root && active?.startsWith(s.root.path))?.root?.path}/${crumbs.slice(0, i + 1).join("/")}`
                : "";
              return (
                <span key={i} className="flex min-w-0 items-center gap-0.5">
                  {i > 0 && <span className="text-faint">›</span>}
                  <button
                    type="button"
                    className={`truncate rounded-[4px] px-1 py-0.5 ${isLast ? "font-mono text-ink" : "text-muted hover:bg-panel2 hover:text-ink"}`}
                    onClick={() => !isLast && expandPaths([segPath])}
                    title={isLast ? (active ?? "") : `Reveal ${seg} in explorer`}
                  >
                    {seg}
                  </button>
                </span>
              );
            })}
            {openMeta && <span className="ml-1 hidden flex-none text-[10.5px] text-faint md:inline">{fmtBytes(openMeta.size)}</span>}
          </nav>
          <div className="ml-auto flex flex-none items-center gap-1">
            {isText && previewKind && (
              <span className="flex overflow-hidden rounded-[6px] border border-line bg-panel2">
                {(["code", "split", "preview"] as const).map((m) => (
                  <button
                    type="button"
                    key={m}
                    onClick={() => patchGroup(gi, { previewMode: m })}
                    title={m === "code" ? "Code only" : m === "split" ? "Code + preview side by side" : "Rendered preview only"}
                    className={`px-2 py-0.5 text-[11px] capitalize ${group.previewMode === m ? "bg-amber font-semibold text-amber-ink" : "text-muted hover:text-ink"}`}
                  >
                    {m === "preview" ? "Preview" : m}
                  </button>
                ))}
              </span>
            )}
            {isText && previewKind === "html" && active && (
              <button
                type="button"
                onClick={() => api.openExternalPath(active).catch((e) => toast.error(plainError(e)))}
                title="Open this HTML file in your system browser"
                className="rounded-[6px] border border-line bg-panel2 px-2 py-0.5 text-[11px] text-muted hover:text-ink"
              >
                Browser
              </button>
            )}
            {isText && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setFocused(gi);
                    openFind(false);
                  }}
                  title="Find in file (Ctrl+F)"
                  className="flex h-[24px] items-center gap-1 rounded-[6px] border border-line bg-panel2 px-2 text-[11px] text-muted hover:text-ink"
                >
                  <Icon d={ICONS.search} size={11} />
                  <span className="hidden sm:inline">Find</span>
                </button>
                <input
                  ref={(el) => {
                    gotoRefs.current[gi] = el;
                  }}
                  value={group.gotoQ}
                  onChange={(e) => patchGroup(gi, { gotoQ: e.target.value })}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      const n = parseInt(group.gotoQ, 10);
                      if (!Number.isNaN(n)) codeRefs.current[gi]?.gotoLine(n);
                    }
                  }}
                  placeholder=":line"
                  title="Go to line (Ctrl+G)"
                  className="h-[24px] w-[58px] rounded-[6px] border border-line bg-panel2 px-1.5 font-mono text-[11px] text-ink outline-none placeholder:text-faint focus:w-[82px] focus:border-amber/40"
                />
                {dirty && (
                  <button
                    type="button"
                    onClick={() => active && bufs.revert(active)}
                    title="Discard unsaved changes"
                    className="flex h-[24px] items-center gap-1 rounded-[6px] border border-line bg-panel2 px-1.5 text-[11px] text-muted hover:text-red"
                  >
                    <Icon d={ICONS.undo} size={11} />
                  </button>
                )}
              </>
            )}
            {active && isText && (
              <button
                type="button"
                onClick={() => {
                  if (dirty) {
                    setFocused(gi);
                    void bufs.save(active).then((ok) => {
                      if (ok) {
                        setLastSaved(new Date());
                        setSaveNonce((n) => n + 1);
                        onRefresh();
                      }
                    });
                  } else {
                    openSettings();
                  }
                }}
                title={
                  dirty
                    ? "Save changes now (Ctrl+S)"
                    : settings.autoSave
                      ? `Auto-save on${lastSaved ? ` · last saved ${lastSaved.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}` : ""} — click for settings`
                      : "Saved — click for Auto Save settings"
                }
                className={`h-[24px] rounded-[6px] border px-2 text-[11px] font-medium transition-colors ${
                  dirty
                    ? "border-amber/50 bg-amber/15 text-amber2 hover:bg-amber/25"
                    : "border-line bg-panel2 text-faint hover:text-ink"
                }`}
              >
                {savePill}
              </button>
            )}
          </div>
        </div>

        {group.findOpen && isText && (
          <FindBar
            state={group.find}
            focusNonce={group.findNonce}
            codeRef={{ current: codeRefs.current[gi] }}
            onChange={(find) => patchGroup(gi, { find })}
            onClose={() => patchGroup(gi, { findOpen: false })}
          />
        )}

        {closeConfirm && closeConfirm.group === gi && (
          <div className="flex items-center gap-2 border-b border-amber/30 bg-amber/10 px-4 py-2 text-[12px]">
            <span>
              <span className="font-mono">{baseName(closeConfirm.path)}</span> has unsaved changes.
            </span>
            <button
              className="ml-auto rounded-[6px] bg-amber px-2.5 py-1 font-semibold text-amber-ink"
              onClick={async () => {
                await bufs.save(closeConfirm.path);
                closeTab(gi, closeConfirm.path, true);
              }}
            >
              Save &amp; close
            </button>
            <button className="rounded-[6px] border border-line bg-panel2 px-2.5 py-1" onClick={() => closeTab(gi, closeConfirm.path, true)}>
              Discard
            </button>
            <button className="rounded-[6px] border border-line bg-panel2 px-2.5 py-1" onClick={() => setCloseConfirm(null)}>
              Cancel
            </button>
          </div>
        )}

        {buf?.error && isText && buf.content && (
          <div className="flex items-center gap-2 border-b border-red/30 bg-red/10 px-4 py-2 text-[12px] text-red">
            <span className="min-w-0 flex-1">{plainError(buf.error)}</span>
            <button className="flex-none rounded-[6px] border border-red/40 px-2 py-0.5 text-[11px]" onClick={() => active && void bufs.reloadFromDisk(active)}>
              Reload from disk
            </button>
          </div>
        )}

        {active && buf && !buf.loading ? (
          buf.kind === "image" || buf.kind === "pdf" ? (
            <Suspense
              fallback={
                <div className="grid flex-1 place-items-center text-[12.5px] text-faint">Loading preview…</div>
              }
            >
              <MediaViewer path={active} kind={buf.kind} />
            </Suspense>
          ) : buf.kind === "binary" ? (
            <div className="grid flex-1 place-items-center px-8">
              <div className="max-w-[440px] text-center">
                <div className="mb-2 text-[15px] font-semibold text-ink">Binary file</div>
                <p className="mb-4 text-[12.5px] leading-relaxed text-faint">
                  <span className="font-mono text-muted">{baseName(active)}</span>
                  {openMeta ? ` (${fmtBytes(openMeta.size)})` : ""} is not text, an image, or a PDF, so there is
                  nothing to edit or preview here. It stays untouched on disk — open it with your system app instead.
                </p>
                <button
                  onClick={() => api.openExternalPath(active).catch((e) => toast.error(plainError(e)))}
                  className="rounded-[7px] bg-amber px-3 py-1.5 text-[12px] font-semibold text-amber-ink"
                >
                  Open in system app
                </button>
              </div>
            </div>
          ) : buf.error && !buf.content ? (
            <div className="grid flex-1 place-items-center px-8">
              <div className="max-w-[440px] text-center">
                <div className="mb-2 text-[15px] font-semibold text-ink">Can't open this file as text</div>
                <p className="mb-4 text-[12.5px] leading-relaxed text-faint">{plainError(buf.error)}</p>
                <div className="flex justify-center gap-2">
                  <button
                    onClick={() => {
                      bufs.drop(active);
                      bufs.load(active);
                    }}
                    className="rounded-[7px] bg-amber px-3 py-1.5 text-[12px] font-semibold text-amber-ink"
                  >
                    Try again
                  </button>
                  <button
                    onClick={() => api.openExternalPath(active).catch((e) => toast.error(plainError(e)))}
                    className="rounded-[7px] border border-line bg-panel2 px-3 py-1.5 text-[12px] text-muted hover:text-ink"
                  >
                    Open in system app
                  </button>
                </div>
              </div>
            </div>
          ) : (
            <div className="flex min-h-0 flex-1 overflow-hidden bg-[#0a0a0d]">
              {showCode && (
                <div className="flex min-h-0 min-w-0 overflow-hidden" style={showPreview ? { width: `${previewMilli / 10}%` } : { flex: 1 }}>
                  <CodeEditor
                    ref={(h) => {
                      codeRefs.current[gi] = h;
                    }}
                    path={active}
                    content={buf.content}
                    fontSize={settings.editorFontSize}
                    fontFamily={fontFamily}
                    tabSize={settings.tabSize}
                    showLineNumbers={settings.showLineNumbers}
                    minimap={settings.minimap}
                    wrap={settings.wordWrap}
                    onChange={(c) => bufs.setContent(active, c)}
                    onCursor={(line, col) =>
                      patchGroup(gi, { cursor: group.cursor.line === line && group.cursor.col === col ? group.cursor : { line, col } })
                    }
                    onFocus={() => focusGroup(gi)}
                  />
                </div>
              )}
              {showPreview && group.previewMode === "split" && (
                <ResizeHandle
                  axis="x"
                  direction={1}
                  size={previewMilli}
                  min={200}
                  max={800}
                  onResize={setPreviewMilli}
                  onReset={() => setPreviewMilli(500)}
                  label="Resize split"
                  testId={`preview-handle-${gi}`}
                />
              )}
              {showPreview && <HtmlPreview path={active} content={buf.content} reloadKey={saveNonce} />}
            </div>
          )
        ) : (
          <div className="grid flex-1 place-items-center px-8">
            {buf?.loading || (active && !buf) ? (
              <div className="w-[320px]" aria-label="Opening file">
                <div className="mb-3 text-center text-[13px] text-faint">Opening {baseName(active ?? "")}…</div>
                {[92, 78, 86, 64, 80].map((w, i) => (
                  <div key={i} className="mb-2 h-[10px] animate-pulse rounded bg-panel3" style={{ width: `${w}%` }} />
                ))}
              </div>
            ) : (
              <div className="max-w-[420px] text-center">
                <div className="mb-3 text-[15px] font-semibold text-ink">Pick a file — or make one</div>
                <div className="mb-4 text-[12.5px] leading-relaxed text-faint">
                  The explorer on the left is your real folder tree. Code opens colour-highlighted, PNGs and PDFs open
                  as previews. Right-click any file or folder to create, rename, duplicate or delete.
                </div>
                <div className="flex flex-wrap justify-center gap-1.5 text-[11px] text-muted">
                  <span className="keycap">Ctrl+P</span>
                  <span>quick open</span>
                  <span className="keycap">Ctrl+Shift+F</span>
                  <span>search files</span>
                  <span className="keycap">Ctrl+S</span>
                  <span>save</span>
                  <span className="keycap">Ctrl+H</span>
                  <span>replace</span>
                  <span className="keycap">Ctrl+\</span>
                  <span>split</span>
                  <span className="keycap">Ctrl+,</span>
                  <span>settings</span>
                </div>
              </div>
            )}
          </div>
        )}

        {(!buf || buf.kind === "text" || buf.kind === "binary") && (
          <div className="flex h-[22px] flex-none items-center gap-2.5 overflow-hidden whitespace-nowrap border-t border-line bg-panel/90 px-2.5 text-[10.5px] text-faint">
            {isText ? (
              <>
                <span className="font-mono text-muted">
                  Ln {group.cursor.line}, Col {group.cursor.col}
                </span>
                <span>{lineCount} lines</span>
                <span className="text-amber2">{active ? languageLabel(active) : ""}</span>
                <span className="ml-auto flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => updateSettings({ wordWrap: !settings.wordWrap })}
                    title="Toggle word wrap (Alt+Z)"
                    className={`rounded px-1 hover:bg-panel2 ${settings.wordWrap ? "text-amber2" : "hover:text-ink"}`}
                  >
                    {settings.wordWrap ? "Wrap: On" : "Wrap: Off"}
                  </button>
                  <button
                    type="button"
                    onClick={() => updateSettings({ tabSize: settings.tabSize === 2 ? 4 : 2 })}
                    title="Switch tab size (2 / 4 spaces)"
                    className="rounded px-1 hover:bg-panel2 hover:text-ink"
                  >
                    Spaces: {settings.tabSize}
                  </button>
                  <button
                    type="button"
                    onClick={() => updateSettings({ minimap: !settings.minimap })}
                    title="Toggle minimap"
                    className={`hidden rounded px-1 hover:bg-panel2 sm:inline ${settings.minimap ? "text-ink" : "hover:text-ink"}`}
                  >
                    Minimap
                  </button>
                </span>
              </>
            ) : (
              <>
                <span>{buf?.kind === "binary" ? "Binary file" : "Editor"}</span>
                <span className="ml-auto">Ctrl+P quick open · Ctrl+Shift+F search</span>
              </>
            )}
          </div>
        )}
      </div>
    );
  };

  return (
    <div className="relative flex min-h-0 min-w-0 flex-1">
      {explorerCollapsed ? (
        <button
          onClick={onToggleExplorer}
          title="Show explorer (Ctrl+B)"
          className="flex w-[16px] flex-none shrink-0 items-start justify-center border-r border-line bg-panel pt-3 text-faint hover:bg-panel2 hover:text-amber2"
        >
          <Icon d={ICONS.chevronRight} size={12} />
        </button>
      ) : (
        <>
          <aside
            data-testid="explorer-panel"
            style={{ width: explorerW }}
            className="flex flex-none shrink-0 flex-col border-r border-line bg-panel"
          >
            <div className="px-3 pb-1.5 pt-3">
              <div className="mb-2 flex items-center">
                <h2 className="text-[11px] font-bold tracking-[0.14em] text-muted">EXPLORER</h2>
                <div className="ml-auto flex gap-0.5">
                  <ToolBtn title="New file (Ctrl+N)" onClick={() => setCreateSignal({ kind: "file", nonce: Date.now() })}>
                    <Icon d={ICONS.file} size={13} />
                  </ToolBtn>
                  <ToolBtn title="New folder" onClick={() => setCreateSignal({ kind: "folder", nonce: Date.now() })}>
                    <Icon d={ICONS.folder} size={13} />
                  </ToolBtn>
                  <ToolBtn
                    title="Reveal active file in explorer"
                    onClick={() => focusedActive && revealInExplorer(focusedActive)}
                  >
                    <Icon d={ICONS.target} size={13} />
                  </ToolBtn>
                  <ToolBtn title="Refresh tree" onClick={onRefresh}>
                    <Icon d={ICONS.refresh} size={13} />
                  </ToolBtn>
                  <ToolBtn title="Collapse all folders" onClick={() => setExpanded(new Set())}>
                    <span className="text-[11px] font-bold">−</span>
                  </ToolBtn>
                  <ToolBtn title="Hide explorer (Ctrl+B)" onClick={onToggleExplorer}>
                    <Icon d={ICONS.chevronLeft} size={13} />
                  </ToolBtn>
                </div>
              </div>
              <input
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="Filter files…"
                className="w-full rounded-[7px] border border-line bg-panel2 px-2.5 py-1.5 text-[12px] outline-none placeholder:text-faint focus:border-amber/40"
              />
            </div>
            <FileTree
              sections={sections}
              activePath={focusedActive}
              dirtyPaths={bufs.dirtyPaths}
              expanded={expanded}
              filter={filter}
              createSignal={createSignal}
              revealSignal={revealSignal}
              onToggle={(p) =>
                setExpanded((prev) => {
                  const next = new Set(prev);
                  if (next.has(p)) next.delete(p);
                  else next.add(p);
                  return next;
                })
              }
              onExpand={expandPaths}
              onOpenFile={(p) => openFile(p)}
              onCreate={onCreate}
              onRename={onRename}
              onDelete={onDelete}
              onMove={onMove}
              onCopy={onCopy}
              onOpenToSide={(p) => splitRight(p)}
            />
          </aside>
          <ResizeHandle
            axis="x"
            direction={1}
            size={explorerW}
            min={180}
            max={520}
            onResize={setExplorerW}
            onReset={() => setExplorerW(280)}
            label="Resize explorer"
            testId="explorer-handle"
          />
        </>
      )}

      <section data-panel-area className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">
        <div className={panelMaximized ? "hidden" : "contents"}>
          <div className="flex min-h-0 min-w-0 flex-1">
            {renderGroup(groups[0], 0)}
            {groups.length === 2 && (
              <>
                <ResizeHandle
                  axis="x"
                  direction={1}
                  size={splitMilli}
                  min={200}
                  max={800}
                  onResize={setSplitMilli}
                  onReset={() => setSplitMilli(500)}
                  label="Resize editor groups"
                  testId="group-handle"
                />
                {renderGroup(groups[1], 1)}
              </>
            )}
          </div>
        </div>
        <div ref={panelSlotRef} className={panelMaximized ? "flex min-h-0 flex-1 flex-col" : "flex-none"} />
      </section>

      {tabMenu && (
        <>
          <div className="fixed inset-0 z-40" onClick={() => setTabMenu(null)} onContextMenu={(e) => { e.preventDefault(); setTabMenu(null); }} />
          <div
            className="fixed z-50 w-[240px] rounded-[9px] border border-line2 bg-panel2 py-1 shadow-2xl"
            style={{ left: Math.min(tabMenu.x, window.innerWidth - 250), top: Math.min(tabMenu.y, window.innerHeight - 320) }}
          >
            <TabMenuItem label="Close" hint="Ctrl+W" onClick={() => { closeTab(tabMenu.group, tabMenu.path); setTabMenu(null); }} />
            <TabMenuItem label="Close Others" onClick={() => { closeOthers(tabMenu.group, tabMenu.path); setTabMenu(null); }} />
            <TabMenuItem label="Close to the Right" onClick={() => { closeToRight(tabMenu.group, tabMenu.path); setTabMenu(null); }} />
            <div className="my-1 border-t border-line" />
            <TabMenuItem
              label={pinned.has(tabMenu.path) ? "Unpin Tab" : "Pin Tab"}
              onClick={() => {
                setPinned((prev) => {
                  const next = new Set(prev);
                  if (next.has(tabMenu.path)) next.delete(tabMenu.path);
                  else next.add(tabMenu.path);
                  return next;
                });
                setTabMenu(null);
              }}
            />
            <TabMenuItem label="Split Right" hint="Ctrl+\" onClick={() => { splitRight(tabMenu.path); setTabMenu(null); }} />
            <div className="my-1 border-t border-line" />
            <TabMenuItem
              label="Copy Path"
              onClick={() => {
                void navigator.clipboard.writeText(tabMenu.path).catch(() => undefined);
                setTabMenu(null);
              }}
            />
            <TabMenuItem
              label="Reveal in Explorer"
              onClick={() => {
                if (explorerCollapsed) onToggleExplorer();
                revealInExplorer(tabMenu.path);
                setTabMenu(null);
              }}
            />
          </div>
        </>
      )}
    </div>
  );
}

function TabMenuItem({ label, hint, onClick }: { label: string; hint?: string; onClick: () => void }) {
  return (
    <button onClick={onClick} className="flex w-full items-center px-3 py-1.5 text-left text-[12px] text-ink hover:bg-panel3">
      <span>{label}</span>
      {hint && <span className="ml-auto text-[10.5px] text-faint">{hint}</span>}
    </button>
  );
}

function ToolBtn({ title, onClick, children }: { title: string; onClick: () => void; children: React.ReactNode }) {
  return (
    <button title={title} onClick={onClick} className="flex h-[24px] w-[24px] items-center justify-center rounded-[6px] text-faint hover:bg-panel2 hover:text-ink">
      {children}
    </button>
  );
}
