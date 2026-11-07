//! Этап 23: почта — чтение непрочитанных (IMAP) и отправка (SMTP).
//! Пароль приложения ходит параметром команды и НИКОГДА не попадает в журнал.
//! Чтение через BODY.PEEK — АРТУС не помечает письма прочитанными.
//! Подтверждение отправки — на фронте (ctx.askConfirm) ДО вызова mail_send.

use crate::{tr, trf};
use mailparse::{MailAddr, MailHeaderMap};
use serde::Serialize;

#[derive(Serialize)]
pub struct MailItem {
    pub from: String,
    pub subject: String,
    pub date: String,
    pub preview: String,
}

// ── RFC 2047: «=?windows-1251?B?…?=» → читаемый текст ────────────────────────
// mailparse 0.15 не публикует декодер заголовков (normalized_tokens приватен),
// поэтому компактная своя реализация: B (base64) и Q (quoted-printable).

fn decode_q(data: &str) -> Vec<u8> {
    let bytes = data.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'=' if i + 2 < bytes.len() => {
                let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
                if let Ok(v) = u8::from_str_radix(hex, 16) {
                    out.push(v);
                    i += 3;
                } else {
                    out.push(bytes[i]);
                    i += 1;
                }
            }
            b'_' => {
                out.push(b' ');
                i += 1;
            }
            c => {
                out.push(c);
                i += 1;
            }
        }
    }
    out
}

fn decode_charset(name: &str, bytes: &[u8]) -> String {
    match charset::Charset::for_label(name.as_bytes()) {
        Some(cs) => cs.decode(bytes).0.into_owned(),
        None => String::from_utf8_lossy(bytes).into_owned(),
    }
}

/// Декодирование encoded-words в значении заголовка («=?utf-8?B?…?=\s»).
fn decode_header_value(raw: &str) -> String {
    if !raw.contains("=?") {
        return raw.to_string();
    }
    let mut out = String::new();
    let mut rest = raw;
    let mut prev_encoded = false;
    while let Some(start) = rest.find("=?") {
        // текст до encoded-word
        let (before, tail) = rest.split_at(start);
        if !before.trim().is_empty() || !prev_encoded {
            out.push_str(before);
        } else {
            // пробел между соседними encoded-words — артефакт свёртки, глотаем
            out.push_str(before.trim_end_matches([' ', '\t', '\r', '\n']));
        }
        let after = &tail[2..];
        let Some(end) = after.find("?=") else {
            out.push_str(tail);
            break;
        };
        let word = &after[..end];
        let parts: Vec<&str> = word.split('?').collect();
        if parts.len() == 3 {
            let charset = parts[0];
            let enc = parts[1].to_ascii_uppercase();
            let data = parts[2];
            let bytes = match enc.as_str() {
                "B" | "b" => {
                    use base64::Engine;
                    base64::engine::general_purpose::STANDARD
                        .decode(data.replace(char::is_whitespace, ""))
                        .unwrap_or_default()
                }
                "Q" | "q" => decode_q(data),
                _ => data.as_bytes().to_vec(),
            };
            out.push_str(&decode_charset(charset, &bytes));
            prev_encoded = true;
        } else {
            out.push_str(&tail[..end + 2]);
            prev_encoded = false;
        }
        rest = &after[end + 2..];
    }
    out.push_str(rest);
    out
}

/// From: «Имя <addr>» с декодированием encoded-words.
fn from_header(parsed: &mailparse::ParsedMail) -> String {
    let Some(h) = parsed.headers.get_first_header("From") else {
        return String::new();
    };
    match mailparse::addrparse_header(h) {
        Ok(addrs) => addrs
            .iter()
            .map(|a| match a {
                MailAddr::Single(info) => {
                    // display_name — Option: без имени остаётся голый адрес
                    let name = decode_header_value(
                        info.display_name.clone().unwrap_or_default().as_str(),
                    );
                    if name.is_empty() {
                        info.addr.clone()
                    } else {
                        format!("{name} <{}>", info.addr)
                    }
                }
                MailAddr::Group(g) => g
                    .addrs
                    .first()
                    .map(|i| i.display_name.clone().unwrap_or_else(|| i.addr.clone()))
                    .unwrap_or_default(),
            })
            .collect::<Vec<_>>()
            .join(", "),
        // не разобрался addrparse — отдаём хотя бы декодированное как есть
        Err(_) => decode_header_value(&h.get_value()),
    }
}

/// Subject/Date: декодированное значение заголовка.
fn decoded_value(parsed: &mailparse::ParsedMail, name: &str) -> String {
    decoded_value_owned(parsed.headers.get_first_value(name).unwrap_or_default())
}

fn decoded_value_owned(raw: String) -> String {
    decode_header_value(&raw)
}

/// Текстовое превью: text/plain, иначе text/html без тегов. Обрезка до max.
fn body_preview(bytes: &[u8], max: usize) -> String {
    let Ok(parsed) = mailparse::parse_mail(bytes) else {
        return String::new();
    };
    fn walk(part: &mailparse::ParsedMail, mimetype: &str) -> Option<String> {
        if part.ctype.mimetype.eq_ignore_ascii_case(mimetype) {
            return part.get_body().ok();
        }
        for sub in &part.subparts {
            if let Some(found) = walk(sub, mimetype) {
                return Some(found);
            }
        }
        None
    }
    let raw = walk(&parsed, "text/plain").or_else(|| walk(&parsed, "text/html"));
    let Some(raw) = raw else { return String::new() };
    // html → текст: грубое снятие тегов достаточно для превью
    let mut text = raw;
    if text.contains('<') {
        text = text
            .replace("<br>", " ")
            .replace("<br/>", " ")
            .replace("<br />", " ")
            .replace("</p>", " ")
            .replace("</div>", " ");
        let mut out = String::new();
        let mut in_tag = false;
        for ch in text.chars() {
            match ch {
                '<' => in_tag = true,
                '>' => in_tag = false,
                c if !in_tag => out.push(c),
                _ => {}
            }
        }
        text = out;
    }
    let joined: String = text.split_whitespace().collect::<Vec<_>>().join(" ");
    let joined = decoded_value_owned(joined);
    if joined.chars().count() > max {
        format!("{}…", joined.chars().take(max).collect::<String>())
    } else {
        joined
    }
}

/// Непрочитанные письма (последние `limit` по порядку поступления).
/// IMAP-сессия блокирующая (десятки секунд) — тело в spawn_blocking, как в phone.rs.
#[tauri::command(async)]
pub async fn mail_unread(
    host: String,
    port: u16,
    user: String,
    pass: String,
    limit: Option<u32>,
) -> Result<Vec<MailItem>, String> {
    tokio::task::spawn_blocking(move || mail_unread_blocking(host, port, user, pass, limit))
        .await
        .map_err(|e| trf!("задача почты: {e}", "mail task: {e}"))?
}

fn mail_unread_blocking(
    host: String,
    port: u16,
    user: String,
    pass: String,
    limit: Option<u32>,
) -> Result<Vec<MailItem>, String> {
    let limit = limit.unwrap_or(5).clamp(1, 20);
    let tls = native_tls::TlsConnector::builder()
        .build()
        .map_err(|e| trf!("TLS-клиент: {e}", "TLS client: {e}"))?;
    let client = imap::connect((host.as_str(), port), &host, &tls).map_err(|e| {
        trf!("Нет связи с {host}:{port} ({e})", "Cannot reach {host}:{port} ({e})")
    })?;
    let mut session = client.login(&user, &pass).map_err(|(e, _)| {
        let s = format!("{e}");
        if s.contains("AUTHENTICATIONFAILED") || s.contains("authentication") {
            tr!("Вход не принят: проверьте логин и пароль приложения (для Gmail/Yandex нужен именно пароль приложения)",
                "Login rejected: check the user name and the app password (Gmail/Yandex require an app password)")
        } else {
            trf!("Вход не принят: {s}", "Login rejected: {s}")
        }
    })?;
    session.debug = false;
    let run = |session: &mut imap::Session<native_tls::TlsStream<std::net::TcpStream>>|
        -> Result<Vec<MailItem>, String> {
        session.select("INBOX").map_err(|e| trf!("INBOX: {e}", "INBOX: {e}"))?;
        let ids = session
            .search("UNSEEN")
            .map_err(|e| trf!("Поиск непрочитанных: {e}", "Unseen search: {e}"))?;
        let ids: Vec<u32> = ids.into_iter().collect();
        let start = ids.len().saturating_sub(limit as usize);
        let mut items = Vec::new();
        for id in &ids[start..] {
            let fetches = session
                .fetch(id.to_string(), "BODY.PEEK[]")
                .map_err(|e| trf!("Чтение письма: {e}", "Message fetch: {e}"))?;
            let Some(f) = fetches.iter().next() else { continue };
            let Some(body) = f.body() else { continue };
            let owned = body.to_vec();
            if let Ok(parsed) = mailparse::parse_mail(&owned) {
                items.push(MailItem {
                    from: from_header(&parsed),
                    subject: decoded_value(&parsed, "Subject"),
                    date: decoded_value(&parsed, "Date"),
                    preview: body_preview(&owned, 200),
                });
            }
        }
        Ok(items)
    };
    match run(&mut session) {
        Ok(items) => {
            let _ = session.logout();
            Ok(items)
        }
        Err(e) => {
            let _ = session.logout();
            Err(e)
        }
    }
}

/// Отправка письма через SMTP (подтверждение уже получено на фронте).
/// SMTP-транспорт блокирующий — тело в spawn_blocking, как в phone.rs.
#[tauri::command(async)]
pub async fn mail_send(
    host: String,
    port: u16,
    user: String,
    pass: String,
    to: String,
    subject: String,
    body: String,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || mail_send_blocking(host, port, user, pass, to, subject, body))
        .await
        .map_err(|e| trf!("задача почты: {e}", "mail task: {e}"))?
}

fn mail_send_blocking(
    host: String,
    port: u16,
    user: String,
    pass: String,
    to: String,
    subject: String,
    body: String,
) -> Result<(), String> {
    use lettre::{Message, SmtpTransport, Transport};
    let email = Message::builder()
        .from(
            user.parse()
                .map_err(|_| tr!("Некорректный адрес отправителя", "Invalid sender address"))?,
        )
        .to(to
            .parse()
            .map_err(|_| trf!("Некорректный адрес получателя: {to}", "Invalid recipient address: {to}"))?)
        .subject(&subject)
        .body(body)
        .map_err(|e| trf!("Письмо не собралось: {e}", "Message build failed: {e}"))?;
    let mut builder = if port == 465 {
        SmtpTransport::relay(&host).map_err(|e| trf!("SMTP: {e}", "SMTP: {e}"))?
    } else {
        SmtpTransport::starttls_relay(&host).map_err(|e| trf!("SMTP: {e}", "SMTP: {e}"))?
    };
    builder = builder
        .port(port)
        .credentials(lettre::transport::smtp::authentication::Credentials::new(user, pass));
    builder
        .build()
        .send(&email)
        .map_err(|e| trf!("Письмо не ушло: {e}", "Send failed: {e}"))?;
    Ok(())
}
