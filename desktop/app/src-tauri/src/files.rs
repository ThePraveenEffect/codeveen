// File service — listing, reading, writing and arranging project/notes
// files. Every path is checked against the allowed roots; writes follow the
// POSIX durable-replace protocol (unique temp in the same directory, fsync,
// rename, fsync directory) so a crash mid-save cannot leave a zero-length
// file and two concurrent saves cannot interleave through one temp file.
//
// Explorer operations (VS Code pattern): the UI never touches the disk
// directly — it calls typed commands here (tree, create, rename, move,
// copy, delete-to-trash) and re-reads the tree after each mutation, so
// what the explorer shows is always what is on disk.
use crate::models::{BinaryFile, FileOpResult, FileTreeNode, ProjectFile};
use crate::paths;
use std::fs;
#[cfg(unix)]
use std::os::unix::fs::PermissionsExt;
use std::path::{Component, Path, PathBuf};

const SKIP_DIRS: &[&str] = &[
    "node_modules",
    ".git",
    "target",
    "dist",
    ".next",
    "__pycache__",
    ".venv",
    ".vercel",
    ".pytest_cache",
    ".codeveen-trash",
];

const CODE_EXTS: &[&str] = &[
    "ts", "tsx", "js", "jsx", "rs", "md", "json", "css", "html", "toml", "py", "yml", "yaml",
    "txt", "svg", "sh",
];

fn walk(root: &PathBuf, base: &PathBuf, max_depth: usize, cap: usize, exts: &[&str], out: &mut Vec<ProjectFile>, depth: usize) {
    if depth > max_depth || out.len() >= cap {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else { return };
    let mut items: Vec<_> = entries.flatten().collect();
    items.sort_by_key(|e| e.file_name());
    for e in items {
        if out.len() >= cap {
            return;
        }
        let path = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            let hidden = name.starts_with('.') && name != ".github";
            if !SKIP_DIRS.contains(&name.as_str()) && !hidden {
                walk(&path, base, max_depth, cap, exts, out, depth + 1);
            }
        } else if let Some(ext) = path.extension().and_then(|x| x.to_str()) {
            if exts.contains(&ext) {
                let size = e.metadata().map(|m| m.len()).unwrap_or(0);
                let rel = path
                    .strip_prefix(base)
                    .map(|r| r.to_string_lossy().to_string())
                    .unwrap_or_else(|_| name.clone());
                out.push(ProjectFile {
                    path: path.to_string_lossy().to_string(),
                    rel,
                    name,
                    size,
                    ext: ext.to_string(),
                });
            }
        }
    }
}

pub fn list_project_files_sync() -> Vec<ProjectFile> {
    let root = paths::project_root();
    let mut out = Vec::new();
    walk(&root, &root, 6, 800, CODE_EXTS, &mut out, 0);
    out
}

#[tauri::command]
pub async fn list_project_files() -> Vec<ProjectFile> {
    tauri::async_runtime::spawn_blocking(list_project_files_sync)
        .await
        .unwrap_or_default()
}

pub fn list_notes_sync() -> Vec<ProjectFile> {
    let root = paths::notes_root();
    let mut out = Vec::new();
    walk(&root, &root, 3, 300, &["md"], &mut out, 0);
    out
}

#[tauri::command]
pub async fn list_notes() -> Vec<ProjectFile> {
    tauri::async_runtime::spawn_blocking(list_notes_sync)
        .await
        .unwrap_or_default()
}

pub fn read_allowed(path: &str) -> Result<String, String> {
    let target = fs::canonicalize(path).map_err(|e| e.to_string())?;
    if !paths::is_allowed(&target) {
        return Err("path outside allowed project roots".into());
    }
    let meta = fs::metadata(&target).map_err(|e| e.to_string())?;
    if meta.len() > 400_000 {
        return Err("file too large for the editor (400 KB limit)".into());
    }
    let bytes = fs::read(&target).map_err(|e| e.to_string())?;
    if bytes.iter().take(4096).any(|b| *b == 0) {
        return Err("binary file — not editable as text".into());
    }
    Ok(String::from_utf8_lossy(&bytes).to_string())
}

#[tauri::command]
pub async fn read_text_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_allowed(&path))
        .await
        .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------------------
// Binary files (images / PDFs) — the media viewer reads bytes, not text.
// Same allowlist as text reads; a bigger cap because a screenshot or a
// PDF is legitimately megabytes. Base64 is hand-rolled (30 lines) so the
// core stays dependency-free.
// ---------------------------------------------------------------------------

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn base64_encode(bytes: &[u8]) -> String {
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let b = [chunk[0], *chunk.get(1).unwrap_or(&0), *chunk.get(2).unwrap_or(&0)];
        out.push(B64[(b[0] >> 2) as usize] as char);
        out.push(B64[(((b[0] & 3) << 4) | (b[1] >> 4)) as usize] as char);
        out.push(if chunk.len() > 1 { B64[(((b[1] & 15) << 2) | (b[2] >> 6)) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64[(b[2] & 63) as usize] as char } else { '=' });
    }
    out
}

fn mime_for(ext: &str) -> &'static str {
    match ext.to_lowercase().as_str() {
        "png" => "image/png",
        "jpg" | "jpeg" => "image/jpeg",
        "gif" => "image/gif",
        "webp" => "image/webp",
        "bmp" => "image/bmp",
        "ico" => "image/x-icon",
        "avif" => "image/avif",
        "svg" => "image/svg+xml",
        "pdf" => "application/pdf",
        _ => "application/octet-stream",
    }
}

#[tauri::command]
pub async fn read_binary_file(path: String) -> Result<BinaryFile, String> {
    tauri::async_runtime::spawn_blocking(move || read_binary_file_sync(&path))
        .await
        .map_err(|e| e.to_string())?
}

fn read_binary_file_sync(path: &str) -> Result<BinaryFile, String> {
    let target = fs::canonicalize(path).map_err(|e| e.to_string())?;
    if !paths::is_allowed(&target) {
        return Err("path outside allowed project roots".into());
    }
    let meta = fs::metadata(&target).map_err(|e| e.to_string())?;
    if meta.len() > 30_000_000 {
        return Err("file too large for preview (30 MB limit)".into());
    }
    let bytes = fs::read(&target).map_err(|e| e.to_string())?;
    let ext = target.extension().and_then(|x| x.to_str()).unwrap_or("");
    Ok(BinaryFile {
        base64: base64_encode(&bytes),
        mime: mime_for(ext).to_string(),
        size: meta.len(),
    })
}

/// Open a file with the OS default viewer (xdg-open). The escape hatch
/// for anything the built-in preview cannot render.
#[tauri::command]
pub fn open_external_path(path: String) -> Result<(), String> {
    let target = fs::canonicalize(&path).map_err(|e| e.to_string())?;
    if !paths::is_allowed(&target) {
        return Err("path outside allowed project roots".into());
    }
    std::process::Command::new("xdg-open")
        .arg(&target)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map_err(|e| format!("could not open system viewer: {e}"))?;
    Ok(())
}

#[tauri::command]
pub async fn write_text_file(path: String, content: String) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || write_text_file_sync(&path, &content))
        .await
        .map_err(|e| e.to_string())?
}

// ---------------------------------------------------------------- durable writes
// POSIX durable-replace, in the order that keeps every prefix safe:
//   unique temp in the target's own dir -> write -> fsync -> rename -> fsync dir
// Both fsyncs close a distinct hole. Without the first, a crash can leave the
// target name pointing at an inode whose data blocks were never written (a
// zero-length file that "saved successfully"). Without the second, the rename
// itself can be lost, so an acknowledged save reverts on next boot.
//
// The temp name is unique per writer. It used to be a fixed
// ".{name}.codeveen-tmp", so two saves to the same path shared one inode: the
// writes interleaved and both renamed, with no error to anyone.
static TMP_SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);

fn temp_path(parent: &Path, name: &std::ffi::OsStr) -> PathBuf {
    let n = TMP_SEQ.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let mut f = std::ffi::OsString::from(".");
    f.push(name);
    f.push(format!(".codeveen-tmp.{}.{}", std::process::id(), n));
    parent.join(f)
}

pub(crate) fn write_atomic(path: &Path, content: &[u8]) -> Result<(), String> {
    use std::io::Write;
    let parent = path.parent().ok_or_else(|| "path has no parent".to_string())?;
    let name = path.file_name().ok_or_else(|| "path has no file name".to_string())?;

    // rename installs a new inode, and a new inode gets default permissions:
    // without this, saving a 0755 script silently makes it 0644.
    #[cfg(unix)]
    let mode = fs::metadata(path).ok().map(|m| m.permissions().mode());

    let (tmp, mut file) = loop {
        let candidate = temp_path(parent, name);
        match fs::OpenOptions::new().write(true).create_new(true).open(&candidate) {
            Ok(f) => break (candidate, f),
            // Another writer took that exact name; pick the next sequence.
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => continue,
            Err(e) => return Err(e.to_string()),
        }
    };

    let written = (|| -> Result<(), String> {
        file.write_all(content).map_err(|e| e.to_string())?;
        #[cfg(unix)]
        if let Some(m) = mode {
            file.set_permissions(fs::Permissions::from_mode(m)).map_err(|e| e.to_string())?;
        }
        file.sync_all().map_err(|e| e.to_string())?;
        Ok(())
    })();
    drop(file); // close before rename: Windows cannot rename an open file

    if let Err(e) = written {
        let _ = fs::remove_file(&tmp);
        return Err(e);
    }
    if let Err(e) = fs::rename(&tmp, path) {
        let _ = fs::remove_file(&tmp);
        return Err(e.to_string());
    }
    // The rename is directory metadata; sync it or the save is not durable.
    #[cfg(unix)]
    if let Ok(dir) = fs::File::open(parent) {
        let _ = dir.sync_all();
    }
    Ok(())
}

fn write_text_file_sync(path: &str, content: &str) -> Result<(), String> {
    if content.len() > 1_000_000 {
        return Err("content too large (1 MB limit)".into());
    }
    let target = PathBuf::from(path);
    if paths::has_forbidden_segment(&target) {
        return Err("refusing to write inside .git/node_modules/target/dist".into());
    }
    // Resolve the parent (file may be new) and check it sits in an
    // allowed root BEFORE creating anything: walk up to the nearest
    // existing ancestor, canonicalize it (so ../ cannot escape), and
    // only then create the missing folders inside that proven root.
    let parent = target
        .parent()
        .ok_or_else(|| "path has no parent directory".to_string())?;
    let mut ancestor: &Path = parent;
    while !ancestor.exists() {
        ancestor = ancestor
            .parent()
            .ok_or_else(|| "path has no existing ancestor".to_string())?;
    }
    let ancestor_canon = fs::canonicalize(ancestor).map_err(|e| e.to_string())?;
    if !paths::is_allowed(&ancestor_canon) {
        return Err("path outside allowed project roots".into());
    }
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let parent_canon = fs::canonicalize(parent).map_err(|e| e.to_string())?;
    if !paths::is_allowed(&parent_canon) {
        return Err("path outside allowed project roots".into());
    }
    let file_name = target
        .file_name()
        .ok_or_else(|| "path has no file name".to_string())?;
    let fin = parent_canon.join(file_name);
    write_atomic(&fin, content.as_bytes())
}

// ---------------------------------------------------------------------------
// Explorer tree + file operations (VS Code Explorer pattern)
// ---------------------------------------------------------------------------

fn root_for(kind: &str) -> Result<PathBuf, String> {
    match kind {
        "project" => Ok(paths::project_root()),
        "notes" => Ok(paths::notes_root()),
        _ => Err(format!("unknown tree root: {kind}")),
    }
}

fn build_tree(dir: &Path, base: &Path, depth: usize, budget: &mut usize) -> FileTreeNode {
    let name = dir
        .file_name()
        .map(|s| s.to_string_lossy().to_string())
        .unwrap_or_else(|| dir.to_string_lossy().to_string());
    let rel = dir
        .strip_prefix(base)
        .map(|r| r.to_string_lossy().to_string())
        .unwrap_or_default();
    let mut node = FileTreeNode {
        name,
        path: dir.to_string_lossy().to_string(),
        rel,
        is_dir: true,
        ext: String::new(),
        size: 0,
        children: Vec::new(),
    };
    if depth > 10 || *budget == 0 {
        return node;
    }
    let Ok(entries) = fs::read_dir(dir) else { return node };
    let mut items: Vec<_> = entries.flatten().collect();
    // VS Code order: folders first, then files, each alphabetical.
    items.sort_by(|a, b| {
        let a_dir = a.path().is_dir();
        let b_dir = b.path().is_dir();
        b_dir
            .cmp(&a_dir)
            .then_with(|| {
                a.file_name()
                    .to_string_lossy()
                    .to_lowercase()
                    .cmp(&b.file_name().to_string_lossy().to_lowercase())
            })
    });
    for e in items {
        if *budget == 0 {
            break;
        }
        let path = e.path();
        let ename = e.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            let hidden = ename.starts_with('.') && ename != ".github";
            if SKIP_DIRS.contains(&ename.as_str()) || hidden {
                continue;
            }
            *budget -= 1;
            node.children.push(build_tree(&path, base, depth + 1, budget));
        } else {
            if ename.contains(".codeveen-tmp") {
                continue;
            }
            *budget -= 1;
            let ext = path
                .extension()
                .and_then(|x| x.to_str())
                .unwrap_or("")
                .to_string();
            node.children.push(FileTreeNode {
                name: ename,
                path: path.to_string_lossy().to_string(),
                rel: path
                    .strip_prefix(base)
                    .map(|r| r.to_string_lossy().to_string())
                    .unwrap_or_default(),
                is_dir: false,
                ext,
                size: e.metadata().map(|m| m.len()).unwrap_or(0),
                children: Vec::new(),
            });
        }
    }
    node
}

#[tauri::command]
pub async fn list_file_tree(kind: String) -> Result<FileTreeNode, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let root = root_for(&kind)?;
        let mut budget = 4000usize;
        Ok(build_tree(&root, &root, 0, &mut budget))
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Validate one path segment (a single file/folder name).
fn validate_segment(seg: &str) -> Result<String, String> {
    let s = seg.trim();
    if s.is_empty() {
        return Err("name is empty".into());
    }
    if s == "." || s == ".." {
        return Err("name cannot be . or ..".into());
    }
    if s.contains('/') || s.contains('\\') || s.contains('\0') {
        return Err("name cannot contain path separators".into());
    }
    if SKIP_DIRS.contains(&s) || matches!(s, ".git" | "node_modules" | "target" | "dist" | ".next" | ".venv") {
        return Err(format!("refusing to create inside {s}"));
    }
    Ok(s.to_string())
}

/// Validate a user-typed relative path like `features/auth/login.tsx`
/// (VS Code creates intermediate folders). Returns clean segments.
fn validate_rel_path(input: &str) -> Result<Vec<String>, String> {
    let cleaned = input.trim().trim_matches('/');
    if cleaned.is_empty() {
        return Err("name is empty".into());
    }
    let mut out = Vec::new();
    for part in cleaned.split('/') {
        out.push(validate_segment(part)?);
    }
    if out.len() > 8 {
        return Err("path is too deep (max 8 folders)".into());
    }
    Ok(out)
}

/// Resolve an existing path and prove it sits inside an allowed root
/// (and is not a root itself, unless `allow_root`).
fn resolve_existing(path: &str, allow_root: bool) -> Result<PathBuf, String> {
    let target = fs::canonicalize(path).map_err(|e| format!("not found: {e}"))?;
    if paths::has_forbidden_segment(&target) {
        return Err("refusing to operate inside .git/node_modules/target/dist".into());
    }
    if !paths::is_allowed(&target) {
        return Err("path outside allowed project roots".into());
    }
    if !allow_root {
        for root in paths::allowed_roots() {
            if let Ok(c) = fs::canonicalize(&root) {
                if target == c {
                    return Err("refusing to operate on the workspace root itself".into());
                }
            }
        }
    }
    Ok(target)
}

fn result_for(target: &Path) -> FileOpResult {
    let rel = paths::allowed_roots()
        .iter()
        .filter_map(|r| fs::canonicalize(r).ok())
        .find_map(|r| target.strip_prefix(&r).ok().map(|x| x.to_string_lossy().to_string()))
        .unwrap_or_else(|| {
            target
                .file_name()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default()
        });
    FileOpResult {
        path: target.to_string_lossy().to_string(),
        rel,
        name: target
            .file_name()
            .map(|s| s.to_string_lossy().to_string())
            .unwrap_or_default(),
    }
}

fn join_segments(parent: &Path, segments: &[String]) -> PathBuf {
    let mut p = parent.to_path_buf();
    for s in segments {
        p.push(s);
    }
    p
}

#[tauri::command]
pub fn create_file(parent: String, name: String) -> Result<FileOpResult, String> {
    let parent = resolve_existing(&parent, true)?;
    if !parent.is_dir() {
        return Err("parent is not a folder".into());
    }
    let segments = validate_rel_path(&name)?;
    let target = join_segments(&parent, &segments);
    if target.exists() {
        return Err(format!("already exists: {}", segments.join("/")));
    }
    if let Some(dir) = target.parent() {
        fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    }
    // Same durable publish as a save: an empty create is still a file the user
    // expects to exist after a crash, and a fixed temp name would collide with
    // a concurrent save to the same path.
    write_atomic(&target, b"")?;
    Ok(result_for(&target))
}

#[tauri::command]
pub fn create_folder(parent: String, name: String) -> Result<FileOpResult, String> {
    let parent = resolve_existing(&parent, true)?;
    if !parent.is_dir() {
        return Err("parent is not a folder".into());
    }
    let segments = validate_rel_path(&name)?;
    let target = join_segments(&parent, &segments);
    if target.exists() {
        return Err(format!("already exists: {}", segments.join("/")));
    }
    fs::create_dir_all(&target).map_err(|e| e.to_string())?;
    Ok(result_for(&target))
}

#[tauri::command]
pub fn rename_path(path: String, new_name: String) -> Result<FileOpResult, String> {
    let src = resolve_existing(&path, false)?;
    let name = validate_segment(&new_name)?;
    let parent = src.parent().ok_or("path has no parent")?.to_path_buf();
    let target = parent.join(&name);
    if target == src {
        return Ok(result_for(&src));
    }
    if target.exists() {
        return Err(format!("already exists: {name}"));
    }
    fs::rename(&src, &target).map_err(|e| e.to_string())?;
    Ok(result_for(&target))
}

#[tauri::command]
pub fn move_path(path: String, dest_dir: String) -> Result<FileOpResult, String> {
    let src = resolve_existing(&path, false)?;
    let dest = resolve_existing(&dest_dir, true)?;
    if !dest.is_dir() {
        return Err("destination is not a folder".into());
    }
    if src.is_dir() && dest.starts_with(&src) {
        return Err("cannot move a folder into itself".into());
    }
    let name = src
        .file_name()
        .ok_or("path has no name")?
        .to_string_lossy()
        .to_string();
    let target = dest.join(&name);
    if target == src {
        return Ok(result_for(&src));
    }
    if target.exists() {
        return Err(format!("already exists in destination: {name}"));
    }
    fs::rename(&src, &target).map_err(|e| e.to_string())?;
    Ok(result_for(&target))
}

fn copy_recursive(src: &Path, dst: &Path) -> Result<(), String> {
    if src.is_dir() {
        fs::create_dir_all(dst).map_err(|e| e.to_string())?;
        for e in fs::read_dir(src).map_err(|e| e.to_string())?.flatten() {
            let name = e.file_name();
            if SKIP_DIRS.contains(&name.to_string_lossy().as_ref()) {
                continue;
            }
            copy_recursive(&e.path(), &dst.join(name))?;
        }
        Ok(())
    } else {
        fs::copy(src, dst).map_err(|e| e.to_string())?;
        Ok(())
    }
}

/// VS Code "copy" name: `foo.ts` -> `foo copy.ts` -> `foo copy 2.ts`.
fn copy_name(parent: &Path, name: &str) -> String {
    let p = Path::new(name);
    let stem = p.file_stem().map(|s| s.to_string_lossy().to_string()).unwrap_or_else(|| name.to_string());
    let ext = p.extension().map(|s| s.to_string_lossy().to_string());
    let make = |suffix: &str| match &ext {
        Some(e) => format!("{stem}{suffix}.{e}"),
        None => format!("{stem}{suffix}"),
    };
    let first = make(" copy");
    if !parent.join(&first).exists() {
        return first;
    }
    for i in 2..100 {
        let cand = make(&format!(" copy {i}"));
        if !parent.join(&cand).exists() {
            return cand;
        }
    }
    make(" copy 100")
}

#[tauri::command]
pub fn copy_path(path: String, dest_dir: String) -> Result<FileOpResult, String> {
    let src = resolve_existing(&path, false)?;
    let dest = resolve_existing(&dest_dir, true)?;
    if !dest.is_dir() {
        return Err("destination is not a folder".into());
    }
    if src.is_dir() && dest.starts_with(&src) {
        return Err("cannot copy a folder into itself".into());
    }
    let name = src
        .file_name()
        .ok_or("path has no name")?
        .to_string_lossy()
        .to_string();
    let target_name = if dest.join(&name).exists() {
        copy_name(&dest, &name)
    } else {
        name
    };
    let target = dest.join(&target_name);
    copy_recursive(&src, &target)?;
    Ok(result_for(&target))
}

/// Delete = move to `<root>/.codeveen-trash/<timestamp>/<name>` so the
/// UI can offer Undo. Nothing is permanently destroyed by the explorer.
#[tauri::command]
pub fn delete_path(path: String) -> Result<FileOpResult, String> {
    let src = resolve_existing(&path, false)?;
    let root = paths::allowed_roots()
        .iter()
        .filter_map(|r| fs::canonicalize(r).ok())
        .find(|r| src.starts_with(r))
        .ok_or("path outside allowed project roots")?;
    let (stamp, _) = crate::timeutil::now_stamp();
    let trash_dir = root.join(".codeveen-trash").join(&stamp);
    fs::create_dir_all(&trash_dir).map_err(|e| e.to_string())?;
    let name = src
        .file_name()
        .ok_or("path has no name")?
        .to_string_lossy()
        .to_string();
    let mut target = trash_dir.join(&name);
    let mut n = 2;
    while target.exists() {
        target = trash_dir.join(format!("{name} ({n})"));
        n += 1;
    }
    // Same filesystem (inside the same root), so rename is reliable.
    fs::rename(&src, &target).map_err(|e| e.to_string())?;
    Ok(FileOpResult {
        path: target.to_string_lossy().to_string(),
        rel: src.to_string_lossy().to_string(), // original path, for Undo
        name,
    })
}

/// Undo a delete: move a trash entry back to its original parent folder.
#[tauri::command]
pub fn restore_path(trash_path: String, original_path: String) -> Result<FileOpResult, String> {
    let src = PathBuf::from(&trash_path);
    let in_trash = src.components().any(|c| matches!(c, Component::Normal(s) if s == ".codeveen-trash"));
    if !in_trash {
        return Err("restore only works for trash entries".into());
    }
    let src = fs::canonicalize(&src).map_err(|e| e.to_string())?;
    if !paths::is_allowed(&src) {
        return Err("path outside allowed project roots".into());
    }
    let original = PathBuf::from(&original_path);
    let parent = original.parent().ok_or("original path has no parent")?;
    // Same rule as write_text_file: prove the nearest existing
    // ancestor is inside an allowed root before creating folders.
    let mut ancestor: &Path = parent;
    while !ancestor.exists() {
        ancestor = ancestor.parent().ok_or("original path has no existing ancestor")?;
    }
    let ancestor_canon = fs::canonicalize(ancestor).map_err(|e| e.to_string())?;
    if !paths::is_allowed(&ancestor_canon) {
        return Err("path outside allowed project roots".into());
    }
    fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    let parent = fs::canonicalize(parent).map_err(|e| e.to_string())?;
    if !paths::is_allowed(&parent) {
        return Err("path outside allowed project roots".into());
    }
    let target = parent.join(src.file_name().ok_or("trash entry has no name")?);
    if target.exists() {
        return Err("a file with that name exists again — restore cancelled".into());
    }
    fs::rename(&src, &target).map_err(|e| e.to_string())?;
    Ok(result_for(&target))
}


// ---------------------------------------------------------------------------
// Workspace search (Ctrl+Shift+F) — grep across the project + notes
// roots. Same allowlist and skip rules as the explorer walk; hits are
// capped so a broad query can never flood the UI.

const SEARCH_EXTS: &[&str] = &[
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "rs", "md", "json", "jsonc", "css", "html", "toml",
    "py", "yml", "yaml", "txt", "svg", "sh", "go", "java", "c", "h", "cpp", "hpp", "rb", "php",
    "swift", "kt", "lua", "sql", "xml", "ini", "cfg",
];

/// Pure matcher (unit-tested): every line containing `query`, as
/// (line number 1-based, column 1-based in chars, trimmed line text).
pub fn find_hits_in_text(content: &str, query: &str, case_sensitive: bool) -> Vec<(usize, usize, String)> {
    let mut out = Vec::new();
    if query.is_empty() {
        return out;
    }
    let needle = if case_sensitive { query.to_string() } else { query.to_lowercase() };
    for (i, line) in content.lines().enumerate() {
        let hay = if case_sensitive { line.to_string() } else { line.to_lowercase() };
        if let Some(byte_idx) = hay.find(&needle) {
            let col = hay[..byte_idx].chars().count() + 1;
            let mut text = line.trim().to_string();
            if text.chars().count() > 200 {
                text = text.chars().take(200).collect();
            }
            out.push((i + 1, col, text));
            if out.len() >= 20 {
                break;
            }
        }
    }
    out
}

fn search_walk(
    root: &PathBuf,
    base: &PathBuf,
    query: &str,
    case_sensitive: bool,
    out: &mut Vec<crate::models::SearchHit>,
    scanned: &mut usize,
    depth: usize,
) {
    if depth > 8 || out.len() >= 300 || *scanned >= 3000 {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else { return };
    let mut items: Vec<_> = entries.flatten().collect();
    items.sort_by_key(|e| e.file_name());
    for e in items {
        if out.len() >= 300 || *scanned >= 3000 {
            return;
        }
        let path = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            let hidden = name.starts_with('.') && name != ".github";
            if !SKIP_DIRS.contains(&name.as_str()) && !hidden {
                search_walk(&path, base, query, case_sensitive, out, scanned, depth + 1);
            }
        } else if let Some(ext) = path.extension().and_then(|x| x.to_str()) {
            if !SEARCH_EXTS.contains(&ext) {
                continue;
            }
            if e.metadata().map(|m| m.len()).unwrap_or(0) > 400_000 {
                continue;
            }
            *scanned += 1;
            let Ok(content) = read_allowed(&path.to_string_lossy()) else { continue };
            let rel = path
                .strip_prefix(base)
                .map(|r| r.to_string_lossy().to_string())
                .unwrap_or_else(|_| name.clone());
            for (line, col, text) in find_hits_in_text(&content, query, case_sensitive) {
                out.push(crate::models::SearchHit {
                    path: path.to_string_lossy().to_string(),
                    rel: rel.clone(),
                    name: name.clone(),
                    line,
                    col,
                    match_len: query.chars().count(),
                    text,
                });
                if out.len() >= 300 {
                    return;
                }
            }
        }
    }
}

pub fn search_files_sync(query: String, case_sensitive: bool) -> Vec<crate::models::SearchHit> {
    let query = query.trim().to_string();
    let mut out = Vec::new();
    if query.chars().count() < 2 {
        return out;
    }
    let mut scanned = 0usize;
    let project = paths::project_root();
    search_walk(&project, &project, &query, case_sensitive, &mut out, &mut scanned, 0);
    let notes = paths::notes_root();
    search_walk(&notes, &notes, &query, case_sensitive, &mut out, &mut scanned, 0);
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn search_matcher() {
        let hits = find_hits_in_text("alpha\nBeta alpha\ngamma", "alpha", false);
        assert_eq!(hits.len(), 2);
        assert_eq!(hits[0].0, 1);
        assert_eq!(hits[1].0, 2);
        assert_eq!(hits[1].1, 6);
        assert_eq!(find_hits_in_text("Alpha", "alpha", true).len(), 0);
        assert_eq!(find_hits_in_text("x", "", false).len(), 0);
    }


    #[test]
    fn search_v2_matcher_modes() {
        let lit = compile_query("a.c", false, false, false).unwrap();
        assert_eq!(find_matches("a.c\nabc", &lit, 10).1, 1);
        let rx = compile_query("a.c", false, false, true).unwrap();
        assert_eq!(find_matches("a.c\nabc", &rx, 10).1, 2);
        let word = compile_query("cat", false, true, false).unwrap();
        assert_eq!(find_matches("cat scatter CAT", &word, 10).1, 2);
        let cs = compile_query("Cat", true, false, false).unwrap();
        assert_eq!(find_matches("cat Cat", &cs, 10).1, 1);
        assert!(compile_query("(", false, false, true).is_err());
        assert!(compile_query("", false, false, false).is_err());
    }

    #[test]
    fn search_v2_globs_and_hash() {
        assert!(glob_matches(&Some("*.ts".into()), "src/a.ts", "a.ts").unwrap());
        assert!(!glob_matches(&Some("*.ts".into()), "src/a.rs", "a.rs").unwrap());
        assert!(glob_matches(&Some("src/**".into()), "src/deep/a.rs", "a.rs").unwrap());
        assert!(glob_matches(&Some("**/*.test.ts".into()), "x/y.test.ts", "y.test.ts").unwrap());
        assert!(glob_matches(&None, "anything", "x").unwrap());
        assert_eq!(content_hash("abc"), content_hash("abc"));
        assert_ne!(content_hash("abc"), content_hash("abd"));
    }

    #[test]
    fn segments_validated() {
        assert_eq!(validate_segment("login.tsx").unwrap(), "login.tsx");
        assert!(validate_segment("").is_err());
        assert!(validate_segment("..").is_err());
        assert!(validate_segment("a/b").is_err());
        assert!(validate_segment("node_modules").is_err());
    }

    #[test]
    fn rel_paths_create_nested() {
        assert_eq!(
            validate_rel_path("features/auth/login.tsx").unwrap(),
            vec!["features", "auth", "login.tsx"]
        );
        assert!(validate_rel_path("../escape.ts").is_err());
        assert!(validate_rel_path("a//b").is_err());
    }

    #[test]
    fn base64_matches_rfc4648() {
        assert_eq!(base64_encode(b""), "");
        assert_eq!(base64_encode(b"f"), "Zg==");
        assert_eq!(base64_encode(b"fo"), "Zm8=");
        assert_eq!(base64_encode(b"foo"), "Zm9v");
        assert_eq!(base64_encode(b"foobar"), "Zm9vYmFy");
        // PNG magic bytes round-trip to the well-known prefix.
        assert_eq!(base64_encode(&[0x89, b'P', b'N', b'G']), "iVBORw==");
    }

    #[test]
    fn mime_by_extension() {
        assert_eq!(mime_for("png"), "image/png");
        assert_eq!(mime_for("JPG"), "image/jpeg");
        assert_eq!(mime_for("pdf"), "application/pdf");
        assert_eq!(mime_for("zip"), "application/octet-stream");
    }

    #[test]
    fn copy_names() {
        let dir = std::env::temp_dir().join("codeveen-copy-name-test");
        let _ = fs::create_dir_all(&dir);
        assert_eq!(copy_name(&dir, "foo.ts"), "foo copy.ts");
        assert_eq!(copy_name(&dir, "Makefile"), "Makefile copy");
    }

    /// The old implementation used one fixed temp name per target, so two
    /// writers shared an inode and could publish interleaved bytes. Eight
    /// concurrent writers must produce exactly one writer's content, never a
    /// mix, and must not leave temp files behind.
    #[test]
    fn atomic_write_never_mixes_concurrent_writers() {
        let dir = std::env::temp_dir().join(format!("codeveen-atomic-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("x.txt");
        let bodies: Vec<String> = (0..8).map(|i| format!("writer-{i}\n").repeat(2000)).collect();

        let mut handles = Vec::new();
        for body in bodies.clone() {
            let t = target.clone();
            handles.push(std::thread::spawn(move || write_atomic(&t, body.as_bytes()).unwrap()));
        }
        for h in handles {
            h.join().unwrap();
        }

        let got = fs::read_to_string(&target).unwrap();
        assert!(
            bodies.iter().any(|b| *b == got),
            "published content is a mix of writers (len {})",
            got.len()
        );

        let leftovers: Vec<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|e| e.ok())
            .map(|e| e.file_name().to_string_lossy().to_string())
            .filter(|n| n.contains(".codeveen-tmp"))
            .collect();
        assert!(leftovers.is_empty(), "temp files left behind: {leftovers:?}");
        let _ = fs::remove_dir_all(&dir);
    }

    /// rename installs a new inode; without copying the mode a 0755 script
    /// becomes 0644 on its first save.
    #[cfg(unix)]
    #[test]
    fn atomic_write_preserves_mode() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("codeveen-mode-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let target = dir.join("run.sh");
        fs::write(&target, "#!/bin/sh\n").unwrap();
        fs::set_permissions(&target, fs::Permissions::from_mode(0o755)).unwrap();

        write_atomic(&target, b"#!/bin/sh\necho hi\n").unwrap();

        let mode = fs::metadata(&target).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o755, "mode changed to {mode:o}");
        let _ = fs::remove_dir_all(&dir);
    }
}

#[tauri::command]
pub async fn search_files(query: String, case_sensitive: bool) -> Vec<crate::models::SearchHit> {
    tauri::async_runtime::spawn_blocking(move || search_files_sync(query, case_sensitive)).await.unwrap_or_default()
}

// ---------------------------------------------------------------------------
// Workspace search v2 + replace-in-files (Ctrl+Shift+F).
//
// One engine for search and replace: build a Regex from the options
// (literal text is escaped; whole-word wraps \b; case-insensitive
// adds (?i)), walk the allowed roots with the explorer's skip rules,
// scan text files line by line. Replace is two-phase by design:
// preview computes per-file match counts + before/after samples +
// a content hash; apply re-reads each file, refuses if the hash
// moved (someone edited since the preview), and writes atomically.
// Nothing is written by preview, ever.
// ---------------------------------------------------------------------------

#[derive(Clone)]
pub struct CompiledQuery {
    re: regex::Regex,
}

pub fn compile_query(
    query: &str,
    case_sensitive: bool,
    whole_word: bool,
    use_regex: bool,
) -> Result<CompiledQuery, String> {
    if query.is_empty() {
        return Err("Type something to search for.".into());
    }
    let mut pattern = if use_regex {
        query.to_string()
    } else {
        regex::escape(query)
    };
    if whole_word {
        pattern = format!(r"\b(?:{pattern})\b");
    }
    if !case_sensitive {
        pattern = format!("(?i){pattern}");
    }
    let re = regex::RegexBuilder::new(&pattern)
        .multi_line(true)
        .size_limit(1 << 20)
        .build()
        .map_err(|e| format!("That search pattern is not valid: {e}"))?;
    Ok(CompiledQuery { re })
}

/// Tiny glob to regex for include/exclude filters on relative paths.
/// Supports `*` (within a segment), `**` (across segments), `?`.
pub fn glob_to_regex(glob: &str) -> Result<regex::Regex, String> {
    let mut out = String::from("^");
    let mut chars = glob.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '*' => {
                if chars.peek() == Some(&'*') {
                    chars.next();
                    if chars.peek() == Some(&'/') {
                        chars.next();
                        out.push_str("(?:.*/)?");
                    } else {
                        out.push_str(".*");
                    }
                } else {
                    out.push_str("[^/]*");
                }
            }
            '?' => out.push_str("[^/]"),
            c => out.push_str(&regex::escape(&c.to_string())),
        }
    }
    out.push('$');
    regex::Regex::new(&out).map_err(|e| format!("That file filter is not valid: {e}"))
}

fn glob_matches(glob: &Option<String>, rel: &str, name: &str) -> Result<bool, String> {
    let Some(g) = glob else { return Ok(true) };
    let g = g.trim();
    if g.is_empty() {
        return Ok(true);
    }
    // Comma-separated list, VS Code style: "*.ts, src/**".
    for part in g.split(',') {
        let part = part.trim();
        if part.is_empty() {
            continue;
        }
        let re = glob_to_regex(part)?;
        if re.is_match(rel) || re.is_match(name) {
            return Ok(true);
        }
    }
    Ok(false)
}

/// FNV-1a 64-bit content hash (stale-preview detection, not security).
pub fn content_hash(content: &str) -> String {
    let mut h: u64 = 0xcbf29ce484222325;
    for b in content.as_bytes() {
        h ^= *b as u64;
        h = h.wrapping_mul(0x100000001b3);
    }
    format!("{h:016x}")
}

struct Candidate {
    path: PathBuf,
    rel: String,
    name: String,
}

fn collect_candidates(
    root: &PathBuf,
    base: &PathBuf,
    depth: usize,
    out: &mut Vec<Candidate>,
    cap: usize,
) {
    if depth > 10 || out.len() >= cap {
        return;
    }
    let Ok(entries) = fs::read_dir(root) else { return };
    let mut items: Vec<_> = entries.flatten().collect();
    items.sort_by_key(|e| e.file_name());
    for e in items {
        if out.len() >= cap {
            return;
        }
        let path = e.path();
        let name = e.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            let hidden = name.starts_with('.') && name != ".github";
            if !SKIP_DIRS.contains(&name.as_str()) && !hidden {
                collect_candidates(&path, base, depth + 1, out, cap);
            }
        } else {
            let ext_ok = match path.extension().and_then(|x| x.to_str()) {
                Some(ext) => SEARCH_EXTS.contains(&ext.to_lowercase().as_str()),
                None => true, // Makefile, LICENSE, dotfiles: read_allowed rejects binaries
            };
            if !ext_ok {
                continue;
            }
            if e.metadata().map(|m| m.len()).unwrap_or(0) > 400_000 {
                continue;
            }
            let rel = path
                .strip_prefix(base)
                .map(|r| r.to_string_lossy().to_string())
                .unwrap_or_else(|_| name.clone());
            out.push(Candidate { path, rel, name });
        }
    }
}

fn all_candidates() -> Vec<Candidate> {
    // The walk is the expensive part on a spinning disk, so fan out:
    // one thread per top-level subdirectory of each root.
    let mut out = Vec::new();
    for root in canonical_roots() {
        let Ok(entries) = fs::read_dir(&root) else { continue };
        let mut items: Vec<_> = entries.flatten().collect();
        items.sort_by_key(|e| e.file_name());
        let mut dirs: Vec<PathBuf> = Vec::new();
        for e in items {
            let path = e.path();
            let name = e.file_name().to_string_lossy().to_string();
            if path.is_dir() {
                let hidden = name.starts_with('.') && name != ".github";
                if !SKIP_DIRS.contains(&name.as_str()) && !hidden {
                    dirs.push(path);
                }
            } else {
                let ext_ok = match path.extension().and_then(|x| x.to_str()) {
                    Some(ext) => SEARCH_EXTS.contains(&ext.to_lowercase().as_str()),
                    None => true,
                };
                if ext_ok && e.metadata().map(|m| m.len()).unwrap_or(0) <= 400_000 {
                    out.push(Candidate { path, rel: name.clone(), name });
                }
            }
        }
        let per_dir: Vec<Vec<Candidate>> = parallel_scan(&dirs, |dir| {
            let mut v = Vec::new();
            collect_candidates(dir, &root, 1, &mut v, 5000);
            v
        });
        for mut v in per_dir {
            out.append(&mut v);
        }
    }
    out.truncate(5000);
    out
}

/// All matches in one file's text: (line, col_chars, match_len_chars, trimmed_line).
/// `limit` caps stored hits; the returned count is always the true total.
pub fn find_matches(
    content: &str,
    q: &CompiledQuery,
    limit: usize,
) -> (Vec<(usize, usize, usize, String)>, usize) {
    let mut hits = Vec::new();
    let mut total = 0usize;
    for (i, line) in content.lines().enumerate() {
        for m in q.re.find_iter(line) {
            total += 1;
            if hits.len() < limit {
                let col = line[..m.start()].chars().count() + 1;
                let mlen = m.as_str().chars().count();
                let mut text = line.trim().to_string();
                if text.chars().count() > 240 {
                    text = text.chars().take(240).collect();
                }
                hits.push((i + 1, col, mlen, text));
            }
        }
    }
    (hits, total)
}

fn canonical_roots() -> Vec<PathBuf> {
    let mut roots = Vec::new();
    for r in [paths::project_root(), paths::notes_root()] {
        if let Ok(c) = fs::canonicalize(&r) {
            if !roots.contains(&c) {
                roots.push(c);
            }
        }
    }
    roots
}

/// Read a search candidate without re-canonicalizing per file: the
/// walk starts at canonical roots, so containment is a prefix check.
/// Same size/binary guards as read_allowed.
fn read_candidate(path: &Path, roots: &[PathBuf]) -> Option<String> {
    if !roots.iter().any(|r| path.starts_with(r)) {
        return None;
    }
    let meta = fs::metadata(path).ok()?;
    if meta.len() > 400_000 {
        return None;
    }
    let bytes = fs::read(path).ok()?;
    if bytes.iter().take(4096).any(|b| *b == 0) {
        return None;
    }
    Some(String::from_utf8_lossy(&bytes).to_string())
}

fn filtered_candidates(options: &crate::models::SearchOptions) -> Result<Vec<Candidate>, String> {
    let mut out = Vec::new();
    for cand in all_candidates() {
        if !glob_matches(&options.include, &cand.rel, &cand.name)? {
            continue;
        }
        if options.exclude.as_ref().map(|g| !g.trim().is_empty()).unwrap_or(false)
            && glob_matches(&options.exclude, &cand.rel, &cand.name)?
        {
            continue;
        }
        out.push(cand);
    }
    Ok(out)
}

/// Run `work` over items in parallel chunks, preserving order.
fn parallel_scan<I, T, F>(cands: &[I], work: F) -> Vec<T>
where
    I: Sync,
    T: Send,
    F: Fn(&I) -> T + Sync,
{
    let workers = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8);
    if cands.len() < 16 || workers == 1 {
        return cands.iter().map(&work).collect();
    }
    let chunk = cands.len().div_ceil(workers);
    let mut results: Vec<T> = Vec::with_capacity(cands.len());
    std::thread::scope(|scope| {
        let handles: Vec<_> = cands
            .chunks(chunk)
            .map(|part| scope.spawn(|| part.iter().map(&work).collect::<Vec<T>>()))
            .collect();
        for h in handles {
            if let Ok(mut part) = h.join() {
                results.append(&mut part);
            }
        }
    });
    results
}

pub fn search_workspace_sync(
    options: &crate::models::SearchOptions,
) -> Result<crate::models::SearchResult, String> {
    let started = std::time::Instant::now();
    let q = compile_query(&options.query, options.case_sensitive, options.whole_word, options.regex)?;
    let max_results = options.max_results.unwrap_or(500).clamp(10, 5000);
    let roots = canonical_roots();
    let cands = filtered_candidates(options)?;
    let per_file: Vec<(Vec<crate::models::SearchHit>, usize, bool)> = parallel_scan(&cands, |cand| {
        let Some(content) = read_candidate(&cand.path, &roots) else {
            return (Vec::new(), 0, false);
        };
        let (file_hits, file_total) = find_matches(&content, &q, 50);
        let hits = file_hits
            .into_iter()
            .map(|(line, col, mlen, text)| crate::models::SearchHit {
                path: cand.path.to_string_lossy().to_string(),
                rel: cand.rel.clone(),
                name: cand.name.clone(),
                line,
                col,
                match_len: mlen,
                text,
            })
            .collect();
        (hits, file_total, true)
    });
    let mut hits: Vec<crate::models::SearchHit> = Vec::new();
    let mut scanned = 0usize;
    let mut files_matched = 0usize;
    let mut total_matches = 0usize;
    for (file_hits, file_total, was_scanned) in per_file {
        if was_scanned {
            scanned += 1;
        }
        if file_total > 0 {
            files_matched += 1;
            total_matches += file_total;
            for hit in file_hits {
                if hits.len() < max_results {
                    hits.push(hit);
                }
            }
        }
    }
    let truncated = total_matches > hits.len();
    Ok(crate::models::SearchResult {
        hits,
        files_scanned: scanned,
        files_matched,
        total_matches,
        truncated,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

pub fn replace_preview_sync(
    request: &crate::models::ReplaceRequest,
) -> Result<crate::models::ReplacePreview, String> {
    let options = &request.options;
    let q = compile_query(&options.query, options.case_sensitive, options.whole_word, options.regex)?;
    let roots = canonical_roots();
    let cands = filtered_candidates(options)?;
    let per_file: Vec<Option<crate::models::ReplaceFilePreview>> = parallel_scan(&cands, |cand| {
        let content = read_candidate(&cand.path, &roots)?;
        let (hits, _) = find_matches(&content, &q, 3);
        let file_total = q.re.find_iter(&content).count();
        if file_total == 0 {
            return None;
        }
        let lines: Vec<&str> = content.lines().collect();
        let samples = hits
            .iter()
            .map(|(line, _, _, _)| {
                let before = lines.get(line - 1).copied().unwrap_or("");
                let after = q.re.replace_all(before, request.replacement.as_str()).to_string();
                crate::models::ReplaceSample {
                    line: *line,
                    before: before.trim().chars().take(240).collect(),
                    after: after.trim().chars().take(240).collect(),
                }
            })
            .collect();
        Some(crate::models::ReplaceFilePreview {
            path: cand.path.to_string_lossy().to_string(),
            rel: cand.rel.clone(),
            name: cand.name.clone(),
            matches: file_total,
            hash: content_hash(&content),
            samples,
        })
    });
    let scanned = cands.len();
    let mut files: Vec<_> = per_file.into_iter().flatten().collect();
    let total: usize = files.iter().map(|f| f.matches).sum();
    let truncated = files.len() > 200;
    files.truncate(200);
    Ok(crate::models::ReplacePreview {
        total_matches: total,
        files_scanned: scanned,
        truncated,
        files,
    })
}

pub fn replace_apply_sync(
    request: &crate::models::ReplaceRequest,
    targets: &[crate::models::ReplaceApplyFile],
) -> Result<Vec<crate::models::ReplaceFileResult>, String> {
    let options = &request.options;
    let q = compile_query(&options.query, options.case_sensitive, options.whole_word, options.regex)?;
    let mut results = Vec::new();
    for target in targets {
        let rel = PathBuf::from(&target.path)
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .unwrap_or_else(|| target.path.clone());
        let result = (|| -> Result<usize, String> {
            let content = read_allowed(&target.path)?;
            if content_hash(&content) != target.hash {
                return Err("This file changed since the preview — search again, then replace.".into());
            }
            let count = q.re.find_iter(&content).count();
            if count == 0 {
                return Ok(0);
            }
            let replaced = q.re.replace_all(&content, request.replacement.as_str()).to_string();
            let canon = fs::canonicalize(&target.path).map_err(|e| e.to_string())?;
            paths::atomic_write(&canon, replaced.as_bytes())?;
            Ok(count)
        })();
        match result {
            Ok(n) => results.push(crate::models::ReplaceFileResult {
                path: target.path.clone(),
                rel,
                replaced: n,
                ok: true,
                error: None,
            }),
            Err(e) => results.push(crate::models::ReplaceFileResult {
                path: target.path.clone(),
                rel,
                replaced: 0,
                ok: false,
                error: Some(e),
            }),
        }
    }
    Ok(results)
}

#[tauri::command]
pub async fn search_workspace(
    options: crate::models::SearchOptions,
) -> Result<crate::models::SearchResult, String> {
    tauri::async_runtime::spawn_blocking(move || search_workspace_sync(&options))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn replace_preview(
    request: crate::models::ReplaceRequest,
) -> Result<crate::models::ReplacePreview, String> {
    tauri::async_runtime::spawn_blocking(move || replace_preview_sync(&request))
        .await
        .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn replace_apply(
    request: crate::models::ReplaceRequest,
    files: Vec<crate::models::ReplaceApplyFile>,
) -> Result<Vec<crate::models::ReplaceFileResult>, String> {
    tauri::async_runtime::spawn_blocking(move || replace_apply_sync(&request, &files))
        .await
        .map_err(|e| e.to_string())?
}
