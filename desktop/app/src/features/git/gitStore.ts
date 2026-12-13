// Git panel store — module singleton (survives view switches),
// bound to React via useSyncExternalStore. All Tauri calls go
// through services/tauri; this file owns presentation state only.
import * as api from "../../services/tauri";
import type {
  CommitInfo,
  DiffResult,
  DiscoveredRepo,
  GitActionEntry,
  RegistryView,
  RepoGraphState,
  RepoStatus,
  StashEntry,
  UniqueResult,
} from "../../shared/types";

export type DiffMode = "unified" | "side-by-side";
export type FileMode = "worktree" | "staged" | "untracked";
export type SelectedFile = { root: string; path: string; mode: FileMode };

export interface GitState {
  registry: RegistryView | null;
  discovered: DiscoveredRepo[];
  statuses: Record<string, RepoStatus>;
  uniques: Record<string, UniqueResult>;
  activeRoot: string | null;
  selected: SelectedFile | null;
  diff: DiffResult | null;
  diffMode: DiffMode;
  log: CommitInfo[];
  stashes: StashEntry[];
  actions: GitActionEntry[];
  loading: boolean;
  error: string | null;
  notice: string | null;
}

const initial: GitState = {
  registry: null,
  discovered: [],
  statuses: {},
  uniques: {},
  activeRoot: localStorage.getItem("codeveen.git.activeRoot"),
  selected: null,
  diff: null,
  diffMode: (localStorage.getItem("codeveen.git.diffMode") as DiffMode) || "unified",
  log: [],
  stashes: [],
  actions: [],
  loading: false,
  error: null,
  notice: null,
};

let state: GitState = initial;
const listeners = new Set<() => void>();

function emit(patch: Partial<GitState>) {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
}

export function formatGitError(e: unknown): string {
  if (e && typeof e === "object") {
    const o = e as { code?: string; message?: string; detail?: string };
    if (o.message) return o.detail ? `${o.message} — ${o.detail}` : o.message;
  }
  return String(e);
}

async function refreshRepoData(root: string) {
  const [status, log, stashes, unique] = await Promise.all([
    api.gitRepoStatus(root),
    api.gitLog(root, 10).catch(() => [] as CommitInfo[]),
    api.gitStashList(root).catch(() => [] as StashEntry[]),
    api.gitUniqueCommits(root).catch(() => null),
  ]);
  const patch: Partial<GitState> = {
    statuses: { ...state.statuses, [root]: status },
  };
  if (unique) patch.uniques = { ...state.uniques, [root]: unique };
  if (state.activeRoot === root) {
    patch.log = log;
    patch.stashes = stashes;
  }
  emit(patch);
  return status;
}

async function refreshGroupUniques() {
  const reg = state.registry;
  if (!reg) return;
  const targets = reg.repos.filter((r) => !r.is_canonical);
  await Promise.all(
    targets.map(async (r) => {
      const u = await api.gitUniqueCommits(r.root).catch(() => null);
      if (u) emit({ uniques: { ...state.uniques, [r.root]: u } });
    }),
  );
}

export const gitStore = {
  subscribe(fn: () => void) {
    listeners.add(fn);
    return () => listeners.delete(fn);
  },
  getSnapshot(): GitState {
    return state;
  },

  async loadAll() {
    emit({ loading: true, error: null });
    try {
      const [registry, discovered] = await Promise.all([
        api.gitRegistryGet(),
        api.gitDiscoverRepos().catch(() => [] as DiscoveredRepo[]),
      ]);
      emit({ registry, discovered });
      let active = state.activeRoot;
      if (!active || !registry.repos.some((r) => r.root === active)) {
        active = registry.repos[0]?.root ?? null;
      }
      emit({ activeRoot: active });
      await Promise.all(
        registry.repos.map((r) =>
          api
            .gitRepoStatus(r.root)
            .then((s) => emit({ statuses: { ...state.statuses, [r.root]: s } }))
            .catch(() => {}),
        ),
      );
      await refreshGroupUniques();
      if (active) await refreshRepoData(active);
      emit({ actions: await api.gitActionLog(20).catch(() => []) });
    } catch (e) {
      emit({ error: formatGitError(e) });
    } finally {
      emit({ loading: false });
    }
  },

  async refresh() {
    const root = state.activeRoot;
    emit({ error: null });
    try {
      const [registry, discovered] = await Promise.all([
        api.gitRegistryGet(),
        api.gitDiscoverRepos().catch(() => state.discovered),
      ]);
      emit({ registry, discovered });
      await Promise.all(
        registry.repos.map((r) =>
          api
            .gitRepoStatus(r.root)
            .then((s) => emit({ statuses: { ...state.statuses, [r.root]: s } }))
            .catch(() => {}),
        ),
      );
      await refreshGroupUniques();
      if (root) await refreshRepoData(root);
    } catch (e) {
      emit({ error: formatGitError(e) });
    }
  },

  async selectRepo(root: string) {
    localStorage.setItem("codeveen.git.activeRoot", root);
    emit({ activeRoot: root, selected: null, diff: null, notice: null });
    try {
      await refreshRepoData(root);
    } catch (e) {
      emit({ error: formatGitError(e) });
    }
  },

  async addRepo(root: string) {
    try {
      const registry = await api.gitRepoAdd(root);
      emit({ registry });
      await gitStore.refresh();
      await gitStore.selectRepo(root);
    } catch (e) {
      emit({ error: formatGitError(e) });
    }
  },

  async removeRepo(root: string) {
    try {
      const registry = await api.gitRepoRemove(root);
      const statuses = { ...state.statuses };
      delete statuses[root];
      emit({
        registry,
        statuses,
        activeRoot: state.activeRoot === root ? (registry.repos[0]?.root ?? null) : state.activeRoot,
      });
      await gitStore.refresh();
    } catch (e) {
      emit({ error: formatGitError(e) });
    }
  },

  async setCanonical(root: string) {
    try {
      emit({ registry: await api.gitRepoSetCanonical(root) });
      await gitStore.refresh();
    } catch (e) {
      emit({ error: formatGitError(e) });
    }
  },

  async setGroup(root: string, group: string) {
    try {
      emit({ registry: await api.gitRepoSetGroup(root, group) });
      await gitStore.refresh();
    } catch (e) {
      emit({ error: formatGitError(e) });
    }
  },

  setDiffMode(mode: DiffMode) {
    localStorage.setItem("codeveen.git.diffMode", mode);
    emit({ diffMode: mode });
  },

  async openDiff(path: string, mode: FileMode) {
    const root = state.activeRoot;
    if (!root) return;
    emit({ selected: { root, path, mode }, diff: null });
    try {
      const diff = await api.gitRepoDiff(root, path, mode);
      if (state.selected?.path === path && state.selected?.root === root) {
        emit({ diff });
      }
    } catch (e) {
      emit({ error: formatGitError(e) });
    }
  },

  async stage(paths: string[]) {
    const root = state.activeRoot;
    if (!root || paths.length === 0) return;
    try {
      const status = await api.gitStage(root, paths);
      emit({ statuses: { ...state.statuses, [root]: status }, error: null });
      if (state.selected) await gitStore.openDiff(state.selected.path, state.selected.mode);
    } catch (e) {
      emit({ error: formatGitError(e) });
    }
  },

  async unstage(paths: string[]) {
    const root = state.activeRoot;
    if (!root || paths.length === 0) return;
    try {
      const status = await api.gitUnstage(root, paths);
      emit({ statuses: { ...state.statuses, [root]: status }, error: null });
      if (state.selected) await gitStore.openDiff(state.selected.path, state.selected.mode);
    } catch (e) {
      emit({ error: formatGitError(e) });
    }
  },

  async commit(message: string) {
    const root = state.activeRoot;
    const status = root ? state.statuses[root] : null;
    if (!root || !status) return null;
    try {
      const expected = status.staged.map((f) => f.path);
      const result = await api.gitCommit(root, message, expected);
      emit({
        statuses: { ...state.statuses, [root]: result.status },
        notice: `Committed ${result.short} — ${result.subject}`,
        error: null,
        selected: null,
        diff: null,
      });
      await refreshRepoData(root);
      await refreshGroupUniques();
      emit({ actions: await api.gitActionLog(20).catch(() => state.actions) });
      return result;
    } catch (e) {
      emit({ error: formatGitError(e) });
      return null;
    }
  },

  async discard(paths: string[], mode: "worktree" | "untracked") {
    const root = state.activeRoot;
    if (!root || paths.length === 0) return;
    try {
      const status = await api.gitDiscard(root, paths, mode);
      emit({
        statuses: { ...state.statuses, [root]: status },
        notice: `Discarded ${paths.length} file(s) in ${status.name}`,
        error: null,
        selected: null,
        diff: null,
      });
      await refreshRepoData(root);
      emit({ actions: await api.gitActionLog(20).catch(() => state.actions) });
    } catch (e) {
      emit({ error: formatGitError(e) });
    }
  },

  async stashPush(message: string, includeUntracked: boolean) {
    const root = state.activeRoot;
    if (!root) return;
    try {
      const status = await api.gitStashPush(root, message, includeUntracked, []);
      emit({
        statuses: { ...state.statuses, [root]: status },
        notice: `Stashed changes in ${status.name}`,
        error: null,
        selected: null,
        diff: null,
      });
      await refreshRepoData(root);
      emit({ actions: await api.gitActionLog(20).catch(() => state.actions) });
    } catch (e) {
      emit({ error: formatGitError(e) });
    }
  },

  async stashPop(refName: string) {
    const root = state.activeRoot;
    if (!root) return;
    try {
      const status = await api.gitStashPop(root, refName);
      emit({
        statuses: { ...state.statuses, [root]: status },
        notice: `Popped ${refName} in ${status.name}`,
        error: null,
      });
      await refreshRepoData(root);
      emit({ actions: await api.gitActionLog(20).catch(() => state.actions) });
    } catch (e) {
      emit({ error: formatGitError(e) });
      await refreshRepoData(root).catch(() => {});
    }
  },

  async stashDrop(refName: string) {
    const root = state.activeRoot;
    if (!root) return;
    try {
      const status = await api.gitStashDrop(root, refName);
      emit({
        statuses: { ...state.statuses, [root]: status },
        notice: `Dropped ${refName}`,
        error: null,
      });
      await refreshRepoData(root);
      emit({ actions: await api.gitActionLog(20).catch(() => state.actions) });
    } catch (e) {
      emit({ error: formatGitError(e) });
    }
  },

  clearError() {
    emit({ error: null });
  },
};

// ---- selectors ----

export function activeStatus(s: GitState): RepoStatus | null {
  return s.activeRoot ? (s.statuses[s.activeRoot] ?? null) : null;
}

/** Activity-bar badge: changed entries in the active repo. */
export function badgeCount(s: GitState): number {
  const st = activeStatus(s);
  if (!st) return 0;
  return st.staged.length + st.unstaged.length + st.untracked.length + st.conflicts.length;
}

/** Group rollup: unique commits across a group's non-canonical repos. */
export function groupUniqueTotal(s: GitState, groupName: string): number {
  const reg = s.registry;
  if (!reg) return 0;
  return reg.repos
    .filter((r) => r.group === groupName && !r.is_canonical)
    .reduce((n, r) => n + (s.uniques[r.root]?.total ?? 0), 0);
}

/** Graph-canvas consumption shape: root → state encoding. */
export function repoGraphStates(s: GitState): Record<string, RepoGraphState> {
  const out: Record<string, RepoGraphState> = {};
  for (const [root, st] of Object.entries(s.statuses)) {
    out[root] = st.graph_state;
  }
  return out;
}
