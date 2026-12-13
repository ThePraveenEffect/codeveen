// Integrated terminal — real PTYs (portable-pty) behind Tauri commands.
//
// One session per terminal tab: the user's own shell ($SHELL, falling
// back to /bin/bash) spawned in a pseudo-terminal with cwd = the
// workspace root (or another directory under $HOME). Output streams to
// the webview as "terminal-output" events (raw bytes — xterm.js wants
// bytes, not lossy UTF-8 strings); input and resizes come back as
// commands. When the shell exits, "terminal-exit" carries the exit
// code. Sessions are killed on tab close and on app exit — no orphan
// shells.
//
// This is a real shell on the user's own machine by design (that is
// what a terminal is). Safety rails that do apply: the shell binary is
// spawned via an argv array (no string interpolation), and the cwd is
// constrained to $HOME so a stray IPC call cannot park a shell in a
// system directory.
use portable_pty::{native_pty_system, ChildKiller, CommandBuilder, MasterPty, PtySize};
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::{AppHandle, Emitter, State};

struct Session {
    writer: Box<dyn Write + Send>,
    master: Box<dyn MasterPty + Send>,
    killer: Box<dyn ChildKiller + Send + Sync>,
}

pub struct TerminalState {
    sessions: Mutex<HashMap<String, Session>>,
}

impl TerminalState {
    pub fn new() -> Self {
        TerminalState {
            sessions: Mutex::new(HashMap::new()),
        }
    }

    /// Kill every live shell (app exit / window destroy).
    pub fn kill_all(&self) {
        let drained: Vec<(String, Session)> = {
            let mut map = self.sessions.lock().unwrap();
            map.drain().collect()
        };
        for (_, mut s) in drained {
            let _ = s.killer.kill();
        }
    }
}

#[derive(Serialize, Clone)]
struct OutputEvent {
    id: String,
    data: Vec<u8>,
}

#[derive(Serialize, Clone)]
struct ExitEvent {
    id: String,
    code: u32,
}

fn shell_path() -> String {
    std::env::var("SHELL")
        .ok()
        .filter(|s| PathBuf::from(s).exists())
        .unwrap_or_else(|| "/bin/bash".to_string())
}

/// cwd resolution, coordinated with the workspace picker: the one
/// canonical source is paths::project_root() (the chosen workspace).
/// An empty/missing request means "the workspace root". The result
/// must canonicalize to an existing directory under one of the
/// canonical roots — home, ~/Work (a symlink onto the HDD, so its
/// canonical form is /run/media/...), or the workspace/notes roots.
/// Comparing canonical-to-canonical is what keeps the symlink/HDD
/// layout from being refused.
fn checked_cwd(requested: Option<String>) -> Result<PathBuf, String> {
    let raw = requested
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(crate::paths::project_root);
    let canon = std::fs::canonicalize(&raw)
        .map_err(|e| format!("terminal cwd {}: {e}", raw.display()))?;
    if !canon.is_dir() {
        return Err(format!("terminal cwd {} is not a directory", raw.display()));
    }
    let home = crate::paths::home();
    let mut roots: Vec<PathBuf> = vec![home.clone(), home.join("Work")];
    roots.extend(crate::paths::allowed_roots());
    let allowed = roots.iter().any(|r| {
        std::fs::canonicalize(r)
            .map(|c| canon.starts_with(&c))
            .unwrap_or(false)
    });
    if !allowed {
        return Err(format!(
            "terminal cwd {} is outside your home/workspace roots",
            raw.display()
        ));
    }
    Ok(canon)
}

fn spawn_session(
    state: &Arc<TerminalState>,
    app: Option<AppHandle>,
    id: String,
    cols: u16,
    rows: u16,
    cwd: PathBuf,
) -> Result<(), String> {
    let pty_system = native_pty_system();
    let pair = pty_system
        .openpty(PtySize {
            rows: rows.max(2),
            cols: cols.max(2),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| format!("could not open PTY: {e}"))?;

    let mut cmd = CommandBuilder::new(shell_path());
    cmd.cwd(&cwd);
    cmd.env("TERM", "xterm-256color");
    cmd.env("COLORTERM", "truecolor");

    let mut child = pair
        .slave
        .spawn_command(cmd)
        .map_err(|e| format!("could not spawn shell: {e}"))?;
    drop(pair.slave);

    let killer = child.clone_killer();
    let writer = pair
        .master
        .take_writer()
        .map_err(|e| format!("could not open PTY writer: {e}"))?;
    let mut reader = pair
        .master
        .try_clone_reader()
        .map_err(|e| format!("could not open PTY reader: {e}"))?;

    {
        let mut map = state.sessions.lock().unwrap();
        if map.contains_key(&id) {
            return Err(format!("terminal {id} already exists"));
        }
        map.insert(
            id.clone(),
            Session {
                writer,
                master: pair.master,
                killer,
            },
        );
    }

    // Output pump: PTY bytes -> webview events.
    {
        let app = app.clone();
        let id = id.clone();
        std::thread::spawn(move || {
            let mut buf = [0u8; 8192];
            loop {
                match reader.read(&mut buf) {
                    Ok(0) | Err(_) => break,
                    Ok(n) => {
                        if let Some(app) = &app {
                            let _ = app.emit(
                                "terminal-output",
                                OutputEvent {
                                    id: id.clone(),
                                    data: buf[..n].to_vec(),
                                },
                            );
                        }
                    }
                }
            }
        });
    }

    // Waiter: reap the child, report the exit code, drop the session.
    {
        let state = Arc::clone(state);
        std::thread::spawn(move || {
            let code = child
                .wait()
                .map(|s| s.exit_code())
                .unwrap_or(1);
            state.sessions.lock().unwrap().remove(&id);
            if let Some(app) = &app {
                let _ = app.emit("terminal-exit", ExitEvent { id, code });
            }
        });
    }

    Ok(())
}

#[tauri::command]
pub fn terminal_spawn(
    app: AppHandle,
    state: State<'_, Arc<TerminalState>>,
    id: String,
    cols: u16,
    rows: u16,
    cwd: Option<String>,
) -> Result<(), String> {
    let cwd = checked_cwd(cwd)?;
    spawn_session(state.inner(), Some(app), id, cols, rows, cwd)
}

#[tauri::command]
pub fn terminal_write(
    state: State<'_, Arc<TerminalState>>,
    id: String,
    data: String,
) -> Result<(), String> {
    let mut map = state.sessions.lock().unwrap();
    let session = map.get_mut(&id).ok_or("terminal session not found")?;
    session
        .writer
        .write_all(data.as_bytes())
        .map_err(|e| e.to_string())?;
    session.writer.flush().map_err(|e| e.to_string())
}

#[tauri::command]
pub fn terminal_resize(
    state: State<'_, Arc<TerminalState>>,
    id: String,
    cols: u16,
    rows: u16,
) -> Result<(), String> {
    let map = state.sessions.lock().unwrap();
    let session = map.get(&id).ok_or("terminal session not found")?;
    session
        .master
        .resize(PtySize {
            rows: rows.max(2),
            cols: cols.max(2),
            pixel_width: 0,
            pixel_height: 0,
        })
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn terminal_kill(
    state: State<'_, Arc<TerminalState>>,
    id: String,
) -> Result<(), String> {
    let session = state.sessions.lock().unwrap().remove(&id);
    if let Some(mut s) = session {
        let _ = s.killer.kill();
    }
    Ok(())
}

/// Autotest self-check: spawn a real shell through the same PTY path
/// the UI uses, run an arithmetic echo, and confirm the computed
/// marker comes back through the PTY. Returns (ok, excerpt).
#[cfg(any(debug_assertions, feature = "autotest"))]
pub fn pty_selftest() -> (bool, String) {
    let pty_system = native_pty_system();
    let pair = match pty_system.openpty(PtySize {
        rows: 24,
        cols: 80,
        pixel_width: 0,
        pixel_height: 0,
    }) {
        Ok(p) => p,
        Err(e) => return (false, format!("openpty failed: {e}")),
    };
    let mut cmd = CommandBuilder::new(shell_path());
    cmd.cwd(crate::paths::project_root());
    cmd.env("TERM", "xterm-256color");
    let mut child = match pair.slave.spawn_command(cmd) {
        Ok(c) => c,
        Err(e) => return (false, format!("spawn failed: {e}")),
    };
    drop(pair.slave);
    let mut writer = match pair.master.take_writer() {
        Ok(w) => w,
        Err(e) => return (false, format!("writer failed: {e}")),
    };
    let mut reader = match pair.master.try_clone_reader() {
        Ok(r) => r,
        Err(e) => return (false, format!("reader failed: {e}")),
    };
    let (tx, rx) = std::sync::mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    if tx.send(buf[..n].to_vec()).is_err() {
                        break;
                    }
                }
            }
        }
    });
    let _ = writer.write_all(b"echo CVPTY_$((20+22)) && pwd\n");
    let _ = writer.flush();
    let mut collected = String::new();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15);
    while std::time::Instant::now() < deadline {
        match rx.recv_timeout(std::time::Duration::from_millis(250)) {
            Ok(chunk) => {
                collected.push_str(&String::from_utf8_lossy(&chunk));
                if collected.contains("CVPTY_42") && collected.contains("Work/codeveen") {
                    break;
                }
            }
            Err(_) => continue,
        }
    }
    let _ = child.kill();
    let _ = child.wait();
    let ok = collected.contains("CVPTY_42") && collected.contains("Work/codeveen");
    let excerpt: String = collected
        .chars()
        .filter(|c| !c.is_control() || *c == '\n')
        .collect::<String>()
        .lines()
        .filter(|l| l.contains("CVPTY") || l.contains("codeveen"))
        .collect::<Vec<_>>()
        .join(" | ");
    (ok, excerpt)
}
