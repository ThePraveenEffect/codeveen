import { Suspense, lazy, useCallback, useEffect, useState, useSyncExternalStore } from "react";
const GraphCanvas = lazy(() => import("../features/graph/GraphView").then((m) => ({ default: m.GraphCanvas })));
import { runsStore } from "../services/runsStore";
import * as api from "../services/tauri";
import { firstLine } from "../shared/format";
import { ICONS, Icon } from "../shared/icons";
import { usePersistedSize } from "../shared/layout";
import { toast } from "../shared/toast";
import { ResizeHandle } from "./ResizeHandle";
import type {
  GraphData,
  GraphNode,
  MemoryItem,
  ProjectFile,
  ProviderAuth,
  ProviderInfo,
} from "../shared/types";

type Tab = "Memory" | "Inspect";
type InspectMode = "Graph" | "Runs" | "Providers";
type MemScopeFilter = "all" | "context" | "long-term";

const MEMORY_STARTER = `# CODEVEEN.md — Project Memory

## Architecture & Conventions
- Entry points:
- Coding standards & style rules:

## Verification Commands
- Typecheck / Build:
- Test suite:

## Decisions & Pitfalls (Do Not Repeat)
- 
`;

export function RightPanel({
  collapsed,
  onToggleCollapse,
  projectCwd,
  activeThreadId,
  providers,
  authMap,
  onOpenProviders,
  graph,
  onLoadGraph,
  onOpenGraph,
  onOpenNode,
  notes,
  onLoadFiles,
  onOpenFile,
  onOpenRuns,
  onOpenThread,
}: {
  collapsed: boolean;
  onToggleCollapse: () => void;
  projectCwd?: string;
  activeThreadId?: string | null;
  providers: ProviderInfo[];
  authMap: Record<string, ProviderAuth>;
  onOpenProviders: () => void;
  graph: GraphData | null;
  onLoadGraph?: () => void;
  onOpenGraph: () => void;
  onOpenNode: (node: GraphNode) => void;
  notes: ProjectFile[];
  onLoadFiles?: () => void;
  onOpenFile: (path: string) => void;
  onOpenRuns: () => void;
  onOpenThread: (threadId: string) => void;
}) {
  const [tab, setTab] = useState<Tab>("Memory");
  const [inspectMode, setInspectMode] = useState<InspectMode>("Graph");

  // Structured Context + Long-Term Memory
  const [memories, setMemories] = useState<MemoryItem[]>([]);
  const [memScope, setMemScope] = useState<MemScopeFilter>("all");
  const [memQ, setMemQ] = useState("");
  const [addingMem, setAddingMem] = useState(false);
  const [newTitle, setNewTitle] = useState("");
  const [newContent, setNewContent] = useState("");
  const [newScope, setNewScope] = useState<"context" | "long-term">("long-term");
  const [newKind, setNewKind] = useState<"decision" | "fact" | "pitfall" | "task">("decision");
  const [newFiles, setNewFiles] = useState("");
  const [newPinned, setNewPinned] = useState(true);
  const [memBusy, setMemBusy] = useState(false);

  // Raw CODEVEEN.md + Notes collapsible sections inside Memory
  const [showMarkdown, setShowMarkdown] = useState(false);
  const [showNotes, setShowNotes] = useState(false);
  const [memText, setMemText] = useState("");
  const [memSaved, setMemSaved] = useState("");
  const [memExists, setMemExists] = useState<boolean | null>(null);
  const [memSaving, setMemSaving] = useState(false);

  // Undo busy state per run
  const [undoBusy, setUndoBusy] = useState<string | null>(null);

  const [width, setWidth] = usePersistedSize("rightPanel", { min: 250, max: 520, fallback: 310 });
  const runsState = useSyncExternalStore(runsStore.subscribe, runsStore.getSnapshot);
  const recentRuns = [...runsState.runs.values()]
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, 14);
  const memPath = projectCwd ? `${projectCwd.replace(/\/$/, "")}/CODEVEEN.md` : "";

  const loadMemories = useCallback(async () => {
    if (!api.isTauri) return;
    try {
      const items = await api.memoryList(projectCwd ?? null, null, null);
      setMemories(items);
    } catch {
      // keep existing state
    }
  }, [projectCwd]);

  useEffect(() => {
    if (collapsed) return;
    if (tab === "Memory") {
      void loadMemories();
      if (showNotes && notes.length === 0) onLoadFiles?.();
      if (showMarkdown && memPath && api.isTauri) {
        let alive = true;
        api.readTextFile(memPath).then(
          (txt) => {
            if (!alive) return;
            setMemText(txt);
            setMemSaved(txt);
            setMemExists(true);
          },
          () => {
            if (!alive) return;
            setMemExists(false);
            setMemText("");
            setMemSaved("");
          },
        );
        return () => { alive = false; };
      }
    }
    if (tab === "Inspect" && inspectMode === "Graph" && !graph) {
      onLoadGraph?.();
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab, inspectMode, collapsed, showMarkdown, showNotes, memPath, loadMemories]);

  const handleSaveMemoryItem = async () => {
    if (!newTitle.trim() || !newContent.trim()) return;
    setMemBusy(true);
    try {
      const files = newFiles
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const threads = activeThreadId ? [activeThreadId] : [];
      await api.memoryUpsert({
        cwd: projectCwd ?? null,
        kind: newKind,
        scope: newScope,
        title: newTitle.trim(),
        content: newContent.trim(),
        pinned: newPinned,
        files,
        threads,
        source: "user",
      });
      setNewTitle("");
      setNewContent("");
      setNewFiles("");
      setAddingMem(false);
      await loadMemories();
      onLoadGraph?.();
      toast.info("Memory saved — synced to CODEVEEN.md, Graph & agent context.");
    } catch (e) {
      toast.error(`Could not save memory: ${String(e)}`);
    } finally {
      setMemBusy(false);
    }
  };

  const handleTogglePin = async (m: MemoryItem) => {
    try {
      await api.memoryUpsert({
        cwd: projectCwd ?? null,
        id: m.id,
        kind: m.kind,
        scope: m.scope,
        title: m.title,
        content: m.content,
        pinned: !m.pinned,
        files: m.files,
        threads: m.threads,
        tags: m.tags,
        source: m.source,
      });
      await loadMemories();
    } catch (e) {
      toast.error(`Could not update pin: ${String(e)}`);
    }
  };

  const handleDeleteMemory = async (id: string) => {
    try {
      await api.memoryDelete(projectCwd ?? null, id);
      await loadMemories();
      onLoadGraph?.();
    } catch (e) {
      toast.error(`Could not delete memory: ${String(e)}`);
    }
  };

  const saveMarkdown = async (content = memText) => {
    if (!memPath || !api.isTauri) {
      toast.info("Open a workspace in CodeVeen Desktop to save CODEVEEN.md.");
      return;
    }
    setMemSaving(true);
    try {
      await api.writeTextFile(memPath, content);
      setMemText(content);
      setMemSaved(content);
      setMemExists(true);
      toast.info("Saved CODEVEEN.md project memory.");
    } catch (e) {
      toast.error(`Could not save CODEVEEN.md: ${String(e)}`);
    } finally {
      setMemSaving(false);
    }
  };

  const handleUndoRun = async (runId: string) => {
    setUndoBusy(runId);
    try {
      const res = await api.safetyUndoRun(runId, projectCwd ?? null);
      toast.info(
        `Undo complete: restored ${res.restored_files} file(s), removed ${res.removed_new_files} new file(s).`,
      );
    } catch (e) {
      toast.error(`Undo failed: ${String(e)}`);
    } finally {
      setUndoBusy(null);
    }
  };

  if (collapsed) {
    return (
      <button
        type="button"
        onClick={onToggleCollapse}
        title="Show side panel (Ctrl+Alt+B)"
        aria-label="Show side panel"
        className="flex w-[16px] flex-none shrink-0 items-start justify-center border-l border-line bg-panel pt-3 text-faint hover:bg-panel2 hover:text-amber2"
      >
        <Icon d={ICONS.chevronLeft} size={12} />
      </button>
    );
  }

  const q = memQ.trim().toLowerCase();
  const filteredMemories = memories.filter((m) => {
    if (memScope !== "all" && m.scope !== memScope) return false;
    if (!q) return true;
    return (
      m.title.toLowerCase().includes(q) ||
      m.content.toLowerCase().includes(q) ||
      m.files.some((f) => f.toLowerCase().includes(q)) ||
      m.kind.toLowerCase().includes(q)
    );
  });

  const contextCount = memories.filter((m) => m.scope === "context").length;
  const longTermCount = memories.filter((m) => m.scope === "long-term").length;

  return (
    <div className="relative flex flex-none shrink-0">
      <ResizeHandle
        axis="x"
        direction={-1}
        size={width}
        min={250}
        max={520}
        onResize={setWidth}
        onReset={() => setWidth(310)}
        label="Resize side panel"
        testId="rightpanel-handle"
      />
      <aside
        data-testid="right-panel"
        style={{ width }}
        className="flex flex-none shrink-0 flex-col border-l border-line bg-panel"
      >
        {/* 2 clean top-level tabs: Memory & Inspect */}
        <div className="flex h-[38px] items-end gap-1 border-b border-line px-2 pt-1">
          {(["Memory", "Inspect"] as Tab[]).map((t) => (
            <button
              type="button"
              key={t}
              onClick={() => setTab(t)}
              className={`flex-none rounded-t-[6px] border border-b-0 px-2.5 py-1 text-[11px] font-medium transition-colors ${
                tab === t
                  ? "border-line bg-panel2 text-ink"
                  : "border-transparent text-muted hover:text-ink"
              }`}
            >
              {t}
              {t === "Memory" && memories.length > 0 && (
                <span className="ml-1.5 rounded bg-amber/15 px-1 text-[9.5px] font-mono text-amber2">
                  {memories.length}
                </span>
              )}
            </button>
          ))}
          <button
            type="button"
            onClick={onToggleCollapse}
            title="Hide side panel (Ctrl+Alt+B)"
            aria-label="Hide side panel"
            className="mb-1.5 ml-auto flex h-[22px] w-[22px] items-center justify-center rounded-[5px] text-faint hover:bg-panel2 hover:text-ink"
          >
            <Icon d={ICONS.chevronRight} size={13} />
          </button>
        </div>

        <div tabIndex={0} data-scroll data-testid="rightpanel-scroll" className="min-h-0 flex-1 overflow-y-auto outline-none">
          {tab === "Memory" && (
            <section className="flex flex-col gap-2.5 p-3">
              <div className="flex items-center justify-between gap-1.5">
                <h3 className="font-mono text-[10.5px] font-semibold tracking-[0.14em] text-amber">
                  MEMORY GRAPH
                </h3>
                <button
                  type="button"
                  onClick={() => setAddingMem((v) => !v)}
                  className="rounded-[6px] border border-amber/35 bg-amber/10 px-2 py-0.5 text-[10.5px] font-semibold text-amber2 hover:bg-amber/15"
                >
                  {addingMem ? "Cancel" : "+ Remember"}
                </button>
              </div>

              <p className="text-[11px] leading-snug text-faint">
                Shared across every agent, thread, and handoff. Linked to files & visible in the Project Graph.
              </p>

              {/* Scope pills */}
              <div className="flex items-center gap-1 rounded-[7px] border border-line bg-panel2 p-0.5 text-[10.5px]">
                {([
                  ["all", `All (${memories.length})`],
                  ["context", `Context (${contextCount})`],
                  ["long-term", `Long-term (${longTermCount})`],
                ] as [MemScopeFilter, string][]).map(([id, label]) => (
                  <button
                    key={id}
                    type="button"
                    onClick={() => setMemScope(id)}
                    className={`flex-1 rounded-[5px] px-1.5 py-1 font-medium transition-colors ${
                      memScope === id ? "bg-panel text-ink shadow-sm" : "text-muted hover:text-ink"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>

              {addingMem && (
                <div className="rounded-[9px] border border-amber/35 bg-panel2 p-2.5">
                  <div className="mb-1.5 flex gap-1.5">
                    <select
                      value={newScope}
                      onChange={(e) => setNewScope(e.target.value as "context" | "long-term")}
                      className="flex-1 rounded-[6px] border border-line bg-panel px-1.5 py-1 text-[11px] text-ink outline-none"
                    >
                      <option value="context">Context (active session)</option>
                      <option value="long-term">Long-term (project rule)</option>
                    </select>
                    <select
                      value={newKind}
                      onChange={(e) => setNewKind(e.target.value as "decision" | "fact" | "pitfall" | "task")}
                      className="flex-1 rounded-[6px] border border-line bg-panel px-1.5 py-1 text-[11px] text-ink outline-none"
                    >
                      <option value="decision">Decision</option>
                      <option value="fact">Fact</option>
                      <option value="pitfall">Pitfall</option>
                      <option value="task">Task</option>
                    </select>
                  </div>
                  <input
                    value={newTitle}
                    onChange={(e) => setNewTitle(e.target.value)}
                    placeholder="Short title (e.g. Never skip pre-run snapshot)"
                    className="mb-1.5 w-full rounded-[6px] border border-line bg-panel px-2 py-1 text-[11.5px] text-ink outline-none placeholder:text-faint focus:border-amber/40"
                  />
                  <textarea
                    value={newContent}
                    onChange={(e) => setNewContent(e.target.value)}
                    rows={3}
                    placeholder="What should every agent know or avoid?"
                    className="mb-1.5 w-full resize-none rounded-[6px] border border-line bg-panel px-2 py-1 text-[11.5px] text-ink outline-none placeholder:text-faint focus:border-amber/40"
                  />
                  <input
                    value={newFiles}
                    onChange={(e) => setNewFiles(e.target.value)}
                    placeholder="Linked files (comma-separated, optional)"
                    className="mb-2 w-full rounded-[6px] border border-line bg-panel px-2 py-1 font-mono text-[10.5px] text-muted outline-none placeholder:text-faint focus:border-amber/40"
                  />
                  <div className="flex items-center justify-between gap-2">
                    <label className="flex items-center gap-1.5 text-[11px] text-muted">
                      <input
                        type="checkbox"
                        checked={newPinned}
                        onChange={(e) => setNewPinned(e.target.checked)}
                      />
                      Always inject into runs
                    </label>
                    <button
                      type="button"
                      disabled={memBusy || !newTitle.trim() || !newContent.trim()}
                      onClick={() => void handleSaveMemoryItem()}
                      className="rounded-[6px] bg-amber px-2.5 py-1 text-[11px] font-semibold text-amber-ink disabled:opacity-40"
                    >
                      {memBusy ? "Saving…" : "Save"}
                    </button>
                  </div>
                </div>
              )}

              {memories.length > 3 && (
                <input
                  value={memQ}
                  onChange={(e) => setMemQ(e.target.value)}
                  placeholder="Filter memories or linked files…"
                  className="w-full rounded-[7px] border border-line bg-panel2 px-2 py-1 text-[11.5px] text-ink outline-none placeholder:text-faint focus:border-amber/40"
                />
              )}

              <div className="flex flex-col gap-1.5">
                {filteredMemories.map((m) => (
                  <div
                    key={m.id}
                    className="rounded-[8px] border border-line bg-panel2/75 p-2 text-[11.5px]"
                  >
                    <div className="flex items-start gap-1.5">
                      <span
                        className={`mt-0.5 flex-none rounded px-1 py-0.5 font-mono text-[9px] uppercase ${
                          m.scope === "context"
                            ? "bg-blue/15 text-blue"
                            : m.kind === "pitfall"
                              ? "bg-red/15 text-red"
                              : "bg-amber/15 text-amber2"
                        }`}
                      >
                        {m.kind}
                      </span>
                      <div className="min-w-0 flex-1 font-semibold leading-snug text-ink">
                        {m.title}
                      </div>
                      <button
                        type="button"
                        onClick={() => void handleTogglePin(m)}
                        title={m.pinned ? "Pinned to every run (click to unpin)" : "Pin to every run"}
                        className={`flex-none text-[10px] ${m.pinned ? "text-amber2" : "text-faint hover:text-ink"}`}
                      >
                        {m.pinned ? "★" : "☆"}
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleDeleteMemory(m.id)}
                        title="Delete memory"
                        className="flex-none text-faint hover:text-red"
                      >
                        <Icon d={ICONS.x} size={11} />
                      </button>
                    </div>
                    <p className="mt-1 whitespace-pre-wrap text-[11px] leading-relaxed text-muted">
                      {m.content}
                    </p>
                    {(m.files.length > 0 || m.threads.length > 0) && (
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {m.files.map((f) => (
                          <button
                            key={f}
                            type="button"
                            onClick={() => {
                              const abs = projectCwd && !f.startsWith("/") ? `${projectCwd.replace(/\/$/, "")}/${f}` : f;
                              onOpenFile(abs);
                            }}
                            className="rounded border border-line bg-panel px-1.5 py-0.5 font-mono text-[9.5px] text-blue hover:border-blue/40"
                          >
                            {f}
                          </button>
                        ))}
                        {m.threads.map((t) => (
                          <button
                            key={t}
                            type="button"
                            onClick={() => onOpenThread(t)}
                            className="rounded border border-line bg-panel px-1.5 py-0.5 font-mono text-[9.5px] text-amber2 hover:border-amber/40"
                          >
                            thread:{t.slice(0, 6)}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                ))}
                {filteredMemories.length === 0 && !addingMem && (
                  <div className="rounded-[8px] border border-dashed border-line bg-panel2/40 p-3 text-[11.5px] leading-relaxed text-faint">
                    No {memScope === "all" ? "" : `${memScope} `}memories yet. Click <b className="text-ink">+ Remember</b> or let agents save decisions & handoffs via <code className="font-mono text-ink">codeveen_memory</code>.
                  </div>
                )}
              </div>

              {/* Collapsible CODEVEEN.md & Notes */}
              <div className="mt-1 border-t border-line pt-2">
                <button
                  type="button"
                  onClick={() => setShowMarkdown((v) => !v)}
                  className="flex w-full items-center justify-between py-1 text-left font-mono text-[10px] font-semibold tracking-[0.12em] text-muted hover:text-ink"
                >
                  <span>CODEVEEN.MD (AUTO-SYNCED)</span>
                  <span>{showMarkdown ? "▾" : "▸"}</span>
                </button>
                {showMarkdown && (
                  <div className="mt-1.5 flex flex-col gap-1.5">
                    {memExists === false ? (
                      <button
                        type="button"
                        disabled={memSaving}
                        onClick={() => void saveMarkdown(MEMORY_STARTER)}
                        className="rounded-[7px] bg-amber px-2.5 py-1 text-[11px] font-semibold text-amber-ink"
                      >
                        Create CODEVEEN.md
                      </button>
                    ) : (
                      <>
                        <div className="flex items-center justify-end gap-2">
                          {memText !== memSaved && (
                            <button
                              type="button"
                              disabled={memSaving}
                              onClick={() => void saveMarkdown()}
                              className="rounded-[5px] bg-amber px-2 py-0.5 text-[10.5px] font-semibold text-amber-ink"
                            >
                              {memSaving ? "Saving…" : "Save"}
                            </button>
                          )}
                          {memPath && (
                            <button type="button" onClick={() => onOpenFile(memPath)} className="text-[10.5px] text-amber2 hover:underline">
                              Open in editor
                            </button>
                          )}
                        </div>
                        <textarea
                          value={memText}
                          onChange={(e) => setMemText(e.target.value)}
                          rows={8}
                          className="w-full resize-y rounded-[8px] border border-line bg-code-bg p-2 font-mono text-[11px] leading-relaxed text-ink outline-none focus:border-amber/40"
                        />
                      </>
                    )}
                  </div>
                )}

                <button
                  type="button"
                  onClick={() => setShowNotes((v) => !v)}
                  className="mt-1 flex w-full items-center justify-between py-1 text-left font-mono text-[10px] font-semibold tracking-[0.12em] text-muted hover:text-ink"
                >
                  <span>WORKSPACE NOTES ({notes.length})</span>
                  <span>{showNotes ? "▾" : "▸"}</span>
                </button>
                {showNotes && (
                  <div className="mt-1 flex flex-col gap-0.5">
                    {notes.slice(0, 20).map((n) => (
                      <button
                        type="button"
                        key={n.path}
                        onClick={() => onOpenFile(n.path)}
                        className="flex w-full items-center gap-2 rounded-[6px] px-2 py-1 text-left text-[11.5px] text-muted hover:bg-panel2 hover:text-ink"
                      >
                        <Icon d={ICONS.file} size={11} />
                        <span className="truncate">{n.rel}</span>
                      </button>
                    ))}
                    {notes.length === 0 && (
                      <div className="py-1 text-[11px] text-faint">No markdown notes found.</div>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}

          {tab === "Inspect" && (
            <section className="p-3">
              {/* Compact segmented switcher: Graph | Runs | Providers */}
              <div className="mb-3 flex items-center gap-1 rounded-[7px] border border-line bg-panel2 p-0.5 text-[10.5px]">
                {(["Graph", "Runs", "Providers"] as InspectMode[]).map((m) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setInspectMode(m)}
                    className={`flex-1 rounded-[5px] px-2 py-1 font-medium transition-colors ${
                      inspectMode === m ? "bg-panel text-ink shadow-sm" : "text-muted hover:text-ink"
                    }`}
                  >
                    {m}
                  </button>
                ))}
              </div>

              {inspectMode === "Graph" && (
                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="font-mono text-[10.5px] font-semibold tracking-[0.14em] text-amber">
                      PROJECT GRAPH
                    </h3>
                    <button type="button" onClick={onOpenGraph} className="text-[11px] text-amber2 hover:underline">
                      Full graph
                    </button>
                  </div>
                  <div className="bg-dot-matrix overflow-hidden rounded-[9px] border border-line bg-code-bg">
                    {graph && graph.nodes.length > 0 ? (
                      <Suspense fallback={<div className="grid h-[196px] place-items-center text-[11.5px] text-faint">Loading graph…</div>}>
                        <GraphCanvas
                          data={graph}
                          width={Math.max(200, width - 24)}
                          height={196}
                          selected={null}
                          localOnly={false}
                          mini
                          onSelect={onOpenNode}
                        />
                      </Suspense>
                    ) : (
                      <div className="grid h-[196px] place-items-center px-4 text-center text-[11.5px] text-faint">
                        <div>
                          <div>{graph ? "No import or link edges detected yet." : "Building workspace graph…"}</div>
                          {onLoadGraph && (
                            <button
                              type="button"
                              onClick={onLoadGraph}
                              className="mt-2 rounded-[6px] border border-line bg-panel2 px-2 py-1 text-[11px] text-muted hover:text-ink"
                            >
                              Refresh graph
                            </button>
                          )}
                        </div>
                      </div>
                    )}
                  </div>
                  <div className="mt-2 flex flex-wrap items-center gap-2 text-[10px] text-muted">
                    <span><i className="mr-1 inline-block h-2 w-2 rounded-full bg-blue" />files</span>
                    <span><i className="mr-1 inline-block h-2 w-2 rounded-full bg-amber" />threads</span>
                    <span><i className="mr-1 inline-block h-2 w-2 rounded-full bg-green" />notes</span>
                    <span><i className="mr-1 inline-block h-2 w-2 rounded-full bg-purple-400" />memory</span>
                    {graph && (
                      <span className="ml-auto font-mono text-[10px] text-faint">
                        {graph.nodes.length}n · {graph.edges.length}e
                      </span>
                    )}
                  </div>
                </div>
              )}

              {inspectMode === "Runs" && (
                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="font-mono text-[10.5px] font-semibold tracking-[0.14em] text-amber">
                      RECENT RUNS
                    </h3>
                    <button type="button" onClick={onOpenRuns} className="text-[11px] text-amber2 hover:underline">
                      All runs
                    </button>
                  </div>
                  {recentRuns.map((r) => {
                    const active = ["queued", "running", "streaming", "cancelling"].includes(r.status);
                    const failed = ["failed", "interrupted"].includes(r.status);
                    return (
                      <div key={r.run_id} className="flex items-center gap-1.5 border-b border-line/40 py-1.5 text-[11.5px] text-muted last:border-b-0">
                        <span className={r.status === "done" ? "text-green" : failed ? "text-red" : active ? "text-amber2" : "text-muted"}>
                          <Icon
                            d={r.status === "done" ? ICONS.check : failed ? ICONS.warn : active ? ICONS.runs : ICONS.clock}
                            size={13}
                          />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="truncate text-ink">{firstLine(r.prompt, 36)}</div>
                          <div className="truncate text-[10px] text-faint">{r.provider} · {r.status}</div>
                        </div>
                        {active ? (
                          <button
                            type="button"
                            onClick={() => void runsStore.cancel(r.run_id)}
                            className="rounded border border-red/40 px-1.5 py-0.5 text-[10px] text-red"
                          >
                            Stop
                          </button>
                        ) : (
                          <div className="flex items-center gap-1">
                            {api.isTauri && (
                              <button
                                type="button"
                                disabled={undoBusy === r.run_id}
                                onClick={() => void handleUndoRun(r.run_id)}
                                title="Restore workspace to the pre-run snapshot for this run"
                                className="rounded border border-amber/35 bg-amber/10 px-1.5 py-0.5 text-[10px] font-medium text-amber2 hover:bg-amber/15 disabled:opacity-40"
                              >
                                {undoBusy === r.run_id ? "…" : "Undo"}
                              </button>
                            )}
                            {r.thread_root && (
                              <button
                                type="button"
                                onClick={() => onOpenThread(r.thread_root!)}
                                className="rounded border border-line px-1.5 py-0.5 text-[10px] text-faint hover:text-ink"
                              >
                                Open
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    );
                  })}
                  {recentRuns.length === 0 && (
                    <div className="py-2 text-[12px] text-faint">No runs recorded yet.</div>
                  )}
                </div>
              )}

              {inspectMode === "Providers" && (
                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <h3 className="font-mono text-[10.5px] font-semibold tracking-[0.14em] text-amber">PROVIDERS</h3>
                    <button type="button" onClick={onOpenProviders} className="text-[11px] text-amber2 hover:underline">
                      Manage
                    </button>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    {providers.map((p) => {
                      const a = authMap[p.id];
                      const isReady = p.connected;
                      const dot = p.connected
                        ? "bg-green"
                        : a?.state === "authenticated" || a?.state === "reachable"
                          ? "bg-amber"
                          : a?.state === "not-authenticated"
                            ? "border border-red/80 bg-transparent"
                            : a?.state === "unreachable"
                              ? "bg-red"
                              : "bg-faint";
                      return (
                        <button
                          type="button"
                          key={p.id}
                          onClick={onOpenProviders}
                          className="flex items-center gap-2 rounded-[8px] border border-line bg-panel2/70 px-2.5 py-2 text-left transition-colors hover:border-amber/35 hover:bg-panel2"
                        >
                          <span className={`h-2 w-2 flex-none rounded-full ${dot}`} />
                          <div className="min-w-0 flex-1">
                            <div className="truncate text-[12px] font-semibold text-ink">{p.name}</div>
                            <div className="truncate text-[10.5px] text-faint">
                              {a?.detail || p.detail}
                            </div>
                          </div>
                          <span className={`flex-none rounded px-1.5 py-0.5 text-[9.5px] ${isReady ? "bg-green/10 text-green" : "bg-panel3 text-faint"}`}>
                            {p.kind === "model-endpoint" ? "API" : p.kind}
                          </span>
                        </button>
                      );
                    })}
                    {providers.length === 0 && (
                      <div className="py-2 text-[12px] text-faint">No providers loaded yet.</div>
                    )}
                  </div>
                </div>
              )}
            </section>
          )}
        </div>
      </aside>
    </div>
  );
}
