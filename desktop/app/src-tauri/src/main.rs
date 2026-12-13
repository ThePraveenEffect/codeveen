// Prevents additional console window on Windows in release, DO NOT REMOVE!!
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    // Headless built-in MCP stdio server mode (`codeveen --mcp-server --cwd <dir>`),
    // spawned by Claude Code, Codex, OpenCode, Antigravity, etc. so every provider
    // can call CodeVeen's Search, Files, Graph, Whiteboard, Memory & Verify tools natively.
    let args: Vec<String> = std::env::args().collect();
    let cwd = args
        .windows(2)
        .find(|w| w[0] == "--cwd")
        .map(|w| std::path::PathBuf::from(&w[1]))
        .unwrap_or_else(|| std::env::current_dir().unwrap_or_else(|_| std::path::PathBuf::from(".")));
    let run_id = args
        .windows(2)
        .find(|w| w[0] == "--run-id")
        .map(|w| w[1].clone());
    let thread_root = args
        .windows(2)
        .find(|w| w[0] == "--thread-root")
        .map(|w| w[1].clone());
    if args.iter().any(|a| a == "--mcp-server") {
        // Headless built-in MCP stdio server — free tools + Cloud engines when licensed.
        app_lib::run_mcp_server(cwd, run_id, thread_root);
        return;
    }
    if args.iter().any(|a| a == "--cloud-daemon") {
        // Cloud Runner engine on THIS machine (BYOK). Not a hosted VM.
        let interval = args
            .windows(2)
            .find(|w| w[0] == "--interval-secs")
            .and_then(|w| w[1].parse().ok())
            .unwrap_or(60);
        app_lib::run_cloud_daemon(cwd, interval);
        return;
    }
    app_lib::run()
}
