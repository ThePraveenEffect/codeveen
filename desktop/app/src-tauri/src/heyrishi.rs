// HeyRishi status — real service state, not a hardcoded green dot.
use crate::models::HeyRishiStatus;
use crate::paths;
use crate::providers::run_with_timeout;
use std::path::PathBuf;
use std::time::Duration;

#[tauri::command]
pub async fn heyrishi_status() -> HeyRishiStatus {
    tauri::async_runtime::spawn_blocking(heyrishi_status_sync)
        .await
        .unwrap_or(HeyRishiStatus {
            active: false,
            detail: "status check failed".into(),
        })
}

fn heyrishi_status_sync() -> HeyRishiStatus {
    let systemctl = PathBuf::from("/usr/bin/systemctl");
    let systemctl = if systemctl.is_file() {
        systemctl
    } else {
        PathBuf::from("systemctl")
    };
    let active = run_with_timeout(
        &systemctl,
        &[
            "--user".into(),
            "is-active".into(),
            "heyrishi.service".into(),
        ],
        &paths::home(),
        Duration::from_secs(4),
    )
    .map(|(_, stdout, _)| stdout.trim() == "active")
    .unwrap_or(false);

    let log = std::env::var("HEYRISHI_LOG")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| {
            let primary = paths::home().join("Work/heyrishi/heyrishi.log");
            if primary.is_file() {
                primary
            } else {
                paths::home().join("external/Work/heyrishi/heyrishi.log")
            }
        });
    let detail = match std::fs::metadata(&log).and_then(|m| m.modified()) {
        Ok(modified) => {
            let age = modified.elapsed().map(|d| d.as_secs()).unwrap_or(0);
            if active {
                format!("listening · last activity {age}s ago")
            } else {
                format!("service stopped · last activity {age}s ago")
            }
        }
        Err(_) => {
            if active {
                "listening".into()
            } else {
                "service stopped".into()
            }
        }
    };
    HeyRishiStatus { active, detail }
}
