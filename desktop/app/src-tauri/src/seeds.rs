// Seeds service — idea capture that actually persists and can grow
// into a real thread. Stored as plain JSON in ~/.local/share/codeveen.
use crate::bridge;
use crate::models::Seed;
use crate::paths;
use crate::timeutil;
use std::fs;
use std::path::PathBuf;

fn seeds_path() -> PathBuf {
    paths::data_dir().join("seeds.json")
}

fn load() -> Vec<Seed> {
    fs::read_to_string(seeds_path())
        .ok()
        .and_then(|raw| serde_json::from_str(&raw).ok())
        .unwrap_or_default()
}

fn save(seeds: &[Seed]) -> Result<(), String> {
    fs::create_dir_all(paths::data_dir()).map_err(|e| e.to_string())?;
    let tmp = paths::data_dir().join("seeds.json.tmp");
    fs::write(&tmp, serde_json::to_string_pretty(seeds).unwrap()).map_err(|e| e.to_string())?;
    fs::rename(&tmp, seeds_path()).map_err(|e| e.to_string())
}

fn list_seeds_sync() -> Vec<Seed> {
    let mut seeds = load();
    seeds.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    seeds
}

#[tauri::command]
pub async fn list_seeds() -> Vec<Seed> {
    tauri::async_runtime::spawn_blocking(list_seeds_sync)
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn save_seed(title: String, body: String) -> Result<Seed, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let title = title.trim().to_string();
        if title.is_empty() {
            return Err("a seed needs a title".into());
        }
        let (_, rfc) = timeutil::now_stamp();
        let seed = Seed {
            id: timeutil::new_id(),
            title,
            body: body.trim().to_string(),
            stage: "seed".into(),
            created_at: rfc,
            thread_id: None,
        };
        let mut seeds = load();
        seeds.push(seed.clone());
        save(&seeds)?;
        Ok(seed)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn set_seed_stage(id: String, stage: String) -> Result<Vec<Seed>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        if !matches!(stage.as_str(), "seed" | "growing" | "grown") {
            return Err(format!("unknown stage: {stage}"));
        }
        let mut seeds = load();
        let seed = seeds
            .iter_mut()
            .find(|s| s.id == id)
            .ok_or_else(|| "seed not found".to_string())?;
        seed.stage = stage;
        save(&seeds)?;
        Ok(list_seeds_sync())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn delete_seed(id: String) -> Result<Vec<Seed>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut seeds = load();
        seeds.retain(|s| s.id != id);
        save(&seeds)?;
        Ok(list_seeds_sync())
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Grow a seed into a real bridge thread and mark it growing.
#[tauri::command]
pub async fn grow_seed(id: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut seeds = load();
        let seed = seeds
            .iter_mut()
            .find(|s| s.id == id)
            .ok_or_else(|| "seed not found".to_string())?;
        let text = if seed.body.is_empty() {
            format!("Grow this seed into a concrete plan with next steps: {}", seed.title)
        } else {
            format!(
                "Grow this seed into a concrete plan with next steps.\n\nSeed: {}\n{}",
                seed.title, seed.body
            )
        };
        let msg_id = bridge::write_inbox(&text, None, None, vec![], "desktop")?;
        seed.stage = "growing".into();
        seed.thread_id = Some(msg_id.clone());
        save(&seeds)?;
        Ok(msg_id)
    })
    .await
    .map_err(|e| e.to_string())?
}
