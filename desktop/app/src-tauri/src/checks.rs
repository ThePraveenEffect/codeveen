// Checks service — the "Run checks" button runs the real gates:
// TypeScript strict compile for the UI and cargo check for the core.
// Output tails are returned so failures are visible in the app.
use crate::models::{CheckResult, CheckStep};
use std::path::Path;
use crate::paths;
use crate::providers::run_with_timeout;
use std::path::PathBuf;
use std::time::{Duration, Instant};

fn tail(text: &str, max: usize) -> String {
    let t = text.trim();
    if t.chars().count() <= max {
        return t.to_string();
    }
    let skip = t.chars().count() - max;
    format!("…{}", t.chars().skip(skip).collect::<String>())
}

fn find_bin(names: &[&str]) -> PathBuf {
    let home = paths::home();
    let mut dirs: Vec<PathBuf> = std::env::var("PATH")
        .unwrap_or_default()
        .split(':')
        .map(PathBuf::from)
        .collect();
    dirs.push(home.join(".local/bin"));
    dirs.push(home.join(".cargo/bin"));
    if let Ok(entries) = std::fs::read_dir(home.join(".nvm/versions/node")) {
        for e in entries.flatten() {
            dirs.push(e.path().join("bin"));
        }
    }
    for name in names {
        for d in &dirs {
            let cand = d.join(name);
            if cand.is_file() {
                return cand;
            }
        }
    }
    PathBuf::from(names[0])
}

fn run_step(name: &str, program: PathBuf, args: &[&str], cwd: &PathBuf, timeout_secs: u64) -> CheckStep {
    let started = Instant::now();
    let arg_strings: Vec<String> = args.iter().map(|s| s.to_string()).collect();
    match run_with_timeout(&program, &arg_strings, cwd, Duration::from_secs(timeout_secs)) {
        Ok((ok, stdout, stderr)) => {
            let combined = format!("{stdout}\n{stderr}");
            CheckStep {
                name: name.into(),
                ok,
                output: if ok && combined.trim().is_empty() {
                    "passed with no output".into()
                } else {
                    tail(&combined, 4000)
                },
                duration_ms: started.elapsed().as_millis(),
            }
        }
        Err(e) => CheckStep {
            name: name.into(),
            ok: false,
            output: e,
            duration_ms: started.elapsed().as_millis(),
        },
    }
}

pub fn run_checks_sync() -> CheckResult {
    let app = paths::app_dir();
    let tauri_dir = app.join("src-tauri");
    let steps = vec![
        run_step(
            "Frontend types (tsc --noEmit)",
            find_bin(&["pnpm"]),
            &["exec", "tsc", "--noEmit"],
            &app,
            300,
        ),
        run_step(
            "Rust core (cargo check)",
            find_bin(&["cargo"]),
            &["check", "--quiet"],
            &tauri_dir,
            600,
        ),
    ];
    let ok = steps.iter().all(|s| s.ok);
    let (_, ran_at) = crate::timeutil::now_stamp();
    CheckResult { ok, steps, ran_at }
}


// ---- Proof gate (Stage 2): per-workspace checks, detected by project
// type, reused by the runs engine. A run is not "done" until its
// checks pass. Workspaces may override detection with
// .codeveen-checks.json: {"steps":[{"name":"tests","command":"pnpm test"}]}

pub struct CheckPlan {
    pub name: String,
    pub program: PathBuf,
    pub args: Vec<String>,
    pub timeout_secs: u64,
}

fn shell_plan(name: &str, command: &str) -> CheckPlan {
    CheckPlan {
        name: name.into(),
        program: PathBuf::from("/bin/sh"),
        args: vec!["-c".into(), command.into()],
        timeout_secs: 900,
    }
}

/// Detect the checks that apply to a workspace directory. Empty vec =
/// no checks apply (gate reports "skipped", never a fake pass).
pub fn detect_checks(cwd: &Path) -> Vec<CheckPlan> {
    // Explicit workspace config wins over detection.
    if let Ok(raw) = std::fs::read_to_string(cwd.join(".codeveen-checks.json")) {
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(&raw) {
            if let Some(steps) = v.get("steps").and_then(|x| x.as_array()) {
                let plans: Vec<CheckPlan> = steps
                    .iter()
                    .filter_map(|st| {
                        let name = st.get("name").and_then(|x| x.as_str()).unwrap_or("check");
                        let cmd = st.get("command").and_then(|x| x.as_str())?;
                        Some(shell_plan(name, cmd))
                    })
                    .collect();
                if !plans.is_empty() {
                    return plans;
                }
            }
        }
    }
    let mut plans = Vec::new();
    let has_pkg = cwd.join("package.json").is_file();
    if has_pkg && cwd.join("tsconfig.json").is_file() {
        plans.push(CheckPlan {
            name: "Frontend types (tsc --noEmit)".into(),
            program: find_bin(&["pnpm"]),
            args: vec!["exec".into(), "tsc".into(), "--noEmit".into()],
            timeout_secs: 300,
        });
    }
    if has_pkg && cwd.join("vite.config.ts").is_file() || cwd.join("vite.config.js").is_file() {
        plans.push(CheckPlan {
            name: "Vite build".into(),
            program: find_bin(&["pnpm"]),
            args: vec!["exec".into(), "vite".into(), "build".into()],
            timeout_secs: 600,
        });
    }
    if cwd.join("Cargo.toml").is_file() {
        plans.push(CheckPlan {
            name: "Rust tests (cargo test)".into(),
            program: find_bin(&["cargo"]),
            args: vec!["test".into(), "--quiet".into()],
            timeout_secs: 1200,
        });
    }
    // Nested Tauri app layout: <cwd>/src-tauri/Cargo.toml
    let nested = cwd.join("src-tauri");
    if nested.join("Cargo.toml").is_file() && !cwd.join("Cargo.toml").is_file() {
        plans.push(CheckPlan {
            name: "Rust tests (cargo test)".into(),
            program: find_bin(&["cargo"]),
            args: vec!["test".into(), "--quiet".into()],
            timeout_secs: 1200,
        });
    }
    plans
}

fn run_plan(plan: &CheckPlan, cwd: &Path) -> CheckStep {
    let started = Instant::now();
    // Nested cargo runs inside src-tauri when that is where Cargo.toml is.
    let dir: PathBuf = if plan.name.starts_with("Rust") && cwd.join("src-tauri/Cargo.toml").is_file() && !cwd.join("Cargo.toml").is_file() {
        cwd.join("src-tauri")
    } else {
        cwd.to_path_buf()
    };
    match run_with_timeout(&plan.program, &plan.args, &dir, Duration::from_secs(plan.timeout_secs)) {
        Ok((ok, stdout, stderr)) => {
            let combined = format!("{stdout}\n{stderr}");
            CheckStep {
                name: plan.name.clone(),
                ok,
                output: if ok && combined.trim().is_empty() { "passed with no output".into() } else { tail(&combined, 4000) },
                duration_ms: started.elapsed().as_millis(),
            }
        }
        Err(e) => CheckStep { name: plan.name.clone(), ok: false, output: e, duration_ms: started.elapsed().as_millis() },
    }
}

/// Run the workspace checks for `cwd`. Returns (gate_status, result):
/// passed | failed | skipped (no checks apply — honest, not a pass).
pub fn run_checks_for_cwd(cwd: &Path) -> (String, CheckResult) {
    let plans = detect_checks(cwd);
    let (_, ran_at) = crate::timeutil::now_stamp();
    if plans.is_empty() {
        return (
            "skipped".into(),
            CheckResult {
                ok: true,
                steps: vec![CheckStep {
                    name: "workspace checks".into(),
                    ok: true,
                    output: "no checks detected for this workspace (no tsconfig/Cargo.toml/vite config/.codeveen-checks.json)".into(),
                    duration_ms: 0,
                }],
                ran_at,
            },
        );
    }
    let steps: Vec<CheckStep> = plans.iter().map(|p| run_plan(p, cwd)).collect();
    let ok = steps.iter().all(|s| s.ok);
    (if ok { "passed".into() } else { "failed".into() }, CheckResult { ok, steps, ran_at })
}

/// Bridge proof rule: a bridge/local reply must reference at least one
/// existing proof artifact path (screenshot, proof JSON, build/test log).
/// Returns (found_paths, missing_paths).
pub fn extract_proof_paths(text: &str) -> (Vec<String>, Vec<String>) {
    let mut found = Vec::new();
    let mut missing = Vec::new();
    let home = paths::home().to_string_lossy().to_string();
    for raw in text.split(|c: char| c.is_whitespace() || matches!(c, '"' | '\'' | '`' | '(' | ')' | '[' | ']' | '<' | '>' | ',' | ';')) {
        let tok = raw.trim_end_matches(['.', ':', ')']);
        let looks_like_proof = (tok.starts_with('/') || tok.starts_with("~/"))
            && [".png", ".jpg", ".jpeg", ".json", ".log", ".mp4", ".svg"]
                .iter()
                .any(|ext| tok.to_lowercase().ends_with(ext));
        if !looks_like_proof {
            continue;
        }
        let expanded = if let Some(rest) = tok.strip_prefix("~/") {
            format!("{home}/{rest}")
        } else {
            tok.to_string()
        };
        if std::path::Path::new(&expanded).is_file() {
            if !found.contains(&expanded) {
                found.push(expanded);
            }
        } else if !missing.contains(&expanded) {
            missing.push(expanded);
        }
    }
    (found, missing)
}

#[cfg(test)]
mod gate_tests {
    use super::*;

    fn sandbox(tag: &str, checks_json: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("codeveen-gate-test-{}-{tag}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join(".codeveen-checks.json"), checks_json).unwrap();
        dir
    }

    #[test]
    fn gate_passes_on_passing_fixture() {
        let dir = sandbox("pass", r#"{"steps":[{"name":"ok","command":"true"}]}"#);
        let (status, res) = run_checks_for_cwd(&dir);
        assert_eq!(status, "passed");
        assert!(res.ok);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn gate_fails_on_failing_fixture() {
        let dir = sandbox("fail", r#"{"steps":[{"name":"boom","command":"echo broken; exit 3"}]}"#);
        let (status, res) = run_checks_for_cwd(&dir);
        assert_eq!(status, "failed");
        assert!(!res.ok);
        assert!(res.steps[0].output.contains("broken"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn gate_skips_when_no_checks_apply() {
        let dir = std::env::temp_dir().join(format!("codeveen-gate-test-{}-empty", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let (status, _) = run_checks_for_cwd(&dir);
        assert_eq!(status, "skipped");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn proof_paths_found_and_missing() {
        let dir = std::env::temp_dir().join(format!("codeveen-gate-test-{}-proof", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let proof = dir.join("proof.png");
        std::fs::write(&proof, b"png").unwrap();
        let text = format!("Done. Proof: {} and /tmp/definitely-missing-xyz.png", proof.display());
        let (found, missing) = extract_proof_paths(&text);
        assert_eq!(found.len(), 1);
        assert_eq!(missing.len(), 1);
        let _ = std::fs::remove_dir_all(&dir);
    }
}

#[tauri::command]
pub async fn run_checks() -> CheckResult {
    tauri::async_runtime::spawn_blocking(run_checks_sync).await.unwrap_or_else(|e| CheckResult {
        ok: false,
        steps: vec![CheckStep { name: "checks".into(), ok: false, output: e.to_string(), duration_ms: 0 }],
        ran_at: crate::timeutil::now_stamp().1,
    })
}
