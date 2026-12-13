// Find & replace bar — VS Code's find widget, CodeVeen-sized.
// Ctrl+F opens find, Ctrl+H opens with the replace row. Enter /
// Shift+Enter step through matches, Esc closes and returns focus to
// the editor. Toggles: match case (Aa), whole word (ab), regex (.*).
// The count reads "3 of 12" — the same words VS Code uses.
import { useEffect, useRef, useState } from "react";
import { ICONS, Icon } from "../../shared/icons";
import type { CodeEditorHandle, FindInfo, FindOptions } from "./CodeEditor";
import { isValidFindRegex, pasteToFindQuery } from "./findUtils";

export type FindBarState = {
  query: string;
  replacement: string;
  opts: FindOptions;
  showReplace: boolean;
  info: FindInfo;
};

export const emptyFindState: FindBarState = {
  query: "",
  replacement: "",
  opts: { caseSensitive: false, wholeWord: false, regex: false },
  showReplace: false,
  info: { count: 0, index: 0 },
};

export function FindBar({
  state,
  onChange,
  codeRef,
  onClose,
  focusNonce,
}: {
  state: FindBarState;
  onChange: (s: FindBarState) => void;
  codeRef: React.RefObject<CodeEditorHandle | null>;
  onClose: () => void;
  focusNonce: number;
}) {
  const findRef = useRef<HTMLInputElement>(null);
  const [invalidRegex, setInvalidRegex] = useState(false);

  useEffect(() => {
    findRef.current?.focus();
    findRef.current?.select();
  }, [focusNonce]);

  const applyQuery = (query: string, opts: FindOptions, replacement = state.replacement) => {
    let invalid = false;
    if (opts.regex && query) {
      // Validate with the same flags the editor compiles with. Testing
      // new RegExp(expr) accepted patterns that then failed against the
      // real flags, and the bar showed "No results" instead of saying
      // the pattern was wrong.
      invalid = !isValidFindRegex(query);
    }
    setInvalidRegex(invalid);
    if (invalid) {
      // Clear the editor query too — otherwise the last valid
      // pattern stays highlighted while the bar says "Invalid".
      codeRef.current?.setFind("", opts);
      onChange({ ...state, query, opts, replacement, info: { count: 0, index: 0 } });
      return;
    }
    const info = codeRef.current?.setFind(query, opts, replacement) ?? { count: 0, index: 0 };
    onChange({ ...state, query, opts, replacement, info });
  };

  const next = () => {
    if (!state.query) return;
    const info = codeRef.current?.findNextMatch() ?? state.info;
    onChange({ ...state, info });
  };
  const prev = () => {
    if (!state.query) return;
    const info = codeRef.current?.findPrevMatch() ?? state.info;
    onChange({ ...state, info });
  };

  const toggle = (key: keyof FindOptions) => {
    const opts = { ...state.opts, [key]: !state.opts[key] };
    applyQuery(state.query, opts);
  };

  const close = () => {
    codeRef.current?.setFind("", state.opts);
    onClose();
    codeRef.current?.focus();
  };

  const countLabel = invalidRegex
    ? "Invalid pattern"
    : !state.query
      ? ""
      : state.info.count === 0
        ? "No results"
        : state.info.index > 0
          ? `${state.info.index} of ${state.info.count}`
          : `${state.info.count} match${state.info.count === 1 ? "" : "es"}`;

  return (
    <div
      data-testid="find-bar"
      className="flex flex-none flex-col gap-1.5 border-b border-line bg-panel px-3 py-2"
      onKeyDown={(e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          close();
        }
      }}
    >
      <div className="flex items-center gap-1.5">
        <button
          onClick={() => onChange({ ...state, showReplace: !state.showReplace })}
          title={state.showReplace ? "Hide replace" : "Show replace (Ctrl+H)"}
          className="flex h-[26px] w-[20px] flex-none items-center justify-center rounded-[5px] text-faint hover:bg-panel2 hover:text-ink"
        >
          <span className={`inline-block transition-transform ${state.showReplace ? "rotate-90" : ""}`}>›</span>
        </button>
        <div
          className={`flex min-w-0 flex-1 items-center gap-1 rounded-[7px] border bg-panel2 px-2 ${
            invalidRegex ? "border-red/60" : "border-line focus-within:border-amber/40"
          }`}
        >
          <input
            ref={findRef}
            value={state.query}
            onChange={(e) => applyQuery(e.target.value, state.opts)}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                if (e.shiftKey) prev();
                else next();
              }
            }}
            onPaste={(e) => {
              // Paste a selection straight into Find (VS Code does this
              // too). Without handling it here the raw text landed in the
              // box, metacharacters and all, and regex mode reported
              // nonsense. Only intercept when the box is empty so a
              // normal mid-string paste still behaves like a text field.
              if (state.query !== "") return;
              const text = e.clipboardData.getData("text");
              if (!text) return;
              e.preventDefault();
              const next = pasteToFindQuery(text, state.opts);
              applyQuery(next.query, next.opts as FindOptions);
            }}
            placeholder="Find"
            className="min-w-0 flex-1 bg-transparent py-1.5 font-mono text-[12px] outline-none placeholder:text-faint"
          />
          <ToggleBtn on={state.opts.caseSensitive} title="Match case" onClick={() => toggle("caseSensitive")}>
            Aa
          </ToggleBtn>
          <ToggleBtn on={state.opts.wholeWord} title="Match whole word" onClick={() => toggle("wholeWord")}>
            ab
          </ToggleBtn>
          <ToggleBtn on={state.opts.regex} title="Use regular expression" onClick={() => toggle("regex")}>
            .*
          </ToggleBtn>
        </div>
        <span className={`w-[92px] flex-none text-[11px] ${invalidRegex ? "text-red" : "text-faint"}`}>{countLabel}</span>
        <button onClick={prev} title="Previous match (Shift+Enter)" className="find-nav-btn">
          <Icon d={ICONS.chevronUp} size={13} />
        </button>
        <button onClick={next} title="Next match (Enter)" className="find-nav-btn">
          <Icon d={ICONS.chevronDown} size={13} />
        </button>
        <button onClick={close} title="Close (Esc)" className="find-nav-btn">
          <Icon d={ICONS.x} size={12} />
        </button>
      </div>
      {state.showReplace && (
        <div className="flex items-center gap-1.5 pl-[26px]">
          <input
            value={state.replacement}
            onChange={(e) => onChange({ ...state, replacement: e.target.value })}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                e.preventDefault();
                const info = codeRef.current?.replaceNextMatch(state.replacement) ?? state.info;
                onChange({ ...state, info });
              }
            }}
            placeholder="Replace"
            className="min-w-0 flex-1 rounded-[7px] border border-line bg-panel2 px-2 py-1.5 font-mono text-[12px] outline-none placeholder:text-faint focus:border-amber/40"
          />
          <button
            onClick={() => {
              const info = codeRef.current?.replaceNextMatch(state.replacement) ?? state.info;
              onChange({ ...state, info });
            }}
            disabled={state.info.count === 0}
            className="flex-none rounded-[7px] border border-line bg-panel2 px-2.5 py-1.5 text-[11.5px] text-muted hover:text-ink disabled:opacity-40"
          >
            Replace
          </button>
          <button
            onClick={() => {
              const n = codeRef.current?.replaceAllMatches(state.replacement) ?? 0;
              const info = codeRef.current?.setFind(state.query, state.opts, state.replacement) ?? { count: 0, index: 0 };
              onChange({ ...state, info });
              if (n > 0) findRef.current?.focus();
            }}
            disabled={state.info.count === 0}
            className="flex-none rounded-[7px] bg-amber px-2.5 py-1.5 text-[11.5px] font-semibold text-amber-ink disabled:opacity-40"
          >
            Replace all{state.info.count > 0 ? ` (${state.info.count})` : ""}
          </button>
        </div>
      )}
      <style>{`.find-nav-btn{display:flex;height:26px;width:26px;flex:none;align-items:center;justify-content:center;border-radius:6px;color:var(--color-faint,#5c6070)} .find-nav-btn:hover{background:rgba(255,255,255,0.06);color:#f4f4f7}`}</style>
    </div>
  );
}

function ToggleBtn({
  on,
  title,
  onClick,
  children,
}: {
  on: boolean;
  title: string;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      title={title}
      aria-pressed={on}
      className={`flex h-[20px] flex-none items-center justify-center rounded-[4px] px-1 font-mono text-[10px] font-bold ${
        on ? "bg-amber/25 text-amber2 outline outline-1 outline-amber/50" : "text-faint hover:bg-panel3 hover:text-ink"
      }`}
    >
      {children}
    </button>
  );
}
