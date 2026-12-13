//! Launch a provider's own app so the user signs in there.
//! CodeVeen never drives the sign-in itself and never reads another
//! app's sign-in files. A grant is recorded only after the user
//! confirms the sign-in (modal) or the provider's own status command
//! confirms it (streamed flows).

use std::path::PathBuf;
use std::process::Command;

fn launch_detached(program: &PathBuf, args: &[String]) -> Result<(), String> {
    Command::new(program)
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .map(|_| ())
        .map_err(|e| format!("could not launch {}: {e}", program.display()))
}

/// Open the real Antigravity IDE (the GUI app), never bare `agy`
/// (which only prints usage and exits). Returns the launcher path used.
#[tauri::command]
pub fn provider_open_antigravity() -> Result<String, String> {
    let launcher = PathBuf::from("/usr/bin/antigravity-ide");
    if !launcher.exists() {
        return Err("Antigravity IDE not found at /usr/bin/antigravity-ide".into());
    }
    launch_detached(&launcher, &[])?;
    Ok(launcher.to_string_lossy().to_string())
}

/// Open an OS terminal running a provider's own sign-in command.
/// No polling: the caller shows the confirm step instead — these CLIs
/// expose no status command, so no probe can confirm the sign-in.
#[tauri::command]
pub fn provider_open_terminal(id: String) -> Result<String, String> {
    let (program, args): (PathBuf, Vec<String>) = match id.as_str() {
        "gemini" => {
            let def = &crate::providers::DEFS[4];
            let bin = crate::providers::find_provider_binary(def)
                .ok_or("Gemini CLI is not installed")?;
            (bin, vec![])
        }
        _ => return Err(format!("no terminal sign-in flow for {id}")),
    };
    let (term, mut pre) = crate::providers::find_terminal()
        .ok_or("no terminal emulator found on this PC")?;
    pre.push(program.to_string_lossy().to_string());
    pre.extend(args);
    launch_detached(&term, &pre)?;
    Ok(format!("{} {}", term.display(), program.display()))
}
