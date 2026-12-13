// Error boundary — one broken panel must not take the app down.
//
// Before this, a single render throw (a malformed IPC payload, a lazy chunk
// that fails to load, a null the type system promised) unmounted the whole
// tree and left a blank window with no message and no way back. React only
// supports boundaries as class components, so this is the one class in src/.
//
// It is placed per view and keyed by view, so switching views resets it:
// a graph crash does not poison the editor, and the shell, activity bar and
// settings stay alive.
import React from "react";

type Props = {
  /** Shown in the fallback: "Editor", "Graph", … */
  label: string;
  children: React.ReactNode;
};

type State = {
  error: Error | null;
  /** Bumped by "Try again" to force a remount of the subtree. */
  attempt: number;
};

export class ErrorBoundary extends React.Component<Props, State> {
  state: State = { error: null, attempt: 0 };

  static getDerivedStateFromError(error: Error): Partial<State> {
    return { error };
  }

  componentDidCatch(error: Error, info: React.ErrorInfo) {
    // Console is the only sink that exists without a network permission. The
    // run log and the toast system are both outside the boundary on purpose:
    // a boundary that needs the crashed tree to report would be useless.
    console.error(`[${this.props.label}] render failed`, error, info.componentStack);
  }

  reset = () => this.setState((s) => ({ error: null, attempt: s.attempt + 1 }));

  render() {
    if (!this.state.error) {
      // key on attempt so "Try again" actually remounts instead of re-rendering
      // the same broken children from cached state.
      return <React.Fragment key={this.state.attempt}>{this.props.children}</React.Fragment>;
    }
    const detail = this.state.error.stack || this.state.error.message;
    return (
      <div className="grid min-h-0 min-w-0 flex-1 place-items-center p-6">
        <div className="w-full max-w-[560px] rounded-[11px] border border-line bg-panel p-5">
          <div className="text-[13px] font-semibold text-ink">
            {this.props.label} hit a rendering error
          </div>
          <p className="mt-1 text-[12px] leading-relaxed text-muted">
            The rest of the app is still running. Your unsaved work in other views is
            untouched. Try again, or copy the details into a bug report.
          </p>
          <pre className="mt-3 max-h-[180px] overflow-auto rounded-[8px] border border-line bg-panel2 p-2.5 font-mono text-[11px] leading-relaxed text-red">
            {detail}
          </pre>
          <div className="mt-3 flex flex-wrap items-center gap-2">
            <button
              onClick={this.reset}
              className="rounded-[7px] bg-amber px-3 py-1.5 text-[12px] font-semibold text-amber-ink"
            >
              Try again
            </button>
            <button
              onClick={() => {
                void navigator.clipboard?.writeText(detail);
              }}
              className="rounded-[7px] border border-line bg-panel2 px-3 py-1.5 text-[12px] text-muted hover:text-ink"
            >
              Copy details
            </button>
            <span className="ml-auto text-[10.5px] text-faint">
              {this.state.error.name || "Error"}
            </span>
          </div>
        </div>
      </div>
    );
  }
}
