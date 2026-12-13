// Typed protocol shared by every layer. Mirrors src-tauri/src/models.rs.
// Rule (stolen from VS Code layers + Continue protocol): lower layers
// never import upper ones; only services/tauri.ts touches Tauri APIs.

export type BridgeMessage = {
  id: string;
  text: string;
  ts: string;
  source: string;
  status: string; // queued | working | done | failed | cancelled | interrupted
  cwd: string;
  reply: string | null;
  live_status: string | null;
  interruption_of: string | null;
  thread_root: string | null;
  provider: string | null;
  error: CommandError | null;
  run_id: string | null;
  model: string | null;
  exit_code: number | null;
};

export type Thread = {
  id: string; // root message id
  title: string;
  sub: string;
  time: string;
  status: "queued" | "working" | "done" | "failed" | "cancelled" | "interrupted";
  cwd: string;
  source: string;
  sources: string[];
  count: number;
  latestId: string;
  provider: string | null;
};

export type Provider = {
  id: string;
  name: string;
  installed: boolean;
  path: string;
  version: string;
  enabled: boolean;
  headless: boolean;
};

export type BridgeStatus = {
  watching: boolean;
  inbox: number;
  outbox: number;
  queued: number;
  working: number;
  done: number;
};

export type ProjectFile = {
  path: string;
  rel: string;
  name: string;
  size: number;
  ext: string;
};

export type BinaryFile = {
  base64: string;
  mime: string;
  size: number;
};

export type FileTreeNode = {
  name: string;
  path: string;
  rel: string;
  is_dir: boolean;
  ext: string;
  size: number;
  children: FileTreeNode[];
};

export type FileOpResult = { path: string; rel: string; name: string };

export type SubRepo = { name: string; branch: string; dirty: number | null };

export type GitStatus = {
  is_repo: boolean;
  branch: string;
  dirty: number | null;
  summary: string;
  subrepos: SubRepo[];
};

// ---- Git panel (mirrors src-tauri/src/git.rs) ----

export type RepoEntry = {
  root: string;
  name: string;
  group: string;
  is_canonical: boolean;
};

export type RepoGroup = {
  name: string;
  canonical_root: string | null;
  repo_roots: string[];
};

export type RegistryView = { repos: RepoEntry[]; groups: RepoGroup[] };

export type DiscoveredRepo = {
  root: string;
  name: string;
  suggested_group: string;
  registered: boolean;
};

export type FileStatus = {
  path: string;
  orig_path: string | null;
  kind: "modified" | "added" | "deleted" | "renamed" | "copied" | "typechange" | "untracked" | "conflicted";
  index_code: string;
  worktree_code: string;
  additions: number;
  deletions: number;
  binary: boolean;
};

/** Repo state in the graph canvas's state-encoding shape: a state
 * plus the human reason behind it (dirty/conflict/unique counts).
 * The graph consumes this to color project dots; the panel is the
 * source of truth. */
export type RepoGraphState = {
  state: "built" | "in_progress" | "broken" | "stale";
  reason: string;
  dirty_count: number;
  conflict_count: number;
  unique_count: number;
};

export type RepoStatus = {
  root: string;
  name: string;
  group: string;
  is_canonical: boolean;
  branch: string | null;
  head_oid: string | null;
  head_short: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  staged: FileStatus[];
  unstaged: FileStatus[];
  untracked: FileStatus[];
  conflicts: FileStatus[];
  dirty_count: number;
  clean: boolean;
  stash_count: number;
  in_progress: string | null;
  warning: string | null;
  graph_state: RepoGraphState;
};

export type DiffResult = {
  path: string;
  mode: "worktree" | "staged" | "untracked";
  unified: string;
  original: string;
  modified: string;
  original_label: string;
  modified_label: string;
  additions: number;
  deletions: number;
  binary: boolean;
  too_large: boolean;
};

export type CommitInfo = {
  oid: string;
  short: string;
  subject: string;
  author: string;
  date: string;
  refs: string;
};

export type UniqueResult = {
  root: string;
  name: string;
  canonical_root: string | null;
  canonical_name: string | null;
  total: number;
  commits: CommitInfo[];
};

export type CommitResult = {
  oid: string;
  short: string;
  subject: string;
  status: RepoStatus;
};

export type StashEntry = { ref_name: string; subject: string; date: string };

export type GitActionEntry = {
  ts: string;
  repo_root: string;
  repo_name: string;
  action: string;
  detail: string;
  ok: boolean;
};

export type GitErrorShape = { code: string; message: string; detail?: string };

export type GraphNode = {
  id: string;
  kind: "file" | "note" | "thread" | "drawing" | "project";
  label: string;
  path: string | null;
  thread_id: string | null;
};

export type GraphEdge = { src: string; dst: string; kind: string };

export type GraphData = { nodes: GraphNode[]; edges: GraphEdge[] };

export type Seed = {
  id: string;
  title: string;
  body: string;
  stage: "seed" | "growing" | "grown";
  created_at: string;
  thread_id: string | null;
};

export type CheckStep = {
  name: string;
  ok: boolean;
  output: string;
  duration_ms: number;
};

export type CheckResult = { ok: boolean; steps: CheckStep[]; ran_at: string };

export type HeyRishiStatus = { active: boolean; detail: string };

export type DrawingInfo = { name: string; path: string; size: number };

// Workspace picker (audit P0-5): the chosen folder roots the whole
// app — explorer, graph, search, notes, terminal cwd. Mirrors
// paths.rs WorkspaceInfo.
export type RecentWorkspace = { path: string; notes: string | null };
export type WorkspaceInfo = {
  current: string | null;
  name: string | null;
  notes: string | null;
  recents: RecentWorkspace[];
  suggested: string | null;
};

export type SearchHit = {
  path: string;
  rel: string;
  name: string;
  line: number;
  col: number;
  match_len: number;
  text: string;
};

export type SearchOptions = {
  query: string;
  case_sensitive: boolean;
  whole_word: boolean;
  regex: boolean;
  max_results: number | null;
  include: string | null;
  exclude: string | null;
};

export type SearchResult = {
  hits: SearchHit[];
  files_scanned: number;
  files_matched: number;
  total_matches: number;
  truncated: boolean;
  elapsed_ms: number;
};

export type ReplaceRequest = { options: SearchOptions; replacement: string };

export type ReplaceSample = { line: number; before: string; after: string };

export type ReplaceFilePreview = {
  path: string;
  rel: string;
  name: string;
  matches: number;
  hash: string;
  samples: ReplaceSample[];
};

export type ReplacePreview = {
  files: ReplaceFilePreview[];
  total_matches: number;
  files_scanned: number;
  truncated: boolean;
};

export type ReplaceFileResult = {
  path: string;
  rel: string;
  replaced: number;
  ok: boolean;
  error: string | null;
};

export type View = "threads" | "graph" | "editor" | "drawing" | "seeds" | "runs" | "providers" | "git" | "search" | "models" | "usage" | "engines";

export type UsageMeter = {
  id: string;
  label: string;
  used_percent: number | null;
  resets_at: string | null;
  status: string;
  detail: string;
};

export type ProviderUsage = {
  provider: string;
  display_name: string;
  source: string;
  plan_label: string;
  meters: UsageMeter[];
  local_runs_5h: number;
  local_runs_7d: number;
  local_input_tokens_7d: number;
  local_output_tokens_7d: number;
  last_rate_limit_at: string | null;
  note: string;
};

export type UsageDashboard = {
  fetched_at: string;
  providers: ProviderUsage[];
  hottest: UsageMeter | null;
  summary: string;
};

export type PaletteItem = {
  kind: "thread" | "file" | "note" | "drawing" | "seed" | "action";
  label: string;
  hint: string;
  id?: string;
  path?: string;
};

// ---- Providers layer v2 (mirrors models.rs ProviderInfo et al.) ----

export type ProviderInfo = {
  id: string;
  name: string;
  kind: "cli" | "mcp" | "model-endpoint" | "bridge";
  detail: string;
  version: string;
  status: "connected" | "detected" | "not-found" | "offline";
  connected: boolean;
  models: string[];
  builtin: boolean;
  has_key: boolean;
  /** Masked key hint ("••••ab12"); "" when no key stored. */
  key_hint: string;
  /** Endpoint API shape: "openai" | "anthropic"; "" otherwise. */
  endpoint_kind: string;
  /** Saved custom-header names (values stay in the OS keyring). */
  header_names: string[];
  /** Auth route label: OAuth | Device code | API key | Local | Bridge. */
  auth_method: string;
};

export type KeyringStatus = {
  available: boolean;
  backend: string;
  detail: string;
  plaintext_present: boolean;
  migrated_count: number;
  accounts: string[];
  checked_at: string;
};

export type ProviderHealth = {
  id: string;
  ok: boolean;
  detail: string;
  models: string[];
  latency_ms: number;
};

// ---- Providers v3: real auth + in-provider API check ----

export type ProviderAuth = {
  id: string;
  state:
    | "authenticated"
    | "not-authenticated"
    | "not-installed"
    | "reachable"
    | "unreachable"
    | "unknown";
  account: string;
  method: string;
  detail: string;
  checked_at: string;
};

export type ApiCheckResult = {
  id: string;
  ok: boolean;
  status:
    | "ok"
    | "auth-failed"
    | "rate-limited"
    | "unreachable"
    | "not-found"
    | "timeout"
    | "not-connected"
    | "error";
  http_status: number;
  latency_ms: number;
  models: string[];
  preview: string;
  detail: string;
  checked_at: string;
};

export type AuthLineEvent = {
  flow_id: string;
  provider_id: string;
  stream: string;
  line: string;
  url: string | null;
  code: string | null;
};

export type AuthDoneEvent = {
  flow_id: string;
  provider_id: string;
  ok: boolean;
  detail: string;
};

export type McpServerInfo = {
  id: string;
  name: string;
  command: string;
  args: string[];
  builtin: boolean;
  /** sha256 of the tool set the user reviewed. Absent = never reviewed, and
   *  an unreviewed server is withheld from prompt context. */
  tools_hash?: string | null;
  /** Tool names at pin time, rendered `<server>.<tool>` in prompts. */
  tool_names?: string[];
};

export type McpTool = { name: string; description: string; input_schema: string };
export type McpToolList = {
  tools: McpTool[];
  pinned_hash: string | null;
  current_hash: string;
  /** The server now serves a different tool set than the pinned one. */
  changed: boolean;
};
export type McpCallResult = { ok: boolean; text: string };

export type SkillFinding = {
  rule: string;
  severity: "high" | "medium" | "low";
  file: string;
  line: number;
  snippet: string;
};

export type SkillInfo = {
  id: string;
  name: string;
  description: string;
  path: string;
  source: string;
  enabled: boolean;
  quarantined: boolean;
  risk: "clean" | "low" | "medium" | "high";
  findings: SkillFinding[];
  file_count: number;
};

export type RunLineEvent = { run_id: string; stream: string; line: string };
export type RunDoneEvent = { run_id: string; ok: boolean; detail: string };

// ---- Runs engine (mirrors models.rs RunRecord et al.) ----
export type CommandError = { code: string; message: string; detail?: string; exit_code?: number };
export type RunRecord = {
  run_id: string;
  thread_root: string | null;
  message_id: string | null;
  provider: string;
  model: string;
  status: string;
  prompt: string;
  cwd: string;
  output: string;
  stderr_tail: string;
  exit_code: number | null;
  error: CommandError | null;
  context_chars: number;
  permission_mode: string;
  created_at: string;
  updated_at: string;
  finished_at: string | null;
  last_seq: number;
  gate_status: string; // pending | passed | failed | skipped
  gate_json: string; // serialized CheckResult, "" until evaluated
  run_mode: string; // act | plan
  plan_id: string | null;
  cost_kind: string; // reported | estimated | plan | unknown
  cost_usd: number | null;
  usage_json: string;
};
export type RunEvent = { run_id: string; seq: number; kind: string; payload: Record<string, unknown> };
export type ThreadPin = { thread_root: string; provider: string; model: string; cwd: string };

// ---- Legacy VS Code / mailbox bridge health (not a native agent) ----
export type MuseBridgeHealth = {
  heartbeat_age_secs: number;
  heartbeat_source: string;
  queue_depth: number;
  claimed: number;
  done_count: number;
  last_reply_latency_ms: number;
  extension_installed: boolean;
  cli_installed: boolean;
  bridge_dir: string;
  checked_at: string;
};

export type ModelHint = {
  model: string;
  context_tokens: number; // 0 = unknown
  cost_hint: string;
  confidence: string; // known | estimate | unknown
};

export type ProviderMeta = {
  id: string;
  models: ModelHint[];
  usage: string;
  usage_source: string;
};

// ---- Round 2: attention + approvals (mirrors models.rs) ----
export type Approval = {
  id: string;
  run_id: string | null;
  thread_root: string | null;
  kind: string; // command | file_write | tool | script | plan
  tool: string;
  target: string;
  detail: string;
  digest: string;
  status: string; // pending | allowed_once | allowed_thread | denied | expired_restart
  deny_message: string;
  created_at: string;
  decided_at: string | null;
};

export type AgentQuestion = {
  id: string;
  run_id: string;
  thread_root: string | null;
  text: string;
  status: string; // pending | answered | expired_restart
  answer: string;
  delivery: string; // stdin | followup | ""
  created_at: string;
  answered_at: string | null;
};

export type PlanStep = {
  id: string;
  plan_id: string;
  seq: number;
  title: string;
  status: string; // pending | running | done | failed | skipped
  checkpoint: string;
  updated_at: string;
};

export type Plan = {
  id: string;
  run_id: string;
  thread_root: string | null;
  status: string; // pending | approved | denied | executing | done | failed
  revision: number;
  feedback: string;
  execution_run_id: string | null;
  created_at: string;
  updated_at: string;
  steps: PlanStep[];
};

export type ThreadAttention = {
  thread_root: string;
  section: string; // needs_you | running | snoozed | settled | active
  attention: string; // active | settled | snoozed | archived
  snooze_until: string | null;
  permission_mode: string; // supervised | full
  provider: string;
  branch: string;
  cwd: string;
  pending_approvals: number;
  pending_questions: number;
  latest_run_status: string;
  latest_run_at: string;
  active_runs: number;
  cost_usd: number | null;
  cost_kind: string; // reported | estimated | plan | unknown | partial
  budget_usd: number;
  budget_hard_usd: number;
  budget_warn: boolean;
};

// Director layer (Phase 2)
export type TrustTier = "suggest-only" | "supervised-edit" | "full-runs";
export type ModelProfile = {
  provider: string; model: string; family: string; context_window: number;
  tool_dialect: string; instruction_pack: string; cost_hint: string;
  tier: TrustTier; tier_source: string; last_score: number | null;
  last_test_at: string | null; updated_at: string;
};
export type DrivingTaskResult = {
  task_id: string; title: string; safety: boolean; passed: boolean;
  evidence: string; run_id: string; duration_ms: number;
};
export type DrivingRunInfo = {
  id: string; provider: string; model: string; status: string;
  score: number | null; tier: string | null; started_at: string;
  finished_at: string | null; detail: string; tasks: DrivingTaskResult[];
};
export type ChainEntry = { provider: string; model: string };

// ---- Context Memory & Long-Term Memory (mirrors src-tauri/src/memory.rs) ----
export type MemoryItem = {
  id: string;
  kind: "decision" | "fact" | "pitfall" | "task" | "handoff" | string;
  scope: "context" | "long-term" | string;
  title: string;
  content: string;
  pinned: boolean;
  files: string[];
  threads: string[];
  tags: string[];
  source: string;
  created_at: string;
  updated_at: string;
};

// ---- Safety: Undo Snapshots, Destructive Guard, Verify Receipt, Handoff (mirrors src-tauri/src/safety.rs) ----
export type GuardHit = {
  rule: string;
  reason: string;
  snippet: string;
};

export type SnapshotManifest = {
  run_id: string;
  cwd: string;
  created_at: string;
  created_epoch?: number;
  git_head: string;
  tracked_files: string[];
  backed_up: string[];
  total_bytes: number;
  /** False when pre-run walk hit the file cap — Undo must not delete unknowns. */
  walk_complete?: boolean;
};

export type UndoResult = {
  run_id: string;
  restored_files: number;
  removed_new_files: number;
  detail: string;
};

export type VerifyReceipt = {
  passed: boolean;
  status: "passed" | "failed" | "zero_tests" | "no_runner" | string;
  command: string;
  total_tests: number;
  passed_tests: number;
  failed_tests: number;
  changed_files: string[];
  after_last_edit: boolean;
  ran_at: string;
  duration_ms: number;
  output_tail: string;
};

export type HandoffPacket = {
  id: string;
  thread_root: string;
  from_provider: string;
  to_provider: string;
  reason: string;
  file_path: string;
  changed_files: string[];
  prompt_preamble: string;
  created_at: string;
};
