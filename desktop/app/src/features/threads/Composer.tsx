import { useEffect, useMemo, useState, useSyncExternalStore } from "react";
import { attentionStore, costLabel } from "../../services/attentionStore";
import { runsStore } from "../../services/runsStore";
import { openBillingSettings, useLicense } from "../../services/license";
import * as api from "../../services/tauri";
import { filterWorkflowPacks, type WorkflowPack } from "../workflows/packs";
import { relLabel } from "../../shared/format";
import { ICONS, Icon } from "../../shared/icons";
import { toast } from "../../shared/toast";
import type {
  CommandError,
  HeyRishiStatus,
  ProjectFile,
  ProviderAuth,
  ProviderInfo,
  ThreadPin,
  VerifyReceipt,
} from "../../shared/types";

export type PermissionMode = "ask" | "auto" | "supervised" | "full";

/** Quick starter prompts — clearly labeled as prompt templates, separate from real permission modes. */
const QUICK_PROMPTS: { id: string; label: string; prompt: string; mode?: "plan" | "act" }[] = [
  { id: "explain", label: "Explain", prompt: "Explain the selected code or the active file in plain language. Call out invariants, edge cases, and anything surprising.", mode: "plan" },
  { id: "fix", label: "Fix", prompt: "Find and fix the most likely bug or failing behavior in the current context. Prefer the smallest correct change and run tests to verify.", mode: "act" },
  { id: "tests", label: "Tests", prompt: "Add or fix focused tests for the current change. Run the real test suite and report exact pass/fail counts.", mode: "act" },
  { id: "diff", label: "Diff tour", prompt: "Walk me through the current git diff file-by-file, ordered by risk. Flag anything I should not rubber-stamp.", mode: "plan" },
];

export function Composer({
  draft,
  setDraft,
  sending,
  onSend,
  providers,
  providerSel,
  setProviderSel,
  files,
  onLoadFiles,
  attachments,
  setAttachments,
  rishi,
  onOpenDrawing,
  textareaRef,
  pin,
  onPinChange,
  auth,
  sendError,
  onConnectProvider,
  model,
  setModel,
  permissionMode,
  setPermissionMode,
  threadRoot = null,
  projectCwd,
  runMode = "act",
  setRunMode,
  contextLabel = "",
}: {
  draft: string;
  setDraft: (v: string) => void;
  sending: boolean;
  onSend: () => void;
  providers: ProviderInfo[];
  providerSel: string;
  setProviderSel: (v: string) => void;
  files: ProjectFile[];
  onLoadFiles?: () => void;
  attachments: string[];
  setAttachments: (v: string[]) => void;
  rishi: HeyRishiStatus | null;
  onOpenDrawing: () => void;
  textareaRef: React.RefObject<HTMLTextAreaElement | null>;
  pin: ThreadPin | null;
  onPinChange: (provider: string) => void;
  auth: Record<string, ProviderAuth>;
  sendError: CommandError | null;
  onConnectProvider: () => void;
  model: string;
  setModel: (v: string) => void;
  permissionMode: PermissionMode;
  setPermissionMode: (v: PermissionMode, confirmed: boolean) => void;
  threadRoot?: string | null;
  projectCwd?: string;
  runMode?: "act" | "plan";
  setRunMode?: (v: "act" | "plan") => void;
  contextLabel?: string;
}) {
  void rishi;
  const [pickerOpen, setPickerOpen] = useState(false);
  const [packsOpen, setPacksOpen] = useState(false);
  const [handoffOpen, setHandoffOpen] = useState(false);
  const [handoffTarget, setHandoffTarget] = useState("");
  const [handoffReason, setHandoffReason] = useState("Hit usage limit");
  const [handoffBusy, setHandoffBusy] = useState(false);
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [verifyReceipt, setVerifyReceipt] = useState<VerifyReceipt | null>(null);
  const [undoBusy, setUndoBusy] = useState(false);
  const [packQ, setPackQ] = useState("");
  const [lockedPack, setLockedPack] = useState<WorkflowPack | null>(null);
  const [fullWarningOpen, setFullWarningOpen] = useState(false);
  const [fullConfirmed, setFullConfirmed] = useState(false);
  const [liveModels, setLiveModels] = useState<string[]>([]);
  const [modelsBusy, setModelsBusy] = useState(false);
  const license = useLicense();

  const runsState = useSyncExternalStore(runsStore.subscribe, runsStore.getSnapshot);
  const latestUndoableRun = useMemo(() => {
    const all = [...runsState.runs.values()]
      .filter((r) => (!threadRoot || r.thread_root === threadRoot) && !["queued", "running", "streaming"].includes(r.status))
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    return all[0] ?? null;
  }, [runsState.runs, threadRoot]);
  const autoHandoff = useMemo(() => {
    const all = [...runsState.runs.values()]
      .filter((r) => !threadRoot || r.thread_root === threadRoot)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    for (const r of all) {
      if (r.limitHitHandoff?.prompt_preamble) return r.limitHitHandoff;
      if (r.error?.code === "rate_limited") {
        return {
          handoff_id: "",
          from_provider: r.provider,
          to_provider: r.provider === "claude-code" ? "codex" : "claude-code",
          file_path: "",
          reason: "rate_limited",
          prompt_preamble: "",
          changed_files: [] as string[],
        };
      }
    }
    return null;
  }, [runsState.runs, threadRoot]);
  const [dismissedHandoff, setDismissedHandoff] = useState<string | null>(null);

  // Live slash-command detection when user types `/` at the start of an empty composer
  const slashQuery = draft.startsWith("/") && !draft.includes("\n") && !draft.includes(" ") ? draft : null;
  const visiblePacks = useMemo(
    () => filterWorkflowPacks(slashQuery ?? packQ),
    [slashQuery, packQ],
  );

  const applyPack = (pack: WorkflowPack) => {
    if (pack.tier === "pro" && !license.isPro) {
      setLockedPack(pack);
      setPacksOpen(false);
      return;
    }
    setDraft(pack.prompt);
    setRunMode?.(pack.recommendedMode);
    setPacksOpen(false);
    setPackQ("");
    setLockedPack(null);
    toast.info(`Loaded workflow: ${pack.name}`);
    setTimeout(() => textareaRef.current?.focus(), 20);
  };

  const applyQuickPrompt = (chip: (typeof QUICK_PROMPTS)[number]) => {
    setDraft(chip.prompt);
    if (chip.mode) setRunMode?.(chip.mode);
    setTimeout(() => textareaRef.current?.focus(), 20);
  };

  useEffect(() => {
    if (!fullWarningOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setFullWarningOpen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullWarningOpen]);

  useSyncExternalStore(attentionStore.subscribe, attentionStore.getSnapshot);
  const threadAttn = threadRoot ? attentionStore.forThread(threadRoot) : undefined;
  const cost = costLabel(threadAttn);
  const showCost = !!threadRoot && (cost.warn || cost.text !== "cost unknown");
  const effectiveProvider = pin ? pin.provider : providerSel;
  const selectedInfo = providers.find((p) => p.id === effectiveProvider);

  // Live model catalog when the selected provider changes.
  useEffect(() => {
    let dead = false;
    if (!effectiveProvider || effectiveProvider === "local" || effectiveProvider === "muse-bridge") {
      setLiveModels([]);
      return;
    }
    setModelsBusy(true);
    api
      .providerListModels(effectiveProvider)
      .then((ms) => {
        if (!dead) setLiveModels(ms);
      })
      .catch(() => {
        if (!dead) setLiveModels(selectedInfo?.models ?? []);
      })
      .finally(() => {
        if (!dead) setModelsBusy(false);
      });
    return () => {
      dead = true;
    };
  }, [effectiveProvider, selectedInfo?.models]);

  const modelOptions = liveModels.length > 0 ? liveModels : selectedInfo?.models ?? [];
  const trimmedModel = model.trim();
  const isUnlistedCustomModel =
    !!trimmedModel &&
    effectiveProvider !== "local" &&
    effectiveProvider !== "muse-bridge" &&
    !modelOptions.includes(trimmedModel);

  const saveCustomModel = async () => {
    if (!isUnlistedCustomModel || !api.isTauri) return;
    try {
      const saved = await api.providerSaveCustomModel(effectiveProvider, trimmedModel);
      setLiveModels((prev) => Array.from(new Set([...saved, ...prev])));
      toast.info(`Saved custom model "${trimmedModel}" for ${selectedInfo?.name || effectiveProvider}.`);
    } catch (e) {
      toast.error(`Could not save model: ${String(e)}`);
    }
  };

  const runVerify = async () => {
    if (!api.isTauri) {
      toast.info("Real test verification runs in CodeVeen Desktop.");
      return;
    }
    setVerifyBusy(true);
    try {
      const r = await api.safetyVerifyReceipt(projectCwd ?? null, null);
      setVerifyReceipt(r);
      if (r.passed) {
        toast.info(`Verified PASS: ${r.passed_tests}/${r.total_tests} tests passed.`);
      } else if (r.status === "zero_tests") {
        toast.error("Verification FAILED: 0 tests ran (empty suite cannot pass).");
      } else {
        toast.error(`Verification FAILED (${r.status}): ${r.failed_tests} failed.`);
      }
    } catch (e) {
      toast.error(`Verify failed: ${String(e)}`);
    } finally {
      setVerifyBusy(false);
    }
  };

  const runUndoLast = async () => {
    if (!latestUndoableRun || !api.isTauri) return;
    setUndoBusy(true);
    try {
      const res = await api.safetyUndoRun(latestUndoableRun.run_id, projectCwd ?? null);
      toast.info(`Undid last run: restored ${res.restored_files} file(s), removed ${res.removed_new_files} new file(s).`);
    } catch (e) {
      toast.error(`Undo failed: ${String(e)}`);
    } finally {
      setUndoBusy(false);
    }
  };

  const submitHandoff = async () => {
    const target = handoffTarget || providers.find((p) => p.id !== effectiveProvider)?.id || "codex";
    setHandoffBusy(true);
    try {
      const pkt = await api.safetyCreateHandoff({
        cwd: projectCwd ?? null,
        threadRoot: threadRoot ?? null,
        fromProvider: effectiveProvider,
        toProvider: target,
        reason: handoffReason,
        summary: draft.trim() || `Continue current thread from ${effectiveProvider} without losing context.`,
      });
      setProviderSel(target);
      if (pin) onPinChange(target);
      setDraft(pkt.prompt_preamble);
      setHandoffOpen(false);
      toast.info(
        `Handed off to ${target} — context saved to Memory & ${pkt.file_path.split("/").pop() ?? "handoff"}.`,
      );
      setTimeout(() => textareaRef.current?.focus(), 20);
    } catch (e) {
      toast.error(`Handoff failed: ${String(e)}`);
    } finally {
      setHandoffBusy(false);
    }
  };

  const effectiveAuth = auth[effectiveProvider];
  const authBlocked =
    effectiveProvider !== "local" &&
    effectiveProvider !== "muse-bridge" &&
    effectiveAuth?.state === "not-authenticated";
  const providerGone =
    effectiveProvider !== "local" &&
    effectiveProvider !== "muse-bridge" &&
    (effectiveAuth?.state === "not-installed" || selectedInfo?.status === "not-found");
  const providerLabel = selectedInfo?.name || effectiveProvider;
  const [pickerQ, setPickerQ] = useState("");

  const pickerFiles = useMemo(() => {
    const q = pickerQ.toLowerCase();
    return files
      .filter((f) => !q || f.rel.toLowerCase().includes(q))
      .slice(0, 14);
  }, [files, pickerQ]);

  const toggleAttach = (path: string) => {
    setAttachments(
      attachments.includes(path)
        ? attachments.filter((p) => p !== path)
        : [...attachments, path],
    );
  };

  const togglePicker = () => {
    const next = !pickerOpen;
    setPickerOpen(next);
    if (next && files.length === 0 && onLoadFiles) onLoadFiles();
  };

  const normalizedPerm: "ask" | "auto" | "full" =
    permissionMode === "full"
      ? "full"
      : permissionMode === "auto"
        ? "auto"
        : "ask";

  const handoffChoices = providers.filter((p) => p.id !== effectiveProvider && p.id !== "muse-bridge");

  const acceptAutoHandoff = async () => {
    if (!autoHandoff) return;
    const target = autoHandoff.to_provider || handoffChoices[0]?.id || "codex";
    setDismissedHandoff(autoHandoff.handoff_id || autoHandoff.reason);
    if (autoHandoff.prompt_preamble) {
      setProviderSel(target);
      if (pin) onPinChange(target);
      setDraft(autoHandoff.prompt_preamble);
      if (api.isTauri) {
        try {
          const perm =
            permissionMode === "supervised" || permissionMode === "auto" ? "auto" : normalizedPerm;
          await api.runsStart(
            {
              provider: target,
              model: model || undefined,
              prompt: autoHandoff.prompt_preamble,
              threadRoot: threadRoot ?? undefined,
              permissionMode: perm,
              cwd: projectCwd,
            },
            () => {},
          );
          toast.info(`Continuing on ${target} with limit-hit handoff — run started.`);
        } catch (e) {
          toast.error(`Handoff run failed: ${String(e)}`);
        }
      } else {
        toast.info(`Switched to ${target} — press Send to continue with handoff context.`);
        setTimeout(() => textareaRef.current?.focus(), 20);
      }
      return;
    }
    setHandoffTarget(target);
    setHandoffReason(autoHandoff.reason.includes("rate") ? "Hit usage limit" : autoHandoff.reason);
    setHandoffOpen(true);
  };

  const showHandoffBanner =
    !!autoHandoff &&
    dismissedHandoff !== (autoHandoff.handoff_id || autoHandoff.reason) &&
    (autoHandoff.reason.includes("rate") || !!autoHandoff.prompt_preamble);

  return (
    <div className="border-t border-line bg-bg px-4 py-2.5">
      <div className="mx-auto w-full max-w-[840px]">
        {showHandoffBanner && autoHandoff && (
          <div
            data-testid="limit-hit-handoff-banner"
            className="mb-2 flex flex-wrap items-center gap-2 rounded-[10px] border border-amber/40 bg-amber/10 px-3 py-2 text-[11.5px] text-amber2"
          >
            <span className="font-semibold">
              {autoHandoff.prompt_preamble
                ? `Usage limit hit — handoff packet ready → ${autoHandoff.to_provider}`
                : "Usage limit hit — hand off to another provider without re-explaining"}
            </span>
            <button
              type="button"
              data-testid="accept-auto-handoff"
              onClick={acceptAutoHandoff}
              className="rounded-[6px] border border-amber/50 bg-amber/20 px-2 py-0.5 font-medium hover:bg-amber/30"
            >
              Continue on {autoHandoff.to_provider || "another agent"}
            </button>
            <button
              type="button"
              onClick={() => setDismissedHandoff(autoHandoff.handoff_id || autoHandoff.reason)}
              className="ml-auto opacity-75 hover:opacity-100"
              aria-label="Dismiss handoff banner"
            >
              <Icon d={ICONS.x} size={12} />
            </button>
          </div>
        )}
        {/* Real Test Verification Receipt banner */}
        {verifyReceipt && (
          <div
            data-testid="verify-receipt"
            className={`mb-2 rounded-[10px] border px-3 py-2 text-[11.5px] ${
              verifyReceipt.passed
                ? "border-green/40 bg-green/8 text-green"
                : "border-red/40 bg-red/8 text-red"
            }`}
          >
            <div className="flex items-center gap-2">
              <span className="font-bold">
                {verifyReceipt.passed
                  ? `✓ VERIFIED PASS · ${verifyReceipt.passed_tests}/${verifyReceipt.total_tests} tests`
                  : verifyReceipt.status === "zero_tests"
                    ? "✗ VERIFY FAILED · 0 tests ran (cannot claim pass)"
                    : `✗ VERIFY FAILED (${verifyReceipt.status}) · ${verifyReceipt.failed_tests} failed / ${verifyReceipt.total_tests} total`}
              </span>
              <span className="font-mono text-[10px] opacity-80">
                {verifyReceipt.command || "no runner"} · {verifyReceipt.duration_ms}ms · {verifyReceipt.changed_files.length} changed file(s)
              </span>
              <button
                type="button"
                onClick={() => setVerifyReceipt(null)}
                className="ml-auto opacity-75 hover:opacity-100"
                aria-label="Dismiss verification receipt"
              >
                <Icon d={ICONS.x} size={12} />
              </button>
            </div>
            {!verifyReceipt.passed && verifyReceipt.output_tail && (
              <pre className="mt-1.5 max-h-[110px] overflow-auto rounded bg-black/30 p-2 font-mono text-[10px] text-ink/90">
                {verifyReceipt.output_tail}
              </pre>
            )}
          </div>
        )}

        <div className="rounded-xl border border-line2/80 bg-panel px-3 py-2.5 shadow-lg transition-colors focus-within:border-amber/40">
          {(providerGone || authBlocked || sendError) && (
            <div className="mb-2 flex items-center gap-2 rounded-[8px] border border-red/35 bg-red/8 px-2.5 py-1.5 text-[12px] text-red">
              <span className="min-w-0 flex-1 truncate">
                {sendError
                  ? `${sendError.code}: ${sendError.message}`
                  : providerGone
                    ? `${providerLabel} is not installed on this PC, so this message cannot run.`
                    : `${providerLabel} is not authenticated — connect it before sending.`}
              </span>
              {(authBlocked || sendError?.code === "provider_not_authenticated" || providerGone) && (
                <button
                  type="button"
                  onClick={onConnectProvider}
                  className="flex-none rounded-[6px] border border-amber/40 bg-amber/10 px-2 py-0.5 text-[11px] font-semibold text-amber2"
                >
                  Connect
                </button>
              )}
            </div>
          )}

          {sendError?.code === "prompt_too_large" && (
            <div className="mb-2 rounded-[8px] border border-amber/35 bg-amber/8 px-2.5 py-1.5 text-[11.5px] text-amber2">
              The message plus attached context exceeds the prompt budget. Remove an attachment or trim the message and send again — nothing was sent.
            </div>
          )}

          {lockedPack && (
            <div className="mb-2 flex items-center gap-2 rounded-[8px] border border-amber/35 bg-amber/8 px-2.5 py-2 text-[11.5px]">
              <span className="text-amber2"><Icon d={ICONS.crown} size={13} /></span>
              <span className="min-w-0 flex-1 text-muted">
                <b className="text-ink">{lockedPack.name}</b> is included in CodeVeen Pro.
              </span>
              <button
                type="button"
                onClick={() => {
                  setLockedPack(null);
                  openBillingSettings();
                }}
                className="flex-none rounded-[6px] bg-amber px-2.5 py-1 text-[11px] font-semibold text-amber-ink hover:opacity-90"
              >
                Unlock Pro
              </button>
              <button
                type="button"
                onClick={() => setLockedPack(null)}
                className="text-faint hover:text-ink"
                aria-label="Dismiss"
              >
                <Icon d={ICONS.x} size={12} />
              </button>
            </div>
          )}

          {(contextLabel || attachments.length > 0) && (
            <div className="mb-2 flex flex-wrap items-center gap-1.5">
              {contextLabel && (
                <span
                  className="inline-flex items-center gap-1 rounded-[6px] border border-line bg-panel2 px-2 py-0.5 font-mono text-[10.5px] text-muted"
                  title="Active editor file and selection attached automatically"
                >
                  <Icon d={ICONS.editor} size={11} />
                  {contextLabel}
                </span>
              )}
              {attachments.map((p) => (
                <span
                  key={p}
                  className="inline-flex items-center gap-1 rounded-[6px] border border-amber/35 bg-amber/10 px-2 py-0.5 font-mono text-[10.5px] text-amber2"
                >
                  {relLabel(p)}
                  <button type="button" onClick={() => toggleAttach(p)} title="Remove attachment" className="hover:text-ink">
                    <Icon d={ICONS.x} size={10} />
                  </button>
                </span>
              ))}
            </div>
          )}

          <textarea
            ref={textareaRef}
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            rows={2}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault();
                onSend();
              }
            }}
            placeholder="Ask your agent to build, inspect, or refactor… (Enter to send, Shift+Enter for newline)"
            className="max-h-[200px] w-full resize-none bg-transparent text-[13px] leading-relaxed text-ink outline-none placeholder:text-faint"
          />

          {/* Compact utility row: Quick prompts (when empty) + Safety actions (Undo / Verify / Hand off) */}
          <div className="mt-1.5 flex flex-wrap items-center gap-1" data-testid="safety-bar">
            {!draft.trim() && QUICK_PROMPTS.map((chip) => (
              <button
                key={chip.id}
                type="button"
                onClick={() => applyQuickPrompt(chip)}
                title={`Prompt template: ${chip.prompt}`}
                className="rounded-[6px] border border-line bg-panel2 px-2 py-0.5 text-[10.5px] font-medium text-muted transition-colors hover:border-line2 hover:text-ink"
              >
                {chip.label}
              </button>
            ))}

            <div className="ml-auto flex flex-wrap items-center gap-1">
              {api.isTauri && latestUndoableRun && (
                <button
                  type="button"
                  data-testid="undo-last-run"
                  disabled={undoBusy}
                  onClick={() => void runUndoLast()}
                  title="Restore modified, deleted, untracked & .env files from the pre-run snapshot"
                  className="rounded-[6px] border border-amber/35 bg-amber/10 px-2 py-0.5 text-[10.5px] font-medium text-amber2 hover:bg-amber/15 disabled:opacity-40"
                >
                  {undoBusy ? "Undoing…" : "↺ Undo run"}
                </button>
              )}
              {api.isTauri && (
                <button
                  type="button"
                  data-testid="verify-tests-btn"
                  disabled={verifyBusy}
                  onClick={() => void runVerify()}
                  title="Run real test suite now — 0 tests = FAIL, shows exact counts & changed files"
                  className="rounded-[6px] border border-line bg-panel2 px-2 py-0.5 text-[10.5px] font-medium text-muted hover:border-green/40 hover:text-green disabled:opacity-40"
                >
                  {verifyBusy ? "Verifying…" : "✓ Verify tests"}
                </button>
              )}
              <button
                type="button"
                data-testid="handoff-btn"
                onClick={() => {
                  setHandoffTarget(handoffChoices[0]?.id ?? "codex");
                  setHandoffOpen((v) => !v);
                }}
                title="Hit a usage limit? Write a structured handoff packet + context memory and switch provider cleanly"
                className="rounded-[6px] border border-line bg-panel2 px-2 py-0.5 text-[10.5px] font-medium text-muted hover:border-amber/40 hover:text-amber2"
              >
                ⇄ Hand off
              </button>
            </div>
          </div>

          <div className="relative mt-2 flex items-center gap-1.5 border-t border-line/60 pt-2">
            {/* Left: attachments, packs, whiteboard */}
            <button
              type="button"
              onClick={togglePicker}
              title="Attach a project file"
              aria-label="Attach a project file"
              aria-expanded={pickerOpen}
              className={`grid h-[28px] w-[28px] flex-none place-items-center rounded-[7px] border transition-colors ${
                pickerOpen
                  ? "border-amber/40 bg-amber/10 text-amber2"
                  : "border-line bg-panel2 text-muted hover:text-ink"
              }`}
            >
              <Icon d={ICONS.attach} size={14} />
            </button>
            <button
              type="button"
              onClick={() => {
                setPickerOpen(false);
                setPacksOpen((v) => !v);
              }}
              title="Workflow packs (or type / in composer)"
              aria-label="Workflow packs"
              aria-expanded={packsOpen}
              className={`grid h-[28px] w-[28px] flex-none place-items-center rounded-[7px] border transition-colors ${
                packsOpen
                  ? "border-amber/40 bg-amber/10 text-amber2"
                  : "border-line bg-panel2 text-muted hover:text-ink"
              }`}
            >
              <Icon d={ICONS.sparkles} size={14} />
            </button>
            <button
              type="button"
              onClick={onOpenDrawing}
              title="Open whiteboard"
              aria-label="Open the drawing canvas"
              className="grid h-[28px] w-[28px] flex-none place-items-center rounded-[7px] border border-line bg-panel2 text-muted transition-colors hover:text-ink"
            >
              <Icon d={ICONS.drawing} size={14} />
            </button>

            <span className="mx-0.5 h-4 w-px flex-none bg-line" />

            {/* Provider & Live/Custom Model selector */}
            <div className="flex min-w-0 items-center gap-1">
              {pin && (
                <span
                  title={`Pinned to ${pin.provider}${pin.model ? ` (${pin.model})` : ""} in ${pin.cwd}`}
                  className="flex h-[28px] flex-none items-center gap-1 rounded-[7px] border border-amber/35 bg-amber/10 px-1.5 text-[10.5px] font-medium text-amber2"
                >
                  <Icon d={ICONS.pin} size={11} />
                </span>
              )}
              <select
                value={effectiveProvider}
                onChange={(e) => {
                  setProviderSel(e.target.value);
                  if (pin) onPinChange(e.target.value);
                }}
                title={pin ? "Pinned provider for this thread (changing repins)" : "Choose provider"}
                className="h-[28px] max-w-[155px] truncate rounded-[7px] border border-line bg-panel2 px-2 text-[11.5px] text-ink outline-none transition-colors hover:border-line2 focus:border-amber/40"
              >
                {providers.filter((pr) => pr.id !== "muse-bridge" && pr.id !== "local").map((pr) => (
                  <option key={pr.id} value={pr.id}>
                    {pr.name}
                    {pr.kind === "model-endpoint" ? " [API]" : ""}
                    {auth[pr.id]?.state === "not-authenticated"
                      ? " (sign in)"
                      : auth[pr.id]?.state === "unreachable"
                        ? " (offline)"
                        : ""}
                  </option>
                ))}
              </select>
              <input
                list="codeveen-composer-models"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && isUnlistedCustomModel) {
                    e.preventDefault();
                    void saveCustomModel();
                  }
                }}
                placeholder={modelsBusy ? "…" : modelOptions[0] || "model"}
                title={modelOptions.length ? `${modelOptions.length} live models — type any new model ID and press Enter to save` : "Type any model ID"}
                className="hidden h-[28px] w-[118px] rounded-[7px] border border-line bg-panel2 px-2 text-[11px] text-muted outline-none placeholder:text-faint focus:border-amber/40 focus:text-ink sm:block"
              />
              {isUnlistedCustomModel && api.isTauri && (
                <button
                  type="button"
                  onClick={() => void saveCustomModel()}
                  title={`Save "${trimmedModel}" to this provider's model list`}
                  className="hidden h-[28px] flex-none rounded-[6px] border border-amber/40 bg-amber/10 px-1.5 text-[10px] font-semibold text-amber2 sm:block"
                >
                  Save
                </button>
              )}
              <datalist id="codeveen-composer-models">
                {modelOptions.slice(0, 120).map((m) => (
                  <option key={m} value={m} />
                ))}
              </datalist>
            </div>

            <div className="flex-1" />

            {/* Right: Act/Plan, 3-mode real permissions (Ask · Auto · Full), cost, send */}
            {setRunMode && (
              <span
                className="flex h-[28px] flex-none overflow-hidden rounded-[7px] border border-line bg-panel2"
                title="Plan: agent proposes steps first for your sign-off. Act: runs directly."
              >
                <button
                  type="button"
                  onClick={() => setRunMode("act")}
                  className={`px-2 text-[11px] font-medium transition-colors ${
                    runMode === "act" ? "bg-amber/15 text-amber2" : "text-muted hover:text-ink"
                  }`}
                >
                  Act
                </button>
                <button
                  type="button"
                  onClick={() => setRunMode("plan")}
                  className={`px-2 text-[11px] font-medium transition-colors ${
                    runMode === "plan" ? "bg-amber/15 text-amber2" : "text-muted hover:text-ink"
                  }`}
                >
                  Plan
                </button>
              </span>
            )}

            {/* 3-mode permission selector: Ask · Auto · Full (Destructive Guard always active) */}
            <span
              data-testid="permission-toggle"
              className="flex h-[28px] flex-none overflow-hidden rounded-[7px] border border-line bg-panel2"
              title="Ask: prompts before writes · Auto: edits workspace freely + pre-run Undo snapshot · Full: autonomous provider flags. Destructive command guard is ALWAYS ON."
            >
              <button
                type="button"
                onClick={() => setPermissionMode("ask", false)}
                className={`px-2 text-[10.5px] font-medium transition-colors ${
                  normalizedPerm === "ask" ? "bg-panel3 text-ink" : "text-muted hover:text-ink"
                }`}
              >
                Ask
              </button>
              <button
                type="button"
                onClick={() => setPermissionMode("auto", false)}
                className={`px-2 text-[10.5px] font-medium transition-colors ${
                  normalizedPerm === "auto" ? "bg-amber/15 text-amber2" : "text-muted hover:text-ink"
                }`}
              >
                Auto
              </button>
              <button
                type="button"
                onClick={() => {
                  if (normalizedPerm === "full") return;
                  setFullConfirmed(false);
                  setFullWarningOpen(true);
                }}
                className={`px-2 text-[10.5px] font-medium transition-colors ${
                  normalizedPerm === "full" ? "bg-red/15 text-red" : "text-muted hover:text-ink"
                }`}
              >
                Full
              </button>
            </span>

            {showCost && (
              <span
                className={`hidden h-[28px] flex-none items-center rounded-[7px] border px-2 font-mono text-[10.5px] lg:inline-flex ${
                  cost.warn
                    ? "border-amber/50 bg-amber/10 font-semibold text-amber2"
                    : "border-line bg-panel2 text-muted"
                }`}
                title={
                  threadAttn
                    ? `Thread cost (${threadAttn.cost_kind}) · soft $${threadAttn.budget_usd.toFixed(2)} · hard $${threadAttn.budget_hard_usd.toFixed(2)}`
                    : "Thread cost"
                }
              >
                {cost.warn ? "⚠ " : ""}{cost.text}
              </span>
            )}

            <button
              type="button"
              onClick={onSend}
              disabled={!draft.trim() || sending}
              aria-label="Send message"
              title="Send message (Enter)"
              className="grid h-[28px] w-[30px] flex-none place-items-center rounded-[7px] bg-amber text-amber-ink transition-opacity hover:opacity-90 disabled:opacity-35"
            >
              <Icon d={ICONS.send} size={14} sw={2.2} />
            </button>

            {/* Hand off popover */}
            {handoffOpen && (
              <div className="absolute bottom-[38px] right-0 z-40 w-[340px] max-w-[calc(100vw-48px)] rounded-xl border border-amber/40 bg-panel2 p-3 shadow-2xl">
                <div className="mb-2 flex items-center justify-between">
                  <span className="font-mono text-[10.5px] font-semibold uppercase tracking-[0.12em] text-amber2">
                    Hand off thread
                  </span>
                  <button type="button" onClick={() => setHandoffOpen(false)} className="text-faint hover:text-ink">
                    <Icon d={ICONS.x} size={12} />
                  </button>
                </div>
                <p className="mb-2 text-[11px] leading-snug text-muted">
                  Saves a structured handoff packet + Context Memory (branch, changed files, goal) and switches provider — zero re-explaining.
                </p>
                <div className="flex flex-col gap-1.5">
                  <select
                    value={handoffTarget}
                    onChange={(e) => setHandoffTarget(e.target.value)}
                    className="rounded-[7px] border border-line bg-panel px-2 py-1.5 text-[11.5px] text-ink outline-none"
                  >
                    {handoffChoices.map((p) => (
                      <option key={p.id} value={p.id}>
                        Switch to: {p.name}
                      </option>
                    ))}
                  </select>
                  <select
                    value={handoffReason}
                    onChange={(e) => setHandoffReason(e.target.value)}
                    className="rounded-[7px] border border-line bg-panel px-2 py-1.5 text-[11.5px] text-ink outline-none"
                  >
                    <option value="Hit usage limit">Reason: Hit usage / rate limit</option>
                    <option value="Second opinion">Reason: Second opinion / review</option>
                    <option value="Cheaper or faster model">Reason: Cheaper / faster model</option>
                    <option value="Provider error">Reason: Provider timed out or errored</option>
                  </select>
                  <button
                    type="button"
                    disabled={handoffBusy}
                    onClick={() => void submitHandoff()}
                    className="mt-1 rounded-[7px] bg-amber px-3 py-1.5 text-[11.5px] font-semibold text-amber-ink hover:opacity-90 disabled:opacity-40"
                  >
                    {handoffBusy ? "Creating handoff…" : "Create handoff & switch"}
                  </button>
                </div>
              </div>
            )}

            {fullWarningOpen && (
              <div data-testid="full-access-warning" className="fixed inset-0 z-[90] grid place-items-center bg-black/60 backdrop-blur-sm">
                <div
                  role="dialog"
                  aria-modal="true"
                  aria-labelledby="full-access-title"
                  className="w-[460px] max-w-[92vw] rounded-[14px] border border-red/40 bg-panel2 px-5 py-4 shadow-2xl"
                >
                  <div id="full-access-title" className="text-[14px] font-semibold text-red">⚠ Full access (guards still active)</div>
                  <div className="mt-1.5 text-[12.5px] leading-relaxed text-muted">
                    In Full access the agent runs <b className="text-ink">without provider approval prompts</b> for
                    edits and commands in this thread. CodeVeen still takes a <b className="text-ink">pre-run Undo snapshot</b> (including untracked & <code className="font-mono">.env</code> files) and keeps the <b className="text-ink">Destructive Command Guard</b> active against <code className="font-mono">rm -rf</code>, <code className="font-mono">git reset --hard</code>, and force-pushes.
                  </div>
                  <label className="mt-3 flex cursor-pointer items-start gap-2 text-[12px] text-muted">
                    <input
                      type="checkbox"
                      checked={fullConfirmed}
                      onChange={(e) => setFullConfirmed(e.target.checked)}
                      className="mt-0.5"
                    />
                    I understand the agent will act without approval prompts in this thread.
                  </label>
                  <div className="mt-3.5 flex justify-end gap-1.5">
                    <button
                      type="button"
                      onClick={() => setFullWarningOpen(false)}
                      className="rounded-[8px] border border-line px-3 py-1.5 text-[12px] font-semibold text-muted hover:text-ink"
                    >
                      Stay in Auto / Ask
                    </button>
                    <button
                      type="button"
                      data-testid="full-access-confirm"
                      disabled={!fullConfirmed}
                      onClick={() => {
                        setPermissionMode("full", true);
                        setFullWarningOpen(false);
                      }}
                      className="rounded-[8px] border border-red/45 bg-red/10 px-3 py-1.5 text-[12px] font-semibold text-red disabled:opacity-40"
                    >
                      Enable Full access
                    </button>
                  </div>
                </div>
              </div>
            )}

            {(packsOpen || slashQuery !== null) && (
              <div className="absolute bottom-[38px] left-0 z-40 w-[440px] max-w-[calc(100vw-48px)] overflow-hidden rounded-xl border border-line2 bg-panel2 shadow-2xl">
                <div className="flex items-center gap-2 border-b border-line px-3 py-2">
                  <span className="text-amber2"><Icon d={ICONS.sparkles} size={13} /></span>
                  {slashQuery !== null ? (
                    <span className="font-mono text-[11.5px] text-amber2">Workflows matching {slashQuery}</span>
                  ) : (
                    <input
                      autoFocus
                      value={packQ}
                      onChange={(e) => setPackQ(e.target.value)}
                      placeholder="Filter workflow packs (/pr-walkthrough, /security…)"
                      className="w-full bg-transparent text-[12px] outline-none placeholder:text-faint"
                    />
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      setPacksOpen(false);
                      if (slashQuery !== null) setDraft("");
                    }}
                    className="ml-auto text-faint hover:text-ink"
                  >
                    <Icon d={ICONS.x} size={12} />
                  </button>
                </div>
                <div className="max-h-[280px] overflow-y-auto p-1.5">
                  {visiblePacks.map((pack) => {
                    const locked = pack.tier === "pro" && !license.isPro;
                    return (
                      <button
                        type="button"
                        key={pack.id}
                        onClick={() => applyPack(pack)}
                        className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left transition-colors hover:bg-panel3"
                      >
                        <span className={`mt-0.5 flex-none ${locked ? "text-amber2" : "text-green"}`}>
                          <Icon d={locked ? ICONS.crown : ICONS.sparkles} size={13} />
                        </span>
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-1.5">
                            <span className="font-mono text-[11.5px] font-semibold text-ink">{pack.slash}</span>
                            <span className="truncate text-[11.5px] text-muted">{pack.name}</span>
                            <span
                              className={`ml-auto flex-none rounded px-1.5 py-px font-mono text-[9.5px] uppercase ${
                                pack.tier === "pro"
                                  ? locked
                                    ? "border border-amber/40 bg-amber/10 text-amber2"
                                    : "border border-green/30 bg-green/10 text-green"
                                  : "bg-panel text-faint"
                              }`}
                            >
                              {pack.tier === "pro" ? (locked ? "Pro" : "Pro ✓") : "Free"}
                            </span>
                          </div>
                          <div className="mt-0.5 line-clamp-1 text-[11px] text-faint">{pack.tagline}</div>
                        </div>
                      </button>
                    );
                  })}
                  {visiblePacks.length === 0 && (
                    <div className="px-3 py-3 text-[12px] text-faint">No matching workflow packs.</div>
                  )}
                </div>
              </div>
            )}

            {pickerOpen && (
              <div className="absolute bottom-[38px] left-0 z-40 w-[380px] max-w-[calc(100vw-48px)] overflow-hidden rounded-xl border border-line2 bg-panel2 shadow-2xl">
                <div className="flex items-center gap-2 border-b border-line px-3 py-2">
                  <Icon d={ICONS.search} size={13} />
                  <input
                    autoFocus
                    value={pickerQ}
                    onChange={(e) => setPickerQ(e.target.value)}
                    placeholder="Attach a workspace file…"
                    className="w-full bg-transparent text-[12.5px] outline-none placeholder:text-faint"
                  />
                  <button type="button" onClick={() => setPickerOpen(false)} className="text-faint hover:text-ink">
                    <Icon d={ICONS.x} size={12} />
                  </button>
                </div>
                <div className="max-h-[240px] overflow-y-auto p-1.5">
                  {pickerFiles.map((f) => (
                    <button
                      type="button"
                      key={f.path}
                      onClick={() => toggleAttach(f.path)}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] hover:bg-panel3"
                    >
                      <span className={attachments.includes(f.path) ? "text-amber2" : "text-faint"}>
                        <Icon d={attachments.includes(f.path) ? ICONS.check : ICONS.file} size={13} />
                      </span>
                      <span className="truncate font-mono">{f.rel}</span>
                    </button>
                  ))}
                  {pickerFiles.length === 0 && (
                    <div className="px-3 py-3 text-[12px] text-faint">
                      No matching files found in this workspace.
                    </div>
                  )}
                </div>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
