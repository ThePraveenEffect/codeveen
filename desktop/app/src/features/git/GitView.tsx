// Source Control view: repo registry + groups, unique-commit
import { usePersistedSize } from "../../shared/layout";
import { ResizeHandle } from "../../widgets/ResizeHandle";
// safety banner, changes with checkbox staging, commit with an
// exact-file-list confirm, diff in the editor column, danger zone
// (discard/stash behind confirms; push is terminal-only in v1).
import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import * as api from "../../services/tauri";
import { ICONS, Icon } from "../../shared/icons";
import type { FileStatus } from "../../shared/types";
import { DiffView } from "./DiffView";
import {
  activeStatus,
  gitStore,
  groupUniqueTotal,
  type FileMode,
} from "./gitStore";

function relTime(iso: string): string {
  const t = new Date(iso).getTime();
  if (Number.isNaN(t)) return "";
  const s = Math.max(1, Math.floor((Date.now() - t) / 1000));
  if (s < 60) return `${s}s ago`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  const d = Math.floor(h / 24);
  if (d < 30) return `${d}d ago`;
  return new Date(iso).toLocaleDateString();
}

function letterOf(f: FileStatus): string {
  switch (f.kind) {
    case "added": return "A";
    case "deleted": return "D";
    case "renamed": return "R";
    case "copied": return "C";
    case "typechange": return "T";
    case "untracked": return "?";
    case "conflicted": return "U";
    default: return "M";
  }
}

const letterColor: Record<string, string> = {
  M: "text-amber2",
  A: "text-green",
  D: "text-red",
  R: "text-blue",
  C: "text-blue",
  T: "text-violet",
  "?": "text-muted",
  U: "text-red",
};

function splitPath(p: string): { name: string; dir: string } {
  const i = p.lastIndexOf("/");
  return i < 0 ? { name: p, dir: "" } : { name: p.slice(i + 1), dir: p.slice(0, i) };
}

type ConfirmState = {
  title: string;
  lines: string[];
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => void;
};

function ConfirmModal({ c, onClose }: { c: ConfirmState; onClose: () => void }) {
  const cancelRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    cancelRef.current?.focus();
  }, []);
  return (
    <div className="fixed inset-0 z-50 grid place-items-center bg-black/60" onClick={onClose}>
      <div
        className="hardware-panel w-[520px] max-w-[92vw] rounded-[12px] p-5"
        onClick={(e) => e.stopPropagation()}
      >
        <div className="text-[15px] font-semibold text-ink">{c.title}</div>
        <div className="mt-3 max-h-[320px] overflow-auto rounded-[8px] bg-panel2 p-3 font-mono text-[12px] leading-[19px] text-muted">
          {c.lines.map((l, i) => (
            <div key={i} className={l.startsWith("!") ? "text-red" : l.startsWith(">") ? "text-ink" : ""}>
              {l.replace(/^[!>]/, "")}
            </div>
          ))}
        </div>
        <div className="mt-4 flex justify-end gap-2">
          <button
            ref={cancelRef}
            onClick={onClose}
            className="rounded-[8px] border border-line2 px-3.5 py-1.5 text-[12.5px] text-ink hover:bg-panel3"
          >
            Cancel
          </button>
          <button
            onClick={() => {
              onClose();
              c.onConfirm();
            }}
            className={`rounded-[8px] px-3.5 py-1.5 text-[12.5px] font-semibold ${
              c.danger ? "bg-red text-[#2a0a0a]" : "bg-amber text-amber-ink"
            }`}
          >
            {c.confirmLabel}
          </button>
        </div>
      </div>
    </div>
  );
}

export function GitView({
  panelSlotRef,
  panelMaximized,
  gitCollapsed,
  onToggleGit,
}: {
  panelSlotRef: (el: HTMLDivElement | null) => void;
  panelMaximized: boolean;
  gitCollapsed: boolean;
  onToggleGit: () => void;
}) {
  const [gitW, setGitW] = usePersistedSize("gitSidebar", { min: 260, max: 560, fallback: 348 });
  const s = useSyncExternalStore(gitStore.subscribe, gitStore.getSnapshot);
  const status = activeStatus(s);
  const [commitMsg, setCommitMsg] = useState("");
  const [confirm, setConfirm] = useState<ConfirmState | null>(null);
  const [manageOpen, setManageOpen] = useState(false);
  const [stashMsg, setStashMsg] = useState("");
  const [stashUntracked, setStashUntracked] = useState(false);
  const [groupDrafts, setGroupDrafts] = useState<Record<string, string>>({});

  useEffect(() => {
    gitStore.loadAll();
  }, []);

  // Autotest bridge: the harness drives the real commit confirm flow.
  useEffect(() => {
    const onModal = () => {
      setCommitMsg("sandbox: panel commit proof");
      setTimeout(() => {
        openCommitConfirm("sandbox: panel commit proof");
        api.autotestLog("git-commit-modal-ready");
      }, 300);
    };
    const onConfirm = () => {
      setConfirm((c) => {
        if (c) {
          const fn = c.onConfirm;
          setTimeout(fn, 50);
        }
        return null;
      });
    };
    window.addEventListener("codeveen-git-autotest-modal", onModal);
    window.addEventListener("codeveen-git-autotest-confirm", onConfirm);
    return () => {
      window.removeEventListener("codeveen-git-autotest-modal", onModal);
      window.removeEventListener("codeveen-git-autotest-confirm", onConfirm);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status]);

  const groupUniques = useMemo(() => {
    if (!status || !s.registry) return [];
    return s.registry.repos
      .filter((r) => r.group === status.group && !r.is_canonical)
      .flatMap((r) => {
        const u = s.uniques[r.root];
        return u ? u.commits.map((c) => ({ ...c, holder: r.name, canonical: u.canonical_name ?? "canonical" })) : [];
      });
  }, [s.registry, s.uniques, status]);

  const canonicalName = useMemo(() => {
    if (!status || !s.registry) return null;
    return s.registry.repos.find((r) => r.group === status.group && r.is_canonical)?.name ?? null;
  }, [s.registry, status]);

  function openCommitConfirm(msgOverride?: string) {
    if (!status) return;
    const msg = (msgOverride ?? commitMsg).trim();
    if (!msg || status.staged.length === 0) return;
    setConfirm({
      title: `Commit ${status.staged.length} file(s) in ${status.name}?`,
      lines: [
        `repo: ${status.name} (${status.branch ?? "detached"})`,
        `message: ${msg}`,
        "files:",
        ...status.staged.map((f) => `>  ${letterOf(f)}  ${f.path}  (+${f.additions} −${f.deletions})`),
      ],
      confirmLabel: "Commit",
      onConfirm: async () => {
        const r = await gitStore.commit(msg);
        if (r) {
          setCommitMsg("");
          api.autotestLog(`git-commit-done ${r.short} ${r.subject}`);
        }
      },
    });
  }

  function confirmDiscard(paths: string[], mode: "worktree" | "untracked", label: string) {
    if (!status) return;
    setConfirm({
      title: `${label} in ${status.name}?`,
      lines: [
        `repo: ${status.name} (${status.branch ?? "detached"})`,
        ...paths.map((p) => `>  ${p}`),
        mode === "untracked" ? "!These files will be deleted from disk." : "!Unstaged changes to these files will be lost.",
        "!This cannot be undone.",
      ],
      confirmLabel: label,
      danger: true,
      onConfirm: () => gitStore.discard(paths, mode),
    });
  }

  function confirmStashPush() {
    if (!status) return;
    const files = [...status.staged, ...status.unstaged].map((f) => f.path);
    const uniq = [...new Set(files)];
    setConfirm({
      title: `Stash changes in ${status.name}?`,
      lines: [
        `repo: ${status.name} (${status.branch ?? "detached"})`,
        `message: ${stashMsg.trim() || "(default)"}`,
        `include untracked: ${stashUntracked ? "yes" : "no"}`,
        "tracked files:",
        ...uniq.map((p) => `>  ${p}`),
        ...(stashUntracked ? status.untracked.map((f) => `>  ?  ${f.path}`) : []),
      ],
      confirmLabel: "Stash",
      onConfirm: () => gitStore.stashPush(stashMsg, stashUntracked),
    });
  }

  const subjectLen = commitMsg.split("\n")[0]?.length ?? 0;
  const canCommit = !!status && status.staged.length > 0 && commitMsg.trim().length > 0;

  const fileRow = (f: FileStatus, mode: FileMode, staged: boolean) => {
    const { name, dir } = splitPath(f.path);
    const letter = letterOf(f);
    const selected = s.selected?.path === f.path && s.selected?.mode === mode;
    return (
      <div
        key={`${mode}:${f.path}`}
        className={`group flex cursor-pointer items-center gap-2 rounded-[6px] px-2 py-[5px] hover:bg-panel2 ${selected ? "bg-amber/10" : ""}`}
        onClick={() => gitStore.openDiff(f.path, mode)}
        title={f.path}
      >
        <input
          type="checkbox"
          checked={staged}
          onClick={(e) => e.stopPropagation()}
          onChange={() => (staged ? gitStore.unstage([f.path]) : gitStore.stage([f.path]))}
          className="h-[13px] w-[13px] flex-none accent-[#e45a3a]"
          title={staged ? "Unstage" : "Stage"}
        />
        <span className={`w-[12px] flex-none text-center font-mono text-[11px] font-bold ${letterColor[letter]}`}>
          {letter}
        </span>
        <span className="min-w-0 flex-1 truncate">
          <span className="text-ink">{name}</span>
          {dir && <span className="ml-1.5 text-[11px] text-faint">{dir}</span>}
          {f.orig_path && <span className="ml-1.5 text-[11px] text-faint">← {f.orig_path}</span>}
        </span>
        <span className="flex-none font-mono text-[10.5px] text-muted">
          {f.binary ? "bin" : `+${f.additions} −${f.deletions}`}
        </span>
        {!staged && mode !== "staged" && (
          <button
            className="hidden flex-none rounded px-1 text-[11px] text-red hover:bg-red/10 group-hover:block"
            title={mode === "untracked" ? "Delete file" : "Discard changes"}
            onClick={(e) => {
              e.stopPropagation();
              confirmDiscard([f.path], mode === "untracked" ? "untracked" : "worktree", mode === "untracked" ? "Delete file" : "Discard changes");
            }}
          >
            ↩
          </button>
        )}
      </div>
    );
  };

  const section = (title: string, files: FileStatus[], mode: FileMode, staged: boolean, bulk?: React.ReactNode) =>
    files.length > 0 && (
      <div className="mt-3">
        <div className="flex items-center gap-2 px-2 text-[10.5px] font-semibold tracking-[0.08em] text-faint">
          <span>{title}</span>
          <span className="rounded-full bg-panel3 px-1.5 font-mono text-[10px] text-muted">{files.length}</span>
          <span className="ml-auto flex gap-1">{bulk}</span>
        </div>
        <div className="mt-1">{files.map((f) => fileRow(f, mode, staged))}</div>
      </div>
    );

  const bulkBtn = (label: string, fn: () => void) => (
    <button onClick={fn} className="rounded px-1.5 py-0.5 text-[10.5px] normal-case tracking-normal text-muted hover:bg-panel3 hover:text-ink">
      {label}
    </button>
  );

  return (
    <div data-panel-area className="flex min-h-0 min-w-0 flex-1 flex-col">
      <div className={`flex min-h-0 min-w-0 flex-1 ${panelMaximized ? "hidden" : ""}`}>
        {/* ------- sidebar panel ------- */}
        {gitCollapsed ? (
          <button
            onClick={onToggleGit}
            title="Show source control sidebar (Ctrl+B)"
            className="flex w-[16px] flex-none shrink-0 items-start justify-center border-r border-line bg-panel pt-3 text-faint hover:bg-panel2 hover:text-amber2"
          >
            <Icon d={ICONS.chevronRight} size={12} />
          </button>
        ) : (
        <>
        <aside
          data-testid="git-panel"
          style={{ width: gitW }}
          className="flex flex-none shrink-0 flex-col overflow-hidden border-r border-line bg-panel"
        >
          <div className="flex items-center gap-2 border-b border-line px-3 py-2.5">
            <span className="text-[11px] font-semibold tracking-[0.12em] text-ink">SOURCE CONTROL</span>
            <span className="ml-auto flex gap-1">
              <button title="Refresh" onClick={() => gitStore.refresh()} className="rounded-[6px] p-1.5 text-faint hover:bg-panel3 hover:text-ink">
                <Icon d={ICONS.refresh} size={14} />
              </button>
              <button title="Hide sidebar (Ctrl+B)" onClick={onToggleGit} className="rounded-[6px] p-1.5 text-faint hover:bg-panel3 hover:text-ink">
                <Icon d={ICONS.chevronLeft} size={14} />
              </button>
              <button
                title="Manage repositories"
                onClick={() => setManageOpen((v) => !v)}
                className={`rounded-[6px] px-2 py-1 text-[11px] ${manageOpen ? "bg-amber/15 text-amber2" : "text-faint hover:bg-panel3 hover:text-ink"}`}
              >
                Repos
              </button>
            </span>
          </div>

          <div tabIndex={0} data-scroll data-testid="git-scroll" className="min-h-0 flex-1 overflow-y-auto px-2 pb-4 outline-none">
            {s.error && (
              <div className="mt-2 flex items-start gap-2 rounded-[8px] border border-red/30 bg-red/10 px-2.5 py-2 text-[12px] text-red">
                <span className="min-w-0 flex-1 break-words">{s.error}</span>
                <button onClick={() => gitStore.clearError()} className="flex-none text-red/70 hover:text-red">✕</button>
              </div>
            )}
            {s.notice && (
              <div className="mt-2 rounded-[8px] border border-green/30 bg-green/10 px-2.5 py-2 text-[12px] text-green">
                {s.notice}
              </div>
            )}

            {/* repo switcher */}
            {s.registry?.groups.map((g) => {
              const repos = s.registry!.repos.filter((r) => r.group === g.name);
              const dirtyRepos = repos.filter((r) => (s.statuses[r.root]?.dirty_count ?? 0) > 0).length;
              const uniqTotal = groupUniqueTotal(s, g.name);
              return (
                <div key={g.name} className="mt-3">
                  <div className="flex items-center gap-2 px-2 text-[10.5px] font-semibold tracking-[0.08em] text-faint">
                    <span className="text-muted">{g.name}</span>
                    <span className="normal-case tracking-normal">
                      {repos.length} {repos.length === 1 ? "copy" : "copies"} · {dirtyRepos} dirty
                      {uniqTotal > 0 && <span className="text-amber2"> · {uniqTotal} unique commit{uniqTotal === 1 ? "" : "s"} ⚠</span>}
                    </span>
                  </div>
                  <div className="mt-1">
                    {repos.map((r) => {
                      const st = s.statuses[r.root];
                      const dot = !st ? "bg-faint" : st.conflicts.length > 0 ? "bg-red" : st.clean ? "bg-green" : "bg-amber";
                      const active = s.activeRoot === r.root;
                      return (
                        <button
                          key={r.root}
                          onClick={() => gitStore.selectRepo(r.root)}
                          className={`flex w-full items-center gap-2 rounded-[7px] px-2 py-[6px] text-left hover:bg-panel2 ${active ? "bg-amber/10" : ""}`}
                          title={r.root}
                        >
                          <span className={`h-[8px] w-[8px] flex-none rounded-full ${dot}`} />
                          <span className={`min-w-0 flex-1 truncate ${active ? "text-ink" : "text-muted"}`}>{r.name}</span>
                          {r.is_canonical && (
                            <span className="flex-none rounded bg-panel3 px-1.5 py-0.5 font-mono text-[9.5px] text-amber2">canonical</span>
                          )}
                          <span className="flex-none rounded border border-line2 bg-panel2 px-1.5 py-0.5 font-mono text-[10.5px] text-muted">
                            {st?.branch ?? st?.head_short ?? "…"}
                          </span>
                          <span className="w-[26px] flex-none text-right font-mono text-[11px] text-muted">
                            {st ? (st.clean ? "clean" : st.dirty_count) : "…"}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              );
            })}

            {manageOpen && (
              <div className="mt-3 rounded-[10px] border border-line bg-panel2 p-3">
                <div className="text-[11px] font-semibold tracking-[0.08em] text-faint">REPOSITORY REGISTRY</div>
                <button
                  className="mt-2 w-full rounded-[7px] border border-line2 px-2 py-1.5 text-[12px] text-ink hover:bg-panel3"
                  onClick={async () => {
                    const picked = await api.pickFolder("Add a git repository");
                    if (picked) gitStore.addRepo(picked);
                  }}
                >
                  + Add repo folder…
                </button>
                {s.discovered.filter((d) => !d.registered).length > 0 && (
                  <>
                    <div className="mt-3 text-[10.5px] font-semibold tracking-[0.08em] text-faint">DISCOVERED — NOT REGISTERED</div>
                    {s.discovered
                      .filter((d) => !d.registered)
                      .map((d) => (
                        <div key={d.root} className="mt-1 flex items-center gap-2 rounded-[6px] px-2 py-1.5 hover:bg-panel3" title={d.root}>
                          <span className="min-w-0 flex-1 truncate text-muted">{d.name}</span>
                          <span className="flex-none text-[10.5px] text-faint">→ {d.suggested_group}</span>
                          <button onClick={() => gitStore.addRepo(d.root)} className="flex-none rounded bg-amber/15 px-2 py-0.5 text-[11px] text-amber2 hover:bg-amber/25">
                            Add
                          </button>
                        </div>
                      ))}
                  </>
                )}
                <div className="mt-3 text-[10.5px] font-semibold tracking-[0.08em] text-faint">REGISTERED</div>
                {s.registry?.repos.map((r) => (
                  <div key={r.root} className="mt-1.5 rounded-[6px] bg-panel px-2 py-1.5">
                    <div className="flex items-center gap-2">
                      <span className="min-w-0 flex-1 truncate text-ink">{r.name}</span>
                      {!r.is_canonical && (
                        <button onClick={() => gitStore.setCanonical(r.root)} className="flex-none text-[10.5px] text-amber2 hover:underline">
                          make canonical
                        </button>
                      )}
                      <button onClick={() => gitStore.removeRepo(r.root)} className="flex-none text-[10.5px] text-red hover:underline">
                        remove
                      </button>
                    </div>
                    <div className="mt-1 flex items-center gap-1.5">
                      <span className="text-[10.5px] text-faint">group</span>
                      <input
                        value={groupDrafts[r.root] ?? r.group}
                        onChange={(e) => setGroupDrafts({ ...groupDrafts, [r.root]: e.target.value })}
                        onBlur={() => {
                          const g = (groupDrafts[r.root] ?? r.group).trim();
                          if (g && g !== r.group) gitStore.setGroup(r.root, g);
                        }}
                        className="w-[120px] rounded border border-line bg-panel2 px-1.5 py-0.5 text-[11px] text-ink outline-none focus:border-amber/50"
                      />
                      <span className="min-w-0 flex-1 truncate font-mono text-[9.5px] text-faint">{r.root}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}

            {(!s.registry || s.registry.repos.length === 0) && (
              <div className="mt-6 px-3 text-center text-[12.5px] leading-relaxed text-muted">
                No repositories registered yet.
                <br />
                Open <span className="text-amber2">Repos</span> to add one — discovery proposes, you confirm.
              </div>
            )}

            {status && (
              <>
                {/* unique-commit safety banner (info-only in v1) */}
                {groupUniques.length > 0 && (
                  <div className="mt-3 rounded-[10px] border-l-[3px] border-amber bg-panel3 px-3 py-2.5">
                    <div className="text-[11px] font-semibold tracking-[0.06em] text-amber2">
                      ⚠ {groupUniques.length} COMMIT{groupUniques.length === 1 ? "" : "S"} NOT IN {canonicalName ?? "CANONICAL"}
                    </div>
                    <div className="mt-1.5 space-y-1">
                      {groupUniques.slice(0, 12).map((c) => (
                        <div key={c.oid} className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-[12px]">
                          <span className="flex-none font-mono text-[11px] text-faint">{c.short}</span>
                          <span className="min-w-[130px] flex-1 truncate text-ink" title={c.subject}>{c.subject}</span>
                          <span className="flex-none rounded bg-amber/15 px-1.5 py-0.5 text-[9px] text-amber2">
                            in {c.holder} · not in {c.canonical}
                          </span>
                        </div>
                      ))}
                      {groupUniques.length > 12 && (
                        <div className="text-[11px] text-muted">+{groupUniques.length - 12} more</div>
                      )}
                    </div>
                    <div className="mt-1.5 text-[11px] text-muted">
                      Info only — CodeVeen never merges or cherry-picks for you. Move work from your terminal when ready.
                    </div>
                  </div>
                )}

                {status.warning && (
                  <div className="mt-3 rounded-[10px] border border-amber/30 bg-amber/10 px-3 py-2.5 text-[12px] leading-relaxed text-amber2">
                    {status.warning}
                  </div>
                )}

                {status.in_progress && (
                  <div className="mt-3 rounded-[10px] border border-red/30 bg-red/10 px-3 py-2.5 text-[12px] text-red">
                    {status.in_progress === "merge"
                      ? "Merge in progress — resolve conflicts, stage the files, then commit."
                      : `${status.in_progress} in progress — finish or abort it from your terminal.`}
                  </div>
                )}

                {/* changes */}
                {section("MERGE CONFLICTS", status.conflicts, "worktree", false)}
                {section(
                  "STAGED CHANGES",
                  status.staged,
                  "staged",
                  true,
                  bulkBtn("Unstage all", () => gitStore.unstage(status.staged.map((f) => f.path))),
                )}
                {section(
                  "CHANGES",
                  status.unstaged,
                  "worktree",
                  false,
                  <>
                    {bulkBtn("Stage all", () => gitStore.stage(status.unstaged.map((f) => f.path)))}
                    {bulkBtn("Discard all", () =>
                      confirmDiscard(status.unstaged.map((f) => f.path), "worktree", "Discard all unstaged"),
                    )}
                  </>,
                )}
                {section(
                  "UNTRACKED",
                  status.untracked,
                  "untracked",
                  false,
                  bulkBtn("Stage all", () => gitStore.stage(status.untracked.map((f) => f.path))),
                )}

                {status.clean && (
                  <div className="mt-4 px-2 text-[12.5px] text-muted">
                    No changes — working tree clean
                    {s.log[0] && (
                      <span className="mt-1 block font-mono text-[11px] text-faint">
                        last: {s.log[0].short} {s.log[0].subject}
                      </span>
                    )}
                  </div>
                )}

                {/* commit box */}
                <div className="mt-4 rounded-[10px] border border-line bg-panel2 p-3">
                  <textarea
                    value={commitMsg}
                    onChange={(e) => setCommitMsg(e.target.value)}
                    onKeyDown={(e) => {
                      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") openCommitConfirm();
                    }}
                    placeholder={`Message (commit ${status.staged.length} staged file${status.staged.length === 1 ? "" : "s"})`}
                    rows={2}
                    className="w-full resize-none rounded-[7px] border border-line bg-panel px-2.5 py-2 text-[13px] text-ink outline-none placeholder:text-faint focus:border-amber/50"
                  />
                  <div className="mt-1.5 flex items-center gap-2">
                    <span className={`font-mono text-[10.5px] ${subjectLen > 72 ? "text-red" : subjectLen > 50 ? "text-amber2" : "text-faint"}`}>
                      {subjectLen}/50
                    </span>
                    <span className="text-[10.5px] text-faint">Ctrl+Enter to commit</span>
                    <button
                      disabled={!canCommit}
                      onClick={() => openCommitConfirm()}
                      className="ml-auto rounded-[7px] bg-amber px-3.5 py-1.5 text-[12.5px] font-semibold text-amber-ink disabled:cursor-not-allowed disabled:opacity-35"
                    >
                      Commit
                    </button>
                  </div>
                </div>

                {/* mini-log */}
                <div className="mt-4">
                  <div className="px-2 text-[10.5px] font-semibold tracking-[0.08em] text-faint">RECENT COMMITS</div>
                  <div className="mt-1 space-y-0.5">
                    {s.log.map((c) => (
                      <div key={c.oid} className="flex items-baseline gap-2 rounded-[6px] px-2 py-[4px] hover:bg-panel2" title={`${c.oid}\n${c.author}`}>
                        <span className="flex-none font-mono text-[11px] text-faint">{c.short}</span>
                        <span className="min-w-0 flex-1 truncate text-ink">{c.subject}</span>
                        {c.refs && <span className="flex-none rounded bg-panel3 px-1 font-mono text-[9.5px] text-amber2">{c.refs.split(",")[0]}</span>}
                        <span className="flex-none text-[10.5px] text-faint">{relTime(c.date)}</span>
                      </div>
                    ))}
                    {s.log.length === 0 && <div className="px-2 text-[12px] text-faint">No commits yet</div>}
                  </div>
                </div>

                {/* danger zone */}
                <div className="mt-4 rounded-[10px] border border-red/25 p-3">
                  <div className="text-[10.5px] font-semibold tracking-[0.08em] text-red/80">DANGER ZONE</div>
                  <div className="mt-2 flex gap-2">
                    <input
                      value={stashMsg}
                      onChange={(e) => setStashMsg(e.target.value)}
                      placeholder="Stash message (optional)"
                      className="min-w-0 flex-1 rounded-[7px] border border-line bg-panel2 px-2 py-1.5 text-[12px] text-ink outline-none placeholder:text-faint focus:border-amber/50"
                    />
                    <button
                      disabled={status.clean}
                      onClick={confirmStashPush}
                      className="flex-none rounded-[7px] border border-line2 px-2.5 py-1.5 text-[12px] text-ink hover:bg-panel3 disabled:opacity-35"
                    >
                      Stash
                    </button>
                  </div>
                  <label className="mt-1.5 flex cursor-pointer items-center gap-1.5 text-[11.5px] text-muted">
                    <input
                      type="checkbox"
                      checked={stashUntracked}
                      onChange={(e) => setStashUntracked(e.target.checked)}
                      className="h-[12px] w-[12px] accent-[#e45a3a]"
                    />
                    Include untracked files
                  </label>
                  {s.stashes.length > 0 && (
                    <div className="mt-2 space-y-1">
                      {s.stashes.map((st) => (
                        <div key={st.ref_name} className="flex items-center gap-2 rounded-[6px] bg-panel2 px-2 py-1.5 text-[12px]">
                          <span className="flex-none font-mono text-[10.5px] text-faint">{st.ref_name}</span>
                          <span className="min-w-0 flex-1 truncate text-muted" title={st.subject}>{st.subject}</span>
                          <span className="flex-none text-[10.5px] text-faint">{relTime(st.date)}</span>
                          <button
                            className="flex-none text-amber2 hover:underline"
                            onClick={() =>
                              setConfirm({
                                title: `Pop ${st.ref_name} in ${status.name}?`,
                                lines: [`stash: ${st.subject}`, status.clean ? "Working tree is clean." : "!Working tree is dirty — pop may conflict."],
                                confirmLabel: "Pop stash",
                                onConfirm: () => gitStore.stashPop(st.ref_name),
                              })
                            }
                          >
                            Pop
                          </button>
                          <button
                            className="flex-none text-red hover:underline"
                            onClick={() =>
                              setConfirm({
                                title: `Drop ${st.ref_name}?`,
                                lines: [`stash: ${st.subject}`, "!The stashed changes will be permanently deleted."],
                                confirmLabel: "Drop stash",
                                danger: true,
                                onConfirm: () => gitStore.stashDrop(st.ref_name),
                              })
                            }
                          >
                            Drop
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                  <button
                    disabled
                    title="Push lives in your terminal"
                    className="mt-2.5 w-full cursor-not-allowed rounded-[7px] border border-line px-2 py-1.5 text-[12px] text-faint opacity-60"
                  >
                    Push — lives in your terminal (CodeVeen never pushes)
                  </button>
                </div>

                {/* action log */}
                {s.actions.filter((a) => a.repo_root === status.root).length > 0 && (
                  <div className="mt-4">
                    <div className="px-2 text-[10.5px] font-semibold tracking-[0.08em] text-faint">PANEL ACTIONS</div>
                    <div className="mt-1 space-y-0.5">
                      {s.actions
                        .filter((a) => a.repo_root === status.root)
                        .slice(0, 6)
                        .map((a, i) => (
                          <div key={i} className="flex items-baseline gap-2 px-2 py-[3px] text-[11.5px]">
                            <span className={`flex-none font-mono text-[10px] ${a.ok ? "text-green" : "text-red"}`}>{a.action}</span>
                            <span className="min-w-0 flex-1 truncate text-muted" title={a.detail}>{a.detail}</span>
                            <span className="flex-none text-[10px] text-faint">{relTime(a.ts)}</span>
                          </div>
                        ))}
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </aside>
        <ResizeHandle
          axis="x"
          direction={1}
          size={gitW}
          min={260}
          max={560}
          onResize={setGitW}
          onReset={() => setGitW(348)}
          label="Resize source control sidebar"
          testId="git-handle"
        />
        </>
        )}

        {/* ------- editor column: diff ------- */}
        <main className="flex min-h-0 min-w-0 flex-1 flex-col bg-bg">
          {s.selected && status ? (
            <>
              <div className="flex items-center gap-2 border-b border-line bg-panel px-3 py-2">
                <span className="min-w-0 truncate font-mono text-[12.5px] text-ink">{s.selected.path}</span>
                <span className="flex-none rounded bg-panel3 px-1.5 py-0.5 text-[10.5px] text-muted">
                  {s.selected.mode === "staged" ? "Staged" : s.selected.mode === "untracked" ? "Untracked" : "Working Tree"}
                </span>
                {s.diff && (
                  <span className="flex-none font-mono text-[11px] text-muted">
                    <span className="text-green">+{s.diff.additions}</span>{" "}
                    <span className="text-red">−{s.diff.deletions}</span>
                  </span>
                )}
                <span className="ml-auto flex flex-none items-center gap-2">
                  {s.selected.mode === "staged" ? (
                    <button onClick={() => gitStore.unstage([s.selected!.path])} className="rounded-[7px] border border-line2 px-2.5 py-1 text-[12px] text-ink hover:bg-panel3">
                      Unstage file
                    </button>
                  ) : (
                    <button onClick={() => gitStore.stage([s.selected!.path])} className="rounded-[7px] border border-line2 px-2.5 py-1 text-[12px] text-ink hover:bg-panel3">
                      Stage file
                    </button>
                  )}
                  <span className="flex overflow-hidden rounded-[7px] border border-line2">
                    {(["unified", "side-by-side"] as const).map((m) => (
                      <button
                        key={m}
                        onClick={() => gitStore.setDiffMode(m)}
                        className={`px-2.5 py-1 text-[12px] ${s.diffMode === m ? "bg-amber/15 text-amber2" : "text-muted hover:bg-panel3"}`}
                      >
                        {m === "unified" ? "Unified" : "Side by side"}
                      </button>
                    ))}
                  </span>
                </span>
              </div>
              <div className="min-h-0 flex-1">
                {s.diff ? (
                  <DiffView diff={s.diff} mode={s.diffMode} />
                ) : (
                  <div className="grid h-full place-items-center text-[13px] text-muted">Loading diff…</div>
                )}
              </div>
            </>
          ) : (
            <div className="grid h-full place-items-center px-8 text-center">
              <div>
                <div className="text-[15px] font-semibold text-ink">
                  {status ? `${status.name} · ${status.branch ?? status.head_short ?? ""}` : "Source Control"}
                </div>
                <div className="mt-1.5 text-[12.5px] leading-relaxed text-muted">
                  {status
                    ? status.clean
                      ? "Working tree clean. Click a repo on the left to inspect another copy."
                      : "Click a changed file to see its diff here."
                    : "Register a repository to see its state."}
                </div>
                {status && (
                  <div className="mt-3 font-mono text-[11.5px] text-faint">
                    {status.graph_state.reason}
                  </div>
                )}
              </div>
            </div>
          )}
        </main>
      </div>
      <div ref={panelSlotRef} className={panelMaximized ? "flex min-h-0 flex-1 flex-col" : "flex-none"} />
      {confirm && <ConfirmModal c={confirm} onClose={() => setConfirm(null)} />}
    </div>
  );
}
