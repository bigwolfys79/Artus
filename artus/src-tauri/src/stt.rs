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
    device_name: Option<&str>,
    tx: mpsc::Sender<Vec<i16>>,
) -> Result<MicStream, String> {
    let device = find_input_device(device_name)?;
    let cfg = device
        .default_input_config()
        .map_err(|e| format!("микрофон недоступен: {e}"))?;
    let native_rate = cfg.sample_rate().0 as f32;
    let channels = cfg.channels() as usize;

    let stream = match cfg.sample_format() {
        cpal::SampleFormat::F32 => device.build_input_stream(
            &cfg.into(),
            move |data: &[f32], _| push_resampled(data, native_rate, channels, &tx),
            |err| eprintln!("mic: {err}"),
            None,
        ),
        cpal::SampleFormat::I16 => device.build_input_stream(
            &cfg.into(),
            move |data: &[i16], _| {
                let f: Vec<f32> = data.iter().map(|&s| s as f32 / 32768.0).collect();
                push_resampled(&f, native_rate, channels, &tx);
            },
            |err| eprintln!("mic: {err}"),
            None,
        ),
        fmt => return Err(format!("неподдерживаемый формат микрофона: {fmt:?}")),
    }
    .map_err(|e| format!("микрофон занят другой программой: {e}"))?;
    // без play() поток создаётся, но не доставляет ни одного сэмпла (cpal 0.15)
    stream
        .play()
        .map_err(|e| format!("не удалось запустить захват микрофона: {e}"))?;
    Ok(MicStream(stream))
}

/// Список микрофонов системы (для выбора в настройках).
#[tauri::command]
pub fn stt_devices() -> Vec<String> {
    cpal::default_host()
        .input_devices()
        .into_iter()
        .flatten()
        .filter_map(|d| d.name().ok())
        .collect()
}

/// Выбрать устройство ввода по имени; None/пусто — системный по умолчанию.
fn find_input_device(name: Option<&str>) -> Result<cpal::Device, String> {
    let host = cpal::default_host();
    if let Some(n) = name.filter(|s| !s.trim().is_empty()) {
        for d in host.input_devices().map_err(|e| format!("устройства ввода: {e}"))? {
            if d.name().map(|dn| dn == n).unwrap_or(false) {
                return Ok(d);
            }
        }
    }
    host.default_input_device().ok_or_else(|| "Микрофон не найден".into())
}

/// Пик уровня микрофона за 1.5 секунды (0–100%) — проверка «слышно ли меня».
#[tauri::command]
pub async fn stt_test(device: Option<String>) -> Result<u8, String> {
    tokio::task::spawn_blocking(move || test_mic(device.as_deref()))
        .await
        .map_err(|e| format!("задача отменена: {e}"))?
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
        .map_err(|e| format!("микрофон недоступен: {e}"))?;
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
        fmt => return Err(format!("неподдерживаемый формат: {fmt:?}")),
    }
    .map_err(|e| format!("микрофон занят: {e}"))?;
    stream
        .play()
        .map_err(|e| format!("не удалось запустить захват: {e}"))?;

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
    tx: &mpsc::Sender<Vec<i16>>,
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
            let _ = tx.send(vec![BARGE_MARKER]); // wake-поток прервёт озвучку через фронт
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
                let _ = tx.send(out);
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
    loop {
        match audio_rx.recv() {
            Ok(chunk) => {
                // маркер barge-in не аудио — в расшифровку не попадает
                if chunk.len() == 1 && chunk[0] == BARGE_MARKER {
                    continue;
                }
                buf.extend_from_slice(&chunk);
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
    let mut press = PRESS.lock().map_err(|_| "запись занята")?;
    if press.is_some() {
        return Ok(()); // уже пишем
    }

    let (audio_tx, audio_rx) = mpsc::channel::<Vec<i16>>();
    let (done_tx, done_rx) = mpsc::channel();
    let stream = build_mic_stream(device.as_deref(), audio_tx)?;

    // сервер грузим в фоне — к моменту отпускания кнопки обычно готов
    let bg_app = app.clone();
    let bg_model = model.clone();
    std::thread::spawn(move || {
        let _ = whisper::ensure_server(&bg_app, &bg_model, gpu);
    });

    std::thread::spawn(move || press_thread(app, model, gpu, audio_rx, done_tx));

    *press = Some(PressSession { _stream: stream, done_rx });
    Ok(())
}

/// Остановить запись и расшифровать. Возвращает текст (может быть пустым).
#[tauri::command]
pub async fn stt_press_stop() -> Result<String, String> {
    let session = PRESS.lock().map_err(|_| "запись занята")?.take();
    let Some(s) = session else {
        return Ok(String::new()); // запись не велась
    };
    drop(s._stream); // закрывает микрофон и канал — поток отдаст буфер
    // recv_timeout блокирует до 5 минут: без spawn_blocking он держал бы
    // tokio-воркер, деградируя весь пул async-команд Tauri
    tokio::task::spawn_blocking(move || {
        s.done_rx
            .recv_timeout(Duration::from_secs(300))
            .unwrap_or_else(|_| Err("не дождался результата распознавания".into()))
    })
    .await
    .map_err(|e| format!("задача отменена: {e}"))?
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
    (3..=8).contains(&len) && levenshtein(&t, &WAKE_WORD.chars().collect::<Vec<_>>()) <= 2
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
    audio_rx: mpsc::Receiver<Vec<i16>>,
) {
    let mut armed = false;
    let mut buf: Vec<i16> = Vec::new(); // 16 кГц моно
    let mut last_voice = Instant::now();
    let mut floor = NoiseFloor::new();

    let mut flush = |buf: &mut Vec<i16>, armed: &mut bool, app: &tauri::AppHandle| -> bool {
        // true — буфер отработан
        if buf.is_empty() {
            return true;
        }
        let level = rms(buf);
        floor.observe(level);
        let loud = level >= floor.speech_gate();
        let text = if loud {
            match whisper::transcribe(app, &model, gpu, buf) {
                Ok(t) => t,
                Err(e) => {
                    let _ = app.emit("stt", json!({"type": "error", "message": format!("whisper: {e}")}));
                    buf.clear();
                    return true;
                }
            }
        } else {
            buf.clear();
            return true;
        };
        eprintln!("stt scan: armed={armed} rms={level:.4} gate={:.4} text={text:?}", floor.speech_gate());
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
            if buf_secs >= IDLE_CHUNK.as_secs_f32() {
                flush(&mut buf, &mut armed, &app);
            }
        } else {
            // команда копится: тишина ≥1.1 с или буфер переполнился → расшифровка
            if (buf_secs > 0.3 && last_voice.elapsed() > ARMED_SILENCE) || buf_secs > 12.0 {
                flush(&mut buf, &mut armed, &app);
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
) -> Result<(), String> {
    let model = model.unwrap_or_else(|| "small".into());
    let gpu = gpu.unwrap_or(false);
    let mut wake = WAKE.lock().map_err(|_| "движок занят")?;
    if wake.is_some() {
        return Ok(()); // уже работает
    }

    let (audio_tx, audio_rx) = mpsc::channel::<Vec<i16>>();
    // копия канала для пульта с телефона — ДО передачи sender'а в микрофонный поток
    let tx_for_sink = audio_tx.clone();
    let stream = build_mic_stream(device.as_deref(), audio_tx)?;

    // поднимаем whisper-сервер в фоне: модель грузится один раз
    let bg_app = app.clone();
    let bg_model = model.clone();
    std::thread::spawn(move || {
        if let Err(e) = whisper::ensure_server(&bg_app, &bg_model, gpu) {
            let _ = tauri::Emitter::emit(&bg_app, "stt", json!({"type": "error", "message": e}));
        }
    });

    let handle_app = app.clone();
    std::thread::spawn(move || wake_thread(handle_app, model, gpu, audio_rx));

    *wake = Some(WakeEngine { _stream: stream });
    // пульт с телефона шлёт аудио через собственную копию канала (remote.rs)
    crate::remote::set_audio_sink(Some(tx_for_sink));
    PAUSED.store(false, Ordering::Relaxed);
    Ok(())
}

#[tauri::command]
pub fn stt_stop() -> Result<(), String> {
    let mut wake = WAKE.lock().map_err(|_| "движок занят")?;
    // Drop закрывает микрофон и канал сэмплов — поток завершится сам
    *wake = None;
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

#[tauri::command]
pub fn stt_status(app: tauri::AppHandle) -> Value {
    let base = crate::util::data_dir(&app).join("whisper");
    json!({
        "exe": base.join("Release").join("whisper-server.exe").exists(),
        "model": base.join("ggml-small.bin").exists(),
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
