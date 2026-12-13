// Workspace service hook — the chosen workspace folder (audit P0-5)
// plus the project files, notes, graph, git and HeyRishi state rooted
// in it. The Rust core (paths.rs) is the single source of truth for
// the workspace; this hook mirrors it and re-roots every view on a
// switch: explorer trees, file lists, graph, git and search all read
// through the same Rust roots, so reloading them is the whole switch.
import { useCallback, useEffect, useRef, useState } from "react";
import type {
  GitStatus,
  GraphData,
  HeyRishiStatus,
  FileTreeNode,
  ProjectFile,
  WorkspaceInfo,
} from "../shared/types";
import * as api from "./tauri";

export function useWorkspace() {
  const [workspace, setWorkspace] = useState<WorkspaceInfo | null>(null);
  const [workspaceLoaded, setWorkspaceLoaded] = useState(false);
  const [workspaceError, setWorkspaceError] = useState<string | null>(null);
  const [files, setFiles] = useState<ProjectFile[]>([]);
  const [projectTree, setProjectTree] = useState<FileTreeNode | null>(null);
  const [notesTree, setNotesTree] = useState<FileTreeNode | null>(null);
  const [notes, setNotes] = useState<ProjectFile[]>([]);
  const [graph, setGraph] = useState<GraphData | null>(null);
  const [git, setGit] = useState<GitStatus | null>(null);
  const [rishi, setRishi] = useState<HeyRishiStatus | null>(null);
  const [loading, setLoading] = useState(false);
  const currentRef = useRef<string | null>(null);

  const loadFiles = useCallback(async () => {
    if (!api.isTauri) return;
    try {
      const [f, n, pt, nt] = await Promise.all([
        api.listProjectFiles(),
        api.listNotes(),
        api.listFileTree("project").catch(() => null),
        api.listFileTree("notes").catch(() => null),
      ]);
      setFiles(f);
      setNotes(n);
      setProjectTree(pt);
      setNotesTree(nt);
    } catch {
      /* preview fallback: lists stay empty, UI says desktop required */
    }
  }, []);

  const loadGraph = useCallback(async () => {
    if (!api.isTauri) return;
    setLoading(true);
    try {
      setGraph(await api.graphData());
    } catch {
      setGraph(null);
    } finally {
      setLoading(false);
    }
  }, []);

  const loadGit = useCallback(async (cwd?: string) => {
    if (!api.isTauri) return;
    try {
      setGit(await api.gitStatus(cwd || currentRef.current || ""));
    } catch {
      setGit(null);
    }
  }, []);

  const loadRishi = useCallback(async () => {
    if (!api.isTauri) return;
    try {
      setRishi(await api.heyrishiStatus());
    } catch {
      setRishi(null);
    }
  }, []);

  /** Re-root every workspace-backed view after a switch. */
  const reloadAll = useCallback(async () => {
    setGraph(null);
    await Promise.all([loadFiles(), loadGraph(), loadGit()]);
  }, [loadFiles, loadGraph, loadGit]);

  const applyInfo = useCallback(
    async (info: WorkspaceInfo) => {
      const changed = info.current !== currentRef.current;
      currentRef.current = info.current;
      setWorkspace(info);
      setWorkspaceError(null);
      if (changed) {
        // Let other surfaces (terminal, editor buffers) follow the
        // switch without prop-drilling through every view.
        window.dispatchEvent(
          new CustomEvent("codeveen-workspace-changed", { detail: info }),
        );
        await reloadAll();
      }
    },
    [reloadAll],
  );

  const loadWorkspace = useCallback(async () => {
    if (!api.isTauri) {
      setWorkspaceLoaded(true);
      return;
    }
    try {
      const info = await api.workspaceGet();
      currentRef.current = info.current;
      setWorkspace(info);
      if (info.current) await reloadAll();
    } catch (e) {
      setWorkspaceError(String(e));
    } finally {
      setWorkspaceLoaded(true);
    }
  }, [reloadAll]);

  const switchWorkspace = useCallback(
    async (path: string) => {
      try {
        const info = await api.workspaceSet(path);
        await applyInfo(info);
        return info;
      } catch (e) {
        setWorkspaceError(String(e));
        return null;
      }
    },
    [applyInfo],
  );

  /** File > Open Folder: native picker, then switch. */
  const openFolder = useCallback(async () => {
    const picked = await api.pickFolder("Open workspace folder").catch(() => null);
    if (!picked) return null;
    return switchWorkspace(picked);
  }, [switchWorkspace]);

  const setNotesFolder = useCallback(async () => {
    const picked = await api.pickFolder("Choose notes folder").catch(() => null);
    if (!picked) return null;
    try {
      const info = await api.workspaceSetNotes(picked);
      setWorkspace(info);
      await loadFiles();
      setGraph(null);
      await loadGraph();
      return info;
    } catch (e) {
      setWorkspaceError(String(e));
      return null;
    }
  }, [loadFiles, loadGraph]);

  useEffect(() => {
    loadWorkspace();
    loadRishi();
    const iv = setInterval(loadRishi, 15000);
    return () => clearInterval(iv);
  }, [loadWorkspace, loadRishi]);

  return {
    workspace,
    workspaceLoaded,
    workspaceError,
    setWorkspaceError,
    switchWorkspace,
    openFolder,
    setNotesFolder,
    files,
    projectTree,
    notesTree,
    notes,
    graph,
    git,
    rishi,
    loading,
    loadFiles,
    loadGraph,
    loadGit,
    loadRishi,
    projectCwd: workspace?.current ?? "",
  };
}
