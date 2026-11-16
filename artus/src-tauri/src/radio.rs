//! Этап 40: интернет-радио — каталог станций с radiopotok.ru.
//! «обнови радиостанции» (skills/radio.ts) → radio_fetch_catalog: выкачиваем
//! каталог https://radiopotok.ru/radiostations (объекты STATIONS[id] = {...}
//! встроены в HTML) и добираем постранично POST-ом /radio/moar_list — ровно
//! как сайт (24 станции на страницу, пока страница приносит новое). Ключей
//! и авторизации не нужно; ошибки — человекочитаемые tr!/trf!.

use crate::{tr, trf};
use serde::Serialize;
use std::io::Read;
use std::time::Duration;

#[derive(Serialize)]
pub struct RadioStation {
    pub id: String,
    pub name: String,
    pub streams: Vec<String>,
}

const BASE_URL: &str = "https://radiopotok.ru";
const UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36";
const PAGE_CAP: u32 = 60; // 24 станции/страница → запас поверх ~48 фактических
const BODY_CAP: u64 = 8 * 1024 * 1024; // страница каталога ~100 КБ

fn body_of(resp: ureq::Response, what: &str) -> Result<String, String> {
    let mut text = String::new();
    resp.into_reader()
        .take(BODY_CAP)
        .read_to_string(&mut text)
        .map_err(|e| trf!("Радио: {what} — тело не прочитано ({e})", "Radio: {what} — body read failed ({e})"))?;
    Ok(text)
}

fn fetch_first_page() -> Result<String, String> {
    let resp = ureq::get(&format!("{BASE_URL}/radiostations"))
        .timeout(Duration::from_secs(20))
        .set("User-Agent", UA)
        .call()
        .map_err(|e| trf!("Радио: каталог не получен ({e})", "Radio: catalog fetch failed ({e})"))?;
    body_of(resp, "каталог")
}

fn fetch_page(page: u32) -> Result<String, String> {
    let resp = ureq::post(&format!("{BASE_URL}/radio/moar_list"))
        .timeout(Duration::from_secs(20))
        .set("User-Agent", UA)
        .set("X-Requested-With", "XMLHttpRequest")
        .send_form(&[("page", &page.to_string()), ("url", "/radio/moar_list")])
        .map_err(|e| trf!("Радио: страница {page} не получена ({e})", "Radio: page {page} fetch failed ({e})"))?;
    body_of(resp, "страница каталога")
}

/// Разбор страницы: все `STATIONS[<id>] = {...}` до `</script>`.
/// Поле stream — это строка с вложенным JSON: [{title, file, id}, ...].
fn extract_stations(html: &str) -> Vec<RadioStation> {
    let mut out = Vec::new();
    let mut rest = html;
    while let Some(pos) = rest.find("STATIONS[") {
        let after = &rest[pos + "STATIONS[".len()..];
        let Some(rb) = after.find(']') else { break };
        if rb == 0 || !after[..rb].bytes().all(|b| b.is_ascii_digit()) {
            rest = &after[rb..];
            continue;
        }
        let id = after[..rb].to_string();
        let after_id = &after[rb + 1..];
        let Some(eq) = after_id.find('=') else { break };
        let body_part = &after_id[eq + 1..];
        let Some(end) = body_part.find("</script>") else { break };
        let body = body_part[..end].trim().trim_end_matches(';');
        rest = &body_part[end..];
        if let Ok(v) = serde_json::from_str::<serde_json::Value>(body) {
            let name = v
                .get("name")
                .and_then(|x| x.as_str())
                .unwrap_or("")
                .trim()
                .to_string();
            let streams: Vec<String> = v
                .get("stream")
                .and_then(|x| x.as_str())
                .and_then(|s| serde_json::from_str::<serde_json::Value>(s).ok())
                .and_then(|arr| arr.as_array().cloned())
                .unwrap_or_default()
                .iter()
                .filter_map(|it| {
                    it.get("file")
                        .and_then(|f| f.as_str())
                        .map(|f| f.trim().to_string())
                        .filter(|f| !f.is_empty())
                })
                .collect();
            if !name.is_empty() && !streams.is_empty() {
                out.push(RadioStation { id, name, streams });
            }
        }
    }
    out
}

fn fetch_catalog_blocking() -> Result<Vec<RadioStation>, String> {
    let html = fetch_first_page()?;
    let mut stations = extract_stations(&html);
    // добираем постранично, пока появляются новые станции; сбой страницы
    // не валит весь каталог — отдаём то, что уже собрали
    for page in 2..=PAGE_CAP {
        let html = match fetch_page(page) {
            Ok(h) => h,
            Err(_) => break,
        };
        let got = extract_stations(&html);
        let mut new = 0usize;
        for st in got {
            if !stations.iter().any(|s| s.id == st.id) {
                stations.push(st);
                new += 1;
            }
        }
        if new == 0 {
            break;
        }
    }
    if stations.is_empty() {
        return Err(tr!(
            "Радио: в каталоге не нашлось ни одной станции — сайт изменился?",
            "Radio: no stations found in the catalog — has the site changed?"
        ));
    }
    Ok(stations)
}

#[tauri::command(async)]
pub async fn radio_fetch_catalog() -> Result<Vec<RadioStation>, String> {
    // ureq блокирующий — не в async-воркере tokio (как в streams.rs)
    tokio::task::spawn_blocking(fetch_catalog_blocking)
        .await
        .map_err(|e| trf!("Радио: поток каталога упал ({e})", "Radio: catalog thread failed ({e})"))?
}
