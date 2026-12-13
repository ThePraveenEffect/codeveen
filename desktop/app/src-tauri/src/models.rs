// Shared data models — the typed protocol between the Rust core and the UI.
// Stolen pattern: Continue's typed core protocol (core/protocol/*) — every
// cross-boundary payload is a named struct, never ad-hoc JSON in components.
use serde::{Deserialize, Serialize};

#[derive(Serialize, Clone)]
pub struct BridgeMessage {
    pub id: String,
    pub text: String,
    pub ts: String,
    pub source: String,
    pub status: String, // queued | working | done | failed | cancelled | interrupted
    pub cwd: String,
    pub reply: Option<String>,
    pub live_status: Option<String>,
    pub interruption_of: Option<String>,
    pub thread_root: Option<String>,
    pub provider: Option<String>,
    pub error: Option<CommandError>,
    pub run_id: Option<String>,
    pub model: Option<String>,
    pub exit_code: Option<i32>,
}

#[derive(Serialize, Clone)]
pub struct Provider {
    pub id: String,
    pub name: String,
    pub installed: bool,
    pub path: String,
    pub version: String,
    pub enabled: bool,
    pub headless: bool,
}

#[derive(Serialize)]
pub struct BridgeStatus {
    pub watching: bool,
    pub inbox: usize,
    pub outbox: usize,
    pub queued: usize,
    pub working: usize,
    pub done: usize,
}

#[derive(Serialize, Clone)]
pub struct ProjectFile {
    pub path: String,
    pub rel: String,
    pub name: String,
    pub size: u64,
    pub ext: String,
}

#[derive(Serialize, Clone)]
pub struct SubRepo {
    pub name: String,
    pub branch: String,
    pub dirty: Option<usize>,
}

#[derive(Serialize, Clone)]
pub struct GitStatus {
    pub is_repo: bool,
    pub branch: String,
    pub dirty: Option<usize>,
    pub summary: String,
    pub subrepos: Vec<SubRepo>,
}

#[derive(Serialize, Clone)]
pub struct GraphNode {
    pub id: String,
    pub kind: String, // file | note | thread
    pub label: String,
    pub path: Option<String>,
    pub thread_id: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct GraphEdge {
    pub src: String,
    pub dst: String,
    pub kind: String, // imports | links | mentions
}

#[derive(Serialize, Clone)]
pub struct GraphData {
    pub nodes: Vec<GraphNode>,
    pub edges: Vec<GraphEdge>,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct Seed {
    pub id: String,
    pub title: String,
    pub body: String,
    pub stage: String, // seed | growing | grown
    pub created_at: String,
    pub thread_id: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct CheckStep {
    pub name: String,
    pub ok: bool,
    pub output: String,
    pub duration_ms: u128,
}

#[derive(Serialize, Clone)]
pub struct CheckResult {
    pub ok: bool,
    pub steps: Vec<CheckStep>,
    pub ran_at: String,
}

#[derive(Serialize, Clone)]
pub struct HeyRishiStatus {
    pub active: bool,
    pub detail: String,
}

#[derive(Serialize, Clone)]
pub struct SearchHit {
    pub path: String,
    pub rel: String,
    pub name: String,
    pub line: usize,
    pub col: usize,
    pub match_len: usize,
    pub text: String,
}

#[derive(Deserialize, Clone)]
pub struct SearchOptions {
    pub query: String,
    pub case_sensitive: bool,
    pub whole_word: bool,
    pub regex: bool,
    pub max_results: Option<usize>,
    pub include: Option<String>,
    pub exclude: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct SearchResult {
    pub hits: Vec<SearchHit>,
    pub files_scanned: usize,
    pub files_matched: usize,
    pub total_matches: usize,
    pub truncated: bool,
    pub elapsed_ms: u64,
}

#[derive(Deserialize, Clone)]
pub struct ReplaceRequest {
    pub options: SearchOptions,
    pub replacement: String,
}

#[derive(Serialize, Clone)]
pub struct ReplaceSample {
    pub line: usize,
    pub before: String,
    pub after: String,
}

#[derive(Serialize, Clone)]
pub struct ReplaceFilePreview {
    pub path: String,
    pub rel: String,
    pub name: String,
    pub matches: usize,
    pub hash: String,
    pub samples: Vec<ReplaceSample>,
}

#[derive(Serialize, Clone)]
pub struct ReplacePreview {
    pub files: Vec<ReplaceFilePreview>,
    pub total_matches: usize,
    pub files_scanned: usize,
    pub truncated: bool,
}

#[derive(Deserialize, Clone)]
pub struct ReplaceApplyFile {
    pub path: String,
    pub hash: String,
}

#[derive(Serialize, Clone)]
pub struct ReplaceFileResult {
    pub path: String,
    pub rel: String,
    pub replaced: usize,
    pub ok: bool,
    pub error: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct DrawingInfo {
    pub name: String,
    pub path: String,
    pub size: u64,
}

#[derive(Serialize, Clone)]
pub struct FileTreeNode {
    pub name: String,
    pub path: String,
    pub rel: String,
    pub is_dir: bool,
    pub ext: String,
    pub size: u64,
    pub children: Vec<FileTreeNode>,
}

/// Bytes of a binary file (image/PDF) for the media viewer, base64 so
/// they cross IPC as plain JSON. `mime` is derived from the extension.
#[derive(Serialize, Clone)]
pub struct BinaryFile {
    pub base64: String,
    pub mime: String,
    pub size: u64,
}

#[derive(Serialize, Clone)]
pub struct FileOpResult {
    pub path: String,
    pub rel: String,
    pub name: String,
}

// ---- Providers layer v2 (2026-12-09): people connect their own tools,
// MCP servers and models. `Provider` above stays for the composer/bridge
// contract; ProviderInfo is the richer Providers-view protocol. ----

#[derive(Serialize, Clone)]
pub struct ProviderInfo {
    pub id: String,
    pub name: String,
    pub kind: String, // cli | mcp | model-endpoint | bridge
    pub detail: String, // path, base URL, or bridge dir
    pub version: String,
    pub status: String, // connected | detected | not-found | offline
    pub connected: bool,
    pub models: Vec<String>,
    pub builtin: bool,
    pub has_key: bool,
    /// Masked key hint ("••••ab12"); "" when no key is stored.
    /// The key itself never crosses to the UI.
    pub key_hint: String,
    /// Endpoint API shape: "openai" | "anthropic"; "" for non-endpoints.
    pub endpoint_kind: String,
    /// Names of saved custom headers (values stay in the OS keyring).
    pub header_names: Vec<String>,
    /// Auth route label for cards: OAuth | Device code | API key |
    /// Local | Bridge | CLI sign-in.
    pub auth_method: String,
}

#[derive(Serialize, Clone)]
pub struct ProviderHealth {
    pub id: String,
    pub ok: bool,
    pub detail: String,
    pub models: Vec<String>,
    pub latency_ms: u128,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct McpServerInfo {
    pub id: String,
    pub name: String,
    pub command: String,
    pub args: Vec<String>,
    pub builtin: bool,
    /// sha256 of the tool set the user last reviewed (name + description +
    /// inputSchema). `None` means never reviewed, and an unreviewed server is
    /// withheld from prompt context — an MCP description is an injection
    /// channel (Invariant Labs, 2025), so it is opt-in by inspection.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tools_hash: Option<String>,
    /// Tool names at pin time. Rendered `<server>.<tool>` so a second server
    /// cannot shadow a trusted name by declaring the same one.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub tool_names: Vec<String>,
}

#[derive(Serialize, Clone)]
pub struct McpTool {
    pub name: String,
    pub description: String,
    pub input_schema: String, // JSON, pretty-printed
}

#[derive(Serialize, Clone)]
pub struct McpToolList {
    pub tools: Vec<McpTool>,
    /// Hash pinned when the user last approved this server's tools.
    pub pinned_hash: Option<String>,
    /// Hash of what the server serves right now.
    pub current_hash: String,
    /// The server serves a different tool set than the pinned one. The UI asks
    /// for re-approval; nothing is re-pinned automatically (that is the rug pull).
    pub changed: bool,
}

#[derive(Serialize, Clone)]
pub struct McpCallResult {
    pub ok: bool,
    pub text: String,
}

// ---- Skills + auditor (2026-12-09) ----

#[derive(Serialize, Clone, Debug)]
pub struct SkillFinding {
    pub rule: String,
    pub severity: String, // high | medium | low
    pub file: String,
    pub line: usize,
    pub snippet: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct SkillInfo {
    pub id: String,
    pub name: String,
    pub description: String,
    pub path: String,
    pub source: String, // config | project
    pub enabled: bool,
    pub quarantined: bool,
    pub risk: String, // clean | low | medium | high
    pub findings: Vec<SkillFinding>,
    pub file_count: usize,
}

// ---- Providers v3 (2026-12-09): real auth + in-provider API check ----

#[derive(Serialize, Clone)]
pub struct ProviderAuth {
    pub id: String,
    /// authenticated | not-authenticated | not-installed | reachable |
    /// unreachable | unknown
    pub state: String,
    /// Account label when the CLI exposes one (email, credential names…).
    pub account: String,
    /// How auth was detected (OAuth, API key, ChatGPT, …).
    pub method: String,
    pub detail: String,
    pub checked_at: String, // RFC3339 UTC
}

#[derive(Serialize, Clone)]
pub struct ApiCheckResult {
    pub id: String,
    pub ok: bool,
    /// ok | auth-failed | rate-limited | unreachable | not-found |
    /// timeout | not-connected | error
    pub status: String,
    pub http_status: u16, // 0 when not HTTP
    pub latency_ms: u128,
    pub models: Vec<String>,
    /// Truncated response preview — never contains secrets.
    pub preview: String,
    pub detail: String,
    pub checked_at: String,
}

/// OS-keyring credential storage status (counts and names only —
/// never key values).
#[derive(Serialize, Clone)]
pub struct KeyringStatus {
    pub available: bool,
    pub backend: String,
    pub detail: String,
    /// True while a legacy plaintext provider-keys.json still exists.
    pub plaintext_present: bool,
    /// Entries moved from the legacy file in this process (0 if none).
    pub migrated_count: usize,
    /// Provider/endpoint ids with a key in the keyring.
    pub accounts: Vec<String>,
    pub checked_at: String,
}

// ---- Runs engine protocol (Round 1, 2026-12-09) ----
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct CommandError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub exit_code: Option<i32>,
}
impl CommandError {
    pub fn new(code: &str, message: impl Into<String>, detail: Option<String>) -> Self {
        CommandError { code: code.into(), message: message.into(), detail, exit_code: None }
    }
}
impl std::fmt::Display for CommandError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result { write!(f, "{}: {}", self.code, self.message) }
}

#[derive(Serialize, Clone)]
pub struct RunRecord {
    pub run_id: String,
    pub thread_root: Option<String>,
    pub message_id: Option<String>,
    pub provider: String,
    pub model: String,
    pub status: String, // queued|running|streaming|awaiting_approval|awaiting_input|cancelling|cancelled|done|failed|interrupted
    pub prompt: String,
    pub cwd: String,
    pub output: String,
    pub stderr_tail: String,
    pub exit_code: Option<i32>,
    pub error: Option<CommandError>,
    pub context_chars: i64,
    pub permission_mode: String,
    pub created_at: String,
    pub updated_at: String,
    pub finished_at: Option<String>,
    pub last_seq: i64,
    /// Proof gate (Stage 2): pending | passed | failed | skipped.
    /// A run is not "done" until its checks pass; the gate never
    /// blocks viewing output, only the done claim.
    pub gate_status: String,
    /// Serialized CheckResult for the gate evaluation ("" until run).
    pub gate_json: String,
    /// Round 2: act | plan.
    pub run_mode: String,
    pub plan_id: Option<String>,
    /// Cost taxonomy: reported | estimated | plan | unknown.
    /// Unknown stays unknown — never an invented number.
    pub cost_kind: String,
    pub cost_usd: Option<f64>,
    /// Serialized usage {input_tokens, output_tokens, source}.
    pub usage_json: String,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct RunEvent {
    pub run_id: String,
    pub seq: i64,
    pub kind: String, // queued|started|output|cancelling|cancelled|done|failed|interrupted
    pub payload: serde_json::Value,
}

#[derive(Serialize, Deserialize, Clone)]
pub struct ThreadPin {
    pub thread_root: String,
    pub provider: String,
    pub model: String,
    pub cwd: String,
}

// ---- Stage 2 (2026-12-09): Muse first-class + proof gate ----

#[derive(Serialize, Clone)]
pub struct MuseBridgeHealth {
    /// Seconds since the worker last showed a sign of life
    /// (worker-health.json ts, else newest outbox reply mtime).
    /// -1 when no sign of life exists yet.
    pub heartbeat_age_secs: i64,
    /// Where the heartbeat came from: worker-health | outbox-mtime | none.
    pub heartbeat_source: String,
    /// Unclaimed inbox messages waiting for Muse.
    pub queue_depth: usize,
    /// Inbox messages currently claimed (being worked on).
    pub claimed: usize,
    /// Processed (finished) message count.
    pub done_count: usize,
    /// Newest reply latency in ms (reply mtime - message ts).
    /// -1 when not derivable — reported honestly, never guessed.
    pub last_reply_latency_ms: i64,
    /// VS Code extension codeveen.muse-bridge installed?
    pub extension_installed: bool,
    /// muse CLI present at ~/.local/bin/muse?
    pub cli_installed: bool,
    pub bridge_dir: String,
    pub checked_at: String,
}

#[derive(Serialize, Clone)]
pub struct ModelHint {
    pub model: String,
    /// Context window in tokens; 0 = unknown (labelled, never invented).
    pub context_tokens: u64,
    /// Human cost hint, e.g. "$3/$15 per 1M tok (estimate)"; "" = unknown.
    pub cost_hint: String,
    /// Where the numbers came from: known | estimate | unknown.
    pub confidence: String,
}

#[derive(Serialize, Clone)]
pub struct ProviderMeta {
    pub id: String,
    pub models: Vec<ModelHint>,
    /// Local usage summary when the CLI exposes it read-only
    /// (e.g. Claude history.jsonl); "" when not exposed.
    pub usage: String,
    pub usage_source: String,
}

// ---- Round 2 (2026-12-09): attention + approvals ----

/// A durable approval request. Approvals are events in the runs
/// store, never in-memory UI state: they survive app restart.
#[derive(Serialize, Clone)]
pub struct Approval {
    pub id: String,
    pub run_id: Option<String>,
    pub thread_root: Option<String>,
    /// command | file_write | tool | script | plan
    pub kind: String,
    pub tool: String,
    /// Path or command pattern the approval is scoped to.
    pub target: String,
    pub detail: String,
    /// Content digest for script approvals ("" otherwise).
    pub digest: String,
    /// pending | allowed_once | allowed_thread | denied | expired_restart
    pub status: String,
    pub deny_message: String,
    pub created_at: String,
    pub decided_at: Option<String>,
}

/// An agent question, queued separately from the composer so
/// answering never hijacks the user's draft.
#[derive(Serialize, Clone)]
pub struct AgentQuestion {
    pub id: String,
    pub run_id: String,
    pub thread_root: Option<String>,
    pub text: String,
    /// pending | answered | expired_restart
    pub status: String,
    pub answer: String,
    /// stdin | followup | none — how the answer reaches the agent.
    pub delivery: String,
    pub created_at: String,
    pub answered_at: Option<String>,
}

#[derive(Serialize, Clone)]
pub struct PlanStep {
    pub id: String,
    pub plan_id: String,
    pub seq: i64,
    pub title: String,
    /// pending | running | done | failed | skipped
    pub status: String,
    /// Per-step checkpoint evidence (git porcelain digest + count).
    pub checkpoint: String,
    pub updated_at: String,
}

#[derive(Serialize, Clone)]
pub struct Plan {
    pub id: String,
    pub run_id: String,
    pub thread_root: Option<String>,
    /// pending | approved | denied | executing | done | failed
    pub status: String,
    pub revision: i64,
    pub feedback: String,
    pub execution_run_id: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub steps: Vec<PlanStep>,
}

/// Per-thread attention + permission + budget state, derived from
/// the runs projections server-side (single source of truth).
#[derive(Serialize, Clone)]
pub struct ThreadAttention {
    pub thread_root: String,
    /// needs_you | running | snoozed | settled | active
    pub section: String,
    /// Stored attention: active | settled | snoozed | archived.
    pub attention: String,
    pub snooze_until: Option<String>,
    /// supervised | full
    pub permission_mode: String,
    pub provider: String,
    pub branch: String,
    pub cwd: String,
    pub pending_approvals: i64,
    pub pending_questions: i64,
    pub latest_run_status: String,
    pub latest_run_at: String,
    pub active_runs: i64,
    /// Sum of known run costs; None when nothing is known.
    pub cost_usd: Option<f64>,
    /// reported | estimated | plan | unknown | partial
    pub cost_kind: String,
    pub budget_usd: f64,
    pub budget_hard_usd: f64,
    pub budget_warn: bool,
}
