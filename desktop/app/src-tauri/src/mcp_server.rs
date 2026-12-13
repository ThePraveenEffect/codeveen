// Built-in CodeVeen MCP stdio server (`codeveen --mcp-server --cwd <dir>`).
// Exposes 7 crisp, focused tools so ANY provider (Claude Code, Codex, OpenCode,
// Antigravity, Gemini) can actually call CodeVeen's Search, Files, Graph,
// Whiteboard, Context/Long-Term Memory, and Verify/Handoff tools natively!
use serde_json::{json, Value};
use std::fs;
use std::io::{self, BufRead, Write};
use std::path::{Path, PathBuf};

fn safe_path(root: &Path, rel: &str) -> Result<PathBuf, String> {
    let p = Path::new(rel.trim());
    let joined = if p.is_absolute() {
        p.to_path_buf()
    } else {
        root.join(p)
    };
    let canon_root = root.canonicalize().unwrap_or_else(|_| root.to_path_buf());
    let candidate = if joined.exists() {
        joined.canonicalize().map_err(|e| e.to_string())?
    } else if let Some(parent) = joined.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        let cp = parent.canonicalize().map_err(|e| e.to_string())?;
        cp.join(joined.file_name().ok_or("invalid file path")?)
    } else {
        return Err("invalid file path".into());
    };
    if !candidate.starts_with(&canon_root) {
        return Err("path escapes workspace root".into());
    }
    if candidate
        .components()
        .any(|c| c.as_os_str() == ".git")
    {
        return Err("refusing direct modification inside .git".into());
    }
    Ok(candidate)
}

fn tool_definitions() -> Value {
    json!([
        {
            "name": "codeveen_search",
            "description": "Search workspace files for a text query or pattern and return matching file:line excerpts.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "query": { "type": "string", "description": "Search text" },
                    "max_hits": { "type": "integer", "description": "Max results (default 40)" }
                },
                "required": ["query"]
            }
        },
        {
            "name": "codeveen_read_file",
            "description": "Read a workspace file, optionally restricted to start_line..end_line (1-based).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string", "description": "Relative or absolute path inside workspace" },
                    "start_line": { "type": "integer" },
                    "end_line": { "type": "integer" }
                },
                "required": ["path"]
            }
        },
        {
            "name": "codeveen_write_file",
            "description": "Write or update a file inside the workspace (protected by CodeVeen safety guard).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "path": { "type": "string" },
                    "content": { "type": "string" }
                },
                "required": ["path", "content"]
            }
        },
        {
            "name": "codeveen_graph",
            "description": "Query the CodeVeen project graph (files, notes, threads, imports, and linked memories).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "filter": { "type": "string", "description": "Optional substring filter on node label/path" }
                }
            }
        },
        {
            "name": "codeveen_whiteboard",
            "description": "Read CodeVeen whiteboard boards (including AGENT: sticky notes) or add a sticky note / proof annotation.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "read", "add_note"] },
                    "board": { "type": "string", "description": "Board name (default: default)" },
                    "text": { "type": "string", "description": "Note text when action=add_note" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "codeveen_memory",
            "description": "Read or write CodeVeen Context Memory and Long-Term Memory (shared across all providers and synced to CODEVEEN.md).",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "save", "delete"] },
                    "scope": { "type": "string", "enum": ["context", "long-term", "all"] },
                    "query": { "type": "string" },
                    "id": { "type": "string" },
                    "kind": { "type": "string", "enum": ["decision", "fact", "pitfall", "task", "handoff"] },
                    "title": { "type": "string" },
                    "content": { "type": "string" },
                    "pinned": { "type": "boolean" },
                    "files": { "type": "array", "items": { "type": "string" } },
                    "tags": { "type": "array", "items": { "type": "string" } }
                },
                "required": ["action"]
            }
        },
        {
            "name": "codeveen_permission_prompt",
            "description": "Ask mode permission gate: surface a durable CodeVeen approval and block until the user allows or denies the proposed tool action.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "tool_name": { "type": "string", "description": "Provider tool name (e.g. Bash, Edit)" },
                    "description": { "type": "string", "description": "Human-readable summary of what Claude wants to do" },
                    "input": { "type": "object", "description": "Optional raw tool input JSON for audit" }
                },
                "required": ["tool_name", "description"]
            }
        },
        {
            "name": "codeveen_verify_handoff",
            "description": "Run a real test verification receipt (tests after last edit + real git diff) or write a cross-provider handoff packet.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["verify", "handoff"] },
                    "command": { "type": "string", "description": "Optional custom test command for verify" },
                    "from_provider": { "type": "string" },
                    "to_provider": { "type": "string" },
                    "task_summary": { "type": "string" },
                    "reason": { "type": "string" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "codeveen_engine_digest",
            "description": "Cloud Overnight Safety engine: write a 3-line morning digest (waiting / finished / failed). Part of CodeVeen Cloud paid engines; free to call locally for now while Cloud ships.",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        },
        {
            "name": "codeveen_engine_schedule",
            "description": "Night Shift engine: list/upsert schedule records for the headless daemon (codeveen-desktop --cloud-daemon). cron_hint is stored today; daemon uses interval ticks until cron matcher ships. BYOK on user hardware.",
            "inputSchema": {
                "type": "object",
                "properties": {
                    "action": { "type": "string", "enum": ["list", "status", "upsert"] },
                    "id": { "type": "string" },
                    "cron_hint": { "type": "string" },
                    "prompt": { "type": "string" },
                    "provider": { "type": "string" },
                    "enabled": { "type": "boolean" }
                },
                "required": ["action"]
            }
        },
        {
            "name": "codeveen_engine_skills_list",
            "description": "Skill Host engine: list installed / audited CodeVeen skills (SKILL.md packs under ~/.config/codeveen/skills).",
            "inputSchema": {
                "type": "object",
                "properties": {},
                "additionalProperties": false
            }
        }
    ])
}

fn search_dir_recursive(root: &Path, dir: &Path, query_lower: &str, max_hits: usize, hits: &mut Vec<String>) {
    if hits.len() >= max_hits {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        if hits.len() >= max_hits {
            return;
        }
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_string();
        if path.is_dir() {
            if matches!(name.as_str(), ".git" | "node_modules" | "target" | ".next" | "dist" | ".codeveen") {
                continue;
            }
            search_dir_recursive(root, &path, query_lower, max_hits, hits);
        } else if path.is_file() {
            let Ok(meta) = entry.metadata() else { continue };
            if meta.len() > 512 * 1024 {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&path) else { continue };
            let rel = path.strip_prefix(root).unwrap_or(&path).to_string_lossy().to_string();
            for (idx, line) in raw.lines().enumerate() {
                if line.to_lowercase().contains(query_lower) {
                    hits.push(format!("{rel}:{}: {}", idx + 1, line.trim().chars().take(180).collect::<String>()));
                    if hits.len() >= max_hits {
                        return;
                    }
                }
            }
        }
    }
}

#[derive(Clone)]
pub struct McpSession {
    pub cwd: PathBuf,
    pub run_id: Option<String>,
    pub thread_root: Option<String>,
}

fn handle_tool_call(session: &McpSession, name: &str, args: &Value) -> Result<String, String> {
    let cwd = &session.cwd;
    match name {
        "codeveen_permission_prompt" => {
            let tool = args.get("tool_name").and_then(|v| v.as_str()).unwrap_or("tool");
            let desc = args.get("description").and_then(|v| v.as_str()).unwrap_or("").trim();
            if desc.is_empty() {
                return Err("description is required".into());
            }
            let input = args.get("input").map(|v| v.to_string()).unwrap_or_default();
            let detail = if input.is_empty() {
                desc.to_string()
            } else {
                format!("{desc}\ninput: {input}")
            };
            let run_id = session
                .run_id
                .as_deref()
                .ok_or("permission prompt requires --run-id on the MCP server (internal)")?;
            crate::runs::mcp_permission_prompt_sync(
                run_id,
                session.thread_root.as_deref(),
                tool,
                &detail,
            )
        }
        "codeveen_search" => {
            let q = args.get("query").and_then(|v| v.as_str()).unwrap_or("").trim();
            if q.is_empty() {
                return Err("query is required".into());
            }
            let max_hits = args.get("max_hits").and_then(|v| v.as_u64()).unwrap_or(40).min(120) as usize;
            let mut hits = Vec::new();
            search_dir_recursive(cwd, cwd, &q.to_lowercase(), max_hits, &mut hits);
            if hits.is_empty() {
                Ok(format!("No matches for '{q}'"))
            } else {
                Ok(hits.join("\n"))
            }
        }
        "codeveen_read_file" => {
            let rel = args.get("path").and_then(|v| v.as_str()).ok_or("path is required")?;
            let path = safe_path(cwd, rel)?;
            let raw = fs::read_to_string(&path).map_err(|e| e.to_string())?;
            let lines: Vec<&str> = raw.lines().collect();
            let start = args.get("start_line").and_then(|v| v.as_u64()).unwrap_or(1).max(1) as usize;
            let end = args.get("end_line").and_then(|v| v.as_u64()).unwrap_or(lines.len() as u64) as usize;
            let slice = lines
                .iter()
                .enumerate()
                .skip(start.saturating_sub(1))
                .take(end.saturating_sub(start.saturating_sub(1)).min(400))
                .map(|(i, l)| format!("{:>5} | {l}", i + 1))
                .collect::<Vec<_>>()
                .join("\n");
            Ok(slice)
        }
        "codeveen_write_file" => {
            let rel = args.get("path").and_then(|v| v.as_str()).ok_or("path is required")?;
            let content = args.get("content").and_then(|v| v.as_str()).ok_or("content is required")?;
            if let Some(hit) = crate::safety::check_destructive_text(rel) {
                return Err(hit.reason);
            }
            let path = safe_path(cwd, rel)?;
            fs::write(&path, content).map_err(|e| e.to_string())?;
            Ok(format!("Wrote {} bytes to {}", content.len(), rel))
        }
        "codeveen_graph" => {
            let filter = args.get("filter").and_then(|v| v.as_str()).unwrap_or("").to_lowercase();
            let g = crate::graph::graph_data_sync();
            let nodes: Vec<_> = g
                .nodes
                .iter()
                .filter(|n| {
                    let p = n.path.as_deref().unwrap_or("");
                    filter.is_empty()
                        || n.label.to_lowercase().contains(&filter)
                        || p.to_lowercase().contains(&filter)
                })
                .take(80)
                .map(|n| json!({ "id": n.id, "kind": n.kind, "label": n.label, "path": n.path }))
                .collect();
            let mems = crate::memory::list_memories_sync(Some(&cwd.to_string_lossy()), None, if filter.is_empty() { None } else { Some(&filter) });
            Ok(serde_json::to_string_pretty(&json!({
                "total_nodes": g.nodes.len(),
                "total_edges": g.edges.len(),
                "nodes": nodes,
                "linked_memories": mems.len()
            }))
            .unwrap_or_else(|_| "{}".into()))
        }
        "codeveen_whiteboard" => {
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("list");
            let drawings_dir = cwd.join("drawings");
            let _ = fs::create_dir_all(&drawings_dir);
            match action {
                "list" => {
                    let mut names = Vec::new();
                    if let Ok(es) = fs::read_dir(&drawings_dir) {
                        for e in es.flatten() {
                            if e.path().extension().and_then(|x| x.to_str()) == Some("json") {
                                if let Some(s) = e.path().file_stem() {
                                    names.push(s.to_string_lossy().to_string());
                                }
                            }
                        }
                    }
                    Ok(serde_json::to_string_pretty(&names).unwrap_or_else(|_| "[]".into()))
                }
                "read" => {
                    let board = args.get("board").and_then(|v| v.as_str()).unwrap_or("default");
                    let p = drawings_dir.join(format!("{board}.json"));
                    let raw = fs::read_to_string(&p).map_err(|e| format!("could not read board {board}: {e}"))?;
                    Ok(raw.chars().take(12000).collect())
                }
                "add_note" => {
                    let board = args.get("board").and_then(|v| v.as_str()).unwrap_or("default");
                    let text = args.get("text").and_then(|v| v.as_str()).unwrap_or("").trim();
                    if text.is_empty() {
                        return Err("text is required for add_note".into());
                    }
                    let p = drawings_dir.join(format!("{board}.json"));
                    let mut doc: Value = fs::read_to_string(&p)
                        .ok()
                        .and_then(|s| serde_json::from_str(&s).ok())
                        .unwrap_or_else(|| json!({ "version": 2, "pages": [{ "id": "p1", "name": board, "nodes": [] }] }));
                    let note = json!({
                        "id": format!("note-{}", crate::timeutil::new_id()),
                        "type": "rect",
                        "sticky": true,
                        "name": "Agent Note",
                        "text": text,
                        "x": 120,
                        "y": 120,
                        "w": 260,
                        "h": 140,
                        "fill": "#2d2412",
                        "stroke": "#e45a3a"
                    });
                    if let Some(nodes) = doc
                        .get_mut("pages")
                        .and_then(|p| p.get_mut(0))
                        .and_then(|p| p.get_mut("nodes"))
                        .and_then(|n| n.as_array_mut())
                    {
                        nodes.push(note);
                    }
                    fs::write(&p, serde_json::to_string_pretty(&doc).unwrap_or_else(|_| "{}".into()))
                        .map_err(|e| e.to_string())?;
                    Ok(format!("Added note to whiteboard '{board}'"))
                }
                _ => Err(format!("unknown whiteboard action: {action}")),
            }
        }
        "codeveen_memory" => {
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("list");
            let cwd_s = cwd.to_string_lossy().to_string();
            match action {
                "list" => {
                    let scope = args.get("scope").and_then(|v| v.as_str());
                    let query = args.get("query").and_then(|v| v.as_str());
                    let items = crate::memory::list_memories_sync(Some(&cwd_s), scope, query);
                    Ok(serde_json::to_string_pretty(&items).unwrap_or_else(|_| "[]".into()))
                }
                "save" => {
                    let item = crate::memory::upsert_memory_sync(
                        Some(&cwd_s),
                        args.get("id").and_then(|v| v.as_str()).map(|s| s.to_string()),
                        args.get("kind").and_then(|v| v.as_str()).unwrap_or("fact").into(),
                        args.get("scope").and_then(|v| v.as_str()).unwrap_or("long-term").into(),
                        args.get("title").and_then(|v| v.as_str()).unwrap_or("").into(),
                        args.get("content").and_then(|v| v.as_str()).unwrap_or("").into(),
                        args.get("pinned").and_then(|v| v.as_bool()).unwrap_or(false),
                        args.get("files")
                            .and_then(|v| v.as_array())
                            .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                            .unwrap_or_default(),
                        vec![],
                        args.get("tags")
                            .and_then(|v| v.as_array())
                            .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                            .unwrap_or_default(),
                        "agent".into(),
                    )?;
                    Ok(serde_json::to_string_pretty(&item).unwrap_or_else(|_| "{}".into()))
                }
                "delete" => {
                    let id = args.get("id").and_then(|v| v.as_str()).ok_or("id is required")?;
                    let ok = crate::memory::delete_memory_sync(Some(&cwd_s), id)?;
                    Ok(format!("deleted={ok}"))
                }
                _ => Err(format!("unknown memory action: {action}")),
            }
        }
        "codeveen_verify_handoff" => {
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("verify");
            match action {
                "verify" => {
                    let cmd = args.get("command").and_then(|v| v.as_str());
                    let r = crate::safety::run_verify_receipt_sync(cwd, cmd);
                    Ok(serde_json::to_string_pretty(&r).unwrap_or_else(|_| "{}".into()))
                }
                "handoff" => {
                    let pkt = crate::safety::create_handoff_sync(
                        cwd,
                        "",
                        args.get("from_provider").and_then(|v| v.as_str()).unwrap_or("agent"),
                        args.get("to_provider").and_then(|v| v.as_str()).unwrap_or("next-provider"),
                        args.get("task_summary").and_then(|v| v.as_str()).unwrap_or(""),
                        "",
                        args.get("reason").and_then(|v| v.as_str()).unwrap_or("manual_handoff"),
                    )?;
                    Ok(serde_json::to_string_pretty(&pkt).unwrap_or_else(|_| "{}".into()))
                }
                _ => Err(format!("unknown verify_handoff action: {action}")),
            }
        }
        "codeveen_engine_digest" => {
            let p = crate::cloud_daemon::write_morning_digest(cwd)?;
            Ok(format!("digest_written={}", p.display()))
        }
        "codeveen_engine_schedule" => {
            let action = args.get("action").and_then(|v| v.as_str()).unwrap_or("list");
            let cwd_s = Some(cwd.to_string_lossy().to_string());
            match action {
                "list" => {
                    let jobs = crate::cloud_daemon::cloud_list_schedules(cwd_s)?;
                    Ok(serde_json::to_string_pretty(&jobs).unwrap_or_else(|_| "[]".into()))
                }
                "status" => {
                    let st = crate::cloud_daemon::cloud_daemon_status(cwd_s)?;
                    Ok(serde_json::to_string_pretty(&st).unwrap_or_else(|_| "{}".into()))
                }
                "upsert" => {
                    let id = args.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string();
                    let cron = args.get("cron_hint").and_then(|v| v.as_str()).unwrap_or("0 9 * * *").to_string();
                    let prompt = args.get("prompt").and_then(|v| v.as_str()).unwrap_or("Write morning digest.").to_string();
                    let provider = args.get("provider").and_then(|v| v.as_str()).map(|s| s.to_string());
                    let enabled = args.get("enabled").and_then(|v| v.as_bool());
                    let job = crate::cloud_daemon::cloud_upsert_schedule(cwd_s, id, cron, prompt, provider, enabled)?;
                    Ok(serde_json::to_string_pretty(&job).unwrap_or_else(|_| "{}".into()))
                }
                _ => Err(format!("unknown schedule action: {action}")),
            }
        }
        "codeveen_engine_skills_list" => {
            let skills = crate::skills::list_skills_sync();
            Ok(serde_json::to_string_pretty(&skills).unwrap_or_else(|_| "[]".into()))
        }
        _ => Err(format!("unknown tool: {name}")),
    }
}

/// Entrypoint when invoked as `codeveen-desktop --mcp-server --cwd <dir> [--run-id …]`.
pub fn run_stdio_server(session: McpSession) {
    let stdin = io::stdin();
    let mut stdout = io::stdout();
    for line in stdin.lock().lines().map_while(Result::ok) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(req) = serde_json::from_str::<Value>(trimmed) else {
            continue;
        };
        let method = req.get("method").and_then(|m| m.as_str()).unwrap_or("");
        let id = req.get("id").cloned();
        // Notifications have no id -> no response
        let Some(id_val) = id else { continue };

        let resp = match method {
            "initialize" => json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": {
                    "protocolVersion": "2024-11-05",
                    "capabilities": { "tools": {} },
                    "serverInfo": { "name": "codeveen", "version": "0.2.0" }
                }
            }),
            "tools/list" => json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "result": { "tools": tool_definitions() }
            }),
            "tools/call" => {
                let params = req.get("params").cloned().unwrap_or(json!({}));
                let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
                let args = params.get("arguments").cloned().unwrap_or(json!({}));
                match handle_tool_call(&session, name, &args) {
                    Ok(text) => json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "result": {
                            "content": [{ "type": "text", "text": text }],
                            "isError": false
                        }
                    }),
                    Err(err) => json!({
                        "jsonrpc": "2.0",
                        "id": id_val,
                        "result": {
                            "content": [{ "type": "text", "text": format!("Error: {err}") }],
                            "isError": true
                        }
                    }),
                }
            }
            _ => json!({
                "jsonrpc": "2.0",
                "id": id_val,
                "error": { "code": -32601, "message": format!("Method not found: {method}") }
            }),
        };
        let _ = writeln!(stdout, "{}", resp);
        let _ = stdout.flush();
    }
}

/// Write a real MCP config file for a run containing CodeVeen's built-in stdio
/// MCP server PLUS all user-reviewed external MCP servers (`tools_hash.is_some()`).
/// Used with Claude `--mcp-config`, OpenCode `OPENCODE_CONFIG_CONTENT`, etc.
pub fn write_run_mcp_config(cwd: &Path, run_id: &str, thread_root: Option<&str>) -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let mut mcp_args = vec![
        "--mcp-server".into(),
        "--cwd".into(),
        cwd.to_string_lossy().to_string(),
        "--run-id".into(),
        run_id.to_string(),
    ];
    if let Some(tr) = thread_root.filter(|s| !s.is_empty()) {
        mcp_args.push("--thread-root".into());
        mcp_args.push(tr.to_string());
    }
    let mut servers = serde_json::Map::new();
    servers.insert(
        "codeveen".into(),
        json!({
            "command": exe.to_string_lossy().to_string(),
            "args": mcp_args
        }),
    );
    // Include user-reviewed external MCP servers too!
    for s in crate::providers::mcp_list_servers() {
        if s.tools_hash.is_some() {
            servers.insert(
                s.id.clone(),
                json!({
                    "command": s.command,
                    "args": s.args
                }),
            );
        }
    }
    let cfg = json!({ "mcpServers": servers });
    let tmp = std::env::temp_dir().join(format!("codeveen-mcp-{run_id}.json"));
    use std::os::unix::fs::OpenOptionsExt;
    let ok = fs::OpenOptions::new()
        .write(true)
        .create(true)
        .truncate(true)
        .mode(0o600)
        .open(&tmp)
        .and_then(|mut f| f.write_all(cfg.to_string().as_bytes()))
        .is_ok();
    if ok { Some(tmp) } else { None }
}

/// Build OpenCode inline MCP config JSON for `OPENCODE_CONFIG_CONTENT`.
pub fn opencode_mcp_env_json(cwd: &Path) -> Option<String> {
    let exe = std::env::current_exe().ok()?;
    let mut mcp = serde_json::Map::new();
    mcp.insert(
        "codeveen".into(),
        json!({
            "type": "local",
            "command": [exe.to_string_lossy().to_string(), "--mcp-server", "--cwd", cwd.to_string_lossy().to_string(), "--run-id", "opencode"],
            "enabled": true
        }),
    );
    for s in crate::providers::mcp_list_servers() {
        if s.tools_hash.is_some() {
            let mut cmd = vec![s.command.clone()];
            cmd.extend(s.args.clone());
            mcp.insert(
                s.id.clone(),
                json!({ "type": "local", "command": cmd, "enabled": true }),
            );
        }
    }
    Some(json!({ "mcp": mcp }).to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_tools_search_memory_and_guard_work() {
        let dir = std::env::temp_dir().join(format!("codeveen-mcp-test-{}", crate::timeutil::new_id()));
        fs::create_dir_all(&dir).unwrap();
        let sess = McpSession { cwd: dir.clone(), run_id: None, thread_root: None };
        let w = handle_tool_call(&sess, "codeveen_write_file", &json!({ "path": "hello.txt", "content": "needle here\nline2" })).unwrap();
        assert!(w.contains("Wrote"));

        let s = handle_tool_call(&sess, "codeveen_search", &json!({ "query": "needle" })).unwrap();
        assert!(s.contains("hello.txt:1"));

        let r = handle_tool_call(&sess, "codeveen_read_file", &json!({ "path": "hello.txt", "start_line": 1, "end_line": 1 })).unwrap();
        assert!(r.contains("needle here"));

        // Path traversal must be rejected
        assert!(handle_tool_call(&sess, "codeveen_read_file", &json!({ "path": "../../etc/passwd" })).is_err());

        // Memory tool roundtrip
        let ms = handle_tool_call(&sess, "codeveen_memory", &json!({
            "action": "save",
            "kind": "fact",
            "scope": "long-term",
            "title": "MCP works",
            "content": "Providers can call codeveen_memory natively"
        })).unwrap();
        assert!(ms.contains("MCP works"));

        let _ = fs::remove_dir_all(&dir);
    }
}
