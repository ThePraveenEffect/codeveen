import { useEffect, useRef, useState } from "react";
import { WorkspaceMenuList } from "../features/workspace/WorkspaceMenu";
import { basename, fmtClock } from "../shared/format";
import { ICONS, Icon } from "../shared/icons";
import type {
  CheckResult,
  GitStatus,
  HeyRishiStatus,
  Thread,
  View,
  WorkspaceInfo,
} from "../shared/types";

export function StatusBar({
  watching,
  live,
  projectCwd,
  git,
  threads,
  activeThread,
  isNew,
  view,
  rishi,
  checks,
  terminalOpen,
  onToggleTerminal,
  workspace,
  onPickWorkspace,
  onOpenFolder,
  onSetNotes,
  gitLabel,
  onOpenGit,
  onOpenRuns,
  onOpenUsage,
  usageLabel,
  waitingCount = 0,
  onOpenWaiting,
}: {
  watching: boolean;
  live: boolean;
  projectCwd: string;
  git: GitStatus | null;
  threads: Thread[];
  activeThread: Thread | undefined;
  isNew: boolean;
  view: View;
  rishi: HeyRishiStatus | null;
  checks: CheckResult | null;
  terminalOpen?: boolean;
  onToggleTerminal?: () => void;
  workspace: WorkspaceInfo | null;
  onPickWorkspace: (path: string) => void;
  onOpenFolder: () => void;
  onSetNotes: () => void;
  gitLabel?: string | null;
  onOpenGit?: () => void;
  onOpenRuns?: () => void;
  onOpenUsage?: () => void;
  usageLabel?: string | null;
  waitingCount?: number;
  onOpenWaiting?: () => void;
}) {
  const [clock, setClock] = useState(fmtClock());
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRef = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    const onOpen = () => setMenuOpen(true);
    const onDown = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node))
        setMenuOpen(false);
    };
    window.addEventListener("codeveen-open-workspace-menu", onOpen);
    window.addEventListener("mousedown", onDown);
    return () => {
      window.removeEventListener("codeveen-open-workspace-menu", onOpen);
      window.removeEventListener("mousedown", onDown);
    };
  }, []);

  useEffect(() => {
    const iv = setInterval(() => setClock(fmtClock()), 1000);
    return () => clearInterval(iv);
  }, []);

  const activeCount = threads.filter(
    (t) => t.status === "working" || t.status === "queued",
  ).length;

  const tz = (() => {
    try {
      const parts = new Intl.DateTimeFormat(undefined, { timeZoneName: "short" }).formatToParts(new Date());
      return parts.find((p) => p.type === "timeZoneName")?.value ?? "";
    } catch {
      return "";
    }
  })();

  return (
    <footer className="flex h-[24px] flex-none shrink-0 select-none items-center gap-2 overflow-hidden whitespace-nowrap border-t border-line bg-panel px-2.5 text-[11px] text-muted">
      <span className="flex items-center gap-1.5" title={live ? (watching ? "Bridge watcher active" : "Bridge polling") : "Browser preview mode"}>
        <span className={`h-[6px] w-[6px] rounded-full ${watching && live ? "bg-green" : "bg-red"}`} />
        <span className="hidden sm:inline">{live ? (watching ? "Live" : "Polling") : "Preview"}</span>
      </span>

      <span className="h-3 w-px bg-line" />

      <span className="relative" ref={menuRef}>
        <button
          type="button"
          onClick={() => setMenuOpen((v) => !v)}
          title={projectCwd ? `Workspace: ${projectCwd} — click to switch` : "Open a workspace folder"}
          className="flex items-center gap-1 rounded px-1 py-px text-ink transition-colors hover:bg-panel3"
        >
          <Icon d={ICONS.folder} size={11} />
          <span className="max-w-[140px] truncate">{projectCwd ? basename(projectCwd) : "Open Folder…"}</span>
          <span className="text-[9px] text-faint">▾</span>
        </button>
        {menuOpen && (
          <span className="absolute bottom-[calc(100%+6px)] left-0 z-50 block">
            <WorkspaceMenuList
              workspace={workspace}
              onPick={(p) => {
                setMenuOpen(false);
                onPickWorkspace(p);
              }}
              onOpenFolder={() => {
                setMenuOpen(false);
                onOpenFolder();
              }}
              onSetNotes={() => {
                setMenuOpen(false);
                onSetNotes();
              }}
            />
          </span>
        )}
      </span>

      <button
        type="button"
        onClick={onOpenGit}
        title="Open Source Control (Ctrl+Shift+G)"
        className="flex max-w-[260px] items-center gap-1 truncate rounded px-1 py-px transition-colors hover:bg-panel3 hover:text-ink"
      >
        <Icon d={ICONS.branch} size={11} />
        <span className="truncate">{gitLabel || git?.summary || "no git"}</span>
      </button>

      <span className="h-3 w-px bg-line" />

      <button
        type="button"
        onClick={onOpenRuns}
        title="Open Runs board"
        className="flex items-center gap-1 rounded px-1 py-px transition-colors hover:bg-panel3 hover:text-ink"
      >
        {activeCount > 0 && <span className="pulse-dot h-[6px] w-[6px] rounded-full bg-amber" />}
        <span>
          {activeCount > 0 ? `${activeCount} running` : `${threads.length} threads`}
        </span>
      </button>

      <button
        type="button"
        onClick={onOpenUsage}
        title="Usage & Limits — subscription bars + local ledger"
        className="flex max-w-[220px] items-center gap-1 truncate rounded px-1 py-px transition-colors hover:bg-panel3 hover:text-ink"
      >
        <Icon d={ICONS.usage} size={11} />
        <span className="truncate">{usageLabel || "usage"}</span>
      </button>

      {waitingCount > 0 && (
        <button
          type="button"
          data-testid="statusbar-waiting"
          onClick={onOpenWaiting}
          title="Approvals and questions waiting on you"
          className="flex items-center gap-1 rounded px-1 py-px text-amber2 transition-colors hover:bg-amber/10"
        >
          <Icon d={ICONS.warn} size={11} />
          <span>
            {waitingCount} waiting
          </span>
        </button>
      )}

      {view === "threads" && !isNew && activeThread?.status && (
        <span
          className={`hidden md:inline ${
            activeThread.status === "working"
              ? "text-amber2"
              : activeThread.status === "done"
                ? "text-green"
                : activeThread.status === "failed"
                  ? "text-red"
                  : "text-faint"
          }`}
        >
          · {activeThread.status}
        </span>
      )}

      {checks && (
        <span className={checks.ok ? "text-green" : "text-red"}>
          · checks {checks.ok ? "passed" : "failed"}
        </span>
      )}

      <span className="ml-auto flex items-center gap-2">
        <span
          title={rishi ? `HeyRishi: ${rishi.detail}` : "HeyRishi voice bridge"}
          className={`hidden items-center gap-1 md:flex ${rishi?.active ? "text-green" : "text-faint"}`}
        >
          <span className={`h-[6px] w-[6px] rounded-full ${rishi?.active ? "bg-green" : "bg-faint"}`} />
          Rishi {rishi?.active ? "on" : "off"}
        </span>

        <button
          type="button"
          onClick={onToggleTerminal}
          title="Toggle terminal (Ctrl+`)"
          aria-label="Toggle terminal"
          aria-pressed={!!terminalOpen}
          className={`rounded px-1.5 py-px font-mono text-[10.5px] transition-colors ${
            terminalOpen ? "bg-amber/15 text-amber2" : "hover:bg-panel2 hover:text-ink"
          }`}
        >
          &gt;_ Terminal
        </button>

        <span className="hidden text-faint lg:inline" title={`CodeVeen ${__APP_VERSION__}`}>
          v{__APP_VERSION__}
        </span>

        <span className="font-mono text-[10.5px] text-faint" title="Local time">
          {clock}{tz ? ` ${tz}` : ""}
        </span>
      </span>
    </footer>
  );
}
