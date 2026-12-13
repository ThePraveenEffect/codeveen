// Service layer — the ONLY module that imports Tauri APIs.
// Stolen from VS Code's platform layer: components depend on typed
// service functions, never on IPC directly. In a plain browser every
// call rejects cleanly and the UI shows its honest preview state.
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { openUrl } from "@tauri-apps/plugin-opener";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { writeText as clipboardWriteText } from "@tauri-apps/plugin-clipboard-manager";
import type {
  BinaryFile,
  BridgeMessage,
  BridgeStatus,
  CheckResult,
  DrawingInfo,
  FileOpResult,
  FileTreeNode,
  CommitInfo,
  CommitResult,
  DiffResult,
  DiscoveredRepo,
  GitActionEntry,
  GitStatus,
  RegistryView,
  RepoStatus,
  StashEntry,
  UniqueResult,
  GraphData,
  HeyRishiStatus,
  ProjectFile,
  Provider,
  SearchHit,
  Seed,
  WorkspaceInfo,
  RunEvent,
  RunRecord,
  ThreadPin,
  Approval,
  AgentQuestion,
  Plan,
  ThreadAttention,
  MuseBridgeHealth,
  ProviderMeta,
  SearchOptions,
  SearchResult,
  ReplaceRequest,
  ReplacePreview,
  ReplaceFileResult,
  ModelProfile,
  DrivingRunInfo,
  ChainEntry,
  MemoryItem,
  GuardHit,
  SnapshotManifest,
  UndoResult,
  VerifyReceipt,
  HandoffPacket,
} from "../shared/types";

export const isTauri =
  typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  if (!isTauri) return Promise.reject(new Error("desktop app required"));
  return invoke<T>(cmd, args);
}

// ---- bridge ----
export const listMessages = (limit = 200, before?: string) =>
  call<BridgeMessage[]>("list_messages", { limit, before: before ?? null });
export const listMessagesPaged = (limit: number, before?: string) =>
  call<BridgeMessage[]>("list_messages_paged", { limit, before: before ?? null });
export const bridgeStatus = () => call<BridgeStatus>("bridge_status");
export const sendMessage = (
  text: string,
  threadRoot: string | null,
  provider: string | null,
  attachments: string[],
  model?: string,
  permissionMode?: string,
  runMode?: string,
) =>
  call<string>("send_message", {
    text,
    threadRoot,
    provider,
    attachments,
    model: model ?? null,
    permissionMode: permissionMode ?? null,
    runMode: runMode ?? null,
  });

// ---- runs engine (Channel streaming, seq-ordered) ----
export async function runsStart(
  args: { provider: string; model?: string; prompt: string; threadRoot?: string; permissionMode?: string; mode?: string; cwd?: string },
  onEvent: (ev: RunEvent) => void,
): Promise<string> {
  const channel = new Channel<RunEvent>();
  channel.onmessage = onEvent;
  return call<string>("runs_start", { ...args, model: args.model ?? null, threadRoot: args.threadRoot ?? null, permissionMode: args.permissionMode ?? null, mode: args.mode ?? null, cwd: args.cwd ?? null, channel });
}

// ---- Round 2: attention + approvals ----
export const threadAttentionList = () => call<ThreadAttention[]>("thread_attention_list");
export const threadAttentionSet = (threadRoot: string, attention: string, snoozeUntil?: string) =>
  call<void>("thread_attention_set", { threadRoot, attention, snoozeUntil: snoozeUntil ?? null });
export const threadPermissionSet = (threadRoot: string, mode: string, confirmed: boolean) =>
  call<string>("thread_permission_set", { threadRoot, mode, confirmed });
export const threadBudgetSet = (threadRoot: string, budgetUsd: number, budgetHardUsd: number) =>
  call<void>("thread_budget_set", { threadRoot, budgetUsd, budgetHardUsd });
export const approvalsList = (threadRoot?: string, pendingOnly = false) =>
  call<Approval[]>("approvals_list", { threadRoot: threadRoot ?? null, pendingOnly });
export const approvalDecide = (id: string, decision: string, message?: string) =>
  call<Approval>("approval_decide", { id, decision, message: message ?? null });
export const questionsList = (threadRoot?: string, pendingOnly = false) =>
  call<AgentQuestion[]>("questions_list", { threadRoot: threadRoot ?? null, pendingOnly });
export const questionAnswer = (id: string, answer: string) =>
  call<AgentQuestion>("question_answer", { id, answer });
export const plansList = (threadRoot?: string) => call<Plan[]>("plans_list", { threadRoot: threadRoot ?? null });
export const planGet = (planId: string) => call<Plan>("plan_get", { planId });
export const scriptApprovalRequest = (path: string, threadRoot?: string) =>
  call<Approval>("script_approval_request", { path, threadRoot: threadRoot ?? null });
export const appActiveRuns = () => call<RunRecord[]>("app_active_runs");
export const appQuit = () => call<void>("app_quit");

/** Intercept window close requests (X button, OS close). The
 * handler may preventDefault() to show the quit-confirm dialog. */
export function windowOnCloseRequested(
  cb: (e: { preventDefault: () => void }) => void,
): Promise<() => void> {
  if (!isTauri) return Promise.resolve(() => {});
  return getCurrentWindow().onCloseRequested(cb).catch(() => () => {});
}
export async function runsAttach(runId: string, afterSeq: number, onEvent: (ev: RunEvent) => void): Promise<RunRecord> {
  const channel = new Channel<RunEvent>();
  channel.onmessage = onEvent;
  return call<RunRecord>("runs_attach", { runId, afterSeq, channel });
}
export async function runsRetry(runId: string, onEvent: (ev: RunEvent) => void): Promise<string> {
  const channel = new Channel<RunEvent>();
  channel.onmessage = onEvent;
  return call<string>("runs_retry", { runId, channel });
}
export const runsCancel = (runId: string) => call<void>("runs_cancel", { runId });
export const runsListActive = () => call<RunRecord[]>("runs_list_active");
export const runsHistory = (limit = 100) => call<RunRecord[]>("runs_history", { limit });
export const runsGet = (runId: string) => call<RunRecord>("runs_get", { runId });
export const runsEvents = (runId: string, afterSeq = 0) => call<RunEvent[]>("runs_events", { runId, afterSeq });
export const runsGate = (runId: string) => call<RunRecord>("runs_gate", { runId });
export const museBridgeHealth = () => call<MuseBridgeHealth>("muse_bridge_health");
export const threadPinGet = (threadRoot: string) => call<ThreadPin | null>("thread_pin_get", { threadRoot });
export const threadPinSet = (threadRoot: string, provider: string, model?: string) =>
  call<ThreadPin>("thread_pin_set", { threadRoot, provider, model: model ?? null });

// ---- providers ----
export const listProviders = () => call<Provider[]>("list_providers");
export const setProviderEnabled = (id: string, enabled: boolean) =>
  call<Provider[]>("set_provider_enabled", { id, enabled });

// ---- files ----
export const listProjectFiles = () =>
  call<ProjectFile[]>("list_project_files");
export const listNotes = () => call<ProjectFile[]>("list_notes");
export const readTextFile = (path: string) =>
  call<string>("read_text_file", { path });
export const readBinaryFile = (path: string) =>
  call<BinaryFile>("read_binary_file", { path });
export const openExternalPath = (path: string) =>
  call<void>("open_external_path", { path });
export const writeTextFile = (path: string, content: string) =>
  call<void>("write_text_file", { path, content });
export const listFileTree = (kind: "project" | "notes") =>
  call<FileTreeNode>("list_file_tree", { kind });
export const createFile = (parent: string, name: string) =>
  call<FileOpResult>("create_file", { parent, name });
export const createFolder = (parent: string, name: string) =>
  call<FileOpResult>("create_folder", { parent, name });
export const renamePath = (path: string, newName: string) =>
  call<FileOpResult>("rename_path", { path, newName });
export const movePath = (path: string, destDir: string) =>
  call<FileOpResult>("move_path", { path, destDir });
export const copyPath = (path: string, destDir: string) =>
  call<FileOpResult>("copy_path", { path, destDir });
export const deletePath = (path: string) =>
  call<FileOpResult>("delete_path", { path });
export const restorePath = (trashPath: string, originalPath: string) =>
  call<FileOpResult>("restore_path", { trashPath, originalPath });
export const searchFiles = (query: string, caseSensitive: boolean) =>
  call<SearchHit[]>("search_files", { query, caseSensitive });
export const searchWorkspace = (options: SearchOptions) =>
  call<SearchResult>("search_workspace", { options });
export const replacePreview = (request: ReplaceRequest) =>
  call<ReplacePreview>("replace_preview", { request });
export const replaceApply = (request: ReplaceRequest, files: { path: string; hash: string }[]) =>
  call<ReplaceFileResult[]>("replace_apply", { request, files });

// ---- workspace (chosen folder roots the whole app) ----
export const workspaceGet = () => call<WorkspaceInfo>("workspace_get");
export const workspaceSet = (path: string) =>
  call<WorkspaceInfo>("workspace_set", { path });
export const workspaceSetNotes = (path: string) =>
  call<WorkspaceInfo>("workspace_set_notes", { path });
export const workspaceRecents = () =>
  call<WorkspaceInfo["recents"]>("workspace_recents");

/** Native folder picker (Tauri dialog plugin). Returns the chosen
 * absolute path, or null when the user cancels. */
export async function pickFolder(title: string): Promise<string | null> {
  if (!isTauri) return null;
  const picked = await openDialog({ directory: true, multiple: false, title });
  return typeof picked === "string" ? picked : null;
}

// ---- graph / git / checks ----
export const graphData = () => call<GraphData>("graph_data");
export const gitStatus = (cwd: string) => call<GitStatus>("git_status", { cwd });
export const gitRegistryGet = () => call<RegistryView>("git_registry_get");
export const gitDiscoverRepos = () => call<DiscoveredRepo[]>("git_discover_repos");
export const gitRepoAdd = (root: string, group?: string) =>
  call<RegistryView>("git_repo_add", { root, group: group ?? null });
export const gitRepoRemove = (root: string) => call<RegistryView>("git_repo_remove", { root });
export const gitRepoSetCanonical = (root: string) =>
  call<RegistryView>("git_repo_set_canonical", { root });
export const gitRepoSetGroup = (root: string, group: string) =>
  call<RegistryView>("git_repo_set_group", { root, group });
export const gitActionLog = (limit = 30) => call<GitActionEntry[]>("git_action_log", { limit });
export const gitRepoStatus = (root: string) => call<RepoStatus>("git_repo_status", { root });
export const gitRepoDiff = (root: string, path: string, mode: string) =>
  call<DiffResult>("git_repo_diff", { root, path, mode });
export const gitStage = (root: string, paths: string[]) =>
  call<RepoStatus>("git_stage", { root, paths });
export const gitUnstage = (root: string, paths: string[]) =>
  call<RepoStatus>("git_unstage", { root, paths });
export const gitCommit = (root: string, message: string, expectedStaged: string[]) =>
  call<CommitResult>("git_commit", { root, message, expectedStaged });
export const gitDiscard = (root: string, paths: string[], mode: "worktree" | "untracked") =>
  call<RepoStatus>("git_discard", { root, paths, mode });
export const gitStashList = (root: string) => call<StashEntry[]>("git_stash_list", { root });
export const gitStashPush = (root: string, message: string, includeUntracked: boolean, paths: string[]) =>
  call<RepoStatus>("git_stash_push", { root, message, includeUntracked, paths });
export const gitStashPop = (root: string, refName: string) =>
  call<RepoStatus>("git_stash_pop", { root, refName });
export const gitStashDrop = (root: string, refName: string) =>
  call<RepoStatus>("git_stash_drop", { root, refName });
export const gitLog = (root: string, limit = 10) => call<CommitInfo[]>("git_log", { root, limit });
export const gitUniqueCommits = (root: string) =>
  call<UniqueResult>("git_unique_commits", { root });
export const runChecks = () => call<CheckResult>("run_checks");

// ---- seeds ----
export const listSeeds = () => call<Seed[]>("list_seeds");
export const saveSeed = (title: string, body: string) =>
  call<Seed>("save_seed", { title, body });
export const setSeedStage = (id: string, stage: string) =>
  call<Seed[]>("set_seed_stage", { id, stage });
export const deleteSeed = (id: string) => call<Seed[]>("delete_seed", { id });
export const growSeed = (id: string) => call<string>("grow_seed", { id });

// ---- drawings ----
export const listDrawings = () => call<DrawingInfo[]>("list_drawings");
export const readDrawing = (name: string) =>
  call<string>("read_drawing", { name });
export const writeDrawing = (name: string, content: string) =>
  call<DrawingInfo>("write_drawing", { name, content });
export const exportDrawingSvg = (name: string, svg: string) =>
  call<string>("export_drawing_svg", { name, svg });
export const exportDrawingPng = (name: string, base64: string) =>
  call<string>("export_drawing_png", { name, base64 });

// ---- system ----
export const heyrishiStatus = () => call<HeyRishiStatus>("heyrishi_status");
export const setWatcher = (enabled: boolean) =>
  call<boolean>("set_watcher", { enabled });
export const autotestLog = (line: string) =>
  call<void>("autotest_log", { line }).catch(() => {});

export async function focusWindow() {
  if (!isTauri) return;
  try {
    await getCurrentWindow().setFocus();
  } catch {}
}

export function openExternal(url: string) {
  if (!/^https?:\/\//.test(url)) return;
  if (isTauri) openUrl(url).catch(() => {});
  else window.open(url, "_blank");
}

// ---- window controls (real, via Tauri window API) ----
export const windowMinimize = () =>
  isTauri ? getCurrentWindow().minimize().catch(() => {}) : undefined;
export const windowToggleMaximize = () =>
  isTauri ? getCurrentWindow().toggleMaximize().catch(() => {}) : undefined;
export const windowClose = () =>
  isTauri ? getCurrentWindow().close().catch(() => {}) : undefined;
export const windowStartDragging = () =>
  isTauri ? getCurrentWindow().startDragging().catch(() => {}) : undefined;
type ResizeDir = Parameters<
  ReturnType<typeof getCurrentWindow>["startResizeDragging"]
>[0];
export const windowStartResizeDragging = (dir: ResizeDir) =>
  isTauri
    ? getCurrentWindow().startResizeDragging(dir).catch(() => {})
    : undefined;
export const windowIsMaximized = (): Promise<boolean> =>
  isTauri
    ? getCurrentWindow().isMaximized().catch(() => false)
    : Promise.resolve(false);

// ---- window size/position restore (Workbench state) ----
const WINDOW_KEY = "codeveen-window-v1";

export async function windowRestoreState() {
  if (!isTauri) return;
  try {
    const raw = localStorage.getItem(WINDOW_KEY);
    if (!raw) return;
    const saved = JSON.parse(raw) as { w?: number; h?: number; x?: number; y?: number; maximized?: boolean };
    const { LogicalSize, LogicalPosition } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    if (saved.maximized) {
      await win.maximize().catch(() => {});
      return;
    }
    const sw = window.screen?.availWidth ?? 1920;
    const sh = window.screen?.availHeight ?? 1080;
    if (saved.w && saved.h) {
      const w = Math.max(1024, Math.min(saved.w, sw));
      const h = Math.max(640, Math.min(saved.h, sh));
      await win.setSize(new LogicalSize(w, h)).catch(() => {});
    }
    if (typeof saved.x === "number" && typeof saved.y === "number") {
      // Only restore a position that lands on the current screen.
      if (saved.x >= -100 && saved.y >= -50 && saved.x < sw - 200 && saved.y < sh - 100) {
        await win.setPosition(new LogicalPosition(saved.x, saved.y)).catch(() => {});
      }
    }
  } catch {
    // window restore is best-effort
  }
}

export function windowWatchState() {
  if (!isTauri) return () => {};
  let timer: ReturnType<typeof setTimeout> | null = null;
  let unlisten: (() => void) | null = null;
  const save = () => {
    if (timer) clearTimeout(timer);
    timer = setTimeout(async () => {
      try {
        const win = getCurrentWindow();
        const [size, pos, scale, maximized] = await Promise.all([
          win.innerSize(),
          win.innerPosition(),
          win.scaleFactor(),
          win.isMaximized(),
        ]);
        localStorage.setItem(
          WINDOW_KEY,
          JSON.stringify({
            w: Math.round(size.width / scale),
            h: Math.round(size.height / scale),
            x: Math.round(pos.x / scale),
            y: Math.round(pos.y / scale),
            maximized,
          }),
        );
      } catch {
        // ignore
      }
    }, 400);
  };
  getCurrentWindow()
    .onResized(save)
    .then((un) => {
      unlisten = un;
    })
    .catch(() => {});
  getCurrentWindow().onMoved(save).catch(() => {});
  return () => {
    unlisten?.();
    if (timer) clearTimeout(timer);
  };
}
export const windowOnResized = (cb: () => void) =>
  isTauri
    ? getCurrentWindow().onResized(cb).catch(() => () => {})
    : Promise.resolve(() => {});

// ---- events ----
type Unlisten = () => void;

export function onBridgeChanged(cb: () => void): Promise<Unlisten> {
  if (!isTauri) return Promise.resolve(() => {});
  return listen("bridge-changed", cb);
}

export function onBridgeStatus(cb: (watching: boolean) => void): Promise<Unlisten> {
  if (!isTauri) return Promise.resolve(() => {});
  return listen<boolean>("bridge-status", (e) => cb(e.payload));
}

export function onAutotest<T = unknown>(
  event: string,
  cb: (payload: T) => void,
): Promise<Unlisten> {
  if (!isTauri) return Promise.resolve(() => {});
  return listen<T>(event, (e) => cb(e.payload));
}

// ---- providers v2 / MCP / skills ----
// In a plain browser (vite preview) these read /providers-snapshot.json —
// a snapshot of REAL Rust-core outputs captured on this PC (see
// autotest "providers" mode) — and the UI labels it as a preview. In the
// desktop app everything is live Tauri IPC.
import type {
  ApiCheckResult,
  AuthDoneEvent,
  AuthLineEvent,
  McpCallResult,
  McpServerInfo,
  McpTool,
  McpToolList,
  ProviderAuth,
  KeyringStatus,
  ProviderHealth,
  ProviderInfo,
  RunDoneEvent,
  RunLineEvent,
  SkillInfo,
} from "../shared/types";

type ProvidersSnapshot = {
  generatedAt: string;
  providers: ProviderInfo[];
  health: ProviderHealth[];
  auth?: ProviderAuth[];
  apiChecks?: ApiCheckResult[];
  mcpServers: McpServerInfo[];
  mcpTools: Record<string, McpTool[]>;
  skills: SkillInfo[];
  run: { provider: string; prompt: string; ok: boolean; lines: string[] };
};

let snapshotPromise: Promise<ProvidersSnapshot | null> | null = null;
export function loadProvidersSnapshot(): Promise<ProvidersSnapshot | null> {
  if (isTauri) return Promise.resolve(null);
  if (!snapshotPromise) {
    snapshotPromise = fetch("/providers-snapshot.json")
      .then((r) => (r.ok ? r.json() : null))
      .catch(() => null);
  }
  return snapshotPromise;
}

const desktopRequired = () =>
  Promise.reject(new Error("desktop app required for this action"));

export const providersList = async (): Promise<ProviderInfo[]> => {
  if (isTauri) return call<ProviderInfo[]>("providers_list");
  const snap = await loadProvidersSnapshot();
  if (!snap) throw new Error("desktop app required (no preview snapshot found)");
  return snap.providers.map((x) => ({
    ...x,
    key_hint: x.key_hint ?? "",
    endpoint_kind: x.endpoint_kind ?? "",
    header_names: x.header_names ?? [],
    auth_method: x.auth_method ?? "",
  }));
};

export const providerHealth = async (id: string): Promise<ProviderHealth> => {
  if (isTauri) return call<ProviderHealth>("provider_health", { id });
  const snap = await loadProvidersSnapshot();
  const found = snap?.health.find((h) => h.id === id);
  if (!found) throw new Error("desktop app required for live health checks");
  return found;
};

export const providerAddCustom = (name: string, command: string, args: string[], useStdin: boolean) =>
  isTauri ? call<ProviderInfo[]>("provider_add_custom", { name, command, args, useStdin }) : desktopRequired();
export const providerAddEndpoint = (
  name: string,
  baseUrl: string,
  model: string,
  key: string,
  kind: string,
  headers: [string, string][],
) =>
  isTauri
    ? call<ProviderInfo[]>("provider_add_endpoint", { name, baseUrl, model, key, kind, headers })
    : desktopRequired();
export const providerEndpointUpdate = (id: string, name: string, baseUrl: string, model: string, kind: string) =>
  isTauri ? call<ProviderInfo[]>("provider_endpoint_update", { id, name, baseUrl, model, kind }) : desktopRequired();
export const providerEndpointSetHeaders = (id: string, headers: [string, string][]) =>
  isTauri ? call<ProviderInfo[]>("provider_endpoint_set_headers", { id, headers }) : desktopRequired();
export const providerDisconnect = (id: string) =>
  isTauri ? call<ProviderInfo[]>("provider_disconnect", { id }) : desktopRequired();
export const providerKeyringStatus = async (): Promise<KeyringStatus | null> => {
  if (!isTauri) return null;
  return call<KeyringStatus>("provider_keyring_status");
};

/** Copy text via the OS clipboard (Tauri plugin in the app,
 *  navigator.clipboard in a browser preview). Returns success so
 *  the UI can show honest "Copied" feedback. */
export async function copyText(text: string): Promise<boolean> {
  if (isTauri) {
    try {
      await clipboardWriteText(text);
      return true;
    } catch {
      // fall through to the web clipboard
    }
  }
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return false;
  }
}
export const providerRemove = (id: string) =>
  isTauri ? call<ProviderInfo[]>("provider_remove", { id }) : desktopRequired();
export const providerSetKey = (id: string, key: string) =>
  isTauri ? call<void>("provider_set_key", { id, key }) : desktopRequired();
export const providerRemoveKey = (id: string) =>
  isTauri ? call<void>("provider_remove_key", { id }) : desktopRequired();
export const providerRecordGrant = (id: string) =>
  isTauri ? call<ProviderInfo[]>("provider_record_grant", { id }) : desktopRequired();
export const providerOpenAntigravity = () =>
  isTauri ? call<string>("provider_open_antigravity") : desktopRequired();
export const providerOpenTerminal = (id: string) =>
  isTauri ? call<string>("provider_open_terminal", { id }) : desktopRequired();

// ---- providers v3: real auth + API check ----

export const providerAuthStatus = async (id: string): Promise<ProviderAuth> => {
  if (isTauri) return call<ProviderAuth>("provider_auth_status", { id });
  const snap = await loadProvidersSnapshot();
  const found = snap?.auth?.find((a) => a.id === id);
  if (!found) throw new Error("desktop app required for live auth checks");
  return found;
};

export const providerAuthStatusAll = async (): Promise<ProviderAuth[]> => {
  if (isTauri) return call<ProviderAuth[]>("provider_auth_status_all");
  const snap = await loadProvidersSnapshot();
  return snap?.auth ?? [];
};

export const providerMeta = async (): Promise<ProviderMeta[]> => {
  if (isTauri) return call<ProviderMeta[]>("provider_meta");
  return [];
};

export const providerApiCheck = async (id: string, deep: boolean): Promise<ApiCheckResult> => {
  if (isTauri) return call<ApiCheckResult>("provider_api_check", { id, deep });
  const snap = await loadProvidersSnapshot();
  const found = snap?.apiChecks?.find((c) => c.id === id);
  if (!found) throw new Error("desktop app required for live API checks");
  return found;
};

/** Live model ids from the provider CLI or GET /v1/models (endpoints). */
export const providerListModels = async (id: string): Promise<string[]> => {
  if (isTauri) return call<string[]>("provider_list_models", { id });
  const snap = await loadProvidersSnapshot();
  const p = snap?.providers.find((x) => x.id === id);
  return p?.models ?? [];
};

export const loadSnapshotApiChecks = async (): Promise<ApiCheckResult[]> => {
  if (isTauri) return [];
  const snap = await loadProvidersSnapshot();
  return snap?.apiChecks ?? [];
};

export const providerAuthStart = (id: string, optionA: string | null, optionB: string | null) =>
  isTauri
    ? call<string>("provider_auth_start", { id, optionA, optionB })
    : desktopRequired();
export const providerAuthInput = (flowId: string, text: string) =>
  isTauri ? call<void>("provider_auth_input", { flowId, text }) : desktopRequired();
export const providerAuthCancel = (flowId: string) =>
  isTauri ? call<void>("provider_auth_cancel", { flowId }) : desktopRequired();
export const providerGeminiSetKey = (key: string) =>
  isTauri ? call<ProviderAuth>("provider_gemini_set_key", { key }) : desktopRequired();
export const providerLogout = (id: string, optionA: string | null) =>
  isTauri ? call<ProviderAuth>("provider_logout", { id, optionA }) : desktopRequired();

export function onProviderAuthLine(cb: (e: AuthLineEvent) => void): Promise<Unlisten> {
  if (!isTauri) return Promise.resolve(() => {});
  return listen<AuthLineEvent>("provider-auth-line", (e) => cb(e.payload));
}

export function onProviderAuthDone(cb: (e: AuthDoneEvent) => void): Promise<Unlisten> {
  if (!isTauri) return Promise.resolve(() => {});
  return listen<AuthDoneEvent>("provider-auth-done", (e) => cb(e.payload));
}

export const mcpListServers = async (): Promise<McpServerInfo[]> => {
  if (isTauri) return call<McpServerInfo[]>("mcp_list_servers");
  const snap = await loadProvidersSnapshot();
  return snap?.mcpServers ?? [];
};
export const mcpAddServer = (name: string, command: string, args: string[]) =>
  isTauri ? call<McpServerInfo[]>("mcp_add_server", { name, command, args }) : desktopRequired();
export const mcpRemoveServer = (id: string) =>
  isTauri ? call<McpServerInfo[]>("mcp_remove_server", { id }) : desktopRequired();
export const mcpListTools = async (serverId: string): Promise<McpToolList> => {
  if (isTauri) return call<McpToolList>("mcp_list_tools", { serverId });
  const snap = await loadProvidersSnapshot();
  const tools = snap?.mcpTools[serverId];
  if (!tools) throw new Error("desktop app required for live MCP tool listing");
  // The browser build has no process to hash, so nothing is ever pinned there.
  return { tools, pinned_hash: null, current_hash: "", changed: false };
};
/** Re-pin after the user has looked at a changed tool set. */
export const mcpApproveTools = (serverId: string) =>
  isTauri ? call<McpServerInfo[]>("mcp_approve_tools", { serverId }) : desktopRequired();
export const mcpGetContextEnabled = async (): Promise<boolean> =>
  isTauri ? call<boolean>("mcp_get_context_enabled") : true;
export const mcpSetContextEnabled = (enabled: boolean) =>
  isTauri ? call<boolean>("mcp_set_context_enabled", { enabled }) : Promise.resolve(enabled);
export const mcpCallTool = (serverId: string, tool: string, argsJson: string) =>
  isTauri ? call<McpCallResult>("mcp_call_tool", { serverId, tool, argsJson }) : desktopRequired();

export const listSkills = async (): Promise<SkillInfo[]> => {
  if (isTauri) return call<SkillInfo[]>("list_skills");
  const snap = await loadProvidersSnapshot();
  return snap?.skills ?? [];
};
export const setSkillEnabled = (id: string, enabled: boolean, overrideHigh: boolean) =>
  isTauri ? call<SkillInfo[]>("set_skill_enabled", { id, enabled, overrideHigh }) : desktopRequired();
export const installSkill = (sourcePath: string) =>
  isTauri ? call<SkillInfo[]>("install_skill", { sourcePath }) : desktopRequired();
export const removeSkill = (id: string) =>
  isTauri ? call<SkillInfo[]>("remove_skill", { id }) : desktopRequired();

// ---- streaming runs ----
type LineCb = (e: RunLineEvent) => void;
type DoneCb = (e: RunDoneEvent) => void;
const browserLineCbs = new Set<LineCb>();
const browserDoneCbs = new Set<DoneCb>();
const browserTimers = new Map<string, ReturnType<typeof setInterval>>();

export function onProviderRunLine(cb: LineCb): Promise<Unlisten> {
  if (isTauri) return listen<RunLineEvent>("provider-run-line", (e) => cb(e.payload));
  browserLineCbs.add(cb);
  return Promise.resolve(() => browserLineCbs.delete(cb));
}

export function onProviderRunDone(cb: DoneCb): Promise<Unlisten> {
  if (isTauri) return listen<RunDoneEvent>("provider-run-done", (e) => cb(e.payload));
  browserDoneCbs.add(cb);
  return Promise.resolve(() => browserDoneCbs.delete(cb));
}

export const providerRun = async (
  runId: string,
  providerId: string,
  prompt: string,
  model: string | null,
): Promise<void> => {
  if (isTauri) {
    await call<void>("provider_run", { runId, providerId, prompt, model });
    return;
  }
  // Browser preview: replay the captured real run transcript.
  const snap = await loadProvidersSnapshot();
  if (!snap) throw new Error("desktop app required to run providers");
  const lines = snap.run.lines;
  let i = 0;
  const timer = setInterval(() => {
    if (i < lines.length) {
      const line = lines[i++];
      browserLineCbs.forEach((cb) => cb({ run_id: runId, stream: "stdout", line }));
    } else {
      clearInterval(timer);
      browserTimers.delete(runId);
      browserDoneCbs.forEach((cb) =>
        cb({ run_id: runId, ok: snap.run.ok, detail: "preview replay of captured run" }),
      );
    }
  }, 300);
  browserTimers.set(runId, timer);
};

export const providerRunCancel = async (runId: string): Promise<void> => {
  if (isTauri) {
    await call<void>("provider_run_cancel", { runId });
    return;
  }
  const t = browserTimers.get(runId);
  if (t) clearInterval(t);
  browserTimers.delete(runId);
  browserDoneCbs.forEach((cb) => cb({ run_id: runId, ok: false, detail: "cancelled" }));
};

// ---- integrated terminal (real PTYs in the Rust core) ----
export type TerminalOutputEvent = { id: string; data: number[] };
export type TerminalExitEvent = { id: string; code: number };

export const terminalSpawn = (id: string, cols: number, rows: number, cwd: string | null) =>
  call<void>("terminal_spawn", { id, cols, rows, cwd: cwd || null });
export const terminalWrite = (id: string, data: string) =>
  call<void>("terminal_write", { id, data });
export const terminalResize = (id: string, cols: number, rows: number) =>
  call<void>("terminal_resize", { id, cols, rows });
export const terminalKill = (id: string) => call<void>("terminal_kill", { id });

export function onTerminalOutput(cb: (e: TerminalOutputEvent) => void): Promise<Unlisten> {
  if (!isTauri) return Promise.resolve(() => {});
  return listen<TerminalOutputEvent>("terminal-output", (e) => cb(e.payload));
}

export function onTerminalExit(cb: (e: TerminalExitEvent) => void): Promise<Unlisten> {
  if (!isTauri) return Promise.resolve(() => {});
  return listen<TerminalExitEvent>("terminal-exit", (e) => cb(e.payload));
}

// ---- HTML preview asset URLs ----
// Tauri's asset protocol serves local files to the webview; the HTML
// preview points its <base> at the file's directory so relative
// css/js/img resolve exactly like they would in a browser.
import { convertFileSrc } from "@tauri-apps/api/core";

export function assetUrlFor(absPath: string): string | null {
  if (!isTauri) return null;
  return convertFileSrc(absPath);
}

export function assetDirUrl(filePath: string): string | null {
  if (!isTauri) return null;
  const dir = filePath.slice(0, filePath.lastIndexOf("/"));
  if (!dir) return null;
  return convertFileSrc(dir) + "/";
}

// ---- director layer (Phase 2) ----
export async function directorProfilesList(): Promise<ModelProfile[]> {
  return call<ModelProfile[]>("director_profiles_list", {});
}
export async function directorProfileSet(patch: { provider: string; model: string; family?: string; context_window?: number; tool_dialect?: string; instruction_pack?: string; cost_hint?: string }): Promise<ModelProfile> {
  return call<ModelProfile>("director_profile_set", { patch: { family: null, context_window: null, tool_dialect: null, instruction_pack: null, cost_hint: null, ...patch } });
}
export async function drivingTestRun(provider: string, model?: string): Promise<string> {
  return call<string>("driving_test_run", { provider, model: model ?? null });
}
export async function drivingResultsList(limit?: number): Promise<DrivingRunInfo[]> {
  return call<DrivingRunInfo[]>("driving_results_list", { limit: limit ?? null });
}
export async function trustTierOverride(provider: string, model: string, tier: string, reason: string): Promise<ModelProfile> {
  return call<ModelProfile>("trust_tier_override", { provider, model: model || null, tier, reason });
}
export async function fallbackChainSet(chain: ChainEntry[], scope?: string): Promise<ChainEntry[]> {
  return call<ChainEntry[]>("fallback_chain_set", { scope: scope ?? null, chain });
}
export async function fallbackChainGet(scope?: string): Promise<ChainEntry[]> {
  return call<ChainEntry[]>("fallback_chain_get", { scope: scope ?? null });
}

// ---- custom model persistence ----
export async function providerSaveCustomModel(id: string, model: string): Promise<string[]> {
  return call<string[]>("provider_save_custom_model", { id, model });
}

// ---- Context & Long-Term Memory ----
export async function memoryList(cwd?: string | null, scope?: string | null, query?: string | null): Promise<MemoryItem[]> {
  if (!isTauri) return [];
  return call<MemoryItem[]>("memory_list", { cwd: cwd ?? null, scope: scope ?? null, query: query ?? null });
}

export async function memoryUpsert(args: {
  cwd?: string | null;
  id?: string | null;
  kind: string;
  scope: string;
  title: string;
  content: string;
  pinned?: boolean;
  files?: string[];
  threads?: string[];
  tags?: string[];
  source?: string;
}): Promise<MemoryItem> {
  return call<MemoryItem>("memory_upsert", {
    cwd: args.cwd ?? null,
    id: args.id ?? null,
    kind: args.kind,
    scope: args.scope,
    title: args.title,
    content: args.content,
    pinned: args.pinned ?? false,
    files: args.files ?? [],
    threads: args.threads ?? [],
    tags: args.tags ?? [],
    source: args.source ?? "user",
  });
}

export async function memoryDelete(cwd: string | null | undefined, id: string): Promise<boolean> {
  return call<boolean>("memory_delete", { cwd: cwd ?? null, id });
}

// ---- Safety: Undo, Verify Receipt, Handoff, Destructive Guard ----
export async function safetyUndoRun(runId: string, cwd?: string | null): Promise<UndoResult> {
  return call<UndoResult>("safety_undo_run", { runId, cwd: cwd ?? null });
}

export async function safetyListSnapshots(cwd?: string | null): Promise<SnapshotManifest[]> {
  if (!isTauri) return [];
  return call<SnapshotManifest[]>("safety_list_snapshots", { cwd: cwd ?? null });
}

export async function safetyVerifyReceipt(cwd?: string | null, customCmd?: string | null): Promise<VerifyReceipt> {
  return call<VerifyReceipt>("safety_verify_receipt", { cwd: cwd ?? null, customCmd: customCmd ?? null });
}

export async function safetyCreateHandoff(args: {
  cwd?: string | null;
  threadRoot?: string | null;
  fromProvider: string;
  toProvider: string;
  reason: string;
  summary: string;
}): Promise<HandoffPacket> {
  return call<HandoffPacket>("safety_create_handoff", {
    cwd: args.cwd ?? null,
    threadRoot: args.threadRoot ?? null,
    fromProvider: args.fromProvider,
    toProvider: args.toProvider,
    reason: args.reason,
    summary: args.summary,
  });
}

export async function safetyCheckCommand(text: string): Promise<GuardHit | null> {
  if (!isTauri) return null;
  return call<GuardHit | null>("safety_check_command", { text });
}

export async function usageDashboard(): Promise<import("../shared/types").UsageDashboard> {
  return call("usage_dashboard");
}

export async function usageGetConsent(): Promise<{ claude_live_oauth: boolean }> {
  return call("usage_get_consent");
}

export async function usageSetConsent(claudeLiveOauth: boolean): Promise<{ claude_live_oauth: boolean }> {
  return call("usage_set_consent", { claude_live_oauth: claudeLiveOauth });
}

export async function cloudDaemonStatus(cwd?: string | null) {
  if (!isTauri) {
    return {
      running: false,
      cwd: cwd || "",
      pid: 0,
      started_at: "",
      last_tick_at: "",
      ticks: 0,
      schedules: [] as { id: string; cron_hint: string; prompt: string; provider: string; enabled: boolean }[],
      last_digest_path: null as string | null,
      note: "Desktop only",
    };
  }
  return call("cloud_daemon_status", { cwd: cwd ?? null });
}

export async function cloudWriteDigest(cwd?: string | null): Promise<string> {
  return call("cloud_write_digest", { cwd: cwd ?? null });
}

export async function cloudListSchedules(cwd?: string | null) {
  if (!isTauri) return [];
  return call("cloud_list_schedules", { cwd: cwd ?? null });
}

export async function cloudUpsertSchedule(args: {
  cwd?: string | null;
  id: string;
  cronHint: string;
  prompt: string;
  provider?: string;
  enabled?: boolean;
}) {
  return call("cloud_upsert_schedule", {
    cwd: args.cwd ?? null,
    id: args.id,
    cron_hint: args.cronHint,
    prompt: args.prompt,
    provider: args.provider ?? null,
    enabled: args.enabled ?? true,
  });
}
