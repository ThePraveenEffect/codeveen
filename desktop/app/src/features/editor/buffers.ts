// Editor buffers — VS Code's model/view split: buffers (text + saved
// snapshot + error) live here, keyed by path, so dirty drafts survive
// tab switches exactly like VS Code. The view only renders them.
//
// A buffer also knows its KIND: text files load their content,
// images/PDFs are preview-only (the MediaViewer fetches bytes
// itself), and unknown binaries never get read as text at all —
// that was the old "PNG shows an error" bug.
import { useCallback, useMemo, useRef, useState } from "react";
import * as api from "../../services/tauri";
import { loadSettings } from "../../shared/settings";
import { isTextExt, mediaKindForPath } from "./tree";

export type BufferKind = "text" | "image" | "pdf" | "binary";

export type Buffer = {
  kind: BufferKind;
  content: string;
  saved: string;
  error: string | null;
  loading: boolean;
};

export function kindForPath(path: string): BufferKind {
  const media = mediaKindForPath(path);
  if (media) return media;
  const name = path.split("/").pop() ?? "";
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 ? name.slice(dot + 1).toLowerCase() : "";
  // Dotfiles (.gitignore) and extension-less files (Makefile) are text.
  if (ext === "" || name.startsWith(".")) return "text";
  return isTextExt(ext) ? "text" : "binary";
}

export function useBuffers() {
  const [buffers, setBuffers] = useState<Record<string, Buffer>>({});
  const [saving, setSaving] = useState(false);
  const buffersRef = useRef(buffers);
  buffersRef.current = buffers;

  const load = useCallback(async (path: string) => {
    const kind = kindForPath(path);
    setBuffers((b) =>
      b[path] ? b : { ...b, [path]: { kind, content: "", saved: "", error: null, loading: kind === "text" } },
    );
    if (kind !== "text") return;
    try {
      const content = await api.readTextFile(path);
      setBuffers((b) => ({ ...b, [path]: { kind, content, saved: content, error: null, loading: false } }));
    } catch (e) {
      setBuffers((b) => ({
        ...b,
        [path]: { kind, content: "", saved: "", error: String(e), loading: false },
      }));
    }
  }, []);

  const setContent = useCallback((path: string, content: string) => {
    setBuffers((b) => (b[path] ? { ...b, [path]: { ...b[path], content } } : b));
  }, []);

  const save = useCallback(async (path: string): Promise<boolean> => {
    const buf = buffersRef.current[path];
    if (!buf || buf.kind !== "text" || buf.content === buf.saved) return false;
    // Settings: trim trailing whitespace on save (VS Code files.trimTrailingWhitespace).
    const content = loadSettings().trimTrailingOnSave
      ? buf.content.replace(/[ \t]+$/gm, "")
      : buf.content;
    if (content !== buf.content) {
      setBuffers((b) => (b[path] ? { ...b, [path]: { ...b[path], content } } : b));
    }
    setSaving(true);
    try {
      await api.writeTextFile(path, content);
      setBuffers((b) => ({
        ...b,
        [path]: { ...b[path], content, saved: content, error: null },
      }));
      return true;
    } catch (e) {
      setBuffers((b) => ({
        ...b,
        [path]: { ...b[path], error: `Save failed: ${String(e)}` },
      }));
      return false;
    } finally {
      setSaving(false);
    }
  }, []);

  /** VS Code auto-save saves every dirty editor, not just the active one. */
  const saveAll = useCallback(async (): Promise<number> => {
    const dirty = Object.entries(buffersRef.current)
      .filter(([, b]) => b.kind === "text" && b.content !== b.saved)
      .map(([p]) => p);
    let saved = 0;
    for (const p of dirty) {
      if (await save(p)) saved++;
    }
    return saved;
  }, [save]);

  /** Re-read a clean buffer from disk after an external write
   * (replace-in-files). Dirty buffers are left alone — the caller
   * warns instead of silently discarding unsaved work. */
  const reloadFromDisk = useCallback(async (path: string): Promise<boolean> => {
    const buf = buffersRef.current[path];
    if (!buf || buf.kind !== "text" || buf.content !== buf.saved) return false;
    try {
      const content = await api.readTextFile(path);
      setBuffers((b) =>
        b[path] && b[path].content === b[path].saved
          ? { ...b, [path]: { ...b[path], content, saved: content, error: null } }
          : b,
      );
      return true;
    } catch {
      return false;
    }
  }, []);

  const revert = useCallback((path: string) => {
    setBuffers((b) =>
      b[path] ? { ...b, [path]: { ...b[path], content: b[path].saved, error: null } } : b,
    );
  }, []);

  const drop = useCallback((path: string) => {
    setBuffers((b) => {
      const next = { ...b };
      delete next[path];
      return next;
    });
  }, []);

  const rename = useCallback((oldPath: string, newPath: string) => {
    setBuffers((b) => {
      if (!b[oldPath]) return b;
      const next = { ...b, [newPath]: { ...b[oldPath], kind: kindForPath(newPath) } };
      delete next[oldPath];
      return next;
    });
  }, []);

  const dirtyPaths = useMemo(() => {
    const s = new Set<string>();
    for (const [path, buf] of Object.entries(buffers)) {
      if (buf.kind === "text" && buf.content !== buf.saved) s.add(path);
    }
    return s;
  }, [buffers]);

  return { buffers, saving, load, setContent, save, saveAll, revert, drop, rename, reloadFromDisk, dirtyPaths };
}
