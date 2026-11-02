//! Ответы из интернета голосом: «найди, с каким счётом сыграла команда».
//! Запрос → lite-выдача DuckDuckGo (без браузера) → текст снипетов →
//! пересказ локальной моделью на фронте. Сайт не открывается.
//!
//! Разметки минимум (lite-версия): ссылки в <a class="result-link">,
//! описания в <td class="result-snippet">. Теги снимаем сканером.

use serde_json::Value;
use std::io::Read;
use std::time::Duration;

use crate::{tr, trf};

/// Снять HTML-теги и раскодировать основные сущности (script/style — вырезаем).
fn strip_tags(html: &str) -> String {
    let mut no_blocks = String::with_capacity(html.len());
    let mut rest = html;
    loop {
        let next = ["<script", "<style"]
            .iter()
            .filter_map(|b| rest.find(b).map(|i| (i, *b)))
            .min_by_key(|(i, _)| *i);
        match next {
            None => {
                no_blocks.push_str(rest);
                break;
            }
            Some((i, block)) => {
                let end_key = if block == "<script" { "</script>" } else { "</style>" };
                match rest[i..].find(end_key) {
                    Some(k) => {
                        no_blocks.push_str(&rest[..i]);
                        rest = &rest[i + k + end_key.len()..];
                    }
                    None => {
                        no_blocks.push_str(rest);
                        break;
                    }
                }
            }
        }
    }
    let mut out = String::with_capacity(no_blocks.len());
    let mut in_tag = false;
    let mut chars = no_blocks.chars().peekable();
    while let Some(c) = chars.next() {
        match c {
            '<' => in_tag = true,
            '>' => in_tag = false,
            _ if in_tag => {}
            '&' => {
                // &amp; &lt; &gt; &quot; &#39; &nbsp;
                let mut ent = String::new();
                while let Some(&e) = chars.peek() {
                    if e == ';' || ent.len() > 8 {
                        break;
                    }
                    ent.push(e);
                    chars.next();
                }
                out.push(match ent.as_str() {
                    "amp" => '&',
                    "lt" => '<',
                    "gt" => '>',
                    "quot" => '"',
                    "#39" | "apos" => '\'',
                    "nbsp" => ' ',
                    _ => ' ',
                });
            }
            _ => out.push(c),
        }
    }
    // схлопываем пробелы
    let mut compact = String::with_capacity(out.len());
    let mut prev_space = true;
    for c in out.chars() {
        let space = c.is_whitespace();
        if !(space && prev_space) {
            compact.push(if space { ' ' } else { c });
        }
        prev_space = space;
    }
    compact.trim().to_string()
}

/// Вытащить содержимое всех фрагментов с маркером `marker` до закрывающего
/// тега `close` (result-snippet / result-link в выдаче DuckDuckGo lite).
fn extract_fragments(html: &str, marker: &str, close: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut from = 0usize;
    while let Some(i) = html[from..].find(marker) {
        let start = from + i + marker.len();
        // пропускаем атрибуты до конца открывающего тега
        let Some(gt) = html[start..].find('>') else { break };
        let content_start = start + gt + 1;
        let Some(end) = html[content_start..].find(close) else { break };
        let piece = strip_tags(&html[content_start..content_start + end]);
        if piece.len() > 2 {
            out.push(piece);
        }
        from = content_start + end;
        if out.len() >= 8 {
            break;
        }
    }
    out
}

/// Разыменовать ссылки результатов DuckDuckGo lite: href="//duckduckgo.com/l/?uddg=<urlencoded>".
fn extract_result_urls(html: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut from = 0usize;
    while let Some(i) = html[from..].find("class=\"result-link\"") {
        // href ищем ВНУТРИ открывающего тега <a ...>
        let tag_start = html[..from + i].rfind("<a ").map(|p| p + 3).unwrap_or(from + i);
        if let Some(seg) = html.get(tag_start..from + i) {
            if let Some(h) = seg.find("href=\"") {
                let rest = &seg[h + 6..];
                if let Some(end) = rest.find('"') {
                    let raw = &rest[..end];
                    // //duckduckgo.com/l/?uddg=<encoded>
                    if let Some(p) = raw.find("uddg=") {
                        let enc = &raw[p + 5..];
                        let dec_end = enc.find('&').unwrap_or(enc.len());
                        let real = percent_decode(&enc[..dec_end]);
                        if real.starts_with("http")
                            && !real.contains("duckduckgo.com")
                            && !out.iter().any(|u: &String| u == &real)
                        {
                            out.push(real);
                        }
                    }
                }
            }
        }
        from += i + 10;
        if out.len() >= 6 {
            break;
        }
    }
    out
}

/// percent-декодирование (%XX и '+' → пробел).
fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let hex = |b: u8| -> Option<u8> {
        match b {
            b'0'..=b'9' => Some(b - b'0'),
            b'a'..=b'f' => Some(b - b'a' + 10),
            b'A'..=b'F' => Some(b - b'A' + 10),
            _ => None,
        }
    };
    let mut out: Vec<u8> = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        match bytes[i] {
            b'%' if i + 2 < bytes.len() => {
                if let (Some(h), Some(l)) = (hex(bytes[i + 1]), hex(bytes[i + 2])) {
                    out.push(h * 16 + l);
                    i += 3;
                } else {
                    out.push(b'%');
                    i += 1;
                }
            }
            b'+' => {
                out.push(b' ');
                i += 1;
            }
            b => {
                out.push(b);
                i += 1;
            }
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

const PAGE_UA: &str = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36";

/// Скачать страницу и вытащить читаемый текст (до ~2500 знаков).
fn fetch_page_text(url: &str) -> Option<String> {
    let resp = ureq::get(url)
        .set("User-Agent", PAGE_UA)
        .set("Accept", "text/html,application/xhtml+xml,*/*;q=0.8")
        .set("Accept-Language", "ru-RU,ru;q=0.9,en;q=0.5")
        .timeout(Duration::from_secs(8))
        .call()
        .ok()?;
    let ct = resp.content_type().to_string();
    if !ct.contains("text/html") && !ct.contains("text/plain") && !ct.contains("xml") {
        return None;
    }
    let mut html = String::new();
    resp.into_reader()
        .take(600_000)
        .read_to_string(&mut html)
        .ok()?;
    let text = strip_tags(&html);
    let cut: String = text.chars().take(2500).collect();
    if cut.chars().count() < 150 {
        return None; // заглушки и почти пустые страницы не несут ответа
    }
    Some(cut)
}

/// Найти ответ в интернете: выдача DuckDuckGo lite → СКАЧИВАЕМ топ-страницы
/// результатов (снипеты почти не содержат ответов — так делают все
/// Perplexity-подобные помощники: gpt-researcher, local-deep-researcher) →
/// текст источников уходит модели на фронте.
#[tauri::command]
pub async fn web_answer(query: String) -> Result<String, String> {
    if query.trim().is_empty() {
        return Err(tr!("пустой запрос", "empty query"));
    }
    tokio::task::spawn_blocking(move || {
        let q = crate::pc::utf8_percent(&query);
        let url = format!("https://lite.duckduckgo.com/lite/?q={q}");
        let resp = ureq::get(&url)
            .set("User-Agent", PAGE_UA)
            .set("Accept-Language", "ru-RU,ru;q=0.9,en;q=0.5")
            .timeout(Duration::from_secs(15))
            .call()
            .map_err(|e| trf!("поиск недоступен: {e}", "search is unavailable: {e}"))?;
        let mut html = String::new();
        resp.into_reader()
            .take(3_000_000)
            .read_to_string(&mut html)
            .map_err(|e| trf!("не прочитать выдачу: {e}", "failed to read the results page: {e}"))?;
        // DuckDuckGo чередует кавычки: class='result-link' то в одинарных,
        // то в двойных — нормализуем к двойным, иначе парсер слепой
        let html = html
            .replace("class='result-link'", "class=\"result-link\"")
            .replace("class='result-snippet'", "class=\"result-snippet\"");

        let urls = extract_result_urls(&html);
        let snippets = extract_fragments(&html, "class=\"result-snippet\"", "</td>");
        if urls.is_empty() && snippets.is_empty() {
            return Err(tr!("поиск не дал результатов", "the search returned no results"));
        }

        // качаем до 3 страниц ПАРАЛЛЕЛЬНО (8 с на страницу)
        let mut sources: Vec<String> = Vec::new();
        let mut handles = Vec::new();
        for u in urls.iter().take(4) {
            let u = u.clone();
            handles.push(std::thread::spawn(move || {
                let text = fetch_page_text(&u)?;
                Some((u, text))
            }));
        }
        let mut page_count = 0;
        for h in handles {
            if let Ok(Some((u, text))) = h.join() {
                page_count += 1;
                sources.push(format!("ИСТОЧНИК {}: {}\n{}", page_count, u, text));
            }
        }

        let mut out = String::new();
        if sources.is_empty() {
            // ни одна страница не отдалась — отдаём хотя бы снипеты
            for (i, sn) in snippets.iter().enumerate().take(5) {
                out.push_str(&format!("ФРАГМЕНТ {}: {}\n", i + 1, sn));
            }
            if out.is_empty() {
                return Err(tr!("страницы результатов недоступны", "result pages are unreachable"));
            }
        } else {
            for s in &sources {
                out.push_str(s);
                out.push_str("\n\n");
            }
            // снипеты добавляем в конец — иногда в них то, чего нет на страницах
            for (i, sn) in snippets.iter().enumerate().take(4) {
                out.push_str(&format!("ФРАГМЕНТ выдачи {}: {}\n", i + 1, sn));
            }
        }
        let cut: String = out.chars().take(9000).collect();
        Ok(cut)
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Определить страну пользователя по IP: ipwho.is, при сбое — ipapi.co
/// (оба бесплатные, без ключей). Возвращает «Страна|КОД ВАЛЮТЫ|Город».
#[tauri::command]
pub async fn geo_ip() -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let mut last_err = String::new();
        for url in ["https://ipwho.is/", "https://ipapi.co/json/"] {
            match geo_from_provider(url) {
                Ok(s) => return Ok(s),
                Err(e) => last_err = e,
            }
        }
        Err(trf!("геолокация не сработала: {last_err}", "geolocation failed: {last_err}"))
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}

/// Запросить провайдера и вытащить страну/валюту (два формата ответа).
fn geo_from_provider(url: &str) -> Result<String, String> {
    let resp = ureq::get(url)
        .set("User-Agent", PAGE_UA)
        .timeout(Duration::from_secs(10))
        .call()
        .map_err(|e| format!("{url}: {e}"))?;
    let mut body = String::new();
    resp.into_reader()
        .take(500_000)
        .read_to_string(&mut body)
        .map_err(|e| trf!("не прочитать ответ: {e}", "failed to read the response: {e}"))?;
    let v: Value = serde_json::from_str(&body)
        .map_err(|e| trf!("кривой ответ геолокации: {e}", "malformed geolocation response: {e}"))?;
    if v["success"].as_bool() == Some(false) {
        return Err(tr!("провайдер вернул отказ", "the provider returned a refusal"));
    }
    // ipwho.is: {country, currency: {code}}; ipapi.co: {country_name, currency: "BYN"}
    let country = v["country"]
        .as_str()
        .or_else(|| v["country_name"].as_str())
        .unwrap_or("")
        .to_string();
    let currency = v["currency"]["code"]
        .as_str()
        .or_else(|| v["currency"].as_str())
        .unwrap_or("")
        .to_string();
    let city = v["city"].as_str().unwrap_or("").to_string();
    if currency.is_empty() {
        return Err(tr!("не удалось определить валюту страны", "could not determine the country's currency"));
    }
    Ok(format!("{country}|{currency}|{city}"))
}

/// Курс base → target: открытый API open.er-api.com (без ключей, 160+ валют).
/// Возвращает «rate|дата обновления|base|target».
#[tauri::command]
pub async fn exchange_rate(base: String, target: String) -> Result<String, String> {
    let base = base.trim().to_uppercase();
    let target = target.trim().to_uppercase();
    for c in [&base, &target] {
        if c.is_empty() || c.len() != 3 || !c.chars().all(|ch| ch.is_ascii_alphabetic()) {
            return Err(trf!("неверный код валюты: {c}", "invalid currency code: {c}"));
        }
    }
    tokio::task::spawn_blocking(move || {
        let url = format!("https://open.er-api.com/v6/latest/{base}");
        let resp = ureq::get(&url)
            .set("User-Agent", PAGE_UA)
            .timeout(Duration::from_secs(10))
            .call()
            .map_err(|e| trf!("сервис курсов недоступен: {e}", "the exchange rate service is unavailable: {e}"))?;
        let mut body = String::new();
        resp.into_reader()
            .take(2_000_000)
            .read_to_string(&mut body)
            .map_err(|e| trf!("не прочитать курсы: {e}", "failed to read the rates: {e}"))?;
        let v: Value = serde_json::from_str(&body)
            .map_err(|e| trf!("кривой ответ сервиса: {e}", "malformed service response: {e}"))?;
        if v["result"].as_str() != Some("success") {
            return Err(tr!("сервис вернул ошибку", "the service returned an error"));
        }
        let rate = v["rates"][&target]
            .as_f64()
            .ok_or_else(|| trf!("{target} нет в списке курсов", "{target} is not in the list of rates"))?;
        let date = v["time_last_update_utc"]
            .as_str()
            .unwrap_or("")
            .get(5..16)
            .unwrap_or("")
            .trim()
            .to_string();
        Ok(format!("{rate:.2}|{date}|{base}|{target}"))
    })
    .await
    .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?
}
