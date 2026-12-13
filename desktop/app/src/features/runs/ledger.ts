// Pure Cost & Token Ledger helpers for RunsView.
// Never fabricates costs: tracks reported, estimated, plan, and unknown
// separately so totals always reconcile with raw run records.
import type { RunRecord } from "../../shared/types";

export type ProviderLedgerRow = {
  provider: string;
  runs: number;
  done: number;
  failed: number;
  knownUsd: number;
  inputTokens: number;
  outputTokens: number;
  reportedCount: number;
  estimatedCount: number;
  unknownCount: number;
};

export type DaySpend = {
  day: string; // YYYY-MM-DD
  runs: number;
  usd: number;
};

export type LedgerSummary = {
  totalRuns: number;
  knownUsd: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  byProvider: ProviderLedgerRow[];
  byDay: DaySpend[];
};

export function parseUsageTokens(usageJson: string): { input: number; output: number } {
  if (!usageJson) return { input: 0, output: 0 };
  try {
    const obj = JSON.parse(usageJson) as Record<string, unknown>;
    const inp =
      Number(obj.input_tokens ?? obj.prompt_tokens ?? obj.input ?? 0) || 0;
    const out =
      Number(obj.output_tokens ?? obj.completion_tokens ?? obj.output ?? 0) || 0;
    return { input: Math.max(0, inp), output: Math.max(0, out) };
  } catch {
    return { input: 0, output: 0 };
  }
}

export function buildLedger(runs: RunRecord[]): LedgerSummary {
  const provMap = new Map<string, ProviderLedgerRow>();
  const dayMap = new Map<string, DaySpend>();
  let knownUsd = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;

  for (const r of runs) {
    const tok = parseUsageTokens(r.usage_json);
    totalInputTokens += tok.input;
    totalOutputTokens += tok.output;
    const usd = typeof r.cost_usd === "number" && Number.isFinite(r.cost_usd) ? r.cost_usd : 0;
    knownUsd += usd;

    const pKey = r.provider || "unknown";
    let p = provMap.get(pKey);
    if (!p) {
      p = {
        provider: pKey,
        runs: 0,
        done: 0,
        failed: 0,
        knownUsd: 0,
        inputTokens: 0,
        outputTokens: 0,
        reportedCount: 0,
        estimatedCount: 0,
        unknownCount: 0,
      };
      provMap.set(pKey, p);
    }
    p.runs += 1;
    if (r.status === "done") p.done += 1;
    if (r.status === "failed" || r.status === "interrupted") p.failed += 1;
    p.knownUsd += usd;
    p.inputTokens += tok.input;
    p.outputTokens += tok.output;
    if (r.cost_kind === "reported") p.reportedCount += 1;
    else if (r.cost_kind === "estimated") p.estimatedCount += 1;
    else p.unknownCount += 1;

    const day = (r.created_at || "").slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(day)) {
      let d = dayMap.get(day);
      if (!d) {
        d = { day, runs: 0, usd: 0 };
        dayMap.set(day, d);
      }
      d.runs += 1;
      d.usd += usd;
    }
  }

  const byProvider = [...provMap.values()].sort(
    (a, b) => b.knownUsd - a.knownUsd || b.runs - a.runs,
  );
  const byDay = [...dayMap.values()]
    .sort((a, b) => a.day.localeCompare(b.day))
    .slice(-7);

  return {
    totalRuns: runs.length,
    knownUsd,
    totalInputTokens,
    totalOutputTokens,
    byProvider,
    byDay,
  };
}

export function ledgerToCsv(runs: RunRecord[]): string {
  const esc = (v: unknown) => {
    const s = String(v ?? "");
    return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  const header = [
    "run_id",
    "created_at",
    "provider",
    "model",
    "status",
    "gate_status",
    "cost_kind",
    "cost_usd",
    "input_tokens",
    "output_tokens",
    "prompt",
  ].join(",");

  const rows = runs.map((r) => {
    const tok = parseUsageTokens(r.usage_json);
    return [
      r.run_id,
      r.created_at,
      r.provider,
      r.model,
      r.status,
      r.gate_status,
      r.cost_kind,
      r.cost_usd ?? "",
      tok.input,
      tok.output,
      r.prompt.replace(/\s+/g, " ").slice(0, 140),
    ]
      .map(esc)
      .join(",");
  });
  return [header, ...rows].join("\n");
}
