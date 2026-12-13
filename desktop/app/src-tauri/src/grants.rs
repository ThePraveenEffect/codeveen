//! Grant record — the only source of truth for "connected".
//!
//! A provider is "connected" only after the user completes that provider's
//! own sign-in flow from inside CodeVeen (or gives CodeVeen a credential,
//! e.g. an API key for an endpoint) and CodeVeen records the grant — the
//! provider id plus the timestamp — in its own config
//! (`~/.config/codeveen/providers.json`, key `"granted"`).
//!
//! "Enabled" in the same file is a different concept: which providers are
//! switched on. Enabled is NEVER connected. On a fresh install there are no
//! grants, so every provider shows not-connected until the user grants.
//!
//! CodeVeen never reads another app's sign-in files to decide this. The
//! grant is CodeVeen's own record of the user's own action.

use std::collections::HashMap;

/// id -> RFC3339 timestamp of the grant.
pub fn granted_map(cfg: &serde_json::Value) -> HashMap<String, String> {
    cfg.get("granted")
        .and_then(|v| v.as_object())
        .map(|o| {
            o.iter()
                .filter_map(|(k, v)| v.as_str().map(|s| (k.clone(), s.to_string())))
                .collect()
        })
        .unwrap_or_default()
}

pub fn is_granted(cfg: &serde_json::Value, id: &str) -> bool {
    granted_map(cfg).contains_key(id)
}

pub fn record_grant(cfg: &mut serde_json::Value, id: &str, at: &str) {
    let mut m = granted_map(cfg);
    m.insert(id.to_string(), at.to_string());
    cfg["granted"] = serde_json::json!(m);
}

pub fn revoke_grant(cfg: &mut serde_json::Value, id: &str) {
    let mut m = granted_map(cfg);
    m.remove(id);
    cfg["granted"] = serde_json::json!(m);
}

fn now_rfc() -> String {
    crate::timeutil::now_stamp().1
}

/// Record that the user granted this provider inside CodeVeen (called by
/// the connect flow after the provider's own sign-in succeeds).
/// Returns the fresh provider list.
#[tauri::command]
pub fn provider_record_grant(id: String) -> Result<Vec<crate::models::ProviderInfo>, String> {
    if !crate::providers::is_known_provider_id(&id) {
        return Err(format!("unknown provider: {id}"));
    }
    // Verify before granting where the CLI exposes a status command:
    // a grant must record a sign-in that actually happened, never a
    // self-confirm click. Aider/custom CLIs have no status command;
    // their cards stay grant-based and Diagnose says so.
    if ["claude-code", "codex", "opencode", "antigravity", "gemini"].contains(&id.as_str()) {
        let a = crate::providers::provider_auth_status_sync(&id);
        if a.state != "authenticated" && a.state != "reachable" {
            return Err(format!(
                "cannot record grant: {} is not signed in ({})",
                id, a.detail
            ));
        }
    }
    let mut cfg = crate::providers::load_config();
    record_grant(&mut cfg, &id, &now_rfc());
    crate::providers::save_config(&cfg)?;
    Ok(crate::providers::providers_list_sync())
}

/// Drop CodeVeen's grant for a provider (disconnect). Returns the fresh list.
#[tauri::command]
pub fn provider_revoke_grant(id: String) -> Result<Vec<crate::models::ProviderInfo>, String> {
    if !crate::providers::is_known_provider_id(&id) {
        return Err(format!("unknown provider: {id}"));
    }
    let mut cfg = crate::providers::load_config();
    revoke_grant(&mut cfg, &id);
    crate::providers::save_config(&cfg)?;
    Ok(crate::providers::providers_list_sync())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn grant_round_trip() {
        let mut cfg = serde_json::json!({});
        assert!(!is_granted(&cfg, "codex"));
        record_grant(&mut cfg, "codex", "2026-12-09T19:30:00+05:30");
        assert!(is_granted(&cfg, "codex"));
        assert!(!is_granted(&cfg, "antigravity"));
        // Re-granting updates the timestamp, it does not duplicate.
        record_grant(&mut cfg, "codex", "2026-12-09T20:00:00+05:30");
        assert_eq!(granted_map(&cfg).len(), 1);
        assert_eq!(
            granted_map(&cfg).get("codex").map(|s| s.as_str()),
            Some("2026-12-09T20:00:00+05:30")
        );
        revoke_grant(&mut cfg, "codex");
        assert!(!is_granted(&cfg, "codex"));
        // Revoking a grant that is not there is a no-op, not an error.
        revoke_grant(&mut cfg, "codex");
        assert!(granted_map(&cfg).is_empty());
    }

    #[test]
    fn grant_survives_other_keys() {
        let mut cfg = serde_json::json!({"enabled": ["codex"], "custom": []});
        record_grant(&mut cfg, "codex", "2026-12-09T19:30:00+05:30");
        assert_eq!(
            cfg.get("enabled").and_then(|v| v.as_array()).map(|a| a.len()),
            Some(1)
        );
        assert!(is_granted(&cfg, "codex"));
    }
}
