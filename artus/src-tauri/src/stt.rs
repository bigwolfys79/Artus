//! Распознавание речи: весь аудиотракт через whisper.cpp (локально, офлайн).
//! Микрофон захватывается cpal, ресемплируется в 16 кГц моно i16.
//! Два режима:
//!   • push-to-talk (stt_press_*) — запись зажатой кнопкой 🎙, расшифровка по отпусканию;
//!   • wake word «артус» (stt_start) — непрерывное слушание: буфер тишины/речи
//!     периодически расшифровывается, при слове-будильнике копится команда.

use serde_json::{json, Value};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};
use tauri::Emitter;

use crate::{tr, trf};
use crate::whisper;
use cpal::traits::{DeviceTrait, HostTrait, StreamTrait};

const WAKE_WORD: &str = "артус";
const MAX_COMMAND_WORDS: usize = 12;

/// Антиэхо-пауза: АРТУС сейчас говорит — расшифровку отключаем.
static PAUSED: AtomicBool = AtomicBool::new(false);
/// Приватный мьют (Ctrl+Alt+M): не слушать вообще, barge-in тоже отключён.
static MUTED: AtomicBool = AtomicBool::new(false);
/// Перебивание голосом во время ответа (barge-in).
static BARGE: AtomicBool = AtomicBool::new(true);

/// Эпоха сессии распознавания. Инкремент при каждом stt_stop/dictation_stop:
/// поток, вернувшийся из блокирующего transcribe (до 300 с) после остановки,
/// сравнивает эпоху и молча выходит — не печатает текст в чужое окно и не
/// излучает «команды из прошлого».
static SESSION: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);

pub fn session() -> u64 {
    SESSION.load(Ordering::Relaxed)
}

pub fn bump_session() {
    SESSION.fetch_add(1, Ordering::Relaxed);
}

/// Антиэхо-пауза (АРТУС говорит).
pub fn paused() -> bool {
    PAUSED.load(Ordering::Relaxed)
}

/// Приватный мьют (Ctrl+Alt+M).
pub fn muted() -> bool {
    MUTED.load(Ordering::Relaxed)
}

// ── Захват микрофона: cpal → моно → ресемплинг в 16 кГц i16 ─────────────────

/// cpal::Stream не Send — а живёт в static-обёртке. Потоков к нему не даём,
/// только держим и дропаем, так что Send безопасен.
/// Внутри — сам поток захвата (держит микрофон и канал сэмплов).
pub struct MicStream(#[allow(dead_code)] cpal::Stream);
unsafe impl Send for MicStream {}

pub fn build_mic_stream(
    app: &tauri::AppHandle,
    device_name: Option<&str>,
    tx: mpsc::SyncSender<Vec<i16>>,
) -> Result<MicStream, String> {
    let device = find_input_device(device_name)?;
    let cfg = device
        .default_input_config()
        .map_err(|e| trf!("микрофон недоступен: {e}", "microphone is not available: {e}"))?;
    let native_rate = cfg.sample_rate().0 as f32;
    let channels = cfg.channels() as usize;
    // ошибки потока (микрофон исчез посреди записи) — не глотаем в stderr,
    // а сообщаем наверх: UI покажет проблему и сможет пересоздать поток
    let err_app = app.clone();
    let on_err = move |err| {
        let _ = tauri::Emitter::emit(
            &err_app,
            "stt",
            json!({"type": "error", "message": trf!("микрофон: {err}", "microphone: {err}")}),
        );
    };
    let err_app2 = app.clone();
    let on_err2 = move |err| {
        let _ = tauri::Emitter::emit(
            &err_app2,
            "stt",
            json!({"type": "error", "message": trf!("микрофон: {err}", "microphone: {err}")}),
        );
    };

    let stream = match cfg.sample_format() {
        cpal::SampleFormat::F32 => device.build_input_stream(
            &cfg.into(),
            move |data: &[f32], _| push_resampled(data, native_rate, channels, &tx),
            on_err,
            None,
        ),
        cpal::SampleFormat::I16 => device.build_input_stream(
            &cfg.into(),
            move |data: &[i16], _| {
                let f: Vec<f32> = data.iter().map(|&s| s as f32 / 32768.0).collect();
                push_resampled(&f, native_rate, channels, &tx);
            },
            on_err2,
            None,
        ),
        fmt => return Err(trf!("неподдерживаемый формат микрофона: {fmt:?}", "unsupported microphone format: {fmt:?}")),
    }
    .map_err(|e| trf!("микрофон занят другой программой: {e}", "the microphone is in use by another program: {e}"))?;
    // без play() поток создаётся, но не доставляет ни одного сэмпла (cpal 0.15)
    stream
        .play()
        .map_err(|e| trf!("не удалось запустить захват микрофона: {e}", "failed to start microphone capture: {e}"))?;
    Ok(MicStream(stream))
}

/// Список микрофонов системы (для выбора в настройках).
#[tauri::command]
pub async fn stt_devices() -> Vec<String> {
    tokio::task::spawn_blocking(|| {
        cpal::default_host()
            .input_devices()
            .into_iter()
            .flatten()
            .filter_map(|d| d.name().ok())
            .collect()
    })
    .await
    .unwrap_or_default()
}

/// Выбрать устройство ввода по имени; None/пусто — системный по умолчанию.
fn find_input_device(name: Option<&str>) -> Result<cpal::Device, String> {
    let host = cpal::default_host();
    if let Some(n) = name.filter(|s| !s.trim().is_empty()) {
        for d in host.input_devices().map_err(|e| trf!("устройства ввода: {e}", "input devices: {e}"))? {
            if d.name().map(|dn| dn == n).unwrap_or(false) {
                return Ok(d);
            }
        }
    }
    host.default_input_device().ok_or_else(|| tr!("Микрофон не найден", "Microphone not found").into())
}

/// Пик уровня микрофона за 1.5 секунды (0–100%) — проверка «слышно ли меня».
#[tauri::command]
pub async fn stt_test(device: Option<String>) -> Result<u8, String> {
    tokio::task::spawn_blocking(move || test_mic(device.as_deref()))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// RMS окна (для диктовки и пульта).
pub fn rms(buf: &[i16]) -> f32 {
    if buf.is_empty() {
        return 0.0;
    }
    let sum: f64 = buf.iter().map(|&s| (s as f64 / 32768.0).powi(2)).sum();
    (sum / buf.len() as f64).sqrt() as f32
}

fn test_mic(name: Option<&str>) -> Result<u8, String> {
    use cpal::traits::DeviceTrait;
    let device = find_input_device(name)?;
    let cfg = device
        .default_input_config()
        .map_err(|e| trf!("микрофон недоступен: {e}", "microphone is not available: {e}"))?;
    let (tx, rx) = mpsc::channel::<f32>();

    let err = |e| eprintln!("mic test: {e}");
    let stream = match cfg.sample_format() {
        cpal::SampleFormat::F32 => device.build_input_stream(
            &cfg.into(),
            move |data: &[f32], _| {
                for &s in data {
                    let _ = tx.send(s);
                }
            },
            err,
            None,
        ),
        cpal::SampleFormat::I16 => device.build_input_stream(
            &cfg.into(),
            move |data: &[i16], _| {
                for &s in data {
                    let _ = tx.send(s as f32 / 32768.0);
                }
            },
            err,
            None,
        ),
        fmt => return Err(trf!("неподдерживаемый формат: {fmt:?}", "unsupported format: {fmt:?}")),
    }
    .map_err(|e| trf!("микрофон занят: {e}", "microphone is busy: {e}"))?;
    stream
        .play()
        .map_err(|e| trf!("не удалось запустить захват: {e}", "failed to start capture: {e}"))?;

    let start = Instant::now();
    let mut peak: f32 = 0.0;
    while start.elapsed() < Duration::from_millis(1500) {
        match rx.recv_timeout(Duration::from_millis(100)) {
            Ok(s) => peak = peak.max(s.abs()),
            Err(mpsc::RecvTimeoutError::Timeout) => continue,
            Err(_) => break,
        }
    }
    drop(stream);
    Ok(((peak * 100.0).min(100.0)) as u8)
}

// ── Barge-in: перебивание голосом во время ответа ────────────────────────────
// Детект по СЫРОМУ сигналу до AGC: AGC подтягивает любой звук (включая эхо
// озвучки) к одному уровню — после него голос пользователя от эха отличить
// нельзя. Порог выше обычного: перебивать надо «громким голосом», чтобы эхо
// колонок не прерывало АРТУСА самому себе.
const BARGE_RMS: f32 = 0.12; // громкая речь вблизи микрофона
const BARGE_HOLD_MS: f64 = 500.0; // сколько держится громкость до срабатывания
const BARGE_COOLDOWN_MS: f64 = 4000.0; // пауза между срабатываниями

/// Маркер barge-in в аудиоканале: i16::MIN недостижим для AGC (кламп до
/// ±32767), одноэлементный чанк нереален для обычного аудио.
const BARGE_MARKER: i16 = i16::MIN;

fn now_ms() -> f64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as f64)
        .unwrap_or(0.0)
}

/// Ресемплинг native → 16 кГц моно i16.
/// `channels` — каналы входа (стерео интерливнуто: L,R,L,R…), кадры усредняются
/// в моно ДО ресемплинга, иначе речь ускоряется ×2. При прореживании усредняем
/// окно из ceil(step) сэмплов (анти-алиасинг), иначе ВЧ-шум зеркалится в речь.
/// Плюс простое AGC: тихие источники подтягиваются к ~45% пика.
fn push_resampled(
    data: &[f32],
    native_rate: f32,
    channels: usize,
    tx: &mpsc::SyncSender<Vec<i16>>,
) {
    thread_local! {
        static FRAC: std::cell::Cell<f32> = const { std::cell::Cell::new(0.0) };
        static HIST: std::cell::RefCell<Vec<f32>> = const { std::cell::RefCell::new(Vec::new()) };
        static PEAK: std::cell::Cell<f32> = const { std::cell::Cell::new(0.0) };
        static GAIN: std::cell::Cell<f32> = const { std::cell::Cell::new(1.0) };
        // копилка непрерывной громкости для barge-in (unix ms начала)
        static BARGE_SINCE: std::cell::Cell<f64> = const { std::cell::Cell::new(0.0) };
        static BARGE_COOLDOWN: std::cell::Cell<f64> = const { std::cell::Cell::new(0.0) };
    }
    // RMS сырого входа — до AGC и ресемплинга
    let raw_rms = {
        let sum: f64 = data.iter().map(|&s| (s as f64) * (s as f64)).sum();
        (sum / data.len().max(1) as f64).sqrt() as f32
    };
    if MUTED.load(Ordering::Relaxed) {
        BARGE_SINCE.with(|s| s.set(0.0));
        return; // приватный мьют: не слышим ничего, перебивание тоже отключено
    }
    if PAUSED.load(Ordering::Relaxed) {
        // антиэхо: аудио не расшифровываем, но следим за громким голосом
        let now = now_ms();
        BARGE_SINCE.with(|s| {
            if raw_rms >= BARGE_RMS {
                if s.get() == 0.0 {
                    s.set(now);
                }
            } else {
                s.set(0.0); // тишина/эхо озвучки — копилка сбрасывается
            }
        });
        let loud_for = BARGE_SINCE.with(|s| if s.get() > 0.0 { now - s.get() } else { 0.0 });
        let cooled = BARGE_COOLDOWN.with(|c| now >= c.get());
        if BARGE.load(Ordering::Relaxed) && cooled && loud_for >= BARGE_HOLD_MS {
            BARGE_COOLDOWN.with(|c| c.set(now + BARGE_COOLDOWN_MS));
            BARGE_SINCE.with(|s| s.set(0.0));
            let _ = tx.try_send(vec![BARGE_MARKER]); // wake-поток прервёт озвучку через фронт
        }
        return;
    }
    BARGE_SINCE.with(|s| s.set(0.0));
    const TARGET: f32 = 16000.0;
    let ch = channels.max(1);
    FRAC.with(|frac| {
        HIST.with(|hist_c| {
        PEAK.with(|peak_c| {
        GAIN.with(|gain_c| {
            let step = native_rate / TARGET;
            let taps = (step.ceil() as usize).clamp(1, 8);
            let mut hist = hist_c.borrow_mut();
            if hist.len() != taps {
                hist.clear();
                hist.resize(taps, 0.0);
            }
            let mut pos = frac.get();
            let mut out: Vec<i16> = Vec::with_capacity(data.len() / ch + 64);
            for frame in data.chunks(ch) {
                let s = frame.iter().sum::<f32>() / frame.len() as f32;
                hist.remove(0);
                hist.push(s);
                while pos < 1.0 {
                    let v = hist.iter().sum::<f32>() / hist.len() as f32;
                    // AGC: скользящий пик с медленным спадом + сглаженное усиление
                    let peak = v.abs().max(peak_c.get() * 0.9999).max(1e-4);
                    peak_c.set(peak);
                    let want = (0.45 / peak).clamp(1.0, 12.0);
                    let g = gain_c.get() + (want - gain_c.get()) * 0.002;
                    gain_c.set(g);
                    out.push(((v * g).clamp(-1.0, 1.0) * 32767.0) as i16);
                    pos += step;
                }
                pos -= 1.0;
            }
            frac.set(pos);
            if !out.is_empty() {
                // bounded-канал: если потребитель заблокирован в transcribe,
                // дропаем хвост, а не копим неограниченную очередь в памяти
                let _ = tx.try_send(out);
            }
        })})})
    });
}

// ── Push-to-talk: запись зажатой кнопкой 🎙 → whisper ───────────────────────

struct PressSession {
    _stream: MicStream,
    done_rx: mpsc::Receiver<Result<String, String>>,
}

static PRESS: Mutex<Option<PressSession>> = Mutex::new(None);

/// Поток сбора сэмплов одной фразы: копит буфер, после закрытия канала
/// отдаёт управление — расшифровка через whisper.
fn press_thread(
    app: tauri::AppHandle,
    model: String,
    gpu: bool,
    audio_rx: mpsc::Receiver<Vec<i16>>,
    done_tx: mpsc::Sender<Result<String, String>>,
) {
    let mut buf: Vec<i16> = Vec::new();
    const MAX_BUF: usize = 16000 * 120; // 2 минуты: длиннее всё равно не нужно
    loop {
        match audio_rx.recv() {
            Ok(chunk) => {
                // маркер barge-in не аудио — в расшифровку не попадает
                if chunk.len() == 1 && chunk[0] == BARGE_MARKER {
                    continue;
                }
                buf.extend_from_slice(&chunk);
                if buf.len() > MAX_BUF {
                    buf.drain(..buf.len() - MAX_BUF);
                }
            }
            Err(_) => break, // запись остановлена — канал сэмплов закрыт
        }
    }
    let result = whisper::transcribe(&app, &model, gpu, &buf);
    let _ = done_tx.send(result);
}

/// Начать запись голосового ввода. Whisper-сервер поднимается параллельно,
/// пока пользователь говорит.
#[tauri::command]
pub async fn stt_press_start(
    app: tauri::AppHandle,
    device: Option<String>,
    model: Option<String>,
    gpu: Option<bool>,
) -> Result<(), String> {
    let model = model.unwrap_or_else(|| "small".into());
    let gpu = gpu.unwrap_or(false);
    if PRESS.lock().map(|p| p.is_some()).unwrap_or(false) {
        return Ok(()); // уже пишем
    }
    // микрофон один: гасим wake word (иначе два потока транскрайбят один вход)
    let _ = stt_stop();

    let (audio_tx, audio_rx) = mpsc::sync_channel::<Vec<i16>>(256);
    let (done_tx, done_rx) = mpsc::channel();
    // перечисление устройств (COM/WASAPI) — не в async-контексте
    let dev = device.clone();
    let sb_app = app.clone();
    let stream = tokio::task::spawn_blocking(move || build_mic_stream(&sb_app, dev.as_deref(), audio_tx))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))??;

    // сервер грузим в фоне — к моменту отпускания кнопки обычно готов
    let bg_app = app.clone();
    let bg_model = model.clone();
    std::thread::spawn(move || {
        let _ = whisper::ensure_server(&bg_app, &bg_model, gpu);
    });

    std::thread::spawn(move || press_thread(app, model, gpu, audio_rx, done_tx));

    // повторная проверка: пока строили поток, кто-то мог начать запись раньше
    let mut press = PRESS.lock().map_err(|_| tr!("запись занята", "recording is in progress"))?;
    if press.is_some() {
        drop(stream);
        return Ok(());
    }
    *press = Some(PressSession { _stream: stream, done_rx });
    Ok(())
}

/// Остановить запись и расшифровать. Возвращает текст (может быть пустым).
#[tauri::command]
pub async fn stt_press_stop() -> Result<String, String> {
    let session = PRESS.lock().map_err(|_| tr!("запись занята", "recording is in progress"))?.take();
    let Some(s) = session else {
        return Ok(String::new()); // запись не велась
    };
    drop(s._stream); // закрывает микрофон и канал — поток отдаст буфер
    // recv_timeout блокирует до 5 минут: без spawn_blocking он держал бы
    // tokio-воркер, деградируя весь пул async-команд Tauri
    tokio::task::spawn_blocking(move || {
        s.done_rx
            .recv_timeout(Duration::from_secs(300))
            .unwrap_or_else(|_| Err(tr!("не дождался результата распознавания", "timed out waiting for the transcription result").into()))
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

pub fn stt_running() -> bool {
    WAKE.lock().map(|w| w.is_some()).unwrap_or(false)
}

// ── Нечёткое сопоставление wake word ─────────────────────────────────────────

fn levenshtein(a: &[char], b: &[char]) -> usize {
    let (n, m) = (a.len(), b.len());
    let mut prev: Vec<usize> = (0..=m).collect();
    let mut cur = vec![0usize; m + 1];
    for i in 1..=n {
        cur[0] = i;
        for j in 1..=m {
            cur[j] = (prev[j] + 1)
                .min(cur[j - 1] + 1)
                .min(prev[j - 1] + usize::from(a[i - 1] != b[j - 1]));
        }
        std::mem::swap(&mut prev, &mut cur);
    }
    prev[m]
}

fn is_wake(token: &str) -> bool {
    let t: Vec<char> = token.chars().filter(|c| c.is_alphanumeric()).collect();
    let len = t.len();
    // ложный wake от радиоэфира дарил «armed» чужой речи (приёмка 16.11:
    // «утушь терайзер» — диктор после совпавшего в джингле токена), поэтому
    // коротким словам (3-4 буквы) хватит одной опечатки, длинным — двух
    let max_d = if len >= 5 { 2 } else { 1 };
    (4..=8).contains(&len) && levenshtein(&t, &WAKE_WORD.chars().collect::<Vec<_>>()) <= max_d
}

fn tokens(text: &str) -> Vec<String> {
    text.to_lowercase()
        .split_whitespace()
        .map(|s| s.trim_matches(|c: char| !c.is_alphanumeric()).to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

// ── Wake word: непрерывное слушание → whisper ────────────────────────────────

struct WakeEngine {
    _stream: MicStream,
}

static WAKE: Mutex<Option<WakeEngine>> = Mutex::new(None);

const IDLE_CHUNK: Duration = Duration::from_millis(2000); // окно расшифровки в простое
const ARMED_SILENCE: Duration = Duration::from_millis(1100); // тишина → команда готова
const ENERGY_GATE: f32 = 0.004; // абсолютный минимум речи

/// Громкость речи: выше постоянного фона (музыка/вентилятор) на заметный запас.
pub struct NoiseFloor {
    level: f32,
}

impl NoiseFloor {
    pub fn new() -> Self {
        Self { level: ENERGY_GATE }
    }
    /// Порог: фон ×2, но не ниже абсолютного минимума.
    pub fn speech_gate(&self) -> f32 {
        (self.level * 2.0).max(ENERGY_GATE)
    }
    /// Обновляем оценку фона только «тихими» окнами, чтобы речь его не задирала.
    pub fn observe(&mut self, level: f32) {
        if level < self.level * 1.5 {
            self.level = self.level * 0.9 + level * 0.1;
        }
        if self.level < ENERGY_GATE * 0.5 {
            self.level = ENERGY_GATE * 0.5;
        }
    }
}

fn wake_thread(
    app: tauri::AppHandle,
    model: String,
    gpu: bool,
    vad_on: bool,
    engine: String,
    audio_rx: mpsc::Receiver<Vec<i16>>,
) {
    let epoch = session();
    let mut armed = false;
    let mut buf: Vec<i16> = Vec::new(); // 16 кГц моно
    let mut last_voice = Instant::now();
    let mut floor = NoiseFloor::new();
    let mut last_err_emit = Instant::now() - Duration::from_secs(60);
    const MAX_BUF: usize = 16000 * 20; // 20 с — защита от роста при занятом транскрайбе

    // Этап 41: Silero VAD — отделение речи от музыки/вентилятора/тишины.
    // Не загрузился (нет dll/модели/сети) — тихо работаем как раньше.
    // Живёт только в этом потоке (flush — то же замыкание) — без Mutex.
    // Этап 42: GigaAM-v2/Multilingual — альтернативные движки распознавания.
    // Не загрузились (модель ещё качается/нет сети) — фолбэк на whisper.
    let mut gigaam: Option<crate::gigaam::Gigaam> = if engine.starts_with("gigaam") {
        match crate::gigaam::Gigaam::load(&app, &engine) {
            Ok(v) => Some(v),
            Err(_) => None
        }
    } else {
        None
    };

    let mut vad: Option<crate::vad::SileroVad> = if vad_on {
        match crate::vad::SileroVad::load(&app) {
            Ok(v) => Some(v),
            Err(_) => None
        }
    } else {
        None
    };

    let mut flush = move |buf: &mut Vec<i16>, armed: &mut bool, app: &tauri::AppHandle| -> bool {
        // true — буфер отработан
        if buf.is_empty() {
            return true;
        }
        let level = rms(buf);
        floor.observe(level);
        let loud = level >= floor.speech_gate();
        let text = if loud {
            // VAD: только речевые куски идут в whisper; меньше 0.33 с речи —
            // шум/музыка, расшифровывать нечего (иначе whisper галлюцинирует)
            let pcm: Vec<i16> = match vad.as_mut() {
                Some(v) => {
                    let p = v.trim(buf, 0.55);
                    if p.len() >= 16000 / 3 {
                        p
                    } else {
                        buf.clear();
                        return true;
                    }
                }
                None => buf.clone(),
            };
            let res = match gigaam.as_mut() {
                Some(g) => g.transcribe(&pcm),
                None => whisper::transcribe(app, &model, gpu, &pcm),
            };
            match res {
                Ok(t) => {
                    // пока мы были в блокирующем transcribe, сессию могли
                    // остановить: не излучаем «команду из прошлого»
                    if epoch != session() {
                        buf.clear();
                        return true;
                    }
                    t
                }
                Err(e) => {
                    // ошибка до готовности сервера не должна терять уже сказанное:
                    // буфер до 15 с копим и ретраим, ошибки — не чаще раза в 10 с
                    if buf.len() <= 16000 * 15 {
                        return false;
                    }
                    buf.clear();
                    if last_err_emit.elapsed() > Duration::from_secs(10) {
                        last_err_emit = Instant::now();
                        let _ = app.emit("stt", json!({"type": "error", "message": format!("whisper: {e}")}));
                    }
                    return true;
                }
            }
        } else {
            buf.clear();
            return true;
        };
        // «[музыка]», «*звук тканей*» — звуковые метки whisper, не речь
        if !text.starts_with('[') && !text.starts_with('*') && !text.starts_with('(') {
            let toks = tokens(&text);
            if !toks.is_empty() {
                if !*armed {
                    if let Some(pos) = toks.iter().position(|t| is_wake(t)) {
                        *armed = true;
                        let _ = app.emit("stt", json!({"type": "wake"}));
                        // команда могла прозвучать в том же дыхании: «артус который час»
                        let cmd: Vec<String> =
                            toks[pos + 1..].iter().filter(|t| !is_wake(t)).cloned().collect();
                        if !cmd.is_empty() {
                            let _ = app.emit("stt", json!({"type": "command", "text": cmd.join(" ")}));
                            *armed = false;
                        }
                    } else {
                    }
                } else {
                    let cmd: Vec<String> = toks.iter().filter(|t| !is_wake(t)).cloned().collect();
                    if !cmd.is_empty() {
                        let text = cmd[..cmd.len().min(MAX_COMMAND_WORDS)].join(" ");
                        *armed = false;
                        let _ = app.emit("stt", json!({"type": "command", "text": text}));
                    }
                }
            }
        }
        // ОБЯЗАТЕЛЬНО опустошаем буфер во всех путях — иначе тот же кусок
        // аудио расшифруется заново и команда уйдёт по кругу
        buf.clear();
        true
    };

    loop {
        let paused = PAUSED.load(Ordering::Relaxed) || MUTED.load(Ordering::Relaxed);
        match audio_rx.recv_timeout(Duration::from_millis(100)) {
            Ok(chunk) => {
                // маркер barge-in из колбэка микрофона: пользователь заговорил
                // громче озвучки — глушим озвучку и переходим в режим команды
                if chunk.len() == 1 && chunk[0] == BARGE_MARKER {
                    if !MUTED.load(Ordering::Relaxed) {
                        armed = true;
                        last_voice = Instant::now();
                        let _ = app.emit("stt", json!({"type": "bargein"}));
                    }
                } else if !paused {
                    if rms(&chunk) > ENERGY_GATE {
                        last_voice = Instant::now();
                    }
                    buf.extend_from_slice(&chunk);
                    if buf.len() > MAX_BUF {
                        buf.drain(..buf.len() - MAX_BUF);
                    }
                }
            }
            Err(mpsc::RecvTimeoutError::Timeout) => {}
            Err(mpsc::RecvTimeoutError::Disconnected) => break,
        }

        if paused {
            buf.clear();
            continue;
        }

        let buf_secs = buf.len() as f32 / 16000.0;
        if !armed {
            // в простое расшифровываем окно целиком — ищем «артус»
            if buf_secs >= IDLE_CHUNK.as_secs_f32() && !flush(&mut buf, &mut armed, &app) {
                // сервер не готов — ретраим раз в секунду, не спамя запросами
                std::thread::sleep(Duration::from_millis(1000));
            }
        } else {
            // ложный wake (токен из радиоэфира) не должен держать «armed» вечно:
            // 10 с без голоса — выходим из режима команды (иначе потом ЧУЖАЯ
            // речь — радио, собеседник — уходит в чат как команда)
            if last_voice.elapsed() > Duration::from_secs(10) {
                armed = false;
                buf.clear();
            }
            // команда копится: тишина ≥1.1 с или буфер переполнился → расшифровка
            if (buf_secs > 0.3 && last_voice.elapsed() > ARMED_SILENCE) || buf_secs > 12.0 {
                if !flush(&mut buf, &mut armed, &app) {
                    std::thread::sleep(Duration::from_millis(1000));
                }
            }
        }
    }
}

// ── Публичные команды ────────────────────────────────────────────────────────

#[tauri::command]
pub async fn stt_start(
    app: tauri::AppHandle,
    device: Option<String>,
    model: Option<String>,
    gpu: Option<bool>,
    vad: Option<bool>,
    engine: Option<String>,
) -> Result<(), String> {
    let model = model.unwrap_or_else(|| "small".into());
    let gpu = gpu.unwrap_or(false);
    let vad_on = vad.unwrap_or(false);
    let engine = engine.unwrap_or_else(|| "whisper".into());
    if WAKE.lock().map(|w| w.is_some()).unwrap_or(false) {
        return Ok(()); // уже работает
    }

    let (audio_tx, audio_rx) = mpsc::sync_channel::<Vec<i16>>(256);
    // копия канала для пульта с телефона — ДО передачи sender'а в микрофонный поток
    let tx_for_sink = audio_tx.clone();
    // перечисление устройств (COM/WASAPI) — не в async-контексте
    let sb_app = app.clone();
    let stream = tokio::task::spawn_blocking(move || build_mic_stream(&sb_app, device.as_deref(), audio_tx))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))??;

    // поднимаем whisper-сервер в фоне: модель грузится один раз.
    // GigaAM whisper-серверу не нужен — не жжём память попусту.
    if !engine.starts_with("gigaam") {
        let bg_app = app.clone();
        let bg_model = model.clone();
        std::thread::spawn(move || {
            if let Err(e) = whisper::ensure_server(&bg_app, &bg_model, gpu) {
                let _ = tauri::Emitter::emit(&bg_app, "stt", json!({"type": "error", "message": e}));
            }
        });
    } else if !crate::gigaam::ready(&app, &engine) {
        // модель GigaAM ещё не скачана — качаем в фоне (236 МБ);
        // пока идёт скачивание, wake-поток отвечает whisper'ом
        let dl_app = app.clone();
        let dl_engine = engine.clone();
        std::thread::spawn(move || {
            if let Err(e) = crate::gigaam::ensure(&dl_app, &dl_engine) {
                let _ = tauri::Emitter::emit(&dl_app, "stt", json!({"type": "error", "message": e}));
            } else {
                let _ = tauri::Emitter::emit(&dl_app, "stt", json!({"type": "gigaam-ready"}));
            }
        });
    }

    // VAD: dll и модель качаются при первом включении (2 МБ + 28 МБ) —
    // до wake-потока, чтобы он стартовал с готовой инфраструктурой
    if vad_on && !crate::vad::ready(&app) {
        let dl_app = app.clone();
        let ok = tokio::task::spawn_blocking(move || crate::vad::ensure(&dl_app))
            .await
            .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"));
        if let Err(e) = ok {
            let _ = tauri::Emitter::emit(&app, "stt", json!({"type": "vad-off", "message": e}));
        }
    }

    let handle_app = app.clone();
    std::thread::spawn(move || wake_thread(handle_app, model, gpu, vad_on, engine, audio_rx));

    // повторная проверка: пока строили поток, кто-то мог запустить движок раньше
    let mut wake = WAKE.lock().map_err(|_| tr!("движок занят", "engine is busy"))?;
    if wake.is_some() {
        drop(stream);
        return Ok(());
    }
    *wake = Some(WakeEngine { _stream: stream });
    // пульт с телефона шлёт аудио через собственную копию канала (remote.rs)
    crate::remote::set_audio_sink(Some(tx_for_sink));
    PAUSED.store(false, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub fn stt_stop() -> Result<(), String> {
    let mut wake = WAKE.lock().map_err(|_| tr!("движок занят", "engine is busy"))?;
    // Drop закрывает микрофон и канал сэмплов — поток завершится сам
    *wake = None;
    // новая эпоха: поток, висящий в transcribe, по возвращении молча выйдет
    bump_session();
    crate::remote::set_audio_sink(None);
    Ok(())
}

#[tauri::command]
pub fn stt_set_paused(paused: bool) -> Result<(), String> {
    PAUSED.store(paused, Ordering::Relaxed);
    Ok(())
}

/// Включить/выключить перебивание голосом во время ответа (настройка).
#[tauri::command]
pub fn stt_set_barge(enabled: bool) -> Result<(), String> {
    BARGE.store(enabled, Ordering::Relaxed);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn levenshtein_basics() {
        assert_eq!(levenshtein(&[], &[]), 0);
        assert_eq!(levenshtein(&['к', 'о', 'т'], &[]), 3);
        assert_eq!(levenshtein(&['к', 'о', 'т'], &['к', 'о', 'т']), 0);
        assert_eq!(levenshtein(&['к', 'о', 'т'], &['к', 'о', 'д']), 1);
    }

    #[test]
    fn is_wake_accepts_word_and_typos() {
        assert!(is_wake("артус"));
        assert!(is_wake("Артус")); // регистр не важен
        assert!(is_wake("артум")); // одна ошибка whisper
        assert!(is_wake("артусс")); // одна лишняя буква
    }

    #[test]
    fn is_wake_rejects_other_words() {
        assert!(!is_wake("привет"));
        assert!(!is_wake("ар")); // слишком коротко
        assert!(!is_wake("артусоведение")); // слишком длинно
        assert!(!is_wake("джарвис")); // чужой будильник
    }
}

#[tauri::command]
pub fn stt_status(app: tauri::AppHandle) -> Value {
    let base = crate::util::data_dir(&app).join("whisper");
    json!({
        "exe": base.join("Release").join("whisper-server.exe").exists(),
        "model": whisper::any_model_downloaded(&app),
        "running": stt_running(),
    })
}

/// Ctrl+Alt+M: приватный мьют (отдельный флаг — антиэхо-пауза не должна
/// отключать перебивание, а мьют отключает всё). Возвращает новое состояние.
pub fn toggle_muted(app: &tauri::AppHandle) -> bool {
    if !stt_running() {
        return false;
    }
    let muted = !MUTED.load(Ordering::Relaxed);
    MUTED.store(muted, Ordering::Relaxed);
    let _ = app.emit("stt", json!({"type": "muted", "muted": muted}));
    muted
}
