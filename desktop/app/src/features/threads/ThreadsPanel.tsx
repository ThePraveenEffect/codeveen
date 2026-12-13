import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { isTeamThread } from "../../entities/thread";
import { attentionStore, costLabel } from "../../services/attentionStore";
import * as api from "../../services/tauri";
import { ICONS, Icon } from "../../shared/icons";
import { usePersistedSize } from "../../shared/layout";
import { ResizeHandle } from "../../widgets/ResizeHandle";
import type { Thread, ThreadAttention } from "../../shared/types";

const TABS = ["Inbox", "Team", "All"] as const;
type Tab = (typeof TABS)[number];

const SECTIONS: { key: string; label: string; hint: string }[] = [
  { key: "needs_you", label: "Needs you", hint: "Approvals, questions, failures and finished runs awaiting your review" },
  { key: "running", label: "Running", hint: "Agents working right now" },
  { key: "active", label: "Active", hint: "Open threads with nothing running" },
  { key: "snoozed", label: "Snoozed", hint: "Hidden until they wake — a new approval still pulls them to Needs you" },
  { key: "settled", label: "Settled", hint: "Done and put away" },
];

const MIGRATED_KEY = "codeveen-attention-migrated-v1";
const OLD_SETTLED_KEY = "codeveen-settled-threads-v1";
const SECTION_COLLAPSE_KEY = "codeveen-inbox-collapsed-v1";

function loadCollapsedSections(): Record<string, boolean> {
  // Default: hide quiet sections so Needs you / Running / Active stay readable.
  const defaults: Record<string, boolean> = { snoozed: true, settled: true };
  try {
    const raw = localStorage.getItem(SECTION_COLLAPSE_KEY);
    if (!raw) return defaults;
    return { ...defaults, ...(JSON.parse(raw) as Record<string, boolean>) };
  } catch {
    return defaults;
  }
}

function dotClass(section: string, t: Thread): string {
  if (section === "needs_you") return t.status === "failed" || t.status === "interrupted" ? "bg-red" : "bg-amber";
  if (section === "running") return "bg-amber pulse-dot";
  if (section === "settled") return "bg-green";
  if (section === "snoozed") return "bg-faint";
  return "bg-muted";
}

function fallbackSection(t: Thread): string {
  switch (t.status) {
    case "working":
    case "queued":
      return "running";
    case "failed":
    case "interrupted":
    case "done":
      return "needs_you";
    default:
      return "active";
  }
}

function snoozeUntil(kind: "1h" | "tomorrow"): string {
  const d = new Date();
  if (kind === "1h") {
    d.setTime(d.getTime() + 60 * 60 * 1000);
  } else {
    d.setDate(d.getDate() + 1);
    d.setHours(9, 0, 0, 0);
  }
  return d.toISOString();
}

export function ThreadsPanel({
  threads,
  active,
  onSelect,
  onNew,
  collapsed,
  onToggleCollapse,
}: {
  threads: Thread[];
  active: string;
  onSelect: (id: string) => void;
  onNew: () => void;
  collapsed: boolean;
  onToggleCollapse: () => void;
}) {
  const [width, setWidth] = usePersistedSize("sidebar", { min: 220, max: 520, fallback: 276 });
  const [tab, setTab] = useState<Tab>("Inbox");
  const [query, setQuery] = useState("");
  const [snoozeMenuFor, setSnoozeMenuFor] = useState<string | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>(loadCollapsedSections);
  const [bulkBusy, setBulkBusy] = useState(false);
  const attn = useSyncExternalStore(attentionStore.subscribe, attentionStore.getSnapshot);

  useEffect(() => {
    try {
      localStorage.setItem(SECTION_COLLAPSE_KEY, JSON.stringify(collapsedSections));
    } catch { /* ignore */ }
  }, [collapsedSections]);

  useEffect(() => {
    if (!api.isTauri) return;
    try {
      if (localStorage.getItem(MIGRATED_KEY)) return;
      const raw = localStorage.getItem(OLD_SETTLED_KEY);
      const ids: string[] = raw ? (JSON.parse(raw) as string[]) : [];
      void (async () => {
        for (const id of ids) {
          await api.threadAttentionSet(id, "settled").catch(() => {});
        }
        localStorage.setItem(MIGRATED_KEY, "1");
        void attentionStore.refresh();
      })();
    } catch { /* ignore */ }
  }, []);

  const attnById = useMemo(() => {
    const m = new Map<string, ThreadAttention>();
    for (const a of attn.attention) m.set(a.thread_root, a);
    return m;
  }, [attn.attention]);

  const sectionOf = (t: Thread): string => attnById.get(t.id)?.section ?? fallbackSection(t);

  const tabCounts = useMemo(() => {
    const team = threads.filter((t) => isTeamThread(t)).length;
    const needs = threads.filter((t) => sectionOf(t) === "needs_you").length;
    return { Inbox: needs, Team: team, All: threads.length };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [threads, attnById]);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    return threads.filter((t) => {
      if (tab === "Team" && !isTeamThread(t)) return false;
      if (!q) return true;
      const a = attnById.get(t.id);
      return (
        t.title.toLowerCase().includes(q) ||
        t.sub.toLowerCase().includes(q) ||
        (t.provider ?? "").toLowerCase().includes(q) ||
        (a?.provider ?? "").toLowerCase().includes(q) ||
        (a?.branch ?? "").toLowerCase().includes(q) ||
        t.source.toLowerCase().includes(q)
      );
    });
  }, [threads, tab, query, attnById]);

  const waitingReason = (t: Thread): string | null => {
    const a = attnById.get(t.id);
    const pendingA = a?.pending_approvals ?? 0;
    const pendingQ = a?.pending_questions ?? 0;
    if (pendingA > 0) {
      const ap = attn.approvals.find((x) => x.thread_root === t.id);
      if (ap) {
        const kind = ap.kind === "command" ? "command" : ap.kind === "file_write" ? "file write" : ap.kind;
        return `Waiting: ${kind} — ${ap.target || ap.tool || "approve to continue"}`;
      }
      return `Waiting: ${pendingA} approval${pendingA > 1 ? "s" : ""}`;
    }
    if (pendingQ > 0) return `Waiting: agent asked ${pendingQ} question${pendingQ > 1 ? "s" : ""}`;
    if (t.status === "failed") return "Failed — open to retry, hand off, or undo";
    if (t.status === "interrupted") return "Interrupted — review before continuing";
    if (t.status === "done") return "Finished — review or settle";
    return null;
  };

  const needsYouRank = (t: Thread): number => {
    const a = attnById.get(t.id);
    if ((a?.pending_approvals ?? 0) > 0) return 0;
    if ((a?.pending_questions ?? 0) > 0) return 1;
    if (t.status === "failed" || t.status === "interrupted") return 2;
    return 3;
  };

  const grouped = useMemo(() => {
    if (tab !== "Inbox") {
      return [{ key: "all", label: tab === "Team" ? "Team threads" : "All threads", hint: "", items: visible }];
    }
    return SECTIONS.map((s) => {
      let items = visible.filter((t) => sectionOf(t) === s.key);
      if (s.key === "needs_you") {
        items = [...items].sort((a, b) => needsYouRank(a) - needsYouRank(b) || b.time.localeCompare(a.time));
      }
      return { ...s, items };
    }).filter((g) => g.items.length > 0);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [visible, tab, attnById, attn.approvals]);

  const flat = useMemo(
    () => grouped.flatMap((g) => (collapsedSections[g.key] ? [] : g.items)),
    [grouped, collapsedSections],
  );
  const pendingTotal = attn.approvals.length + attn.questions.length;

  const act = async (id: string, attention: string, until?: string) => {
    setSnoozeMenuFor(null);
    await api.threadAttentionSet(id, attention, until).catch(() => {});
    void attentionStore.refresh();
  };

  const settleClearable = async (items: Thread[]) => {
    if (bulkBusy) return;
    const clearable = items.filter((t) => {
      const a = attnById.get(t.id);
      return (a?.pending_approvals ?? 0) === 0 && (a?.pending_questions ?? 0) === 0;
    });
    if (clearable.length === 0) return;
    setBulkBusy(true);
    try {
      for (const t of clearable.slice(0, 60)) {
        await api.threadAttentionSet(t.id, "settled").catch(() => {});
      }
      void attentionStore.refresh();
    } finally {
      setBulkBusy(false);
    }
  };

  const toggleSection = (key: string) => {
    setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const onListKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowDown" || e.key === "j") {
      if (flat.length === 0) return;
      e.preventDefault();
      const idx = flat.findIndex((t) => t.id === active);
      const nextIdx = idx < 0 ? 0 : Math.min(flat.length - 1, idx + 1);
      onSelect(flat[nextIdx].id);
    } else if (e.key === "ArrowUp" || e.key === "k") {
      if (flat.length === 0) return;
      e.preventDefault();
      const idx = flat.findIndex((t) => t.id === active);
      const nextIdx = idx <= 0 ? 0 : idx - 1;
      onSelect(flat[nextIdx].id);
    } else if (e.key === "e" && active && active !== "__new__") {
      e.preventDefault();
      void act(active, "settled");
    } else if (e.key === "n") {
      e.preventDefault();
      onNew();
    }
  };

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={onToggleCollapse}
        title="Show threads sidebar (Ctrl+B)"
        aria-label="Show threads sidebar"
        className="flex w-[16px] flex-none shrink-0 items-start justify-center border-r border-line bg-panel pt-3 text-faint hover:bg-panel2 hover:text-amber2"
      >
        <Icon d={ICONS.chevronRight} size={12} />
      </button>
    );
  }

  const renderRow = (t: Thread) => {
    const a = attnById.get(t.id);
    const section = sectionOf(t);
    const provider = a?.provider || t.provider || "";
    const cost = costLabel(a);
    const showCost = cost.warn || cost.text !== "cost unknown";
    const pendingA = a?.pending_approvals ?? 0;
    const pendingQ = a?.pending_questions ?? 0;
    const hasBadges =
      (provider && provider !== "local") ||
      !!a?.branch ||
      showCost ||
      pendingA > 0 ||
      pendingQ > 0 ||
      a?.permission_mode === "full" ||
      t.count > 1;

    return (
      <div
        key={t.id}
        data-testid={`thread-row-${t.id}`}
        data-section={section}
        className={`group relative mb-0.5 rounded-[8px] border px-2.5 py-2 transition-colors ${
          active === t.id
            ? "border-line2 bg-panel3"
            : "border-transparent hover:bg-panel2"
        }`}
      >
        <button
          type="button"
          onClick={() => onSelect(t.id)}
          className="block w-full cursor-pointer text-left"
        >
          <div className="flex items-center gap-2">
            <span className={`h-[6.5px] w-[6.5px] flex-none rounded-full ${dotClass(section, t)}`} />
            <span className="truncate text-[12px] font-semibold text-ink">{t.title}</span>
            <span className="ml-auto flex-none text-[10px] text-faint group-hover:opacity-0">
              {t.time}
            </span>
          </div>
          {(() => {
            const why = section === "needs_you" ? waitingReason(t) : null;
            const line = why || t.sub;
            return line ? (
              <div className={`mt-0.5 truncate pl-[14.5px] text-[11px] ${why ? "text-amber2/90" : "text-muted"}`}>
                {line}
              </div>
            ) : null;
          })()}
          {hasBadges && (
            <div className="mt-1.5 flex flex-wrap items-center gap-1 pl-[14.5px]">
              {pendingA > 0 && (
                <span className="rounded-[4px] border border-amber/50 bg-amber/15 px-1.5 py-px text-[9.5px] font-semibold text-amber2">
                  {pendingA} approval{pendingA > 1 ? "s" : ""}
                </span>
              )}
              {pendingQ > 0 && (
                <span className="rounded-[4px] border border-amber/50 bg-amber/15 px-1.5 py-px text-[9.5px] font-semibold text-amber2">
                  {pendingQ} question{pendingQ > 1 ? "s" : ""}
                </span>
              )}
              {provider && provider !== "local" && (
                <span
                  className="rounded-[4px] border border-violet/35 bg-violet/8 px-1.5 py-px text-[9.5px] text-violet"
                  title="Provider"
                >
                  {provider}
                </span>
              )}
              {a?.branch && (
                <span
                  className="max-w-[110px] truncate rounded-[4px] border border-line bg-panel2 px-1.5 py-px font-mono text-[9.5px] text-muted"
                  title={`Branch in ${a.cwd}`}
                >
                  {a.branch}
                </span>
              )}
              {showCost && (
                <span
                  className={`rounded-[4px] border px-1.5 py-px font-mono text-[9.5px] ${
                    cost.warn ? "border-amber/50 bg-amber/10 text-amber2" : "border-line text-faint"
                  }`}
                >
                  {cost.warn ? "⚠ " : ""}{cost.text}
                </span>
              )}
              {a?.permission_mode === "full" && (
                <span
                  className="rounded-[4px] border border-red/40 bg-red/10 px-1.5 py-px text-[9.5px] text-red"
                  title="Full access enabled for this thread"
                >
                  full
                </span>
              )}
              {t.count > 1 && (
                <span className="rounded-[4px] border border-line px-1.5 py-px text-[9.5px] text-faint">
                  {t.count}
                </span>
              )}
            </div>
          )}
        </button>

        {/* Floating hover action pill — never shifts row height */}
        <div
          className={`absolute right-1.5 top-1.5 items-center gap-0.5 rounded-[6px] border border-line2 bg-panel2/95 p-0.5 shadow-lg backdrop-blur ${
            snoozeMenuFor === t.id ? "flex" : "hidden group-hover:flex"
          }`}
        >
          {section !== "settled" ? (
            <>
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); void act(t.id, "settled"); }}
                title="Settle (e)"
                className="rounded-[4px] px-1.5 py-0.5 text-[9.5px] font-medium text-muted hover:bg-panel3 hover:text-amber2"
              >
                Settle
              </button>
              <span className="relative">
                <button
                  type="button"
                  onClick={(e) => { e.stopPropagation(); setSnoozeMenuFor(snoozeMenuFor === t.id ? null : t.id); }}
                  title="Snooze"
                  className="rounded-[4px] px-1.5 py-0.5 text-[9.5px] font-medium text-muted hover:bg-panel3 hover:text-amber2"
                >
                  Snooze
                </button>
                {snoozeMenuFor === t.id && (
                  <span className="absolute right-0 top-[22px] z-40 flex w-[132px] flex-col overflow-hidden rounded-[7px] border border-line2 bg-panel2 shadow-2xl">
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); void act(t.id, "snoozed", snoozeUntil("1h")); }}
                      className="px-2.5 py-1.5 text-left text-[11px] text-muted hover:bg-panel3 hover:text-ink"
                    >
                      For 1 hour
                    </button>
                    <button
                      type="button"
                      onClick={(e) => { e.stopPropagation(); void act(t.id, "snoozed", snoozeUntil("tomorrow")); }}
                      className="px-2.5 py-1.5 text-left text-[11px] text-muted hover:bg-panel3 hover:text-ink"
                    >
                      Until tomorrow
                    </button>
                  </span>
                )}
              </span>
              <button
                type="button"
                onClick={(e) => { e.stopPropagation(); void act(t.id, "archived"); }}
                title="Archive"
                className="rounded-[4px] px-1.5 py-0.5 text-[9.5px] font-medium text-muted hover:bg-panel3 hover:text-ink"
              >
                Archive
              </button>
            </>
          ) : (
            <button
              type="button"
              onClick={(e) => { e.stopPropagation(); void act(t.id, "active"); }}
              title="Reopen this thread"
              className="rounded-[4px] px-1.5 py-0.5 text-[9.5px] font-medium text-muted hover:bg-panel3 hover:text-amber2"
            >
              Reopen
            </button>
          )}
        </div>
      </div>
    );
  };

  return (
    <div className="relative flex flex-none shrink-0">
      <aside
        data-testid="threads-panel"
        style={{ width }}
        className="flex flex-none shrink-0 flex-col border-r border-line bg-panel"
      >
        <div className="flex h-[42px] items-center justify-between border-b border-line/60 px-3">
          <h2 className="flex items-center gap-1.5 text-[11px] font-bold tracking-[0.14em] text-muted">
            INBOX
            {pendingTotal > 0 && (
              <span
                className="rounded-full border border-amber/50 bg-amber/15 px-1.5 py-px text-[9.5px] font-bold text-amber2"
                title="Approvals and questions waiting for you"
              >
                {pendingTotal} waiting
              </span>
            )}
          </h2>
          <span className="flex items-center gap-1">
            <button
              type="button"
              onClick={onToggleCollapse}
              title="Hide sidebar (Ctrl+B)"
              aria-label="Hide sidebar"
              className="flex h-[24px] w-[24px] items-center justify-center rounded-[6px] text-faint hover:bg-panel2 hover:text-ink"
            >
              <Icon d={ICONS.chevronLeft} size={13} />
            </button>
            <button
              type="button"
              onClick={onNew}
              title="New thread (n)"
              className="flex items-center gap-1 rounded-[7px] bg-amber px-2.5 py-1 text-[11.5px] font-semibold text-amber-ink transition-opacity hover:opacity-90"
            >
              <Icon d={ICONS.plus} size={11} sw={2.6} />
              New
            </button>
          </span>
        </div>

        <div className="px-2.5 pb-1.5 pt-2.5">
          <div className="flex items-center gap-1.5 rounded-[7px] border border-line bg-panel2 px-2 focus-within:border-amber/40">
            <span className="text-faint"><Icon d={ICONS.search} size={12} /></span>
            <input
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filter threads…"
              className="min-w-0 flex-1 bg-transparent py-1 text-[11.5px] text-ink outline-none placeholder:text-faint"
            />
            {query && (
              <button type="button" onClick={() => setQuery("")} className="text-faint hover:text-ink" aria-label="Clear filter">
                <Icon d={ICONS.x} size={11} />
              </button>
            )}
          </div>
        </div>

        <div className="flex items-center gap-1 px-2.5 pb-2">
          {TABS.map((f) => {
            const count = tabCounts[f];
            return (
              <button
                type="button"
                key={f}
                onClick={() => setTab(f)}
                title={
                  f === "Inbox"
                    ? "Attention sections: Needs you first, then Running, Snoozed, Settled"
                    : f === "Team"
                      ? "Threads from VS Code, terminal, voice, and other agents"
                      : "Every thread, newest first"
                }
                className={`flex items-center gap-1 rounded-[6px] border px-2 py-0.5 text-[10.5px] font-medium transition-colors ${
                  tab === f
                    ? "border-amber/40 bg-amber/10 text-amber2"
                    : "border-transparent text-muted hover:bg-panel2 hover:text-ink"
                }`}
              >
                {f}
                {count > 0 && (
                  <span className={`text-[9.5px] ${tab === f ? "text-amber2/80" : "text-faint"}`}>
                    {count}
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <div
          tabIndex={0}
          data-scroll
          data-testid="threads-list"
          onKeyDown={onListKeyDown}
          className="min-h-0 flex-1 overflow-y-auto px-1.5 pb-2.5 outline-none"
        >
          {grouped.length === 0 && (
            <div className="px-3 py-6 text-center text-[12px] text-faint">
              {query
                ? "No threads match that filter."
                : tab === "Team"
                  ? "No team threads yet — messages from VS Code, terminal or voice land here."
                  : "Nothing waiting — agents only surface here when they need you."}
            </div>
          )}
          {tab === "Inbox" && grouped.length > 0 && !grouped.some((g) => g.key === "needs_you") && (
            <div
              data-testid="inbox-calm-banner"
              className="mx-1.5 mb-1 rounded-[8px] border border-green/25 bg-green/5 px-2.5 py-1.5 text-[11px] text-green"
            >
              Nothing needs you right now — Running / Active stay below when agents are busy.
            </div>
          )}
          {grouped.map((g) => {
            const isCollapsed = !!collapsedSections[g.key];
            const canBulkSettle = g.key === "needs_you" && g.items.length > 2;
            return (
              <div key={g.key} data-testid={`inbox-section-${g.key}`} className="mb-1">
                <div className="flex items-center gap-1.5 px-2 pb-1 pt-2" title={g.hint}>
                  <button
                    type="button"
                    onClick={() => toggleSection(g.key)}
                    className="flex items-center gap-1.5 text-left"
                  >
                    <span className={`inline-block text-[10px] text-faint transition-transform ${isCollapsed ? "" : "rotate-90"}`}>
                      ▸
                    </span>
                    <span className={`text-[10px] font-bold tracking-[0.12em] ${g.key === "needs_you" ? "text-amber2" : "text-faint"}`}>
                      {g.label.toUpperCase()}
                    </span>
                    <span className="text-[10px] text-faint">{g.items.length}</span>
                  </button>
                  <span className="h-px flex-1 bg-line" />
                  {canBulkSettle && (
                    <button
                      type="button"
                      disabled={bulkBusy}
                      onClick={() => void settleClearable(g.items)}
                      title="Settle done & failed items (keeps items with pending approvals or questions)"
                      className="text-[9.5px] text-faint hover:text-amber2 disabled:opacity-40"
                    >
                      {bulkBusy ? "Settling…" : "Clear done"}
                    </button>
                  )}
                </div>
                {!isCollapsed && g.items.map(renderRow)}
              </div>
            );
          })}
        </div>
      </aside>
      <ResizeHandle
        axis="x"
        direction={1}
        size={width}
        min={220}
        max={520}
        onResize={setWidth}
        onReset={() => setWidth(276)}
        label="Resize threads sidebar"
        testId="sidebar-handle"
      />
    </div>
  );
}
