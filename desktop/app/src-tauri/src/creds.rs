// Credential storage — OS keyring only (Secret Service / gnome-keyring
// on Linux, Keychain on macOS, Credential Manager on Windows, via the
// `keyring` crate — the same class of storage Claude Desktop and Codex
// Desktop use). CodeVeen never writes API keys or custom-header values
// to files, localStorage, the runs event store, or SQLite.
//
// Legacy plaintext `provider-keys.json` (0600 file from before this
// module) is migrated into the keyring on first use: every entry is
// stored, read back and compared, then the file is overwritten with
// zeros and deleted. If the keyring is unavailable the file is left
// untouched and the failure is reported — losing a key silently is
// worse than keeping the old file until the keyring works.
use std::collections::HashMap;
use std::fs;
use std::path::PathBuf;
use std::sync::Mutex;

pub const SERVICE: &str = "codeveen";

fn entry(account: &str) -> Result<keyring::Entry, String> {
    keyring::Entry::new(SERVICE, account)
        .map_err(|e| format!("OS keyring unavailable: {e}"))
}

/// (available, human detail). Probes with a real round-trip through
/// two separate Entry objects (write, read back, delete): a store
/// that cannot do that (locked keyring, missing Secret Service, or
/// a mock fallback) is reported unavailable, so CodeVeen never
/// believes a key is saved when it is not.
pub fn keyring_available() -> (bool, String) {
    let probe = "__codeveen_probe__";
    let value = "codeveen-probe";
    let write = entry(probe).and_then(|e| {
        e.set_password(value)
            .map_err(|e| format!("OS keyring probe write failed: {e}"))
    });
    if let Err(e) = write {
        return (false, e);
    }
    let read_back = entry(probe).and_then(|e| {
        e.get_password()
            .map_err(|e| format!("OS keyring probe read failed: {e}"))
    });
    let _ = entry(probe).and_then(|e| e.delete_credential().map_err(|e| e.to_string()));
    match read_back {
        Ok(v) if v == value => (true, "OS keyring (Secret Service)".to_string()),
        Ok(_) => (false, "OS keyring probe read back a different value".to_string()),
        Err(e) => (false, e),
    }
}

pub fn store_secret(account: &str, value: &str) -> Result<(), String> {
    entry(account)?
        .set_password(value)
        .map_err(|e| format!("could not save to the OS keyring: {e}"))
}

/// Ok(Some) = stored, Ok(None) = no entry, Err = backend problem.
pub fn read_secret(account: &str) -> Result<Option<String>, String> {
    match entry(account)?.get_password() {
        Ok(v) => Ok(Some(v)),
        Err(keyring::Error::NoEntry) => Ok(None),
        Err(e) => Err(format!("could not read from the OS keyring: {e}")),
    }
}

pub fn delete_secret(account: &str) -> Result<bool, String> {
    match entry(account)?.delete_credential() {
        Ok(()) => Ok(true),
        Err(keyring::Error::NoEntry) => Ok(false),
        Err(e) => Err(format!("could not delete from the OS keyring: {e}")),
    }
}

// ---- API keys (account = provider/endpoint id) ----

pub fn stored_key(id: &str) -> Option<String> {
    read_secret(id).ok().flatten()
}

pub fn has_stored_key(id: &str) -> bool {
    stored_key(id).is_some()
}

/// "••••ab12" — the only form in which a saved key is ever displayed.
pub fn mask_key(key: &str) -> String {
    let chars: Vec<char> = key.chars().collect();
    if chars.len() <= 4 {
        return "••••".to_string();
    }
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("••••{tail}")
}

pub fn key_hint(id: &str) -> String {
    stored_key(id).map(|k| mask_key(&k)).unwrap_or_default()
}

// ---- custom headers (account = "headers:<id>", JSON value) ----
// Header values can themselves carry credentials, so they live in the
// keyring next to the API key, never in providers.json.

fn headers_account(id: &str) -> String {
    format!("headers:{id}")
}

pub fn store_headers(id: &str, headers: &[(String, String)]) -> Result<(), String> {
    if headers.is_empty() {
        delete_secret(&headers_account(id))?;
        return Ok(());
    }
    let json = serde_json::to_string(headers).map_err(|e| e.to_string())?;
    store_secret(&headers_account(id), &json)
}

pub fn read_headers(id: &str) -> Vec<(String, String)> {
    read_secret(&headers_account(id))
        .ok()
        .flatten()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

pub fn header_names(id: &str) -> Vec<String> {
    read_headers(id).into_iter().map(|(n, _)| n).collect()
}

pub fn delete_headers(id: &str) {
    let _ = delete_secret(&headers_account(id));
}

// ---- legacy plaintext migration ----

pub fn legacy_keys_path() -> PathBuf {
    crate::paths::config_dir().join("provider-keys.json")
}

pub fn plaintext_keys_present() -> bool {
    legacy_keys_path().is_file()
}

#[derive(Clone, Default)]
pub struct MigrationReport {
    pub found: usize,
    pub moved: usize,
    pub wiped: bool,
    pub error: String,
}

static MIGRATION: Mutex<Option<MigrationReport>> = Mutex::new(None);

/// Overwrite a file with zeros (same length), flush, then delete.
/// Best-effort secure wipe for the legacy plaintext key file.
pub fn wipe_file(path: &PathBuf) -> Result<(), String> {
    use std::io::{Seek, SeekFrom, Write};
    let len = fs::metadata(path).map(|m| m.len()).unwrap_or(0);
    if len > 0 {
        let mut f = fs::OpenOptions::new()
            .write(true)
            .open(path)
            .map_err(|e| e.to_string())?;
        let zeros = vec![0u8; len as usize];
        f.write_all(&zeros).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
        f.seek(SeekFrom::Start(0)).map_err(|e| e.to_string())?;
        f.write_all(&zeros).map_err(|e| e.to_string())?;
        f.sync_all().map_err(|e| e.to_string())?;
    }
    fs::remove_file(path).map_err(|e| e.to_string())
}

/// Migrate legacy plaintext keys into the keyring exactly once per
/// process. Never logs or returns key values — counts only.
pub fn migrate_plaintext_keys() -> MigrationReport {
    let mut guard = match MIGRATION.lock() {
        Ok(g) => g,
        Err(p) => p.into_inner(),
    };
    if let Some(r) = guard.as_ref() {
        return r.clone();
    }
    let report = migrate_inner();
    *guard = Some(report.clone());
    report
}

fn migrate_inner() -> MigrationReport {
    let path = legacy_keys_path();
    if !path.is_file() {
        return MigrationReport::default();
    }
    let raw = match fs::read_to_string(&path) {
        Ok(r) => r,
        Err(e) => {
            return MigrationReport {
                error: format!("could not read legacy key file: {e}"),
                ..Default::default()
            }
        }
    };
    let keys: HashMap<String, String> = serde_json::from_str(&raw).unwrap_or_default();
    let found = keys.len();
    if found == 0 {
        // Empty/parse-empty legacy file: nothing to move, still wipe it
        // so no plaintext key file remains on disk.
        return match wipe_file(&path) {
            Ok(()) => MigrationReport { found: 0, moved: 0, wiped: true, error: String::new() },
            Err(e) => MigrationReport { found: 0, moved: 0, wiped: false, error: e },
        };
    }
    let (available, detail) = keyring_available();
    if !available {
        return MigrationReport {
            found,
            moved: 0,
            wiped: false,
            error: format!("keyring unavailable, legacy keys left in place: {detail}"),
        };
    }
    let mut moved = 0usize;
    for (id, value) in &keys {
        if value.trim().is_empty() {
            continue;
        }
        // Never overwrite a keyring entry that already exists (a newer
        // save wins over the legacy file).
        match read_secret(id) {
            Ok(Some(_)) => {
                moved += 1;
                continue;
            }
            Ok(None) => {}
            Err(e) => {
                return MigrationReport { found, moved, wiped: false, error: e };
            }
        }
        if let Err(e) = store_secret(id, value) {
            return MigrationReport { found, moved, wiped: false, error: e };
        }
        // Read-back verification before the plaintext copy is wiped.
        match read_secret(id) {
            Ok(Some(back)) if back == *value => moved += 1,
            _ => {
                return MigrationReport {
                    found,
                    moved,
                    wiped: false,
                    error: "keyring read-back did not match; legacy file kept".into(),
                }
            }
        }
    }
    match wipe_file(&path) {
        Ok(()) => MigrationReport { found, moved, wiped: true, error: String::new() },
        Err(e) => MigrationReport { found, moved, wiped: false, error: e },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mask_shows_only_last_four() {
        assert_eq!(mask_key("sk-canary-1234abcd"), "••••abcd");
        assert_eq!(mask_key("abc"), "••••");
        assert_eq!(mask_key("abcd"), "••••");
        assert_eq!(mask_key("abcde"), "••••bcde");
        assert!(!mask_key("sk-secret-value-9999").contains("secret"));
    }

    #[test]
    fn wipe_removes_file() {
        let dir = std::env::temp_dir().join(format!("codeveen-wipe-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("keys.json");
        fs::write(&path, "{\"a\":\"canary-value\"}").unwrap();
        wipe_file(&path).unwrap();
        assert!(!path.exists());
        let _ = fs::remove_dir_all(&dir);
    }

    /// Real keyring round-trip. Gated: needs a session bus + Secret
    /// Service, which CI/headless shells may not have.
    #[test]
    fn keyring_roundtrip_when_enabled() {
        if std::env::var("CODEVEEN_KEYRING_TEST").ok().as_deref() != Some("1") {
            return;
        }
        let account = "__codeveen_test__";
        store_secret(account, "canary-roundtrip-value").unwrap();
        assert_eq!(read_secret(account).unwrap().as_deref(), Some("canary-roundtrip-value"));
        assert!(delete_secret(account).unwrap());
        assert_eq!(read_secret(account).unwrap(), None);
    }
}
