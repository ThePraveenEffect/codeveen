// procutil — the ONE process discipline for the whole app (P0-1/P0-2).
// Every spawn: own process group (setsid via process_group(0)), stdout+stderr
// drained concurrently on reader threads from the moment of spawn (a child
// emitting >64KB can never pipe-block), storage capped but draining never
// stops, timeout/cancel = SIGTERM group -> 3s grace -> SIGKILL group, and
// the child is always wait()ed (no zombies).
use std::io::Read;
use std::os::unix::process::CommandExt;
use std::path::Path;
use std::process::{Child, Command, Stdio};
use std::sync::mpsc;
use std::time::{Duration, Instant};

pub const KILL_GRACE: Duration = Duration::from_secs(3);

pub fn kill_group(pgid: i32, sig: &str) {
    if pgid <= 1 {
        return;
    }
    let _ = Command::new("/bin/kill")
        .args([sig, &format!("-{pgid}")])
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .status();
}

#[cfg(test)]
fn is_proc_alive(pid: i32) -> bool {
    if pid <= 1 {
        return false;
    }
    let Ok(stat) = std::fs::read_to_string(format!("/proc/{pid}/stat")) else {
        return false;
    };
    if let Some(rparen) = stat.rfind(')') {
        let rest = stat[rparen + 1..].trim_start();
        if let Some(state) = rest.chars().next() {
            return !matches!(state, 'Z' | 'X');
        }
    }
    true
}

fn group_has_live_procs(pgid: i32) -> bool {
    if pgid <= 1 {
        return false;
    }
    let Ok(entries) = std::fs::read_dir("/proc") else {
        return false;
    };
    for e in entries.flatten() {
        let name = e.file_name();
        let Some(s) = name.to_str() else { continue };
        if !s.bytes().all(|b| b.is_ascii_digit()) {
            continue;
        }
        let Ok(stat) = std::fs::read_to_string(e.path().join("stat")) else {
            continue;
        };
        let Some(rparen) = stat.rfind(')') else {
            continue;
        };
        let mut fields = stat[rparen + 1..].split_whitespace();
        let Some(state) = fields.next() else { continue };
        let _ppid = fields.next();
        let Some(pgrp) = fields.next() else { continue };
        if matches!(state, "Z" | "X") {
            continue;
        }
        if pgrp.parse::<i32>().ok() == Some(pgid) {
            return true;
        }
    }
    false
}

/// SIGTERM the group, grace, SIGKILL the group, reap.
pub fn terminate_group(child: &mut Child) {
    let pgid = child.id() as i32;
    kill_group(pgid, "-TERM");
    let deadline = Instant::now() + KILL_GRACE;
    let mut child_reaped = false;
    loop {
        if !child_reaped {
            match child.try_wait() {
                Ok(Some(_)) => {
                    child_reaped = true;
                    if !group_has_live_procs(pgid) {
                        return;
                    }
                }
                Ok(None) => {}
                Err(_) => {
                    child_reaped = true;
                }
            }
        } else if !group_has_live_procs(pgid) {
            return;
        }
        if Instant::now() >= deadline {
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    kill_group(pgid, "-KILL");
    if !child_reaped {
        let _ = child.wait();
    }
}

pub struct Spawned {
    pub child: Child,
    pub pgid: i32,
    pub stdout: Option<std::process::ChildStdout>,
    pub stderr: Option<std::process::ChildStderr>,
    pub stdin: Option<std::process::ChildStdin>,
}

pub fn spawn_grouped(
    program: &Path,
    args: &[String],
    cwd: &Path,
    env_path: Option<&str>,
    extra_env: &[(String, String)],
    want_stdin: bool,
) -> Result<Spawned, String> {
    let mut cmd = Command::new(program);
    cmd.args(args)
        .current_dir(cwd)
        .process_group(0)
        .stdin(if want_stdin { Stdio::piped() } else { Stdio::null() })
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if let Some(p) = env_path {
        cmd.env("PATH", p);
    }
    for (k, v) in extra_env {
        if let Some(stripped) = k.strip_prefix('!') {
            cmd.env_remove(stripped);
        } else {
            cmd.env(k, v);
        }
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("could not start {}: {e}", program.display()))?;
    let pgid = child.id() as i32;
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let stdin = child.stdin.take();
    Ok(Spawned { child, pgid, stdout, stderr, stdin })
}

#[allow(dead_code)]
pub struct Capture {
    pub ok: bool,
    pub exit_code: i32,
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub stdout_truncated: bool,
    pub stderr_truncated: bool,
    pub timed_out: bool,
}

fn drain_thread<R: Read + Send + 'static>(pipe: Option<R>, cap: usize) -> mpsc::Receiver<(Vec<u8>, bool)> {
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let mut buf: Vec<u8> = Vec::new();
        let mut truncated = false;
        if let Some(mut p) = pipe {
            let mut chunk = [0u8; 8192];
            loop {
                match p.read(&mut chunk) {
                    Ok(0) => break,
                    Ok(n) => {
                        if buf.len() < cap {
                            let take = (cap - buf.len()).min(n);
                            buf.extend_from_slice(&chunk[..take]);
                            if take < n {
                                truncated = true;
                            }
                        } else {
                            truncated = true; // keep draining, discard
                        }
                    }
                    Err(_) => break,
                }
            }
        }
        let _ = tx.send((buf, truncated));
    });
    rx
}

/// Drain-always capture run. Never deadlocks on pipe buffers.
pub fn run_capture(
    program: &Path,
    args: &[String],
    cwd: &Path,
    timeout: Duration,
    env_path: Option<&str>,
    stdin_data: Option<&[u8]>,
    extra_env: &[(String, String)],
) -> Result<Capture, String> {
    run_capture_capped(program, args, cwd, timeout, env_path, stdin_data, extra_env, 8 * 1024 * 1024)
}

pub fn run_capture_capped(
    program: &Path,
    args: &[String],
    cwd: &Path,
    timeout: Duration,
    env_path: Option<&str>,
    stdin_data: Option<&[u8]>,
    extra_env: &[(String, String)],
    cap: usize,
) -> Result<Capture, String> {
    let mut sp = spawn_grouped(program, args, cwd, env_path, extra_env, stdin_data.is_some())?;
    if let Some(data) = stdin_data {
        if let Some(mut si) = sp.stdin.take() {
            use std::io::Write;
            let _ = si.write_all(data);
        }
    }
    let out_rx = drain_thread(sp.stdout.take(), cap);
    let err_rx = drain_thread(sp.stderr.take(), cap);
    let started = Instant::now();
    let mut timed_out = false;
    let status = loop {
        match sp.child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => {
                if started.elapsed() > timeout {
                    timed_out = true;
                    terminate_group(&mut sp.child);
                    break sp.child.wait().map_err(|e| e.to_string())?;
                }
                std::thread::sleep(Duration::from_millis(30));
            }
            Err(e) => return Err(format!("process error: {e}")),
        }
    };
    // Readers finish when pipes close; a grandchild holding the pipe must not
    // hang us — bounded wait, then group-kill to force EOF.
    let (stdout, stdout_truncated) = recv_bounded(&out_rx, sp.pgid);
    let (stderr, stderr_truncated) = recv_bounded(&err_rx, sp.pgid);
    Ok(Capture {
        ok: status.success() && !timed_out,
        exit_code: status.code().unwrap_or(-1),
        stdout,
        stderr,
        stdout_truncated,
        stderr_truncated,
        timed_out,
    })
}

fn recv_bounded(rx: &mpsc::Receiver<(Vec<u8>, bool)>, pgid: i32) -> (Vec<u8>, bool) {
    match rx.recv_timeout(Duration::from_secs(2)) {
        Ok(v) => v,
        Err(_) => {
            kill_group(pgid, "-KILL");
            rx.recv_timeout(Duration::from_secs(2)).unwrap_or((Vec::new(), true))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn drains_more_than_pipe_buffer() {
        // 1MB stdout must complete (the old helper deadlocked at ~64KB).
        let cap = run_capture(
            Path::new("/bin/sh"),
            &["-c".into(), "head -c 1048576 /dev/zero | tr '\\0' 'x'".into()],
            Path::new("/tmp"),
            Duration::from_secs(20),
            None,
            None,
            &[],
        )
        .unwrap();
        assert!(cap.ok);
        assert_eq!(cap.stdout.len(), 1048576);
    }

    #[test]
    fn timeout_kills_group_including_grandchild() {
        let started = Instant::now();
        let cap = run_capture(
            Path::new("/bin/sh"),
            &["-c".into(), "sleep 60 & echo $!; wait".into()],
            Path::new("/tmp"),
            Duration::from_secs(1),
            None,
            None,
            &[],
        )
        .unwrap();
        assert!(cap.timed_out);
        assert!(started.elapsed() < Duration::from_secs(10));
        let gpid: i32 = String::from_utf8_lossy(&cap.stdout).trim().parse().unwrap_or(0);
        assert!(gpid > 1);
        for _ in 0..10 {
            if !is_proc_alive(gpid) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!is_proc_alive(gpid), "grandchild {gpid} survived group kill");
    }

    #[test]
    fn terminate_kills_sigterm_ignoring_grandchild() {
        let cap = run_capture(
            Path::new("/bin/sh"),
            &[
                "-c".into(),
                "sh -c 'trap \"\" TERM; sleep 60' & echo $!; wait".into(),
            ],
            Path::new("/tmp"),
            Duration::from_secs(1),
            None,
            None,
            &[],
        )
        .unwrap();
        assert!(cap.timed_out);
        let gpid: i32 = String::from_utf8_lossy(&cap.stdout).trim().parse().unwrap_or(0);
        assert!(gpid > 1);
        for _ in 0..10 {
            if !is_proc_alive(gpid) {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(!is_proc_alive(gpid), "SIGTERM-ignoring grandchild {gpid} survived group SIGKILL");
    }
}
