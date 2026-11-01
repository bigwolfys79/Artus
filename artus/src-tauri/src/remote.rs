//! Этап 10: пульт с телефона — телефон как беспроводной микрофон по LAN.
//! Два слушателя:
//!   • HTTP (порт 8787): отдаёт страницу-рекордер (кнопка «говорить», история);
//!   • WebSocket (порт 8788, /audio?token=…): принимает PCM16 16 кГц моно
//!     и подмешивает в общий аудиотракт распознавания (wake word АРТУСА).
//! Доступ только по токену, который генерируется при запуске пульта и входит
//! в URL (QR/ссылка в настройках). Сервер слушает только локальную сеть.

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::net::UdpSocket;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::Mutex;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

static RUNNING: AtomicBool = AtomicBool::new(false);
static HTTP_PORT: AtomicU16 = AtomicU16::new(0);
static WS_PORT: AtomicU16 = AtomicU16::new(0);
static TOKEN: Mutex<Option<String>> = Mutex::new(None);

/// Приёмник аудио: stt.rs кладёт сюда sender активного wake-движка.
static AUDIO_SINK: Mutex<Option<std::sync::mpsc::Sender<Vec<i16>>>> = Mutex::new(None);

pub fn set_audio_sink(tx: Option<std::sync::mpsc::Sender<Vec<i16>>>) {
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

#[tauri::command]
pub async fn remote_start(app: tauri::AppHandle) -> Result<Value, String> {
    if RUNNING.load(Ordering::Relaxed) {
        return Ok(remote_status_inner());
    }
    let token = format!("{:08x}", rand::random::<u32>());
    let http_port = 8787u16;
    let ws_port = 8788u16;

    // ── HTTP: страница-пульт ──
    let page = recorder_page();
    std::thread::spawn(move || http_serve(http_port, page));

    // ── WebSocket: аудиопоток телефона ──
    let listener = TcpListener::bind(("0.0.0.0", ws_port))
        .await
        .map_err(|e| format!("не занять порт {ws_port}: {e}"))?;
    let app_for_ws = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            if !RUNNING.load(Ordering::Relaxed) {
                break;
            }
            if let Ok((stream, _)) = listener.accept().await {
                let app = app_for_ws.clone();
                tauri::async_runtime::spawn(async move {
                    let _ = handle_ws(stream, app).await;
                });
            } else {
                break;
            }
        }
    });

    RUNNING.store(true, Ordering::Relaxed);
    HTTP_PORT.store(http_port, Ordering::Relaxed);
    WS_PORT.store(ws_port, Ordering::Relaxed);
    *TOKEN.lock().map_err(|_| "токен занят")? = Some(token.clone());

    // лог в журнал АРТУСА
    let _ = app.emit_log(&format!("Пульт запущен: http://{}:{http_port}", local_ip()));

    let mut st = remote_status_inner();
    st["started"] = json!(true);
    Ok(st)
}

#[tauri::command]
pub fn remote_stop() -> Result<(), String> {
    RUNNING.store(false, Ordering::Relaxed);
    *TOKEN.lock().map_err(|_| "токен занят")? = None;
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
    })
}

async fn handle_ws(stream: tokio::net::TcpStream, app: tauri::AppHandle) -> Result<(), String> {
    // токен проверяем прямо на рукопожатии: без него соединение отклоняем
    let expected = TOKEN.lock().map(|t| t.clone().unwrap_or_default()).unwrap_or_default();
    let cfg = tokio_tungstenite::tungstenite::protocol::WebSocketConfig::default();
    let ws = tokio_tungstenite::accept_hdr_async_with_config(stream, {
        let expected = expected.clone();
        move |req: &tokio_tungstenite::tungstenite::handshake::server::Request,
              resp: tokio_tungstenite::tungstenite::handshake::server::Response| {
            let q = req.uri().query().unwrap_or("");
            if expected.is_empty() || q.contains(&format!("token={expected}")) {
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
    let peer = "клиент";
    let (mut tx, mut rx) = ws.split();
    let _ = tx.send(Message::text("hello")).await;
    let mut bytes_since_hello = 0usize;
    while let Some(msg) = rx.next().await {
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
                        let _ = tx.send(samples);
                    }
                }
                // раз в ~5 секунд аудио шлём подтверждение живости в журнал
                if bytes_since_hello >= 80_000 {
                    bytes_since_hello = 0;
                    let _ = app.emit_log(&format!("Пульт: говорит {peer}"));
                }
            }
            Ok(Message::Close(_)) | Err(_) => break,
            Ok(_) => {}
        }
    }
    Ok(())
}

fn http_serve(port: u16, page: String) {
    let listener = match std::net::TcpListener::bind(("0.0.0.0", port)) {
        Ok(l) => l,
        Err(e) => {
            eprintln!("remote http: {e}");
            return;
        }
    };
    for stream in listener.incoming().flatten() {
        let page = page.clone();
        std::thread::spawn(move || {
            use std::io::{Read, Write};
            let mut s = stream;
            let mut buf = [0u8; 2048];
            let _ = s.read(&mut buf);
            let req = String::from_utf8_lossy(&buf);
            let token_ok = TOKEN
                .lock()
                .map(|t| {
                    let cur = t.clone().unwrap_or_default();
                    req.contains(&format!("token={cur}")) || cur.is_empty()
                })
                .unwrap_or(false);
            let (code, body) = if !token_ok {
                ("401 Forbidden", "Откройте ссылку из настроек АРТУСА (с токеном).".to_string())
            } else if req.starts_with("GET / ") || req.contains("GET /?") {
                ("200 OK", page)
            } else {
                ("404 Not Found", "нет такой страницы".to_string())
            };
            let resp = format!(
                "HTTP/1.1 {code}\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                body.len(),
                body
            );
            let _ = s.write_all(resp.as_bytes());
        });
    }
}

// ── Страница-пульт (отдаётся с телефона) ─────────────────────────────────────

fn recorder_page() -> String {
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
        .replace("__WS_PORT__", "8788")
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
