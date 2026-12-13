// Runs board — unified execution ledger backed by Rust runs.rs.
// Surfaces three tabs: Board (active + filtered history), Cost Ledger
// (honest per-provider/day spend + CSV export), and Compare (×2 side-by-side
// run diff & proof verdict).
import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { openBillingSettings, useLicense } from "../../services/license";
import { runsStore, type RunView } from "../../services/runsStore";
import * as api from "../../services/tauri";
import { firstLine } from "../../shared/format";
import { ICONS, Icon } from "../../shared/icons";
import { toast } from "../../shared/toast";
import type { CheckResult, RunEvent } from "../../shared/types";
import { buildLedger, ledgerToCsv, parseUsageTokens } from "./ledger";

type StatusFilter = "all" | "active" | "failed" | "done";
type RunsTab = "board" | "ledger" | "compare";

function elapsed(r: RunView): string {
  const start = new Date(r.created_at).getTime();
  const end = r.finished_at ? new Date(r.finished_at).getTime() : Date.now();
  const s = Math.max(0, Math.round((end - start) / 1000));
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

function gateBadge(r: RunView): { text: string; cls: string } | null {
  if (r.status !== "done") return null;
  switch (r.gate_status) {
    case "passed": return { text: "✓ checks passed", cls: "border-green/35 bg-green/10 text-green" };
    case "failed": return { text: "⚠ checks failed", cls: "border-amber/50 bg-amber/15 text-amber2" };
    case "pending": return { text: "checks pending…", cls: "border-line bg-panel2 text-muted" };
    case "skipped": return { text: "checks skipped", cls: "border-line bg-panel2 text-faint" };
    default: return null;
  }
}

function RunCard({
  r,
  onOpenThread,
  onPickCompare,
}: {
  r: RunView;
  onOpenThread: (rootId: string) => void;
  onPickCompare?: (runId: string) => void;
}) {
  const active = ["queued", "running", "streaming", "cancelling", "awaiting_approval", "awaiting_input"].includes(r.status);
  const paused = r.status === "awaiting_approval" || r.status === "awaiting_input";
  const failed = ["failed", "interrupted"].includes(r.status);
  const gateFailed = r.status === "done" && r.gate_status === "failed";
  const badge = gateBadge(r);
  const tail = (r.liveOutput || r.output || "").trim().split("\n").slice(-3).join("\n");
  const [traceOpen, setTraceOpen] = useState(false);
  const [gateOpen, setGateOpen] = useState(false);
  const [gateBusy, setGateBusy] = useState(false);
  const [events, setEvents] = useState<RunEvent[] | null>(null);
  const [escalated, setEscalated] = useState<string>("");

  useEffect(() => {
    if (!(gateFailed || failed)) return;
    let live = true;
    void api.runsEvents(r.run_id).then((evs) => {
      const esc = evs.find((e) => e.kind === "escalated");
      if (live && esc) {
        const pl = esc.payload as { to_provider?: string; reason?: string };
        setEscalated(`escalated → ${pl.to_provider ?? "next model"}: ${String(pl.reason ?? "").slice(0, 80)}`);
      }
    }).catch(() => {});
    return () => { live = false; };
  }, [gateFailed, failed, r.run_id]);

  const escalatedFrom = (() => {
    const m = r.prompt.match(/previous model \(([^)]+)\) failed/);
    return m ? `escalated from ${m[1]}` : "";
  })();

  let gateSteps: { name: string; ok: boolean; output: string; duration_ms: number }[] = [];
  try {
    if (r.gate_json) gateSteps = (JSON.parse(r.gate_json) as CheckResult).steps ?? [];
  } catch { gateSteps = []; }

  const rerunGate = async () => {
    setGateBusy(true);
    try {
      await api.runsGate(r.run_id);
      await runsStore.refreshHistory();
    } catch { /* gate errors surface via refreshed record */ }
    setGateBusy(false);
  };

  const toggleTrace = async () => {
    const next = !traceOpen;
    setTraceOpen(next);
    if (next && !events) {
      setEvents(await api.runsEvents(r.run_id, 0).catch(() => []));
    }
  };

  return (
    <div
      className={`rounded-[10px] border px-3.5 py-3 transition-colors ${
        failed
          ? "border-red/35 bg-red/5"
          : gateFailed
            ? "border-amber/45 bg-amber/5"
            : active
              ? "border-amber/35 bg-panel"
              : "border-line bg-panel hover:border-line2"
      }`}
    >
      <div className="flex items-center gap-2">
        <span className={r.status === "done" ? "text-green" : failed ? "text-red" : "text-amber2"}>
          <Icon d={r.status === "done" ? ICONS.check : failed ? ICONS.warn : ICONS.runs} size={14} />
        </span>
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-semibold text-ink">
          {firstLine(r.prompt, 84)}
        </span>
        <span
          className={`flex-none rounded-[5px] border px-1.5 py-px text-[10px] font-medium ${
            paused
              ? "border-amber/50 bg-amber/10 text-amber2"
              : failed
                ? "border-red/35 bg-red/10 text-red"
                : r.status === "done"
                  ? "border-green/30 bg-green/10 text-green"
                  : "border-line text-muted"
          }`}
        >
          {r.status === "awaiting_approval"
            ? "needs approval"
            : r.status === "awaiting_input"
              ? "needs answer"
              : r.status}
        </span>
      </div>

      <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-[11px] text-faint">
        <span className="font-medium text-muted">{r.provider}{r.model ? ` · ${r.model}` : ""}</span>
        <span>· {elapsed(r)}</span>
        <span>· {r.permission_mode}</span>
        {r.run_mode === "plan" && (
          <span className="rounded border border-violet/35 bg-violet/10 px-1 py-px text-[9.5px] text-violet">
            plan
          </span>
        )}
        {r.cost_usd !== null && r.cost_usd !== undefined && (
          <span className="font-mono text-muted">
            · ${r.cost_usd.toFixed(r.cost_usd < 0.01 ? 4 : 2)}
          </span>
        )}
        {r.exit_code != null && r.exit_code !== 0 && <span className="text-red">· exit {r.exit_code}</span>}
        {badge && (
          <span className={`rounded-[5px] border px-1.5 py-px text-[9.5px] font-semibold ${badge.cls}`}>
            {badge.text}
          </span>
        )}
        {escalated && (
          <span className="rounded-[5px] border border-amber/45 bg-amber/10 px-1.5 py-px text-[9.5px] font-semibold text-amber2" title={escalated}>
            {escalated}
          </span>
        )}
        {escalatedFrom && (
          <span className="rounded-[5px] border border-amber/45 bg-amber/10 px-1.5 py-px text-[9.5px] font-semibold text-amber2">
            {escalatedFrom}
          </span>
        )}
      </div>

      {r.error && (
        <div className="mt-1.5 text-[11.5px] text-red">
          {r.error.code}: {r.error.message}
        </div>
      )}

      {tail && (
        <pre className="mt-2 max-h-[68px] overflow-hidden whitespace-pre-wrap rounded-[7px] border border-line/60 bg-code-bg px-2.5 py-1.5 font-mono text-[10.5px] leading-relaxed text-muted">
          {tail.slice(-360)}
        </pre>
      )}

      {r.status === "done" && gateSteps.length > 0 && (
        <div className="mt-2">
          <button
            type="button"
            onClick={() => setGateOpen(!gateOpen)}
            className="text-[11px] font-semibold text-muted hover:text-ink"
          >
            {gateOpen ? "▾" : "▸"} Proof gate — {gateSteps.filter((x) => x.ok).length}/{gateSteps.length} checks passed
          </button>
          {gateOpen && (
            <div className="mt-1.5 flex flex-col gap-1">
              {gateSteps.map((st) => (
                <div key={st.name} className={`rounded-[7px] border px-2 py-1.5 ${st.ok ? "border-green/25 bg-green/5" : "border-amber/40 bg-amber/5"}`}>
                  <div className="text-[11.5px]">
                    <span className={st.ok ? "text-green" : "text-amber2"}>{st.ok ? "✓" : "✗"}</span> {st.name} · {(st.duration_ms / 1000).toFixed(1)}s
                  </div>
                  {!st.ok && (
                    <pre className="mt-1 max-h-[120px] overflow-auto whitespace-pre-wrap rounded-[6px] bg-code-bg px-2 py-1.5 font-mono text-[10.5px] text-amber2">
                      {st.output.slice(-1500)}
                    </pre>
                  )}
                  {st.ok && /proof attached/i.test(st.name) && (
                    <div className="mt-0.5 whitespace-pre-wrap font-mono text-[10.5px] text-muted">{st.output}</div>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {traceOpen && (
        <div className="mt-2 max-h-[180px] overflow-y-auto rounded-[7px] border border-line bg-code-bg p-2 font-mono text-[10px]">
          {events === null ? (
            <div className="text-faint">Loading trace…</div>
          ) : events.length === 0 ? (
            <div className="text-faint">No events recorded.</div>
          ) : (
            events.map((ev) => (
              <div key={ev.seq} className="flex gap-2 py-0.5 text-muted">
                <span className="flex-none text-faint">#{ev.seq}</span>
                <span className="flex-none text-amber2">{ev.kind}</span>
                <span className="min-w-0 flex-1 truncate text-faint">
                  {ev.kind === "output"
                    ? String(ev.payload?.text ?? "").replace(/\s+/g, " ").slice(0, 100)
                    : JSON.stringify(ev.payload)}
                </span>
              </div>
            ))
          )}
        </div>
      )}

      <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
        {active && (
          <button
            type="button"
            onClick={() => void runsStore.cancel(r.run_id)}
            disabled={r.status === "cancelling"}
            className="rounded-[6px] border border-red/40 bg-red/10 px-2 py-0.5 text-[11px] font-semibold text-red disabled:opacity-50"
          >
            Cancel
          </button>
        )}
        {(failed || r.status === "cancelled" || gateFailed) && (
          <button
            type="button"
            onClick={() => void runsStore.retry(r.run_id)}
            className="rounded-[6px] border border-line bg-panel2 px-2 py-0.5 text-[11px] font-semibold text-muted hover:text-ink"
          >
            Retry
          </button>
        )}
        {r.status === "done" && (
          <button
            type="button"
            onClick={() => void rerunGate()}
            disabled={gateBusy}
            className="rounded-[6px] border border-line bg-panel2 px-2 py-0.5 text-[11px] font-semibold text-muted hover:text-ink disabled:opacity-50"
          >
            {gateBusy ? "Checking…" : "Re-run gate"}
          </button>
        )}
        {!active && api.isTauri && (
          <button
            type="button"
            onClick={async () => {
              try {
                const res = await api.safetyUndoRun(r.run_id, r.cwd || null);
                toast.info(`Undo: restored ${res.restored_files} · removed ${res.removed_new_files} new`);
              } catch (e) {
                toast.error(`Undo failed: ${String(e)}`);
              }
            }}
            title="Restore modified, deleted, untracked & .env files from this run's pre-run snapshot"
            className="rounded-[6px] border border-amber/35 bg-amber/10 px-2 py-0.5 text-[11px] font-semibold text-amber2 hover:bg-amber/15"
          >
            ↺ Undo run
          </button>
        )}
        {api.isTauri && (
          <button
            type="button"
            onClick={async () => {
              try {
                const receipt = await api.safetyVerifyReceipt(r.cwd || null, null);
                const msg = `${receipt.passed_tests}/${receipt.total_tests} tests · ${receipt.changed_files.length} changed · ${receipt.status}`;
                if (receipt.passed) toast.info(`Verify passed — ${msg}`);
                else toast.error(`Verify failed — ${msg}`);
              } catch (e) {
                toast.error(`Verify failed: ${String(e)}`);
              }
            }}
            title="Run the project's real test/check command and attach a receipt (not agent claims)"
            className="rounded-[6px] border border-green/35 bg-green/10 px-2 py-0.5 text-[11px] font-semibold text-green hover:bg-green/15"
          >
            Verify
          </button>
        )}
        {r.thread_root && (
          <button
            type="button"
            onClick={() => onOpenThread(r.thread_root!)}
            className="rounded-[6px] border border-line bg-panel2 px-2 py-0.5 text-[11px] font-semibold text-muted hover:text-ink"
          >
            Open thread
          </button>
        )}
        {onPickCompare && (
          <button
            type="button"
            onClick={() => onPickCompare(r.run_id)}
            className="rounded-[6px] border border-line bg-panel2 px-2 py-0.5 text-[11px] font-medium text-muted hover:text-ink"
          >
            Compare
          </button>
        )}
        <button
          type="button"
          onClick={() => void toggleTrace()}
          className="ml-auto rounded-[6px] border border-line bg-panel2 px-2 py-0.5 text-[11px] text-faint hover:text-ink"
        >
          {traceOpen ? "Hide trace" : `Trace (${r.lastSeq || r.last_seq})`}
        </button>
      </div>
    </div>
  );
}

export function RunsView({
  checks,
  checksRunning,
  onRunChecks,
  onOpenThread,
}: {
  checks: CheckResult | null;
  checksRunning: boolean;
  onRunChecks: () => void;
  onOpenThread: (rootId: string) => void;
}) {
  const state = useSyncExternalStore(runsStore.subscribe, runsStore.getSnapshot);
  const license = useLicense();
  const [tab, setTab] = useState<RunsTab>("board");
  const [providerFilter, setProviderFilter] = useState("all");
  const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
  const [query, setQuery] = useState("");
  const [compareA, setCompareA] = useState<string>("");
  const [compareB, setCompareB] = useState<string>("");

  useEffect(() => {
    void runsStore.init();
    void runsStore.refreshHistory();
  }, []);

  const anyGatePending = [...state.runs.values()].some((r) => r.status === "done" && r.gate_status === "pending");
  useEffect(() => {
    if (!anyGatePending) return;
    const t = setInterval(() => { void runsStore.refreshHistory(); }, 3000);
    return () => clearInterval(t);
  }, [anyGatePending]);

  const allRuns = useMemo(
    () => [...state.runs.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)),
    [state.runs],
  );
  const providers = useMemo(
    () => ["all", ...new Set(allRuns.map((r) => r.provider))],
    [allRuns],
  );

  const isRunActive = (r: RunView) =>
    ["queued", "running", "streaming", "cancelling", "awaiting_approval", "awaiting_input"].includes(r.status);
  const isRunFailed = (r: RunView) => ["failed", "interrupted", "cancelled"].includes(r.status);

  const stats = useMemo(() => {
    let active = 0;
    let done = 0;
    let failed = 0;
    let totalUsd = 0;
    for (const r of allRuns) {
      if (isRunActive(r)) active++;
      else if (r.status === "done") done++;
      else if (isRunFailed(r)) failed++;
      if (typeof r.cost_usd === "number") totalUsd += r.cost_usd;
    }
    return { active, done, failed, totalUsd };
  }, [allRuns]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allRuns.filter((r) => {
      if (providerFilter !== "all" && r.provider !== providerFilter) return false;
      if (statusFilter === "active" && !isRunActive(r)) return false;
      if (statusFilter === "failed" && !isRunFailed(r)) return false;
      if (statusFilter === "done" && r.status !== "done") return false;
      if (q && !r.prompt.toLowerCase().includes(q) && !r.provider.toLowerCase().includes(q)) return false;
      return true;
    });
  }, [allRuns, providerFilter, statusFilter, query]);

  const activeRuns = filtered.filter(isRunActive);
  const historyRuns = filtered.filter((r) => !isRunActive(r)).slice(0, 60);
  const ledger = useMemo(() => buildLedger(allRuns), [allRuns]);

  const pickForCompare = (runId: string) => {
    if (!compareA || compareA === runId) setCompareA(runId);
    else setCompareB(runId);
    setTab("compare");
  };

  const runA = allRuns.find((r) => r.run_id === compareA) ?? allRuns[0] ?? null;
  const runB = allRuns.find((r) => r.run_id === compareB) ?? allRuns[1] ?? null;

  const exportCsv = async () => {
    if (!license.isPro) {
      toast.info("Cost Ledger CSV export is included in CodeVeen Pro.");
      openBillingSettings();
      return;
    }
    const csv = ledgerToCsv(allRuns);
    const ok = await api.copyText(csv);
    if (ok) toast.info(`Copied ${allRuns.length} run records as CSV to clipboard.`);
    else toast.error("Could not copy CSV to clipboard.");
  };

  const exportCompareMd = async () => {
    if (!license.isPro) {
      toast.info("Exporting Run Compare reports is included in CodeVeen Pro.");
      openBillingSettings();
      return;
    }
    if (!runA || !runB) return;
    const md = [
      `# CodeVeen Run Compare`,
      ``,
      `| Metric | Run A (${runA.provider}) | Run B (${runB.provider}) |`,
      `| --- | --- | --- |`,
      `| Model | ${runA.model || "default"} | ${runB.model || "default"} |`,
      `| Status | ${runA.status} | ${runB.status} |`,
      `| Proof gate | ${runA.gate_status} | ${runB.gate_status} |`,
      `| Elapsed | ${elapsed(runA)} | ${elapsed(runB)} |`,
      `| Cost | ${runA.cost_usd != null ? `$${runA.cost_usd.toFixed(4)}` : runA.cost_kind} | ${runB.cost_usd != null ? `$${runB.cost_usd.toFixed(4)}` : runB.cost_kind} |`,
    ].join("\n");
    const ok = await api.copyText(md);
    if (ok) toast.info("Copied comparison table as Markdown.");
    else toast.error("Could not copy comparison.");
  };

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">
      <div className="flex h-[42px] flex-none items-center gap-2.5 border-b border-line bg-panel px-4">
        <span className="text-amber2"><Icon d={ICONS.runs} size={15} /></span>
        <h1 className="text-[13.5px] font-semibold">Runs</h1>
        <div className="ml-2 flex items-center gap-0.5 rounded-[7px] border border-line bg-panel2 p-0.5">
          {(
            [
              ["board", "Board"],
              ["ledger", "Cost Ledger"],
              ["compare", "Compare ×2"],
            ] as [RunsTab, string][]
          ).map(([id, label]) => (
            <button
              type="button"
              key={id}
              onClick={() => setTab(id)}
              className={`rounded-[5px] px-2 py-0.5 text-[11px] font-medium transition-colors ${
                tab === id ? "bg-amber/15 text-amber2" : "text-muted hover:text-ink"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="hidden items-center gap-2 text-[11px] text-faint xl:flex">
          <span className={stats.active > 0 ? "text-amber2" : ""}>{stats.active} active</span>
          <span>·</span>
          <span className="text-green">{stats.done} done</span>
          <span>·</span>
          <span className={stats.failed > 0 ? "text-red" : ""}>{stats.failed} failed</span>
          {stats.totalUsd > 0 && (
            <>
              <span>·</span>
              <span className="font-mono text-muted">${stats.totalUsd.toFixed(2)}</span>
            </>
          )}
        </div>
        <div className="ml-auto flex items-center gap-2">
          {tab === "board" && (
            <select
              value={providerFilter}
              onChange={(e) => setProviderFilter(e.target.value)}
              className="h-[28px] rounded-[7px] border border-line bg-panel2 px-2 text-[11.5px] text-ink outline-none focus:border-amber/40"
            >
              {providers.map((p) => (
                <option key={p} value={p}>{p === "all" ? "All providers" : p}</option>
              ))}
            </select>
          )}
          <button
            type="button"
            onClick={onRunChecks}
            disabled={checksRunning}
            className="flex h-[28px] items-center gap-1.5 rounded-[7px] border border-green/35 bg-green/10 px-2.5 text-[11.5px] font-semibold text-green hover:bg-green/15 disabled:opacity-50"
          >
            <Icon d={ICONS.play} size={11} />
            {checksRunning ? "Running…" : "Run checks"}
          </button>
        </div>
      </div>

      {/* Filter bar (Board tab only) */}
      {tab === "board" && (
      <div className="flex flex-wrap items-center gap-2 border-b border-line/60 bg-panel/60 px-4 py-2">
        <div className="flex items-center gap-1">
          {(
            [
              ["all", `All (${allRuns.length})`],
              ["active", `Active (${stats.active})`],
              ["done", `Done (${stats.done})`],
              ["failed", `Failed (${stats.failed})`],
            ] as [StatusFilter, string][]
          ).map(([id, label]) => (
            <button
              type="button"
              key={id}
              onClick={() => setStatusFilter(id)}
              className={`rounded-[6px] border px-2 py-0.5 text-[11px] font-medium transition-colors ${
                statusFilter === id
                  ? "border-amber/40 bg-amber/10 text-amber2"
                  : "border-transparent text-muted hover:bg-panel2 hover:text-ink"
              }`}
            >
              {label}
            </button>
          ))}
        </div>
        <div className="ml-auto flex w-full max-w-[260px] items-center gap-1.5 rounded-[7px] border border-line bg-panel2 px-2 focus-within:border-amber/40">
          <span className="text-faint"><Icon d={ICONS.search} size={12} /></span>
          <input
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="Filter runs by prompt or provider…"
            className="min-w-0 flex-1 bg-transparent py-1 text-[11.5px] text-ink outline-none placeholder:text-faint"
          />
        </div>
      </div>
      )}

      <div tabIndex={0} data-scroll data-testid="runs-scroll" className="min-h-0 flex-1 overflow-y-auto px-5 py-4 outline-none">
        <div className="mx-auto max-w-[1180px]">
          {state.error && (
            <div className="mb-4 rounded-[10px] border border-red/35 bg-red/5 px-3 py-2 text-[12.5px] text-red">
              {state.error}
            </div>
          )}

          {checks && tab === "board" && (
            <div className={`mb-4 rounded-[11px] border px-4 py-3 ${checks.ok ? "border-green/30 bg-green/5" : "border-red/40 bg-red/5"}`}>
              <div className="text-[13px] font-semibold">
                {checks.ok ? "✓ Checks passed" : "✗ Checks failed"} · {new Date(checks.ran_at).toLocaleTimeString([], { hour12: false })}
              </div>
              {checks.steps.map((s) => (
                <div key={s.name} className="mt-1 text-[12px] text-muted">
                  <span className={s.ok ? "text-green" : "text-red"}>{s.ok ? "✓" : "✗"}</span> {s.name} · {(s.duration_ms / 1000).toFixed(1)}s
                </div>
              ))}
            </div>
          )}

          {tab === "board" && (
            <>
              {activeRuns.length > 0 && (
                <div className="mb-5">
                  <div className="mb-2 flex items-center gap-2 text-[11px] font-bold tracking-[0.12em] text-amber2">
                    <span className="pulse-dot h-2 w-2 rounded-full bg-amber" />
                    ACTIVE RUNS ({activeRuns.length})
                  </div>
                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                    {activeRuns.map((r) => (
                      <RunCard key={r.run_id} r={r} onOpenThread={onOpenThread} onPickCompare={pickForCompare} />
                    ))}
                  </div>
                </div>
              )}

              <div>
                <div className="mb-2 text-[11px] font-bold tracking-[0.12em] text-faint">
                  HISTORY ({historyRuns.length})
                </div>
                {historyRuns.length > 0 ? (
                  <div className="grid grid-cols-1 gap-3 lg:grid-cols-2">
                    {historyRuns.map((r) => (
                      <RunCard key={r.run_id} r={r} onOpenThread={onOpenThread} onPickCompare={pickForCompare} />
                    ))}
                  </div>
                ) : (
                  <div className="rounded-[10px] border border-dashed border-line px-4 py-8 text-center text-[12.5px] text-faint">
                    {allRuns.length === 0
                      ? "No runs recorded yet. Send a message in Threads to start an agent run."
                      : "No runs match the current filters."}
                  </div>
                )}
              </div>
            </>
          )}

          {tab === "ledger" && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h2 className="text-[14px] font-semibold text-ink">Transparent Cost & Token Ledger</h2>
                  <p className="text-[11.5px] text-faint">
                    Zero black-box credits — reconciles directly with reported/estimated provider usage on disk.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => void exportCsv()}
                  className="inline-flex items-center gap-1.5 rounded-[7px] border border-amber/35 bg-amber/10 px-2.5 py-1.5 text-[11.5px] font-semibold text-amber2 hover:bg-amber/15"
                >
                  <Icon d={license.isPro ? ICONS.copy : ICONS.crown} size={12} />
                  {license.isPro ? "Copy CSV" : "Export CSV (Pro)"}
                </button>
              </div>

              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-[10px] border border-line bg-panel p-3.5">
                  <div className="text-[10.5px] uppercase tracking-[0.1em] text-faint">Known Spend</div>
                  <div className="mt-1 font-mono text-[20px] font-semibold text-ink">
                    ${ledger.knownUsd.toFixed(ledger.knownUsd < 1 ? 4 : 2)}
                  </div>
                </div>
                <div className="rounded-[10px] border border-line bg-panel p-3.5">
                  <div className="text-[10.5px] uppercase tracking-[0.1em] text-faint">Total Runs</div>
                  <div className="mt-1 font-mono text-[20px] font-semibold text-ink">{ledger.totalRuns}</div>
                </div>
                <div className="rounded-[10px] border border-line bg-panel p-3.5">
                  <div className="text-[10.5px] uppercase tracking-[0.1em] text-faint">Input Tokens</div>
                  <div className="mt-1 font-mono text-[20px] font-semibold text-ink">
                    {ledger.totalInputTokens > 0 ? ledger.totalInputTokens.toLocaleString() : "—"}
                  </div>
                </div>
                <div className="rounded-[10px] border border-line bg-panel p-3.5">
                  <div className="text-[10.5px] uppercase tracking-[0.1em] text-faint">Output Tokens</div>
                  <div className="mt-1 font-mono text-[20px] font-semibold text-ink">
                    {ledger.totalOutputTokens > 0 ? ledger.totalOutputTokens.toLocaleString() : "—"}
                  </div>
                </div>
              </div>

              {ledger.byDay.length > 0 && (
                <div className="rounded-[10px] border border-line bg-panel p-4">
                  <div className="mb-3 font-mono text-[10.5px] font-semibold uppercase tracking-[0.12em] text-amber">
                    Activity & Spend (Last 7 Active Days)
                  </div>
                  <div className="grid grid-cols-7 items-end gap-2">
                    {(() => {
                      const maxRuns = Math.max(1, ...ledger.byDay.map((d) => d.runs));
                      return ledger.byDay.map((d) => (
                        <div key={d.day} className="flex flex-col items-center gap-1">
                          <span className="font-mono text-[10px] text-faint">
                            {d.usd > 0 ? `$${d.usd.toFixed(2)}` : `${d.runs}r`}
                          </span>
                          <div className="flex h-[72px] w-full items-end rounded-[6px] bg-panel2 p-1">
                            <div
                              className="w-full rounded-[4px] bg-amber/70"
                              style={{ height: `${Math.max(12, Math.round((d.runs / maxRuns) * 100))}%` }}
                            />
                          </div>
                          <span className="font-mono text-[10px] text-muted">{d.day.slice(5)}</span>
                        </div>
                      ));
                    })()}
                  </div>
                </div>
              )}

              <div className="overflow-hidden rounded-[10px] border border-line bg-panel">
                <div className="border-b border-line px-4 py-2.5 font-mono text-[10.5px] font-semibold uppercase tracking-[0.12em] text-amber">
                  Breakdown by Provider
                </div>
                {ledger.byProvider.length === 0 ? (
                  <div className="px-4 py-6 text-center text-[12px] text-faint">
                    No runs recorded yet. Provider costs and tokens will appear here automatically.
                  </div>
                ) : (
                  <div className="divide-y divide-line/60">
                    {ledger.byProvider.map((p) => (
                      <div key={p.provider} className="flex flex-wrap items-center gap-3 px-4 py-2.5 text-[12px]">
                        <span className="min-w-[140px] font-semibold text-ink">{p.provider}</span>
                        <span className="text-muted">{p.runs} runs ({p.done} done · {p.failed} failed)</span>
                        <span className="font-mono text-[11px] text-faint">
                          {p.inputTokens + p.outputTokens > 0
                            ? `${(p.inputTokens + p.outputTokens).toLocaleString()} tok`
                            : "tokens not reported"}
                        </span>
                        <span className="ml-auto font-mono text-[12px] font-semibold text-ink">
                          {p.knownUsd > 0 ? `$${p.knownUsd.toFixed(p.knownUsd < 0.01 ? 4 : 2)}` : "plan / free"}
                        </span>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === "compare" && (
            <div className="flex flex-col gap-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <h2 className="text-[14px] font-semibold text-ink">Side-by-Side Run Compare (×2)</h2>
                  <p className="text-[11.5px] text-faint">
                    Compare two providers or prompts on observable facts: proof gates, speed, cost, and output.
                  </p>
                </div>
                {runA && runB && (
                  <button
                    type="button"
                    onClick={() => void exportCompareMd()}
                    className="inline-flex items-center gap-1.5 rounded-[7px] border border-amber/35 bg-amber/10 px-2.5 py-1.5 text-[11.5px] font-semibold text-amber2 hover:bg-amber/15"
                  >
                    <Icon d={license.isPro ? ICONS.copy : ICONS.crown} size={12} />
                    {license.isPro ? "Copy Markdown report" : "Export report (Pro)"}
                  </button>
                )}
              </div>

              {allRuns.length < 2 ? (
                <div className="rounded-[10px] border border-dashed border-line px-4 py-10 text-center text-[12.5px] text-faint">
                  Run at least 2 agent tasks (e.g. compare Claude vs Codex or Ollama on the same task) to compare results side by side.
                </div>
              ) : (
                <>
                  <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                    {[
                      { label: "Run A", val: runA?.run_id ?? "", set: setCompareA },
                      { label: "Run B", val: runB?.run_id ?? "", set: setCompareB },
                    ].map((slot) => (
                      <div key={slot.label} className="flex items-center gap-2 rounded-[9px] border border-line bg-panel px-3 py-2">
                        <span className="font-mono text-[11px] font-semibold text-amber2">{slot.label}</span>
                        <select
                          value={slot.val}
                          onChange={(e) => slot.set(e.target.value)}
                          className="min-w-0 flex-1 rounded-[6px] border border-line bg-panel2 px-2 py-1 text-[11.5px] text-ink outline-none"
                        >
                          {allRuns.map((r) => (
                            <option key={r.run_id} value={r.run_id}>
                              {r.provider} · {r.status} · {firstLine(r.prompt, 48)}
                            </option>
                          ))}
                        </select>
                      </div>
                    ))}
                  </div>

                  {runA && runB && (
                    <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                      {[runA, runB].map((r, idx) => {
                        const tok = parseUsageTokens(r.usage_json);
                        return (
                          <div key={`${r.run_id}-${idx}`} className="flex flex-col gap-2.5 rounded-[10px] border border-line bg-panel p-4">
                            <div className="flex items-center justify-between gap-2">
                              <span className="font-semibold text-ink">
                                {idx === 0 ? "Run A" : "Run B"} · {r.provider}
                                {r.model ? ` (${r.model})` : ""}
                              </span>
                              <span className={`rounded-[5px] border px-1.5 py-px text-[10px] font-semibold ${
                                r.gate_status === "passed"
                                  ? "border-green/35 bg-green/10 text-green"
                                  : r.status === "failed" || r.gate_status === "failed"
                                    ? "border-red/35 bg-red/10 text-red"
                                    : "border-line bg-panel2 text-muted"
                              }`}>
                                {r.status} · gate {r.gate_status}
                              </span>
                            </div>
                            <div className="flex flex-wrap gap-3 font-mono text-[11px] text-muted">
                              <span>time {elapsed(r)}</span>
                              <span>cost {r.cost_usd != null ? `$${r.cost_usd.toFixed(4)}` : r.cost_kind}</span>
                              {tok.input + tok.output > 0 && <span>{(tok.input + tok.output).toLocaleString()} tok</span>}
                            </div>
                            <div className="rounded-[7px] border border-line/60 bg-panel2 px-2.5 py-1.5 text-[11.5px] text-muted">
                              {firstLine(r.prompt, 120)}
                            </div>
                            <pre className="max-h-[320px] overflow-auto whitespace-pre-wrap rounded-[8px] border border-line bg-code-bg p-3 font-mono text-[11px] leading-relaxed text-ink">
                              {(r.liveOutput || r.output || "(no output captured)").slice(0, 6000)}
                            </pre>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </>
              )}
            </div>
          )}
        </div>
      </div>
    </section>
  );
}
