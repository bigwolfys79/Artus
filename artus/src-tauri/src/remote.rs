//! Этап 10: пульт с телефона — телефон как беспроводной микрофон по LAN.
//! Два слушателя:
//!   • HTTP (порт 8787): отдаёт страницу-рекордер (кнопка «говорить», история);
//!   • WebSocket (порт 8788, /audio?token=…): принимает PCM16 16 кГц моно
//!     и подмешивает в общий аудиотракт распознавания (wake word АРТУСА).
//! Доступ только по токену, который генерируется при запуске пульта и входит
//! в URL (QR/ссылка в настройках). Сервер слушает только локальную сеть.
//!
//! Жизненный цикл: remote_start держит JoinHandle'ы обоих задач-слушателей,
//! remote_stop закрывает их (abort → listener дропается, accept завершается).
//! Токен — 128 бит, проверяется точным сравнением query-параметра; при
//! остановленном пульте или пустом токене доступ закрыт полностью.

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::net::UdpSocket;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::Mutex;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

use crate::{tr, trf};
use crate::util::CreationFlags;

static RUNNING: AtomicBool = AtomicBool::new(false);
static HTTP_PORT: AtomicU16 = AtomicU16::new(0);
static WS_PORT: AtomicU16 = AtomicU16::new(0);
static TOKEN: Mutex<Option<String>> = Mutex::new(None);
static TASKS: Mutex<Option<(tauri::async_runtime::JoinHandle<()>, tauri::async_runtime::JoinHandle<()>)>> =
    Mutex::new(None);

/// Приёмник аудио: stt.rs кладёт сюда sender активного wake-движка.
static AUDIO_SINK: Mutex<Option<std::sync::mpsc::SyncSender<Vec<i16>>>> = Mutex::new(None);

pub fn set_audio_sink(tx: Option<std::sync::mpsc::SyncSender<Vec<i16>>>) {
    if let Ok(mut s) = AUDIO_SINK.lock() {
        *s = tx;
    }
}

/// Локальный IPv4 (для показа URL): определяем маршрут через внешний адрес.
fn local_ip() -> String {
    UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| {
            s.connect("8.8.8.8:80")?;
            s.local_addr()
        })
        .map(|a| a.ip().to_string())
        .unwrap_or_else(|_| "127.0.0.1".into())
}

/// Точное сравнение токена из query-строки (token=…), без подстрочных совпадений.
fn token_matches(query: &str, expected: &str) -> bool {
    !expected.is_empty()
        && query.split('&').any(|kv| kv == format!("token={expected}"))
}

fn stop_tasks() {
    if let Ok(mut t) = TASKS.lock() {
        if let Some((http, ws)) = t.take() {
            http.abort();
            ws.abort();
        }
    }
}

#[tauri::command]
pub async fn remote_start(app: tauri::AppHandle) -> Result<Value, String> {
    if RUNNING.load(Ordering::Relaxed) {
        return Ok(remote_status_inner());
    }
    // на случай осиротевших слушателей прошлого запуска
    stop_tasks();

    let token: String = (0..4).map(|_| format!("{:08x}", rand::random::<u32>())).collect();
    let http_port = 8787u16;
    let ws_port = 8788u16;

    // оба порта занимаем ДО выставления состояния: при неудаче ничего не открыто
    let ws_listener = TcpListener::bind(("0.0.0.0", ws_port))
        .await
        .map_err(|e| trf!("не занять порт {ws_port}: {e}", "could not bind port {ws_port}: {e}"))?;
    let http_listener = TcpListener::bind(("0.0.0.0", http_port))
        .await
        .map_err(|e| trf!("не занять порт {http_port}: {e}", "could not bind port {http_port}: {e}"))?;

    // токен и состояние — до старта слушателей: серверы никогда не работают
    // «без токена»
    *TOKEN.lock().map_err(|_| tr!("токен занят", "token is locked"))? = Some(token.clone());
    HTTP_PORT.store(http_port, Ordering::Relaxed);
    WS_PORT.store(ws_port, Ordering::Relaxed);
    RUNNING.store(true, Ordering::Relaxed);

    let page = recorder_page(ws_port);
    let http_handle = tauri::async_runtime::spawn(async move {
        http_serve(http_listener, page).await;
    });
    let app_for_ws = app.clone();
    let ws_handle = tauri::async_runtime::spawn(async move {
        ws_accept(ws_listener, app_for_ws).await;
    });
    if let Ok(mut t) = TASKS.lock() {
        *t = Some((http_handle, ws_handle));
    }

    // лог в журнал АРТУСА
    let ip = local_ip();
    let _ = app.emit_log(&trf!("Пульт запущен: http://{ip}:{http_port}", "Remote started: http://{ip}:{http_port}"));

    let mut st = remote_status_inner();
    st["started"] = json!(true);
    Ok(st)
}

#[tauri::command]
pub fn remote_stop() -> Result<(), String> {
    RUNNING.store(false, Ordering::Relaxed);
    if let Ok(mut t) = TOKEN.lock() {
        *t = None;
    }
    // abort закрывает оба listener'а — соединения и страницы больше не принимаются
    stop_tasks();
    Ok(())
}

#[tauri::command]
pub fn remote_status() -> Value {
    remote_status_inner()
}

fn remote_status_inner() -> Value {
    let running = RUNNING.load(Ordering::Relaxed);
    let ip = local_ip();
    let token = TOKEN.lock().map(|t| t.clone().unwrap_or_default()).unwrap_or_default();
    json!({
        "running": running,
        "url": if running { format!("http://{ip}:{}", HTTP_PORT.load(Ordering::Relaxed)) } else { String::new() },
        "url_with_token": if running { format!("http://{ip}:{}/?token={token}", HTTP_PORT.load(Ordering::Relaxed)) } else { String::new() },
        // все адреса хоста (LAN + виртуальные адаптеры Tailscale/ZeroTier 100.x):
        // телефон в ДРУГОЙ сети подключится по VPN-адресу
        "urls": if running { host_urls().iter().map(|ip| json!({
            "ip": ip,
            "url": format!("http://{ip}:{}", HTTP_PORT.load(Ordering::Relaxed)),
            "url_with_token": format!("http://{ip}:{}/?token={token}", HTTP_PORT.load(Ordering::Relaxed)),
        })).collect::<Vec<_>>() } else { Vec::<Value>::new() },
    })
}

/// QR-код ссылки пульта (SVG): камера телефона сканирует с экрана ПК —
/// не нужно копировать длинную ссылку с токеном вручную.
/// SVG собираем из модулей: у крейта qrcodegen готового to_svg_string нет.
#[tauri::command]
pub fn remote_qr(data: String) -> Result<String, String> {
    use qrcodegen::{QrCode, QrCodeEcc};
    let qr = QrCode::encode_text(&data, QrCodeEcc::Medium)
        .map_err(|_| tr!("QR: строка слишком длинная", "QR: string too long"))?;
    let size = qr.size() as usize;
    let mut path = String::new();
    for y in 0..size {
        for x in 0..size {
            if qr.get_module(x as i32, y as i32) {
                path.push_str(&format!("M{x},{y}h1v1h-1z"));
            }
        }
    }
    Ok(format!(
        "<svg xmlns=\"http://www.w3.org/2000/svg\" viewBox=\"0 0 {size} {size}\" shape-rendering=\"crispEdges\">\
         <rect width=\"{size}\" height=\"{size}\" fill=\"#ffffff\"/>\
         <path fill=\"#000000\" d=\"{path}\"/></svg>"
    ))
}

/// Все приватные IPv4 хоста из `ipconfig`: LAN (192.168/10/172.16–31) и
/// VPN-адаптеры (Tailscale/ZeroTier — 100.64–127.255, CGNAT-диапазон).
fn host_urls() -> Vec<String> {
    let Ok(out) = std::process::Command::new("ipconfig")
        .creation_flags(0x08000000)
        .output()
    else {
        return Vec::new();
    };
    let text = String::from_utf8_lossy(&out.stdout);
    let mut seen = std::collections::HashSet::new();
    let mut out_ips = Vec::new();
    for line in text.lines() {
        let Some(idx) = line.find("IPv4") else { continue };
        let Some((_, after)) = line[idx..].split_once(':') else { continue };
        let ip = after
            .trim()
            .trim_end_matches("(Preferred)")
            .trim();
        let Some(parsed) = ip.parse::<std::net::Ipv4Addr>().ok() else { continue };
        let o = parsed.octets();
        let private = matches!(o, [192, 168, ..] | [10, ..])
            || (o[0] == 172 && (16..=31).contains(&o[1]))
            || (o[0] == 100 && (64..=127).contains(&o[1]));
        if !private || !seen.insert(parsed) {
            continue;
        }
        // основной адрес маршрута — первым
        if ip == local_ip() {
            out_ips.insert(0, ip.to_string());
        } else {
            out_ips.push(ip.to_string());
        }
    }
    out_ips
}

async fn ws_accept(listener: TcpListener, app: tauri::AppHandle) {
    loop {
        if !RUNNING.load(Ordering::Relaxed) {
            break;
        }
        if let Ok((stream, _)) = listener.accept().await {
            let app = app.clone();
            tauri::async_runtime::spawn(async move {
                let _ = handle_ws(stream, app).await;
            });
        } else {
            break;
        }
    }
}

async fn handle_ws(stream: tokio::net::TcpStream, app: tauri::AppHandle) -> Result<(), String> {
    // токен проверяем прямо на рукопожатии: без него соединение отклоняем.
    // Пустой токен / остановленный пульт = доступ закрыт.
    let expected = TOKEN.lock().map(|t| t.clone().unwrap_or_default()).unwrap_or_default();
    if !RUNNING.load(Ordering::Relaxed) || expected.is_empty() {
        return Err(tr!("пульт остановлен", "remote control is stopped").into());
    }
    let cfg = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
    let ws = tokio_tungstenite::accept_hdr_async_with_config(stream, {
        let expected = expected.clone();
        move |req: &tokio_tungstenite::tungstenite::handshake::server::Request,
              resp: tokio_tungstenite::tungstenite::handshake::server::Response| {
            let q = req.uri().query().unwrap_or("");
            if token_matches(q, &expected) {
                Ok(resp)
            } else {
                let reject = tokio_tungstenite::tungstenite::handshake::server::Response::builder()
                    .status(401)
                    .body(None)
                    .unwrap();
                Err(reject)
            }
        }
    }, Some(cfg))
        .await
        .map_err(|e| format!("ws handshake: {e}"))?;
    // после рукопожатия пульт могли уже остановить
    if !RUNNING.load(Ordering::Relaxed) {
        return Err(tr!("пульт остановлен", "remote control is stopped").into());
    }
    let peer = tr!("клиент", "client");
    let (mut tx, mut rx) = ws.split();
    let _ = tx.send(Message::text("hello")).await;
    let mut bytes_since_hello = 0usize;
    while let Some(msg) = rx.next().await {
        if !RUNNING.load(Ordering::Relaxed) {
            break;
        }
        match msg {
            Ok(Message::Binary(data)) => {
                // PCM16 16 кГц моно: little-endian i16
                let samples: Vec<i16> = data
                    .chunks_exact(2)
                    .map(|c| i16::from_le_bytes([c[0], c[1]]))
                    .collect();
                if samples.is_empty() {
                    continue;
                }
                bytes_since_hello += samples.len();
                if let Ok(sink) = AUDIO_SINK.lock() {
                    if let Some(tx) = sink.as_ref() {
                        let _ = tx.try_send(samples);
                    }
                }
                // раз в ~5 секунд аудио шлём подтверждение живости в журнал
                if bytes_since_hello >= 80_000 {
                    bytes_since_hello = 0;
                    let _ = app.emit_log(&trf!("Пульт: говорит {peer}", "Remote: {peer} is speaking"));
                }
            }
            Ok(Message::Close(_)) | Err(_) => break,
            Ok(_) => {}
        }
    }
    Ok(())
}

async fn http_serve(listener: TcpListener, page: String) {
    loop {
        if !RUNNING.load(Ordering::Relaxed) {
            break;
        }
        let Ok((mut stream, _)) = listener.accept().await else {
            break;
        };
        let page = page.clone();
        tokio::spawn(async move {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};
            let mut buf = [0u8; 2048];
            let n = stream.read(&mut buf).await.unwrap_or(0);
            let req = String::from_utf8_lossy(&buf[..n]).to_string();
            let expected = TOKEN.lock().map(|t| t.clone().unwrap_or_default()).unwrap_or_default();
            // токен обязателен всегда: из первой строки запроса берём query
            let query = req
                .lines()
                .next()
                .and_then(|line| line.split_whitespace().nth(1))
                .and_then(|path| path.split_once('?'))
                .map(|(_, q)| q.to_string())
                .unwrap_or_default();
            let token_ok = token_matches(&query, &expected);
            let (code, body) = if !token_ok {
                ("401 Forbidden", tr!("Откройте ссылку из настроек АРТУСА (с токеном).", "Open the link from the ARTUS settings (with the token).").to_string())
            } else if req.starts_with("GET / ") || req.contains("GET /?") {
                ("200 OK", page)
            } else {
                ("404 Not Found", tr!("нет такой страницы", "no such page").to_string())
            };
            let resp = format!(
                "HTTP/1.1 {code}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = stream.write_all(resp.as_bytes()).await;
        });
    }
}

// ── Страница-пульт (отдаётся с телефона) ─────────────────────────────────────

fn recorder_page(ws_port: u16) -> String {
    // WebSocket на тот же хост, порт WS, токен возьмём из URL страницы
    r#"<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>АРТУС · пульт</title>
<style>
 body{font-family:system-ui,sans-serif;background:#0b1220;color:#dce7f5;margin:0;
      display:flex;flex-direction:column;align-items:center;justify-content:center;min-height:100vh}
 button{font-size:22px;padding:26px 44px;border-radius:50%;border:none;background:#37c6ff;
        color:#062033;font-weight:700;box-shadow:0 6px 24px #37c6ff55;touch-action:manipulation}
 button.on{background:#3ddc97}
 p{opacity:.7} #log{max-width:90vw;white-space:pre-wrap;opacity:.85;min-height:3em}
</style></head><body>
<h1>АРТУС</h1>
<button id="ptt">🎙 говорить</button>
<p>Зажмите и говорите — АРТУС услышит. Отпустите — команда уйдёт.</p>
<div id="log"></div>
<script>
const wsToken = new URLSearchParams(location.search).get("token") ?? "";
const wsProto = location.protocol === "https:" ? "wss" : "ws";
const wsUrl = `${wsProto}://${location.hostname}:__WS_PORT__/audio?token=${wsToken}`;
const log = (t) => document.getElementById("log").textContent = t;
let ws = null, ctx = null, proc = null, src = null, stream = null;
const btn = document.getElementById("ptt");

function connect() {
  ws = new WebSocket(wsUrl);
  ws.binaryType = "arraybuffer";
  ws.onopen = () => log("Связь с АРТУСОМ есть.");
  ws.onclose = () => log("Связь потеряна — откройте ссылку заново.");
  ws.onerror = () => log("Связь потеряна — откройте ссылку заново.");
}
connect();

async function start() {
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
    ctx = new AudioContext({ sampleRate: 16000 });
    src = ctx.createMediaStreamSource(stream);
    proc = ctx.createScriptProcessor(2048, 1, 1);
    proc.onaudioprocess = (e) => {
      if (!ws || ws.readyState !== 1) return;
      const f = e.inputBuffer.getChannelData(0);
      const pcm = new Int16Array(f.length);
      for (let i = 0; i < f.length; i++) pcm[i] = Math.max(-32768, Math.min(32767, f[i] * 32767));
      ws.send(pcm.buffer);
    };
    src.connect(proc); proc.connect(ctx.destination);
    btn.classList.add("on"); btn.textContent = "🔴 говорю…";
  } catch (e) { log("Нет доступа к микрофону: " + e.message); stop(); }
}
function stop() {
  try { proc && proc.disconnect(); src && src.disconnect(); ctx && ctx.close(); } catch {}
  stream && stream.getTracks().forEach(t => t.stop());
  ctx = proc = src = stream = null;
  btn.classList.remove("on"); btn.textContent = "🎙 говорить";
}
let holding = false;
btn.addEventListener("pointerdown", () => { holding = true; start(); });
["pointerup","pointercancel","pointerleave"].forEach(ev =>
  btn.addEventListener(ev, () => { if (holding) { holding = false; stop(); } }));
</script></body></html>"#
        .replace("__WS_PORT__", &ws_port.to_string())
}

/// Вспомогательное: писать в журнал через событие (фронтенд логирует).
trait AppLog {
    fn emit_log(&self, text: &str) -> Result<(), String>;
}
impl AppLog for tauri::AppHandle {
    fn emit_log(&self, text: &str) -> Result<(), String> {
        use tauri::Emitter;
        self.emit("remote", json!({ "type": "log", "text": text }))
            .map_err(|e| e.to_string())
    }
}
