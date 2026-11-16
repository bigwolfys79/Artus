//! Silero VAD через ONNX Runtime (этап 41): отделяем РЕЧЬ от тишины и музыки
//! до whisper. Энергетический гейт (stt.rs) не отличает громкую музыку от
//! голоса — whisper на музыкальных окнах галлюцинировал («Там дещит наивный
//! вис», приёмка 16.11). VAD вырезает речевые сегменты: whisper получает
//! только голос, а на окнах без речи вообще не запускается.
//!
//! Модель silero_vad.onnx (~2.2 МБ) и onnxruntime.dll качаются в data_dir/vad
//! при первом включении (как whisper-модели); при недоступности сети — тихий
//! фолбэк: распознавание работает как раньше, без фильтра.

use ort::session::builder::GraphOptimizationLevel;
use ort::session::Session;
use ort::value::Tensor;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};
use tauri::AppHandle;

use crate::util::data_dir;
use crate::{tr, trf};

const ORT_VERSION: &str = "1.20.1";
const ORT_URL: &str = "https://github.com/microsoft/onnxruntime/releases/download/v1.20.1/onnxruntime-win-x64-1.20.1.zip";
const VAD_URL: &str = "https://github.com/snakers4/silero-vad/raw/master/src/silero_vad/data/silero_vad.onnx";
const VAD_FILE: &str = "silero_vad.onnx";

fn vad_dir(app: &AppHandle) -> PathBuf {
    data_dir(app).join("vad")
}

fn ort_dylib(app: &AppHandle) -> PathBuf {
    vad_dir(app).join("onnxruntime.dll")
}

fn vad_model(app: &AppHandle) -> PathBuf {
    vad_dir(app).join(VAD_FILE)
}

/// Готовность инфраструктуры VAD: dll и модель на месте?
pub fn ready(app: &AppHandle) -> bool {
    ort_dylib(app).exists() && vad_model(app).exists()
}

/// Скачать onnxruntime.dll и silero_vad.onnx (если их нет). Ошибка — строкой.
pub fn ensure(app: &AppHandle) -> Result<(), String> {
    // готово — выходим рано: ensure зовут из двух мест (stt_start и load),
    // без этого оба качали zip в один файл (race, приёмка 16.11)
    if ready(app) {
        return Ok(());
    }
    std::fs::create_dir_all(vad_dir(app)).map_err(|e| trf!("каталог: {e}", "directory: {e}"))?;
    if !vad_model(app).exists() {
        crate::dl::download(VAD_URL, &vad_model(app), &|_, _| {})
            .map_err(|e| trf!("VAD-модель: {e}", "VAD model: {e}"))?;
    }
    if !ort_dylib(app).exists() {
        let zip_path = vad_dir(app).join("ort.zip");
        crate::dl::download(ORT_URL, &zip_path, &|_, _| {})
            .map_err(|e| trf!("onnxruntime: {e}", "onnxruntime: {e}"))?;
        // внутри архива: onnxruntime-win-x64-<ver>/lib/onnxruntime.dll
        let f = std::fs::File::open(&zip_path).map_err(|e| trf!("zip: {e}", "zip: {e}"))?;
        let mut z = zip::ZipArchive::new(f).map_err(|e| trf!("zip: {e}", "zip: {e}"))?;
        let mut dll = None;
        for i in 0..z.len() {
            let mut file = z.by_index(i).map_err(|e| trf!("zip: {e}", "zip: {e}"))?;
            let name = file.name().to_string();
            if name.ends_with("/onnxruntime.dll") {
                let mut out = Vec::new();
                std::io::Read::read_to_end(&mut file, &mut out).map_err(|e| trf!("zip: {e}", "zip: {e}"))?;
                std::fs::write(ort_dylib(app), &out).map_err(|e| trf!("dll: {e}", "dll: {e}"))?;
                dll = Some(true);
            }
        }
        let _ = std::fs::remove_file(&zip_path);
        if dll.is_none() {
            return Err(tr!(
                "onnxruntime.dll не найден в архиве",
                "onnxruntime.dll not found in the archive"
            ));
        }
    }
    Ok(())
}

/// Silero VAD v5: LSTM-состояние между окнами 512 сэмплов (32 мс при 16 кГц).
pub struct SileroVad {
    session: Session,
    h: Vec<f32>,
    c: Vec<f32>,
}

/// ONNX Environment — ОДИН на процесс: ort запрещает второй init_from
/// («only one environment is allowed per process»), а wake-движок
/// перезапускается при каждой смене настроек и без кэша терял VAD
/// (приёмка 16.11: «VAD off (load): ort env: …»).
static ORT_ENV: Mutex<Option<Arc<ort::environment::Environment>>> = Mutex::new(None);

pub(crate) fn ort_environment(app: &AppHandle) -> Result<Arc<ort::environment::Environment>, String> {
    let mut guard = ORT_ENV.lock().map_err(|_| tr!("ort env занят", "ort env busy"))?;
    if let Some(env) = guard.as_ref() {
        return Ok(env.clone());
    }
    let env = Arc::new(
        ort::environment::init_from(ort_dylib(app))
            .map_err(|e| trf!("onnxruntime.dll: {e}", "onnxruntime.dll: {e}"))?
            .with_name("artus-vad")
            .build()
            .map_err(|e| trf!("ort env: {e}", "ort env: {e}"))?,
    );
    *guard = Some(env.clone());
    Ok(env)
}

impl SileroVad {
    pub fn load(app: &AppHandle) -> Result<Self, String> {
        // скачивание делает stt_start ДО wake-потока; здесь только готовое —
        // иначе параллельный ensure из двух мест (race с zip)
        if !ready(app) {
            return Err(tr!(
                "VAD не готов: нет onnxruntime.dll или silero_vad.onnx",
                "VAD is not ready: onnxruntime.dll or silero_vad.onnx is missing"
            ));
        }
        let env = ort_environment(app)?;
        let session = Session::builder(&env)
            .map_err(|e| trf!("ort builder: {e}", "ort builder: {e}"))?
            .with_optimization_level(GraphOptimizationLevel::Level1)
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?
            .with_intra_threads(2)
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?
            .commit_from_file(vad_model(app))
            .map_err(|e| trf!("VAD-модель: {e}", "VAD model: {e}"))?;
        Ok(Self {
            session,
            h: vec![0.0; 2 * 1 * 128],
            c: vec![0.0; 2 * 1 * 128],
        })
    }

    fn reset(&mut self) {
        self.h.iter_mut().for_each(|v| *v = 0.0);
        self.c.iter_mut().for_each(|v| *v = 0.0);
    }

    /// Вероятность речи в окне 512 сэмплов (обновляет LSTM-состояние).
    fn prob(&mut self, window: &[f32]) -> Result<f32, String> {
        let input = Tensor::from_array(([1usize, window.len()], window.to_vec()))
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?;
        let sr = Tensor::from_array(([1usize], vec![16000i64]))
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?;
        let h = Tensor::from_array(([2usize, 1usize, 128usize], self.h.clone()))
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?;
        let c = Tensor::from_array(([2usize, 1usize, 128usize], self.c.clone()))
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?;
        let outputs = self
            .session
            .run(ort::inputs![
                "input" => input,
                "sr" => sr,
                "h" => h,
                "c" => c,
            ])
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?;
        // try_extract_tensor возвращает (Shape, &[f32])
        let (_, out) = outputs["output"]
            .try_extract_tensor::<f32>()
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?;
        let (_, hn) = outputs["hn"]
            .try_extract_tensor::<f32>()
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?;
        let (_, cn) = outputs["cn"]
            .try_extract_tensor::<f32>()
            .map_err(|e| trf!("ort: {e}", "ort: {e}"))?;
        self.h = hn.to_vec();
        self.c = cn.to_vec();
        Ok(out[0])
    }

    /// Склеенные речевые куски из 16 кГц i16 PCM. Окна без речи выбрасываются:
    /// музыка/вентилятор/паузы до whisper не доходят. Последний неполный кусок
    /// (<32 мс) отбрасывается — несущественно для расшифровки.
    pub fn trim(&mut self, pcm: &[i16], thold: f32) -> Vec<i16> {
        self.reset();
        const WIN: usize = 512; // 32 мс
        const HANGOVER: usize = 10; // 320 мс тишины закрывают сегмент
        const MIN_SPEECH: usize = 6; // сегменты короче ~190 мс — шум
        const PAD: usize = 160; // 10 мс поля вокруг сегмента
        let mut out: Vec<i16> = Vec::with_capacity(pcm.len());
        let mut in_speech = false;
        let mut seg_start = 0usize;
        let mut silent = 0usize;
        let mut last_speech_end = 0usize;
        for (i, chunk) in pcm.chunks_exact(WIN).enumerate() {
            let f: Vec<f32> = chunk.iter().map(|s| (*s as f32) / 32768.0).collect();
            let Ok(p) = self.prob(&f) else { return pcm.to_vec() };
            if p >= thold {
                if !in_speech {
                    in_speech = true;
                    seg_start = i * WIN;
                }
                silent = 0;
                last_speech_end = (i + 1) * WIN;
            } else if in_speech {
                silent += 1;
                if silent >= HANGOVER {
                    if last_speech_end - seg_start >= MIN_SPEECH * WIN {
                        let from = seg_start.saturating_sub(PAD);
                        let to = (last_speech_end + PAD).min(pcm.len());
                        out.extend_from_slice(&pcm[from..to]);
                    }
                    in_speech = false;
                }
            }
        }
        if in_speech && last_speech_end - seg_start >= MIN_SPEECH * WIN {
            let from = seg_start.saturating_sub(PAD);
            let to = last_speech_end.min(pcm.len());
            out.extend_from_slice(&pcm[from..to]);
        }
        out
    }
}

/// Модель VAD скачана (для статуса в ⚙).
pub fn downloaded(app: &AppHandle) -> bool {
    vad_model(app).exists()
}

/// Команда: скачать VAD-инфраструктуру (модель + onnxruntime).
#[tauri::command]
pub async fn vad_download(app: AppHandle) -> Result<(), String> {
    tokio::task::spawn_blocking(move || ensure(&app))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Команда: статус VAD (модель+dll скачаны?).
#[tauri::command]
pub fn vad_status(app: AppHandle) -> bool {
    downloaded(&app)
}
