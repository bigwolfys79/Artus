//! Этап 20: умный дом через Home Assistant REST API (локальная сеть).
//! Авторизация — long-lived access token из профиля HA; токен передаётся
//! с фронта (localStorage) и НИГДЕ не логируется. Домены — белый список.

use serde::Serialize;
use std::time::Duration;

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
        ureq::Error::Status(401, _) => "HA 401: токен неверен или истёк".into(),
        ureq::Error::Status(code, resp) => {
            let body = resp.into_string().unwrap_or_default();
            format!("HA {code}: {}", body.chars().take(200).collect::<String>())
        }
        ureq::Error::Transport(t) => format!("HA недоступен: {t}"),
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
        .map_err(|e| format!("не прочитать ответ HA: {e}"))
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
            return Err("Умный дом не настроен: укажите адрес и токен в ⚙.".into());
        }
        let raw = request(&format!("{base}/api/states"), token.trim(), None)?;
        let v: serde_json::Value =
            serde_json::from_str(&raw).map_err(|e| format!("ошибка разбора HA: {e}"))?;
        let arr = v.as_array().ok_or("HA вернул не список состояний")?;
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
    .map_err(|e| format!("задача HA: {e}"))?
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
            return Err("Умный дом не настроен: укажите адрес и токен в ⚙.".into());
        }
        let domain = domain.trim().to_string();
        let service = service.trim().to_string();
        let entity = entity.trim().to_string();
        if !DOMAINS.contains(&domain.as_str()) {
            return Err(format!("домен «{domain}» вне белого списка"));
        }
        if !valid_entity(&entity) {
            return Err(format!("неверный entity_id: «{entity}»"));
        }
        let mut body = serde_json::Map::new();
        body.insert("entity_id".into(), serde_json::Value::String(entity));
        if let Some(dj) = data_json {
            if !dj.trim().is_empty() {
                let extra: serde_json::Value = serde_json::from_str(&dj)
                    .map_err(|e| format!("неверные доп. поля: {e}"))?;
                if let serde_json::Value::Object(map) = extra {
                    for (k, v) in map {
                        body.insert(k, v);
                    }
                }
            }
        }
        request(
            &format!("{base}/api/services/{domain}/{service}"),
            token.trim(),
            Some(&serde_json::Value::Object(body)),
        )?;
        Ok("ok".to_string())
    })
    .await
    .map_err(|e| format!("задача HA: {e}"))?
}
