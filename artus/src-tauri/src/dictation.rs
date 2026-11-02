//! Этап 7: диктовка в активное окно.
//! Отдельный аудиотракт (как wake word, но без слова-будильника): копим речь,
//! после паузы ~1.1 с расшифровываем окно через whisper и печатаем текст
//! в приложение в фокусе (enigo). Стоп-фразы («хватит диктовать», «стоп»)
//! завершают режим и НЕ печатаются. Голосовые команды диктовки («новая
//! строка», «абзац») превращаются в переводы строк.

use serde_json::{json, Value};
use std::sync::mpsc;
use std::sync::Mutex;
use std::time::{Duration, Instant};
use tauri::Emitter;

use crate::stt::{build_mic_stream, paused, rms, MicStream};
use crate::whisper;
use crate::{tr, trf};

static DICTATION: Mutex<Option<DictEngine>> = Mutex::new(None);

struct DictEngine {
    _stream: MicStream,
}

pub fn is_running() -> bool {
    DICTATION.lock().map(|d| d.is_some()).unwrap_or(false)
}

fn emit(app: &tauri::AppHandle, payload: Value) {
    let _ = app.emit("dictation", payload);
}

/// Начать диктовку. Останавливает wake word, если тот слушает (микрофон один).
#[tauri::command]
pub async fn dictation_start(
    app: tauri::AppHandle,
    device: Option<String>,
    model: Option<String>,
    gpu: Option<bool>,
) -> Result<(), String> {
    let model = model.unwrap_or_else(|| "small".into());
    let gpu = gpu.unwrap_or(false);
    if DICTATION.lock().map(|d| d.is_some()).unwrap_or(false) {
        return Ok(()); // уже диктуем
    }
    // микрофон один: гасим wake word
    let _ = crate::stt::stt_stop();

    let (audio_tx, audio_rx) = mpsc::sync_channel::<Vec<i16>>(256);
    // перечисление устройств (COM/WASAPI) — не в async-контексте
    let sb_app = app.clone();
    let stream = tokio::task::spawn_blocking(move || build_mic_stream(&sb_app, device.as_deref(), audio_tx))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))??;

    // whisper-сервер — в фоне
    let bg_app = app.clone();
    let bg_model = model.clone();
    std::thread::spawn(move || {
        let _ = whisper::ensure_server(&bg_app, &bg_model, gpu);
    });

    let handle_app = app.clone();
    let th_model = model.clone();
    std::thread::spawn(move || dictation_thread(handle_app, th_model, gpu, audio_rx));

    // повторная проверка: пока строили поток, диктовку могли начать раньше
    let mut d = DICTATION.lock().map_err(|_| tr!("диктовка занята", "dictation is busy"))?;
    if d.is_some() {
        drop(stream);
        return Ok(());
    }
    *d = Some(DictEngine { _stream: stream });
    emit(&app, json!({ "type": "started", "model": model }));
    Ok(())
}

#[tauri::command]
pub fn dictation_stop(app: tauri::AppHandle) -> Result<(), String> {
    let mut d = DICTATION.lock().map_err(|_| tr!("диктовка занята", "dictation is busy"))?;
    if d.is_some() {
        *d = None; // Drop закрывает микрофон и канал — поток завершится сам
        // новая эпоха: поток, висящий в transcribe, по возвращении молча выйдет
        crate::stt::bump_session();
        emit(&app, json!({ "type": "stopped" }));
    }
    Ok(())
}

/// Ctrl+Alt+D: переключить диктовку. Параметры не знаем на Rust-стороне —
/// просим фронтенд запустить/остановить с текущими настройками.
pub fn hotkey_toggle(app: &tauri::AppHandle) {
    if is_running() {
        let _ = dictation_stop(app.clone());
    } else {
        emit(app, json!({ "type": "hotkey" }));
    }
}

const STOP_PHRASES: [&str; 6] = [
    "стоп", "хватит", "хватит диктовать", "стоп диктовка", "конец диктовки", "закончи диктовать",
];

/// Голосовые команды диктовки → текст. Возвращаем Some(замена), если фраза — команда.
fn voice_command(text: &str) -> Option<&'static str> {
    let t = text.to_lowercase().replace('ё', "е").trim().to_string();
    if t.contains("новая строка") || t.contains("с новой строки") {
        Some("\n")
    } else if t.contains("абзац") {
        Some("\n\n")
    } else if t.contains("запятая") && t.len() < 12 {
        Some(", ")
    } else if t.contains("точка с запятой") {
        Some("; ")
    } else {
        None
    }
}

fn dictation_thread(
    app: tauri::AppHandle,
    model: String,
    gpu: bool,
    audio_rx: mpsc::Receiver<Vec<i16>>,
) {
    let epoch = crate::stt::session();
    let mut buf: Vec<i16> = Vec::new();
    let mut last_voice = Instant::now();
    let mut floor = crate::stt::NoiseFloor::new();
    const SILENCE: Duration = Duration::from_millis(1100);
    const ENERGY_GATE: f32 = 0.004;
    const MAX_BUF: usize = 16000 * 20; // 20 с — защита от роста при занятом транскрайбе

    loop {
        let stopped = DICTATION.lock().map(|d| d.is_none()).unwrap_or(true);
        if stopped {
            break;
        }
        let muted = paused() || crate::stt::muted();
        match audio_rx.recv_timeout(Duration::from_millis(100)) {
            Ok(chunk) if !muted => {
                // маркер barge-in — не аудио, в диктовку не попадает
                if chunk.len() == 1 && chunk[0] == i16::MIN {
                    continue;
                }
                if rms(&chunk) > ENERGY_GATE {
                    last_voice = Instant::now();
                }
                buf.extend_from_slice(&chunk);
                if buf.len() > MAX_BUF {
                    buf.drain(..buf.len() - MAX_BUF);
                }
            }
            Ok(_) => {}
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }
        if muted {
            buf.clear();
            continue;
        }
        let secs = buf.len() as f32 / 16000.0;
        let level = rms(&buf);
        floor.observe(level);
        let ready = secs > 0.3 && last_voice.elapsed() > SILENCE || secs > 12.0;
        if !ready {
            continue;
        }
        if level < floor.speech_gate() {
            buf.clear();
            continue;
        }
        let text = match whisper::transcribe(&app, &model, gpu, &buf) {
            Ok(t) => {
                // сессию остановили, пока мы были в блокирующем transcribe:
                // выходим молча — не печатаем в чужое окно и не эмитим события
                if epoch != crate::stt::session() {
                    break;
                }
                t
            }
            Err(e) => {
                emit(&app, json!({ "type": "error", "message": format!("whisper: {e}") }));
                buf.clear();
                continue;
            }
        };
        buf.clear();
        let trimmed = text.trim();
        if trimmed.is_empty() || trimmed.starts_with('[') || trimmed.starts_with('*') {
            continue;
        }
        // стоп-фраза завершает режим и не печатается
        let norm = trimmed.to_lowercase().replace('ё', "е");
        if STOP_PHRASES.iter().any(|s| norm == *s) {
            let _ = dictation_stop(app.clone());
            break;
        }
        if norm.trim_matches(|c: char| !c.is_alphanumeric()) == "стоп" {
            let _ = dictation_stop(app.clone());
            break;
        }
        // голосовые команды → знаки
        let to_type = match voice_command(&norm) {
            Some(rep) => rep.to_string(),
            None => trimmed.to_string(),
        };
        if let Err(e) = crate::inputctl::type_text(to_type.clone()) {
            emit(&app, json!({ "type": "error", "message": e }));
            // движок не должен оставаться «запущенным» с мёртвым потоком:
            // микрофон продолжал бы захватываться, а UI — считать диктовку активной
            let _ = dictation_stop(app.clone());
            break;
        }
        emit(&app, json!({ "type": "text", "text": to_type }));
    }
}
