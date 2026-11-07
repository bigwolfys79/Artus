//! Локальный TTS через Silero (v5.6, ONNX, без torch).
//! Постоянный python-процесс (silero-onnx-tts) держит модели в памяти;
//! протокол — строка запроса JSON в stdin, строка ответа в stdout.
//! daemon.py вшит в бинарник и разворачивается в appdata при запуске,
//! модели лежат в appdata/silero/models.

use base64::Engine as _;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::sync::Mutex;
use std::time::Duration;

use crate::util::{data_dir, CreationFlags};
use crate::{tr, trf};

const DAEMON_PY: &str = include_str!("../../resources/silero/daemon.py");
const DEFAULT_SPEAKER: &str = "baya";
const READY_TIMEOUT: Duration = Duration::from_secs(120);
const SYNTH_TIMEOUT: Duration = Duration::from_secs(120);

struct Daemon {
    stdin: ChildStdin,
    responses: Receiver<String>,
    _child: Child,
}

static DAEMON: Mutex<Option<Daemon>> = Mutex::new(None);

/// Убить python-демон Silero при выходе из приложения.
pub fn shutdown() {
    if let Ok(mut g) = DAEMON.lock() {
        if let Some(mut d) = g.take() {
            let _ = d._child.kill();
            let _ = d._child.wait();
        }
    }
}

fn silero_dir(app: &tauri::AppHandle) -> PathBuf {
    data_dir(app).join("silero")
}

/// Развернуть daemon.py (идемпотентно) и проверить наличие моделей.
/// v5.6 — стартовый «acoustic_v5» файл набора.
pub fn silero_available(app: &tauri::AppHandle) -> bool {
    let dir = silero_dir(app);
    if std::fs::create_dir_all(&dir).is_err() {
        return false;
    }
    let py = dir.join("daemon.py");
    if !py.exists() && std::fs::write(&py, DAEMON_PY).is_err() {
        return false;
    }
    std::fs::read_dir(silero_dir(app).join("models"))
        .map(|entries| {
            entries
                .filter_map(|e| e.ok())
                .any(|e| e.file_name().to_string_lossy().starts_with("acoustic_v5"))
        })
        .unwrap_or(false)
}

fn spawn_daemon(app: &tauri::AppHandle) -> Result<Daemon, String> {
    if !silero_available(app) {
        return Err(tr!("Silero не установлен (нет daemon.py или моделей)", "Silero is not installed (daemon.py or models are missing)").into());
    }
    let py_path = silero_dir(app).join("daemon.py");
    let models = models_dir(app);

    // варианты запуска: лаунчер py умеет выбирать версию, обычный python — нет
    let variants: [(&str, Vec<&str>); 2] = [
        ("py", vec!["-3.13", "-u"]),
        ("python", vec!["-u"]),
    ];
    let mut last_err = tr!("python не найден", "python not found");

    for (exe, flags) in variants {
        let mut cmd = Command::new(exe);
        cmd.args(&flags)
            .arg(&py_path)
            .arg(&models)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .creation_flags(0x08000000); // CREATE_NO_WINDOW
        let mut child = match cmd.spawn() {
            Ok(c) => c,
            Err(e) => {
                last_err = format!("{exe}: {e}");
                continue;
            }
        };
        // Job Object: при падении АРТУСА демон убьётся ядром Windows
        crate::job::assign(&child);
        let stdin = child
            .stdin
            .take()
            .ok_or_else(|| trf!("{exe}: нет stdin", "{exe}: no stdin"))?;
        let stdout = child
            .stdout
            .take()
            .ok_or_else(|| trf!("{exe}: нет stdout", "{exe}: no stdout"))?;
        let (tx, rx) = mpsc::channel::<String>();
        std::thread::spawn(move || {
            let reader = BufReader::new(stdout);
            for line in reader.lines() {
                match line {
                    Ok(l) => {
                        if tx.send(l).is_err() {
                            break;
                        }
                    }
                    Err(_) => break,
                }
            }
        });

        // рукопожатие: ждём {"ready": ...} — модели грузятся 10–60 с
        match rx.recv_timeout(READY_TIMEOUT) {
            Ok(line) if line.contains("\"ready\"") => {
                return Ok(Daemon { stdin, responses: rx, _child: child });
            }
            Ok(line) => {
                kill_daemon_child(&mut child);
                last_err = trf!("{exe}: демон ответил неожиданно: {line}", "{exe}: the daemon responded unexpectedly: {line}");
            }
            Err(RecvTimeoutError::Timeout) => {
                kill_daemon_child(&mut child);
                last_err = trf!("{exe}: демон не поднялся за отведённое время", "{exe}: the daemon did not start within the time limit");
            }
            Err(RecvTimeoutError::Disconnected) => {
                kill_daemon_child(&mut child);
                last_err = trf!("{exe}: демон завершился (нет моделей или python-пакета)", "{exe}: the daemon exited (models or the python package are missing)");
            }
        }
    }
    Err(format!("Silero: {last_err}"))
}

struct Resp {
    ok: bool,
    error: String,
}

fn read_response(daemon: &mut Daemon) -> Result<Resp, String> {
    let line = daemon
        .responses
        .recv_timeout(SYNTH_TIMEOUT)
        .map_err(|_| tr!("silero: нет ответа от демона", "silero: no response from the daemon"))?;
    let v: serde_json::Value =
        serde_json::from_str(&line).map_err(|e| format!("silero json: {e}"))?;
    Ok(Resp {
        ok: v["ok"].as_bool().unwrap_or(false),
        error: v["error"].as_str().unwrap_or_default().to_string(),
    })
}

/// Синтезировать текст → data URL (audio/wav;base64) для <audio>.
pub fn speak(app: &tauri::AppHandle, text: &str, speaker: &str) -> Result<String, String> {
    let mut guard = DAEMON.lock().map_err(|_| tr!("silero занят", "silero is busy"))?;
    if guard.is_none() {
        *guard = Some(spawn_daemon(app)?);
    }

    let out = silero_dir(app).join("out.wav");
    let req = serde_json::json!({
        "text": text,
        "out": out.to_string_lossy(),
        "speaker": speaker,
    });
    // Любая ошибка протокола (умер процесс, таймаут ответа) оставляла бы
    // рассинхрон: мёртвый daemon в Some(...) навсегда, либо чужой ответ
    // в канале для следующего запроса. Пересоздаём демона при сбое.
    let result = (|| -> Result<Resp, String> {
        let daemon = guard.as_mut().ok_or(tr!("silero занят", "silero is busy"))?;
        writeln!(daemon.stdin, "{req}").map_err(|e| trf!("silero: процесс умер ({e})", "silero: the process died ({e})"))?;
        daemon.stdin.flush().ok();
        read_response(daemon)
    })();
    if result.is_err() {
        // мёртвого демона обязательно убить: дроп Child процесс не завершает,
        // а «осиротевший» python с моделями в памяти копится при каждом сбое
        if let Some(mut d) = guard.take() {
            kill_daemon_child(&mut d._child);
        }
    }
    let resp = result?;
    if !resp.ok {
        let _ = std::fs::remove_file(&out); // мусор после сбоя не оставляем в appdata
        return Err(format!("silero: {}", resp.error));
    }
    let wav = match std::fs::read(&out) {
        Ok(w) => w,
        Err(e) => {
            let _ = std::fs::remove_file(&out);
            return Err(format!("silero wav: {e}"));
        }
    };
    let _ = std::fs::remove_file(&out); // temp-файл: не оставляем в appdata
    let b64 = base64::engine::general_purpose::STANDARD.encode(&wav);
    Ok(format!("data:audio/wav;base64,{b64}"))
}

/// Убить дочерний процесс и дождаться его завершения (без зомби).
fn kill_daemon_child(child: &mut Child) {
    let _ = child.kill();
    let _ = child.wait();
}

#[tauri::command]
pub async fn silero_speak(
    app: tauri::AppHandle,
    text: String,
    speaker: Option<String>,
) -> Result<String, String> {
    let speaker = speaker.filter(|s| !s.trim().is_empty()).unwrap_or_else(|| DEFAULT_SPEAKER.into());
    tokio::task::spawn_blocking(move || speak(&app, &text, &speaker))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

fn models_dir(app: &tauri::AppHandle) -> PathBuf {
    silero_dir(app).join("models")
}
