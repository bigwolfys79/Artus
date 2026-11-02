//! Этап 5: постоянная память — факты «Артус, запомни…».
//! Одна JSON-строка на факт в facts.jsonl; поиск — по подстроке и совпадению
//! слов (без внешних зависимостей: объёмы домашние, линейный перебор ок).

use serde_json::{json, Value};
use std::io::{BufRead, Write};

use crate::util::data_dir;
use crate::trf;

fn path(app: &tauri::AppHandle) -> std::path::PathBuf {
    data_dir(app).join("facts.jsonl")
}

fn norm(s: &str) -> String {
    s.to_lowercase().replace('ё', "е")
}

fn words(s: &str) -> Vec<String> {
    norm(s)
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| w.len() >= 2)
        .map(String::from)
        .collect()
}

fn read_all(app: &tauri::AppHandle) -> Vec<(usize, Value)> {
    let file = match std::fs::File::open(path(app)) {
        Ok(f) => f,
        Err(_) => return Vec::new(),
    };
    std::io::BufReader::new(file)
        .lines()
        .enumerate()
        .filter_map(|(i, l)| l.ok().and_then(|l| serde_json::from_str(&l).ok()).map(|v| (i, v)))
        .collect()
}

/// Запомнить факт. Возвращает номер записи (для удаления).
#[tauri::command]
pub fn facts_append(app: tauri::AppHandle, text: String, tags: Option<Vec<String>>) -> Result<usize, String> {
    let text = text.trim().to_string();
    if text.is_empty() {
        return Err(trf!("пустой факт не запоминаю", "not saving an empty fact").into());
    }
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path(&app))
        .map_err(|e| trf!("не открыть память фактов: {e}", "failed to open the fact store: {e}"))?;
    let idx = read_all(&app).len();
    let entry = json!({ "text": text, "tags": tags.unwrap_or_default(), "ts": now_ms() });
    writeln!(file, "{entry}").map_err(|e| trf!("не записать факт: {e}", "failed to write the fact: {e}"))?;
    Ok(idx)
}

/// Найти факты по запросу: подстрока или пересечение слов (оценка = доля слов
/// запроса, найденных в факте). Возвращает топ-N с оценкой.
#[tauri::command]
pub fn facts_search(app: tauri::AppHandle, query: String, limit: Option<u32>) -> Vec<Value> {
    let limit = limit.unwrap_or(5).max(1) as usize;
    let qwords = words(&query);
    let mut scored: Vec<(f64, Value)> = Vec::new();
    for (_, v) in read_all(&app) {
        let text = v["text"].as_str().unwrap_or("").to_string();
        let nt = norm(&text);
        let score = if !qwords.is_empty() {
            let fwords = words(&text);
            let hits = qwords
                .iter()
                .filter(|q| fwords.iter().any(|f| f.starts_with(q.as_str())))
                .count();
            hits as f64 / qwords.len() as f64
        } else {
            0.0
        };
        if nt.contains(&norm(&query)) || score > 0.0 {
            scored.push((score, v));
        }
    }
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    scored
        .into_iter()
        .take(limit)
        .map(|(s, mut v)| {
            v["score"] = json!(s);
            v
        })
        .collect()
}

/// Все факты, свежие сверху (для просмотра в настройках).
#[tauri::command]
pub fn facts_list(app: tauri::AppHandle) -> Vec<Value> {
    let mut all = read_all(&app);
    all.reverse();
    all.into_iter().map(|(i, mut v)| {
        v["idx"] = json!(i);
        v
    }).collect()
}

/// Удалить факт по индексу (переписываем файл без этой строки).
#[tauri::command]
pub fn facts_delete(app: tauri::AppHandle, index: usize) -> Result<(), String> {
    let all = read_all(&app);
    let kept: Vec<&Value> = all.iter().filter(|(i, _)| *i != index).map(|(_, v)| v).collect();
    write_all(&app, &kept)
}

#[tauri::command]
pub fn facts_clear(app: tauri::AppHandle) -> Result<(), String> {
    match std::fs::remove_file(path(&app)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(trf!("не очистить факты: {e}", "failed to clear the facts: {e}")),
    }
}

/// Сколько фактов в памяти (для настроек и промта).
#[tauri::command]
pub fn facts_count(app: tauri::AppHandle) -> usize {
    read_all(&app).len()
}

fn write_all(app: &tauri::AppHandle, entries: &[&Value]) -> Result<(), String> {
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .open(path(app))
        .map_err(|e| trf!("не открыть память фактов: {e}", "failed to open the fact store: {e}"))?;
    for v in entries {
        writeln!(file, "{v}").map_err(|e| trf!("не перезаписать факты: {e}", "failed to rewrite the facts: {e}"))?;
    }
    Ok(())
}

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
