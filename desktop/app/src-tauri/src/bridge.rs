// Bridge service — the file protocol shared with VS Code, terminal and
// HeyRishi: ~/muse-bridge/{inbox,outbox,processed}. Round 1: provider sends
// are claimed atomically in-app and executed by the runs engine (no double
// execution with the external worker, P0-4); failures land as real
// failed/cancelled states, never fake replies (P0-5); history is paged,
// not silently truncated at 300 (P1-6).
use crate::models::{BridgeMessage, BridgeStatus, CommandError, MuseBridgeHealth};
use crate::paths;
use crate::timeutil;
use crate::watcher::WatcherState;
use std::collections::HashMap;
use std::fs;
use std::io::Write;
use std::path::PathBuf;
use std::sync::Mutex;

static HISTORY_LOCK: Mutex<()> = Mutex::new(());

#[derive(serde::Serialize, serde::Deserialize)]
struct StateFile {
    status: String, // failed | cancelled | interrupted
    error: Option<CommandError>,
    exit_code: Option<i32>,
    run_id: Option<String>,
    model: Option<String>,
}

fn read_state(dir: &PathBuf, id: &str) -> Option<StateFile> {
    fs::read_to_string(dir.join("outbox").join(format!("{id}.state.json")))
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
}

fn read_message(path: &PathBuf, status: &str) -> Option<BridgeMessage> {
    let raw = fs::read_to_string(path).ok()?;
    let v: serde_json::Value = serde_json::from_str(&raw).ok()?;
    let id = v.get("id")?.as_str()?.to_string();
    let dir = paths::bridge_dir();
    let reply = fs::read_to_string(dir.join("outbox").join(format!("{id}.md")))
        .ok()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty());
    let live_status = fs::read_to_string(dir.join("outbox").join(format!("{id}.status")))
        .ok()
        .map(|t| t.trim().to_string())
        .filter(|t| !t.is_empty());
    let state = read_state(&dir, &id);
    let ctx = v.get("context");
    let ctx_str = |key: &str| {
        ctx.and_then(|c| c.get(key))
            .and_then(|x| x.as_str())
            .map(|s| s.to_string())
    };
    // A state file (failed/cancelled/interrupted) wins over reply presence:
    // partial output of a failed run is NOT a successful reply.
    let (status, error, run_id, model, exit_code) = match &state {
        Some(s) => (s.status.clone(), s.error.clone(), s.run_id.clone(), s.model.clone(), s.exit_code),
        None => (
            if reply.is_some() { "done".into() } else { status.into() },
            None,
            ctx_str("run_id"),
            ctx_str("model"),
            None,
        ),
    };
    Some(BridgeMessage {
        id,
        text: v.get("text").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        ts: v.get("ts").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        source: v.get("source").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        cwd: v.get("cwd").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        status,
        reply,
        live_status,
        interruption_of: ctx_str("interruption_of"),
        thread_root: ctx_str("thread_root"),
        provider: ctx_str("provider"),
        error,
        run_id,
        model,
        exit_code,
    })
}

pub fn collect_all_messages() -> Vec<BridgeMessage> {
    let dir = paths::bridge_dir();
    let mut by_id: HashMap<String, BridgeMessage> = HashMap::new();
    for (sub, status) in [("processed", "done"), ("inbox", "queued")] {
        if let Ok(entries) = fs::read_dir(dir.join(sub)) {
            for e in entries.flatten() {
                let p = e.path();
                let name = p.file_name().unwrap_or_default().to_string_lossy().to_string();
                let st = if name.ends_with(".json.claimed") {
                    "working"
                } else if name.ends_with(".json") {
                    status
                } else {
                    continue;
                };
                if let Some(m) = read_message(&p, st) {
                    by_id.insert(m.id.clone(), m);
                }
            }
        }
    }
    let mut msgs: Vec<BridgeMessage> = by_id.into_values().collect();
    msgs.sort_by(|a, b| b.id.cmp(&a.id));
    msgs
}

/// Back-compat: newest page (no silent 300 cap — callers page with
/// list_messages_paged; this returns the newest 500 for legacy callers).
pub fn collect_messages() -> Vec<BridgeMessage> {
    let mut m = collect_all_messages();
    m.truncate(500);
    m
}

pub fn collect_messages_paged(limit: usize, before: Option<&str>) -> Vec<BridgeMessage> {
    let all = collect_all_messages();
    let start = match before {
        Some(b) => all.iter().position(|m| m.id.as_str() < b).unwrap_or(all.len()),
        None => 0,
    };
    all.into_iter().skip(start).take(limit).collect()
}

#[tauri::command]
pub async fn list_messages(limit: Option<usize>, before: Option<String>) -> Vec<BridgeMessage> {
    tauri::async_runtime::spawn_blocking(move || collect_messages_paged(limit.unwrap_or(200).clamp(1, 1000), before.as_deref()))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn list_messages_paged(limit: usize, before: Option<String>) -> Vec<BridgeMessage> {
    list_messages(Some(limit), before).await
}

pub fn message_text(id: &str) -> Option<String> {
    let dir = paths::bridge_dir();
    for sub in ["processed", "inbox"] {
        for suffix in ["json", "json.claimed"] {
            if let Ok(raw) = fs::read_to_string(dir.join(sub).join(format!("{id}.{suffix}"))) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                    return v.get("text").and_then(|x| x.as_str()).map(|s| s.to_string());
                }
            }
        }
    }
    None
}

/// The workspace a thread was started in (its root message's cwd).
pub fn thread_cwd(thread_root: &str) -> Option<String> {
    let dir = paths::bridge_dir();
    for sub in ["processed", "inbox"] {
        for suffix in ["json", "json.claimed"] {
            if let Ok(raw) = fs::read_to_string(dir.join(sub).join(format!("{thread_root}.{suffix}"))) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                    return v.get("cwd").and_then(|x| x.as_str()).map(|s| s.to_string()).filter(|s| !s.is_empty());
                }
            }
        }
    }
    None
}

pub fn write_inbox(
    text: &str,
    thread_root: Option<String>,
    provider: Option<String>,
    attachments: Vec<String>,
    source: &str,
) -> Result<String, String> {
    write_inbox_cwd(text, thread_root, provider, attachments, source, None, None)
}

pub fn write_inbox_cwd(
    text: &str,
    thread_root: Option<String>,
    provider: Option<String>,
    attachments: Vec<String>,
    source: &str,
    cwd: Option<String>,
    model: Option<String>,
) -> Result<String, String> {
    let dir = paths::bridge_dir();
    let inbox = dir.join("inbox");
    fs::create_dir_all(&inbox).map_err(|e| e.to_string())?;
    let id = timeutil::new_id();
    let (_, rfc) = timeutil::now_stamp();
    let cwd = cwd.unwrap_or_else(|| paths::project_root().to_string_lossy().to_string());
    let payload = serde_json::json!({
        "id": id,
        "ts": rfc,
        "source": source,
        "text": text,
        "cwd": cwd,
        "context": {
            "channel": source,
            "project": "codeveen",
            "thread_root": thread_root,
            "provider": provider,
            "model": model,
            "attachments": attachments,
        }
    });
    let tmp = inbox.join(format!("{id}.json.tmp"));
    let fin = inbox.join(format!("{id}.json"));
    fs::write(&tmp, serde_json::to_string_pretty(&payload).unwrap()).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &fin).map_err(|e| e.to_string())?;
    Ok(id)
}

/// Atomically claim an inbox message for in-app execution (P0-4): rename
/// .json -> .json.claimed BEFORE spawning, so the external bridge worker
/// can never also execute it. Returns false if already claimed/gone.
pub fn claim_inbox(id: &str) -> bool {
    let dir = paths::bridge_dir();
    fs::rename(
        dir.join("inbox").join(format!("{id}.json")),
        dir.join("inbox").join(format!("{id}.json.claimed")),
    )
    .is_ok()
}

fn move_to_processed(dir: &PathBuf, id: &str) {
    // Idempotent: try both the plain and claimed names.
    for suffix in ["json.claimed", "json"] {
        if fs::rename(
            dir.join("inbox").join(format!("{id}.{suffix}")),
            dir.join("processed").join(format!("{id}.json")),
        )
        .is_ok()
        {
            return;
        }
    }
}

fn append_history(id: &str, user_text: &str, reply: &str) {
    let dir = paths::bridge_dir();
    let _guard = HISTORY_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    // Idempotent: skip if this id already has a history entry.
    if let Ok(existing) = fs::read_to_string(dir.join("history.md")) {
        if existing.contains(&format!("\n## {id}\n")) {
            return;
        }
    }
    if let Ok(mut f) = fs::OpenOptions::new().create(true).append(true).open(dir.join("history.md")) {
        let _ = writeln!(f, "\n## {id}\nPraveen: {user_text}\n{reply}");
    }
}

pub fn finish_exchange(id: &str, user_text: &str, reply: &str) {
    let dir = paths::bridge_dir();
    let _ = fs::create_dir_all(dir.join("outbox"));
    let _ = fs::create_dir_all(dir.join("processed"));
    let _ = fs::write(dir.join("outbox").join(format!("{id}.md")), reply);
    append_history(id, user_text, reply);
    move_to_processed(&dir, id);
    let _ = fs::remove_file(dir.join("outbox").join(format!("{id}.status")));
    let _ = fs::remove_file(dir.join("outbox").join(format!("{id}.state.json")));
}

/// Failed/cancelled/interrupted finish (P0-5): partial output kept in the
/// .md (rendered as partial, not a reply), structured error in the state
/// file, history records the failure explicitly.
pub fn finish_failed(id: &str, status: &str, error: Option<&CommandError>, partial_output: &str, stderr_tail: &str) {
    let dir = paths::bridge_dir();
    let _ = fs::create_dir_all(dir.join("outbox"));
    let _ = fs::create_dir_all(dir.join("processed"));
    if !partial_output.trim().is_empty() {
        let _ = fs::write(dir.join("outbox").join(format!("{id}.md")), partial_output);
    }
    let state = StateFile {
        status: status.to_string(),
        error: error.cloned(),
        exit_code: error.and_then(|e| e.exit_code),
        run_id: None,
        model: None,
    };
    let _ = fs::write(
        dir.join("outbox").join(format!("{id}.state.json")),
        serde_json::to_string_pretty(&state).unwrap_or_default(),
    );
    let user_text = message_text(id).unwrap_or_default();
    let note = format!(
        "[run {status}{}]{}",
        error.map(|e| format!(" — {}: {}", e.code, e.message)).unwrap_or_default(),
        if stderr_tail.trim().is_empty() { String::new() } else { format!("\n```\n{}\n```", stderr_tail.trim().chars().take(800).collect::<String>()) }
    );
    append_history(id, &user_text, &note);
    move_to_processed(&dir, id);
    let _ = fs::remove_file(dir.join("outbox").join(format!("{id}.status")));
}

pub fn reopen_for_retry(id: &str) {
    let dir = paths::bridge_dir();
    let _ = fs::create_dir_all(dir.join("inbox"));
    let _ = fs::create_dir_all(dir.join("outbox"));
    let _ = fs::remove_file(dir.join("outbox").join(format!("{id}.state.json")));
    let _ = fs::remove_file(dir.join("outbox").join(format!("{id}.md")));
    let proc_file = dir.join("processed").join(format!("{id}.json"));
    let claimed_file = dir.join("inbox").join(format!("{id}.json.claimed"));
    if proc_file.is_file() && !claimed_file.exists() {
        let _ = fs::rename(&proc_file, &claimed_file);
    }
    set_status(id, "Retrying run…");
}

pub fn set_status(id: &str, line: &str) {
    let dir = paths::bridge_dir();
    let _ = fs::create_dir_all(dir.join("outbox"));
    let _ = fs::write(dir.join("outbox").join(format!("{id}.status")), line);
}

fn prompt_with_attachments(text: &str, attachments: &[String]) -> String {
    if attachments.is_empty() {
        return text.to_string();
    }
    let mut out = String::from(text);
    out.push_str("\n\nAttached files:\n");
    for path in attachments {
        out.push_str(&format!("- {path}\n"));
        if let Ok(content) = crate::files::read_allowed(path) {
            let capped: String = content.chars().take(20_000).collect();
            out.push_str(&format!("```\n{capped}\n```\n"));
        }
    }
    out
}

/// P1-3 conversation context: bounded thread history assembled into the
/// provider prompt so follow-ups stop being context-free. Returns
/// (prompt, context_chars). Failed/cancelled turns are marked, not hidden.
pub fn assemble_context(thread_root: Option<&str>, current_text: &str, attachments: &[String]) -> (String, i64) {
    let current = prompt_with_attachments(current_text, attachments);
    let Some(root) = thread_root else {
        return (current, 0);
    };
    let all = collect_all_messages();
    let mut turns: Vec<&BridgeMessage> = all
        .iter()
        .filter(|m| m.id == root || m.thread_root.as_deref() == Some(root))
        .collect();
    turns.sort_by(|a, b| a.id.cmp(&b.id));
    if turns.is_empty() {
        return (current, 0);
    }
    const CAP: usize = 24_000;
    let mut history = String::new();
    for m in turns.iter().rev() {
        let mut block = format!("User: {}\n", m.text);
        match m.status.as_str() {
            "done" => {
                if let Some(r) = &m.reply {
                    block.push_str(&format!("Assistant: {r}\n"));
                }
            }
            "failed" | "cancelled" | "interrupted" => {
                block.push_str(&format!("[previous run {} — no complete answer]\n", m.status));
                if let Some(r) = &m.reply {
                    block.push_str(&format!("Assistant (partial): {r}\n"));
                }
            }
            _ => {}
        }
        block.push('\n');
        if history.chars().count() + block.chars().count() > CAP {
            break;
        }
        history = format!("{block}{history}");
    }
    if history.trim().is_empty() {
        return (current, 0);
    }
    let chars = history.chars().count() as i64;
    (format!("Conversation so far:\n{history}\nUser: {current}\n\nAnswer the last user message, using the conversation above as context."), chars)
}

#[tauri::command]
pub async fn send_message(
    engine: tauri::State<'_, crate::runs::SharedEngine>,
    text: String,
    thread_root: Option<String>,
    provider: Option<String>,
    attachments: Option<Vec<String>>,
    model: Option<String>,
    permission_mode: Option<String>,
    run_mode: Option<String>,
) -> Result<String, CommandError> {
    let attachments = attachments.unwrap_or_default();
    let requested = provider.clone().filter(|p| !p.is_empty()).unwrap_or_else(|| "local".into());
    let eng = engine.inner().clone();
    let root = thread_root.clone().filter(|r| !r.is_empty());
    let _ = &permission_mode; // superseded by stored per-thread permission (Round 2)
    // Round 2: permission mode is per-thread durable state. The
    // stored mode wins; a client-supplied "full" without a stored
    // explicit opt-in (thread_permission_set with confirmation) is
    // ignored — never silent skip-permissions.
    let permission_mode = Some(
        root.as_deref()
            .map(|r| engine.thread_permission(r))
            .unwrap_or_else(|| "supervised".to_string()),
    );
    // Pin + auth preflight BEFORE writing anything (P1-4/P1-12): an
    // auth-blocked send never creates a doomed message.
    let (provider_id, model_id, cwd) = if requested == "local" {
        let cwd = root.as_deref().and_then(thread_cwd).unwrap_or_else(|| paths::project_root().to_string_lossy().to_string());
        ("local".to_string(), String::new(), cwd)
    } else {
        let eng2 = eng.clone();
        let root2 = root.clone();
        let req2 = requested.clone();
        let mod2 = model.clone().unwrap_or_default();
        tauri::async_runtime::spawn_blocking(move || {
            crate::runs::resolve_pin_and_preflight(&eng2, root2.as_deref(), &req2, &mod2)
        })
        .await
        .map_err(|e| CommandError::new("preflight_failed", e.to_string(), None))??
    };
    // Prompt cap (P0-8) checked on the assembled prompt.
    let (prompt, context_chars) = assemble_context(root.as_deref(), &text, &attachments);
    if prompt.chars().count() > crate::runs::PROMPT_MAX_CHARS {
        return Err(CommandError::new("prompt_too_large", format!("prompt exceeds {} characters", crate::runs::PROMPT_MAX_CHARS), None));
    }
    let id = write_inbox_cwd(&text, root.clone(), Some(provider_id.clone()), attachments.clone(), "desktop", Some(cwd.clone()), Some(model_id.clone()))
        .map_err(|e| CommandError::new("bridge_failed", e, None))?;
    if provider_id == "muse-bridge" {
        // Muse executes via the external worker: leave the message
        // UNCLAIMED so the worker can claim it, and track it with a
        // bridge run that watches for the reply (Stage 2).
        set_status(&id, "Sent to bridge — waiting for the agent…");
        let effective_root = root.clone().unwrap_or_else(|| id.clone());
        if eng.pin_get(&effective_root).is_none() {
            let _ = eng.pin_set(&crate::models::ThreadPin { thread_root: effective_root.clone(), provider: provider_id.clone(), model: model_id.clone(), cwd: cwd.clone() });
        }
        crate::runs::start_run(eng.clone(), crate::runs::StartArgs {
            run_id: None,
            thread_root: Some(effective_root),
            message_id: Some(id.clone()),
            provider: provider_id,
            model: model_id,
            prompt,
            cwd,
            context_chars,
            permission_mode: permission_mode.unwrap_or_else(|| "supervised".into()),
            run_mode: run_mode.clone().unwrap_or_else(|| "act".into()), plan_id: None,
        })?;
    } else if provider_id != "local" {
        // Claim atomically before spawning (P0-4): the external worker can
        // never double-execute a provider message.
        if !claim_inbox(&id) {
            return Err(CommandError::new("bridge_failed", "could not claim message for provider run", None));
        }
        set_status(&id, &format!("Running {}…", crate::providers::display_name(&provider_id)));
        let effective_root = root.clone().unwrap_or_else(|| id.clone());
        // Auto-pin: first run of a new thread pins provider+model+cwd.
        if eng.pin_get(&effective_root).is_none() {
            let _ = eng.pin_set(&crate::models::ThreadPin { thread_root: effective_root.clone(), provider: provider_id.clone(), model: model_id.clone(), cwd: cwd.clone() });
        }
        // A start failure after the atomic claim must finalize the
        // message as failed — never leave it claimed forever.
        if let Err(e) = crate::runs::start_run(eng.clone(), crate::runs::StartArgs {
            run_id: None,
            thread_root: Some(effective_root),
            message_id: Some(id.clone()),
            provider: provider_id,
            model: model_id,
            prompt,
            cwd,
            context_chars,
            permission_mode: permission_mode.unwrap_or_else(|| "supervised".into()),
            run_mode: run_mode.clone().unwrap_or_else(|| "act".into()), plan_id: None,
        }) {
            finish_failed(&id, "failed", Some(&e), "", "");
            return Err(e);
        }
    }
    Ok(id)
}

#[tauri::command]
pub async fn bridge_status(state: tauri::State<'_, WatcherState>) -> Result<BridgeStatus, CommandError> {
    let watching = state.watcher.lock().map(|w| w.is_some()).unwrap_or(false);
    let out = tauri::async_runtime::spawn_blocking(move || {
        let dir = paths::bridge_dir();
        let count_ext = |sub: &str, suffix: &str| {
            fs::read_dir(dir.join(sub))
                .map(|entries| entries.flatten().filter(|e| e.file_name().to_string_lossy().ends_with(suffix)).count())
                .unwrap_or(0)
        };
        let queued = count_ext("inbox", ".json");
        let working = count_ext("inbox", ".json.claimed");
        let done = count_ext("processed", ".json");
        BridgeStatus { watching, inbox: queued + working, outbox: count_ext("outbox", ".md"), queued, working, done }
    })
    .await
    .unwrap_or(BridgeStatus { watching: false, inbox: 0, outbox: 0, queued: 0, working: 0, done: 0 });
    Ok(out)
}


// ---- Muse bridge health (Stage 2): READ-ONLY. The app never writes
// to ~/muse-bridge for health; the worker owns its replies.
fn newest_mtime(dir: &PathBuf, suffix: &str) -> Option<std::time::SystemTime> {
    let mut best: Option<std::time::SystemTime> = None;
    if let Ok(entries) = fs::read_dir(dir) {
        for e in entries.flatten() {
            if e.file_name().to_string_lossy().ends_with(suffix) {
                if let Ok(m) = e.metadata().and_then(|md| md.modified()) {
                    if best.map(|b| m > b).unwrap_or(true) {
                        best = Some(m);
                    }
                }
            }
        }
    }
    best
}

fn parse_rfc3339_secs(ts: &str) -> Option<i64> {
    // Minimal RFC3339 -> unix secs for our own timestamps (UTC, Z).
    // Format: 2026-12-09T17:54:16Z or with fractional/offset suffixes.
    let t = ts.trim();
    if t.len() < 19 {
        return None;
    }
    let num = |a: usize, b: usize| t.get(a..b).and_then(|x| x.parse::<i64>().ok());
    let (y, mo, d) = (num(0, 4)?, num(5, 7)?, num(8, 10)?);
    let (h, mi, sec) = (num(11, 13)?, num(14, 16)?, num(17, 19)?);
    // Days since epoch via civil calendar algorithm.
    let yy = if mo <= 2 { y - 1 } else { y };
    let era = if yy >= 0 { yy } else { yy - 399 } / 400;
    let yoe = yy - era * 400;
    let mp = (mo + 9) % 12;
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146097 + doe - 719468;
    Some(days * 86400 + h * 3600 + mi * 60 + sec)
}

fn extension_installed_cached() -> bool {
    use std::sync::Mutex as StdMutex;
    static CACHE: StdMutex<Option<(std::time::Instant, bool)>> = StdMutex::new(None);
    if let Ok(guard) = CACHE.lock() {
        if let Some((at, val)) = *guard {
            if at.elapsed() < std::time::Duration::from_secs(120) {
                return val;
            }
        }
    }
    let found = std::process::Command::new("code")
        .arg("--list-extensions")
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).lines().any(|l| l.trim() == "codeveen.muse-bridge"))
        .unwrap_or(false);
    if let Ok(mut guard) = CACHE.lock() {
        *guard = Some((std::time::Instant::now(), found));
    }
    found
}

pub fn muse_bridge_health_sync() -> MuseBridgeHealth {
    let dir = paths::bridge_dir();
    let now = std::time::SystemTime::now();
    let now_secs = now.duration_since(std::time::UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0);
    // Heartbeat: worker-health.json ts wins; else newest outbox reply.
    let (mut age, mut source) = (-1i64, "none".to_string());
    if let Ok(raw) = fs::read_to_string(dir.join("worker-health.json")) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(ts) = v.get("ts").and_then(|x| x.as_str()).and_then(parse_rfc3339_secs) {
                age = (now_secs - ts).max(0);
                source = "worker-health".into();
            }
        }
    }
    if age < 0 {
        if let Some(m) = newest_mtime(&dir.join("outbox"), ".md") {
            if let Ok(d) = now.duration_since(m) {
                age = d.as_secs() as i64;
                source = "outbox-mtime".into();
            }
        }
    }
    let count_suffix = |sub: &str, suffix: &str, exclude: &str| -> usize {
        fs::read_dir(dir.join(sub))
            .map(|entries| {
                entries
                    .flatten()
                    .filter(|e| {
                        let n = e.file_name().to_string_lossy().to_string();
                        n.ends_with(suffix) && (exclude.is_empty() || !n.ends_with(exclude))
                    })
                    .count()
            })
            .unwrap_or(0)
    };
    let queue_depth = count_suffix("inbox", ".json", ".claimed");
    let claimed = count_suffix("inbox", ".json.claimed", "");
    let done_count = count_suffix("processed", ".json", "");
    // Last reply latency: newest processed message ts vs its reply mtime.
    let mut latency_ms: i64 = -1;
    if let Ok(entries) = fs::read_dir(dir.join("processed")) {
        let mut newest: Option<(std::time::SystemTime, PathBuf)> = None;
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if !name.ends_with(".json") {
                continue;
            }
            if let Ok(m) = e.metadata().and_then(|md| md.modified()) {
                if newest.as_ref().map(|(b, _)| m > *b).unwrap_or(true) {
                    newest = Some((m, e.path()));
                }
            }
        }
        if let Some((_, path)) = newest {
            if let Ok(raw) = fs::read_to_string(&path) {
                if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
                    let sent = v.get("ts").and_then(|x| x.as_str()).and_then(parse_rfc3339_secs);
                    let id = v.get("id").and_then(|x| x.as_str()).unwrap_or("");
                    let reply_mtime = fs::metadata(dir.join("outbox").join(format!("{id}.md")))
                        .and_then(|md| md.modified())
                        .ok()
                        .and_then(|m| m.duration_since(std::time::UNIX_EPOCH).ok())
                        .map(|d| d.as_secs() as i64);
                    if let (Some(sent), Some(replied)) = (sent, reply_mtime) {
                        latency_ms = ((replied - sent).max(0)) * 1000;
                    }
                }
            }
        }
    }
    MuseBridgeHealth {
        heartbeat_age_secs: age,
        heartbeat_source: source,
        queue_depth,
        claimed,
        done_count,
        last_reply_latency_ms: latency_ms,
        extension_installed: extension_installed_cached(),
        cli_installed: paths::home().join(".local/bin/muse").is_file(),
        bridge_dir: dir.to_string_lossy().to_string(),
        checked_at: crate::timeutil::now_stamp().1,
    }
}

#[tauri::command]
pub async fn muse_bridge_health() -> MuseBridgeHealth {
    tauri::async_runtime::spawn_blocking(muse_bridge_health_sync)
        .await
        .unwrap_or_else(|_| MuseBridgeHealth {
            heartbeat_age_secs: -1,
            heartbeat_source: "none".into(),
            queue_depth: 0,
            claimed: 0,
            done_count: 0,
            last_reply_latency_ms: -1,
            extension_installed: false,
            cli_installed: false,
            bridge_dir: String::new(),
            checked_at: crate::timeutil::now_stamp().1,
        })
}

#[cfg(test)]
mod tests {
    #[test]
    fn rfc3339_parse_known_epoch() {
        // 2026-12-09T00:00:00Z
        assert_eq!(super::parse_rfc3339_secs("2026-12-09T00:00:00Z"), Some(1796774400));
        assert_eq!(super::parse_rfc3339_secs("garbage"), None);
    }

    #[test]
    fn context_assembly_shape() {
        // assemble_context with no thread returns the raw prompt.
        let (p, c) = super::assemble_context(None, "hello", &[]);
        assert_eq!(p, "hello");
        assert_eq!(c, 0);
    }
}
