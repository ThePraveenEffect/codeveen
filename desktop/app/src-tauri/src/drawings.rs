// Drawings service — canvases are plain JSON files in
// <project>/drawings/, exportable to SVG. Files, not a database blob.
use crate::models::DrawingInfo;
use crate::paths;
use std::fs;

fn sanitize_name(name: &str) -> Result<String, String> {
    let clean: String = name
        .trim()
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '-' || c == '_' || c == ' ' { c } else { '-' })
        .collect();
        let clean = clean.trim().replace(' ', "-").to_lowercase().trim_start_matches('-').to_string();
    if clean.is_empty() || clean.len() > 80 {
        return Err("drawing name must be 1-80 simple characters".into());
    }
    Ok(clean)
}

#[tauri::command]
pub async fn list_drawings() -> Vec<DrawingInfo> {
    tauri::async_runtime::spawn_blocking(list_drawings_sync)
        .await
        .unwrap_or_default()
}

pub(crate) fn list_drawings_sync() -> Vec<DrawingInfo> {
    let dir = paths::drawings_dir();
    let mut out = Vec::new();
    if let Ok(entries) = fs::read_dir(&dir) {
        for e in entries.flatten() {
            let p = e.path();
            if p.extension().and_then(|x| x.to_str()) == Some("json") {
                out.push(DrawingInfo {
                    name: p
                        .file_stem()
                        .map(|s| s.to_string_lossy().to_string())
                        .unwrap_or_default(),
                    path: p.to_string_lossy().to_string(),
                    size: e.metadata().map(|m| m.len()).unwrap_or(0),
                });
            }
        }
    }
    out.sort_by(|a, b| a.name.cmp(&b.name));
    out
}

#[tauri::command]
pub async fn read_drawing(name: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = sanitize_name(&name)?;
        let path = paths::drawings_dir().join(format!("{name}.json"));
        fs::read_to_string(&path).map_err(|e| e.to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[tauri::command]
pub async fn write_drawing(name: String, content: String) -> Result<DrawingInfo, String> {
    tauri::async_runtime::spawn_blocking(move || write_drawing_sync(name, content))
        .await
        .map_err(|e| e.to_string())?
}

pub(crate) fn write_drawing_sync(name: String, content: String) -> Result<DrawingInfo, String> {
    let name = sanitize_name(&name)?;
    // Validate JSON before it touches disk.
    let _: serde_json::Value =
        serde_json::from_str(&content).map_err(|e| format!("invalid drawing JSON: {e}"))?;
    if content.len() > 2_000_000 {
        return Err("drawing too large (2 MB limit)".into());
    }
    let dir = paths::drawings_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let fin = dir.join(format!("{name}.json"));
    let tmp = dir.join(format!(".{name}.tmp"));
    fs::write(&tmp, &content).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &fin).map_err(|e| e.to_string())?;
    Ok(DrawingInfo {
        name,
        path: fin.to_string_lossy().to_string(),
        size: content.len() as u64,
    })
}

#[tauri::command]
pub async fn export_drawing_svg(name: String, svg: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let name = sanitize_name(&name)?;
        if !svg.trim_start().starts_with("<svg") {
            return Err("export payload is not an SVG document".into());
        }
        let dir = paths::drawings_dir();
        fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
        let fin = dir.join(format!("{name}.svg"));
        fs::write(&fin, &svg).map_err(|e| e.to_string())?;
        Ok(fin.to_string_lossy().to_string())
    })
    .await
    .map_err(|e| e.to_string())?
}


fn base64_decode(input: &str) -> Result<Vec<u8>, String> {
    fn val(c: u8) -> Result<u32, String> {
        match c {
            b'A'..=b'Z' => Ok((c - b'A') as u32),
            b'a'..=b'z' => Ok((c - b'a' + 26) as u32),
            b'0'..=b'9' => Ok((c - b'0' + 52) as u32),
            b'+' => Ok(62),
            b'/' => Ok(63),
            _ => Err("invalid base64".into()),
        }
    }
    let bytes: Vec<u8> = input.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if bytes.len() % 4 != 0 {
        return Err("invalid base64 length".into());
    }
    let mut out = Vec::with_capacity(bytes.len() / 4 * 3);
    for chunk in bytes.chunks(4) {
        let pad = chunk.iter().filter(|&&c| c == b'=').count();
        let mut acc: u32 = 0;
        for (i, &c) in chunk.iter().enumerate() {
            let v = if c == b'=' { 0 } else { val(c)? };
            acc |= v << (18 - 6 * i);
        }
        out.push((acc >> 16) as u8);
        if pad < 2 {
            out.push((acc >> 8) as u8);
        }
        if pad < 1 {
            out.push(acc as u8);
        }
    }
    Ok(out)
}

#[tauri::command]
pub async fn export_drawing_png(name: String, base64: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || export_drawing_png_sync(name, base64))
        .await
        .map_err(|e| e.to_string())?
}

fn export_drawing_png_sync(name: String, base64: String) -> Result<String, String> {
    let name = sanitize_name(&name)?;
    if base64.len() > 16_000_000 {
        return Err("PNG export too large (16 MB limit)".into());
    }
    let bytes = base64_decode(&base64)?;
    if bytes.len() < 8 || &bytes[..8] != b"\x89PNG\r\n\x1a\n" {
        return Err("export payload is not a PNG image".into());
    }
    let dir = paths::drawings_dir();
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let fin = dir.join(format!("{name}.png"));
    fs::write(&fin, &bytes).map_err(|e| e.to_string())?;
    Ok(fin.to_string_lossy().to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn base64_roundtrip() {
        // "hello" -> aGVsbG8=
        assert_eq!(base64_decode("aGVsbG8=").unwrap(), b"hello");
        assert_eq!(base64_decode("aGk=").unwrap(), b"hi");
        assert!(base64_decode("!!!").is_err());
    }

    #[test]
    fn sanitize_names() {
        assert_eq!(sanitize_name("My Diagram!").unwrap(), "my-diagram-");
        assert!(sanitize_name("   ").is_err());
        assert!(sanitize_name("../../etc/passwd").unwrap().starts_with("etc"));
    }
}
