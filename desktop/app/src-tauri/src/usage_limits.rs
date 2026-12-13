//! Cross-provider usage / rate-limit dashboard.
//!
//! Competitive gap vs T3 Code / Orca: show remaining plan quotas while you work.
//! Claude: live read from the same OAuth `/api/oauth/usage` endpoint Claude Code's
//! `/usage` uses (subscription login only). Other providers: honest local ledger
//! + last rate-limit hit from CodeVeen runs (never invents a %).
//!
//! Credentials are read only to call the provider's own usage endpoint — never
//! logged, never returned to the UI.

use crate::models::CommandError;
use crate::paths::home;
use crate::providers::find_binary;
use crate::runs::SharedEngine;
use serde::Serialize;
use serde_json::Value;
use std::fs;
use std::io::Write;
use std::process::{Command, Stdio};
use std::time::{SystemTime, UNIX_EPOCH};

#[derive(Serialize, Clone, Debug)]
pub struct UsageMeter {
    pub id: String,
    pub label: String,
    /// 0–100 when known; null when we only have local activity signals.
    pub used_percent: Option<f64>,
    pub resets_at: Option<String>,
    pub status: String, // ok | warning | exceeded | unknown | unavailable
    pub detail: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct ProviderUsage {
    pub provider: String,
    pub display_name: String,
    pub source: String, // live_oauth | local_ledger | unavailable
    pub plan_label: String,
    pub meters: Vec<UsageMeter>,
    pub local_runs_5h: u64,
    pub local_runs_7d: u64,
    pub local_input_tokens_7d: u64,
    pub local_output_tokens_7d: u64,
    pub last_rate_limit_at: Option<String>,
    pub note: String,
}

#[derive(Serialize, Clone, Debug)]
pub struct UsageDashboard {
    pub fetched_at: String,
    pub providers: Vec<ProviderUsage>,
    pub hottest: Option<UsageMeter>,
    pub summary: String,
}

fn now_rfc3339() -> String {
    let secs = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    // Keep it simple + stable for UI sorting; full TZ formatting isn't needed.
    format!("{secs}")
}

fn iso_now() -> String {
    // Prefer chrono-less RFC3339-ish via `date` when available; else epoch.
    if let Ok(out) = Command::new("date").args(["-u", "+%Y-%m-%dT%H:%M:%SZ"]).output() {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() {
                return s;
            }
        }
    }
    format!("{}Z", now_rfc3339())
}

fn parse_ts_secs(s: &str) -> Option<i64> {
    let t = s.trim();
    if t.is_empty() {
        return None;
    }
    // epoch seconds / ms
    if let Ok(n) = t.parse::<i64>() {
        return Some(if n > 1_000_000_000_000 { n / 1000 } else { n });
    }
    // RFC3339-ish: 2026-12-11T12:00:00Z
    if t.len() >= 19 && t.as_bytes().get(4) == Some(&b'-') {
        let dig = |i: usize, n: usize| t.get(i..i + n)?.parse::<i64>().ok();
        let y = dig(0, 4)?;
        let mo = dig(5, 2)?;
        let d = dig(8, 2)?;
        let h = dig(11, 2)?;
        let mi = dig(14, 2)?;
        let s = dig(17, 2).unwrap_or(0);
        // Approximate UTC days since epoch without chrono.
        let days = days_from_civil(y, mo, d)?;
        return Some(days * 86400 + h * 3600 + mi * 60 + s);
    }
    None
}

fn days_from_civil(y: i64, m: i64, d: i64) -> Option<i64> {
    if !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let y = if m <= 2 { y - 1 } else { y };
    let era = if y >= 0 { y } else { y - 399 } / 400;
    let yoe = y - era * 400;
    let mp = if m > 2 { m - 3 } else { m + 9 };
    let doy = (153 * mp + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    Some(era * 146097 + doe - 719468)
}

fn meter_status(pct: f64) -> &'static str {
    if pct >= 100.0 {
        "exceeded"
    } else if pct >= 90.0 {
        "warning"
    } else {
        "ok"
    }
}

fn window_meter(id: &str, label: &str, win: &Value) -> Option<UsageMeter> {
    let pct = win.get("utilization").and_then(|v| v.as_f64())?;
    let resets = win
        .get("resets_at")
        .and_then(|v| v.as_str())
        .map(|s| s.to_string());
    Some(UsageMeter {
        id: id.into(),
        label: label.into(),
        used_percent: Some(pct),
        resets_at: resets,
        status: meter_status(pct).into(),
        detail: String::new(),
    })
}

struct CurlOut {
    http: u16,
    body: String,
    err: String,
}

fn curl_get(url: &str, headers: &[String], timeout_secs: u64) -> CurlOut {
    let curl = match find_binary("curl") {
        Some(c) => c,
        None => {
            return CurlOut {
                http: 0,
                body: String::new(),
                err: "curl not found".into(),
            }
        }
    };
    let q_url = match crate::providers::curl_quote(url) {
        Ok(u) => u,
        Err(e) => {
            return CurlOut {
                http: 0,
                body: String::new(),
                err: e,
            }
        }
    };
    let mut config = format!(
        "url = {q_url}\nsilent\nshow-error\nmax-time = {timeout_secs}\nwrite-out = \"\\n%{{http_code}}\"\n"
    );
    for h in headers {
        match crate::providers::curl_quote(h) {
            Ok(q) => config.push_str(&format!("header = {q}\n")),
            Err(e) => {
                return CurlOut {
                    http: 0,
                    body: String::new(),
                    err: e,
                }
            }
        }
    }
    let mut child = match Command::new(&curl)
        .args(["-K", "-"])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
    {
        Ok(c) => c,
        Err(e) => {
            return CurlOut {
                http: 0,
                body: String::new(),
                err: format!("could not start curl: {e}"),
            }
        }
    };
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(config.as_bytes());
    }
    match child.wait_with_output() {
        Ok(o) => {
            let stdout = String::from_utf8_lossy(&o.stdout).to_string();
            let stderr = String::from_utf8_lossy(&o.stderr)
                .trim()
                .chars()
                .take(200)
                .collect::<String>();
            let (body, http) = match stdout.rfind('\n') {
                Some(i) => {
                    let code = stdout[i + 1..].trim().parse::<u16>().unwrap_or(0);
                    (stdout[..i].to_string(), code)
                }
                None => (stdout, 0),
            };
            CurlOut {
                http,
                body,
                err: if http == 0 { stderr } else { String::new() },
            }
        }
        Err(e) => CurlOut {
            http: 0,
            body: String::new(),
            err: format!("curl failed: {e}"),
        },
    }
}

fn read_claude_oauth_token() -> Result<(String, String), String> {
    let path = std::env::var("CLAUDE_CREDENTIALS_PATH")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| home().join(".claude/.credentials.json"));
    let raw = fs::read_to_string(&path).map_err(|_| {
        "Claude OAuth credentials not found — sign in with `claude /login` (subscription)".to_string()
    })?;
    let data: Value = serde_json::from_str(&raw).map_err(|_| "Claude credentials file is not valid JSON".to_string())?;
    let oauth = data
        .get("claudeAiOauth")
        .ok_or_else(|| "No Claude subscription OAuth token (API-key logins have no /usage endpoint)".to_string())?;
    let token = oauth
        .get("accessToken")
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .ok_or_else(|| "Claude OAuth access token missing — run any Claude Code command to refresh".to_string())?;
    let plan = oauth
        .get("subscriptionType")
        .and_then(|v| v.as_str())
        .unwrap_or("")
        .to_string();
    Ok((token.to_string(), plan))
}

fn fetch_claude_live() -> ProviderUsage {
    let mut base = ProviderUsage {
        provider: "claude-code".into(),
        display_name: "Claude Code".into(),
        source: "unavailable".into(),
        plan_label: String::new(),
        meters: vec![],
        local_runs_5h: 0,
        local_runs_7d: 0,
        local_input_tokens_7d: 0,
        local_output_tokens_7d: 0,
        last_rate_limit_at: None,
        note: String::new(),
    };
    let (token, plan) = match read_claude_oauth_token() {
        Ok(v) => v,
        Err(e) => {
            base.note = e;
            return base;
        }
    };
    base.plan_label = plan;
    let base_url = std::env::var("CLAUDE_CODE_CUSTOM_OAUTH_URL")
        .unwrap_or_else(|_| "https://api.anthropic.com".into());
    let url = format!("{}/api/oauth/usage", base_url.trim_end_matches('/'));
    let headers = vec![
        format!("Authorization: Bearer {token}"),
        "anthropic-beta: oauth-2025-04-20".into(),
        "Content-Type: application/json".into(),
        "User-Agent: claude-cli (external, cli)".into(),
    ];
    // Drop token from stack ASAP after use in curl config (config is local).
    drop(token);
    let out = curl_get(&url, &headers, 10);
    if out.http == 401 {
        base.note = "Claude OAuth token expired — open Claude Code once to refresh, then retry".into();
        return base;
    }
    if out.http != 200 {
        base.note = if out.err.is_empty() {
            format!("Claude usage endpoint HTTP {}", out.http)
        } else {
            out.err
        };
        return base;
    }
    let data: Value = match serde_json::from_str(&out.body) {
        Ok(v) => v,
        Err(_) => {
            base.note = "Claude usage response was not JSON".into();
            return base;
        }
    };
    let mut meters = Vec::new();
    if let Some(m) = data.get("five_hour").and_then(|w| window_meter("five_hour", "Session (5h)", w)) {
        meters.push(m);
    }
    if let Some(m) = data.get("seven_day").and_then(|w| window_meter("seven_day", "Week (all models)", w)) {
        meters.push(m);
    }
    if let Some(m) = data
        .get("seven_day_opus")
        .and_then(|w| window_meter("seven_day_opus", "Week (Opus)", w))
    {
        meters.push(m);
    }
    if let Some(m) = data
        .get("seven_day_sonnet")
        .and_then(|w| window_meter("seven_day_sonnet", "Week (Sonnet)", w))
    {
        meters.push(m);
    }
    if let Some(arr) = data.get("limits").and_then(|v| v.as_array()) {
        for lim in arr {
            if lim.get("kind").and_then(|v| v.as_str()) != Some("weekly_scoped") {
                continue;
            }
            let model = lim
                .pointer("/scope/model/display_name")
                .and_then(|v| v.as_str())
                .unwrap_or("scoped");
            let pct = lim.get("percent").and_then(|v| v.as_f64());
            let Some(pct) = pct else { continue };
            meters.push(UsageMeter {
                id: format!("weekly_scoped_{model}"),
                label: format!("Week ({model})"),
                used_percent: Some(pct),
                resets_at: lim.get("resets_at").and_then(|v| v.as_str()).map(|s| s.to_string()),
                status: meter_status(pct).into(),
                detail: String::new(),
            });
        }
    }
    if meters.is_empty() {
        base.note = "Claude usage response had no recognisable windows (schema may have changed)".into();
        return base;
    }
    base.source = "live_oauth".into();
    base.meters = meters;
    base.note = "Live from Anthropic OAuth /usage (same source as Claude Code)".into();
    base
}

fn parse_usage_tokens(usage_json: &str) -> (u64, u64) {
    if usage_json.is_empty() {
        return (0, 0);
    }
    let Ok(v) = serde_json::from_str::<Value>(usage_json) else {
        return (0, 0);
    };
    let inp = v
        .get("input_tokens")
        .or_else(|| v.get("prompt_tokens"))
        .or_else(|| v.get("input"))
        .and_then(|x| x.as_u64())
        .unwrap_or(0);
    let out = v
        .get("output_tokens")
        .or_else(|| v.get("completion_tokens"))
        .or_else(|| v.get("output"))
        .and_then(|x| x.as_u64())
        .unwrap_or(0);
    (inp, out)
}

fn enrich_from_ledger(engine: &SharedEngine, providers: &mut [ProviderUsage]) {
    let runs = engine.store.list_runs(None, 2000);
    let now = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs() as i64)
        .unwrap_or(0);
    let win_5h = now - 5 * 3600;
    let win_7d = now - 7 * 86400;

    for p in providers.iter_mut() {
        let mut r5 = 0u64;
        let mut r7 = 0u64;
        let mut tin = 0u64;
        let mut tout = 0u64;
        let mut last_rl: Option<String> = None;
        for r in &runs {
            if r.provider != p.provider {
                continue;
            }
            let Some(ts) = parse_ts_secs(&r.created_at) else { continue };
            if ts >= win_7d {
                r7 += 1;
                let (i, o) = parse_usage_tokens(&r.usage_json);
                tin += i;
                tout += o;
            }
            if ts >= win_5h {
                r5 += 1;
            }
            if r.error.as_ref().map(|e| e.code.as_str()) == Some("rate_limited") {
                match &last_rl {
                    None => last_rl = Some(r.created_at.clone()),
                    Some(prev) => {
                        if parse_ts_secs(&r.created_at).unwrap_or(0) > parse_ts_secs(prev).unwrap_or(0) {
                            last_rl = Some(r.created_at.clone());
                        }
                    }
                }
            }
        }
        p.local_runs_5h = r5;
        p.local_runs_7d = r7;
        p.local_input_tokens_7d = tin;
        p.local_output_tokens_7d = tout;
        p.last_rate_limit_at = last_rl;

        if p.source != "live_oauth" {
            // Honest local signal — no fake %.
            if p.last_rate_limit_at.is_some() {
                p.meters.push(UsageMeter {
                    id: "local_rate_limit".into(),
                    label: "Last rate-limit hit".into(),
                    used_percent: None,
                    resets_at: None,
                    status: "warning".into(),
                    detail: p
                        .last_rate_limit_at
                        .clone()
                        .unwrap_or_default(),
                });
                if p.note.is_empty() {
                    p.note = "No live quota API for this provider yet — showing CodeVeen run evidence".into();
                }
                p.source = "local_ledger".into();
            } else if r7 > 0 {
                p.meters.push(UsageMeter {
                    id: "local_7d".into(),
                    label: format!("Local runs (7d): {r7}"),
                    used_percent: None,
                    resets_at: None,
                    status: "ok".into(),
                    detail: format!("{tin} in / {tout} out tokens recorded in CodeVeen"),
                });
                p.source = "local_ledger".into();
                if p.note.is_empty() {
                    p.note = "Local CodeVeen ledger only — subscription bars need a provider usage API".into();
                }
            } else if p.note.is_empty() {
                p.note = "No recent CodeVeen runs and no live quota source".into();
            }
        }
    }
}

fn hottest_meter(providers: &[ProviderUsage]) -> Option<UsageMeter> {
    providers
        .iter()
        .flat_map(|p| p.meters.iter())
        .filter(|m| m.used_percent.is_some())
        .max_by(|a, b| {
            a.used_percent
                .partial_cmp(&b.used_percent)
                .unwrap_or(std::cmp::Ordering::Equal)
        })
        .cloned()
}

fn usage_consent_path() -> std::path::PathBuf {
    // Honor CODEVEEN_CONFIG_DIR / XDG via paths::config_dir — not a hardcoded ~/.config.
    crate::paths::config_dir().join("usage-consent.json")
}

fn claude_usage_opted_in() -> bool {
    fs::read_to_string(usage_consent_path())
        .ok()
        .and_then(|s| serde_json::from_str::<Value>(&s).ok())
        .and_then(|v| v.get("claude_live_oauth").and_then(|x| x.as_bool()))
        .unwrap_or(false)
}

#[tauri::command]
pub fn usage_get_consent() -> Result<Value, CommandError> {
    Ok(serde_json::json!({
        "claude_live_oauth": claude_usage_opted_in(),
    }))
}

#[tauri::command]
pub fn usage_set_consent(claude_live_oauth: bool) -> Result<Value, CommandError> {
    let path = usage_consent_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| CommandError::new("io", e.to_string(), None))?;
    }
    let body = serde_json::json!({
        "claude_live_oauth": claude_live_oauth,
        "updated_at": iso_now(),
    });
    fs::write(&path, serde_json::to_string_pretty(&body).unwrap_or_else(|_| "{}".into()))
        .map_err(|e| CommandError::new("io", e.to_string(), None))?;
    Ok(body)
}

#[tauri::command]
pub async fn usage_dashboard(engine: tauri::State<'_, SharedEngine>) -> Result<UsageDashboard, CommandError> {
    let claude = if claude_usage_opted_in() {
        fetch_claude_live()
    } else {
        ProviderUsage {
            provider: "claude-code".into(),
            display_name: "Claude Code".into(),
            source: "unavailable".into(),
            plan_label: String::new(),
            meters: vec![],
            local_runs_5h: 0,
            local_runs_7d: 0,
            local_input_tokens_7d: 0,
            local_output_tokens_7d: 0,
            last_rate_limit_at: None,
            note: "Live Claude OAuth meters are opt-in (trust). Enable in Usage → Allow live Claude meters.".into(),
        }
    };
    let mut providers = vec![
        claude,
        ProviderUsage {
            provider: "codex".into(),
            display_name: "Codex".into(),
            source: "unavailable".into(),
            plan_label: String::new(),
            meters: vec![],
            local_runs_5h: 0,
            local_runs_7d: 0,
            local_input_tokens_7d: 0,
            local_output_tokens_7d: 0,
            last_rate_limit_at: None,
            note: "Codex subscription quota API not wired yet — local ledger only".into(),
        },
        ProviderUsage {
            provider: "opencode".into(),
            display_name: "OpenCode".into(),
            source: "unavailable".into(),
            plan_label: String::new(),
            meters: vec![],
            local_runs_5h: 0,
            local_runs_7d: 0,
            local_input_tokens_7d: 0,
            local_output_tokens_7d: 0,
            last_rate_limit_at: None,
            note: "OpenCode Go / local models — local ledger only".into(),
        },
        ProviderUsage {
            provider: "antigravity".into(),
            display_name: "Antigravity".into(),
            source: "unavailable".into(),
            plan_label: String::new(),
            meters: vec![],
            local_runs_5h: 0,
            local_runs_7d: 0,
            local_input_tokens_7d: 0,
            local_output_tokens_7d: 0,
            last_rate_limit_at: None,
            note: "Antigravity quota surface not public — local ledger only".into(),
        },
    ];
    enrich_from_ledger(&engine, &mut providers);
    let hottest = hottest_meter(&providers);
    let summary = if let Some(h) = &hottest {
        format!(
            "Hottest: {} at {:.0}%{}",
            h.label,
            h.used_percent.unwrap_or(0.0),
            h.resets_at
                .as_ref()
                .map(|r| format!(" · resets {r}"))
                .unwrap_or_default()
        )
    } else {
        "No live subscription bars yet — showing local CodeVeen activity".into()
    };
    Ok(UsageDashboard {
        fetched_at: iso_now(),
        providers,
        hottest,
        summary,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn meter_status_bands() {
        assert_eq!(meter_status(10.0), "ok");
        assert_eq!(meter_status(90.0), "warning");
        assert_eq!(meter_status(100.0), "exceeded");
    }

    #[test]
    fn parse_rfc3339_ish() {
        let s = parse_ts_secs("2026-12-11T12:00:00Z").unwrap();
        assert!(s > 1_700_000_000);
    }

    #[test]
    fn window_meter_reads_utilization() {
        let v = serde_json::json!({"utilization": 42.5, "resets_at": "2026-12-11T18:00:00Z"});
        let m = window_meter("five_hour", "Session (5h)", &v).unwrap();
        assert_eq!(m.used_percent, Some(42.5));
        assert_eq!(m.status, "ok");
    }
}
