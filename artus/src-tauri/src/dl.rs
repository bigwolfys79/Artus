//! Параллельная загрузка больших файлов.
//! Hugging Face и GitHub режут скорость одиночного соединения, поэтому большие
//! файлы (GGUF, zip движка, модели whisper) качаем диапазонами байт в несколько
//! потоков — как aria2. Сервер без поддержки Range или маленький файл — обычная
//! однопоточная загрузка. Файл пишется в <dest>.part и переименовывается по
//! завершении; при ошибке .part удаляется.

use std::io::{Read, Write};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

const MIN_PARALLEL_SIZE: u64 = 16 * 1024 * 1024; // меньше 16 МБ — одним потоком
const CHUNK_PER_THREAD: u64 = 16 * 1024 * 1024;
const MAX_THREADS: usize = 8;
const PROGRESS_STEP: u64 = 4 * 1024 * 1024;

fn agent() -> ureq::Agent {
    ureq::AgentBuilder::new()
        .timeout_connect(Duration::from_secs(20))
        .timeout_read(Duration::from_secs(120))
        .build()
}

/// Размер файла и умеет ли сервер докачивать диапазонами.
fn head_size(url: &str) -> Result<(u64, bool), String> {
    let resp = agent()
        .head(url)
        .timeout(Duration::from_secs(20))
        .call()
        .map_err(|e| format!("HEAD {url}: {e}"))?;
    let total = resp
        .header("content-length")
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let ranges = resp
        .header("accept-ranges")
        .map(|v| v.eq_ignore_ascii_case("bytes"))
        .unwrap_or(false);
    Ok((total, ranges))
}

/// Скачать `url` в `dest` (через .part), отчитываясь прогрессом (got, total).
pub fn download(url: &str, dest: &std::path::Path, on_progress: &dyn Fn(u64, u64)) -> Result<(), String> {
    let (total, ranges) = match head_size(url) {
        Ok(x) => x,
        Err(e) => return Err(e),
    };
    if total == 0 || !ranges || total < MIN_PARALLEL_SIZE {
        return download_single(url, dest, on_progress);
    }
    match download_ranges(url, dest, total, on_progress) {
        Ok(()) => Ok(()),
        Err(e) => {
            eprintln!("dl: параллельная загрузка не удалась ({e}) — пробую одним потоком");
            let _ = std::fs::remove_file(part_path(dest));
            download_single(url, dest, on_progress)
        }
    }
}

fn part_path(dest: &std::path::Path) -> std::path::PathBuf {
    // «model.gguf» → «model.part» (как раньше у загрузчиков АРТУСА)
    dest.with_extension("part")
}

/// Однопоточная загрузка (фолбэк).
fn download_single(url: &str, dest: &std::path::Path, on_progress: &dyn Fn(u64, u64)) -> Result<(), String> {
    let resp = agent()
        .get(url)
        .timeout(Duration::from_secs(3600))
        .call()
        .map_err(|e| format!("{url}: {e}"))?;
    let total = resp
        .header("content-length")
        .and_then(|v| v.parse::<u64>().ok())
        .unwrap_or(0);
    let part = part_path(dest);
    let mut reader = resp.into_reader();
    let mut file = std::fs::File::create(&part).map_err(|e| format!("файл: {e}"))?;
    let mut buf = [0u8; 256 * 1024];
    let mut done: u64 = 0;
    let mut last_emit: u64 = 0;
    let res = loop {
        match reader.read(&mut buf) {
            Ok(0) => break Ok(()),
            Ok(n) => {
                if let Err(e) = file.write_all(&buf[..n]) {
                    break Err(format!("запись: {e}"));
                }
                done += n as u64;
                if done - last_emit >= PROGRESS_STEP {
                    last_emit = done;
                    on_progress(done, total);
                }
            }
            Err(e) => break Err(format!("чтение: {e}")),
        }
    };
    drop(file);
    if let Err(e) = res {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }
    if total > 0 && done < total {
        let _ = std::fs::remove_file(&part);
        return Err("файл скачался не полностью".into());
    }
    on_progress(total, total);
    std::fs::rename(&part, dest).map_err(|e| format!("переименование: {e}"))
}

/// Диапазоны в N потоков в предвыделенный файл.
fn download_ranges(
    url: &str,
    dest: &std::path::Path,
    total: u64,
    on_progress: &dyn Fn(u64, u64),
) -> Result<(), String> {
    let threads = ((total / CHUNK_PER_THREAD) as usize).clamp(2, MAX_THREADS);
    let chunk = total / threads as u64;
    let part = part_path(dest);

    {
        let f = std::fs::File::create(&part).map_err(|e| format!("файл: {e}"))?;
        f.set_len(total).map_err(|e| format!("предвыделение: {e}"))?;
    }

    let got = Arc::new(AtomicU64::new(0));
    let stop = Arc::new(AtomicBool::new(false));
    let mut handles = Vec::new();
    for i in 0..threads {
        let start = i as u64 * chunk;
        let end = if i == threads - 1 { total - 1 } else { (i as u64 + 1) * chunk - 1 };
        let url = url.to_string();
        let part = part.clone();
        let got = got.clone();
        let stop = stop.clone();
        handles.push(std::thread::spawn(move || -> Result<(), String> {
            let resp = agent()
                .get(&url)
                .set("Range", &format!("bytes={start}-{end}"))
                .timeout(Duration::from_secs(3600))
                .call()
                .map_err(|e| format!("диапазон {start}-{end}: {e}"))?;
            if resp.status() != 206 {
                return Err(format!("сервер не отдал диапазон: HTTP {}", resp.status()));
            }
            let mut reader = resp.into_reader();
            let mut f = std::fs::OpenOptions::new()
                .write(true)
                .open(&part)
                .map_err(|e| format!("файл: {e}"))?;
            use std::io::Seek;
            f.seek(std::io::SeekFrom::Start(start))
                .map_err(|e| format!("seek: {e}"))?;
            let mut buf = [0u8; 256 * 1024];
            let mut pos = start;
            loop {
                if stop.load(Ordering::Relaxed) {
                    return Err("загрузка отменена".into());
                }
                let n = reader.read(&mut buf).map_err(|e| format!("чтение: {e}"))?;
                if n == 0 {
                    break;
                }
                f.write_all(&buf[..n]).map_err(|e| format!("запись: {e}"))?;
                pos += n as u64;
                got.fetch_add(n as u64, Ordering::Relaxed);
            }
            if pos != end + 1 {
                return Err(format!(
                    "диапазон {start}-{end}: получено {} из {} байт",
                    pos - start,
                    end + 1 - start
                ));
            }
            Ok(())
        }));
    }

    // прогресс — в главном потоке, пока грузятся диапазоны
    let mut last_emit = 0u64;
    loop {
        let any_alive = handles.iter().any(|h| !h.is_finished());
        let cur = got.load(Ordering::Relaxed);
        if cur - last_emit >= PROGRESS_STEP {
            last_emit = cur;
            on_progress(cur, total);
        }
        if !any_alive {
            break;
        }
        std::thread::sleep(Duration::from_millis(300));
    }

    // если хоть один диапазон упал — отменяем остальные
    let mut first_err: Option<String> = None;
    for h in handles {
        match h.join() {
            Ok(Ok(())) => {}
            Ok(Err(e)) => {
                stop.store(true, Ordering::Relaxed);
                if first_err.is_none() {
                    first_err = Some(e);
                }
            }
            Err(_) => {
                stop.store(true, Ordering::Relaxed);
                if first_err.is_none() {
                    first_err = Some("поток загрузки аварийно завершился".into());
                }
            }
        }
    }
    if let Some(e) = first_err {
        let _ = std::fs::remove_file(&part);
        return Err(e);
    }

    on_progress(total, total);
    std::fs::rename(&part, dest).map_err(|e| format!("переименование: {e}"))
}
