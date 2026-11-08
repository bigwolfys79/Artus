//! «Включи музыку на ютубе / на твиче» → сразу играет первый результат.
//! YouTube: страница поиска → первый videoId → youtube.com/watch?v=…
//! Twitch: публичный GQL (client-id веб-приложения) → первый канал →
//! twitch.tv/<login> — трансфер стартует сам.
//! Если разбор не удался, фронтенд откатывается на страницу результатов.

use crate::util::CreationFlags;
use crate::{tr, trf};
use serde_json::json;
use std::io::Read;
use std::time::Duration;

fn urlencode(s: &str) -> String {
    let mut out = String::new();
    for b in s.as_bytes() {
        match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(*b as char)
            }
            _ => out.push_str(&format!("%{b:02X}")),
        }
    }
    out
}

/// Все «videoRenderer» на странице результатов: (id, название) по порядку.
fn collect_videos(html: &str) -> Vec<(String, String)> {
    const MARKER: &str = r#""videoRenderer":{"videoId":""#;
    let mut out = Vec::new();
    let mut pos = 0usize;
    while let Some(found) = html[pos..].find(MARKER) {
        let abs = pos + found + MARKER.len();
        let id: String = html[abs..].chars().take_while(|c| *c != '"').collect();
        if id.len() != 11 || !id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            pos = abs;
            continue;
        }
        let title = html[abs..]
            .find(r#""title":{"runs":[{"text":""#)
            .and_then(|p| {
                let ts = abs + p + r#""title":{"runs":[{"text":""#.len();
                let raw: String = html[ts..].chars().take_while(|c| *c != '"').collect();
                (!raw.is_empty()).then(|| raw)
            })
            .unwrap_or_else(|| tr!("ролик", "video"))
            .replace(r"\u0026", "&")
            .replace(r#"\""#, "\"")
            .replace("\\/", "/");
        out.push((id, title));
        pos = abs;
    }
    out
}

/// Открыть ролик с порядковым номером `skip` (0 — первый, 1 — «следующий»).
fn yt_play_blocking(query: &str, skip: u32) -> Result<String, String> {
    let url = format!("https://www.youtube.com/results?search_query={}", urlencode(query));
    let resp = ureq::get(&url)
        .set(
            "User-Agent",
            "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
        )
        .set("Accept-Language", "ru,en;q=0.8")
        .timeout(Duration::from_secs(20))
        .call()
        .map_err(|e| trf!("youtube не ответил: {e}", "youtube did not respond: {e}"))?;
    // лимит чтения: страница-агрегат YouTube может быть огромной — 10 МБ хватит
    // с запасом (в web.rs так же), без take() читаем всё тело в память
    let mut reader = resp.into_reader().take(10 * 1024 * 1024);
    let mut html_bytes = Vec::new();
    reader
        .read_to_end(&mut html_bytes)
        .map_err(|e| trf!("ответ youtube: {e}", "youtube response: {e}"))?;
    let html = String::from_utf8_lossy(&html_bytes).to_string();
    let videos = collect_videos(&html);
    let (id, title) = videos
        .get(skip as usize)
        // [no-more] — код для фронта (playlist кончился)
        .ok_or_else(|| format!("[no-more] {}", tr!("по этому запросу больше нечего включать", "nothing more to play for this query")))?;
    let watch = format!("https://www.youtube.com/watch?v={id}");
    std::process::Command::new("cmd")
        .args(["/C", "start", "", &watch])
        .creation_flags(0x08000000)
        .spawn()
        .map_err(|e| trf!("не открыть браузер: {e}", "failed to open the browser: {e}"))?;
    Ok(title.clone())
}

/// Найти ролик по запросу и открыть. `skip` — сколько результатов пропустить
/// («следующий» = 1). Возвращает название.
#[tauri::command]
pub async fn yt_play(query: String, skip: Option<u32>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || yt_play_blocking(&query, skip.unwrap_or(0)))
        .await
        .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

const TWITCH_CLIENT_ID: &str = "kimne78kx3ncx6brgo4mv6wki5h1ko";

/// Нормализация логина для сопоставления БЕЗ подчёркиваний: голосом число
/// «нижних подчёркиваний» не передать — STT пишет сколько угодно, а каналы
/// «samoylov», «samoylov_» и «samoylov___» с точки зрения пользователя одно
/// и то же имя. Сравниваем в нижнем регистре без «_».
fn norm_login(s: &str) -> String {
    s.to_lowercase().replace('_', "")
}

/// Первый канал Twitch по запросу, начиная с позиции `skip` («следующий» = 1).
/// Приоритет: точное совпадение логина без учёта «_» (при skip=0), затем
/// порядок выдачи поиска. Если поиск пуст и в запросе есть «_» — повторяем
/// без них: Twitch поиск по «samoylov_» может ничего не найти, а по
/// «samoylov» находит и канал «samoylov___».
fn first_twitch_channel(query: &str, skip: u32) -> Result<(String, String), String> {
    let mut items = twitch_search_channels(query).unwrap_or_default();
    // поиск по «samoylov_» может не найти канал «samoylov___» — повторяем
    // без подчёркиваний, если первый заход дал пустоту
    if items.is_empty() && query.contains('_') {
        if let Some(items2) = twitch_search_channels(&query.replace('_', "")) {
            items = items2;
        }
    }
    if items.is_empty() {
        return Err(format!(
            "[no-more] {}",
            tr!("на twitch не нашлось такого канала", "no such channel found on twitch")
        ));
    }

    // точное совпадение без учёта подчёркиваний — сильнее порядка выдачи
    if skip == 0 {
        let q = norm_login(query);
        for it in &items {
            if let Some(l) = it["login"].as_str() {
                if norm_login(l) == q && !q.is_empty() {
                    let name = it["displayName"].as_str().unwrap_or(l);
                    return Ok((l.to_string(), name.to_string()));
                }
            }
        }
    }

    let first = items
        .get(skip as usize)
        .ok_or_else(|| format!("[no-more] {}", tr!("на twitch больше нечего включать", "nothing more to play on twitch")))?;
    let login = first["login"].as_str().ok_or_else(|| tr!("у канала нет логина", "the channel has no login"))?;
    let name = first["displayName"].as_str().unwrap_or(login);
    Ok((login.to_string(), name.to_string()))
}

fn twitch_search_channels(query: &str) -> Option<Vec<serde_json::Value>> {
    let gql = format!(
        "{{ searchFor(userQuery: {}, platform: \"all\") {{ channels {{ items {{ login displayName }} }} }} }}",
        serde_json::to_string(query).unwrap_or_else(|_| "\"\"".into())
    );
    let body = json!({ "query": gql });
    let resp = ureq::post("https://gql.twitch.tv/gql")
        .set("client-id", TWITCH_CLIENT_ID)
        .timeout(Duration::from_secs(15))
        .send_json(body)
        .ok()?;
    let v: serde_json::Value = resp.into_json().ok()?;
    Some(
        v["data"]["searchFor"]["channels"]["items"]
            .as_array()?
            .clone(),
    )
}

/// Кандидат канала для окна выбора (имя, логин, живость).
#[derive(serde::Serialize)]
pub struct TwitchCandidate {
    pub login: String,
    pub name: String,
    pub live: bool,
    pub viewers: u64,
}

/// Кандидаты каналов по запросу (до 6) — для нумерованного списка в окне.
/// Тот же публичный GQL searchFor, но с живостью и зрителями.
#[tauri::command(async)]
pub async fn twitch_search_candidates(query: String) -> Result<Vec<TwitchCandidate>, String> {
    tokio::task::spawn_blocking(move || {
        let q = query.trim();
        if q.is_empty() {
            return Ok(Vec::new());
        }
        let gql = format!(
            "{{ searchFor(userQuery: {}, platform: \"all\") {{ channels {{ items {{ login displayName stream {{ viewersCount }} }} }} }} }}",
            serde_json::to_string(q).unwrap_or_else(|_| "\"\"".into())
        );
        let body = json!({ "query": gql });
        let resp = ureq::post("https://gql.twitch.tv/gql")
            .set("client-id", TWITCH_CLIENT_ID)
            .timeout(Duration::from_secs(15))
            .send_json(body)
            .map_err(|e| trf!("twitch не ответил: {e}", "twitch did not respond: {e}"))?;
        let v: serde_json::Value = resp
            .into_json()
            .map_err(|e| trf!("ответ twitch: {e}", "twitch response: {e}"))?;
        let mut out = Vec::new();
        if let Some(items) = v["data"]["searchFor"]["channels"]["items"].as_array() {
            for it in items.iter().take(6) {
                let Some(login) = it["login"].as_str() else { continue };
                out.push(TwitchCandidate {
                    login: login.into(),
                    name: it["displayName"].as_str().unwrap_or(login).into(),
                    live: !it["stream"].is_null(),
                    viewers: it["stream"]["viewersCount"].as_u64().unwrap_or(0),
                });
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// «Включи … на твиче»: открыть канал с номером `skip` — трансляция заиграет сама.
#[tauri::command]
pub async fn twitch_play(query: String, skip: Option<u32>) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let (login, name) = first_twitch_channel(&query, skip.unwrap_or(0))?;
        // login приходит из внешнего GQL-ответа: без валидации злонамеренный
        // или битый ответ мог бы вставить метасимволы cmd в URL
        if login.is_empty() || !login.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
            return Err(tr!("twitch вернул некорректный логин канала", "twitch returned an invalid channel login"));
        }
        let url = format!("https://www.twitch.tv/{login}");
        std::process::Command::new("cmd")
            .args(["/C", "start", "", &url])
            .creation_flags(0x08000000)
            .spawn()
            .map_err(|e| trf!("не открыть браузер: {e}", "failed to open the browser: {e}"))?;
        Ok::<String, String>(name.to_string())
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::norm_login;

    #[test]
    fn norm_login_ignores_underscores_and_case() {
        // «самойлов_» голосом даёт непредсказуемое число «_» — все варианты
        // должны сводиться к одному каналу
        assert_eq!(norm_login("samoylov___"), norm_login("samoylov_"));
        assert_eq!(norm_login("Samoylov"), norm_login("samoylov"));
        assert_eq!(norm_login("__a__b__"), "ab");
        assert_ne!(norm_login("samoylov"), norm_login("samoylova"));
    }
}
