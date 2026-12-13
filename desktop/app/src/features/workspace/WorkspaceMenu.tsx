// Workspace switcher list — shared by the status-bar menu and the
// Header File menu. Current workspace is checked; recents switch in
// one click; Open Folder and the notes root live at the bottom.
import { basename } from "../../shared/format";
import { ICONS, Icon } from "../../shared/icons";
import type { WorkspaceInfo } from "../../shared/types";

export function WorkspaceMenuList({
  workspace,
  onPick,
  onOpenFolder,
  onSetNotes,
}: {
  workspace: WorkspaceInfo | null;
  onPick: (path: string) => void;
  onOpenFolder: () => void;
  onSetNotes: () => void;
}) {
  const recents = workspace?.recents ?? [];
  const current = workspace?.current ?? null;
  return (
    <div className="w-[320px] overflow-hidden rounded-xl border border-line2 bg-panel2 shadow-2xl">
      <div className="border-b border-line px-3.5 py-2.5">
        <div className="text-[10.5px] font-semibold uppercase tracking-wider text-faint">
          Workspace
        </div>
        <div className="mt-0.5 truncate text-[12.5px] font-semibold text-ink">
          {current ? basename(current) : "No folder open"}
        </div>
        {current && (
          <div className="truncate font-mono text-[10.5px] text-faint" title={current}>
            {current}
          </div>
        )}
      </div>

      <div className="max-h-[240px] overflow-y-auto py-1">
        {recents.length === 0 && (
          <div className="px-3.5 py-2 text-[12px] text-faint">No recent workspaces yet</div>
        )}
        {recents.map((r) => (
          <button
            key={r.path}
            onClick={() => onPick(r.path)}
            className="flex w-full items-center gap-2.5 px-3.5 py-2 text-left transition-colors hover:bg-panel3"
          >
            <span className="w-[14px] shrink-0 text-green">
              {r.path === current && <Icon d={ICONS.check} size={13} />}
            </span>
            <span className="min-w-0">
              <span className="block text-[12.5px] font-medium text-ink">{basename(r.path)}</span>
              <span className="block truncate font-mono text-[10.5px] text-faint">{r.path}</span>
            </span>
          </button>
        ))}
      </div>

      <div className="border-t border-line py-1">
        <button
          onClick={onOpenFolder}
          className="flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[12.5px] text-ink transition-colors hover:bg-panel3"
        >
          <Icon d={ICONS.folder} size={14} />
          Open Folder…
          <kbd className="ml-auto rounded border border-line2 px-1.5 py-0.5 text-[10px] text-muted">
            Ctrl K
          </kbd>
        </button>
        <button
          onClick={onSetNotes}
          className="flex w-full items-center gap-2.5 px-3.5 py-2 text-left text-[12.5px] text-muted transition-colors hover:bg-panel3 hover:text-ink"
        >
          <Icon d={ICONS.file} size={14} />
          <span className="min-w-0">
            <span className="block">Notes folder…</span>
            <span className="block truncate font-mono text-[10.5px] text-faint">
              {workspace?.notes || "defaults to <workspace>/notes"}
            </span>
          </span>
        </button>
      </div>
    </div>
  );
}
