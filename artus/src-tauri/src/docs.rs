//! Этап 9: локальная библиотека документов (чат с документами без интернета).
//! `%APPDATA%\com.bigwo.artus\library\` — txt/md/log/pdf; индексация — нарезка
//! на чанки, поиск — лёгкий BM25 (слова с обрезкой окончаний по префиксу).
//! Никаких эмбеддингов и скачиваний: домашние объёмы, линейный перебор чанков.

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};
use std::path::PathBuf;

use crate::util::data_dir;
use crate::{tr, trf};

fn library_dir(app: &tauri::AppHandle) -> PathBuf {
    let dir = data_dir(app).join("library");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

fn index_path(app: &tauri::AppHandle) -> PathBuf {
    data_dir(app).join("docs_index.json")
}

const CHUNK: usize = 900; // символов
const OVERLAP: usize = 120;

fn norm_word(w: &str) -> String {
    w.to_lowercase()
        .replace('ё', "е")
        .chars()
        .filter(|c| c.is_alphanumeric())
        .collect()
}

fn tokenize(text: &str) -> Vec<String> {
    text.split(|c: char| !c.is_alphanumeric())
        .map(norm_word)
        .filter(|w| w.len() >= 2)
        .collect()
}

/// Обрезаем хвост слова (простая псевдо-стемминг-нормализация): искать будем
/// по префиксу — «договор» найдёт «договора», «договору».
fn stem(w: &str) -> String {
    let w = norm_word(w);
    if w.len() > 5 {
        // -ами/-ями/-ах/-ях/-ов/-ев/-ий/-ые/-ой/-ая … — срезаем до 4 символов хвоста
        for suf in ["ами", "ями", "ов", "ев", "ах", "ях", "ый", "ий", "ой", "ая", "ые", "ии", "ам", "ям"] {
            if w.ends_with(suf) && w.len() - suf.len() >= 3 {
                return w[..w.len() - suf.len()].to_string();
            }
        }
    }
    w
}

fn extract_text(path: &std::path::Path, ext: &str) -> Result<String, String> {
    match ext {
        "pdf" => pdf_extract::extract_text(path).map_err(|e| format!("pdf: {e}")),
        "docx" => docx_text(path),
        "epub" => epub_text(path),
        "png" | "jpg" | "jpeg" | "bmp" => crate::pc::ocr_file(&path.to_string_lossy()),
        _ => {
            let raw = std::fs::read_to_string(path).map_err(|e| format!("{e}"))?;
            Ok(raw)
        }
    }
}

/// Текст из .epub (этап 26): это zip с XHTML-главами. Читаем все
/// xhtml/html/htm по алфавиту (порядок спайна требует разбора container.opf —
/// для RAG-чанков алфавитный порядок не критичен), срезаем теги как в docx.
fn epub_text(path: &std::path::Path) -> Result<String, String> {
    use std::io::Read;
    let file = std::fs::File::open(path).map_err(|e| format!("epub: {e}"))?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("epub: {e}"))?;
    let mut names: Vec<String> = zip
        .file_names()
        .filter(|n| {
            let e = n.rsplit('.').next().unwrap_or("").to_lowercase();
            e == "xhtml" || e == "html" || e == "htm"
        })
        .map(|n| n.to_string())
        .collect();
    names.sort();
    let mut out = String::new();
    for name in names {
        let mut xml = String::new();
        zip.by_name(&name)
            .map_err(|e| format!("epub: {e}"))?
            .read_to_string(&mut xml)
            .map_err(|e| format!("epub: {e}"))?;
        // концы абзацев → переводы строк, затем срезаем теги (как в docx_text)
        let xml = xml.replace("</p>", "\n").replace("<br/>", "\n").replace("<br>", "\n");
        let stripped = strip_xml(&xml);
        let trimmed = stripped.trim();
        if !trimmed.is_empty() {
            out.push_str(trimmed);
            out.push_str("\n\n");
        }
    }
    if out.trim().is_empty() {
        return Err(trf!(
            "epub: текстовых глав не найдено (DRM или только картинки?)",
            "epub: no text chapters found (DRM or images only?)"
        ).into());
    }
    Ok(out)
}

/// Срезать XML/HTML-теги и вернуть сущности (общая для docx/epub).
fn strip_xml(xml: &str) -> String {
    let mut out = String::with_capacity(xml.len());
    let mut in_tag = false;
    for c in xml.chars() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            c if !in_tag => out.push(c),
            _ => {}
        }
    }
    out.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&apos;", "'")
        .replace("&nbsp;", " ")
}

/// Текст из .docx: это zip, внутри word/document.xml. Вытаскиваем XML,
/// абзацы (<w:p>) — в переводы строк, осталь­ные теги срезаем. Старый
/// бинарный .doc так не читается — только пересохранённый в .docx.
fn docx_text(path: &std::path::Path) -> Result<String, String> {
    use std::io::Read;
    let file = std::fs::File::open(path).map_err(|e| format!("docx: {e}"))?;
    let mut zip = zip::ZipArchive::new(file).map_err(|e| format!("docx: {e}"))?;
    let mut xml = String::new();
    zip.by_name("word/document.xml")
        .map_err(|_| tr!(
            "docx: не найден word/document.xml — возможно, файл не является документом Word",
            "docx: word/document.xml not found — the file may not be a Word document"
        ))?
        .read_to_string(&mut xml)
        .map_err(|e| format!("docx: {e}"))?;
    // сначала помечаем концы абзацев и явные переводы строк
    let xml = xml
        .replace("</w:p>", "\n")
        .replace("<w:br/>", "\n")
        .replace("<w:tab/>", "\t");
    Ok(strip_xml(&xml))
}

/// Переиндексировать библиотеку. Возвращает статистику.
/// Индекс пишется во временный файл и атомарно переименовывается по завершении:
/// старые чанки не остаются в индексе, сбой посреди цикла не портит файл.
#[tauri::command]
pub async fn docs_reindex(app: tauri::AppHandle) -> Result<Value, String> {
    tauri::async_runtime::spawn_blocking(move || docs_reindex_blocking(&app))
        .await
        .map_err(|e| format!("reindex: {e}"))?
}

fn docs_reindex_blocking(app: &tauri::AppHandle) -> Result<Value, String> {
    use std::io::Write;
    let dir = library_dir(app);
    let tmp_path = data_dir(app).join("docs_index.json.part");
    let mut docs: Vec<Value> = Vec::new();
    let entries = std::fs::read_dir(&dir).map_err(|e| trf!("не открыть библиотеку: {e}", "failed to open the library: {e}"))?;
    let mut writer = std::io::BufWriter::new(
        std::fs::File::create(&tmp_path).map_err(|e| trf!("не открыть индекс: {e}", "failed to create the index: {e}"))?,
    );
    for entry in entries.flatten() {
        let p = entry.path();
        if !p.is_file() {
            continue;
        }
        let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
        let ext = p.extension().map(|e| e.to_string_lossy().to_lowercase()).unwrap_or_default();
        if !matches!(ext.as_str(), "txt" | "md" | "log" | "pdf" | "csv" | "json" | "docx" | "epub" | "png" | "jpg" | "jpeg" | "bmp") {
            continue;
        }
        let text = match extract_text(&p, &ext) {
            Ok(t) => t,
            Err(e) => {
                docs.push(json!({ "file": name, "error": e }));
                continue;
            }
        };
        let bytes: Vec<char> = text.chars().collect();
        let mut chunks: Vec<String> = Vec::new();
        let mut start = 0usize;
        while start < bytes.len() {
            let end = (start + CHUNK).min(bytes.len());
            chunks.push(bytes[start..end].iter().collect());
            if end == bytes.len() {
                break;
            }
            start = end - OVERLAP.min(end - start);
        }
        docs.push(json!({ "file": name, "chunks": chunks.len() }));
        use std::io::Write;
        for (i, ch) in chunks.iter().enumerate() {
            writeln!(
                writer,
                "{}",
                json!({ "file": name, "chunk": i, "text": ch })
            )
            .map_err(|e| trf!("не записать индекс: {e}", "failed to write the index: {e}"))?;
        }
    }
    writer
        .flush()
        .map_err(|e| trf!("не записать индекс: {e}", "failed to write the index: {e}"))?;
    drop(writer);
    // атомарная замена старого индекса на новый; .part при сбое удаляем —
    // иначе файл-заготовка копился в appdata после каждой неудачной попытки
    std::fs::rename(&tmp_path, index_path(app)).map_err(|e| {
        let _ = std::fs::remove_file(&tmp_path);
        trf!("не заменить индекс: {e}", "failed to replace the index: {e}")
    })?;
    let chunks: usize = docs.iter().filter_map(|d| d["chunks"].as_u64()).map(|c| c as usize).sum();
    Ok(json!({ "files": docs, "chunks": chunks }))
}

/// Очистить индекс (перед переиндексацией).
#[tauri::command]
pub fn docs_index_clear(app: tauri::AppHandle) -> Result<(), String> {
    match std::fs::remove_file(index_path(&app)) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(trf!("не очистить индекс: {e}", "failed to clear the index: {e}")),
    }
}

/// Статус библиотеки: файлов, чанков, путь к папке.
#[tauri::command]
pub fn docs_status(app: tauri::AppHandle) -> Value {
    let dir = library_dir(&app);
    let files = std::fs::read_dir(&dir)
        .map(|it| it.flatten().filter(|e| e.path().is_file()).count())
        .unwrap_or(0);
    let chunks = read_chunks(&app).len();
    json!({ "files": files, "chunks": chunks, "dir": dir.to_string_lossy() })
}

type Chunk = (String, usize, String); // (файл, номер чанка в файле, текст)

fn read_chunks(app: &tauri::AppHandle) -> Vec<Chunk> {
    let file = match std::fs::File::open(index_path(app)) {
        Ok(f) => f,
        Err(_) => return Vec::new(),
    };
    use std::io::BufRead;
    std::io::BufReader::new(file)
        .lines()
        .filter_map(|l| l.ok())
        .filter_map(|l| serde_json::from_str::<Value>(&l).ok())
        .map(|v| {
            (
                v["file"].as_str().unwrap_or("").to_string(),
                v["chunk"].as_u64().unwrap_or(0) as usize,
                v["text"].as_str().unwrap_or("").to_string(),
            )
        })
        .collect()
}

/// Поиск по библиотеке: BM25-лайт. Возвращает топ-N чанков с файлом и отрывком.
#[tauri::command]
pub fn docs_search(app: tauri::AppHandle, query: String, top: Option<u32>) -> Vec<Value> {
    let top = top.unwrap_or(3).clamp(1, 10) as usize;
    let chunks = read_chunks(&app);
    if chunks.is_empty() {
        return Vec::new();
    }
    let qwords: Vec<String> = tokenize(&query).iter().map(|w| stem(w)).collect();
    if qwords.is_empty() {
        return Vec::new();
    }
    // df по «стеммированным» словам
    let mut df: HashMap<String, usize> = HashMap::new();
    let mut doc_words: Vec<HashSet<String>> = Vec::with_capacity(chunks.len());
    for (_, _, text) in &chunks {
        let mut set = HashSet::new();
        for w in tokenize(text) {
            set.insert(stem(&w));
        }
        for w in &set {
            *df.entry(w.clone()).or_default() += 1;
        }
        doc_words.push(set);
    }
    let n = chunks.len() as f64;
    let k1 = 1.5;
    let b = 0.75;
    let avgdl = chunks.iter().map(|(_, _, t)| t.len()).sum::<usize>() as f64 / n;
    let mut scored: Vec<(f64, usize)> = Vec::new();
    for (i, (_, _, text)) in chunks.iter().enumerate() {
        let dl = text.len() as f64;
        let mut score = 0.0;
        for q in &qwords {
            let tf = tokenize(text).iter().filter(|w| stem(w) == *q).count() as f64;
            if tf == 0.0 {
                continue;
            }
            let idf = ((n - df.get(q).copied().unwrap_or(0) as f64 + 0.5)
                / (df.get(q).copied().unwrap_or(0) as f64 + 0.5)
                + 1.0)
                .ln();
            score += idf * tf * (k1 + 1.0) / (tf + k1 * (1.0 - b + b * dl / avgdl.max(1.0)));
        }
        if score > 0.0 {
            scored.push((score, i));
        }
    }
    scored.sort_by(|a, b| b.0.partial_cmp(&a.0).unwrap_or(std::cmp::Ordering::Equal));
    scored
        .into_iter()
        .take(top)
        .map(|(score, i)| {
            let (file, chunk_no, text) = &chunks[i];
            let excerpt: String = text.chars().take(400).collect();
            // chunk = номер фрагмента в файле (этап 26: честная ссылка на цитату)
            json!({ "file": file, "chunk": chunk_no, "score": (score * 100.0).round() / 100.0, "text": excerpt })
        })
        .collect()
}

/// Открыть папку библиотеки в проводнике.
#[tauri::command]
pub fn docs_open_dir(app: tauri::AppHandle) -> Result<(), String> {
    crate::util::open_in_shell(library_dir(&app).to_string_lossy().as_ref())
}
