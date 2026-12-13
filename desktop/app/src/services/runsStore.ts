// runsStore — module singleton over the Rust runs engine (same pattern as
// gitStore): survives view switches, reattaches to active runs on load,
// dedupes stream events by per-run seq so a webview reload never loses or
// duplicates output.
import type { CommandError, RunEvent, RunRecord } from "../shared/types";
import * as api from "./tauri";
import { attentionStore } from "./attentionStore";

export type LimitHitHandoff = {
  handoff_id: string;
  from_provider: string;
  to_provider: string;
  file_path: string;
  reason: string;
  prompt_preamble: string;
  changed_files: string[];
};

export type RunView = RunRecord & {
  liveOutput: string;
  liveStderr: string;
  lastSeq: number;
  seenSeqs: Set<number>;
  /** Auto Limit-Hit Handoff packet emitted by the run engine. */
  limitHitHandoff?: LimitHitHandoff | null;
};

type State = {
  runs: Map<string, RunView>;
  history: RunRecord[];
  loaded: boolean;
  error: string | null;
};

let state: State = { runs: new Map(), history: [], loaded: false, error: null };
const listeners = new Set<() => void>();
let snapshotCache: State = state;

function emit() {
  snapshotCache = state;
  listeners.forEach((f) => f());
}

function toView(r: RunRecord): RunView {
  return { ...r, liveOutput: r.output || "", liveStderr: r.stderr_tail || "", lastSeq: r.last_seq || 0, seenSeqs: new Set() };
}

function applyEvent(ev: RunEvent) {
  const cur = state.runs.get(ev.run_id);
  if (!cur) {
    // Unknown run (started before this webview loaded): fetch + attach.
    void ensureRun(ev.run_id);
    return;
  }
  if (ev.seq <= cur.lastSeq || cur.seenSeqs.has(ev.seq)) return; // dedupe
  cur.seenSeqs.add(ev.seq);
  cur.lastSeq = Math.max(cur.lastSeq, ev.seq);
  if (ev.kind === "output") {
    const stream = String(ev.payload?.stream ?? "stdout");
    const text = String(ev.payload?.text ?? "");
    if (stream === "stderr") cur.liveStderr = (cur.liveStderr + text).slice(-4000);
    else {
      cur.liveOutput += text;
      if (cur.status === "running") cur.status = "streaming";
    }
  } else if (ev.kind === "gate") {
    const gs = String(ev.payload?.status ?? "");
    if (gs) cur.gate_status = gs;
    void refreshRun(ev.run_id);
  } else if (ev.kind === "approval_requested") {
    cur.status = "awaiting_approval";
    void attentionStore.refresh();
  } else if (ev.kind === "question_asked") {
    cur.status = "awaiting_input";
    void attentionStore.refresh();
  } else if (ev.kind === "resumed") {
    cur.status = "running";
    void attentionStore.refresh();
  } else if (["approval_created", "approval_decided", "question_created", "question_answered", "plan_ready", "plan_step", "plan_step_started", "plan_checkpoint", "plan_done", "plan_failed", "plan_execution_started", "plan_revision_requested", "usage"].includes(ev.kind)) {
    void attentionStore.refresh();
    if (ev.kind === "usage") void refreshRun(ev.run_id);
  } else if (ev.kind === "limit_hit_handoff") {
    cur.limitHitHandoff = {
      handoff_id: String(ev.payload?.handoff_id ?? ""),
      from_provider: String(ev.payload?.from_provider ?? ""),
      to_provider: String(ev.payload?.to_provider ?? "codex"),
      file_path: String(ev.payload?.file_path ?? ""),
      reason: String(ev.payload?.reason ?? "auto: rate_limited"),
      prompt_preamble: String(ev.payload?.prompt_preamble ?? ""),
      changed_files: Array.isArray(ev.payload?.changed_files)
        ? (ev.payload.changed_files as unknown[]).map(String)
        : [],
    };
    void attentionStore.refresh();
  } else if (ev.kind === "destructive_blocked") {
    void attentionStore.refresh();
  } else if (ev.kind === "started") cur.status = "running";
  else if (ev.kind === "cancelling") cur.status = "cancelling";
  else if (["done", "failed", "cancelled", "interrupted"].includes(ev.kind)) {
    cur.status = ev.kind;
    void refreshRun(ev.run_id);
  }
  state = { ...state, runs: new Map(state.runs) };
  emit();
}

async function refreshRun(runId: string) {
  try {
    const rec = await api.runsGet(runId);
    const cur = state.runs.get(runId);
    const view = toView(rec);
    if (cur) {
      view.seenSeqs = cur.seenSeqs;
      view.lastSeq = Math.max(cur.lastSeq, rec.last_seq || 0);
      if (!view.liveOutput && cur.liveOutput) view.liveOutput = cur.liveOutput;
    }
    state.runs.set(runId, view);
    state = { ...state, runs: new Map(state.runs) };
    emit();
  } catch {
    /* run may have been pruned; keep local view */
  }
}

const attaching = new Set<string>();
const attached = new Set<string>();
async function ensureRun(runId: string) {
  if (attaching.has(runId) || attached.has(runId)) return;
  attaching.add(runId);
  try {
    const existing = state.runs.get(runId);
    const afterSeq = existing?.lastSeq ?? 0;
    const rec = await api.runsAttach(runId, afterSeq, applyEvent);
    attached.add(runId);
    const cur = state.runs.get(runId);
    if (!cur) {
      state.runs.set(runId, toView(rec));
      state = { ...state, runs: new Map(state.runs) };
      emit();
    } else if (rec.last_seq > cur.lastSeq) {
      const next = toView(rec);
      next.seenSeqs = cur.seenSeqs;
      state.runs.set(runId, next);
      state = { ...state, runs: new Map(state.runs) };
      emit();
    }
  } catch {
    /* ignore */
  } finally {
    attaching.delete(runId);
  }
}

export const runsStore = {
  subscribe(f: () => void) {
    listeners.add(f);
    return () => listeners.delete(f);
  },
  getSnapshot(): State {
    return snapshotCache;
  },
  async init() {
    if (!api.isTauri || state.loaded) return;
    try {
      const [active, history] = await Promise.all([api.runsListActive(), api.runsHistory(100)]);
      for (const r of history) if (!state.runs.has(r.run_id)) state.runs.set(r.run_id, toView(r));
      state = { ...state, history, loaded: true, error: null, runs: new Map(state.runs) };
      emit();
      // Reattach every active run (subscribe-before-replay on the Rust side).
      for (const r of active) void ensureRun(r.run_id);
    } catch (e) {
      state = { ...state, error: String(e), loaded: true };
      emit();
    }
  },
  async refreshHistory() {
    if (!api.isTauri) return;
    try {
      const history = await api.runsHistory(100);
      for (const r of history) {
        const cur = state.runs.get(r.run_id);
        if (!cur) state.runs.set(r.run_id, toView(r));
        else if (!["running", "streaming", "cancelling", "queued", "awaiting_approval", "awaiting_input"].includes(cur.status)) state.runs.set(r.run_id, { ...toView(r), seenSeqs: cur.seenSeqs, lastSeq: cur.lastSeq });
      }
      state = { ...state, history, runs: new Map(state.runs) };
      emit();
      // Attach any active run we are not streaming yet (e.g. just sent
      // from Threads) so ThreadView shows live output + Cancel.
      for (const r of history) {
        if (["queued", "running", "streaming", "cancelling", "awaiting_approval", "awaiting_input"].includes(r.status)) void ensureRun(r.run_id);
      }
    } catch (e) {
      state = { ...state, error: String(e) };
      emit();
    }
  },
  attach(runId: string) {
    void ensureRun(runId);
  },
  async cancel(runId: string) {
    await api.runsCancel(runId);
  },
  async retry(runId: string): Promise<string> {
    const id = await api.runsRetry(runId, applyEvent);
    attached.add(id);
    void refreshRun(id);
    return id;
  },
  byThread(threadRoot: string): RunView[] {
    return [...state.runs.values()]
      .filter((r) => r.thread_root === threadRoot)
      .sort((a, b) => a.created_at.localeCompare(b.created_at));
  },
  activeForMessage(messageId: string): RunView | undefined {
    return [...state.runs.values()].find(
      (r) => r.message_id === messageId && ["queued", "running", "streaming", "cancelling", "awaiting_approval", "awaiting_input"].includes(r.status),
    );
  },
  forMessage(messageId: string): RunView | undefined {
    return [...state.runs.values()]
      .filter((r) => r.message_id === messageId)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))[0];
  },
};

export function parseCommandError(e: unknown): CommandError {
  if (e && typeof e === "object" && "code" in e) return e as CommandError;
  try {
    const v = JSON.parse(String(e));
    if (v && typeof v === "object" && "code" in v) return v as CommandError;
  } catch { /* fall through */ }
  return { code: "unknown", message: String(e) };
}
