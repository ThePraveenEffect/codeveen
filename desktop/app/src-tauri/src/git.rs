// Git panel engine — shells out to the system `git` CLI (never a
// shell string; argv arrays only, paths always after `--`).
//
// Safety model (9 Dec git panel spec):
// - Every command takes a repo root that must canonicalize under a
//   persisted root (paths::resolve_in_workspace) AND be present in
//   the persisted registry (config/git-repos.json) for anything that
//   reads repo content or mutates. The webview can never hand us an
//   arbitrary cwd.
// - Every pathspec is repo-relative, validated component-by-component
//   (no `..`, no absolute paths), and containment-checked after
//   canonicalizing its parent. Destructive commands are built from
//   explicit file lists — never wildcards.
// - No remotes are ever added, no push/pull exists in v1. Push lives
//   in Praveen's terminal.
// - Reads use GIT_OPTIONAL_LOCKS=0 + 10s timeout; writes 60s.
// - Every mutation is appended to the action log
//   (config/git-actions.json) with repo, files and result.
//
// Legacy git_status/git_branch keep their old shapes for the status
// bar and autotest, but now resolve through canonical containment
// against persisted/discovery roots instead of the old $HOME prefix.
use crate::models::{GitStatus, SubRepo};
use crate::paths;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::time::Duration;

// ---------------------------------------------------------------------------
// Errors — stable codes the UI maps to copy; git stderr rides in detail.
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
pub struct GitError {
    pub code: String,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl GitError {
    fn new(code: &str, message: impl Into<String>) -> Self {
        GitError { code: code.into(), message: message.into(), detail: None }
    }
    fn with_detail(code: &str, message: impl Into<String>, detail: impl Into<String>) -> Self {
        let d = detail.into();
        GitError {
            code: code.into(),
            message: message.into(),
            detail: if d.trim().is_empty() { None } else { Some(d) },
        }
    }
}

type GitResult<T> = Result<T, GitError>;

// ---------------------------------------------------------------------------
// git process discipline (one place, no exceptions)
// ---------------------------------------------------------------------------

fn git_bin() -> PathBuf {
    let p = PathBuf::from("/usr/bin/git");
    if p.is_file() { p } else { PathBuf::from("git") }
}

struct GitOutput {
    ok: bool,
    stdout: Vec<u8>,
    stderr: String,
}

fn run_git(
    repo: &Path,
    args: &[&str],
    stdin_data: Option<&str>,
    write: bool,
) -> GitResult<GitOutput> {
    let timeout = if write { Duration::from_secs(60) } else { Duration::from_secs(10) };
    let mut env: Vec<(String, String)> = vec![
        ("GIT_TERMINAL_PROMPT".into(), "0".into()),
        ("LC_ALL".into(), "C".into()),
        ("GIT_CONFIG_NOSYSTEM".into(), "0".into()),
    ];
    if !write { env.push(("GIT_OPTIONAL_LOCKS".into(), "0".into())); }
    // procutil drains both pipes concurrently (P0-1): git show of a >64KB
    // blob can no longer deadlock into git_timeout.
    // Scrub inherited GIT_* (GIT_DIR/GIT_WORK_TREE could redirect git).
    for (k, _) in std::env::vars() {
        if k.starts_with("GIT_") && k != "GIT_TERMINAL_PROMPT" {
            env.push((format!("!{k}"), String::new()));
        }
    }
    let arg_strings: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    let cap = crate::procutil::run_capture_capped(
        &git_bin(), &arg_strings, repo, timeout, None,
        stdin_data.map(|s| s.as_bytes()), &env, 64 * 1024 * 1024,
    ).map_err(|e| GitError::with_detail("git_not_found", "could not start git", e))?;
    if cap.timed_out {
        return Err(GitError::new("git_timeout", format!("git timed out after {}s", timeout.as_secs())));
    }
    Ok(GitOutput { ok: cap.ok, stdout: cap.stdout, stderr: String::from_utf8_lossy(&cap.stderr).to_string() })
}

fn run_git_ok(repo: &Path, args: &[&str], stdin_data: Option<&str>, write: bool) -> GitResult<Vec<u8>> {
    let out = run_git(repo, args, stdin_data, write)?;
    if out.ok {
        Ok(out.stdout)
    } else if out.stderr.contains("index.lock") {
        Err(GitError::with_detail(
            "git_locked",
            "Another git process is running — retry in a moment",
            out.stderr,
        ))
    } else {
        Err(GitError::with_detail(
            "git_failed",
            format!("git {} failed", args.first().copied().unwrap_or("")),
            out.stderr,
        ))
    }
}

fn stdout_text(bytes: &[u8]) -> String {
    String::from_utf8_lossy(bytes).to_string()
}

/// Read-only git with a git-lfs fallback: when the repo configures
/// the LFS filter but git-lfs is not installed, plain `git status`
/// dies with "git-lfs: not found". Retry once with the filter
/// process disabled so the panel still answers (LFS-tracked files
/// then show as modified — the caller surfaces that as a warning).
/// Returns (output, used_lfs_fallback).
fn run_git_read(repo: &Path, args: &[&str]) -> GitResult<(GitOutput, bool)> {
    let out = run_git(repo, args, None, false)?;
    if out.ok || !out.stderr.contains("git-lfs") {
        return Ok((out, false));
    }
    let mut retry: Vec<&str> = vec!["-c", "filter.lfs.process=", "-c", "filter.lfs.required=false"];
    retry.extend(args.iter().copied());
    let out2 = run_git(repo, &retry, None, false)?;
    Ok((out2, true))
}

const LFS_WARNING: &str =
    "git-lfs is not installed on this machine — status ran with the LFS filter disabled, so LFS-tracked files may show as modified. Install git-lfs for exact status.";

// ---------------------------------------------------------------------------
// Registry (persisted in config/git-repos.json)
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct RepoEntry {
    pub root: String,
    pub name: String,
    pub group: String,
    pub is_canonical: bool,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct RegistryFile {
    #[serde(default)]
    repos: Vec<RepoEntry>,
}

#[derive(Serialize, Clone, Debug)]
pub struct RepoGroup {
    pub name: String,
    pub canonical_root: Option<String>,
    pub repo_roots: Vec<String>,
}

#[derive(Serialize, Clone, Debug)]
pub struct RegistryView {
    pub repos: Vec<RepoEntry>,
    pub groups: Vec<RepoGroup>,
}

fn registry_path() -> PathBuf {
    paths::config_dir().join("git-repos.json")
}

fn load_registry() -> RegistryFile {
    fs::read_to_string(registry_path())
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save_registry(reg: &RegistryFile) -> GitResult<()> {
    let body = serde_json::to_string_pretty(reg)
        .map_err(|e| GitError::with_detail("git_failed", "could not serialize registry", e.to_string()))?;
    paths::atomic_write(&registry_path(), body.as_bytes())
        .map_err(|e| GitError::with_detail("git_failed", "could not write registry", e))
}

fn registry_view(reg: &RegistryFile) -> RegistryView {
    let mut groups: Vec<RepoGroup> = Vec::new();
    for r in &reg.repos {
        if let Some(g) = groups.iter_mut().find(|g| g.name == r.group) {
            g.repo_roots.push(r.root.clone());
            if r.is_canonical {
                g.canonical_root = Some(r.root.clone());
            }
        } else {
            groups.push(RepoGroup {
                name: r.group.clone(),
                canonical_root: if r.is_canonical { Some(r.root.clone()) } else { None },
                repo_roots: vec![r.root.clone()],
            });
        }
    }
    RegistryView { repos: reg.repos.clone(), groups }
}

/// Group suggestion from a repo folder name: shared prefix token.
/// owlclip_prod/local/blogonly/fixes → "OwlClip"; .sandbox-repo and
/// .sandbox-repo-clone → "Sandbox"; anything else → its own token.
fn suggested_group(name: &str) -> String {
    let clean = name.trim_start_matches('.').to_lowercase();
    let token = clean
        .split(|c| c == '_' || c == '-')
        .next()
        .unwrap_or(&clean)
        .to_string();
    match token.as_str() {
        "owlclip" => "OwlClip".into(),
        "sandbox" => "Sandbox".into(),
        _ => {
            let mut chars = token.chars();
            match chars.next() {
                Some(f) => f.to_uppercase().collect::<String>() + chars.as_str(),
                None => name.to_string(),
            }
        }
    }
}

fn repo_name_of(root: &Path) -> String {
    root.file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| root.to_string_lossy().to_string())
}

/// True when `root` is a git worktree root (`.git` dir or pointer file).
fn is_repo_root(root: &Path) -> bool {
    let dot = root.join(".git");
    dot.is_dir() || dot.is_file()
}

/// Validate a repo root for registry membership: canonicalize, must
/// be a repo, must sit under canonical $HOME (manual add = the user
/// explicitly persisting this root; containment is on canonical
/// paths, never string prefixes). Returns canonical root.
fn validate_repo_root(raw: &str) -> GitResult<PathBuf> {
    let canon = fs::canonicalize(raw)
        .map_err(|_| GitError::new("not_a_repo", format!("folder does not exist: {raw}")))?;
    if !canon.is_dir() || !is_repo_root(&canon) {
        return Err(GitError::new("not_a_repo", format!("not a git repository: {}", canon.display())));
    }
    // Containment on canonical paths: under canonical $HOME, or
    // under a persisted/discovery root (the HDD mount makes ~/Work
    // canonicalize to /run/media/... — a plain $HOME prefix would
    // reject every real project).
    let home_canon = fs::canonicalize(paths::home()).unwrap_or_else(|_| paths::home());
    if !canon.starts_with(&home_canon) && paths::resolve_in_discovery(&canon).is_err() {
        return Err(GitError::new(
            "repo_outside_workspace",
            "repo is outside your home and workspace roots — refusing to register it",
        ));
    }
    if paths::has_forbidden_segment(&canon) {
        return Err(GitError::new("repo_outside_workspace", "refusing a repo inside .git/node_modules/target/dist"));
    }
    Ok(canon)
}

/// Resolve a webview-supplied repo root to a *registered* canonical
/// repo root. This is the gate every content/mutation command uses.
fn registered_repo(raw: &str) -> GitResult<(PathBuf, RepoEntry)> {
    let canon = fs::canonicalize(raw)
        .map_err(|_| GitError::new("not_a_repo", format!("repo does not exist: {raw}")))?;
    // Canonical containment against persisted roots (registry roots
    // are persisted roots, so registered repos pass here).
    let _ = paths::resolve_in_workspace(&canon)
        .map_err(|e| GitError::new("repo_outside_workspace", e))?;
    let reg = load_registry();
    let canon_str = canon.to_string_lossy().to_string();
    reg.repos
        .iter()
        .find(|r| r.root == canon_str)
        .cloned()
        .map(|entry| (canon, entry))
        .ok_or_else(|| GitError::new("not_registered", "repo is not in the git registry — add it first"))
}

/// Validate one repo-relative pathspec. Rejects absolute paths, `..`,
/// and anything whose canonical parent escapes the repo. The file
/// itself may be deleted (canonicalize the nearest existing ancestor).
fn validate_pathspec(repo: &Path, rel: &str) -> GitResult<String> {
    let trimmed = rel.trim();
    if trimmed.is_empty() {
        return Err(GitError::new("path_outside_workspace", "empty pathspec"));
    }
    let p = Path::new(trimmed);
    if p.is_absolute() {
        return Err(GitError::new("path_outside_workspace", format!("absolute pathspec refused: {rel}")));
    }
    for comp in p.components() {
        match comp {
            Component::Normal(_) => {}
            Component::CurDir => {}
            _ => {
                return Err(GitError::new(
                    "path_outside_workspace",
                    format!("pathspec escapes the repo: {rel}"),
                ))
            }
        }
    }
    // Containment: canonicalize nearest existing ancestor, must stay
    // under the canonical repo root (symlink escape check for writes).
    let joined = repo.join(p);
    let mut ancestor = joined.as_path();
    let canon_ancestor = loop {
        match fs::canonicalize(ancestor) {
            Ok(c) => break c,
            Err(_) => {
                ancestor = ancestor.parent().ok_or_else(|| {
                    GitError::new("path_outside_workspace", format!("cannot resolve pathspec: {rel}"))
                })?;
            }
        }
    };
    if !canon_ancestor.starts_with(repo) {
        return Err(GitError::new(
            "path_outside_workspace",
            format!("pathspec resolves outside the repo: {rel}"),
        ));
    }
    Ok(trimmed.replace('\\', "/"))
}

fn validate_pathspecs(repo: &Path, rels: &[String]) -> GitResult<Vec<String>> {
    if rels.is_empty() {
        return Err(GitError::new("no_files", "no files given — explicit file lists only"));
    }
    rels.iter().map(|r| validate_pathspec(repo, r)).collect()
}

// ---------------------------------------------------------------------------
// Action log
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct GitActionEntry {
    pub ts: String,
    pub repo_root: String,
    pub repo_name: String,
    pub action: String,
    pub detail: String,
    pub ok: bool,
}

fn actions_path() -> PathBuf {
    paths::config_dir().join("git-actions.json")
}

fn log_action(entry: &RepoEntry, action: &str, detail: String, ok: bool) {
    let (_, rfc) = crate::timeutil::now_stamp();
    let mut entries: Vec<GitActionEntry> = fs::read_to_string(actions_path())
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    entries.push(GitActionEntry {
        ts: rfc,
        repo_root: entry.root.clone(),
        repo_name: entry.name.clone(),
        action: action.into(),
        detail,
        ok,
    });
    if entries.len() > 500 {
        let drop_n = entries.len() - 500;
        entries.drain(0..drop_n);
    }
    if let Ok(body) = serde_json::to_string_pretty(&entries) {
        let _ = paths::atomic_write(&actions_path(), body.as_bytes());
    }
}

// ---------------------------------------------------------------------------
// Registry commands
// ---------------------------------------------------------------------------

pub fn git_registry_get_impl() -> RegistryView {
    registry_view(&load_registry())
}

#[derive(Serialize, Clone, Debug)]
pub struct DiscoveredRepo {
    pub root: String,
    pub name: String,
    pub suggested_group: String,
    pub registered: bool,
}

fn discover_in(dir: &Path, depth: usize, out: &mut Vec<PathBuf>) {
    if depth == 0 {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    let mut items: Vec<_> = entries.flatten().collect();
    items.sort_by_key(|e| e.file_name());
    for e in items {
        let p = e.path();
        if !p.is_dir() {
            continue;
        }
        let name = e.file_name().to_string_lossy().to_string();
        if matches!(name.as_str(), "node_modules" | "target" | ".next" | ".venv" | "dist" | ".git") {
            continue;
        }
        if is_repo_root(&p) {
            out.push(p);
            continue; // don't descend into a repo looking for more
        }
        discover_in(&p, depth - 1, out);
    }
}

/// Auto-discovery: scan persisted roots (depth 3 — finds
/// Work/codeveen/desktop/.sandbox-repo) and workspace parents
/// (depth 2 — finds Work/owlclip_* siblings). Discovery only
/// *proposes*; nothing is trusted until git_repo_add persists it.
pub fn git_discover_repos_impl() -> Vec<DiscoveredRepo> {
    let reg = load_registry();
    let registered: HashSet<String> = reg.repos.iter().map(|r| r.root.clone()).collect();
    let mut found: Vec<PathBuf> = Vec::new();
    for root in paths::persisted_roots() {
        if is_repo_root(&root) {
            found.push(root.clone());
        }
        discover_in(&root, 3, &mut found);
    }
    // Workspace parents one level: children that are repos, plus
    // their immediate children (Work/owlclip_prod, Work/camic, …).
    let st_parents: Vec<PathBuf> = paths::discovery_roots();
    for root in st_parents {
        discover_in(&root, 2, &mut found);
    }
    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<DiscoveredRepo> = Vec::new();
    for p in found {
        let Ok(canon) = fs::canonicalize(&p) else { continue };
        let canon_str = canon.to_string_lossy().to_string();
        if !seen.insert(canon_str.clone()) {
            continue;
        }
        let name = repo_name_of(&canon);
        out.push(DiscoveredRepo {
            suggested_group: suggested_group(&name),
            registered: registered.contains(&canon_str),
            root: canon_str,
            name,
        });
    }
    out.sort_by(|a, b| a.root.cmp(&b.root));
    out
}

pub fn git_repo_add_impl(root: String, group: Option<String>) -> GitResult<RegistryView> {
    let canon = validate_repo_root(&root)?;
    let canon_str = canon.to_string_lossy().to_string();
    let mut reg = load_registry();
    if reg.repos.iter().any(|r| r.root == canon_str) {
        return Ok(registry_view(&reg));
    }
    let name = repo_name_of(&canon);
    let group = group
        .map(|g| g.trim().to_string())
        .filter(|g| !g.is_empty())
        .unwrap_or_else(|| suggested_group(&name));
    // Canonical default: a *_prod copy wins its group; otherwise the
    // first repo in a group is canonical until the user picks another.
    let group_has_canonical = reg.repos.iter().any(|r| r.group == group && r.is_canonical);
    let is_prod = name.ends_with("_prod");
    let mut is_canonical = !group_has_canonical;
    if is_prod && group_has_canonical {
        for r in reg.repos.iter_mut() {
            if r.group == group {
                r.is_canonical = false;
            }
        }
        is_canonical = true;
    }
    reg.repos.push(RepoEntry { root: canon_str, name, group, is_canonical });
    save_registry(&reg)?;
    Ok(registry_view(&reg))
}

pub fn git_repo_remove_impl(root: String) -> GitResult<RegistryView> {
    let canon = fs::canonicalize(&root)
        .map(|c| c.to_string_lossy().to_string())
        .unwrap_or(root);
    let mut reg = load_registry();
    reg.repos.retain(|r| r.root != canon);
    save_registry(&reg)?;
    Ok(registry_view(&reg))
}

pub fn git_repo_set_canonical_impl(root: String) -> GitResult<RegistryView> {
    let (canon, entry) = registered_repo(&root)?;
    let canon_str = canon.to_string_lossy().to_string();
    let mut reg = load_registry();
    for r in reg.repos.iter_mut() {
        if r.group == entry.group {
            r.is_canonical = r.root == canon_str;
        }
    }
    save_registry(&reg)?;
    Ok(registry_view(&reg))
}

pub fn git_repo_set_group_impl(root: String, group: String) -> GitResult<RegistryView> {
    let (canon, _) = registered_repo(&root)?;
    let canon_str = canon.to_string_lossy().to_string();
    let group = group.trim().to_string();
    if group.is_empty() {
        return Err(GitError::new("git_failed", "group name is empty"));
    }
    let mut reg = load_registry();
    let group_has_canonical = reg.repos.iter().any(|r| r.group == group && r.is_canonical);
    for r in reg.repos.iter_mut() {
        if r.root == canon_str {
            r.group = group.clone();
            if group_has_canonical {
                r.is_canonical = false;
            }
        }
    }
    save_registry(&reg)?;
    Ok(registry_view(&reg))
}

pub fn git_action_log_impl(limit: Option<usize>) -> Vec<GitActionEntry> {
    let mut entries: Vec<GitActionEntry> = fs::read_to_string(actions_path())
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default();
    entries.reverse();
    entries.truncate(limit.unwrap_or(50));
    entries
}

// ---------------------------------------------------------------------------
// Status — porcelain v2 -z --branch
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
pub struct FileStatus {
    pub path: String,
    pub orig_path: Option<String>,
    pub kind: String, // modified|added|deleted|renamed|copied|typechange|untracked|conflicted
    pub index_code: String,
    pub worktree_code: String,
    pub additions: i64,
    pub deletions: i64,
    pub binary: bool,
}

/// Repo state in the shape the graph canvas consumes (state-encoding
/// spec: state + reason, never decoration). state ∈
/// built | in_progress | broken | stale.
#[derive(Serialize, Clone, Debug)]
pub struct RepoGraphState {
    pub state: String,
    pub reason: String,
    pub dirty_count: usize,
    pub conflict_count: usize,
    pub unique_count: usize,
}

#[derive(Serialize, Clone, Debug)]
pub struct RepoStatus {
    pub root: String,
    pub name: String,
    pub group: String,
    pub is_canonical: bool,
    pub branch: Option<String>,
    pub head_oid: Option<String>,
    pub head_short: Option<String>,
    pub upstream: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub staged: Vec<FileStatus>,
    pub unstaged: Vec<FileStatus>,
    pub untracked: Vec<FileStatus>,
    pub conflicts: Vec<FileStatus>,
    /// Porcelain entry count — matches `git status --porcelain | wc -l`.
    pub dirty_count: usize,
    pub clean: bool,
    pub stash_count: usize,
    pub in_progress: Option<String>,
    pub warning: Option<String>,
    pub graph_state: RepoGraphState,
}

fn kind_of(code: u8) -> &'static str {
    match code {
        b'M' => "modified",
        b'A' => "added",
        b'D' => "deleted",
        b'R' => "renamed",
        b'C' => "copied",
        b'T' => "typechange",
        b'U' => "conflicted",
        _ => "modified",
    }
}

struct ParsedStatus {
    branch: Option<String>,
    head_oid: Option<String>,
    upstream: Option<String>,
    ahead: u32,
    behind: u32,
    entries: Vec<(u8, u8, String, Option<String>, bool)>, // (x, y, path, orig, unmerged)
    untracked: Vec<String>,
}

/// Parse `git status --porcelain=v2 -z --branch`. Records are
/// NUL-separated; rename/copy records carry origPath as the *next*
/// NUL record. Paths may contain spaces (splitn, never split).
fn parse_porcelain_v2(bytes: &[u8]) -> ParsedStatus {
    let mut out = ParsedStatus {
        branch: None,
        head_oid: None,
        upstream: None,
        ahead: 0,
        behind: 0,
        entries: Vec::new(),
        untracked: Vec::new(),
    };
    let records: Vec<&[u8]> = bytes.split(|b| *b == 0).filter(|r| !r.is_empty()).collect();
    let mut i = 0;
    while i < records.len() {
        let rec = String::from_utf8_lossy(records[i]).to_string();
        i += 1;
        if let Some(h) = rec.strip_prefix("# ") {
            if let Some(v) = h.strip_prefix("branch.oid ") {
                let v = v.trim();
                if v != "(initial)" {
                    out.head_oid = Some(v.to_string());
                }
            } else if let Some(v) = h.strip_prefix("branch.head ") {
                let v = v.trim();
                if !v.starts_with("(detached") {
                    out.branch = Some(v.to_string());
                }
            } else if let Some(v) = h.strip_prefix("branch.upstream ") {
                out.upstream = Some(v.trim().to_string());
            } else if let Some(v) = h.strip_prefix("branch.ab ") {
                for part in v.split_whitespace() {
                    if let Some(n) = part.strip_prefix('+') {
                        out.ahead = n.parse().unwrap_or(0);
                    } else if let Some(n) = part.strip_prefix('-') {
                        out.behind = n.parse().unwrap_or(0);
                    }
                }
            }
            continue;
        }
        if let Some(p) = rec.strip_prefix("? ") {
            out.untracked.push(p.to_string());
            continue;
        }
        if rec.starts_with("! ") {
            continue;
        }
        let tag = rec.as_bytes().first().copied().unwrap_or(b' ');
        if tag == b'1' {
            // 1 XY sub mH mI mW hH hI path
            let parts: Vec<&str> = rec.splitn(9, ' ').collect();
            if parts.len() == 9 {
                let xy = parts[1].as_bytes();
                if xy.len() == 2 {
                    out.entries.push((xy[0], xy[1], parts[8].to_string(), None, false));
                }
            }
        } else if tag == b'2' {
            // 2 XY sub mH mI mW hH hI Xscore path ; next record = origPath
            let parts: Vec<&str> = rec.splitn(10, ' ').collect();
            let orig = if i < records.len() {
                let o = String::from_utf8_lossy(records[i]).to_string();
                i += 1;
                Some(o)
            } else {
                None
            };
            if parts.len() == 10 {
                let xy = parts[1].as_bytes();
                if xy.len() == 2 {
                    out.entries.push((xy[0], xy[1], parts[9].to_string(), orig, false));
                }
            }
        } else if tag == b'u' {
            // u XY sub m1 m2 m3 mW h1 h2 h3 path
            let parts: Vec<&str> = rec.splitn(11, ' ').collect();
            if parts.len() == 11 {
                let xy = parts[1].as_bytes();
                if xy.len() == 2 {
                    out.entries.push((xy[0], xy[1], parts[10].to_string(), None, true));
                }
            }
        }
    }
    out
}

/// Parse `git diff --numstat -z`: records `adds<TAB>dels<TAB>path`,
/// renames carry origPath as the next NUL record. `-` = binary.
fn parse_numstat(bytes: &[u8]) -> HashMap<String, (i64, i64, bool)> {
    let mut map = HashMap::new();
    let records: Vec<&[u8]> = bytes.split(|b| *b == 0).filter(|r| !r.is_empty()).collect();
    let mut i = 0;
    while i < records.len() {
        let rec = String::from_utf8_lossy(records[i]).to_string();
        i += 1;
        let mut parts = rec.splitn(3, '\t');
        let (Some(a), Some(d), Some(path)) = (parts.next(), parts.next(), parts.next()) else {
            continue;
        };
        let binary = a == "-" || d == "-";
        let adds: i64 = a.parse().unwrap_or(0);
        let dels: i64 = d.parse().unwrap_or(0);
        if path.is_empty() {
            // Rename: path field empty, next two records are orig + new.
            if i + 1 < records.len() {
                let new_path = String::from_utf8_lossy(records[i + 1]).to_string();
                i += 2;
                map.insert(new_path, (adds, dels, binary));
            }
            continue;
        }
        map.insert(path.to_string(), (adds, dels, binary));
    }
    map
}

fn in_progress_of(repo: &Path) -> Option<String> {
    let git_dir = repo.join(".git");
    let git_dir = if git_dir.is_file() {
        fs::read_to_string(&git_dir)
            .ok()
            .and_then(|raw| raw.trim().strip_prefix("gitdir:").map(|t| t.trim().to_string()))
            .map(|t| {
                let p = PathBuf::from(&t);
                if p.is_absolute() { p } else { repo.join(p) }
            })
            .unwrap_or(git_dir)
    } else {
        git_dir
    };
    if git_dir.join("MERGE_HEAD").exists() {
        Some("merge".into())
    } else if git_dir.join("rebase-merge").exists() || git_dir.join("rebase-apply").exists() {
        Some("rebase".into())
    } else if git_dir.join("CHERRY_PICK_HEAD").exists() {
        Some("cherry-pick".into())
    } else if git_dir.join("REVERT_HEAD").exists() {
        Some("revert".into())
    } else {
        None
    }
}

fn count_lines_capped(path: &Path) -> i64 {
    match fs::read(path) {
        Ok(bytes) => {
            if bytes.iter().take(8192).any(|b| *b == 0) {
                0
            } else {
                bytes.iter().filter(|b| **b == b'\n').count() as i64
                    + if !bytes.is_empty() && *bytes.last().unwrap() != b'\n' { 1 } else { 0 }
            }
        }
        Err(_) => 0,
    }
}

/// Reachable-commit set of HEAD in a repo (capped; histories here are
/// small). Used for unique-commit set difference — works across
/// separate object stores where `rev-list --not <oid>` cannot.
fn reachable_set(repo: &Path) -> GitResult<Vec<String>> {
    let out = run_git(repo, &["rev-list", "--max-count=50000", "HEAD"], None, false)?;
    if !out.ok {
        return Ok(Vec::new()); // unborn branch: no commits yet
    }
    Ok(stdout_text(&out.stdout).lines().map(|l| l.trim().to_string()).filter(|l| !l.is_empty()).collect())
}

fn unique_oids(repo: &Path, canonical: &Path) -> GitResult<Vec<String>> {
    if repo == canonical {
        return Ok(Vec::new());
    }
    let canonical_set: HashSet<String> = reachable_set(canonical)?.into_iter().collect();
    let member = reachable_set(repo)?;
    Ok(member.into_iter().filter(|oid| !canonical_set.contains(oid)).collect())
}

fn canonical_of(entry: &RepoEntry) -> Option<RepoEntry> {
    let reg = load_registry();
    reg.repos.iter().find(|r| r.group == entry.group && r.is_canonical).cloned()
}

fn build_status(repo: &Path, entry: &RepoEntry) -> GitResult<RepoStatus> {
    let (status_out, lfs_fallback) = run_git_read(
        repo,
        &["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=normal"],
    )?;
    if !status_out.ok {
        return Err(GitError::with_detail("git_failed", "git status failed", status_out.stderr));
    }
    let parsed = parse_porcelain_v2(&status_out.stdout);
    let staged_nums = run_git_read(repo, &["diff", "--cached", "--numstat", "-z"])
        .map(|(o, _)| parse_numstat(&o.stdout))
        .unwrap_or_default();
    let unstaged_nums = run_git_read(repo, &["diff", "--numstat", "-z"])
        .map(|(o, _)| parse_numstat(&o.stdout))
        .unwrap_or_default();

    let mut staged = Vec::new();
    let mut unstaged = Vec::new();
    let mut conflicts = Vec::new();
    for (x, y, path, orig, unmerged) in &parsed.entries {
        let mk = |kind_code: u8, nums: &HashMap<String, (i64, i64, bool)>| {
            let (a, d, b) = nums.get(path).copied().unwrap_or((0, 0, false));
            FileStatus {
                path: path.clone(),
                orig_path: orig.clone(),
                kind: kind_of(kind_code).into(),
                index_code: (*x as char).to_string(),
                worktree_code: (*y as char).to_string(),
                additions: a,
                deletions: d,
                binary: b,
            }
        };
        if *unmerged || *x == b'U' || *y == b'U' {
            conflicts.push(mk(b'U', &unstaged_nums));
            continue;
        }
        if matches!(x, b'M' | b'A' | b'D' | b'R' | b'C' | b'T') {
            staged.push(mk(*x, &staged_nums));
        }
        if matches!(y, b'M' | b'D' | b'T') {
            unstaged.push(mk(*y, &unstaged_nums));
        }
    }
    let untracked: Vec<FileStatus> = parsed
        .untracked
        .iter()
        .map(|p| FileStatus {
            path: p.clone(),
            orig_path: None,
            kind: "untracked".into(),
            index_code: "?".into(),
            worktree_code: "?".into(),
            additions: count_lines_capped(&repo.join(p)),
            deletions: 0,
            binary: false,
        })
        .collect();

    let dirty_count = parsed.entries.len() + parsed.untracked.len();
    let clean = dirty_count == 0;
    let stash_count = run_git(repo, &["stash", "list"], None, false)
        .map(|o| stdout_text(&o.stdout).lines().filter(|l| !l.trim().is_empty()).count())
        .unwrap_or(0);
    let in_progress = in_progress_of(repo);

    // Unique-commit count vs the group canonical (read-only).
    let mut unique_count = 0usize;
    let mut canonical_name = String::new();
    if !entry.is_canonical {
        if let Some(canon) = canonical_of(entry) {
            canonical_name = canon.name.clone();
            if let Ok(canon_path) = fs::canonicalize(&canon.root) {
                unique_count = unique_oids(repo, &canon_path).map(|v| v.len()).unwrap_or(0);
            }
        }
    }

    let branch_label = parsed
        .branch
        .clone()
        .unwrap_or_else(|| parsed.head_oid.as_ref().map(|o| format!("detached {}", &o[..7.min(o.len())])).unwrap_or_else(|| "unborn".into()));
    let graph_state = if !conflicts.is_empty() {
        RepoGraphState {
            state: "broken".into(),
            reason: format!("{} merge conflict{}", conflicts.len(), if conflicts.len() == 1 { "" } else { "s" }),
            dirty_count,
            conflict_count: conflicts.len(),
            unique_count,
        }
    } else if dirty_count > 0 {
        RepoGraphState {
            state: "in_progress".into(),
            reason: format!(
                "dirty: {} files ({} staged, {} unstaged, {} untracked)",
                dirty_count,
                staged.len(),
                unstaged.len(),
                untracked.len()
            ),
            dirty_count,
            conflict_count: 0,
            unique_count,
        }
    } else if unique_count > 0 {
        RepoGraphState {
            state: "in_progress".into(),
            reason: format!("{} commit{} not in {}", unique_count, if unique_count == 1 { "" } else { "s" }, canonical_name),
            dirty_count,
            conflict_count: 0,
            unique_count,
        }
    } else {
        RepoGraphState {
            state: "built".into(),
            reason: format!("clean on {branch_label}"),
            dirty_count,
            conflict_count: 0,
            unique_count,
        }
    };

    Ok(RepoStatus {
        root: entry.root.clone(),
        name: entry.name.clone(),
        group: entry.group.clone(),
        is_canonical: entry.is_canonical,
        head_short: parsed.head_oid.as_ref().map(|o| o[..7.min(o.len())].to_string()),
        branch: parsed.branch,
        head_oid: parsed.head_oid,
        upstream: parsed.upstream,
        ahead: parsed.ahead,
        behind: parsed.behind,
        staged,
        unstaged,
        untracked,
        conflicts,
        dirty_count,
        clean,
        stash_count,
        in_progress,
        warning: if lfs_fallback { Some(LFS_WARNING.into()) } else { None },
        graph_state,
    })
}

pub fn git_repo_status_impl(root: String) -> GitResult<RepoStatus> {
    let (repo, entry) = registered_repo(&root)?;
    build_status(&repo, &entry)
}

// ---------------------------------------------------------------------------
// Diff
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
pub struct DiffResult {
    pub path: String,
    pub mode: String, // worktree | staged | untracked
    pub unified: String,
    pub original: String,
    pub modified: String,
    pub original_label: String,
    pub modified_label: String,
    pub additions: i64,
    pub deletions: i64,
    pub binary: bool,
    pub too_large: bool,
}

fn git_show(repo: &Path, spec: &str) -> String {
    run_git(repo, &["show", spec], None, false)
        .map(|o| if o.ok { stdout_text(&o.stdout) } else { String::new() })
        .unwrap_or_default()
}

pub fn git_repo_diff_impl(root: String, path: String, mode: String) -> GitResult<DiffResult> {
    let (repo, _entry) = registered_repo(&root)?;
    let rel = validate_pathspec(&repo, &path)?;
    let disk_path = repo.join(&rel);
    let read_disk = |p: &Path| -> String {
        fs::read(p).map(|b| String::from_utf8_lossy(&b).to_string()).unwrap_or_default()
    };
    let (unified, original, modified, ol, ml) = match mode.as_str() {
        "staged" => {
            let u = run_git_read(&repo, &["diff", "--cached", "--", &rel])
                .map(|(o, _)| stdout_text(&o.stdout))
                .unwrap_or_default();
            (
                u,
                git_show(&repo, &format!("HEAD:{rel}")),
                git_show(&repo, &format!(":{rel}")),
                "HEAD".to_string(),
                "Staged".to_string(),
            )
        }
        "untracked" => {
            // --no-index exits 1 when files differ; that is success here.
            let u = run_git(&repo, &["diff", "--no-index", "--", "/dev/null", &rel], None, false)
                .map(|o| stdout_text(&o.stdout))
                .unwrap_or_default();
            (u, String::new(), read_disk(&disk_path), "Empty".to_string(), "Working file".to_string())
        }
        _ => {
            let u = run_git_read(&repo, &["diff", "--", &rel])
                .map(|(o, _)| stdout_text(&o.stdout))
                .unwrap_or_default();
            let idx = git_show(&repo, &format!(":{rel}"));
            let original = if idx.is_empty() { git_show(&repo, &format!("HEAD:{rel}")) } else { idx };
            (u, original, read_disk(&disk_path), "Index".to_string(), "Working file".to_string())
        }
    };
    let binary = original.as_bytes().iter().take(8192).any(|b| *b == 0)
        || modified.as_bytes().iter().take(8192).any(|b| *b == 0)
        || unified.contains("Binary files");
    let too_large = original.len() > 2 * 1024 * 1024 || modified.len() > 2 * 1024 * 1024;
    let (additions, deletions) = if binary {
        (0, 0)
    } else {
        let mut a = 0i64;
        let mut d = 0i64;
        for line in unified.lines() {
            if line.starts_with('+') && !line.starts_with("+++") {
                a += 1;
            } else if line.starts_with('-') && !line.starts_with("---") {
                d += 1;
            }
        }
        (a, d)
    };
    Ok(DiffResult {
        path: rel,
        mode,
        unified: if binary || too_large { String::new() } else { unified },
        original: if binary || too_large { String::new() } else { original },
        modified: if binary || too_large { String::new() } else { modified },
        original_label: ol,
        modified_label: ml,
        additions,
        deletions,
        binary,
        too_large,
    })
}

// ---------------------------------------------------------------------------
// Stage / unstage / commit / discard / stash (all explicit file lists)
// ---------------------------------------------------------------------------

pub fn git_stage_impl(root: String, paths: Vec<String>) -> GitResult<RepoStatus> {
    let (repo, entry) = registered_repo(&root)?;
    let specs = validate_pathspecs(&repo, &paths)?;
    let mut args: Vec<&str> = vec!["add", "--"];
    args.extend(specs.iter().map(|s| s.as_str()));
    let res = run_git_ok(&repo, &args, None, true);
    log_action(&entry, "stage", format!("{} file(s): {}", specs.len(), specs.join(", ")), res.is_ok());
    res?;
    build_status(&repo, &entry)
}

pub fn git_unstage_impl(root: String, paths: Vec<String>) -> GitResult<RepoStatus> {
    let (repo, entry) = registered_repo(&root)?;
    let specs = validate_pathspecs(&repo, &paths)?;
    let has_head = run_git(&repo, &["rev-parse", "--verify", "-q", "HEAD"], None, false)
        .map(|o| o.ok)
        .unwrap_or(false);
    let res = if has_head {
        let mut args: Vec<&str> = vec!["restore", "--staged", "--"];
        args.extend(specs.iter().map(|s| s.as_str()));
        run_git_ok(&repo, &args, None, true)
    } else {
        // Unborn branch: restore --staged has no HEAD to restore from.
        let mut args: Vec<&str> = vec!["rm", "--cached", "--"];
        args.extend(specs.iter().map(|s| s.as_str()));
        run_git_ok(&repo, &args, None, true)
    };
    log_action(&entry, "unstage", format!("{} file(s): {}", specs.len(), specs.join(", ")), res.is_ok());
    res?;
    build_status(&repo, &entry)
}

#[derive(Serialize, Clone, Debug)]
pub struct CommitResult {
    pub oid: String,
    pub short: String,
    pub subject: String,
    pub status: RepoStatus,
}

/// Commit the index. `expected_staged` is the exact file list the
/// user confirmed in the modal; Rust recomputes the staged set and
/// refuses if it drifted (stale confirm protection).
pub fn git_commit_impl(root: String, message: String, expected_staged: Vec<String>) -> GitResult<CommitResult> {
    let (repo, entry) = registered_repo(&root)?;
    let msg = message.trim().to_string();
    if msg.is_empty() {
        return Err(GitError::new("nothing_to_commit", "commit message is empty"));
    }
    let status = build_status(&repo, &entry)?;
    let mut staged_paths: Vec<String> = status.staged.iter().map(|f| f.path.clone()).collect();
    staged_paths.sort();
    let mut expected = expected_staged.clone();
    expected.sort();
    if staged_paths.is_empty() {
        return Err(GitError::new("nothing_to_commit", "nothing is staged"));
    }
    if staged_paths != expected {
        return Err(GitError::with_detail(
            "stale_diff",
            "staged files changed since the confirm dialog — review again",
            format!("staged now: {}; confirmed: {}", staged_paths.join(", "), expected.join(", ")),
        ));
    }
    // Identity: fail with a clear code instead of git's cryptic error.
    let ident = run_git(&repo, &["var", "GIT_AUTHOR_IDENT"], None, false)?;
    if !ident.ok {
        return Err(GitError::with_detail(
            "identity_missing",
            "git user.name / user.email are not set for this repo",
            ident.stderr,
        ));
    }
    let res = run_git(&repo, &["commit", "--file=-"], Some(&msg), true)?;
    if !res.ok {
        log_action(&entry, "commit", format!("FAILED: {}", msg.lines().next().unwrap_or("")), false);
        let code = if res.stderr.contains("hook") || res.stdout.len() > 0 { "hook_failed" } else { "git_failed" };
        return Err(GitError::with_detail(
            code,
            "commit failed",
            format!("{}{}", stdout_text(&res.stdout), res.stderr),
        ));
    }
    let oid = stdout_text(&run_git_ok(&repo, &["rev-parse", "HEAD"], None, false)?).trim().to_string();
    let subject = msg.lines().next().unwrap_or("").to_string();
    log_action(
        &entry,
        "commit",
        format!("{} {} ({} file(s))", &oid[..7.min(oid.len())], subject, staged_paths.len()),
        true,
    );
    Ok(CommitResult {
        short: oid[..7.min(oid.len())].to_string(),
        oid,
        subject,
        status: build_status(&repo, &entry)?,
    })
}

/// Discard. mode "worktree": git restore -- <paths> (tracked,
/// unstaged). mode "untracked": delete the files from disk.
/// Staged content is never discarded here — unstage first.
pub fn git_discard_impl(root: String, paths: Vec<String>, mode: String) -> GitResult<RepoStatus> {
    let (repo, entry) = registered_repo(&root)?;
    let specs = validate_pathspecs(&repo, &paths)?;
    let res: GitResult<()> = (|| {
        if mode == "untracked" {
            for rel in &specs {
                let p = repo.join(rel);
                if p.is_dir() {
                    return Err(GitError::new("git_failed", format!("refusing to delete a folder: {rel}")));
                }
                fs::remove_file(&p)
                    .map_err(|e| GitError::with_detail("git_failed", format!("could not delete {rel}"), e.to_string()))?;
            }
            Ok(())
        } else {
            let mut args: Vec<&str> = vec!["restore", "--"];
            args.extend(specs.iter().map(|s| s.as_str()));
            run_git_ok(&repo, &args, None, true).map(|_| ())
        }
    })();
    log_action(
        &entry,
        "discard",
        format!("mode={mode} {} file(s): {}", specs.len(), specs.join(", ")),
        res.is_ok(),
    );
    res?;
    build_status(&repo, &entry)
}

#[derive(Serialize, Clone, Debug)]
pub struct StashEntry {
    pub ref_name: String,
    pub subject: String,
    pub date: String,
}

pub fn git_stash_list_impl(root: String) -> GitResult<Vec<StashEntry>> {
    let (repo, _entry) = registered_repo(&root)?;
    let out = run_git_ok(&repo, &["stash", "list", "--format=%gd%x00%gs%x00%aI%x1e"], None, false)?;
    let text = stdout_text(&out);
    let mut entries = Vec::new();
    for rec in text.split('\u{1e}') {
        let rec = rec.trim();
        if rec.is_empty() {
            continue;
        }
        let parts: Vec<&str> = rec.split('\0').collect();
        if parts.len() >= 3 {
            entries.push(StashEntry {
                ref_name: parts[0].trim().to_string(),
                subject: parts[1].trim().to_string(),
                date: parts[2].trim().to_string(),
            });
        }
    }
    Ok(entries)
}

pub fn git_stash_push_impl(root: String, message: String, include_untracked: bool, paths: Vec<String>) -> GitResult<RepoStatus> {
    let (repo, entry) = registered_repo(&root)?;
    let specs = if paths.is_empty() { Vec::new() } else { validate_pathspecs(&repo, &paths)? };
    let msg = if message.trim().is_empty() { "CodeVeen stash".to_string() } else { message.trim().to_string() };
    let mut args: Vec<&str> = vec!["stash", "push"];
    if include_untracked {
        args.push("-u");
    }
    args.push("-m");
    args.push(&msg);
    if !specs.is_empty() {
        args.push("--");
        args.extend(specs.iter().map(|s| s.as_str()));
    }
    let res = run_git_ok(&repo, &args, None, true);
    log_action(
        &entry,
        "stash-push",
        format!("\"{msg}\" untracked={include_untracked} files={}", if specs.is_empty() { "all".into() } else { specs.join(", ") }),
        res.is_ok(),
    );
    res?;
    build_status(&repo, &entry)
}

fn validate_stash_ref(r: &str) -> GitResult<String> {
    let ok = r.starts_with("stash@{") && r.ends_with('}')
        && r[7..r.len() - 1].chars().all(|c| c.is_ascii_digit());
    if ok {
        Ok(r.to_string())
    } else {
        Err(GitError::new("git_failed", format!("invalid stash ref: {r}")))
    }
}

pub fn git_stash_pop_impl(root: String, ref_name: String) -> GitResult<RepoStatus> {
    let (repo, entry) = registered_repo(&root)?;
    let r = validate_stash_ref(&ref_name)?;
    let res = run_git_ok(&repo, &["stash", "pop", &r], None, true);
    log_action(&entry, "stash-pop", r.clone(), res.is_ok());
    res?;
    build_status(&repo, &entry)
}

pub fn git_stash_drop_impl(root: String, ref_name: String) -> GitResult<RepoStatus> {
    let (repo, entry) = registered_repo(&root)?;
    let r = validate_stash_ref(&ref_name)?;
    let res = run_git_ok(&repo, &["stash", "drop", &r], None, true);
    log_action(&entry, "stash-drop", r.clone(), res.is_ok());
    res?;
    build_status(&repo, &entry)
}

// ---------------------------------------------------------------------------
// Mini-log + unique commits
// ---------------------------------------------------------------------------

#[derive(Serialize, Clone, Debug)]
pub struct CommitInfo {
    pub oid: String,
    pub short: String,
    pub subject: String,
    pub author: String,
    pub date: String,
    pub refs: String,
}

fn parse_log_records(text: &str) -> Vec<CommitInfo> {
    let mut out = Vec::new();
    for rec in text.split('\u{1e}') {
        let rec = rec.trim_matches(|c| c == '\n' || c == '\r');
        if rec.trim().is_empty() {
            continue;
        }
        let parts: Vec<&str> = rec.split('\0').collect();
        if parts.len() >= 6 {
            out.push(CommitInfo {
                oid: parts[0].trim().to_string(),
                short: parts[1].trim().to_string(),
                subject: parts[2].trim().to_string(),
                author: parts[3].trim().to_string(),
                date: parts[4].trim().to_string(),
                refs: parts[5].trim().to_string(),
            });
        }
    }
    out
}

pub fn git_log_impl(root: String, limit: Option<usize>) -> GitResult<Vec<CommitInfo>> {
    let (repo, _entry) = registered_repo(&root)?;
    let n = limit.unwrap_or(10).clamp(1, 100).to_string();
    let out = run_git(
        &repo,
        &["log", "-n", &n, "--format=%H%x00%h%x00%s%x00%an%x00%aI%x00%D%x1e"],
        None,
        false,
    )?;
    if !out.ok {
        return Ok(Vec::new()); // unborn branch
    }
    Ok(parse_log_records(&stdout_text(&out.stdout)))
}

#[derive(Serialize, Clone, Debug)]
pub struct UniqueResult {
    pub root: String,
    pub name: String,
    pub canonical_root: Option<String>,
    pub canonical_name: Option<String>,
    pub total: usize,
    pub commits: Vec<CommitInfo>,
}

/// Commits in this repo's HEAD history that are NOT reachable from
/// the group canonical's HEAD. Info-only in v1 — the panel never
/// cherry-picks or merges; it shows the risk.
pub fn git_unique_commits_impl(root: String) -> GitResult<UniqueResult> {
    let (repo, entry) = registered_repo(&root)?;
    let Some(canon) = canonical_of(&entry) else {
        return Ok(UniqueResult {
            root: entry.root.clone(),
            name: entry.name.clone(),
            canonical_root: None,
            canonical_name: None,
            total: 0,
            commits: Vec::new(),
        });
    };
    if canon.root == entry.root {
        return Ok(UniqueResult {
            root: entry.root.clone(),
            name: entry.name.clone(),
            canonical_root: Some(canon.root.clone()),
            canonical_name: Some(canon.name.clone()),
            total: 0,
            commits: Vec::new(),
        });
    }
    let canon_path = fs::canonicalize(&canon.root)
        .map_err(|_| GitError::new("not_a_repo", "canonical repo folder is missing"))?;
    let oids = unique_oids(&repo, &canon_path)?;
    let total = oids.len();
    let mut commits = Vec::new();
    for chunk in oids.iter().take(50).collect::<Vec<_>>().chunks(50) {
        let mut args: Vec<&str> = vec!["log", "--no-walk", "--format=%H%x00%h%x00%s%x00%an%x00%aI%x00%D%x1e"];
        args.extend(chunk.iter().map(|s| s.as_str()));
        if let Ok(out) = run_git(&repo, &args, None, false) {
            if out.ok {
                commits.extend(parse_log_records(&stdout_text(&out.stdout)));
            }
        }
    }
    Ok(UniqueResult {
        root: entry.root.clone(),
        name: entry.name.clone(),
        canonical_root: Some(canon.root.clone()),
        canonical_name: Some(canon.name.clone()),
        total,
        commits,
    })
}

// ---------------------------------------------------------------------------
// Legacy status-bar API (shapes preserved; guard hardened)
// ---------------------------------------------------------------------------

pub fn parse_head(content: &str) -> String {
    let t = content.trim();
    if let Some(rest) = t.strip_prefix("ref: refs/heads/") {
        return rest.trim().to_string();
    }
    if t.len() >= 7 && t.chars().all(|c| c.is_ascii_hexdigit()) {
        return format!("detached {}", &t[..7]);
    }
    "unknown".into()
}

fn git_dir_of(root: &PathBuf) -> Option<PathBuf> {
    let dot = root.join(".git");
    if dot.is_dir() {
        return Some(dot);
    }
    if dot.is_file() {
        let raw = fs::read_to_string(&dot).ok()?;
        let target = raw.trim().strip_prefix("gitdir:")?.trim();
        let p = PathBuf::from(target);
        return Some(if p.is_absolute() { p } else { root.join(p) });
    }
    None
}

fn find_repo_root(start: &PathBuf) -> Option<PathBuf> {
    let mut cur = Some(start.clone());
    for _ in 0..8 {
        let dir = cur?;
        if git_dir_of(&dir).is_some() {
            return Some(dir);
        }
        cur = dir.parent().map(|p| p.to_path_buf());
    }
    None
}

fn branch_of(root: &PathBuf) -> String {
    git_dir_of(root)
        .and_then(|g| fs::read_to_string(g.join("HEAD")).ok())
        .map(|c| parse_head(&c))
        .unwrap_or_else(|| "unknown".into())
}

fn dirty_count(root: &PathBuf) -> Option<usize> {
    let (out, _) = run_git_read(root, &["status", "--porcelain=v2", "-z", "--branch"]).ok()?;
    if !out.ok {
        return None;
    }
    let parsed = parse_porcelain_v2(&out.stdout);
    Some(parsed.entries.len() + parsed.untracked.len())
}

fn subrepos_of(dir: &PathBuf) -> Vec<SubRepo> {
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(dir) {
        let mut items: Vec<_> = entries.flatten().collect();
        items.sort_by_key(|e| e.file_name());
        for e in items {
            let p = e.path();
            if p.is_dir() && git_dir_of(&p).is_some() {
                out.push(SubRepo {
                    name: e.file_name().to_string_lossy().to_string(),
                    branch: branch_of(&p),
                    dirty: dirty_count(&p),
                });
            }
        }
    }
    out
}

pub fn git_status_impl(cwd: String) -> GitStatus {
    git_status_sync(cwd)
}

fn git_status_sync(cwd: String) -> GitStatus {
    // Canonicalize + containment against persisted roots; a thread
    // cwd inside a repo under a discovery root (~/Work siblings) is
    // honored read-only. Anything else falls back to the workspace.
    let start = if cwd.is_empty() {
        paths::project_root()
    } else {
        match fs::canonicalize(&cwd) {
            Ok(canon) => {
                if paths::resolve_in_workspace(&canon).is_ok() {
                    canon
                } else if let Some(repo_root) = find_repo_root(&canon) {
                    if paths::resolve_in_discovery(&repo_root).is_ok() {
                        repo_root
                    } else {
                        paths::project_root()
                    }
                } else {
                    paths::project_root()
                }
            }
            Err(_) => paths::project_root(),
        }
    };
    if let Some(root) = find_repo_root(&start) {
        let branch = branch_of(&root);
        let dirty = dirty_count(&root);
        let summary = match dirty {
            Some(0) => format!("{branch} · clean"),
            Some(n) => format!("{branch} · {n} dirty"),
            None => branch.clone(),
        };
        return GitStatus { is_repo: true, branch, dirty, summary, subrepos: vec![] };
    }
    let subrepos = subrepos_of(&start);
    let summary = if subrepos.is_empty() {
        "no git".into()
    } else {
        subrepos
            .iter()
            .map(|s| format!("{}:{}", s.name, s.branch))
            .collect::<Vec<_>>()
            .join(" · ")
    };
    GitStatus { is_repo: false, branch: String::new(), dirty: None, summary, subrepos }
}

/// Back-compat for the autotest harness: branch name, or "no git".
pub fn git_branch_impl(cwd: String) -> String {
    let st = git_status_sync(cwd);
    if st.is_repo {
        st.branch
    } else if let Some(first) = st.subrepos.first() {
        first.branch.clone()
    } else {
        "no git".into()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parse_head_ref() {
        assert_eq!(parse_head("ref: refs/heads/main\n"), "main");
        assert_eq!(parse_head("ref: refs/heads/feature/x"), "feature/x");
    }

    #[test]
    fn parse_head_detached() {
        assert_eq!(parse_head("0123456789abcdef"), "detached 0123456");
        assert_eq!(parse_head("garbage"), "unknown");
    }

    #[test]
    fn porcelain_v2_basic() {
        // Fixture captured from real git 2.53 output (sandbox repo).
        let raw = b"# branch.oid f1616300ba0e0b06981d2d30d275d8c194c9d122\0# branch.head main\0# branch.ab +1 -2\0\
1 M. N... 100644 100644 100644 92e92229 bf0275dd README.md\0\
1 MM N... 100644 100644 100644 be88b6ee 81c88477 src/app.ts\0\
1 .D N... 100644 100644 000000 ed04a193 ed04a193 src/legacy.ts\0\
1 A. N... 000000 100644 100644 00000000 28c21f25 src/staged.ts\0\
? untracked-a.txt\0? untracked-b.md\0";
        let p = parse_porcelain_v2(raw);
        assert_eq!(p.branch.as_deref(), Some("main"));
        assert_eq!(p.ahead, 1);
        assert_eq!(p.behind, 2);
        assert_eq!(p.entries.len(), 4);
        assert_eq!(p.untracked.len(), 2);
        assert_eq!(p.entries[1].2, "src/app.ts");
        assert_eq!(p.entries[1].0, b'M');
        assert_eq!(p.entries[1].1, b'M');
    }

    #[test]
    fn porcelain_v2_rename_and_unmerged_and_spaces() {
        let raw = b"# branch.oid (initial)\0# branch.head main\0\
2 R. N... 100644 100644 100644 aaaa bbbb R100 new name.txt\0old name.txt\0\
u UU N... 100644 100644 100644 100644 aaaa bbbb cccc conflicted file.txt\0";
        let p = parse_porcelain_v2(raw);
        assert!(p.head_oid.is_none(), "unborn branch has no oid");
        assert_eq!(p.entries.len(), 2);
        assert_eq!(p.entries[0].2, "new name.txt");
        assert_eq!(p.entries[0].3.as_deref(), Some("old name.txt"));
        assert!(p.entries[1].4, "unmerged flag set");
        assert_eq!(p.entries[1].2, "conflicted file.txt");
    }

    #[test]
    fn numstat_parse() {
        let raw = b"3\t1\tsrc/app.ts\0-\t-\timg/logo.png\0";
        let m = parse_numstat(raw);
        assert_eq!(m["src/app.ts"], (3, 1, false));
        assert_eq!(m["img/logo.png"], (0, 0, true));
    }

    #[test]
    fn pathspec_escape_rejected() {
        let repo = PathBuf::from("/tmp");
        assert!(validate_pathspec(&repo, "../etc/passwd").is_err());
        assert!(validate_pathspec(&repo, "/etc/passwd").is_err());
        assert!(validate_pathspec(&repo, "a/../../b").is_err());
        assert!(validate_pathspec(&repo, "").is_err());
    }

    #[test]
    fn stash_ref_validation() {
        assert!(validate_stash_ref("stash@{0}").is_ok());
        assert!(validate_stash_ref("stash@{12}").is_ok());
        assert!(validate_stash_ref("stash@{x}").is_err());
        assert!(validate_stash_ref("HEAD").is_err());
    }

    #[test]
    fn group_suggestion() {
        assert_eq!(suggested_group("owlclip_prod"), "OwlClip");
        assert_eq!(suggested_group("owlclip_local"), "OwlClip");
        assert_eq!(suggested_group(".sandbox-repo-clone"), "Sandbox");
        assert_eq!(suggested_group("camic"), "Camic");
    }
}

// ---- async command wrappers (P0-6): bodies run on blocking threads ----
#[tauri::command]
pub async fn git_registry_get() -> RegistryView {
    tauri::async_runtime::spawn_blocking(move || git_registry_get_impl()).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_discover_repos() -> Vec<DiscoveredRepo> {
    tauri::async_runtime::spawn_blocking(move || git_discover_repos_impl()).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_repo_add(root: String, group: Option<String>) -> GitResult<RegistryView> {
    tauri::async_runtime::spawn_blocking(move || git_repo_add_impl(root, group)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_repo_remove(root: String) -> GitResult<RegistryView> {
    tauri::async_runtime::spawn_blocking(move || git_repo_remove_impl(root)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_repo_set_canonical(root: String) -> GitResult<RegistryView> {
    tauri::async_runtime::spawn_blocking(move || git_repo_set_canonical_impl(root)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_repo_set_group(root: String, group: String) -> GitResult<RegistryView> {
    tauri::async_runtime::spawn_blocking(move || git_repo_set_group_impl(root, group)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_action_log(limit: Option<usize>) -> Vec<GitActionEntry> {
    tauri::async_runtime::spawn_blocking(move || git_action_log_impl(limit)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_repo_status(root: String) -> GitResult<RepoStatus> {
    tauri::async_runtime::spawn_blocking(move || git_repo_status_impl(root)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_repo_diff(root: String, path: String, mode: String) -> GitResult<DiffResult> {
    tauri::async_runtime::spawn_blocking(move || git_repo_diff_impl(root, path, mode)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_stage(root: String, paths: Vec<String>) -> GitResult<RepoStatus> {
    tauri::async_runtime::spawn_blocking(move || git_stage_impl(root, paths)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_unstage(root: String, paths: Vec<String>) -> GitResult<RepoStatus> {
    tauri::async_runtime::spawn_blocking(move || git_unstage_impl(root, paths)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_commit(root: String, message: String, expected_staged: Vec<String>) -> GitResult<CommitResult> {
    tauri::async_runtime::spawn_blocking(move || git_commit_impl(root, message, expected_staged)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_discard(root: String, paths: Vec<String>, mode: String) -> GitResult<RepoStatus> {
    tauri::async_runtime::spawn_blocking(move || git_discard_impl(root, paths, mode)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_stash_list(root: String) -> GitResult<Vec<StashEntry>> {
    tauri::async_runtime::spawn_blocking(move || git_stash_list_impl(root)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_stash_push(root: String, message: String, include_untracked: bool, paths: Vec<String>) -> GitResult<RepoStatus> {
    tauri::async_runtime::spawn_blocking(move || git_stash_push_impl(root, message, include_untracked, paths)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_stash_pop(root: String, ref_name: String) -> GitResult<RepoStatus> {
    tauri::async_runtime::spawn_blocking(move || git_stash_pop_impl(root, ref_name)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_stash_drop(root: String, ref_name: String) -> GitResult<RepoStatus> {
    tauri::async_runtime::spawn_blocking(move || git_stash_drop_impl(root, ref_name)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_log(root: String, limit: Option<usize>) -> GitResult<Vec<CommitInfo>> {
    tauri::async_runtime::spawn_blocking(move || git_log_impl(root, limit)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_unique_commits(root: String) -> GitResult<UniqueResult> {
    tauri::async_runtime::spawn_blocking(move || git_unique_commits_impl(root)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_status(cwd: String) -> GitStatus {
    tauri::async_runtime::spawn_blocking(move || git_status_impl(cwd)).await.expect("git task panicked")
}

#[tauri::command]
pub async fn git_branch(cwd: String) -> String {
    tauri::async_runtime::spawn_blocking(move || git_branch_impl(cwd)).await.expect("git task panicked")
}
