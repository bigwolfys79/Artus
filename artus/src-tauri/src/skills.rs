//! Этап 11: пользовательские навыки TOML-файлами.
//! Кладёте файл в `%APPDATA%\com.bigwo.artus\skills\*.toml` — команда появляется
//! без пересборки. Формат:
//!
//! ```toml
//! name = "Работа"
//! phrases = ["работа", "начать работу"]
//! [[steps]]
//! action = "openApp"
//! args = { name = "firefox" }
//! [[steps]]
//! action = "volume"
//! args = { action = "up" }
//! confirm = false          # опционально: подтверждать шаг
//! disabled = false         # опционально: выключить навык целиком
//! ```
//!
//! Валидация: action каждого шага должен быть известным инструментом каталога —
//! фронтенд сверяет со своим списком и отбрасывает чужие шаги в журнал.

use serde_json::{json, Value};

use crate::util::data_dir;
use crate::trf;

fn skills_dir(app: &tauri::AppHandle) -> std::path::PathBuf {
    let dir = data_dir(app).join("skills");
    let _ = std::fs::create_dir_all(&dir);
    dir
}

#[derive(serde::Deserialize)]
struct StepToml {
    action: String,
    #[serde(default)]
    args: toml::value::Table,
    #[serde(default)]
    confirm: bool,
}

#[derive(serde::Deserialize)]
struct SkillToml {
    name: String,
    #[serde(default)]
    phrases: Vec<String>,
    #[serde(default)]
    steps: Vec<StepToml>,
    #[serde(default)]
    disabled: bool,
}

/// Прочитать все навыки из папки skills\ и вернуть фронтенду в виде JSON.
/// Ошибки отдельных файлов не роняют остальные — попадают в поле "error".
#[tauri::command]
pub fn skills_list(app: tauri::AppHandle) -> Vec<Value> {
    let dir = skills_dir(&app);
    let mut out = Vec::new();
    let entries = match std::fs::read_dir(&dir) {
        Ok(e) => e,
        Err(_) => return out,
    };
    for entry in entries.flatten() {
        let p = entry.path();
        if p.extension().and_then(|e| e.to_str()) != Some("toml") {
            continue;
        }
        let raw = match std::fs::read_to_string(&p) {
            Ok(r) => r,
            Err(e) => {
                out.push(json!({ "file": file_name(&p), "error": trf!("не прочитать: {e}", "failed to read: {e}") }));
                continue;
            }
        };
        match toml::from_str::<SkillToml>(&raw) {
            Ok(sk) => {
                let steps: Vec<Value> = sk
                    .steps
                    .iter()
                    .map(|s| {
                        json!({
                            "action": s.action,
                            "args": Value::Object(
                                s.args.iter().map(|(k, v)| (k.clone(), toml_to_json(v))).collect(),
                            ),
                            "confirm": s.confirm,
                        })
                    })
                    .collect();
                out.push(json!({
                    "file": file_name(&p),
                    "name": sk.name,
                    "phrases": sk.phrases,
                    "steps": steps,
                    "disabled": sk.disabled,
                }));
            }
            Err(e) => {
                out.push(json!({ "file": file_name(&p), "error": trf!("не разобрать TOML: {e}", "failed to parse TOML: {e}") }));
            }
        }
    }
    out
}

/// Открыть папку навыков в проводнике — чтобы пользователь мог положить файл.
#[tauri::command]
pub fn skills_open_dir(app: tauri::AppHandle) -> Result<(), String> {
    crate::util::open_in_shell(skills_dir(&app).to_string_lossy().as_ref())
}

/// Заготовку навыка пишем в папку — пользователю остаётся открыть и поправить.
#[tauri::command]
pub fn skills_create_sample(app: tauri::AppHandle) -> Result<String, String> {
    let dir = skills_dir(&app);
    let file = dir.join("пример.toml");
    if file.exists() {
        return Ok(file.to_string_lossy().into_owned());
    }
    std::fs::write(
        &file,
        r#"# Навык АРТУСА: фраза-триггер → набор шагов (инструменты каталога).
# Уберите "disabled" или поставьте false, чтобы включить.
name = "Пример: рабочий режим"
phrases = ["рабочий режим"]
disabled = true

[[steps]]
action = "openUrl"
args = { url = "https://mail.google.com" }

[[steps]]
action = "volume"
args = { action = "up" }
"#,
    )
    .map_err(|e| trf!("не записать пример: {e}", "failed to write the sample: {e}"))?;
    Ok(file.to_string_lossy().into_owned())
}

fn file_name(p: &std::path::Path) -> String {
    p.file_name().map(|n| n.to_string_lossy().into_owned()).unwrap_or_default()
}

fn toml_to_json(v: &toml::Value) -> Value {
    match v {
        toml::Value::String(s) => json!(s),
        toml::Value::Integer(i) => json!(i),
        toml::Value::Float(f) => json!(f),
        toml::Value::Boolean(b) => json!(b),
        toml::Value::Datetime(d) => json!(d.to_string()),
        toml::Value::Array(a) => json!(a.iter().map(toml_to_json).collect::<Vec<_>>()),
        toml::Value::Table(t) => {
            json!(t.iter().map(|(k, v)| (k.clone(), toml_to_json(v))).collect::<serde_json::Map<String, Value>>())
        }
    }
}
