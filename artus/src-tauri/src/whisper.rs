//! Локальное распознавание речи через whisper.cpp.
//! whisper-server.exe (готовый бинарник, как llama-server у умного режима)
//! грузит GGML-модель один раз и живёт дочерним процессом; запросы —
//! WAV по HTTP на /inference. Полностью офлайн.
//! CPU-сборка в Release/, CUDA-сборка в Release-cuda/ (выбирается настройкой).

use serde_json::json;
use std::net::TcpListener;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter};

use crate::util::{data_dir, CreationFlags};
use crate::{tr, trf};

// ── Реестр моделей (id, файл, HuggingFace, зеркало) ──────────────────────────

const MODELS: &[(&str, &str, &str, &str)] = &[
    (
        "base",
        "ggml-base.bin",
        "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
        "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-base.bin",
    ),
    (
        "small",
        "ggml-small.bin",
        "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
        "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-small.bin",
    ),
    (
        "medium",
        "ggml-medium.bin",
        "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-medium.bin",
        "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-medium.bin",
    ),
    (
        "large-v3-turbo",
        "ggml-large-v3-turbo.bin",
        "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin",
        "https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/ggml-large-v3-turbo.bin",
    ),
];

pub fn model_file(id: &str) -> &'static str {
    MODELS
        .iter()
        .find(|(mid, ..)| *mid == id)
        .map(|(_, f, ..)| *f)
        .unwrap_or("ggml-small.bin")
}

fn whisper_dir(app: &tauri::AppHandle) -> PathBuf {
    data_dir(app).join("whisper")
}

/// Пути выбранного движка: (exe, модель). GPU-сборка используется, только
/// если она скачана; иначе тихо откатываемся на CPU.
// ── Состояние сервера ────────────────────────────────────────────────────────

struct Server {
    _child: Child,
    port: u16,
    model_file: String,
    gpu: bool,
}

static SERVER: Mutex<Option<Server>> = Mutex::new(None);
/// Сериализует ensure_server: сам spawn и ожидание готовности (до 120 с)
/// идут БЕЗ SERVER.lock() — раньше лок держался всё ожидание, и параллельные
/// transcribe блокировались.
static ENSURE: Mutex<()> = Mutex::new(());

/// Убить whisper-server при выходе из приложения.
pub fn shutdown() {
    if let Ok(mut g) = SERVER.lock() {
        if let Some(mut s) = g.take() {
            let _ = s._child.kill();
            let _ = s._child.wait();
        }
    }
}

fn spawn_server(
    exe: &PathBuf,
    model: &PathBuf,
    model_name: &str,
    gpu: bool,
) -> Result<Server, String> {
    let port = TcpListener::bind(("127.0.0.1", 0))
        .map_err(|e| trf!("нет свободного порта: {e}", "no free port: {e}"))?
        .local_addr()
        .map_err(|e| trf!("порт: {e}", "port: {e}"))?
        .port();

    let mut cmd = Command::new(exe);
    cmd.arg("-m").arg(model)
        .arg("--host").arg("127.0.0.1")
        .arg("--port").arg(port.to_string())
        .arg("-l").arg("ru")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(0x08000000); // CREATE_NO_WINDOW
    let mut child = cmd
        .spawn()
        .map_err(|e| trf!("запуск whisper-server: {e}", "failed to start whisper-server: {e}"))?;
    // Job Object: при падении АРТУСА сервер убьётся ядром Windows
    crate::job::assign(&child);

    let mut ok = false;
    for _ in 0..240 {
        if child.try_wait().map(|st| st.is_some()).unwrap_or(true) {
            break; // процесс умер
        }
        if std::net::TcpStream::connect(("127.0.0.1", port)).is_ok() {
            ok = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    if !ok {
        let _ = child.kill();
        let hint = if gpu {
            tr!(" (возможно, нет CUDA-драйверов — выключите GPU в настройках)", " (maybe CUDA drivers are missing — disable GPU in the settings)")
        } else {
            String::new()
        };
        return Err(trf!("whisper-server не поднялся{hint}", "whisper-server did not come up{hint}"));
    }
    Ok(Server {
        _child: child,
        port,
        model_file: model_name.to_string(),
        gpu,
    })
}

/// Поднять whisper-server с нужной моделью/движком. Если уже работает
/// с другими параметрами — перезапускает. Блокирует до готовности порта.
pub fn ensure_server(
    app: &tauri::AppHandle,
    model_id: &str,
    gpu: bool,
) -> Result<u16, String> {
    let _ensure = ENSURE.lock().map_err(|_| tr!("сервер занят", "server is locked"))?;

    // проверка и kill старого — под коротким локом
    {
        let mut guard = SERVER.lock().map_err(|_| tr!("сервер занят", "server is locked"))?;
        if let Some(s) = guard.as_ref() {
            if s.model_file == model_file(model_id) && s.gpu == gpu {
                return Ok(s.port);
            }
            // настройки изменились — перезапуск с новой моделью.
            // Дроп Child НЕ убивает процесс: без kill/wait старый whisper-server
            // с моделью в памяти оставался бы висеть до перезагрузки.
            if let Some(mut s) = guard.take() {
                let _ = s._child.kill();
                let _ = s._child.wait();
            }
        }
    }

    let base = whisper_dir(app);
    let exe = if gpu {
        let cuda = base.join("Release-cuda").join("Release").join("whisper-server.exe");
        if cuda.exists() {
            cuda
        } else {
            base.join("Release").join("whisper-server.exe")
        }
    } else {
        base.join("Release").join("whisper-server.exe")
    };
    if !exe.exists() {
        return Err(tr!("whisper.cpp не установлен (нет whisper-server.exe)", "whisper.cpp is not installed (whisper-server.exe is missing)").into());
    }

    // запрошенная модель; если её нет — любая скачанная, иначе ошибка
    let mut model = base.join(model_file(model_id));
    if !model.exists() {
        if let Some((_, f, ..)) = MODELS
            .iter()
            .find(|(_, f, ..)| base.join(f).exists())
        {
            model = base.join(f);
        } else {
            return Err(trf!(
                "Модель распознавания не скачана — сохраните настройки, чтобы загрузить {}",
                "The speech-recognition model is not downloaded — save the settings to download {}",
                model_file(model_id)
            ));
        }
    }

    // spawn + ожидание готовности (до 120 с) — БЕЗ SERVER.lock()
    // в состояние пишем ФАКТИЧЕСКИ загруженный файл (мог сработать фолбэк
    // на другую скачанную модель — раньше писали запрошенную)
    let actual_model = model
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| model_file(model_id).to_string());
    let server = spawn_server(&exe, &model, &actual_model, gpu)?;
    let port = server.port;
    *SERVER.lock().map_err(|_| tr!("сервер занят", "server is locked"))? = Some(server);
    Ok(port)
}

// ── Скачивание модели с прогрессом ───────────────────────────────────────────

/// Скачать модель по id (фоном, с событиями "stt-dl" для UI).
pub fn download_model(app: AppHandle, id: String) -> Result<(), String> {
    let Some((_, file, hf, mirror)) = MODELS.iter().find(|(mid, ..)| *mid == id) else {
        return Err(trf!("неизвестная модель: {id}", "unknown model: {id}"));
    };
    let dest = whisper_dir(&app).join(file);
    if dest.exists() {
        return Ok(());
    }
    std::fs::create_dir_all(whisper_dir(&app)).map_err(|e| trf!("каталог: {e}", "directory: {e}"))?;

    let mut last_err = String::new();
    for url in [*hf, *mirror] {
        let emit = |got: u64, total: u64| {
            let pct = if total > 0 { ((got * 100 / total) as u8).min(99) } else { 0 };
            let _ = app.emit("stt-dl", json!({ "id": id, "percent": pct }));
        };
        match crate::dl::download(url, &dest, &emit) {
            Ok(()) => {
                emit(100, 100);
                return Ok(());
            }
            Err(e) => {
                last_err = e;
            }
        }
    }
    Err(trf!("скачивание модели: {last_err}", "model download: {last_err}"))
}

/// Скачана ли хоть одна модель (для статуса STT).
pub fn any_model_downloaded(app: &tauri::AppHandle) -> bool {
    let base = whisper_dir(app);
    MODELS.iter().any(|(_, f, ..)| base.join(f).exists())
}

/// Какие модели скачаны (для галочек в настройках).
#[tauri::command]
pub fn stt_models_status(app: tauri::AppHandle) -> Vec<serde_json::Value> {
    let base = whisper_dir(&app);
    MODELS
        .iter()
        .map(|(id, file, ..)| {
            json!({
                "id": id,
                "file": file,
                "downloaded": base.join(file).exists(),
            })
        })
        .collect()
}

/// Скачать модель по id (фоном, с событиями "stt-dl" для UI).
#[tauri::command]
pub async fn stt_download_model(app: tauri::AppHandle, id: String) -> Result<(), String> {
    tokio::task::spawn_blocking(move || download_model(app, id))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

// ── Расшифровка ──────────────────────────────────────────────────────────────

/// Расшифровать 16 кГц моно i16 PCM (запись с микрофона) → текст.
pub fn transcribe(
    app: &tauri::AppHandle,
    model_id: &str,
    gpu: bool,
    pcm16k: &[i16],
) -> Result<String, String> {
    if pcm16k.len() < 3200 {
        return Ok(String::new()); // < 0.2 с — нечего расшифровывать
    }
    let port = ensure_server(app, model_id, gpu)?;

    let mut body: Vec<u8> = Vec::with_capacity(pcm16k.len() * 2 + 512);
    write_multipart(&mut body, pcm16k);

    let resp = ureq::post(&format!("http://127.0.0.1:{port}/inference"))
        .timeout(Duration::from_secs(300))
        .set(
            "Content-Type",
            &format!("multipart/form-data; boundary={MULTIPART_BND}"),
        )
        .send(&body[..])
        .map_err(|e| format!("whisper: {e}"))?;

    let mut text_resp = String::new();
    std::io::Read::read_to_string(&mut resp.into_reader(), &mut text_resp)
        .map_err(|e| trf!("whisper ответ: {e}", "whisper response: {e}"))?;
    let v: serde_json::Value =
        serde_json::from_str(&text_resp).map_err(|e| format!("whisper json: {e}"))?;
    Ok(v["text"].as_str().unwrap_or_default().trim().to_string())
}

const MULTIPART_BND: &str = "----artusbnd7f3a";

fn write_multipart(body: &mut Vec<u8>, pcm16k: &[i16]) {
    let wav = pcm_to_wav(pcm16k, 16000);
    let sep = format!("--{MULTIPART_BND}\r\n");
    body.extend_from_slice(sep.as_bytes());
    body.extend_from_slice(
        b"Content-Disposition: form-data; name=\"file\"; filename=\"a.wav\"\r\n\
          Content-Type: audio/wav\r\n\r\n",
    );
    body.extend_from_slice(&wav);
    body.extend_from_slice(b"\r\n");
    body.extend_from_slice(sep.as_bytes());
    body.extend_from_slice(b"Content-Disposition: form-data; name=\"language\"\r\n\r\nru\r\n");
    body.extend_from_slice(format!("--{MULTIPART_BND}--\r\n").as_bytes());
}

/// PCM (16-bit LE моно) → корректный WAV.
fn pcm_to_wav(samples: &[i16], sample_rate: u32) -> Vec<u8> {
    let pcm: Vec<u8> = samples.iter().flat_map(|s| s.to_le_bytes()).collect();
    let data_len = pcm.len() as u32;
    let mut wav = Vec::with_capacity(44 + pcm.len());
    wav.extend_from_slice(b"RIFF");
    wav.extend_from_slice(&(36 + data_len).to_le_bytes());
    wav.extend_from_slice(b"WAVE");
    wav.extend_from_slice(b"fmt ");
    wav.extend_from_slice(&16u32.to_le_bytes());
    wav.extend_from_slice(&1u16.to_le_bytes()); // PCM
    wav.extend_from_slice(&1u16.to_le_bytes()); // моно
    wav.extend_from_slice(&sample_rate.to_le_bytes());
    wav.extend_from_slice(&(sample_rate * 2).to_le_bytes()); // байт/с
    wav.extend_from_slice(&2u16.to_le_bytes()); // блок
    wav.extend_from_slice(&16u16.to_le_bytes()); // бит
    wav.extend_from_slice(b"data");
    wav.extend_from_slice(&data_len.to_le_bytes());
    wav.extend_from_slice(&pcm);
    wav
}
