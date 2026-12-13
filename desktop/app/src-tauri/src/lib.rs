// CodeVeen Desktop core — slim shell only. Every capability lives in
// its own module (bridge, providers, files, graph, git, checks, seeds,
// drawings, heyrishi, watcher); this file wires them into Tauri.
// Architecture rules: desktop/ARCHITECTURE.md.
mod autotest;
mod bridge;
mod checks;
mod cloud_daemon;
mod creds;
mod director;
mod drawings;
mod files;
mod git;
mod grants;
mod graph;
mod heyrishi;
mod launch;
mod mcp_server;
mod memory;
mod models;
mod paths;
mod procutil;
mod providers;
mod runs;
mod safety;
mod seeds;
mod skills;
mod terminal;
mod timeutil;
mod usage_limits;
mod watcher;

use std::sync::Mutex;
use watcher::WatcherState;

pub fn run_mcp_server(
    cwd: std::path::PathBuf,
    run_id: Option<String>,
    thread_root: Option<String>,
) {
    mcp_server::run_stdio_server(mcp_server::McpSession {
        cwd,
        run_id,
        thread_root,
    });
}

pub fn run_cloud_daemon(cwd: std::path::PathBuf, interval_secs: u64) {
    cloud_daemon::run_cloud_daemon(cwd, interval_secs);
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(WatcherState {
            watcher: Mutex::new(None),
        })
        .manage(std::sync::Arc::new(terminal::TerminalState::new()))
        .manage(std::sync::Arc::new(providers::AuthState::new()))
        .manage(runs::SharedEngine::new(runs::Engine::new().expect("runs engine store")))
        .invoke_handler(tauri::generate_handler![
            bridge::list_messages,
            bridge::list_messages_paged,
            bridge::send_message,
            runs::runs_start,
            runs::runs_cancel,
            runs::runs_attach,
            runs::runs_list_active,
            runs::runs_history,
            runs::runs_get,
            runs::runs_events,
            runs::runs_retry,
            runs::thread_pin_get,
            runs::thread_pin_set,
            bridge::bridge_status,
            bridge::muse_bridge_health,
            runs::runs_gate,
            director::director_profiles_list,
            director::director_profile_set,
            director::driving_test_run,
            director::driving_results_list,
            director::trust_tier_override,
            director::fallback_chain_set,
            director::fallback_chain_get,
            runs::thread_attention_set,
            runs::thread_attention_list,
            runs::thread_permission_set,
            runs::thread_budget_set,
            runs::approvals_list,
            runs::approval_decide,
            runs::questions_list,
            runs::question_answer,
            runs::plans_list,
            runs::plan_get,
            runs::script_approval_request,
            runs::app_active_runs,
            runs::app_quit,
            providers::list_providers,
            providers::set_provider_enabled,
            providers::providers_list,
            providers::provider_health,
            providers::provider_run,
            providers::provider_run_cancel,
            providers::provider_add_custom,
            providers::provider_add_endpoint,
            providers::provider_endpoint_update,
            providers::provider_endpoint_set_headers,
            providers::provider_disconnect,
            providers::provider_keyring_status,
            providers::provider_remove,
            providers::provider_set_key,
            providers::provider_remove_key,
            grants::provider_record_grant,
            grants::provider_revoke_grant,
            launch::provider_open_antigravity,
            launch::provider_open_terminal,
            providers::provider_auth_status,
            providers::provider_auth_status_all,
            providers::provider_api_check,
            providers::provider_list_models,
            providers::provider_save_custom_model,
            providers::provider_meta,
            providers::provider_auth_start,
            providers::provider_auth_input,
            providers::provider_auth_cancel,
            providers::provider_gemini_set_key,
            providers::provider_logout,
            memory::memory_list,
            memory::memory_upsert,
            memory::memory_delete,
            safety::safety_undo_run,
            safety::safety_list_snapshots,
            safety::safety_verify_receipt,
            safety::safety_create_handoff,
            safety::safety_check_command,
            usage_limits::usage_dashboard,
            usage_limits::usage_get_consent,
            usage_limits::usage_set_consent,
            cloud_daemon::cloud_daemon_status,
            cloud_daemon::cloud_write_digest,
            cloud_daemon::cloud_list_schedules,
            cloud_daemon::cloud_upsert_schedule,
            providers::mcp_list_servers,
            providers::mcp_add_server,
            providers::mcp_remove_server,
            providers::mcp_list_tools,
            providers::mcp_approve_tools,
            providers::mcp_call_tool,
            providers::mcp_get_context_enabled,
            providers::mcp_set_context_enabled,
            skills::list_skills,
            skills::audit_skill,
            skills::set_skill_enabled,
            skills::install_skill,
            skills::remove_skill,
            files::list_project_files,
            files::list_notes,
            files::read_text_file,
            files::read_binary_file,
            files::open_external_path,
            files::write_text_file,
            files::list_file_tree,
            files::create_file,
            files::create_folder,
            files::rename_path,
            files::move_path,
            files::copy_path,
            files::delete_path,
            files::restore_path,
            files::search_files,
            files::search_workspace,
            files::replace_preview,
            files::replace_apply,
            graph::graph_data,
            git::git_branch,
            git::git_status,
            git::git_registry_get,
            git::git_discover_repos,
            git::git_repo_add,
            git::git_repo_remove,
            git::git_repo_set_canonical,
            git::git_repo_set_group,
            git::git_action_log,
            git::git_repo_status,
            git::git_repo_diff,
            git::git_stage,
            git::git_unstage,
            git::git_commit,
            git::git_discard,
            git::git_stash_list,
            git::git_stash_push,
            git::git_stash_pop,
            git::git_stash_drop,
            git::git_log,
            git::git_unique_commits,
            checks::run_checks,
            seeds::list_seeds,
            seeds::save_seed,
            seeds::set_seed_stage,
            seeds::delete_seed,
            seeds::grow_seed,
            drawings::list_drawings,
            drawings::read_drawing,
            drawings::write_drawing,
            drawings::export_drawing_svg,
            drawings::export_drawing_png,
            heyrishi::heyrishi_status,
            watcher::set_watcher,
            autotest::autotest_log,
            terminal::terminal_spawn,
            terminal::terminal_write,
            terminal::terminal_resize,
            terminal::terminal_kill,
            paths::workspace_get,
            paths::workspace_set,
            paths::workspace_set_notes,
            paths::workspace_recents
        ])
        .setup(|app| {
            paths::ensure_dirs();
            // Credential storage: migrate any legacy plaintext keys
            // into the OS keyring (and wipe the file) before the UI
            // can read provider state.
            crate::creds::migrate_plaintext_keys();
            crate::providers::migrate_gemini_env_key();
            // Round 2: resume durable approval/question waiters.
            {
                use tauri::Manager;
                let engine = app.state::<runs::SharedEngine>().inner().clone();
                runs::resume_waiters(engine);
            }
            paths::allow_asset_scope(app.handle());
            watcher::start_watcher(app.handle());
            autotest::setup(app.handle());
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            // No orphans: kill PTYs AND every active run's process group.
            if let tauri::RunEvent::Exit = event {
                use tauri::Manager;
                let state = app_handle.state::<std::sync::Arc<terminal::TerminalState>>();
                state.kill_all();
                let engine = app_handle.state::<runs::SharedEngine>();
                engine.kill_all();
            }
        });
}
