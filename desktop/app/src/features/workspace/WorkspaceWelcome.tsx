// First-run welcome (audit P0-5): a fresh install has no workspace,
// so CodeVeen asks for a folder instead of assuming one. Open Folder
// uses the native picker; recents and the legacy quick-pick cover the
// "just open my project" path in one click.
import logoMark from "../../assets/codeveen-logo-mark.png";
import { basename } from "../../shared/format";
import { ICONS, Icon } from "../../shared/icons";
import type { WorkspaceInfo } from "../../shared/types";

export function WorkspaceWelcome({
  workspace,
  error,
  onOpenFolder,
  onPick,
}: {
  workspace: WorkspaceInfo | null;
  error: string | null;
  onOpenFolder: () => void;
  onPick: (path: string) => void;
}) {
  const recents = workspace?.recents ?? [];
  const suggested = workspace?.suggested ?? null;
  return (
    <div className="bg-circuit-grid flex min-h-0 flex-1 items-center justify-center bg-bg p-8">
      <div className="w-full max-w-[560px] rounded-2xl border border-line bg-panel p-8 shadow-2xl">
        <div className="flex items-center gap-3">
          <img
            src={logoMark}
            alt="CodeVeen logo"
            className="h-[44px] w-[44px] rounded-[10px] border border-line2 bg-black object-cover"
          />
          <div>
            <h1 className="text-[20px] font-bold leading-tight">Welcome to CodeVeen</h1>
            <p className="text-[12.5px] text-muted">
              Open a folder to start. The explorer, graph, search and terminal all root in it.
            </p>
          </div>
        </div>

        <button
          onClick={onOpenFolder}
          className="mt-7 flex w-full items-center justify-center gap-2 rounded-xl bg-amber px-4 py-3 text-[14px] font-semibold text-black transition-opacity hover:opacity-90"
        >
          <Icon d={ICONS.folder} size={17} />
          Open Folder…
        </button>

        {suggested && (
          <button
            onClick={() => onPick(suggested)}
            className="mt-3 flex w-full items-center gap-2.5 rounded-xl border border-line2 bg-panel2 px-4 py-3 text-left transition-colors hover:bg-panel3"
          >
            <Icon d={ICONS.folder} size={16} />
            <span className="min-w-0">
              <span className="block text-[13px] font-semibold text-ink">
                Use {basename(suggested)}
              </span>
              <span className="block truncate font-mono text-[11px] text-faint">{suggested}</span>
            </span>
            <span className="ml-auto shrink-0 rounded border border-line2 px-1.5 py-0.5 text-[10px] text-muted">
              found on this machine
            </span>
          </button>
        )}

        {recents.length > 0 && (
          <div className="mt-6">
            <div className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-faint">
              Recent workspaces
            </div>
            <div className="overflow-hidden rounded-xl border border-line">
              {recents.map((r) => (
                <button
                  key={r.path}
                  onClick={() => onPick(r.path)}
                  className="flex w-full items-center gap-2.5 border-b border-line bg-panel2 px-3.5 py-2.5 text-left last:border-b-0 transition-colors hover:bg-panel3"
                >
                  <Icon d={ICONS.folder} size={14} />
                  <span className="min-w-0">
                    <span className="block text-[12.5px] font-medium text-ink">{basename(r.path)}</span>
                    <span className="block truncate font-mono text-[10.5px] text-faint">{r.path}</span>
                  </span>
                </button>
              ))}
            </div>
          </div>
        )}

        {error && (
          <div className="mt-4 rounded-lg border border-red/30 bg-red/10 px-3 py-2 text-[12px] text-red">
            {error}
          </div>
        )}

        <p className="mt-6 text-[11.5px] leading-relaxed text-faint">
          Nothing is copied or moved — CodeVeen reads the folder in place. You can switch folders
          anytime from the status bar, the File menu, or Ctrl+K.
        </p>
      </div>
    </div>
  );
}
