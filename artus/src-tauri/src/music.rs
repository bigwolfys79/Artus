//! Этап 21: индекс локальной музыкальной библиотеки.
//! music_scan обходит папку (по умолчанию — «Музыка» Windows) и собирает
//! аудиофайлы: «Артист - Название» разбирается из имени файла, иначе
//! артист = имя папки. Без внешних крейтов — std::fs.

use serde::Serialize;
use std::path::{Path, PathBuf};

use crate::{tr, trf};

#[derive(Serialize)]
pub struct Track {
    pub title: String,
    pub artist: String,
    pub file: String,
}

const AUDIO_EXT: &[&str] = &["mp3", "wav", "flac", "ogg", "m4a", "opus", "wma"];
const MAX_TRACKS: usize = 3000;
const MAX_DEPTH: u32 = 5;

fn walk(dir: &Path, depth: u32, out: &mut Vec<Track>) {
    if depth > MAX_DEPTH || out.len() >= MAX_TRACKS {
        return;
    }
    let Ok(rd) = std::fs::read_dir(dir) else {
        return; // нет доступа к папке — пропускаем, не роняем скан
    };
    for entry in rd.flatten() {
        let p = entry.path();
        if p.is_dir() {
            walk(&p, depth + 1, out);
        } else {
            let ext = p
                .extension()
                .and_then(|e| e.to_str())
                .map(|e| e.to_lowercase());
            if !ext.is_some_and(|e| AUDIO_EXT.contains(&e.as_str())) {
                continue;
            }
            let stem = p
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or("")
                .to_string();
            let (artist, title) = match stem.split_once(" - ") {
                Some((a, t)) if !a.trim().is_empty() && !t.trim().is_empty() => {
                    (a.trim().to_string(), t.trim().to_string())
                }
                _ => {
                    let a = p
                        .parent()
                        .and_then(|pp| pp.file_name())
                        .and_then(|s| s.to_str())
                        .unwrap_or("")
                        .to_string();
                    (a, stem)
                }
            };
            out.push(Track {
                title,
                artist,
                file: p.to_string_lossy().replace('\\', "/"),
            });
        }
        if out.len() >= MAX_TRACKS {
            return;
        }
    }
}

fn default_music_dir() -> Result<String, String> {
    let d = crate::util::ps("[Environment]::GetFolderPath('MyMusic')")?;
    let d = d.trim().to_string();
    if d.is_empty() {
        Err(tr!("не удалось определить папку «Музыка» — укажите её в настройках (⚙)",
                "could not locate the “Music” folder — set it in the settings (⚙)"))
    } else {
        Ok(d)
    }
}

/// Скан библиотеки. dir пустой → папка «Музыка» Windows.
#[tauri::command(async)]
pub fn music_scan(dir: String) -> Result<Vec<Track>, String> {
    let d = if dir.trim().is_empty() {
        default_music_dir()?
    } else {
        dir.trim().to_string()
    };
    let root = PathBuf::from(&d);
    if !root.is_dir() {
        return Err(trf!("папка не найдена: {d}", "folder not found: {d}"));
    }
    let mut out = Vec::new();
    walk(&root, 0, &mut out);
    out.sort_by(|a, b| a.file.cmp(&b.file));
    Ok(out)
}
