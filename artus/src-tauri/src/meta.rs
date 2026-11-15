use serde::Serialize;
use std::sync::OnceLock;
use tauri::AppHandle;
use tauri::Manager;

use crate::util::data_dir;
use crate::{tr, trf};

/// Origin главного окна, снятый ОДИН РАЗ в setup на главном потоке.
/// Кросс-потоковый getter `WebviewWindow::url()` из async-команд идёт через
/// event-proxy цикла событий и на старте приложения гонкой теряет сообщение —
/// команда зависает навсегда в ожидании ответа (окно выбора не открывалось).
/// Поэтому все builder-окна берут базу отсюда.
static MAIN_ORIGIN: OnceLock<String> = OnceLock::new();

/// Запомнить origin главного окна (вызывать из setup — главный поток,
/// там url() выполняется напрямую, без proxy).
pub fn cache_main_origin(app: &AppHandle) {
    if let Some(m) = app.get_webview_window("main") {
        if let Ok(u) = m.url() {
            let _ = MAIN_ORIGIN.set(u.origin().ascii_serialization());
        }
    }
}

/// База для адресов дополнительных окон. В dev — devUrl из конфига: url()
/// главного окна в setup гонкой может поймать tauri.localhost до завершения
/// навигации, и окна настроек/справки уходили в asset-протокол без встроенных
/// ассетов («asset not found: index.html», кейс 15.11.2026). В production
/// devUrl нет — берём кеш origin главного окна, при пустом кеше —
/// стандартный origin встроенных ассетов.
fn main_base(app: &tauri::AppHandle) -> tauri::Url {
    if let Some(dev) = &app.config().build.dev_url {
        return dev.clone();
    }
    MAIN_ORIGIN
        .get()
        .and_then(|s| s.parse().ok())
        .unwrap_or_else(|| "http://tauri.localhost/".parse().expect("static url"))
}

/// Отладочная диагностика — в отдельный файл, НЕ в пользовательские заметки
/// (notes.md читается командой «прочитай заметки» и показывается пользователю).
fn debug_log(app: &AppHandle, msg: &str) {
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(data_dir(app).join("debug.log"))
    {
        let _ = writeln!(f, "[{}] {}", now_string(), msg);
    }
}

/// Трассировка для диагностики зависаний: фронт пишет метки в debug.log
/// (вместе с метками Rust-стороной видно, кто остановился первым).
#[tauri::command]
pub fn debug_trace(app: AppHandle, msg: String) {
    debug_log(&app, &msg);
}

/// Окно выбора с нумерованным списком (тема АРТУСА): «открой канал на твиче
/// самойлов» → список кандидатов, клик или голосовой номер → выбор уходит
/// в главное окно событием picker-choice. Списокitems рендерит picker.html
/// (данные — через localStorage: он общий для всех окон приложения).
#[tauri::command]
pub fn picker_close(app: tauri::AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("picker") {
        let _ = w.close();
    }
    Ok(())
}

#[tauri::command(async)]
pub async fn open_picker(app: tauri::AppHandle, title: String, items: Vec<String>) -> Result<(), String> {
    let log = |msg: &str| debug_log(&app, msg);
    log("picker: open_picker called");
    if let Some(w) = app.get_webview_window("picker") {
        let _ = w.close(); // перерисовываем заново с новым списком
    }
    let base = main_base(&app);
    let url = base
        .join("picker.html")
        .map_err(|e| trf!("не собрать адрес окна выбора: {e}", "failed to build the picker URL: {e}"))?;
    log(&format!("picker url: {url}"));
    // позиция: рядом с окном АРТУСА
    let mut pos: Option<(f64, f64)> = None;
    if let Some(m) = app.get_webview_window("main") {
        if let (Ok(p), Ok(s)) = (m.outer_position(), m.outer_size()) {
            let scale = m.scale_factor().unwrap_or(1.0);
            let gap = 16.0 * scale;
            let sw = 380.0 * scale;
            let mut px = p.x as f64 + s.width as f64 + gap;
            if let Ok(Some(mon)) = m.current_monitor() {
                let right = mon.position().x as f64 + mon.size().width as f64;
                if px + sw > right {
                    px = p.x as f64 - sw - gap;
                }
            }
            let x = (px.max(0.0)) / scale;
            let y = (p.y as f64).max(0.0) / scale;
            pos = Some((x, y));
        }
    }
    // ВАЖНО: additional_browser_args должны совпадать со всеми окнами —
    // WebView2 создаёт ОДНУ среду браузера; разные аргументы = конфликт
    // (0x8007139F / «localhost отказано», ломало и главное окно при старте)
    let mut builder =
        tauri::WebviewWindowBuilder::new(&app, "picker", tauri::WebviewUrl::External(url))
            .title(if title.is_empty() { "АРТУС — выбор".into() } else { title })
            .inner_size(380.0, 100.0 + 52.0 * items.len().min(6) as f64)
            .additional_browser_args("--autoplay-policy=no-user-gesture-required");
    if let Some((x, y)) = pos {
        builder = builder.position(x, y);
    }
    let res = builder.build().map_err(|e| {
        log(&format!("picker build: {e}"));
        trf!("не открыть окно выбора: {e}", "failed to open the picker window: {e}")
    });
    log(&format!("picker build: {}", if res.is_ok() { "OK" } else { "FAILED" }));
    if let Ok(w) = &res {
        log(&format!(
            "picker state: visible={:?} title={:?} pos={:?}",
            w.is_visible(),
            w.title(),
            w.outer_position()
        ));
        // диагностика: кто закрывает окно выбора сразу после создания
        let app2 = app.clone();
        w.on_window_event(move |e| {
            let msg = match e {
                tauri::WindowEvent::CloseRequested { .. } => "picker event: CloseRequested",
                tauri::WindowEvent::Destroyed => "picker event: Destroyed",
                tauri::WindowEvent::Focused(false) => "picker event: unfocused",
                _ => return,
            };
            if let Ok(mut f) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .open(crate::util::data_dir(&app2).join("debug.log"))
            {
                use std::io::Write;
                let _ = writeln!(f, "[picker] {msg}");
            }
        });
    }
    res.map(|_| ())
}

/// Открыть настройки отдельным окном (или поднять уже открытое).
/// ВАЖНО: async — синхронная команда выполняется в главном потоке, и
/// WebviewWindowBuilder::build() блокирует цикл событий: окно создаётся белым,
/// а главное зависает. Из async-команды создание уходит в рабочий поток.
#[tauri::command]
pub async fn open_settings(app: tauri::AppHandle) -> Result<(), String> {
    // диагностика белого окна: пишем URL обоих окон (в debug.log, не в заметки)
    let log = |msg: &str| debug_log(&app, msg);
    if let Some(w) = app.get_webview_window("settings") {
        log(&format!("settings exists, url={:?}", w.url()));
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        return Ok(());
    }
    // ВАЖНО: WebviewUrl::App у builder-окон резолвится в about:blank (квирк
    // Tauri 2.12) — поэтому строим полный URL из origin главного окна.
    let base = main_base(&app);
    let url = base
        .join("index.html")
        .map_err(|e| trf!("не собрать адрес настроек: {e}", "failed to build the settings URL: {e}"))?;
    // позиция: рядом с окном АРТУСА (справа; не влезает в монитор — слева)
    let mut pos: Option<(f64, f64)> = None;
    if let Some(m) = app.get_webview_window("main") {
        if let (Ok(p), Ok(s)) = (m.outer_position(), m.outer_size()) {
            let scale = m.scale_factor().unwrap_or(1.0);
            let gap = 16.0 * scale;
            let sw = 420.0 * scale; // ширина окна настроек (физ. пиксели)
            let mut px = p.x as f64 + s.width as f64 + gap;
            if let Ok(Some(mon)) = m.current_monitor() {
                let right = mon.position().x as f64 + mon.size().width as f64;
                if px + sw > right {
                    px = p.x as f64 - sw - gap; // слева от АРТУСА
                }
            }
            let x = (px.max(0.0)) / scale;
            let y = (p.y as f64).max(0.0) / scale;
            pos = Some((x, y));
        }
    }
    let mut builder =
        tauri::WebviewWindowBuilder::new(&app, "settings", tauri::WebviewUrl::External(url))
            .title("АРТУС — настройки");
    if let Some((x, y)) = pos {
        builder = builder.position(x, y);
    }
    let w = builder
    .inner_size(420.0, 800.0)
    .min_inner_size(380.0, 500.0)
    .resizable(true)
    // ОБЯЗАТЕЛЬНО те же аргументы, что у главного окна: WebView2 требует
    // одинаковые аргументы для всех окон приложения, иначе 0x8007139F
    // («группа или ресурс не в нужном состоянии») и белое окно.
    .additional_browser_args("--autoplay-policy=no-user-gesture-required")
    .build()
    .map_err(|e| trf!("не создать окно настроек: {e}", "failed to create the settings window: {e}"))?;
    log(&format!("settings created, url={:?}", w.url()));
    if let Some(m) = app.get_webview_window("main") {
        log(&format!("main url={:?}", m.url()));
    }
    Ok(())
}

/// Открыть окно справки («Артус, справка») — те же аргументы окна, что и у
/// настроек/главного окна, иначе WebView2 0x8007139F и белое окно.
#[tauri::command]
pub async fn open_help(app: AppHandle) -> Result<(), String> {
    let log = |msg: &str| debug_log(&app, msg);
    if let Some(w) = app.get_webview_window("help") {
        let _ = w.show();
        let _ = w.unminimize();
        let _ = w.set_focus();
        return Ok(());
    }
    let base = main_base(&app);
    let url = base
        .join("index.html")
        .map_err(|e| trf!("не собрать адрес справки: {e}", "failed to build the help URL: {e}"))?;
    // позиция: слева от главного окна (настройки открываются справа)
    let mut pos: Option<(f64, f64)> = None;
    if let Some(m) = app.get_webview_window("main") {
        if let (Ok(p), Ok(s)) = (m.outer_position(), m.outer_size()) {
            let scale = m.scale_factor().unwrap_or(1.0);
            let gap = 16.0 * scale;
            let sw = 620.0 * scale;
            let mut px = p.x as f64 - sw - gap;
            if let Ok(Some(mon)) = m.current_monitor() {
                if px < mon.position().x as f64 {
                    px = p.x as f64 + s.width as f64 + gap; // не влезает слева — справа
                }
            }
            let x = (px.max(0.0)) / scale;
            let y = (p.y as f64).max(0.0) / scale;
            pos = Some((x, y));
        }
    }
    let mut builder =
        tauri::WebviewWindowBuilder::new(&app, "help", tauri::WebviewUrl::External(url.clone()))
            .title("АРТУС — справка");
    if let Some((x, y)) = pos {
        builder = builder.position(x, y);
    }
    builder
        .inner_size(620.0, 760.0)
        .min_inner_size(420.0, 500.0)
        .resizable(true)
        .additional_browser_args("--autoplay-policy=no-user-gesture-required")
        .build()
        .map_err(|e| trf!("не создать окно справки: {e}", "failed to create the help window: {e}"))?;
    log(&format!("help created, url={url:?}"));
    Ok(())
}

/// Закрыть окно справки голосом («закрой справку»).
#[tauri::command]
pub async fn close_help(app: AppHandle) -> Result<(), String> {
    if let Some(w) = app.get_webview_window("help") {
        let _ = w.close();
    }
    Ok(())
}

#[derive(Serialize)]
pub struct LogEntry {
    pub ts: String,
    /// "user" — фраза пользователя, "artus" — ответ/действие АРТУСа
    pub kind: String,
    pub text: String,
    pub ok: bool,
    pub detail: String,
}

fn now_string() -> String {
    let d = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    // Форматируем UTC вручную: ГГГГ-ММ-ДД ЧЧ:ММ:СС
    let days = d / 86400;
    let rem = d % 86400;
    let (h, m, s) = (rem / 3600, (rem % 3600) / 60, rem % 60);
    let (y, mo, dy) = civil_from_days(days as i64);
    format!("{y:04}-{mo:02}-{dy:02} {h:02}:{m:02}:{s:02} UTC")
}

pub fn civil_from_days(z: i64) -> (i64, u32, u32) {    let z = z + 719468;
    let era = if z >= 0 { z } else { z - 146096 } / 146097;
    let doe = (z - era * 146097) as u64;
    let yoe = (doe - doe / 1460 + doe / 36524 - doe / 146096) / 365;
    let y = yoe as i64 + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = (doy - (153 * mp + 2) / 5 + 1) as u32;
    let m = if mp < 10 { mp + 3 } else { mp - 9 } as u32;
    (if m <= 2 { y + 1 } else { y }, m, d)
}

/// Ротация журнала: не даём JSONL расти годами (get_log читал весь файл в память).
const LOG_MAX_BYTES: u64 = 2 * 1024 * 1024;
const LOG_KEEP_LINES: usize = 1000;

fn rotate_log_if_needed(path: &std::path::Path) {
    use std::io::{BufRead, BufReader};
    let Ok(meta) = std::fs::metadata(path) else { return };
    if meta.len() <= LOG_MAX_BYTES {
        return;
    }
    let Ok(f) = std::fs::File::open(path) else { return };
    let lines: Vec<String> = BufReader::new(f)
        .lines()
        .filter_map(|l| l.ok())
        .collect();
    let skip = lines.len().saturating_sub(LOG_KEEP_LINES);
    let tail: Vec<String> = lines.into_iter().skip(skip).collect();
    let _ = std::fs::write(path, tail.join("\n") + "\n");
}

#[tauri::command]
pub fn log_command(
    app: AppHandle,
    text: String,
    ok: bool,
    kind: Option<String>,
    detail: Option<String>,
) -> Result<(), String> {
    let path = data_dir(&app).join("artus.log.jsonl");
    rotate_log_if_needed(&path);
    let line = format!(
        "{{\"ts\":\"{}\",\"kind\":{},\"text\":{},\"ok\":{},\"detail\":{}}}\n",
        now_string(),
        serde_json::to_string(&kind.unwrap_or_else(|| "user".into()))
            .unwrap_or_else(|_| "\"user\"".into()),
        serde_json::to_string(&text).unwrap_or_else(|_| "\"\"".into()),
        ok,
        serde_json::to_string(&detail.unwrap_or_default()).unwrap_or_else(|_| "\"\"".into()),
    );
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(&path)
        .map_err(|e| e.to_string())?;
    f.write_all(line.as_bytes()).map_err(|e| e.to_string())
}

#[tauri::command]
pub fn clear_log(app: AppHandle) -> Result<String, String> {
    std::fs::write(data_dir(&app).join("artus.log.jsonl"), "").map_err(|e| e.to_string())?;
    Ok(tr!("Журнал очищен", "Log cleared"))
}

#[tauri::command]
pub fn get_log(app: AppHandle, limit: Option<usize>) -> Result<Vec<LogEntry>, String> {
    let path = data_dir(&app).join("artus.log.jsonl");
    let content = std::fs::read_to_string(&path).unwrap_or_default();
    let mut entries: Vec<LogEntry> = content
        .lines()
        .filter_map(|l| {
            let v: serde_json::Value = serde_json::from_str(l).ok()?;
            Some(LogEntry {
                ts: v.get("ts")?.as_str()?.to_string(),
                kind: v
                    .get("kind")
                    .and_then(|x| x.as_str())
                    .unwrap_or("user")
                    .to_string(),
                text: v.get("text")?.as_str()?.to_string(),
                ok: v.get("ok").and_then(|x| x.as_bool()).unwrap_or(true),
                detail: v
                    .get("detail")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
            })
        })
        .collect();
    entries.reverse();
    entries.truncate(limit.unwrap_or(50));
    Ok(entries)
}

#[tauri::command]
pub fn append_note(app: AppHandle, text: &str) -> Result<String, String> {
    use std::io::Write;
    let mut f = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(data_dir(&app).join("notes.md"))
        .map_err(|e| e.to_string())?;
    writeln!(f, "- [{}] {}", now_string(), text).map_err(|e| e.to_string())?;
    Ok(tr!("Заметка сохранена", "Note saved"))
}

#[tauri::command]
pub fn read_notes(app: AppHandle) -> Result<String, String> {
    Ok(std::fs::read_to_string(data_dir(&app).join("notes.md")).unwrap_or_default())
}

#[tauri::command]
pub fn notify(app: AppHandle, title: &str, body: &str) -> Result<(), String> {
    use tauri_plugin_notification::NotificationExt;
    app.notification()
        .builder()
        .title(title)
        .body(body)
        .show()
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn clipboard_write(app: AppHandle, text: &str) -> Result<(), String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    app.clipboard()
        .write_text(text)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn clipboard_read(app: AppHandle) -> Result<String, String> {
    use tauri_plugin_clipboard_manager::ClipboardExt;
    app.clipboard().read_text().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn civil_from_days_known_dates() {
        assert_eq!(civil_from_days(0), (1970, 1, 1)); // эпоха Unix
        // опорные точки: 2024-01-01, 2026-11-03, високосное 29 февраля
        assert_eq!(civil_from_days(19_723), (2024, 1, 1));
        assert_eq!(civil_from_days(20_760), (2026, 11, 3));
        assert_eq!(civil_from_days(19_782), (2024, 2, 29));
    }
}
