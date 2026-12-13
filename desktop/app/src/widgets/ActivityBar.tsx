import { useEffect, useRef, useState } from "react";
import { GraphIcon, ICONS, Icon } from "../shared/icons";
import type { View } from "../shared/types";

type NavItem = {
  icon: React.ReactNode;
  label: string;
  view: View;
  badge?: number;
};

function fmtBadge(n: number): string {
  return n > 99 ? "99+" : String(n);
}

export function ActivityBar({
  view,
  setView,
  onToggleSidebar,
  activeCount,
  gitBadge,
  onOpenSettings,
}: {
  view: View;
  setView: (v: View) => void;
  /** VS Code behaviour: clicking the active view's icon toggles its sidebar. */
  onToggleSidebar?: () => void;
  activeCount: number;
  gitBadge?: number;
  onOpenSettings: () => void;
}) {
  const [moreOpen, setMoreOpen] = useState(false);
  const moreRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!moreOpen) return;
    const onDown = (e: MouseEvent) => {
      if (moreRef.current && !moreRef.current.contains(e.target as Node)) {
        setMoreOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMoreOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    window.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      window.removeEventListener("keydown", onKey);
    };
  }, [moreOpen]);

  // 4 primary daily views — everything else lives inside the clean "More" flyout.
  const primary: NavItem[] = [
    { icon: <Icon d={ICONS.threads} size={17} />, label: "Threads & Inbox", view: "threads", badge: activeCount || undefined },
    { icon: <Icon d={ICONS.editor} size={17} />, label: "Editor", view: "editor" },
    { icon: <Icon d={ICONS.search} size={17} />, label: "Search (Ctrl+Shift+F)", view: "search" },
    { icon: <Icon d={ICONS.branch} size={17} />, label: "Source Control (Ctrl+Shift+G)", view: "git", badge: gitBadge || undefined },
  ];

  const secondary: NavItem[] = [
    { icon: <GraphIcon />, label: "Project Graph", view: "graph" },
    { icon: <Icon d={ICONS.drawing} size={17} />, label: "Whiteboard", view: "drawing" },
    { icon: <Icon d={ICONS.seeds} size={17} />, label: "Seeds", view: "seeds" },
    { icon: <Icon d={ICONS.runs} size={17} />, label: "Runs & Undo", view: "runs" },
    { icon: <Icon d={ICONS.usage} size={17} />, label: "Usage & Limits", view: "usage" },
    { icon: <Icon d={ICONS.crown} size={17} />, label: "Engines & Skills (Cloud)", view: "engines" },
    { icon: <Icon d={ICONS.plug} size={17} />, label: "Providers & MCP", view: "providers" },
    { icon: <Icon d={ICONS.models} size={17} />, label: "Models & Trust Tiers", view: "models" },
  ];

  const activeSecondary = secondary.find((it) => it.view === view);

  return (
    <nav
      aria-label="Primary"
      className="flex w-[46px] flex-none shrink-0 flex-col items-center border-r border-line bg-panel py-2"
    >
      <div className="flex flex-col items-center gap-0.5">
        {primary.map((it) => {
          const on = it.view === view;
          return (
            <button
              key={it.view}
              type="button"
              title={it.label}
              aria-label={it.label}
              aria-current={on ? "page" : undefined}
              onClick={() => {
                setMoreOpen(false);
                if (it.view === view && onToggleSidebar) onToggleSidebar();
                else setView(it.view);
              }}
              className={`relative grid h-[34px] w-[34px] place-items-center rounded-[8px] transition-colors ${
                on
                  ? "bg-amber/12 text-amber2"
                  : "text-faint hover:bg-panel2 hover:text-ink"
              }`}
            >
              {on && (
                <span
                  aria-hidden
                  className="absolute -left-[6px] top-[7px] bottom-[7px] w-[2.5px] rounded-r bg-amber"
                />
              )}
              {it.icon}
              {it.badge !== undefined && it.badge > 0 && (
                <span className="pointer-events-none absolute -right-0.5 -top-0.5 grid h-[14px] min-w-[14px] place-items-center rounded-full bg-amber px-1 text-[8.5px] font-bold leading-none text-amber-ink shadow-sm">
                  {fmtBadge(it.badge)}
                </span>
              )}
            </button>
          );
        })}
      </div>

      <div className="my-1.5 h-px w-[22px] bg-line" />

      <div ref={moreRef} className="relative">
        <button
          type="button"
          data-testid="activity-more"
          title={activeSecondary ? `More views (${activeSecondary.label})` : "More views (Graph, Whiteboard, Runs, Providers…)"}
          aria-label="More views"
          aria-expanded={moreOpen}
          onClick={() => setMoreOpen((v) => !v)}
          className={`relative grid h-[34px] w-[34px] place-items-center rounded-[8px] transition-colors ${
            activeSecondary || moreOpen
              ? "bg-amber/12 text-amber2"
              : "text-faint hover:bg-panel2 hover:text-ink"
          }`}
        >
          {activeSecondary && (
            <span
              aria-hidden
              className="absolute -left-[6px] top-[7px] bottom-[7px] w-[2.5px] rounded-r bg-amber"
            />
          )}
          <span className="font-mono text-[15px] leading-none tracking-tighter">⋯</span>
        </button>

        {moreOpen && (
          <div
            role="menu"
            className="absolute left-[44px] top-0 z-50 w-[204px] rounded-[10px] border border-line2 bg-panel p-1.5 shadow-2xl"
          >
            <div className="px-2 py-1 font-mono text-[9.5px] font-semibold uppercase tracking-[0.14em] text-faint">
              More surfaces
            </div>
            {secondary.map((it) => {
              const on = it.view === view;
              return (
                <button
                  key={it.view}
                  type="button"
                  role="menuitem"
                  onClick={() => {
                    setView(it.view);
                    setMoreOpen(false);
                  }}
                  className={`flex w-full items-center gap-2.5 rounded-[7px] px-2 py-1.5 text-left text-[12px] transition-colors ${
                    on
                      ? "bg-amber/12 font-semibold text-amber2"
                      : "text-muted hover:bg-panel2 hover:text-ink"
                  }`}
                >
                  <span className="flex-none">{it.icon}</span>
                  <span className="truncate">{it.label}</span>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="flex-1" />

      <div className="my-1.5 h-px w-[22px] bg-line" />
      <button
        type="button"
        title="Settings (Ctrl+,)"
        aria-label="Settings"
        onClick={onOpenSettings}
        className="grid h-[34px] w-[34px] place-items-center rounded-[8px] text-faint transition-colors hover:bg-panel2 hover:text-ink"
      >
        <Icon d={ICONS.settings} size={17} />
      </button>
    </nav>
  );
}
