//! Управление браузером Firefox через WebDriver BiDi.
//! Firefox (96+) при запуске с `--remote-debugging-port` открывает WebSocket
//! ws://127.0.0.1:<port>/session с протоколом WebDriver BiDi: вкладки,
//! навигация, выполнение JS на странице, нажатия клавиш. Аналог CDP у
//! Chromium, но родной для Firefox. WebSocket-клиент — tokio-tungstenite,
//! уже используется пультом (remote.rs), новых крейтов не нужно.
//!
//! Схема работы:
//! •Firefox не запущен с отладочным портом → запускаем сами с отдельным
//!  профилем (не мешает основному профилю пользователя), запоминаем PID;
//! •при каждом вызове — один общий WebSocket-коннект, команды с инкрементным id;
//! •«закрой браузер» гасит только тот экземпляр, что запустили мы.
//!
//! Ввод текста — через script.evaluate (execCommand('insertText') с fallback
//! на прямой set value + события input/change); Enter — настоящий keyDown
//! через input.performActions, чтобы сработали обработчики чатов.

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::future::Future;
use std::path::PathBuf;
use std::pin::Pin;
use std::time::Duration;
use tokio::net::TcpStream;
use tokio::sync::Mutex;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::{connect_async, MaybeTlsStream, WebSocketStream};

use crate::util::CreationFlags;
use crate::{tr, trf};

const PORT: u16 = 9222;
const TABS_LIMIT: usize = 40; // защита от бесконечных перечислений
const CMD_TIMEOUT: Duration = Duration::from_secs(20);

/// TCP connect с таймаутом (стандартный блокирующий — без async-возни).
fn port_open() -> bool {
    std::net::TcpStream::connect_timeout(
        &std::net::SocketAddr::from(([127, 0, 0, 1], PORT)),
        Duration::from_millis(400),
    )
    .is_ok()
}

fn firefox_exe() -> Option<PathBuf> {
    // 1) стандартные пути (быстро, без процессов)
    for p in [
        r"C:\Program Files\Mozilla Firefox\firefox.exe",
        r"C:\Program Files (x86)\Mozilla Firefox\firefox.exe",
    ] {
        let pb = PathBuf::from(p);
        if pb.exists() {
            return Some(pb);
        }
    }
    // 2) App Paths из реестра (куда бы ни установили)
    let out = std::process::Command::new("reg")
        .args([
            "query",
            r"HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\App Paths\firefox.exe",
            "/ve",
        ])
        .creation_flags(0x08000000)
        .output()
        .ok()?;
    let text = String::from_utf8_lossy(&out.stdout);
    let line = text.lines().find(|l| l.contains("REG_SZ"))?;
    let path = line.split("REG_SZ").nth(1)?.trim().to_string();
    if !path.is_empty() && PathBuf::from(&path).exists() {
        return Some(PathBuf::from(path));
    }
    None
}

static LAUNCHED_PID: Mutex<Option<u32>> = Mutex::const_new(None);

/// Последняя активная вкладка (создали/переключились) — чтобы клавиши и ввод
/// уходили именно в неё, а не в первую вкладку окна.
static LAST_ACTIVE: Mutex<Option<String>> = Mutex::const_new(None);

async fn launched_pid() -> Option<u32> {
    *LAUNCHED_PID.lock().await
}

async fn set_launched_pid(pid: Option<u32>) {
    *LAUNCHED_PID.lock().await = pid;
}

fn pid_alive(pid: u32) -> bool {
    std::process::Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH"])
        .creation_flags(0x08000000)
        .output()
        .map(|o| {
            let s = String::from_utf8_lossy(&o.stdout);
            s.contains(&pid.to_string())
        })
        .unwrap_or(false)
}

/// Запущен ли какой-нибудь firefox.exe.
fn firefox_running() -> bool {
    std::process::Command::new("tasklist")
        .args(["/FI", "IMAGENAME eq firefox.exe", "/NH"])
        .creation_flags(0x08000000)
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).to_lowercase().contains("firefox.exe"))
        .unwrap_or(false)
}

/// Папка ОСНОВНОГО профиля Firefox (с закладками/паролями пользователя):
/// [InstallXXX] Default=Profiles/xxx.default-release из %APPDATA%\Mozilla\Firefox\profiles.ini.
fn default_profile_dir() -> Option<PathBuf> {
    use std::collections::HashMap;
    let root = PathBuf::from(std::env::var("APPDATA").ok()?)
        .join("Mozilla")
        .join("Firefox");
    let ini = std::fs::read_to_string(root.join("profiles.ini")).ok()?;
    let mut install_default: Option<String> = None;
    let mut named_default: Option<String> = None;
    let mut path_of: HashMap<String, String> = HashMap::new();
    let mut section = String::new();
    for line in ini.lines() {
        let l = line.trim();
        if l.starts_with('[') {
            section = l.trim_start_matches('[').trim_end_matches(']').to_string();
            continue;
        }
        if let Some(v) = l.strip_prefix("Path=") {
            path_of.insert(section.clone(), v.trim().to_string());
        }
        if let Some(v) = l.strip_prefix("Default=") {
            let v = v.trim();
            if section.to_lowercase().starts_with("install") {
                install_default.get_or_insert(v.to_string());
            } else if v == "1" {
                if let Some(p) = path_of.get(&section) {
                    named_default.get_or_insert(p.clone());
                }
            }
        }
    }
    let rel = install_default.or(named_default)?;
    // подстраховка: profiles.ini — доверенный конфиг Firefox, но обход
    // каталогов через ".." не разрешаем в любом случае
    if rel.split(['/', '\\']).any(|c| c == "..") {
        return None;
    }
    let p = PathBuf::from(&rel);
    Some(if p.is_absolute() { p } else { root.join(p) })
}

/// Запустить Firefox с ОСНОВНЫМ профилем пользователя и отладочным портом —
/// ТОЛЬКО если Firefox сейчас закрыт (договорённость: работающий Firefox
/// под управление не берём и не перезапускаем — у пользователя свои вкладки
/// и несохранённые формы; закрыт = нечего терять).
async fn ensure_firefox(_app: &tauri::AppHandle) -> Result<(), String> {
    if port_open() {
        return Ok(());
    }
    let exe = firefox_exe().ok_or(
        // [no-firefox] — код для фронта (фронт матчит его, а не русскую подстроку)
        format!("[no-firefox] {}", tr!("Firefox не найден. Установите Firefox (https://www.mozilla.org/firefox) — после этого я смогу управлять вкладками.", "Firefox not found. Install Firefox (https://www.mozilla.org/firefox) — then I will be able to manage tabs.")),
    )?;
    if firefox_running() {
        // [firefox-unmanaged] — код для фронта: не перезапускаем чужую сессию
        return Err(
            format!("[firefox-unmanaged] {}", tr!("Firefox открыт без режима управления — ваш браузер я не перезапускаю. Читать и нажимать в нём не могу; открыть нужную вкладку обычным способом — могу.", "Firefox is open without remote control mode — I no longer restart your browser. I cannot read or click in it, but I can open the tab the usual way.")).into(),
        );
    }
    let profile = default_profile_dir().ok_or(
        tr!("Не нашла основной профиль Firefox (%APPDATA%\\Mozilla\\Firefox\\profiles.ini).", "Could not find the main Firefox profile (%APPDATA%\\Mozilla\\Firefox\\profiles.ini)."),
    )?;
    let child = std::process::Command::new(&exe)
        .args([
            "--profile",
            &profile.to_string_lossy(),
            "--remote-debugging-port",
            &PORT.to_string(),
        ])
        // без этого Firefox запрещает удалённое переключение вкладок и
        // поднятие окон (browsingContext.activate → "System access is required")
        .env("MOZ_REMOTE_ALLOW_SYSTEM_ACCESS", "1")
        .spawn()
        .map_err(|e| trf!("не удалось запустить Firefox: {e}", "failed to launch Firefox: {e}"))?;
    let pid = child.id();
    set_launched_pid(Some(pid)).await;
    // ждём, пока поднимется отладочный порт
    for _ in 0..50 {
        if port_open() {
            return Ok(());
        }
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    // [no-debug-port] — код для фронта
    Err(format!("[no-debug-port] {}", tr!("Firefox запустился, но отладочный порт не открылся. Закройте Firefox полностью и попробуйте снова.", "Firefox started, but the debugging port did not open. Close Firefox completely and try again.")).into())
}

// ── BiDi-клиент ─────────────────────────────────────────────────

struct Bidi {
    ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
    next_id: u64,
}

impl Bidi {
    async fn connect() -> Result<Self, String> {
        let url = format!("ws://127.0.0.1:{PORT}/session");
        let (ws, _) = connect_async(url)
            .await
            .map_err(|e| trf!("не подключиться к Firefox ({PORT}): {e}", "could not connect to Firefox ({PORT}): {e}"))?;
        let mut client = Bidi { ws, next_id: 1 };
        client
            .call("session.new", json!({ "capabilities": {} }))
            .await
            .map_err(|e| trf!("Firefox отказал в сессии: {e}", "Firefox refused the session: {e}"))?;
        Ok(client)
    }

    /// Отправить команду и дождаться ответа с тем же id (события пропускаем).
    async fn call(&mut self, method: &str, params: Value) -> Result<Value, String> {
        let id = self.next_id;
        self.next_id += 1;
        let msg = json!({ "id": id, "method": method, "params": params });
        self.ws
            .send(Message::text(msg.to_string()))
            .await
            .map_err(|e| trf!("связь с Firefox потеряна: {e}", "connection to Firefox lost: {e}"))?;
        loop {
            let incoming = tokio::time::timeout(CMD_TIMEOUT, self.ws.next())
                .await
                .map_err(|_| tr!("Firefox не отвечает (таймаут)", "Firefox is not responding (timeout)"))?
                .ok_or(tr!("соединение с Firefox закрылось", "connection to Firefox closed"))?
                .map_err(|e| trf!("ошибка связи: {e}", "connection error: {e}"))?;
            let text = match incoming {
                Message::Text(t) => t,
                Message::Ping(_) | Message::Pong(_) | Message::Binary(_) => continue,
                Message::Close(_) => return Err(tr!("Firefox закрыл соединение", "Firefox closed the connection").into()),
                other => {
                    let _ = other; // Frame-варианты не приходят на этом уровне
                    continue;
                }
            };
            let v: Value = serde_json::from_str(&text).map_err(|e| trf!("кривой ответ: {e}", "malformed response: {e}"))?;
            if v["id"].as_u64() != Some(id) {
                continue; // событие или ответ другой команды
            }
            return match v["type"].as_str() {
                Some("success") => Ok(v["result"].clone()),
                Some("error") => Err(trf!(
                    "Firefox: {} ({})",
                    "Firefox: {} ({})",
                    v["message"].as_str().unwrap_or("error"),
                    v["error"].as_str().unwrap_or("unknown")
                )),
                _ => Err(tr!("неизвестный формат ответа Firefox", "unknown response format from Firefox").into()),
            };
        }
    }
}

static BIDI: Mutex<Option<Bidi>> = Mutex::const_new(None);

async fn with_bidi<T, F>(
    app: &tauri::AppHandle,
    f: F,
) -> Result<T, String>
where
    F: for<'a> FnOnce(
        &'a mut Bidi,
    ) -> Pin<Box<dyn Future<Output = Result<T, String>> + Send + 'a>>,
{
    ensure_firefox(app).await?;
    let mut guard = BIDI.lock().await;
    if guard.is_none() {
        *guard = Some(Bidi::connect().await.map_err(|e| {
            // коннект не удался — на следующем вызове попробуем заново
            e
        })?);
    }
    let client = guard.as_mut().expect("bidi none");
    match f(client).await {
        Ok(v) => Ok(v),
        Err(e) => {
            // связь могла умереть — сбрасываем коннект, следующий вызов
            // переподключится. Русские подстроки хрупки (переформулировка
            // ошибки ломала реконнект) — добавляем и английские эквиваленты
            let lower = e.to_lowercase();
            if ["связь", "соединен", "таймаут", "закрыл", "ошибка связи", "timeout", "closed", "connection", "reset", "timed out"]
                .iter()
                .any(|k| lower.contains(k))
            {
                *guard = None;
            }
            Err(e)
        }
    }
}

/// Список вкладок: getTree даёт верхнеуровневые контексты (вкладки),
/// заголовок берём скриптом в каждой (getTree заголовок не отдаёт).
async fn list_tabs(client: &mut Bidi) -> Result<Vec<(String, String, String)>, String> {
    let tree = client
        .call("browsingContext.getTree", json!({ "maxDepth": 0 }))
        .await?;
    let contexts = tree["contexts"]
        .as_array()
        .cloned()
        .unwrap_or_default();
    let mut tabs = Vec::new();
    for c in contexts.iter().take(TABS_LIMIT) {
        let ctx = c["context"].as_str().unwrap_or("").to_string();
        let url = c["url"].as_str().unwrap_or("").to_string();
        if ctx.is_empty() {
            continue;
        }
        let title = eval_string(client, &ctx, "document.title").await.unwrap_or_default();
        tabs.push((ctx, title, url));
    }
    Ok(tabs)
}

/// script.evaluate, возвращающий строку (или пустую строку при ошибке).
async fn eval_string(client: &mut Bidi, ctx: &str, expression: &str) -> Result<String, String> {
    let res = client
        .call(
            "script.evaluate",
            json!({
                "expression": expression,
                "target": { "context": ctx },
                "awaitPromise": true
            }),
        )
        .await?;
    // BiDi: {"result": {"result": {"type": "string", "value": "..."}}}
    let rv = &res["result"];
    match rv["type"].as_str() {
        Some("string") => Ok(rv["value"].as_str().unwrap_or("").to_string()),
        Some("undefined") | Some("null") => Ok(String::new()),
        _ => {
            if !res["exceptionDetails"].is_null() {
                return Err(trf!(
                    "ошибка скрипта: {}",
                    "script error: {}",
                    res["exceptionDetails"]["text"].as_str().unwrap_or("?")
                ));
            }
            Ok(String::new())
        }
    }
}

/// JS-литерал строки: JSON-кодирование — валидный литерал и для JS.
fn js_str(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| "\"\"".into())
}

/// Ввести текст в элемент в фокусе: execCommand('insertText') — работает и в
/// input, и в contenteditable (чаты), сохраняя историю отмены редактора.
fn type_expression(text: &str) -> String {
    format!(
        r#"(() => {{
  const el = document.activeElement;
  if (!el || el === document.body || el === document.documentElement) return "no-focus";
  el.focus();
  if (el.isContentEditable || el.closest?.("[contenteditable]")) {{
    document.execCommand("insertText", false, {t});
    return "ok";
  }}
  if (el.tagName === "INPUT" || el.tagName === "TEXTAREA") {{
    if (document.execCommand("insertText", false, {t})) return "ok";
    const proto = el.tagName === "INPUT" ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
    if (!setter) return "no-setter";
    setter.call(el, (el.value || "") + {t});
    el.dispatchEvent(new Event("input", {{ bubbles: true }}));
    el.dispatchEvent(new Event("change", {{ bubbles: true }}));
    return "ok";
  }}
  return "no-input";
}})()"#,
        t = js_str(text)
    )
}

// ── Tauri-команды ───────────────────────────────────────────────

/// Поднять окно Firefox наверх и дать ему фокус: browsingContext.activate
/// переключает вкладку ВНУТРИ Firefox, но окно ОС не поднимает.
async fn raise_window() {
    let pid = launched_pid().await;
    let _ = tokio::task::spawn_blocking(move || {
        // свой экземпляр — по PID (не трогаем окно пользователя, если у него
        // открыт свой Firefox); иначе — любое окно Firefox
        let find = pid
            .map(|p| format!("Get-Process -Id {p} -ErrorAction SilentlyContinue"))
            .unwrap_or_else(|| "Get-Process -Name firefox -ErrorAction SilentlyContinue".into());
        let script = format!(
            r#"$ErrorActionPreference='SilentlyContinue'
$p = {find} | Where-Object {{ $_.MainWindowHandle -ne 0 }} | Select-Object -First 1
if ($p) {{
  Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public class ArtusWin {{
  [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int cmd);
}}
"@
  [ArtusWin]::ShowWindow($p.MainWindowHandle, 9) | Out-Null
  [ArtusWin]::SetForegroundWindow($p.MainWindowHandle) | Out-Null
  Write-Output ok
}}"#
        );
        crate::util::ps(&script)
    })
    .await;
}

/// Статус: запущен ли наш Firefox и есть ли связь BiDi.
#[tauri::command]
pub async fn browser_status(_app: tauri::AppHandle) -> Value {
    let our_pid = launched_pid().await;
    let running = port_open() || our_pid.map(pid_alive).unwrap_or(false);
    let connected = {
        let g = BIDI.lock().await;
        g.is_some() && port_open()
    };
    json!({ "running": running, "connected": connected, "pid": our_pid })
}

/// Выбрать рабочую вкладку: (1) запомненная активная; (2) видимая —
/// visibilityState == "visible" у выбранной вкладки окна; (3) первая.
/// Выбор запоминается: клавиши/ввод/чтение идут куда надо, а не в первую вкладку.
async fn pick_ctx(client: &mut Bidi) -> Result<(String, String, String), String> {
    let tabs = list_tabs(client).await?;
    if tabs.is_empty() {
        return Err(tr!("в Firefox нет открытых вкладок", "no open tabs in Firefox").into());
    }
    let remembered = LAST_ACTIVE.lock().await.clone();
    if let Some(id) = remembered {
        if let Some(t) = tabs.iter().find(|(c, _, _)| *c == id) {
            return Ok(t.clone());
        }
    }
    for (ctx, title, url) in &tabs {
        if let Ok(v) = eval_string(client, ctx, "document.visibilityState").await {
            if v == "visible" {
                let chosen = (ctx.clone(), title.clone(), url.clone());
                *LAST_ACTIVE.lock().await = Some(chosen.0.clone());
                return Ok(chosen);
            }
        }
    }
    let chosen = tabs[0].clone();
    *LAST_ACTIVE.lock().await = Some(chosen.0.clone());
    Ok(chosen)
}

/// Отправить клавишу (keyDown+keyUp) в контекст вкладки.
async fn send_key(client: &mut Bidi, ctx: &str, value: &str) -> Result<(), String> {
    client
        .call(
            "input.performActions",
            json!({
                "context": ctx,
                "actions": [{ "type": "key", "id": "k", "actions": [
                    { "type": "keyDown", "value": value },
                    { "type": "keyUp", "value": value }
                ]}]
            }),
        )
        .await
        .map(|_| ())
}

/// Состояние видео в активной вкладке: "none" | "playing" | "paused".
async fn video_state(client: &mut Bidi, ctx: &str) -> String {
    eval_string(
        client,
        ctx,
        r#"(function(){
  var vs = [].slice.call(document.querySelectorAll("video"))
    .filter(function(v){ return v.duration > 0 && isFinite(v.duration); });
  if (!vs.length) return "none";
  var v = vs.find(function(x){ return !x.paused; }) || vs[0];
  return v.paused ? "paused" : "playing";
})()"#,
    )
    .await
    .unwrap_or_else(|_| "none".into())
}

/// Открыть URL в новой вкладке (и переключиться на неё).
#[tauri::command]
/// Открыть вкладку БЕЗ управляемого режима (договорённость: Firefox не
/// перезапускаем и не берём под управление ради открытия страницы):
/// • Firefox работает → `firefox.exe -new-tab <url>` — новая вкладка в
///   РАБОТАЮЩЕМ экземпляре, без рестарта и без отладочного порта;
/// • Firefox закрыт → запускаем его сразу с этим адресом.
/// Управляемый путь (BiDi) остался только для чтения/кликов/вкладок.
pub async fn browser_open(_app: tauri::AppHandle, url: String) -> Result<String, String> {
    let url = if url.contains("://") || url.starts_with("about:") || url.starts_with("data:") {
        url
    } else {
        format!("https://{url}")
    };
    // схема обязательна: URL уходит аргументом в firefox.exe
    if !url.starts_with("http://") && !url.starts_with("https://") && !url.starts_with("about:") {
        return Err(tr!("открываю только http/https-адреса", "only http/https addresses can be opened"));
    }
    let exe = firefox_exe().ok_or(
        format!("[no-firefox] {}", tr!("Firefox не найден. Установите Firefox (https://www.mozilla.org/firefox) — после этого я смогу открывать вкладки.", "Firefox not found. Install Firefox (https://www.mozilla.org/firefox) — then I will be able to open tabs.")),
    )?;
    let mut cmd = std::process::Command::new(&exe);
    if firefox_running() {
        cmd.arg("-new-tab");
    }
    cmd.arg(&url).creation_flags(0x08000000);
    cmd.spawn()
        .map_err(|e| trf!("не открыть вкладку в Firefox: {e}", "failed to open the tab in Firefox: {e}"))?;
    Ok(url)
}
/// Список вкладок: [{index, title, url}] (index — 1-based для голосовых команд).
#[tauri::command]
pub async fn browser_tabs(app: tauri::AppHandle) -> Result<Vec<Value>, String> {
    with_bidi(&app, |client| {
        Box::pin(async move {
            let tabs = list_tabs(client).await?;
            Ok(tabs
                .iter()
                .enumerate()
                .map(|(i, (_ctx, title, url))| {
                    json!({ "index": i + 1, "title": title, "url": url })
                })
                .collect())
        })
    })
    .await
}

/// Закрыть вкладку: по номеру или по подстроке в заголовке/адресе (1-based).
#[tauri::command]
pub async fn browser_close_tab(
    app: tauri::AppHandle,
    index: Option<u32>,
    query: Option<String>,
) -> Result<String, String> {
    with_bidi(&app, move |client| {
        Box::pin(async move {
            let tabs = list_tabs(client).await?;
            let pos = resolve_tab(&tabs, index, query.as_deref())?;
            client
                .call("browsingContext.close", json!({ "context": tabs[pos].0 }))
                .await?;
            Ok(trf!("Вкладка «{}» закрыта", "Tab “{}” closed", tabs[pos].1.clone().replace('\n', " ")))
        })
    })
    .await
}

/// Переключиться на вкладку по номеру или по подстроке в заголовке/адресе.
#[tauri::command]
pub async fn browser_switch_tab(
    app: tauri::AppHandle,
    index: Option<u32>,
    query: Option<String>,
) -> Result<String, String> {
    let result: String = with_bidi(&app, move |client| {
        Box::pin(async move {
            let tabs = list_tabs(client).await?;
            let pos = resolve_tab(&tabs, index, query.as_deref())?;
            client
                .call("browsingContext.activate", json!({ "context": tabs[pos].0 }))
                .await?;
            *LAST_ACTIVE.lock().await = Some(tabs[pos].0.clone());
            let title = tabs[pos].1.clone();
            Ok(trf!(
                "Переключилась на «{}»",
                "Switched to “{}”",
                if title.is_empty() { tr!("вкладка", "tab") } else { title }
            ))
        })
    })
    .await?;
    raise_window().await;
    Ok(result)
}

/// Мьют/анмьют звука вкладки БЕЗ её фокусировки (кейс 2026-11-10: смотрят
/// два стрима в разных вкладках — «выключи звук твича» не должен вырывать
/// окно на передний план). BiDi script.evaluate работает с фоновыми
/// вкладками: ставим muted у <video>/<audio> в целевой вкладке.
/// mode: "mute" | "unmute" | "toggle". query — сайт/канал: совпадение по URL
/// и заголовку без учёта «_» и пробелов (ники Twitch с подчёркиваниями
/// голосом не передать, как в twitch_play); без query — активная вкладка.
#[tauri::command]
pub async fn browser_mute_tab(
    app: tauri::AppHandle,
    query: Option<String>,
    index: Option<u32>,
    mode: String,
) -> Result<Value, String> {
    with_bidi(&app, move |client| {
        Box::pin(async move {
            let mode = mode.as_str();
            if !matches!(mode, "mute" | "unmute" | "toggle") {
                return Err(tr!("режим звука: mute/unmute/toggle", "sound mode: mute/unmute/toggle"));
            }
            let tabs = list_tabs(client).await?;
            if tabs.is_empty() {
                return Err(tr!("в Firefox нет открытых вкладок", "no open tabs in Firefox"));
            }
            // нормализация: «_» и пробелы не влияют на совпадение
            let norm = |s: &str| s.to_lowercase().replace(['_', ' '], "");
            let targets: Vec<usize> = if let Some(i) = index {
                let i = i as usize;
                if !(1..=tabs.len()).contains(&i) {
                    let n = tabs.len();
                    return Err(trf!("вкладки №{i} нет (всего вкладок: {n})", "there is no tab #{i} ({n} tabs open)"));
                }
                vec![i - 1]
            } else {
                match query.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
                    Some(q) => {
                        let ql = norm(q);
                        tabs.iter()
                            .enumerate()
                            .filter(|(_, (_c, title, url))| norm(url).contains(&ql) || norm(title).contains(&ql))
                            .map(|(i, _)| i)
                            .collect()
                    }
                    None => {
                        let (ctx, _, _) = pick_ctx(client).await?;
                        vec![tabs.iter().position(|(c, _, _)| *c == ctx).unwrap_or(0)]
                    }
                }
            };
            if targets.is_empty() {
                let q = query.as_deref().unwrap_or("");
                return Err(trf!(
                    "вкладка с «{q}» не найдена — скажите «какие вкладки», покажу список",
                    "no tab matching “{q}” — say “what tabs are open” and I will show the list"
                ));
            }
            let mode_js = match mode { "mute" => "mute", "unmute" => "unmute", _ => "toggle" };
            let mut results = Vec::new();
            for i in targets {
                let (ctx, title, url) = &tabs[i];
                // muted у самих элементов: YouTube/Twitch плееры уважают,
                // текущее состояние читается из элементов — точный toggle
                let expr = format!(
                    "(() => {{ const els = Array.from(document.querySelectorAll('video, audio')); \
                     if (!els.length) return 'no-media'; \
                     const allMuted = els.every(e => e.muted); \
                     const target = {mode_js} === 'toggle' ? !allMuted : {mode_js} === 'mute'; \
                     els.forEach(e => {{ e.muted = target; }}); \
                     return target ? 'muted' : 'unmuted'; }})()"
                );
                let state = eval_string(client, ctx, &expr).await.unwrap_or_else(|_| "error".into());
                results.push(json!({ "title": title, "url": url, "state": state }));
            }
            Ok(json!({ "results": results }))
        })
    })
    .await
}

/// Найти вкладку: index (1-based) → позиция; иначе query — первое вхождение
/// подстроки (без регистра) в заголовке или адресе.
fn resolve_tab(
    tabs: &[(String, String, String)],
    index: Option<u32>,
    query: Option<&str>,
) -> Result<usize, String> {
    if let Some(i) = index {
        let i = i as usize;
        if i >= 1 && i <= tabs.len() {
            return Ok(i - 1);
        }
        let n = tabs.len();
        return Err(trf!("вкладки №{i} нет (всего вкладок: {n})", "there is no tab #{i} ({n} tabs open)"));
    }
    let q = query.map(str::trim).filter(|s| !s.is_empty()).ok_or_else(|| {
        trf!("укажите номер вкладки или её название (сейчас открыто: {})", "give me a tab number or its title (currently open: {})", tabs.len())
    })?;
    let ql = q.to_lowercase();
    tabs.iter()
        .position(|(_c, title, url)| {
            title.to_lowercase().contains(&ql) || url.to_lowercase().contains(&ql)
        })
        .ok_or_else(|| trf!("вкладка с «{q}» не найдена — скажите «какие вкладки», покажу список", "no tab matching “{q}” — say “what tabs are open” and I will show the list"))
}

/// Прочитать текст активной (или указанной) вкладки: заголовок, URL, текст.
#[tauri::command]
pub async fn browser_read_page(
    app: tauri::AppHandle,
    index: Option<u32>,
    limit: Option<u32>,
) -> Result<Value, String> {
    with_bidi(&app, move |client| {
        Box::pin(async move {
            let (ctx, _title, url) = if let Some(n) = index {
                let tabs = list_tabs(client).await?;
                let i = (n as usize).checked_sub(1).ok_or(tr!("номер вкладки ≥ 1", "tab number must be ≥ 1"))?;
                let total = tabs.len();
                tabs.get(i)
                    .cloned()
                    .ok_or_else(|| trf!("вкладки №{n} нет (всего: {total})", "there is no tab #{n} (of {total})"))?
            } else {
                pick_ctx(client).await?
            };
            let limit = limit.unwrap_or(6000).clamp(200, 30000) as usize;
            let expr = "(document.body ? document.body.innerText : document.documentElement.innerText || '')";
            let full = eval_string(client, &ctx, &expr).await?;
            let text: String = full.chars().take(limit).collect();
            let title = eval_string(client, &ctx, "document.title").await.unwrap_or_default();
            Ok(json!({
                "title": title,
                "url": url,
                "text": text.trim(),
                "truncated": full.chars().count() > limit
            }))
        })
    })
    .await
}

/// Ввести текст в элемент в фокусе активной вкладки; submit — нажать Enter после.
#[tauri::command]
pub async fn browser_type(
    app: tauri::AppHandle,
    text: String,
    submit: Option<bool>,
) -> Result<String, String> {
    with_bidi(&app, move |client| {
        Box::pin(async move {
            let (ctx, _t, _url) = pick_ctx(client).await?;
            let res = eval_string(client, &ctx, &type_expression(&text)).await?;
            let msg = match res.as_str() {
                "ok" => tr!("Ввела текст", "Text typed").to_string(),
                "no-focus" => tr!("На странице нет поля в фокусе — кликните в поле ввода, потом попросите снова.", "No input field is in focus on the page — click into the field, then ask again.").to_string(),
                "no-input" => tr!("Фокус не на текстовом поле страницы.", "The focus is not on a text field of the page.").to_string(),
                _ => tr!("Не смогла ввести текст в это поле.", "Could not type text into this field.").to_string(),
            };
            if submit.unwrap_or(false) {
                // настоящий Enter — с ним работают обработчики чатов
                send_key(client, &ctx, "\u{E007}").await?;
            }
            Ok(msg)
        })
    })
    .await
}

/// Клавиша в активную вкладку: «f» — видео во весь экран (YouTube/Twitch),
/// «esc» — выйти из полного экрана (JS exitFullscreen — надёжнее синтетического
/// Esc, который браузер перехватывает на уровне интерфейса), «space» — пауза,
/// стрелки — перемотка. Настоящие keyDown/keyUp через input.performActions.
#[tauri::command]
pub async fn browser_press_key(app: tauri::AppHandle, key: String) -> Result<String, String> {
    // БЕЗ запуска браузера: клавиша видео — не повод поднимать свой экземпляр
    // Firefox (раньше «разверни видео» на чужом Firefox перезапускало браузер).
    // Нет отладочного порта → NO_BIDI: фронтенд выведет окно на передний план
    // и отправит клавишу обычным вводом.
    if !port_open() {
        return Err("NO_BIDI".into());
    }
    let (value, label): (String, String) = match key.as_str() {
        "fullscreen" => ("f".into(), tr!("Разворачиваю видео на весь экран", "Making the video fullscreen").into()),
        "esc" | "exit_fullscreen" => return browser_exit_fullscreen(app).await,
        "space" | "pause" => ("\u{E00D}".into(), tr!("Пауза/продолжить", "Pause/resume").into()),
        "k" => ("k".into(), tr!("Пауза/продолжить", "Pause/resume").into()),
        "m" => ("m".into(), tr!("Звук видео", "Video sound").into()),
        "left" | "back" => ("\u{E012}".into(), tr!("Назад", "Back").into()),
        "right" | "forward" => ("\u{E014}".into(), tr!("Вперёд", "Forward").into()),
        "up" => ("\u{E013}".into(), tr!("Громче/вверх", "Louder/up").into()),
        "down" => ("\u{E015}".into(), tr!("Тише/вниз", "Quieter/down").into()),
        // одиночный печатный символ — как есть
        other if other.chars().count() == 1 => (other.to_string(), trf!("Клавиша «{other}»", "Key “{other}”")),
        _ => return Err(trf!("неизвестная клавиша: {key}", "unknown key: {key}")),
    };
    let want_video_tab = key == "fullscreen";
    with_bidi(&app, move |client| {
        Box::pin(async move {
            // «во весь экран» — адресно в вкладку, где ЕСТЬ видео: «последняя
            // активная» могла быть любой (в т.ч. брошенный Firefox старой
            // сессии АРТУСА) — клавиша «f» уходила в пустоту
            let ctx = if want_video_tab {
                let tabs = list_tabs(client).await?;
                // приоритет: ютуб/твич по адресу или заголовку, затем любые вкладки
                let mut candidates: Vec<String> = tabs
                    .iter()
                    .filter(|(_, title, url)| {
                        let t = format!("{title} {url}").to_lowercase();
                        t.contains("youtube") || t.contains("youtu.be") || t.contains("twitch")
                    })
                    .map(|(c, _, _)| c.clone())
                    .collect();
                candidates.extend(tabs.iter().map(|(c, _, _)| c.clone()));
                let mut found: Option<String> = None;
                for c in &candidates {
                    if video_state(client, c).await != "none" {
                        found = Some(c.clone());
                        break;
                    }
                }
                match found {
                    Some(c) => c,
                    // ни в одной вкладке видео нет — фронтенд уйдёт в путь
                    // «фокус на окно с видео + обычная клавиша»
                    None => return Err("NO_VIDEO".into()),
                }
            } else {
                pick_ctx(client).await?.0
            };
            send_key(client, &ctx, &value).await?;
            Ok(label)
        })
    })
    .await
}

/// Перемотка видео в активной вкладке Firefox стрелками (одна стрелка ≈ 5 с).
/// Работает без фокуса окна — поэтому «промотай» срабатывает, даже когда
/// активно другое приложение.
#[tauri::command]
pub async fn browser_seek(
    app: tauri::AppHandle,
    forward: Option<bool>,
    seconds: Option<u32>,
) -> Result<String, String> {
    if !port_open() {
        return Err("NO_BIDI".into());
    }
    let fwd = forward.unwrap_or(true);
    let secs = seconds.unwrap_or(10).clamp(5, 300);
    let presses = ((secs as f32 / 5.0).round() as usize).clamp(1, 60);
    let value = if fwd { "\u{E014}" } else { "\u{E012}" };
    with_bidi(&app, move |client| {
        Box::pin(async move {
            let (ctx, _t, _u) = pick_ctx(client).await?;
            // стрелки должны попасть во вкладку с видео: в брошенном Firefox
            // старой сессии их «активная» вкладка пуста — честный отказ, чтобы
            // фронтенд перемотал окно с реальным видео
            if video_state(client, &ctx).await == "none" {
                return Err("NO_VIDEO".into());
            }
            for _ in 0..presses {
                send_key(client, &ctx, value).await?;
            }
            let dir = if fwd { tr!("вперёд", "forward") } else { tr!("назад", "back") };
            Ok(trf!(
                "Мотаю {} на {} секунд",
                "Seeking {} by {} seconds",
                dir,
                presses * 5
            ))
        })
    })
    .await
}

/// Направленное play/pause для видео активной вкладки: проверяем состояние
/// <video> и жмём «k» только если оно не совпадает с просьбой — «воспроизведи»
/// не поставит играющее видео на паузу. "NO_VIDEO" → фронтенд шлёт
/// медиа-клавишу сфокусированному окну (плеер вне браузера).
#[tauri::command]
pub async fn browser_video_control(
    app: tauri::AppHandle,
    play: Option<bool>,
) -> Result<String, String> {
    with_bidi(&app, move |client| {
        Box::pin(async move {
            let (ctx, _t, _u) = pick_ctx(client).await?;
            let want_play = play.unwrap_or(true);
            match video_state(client, &ctx).await.as_str() {
                "none" => Err("NO_VIDEO".into()),
                s if s == "playing" && want_play => Ok(tr!("Видео уже играет", "The video is already playing").into()),
                s if s == "paused" && !want_play => Ok(tr!("Видео уже на паузе", "The video is already paused").into()),
                _ => {
                    send_key(client, &ctx, "k").await?;
                    Ok(if want_play {
                        tr!("Воспроизвожу", "Playing").into()
                    } else {
                        tr!("Пауза", "Paused").into()
                    })
                }
            }
        })
    })
    .await
}

/// Выйти из полного экрана активной вкладки: сначала JS exitFullscreen,
/// если не сработало — синтетический Esc.
async fn browser_exit_fullscreen(app: tauri::AppHandle) -> Result<String, String> {
    with_bidi(&app, |client| {
        Box::pin(async move {
            let (ctx, _t, _u) = pick_ctx(client).await?;
            let res = eval_string(
                client,
                &ctx,
                r#"(document.fullscreenElement || document.mozFullScreenElement)
                   ? (document.exitFullscreen && document.exitFullscreen(), "exited")
                   : "not-fullscreen""#,
            )
            .await?;
            if res == "exited" {
                return Ok(tr!("Вернула из полного экрана", "Back from fullscreen").to_string());
            }
            // нет JS-fullscreen — может, плеер сам развернулся: жмём Esc
            send_key(client, &ctx, "\u{E00C}").await?;
            Ok(tr!("Вернула из полного экрана", "Back from fullscreen").to_string())
        })
    })
    .await
}

/// Закрыть браузер (только экземпляр, который запустили мы).
#[tauri::command]
pub async fn browser_close_browser() -> Result<String, String> {
    let Some(pid) = launched_pid().await else {
        return Err(tr!("Я не запускала Firefox сама — закрыть его не могу, чтобы не потерять ваши вкладки.", "I did not launch Firefox myself — I cannot close it without risking your tabs.").into());
    };
    if !pid_alive(pid) {
        set_launched_pid(None).await;
        return Err(tr!("Firefox уже закрыт", "Firefox is already closed").into());
    }
    // мягко: WM_CLOSE, чтобы Firefox сохранил сессию; жестко — только если не помогло
    let soft = std::process::Command::new("taskkill")
        .args(["/PID", &pid.to_string()])
        .creation_flags(0x08000000)
        .output();
    if soft.map(|o| o.status.success()).unwrap_or(false) {
        set_launched_pid(None).await;
        *BIDI.lock().await = None;
        return Ok(tr!("Браузер закрыла", "Browser closed").into());
    }
    let hard = std::process::Command::new("taskkill")
        .args(["/F", "/PID", &pid.to_string()])
        .creation_flags(0x08000000)
        .output()
        .map_err(|e| e.to_string())?;
    if hard.status.success() {
        set_launched_pid(None).await;
        *BIDI.lock().await = None;
        Ok(tr!("Браузер закрыла", "Browser closed").into())
    } else {
        Err(trf!(
            "не удалось закрыть Firefox: {}",
            "failed to close Firefox: {}",
            String::from_utf8_lossy(&hard.stderr).trim()
        ))
    }
}
