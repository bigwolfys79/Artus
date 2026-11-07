//! Этап 36: «кто стримит?» — статус каналов Twitch (Helix) и YouTube (/live-трюк).
//! Twitch: App access token (client_credentials) — без логина пользователя;
//! батч-проверка до 100 каналов одним запросом Helix /streams.
//! YouTube: GET /channel/<id>/live (или /@handle/live) — если в эфире, сервер
//! редиректит на watch?v=<id>; oEmbed отдаёт название без API-ключа.
//! Кэширование ответа (90 с) — на фронте (streams.ts), Rust ходит в сеть каждый раз.

use crate::{tr, trf};
use serde::Serialize;

#[derive(Serialize)]
pub struct StreamItem {
    pub platform: String, // "twitch" | "youtube"
    pub channel: String,
    pub title: String,
    pub game: String,
    pub viewers: u64,
    /// Название стрима у YouTube = title; у Twitch title тоже название трансляции.
    pub url: String,
}

// ── Twitch ───────────────────────────────────────────────────────────────────

/// App access token с кэшем в памяти (истекает за 60 с до реального срока).
fn twitch_app_token(client_id: &str, client_secret: &str) -> Result<String, String> {
    use std::sync::{Mutex, OnceLock};
    static TOKEN: OnceLock<Mutex<Option<(String, std::time::Instant, u64)>>> = OnceLock::new();
    let slot = TOKEN.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = slot.lock() {
        if let Some((token, at, ttl)) = guard.as_ref() {
            // обновляем заранее: за минуту до истечения
            if at.elapsed().as_secs() + 60 < *ttl {
                return Ok(token.clone());
            }
        }
    }
    let resp = ureq::post("https://id.twitch.tv/oauth2/token")
        .timeout(std::time::Duration::from_secs(20))
        .send_form(&[
            ("client_id", client_id),
            ("client_secret", client_secret),
            ("grant_type", "client_credentials"),
        ])
        .map_err(|e| trf!("Twitch: токен не получен ({e})", "Twitch: token request failed ({e})"))?;
    let v: serde_json::Value = resp
        .into_json()
        .map_err(|e| trf!("Twitch: токен не разобран ({e})", "Twitch: token parse failed ({e})"))?;
    let token = v["access_token"]
        .as_str()
        .ok_or_else(|| tr!("Twitch: ответ без access_token (проверьте client_id/secret)", "Twitch: no access_token in response (check client_id/secret)"))?
        .to_string();
    let ttl = v["expires_in"].as_u64().unwrap_or(3600);
    if let Ok(mut guard) = slot.lock() {
        *guard = Some((token.clone(), std::time::Instant::now(), ttl));
    }
    Ok(token)
}

/// Кто из перечисленных каналов Twitch сейчас в эфире (батч, до 100 логинов).
/// ureq блокирующий (до 20 с) — тело в spawn_blocking, как в phone.rs:
/// синхронное тело держало бы воркера tokio-рантайма.
#[tauri::command(async)]
pub async fn twitch_streams(
    client_id: String,
    client_secret: String,
    logins: Vec<String>,
) -> Result<Vec<StreamItem>, String> {
    tokio::task::spawn_blocking(move || twitch_streams_blocking(client_id, client_secret, logins))
        .await
        .map_err(|e| trf!("задача опроса Twitch: {e}", "Twitch poll task: {e}"))?
}

fn twitch_streams_blocking(
    client_id: String,
    client_secret: String,
    logins: Vec<String>,
) -> Result<Vec<StreamItem>, String> {
    if logins.is_empty() {
        return Ok(Vec::new());
    }
    let token = twitch_app_token(&client_id, &client_secret)?;
    // user_login можно повторять — Helix принимает до 100 параметров
    let mut url = String::from("https://api.twitch.tv/helix/streams?");
    for l in &logins {
        url.push_str(&format!("user_login={}&", urlencode(l)));
    }
    let resp = ureq::get(url.trim_end_matches('&'))
        .timeout(std::time::Duration::from_secs(20))
        .set("Client-Id", &client_id)
        .set("Authorization", &format!("Bearer {token}"))
        .call()
        .map_err(|e| trf!("Twitch: запрос стримов ({e})", "Twitch: streams request failed ({e})"))?;
    let v: serde_json::Value = resp
        .into_json()
        .map_err(|e| trf!("Twitch: ответ не разобран ({e})", "Twitch: response parse failed ({e})"))?;
    let mut out = Vec::new();
    if let Some(data) = v["data"].as_array() {
        for s in data {
            out.push(StreamItem {
                platform: "twitch".into(),
                channel: s["user_name"].as_str().unwrap_or_default().into(),
                title: s["title"].as_str().unwrap_or_default().into(),
                game: s["game_name"].as_str().unwrap_or_default().into(),
                viewers: s["viewer_count"].as_u64().unwrap_or(0),
                url: format!("https://twitch.tv/{}", s["user_login"].as_str().unwrap_or_default()),
            });
        }
    }
    Ok(out)
}

/// Минимальный urlencode для значений query-параметра.
fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

// ── YouTube ──────────────────────────────────────────────────────────────────

/// Кто из каналов YouTube сейчас в эфире. Адрес: UC…-ID или @handle / кастомный путь.
/// Трюк: /live-страница живого канала редиректит на watch?v=<id>; у офлайн-канала — нет.
/// Серия блокирующих запросов (до 20 с × каналов) — в spawn_blocking, как twitch.
#[tauri::command(async)]
pub async fn youtube_live(channels: Vec<String>) -> Result<Vec<StreamItem>, String> {
    tokio::task::spawn_blocking(move || youtube_live_blocking(channels))
        .await
        .map_err(|e| trf!("задача опроса YouTube: {e}", "YouTube poll task: {e}"))?
}

fn youtube_live_blocking(channels: Vec<String>) -> Result<Vec<StreamItem>, String> {
    let mut out = Vec::new();
    for ch in channels {
        let ch = ch.trim().trim_end_matches('/').to_string();
        if ch.is_empty() {
            continue;
        }
        // канонизация: «UC...» → /channel/UC..., «@name» и кастомные — как есть
        let path = if ch.starts_with("UC") {
            format!("channel/{ch}")
        } else if ch.starts_with('@') || ch.starts_with("c/") || ch.starts_with("user/") {
            ch.clone()
        } else {
            format!("@{ch}")
        };
        let url = format!("https://www.youtube.com/{path}/live");
        let resp = match ureq::get(&url)
            .timeout(std::time::Duration::from_secs(20))
            .set(
                "User-Agent",
                "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
            )
            .call()
        {
            Ok(r) => r,
            Err(ureq::Error::Status(404, _)) => continue, // канала нет — пропускаем молча
            Err(e) => {
                // один упавший канал не должен убивать весь опрос:
                // остальные каналы всё равно проверены — логируем и идём дальше
                eprintln!("youtube_live({ch}): {e}");
                continue;
            }
        };
        // финальный URL после редиректов: watch?v=<id> = в эфире
        let final_url = resp.get_url().to_string();
        let Some(video_id) = final_url
            .split("watch?v=")
            .nth(1)
            .map(|rest| rest.split('&').next().unwrap_or("").to_string())
            .filter(|id| !id.is_empty())
        else {
            continue; // не в эфире
        };
        // название + автор — oEmbed без API-ключа
        let (title, author) = match ureq::get(&format!(
            "https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v={video_id}&format=json"
        ))
        .timeout(std::time::Duration::from_secs(15))
        .call()
        {
            Ok(r) => {
                let v: serde_json::Value = r.into_json().unwrap_or(serde_json::Value::Null);
                (
                    v["title"].as_str().unwrap_or_default().to_string(),
                    v["author_name"].as_str().unwrap_or_default().to_string(),
                )
            }
            Err(_) => (String::new(), ch.clone()),
        };
        out.push(StreamItem {
            platform: "youtube".into(),
            channel: if author.is_empty() { ch.clone() } else { author },
            title,
            game: String::new(),
            viewers: 0,
            url: format!("https://www.youtube.com/watch?v={video_id}"),
        });
    }
    Ok(out)
}
