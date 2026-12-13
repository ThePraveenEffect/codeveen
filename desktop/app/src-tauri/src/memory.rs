// Context Memory & Long-Term Memory service.
// Stores structured memories in <workspace>/.codeveen/memory.json, connects them
// to files, threads, and tags, and syncs a human-readable summary to CODEVEEN.md
// so both humans and any AI provider share durable project context.
use crate::paths;
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MemoryItem {
    pub id: String,
    /// "decision" | "fact" | "pitfall" | "task" | "handoff"
    pub kind: String,
    /// "context" (active working context) | "long-term" (durable project memory)
    pub scope: String,
    pub title: String,
    pub content: String,
    #[serde(default)]
    pub pinned: bool,
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default)]
    pub threads: Vec<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub source: String,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct MemoryStore {
    version: u32,
    items: Vec<MemoryItem>,
}

fn memory_file(cwd: &Path) -> PathBuf {
    cwd.join(".codeveen").join("memory.json")
}

fn resolve_cwd(cwd: Option<&str>) -> PathBuf {
    match cwd.map(|s| s.trim()).filter(|s| !s.is_empty()) {
        Some(c) if Path::new(c).is_dir() => PathBuf::from(c),
        _ => paths::project_root(),
    }
}

fn load_store(cwd: &Path) -> MemoryStore {
    let p = memory_file(cwd);
    fs::read_to_string(&p)
        .ok()
        .and_then(|raw| serde_json::from_str::<MemoryStore>(&raw).ok())
        .unwrap_or_else(|| MemoryStore {
            version: 1,
            items: Vec::new(),
        })
}

fn save_store(cwd: &Path, store: &MemoryStore) -> Result<(), String> {
    let dir = cwd.join(".codeveen");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let body = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    fs::write(memory_file(cwd), body).map_err(|e| e.to_string())?;
    let _ = sync_codeveen_md(cwd, store);
    Ok(())
}

/// Keep a lightweight auto-synced block at the bottom of CODEVEEN.md
/// when CODEVEEN.md already exists (or create on first pinned long-term memory).
fn sync_codeveen_md(cwd: &Path, store: &MemoryStore) -> Result<(), String> {
    let pinned_lt: Vec<&MemoryItem> = store
        .items
        .iter()
        .filter(|m| m.scope == "long-term" || m.pinned)
        .take(25)
        .collect();
    if pinned_lt.is_empty() {
        return Ok(());
    }
    let md_path = cwd.join("CODEVEEN.md");
    let start_marker = "<!-- codeveen:memory:start -->";
    let end_marker = "<!-- codeveen:memory:end -->";

    let mut block = String::from(start_marker);
    block.push_str("\n## Synced Long-Term Memory\n");
    for m in pinned_lt {
        let links = if m.files.is_empty() {
            String::new()
        } else {
            format!(" ({})", m.files.join(", "))
        };
        block.push_str(&format!(
            "- **[{}]** {}: {}{}\n",
            m.kind,
            m.title.trim(),
            m.content.trim().replace('\n', " "),
            links
        ));
    }
    block.push_str(end_marker);

    let existing = fs::read_to_string(&md_path).unwrap_or_else(|_| {
        "# CODEVEEN.md — Project Memory\n\n## Architecture & Conventions\n-\n".into()
    });
    let next = if let (Some(a), Some(b)) = (existing.find(start_marker), existing.find(end_marker)) {
        if b > a {
            format!(
                "{}{}{}",
                &existing[..a],
                block,
                &existing[b + end_marker.len()..]
            )
        } else {
            format!("{}\n\n{}\n", existing.trim_end(), block)
        }
    } else {
        format!("{}\n\n{}\n", existing.trim_end(), block)
    };
    fs::write(md_path, next).map_err(|e| e.to_string())
}

pub fn list_memories_sync(
    cwd: Option<&str>,
    scope: Option<&str>,
    query: Option<&str>,
) -> Vec<MemoryItem> {
    let root = resolve_cwd(cwd);
    let store = load_store(&root);
    let q = query.unwrap_or("").trim().to_lowercase();
    let sc = scope.unwrap_or("").trim().to_lowercase();
    let mut items: Vec<MemoryItem> = store
        .items
        .into_iter()
        .filter(|m| {
            if !sc.is_empty() && sc != "all" && m.scope.to_lowercase() != sc {
                return false;
            }
            if q.is_empty() {
                return true;
            }
            m.title.to_lowercase().contains(&q)
                || m.content.to_lowercase().contains(&q)
                || m.kind.to_lowercase().contains(&q)
                || m.tags.iter().any(|t| t.to_lowercase().contains(&q))
                || m.files.iter().any(|f| f.to_lowercase().contains(&q))
        })
        .collect();
    items.sort_by(|a, b| {
        b.pinned
            .cmp(&a.pinned)
            .then_with(|| b.updated_at.cmp(&a.updated_at))
    });
    items
}

pub fn upsert_memory_sync(
    cwd: Option<&str>,
    id: Option<String>,
    kind: String,
    scope: String,
    title: String,
    content: String,
    pinned: bool,
    files: Vec<String>,
    threads: Vec<String>,
    tags: Vec<String>,
    source: String,
) -> Result<MemoryItem, String> {
    let title = title.trim().to_string();
    let content = content.trim().to_string();
    if title.is_empty() || content.is_empty() {
        return Err("memory title and content are required".into());
    }
    let kind = match kind.trim().to_lowercase().as_str() {
        "decision" | "fact" | "pitfall" | "task" | "handoff" => kind.trim().to_lowercase(),
        _ => "fact".into(),
    };
    let scope = match scope.trim().to_lowercase().as_str() {
        "context" | "long-term" => scope.trim().to_lowercase(),
        _ => "long-term".into(),
    };
    let root = resolve_cwd(cwd);
    let mut store = load_store(&root);
    store.version = 1;
    let (_, now) = crate::timeutil::now_stamp();

    let clean_vec = |v: Vec<String>| -> Vec<String> {
        let mut out = Vec::new();
        for s in v {
            let t = s.trim().to_string();
            if !t.is_empty() && !out.contains(&t) {
                out.push(t);
            }
        }
        out
    };
    let files = clean_vec(files);
    let threads = clean_vec(threads);
    let tags = clean_vec(tags);

    if let Some(existing_id) = id.filter(|s| !s.trim().is_empty()) {
        if let Some(pos) = store.items.iter().position(|m| m.id == existing_id) {
            let created = store.items[pos].created_at.clone();
            let item = MemoryItem {
                id: existing_id,
                kind,
                scope,
                title,
                content,
                pinned,
                files,
                threads,
                tags,
                source: if source.is_empty() {
                    store.items[pos].source.clone()
                } else {
                    source
                },
                created_at: created,
                updated_at: now,
            };
            store.items[pos] = item.clone();
            save_store(&root, &store)?;
            return Ok(item);
        }
    }

    let item = MemoryItem {
        id: format!("mem-{}", crate::timeutil::new_id()),
        kind,
        scope,
        title,
        content,
        pinned,
        files,
        threads,
        tags,
        source: if source.is_empty() { "user".into() } else { source },
        created_at: now.clone(),
        updated_at: now,
    };
    store.items.push(item.clone());
    save_store(&root, &store)?;
    Ok(item)
}

pub fn delete_memory_sync(cwd: Option<&str>, id: &str) -> Result<bool, String> {
    let root = resolve_cwd(cwd);
    let mut store = load_store(&root);
    let before = store.items.len();
    store.items.retain(|m| m.id != id);
    let removed = store.items.len() != before;
    if removed {
        save_store(&root, &store)?;
    }
    Ok(removed)
}

/// Build concise context + long-term memory block injected into provider runs.
/// Prioritizes: (1) latest handoff for this thread, (2) pinned long-term items,
/// (3) active context memories or items linked to this thread, (4) CODEVEEN.md header.
pub fn memory_prompt_context(cwd: &Path, thread_root: Option<&str>) -> String {
    let store = load_store(cwd);
    let mut selected: Vec<&MemoryItem> = Vec::new();
    let tr = thread_root.unwrap_or("");

    // 1. Thread-linked handoffs & context items first
    for m in store.items.iter().rev() {
        if !tr.is_empty() && m.threads.iter().any(|t| t == tr) {
            selected.push(m);
        }
    }
    // 2. Pinned long-term memories & pitfalls
    for m in &store.items {
        if (m.pinned || m.kind == "pitfall" || m.scope == "context")
            && !selected.iter().any(|x| x.id == m.id)
        {
            selected.push(m);
        }
    }
    // 3. Remaining recent long-term decisions/facts up to cap
    for m in store.items.iter().rev() {
        if selected.len() >= 12 {
            break;
        }
        if !selected.iter().any(|x| x.id == m.id) {
            selected.push(m);
        }
    }

    let mut out = String::new();
    if !selected.is_empty() {
        out.push_str("CodeVeen Project Memory (shared across providers — use `codeveen_memory` tool to update):\n");
        for m in selected.into_iter().take(12) {
            let scope_tag = if m.scope == "context" { "ctx" } else { "ltm" };
            let files_str = if m.files.is_empty() {
                String::new()
            } else {
                format!(" [files: {}]", m.files.join(", "))
            };
            let snippet: String = m.content.trim().chars().take(280).collect();
            out.push_str(&format!(
                "- ({scope_tag}/{}) {}: {}{}\n",
                m.kind,
                m.title.trim(),
                snippet.replace('\n', " "),
                files_str
            ));
        }
    }

    // Also include top portion of CODEVEEN.md if user wrote custom rules there
    if let Ok(md) = fs::read_to_string(cwd.join("CODEVEEN.md")) {
        let trimmed = md.trim();
        if !trimmed.is_empty() {
            let clean = trimmed
                .split("<!-- codeveen:memory:start -->")
                .next()
                .unwrap_or(trimmed)
                .trim();
            if !clean.is_empty() && clean.len() > 40 {
                if !out.is_empty() {
                    out.push('\n');
                }
                out.push_str("CODEVEEN.md (workspace instructions):\n");
                let cap: String = clean.chars().take(1800).collect();
                out.push_str(&cap);
                out.push('\n');
            }
        }
    }
    out
}

#[tauri::command]
pub async fn memory_list(
    cwd: Option<String>,
    scope: Option<String>,
    query: Option<String>,
) -> Vec<MemoryItem> {
    tauri::async_runtime::spawn_blocking(move || {
        list_memories_sync(cwd.as_deref(), scope.as_deref(), query.as_deref())
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
pub async fn memory_upsert(
    cwd: Option<String>,
    id: Option<String>,
    kind: String,
    scope: String,
    title: String,
    content: String,
    pinned: Option<bool>,
    files: Option<Vec<String>>,
    threads: Option<Vec<String>>,
    tags: Option<Vec<String>>,
    source: Option<String>,
) -> Result<MemoryItem, String> {
    tauri::async_runtime::spawn_blocking(move || {
        upsert_memory_sync(
            cwd.as_deref(),
            id,
            kind,
            scope,
            title,
            content,
            pinned.unwrap_or(false),
            files.unwrap_or_default(),
            threads.unwrap_or_default(),
            tags.unwrap_or_default(),
            source.unwrap_or_else(|| "user".into()),
        )
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn memory_delete(cwd: Option<String>, id: String) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || delete_memory_sync(cwd.as_deref(), &id))
        .await
        .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn memory_roundtrip_and_prompt_injection() {
        let dir = std::env::temp_dir().join(format!("codeveen-mem-test-{}", crate::timeutil::new_id()));
        fs::create_dir_all(&dir).unwrap();
        let cwd = dir.to_string_lossy().to_string();

        let item = upsert_memory_sync(
            Some(&cwd),
            None,
            "decision".into(),
            "long-term".into(),
            "Use Dodo Payments".into(),
            "Activate license keys with 14-day offline grace.".into(),
            true,
            vec!["src/services/license.ts".into()],
            vec!["thread-1".into()],
            vec!["billing".into()],
            "user".into(),
        )
        .unwrap();

        let listed = list_memories_sync(Some(&cwd), Some("long-term"), Some("dodo"));
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].id, item.id);

        let ctx = memory_prompt_context(&dir, Some("thread-1"));
        assert!(ctx.contains("Use Dodo Payments"));
        assert!(ctx.contains("src/services/license.ts"));

        assert!(delete_memory_sync(Some(&cwd), &item.id).unwrap());
        assert!(list_memories_sync(Some(&cwd), None, None).is_empty());
        let _ = fs::remove_dir_all(&dir);
    }
}
