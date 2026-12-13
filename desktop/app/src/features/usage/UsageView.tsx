import { useCallback, useEffect, useState } from "react";
import { isTauri, usageDashboard, usageGetConsent, usageSetConsent } from "../../services/tauri";
import { ICONS, Icon } from "../../shared/icons";
import type { ProviderUsage, UsageDashboard, UsageMeter } from "../../shared/types";
import { toast } from "../../shared/toast";

function pctColor(pct: number | null | undefined, status: string): string {
  if (status === "exceeded") return "bg-red";
  if (status === "warning") return "bg-amber";
  if (pct == null) return "bg-faint";
  if (pct >= 90) return "bg-red";
  if (pct >= 70) return "bg-amber";
  return "bg-green";
}

function MeterBar({ m }: { m: UsageMeter }) {
  const pct = m.used_percent;
  const width = pct == null ? 0 : Math.max(0, Math.min(100, pct));
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2">
        <span className="text-[12px] font-medium text-ink">{m.label}</span>
        <span className="font-mono text-[11px] text-muted">
          {pct == null ? "—" : `${pct.toFixed(0)}%`}
          {m.resets_at ? ` · reset ${m.resets_at.replace("T", " ").replace("Z", " UTC")}` : ""}
        </span>
      </div>
      <div className="h-2 overflow-hidden rounded-full bg-panel3">
        <div
          className={`h-full rounded-full transition-[width] ${pctColor(pct, m.status)}`}
          style={{ width: pct == null ? "8%" : `${width}%`, opacity: pct == null ? 0.35 : 1 }}
        />
      </div>
      {m.detail ? <div className="text-[11px] text-faint">{m.detail}</div> : null}
    </div>
  );
}

function ProviderCard({ p }: { p: ProviderUsage }) {
  return (
    <section className="rounded-[12px] border border-line bg-panel p-4">
      <header className="mb-3 flex flex-wrap items-start justify-between gap-2">
        <div>
          <h3 className="text-[14px] font-semibold text-ink">{p.display_name}</h3>
          <div className="mt-0.5 flex flex-wrap items-center gap-2 text-[11px] text-muted">
            <span className="rounded bg-panel3 px-1.5 py-px font-mono uppercase tracking-wide text-faint">
              {p.source}
            </span>
            {p.plan_label ? <span>{p.plan_label}</span> : null}
          </div>
        </div>
        <div className="text-right font-mono text-[10.5px] text-faint">
          <div>{p.local_runs_5h} runs / 5h</div>
          <div>{p.local_runs_7d} runs / 7d</div>
        </div>
      </header>

      {p.meters.length === 0 ? (
        <p className="text-[12px] text-muted">{p.note || "No meters yet."}</p>
      ) : (
        <div className="space-y-3">
          {p.meters.map((m) => (
            <MeterBar key={m.id} m={m} />
          ))}
        </div>
      )}

      {(p.local_input_tokens_7d > 0 || p.local_output_tokens_7d > 0) && (
        <div className="mt-3 border-t border-line pt-2 font-mono text-[11px] text-faint">
          CodeVeen ledger (7d): {p.local_input_tokens_7d.toLocaleString()} in ·{" "}
          {p.local_output_tokens_7d.toLocaleString()} out
          {p.last_rate_limit_at ? ` · last rate-limit ${p.last_rate_limit_at}` : ""}
        </div>
      )}
      {p.note && p.meters.length > 0 ? (
        <p className="mt-2 text-[11px] text-faint">{p.note}</p>
      ) : null}
    </section>
  );
}

export function UsageView() {
  const [data, setData] = useState<UsageDashboard | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [claudeLive, setClaudeLive] = useState(false);

  const refresh = useCallback(async () => {
    if (!isTauri) {
      setError("Usage Limits needs the desktop app (Tauri).");
      return;
    }
    setLoading(true);
    setError(null);
    try {
      const [d, consent] = await Promise.all([usageDashboard(), usageGetConsent()]);
      setData(d);
      setClaudeLive(!!consent.claude_live_oauth);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void refresh();
    const iv = setInterval(() => void refresh(), 60_000);
    return () => clearInterval(iv);
  }, [refresh]);

  const toggleClaudeLive = async () => {
    try {
      const next = !claudeLive;
      const c = await usageSetConsent(next);
      setClaudeLive(!!c.claude_live_oauth);
      toast.info(next ? "Live Claude meters on" : "Live Claude meters off — local ledger only");
      await refresh();
    } catch (e) {
      toast.error(String(e));
    }
  };

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-bg">
      <header className="flex flex-none items-center gap-3 border-b border-line px-5 py-3">
        <div className="min-w-0 flex-1">
          <h1 className="text-[15px] font-semibold text-ink">Usage & Limits</h1>
          <p className="truncate text-[12px] text-muted">
            {data?.summary || "Cross-provider subscription bars + CodeVeen run ledger"}
          </p>
        </div>
        <button
          type="button"
          onClick={() => void refresh()}
          disabled={loading}
          className="inline-flex items-center gap-1.5 rounded-[8px] border border-line2 bg-panel px-2.5 py-1 text-[12px] text-ink hover:bg-panel2 disabled:opacity-50"
        >
          <Icon d={ICONS.refresh} size={12} />
          {loading ? "Refreshing…" : "Refresh"}
        </button>
      </header>

      <div className="min-h-0 flex-1 overflow-auto p-5">
        {error && (
          <div className="mb-4 rounded-[10px] border border-red/30 bg-red/10 px-3 py-2 text-[12px] text-red">
            {error}
          </div>
        )}

        <div className="mb-4 flex flex-wrap items-center justify-between gap-3 rounded-[12px] border border-line bg-panel px-4 py-3">
          <div className="min-w-0 flex-1 text-[12.5px] leading-relaxed text-muted">
            <strong className="text-ink">Allow live Claude meters</strong> — reads your Claude Code
            OAuth token only to call Anthropic&apos;s own /usage API (same trust issue T3 got called
            out for). Off by default. Local run ledger always works.
          </div>
          <button
            type="button"
            onClick={() => void toggleClaudeLive()}
            className={`shrink-0 rounded-[8px] border px-3 py-1.5 font-mono text-[11px] font-semibold ${
              claudeLive
                ? "border-green/40 bg-green/10 text-green"
                : "border-line2 bg-panel2 text-muted hover:text-ink"
            }`}
          >
            {claudeLive ? "ON · live OAuth" : "OFF · opt-in"}
          </button>
        </div>

        <div className="mb-4 rounded-[12px] border border-amber/25 bg-amber/8 px-4 py-3 text-[12.5px] leading-relaxed text-ink">
          <strong className="text-amber2">Why this exists.</strong> Hitting a Claude 5-hour or weekly
          wall mid-thread is the loudest paid pain on X. CodeVeen shows live Claude bars only when
          you opt in, plus honest local run evidence for every other provider (never a fake %). When
          a run hits <code className="font-mono text-[11px]">rate_limited</code>, CodeVeen
          auto-writes a Limit-Hit Handoff packet so you can continue without re-explaining.
        </div>

        {data?.hottest && data.hottest.used_percent != null && data.hottest.used_percent >= 70 && (
          <div className="mb-4 rounded-[12px] border border-line bg-panel px-4 py-3 text-[12.5px]">
            <div className="font-semibold text-ink">Watch this meter</div>
            <div className="mt-2">
              <MeterBar m={data.hottest} />
            </div>
          </div>
        )}

        <div className="grid gap-4 lg:grid-cols-2">
          {(data?.providers ?? []).map((p) => (
            <ProviderCard key={p.provider} p={p} />
          ))}
        </div>

        {data && (
          <p className="mt-6 font-mono text-[10.5px] text-faint">
            Fetched {data.fetched_at} · Claude live bars reuse your existing login · tokens never leave
            this machine except to Anthropic&apos;s own /usage endpoint
          </p>
        )}
      </div>
    </div>
  );
}

export default UsageView;
