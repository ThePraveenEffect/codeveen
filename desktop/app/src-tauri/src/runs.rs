// runs — the ONE run engine (P1-1). SQLite event store (WAL): events +
// projections + receipts + outbox, one transaction per command. Pure decider
// (state, command) -> events+effects. Channel streaming with per-run
// monotonic seq; runs_attach subscribes BEFORE replay so no event is lost
// or duplicated across webview reloads. Process discipline via procutil
// (process groups, drain-always, SIGTERM->SIGKILL cancel).
use crate::models::{CommandError, RunEvent, RunRecord, ThreadPin};
use crate::paths;
use crate::procutil;
use rusqlite::{params, Connection};
use std::collections::HashMap;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
use tauri::ipc::Channel;

pub const PROMPT_MAX_CHARS: usize = 100_000;
pub const RUN_TIMEOUT_SECS: u64 = 1800;
const MAX_OUTPUT_CHARS: usize = 2_000_000;

// ---------------------------------------------------------------- store
pub struct Store {
    conn: Mutex<Connection>,
}

fn db_path() -> PathBuf {
    paths::data_dir().join("runs.db")
}

/// Connection pragmas, as one string so every connection sets all of them and a
/// test can assert the values that actually take effect. See open_store for why
/// each one is here.
const STORE_PRAGMAS: &str =
    "PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; PRAGMA busy_timeout=5000; PRAGMA foreign_keys=ON;";

/// Latest schema this build understands. To change the schema: bump this,
/// add a step to `migrate`, and never edit a step that has shipped.
const LATEST_SCHEMA: i64 = 4;

/// v1 — base tables. `IF NOT EXISTS` throughout, because this must also be
/// replayable on a database created before versioning existed.
const SCHEMA_V1: &str = "
  CREATE TABLE IF NOT EXISTS runs(
    run_id TEXT PRIMARY KEY, thread_root TEXT, message_id TEXT,
    provider TEXT NOT NULL, model TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL, prompt TEXT NOT NULL, cwd TEXT NOT NULL,
    output TEXT NOT NULL DEFAULT '', stderr_tail TEXT NOT NULL DEFAULT '',
    exit_code INTEGER, error_code TEXT, error_message TEXT, error_detail TEXT,
    context_chars INTEGER NOT NULL DEFAULT 0, permission_mode TEXT NOT NULL DEFAULT 'supervised',
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT);
  CREATE TABLE IF NOT EXISTS events(
    run_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
    payload TEXT NOT NULL, ts TEXT NOT NULL, PRIMARY KEY(run_id, seq));
  CREATE TABLE IF NOT EXISTS receipts(
    idempotency_key TEXT PRIMARY KEY, run_id TEXT NOT NULL, ts TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS outbox(
    id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL,
    kind TEXT NOT NULL, payload TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0);
  CREATE TABLE IF NOT EXISTS thread_pins(
    thread_root TEXT PRIMARY KEY, provider TEXT NOT NULL,
    model TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_runs_thread ON runs(thread_root);
  CREATE INDEX IF NOT EXISTS idx_runs_status ON runs(status);";

/// v2 — run columns added after the first release. Additive only, so an older
/// binary can still read a row written by a newer one.
const SCHEMA_V2_COLUMNS: &[(&str, &str)] = &[
    ("gate_status", "ALTER TABLE runs ADD COLUMN gate_status TEXT NOT NULL DEFAULT 'pending'"),
    ("gate_json", "ALTER TABLE runs ADD COLUMN gate_json TEXT NOT NULL DEFAULT ''"),
    ("run_mode", "ALTER TABLE runs ADD COLUMN run_mode TEXT NOT NULL DEFAULT 'act'"),
    ("plan_id", "ALTER TABLE runs ADD COLUMN plan_id TEXT"),
    ("cost_kind", "ALTER TABLE runs ADD COLUMN cost_kind TEXT NOT NULL DEFAULT 'unknown'"),
    ("cost_usd", "ALTER TABLE runs ADD COLUMN cost_usd REAL"),
    ("usage_json", "ALTER TABLE runs ADD COLUMN usage_json TEXT NOT NULL DEFAULT ''"),
    ("pgid", "ALTER TABLE runs ADD COLUMN pgid INTEGER"),
];

/// v3 — attention queue, approvals, questions, plans.
const SCHEMA_V3: &str = "
  CREATE TABLE IF NOT EXISTS thread_state(
    thread_root TEXT PRIMARY KEY, attention TEXT NOT NULL DEFAULT 'active',
    snooze_until TEXT, permission_mode TEXT NOT NULL DEFAULT 'supervised',
    budget_usd REAL NOT NULL DEFAULT 5.0, budget_hard_usd REAL NOT NULL DEFAULT 25.0,
    updated_at TEXT NOT NULL DEFAULT '');
  CREATE TABLE IF NOT EXISTS approvals(
    id TEXT PRIMARY KEY, run_id TEXT, thread_root TEXT,
    kind TEXT NOT NULL, tool TEXT NOT NULL DEFAULT '', target TEXT NOT NULL DEFAULT '',
    detail TEXT NOT NULL DEFAULT '', digest TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'pending', deny_message TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, decided_at TEXT);
  CREATE TABLE IF NOT EXISTS approval_grants(
    id TEXT PRIMARY KEY, thread_root TEXT NOT NULL, kind TEXT NOT NULL,
    tool TEXT NOT NULL DEFAULT '', pattern TEXT NOT NULL, created_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS questions(
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, thread_root TEXT,
    text TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    answer TEXT NOT NULL DEFAULT '', delivery TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL, answered_at TEXT);
  CREATE TABLE IF NOT EXISTS plans(
    id TEXT PRIMARY KEY, run_id TEXT NOT NULL, thread_root TEXT,
    status TEXT NOT NULL DEFAULT 'pending', revision INTEGER NOT NULL DEFAULT 1,
    feedback TEXT NOT NULL DEFAULT '', execution_run_id TEXT,
    created_at TEXT NOT NULL, updated_at TEXT NOT NULL);
  CREATE TABLE IF NOT EXISTS plan_steps(
    id TEXT PRIMARY KEY, plan_id TEXT NOT NULL, seq INTEGER NOT NULL,
    title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
    checkpoint TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);
  CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status);
  CREATE INDEX IF NOT EXISTS idx_approvals_thread ON approvals(thread_root);
  CREATE INDEX IF NOT EXISTS idx_questions_status ON questions(status);
  CREATE INDEX IF NOT EXISTS idx_plan_steps_plan ON plan_steps(plan_id);";

fn column_exists(conn: &Connection, table: &str, col: &str) -> Result<bool, String> {
    let mut stmt = conn
        .prepare(&format!("PRAGMA table_info({table})"))
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| r.get::<_, String>(1))
        .map_err(|e| e.to_string())?;
    for name in rows {
        if name.map_err(|e| e.to_string())? == col {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Bring a database up to `LATEST_SCHEMA` in one transaction, or leave it
/// untouched. A version number alone is not sufficient: databases in the wild
/// were created before versioning existed and had some of these columns added by
/// the old probe-based code, so every step is written to be replayable.
///
/// Refusing a newer database matters more than it looks: an old binary that
/// "migrates" a newer schema is how a downgrade silently corrupts data.
pub fn migrate(conn: &Connection) -> Result<(), String> {
    let have: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if have > LATEST_SCHEMA {
        return Err(format!(
            "runs.db is schema v{have}; this build understands v{LATEST_SCHEMA}. Update CodeVeen rather than downgrading."
        ));
    }
    if have == LATEST_SCHEMA {
        return Ok(());
    }

    conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
    let step = (|| -> Result<(), String> {
        conn.execute_batch(SCHEMA_V1).map_err(|e| e.to_string())?;
        for (col, ddl) in SCHEMA_V2_COLUMNS {
            if !column_exists(conn, "runs", col)? {
                conn.execute(ddl, []).map_err(|e| e.to_string())?;
            }
        }
        conn.execute_batch(SCHEMA_V3).map_err(|e| e.to_string())?;
        // v4 — director layer (Phase 2): model profiles, driving test,
        // trust events, fallback chains + per-run director evidence.
        conn.execute_batch(crate::director::SCHEMA_V4).map_err(|e| e.to_string())?;
        if !column_exists(conn, "runs", "director_json")? {
            conn.execute("ALTER TABLE runs ADD COLUMN director_json TEXT NOT NULL DEFAULT ''", []).map_err(|e| e.to_string())?;
        }
        Ok(())
    })();

    if let Err(e) = step {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(e);
    }
    if let Err(e) = conn.pragma_update(None, "user_version", LATEST_SCHEMA) {
        let _ = conn.execute_batch("ROLLBACK");
        return Err(e.to_string());
    }
    conn.execute_batch("COMMIT").map_err(|e| e.to_string())?;
    Ok(())
}

/// Headless MCP permission prompt: durable approval row + poll until decided.
/// Used by Claude Code `--permission-prompt-tool` while the GUI (or phone) answers.
pub fn mcp_permission_prompt_sync(
    run_id: &str,
    thread_root: Option<&str>,
    tool_label: &str,
    detail: &str,
) -> Result<String, String> {
    if run_id.trim().is_empty() {
        return Err("missing run id for permission prompt".into());
    }
    let store = open_store()?;
    let id = new_id("appr");
    let _ts = crate::timeutil::now_stamp().1;
    let target = detail.chars().take(240).collect::<String>();
    {
        let conn = store.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO approvals(id,run_id,thread_root,kind,tool,target,detail,digest,status,created_at) VALUES(?1,?2,?3,'permission_prompt',?4,?5,?6,'','pending',?7)",
            params![id, run_id, thread_root, tool_label, target, detail],
        )
        .map_err(|e| e.to_string())?;
    }
    let deadline = Instant::now() + Duration::from_secs(600);
    loop {
        if Instant::now() > deadline {
            let decided = crate::timeutil::now_stamp().1;
            let _ = store.conn.lock().ok().map(|conn| {
                conn.execute(
                    "UPDATE approvals SET status='denied', deny_message=?1, decided_at=?2 WHERE id=?3 AND status='pending'",
                    params!["permission prompt timed out (10m)", decided, id],
                )
            });
            return Err("User did not respond in time — action denied.".into());
        }
        if let Ok(conn) = store.conn.lock() {
            let row: Result<(String, String), _> = conn.query_row(
                "SELECT status, COALESCE(deny_message,'') FROM approvals WHERE id=?1",
                params![id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            );
            if let Ok((status, msg)) = row {
                match status.as_str() {
                    "allowed_once" | "allowed_thread" => {
                        return Ok("User allowed this action in CodeVeen.".into());
                    }
                    "denied" | "expired_restart" => {
                        return Err(if msg.is_empty() {
                            "User denied this action in CodeVeen.".into()
                        } else {
                            msg
                        });
                    }
                    _ => {}
                }
            }
        }
        std::thread::sleep(Duration::from_millis(400));
    }
}

pub fn open_store() -> Result<Store, String> {
    std::fs::create_dir_all(&paths::data_dir()).map_err(|e| e.to_string())?;
    let conn = Connection::open(db_path()).map_err(|e| e.to_string())?;
    // synchronous=FULL: this is the audit trail for what an agent did, not a
    // cache. WAL+NORMAL can roll back a committed transaction on power loss
    // (sqlite.org/pragma.html), which would silently erase approvals and
    // receipts. FULL costs one WAL fsync per commit — cheap at human scale.
    //
    // busy_timeout: the app deliberately opens a second connection to this
    // file (see engine()), and the UI reads while runs write. Without a
    // timeout, contention returns SQLITE_BUSY instantly and the read paths
    // turn that into an empty list — the run looks like it vanished.
    conn.execute_batch(STORE_PRAGMAS).map_err(|e| e.to_string())?;
    migrate(&conn)?;
    Ok(Store { conn: Mutex::new(conn) })
}

fn now() -> String {
    crate::timeutil::now_stamp().1
}

fn row_to_record(r: &rusqlite::Row) -> rusqlite::Result<RunRecord> {
    let ec: Option<String> = r.get("error_code")?;
    let error = ec.map(|code| CommandError {
        code,
        message: r.get::<_, Option<String>>("error_message").ok().flatten().unwrap_or_default(),
        detail: r.get::<_, Option<String>>("error_detail").ok().flatten(),
        exit_code: r.get("exit_code").ok().flatten(),
    });
    Ok(RunRecord {
        run_id: r.get("run_id")?,
        thread_root: r.get("thread_root")?,
        message_id: r.get("message_id")?,
        provider: r.get("provider")?,
        model: r.get("model")?,
        status: r.get("status")?,
        prompt: r.get("prompt")?,
        cwd: r.get("cwd")?,
        output: r.get("output")?,
        stderr_tail: r.get("stderr_tail")?,
        exit_code: r.get("exit_code")?,
        error,
        context_chars: r.get("context_chars")?,
        permission_mode: r.get("permission_mode")?,
        created_at: r.get("created_at")?,
        updated_at: r.get("updated_at")?,
        finished_at: r.get("finished_at")?,
        last_seq: r.get("last_seq").unwrap_or(0),
        gate_status: r.get::<_, Option<String>>("gate_status").ok().flatten().unwrap_or_else(|| "pending".into()),
        gate_json: r.get::<_, Option<String>>("gate_json").ok().flatten().unwrap_or_default(),
        run_mode: r.get::<_, Option<String>>("run_mode").ok().flatten().unwrap_or_else(|| "act".into()),
        plan_id: r.get::<_, Option<String>>("plan_id").ok().flatten(),
        cost_kind: r.get::<_, Option<String>>("cost_kind").ok().flatten().unwrap_or_else(|| "unknown".into()),
        cost_usd: r.get::<_, Option<f64>>("cost_usd").ok().flatten(),
        usage_json: r.get::<_, Option<String>>("usage_json").ok().flatten().unwrap_or_default(),
    })
}

const RUN_COLS: &str = "run_id,thread_root,message_id,provider,model,status,prompt,cwd,output,stderr_tail,exit_code,error_code,error_message,error_detail,context_chars,permission_mode,created_at,updated_at,finished_at,COALESCE((SELECT MAX(seq) FROM events e WHERE e.run_id=runs.run_id),0) AS last_seq,gate_status,gate_json,run_mode,plan_id,cost_kind,cost_usd,usage_json";

impl Store {
    // ---------------------------------------------------------------
    // Two shapes for every read, on purpose.
    //
    // `try_*` returns the failure. The command layer uses it, because an IPC
    // caller that receives an error can say "could not read run history".
    // The lenient form returns an empty result and exists only for internal
    // polling loops, where a transient lock must not abort a live run.
    //
    // The previous version had only the lenient form, so a locked or corrupt
    // database surfaced to the user as "no runs" — a run that did not happen.
    // ---------------------------------------------------------------

    fn try_get_run(&self, run_id: &str) -> Result<Option<RunRecord>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| "run store lock poisoned — a previous write panicked".to_string())?;
        match conn.query_row(
            &format!("SELECT {RUN_COLS} FROM runs WHERE run_id=?1"),
            params![run_id],
            row_to_record,
        ) {
            Ok(r) => Ok(Some(r)),
            Err(rusqlite::Error::QueryReturnedNoRows) => Ok(None),
            Err(e) => Err(e.to_string()),
        }
    }

    fn try_list_runs(&self, status_filter: Option<&[&str]>, limit: i64) -> Result<Vec<RunRecord>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| "run store lock poisoned — a previous write panicked".to_string())?;
        let sql = match status_filter {
            Some(states) => format!(
                "SELECT {RUN_COLS} FROM runs WHERE status IN ({}) ORDER BY created_at DESC LIMIT ?1",
                states.iter().map(|s| format!("'{s}'")).collect::<Vec<_>>().join(",")
            ),
            None => format!("SELECT {RUN_COLS} FROM runs ORDER BY created_at DESC LIMIT ?1"),
        };
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![limit], row_to_record)
            .map_err(|e| e.to_string())?;
        // Collect the Result, not just the Ok values: a row that fails to map is
        // a schema bug, and dropping it is how a run silently disappears.
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
    }

    fn try_events_after(&self, run_id: &str, after_seq: i64) -> Result<Vec<RunEvent>, String> {
        let conn = self
            .conn
            .lock()
            .map_err(|_| "run store lock poisoned — a previous write panicked".to_string())?;
        let mut stmt = conn
            .prepare("SELECT seq,kind,payload FROM events WHERE run_id=?1 AND seq>?2 ORDER BY seq")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![run_id, after_seq], |r| {
                Ok(RunEvent {
                    run_id: run_id.to_string(),
                    seq: r.get(0)?,
                    kind: r.get(1)?,
                    payload: serde_json::from_str(&r.get::<_, String>(2)?)
                        .unwrap_or(serde_json::json!({})),
                })
            })
            .map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<Vec<_>>>().map_err(|e| e.to_string())
    }

    pub(crate) fn with_conn<R>(&self, f: impl FnOnce(&Connection) -> R) -> Option<R> {
        self.conn.lock().ok().map(|c| f(&c))
    }

    pub(crate) fn get_run(&self, run_id: &str) -> Option<RunRecord> {
        self.try_get_run(run_id).ok().flatten()
    }

    pub(crate) fn list_runs(&self, status_filter: Option<&[&str]>, limit: i64) -> Vec<RunRecord> {
        self.try_list_runs(status_filter, limit).unwrap_or_default()
    }

    fn events_after(&self, run_id: &str, after_seq: i64) -> Vec<RunEvent> {
        self.try_events_after(run_id, after_seq).unwrap_or_default()
    }
}

// ---------------------------------------------------------------- decider
#[derive(Clone, Debug, PartialEq)]
pub enum Cmd {
    Start,
    Output,
    Cancel,
    ExitOk,
    ExitFail,
    Timeout,
    Interrupt,
    AwaitApproval,
    AwaitInput,
    Resume,
}

/// Pure lifecycle decider: (status, command) -> (new_status, event_kinds).
/// Terminal states never transition again (idempotent finish).
pub fn decide(status: &str, cmd: &Cmd) -> (String, Vec<&'static str>) {
    let terminal = matches!(status, "done" | "failed" | "cancelled" | "interrupted");
    if terminal {
        return (status.to_string(), vec![]);
    }
    match (status, cmd) {
        ("queued", Cmd::Start) => ("running".into(), vec!["started"]),
        ("queued", Cmd::Cancel) => ("cancelled".into(), vec!["cancelled"]),
        ("running", Cmd::Output) => ("streaming".into(), vec!["output"]),
        ("streaming", Cmd::Output) => ("streaming".into(), vec!["output"]),
        ("running" | "streaming", Cmd::Cancel) => ("cancelling".into(), vec!["cancelling"]),
        ("cancelling", Cmd::ExitOk) | ("cancelling", Cmd::ExitFail) => ("cancelled".into(), vec!["cancelled"]),
        // Round 2: durable pauses. Output while paused keeps the pause.
        ("queued" | "running" | "streaming", Cmd::AwaitApproval) => ("awaiting_approval".into(), vec!["approval_requested"]),
        ("queued" | "running" | "streaming", Cmd::AwaitInput) => ("awaiting_input".into(), vec!["question_asked"]),
        ("awaiting_approval" | "awaiting_input", Cmd::Output) => (status.to_string(), vec!["output"]),
        ("awaiting_approval" | "awaiting_input", Cmd::Resume) => ("running".into(), vec!["resumed"]),
        ("awaiting_approval" | "awaiting_input", Cmd::Cancel) => ("cancelling".into(), vec!["cancelling"]),
        ("awaiting_approval" | "awaiting_input", Cmd::ExitFail) => ("failed".into(), vec!["failed"]),
        (_, Cmd::ExitOk) => ("done".into(), vec!["done"]),
        (_, Cmd::ExitFail) => ("failed".into(), vec!["failed"]),
        (_, Cmd::Timeout) => ("failed".into(), vec!["failed"]),
        (_, Cmd::Interrupt) => ("interrupted".into(), vec!["interrupted"]),
        (s, _) => (s.to_string(), vec![]),
    }
}

// ---------------------------------------------------------------- engine state
struct ActiveRun {
    pgid: i32,
    cancel: std::sync::Arc<std::sync::atomic::AtomicBool>,
    /// Kept open only for adapters that accept mid-run input
    /// (fixtures today); builtin CLIs get EOF after the prompt.
    stdin: std::sync::Arc<Mutex<Option<std::process::ChildStdin>>>,
}

enum Subscriber {
    Channel(Channel<RunEvent>),
    Mpsc(mpsc::Sender<RunEvent>),
}

pub struct Engine {
    pub store: Store,
    active: Mutex<HashMap<String, ActiveRun>>,
    subscribers: Mutex<HashMap<String, Vec<(u64, Subscriber)>>>,
    replaying: Mutex<HashMap<u64, (String, Vec<RunEvent>)>>,
    next_sub_id: AtomicU64,
}

impl Engine {
    pub fn new() -> Result<Engine, String> {
        let store = open_store()?;
        let e = Engine {
            store,
            active: Mutex::new(HashMap::new()),
            subscribers: Mutex::new(HashMap::new()),
            replaying: Mutex::new(HashMap::new()),
            next_sub_id: AtomicU64::new(1),
        };
        e.mark_interrupted_on_boot();
        Ok(e)
    }

    fn mark_interrupted_on_boot(&self) {
        // Round 2: runs paused at a durable approval/question are NOT
        // interrupted — their waiters are resumed below. A paused run
        // whose child process was already spawned cannot be reattached
        // (its pipes died with the old process), so it is interrupted
        // honestly and its pending items expire; a pre-run pause (no
        // process yet) resumes cleanly and executes exactly once.
        let stale = self.store.list_runs(Some(&["queued", "running", "streaming", "cancelling"]), 500);
        for r in stale {
            self.kill_recorded_pgid(&r.run_id);
            let _ = self.transition(&r.run_id, &Cmd::Interrupt, serde_json::json!({"reason":"app restarted"}),
                Some(CommandError::new("interrupted", "Run interrupted by app restart", None)), None);
            finish_side_effects(self, &r.run_id);
        }
        let paused = self.store.list_runs(Some(&["awaiting_approval", "awaiting_input"]), 500);
        for r in paused {
            if self.recorded_pgid(&r.run_id).is_some() {
                self.kill_recorded_pgid(&r.run_id);
                expire_pending_for_run(self, &r.run_id);
                let _ = self.transition(&r.run_id, &Cmd::Interrupt, serde_json::json!({"reason":"paused mid-run; process pipes cannot be reattached after restart"}),
                    Some(CommandError::new("interrupted", "Run was paused mid-run at restart; its process could not be reattached — retry the run", None)), None);
                finish_side_effects(self, &r.run_id);
            }
        }
    }

    fn recorded_pgid(&self, run_id: &str) -> Option<i32> {
        let conn = self.store.conn.lock().ok()?;
        conn.query_row("SELECT pgid FROM runs WHERE run_id=?1", params![run_id], |r| r.get::<_, Option<i32>>(0)).ok().flatten()
    }
    fn kill_recorded_pgid(&self, run_id: &str) {
        if let Some(pgid) = self.recorded_pgid(run_id) {
            if pgid > 1 {
                procutil::kill_group(pgid, "-CONT");
                procutil::kill_group(pgid, "-TERM");
                procutil::kill_group(pgid, "-KILL");
            }
        }
    }

    /// Append event + update projection in ONE transaction; returns the event.
    fn append_event(&self, run_id: &str, kind: &str, payload: serde_json::Value, new_status: Option<&str>, output_append: Option<&str>, stderr_append: Option<&str>, error: Option<&CommandError>, exit_code: Option<i32>) -> Option<RunEvent> {
        let mut conn = self.store.conn.lock().ok()?;
        let tx = conn.transaction().ok()?;
        let seq: i64 = tx.query_row("SELECT COALESCE(MAX(seq),0)+1 FROM events WHERE run_id=?1", params![run_id], |r| r.get(0)).ok()?;
        let ts = now();
        tx.execute("INSERT INTO events(run_id,seq,kind,payload,ts) VALUES(?1,?2,?3,?4,?5)",
            params![run_id, seq, kind, payload.to_string(), ts]).ok()?;
        if let Some(st) = new_status {
            let terminal = matches!(st, "done" | "failed" | "cancelled" | "interrupted");
            tx.execute("UPDATE runs SET status=?1, updated_at=?2, finished_at=CASE WHEN ?3 THEN ?2 ELSE finished_at END WHERE run_id=?4",
                params![st, ts, terminal, run_id]).ok()?;
        }
        if let Some(o) = output_append {
            tx.execute("UPDATE runs SET output=substr(output||?1,1,?2), updated_at=?3 WHERE run_id=?4",
                params![o, MAX_OUTPUT_CHARS as i64, ts, run_id]).ok()?;
        }
        if let Some(s) = stderr_append {
            tx.execute("UPDATE runs SET stderr_tail=substr(stderr_tail||?1, length(stderr_tail||?1)-3999), updated_at=?2 WHERE run_id=?3",
                params![s, ts, run_id]).ok()?;
        }
        if let Some(e) = error {
            tx.execute("UPDATE runs SET error_code=?1,error_message=?2,error_detail=?3,exit_code=COALESCE(?4,exit_code) WHERE run_id=?5",
                params![e.code, e.message, e.detail, exit_code, run_id]).ok()?;
        } else if exit_code.is_some() {
            tx.execute("UPDATE runs SET exit_code=?1 WHERE run_id=?2", params![exit_code, run_id]).ok()?;
        }
        tx.commit().ok()?;
        Some(RunEvent { run_id: run_id.to_string(), seq, kind: kind.to_string(), payload })
    }

    fn publish(&self, ev: &RunEvent) {
        let mut replaying_sub_ids: Vec<u64> = Vec::new();
        {
            let mut rep = self.replaying.lock().unwrap();
            for (sub_id, (rid, buf)) in rep.iter_mut() {
                if rid == &ev.run_id {
                    buf.push(ev.clone());
                    replaying_sub_ids.push(*sub_id);
                }
            }
        }
        self.deliver(ev, &replaying_sub_ids);
    }

    fn deliver(&self, ev: &RunEvent, skip_sub_ids: &[u64]) {
        let mut subs = self.subscribers.lock().unwrap();
        for key in [ev.run_id.as_str(), "*"] {
            if let Some(list) = subs.get_mut(key) {
                list.retain(|(sub_id, s)| {
                    if skip_sub_ids.contains(sub_id) {
                        return true;
                    }
                    match s {
                        Subscriber::Channel(c) => c.send(ev.clone()).is_ok(),
                        Subscriber::Mpsc(tx) => tx.send(ev.clone()).is_ok(),
                    }
                });
                if list.is_empty() {
                    subs.remove(key);
                }
            }
        }
    }

    /// Append a director-layer event (escalated / director_prompt) and publish it.
    pub(crate) fn director_event(&self, run_id: &str, kind: &str, payload: serde_json::Value) {
        if let Some(ev) = self.append_event(run_id, kind, payload, None, None, None, None, None) {
            self.publish(&ev);
        }
    }

    fn transition(&self, run_id: &str, cmd: &Cmd, payload: serde_json::Value, error: Option<CommandError>, exit_code: Option<i32>) -> Option<RunEvent> {
        let rec = self.store.get_run(run_id)?;
        let (new_status, kinds) = decide(&rec.status, cmd);
        let kind = kinds.first().copied().unwrap_or("note");
        let ev = self.append_event(run_id, kind, payload, Some(&new_status), None, None, error.as_ref(), exit_code)?;
        self.publish(&ev);
        if new_status == "done" {
            spawn_gate(run_id.to_string());
        }
        Some(ev)
    }

    fn output_event(&self, run_id: &str, stream: &str, text: &str) {
        let rec = match self.store.get_run(run_id) { Some(r) => r, None => return };
        let (new_status, _) = decide(&rec.status, &Cmd::Output);
        let payload = serde_json::json!({"stream": stream, "text": text});
        let (out_app, err_app) = if stream == "stderr" { (None, Some(text)) } else { (Some(text), None) };
        if let Some(ev) = self.append_event(run_id, "output", payload, Some(&new_status), out_app, err_app, None, None) {
            self.publish(&ev);
        }
    }

    pub fn attach_channel(&self, run_id: &str, after_seq: i64, channel: Channel<RunEvent>) {
        let sub_id = self.next_sub_id.fetch_add(1, Ordering::Relaxed);
        // 1) subscribe first (buffer live events for this subscriber during replay)
        {
            let mut rep = self.replaying.lock().unwrap();
            rep.insert(sub_id, (run_id.to_string(), Vec::new()));
        }
        {
            let mut subs = self.subscribers.lock().unwrap();
            subs.entry(run_id.to_string()).or_default().push((sub_id, Subscriber::Channel(channel.clone())));
        }
        // 2) replay persisted events after after_seq
        let replay = self.store.events_after(run_id, after_seq);
        let mut last = after_seq;
        let mut closed = false;
        for ev in &replay {
            if channel.send(ev.clone()).is_err() {
                closed = true;
                break;
            }
            last = ev.seq;
        }
        // 3) flush buffered live events with seq > last, then go live
        let buffered = {
            let mut rep = self.replaying.lock().unwrap();
            rep.remove(&sub_id).map(|(_, buf)| buf).unwrap_or_default()
        };
        if !closed {
            for ev in buffered {
                if ev.seq > last && channel.send(ev).is_err() {
                    closed = true;
                    break;
                }
            }
        }
        if closed {
            let mut subs = self.subscribers.lock().unwrap();
            if let Some(list) = subs.get_mut(run_id) {
                list.retain(|(id, _)| *id != sub_id);
                if list.is_empty() { subs.remove(run_id); }
            }
        }
    }

    pub fn subscribe_mpsc(&self, run_id: &str) -> mpsc::Receiver<RunEvent> {
        let sub_id = self.next_sub_id.fetch_add(1, Ordering::Relaxed);
        let (tx, rx) = mpsc::channel();
        let mut subs = self.subscribers.lock().unwrap();
        subs.entry(run_id.to_string()).or_default().push((sub_id, Subscriber::Mpsc(tx)));
        rx
    }

    pub fn cancel(&self, run_id: &str) -> Result<(), CommandError> {
        let rec = self.store.get_run(run_id).ok_or_else(|| CommandError::new("run_not_found", "run not found", None))?;
        if matches!(rec.status.as_str(), "done" | "failed" | "cancelled" | "interrupted") {
            return Ok(());
        }
        let was_queued = rec.status == "queued";
        let cancel_err = if was_queued {
            Some(CommandError::new("cancelled", "Run cancelled", None))
        } else {
            None
        };
        self.transition(run_id, &Cmd::Cancel, serde_json::json!({}), cancel_err, None);
        let pgid = {
            let active = self.active.lock().unwrap();
            active.get(run_id).map(|a| {
                a.cancel.store(true, std::sync::atomic::Ordering::SeqCst);
                a.pgid
            })
        };
        if let Some(pgid) = pgid {
            // A SIGSTOP-paused group ignores TERM until continued.
            procutil::kill_group(pgid, "-CONT");
            procutil::kill_group(pgid, "-TERM");
            std::thread::spawn(move || {
                std::thread::sleep(procutil::KILL_GRACE);
                procutil::kill_group(pgid, "-KILL");
            });
        } else if was_queued {
            finish_side_effects(self, run_id);
        } else if matches!(rec.status.as_str(), "awaiting_approval" | "awaiting_input") {
            // Pre-run pause: the waiter thread observes `cancelling`
            // and finalises. If it is somehow gone, finalise here.
            let eng_run = run_id.to_string();
            let _ = eng_run;
        }
        Ok(())
    }

    pub fn kill_all(&self) {
        let pgids: Vec<i32> = self.active.lock().unwrap().values().map(|a| a.pgid).collect();
        for p in &pgids { procutil::kill_group(*p, "-CONT"); procutil::kill_group(*p, "-TERM"); }
        std::thread::sleep(Duration::from_millis(400));
        for p in &pgids { procutil::kill_group(*p, "-KILL"); }
    }

    // ---- pins ----
    pub fn pin_get(&self, thread_root: &str) -> Option<ThreadPin> {
        let conn = self.store.conn.lock().ok()?;
        conn.query_row("SELECT thread_root,provider,model,cwd FROM thread_pins WHERE thread_root=?1",
            params![thread_root], |r| Ok(ThreadPin { thread_root: r.get(0)?, provider: r.get(1)?, model: r.get(2)?, cwd: r.get(3)? })).ok()
    }
    pub fn pin_set(&self, pin: &ThreadPin) -> Result<(), String> {
        let conn = self.store.conn.lock().map_err(|e| e.to_string())?;
        conn.execute("INSERT INTO thread_pins(thread_root,provider,model,cwd,updated_at) VALUES(?1,?2,?3,?4,?5) ON CONFLICT(thread_root) DO UPDATE SET provider=?2,model=?3,cwd=?4,updated_at=?5",
            params![pin.thread_root, pin.provider, pin.model, pin.cwd, now()]).map_err(|e| e.to_string())?;
        Ok(())
    }
}

pub type SharedEngine = std::sync::Arc<Engine>;

// ---------------------------------------------------------------- start
pub struct StartArgs {
    pub run_id: Option<String>,
    pub thread_root: Option<String>,
    pub message_id: Option<String>,
    pub provider: String,
    pub model: String,
    pub prompt: String,
    pub cwd: String,
    pub context_chars: i64,
    pub permission_mode: String,
    /// act | plan (Round 2 Plan/Act).
    pub run_mode: String,
    pub plan_id: Option<String>,
}

/// Canonical model id for a provider route. Aliases a user picks in
/// the UI ("sonnet") must never reach a CLI raw: Claude Code maps
/// them to ids this account cannot use (observed: "sonnet" ->
/// claude-sonnet-5-5, model_not_found). Local-model names only make
/// sense on local endpoints, never on first-party Claude.
pub fn normalize_model(provider: &str, model: &str) -> Result<String, CommandError> {
    let m = model.trim();
    match provider {
        "claude-code" => {
            let lower = m.to_lowercase();
            let localish = ["qwen", "llama", "mistral", "deepseek", "gemma", "phi-"]
                .iter().any(|k| lower.contains(k)) || lower.contains(':');
            if localish {
                return Err(CommandError::new("model_unavailable",
                    format!("'{m}' is a local-model name and cannot run on Claude Code. Pick a Claude model, or run local models through a local endpoint provider (Ollama / LM Studio)."), None));
            }
            Ok(match lower.as_str() {
                "" | "default" | "sonnet" => "claude-sonnet-4-5".to_string(),
                "opus" => "claude-opus-4-1".to_string(),
                "haiku" => "claude-haiku-4-5".to_string(),
                _ => m.to_string(),
            })
        }
        "gemini" => Ok(match m.to_lowercase().as_str() {
            "pro" => "gemini-2.5-pro".to_string(),
            "flash" => "gemini-2.5-flash".to_string(),
            _ => m.to_string(),
        }),
        _ => Ok(m.to_string()),
    }
}

/// Claude Code honours ANTHROPIC_BASE_URL from ~/.claude/settings.json
/// above process env. When that points at a localhost service that is
/// not an Anthropic-compatible API (observed: a search engine on
/// :8080), every run fails with a misleading "model may not exist".
/// Detect it up front and say what is actually wrong. Only the base
/// URL value is read — never tokens or keys.
pub fn claude_local_endpoint_check() -> Result<(), CommandError> {
    let settings = crate::paths::home().join(".claude/settings.json");
    let raw = match std::fs::read_to_string(&settings) { Ok(r) => r, Err(_) => return Ok(()) };
    let v: serde_json::Value = match serde_json::from_str(&raw) { Ok(v) => v, Err(_) => return Ok(()) };
    let base = v.get("env").and_then(|e| e.get("ANTHROPIC_BASE_URL")).and_then(|b| b.as_str()).unwrap_or("").trim().trim_end_matches('/').to_string();
    if base.is_empty() { return Ok(()); }
    let host = base.split("://").nth(1).unwrap_or("").split(['/', ':']).next().unwrap_or("");
    if !matches!(host, "localhost" | "127.0.0.1" | "::1" | "[::1]") { return Ok(()); }
    let url = format!("{base}/v1/models");
    let out = std::process::Command::new("curl").args(["-s", "-m", "2", &url]).output();
    let ok = out.as_ref().map(|o| {
        serde_json::from_slice::<serde_json::Value>(&o.stdout)
            .map(|j| j.get("data").map(|d| d.is_array()).unwrap_or(false))
            .unwrap_or(false)
    }).unwrap_or(false);
    if ok { return Ok(()); }
    Err(CommandError::new("provider_misconfigured",
        format!("Claude Code is configured to use a local endpoint ({base}) that is not answering as an Anthropic API, so runs fail before reaching a model. Start your local model proxy on that port, or remove ANTHROPIC_BASE_URL from ~/.claude/settings.json and sign in with `claude /login` to use your Anthropic account."),
        Some(format!("GET {url} did not return an Anthropic-style model list"))))
}

pub fn start_run(engine: SharedEngine, mut args: StartArgs) -> Result<String, CommandError> {
    args.model = normalize_model(&args.provider, &args.model)?;
    if args.provider == "claude-code" { claude_local_endpoint_check()?; }
    // Director layer (Phase 2): trust-tier enforcement caps permission
    // before anything spawns; the directing prompt (DIRECTOR.md core +
    // model profile pack) is composed here so the stored prompt is the
    // evidence. Fixtures/local scripts keep raw prompts (their own gates).
    crate::director::spawn_escalation_watcher(engine.clone());
    args.permission_mode = crate::director::enforce_tier(&engine, &args)?;
    let director_evidence = if crate::director::tier_exempt(&args.provider) && args.provider != "muse-bridge" && args.provider != "local" {
        String::new()
    } else {
        let (composed, evidence) = crate::director::compose_prompt(&engine, &args.provider, &args.model, &args.prompt);
        if composed.chars().count() <= PROMPT_MAX_CHARS { args.prompt = composed; }
        evidence
    };
    if args.prompt.chars().count() > PROMPT_MAX_CHARS {
        return Err(CommandError::new("prompt_too_large", format!("prompt exceeds {PROMPT_MAX_CHARS} characters"), None));
    }
    if args.prompt.trim().is_empty() {
        return Err(CommandError::new("prompt_empty", "prompt is empty", None));
    }
    let run_id = args.run_id.clone().unwrap_or_else(|| format!("run-{}", crate::timeutil::new_id()));
    // idempotency: receipts key runId:start
    {
        let conn = engine.store.conn.lock().map_err(|e| CommandError::new("store_error", e.to_string(), None))?;
        let key = format!("{run_id}:0");
        let exists: bool = conn.query_row("SELECT COUNT(*) FROM receipts WHERE idempotency_key=?1", params![key], |r| r.get::<_, i64>(0)).unwrap_or(0) > 0;
        if exists {
            return Err(CommandError::new("duplicate_run", format!("run {run_id} already exists"), None));
        }
        let ts = now();
        conn.execute("INSERT INTO runs(run_id,thread_root,message_id,provider,model,status,prompt,cwd,context_chars,permission_mode,created_at,updated_at,run_mode,plan_id,director_json) VALUES(?1,?2,?3,?4,?5,'queued',?6,?7,?8,?9,?10,?10,?11,?12,?13)",
            params![run_id, args.thread_root, args.message_id, args.provider, args.model, args.prompt, args.cwd, args.context_chars, args.permission_mode, ts, args.run_mode, args.plan_id, director_evidence])
            .map_err(|e| CommandError::new("store_error", e.to_string(), None))?;
        conn.execute("INSERT INTO receipts(idempotency_key,run_id,ts) VALUES(?1,?2,?3)", params![key, run_id, ts])
            .map_err(|e| CommandError::new("store_error", e.to_string(), None))?;
    }
    if let Some(ev) = engine.append_event(&run_id, "queued", serde_json::json!({"provider": args.provider, "model": args.model}), Some("queued"), None, None, None, None) {
        engine.publish(&ev);
    }
    if !director_evidence.is_empty() {
        engine.director_event(&run_id, "director_prompt", serde_json::from_str(&director_evidence).unwrap_or_else(|_| serde_json::json!({})));
    }
    let eng = engine.clone();
    let rid = run_id.clone();
    std::thread::spawn(move || execute(eng, rid, args));
    Ok(run_id)
}

fn execute(engine: SharedEngine, run_id: String, mut args: StartArgs) {
    if let Some(rec) = engine.store.get_run(&run_id) {
        if matches!(rec.status.as_str(), "done" | "failed" | "cancelled" | "interrupted") {
            return;
        }
    }
    // Effective permission: stored per-thread mode wins when present.
    if let Some(root) = &args.thread_root {
        if let Some(row) = engine.thread_state_row(root) {
            args.permission_mode = row.2;
        }
    }
    engine.transition(&run_id, &Cmd::Start, serde_json::json!({}), None, None);
    // Plan mode: create (or reuse on resume) the plan row and wrap
    // the prompt with the step-marker instruction.
    if args.run_mode == "plan" {
        let existing = engine.store.get_run(&run_id).and_then(|r| r.plan_id);
        let plan_id = match existing {
            Some(pid) => pid,
            None => {
                let revision = args.thread_root.as_deref().map(|root| {
                    let conn = engine.store.conn.lock().ok();
                    conn.and_then(|c| c.query_row("SELECT COALESCE(MAX(revision),0)+1 FROM plans WHERE thread_root=?1", params![root], |r| r.get::<_, i64>(0)).ok()).unwrap_or(1)
                }).unwrap_or(1);
                engine.create_plan(&run_id, args.thread_root.as_deref(), revision).unwrap_or_default()
            }
        };
        args.plan_id = Some(plan_id);
        if !args.prompt.contains("[CodeVeen Plan mode]") {
            args.prompt = format!("{}{}", args.prompt, PLAN_INSTRUCTION);
        }
    }
    // Pre-run approval gate (supervised mutation runs): the run
    // pauses durably BEFORE any process spawns. Allow executes
    // exactly once (exec receipt); deny returns the message.
    // An approved plan's execution run carries plan_id in act mode:
    // the plan approval already authorized it, so the pre-run gate
    // must not pause it again (mid-run approvals still apply).
    let plan_execution = args.plan_id.is_some() && args.run_mode == "act";
    if !plan_execution && needs_preapproval(&args.provider, &args.prompt, &args.run_mode, &args.permission_mode) {
        let tool = args.provider.clone();
        let target = args.cwd.clone();
        if engine.grant_matches(args.thread_root.as_deref(), "command", &tool, &target) {
            if let Some(ev) = engine.append_event(&run_id, "approval_auto_granted", serde_json::json!({ "tool": tool, "target": target }), None, None, None, None, None) {
                engine.publish(&ev);
            }
        } else {
            let detail = planned_action_summary(&args.provider, &args.cwd, &args.prompt, &args.permission_mode);
            let approval = engine.create_approval(Some(&run_id), args.thread_root.as_deref(), "command", &tool, &target, &detail, "");
            let approval_id = approval.map(|a| a.id).unwrap_or_default();
            engine.transition(&run_id, &Cmd::AwaitApproval, serde_json::json!({ "approval_id": approval_id }), None, None);
            match wait_for_decision(&engine, &approval_id, &run_id) {
                Decision::AllowOnce | Decision::AllowThread => {
                    // Exactly-once execution claim.
                    let claimed = {
                        let conn = engine.store.conn.lock().ok();
                        conn.map(|c| c.execute("INSERT INTO receipts(idempotency_key,run_id,ts) VALUES(?1,?2,?3)", params![format!("{run_id}:exec"), run_id, now()]).is_ok()).unwrap_or(false)
                    };
                    if !claimed {
                        return; // another waiter already executed this run
                    }
                    engine.transition(&run_id, &Cmd::Resume, serde_json::json!({ "approval_id": approval_id }), None, None);
                }
                Decision::Deny(msg) => {
                    engine.output_event(&run_id, "stderr", &format!("[approval denied] {msg}\n"));
                    engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({ "approval_id": approval_id, "message": msg }),
                        Some(CommandError::new("approval_denied", "Run denied at approval", Some(msg))), None);
                    finish_side_effects(&engine, &run_id);
                    finalize_plan_outcome(&engine, &run_id);
                    return;
                }
                Decision::Cancelled => {
                    engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({ "cancelled": true }),
                        Some(CommandError::new("cancelled", "Run cancelled", None)), None);
                    finish_side_effects(&engine, &run_id);
                    finalize_plan_outcome(&engine, &run_id);
                    return;
                }
            }
        }
    }
    // Approved local script (digest-gated by its approval).
    if args.provider == "local-script" {
        let script = args.prompt.clone();
        run_process(engine.clone(), run_id.clone(), PathBuf::from("/bin/sh"), vec![script], None, &args);
        finalize_plan_outcome(&engine, &run_id);
        return;
    }
    // Fixture providers (autotest/proofs only, env-gated in resolve).
    if let Some(fx) = crate::providers::fixture_target(&args.provider) {
        run_process(engine.clone(), run_id.clone(), fx.0, fx.1, Some(args.prompt.clone()), &args);
        finalize_plan_outcome(&engine, &run_id);
        return;
    }
    if args.provider == "local" || args.provider == "muse-bridge" {
        run_bridge(engine.clone(), run_id.clone(), &args);
        finalize_plan_outcome(&engine, &run_id);
        return;
    }
    if args.provider == "claude-code" && args.permission_mode == "ask" {
        let snap_cwd = PathBuf::from(&args.cwd);
        let snap_cwd = if snap_cwd.is_dir() { snap_cwd } else { paths::project_root() };
        if let Some(msg) = crate::providers::claude_ask_requires_prompt_tool(
            &args.permission_mode,
            &snap_cwd,
            &run_id,
            args.thread_root.as_deref(),
        ) {
            engine.transition(
                &run_id,
                &Cmd::ExitFail,
                serde_json::json!({ "code": "ask_mode_unavailable" }),
                Some(CommandError::new("ask_mode_unavailable", msg, None)),
                None,
            );
            finish_side_effects(&engine, &run_id);
            finalize_plan_outcome(&engine, &run_id);
            return;
        }
    }
    // Destructive Command Guard: active across Ask, Auto, AND Full access.
    if let Some(hit) = crate::safety::check_destructive_prompt(&args.prompt) {
        engine.transition(
            &run_id,
            &Cmd::ExitFail,
            serde_json::json!({ "guard_rule": hit.rule }),
            Some(CommandError::new("destructive_command_blocked", hit.reason, None)),
            None,
        );
        finish_side_effects(&engine, &run_id);
        finalize_plan_outcome(&engine, &run_id);
        return;
    }

    // Pre-run restore point (includes untracked & gitignored files like .env) so any run can be undone in 1 click.
    if args.run_mode != "plan" {
        let snap_cwd = PathBuf::from(&args.cwd);
        let snap_cwd = if snap_cwd.is_dir() { snap_cwd } else { paths::project_root() };
        if let Ok(m) = crate::safety::create_run_snapshot(&run_id, &snap_cwd) {
            if let Some(ev) = engine.append_event(
                &run_id,
                "snapshot_created",
                serde_json::json!({ "run_id": run_id, "files": m.backed_up.len(), "bytes": m.total_bytes }),
                None, None, None, None, None,
            ) {
                engine.publish(&ev);
            }
        }
    }

    // Inject safety guard + context/long-term memory + enabled skills + MCP context if they fit within PROMPT_MAX_CHARS.
    let mut extras = Vec::new();
    extras.push(crate::safety::guard_prompt_note().to_string());
    let mem_cwd = PathBuf::from(&args.cwd);
    let mem_cwd = if mem_cwd.is_dir() { mem_cwd } else { paths::project_root() };
    let mem = crate::memory::memory_prompt_context(&mem_cwd, args.thread_root.as_deref());
    let has_mem = !mem.is_empty();
    if has_mem { extras.push(mem); }
    let sk = crate::skills::enabled_skills_prompt_context();
    let has_skills = !sk.is_empty();
    if has_skills { extras.push(sk); }
    let mcp = crate::providers::mcp_prompt_context();
    let has_mcp = !mcp.is_empty();
    if has_mcp { extras.push(mcp); }
    if !extras.is_empty() {
        let prefix = extras.join("\n\n");
        let combined = format!("{prefix}\n\n---\n\n{}", args.prompt);
        let combined_len = combined.chars().count();
        if combined_len <= PROMPT_MAX_CHARS {
            args.prompt = combined;
        } else {
            // Dropping this silently is indistinguishable, from the user's
            // side, from an agent that ignores its rules — the skill text and
            // MCP tool docs just are not there, and nothing says so. Record
            // the omission on the run so the thread can show it.
            let mut dropped: Vec<&str> = Vec::new();
            if has_mem { dropped.push("memory"); }
            if has_skills { dropped.push("skills"); }
            if has_mcp { dropped.push("mcp_tools"); }
            engine.output_event(
                &run_id,
                "stderr",
                &format!(
                    "[context] {} not attached: instructions would have been {} chars, budget {}.\n",
                    dropped.join(" + "),
                    combined_len,
                    PROMPT_MAX_CHARS
                ),
            );
            if let Some(ev) = engine.append_event(
                &run_id,
                "context_trimmed",
                serde_json::json!({
                    "dropped": dropped,
                    "would_be_chars": combined_len,
                    "budget_chars": PROMPT_MAX_CHARS,
                    "prompt_chars": args.prompt.chars().count(),
                }),
                None, None, None, None, None,
            ) {
                engine.publish(&ev);
            }
        }
    }
    let run_cwd = {
        let p = PathBuf::from(&args.cwd);
        if p.is_dir() { p } else { paths::project_root() }
    };
    let resolved = crate::providers::resolve_run_target(&args.provider, &args.model, &args.permission_mode, &run_id)
        .map(|t| {
            crate::providers::fill_prompt(
                &args.provider,
                t,
                &args.prompt,
                &args.model,
                &args.permission_mode,
                &run_id,
                &run_cwd,
                args.thread_root.as_deref(),
            )
        });
    match resolved {
        Ok(crate::providers::RunTarget::Cli { program, argv, stdin_prompt }) => {
            run_process(engine.clone(), run_id.clone(), program, argv, stdin_prompt, &args);
        }
        Ok(crate::providers::RunTarget::Endpoint { base_url, model, key, kind, headers }) => {
            run_endpoint(engine.clone(), run_id.clone(), base_url, model, key, kind, headers, &args);
        }
        Err(e) => {
            engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}), Some(e), None);
            finish_side_effects(&engine, &run_id);
        }
    }
    finalize_plan_outcome(&engine, &run_id);
}

fn run_process(engine: SharedEngine, run_id: String, program: PathBuf, argv: Vec<String>, stdin_prompt: Option<String>, args: &StartArgs) {
    let cwd = PathBuf::from(&args.cwd);
    let cwd = if cwd.is_dir() { cwd } else { paths::project_root() };
    let mut spawn_env: Vec<(String, String)> = if args.provider == "gemini" {
        // The workspace is user-chosen in CodeVeen; Gemini's trust
        // gate would otherwise refuse headless runs there.
        vec![("GEMINI_CLI_TRUST_WORKSPACE".into(), "true".into())]
    } else if args.provider == "opencode" {
        // Inject CodeVeen's built-in stdio MCP server + approved external MCP servers into OpenCode.
        crate::mcp_server::opencode_mcp_env_json(&cwd)
            .map(|j| vec![("OPENCODE_CONFIG_CONTENT".into(), j)])
            .unwrap_or_default()
    } else {
        vec![]
    };
    // Provider credentials from the OS keyring (Gemini API key).
    spawn_env.extend(crate::providers::cli_env_extras(&args.provider));
    let mut sp = match procutil::spawn_grouped(&program, &argv, &cwd, Some(&crate::providers::spawn_path()), &spawn_env, stdin_prompt.is_some()) {
        Ok(s) => s,
        Err(e) => {
            engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}),
                Some(CommandError::new("spawn_failed", e, None)), None);
            finish_side_effects(&engine, &run_id);
            return;
        }
    };
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    // Record the pgid durably: boot orphan cleanup + mid-run pause
    // detection across restarts depend on it.
    if let Ok(conn) = engine.store.conn.lock() {
        let _ = conn.execute("UPDATE runs SET pgid=?1 WHERE run_id=?2", params![sp.pgid, run_id]);
    }
    let stdin_slot: std::sync::Arc<Mutex<Option<std::process::ChildStdin>>> = std::sync::Arc::new(Mutex::new(None));
    // Register BEFORE readers start: cancel can never miss the child.
    engine.active.lock().unwrap().insert(run_id.clone(), ActiveRun { pgid: sp.pgid, cancel: cancel.clone(), stdin: stdin_slot.clone() });
    if let Some(p) = stdin_prompt {
        if let Some(mut si) = sp.stdin.take() {
            if args.provider == "fixture-question" {
                // Only the question fixture speaks the interactive
                // protocol: frame the prompt, then keep stdin open
                // for the ANSWER line.
                let slot = stdin_slot.clone();
                std::thread::spawn(move || {
                    let _ = si.write_all(p.as_bytes());
                    let _ = si.write_all(b"\n[[CODEVEEN-PROMPT-END]]\n");
                    let _ = si.flush();
                    *slot.lock().unwrap() = Some(si);
                });
            } else if args.provider.starts_with("fixture-") {
                // Other fixtures read the prompt (to PROMPT-END or
                // EOF) and then work: frame it and close stdin so
                // read-to-EOF fixtures cannot deadlock.
                std::thread::spawn(move || {
                    let _ = si.write_all(p.as_bytes());
                    let _ = si.write_all(b"\n[[CODEVEEN-PROMPT-END]]\n");
                    let _ = si.flush();
                });
            } else {
                std::thread::spawn(move || { let _ = si.write_all(p.as_bytes()); });
            }
        }
    }
    let (tx, rx) = mpsc::channel::<(String, String)>();
    fn reader<R: std::io::Read + Send + 'static>(pipe: Option<R>, stream: &'static str, tx: mpsc::Sender<(String, String)>) {
        if let Some(p) = pipe {
            std::thread::spawn(move || {
                let mut br = BufReader::new(p);
                let mut emitted: usize = 0;
                let mut marker_sent = false;
                loop {
                    let mut buf: Vec<u8> = Vec::new();
                    match br.read_until(b'\n', &mut buf) {
                        Ok(0) => break,
                        Ok(_) => {
                            let text = String::from_utf8_lossy(&buf).to_string();
                            emitted += text.len();
                            if emitted > MAX_OUTPUT_CHARS {
                                if !marker_sent {
                                    let _ = tx.send((stream.to_string(), "[output truncated — still draining]\n".to_string()));
                                    marker_sent = true;
                                }
                                continue; // keep draining, discard
                            }
                            // coalesce tiny deltas is handled by line buffering; cap line length
                            let text = if text.len() > 65536 { format!("{}…\n", &text[..65536]) } else { text };
                            if tx.send((stream.to_string(), text)).is_err() { break; }
                        }
                        Err(_) => break,
                    }
                }
            });
        }
    }
    reader(sp.stdout.take(), "stdout", tx.clone());
    reader(sp.stderr.take(), "stderr", tx);
    let started = Instant::now();
    let mut status_code: Option<i32> = None;
    let mut timed_out = false;
    let mut ingest = Ingest::new();
    loop {
        // drain available output (stdout through ingestion: provider
        // JSON, approval/question/plan markers, usage, budgets)
        loop {
            match rx.try_recv() {
                Ok((stream, text)) => {
                    if stream == "stderr" {
                        engine.output_event(&run_id, &stream, &text);
                    } else {
                        ingest_stdout(&engine, &run_id, args, &mut ingest, &text, Some(sp.pgid));
                    }
                }
                Err(_) => break,
            }
        }
        match sp.child.try_wait() {
            Ok(Some(s)) => { status_code = Some(s.code().unwrap_or(-1)); break; }
            Ok(None) => {}
            Err(e) => {
                engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}),
                    Some(CommandError::new("process_error", e.to_string(), None)), None);
                break;
            }
        }
        if cancel.load(std::sync::atomic::Ordering::SeqCst) {
            // cancel() already TERM'd the group; reap here.
            match sp.child.wait() { Ok(s) => status_code = Some(s.code().unwrap_or(-1)), Err(_) => {} }
            break;
        }
        if started.elapsed() > Duration::from_secs(RUN_TIMEOUT_SECS) {
            timed_out = true;
            procutil::terminate_group(&mut sp.child);
            status_code = Some(-1);
            break;
        }
        std::thread::sleep(Duration::from_millis(60));
    }
    // final drain (bounded: grandchild holding pipe cannot hang us)
    let drain_deadline = Instant::now() + Duration::from_secs(2);
    loop {
        match rx.recv_timeout(Duration::from_millis(200)) {
            Ok((stream, text)) => {
                if stream == "stderr" {
                    engine.output_event(&run_id, &stream, &text);
                } else {
                    ingest_stdout(&engine, &run_id, args, &mut ingest, &text, Some(sp.pgid));
                }
            }
            Err(_) => break,
        }
        if Instant::now() > drain_deadline {
            procutil::kill_group(sp.pgid, "-KILL");
            break;
        }
    }
    ingest_flush(&engine, &run_id, args, &mut ingest, Some(sp.pgid));
    engine.active.lock().unwrap().remove(&run_id);
    if args.provider == "aider" {
        let _ = std::fs::remove_file(std::env::temp_dir().join(format!("codeveen-aider-{run_id}.md")));
    }
    let rec = engine.store.get_run(&run_id);
    let was_cancelling = rec.as_ref().map(|r| r.status == "cancelling").unwrap_or(false);
    if was_cancelling || cancel.load(std::sync::atomic::Ordering::SeqCst) {
        engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({"cancelled": true}),
            Some(CommandError::new("cancelled", "Run cancelled", None)), status_code);
    } else if let Some(hit) = ingest.guard_hit.clone() {
        engine.transition(
            &run_id,
            &Cmd::ExitFail,
            serde_json::json!({ "rule": hit.rule, "reason": hit.reason }),
            Some(CommandError::new(
                "destructive_command_blocked",
                hit.reason.clone(),
                Some(format!("rule={}", hit.rule)),
            )),
            status_code,
        );
    } else if let Some(msg) = ingest.denied.clone() {
        engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({ "message": msg }),
            Some(CommandError::new("approval_denied", "Run denied at approval", Some(msg))), status_code);
    } else if ingest.budget_exceeded {
        engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}),
            Some(CommandError::new("budget_exceeded", "Run stopped: hard budget exceeded", None)), status_code);
    } else if timed_out {
        engine.transition(&run_id, &Cmd::Timeout, serde_json::json!({}),
            Some(CommandError::new("timeout", format!("run timed out after {RUN_TIMEOUT_SECS}s"), None)), status_code);
    } else if status_code == Some(0) {
        let out = rec.as_ref().map(|r| r.output.clone()).unwrap_or_default();
        if out.trim().is_empty() {
            engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}),
                Some(CommandError::new("empty_output", "provider exited 0 with no output", None)), status_code);
        } else {
            engine.transition(&run_id, &Cmd::ExitOk, serde_json::json!({}), None, status_code);
        }
    } else {
        let tail = rec.as_ref().map(|r| r.stderr_tail.clone()).unwrap_or_default();
        let code = classify_error(&tail);
        let exit = status_code.unwrap_or(-1);
        let detail = if tail.trim().is_empty() {
            format!("{} exited {exit} without diagnostic output", args.provider)
        } else {
            tail.chars().take(1500).collect::<String>()
        };
        engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}),
            Some(CommandError::new(code, format!("provider exited {exit}"), Some(detail.clone()))), status_code);
        if code == "rate_limited" {
            maybe_auto_limit_handoff(&engine, &run_id, args, &detail);
        }
    }
    finish_side_effects(&engine, &run_id);
}

/// Error taxonomy (spec §3.8): map stderr/exit to stable codes.
pub fn classify_error(stderr_tail: &str) -> &'static str {
    let t = stderr_tail.to_lowercase();
    if t.contains("ineligible") || t.contains("no longer supported") || t.contains("unsupported_client") {
        // e.g. Gemini Code Assist free tier retired for this client:
        // the fix is an API key or another provider, not a re-login.
        "provider_ineligible"
    } else if t.contains("selected model") || t.contains("unrecognized_model") || t.contains("may not exist or you may not have access") {
        "model_unavailable"
    } else if t.contains("not logged in") || t.contains("unauthorized") || t.contains("authentication") || t.contains("401") || t.contains("login required") || t.contains("error authenticating") {
        "provider_not_authenticated"
    } else if t.contains("requires more credits") || t.contains("insufficient credits") || t.contains("rate limit") || t.contains("rate-limited") || t.contains("rate_limit") || t.contains("too many requests") || t.contains("429") || t.contains("quota") || t.contains("usage limit") || t.contains("overloaded") || t.contains("访问量过大") {
        "rate_limited"
    } else if t.contains("context") && (t.contains("too long") || t.contains("exceed") || t.contains("overflow")) {
        "context_overflow"
    } else if t.contains("connection") || t.contains("network") || t.contains("dns") || t.contains("timed out") {
        "network_error"
    } else if t.contains("not found") || t.contains("no such file") {
        "provider_not_installed"
    } else {
        "provider_failed"
    }
}

fn run_endpoint(
    engine: SharedEngine,
    run_id: String,
    base_url: String,
    model: String,
    key: Option<String>,
    kind: String,
    headers: Vec<(String, String)>,
    args: &StartArgs,
) {
    let curl = match crate::providers::find_curl() {
        Some(c) => c,
        None => {
            engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}),
                Some(CommandError::new("provider_not_installed", "curl not found", None)), None);
            finish_side_effects(&engine, &run_id);
            return;
        }
    };
    let anthropic = kind == "anthropic";
    let base = match crate::providers::validate_http_base_url(&base_url) {
        Ok(b) => b,
        Err(e) => {
            engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}), Some(CommandError::new("invalid_endpoint", e, None)), None);
            finish_side_effects(&engine, &run_id);
            return;
        }
    };
    // Request shape per API kind. Both stream; both go through the
    // same runs engine + proof gate as CLI providers.
    let (url, body) = if anthropic {
        (
            format!("{}/v1/messages", crate::providers::origin_root(&base)),
            serde_json::json!({"model": model, "stream": true, "max_tokens": 4096,
                "messages": [{"role": "user", "content": args.prompt}]}).to_string(),
        )
    } else {
        (
            format!("{}/chat/completions", crate::providers::openai_root(&base)),
            serde_json::json!({"model": model, "stream": true, "stream_options": {"include_usage": true},
                "messages": [{"role": "user", "content": args.prompt}]}).to_string(),
        )
    };
    // Per-run temp file (P0-3): concurrent endpoint runs never collide.
    let tmp = std::env::temp_dir().join(format!("codeveen-run-{run_id}.json"));
    {
        use std::os::unix::fs::OpenOptionsExt;
        let f = std::fs::OpenOptions::new().write(true).create(true).truncate(true).mode(0o600).open(&tmp);
        match f { Ok(mut f) => { let _ = f.write_all(body.as_bytes()); }
            Err(e) => {
                engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}),
                    Some(CommandError::new("spawn_failed", format!("could not stage request: {e}"), None)), None);
                finish_side_effects(&engine, &run_id);
                return;
            } }
    }
    let q_url = match crate::providers::curl_quote(&url) {
        Ok(u) => u,
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}), Some(CommandError::new("invalid_endpoint", e, None)), None);
            finish_side_effects(&engine, &run_id);
            return;
        }
    };
    let q_data = match crate::providers::curl_quote(&format!("@{}", tmp.to_string_lossy())) {
        Ok(d) => d,
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}), Some(CommandError::new("spawn_failed", e, None)), None);
            finish_side_effects(&engine, &run_id);
            return;
        }
    };
    // write-out appends the HTTP status after the body so auth /
    // rate-limit failures classify honestly instead of looking like
    // empty successes.
    let mut config = format!("url = {q_url}\nsilent\nshow-error\nno-buffer\nmax-time = {RUN_TIMEOUT_SECS}\nwrite-out = \"\\nCODEVEEN_HTTP:%{{http_code}}\\n\"\nheader = \"Content-Type: application/json\"\ndata-binary = {q_data}\n");
    let mut header_lines: Vec<String> = Vec::new();
    if let Some(k) = &key {
        if !k.is_empty() {
            if anthropic {
                header_lines.push(format!("x-api-key: {k}"));
            } else {
                header_lines.push(format!("Authorization: Bearer {k}"));
            }
        }
    }
    if anthropic {
        header_lines.push("anthropic-version: 2023-06-01".into());
    }
    for (n, v) in &headers {
        header_lines.push(format!("{n}: {v}"));
    }
    for h in &header_lines {
        match crate::providers::curl_quote(h) {
            Ok(q) => config.push_str(&format!("header = {q}\n")),
            Err(e) => {
                let _ = std::fs::remove_file(&tmp);
                engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}), Some(CommandError::new("invalid_endpoint", e, None)), None);
                finish_side_effects(&engine, &run_id);
                return;
            }
        }
    }
    let cwd = PathBuf::from(&args.cwd);
    let run_cwd = if cwd.is_dir() { cwd.clone() } else { paths::project_root() };
    let mut sp = match procutil::spawn_grouped(&curl, &["-K".into(), "-".into()], &run_cwd, None, &[], true) {
        Ok(s) => s,
        Err(e) => {
            let _ = std::fs::remove_file(&tmp);
            engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}), Some(CommandError::new("spawn_failed", e, None)), None);
            finish_side_effects(&engine, &run_id);
            return;
        }
    };
    let cancel = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    if let Ok(conn) = engine.store.conn.lock() {
        let _ = conn.execute("UPDATE runs SET pgid=?1 WHERE run_id=?2", params![sp.pgid, run_id]);
    }
    engine.active.lock().unwrap().insert(run_id.clone(), ActiveRun { pgid: sp.pgid, cancel: cancel.clone(), stdin: std::sync::Arc::new(Mutex::new(None)) });
    if let Some(mut si) = sp.stdin.take() { let _ = si.write_all(config.as_bytes()); }
    // Drain stderr concurrently on its own thread so curl can never pipe-deadlock.
    let err_handle = sp.stderr.take().map(|err_pipe| {
        let eng = engine.clone();
        let rid = run_id.clone();
        std::thread::spawn(move || {
            let mut br = BufReader::new(err_pipe);
            let mut buf = Vec::new();
            while br.read_until(b'\n', &mut buf).unwrap_or(0) > 0 {
                let text = String::from_utf8_lossy(&buf).to_string();
                eng.output_event(&rid, "stderr", &text);
                buf.clear();
            }
        })
    });
    let mut ok = true;
    let mut detail = String::new();
    let mut error_code = "provider_failed".to_string();
    let mut http_status: u16 = 0;
    let mut saw_output = false;
    let mut pending = String::new();
    let mut ingest = Ingest::new();
    let feed_text = |engine: &SharedEngine, run_id: &str, args: &StartArgs, ingest: &mut Ingest, pending: &mut String, text: &str, pgid: i32| -> bool {
        pending.push_str(text);
        while let Some(pos) = pending.find('\n') {
            let line_out: String = pending.drain(..=pos).collect();
            ingest_stdout(engine, run_id, args, ingest, &line_out, Some(pgid));
            if ingest.denied.is_some() || ingest.budget_exceeded || ingest.guard_hit.is_some() {
                return false;
            }
        }
        true
    };
    if let Some(out) = sp.stdout.take() {
        let reader = BufReader::new(out);
        for line in reader.lines() {
            if cancel.load(std::sync::atomic::Ordering::SeqCst) { ok = false; detail = "cancelled".into(); break; }
            let Ok(l) = line else { break };
            if let Some(code) = l.trim().strip_prefix("CODEVEEN_HTTP:") {
                http_status = code.trim().parse().unwrap_or(0);
                continue;
            }
            let Some(data) = l.strip_prefix("data:") else {
                // Non-SSE line: an HTTP error body arrives as plain
                // JSON. Surface it and let the status classify below.
                let trimmed = l.trim();
                if !trimmed.is_empty() && !trimmed.starts_with(':') && !trimmed.starts_with("event:") {
                    let snippet = crate::providers::provider_error_snippet(trimmed);
                    if !snippet.is_empty() {
                        engine.output_event(&run_id, "stderr", &format!("endpoint error: {snippet}\n"));
                        if detail.is_empty() {
                            detail = snippet;
                        }
                    } else {
                        engine.output_event(&run_id, "stderr", &format!("{l}\n"));
                    }
                }
                continue;
            };
            let data = data.trim();
            if data == "[DONE]" { break; }
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(data) {
                if let Some(err) = v.get("error") {
                    let snippet = crate::providers::provider_error_snippet(&v.to_string());
                    engine.output_event(&run_id, "stderr", &format!("endpoint error: {err}\n"));
                    ok = false;
                    detail = if snippet.is_empty() { "endpoint returned an error".into() } else { snippet };
                    error_code = "provider_failed".into();
                    break;
                }
                if anthropic {
                    // Anthropic Messages SSE: content_block_delta /
                    // text_delta carries text; message_delta carries
                    // output usage; message_start carries input usage.
                    let etype = v.get("type").and_then(|x| x.as_str()).unwrap_or("");
                    if etype == "content_block_delta" {
                        if let Some(text) = v.get("delta").and_then(|d| d.get("text")).and_then(|x| x.as_str()) {
                            saw_output = true;
                            if !feed_text(&engine, &run_id, args, &mut ingest, &mut pending, text, sp.pgid) {
                                ok = false;
                                detail = if ingest.budget_exceeded { "budget_exceeded".into() } else { "approval_denied".into() };
                                break;
                            }
                        }
                    } else if etype == "message_start" {
                        let input_tokens = v.get("message").and_then(|m| m.get("usage")).and_then(|u| u.get("input_tokens")).and_then(|x| x.as_i64()).unwrap_or(0);
                        if input_tokens > 0 {
                            ingest_usage(&engine, &run_id, args, &mut ingest, UsageAcc { input_tokens, output_tokens: 0, reported_cost: None, source: "endpoint usage (provider-reported tokens)".into() }, Some(sp.pgid));
                        }
                    } else if etype == "message_delta" {
                        let output_tokens = v.get("usage").and_then(|u| u.get("output_tokens")).and_then(|x| x.as_i64()).unwrap_or(0);
                        if output_tokens > 0 {
                            ingest_usage(&engine, &run_id, args, &mut ingest, UsageAcc { input_tokens: 0, output_tokens, reported_cost: None, source: "endpoint usage (provider-reported tokens)".into() }, Some(sp.pgid));
                        }
                    }
                } else {
                    if let Some(delta) = v.get("choices").and_then(|c| c.get(0)).and_then(|c| c.get("delta")).and_then(|d| d.get("content")).and_then(|c| c.as_str()) {
                        saw_output = true;
                        if !feed_text(&engine, &run_id, args, &mut ingest, &mut pending, delta, sp.pgid) {
                            ok = false;
                            detail = if ingest.budget_exceeded { "budget_exceeded".into() } else { "approval_denied".into() };
                            break;
                        }
                    }
                    if let Some(usage) = v.get("usage") {
                        let delta = UsageAcc {
                            input_tokens: usage.get("prompt_tokens").and_then(|x| x.as_i64()).unwrap_or(0),
                            output_tokens: usage.get("completion_tokens").and_then(|x| x.as_i64()).unwrap_or(0),
                            reported_cost: None,
                            source: "endpoint usage (provider-reported tokens)".into(),
                        };
                        if delta.input_tokens > 0 || delta.output_tokens > 0 {
                            ingest_usage(&engine, &run_id, args, &mut ingest, delta, Some(sp.pgid));
                        }
                    }
                }
            }
        }
    }
    if !pending.is_empty() { ingest_stdout(&engine, &run_id, args, &mut ingest, &pending, Some(sp.pgid)); }
    ingest_flush(&engine, &run_id, args, &mut ingest, Some(sp.pgid));
    let code = sp.child.wait().map(|s| s.code().unwrap_or(-1)).unwrap_or(-1);
    if let Some(h) = err_handle { let _ = h.join(); }
    engine.active.lock().unwrap().remove(&run_id);
    let _ = std::fs::remove_file(&tmp);
    // Honest HTTP classification: a non-200 (or a transport failure)
    // is a failed run with a specific code, never an empty success.
    if ok && http_status >= 400 {
        ok = false;
        error_code = crate::providers::http_run_error_code(http_status).to_string();
        let (_, words) = crate::providers::http_error_words(http_status, "POST chat");
        detail = if detail.is_empty() { words } else { format!("{words} Server said: {detail}") };
    } else if ok && http_status == 0 && code != 0 {
        ok = false;
        error_code = "network_error".into();
        detail = format!("endpoint unreachable (curl exit {code}) — is the server running at {base}?");
    } else if ok && http_status == 200 && !saw_output && code == 0 {
        // 200 with no streamed text: keep ok (some servers answer
        // with empty content) but say so in the run detail.
        detail = "endpoint answered HTTP 200 with no text".into();
    }
    let rec = engine.store.get_run(&run_id);
    let was_cancelling = rec.as_ref().map(|r| r.status == "cancelling").unwrap_or(false);
    if was_cancelling || cancel.load(std::sync::atomic::Ordering::SeqCst) {
        // Cancelled endpoint runs report cancelled — never ok=true (P0-3).
        engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({"cancelled": true}),
            Some(CommandError::new("cancelled", "Run cancelled", None)), Some(code));
    } else if let Some(hit) = ingest.guard_hit.clone() {
        engine.transition(
            &run_id,
            &Cmd::ExitFail,
            serde_json::json!({ "rule": hit.rule, "reason": hit.reason }),
            Some(CommandError::new(
                "destructive_command_blocked",
                hit.reason.clone(),
                Some(format!("rule={}", hit.rule)),
            )),
            Some(code),
        );
    } else if let Some(msg) = ingest.denied.clone() {
        engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({ "message": msg }),
            Some(CommandError::new("approval_denied", "Run denied at approval", Some(msg))), Some(code));
    } else if ingest.budget_exceeded {
        engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}),
            Some(CommandError::new("budget_exceeded", "Run stopped: hard budget exceeded", None)), Some(code));
    } else if ok && code == 0 {
        engine.transition(&run_id, &Cmd::ExitOk, serde_json::json!({}), None, Some(code));
    } else {
        let classified = if error_code == "provider_failed" {
            classify_error(&detail).to_string()
        } else {
            error_code.clone()
        };
        engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}),
            Some(CommandError::new(&classified, if detail.is_empty() { format!("endpoint run failed (curl exit {code})") } else { detail.clone() }, None)), Some(code));
        if classified == "rate_limited" {
            maybe_auto_limit_handoff(&engine, &run_id, args, &detail);
        }
    }
    finish_side_effects(&engine, &run_id);
}

fn run_bridge(engine: SharedEngine, run_id: String, args: &StartArgs) {
    // Local bridge kind: message already claimed by send_message when it has a
    // message_id; standalone runs write their own inbox entry.
    let msg_id = match &args.message_id {
        Some(id) => id.clone(),
        None => match crate::bridge::write_inbox_cwd(&args.prompt, args.thread_root.clone(), None, vec![], "desktop", Some(args.cwd.clone()), Some(args.model.clone())) {
            Ok(id) => id,
            Err(e) => {
                engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({}),
                    Some(CommandError::new("bridge_failed", e, None)), None);
                return;
            }
        },
    };
    engine.output_event(&run_id, "stderr", &format!("sent to agent bridge as {msg_id} — waiting for the agent…\n"));
    let dir = paths::bridge_dir();
    let reply_path = dir.join("outbox").join(format!("{msg_id}.md"));
    let status_path = dir.join("outbox").join(format!("{msg_id}.status"));
    let started = Instant::now();
    let mut last_status = String::new();
    loop {
        let rec = engine.store.get_run(&run_id);
        if rec.as_ref().map(|r| r.status == "cancelling").unwrap_or(false) {
            engine.transition(&run_id, &Cmd::ExitFail, serde_json::json!({"cancelled": true}),
                Some(CommandError::new("cancelled", "Run cancelled (bridge message may still complete)", None)), None);
            return;
        }
        if let Ok(reply) = std::fs::read_to_string(&reply_path) {
            if !reply.trim().is_empty() {
                engine.output_event(&run_id, "stdout", &reply);
                engine.transition(&run_id, &Cmd::ExitOk, serde_json::json!({}), None, Some(0));
                return;
            }
        }
        if let Ok(st) = std::fs::read_to_string(&status_path) {
            let st = st.trim().to_string();
            if !st.is_empty() && st != last_status {
                last_status = st.clone();
                engine.output_event(&run_id, "stderr", &format!("{st}\n"));
            }
        }
        if started.elapsed() > Duration::from_secs(RUN_TIMEOUT_SECS) {
            engine.transition(&run_id, &Cmd::Timeout, serde_json::json!({}),
                Some(CommandError::new("timeout", "bridge timed out — is the bridge worker running?", None)), None);
            return;
        }
        std::thread::sleep(Duration::from_millis(800));
    }
}

/// Bridge side-effects for thread runs: done -> reply file + history;
/// failed/cancelled/interrupted -> state file + partial output, NEVER a
/// fake successful reply (P0-5).
fn finish_side_effects(engine: &Engine, run_id: &str) {
    let Some(rec) = engine.store.get_run(run_id) else { return };
    let Some(msg_id) = rec.message_id.clone() else { return };
    if rec.provider == "local" || rec.provider == "muse-bridge" {
        return; // bridge worker owns its own finish
    }
    let user_text = crate::bridge::message_text(&msg_id).unwrap_or_default();
    match rec.status.as_str() {
        "done" => crate::bridge::finish_exchange(&msg_id, &user_text, rec.output.trim()),
        "failed" | "cancelled" | "interrupted" => {
            crate::bridge::finish_failed(&msg_id, &rec.status, rec.error.as_ref(), &rec.output, &rec.stderr_tail);
        }
        _ => {}
    }
}

/// Prefer a different coding agent when the current one hits a usage limit.
fn alternate_handoff_provider(from: &str) -> &'static str {
    match from {
        "claude-code" => "codex",
        "codex" => "claude-code",
        "gemini" | "opencode" | "aider" => "codex",
        _ => "claude-code",
    }
}

/// Auto Limit-Hit Handoff: write a structured packet + context memory so the
/// user can switch providers without re-explaining (research-validated pain).
fn maybe_auto_limit_handoff(engine: &Engine, run_id: &str, args: &StartArgs, detail: &str) {
    let to = alternate_handoff_provider(&args.provider);
    let thread = args.thread_root.clone().unwrap_or_default();
    let cwd = std::path::PathBuf::from(&args.cwd);
    let summary: String = args.prompt.chars().take(400).collect();
    let excerpt: String = {
        let out = engine
            .store
            .get_run(run_id)
            .map(|r| r.output)
            .unwrap_or_default();
        let mut s = String::new();
        if !detail.trim().is_empty() {
            s.push_str(detail.trim());
            s.push_str("\n\n");
        }
        s.push_str(&out.chars().rev().take(1800).collect::<String>().chars().rev().collect::<String>());
        s
    };
    match crate::safety::create_handoff_sync(
        &cwd,
        &thread,
        &args.provider,
        to,
        &summary,
        &excerpt,
        "auto: rate_limited",
    ) {
        Ok(pkt) => {
            engine.output_event(
                run_id,
                "stderr",
                &format!(
                    "[limit-hit-handoff] auto packet ready → {to}\n  file: {}\n  open Handoff in Composer or paste the preamble to continue.\n",
                    pkt.file_path
                ),
            );
            if let Some(ev) = engine.append_event(
                run_id,
                "limit_hit_handoff",
                serde_json::json!({
                    "handoff_id": pkt.id,
                    "from_provider": pkt.from_provider,
                    "to_provider": pkt.to_provider,
                    "file_path": pkt.file_path,
                    "reason": pkt.reason,
                    "prompt_preamble": pkt.prompt_preamble,
                    "changed_files": pkt.changed_files,
                }),
                None,
                None,
                None,
                None,
                None,
            ) {
                engine.publish(&ev);
            }
        }
        Err(e) => {
            engine.output_event(
                run_id,
                "stderr",
                &format!("[limit-hit-handoff] auto create failed: {e}\n"),
            );
        }
    }
}


// ---------------------------------------------------------------- proof gate
// A run is not "done" until its checks pass (Stage 2). The gate runs
// on a worker thread with its own store connection (WAL), writes
// gate_status/gate_json on the run row and a `gate` event. It never
// blocks viewing output — only the done claim.
static GATE_TX: std::sync::OnceLock<mpsc::Sender<String>> = std::sync::OnceLock::new();

fn spawn_gate(run_id: String) {
    let tx = GATE_TX.get_or_init(|| {
        let (tx, rx) = mpsc::channel::<String>();
        std::thread::spawn(move || {
            let store = match open_store() {
                Ok(s) => s,
                Err(_) => return,
            };
            while let Ok(rid) = rx.recv() {
                evaluate_gate(&store, &rid);
            }
        });
        tx
    });
    let _ = tx.send(run_id);
}

fn gate_event(store: &Store, run_id: &str, status: &str) {
    let Ok(mut conn) = store.conn.lock() else { return };
    let Ok(tx) = conn.transaction() else { return };
    let seq: i64 = tx.query_row("SELECT COALESCE(MAX(seq),0)+1 FROM events WHERE run_id=?1", params![run_id], |r| r.get(0)).unwrap_or(1);
    let payload = serde_json::json!({ "status": status }).to_string();
    let _ = tx.execute("INSERT INTO events(run_id,seq,kind,payload,ts) VALUES(?1,?2,'gate',?3,?4)", params![run_id, seq, payload, now()]);
    let _ = tx.commit();
}

fn set_gate(store: &Store, run_id: &str, status: &str, json: &str) {
    if let Ok(conn) = store.conn.lock() {
        let _ = conn.execute("UPDATE runs SET gate_status=?1, gate_json=?2, updated_at=?3 WHERE run_id=?4", params![status, json, now(), run_id]);
    }
    gate_event(store, run_id, status);
}

/// Evaluate the proof gate for a done run. Returns the final gate
/// status: passed | failed | skipped.
pub fn evaluate_gate(store: &Store, run_id: &str) -> String {
    let Some(rec) = store.get_run(run_id) else { return "skipped".into() };
    if rec.status != "done" {
        return rec.gate_status.clone();
    }
    set_gate(store, run_id, "pending", "");
    let cwd = PathBuf::from(&rec.cwd);
    let (check_status, mut result) = crate::checks::run_checks_for_cwd(&cwd);
    let is_muse = rec.provider == "muse-bridge" || rec.provider == "local" || rec.provider.starts_with("fixture-muse");
    let mut final_status = if is_muse {
        let (found, missing) = crate::checks::extract_proof_paths(&rec.output);
        let proof_ok = !found.is_empty();
        result.steps.push(crate::models::CheckStep {
            name: "Bridge proof attached".into(),
            ok: proof_ok,
            output: if proof_ok {
                format!("proof artifacts verified on disk:\n{}", found.join("\n"))
            } else if missing.is_empty() {
                "no proof attached — a bridge run must reference an existing proof artifact path (screenshot, proof JSON, build/test log)".into()
            } else {
                format!("no proof attached — referenced paths do not exist:\n{}", missing.join("\n"))
            },
            duration_ms: 0,
        });
        if !proof_ok || check_status == "failed" { "failed".to_string() } else { "passed".to_string() }
    } else {
        check_status
    };
    // Auto Verify receipt on done runs (free desktop) — complements manual Verify button.
    if !is_muse {
        let verify = crate::safety::run_verify_receipt_sync(&cwd, None);
        let verify_ok = verify.ok && verify.failed == 0;
        result.steps.push(crate::models::CheckStep {
            name: "Verify receipt (auto)".into(),
            ok: verify_ok,
            output: if verify.total == 0 {
                format!("{}\n{}", verify.output_tail, verify.status)
            } else {
                format!(
                    "{}/{} passed · {}\n{}",
                    verify.passed,
                    verify.total,
                    verify.status,
                    verify.output_tail.chars().take(1200).collect::<String>()
                )
            },
            duration_ms: verify.duration_ms as u128,
        });
        if final_status == "passed" && !verify_ok {
            final_status = "failed".to_string();
        }
    }
    result.ok = final_status != "failed";
    let json = serde_json::to_string(&result).unwrap_or_default();
    set_gate(store, run_id, &final_status, &json);
    final_status
}

#[tauri::command]
pub async fn runs_gate(engine: tauri::State<'_, SharedEngine>, run_id: String) -> Result<RunRecord, CommandError> {
    let eng = engine.inner().clone();
    let rid = run_id.clone();
    tauri::async_runtime::spawn_blocking(move || {
        evaluate_gate(&eng.store, &rid);
        eng.store.get_run(&rid)
    })
    .await
    .map_err(|e| CommandError::new("store_error", e.to_string(), None))?
    .ok_or_else(|| CommandError::new("run_not_found", "run not found", None))
}

// ---------------------------------------------------------------- commands
#[tauri::command]
pub async fn runs_start(engine: tauri::State<'_, SharedEngine>, provider: String, model: Option<String>, prompt: String, thread_root: Option<String>, permission_mode: Option<String>, mode: Option<String>, cwd: Option<String>, channel: Channel<RunEvent>) -> Result<String, CommandError> {
    let _ = &permission_mode; // superseded by stored per-thread permission (Round 2)
    let eng = engine.inner().clone();
    // Director tier gate runs before auth preflight: a Suggest-only
    // model is refused with the tier explanation (the actionable
    // reason), not a downstream auth error.
    {
        let prov_model = normalize_model(&provider, model.as_deref().unwrap_or(""))?;
        crate::director::enforce_tier(&eng, &StartArgs {
            run_id: None, thread_root: thread_root.clone(), message_id: None,
            provider: provider.clone(), model: prov_model, prompt: prompt.clone(),
            cwd: String::new(), context_chars: 0, permission_mode: "supervised".into(),
            run_mode: match mode.as_deref() { Some("plan") => "plan".into(), _ => "act".into() },
            plan_id: None,
        })?;
    }
    // auth preflight (P1-12) + pin resolution (P1-4)
    let eng2 = eng.clone();
    let tr2 = thread_root.clone();
    let prov2 = provider.clone();
    let mod2 = model.clone().unwrap_or_default();
    let cwd_override = cwd;
    let (provider, model, cwd) = tauri::async_runtime::spawn_blocking(move || {
        resolve_pin_and_preflight(&eng2, tr2.as_deref(), &prov2, &mod2)
    })
    .await
    .map_err(|e| CommandError::new("preflight_failed", e.to_string(), None))??;
    // Explicit per-run working directory (Runs board / proofs):
    // wins over the pin cwd for this run only, must exist.
    let cwd = match cwd_override.filter(|c| !c.trim().is_empty()) {
        Some(c) if std::path::Path::new(&c).is_dir() => c,
        Some(c) => return Err(CommandError::new("invalid_cwd", format!("working directory does not exist: {c}"), None)),
        None => cwd,
    };
    // Effective permission: stored per-thread opt-in wins; a
    // client-supplied "full" without one is ignored. Safe modes ("ask" | "auto")
    // are honored on first-run threads so the composer's 3-mode toggle takes effect immediately.
    let eff_permission = match thread_root.as_deref().and_then(|r| eng.thread_state_row(r)) {
        Some(row) => row.2,
        None => match permission_mode.as_deref() {
            Some("ask") => "ask".to_string(),
            Some("auto") => "auto".to_string(),
            _ => "auto".to_string(),
        },
    };
    let run_id = start_run(eng.clone(), StartArgs {
        run_id: None, thread_root: thread_root.clone(), message_id: None,
        provider, model, prompt, cwd, context_chars: 0,
        permission_mode: eff_permission,
        run_mode: match mode.as_deref() { Some("plan") => "plan".into(), _ => "act".into() }, plan_id: None,
    })?;
    eng.attach_channel(&run_id, 0, channel);
    Ok(run_id)
}

pub fn resolve_pin_and_preflight(engine: &Engine, thread_root: Option<&str>, requested_provider: &str, requested_model: &str) -> Result<(String, String, String), CommandError> {
    let mut provider = requested_provider.to_string();
    let mut model = requested_model.to_string();
    let mut cwd = paths::project_root().to_string_lossy().to_string();
    if let Some(root) = thread_root {
        if let Some(pin) = engine.pin_get(root) {
            // No silent reroute: the pin wins over the global selector.
            provider = pin.provider.clone();
            if model.is_empty() { model = pin.model.clone(); }
            if !pin.cwd.is_empty() { cwd = pin.cwd.clone(); }
        } else {
            // auto-pin on first run; cwd from the thread's first message
            if let Some(tc) = crate::bridge::thread_cwd(root) { cwd = tc; }
            let _ = engine.pin_set(&ThreadPin { thread_root: root.to_string(), provider: provider.clone(), model: model.clone(), cwd: cwd.clone() });
        }
    }
    // Model canonicalization + endpoint sanity run in preflight so a
    // blocked send fails before any message/run is written (P1-12).
    model = normalize_model(&provider, &model)?;
    if provider == "claude-code" { claude_local_endpoint_check()?; }
    crate::providers::auth_preflight(&provider)?;
    Ok((provider, model, cwd))
}

#[tauri::command]
pub async fn runs_cancel(engine: tauri::State<'_, SharedEngine>, run_id: String) -> Result<(), CommandError> {
    engine.cancel(&run_id)
}

#[tauri::command]
pub async fn runs_attach(engine: tauri::State<'_, SharedEngine>, run_id: String, after_seq: i64, channel: Channel<RunEvent>) -> Result<RunRecord, CommandError> {
    let rec = engine
        .store
        .try_get_run(&run_id)
        .map_err(|e| CommandError::new("store_error", e, None))?
        .ok_or_else(|| CommandError::new("run_not_found", "run not found", None))?;
    engine.attach_channel(&run_id, after_seq, channel);
    Ok(rec)
}

#[tauri::command]
pub async fn runs_list_active(engine: tauri::State<'_, SharedEngine>) -> Result<Vec<RunRecord>, CommandError> {
    let eng = engine.inner().clone();
    tauri::async_runtime::spawn_blocking(move || {
        eng.store
            .try_list_runs(Some(&["queued", "running", "streaming", "cancelling", "awaiting_approval", "awaiting_input"]), 100)
    })
    .await
    .map_err(|e| CommandError::new("store_error", e.to_string(), None))?
    .map_err(|e| CommandError::new("store_error", e, None))
}

#[tauri::command]
pub async fn runs_history(engine: tauri::State<'_, SharedEngine>, limit: Option<i64>) -> Result<Vec<RunRecord>, CommandError> {
    let eng = engine.inner().clone();
    let limit = limit.unwrap_or(100).clamp(1, 500);
    tauri::async_runtime::spawn_blocking(move || eng.store.try_list_runs(None, limit))
        .await
        .map_err(|e| CommandError::new("store_error", e.to_string(), None))?
        .map_err(|e| CommandError::new("store_error", e, None))
}

#[tauri::command]
pub async fn runs_get(engine: tauri::State<'_, SharedEngine>, run_id: String) -> Result<RunRecord, CommandError> {
    engine
        .store
        .try_get_run(&run_id)
        .map_err(|e| CommandError::new("store_error", e, None))?
        .ok_or_else(|| CommandError::new("run_not_found", "run not found", None))
}

#[tauri::command]
pub async fn runs_events(engine: tauri::State<'_, SharedEngine>, run_id: String, after_seq: Option<i64>) -> Result<Vec<RunEvent>, CommandError> {
    let eng = engine.inner().clone();
    let after = after_seq.unwrap_or(0);
    tauri::async_runtime::spawn_blocking(move || eng.store.try_events_after(&run_id, after))
        .await
        .map_err(|e| CommandError::new("store_error", e.to_string(), None))?
        .map_err(|e| CommandError::new("store_error", e, None))
}

#[tauri::command]
pub async fn runs_retry(engine: tauri::State<'_, SharedEngine>, run_id: String, channel: Channel<RunEvent>) -> Result<String, CommandError> {
    let rec = engine.store.get_run(&run_id).ok_or_else(|| CommandError::new("run_not_found", "run not found", None))?;
    if let Some(ref msg_id) = rec.message_id {
        crate::bridge::reopen_for_retry(msg_id);
    }
    let eng = engine.inner().clone();
    let new_id = start_run(eng.clone(), StartArgs {
        run_id: None, thread_root: rec.thread_root.clone(), message_id: rec.message_id.clone(),
        provider: rec.provider.clone(), model: rec.model.clone(), prompt: rec.prompt.clone(),
        cwd: rec.cwd.clone(), context_chars: rec.context_chars, permission_mode: rec.permission_mode.clone(),
        run_mode: rec.run_mode.clone(), plan_id: rec.plan_id.clone(),
    })?;
    eng.attach_channel(&new_id, 0, channel);
    Ok(new_id)
}

#[tauri::command]
pub async fn thread_pin_get(engine: tauri::State<'_, SharedEngine>, thread_root: String) -> Result<Option<ThreadPin>, CommandError> {
    Ok(engine.pin_get(&thread_root))
}

#[tauri::command]
pub async fn thread_pin_set(engine: tauri::State<'_, SharedEngine>, thread_root: String, provider: String, model: Option<String>) -> Result<ThreadPin, CommandError> {
    let cwd = engine.pin_get(&thread_root).map(|p| p.cwd).filter(|c| !c.is_empty())
        .or_else(|| crate::bridge::thread_cwd(&thread_root))
        .unwrap_or_else(|| paths::project_root().to_string_lossy().to_string());
    let pin = ThreadPin { thread_root, provider, model: model.unwrap_or_default(), cwd };
    engine.pin_set(&pin).map_err(|e| CommandError::new("store_error", e, None))?;
    Ok(pin)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Durability is the point of this store, so assert the pragmas take effect
    /// rather than trusting the string. Run against a temp file: WAL is not
    /// available in :memory:.
    #[test]
    fn store_pragmas_take_effect() {
        let dir = std::env::temp_dir().join(format!("codeveen-pragma-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = Connection::open(dir.join("t.db")).unwrap();
        conn.execute_batch(STORE_PRAGMAS).unwrap();

        let sync: i64 = conn.query_row("PRAGMA synchronous", [], |r| r.get(0)).unwrap();
        assert_eq!(sync, 2, "synchronous must be FULL (2)");
        let busy: i64 = conn.query_row("PRAGMA busy_timeout", [], |r| r.get(0)).unwrap();
        assert_eq!(busy, 5000);
        let fk: i64 = conn.query_row("PRAGMA foreign_keys", [], |r| r.get(0)).unwrap();
        assert_eq!(fk, 1);
        let mode: String = conn.query_row("PRAGMA journal_mode", [], |r| r.get(0)).unwrap();
        assert_eq!(mode.to_lowercase(), "wal");

        let _ = std::fs::remove_dir_all(&dir);
    }

    /// A second connection must wait for the first writer instead of failing
    /// with SQLITE_BUSY, which the read paths used to turn into an empty list.
    #[test]
    fn second_connection_waits_for_writer() {
        let dir = std::env::temp_dir().join(format!("codeveen-busy-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let path = dir.join("t.db");

        let a = Connection::open(&path).unwrap();
        a.execute_batch(STORE_PRAGMAS).unwrap();
        a.execute_batch("CREATE TABLE t(x INTEGER)").unwrap();

        let b = Connection::open(&path).unwrap();
        b.execute_batch(STORE_PRAGMAS).unwrap();

        // Hold an exclusive write lock, then write from the other connection.
        a.execute_batch("BEGIN IMMEDIATE").unwrap();
        a.execute("INSERT INTO t VALUES (1)", []).unwrap();

        let handle = std::thread::spawn(move || b.execute("INSERT INTO t VALUES (2)", []));
        // Release after a moment; with busy_timeout the second write waits.
        std::thread::sleep(std::time::Duration::from_millis(150));
        a.execute_batch("COMMIT").unwrap();

        let res = handle.join().unwrap();
        assert!(res.is_ok(), "second writer got {res:?} instead of waiting");

        let _ = std::fs::remove_dir_all(&dir);
    }

    fn cols(conn: &Connection, table: &str) -> Vec<String> {
        let mut stmt = conn.prepare(&format!("PRAGMA table_info({table})")).unwrap();
        stmt.query_map([], |r| r.get::<_, String>(1))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    }

    fn tables(conn: &Connection) -> Vec<String> {
        let mut stmt = conn
            .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
            .unwrap();
        stmt.query_map([], |r| r.get::<_, String>(0))
            .unwrap()
            .map(|r| r.unwrap())
            .collect()
    }

    /// A fresh database must reach the current schema in one call, with every
    /// table and column the code queries.
    #[test]
    fn migrate_fresh_database_reaches_latest() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();

        let v: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, LATEST_SCHEMA);

        for t in ["runs", "events", "receipts", "outbox", "thread_pins", "thread_state", "approvals", "questions", "plans", "plan_steps"] {
            assert!(tables(&conn).iter().any(|n| n == t), "missing table {t}");
        }
        let c = cols(&conn, "runs");
        for col in ["gate_status", "gate_json", "run_mode", "plan_id", "cost_kind", "cost_usd", "usage_json", "pgid"] {
            assert!(c.iter().any(|x| x == col), "missing column {col}");
        }
    }

    /// Reopening an up-to-date database must not run anything. A migration that
    /// is not idempotent turns every app start into a potential failure.
    #[test]
    fn migrate_is_idempotent() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        let first = cols(&conn, "runs");
        migrate(&conn).unwrap();
        assert_eq!(first, cols(&conn, "runs"));
    }

    /// A pre-versioned database: base columns only, one new column already added
    /// by the old probe code, `user_version` still 0. This is exactly the state
    /// of a real install upgraded across releases.
    #[test]
    fn migrate_upgrades_a_pre_versioned_database() {
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch(
            "CREATE TABLE runs(run_id TEXT PRIMARY KEY, thread_root TEXT, message_id TEXT,
               provider TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', status TEXT NOT NULL,
               prompt TEXT NOT NULL, cwd TEXT NOT NULL, output TEXT NOT NULL DEFAULT '',
               stderr_tail TEXT NOT NULL DEFAULT '', exit_code INTEGER, error_code TEXT,
               error_message TEXT, error_detail TEXT, context_chars INTEGER NOT NULL DEFAULT 0,
               permission_mode TEXT NOT NULL DEFAULT 'supervised', created_at TEXT NOT NULL,
               updated_at TEXT NOT NULL, finished_at TEXT);
             ALTER TABLE runs ADD COLUMN gate_status TEXT NOT NULL DEFAULT 'pending';
             INSERT INTO runs(run_id, provider, status, prompt, cwd, created_at, updated_at)
               VALUES('r1','p','done','x','/','t','t');",
        )
        .unwrap();

        migrate(&conn).unwrap();

        let v: i64 = conn.query_row("PRAGMA user_version", [], |r| r.get(0)).unwrap();
        assert_eq!(v, LATEST_SCHEMA);
        let c = cols(&conn, "runs");
        assert!(c.iter().any(|x| x == "gate_json"), "missing gate_json");
        // The pre-existing column must survive with its data, not be recreated.
        let status: String = conn.query_row("SELECT gate_status FROM runs WHERE run_id='r1'", [], |r| r.get(0)).unwrap();
        assert_eq!(status, "pending");
    }

    /// Downgrades must fail loudly. An old build that "migrates" a newer schema
    /// is how columns get dropped.
    #[test]
    fn migrate_refuses_a_newer_schema() {
        let conn = Connection::open_in_memory().unwrap();
        conn.pragma_update(None, "user_version", LATEST_SCHEMA + 1).unwrap();
        let err = migrate(&conn).unwrap_err();
        assert!(err.contains("rather than downgrading"), "unexpected error: {err}");
    }

    /// A storage failure must not read as "no runs". The command layer takes the
    /// fallible shape; only internal polling uses the quiet one.
    #[test]
    fn reads_report_failure_instead_of_empty_history() {
        let conn = Connection::open_in_memory().unwrap();
        migrate(&conn).unwrap();
        conn.execute_batch("DROP TABLE runs").unwrap();
        let store = Store { conn: Mutex::new(conn) };

        let err = match store.try_list_runs(None, 10) {
            Err(e) => e,
            Ok(_) => panic!("a dropped table must not read as an empty history"),
        };
        assert!(err.contains("runs"), "unexpected error: {err}");
        assert!(store.list_runs(None, 10).is_empty(), "lenient form must stay quiet");
        assert!(store.try_events_after("r1", 0).is_ok(), "events table still readable");
    }

    #[test]
    fn decider_lifecycle() {
        assert_eq!(decide("queued", &Cmd::Start).0, "running");
        assert_eq!(decide("running", &Cmd::Output).0, "streaming");
        assert_eq!(decide("streaming", &Cmd::Cancel).0, "cancelling");
        assert_eq!(decide("cancelling", &Cmd::ExitFail).0, "cancelled");
        assert_eq!(decide("done", &Cmd::ExitFail).0, "done"); // terminal idempotent
        assert_eq!(decide("failed", &Cmd::Cancel).0, "failed");
    }


    #[test]
    fn decider_awaiting_transitions() {
        assert_eq!(decide("running", &Cmd::AwaitApproval).0, "awaiting_approval");
        assert_eq!(decide("streaming", &Cmd::AwaitInput).0, "awaiting_input");
        assert_eq!(decide("awaiting_approval", &Cmd::Resume).0, "running");
        assert_eq!(decide("awaiting_input", &Cmd::Output).0, "awaiting_input");
        assert_eq!(decide("awaiting_approval", &Cmd::Cancel).0, "cancelling");
        assert_eq!(decide("awaiting_approval", &Cmd::ExitFail).0, "failed");
    }

    #[test]
    fn attention_derivation() {
        // pending approval beats snooze (signal, not noise)
        assert_eq!(derive_attention_section("snoozed", Some("2999-01-01"), "2026-12-09", 1, 0, 0, "done"), "needs_you");
        assert_eq!(derive_attention_section("snoozed", Some("2999-01-01"), "2026-12-09", 0, 0, 1, "running"), "snoozed");
        // expired snooze wakes
        assert_eq!(derive_attention_section("snoozed", Some("2020-01-01"), "2026-12-09", 0, 0, 1, "running"), "running");
        assert_eq!(derive_attention_section("settled", None, "2026-12-09", 0, 0, 0, "done"), "settled");
        assert_eq!(derive_attention_section("active", None, "2026-12-09", 0, 0, 1, "streaming"), "running");
        assert_eq!(derive_attention_section("active", None, "2026-12-09", 0, 0, 0, "failed"), "needs_you");
        assert_eq!(derive_attention_section("active", None, "2026-12-09", 0, 0, 0, "done"), "needs_you");
        assert!(section_rank("needs_you") < section_rank("running"));
        assert!(section_rank("running") < section_rank("snoozed"));
        assert!(section_rank("snoozed") < section_rank("settled"));
    }

    #[test]
    fn sha256_known_vector() {
        assert_eq!(
            sha256_hex(b"abc"),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
        assert_eq!(
            sha256_hex(b""),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
    }

        #[test]
    fn model_normalization() {
        assert_eq!(normalize_model("claude-code", "sonnet").unwrap(), "claude-sonnet-4-5");
        assert_eq!(normalize_model("claude-code", "").unwrap(), "claude-sonnet-4-5");
        assert_eq!(normalize_model("claude-code", "opus").unwrap(), "claude-opus-4-1");
        assert_eq!(normalize_model("claude-code", "claude-sonnet-4-5").unwrap(), "claude-sonnet-4-5");
        assert!(normalize_model("claude-code", "qwen3.5-9b").is_err());
        assert_eq!(normalize_model("opencode", "openrouter/nvidia/nemotron-3.5-lightning:free").unwrap(), "openrouter/nvidia/nemotron-3.5-lightning:free");
        assert_eq!(normalize_model("gemini", "flash").unwrap(), "gemini-2.5-flash");
    }

    #[test]
    fn preapproval_classifier() {
        assert!(needs_preapproval("claude-code", "write a file for me", "act", "supervised"));
        assert!(needs_preapproval("fixture-write", "write the counter file", "act", "supervised"));
        assert!(!needs_preapproval("claude-code", "Reply with exactly: OK", "act", "supervised"));
        assert!(!needs_preapproval("claude-code", "explain this code", "act", "supervised"));
        assert!(!needs_preapproval("claude-code", "write a file", "act", "full"));
        assert!(!needs_preapproval("claude-code", "write a file", "plan", "supervised"));
        assert!(!needs_preapproval("muse-bridge", "write a file", "act", "supervised"));
    }

    #[test]
    fn provider_json_parsing() {
        let (text, usage) = parse_provider_json("claude-code", r#"{"type":"assistant","message":{"content":[{"type":"text","text":"hello"}]}}"#).unwrap();
        assert_eq!(text, "hello");
        assert!(usage.is_none());
        let (_, usage) = parse_provider_json("claude-code", r#"{"type":"result","total_cost_usd":0.123,"usage":{"input_tokens":100,"cache_read_input_tokens":50,"output_tokens":40}}"#).unwrap();
        let u = usage.unwrap();
        assert_eq!(u.input_tokens, 150);
        assert_eq!(u.output_tokens, 40);
        assert_eq!(u.reported_cost, Some(0.123));
        let (text, _) = parse_provider_json("opencode", r#"{"type":"text","part":{"text":"hi"}}"#).unwrap();
        assert_eq!(text, "hi");
        let (_, usage) = parse_provider_json("opencode", r#"{"type":"step_finish","part":{"tokens":{"input":10,"output":5},"cost":0.01}}"#).unwrap();
        assert_eq!(usage.unwrap().reported_cost, Some(0.01));
        assert!(parse_provider_json("claude-code", "not json").is_none());
        assert!(parse_provider_json("gemini", r#"{"type":"text"}"#).is_none());
    }

    #[test]
    fn marker_kv_parsing() {
        let kv = parse_marker_kv("kind=file_write target=./approved.txt detail=write the approved file");
        assert_eq!(kv.get("kind").map(|s| s.as_str()), Some("file_write"));
        assert_eq!(kv.get("target").map(|s| s.as_str()), Some("./approved.txt"));
        assert_eq!(kv.get("detail").map(|s| s.as_str()), Some("write the approved file"));
    }

    #[test]
    fn cost_taxonomy_never_invents() {
        let empty = UsageAcc::default();
        assert_eq!(empty.cost("claude-code", "claude-sonnet-4-6"), ("unknown".into(), None));
        let tokens = UsageAcc { input_tokens: 1_000_000, output_tokens: 1_000_000, reported_cost: None, source: "t".into() };
        let (kind, cost) = tokens.cost("claude-code", "claude-sonnet-4-6");
        assert_eq!(kind, "estimated");
        assert_eq!(cost, Some(18.0));
        let (kind, cost) = tokens.cost("claude-code", "mystery-model");
        assert_eq!(kind, "unknown");
        assert_eq!(cost, None);
        let reported = UsageAcc { input_tokens: 5, output_tokens: 5, reported_cost: Some(0.42), source: "t".into() };
        assert_eq!(reported.cost("opencode", ""), ("reported".into(), Some(0.42)));
        // Provider error extraction across OpenCode event shapes.
        let e1: serde_json::Value = serde_json::from_str(r#"{"type":"error","error":{"name":"APIError","data":{"message":"Rate limit exceeded"}}}"#).unwrap();
        assert_eq!(extract_provider_error(&e1).as_deref(), Some("Rate limit exceeded"));
        let e2: serde_json::Value = serde_json::from_str(r#"{"type":"session.error","error":{"name":"UnknownError","data":{"message":"Unexpected server error","ref":"err_x"}}}"#).unwrap();
        assert_eq!(extract_provider_error(&e2).as_deref(), Some("Unexpected server error"));
        let ok: serde_json::Value = serde_json::from_str(r#"{"type":"text","part":{"text":"hi"}}"#).unwrap();
        assert_eq!(extract_provider_error(&ok), None);
        assert_eq!(classify_error("AI_APICallError: Rate limit exceeded"), "rate_limited");
        assert_eq!(classify_error("Too Many Requests"), "rate_limited");
    }

    #[test]
    fn error_taxonomy() {
        assert_eq!(classify_error("Error: not logged in"), "provider_not_authenticated");
        assert_eq!(classify_error("429 rate limit"), "rate_limited");
        assert_eq!(classify_error("boom"), "provider_failed");
    }

    #[test]
    fn list_runs_populates_last_seq_and_queued_cancel_emits_once() {
        let dir = std::env::temp_dir().join(format!("codeveen-runs-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let conn = Connection::open(dir.join("runs.db")).unwrap();
        conn.execute_batch(
            "CREATE TABLE runs(
               run_id TEXT PRIMARY KEY, thread_root TEXT, message_id TEXT,
               provider TEXT NOT NULL, model TEXT NOT NULL DEFAULT '',
               status TEXT NOT NULL, prompt TEXT NOT NULL, cwd TEXT NOT NULL,
               output TEXT NOT NULL DEFAULT '', stderr_tail TEXT NOT NULL DEFAULT '',
               exit_code INTEGER, error_code TEXT, error_message TEXT, error_detail TEXT,
               context_chars INTEGER NOT NULL DEFAULT 0, permission_mode TEXT NOT NULL DEFAULT 'supervised',
               created_at TEXT NOT NULL, updated_at TEXT NOT NULL, finished_at TEXT,
               gate_status TEXT NOT NULL DEFAULT 'pending', gate_json TEXT NOT NULL DEFAULT '',
               run_mode TEXT NOT NULL DEFAULT 'act', plan_id TEXT,
               cost_kind TEXT NOT NULL DEFAULT 'unknown', cost_usd REAL,
               usage_json TEXT NOT NULL DEFAULT '', pgid INTEGER);
             CREATE TABLE events(
               run_id TEXT NOT NULL, seq INTEGER NOT NULL, kind TEXT NOT NULL,
               payload TEXT NOT NULL, ts TEXT NOT NULL, PRIMARY KEY(run_id, seq));
             CREATE TABLE receipts(
               idempotency_key TEXT PRIMARY KEY, run_id TEXT NOT NULL, ts TEXT NOT NULL);
             CREATE TABLE outbox(
               id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL,
               kind TEXT NOT NULL, payload TEXT NOT NULL, done INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE thread_pins(
               thread_root TEXT PRIMARY KEY, provider TEXT NOT NULL,
               model TEXT NOT NULL DEFAULT '', cwd TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL);",
        ).unwrap();
        let eng = Engine {
            store: Store { conn: Mutex::new(conn) },
            active: Mutex::new(HashMap::new()),
            subscribers: Mutex::new(HashMap::new()),
            replaying: Mutex::new(HashMap::new()),
            next_sub_id: AtomicU64::new(1),
        };
        {
            let c = eng.store.conn.lock().unwrap();
            c.execute("INSERT INTO runs(run_id,provider,status,prompt,cwd,created_at,updated_at) VALUES('r1','claude-code','queued','hi','/tmp','2026-12-09T00:00:00Z','2026-12-09T00:00:00Z')", []).unwrap();
        }
        eng.append_event("r1", "queued", serde_json::json!({}), Some("queued"), None, None, None, None).unwrap();
        eng.cancel("r1").unwrap();
        let listed = eng.store.list_runs(None, 10);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].status, "cancelled");
        assert_eq!(listed[0].last_seq, 2);
        assert_eq!(listed[0].gate_status, "pending");
        let evs = eng.store.events_after("r1", 0);
        assert_eq!(evs.len(), 2);
        assert_eq!(evs[1].kind, "cancelled");
        let _ = std::fs::remove_dir_all(&dir);
    }
}

// ---------------------------------------------------------------- autotest proofs
#[cfg(any(debug_assertions, feature = "autotest"))]
fn wait_terminal(engine: &Engine, run_id: &str, secs: u64) -> Option<RunRecord> {
    let deadline = Instant::now() + Duration::from_secs(secs);
    loop {
        if let Some(r) = engine.store.get_run(run_id) {
            if matches!(r.status.as_str(), "done" | "failed" | "cancelled" | "interrupted") {
                return Some(r);
            }
        }
        if Instant::now() > deadline { return engine.store.get_run(run_id); }
        std::thread::sleep(Duration::from_millis(200));
    }
}

#[cfg(any(debug_assertions, feature = "autotest"))]
fn engine() -> SharedEngine {
    // autotest runs inside the app process; build a second handle on the
    // same store file (WAL allows it) — proofs exercise the real DB.
    SharedEngine::new(Engine::new().expect("engine"))
}

#[cfg(any(debug_assertions, feature = "autotest"))]
/// Provider-fix proofs (2026-12-10): keyring storage, OpenAI- and
/// Anthropic-compatible endpoints through the real runs engine, and
/// HTTP error taxonomy. Uses a local mock server
/// (CODEVEEN_AUTOTEST_MOCK_URL) and a canary key
/// (CODEVEEN_AUTOTEST_CANARY) that must never appear in any file —
/// the external proof script greps for it while the endpoints exist,
/// then signals cleanup via /tmp/codeveen-providers2-grep-done.
pub fn autotest_provider_fix_proofs() -> serde_json::Value {
    let eng = engine();
    let cwd = paths::project_root().to_string_lossy().to_string();
    let mock_url = std::env::var("CODEVEEN_AUTOTEST_MOCK_URL").unwrap_or_default();
    let canary = std::env::var("CODEVEEN_AUTOTEST_CANARY").unwrap_or_default();
    let mut out = serde_json::json!({
        "mock_url_set": !mock_url.is_empty(),
        "canary_set": !canary.is_empty(),
    });
    if mock_url.is_empty() || canary.is_empty() {
        out["error"] = serde_json::json!("mock env missing");
        return out;
    }
    let headers = vec![("X-CodeVeen-Proof".to_string(), "yes".to_string())];
    let mut ids: Vec<String> = Vec::new();
    let add = |name: &str, key: &str, kind: &str, ids: &mut Vec<String>| -> String {
        match crate::providers::provider_add_endpoint(
            name.to_string(),
            mock_url.clone(),
            "mock-1".to_string(),
            key.to_string(),
            Some(kind.to_string()),
            Some(headers.clone()),
        ) {
            Ok(list) => {
                let id = list.iter().find(|p| p.name == name).map(|p| p.id.clone()).unwrap_or_default();
                if !id.is_empty() {
                    ids.push(id.clone());
                }
                id
            }
            Err(e) => format!("ERR:{e}"),
        }
    };
    let openai_id = add("Proof OpenAI-compatible", &canary, "openai", &mut ids);
    let anthropic_id = add("Proof Anthropic-compatible", &canary, "anthropic", &mut ids);
    let badkey_id = add("Proof bad key", "bad-key", "openai", &mut ids);
    out["endpoint_ids"] = serde_json::json!({
        "openai": openai_id, "anthropic": anthropic_id, "badkey": badkey_id,
    });

    // Keyring state: keys stored, masked hints only, no plaintext file.
    let list = crate::providers::providers_list_sync();
    let keyring_info: Vec<serde_json::Value> = [&openai_id, &anthropic_id, &badkey_id]
        .iter()
        .map(|id| {
            let p = list.iter().find(|x| &x.id == *id);
            serde_json::json!({
                "id": id,
                "has_key": p.map(|x| x.has_key).unwrap_or(false),
                "key_hint": p.map(|x| x.key_hint.clone()).unwrap_or_default(),
                "header_names": p.map(|x| x.header_names.clone()).unwrap_or_default(),
                "endpoint_kind": p.map(|x| x.endpoint_kind.clone()).unwrap_or_default(),
                "connected": p.map(|x| x.connected).unwrap_or(false),
            })
        })
        .collect();
    out["keyring"] = serde_json::json!({
        "endpoints": keyring_info,
        "plaintext_present": crate::creds::plaintext_keys_present(),
        "keyring_available": crate::creds::keyring_available().0,
    });

    // API checks (deep = real completion ping in each shape).
    let mut checks = serde_json::Map::new();
    for (label, id) in [("openai", &openai_id), ("anthropic", &anthropic_id), ("badkey", &badkey_id)] {
        let r = crate::providers::provider_api_check_sync(id, true);
        checks.insert(label.into(), serde_json::json!({
            "ok": r.ok, "status": r.status, "http": r.http_status,
            "models": r.models, "preview": r.preview, "detail": r.detail,
        }));
    }
    out["api_checks"] = serde_json::Value::Object(checks);

    // Runs through the real engine + proof gate.
    let run_one = |provider: &str| -> serde_json::Value {
        let rid = start_run(eng.clone(), StartArgs {
            run_id: None, thread_root: None, message_id: None,
            provider: provider.into(), model: "mock-1".into(),
            prompt: "Say the mock marker".into(), cwd: cwd.clone(),
            context_chars: 0, permission_mode: "supervised".into(),
            run_mode: "act".into(), plan_id: None,
        }).unwrap_or_default();
        let rec = wait_terminal(&eng, &rid, 30);
        match rec {
            Some(r) => serde_json::json!({
                "run_id": rid, "status": r.status,
                "error_code": r.error.as_ref().map(|e| e.code.clone()).unwrap_or_default(),
                "error_message": r.error.as_ref().map(|e| e.message.clone()).unwrap_or_default(),
                "output_has_marker": r.output.contains("MOCK-"),
                "gate_status": r.gate_status,
            }),
            None => serde_json::json!({ "run_id": rid, "status": "no-record" }),
        }
    };
    out["runs"] = serde_json::json!({
        "openai": run_one(&openai_id),
        "anthropic": run_one(&anthropic_id),
        "badkey": run_one(&badkey_id),
    });

    // Auth status per endpoint (reachable / not-authenticated).
    let mut auths = serde_json::Map::new();
    for (label, id) in [("openai", &openai_id), ("anthropic", &anthropic_id), ("badkey", &badkey_id)] {
        let a = crate::providers::provider_auth_status_sync(id);
        auths.insert(label.into(), serde_json::json!({
            "state": a.state, "account": a.account, "method": a.method, "detail": a.detail,
        }));
    }
    out["auth"] = serde_json::Value::Object(auths);
    out["cleanup_ids"] = serde_json::json!(ids);
    out
}

/// Remove the proof endpoints (and their keyring entries) after the
/// external canary grep has run.
#[cfg(any(debug_assertions, feature = "autotest"))]
pub fn autotest_provider_fix_cleanup(ids: &[String]) {
    for id in ids {
        let _ = crate::providers::provider_remove(id.clone());
    }
}

#[cfg(any(debug_assertions, feature = "autotest"))]
pub fn autotest_proofs() -> serde_json::Value {
    let eng = engine();
    let cwd = paths::project_root().to_string_lossy().to_string();
    let start = |provider: &str, prompt: &str, thread: Option<String>, msg: Option<String>| -> String {
        start_run(eng.clone(), StartArgs {
            run_id: None, thread_root: thread, message_id: msg,
            provider: provider.into(), model: String::new(), prompt: prompt.into(),
            cwd: cwd.clone(), context_chars: 0, permission_mode: "supervised".into(), run_mode: "act".into(), plan_id: None,
        }).unwrap_or_default()
    };
    // 1) parallel + cancel
    let r1 = start("fixture-slow", "slow one", None, None);
    let r2 = start("fixture-slow", "slow two", None, None);
    std::thread::sleep(Duration::from_secs(2));
    let _ = eng.cancel(&r1);
    let rec1 = wait_terminal(&eng, &r1, 20);
    let rec2 = wait_terminal(&eng, &r2, 30);
    let grandchild_pid: i32 = rec1.as_ref().and_then(|r| r.output.lines().find(|l| l.starts_with("GRANDCHILD:")).and_then(|l| l.trim_start_matches("GRANDCHILD:").trim().parse().ok())).unwrap_or(0);
    std::thread::sleep(Duration::from_millis(500));
    let grandchild_alive = grandchild_pid > 1 && std::path::Path::new(&format!("/proc/{grandchild_pid}")).exists();
    // 2) failed state + taxonomy
    let rf = start("fixture-fail", "fail please", None, None);
    let recf = wait_terminal(&eng, &rf, 20);
    // 3) big output drain (P0-1)
    let rb = start("fixture-big", "big", None, None);
    let recb = wait_terminal(&eng, &rb, 30);
    // 4) bridge claim + context + pin (P0-4/P1-3/P1-4)
    let msg1 = crate::bridge::write_inbox("remember the codeword is BANANA-42", None, Some("fixture-echo".into()), vec![], "desktop").unwrap_or_default();
    let claimed_once = crate::bridge::claim_inbox(&msg1);
    let claimed_twice = crate::bridge::claim_inbox(&msg1); // worker simulator: must fail
    let _ = eng.pin_set(&ThreadPin { thread_root: msg1.clone(), provider: "fixture-echo".into(), model: String::new(), cwd: cwd.clone() });
    let (p1, _) = crate::bridge::assemble_context(None, "remember the codeword is BANANA-42", &[]);
    let run_a = start_run(eng.clone(), StartArgs { run_id: None, thread_root: Some(msg1.clone()), message_id: Some(msg1.clone()), provider: "fixture-echo".into(), model: String::new(), prompt: p1, cwd: cwd.clone(), context_chars: 0, permission_mode: "supervised".into(), run_mode: "act".into(), plan_id: None }).unwrap_or_default();
    let reca = wait_terminal(&eng, &run_a, 20);
    // follow-up: requested provider differs (fixture-fail) — pin must win
    let (resolved_provider, _, _) = resolve_pin_and_preflight(&eng, Some(&msg1), "fixture-fail", "").unwrap_or(("?".into(), String::new(), String::new()));
    let msg2 = crate::bridge::write_inbox("what is the codeword?", Some(msg1.clone()), Some(resolved_provider.clone()), vec![], "desktop").unwrap_or_default();
    let _ = crate::bridge::claim_inbox(&msg2);
    let (p2, ctx_chars) = crate::bridge::assemble_context(Some(&msg1), "what is the codeword?", &[]);
    let run_b = start_run(eng.clone(), StartArgs { run_id: None, thread_root: Some(msg1.clone()), message_id: Some(msg2.clone()), provider: resolved_provider.clone(), model: String::new(), prompt: p2, cwd: cwd.clone(), context_chars: ctx_chars, permission_mode: "supervised".into(), run_mode: "act".into(), plan_id: None }).unwrap_or_default();
    let recb2 = wait_terminal(&eng, &run_b, 20);
    let context_carried = recb2.as_ref().map(|r| r.output.contains("BANANA-42")).unwrap_or(false);
    // history idempotency: exactly one entry for msg1
    let hist = std::fs::read_to_string(paths::bridge_dir().join("history.md")).unwrap_or_default();
    let hist_count = hist.matches(&format!("## {msg1}")).count();
    // auth-blocked (P1-4/P1-12)
    let auth_blocked = resolve_pin_and_preflight(&eng, None, "fixture-noauth", "").map(|_| false).unwrap_or_else(|e| e.code == "provider_not_authenticated");
    serde_json::json!({
        "parallel_cancel": {
            "cancelled_status": rec1.as_ref().map(|r| r.status.clone()),
            "cancelled_partial_kept": rec1.as_ref().map(|r| r.output.contains("tick-")).unwrap_or(false),
            "grandchild_pid": grandchild_pid,
            "grandchild_alive_after_cancel": grandchild_alive,
            "other_status": rec2.as_ref().map(|r| r.status.clone()),
            "other_completed": rec2.as_ref().map(|r| r.output.contains("SLOW_DONE")).unwrap_or(false),
        },
        "failed": {
            "status": recf.as_ref().map(|r| r.status.clone()),
            "error_code": recf.as_ref().and_then(|r| r.error.as_ref().map(|e| e.code.clone())),
            "exit_code": recf.as_ref().and_then(|r| r.exit_code),
            "partial_kept": recf.as_ref().map(|r| r.output.contains("partial-output")).unwrap_or(false),
        },
        "big_drain": {
            "status": recb.as_ref().map(|r| r.status.clone()),
            "output_len": recb.as_ref().map(|r| r.output.len()),
        },
        "bridge_claim": { "claimed_once": claimed_once, "second_claim_rejected": !claimed_twice, "history_entries_for_msg": hist_count },
        "pin": { "requested": "fixture-fail", "resolved": resolved_provider, "followup_status": recb2.as_ref().map(|r| r.status.clone()) },
        "context": { "context_chars": ctx_chars, "codeword_carried": context_carried, "first_status": reca.as_ref().map(|r| r.status.clone()) },
        "auth_blocked": auth_blocked,
        "thread_root": msg1,
    })
}

#[cfg(any(debug_assertions, feature = "autotest"))]
pub fn autotest_persist_start() -> serde_json::Value {
    let eng = engine();
    let cwd = paths::project_root().to_string_lossy().to_string();
    let msg = crate::bridge::write_inbox("persistence proof: slow run", None, Some("fixture-slow".into()), vec![], "desktop").unwrap_or_default();
    let _ = crate::bridge::claim_inbox(&msg);
    let run_id = start_run(eng.clone(), StartArgs { run_id: None, thread_root: Some(msg.clone()), message_id: Some(msg.clone()), provider: "fixture-slow".into(), model: String::new(), prompt: "persistence proof".into(), cwd, context_chars: 0, permission_mode: "supervised".into(), run_mode: "act".into(), plan_id: None }).unwrap_or_default();
    std::thread::sleep(Duration::from_secs(2));
    serde_json::json!({ "run_id": run_id, "message_id": msg })
}

#[cfg(any(debug_assertions, feature = "autotest"))]
pub fn autotest_persist_check(run_id: &str, msg_id: &str) -> serde_json::Value {
    let eng = engine();
    let rec = eng.store.get_run(run_id);
    let msgs = crate::bridge::collect_all_messages();
    let msg = msgs.iter().find(|m| m.id == msg_id);
    let evs = eng.store.events_after(run_id, 0);
    let seq_contiguous = evs.iter().enumerate().all(|(i, e)| e.seq == (i as i64) + 1);
    serde_json::json!({
        "run_status": rec.as_ref().map(|r| r.status.clone()),
        "partial_output_kept": rec.as_ref().map(|r| r.output.contains("tick-")).unwrap_or(false),
        "message_status": msg.map(|m| m.status.clone()),
        "history_survives": eng.store.list_runs(None, 5).len(),
        "events": evs.len(),
        "seq_contiguous_no_loss_no_dupe": seq_contiguous,
    })
}

#[cfg(any(debug_assertions, feature = "autotest"))]
fn wait_gate(engine: &Engine, run_id: &str, secs: u64) -> Option<RunRecord> {
    let deadline = Instant::now() + Duration::from_secs(secs);
    loop {
        if let Some(r) = engine.store.get_run(run_id) {
            if r.gate_status != "pending" {
                return Some(r);
            }
        }
        if Instant::now() > deadline {
            return engine.store.get_run(run_id);
        }
        std::thread::sleep(Duration::from_millis(250));
    }
}

/// Stage 2 autotest (CODEVEEN_AUTOTEST=muse): bridge round-trip +
/// Muse health + proof gate on sandbox fixtures (pass/fail) + Muse
/// proof rule (with/without proof) + drawing nodes in the graph.
#[cfg(any(debug_assertions, feature = "autotest"))]
pub fn autotest_muse_proofs() -> serde_json::Value {
    let eng = engine();
    // Sandbox workspaces with explicit checks.
    let pass_dir = std::path::PathBuf::from("/tmp/codeveen-muse-sandbox-pass");
    let fail_dir = std::path::PathBuf::from("/tmp/codeveen-muse-sandbox-fail");
    for (dir, cmd) in [(&pass_dir, "true"), (&fail_dir, "echo gate-broken; exit 3")] {
        let _ = std::fs::remove_dir_all(dir);
        let _ = std::fs::create_dir_all(dir);
        let _ = std::fs::write(dir.join(".codeveen-checks.json"), format!(r#"{{"steps":[{{"name":"sandbox check","command":"{cmd}"}}]}}"#));
    }
    // Real proof artifact the muse-proof fixture references.
    let _ = std::fs::write(pass_dir.join("proof.png"), b"\x89PNG\r\n\x1a\nproof");
    let start_in = |provider: &str, prompt: &str, dir: &std::path::PathBuf| -> String {
        start_run(eng.clone(), StartArgs {
            run_id: None, thread_root: None, message_id: None,
            provider: provider.into(), model: String::new(), prompt: prompt.into(),
            cwd: dir.to_string_lossy().to_string(), context_chars: 0, permission_mode: "supervised".into(), run_mode: "act".into(), plan_id: None,
        }).unwrap_or_default()
    };
    // Gate: passing + failing fixtures.
    let rp = start_in("fixture-echo", "gate pass run", &pass_dir);
    let mut rf = start_in("fixture-echo", "gate fail run", &fail_dir);
    let recp = wait_terminal(&eng, &rp, 30).and_then(|_| wait_gate(&eng, &rp, 60));
    let mut recf = wait_terminal(&eng, &rf, 30);
    // fixture-echo occasionally loses its output race (empty_output);
    // retry once so the gate fixture tests the gate, not the flake.
    if recf.as_ref().map(|r| r.status.as_str()) != Some("done") {
        rf = start_in("fixture-echo", "gate fail run retry", &fail_dir);
        recf = wait_terminal(&eng, &rf, 30);
    }
    let recf = recf.and_then(|_| wait_gate(&eng, &rf, 60));
    // Muse proof rule.
    let rm1 = start_in("fixture-muse-proof", "muse with proof", &pass_dir);
    let rm2 = start_in("fixture-muse-noproof", "muse without proof", &pass_dir);
    let recm1 = wait_terminal(&eng, &rm1, 30).and_then(|_| wait_gate(&eng, &rm1, 60));
    let recm2 = wait_terminal(&eng, &rm2, 30).and_then(|_| wait_gate(&eng, &rm2, 60));
    // Bridge round-trip: inbox -> claim -> run -> reply file.
    let cwd = paths::project_root().to_string_lossy().to_string();
    let msg = crate::bridge::write_inbox("muse autotest round-trip", None, Some("fixture-echo".into()), vec![], "desktop").unwrap_or_default();
    let claimed_once = crate::bridge::claim_inbox(&msg);
    let claimed_twice = crate::bridge::claim_inbox(&msg);
    let (prompt, _) = crate::bridge::assemble_context(None, "muse autotest round-trip", &[]);
    let run_id = start_run(eng.clone(), StartArgs {
        run_id: None, thread_root: Some(msg.clone()), message_id: Some(msg.clone()),
        provider: "fixture-echo".into(), model: String::new(), prompt,
        cwd: cwd.clone(), context_chars: 0, permission_mode: "supervised".into(), run_mode: "act".into(), plan_id: None,
    }).unwrap_or_default();
    let rec = wait_terminal(&eng, &run_id, 30);
    let reply = std::fs::read_to_string(paths::bridge_dir().join("outbox").join(format!("{msg}.md"))).unwrap_or_default();
    // Health (read-only).
    let health = crate::bridge::muse_bridge_health_sync();
    // Drawing nodes in graph.
    let _ = crate::drawings::write_drawing_sync("autotest-stage2".into(), r#"{"version":2,"pages":[{"id":"p1","frames":[{"id":"f1","name":"board","x":0,"y":0,"width":800,"height":600,"background":"","nodes":[]}]}]}"#.into());
    let graph = crate::graph::graph_data_sync();
    let drawing_nodes: Vec<&str> = graph.nodes.iter().filter(|n| n.kind == "drawing").map(|n| n.id.as_str()).collect();
    let drawing_edges = graph.edges.iter().filter(|e| e.kind == "contains" && e.dst.starts_with("drawing:")).count();
    let project_node = graph.nodes.iter().any(|n| n.kind == "project");
    let gate_of = |r: &Option<RunRecord>| r.as_ref().map(|x| x.gate_status.clone());
    serde_json::json!({
        "gate_pass": { "run_status": recp.as_ref().map(|r| r.status.clone()), "gate_status": gate_of(&recp) },
        "gate_fail": { "run_status": recf.as_ref().map(|r| r.status.clone()), "gate_status": gate_of(&recf),
            "failing_output_kept": recf.as_ref().map(|r| r.gate_json.contains("gate-broken")).unwrap_or(false) },
        "muse_proof_pass": { "gate_status": gate_of(&recm1) },
        "muse_proof_fail": { "gate_status": gate_of(&recm2),
            "reason_kept": recm2.as_ref().map(|r| r.gate_json.contains("no proof attached")).unwrap_or(false) },
        "bridge_round_trip": { "claimed_once": claimed_once, "second_claim_rejected": !claimed_twice,
            "run_status": rec.as_ref().map(|r| r.status.clone()), "reply_written": reply.contains("FIXTURE_ECHO_DONE") },
        "health": health,
        "graph_drawings": { "drawing_nodes": drawing_nodes, "contains_edges": drawing_edges, "project_node": project_node },
        "sandbox_pass": pass_dir.to_string_lossy(),
        "sandbox_fail": fail_dir.to_string_lossy(),
        "runs": { "gate_pass": rp, "gate_fail": rf, "muse_proof": rm1, "muse_noproof": rm2 },
    })
}

// ---------------------------------------------------------------- entry gate (Round 2)
// Close Round 1's untested list on the running build: real CLIs
// end-to-end (stdin contracts, streaming, cancel, gate on real
// output), live local endpoints probe, Codex blocked-on-Praveen.
#[cfg(any(debug_assertions, feature = "autotest"))]
pub fn autotest_entrygate() -> serde_json::Value {
    let eng = engine();
    let sandbox = std::path::PathBuf::from("/tmp/codeveen-entry-sandbox");
    let _ = std::fs::create_dir_all(&sandbox);
    let _ = std::fs::write(sandbox.join(".codeveen-checks.json"), r#"{"steps":[{"name":"entry sandbox check","command":"true"}]}"#);
    let _ = std::fs::write(sandbox.join("README.md"), "CodeVeen entry-gate sandbox. Safe to mutate.
");
    if !sandbox.join(".git").exists() {
        let _ = std::process::Command::new("git").args(["init", "-q"]).current_dir(&sandbox).status();
        let _ = std::process::Command::new("git").args(["add", "-A"]).current_dir(&sandbox).status();
        let _ = std::process::Command::new("git").args(["-c", "user.email=entry@codeveen.local", "-c", "user.name=CodeVeen Entry", "commit", "-qm", "entry sandbox"]).current_dir(&sandbox).status();
    }
    let cwd = sandbox.to_string_lossy().to_string();
    // Live endpoints probe (TCP connect, honest evidence).
    let probe = |port: u16| -> serde_json::Value {
        let addr = std::net::SocketAddr::from(([127, 0, 0, 1], port));
        match std::net::TcpStream::connect_timeout(&addr, Duration::from_secs(2)) {
            Ok(_) => serde_json::json!({ "port": port, "reachable": true, "evidence": "tcp connect ok" }),
            Err(e) => serde_json::json!({ "port": port, "reachable": false, "evidence": format!("tcp connect failed: {e}") }),
        }
    };
    let ollama = probe(11434);
    let lmstudio = probe(1234);
    let providers = crate::providers::providers_list_sync();
    let endpoint_health: Vec<serde_json::Value> = providers.iter()
        .filter(|p| p.kind == "model-endpoint")
        .map(|p| {
            let h = crate::providers::provider_health_sync(&p.id);
            serde_json::json!({ "id": p.id, "status": p.status, "health_ok": h.ok, "detail": h.detail, "models": h.models.len() })
        })
        .collect();
    // Real CLIs end-to-end.
    let mut cli_results = serde_json::Map::new();
    for pid in ["claude-code", "opencode", "antigravity", "gemini", "codex"] {
        let auth = crate::providers::provider_auth_status_sync(pid);
        let installed = providers.iter().any(|p| p.id == pid && p.status != "not-found");
        let mut entry = serde_json::json!({
            "installed": installed,
            "auth_state": auth.state,
            "auth_detail": auth.detail,
            "ran": false,
        });
        let runnable = installed && !matches!(auth.state.as_str(), "not-authenticated" | "not-installed" | "unreachable");
        if runnable {
            let marker = format!("ENTRY-OK-{pid}");
            let run_id = start_run(eng.clone(), StartArgs {
                run_id: None, thread_root: None, message_id: None,
                provider: pid.into(), model: String::new(),
                prompt: format!("Reply with exactly: {marker}"),
                cwd: cwd.clone(), context_chars: 0, permission_mode: "supervised".into(), run_mode: "act".into(), plan_id: None,
            }).unwrap_or_default();
            let rec = wait_terminal(&eng, &run_id, 240);
            let gated = rec.as_ref().and_then(|_| wait_gate(&eng, &run_id, 90));
            let evs = eng.store.events_after(&run_id, 0);
            let output_events = evs.iter().filter(|e| e.kind == "output").count();
            let seq_ok = evs.iter().enumerate().all(|(i, e)| e.seq == (i as i64) + 1);
            entry = serde_json::json!({
                "installed": installed,
                "auth_state": auth.state,
                "auth_detail": auth.detail,
                "ran": true,
                "run_id": run_id,
                "status": rec.as_ref().map(|r| r.status.clone()),
                "marker_in_output": rec.as_ref().map(|r| r.output.contains(&marker)).unwrap_or(false),
                "output_excerpt": rec.as_ref().map(|r| r.output.chars().take(300).collect::<String>()),
                "error_code": rec.as_ref().and_then(|r| r.error.as_ref().map(|e| e.code.clone())),
                "exit_code": rec.as_ref().and_then(|r| r.exit_code),
                "output_events": output_events,
                "events_total": evs.len(),
                "seq_contiguous": seq_ok,
                "gate_status": gated.as_ref().map(|r| r.gate_status.clone()),
            });
        }
        cli_results.insert(pid.to_string(), entry);
    }
    // Real-CLI cancel: opencode carries the prompt in argv, so an
    // orphan scan over /proc cmdlines is meaningful evidence.
    let cancel_marker = "ENTRY-CANCEL-XYZ-9911";
    let cancel_run = start_run(eng.clone(), StartArgs {
        run_id: None, thread_root: None, message_id: None,
        provider: "opencode".into(), model: String::new(),
        prompt: format!("{cancel_marker} Write a very long detailed essay about the history of computing, at least 3000 words."),
        cwd: cwd.clone(), context_chars: 0, permission_mode: "supervised".into(), run_mode: "act".into(), plan_id: None,
    }).unwrap_or_default();
    std::thread::sleep(Duration::from_secs(5));
    let _ = eng.cancel(&cancel_run);
    let cancel_rec = wait_terminal(&eng, &cancel_run, 60);
    std::thread::sleep(Duration::from_millis(800));
    let mut orphan_alive = false;
    if let Ok(entries) = std::fs::read_dir("/proc") {
        for e in entries.flatten() {
            let name = e.file_name().to_string_lossy().to_string();
            if !name.chars().all(|c| c.is_ascii_digit()) { continue; }
            if let Ok(cmd) = std::fs::read_to_string(format!("/proc/{name}/cmdline")) {
                if cmd.contains(cancel_marker) { orphan_alive = true; }
            }
        }
    }
    serde_json::json!({
        "sandbox": cwd,
        "endpoints": { "ollama_11434": ollama, "lmstudio_1234": lmstudio, "endpoint_health": endpoint_health },
        "clis": cli_results,
        "cancel": {
            "run_id": cancel_run,
            "status": cancel_rec.as_ref().map(|r| r.status.clone()),
            "partial_kept": cancel_rec.as_ref().map(|r| !r.output.is_empty() || !r.stderr_tail.is_empty()).unwrap_or(false),
            "orphan_with_marker_alive": orphan_alive,
        },
    })
}

// ---------------------------------------------------------------- Round 2 core
// Attention + approvals. Approvals and questions are durable rows in
// the runs store (event-sourced alongside run events): they survive
// restart. Supervised runs pause for real — pre-run approval before
// spawn, and SIGSTOP/SIGCONT mid-run at adapter markers — never a
// fake pause. Adapters that cannot receive mid-run answers over
// stdin deliver answers as next-turn context, labelled honestly.

use crate::models::{AgentQuestion, Approval, Plan, PlanStep, ThreadAttention};

/// SHA-256 (FIPS 180-4), compact implementation for script digests.
pub fn sha256_hex(data: &[u8]) -> String {
    const K: [u32; 64] = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
    ];
    let mut h: [u32; 8] = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];
    let bit_len = (data.len() as u64).wrapping_mul(8);
    let mut msg = data.to_vec();
    msg.push(0x80);
    while msg.len() % 64 != 56 { msg.push(0); }
    msg.extend_from_slice(&bit_len.to_be_bytes());
    for chunk in msg.chunks_exact(64) {
        let mut w = [0u32; 64];
        for i in 0..16 {
            w[i] = u32::from_be_bytes([chunk[i * 4], chunk[i * 4 + 1], chunk[i * 4 + 2], chunk[i * 4 + 3]]);
        }
        for i in 16..64 {
            let s0 = w[i - 15].rotate_right(7) ^ w[i - 15].rotate_right(18) ^ (w[i - 15] >> 3);
            let s1 = w[i - 2].rotate_right(17) ^ w[i - 2].rotate_right(19) ^ (w[i - 2] >> 10);
            w[i] = w[i - 16].wrapping_add(s0).wrapping_add(w[i - 7]).wrapping_add(s1);
        }
        let (mut a, mut b, mut c, mut d, mut e, mut f, mut g, mut hh) = (h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7]);
        for i in 0..64 {
            let s1 = e.rotate_right(6) ^ e.rotate_right(11) ^ e.rotate_right(25);
            let ch = (e & f) ^ ((!e) & g);
            let t1 = hh.wrapping_add(s1).wrapping_add(ch).wrapping_add(K[i]).wrapping_add(w[i]);
            let s0 = a.rotate_right(2) ^ a.rotate_right(13) ^ a.rotate_right(22);
            let maj = (a & b) ^ (a & c) ^ (b & c);
            let t2 = s0.wrapping_add(maj);
            hh = g; g = f; f = e; e = d.wrapping_add(t1); d = c; c = b; b = a; a = t1.wrapping_add(t2);
        }
        h[0] = h[0].wrapping_add(a); h[1] = h[1].wrapping_add(b); h[2] = h[2].wrapping_add(c); h[3] = h[3].wrapping_add(d);
        h[4] = h[4].wrapping_add(e); h[5] = h[5].wrapping_add(f); h[6] = h[6].wrapping_add(g); h[7] = h[7].wrapping_add(hh);
    }
    h.iter().map(|x| format!("{x:08x}")).collect()
}

fn new_id(prefix: &str) -> String {
    format!("{prefix}-{}", crate::timeutil::new_id())
}

// ---- thread state (attention / permission / budget) ----

impl Engine {
    fn thread_state_row(&self, thread_root: &str) -> Option<(String, Option<String>, String, f64, f64)> {
        let conn = self.store.conn.lock().ok()?;
        conn.query_row(
            "SELECT attention,snooze_until,permission_mode,budget_usd,budget_hard_usd FROM thread_state WHERE thread_root=?1",
            params![thread_root],
            |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?, r.get::<_, String>(2)?, r.get::<_, f64>(3)?, r.get::<_, f64>(4)?)),
        ).ok()
    }

    pub fn thread_permission(&self, thread_root: &str) -> String {
        self.thread_state_row(thread_root).map(|r| r.2).unwrap_or_else(|| "supervised".into())
    }

    fn ensure_thread_state(&self, thread_root: &str) {
        if let Ok(conn) = self.store.conn.lock() {
            let _ = conn.execute(
                "INSERT OR IGNORE INTO thread_state(thread_root,updated_at) VALUES(?1,?2)",
                params![thread_root, now()],
            );
        }
    }

    fn thread_budget(&self, thread_root: Option<&str>) -> (f64, f64) {
        match thread_root {
            Some(root) => self.thread_state_row(root).map(|r| (r.3, r.4)).unwrap_or((5.0, 25.0)),
            None => (5.0, 25.0),
        }
    }
}

/// Pure attention derivation — the single source of truth for inbox
/// sections (unit-tested; the frontend only groups by `section`).
/// Precedence: a pending approval/question always needs you (even
/// snoozed — it is signal, not noise); then stored snooze/settle;
/// then running; then failed/interrupted/done-unreviewed needs you.
pub fn derive_attention_section(
    attention: &str,
    snooze_until: Option<&str>,
    now_rfc: &str,
    pending_approvals: i64,
    pending_questions: i64,
    active_runs: i64,
    latest_run_status: &str,
) -> &'static str {
    if pending_approvals > 0 || pending_questions > 0 {
        return "needs_you";
    }
    if attention == "settled" || attention == "archived" {
        return "settled";
    }
    if attention == "snoozed" {
        match snooze_until {
            Some(until) if until > now_rfc => return "snoozed",
            _ => {} // expired snooze wakes the thread
        }
    }
    if active_runs > 0 {
        return "running";
    }
    match latest_run_status {
        "failed" | "interrupted" | "done" => "needs_you",
        "awaiting_approval" | "awaiting_input" => "needs_you",
        _ => "active",
    }
}

/// Section ordering rank: Needs-you first, then Running, Snoozed,
/// Settled; recency breaks ties (applied by the caller).
pub fn section_rank(section: &str) -> i64 {
    match section {
        "needs_you" => 0,
        "running" => 1,
        "active" => 2,
        "snoozed" => 3,
        _ => 4,
    }
}

// ---- approvals ----

fn row_to_approval(r: &rusqlite::Row) -> rusqlite::Result<Approval> {
    Ok(Approval {
        id: r.get("id")?,
        run_id: r.get("run_id")?,
        thread_root: r.get("thread_root")?,
        kind: r.get("kind")?,
        tool: r.get("tool")?,
        target: r.get("target")?,
        detail: r.get("detail")?,
        digest: r.get("digest")?,
        status: r.get("status")?,
        deny_message: r.get("deny_message")?,
        created_at: r.get("created_at")?,
        decided_at: r.get("decided_at")?,
    })
}

const APPROVAL_COLS: &str = "id,run_id,thread_root,kind,tool,target,detail,digest,status,deny_message,created_at,decided_at";

impl Engine {
    fn get_approval(&self, id: &str) -> Option<Approval> {
        let conn = self.store.conn.lock().ok()?;
        conn.query_row(&format!("SELECT {APPROVAL_COLS} FROM approvals WHERE id=?1"), params![id], row_to_approval).ok()
    }

    fn list_approvals(&self, thread_root: Option<&str>, pending_only: bool) -> Vec<Approval> {
        let Ok(conn) = self.store.conn.lock() else { return vec![] };
        let mut sql = format!("SELECT {APPROVAL_COLS} FROM approvals WHERE 1=1");
        if thread_root.is_some() { sql.push_str(" AND thread_root=?1"); }
        if pending_only { sql.push_str(" AND status='pending'"); }
        sql.push_str(" ORDER BY created_at DESC LIMIT 200");
        let Ok(mut stmt) = conn.prepare(&sql) else { return vec![] };
        let rows = match thread_root {
            Some(t) => stmt.query_map(params![t], row_to_approval),
            None => stmt.query_map([], row_to_approval),
        };
        match rows { Ok(it) => it.flatten().collect(), Err(_) => vec![] }
    }

    /// Create a pending approval, reusing an identical pending one
    /// (restart-safe: a resumed waiter never duplicates the request).
    fn create_approval(&self, run_id: Option<&str>, thread_root: Option<&str>, kind: &str, tool: &str, target: &str, detail: &str, digest: &str) -> Option<Approval> {
        {
            let conn = self.store.conn.lock().ok()?;
            let existing = conn.query_row(
                &format!("SELECT {APPROVAL_COLS} FROM approvals WHERE status='pending' AND kind=?1 AND tool=?2 AND target=?3 AND COALESCE(run_id,'')=COALESCE(?4,'') ORDER BY created_at DESC LIMIT 1"),
                params![kind, tool, target, run_id], row_to_approval,
            ).ok();
            if let Some(a) = existing { return Some(a); }
        }
        let id = new_id("appr");
        let ts = now();
        {
            let conn = self.store.conn.lock().ok()?;
            conn.execute(
                "INSERT INTO approvals(id,run_id,thread_root,kind,tool,target,detail,digest,status,created_at) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,'pending',?9)",
                params![id, run_id, thread_root, kind, tool, target, detail, digest, ts],
            ).ok()?;
        }
        if let Some(rid) = run_id {
            if let Some(ev) = self.append_event(rid, "approval_created", serde_json::json!({
                "approval_id": id, "kind": kind, "tool": tool, "target": target, "detail": detail, "digest": digest,
            }), None, None, None, None, None) {
                self.publish(&ev);
            }
        }
        self.get_approval(&id)
    }

    /// Scoped thread grant match: same thread + kind + tool, and the
    /// target equals the granted pattern or lives under it (path
    /// prefix). Scripts are never grant-matched.
    fn grant_matches(&self, thread_root: Option<&str>, kind: &str, tool: &str, target: &str) -> bool {
        if kind == "script" { return false; }
        let Some(root) = thread_root else { return false };
        let Ok(conn) = self.store.conn.lock() else { return false };
        let Ok(mut stmt) = conn.prepare("SELECT pattern FROM approval_grants WHERE thread_root=?1 AND kind=?2 AND tool=?3") else { return false };
        let patterns: Vec<String> = match stmt.query_map(params![root, kind, tool], |r| r.get::<_, String>(0)) {
            Ok(it) => it.flatten().collect(),
            Err(_) => vec![],
        };
        patterns.iter().any(|p| target == p || target.starts_with(&format!("{}/", p.trim_end_matches('/'))))
    }

    fn add_grant(&self, thread_root: &str, kind: &str, tool: &str, pattern: &str) {
        if kind == "script" { return; }
        if let Ok(conn) = self.store.conn.lock() {
            let _ = conn.execute(
                "INSERT INTO approval_grants(id,thread_root,kind,tool,pattern,created_at) VALUES(?1,?2,?3,?4,?5,?6)",
                params![new_id("grant"), thread_root, kind, tool, pattern, now()],
            );
        }
    }
}

#[derive(Clone, Debug, PartialEq)]
enum Decision {
    AllowOnce,
    AllowThread,
    Deny(String),
    Cancelled,
}

/// Block until the approval is decided (or the run is cancelled).
/// Polls the durable store — this is what makes the pause survive
/// restart: a fresh waiter on boot picks up the same row.
fn wait_for_decision(engine: &Engine, approval_id: &str, run_id: &str) -> Decision {
    loop {
        if let Some(rec) = engine.store.get_run(run_id) {
            if matches!(rec.status.as_str(), "cancelling" | "cancelled") {
                return Decision::Cancelled;
            }
        }
        if let Some(a) = engine.get_approval(approval_id) {
            match a.status.as_str() {
                "allowed_once" => return Decision::AllowOnce,
                "allowed_thread" => return Decision::AllowThread,
                "denied" => return Decision::Deny(a.deny_message.clone()),
                "expired_restart" => return Decision::Deny("approval expired across restart".into()),
                _ => {}
            }
        }
        std::thread::sleep(Duration::from_millis(400));
    }
}

fn expire_pending_for_run(engine: &Engine, run_id: &str) {
    if let Ok(conn) = engine.store.conn.lock() {
        let _ = conn.execute("UPDATE approvals SET status='expired_restart', decided_at=?1 WHERE run_id=?2 AND status='pending'", params![now(), run_id]);
        let _ = conn.execute("UPDATE questions SET status='expired_restart', answered_at=?1 WHERE run_id=?2 AND status='pending'", params![now(), run_id]);
    }
}

/// Decide an approval exactly once: the status transition is a
/// compare-and-set on `pending`, so double-clicks and racing
/// waiters can never execute twice. Returns the decided approval.
pub fn decide_approval(engine: &SharedEngine, id: &str, decision: &str, message: &str) -> Result<Approval, CommandError> {
    let approval = engine.get_approval(id).ok_or_else(|| CommandError::new("approval_not_found", "approval not found", None))?;
    if approval.status != "pending" {
        return Err(CommandError::new("already_decided", format!("approval already {}", approval.status), None));
    }
    if decision == "allow_thread" && approval.kind == "script" {
        return Err(CommandError::new("script_never_always", "scripts are approved by digest, once — never always-allow", None));
    }
    // Script approvals bind to the exact digest: if the file changed
    // since the request, the approval no longer covers it.
    if approval.kind == "script" && decision != "deny" {
        let current = std::fs::read(&approval.target).map(|b| sha256_hex(&b)).unwrap_or_default();
        if current != approval.digest {
            return Err(CommandError::new("digest_changed", "script changed since the approval request — request a fresh approval for the new digest", None));
        }
    }
    let new_status = match decision {
        "allow_once" => "allowed_once",
        "allow_thread" => "allowed_thread",
        "deny" => "denied",
        _ => return Err(CommandError::new("invalid_decision", format!("unknown decision: {decision}"), None)),
    };
    let changed = {
        let conn = engine.store.conn.lock().map_err(|e| CommandError::new("store_error", e.to_string(), None))?;
        conn.execute(
            "UPDATE approvals SET status=?1, deny_message=?2, decided_at=?3 WHERE id=?4 AND status='pending'",
            params![new_status, if decision == "deny" { message } else { "" }, now(), id],
        ).map_err(|e| CommandError::new("store_error", e.to_string(), None))?
    };
    if changed == 0 {
        return Err(CommandError::new("already_decided", "approval was already decided", None));
    }
    if decision == "allow_thread" {
        if let Some(root) = &approval.thread_root {
            engine.add_grant(root, &approval.kind, &approval.tool, &approval.target);
        }
    }
    if let Some(rid) = &approval.run_id {
        if let Some(ev) = engine.append_event(rid, "approval_decided", serde_json::json!({
            "approval_id": id, "decision": decision, "message": message, "kind": approval.kind, "target": approval.target,
        }), None, None, None, None, None) {
            engine.publish(&ev);
        }
    }
    // Side effects that start new work (plan execution/revision,
    // script execution) happen here, once, after the CAS succeeds.
    match approval.kind.as_str() {
        "plan" => {
            if decision == "deny" {
                spawn_plan_revision(engine.clone(), &approval, message);
            } else {
                spawn_plan_execution(engine.clone(), &approval);
            }
        }
        "script" if decision == "allow_once" => {
            spawn_script_run(engine.clone(), &approval);
        }
        _ => {}
    }
    engine.get_approval(id).ok_or_else(|| CommandError::new("store_error", "approval vanished", None))
}

// ---- questions ----

fn row_to_question(r: &rusqlite::Row) -> rusqlite::Result<AgentQuestion> {
    Ok(AgentQuestion {
        id: r.get("id")?,
        run_id: r.get("run_id")?,
        thread_root: r.get("thread_root")?,
        text: r.get("text")?,
        status: r.get("status")?,
        answer: r.get("answer")?,
        delivery: r.get("delivery")?,
        created_at: r.get("created_at")?,
        answered_at: r.get("answered_at")?,
    })
}

impl Engine {
    fn get_question(&self, id: &str) -> Option<AgentQuestion> {
        let conn = self.store.conn.lock().ok()?;
        conn.query_row("SELECT id,run_id,thread_root,text,status,answer,delivery,created_at,answered_at FROM questions WHERE id=?1", params![id], row_to_question).ok()
    }

    fn create_question(&self, run_id: &str, thread_root: Option<&str>, text: &str) -> Option<AgentQuestion> {
        let id = new_id("q");
        {
            let conn = self.store.conn.lock().ok()?;
            conn.execute(
                "INSERT INTO questions(id,run_id,thread_root,text,status,created_at) VALUES(?1,?2,?3,?4,'pending',?5)",
                params![id, run_id, thread_root, text, now()],
            ).ok()?;
        }
        if let Some(ev) = self.append_event(run_id, "question_created", serde_json::json!({ "question_id": id, "text": text }), None, None, None, None, None) {
            self.publish(&ev);
        }
        self.get_question(&id)
    }

    fn list_questions(&self, thread_root: Option<&str>, pending_only: bool) -> Vec<AgentQuestion> {
        let Ok(conn) = self.store.conn.lock() else { return vec![] };
        let mut sql = "SELECT id,run_id,thread_root,text,status,answer,delivery,created_at,answered_at FROM questions WHERE 1=1".to_string();
        if thread_root.is_some() { sql.push_str(" AND thread_root=?1"); }
        if pending_only { sql.push_str(" AND status='pending'"); }
        sql.push_str(" ORDER BY created_at DESC LIMIT 200");
        let Ok(mut stmt) = conn.prepare(&sql) else { return vec![] };
        let rows = match thread_root {
            Some(t) => stmt.query_map(params![t], row_to_question),
            None => stmt.query_map([], row_to_question),
        };
        match rows { Ok(it) => it.flatten().collect(), Err(_) => vec![] }
    }
}

fn wait_for_answer(engine: &Engine, question_id: &str, run_id: &str) -> Option<String> {
    loop {
        if let Some(rec) = engine.store.get_run(run_id) {
            if matches!(rec.status.as_str(), "cancelling" | "cancelled") {
                return None;
            }
        }
        if let Some(q) = engine.get_question(question_id) {
            match q.status.as_str() {
                "answered" => return Some(q.answer.clone()),
                "expired_restart" => return None,
                _ => {}
            }
        }
        std::thread::sleep(Duration::from_millis(400));
    }
}

// ---- plans ----

impl Engine {
    fn create_plan(&self, run_id: &str, thread_root: Option<&str>, revision: i64) -> Option<String> {
        let id = new_id("plan");
        let ts = now();
        let conn = self.store.conn.lock().ok()?;
        conn.execute(
            "INSERT INTO plans(id,run_id,thread_root,status,revision,created_at,updated_at) VALUES(?1,?2,?3,'pending',?4,?5,?5)",
            params![id, run_id, thread_root, revision, ts],
        ).ok()?;
        let _ = conn.execute("UPDATE runs SET plan_id=?1 WHERE run_id=?2", params![id, run_id]);
        Some(id)
    }

    fn add_plan_step(&self, plan_id: &str, title: &str) {
        if let Ok(conn) = self.store.conn.lock() {
            let seq: i64 = conn.query_row("SELECT COALESCE(MAX(seq),0)+1 FROM plan_steps WHERE plan_id=?1", params![plan_id], |r| r.get(0)).unwrap_or(1);
            let _ = conn.execute(
                "INSERT INTO plan_steps(id,plan_id,seq,title,status,updated_at) VALUES(?1,?2,?3,?4,'pending',?5)",
                params![new_id("step"), plan_id, seq, title, now()],
            );
        }
    }

    fn set_plan_step_status(&self, plan_id: &str, seq: i64, status: &str, checkpoint: &str) {
        if let Ok(conn) = self.store.conn.lock() {
            let _ = conn.execute(
                "UPDATE plan_steps SET status=?1, checkpoint=CASE WHEN ?2='' THEN checkpoint ELSE ?2 END, updated_at=?3 WHERE plan_id=?4 AND seq=?5",
                params![status, checkpoint, now(), plan_id, seq],
            );
        }
    }

    fn set_plan_status(&self, plan_id: &str, status: &str) {
        if let Ok(conn) = self.store.conn.lock() {
            let _ = conn.execute("UPDATE plans SET status=?1, updated_at=?2 WHERE id=?3", params![status, now(), plan_id]);
        }
    }

    fn get_plan(&self, plan_id: &str) -> Option<Plan> {
        let conn = self.store.conn.lock().ok()?;
        let mut plan = conn.query_row(
            "SELECT id,run_id,thread_root,status,revision,feedback,execution_run_id,created_at,updated_at FROM plans WHERE id=?1",
            params![plan_id],
            |r| Ok(Plan {
                id: r.get(0)?, run_id: r.get(1)?, thread_root: r.get(2)?, status: r.get(3)?,
                revision: r.get(4)?, feedback: r.get(5)?, execution_run_id: r.get(6)?,
                created_at: r.get(7)?, updated_at: r.get(8)?, steps: vec![],
            }),
        ).ok()?;
        drop(conn);
        plan.steps = self.plan_steps(plan_id);
        Some(plan)
    }

    fn plan_steps(&self, plan_id: &str) -> Vec<PlanStep> {
        let Ok(conn) = self.store.conn.lock() else { return vec![] };
        let Ok(mut stmt) = conn.prepare("SELECT id,plan_id,seq,title,status,checkpoint,updated_at FROM plan_steps WHERE plan_id=?1 ORDER BY seq") else { return vec![] };
        let rows = stmt.query_map(params![plan_id], |r| Ok(PlanStep {
            id: r.get(0)?, plan_id: r.get(1)?, seq: r.get(2)?, title: r.get(3)?,
            status: r.get(4)?, checkpoint: r.get(5)?, updated_at: r.get(6)?,
        }));
        match rows { Ok(it) => it.flatten().collect(), Err(_) => vec![] }
    }

    fn list_plans(&self, thread_root: Option<&str>) -> Vec<Plan> {
        let ids: Vec<String> = {
            let Ok(conn) = self.store.conn.lock() else { return vec![] };
            let sql = match thread_root {
                Some(_) => "SELECT id FROM plans WHERE thread_root=?1 ORDER BY created_at DESC LIMIT 50",
                None => "SELECT id FROM plans ORDER BY created_at DESC LIMIT 50",
            };
            let Ok(mut stmt) = conn.prepare(sql) else { return vec![] };
            fn first_col(r: &rusqlite::Row) -> rusqlite::Result<String> { r.get(0) }
            let rows = match thread_root {
                Some(t) => stmt.query_map(params![t], first_col),
                None => stmt.query_map([], first_col),
            };
            match rows { Ok(it) => it.flatten().collect(), Err(_) => vec![] }
        };
        ids.iter().filter_map(|id| self.get_plan(id)).collect()
    }
}

/// Per-step checkpoint evidence: git porcelain digest + changed
/// count in the run's cwd (honest "not a repo" when it isn't one).
fn step_checkpoint(cwd: &str) -> String {
    let out = std::process::Command::new("git")
        .args(["-C", cwd, "status", "--porcelain"])
        .output();
    match out {
        Ok(o) if o.status.success() => {
            let text = String::from_utf8_lossy(&o.stdout).to_string();
            let count = text.lines().count();
            format!("git:{}:{}", &sha256_hex(text.as_bytes())[..12], count)
        }
        _ => "no-git".to_string(),
    }
}

const PLAN_INSTRUCTION: &str = "\n\n[CodeVeen Plan mode] Do NOT execute anything yet. Produce a step-by-step plan only. Emit each step as its own line in exactly this format: [[CODEVEEN-PLAN-STEP <short step title>]] — one line per step, in order. You may add brief explanation lines outside the step lines.";

fn spawn_plan_execution(engine: SharedEngine, approval: &Approval) {
    let Some(plan_run_id) = approval.run_id.clone() else { return };
    let Some(plan_rec) = engine.store.get_run(&plan_run_id) else { return };
    let Some(plan_id) = plan_rec.plan_id.clone() else { return };
    let steps = engine.plan_steps(&plan_id);
    if steps.is_empty() { return; }
    engine.set_plan_status(&plan_id, "executing");
    let step_lines: Vec<String> = steps.iter().map(|s| format!("{}. {}", s.seq, s.title)).collect();
    let prompt = format!(
        "Execute this approved plan step by step. Before each step emit a line: [[CODEVEEN-STEP-START n]] and after completing it: [[CODEVEEN-STEP-DONE n]] where n is the step number.\n\nSteps:\n{}\n\nOriginal task:\n{}",
        step_lines.join("\n"),
        plan_rec.prompt
    );
    let exec_id = start_run(engine.clone(), StartArgs {
        run_id: None,
        thread_root: plan_rec.thread_root.clone(),
        message_id: None,
        provider: plan_rec.provider.clone(),
        model: plan_rec.model.clone(),
        prompt,
        cwd: plan_rec.cwd.clone(),
        context_chars: 0,
        permission_mode: plan_rec.permission_mode.clone(),
        run_mode: "act".into(),
        plan_id: Some(plan_id.clone()),
    });
    if let Ok(exec_id) = exec_id {
        if let Ok(conn) = engine.store.conn.lock() {
            let _ = conn.execute("UPDATE plans SET execution_run_id=?1, status='executing', updated_at=?2 WHERE id=?3", params![exec_id, now(), plan_id]);
        }
        if let Some(ev) = engine.append_event(&plan_run_id, "plan_execution_started", serde_json::json!({ "plan_id": plan_id, "execution_run_id": exec_id }), None, None, None, None, None) {
            engine.publish(&ev);
        }
    }
}

fn spawn_plan_revision(engine: SharedEngine, approval: &Approval, message: &str) {
    let Some(plan_run_id) = approval.run_id.clone() else { return };
    let Some(plan_rec) = engine.store.get_run(&plan_run_id) else { return };
    let Some(plan_id) = plan_rec.plan_id.clone() else { return };
    let plan = engine.get_plan(&plan_id);
    let revision = plan.as_ref().map(|p| p.revision).unwrap_or(1);
    engine.set_plan_status(&plan_id, "denied");
    if let Ok(conn) = engine.store.conn.lock() {
        let _ = conn.execute("UPDATE plans SET feedback=?1 WHERE id=?2", params![message, plan_id]);
    }
    if revision >= 3 {
        // Bounded revisions: the deny message is on the record; a
        // human decides the next move instead of an infinite loop.
        if let Some(ev) = engine.append_event(&plan_run_id, "plan_revision_capped", serde_json::json!({ "plan_id": plan_id, "message": message }), None, None, None, None, None) {
            engine.publish(&ev);
        }
        return;
    }
    // The deny message returns to the agent as the revision prompt —
    // log evidence is the plan_revision_requested event + new run.
    if let Some(ev) = engine.append_event(&plan_run_id, "plan_revision_requested", serde_json::json!({ "plan_id": plan_id, "message": message }), None, None, None, None, None) {
        engine.publish(&ev);
    }
    let prompt = format!(
        "Revise your plan. Reviewer feedback: {message}\n\nOriginal task:\n{}",
        plan_rec.prompt
    );
    let _ = start_run(engine.clone(), StartArgs {
        run_id: None,
        thread_root: plan_rec.thread_root.clone(),
        message_id: None,
        provider: plan_rec.provider.clone(),
        model: plan_rec.model.clone(),
        prompt,
        cwd: plan_rec.cwd.clone(),
        context_chars: 0,
        permission_mode: plan_rec.permission_mode.clone(),
        run_mode: "plan".into(),
        plan_id: None,
    });
}

fn spawn_script_run(engine: SharedEngine, approval: &Approval) {
    let cwd = std::path::Path::new(&approval.target)
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| paths::project_root().to_string_lossy().to_string());
    let _ = start_run(engine.clone(), StartArgs {
        run_id: None,
        thread_root: approval.thread_root.clone(),
        message_id: None,
        provider: "local-script".into(),
        model: String::new(),
        prompt: approval.target.clone(),
        cwd,
        context_chars: 0,
        permission_mode: "full".into(), // the script approval itself is the gate
        run_mode: "act".into(),
        plan_id: None,
    });
}

// ---- usage / cost ----

#[derive(Default, Clone)]
struct UsageAcc {
    input_tokens: i64,
    output_tokens: i64,
    reported_cost: Option<f64>,
    source: String,
}

/// List prices per 1M tokens (input, output) for cost estimation.
/// Unknown models stay unknown — never invented numbers.
fn price_per_1m(model: &str) -> Option<(f64, f64)> {
    let m = model.to_lowercase();
    if m.contains("opus") { Some((15.0, 75.0)) }
    else if m.contains("sonnet") { Some((3.0, 15.0)) }
    else if m.contains("haiku") { Some((1.0, 5.0)) }
    else if m.contains("gpt-5") { Some((1.25, 10.0)) }
    else if m.contains("gpt-4o-mini") { Some((0.15, 0.60)) }
    else if m.contains("gpt-4o") { Some((2.50, 10.0)) }
    else if m.contains("gemini-2.5-pro") { Some((1.25, 10.0)) }
    else if m.contains("gemini-2.5-flash") { Some((0.30, 2.50)) }
    else { None }
}

impl UsageAcc {
    fn cost(&self, provider: &str, model: &str) -> (String, Option<f64>) {
        if let Some(c) = self.reported_cost {
            return ("reported".into(), Some(c));
        }
        if self.input_tokens > 0 || self.output_tokens > 0 {
            if provider == "ollama" || provider == "lm-studio" || provider.starts_with("endpoint-") {
                // Local endpoints bill nothing per token.
                return ("plan".into(), Some(0.0));
            }
            if let Some((pin, pout)) = price_per_1m(model) {
                let c = (self.input_tokens as f64 / 1e6) * pin + (self.output_tokens as f64 / 1e6) * pout;
                return ("estimated".into(), Some(c));
            }
            return ("unknown".into(), None);
        }
        ("unknown".into(), None)
    }
}

impl Engine {
    fn persist_usage(&self, run_id: &str, provider: &str, model: &str, usage: &UsageAcc) {
        let (kind, cost) = usage.cost(provider, model);
        let json = serde_json::json!({
            "input_tokens": usage.input_tokens,
            "output_tokens": usage.output_tokens,
            "source": usage.source,
        }).to_string();
        if let Ok(conn) = self.store.conn.lock() {
            let _ = conn.execute(
                "UPDATE runs SET cost_kind=?1, cost_usd=?2, usage_json=?3, updated_at=?4 WHERE run_id=?5",
                params![kind, cost, json, now(), run_id],
            );
        }
        if let Some(ev) = self.append_event(run_id, "usage", serde_json::json!({
            "input_tokens": usage.input_tokens, "output_tokens": usage.output_tokens,
            "cost_kind": kind, "cost_usd": cost, "source": usage.source,
        }), None, None, None, None, None) {
            self.publish(&ev);
        }
    }
}

/// Parse one provider JSON line into (display_text, usage_delta).
/// Returns None when the line is not provider JSON (raw fallback).
fn parse_provider_json(provider: &str, line: &str) -> Option<(String, Option<UsageAcc>)> {
    let v: serde_json::Value = serde_json::from_str(line.trim()).ok()?;
    match provider {
        "claude-code" => {
            match v.get("type").and_then(|t| t.as_str()) {
                Some("assistant") => {
                    let mut text = String::new();
                    if let Some(blocks) = v.pointer("/message/content").and_then(|c| c.as_array()) {
                        for b in blocks {
                            if let Some(t) = b.get("text").and_then(|t| t.as_str()) {
                                text.push_str(t);
                            }
                        }
                    }
                    Some((text, None))
                }
                Some("result") => {
                    let u = v.get("usage");
                    let input = u.and_then(|u| u.get("input_tokens")).and_then(|x| x.as_i64()).unwrap_or(0)
                        + u.and_then(|u| u.get("cache_creation_input_tokens")).and_then(|x| x.as_i64()).unwrap_or(0)
                        + u.and_then(|u| u.get("cache_read_input_tokens")).and_then(|x| x.as_i64()).unwrap_or(0);
                    let output = u.and_then(|u| u.get("output_tokens")).and_then(|x| x.as_i64()).unwrap_or(0);
                    let cost = v.get("total_cost_usd").and_then(|x| x.as_f64());
                    Some((String::new(), Some(UsageAcc { input_tokens: input, output_tokens: output, reported_cost: cost, source: "claude stream-json result (provider-reported)".into() })))
                }
                _ => Some((String::new(), None)),
            }
        }
        "opencode" => {
            match v.get("type").and_then(|t| t.as_str()) {
                Some("text") => {
                    let text = v.pointer("/part/text").and_then(|t| t.as_str()).unwrap_or("").to_string();
                    Some((text, None))
                }
                Some("step_finish") => {
                    let tokens = v.pointer("/part/tokens");
                    let input = tokens.and_then(|t| t.get("input")).and_then(|x| x.as_i64()).unwrap_or(0);
                    let output = tokens.and_then(|t| t.get("output")).and_then(|x| x.as_i64()).unwrap_or(0);
                    let cost = v.pointer("/part/cost").and_then(|x| x.as_f64());
                    Some((String::new(), Some(UsageAcc { input_tokens: input, output_tokens: output, reported_cost: cost, source: "opencode step_finish (provider-reported)".into() })))
                }
                _ => Some((String::new(), None)),
            }
        }
        "codex" => {
            match v.get("type").and_then(|t| t.as_str()) {
                Some("item.completed") => {
                    let text = v.pointer("/item/text").and_then(|t| t.as_str()).unwrap_or("").to_string();
                    Some((text, None))
                }
                Some("turn.completed") => {
                    let u = v.get("usage");
                    let input = u.and_then(|u| u.get("input_tokens")).and_then(|x| x.as_i64()).unwrap_or(0);
                    let output = u.and_then(|u| u.get("output_tokens")).and_then(|x| x.as_i64()).unwrap_or(0);
                    Some((String::new(), Some(UsageAcc { input_tokens: input, output_tokens: output, reported_cost: None, source: "codex turn.completed tokens".into() })))
                }
                _ => Some((String::new(), None)),
            }
        }
        _ => None,
    }
}

// ---- pre-run approval classifier ----

/// Does this supervised run need a pre-run approval? Mutation
/// intent in the prompt gates the spawn; read-only prompts run
/// immediately. Plan mode is gated by the plan approval instead.
/// Bridge/Muse runs have their own worker gates.
pub fn needs_preapproval(provider: &str, prompt: &str, run_mode: &str, permission_mode: &str) -> bool {
    if matches!(permission_mode, "full" | "auto") { return false; }
    if run_mode == "plan" { return false; }
    if matches!(provider, "local" | "muse-bridge" | "local-script") { return false; }
    if permission_mode == "ask" { return true; }
    let lower = prompt.to_lowercase();
    const MUTATION: &[&str] = &[
        "write", "edit", "create", "delete", "remove", "modify", "fix", "implement",
        "refactor", "add", "update", "change", "build", "install", "run the", "execute",
        "commit", "push", "rename", "move", "replace", "generate", "make a", "make the",
        "set up", "setup", "patch", "migrate", "deploy",
    ];
    // Single verbs match on word boundaries only — substring matching
    // made "fix" fire on "FIXTURE" in echoed context. Multi-word
    // phrases still match as substrings.
    MUTATION.iter().any(|w| {
        let w = w.trim();
        if w.contains(' ') { lower.contains(w) } else { lower.split(|c: char| !c.is_alphanumeric()).any(|tok| tok == w) }
    })
}

fn planned_action_summary(provider: &str, cwd: &str, prompt: &str, permission_mode: &str) -> String {
    let excerpt: String = prompt.chars().take(240).collect();
    format!(
        "Run {provider} in {cwd} with {permission_mode} permission flags. Task: {excerpt}"
    )
}

// ---- output ingestion: provider JSON, markers, usage, budgets ----

struct Ingest {
    line_buf: String,
    usage: UsageAcc,
    budget_exceeded: bool,
    denied: Option<String>,
    /// Mid-stream Destructive Guard hit (tool_use Bash/Shell command).
    guard_hit: Option<crate::safety::GuardHit>,
}

impl Ingest {
    fn new() -> Ingest {
        Ingest {
            line_buf: String::new(),
            usage: UsageAcc::default(),
            budget_exceeded: false,
            denied: None,
            guard_hit: None,
        }
    }
}

fn parse_marker_kv(s: &str) -> std::collections::HashMap<String, String> {
    let mut map = std::collections::HashMap::new();
    let mut rest = s.trim();
    while let Some(eq) = rest.find('=') {
        let key = rest[..eq].trim().rsplit(' ').next().unwrap_or("").to_string();
        let after = &rest[eq + 1..];
        // value runs to the next " key=" or end
        let mut end = after.len();
        let bytes = after.as_bytes();
        let mut i = 0;
        while i < bytes.len() {
            if bytes[i] == b' ' {
                if let Some(nq) = after[i + 1..].find('=') {
                    let cand = &after[i + 1..i + 1 + nq];
                    if !cand.is_empty() && cand.chars().all(|c| c.is_alphanumeric() || c == '_') {
                        end = i;
                        break;
                    }
                }
            }
            i += 1;
        }
        map.insert(key, after[..end].trim().to_string());
        rest = after[end..].trim_start();
        if rest.is_empty() { break; }
    }
    map
}

fn ingest_usage(engine: &Engine, run_id: &str, args: &StartArgs, ingest: &mut Ingest, delta: UsageAcc, pgid: Option<i32>) {
    ingest.usage.input_tokens += delta.input_tokens;
    ingest.usage.output_tokens += delta.output_tokens;
    if delta.reported_cost.is_some() {
        let prev = ingest.usage.reported_cost.unwrap_or(0.0);
        ingest.usage.reported_cost = Some(prev + delta.reported_cost.unwrap_or(0.0));
    }
    if !delta.source.is_empty() {
        ingest.usage.source = delta.source;
    }
    engine.persist_usage(run_id, &args.provider, &args.model, &ingest.usage);
    // Hard budget stop (soft warn is a UI concern over the same data).
    let (_, hard) = engine.thread_budget(args.thread_root.as_deref());
    let (_, cost) = ingest.usage.cost(&args.provider, &args.model);
    if let Some(c) = cost {
        if c > hard && !ingest.budget_exceeded {
            ingest.budget_exceeded = true;
            engine.output_event(run_id, "stderr", &format!("[budget] hard stop: cost ${c:.4} exceeds hard budget ${hard:.2}\n"));
            if let Some(p) = pgid {
                procutil::kill_group(p, "-CONT");
                procutil::kill_group(p, "-TERM");
            }
        }
    }
}

fn handle_approval_marker(engine: &SharedEngine, run_id: &str, args: &StartArgs, ingest: &mut Ingest, line: &str, pgid: Option<i32>) {
    let inner = line.trim().trim_start_matches("[[CODEVEEN-APPROVAL").trim_end_matches("]]");
    let kv = parse_marker_kv(inner);
    let kind = kv.get("kind").cloned().unwrap_or_else(|| "tool".into());
    let target = kv.get("target").cloned().unwrap_or_default();
    let detail = kv.get("detail").cloned().unwrap_or_else(|| format!("{} requests {kind} on {target}", args.provider));
    if args.permission_mode == "full" {
        if let Some(ev) = engine.append_event(run_id, "approval_skipped_full_access", serde_json::json!({ "kind": kind, "target": target }), None, None, None, None, None) {
            engine.publish(&ev);
        }
        return;
    }
    if engine.grant_matches(args.thread_root.as_deref(), &kind, &args.provider, &target) {
        if let Some(ev) = engine.append_event(run_id, "approval_auto_granted", serde_json::json!({ "kind": kind, "target": target }), None, None, None, None, None) {
            engine.publish(&ev);
        }
        return;
    }
    let approval = engine.create_approval(Some(run_id), args.thread_root.as_deref(), &kind, &args.provider, &target, &detail, "");
    let approval_id = approval.map(|a| a.id).unwrap_or_default();
    engine.transition(run_id, &Cmd::AwaitApproval, serde_json::json!({ "approval_id": approval_id, "kind": kind, "target": target }), None, None);
    // Real pause: freeze the whole process group while waiting.
    if let Some(p) = pgid { procutil::kill_group(p, "-STOP"); }
    let decision = wait_for_decision(engine, &approval_id, run_id);
    if let Some(p) = pgid { procutil::kill_group(p, "-CONT"); }
    match decision {
        Decision::AllowOnce | Decision::AllowThread => {
            engine.transition(run_id, &Cmd::Resume, serde_json::json!({ "approval_id": approval_id }), None, None);
        }
        Decision::Deny(msg) => {
            engine.output_event(run_id, "stderr", &format!("[approval denied] {msg}\n"));
            ingest.denied = Some(msg);
            if let Some(p) = pgid {
                procutil::kill_group(p, "-TERM");
            }
        }
        Decision::Cancelled => {}
    }
}

fn handle_question_marker(engine: &SharedEngine, run_id: &str, args: &StartArgs, line: &str, pgid: Option<i32>) {
    let text = line.trim().trim_start_matches("[[CODEVEEN-QUESTION").trim_end_matches("]]").trim().to_string();
    let question = engine.create_question(run_id, args.thread_root.as_deref(), &text);
    let question_id = question.map(|q| q.id).unwrap_or_default();
    engine.transition(run_id, &Cmd::AwaitInput, serde_json::json!({ "question_id": question_id, "text": text }), None, None);
    if let Some(p) = pgid { procutil::kill_group(p, "-STOP"); }
    let answer = wait_for_answer(engine, &question_id, run_id);
    if let Some(p) = pgid { procutil::kill_group(p, "-CONT"); }
    if let Some(answer) = answer {
        // Deliver over stdin when the adapter kept it open; otherwise
        // the answer is recorded as next-turn context (honest label).
        let mut delivery = "followup";
        {
            let active = engine.active.lock().unwrap();
            if let Some(run) = active.get(run_id) {
                let mut slot = run.stdin.lock().unwrap();
                if let Some(stdin) = slot.as_mut() {
                    if stdin.write_all(format!("ANSWER: {answer}\n").as_bytes()).is_ok() {
                        let _ = stdin.flush();
                        delivery = "stdin";
                    }
                }
            }
        }
        if let Ok(conn) = engine.store.conn.lock() {
            let _ = conn.execute("UPDATE questions SET delivery=?1 WHERE id=?2", params![delivery, question_id]);
        }
        if let Some(ev) = engine.append_event(run_id, "question_answered", serde_json::json!({ "question_id": question_id, "answer": answer, "delivery": delivery }), None, None, None, None, None) {
            engine.publish(&ev);
        }
        if delivery == "followup" {
            engine.output_event(run_id, "stderr", &format!("[question answered — delivered as next-turn context] {answer}\n"));
        }
        engine.transition(run_id, &Cmd::Resume, serde_json::json!({ "question_id": question_id }), None, None);
    }
}

/// Extract a human-readable provider error from a structured JSON
/// event. OpenCode emits several shapes across versions
/// (`error`, `session.error`, nested `part.error`, `data.message`);
/// returning None for non-error events keeps normal JSON parsing
/// untouched.
fn extract_provider_error(v: &serde_json::Value) -> Option<String> {
    let ty = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
    let has_error_field = v.get("error").is_some() || v.pointer("/part/error").is_some();
    if !ty.contains("error") && !has_error_field {
        return None;
    }
    fn find_message(v: &serde_json::Value, depth: usize) -> Option<String> {
        if depth > 4 { return None; }
        match v {
            serde_json::Value::String(s) if !s.trim().is_empty() => Some(s.clone()),
            serde_json::Value::Object(map) => {
                for key in ["message", "detail", "name", "code"] {
                    if let Some(s) = map.get(key).and_then(|x| x.as_str()) {
                        if !s.trim().is_empty() {
                            // Prefer the deepest message: check nested
                            // data/error first when present.
                            for nest in ["data", "error", "part", "cause"] {
                                if let Some(m) = map.get(nest).and_then(|n| find_message(n, depth + 1)) {
                                    if m != s { return Some(m); }
                                }
                            }
                            return Some(s.to_string());
                        }
                    }
                }
                for nest in ["data", "error", "part", "cause", "properties"] {
                    if let Some(m) = map.get(nest).and_then(|n| find_message(n, depth + 1)) {
                        return Some(m);
                    }
                }
                None
            }
            serde_json::Value::Array(items) => items.iter().find_map(|i| find_message(i, depth + 1)),
            _ => None,
        }
    }
    find_message(v, 0).map(|m| {
        let t = m.trim();
        if t.is_empty() { "provider error".to_string() } else { t.to_string() }
    })
}

fn ingest_line(engine: &SharedEngine, run_id: &str, args: &StartArgs, ingest: &mut Ingest, line: &str, pgid: Option<i32>) {
    let trimmed = line.trim_end_matches('\n');
    // Real Destructive Guard: scan provider tool_use / shell JSON *before*
    // echoing text so Bash/Shell never runs when standing denies match.
    if ingest.guard_hit.is_none() {
        for cmd in crate::safety::tool_commands_from_provider_json(&args.provider, trimmed.trim()) {
            if let Some(hit) = crate::safety::check_destructive_text(&cmd) {
                engine.output_event(
                    run_id,
                    "stderr",
                    &format!(
                        "[destructive-guard] blocked tool command ({}) — {}\n  command: {}\n",
                        hit.rule, hit.reason, cmd
                    ),
                );
                if let Some(ev) = engine.append_event(
                    run_id,
                    "destructive_blocked",
                    serde_json::json!({
                        "rule": hit.rule,
                        "reason": hit.reason,
                        "command": cmd,
                        "source": "tool_stream",
                    }),
                    None,
                    None,
                    None,
                    None,
                    None,
                ) {
                    engine.publish(&ev);
                }
                ingest.guard_hit = Some(hit);
                if let Some(p) = pgid {
                    procutil::kill_group(p, "-CONT");
                    procutil::kill_group(p, "-TERM");
                }
                return;
            }
        }
    }
    // Structured provider errors land on stderr so the error
    // taxonomy (and the user) sees the real cause, not raw JSON.
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(trimmed.trim()) {
        let ty = v.get("type").and_then(|t| t.as_str()).unwrap_or("");
        if args.provider == "claude-code" && ty == "result" && v.get("is_error").and_then(|x| x.as_bool()) == Some(true) {
            let msg = v.get("result").and_then(|r| r.as_str()).unwrap_or("provider error").to_string();
            engine.output_event(run_id, "stderr", &format!("{msg}\n"));
            if let Some((_, Some(u))) = parse_provider_json(&args.provider, trimmed) {
                ingest_usage(engine, run_id, args, ingest, u, pgid);
            }
            return;
        }
        if args.provider == "opencode" {
            if let Some(msg) = extract_provider_error(&v) {
                engine.output_event(run_id, "stderr", &format!("{msg}\n"));
                return;
            }
        }
    }
    // Provider structured JSON first (claude/opencode/codex).
    if let Some((text, usage)) = parse_provider_json(&args.provider, trimmed) {
        if !text.is_empty() {
            engine.output_event(run_id, "stdout", &text);
        }
        if let Some(u) = usage {
            ingest_usage(engine, run_id, args, ingest, u, pgid);
        }
        return;
    }
    let t = trimmed.trim();
    if t.starts_with("[[CODEVEEN-APPROVAL") {
        handle_approval_marker(engine, run_id, args, ingest, t, pgid);
        return;
    }
    if t.starts_with("[[CODEVEEN-QUESTION") {
        handle_question_marker(engine, run_id, args, t, pgid);
        return;
    }
    if t.starts_with("[[CODEVEEN-PLAN-STEP") {
        let title = t.trim_start_matches("[[CODEVEEN-PLAN-STEP").trim_end_matches("]]").trim().to_string();
        if let Some(plan_id) = &args.plan_id {
            engine.add_plan_step(plan_id, &title);
            if let Some(ev) = engine.append_event(run_id, "plan_step", serde_json::json!({ "plan_id": plan_id, "title": title }), None, None, None, None, None) {
                engine.publish(&ev);
            }
        }
        engine.output_event(run_id, "stdout", line);
        return;
    }
    if t.starts_with("[[CODEVEEN-STEP-START") || t.starts_with("[[CODEVEEN-STEP-DONE") {
        let done = t.starts_with("[[CODEVEEN-STEP-DONE");
        let n: i64 = t.chars().filter(|c| c.is_ascii_digit()).collect::<String>().parse().unwrap_or(0);
        if let Some(plan_id) = &args.plan_id {
            if done {
                let cp = step_checkpoint(&args.cwd);
                engine.set_plan_step_status(plan_id, n, "done", &cp);
                if let Some(ev) = engine.append_event(run_id, "plan_checkpoint", serde_json::json!({ "plan_id": plan_id, "step": n, "checkpoint": cp }), None, None, None, None, None) {
                    engine.publish(&ev);
                }
            } else {
                engine.set_plan_step_status(plan_id, n, "running", "");
                if let Some(ev) = engine.append_event(run_id, "plan_step_started", serde_json::json!({ "plan_id": plan_id, "step": n }), None, None, None, None, None) {
                    engine.publish(&ev);
                }
            }
        }
        engine.output_event(run_id, "stdout", line);
        return;
    }
    if t.starts_with("[[CODEVEEN-USAGE") {
        let kv = parse_marker_kv(t.trim_start_matches("[[CODEVEEN-USAGE").trim_end_matches("]]"));
        let delta = UsageAcc {
            input_tokens: kv.get("in").and_then(|v| v.parse().ok()).unwrap_or(0),
            output_tokens: kv.get("out").and_then(|v| v.parse().ok()).unwrap_or(0),
            reported_cost: kv.get("cost_usd").and_then(|v| v.parse().ok()),
            source: "provider usage marker (reported)".into(),
        };
        ingest_usage(engine, run_id, args, ingest, delta, pgid);
        return;
    }
    engine.output_event(run_id, "stdout", line);
}

fn ingest_stdout(engine: &SharedEngine, run_id: &str, args: &StartArgs, ingest: &mut Ingest, text: &str, pgid: Option<i32>) {
    ingest.line_buf.push_str(text);
    while let Some(pos) = ingest.line_buf.find('\n') {
        let line: String = ingest.line_buf.drain(..=pos).collect();
        ingest_line(engine, run_id, args, ingest, &line, pgid);
        if ingest.denied.is_some() || ingest.budget_exceeded || ingest.guard_hit.is_some() {
            // Stop ingesting further markers once the run is being
            // torn down; remaining text is still recorded raw.
            let rest = std::mem::take(&mut ingest.line_buf);
            if !rest.is_empty() {
                engine.output_event(run_id, "stdout", &rest);
            }
            break;
        }
    }
}

fn ingest_flush(engine: &SharedEngine, run_id: &str, args: &StartArgs, ingest: &mut Ingest, pgid: Option<i32>) {
    if !ingest.line_buf.is_empty() {
        let rest = std::mem::take(&mut ingest.line_buf);
        ingest_line(engine, run_id, args, ingest, &rest, pgid);
    }
}

/// After a run reaches a terminal state: plan-mode runs publish
/// their plan for approval; execution runs settle the plan.
fn finalize_plan_outcome(engine: &SharedEngine, run_id: &str) {
    let Some(rec) = engine.store.get_run(run_id) else { return };
    let Some(plan_id) = rec.plan_id.clone() else { return };
    let Some(plan) = engine.get_plan(&plan_id) else { return };
    if rec.run_mode == "plan" && plan.run_id == run_id {
        if rec.status == "done" {
            // Bridge/endpoint lanes deliver output whole, not through the
            // line ingester that creates plan steps for process runs.
            // Parse step markers from the final output so plan mode works
            // on every lane, not just CLI processes.
            if engine.plan_steps(&plan_id).is_empty() {
                for line in rec.output.lines() {
                    let t = line.trim();
                    if t.starts_with("[[CODEVEEN-PLAN-STEP") {
                        let title = t.trim_start_matches("[[CODEVEEN-PLAN-STEP").trim_end_matches("]]").trim().to_string();
                        if !title.is_empty() { engine.add_plan_step(&plan_id, &title); }
                    }
                }
            }
            let steps = engine.plan_steps(&plan_id);
            if steps.is_empty() {
                engine.set_plan_status(&plan_id, "failed");
                if let Some(ev) = engine.append_event(run_id, "plan_failed", serde_json::json!({ "plan_id": plan_id, "reason": "plan run produced no steps" }), None, None, None, None, None) {
                    engine.publish(&ev);
                }
            } else {
                engine.set_plan_status(&plan_id, "pending");
                let detail = format!("Approve plan ({} steps)? First step: {}", steps.len(), steps[0].title);
                let _ = engine.create_approval(Some(run_id), rec.thread_root.as_deref(), "plan", &rec.provider, &plan_id, &detail, "");
                if let Some(ev) = engine.append_event(run_id, "plan_ready", serde_json::json!({ "plan_id": plan_id, "steps": steps.len() }), None, None, None, None, None) {
                    engine.publish(&ev);
                }
            }
        } else if matches!(rec.status.as_str(), "failed" | "cancelled" | "interrupted") {
            engine.set_plan_status(&plan_id, "failed");
        }
    } else if plan.execution_run_id.as_deref() == Some(run_id) {
        let steps = engine.plan_steps(&plan_id);
        let all_done = !steps.is_empty() && steps.iter().all(|s| s.status == "done");
        if rec.status == "done" && all_done {
            engine.set_plan_status(&plan_id, "done");
            if let Some(ev) = engine.append_event(run_id, "plan_done", serde_json::json!({ "plan_id": plan_id }), None, None, None, None, None) {
                engine.publish(&ev);
            }
        } else if matches!(rec.status.as_str(), "done" | "failed" | "cancelled" | "interrupted") {
            for s in &steps {
                if s.status != "done" {
                    engine.set_plan_step_status(&plan_id, s.seq, "failed", "");
                }
            }
            engine.set_plan_status(&plan_id, "failed");
            if let Some(ev) = engine.append_event(run_id, "plan_failed", serde_json::json!({ "plan_id": plan_id, "run_status": rec.status, "all_steps_done": all_done }), None, None, None, None, None) {
                engine.publish(&ev);
            }
        }
    }
}

/// Resume pre-run approval/question waiters after a restart.
/// Mid-run pauses were already interrupted at boot (pipes lost).
pub fn resume_waiters(engine: SharedEngine) {
    let paused = engine.store.list_runs(Some(&["awaiting_approval", "awaiting_input"]), 500);
    for r in paused {
        if engine.recorded_pgid(&r.run_id).is_some() {
            continue;
        }
        let eng = engine.clone();
        let run_id = r.run_id.clone();
        std::thread::spawn(move || {
            let args = StartArgs {
                run_id: Some(run_id.clone()),
                thread_root: r.thread_root.clone(),
                message_id: r.message_id.clone(),
                provider: r.provider.clone(),
                model: r.model.clone(),
                prompt: r.prompt.clone(),
                cwd: r.cwd.clone(),
                context_chars: r.context_chars,
                permission_mode: r.permission_mode.clone(),
                run_mode: r.run_mode.clone(),
                plan_id: r.plan_id.clone(),
            };
            execute(eng, run_id, args);
        });
    }
}

// ---- Round 2 commands ----

#[tauri::command]
pub async fn thread_attention_set(engine: tauri::State<'_, SharedEngine>, thread_root: String, attention: String, snooze_until: Option<String>) -> Result<(), CommandError> {
    if !matches!(attention.as_str(), "active" | "settled" | "snoozed" | "archived") {
        return Err(CommandError::new("invalid_attention", format!("unknown attention: {attention}"), None));
    }
    engine.ensure_thread_state(&thread_root);
    let conn = engine.store.conn.lock().map_err(|e| CommandError::new("store_error", e.to_string(), None))?;
    conn.execute(
        "UPDATE thread_state SET attention=?1, snooze_until=?2, updated_at=?3 WHERE thread_root=?4",
        params![attention, snooze_until, now(), thread_root],
    ).map_err(|e| CommandError::new("store_error", e.to_string(), None))?;
    Ok(())
}

pub fn set_thread_permission(engine: &Engine, thread_root: &str, mode: &str, confirmed: bool) -> Result<String, CommandError> {
    match mode {
        "ask" | "auto" | "supervised" => {}
        "full" => {
            if !confirmed {
                return Err(CommandError::new("full_access_requires_confirmation", "Full access requires explicit opt-in with the warning confirmed", None));
            }
        }
        _ => return Err(CommandError::new("invalid_permission_mode", format!("unknown mode: {mode}"), None)),
    }
    engine.ensure_thread_state(thread_root);
    let conn = engine.store.conn.lock().map_err(|e| CommandError::new("store_error", e.to_string(), None))?;
    conn.execute(
        "UPDATE thread_state SET permission_mode=?1, updated_at=?2 WHERE thread_root=?3",
        params![mode, now(), thread_root],
    ).map_err(|e| CommandError::new("store_error", e.to_string(), None))?;
    Ok(mode.to_string())
}

#[tauri::command]
pub async fn thread_permission_set(engine: tauri::State<'_, SharedEngine>, thread_root: String, mode: String, confirmed: Option<bool>) -> Result<String, CommandError> {
    set_thread_permission(&engine, &thread_root, &mode, confirmed.unwrap_or(false))
}

#[tauri::command]
pub async fn thread_budget_set(engine: tauri::State<'_, SharedEngine>, thread_root: String, budget_usd: f64, budget_hard_usd: f64) -> Result<(), CommandError> {
    if budget_usd < 0.0 || budget_hard_usd < budget_usd {
        return Err(CommandError::new("invalid_budget", "hard budget must be >= soft budget >= 0", None));
    }
    engine.ensure_thread_state(&thread_root);
    let conn = engine.store.conn.lock().map_err(|e| CommandError::new("store_error", e.to_string(), None))?;
    conn.execute(
        "UPDATE thread_state SET budget_usd=?1, budget_hard_usd=?2, updated_at=?3 WHERE thread_root=?4",
        params![budget_usd, budget_hard_usd, now(), thread_root],
    ).map_err(|e| CommandError::new("store_error", e.to_string(), None))?;
    Ok(())
}

fn git_branch_of(cwd: &str) -> String {
    if cwd.is_empty() { return String::new(); }
    let out = std::process::Command::new("git")
        .args(["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"])
        .output();
    match out {
        Ok(o) if o.status.success() => String::from_utf8_lossy(&o.stdout).trim().to_string(),
        _ => String::new(),
    }
}

pub fn attention_list(engine: &Engine) -> Vec<ThreadAttention> {
    let roots: Vec<String> = {
        let Ok(conn) = engine.store.conn.lock() else { return vec![] };
        let mut set: Vec<String> = Vec::new();
        for sql in [
            "SELECT thread_root FROM thread_pins",
            "SELECT DISTINCT thread_root FROM runs WHERE thread_root IS NOT NULL",
            "SELECT thread_root FROM thread_state",
        ] {
            if let Ok(mut stmt) = conn.prepare(sql) {
                if let Ok(it) = stmt.query_map([], |r| r.get::<_, String>(0)) {
                    for v in it.flatten() {
                        if !set.contains(&v) { set.push(v); }
                    }
                }
            }
        }
        set
    };
    let now_rfc = now();
    let mut out: Vec<ThreadAttention> = Vec::new();
    for root in roots {
        let (attention, snooze_until, permission_mode, budget_usd, budget_hard_usd) = engine
            .thread_state_row(&root)
            .unwrap_or_else(|| ("active".into(), None, "supervised".into(), 5.0, 25.0));
        let pin = engine.pin_get(&root);
        let (pending_approvals, pending_questions, active_runs, latest_status, latest_at, cost_sum, kinds) = {
            let Ok(conn) = engine.store.conn.lock() else { continue };
            let pa: i64 = conn.query_row("SELECT COUNT(*) FROM approvals WHERE thread_root=?1 AND status='pending'", params![root], |r| r.get(0)).unwrap_or(0);
            let pq: i64 = conn.query_row("SELECT COUNT(*) FROM questions WHERE thread_root=?1 AND status='pending'", params![root], |r| r.get(0)).unwrap_or(0);
            let ar: i64 = conn.query_row("SELECT COUNT(*) FROM runs WHERE thread_root=?1 AND status IN ('queued','running','streaming','cancelling','awaiting_approval','awaiting_input')", params![root], |r| r.get(0)).unwrap_or(0);
            let latest: (String, String) = conn.query_row(
                "SELECT status, created_at FROM runs WHERE thread_root=?1 ORDER BY created_at DESC LIMIT 1",
                params![root], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)),
            ).unwrap_or_default();
            let cost: Option<f64> = conn.query_row("SELECT SUM(cost_usd) FROM runs WHERE thread_root=?1 AND cost_usd IS NOT NULL", params![root], |r| r.get::<_, Option<f64>>(0)).ok().flatten();
            let mut kinds: Vec<String> = Vec::new();
            if let Ok(mut stmt) = conn.prepare("SELECT DISTINCT cost_kind FROM runs WHERE thread_root=?1") {
                if let Ok(it) = stmt.query_map(params![root], |r| r.get::<_, String>(0)) {
                    kinds = it.flatten().collect();
                }
            }
            (pa, pq, ar, latest.0, latest.1, cost, kinds)
        };
        let cost_kind = if cost_sum.is_none() {
            "unknown".to_string()
        } else if kinds.iter().any(|k| k == "unknown") {
            "partial".to_string()
        } else if kinds.iter().any(|k| k == "estimated") {
            "estimated".to_string()
        } else if kinds.iter().all(|k| k == "plan") {
            "plan".to_string()
        } else {
            "reported".to_string()
        };
        let cwd = pin.as_ref().map(|p| p.cwd.clone()).unwrap_or_default();
        let provider = pin.as_ref().map(|p| p.provider.clone()).unwrap_or_default();
        let section = derive_attention_section(&attention, snooze_until.as_deref(), &now_rfc, pending_approvals, pending_questions, active_runs, &latest_status).to_string();
        let budget_warn = cost_sum.map(|c| budget_usd > 0.0 && c >= budget_usd * 0.8).unwrap_or(false);
        out.push(ThreadAttention {
            thread_root: root,
            section,
            attention,
            snooze_until,
            permission_mode,
            provider,
            branch: git_branch_of(&cwd),
            cwd,
            pending_approvals,
            pending_questions,
            latest_run_status: latest_status,
            latest_run_at: latest_at,
            active_runs,
            cost_usd: cost_sum,
            cost_kind,
            budget_usd,
            budget_hard_usd,
            budget_warn,
        });
    }
    out.sort_by(|a, b| {
        section_rank(&a.section)
            .cmp(&section_rank(&b.section))
            .then_with(|| b.latest_run_at.cmp(&a.latest_run_at))
    });
    out
}

#[tauri::command]
pub async fn thread_attention_list(engine: tauri::State<'_, SharedEngine>) -> Result<Vec<ThreadAttention>, CommandError> {
    let eng = engine.inner().clone();
    tauri::async_runtime::spawn_blocking(move || attention_list(&eng))
        .await
        .map_err(|e| CommandError::new("store_error", e.to_string(), None))
}

#[tauri::command]
pub async fn approvals_list(engine: tauri::State<'_, SharedEngine>, thread_root: Option<String>, pending_only: Option<bool>) -> Result<Vec<Approval>, CommandError> {
    Ok(engine.list_approvals(thread_root.as_deref(), pending_only.unwrap_or(false)))
}

#[tauri::command]
pub async fn approval_decide(engine: tauri::State<'_, SharedEngine>, id: String, decision: String, message: Option<String>) -> Result<Approval, CommandError> {
    let eng = engine.inner().clone();
    let msg = message.unwrap_or_default();
    tauri::async_runtime::spawn_blocking(move || decide_approval(&eng, &id, &decision, &msg))
        .await
        .map_err(|e| CommandError::new("store_error", e.to_string(), None))?
}

#[tauri::command]
pub async fn questions_list(engine: tauri::State<'_, SharedEngine>, thread_root: Option<String>, pending_only: Option<bool>) -> Result<Vec<AgentQuestion>, CommandError> {
    Ok(engine.list_questions(thread_root.as_deref(), pending_only.unwrap_or(false)))
}

#[tauri::command]
pub async fn question_answer(engine: tauri::State<'_, SharedEngine>, id: String, answer: String) -> Result<AgentQuestion, CommandError> {
    if answer.trim().is_empty() {
        return Err(CommandError::new("answer_empty", "answer is empty", None));
    }
    let changed = {
        let conn = engine.store.conn.lock().map_err(|e| CommandError::new("store_error", e.to_string(), None))?;
        conn.execute(
            "UPDATE questions SET status='answered', answer=?1, answered_at=?2 WHERE id=?3 AND status='pending'",
            params![answer, now(), id],
        ).map_err(|e| CommandError::new("store_error", e.to_string(), None))?
    };
    if changed == 0 {
        return Err(CommandError::new("already_answered", "question was already answered or expired", None));
    }
    engine.get_question(&id).ok_or_else(|| CommandError::new("store_error", "question vanished", None))
}

#[tauri::command]
pub async fn plans_list(engine: tauri::State<'_, SharedEngine>, thread_root: Option<String>) -> Result<Vec<Plan>, CommandError> {
    let eng = engine.inner().clone();
    tauri::async_runtime::spawn_blocking(move || eng.list_plans(thread_root.as_deref()))
        .await
        .map_err(|e| CommandError::new("store_error", e.to_string(), None))
}

#[tauri::command]
pub async fn plan_get(engine: tauri::State<'_, SharedEngine>, plan_id: String) -> Result<Plan, CommandError> {
    engine.get_plan(&plan_id).ok_or_else(|| CommandError::new("plan_not_found", "plan not found", None))
}

pub fn script_request(engine: &Engine, path: &str, thread_root: Option<&str>) -> Result<Approval, CommandError> {
    let bytes = std::fs::read(path).map_err(|e| CommandError::new("script_not_found", format!("cannot read script: {e}"), None))?;
    if bytes.len() > 1_000_000 {
        return Err(CommandError::new("script_too_large", "script exceeds 1MB approval limit", None));
    }
    let digest = sha256_hex(&bytes);
    let preview: String = String::from_utf8_lossy(&bytes).lines().take(6).collect::<Vec<_>>().join("\n");
    // A new digest supersedes older pending approvals for this path.
    {
        let conn = engine.store.conn.lock().map_err(|e| CommandError::new("store_error", e.to_string(), None))?;
        let _ = conn.execute(
            "UPDATE approvals SET status='denied', deny_message='superseded by a new digest request', decided_at=?1 WHERE kind='script' AND target=?2 AND status='pending' AND digest<>?3",
            params![now(), path, digest],
        );
    }
    let detail = format!("Run script {path}\nsha256:{digest}\n---\n{preview}");
    engine.create_approval(None, thread_root, "script", "local-script", path, &detail, &digest)
        .ok_or_else(|| CommandError::new("store_error", "could not create approval", None))
}

#[tauri::command]
pub async fn script_approval_request(engine: tauri::State<'_, SharedEngine>, path: String, thread_root: Option<String>) -> Result<Approval, CommandError> {
    script_request(&engine, &path, thread_root.as_deref())
}

#[tauri::command]
pub async fn app_active_runs(engine: tauri::State<'_, SharedEngine>) -> Result<Vec<RunRecord>, CommandError> {
    Ok(engine.store.list_runs(Some(&["queued", "running", "streaming", "cancelling", "awaiting_approval", "awaiting_input"]), 100))
}

#[tauri::command]
pub async fn app_quit(app: tauri::AppHandle, engine: tauri::State<'_, SharedEngine>) -> Result<(), CommandError> {
    engine.kill_all();
    app.exit(0);
    Ok(())
}

// ---------------------------------------------------------------- Round 2 proofs
#[cfg(any(debug_assertions, feature = "autotest"))]
fn wait_status(engine: &Engine, run_id: &str, want: &[&str], secs: u64) -> Option<RunRecord> {
    let deadline = Instant::now() + Duration::from_secs(secs);
    loop {
        if let Some(r) = engine.store.get_run(run_id) {
            if want.contains(&r.status.as_str()) {
                return Some(r);
            }
        }
        if Instant::now() > deadline { return engine.store.get_run(run_id); }
        std::thread::sleep(Duration::from_millis(200));
    }
}

#[cfg(any(debug_assertions, feature = "autotest"))]
fn wait_pending_approval(engine: &Engine, run_id: &str, secs: u64) -> Option<Approval> {
    let deadline = Instant::now() + Duration::from_secs(secs);
    loop {
        let pending = engine.list_approvals(None, true);
        if let Some(a) = pending.iter().find(|a| a.run_id.as_deref() == Some(run_id)) {
            return Some(a.clone());
        }
        if Instant::now() > deadline { return None; }
        std::thread::sleep(Duration::from_millis(200));
    }
}

#[cfg(any(debug_assertions, feature = "autotest"))]
fn r2_sandbox(name: &str) -> std::path::PathBuf {
    let dir = std::path::PathBuf::from(format!("/tmp/codeveen-r2-sandbox/{name}"));
    let _ = std::fs::remove_dir_all(&dir);
    let _ = std::fs::create_dir_all(&dir);
    let _ = std::fs::write(dir.join(".codeveen-checks.json"), r#"{"steps":[{"name":"r2 sandbox check","command":"true"}]}"#);
    let _ = std::fs::write(dir.join("README.md"), "CodeVeen Round 2 sandbox.\n");
    let _ = std::process::Command::new("git").args(["init", "-q"]).current_dir(&dir).status();
    let _ = std::process::Command::new("git").args(["add", "-A"]).current_dir(&dir).status();
    let _ = std::process::Command::new("git").args(["-c", "user.email=r2@codeveen.local", "-c", "user.name=CodeVeen R2", "commit", "-qm", "r2 sandbox"]).current_dir(&dir).status();
    dir
}

#[cfg(any(debug_assertions, feature = "autotest"))]
fn counter_lines(dir: &std::path::Path) -> usize {
    std::fs::read_to_string(dir.join("fixture-write-counter.txt"))
        .map(|s| s.lines().count())
        .unwrap_or(0)
}

#[cfg(any(debug_assertions, feature = "autotest"))]
pub fn autotest_r2_proofs() -> serde_json::Value {
    let eng = engine();
    resume_waiters(eng.clone());
    let start = |provider: &str, prompt: &str, thread: &str, dir: &std::path::PathBuf, mode: &str, permission: &str| -> String {
        start_run(eng.clone(), StartArgs {
            run_id: None, thread_root: Some(thread.to_string()), message_id: None,
            provider: provider.into(), model: String::new(), prompt: prompt.into(),
            cwd: dir.to_string_lossy().to_string(), context_chars: 0,
            permission_mode: permission.into(), run_mode: mode.into(), plan_id: None,
        }).unwrap_or_default()
    };

    // 1) Supervised pre-run approval + restart durability + exactly once.
    let dir_a = r2_sandbox("a");
    let run1 = start("fixture-write", "write the counter file", "r2-a", &dir_a, "act", "supervised");
    let awaiting1 = wait_status(&eng, &run1, &["awaiting_approval"], 20);
    let appr1 = wait_pending_approval(&eng, &run1, 20);
    // Durability: a fresh store connection (restart equivalent at the
    // store layer) still sees the pending approval.
    let durable = open_store().map(|store| {
        let conn = store.conn.lock().unwrap();
        conn.query_row("SELECT COUNT(*) FROM approvals WHERE id=?1 AND status='pending'", params![appr1.as_ref().map(|a| a.id.clone()).unwrap_or_default()], |r| r.get::<_, i64>(0)).unwrap_or(0) > 0
    }).unwrap_or(false);
    let counter_before = counter_lines(&dir_a);
    let decide1 = appr1.as_ref().map(|a| decide_approval(&eng, &a.id, "allow_once", "").map(|_| "ok".to_string()).unwrap_or_else(|e| e.code));
    let rec1 = wait_terminal(&eng, &run1, 30);
    let counter_after1 = counter_lines(&dir_a);
    let decide_again = appr1.as_ref().map(|a| decide_approval(&eng, &a.id, "allow_once", "").map(|_| "ok".to_string()).unwrap_or_else(|e| e.code));

    // 2) Allow-for-thread grant: second run grants, third auto-grants.
    let run2 = start("fixture-write", "write the counter file again", "r2-a", &dir_a, "act", "supervised");
    let appr2 = wait_pending_approval(&eng, &run2, 20);
    let _ = appr2.as_ref().map(|a| decide_approval(&eng, &a.id, "allow_thread", ""));
    let rec2 = wait_terminal(&eng, &run2, 30);
    let run3 = start("fixture-write", "write the counter file a third time", "r2-a", &dir_a, "act", "supervised");
    let rec3 = wait_terminal(&eng, &run3, 30);
    let ev3 = eng.store.events_after(&run3, 0);
    let auto_granted = ev3.iter().any(|e| e.kind == "approval_auto_granted");
    let counter_after3 = counter_lines(&dir_a);

    // 3) Deny with message (pre-run).
    let dir_b = r2_sandbox("b");
    let run_b = start("fixture-write", "write the counter file", "r2-b", &dir_b, "act", "supervised");
    let appr_b = wait_pending_approval(&eng, &run_b, 20);
    let _ = appr_b.as_ref().map(|a| decide_approval(&eng, &a.id, "deny", "use docs/ instead"));
    let rec_b = wait_terminal(&eng, &run_b, 30);
    let ev_b = eng.store.events_after(&run_b, 0);
    let deny_in_log = ev_b.iter().any(|e| e.payload.to_string().contains("use docs/ instead"));

    // 4) Mid-run approval (SIGSTOP pause) allow + deny.
    let dir_c = r2_sandbox("c");
    let run_c = start("fixture-approval", "please handle the approved file", "r2-c", &dir_c, "act", "supervised");
    let awaiting_c = wait_status(&eng, &run_c, &["awaiting_approval"], 20);
    let file_absent_while_paused = !dir_c.join("approved.txt").exists();
    let appr_c = wait_pending_approval(&eng, &run_c, 20);
    let _ = appr_c.as_ref().map(|a| decide_approval(&eng, &a.id, "allow_once", ""));
    let rec_c = wait_terminal(&eng, &run_c, 30);
    let file_after_allow = dir_c.join("approved.txt").exists();

    let dir_c2 = r2_sandbox("c2");
    let run_c2 = start("fixture-approval", "please handle the approved file", "r2-c2", &dir_c2, "act", "supervised");
    let appr_c2 = wait_pending_approval(&eng, &run_c2, 20);
    let _ = appr_c2.as_ref().map(|a| decide_approval(&eng, &a.id, "deny", "not that file"));
    let rec_c2 = wait_terminal(&eng, &run_c2, 30);
    let file_after_deny = dir_c2.join("approved.txt").exists();

    // 5) Question inbox: answer delivered over stdin.
    let dir_d = r2_sandbox("d");
    let run_d = start("fixture-question", "ask me about the banner", "r2-d", &dir_d, "act", "supervised");
    let awaiting_d = wait_status(&eng, &run_d, &["awaiting_input"], 20);
    let question = eng.list_questions(Some("r2-d"), true).into_iter().next();
    if let Some(q) = &question {
        if let Ok(conn) = eng.store.conn.lock() {
            let _ = conn.execute("UPDATE questions SET status='answered', answer='blue', answered_at=?1 WHERE id=?2", params![now(), q.id]);
        }
    }
    let rec_d = wait_terminal(&eng, &run_d, 30);
    let question_after = question.as_ref().and_then(|q| eng.get_question(&q.id));

    // 6) Plan/Act: plan -> deny with message -> revision -> approve -> execution.
    let dir_e = r2_sandbox("e");
    let run_e = start("fixture-plan", "plan the banner feature", "r2-e", &dir_e, "plan", "supervised");
    let rec_e = wait_terminal(&eng, &run_e, 30);
    let plan1 = eng.list_plans(Some("r2-e")).into_iter().next();
    let plan_appr = wait_pending_approval(&eng, &run_e, 20);
    let _ = plan_appr.as_ref().map(|a| decide_approval(&eng, &a.id, "deny", "add a tests step first"));
    // Revision plan run spawns; wait for a second pending plan.
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut plan2: Option<Plan> = None;
    loop {
        let plans = eng.list_plans(Some("r2-e"));
        if let Some(p) = plans.iter().find(|p| p.status == "pending" && p.steps.iter().any(|s| s.title.contains("Address feedback"))) {
            plan2 = Some(p.clone());
            break;
        }
        if Instant::now() > deadline { break; }
        std::thread::sleep(Duration::from_millis(300));
    }
    let plan2_appr = plan2.as_ref().and_then(|p| wait_pending_approval(&eng, &p.run_id, 20));
    let _ = plan2_appr.as_ref().map(|a| decide_approval(&eng, &a.id, "allow_once", ""));
    let deadline = Instant::now() + Duration::from_secs(90);
    let mut plan_final: Option<Plan> = None;
    loop {
        if let Some(p2) = &plan2 {
            if let Some(p) = eng.get_plan(&p2.id) {
                if p.status == "done" || p.status == "failed" {
                    plan_final = Some(p);
                    break;
                }
            }
        }
        if Instant::now() > deadline { break; }
        std::thread::sleep(Duration::from_millis(300));
    }
    let ev_e = eng.store.events_after(&run_e, 0);
    let revision_in_log = ev_e.iter().any(|e| e.kind == "plan_revision_requested" && e.payload.to_string().contains("add a tests step first"));

    // 7) Script digest approvals.
    let dir_s = r2_sandbox("s");
    let script_path = dir_s.join("setup.sh");
    let _ = std::fs::write(&script_path, "echo ran >> script-ran.txt\n");
    let script_appr = script_request(&eng, &script_path.to_string_lossy(), Some("r2-s")).ok();
    let always_attempt = script_appr.as_ref().map(|a| decide_approval(&eng, &a.id, "allow_thread", "").map(|_| "ok".to_string()).unwrap_or_else(|e| e.code));
    let _ = std::fs::write(&script_path, "echo ran-v2 >> script-ran.txt\n");
    let changed_attempt = script_appr.as_ref().map(|a| decide_approval(&eng, &a.id, "allow_once", "").map(|_| "ok".to_string()).unwrap_or_else(|e| e.code));
    let script_appr2 = script_request(&eng, &script_path.to_string_lossy(), Some("r2-s")).ok();
    let _ = script_appr2.as_ref().map(|a| decide_approval(&eng, &a.id, "allow_once", ""));
    let deadline = Instant::now() + Duration::from_secs(30);
    let mut script_ran = false;
    loop {
        if dir_s.join("script-ran.txt").exists() { script_ran = true; break; }
        if Instant::now() > deadline { break; }
        std::thread::sleep(Duration::from_millis(300));
    }

    // 8) Permission modes.
    let full_unconfirmed = set_thread_permission(&eng, "r2-perm", "full", false).map(|_| "ok".to_string()).unwrap_or_else(|e| e.code);
    let full_confirmed = set_thread_permission(&eng, "r2-perm", "full", true).map(|_| "ok".to_string()).unwrap_or_else(|e| e.code);
    let dir_p = r2_sandbox("p");
    let run_p = start("fixture-write", "write the counter file", "r2-perm", &dir_p, "act", "supervised");
    let rec_p = wait_terminal(&eng, &run_p, 30);
    let full_no_pause = rec_p.as_ref().map(|r| r.status == "done").unwrap_or(false) && counter_lines(&dir_p) == 1;
    let _ = set_thread_permission(&eng, "r2-perm", "supervised", false);

    // 9) Attention ordering: needs-you / running / snoozed / settled.
    let dir_n = r2_sandbox("n");
    let run_n = start("fixture-write", "write the counter file", "r2-needs", &dir_n, "act", "supervised");
    let _ = wait_status(&eng, &run_n, &["awaiting_approval"], 20);
    let dir_r = r2_sandbox("r");
    let run_r = start("fixture-slow", "slow attention run", "r2-running", &dir_r, "act", "supervised");
    let _ = wait_status(&eng, &run_r, &["running", "streaming"], 20);
    let dir_t = r2_sandbox("t");
    let run_t = start("fixture-echo", "settle me", "r2-settled", &dir_t, "act", "supervised");
    let _ = wait_terminal(&eng, &run_t, 30);
    eng.ensure_thread_state("r2-settled");
    if let Ok(conn) = eng.store.conn.lock() {
        let _ = conn.execute("UPDATE thread_state SET attention='settled' WHERE thread_root='r2-settled'", []);
    }
    let dir_z = r2_sandbox("z");
    let run_z = start("fixture-fail", "fail for snooze", "r2-snoozed", &dir_z, "act", "supervised");
    let _ = wait_terminal(&eng, &run_z, 30);
    eng.ensure_thread_state("r2-snoozed");
    if let Ok(conn) = eng.store.conn.lock() {
        let _ = conn.execute("UPDATE thread_state SET attention='snoozed', snooze_until='2999-01-01T00:00:00Z' WHERE thread_root='r2-snoozed'", []);
        // Snoozing a thread with a pending approval must not hide it.
        let _ = conn.execute("INSERT OR IGNORE INTO thread_state(thread_root,updated_at) VALUES('r2-needs',?1)", params![now()]);
        let _ = conn.execute("UPDATE thread_state SET attention='snoozed', snooze_until='2999-01-01T00:00:00Z' WHERE thread_root='r2-needs'", []);
    }
    let attention = attention_list(&eng);
    let section_of = |root: &str| attention.iter().find(|a| a.thread_root == root).map(|a| a.section.clone());
    let idx_of = |root: &str| attention.iter().position(|a| a.thread_root == root);
    // Settle the snoozed thread; deny the needs approval to clean up.
    if let Ok(conn) = eng.store.conn.lock() {
        let _ = conn.execute("UPDATE thread_state SET attention='settled' WHERE thread_root='r2-snoozed'", []);
    }
    let attention_after = attention_list(&eng);
    let settled_after = attention_after.iter().find(|a| a.thread_root == "r2-snoozed").map(|a| a.section.clone());
    let needs_appr = wait_pending_approval(&eng, &run_n, 5);
    let _ = needs_appr.as_ref().map(|a| decide_approval(&eng, &a.id, "deny", "attention proof done"));
    let _ = wait_terminal(&eng, &run_n, 30);
    let _ = eng.cancel(&run_r);
    let _ = wait_terminal(&eng, &run_r, 30);

    // 10) Cost taxonomy + budget hard stop.
    let dir_cost = r2_sandbox("cost");
    let run_cost = start("fixture-usage", "report your usage", "r2-cost", &dir_cost, "act", "supervised");
    let rec_cost = wait_terminal(&eng, &run_cost, 30);
    let run_echo = start("fixture-echo", "just echo", "r2-cost", &dir_cost, "act", "supervised");
    let rec_echo = wait_terminal(&eng, &run_echo, 30);
    eng.ensure_thread_state("r2-cost");
    if let Ok(conn) = eng.store.conn.lock() {
        let _ = conn.execute("UPDATE thread_state SET budget_usd=0.05, budget_hard_usd=0.10 WHERE thread_root='r2-cost'", []);
    }
    let run_budget = start("fixture-usage", "report your usage again", "r2-cost", &dir_cost, "act", "supervised");
    let rec_budget = wait_terminal(&eng, &run_budget, 30);

    let step_files: Vec<bool> = [1, 2, 3].iter().map(|n| dir_e.join(format!("step-{n}.txt")).exists()).collect();
    serde_json::json!({
        "preapproval": {
            "awaited": awaiting1.as_ref().map(|r| r.status.clone()),
            "durable_across_fresh_connection": durable,
            "counter_before": counter_before,
            "decide": decide1,
            "status": rec1.as_ref().map(|r| r.status.clone()),
            "counter_after_allow_once": counter_after1,
            "decide_again": decide_again,
        },
        "allow_thread": {
            "second_status": rec2.as_ref().map(|r| r.status.clone()),
            "third_status": rec3.as_ref().map(|r| r.status.clone()),
            "third_auto_granted": auto_granted,
            "counter_after_third": counter_after3,
        },
        "deny": {
            "status": rec_b.as_ref().map(|r| r.status.clone()),
            "error_code": rec_b.as_ref().and_then(|r| r.error.as_ref().map(|e| e.code.clone())),
            "message_in_event_log": deny_in_log,
            "counter": counter_lines(&dir_b),
        },
        "midrun_approval": {
            "awaited": awaiting_c.as_ref().map(|r| r.status.clone()),
            "file_absent_while_paused": file_absent_while_paused,
            "allow_status": rec_c.as_ref().map(|r| r.status.clone()),
            "file_after_allow": file_after_allow,
            "deny_status": rec_c2.as_ref().map(|r| r.status.clone()),
            "deny_error": rec_c2.as_ref().and_then(|r| r.error.as_ref().map(|e| e.code.clone())),
            "file_after_deny": file_after_deny,
        },
        "question": {
            "awaited": awaiting_d.as_ref().map(|r| r.status.clone()),
            "status": rec_d.as_ref().map(|r| r.status.clone()),
            "answered_in_output": rec_d.as_ref().map(|r| r.output.contains("ANSWERED:blue")).unwrap_or(false),
            "delivery": question_after.as_ref().map(|q| q.delivery.clone()),
        },
        "plan_act": {
            "plan_run_status": rec_e.as_ref().map(|r| r.status.clone()),
            "plan1_steps": plan1.as_ref().map(|p| p.steps.len()),
            "revision_in_log": revision_in_log,
            "plan2_has_feedback_step": plan2.as_ref().map(|p| p.steps.iter().any(|s| s.title.contains("Address feedback"))),
            "final_status": plan_final.as_ref().map(|p| p.status.clone()),
            "final_steps": plan_final.as_ref().map(|p| p.steps.iter().map(|s| serde_json::json!({"seq": s.seq, "title": s.title, "status": s.status, "checkpoint": s.checkpoint})).collect::<Vec<_>>()),
            "step_files": step_files,
        },
        "script_digest": {
            "always_attempt": always_attempt,
            "changed_attempt": changed_attempt,
            "ran_after_fresh_approval": script_ran,
            "digest_len": script_appr2.as_ref().map(|a| a.digest.len()),
        },
        "permission_modes": {
            "full_unconfirmed": full_unconfirmed,
            "full_confirmed": full_confirmed,
            "full_run_no_pause": full_no_pause,
        },
        "attention": {
            "needs_section": section_of("r2-needs"),
            "running_section": section_of("r2-running"),
            "snoozed_section": section_of("r2-snoozed"),
            "settled_section": section_of("r2-settled"),
            "order_needs_before_running": idx_of("r2-needs") < idx_of("r2-running"),
            "order_running_before_snoozed": idx_of("r2-running") < idx_of("r2-snoozed"),
            "order_snoozed_before_settled": idx_of("r2-snoozed") < idx_of("r2-settled"),
            "snoozed_pending_still_needs_you": section_of("r2-needs").as_deref() == Some("needs_you"),
            "settled_after_settle_action": settled_after,
        },
        "cost": {
            "usage_status": rec_cost.as_ref().map(|r| r.status.clone()),
            "usage_kind": rec_cost.as_ref().map(|r| r.cost_kind.clone()),
            "usage_usd": rec_cost.as_ref().and_then(|r| r.cost_usd),
            "echo_kind": rec_echo.as_ref().map(|r| r.cost_kind.clone()),
            "echo_usd": rec_echo.as_ref().and_then(|r| r.cost_usd),
            "budget_status": rec_budget.as_ref().map(|r| r.status.clone()),
            "budget_error": rec_budget.as_ref().and_then(|r| r.error.as_ref().map(|e| e.code.clone())),
        },
    })
}

#[cfg(any(debug_assertions, feature = "autotest"))]
pub fn autotest_entrygate2() -> serde_json::Value {
    let eng = engine();
    let sandbox = std::path::PathBuf::from("/tmp/codeveen-entry-sandbox");
    let cwd = sandbox.to_string_lossy().to_string();
    let run_provider = |pid: &str, model: &str, prompt: &str| -> serde_json::Value {
        let marker = format!("ENTRY-OK-{pid}");
        let (run_id, start_error) = match start_run(eng.clone(), StartArgs {
            run_id: None, thread_root: None, message_id: None,
            provider: pid.into(), model: model.into(),
            prompt: prompt.into(),
            cwd: cwd.clone(), context_chars: 0, permission_mode: "supervised".into(),
            run_mode: "act".into(), plan_id: None,
        }) {
            Ok(id) => (id, None),
            Err(e) => (String::new(), Some(e)),
        };
        let rec = wait_terminal(&eng, &run_id, 240);
        let gated = match rec.as_ref() {
            Some(r) if r.status == "done" => wait_gate(&eng, &run_id, 90),
            _ => rec.clone(),
        };
        let evs = eng.store.events_after(&run_id, 0);
        serde_json::json!({
            "model": model,
            "model_stored": rec.as_ref().map(|r| r.model.clone()),
            "start_error_code": start_error.as_ref().map(|e| e.code.clone()),
            "start_error_message": start_error.as_ref().map(|e| e.message.clone()),
            "run_id": run_id,
            "status": rec.as_ref().map(|r| r.status.clone()),
            "marker_in_output": rec.as_ref().map(|r| r.output.contains(&marker)).unwrap_or(false),
            "output_excerpt": rec.as_ref().map(|r| r.output.chars().take(300).collect::<String>()),
            "error_code": rec.as_ref().and_then(|r| r.error.as_ref().map(|e| e.code.clone())),
            "error_detail_excerpt": rec.as_ref().and_then(|r| r.error.as_ref().and_then(|e| e.detail.clone())).map(|d| d.chars().take(300).collect::<String>()),
            "exit_code": rec.as_ref().and_then(|r| r.exit_code),
            "gate_status": gated.as_ref().map(|r| r.gate_status.clone()),
            "cost_kind": rec.as_ref().map(|r| r.cost_kind.clone()),
            "cost_usd": rec.as_ref().and_then(|r| r.cost_usd),
            "usage_json": rec.as_ref().map(|r| r.usage_json.clone()),
            "output_events": evs.iter().filter(|e| e.kind == "output").count(),
        })
    };
    let claude = run_provider("claude-code", "sonnet", "Reply with exactly: ENTRY-OK-claude-code");
    let opencode = run_provider("opencode", "openrouter/nvidia/nemotron-3.5-lightning:free", "Reply with exactly: ENTRY-OK-opencode");
    let gemini = run_provider("gemini", "", "Reply with exactly: ENTRY-OK-gemini");
    // Cancel with partial output: wait until real output streamed,
    // then cancel and verify partial output survives.
    // Deterministic cancel proof: fixture-slowlong streams ticks for
    // ~30s with a grandchild sleep; a real CLI can finish between
    // polls (observed), which proves nothing about cancellation.
    let cancel_run = start_run(eng.clone(), StartArgs {
        run_id: None, thread_root: None, message_id: None,
        provider: "fixture-slowlong".into(), model: String::new(),
        prompt: "stream slowly".into(),
        cwd: cwd.clone(), context_chars: 0, permission_mode: "supervised".into(),
        run_mode: "act".into(), plan_id: None,
    }).unwrap_or_default();
    // Cancel mid-generation: poll until real output has streamed
    // (a fixed sleep raced the provider and cancelled at 0 bytes,
    // which proved nothing about partial-output retention).
    let mut output_before = 0usize;
    for _ in 0..120 {
        output_before = eng.store.get_run(&cancel_run).map(|r| r.output.len()).unwrap_or(0);
        if output_before > 0 { break; }
        if eng.store.get_run(&cancel_run).map(|r| matches!(r.status.as_str(), "done" | "failed" | "cancelled" | "interrupted")).unwrap_or(false) { break; }
        std::thread::sleep(Duration::from_secs(1));
    }
    let _ = eng.cancel(&cancel_run);
    let cancel_rec = wait_terminal(&eng, &cancel_run, 60);
    std::thread::sleep(Duration::from_secs(2));
    let grandchild_pid: Option<i32> = cancel_rec.as_ref().and_then(|r| {
        r.output.lines().find_map(|l| l.strip_prefix("GRANDCHILD:")).and_then(|v| v.trim().parse().ok())
    });
    let orphan_alive = grandchild_pid.map(|pid| std::path::Path::new(&format!("/proc/{pid}")).exists()).unwrap_or(true);
    serde_json::json!({
        "claude_sonnet": claude,
        "opencode_mistral": opencode,
        "gemini": gemini,
        "cancel": {
            "run_id": cancel_run,
            "status": cancel_rec.as_ref().map(|r| r.status.clone()),
            "partial_kept": cancel_rec.as_ref().map(|r| r.output.contains("tick-")).unwrap_or(false),
            "grandchild_pid": grandchild_pid,
            "output_len": cancel_rec.as_ref().map(|r| r.output.len()),
            "output_before_cancel": output_before,
            "orphan_alive": orphan_alive,
        },
    })
}

/// Approval-restart proof, phase A: a supervised write run pauses
/// at pre-run approval. The harness then kills this process.
#[cfg(any(debug_assertions, feature = "autotest"))]
pub fn autotest_r2_restart_a() -> serde_json::Value {
    let eng = engine();
    resume_waiters(eng.clone());
    let dir = r2_sandbox("restart");
    let run_id = start_run(eng.clone(), StartArgs {
        run_id: None, thread_root: Some("r2-restart".into()), message_id: None,
        provider: "fixture-write".into(), model: String::new(),
        prompt: "write the counter file".into(),
        cwd: dir.to_string_lossy().to_string(), context_chars: 0,
        permission_mode: "supervised".into(), run_mode: "act".into(), plan_id: None,
    }).unwrap_or_default();
    let awaiting = wait_status(&eng, &run_id, &["awaiting_approval"], 30);
    let approval = wait_pending_approval(&eng, &run_id, 30);
    serde_json::json!({
        "run_id": run_id,
        "status": awaiting.map(|r| r.status).unwrap_or_default(),
        "approval_id": approval.map(|a| a.id).unwrap_or_default(),
        "counter_lines": counter_lines(&dir),
    })
}

/// Approval-restart proof, phase B (fresh process after a real
/// kill): the phase-A approval must still be pending and
/// actionable; Allow once executes the write exactly once.
#[cfg(any(debug_assertions, feature = "autotest"))]
pub fn autotest_r2_restart_b() -> serde_json::Value {
    let eng = engine();
    resume_waiters(eng.clone());
    let dir = std::path::PathBuf::from("/tmp/codeveen-r2-sandbox/restart");
    let pending = eng.list_approvals(None, true).into_iter()
        .find(|a| a.thread_root.as_deref() == Some("r2-restart") && a.kind == "command");
    let Some(approval) = pending else {
        return serde_json::json!({"error": "no pending approval after restart"});
    };
    let run_id = approval.run_id.clone().unwrap_or_default();
    let status_after_restart = eng.store.get_run(&run_id).map(|r| r.status).unwrap_or_default();
    let decided = decide_approval(&eng, &approval.id, "allow_once", "");
    let rec = wait_terminal(&eng, &run_id, 60);
    let counter = counter_lines(&dir);
    let final_status = rec.map(|r| r.status).unwrap_or_default();
    serde_json::json!({
        "approval_id": approval.id,
        "run_id": run_id,
        "run_status_after_restart": status_after_restart,
        "decide_ok": decided.is_ok(),
        "final_status": final_status,
        "counter_lines": counter,
        "exactly_once": counter == 1 && final_status == "done",
    })
}
