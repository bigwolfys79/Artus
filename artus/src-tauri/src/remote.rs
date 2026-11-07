//! Этап 10: пульт с телефона — телефон как беспроводной микрофон по LAN/VPN.
//! Один слушатель (порт 8787, HTTPS): отдаёт страницу-рекордер и принимает
//! WebSocket /audio?token=… (PCM16 16 кГц моно) на том же порту — TLS-поток
//! мультиплексируется: первый запрос с «Upgrade: websocket» уходит в WS-рукопожатие.
//!
//! ПОЧЕМУ HTTPS: браузеры (Chrome/Firefox на Android) дают getUserMedia
//! только в защищённом контексте — на голом http микрофон заблокирован.
//! Сертификат само-подписанный, генерируется один раз и лежит в appdata;
//! при первом открытии ссылки браузер попросит его принять («Дополнительно»
//! → «Перейти на сайт»). Один порт вместо двух — иначе исключение сертификата
//! для 8787 не покрывает wss на 8788 и WebSocket падал бы молча.
//!
//! Доступ только по токену 128 бит, точное сравнение query-параметра; при
//! остановленном пульте или пустом токене доступ закрыт полностью.

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use std::net::UdpSocket;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicU16, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;

use crate::{tr, trf};
use crate::util::{data_dir, CreationFlags};

static RUNNING: AtomicBool = AtomicBool::new(false);
static PORT: AtomicU16 = AtomicU16::new(0);
static TOKEN: Mutex<Option<String>> = Mutex::new(None);
static TASKS: Mutex<Option<tauri::async_runtime::JoinHandle<()>>> = Mutex::new(None);
// Живые соединения (страница + WS): remote_stop закрывает не только
// accept-цикл, но и их — иначе простаивающий телефон держал WS вечно
// (цикл выхода видел флаг только при очередном сообщении).
static CONNS: Mutex<Vec<tokio::task::JoinHandle<()>>> = Mutex::new(Vec::new());
static TLS_ACCEPTOR: Mutex<Option<tokio_rustls::TlsAcceptor>> = Mutex::new(None);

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
        if let Some(h) = t.take() {
            h.abort();
        }
    }
    // закрываем и все живые соединения, а не только accept-цикл
    if let Ok(mut c) = CONNS.lock() {
        for h in c.drain(..) {
            h.abort();
        }
    }
}

/// TLS-приёмник с само-подписанным сертификатом: генерируется один раз и
/// хранится в appdata — постоянный сертификат, чтобы исключение сертификата
/// в браузере телефона не приходилось принимать заново после перезапуска.
fn tls_acceptor(app: &tauri::AppHandle) -> Result<tokio_rustls::TlsAcceptor, String> {
    if let Ok(g) = TLS_ACCEPTOR.lock() {
        if let Some(a) = g.as_ref() {
            return Ok(a.clone());
        }
    }
    let dir = data_dir(app).join("remote-tls");
    let _ = std::fs::create_dir_all(&dir);
    let cert_path = dir.join("cert.pem");
    let key_path = dir.join("key.pem");
    let (cert_pem, key_pem) =
        match (std::fs::read_to_string(&cert_path), std::fs::read_to_string(&key_path)) {
            (Ok(c), Ok(k)) if !c.trim().is_empty() && !k.trim().is_empty() => (c, k),
            _ => {
                let ck = rcgen::generate_simple_self_signed(vec![
                    "localhost".into(),
                    "artus-remote".into(),
                ])
                .map_err(|e| trf!("сертификат: {e}", "certificate: {e}"))?;
                let cert_pem = ck.cert.pem();
                let key_pem = ck.key_pair.serialize_pem();
                let _ = std::fs::write(&cert_path, &cert_pem);
                let _ = std::fs::write(&key_path, &key_pem);
                (cert_pem, key_pem)
            }
        };
    // ring-провайдер (без aws-lc: не требует cmake/nasm при сборке)
    let _ = rustls::crypto::ring::default_provider().install_default();
    use rustls::pki_types::pem::PemObject;
    let certs = vec![
        rustls::pki_types::CertificateDer::from_pem_slice(cert_pem.as_bytes())
            .map_err(|e| trf!("сертификат: {e}", "certificate: {e}"))?,
    ];
    let key = rustls::pki_types::PrivatePkcs8KeyDer::from_pem_slice(key_pem.as_bytes())
        .map_err(|e| trf!("ключ сертификата: {e}", "certificate key: {e}"))?;
    let cfg = rustls::ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(certs, key.into())
        .map_err(|e| trf!("конфиг TLS: {e}", "TLS config: {e}"))?;
    let acceptor = tokio_rustls::TlsAcceptor::from(Arc::new(cfg));
    if let Ok(mut g) = TLS_ACCEPTOR.lock() {
        *g = Some(acceptor.clone());
    }
    Ok(acceptor)
}

#[tauri::command]
pub async fn remote_start(app: tauri::AppHandle) -> Result<Value, String> {
    // CAS вместо чека-потом-действия: два параллельных remote_start могли
    // устроить так, что второй прибивал handle первого через stop_tasks(),
    // а сам падал на bind — пульт «запущен», но accept-цикла нет.
    if RUNNING
        .compare_exchange(false, true, Ordering::AcqRel, Ordering::Acquire)
        .is_err()
    {
        return Ok(remote_status_inner());
    }
    // на случай осиротевших слушателей прошлого запуска
    stop_tasks();

    let token: String = (0..4).map(|_| format!("{:08x}", rand::random::<u32>())).collect();
    let port = 8787u16;

    // сертификат готовим ДО открытия порта: при ошибке ничего не открывается.
    // Флаг уже захвачен CAS'ом — любой ранний выход обязан его отпустить
    let acceptor = match tls_acceptor(&app) {
        Ok(a) => a,
        Err(e) => {
            RUNNING.store(false, Ordering::Relaxed);
            return Err(e);
        }
    };
    let listener = match TcpListener::bind(("0.0.0.0", port)).await {
        Ok(l) => l,
        Err(e) => {
            RUNNING.store(false, Ordering::Relaxed);
            return Err(trf!("не занять порт {port}: {e}", "could not bind port {port}: {e}"));
        }
    };

    // токен и состояние — до старта слушателя: сервер никогда не работает «без токена»
    *TOKEN.lock().map_err(|_| tr!("токен занят", "token is locked"))? = Some(token.clone());
    PORT.store(port, Ordering::Relaxed);
    RUNNING.store(true, Ordering::Relaxed);

    let page = recorder_page();
    let app_for_serve = app.clone();
    let handle = tauri::async_runtime::spawn(async move {
        serve(listener, acceptor, page, app_for_serve).await;
    });
    if let Ok(mut t) = TASKS.lock() {
        *t = Some(handle);
    }

    // лог в журнал АРТУСА
    let ip = local_ip();
    let _ = app.emit_log(&trf!(
        "Пульт запущен: https://{ip}:{port}",
        "Remote started: https://{ip}:{port}"
    ));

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
    // abort закрывает listener — соединения и страницы больше не принимаются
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
    let port = PORT.load(Ordering::Relaxed);
    json!({
        "running": running,
        "url": if running { format!("https://{ip}:{port}") } else { String::new() },
        "url_with_token": if running { format!("https://{ip}:{port}/?token={token}") } else { String::new() },
        // все адреса хоста (LAN + виртуальные адаптеры Tailscale/ZeroTier 100.x):
        // телефон в ДРУГОЙ сети подключится по VPN-адресу
        "urls": if running { host_urls().iter().map(|ip| json!({
            "ip": ip,
            "url": format!("https://{ip}:{port}"),
            "url_with_token": format!("https://{ip}:{port}/?token={token}"),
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
        let ip = after.trim().trim_end_matches("(Preferred)").trim();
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

/// TLS-поток с уже прочитанным началом (первым пакетом запроса): первый
/// пакет подкладывается обратно, чтобы и WS-рукопожатие, и страничный
/// обработчик увидели полный запрос. Один порт обслуживает и страницу,
/// и WebSocket — исключение сертификата принимается один раз.
struct Prefixed<S> {
    prefix: Vec<u8>,
    pos: usize,
    inner: S,
}

impl<S: AsyncRead + Unpin> AsyncRead for Prefixed<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        if self.pos < self.prefix.len() {
            let n = (self.prefix.len() - self.pos).min(buf.remaining());
            buf.put_slice(&self.prefix[self.pos..self.pos + n]);
            self.pos += n;
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for Prefixed<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }
    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }
    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

async fn serve(listener: TcpListener, acceptor: tokio_rustls::TlsAcceptor, page: String, app: tauri::AppHandle) {
    loop {
        if !RUNNING.load(Ordering::Relaxed) {
            break;
        }
        let Ok((tcp, _)) = listener.accept().await else {
            break;
        };
        let acceptor = acceptor.clone();
        let page = page.clone();
        let app = app.clone();
        let conn = tokio::spawn(async move {
            let Ok(mut tls) = acceptor.accept(tcp).await else {
                return; // клиент ушёл до рукопожатия или сканирует порт
            };
            let mut buf = vec![0u8; 4096];
            let n = tls.read(&mut buf).await.unwrap_or(0);
            if n == 0 {
                return;
            }
            let head = String::from_utf8_lossy(&buf[..n]).to_string();
            let is_ws = head.to_lowercase().contains("upgrade: websocket");
            let stream = Prefixed { prefix: buf[..n].to_vec(), pos: 0, inner: tls };
            if is_ws {
                let _ = handle_ws(stream, app).await;
            } else {
                handle_page(stream, &head, page).await;
            }
        });
        if let Ok(mut c) = CONNS.lock() {
            // подчищаем завершённые, чтобы реестр не рос
            c.retain(|h| !h.is_finished());
            c.push(conn);
        }
    }
}

async fn handle_ws<S: AsyncRead + AsyncWrite + Unpin>(stream: S, app: tauri::AppHandle) -> Result<(), String> {
    // токен проверяем прямо на рукопожатии: без него соединение отклоняем.
    // Пустой токен / остановленный пульт = доступ закрыт.
    let expected = TOKEN.lock().map(|t| t.clone().unwrap_or_default()).unwrap_or_default();
    if !RUNNING.load(Ordering::Relaxed) || expected.is_empty() {
        return Err(tr!("пульт остановлен", "remote control is stopped"));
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
        return Err(tr!("пульт остановлен", "remote control is stopped"));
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

async fn handle_page<S: AsyncRead + AsyncWrite + Unpin>(mut stream: S, head: &str, page: String) {
    let expected = TOKEN.lock().map(|t| t.clone().unwrap_or_default()).unwrap_or_default();
    // токен обязателен всегда: из первой строки запроса берём query
    let query = head
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|path| path.split_once('?'))
        .map(|(_, q)| q.to_string())
        .unwrap_or_default();
    let token_ok = token_matches(&query, &expected);
    let (code, body) = if !token_ok {
        ("401 Forbidden", tr!("Откройте ссылку из настроек АРТУСА (с токеном).", "Open the link from the ARTUS settings (with the token).").to_string())
    } else if head.starts_with("GET / ") || head.contains("GET /?") {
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
    let _ = stream.shutdown().await;
}

// ── Страница-пульт (отдаётся с телефона) ─────────────────────────────────────

fn recorder_page() -> String {
    // WebSocket — тот же host:port, что и страница (wss): исключение
    // сертификата принимается один раз, второго порта нет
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
const wsUrl = `${wsProto}://${location.host}/audio?token=${wsToken}`;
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
  } catch (e) { log("Нет доступа к микрофону: " + (e.message || e.name)); stop(); }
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
</script></body></html>"#.to_string()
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
