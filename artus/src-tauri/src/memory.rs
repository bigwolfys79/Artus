//! Память выученных действий: пары «фраза пользователя → действие».
//! Наполняется лайками (👍 / «молодец»), исполняется мгновенно без модели.
//! Одна JSON-строка на запись в memory.jsonl.

use serde_json::Value;

use crate::util::data_dir;
use crate::trf;

fn path(app: &tauri::AppHandle) -> std::path::PathBuf {
    data_dir(app).join("memory.jsonl")
}

#[tauri::command]
pub fn memory_append(app: tauri::AppHandle, entry: Value) -> Result<(), String> {
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path(&app))
        .map_err(|e| trf!("не открыть память: {e}", "failed to open the memory: {e}"))?;
    writeln!(f, "{entry}").map_err(|e| trf!("не записать в память: {e}", "failed to write to memory: {e}"))
}

#[tauri::command]
pub fn memory_read(app: tauri::AppHandle) -> Vec<Value> {
    std::fs::read_to_string(path(&app))
        .unwrap_or_default()
        .lines()
        .filter_map(|l| serde_json::from_str(l).ok())
        .collect()
}

#[tauri::command]
pub fn memory_clear(app: tauri::AppHandle) -> Result<(), String> {
    match std::fs::remove_file(path(&app)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(trf!("не очистить память: {e}", "failed to clear the memory: {e}")),
    }
}
