//! Умный режим (этап 4). Два движка на выбор:
//!   builtin — встроенный llama.cpp: при первом включении скачиваем
//!             llama-server.exe (~24 МБ) и GGUF-модель Qwen, сервер поднимается
//!             как дочерний процесс на 127.0.0.1 (случайный свободный порт);
//!   ollama  — если пользователь уже поставил Ollama (127.0.0.1:11434).
//! Формат ответа принуждаем JSON-схемой (structured outputs) у обоих.

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::Mutex;
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager};

use crate::util::{data_dir, ps, CreationFlags};
use crate::{tr, trf};

// ── Релизы (проверены 27.10.2026) ────────────────────────────────────────────

const ENGINE_ZIP_NAME: &str = "llama-b11935-bin-win-cpu-x64.zip";
const ENGINE_ZIP_URL: &str =
    "https://github.com/ggml-org/llama.cpp/releases/download/b11935/llama-b11935-bin-win-cpu-x64.zip";
const SERVER_EXE: &str = "llama-server.exe";

struct ModelSpec {
    id: &'static str,
    file: &'static str,
    hf: &'static str,
    mirror: &'static str,
}

const MODELS: &[ModelSpec] = &[
    ModelSpec {
        id: "qwen2.5-1.5b-instruct",
        file: "qwen2.5-1.5b-instruct-q4_k_m.gguf",
        hf: "https://huggingface.co/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf",
        mirror: "https://hf-mirror.com/Qwen/Qwen2.5-1.5B-Instruct-GGUF/resolve/main/qwen2.5-1.5b-instruct-q4_k_m.gguf",
    },
    ModelSpec {
        id: "qwen3-4b-instruct-2507",
        file: "Qwen_Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
        hf: "https://huggingface.co/bartowski/Qwen_Qwen3-4B-Instruct-2507-GGUF/resolve/main/Qwen_Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
        mirror: "https://hf-mirror.com/bartowski/Qwen_Qwen3-4B-Instruct-2507-GGUF/resolve/main/Qwen_Qwen3-4B-Instruct-2507-Q4_K_M.gguf",
    },
    ModelSpec {
        id: "qwen2.5-3b-instruct",
        file: "qwen2.5-3b-instruct-q4_k_m.gguf",
        hf: "https://huggingface.co/Qwen/Qwen2.5-3B-Instruct-GGUF/resolve/main/qwen2.5-3b-instruct-q4_k_m.gguf",
        mirror: "https://hf-mirror.com/Qwen/Qwen2.5-3B-Instruct-GGUF/resolve/main/qwen2.5-3b-instruct-q4_k_m.gguf",
    },
];

/// Схема ответа модели: действие + аргументы, либо chat с текстом.
const SCHEMA: &str = r#"{
  "type": "object",
  "properties": {
    "action": {"type": "string"},
    "args":   {"type": "object"},
    "text":   {"type": "string"},
    "confirm":{"type": "boolean"}
  },
  "required": ["action"]
}"#;

fn spec(model_id: &str) -> Result<&'static ModelSpec, String> {
    MODELS
        .iter()
        .find(|m| m.id == model_id)
        .ok_or_else(|| trf!("неизвестная модель «{model_id}» для встроенного движка", "unknown model “{model_id}” for the built-in engine"))
}

/// Модель для запуска: встроенная (из каталога) или пользовательская
/// («custom:<имя файла>.gguf» из папки llm\). Пользователь кладёт любой GGUF
/// в папку моделей — и выбирает его в настройках.
#[derive(Clone)]
struct ModelRef {
    id: String,
    file: String,
    /// Встроенная модель качается автоматически; пользовательская должна лежать на диске.
    builtin: bool,
}

fn resolve_model(model_id: &str) -> Result<ModelRef, String> {
    if let Some(s) = MODELS.iter().find(|m| m.id == model_id) {
        return Ok(ModelRef { id: s.id.into(), file: s.file.into(), builtin: true });
    }
    if let Some(raw) = model_id.strip_prefix("custom:") {
        // только имя файла: пути и «..» отбрасываем
        let file = raw
            .replace('\\', "/")
            .rsplit('/')
            .next()
            .unwrap_or("")
            .to_string();
        if file.is_empty() || !file.to_lowercase().ends_with(".gguf") {
            return Err(tr!("некорректное имя пользовательской модели (нужен .gguf)", "invalid custom model name (a .gguf file is expected)").into());
        }
        return Ok(ModelRef { id: model_id.into(), file, builtin: false });
    }
    Err(trf!("неизвестная модель «{model_id}» для встроенного движка", "unknown model “{model_id}” for the built-in engine"))
}

// ── Состояние сервера ────────────────────────────────────────────────────────

static SERVER: Mutex<Option<Child>> = Mutex::new(None);
static SERVER_PORT: AtomicU16 = AtomicU16::new(0);
static SERVER_MODEL: Mutex<Option<String>> = Mutex::new(None);
static PREPARING: AtomicBool = AtomicBool::new(false);
/// Сериализует ensure_running: без него два параллельных вызова (llm_decide +
/// llm_prepare) убивали и заспавнили бы сервер одновременно, а перезапись
/// Some(child) в SERVER дропала бы чужой Child без kill — сирота с моделью в памяти.
static ENSURING: Mutex<()> = Mutex::new(());

/// Убить llama-server при выходе из приложения.
pub fn shutdown() {
    if let Ok(mut g) = SERVER.lock() {
        if let Some(mut c) = g.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

fn llm_dir(app: &AppHandle) -> PathBuf {
    data_dir(app).join("llm")
}

fn find_server_exe(dir: &Path) -> Result<PathBuf, String> {
    let mut stack = vec![(dir.to_path_buf(), 0)];
    while let Some((d, depth)) = stack.pop() {
        if depth > 4 {
            continue;
        }
        if let Ok(rd) = std::fs::read_dir(&d) {
            for e in rd.flatten() {
                let p = e.path();
                if p.is_dir() {
                    stack.push((p, depth + 1));
                } else if p.file_name().is_some_and(|n| n == SERVER_EXE) {
                    return Ok(p);
                }
            }
        }
    }
    Err(tr!("движок не найден", "engine not found").into())
}

/// Движок ищем в ресурсах приложения (vulkan с GPU и cpu), затем в скачанном
/// каталоге. В dev-режиме resource_dir указывает не туда, куда в установленном
/// приложении, поэтому перебираем несколько корней и ищем рекурсивно:
/// нужен llama-server.exe, лежащий именно в подкаталоге <kind>.
fn locate_server_exe(app: &AppHandle, kind: &str) -> Result<PathBuf, String> {
    let mut roots = Vec::new();
    if let Ok(rd) = app.path().resource_dir() {
        roots.push(rd.clone());
        roots.push(rd.join("resources"));
    }
    if let Ok(exe) = std::env::current_exe() {
        if let Some(parent) = exe.parent() {
            roots.push(parent.join("resources"));
        }
    }
    for root in &roots {
        if let Some(p) = find_server_exe_kind(root, kind, 0) {
            return Ok(p);
        }
    }
    // запасной вариант: скачанный движок в данных приложения (без разбора kind)
    find_server_exe(&llm_dir(app)).map_err(|_| trf!("движок llama.cpp ({kind}) не найден", "llama.cpp engine ({kind}) not found"))
}

fn find_server_exe_kind(dir: &Path, kind: &str, depth: u32) -> Option<PathBuf> {
    if depth > 5 {
        return None;
    }
    if let Ok(rd) = std::fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                if let Some(found) = find_server_exe_kind(&p, kind, depth + 1) {
                    return Some(found);
                }
            } else if p.file_name().is_some_and(|n| n == SERVER_EXE)
                && p.parent().is_some_and(|d| d.file_name().is_some_and(|k| k == kind))
            {
                return Some(p);
            }
        }
    }
    None
}

fn free_port() -> Result<u16, String> {
    std::net::TcpListener::bind(("127.0.0.1", 0))
        .map(|l| l.local_addr().map(|a| a.port()).unwrap_or(0))
        .map_err(|e| trf!("нет свободного порта: {e}", "no free port: {e}"))
}

fn health(port: u16, timeout: Duration) -> bool {
    ureq::get(&format!("http://127.0.0.1:{port}/health"))
        .timeout(timeout)
        .call()
        .map(|r| r.status() == 200)
        .unwrap_or(false)
}

fn spawn_server(app: &AppHandle, spec: &ModelRef, kind: &str) -> Result<(), String> {
    let exe = locate_server_exe(app, kind)?;
    let model_path = llm_dir(app).join(&spec.file);
    if !model_path.exists() {
        return Err(trf!("модель {} не найдена в папке моделей", "model {} not found in the models folder", spec.file));
    }
    let port = free_port()?;
    let mut cmd = std::process::Command::new(&exe);
    cmd.arg("-m").arg(&model_path)
        // 8192: системный промт с каталогом ~50 инструментов + список программ
        // + история диалога; 4096 упирается и llama-server отвечает 400
        .args(["--host", "127.0.0.1", "--port", &port.to_string(), "-c", "8192"]);
    // GPU-движок: все слои в видеопамять; CPU-сборке флаг не нужен
    if kind == "vulkan" {
        cmd.args(["-ngl", "99"]);
    }
    let child = cmd
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(0x08000000) // CREATE_NO_WINDOW
        .spawn()
        .map_err(|e| trf!("не удалось запустить llama-server: {e}", "failed to start llama-server: {e}"))?;
    // Job Object: при падении АРТУСА сервер убьётся ядром Windows
    crate::job::assign(&child);
    if let Ok(mut g) = SERVER.lock() {
        // прежде чем записать нового ребёнка — убить предыдущего,
        // иначе дропнутый Child остаётся жить как сирота
        if let Some(mut old) = g.take() {
            let _ = old.kill();
            let _ = old.wait();
        }
        *g = Some(child);
    } else {
        let mut child = child;
        let _ = child.kill();
        let _ = child.wait();
        return Err(tr!("сервер занят", "server is locked").into());
    }
    SERVER_PORT.store(port, Ordering::Relaxed);
    *SERVER_MODEL.lock().map_err(|_| tr!("сервер занят", "server is locked"))? = Some(spec.id.clone());
    Ok(())
}

/// Ждём готовности: 200 = модель загружена, 503 = ещё грузится.
/// Если процесс умер — падаем сразу, не досиживая таймаут.
fn wait_ready(limit: Duration) -> Result<(), String> {
    let start = std::time::Instant::now();
    while start.elapsed() < limit {
        if health(SERVER_PORT.load(Ordering::Relaxed), Duration::from_secs(2)) {
            return Ok(());
        }
        if let Ok(mut g) = SERVER.lock() {
            if let Some(c) = g.as_mut() {
                if let Ok(Some(status)) = c.try_wait() {                    return Err(trf!("процесс завершился (код {status})", "process exited (code {status})"));
                }
            }
        }
        std::thread::sleep(Duration::from_millis(500));
    }
    Err(tr!("сервер модели не ответил за отведённое время (слабый CPU или не хватило памяти)", "the model server did not respond in time (slow CPU or not enough memory)").into())
}

fn kill_server() {
    if let Ok(mut g) = SERVER.lock() {
        if let Some(mut c) = g.take() {
            let _ = c.kill();
            let _ = c.wait();
        }
    }
}

/// Поднимаем сервер: сначала GPU (Vulkan), при неудаче — CPU-движок.
/// Если модель сменилась в настройках — перезапускаем с новой.
fn ensure_running(app: &AppHandle, spec: &ModelRef) -> Result<u16, String> {
    // сериализация: гонка двух вызовов роняла и пересоздавала сервер дважды
    let _ensure = ENSURING.lock().map_err(|_| tr!("сервер занят", "server is locked"))?;
    let port = SERVER_PORT.load(Ordering::Relaxed);
    let same_model = SERVER_MODEL
        .lock()
        .ok()
        .and_then(|m| m.as_ref().map(|id| id.as_str() == spec.id))
        .unwrap_or(false);
    if port != 0 && same_model && health(port, Duration::from_secs(1)) {
        return Ok(port);
    }
    kill_server();
    *SERVER_MODEL.lock().map_err(|_| tr!("сервер занят", "server is locked"))? = None;
    for (kind, limit) in [("vulkan", Duration::from_secs(30)), ("cpu", Duration::from_secs(240))] {
        let mut last_err: Option<String> = None;
        // TOCTOU: free_port() освобождает порт до бинда llama-server — в гонке
        // порт может перехватить другой процесс, сервер умирает мгновенно.
        // Быстрая смерть «процесс завершился» → пробуем ещё раз с новым портом.
        for attempt in 0..3 {
            match spawn_server(app, spec, kind) {
                Err(e) => {
                    last_err = Some(e);
                    break;
                }
                Ok(()) => match wait_ready(limit) {
                    Ok(()) => return Ok(SERVER_PORT.load(Ordering::Relaxed)),
                    Err(e) => {
                        kill_server();
                        let quick_death = e.starts_with("процесс завершился") || e.starts_with("process exited");
                        last_err = Some(e);
                        if quick_death && attempt < 2 {
                            continue;
                        }
                        break;
                    }
                },
            }
        }
        if let Some(e) = last_err {
            eprintln!("llm: движок {kind} не поднялся: {e} — пробую следующий");
        }
    }
    Err(tr!("не удалось запустить ни GPU-, ни CPU-движок llama.cpp", "could not start either the GPU or the CPU llama.cpp engine").into())
}

// ── Скачивание с прогрессом (событие "llm") ──────────────────────────────────
// Большие файлы качает dl.rs — диапазонами в несколько потоков.

fn download(app: &AppHandle, url: &str, dest: &Path, stage: &str) -> Result<(), String> {
    crate::dl::download(url, dest, &|got, total| {
        let _ = app.emit("llm", json!({ "type": "progress", "stage": stage, "got": got, "total": total }));
    })
}

// ── Команды: статус и подготовка встроенного движка ──────────────────────────

#[tauri::command(async)]
pub fn llm_status(app: AppHandle, model: String) -> Value {
    let dir = llm_dir(&app);
    let engine = locate_server_exe(&app, "vulkan").is_ok() || locate_server_exe(&app, "cpu").is_ok();
    let model_ok = resolve_model(&model)
        .map(|m| dir.join(&m.file).exists())
        .unwrap_or(false);
    let port = SERVER_PORT.load(Ordering::Relaxed);
    json!({
        "engine": engine,
        "model": model_ok,
        // health-запрос до 1 с — выполняется на рабочем потоке, не в UI
        "running": port != 0 && health(port, Duration::from_secs(1)),
    })
}

/// Все GGUF в папке моделей: встроенные (скачанные или нет) + пользовательские.
/// Фронтенд показывает пользовательские в списке выбора модели.
#[tauri::command]
pub fn llm_list_custom(app: AppHandle) -> Vec<Value> {
    let dir = llm_dir(&app);
    let builtin: std::collections::HashSet<&str> = MODELS.iter().map(|m| m.file).collect();
    let mut out = Vec::new();
    if let Ok(rd) = std::fs::read_dir(&dir) {
        for e in rd.flatten() {
            let p = e.path();
            if !p.is_file() {
                continue;
            }
            let name = p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default();
            if !name.to_lowercase().ends_with(".gguf") {
                continue;
            }
            let size_mb = p.metadata().map(|m| m.len() / 1_048_576).unwrap_or(0);
            out.push(json!({
                "file": name,
                "id": format!("custom:{name}"),
                "builtin": builtin.contains(name.as_str()),
                "size_mb": size_mb,
            }));
        }
    }
    out.sort_by(|a, b| a["file"].as_str().cmp(&b["file"].as_str()));
    out
}

/// Открыть папку моделей в проводнике: туда кладём любые .gguf.
#[tauri::command]
pub fn llm_open_dir(app: AppHandle) -> Result<(), String> {
    let dir = llm_dir(&app);
    let _ = std::fs::create_dir_all(&dir);
    crate::util::open_in_shell(dir.to_string_lossy().as_ref())
}

#[tauri::command]
pub async fn llm_prepare(app: AppHandle, model: String) -> Result<Value, String> {
    tokio::task::spawn_blocking(move || prepare_blocking(&app, &model))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

fn prepare_blocking(app: &AppHandle, model_id: &str) -> Result<Value, String> {
    if PREPARING
        .compare_exchange(false, true, Ordering::Relaxed, Ordering::Relaxed)
        .is_err()
    {
        return Err(tr!("Подготовка умного режима уже идёт — подождите.", "Smart mode is already being prepared — please wait.").into());
    }
    let res = (|| {
        let dir = llm_dir(app);
        let model = resolve_model(model_id)?;

        if locate_server_exe(app, "cpu").is_err() && locate_server_exe(app, "vulkan").is_err() {
            let zip = dir.join(ENGINE_ZIP_NAME);
            if !zip.exists() {
                download(app, ENGINE_ZIP_URL, &zip, "engine")?;
            }
            let _ = app.emit("llm", json!({"type": "progress", "stage": "unzip"}));
            // пути в PS-строку подставляются в одинарных кавычках — экранируем '
            // (путь с апострофом — например, пользователь O'Brien — рвал скрипт)
            let psq = |p: &std::path::Path| p.to_string_lossy().replace('\'', "''");
            let unpack = ps(&format!(
                "$ErrorActionPreference='Stop'; Expand-Archive -LiteralPath '{}' -DestinationPath '{}' -Force",
                psq(&zip),
                psq(&dir)
            ));
            // zip (24 МБ) удаляем при ЛЮБОМ исходе: раньше оставался при сбое
            // распаковки и копился в appdata после каждой попытки
            let located = unpack.and_then(|_| locate_server_exe(app, "cpu").map_err(|e| trf!("после распаковки: {e}", "after unpacking: {e}")));
            let _ = std::fs::remove_file(&zip);
            located?;
        }

        let gguf = dir.join(&model.file);
        if !gguf.exists() {
            if !model.builtin {
                return Err(trf!(
                    "Модели «{}» нет в папке {}. Положите файл и попробуйте ещё раз.",
                    "Model “{}” is not in the folder {}. Put the file there and try again.",
                    model.file,
                    dir.display()
                ));
            }
            let s = spec(model_id)?;
            if let Err(e) = download(app, s.hf, &gguf, "model") {
                let _ = std::fs::remove_file(&gguf);
                eprintln!("huggingface не ответил ({e}), пробую зеркало");
                download(app, s.mirror, &gguf, "model")?;
            }
        }

        ensure_running(app, &model)?;
        Ok(json!({ "engine": true, "model": true, "running": true }))
    })();
    PREPARING.store(false, Ordering::Relaxed);
    res
}

// ── Решение модели ───────────────────────────────────────────────────────────

#[derive(Serialize, Deserialize)]
pub struct LlmDecision {
    pub action: String,
    #[serde(default)]
    pub args: Value,
    #[serde(default)]
    pub text: String,
    #[serde(default)]
    pub confirm: bool,
}

#[derive(Deserialize)]
pub struct HistoryTurn {
    pub role: String,
    pub content: String,
}

fn parse_decision(content: &str) -> Result<LlmDecision, String> {
    let parse = |s: &str| -> Result<LlmDecision, String> {
        serde_json::from_str(s).map_err(|_| tr!("формат", "format").to_string())
    };
    let dec = parse(content.trim()).or_else(|_| {
        // модель могла обернуть ответ в ```json … ```
        let s = content
            .trim()
            .trim_start_matches("```json")
            .trim_start_matches("```")
            .trim_end_matches("```")
            .trim();
        parse(s)
    });
    match dec {
        Ok(mut d) => {
            if d.args.is_null() {
                d.args = json!({});
            }
            Ok(d)
        }
        Err(_) => {
            // сырое содержимое — в лог разработчика, пользователю — коротко и по-человечески
            eprintln!("llm: некорректный ответ модели: {content}");
            Err(tr!("Модель запуталась и не дала корректный ответ. Попробуйте переформулировать или повторить вопрос.", "The model got confused and did not return a valid answer. Try rephrasing or repeating the question.").into())
        }
    }
}

fn chat_messages(system: &str, history: &[HistoryTurn], phrase: &str) -> Vec<Value> {
    let mut messages = vec![json!({ "role": "system", "content": system })];
    for t in history {
        messages.push(json!({ "role": t.role, "content": t.content }));
    }
    messages.push(json!({ "role": "user", "content": phrase }));
    messages
}

#[tauri::command]
pub async fn llm_decide(
    app: AppHandle,
    engine: String,
    model: String,
    schema: String,
    system: String,
    history: Vec<HistoryTurn>,
    phrase: String,
) -> Result<LlmDecision, String> {
    // схему строит фронтенд (enum каталога инструментов); кривую отбрасываем.
    // Обе константы валидны, но expect в команде — падение всего приложения
    // при panic="abort" при любой будущей правке SCHEMA.
    let schema_val: Value = serde_json::from_str(&schema)
        .or_else(|_| serde_json::from_str(SCHEMA))
        .map_err(|e| trf!("не разобрать схему решения: {e}", "could not parse the decision schema: {e}"))?;
    // саму фразу пользователя в stderr не пишем (может попасть в системный лог) — только размер
    eprintln!(
        "llm_decide: engine={engine} model={model} history={} phrase_len={}",
        history.len(),
        phrase.len()
    );
    tokio::task::spawn_blocking(move || {
        if engine == "ollama" {
            decide_ollama(&model, &schema_val, &system, &history, &phrase)
        } else {
            let model = resolve_model(&model)?;
            let port = ensure_running(&app, &model)?;
            decide_builtin(port, &schema_val, &system, &history, &phrase)
        }
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

fn decide_builtin(
    port: u16,
    schema: &Value,
    system: &str,
    history: &[HistoryTurn],
    phrase: &str,
) -> Result<LlmDecision, String> {
    let body = json!({
        "messages": chat_messages(system, history, phrase),
        "temperature": 0.5,
        "repeat_penalty": 1.1, // 3B любит зацикливаться на одной фразе
        "max_tokens": 512,
        "response_format": {
            "type": "json_schema",
            "json_schema": { "name": "artus_decision", "schema": schema },
        },
    });
    // генерация на CPU: 1.5B обычно 2–10 с, слабый ПК — дольше
    let resp = ureq::post(&format!("http://127.0.0.1:{port}/v1/chat/completions"))
        .timeout(Duration::from_secs(180))
        .send_json(body);
    let resp = match resp {
        Ok(r) => r,
        Err(ureq::Error::Status(code, r)) => {
            // тело ошибки llama-server: без него пользователь видит только «status code 400»
            let body = r.into_string().unwrap_or_default();
            if body.contains("exceeds the available context size") {
                return Err(tr!("Промт не влез в контекст модели — скажите «забудь разговор» и повторите, либо включите модель поменьше.", "The prompt does not fit the model context — say “forget the conversation” and try again, or switch to a smaller model.").into());
            }
            return Err(trf!(
                "сервер модели (HTTP {code}): {}",
                "model server (HTTP {code}): {}",
                body.chars().take(300).collect::<String>()
            ));
        }
        Err(e) => return Err(trf!("сервер модели: {e}", "model server: {e}")),
    };
    let v: Value = resp.into_json().map_err(|e| trf!("ответ модели: {e}", "model response: {e}"))?;
    let content = v["choices"][0]["message"]["content"]
        .as_str()
        .ok_or(tr!("модель вернула пустой ответ", "the model returned an empty response"))?;
    // полный ответ модели (может содержать данные пользователя) в stderr не пишем
    parse_decision(content)
}

// ── Движок Ollama (альтернатива, если уже установлена) ──────────────────────

fn decide_ollama(
    model: &str,
    schema: &Value,
    system: &str,
    history: &[HistoryTurn],
    phrase: &str,
) -> Result<LlmDecision, String> {
    let body = json!({
        "model": model,
        "messages": chat_messages(system, history, phrase),
        "stream": false,
        "format": schema,
        "options": { "temperature": 0.5, "num_ctx": 4096 },
    });
    let resp = ureq::post("http://127.0.0.1:11434/api/chat")
        .timeout(Duration::from_secs(60))
        .send_json(body)
        .map_err(|e| match e {
            ureq::Error::Transport(_) => {
                tr!("Ollama не отвечает. Запустите Ollama (ollama serve или приложение из ollama.com).", "Ollama is not responding. Start Ollama (ollama serve or the app from ollama.com).").to_string()
            }
            ureq::Error::Status(code, r) => {
                let body = r.into_string().unwrap_or_default();
                if code == 404 || body.contains("not found") {
                    trf!("Модель «{model}» не установлена. Выполните в терминале: ollama pull {model}", "Model “{model}” is not installed. Run in a terminal: ollama pull {model}")
                } else {
                    trf!("Ollama: ошибка {code}: {body}", "Ollama: error {code}: {body}")
                }
            }
        })?;
    let v: Value = resp.into_json().map_err(|e| trf!("ответ Ollama: {e}", "Ollama response: {e}"))?;
    let content = v["message"]["content"]
        .as_str()
        .ok_or(tr!("модель вернула пустой ответ", "the model returned an empty response"))?;
    parse_decision(content)
}

#[derive(Serialize)]
pub struct OllamaStatus {
    pub server_up: bool,
    pub model_installed: bool,
    pub models: Vec<String>,
}

#[tauri::command]
pub async fn ollama_status(model: String) -> Result<OllamaStatus, String> {
    tokio::task::spawn_blocking(move || ollama_status_once(&model))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

fn ollama_status_once(model: &str) -> Result<OllamaStatus, String> {
    let resp = match ureq::get("http://127.0.0.1:11434/api/tags")
        .timeout(Duration::from_secs(4))
        .call()
    {
        Ok(r) => r,
        Err(ureq::Error::Transport(_)) => {
            return Ok(OllamaStatus { server_up: false, model_installed: false, models: vec![] });
        }
        Err(e) => return Err(format!("Ollama: {e}")),
    };
    let v: Value = resp.into_json().map_err(|e| trf!("ответ Ollama: {e}", "Ollama response: {e}"))?;
    let models: Vec<String> = v["models"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|m| m["name"].as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let base = model.split(':').next().unwrap_or(model);
    let model_installed = models
        .iter()
        .any(|m| m == model || m.split(':').next().is_some_and(|b| b == base));
    Ok(OllamaStatus { server_up: true, model_installed, models })
}
