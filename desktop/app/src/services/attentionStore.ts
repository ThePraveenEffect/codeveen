// attentionStore — Round 2 attention/approvals state. Polls the
// Rust projections (thread_attention_list is the single source of
// truth for sections, cost and permission mode) plus pending
// approvals/questions/plans. Same singleton pattern as runsStore.
import type { AgentQuestion, Approval, Plan, ThreadAttention } from "../shared/types";
import * as api from "./tauri";

type State = {
  attention: ThreadAttention[];
  approvals: Approval[];
  questions: AgentQuestion[];
  plans: Plan[];
  loaded: boolean;
};

let state: State = { attention: [], approvals: [], questions: [], plans: [], loaded: false };
const listeners = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;
let refreshing = false;

function emit() {
  listeners.forEach((f) => f());
}

export const attentionStore = {
  subscribe(f: () => void) {
    listeners.add(f);
    return () => listeners.delete(f);
  },
  getSnapshot(): State {
    return state;
  },
  async refresh() {
    if (!api.isTauri || refreshing) return;
    refreshing = true;
    try {
      const [attention, approvals, questions, plans] = await Promise.all([
        api.threadAttentionList(),
        api.approvalsList(undefined, true),
        api.questionsList(undefined, true),
        api.plansList(),
      ]);
      state = { attention, approvals, questions, plans, loaded: true };
      emit();
    } catch {
      /* keep last good state */
    } finally {
      refreshing = false;
    }
  },
  init() {
    if (!api.isTauri || timer) return;
    void attentionStore.refresh();
    timer = setInterval(() => void attentionStore.refresh(), 4000);
  },
  forThread(threadRoot: string): ThreadAttention | undefined {
    return state.attention.find((a) => a.thread_root === threadRoot);
  },
  approvalsFor(threadRoot: string): Approval[] {
    return state.approvals.filter((a) => a.thread_root === threadRoot);
  },
  questionsFor(threadRoot: string): AgentQuestion[] {
    return state.questions.filter((q) => q.thread_root === threadRoot);
  },
  plansFor(threadRoot: string): Plan[] {
    return state.plans.filter((p) => p.thread_root === threadRoot);
  },
  pendingTotal(): number {
    return state.approvals.length + state.questions.length;
  },
};

export function costLabel(a: ThreadAttention | undefined): { text: string; warn: boolean } {
  if (!a || a.cost_usd === null || a.cost_kind === "unknown") {
    return { text: "cost unknown", warn: false };
  }
  const usd = `$${a.cost_usd.toFixed(a.cost_usd < 0.01 ? 4 : 2)}`;
  const suffix =
    a.cost_kind === "reported" ? "" :
    a.cost_kind === "estimated" ? " est." :
    a.cost_kind === "plan" ? " (local)" :
    " partial";
  return { text: `${usd}${suffix}`, warn: a.budget_warn };
}
