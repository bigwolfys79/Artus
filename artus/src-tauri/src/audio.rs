//! Системное воспроизведение WAV (Silero/Piper) в обход аудиоэлемента WebView2.
//! Приёмка 01.11.2026: HTMLAudio «проигрывал» (onplay/onended корректны, WAV
//! валиден — 48 кГц, пик 26627), но звук НЕ выходил; при этом speechSynthesis
//! (SAPI) в том же окне звучал. Вывод: элемент WebView2 отдаёт тишину —
//! играем WAV напрямую через WASAPI (rodio), с регулировкой громкости
//! (шёпот/ночной шёпот) и возможностью прервать (stopSpeaking → stop_wav).

use base64::Engine as _;
use std::io::Cursor;
use std::sync::{Arc, Mutex};

use rodio::{Decoder, OutputStream, Sink};

use crate::{tr, trf};

static SINK: Mutex<Option<Arc<Sink>>> = Mutex::new(None);

/// Синхронно проиграть WAV из data:audio/wav;base64,... с громкостью 0..1.
/// Возвращает после окончания (или после stop_wav).
#[tauri::command]
pub async fn play_wav_data(data_url: String, volume: f32) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let b64 = data_url
            .split_once(',')
            .map(|(_, b)| b)
            .ok_or(tr!("в data URL нет данных", "no data in the data URL"))?;
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(b64.trim())
            .map_err(|e| trf!("wav base64: {e}", "wav base64: {e}"))?;
        let (_stream, handle) =
            OutputStream::try_default().map_err(|e| trf!("аудиоустройство: {e}", "audio device: {e}"))?;
        let sink = Sink::try_new(&handle).map_err(|e| trf!("аудиоканал: {e}", "audio channel: {e}"))?;
        let source =
            Decoder::new_wav(Cursor::new(bytes)).map_err(|e| trf!("декодирование wav: {e}", "wav decoding: {e}"))?;
        sink.append(source);
        sink.set_volume(volume.clamp(0.0, 1.0));
        let sink = Arc::new(sink);
        if let Ok(mut g) = SINK.lock() {
            *g = Some(sink.clone());
        }
        // _stream живёт до конца функции — звук не обрывается посреди
        sink.sleep_until_end();
        if let Ok(mut g) = SINK.lock() {
            // стираем ссылку только если в SINK всё ещё НАШ sink: параллельное
            // воспроизведение успело перезаписать — его stop_wav должен работать
            let ours = g.as_ref().is_some_and(|cur| std::ptr::eq(Arc::as_ptr(cur), Arc::as_ptr(&sink)));
            if ours {
                *g = None;
            }
        }
        Ok(())
    })
    .await
    .map_err(|e| trf!("задача воспроизведения: {e}", "playback task: {e}"))?
}

/// Прервать текущее воспроизведение (stopSpeaking).
#[tauri::command]
pub fn stop_wav() -> Result<(), String> {
    if let Ok(g) = SINK.lock() {
        if let Some(s) = g.as_ref() {
            s.stop();
        }
    }
    Ok(())
}
