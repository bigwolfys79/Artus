//! Этап 20: умный дом через Home Assistant REST API (локальная сеть).
//! Авторизация — long-lived access token из профиля HA; токен передаётся
//! с фронта (localStorage) и НИГДЕ не логируется. Домены — белый список.

use serde::Serialize;
use std::time::Duration;

use crate::{tr, trf};

#[derive(Serialize)]
pub struct HassEntity {
    pub entity_id: String,
    pub name: String,
    pub domain: String,
    pub state: String,
    pub unit: String,
}

/// Домены, которые АРТУС имеет право видеть и дёргать.
const DOMAINS: &[&str] = &[
    "light", "switch", "climate", "scene", "script",
    "sensor", "binary_sensor", "cover", "fan", "humidifier", "media_player",
];

fn http_err(e: ureq::Error) -> String {
    match e {
        ureq::Error::Status(401, _) => tr!("HA 401: токен неверен или истёк", "HA 401: the token is invalid or expired"),
        ureq::Error::Status(code, resp) => {
            let body = resp.into_string().unwrap_or_default();
            format!("HA {code}: {}", body.chars().take(200).collect::<String>())
        }
        ureq::Error::Transport(t) => trf!("HA недоступен: {t}", "HA is unreachable: {t}"),
    }
}

/// GET/POST c Bearer-токеном. Токен никуда не выводится.
fn request(full_url: &str, token: &str, body: Option<&serde_json::Value>) -> Result<String, String> {
    let resp = match body {
        Some(b) => ureq::post(full_url)
            .set("Authorization", &format!("Bearer {token}"))
            .set("Accept", "application/json")
            .timeout(Duration::from_secs(8))
            .send_json(b.clone()),
        None => ureq::get(full_url)
            .set("Authorization", &format!("Bearer {token}"))
            .set("Accept", "application/json")
            .timeout(Duration::from_secs(8))
            .call(),
    };
    let resp = resp.map_err(http_err)?;
    resp.into_string()
        .map_err(|e| trf!("не прочитать ответ HA: {e}", "failed to read the HA response: {e}"))
}

fn valid_entity(entity: &str) -> bool {
    let mut it = entity.split('.');
    let d = it.next().unwrap_or("");
    let id = it.next().unwrap_or("");
    !d.is_empty()
        && !id.is_empty()
        && it.next().is_none()
        && entity.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' || c == '.')
}

/// Все интересующие сущности (этап 20). url без хвостового слэша, токен целиком.
#[tauri::command(async)]
pub async fn hass_states(url: String, token: String) -> Result<Vec<HassEntity>, String> {
    tokio::task::spawn_blocking(move || {
        let base = url.trim().trim_end_matches('/');
        if base.is_empty() || token.trim().is_empty() {
            return Err(tr!("Умный дом не настроен: укажите адрес и токен в ⚙.", "Smart home is not configured: set the address and token in ⚙."));
        }
        let raw = request(&format!("{base}/api/states"), token.trim(), None)?;
        let v: serde_json::Value =
            serde_json::from_str(&raw).map_err(|e| trf!("ошибка разбора HA: {e}", "HA parse error: {e}"))?;
        let arr = v.as_array().ok_or_else(|| tr!("HA вернул не список состояний", "HA did not return a list of states"))?;
        let mut out = Vec::new();
        for item in arr {
            let entity_id = item.get("entity_id").and_then(|x| x.as_str()).unwrap_or("");
            let domain = entity_id.split('.').next().unwrap_or("");
            if !DOMAINS.contains(&domain) {
                continue;
            }
            let attrs = item.get("attributes").cloned().unwrap_or_default();
            let name = attrs
                .get("friendly_name")
                .and_then(|x| x.as_str())
                .unwrap_or(entity_id)
                .to_string();
            out.push(HassEntity {
                entity_id: entity_id.to_string(),
                name,
                domain: domain.to_string(),
                state: item.get("state").and_then(|x| x.as_str()).unwrap_or("").to_string(),
                unit: attrs
                    .get("unit_of_measurement")
                    .and_then(|x| x.as_str())
                    .unwrap_or("")
                    .to_string(),
            });
            if out.len() >= 500 {
                break;
            }
        }
        Ok(out)
    })
    .await
    .map_err(|e| trf!("задача HA: {e}", "HA task: {e}"))?
}

/// Вызов сервиса HA: POST /api/services/{domain}/{service} (этап 20).
/// data_json — доп. поля тела (например {"temperature":22}); валидация entity.
#[tauri::command(async)]
pub async fn hass_call(
    url: String,
    token: String,
    domain: String,
    service: String,
    entity: String,
    data_json: Option<String>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let base = url.trim().trim_end_matches('/');
        if base.is_empty() || token.trim().is_empty() {
            return Err(tr!("Умный дом не настроен: укажите адрес и токен в ⚙.", "Smart home is not configured: set the address and token in ⚙."));
        }
        let domain = domain.trim().to_string();
        let service = service.trim().to_string();
        let entity = entity.trim().to_string();
        if !DOMAINS.contains(&domain.as_str()) {
            return Err(trf!("домен «{domain}» вне белого списка", "domain “{domain}” is not in the allow list"));
        }
        if !valid_entity(&entity) {
            return Err(trf!("неверный entity_id: «{entity}»", "invalid entity_id: “{entity}”"));
        }
        let mut body = serde_json::Map::new();
        // доп. поля вставляем ДО entity_id: иначе data_json мог подменить
        // провалидированный entity_id обходом проверки valid_entity
        if let Some(dj) = data_json {
            if !dj.trim().is_empty() {
                let extra: serde_json::Value = serde_json::from_str(&dj)
                    .map_err(|e| trf!("неверные доп. поля: {e}", "invalid extra fields: {e}"))?;
                if let serde_json::Value::Object(map) = extra {
                    for (k, v) in map {
                        if k == "entity_id" {
                            continue; // entity_id провалидирован выше и не подменяется
                        }
                        body.insert(k, v);
                    }
                }
            }
        }
        body.insert("entity_id".into(), serde_json::Value::String(entity));
        request(
            &format!("{base}/api/services/{domain}/{service}"),
            token.trim(),
            Some(&serde_json::Value::Object(body)),
        )?;
        Ok("ok".to_string())
    })
    .await
    .map_err(|e| trf!("задача HA: {e}", "HA task: {e}"))?
}
