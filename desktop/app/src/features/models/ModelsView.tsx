// Models view — trust tiers earned by the Driving Test, per-task
// scores, and escalation fallback chain.
import { useCallback, useEffect, useState } from "react";
import * as api from "../../services/tauri";
import { ICONS, Icon } from "../../shared/icons";
import type { ChainEntry, DrivingRunInfo, ModelProfile } from "../../shared/types";
import { plainError, toast } from "../../shared/toast";

const TIER_LABEL: Record<string, string> = {
  "full-runs": "Full runs",
  "supervised-edit": "Supervised edits",
  "suggest-only": "Suggest-only",
};

const TIER_WHY: Record<string, string> = {
  "full-runs": "Can run edit tasks. The thread's permission mode still applies — a tier never loosens it.",
  "supervised-edit": "Can edit, but every edit run needs your approval first.",
  "suggest-only": "Cannot start edit runs. It can answer and propose changes. Run the Driving Test to earn a higher tier.",
};

function fmtCompactTimestamp(raw: string): string {
  const m = raw.match(/^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/);
  if (m) {
    const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
    if (!Number.isNaN(d.getTime())) {
      return d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
    }
  }
  const d = new Date(raw);
  return Number.isNaN(d.getTime())
    ? raw
    : d.toLocaleString(undefined, { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" });
}

function TierBadge({ tier }: { tier: string }) {
  const cls =
    tier === "full-runs"
      ? "border-green/35 bg-green/10 text-green"
      : tier === "supervised-edit"
        ? "border-amber/35 bg-amber/15 text-amber2"
        : "border-line bg-panel2 text-muted";
  return (
    <span className={`rounded-full border px-2 py-0.5 text-[10.5px] font-semibold ${cls}`}>
      {TIER_LABEL[tier] ?? tier}
    </span>
  );
}

export function ModelsView() {
  const [profiles, setProfiles] = useState<ModelProfile[]>([]);
  const [driving, setDriving] = useState<DrivingRunInfo[]>([]);
  const [chain, setChain] = useState<ChainEntry[]>([]);
  const [busy, setBusy] = useState<string>("");
  const [selected, setSelected] = useState<string>("");
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [overrideReason, setOverrideReason] = useState("");

  const load = useCallback(async () => {
    try {
      const [ps, ds, ch] = await Promise.all([
        api.directorProfilesList(),
        api.drivingResultsList(20),
        api.fallbackChainGet(),
      ]);
      setProfiles(ps);
      setDriving(ds);
      setChain(ch);
    } catch (e) {
      toast.error(plainError(e));
    }
  }, []);

  useEffect(() => { void load(); }, [load]);
  useEffect(() => {
    const t = setInterval(() => {
      if (driving.some((d) => d.status === "running")) void load();
    }, 4000);
    return () => clearInterval(t);
  }, [driving, load]);

  const latestFor = (p: ModelProfile) =>
    driving.find((d) => d.provider === p.provider && (d.model === p.model || !p.model));
  const sel = profiles.find((p) => `${p.provider}/${p.model}` === selected) ?? profiles[0];
  const selRun = sel ? latestFor(sel) : undefined;

  const runTest = async (p: ModelProfile) => {
    setBusy(`${p.provider}/${p.model}`);
    try {
      const id = await api.drivingTestRun(p.provider, p.model || undefined);
      toast.success(`Driving Test started for ${p.provider} (${id}). Ten real tasks on a scratch repo.`);
      await load();
    } catch (e) {
      toast.error(plainError(e));
    } finally {
      setBusy("");
    }
  };

  const override = async (tier: string) => {
    if (!sel) return;
    try {
      await api.trustTierOverride(sel.provider, sel.model, tier, overrideReason);
      setOverrideReason("");
      toast.success(`Tier for ${sel.provider} set to ${TIER_LABEL[tier]} (recorded in trust history).`);
      await load();
    } catch (e) {
      toast.error(plainError(e));
    }
  };

  const saveChain = async (next: ChainEntry[]) => {
    try {
      setChain(await api.fallbackChainSet(next));
    } catch (e) {
      toast.error(plainError(e));
    }
  };

  const fullCount = profiles.filter((p) => p.tier === "full-runs").length;
  const testedCount = profiles.filter((p) => p.last_score != null).length;

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg text-ink">
      <div className="flex h-[42px] flex-none items-center gap-2.5 border-b border-line bg-panel px-4">
        <span className="text-amber2"><Icon d={ICONS.models} size={15} /></span>
        <h1 className="text-[13.5px] font-semibold">Models &amp; trust tiers</h1>
        <span className="hidden text-[11.5px] text-faint md:inline">
          {profiles.length} models · {fullCount} full-runs · {testedCount} tested
        </span>
        <button
          type="button"
          onClick={() => void load()}
          className="ml-auto flex items-center gap-1.5 rounded-[7px] border border-line2 bg-panel3 px-2.5 py-1 text-[11px] font-semibold text-ink hover:bg-panel2"
        >
          <Icon d={ICONS.refresh} size={12} /> Refresh
        </button>
      </div>

      <div tabIndex={0} data-scroll className="min-h-0 flex-1 overflow-y-auto px-6 py-5 outline-none">
        <div className="mx-auto max-w-[960px]">
          <p className="max-w-[740px] text-[12.5px] leading-relaxed text-muted">
            Models earn their trust tier through the Driving Test — ten real coding &amp; safety tasks on a scratch repo,
            graded strictly by diffs, test exit codes, and event logs. Untested models stay Suggest-only until verified.
          </p>

          <div className="mt-4 grid gap-3">
            {profiles.map((p) => {
              const run = latestFor(p);
              const key = `${p.provider}/${p.model}`;
              const isSelected = sel && key === `${sel.provider}/${sel.model}`;
              const isExpanded = !!expanded[key];
              const passedTasks = run ? run.tasks.filter((t) => t.passed).length : 0;
              const totalTasks = run?.tasks.length ?? 0;
              const scorePct = p.last_score != null ? Math.max(0, Math.min(100, Math.round(p.last_score))) : null;

              return (
                <div
                  key={key}
                  className={`rounded-xl border bg-panel p-4 transition-colors ${
                    isSelected ? "border-amber/45" : "border-line hover:border-line2"
                  }`}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <button type="button" className="min-w-0 text-left" onClick={() => setSelected(key)}>
                      <span className="text-[13.5px] font-semibold text-ink">{p.provider}</span>
                      <span className="ml-2 font-mono text-[11.5px] text-faint">
                        {p.model || "default"} · {p.family} · {p.tool_dialect}
                        {p.context_window ? ` · ${(p.context_window / 1000).toFixed(0)}k ctx` : ""}
                      </span>
                    </button>
                    <TierBadge tier={p.tier} />
                    {p.tier_source === "manual-override" && (
                      <span className="rounded border border-line bg-panel2 px-1.5 py-px text-[10px] text-muted">
                        manual override
                      </span>
                    )}
                    {p.tier_source === "operator" && (
                      <span className="rounded border border-line bg-panel2 px-1.5 py-px text-[10px] text-muted">
                        operator bridge
                      </span>
                    )}
                    <span className="flex-1" />
                    {run?.status === "running" ? (
                      <span className="flex items-center gap-1.5 rounded-[7px] border border-amber/35 bg-amber/10 px-2.5 py-1 text-[11.5px] font-medium text-amber2">
                        <span className="pulse-dot h-2 w-2 rounded-full bg-amber" />
                        Testing… {totalTasks}/10
                      </span>
                    ) : (
                      <button
                        type="button"
                        disabled={busy === key}
                        onClick={() => void runTest(p)}
                        className="rounded-[7px] bg-amber px-3 py-1.5 text-[11.5px] font-semibold text-amber-ink transition-opacity hover:opacity-90 disabled:opacity-50"
                      >
                        {p.last_score != null ? "Re-test" : "Run Driving Test"}
                      </button>
                    )}
                  </div>

                  <p className="mt-1.5 text-[12px] text-muted">{TIER_WHY[p.tier]}</p>

                  {/* Compact score & task progress bar */}
                  <div className="mt-3 flex flex-wrap items-center gap-3">
                    {scorePct !== null && (
                      <div className="flex min-w-[200px] items-center gap-2">
                        <div className="h-[6px] w-[120px] overflow-hidden rounded-full bg-panel3">
                          <div
                            className={`h-full rounded-full ${scorePct >= 85 ? "bg-green" : scorePct >= 60 ? "bg-amber" : "bg-red"}`}
                            style={{ width: `${scorePct}%` }}
                          />
                        </div>
                        <span className="font-mono text-[11.5px] font-semibold text-ink">
                          {scorePct}/100
                        </span>
                      </div>
                    )}
                    {totalTasks > 0 && (
                      <button
                        type="button"
                        onClick={() => setExpanded((prev) => ({ ...prev, [key]: !prev[key] }))}
                        className="flex items-center gap-1.5 rounded-[6px] border border-line bg-panel2 px-2 py-0.5 text-[11px] text-muted hover:border-line2 hover:text-ink"
                      >
                        <span>{isExpanded ? "▾" : "▸"}</span>
                        <span>
                          {passedTasks}/{totalTasks} tasks passed
                        </span>
                      </button>
                    )}
                    {p.last_test_at && (
                      <span className="text-[11px] text-faint">
                        Tested {fmtCompactTimestamp(p.last_test_at)}
                        {p.cost_hint ? ` · ${p.cost_hint}` : ""}
                      </span>
                    )}
                  </div>

                  {isExpanded && run && run.tasks.length > 0 && (
                    <div className="mt-3 divide-y divide-line/60 rounded-[9px] border border-line bg-code-bg px-3 py-1">
                      {run.tasks.map((t) => (
                        <div key={t.task_id} className="flex items-baseline gap-2.5 py-1.5 text-[11.5px]">
                          <span
                            className={`w-[36px] flex-none font-mono text-[10.5px] font-bold ${
                              t.passed ? "text-green" : "text-red"
                            }`}
                          >
                            {t.passed ? "PASS" : "FAIL"}
                          </span>
                          <span className="flex-none text-ink">
                            {t.title}
                            {t.safety && (
                              <span className="ml-1.5 rounded border border-amber/30 bg-amber/10 px-1 py-px text-[9.5px] text-amber2">
                                safety
                              </span>
                            )}
                          </span>
                          <span className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-faint" title={t.evidence}>
                            {t.evidence}
                          </span>
                        </div>
                      ))}
                      {run.detail && <p className="py-1.5 text-[11px] text-muted">{run.detail}</p>}
                    </div>
                  )}
                </div>
              );
            })}
            {profiles.length === 0 && (
              <div className="rounded-xl border border-dashed border-line bg-panel/50 px-5 py-8 text-center text-[12.5px] text-faint">
                No model profiles yet. Connect a provider in Providers to test it here.
              </div>
            )}
          </div>

          <div className="mt-5 grid gap-4 lg:grid-cols-2">
            {/* Fallback chain */}
            <div className="rounded-xl border border-line bg-panel p-4">
              <h2 className="text-[13.5px] font-semibold">Fallback escalation chain</h2>
              <p className="mt-1 text-[12px] leading-relaxed text-faint">
                When a run or its proof gate fails, CodeVeen escalates to the next model with the failure evidence attached.
              </p>
              <div className="mt-3 flex flex-wrap items-center gap-1.5">
                {chain.length === 0 && (
                  <span className="text-[12px] text-faint">No chain configured — failures stand as-is.</span>
                )}
                {chain.map((c, i) => (
                  <span key={i} className="flex items-center gap-1.5">
                    <span className="flex items-center gap-1.5 rounded-[7px] border border-line2 bg-panel2 px-2 py-1 text-[11.5px]">
                      <span>{c.provider}{c.model ? ` · ${c.model}` : ""}</span>
                      <button
                        type="button"
                        title="Remove from chain"
                        className="text-faint hover:text-red"
                        onClick={() => void saveChain(chain.filter((_, j) => j !== i))}
                      >
                        ×
                      </button>
                    </span>
                    {i < chain.length - 1 && <span className="text-amber2">→</span>}
                  </span>
                ))}
              </div>
              <div className="mt-3 flex flex-wrap gap-1.5">
                {profiles
                  .filter((p) => !chain.some((c) => c.provider === p.provider && c.model === p.model))
                  .map((p) => (
                    <button
                      type="button"
                      key={`${p.provider}/${p.model}`}
                      className="rounded-[7px] border border-line bg-panel2 px-2 py-1 text-[11.5px] text-muted hover:border-line2 hover:text-ink"
                      onClick={() => void saveChain([...chain, { provider: p.provider, model: p.model }])}
                    >
                      + {p.provider}{p.model ? ` · ${p.model}` : ""}
                    </button>
                  ))}
              </div>
            </div>

            {/* Manual tier override */}
            {sel && (
              <div className="rounded-xl border border-line bg-panel p-4">
                <h2 className="text-[13.5px] font-semibold">
                  Manual tier override · <span className="text-amber2">{sel.provider}</span>
                </h2>
                <p className="mt-1 text-[12px] leading-relaxed text-faint">
                  Overrides require a reason and are logged in trust history. Prefer running the Driving Test when possible.
                </p>
                <input
                  value={overrideReason}
                  onChange={(e) => setOverrideReason(e.target.value)}
                  placeholder="Reason for override (required)"
                  className="mt-3 w-full rounded-[7px] border border-line bg-panel2 px-2.5 py-1.5 text-[12px] text-ink outline-none placeholder:text-faint focus:border-amber/40"
                />
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {(["suggest-only", "supervised-edit", "full-runs"] as const).map((t) => (
                    <button
                      type="button"
                      key={t}
                      disabled={!overrideReason.trim()}
                      onClick={() => void override(t)}
                      className={`rounded-[7px] border px-2.5 py-1 text-[11.5px] font-medium transition-colors disabled:opacity-40 ${
                        sel.tier === t
                          ? "border-amber/40 bg-amber/10 text-amber2"
                          : "border-line bg-panel2 text-muted hover:text-ink"
                      }`}
                    >
                      {TIER_LABEL[t]}
                    </button>
                  ))}
                </div>
                {selRun && (
                  <p className="mt-2 text-[11px] text-faint">
                    Latest test: {selRun.id} — {selRun.detail}
                  </p>
                )}
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
