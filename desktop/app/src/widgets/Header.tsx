import { useEffect, useRef, useState } from "react";
import { WorkspaceMenuList } from "../features/workspace/WorkspaceMenu";
import logoMark from "../assets/codeveen-logo-mark.png";
import { basename } from "../shared/format";
import { ICONS, Icon } from "../shared/icons";
import type { GitStatus, WorkspaceInfo } from "../shared/types";
import { openBillingSettings, useLicense } from "../services/license";
import * as api from "../services/tauri";

// Integrated IDE title bar: native window decorations are off
// (tauri.conf.json), so this header drags the window, double-click
// toggles maximize, and layout + window controls live flush right.
export function Header({
  projectCwd,
  git,
  onOpenPalette,
  workspace,
  onPickWorkspace,
  onOpenFolder,
  onSetNotes,
  sidebarOpen,
  onToggleSidebar,
  terminalOpen,
  onToggleTerminal,
  rightPanelOpen,
  onToggleRightPanel,
}: {
  projectCwd: string;
  git: GitStatus | null;
  onOpenPalette: () => void;
  workspace: WorkspaceInfo | null;
  onPickWorkspace: (path: string) => void;
  onOpenFolder: () => void;
  onSetNotes: () => void;
  sidebarOpen?: boolean;
  onToggleSidebar?: () => void;
  terminalOpen?: boolean;
  onToggleTerminal?: () => void;
  rightPanelOpen?: boolean;
  onToggleRightPanel?: () => void;
}) {
  const [maximized, setMaximized] = useState(false);
  const [fileOpen, setFileOpen] = useState(false);
  const fileRef = useRef<HTMLDivElement>(null);
  const license = useLicense();

  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      if (fileRef.current && !fileRef.current.contains(e.target as Node))
        setFileOpen(false);
    };
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, []);

  // Keyboard shortcuts for window management (VS Code-like)
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      // F11 for fullscreen toggle
      if (e.key === "F11") {
        e.preventDefault();
        api.windowToggleMaximize();
      }
      // Alt+Space for window menu simulation (maximize on second press)
      if (e.altKey && e.code === "Space") {
        e.preventDefault();
        api.windowToggleMaximize();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  useEffect(() => {
    let alive = true;
    const sync = () =>
      api.windowIsMaximized().then((m) => {
        if (alive) setMaximized(m);
      });
    sync();
    const unlisten = api.windowOnResized(sync);
    return () => {
      alive = false;
      unlisten.then((u) => u()).catch(() => {});
    };
  }, []);

  const onTitleBarMouseDown = (e: React.MouseEvent) => {
    if (e.button !== 0) return;
    // Allow dragging from anywhere in the titlebar EXCEPT interactive elements
    const target = e.target as HTMLElement;
    if (target.closest("button, a, input, select, textarea, [data-no-drag]"))
      return;
    if (e.detail === 2) {
      // Double-click to maximize/restore
      api.windowToggleMaximize();
    } else {
      // Single click to start dragging
      api.windowStartDragging();
    }
  };

  return (
    <>
      <header
        onMouseDown={onTitleBarMouseDown}
        className="flex h-[38px] shrink-0 select-none items-center gap-2.5 border-b border-line bg-panel pl-3"
      >
        <div className="flex shrink-0 items-center gap-2 text-[13px] font-bold tracking-tight">
          <img
            src={logoMark}
            alt="CodeVeen logo"
            className="h-[22px] w-[22px] rounded-[6px] border border-line2 bg-bg object-cover"
          />
          <span>CodeVeen</span>
        </div>

        <div className="relative shrink-0" ref={fileRef} data-no-drag>
          <button
            type="button"
            onClick={() => setFileOpen((v) => !v)}
            className={`rounded-md px-2 py-1 text-[12px] transition-colors ${fileOpen ? "bg-panel3 text-ink" : "text-muted hover:bg-panel2 hover:text-ink"}`}
          >
            File
          </button>
          {fileOpen && (
            <div className="absolute left-0 top-[calc(100%+6px)] z-50">
              <WorkspaceMenuList
                workspace={workspace}
                onPick={(p) => {
                  setFileOpen(false);
                  onPickWorkspace(p);
                }}
                onOpenFolder={() => {
                  setFileOpen(false);
                  onOpenFolder();
                }}
                onSetNotes={() => {
                  setFileOpen(false);
                  onSetNotes();
                }}
              />
            </div>
          )}
        </div>

        <div
          className="hidden min-w-0 items-center gap-1.5 rounded-[6px] border border-line bg-panel2/80 px-2 py-0.5 text-[11.5px] text-muted sm:flex"
          title={projectCwd ? `${projectCwd}${git?.summary ? ` · ${git.summary}` : ""}` : "No folder open"}
        >
          <span className="flex-none text-faint">
            <Icon d={ICONS.folder} size={12} />
          </span>
          <b className="truncate font-medium text-ink">
            {projectCwd ? basename(projectCwd) : "No folder"}
          </b>
          {git?.summary && git.summary !== "no git" && (
            <span className="hidden max-w-[200px] truncate text-faint md:inline">
              · {git.summary}
            </span>
          )}
        </div>

        <div className="flex min-w-0 flex-1 justify-center px-2">
          <button
            type="button"
            onClick={onOpenPalette}
            data-no-drag
            className="flex w-full max-w-[380px] items-center gap-2 rounded-[7px] border border-line bg-panel2/90 px-2.5 py-1 text-[11.5px] text-faint transition-colors hover:border-line2 hover:bg-panel3/70 hover:text-muted"
          >
            <Icon d={ICONS.search} size={12} />
            <span className="truncate">Search files, threads, commands…</span>
            <kbd className="ml-auto flex-none rounded border border-line2 bg-panel px-1.5 py-px font-mono text-[9.5px] text-muted">
              Ctrl K
            </kbd>
          </button>
        </div>

        <div className="flex shrink-0 items-center gap-0.5 pr-1.5">
          <button
            type="button"
            onClick={openBillingSettings}
            data-no-drag
            title={
              license.isPro
                ? `${license.isTeam ? "CodeVeen Team" : "CodeVeen Pro"} active — manage license`
                : "CodeVeen Free — activate Pro license via Dodo Payments"
            }
            className={`mr-1.5 flex h-[24px] items-center gap-1 rounded-[6px] border px-2 text-[10.5px] font-semibold transition-colors ${
              license.isPro
                ? "border-amber/40 bg-amber/12 text-amber2 hover:bg-amber/20"
                : "border-line bg-panel2 text-muted hover:border-amber/40 hover:text-amber2"
            }`}
          >
            <Icon d={ICONS.crown} size={11} />
            <span>{license.isTeam ? "Team" : license.isPro ? "Pro" : "Upgrade"}</span>
          </button>
          {onToggleSidebar && (
            <button
              type="button"
              onClick={onToggleSidebar}
              data-no-drag
              title="Toggle primary sidebar (Ctrl+B)"
              aria-label="Toggle primary sidebar"
              aria-pressed={sidebarOpen}
              className={`flex h-[26px] w-[26px] items-center justify-center rounded-[6px] transition-colors ${
                sidebarOpen ? "bg-panel3 text-ink" : "text-faint hover:bg-panel2 hover:text-muted"
              }`}
            >
              <Icon d={ICONS.panelLeft} size={14} />
            </button>
          )}
          {onToggleTerminal && (
            <button
              type="button"
              onClick={onToggleTerminal}
              data-no-drag
              title="Toggle terminal panel (Ctrl+`)"
              aria-label="Toggle terminal panel"
              aria-pressed={terminalOpen}
              className={`flex h-[26px] w-[26px] items-center justify-center rounded-[6px] transition-colors ${
                terminalOpen ? "bg-amber/15 text-amber2" : "text-faint hover:bg-panel2 hover:text-muted"
              }`}
            >
              <Icon d={ICONS.panelBottom} size={14} />
            </button>
          )}
          {onToggleRightPanel && (
            <button
              type="button"
              onClick={onToggleRightPanel}
              data-no-drag
              title="Toggle side panel (Ctrl+Alt+B)"
              aria-label="Toggle side panel"
              aria-pressed={rightPanelOpen}
              className={`flex h-[26px] w-[26px] items-center justify-center rounded-[6px] transition-colors ${
                rightPanelOpen ? "bg-panel3 text-ink" : "text-faint hover:bg-panel2 hover:text-muted"
              }`}
            >
              <Icon d={ICONS.panelRight} size={14} />
            </button>
          )}
        </div>

        {api.isTauri && (
          <div className="flex h-full shrink-0 items-stretch border-l border-line">
            <button
              type="button"
              title="Minimize"
              aria-label="Minimize"
              onClick={() => api.windowMinimize()}
              className="flex w-[42px] items-center justify-center text-muted transition-colors hover:bg-white/10 hover:text-ink"
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1">
                <path d="M0 5h10" />
              </svg>
            </button>
            <button
              type="button"
              title={maximized ? "Restore" : "Maximize"}
              aria-label={maximized ? "Restore" : "Maximize"}
              onClick={() => api.windowToggleMaximize()}
              className="flex w-[42px] items-center justify-center text-muted transition-colors hover:bg-white/10 hover:text-ink"
            >
              {maximized ? (
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1">
                  <path d="M2.5 0.5h7v7" />
                  <rect x="0.5" y="2.5" width="7" height="7" fill="var(--color-panel)" />
                </svg>
              ) : (
                <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1">
                  <rect x="0.5" y="0.5" width="9" height="9" />
                </svg>
              )}
            </button>
            <button
              type="button"
              title="Close"
              aria-label="Close"
              onClick={() => api.windowClose()}
              className="flex w-[42px] items-center justify-center text-muted transition-colors hover:bg-red hover:text-white"
            >
              <svg width="10" height="10" viewBox="0 0 10 10" fill="none" stroke="currentColor" strokeWidth="1">
                <path d="M0 0l10 10M10 0L0 10" />
              </svg>
            </button>
          </div>
        )}
      </header>
      {api.isTauri && !maximized && <ResizeHandles />}
    </>
  );
}

type Dir = Parameters<typeof api.windowStartResizeDragging>[0];

// Window edge resize zones - VS Code-style with 6px hit zones for better UX.
// Corners get priority with 12x12px zones for easier diagonal resizing.
function ResizeHandles() {
  const start =
    (dir: Dir) =>
    (e: React.MouseEvent) => {
      if (e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      api.windowStartResizeDragging(dir);
    };
  const base = "fixed z-[9999] pointer-events-auto";
  
  return (
    <>
      {/* Top edge - 6px hit zone */}
      <div 
        onMouseDown={start("North")} 
        className={`${base} left-[12px] right-[12px] top-0 h-[6px] cursor-ns-resize hover:bg-amber/20 transition-colors`}
        title="Resize window"
      />
      {/* Bottom edge - 6px hit zone */}
      <div 
        onMouseDown={start("South")} 
        className={`${base} bottom-0 left-[12px] right-[12px] h-[6px] cursor-ns-resize hover:bg-amber/20 transition-colors`}
        title="Resize window"
      />
      {/* Left edge - 6px hit zone */}
      <div 
        onMouseDown={start("West")} 
        className={`${base} bottom-[12px] left-0 top-[12px] w-[6px] cursor-ew-resize hover:bg-amber/20 transition-colors`}
        title="Resize window"
      />
      {/* Right edge - 6px hit zone */}
      <div 
        onMouseDown={start("East")} 
        className={`${base} bottom-[12px] right-0 top-[12px] w-[6px] cursor-ew-resize hover:bg-amber/20 transition-colors`}
        title="Resize window"
      />
      {/* Corners - 12x12px zones for easier diagonal resizing */}
      <div 
        onMouseDown={start("NorthWest")} 
        className={`${base} left-0 top-0 h-[12px] w-[12px] cursor-nwse-resize hover:bg-amber/30 transition-colors`}
        title="Resize window"
      />
      <div 
        onMouseDown={start("NorthEast")} 
        className={`${base} right-0 top-0 h-[12px] w-[12px] cursor-nesw-resize hover:bg-amber/30 transition-colors`}
        title="Resize window"
      />
      <div 
        onMouseDown={start("SouthWest")} 
        className={`${base} bottom-0 left-0 h-[12px] w-[12px] cursor-nesw-resize hover:bg-amber/30 transition-colors`}
        title="Resize window"
      />
      <div 
        onMouseDown={start("SouthEast")} 
        className={`${base} bottom-0 right-0 h-[12px] w-[12px] cursor-nwse-resize hover:bg-amber/30 transition-colors`}
        title="Resize window"
      />
    </>
  );
}
