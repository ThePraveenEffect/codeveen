// One toast system for the whole app. Before this, EditorView had a
// private toast, other surfaces showed raw `String(e)` banners or
// nothing at all. Now every surface calls toast.success/info/error
// and errors pass through plainError() so the user reads plain words,
// not Rust io::Error strings.
import { useSyncExternalStore } from "react";

export type ToastKind = "success" | "info" | "error";

export type Toast = {
  id: number;
  kind: ToastKind;
  msg: string;
  actionLabel?: string;
  onAction?: () => void;
};

let toasts: Toast[] = [];
let nextId = 1;
const listeners = new Set<() => void>();
const timers = new Map<number, ReturnType<typeof setTimeout>>();

function emit() {
  for (const l of listeners) l();
}

function dismiss(id: number) {
  const t = timers.get(id);
  if (t) clearTimeout(t);
  timers.delete(id);
  toasts = toasts.filter((x) => x.id !== id);
  emit();
}

function push(kind: ToastKind, msg: string, opts?: { actionLabel?: string; onAction?: () => void; duration?: number }) {
  const id = nextId++;
  const toast: Toast = { id, kind, msg, actionLabel: opts?.actionLabel, onAction: opts?.onAction };
  // Newest on top, cap the stack so a burst of errors cannot bury the UI.
  toasts = [toast, ...toasts].slice(0, 5);
  emit();
  const duration = opts?.duration ?? (kind === "error" ? 12000 : kind === "success" ? 4500 : 7000);
  timers.set(id, setTimeout(() => dismiss(id), duration));
  return id;
}

export const toast = {
  success: (msg: string, opts?: { actionLabel?: string; onAction?: () => void }) => push("success", msg, opts),
  info: (msg: string, opts?: { actionLabel?: string; onAction?: () => void }) => push("info", msg, opts),
  error: (msg: string, opts?: { actionLabel?: string; onAction?: () => void }) => push("error", msg, opts),
  dismiss,
};

/** Turn a raw error (Rust string, JS Error, Tauri rejection) into words
 * a person would say. Known shapes get a real explanation; anything
 * else is trimmed to its first readable sentence. */
export function plainError(e: unknown): string {
  // Tauri CommandError rejections arrive as {code, message, detail} objects.
  const objMsg = (e && typeof e === "object" && "message" in e && typeof (e as { message: unknown }).message === "string")
    ? (e as { message: string }).message : null;
  const objCode = (e && typeof e === "object" && "code" in e) ? String((e as { code: unknown }).code) : "";
  if (objCode === "trust_tier_blocked" && objMsg) return objMsg;
  let s = objMsg ?? (e instanceof Error ? e.message : String(e ?? ""));
  s = s.replace(/^Error:\s*/i, "").trim();
  const lower = s.toLowerCase();
  if (lower.includes("path outside allowed") || lower.includes("path_outside_workspace"))
    return "That file is outside your workspace folders, so CodeVeen won't touch it.";
  if (lower.includes("no such file") || lower.includes("path does not exist"))
    return "That file isn't there anymore — it may have been moved or deleted. Refresh and try again.";
  if (lower.includes("permission denied") || lower.includes("operation not permitted"))
    return "The system refused permission for that. Check the file's permissions, then try again.";
  if (lower.includes("already exists") || lower.includes("file exists"))
    return "Something with that name is already there. Pick a different name.";
  if (lower.includes("binary file"))
    return "That file isn't text, so it can't be edited here. Open it with your system app instead.";
  if (lower.includes("too large"))
    return "That file is too large for the editor. It stays untouched on disk.";
  if (lower.includes("changed since the preview"))
    return "A file changed since the preview, so it was left alone. Search again, then replace.";
  if (lower.includes("timed out") || lower.includes("timeout"))
    return "That took too long and was stopped. Try again — if it keeps happening, the workspace may be very large.";
  if (lower.includes("is a directory"))
    return "That's a folder, not a file.";
  if (lower.includes("not a directory"))
    return "That path goes through something that isn't a folder.";
  if (lower.includes("directory not empty"))
    return "That folder still has files in it.";
  // Fallback: first sentence, capped, no stack traces or JSON blobs.
  const first = s.split("\n")[0].trim();
  if (!first || first.startsWith("{") || first.startsWith("[")) return "Something went wrong. Try again.";
  return first.length > 220 ? `${first.slice(0, 217)}…` : first;
}

export function useToasts(): Toast[] {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    () => toasts,
  );
}
