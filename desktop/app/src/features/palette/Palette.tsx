// Command palette — Ctrl+K / Ctrl+P quick open, Ctrl+Shift+P for
// commands only (or type ">" first, VS Code style). Results are
// grouped (Recent, Files, Threads, Notes, Commands), matched
// characters light up amber, and items you open often float up
// (frecency, stored locally). ↑↓ + Enter, Esc closes.
import { useEffect, useMemo, useRef, useState } from "react";
import { fuzzyScore } from "../../shared/format";
import { ICONS, Icon } from "../../shared/icons";
import type { PaletteItem } from "../../shared/types";

const KIND_ICON: Record<PaletteItem["kind"], string> = {
  file: ICONS.file,
  thread: ICONS.threads,
  note: ICONS.seeds,
  drawing: ICONS.drawing,
  seed: ICONS.seeds,
  action: ICONS.star,
};

const FRECENCY_KEY = "codeveen-palette-frecency";
type Frecency = Record<string, { count: number; last: number }>;

function loadFrecency(): Frecency {
  try {
    return JSON.parse(localStorage.getItem(FRECENCY_KEY) || "{}");
  } catch {
    return {};
  }
}

function itemKey(it: PaletteItem): string {
  return `${it.kind}:${it.path ?? it.id ?? it.label}`;
}

function frecencyBoost(f: Frecency, it: PaletteItem): number {
  const entry = f[itemKey(it)];
  if (!entry) return 0;
  const ageHours = (Date.now() - entry.last) / 3_600_000;
  return entry.count * 3 + Math.max(0, 12 - ageHours);
}

/** Indices of `label` matched by subsequence `q` (for highlighting). */
function matchIndices(label: string, q: string): Set<number> {
  const out = new Set<number>();
  if (!q) return out;
  const lower = label.toLowerCase();
  const needle = q.toLowerCase();
  let li = 0;
  for (let ni = 0; ni < needle.length; ni++) {
    const found = lower.indexOf(needle[ni], li);
    if (found === -1) return new Set();
    out.add(found);
    li = found + 1;
  }
  return out;
}

type Group = { title: string; items: PaletteItem[] };

export function Palette({
  open,
  close,
  items,
  onSelect,
  commandsOnly = false,
}: {
  open: boolean;
  close: () => void;
  items: PaletteItem[];
  onSelect: (it: PaletteItem) => void;
  commandsOnly?: boolean;
}) {
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const commandsMode = commandsOnly || q.trimStart().startsWith(">");
  const effectiveQ = q.trimStart().startsWith(">") ? q.trimStart().slice(1).trim() : q;

  const groups = useMemo<Group[]>(() => {
    const frecency = loadFrecency();
    const scored = items
      .filter((it) => !commandsMode || it.kind === "action")
      .map((it) => ({ it, score: fuzzyScore(effectiveQ, `${it.label} ${it.hint}`) + frecencyBoost(frecency, it) }))
      .filter((x) => x.score >= 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.it);
    const pick = (pred: (it: PaletteItem) => boolean, cap: number) => scored.filter(pred).slice(0, cap);
    const out: Group[] = [];
    if (!effectiveQ && !commandsMode) {
      const recent = [...items]
        .filter((it) => frecency[itemKey(it)])
        .sort((a, b) => frecencyBoost(frecency, b) - frecencyBoost(frecency, a))
        .slice(0, 6);
      if (recent.length > 0) out.push({ title: "Recent", items: recent });
    }
    const files = pick((it) => it.kind === "file", 12);
    if (files.length) out.push({ title: "Files", items: files });
    const threads = pick((it) => it.kind === "thread", 8);
    if (threads.length) out.push({ title: "Threads", items: threads });
    const notes = pick((it) => it.kind === "note" || it.kind === "seed" || it.kind === "drawing", 8);
    if (notes.length) out.push({ title: "Notes & seeds", items: notes });
    const actions = pick((it) => it.kind === "action", commandsMode ? 30 : 10);
    if (actions.length) out.push({ title: "Commands", items: actions });
    return out;
  }, [effectiveQ, items, commandsMode]);

  const flat = useMemo(() => groups.flatMap((g) => g.items), [groups]);

  useEffect(() => {
    if (open) {
      setQ(commandsOnly ? ">" : "");
      setSel(0);
      setTimeout(() => inputRef.current?.focus(), 30);
    }
  }, [open, commandsOnly]);

  useEffect(() => setSel(0), [effectiveQ, commandsMode]);

  useEffect(() => {
    listRef.current?.querySelector(`[data-palette-index="${sel}"]`)?.scrollIntoView({ block: "nearest" });
  }, [sel]);

  if (!open) return null;
  const pick = (it: PaletteItem) => {
    try {
      const f = loadFrecency();
      const key = itemKey(it);
      f[key] = { count: (f[key]?.count ?? 0) + 1, last: Date.now() };
      localStorage.setItem(FRECENCY_KEY, JSON.stringify(f));
    } catch {
      // frecency is a nicety, never block the pick
    }
    close();
    onSelect(it);
  };

  let flatIndex = -1;
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-[12vh]" onClick={close}>
      <div className="w-[600px] max-w-[calc(100vw-32px)] overflow-hidden rounded-xl border border-line2 bg-panel2 shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <div className="flex items-center gap-2.5 border-b border-line px-4 py-3">
          <span className="text-faint">
            <Icon d={ICONS.search} size={16} />
          </span>
          <input
            ref={inputRef}
            value={q}
            onChange={(e) => setQ(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "ArrowDown") {
                e.preventDefault();
                setSel(Math.min(sel + 1, flat.length - 1));
              } else if (e.key === "ArrowUp") {
                e.preventDefault();
                setSel(Math.max(sel - 1, 0));
              } else if (e.key === "Enter" && flat[sel]) pick(flat[sel]);
              else if (e.key === "Escape") close();
            }}
            placeholder={commandsMode ? "Type a command…" : "Search files, threads, commands…  ( > for commands )"}
            data-testid="palette-input"
            className="w-full bg-transparent text-sm outline-none placeholder:text-faint"
          />
          <kbd className="rounded border border-line2 border-b-2 px-1.5 py-0.5 text-[10px] text-muted">esc</kbd>
        </div>
        <div ref={listRef} data-scroll data-testid="palette-scroll" className="max-h-[380px] overflow-y-auto p-1.5">
          {groups.map((g) => (
            <div key={g.title}>
              <div className="px-3 pb-1 pt-2 text-[10px] font-bold tracking-[0.14em] text-faint">{g.title.toUpperCase()}</div>
              {g.items.map((it) => {
                flatIndex++;
                const i = flatIndex;
                const matched = matchIndices(it.label, effectiveQ);
                return (
                  <div
                    key={itemKey(it) + g.title}
                    data-palette-index={i}
                    onMouseEnter={() => setSel(i)}
                    onClick={() => pick(it)}
                    className={`flex cursor-pointer items-center gap-2.5 rounded-lg px-3 py-2 text-[13px] ${i === sel ? "bg-panel3" : ""}`}
                  >
                    <span className="flex-none text-faint">
                      <Icon d={KIND_ICON[it.kind]} size={14} />
                    </span>
                    <span className="min-w-0 truncate">
                      {it.label.split("").map((ch, ci) =>
                        matched.has(ci) ? (
                          <span key={ci} className="font-semibold text-amber2">
                            {ch}
                          </span>
                        ) : (
                          <span key={ci}>{ch}</span>
                        ),
                      )}
                    </span>
                    <span className="ml-auto flex-none text-[11px] text-faint">{it.hint}</span>
                  </div>
                );
              })}
            </div>
          ))}
          {flat.length === 0 && (
            <div className="px-3 py-5 text-center text-[13px] text-faint">
              No matches for “{effectiveQ}”. Try fewer letters{commandsMode ? ", or clear the > to search files too" : ""}.
            </div>
          )}
        </div>
        <div className="flex items-center gap-3 border-t border-line px-4 py-2 text-[10.5px] text-faint">
          <span>
            <span className="keycap">↑↓</span> navigate
          </span>
          <span>
            <span className="keycap">Enter</span> open
          </span>
          <span>
            <span className="keycap">&gt;</span> commands only
          </span>
          <span className="ml-auto">{flat.length} result{flat.length === 1 ? "" : "s"}</span>
        </div>
      </div>
    </div>
  );
}
