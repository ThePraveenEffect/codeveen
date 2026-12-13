// Graph service — Obsidian's idea applied to code: files, notes and
// threads are nodes; imports, [[wikilinks]] and thread mentions are
// edges. Built from the real files on disk every time it is asked for.
use crate::bridge;
use crate::models::{GraphData, GraphEdge, GraphNode};
use crate::paths;
use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, PathBuf};

/// Extract raw import specs from source text (TS/JS, Rust, Python).
pub fn parse_imports(content: &str, ext: &str) -> Vec<String> {
    let mut out = Vec::new();
    for line in content.lines() {
        let t = line.trim();
        match ext {
            "ts" | "tsx" | "js" | "jsx" => {
                for marker in ["from \"", "from '", "import \"", "import '", "require(\"", "require('"] {
                    if let Some(idx) = t.find(marker) {
                        let rest = &t[idx + marker.len()..];
                        let end = rest.find(['"', '\'']).unwrap_or(rest.len());
                        out.push(rest[..end].to_string());
                    }
                }
            }
            "rs" => {
                if let Some(rest) = t.strip_prefix("mod ") {
                    let name: String = rest.chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
                    if !name.is_empty() {
                        out.push(format!("mod:{name}"));
                    }
                }
                if let Some(rest) = t.strip_prefix("use crate::") {
                    let name: String = rest.chars().take_while(|c| c.is_alphanumeric() || *c == '_').collect();
                    if !name.is_empty() {
                        out.push(format!("mod:{name}"));
                    }
                }
            }
            "py" => {
                if let Some(rest) = t.strip_prefix("from ") {
                    let name: String = rest.chars().take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '.').collect();
                    if !name.is_empty() {
                        out.push(name.replace('.', "/"));
                    }
                } else if let Some(rest) = t.strip_prefix("import ") {
                    let name: String = rest.chars().take_while(|c| c.is_alphanumeric() || *c == '_' || *c == '.').collect();
                    if !name.is_empty() {
                        out.push(name.replace('.', "/"));
                    }
                }
            }
            _ => {}
        }
    }
    out
}

/// [[wikilink]] targets in markdown.
pub fn parse_wikilinks(content: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut rest = content;
    while let Some(start) = rest.find("[[") {
        let after = &rest[start + 2..];
        if let Some(end) = after.find("]]") {
            let target = after[..end].split('|').next().unwrap_or("").trim();
            if !target.is_empty() {
                out.push(target.to_string());
            }
            rest = &after[end + 2..];
        } else {
            break;
        }
    }
    out
}

fn normalize_rel(from_rel: &str, spec: &str) -> String {
    let mut parts: Vec<String> = from_rel
        .rsplit_once('/')
        .map(|(dir, _)| dir.split('/').map(|s| s.to_string()).collect())
        .unwrap_or_default();
    for comp in PathBuf::from(spec).components() {
        match comp {
            Component::CurDir => {}
            Component::ParentDir => {
                parts.pop();
            }
            Component::Normal(c) => parts.push(c.to_string_lossy().to_string()),
            _ => {}
        }
    }
    parts.join("/")
}

/// Extensions tried for a relative import that has no extension.
/// Kept in one place: a missing entry here silently drops that file type
/// out of the graph (a .go or .mjs import just vanished as an island).
const RELATIVE_EXTS: &[&str] = &[
    "ts", "tsx", "js", "jsx", "mjs", "cjs", "mts", "cts", "rs", "py", "go", "rb", "java", "kt",
    "swift", "cs", "cpp", "c", "h", "hpp", "scala", "ex", "exs", "php", "lua", "vue", "svelte",
    "css", "scss", "less", "json", "toml", "yaml", "yml", "md", "sql", "proto",
];

/// Index files tried when the spec points at a directory.
fn index_names() -> Vec<String> {
    RELATIVE_EXTS
        .iter()
        .filter(|e| ["ts", "tsx", "js", "jsx", "mjs", "cjs", "rs", "py", "go", "vue", "svelte"].contains(e))
        .map(|e| format!("index.{e}"))
        .chain(std::iter::once("mod.rs".to_string()))
        .collect()
}

fn resolve_import(spec: &str, from_rel: &str, file_set: &HashSet<String>, by_stem: &HashMap<String, String>) -> Option<String> {
    if let Some(name) = spec.strip_prefix("mod:") {
        // Rust module: same-dir <name>.rs or <name>/mod.rs, else stem match.
        let dir = from_rel.rsplit_once('/').map(|(d, _)| d).unwrap_or("");
        for cand in [
            format!("{dir}/{name}.rs"),
            format!("{dir}/{name}/mod.rs"),
            format!("{name}.rs"),
        ] {
            let cand = cand.trim_start_matches('/').to_string();
            if file_set.contains(&cand) {
                return Some(cand);
            }
        }
        return by_stem.get(name).cloned();
    }
    if spec.starts_with('.') {
        let base = normalize_rel(from_rel, spec);
        // An explicit extension is honoured as written ("../x/y.mjs").
        if let Some(ext) = base.rsplit('/').next().and_then(|n| n.rsplit_once('.')).map(|(_, e)| e.to_string()) {
            if !ext.is_empty() && RELATIVE_EXTS.contains(&ext.as_str()) && file_set.contains(&base) {
                return Some(base);
            }
        }
        let mut candidates = vec![base.clone()];
        for ext in RELATIVE_EXTS {
            candidates.push(format!("{base}.{ext}"));
        }
        for name in index_names() {
            candidates.push(format!("{base}/{name}"));
        }
        for cand in candidates {
            if file_set.contains(&cand) {
                return Some(cand);
            }
        }
        return None;
    }
    // Bare spec: match by path suffix or stem (e.g. "src/App" or "App").
    let stem = spec.rsplit('/').next().unwrap_or(spec);
    // Prefer a file whose path ENDS with the spec ("src/App" -> src/App.tsx)
    // before falling back to the loose stem index, which collides when ten
    // packages each ship an index.ts.
    let suffix = strip_ext(spec);
    if let Some(hit) = file_set
        .iter()
        .filter(|f| strip_ext(f).ends_with(&format!("/{suffix}")) || strip_ext(f).ends_with(&format!("/{suffix}/index")))
        .min_by_key(|f| f.len())
    {
        return Some(hit.clone());
    }
    by_stem.get(stem).cloned()
}

fn strip_ext(name: &str) -> String {
    name.rsplit_once('.').map(|(s, _)| s.to_string()).unwrap_or_else(|| name.to_string())
}

fn stem_of(name: &str) -> String {
    name.rsplit_once('.')
        .map(|(s, _)| s.to_string())
        .unwrap_or_else(|| name.to_string())
}

pub fn graph_data_sync() -> GraphData {
    let files = crate::files::list_project_files_sync();
    let notes = crate::files::list_notes_sync();
    let mut nodes: Vec<GraphNode> = Vec::new();
    let mut edges: Vec<GraphEdge> = Vec::new();
    let mut seen_edges: HashSet<(String, String, String)> = HashSet::new();
    let mut push_edge = |src: &str, dst: &str, kind: &str, edges: &mut Vec<GraphEdge>| {
        if src != dst && seen_edges.insert((src.into(), dst.into(), kind.into())) {
            edges.push(GraphEdge {
                src: src.into(),
                dst: dst.into(),
                kind: kind.into(),
            });
        }
    };

    let file_set: HashSet<String> = files.iter().map(|f| f.rel.clone()).collect();
    let mut by_stem: HashMap<String, String> = HashMap::new();
    for f in &files {
        by_stem.entry(stem_of(&f.name)).or_insert_with(|| f.rel.clone());
    }
    let mut note_by_stem: HashMap<String, String> = HashMap::new();
    for n in &notes {
        note_by_stem.entry(stem_of(&n.name)).or_insert_with(|| n.rel.clone());
    }

    // File nodes + import edges (cap content reads to keep it fast).
    for f in files.iter().take(250) {
        nodes.push(GraphNode {
            id: format!("file:{}", f.rel),
            kind: "file".into(),
            label: f.name.clone(),
            path: Some(f.path.clone()),
            thread_id: None,
        });
        if f.size <= 200_000 && matches!(f.ext.as_str(), "ts" | "tsx" | "js" | "jsx" | "rs" | "py") {
            if let Ok(content) = fs::read_to_string(&f.path) {
                for spec in parse_imports(&content, &f.ext) {
                    if let Some(dst_rel) = resolve_import(&spec, &f.rel, &file_set, &by_stem) {
                        push_edge(
                            &format!("file:{}", f.rel),
                            &format!("file:{dst_rel}"),
                            "imports",
                            &mut edges,
                        );
                    }
                }
            }
        }
    }

    // Note nodes + wikilink edges.
    for n in notes.iter().take(60) {
        nodes.push(GraphNode {
            id: format!("note:{}", n.rel),
            kind: "note".into(),
            label: stem_of(&n.name),
            path: Some(n.path.clone()),
            thread_id: None,
        });
        if n.size <= 200_000 {
            if let Ok(content) = fs::read_to_string(&n.path) {
                for target in parse_wikilinks(&content) {
                    let stem = stem_of(target.rsplit('/').next().unwrap_or(&target));
                    if let Some(dst_rel) = note_by_stem.get(&stem) {
                        push_edge(&format!("note:{}", n.rel), &format!("note:{dst_rel}"), "links", &mut edges);
                    } else if let Some(dst_rel) = by_stem.get(&stem) {
                        push_edge(&format!("note:{}", n.rel), &format!("file:{dst_rel}"), "links", &mut edges);
                    }
                }
            }
        }
    }

    // Thread nodes (roots) + mention edges to files named in the text.
    let messages = bridge::collect_messages();
    let mut roots: Vec<&crate::models::BridgeMessage> = Vec::new();
    let mut seen_roots: HashSet<String> = HashSet::new();
    for m in &messages {
        let root = m.thread_root.clone().unwrap_or_else(|| m.id.clone());
        if seen_roots.insert(root.clone()) {
            roots.push(m);
        }
        if roots.len() >= 40 {
            break;
        }
    }
    let basenames: Vec<(&String, &String)> = files
        .iter()
        .map(|f| (&f.name, &f.rel))
        .collect();
    for m in roots {
        let root = m.thread_root.clone().unwrap_or_else(|| m.id.clone());
        let title: String = m.text.lines().next().unwrap_or("thread").chars().take(40).collect();
        nodes.push(GraphNode {
            id: format!("thread:{root}"),
            kind: "thread".into(),
            label: title,
            path: None,
            thread_id: Some(root.clone()),
        });
        let haystack = format!("{} {}", m.text, m.reply.clone().unwrap_or_default());
        let mut linked = 0;
        for (name, rel) in &basenames {
            if linked >= 5 {
                break;
            }
            if name.len() >= 5 && haystack.contains(name.as_str()) {
                push_edge(&format!("thread:{root}"), &format!("file:{rel}"), "mentions", &mut edges);
                linked += 1;
            }
        }
    }

    // Project node + drawing nodes (Stage 2): drawings belong to the
    // project; threads that name a drawing link to it.
    let root = paths::project_root();
    let project_label = root.file_name().map(|n| n.to_string_lossy().to_string()).unwrap_or_else(|| "project".into());
    nodes.push(GraphNode {
        id: "project:root".into(),
        kind: "project".into(),
        label: project_label,
        path: Some(root.to_string_lossy().to_string()),
        thread_id: None,
    });
    let drawings = crate::drawings::list_drawings_sync();
    for d in &drawings {
        nodes.push(GraphNode {
            id: format!("drawing:{}", d.name),
            kind: "drawing".into(),
            label: d.name.clone(),
            path: Some(d.path.clone()),
            thread_id: None,
        });
        push_edge("project:root", &format!("drawing:{}", d.name), "contains", &mut edges);
    }
    // Thread -> drawing mention edges.
    for m in bridge::collect_messages().iter().take(80) {
        let root_id = m.thread_root.clone().unwrap_or_else(|| m.id.clone());
        let haystack = format!("{} {}", m.text, m.reply.clone().unwrap_or_default()).to_lowercase();
        for d in &drawings {
            if d.name.len() >= 4 && haystack.contains(&d.name.to_lowercase()) {
                push_edge(&format!("thread:{root_id}"), &format!("drawing:{}", d.name), "mentions", &mut edges);
            }
        }
    }
    // Memory nodes (Context & Long-Term Memory) connected to files, threads, and project root.
    let memories = crate::memory::list_memories_sync(Some(&root.to_string_lossy()), None, None);
    for mem in memories.iter().take(40) {
        let mid = format!("memory:{}", mem.id);
        nodes.push(GraphNode {
            id: mid.clone(),
            kind: "note".into(),
            label: format!("[{}] {}", mem.kind, mem.title),
            path: Some(root.join(".codeveen/memory.json").to_string_lossy().to_string()),
            thread_id: mem.threads.first().cloned(),
        });
        push_edge("project:root", &mid, "remembers", &mut edges);
        for f in &mem.files {
            push_edge(&mid, &format!("file:{f}"), "links", &mut edges);
        }
        for t in &mem.threads {
            push_edge(&mid, &format!("thread:{t}"), "context", &mut edges);
        }
    }
    GraphData { nodes, edges }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_ts_imports() {
        let src = "import { x } from \"./util\";\nimport React from 'react';\nconst y = require(\"../lib/a\");";
        let specs = parse_imports(src, "ts");
        assert!(specs.contains(&"./util".to_string()));
        assert!(specs.contains(&"react".to_string()));
        assert!(specs.contains(&"../lib/a".to_string()));
    }

    #[test]
    fn parses_rust_mods() {
        let src = "mod bridge;\nuse crate::models::Provider;\nuse std::fs;";
        let specs = parse_imports(src, "rs");
        assert!(specs.contains(&"mod:bridge".to_string()));
        assert!(specs.contains(&"mod:models".to_string()));
    }

    #[test]
    fn parses_wikilinks() {
        let md = "See [[Build Pipeline]] and [[HLD|the HLD]].";
        assert_eq!(parse_wikilinks(md), vec!["Build Pipeline", "HLD"]);
    }

    #[test]
    fn resolves_imports_that_used_to_be_islands() {
        let files: HashSet<String> = [
            "app/src/App.tsx",
            "app/src/widget.mjs",
            "app/src/theme.css",
            "app/cmd/main.go",
            "app/src/features/index.ts",
        ]
        .iter()
        .map(|s| s.to_string())
        .collect();
        let by_stem = HashMap::new();
        for (spec, want) in [
            ("./widget.mjs", "app/src/widget.mjs"),
            ("./theme.css", "app/src/theme.css"),
            ("../cmd/main.go", "app/cmd/main.go"),
            ("./features", "app/src/features/index.ts"),
        ] {
            assert_eq!(
                resolve_import(spec, "app/src/App.tsx", &files, &by_stem),
                Some(want.to_string()),
                "spec {spec}"
            );
        }
    }

    #[test]
    fn bare_spec_prefers_the_matching_path_over_a_colliding_stem() {
        let files: HashSet<String> = ["a/index.ts", "b/index.ts", "pkg/src/Client.ts"]
            .iter()
            .map(|s| s.to_string())
            .collect();
        let mut by_stem = HashMap::new();
        by_stem.insert("index".to_string(), "a/index.ts".to_string());
        by_stem.insert("Client".to_string(), "pkg/src/Client.ts".to_string());
        assert_eq!(
            resolve_import("pkg/src/Client", "x.ts", &files, &by_stem),
            Some("pkg/src/Client.ts".to_string())
        );
    }

    #[test]
    fn resolves_relative_import() {
        let mut set = HashSet::new();
        set.insert("desktop/app/src/App.tsx".to_string());
        set.insert("desktop/app/src/util.ts".to_string());
        let by_stem = HashMap::new();
        let got = resolve_import("./util", "desktop/app/src/App.tsx", &set, &by_stem);
        assert_eq!(got, Some("desktop/app/src/util.ts".to_string()));
    }
}

#[tauri::command]
pub async fn graph_data() -> GraphData {
    tauri::async_runtime::spawn_blocking(graph_data_sync).await.unwrap_or(GraphData { nodes: vec![], edges: vec![] })
}
