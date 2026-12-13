// Seeds — capture an idea, grow it into a real thread. Persisted by
// the Rust seeds service; growing sends a bridge message and jumps
// straight into the new thread.
import { useCallback, useEffect, useMemo, useState } from "react";
import { ICONS, Icon } from "../../shared/icons";
import type { Seed } from "../../shared/types";
import * as api from "../../services/tauri";

type StageFilter = "all" | "seed" | "growing" | "grown";

export function SeedsView({
  onGrown,
}: {
  onGrown: (threadId: string) => void;
}) {
  const [seeds, setSeeds] = useState<Seed[]>([]);
  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [stageFilter, setStageFilter] = useState<StageFilter>("all");
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    try {
      setSeeds(await api.listSeeds());
      setError(null);
    } catch (e) {
      setError(`Seeds unavailable: ${String(e)}`);
    }
  }, []);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  const add = async () => {
    if (!title.trim()) return;
    try {
      await api.saveSeed(title, body);
      setTitle("");
      setBody("");
      void refresh();
    } catch (e) {
      setError(String(e));
    }
  };

  const grow = async (seed: Seed) => {
    setBusyId(seed.id);
    try {
      const threadId = await api.growSeed(seed.id);
      await refresh();
      onGrown(threadId);
    } catch (e) {
      setError(`Grow failed: ${String(e)}`);
    } finally {
      setBusyId(null);
    }
  };

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return seeds.filter((s) => {
      if (stageFilter !== "all" && s.stage !== stageFilter) return false;
      if (q && !s.title.toLowerCase().includes(q) && !s.body.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [seeds, stageFilter, query]);

  const stageChip = (s: Seed) =>
    s.stage === "grown"
      ? "border-green/30 bg-green/10 text-green"
      : s.stage === "growing"
        ? "border-amber/35 bg-amber/10 text-amber2"
        : "border-line bg-panel2 text-muted";

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">
      <div className="flex h-[42px] flex-none items-center gap-2.5 border-b border-line bg-panel px-4">
        <span className="text-amber2"><Icon d={ICONS.seeds} size={15} /></span>
        <h1 className="text-[13.5px] font-semibold">Seeds</h1>
        <span className="hidden text-[11.5px] text-faint sm:inline">
          capture ideas → grow into working threads
        </span>
        <span className="ml-auto text-[11.5px] text-muted">{seeds.length} seeds</span>
      </div>

      <div tabIndex={0} data-scroll data-testid="seeds-scroll" className="min-h-0 flex-1 overflow-y-auto px-6 py-5 outline-none">
        <div className="mx-auto max-w-[980px]">
          <div className="rounded-xl border border-line2/80 bg-panel px-4 py-3.5 shadow-lg focus-within:border-amber/40">
            <input
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter") void add();
              }}
              placeholder="Seed title — capture the idea in one line"
              className="w-full bg-transparent text-[14px] font-semibold text-ink outline-none placeholder:text-faint"
            />
            <textarea
              value={body}
              onChange={(e) => setBody(e.target.value)}
              onKeyDown={(e) => {
                if ((e.ctrlKey || e.metaKey) && e.key === "Enter") void add();
              }}
              rows={2}
              placeholder="Why it matters, constraints, or what it should become…"
              className="mt-2 w-full resize-none bg-transparent text-[12.5px] leading-relaxed text-ink-soft outline-none placeholder:text-faint"
            />
            <div className="mt-2 flex items-center justify-between border-t border-line/60 pt-2">
              <span className="text-[10.5px] text-faint">Ctrl+Enter to plant</span>
              <button
                type="button"
                onClick={() => void add()}
                disabled={!title.trim()}
                className="flex items-center gap-1.5 rounded-[7px] bg-amber px-3 py-1.5 text-[11.5px] font-semibold text-amber-ink transition-opacity hover:opacity-90 disabled:opacity-40"
              >
                <Icon d={ICONS.seeds} size={12} /> Plant seed
              </button>
            </div>
          </div>

          {error && (
            <div className="mt-4 rounded-[9px] border border-red/30 bg-red/10 px-3 py-2 text-[12.5px] text-red">
              {error}
            </div>
          )}

          {seeds.length > 0 && (
            <div className="mt-5 flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1">
                {(["all", "seed", "growing", "grown"] as StageFilter[]).map((st) => (
                  <button
                    type="button"
                    key={st}
                    onClick={() => setStageFilter(st)}
                    className={`rounded-[6px] border px-2 py-0.5 text-[11px] font-medium capitalize transition-colors ${
                      stageFilter === st
                        ? "border-amber/40 bg-amber/10 text-amber2"
                        : "border-transparent text-muted hover:bg-panel2 hover:text-ink"
                    }`}
                  >
                    {st}
                  </button>
                ))}
              </div>
              <input
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="Filter seeds…"
                className="ml-auto w-[210px] rounded-[7px] border border-line bg-panel2 px-2.5 py-1 text-[11.5px] text-ink outline-none placeholder:text-faint focus:border-amber/40"
              />
            </div>
          )}

          <div className="mt-4 grid grid-cols-1 gap-3 lg:grid-cols-2">
            {filtered.map((s) => (
              <div key={s.id} className="craft-card flex flex-col rounded-xl px-4 py-3.5">
                <div className="flex items-start gap-2">
                  <h3 className="text-[13.5px] font-semibold leading-snug text-ink">{s.title}</h3>
                  <span className={`ml-auto flex-none rounded-[5px] border px-1.5 py-px text-[10px] font-medium ${stageChip(s)}`}>
                    {s.stage}
                  </span>
                </div>
                {s.body && (
                  <p className="mt-1.5 whitespace-pre-wrap text-[12.5px] leading-relaxed text-muted">{s.body}</p>
                )}
                <div className="mt-auto flex items-center gap-1.5 pt-3">
                  <button
                    type="button"
                    onClick={() => void grow(s)}
                    disabled={busyId === s.id}
                    className="flex items-center gap-1 rounded-[7px] bg-amber px-2.5 py-1 text-[11.5px] font-semibold text-amber-ink disabled:opacity-50"
                  >
                    <Icon d={ICONS.play} size={11} />
                    {busyId === s.id ? "Growing…" : s.thread_id ? "Grow again" : "Grow into thread"}
                  </button>
                  {s.stage !== "grown" && (
                    <button
                      type="button"
                      onClick={async () => setSeeds(await api.setSeedStage(s.id, "grown"))}
                      className="rounded-[7px] border border-line bg-panel2 px-2 py-1 text-[11px] text-muted hover:text-ink"
                    >
                      Mark grown
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={async () => setSeeds(await api.deleteSeed(s.id))}
                    className="ml-auto flex items-center gap-1 rounded-[7px] border border-line bg-panel2 px-2 py-1 text-[11px] text-muted hover:text-red"
                  >
                    <Icon d={ICONS.trash} size={12} /> Delete
                  </button>
                </div>
                <div className="mt-2 text-[10.5px] text-faint">
                  {new Date(s.created_at).toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}
                </div>
              </div>
            ))}
          </div>

          {filtered.length === 0 && !error && (
            <div className="mt-6 rounded-xl border border-dashed border-line px-5 py-8 text-center text-[12.5px] text-faint">
              {seeds.length === 0
                ? "No seeds yet. Plant your first idea above — it persists on disk and grows into a working thread."
                : "No seeds match that filter."}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
