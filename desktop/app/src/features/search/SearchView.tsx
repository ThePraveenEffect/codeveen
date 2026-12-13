// Search view (Ctrl+Shift+F) — grep the whole workspace, VS Code
// style: query + case/word/regex toggles, grouped results with the
// match highlighted, a preview pane, and replace-in-files with a
// dry-run preview you approve file by file before anything writes.
import { useEffect, useMemo, useRef, useState } from "react";
import * as api from "../../services/tauri";
import { useDirtyPaths } from "../../services/dirtyFiles";
import { ICONS, Icon } from "../../shared/icons";
import { usePersistedSize } from "../../shared/layout";
import type { SearchHit } from "../../shared/types";
import { ResizeHandle } from "../../widgets/ResizeHandle";
import { searchStore, useSearchState } from "./searchStore";

function highlightSegments(text: string, query: string, regex: boolean, caseSensitive: boolean): { text: string; hit: boolean }[] {
  if (!query) return [{ text, hit: false }];
  try {
    const re = new RegExp(regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), caseSensitive ? "g" : "gi");
    const out: { text: string; hit: boolean }[] = [];
    let last = 0;
    for (const m of text.matchAll(re)) {
      if (m.index === undefined || m[0].length === 0) continue;
      if (m.index > last) out.push({ text: text.slice(last, m.index), hit: false });
      out.push({ text: m[0], hit: true });
      last = m.index + m[0].length;
    }
    if (last < text.length) out.push({ text: text.slice(last), hit: false });
    return out.length > 0 ? out : [{ text, hit: false }];
  } catch {
    return [{ text, hit: false }];
  }
}

function Highlighted({ text, query, regex, caseSensitive }: { text: string; query: string; regex: boolean; caseSensitive: boolean }) {
  const segs = useMemo(() => highlightSegments(text, query, regex, caseSensitive), [text, query, regex, caseSensitive]);
  return (
    <>
      {segs.map((s, i) =>
        s.hit ? (
          <mark key={i} className="rounded-[2px] bg-amber/40 px-px text-ink">
            {s.text}
          </mark>
        ) : (
          <span key={i}>{s.text}</span>
        ),
      )}
    </>
  );
}

export function SearchView({ onOpenInEditor }: { onOpenInEditor: () => void }) {
  const s = useSearchState();
  const dirty = useDirtyPaths();
  const [panelW, setPanelW] = usePersistedSize("search-panel", { min: 300, max: 720, fallback: 440 });
  const [showFilters, setShowFilters] = useState(false);
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [expandedPreview, setExpandedPreview] = useState<Set<string>>(new Set());
  const [excerpt, setExcerpt] = useState<{ path: string; lines: string[]; start: number } | null>(null);
  const queryRef = useRef<HTMLInputElement>(null);
  const resultsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    queryRef.current?.focus();
    queryRef.current?.select();
  }, []);

  // Debounced live search.
  useEffect(() => {
    const t = setTimeout(() => void searchStore.run(), 300);
    return () => clearTimeout(t);
  }, [s.query, s.caseSensitive, s.wholeWord, s.regex, s.include, s.exclude]);

  const hits = s.result?.hits ?? [];
  const currentHit = s.current >= 0 ? hits[s.current] : undefined;

  // Preview excerpt for the selected hit.
  useEffect(() => {
    if (!currentHit) {
      setExcerpt(null);
      return;
    }
    let dead = false;
    api
      .readTextFile(currentHit.path)
      .then((content) => {
        if (dead) return;
        const all = content.split("\n");
        const start = Math.max(0, currentHit.line - 13);
        setExcerpt({ path: currentHit.path, lines: all.slice(start, currentHit.line + 12), start: start + 1 });
      })
      .catch(() => {
        if (!dead) setExcerpt(null);
      });
    return () => {
      dead = true;
    };
  }, [currentHit?.path, currentHit?.line]); // eslint-disable-line react-hooks/exhaustive-deps

  // Scroll the current hit into view when F4 navigation moves it.
  useEffect(() => {
    const el = resultsRef.current?.querySelector(`[data-hit-index="${s.current}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [s.current]);

  // Files with unsaved changes start excluded from replace.
  useEffect(() => {
    if (!s.preview) return;
    for (const f of s.preview.files) {
      if (dirty.has(f.path) && !s.excluded.has(f.path)) searchStore.toggleExcluded(f.path);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [s.preview]);

  const groups = useMemo(() => {
    const map = new Map<string, { rel: string; name: string; path: string; hits: { hit: SearchHit; index: number }[] }>();
    hits.forEach((hit, index) => {
      const g = map.get(hit.path) ?? { rel: hit.rel, name: hit.name, path: hit.path, hits: [] };
      g.hits.push({ hit, index });
      map.set(hit.path, g);
    });
    return [...map.values()];
  }, [hits]);

  const openHit = (hit: SearchHit, index: number) => {
    searchStore.openHit(hit, index);
    onOpenInEditor();
  };

  const onResultsKey = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown") {
      e.preventDefault();
      searchStore.setCurrent(Math.min(s.current + 1, hits.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      searchStore.setCurrent(Math.max(s.current - 1, 0));
    } else if (e.key === "Enter" && currentHit) {
      e.preventDefault();
      openHit(currentHit, s.current);
    }
  };

  const previewFiles = s.preview?.files ?? [];
  const selectedPreview = previewFiles.filter((f) => !s.excluded.has(f.path));
  const selectedMatches = selectedPreview.reduce((n, f) => n + f.matches, 0);

  return (
    <div className="flex min-h-0 min-w-0 flex-1">
      <aside style={{ width: panelW }} className="flex flex-none shrink-0 flex-col border-r border-line bg-panel">
        <div className="px-3 pb-2 pt-3">
          <div className="mb-2 flex items-center">
            <h2 className="text-[11px] font-bold tracking-[0.14em] text-muted">SEARCH</h2>
            <span className="ml-auto text-[10.5px] text-faint">Ctrl+Shift+F</span>
          </div>
          <div className="flex items-start gap-1.5">
            <button
              onClick={() => searchStore.setShowReplace(!s.showReplace)}
              title={s.showReplace ? "Hide replace" : "Show replace"}
              className="mt-1 flex h-[26px] w-[20px] flex-none items-center justify-center rounded-[5px] text-faint hover:bg-panel2 hover:text-ink"
            >
              <span className={`inline-block transition-transform ${s.showReplace ? "rotate-90" : ""}`}>›</span>
            </button>
            <div className="min-w-0 flex-1">
              <div className="flex items-center gap-1 rounded-[7px] border border-line bg-panel2 px-2 focus-within:border-amber/40">
                <input
                  ref={queryRef}
                  value={s.query}
                  onChange={(e) => searchStore.setQuery(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void searchStore.run();
                  }}
                  placeholder="Search in files"
                  data-testid="search-query"
                  className="min-w-0 flex-1 bg-transparent py-2 font-mono text-[12.5px] outline-none placeholder:text-faint"
                />
                <ToggleBtn on={s.caseSensitive} title="Match case" onClick={() => searchStore.setCase(!s.caseSensitive)}>
                  Aa
                </ToggleBtn>
                <ToggleBtn on={s.wholeWord} title="Match whole word" onClick={() => searchStore.setWord(!s.wholeWord)}>
                  ab
                </ToggleBtn>
                <ToggleBtn on={s.regex} title="Use regular expression" onClick={() => searchStore.setRegex(!s.regex)}>
                  .*
                </ToggleBtn>
              </div>
              {s.showReplace && (
                <div className="mt-1.5 flex items-center gap-1.5">
                  <input
                    value={s.replacement}
                    onChange={(e) => searchStore.setReplacement(e.target.value)}
                    placeholder="Replace with (empty deletes matches)"
                    data-testid="search-replacement"
                    className="min-w-0 flex-1 rounded-[7px] border border-line bg-panel2 px-2 py-2 font-mono text-[12.5px] outline-none placeholder:text-faint focus:border-amber/40"
                  />
                  <button
                    onClick={() => void searchStore.runPreview()}
                    disabled={!s.query.trim() || s.previewRunning}
                    className="flex-none rounded-[7px] bg-amber px-2.5 py-2 text-[11.5px] font-semibold text-amber-ink disabled:opacity-40"
                  >
                    {s.previewRunning ? "Previewing…" : "Preview replace"}
                  </button>
                </div>
              )}
              <button onClick={() => setShowFilters(!showFilters)} className="mt-1.5 text-[11px] text-faint hover:text-amber2">
                {showFilters ? "Hide file filters" : "Files to include / exclude…"}
              </button>
              {showFilters && (
                <div className="mt-1 flex flex-col gap-1.5">
                  <input
                    value={s.include}
                    onChange={(e) => searchStore.setInclude(e.target.value)}
                    placeholder="files to include — e.g. *.ts, src/**"
                    className="rounded-[7px] border border-line bg-panel2 px-2 py-1.5 font-mono text-[11.5px] outline-none placeholder:text-faint focus:border-amber/40"
                  />
                  <input
                    value={s.exclude}
                    onChange={(e) => searchStore.setExclude(e.target.value)}
                    placeholder="files to exclude — e.g. **/*.test.ts"
                    className="rounded-[7px] border border-line bg-panel2 px-2 py-1.5 font-mono text-[11.5px] outline-none placeholder:text-faint focus:border-amber/40"
                  />
                </div>
              )}
            </div>
          </div>
          <div className="mt-2 min-h-[16px] text-[11px] text-faint" data-testid="search-status">
            {s.running
              ? "Searching…"
              : s.error
                ? ""
                : s.result
                  ? `${s.result.total_matches} result${s.result.total_matches === 1 ? "" : "s"} in ${s.result.files_matched} file${s.result.files_matched === 1 ? "" : "s"} · scanned ${s.result.files_scanned} files in ${s.result.elapsed_ms}ms${s.result.truncated ? " · showing first matches only — narrow the search" : ""}`
                  : "Type to search every file in the workspace."}
          </div>
          {s.error && (
            <div className="mt-1 rounded-[7px] border border-red/30 bg-red/10 px-2.5 py-1.5 text-[11.5px] text-red">{s.error}</div>
          )}
        </div>

        {s.preview ? (
          <div className="flex min-h-0 flex-1 flex-col" data-testid="replace-preview">
            <div className="border-y border-amber/30 bg-amber/10 px-3 py-2 text-[12px]">
              <div className="font-semibold text-ink">Replace preview — nothing has changed yet</div>
              <div className="text-faint">
                {s.preview.total_matches} matches in {previewFiles.length} files. Untick any file to leave it alone,
                then apply.
              </div>
            </div>
            <div data-scroll className="min-h-0 flex-1 overflow-y-auto px-1.5 py-1.5">
              {previewFiles.map((f) => {
                const excluded = s.excluded.has(f.path);
                const isDirty = dirty.has(f.path);
                const expanded = expandedPreview.has(f.path);
                return (
                  <div key={f.path} className={`mb-1 rounded-[7px] border border-line ${excluded ? "opacity-50" : ""}`}>
                    <div className="flex items-center gap-2 px-2 py-1.5">
                      <input
                        type="checkbox"
                        checked={!excluded}
                        onChange={() => searchStore.toggleExcluded(f.path)}
                        className="accent-amber-500"
                      />
                      <button
                        className="min-w-0 flex-1 text-left"
                        onClick={() =>
                          setExpandedPreview((prev) => {
                            const next = new Set(prev);
                            if (next.has(f.path)) next.delete(f.path);
                            else next.add(f.path);
                            return next;
                          })
                        }
                      >
                        <span className="block truncate font-mono text-[11.5px] text-ink">{f.rel}</span>
                        <span className="text-[10.5px] text-faint">
                          {f.matches} match{f.matches === 1 ? "" : "es"}
                          {isDirty ? " · unsaved changes in editor — excluded" : ""}
                        </span>
                      </button>
                      <span className={`text-faint transition-transform ${expanded ? "rotate-90" : ""}`}>›</span>
                    </div>
                    {expanded && (
                      <div className="border-t border-line px-2 py-1.5 font-mono text-[11px] leading-relaxed">
                        {f.samples.map((sample) => (
                          <div key={sample.line} className="mb-1.5">
                            <div className="text-faint">line {sample.line}</div>
                            <div className="rounded-[4px] bg-red/10 px-1.5 py-0.5 text-red line-through decoration-red/40">
                              {sample.before}
                            </div>
                            <div className="rounded-[4px] bg-green/10 px-1.5 py-0.5 text-green">{sample.after}</div>
                          </div>
                        ))}
                        {f.matches > f.samples.length && (
                          <div className="text-faint">…and {f.matches - f.samples.length} more in this file</div>
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
              {previewFiles.length === 0 && (
                <div className="px-2 py-4 text-[12px] text-faint">Nothing to replace — no matches for this search.</div>
              )}
            </div>
            <div className="flex flex-none items-center gap-2 border-t border-line px-3 py-2.5">
              <button
                onClick={() =>
                  void searchStore.applyReplace((paths) => {
                    window.dispatchEvent(new CustomEvent("codeveen-files-changed", { detail: { paths } }));
                  })
                }
                disabled={selectedPreview.length === 0 || s.applying}
                data-testid="replace-apply"
                className="rounded-[7px] bg-amber px-3 py-1.5 text-[12px] font-semibold text-amber-ink disabled:opacity-40"
              >
                {s.applying ? "Replacing…" : `Replace ${selectedMatches} in ${selectedPreview.length} file${selectedPreview.length === 1 ? "" : "s"}`}
              </button>
              <button
                onClick={() => searchStore.clearPreview()}
                className="rounded-[7px] border border-line bg-panel2 px-3 py-1.5 text-[12px] text-muted hover:text-ink"
              >
                Cancel
              </button>
              <span className="ml-auto text-[10.5px] text-faint">Writes are atomic; files changed since preview are skipped.</span>
            </div>
          </div>
        ) : (
          <div
            ref={resultsRef}
            tabIndex={0}
            data-scroll
            data-testid="search-results"
            onKeyDown={onResultsKey}
            className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-3 outline-none"
          >
            {groups.map((g) => {
              const isCollapsed = collapsed.has(g.path);
              return (
                <div key={g.path} className="mb-1">
                  <button
                    className="flex w-full items-center gap-1.5 rounded-[6px] px-2 py-1.5 text-left hover:bg-panel2"
                    onClick={() =>
                      setCollapsed((prev) => {
                        const next = new Set(prev);
                        if (next.has(g.path)) next.delete(g.path);
                        else next.add(g.path);
                        return next;
                      })
                    }
                  >
                    <span className={`text-faint transition-transform ${isCollapsed ? "" : "rotate-90"}`}>›</span>
                    <span className="min-w-0 flex-1 truncate font-mono text-[11.5px] font-semibold text-ink">{g.rel}</span>
                    <span className="flex-none rounded-full bg-panel3 px-1.5 text-[10px] text-muted">{g.hits.length}</span>
                  </button>
                  {!isCollapsed &&
                    g.hits.map(({ hit, index }) => (
                      <div
                        key={index}
                        data-hit-index={index}
                        onClick={() => searchStore.setCurrent(index)}
                        onDoubleClick={() => openHit(hit, index)}
                        className={`cursor-pointer rounded-[6px] py-1 pl-7 pr-2 ${index === s.current ? "bg-amber/15 outline outline-1 outline-amber/40" : "hover:bg-panel2"}`}
                        title="Double-click or Enter to open in editor"
                      >
                        <div className="truncate font-mono text-[11.5px] text-muted">
                          <Highlighted text={hit.text} query={s.query} regex={s.regex} caseSensitive={s.caseSensitive} />
                        </div>
                        <div className="text-[10px] text-faint">
                          line {hit.line}, col {hit.col}
                        </div>
                      </div>
                    ))}
                </div>
              );
            })}
            {s.result && hits.length === 0 && !s.running && (
              <div className="px-3 py-6 text-center text-[12.5px] leading-relaxed text-faint">
                No results for <span className="font-mono text-muted">“{s.query}”</span>.
                <br />
                Try fewer filters, or check the spelling.
              </div>
            )}
            {!s.result && !s.running && (
              <div className="px-3 py-6 text-[12.5px] leading-relaxed text-faint">
                Search looks inside every text file in the workspace and notes. Use the toggles for case, whole
                word, or regex. Open the replace row to rename something everywhere — you approve a preview first.
                <div className="mt-3 flex flex-wrap gap-1.5 text-[11px] text-muted">
                  <span className="keycap">↑↓</span>
                  <span>move</span>
                  <span className="keycap">Enter</span>
                  <span>open</span>
                  <span className="keycap">F4</span>
                  <span>next result</span>
                </div>
              </div>
            )}
          </div>
        )}
      </aside>
      <ResizeHandle
        axis="x"
        direction={1}
        size={panelW}
        min={300}
        max={720}
        onResize={setPanelW}
        onReset={() => setPanelW(440)}
        label="Resize search panel"
        testId="search-handle"
      />

      <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-[#0a0a0d]">
        {currentHit && excerpt ? (
          <>
            <div className="flex h-[40px] flex-none items-center gap-2 border-b border-line bg-panel px-3">
              <span className="min-w-0 flex-1 truncate font-mono text-[12px] text-ink">
                {currentHit.rel} <span className="text-faint">· line {currentHit.line}</span>
              </span>
              <span className="flex-none text-[11px] text-faint">
                {s.current + 1} of {hits.length}
              </span>
              <button
                onClick={() => openHit(currentHit, s.current)}
                className="flex-none rounded-[7px] bg-amber px-2.5 py-1.5 text-[11.5px] font-semibold text-amber-ink"
              >
                Open in editor
              </button>
            </div>
            <div data-scroll className="min-h-0 flex-1 overflow-auto py-3 font-mono text-[12px] leading-[1.6]">
              {excerpt.lines.map((line, i) => {
                const lineNo = excerpt.start + i;
                const isHit = lineNo === currentHit.line;
                return (
                  <div key={lineNo} className={`flex px-3 ${isHit ? "bg-amber/10" : ""}`}>
                    <span className={`w-[44px] flex-none select-none pr-3 text-right ${isHit ? "font-semibold text-amber2" : "text-faint"}`}>
                      {lineNo}
                    </span>
                    <span className="whitespace-pre text-[#d4d4d4]">
                      {isHit ? (
                        <Highlighted text={line} query={s.query} regex={s.regex} caseSensitive={s.caseSensitive} />
                      ) : (
                        line || " "
                      )}
                    </span>
                  </div>
                );
              })}
            </div>
          </>
        ) : (
          <div className="grid flex-1 place-items-center px-8">
            <div className="max-w-[420px] text-center">
              <div className="mb-3 flex justify-center text-faint">
                <Icon d={ICONS.search} size={28} />
              </div>
              <div className="mb-2 text-[15px] font-semibold text-ink">Find anything, fast</div>
              <p className="text-[12.5px] leading-relaxed text-faint">
                Pick a result on the left to preview it here. Double-click (or Enter) opens it in the editor at the
                exact line. F4 steps through results without leaving the keyboard.
              </p>
            </div>
          </div>
        )}
      </section>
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
