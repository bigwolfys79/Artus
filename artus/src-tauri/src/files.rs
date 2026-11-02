use serde::Serialize;

use crate::util::open_in_shell;
use crate::trf;

#[derive(Serialize)]
pub struct FoundFile {
    pub path: String,
    pub size_kb: u64,
}

#[tauri::command(async)]
pub fn find_files(name: &str, dir: String, max_depth: Option<u32>) -> Result<Vec<FoundFile>, String> {
    let root = if dir.trim().is_empty() {
        dirs_home()?
    } else {
        dir.trim().to_string()
    };
    let mut results = Vec::new();
    let needle = name.to_lowercase();
    walk(
        std::path::Path::new(&root),
        &needle,
        max_depth.unwrap_or(4),
        0,
        &mut results,
    );
    results.sort_by(|a, b| b.size_kb.cmp(&a.size_kb));
    results.truncate(25);
    Ok(results)
}

fn dirs_home() -> Result<String, String> {
    Ok(std::env::var("USERPROFILE").unwrap_or_else(|_| "C:\\Users".into()))
}

fn walk(dir: &std::path::Path, needle: &str, max_depth: u32, depth: u32, out: &mut Vec<FoundFile>) {
    if depth > max_depth || out.len() >= 25 {
        return;
    }
    let entries = match std::fs::read_dir(dir) {
        Ok(e) => e,
        Err(_) => return,
    };
    for entry in entries.flatten() {
        let path = entry.path();
        let name = entry.file_name().to_string_lossy().to_lowercase();
        let is_dir = path.is_dir();
        if name.contains(needle) && !is_dir {
            let size_kb = entry
                .metadata()
                .map(|m| m.len() / 1024)
                .unwrap_or(0);
            out.push(FoundFile {
                path: path.to_string_lossy().to_string(),
                size_kb,
            });
        }
        if is_dir {
            walk(&path, needle, max_depth, depth + 1, out);
        }
    }
}

#[tauri::command]
pub fn open_path(path: &str) -> Result<String, String> {
    open_in_shell(path)?;
    Ok(trf!("Открываю {path}", "Opening {path}"))
}

#[tauri::command(async)]
pub fn create_dir(path: &str) -> Result<String, String> {
    std::fs::create_dir_all(path).map_err(|e| e.to_string())?;
    Ok(trf!("Папка {path} создана", "Folder {path} created"))
}

#[tauri::command(async)]
pub fn delete_path(path: &str, confirmed: bool) -> Result<String, String> {
    if !confirmed {
        return Err("ТРЕБУЕТСЯ_ПОДТВЕРЖДЕНИЕ".into());
    }
    let p = std::path::Path::new(path);
    if !p.exists() {
        return Err(trf!("{path} не существует", "{path} does not exist"));
    }
    if p.is_dir() {
        std::fs::remove_dir_all(p).map_err(|e| e.to_string())?;
    } else {
        std::fs::remove_file(p).map_err(|e| e.to_string())?;
    }
    Ok(trf!("Удалено: {path}", "Deleted: {path}"))
}

#[tauri::command(async)]
pub fn list_dir(path: &str) -> Result<Vec<FoundFile>, String> {
    let dir = if path.trim().is_empty() {
        dirs_home()?
    } else {
        path.trim().to_string()
    };
    let mut out = Vec::new();
    for entry in std::fs::read_dir(&dir)
        .map_err(|e| trf!("не удалось открыть {dir}: {e}", "failed to open {dir}: {e}"))?
        .flatten()
    {
        let meta = entry.metadata().ok();
        out.push(FoundFile {
            path: entry.path().to_string_lossy().to_string(),
            size_kb: meta.as_ref().map(|m| m.len() / 1024).unwrap_or(0),
        });
    }
    out.sort_by(|a, b| a.path.to_lowercase().cmp(&b.path.to_lowercase()));
    out.truncate(60);
    Ok(out)
}
