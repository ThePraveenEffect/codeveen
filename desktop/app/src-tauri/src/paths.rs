// Path ownership — one place decides where CodeVeen data lives.
// Plain files on disk (Obsidian pattern): notes, drawings and seeds stay
// readable without the app; no lock-in formats.
//
// Workspace model (audit P0-5): the workspace root is CHOSEN by the
// user, not hardcoded. The choice persists in
// <config>/workspace.json { current, notes, recents[] } and every
// path-guarded command (files, graph, search, notes, terminal cwd,
// provider cwd) resolves its roots through here, so switching the
// workspace re-roots the whole app at once.
//
// First-run seeding: an existing install (config dir already holds
// providers/skills state) is seeded with the legacy roots
// (~/Work/codeveen + the Obsidian notes vault) so nothing breaks for
// the current user. A truly fresh config dir gets `current: null`
// and the UI shows the welcome / Open Folder screen.
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

pub fn home() -> PathBuf {
    if let Ok(h) = std::env::var("HOME") {
        if !h.trim().is_empty() {
            return PathBuf::from(h);
        }
    }
    // GUI launches may lack HOME: derive from the passwd entry, never a
    // hardcoded username.
    let user = std::env::var("USER").unwrap_or_default();
    if let Ok(passwd) = std::fs::read_to_string("/etc/passwd") {
        for line in passwd.lines() {
            let f: Vec<&str> = line.split(':').collect();
            if f.len() >= 6 && f[0] == user {
                return PathBuf::from(f[5]);
            }
        }
    }
    PathBuf::from("/")
}

pub fn bridge_dir() -> PathBuf {
    let modern = home().join(".codeveen").join("bridge");
    let legacy = home().join("muse-bridge");
    if modern.is_dir() || !legacy.is_dir() {
        modern
    } else {
        legacy
    }
}

/// Legacy roots from before the workspace picker. Only used to seed an
/// existing install and to offer a quick-pick on the welcome screen.
pub fn legacy_project_root() -> PathBuf {
    if let Ok(p) = std::env::var("CODEVEEN_PROJECT_ROOT") {
        let trimmed = p.trim();
        if !trimmed.is_empty() {
            return PathBuf::from(trimmed);
        }
    }
    for candidate in [
        home().join("Work/codeveen"),
        home().join("external/Work/codeveen"),
    ] {
        if candidate.is_dir() {
            return candidate;
        }
    }
    if let Some(repo_root) = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
    {
        if repo_root.is_dir() {
            return repo_root.to_path_buf();
        }
    }
    home().join("Work/codeveen")
}

pub fn legacy_notes_root() -> PathBuf {
    for candidate in [
        home().join("Work/notes/obsidian_vault/Products/CodeVeen"),
        home().join("external/Work/notes/obsidian_vault/Products/CodeVeen"),
    ] {
        if candidate.is_dir() {
            return candidate;
        }
    }
    home().join("Work/notes/obsidian_vault/Products/CodeVeen")
}

pub fn config_dir() -> PathBuf {
    // CODEVEEN_CONFIG_DIR lets a fresh-profile test point the whole app
    // config at a temp dir without touching the real one.
    if let Ok(d) = std::env::var("CODEVEEN_CONFIG_DIR") {
        if !d.trim().is_empty() {
            return PathBuf::from(d);
        }
    }
    if let Ok(x) = std::env::var("XDG_CONFIG_HOME") {
        if !x.trim().is_empty() {
            return PathBuf::from(x).join("codeveen");
        }
    }
    home().join(".config/codeveen")
}

pub fn data_dir() -> PathBuf {
    if let Ok(d) = std::env::var("CODEVEEN_DATA_DIR") {
        if !d.trim().is_empty() {
            return PathBuf::from(d);
        }
    }
    home().join(".local/share/codeveen")
}

// ---------------------------------------------------------------------------
// Workspace state
// ---------------------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
pub struct RecentWorkspace {
    pub path: String,
    pub notes: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
struct WorkspaceFile {
    current: Option<String>,
    notes: Option<String>,
    #[serde(default)]
    recents: Vec<RecentWorkspace>,
}

/// What the UI sees: the chosen workspace (if any), its notes root,
/// the recent list, and a quick-pick suggestion for the welcome screen.
#[derive(Serialize, Clone, Debug)]
pub struct WorkspaceInfo {
    pub current: Option<String>,
    pub name: Option<String>,
    pub notes: Option<String>,
    pub recents: Vec<RecentWorkspace>,
    pub suggested: Option<String>,
}

fn workspace_file() -> PathBuf {
    config_dir().join("workspace.json")
}

static CACHE: Mutex<Option<WorkspaceFile>> = Mutex::new(None);

fn read_workspace_file() -> Option<WorkspaceFile> {
    let raw = fs::read_to_string(workspace_file()).ok()?;
    serde_json::from_str(&raw).ok()
}

fn write_workspace_file(state: &WorkspaceFile) -> Result<(), String> {
    let dir = config_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let body = serde_json::to_string_pretty(state).map_err(|e| e.to_string())?;
    let tmp = dir.join(".workspace.json.tmp");
    fs::write(&tmp, body).map_err(|e| e.to_string())?;
    fs::rename(&tmp, workspace_file()).map_err(|e| e.to_string())?;
    Ok(())
}

/// True when this config dir belongs to an install that already ran
/// CodeVeen (provider/skill state on disk). Such installs are seeded
/// with the legacy roots; a fresh config dir is not.
fn is_existing_install() -> bool {
    let dir = config_dir();
    ["providers.json", "provider-keys.json", "skills-state.json"]
        .iter()
        .any(|f| dir.join(f).is_file())
        || dir.join("skills").is_dir()
}

fn canon_str(p: &str) -> String {
    fs::canonicalize(p)
        .map(|c| c.to_string_lossy().to_string())
        .unwrap_or_else(|_| p.to_string())
}

fn load_state() -> WorkspaceFile {
    if let Some(mut state) = read_workspace_file() {
        state.current = state.current.as_deref().map(canon_str);
        state.notes = state.notes.as_deref().map(canon_str);
        for r in state.recents.iter_mut() {
            r.path = canon_str(&r.path);
            r.notes = r.notes.as_deref().map(canon_str);
        }
        return state;
    }
    // No workspace.json yet.
    if is_existing_install() && legacy_project_root().is_dir() {
        let current = legacy_project_root().to_string_lossy().to_string();
        let notes = if legacy_notes_root().is_dir() {
            Some(legacy_notes_root().to_string_lossy().to_string())
        } else {
            None
        };
        let state = WorkspaceFile {
            current: Some(current.clone()),
            notes: notes.clone(),
            recents: vec![RecentWorkspace {
                path: current,
                notes,
            }],
        };
        let _ = write_workspace_file(&state);
        state
    } else {
        WorkspaceFile::default()
    }
}

fn state() -> WorkspaceFile {
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    if guard.is_none() {
        *guard = Some(load_state());
    }
    guard.as_ref().unwrap().clone()
}

fn store_state(next: WorkspaceFile) -> Result<(), String> {
    write_workspace_file(&next)?;
    let mut guard = CACHE.lock().unwrap_or_else(|e| e.into_inner());
    *guard = Some(next);
    Ok(())
}

fn dir_name(p: &str) -> Option<String> {
    PathBuf::from(p)
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
}

pub fn workspace_info() -> WorkspaceInfo {
    let st = state();
    let suggested = if st.current.is_none() && legacy_project_root().is_dir() {
        Some(legacy_project_root().to_string_lossy().to_string())
    } else {
        None
    };
    WorkspaceInfo {
        name: st.current.as_deref().and_then(dir_name),
        current: st.current,
        notes: st.notes,
        recents: st.recents,
        suggested,
    }
}

/// Validate a user-picked folder: must exist, be a directory, and not
/// sit inside a forbidden segment (.git, node_modules, ...). Returns
/// the canonical path so `../` tricks can never escape the guard.
fn validate_workspace_dir(path: &str) -> Result<PathBuf, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("no folder chosen".into());
    }
    let expanded = if let Some(rest) = trimmed.strip_prefix("~/") {
        home().join(rest)
    } else if trimmed == "~" {
        home()
    } else {
        PathBuf::from(trimmed)
    };
    let canon = fs::canonicalize(&expanded)
        .map_err(|_| format!("folder does not exist: {trimmed}"))?;
    if !canon.is_dir() {
        return Err(format!("not a folder: {trimmed}"));
    }
    if has_forbidden_segment(&canon) {
        return Err("refusing a workspace inside .git/node_modules/target/dist".into());
    }
    if canon.parent().is_none() {
        return Err("refusing the filesystem root as a workspace".into());
    }
    Ok(canon)
}

/// Pick the notes root for a workspace being opened: an explicit
/// choice wins, then the notes remembered for that workspace, then
/// <workspace>/notes, then the legacy vault for the legacy workspace.
fn default_notes_for(workspace: &PathBuf, remembered: Option<String>) -> Option<String> {
    if let Some(n) = remembered {
        if PathBuf::from(&n).is_dir() {
            return Some(n);
        }
    }
    let inside = workspace.join("notes");
    if inside.is_dir() {
        return Some(inside.to_string_lossy().to_string());
    }
    if *workspace == legacy_project_root() && legacy_notes_root().is_dir() {
        return Some(legacy_notes_root().to_string_lossy().to_string());
    }
    None
}

pub fn set_workspace(path: &str) -> Result<WorkspaceInfo, String> {
    let canon = validate_workspace_dir(path)?;
    let canon_str = canon.to_string_lossy().to_string();
    let mut st = state();
    let remembered = st
        .recents
        .iter()
        .find(|r| r.path == canon_str)
        .and_then(|r| r.notes.clone());
    let notes = default_notes_for(&canon, remembered);
    st.recents.retain(|r| r.path != canon_str);
    st.recents.insert(
        0,
        RecentWorkspace {
            path: canon_str.clone(),
            notes: notes.clone(),
        },
    );
    st.recents.truncate(8);
    st.current = Some(canon_str);
    st.notes = notes;
    store_state(st)?;
    // Per-workspace drawings folder, created on first open.
    let _ = fs::create_dir_all(drawings_dir());
    Ok(workspace_info())
}

pub fn set_notes_root(path: &str) -> Result<WorkspaceInfo, String> {
    let canon = validate_workspace_dir(path)?;
    let mut st = state();
    if st.current.is_none() {
        return Err("open a workspace folder first".into());
    }
    let notes = canon.to_string_lossy().to_string();
    st.notes = Some(notes.clone());
    if let Some(cur) = st.current.clone() {
        if let Some(entry) = st.recents.iter_mut().find(|r| r.path == cur) {
            entry.notes = Some(notes);
        }
    }
    store_state(st)?;
    Ok(workspace_info())
}

// ---------------------------------------------------------------------------
// Roots — everything else in the core resolves through these.
// ---------------------------------------------------------------------------

/// The chosen workspace root. Falls back to the legacy root only as a
/// cwd for processes (bridge/providers) before a workspace is chosen;
/// file access stays refused until a workspace exists (allowed_roots).
pub fn project_root() -> PathBuf {
    match state().current {
        Some(p) => PathBuf::from(p),
        None => legacy_project_root(),
    }
}

pub fn has_workspace() -> bool {
    state().current.is_some()
}

pub fn notes_root() -> PathBuf {
    let st = state();
    if let Some(n) = st.notes {
        return PathBuf::from(n);
    }
    match st.current {
        Some(p) => PathBuf::from(p).join("notes"),
        None => legacy_notes_root(),
    }
}

pub fn drawings_dir() -> PathBuf {
    project_root().join("drawings")
}

/// The CodeVeen app itself (for the self-checks). Follows the
/// workspace when the workspace IS the CodeVeen repo, else stays on
/// the installed copy so "Run checks" always checks this app.
pub fn app_dir() -> PathBuf {
    let from_workspace = project_root().join("desktop/app");
    if from_workspace.join("src-tauri").is_dir() {
        return from_workspace;
    }
    let from_legacy = legacy_project_root().join("desktop/app");
    if from_legacy.join("src-tauri").is_dir() {
        return from_legacy;
    }
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(|p| p.to_path_buf())
        .unwrap_or(from_legacy)
}

/// Roots the file commands may read/write. Everything else is refused.
/// Empty until a workspace is chosen.
pub fn allowed_roots() -> Vec<PathBuf> {
    let st = state();
    let mut roots = Vec::new();
    if let Some(cur) = &st.current {
        roots.push(PathBuf::from(cur));
    }
    if let Some(notes) = &st.notes {
        let notes = PathBuf::from(notes);
        if !roots.contains(&notes) {
            roots.push(notes);
        }
    }
    roots
}

pub fn ensure_dirs() {
    let _ = fs::create_dir_all(bridge_dir().join("inbox"));
    let _ = fs::create_dir_all(bridge_dir().join("outbox"));
    let _ = fs::create_dir_all(bridge_dir().join("processed"));
    if has_workspace() {
        let _ = fs::create_dir_all(drawings_dir());
    }
    let _ = fs::create_dir_all(config_dir());
    let _ = fs::create_dir_all(data_dir());
    // Touch the state once so an existing install is seeded on boot.
    let _ = state();
}

/// True when `target` (already canonicalized) sits under an allowed root.
pub fn is_allowed(target: &PathBuf) -> bool {
    allowed_roots().iter().any(|r| {
        fs::canonicalize(r)
            .map(|c| target.starts_with(&c))
            .unwrap_or(false)
    })
}

/// Path segments that must never be written through the editor.
pub fn has_forbidden_segment(path: &PathBuf) -> bool {
    path.components().any(|c| {
        let s = c.as_os_str().to_string_lossy();
        matches!(
            s.as_ref(),
            ".git" | "node_modules" | "target" | ".next" | ".venv" | "dist"
        )
    })
}


// ---------------------------------------------------------------------------
// Persisted roots + canonical containment (git panel hardening, 9 Dec).
//
// The old git cwd guard trusted a canonicalized $HOME prefix. The rule
// now: a path is trusted only when its canonical form sits under a
// *persisted* root — the chosen workspace, remembered workspaces, the
// notes root, or a repo root the user registered in the git registry
// (config/git-repos.json) — or when a persisted root sits under it
// (the repo-root-is-the-parent case). Canonicalize first, then check
// containment with Path::starts_with on canonical paths, so `../`
// escapes and symlink tricks cannot pass.
// ---------------------------------------------------------------------------

/// Repo roots persisted by the git registry. Read straight from the
/// JSON file so paths.rs stays the single root authority without a
/// module cycle (git.rs writes the file, paths.rs reads roots).
pub fn registry_roots() -> Vec<PathBuf> {
    let file = config_dir().join("git-repos.json");
    let Ok(raw) = fs::read_to_string(&file) else {
        return Vec::new();
    };
    let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) else {
        return Vec::new();
    };
    v.get("repos")
        .and_then(|r| r.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|r| r.get("root").and_then(|x| x.as_str()).map(PathBuf::from))
                .collect()
        })
        .unwrap_or_default()
}

/// Every root the app has persisted: workspace + recents + notes +
/// registered git repos. Canonicalized, deduplicated.
pub fn persisted_roots() -> Vec<PathBuf> {
    let st = state();
    let mut roots: Vec<PathBuf> = Vec::new();
    let mut push = |p: PathBuf| {
        if let Ok(c) = fs::canonicalize(&p) {
            if !roots.contains(&c) {
                roots.push(c);
            }
        }
    };
    if let Some(cur) = &st.current {
        push(PathBuf::from(cur));
    }
    if let Some(notes) = &st.notes {
        push(PathBuf::from(notes));
    }
    for r in &st.recents {
        push(PathBuf::from(&r.path));
        if let Some(n) = &r.notes {
            push(PathBuf::from(n));
        }
    }
    for r in registry_roots() {
        push(r);
    }
    roots
}

/// Roots the git discovery scan may look under: persisted roots plus
/// the parent folder of each workspace root (Praveen's projects live
/// side by side under ~/Work — OwlClip copies are siblings of the
/// CodeVeen workspace, and discovery must be able to *propose* them;
/// proposing is read-only, registering is what persists trust).
pub fn discovery_roots() -> Vec<PathBuf> {
    let mut roots = persisted_roots();
    let st = state();
    let mut parents: Vec<PathBuf> = Vec::new();
    if let Some(cur) = &st.current {
        if let Some(parent) = PathBuf::from(cur).parent() {
            parents.push(parent.to_path_buf());
        }
    }
    for r in &st.recents {
        if let Some(parent) = PathBuf::from(&r.path).parent() {
            parents.push(parent.to_path_buf());
        }
    }
    for p in parents {
        if let Ok(c) = fs::canonicalize(&p) {
            if !roots.contains(&c) {
                roots.push(c);
            }
        }
    }
    roots
}

/// Canonicalize `candidate` and verify containment against persisted
/// roots (either direction: candidate under a root, or a root under
/// the candidate — the latter covers a repo root that is the parent
/// of the opened workspace folder). Returns the canonical path.
pub fn resolve_in_workspace(candidate: &std::path::Path) -> Result<PathBuf, String> {
    let canon = fs::canonicalize(candidate)
        .map_err(|_| format!("path does not exist: {}", candidate.display()))?;
    for root in persisted_roots() {
        if canon.starts_with(&root) || root.starts_with(&canon) {
            return Ok(canon);
        }
    }
    Err(format!(
        "path_outside_workspace: {} is not under a persisted root",
        canon.display()
    ))
}

/// Like resolve_in_workspace but against discovery roots — used only
/// for read-only legacy status and repo *discovery*, never for writes.
pub fn resolve_in_discovery(candidate: &std::path::Path) -> Result<PathBuf, String> {
    let canon = fs::canonicalize(candidate)
        .map_err(|_| format!("path does not exist: {}", candidate.display()))?;
    for root in discovery_roots() {
        if canon.starts_with(&root) || root.starts_with(&canon) {
            return Ok(canon);
        }
    }
    Err(format!(
        "path_outside_workspace: {} is not under a discovery root",
        canon.display()
    ))
}

/// Atomic file write: tmp file in the same directory, fsync, rename.
/// Used for the git registry and action log so a crash mid-write can
/// never corrupt them.
pub fn atomic_write(path: &std::path::Path, bytes: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let dir = path
        .parent()
        .ok_or_else(|| format!("no parent dir for {}", path.display()))?;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let tmp = dir.join(format!(
        ".{}.tmp-{}",
        path.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "atomic".into()),
        std::process::id()
    ));
    {
        let mut f = fs::File::create(&tmp).map_err(|e| e.to_string())?;
        f.write_all(bytes).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Tauri commands
// ---------------------------------------------------------------------------

pub fn allow_asset_scope(app: &tauri::AppHandle) {
    use tauri::Manager;
    let scope = app.asset_protocol_scope();
    for root in allowed_roots() {
        let _ = scope.allow_directory(&root, true);
    }
}

#[tauri::command]
pub fn workspace_get() -> WorkspaceInfo {
    workspace_info()
}

#[tauri::command]
pub fn workspace_set(app: tauri::AppHandle, path: String) -> Result<WorkspaceInfo, String> {
    let info = set_workspace(&path)?;
    allow_asset_scope(&app);
    Ok(info)
}

#[tauri::command]
pub fn workspace_set_notes(app: tauri::AppHandle, path: String) -> Result<WorkspaceInfo, String> {
    let info = set_notes_root(&path)?;
    allow_asset_scope(&app);
    Ok(info)
}

#[tauri::command]
pub fn workspace_recents() -> Vec<RecentWorkspace> {
    state().recents
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn forbidden_segments_detected() {
        assert!(has_forbidden_segment(&PathBuf::from("/x/.git/config")));
        assert!(has_forbidden_segment(&PathBuf::from("/x/node_modules/a.js")));
        assert!(!has_forbidden_segment(&PathBuf::from("/x/src/App.tsx")));
    }

    #[test]
    fn workspace_dir_validation() {
        assert!(validate_workspace_dir("").is_err());
        assert!(validate_workspace_dir("/definitely/not/here-xyz").is_err());
        assert!(validate_workspace_dir("/").is_err());
        let home = home();
        assert!(validate_workspace_dir(&home.to_string_lossy()).is_ok());
    }

    #[test]
    fn notes_default_prefers_inside_notes() {
        let ws = PathBuf::from("/tmp/codeveen-ws-test-notes");
        let _ = fs::create_dir_all(ws.join("notes"));
        let got = default_notes_for(&ws, None);
        assert_eq!(got, Some(ws.join("notes").to_string_lossy().to_string()));
        let remembered = Some("/tmp/codeveen-ws-test-notes".to_string());
        assert_eq!(default_notes_for(&ws, remembered.clone()), remembered);
    }
}
