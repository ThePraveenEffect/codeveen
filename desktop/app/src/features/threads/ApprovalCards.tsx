import { useState, useSyncExternalStore } from "react";
import { attentionStore } from "../../services/attentionStore";
import * as api from "../../services/tauri";
import { ICONS, Icon } from "../../shared/icons";
import type { AgentQuestion, Approval, Plan } from "../../shared/types";

const KIND_LABEL: Record<string, string> = {
  command: "Run approval",
  file_write: "File write approval",
  tool: "Tool approval",
  script: "Script approval",
  plan: "Plan approval",
};

function ApprovalCard({ approval }: { approval: Approval }) {
  const [denyOpen, setDenyOpen] = useState(false);
  const [denyMsg, setDenyMsg] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const decide = async (decision: string, message = "") => {
    setBusy(true);
    setError("");
    try {
      await api.approvalDecide(approval.id, decision, message || undefined);
      void attentionStore.refresh();
    } catch (e) {
      const msg = e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
      setError(msg);
    } finally {
      setBusy(false);
    }
  };

  const isPlan = approval.kind === "plan";
  const isScript = approval.kind === "script";

  return (
    <div data-testid={`approval-card-${approval.id}`} className="max-w-[860px] rounded-[11px] border border-amber/45 bg-amber/5 px-4 py-3">
      <div className="flex items-center gap-2 text-[13px] font-semibold text-amber2">
        <Icon d={ICONS.warn} size={15} />
        Waiting on you — {KIND_LABEL[approval.kind] ?? "Approval"}
        <span className="ml-auto rounded-[5px] border border-line px-1.5 py-px font-mono text-[10px] text-faint">{approval.tool}</span>
      </div>
      <div className="mt-1 text-[11px] text-muted">
        Agent is paused. Allow once, allow for this thread, or deny with a reason — Destructive Guard still blocks standing denies even in Full access.
      </div>
      <div className="mt-1.5 break-words text-[12.5px] text-[#dcdce4]">{approval.detail}</div>
      <div className="mt-1 flex flex-wrap gap-1.5 text-[10.5px] text-faint">
        <span className="rounded-[5px] border border-line px-1.5 py-px font-mono" title="Scope of this approval">
          {approval.target}
        </span>
        {isScript && approval.digest && (
          <span className="rounded-[5px] border border-line px-1.5 py-px font-mono" title="SHA-256 of the exact script content being approved">
            sha256:{approval.digest.slice(0, 16)}…
          </span>
        )}
      </div>
      {isScript && (
        <div className="mt-1.5 text-[11px] text-muted">
          Scripts are approved by content digest, once — if the file changes, this approval no longer covers it.
        </div>
      )}
      {error && <div className="mt-1.5 text-[11.5px] text-red">{error}</div>}
      {denyOpen ? (
        <div className="mt-2.5">
          <textarea
            autoFocus
            value={denyMsg}
            onChange={(e) => setDenyMsg(e.target.value)}
            rows={2}
            placeholder={isPlan ? "Tell the agent what to change in the plan…" : "Why not? Your message goes back to the agent."}
            className="w-full resize-none rounded-[8px] border border-line bg-panel2 px-2.5 py-1.5 text-[12.5px] outline-none placeholder:text-faint focus:border-amber/40"
          />
          <div className="mt-1.5 flex gap-1.5">
            <button
              disabled={busy}
              onClick={() => void decide("deny", denyMsg)}
              className="rounded-[7px] border border-red/45 bg-red/10 px-2.5 py-1 text-[11.5px] font-semibold text-red disabled:opacity-50"
            >
              {isPlan ? "Deny & request revision" : "Deny with message"}
            </button>
            <button
              disabled={busy}
              onClick={() => setDenyOpen(false)}
              className="rounded-[7px] border border-line px-2.5 py-1 text-[11.5px] text-muted disabled:opacity-50"
            >
              Back
            </button>
          </div>
        </div>
      ) : (
        <div className="mt-2.5 flex flex-wrap gap-1.5">
          <button
            disabled={busy}
            onClick={() => void decide("allow_once")}
            className="rounded-[7px] bg-amber px-2.5 py-1 text-[11.5px] font-semibold text-amber-ink disabled:opacity-50"
          >
            {isPlan ? "Approve plan & execute" : "Allow once"}
          </button>
          {!isScript && !isPlan && (
            <button
              disabled={busy}
              onClick={() => void decide("allow_thread")}
              title="Allow this tool + target scope for the rest of this thread"
              className="rounded-[7px] border border-amber/40 bg-amber/10 px-2.5 py-1 text-[11.5px] font-semibold text-amber2 disabled:opacity-50"
            >
              Allow for thread
            </button>
          )}
          <button
            disabled={busy}
            onClick={() => setDenyOpen(true)}
            className="rounded-[7px] border border-red/40 px-2.5 py-1 text-[11.5px] font-semibold text-red disabled:opacity-50"
          >
            Deny…
          </button>
        </div>
      )}
    </div>
  );
}

function QuestionCard({ question }: { question: AgentQuestion }) {
  const [answer, setAnswer] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");

  const submit = async () => {
    if (!answer.trim()) return;
    setBusy(true);
    setError("");
    try {
      await api.questionAnswer(question.id, answer.trim());
      void attentionStore.refresh();
    } catch (e) {
      const msg = e && typeof e === "object" && "message" in e ? String((e as { message: unknown }).message) : String(e);
      setError(msg);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div data-testid={`question-card-${question.id}`} className="max-w-[860px] rounded-[11px] border border-violet/45 bg-violet/5 px-4 py-3">
      <div className="flex items-center gap-2 text-[13px] font-semibold text-violet">
        <Icon d={ICONS.warn} size={15} />
        Agent question — the run is paused
      </div>
      <div className="mt-1.5 text-[12.5px] text-[#dcdce4]">{question.text}</div>
      <div className="mt-1 text-[11px] text-faint">
        Answering here never touches your composer draft below.
      </div>
      {error && <div className="mt-1.5 text-[11.5px] text-red">{error}</div>}
      <div className="mt-2 flex gap-1.5">
        <input
          value={answer}
          onChange={(e) => setAnswer(e.target.value)}
          onKeyDown={(e) => { if (e.key === "Enter") void submit(); }}
          placeholder="Your answer…"
          className="min-w-0 flex-1 rounded-[8px] border border-line bg-panel2 px-2.5 py-1.5 text-[12.5px] outline-none placeholder:text-faint focus:border-violet/50"
        />
        <button
          disabled={busy || !answer.trim()}
          onClick={() => void submit()}
          className="flex-none rounded-[7px] bg-violet px-2.5 py-1 text-[11.5px] font-semibold text-white disabled:opacity-50"
        >
          Answer & resume
        </button>
      </div>
    </div>
  );
}

function PlanCard({ plan }: { plan: Plan }) {
  const doneCount = plan.steps.filter((s) => s.status === "done").length;
  return (
    <div data-testid={`plan-card-${plan.id}`} className="max-w-[860px] rounded-[11px] border border-line2 bg-panel2 px-4 py-3">
      <div className="flex items-center gap-2 text-[13px] font-semibold">
        <Icon d={ICONS.check} size={15} />
        Plan {plan.revision > 1 ? `(revision ${plan.revision})` : ""}
        <span className={`rounded-[5px] border px-1.5 py-px text-[10px] ${
          plan.status === "done" ? "border-green/35 text-green" :
          plan.status === "failed" || plan.status === "denied" ? "border-red/40 text-red" :
          plan.status === "executing" ? "border-amber/40 text-amber2" :
          "border-line text-muted"
        }`}>
          {plan.status}
        </span>
        <span className="ml-auto text-[11px] text-faint">{doneCount}/{plan.steps.length} steps done</span>
      </div>
      {plan.feedback && plan.status === "denied" && (
        <div className="mt-1.5 text-[11.5px] text-muted">Your feedback: {plan.feedback}</div>
      )}
      <div className="mt-2 flex flex-col gap-1">
        {plan.steps.map((s) => (
          <div key={s.id} className="flex items-center gap-2 text-[12.5px]">
            <span className={`grid h-[18px] w-[18px] flex-none place-items-center rounded-full border text-[10px] ${
              s.status === "done" ? "border-green/40 text-green" :
              s.status === "running" ? "border-amber/50 text-amber2" :
              s.status === "failed" ? "border-red/40 text-red" :
              "border-line text-faint"
            }`}>
              {s.status === "done" ? "✓" : s.status === "running" ? "…" : s.status === "failed" ? "✗" : s.seq}
            </span>
            <span className={s.status === "done" ? "text-muted line-through decoration-faint/50" : "text-[#dcdce4]"}>{s.title}</span>
            {s.checkpoint && (
              <span className="ml-auto rounded-[5px] border border-line px-1.5 py-px font-mono text-[9.5px] text-faint" title="Per-step checkpoint: git porcelain digest + changed-file count after this step">
                {s.checkpoint}
              </span>
            )}
          </div>
        ))}
        {plan.steps.length === 0 && <div className="text-[12px] text-faint">No steps yet — the agent is still planning.</div>}
      </div>
    </div>
  );
}

/** Pending approvals, questions and plans for one thread. Rendered
 * inside ThreadView; the composer draft is never touched here. */
export function ThreadAttentionCards({ threadRoot }: { threadRoot: string | null }) {
  useSyncExternalStore(attentionStore.subscribe, attentionStore.getSnapshot);
  if (!threadRoot) return null;
  const approvals = attentionStore.approvalsFor(threadRoot);
  const questions = attentionStore.questionsFor(threadRoot);
  const plans = attentionStore.plansFor(threadRoot).slice(0, 3);
  if (approvals.length === 0 && questions.length === 0 && plans.length === 0) return null;
  return (
    <div data-testid="thread-attention-cards" className="flex flex-col gap-3">
      {approvals.map((a) => <ApprovalCard key={a.id} approval={a} />)}
      {questions.map((q) => <QuestionCard key={q.id} question={q} />)}
      {plans.map((p) => <PlanCard key={p.id} plan={p} />)}
    </div>
  );
}
