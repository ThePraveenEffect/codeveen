//! Cloud Runner engine — headless daemon on the **user's** machine.
//! BYOK on customer PC / Mac mini / VPS — not hosted VMs.

use crate::paths;
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Arc;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const DEFAULT_INTERVAL_SECS: u64 = 60;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DaemonStatus {
    pub running: bool,
    pub cwd: String,
    pub pid: u32,
    pub started_at: String,
    pub last_tick_at: String,
    pub ticks: u64,
    pub schedules: Vec<ScheduleJob>,
    pub last_digest_path: Option<String>,
    pub note: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ScheduleJob {
    pub id: String,
    pub cron_hint: String,
    pub prompt: String,
    pub provider: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct DaemonStateFile {
    schedules: Vec<ScheduleJob>,
    ticks: u64,
    last_tick_at: String,
    last_digest_path: Option<String>,
    /// job_id -> UTC minute bucket when last fired (prevents double-fire same minute)
    #[serde(default)]
    last_fired_minute: HashMap<String, String>,
}

fn daemon_dir(cwd: &Path) -> PathBuf {
    cwd.join(".codeveen").join("cloud")
}

fn state_path(cwd: &Path) -> PathBuf {
    daemon_dir(cwd).join("daemon-state.json")
}

fn digest_dir(cwd: &Path) -> PathBuf {
    daemon_dir(cwd).join("digests")
}

fn load_state(cwd: &Path) -> DaemonStateFile {
    fs::read_to_string(state_path(cwd))
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default()
}

fn save_state(cwd: &Path, st: &DaemonStateFile) -> Result<(), String> {
    fs::create_dir_all(daemon_dir(cwd)).map_err(|e| e.to_string())?;
    fs::write(state_path(cwd), serde_json::to_string_pretty(st).unwrap_or_else(|_| "{}".into()))
        .map_err(|e| e.to_string())
}

fn now_iso() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{secs}")
}

fn utc_time_parts() -> (u32, u32, u32, u32, u32, String) {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Calendar math in UTC (no chrono dep). Good enough for Night Shift cron hints.
    let days = secs / 86_400;
    let time = secs % 86_400;
    let minute = ((time % 3600) / 60) as u32;
    let hour = (time / 3600) as u32;
    let mut y = 1970i64;
    let mut rem = days as i64;
    loop {
        let diy = if (y % 4 == 0 && y % 100 != 0) || y % 400 == 0 {
            366
        } else {
            365
        };
        if rem < diy {
            break;
        }
        rem -= diy;
        y += 1;
    }
    let leap = (y % 4 == 0 && y % 100 != 0) || y % 400 == 0;
    let md = [31, if leap { 29 } else { 28 }, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
    let mut month = 1u32;
    let mut dom = rem as u32 + 1;
    for (i, &d) in md.iter().enumerate() {
        if dom <= d {
            month = (i + 1) as u32;
            break;
        }
        dom -= d;
    }
    // Zeller: 0=Sun … 6=Sat
    let m_z = month as i64;
    let y_z = if month < 3 { y - 1 } else { y };
    let k = y_z % 100;
    let j = y_z / 100;
    let h = (dom as i64 + (13 * (m_z + 1)) / 5 + k + k / 4 + j / 4 + 5 * j) % 7;
    let dow_sun0 = ((h + 1) % 7) as u32; // cron convention: 0=Sun … 6=Sat
    let bucket = format!("{y:04}-{month:02}-{dom:02}T{hour:02}:{minute:02}Z");
    (minute, hour, dom, month, dow_sun0, bucket)
}

fn field_matches(part: &str, value: u32, _min: u32, _max: u32) -> bool {
    let p = part.trim();
    if p == "*" {
        return true;
    }
    if let Ok(n) = p.parse::<u32>() {
        return n == value;
    }
    false
}

fn cron_matches(hint: &str, minute: u32, hour: u32, dom: u32, month: u32, dow: u32) -> bool {
    let parts: Vec<&str> = hint.split_whitespace().collect();
    if parts.len() != 5 {
        return false;
    }
    field_matches(parts[0], minute, 0, 59)
        && field_matches(parts[1], hour, 0, 23)
        && field_matches(parts[2], dom, 1, 31)
        && field_matches(parts[3], month, 1, 12)
        && field_matches(parts[4], dow, 0, 6)
}

/// Overnight Safety engine: write a 3-line morning digest from pending attention + last runs.
pub fn write_morning_digest(cwd: &Path) -> Result<PathBuf, String> {
    fs::create_dir_all(digest_dir(cwd)).map_err(|e| e.to_string())?;
    let stamp = now_iso();
    let path = digest_dir(cwd).join(format!("morning-{stamp}.md"));

    let mut waited = 0u32;
    let mut failed = 0u32;
    let mut ran = 0u32;
    if let Ok(engine) = crate::runs::Engine::new() {
        for r in engine.store.list_runs(None, 80) {
            match r.status.as_str() {
                "awaiting_approval" | "awaiting_input" => waited += 1,
                "failed" | "interrupted" => failed += 1,
                "done" => ran += 1,
                _ => {}
            }
        }
    }

    let body = format!(
        "# CodeVeen morning digest\n\
         - Waiting on you: {waited} approval(s)/question(s)\n\
         - Finished overnight: {ran} · failed/interrupted: {failed}\n\
         - Overnight policy: timed-out approvals stay denied until you reopen (kill switch free on desktop)\n\
         - Generated: {stamp} · cwd: {}\n",
        cwd.display()
    );
    fs::write(&path, body).map_err(|e| e.to_string())?;

    let mut st = load_state(cwd);
    st.last_digest_path = Some(path.to_string_lossy().to_string());
    let _ = save_state(cwd, &st);
    Ok(path)
}

fn fire_schedule_job(cwd: &Path, job: &ScheduleJob) {
    eprintln!("[codeveen cloud] firing schedule {} ({})", job.id, job.cron_hint);
    if job.id.contains("digest") || job.prompt.to_lowercase().contains("digest") {
        let _ = write_morning_digest(cwd);
        return;
    }
    let Ok(engine) = crate::runs::Engine::new() else {
        eprintln!("[codeveen cloud] could not open runs engine for schedule {}", job.id);
        return;
    };
    let eng = std::sync::Arc::new(engine);
    let provider = if job.provider.trim().is_empty() {
        "local".to_string()
    } else {
        job.provider.clone()
    };
    let thread = format!("night-shift:{}", job.id);
    let args = crate::runs::StartArgs {
        run_id: None,
        thread_root: Some(thread),
        message_id: None,
        provider,
        model: String::new(),
        prompt: job.prompt.clone(),
        cwd: cwd.to_string_lossy().to_string(),
        context_chars: 0,
        permission_mode: "supervised".into(),
        run_mode: "act".into(),
        plan_id: None,
    };
    if let Err(e) = crate::runs::start_run(eng, args) {
        eprintln!("[codeveen cloud] schedule {} start failed: {}", job.id, e.message);
    }
}

fn tick(cwd: &Path, st: &mut DaemonStateFile) {
    st.ticks = st.ticks.saturating_add(1);
    st.last_tick_at = now_iso();

    if st.ticks == 1 || st.ticks % 60 == 0 {
        if let Ok(p) = write_morning_digest(cwd) {
            st.last_digest_path = Some(p.to_string_lossy().to_string());
        }
    }

    let (minute, hour, dom, month, dow, bucket) = utc_time_parts();
    for job in st.schedules.clone() {
        if !job.enabled {
            continue;
        }
        if !cron_matches(&job.cron_hint, minute, hour, dom, month, dow) {
            continue;
        }
        if st
            .last_fired_minute
            .get(&job.id)
            .map(|b| b == &bucket)
            .unwrap_or(false)
        {
            continue;
        }
        fire_schedule_job(cwd, &job);
        st.last_fired_minute.insert(job.id.clone(), bucket.clone());
    }

    let _ = save_state(cwd, st);
}

/// Blocking daemon loop. SIGTERM/SIGINT via AtomicBool when possible.
pub fn run_cloud_daemon(cwd: PathBuf, interval_secs: u64) {
    let interval = if interval_secs == 0 {
        DEFAULT_INTERVAL_SECS
    } else {
        interval_secs
    };
    let _ = fs::create_dir_all(daemon_dir(&cwd));
    let stop = Arc::new(AtomicBool::new(false));
    {
        let stop_c = stop.clone();
        let _ = ctrlc_or_stub(move || {
            stop_c.store(true, Ordering::SeqCst);
        });
    }

    eprintln!(
        "[codeveen cloud] daemon up · cwd={} · interval={}s · pid={} · BYOK on this machine (cron UTC)",
        cwd.display(),
        interval,
        std::process::id()
    );
    let mut st = load_state(&cwd);
    if st.schedules.is_empty() {
        st.schedules.push(ScheduleJob {
            id: "example-morning-digest".into(),
            cron_hint: "0 9 * * *".into(),
            prompt: "Write overnight digest and surface Needs-you items.".into(),
            provider: "local".into(),
            enabled: false,
        });
        let _ = save_state(&cwd, &st);
    }

    while !stop.load(Ordering::SeqCst) {
        tick(&cwd, &mut st);
        eprintln!(
            "[codeveen cloud] tick #{} · digest={:?}",
            st.ticks, st.last_digest_path
        );
        std::thread::sleep(Duration::from_secs(interval));
    }
    eprintln!("[codeveen cloud] daemon stopped cleanly");
}

fn ctrlc_or_stub<F: Fn() + Send + 'static>(f: F) -> Result<(), ()> {
    let _ = f;
    let _ = paths::data_dir();
    Ok(())
}

#[tauri::command]
pub fn cloud_daemon_status(cwd: Option<String>) -> Result<DaemonStatus, String> {
    let root = match cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(c) => PathBuf::from(c),
        None => paths::project_root(),
    };
    let st = load_state(&root);
    Ok(DaemonStatus {
        running: false,
        cwd: root.to_string_lossy().to_string(),
        pid: 0,
        started_at: String::new(),
        last_tick_at: st.last_tick_at,
        ticks: st.ticks,
        schedules: st.schedules,
        last_digest_path: st.last_digest_path,
        note: "Run: codeveen-desktop --cloud-daemon --cwd <project>. Enabled schedules with 5-field cron (UTC) start runs each matching minute. BYOK on YOUR machine.".into(),
    })
}

#[tauri::command]
pub fn cloud_write_digest(cwd: Option<String>) -> Result<String, String> {
    let root = match cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(c) => PathBuf::from(c),
        None => paths::project_root(),
    };
    write_morning_digest(&root).map(|p| p.to_string_lossy().to_string())
}

#[tauri::command]
pub fn cloud_list_schedules(cwd: Option<String>) -> Result<Vec<ScheduleJob>, String> {
    let root = match cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(c) => PathBuf::from(c),
        None => paths::project_root(),
    };
    Ok(load_state(&root).schedules)
}

#[tauri::command]
pub fn cloud_upsert_schedule(
    cwd: Option<String>,
    id: String,
    cron_hint: String,
    prompt: String,
    provider: Option<String>,
    enabled: Option<bool>,
) -> Result<ScheduleJob, String> {
    let root = match cwd.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(c) => PathBuf::from(c),
        None => paths::project_root(),
    };
    let id = id.trim().to_string();
    if id.is_empty() {
        return Err("schedule id required".into());
    }
    let job = ScheduleJob {
        id: id.clone(),
        cron_hint: cron_hint.trim().to_string(),
        prompt: prompt.trim().to_string(),
        provider: provider.unwrap_or_else(|| "local".into()),
        enabled: enabled.unwrap_or(true),
    };
    let mut st = load_state(&root);
    if let Some(existing) = st.schedules.iter_mut().find(|j| j.id == id) {
        *existing = job.clone();
    } else {
        st.schedules.push(job.clone());
    }
    save_state(&root, &st)?;
    Ok(job)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn digest_writes_file() {
        let dir = std::env::temp_dir().join(format!("cv-cloud-{}", crate::timeutil::new_id()));
        fs::create_dir_all(&dir).unwrap();
        let p = write_morning_digest(&dir).unwrap();
        assert!(p.is_file());
        let body = fs::read_to_string(&p).unwrap();
        assert!(body.contains("morning digest"));
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn cron_field_star_matches() {
        assert!(cron_matches("0 9 * * *", 0, 9, 15, 3, 2));
        assert!(!cron_matches("0 9 * * *", 1, 9, 15, 3, 2));
    }
}