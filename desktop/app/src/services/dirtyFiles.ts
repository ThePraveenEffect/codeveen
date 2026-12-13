// Which open files have unsaved changes — published by the editor so
// other surfaces (search replace preview) can warn and skip them
// instead of writing under a dirty buffer.
import { useSyncExternalStore } from "react";

let dirty: Set<string> = new Set();
const listeners = new Set<() => void>();

export function setDirtyPaths(paths: Set<string>) {
  const same = paths.size === dirty.size && [...paths].every((p) => dirty.has(p));
  if (same) return;
  dirty = new Set(paths);
  for (const l of listeners) l();
}

export function getDirtyPaths(): Set<string> {
  return dirty;
}

export function useDirtyPaths(): Set<string> {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => dirty,
  );
}
