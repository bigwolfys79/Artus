//! GigaAM-v2 (СберDevices, MIT) — локальное распознавание русской речи
//! на ONNX Runtime (этап 42): альтернатива whisper, заметно качественнее
//! на русском. CTC-вариант: один ONNX (энкодер + CTC-голова), вход —
//! log-mel фичи [1,64,frames], выход log_probs [1,T',34] — токенайзер
//! ПОСИМВОЛЬНЫЙ (32 буквы + ▁ + <blk>), декодирование — argmax, collapse,
//! без blank.
//!
//! Фичи воспроизводят препроцессор onnx-asr (istupakov):
//! n_fft=400, win=400, hop=160 (10 мс), периодический Ханнинг,
//! reflect-pad ±200, power-спектр, 64 mel-фильтра HTK 0–8000 Гц без norm,
//! log(clip(1e-9..1e9)).
//!
//! Модель v2_ctc.int8.onnx (~236 МБ) качается из istupakov/gigaam-v2-onnx
//! при первом включении (как whisper-модели); без сети — ошибка, движок
//! не переключаем.

use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::value::Tensor;
use rustfft::{num_complex::Complex, FftPlanner};
use std::path::PathBuf;
use std::sync::Arc;
use tauri::AppHandle;

use crate::util::data_dir;
use crate::{tr, trf};
use crate::vad::ort_environment;

const SAMPLE_RATE: usize = 16_000;
const HOP: usize = 160;
const N_MELS: usize = 64;
const SUBSAMPLING: usize = 4;
const MIN_SPEECH: usize = 3_200; // < 0.2 с — нечего расшифровывать

/// Параметры варианта движка: v2-CTC (только русский) и Multilingual-CTC
/// (ru + en + kk + ky + uz, поколение v3 — другой препроцессор: n_fft 320,
/// БЕЗ reflect-паддинга, фильтры и окно в bfloat16, 71 токен с латиницей).
pub struct VariantCfg {
    pub id: &'static str,
    pub model_url: &'static str,
    pub vocab_url: &'static str,
    pub model_file: &'static str,
    pub vocab_file: &'static str,
    pub n_fft: usize,
    pub reflect_pad: bool,
    pub bf16: bool,
}

pub fn variant_cfg(variant: &str) -> VariantCfg {
    if variant == "gigaam-multi" {
        VariantCfg {
            id: "gigaam-multi",
            model_url: "https://huggingface.co/istupakov/gigaam-multilingual-ctc-onnx/resolve/main/multilingual_ctc.int8.onnx",
            vocab_url: "https://huggingface.co/istupakov/gigaam-multilingual-ctc-onnx/resolve/main/multilingual_vocab.txt",
            model_file: "multilingual_ctc.int8.onnx",
            vocab_file: "multilingual_vocab.txt",
            n_fft: 320,
            reflect_pad: false,
            bf16: true,
        }
    } else {
        VariantCfg {
            id: "gigaam",
            model_url: "https://huggingface.co/istupakov/gigaam-v2-onnx/resolve/main/v2_ctc.int8.onnx",
            vocab_url: "https://huggingface.co/istupakov/gigaam-v2-onnx/resolve/main/v2_vocab.txt",
            model_file: "v2_ctc.int8.onnx",
            vocab_file: "v2_vocab.txt",
            n_fft: 400,
            reflect_pad: true,
            bf16: false,
        }
    }
}

fn gigaam_dir(app: &AppHandle) -> PathBuf {
    data_dir(app).join("gigaam")
}

fn model_path(app: &AppHandle, cfg: &VariantCfg) -> PathBuf {
    gigaam_dir(app).join(cfg.model_file)
}

fn vocab_path(app: &AppHandle, cfg: &VariantCfg) -> PathBuf {
    gigaam_dir(app).join(cfg.vocab_file)
}

/// Модель + токенизатор варианта на месте?
pub fn ready(app: &AppHandle, variant: &str) -> bool {
    let cfg = variant_cfg(variant);
    model_path(app, &cfg).exists() && vocab_path(app, &cfg).exists()
}

/// Скачать модель и токенизатор варианта (stt_start / сохранение ⚙). Ошибка — строкой.
pub fn ensure(app: &AppHandle, variant: &str) -> Result<(), String> {
    let cfg = variant_cfg(variant);
    if ready(app, variant) {
        return Ok(());
    }
    std::fs::create_dir_all(gigaam_dir(app)).map_err(|e| trf!("каталог: {e}", "directory: {e}"))?;
    if !vocab_path(app, &cfg).exists() {
        crate::dl::download(cfg.vocab_url, &vocab_path(app, &cfg), &|_, _| {})
            .map_err(|e| trf!("токенизатор GigaAM: {e}", "GigaAM tokenizer: {e}"))?;
    }
    if !model_path(app, &cfg).exists() {
        crate::dl::download(cfg.model_url, &model_path(app, &cfg), &|got, total| {
            let _ = tauri::Emitter::emit(app, "stt-dl", serde_json::json!({ "id": cfg.id, "percent": if total > 0 { ((got * 100 / total) as u8).min(99) } else { 0 } }));
        })
        .map_err(|e| trf!("модель GigaAM: {e}", "GigaAM model: {e}"))?;
        let _ = tauri::Emitter::emit(app, "stt-dl", serde_json::json!({ "id": cfg.id, "percent": 100 }));
    }
    Ok(())
}

/// f32 → bfloat16 → f32 (round-to-nearest-even): v3-модели хранят фильтры
/// и окно в bf16 — воспроизводим квантование, чтобы числа сошлись с эталоном.
fn bf16_round(v: f32) -> f32 {
    let bits = v.to_bits();
    let bias = 0x7FFFu32 + ((bits >> 16) & 1);
    f32::from_bits((bits.wrapping_add(bias)) & 0xFFFF0000)
}

/// 64 mel-фильтра HTK-шкалы, 0–8000 Гц, без norm — точная формула
/// istupakov/onnx-asr (preprocessors/fbanks.py). n_freqs = n_fft/2+1.
fn melscale_fbanks(n_fft: usize, bf16: bool) -> Vec<f32> {
    fn hz_to_mel(freq: f64) -> f64 {
        2595.0 * (1.0 + freq / 700.0).log10()
    }
    fn mel_to_hz(mels: f64) -> f64 {
        700.0 * (10.0f64.powf(mels / 2595.0) - 1.0)
    }
    let n_freqs = n_fft / 2 + 1;
    let f_min = 0.0f64;
    let f_max = 8000.0f64;
    let all_freqs: Vec<f64> = (0..n_freqs).map(|i| i as f64 * (SAMPLE_RATE as f64 / 2.0) / (n_freqs - 1) as f64).collect();
    let m_min = hz_to_mel(f_min);
    let m_max = hz_to_mel(f_max);
    let m_pts: Vec<f64> = (0..N_MELS + 2)
        .map(|i| mel_to_hz(m_min + (m_max - m_min) * i as f64 / (N_MELS + 1) as f64))
        .collect();
    let mut fb = vec![0.0f32; N_MELS * n_freqs];
    for (m, row) in fb.chunks_mut(n_freqs).enumerate() {
        let lo = m_pts[m];
        let mid = m_pts[m + 1];
        let hi = m_pts[m + 2];
        for (f, freq) in all_freqs.iter().enumerate() {
            let up = (*freq - lo) / (mid - lo);
            let down = (hi - *freq) / (hi - mid);
            row[f] = up.min(down).max(0.0) as f32;
        }
    }
    if bf16 {
        fb.iter_mut().for_each(|v| *v = bf16_round(*v));
    }
    fb
}

/// Периодический Ханнинг: np.hanning(N+1)[:-1].
fn hann_periodic(n: usize, bf16: bool) -> Vec<f32> {
    let w: Vec<f32> = (0..n)
        .map(|i| 0.5 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / n as f64).cos())
        .map(|v| v as f32)
        .collect();
    if bf16 {
        w.iter().map(|v| bf16_round(*v)).collect()
    } else {
        w
    }
}

/// np.pad(mode="reflect"): отражение длиной pad без дублирования края.
fn reflect_pad(x: &[f32], pad: usize) -> Vec<f32> {
    let n = x.len();
    let mut out = Vec::with_capacity(n + 2 * pad);
    for i in (1..=pad).rev() {
        out.push(x[i.min(n - 1)]);
    }
    out.extend_from_slice(x);
    for i in 1..=pad {
        let idx = n - 1 - i;
        out.push(x[idx.max(0)]);
    }
    out
}

pub struct Gigaam {
    session: Session,
    planner: FftPlanner<f32>,
    n_fft: usize,
    reflect_pad: bool,
    window: Vec<f32>,
    fbanks: Vec<f32>,
    vocab: Vec<String>,
    blank: usize,
}

impl Gigaam {
    /// Загрузить движок варианта (модель и токенизатор должны быть скачаны —
    /// stt_start вызывает ensure ДО wake-потока).
    pub fn load(app: &AppHandle, variant: &str) -> Result<Self, String> {
        let cfg = variant_cfg(variant);
        if !ready(app, variant) {
            return Err(tr!(
                "GigaAM не готов: нет модели или токенизатора",
                "GigaAM is not ready: the model or tokenizer is missing"
            ));
        }
        let env = ort_environment(app)?;
        let session = Session::builder(&env)
            .map_err(|e| trf!("ort builder: {e}", "ort builder: {e}"))?
            .with_optimization_level(GraphOptimizationLevel::Level1)
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?
            .with_intra_threads(4)
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?
            .commit_from_file(model_path(app, &cfg))
            .map_err(|e| trf!("модель GigaAM: {e}", "GigaAM model: {e}"))?;
        let raw = std::fs::read_to_string(vocab_path(app, &cfg))
            .map_err(|e| trf!("токенизатор: {e}", "tokenizer: {e}"))?;
        let mut vocab = Vec::new();
        let mut blank = 0usize;
        for line in raw.lines() {
            let parts: Vec<&str> = line.trim_end().split(' ').collect();
            if parts.len() < 2 {
                continue;
            }
            let token = parts[0].replace('\u{2581}', " ");
            if token == "<blk>" {
                blank = vocab.len();
            }
            vocab.push(token);
        }
        if vocab.is_empty() {
            return Err(tr!("токенизатор GigaAM пуст", "GigaAM tokenizer is empty"));
        }
        Ok(Self {
            session,
            planner: FftPlanner::new(),
            n_fft: cfg.n_fft,
            reflect_pad: cfg.reflect_pad,
            window: hann_periodic(cfg.n_fft, cfg.bf16),
            fbanks: melscale_fbanks(cfg.n_fft, cfg.bf16),
            vocab,
            blank,
        })
    }

    /// Log-mel фичи [1,64,F] + длина (кадры) из 16 кГц i16 PCM.
    fn features(&mut self, pcm: &[i16]) -> (Vec<f32>, i64, usize) {
        let wave: Vec<f32> = pcm.iter().map(|s| *s as f32 / 32768.0).collect();
        // v2: reflect-pad ±200, кадры = len/hop+1; multi (v3): без паддинга,
        // кадры = (len-win)/hop+1 — только полные окна
        let frames = if self.reflect_pad {
            wave.len() / HOP + 1
        } else {
            (wave.len().saturating_sub(self.n_fft)) / HOP + 1
        };
        let padded = if self.reflect_pad {
            reflect_pad(&wave, self.n_fft / 2)
        } else {
            wave.clone()
        };
        let fft = self.planner.plan_fft_forward(self.n_fft);
        let mut mel_out = vec![0.0f32; N_MELS * frames];
        let mut buf: Vec<Complex<f32>> = vec![Complex::default(); self.n_fft];
        let n_bins = self.n_fft / 2 + 1;
        for t in 0..frames {
            let start = t * HOP;
            for (i, w) in self.window.iter().enumerate() {
                let s = padded.get(start + i).copied().unwrap_or(0.0);
                buf[i] = Complex::new(s * w, 0.0);
            }
            fft.process(&mut buf);
            // power-спектр → mel (64) → log
            let mut mel = [0.0f32; N_MELS];
            for (bin, c) in buf.iter().take(n_bins).enumerate() {
                let p = c.re * c.re + c.im * c.im;
                for (m, row) in self.fbanks.chunks(n_bins).enumerate() {
                    mel[m] += p * row[bin];
                }
            }
            for (m, v) in mel.iter_mut().enumerate() {
                *v = (*v).clamp(1e-9, 1e9).ln();
                mel_out[m * frames + t] = *v; // [1, 64, F]: mel-ось, потом время
            }
        }
        (mel_out, frames as i64, frames)
    }

    /// Расшифровать 16 кГц моно i16 PCM → текст (CTC greedy).
    pub fn transcribe(&mut self, pcm: &[i16]) -> Result<String, String> {
        if pcm.len() < MIN_SPEECH {
            return Ok(String::new());
        }
        let (features, flen, frames) = self.features(pcm);
        let input = Tensor::from_array(([1usize, N_MELS, frames], features))
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?;
        let lengths = Tensor::from_array(([1usize], vec![flen]))
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?;
        let outputs = self
            .session
            .run(ort::inputs![
                "features" => input,
                "feature_lengths" => lengths,
            ])
            .map_err(|e| trf!("GigaAM: {e}", "GigaAM: {e}"))?;
        let (shape, log_probs) = outputs["log_probs"]
            .try_extract_tensor::<f32>()
            .map_err(|e| trf!("GigaAM: {e}", "GigaAM: {e}"))?;
        let t_len = shape
            .get(1)
            .map(|d| *d as usize)
            .unwrap_or(0);
        let v_size = shape.get(2).map(|d| *d as usize).unwrap_or(self.vocab.len());
        let enc_len = ((flen - 1) / SUBSAMPLING as i64 + 1) as usize;
        let t_len = t_len.min(enc_len);
        // CTC: argmax по словарю; blank и повторы подряд выбрасываем
        let mut text = String::new();
        let mut prev = self.blank;
        for t in 0..t_len {
            let row = &log_probs[t * v_size..(t + 1) * v_size];
            let (mut best, mut best_i) = (f32::NEG_INFINITY, 0usize);
            for (i, v) in row.iter().enumerate() {
                if *v > best {
                    best = *v;
                    best_i = i;
                }
            }
            if best_i != self.blank && best_i != prev {
                text.push_str(self.vocab.get(best_i).map(String::as_str).unwrap_or(""));
            }
            prev = best_i;
        }
        Ok(text.trim().to_string())
    }
}

/// Команда: скачать модель и токенизатор GigaAM варианта.
#[tauri::command]
pub async fn gigaam_download(app: AppHandle, variant: Option<String>) -> Result<(), String> {
    let variant = variant.unwrap_or_else(|| "gigaam".into());
    tokio::task::spawn_blocking(move || ensure(&app, &variant))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Команда: готов ли GigaAM варианта (модель + токенизатор скачаны).
#[tauri::command]
pub fn gigaam_status(app: AppHandle, variant: Option<String>) -> bool {
    ready(&app, variant.as_deref().unwrap_or("gigaam"))
}
