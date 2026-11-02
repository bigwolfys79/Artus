//! Погода голосом: геокодирование + текущая погода через Open-Meteo (без ключей).
//! HTTP выполняем штатным PowerShell — без новых зависимостей.
//! Результаты кэшируются на 15 минут: «погода», «погода завтра», повторные
//! вопросы по тому же городу отвечают мгновенно, без запуска PowerShell.

use serde::Serialize;
use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use crate::util::ps;
use crate::{tr, trf};

#[derive(Serialize, Clone)]
pub struct WeatherInfo {
    pub name: String,
    pub country: String,
    pub description: String,
    pub temp: f64,
    pub feels: f64,
    pub wind: f64,
    pub hum: i64,
    /// для прогноза на завтра
    pub tomorrow: bool,
    pub tmin: f64,
    pub tmax: f64,
}

/// Кэш: (город, завтра) → погода. Ключ в нижнем регистре без лишних пробелов.
struct CacheEntry {
    info: WeatherInfo,
    at: Instant,
}

static CACHE: Mutex<Option<HashMap<String, CacheEntry>>> = Mutex::new(None);
const CACHE_TTL: Duration = Duration::from_secs(15 * 60);

/// Коды WMO → по-русски.
fn describe(code: i64) -> String {
    match code {
        0 => tr!("ясно", "clear sky"),
        1 => tr!("переменная облачность", "partly cloudy"),
        2 => tr!("местами облачно", "scattered clouds"),
        3 => tr!("облачно", "overcast"),
        45 | 48 => tr!("туман", "fog"),
        51 | 53 | 55 => tr!("морось", "drizzle"),
        56 | 57 => tr!("ледяная морось", "freezing drizzle"),
        61 => tr!("небольшой дождь", "light rain"),
        63 => tr!("дождь", "rain"),
        65 => tr!("сильный дождь", "heavy rain"),
        66 | 67 => tr!("ледяной дождь", "freezing rain"),
        71 => tr!("небольшой снег", "light snow"),
        73 => tr!("снег", "snow"),
        75 => tr!("сильный снег", "heavy snow"),
        77 => tr!("снежные зёрна", "snow grains"),
        80 => tr!("ливень", "rain shower"),
        81 | 82 => tr!("сильный ливень", "heavy rain shower"),
        85 | 86 => tr!("снегопад", "snowfall"),
        95 => tr!("гроза", "thunderstorm"),
        96 | 99 => tr!("гроза с градом", "thunderstorm with hail"),
        _ => tr!("погода неясна", "weather unclear"),
    }
}

/// Варианты названия для геокодера: «в Москве» → «Москве» → «Москва», «Кирову» → «Киров».
fn city_variants(city: &str) -> Vec<String> {
    let c = city.trim().trim_start_matches("г. ").trim().to_string();
    let mut out = vec![c.clone()];
    if let Some(stem) = c.strip_suffix("ве").or_else(|| c.strip_suffix("ге"))
        .or_else(|| c.strip_suffix("ке")).or_else(|| c.strip_suffix("хе"))
        .or_else(|| c.strip_suffix("фе")).or_else(|| c.strip_suffix("це"))
    {
        out.push(format!("{stem}а"));
    }
    if let Some(stem) = c.strip_suffix('е') {
        out.push(stem.to_string());
    }
    if let Some(stem) = c.strip_suffix('у') {
        out.push(stem.to_string());
    }
    if let Some(stem) = c.strip_suffix('и') {
        out.push(stem.to_string());
    }
    out.dedup();
    out
}

#[tauri::command]
pub async fn get_weather(city: String, tomorrow: Option<bool>) -> Result<WeatherInfo, String> {
    let want_tomorrow = tomorrow.unwrap_or(false);
    let key = format!("{}|{}", city.trim().to_lowercase(), want_tomorrow);
    // свежий кэш — мгновенный ответ без PowerShell
    if let Ok(cache) = CACHE.lock() {
        if let Some(entry) = cache.as_ref().and_then(|c| c.get(&key)) {
            if entry.at.elapsed() < CACHE_TTL {
                return Ok(entry.info.clone());
            }
        }
    }
    let mut last_err = String::new();
    for variant in city_variants(&city) {
        let v = variant.clone();
        let res = tokio::task::spawn_blocking(move || weather_once(&v, want_tomorrow))
            .await
            .map_err(|e| trf!("задача отменена: {e}", "task cancelled: {e}"))?;
        match res {
            Ok(info) => {
                if let Ok(mut cache) = CACHE.lock() {
                    let map = cache.get_or_insert_with(HashMap::new);
                    if map.len() >= 32 {
                        map.clear(); // простая защита от переполнения
                    }
                    map.insert(key, CacheEntry { info: info.clone(), at: Instant::now() });
                }
                return Ok(info);
            }
            Err(e) => {
                // «не найден»/«not found» — пробуем следующую форму названия;
                // остальное (сеть/сервис) — повторять бессмысленно
                if e.contains("не найден") || e.contains("not found") {
                    last_err = e;
                    continue;
                }
                return Err(e);
            }
        }
    }
    Err(last_err)
}

fn weather_once(city: &str, tomorrow: bool) -> Result<WeatherInfo, String> {
    let enc = crate::pc::utf8_percent(city);
    let script = if tomorrow {
        format!(
            "$ErrorActionPreference='Stop'; \
             $geo = Invoke-RestMethod 'https://geocoding-api.open-meteo.com/v1/search?name={enc}&count=1&language=ru&format=json'; \
             if (-not $geo.results) {{ Write-Output '{{\"error\":\"city_not_found\"}}'; exit }}; \
             $g = $geo.results[0]; \
             $w = Invoke-RestMethod \"https://api.open-meteo.com/v1/forecast?latitude=$($g.latitude)&longitude=$($g.longitude)&daily=weather_code,temperature_2m_max,temperature_2m_min,wind_speed_10m_max&forecast_days=2&timezone=auto\"; \
             [pscustomobject]@{{ name=$g.name; country=$g.country; code=$w.daily.weather_code[1]; \
             tmin=$w.daily.temperature_2m_min[1]; tmax=$w.daily.temperature_2m_max[1]; \
             wind=$w.daily.wind_speed_10m_max[1] }} | ConvertTo-Json -Compress"
        )
    } else {
        format!(
            "$ErrorActionPreference='Stop'; \
             $geo = Invoke-RestMethod 'https://geocoding-api.open-meteo.com/v1/search?name={enc}&count=1&language=ru&format=json'; \
             if (-not $geo.results) {{ Write-Output '{{\"error\":\"city_not_found\"}}'; exit }}; \
             $g = $geo.results[0]; \
             $w = Invoke-RestMethod \"https://api.open-meteo.com/v1/forecast?latitude=$($g.latitude)&longitude=$($g.longitude)&current=temperature_2m,apparent_temperature,weather_code,wind_speed_10m,relative_humidity_2m&timezone=auto\"; \
             [pscustomobject]@{{ name=$g.name; country=$g.country; temp=$w.current.temperature_2m; \
             feels=$w.current.apparent_temperature; code=$w.current.weather_code; \
             wind=$w.current.wind_speed_10m; hum=$w.current.relative_humidity_2m }} | ConvertTo-Json -Compress"
        )
    };
    let raw = ps(&script)?;

    let v: serde_json::Value = serde_json::from_str(&raw).map_err(|e| trf!("ответ погоды: {e}", "weather response: {e}"))?;
    if v.get("error").and_then(|x| x.as_str()) == Some("city_not_found") {
        return Err(trf!("город «{city}» не найден", "city “{city}” not found"));
    }
    let f = |k: &str| v.get(k).and_then(|x| x.as_f64()).unwrap_or(0.0);
    let (name, country, description) = (
        v.get("name").and_then(|x| x.as_str()).unwrap_or("?").to_string(),
        v.get("country").and_then(|x| x.as_str()).unwrap_or("").to_string(),
        describe(v.get("code").and_then(|x| x.as_i64()).unwrap_or(-1)).into(),
    );
    if tomorrow {
        Ok(WeatherInfo {
            name,
            country,
            description,
            temp: f("tmax"),
            feels: 0.0,
            wind: f("wind"),
            hum: 0,
            tomorrow: true,
            tmin: f("tmin"),
            tmax: f("tmax"),
        })
    } else {
        Ok(WeatherInfo {
            name,
            country,
            description,
            temp: f("temp"),
            feels: f("feels"),
            wind: f("wind"),
            hum: f("hum") as i64,
            tomorrow: false,
            tmin: f("temp"),
            tmax: f("temp"),
        })
    }
}
