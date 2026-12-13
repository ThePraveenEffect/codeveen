import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import logoMark from "../../assets/codeveen-logo-mark.png";
import { runsStore } from "../../services/runsStore";
import { ThreadAttentionCards } from "./ApprovalCards";
import { fmtTime } from "../../shared/format";
import { ICONS, Icon } from "../../shared/icons";
import { Markdown } from "../../shared/markdown";
import type { BridgeMessage, CheckResult } from "../../shared/types";

function runDuration(created: string, finished: string | null): string | null {
  if (!finished) return null;
  const ms = new Date(finished).getTime() - new Date(created).getTime();
  if (!Number.isFinite(ms) || ms < 0) return null;
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m ${s % 60}s`;
}

const STARTER_PROMPTS: { title: string; desc: string; prompt: string }[] = [
  {
    title: "Understand this codebase",
    desc: "Map the architecture, key modules, and entry points.",
    prompt: "Walk me through this codebase's architecture, main entry points, and how the key modules fit together.",
  },
  {
    title: "Review uncommitted changes",
    desc: "Inspect git diff for bugs, regressions, and edge cases.",
    prompt: "Review the current uncommitted git changes in this repository and flag any bugs, edge cases, or missing tests.",
  },
  {
    title: "Plan a new feature",
    desc: "Design a step-by-step plan before modifying files.",
    prompt: "Help me plan the architecture and file changes for ",
  },
  {
    title: "Diagnose & fix an issue",
    desc: "Trace a bug back to its root cause and verify with tests.",
    prompt: "Investigate and fix this issue: ",
  },
];

export function ThreadView({
  title,
  live,
  isNew,
  chain,
  checks,
  checksRunning,
  onRunChecks,
  onDismissChecks,
  onRetryMessage,
  onForkFromMessage,
  onConnectProvider,
  onPickPrompt,
}: {
  title: string;
  live: boolean;
  isNew: boolean;
  chain: BridgeMessage[];
  checks: CheckResult | null;
  checksRunning: boolean;
  onRunChecks: () => void;
  onDismissChecks?: () => void;
  onRetryMessage: (m: BridgeMessage) => void;
  onForkFromMessage?: (m: BridgeMessage, idx: number) => void;
  onConnectProvider: () => void;
  onPickPrompt?: (text: string) => void;
}) {
  const scrollRef = useRef<HTMLDivElement>(null);
  const runsState = useSyncExternalStore(runsStore.subscribe, runsStore.getSnapshot);
  void runsState;
  const stickRef = useRef(true);
  const [scrolledUp, setScrolledUp] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);

  const lastRun = chain.length ? runsStore.forMessage(chain[chain.length - 1].id) : undefined;
  const streamLen = lastRun?.liveOutput.length ?? 0;

  useEffect(() => {
    const el = scrollRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  }, [chain.length, chain[chain.length - 1]?.reply, checks, streamLen]);

  const jumpToLatest = () => {
    const el = scrollRef.current;
    if (!el) return;
    stickRef.current = true;
    setScrolledUp(false);
    el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
  };

  const copyReply = async (id: string, text: string) => {
    try {
      await navigator.clipboard?.writeText(text);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 1600);
    } catch { /* ignore */ }
  };

  return (
    <>
      <div className="flex h-[42px] flex-none items-center gap-2.5 border-b border-line bg-panel px-4">
        <h1 className="max-w-[520px] truncate text-[13.5px] font-semibold text-ink">{title}</h1>
        {!isNew && chain.length > 0 && (
          <span className="rounded-full border border-line bg-panel2 px-2 py-px text-[10.5px] text-muted">
            {chain.length} turn{chain.length === 1 ? "" : "s"}
          </span>
        )}
        {!live && (
          <span className="rounded-full border border-amber/35 bg-amber/10 px-2 py-px text-[10.5px] text-amber2">
            Preview mode
          </span>
        )}
        <div className="ml-auto flex gap-1.5">
          <button
            type="button"
            onClick={onRunChecks}
            disabled={checksRunning}
            className="flex items-center gap-1.5 rounded-[7px] border border-green/35 bg-green/10 px-2.5 py-1 text-[11.5px] font-semibold text-green transition-colors hover:bg-green/15 disabled:opacity-50"
          >
            <Icon d={ICONS.play} size={11} />
            {checksRunning ? "Running checks…" : "Run checks"}
          </button>
        </div>
      </div>

      <div className="relative flex min-h-0 flex-1 flex-col">
        <div
          ref={scrollRef}
          tabIndex={0}
          data-scroll
          data-testid="thread-messages"
          onScroll={(e) => {
            const el = e.currentTarget;
            const atBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            stickRef.current = atBottom;
            setScrolledUp(!atBottom);
          }}
          className="min-h-0 flex-1 overflow-y-auto outline-none"
        >
          <div className="mx-auto flex w-full max-w-[840px] flex-col gap-5 px-5 py-5">
            {checks && (
              <div className={`rounded-[11px] border px-4 py-3 ${checks.ok ? "border-green/30 bg-green/5" : "border-red/40 bg-red/5"}`}>
                <div className="mb-2 flex items-center gap-2 text-[13px] font-semibold">
                  <span className={checks.ok ? "text-green" : "text-red"}>
                    <Icon d={checks.ok ? ICONS.check : ICONS.warn} size={15} />
                  </span>
                  {checks.ok ? "All checks passed" : "Checks failed — details below"}
                  <span className="ml-auto text-[11px] font-normal text-faint">tsc + cargo check</span>
                  {onDismissChecks && (
                    <button
                      type="button"
                      onClick={onDismissChecks}
                      title="Dismiss checks card"
                      className="rounded px-1.5 py-0.5 text-[11px] text-faint hover:text-ink"
                    >
                      ✕
                    </button>
                  )}
                </div>
                {checks.steps.map((s) => (
                  <details key={s.name} className="border-t border-line py-1.5">
                    <summary className="cursor-pointer text-[12.5px] text-muted">
                      <span className={s.ok ? "text-green" : "text-red"}>{s.ok ? "✓" : "✗"}</span> {s.name} · {(s.duration_ms / 1000).toFixed(1)}s
                    </summary>
                    <pre className="mt-1.5 max-h-[240px] overflow-auto rounded-[8px] bg-code-bg px-3 py-2 font-mono text-[11px] leading-relaxed text-ink-soft">
                      {s.output}
                    </pre>
                  </details>
                ))}
              </div>
            )}

            {isNew && (
              <div className="my-auto flex flex-col items-center py-8 text-center">
                <img
                  src={logoMark}
                  alt="CodeVeen"
                  className="mb-3 h-11 w-11 rounded-xl border border-line2 bg-bg object-cover shadow-lg"
                />
                <h2 className="text-[17px] font-semibold tracking-tight text-ink">
                  What are we building?
                </h2>
                <p className="mt-1 max-w-[460px] text-[12.5px] leading-relaxed text-muted">
                  {live
                    ? "Start a thread with your active workspace context. Switch between Act and Plan mode below, or attach specific files."
                    : "Browser preview mode — open the CodeVeen desktop app to run live local agents and bridge threads."}
                </p>
                {onPickPrompt && (
                  <div className="mt-5 grid w-full max-w-[640px] grid-cols-1 gap-2 text-left sm:grid-cols-2">
                    {STARTER_PROMPTS.map((sp) => (
                      <button
                        type="button"
                        key={sp.title}
                        onClick={() => onPickPrompt(sp.prompt)}
                        className="rounded-[10px] border border-line bg-panel px-3.5 py-2.5 text-left transition-colors hover:border-amber/35 hover:bg-panel2"
                      >
                        <div className="text-[12.5px] font-semibold text-ink">{sp.title}</div>
                        <div className="mt-0.5 text-[11.5px] text-faint">{sp.desc}</div>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {live &&
              chain.map((m, idx) => {
                const run = runsStore.forMessage(m.id);
                const activeRun =
                  run &&
                  ["queued", "running", "streaming", "cancelling", "awaiting_approval", "awaiting_input"].includes(
                    run.status,
                  )
                    ? run
                    : undefined;
                const failed = m.status === "failed" || run?.status === "failed";
                const cancelled = m.status === "cancelled" || run?.status === "cancelled";
                const interrupted = m.status === "interrupted" || run?.status === "interrupted";
                const err = m.error || run?.error;
                const streamText = activeRun ? activeRun.liveOutput : "";
                const dur = run ? runDuration(run.created_at, run.finished_at) : null;

                return (
                  <div key={m.id} className="flex flex-col gap-4">
                    {/* User message */}
                    <div className="flex gap-3">
                      <div className="grid h-7 w-7 flex-none place-items-center rounded-lg bg-gradient-to-br from-amber to-amber-deep text-[11px] font-bold text-amber-ink">
                        Y
                      </div>
                      <div className="min-w-0 flex-1">
                        <div className="mb-1 flex flex-wrap items-center gap-1.5 text-[11px] text-faint">
                          <b className="text-muted">You</b>
                          <span>· {fmtTime(m)}</span>
                          {m.source && m.source !== "desktop" && <span>· {m.source}</span>}
                          {m.provider && m.provider !== "local" && (
                            <span className="rounded border border-line bg-panel2 px-1.5 py-px font-mono text-[10px] text-muted">
                              {m.provider}{m.model ? ` · ${m.model}` : ""}
                            </span>
                          )}
                        </div>
                        <div className="rounded-[10px] border border-line/70 bg-panel/70 px-3.5 py-2.5">
                          <p className="whitespace-pre-wrap text-[13px] leading-relaxed text-ink-soft">{m.text}</p>
                        </div>
                      </div>
                    </div>

                    {/* Agent turn */}
                    {activeRun ? (
                      <div className="flex gap-3">
                        <div className="grid h-7 w-7 flex-none place-items-center overflow-hidden rounded-lg border border-line2 bg-bg">
                          <img src={logoMark} alt="CodeVeen" className="h-full w-full object-cover" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="mb-1.5 flex items-center gap-2 text-[11px] text-faint">
                            <b className="text-muted">Agent</b>
                            <span className="pulse-dot h-[7px] w-[7px] rounded-full bg-amber" />
                            <span>
                              {activeRun.status === "cancelling"
                                ? "Cancelling…"
                                : activeRun.status === "awaiting_approval"
                                  ? `Paused — approval needed · ${activeRun.provider}`
                                  : activeRun.status === "awaiting_input"
                                    ? `Paused — question for you · ${activeRun.provider}`
                                    : `Working · ${activeRun.provider}`}
                            </span>
                            <button
                              type="button"
                              onClick={() => void runsStore.cancel(activeRun.run_id)}
                              disabled={activeRun.status === "cancelling"}
                              className="ml-auto rounded-[6px] border border-red/40 bg-red/10 px-2 py-0.5 text-[11px] font-semibold text-red disabled:opacity-50"
                            >
                              Stop
                            </button>
                          </div>
                          {streamText ? (
                            <div className="rounded-[10px] border border-line bg-panel2 px-3.5 py-2.5">
                              <Markdown text={streamText} />
                            </div>
                          ) : (
                            <div className="text-[12px] text-muted">{m.live_status || "Working on it…"}</div>
                          )}
                          {activeRun.liveStderr && (
                            <pre className="mt-1.5 max-h-[120px] overflow-auto rounded-[8px] bg-code-bg px-3 py-2 font-mono text-[10.5px] text-muted">
                              {activeRun.liveStderr.slice(-1200)}
                            </pre>
                          )}
                        </div>
                      </div>
                    ) : failed || cancelled || interrupted ? (
                      <div className="ml-10 rounded-[10px] border border-red/35 bg-red/5 px-3.5 py-2.5">
                        <div className="flex items-center gap-2 text-[12.5px] font-semibold text-red">
                          <Icon d={ICONS.warn} size={14} />
                          {failed ? "Run failed" : cancelled ? "Run cancelled" : "Run interrupted (app restarted)"}
                          {err?.exit_code != null ? <span className="font-normal text-faint">exit {err.exit_code}</span> : null}
                          <span className="ml-auto flex gap-1.5">
                            {(err?.code === "provider_not_authenticated" ||
                              err?.code === "model_unavailable" ||
                              err?.code === "provider_ineligible") && (
                              <button
                                type="button"
                                onClick={onConnectProvider}
                                className="rounded-[6px] border border-amber/40 bg-amber/10 px-2 py-0.5 text-[11px] font-semibold text-amber2"
                              >
                                {err?.code === "model_unavailable" ? "Pick a model" : "Connect provider"}
                              </button>
                            )}
                            <button
                              type="button"
                              onClick={() => onRetryMessage(m)}
                              className="rounded-[6px] border border-line bg-panel2 px-2 py-0.5 text-[11px] font-semibold text-muted hover:text-ink"
                            >
                              Retry
                            </button>
                          </span>
                        </div>
                        {err && <div className="mt-1 text-[12px] text-muted">{err.code}: {err.message}</div>}
                        {err?.detail && (
                          <pre className="mt-1.5 max-h-[140px] overflow-auto rounded-[8px] bg-code-bg px-3 py-2 font-mono text-[10.5px] text-ink-soft">
                            {err.detail}
                          </pre>
                        )}
                        {m.reply && (
                          <div className="mt-2 border-t border-line pt-2">
                            <div className="mb-1 text-[11px] text-faint">Partial output (kept)</div>
                            <Markdown text={m.reply} />
                          </div>
                        )}
                      </div>
                    ) : m.reply ? (
                      <div className="group flex gap-3">
                        <div className="grid h-7 w-7 flex-none place-items-center overflow-hidden rounded-lg border border-line2 bg-bg">
                          <img src={logoMark} alt="CodeVeen" className="h-full w-full object-cover" />
                        </div>
                        <div className="min-w-0 flex-1">
                          <div className="mb-1 flex flex-wrap items-center gap-2 text-[11px] text-faint">
                            <b className="text-muted">Agent</b>
                            {run && (
                              <span>
                                · {run.provider}{run.model ? ` (${run.model})` : ""}{dur ? ` · ${dur}` : ""}
                                {run.status === "done" && run.gate_status === "passed" ? " · ✓ checks passed" : ""}
                                {run.status === "done" && run.gate_status === "failed" ? " · ⚠ checks failed" : ""}
                                {run.status === "done" && run.gate_status === "pending" ? " · checks pending…" : ""}
                                {run.cost_usd !== null && run.cost_usd !== undefined
                                  ? ` · $${run.cost_usd.toFixed(run.cost_usd < 0.01 ? 4 : 2)}`
                                  : ""}
                              </span>
                            )}
                            <span className="ml-auto flex gap-1 opacity-0 transition-opacity group-hover:opacity-100">
                              <button
                                type="button"
                                onClick={() => void copyReply(m.id, m.reply!)}
                                className="rounded-[5px] border border-line bg-panel2 px-1.5 py-px text-[10px] text-muted hover:text-ink"
                              >
                                {copiedId === m.id ? "✓ Copied" : "Copy"}
                              </button>
                              {onForkFromMessage && (
                                <button
                                  type="button"
                                  onClick={() => onForkFromMessage(m, idx)}
                                  title="Fork a new thread starting with context up to this reply"
                                  className="rounded-[5px] border border-line bg-panel2 px-1.5 py-px text-[10px] text-muted hover:text-amber2"
                                >
                                  Fork
                                </button>
                              )}
                            </span>
                          </div>
                          <Markdown text={m.reply} />
                        </div>
                      </div>
                    ) : (
                      <div className="ml-10 flex items-center gap-2 rounded-[9px] border border-line bg-panel2 px-3 py-2 text-[12px] text-muted">
                        <span className={`h-[7px] w-[7px] rounded-full ${m.status === "working" ? "pulse-dot bg-amber" : "bg-faint"}`} />
                        {m.live_status ||
                          (m.status === "working"
                            ? "Working on it…"
                            : m.status === "queued"
                              ? "Queued — waiting for your agent"
                              : "Done")}
                      </div>
                    )}
                  </div>
                );
              })}

            {live && <ThreadAttentionCards threadRoot={chain.length ? chain[0].id : null} />}
          </div>
        </div>

        {scrolledUp && (
          <button
            type="button"
            onClick={jumpToLatest}
            className="absolute bottom-3 right-6 z-20 rounded-full border border-amber/40 bg-panel/95 px-3 py-1 text-[11px] font-semibold text-amber2 shadow-xl backdrop-blur hover:bg-panel2"
          >
            ↓ Jump to latest
          </button>
        )}
      </div>
    </>
  );
}
