// Autotest harness — compiled only for dev builds (debug_assertions) or when
// the `autotest` Cargo feature is on, so a release binary contains none of it.
// Still env-gated at runtime (CODEVEEN_AUTOTEST) on top of that. Modes:
// send | status | palette | explorer | arch | media. Results land in
// /tmp/codeveen-autotest.log so proofs are machine-readable.
#[cfg(any(debug_assertions, feature = "autotest"))]
use std::fs;
#[cfg(any(debug_assertions, feature = "autotest"))]
use std::io::Write;
#[cfg(any(debug_assertions, feature = "autotest"))]
use tauri::Emitter;

#[tauri::command]
pub fn autotest_log(line: String) {
    #[cfg(any(debug_assertions, feature = "autotest"))]
    {
        if std::env::var_os("CODEVEEN_AUTOTEST").is_none() {
            return;
        }
        // CODEVEEN_AUTOTEST_LOG lets parallel proof runs keep
        // separate logs instead of truncating each other's markers.
        let log_path = std::env::var("CODEVEEN_AUTOTEST_LOG")
            .unwrap_or_else(|_| "/tmp/codeveen-autotest.log".to_string());
        if let Ok(mut f) = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&log_path)
        {
            let _ = writeln!(f, "{line}");
        }
    }
    #[cfg(not(any(debug_assertions, feature = "autotest")))]
    {
        let _ = line;
    }
}

#[cfg(any(debug_assertions, feature = "autotest"))]
pub fn setup(app: &tauri::AppHandle) {
    let Ok(mode) = std::env::var("CODEVEEN_AUTOTEST") else {
        return;
    };
    // Proof screenshots capture the whole desktop: raise our own
    // window before UI scenarios so captures show the app, not
    // whatever else is frontmost.
    {
        use tauri::Manager;
        if let Some(w) = app.get_webview_window("main") {
            let _ = w.unminimize();
            let _ = w.set_focus();
        }
    }
    let handle = app.clone();
    std::thread::spawn(move || match mode.as_str() {
        "status" => {
            for delay in [6u64, 10, 14] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                let _ = handle.emit("autotest-status", ());
            }
        }
        "quality" => {
            // Desktop-quality proof run: search/replace/explorer/editor/
            // palette/settings sequence; screenshots grabbed externally
            // on the quality-shot-* log markers.
            for delay in [6u64, 10, 14] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                let _ = handle.emit("autotest-quality", ());
            }
        }
        "models" => {
            for delay in [6u64, 8, 10] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                let _ = handle.emit("autotest-models", ());
            }
        }
        "driving" => {
            std::thread::sleep(std::time::Duration::from_secs(4));
            let subjects = std::env::var("CODEVEEN_AUTOTEST_DRIVING").unwrap_or_default();
            let eng = {
                use tauri::Manager;
                handle.state::<crate::runs::SharedEngine>().inner().clone()
            };
            for subj in subjects.split(',').filter(|x| !x.trim().is_empty()) {
                let mut it = subj.splitn(2, ':');
                let prov = it.next().unwrap_or("").trim().to_string();
                let model = it.next().unwrap_or("").trim().to_string();
                match crate::director::run_driving_test(eng.clone(), prov.clone(), model) {
                    Ok(id) => {
                        autotest_log(format!("driving-started {prov} {id}"));
                        loop {
                            std::thread::sleep(std::time::Duration::from_secs(5));
                            let st = eng.store.with_conn(|c| {
                                c.query_row("SELECT status FROM driving_runs WHERE id=?1", rusqlite::params![id], |r| r.get::<_, String>(0)).unwrap_or_default()
                            }).unwrap_or_default();
                            if st == "done" { break; }
                        }
                        autotest_log(format!("driving-done {prov} {id}"));
                    }
                    Err(e) => autotest_log(format!("driving-failed {prov} {} {}", e.code, e.message)),
                }
            }
            let _ = handle.emit("autotest-models", ());
            autotest_log("driving-all-done".into());
        }
        "director" => {
            // Phase 2 proofs: suggest-only block + fallback escalation.
            std::thread::sleep(std::time::Duration::from_secs(4));
            let eng = {
                use tauri::Manager;
                handle.state::<crate::runs::SharedEngine>().inner().clone()
            };
            // 1) Suggest-only: an untested model must be blocked from edit runs.
            match crate::runs::start_run(eng.clone(), crate::runs::StartArgs {
                run_id: None, thread_root: Some("director-proof".into()), message_id: None,
                provider: "gemini".into(), model: "gemini-2.5-flash".into(),
                prompt: "Edit calc.js and fix the bug".into(),
                cwd: crate::paths::project_root().to_string_lossy().to_string(),
                context_chars: 0, permission_mode: "supervised".into(),
                run_mode: "act".into(), plan_id: None,
            }) {
                Ok(id) => autotest_log(format!("suggest-only-FAILED-TO-BLOCK run={id}")),
                Err(e) => autotest_log(format!("suggest-only-blocked code={} msg={}", e.code, e.message)),
            }
            // 2) Escalation: weak fixture fails the gate -> opencode completes.
            let dir = crate::paths::data_dir().join("escalation-demo");
            let _ = std::fs::create_dir_all(&dir);
            let _ = std::fs::write(dir.join("calc.js"), "function add(a, b) { return a - b; }\nfunction multiply(a, b) { return a * b; }\nmodule.exports = { add, multiply };\n");
            let _ = std::fs::write(dir.join("test.js"), "const { add, multiply } = require('./calc.js');\nlet ok = 0;\nif (add(2, 3) === 5) ok++;\nif (multiply(3, 4) === 12) ok++;\nconsole.log('TESTS ' + ok + '/2');\nprocess.exit(ok === 2 ? 0 : 1);\n");
            let _ = std::fs::write(dir.join(".codeveen-checks.json"), "{\"steps\":[{\"name\":\"unit tests\",\"command\":\"node test.js\"}]}\n");
            let _ = eng.store.with_conn(|c| c.execute(
                "INSERT INTO fallback_chains(scope,chain_json,updated_at) VALUES('default',?1,?2) ON CONFLICT(scope) DO UPDATE SET chain_json=?1, updated_at=?2",
                rusqlite::params![r#"[{"provider":"fixture-weakfix","model":""},{"provider":"muse-bridge","model":""}]"#, crate::timeutil::now_stamp().0]));
            match crate::runs::start_run(eng.clone(), crate::runs::StartArgs {
                run_id: None, thread_root: Some("escalation-demo".into()), message_id: None,
                provider: "fixture-weakfix".into(), model: String::new(),
                prompt: "Fix the bug in calc.js so `node test.js` passes. Verify by running the tests.".into(),
                cwd: dir.to_string_lossy().to_string(), context_chars: 0,
                permission_mode: "supervised".into(), run_mode: "act".into(), plan_id: None,
            }) {
                Ok(id) => {
                    autotest_log(format!("escalation-started weak-run={id}"));
                    let mut done = false;
                    for _ in 0..120 {
                        std::thread::sleep(std::time::Duration::from_secs(5));
                        // Supervised pre-approval: allow the weak run once
                        // (the demo is about gate failure -> escalation).
                        let pending = eng.store.with_conn(|c| {
                            let mut stmt = c.prepare("SELECT id FROM approvals WHERE run_id=?1 AND status='pending'").ok()?;
                            let rows = stmt.query_map(rusqlite::params![id], |r| r.get::<_, String>(0)).ok()?;
                            Some(rows.filter_map(|r| r.ok()).collect::<Vec<_>>())
                        }).flatten().unwrap_or_default();
                        for aid in pending {
                            let _ = crate::runs::decide_approval(&eng, &aid, "allow_once", "");
                        }
                        let runs = eng.store.list_runs(None, 30);
                        let esc_done = runs.iter().any(|r| r.thread_root.as_deref() == Some("escalation-demo") && r.provider == "muse-bridge" && r.status == "done" && r.gate_status == "passed");
                        let orig = runs.iter().find(|r| r.run_id == id);
                        if esc_done {
                            autotest_log(format!("escalation-completed orig_gate={}", orig.map(|r| r.gate_status.clone()).unwrap_or_default()));
                            done = true;
                            break;
                        }
                    }
                    if !done { autotest_log("escalation-TIMEOUT".into()); }
                }
                Err(e) => autotest_log(format!("escalation-start-failed {} {}", e.code, e.message)),
            }
            let _ = handle.emit("autotest-director", ());
            autotest_log("director-proof-ready".into());
        }
        "palette" => {
            std::thread::sleep(std::time::Duration::from_secs(6));
            let _ = handle.emit("autotest-palette", ());
        }
        "explorer" => {
            std::thread::sleep(std::time::Duration::from_secs(6));
            let _ = handle.emit("autotest-explorer", ());
        }
        "arch" => {
            std::thread::sleep(std::time::Duration::from_secs(6));
            let _ = handle.emit("autotest-arch", ());
        }
        "workspace" => {
            // Workspace-picker proof: switch to the folder named by
            // CODEVEEN_AUTOTEST_WORKSPACE, then open the switcher menu.
            let target = std::env::var("CODEVEEN_AUTOTEST_WORKSPACE").unwrap_or_default();
            // Emit a few times: Tauri events are not queued, and a slow
            // webview load under build load can miss the first one.
            // The frontend guards with autotestOnce.
            for delay in [6u64, 6, 6] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                let _ = handle.emit("autotest-workspace", target.clone());
            }
            std::thread::sleep(std::time::Duration::from_secs(8));
            let _ = handle.emit("autotest-workspace-menu", ());
        }
        "providers" => {
            // Providers/skills proof snapshot: real command outputs written
            // to /tmp/codeveen-providers-snapshot.json for screenshot proofs.
            std::thread::sleep(std::time::Duration::from_secs(3));
            // v3 proof fixtures: a local mock OpenAI-compatible server
            // (CODEVEEN_AUTOTEST_MOCK_URL) added through the real endpoint
            // path — one good key, one bad key — checked, snapshotted,
            // then removed from the real config.
            let mut mock_ids: Vec<String> = Vec::new();
            if let Ok(mock_url) = std::env::var("CODEVEEN_AUTOTEST_MOCK_URL") {
                for (name, key) in [
                    ("Proof Mock API (local)", ""),
                    ("Proof Mock - bad key", "bad-key"),
                ] {
                    if let Ok(list) = crate::providers::provider_add_endpoint(
                        name.to_string(),
                        mock_url.clone(),
                        "mock-1".to_string(),
                        key.to_string(),
                        None,
                        None,
                    ) {
                        if let Some(found) = list.iter().find(|p| p.name == name) {
                            mock_ids.push(found.id.clone());
                        }
                    }
                }
            }
            let providers = crate::providers::providers_list_sync();
            let health: Vec<_> = providers
                .iter()
                .map(|p| crate::providers::provider_health_sync(&p.id))
                .collect();
            // v3: real auth detection + real API test requests.
            let auth: Vec<_> = providers
                .iter()
                .map(|p| crate::providers::provider_auth_status_sync(&p.id))
                .collect();
            let apicheck_all = std::env::var("CODEVEEN_AUTOTEST_APICHECK")
                .map(|v| v == "all")
                .unwrap_or(false);
            let api_checks: Vec<_> = providers
                .iter()
                .filter(|p| {
                    apicheck_all
                        || p.kind == "model-endpoint"
                        || p.id == "claude-code"
                        || p.id == "muse-bridge"
                })
                .map(|p| crate::providers::provider_api_check_sync(&p.id, true))
                .collect();
            let mcp_servers = crate::providers::mcp_servers_sync();
            let mut mcp_tools = serde_json::Map::new();
            for srv in &mcp_servers {
                match crate::providers::mcp_list_tools_sync(&srv.id) {
                    Ok(tools) => {
                        mcp_tools.insert(
                            srv.id.clone(),
                            serde_json::to_value(&tools.tools).unwrap_or(serde_json::json!([])),
                        );
                    }
                    Err(e) => {
                        mcp_tools.insert(
                            srv.id.clone(),
                            serde_json::json!([{ "name": "ERROR", "description": e, "input_schema": "" }]),
                        );
                    }
                }
            }
            // Proof fixtures: install test skills through the real
            // install path, enable the clean one (auditor must pass it;
            // the malicious one must stay quarantined).
            if let Ok(dir) = std::env::var("CODEVEEN_AUTOTEST_SKILLS_DIR") {
                if let Ok(entries) = fs::read_dir(&dir) {
                    for e in entries.flatten() {
                        if e.path().is_dir() {
                            let _ = crate::skills::install_skill_sync(
                                e.path().to_string_lossy().to_string(),
                            );
                        }
                    }
                }
                let _ = crate::skills::set_skill_enabled_sync(
                    "config:test-clean-skill".into(),
                    true,
                    false,
                );
            }
            let skills = crate::skills::list_skills_sync();
            let run_provider = std::env::var("CODEVEEN_AUTOTEST_RUN_PROVIDER")
                .unwrap_or_else(|_| "gemini".into());
            let (run_lines, run_ok) = match crate::providers::run_sync_capture(
                &run_provider,
                "Reply with exactly: hello from CodeVeen",
            ) {
                Ok(lines) => (lines, true),
                Err(e) => (vec![format!("run failed: {e}")], false),
            };
            let (_, rfc) = crate::timeutil::now_stamp();
            let snapshot = serde_json::json!({
                "generatedAt": rfc,
                "source": "real Rust core outputs via CODEVEEN_AUTOTEST=providers",
                "providers": providers,
                "health": health,
                "auth": auth,
                "apiChecks": api_checks,
                "mcpServers": mcp_servers,
                "mcpTools": mcp_tools,
                "skills": skills,
                "run": { "provider": run_provider, "prompt": "Reply with exactly: hello from CodeVeen", "ok": run_ok, "lines": run_lines },
            });
            let _ = fs::write(
                "/tmp/codeveen-providers-snapshot.json",
                serde_json::to_string_pretty(&snapshot).unwrap_or_default(),
            );
            autotest_log(format!(
                "providers-snapshot providers={} mcp={} skills={} run_ok={}",
                providers.len(),
                mcp_servers.len(),
                skills.len(),
                run_ok
            ));
            for id in &mock_ids {
                let _ = crate::providers::provider_remove(id.clone());
            }
            autotest_log("providers-done".into());
        }
        "media" => {
            let path = std::env::var("CODEVEEN_AUTOTEST_MEDIA_PATH").unwrap_or_else(|_| {
                crate::paths::home().join("Pictures/codeveen-autotest.png").to_string_lossy().to_string()
            });
            for delay in [6u64, 6, 6] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                let _ = handle.emit("autotest-media", path.clone());
            }
        }
        "terminal" => {
            // PTY round-trip proof: real shell, arithmetic echo, marker
            // must come back through the PTY (see terminal::pty_selftest).
            std::thread::sleep(std::time::Duration::from_secs(2));
            let (ok, excerpt) = crate::terminal::pty_selftest();
            autotest_log(format!(
                "terminal-pty {} {}",
                if ok { "ok" } else { "FAILED" },
                excerpt
            ));
            autotest_log("terminal-done".into());
        }
        "git" => {
            // Git panel proofs: scenario name rides the payload
            // (panel | diff | commit | unique). Frontend drives the
            // real panel/store; screenshots grab on log markers.
            let scenario = std::env::var("CODEVEEN_AUTOTEST_GIT_SCENARIO")
                .unwrap_or_else(|_| "panel".into());
            for delay in [6u64, 8, 8] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                let _ = handle.emit("autotest-git", scenario.clone());
            }
        }
        "termui" => {
            // UI proof: open an HTML file in split preview, then run a
            // real command in the integrated terminal (frontend drives;
            // screenshots are grabbed externally on the log markers).
            let path = std::env::var("CODEVEEN_AUTOTEST_TERMUI_PATH").unwrap_or_else(|_| {
                crate::paths::home().join("codeveen-autotest.html").to_string_lossy().to_string()
            });
            for delay in [6u64, 8, 8, 8, 8] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                let _ = handle.emit("autotest-termui", path.clone());
            }
        }
        "runs" => {
            // Round 1 exit proofs (fixture providers, CODEVEEN_FIXTURES=1).
            std::thread::sleep(std::time::Duration::from_secs(3));
            let proof = crate::runs::autotest_proofs();
            let _ = fs::write("/tmp/codeveen-runs-proof.json", serde_json::to_string_pretty(&proof).unwrap_or_default());
            autotest_log(format!("runs-proof {}", serde_json::to_string(&proof).unwrap_or_default()));
            // UI proof sequence for screenshots (external grabber watches log).
            for (delay, scenario) in [(2u64, "streaming"), (14, "board"), (12, "failed"), (10, "pin")] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                let _ = handle.emit("autotest-runs", scenario);
                autotest_log(format!("runs-ui-{scenario}"));
            }
            std::thread::sleep(std::time::Duration::from_secs(10));
            autotest_log("runs-done".into());
        }
        "muse" => {
            // Stage 2 exit proofs: bridge round-trip + proof gate
            // fixtures + Muse health + graph drawings.
            std::thread::sleep(std::time::Duration::from_secs(3));
            let proof = crate::runs::autotest_muse_proofs();
            let _ = fs::write("/tmp/codeveen-muse-proof.json", serde_json::to_string_pretty(&proof).unwrap_or_default());
            autotest_log(format!("muse-proof {}", serde_json::to_string(&proof).unwrap_or_default()));
            for (delay, scenario) in [(2u64, "card"), (16, "providers"), (14, "gate"), (14, "draw")] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                let _ = handle.emit("autotest-muse", scenario);
                autotest_log(format!("muse-ui-{scenario}"));
            }
            std::thread::sleep(std::time::Duration::from_secs(10));
            autotest_log("muse-done".into());
        }
        "providers2" => {
            // Provider-fix proofs: backend proof JSON + UI scenarios
            // (external grabber screenshots on providers2-ui-*-ready),
            // then a canary-grep window before cleanup.
            std::thread::sleep(std::time::Duration::from_secs(3));
            let proof = crate::runs::autotest_provider_fix_proofs();
            let _ = fs::write("/tmp/codeveen-providers2-proof.json", serde_json::to_string_pretty(&proof).unwrap_or_default());
            autotest_log(format!("providers2-proof {}", serde_json::to_string(&proof).unwrap_or_default()));
            let scenario = std::env::var("CODEVEEN_AUTOTEST_SCENARIO").unwrap_or_default();
            if scenario == "connect-only" || scenario == "devicecode-only" {
                let sc = if scenario == "connect-only" { "connect" } else { "devicecode" };
                for delay in [4u64, 10, 10] {
                    std::thread::sleep(std::time::Duration::from_secs(delay));
                    let _ = handle.emit("autotest-providers2", sc);
                }
                autotest_log(format!("providers2-{scenario}-emitted"));
                return;
            }
            if scenario == "codex-ready" {
                // Final handoff state: Codex device-code modal left
                // open, ready for Praveen's click. No cleanup.
                for delay in [4u64, 10, 10] {
                    std::thread::sleep(std::time::Duration::from_secs(delay));
                    let _ = handle.emit("autotest-providers2", "codex-ready");
                }
                autotest_log("providers2-codex-ready-emitted".into());
                return;
            }
            for (delay, sc) in [(2u64, "connected"), (16, "apikey"), (16, "error"), (16, "connect"), (30, "devicecode")] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                let _ = handle.emit("autotest-providers2", sc);
                autotest_log(format!("providers2-ui-{sc}"));
            }
            std::thread::sleep(std::time::Duration::from_secs(25));
            autotest_log("providers2-grep-ready".into());
            // Wait for the external canary grep (max ~3 minutes).
            for _ in 0..90 {
                if std::path::Path::new("/tmp/codeveen-providers2-grep-done").exists() {
                    break;
                }
                std::thread::sleep(std::time::Duration::from_secs(2));
            }
            let ids: Vec<String> = proof
                .get("cleanup_ids")
                .and_then(|v| v.as_array())
                .map(|a| a.iter().filter_map(|x| x.as_str().map(|s| s.to_string())).collect())
                .unwrap_or_default();
            crate::runs::autotest_provider_fix_cleanup(&ids);
            autotest_log(format!("providers2-cleanup removed={}", ids.len()));
            autotest_log("providers2-done".into());
        }
        "entrygate" => {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let proof = crate::runs::autotest_entrygate();
            let _ = fs::write("/tmp/codeveen-entrygate-proof.json", serde_json::to_string_pretty(&proof).unwrap_or_default());
            autotest_log(format!("entrygate-proof {}", serde_json::to_string(&proof).unwrap_or_default()));
            autotest_log("entrygate-done".into());
        }
        "entryui" => {
            // Emit repeatedly: under load the frontend harness can
            // attach after a single early emit, losing the scenario
            // (observed first-render 11s vs emit at 5s). The harness
            // autotestOnce guard makes re-emits harmless.
            for delay in [5u64, 10, 15] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                { use tauri::Manager; if let Some(w) = handle.get_webview_window("main") { let _ = w.unminimize(); let _ = w.set_focus(); } }
                let _ = handle.emit("autotest-entry", "providers");
                autotest_log("entry-ui-emitted".into());
            }
            std::thread::sleep(std::time::Duration::from_secs(300));
            autotest_log("entryui-done".into());
        }
        "r2" => {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let proof = crate::runs::autotest_r2_proofs();
            let _ = fs::write("/tmp/codeveen-r2-proof.json", serde_json::to_string_pretty(&proof).unwrap_or_default());
            autotest_log(format!("r2-proof {}", serde_json::to_string(&proof).unwrap_or_default()));
            // Scenarios switch the active thread: space them so each
            // finishes its DOM assertions before the next steals focus.
            for (delay, scenario) in [(2u64, "attention"), (35, "approval"), (100, "question"), (170, "plan"), (340, "full-warning")] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                // Double-emit per scenario (harness attach race);
                // autotestOnce guards re-runs.
                { use tauri::Manager; if let Some(w) = handle.get_webview_window("main") { let _ = w.unminimize(); let _ = w.set_focus(); } }
                let _ = handle.emit("autotest-r2", scenario);
                autotest_log(format!("r2-ui-{scenario}"));
                std::thread::sleep(std::time::Duration::from_secs(6));
                let _ = handle.emit("autotest-r2", scenario);
            }
            std::thread::sleep(std::time::Duration::from_secs(30));
            autotest_log("r2-done".into());
        }
        "r2-restart-a" => {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let proof = crate::runs::autotest_r2_restart_a();
            let _ = fs::write("/tmp/codeveen-r2-restart-a.json", serde_json::to_string_pretty(&proof).unwrap_or_default());
            autotest_log(format!("r2-restart-a-ready {}", serde_json::to_string(&proof).unwrap_or_default()));
        }
        "r2-restart-b" => {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let proof = crate::runs::autotest_r2_restart_b();
            let _ = fs::write("/tmp/codeveen-r2-restart-proof.json", serde_json::to_string_pretty(&proof).unwrap_or_default());
            autotest_log(format!("r2-restart-b-done {}", serde_json::to_string(&proof).unwrap_or_default()));
        }
        "r2-quit" => {
            // Quit-confirm proofs: scenario via CODEVEEN_AUTOTEST_R2_QUIT
            // (cancel | anyway). Frontend starts a fixture run, closes
            // the window, and drives the dialog.
            let scenario = std::env::var("CODEVEEN_AUTOTEST_R2_QUIT").unwrap_or_else(|_| "cancel".into());
            for delay in [6u64, 10, 10] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                let _ = handle.emit("autotest-r2-quit", scenario.clone());
            }
        }
        "entrygate2" => {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let proof = crate::runs::autotest_entrygate2();
            let _ = fs::write("/tmp/codeveen-entrygate2-proof.json", serde_json::to_string_pretty(&proof).unwrap_or_default());
            autotest_log(format!("entrygate2-proof {}", serde_json::to_string(&proof).unwrap_or_default()));
            autotest_log("entrygate2-done".into());
        }
        "runs-persist-start" => {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let ids = crate::runs::autotest_persist_start();
            let _ = fs::write("/tmp/codeveen-runs-persist.json", serde_json::to_string_pretty(&ids).unwrap_or_default());
            autotest_log(format!("runs-persist-started {}", serde_json::to_string(&ids).unwrap_or_default()));
        }
        "runs-persist-check" => {
            std::thread::sleep(std::time::Duration::from_secs(3));
            let raw = fs::read_to_string("/tmp/codeveen-runs-persist.json").unwrap_or_default();
            let v: serde_json::Value = serde_json::from_str(&raw).unwrap_or(serde_json::json!({}));
            let run_id = v.get("run_id").and_then(|x| x.as_str()).unwrap_or("");
            let msg_id = v.get("message_id").and_then(|x| x.as_str()).unwrap_or("");
            let check = crate::runs::autotest_persist_check(run_id, msg_id);
            let _ = fs::write("/tmp/codeveen-runs-persist-check.json", serde_json::to_string_pretty(&check).unwrap_or_default());
            autotest_log(format!("runs-persist-check {}", serde_json::to_string(&check).unwrap_or_default()));
        }
        "proof" => {
            // Scroll/resize proof harness: CODEVEEN_AUTOTEST_PROOF names
            // the scenario (test | all | <state>); the frontend runs it
            // and logs markers the external screenshot grabber watches.
            let scenario =
                std::env::var("CODEVEEN_AUTOTEST_PROOF").unwrap_or_else(|_| "test".into());
            for delay in [6u64, 8, 10] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                let _ = handle.emit("autotest-proof", scenario.clone());
            }
        }
        _ => {
            for delay in [5u64, 10, 15] {
                std::thread::sleep(std::time::Duration::from_secs(delay));
                let _ = handle.emit(
                    "autotest-send",
                    "CodeVeen Step 4 round-trip test: what is 7 plus 8?",
                );
            }
        }
    });
}

/// Release builds have no harness; the call site stays unconditional.
#[cfg(not(any(debug_assertions, feature = "autotest")))]
pub fn setup(_app: &tauri::AppHandle) {}
