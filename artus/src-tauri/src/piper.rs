//! Локальный TTS через Piper: мгновенный оффлайн-голос.
//! piper.exe читает текст из stdin, отдаёт WAV в stdout.

use base64::Engine as _;
use std::io::{Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::time::Duration;

use crate::util::{data_dir, CreationFlags};

const DEFAULT_VOICE: &str = "ru_RU-denis-medium.onnx";

fn piper_paths(app: &tauri::AppHandle, voice: Option<&str>) -> (PathBuf, PathBuf) {
    let base = data_dir(app).join("piper");
    // защита от path traversal: принимаем только чистое имя файла *.onnx
    let name = voice
        .filter(|v| !v.is_empty() && !v.contains(['/', '\\']) && v.ends_with(".onnx"))
        .unwrap_or(DEFAULT_VOICE);
    (base.join("piper.exe"), base.join("voices").join(name))
}

/// Частота дискретизации модели — из *.onnx.json рядом с моделью.
fn model_sample_rate(model: &std::path::Path) -> u32 {
    let json_path = model.with_extension("onnx.json");
    std::fs::read_to_string(&json_path)
        .ok()
        .and_then(|s| serde_json::from_str::<serde_json::Value>(&s).ok())
        .and_then(|v| v["sample_rate"].as_u64())
        .map(|r| r as u32)
        .unwrap_or(22050)
}

/// Сырой PCM (16-bit LE, моно) → корректный WAV.
/// Попутно мягко нормализуем: Piper часто упирается в 0 dBFS и трещит.
fn pcm_to_wav(pcm: &[u8], sample_rate: u32) -> Vec<u8> {
    let mut samples: Vec<i32> = pcm
        .chunks_exact(2)
        .map(|c| i16::from_le_bytes([c[0], c[1]]) as i32)
        .collect();

    let peak = samples.iter().map(|s| s.unsigned_abs()).max().unwrap_or(0) as f32;
    // Пик подводим к −1.5 dBFS; тишину не раздуваем больше чем вдвое.
    let gain = if peak > 32.0 {
        (0.84 * 32768.0 / peak).min(2.0)
    } else {
        1.0
    };
    for s in samples.iter_mut() {
        let v: i32 = ((*s as f32 * gain).round() as i32).clamp(i16::MIN as i32, i16::MAX as i32);
        *s = v;
    }
    let pcm_bytes: Vec<u8> = samples
        .iter()
        .flat_map(|s| (*s as i16).to_le_bytes())
        .collect();

    let data_len = pcm_bytes.len() as u32;
    let mut wav = Vec::with_capacity(44 + pcm_bytes.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVEfmt ");
    wav.extend_from_slice(&16u32.to_le_bytes()); // размер fmt-чанка
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // моно
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * 2).to_le_bytes()); // байт/с (16-bit)
    wav.extend_from_slice(&2u16.to_le_bytes()); // блока 2 байта
    wav.extend_from_slice(&16u16.to_le_bytes()); // бит
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    wav.extend_from_slice(&pcm_bytes);
    wav
}

fn tts_cache() -> &'static std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>> {
    static CACHE: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<String, Vec<u8>>>> =
        std::sync::OnceLock::new();
    CACHE.get_or_init(|| std::sync::Mutex::new(std::collections::HashMap::new()))
}

/// Синтез → WAV (байты). Блокирующий процесс — вызывать из spawn_blocking.
fn synthesize_blocking(
    app: &tauri::AppHandle,
    text: &str,
    voice: Option<&str>,
    rate: f64,
) -> Result<Vec<u8>, String> {
    let (exe, model) = piper_paths(app, voice);
    if !exe.exists() {
        return Err("Piper не установлен (нет piper.exe)".into());
    }
    if !model.exists() {
        return Err("Голосовая модель Piper не найдена".into());
    }

    // length-scale обратно пропорционален скорости: 1.25× → 0.8
    let length_scale = format!("{:.3}", 1.0 / rate.clamp(0.5, 3.0));
    let child = Command::new(&exe)
        .args([
            "--model",
            &model.to_string_lossy(),
            // сырой PCM — WAV-заголовок с нормализацией строим сами (pcm_to_wav)
            "--output_raw",
            "--length-scale",
            &length_scale,
            "-q",
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .creation_flags(0x08000000)
        .spawn()
        .map_err(|e| format!("запуск piper: {e}"))?;
    // Job Object: при падении АРТУСА процесс убьётся ядром Windows
    crate::job::assign(&child);

    // Текст в stdin (UTF-8). Watchdog запускаем ДО записи: если piper умер
    // сразу, пайп закроется и write_all завершится ошибкой, а не зависнет.
    let child = std::sync::Arc::new(std::sync::Mutex::new(child));
    {
        let watchdog_child = child.clone();
        std::thread::spawn(move || {
            let deadline = std::time::Instant::now() + Duration::from_secs(15);
            loop {
                std::thread::sleep(Duration::from_millis(200));
                let Ok(mut c) = watchdog_child.lock() else { break };
                match c.try_wait() {
                    Ok(Some(_)) => break,           // уже завершился сам
                    Ok(None) => {}
                    Err(_) => break,
                }
                if std::time::Instant::now() > deadline {
                    let _ = c.kill();
                    let _ = c.wait();
                    break;
                }
            }
        });
    }
    if let Some(mut stdin) = child.lock().map_err(|_| "piper занят")?.stdin.take() {
        stdin.write_all(text.as_bytes()).map_err(|e| format!("stdin: {e}"))?;
    }

    // Читаем stdout; общий лимит 15 с обеспечивает watchdog — блокирующий
    // read() сам не проверит дедлайн, если piper не отдал ни байта
    let mut stdout = child
        .lock()
        .map_err(|_| "piper занят")?
        .stdout
        .take()
        .ok_or("нет stdout")?;
    let mut wav: Vec<u8> = Vec::with_capacity(512 * 1024);
    let mut buf = [0u8; 65536];

    loop {
        match stdout.read(&mut buf) {
            Ok(0) => {
                let mut c = child.lock().map_err(|_| "piper занят")?;
                match c.try_wait() {
                    Ok(Some(_)) => break,
                    Ok(None) => std::thread::sleep(Duration::from_millis(20)),
                    Err(e) => return Err(format!("piper: {e}")),
                }
            }
            Ok(n) => wav.extend_from_slice(&buf[..n]),
            Err(e) => return Err(format!("чтение piper: {e}")),
        }
    }

    if wav.len() < 100 {
        return Err("Piper вернул пустой звук".into());
    }
    Ok(pcm_to_wav(&wav, model_sample_rate(&model)))
}

#[tauri::command]
pub async fn piper_speak(
    app: tauri::AppHandle,
    text: String,
    voice: Option<String>,
    rate: Option<f64>,
) -> Result<String, String> {
    let rate = rate.unwrap_or(1.0);
    // кэш: ключ = голос + скорость + текст (разные голоса не должны отдавать чужой звук)
    let cache_key = format!("{voice:?}:{rate}:{text}");
    if let Ok(cache) = tts_cache().lock() {
        if let Some(hit) = cache.get(&cache_key) {
            return Ok(format!("data:audio/wav;base64,{}", base64::engine::general_purpose::STANDARD.encode(hit)));
        }
    }
    let handle = app.clone();
    let owned = text.clone();
    let wav = tokio::task::spawn_blocking(move || synthesize_blocking(&handle, &owned, voice.as_deref(), rate))
        .await
        .map_err(|e| format!("задача отменена: {e}"))??;
    if let Ok(mut cache) = tts_cache().lock() {
        if cache.len() >= 128 {
            cache.clear();
        }
        cache.insert(cache_key, wav.clone());
    }
    Ok(format!(
        "data:audio/wav;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&wav)
    ))
}

#[tauri::command]
pub fn piper_available(app: tauri::AppHandle, voice: Option<String>) -> bool {
    let (exe, model) = piper_paths(&app, voice.as_deref());
    exe.exists() && model.exists()
}

/// Установленные голоса: все *.onnx в папке voices.
#[tauri::command]
pub fn piper_voices(app: tauri::AppHandle) -> Vec<String> {
    let dir = data_dir(&app).join("piper").join("voices");
    let mut out: Vec<String> = std::fs::read_dir(dir)
        .into_iter()
        .flatten()
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let p = e.path();
            if p.extension()?.eq_ignore_ascii_case("onnx") {
                Some(p.file_name()?.to_string_lossy().into_owned())
            } else {
                None
            }
        })
        .collect();
    out.sort();
    out
}

/// URL репозитория piper-voices по имени файла (этап 34):
/// «en_US-ryan-medium.onnx» → en/en_US/ryan/medium/en_US-ryan-medium.onnx
fn voice_url(name: &str, file: &str, mirror: bool) -> Result<String, String> {
    let stem = name.trim_end_matches(".onnx");
    let parts: Vec<&str> = stem.split('-').collect();
    let [lang, locale, speaker, quality] = parts.as_slice() else {
        return Err(format!("неверное имя голоса: {name}"));
    };
    let base = if mirror {
        "https://hf-mirror.com/rhasspy/piper-voices/resolve/v1.0.0"
    } else {
        "https://huggingface.co/rhasspy/piper-voices/resolve/v1.0.0"
    };
    Ok(format!("{base}/{lang}/{locale}/{speaker}/{quality}/{file}"))
}

/// Скачать файл с прогрессом (событие piper-dl, шаг 10%); HF → hf-mirror.
fn download_voice_file(app: &tauri::AppHandle, name: &str, file: &str, dest: &std::path::Path) -> Result<(), String> {
    let mut last_err = String::new();
    for mirror in [false, true] {
        let url = voice_url(name, file, mirror)?;
        let resp = match ureq::get(&url)
            .timeout(Duration::from_secs(900))
            .call()
        {
            Ok(r) => r,
            Err(e) => {
                last_err = format!("{e}");
                continue;
            }
        };
        let total = resp
            .header("content-length")
            .and_then(|v| v.parse::<usize>().ok());
        let mut reader = resp.into_reader();
        let mut out = match std::fs::File::create(dest) {
            Ok(f) => f,
            Err(e) => return Err(format!("{e}")),
        };
        let mut buf = [0u8; 65536];
        let mut got = 0usize;
        let mut last_pct = 0usize;
        loop {
            match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => {
                    if out.write_all(&buf[..n]).is_err() {
                        return Err("не записать файл голоса".into());
                    }
                    got += n;
                    if let Some(total) = total {
                        let pct = (got * 100 / total).min(100);
                        if pct >= last_pct + 10 {
                            last_pct = pct;
                            use tauri::Emitter;
                            let _ = app.emit(
                                "piper-dl",
                                serde_json::json!({ "voice": name, "pct": pct }),
                            );
                        }
                    }
                }
                Err(e) => return Err(format!("чтение потока: {e}")),
            }
        }
        return Ok(());
    }
    Err(last_err)
}

/// Скачать голос Piper, если его нет (этап 34): onnx + json, HF → hf-mirror.
#[tauri::command(async)]
pub async fn piper_download_voice(app: tauri::AppHandle, name: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let name = name.trim().to_string();
        if !name.ends_with(".onnx") || name.contains('/') || name.contains('\\') || name.contains("..") {
            return Err("неверное имя голоса".into());
        }
        let dir = data_dir(&app).join("piper").join("voices");
        std::fs::create_dir_all(&dir).map_err(|e| format!("{e}"))?;
        let model = dir.join(&name);
        if model.exists() {
            return Ok(format!("голос {name} уже установлен"));
        }
        for file in [name.clone(), format!("{name}.json")] {
            let dest = dir.join(&file);
            if dest.exists() && file.ends_with(".json") {
                continue; // json докачиваем только вместе с моделью
            }
            download_voice_file(&app, &name, &file, &dest)?;
        }
        let _ = std::fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(data_dir(&app).join("notes.md"))
            .and_then(|mut f| {
                use std::io::Write;
                writeln!(f, "\n\n[piper] voice installed: {name}")
            });
        Ok(format!("голос {name} установлен"))
    })
    .await
    .map_err(|e| format!("задача скачивания: {e}"))?
}
