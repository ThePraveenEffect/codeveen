// Integrated terminal — VS Code panel: docked inside the editor
// column only (App portals it into the active view's panel slot, so
// the sidebar keeps full height and the status bar stays visible).
//
// Each tab is an xterm.js terminal wired to a real PTY in the Rust
// core (portable-pty): the user's shell, cwd = workspace root,
// streamed over Tauri events as raw bytes. Tabs can be added and
// killed; a shell that exits shows its exit code and a Restart
// button. The panel is resizable by dragging its top edge and
// remembers its height; visibility is toggled with Ctrl+` (App owns
// that state and keeps this mounted so shells survive hiding).
import { useCallback, useEffect, useRef, useState } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { ICONS, Icon } from "../../shared/icons";
import { defaultTerminalHeight, maxTerminalHeight } from "../../shared/layout";
import { ResizeHandle } from "../../widgets/ResizeHandle";
import * as api from "../../services/tauri";
import { terminalTheme } from "./terminalTheme";

type TabState = {
  id: string;
  title: string;
  exited: number | null;
  error: string | null;
  restartNonce: number;
};

let tabCounter = 0;
function newTab(): TabState {
  tabCounter += 1;
  return {
    id: `term-${Date.now()}-${tabCounter}`,
    title: `Terminal ${tabCounter}`,
    exited: null,
    error: null,
    restartNonce: 0,
  };
}

function TerminalInstance({
  tab,
  cwd,
  active,
  visible,
  onExit,
  onError,
}: {
  tab: TabState;
  cwd: string;
  active: boolean;
  visible: boolean;
  onExit: (id: string, code: number) => void;
  onError: (id: string, message: string) => void;
}) {
  const hostRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const startRef = useRef<(() => Promise<void>) | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const spawnedRef = useRef(false);

  // Create the xterm once per (tab, restartNonce); spawn the PTY as
  // soon as a real cwd is known (the workspace root loads async —
  // spawning with "" was the old "cwd: No such file" failure).
  const spawnedForRef = useRef<string>("");
  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    const term = new Terminal({
      fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
      fontSize: 13,
      cursorBlink: true,
      theme: terminalTheme,
      scrollback: 5000,
      scrollOnUserInput: true,
      smoothScrollDuration: 80,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(host);
    termRef.current = term;
    fitRef.current = fit;
    spawnedRef.current = false;

    let disposed = false;
    const unlisteners: Promise<() => void>[] = [
      api.onTerminalOutput((e) => {
        if (e.id === tab.id) term.write(new Uint8Array(e.data));
      }),
      api.onTerminalExit((e) => {
        if (e.id === tab.id) onExit(tab.id, e.code);
      }),
    ];

    const dataSub = term.onData((data) => {
      api.terminalWrite(tab.id, data).catch(() => {});
    });
    const resizeSub = term.onResize(({ cols, rows }) => {
      if (spawnedRef.current) api.terminalResize(tab.id, cols, rows).catch(() => {});
    });

    const start = async () => {
      const spawnKey = `${tab.id}:${tab.restartNonce}`;
      if (spawnedForRef.current === spawnKey) return;
      spawnedForRef.current = spawnKey;
      try {
        fit.fit();
        await api.terminalSpawn(tab.id, term.cols, term.rows, cwd || null);
        spawnedRef.current = true;
        if (!disposed) term.focus();
      } catch (e) {
        spawnedForRef.current = "";
        onError(tab.id, String(e));
      }
    };
    // Spawn after first layout so cols/rows are real — but only once
    // the workspace cwd has loaded; the cwd effect below retries.
    const raf = requestAnimationFrame(() => {
      if (cwd) void start();
    });
    startRef.current = start;

    const ro = new ResizeObserver(() => {
      try {
        fit.fit();
      } catch {
        /* hidden panel: fit resumes when visible */
      }
    });
    ro.observe(host);

    // Scrollback wheel guarantee: xterm's own wheel handling runs on
    // the terminal element; if it ever leaves the event unhandled
    // (defaultPrevented stays false), scroll the buffer ourselves so
    // the wheel can never feel dead over the terminal.
    const onWheel = (e: WheelEvent) => {
      if (e.defaultPrevented) return;
      const unit = e.deltaMode === 1 ? 17 : e.deltaMode === 2 ? host.clientHeight : 1;
      const px = e.deltaY * unit;
      const lines = Math.max(-12, Math.min(12, Math.round(px / 17) || Math.sign(px)));
      if (lines !== 0) {
        term.scrollLines(lines);
        e.preventDefault();
      }
    };
    host.addEventListener("wheel", onWheel, { passive: false });

    return () => {
      disposed = true;
      cancelAnimationFrame(raf);
      host.removeEventListener("wheel", onWheel);
      ro.disconnect();
      dataSub.dispose();
      resizeSub.dispose();
      unlisteners.forEach((u) => u.then((f) => f()).catch(() => {}));
      api.terminalKill(tab.id).catch(() => {});
      term.dispose();
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.id, tab.restartNonce]);

  // Workspace cwd loads async (and changes on workspace switch):
  // spawn once it is known. A running shell keeps its cwd; new tabs
  // pick up the new workspace root.
  useEffect(() => {
    if (cwd && !spawnedRef.current) {
      const t = setTimeout(() => void startRef.current?.(), 30);
      return () => clearTimeout(t);
    }
  }, [cwd]);

  // Focus + refit when this tab becomes the visible one, and whenever
  // the panel itself is shown again (Ctrl+`, view switch, maximize):
  // xterm must re-measure after any layout change.
  useEffect(() => {
    if (!active || !visible) return;
    const t = setTimeout(() => {
      try {
        fitRef.current?.fit();
      } catch {
        /* ignore */
      }
      termRef.current?.focus();
    }, 30);
    return () => clearTimeout(t);
  }, [active, visible]);

  return (
    <div
      ref={hostRef}
      className="min-h-0 flex-1 overflow-hidden px-2 py-1"
      style={{ display: active ? "block" : "none" }}
    />
  );
}

export function TerminalPanel({
  cwd,
  height,
  onResizeHeight,
  onRestoreHeight,
  onClose,
  maximized,
  onToggleMaximize,
  visible,
}: {
  cwd: string;
  height: number;
  onResizeHeight: (h: number) => void;
  /** Dragging the sash while maximized restores to the dragged height. */
  onRestoreHeight: (h: number) => void;
  onClose: () => void;
  maximized: boolean;
  onToggleMaximize: () => void;
  visible: boolean;
}) {
  const [tabs, setTabs] = useState<TabState[]>(() => [newTab()]);
  const [activeId, setActiveId] = useState<string>(() => tabs[0]?.id ?? "");
  const rootRef = useRef<HTMLDivElement>(null);
  const [renderedH, setRenderedH] = useState(height);
  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setRenderedH(el.clientHeight));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const activeTab = tabs.find((t) => t.id === activeId) ?? tabs[0];

  const addTab = useCallback(() => {
    const t = newTab();
    setTabs((prev) => [...prev, t]);
    setActiveId(t.id);
  }, []);

  const killTab = useCallback(
    (id: string) => {
      api.terminalKill(id).catch(() => {});
      setTabs((prev) => {
        const next = prev.filter((t) => t.id !== id);
        if (next.length === 0) {
          const fresh = newTab();
          setActiveId(fresh.id);
          return [fresh];
        }
        if (id === activeId) setActiveId(next[next.length - 1].id);
        return next;
      });
    },
    [activeId],
  );

  const markExit = useCallback((id: string, code: number) => {
    setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, exited: code } : t)));
  }, []);

  const markError = useCallback((id: string, message: string) => {
    setTabs((prev) => prev.map((t) => (t.id === id ? { ...t, error: message } : t)));
  }, []);

  const restart = useCallback((id: string) => {
    setTabs((prev) =>
      prev.map((t) =>
        t.id === id ? { ...t, exited: null, error: null, restartNonce: t.restartNonce + 1 } : t,
      ),
    );
  }, []);

  // If a tab failed before the workspace cwd was known, retry it
  // automatically once a real cwd arrives (or after a switch).
  useEffect(() => {
    if (!cwd) return;
    setTabs((prev) =>
      prev.some((x) => x.error)
        ? prev.map((x) =>
            x.error ? { ...x, error: null, exited: null, restartNonce: x.restartNonce + 1 } : x,
          )
        : prev,
    );
  }, [cwd]);

  // "Run in terminal" hook: other features (and the autotest) can ask
  // the active terminal to run a command via a window event.
  useEffect(() => {
    const onRun = (e: Event) => {
      const cmd = (e as CustomEvent<string>).detail;
      if (!cmd || !activeTab) return;
      api.terminalWrite(activeTab.id, cmd.endsWith("\n") ? cmd : cmd + "\n").catch(() => {});
    };
    window.addEventListener("codeveen-terminal-run", onRun);
    const onNew = () => addTab();
    window.addEventListener("codeveen-terminal-new", onNew);
    return () => {
      window.removeEventListener("codeveen-terminal-run", onRun);
      window.removeEventListener("codeveen-terminal-new", onNew);
    };
  }, [activeTab, addTab]);

  // Clamp against the editor column the panel actually lives in
  // ([data-panel-area]), always leaving a usable editor strip above
  // it — VS Code never lets the panel swallow the whole column.
  const panelMax = () => {
    const area = rootRef.current?.closest("[data-panel-area]") as HTMLElement | null;
    return area ? Math.max(160, area.clientHeight - 140) : maxTerminalHeight();
  };

  return (
    <div
      ref={rootRef}
      data-testid="terminal-panel"
      className={`flex flex-col border-t border-line bg-bg ${
        maximized ? "min-h-0 flex-1" : "flex-none"
      }`}
      style={maximized ? undefined : { height }}
    >
      <ResizeHandle
        axis="y"
        direction={-1}
        size={maximized ? renderedH : height}
        min={96}
        max={panelMax}
        onResize={(h) => (maximized ? onRestoreHeight(h) : onResizeHeight(h))}
        onReset={() => (maximized ? onRestoreHeight(defaultTerminalHeight()) : onResizeHeight(defaultTerminalHeight()))}
        label="Resize terminal panel"
        testId="terminal-handle"
      />
      <div className="flex h-[32px] min-w-0 flex-none items-center gap-1 px-2">
        <span className="flex-none px-1 text-[11px] font-bold tracking-[0.12em] text-muted">TERMINAL</span>
        <div
          className="flex min-w-0 flex-1 items-center gap-1 overflow-x-auto"
          onWheel={(e) => {
            if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) e.currentTarget.scrollLeft += e.deltaY;
          }}
        >
          {tabs.map((t) => (
            <div
              key={t.id}
              onClick={() => setActiveId(t.id)}
              className={`flex flex-none cursor-pointer items-center gap-1.5 rounded-[6px] px-2 py-1 text-[11.5px] ${
                t.id === activeTab?.id ? "bg-panel3 text-ink" : "text-muted hover:bg-panel2"
              }`}
              title={t.exited !== null ? `Exited with code ${t.exited}` : cwd}
            >
              <span
                className={`h-[6px] w-[6px] flex-none rounded-full ${t.exited !== null ? "bg-red" : "bg-green"}`}
              />
              <span className="max-w-[140px] truncate font-mono">{t.title}</span>
              {t.exited !== null && <span className="text-faint">exit {t.exited}</span>}
              <button
                className="flex h-[15px] w-[15px] items-center justify-center rounded-[4px] text-faint hover:bg-panel2 hover:text-ink"
                title="Kill terminal"
                onClick={(e) => {
                  e.stopPropagation();
                  killTab(t.id);
                }}
              >
                <Icon d={ICONS.x} size={9} />
              </button>
            </div>
          ))}
        </div>
        <button
          onClick={addTab}
          title="New terminal"
          className="flex h-[22px] w-[22px] flex-none items-center justify-center rounded-[6px] text-[14px] text-faint hover:bg-panel2 hover:text-ink"
        >
          +
        </button>
        <span className="ml-auto flex min-w-0 flex-none items-center gap-1">
          <span
            className="mr-1 hidden max-w-[200px] truncate font-mono text-[11px] text-faint lg:block xl:max-w-[340px]"
            title={cwd}
          >
            {cwd}
          </span>
          {maximized && (
            <button
              onClick={onToggleMaximize}
              title="Restore panel size (or drag the top edge down)"
              className="flex flex-none items-center gap-1 rounded-[6px] border border-amber/40 bg-amber/10 px-2 py-1 text-[11px] font-semibold text-amber2 hover:bg-amber/20"
            >
              <Icon d={ICONS.chevronDown} size={12} />
              Restore panel
            </button>
          )}
          <button
            onClick={onToggleMaximize}
            title={maximized ? "Restore panel size" : "Maximize panel"}
            className="flex h-[22px] w-[22px] flex-none items-center justify-center rounded-[6px] text-faint hover:bg-panel2 hover:text-ink"
          >
            <Icon d={maximized ? ICONS.chevronDown : ICONS.chevronUp} size={12} />
          </button>
          <button
            onClick={onClose}
            title="Hide terminal (Ctrl+`)"
            className="flex h-[22px] w-[22px] flex-none items-center justify-center rounded-[6px] text-faint hover:bg-panel2 hover:text-ink"
          >
            <Icon d={ICONS.x} size={11} />
          </button>
        </span>
      </div>

      {!cwd ? (
        <div className="grid flex-1 place-items-center px-6 text-center text-[12.5px] text-faint">
          Waiting for workspace…
        </div>
      ) : activeTab?.error ? (
        <div className="grid flex-1 place-items-center px-6 text-center text-[12.5px] text-faint">
          <div>
            <div className="mb-1 text-red">Terminal could not start</div>
            <div className="font-mono text-[11.5px]">{activeTab.error}</div>
            <button
              onClick={() => restart(activeTab.id)}
              className="mt-3 rounded-[7px] bg-amber px-3 py-1.5 text-[12px] font-semibold text-amber-ink"
            >
              Retry
            </button>
          </div>
        </div>
      ) : (
        tabs.map((t) => (
          <TerminalInstance
            key={`${t.id}-${t.restartNonce}`}
            tab={t}
            cwd={cwd}
            active={t.id === activeTab?.id}
            visible={visible}
            onExit={markExit}
            onError={markError}
          />
        ))
      )}

      {activeTab && activeTab.exited !== null && !activeTab.error && (
        <div className="flex flex-none items-center gap-2 border-t border-line bg-panel px-3 py-1.5 text-[11.5px] text-muted">
          <span>
            Shell exited with code <span className="font-mono text-ink">{activeTab.exited}</span>
          </span>
          <button
            onClick={() => restart(activeTab.id)}
            className="rounded-[6px] border border-line bg-panel2 px-2 py-0.5 text-[11px] hover:text-ink"
          >
            Restart shell
          </button>
        </div>
      )}
    </div>
  );
}
